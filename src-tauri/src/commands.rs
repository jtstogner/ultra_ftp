use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Mutex;
use tokio::task::JoinSet;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::AppError;
use crate::ftp;
use crate::local_fs;
use crate::models::{
    AppSettings, AuthMethod, ConnectOutcome, ConnectionConfig, ConnectionProfile, DeletePhase,
    DeleteProgressEvent, DeleteTarget, FileEntry, Protocol, RemoteEditSession, SaveProfileInput,
    SavedAuthType, SessionInfo, ThemePreference, TransferDirection, TransferProgressEvent,
    TransferRecord, TransferRequest, TransferStatus,
};
use crate::profiles;
use crate::remote_edit::{self, ActiveRemoteEdit};
use crate::settings;
use crate::ssh::config_import::ImportedSshHost;
use crate::ssh::tools::FilePreview;
use crate::ssh::{self, config_import, host_keys, scp, sftp, sftp_resume, tools, ConnectSshResult};
use crate::state::{ActiveSession, AppState};
use crate::transfer_control::{
    decide_conflict_action, ConflictAction, ConflictPolicy, SpeedTracker, TransferRegistry,
    DEFAULT_SPEED_WINDOW,
};
use crate::transfer_limiter::ConcurrencyLimiter;
use crate::vault;

struct TransferRegistryGuard<'a> {
    registry: &'a TransferRegistry,
    id: String,
}

impl Drop for TransferRegistryGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove(&self.id);
    }
}

fn is_cancelled_error(err: &AppError, cancel_token: &AtomicBool) -> bool {
    cancel_token.load(Ordering::Acquire)
        || matches!(err, AppError::Cancelled)
        || err.to_string().to_lowercase().contains("cancelled")
}

fn can_resume_transfer(
    protocol: Protocol,
    is_dir: bool,
    transferred: u64,
    total: u64,
) -> bool {
    matches!(protocol, Protocol::Sftp | Protocol::Ftp | Protocol::Ftps)
        && !is_dir
        && transferred > 0
        && (total == 0 || transferred < total)
}

const PROGRESS_BYTE_INTERVAL: u64 = 128 * 1024;
const PROGRESS_TIME_INTERVAL: Duration = Duration::from_millis(50);

fn group_dirs_by_depth(rel_dirs: &[String]) -> BTreeMap<usize, Vec<String>> {
    let mut grouped: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for rel in rel_dirs {
        let trimmed = rel.trim_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        let depth = trimmed.bytes().filter(|&b| b == b'/').count();
        grouped.entry(depth).or_default().push(trimmed.to_string());
    }
    grouped
}

#[allow(clippy::too_many_arguments)]
async fn create_remote_dirs_parallel(
    conn: &ActiveSession,
    limiter: &Arc<ConcurrencyLimiter>,
    remote_root: &str,
    rel_dirs: &[String],
    app: &AppHandle,
    transfer_id: &str,
    session_id: &str,
    cancel_token: &Arc<AtomicBool>,
    total_bytes: u64,
    total_files: u32,
) -> Result<(), AppError> {
    if cancel_token.load(Ordering::Acquire) {
        return Err(AppError::Cancelled);
    }
    match conn {
        ActiveSession::Ssh(ssh_conn) => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::ensure_dir(sftp_session, remote_root).await?;
            } else {
                scp::exec_mkdir_p(ssh_conn, remote_root).await?;
            }
        }
        ActiveSession::Ftp(ftp_conn) => {
            ftp_conn.ensure_dir(remote_root).await?;
        }
    }

    let total_dirs = rel_dirs.len();
    if total_dirs == 0 {
        return Ok(());
    }

    let created_count = Arc::new(AtomicUsize::new(0));
    let last_emit = Arc::new(std::sync::Mutex::new(Instant::now()));

    for (_depth, dirs_at_depth) in group_dirs_by_depth(rel_dirs) {
        if cancel_token.load(Ordering::Acquire) {
            return Err(AppError::Cancelled);
        }
        let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
        for rel_dir in dirs_at_depth {
            let target_dir = join_remote(remote_root, &rel_dir);
            let conn_clone = conn.clone();
            let limiter_clone = Arc::clone(limiter);
            let app_clone = app.clone();
            let id_clone = transfer_id.to_string();
            let sid_clone = session_id.to_string();
            let cancel_clone = Arc::clone(cancel_token);
            let created_clone = Arc::clone(&created_count);
            let last_emit_clone = Arc::clone(&last_emit);

            join_set.spawn(async move {
                let _permit = limiter_clone.acquire().await;
                if cancel_clone.load(Ordering::Acquire) {
                    return Err(AppError::Cancelled);
                }
                match &conn_clone {
                    ActiveSession::Ssh(ssh_conn) => {
                        if let Some(sftp_session) = &ssh_conn.sftp {
                            sftp::create_dir_if_missing(sftp_session, &target_dir).await?;
                        } else {
                            scp::exec_mkdir_p(ssh_conn, &target_dir).await?;
                        }
                    }
                    ActiveSession::Ftp(ftp_conn) => {
                        ftp_conn.create_dir_if_missing(&target_dir).await?;
                    }
                }

                let done = created_clone.fetch_add(1, Ordering::Relaxed) + 1;
                let should_emit = {
                    let mut guard = last_emit_clone.lock().unwrap_or_else(|e| e.into_inner());
                    if done == total_dirs || guard.elapsed() >= PROGRESS_TIME_INTERVAL {
                        *guard = Instant::now();
                        true
                    } else {
                        false
                    }
                };

                if should_emit {
                    let _ = app_clone.emit(
                        "transfer://progress",
                        TransferProgressEvent {
                            id: id_clone,
                            session_id: Some(sid_clone),
                            is_dir: true,
                            transferred_bytes: 0,
                            total_bytes,
                            files_total: Some(total_files),
                            files_completed: Some(0),
                            current_file: Some(format!(
                                "Creating directories ({done}/{total_dirs})…"
                            )),
                            speed_bytes_per_sec: 0.0,
                            eta_secs: None,
                            can_resume: false,
                            status: TransferStatus::Preparing,
                            error: None,
                        },
                    );
                }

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
                    return Err(AppError::Ssh(format!(
                        "Directory creation task panicked: {join_err}"
                    )));
                }
                Err(_) => {}
            }
        }
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn create_local_dirs_parallel(
    limiter: &Arc<ConcurrencyLimiter>,
    local_root: &Path,
    rel_dirs: &[String],
    app: &AppHandle,
    transfer_id: &str,
    session_id: &str,
    cancel_token: &Arc<AtomicBool>,
    total_bytes: u64,
    total_files: u32,
) -> Result<(), AppError> {
    if cancel_token.load(Ordering::Acquire) {
        return Err(AppError::Cancelled);
    }
    tokio::fs::create_dir_all(local_root)
        .await
        .map_err(|e| AppError::io_path(local_root, e))?;

    let total_dirs = rel_dirs.len();
    if total_dirs == 0 {
        return Ok(());
    }

    let created_count = Arc::new(AtomicUsize::new(0));
    let last_emit = Arc::new(std::sync::Mutex::new(Instant::now()));

    for (_depth, dirs_at_depth) in group_dirs_by_depth(rel_dirs) {
        if cancel_token.load(Ordering::Acquire) {
            return Err(AppError::Cancelled);
        }
        let mut resolved = Vec::with_capacity(dirs_at_depth.len());
        for rel_dir in dirs_at_depth {
            resolved.push(local_fs::resolve_safe_local_child(local_root, &rel_dir)?);
        }

        let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
        for target_dir in resolved {
            let limiter_clone = Arc::clone(limiter);
            let app_clone = app.clone();
            let id_clone = transfer_id.to_string();
            let sid_clone = session_id.to_string();
            let cancel_clone = Arc::clone(cancel_token);
            let created_clone = Arc::clone(&created_count);
            let last_emit_clone = Arc::clone(&last_emit);

            join_set.spawn(async move {
                let _permit = limiter_clone.acquire().await;
                if cancel_clone.load(Ordering::Acquire) {
                    return Err(AppError::Cancelled);
                }
                tokio::fs::create_dir_all(&target_dir)
                    .await
                    .map_err(|e| AppError::io_path(&target_dir, e))?;

                let done = created_clone.fetch_add(1, Ordering::Relaxed) + 1;
                let should_emit = {
                    let mut guard = last_emit_clone.lock().unwrap_or_else(|e| e.into_inner());
                    if done == total_dirs || guard.elapsed() >= PROGRESS_TIME_INTERVAL {
                        *guard = Instant::now();
                        true
                    } else {
                        false
                    }
                };

                if should_emit {
                    let _ = app_clone.emit(
                        "transfer://progress",
                        TransferProgressEvent {
                            id: id_clone,
                            session_id: Some(sid_clone),
                            is_dir: true,
                            transferred_bytes: 0,
                            total_bytes,
                            files_total: Some(total_files),
                            files_completed: Some(0),
                            current_file: Some(format!(
                                "Creating local folders ({done}/{total_dirs})…"
                            )),
                            speed_bytes_per_sec: 0.0,
                            eta_secs: None,
                            can_resume: false,
                            status: TransferStatus::Preparing,
                            error: None,
                        },
                    );
                }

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
                    return Err(AppError::Io(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        format!("Local directory task panicked: {join_err}"),
                    )));
                }
                Err(_) => {}
            }
        }
    }

    Ok(())
}

