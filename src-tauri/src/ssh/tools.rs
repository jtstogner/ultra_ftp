use std::path::Path;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use russh::ChannelMsg;
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use serde::{Deserialize, Serialize};
use tokio::fs;
use tokio::io::AsyncReadExt;

use crate::error::AppError;
use crate::ssh::scp::shell_quote;
use crate::ssh::ActiveConnection;

pub const MAX_TEXT_PREVIEW_BYTES: usize = 512 * 1024;
pub const MAX_IMAGE_PREVIEW_BYTES: usize = 5 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PreviewKind {
    Text,
    Image,
    Binary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    pub kind: PreviewKind,
    pub mime_type: String,
    pub content: String,
    pub total_size: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchiveFormat {
    TarGz,
    Tar,
    Zip,
}

/// Validates and parses a 3- or 4-digit POSIX octal mode string (e.g. `"644"`, `"0755"`, `"4755"`).
pub fn parse_octal_mode(octal: &str) -> Result<u32, AppError> {
    let trimmed = octal.trim();
    if trimmed.len() != 3 && trimmed.len() != 4 {
        return Err(AppError::InvalidInput(format!(
            "Permissions must be 3 or 4 octal digits (got '{trimmed}')"
        )));
    }
    if !trimmed.bytes().all(|b| matches!(b, b'0'..=b'7')) {
        return Err(AppError::InvalidInput(format!(
            "Permissions must contain only octal digits 0-7 (got '{trimmed}')"
        )));
    }
    let mode = u32::from_str_radix(trimmed, 8).map_err(|e| {
        AppError::InvalidInput(format!("Invalid octal permissions '{trimmed}': {e}"))
    })?;
    if mode > 0o7777 {
        return Err(AppError::InvalidInput(format!(
            "Permissions out of range 0000-7777 (got '{trimmed}')"
        )));
    }
    Ok(mode)
}

pub fn build_chmod_command(path: &str, mode: u32, recursive: bool) -> Result<String, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(AppError::InvalidInput("Target path cannot be empty".into()));
    }
    if mode > 0o7777 {
        return Err(AppError::InvalidInput(format!(
            "Permissions out of range 0000-7777 (got {mode:o})"
        )));
    }
    if recursive {
        Ok(format!("chmod -R {:04o} -- {}", mode, shell_quote(trimmed)))
    } else {
        Ok(format!("chmod {:04o} -- {}", mode, shell_quote(trimmed)))
    }
}

/// Changes POSIX permissions on a remote file or directory.
/// Uses SFTP `set_metadata` for non-recursive updates when an SFTP session is active,
/// and falls back to executing `chmod` over SSH for recursive changes or SCP sessions.
pub async fn chmod_entry(
    conn: &ActiveConnection,
    path: &str,
    mode: u32,
    recursive: bool,
) -> Result<(), AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(AppError::InvalidInput("Target path cannot be empty".into()));
    }
    if mode > 0o7777 {
        return Err(AppError::InvalidInput(format!(
            "Permissions out of range 0000-7777 (got {mode:o})"
        )));
    }

    if !recursive {
        if let Some(sftp) = &conn.sftp {
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(mode);
            return sftp
                .set_metadata(trimmed, attrs)
                .await
                .map_err(|e| AppError::Sftp(format!("failed to chmod '{trimmed}': {e}")));
        }
    }

    let cmd = build_chmod_command(trimmed, mode, recursive)?;
    let _ = exec_remote_command(conn, &cmd).await?;
    Ok(())
}

fn image_mime_for_extension(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

fn text_mime_for_extension(ext: &str) -> &'static str {
    match ext {
        "json" => "application/json",
        "xml" => "application/xml",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "ts" | "mts" | "cts" | "tsx" | "jsx" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "svg" => "image/svg+xml",
        _ => "text/plain",
    }
}

fn lowercase_extension(path: &str) -> String {
    let file_name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path);
    match file_name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

fn format_size_human(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.2} GB", b / GB)
    } else if b >= MB {
        format!("{:.2} MB", b / MB)
    } else if b >= KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

