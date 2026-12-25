use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FilePermissions, OpenFlags};
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::task::JoinSet;

use crate::error::AppError;
use crate::models::{DeletePhase, DeleteTarget, FileEntry};
use crate::transfer_limiter::ConcurrencyLimiter;

const CHUNK_SIZE: usize = 64 * 1024;

pub async fn stat_entry(sftp: &SftpSession, path: &str) -> Result<Option<FileEntry>, AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let meta = match sftp.metadata(trimmed).await {
        Ok(m) => m,
        Err(_) => return Ok(None),
    };
    let is_symlink = sftp
        .symlink_metadata(trimmed)
        .await
        .map(|sm| sm.file_type().is_symlink())
        .unwrap_or(false);
    let is_dir = meta.is_dir();
    let size = if is_dir { 0 } else { meta.size.unwrap_or(0) };
    let modified_ms = meta.mtime.map(|s| u64::from(s) * 1000);
    let permissions = meta
        .permissions
        .map(|mode| FilePermissions::from(mode).to_string());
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
        modified_ms,
        permissions,
    }))
}

pub async fn list_dir(sftp: &SftpSession, path: &str) -> Result<Vec<FileEntry>, AppError> {
    let target = if path.trim().is_empty() { "." } else { path };
    let read_dir = sftp
        .read_dir(target)
        .await
        .map_err(|e| AppError::Sftp(format!("failed to read remote directory '{target}': {e}")))?;

    let mut entries = Vec::new();
    for entry in read_dir {
        let name = entry.file_name().to_string();
        let full_path = entry.path().to_string();
        let file_type = entry.file_type();
        let meta = entry.metadata();

        let is_dir = file_type.is_dir();
        let is_symlink = file_type.is_symlink();
        let size = if is_dir { 0 } else { meta.size.unwrap_or(0) };
        let modified_ms = meta.mtime.map(|s| u64::from(s) * 1000);
        let permissions = meta
            .permissions
            .map(|mode| FilePermissions::from(mode).to_string());

        entries.push(FileEntry {
            name,
            path: full_path,
            is_dir,
            is_symlink,
            size,
            modified_ms,
            permissions,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(entries)
}

pub async fn upload_file<F>(
    sftp: &SftpSession,
    local_path: impl AsRef<Path>,
    remote_path: &str,
    mut on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    let local_path = local_path.as_ref();
    let mut local_file = fs::File::open(local_path)
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;
    let total = local_file
        .metadata()
        .await
        .map_err(|e| AppError::io_path(local_path, e))?
        .len();

    let mut remote_file = sftp
        .open_with_flags(
            remote_path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|e| AppError::Sftp(format!("failed to open remote file '{remote_path}': {e}")))?;

    on_progress(0, total);

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut transferred: u64 = 0;

    loop {
        let n = local_file
            .read(&mut buf)
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        if n == 0 {
            break;
        }
        remote_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| AppError::Sftp(format!("remote write failed: {e}")))?;
        transferred += n as u64;
        on_progress(transferred, total);
    }

    remote_file
        .flush()
        .await
        .map_err(|e| AppError::Sftp(format!("remote flush failed: {e}")))?;
    remote_file
        .shutdown()
        .await
        .map_err(|e| AppError::Sftp(format!("remote close failed: {e}")))?;

    Ok(transferred)
}

pub async fn download_file<F>(
    sftp: &SftpSession,
    remote_path: &str,
    local_path: impl AsRef<Path>,
    mut on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    let local_path = local_path.as_ref();
    let total = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| AppError::Sftp(format!("failed to stat remote file '{remote_path}': {e}")))?
        .size
        .unwrap_or(0);

    let mut remote_file = sftp
        .open_with_flags(remote_path, OpenFlags::READ)
        .await
        .map_err(|e| AppError::Sftp(format!("failed to open remote file '{remote_path}': {e}")))?;

    let mut local_file = fs::File::create(local_path)
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;
    on_progress(0, total);

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut transferred: u64 = 0;

    loop {
        let n = remote_file
            .read(&mut buf)
            .await
            .map_err(|e| AppError::Sftp(format!("remote read failed: {e}")))?;
        if n == 0 {
            break;
        }
        local_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        transferred += n as u64;
        on_progress(transferred, total);
    }

    local_file
        .flush()
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;
    Ok(transferred)
}

pub async fn create_dir(sftp: &SftpSession, path: &str) -> Result<(), AppError> {
    sftp.create_dir(path)
        .await
        .map_err(|e| AppError::Sftp(format!("failed to create directory '{path}': {e}")))
}

/// Creates a directory with a single SFTP RPC when its parent already exists,
/// succeeding idempotently if it already exists or falling back to `ensure_dir`
/// if intermediate parent directories are missing.
pub async fn create_dir_if_missing(sftp: &SftpSession, path: &str) -> Result<(), AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Ok(());
    }
    if sftp.create_dir(trimmed).await.is_ok() {
        return Ok(());
    }
    if sftp.metadata(trimmed).await.is_ok() {
        return Ok(());
    }
    ensure_dir(sftp, trimmed).await
}

