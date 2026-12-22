use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::Mutex;

use crate::models::TransferRecord;
use crate::remote_edit::ActiveRemoteEdit;
use crate::ssh::ActiveConnection;
use crate::transfer_limiter::{ConcurrencyLimiter, DEFAULT_MAX_CONCURRENT_TRANSFERS};

pub struct AppState {
    pub connection: Mutex<Option<Arc<ActiveConnection>>>,
    pub transfers: Mutex<Vec<TransferRecord>>,
    pub profiles_lock: Mutex<()>,
    pub settings_lock: Mutex<()>,
    pub remote_edits: Mutex<HashMap<String, ActiveRemoteEdit>>,
    pub transfer_limiter: Arc<ConcurrencyLimiter>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            connection: Mutex::new(None),
            transfers: Mutex::new(Vec::new()),
            profiles_lock: Mutex::new(()),
            settings_lock: Mutex::new(()),
            remote_edits: Mutex::new(HashMap::new()),
            transfer_limiter: ConcurrencyLimiter::new(DEFAULT_MAX_CONCURRENT_TRANSFERS as usize),
        }
    }
}