pub(crate) fn classify_preview(path: &str, bytes: &[u8], total_size: u64) -> FilePreview {
    let ext = lowercase_extension(path);

    if let Some(mime) = image_mime_for_extension(&ext) {
        if total_size <= MAX_IMAGE_PREVIEW_BYTES as u64 && bytes.len() <= MAX_IMAGE_PREVIEW_BYTES {
            let encoded = STANDARD.encode(bytes);
            return FilePreview {
                kind: PreviewKind::Image,
                mime_type: mime.to_string(),
                content: format!("data:{mime};base64,{encoded}"),
                total_size,
                truncated: false,
            };
        }
        return FilePreview {
            kind: PreviewKind::Binary,
            mime_type: mime.to_string(),
            content: format!(
                "Image file ({mime}, {}) exceeds the {} preview limit.",
                format_size_human(total_size),
                format_size_human(MAX_IMAGE_PREVIEW_BYTES as u64),
            ),
            total_size,
            truncated: true,
        };
    }

    let truncated = total_size > MAX_TEXT_PREVIEW_BYTES as u64 || bytes.len() > MAX_TEXT_PREVIEW_BYTES;
    let slice = if bytes.len() > MAX_TEXT_PREVIEW_BYTES {
        &bytes[..MAX_TEXT_PREVIEW_BYTES]
    } else {
        bytes
    };

    if slice.contains(&0) {
        return FilePreview {
            kind: PreviewKind::Binary,
            mime_type: "application/octet-stream".to_string(),
            content: format!(
                "Binary file ({}) cannot be previewed as text.",
                format_size_human(total_size)
            ),
            total_size,
            truncated: false,
        };
    }

    let text_opt = match std::str::from_utf8(slice) {
        Ok(s) => Some(s),
        Err(err) => {
            // When truncated at MAX_TEXT_PREVIEW_BYTES, a trailing multi-byte UTF-8
            // codepoint may be split across the boundary.
            if truncated && err.error_len().is_none() {
                std::str::from_utf8(&slice[..err.valid_up_to()]).ok()
            } else {
                None
            }
        }
    };

    match text_opt {
        Some(text) => FilePreview {
            kind: PreviewKind::Text,
            mime_type: text_mime_for_extension(&ext).to_string(),
            content: text.to_string(),
            total_size,
            truncated,
        },
        None => FilePreview {
            kind: PreviewKind::Binary,
            mime_type: "application/octet-stream".to_string(),
            content: format!(
                "Binary or non-UTF-8 file ({}) cannot be previewed as text.",
                format_size_human(total_size)
            ),
            total_size,
            truncated: false,
        },
    }
}

pub(crate) fn preview_read_limit(path: &str) -> usize {
    let ext = lowercase_extension(path);
    if image_mime_for_extension(&ext).is_some() {
        MAX_IMAGE_PREVIEW_BYTES + 1
    } else {
        MAX_TEXT_PREVIEW_BYTES + 1
    }
}

async fn read_up_to<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> Result<Vec<u8>, std::io::Error> {
    let mut out = Vec::new();
    let mut buf = [0u8; 32 * 1024];
    while out.len() < limit {
        let to_read = (limit - out.len()).min(buf.len());
        let n = reader.read(&mut buf[..to_read]).await?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

/// Generates a bounded preview for a local file (text up to 512 KB, image data URL up to 5 MB,
/// or a binary summary otherwise).
pub async fn preview_local_file(path: &str) -> Result<FilePreview, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput("File path cannot be empty".into()));
    }
    let file_path = Path::new(trimmed);
    let meta = fs::metadata(file_path)
        .await
        .map_err(|e| AppError::io_path(file_path, e))?;
    if meta.is_dir() {
        return Err(AppError::InvalidInput(
            "Cannot preview a directory".into(),
        ));
    }

    let total_size = meta.len();
    let ext = lowercase_extension(trimmed);
    if let Some(mime) = image_mime_for_extension(&ext) {
        if total_size > MAX_IMAGE_PREVIEW_BYTES as u64 {
            return Ok(FilePreview {
                kind: PreviewKind::Binary,
                mime_type: mime.to_string(),
                content: format!(
                    "Image file ({mime}, {}) exceeds the {} preview limit.",
                    format_size_human(total_size),
                    format_size_human(MAX_IMAGE_PREVIEW_BYTES as u64),
                ),
                total_size,
                truncated: true,
            });
        }
    }

    let limit = preview_read_limit(trimmed);
    let file = fs::File::open(file_path)
        .await
        .map_err(|e| AppError::io_path(file_path, e))?;
    let bytes = read_up_to(file, limit)
        .await
        .map_err(|e| AppError::io_path(file_path, e))?;

    Ok(classify_preview(trimmed, &bytes, total_size))
}

