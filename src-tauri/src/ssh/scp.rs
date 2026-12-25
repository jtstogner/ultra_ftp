use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use russh::client::Handle;
use russh::ChannelMsg;
use tokio::fs;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::error::AppError;
use crate::models::FileEntry;
use crate::ssh::{ActiveConnection, SshClientHandler};

const CHUNK_SIZE: usize = 64 * 1024;

pub fn shell_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

/// Parses an SCP file header line such as `C0644 12345 filename.txt`.
pub fn parse_scp_header(line: &str) -> Result<(u64, String), AppError> {
    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
    if !trimmed.starts_with('C') {
        return Err(AppError::Scp(format!("unexpected SCP header: {trimmed}")));
    }
    let rest = &trimmed[1..];
    let mut parts = rest.splitn(3, ' ');
    let _mode = parts
        .next()
        .ok_or_else(|| AppError::Scp("missing mode in SCP header".into()))?;
    let size_str = parts
        .next()
        .ok_or_else(|| AppError::Scp("missing size in SCP header".into()))?;
    let filename = parts
        .next()
        .ok_or_else(|| AppError::Scp("missing filename in SCP header".into()))?;
    let size = size_str
        .parse::<u64>()
        .map_err(|e| AppError::Scp(format!("invalid size in SCP header '{size_str}': {e}")))?;
    Ok((size, filename.to_string()))
}

