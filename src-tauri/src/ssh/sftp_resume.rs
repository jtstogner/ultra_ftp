use std::io::SeekFrom;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::error::AppError;

const CHUNK_SIZE: usize = 64 * 1024;

fn check_cancelled(cancel: Option<&AtomicBool>) -> Result<(), AppError> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        return Err(AppError::Sftp("Transfer cancelled".into()));
    }
    Ok(())
}

/// Uploads a local file to `remote_path` with optional resume `offset` and cooperative cancellation.
///
/// When `offset > 0`, both local and remote files are seeked to `offset` so writing continues
/// in place without truncating existing remote data. Checks `cancel` between chunks and returns
/// an error containing `"cancelled"` if triggered.
pub async fn upload_file_with_options<F>(
    sftp: &SftpSession,
    local_path: impl AsRef<Path>,
    remote_path: &str,
    offset: u64,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    check_cancelled(cancel)?;

    let local_path = local_path.as_ref();
    let mut local_file = fs::File::open(local_path)
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;
    let total = local_file
        .metadata()
        .await
        .map_err(|e| AppError::io_path(local_path, e))?
        .len();

    if offset > total {
        return Err(AppError::InvalidInput(format!(
            "Resume offset ({offset}) exceeds local file size ({total})"
        )));
    }
    if offset > 0 && offset == total {
        on_progress(total, total);
        return Ok(total);
    }

    let mut remote_file = if offset > 0 {
        let meta = sftp.metadata(remote_path).await.map_err(|e| {
            AppError::Sftp(format!(
                "failed to stat remote file '{remote_path}' for resume: {e}"
            ))
        })?;
        if let Some(remote_size) = meta.size {
            if remote_size < offset {
                return Err(AppError::InvalidInput(format!(
                    "Remote partial file size ({remote_size}) is smaller than resume offset ({offset})"
                )));
            }
        }

        local_file
            .seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;

        // Open without TRUNCATE or APPEND so SeekFrom::Start(offset) controls write offset.
        let mut file = sftp
            .open_with_flags(remote_path, OpenFlags::CREATE | OpenFlags::WRITE)
            .await
            .map_err(|e| {
                AppError::Sftp(format!(
                    "failed to open remote file '{remote_path}' for resume: {e}"
                ))
            })?;
        file.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| AppError::Sftp(format!("remote seek to {offset} failed: {e}")))?;
        file
    } else {
        sftp.open_with_flags(
            remote_path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|e| AppError::Sftp(format!("failed to open remote file '{remote_path}': {e}")))?
    };

    let mut transferred: u64 = offset;
    on_progress(transferred, total);

    let mut buf = vec![0u8; CHUNK_SIZE];

    loop {
        check_cancelled(cancel)?;
        let n = local_file
            .read(&mut buf)
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        if n == 0 {
            break;
        }
        check_cancelled(cancel)?;
        remote_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| AppError::Sftp(format!("remote write failed: {e}")))?;
        transferred += n as u64;
        on_progress(transferred, total);
    }

    check_cancelled(cancel)?;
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

/// Downloads `remote_path` to a local file with optional resume `offset` and cooperative
/// cancellation.
///
/// When `offset > 0`, both remote and local files are seeked to `offset` so writing continues
/// in place without truncating existing local data. Checks `cancel` between chunks and returns
/// an error containing `"cancelled"` if triggered.
pub async fn download_file_with_options<F>(
    sftp: &SftpSession,
    remote_path: &str,
    local_path: impl AsRef<Path>,
    offset: u64,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> Result<u64, AppError>
where
    F: FnMut(u64, u64),
{
    check_cancelled(cancel)?;

    let local_path = local_path.as_ref();
    let remote_size = sftp
        .metadata(remote_path)
        .await
        .map_err(|e| AppError::Sftp(format!("failed to stat remote file '{remote_path}': {e}")))?
        .size;
    let total = remote_size.unwrap_or(0);

    if let Some(known_total) = remote_size {
        if offset > known_total {
            return Err(AppError::InvalidInput(format!(
                "Resume offset ({offset}) exceeds remote file size ({known_total})"
            )));
        }
        if offset > 0 && offset == known_total {
            on_progress(known_total, known_total);
            return Ok(known_total);
        }
    }

    let mut local_file = if offset > 0 {
        // Open without truncate or append so seek(SeekFrom::Start(offset)) is authoritative.
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .open(local_path)
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        let local_len = file
            .metadata()
            .await
            .map_err(|e| AppError::io_path(local_path, e))?
            .len();
        if local_len < offset {
            return Err(AppError::InvalidInput(format!(
                "Local partial file size ({local_len}) is smaller than resume offset ({offset})"
            )));
        }
        file.seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        file
    } else {
        fs::File::create(local_path)
            .await
            .map_err(|e| AppError::io_path(local_path, e))?
    };

    let mut remote_file = sftp
        .open_with_flags(remote_path, OpenFlags::READ)
        .await
        .map_err(|e| AppError::Sftp(format!("failed to open remote file '{remote_path}': {e}")))?;

    if offset > 0 {
        remote_file
            .seek(SeekFrom::Start(offset))
            .await
            .map_err(|e| AppError::Sftp(format!("remote seek to {offset} failed: {e}")))?;
    }

    let mut transferred: u64 = offset;
    on_progress(transferred, total);

    let mut buf = vec![0u8; CHUNK_SIZE];

    loop {
        check_cancelled(cancel)?;
        let n = remote_file
            .read(&mut buf)
            .await
            .map_err(|e| AppError::Sftp(format!("remote read failed: {e}")))?;
        if n == 0 {
            break;
        }
        check_cancelled(cancel)?;
        local_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        transferred += n as u64;
        on_progress(transferred, total);
    }

    check_cancelled(cancel)?;
    local_file
        .flush()
        .await
        .map_err(|e| AppError::io_path(local_path, e))?;

    Ok(transferred)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_cancelled_allows_none_and_false() {
        assert!(check_cancelled(None).is_ok());
        let flag = AtomicBool::new(false);
        assert!(check_cancelled(Some(&flag)).is_ok());
    }

    #[test]
    fn check_cancelled_returns_cancelled_error_when_true() {
        let flag = AtomicBool::new(true);
        let err = check_cancelled(Some(&flag)).unwrap_err();
        assert!(
            err.to_string().to_lowercase().contains("cancelled"),
            "unexpected error message: {err}"
        );
    }
}