/// Generates a bounded preview for a remote file (text up to 512 KB, image data URL up to 5 MB,
/// or a binary summary otherwise). Uses SFTP when available and falls back to SSH exec for SCP.
pub async fn preview_remote_file(
    conn: &ActiveConnection,
    path: &str,
) -> Result<FilePreview, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(AppError::InvalidInput("Remote file path cannot be empty".into()));
    }

    let ext = lowercase_extension(trimmed);
    let limit = preview_read_limit(trimmed);

    if let Some(sftp) = &conn.sftp {
        let meta = sftp
            .metadata(trimmed)
            .await
            .map_err(|e| AppError::Sftp(format!("failed to stat remote file '{trimmed}': {e}")))?;
        if meta.is_dir() {
            return Err(AppError::InvalidInput(
                "Cannot preview a directory".into(),
            ));
        }

        let known_size = meta.size;
        if let Some(mime) = image_mime_for_extension(&ext) {
            if let Some(size) = known_size {
                if size > MAX_IMAGE_PREVIEW_BYTES as u64 {
                    return Ok(FilePreview {
                        kind: PreviewKind::Binary,
                        mime_type: mime.to_string(),
                        content: format!(
                            "Image file ({mime}, {}) exceeds the {} preview limit.",
                            format_size_human(size),
                            format_size_human(MAX_IMAGE_PREVIEW_BYTES as u64),
                        ),
                        total_size: size,
                        truncated: true,
                    });
                }
            }
        }

        let file = sftp
            .open_with_flags(trimmed, OpenFlags::READ)
            .await
            .map_err(|e| AppError::Sftp(format!("failed to open remote file '{trimmed}': {e}")))?;
        let bytes = read_up_to(file, limit)
            .await
            .map_err(|e| AppError::Sftp(format!("failed to read remote file '{trimmed}': {e}")))?;
        let total_size = known_size.unwrap_or(bytes.len() as u64);
        return Ok(classify_preview(trimmed, &bytes, total_size));
    }

    let quoted = shell_quote(trimmed);
    let size_cmd = format!("wc -c < {quoted}");
    let total_size_opt = exec_remote_command(conn, &size_cmd)
        .await
        .ok()
        .and_then(|out| {
            String::from_utf8_lossy(&out)
                .trim()
                .parse::<u64>()
                .ok()
        });

    if let Some(mime) = image_mime_for_extension(&ext) {
        if let Some(size) = total_size_opt {
            if size > MAX_IMAGE_PREVIEW_BYTES as u64 {
                return Ok(FilePreview {
                    kind: PreviewKind::Binary,
                    mime_type: mime.to_string(),
                    content: format!(
                        "Image file ({mime}, {}) exceeds the {} preview limit.",
                        format_size_human(size),
                        format_size_human(MAX_IMAGE_PREVIEW_BYTES as u64),
                    ),
                    total_size: size,
                    truncated: true,
                });
            }
        }
    }

    let read_cmd = format!("head -c {limit} -- {quoted}");
    let bytes = exec_remote_command(conn, &read_cmd).await?;
    let total_size = total_size_opt.unwrap_or(bytes.len() as u64);
    Ok(classify_preview(trimmed, &bytes, total_size))
}

fn join_remote_path(base: &str, name: &str) -> String {
    if base == "/" {
        format!("/{name}")
    } else if base.ends_with('/') {
        format!("{base}{name}")
    } else {
        format!("{base}/{name}")
    }
}

fn validate_entry_name(name: &str) -> Result<&str, AppError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err(AppError::InvalidInput(format!(
            "Invalid or unsafe entry name '{name}'"
        )));
    }
    Ok(name)
}

fn validate_archive_name(archive_name: &str, format: &str) -> Result<(ArchiveFormat, String), AppError> {
    let fmt = match format.trim().to_ascii_lowercase().as_str() {
        "tar.gz" | ".tar.gz" | "tgz" | ".tgz" | "targz" => ArchiveFormat::TarGz,
        "zip" | ".zip" => ArchiveFormat::Zip,
        other => {
            return Err(AppError::InvalidInput(format!(
                "Unsupported compression format '{other}' (expected .tar.gz or .zip)"
            )));
        }
    };

    let trimmed = archive_name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("..")
    {
        return Err(AppError::InvalidInput(format!(
            "Invalid or unsafe archive name '{archive_name}'"
        )));
    }

    let lower = trimmed.to_ascii_lowercase();
    let final_name = match fmt {
        ArchiveFormat::TarGz => {
            if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
                trimmed.to_string()
            } else {
                format!("{trimmed}.tar.gz")
            }
        }
        ArchiveFormat::Zip => {
            if lower.ends_with(".zip") {
                trimmed.to_string()
            } else {
                format!("{trimmed}.zip")
            }
        }
        ArchiveFormat::Tar => unreachable!(),
    };

    Ok((fmt, final_name))
}

