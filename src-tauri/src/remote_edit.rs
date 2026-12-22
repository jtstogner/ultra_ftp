use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;
use tokio::fs;
use tokio::sync::Mutex;
use tokio::task::AbortHandle;
use tracing::{info, warn};

use crate::error::AppError;
use crate::models::{RemoteEditChangedEvent, RemoteEditSession};

const POLL_INTERVAL: Duration = Duration::from_millis(750);
const DEBOUNCE_DELAY: Duration = Duration::from_millis(250);

pub struct ActiveRemoteEdit {
    pub session: RemoteEditSession,
    pub last_synced_hash: Arc<Mutex<u64>>,
    pub last_notified_hash: Arc<Mutex<u64>>,
    pub temp_dir: PathBuf,
    pub abort_handle: AbortHandle,
}

/// Quote-aware command line parser supporting single and double quotes while
/// preserving backslashes (important for Windows paths like `C:\Program Files\...`).
pub fn parse_command_line(cmd: &str) -> Option<(String, Vec<String>)> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;
    let mut chars = cmd.chars().peekable();

    while let Some(ch) = chars.next() {
        // Only treat backslash as an escape when directly escaping a double quote inside double quotes.
        if ch == '\\' && in_double && matches!(chars.peek(), Some('"')) {
            if let Some(escaped) = chars.next() {
                current.push(escaped);
                has_token = true;
            }
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            has_token = true;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            has_token = true;
            continue;
        }
        if ch.is_whitespace() && !in_single && !in_double {
            if has_token {
                parts.push(std::mem::take(&mut current));
                has_token = false;
            }
            continue;
        }
        current.push(ch);
        has_token = true;
    }

    if has_token {
        parts.push(current);
    }

    if parts.is_empty() {
        return None;
    }

    let program = parts.remove(0);
    Some((program, parts))
}

/// Computes a deterministic 64-bit FNV-1a hash and byte size for a file.
pub async fn hash_file(path: &Path) -> Result<(u64, u64), AppError> {
    let bytes = fs::read(path).await?;
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in &bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    Ok((hash, bytes.len() as u64))
}

