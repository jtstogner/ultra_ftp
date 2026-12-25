use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

use crate::error::AppError;
use crate::models::TransferRecord;
use crate::remote_edit::ActiveRemoteEdit;
use crate::ssh::terminal::TerminalManager;
use crate::ssh::ActiveConnection;
use crate::transfer_control::TransferRegistry;
use crate::transfer_limiter::{ConcurrencyLimiter, DEFAULT_MAX_CONCURRENT_TRANSFERS};

pub struct AppState {
    pub sessions: Mutex<HashMap<String, Arc<ActiveConnection>>>,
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
    ) -> Result<Arc<ActiveConnection>, AppError> {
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

    pub async fn insert_session(&self, conn: Arc<ActiveConnection>) {
        let id = conn.session_id.clone();
        {
            let mut sessions = self.sessions.lock().await;
            sessions.insert(id.clone(), conn);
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

    pub async fn remove_session(&self, session_id: Option<&str>) -> Option<Arc<ActiveConnection>> {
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
