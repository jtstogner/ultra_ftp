use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use russh::keys::{self, HashAlg, PublicKey};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HostKeyStatus {
    Unknown,
    Changed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPromptInfo {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub key_base64: String,
    pub status: HostKeyStatus,
    pub known_hosts_line: String,
    pub changed_line: Option<usize>,
}

/// Returns the default OpenSSH `known_hosts` path (`~/.ssh/known_hosts`).
pub fn known_hosts_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".ssh").join("known_hosts"))
}

/// Formats a server public key's SHA-256 fingerprint in OpenSSH format (`SHA256:...`).
pub fn format_fingerprint_sha256(pubkey: &PublicKey) -> String {
    pubkey.fingerprint(HashAlg::Sha256).to_string()
}

/// Formats the host pattern column for `known_hosts` (`host` for port 22, `[host]:port` otherwise).
pub fn format_host_entry(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if port == 22 {
        trimmed.to_string()
    } else {
        let bare = trimmed
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(trimmed);
        format!("[{bare}]:{port}")
    }
}

/// Extracts `(algorithm, base64_key)` from a `PublicKey` in canonical OpenSSH wire format.
fn encode_public_key_parts(pubkey: &PublicKey) -> Result<(String, String), AppError> {
    let openssh = pubkey
        .to_openssh()
        .map_err(|e| AppError::Ssh(format!("failed to encode server public key: {e}")))?;
    let mut parts = openssh.split_whitespace();
    let alg = parts
        .next()
        .ok_or_else(|| AppError::Ssh("encoded server public key missing algorithm".into()))?;
    let key_b64 = parts
        .next()
        .ok_or_else(|| AppError::Ssh("encoded server public key missing key data".into()))?;
    Ok((alg.to_string(), key_b64.to_string()))
}

