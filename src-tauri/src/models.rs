use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    Sftp,
    Scp,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRequest {
    #[serde(default)]
    pub id: Option<String>,
    pub direction: TransferDirection,
    pub local_path: String,
    pub remote_path: String,
    #[serde(default)]
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRecord {
    pub id: String,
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
    pub is_dir: bool,
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub files_total: Option<u32>,
    pub files_completed: Option<u32>,
    pub current_file: Option<String>,
    pub status: TransferStatus,
    pub error: Option<String>,
}

fn default_max_concurrent_transfers() -> u32 {
    crate::transfer_limiter::DEFAULT_MAX_CONCURRENT_TRANSFERS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub default_editor: Option<String>,
    #[serde(default = "default_max_concurrent_transfers")]
    pub max_concurrent_transfers: u32,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            default_editor: None,
            max_concurrent_transfers: default_max_concurrent_transfers(),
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
