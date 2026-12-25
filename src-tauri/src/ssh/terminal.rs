use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use russh::client;
use russh::{ChannelMsg, ChannelWriteHalf};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::error::AppError;
use crate::ssh::scp::shell_quote;
use crate::ssh::{ActiveConnection, ChannelLease};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDataEvent {
    pub terminal_id: String,
    pub data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalClosedEvent {
    pub terminal_id: String,
}

struct TerminalSession {
    session_id: String,
    writer: Arc<ChannelWriteHalf<client::Msg>>,
    closed: Arc<AtomicBool>,
    reader_task: JoinHandle<()>,
}

/// Manages active interactive SSH PTY terminal sessions.
#[derive(Clone, Default)]
pub struct TerminalManager {
    sessions: Arc<Mutex<HashMap<String, TerminalSession>>>,
}

fn clamp_dimensions(cols: u32, rows: u32) -> (u32, u32) {
    let c = if cols == 0 { 80 } else { cols.clamp(2, 1000) };
    let r = if rows == 0 { 24 } else { rows.clamp(2, 500) };
    (c, r)
}

/// Decodes incoming SSH bytes into UTF-8 while holding any incomplete trailing
/// multi-byte sequence in `pending` until the next packet arrives.
fn decode_utf8_chunk(pending: &mut Vec<u8>, incoming: &[u8]) -> String {
    pending.extend_from_slice(incoming);
    let mut output = String::new();

    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                output.push_str(valid);
                pending.clear();
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    // Safe because from_utf8 guaranteed 0..valid_up_to is valid UTF-8.
                    let valid = std::str::from_utf8(&pending[..valid_up_to]).unwrap();
                    output.push_str(valid);
                }
                match err.error_len() {
                    Some(invalid_len) => {
                        output.push(char::REPLACEMENT_CHARACTER);
                        pending.drain(..valid_up_to + invalid_len);
                    }
                    None => {
                        // Incomplete multi-byte sequence at the end of the chunk; keep it.
                        pending.drain(..valid_up_to);
                        break;
                    }
                }
            }
        }
    }

    output
}

fn emit_closed_once(app: &AppHandle, terminal_id: &str, closed: &AtomicBool) {
    if !closed.swap(true, Ordering::AcqRel) {
        let _ = app.emit(
            "terminal://closed",
            TerminalClosedEvent {
                terminal_id: terminal_id.to_string(),
            },
        );
    }
}