pub async fn ensure_dir(sftp: &SftpSession, path: &str) -> Result<(), AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed == "/" {
        return Ok(());
    }
    if sftp.metadata(trimmed).await.is_ok() {
        return Ok(());
    }

    let is_abs = trimmed.starts_with('/');
    let mut current = if is_abs {
        String::from("/")
    } else {
        String::new()
    };

    for part in trimmed.split('/').filter(|p| !p.is_empty()) {
        if current.is_empty() || current == "/" {
            current.push_str(part);
        } else {
            current.push('/');
            current.push_str(part);
        }

        if sftp.metadata(&current).await.is_ok() {
            continue;
        }
        if let Err(err) = sftp.create_dir(&current).await {
            if sftp.metadata(&current).await.is_err() {
                return Err(AppError::Sftp(format!(
                    "failed to create directory '{current}': {err}"
                )));
            }
        }
    }

    Ok(())
}

pub async fn rename_entry(sftp: &SftpSession, from: &str, to: &str) -> Result<(), AppError> {
    sftp.rename(from, to)
        .await
        .map_err(|e| AppError::Sftp(format!("failed to rename '{from}' to '{to}': {e}")))
}

fn validate_deletable_remote_path(path: &str) -> Result<&str, AppError> {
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
    Ok(trimmed)
}