fn join_remote(base: &str, rel: &str) -> String {
    let clean_base = if base.len() > 1 {
        base.trim_end_matches('/')
    } else {
        base
    };
    let clean_rel = rel.trim_start_matches('/');
    if clean_rel.is_empty() {
        return clean_base.to_string();
    }
    if clean_base == "/" || clean_base.is_empty() {
        format!("/{clean_rel}")
    } else {
        format!("{clean_base}/{clean_rel}")
    }
}

async fn collect_remote_tree(
    conn: &ActiveSession,
    remote_root: &str,
) -> Result<(Vec<String>, Vec<(String, String, u64)>, u64), AppError> {
    let mut rel_dirs = Vec::new();
    let mut rel_files = Vec::new();
    let mut total_bytes: u64 = 0;

    let mut queue = VecDeque::new();
    queue.push_back((remote_root.to_string(), String::new()));

    while let Some((abs_dir, rel_dir)) = queue.pop_front() {
        let entries = match conn {
            ActiveSession::Ssh(ssh_conn) => {
                if let Some(sftp_session) = &ssh_conn.sftp {
                    sftp::list_dir(sftp_session, &abs_dir).await?
                } else {
                    scp::exec_list_dir(ssh_conn, &abs_dir).await?
                }
            }
            ActiveSession::Ftp(ftp_conn) => ftp_conn.list_dir(&abs_dir).await?,
        };

        for entry in entries {
            let rel_path = if rel_dir.is_empty() {
                entry.name.clone()
            } else {
                format!("{rel_dir}/{}", entry.name)
            };

            if entry.is_dir {
                if entry.is_symlink {
                    // Skip directory symlinks to prevent cycles.
                    continue;
                }
                rel_dirs.push(rel_path.clone());
                queue.push_back((entry.path, rel_path));
            } else {
                total_bytes = total_bytes.saturating_add(entry.size);
                rel_files.push((entry.path, rel_path, entry.size));
            }
        }
    }

    Ok((rel_dirs, rel_files, total_bytes))
}

#[tauri::command]
pub fn get_local_home() -> Result<String, AppError> {
    local_fs::get_home_dir()
}

#[tauri::command]
pub fn get_ssh_dir() -> Result<String, AppError> {
    local_fs::get_ssh_dir()
}

#[tauri::command]
pub async fn list_local_dir(path: String) -> Result<Vec<FileEntry>, AppError> {
    local_fs::list_directory(&path).await
}

#[tauri::command]
pub async fn inspect_local_paths(paths: Vec<String>) -> Result<Vec<FileEntry>, AppError> {
    local_fs::inspect_paths(&paths).await
}

#[tauri::command]
pub async fn stat_local_entry(path: String) -> Result<Option<FileEntry>, AppError> {
    local_fs::stat_entry(&path).await
}

#[tauri::command]
pub async fn stat_remote_entry(
    path: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<FileEntry>, AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    match &conn {
        ActiveSession::Ssh(ssh_conn) => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::stat_entry(sftp_session, &path).await
            } else {
                scp::exec_stat_entry(ssh_conn, &path).await
            }
        }
        ActiveSession::Ftp(ftp_conn) => ftp_conn.stat_entry(&path).await,
    }
}

#[tauri::command]
pub async fn connect(
    config: ConnectionConfig,
    state: State<'_, AppState>,
) -> Result<ConnectOutcome, AppError> {
    if matches!(config.protocol, Protocol::Ftp | Protocol::Ftps) {
        let (conn, initial_remote_path) = ftp::connect_ftp(&config).await?;
        let info = SessionInfo {
            session_id: conn.session_id.clone(),
            host: conn.host.clone(),
            port: conn.port,
            username: conn.username.clone(),
            protocol: conn.protocol,
            initial_remote_path,
        };
        state.insert_session(ActiveSession::Ftp(Arc::new(conn))).await;
        return Ok(ConnectOutcome::Connected { session: info });
    }

    match ssh::connect_ssh(&config).await? {
        ConnectSshResult::HostKeyPrompt(prompt) => Ok(ConnectOutcome::HostKeyPrompt { prompt }),
        ConnectSshResult::Connected(conn, initial_remote_path) => {
            let info = SessionInfo {
                session_id: conn.session_id.clone(),
                host: conn.host.clone(),
                port: conn.port,
                username: conn.username.clone(),
                protocol: conn.protocol,
                initial_remote_path,
            };
            state.insert_session(ActiveSession::Ssh(Arc::new(conn))).await;
            Ok(ConnectOutcome::Connected { session: info })
        }
    }
}

#[tauri::command]
pub async fn set_active_session(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.set_active_session(&session_id).await
}

#[tauri::command]
pub async fn disconnect(
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if let Some(conn) = state.remove_session(session_id.as_deref()).await {
        let sid = conn.session_id().to_string();
        state.terminals.close_all_for_session(&sid).await;

        let edits_to_clean: Vec<ActiveRemoteEdit> = {
            let mut edits = state.remote_edits.lock().await;
            let keys: Vec<String> = edits
                .iter()
                .filter(|(_, e)| e.session.session_id == sid)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| edits.remove(&k)).collect()
        };
        for edit in edits_to_clean {
            remote_edit::cleanup_edit(edit);
        }

        conn.disconnect_all("User disconnected").await;
    }

    Ok(())
}

#[tauri::command]
pub async fn list_remote_dir(
    path: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<FileEntry>, AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;

    match &conn {
        ActiveSession::Ssh(ssh_conn) => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::list_dir(sftp_session, &path).await
            } else {
                scp::exec_list_dir(ssh_conn, &path).await
            }
        }
        ActiveSession::Ftp(ftp_conn) => ftp_conn.list_dir(&path).await,
    }
}

#[tauri::command]
pub async fn list_transfers(state: State<'_, AppState>) -> Result<Vec<TransferRecord>, AppError> {
    let guard = state.transfers.lock().await;
    Ok(guard.clone())
}

#[allow(clippy::too_many_arguments)]
async fn emit_preparing_stage(
    state_transfers: &Mutex<Vec<TransferRecord>>,
    app_ref: &AppHandle,
    id: &str,
    session_id: &str,
    total_bytes: u64,
    files_total: Option<u32>,
    stage: String,
) {
    {
        let mut transfers = state_transfers.lock().await;
        if let Some(slot) = transfers.iter_mut().find(|r| r.id == id) {
            slot.status = TransferStatus::Preparing;
            slot.total_bytes = total_bytes;
            slot.files_total = files_total;
            slot.current_file = Some(stage.clone());
        }
    }
    let _ = app_ref.emit(
        "transfer://progress",
        TransferProgressEvent {
            id: id.to_string(),
            session_id: Some(session_id.to_string()),
            is_dir: true,
            transferred_bytes: 0,
            total_bytes,
            files_total,
            files_completed: Some(0),
            current_file: Some(stage),
            speed_bytes_per_sec: 0.0,
            eta_secs: None,
            can_resume: false,
            status: TransferStatus::Preparing,
            error: None,
        },
    );
}

#[allow(clippy::too_many_arguments)]
async fn mark_transfer_in_progress(
    state_transfers: &Mutex<Vec<TransferRecord>>,
    app_ref: &AppHandle,
    id: &str,
    session_id: &str,
    is_dir: bool,
    total_bytes: u64,
    files_total: Option<u32>,
) {
    {
        let mut transfers = state_transfers.lock().await;
        if let Some(slot) = transfers.iter_mut().find(|r| r.id == id) {
            slot.status = TransferStatus::InProgress;
            slot.total_bytes = total_bytes;
            slot.files_total = files_total;
            slot.current_file = None;
        }
    }
    let _ = app_ref.emit(
        "transfer://progress",
        TransferProgressEvent {
            id: id.to_string(),
            session_id: Some(session_id.to_string()),
            is_dir,
            transferred_bytes: 0,
            total_bytes,
            files_total,
            files_completed: if is_dir { Some(0) } else { None },
            current_file: None,
            speed_bytes_per_sec: 0.0,
            eta_secs: None,
            can_resume: false,
            status: TransferStatus::InProgress,
            error: None,
        },
    );
}

#[tauri::command]
pub fn cancel_transfer(transfer_id: String, state: State<'_, AppState>) -> bool {
    state.transfer_registry.cancel(&transfer_id)
}

