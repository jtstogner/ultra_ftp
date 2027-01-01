use std::path::Path;

use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("I/O error for '{path}': {source}")]
    IoPath {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("SSH error: {0}")]
    Ssh(String),
    #[error("SFTP error: {0}")]
    Sftp(String),
    #[error("SCP error: {0}")]
    Scp(String),
    #[error("FTP error: {0}")]
    Ftp(String),
    #[error("Authentication failed: {0}")]
    AuthFailed(String),
    #[error("Not connected to a remote host")]
    NotConnected,
    #[error("Transfer cancelled")]
    Cancelled,
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("Update error: {0}")]
    Update(String),
}

impl AppError {
    pub fn io_path(path: impl AsRef<Path>, source: std::io::Error) -> Self {
        Self::IoPath {
            path: path.as_ref().display().to_string(),
            source,
        }
    }
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}