pub async fn delete_entries<F>(
    sftp: Arc<SftpSession>,
    targets: &[DeleteTarget],
    limiter: Arc<ConcurrencyLimiter>,
    on_progress: F,
) -> Result<(), AppError>
where
    F: Fn(DeletePhase, u32, u32, Option<String>) + Send + Sync + 'static,
{
    if targets.is_empty() {
        return Err(AppError::InvalidInput("No items specified for deletion".into()));
    }

    let mut validated: Vec<(&str, bool)> = Vec::with_capacity(targets.len());
    for target in targets {
        let valid = validate_deletable_remote_path(&target.path)?;
        validated.push((valid, target.is_dir));
    }

    let on_progress = Arc::new(on_progress);

    // Phase 1: Scan all target entries, deduplicating overlapping paths.
    let mut dirs_to_scan: VecDeque<String> = VecDeque::new();
    let mut dirs_to_remove: Vec<String> = Vec::new();
    let mut files_to_remove: Vec<String> = Vec::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    let mut seen_files: HashSet<String> = HashSet::new();

    for (target, is_dir) in validated {
        if !is_dir {
            if seen_files.insert(target.to_string()) {
                files_to_remove.push(target.to_string());
            }
            continue;
        }
        let is_symlink = sftp
            .symlink_metadata(target)
            .await
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false);
        if is_symlink {
            if seen_files.insert(target.to_string()) {
                files_to_remove.push(target.to_string());
            }
        } else if seen_dirs.insert(target.to_string()) {
            dirs_to_scan.push_back(target.to_string());
            dirs_to_remove.push(target.to_string());
        }
    }

    while let Some(dir) = dirs_to_scan.pop_front() {
        on_progress(
            DeletePhase::Scanning,
            0,
            (files_to_remove.len() + dirs_to_remove.len()) as u32,
            Some(dir.clone()),
        );

        let entries = sftp.read_dir(&dir).await.map_err(|e| {
            AppError::Sftp(format!("failed to read remote directory '{dir}': {e}"))
        })?;

        for entry in entries {
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let entry_path = entry.path().to_string();
            let ft = entry.file_type();
            if ft.is_dir() && !ft.is_symlink() {
                if seen_dirs.insert(entry_path.clone()) {
                    dirs_to_scan.push_back(entry_path.clone());
                    dirs_to_remove.push(entry_path);
                }
            } else if seen_files.insert(entry_path.clone()) {
                files_to_remove.push(entry_path);
            }
        }
    }

    let total = (files_to_remove.len() + dirs_to_remove.len()) as u32;
    let deleted = Arc::new(AtomicU32::new(0));
    on_progress(DeletePhase::Deleting, 0, total, None);

    // Phase 2A: Delete all files and symlinks in parallel, bounded by `limiter`.
    if !files_to_remove.is_empty() {
        let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
        for file_path in files_to_remove {
            let sftp_clone = Arc::clone(&sftp);
            let limiter_clone = Arc::clone(&limiter);
            let progress_clone = Arc::clone(&on_progress);
            let deleted_clone = Arc::clone(&deleted);

            join_set.spawn(async move {
                let _permit = limiter_clone.acquire().await;
                sftp_clone.remove_file(&file_path).await.map_err(|e| {
                    AppError::Sftp(format!("failed to remove file '{file_path}': {e}"))
                })?;
                let done = deleted_clone.fetch_add(1, Ordering::Relaxed) + 1;
                progress_clone(DeletePhase::Deleting, done, total, Some(file_path));
                Ok(())
            });
        }

        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    join_set.abort_all();
                    return Err(e);
                }
                Err(join_err) if !join_err.is_cancelled() => {
                    join_set.abort_all();
                    return Err(AppError::Sftp(format!(
                        "Remote file deletion task panicked: {join_err}"
                    )));
                }
                Err(_) => {}
            }
        }
    }

    // Phase 2B: Delete directories deepest-first, running each depth level in parallel.
    let mut dirs_by_depth: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for dir in dirs_to_remove {
        let depth = dir
            .trim_end_matches('/')
            .bytes()
            .filter(|&b| b == b'/')
            .count();
        dirs_by_depth.entry(depth).or_default().push(dir);
    }

    for (_depth, dirs_at_depth) in dirs_by_depth.into_iter().rev() {
        let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
        for dir in dirs_at_depth {
            let sftp_clone = Arc::clone(&sftp);
            let limiter_clone = Arc::clone(&limiter);
            let progress_clone = Arc::clone(&on_progress);
            let deleted_clone = Arc::clone(&deleted);

            join_set.spawn(async move {
                let _permit = limiter_clone.acquire().await;
                sftp_clone.remove_dir(&dir).await.map_err(|e| {
                    AppError::Sftp(format!("failed to remove directory '{dir}': {e}"))
                })?;
                let done = deleted_clone.fetch_add(1, Ordering::Relaxed) + 1;
                progress_clone(DeletePhase::Deleting, done, total, Some(dir));
                Ok(())
            });
        }

        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    join_set.abort_all();
                    return Err(e);
                }
                Err(join_err) if !join_err.is_cancelled() => {
                    join_set.abort_all();
                    return Err(AppError::Sftp(format!(
                        "Remote directory deletion task panicked: {join_err}"
                    )));
                }
                Err(_) => {}
            }
        }
    }

    on_progress(DeletePhase::Completed, total, total, None);
    Ok(())
}

#[allow(dead_code)]
pub async fn delete_entry<F>(
    sftp: Arc<SftpSession>,
    path: &str,
    is_dir: bool,
    limiter: Arc<ConcurrencyLimiter>,
    on_progress: F,
) -> Result<(), AppError>
where
    F: Fn(DeletePhase, u32, u32, Option<String>) + Send + Sync + 'static,
{
    delete_entries(
        sftp,
        &[DeleteTarget {
            path: path.to_string(),
            is_dir,
        }],
        limiter,
        on_progress,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_deletable_remote_path_rejects_root_and_dots() {
        assert!(validate_deletable_remote_path("").is_err());
        assert!(validate_deletable_remote_path("/").is_err());
        assert!(validate_deletable_remote_path(".").is_err());
        assert!(validate_deletable_remote_path("..").is_err());
        assert!(validate_deletable_remote_path("/tmp/.").is_err());
        assert!(validate_deletable_remote_path("/tmp/..").is_err());
        assert_eq!(
            validate_deletable_remote_path("/tmp/my-folder").unwrap(),
            "/tmp/my-folder"
        );
    }
}