#[tauri::command]
pub async fn retry_transfer(
    transfer_id: String,
    offset: Option<u64>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<TransferRecord, AppError> {
    let previous = {
        let transfers = state.transfers.lock().await;
        transfers
            .iter()
            .find(|r| r.id == transfer_id)
            .cloned()
            .ok_or_else(|| AppError::InvalidInput(format!("Transfer '{transfer_id}' not found")))?
    };

    let request = TransferRequest {
        id: None,
        session_id: previous.session_id,
        direction: previous.direction,
        local_path: previous.local_path,
        remote_path: previous.remote_path,
        is_dir: previous.is_dir,
        conflict_policy: if offset.is_some() {
            Some(ConflictPolicy::Resume)
        } else {
            Some(ConflictPolicy::Overwrite)
        },
        offset,
    };

    execute_transfer(request, app, state).await
}

#[tauri::command]
pub async fn transfer_file(
    request: TransferRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<TransferRecord, AppError> {
    execute_transfer(request, app, state).await
}

async fn execute_transfer(
    request: TransferRequest,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<TransferRecord, AppError> {
    let conn = state.resolve_connection(request.session_id.as_deref()).await?;
    let session_id = conn.session_id().to_string();

    let transfer_id = request
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let cancel_token = state.transfer_registry.register(transfer_id.clone());
    let _registry_guard = TransferRegistryGuard {
        registry: &state.transfer_registry,
        id: transfer_id.clone(),
    };

    let initial_status = if request.is_dir {
        TransferStatus::Preparing
    } else {
        TransferStatus::Queued
    };
    let initial_stage = if request.is_dir {
        Some("Scanning folder…".to_string())
    } else {
        Some("Waiting for transfer slot…".to_string())
    };
    let initial_record = TransferRecord {
        id: transfer_id.clone(),
        session_id: Some(session_id.clone()),
        direction: request.direction,
        protocol: conn.protocol(),
        local_path: request.local_path.clone(),
        remote_path: request.remote_path.clone(),
        is_dir: request.is_dir,
        total_bytes: 0,
        transferred_bytes: 0,
        files_total: if request.is_dir { Some(0) } else { None },
        files_completed: if request.is_dir { Some(0) } else { None },
        current_file: initial_stage.clone(),
        speed_bytes_per_sec: 0.0,
        eta_secs: None,
        can_resume: false,
        status: initial_status,
        error: None,
    };

    {
        let mut transfers = state.transfers.lock().await;
        transfers.insert(0, initial_record);
    }

    let _ = app.emit(
        "transfer://progress",
        TransferProgressEvent {
            id: transfer_id.clone(),
            session_id: Some(session_id.clone()),
            is_dir: request.is_dir,
            transferred_bytes: 0,
            total_bytes: 0,
            files_total: if request.is_dir { Some(0) } else { None },
            files_completed: if request.is_dir { Some(0) } else { None },
            current_file: initial_stage,
            speed_bytes_per_sec: 0.0,
            eta_secs: None,
            can_resume: false,
            status: initial_status,
            error: None,
        },
    );

    let mut last_emit_time = Instant::now();
    let mut last_emit_bytes: u64 = 0;
    let mut last_total: u64 = 0;
    let mut last_files_total: Option<u32> = if request.is_dir { Some(0) } else { None };
    let mut last_files_completed: Option<u32> = if request.is_dir { Some(0) } else { None };
    let last_current_file: Option<String> = None;
    let mut skipped = false;

    let emit_progress = |app_ref: &AppHandle,
                         id: &str,
                         sid: &str,
                         is_dir: bool,
                         transferred: u64,
                         total: u64,
                         files_total: Option<u32>,
                         files_completed: Option<u32>,
                         current_file: Option<String>,
                         speed_tracker: &mut SpeedTracker,
                         force: bool,
                         last_time: &mut Instant,
                         last_bytes: &mut u64| {
        let now = Instant::now();
        let should_emit = force
            || transferred == 0
            || transferred == total
            || transferred.saturating_sub(*last_bytes) >= PROGRESS_BYTE_INTERVAL
            || now.duration_since(*last_time) >= PROGRESS_TIME_INTERVAL;

        if should_emit {
            let (speed_bytes_per_sec, eta_secs) = speed_tracker.update(transferred, total);
            *last_time = now;
            *last_bytes = transferred;
            let _ = app_ref.emit(
                "transfer://progress",
                TransferProgressEvent {
                    id: id.to_string(),
                    session_id: Some(sid.to_string()),
                    is_dir,
                    transferred_bytes: transferred,
                    total_bytes: total,
                    files_total,
                    files_completed,
                    current_file,
                    speed_bytes_per_sec,
                    eta_secs,
                    can_resume: false,
                    status: TransferStatus::InProgress,
                    error: None,
                },
            );
        }
    };

    let result: Result<u64, AppError> = if !request.is_dir {
        let _permit = state.transfer_limiter.acquire().await;
        if cancel_token.load(Ordering::Acquire) {
            Err(AppError::Cancelled)
        } else {
            let mut effective_offset = request.offset.unwrap_or(0);

            if request.offset.is_none() {
                if let Some(policy) = request.conflict_policy {
                    if !matches!(policy, ConflictPolicy::Ask | ConflictPolicy::Overwrite) {
                        let (src_stat, dst_stat) = match request.direction {
                            TransferDirection::Upload => {
                                let src = local_fs::stat_entry(&request.local_path)
                                    .await
                                    .ok()
                                    .flatten();
                                let dst = match &conn {
                                    ActiveSession::Ssh(ssh_conn) => {
                                        if let Some(sftp_session) = &ssh_conn.sftp {
                                            sftp::stat_entry(sftp_session, &request.remote_path)
                                                .await
                                                .ok()
                                                .flatten()
                                        } else {
                                            scp::exec_stat_entry(ssh_conn, &request.remote_path)
                                                .await
                                                .ok()
                                                .flatten()
                                        }
                                    }
                                    ActiveSession::Ftp(ftp_conn) => ftp_conn
                                        .stat_entry(&request.remote_path)
                                        .await
                                        .ok()
                                        .flatten(),
                                };
                                (src, dst)
                            }
                            TransferDirection::Download => {
                                let src = match &conn {
                                    ActiveSession::Ssh(ssh_conn) => {
                                        if let Some(sftp_session) = &ssh_conn.sftp {
                                            sftp::stat_entry(sftp_session, &request.remote_path)
                                                .await
                                                .ok()
                                                .flatten()
                                        } else {
                                            scp::exec_stat_entry(ssh_conn, &request.remote_path)
                                                .await
                                                .ok()
                                                .flatten()
                                        }
                                    }
                                    ActiveSession::Ftp(ftp_conn) => ftp_conn
                                        .stat_entry(&request.remote_path)
                                        .await
                                        .ok()
                                        .flatten(),
                                };
                                let dst = local_fs::stat_entry(&request.local_path)
                                    .await
                                    .ok()
                                    .flatten();
                                (src, dst)
                            }
                        };

                        if let (Some(src), Some(dst)) = (src_stat, dst_stat) {
                            if !src.is_dir && !dst.is_dir {
                                let action = decide_conflict_action(
                                    policy,
                                    src.size,
                                    src.modified_ms,
                                    dst.size,
                                    dst.modified_ms,
                                    matches!(conn.protocol(), Protocol::Sftp | Protocol::Ftp | Protocol::Ftps),
                                );
                                match action {
                                    ConflictAction::Skip => {
                                        skipped = true;
                                        last_total = src.size;
                                    }
                                    ConflictAction::Resume => {
                                        if dst.size < src.size {
                                            effective_offset = dst.size;
                                        } else if dst.size == src.size {
                                            skipped = true;
                                            last_total = src.size;
                                        }
                                    }
                                    ConflictAction::Overwrite | ConflictAction::Ask => {}
                                }
                            }
                        }
                    }
                }
            }

            if skipped {
                Ok(0)
            } else {
                mark_transfer_in_progress(
                    &state.transfers,
                    &app,
                    &transfer_id,
                    &session_id,
                    false,
                    0,
                    None,
                )
                .await;

                let mut speed_tracker = SpeedTracker::new(DEFAULT_SPEED_WINDOW);
                let id_ref = &transfer_id;
                let sid_ref = &session_id;
                let app_ref = &app;
                let mut on_progress = |transferred: u64, total: u64| {
                    last_total = total;
                    emit_progress(
                        app_ref,
                        id_ref,
                        sid_ref,
                        false,
                        transferred,
                        total,
                        None,
                        None,
                        None,
                        &mut speed_tracker,
                        false,
                        &mut last_emit_time,
                        &mut last_emit_bytes,
                    );
                };

                match (&conn, request.direction) {
                    (ActiveSession::Ssh(ssh_conn), TransferDirection::Upload)
                        if ssh_conn.protocol == Protocol::Sftp =>
                    {
                        let sftp_session = ssh_conn.sftp.as_ref().ok_or_else(|| {
                            AppError::Sftp("SFTP subsystem is not initialized".into())
                        })?;
                        sftp_resume::upload_file_with_options(
                            sftp_session,
                            &request.local_path,
                            &request.remote_path,
                            effective_offset,
                            Some(cancel_token.as_ref()),
                            &mut on_progress,
                        )
                        .await
                    }
                    (ActiveSession::Ssh(ssh_conn), TransferDirection::Download)
                        if ssh_conn.protocol == Protocol::Sftp =>
                    {
                        let sftp_session = ssh_conn.sftp.as_ref().ok_or_else(|| {
                            AppError::Sftp("SFTP subsystem is not initialized".into())
                        })?;
                        sftp_resume::download_file_with_options(
                            sftp_session,
                            &request.remote_path,
                            &request.local_path,
                            effective_offset,
                            Some(cancel_token.as_ref()),
                            &mut on_progress,
                        )
                        .await
                    }
                    (ActiveSession::Ssh(ssh_conn), TransferDirection::Upload) => {
                        scp::upload_file_cancellable(
                            ssh_conn,
                            &request.local_path,
                            &request.remote_path,
                            Some(cancel_token.as_ref()),
                            &mut on_progress,
                        )
                        .await
                    }
                    (ActiveSession::Ssh(ssh_conn), TransferDirection::Download) => {
                        scp::download_file_cancellable(
                            ssh_conn,
                            &request.remote_path,
                            &request.local_path,
                            Some(cancel_token.as_ref()),
                            &mut on_progress,
                        )
                        .await
                    }
                    (ActiveSession::Ftp(ftp_conn), TransferDirection::Upload) => {
                        ftp_conn
                            .upload_file_cancellable(
                                &request.local_path,
                                &request.remote_path,
                                effective_offset,
                                Some(cancel_token.as_ref()),
                                &mut on_progress,
                            )
                            .await
                    }
                    (ActiveSession::Ftp(ftp_conn), TransferDirection::Download) => {
                        ftp_conn
                            .download_file_cancellable(
                                &request.remote_path,
                                &request.local_path,
                                effective_offset,
                                Some(cancel_token.as_ref()),
                                &mut on_progress,
                            )
                            .await
                    }
                }
            }
        }
    } else {
        // Folder coordinator does NOT hold a limiter permit; each child file task acquires one.
        let limiter = Arc::clone(&state.transfer_limiter);

        match request.direction {
            TransferDirection::Upload => {
                emit_preparing_stage(
                    &state.transfers,
                    &app,
                    &transfer_id,
                    &session_id,
                    0,
                    Some(0),
                    "Scanning folder…".to_string(),
                )
                .await;
                if cancel_token.load(Ordering::Acquire) {
                    Err(AppError::Cancelled)
                } else {
                    let local_root = Path::new(&request.local_path);
                    let tree_res = local_fs::collect_local_tree(local_root).await;
                    match tree_res {
                        Err(e) => Err(e),
                        Ok((rel_dirs, rel_files, total_bytes)) => {
                            let total_files = rel_files.len() as u32;
                            let total_dirs = rel_dirs.len();
                            last_total = total_bytes;
                            last_files_total = Some(total_files);
                            last_files_completed = Some(0);

                            emit_preparing_stage(
                                &state.transfers,
                                &app,
                                &transfer_id,
                                &session_id,
                                total_bytes,
                                Some(total_files),
                                if total_dirs > 0 {
                                    format!("Creating directories (0/{total_dirs})…")
                                } else {
                                    "Preparing upload…".to_string()
                                },
                            )
                            .await;

                            let dir_res = create_remote_dirs_parallel(
                                &conn,
                                &limiter,
                                &request.remote_path,
                                &rel_dirs,
                                &app,
                                &transfer_id,
                                &session_id,
                                &cancel_token,
                                total_bytes,
                                total_files,
                            )
                            .await;

                            if let Err(e) = dir_res {
                                Err(e)
                            } else {
                                mark_transfer_in_progress(
                                    &state.transfers,
                                    &app,
                                    &transfer_id,
                                    &session_id,
                                    true,
                                    total_bytes,
                                    Some(total_files),
                                )
                                .await;
                                let transferred_total = Arc::new(AtomicU64::new(0));
                                let files_completed = Arc::new(AtomicU32::new(0));
                                let speed_tracker_arc =
                                    Arc::new(std::sync::Mutex::new(SpeedTracker::new(
                                        DEFAULT_SPEED_WINDOW,
                                    )));
                                let last_emit =
                                    Arc::new(std::sync::Mutex::new((Instant::now(), 0u64)));
                                let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();

                                {
                                    let mut tracker = speed_tracker_arc
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    emit_progress(
                                        &app,
                                        &transfer_id,
                                        &session_id,
                                        true,
                                        0,
                                        total_bytes,
                                        Some(total_files),
                                        Some(0),
                                        None,
                                        &mut tracker,
                                        true,
                                        &mut last_emit_time,
                                        &mut last_emit_bytes,
                                    );
                                }

                                for (abs_local, rel_path, _size) in rel_files {
                                    if cancel_token.load(Ordering::Acquire) {
                                        break;
                                    }
                                    let target_remote = join_remote(&request.remote_path, &rel_path);
                                    let conn_clone = conn.clone();
                                    let limiter_clone = Arc::clone(&limiter);
                                    let app_clone = app.clone();
                                    let id_clone = transfer_id.clone();
                                    let sid_clone = session_id.clone();
                                    let cancel_clone = Arc::clone(&cancel_token);
                                    let transferred_clone = Arc::clone(&transferred_total);
                                    let completed_clone = Arc::clone(&files_completed);
                                    let tracker_clone = Arc::clone(&speed_tracker_arc);
                                    let last_emit_clone = Arc::clone(&last_emit);

                                    join_set.spawn(async move {
                                        let _permit = limiter_clone.acquire().await;
                                        if cancel_clone.load(Ordering::Acquire) {
                                            return Err(AppError::Cancelled);
                                        }
                                        let mut prev_reported: u64 = 0;

                                        let mut on_file_progress = |file_done: u64, _file_total: u64| {
                                            let delta = file_done.saturating_sub(prev_reported);
                                            prev_reported = file_done;
                                            let overall = transferred_clone
                                                .fetch_add(delta, Ordering::Relaxed)
                                                .saturating_add(delta);

                                            let should_emit = {
                                                let mut guard = last_emit_clone
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                let now = Instant::now();
                                                if overall.saturating_sub(guard.1)
                                                    >= PROGRESS_BYTE_INTERVAL
                                                    || now.duration_since(guard.0)
                                                        >= PROGRESS_TIME_INTERVAL
                                                {
                                                    guard.0 = now;
                                                    guard.1 = overall;
                                                    true
                                                } else {
                                                    false
                                                }
                                            };

                                            if should_emit {
                                                let (speed_bytes_per_sec, eta_secs) = {
                                                    let mut tracker = tracker_clone
                                                        .lock()
                                                        .unwrap_or_else(|e| e.into_inner());
                                                    tracker.update(overall, total_bytes)
                                                };
                                                let done_files =
                                                    completed_clone.load(Ordering::Relaxed);
                                                let _ = app_clone.emit(
                                                    "transfer://progress",
                                                    TransferProgressEvent {
                                                        id: id_clone.clone(),
                                                        session_id: Some(sid_clone.clone()),
                                                        is_dir: true,
                                                        transferred_bytes: overall,
                                                        total_bytes,
                                                        files_total: Some(total_files),
                                                        files_completed: Some(done_files),
                                                        current_file: Some(rel_path.clone()),
                                                        speed_bytes_per_sec,
                                                        eta_secs,
                                                        can_resume: false,
                                                        status: TransferStatus::InProgress,
                                                        error: None,
                                                    },
                                                );
                                            }
                                        };

                                        let written = match &conn_clone {
                                            ActiveSession::Ssh(ssh_conn)
                                                if ssh_conn.protocol == Protocol::Sftp =>
                                            {
                                                if let Some(sftp_session) = &ssh_conn.sftp {
                                                    sftp_resume::upload_file_with_options(
                                                        sftp_session,
                                                        &abs_local,
                                                        &target_remote,
                                                        0,
                                                        Some(cancel_clone.as_ref()),
                                                        &mut on_file_progress,
                                                    )
                                                    .await?
                                                } else {
                                                    return Err(AppError::Sftp(
                                                        "SFTP subsystem is not initialized".into(),
                                                    ));
                                                }
                                            }
                                            ActiveSession::Ssh(ssh_conn) => {
                                                scp::upload_file_cancellable(
                                                    ssh_conn,
                                                    &abs_local,
                                                    &target_remote,
                                                    Some(cancel_clone.as_ref()),
                                                    &mut on_file_progress,
                                                )
                                                .await?
                                            }
                                            ActiveSession::Ftp(ftp_conn) => {
                                                ftp_conn
                                                    .upload_file_cancellable(
                                                        &abs_local,
                                                        &target_remote,
                                                        0,
                                                        Some(cancel_clone.as_ref()),
                                                        &mut on_file_progress,
                                                    )
                                                    .await?
                                            }
                                        };

                                        let rem = written.saturating_sub(prev_reported);
                                        let overall = if rem > 0 {
                                            transferred_clone
                                                .fetch_add(rem, Ordering::Relaxed)
                                                .saturating_add(rem)
                                        } else {
                                            transferred_clone.load(Ordering::Relaxed)
                                        };
                                        let done_files =
                                            completed_clone.fetch_add(1, Ordering::Relaxed) + 1;

                                        let (speed_bytes_per_sec, eta_secs) = {
                                            let mut tracker = tracker_clone
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner());
                                            tracker.update(overall, total_bytes)
                                        };

                                        {
                                            let mut guard = last_emit_clone
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner());
                                            guard.0 = Instant::now();
                                            guard.1 = overall;
                                        }

                                        let _ = app_clone.emit(
                                            "transfer://progress",
                                            TransferProgressEvent {
                                                id: id_clone,
                                                session_id: Some(sid_clone),
                                                is_dir: true,
                                                transferred_bytes: overall,
                                                total_bytes,
                                                files_total: Some(total_files),
                                                files_completed: Some(done_files),
                                                current_file: Some(rel_path),
                                                speed_bytes_per_sec,
                                                eta_secs,
                                                can_resume: false,
                                                status: TransferStatus::InProgress,
                                                error: None,
                                            },
                                        );

                                        Ok(())
                                    });
                                }

                                let mut transfer_err: Option<AppError> = None;
                                while let Some(res) = join_set.join_next().await {
                                    match res {
                                        Ok(Ok(())) => {}
                                        Ok(Err(e)) => {
                                            transfer_err = Some(e);
                                            join_set.abort_all();
                                            break;
                                        }
                                        Err(join_err) if !join_err.is_cancelled() => {
                                            transfer_err = Some(AppError::Ssh(format!(
                                                "Transfer task panicked: {join_err}"
                                            )));
                                            join_set.abort_all();
                                            break;
                                        }
                                        Err(_) => {}
                                    }
                                }

                                last_emit_bytes = transferred_total.load(Ordering::Relaxed);
                                last_files_completed = Some(files_completed.load(Ordering::Relaxed));

                                if let Some(e) = transfer_err {
                                    Err(e)
                                } else if cancel_token.load(Ordering::Acquire) {
                                    Err(AppError::Cancelled)
                                } else {
                                    Ok(last_emit_bytes)
                                }
                            }
                        }
                    }
                }
            }
            TransferDirection::Download => {
                emit_preparing_stage(
                    &state.transfers,
                    &app,
                    &transfer_id,
                    &session_id,
                    0,
                    Some(0),
                    "Scanning remote folder…".to_string(),
                )
                .await;
                if cancel_token.load(Ordering::Acquire) {
                    Err(AppError::Cancelled)
                } else {
                    match collect_remote_tree(&conn, &request.remote_path).await {
                        Err(e) => Err(e),
                        Ok((rel_dirs, rel_files, total_bytes)) => {
                            let total_files = rel_files.len() as u32;
                            let total_dirs = rel_dirs.len();
                            last_total = total_bytes;
                            last_files_total = Some(total_files);
                            last_files_completed = Some(0);

                            emit_preparing_stage(
                                &state.transfers,
                                &app,
                                &transfer_id,
                                &session_id,
                                total_bytes,
                                Some(total_files),
                                if total_dirs > 0 {
                                    format!("Creating local folders (0/{total_dirs})…")
                                } else {
                                    "Preparing download…".to_string()
                                },
                            )
                            .await;

                            let local_root = PathBuf::from(&request.local_path);
                            let dir_res = create_local_dirs_parallel(
                                &limiter,
                                &local_root,
                                &rel_dirs,
                                &app,
                                &transfer_id,
                                &session_id,
                                &cancel_token,
                                total_bytes,
                                total_files,
                            )
                            .await;

                            if let Err(e) = dir_res {
                                Err(e)
                            } else {
                                mark_transfer_in_progress(
                                    &state.transfers,
                                    &app,
                                    &transfer_id,
                                    &session_id,
                                    true,
                                    total_bytes,
                                    Some(total_files),
                                )
                                .await;
                                let transferred_total = Arc::new(AtomicU64::new(0));
                                let files_completed = Arc::new(AtomicU32::new(0));
                                let speed_tracker_arc =
                                    Arc::new(std::sync::Mutex::new(SpeedTracker::new(
                                        DEFAULT_SPEED_WINDOW,
                                    )));
                                let last_emit =
                                    Arc::new(std::sync::Mutex::new((Instant::now(), 0u64)));
                                let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();

                                {
                                    let mut tracker = speed_tracker_arc
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    emit_progress(
                                        &app,
                                        &transfer_id,
                                        &session_id,
                                        true,
                                        0,
                                        total_bytes,
                                        Some(total_files),
                                        Some(0),
                                        None,
                                        &mut tracker,
                                        true,
                                        &mut last_emit_time,
                                        &mut last_emit_bytes,
                                    );
                                }

                                let mut path_err: Option<AppError> = None;
                                let mut resolved_files = Vec::with_capacity(rel_files.len());
                                for (abs_remote, rel_path, _size) in rel_files {
                                    match local_fs::resolve_safe_local_child(&local_root, &rel_path) {
                                        Ok(p) => resolved_files.push((abs_remote, rel_path, p)),
                                        Err(e) => {
                                            path_err = Some(e);
                                            break;
                                        }
                                    }
                                }

                                if let Some(e) = path_err {
                                    Err(e)
                                } else {
                                    for (abs_remote, rel_path, target_local) in resolved_files {
                                        if cancel_token.load(Ordering::Acquire) {
                                            break;
                                        }
                                        let conn_clone = conn.clone();
                                        let limiter_clone = Arc::clone(&limiter);
                                        let app_clone = app.clone();
                                        let id_clone = transfer_id.clone();
                                        let sid_clone = session_id.clone();
                                        let cancel_clone = Arc::clone(&cancel_token);
                                        let transferred_clone = Arc::clone(&transferred_total);
                                        let completed_clone = Arc::clone(&files_completed);
                                        let tracker_clone = Arc::clone(&speed_tracker_arc);
                                        let last_emit_clone = Arc::clone(&last_emit);

                                        join_set.spawn(async move {
                                            let _permit = limiter_clone.acquire().await;
                                            if cancel_clone.load(Ordering::Acquire) {
                                                return Err(AppError::Cancelled);
                                            }
                                            if let Some(parent) = target_local.parent() {
                                                let _ = tokio::fs::create_dir_all(parent).await;
                                            }
                                            let mut prev_reported: u64 = 0;

                                            let mut on_file_progress =
                                                |file_done: u64, _file_total: u64| {
                                                    let delta = file_done.saturating_sub(prev_reported);
                                                    prev_reported = file_done;
                                                    let overall = transferred_clone
                                                        .fetch_add(delta, Ordering::Relaxed)
                                                        .saturating_add(delta);

                                                    let should_emit = {
                                                        let mut guard = last_emit_clone
                                                            .lock()
                                                            .unwrap_or_else(|e| e.into_inner());
                                                        let now = Instant::now();
                                                        if overall.saturating_sub(guard.1)
                                                            >= PROGRESS_BYTE_INTERVAL
                                                            || now.duration_since(guard.0)
                                                                >= PROGRESS_TIME_INTERVAL
                                                        {
                                                            guard.0 = now;
                                                            guard.1 = overall;
                                                            true
                                                        } else {
                                                            false
                                                        }
                                                    };

                                                    if should_emit {
                                                        let (speed_bytes_per_sec, eta_secs) = {
                                                            let mut tracker = tracker_clone
                                                                .lock()
                                                                .unwrap_or_else(|e| e.into_inner());
                                                            tracker.update(overall, total_bytes)
                                                        };
                                                        let done_files =
                                                            completed_clone.load(Ordering::Relaxed);
                                                        let _ = app_clone.emit(
                                                            "transfer://progress",
                                                            TransferProgressEvent {
                                                                id: id_clone.clone(),
                                                                session_id: Some(sid_clone.clone()),
                                                                is_dir: true,
                                                                transferred_bytes: overall,
                                                                total_bytes,
                                                                files_total: Some(total_files),
                                                                files_completed: Some(done_files),
                                                                current_file: Some(rel_path.clone()),
                                                                speed_bytes_per_sec,
                                                                eta_secs,
                                                                can_resume: false,
                                                                status: TransferStatus::InProgress,
                                                                error: None,
                                                            },
                                                        );
                                                    }
                                                };

                                            let written = match &conn_clone {
                                                ActiveSession::Ssh(ssh_conn)
                                                    if ssh_conn.protocol == Protocol::Sftp =>
                                                {
                                                    if let Some(sftp_session) = &ssh_conn.sftp {
                                                        sftp_resume::download_file_with_options(
                                                            sftp_session,
                                                            &abs_remote,
                                                            &target_local,
                                                            0,
                                                            Some(cancel_clone.as_ref()),
                                                            &mut on_file_progress,
                                                        )
                                                        .await?
                                                    } else {
                                                        return Err(AppError::Sftp(
                                                            "SFTP subsystem is not initialized".into(),
                                                        ));
                                                    }
                                                }
                                                ActiveSession::Ssh(ssh_conn) => {
                                                    scp::download_file_cancellable(
                                                        ssh_conn,
                                                        &abs_remote,
                                                        &target_local,
                                                        Some(cancel_clone.as_ref()),
                                                        &mut on_file_progress,
                                                    )
                                                    .await?
                                                }
                                                ActiveSession::Ftp(ftp_conn) => {
                                                    ftp_conn
                                                        .download_file_cancellable(
                                                            &abs_remote,
                                                            &target_local,
                                                            0,
                                                            Some(cancel_clone.as_ref()),
                                                            &mut on_file_progress,
                                                        )
                                                        .await?
                                                }
                                            };

                                            let rem = written.saturating_sub(prev_reported);
                                            let overall = if rem > 0 {
                                                transferred_clone
                                                    .fetch_add(rem, Ordering::Relaxed)
                                                    .saturating_add(rem)
                                            } else {
                                                transferred_clone.load(Ordering::Relaxed)
                                            };
                                            let done_files =
                                                completed_clone.fetch_add(1, Ordering::Relaxed) + 1;

                                            let (speed_bytes_per_sec, eta_secs) = {
                                                let mut tracker = tracker_clone
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                tracker.update(overall, total_bytes)
                                            };

                                            {
                                                let mut guard = last_emit_clone
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                guard.0 = Instant::now();
                                                guard.1 = overall;
                                            }

                                            let _ = app_clone.emit(
                                                "transfer://progress",
                                                TransferProgressEvent {
                                                    id: id_clone,
                                                    session_id: Some(sid_clone),
                                                    is_dir: true,
                                                    transferred_bytes: overall,
                                                    total_bytes,
                                                    files_total: Some(total_files),
                                                    files_completed: Some(done_files),
                                                    current_file: Some(rel_path),
                                                    speed_bytes_per_sec,
                                                    eta_secs,
                                                    can_resume: false,
                                                    status: TransferStatus::InProgress,
                                                    error: None,
                                                },
                                            );

                                            Ok(())
                                        });
                                    }

                                    let mut transfer_err: Option<AppError> = None;
                                    while let Some(res) = join_set.join_next().await {
                                        match res {
                                            Ok(Ok(())) => {}
                                            Ok(Err(e)) => {
                                                transfer_err = Some(e);
                                                join_set.abort_all();
                                                break;
                                            }
                                            Err(join_err) if !join_err.is_cancelled() => {
                                                transfer_err = Some(AppError::Ssh(format!(
                                                    "Transfer task panicked: {join_err}"
                                                )));
                                                join_set.abort_all();
                                                break;
                                            }
                                            Err(_) => {}
                                        }
                                    }

                                    last_emit_bytes = transferred_total.load(Ordering::Relaxed);
                                    last_files_completed =
                                        Some(files_completed.load(Ordering::Relaxed));

                                    if let Some(e) = transfer_err {
                                        Err(e)
                                    } else if cancel_token.load(Ordering::Acquire) {
                                        Err(AppError::Cancelled)
                                    } else {
                                        Ok(last_emit_bytes)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    };

    let (final_record, returned_err) = match result {
        Ok(_) if skipped => (
            TransferRecord {
                id: transfer_id.clone(),
                session_id: Some(session_id),
                direction: request.direction,
                protocol: conn.protocol(),
                local_path: request.local_path,
                remote_path: request.remote_path,
                is_dir: request.is_dir,
                total_bytes: last_total,
                transferred_bytes: 0,
                files_total: last_files_total,
                files_completed: last_files_completed,
                current_file: None,
                speed_bytes_per_sec: 0.0,
                eta_secs: None,
                can_resume: false,
                status: TransferStatus::Skipped,
                error: None,
            },
            None,
        ),
        Ok(bytes) => {
            let total = if last_total > 0 { last_total } else { bytes };
            (
                TransferRecord {
                    id: transfer_id.clone(),
                    session_id: Some(session_id),
                    direction: request.direction,
                    protocol: conn.protocol(),
                    local_path: request.local_path,
                    remote_path: request.remote_path,
                    is_dir: request.is_dir,
                    total_bytes: total,
                    transferred_bytes: bytes,
                    files_total: last_files_total,
                    files_completed: last_files_completed,
                    current_file: None,
                    speed_bytes_per_sec: 0.0,
                    eta_secs: Some(0),
                    can_resume: false,
                    status: TransferStatus::Completed,
                    error: None,
                },
                None,
            )
        }
        Err(err) if is_cancelled_error(&err, cancel_token.as_ref()) => (
            TransferRecord {
                id: transfer_id.clone(),
                session_id: Some(session_id),
                direction: request.direction,
                protocol: conn.protocol(),
                local_path: request.local_path,
                remote_path: request.remote_path,
                is_dir: request.is_dir,
                total_bytes: last_total,
                transferred_bytes: last_emit_bytes,
                files_total: last_files_total,
                files_completed: last_files_completed,
                current_file: last_current_file,
                speed_bytes_per_sec: 0.0,
                eta_secs: None,
                can_resume: can_resume_transfer(
                    conn.protocol(),
                    request.is_dir,
                    last_emit_bytes,
                    last_total,
                ),
                status: TransferStatus::Cancelled,
                error: None,
            },
            None,
        ),
        Err(err) => (
            TransferRecord {
                id: transfer_id.clone(),
                session_id: Some(session_id),
                direction: request.direction,
                protocol: conn.protocol(),
                local_path: request.local_path,
                remote_path: request.remote_path,
                is_dir: request.is_dir,
                total_bytes: last_total,
                transferred_bytes: last_emit_bytes,
                files_total: last_files_total,
                files_completed: last_files_completed,
                current_file: last_current_file,
                speed_bytes_per_sec: 0.0,
                eta_secs: None,
                can_resume: can_resume_transfer(
                    conn.protocol(),
                    request.is_dir,
                    last_emit_bytes,
                    last_total,
                ),
                status: TransferStatus::Failed,
                error: Some(err.to_string()),
            },
            Some(err),
        ),
    };

    {
        let mut transfers = state.transfers.lock().await;
        if let Some(slot) = transfers.iter_mut().find(|r| r.id == transfer_id) {
            *slot = final_record.clone();
        }
    }

    let _ = app.emit(
        "transfer://progress",
        TransferProgressEvent {
            id: final_record.id.clone(),
            session_id: final_record.session_id.clone(),
            is_dir: final_record.is_dir,
            transferred_bytes: final_record.transferred_bytes,
            total_bytes: final_record.total_bytes,
            files_total: final_record.files_total,
            files_completed: final_record.files_completed,
            current_file: final_record.current_file.clone(),
            speed_bytes_per_sec: final_record.speed_bytes_per_sec,
            eta_secs: final_record.eta_secs,
            can_resume: final_record.can_resume,
            status: final_record.status,
            error: final_record.error.clone(),
        },
    );

    if let Some(err) = returned_err {
        return Err(err);
    }

    Ok(final_record)
}

fn resolve_profiles_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| AppError::InvalidInput(format!("Failed to resolve app config directory: {e}")))?;
    Ok(profiles::profiles_file_path(&config_dir))
}

fn resolve_settings_path(app: &AppHandle) -> Result<PathBuf, AppError> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| AppError::InvalidInput(format!("Failed to resolve app config directory: {e}")))?;
    Ok(settings::settings_file_path(&config_dir))
}

#[tauri::command]
pub fn set_window_theme(
    theme: ThemePreference,
    window: tauri::WebviewWindow,
) -> Result<(), AppError> {
    let tauri_theme = match theme {
        ThemePreference::System => None,
        ThemePreference::Light => Some(tauri::Theme::Light),
        ThemePreference::Dark => Some(tauri::Theme::Dark),
    };
    let _ = window.set_theme(tauri_theme);
    Ok(())
}

#[tauri::command]
pub async fn get_settings(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppSettings, AppError> {
    let _guard = state.settings_lock.lock().await;
    let path = resolve_settings_path(&app)?;
    settings::load_settings_from(&path)
}

#[tauri::command]
pub async fn save_settings(
    new_settings: AppSettings,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppSettings, AppError> {
    let saved = {
        let _guard = state.settings_lock.lock().await;
        let path = resolve_settings_path(&app)?;
        settings::save_settings_to(&path, &new_settings)?
    };
    state
        .transfer_limiter
        .set_limit(saved.max_concurrent_transfers as usize);
    Ok(saved)
}

#[tauri::command]
pub async fn list_profiles(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionProfile>, AppError> {
    let _guard = state.profiles_lock.lock().await;
    let path = resolve_profiles_path(&app)?;
    profiles::load_profiles_from(&path)
}

#[tauri::command]
pub async fn save_profile(
    input: SaveProfileInput,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConnectionProfile, AppError> {
    let _guard = state.profiles_lock.lock().await;
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| AppError::InvalidInput(format!("Failed to resolve app config directory: {e}")))?;
    let path = profiles::profiles_file_path(&config_dir);
    let master_key = vault::load_or_create_master_key(&config_dir)?;
    profiles::upsert_profile(&path, input, &master_key)
}

#[tauri::command]
pub async fn connect_profile(
    profile_id: String,
    secret_override: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConnectOutcome, AppError> {
    let (stored, resolved_secret) = {
        let _guard = state.profiles_lock.lock().await;
        let config_dir = app
            .path()
            .app_config_dir()
            .map_err(|e| {
                AppError::InvalidInput(format!("Failed to resolve app config directory: {e}"))
            })?;
        let path = profiles::profiles_file_path(&config_dir);
        let stored = profiles::load_stored_profile(&path, &profile_id)?;

        let secret: Option<Zeroizing<String>> = match secret_override {
            Some(s) if !s.is_empty() => Some(Zeroizing::new(s)),
            _ => match stored.encrypted_secret.as_deref() {
                Some(enc) => {
                    let master_key = vault::load_or_create_master_key(&config_dir)?;
                    Some(vault::decrypt_secret(&master_key, &stored.id, enc)?)
                }
                None => None,
            },
        };

        (stored, secret)
    };

    let auth = match stored.auth_type {
        SavedAuthType::Password => {
            let password = if matches!(stored.protocol, Protocol::Ftp | Protocol::Ftps) {
                resolved_secret.map(|s| (*s).clone()).unwrap_or_default()
            } else {
                (*resolved_secret.ok_or_else(|| {
                    AppError::InvalidInput("Password is required to connect".into())
                })?)
                .clone()
            };
            AuthMethod::Password { password }
        }
        SavedAuthType::PrivateKey => AuthMethod::PrivateKey {
            key_path: stored.key_path.clone().unwrap_or_default(),
            passphrase: resolved_secret.map(|s| (*s).clone()),
        },
        SavedAuthType::Agent => AuthMethod::Agent,
    };

    let config = ConnectionConfig {
        host: stored.host.clone(),
        port: stored.port,
        username: stored.username.clone(),
        protocol: stored.protocol,
        auth,
        proxy_jump: stored.proxy_jump.clone(),
        strict_host_key_checking: stored.strict_host_key_checking,
    };

    if matches!(config.protocol, Protocol::Ftp | Protocol::Ftps) {
        let (conn, initial_remote_path) = ftp::connect_ftp(&config).await?;
        let info = SessionInfo {
            session_id: conn.session_id.clone(),
            host: conn.host.clone(),
            port: conn.port,
            username: conn.username.clone(),
            protocol: conn.protocol,
            initial_remote_path,
        };
        state.insert_session(ActiveSession::Ftp(Arc::new(conn))).await;

        {
            let _guard = state.profiles_lock.lock().await;
            if let Ok(path) = resolve_profiles_path(&app) {
                let _ = profiles::mark_last_connected(&path, &profile_id);
            }
        }

        return Ok(ConnectOutcome::Connected { session: info });
    }

    match ssh::connect_ssh(&config).await? {
        ConnectSshResult::HostKeyPrompt(prompt) => Ok(ConnectOutcome::HostKeyPrompt { prompt }),
        ConnectSshResult::Connected(conn, initial_remote_path) => {
            let info = SessionInfo {
                session_id: conn.session_id.clone(),
                host: conn.host.clone(),
                port: conn.port,
                username: conn.username.clone(),
                protocol: conn.protocol,
                initial_remote_path,
            };

            state.insert_session(ActiveSession::Ssh(Arc::new(conn))).await;

            // Best-effort update of last_connected_ms.
            {
                let _guard = state.profiles_lock.lock().await;
                if let Ok(path) = resolve_profiles_path(&app) {
                    let _ = profiles::mark_last_connected(&path, &profile_id);
                }
            }

            Ok(ConnectOutcome::Connected { session: info })
        }
    }
}

#[tauri::command]
pub fn import_ssh_config() -> Result<Vec<ImportedSshHost>, AppError> {
    config_import::read_ssh_config()
}

#[tauri::command]
pub fn trust_host_key(
    host: String,
    port: u16,
    key_base64: String,
    algorithm: String,
) -> Result<(), AppError> {
    host_keys::trust_and_save_host_key(&host, port, &key_base64, &algorithm)
}

#[tauri::command]
pub async fn chmod_remote_entry(
    path: String,
    mode_octal: String,
    recursive: bool,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    let mode = tools::parse_octal_mode(&mode_octal)?;
    match &conn {
        ActiveSession::Ssh(ssh_conn) => tools::chmod_entry(ssh_conn, &path, mode, recursive).await,
        ActiveSession::Ftp(ftp_conn) => ftp_conn.chmod_entry(&path, mode, recursive).await,
    }
}

#[tauri::command]
pub async fn preview_local_file(path: String) -> Result<FilePreview, AppError> {
    tools::preview_local_file(&path).await
}

#[tauri::command]
pub async fn preview_remote_file(
    path: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<FilePreview, AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    match &conn {
        ActiveSession::Ssh(ssh_conn) => tools::preview_remote_file(ssh_conn, &path).await,
        ActiveSession::Ftp(ftp_conn) => ftp_conn.preview_file(&path).await,
    }
}

#[tauri::command]
pub async fn compress_remote_entries(
    base_dir: String,
    names: Vec<String>,
    archive_name: String,
    format: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    let ssh_conn = conn.as_ssh()?;
    tools::compress_remote_entries(ssh_conn, &base_dir, &names, &archive_name, &format).await
}

#[tauri::command]
pub async fn extract_remote_archive(
    archive_path: String,
    dest_dir: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    let ssh_conn = conn.as_ssh()?;
    tools::extract_remote_archive(ssh_conn, &archive_path, &dest_dir).await
}

#[tauri::command]
pub async fn open_terminal(
    cols: u32,
    rows: u32,
    initial_dir: Option<String>,
    session_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    let ssh_conn = conn.as_ssh()?;
    state
        .terminals
        .open_terminal(app, ssh_conn, cols, rows, initial_dir.as_deref())
        .await
}

#[tauri::command]
pub async fn write_terminal(
    terminal_id: String,
    data: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.terminals.write_terminal(&terminal_id, &data).await
}

#[tauri::command]
pub async fn resize_terminal(
    terminal_id: String,
    cols: u32,
    rows: u32,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state
        .terminals
        .resize_terminal(&terminal_id, cols, rows)
        .await
}

#[tauri::command]
pub async fn get_terminal_snapshot(
    terminal_id: String,
    state: State<'_, AppState>,
) -> Result<crate::ssh::terminal::TerminalSnapshot, AppError> {
    state.terminals.get_terminal_snapshot(&terminal_id).await
}

#[tauri::command]
pub async fn close_terminal(
    terminal_id: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.terminals.close_terminal(&terminal_id).await
}

#[tauri::command]
pub async fn delete_profile(
    id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let _guard = state.profiles_lock.lock().await;
    let path = resolve_profiles_path(&app)?;
    profiles::delete_profile(&path, &id)
}

#[tauri::command]
pub async fn touch_profile_last_connected(
    id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConnectionProfile, AppError> {
    let _guard = state.profiles_lock.lock().await;
    let path = resolve_profiles_path(&app)?;
    profiles::mark_last_connected(&path, &id)
}

#[tauri::command]
pub async fn create_local_dir(path: String) -> Result<(), AppError> {
    local_fs::create_dir(&path).await
}

#[tauri::command]
pub async fn rename_local_entry(from: String, to: String) -> Result<(), AppError> {
    local_fs::rename_entry(&from, &to).await
}

fn make_delete_emitter(
    app: AppHandle,
    id: String,
    side: &'static str,
    target_path: String,
) -> impl Fn(DeletePhase, u32, u32, Option<String>) + Send + Sync + 'static {
    let state = std::sync::Mutex::new((Instant::now() - PROGRESS_TIME_INTERVAL, None::<DeletePhase>));

    move |phase: DeletePhase, deleted_items: u32, total_items: u32, current_path: Option<String>| {
        let should_emit = {
            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            let force = matches!(phase, DeletePhase::Completed | DeletePhase::Failed)
                || guard.1 != Some(phase)
                || (deleted_items == total_items && total_items > 0);

            if force || now.duration_since(guard.0) >= PROGRESS_TIME_INTERVAL {
                guard.0 = now;
                guard.1 = Some(phase);
                true
            } else {
                false
            }
        };

        if should_emit {
            let _ = app.emit(
                "delete://progress",
                DeleteProgressEvent {
                    id: id.clone(),
                    side: side.to_string(),
                    target_path: target_path.clone(),
                    phase,
                    deleted_items,
                    total_items,
                    current_path,
                    error: None,
                },
            );
        }
    }
}

#[tauri::command]
pub async fn delete_local_entries(
    targets: Vec<DeleteTarget>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if targets.is_empty() {
        return Err(AppError::InvalidInput("No items specified for deletion".into()));
    }
    let delete_id = Uuid::new_v4().to_string();
    let target_label = if targets.len() == 1 {
        targets[0].path.clone()
    } else {
        format!("{} items", targets.len())
    };
    let emit = make_delete_emitter(
        app.clone(),
        delete_id.clone(),
        "local",
        target_label.clone(),
    );
    let result = local_fs::delete_entries_with_progress(
        &targets,
        Arc::clone(&state.transfer_limiter),
        emit,
    )
    .await;
    if let Err(ref err) = result {
        let _ = app.emit(
            "delete://progress",
            DeleteProgressEvent {
                id: delete_id,
                side: "local".to_string(),
                target_path: target_label,
                phase: DeletePhase::Failed,
                deleted_items: 0,
                total_items: 0,
                current_path: None,
                error: Some(err.to_string()),
            },
        );
    }
    result
}

#[tauri::command]
pub async fn delete_local_entry(
    path: String,
    is_dir: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    delete_local_entries(vec![DeleteTarget { path, is_dir }], app, state).await
}

#[tauri::command]
pub async fn create_remote_dir(
    path: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    match &conn {
        ActiveSession::Ssh(ssh_conn) => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::create_dir(sftp_session, &path).await
            } else {
                scp::exec_create_dir(ssh_conn, &path).await
            }
        }
        ActiveSession::Ftp(ftp_conn) => ftp_conn.create_dir(&path).await,
    }
}

#[tauri::command]
pub async fn rename_remote_entry(
    from: String,
    to: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    match &conn {
        ActiveSession::Ssh(ssh_conn) => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::rename_entry(sftp_session, &from, &to).await
            } else {
                scp::exec_rename_entry(ssh_conn, &from, &to).await
            }
        }
        ActiveSession::Ftp(ftp_conn) => ftp_conn.rename_entry(&from, &to).await,
    }
}

#[tauri::command]
pub async fn delete_remote_entries(
    targets: Vec<DeleteTarget>,
    session_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if targets.is_empty() {
        return Err(AppError::InvalidInput("No items specified for deletion".into()));
    }
    let conn = state.resolve_connection(session_id.as_deref()).await?;
    let delete_id = Uuid::new_v4().to_string();
    let target_label = if targets.len() == 1 {
        targets[0].path.clone()
    } else {
        format!("{} items", targets.len())
    };
    let emit = make_delete_emitter(
        app.clone(),
        delete_id.clone(),
        "remote",
        target_label.clone(),
    );

    let result = match &conn {
        ActiveSession::Ftp(ftp_conn) => {
            ftp_conn
                .delete_entries(&targets, Arc::clone(&state.transfer_limiter), emit)
                .await
        }
        ActiveSession::Ssh(ssh_conn) => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::delete_entries(
                    Arc::clone(sftp_session),
                    &targets,
                    Arc::clone(&state.transfer_limiter),
                    emit,
                )
                .await
            } else {
                let total = targets.len() as u32;
                let deleted = Arc::new(AtomicU32::new(0));
                let emit_arc = Arc::new(emit);
                emit_arc(DeletePhase::Deleting, 0, total, None);

                let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
                for target in targets {
                    let conn_clone = Arc::clone(ssh_conn);
                    let limiter_clone = Arc::clone(&state.transfer_limiter);
                    let emit_clone = Arc::clone(&emit_arc);
                    let deleted_clone = Arc::clone(&deleted);

                    join_set.spawn(async move {
                        let _permit = limiter_clone.acquire().await;
                        scp::exec_delete_entry(&conn_clone, &target.path, target.is_dir).await?;
                        let done = deleted_clone.fetch_add(1, Ordering::Relaxed) + 1;
                        emit_clone(DeletePhase::Deleting, done, total, Some(target.path));
                        Ok(())
                    });
                }

                let mut batch_res: Result<(), AppError> = Ok(());
                while let Some(res) = join_set.join_next().await {
                    match res {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => {
                            join_set.abort_all();
                            batch_res = Err(e);
                            break;
                        }
                        Err(join_err) if !join_err.is_cancelled() => {
                            join_set.abort_all();
                            batch_res = Err(AppError::Scp(format!(
                                "Remote deletion task panicked: {join_err}"
                            )));
                            break;
                        }
                        Err(_) => {}
                    }
                }
                if batch_res.is_ok() {
                    emit_arc(DeletePhase::Completed, total, total, None);
                }
                batch_res
            }
        }
    };

    if let Err(ref err) = result {
        let _ = app.emit(
            "delete://progress",
            DeleteProgressEvent {
                id: delete_id,
                side: "remote".to_string(),
                target_path: target_label,
                phase: DeletePhase::Failed,
                deleted_items: 0,
                total_items: 0,
                current_path: None,
                error: Some(err.to_string()),
            },
        );
    }
    result
}

#[tauri::command]
pub async fn delete_remote_entry(
    path: String,
    is_dir: bool,
    session_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    delete_remote_entries(vec![DeleteTarget { path, is_dir }], session_id, app, state).await
}

#[tauri::command]
pub async fn clear_completed_transfers(
    state: State<'_, AppState>,
) -> Result<Vec<TransferRecord>, AppError> {
    let mut guard = state.transfers.lock().await;
    guard.retain(|r| {
        matches!(
            r.status,
            TransferStatus::Preparing | TransferStatus::Queued | TransferStatus::InProgress
        )
    });
    Ok(guard.clone())
}

#[tauri::command]
pub async fn open_remote_file_for_edit(
    remote_path: String,
    session_id: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<RemoteEditSession, AppError> {
    let conn = state.resolve_connection(session_id.as_deref()).await?;

    let file_name = remote_path
        .rsplit('/')
        .find(|s| !s.is_empty())
        .ok_or_else(|| AppError::InvalidInput("Cannot determine remote filename".into()))?
        .to_string();

    let edit_id = Uuid::new_v4().to_string();
    let temp_dir = std::env::temp_dir().join("ultra_ftp_edit").join(&edit_id);
    tokio::fs::create_dir_all(&temp_dir).await?;
    let local_temp_path = temp_dir.join(&file_name);
    let local_temp_str = local_temp_path.to_string_lossy().into_owned();

    let dl_result = match &conn {
        ActiveSession::Ssh(ssh_conn) if ssh_conn.protocol == Protocol::Sftp => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::download_file(sftp_session, &remote_path, &local_temp_str, |_, _| {}).await
            } else {
                Err(AppError::Sftp("SFTP subsystem is not initialized".into()))
            }
        }
        ActiveSession::Ssh(ssh_conn) => {
            scp::download_file(ssh_conn, &remote_path, &local_temp_str, |_, _| {}).await
        }
        ActiveSession::Ftp(ftp_conn) => {
            ftp_conn
                .download_file_cancellable(&remote_path, &local_temp_str, 0, None, |_, _| {})
                .await
        }
    };

    if let Err(err) = dl_result {
        let _ = std::fs::remove_dir_all(&temp_dir);
        return Err(err);
    }

    let (initial_hash, _) = match remote_edit::hash_file(&local_temp_path).await {
        Ok(v) => v,
        Err(err) => {
            let _ = std::fs::remove_dir_all(&temp_dir);
            return Err(err);
        }
    };

    let default_editor = {
        let _guard = state.settings_lock.lock().await;
        let path = resolve_settings_path(&app)?;
        settings::load_settings_from(&path)?.default_editor
    };

    if let Err(err) = remote_edit::launch_editor(&app, default_editor.as_deref(), &local_temp_path)
    {
        let _ = std::fs::remove_dir_all(&temp_dir);
        return Err(err);
    }

    let session = RemoteEditSession {
        edit_id: edit_id.clone(),
        remote_path,
        local_temp_path: local_temp_str,
        file_name,
        session_id: conn.session_id().to_string(),
    };

    let last_synced_hash = Arc::new(Mutex::new(initial_hash));
    let last_notified_hash = Arc::new(Mutex::new(initial_hash));
    let abort_handle = remote_edit::spawn_watcher(
        app,
        session.clone(),
        last_synced_hash.clone(),
        last_notified_hash.clone(),
    );

    let active = ActiveRemoteEdit {
        session: session.clone(),
        last_synced_hash,
        last_notified_hash,
        temp_dir,
        abort_handle,
    };

    {
        let mut edits = state.remote_edits.lock().await;
        edits.insert(edit_id, active);
    }

    Ok(session)
}

#[tauri::command]
pub async fn save_remote_edit(
    edit_id: String,
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<u64, AppError> {
    let (local_temp_path, remote_path, edit_session_id, last_synced_hash, last_notified_hash) = {
        let edits = state.remote_edits.lock().await;
        let edit = edits
            .get(&edit_id)
            .ok_or_else(|| AppError::InvalidInput("Remote edit session not found".into()))?;
        (
            edit.session.local_temp_path.clone(),
            edit.session.remote_path.clone(),
            edit.session.session_id.clone(),
            edit.last_synced_hash.clone(),
            edit.last_notified_hash.clone(),
        )
    };

    if let Some(requested_sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if requested_sid != edit_session_id {
            return Err(AppError::NotConnected);
        }
    }

    let conn = state.resolve_connection(Some(&edit_session_id)).await?;

    let (new_hash, _) = remote_edit::hash_file(Path::new(&local_temp_path)).await?;

    let uploaded = match &conn {
        ActiveSession::Ssh(ssh_conn) if ssh_conn.protocol == Protocol::Sftp => {
            if let Some(sftp_session) = &ssh_conn.sftp {
                sftp::upload_file(sftp_session, &local_temp_path, &remote_path, |_, _| {}).await?
            } else {
                return Err(AppError::Sftp("SFTP subsystem is not initialized".into()));
            }
        }
        ActiveSession::Ssh(ssh_conn) => {
            scp::upload_file(ssh_conn, &local_temp_path, &remote_path, |_, _| {}).await?
        }
        ActiveSession::Ftp(ftp_conn) => {
            ftp_conn
                .upload_file_cancellable(&local_temp_path, &remote_path, 0, None, |_, _| {})
                .await?
        }
    };

    *last_synced_hash.lock().await = new_hash;
    *last_notified_hash.lock().await = new_hash;

    Ok(uploaded)
}

#[tauri::command]
pub async fn close_remote_edit(
    edit_id: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let removed = {
        let mut edits = state.remote_edits.lock().await;
        edits.remove(&edit_id)
    };
    if let Some(edit) = removed {
        remote_edit::cleanup_edit(edit);
    }
    Ok(())
}

#[tauri::command]
pub async fn list_remote_edits(
    state: State<'_, AppState>,
) -> Result<Vec<RemoteEditSession>, AppError> {
    let edits = state.remote_edits.lock().await;
    Ok(edits.values().map(|e| e.session.clone()).collect())
}

#[tauri::command]
pub async fn read_clipboard_text(app: AppHandle) -> Result<String, AppError> {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
            let text = clipboard
                .wait_for_text()
                .map(|s| s.to_string())
                .unwrap_or_default();
            let _ = tx.send(text);
        })
        .map_err(|e| AppError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())))?;
        return rx.await.map_err(|_| {
            AppError::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                "Clipboard read task was cancelled",
            ))
        });
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        tokio::task::spawn_blocking(|| {
            let mut clipboard = arboard::Clipboard::new().map_err(|e| {
                AppError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))
            })?;
            match clipboard.get_text() {
                Ok(text) => Ok(text),
                Err(arboard::Error::ContentNotAvailable) => Ok(String::new()),
                Err(e) => Err(AppError::Io(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    e.to_string(),
                ))),
            }
        })
        .await
        .map_err(|e| AppError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())))?
    }
}

