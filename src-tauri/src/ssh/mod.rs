pub mod agent;
pub mod config_import;
pub mod host_keys;
pub mod scp;
pub mod sftp;
pub mod sftp_resume;
pub mod terminal;
pub mod tools;

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use russh::client::{self, AuthResult, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{Disconnect, MethodKind, MethodSet};
use russh_sftp::client::SftpSession;
use tokio::sync::Notify;
use tracing::{error, info, warn};
use uuid::Uuid;
use zeroize::Zeroize;

const MAX_CHANNELS_PER_SSH_CONN: usize = 4;
const MAX_POOLED_SSH_CONNS: usize = 6;
const MAX_OPEN_CHANNEL_ATTEMPTS: usize = 6;

use crate::error::AppError;
use crate::models::{AuthMethod, ConnectionConfig, Protocol};

enum HostKeyCheckMode {
    Prompt(Arc<StdMutex<Option<host_keys::HostKeyPromptInfo>>>),
    StrictKnownHosts,
}

pub struct SshClientHandler {
    host: String,
    port: u16,
    host_key_mode: HostKeyCheckMode,
}

impl client::Handler for SshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let pubkey = server_public_key.public_key();
        match host_keys::check_host_key(&self.host, self.port, &pubkey) {
            Ok(None) => Ok(true),
            Ok(Some(prompt)) => {
                match &self.host_key_mode {
                    HostKeyCheckMode::Prompt(slot) => {
                        warn!(
                            "Host key verification required for {}:{} ({:?})",
                            self.host, self.port, prompt.status
                        );
                        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
                        *guard = Some(prompt);
                    }
                    HostKeyCheckMode::StrictKnownHosts => {
                        warn!(
                            "Rejecting unverified host key for {}:{} ({:?}) on secondary connection",
                            self.host, self.port, prompt.status
                        );
                    }
                }
                Ok(false)
            }
            Err(err) => {
                error!(
                    "Host key verification error for {}:{}: {err}; rejecting connection",
                    self.host, self.port
                );
                Ok(false)
            }
        }
    }
}

pub enum ConnectSshResult {
    Connected(ActiveConnection, String),
    HostKeyPrompt(host_keys::HostKeyPromptInfo),
}

struct SessionConfig(ConnectionConfig);

impl Drop for SessionConfig {
    fn drop(&mut self) {
        match &mut self.0.auth {
            AuthMethod::Password { password } => password.zeroize(),
            AuthMethod::PrivateKey { passphrase, .. } => {
                if let Some(ref mut p) = passphrase {
                    p.zeroize();
                }
            }
            AuthMethod::Agent => {}
        }
    }
}

pub struct ChannelLease {
    active_channels: Arc<AtomicUsize>,
    notify: Arc<Notify>,
}

impl Drop for ChannelLease {
    fn drop(&mut self) {
        self.active_channels.fetch_sub(1, Ordering::AcqRel);
        self.notify.notify_one();
    }
}

struct PooledSsh<H = Handle<SshClientHandler>> {
    id: u64,
    handle: Arc<H>,
    active_channels: Arc<AtomicUsize>,
    max_channels: usize,
    is_primary: bool,
}

struct SshPoolState<H = Handle<SshClientHandler>> {
    entries: Vec<PooledSsh<H>>,
    next_id: u64,
    opening: bool,
    closed: bool,
}

impl<H> SshPoolState<H> {
    fn acquire_best_slot(&self, notify: &Arc<Notify>) -> Option<(u64, Arc<H>, ChannelLease)> {
        let mut best: Option<(&PooledSsh<H>, usize)> = None;
        for entry in &self.entries {
            let active = entry.active_channels.load(Ordering::Acquire);
            if active < entry.max_channels {
                match best {
                    Some((_, best_active)) if active >= best_active => {}
                    _ => best = Some((entry, active)),
                }
            }
        }

        let (entry, _) = best?;
        entry.active_channels.fetch_add(1, Ordering::AcqRel);
        Some((
            entry.id,
            Arc::clone(&entry.handle),
            ChannelLease {
                active_channels: Arc::clone(&entry.active_channels),
                notify: Arc::clone(notify),
            },
        ))
    }