fn safe_command_path(path: &str) -> String {
    if path.starts_with('-') {
        format!("./{path}")
    } else {
        path.to_string()
    }
}

pub fn build_compress_command(
    base_dir: &str,
    names: &[String],
    archive_name: &str,
    format: &str,
) -> Result<(String, String), AppError> {
    let base = base_dir.trim();
    if base.is_empty() || base.contains('\0') {
        return Err(AppError::InvalidInput(
            "Base directory cannot be empty".into(),
        ));
    }
    if names.is_empty() {
        return Err(AppError::InvalidInput(
            "At least one entry must be selected to compress".into(),
        ));
    }

    let mut quoted_names = Vec::with_capacity(names.len());
    for name in names {
        let valid = validate_entry_name(name)?;
        quoted_names.push(shell_quote(valid));
    }

    let (fmt, final_name) = validate_archive_name(archive_name, format)?;
    let full_archive_path = join_remote_path(base, &final_name);
    let archive_arg = shell_quote(&safe_command_path(&final_name));
    let base_arg = shell_quote(base);
    let names_arg = quoted_names.join(" ");

    let command = match fmt {
        ArchiveFormat::TarGz => {
            format!("cd -- {base_arg} && tar -czf {archive_arg} -- {names_arg}")
        }
        ArchiveFormat::Zip => {
            format!("cd -- {base_arg} && zip -r -q {archive_arg} -- {names_arg}")
        }
        ArchiveFormat::Tar => unreachable!(),
    };

    Ok((command, full_archive_path))
}

/// Compresses the named entries inside `base_dir` into `.tar.gz` or `.zip` and returns the
/// full remote path of the created archive.
pub async fn compress_remote_entries(
    conn: &ActiveConnection,
    base_dir: &str,
    names: &[String],
    archive_name: &str,
    format: &str,
) -> Result<String, AppError> {
    let (command, archive_path) = build_compress_command(base_dir, names, archive_name, format)?;
    let _ = exec_remote_command(conn, &command).await?;
    Ok(archive_path)
}

fn detect_extract_format(archive_path: &str) -> Result<ArchiveFormat, AppError> {
    let lower = archive_path.to_ascii_lowercase();
    if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
        Ok(ArchiveFormat::TarGz)
    } else if lower.ends_with(".tar") {
        Ok(ArchiveFormat::Tar)
    } else if lower.ends_with(".zip") {
        Ok(ArchiveFormat::Zip)
    } else {
        Err(AppError::InvalidInput(format!(
            "Unsupported archive format for '{archive_path}' (expected .tar.gz, .tgz, .tar, or .zip)"
        )))
    }
}

pub fn build_extract_command(archive_path: &str, dest_dir: &str) -> Result<String, AppError> {
    let archive = archive_path.trim();
    let dest = dest_dir.trim();
    if archive.is_empty() || archive.contains('\0') {
        return Err(AppError::InvalidInput("Archive path cannot be empty".into()));
    }
    if dest.is_empty() || dest.contains('\0') {
        return Err(AppError::InvalidInput(
            "Destination directory cannot be empty".into(),
        ));
    }

    let fmt = detect_extract_format(archive)?;
    let archive_arg = shell_quote(&safe_command_path(archive));
    let dest_arg = shell_quote(dest);
    let safe_dest_arg = shell_quote(&safe_command_path(dest));

    let cmd = match fmt {
        ArchiveFormat::TarGz => {
            format!("mkdir -p -- {dest_arg} && tar -xzf {archive_arg} -C {safe_dest_arg}")
        }
        ArchiveFormat::Tar => {
            format!("mkdir -p -- {dest_arg} && tar -xf {archive_arg} -C {safe_dest_arg}")
        }
        ArchiveFormat::Zip => {
            format!("mkdir -p -- {dest_arg} && unzip -o -q {archive_arg} -d {safe_dest_arg}")
        }
    };

    Ok(cmd)
}