async fn read_line<R: AsyncRead + Unpin>(stream: &mut R) -> Result<String, AppError> {
    let mut bytes = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let n = stream
            .read(&mut byte)
            .await
            .map_err(|e| AppError::Scp(format!("failed reading SCP stream: {e}")))?;
        if n == 0 {
            break;
        }
        if byte[0] == b'\n' {
            break;
        }
        bytes.push(byte[0]);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

async fn read_ack<R: AsyncRead + Unpin>(stream: &mut R) -> Result<(), AppError> {
    let mut status = [0u8; 1];
    let n = stream
        .read(&mut status)
        .await
        .map_err(|e| AppError::Scp(format!("failed reading SCP ack: {e}")))?;
    if n == 0 {
        return Err(AppError::Scp("SCP stream closed before acknowledgment".into()));
    }
    match status[0] {
        0 => Ok(()),
        1 | 2 => {
            let msg = read_line(stream).await?;
            Err(AppError::Scp(if msg.is_empty() {
                "remote SCP command returned an error".into()
            } else {
                msg
            }))
        }
        other => Err(AppError::Scp(format!("unexpected SCP ack byte: {other:#x}"))),
    }
}

pub async fn upload_file<F>(
    conn: &ActiveConnection,
    local_path: impl AsRef<Path>,
    remote_path: &str,
    on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    upload_file_cancellable(conn, local_path, remote_path, None, on_progress).await
}

pub async fn upload_file_cancellable<F>(
    conn: &ActiveConnection,
    local_path: impl AsRef<Path>,
    remote_path: &str,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(AppError::Cancelled);
    }
    let local_path = local_path.as_ref();
    let mut local_file = fs::File::open(local_path)
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;
    let total = local_file
        .metadata()
        .await
        .map_err(|e| AppError::io_path(local_path, e))?
        .len();

    let remote_filename = remote_path
        .rsplit('/')
        .find(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            local_path
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
        })
        .ok_or_else(|| AppError::InvalidInput("Cannot determine remote filename".into()))?;

    let (_lease, channel) = conn.open_exec_channel().await?;
    let cmd = format!("scp -t -- {}", shell_quote(remote_path));
    channel
        .exec(true, cmd)
        .await
        .map_err(|e| AppError::Scp(format!("failed to execute remote scp sink: {e}")))?;

    let mut stream = channel.into_stream();
    read_ack(&mut stream).await?;

    let header = format!("C0644 {total} {remote_filename}\n");
    stream
        .write_all(header.as_bytes())
        .await
        .map_err(|e| AppError::Scp(format!("failed to send SCP header: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| AppError::Scp(format!("failed to flush SCP header: {e}")))?;
    read_ack(&mut stream).await?;

    on_progress(0, total);

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut transferred: u64 = 0;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            let _ = stream.shutdown().await;
            return Err(AppError::Cancelled);
        }
        let n = local_file
            .read(&mut buf)
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        if n == 0 {
            break;
        }
        stream
            .write_all(&buf[..n])
            .await
            .map_err(|e| AppError::Scp(format!("SCP data write failed: {e}")))?;
        transferred += n as u64;
        on_progress(transferred, total);
    }

    stream
        .write_all(&[0u8])
        .await
        .map_err(|e| AppError::Scp(format!("failed to send SCP end marker: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| AppError::Scp(format!("failed to flush SCP stream: {e}")))?;
    read_ack(&mut stream).await?;

    let _ = stream.shutdown().await;
    Ok(transferred)
}

pub async fn download_file<F>(
    conn: &ActiveConnection,
    remote_path: &str,
    local_path: impl AsRef<Path>,
    on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    download_file_cancellable(conn, remote_path, local_path, None, on_progress).await
}

pub async fn download_file_cancellable<F>(
    conn: &ActiveConnection,
    remote_path: &str,
    local_path: impl AsRef<Path>,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(AppError::Cancelled);
    }
    let local_path = local_path.as_ref();
    let (_lease, channel) = conn.open_exec_channel().await?;
    let cmd = format!("scp -f -- {}", shell_quote(remote_path));
    channel
        .exec(true, cmd)
        .await
        .map_err(|e| AppError::Scp(format!("failed to execute remote scp source: {e}")))?;

    let mut stream = channel.into_stream();
    stream
        .write_all(&[0u8])
        .await
        .map_err(|e| AppError::Scp(format!("failed to initiate SCP download: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| AppError::Scp(format!("failed to flush SCP init byte: {e}")))?;

    let mut first = [0u8; 1];
    let n = stream
        .read(&mut first)
        .await
        .map_err(|e| AppError::Scp(format!("failed reading SCP response: {e}")))?;
    if n == 0 {
        return Err(AppError::Scp("SCP stream closed before header".into()));
    }
    if first[0] == 1 || first[0] == 2 {
        let msg = read_line(&mut stream).await?;
        return Err(AppError::Scp(msg));
    }

    let rest_of_line = read_line(&mut stream).await?;
    let mut header_line = String::with_capacity(1 + rest_of_line.len());
    header_line.push(first[0] as char);
    header_line.push_str(&rest_of_line);

    let (total, _filename) = parse_scp_header(&header_line)?;

    stream
        .write_all(&[0u8])
        .await
        .map_err(|e| AppError::Scp(format!("failed to acknowledge SCP header: {e}")))?;
    stream
        .flush()
        .await
        .map_err(|e| AppError::Scp(format!("failed to flush SCP header ack: {e}")))?;

    let mut local_file = fs::File::create(local_path)
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;
    on_progress(0, total);

    let mut remaining = total;
    let mut transferred: u64 = 0;
    let mut buf = vec![0u8; CHUNK_SIZE];

    while remaining > 0 {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            let _ = stream.shutdown().await;
            let _ = local_file.flush().await;
            return Err(AppError::Cancelled);
        }
        let to_read = remaining.min(CHUNK_SIZE as u64) as usize;
        let read_n = stream
            .read(&mut buf[..to_read])
            .await
            .map_err(|e| AppError::Scp(format!("SCP data read failed: {e}")))?;
        if read_n == 0 {
            return Err(AppError::Scp("unexpected EOF during SCP download".into()));
        }
        local_file
            .write_all(&buf[..read_n])
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        remaining -= read_n as u64;
        transferred += read_n as u64;
        on_progress(transferred, total);
    }

    read_ack(&mut stream).await?;
    let _ = stream.write_all(&[0u8]).await;
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;

    local_file
        .flush()
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;
    Ok(transferred)
}

async fn run_exec_capture(
    mut channel: russh::Channel<russh::client::Msg>,
    command: &str,
) -> Result<String, AppError> {
    channel
        .exec(true, command)
        .await
        .map_err(|e| AppError::Scp(format!("failed to execute remote command: {e}")))?;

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
            return Err(AppError::Scp(if err_text.is_empty() {
                format!("remote command exited with status {code}")
            } else {
                err_text
            }));
        }
    }

    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

async fn exec_capture(conn: &ActiveConnection, command: &str) -> Result<String, AppError> {
    let (_lease, channel) = conn.open_exec_channel().await?;
    run_exec_capture(channel, command).await
}

async fn exec_capture_on_handle(
    ssh: &Handle<SshClientHandler>,
    command: &str,
) -> Result<String, AppError> {
    let channel = ssh
        .channel_open_session()
        .await
        .map_err(|e| AppError::Ssh(format!("failed to open SSH channel: {e}")))?;
    run_exec_capture(channel, command).await
}

pub async fn exec_pwd(ssh: &Handle<SshClientHandler>) -> Result<String, AppError> {
    let output = exec_capture_on_handle(ssh, "pwd").await?;
    let trimmed = output.trim();
    if trimmed.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(trimmed.to_string())
    }
}

pub async fn exec_stat_entry(
    conn: &ActiveConnection,
    path: &str,
) -> Result<Option<FileEntry>, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let cmd = format!("ls -ld -- {}", shell_quote(trimmed));
    let output = match exec_capture(conn, &cmd).await {
        Ok(out) => out,
        Err(_) => return Ok(None),
    };
    let Some(line) = output.lines().find(|l| !l.trim().is_empty()) else {
        return Ok(None);
    };
    let parts: Vec<&str> = line
        .split_whitespace()
        .collect();
    if parts.len() < 5 {
        return Ok(None);
    }
    let perms = parts[0];
    let is_dir = perms.starts_with('d');
    let is_symlink = perms.starts_with('l');
    let size = if is_dir {
        0
    } else {
        parts[4].parse::<u64>().unwrap_or(0)
    };
    let name = trimmed
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed)
        .to_string();

    Ok(Some(FileEntry {
        name,
        path: trimmed.to_string(),
        is_dir,
        is_symlink,
        size,
        modified_ms: None,
        permissions: perms.get(1..).map(|s| s.to_string()),
    }))
}