    fn lower_cap_after_rejection(&mut self, id: u64, active_during_failure: usize) -> Option<usize> {
        let entry = self.entries.iter_mut().find(|e| e.id == id)?;
        let new_cap = entry
            .max_channels
            .min(active_during_failure.saturating_sub(1).max(1));
        entry.max_channels = new_cap;
        Some(new_cap)
    }

    fn mark_dead(&mut self, id: u64) -> bool {
        if let Some(pos) = self.entries.iter().position(|e| e.id == id) {
            if self.entries[pos].is_primary {
                self.entries[pos].max_channels = 0;
                return false;
            }
            self.entries.remove(pos);
            return true;
        }
        false
    }

    fn has_usable_entry(&self) -> bool {
        self.entries.iter().any(|e| e.max_channels > 0)
    }
}

struct SshPool {
    state: StdMutex<SshPoolState>,
    notify: Arc<Notify>,
}

struct OpeningGuard<'a> {
    pool: &'a SshPool,
}

impl Drop for OpeningGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
        state.opening = false;
        self.pool.notify.notify_waiters();
    }
}

pub struct ActiveConnection {
    pub session_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub protocol: Protocol,
    pub ssh: Arc<Handle<SshClientHandler>>,
    jump_ssh: Option<Arc<Handle<SshClientHandler>>>,
    pub sftp: Option<Arc<SftpSession>>,
    config: SessionConfig,
    pool: SshPool,
}