fn validate_host_and_port(host: &str, port: u16) -> Result<String, AppError> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput("Host cannot be empty".into()));
    }
    if port == 0 {
        return Err(AppError::InvalidInput(
            "Port must be between 1 and 65535".into(),
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == ',' || c == '|' || c == '#')
    {
        return Err(AppError::InvalidInput(
            "Host contains characters not allowed in known_hosts".into(),
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_key_fields(key_base64: &str, algorithm: &str) -> Result<(String, String, PublicKey), AppError> {
    let key_b64 = key_base64.trim();
    if key_b64.is_empty() || key_b64.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(AppError::InvalidInput(
            "Host key data is empty or contains invalid whitespace".into(),
        ));
    }

    let pubkey = keys::parse_public_key_base64(key_b64)
        .map_err(|e| AppError::InvalidInput(format!("Invalid SSH host public key: {e}")))?;
    let (canonical_alg, canonical_b64) = encode_public_key_parts(&pubkey)?;

    let alg_trimmed = algorithm.trim();
    if !alg_trimmed.is_empty() {
        if alg_trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(AppError::InvalidInput(
                "Host key algorithm contains invalid characters".into(),
            ));
        }
        if alg_trimmed != canonical_alg {
            return Err(AppError::InvalidInput(format!(
                "Host key algorithm mismatch: expected '{canonical_alg}', got '{alg_trimmed}'"
            )));
        }
    }

    Ok((canonical_alg, canonical_b64, pubkey))
}

/// Maps `russh::keys::known_hosts`'s 1-based line counter (which skips lines starting
/// with `#`) back to the real 1-based physical line number in `content`.
fn map_russh_line_to_file_line(content: &str, russh_line: usize) -> Option<usize> {
    let mut non_comment_idx = 0usize;
    for (idx, line) in content.lines().enumerate() {
        if line.as_bytes().first() == Some(&b'#') {
            continue;
        }
        non_comment_idx += 1;
        if non_comment_idx == russh_line {
            return Some(idx + 1);
        }
    }
    None
}

/// Checks whether a server host key is trusted according to `~/.ssh/known_hosts`.
///
/// - Returns `Ok(None)` when the host key matches a trusted entry.
/// - Returns `Ok(Some(HostKeyPromptInfo))` when the host key is `Unknown` or `Changed`.
pub fn check_host_key(
    host: &str,
    port: u16,
    pubkey: &PublicKey,
) -> Result<Option<HostKeyPromptInfo>, AppError> {
    let Some(path) = known_hosts_path() else {
        let host_clean = validate_host_and_port(host, port)?;
        let (alg, key_b64) = encode_public_key_parts(pubkey)?;
        let fingerprint = format_fingerprint_sha256(pubkey);
        let host_entry = format_host_entry(&host_clean, port);
        let known_hosts_line = format!("{host_entry} {alg} {key_b64}");
        return Ok(Some(HostKeyPromptInfo {
            host: host_clean,
            port,
            algorithm: alg,
            fingerprint,
            key_base64: key_b64,
            status: HostKeyStatus::Unknown,
            known_hosts_line,
            changed_line: None,
        }));
    };

    check_host_key_at_path(host, port, pubkey, &path)
}

/// Checks whether a server host key is trusted against a specific `known_hosts` file path.
pub fn check_host_key_at_path(
    host: &str,
    port: u16,
    pubkey: &PublicKey,
    path: &Path,
) -> Result<Option<HostKeyPromptInfo>, AppError> {
    let host_clean = validate_host_and_port(host, port)?;
    let (alg, key_b64) = encode_public_key_parts(pubkey)?;
    let fingerprint = format_fingerprint_sha256(pubkey);
    let host_entry = format_host_entry(&host_clean, port);
    let known_hosts_line = format!("{host_entry} {alg} {key_b64}");

    let content = match fs::read_to_string(path) {
        Ok(c) => c,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Some(HostKeyPromptInfo {
                host: host_clean,
                port,
                algorithm: alg,
                fingerprint,
                key_base64: key_b64,
                status: HostKeyStatus::Unknown,
                known_hosts_line,
                changed_line: None,
            }));
        }
        Err(err) => return Err(AppError::io_path(path, err)),
    };

    let mut plain_matched_trusted = false;
    let mut has_hashed_entries = false;

    for (idx, line) in content.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('@') {
            continue;
        }

        let mut parts = trimmed.split_whitespace();
        let (Some(hosts_col), Some(line_alg), Some(line_key_b64)) =
            (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };

        if hosts_col.split(',').any(|h| h.starts_with("|1|")) {
            has_hashed_entries = true;
        }

        if !hosts_col.split(',').any(|h| h == host_entry) {
            continue;
        }

        let Ok(recorded) = keys::parse_public_key_base64(line_key_b64) else {
            continue;
        };

        // Ensure the algorithm column agrees with the recorded key when checking changes.
        if line_alg == alg && recorded.algorithm() == pubkey.algorithm() {
            if recorded == *pubkey {
                plain_matched_trusted = true;
            } else {
                return Ok(Some(HostKeyPromptInfo {
                    host: host_clean,
                    port,
                    algorithm: alg,
                    fingerprint,
                    key_base64: key_b64,
                    status: HostKeyStatus::Changed,
                    known_hosts_line,
                    changed_line: Some(line_no),
                }));
            }
        }
    }

    if plain_matched_trusted {
        return Ok(None);
    }

    // Fall back to russh's known_hosts checker for hashed (`|1|salt|hash`) entries.
    if has_hashed_entries {
        match keys::check_known_hosts_path(&host_clean, port, pubkey, path) {
            Ok(true) => return Ok(None),
            Err(keys::Error::KeyChanged { line }) => {
                let real_line = map_russh_line_to_file_line(&content, line).or(Some(line));
                return Ok(Some(HostKeyPromptInfo {
                    host: host_clean,
                    port,
                    algorithm: alg,
                    fingerprint,
                    key_base64: key_b64,
                    status: HostKeyStatus::Changed,
                    known_hosts_line,
                    changed_line: real_line,
                }));
            }
            Ok(false) | Err(_) => {}
        }
    }

    Ok(Some(HostKeyPromptInfo {
        host: host_clean,
        port,
        algorithm: alg,
        fingerprint,
        key_base64: key_b64,
        status: HostKeyStatus::Unknown,
        known_hosts_line,
        changed_line: None,
    }))
}

/// Ensures the parent directory exists with mode `0700` on Unix.
fn ensure_ssh_dir(dir: &Path) -> Result<(), AppError> {
    if dir.as_os_str().is_empty() || dir.exists() {
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|e| AppError::io_path(dir, e))?;
    }

    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir).map_err(|e| AppError::io_path(dir, e))?;
    }

    Ok(())
}

