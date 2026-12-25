use std::sync::Arc;
use std::time::Duration;

use russh::client::{self, AuthResult, Handle};
#[cfg(any(unix, windows))]
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::agent::AgentIdentity;
use russh::keys::HashAlg;
use russh::MethodKind;
use tracing::{debug, info, warn};

use crate::error::AppError;

#[cfg(windows)]
pub const WINDOWS_OPENSSH_AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

#[cfg(any(unix, windows))]
const AGENT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const JUMP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

#[cfg(any(unix, windows))]
type DynAgentClient = AgentClient<Box<dyn AgentStream + Send + Unpin>>;

/// Parsed OpenSSH `ProxyJump` host specification (`[user@]host[:port]`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JumpHostSpec {
    pub username: Option<String>,
    pub host: String,
    pub port: u16,
}

/// Parses a single OpenSSH `ProxyJump` target (`[user@]host[:port]`, supporting `[ipv6]:port`).
pub fn parse_jump_host(spec: &str) -> Result<JumpHostSpec, AppError> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput("ProxyJump host cannot be empty".into()));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(AppError::InvalidInput(
            "ProxyJump host contains invalid whitespace or control characters".into(),
        ));
    }

    let (username, host_port) = match trimmed.rsplit_once('@') {
        Some((user, rest)) => {
            if user.is_empty() {
                return Err(AppError::InvalidInput(
                    "ProxyJump username cannot be empty before '@'".into(),
                ));
            }
            (Some(user.to_string()), rest)
        }
        None => (None, trimmed),
    };

    if host_port.is_empty() {
        return Err(AppError::InvalidInput("ProxyJump host cannot be empty".into()));
    }

    let (host, port) = if let Some(rest) = host_port.strip_prefix('[') {
        let Some((ipv6, after_bracket)) = rest.split_once(']') else {
            return Err(AppError::InvalidInput(
                "ProxyJump IPv6 host is missing closing ']'".into(),
            ));
        };
        if ipv6.is_empty() {
            return Err(AppError::InvalidInput("ProxyJump host cannot be empty".into()));
        }
        if after_bracket.is_empty() {
            (ipv6.to_string(), 22)
        } else if let Some(port_str) = after_bracket.strip_prefix(':') {
            (ipv6.to_string(), parse_nonzero_port(port_str)?)
        } else {
            return Err(AppError::InvalidInput(format!(
                "Invalid ProxyJump host syntax: '{trimmed}'"
            )));
        }
    } else if host_port.matches(':').count() == 1 {
        let (h, p) = host_port.rsplit_once(':').unwrap();
        if h.is_empty() {
            return Err(AppError::InvalidInput("ProxyJump host cannot be empty".into()));
        }
        (h.to_string(), parse_nonzero_port(p)?)
    } else {
        // Bare hostname, IPv4, or unbracketed IPv6 literal.
        (host_port.to_string(), 22)
    };

    Ok(JumpHostSpec {
        username,
        host,
        port,
    })
}

fn parse_nonzero_port(raw: &str) -> Result<u16, AppError> {
    let port: u16 = raw
        .parse()
        .map_err(|_| AppError::InvalidInput(format!("Invalid ProxyJump port: '{raw}'")))?;
    if port == 0 {
        return Err(AppError::InvalidInput(
            "ProxyJump port must be between 1 and 65535".into(),
        ));
    }
    Ok(port)
}

fn rsa_hash_candidates(preferred: Option<Option<HashAlg>>) -> Vec<Option<HashAlg>> {
    let mut candidates = Vec::with_capacity(4);
    if let Some(alg) = preferred {
        candidates.push(alg);
    }
    for alg in [Some(HashAlg::Sha512), Some(HashAlg::Sha256), None] {
        if !candidates.contains(&alg) {
            candidates.push(alg);
        }
    }
    candidates
}

#[cfg(any(unix, windows))]
async fn connect_agent_client() -> Result<DynAgentClient, AppError> {
    #[cfg(unix)]
    {
        let sock = std::env::var("SSH_AUTH_SOCK").unwrap_or_default();
        if sock.trim().is_empty() {
            return Err(AppError::AuthFailed(
                "SSH agent is not available (SSH_AUTH_SOCK is not set)".into(),
            ));
        }

        let client = tokio::time::timeout(AGENT_CONNECT_TIMEOUT, AgentClient::connect_env())
            .await
            .map_err(|_| {
                AppError::AuthFailed(format!(
                    "Timed out connecting to SSH agent at '{sock}'"
                ))
            })?
            .map_err(|e| {
                AppError::AuthFailed(format!(
                    "Failed to connect to SSH agent at '{sock}': {e}"
                ))
            })?;

        Ok(client.dynamic())
    }

    #[cfg(windows)]
    {
        let client = tokio::time::timeout(
            AGENT_CONNECT_TIMEOUT,
            AgentClient::connect_named_pipe(WINDOWS_OPENSSH_AGENT_PIPE),
        )
        .await
        .map_err(|_| {
            AppError::AuthFailed(format!(
                "Timed out connecting to Windows OpenSSH agent pipe ({WINDOWS_OPENSSH_AGENT_PIPE}). Ensure the OpenSSH Authentication Agent service is running."
            ))
        })?
        .map_err(|e| {
            AppError::AuthFailed(format!(
                "Failed to connect to Windows OpenSSH agent pipe ({WINDOWS_OPENSSH_AGENT_PIPE}): {e}. Ensure the OpenSSH Authentication Agent service is running."
            ))
        })?;

        Ok(client.dynamic())
    }
}

