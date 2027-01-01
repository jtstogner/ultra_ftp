use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::AppError;
use crate::models::{ConnectionProfile, Protocol, SaveProfileInput, SavedAuthType, SecretUpdate};
use crate::vault;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredProfile {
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_secret: Option<String>,
}

impl StoredProfile {
    pub fn to_public(&self) -> ConnectionProfile {
        ConnectionProfile {
            id: self.id.clone(),
            name: self.name.clone(),
            group: self.group.clone(),
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
            protocol: self.protocol,
            auth_type: self.auth_type,
            key_path: self.key_path.clone(),
            proxy_jump: self.proxy_jump.clone(),
            default_remote_path: self.default_remote_path.clone(),
            default_local_path: self.default_local_path.clone(),
            strict_host_key_checking: self.strict_host_key_checking,
            last_connected_ms: self.last_connected_ms,
            has_saved_secret: self.encrypted_secret.is_some(),
        }
    }
}

pub fn profiles_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join("profiles.json")
}

fn normalize_opt(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn sort_profiles(profiles: &mut [StoredProfile]) {
    profiles.sort_by(|a, b| {
        let ga = a.group.as_deref().unwrap_or("");
        let gb = b.group.as_deref().unwrap_or("");
        let group_order = match (ga.is_empty(), gb.is_empty()) {
            (false, true) => std::cmp::Ordering::Less,
            (true, false) => std::cmp::Ordering::Greater,
            _ => ga.to_lowercase().cmp(&gb.to_lowercase()),
        };
        group_order.then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

fn load_stored_profiles(path: &Path) -> Result<Vec<StoredProfile>, AppError> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut profiles: Vec<StoredProfile> = serde_json::from_str(&content)
        .map_err(|e| AppError::InvalidInput(format!("Failed to parse profiles.json: {e}")))?;
    sort_profiles(&mut profiles);
    Ok(profiles)
}

pub fn load_stored_profile(path: &Path, id: &str) -> Result<StoredProfile, AppError> {
    let profiles = load_stored_profiles(path)?;
    profiles
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| AppError::InvalidInput(format!("Profile '{id}' was not found")))
}

pub fn load_profiles_from(path: &Path) -> Result<Vec<ConnectionProfile>, AppError> {
    Ok(load_stored_profiles(path)?
        .iter()
        .map(StoredProfile::to_public)
        .collect())
}

pub fn write_stored_profiles_to(path: &Path, profiles: &[StoredProfile]) -> Result<(), AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    let json = serde_json::to_string_pretty(profiles)
        .map_err(|e| AppError::InvalidInput(format!("Failed to serialize profiles: {e}")))?;

    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(&tmp_path, perms)?;
    }

    fs::rename(&tmp_path, path)?;
    Ok(())
}

pub fn upsert_profile(
    path: &Path,
    input: SaveProfileInput,
    master_key: &[u8; 32],
) -> Result<ConnectionProfile, AppError> {
    let name = input.name.trim().to_string();
    let host = input.host.trim().to_string();
    let username = {
        let trimmed = input.username.trim();
        if trimmed.is_empty() && matches!(input.protocol, Protocol::Ftp | Protocol::Ftps) {
            "anonymous".to_string()
        } else {
            trimmed.to_string()
        }
    };

    if name.is_empty() {
        return Err(AppError::InvalidInput("Profile name cannot be empty".into()));
    }
    if host.is_empty() {
        return Err(AppError::InvalidInput("Host cannot be empty".into()));
    }
    if username.is_empty() {
        return Err(AppError::InvalidInput("Username cannot be empty".into()));
    }
    if input.port == 0 {
        return Err(AppError::InvalidInput(
            "Port must be between 1 and 65535".into(),
        ));
    }

    let mut profiles = load_stored_profiles(path)?;
    let profile_id = normalize_opt(input.id).unwrap_or_else(|| Uuid::new_v4().to_string());

    let existing_idx = profiles.iter().position(|p| p.id == profile_id);
    let (existing_secret, existing_auth_type, existing_last_connected) = match existing_idx {
        Some(idx) => (
            profiles[idx].encrypted_secret.clone(),
            Some(profiles[idx].auth_type),
            profiles[idx].last_connected_ms,
        ),
        None => (None, None, None),
    };

    let encrypted_secret = match input.secret_update {
        Some(SecretUpdate::Set { secret }) => {
            if secret.is_empty() {
                None
            } else {
                Some(vault::encrypt_secret(master_key, &profile_id, &secret)?)
            }
        }
        Some(SecretUpdate::Clear) => None,
        Some(SecretUpdate::Keep) | None => {
            if existing_auth_type == Some(input.auth_type) {
                existing_secret
            } else {
                None
            }
        }
    };

    let saved = StoredProfile {
        id: profile_id,
        name,
        group: normalize_opt(input.group),
        host,
        port: input.port,
        username,
        protocol: input.protocol,
        auth_type: input.auth_type,
        key_path: normalize_opt(input.key_path),
        proxy_jump: normalize_opt(input.proxy_jump),
        default_remote_path: normalize_opt(input.default_remote_path),
        default_local_path: normalize_opt(input.default_local_path),
        strict_host_key_checking: input.strict_host_key_checking,
        last_connected_ms: existing_last_connected,
        encrypted_secret,
    };

    if let Some(idx) = existing_idx {
        profiles[idx] = saved.clone();
    } else {
        profiles.push(saved.clone());
    }

    sort_profiles(&mut profiles);
    write_stored_profiles_to(path, &profiles)?;
    Ok(saved.to_public())
}