pub fn launch_editor(
    app: &AppHandle,
    default_editor: Option<&str>,
    file_path: &Path,
) -> Result<(), AppError> {
    let editor_cmd = default_editor
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(cmd) = editor_cmd {
        let (program, args) = parse_command_line(cmd)
            .ok_or_else(|| AppError::InvalidInput("Default editor command is empty".into()))?;

        #[cfg(target_os = "macos")]
        let spawn_result = {
            if program.ends_with(".app") {
                Command::new("open")
                    .arg("-a")
                    .arg(&program)
                    .args(&args)
                    .arg(file_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
            } else {
                let direct = Command::new(&program)
                    .args(&args)
                    .arg(file_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();

                match direct {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        let homebrew_path = Path::new("/opt/homebrew/bin").join(&program);
                        let usr_local_path = Path::new("/usr/local/bin").join(&program);
                        if homebrew_path.exists() {
                            Command::new(homebrew_path)
                                .args(&args)
                                .arg(file_path)
                                .stdin(Stdio::null())
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .spawn()
                        } else if usr_local_path.exists() {
                            Command::new(usr_local_path)
                                .args(&args)
                                .arg(file_path)
                                .stdin(Stdio::null())
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .spawn()
                        } else {
                            let app_name = match program.as_str() {
                                "code" => Some("Visual Studio Code"),
                                "cursor" => Some("Cursor"),
                                "zed" => Some("Zed"),
                                "subl" => Some("Sublime Text"),
                                _ => None,
                            };
                            if let Some(name) = app_name {
                                Command::new("open")
                                    .arg("-a")
                                    .arg(name)
                                    .args(&args)
                                    .arg(file_path)
                                    .stdin(Stdio::null())
                                    .stdout(Stdio::null())
                                    .stderr(Stdio::null())
                                    .spawn()
                            } else {
                                Err(e)
                            }
                        }
                    }
                    other => other,
                }
            }
        };

        #[cfg(target_os = "windows")]
        let spawn_result = {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let direct = Command::new(&program)
                .args(&args)
                .arg(file_path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();

            match direct {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Command::new("cmd")
                    .args(["/C", &program])
                    .args(&args)
                    .arg(file_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn(),
                other => other,
            }
        };

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let spawn_result = Command::new(&program)
            .args(&args)
            .arg(file_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();

        spawn_result.map_err(|e| {
            AppError::InvalidInput(format!(
                "Failed to launch editor '{program}': {e}. Check your Default Editor setting."
            ))
        })?;

        info!("Opened '{}' with custom editor '{}'", file_path.display(), program);
        Ok(())
    } else {
        app.opener()
            .open_path(file_path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|e| {
                AppError::InvalidInput(format!(
                    "Failed to open file with system default editor: {e}"
                ))
            })?;
        info!("Opened '{}' with system default editor", file_path.display());
        Ok(())
    }
}

pub fn spawn_watcher(
    app: AppHandle,
    session: RemoteEditSession,
    last_synced_hash: Arc<Mutex<u64>>,
    last_notified_hash: Arc<Mutex<u64>>,
) -> AbortHandle {
    let path = PathBuf::from(&session.local_temp_path);
    let handle = tokio::spawn(async move {
        let mut interval = tokio::time::interval(POLL_INTERVAL);
        interval.tick().await;

        loop {
            interval.tick().await;

            let (hash1, _size1) = match hash_file(&path).await {
                Ok(v) => v,
                Err(_) => continue, // File may be mid atomic-rename save
            };

            let synced = *last_synced_hash.lock().await;
            let notified = *last_notified_hash.lock().await;
            if hash1 == synced || hash1 == notified {
                continue;
            }

            // Debounce to let editors finish writing.
            tokio::time::sleep(DEBOUNCE_DELAY).await;

            let (hash2, size2) = match hash_file(&path).await {
                Ok(v) => v,
                Err(_) => continue,
            };

            let synced_after = *last_synced_hash.lock().await;
            let mut notified_guard = last_notified_hash.lock().await;
            if hash2 == synced_after || hash2 == *notified_guard {
                continue;
            }

            *notified_guard = hash2;
            drop(notified_guard);

            info!(
                "Detected local save for remote edit '{}' ({})",
                session.file_name, session.remote_path
            );

            let _ = app.emit(
                "remote-edit://changed",
                RemoteEditChangedEvent {
                    edit_id: session.edit_id.clone(),
                    remote_path: session.remote_path.clone(),
                    local_temp_path: session.local_temp_path.clone(),
                    file_name: session.file_name.clone(),
                    session_id: session.session_id.clone(),
                    size: size2,
                },
            );
        }
    });

    handle.abort_handle()
}

pub fn cleanup_edit(edit: ActiveRemoteEdit) {
    edit.abort_handle.abort();
    if let Err(err) = std::fs::remove_dir_all(&edit.temp_dir) {
        if err.kind() != std::io::ErrorKind::NotFound {
            warn!(
                "Failed to remove temporary edit directory '{}': {err}",
                edit.temp_dir.display()
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn parse_command_line_handles_args_and_quotes() {
        assert_eq!(parse_command_line("   "), None);

        let (prog, args) = parse_command_line("code --reuse-window --wait").unwrap();
        assert_eq!(prog, "code");
        assert_eq!(args, vec!["--reuse-window", "--wait"]);

        let (prog2, args2) =
            parse_command_line("\"/usr/local/bin/My Editor\" 'arg one'").unwrap();
        assert_eq!(prog2, "/usr/local/bin/My Editor");
        assert_eq!(args2, vec!["arg one"]);
    }

    #[test]
    fn parse_command_line_preserves_windows_paths() {
        let (prog, args) =
            parse_command_line("\"C:\\Program Files\\Notepad++\\notepad++.exe\" -multiInst")
                .unwrap();
        assert_eq!(prog, "C:\\Program Files\\Notepad++\\notepad++.exe");
        assert_eq!(args, vec!["-multiInst"]);

        let (prog2, args2) = parse_command_line("C:\\Tools\\edit.exe --wait").unwrap();
        assert_eq!(prog2, "C:\\Tools\\edit.exe");
        assert_eq!(args2, vec!["--wait"]);
    }

    #[tokio::test]
    async fn hash_file_detects_content_changes() {
        let dir = std::env::temp_dir().join(format!("ultra_ftp_hash_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.txt");

        std::fs::write(&file, b"hello").unwrap();
        let (h1, len1) = hash_file(&file).await.unwrap();
        assert_eq!(len1, 5);

        std::fs::write(&file, b"hello").unwrap();
        let (h2, _) = hash_file(&file).await.unwrap();
        assert_eq!(h1, h2);

        std::fs::write(&file, b"hello world").unwrap();
        let (h3, len3) = hash_file(&file).await.unwrap();
        assert_ne!(h1, h3);
        assert_eq!(len3, 11);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