/// Authenticates an SSH session handle using identities from the OS SSH agent.
///
/// - On Unix (Linux/macOS), connects via `SSH_AUTH_SOCK`.
/// - On Windows, connects via the OpenSSH named pipe (`\\.\pipe\openssh-ssh-agent`).
///
/// Supports both plain public keys and OpenSSH certificates held by the agent, and
/// performs best-effort `session-bind@openssh.com` binding for destination-constrained keys.
#[cfg(not(any(unix, windows)))]
pub async fn authenticate_with_agent<H>(
    _session: &mut Handle<H>,
    _username: &str,
) -> Result<(), AppError>
where
    H: client::Handler,
{
    Err(AppError::AuthFailed(
        "SSH agent authentication is not supported on this platform".into(),
    ))
}

/// Authenticates an SSH session handle using identities from the OS SSH agent.
///
/// - On Unix (Linux/macOS), connects via `SSH_AUTH_SOCK`.
/// - On Windows, connects via the OpenSSH named pipe (`\\.\pipe\openssh-ssh-agent`).
///
/// Supports both plain public keys and OpenSSH certificates held by the agent, and
/// performs best-effort `session-bind@openssh.com` binding for destination-constrained keys.
#[cfg(any(unix, windows))]
pub async fn authenticate_with_agent<H>(
    session: &mut Handle<H>,
    username: &str,
) -> Result<(), AppError>
where
    H: client::Handler,
{
    let mut agent = connect_agent_client().await?;

    if let Some(binding) = session.agent_session_binding() {
        if let Err(err) = agent.bind_session(binding, false).await {
            debug!("SSH agent session-bind skipped/unsupported: {err}");
        }
    }

    let identities = agent
        .request_identities()
        .await
        .map_err(|e| AppError::AuthFailed(format!("Failed to list SSH agent identities: {e}")))?;

    if identities.is_empty() {
        return Err(AppError::AuthFailed(
            "SSH agent has no identities loaded (add a key with ssh-add)".into(),
        ));
    }

    let has_rsa = identities
        .iter()
        .any(|id| id.public_key().algorithm().is_rsa());
    let rsa_candidates = if has_rsa {
        let preferred = tokio::time::timeout(
            Duration::from_secs(2),
            session.best_supported_rsa_hash(),
        )
        .await
        .ok()
        .and_then(|res| res.ok())
        .flatten();
        rsa_hash_candidates(preferred)
    } else {
        vec![None]
    };

    let mut tried = 0usize;
    let mut last_error: Option<String> = None;

    for identity in &identities {
        let is_rsa = identity.public_key().algorithm().is_rsa();
        let hash_options: &[Option<HashAlg>] = if is_rsa { &rsa_candidates } else { &[None] };

        for &hash_alg in hash_options {
            tried += 1;
            let result = match identity {
                AgentIdentity::PublicKey { key, .. } => {
                    session
                        .authenticate_publickey_with(username, key.clone(), hash_alg, &mut agent)
                        .await
                }
                AgentIdentity::Certificate { certificate, .. } => {
                    session
                        .authenticate_certificate_with(
                            username,
                            certificate.clone(),
                            hash_alg,
                            &mut agent,
                        )
                        .await
                }
            };

            match result {
                Ok(AuthResult::Success) => {
                    let comment = identity.comment();
                    info!(
                        "Authenticated '{username}' via SSH agent identity{}",
                        if comment.is_empty() {
                            String::new()
                        } else {
                            format!(" '{comment}'")
                        }
                    );
                    return Ok(());
                }
                Ok(AuthResult::Failure {
                    remaining_methods,
                    partial_success,
                }) => {
                    if partial_success {
                        return Err(AppError::AuthFailed(
                            "Partial SSH agent authentication succeeded, but server requires another authentication step".into(),
                        ));
                    }
                    if !remaining_methods.is_empty()
                        && !remaining_methods.contains(&MethodKind::PublicKey)
                    {
                        let methods = remaining_methods
                            .iter()
                            .map(<&str>::from)
                            .collect::<Vec<_>>()
                            .join(", ");
                        return Err(AppError::AuthFailed(format!(
                            "Server does not accept public key authentication (server accepts: {methods})"
                        )));
                    }
                }
                Err(err) => {
                    let msg = err.to_string();
                    warn!(
                        "SSH agent auth attempt failed for '{}' ({msg})",
                        identity.comment()
                    );
                    last_error = Some(msg);
                    // Move on to the next identity when signing fails (e.g., user declined).
                    break;
                }
            }
        }
    }

    match last_error {
        Some(err) => Err(AppError::AuthFailed(format!(
            "SSH agent authentication failed after {tried} attempt(s) across {} key(s): {err}",
            identities.len()
        ))),
        None => Err(AppError::AuthFailed(format!(
            "Server rejected all {} identity/identities offered by the SSH agent",
            identities.len()
        ))),
    }
}