impl ActiveConnection {
    pub async fn open_exec_channel(&self) -> Result<(ChannelLease, russh::Channel<client::Msg>), AppError> {
        let mut failures = 0usize;

        loop {
            let (conn_id, handle, lease) = loop {
                let wait_notify = {
                    let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
                    if state.closed {
                        return Err(AppError::NotConnected);
                    }
                    if let Some(slot) = state.acquire_best_slot(&self.pool.notify) {
                        break slot;
                    }
                    if !state.opening && state.entries.len() < MAX_POOLED_SSH_CONNS {
                        state.opening = true;
                        None
                    } else if !state.opening && !state.has_usable_entry() {
                        return Err(AppError::Ssh(
                            "No usable SSH connections remain in pool".into(),
                        ));
                    } else {
                        Some(Arc::clone(&self.pool.notify))
                    }
                };

                if let Some(notify) = wait_notify {
                    let notified = notify.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();
                    // Re-check once after enabling to avoid a missed wakeup between releasing the lock and pinning.
                    let ready = {
                        let state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
                        state.closed
                            || state.entries.iter().any(|e| {
                                e.active_channels.load(Ordering::Acquire) < e.max_channels
                            })
                            || (!state.opening && state.entries.len() < MAX_POOLED_SSH_CONNS)
                    };
                    if !ready {
                        notified.await;
                    }
                    continue;
                }

                let _guard = OpeningGuard { pool: &self.pool };
                match open_authenticated_handle(&self.config.0, self.jump_ssh.as_deref(), None).await {
                    Ok(new_handle) => {
                        let slot = {
                            let mut state =
                                self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
                            if state.closed {
                                None
                            } else {
                                let id = state.next_id;
                                state.next_id += 1;
                                let active_channels = Arc::new(AtomicUsize::new(1));
                                let lease = ChannelLease {
                                    active_channels: Arc::clone(&active_channels),
                                    notify: Arc::clone(&self.pool.notify),
                                };
                                state.entries.push(PooledSsh {
                                    id,
                                    handle: Arc::clone(&new_handle),
                                    active_channels,
                                    max_channels: MAX_CHANNELS_PER_SSH_CONN,
                                    is_primary: false,
                                });
                                info!(
                                    "Opened pooled SSH connection #{id} for {}@{} ({} total)",
                                    self.username,
                                    self.host,
                                    state.entries.len()
                                );
                                Some((id, Arc::clone(&new_handle), lease))
                            }
                        };
                        drop(_guard);

                        match slot {
                            Some(s) => break s,
                            None => {
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(2),
                                    new_handle.disconnect(
                                        Disconnect::ByApplication,
                                        "Session closed",
                                        "en",
                                    ),
                                )
                                .await;
                                return Err(AppError::NotConnected);
                            }
                        }
                    }
                    Err(err) => {
                        drop(_guard);
                        failures += 1;
                        let has_usable = {
                            let state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
                            state.has_usable_entry()
                        };
                        if failures >= MAX_OPEN_CHANNEL_ATTEMPTS || !has_usable {
                            return Err(err);
                        }
                        warn!(
                            "Failed to expand SSH connection pool (attempt {failures}/{MAX_OPEN_CHANNEL_ATTEMPTS}): {err}"
                        );
                        let backoff_ms = (failures as u64 * 100).min(500);
                        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    }
                }
            };

            match handle.channel_open_session().await {
                Ok(channel) => return Ok((lease, channel)),
                Err(err) => {
                    let active_during_failure = lease.active_channels.load(Ordering::Acquire);
                    drop(lease);

                    match &err {
                        russh::Error::ChannelOpenFailure(reason) => {
                            let new_cap = {
                                let mut state =
                                    self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
                                state.lower_cap_after_rejection(conn_id, active_during_failure)
                            };
                            self.pool.notify.notify_waiters();
                            warn!(
                                "SSH connection #{conn_id} rejected channel open ({reason:?}) at {active_during_failure} active; capped max_channels to {new_cap:?}"
                            );
                        }
                        other => {
                            let evicted = {
                                let mut state =
                                    self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
                                state.mark_dead(conn_id)
                            };
                            self.pool.notify.notify_waiters();
                            warn!(
                                "SSH connection #{conn_id} failed channel open ({other}); evicted={evicted}"
                            );
                        }
                    }

                    failures += 1;
                    if failures >= MAX_OPEN_CHANNEL_ATTEMPTS {
                        return Err(AppError::Ssh(format!("failed to open SSH channel: {err}")));
                    }
                    let backoff_ms = (failures as u64 * 100).min(500);
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                }
            }
        }
    }

    pub async fn disconnect_all(&self, reason: &str) {
        let mut handles: Vec<Arc<Handle<SshClientHandler>>> = {
            let mut state = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
            state.closed = true;
            state.entries.drain(..).map(|e| e.handle).collect()
        };
        self.pool.notify.notify_waiters();

        if !handles.iter().any(|h| Arc::ptr_eq(h, &self.ssh)) {
            handles.push(Arc::clone(&self.ssh));
        }

        for handle in handles {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                handle.disconnect(Disconnect::ByApplication, reason, "en"),
            )
            .await;
        }

        if let Some(jump) = &self.jump_ssh {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                jump.disconnect(Disconnect::ByApplication, reason, "en"),
            )
            .await;
        }
    }
}

fn expand_tilde(path: &str) -> PathBuf {
    if path == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(path));
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

fn rsa_hash_candidates(preferred: Option<Option<HashAlg>>) -> Vec<Option<HashAlg>> {
    let mut candidates = Vec::with_capacity(4);
    if let Some(alg) = preferred {
        candidates.push(alg);
    }
    for alg in [Some(HashAlg::Sha512), Some(HashAlg::Sha256), None] {
        if !candidates.contains(&alg) {
            candidates.push(alg);
        }
    }
    candidates
}