/// Writes `content` to `tmp_path` with mode `0600` on Unix and flushes to disk.
fn write_secure_temp_file(tmp_path: &Path, content: &str) -> Result<(), AppError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(tmp_path).map_err(|e| AppError::io_path(tmp_path, e))?;
    if let Err(err) = file
        .write_all(content.as_bytes())
        .and_then(|_| file.sync_all())
    {
        let _ = fs::remove_file(tmp_path);
        return Err(AppError::io_path(tmp_path, err));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(tmp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(tmp_path);
            return Err(AppError::io_path(tmp_path, err));
        }
    }

    Ok(())
}

/// Removes any conflicting hashed (`|1|...`) entries for `(host, port, pubkey algorithm)`
/// from `lines` by checking the staged content in `probe_path`.
fn strip_conflicting_hashed_entries(
    lines: &mut Vec<String>,
    host: &str,
    port: u16,
    pubkey: &PublicKey,
    probe_dir: &Path,
) -> Result<(), AppError> {
    const MAX_REMOVALS: usize = 32;
    for _ in 0..MAX_REMOVALS {
        let has_hashed = lines.iter().any(|l| {
            let t = l.trim_start();
            !t.starts_with('#') && t.starts_with("|1|")
        });
        if !has_hashed {
            break;
        }

        let snapshot = format!("{}\n", lines.join("\n"));
        let probe_path = probe_dir.join(format!(".known_hosts.probe.{}", Uuid::new_v4()));
        write_secure_temp_file(&probe_path, &snapshot)?;
        let check_res = keys::check_known_hosts_path(host, port, pubkey, &probe_path);
        let _ = fs::remove_file(&probe_path);

        match check_res {
            Err(keys::Error::KeyChanged { line }) => {
                if let Some(real_line) = map_russh_line_to_file_line(&snapshot, line) {
                    let idx = real_line - 1;
                    if let Some(entry) = lines.get(idx) {
                        if entry.trim_start().starts_with("|1|") {
                            lines.remove(idx);
                            continue;
                        }
                    }
                }
                break;
            }
            _ => break,
        }
    }
    Ok(())
}

/// Saves or updates a trusted SSH host key in `~/.ssh/known_hosts`.
pub fn trust_and_save_host_key(
    host: &str,
    port: u16,
    key_base64: &str,
    algorithm: &str,
) -> Result<(), AppError> {
    let path = known_hosts_path().ok_or_else(|| {
        AppError::InvalidInput("Could not determine home directory for known_hosts".into())
    })?;
    trust_and_save_host_key_at_path(host, port, key_base64, algorithm, &path)
}