/// Opens an SSH session to `(target_host, target_port)` tunneled through an already
/// authenticated `jump_session` using a `direct-tcpip` channel and `russh::client::connect_stream`.
pub async fn connect_via_jump_host<JH, TH>(
    jump_session: &Handle<JH>,
    target_host: &str,
    target_port: u16,
    target_config: Arc<client::Config>,
    target_handler: TH,
) -> Result<Handle<TH>, AppError>
where
    JH: client::Handler,
    TH: client::Handler + Send + 'static,
{
    let target = target_host.trim();
    if target.is_empty() {
        return Err(AppError::InvalidInput("Target host cannot be empty".into()));
    }
    if target_port == 0 {
        return Err(AppError::InvalidInput(
            "Target port must be between 1 and 65535".into(),
        ));
    }

    let channel = tokio::time::timeout(
        JUMP_CONNECT_TIMEOUT,
        jump_session.channel_open_direct_tcpip(target, u32::from(target_port), "127.0.0.1", 0),
    )
    .await
    .map_err(|_| {
        AppError::Ssh(format!(
            "Timed out opening direct-tcpip tunnel to {target}:{target_port} through jump host"
        ))
    })?
    .map_err(|e| {
        AppError::Ssh(format!(
            "Failed to open direct-tcpip tunnel to {target}:{target_port}: {e}"
        ))
    })?;

    let stream = channel.into_stream();
    let handle = tokio::time::timeout(
        JUMP_CONNECT_TIMEOUT,
        client::connect_stream(target_config, stream, target_handler),
    )
    .await
    .map_err(|_| {
        AppError::Ssh(format!(
            "Timed out establishing SSH handshake to {target}:{target_port} via jump host"
        ))
    })?
    .map_err(|e| {
        AppError::Ssh(format!(
            "SSH handshake to {target}:{target_port} via jump host failed: {e:?}"
        ))
    })?;

    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_jump_host_variants() {
        assert_eq!(
            parse_jump_host("bastion.example.com").unwrap(),
            JumpHostSpec {
                username: None,
                host: "bastion.example.com".into(),
                port: 22,
            }
        );
        assert_eq!(
            parse_jump_host("alice@bastion.example.com").unwrap(),
            JumpHostSpec {
                username: Some("alice".into()),
                host: "bastion.example.com".into(),
                port: 22,
            }
        );
        assert_eq!(
            parse_jump_host("bastion.example.com:2222").unwrap(),
            JumpHostSpec {
                username: None,
                host: "bastion.example.com".into(),
                port: 2222,
            }
        );
        assert_eq!(
            parse_jump_host("ops@bastion.example.com:2200").unwrap(),
            JumpHostSpec {
                username: Some("ops".into()),
                host: "bastion.example.com".into(),
                port: 2200,
            }
        );
        assert_eq!(
            parse_jump_host("ops@[::1]:2222").unwrap(),
            JumpHostSpec {
                username: Some("ops".into()),
                host: "::1".into(),
                port: 2222,
            }
        );
        assert_eq!(
            parse_jump_host("[2001:db8::1]").unwrap(),
            JumpHostSpec {
                username: None,
                host: "2001:db8::1".into(),
                port: 22,
            }
        );
        assert_eq!(
            parse_jump_host("2001:db8::1").unwrap(),
            JumpHostSpec {
                username: None,
                host: "2001:db8::1".into(),
                port: 22,
            }
        );
    }

    #[test]
    fn parse_jump_host_rejects_invalid_inputs() {
        assert!(parse_jump_host("").is_err());
        assert!(parse_jump_host("   ").is_err());
        assert!(parse_jump_host("@bastion").is_err());
        assert!(parse_jump_host("alice@").is_err());
        assert!(parse_jump_host("bastion:0").is_err());
        assert!(parse_jump_host("bastion:99999").is_err());
        assert!(parse_jump_host("bastion:abc").is_err());
        assert!(parse_jump_host("[::1").is_err());
        assert!(parse_jump_host("[]").is_err());
        assert!(parse_jump_host(":2222").is_err());
        assert!(parse_jump_host("bad host").is_err());
    }

    #[test]
    fn rsa_hash_candidates_deduplicate_and_prefer_sha2() {
        assert_eq!(
            rsa_hash_candidates(None),
            vec![Some(HashAlg::Sha512), Some(HashAlg::Sha256), None]
        );
        assert_eq!(
            rsa_hash_candidates(Some(Some(HashAlg::Sha256))),
            vec![Some(HashAlg::Sha256), Some(HashAlg::Sha512), None]
        );
    }
}