fn format_method_list(methods: &MethodSet) -> String {
    methods
        .iter()
        .map(<&str>::from)
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_auth_failure(attempted: &str, remaining: &MethodSet, partial_success: bool) -> String {
    let methods = format_method_list(remaining);
    if partial_success {
        if methods.is_empty() {
            "Partial authentication succeeded, but server requires another authentication step"
                .to_string()
        } else {
            format!(
                "Partial authentication succeeded, but server requires another authentication step (accepted next: {methods})"
            )
        }
    } else if !methods.is_empty() {
        format!("Server rejected {attempted} authentication (server accepts: {methods})")
    } else {
        format!(
            "Server closed connection during {attempted} authentication (check username, host key, or server auth policy)"
        )
    }
}

async fn authenticate_with_password(
    session: &mut Handle<SshClientHandler>,
    username: &str,
    password: &str,
) -> Result<(), AppError> {
    let result = session
        .authenticate_password(username, password)
        .await
        .map_err(|e| AppError::AuthFailed(e.to_string()))?;

    match result {
        AuthResult::Success => Ok(()),
        AuthResult::Failure {
            remaining_methods,
            partial_success,
        } => {
            if !partial_success && remaining_methods.contains(&MethodKind::KeyboardInteractive) {
                info!(
                    "Password auth rejected for '{username}'; falling back to keyboard-interactive"
                );
                let mut kb = session
                    .authenticate_keyboard_interactive_start(username, None)
                    .await
                    .map_err(|e| AppError::AuthFailed(e.to_string()))?;

                for _ in 0..5 {
                    match kb {
                        KeyboardInteractiveAuthResponse::Success => return Ok(()),
                        KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                            let responses = prompts
                                .iter()
                                .map(|_| password.to_string())
                                .collect::<Vec<_>>();
                            kb = session
                                .authenticate_keyboard_interactive_respond(responses)
                                .await
                                .map_err(|e| AppError::AuthFailed(e.to_string()))?;
                        }
                        KeyboardInteractiveAuthResponse::Failure {
                            remaining_methods: kb_rem,
                            partial_success: kb_partial,
                        } => {
                            let msg = format_auth_failure(
                                "password / keyboard-interactive",
                                &kb_rem,
                                kb_partial,
                            );
                            warn!(
                                "Keyboard-interactive auth failed for '{username}' (partial={kb_partial}, remaining=[{}])",
                                format_method_list(&kb_rem)
                            );
                            return Err(AppError::AuthFailed(msg));
                        }
                    }
                }

                return Err(AppError::AuthFailed(
                    "Keyboard-interactive authentication exceeded maximum prompt rounds".into(),
                ));
            }

            let msg = format_auth_failure("password", &remaining_methods, partial_success);
            warn!(
                "Password auth failed for '{username}' (partial={partial_success}, remaining=[{}])",
                format_method_list(&remaining_methods)
            );
            Err(AppError::AuthFailed(msg))
        }
    }
}

async fn authenticate_with_key(
    session: &mut Handle<SshClientHandler>,
    username: &str,
    key_path: &str,
    passphrase: Option<&str>,
) -> Result<(), AppError> {
    if key_path.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "SSH private key path is required".into(),
        ));
    }

    let resolved_path = expand_tilde(key_path.trim());
    let passphrase_ref = passphrase.filter(|s| !s.is_empty());
    let key = keys::load_secret_key(&resolved_path, passphrase_ref).map_err(|e| {
        AppError::AuthFailed(format!(
            "failed to load private key '{}': {e}",
            resolved_path.display()
        ))
    })?;

    let key_alg = key.algorithm();
    let key = Arc::new(key);

    let mut last_remaining = MethodSet::empty();
    let mut last_partial = false;

    if key_alg.clone().is_rsa() {
        let preferred = tokio::time::timeout(
            Duration::from_secs(2),
            session.best_supported_rsa_hash(),
        )
        .await
        .ok()
        .and_then(|res| res.ok())
        .flatten();

        for hash_alg in rsa_hash_candidates(preferred) {
            let key_with_hash = PrivateKeyWithHashAlg::new(key.clone(), hash_alg);
            let result = session
                .authenticate_publickey(username, key_with_hash)
                .await
                .map_err(|e| AppError::AuthFailed(e.to_string()))?;

            match result {
                AuthResult::Success => return Ok(()),
                AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                } => {
                    last_remaining = remaining_methods;
                    last_partial = partial_success;
                    if partial_success
                        || (!last_remaining.is_empty()
                            && !last_remaining.contains(&MethodKind::PublicKey))
                    {
                        break;
                    }
                }
            }
        }
    } else {
        let result = session
            .authenticate_publickey(username, PrivateKeyWithHashAlg::new(key.clone(), None))
            .await
            .map_err(|e| AppError::AuthFailed(e.to_string()))?;

        match result {
            AuthResult::Success => return Ok(()),
            AuthResult::Failure {
                remaining_methods,
                partial_success,
            } => {
                if !partial_success && remaining_methods.contains(&MethodKind::PublicKey) {
                    let direct_result = session
                        .authenticate_publickey_direct(
                            username,
                            PrivateKeyWithHashAlg::new(key.clone(), None),
                        )
                        .await
                        .map_err(|e| AppError::AuthFailed(e.to_string()))?;

                    match direct_result {
                        AuthResult::Success => return Ok(()),
                        AuthResult::Failure {
                            remaining_methods: direct_rem,
                            partial_success: direct_partial,
                        } => {
                            last_remaining = direct_rem;
                            last_partial = direct_partial;
                        }
                    }
                } else {
                    last_remaining = remaining_methods;
                    last_partial = partial_success;
                }
            }
        }
    }

    let msg = format_auth_failure("public key", &last_remaining, last_partial);
    warn!(
        "Public key auth failed for '{username}' using {key_alg} (partial={last_partial}, remaining=[{}])",
        format_method_list(&last_remaining)
    );
    Err(AppError::AuthFailed(msg))
}