/// Extracts a remote `.tar.gz`, `.tgz`, `.tar`, or `.zip` archive into `dest_dir`.
pub async fn extract_remote_archive(
    conn: &ActiveConnection,
    archive_path: &str,
    dest_dir: &str,
) -> Result<(), AppError> {
    let command = build_extract_command(archive_path, dest_dir)?;
    let _ = exec_remote_command(conn, &command).await?;
    Ok(())
}

async fn exec_remote_command(
    conn: &ActiveConnection,
    command: &str,
) -> Result<Vec<u8>, AppError> {
    let (_lease, mut channel) = conn.open_exec_channel().await?;
    channel
        .exec(true, command)
        .await
        .map_err(|e| AppError::Ssh(format!("failed to execute remote command: {e}")))?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_status: Option<u32> = None;

    while let Some(msg) = channel.wait().await {
        match msg {
            ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, ext: 1 } => stderr.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status: code } => exit_status = Some(code),
            _ => {}
        }
    }

    if let Some(code) = exit_status {
        if code != 0 {
            let err_text = String::from_utf8_lossy(&stderr).trim().to_string();
            return Err(AppError::Ssh(if err_text.is_empty() {
                format!("remote command exited with status {code}")
            } else {
                err_text
            }));
        }
    }

    Ok(stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_octal_mode_valid_cases() {
        assert_eq!(parse_octal_mode("644").unwrap(), 0o644);
        assert_eq!(parse_octal_mode("0644").unwrap(), 0o644);
        assert_eq!(parse_octal_mode("755").unwrap(), 0o755);
        assert_eq!(parse_octal_mode("0755").unwrap(), 0o755);
        assert_eq!(parse_octal_mode("4755").unwrap(), 0o4755);
        assert_eq!(parse_octal_mode(" 0600 ").unwrap(), 0o600);
        assert_eq!(parse_octal_mode("0000").unwrap(), 0);
        assert_eq!(parse_octal_mode("7777").unwrap(), 0o7777);
    }

    #[test]
    fn parse_octal_mode_rejects_invalid_cases() {
        assert!(parse_octal_mode("").is_err());
        assert!(parse_octal_mode("75").is_err());
        assert!(parse_octal_mode("00644").is_err());
        assert!(parse_octal_mode("0899").is_err());
        assert!(parse_octal_mode("0758").is_err());
        assert!(parse_octal_mode("rwx").is_err());
        assert!(parse_octal_mode("0o755").is_err());
    }

    #[test]
    fn build_chmod_command_quotes_and_handles_recursive() {
        assert_eq!(
            build_chmod_command("/tmp/it's file.sh", 0o755, false).unwrap(),
            "chmod 0755 -- '/tmp/it'\\''s file.sh'"
        );
        assert_eq!(
            build_chmod_command("/var/www/app", 0o750, true).unwrap(),
            "chmod -R 0750 -- '/var/www/app'"
        );
        assert!(build_chmod_command("", 0o644, false).is_err());
    }

    #[test]
    fn classify_preview_text_image_and_binary() {
        let txt = classify_preview("/tmp/app.log", b"hello\nworld", 11);
        assert_eq!(txt.kind, PreviewKind::Text);
        assert_eq!(txt.mime_type, "text/plain");
        assert_eq!(txt.content, "hello\nworld");
        assert!(!txt.truncated);

        let json = classify_preview("/tmp/data.json", br#"{"ok":true}"#, 11);
        assert_eq!(json.kind, PreviewKind::Text);
        assert_eq!(json.mime_type, "application/json");

        let img_bytes = b"\x89PNG\r\n\x1a\n";
        let img = classify_preview("/tmp/logo.PNG", img_bytes, img_bytes.len() as u64);
        assert_eq!(img.kind, PreviewKind::Image);
        assert_eq!(img.mime_type, "image/png");
        assert!(img.content.starts_with("data:image/png;base64,"));
        assert!(!img.truncated);

        let big_img = classify_preview(
            "/tmp/huge.jpg",
            b"fake",
            (MAX_IMAGE_PREVIEW_BYTES + 1) as u64,
        );
        assert_eq!(big_img.kind, PreviewKind::Binary);
        assert_eq!(big_img.mime_type, "image/jpeg");
        assert!(big_img.truncated);

        let bin = classify_preview("/tmp/app.bin", b"abc\0def", 7);
        assert_eq!(bin.kind, PreviewKind::Binary);
        assert_eq!(bin.mime_type, "application/octet-stream");
    }

    #[test]
    fn classify_preview_truncates_utf8_cleanly_at_boundary() {
        let mut bytes = vec![b'a'; MAX_TEXT_PREVIEW_BYTES - 1];
        bytes.extend_from_slice("é".as_bytes()); // 2-byte char split across 512 KB limit
        let total = bytes.len() as u64;
        let preview = classify_preview("/tmp/notes.md", &bytes, total);
        assert_eq!(preview.kind, PreviewKind::Text);
        assert!(preview.truncated);
        assert_eq!(preview.content.len(), MAX_TEXT_PREVIEW_BYTES - 1);
    }

    #[test]
    fn build_compress_command_validates_and_quotes() {
        let (cmd, out_path) = build_compress_command(
            "/home/alice/project",
            &["src".into(), "it's a file.txt".into()],
            "backup",
            ".tar.gz",
        )
        .unwrap();
        assert_eq!(out_path, "/home/alice/project/backup.tar.gz");
        assert_eq!(
            cmd,
            "cd -- '/home/alice/project' && tar -czf 'backup.tar.gz' -- 'src' 'it'\\''s a file.txt'"
        );

        let (zip_cmd, zip_path) = build_compress_command(
            "/",
            &["docs".into()],
            "bundle.zip",
            "zip",
        )
        .unwrap();
        assert_eq!(zip_path, "/bundle.zip");
        assert_eq!(
            zip_cmd,
            "cd -- '/' && zip -r -q 'bundle.zip' -- 'docs'"
        );

        let (dash_cmd, dash_path) = build_compress_command(
            "/tmp",
            &["a.txt".into()],
            "-weird",
            "tar.gz",
        )
        .unwrap();
        assert_eq!(dash_path, "/tmp/-weird.tar.gz");
        assert!(dash_cmd.contains("tar -czf './-weird.tar.gz' -- 'a.txt'"));
    }

    #[test]
    fn build_compress_command_rejects_traversal_and_invalid_inputs() {
        assert!(build_compress_command("/tmp", &["../secret".into()], "out", "zip").is_err());
        assert!(build_compress_command("/tmp", &["sub/file".into()], "out", "zip").is_err());
        assert!(build_compress_command("/tmp", &["a\\b".into()], "out", "zip").is_err());
        assert!(build_compress_command("/tmp", &["..".into()], "out", "zip").is_err());
        assert!(build_compress_command("/tmp", &[".".into()], "out", "zip").is_err());
        assert!(build_compress_command("/tmp", &["ok".into()], "../evil.zip", "zip").is_err());
        assert!(build_compress_command("/tmp", &["ok".into()], "dir/evil.zip", "zip").is_err());
        assert!(build_compress_command("/tmp", &["ok".into()], "a..b.zip", "zip").is_err());
        assert!(build_compress_command("/tmp", &[], "out", "zip").is_err());
        assert!(build_compress_command("/tmp", &["ok".into()], "out", "rar").is_err());
    }

    #[test]
    fn build_extract_command_handles_supported_formats_and_quotes() {
        assert_eq!(
            build_extract_command("/tmp/my archive.tar.gz", "/tmp/out dir").unwrap(),
            "mkdir -p -- '/tmp/out dir' && tar -xzf '/tmp/my archive.tar.gz' -C '/tmp/out dir'"
        );
        assert_eq!(
            build_extract_command("/tmp/a.TGZ", "/tmp/out").unwrap(),
            "mkdir -p -- '/tmp/out' && tar -xzf '/tmp/a.TGZ' -C '/tmp/out'"
        );
        assert_eq!(
            build_extract_command("/tmp/a.tar", "/tmp/out").unwrap(),
            "mkdir -p -- '/tmp/out' && tar -xf '/tmp/a.tar' -C '/tmp/out'"
        );
        assert_eq!(
            build_extract_command("/tmp/it's.zip", "/tmp/out").unwrap(),
            "mkdir -p -- '/tmp/out' && unzip -o -q '/tmp/it'\\''s.zip' -d '/tmp/out'"
        );
        assert!(build_extract_command("/tmp/a.7z", "/tmp/out").is_err());
    }
}
