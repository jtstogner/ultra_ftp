use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

use crate::error::AppError;
use crate::ftp::FtpConnection;
use crate::models::{Protocol, TransferRecord};
use crate::remote_edit::ActiveRemoteEdit;
use crate::ssh::terminal::TerminalManager;
use crate::ssh::ActiveConnection;
use crate::transfer_control::TransferRegistry;
use crate::transfer_limiter::{ConcurrencyLimiter, DEFAULT_MAX_CONCURRENT_TRANSFERS};

#[derive(Clone)]
pub enum ActiveSession {
    Ssh(Arc<ActiveConnection>),
    Ftp(Arc<FtpConnection>),
}

impl ActiveSession {
    pub fn session_id(&self) -> &str {
        match self {
            Self::Ssh(c) => &c.session_id,
            Self::Ftp(c) => &c.session_id,
        }
    }

    #[allow(dead_code)]
    pub fn host(&self) -> &str {
        match self {
            Self::Ssh(c) => &c.host,
            Self::Ftp(c) => &c.host,
        }
    }

    #[allow(dead_code)]
    pub fn port(&self) -> u16 {
        match self {
            Self::Ssh(c) => c.port,
            Self::Ftp(c) => c.port,
        }
    }

    #[allow(dead_code)]
    pub fn username(&self) -> &str {
        match self {
            Self::Ssh(c) => &c.username,
            Self::Ftp(c) => &c.username,
        }
    }

    pub fn protocol(&self) -> Protocol {
        match self {
            Self::Ssh(c) => c.protocol,
            Self::Ftp(c) => c.protocol,
        }
    }

    pub fn as_ssh(&self) -> Result<&Arc<ActiveConnection>, AppError> {
        match self {
            Self::Ssh(c) => Ok(c),
            Self::Ftp(_) => Err(AppError::InvalidInput(
                "This action is not supported over FTP/FTPS".into(),
            )),
        }
    }

    pub async fn disconnect_all(&self, reason: &str) {
        match self {
            Self::Ssh(c) => c.disconnect_all(reason).await,
            Self::Ftp(c) => c.disconnect_all().await,
        }
    }
}

pub struct AppState {
    pub sessions: Mutex<HashMap<String, ActiveSession>>,
    pub active_session_id: Mutex<Option<String>>,
    pub transfers: Mutex<Vec<TransferRecord>>,
    pub transfer_registry: TransferRegistry,
    pub terminals: TerminalManager,
    pub profiles_lock: Mutex<()>,
    pub settings_lock: Mutex<()>,
    pub remote_edits: Mutex<HashMap<String, ActiveRemoteEdit>>,
    pub transfer_limiter: Arc<ConcurrencyLimiter>,
}

impl AppState {
    pub async fn resolve_connection(
        &self,
        session_id: Option<&str>,
    ) -> Result<ActiveSession, AppError> {
        let requested = session_id.map(str::trim).filter(|s| !s.is_empty());
        let resolved_id = match requested {
            Some(id) => id.to_string(),
            None => self
                .active_session_id
                .lock()
                .await
                .clone()
                .ok_or(AppError::NotConnected)?,
        };
        let sessions = self.sessions.lock().await;
        sessions
            .get(&resolved_id)
            .cloned()
            .ok_or(AppError::NotConnected)
    }

    pub async fn insert_session(&self, session: ActiveSession) {
        let id = session.session_id().to_string();
        {
            let mut sessions = self.sessions.lock().await;
            sessions.insert(id.clone(), session);
        }
        *self.active_session_id.lock().await = Some(id);
    }

    pub async fn set_active_session(&self, session_id: &str) -> Result<(), AppError> {
        let id = session_id.trim();
        let exists = {
            let sessions = self.sessions.lock().await;
            sessions.contains_key(id)
        };
        if !exists {
            return Err(AppError::NotConnected);
        }
        *self.active_session_id.lock().await = Some(id.to_string());
        Ok(())
    }

    pub async fn remove_session(&self, session_id: Option<&str>) -> Option<ActiveSession> {
        let requested = session_id.map(str::trim).filter(|s| !s.is_empty());
        let target_id = match requested {
            Some(id) => id.to_string(),
            None => self.active_session_id.lock().await.clone()?,
        };

        let (removed, next_active) = {
            let mut sessions = self.sessions.lock().await;
            let removed = sessions.remove(&target_id);
            let next_active = sessions.keys().next().cloned();
            (removed, next_active)
        };

        if removed.is_some() {
            let mut active = self.active_session_id.lock().await;
            if active.as_deref() == Some(target_id.as_str()) {
                *active = next_active;
            }
        }

        removed
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            active_session_id: Mutex::new(None),
            transfers: Mutex::new(Vec::new()),
            transfer_registry: TransferRegistry::new(),
            terminals: TerminalManager::new(),
            profiles_lock: Mutex::new(()),
            settings_lock: Mutex::new(()),
            remote_edits: Mutex::new(HashMap::new()),
            transfer_limiter: ConcurrencyLimiter::new(DEFAULT_MAX_CONCURRENT_TRANSFERS as usize),
        }
    }
}
