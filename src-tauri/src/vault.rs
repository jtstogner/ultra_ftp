use std::fs;
use std::path::Path;

use aes_gcm::{
    aead::{Aead, Generate, Key, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use tracing::warn;
use zeroize::Zeroizing;

use crate::error::AppError;

const KEYRING_SERVICE: &str = "com.nrs.ultra-ftp";
const KEYRING_USER: &str = "vault-master-key";
const FORMAT_PREFIX: &str = "v1:";
const NONCE_LEN: usize = 12;

fn make_aad(profile_id: &str) -> String {
    format!("ultra-ftp:profile:{profile_id}")
}

fn decode_key_b64(encoded: &str) -> Result<Zeroizing<[u8; 32]>, AppError> {
    let bytes = STANDARD
        .decode(encoded.trim())
        .map_err(|e| AppError::InvalidInput(format!("Invalid vault master key encoding: {e}")))?;
    if bytes.len() != 32 {
        return Err(AppError::InvalidInput(
            "Invalid vault master key length".into(),
        ));
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(Zeroizing::new(arr))
}

pub fn load_or_create_keyfile(path: &Path) -> Result<Zeroizing<[u8; 32]>, AppError> {
    if path.exists() {
        let content = fs::read_to_string(path)?;
        return decode_key_b64(&content);
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    let key = Key::<Aes256Gcm>::generate();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(key.as_slice());
    let encoded = Zeroizing::new(STANDARD.encode(arr));

    let tmp_path = path.with_extension("key.tmp");
    fs::write(&tmp_path, encoded.as_bytes())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
    }

    fs::rename(&tmp_path, path)?;
    Ok(Zeroizing::new(arr))
}

pub fn load_or_create_master_key(config_dir: &Path) -> Result<Zeroizing<[u8; 32]>, AppError> {
    let fallback_path = config_dir.join(".vault.key");

    match keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER) {
        Ok(entry) => match entry.get_password() {
            Ok(b64) => decode_key_b64(&b64),
            Err(keyring::Error::NoEntry) => {
                // If a fallback keyfile already exists, keep using it so existing secrets remain decryptable.
                let key = if fallback_path.exists() {
                    load_or_create_keyfile(&fallback_path)?
                } else {
                    let generated = Key::<Aes256Gcm>::generate();
                    let mut arr = [0u8; 32];
                    arr.copy_from_slice(generated.as_slice());
                    Zeroizing::new(arr)
                };

                let encoded = Zeroizing::new(STANDARD.encode(*key));
                if let Err(err) = entry.set_password(&encoded) {
                    warn!("OS keyring unavailable for writing vault key ({err}); using local 0600 keyfile");
                    if !fallback_path.exists() {
                        if let Some(parent) = fallback_path.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        let tmp_path = fallback_path.with_extension("key.tmp");
                        fs::write(&tmp_path, encoded.as_bytes())?;
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
                        }
                        fs::rename(&tmp_path, &fallback_path)?;
                    }
                }
                Ok(key)
            }
            Err(err) => {
                warn!("OS keyring read failed ({err}); falling back to local 0600 keyfile");
                load_or_create_keyfile(&fallback_path)
            }
        },
        Err(err) => {
            warn!("OS keyring unavailable ({err}); falling back to local 0600 keyfile");
            load_or_create_keyfile(&fallback_path)
        }
    }
}

pub fn encrypt_secret(
    master_key: &[u8; 32],
    profile_id: &str,
    plaintext: &str,
) -> Result<String, AppError> {
    let key = Key::<Aes256Gcm>::from(*master_key);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::generate();
    let aad = make_aad(profile_id);

    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext.as_bytes(),
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| AppError::InvalidInput("Failed to encrypt saved secret".into()))?;

    let mut combined = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    combined.extend_from_slice(nonce.as_slice());
    combined.extend_from_slice(&ciphertext);

    Ok(format!("{FORMAT_PREFIX}{}", STANDARD.encode(combined)))
}

pub fn decrypt_secret(
    master_key: &[u8; 32],
    profile_id: &str,
    encoded: &str,
) -> Result<Zeroizing<String>, AppError> {
    let payload_b64 = encoded
        .strip_prefix(FORMAT_PREFIX)
        .ok_or_else(|| AppError::InvalidInput("Unsupported encrypted secret format".into()))?;

    let combined = STANDARD
        .decode(payload_b64)
        .map_err(|e| AppError::InvalidInput(format!("Corrupt encrypted secret: {e}")))?;

    if combined.len() <= NONCE_LEN {
        return Err(AppError::InvalidInput("Encrypted secret is truncated".into()));
    }

    let (nonce_bytes, ciphertext) = combined.split_at(NONCE_LEN);
    let nonce_arr: [u8; NONCE_LEN] = nonce_bytes
        .try_into()
        .map_err(|_| AppError::InvalidInput("Invalid encrypted secret nonce".into()))?;

    let key = Key::<Aes256Gcm>::from(*master_key);
    let cipher = Aes256Gcm::new(&key);
    let aad = make_aad(profile_id);

    let plaintext_bytes = cipher
        .decrypt(
            &Nonce::from(nonce_arr),
            Payload {
                msg: ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| {
            AppError::InvalidInput(
                "Failed to decrypt saved secret (vault key mismatch or tampered data)".into(),
            )
        })?;

    let plaintext = String::from_utf8(plaintext_bytes)
        .map_err(|_| AppError::InvalidInput("Decrypted secret is not valid UTF-8".into()))?;

    Ok(Zeroizing::new(plaintext))
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn encrypt_and_decrypt_round_trip() {
        let key = [0x42u8; 32];
        let id = "profile-123";
        let secret = "super-secret-passphrase!@#";

        let enc1 = encrypt_secret(&key, id, secret).unwrap();
        let enc2 = encrypt_secret(&key, id, secret).unwrap();
        assert!(enc1.starts_with(FORMAT_PREFIX));
        assert_ne!(enc1, enc2, "each encryption must use a fresh random nonce");
        assert!(!enc1.contains(secret));

        let dec = decrypt_secret(&key, id, &enc1).unwrap();
        assert_eq!(dec.as_str(), secret);

        // Wrong profile ID (AAD mismatch) must fail
        assert!(decrypt_secret(&key, "other-profile", &enc1).is_err());

        // Wrong master key must fail
        let wrong_key = [0x99u8; 32];
        assert!(decrypt_secret(&wrong_key, id, &enc1).is_err());

        // Tampered ciphertext must fail
        let mut raw = STANDARD
            .decode(enc1.strip_prefix(FORMAT_PREFIX).unwrap())
            .unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0x01;
        let tampered = format!("{FORMAT_PREFIX}{}", STANDARD.encode(raw));
        assert!(decrypt_secret(&key, id, &tampered).is_err());
    }

    #[test]
    fn keyfile_creates_and_reloads_same_key() {
        let dir = std::env::temp_dir().join(format!("ultra_ftp_vault_{}", Uuid::new_v4()));
        let key_path = dir.join(".vault.key");

        let k1 = load_or_create_keyfile(&key_path).unwrap();
        let k2 = load_or_create_keyfile(&key_path).unwrap();
        assert_eq!(*k1, *k2);

        let _ = fs::remove_dir_all(&dir);
    }
}