pub async fn exec_list_dir(
    conn: &ActiveConnection,
    path: &str,
) -> Result<Vec<FileEntry>, AppError> {
    let base = if path.trim().is_empty() { "." } else { path.trim() };
    let cmd = format!("ls -la -- {}", shell_quote(base));
    let output = exec_capture(conn, &cmd).await?;

    let mut entries = Vec::new();
    for line in output.lines() {
        if line.starts_with("total ") || line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(9, char::is_whitespace).filter(|s| !s.is_empty()).collect();
        if parts.len() < 9 {
            // Re-split preserving spaces inside filenames via token scanning
            let mut tokens = Vec::new();
            let mut rest = line;
            for _ in 0..8 {
                rest = rest.trim_start();
                let Some(idx) = rest.find(char::is_whitespace) else {
                    break;
                };
                tokens.push(&rest[..idx]);
                rest = &rest[idx..];
            }
            let name_raw = rest.trim_start();
            if tokens.len() < 8 || name_raw.is_empty() {
                continue;
            }
            let perms = tokens[0];
            let is_dir = perms.starts_with('d');
            let is_symlink = perms.starts_with('l');
            let name = if is_symlink {
                name_raw.split(" -> ").next().unwrap_or(name_raw)
            } else {
                name_raw
            };
            if name == "." || name == ".." {
                continue;
            }
            let size = if is_dir {
                0
            } else {
                tokens[4].parse::<u64>().unwrap_or(0)
            };
            let full_path = join_remote_path(base, name);
            entries.push(FileEntry {
                name: name.to_string(),
                path: full_path,
                is_dir,
                is_symlink,
                size,
                modified_ms: None,
                permissions: perms.get(1..).map(|s| s.to_string()),
            });
            continue;
        }

        let perms = parts[0];
        let is_dir = perms.starts_with('d');
        let is_symlink = perms.starts_with('l');
        let name_raw = parts[8];
        let name = if is_symlink {
            name_raw.split(" -> ").next().unwrap_or(name_raw)
        } else {
            name_raw
        };
        if name == "." || name == ".." {
            continue;
        }
        let size = if is_dir {
            0
        } else {
            parts[4].parse::<u64>().unwrap_or(0)
        };
        let full_path = join_remote_path(base, name);

        entries.push(FileEntry {
            name: name.to_string(),
            path: full_path,
            is_dir,
            is_symlink,
            size,
            modified_ms: None,
            permissions: perms.get(1..).map(|s| s.to_string()),
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(entries)
}

pub async fn exec_create_dir(conn: &ActiveConnection, path: &str) -> Result<(), AppError> {
    let cmd = format!("mkdir -- {}", shell_quote(path));
    let _ = exec_capture(conn, &cmd).await?;
    Ok(())
}

pub async fn exec_mkdir_p(conn: &ActiveConnection, path: &str) -> Result<(), AppError> {
    let cmd = format!("mkdir -p -- {}", shell_quote(path));
    let _ = exec_capture(conn, &cmd).await?;
    Ok(())
}

pub async fn exec_rename_entry(
    conn: &ActiveConnection,
    from: &str,
    to: &str,
) -> Result<(), AppError> {
    let cmd = format!("mv -- {} {}", shell_quote(from), shell_quote(to));
    let _ = exec_capture(conn, &cmd).await?;
    Ok(())
}

pub async fn exec_delete_entry(
    conn: &ActiveConnection,
    path: &str,
    is_dir: bool,
) -> Result<(), AppError> {
    let trimmed = path.trim();
    let normalized = if trimmed.len() > 1 {
        trimmed.trim_end_matches('/')
    } else {
        trimmed
    };
    if normalized.is_empty()
        || normalized == "/"
        || normalized == "."
        || normalized == ".."
        || normalized.ends_with("/.")
        || normalized.ends_with("/..")
    {
        return Err(AppError::InvalidInput(format!(
            "Refusing to delete unsafe path '{path}'"
        )));
    }
    let cmd = if is_dir {
        format!("rm -rf -- {}", shell_quote(trimmed))
    } else {
        format!("rm -f -- {}", shell_quote(trimmed))
    };
    let _ = exec_capture(conn, &cmd).await?;
    Ok(())
}

fn join_remote_path(base: &str, name: &str) -> String {
    if base.ends_with('/') {
        format!("{base}{name}")
    } else {
        format!("{base}/{name}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_quote_escapes_single_quotes_and_spaces() {
        assert_eq!(shell_quote("/tmp/my file.txt"), "'/tmp/my file.txt'");
        assert_eq!(shell_quote("/tmp/it's here"), "'/tmp/it'\\''s here'");
        assert_eq!(shell_quote("simple"), "'simple'");
    }

    #[test]
    fn parse_scp_header_valid_and_invalid() {
        let (size, name) = parse_scp_header("C0644 4096 report final.pdf\n").unwrap();
        assert_eq!(size, 4096);
        assert_eq!(name, "report final.pdf");

        assert!(parse_scp_header("D0755 0 dir").is_err());
        assert!(parse_scp_header("C0644 notanumber file.txt").is_err());
    }
}