async fn open_sftp_session(ssh: &Handle<SshClientHandler>) -> Result<SftpSession, AppError> {
    let channel = ssh
        .channel_open_session()
        .await
        .map_err(|e| AppError::Ssh(format!("failed to open SSH channel: {e}")))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| AppError::Sftp(format!("failed to request SFTP subsystem: {e}")))?;
    SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| AppError::Sftp(format!("failed to initialize SFTP session: {e}")))
}

async fn authenticate_handle(
    session: &mut Handle<SshClientHandler>,
    username: &str,
    auth: &AuthMethod,
) -> Result<(), AppError> {
    match auth {
        AuthMethod::Password { password } => {
            authenticate_with_password(session, username, password).await
        }
        AuthMethod::PrivateKey {
            key_path,
            passphrase,
        } => authenticate_with_key(session, username, key_path, passphrase.as_deref()).await,
        AuthMethod::Agent => agent::authenticate_with_agent(session, username).await,
    }
}

async fn authenticate_jump_handle(
    session: &mut Handle<SshClientHandler>,
    jump_user: &str,
    target_auth: &AuthMethod,
) -> Result<(), AppError> {
    match agent::authenticate_with_agent(session, jump_user).await {
        Ok(()) => Ok(()),
        Err(agent_err) => match target_auth {
            AuthMethod::Agent => Err(AppError::AuthFailed(format!(
                "ProxyJump agent authentication failed: {agent_err}"
            ))),
            fallback => {
                warn!("ProxyJump agent auth failed ({agent_err}); falling back to connection credentials");
                authenticate_handle(session, jump_user, fallback)
                    .await
                    .map_err(|fb_err| {
                        AppError::AuthFailed(format!(
                            "ProxyJump authentication failed (agent: {agent_err}; fallback: {fb_err})"
                        ))
                    })
            }
        },
    }
}

fn default_ssh_config() -> Arc<client::Config> {
    Arc::new(client::Config {
        inactivity_timeout: Some(Duration::from_secs(60)),
        keepalive_interval: Some(Duration::from_secs(15)),
        ..Default::default()
    })
}

fn build_handler(
    host: &str,
    port: u16,
    prompt_slot: Option<&Arc<StdMutex<Option<host_keys::HostKeyPromptInfo>>>>,
) -> SshClientHandler {
    SshClientHandler {
        host: host.trim().to_string(),
        port,
        host_key_mode: match prompt_slot {
            Some(slot) => HostKeyCheckMode::Prompt(Arc::clone(slot)),
            None => HostKeyCheckMode::StrictKnownHosts,
        },
    }
}

