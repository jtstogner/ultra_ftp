use std::fs;
use std::path::{Path, PathBuf};

use crate::error::AppError;
use crate::models::AppSettings;
use crate::transfer_limiter;

pub fn settings_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json")
}

pub fn load_settings_from(path: &Path) -> Result<AppSettings, AppError> {
    if !path.exists() {
        return Ok(AppSettings::default());
    }
    let content = fs::read_to_string(path)?;
    if content.trim().is_empty() {
        return Ok(AppSettings::default());
    }
    let mut loaded: AppSettings = serde_json::from_str(&content)
        .map_err(|e| AppError::InvalidInput(format!("Failed to parse settings.json: {e}")))?;
    loaded.max_concurrent_transfers =
        transfer_limiter::clamp_concurrency(loaded.max_concurrent_transfers);
    Ok(loaded)
}

pub fn save_settings_to(path: &Path, settings: &AppSettings) -> Result<AppSettings, AppError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    let normalized = AppSettings {
        default_editor: settings
            .default_editor
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        max_concurrent_transfers: transfer_limiter::clamp_concurrency(
            settings.max_concurrent_transfers,
        ),
        default_conflict_policy: settings.default_conflict_policy,
        sound_enabled: settings.sound_enabled,
    };

    let json = serde_json::to_string_pretty(&normalized)
        .map_err(|e| AppError::InvalidInput(format!("Failed to serialize settings: {e}")))?;

    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json)?;
    fs::rename(&tmp_path, path)?;

    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn load_save_and_normalize_settings() {
        let dir = std::env::temp_dir().join(format!("ultra_ftp_settings_{}", Uuid::new_v4()));
        let path = settings_file_path(&dir);

        let initial = load_settings_from(&path).unwrap();
        assert_eq!(initial.default_editor, None);
        assert_eq!(
            initial.max_concurrent_transfers,
            transfer_limiter::DEFAULT_MAX_CONCURRENT_TRANSFERS
        );
        assert!(initial.sound_enabled);

        let saved = save_settings_to(
            &path,
            &AppSettings {
                default_editor: Some("  code --reuse-window  ".into()),
                max_concurrent_transfers: 8,
                default_conflict_policy: crate::transfer_control::ConflictPolicy::OverwriteNewerOrDifferent,
                sound_enabled: false,
            },
        )
        .unwrap();
        assert_eq!(saved.default_editor.as_deref(), Some("code --reuse-window"));
        assert_eq!(saved.max_concurrent_transfers, 8);
        assert_eq!(
            saved.default_conflict_policy,
            crate::transfer_control::ConflictPolicy::OverwriteNewerOrDifferent
        );
        assert!(!saved.sound_enabled);

        let loaded = load_settings_from(&path).unwrap();
        assert_eq!(loaded.default_editor.as_deref(), Some("code --reuse-window"));
        assert_eq!(loaded.max_concurrent_transfers, 8);
        assert_eq!(
            loaded.default_conflict_policy,
            crate::transfer_control::ConflictPolicy::OverwriteNewerOrDifferent
        );
        assert!(!loaded.sound_enabled);

        let clamped_low = save_settings_to(
            &path,
            &AppSettings {
                default_editor: Some("   ".into()),
                max_concurrent_transfers: 0,
                default_conflict_policy: crate::transfer_control::ConflictPolicy::Ask,
                sound_enabled: true,
            },
        )
        .unwrap();
        assert_eq!(clamped_low.default_editor, None);
        assert_eq!(
            clamped_low.max_concurrent_transfers,
            transfer_limiter::MIN_CONCURRENT_TRANSFERS
        );

        let clamped_high = save_settings_to(
            &path,
            &AppSettings {
                default_editor: None,
                max_concurrent_transfers: 99,
                default_conflict_policy: crate::transfer_control::ConflictPolicy::Skip,
                sound_enabled: true,
            },
        )
        .unwrap();
        assert_eq!(
            clamped_high.max_concurrent_transfers,
            transfer_limiter::MAX_CONCURRENT_TRANSFERS
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