#[tauri::command]
pub async fn write_clipboard_text(text: String, app: AppHandle) -> Result<(), AppError> {
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
            clipboard.set_text(&text);
            clipboard.store();
            let _ = tx.send(());
        })
        .map_err(|e| AppError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())))?;
        return rx.await.map_err(|_| {
            AppError::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                "Clipboard write task was cancelled",
            ))
        });
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        tokio::task::spawn_blocking(move || {
            let mut clipboard = arboard::Clipboard::new().map_err(|e| {
                AppError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))
            })?;
            clipboard.set_text(text).map_err(|e| {
                AppError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))
            })
        })
        .await
        .map_err(|e| AppError::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string())))?
    }
}

#[tauri::command]
pub async fn check_github_release_update(
) -> Result<Option<crate::updater::GitHubReleaseInfo>, AppError> {
    crate::updater::check_github_release_update().await
}

#[tauri::command]
pub async fn install_github_release_update(
    asset: crate::updater::GitHubReleaseAssetInfo,
    app: AppHandle,
) -> Result<crate::updater::InstallUpdateOutcome, AppError> {
    crate::updater::install_github_release_update(asset, app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_dirs_by_depth_orders_parents_before_children() {
        let dirs = vec![
            "a/b/c".to_string(),
            "x".to_string(),
            "a/b".to_string(),
            "a".to_string(),
            "x/y".to_string(),
        ];
        let grouped = group_dirs_by_depth(&dirs);
        let depths: Vec<usize> = grouped.keys().copied().collect();
        assert_eq!(depths, vec![0, 1, 2]);
        assert_eq!(grouped[&0], vec!["x", "a"]);
        assert_eq!(grouped[&1], vec!["a/b", "x/y"]);
        assert_eq!(grouped[&2], vec!["a/b/c"]);
    }
}