async fn open_jump_handle(
    jump_spec_str: &str,
    target_config: &ConnectionConfig,
    prompt_slot: Option<&Arc<StdMutex<Option<host_keys::HostKeyPromptInfo>>>>,
) -> Result<Arc<Handle<SshClientHandler>>, AppError> {
    let spec = agent::parse_jump_host(jump_spec_str)?;
    let jump_user = spec
        .username
        .as_deref()
        .unwrap_or_else(|| target_config.username.trim());
    let handler = build_handler(&spec.host, spec.port, prompt_slot);

    let mut session = tokio::time::timeout(
        Duration::from_secs(15),
        client::connect(
            default_ssh_config(),
            (spec.host.as_str(), spec.port),
            handler,
        ),
    )
    .await
    .map_err(|_| {
        AppError::Ssh(format!(
            "ProxyJump connection to {}:{} timed out after 15 seconds",
            spec.host, spec.port
        ))
    })?
    .map_err(|e| AppError::Ssh(format!("ProxyJump connection failed: {e}")))?;

    authenticate_jump_handle(&mut session, jump_user, &target_config.auth).await?;
    Ok(Arc::new(session))
}

async fn open_authenticated_handle(
    config: &ConnectionConfig,
    jump_ssh: Option<&Handle<SshClientHandler>>,
    prompt_slot: Option<&Arc<StdMutex<Option<host_keys::HostKeyPromptInfo>>>>,
) -> Result<Arc<Handle<SshClientHandler>>, AppError> {
    let ssh_cfg = default_ssh_config();
    let handler = build_handler(&config.host, config.port, prompt_slot);

    let mut session = if let Some(jump) = jump_ssh {
        agent::connect_via_jump_host(jump, config.host.trim(), config.port, ssh_cfg, handler).await?
    } else {
        tokio::time::timeout(
            Duration::from_secs(15),
            client::connect(ssh_cfg, (config.host.trim(), config.port), handler),
        )
        .await
        .map_err(|_| AppError::Ssh("Connection timed out after 15 seconds".into()))?
        .map_err(|e| AppError::Ssh(e.to_string()))?
    };

    authenticate_handle(&mut session, config.username.trim(), &config.auth).await?;
    Ok(Arc::new(session))
}