impl TerminalManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Opens an interactive PTY shell on `conn`, spawns a background reader task emitting
    /// `terminal://data` and `terminal://closed` events, and returns the new `terminal_id`.
    pub async fn open_terminal(
        &self,
        app: AppHandle,
        conn: &ActiveConnection,
        cols: u32,
        rows: u32,
        initial_dir: Option<&str>,
    ) -> Result<String, AppError> {
        let (cols, rows) = clamp_dimensions(cols, rows);
        let (lease, channel) = conn.open_exec_channel().await?;

        channel
            .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
            .await
            .map_err(|e| AppError::Ssh(format!("failed to request PTY: {e}")))?;

        channel
            .request_shell(true)
            .await
            .map_err(|e| AppError::Ssh(format!("failed to request shell: {e}")))?;

        let (mut read_half, write_half) = channel.split();
        let writer = Arc::new(write_half);

        if let Some(dir) = initial_dir.map(str::trim).filter(|d| !d.is_empty() && !d.contains('\0')) {
            let cmd = format!("cd -- {}\n", shell_quote(dir));
            let _ = writer.data_bytes(cmd.into_bytes()).await;
        }

        let terminal_id = Uuid::new_v4().to_string();
        let closed = Arc::new(AtomicBool::new(false));

        let sessions_clone = Arc::clone(&self.sessions);
        let tid_clone = terminal_id.clone();
        let closed_clone = Arc::clone(&closed);
        let app_clone = app.clone();

        let reader_task = tokio::spawn(async move {
            let _lease: ChannelLease = lease;
            let mut pending = Vec::<u8>::new();

            while let Some(msg) = read_half.wait().await {
                match msg {
                    ChannelMsg::Data { data } => {
                        let text = decode_utf8_chunk(&mut pending, &data);
                        if !text.is_empty() {
                            let _ = app_clone.emit(
                                "terminal://data",
                                TerminalDataEvent {
                                    terminal_id: tid_clone.clone(),
                                    data: text,
                                },
                            );
                        }
                    }
                    ChannelMsg::ExtendedData { data, ext: 1 } => {
                        let text = decode_utf8_chunk(&mut pending, &data);
                        if !text.is_empty() {
                            let _ = app_clone.emit(
                                "terminal://data",
                                TerminalDataEvent {
                                    terminal_id: tid_clone.clone(),
                                    data: text,
                                },
                            );
                        }
                    }
                    ChannelMsg::Eof | ChannelMsg::Close => break,
                    _ => {}
                }
            }

            if !pending.is_empty() {
                let tail = String::from_utf8_lossy(&pending).into_owned();
                let _ = app_clone.emit(
                    "terminal://data",
                    TerminalDataEvent {
                        terminal_id: tid_clone.clone(),
                        data: tail,
                    },
                );
            }

            {
                let mut map = sessions_clone.lock().await;
                map.remove(&tid_clone);
            }

            emit_closed_once(&app_clone, &tid_clone, &closed_clone);
        });

        let session = TerminalSession {
            session_id: conn.session_id.clone(),
            writer,
            closed,
            reader_task,
        };

        let mut map = self.sessions.lock().await;
        map.insert(terminal_id.clone(), session);
        Ok(terminal_id)
    }

    pub async fn write_terminal(&self, terminal_id: &str, data: &str) -> Result<(), AppError> {
        let writer = {
            let map = self.sessions.lock().await;
            map.get(terminal_id).map(|s| Arc::clone(&s.writer))
        }
        .ok_or_else(|| AppError::Ssh(format!("Terminal session '{terminal_id}' not found")))?;

        writer
            .data_bytes(data.as_bytes().to_vec())
            .await
            .map_err(|e| AppError::Ssh(format!("failed to write to terminal: {e}")))
    }

    pub async fn resize_terminal(
        &self,
        terminal_id: &str,
        cols: u32,
        rows: u32,
    ) -> Result<(), AppError> {
        let (cols, rows) = clamp_dimensions(cols, rows);
        let writer = {
            let map = self.sessions.lock().await;
            map.get(terminal_id).map(|s| Arc::clone(&s.writer))
        }
        .ok_or_else(|| AppError::Ssh(format!("Terminal session '{terminal_id}' not found")))?;

        writer
            .window_change(cols, rows, 0, 0)
            .await
            .map_err(|e| AppError::Ssh(format!("failed to resize terminal: {e}")))
    }

    pub async fn close_terminal(&self, terminal_id: &str) -> Result<(), AppError> {
        let session = {
            let mut map = self.sessions.lock().await;
            map.remove(terminal_id)
        };
        if let Some(session) = session {
            shutdown_session(session).await;
        }
        Ok(())
    }

    pub async fn close_all_for_session(&self, session_id: &str) {
        let removed: Vec<TerminalSession> = {
            let mut map = self.sessions.lock().await;
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, s)| s.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };

        for session in removed {
            shutdown_session(session).await;
        }
    }
}

async fn shutdown_session(session: TerminalSession) {
    let _ = tokio::time::timeout(Duration::from_millis(500), session.writer.eof()).await;
    let _ = tokio::time::timeout(Duration::from_millis(500), session.writer.close()).await;
    let mut task = session.reader_task;
    if tokio::time::timeout(Duration::from_millis(300), &mut task)
        .await
        .is_err()
    {
        task.abort();
        session.closed.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_utf8_chunk_handles_split_multibyte_sequences() {
        let mut pending = Vec::new();
        let bytes = "hello 🚀!".as_bytes();
        // Split right in the middle of the 4-byte emoji.
        let part1 = decode_utf8_chunk(&mut pending, &bytes[..8]);
        assert_eq!(part1, "hello ");
        assert_eq!(pending.len(), 2);

        let part2 = decode_utf8_chunk(&mut pending, &bytes[8..]);
        assert_eq!(part2, "🚀!");
        assert!(pending.is_empty());
    }

    #[test]
    fn decode_utf8_chunk_replaces_invalid_bytes() {
        let mut pending = Vec::new();
        let out = decode_utf8_chunk(&mut pending, &[b'a', 0xff, b'b']);
        assert_eq!(out, "a\u{FFFD}b");
        assert!(pending.is_empty());
    }

    #[test]
    fn clamp_dimensions_normalizes_zero_and_huge_values() {
        assert_eq!(clamp_dimensions(0, 0), (80, 24));
        assert_eq!(clamp_dimensions(1, 1), (2, 2));
        assert_eq!(clamp_dimensions(5000, 9999), (1000, 500));
        assert_eq!(clamp_dimensions(120, 40), (120, 40));
    }
}