pub fn delete_profile(path: &Path, id: &str) -> Result<(), AppError> {
    let mut profiles = load_stored_profiles(path)?;
    let before = profiles.len();
    profiles.retain(|p| p.id != id);
    if profiles.len() == before {
        return Err(AppError::InvalidInput(format!(
            "Profile '{id}' was not found"
        )));
    }
    write_stored_profiles_to(path, &profiles)?;
    Ok(())
}

pub fn mark_last_connected(path: &Path, id: &str) -> Result<ConnectionProfile, AppError> {
    let mut profiles = load_stored_profiles(path)?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let updated = profiles
        .iter_mut()
        .find(|p| p.id == id)
        .map(|p| {
            p.last_connected_ms = Some(now_ms);
            p.to_public()
        })
        .ok_or_else(|| AppError::InvalidInput(format!("Profile '{id}' was not found")))?;

    write_stored_profiles_to(path, &profiles)?;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_KEY: [u8; 32] = [0x11u8; 32];

    fn temp_profiles_path() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ultra_ftp_profiles_{}", Uuid::new_v4()));
        profiles_file_path(&dir)
    }

    fn cleanup(path: &Path) {
        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir_all(parent);
        }
    }

    #[test]
    fn create_update_list_and_delete_profiles() {
        let path = temp_profiles_path();
        assert!(load_profiles_from(&path).unwrap().is_empty());

        let created_a = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "Zebra Server".into(),
                group: Some("Staging".into()),
                host: "staging.example.com".into(),
                port: 22,
                username: "deploy".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::PrivateKey,
                key_path: Some("~/.ssh/id_ed25519".into()),
                proxy_jump: None,
                default_remote_path: Some("/var/www".into()),
                default_local_path: None,
                strict_host_key_checking: true,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .unwrap();

        let created_b = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "Alpha Prod".into(),
                group: Some("Production".into()),
                host: "prod.example.com".into(),
                port: 2222,
                username: "admin".into(),
                protocol: Protocol::Scp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: Some("/tmp".into()),
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .unwrap();

        let list = load_profiles_from(&path).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, created_b.id);
        assert_eq!(list[1].id, created_a.id);

        let updated = upsert_profile(
            &path,
            SaveProfileInput {
                id: Some(created_a.id.clone()),
                name: "Renamed Staging".into(),
                group: Some("  ".into()),
                host: "staging2.example.com".into(),
                port: 2022,
                username: "ops".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::PrivateKey,
                key_path: Some("/keys/staging".into()),
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .unwrap();

        assert_eq!(updated.name, "Renamed Staging");
        assert_eq!(updated.group, None);
        assert_eq!(updated.port, 2022);

        delete_profile(&path, &created_a.id).unwrap();
        assert!(delete_profile(&path, "nonexistent").is_err());

        let remaining = load_profiles_from(&path).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, created_b.id);

        cleanup(&path);
    }

    #[test]
    fn saves_encrypted_secret_and_never_writes_plaintext() {
        let path = temp_profiles_path();
        let plaintext = "TopSecret!Password99";

        let created = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "Vault Host".into(),
                group: None,
                host: "vault.example.com".into(),
                port: 22,
                username: "alice".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: Some(SecretUpdate::Set {
                    secret: plaintext.into(),
                }),
            },
            &TEST_KEY,
        )
        .unwrap();

        assert!(created.has_saved_secret);

        let raw_json = fs::read_to_string(&path).unwrap();
        assert!(
            !raw_json.contains(plaintext),
            "plaintext secret must never be written to profiles.json"
        );
        assert!(raw_json.contains("encryptedSecret"));

        let stored = load_stored_profile(&path, &created.id).unwrap();
        let dec = vault::decrypt_secret(
            &TEST_KEY,
            &stored.id,
            stored.encrypted_secret.as_deref().unwrap(),
        )
        .unwrap();
        assert_eq!(dec.as_str(), plaintext);

        // Keep preserves encrypted secret
        let kept = upsert_profile(
            &path,
            SaveProfileInput {
                id: Some(created.id.clone()),
                name: "Vault Host Renamed".into(),
                group: None,
                host: "vault.example.com".into(),
                port: 22,
                username: "alice".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: Some(SecretUpdate::Keep),
            },
            &TEST_KEY,
        )
        .unwrap();
        assert!(kept.has_saved_secret);

        // Clear removes encrypted secret
        let cleared = upsert_profile(
            &path,
            SaveProfileInput {
                id: Some(created.id.clone()),
                name: "Vault Host Renamed".into(),
                group: None,
                host: "vault.example.com".into(),
                port: 22,
                username: "alice".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: Some(SecretUpdate::Clear),
            },
            &TEST_KEY,
        )
        .unwrap();
        assert!(!cleared.has_saved_secret);

        cleanup(&path);
    }

    #[test]
    fn mark_last_connected_updates_timestamp_and_persists() {
        let path = temp_profiles_path();
        let profile = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "Test Host".into(),
                group: None,
                host: "localhost".into(),
                port: 22,
                username: "user".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .unwrap();

        assert!(profile.last_connected_ms.is_none());

        let touched = mark_last_connected(&path, &profile.id).unwrap();
        assert!(touched.last_connected_ms.is_some());

        let updated = upsert_profile(
            &path,
            SaveProfileInput {
                id: Some(profile.id.clone()),
                name: "Test Host Updated".into(),
                group: None,
                host: "localhost".into(),
                port: 22,
                username: "user".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .unwrap();

        assert_eq!(updated.last_connected_ms, touched.last_connected_ms);
        cleanup(&path);
    }

    #[test]
    fn rejects_empty_required_fields() {
        let path = temp_profiles_path();
        let res = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "   ".into(),
                group: None,
                host: "example.com".into(),
                port: 22,
                username: "user".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        );
        assert!(res.is_err());

        let res_port = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "Valid".into(),
                group: None,
                host: "example.com".into(),
                port: 0,
                username: "user".into(),
                protocol: Protocol::Sftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        );
        assert!(res_port.is_err());

        cleanup(&path);
    }

    #[test]
    fn saves_and_loads_ssh_protocol_profile() {
        let path = temp_profiles_path();
        let saved = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "SSH Box".into(),
                group: Some("Servers".into()),
                host: "ssh.example.com".into(),
                port: 22,
                username: "admin".into(),
                protocol: Protocol::Ssh,
                auth_type: SavedAuthType::Agent,
                key_path: None,
                proxy_jump: None,
                default_remote_path: None,
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .expect("ssh profile should save");

        assert_eq!(saved.protocol, Protocol::Ssh);
        let loaded = load_profiles_from(&path).expect("profiles should load");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].protocol, Protocol::Ssh);
        assert_eq!(loaded[0].name, "SSH Box");

        cleanup(&path);
    }

    #[test]
    fn saves_and_loads_ftp_protocol_profile() {
        let path = temp_profiles_path();
        let saved = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "Public FTP".into(),
                group: Some("Legacy".into()),
                host: "ftp.example.com".into(),
                port: 21,
                username: "   ".into(),
                protocol: Protocol::Ftp,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: Some("/pub".into()),
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .expect("ftp profile should save");

        assert_eq!(saved.protocol, Protocol::Ftp);
        assert_eq!(saved.username, "anonymous");
        let loaded = load_profiles_from(&path).expect("profiles should load");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].protocol, Protocol::Ftp);
        assert_eq!(loaded[0].username, "anonymous");

        cleanup(&path);
    }

    #[test]
    fn saves_and_loads_ftps_protocol_profile() {
        let path = temp_profiles_path();
        let saved = upsert_profile(
            &path,
            SaveProfileInput {
                id: None,
                name: "Secure FTPS".into(),
                group: Some("Servers".into()),
                host: "ftps.example.com".into(),
                port: 990,
                username: "   ".into(),
                protocol: Protocol::Ftps,
                auth_type: SavedAuthType::Password,
                key_path: None,
                proxy_jump: None,
                default_remote_path: Some("/".into()),
                default_local_path: None,
                strict_host_key_checking: false,
                secret_update: None,
            },
            &TEST_KEY,
        )
        .expect("ftps profile should save");

        assert_eq!(saved.protocol, Protocol::Ftps);
        assert_eq!(saved.username, "anonymous");
        let loaded = load_profiles_from(&path).expect("profiles should load");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].protocol, Protocol::Ftps);
        assert_eq!(loaded[0].port, 990);

        cleanup(&path);
    }
}
