use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::error::AppError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedSshHost {
    pub alias: String,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub key_path: Option<String>,
    pub proxy_jump: Option<String>,
}

/// Returns the default OpenSSH user config path (`~/.ssh/config`).
pub fn default_ssh_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".ssh").join("config"))
}

#[derive(Debug, Default)]
struct HostBlock {
    aliases: Vec<String>,
    host_name: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    identity_file: Option<String>,
    proxy_jump: Option<String>,
    proxy_jump_set: bool,
}

impl HostBlock {
    fn flush_into(self, out: &mut Vec<ImportedSshHost>) {
        for alias in self.aliases {
            let host = self
                .host_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&alias)
                .to_string();

            out.push(ImportedSshHost {
                alias,
                host,
                port: self.port.unwrap_or(22),
                username: self.user.clone(),
                key_path: self.identity_file.clone(),
                proxy_jump: self.proxy_jump.clone(),
            });
        }
    }
}

/// Returns `true` if a `Host` pattern contains wildcards or negation.
fn is_wildcard_or_negated(pattern: &str) -> bool {
    pattern.is_empty()
        || pattern.starts_with('!')
        || pattern.contains('*')
        || pattern.contains('?')
}

/// Splits an OpenSSH config line into `(keyword, raw_value)` supporting both
/// `Keyword value` and `Keyword=value` syntax.
fn split_directive(line: &str) -> Option<(&str, &str)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }

    let split_at = trimmed
        .find(|c: char| c.is_ascii_whitespace() || c == '=')
        .unwrap_or(trimmed.len());
    let key = &trimmed[..split_at];
    if key.is_empty() {
        return None;
    }

    let rest = trimmed[split_at..].trim_start();
    let value = if let Some(after_eq) = rest.strip_prefix('=') {
        after_eq.trim()
    } else {
        rest.trim()
    };

    if value.is_empty() {
        return None;
    }

    Some((key, value))
}

/// Unquotes a single OpenSSH config value if wrapped in matching double quotes.
fn unquote(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

/// Splits a `Host` argument list respecting double-quoted patterns.
fn split_patterns(value: &str) -> Vec<String> {
    let mut patterns = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in value.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_ascii_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    patterns.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }

    if !current.is_empty() {
        patterns.push(current);
    }

    patterns
}

/// Parses OpenSSH client config text into concrete `ImportedSshHost` entries.
///
/// Extracts `Host`, `HostName`, `User`, `Port`, `IdentityFile`, and `ProxyJump`.
/// Wildcard-only `Host` blocks (e.g. `Host *`, `Host *.example.com`) and `Match`
/// blocks are skipped gracefully so their directives do not leak into concrete hosts.
/// Duplicate directives within the same block follow OpenSSH first-match-wins order.
pub fn parse_ssh_config(content: &str) -> Vec<ImportedSshHost> {
    let mut hosts = Vec::new();
    let mut current: Option<HostBlock> = None;

    for line in content.lines() {
        let Some((keyword, raw_value)) = split_directive(line) else {
            continue;
        };

        if keyword.eq_ignore_ascii_case("host") {
            if let Some(block) = current.take() {
                block.flush_into(&mut hosts);
            }
            let concrete_aliases: Vec<String> = split_patterns(raw_value)
                .into_iter()
                .filter(|p| !is_wildcard_or_negated(p))
                .collect();

            if concrete_aliases.is_empty() {
                // Wildcard-only or negated Host block: ignore directives until next Host/Match.
                current = None;
            } else {
                current = Some(HostBlock {
                    aliases: concrete_aliases,
                    ..Default::default()
                });
            }
            continue;
        }

        if keyword.eq_ignore_ascii_case("match") {
            if let Some(block) = current.take() {
                block.flush_into(&mut hosts);
            }
            // Skip Match blocks gracefully until the next Host directive.
            current = None;
            continue;
        }

        let Some(block) = current.as_mut() else {
            continue;
        };

        if keyword.eq_ignore_ascii_case("hostname") {
            if block.host_name.is_none() {
                let val = unquote(raw_value);
                if !val.is_empty() {
                    block.host_name = Some(val);
                }
            }
        } else if keyword.eq_ignore_ascii_case("user") {
            if block.user.is_none() {
                let val = unquote(raw_value);
                if !val.is_empty() {
                    block.user = Some(val);
                }
            }
        } else if keyword.eq_ignore_ascii_case("port") {
            if block.port.is_none() {
                let val = unquote(raw_value);
                if let Ok(port) = val.parse::<u16>() {
                    if port > 0 {
                        block.port = Some(port);
                    }
                }
            }
        } else if keyword.eq_ignore_ascii_case("identityfile") {
            if block.identity_file.is_none() {
                let val = unquote(raw_value);
                if !val.is_empty() {
                    block.identity_file = Some(val);
                }
            }
        } else if keyword.eq_ignore_ascii_case("proxyjump") {
            if !block.proxy_jump_set {
                let val = unquote(raw_value);
                if !val.is_empty() {
                    block.proxy_jump_set = true;
                    if !val.eq_ignore_ascii_case("none") {
                        block.proxy_jump = Some(val);
                    }
                }
            }
        }
    }

    if let Some(block) = current {
        block.flush_into(&mut hosts);
    }

    hosts
}