/// Saves or updates a trusted SSH host key at a specific `known_hosts` path.
///
/// - Uses `[host]:port` for non-22 ports.
/// - Replaces changed entries for the same `(host, port, algorithm)` in place.
/// - Removes only the matching host token when a changed entry lists multiple
///   comma-separated hosts, preserving unrelated hosts on that line.
/// - Creates parent `.ssh` directory with `0700` and writes file with `0600` on Unix.
/// - Replaces the target file atomically via a same-directory temp file.
pub fn trust_and_save_host_key_at_path(
    host: &str,
    port: u16,
    key_base64: &str,
    algorithm: &str,
    path: &Path,
) -> Result<(), AppError> {
    let host_clean = validate_host_and_port(host, port)?;
    let (canonical_alg, canonical_b64, pubkey) = validate_key_fields(key_base64, algorithm)?;
    let host_entry = format_host_entry(&host_clean, port);
    let new_line = format!("{host_entry} {canonical_alg} {canonical_b64}");

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    ensure_ssh_dir(parent)?;

    let existing = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(AppError::io_path(path, err)),
    };

    let mut updated_lines: Vec<String> = Vec::new();
    let mut replaced_in_place = false;

    for raw_line in existing.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('@') {
            updated_lines.push(raw_line.to_string());
            continue;
        }

        let mut parts = trimmed.split_whitespace();
        let (Some(hosts_col), Some(line_alg), Some(_line_key)) =
            (parts.next(), parts.next(), parts.next())
        else {
            updated_lines.push(raw_line.to_string());
            continue;
        };

        let host_tokens: Vec<&str> = hosts_col.split(',').collect();
        let matches_host = host_tokens.iter().any(|h| *h == host_entry);

        if matches_host && line_alg == canonical_alg {
            if host_tokens.len() == 1 {
                if !replaced_in_place {
                    updated_lines.push(new_line.clone());
                    replaced_in_place = true;
                }
                // Drop any additional duplicate lines for the same (host_entry, alg).
                continue;
            } else {
                // Preserve unrelated hosts on a comma-separated line.
                let remaining_hosts: Vec<&str> = host_tokens
                    .into_iter()
                    .filter(|h| *h != host_entry)
                    .collect();
                let rest = trimmed
                    .strip_prefix(hosts_col)
                    .unwrap_or("")
                    .trim_start();
                updated_lines.push(format!("{} {rest}", remaining_hosts.join(",")));
                continue;
            }
        }

        updated_lines.push(raw_line.to_string());
    }

    strip_conflicting_hashed_entries(&mut updated_lines, &host_clean, port, &pubkey, parent)?;

    if !replaced_in_place {
        updated_lines.push(new_line);
    }

    let mut final_content = updated_lines.join("\n");
    final_content.push('\n');

    let tmp_path = parent.join(format!(".known_hosts.tmp.{}", Uuid::new_v4()));
    write_secure_temp_file(&tmp_path, &final_content)?;

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::io_path(path, err));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_KEY_1_B64: &str =
        "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const TEST_KEY_2_B64: &str =
        "AAAAC3NzaC1lZDI1NTE5AAAAIA6rWI3G2sz07DnfFlrouTcysQlj2P+jpNSOEWD9OJ3X";
    const TEST_KEY_3_B64: &str =
        "AAAAC3NzaC1lZDI1NTE5AAAAILIG2T/B0l0gaqj3puu510tu9N1OkQ4znY3LYuEm5zCF";

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ultra-ftp-hk-{name}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn key1() -> PublicKey {
        keys::parse_public_key_base64(TEST_KEY_1_B64).unwrap()
    }

    fn key2() -> PublicKey {
        keys::parse_public_key_base64(TEST_KEY_2_B64).unwrap()
    }

    fn key3() -> PublicKey {
        keys::parse_public_key_base64(TEST_KEY_3_B64).unwrap()
    }

    #[test]
    fn format_host_entry_handles_default_and_custom_ports() {
        assert_eq!(format_host_entry("example.com", 22), "example.com");
        assert_eq!(format_host_entry("example.com", 2222), "[example.com]:2222");
        assert_eq!(format_host_entry("[::1]", 2222), "[::1]:2222");
        assert_eq!(format_host_entry("::1", 2222), "[::1]:2222");
    }

    #[test]
    fn format_fingerprint_sha256_uses_openssh_prefix() {
        let fp = format_fingerprint_sha256(&key1());
        assert!(fp.starts_with("SHA256:"), "unexpected fingerprint: {fp}");
        assert!(fp.len() > 16);
    }

    #[test]
    fn unknown_when_file_missing_then_trusted_after_save() {
        let dir = temp_dir("missing");
        let ssh_dir = dir.join(".ssh");
        let kh_path = ssh_dir.join("known_hosts");

        let info = check_host_key_at_path("example.com", 22, &key1(), &kh_path)
            .unwrap()
            .expect("expected Unknown prompt");
        assert_eq!(info.status, HostKeyStatus::Unknown);
        assert_eq!(info.changed_line, None);
        assert_eq!(info.algorithm, "ssh-ed25519");
        assert_eq!(info.key_base64, TEST_KEY_1_B64);
        assert!(info.fingerprint.starts_with("SHA256:"));
        assert_eq!(
            info.known_hosts_line,
            format!("example.com ssh-ed25519 {TEST_KEY_1_B64}")
        );

        trust_and_save_host_key_at_path(
            "example.com",
            22,
            &info.key_base64,
            &info.algorithm,
            &kh_path,
        )
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&ssh_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::metadata(&kh_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        assert!(
            check_host_key_at_path("example.com", 22, &key1(), &kh_path)
                .unwrap()
                .is_none()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn handles_non_22_port_and_replaces_changed_key_in_place() {
        let dir = temp_dir("changed");
        let kh_path = dir.join("known_hosts");
        let initial = format!(
            "# comment line\nother.example ssh-ed25519 {TEST_KEY_2_B64}\n[app.example]:2222 ssh-ed25519 {TEST_KEY_1_B64}\n"
        );
        fs::write(&kh_path, initial).unwrap();

        let prompt = check_host_key_at_path("app.example", 2222, &key3(), &kh_path)
            .unwrap()
            .expect("expected Changed prompt");
        assert_eq!(prompt.status, HostKeyStatus::Changed);
        assert_eq!(prompt.changed_line, Some(3));
        assert!(prompt.known_hosts_line.starts_with("[app.example]:2222 "));

        trust_and_save_host_key_at_path(
            "app.example",
            2222,
            TEST_KEY_3_B64,
            "ssh-ed25519",
            &kh_path,
        )
        .unwrap();

        // Now key3 is trusted and unrelated entry is intact.
        assert!(check_host_key_at_path("app.example", 2222, &key3(), &kh_path)
            .unwrap()
            .is_none());
        assert!(check_host_key_at_path("other.example", 22, &key2(), &kh_path)
            .unwrap()
            .is_none());

        let content = fs::read_to_string(&kh_path).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0], "# comment line");
        assert!(lines[2].starts_with("[app.example]:2222 ssh-ed25519 "));
        assert!(lines[2].contains(TEST_KEY_3_B64));
        assert!(!content.contains(TEST_KEY_1_B64));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preserves_other_hosts_in_comma_separated_entry_when_replacing() {
        let dir = temp_dir("comma");
        let kh_path = dir.join("known_hosts");
        let initial = format!("web.example,203.0.113.10 ssh-ed25519 {TEST_KEY_1_B64}\n");
        fs::write(&kh_path, initial).unwrap();

        trust_and_save_host_key_at_path("web.example", 22, TEST_KEY_2_B64, "ssh-ed25519", &kh_path)
            .unwrap();

        assert!(check_host_key_at_path("web.example", 22, &key2(), &kh_path)
            .unwrap()
            .is_none());
        assert!(check_host_key_at_path("203.0.113.10", 22, &key1(), &kh_path)
            .unwrap()
            .is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn supports_hashed_known_hosts_entries_and_replaces_when_changed() {
        let dir = temp_dir("hashed");
        let kh_path = dir.join("known_hosts");
        // From russh test vector: hashed entry matches "example.com" port 22.
        let hashed_line = format!(
            "# header comment\n|1|O33ESRMWPVkMYIwJ1Uw+n877jTo=|nuuC5vEqXlEZ/8BXQR7m619W6Ak= ssh-ed25519 {TEST_KEY_3_B64}\n"
        );
        fs::write(&kh_path, hashed_line).unwrap();

        // Matching hashed key is trusted.
        assert!(check_host_key_at_path("example.com", 22, &key3(), &kh_path)
            .unwrap()
            .is_none());

        // Mismatched hashed key reports Changed with real physical line number (2, not 1).
        let changed = check_host_key_at_path("example.com", 22, &key1(), &kh_path)
            .unwrap()
            .expect("expected Changed prompt for hashed entry");
        assert_eq!(changed.status, HostKeyStatus::Changed);
        assert_eq!(changed.changed_line, Some(2));

        // Saving removes the conflicting hashed entry and adds the plain trusted entry.
        trust_and_save_host_key_at_path("example.com", 22, TEST_KEY_1_B64, "ssh-ed25519", &kh_path)
            .unwrap();
        assert!(check_host_key_at_path("example.com", 22, &key1(), &kh_path)
            .unwrap()
            .is_none());
        let saved = fs::read_to_string(&kh_path).unwrap();
        assert!(!saved.contains(TEST_KEY_3_B64));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_injection_attempts_and_invalid_keys() {
        let dir = temp_dir("reject");
        let kh_path = dir.join("known_hosts");

        assert!(trust_and_save_host_key_at_path(
            "bad\nhost",
            22,
            TEST_KEY_1_B64,
            "ssh-ed25519",
            &kh_path
        )
        .is_err());
        assert!(trust_and_save_host_key_at_path(
            "host,other",
            22,
            TEST_KEY_1_B64,
            "ssh-ed25519",
            &kh_path
        )
        .is_err());
        assert!(trust_and_save_host_key_at_path(
            "example.com",
            0,
            TEST_KEY_1_B64,
            "ssh-ed25519",
            &kh_path
        )
        .is_err());
        assert!(trust_and_save_host_key_at_path(
            "example.com",
            22,
            "not-a-valid-key",
            "ssh-ed25519",
            &kh_path
        )
        .is_err());
        assert!(trust_and_save_host_key_at_path(
            "example.com",
            22,
            TEST_KEY_1_B64,
            "ssh-rsa",
            &kh_path
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