pub async fn connect_ssh(config: &ConnectionConfig) -> Result<ConnectSshResult, AppError> {
    if config.host.trim().is_empty() {
        return Err(AppError::InvalidInput("Host cannot be empty".into()));
    }
    if config.username.trim().is_empty() {
        return Err(AppError::InvalidInput("Username cannot be empty".into()));
    }
    if config.port == 0 {
        return Err(AppError::InvalidInput("Port must be between 1 and 65535".into()));
    }

    let prompt_slot: Arc<StdMutex<Option<host_keys::HostKeyPromptInfo>>> =
        Arc::new(StdMutex::new(None));

    let jump_spec = config
        .proxy_jump
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let jump_ssh = if let Some(spec_str) = jump_spec {
        match open_jump_handle(spec_str, config, Some(&prompt_slot)).await {
            Ok(handle) => Some(handle),
            Err(err) => {
                let maybe_prompt = prompt_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
                if let Some(prompt) = maybe_prompt {
                    return Ok(ConnectSshResult::HostKeyPrompt(prompt));
                }
                return Err(err);
            }
        }
    } else {
        None
    };

    let ssh = match open_authenticated_handle(config, jump_ssh.as_deref(), Some(&prompt_slot)).await
    {
        Ok(handle) => handle,
        Err(err) => {
            if let Some(jump) = &jump_ssh {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    jump.disconnect(Disconnect::ByApplication, "Target connection failed", "en"),
                )
                .await;
            }
            let maybe_prompt = prompt_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(prompt) = maybe_prompt {
                return Ok(ConnectSshResult::HostKeyPrompt(prompt));
            }
            return Err(err);
        }
    };

    let (sftp, initial_remote_path) = match config.protocol {
        Protocol::Sftp => {
            let sftp_session = open_sftp_session(&ssh).await?;
            let cwd = sftp_session
                .canonicalize(".")
                .await
                .unwrap_or_else(|_| "/".to_string());
            (Some(Arc::new(sftp_session)), cwd)
        }
        Protocol::Scp => match open_sftp_session(&ssh).await {
            Ok(sftp_session) => {
                let cwd = sftp_session
                    .canonicalize(".")
                    .await
                    .unwrap_or_else(|_| "/".to_string());
                (Some(Arc::new(sftp_session)), cwd)
            }
            Err(err) => {
                warn!("SFTP subsystem unavailable for SCP session ({err}); falling back to exec listing");
                let cwd = scp::exec_pwd(&ssh)
                    .await
                    .unwrap_or_else(|_| "/".to_string());
                (None, cwd)
            }
        },
        Protocol::Ssh => {
            let cwd = scp::exec_pwd(&ssh)
                .await
                .unwrap_or_else(|_| "/".to_string());
            (None, cwd)
        }
        Protocol::Ftp | Protocol::Ftps => {
            return Err(AppError::InvalidInput(
                "FTP/FTPS connections are not handled by the SSH transport".into(),
            ));
        }
    };

    let primary_active = if sftp.is_some() { 1 } else { 0 };
    let pool = SshPool {
        state: StdMutex::new(SshPoolState {
            entries: vec![PooledSsh {
                id: 0,
                handle: Arc::clone(&ssh),
                active_channels: Arc::new(AtomicUsize::new(primary_active)),
                max_channels: MAX_CHANNELS_PER_SSH_CONN,
                is_primary: true,
            }],
            next_id: 1,
            opening: false,
            closed: false,
        }),
        notify: Arc::new(Notify::new()),
    };

    let conn = ActiveConnection {
        session_id: Uuid::new_v4().to_string(),
        host: config.host.trim().to_string(),
        port: config.port,
        username: config.username.trim().to_string(),
        protocol: config.protocol,
        ssh,
        jump_ssh,
        sftp,
        config: SessionConfig(config.clone()),
        pool,
    };

    Ok(ConnectSshResult::Connected(conn, initial_remote_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rsa_hash_candidates_prefers_sha2_and_deduplicates() {
        assert_eq!(
            rsa_hash_candidates(None),
            vec![Some(HashAlg::Sha512), Some(HashAlg::Sha256), None]
        );
        assert_eq!(
            rsa_hash_candidates(Some(Some(HashAlg::Sha256))),
            vec![Some(HashAlg::Sha256), Some(HashAlg::Sha512), None]
        );
        assert_eq!(
            rsa_hash_candidates(Some(None)),
            vec![None, Some(HashAlg::Sha512), Some(HashAlg::Sha256)]
        );
    }

    #[test]
    fn expand_tilde_handles_home_and_regular_paths() {
        let regular = expand_tilde("/etc/ssh/key");
        assert_eq!(regular, PathBuf::from("/etc/ssh/key"));

        if let Some(home) = dirs::home_dir() {
            assert_eq!(expand_tilde("~"), home);
            assert_eq!(expand_tilde("~/.ssh/id_ed25519"), home.join(".ssh/id_ed25519"));
        }
    }

    #[test]
    fn format_auth_failure_reports_methods_and_partial_success() {
        let methods = MethodSet::from(&[MethodKind::PublicKey, MethodKind::KeyboardInteractive][..]);
        let msg = format_auth_failure("password", &methods, false);
        assert!(msg.contains("password"));
        assert!(msg.contains("publickey, keyboard-interactive"));

        let partial = format_auth_failure("public key", &methods, true);
        assert!(partial.contains("Partial authentication succeeded"));
        assert!(partial.contains("publickey, keyboard-interactive"));

        let empty = MethodSet::empty();
        let closed = format_auth_failure("public key", &empty, false);
        assert!(closed.contains("closed connection"));
    }

    #[tokio::test]
    async fn channel_lease_drop_decrements_and_notifies() {
        let active = Arc::new(AtomicUsize::new(1));
        let notify = Arc::new(Notify::new());
        let waiter_notify = Arc::clone(&notify);

        let notified = waiter_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let lease = ChannelLease {
            active_channels: Arc::clone(&active),
            notify,
        };
        drop(lease);

        assert_eq!(active.load(Ordering::Acquire), 0);
        tokio::time::timeout(Duration::from_millis(200), notified)
            .await
            .expect("expected waiter to be notified on lease drop");
    }

    #[test]
    fn pool_acquire_picks_least_loaded_and_respects_cap() {
        let notify = Arc::new(Notify::new());
        let state = SshPoolState {
            entries: vec![
                PooledSsh {
                    id: 0,
                    handle: Arc::new(()),
                    active_channels: Arc::new(AtomicUsize::new(1)), // primary with SFTP
                    max_channels: 4,
                    is_primary: true,
                },
                PooledSsh {
                    id: 1,
                    handle: Arc::new(()),
                    active_channels: Arc::new(AtomicUsize::new(0)),
                    max_channels: 4,
                    is_primary: false,
                },
            ],
            next_id: 2,
            opening: false,
            closed: false,
        };

        let (id1, _, lease1) = state.acquire_best_slot(&notify).unwrap();
        assert_eq!(id1, 1);
        let (id2, _, lease2) = state.acquire_best_slot(&notify).unwrap();
        assert_eq!(id2, 0);
        let (id3, _, lease3) = state.acquire_best_slot(&notify).unwrap();
        assert_eq!(id3, 1);

        // Fill remaining slots (id 0 has 2/4, id 1 has 2/4).
        let (_, _, _lease4) = state.acquire_best_slot(&notify).unwrap();
        let (_, _, _lease5) = state.acquire_best_slot(&notify).unwrap();
        let (_, _, _lease6) = state.acquire_best_slot(&notify).unwrap();
        let (_, _, _lease7) = state.acquire_best_slot(&notify).unwrap();
        assert!(state.acquire_best_slot(&notify).is_none());

        drop(lease1);
        drop(lease2);
        drop(lease3);
        let (id_after, _, _lease) = state.acquire_best_slot(&notify).unwrap();
        assert!(id_after == 0 || id_after == 1);
    }

    #[test]
    fn pool_lower_cap_after_rejection_adapts_primary_and_secondary() {
        let mut state = SshPoolState {
            entries: vec![
                PooledSsh {
                    id: 0,
                    handle: Arc::new(()),
                    active_channels: Arc::new(AtomicUsize::new(1)), // SFTP baseline
                    max_channels: 4,
                    is_primary: true,
                },
                PooledSsh {
                    id: 1,
                    handle: Arc::new(()),
                    active_channels: Arc::new(AtomicUsize::new(0)),
                    max_channels: 4,
                    is_primary: false,
                },
            ],
            next_id: 2,
            opening: false,
            closed: false,
        };

        // Failure while primary had 2 active (1 SFTP + 1 failed exec) -> cap becomes 1 (SFTP-only).
        assert_eq!(state.lower_cap_after_rejection(0, 2), Some(1));
        let notify = Arc::new(Notify::new());
        let (picked, _, _lease) = state.acquire_best_slot(&notify).unwrap();
        assert_eq!(picked, 1);

        // Failure on secondary at 4 active -> cap lowers from 4 to 3.
        assert_eq!(state.lower_cap_after_rejection(1, 4), Some(3));
        // Secondary failing at 1 active does not drop below 1.
        assert_eq!(state.lower_cap_after_rejection(1, 1), Some(1));

        // Marking secondary dead removes it; marking primary dead zeroes its cap without removing.
        assert!(state.mark_dead(1));
        assert_eq!(state.entries.len(), 1);
        assert!(!state.mark_dead(0));
        assert_eq!(state.entries[0].max_channels, 0);
        assert!(!state.has_usable_entry());
    }
}
