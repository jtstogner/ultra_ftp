use serde::{Deserialize, Serialize};

use crate::ssh::host_keys::HostKeyPromptInfo;
use crate::transfer_control::ConflictPolicy;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    Sftp,
    Scp,
    Ssh,
    Ftp,
    Ftps,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AuthMethod {
    Password {
        password: String,
    },
    PrivateKey {
        #[serde(rename = "keyPath")]
        key_path: String,
        passphrase: Option<String>,
    },
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub protocol: Protocol,
    pub auth: AuthMethod,
    #[serde(default)]
    pub proxy_jump: Option<String>,
    #[serde(default)]
    pub strict_host_key_checking: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub session_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub protocol: Protocol,
    pub initial_remote_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ConnectOutcome {
    Connected {
        session: SessionInfo,
    },
    HostKeyPrompt {
        prompt: HostKeyPromptInfo,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub modified_ms: Option<u64>,
    pub permissions: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferStatus {
    Preparing,
    Queued,
    InProgress,
    Completed,
    Failed,
    Cancelled,
    Skipped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRequest {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    pub direction: TransferDirection,
    pub local_path: String,
    pub remote_path: String,
    #[serde(default)]
    pub is_dir: bool,
    #[serde(default)]
    pub conflict_policy: Option<ConflictPolicy>,
    #[serde(default)]
    pub offset: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRecord {
    pub id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    pub direction: TransferDirection,
    pub protocol: Protocol,
    pub local_path: String,
    pub remote_path: String,
    #[serde(default)]
    pub is_dir: bool,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub files_total: Option<u32>,
    pub files_completed: Option<u32>,
    pub current_file: Option<String>,
    #[serde(default)]
    pub speed_bytes_per_sec: f64,
    #[serde(default)]
    pub eta_secs: Option<u64>,
    #[serde(default)]
    pub can_resume: bool,
    pub status: TransferStatus,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThemePreference {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SavedAuthType {
    Password,
    PrivateKey,
    Agent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum SecretUpdate {
    Keep,
    Clear,
    Set { secret: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub group: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub protocol: Protocol,
    pub auth_type: SavedAuthType,
    pub key_path: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
    pub default_remote_path: Option<String>,
    pub default_local_path: Option<String>,
    #[serde(default)]
    pub strict_host_key_checking: bool,
    pub last_connected_ms: Option<u64>,
    #[serde(default)]
    pub has_saved_secret: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub group: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub protocol: Protocol,
    pub auth_type: SavedAuthType,
    pub key_path: Option<String>,
    #[serde(default)]
    pub proxy_jump: Option<String>,
    pub default_remote_path: Option<String>,
    pub default_local_path: Option<String>,
    #[serde(default)]
    pub strict_host_key_checking: bool,
    #[serde(default)]
    pub secret_update: Option<SecretUpdate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgressEvent {
    pub id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub is_dir: bool,
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub files_total: Option<u32>,
    pub files_completed: Option<u32>,
    pub current_file: Option<String>,
    #[serde(default)]
    pub speed_bytes_per_sec: f64,
    #[serde(default)]
    pub eta_secs: Option<u64>,
    #[serde(default)]
    pub can_resume: bool,
    pub status: TransferStatus,
    pub error: Option<String>,
}

fn default_max_concurrent_transfers() -> u32 {
    crate::transfer_limiter::DEFAULT_MAX_CONCURRENT_TRANSFERS
}

fn default_sound_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub default_editor: Option<String>,
    #[serde(default = "default_max_concurrent_transfers")]
    pub max_concurrent_transfers: u32,
    #[serde(default)]
    pub default_conflict_policy: ConflictPolicy,
    #[serde(default = "default_sound_enabled")]
    pub sound_enabled: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            default_editor: None,
            max_concurrent_transfers: default_max_concurrent_transfers(),
            default_conflict_policy: ConflictPolicy::Ask,
            sound_enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEditSession {
    pub edit_id: String,
    pub remote_path: String,
    pub local_temp_path: String,
    pub file_name: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEditChangedEvent {
    pub edit_id: String,
    pub remote_path: String,
    pub local_temp_path: String,
    pub file_name: String,
    pub session_id: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteTarget {
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeletePhase {
    Scanning,
    Deleting,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteProgressEvent {
    pub id: String,
    pub side: String,
    pub target_path: String,
    pub phase: DeletePhase,
    pub deleted_items: u32,
    pub total_items: u32,
    pub current_path: Option<String>,
    pub error: Option<String>,
}