/// Reads and parses `~/.ssh/config`.
///
/// Returns `Ok(Vec::new())` when the home directory cannot be resolved or when
/// `~/.ssh/config` does not exist.
pub fn read_ssh_config() -> Result<Vec<ImportedSshHost>, AppError> {
    let Some(path) = default_ssh_config_path() else {
        return Ok(Vec::new());
    };

    match std::fs::read_to_string(&path) {
        Ok(content) => Ok(parse_ssh_config(&content)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(AppError::io_path(&path, err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_host_blocks() {
        let cfg = r#"
# User SSH configuration
Host prod-web
    HostName 203.0.113.10
    User deploy
    Port 2222
    IdentityFile ~/.ssh/id_ed25519_prod
    ProxyJump bastion

Host staging
    HostName staging.example.com
    User alice
"#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 2);

        assert_eq!(
            hosts[0],
            ImportedSshHost {
                alias: "prod-web".into(),
                host: "203.0.113.10".into(),
                port: 2222,
                username: Some("deploy".into()),
                key_path: Some("~/.ssh/id_ed25519_prod".into()),
                proxy_jump: Some("bastion".into()),
            }
        );

        assert_eq!(
            hosts[1],
            ImportedSshHost {
                alias: "staging".into(),
                host: "staging.example.com".into(),
                port: 22,
                username: Some("alice".into()),
                key_path: None,
                proxy_jump: None,
            }
        );
    }

    #[test]
    fn skips_wildcard_only_and_match_blocks_without_bleeding() {
        let cfg = r#"
Host *
    User globaluser
    Port 2200
    IdentityFile ~/.ssh/global_key
    ServerAliveInterval 60

Host *.internal
    User internaluser
    ProxyJump corp-bastion

Host app
    HostName app.example.com

Match host *.db.internal user admin
    Port 2222
    ProxyJump db-jump
    User dbadmin

Host fileserver
    User storage
"#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 2);

        assert_eq!(
            hosts[0],
            ImportedSshHost {
                alias: "app".into(),
                host: "app.example.com".into(),
                port: 22,
                username: None,
                key_path: None,
                proxy_jump: None,
            }
        );
        assert_eq!(
            hosts[1],
            ImportedSshHost {
                alias: "fileserver".into(),
                host: "fileserver".into(),
                port: 22,
                username: Some("storage".into()),
                key_path: None,
                proxy_jump: None,
            }
        );
    }

    #[test]
    fn supports_multiple_aliases_and_filters_wildcards_and_negations() {
        let cfg = r#"
Host web web.prod *.web.local !blocked.web
    HostName 10.0.0.5
    User www
"#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "web");
        assert_eq!(hosts[0].host, "10.0.0.5");
        assert_eq!(hosts[1].alias, "web.prod");
        assert_eq!(hosts[1].host, "10.0.0.5");
    }

    #[test]
    fn supports_equals_syntax_quotes_case_insensitivity_and_crlf() {
        let cfg = "HOST=my-box\r\n  hostname = \"box.example.com\"\r\n  USER=bob\r\n  port = 2022\r\n  identityfile \"~/.ssh/my key\"\r\n  proxyjump=user@jump:2222\r\n";
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 1);
        assert_eq!(
            hosts[0],
            ImportedSshHost {
                alias: "my-box".into(),
                host: "box.example.com".into(),
                port: 2022,
                username: Some("bob".into()),
                key_path: Some("~/.ssh/my key".into()),
                proxy_jump: Some("user@jump:2222".into()),
            }
        );
    }

    #[test]
    fn first_match_wins_and_proxy_jump_none_clears() {
        let cfg = r#"
Host first
    HostName one.example.com
    HostName two.example.com
    User alice
    User bob
    Port 2222
    Port 3333
    IdentityFile ~/.ssh/first
    IdentityFile ~/.ssh/second
    ProxyJump none
    ProxyJump ignored-jump
"#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].host, "one.example.com");
        assert_eq!(hosts[0].username.as_deref(), Some("alice"));
        assert_eq!(hosts[0].port, 2222);
        assert_eq!(hosts[0].key_path.as_deref(), Some("~/.ssh/first"));
        assert_eq!(hosts[0].proxy_jump, None);
    }

    #[test]
    fn proxy_jump_none_only_is_none() {
        let cfg = r#"
Host direct
    HostName direct.example.com
    ProxyJump none
"#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].proxy_jump, None);
    }

    #[test]
    fn invalid_port_falls_back_to_22() {
        let cfg = r#"
Host badport
    Port notanumber
Host zeroport
    Port 0
"#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].port, 22);
        assert_eq!(hosts[1].port, 22);
    }

    #[test]
    fn empty_or_comment_only_config_returns_empty() {
        assert!(parse_ssh_config("").is_empty());
        assert!(parse_ssh_config("# just a comment\n   \n# another\n").is_empty());
    }

    #[test]
    fn default_path_ends_with_dot_ssh_config() {
        if let Some(path) = default_ssh_config_path() {
            assert!(path.ends_with(".ssh/config") || path.ends_with(".ssh\\config"));
        }
    }

    #[test]
    fn serializes_camel_case_json() {
        let entry = ImportedSshHost {
            alias: "prod".into(),
            host: "prod.example.com".into(),
            port: 22,
            username: Some("ops".into()),
            key_path: Some("~/.ssh/id_ed25519".into()),
            proxy_jump: Some("bastion".into()),
        };
        let json = serde_json::to_string(&entry).unwrap();
        assert!(json.contains("\"keyPath\""));
        assert!(json.contains("\"proxyJump\""));
        assert!(!json.contains("key_path"));
        assert!(!json.contains("proxy_jump"));
    }
}
