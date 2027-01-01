use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustls::crypto::CryptoProvider;
use rustls::ClientConfig;
use rustls_pki_types::ServerName;
use rustls_platform_verifier::BuilderVerifierExt;
use tokio::fs::{self, File, OpenOptions};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, Semaphore};
use tokio::task::JoinSet;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;
use uuid::Uuid;
use zeroize::Zeroize;

use crate::error::AppError;
use crate::models::{AuthMethod, ConnectionConfig, DeletePhase, DeleteTarget, FileEntry, Protocol};
use crate::ssh::tools::{self, FilePreview};
use crate::transfer_limiter::ConcurrencyLimiter;

const MAX_POOLED_FTP_CONNS: usize = 6;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const REPLY_TIMEOUT: Duration = Duration::from_secs(30);
const TRANSFER_CHUNK_SIZE: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FtpTlsMode {
    None,
    Explicit,
    Implicit,
}

pub fn resolve_tls_mode(protocol: Protocol, port: u16) -> FtpTlsMode {
    if protocol == Protocol::Ftps {
        if port == 990 {
            FtpTlsMode::Implicit
        } else {
            FtpTlsMode::Explicit
        }
    } else {
        FtpTlsMode::None
    }
}

pub fn build_ftps_client_config() -> Result<Arc<ClientConfig>, AppError> {
    let provider = CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| Arc::new(rustls::crypto::ring::default_provider()));
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| AppError::Ftp(format!("Failed to configure TLS protocol versions: {e}")))?
        .with_platform_verifier()
        .map_err(|e| AppError::Ftp(format!("Failed to initialize OS TLS verifier: {e}")))?
        .with_no_client_auth();
    Ok(Arc::new(config))
}

pub fn parse_tls_server_name(host: &str) -> Result<ServerName<'static>, AppError> {
    ServerName::try_from(host.trim().to_string())
        .map_err(|e| AppError::InvalidInput(format!("Invalid FTPS server name '{host}': {e}")))
}

enum FtpStream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for FtpStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_read(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for FtpStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_write(cx, buf),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_flush(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Plain(s) => Pin::new(s).poll_shutdown(cx),
            Self::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

struct FtpCredentials {
    host: String,
    port: u16,
    username: String,
    password: String,
    tls_mode: FtpTlsMode,
    tls_config: Option<Arc<ClientConfig>>,
    server_name: Option<ServerName<'static>>,
}

impl Drop for FtpCredentials {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

#[derive(Debug)]
struct FtpReply {
    code: u16,
    message: String,
}

struct FtpClient {
    reader: BufReader<FtpStream>,
    peer_ip: IpAddr,
    tls_config: Option<Arc<ClientConfig>>,
    server_name: Option<ServerName<'static>>,
}

impl FtpClient {
    async fn connect(creds: &FtpCredentials) -> Result<(Self, String), AppError> {
        let addr = format!("{}:{}", creds.host, creds.port);
        let tcp_stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(&addr))
            .await
            .map_err(|_| AppError::Ftp(format!("Timed out connecting to {addr}")))?
            .map_err(|e| AppError::Ftp(format!("Failed to connect to {addr}: {e}")))?;
        let peer_ip = tcp_stream
            .peer_addr()
            .map(|a| a.ip())
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));

        let mut client = if creds.tls_mode == FtpTlsMode::Implicit {
            let tls_cfg = creds
                .tls_config
                .as_ref()
                .ok_or_else(|| AppError::Ftp("TLS configuration missing for FTPS".into()))?;
            let server_name = creds
                .server_name
                .clone()
                .ok_or_else(|| AppError::Ftp("TLS server name missing for FTPS".into()))?;
            let connector = TlsConnector::from(Arc::clone(tls_cfg));
            let tls_stream = tokio::time::timeout(
                CONNECT_TIMEOUT,
                connector.connect(server_name, tcp_stream),
            )
            .await
            .map_err(|_| AppError::Ftp(format!("Timed out during FTPS TLS handshake with {addr}")))?
            .map_err(|e| AppError::Ftp(format!("FTPS TLS handshake failed with {addr}: {e}")))?;

            let mut c = Self {
                reader: BufReader::new(FtpStream::Tls(Box::new(tls_stream))),
                peer_ip,
                tls_config: creds.tls_config.clone(),
                server_name: creds.server_name.clone(),
            };
            let greeting = c.read_reply().await?;
            if greeting.code != 220 {
                return Err(AppError::Ftp(format!(
                    "Unexpected server greeting ({}): {}",
                    greeting.code, greeting.message
                )));
            }
            c
        } else {
            let mut c = Self {
                reader: BufReader::new(FtpStream::Plain(tcp_stream)),
                peer_ip,
                tls_config: creds.tls_config.clone(),
                server_name: creds.server_name.clone(),
            };
            let greeting = c.read_reply().await?;
            if greeting.code != 220 {
                return Err(AppError::Ftp(format!(
                    "Unexpected server greeting ({}): {}",
                    greeting.code, greeting.message
                )));
            }

            if creds.tls_mode == FtpTlsMode::Explicit {
                let mut auth_reply = c.send_cmd("AUTH TLS").await?;
                if matches!(auth_reply.code, 500 | 502 | 504) {
                    auth_reply = c.send_cmd("AUTH SSL").await?;
                }
                if auth_reply.code != 234 {
                    return Err(AppError::Ftp(format!(
                        "Server refused explicit FTPS (AUTH {}: {})",
                        auth_reply.code, auth_reply.message
                    )));
                }

                let inner_stream = c.reader.into_inner();
                let plain_tcp = match inner_stream {
                    FtpStream::Plain(s) => s,
                    FtpStream::Tls(_) => {
                        return Err(AppError::Ftp("Control stream is already encrypted".into()));
                    }
                };
                let tls_cfg = creds
                    .tls_config
                    .as_ref()
                    .ok_or_else(|| AppError::Ftp("TLS configuration missing for FTPS".into()))?;
                let server_name = creds
                    .server_name
                    .clone()
                    .ok_or_else(|| AppError::Ftp("TLS server name missing for FTPS".into()))?;
                let connector = TlsConnector::from(Arc::clone(tls_cfg));
                let tls_stream = tokio::time::timeout(
                    CONNECT_TIMEOUT,
                    connector.connect(server_name, plain_tcp),
                )
                .await
                .map_err(|_| {
                    AppError::Ftp(format!("Timed out during FTPS TLS handshake with {addr}"))
                })?
                .map_err(|e| AppError::Ftp(format!("FTPS TLS handshake failed with {addr}: {e}")))?;

                c = Self {
                    reader: BufReader::new(FtpStream::Tls(Box::new(tls_stream))),
                    peer_ip,
                    tls_config: creds.tls_config.clone(),
                    server_name: creds.server_name.clone(),
                };
            }
            c
        };

        // Authenticate with USER / PASS.
        let user_reply = client.send_cmd(&format!("USER {}", creds.username)).await?;
        match user_reply.code {
            230 | 202 => {}
            331 => {
                let pass_reply = client.send_cmd(&format!("PASS {}", creds.password)).await?;
                if !matches!(pass_reply.code, 230 | 202) {
                    if pass_reply.code == 530 {
                        return Err(AppError::AuthFailed(pass_reply.message));
                    }
                    return Err(AppError::Ftp(format!(
                        "PASS failed ({}): {}",
                        pass_reply.code, pass_reply.message
                    )));
                }
            }
            530 => return Err(AppError::AuthFailed(user_reply.message)),
            code => {
                return Err(AppError::Ftp(format!(
                    "USER failed ({code}): {}",
                    user_reply.message
                )));
            }
        }

        // Enforce encrypted data channels for FTPS (RFC 4217).
        if creds.tls_mode != FtpTlsMode::None {
            let pbsz = client.send_cmd("PBSZ 0").await?;
            if pbsz.code != 200 {
                return Err(AppError::Ftp(format!(
                    "PBSZ 0 failed ({}): {}",
                    pbsz.code, pbsz.message
                )));
            }
            let prot = client.send_cmd("PROT P").await?;
            if prot.code != 200 {
                return Err(AppError::Ftp(format!(
                    "PROT P failed ({}): {}",
                    prot.code, prot.message
                )));
            }
        }

        // Best-effort UTF-8 and binary mode.
        let _ = client.send_cmd("OPTS UTF8 ON").await;
        let _ = client.send_cmd("TYPE I").await;

        let cwd = match client.send_cmd("PWD").await {
            Ok(reply) if reply.code == 257 => {
                parse_pwd_path(&reply.message).unwrap_or_else(|| "/".to_string())
            }
            _ => "/".to_string(),
        };

        Ok((client, cwd))
    }

    async fn send_raw(&mut self, cmd: &str) -> Result<(), AppError> {
        let mut line = String::with_capacity(cmd.len() + 2);
        line.push_str(cmd);
        line.push_str("\r\n");
        tokio::time::timeout(REPLY_TIMEOUT, self.reader.get_mut().write_all(line.as_bytes()))
            .await
            .map_err(|_| AppError::Ftp("Timed out sending FTP command".into()))?
            .map_err(|e| AppError::Ftp(format!("Failed to send FTP command: {e}")))?;
        Ok(())
    }

    async fn read_reply(&mut self) -> Result<FtpReply, AppError> {
        let mut line_buf = Vec::<u8>::new();
        let mut expected_code: Option<u16> = None;
        let mut messages = Vec::<String>::new();

        loop {
            line_buf.clear();
            let n = tokio::time::timeout(REPLY_TIMEOUT, self.reader.read_until(b'\n', &mut line_buf))
                .await
                .map_err(|_| AppError::Ftp("Timed out waiting for FTP server reply".into()))?
                .map_err(|e| AppError::Ftp(format!("Failed to read FTP reply: {e}")))?;
            if n == 0 {
                return Err(AppError::Ftp("FTP server closed the connection".into()));
            }

            let line = String::from_utf8_lossy(&line_buf);
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);

            if trimmed.len() >= 3 && trimmed.as_bytes()[..3].iter().all(|b| b.is_ascii_digit()) {
                let code: u16 = trimmed[..3].parse().unwrap_or(0);
                let sep = trimmed.as_bytes().get(3).copied();
                let text = if trimmed.len() > 4 {
                    trimmed[4..].trim().to_string()
                } else {
                    String::new()
                };

                match expected_code {
                    None => {
                        messages.push(text);
                        if sep == Some(b'-') {
                            expected_code = Some(code);
                        } else {
                            return Ok(FtpReply {
                                code,
                                message: messages.join("\n"),
                            });
                        }
                    }
                    Some(exp) => {
                        messages.push(text);
                        if code == exp && sep != Some(b'-') {
                            return Ok(FtpReply {
                                code: exp,
                                message: messages.join("\n"),
                            });
                        }
                    }
                }
            } else {
                messages.push(trimmed.to_string());
            }
        }
    }

    async fn send_cmd(&mut self, cmd: &str) -> Result<FtpReply, AppError> {
        self.send_raw(cmd).await?;
        self.read_reply().await
    }

    async fn open_data_stream(&mut self) -> Result<FtpStream, AppError> {
        // Prefer EPSV (IPv6 & NAT-friendly), fall back to PASV.
        let tcp_stream = if let Ok(reply) = self.send_cmd("EPSV").await {
            if reply.code == 229 {
                if let Some(port) = parse_epsv_port(&reply.message) {
                    let addr = SocketAddr::new(self.peer_ip, port);
                    Some(
                        tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
                            .await
                            .map_err(|_| {
                                AppError::Ftp(format!(
                                    "Timed out opening EPSV data connection to {addr}"
                                ))
                            })?
                            .map_err(|e| {
                                AppError::Ftp(format!(
                                    "Failed to open EPSV data connection to {addr}: {e}"
                                ))
                            })?,
                    )
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        let tcp_stream = match tcp_stream {
            Some(s) => s,
            None => {
                let pasv = self.send_cmd("PASV").await?;
                if pasv.code != 227 {
                    return Err(AppError::Ftp(format!(
                        "PASV failed ({}): {}",
                        pasv.code, pasv.message
                    )));
                }
                let addr = parse_pasv_addr(&pasv.message, self.peer_ip).ok_or_else(|| {
                    AppError::Ftp(format!("Invalid PASV response: {}", pasv.message))
                })?;

                tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
                    .await
                    .map_err(|_| {
                        AppError::Ftp(format!(
                            "Timed out opening PASV data connection to {addr}"
                        ))
                    })?
                    .map_err(|e| {
                        AppError::Ftp(format!(
                            "Failed to open PASV data connection to {addr}: {e}"
                        ))
                    })?
            }
        };

        if let (Some(tls_cfg), Some(server_name)) = (&self.tls_config, &self.server_name) {
            let connector = TlsConnector::from(Arc::clone(tls_cfg));
            let tls_stream = tokio::time::timeout(
                CONNECT_TIMEOUT,
                connector.connect(server_name.clone(), tcp_stream),
            )
            .await
            .map_err(|_| AppError::Ftp("Timed out during FTPS data TLS handshake".into()))?
            .map_err(|e| AppError::Ftp(format!("FTPS data TLS handshake failed: {e}")))?;
            Ok(FtpStream::Tls(Box::new(tls_stream)))
        } else {
            Ok(FtpStream::Plain(tcp_stream))
        }
    }

    async fn quit_best_effort(&mut self) {
        let _ = tokio::time::timeout(Duration::from_secs(2), self.send_cmd("QUIT")).await;
    }
}

pub struct FtpConnection {
    pub session_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub protocol: Protocol,
    creds: Arc<FtpCredentials>,
    idle: Mutex<Vec<FtpClient>>,
    permits: Arc<Semaphore>,
    supports_mlsd: AtomicBool,
    closed: AtomicBool,
}

fn validate_ftp_arg(value: &str, label: &str) -> Result<(), AppError> {
    if value.contains('\r') || value.contains('\n') || value.contains('\0') {
        return Err(AppError::InvalidInput(format!(
            "{label} contains invalid control characters"
        )));
    }
    Ok(())
}

fn is_likely_stale_error(err: &AppError) -> bool {
    let lower = err.to_string().to_ascii_lowercase();
    lower.contains("closed the connection")
        || lower.contains("broken pipe")
        || lower.contains("connection reset")
        || lower.contains("unexpected eof")
}

pub async fn connect_ftp(config: &ConnectionConfig) -> Result<(FtpConnection, String), AppError> {
    let host = config.host.trim().to_string();
    if host.is_empty() {
        return Err(AppError::InvalidInput("Host cannot be empty".into()));
    }
    if config.port == 0 {
        return Err(AppError::InvalidInput(
            "Port must be between 1 and 65535".into(),
        ));
    }

    let raw_password = match &config.auth {
        AuthMethod::Password { password } => password.clone(),
        AuthMethod::PrivateKey { .. } | AuthMethod::Agent => {
            return Err(AppError::InvalidInput(
                "FTP supports password or anonymous authentication only".into(),
            ));
        }
    };

    let username = {
        let trimmed = config.username.trim();
        if trimmed.is_empty() {
            "anonymous".to_string()
        } else {
            trimmed.to_string()
        }
    };

    let password = if raw_password.is_empty()
        && (username.eq_ignore_ascii_case("anonymous") || username.eq_ignore_ascii_case("ftp"))
    {
        "anonymous@ultraftp".to_string()
    } else {
        raw_password
    };

    validate_ftp_arg(&host, "Host")?;
    validate_ftp_arg(&username, "Username")?;
    validate_ftp_arg(&password, "Password")?;

    let tls_mode = resolve_tls_mode(config.protocol, config.port);
    let (tls_config, server_name) = if tls_mode != FtpTlsMode::None {
        (
            Some(build_ftps_client_config()?),
            Some(parse_tls_server_name(&host)?),
        )
    } else {
        (None, None)
    };

    let creds = Arc::new(FtpCredentials {
        host: host.clone(),
        port: config.port,
        username: username.clone(),
        password,
        tls_mode,
        tls_config,
        server_name,
    });

    let (client, cwd) = FtpClient::connect(&creds).await?;

    let conn = FtpConnection {
        session_id: Uuid::new_v4().to_string(),
        host,
        port: config.port,
        username,
        protocol: config.protocol,
        creds,
        idle: Mutex::new(vec![client]),
        permits: Arc::new(Semaphore::new(MAX_POOLED_FTP_CONNS)),
        supports_mlsd: AtomicBool::new(true),
        closed: AtomicBool::new(false),
    };

    Ok((conn, cwd))
}

impl FtpConnection {
    async fn acquire_client(
        &self,
    ) -> Result<(tokio::sync::OwnedSemaphorePermit, FtpClient), AppError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(AppError::NotConnected);
        }
        let permit = Arc::clone(&self.permits)
            .acquire_owned()
            .await
            .map_err(|_| AppError::NotConnected)?;
        if self.closed.load(Ordering::Acquire) {
            return Err(AppError::NotConnected);
        }

        let reused = {
            let mut idle = self.idle.lock().await;
            idle.pop()
        };

        let client = match reused {
            Some(c) => c,
            None => FtpClient::connect(&self.creds).await?.0,
        };
        Ok((permit, client))
    }

    async fn release_client(
        &self,
        _permit: tokio::sync::OwnedSemaphorePermit,
        client: FtpClient,
        healthy: bool,
    ) {
        if healthy && !self.closed.load(Ordering::Acquire) {
            let mut idle = self.idle.lock().await;
            idle.push(client);
        } else {
            drop(client);
        }
    }

    pub async fn disconnect_all(&self) {
        self.closed.store(true, Ordering::Release);
        let clients: Vec<FtpClient> = {
            let mut idle = self.idle.lock().await;
            std::mem::take(&mut *idle)
        };
        for mut client in clients {
            client.quit_best_effort().await;
        }
    }

    pub async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>, AppError> {
        let dir = normalize_ftp_path(path);
        validate_ftp_arg(&dir, "Remote path")?;

        for attempt in 0..2 {
            let (permit, mut client) = self.acquire_client().await?;
            let res = self.list_dir_with_client(&mut client, &dir).await;
            let healthy = res.is_ok() || !is_likely_stale_error(res.as_ref().unwrap_err());
            self.release_client(permit, client, healthy).await;

            match res {
                Ok(entries) => return Ok(entries),
                Err(err) if attempt == 0 && is_likely_stale_error(&err) => continue,
                Err(err) => return Err(err),
            }
        }
        Err(AppError::Ftp("Failed to list remote directory".into()))
    }

    async fn list_dir_with_client(
        &self,
        client: &mut FtpClient,
        dir: &str,
    ) -> Result<Vec<FileEntry>, AppError> {
        let cwd_reply = client.send_cmd(&format!("CWD {dir}")).await?;
        if !matches!(cwd_reply.code, 200 | 250) {
            return Err(AppError::Ftp(format!(
                "Cannot open directory '{dir}' ({}): {}",
                cwd_reply.code, cwd_reply.message
            )));
        }

        let mut used_mlsd = false;
        let raw_listing = if self.supports_mlsd.load(Ordering::Acquire) {
            let mut data_stream = client.open_data_stream().await?;
            let cmd_reply = client.send_cmd("MLSD").await?;
            if matches!(cmd_reply.code, 125 | 150) {
                used_mlsd = true;
                let mut bytes = Vec::new();
                tokio::time::timeout(REPLY_TIMEOUT, data_stream.read_to_end(&mut bytes))
                    .await
                    .map_err(|_| AppError::Ftp("Timed out reading directory listing".into()))?
                    .map_err(|e| AppError::Ftp(format!("Failed reading MLSD stream: {e}")))?;
                drop(data_stream);
                let end_reply = client.read_reply().await?;
                if !matches!(end_reply.code, 226 | 250) {
                    return Err(AppError::Ftp(format!(
                        "MLSD did not complete cleanly ({}): {}",
                        end_reply.code, end_reply.message
                    )));
                }
                String::from_utf8_lossy(&bytes).into_owned()
            } else if matches!(cmd_reply.code, 500 | 502 | 504) {
                drop(data_stream);
                self.supports_mlsd.store(false, Ordering::Release);
                read_list_listing(client).await?
            } else {
                drop(data_stream);
                return Err(AppError::Ftp(format!(
                    "MLSD failed ({}): {}",
                    cmd_reply.code, cmd_reply.message
                )));
            }
        } else {
            read_list_listing(client).await?
        };

        let mut entries = Vec::new();
        for line in raw_listing.lines() {
            let trimmed = line.trim_end_matches('\r');
            if trimmed.is_empty() {
                continue;
            }
            let parsed = if used_mlsd {
                parse_mlsd_line(trimmed, dir)
            } else {
                parse_unix_list_line(trimmed, dir).or_else(|| parse_dos_list_line(trimmed, dir))
            };
            if let Some(entry) = parsed {
                if entry.name != "." && entry.name != ".." {
                    entries.push(entry);
                }
            }
        }

        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(entries)
    }

    pub async fn stat_entry(&self, path: &str) -> Result<Option<FileEntry>, AppError> {
        let target = normalize_ftp_path(path);
        validate_ftp_arg(&target, "Remote path")?;

        // Try MLST first when supported.
        if self.supports_mlsd.load(Ordering::Acquire) {
            let (permit, mut client) = self.acquire_client().await?;
            let mlst_res = client.send_cmd(&format!("MLST {target}")).await;
            let healthy = mlst_res.is_ok() || !is_likely_stale_error(mlst_res.as_ref().unwrap_err());
            self.release_client(permit, client, healthy).await;

            if let Ok(reply) = mlst_res {
                if reply.code == 250 {
                    for line in reply.message.lines() {
                        let candidate = line.trim();
                        if candidate.contains(';') {
                            let parent = ftp_parent_dir(&target);
                            if let Some(mut entry) = parse_mlsd_line(candidate, &parent) {
                                entry.name = ftp_base_name(&target).to_string();
                                entry.path = target;
                                return Ok(Some(entry));
                            }
                        }
                    }
                } else if reply.code == 550 {
                    return Ok(None);
                }
            }
        }

        // Fallback: list parent directory and match by filename.
        if target == "/" {
            return Ok(Some(FileEntry {
                name: "/".to_string(),
                path: "/".to_string(),
                is_dir: true,
                is_symlink: false,
                size: 0,
                modified_ms: None,
                permissions: None,
            }));
        }
        let parent = ftp_parent_dir(&target);
        let base = ftp_base_name(&target);
        let entries = self.list_dir(&parent).await?;
        Ok(entries.into_iter().find(|e| e.name == base))
    }

    pub async fn upload_file_cancellable<F>(
        &self,
        local_path: impl AsRef<Path>,
        remote_path: &str,
        offset: u64,
        cancel_token: Option<&AtomicBool>,
        mut on_progress: F,
    ) -> Result<u64, AppError>
    where
        F: FnMut(u64, u64),
    {
        let local_path = local_path.as_ref();
        let remote = normalize_ftp_path(remote_path);
        validate_ftp_arg(&remote, "Remote path")?;

        let mut local = File::open(local_path)
            .await
            .map_err(|e| AppError::io_path(local_path, e))?;
        let total_size = local
            .metadata()
            .await
            .map_err(|e| AppError::io_path(local_path, e))?
            .len();

        let effective_offset = if offset > 0 && offset < total_size {
            local
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| AppError::io_path(local_path, e))?;
            offset
        } else {
            0
        };

        let (permit, mut client) = self.acquire_client().await?;
        let mut healthy = false;

        let result: Result<u64, AppError> = async {
            let _ = client.send_cmd("TYPE I").await?;
            let mut data_stream = client.open_data_stream().await?;

            if effective_offset > 0 {
                let rest = client
                    .send_cmd(&format!("REST {effective_offset}"))
                    .await?;
                if !matches!(rest.code, 350 | 200) {
                    return Err(AppError::Ftp(format!(
                        "Server does not support resume (REST {}: {})",
                        rest.code, rest.message
                    )));
                }
            }

            let stor = client.send_cmd(&format!("STOR {remote}")).await?;
            if !matches!(stor.code, 125 | 150) {
                return Err(AppError::Ftp(format!(
                    "STOR failed for '{remote}' ({}): {}",
                    stor.code, stor.message
                )));
            }

            let mut transferred = effective_offset;
            on_progress(transferred, total_size);
            let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];

            loop {
                if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
                    drop(data_stream);
                    return Err(AppError::Cancelled);
                }
                let n = local
                    .read(&mut buf)
                    .await
                    .map_err(|e| AppError::io_path(local_path, e))?;
                if n == 0 {
                    break;
                }
                data_stream
                    .write_all(&buf[..n])
                    .await
                    .map_err(|e| AppError::Ftp(format!("Upload stream error: {e}")))?;
                transferred = transferred.saturating_add(n as u64);
                on_progress(transferred, total_size);
            }

            let _ = data_stream.shutdown().await;
            drop(data_stream);

            let reply = client.read_reply().await?;
            if !matches!(reply.code, 226 | 250) {
                return Err(AppError::Ftp(format!(
                    "Upload failed ({}): {}",
                    reply.code, reply.message
                )));
            }
            healthy = true;
            Ok(transferred)
        }
        .await;

        self.release_client(permit, client, healthy).await;
        result
    }

    pub async fn download_file_cancellable<F>(
        &self,
        remote_path: &str,
        local_path: impl AsRef<Path>,
        offset: u64,
        cancel_token: Option<&AtomicBool>,
        mut on_progress: F,
    ) -> Result<u64, AppError>
    where
        F: FnMut(u64, u64),
    {
        let local_path = local_path.as_ref();
        let remote = normalize_ftp_path(remote_path);
        validate_ftp_arg(&remote, "Remote path")?;

        if let Some(parent) = local_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .await
                    .map_err(|e| AppError::io_path(parent, e))?;
            }
        }

        let mut local = if offset > 0 {
            let mut f = OpenOptions::new()
                .create(true)
                .write(true)
                .open(local_path)
                .await
                .map_err(|e| AppError::io_path(local_path, e))?;
            f.seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| AppError::io_path(local_path, e))?;
            f
        } else {
            File::create(local_path)
                .await
                .map_err(|e| AppError::io_path(local_path, e))?
        };

        let (permit, mut client) = self.acquire_client().await?;
        let mut healthy = false;

        let result: Result<u64, AppError> = async {
            let _ = client.send_cmd("TYPE I").await?;
            let total_size = match client.send_cmd(&format!("SIZE {remote}")).await {
                Ok(r) if r.code == 213 => r.message.trim().parse::<u64>().unwrap_or(0),
                _ => 0,
            };

            let mut data_stream = client.open_data_stream().await?;

            if offset > 0 {
                let rest = client.send_cmd(&format!("REST {offset}")).await?;
                if !matches!(rest.code, 350 | 200) {
                    return Err(AppError::Ftp(format!(
                        "Server does not support resume (REST {}: {})",
                        rest.code, rest.message
                    )));
                }
            }

            let retr = client.send_cmd(&format!("RETR {remote}")).await?;
            if !matches!(retr.code, 125 | 150) {
                return Err(AppError::Ftp(format!(
                    "RETR failed for '{remote}' ({}): {}",
                    retr.code, retr.message
                )));
            }

            let mut transferred = offset;
            on_progress(transferred, total_size);
            let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];

            loop {
                if cancel_token.is_some_and(|c| c.load(Ordering::Acquire)) {
                    drop(data_stream);
                    return Err(AppError::Cancelled);
                }
                let n = data_stream
                    .read(&mut buf)
                    .await
                    .map_err(|e| AppError::Ftp(format!("Download stream error: {e}")))?;
                if n == 0 {
                    break;
                }
                local
                    .write_all(&buf[..n])
                    .await
                    .map_err(|e| AppError::io_path(local_path, e))?;
                transferred = transferred.saturating_add(n as u64);
                on_progress(transferred, total_size);
            }

            local
                .flush()
                .await
                .map_err(|e| AppError::io_path(local_path, e))?;
            drop(data_stream);

            let reply = client.read_reply().await?;
            if !matches!(reply.code, 226 | 250) {
                return Err(AppError::Ftp(format!(
                    "Download failed ({}): {}",
                    reply.code, reply.message
                )));
            }
            healthy = true;
            Ok(transferred)
        }
        .await;

        self.release_client(permit, client, healthy).await;
        result
    }

    pub async fn create_dir(&self, path: &str) -> Result<(), AppError> {
        let target = normalize_ftp_path(path);
        validate_ftp_arg(&target, "Remote path")?;
        let (permit, mut client) = self.acquire_client().await?;
        let res = client.send_cmd(&format!("MKD {target}")).await;
        let healthy = res.is_ok() || !is_likely_stale_error(res.as_ref().unwrap_err());
        self.release_client(permit, client, healthy).await;

        let reply = res?;
        if matches!(reply.code, 250 | 257) {
            Ok(())
        } else {
            Err(AppError::Ftp(format!(
                "MKD failed for '{target}' ({}): {}",
                reply.code, reply.message
            )))
        }
    }

    pub async fn create_dir_if_missing(&self, path: &str) -> Result<(), AppError> {
        let target = normalize_ftp_path(path);
        if target == "/" {
            return Ok(());
        }
        match self.create_dir(&target).await {
            Ok(()) => Ok(()),
            Err(err) => {
                // Check if directory already exists (FTP commonly returns 550 for existing dirs).
                let (permit, mut client) = self.acquire_client().await?;
                let check = client.send_cmd(&format!("CWD {target}")).await;
                let healthy = check.is_ok() || !is_likely_stale_error(check.as_ref().unwrap_err());
                self.release_client(permit, client, healthy).await;
                if matches!(check, Ok(r) if matches!(r.code, 200 | 250)) {
                    Ok(())
                } else {
                    Err(err)
                }
            }
        }
    }

    pub async fn ensure_dir(&self, path: &str) -> Result<(), AppError> {
        let target = normalize_ftp_path(path);
        if target == "/" {
            return Ok(());
        }
        let mut current = String::new();
        for segment in target.split('/').filter(|s| !s.is_empty()) {
            current.push('/');
            current.push_str(segment);
            self.create_dir_if_missing(&current).await?;
        }
        Ok(())
    }

    pub async fn rename_entry(&self, from: &str, to: &str) -> Result<(), AppError> {
        let src = normalize_ftp_path(from);
        let dst = normalize_ftp_path(to);
        validate_ftp_arg(&src, "Source path")?;
        validate_ftp_arg(&dst, "Destination path")?;

        let (permit, mut client) = self.acquire_client().await?;
        let res = async {
            let rnfr = client.send_cmd(&format!("RNFR {src}")).await?;
            if rnfr.code != 350 {
                return Err(AppError::Ftp(format!(
                    "RNFR failed for '{src}' ({}): {}",
                    rnfr.code, rnfr.message
                )));
            }
            let rnto = client.send_cmd(&format!("RNTO {dst}")).await?;
            if !matches!(rnto.code, 200 | 250) {
                return Err(AppError::Ftp(format!(
                    "RNTO failed for '{dst}' ({}): {}",
                    rnto.code, rnto.message
                )));
            }
            Ok(())
        }
        .await;
        let healthy = res.is_ok() || !is_likely_stale_error(res.as_ref().unwrap_err());
        self.release_client(permit, client, healthy).await;
        res
    }

    pub async fn delete_file(&self, path: &str) -> Result<(), AppError> {
        let target = normalize_ftp_path(path);
        validate_ftp_arg(&target, "Remote path")?;
        let (permit, mut client) = self.acquire_client().await?;
        let res = client.send_cmd(&format!("DELE {target}")).await;
        let healthy = res.is_ok() || !is_likely_stale_error(res.as_ref().unwrap_err());
        self.release_client(permit, client, healthy).await;

        let reply = res?;
        if matches!(reply.code, 200 | 250) {
            Ok(())
        } else {
            Err(AppError::Ftp(format!(
                "DELE failed for '{target}' ({}): {}",
                reply.code, reply.message
            )))
        }
    }

    pub async fn remove_dir(&self, path: &str) -> Result<(), AppError> {
        let target = normalize_ftp_path(path);
        if target == "/" {
            return Err(AppError::InvalidInput("Cannot delete root directory".into()));
        }
        validate_ftp_arg(&target, "Remote path")?;
        let (permit, mut client) = self.acquire_client().await?;
        let res = client.send_cmd(&format!("RMD {target}")).await;
        let healthy = res.is_ok() || !is_likely_stale_error(res.as_ref().unwrap_err());
        self.release_client(permit, client, healthy).await;

        let reply = res?;
        if matches!(reply.code, 200 | 250) {
            Ok(())
        } else {
            Err(AppError::Ftp(format!(
                "RMD failed for '{target}' ({}): {}",
                reply.code, reply.message
            )))
        }
    }

    pub async fn delete_entries<F>(
        self: &Arc<Self>,
        targets: &[DeleteTarget],
        limiter: Arc<ConcurrencyLimiter>,
        emit: F,
    ) -> Result<(), AppError>
    where
        F: Fn(DeletePhase, u32, u32, Option<String>) + Send + Sync + 'static,
    {
        let emit_arc = Arc::new(emit);
        emit_arc(DeletePhase::Scanning, 0, 0, None);

        let mut files: Vec<String> = Vec::new();
        let mut dirs: Vec<String> = Vec::new();
        let mut queue = VecDeque::new();

        for target in targets {
            let p = normalize_ftp_path(&target.path);
            if p == "/" {
                return Err(AppError::InvalidInput("Cannot delete root directory".into()));
            }
            if target.is_dir {
                dirs.push(p.clone());
                queue.push_back(p);
            } else {
                files.push(p);
            }
        }

        while let Some(dir) = queue.pop_front() {
            let entries = self.list_dir(&dir).await?;
            for entry in entries {
                if entry.is_dir && !entry.is_symlink {
                    dirs.push(entry.path.clone());
                    queue.push_back(entry.path);
                } else {
                    files.push(entry.path);
                }
            }
        }

        let total = (files.len() + dirs.len()) as u32;
        let deleted = Arc::new(AtomicU32::new(0));
        emit_arc(DeletePhase::Deleting, 0, total, None);

        // Delete files in parallel.
        let mut join_set: JoinSet<Result<(), AppError>> = JoinSet::new();
        for file_path in files {
            let conn = Arc::clone(self);
            let lim = Arc::clone(&limiter);
            let em = Arc::clone(&emit_arc);
            let del = Arc::clone(&deleted);
            join_set.spawn(async move {
                let _permit = lim.acquire().await;
                conn.delete_file(&file_path).await?;
                let done = del.fetch_add(1, Ordering::Relaxed) + 1;
                em(DeletePhase::Deleting, done, total, Some(file_path));
                Ok(())
            });
        }
        while let Some(res) = join_set.join_next().await {
            match res {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    join_set.abort_all();
                    return Err(e);
                }
                Err(e) if !e.is_cancelled() => {
                    join_set.abort_all();
                    return Err(AppError::Ftp(format!("FTP delete task panicked: {e}")));
                }
                Err(_) => {}
            }
        }

        // Remove directories bottom-up (deepest first).
        let mut by_depth: BTreeMap<usize, Vec<String>> = BTreeMap::new();
        for d in dirs {
            let depth = d.bytes().filter(|&b| b == b'/').count();
            by_depth.entry(depth).or_default().push(d);
        }
        for (_depth, group) in by_depth.into_iter().rev() {
            let mut dir_set: JoinSet<Result<(), AppError>> = JoinSet::new();
            for dir_path in group {
                let conn = Arc::clone(self);
                let lim = Arc::clone(&limiter);
                let em = Arc::clone(&emit_arc);
                let del = Arc::clone(&deleted);
                dir_set.spawn(async move {
                    let _permit = lim.acquire().await;
                    conn.remove_dir(&dir_path).await?;
                    let done = del.fetch_add(1, Ordering::Relaxed) + 1;
                    em(DeletePhase::Deleting, done, total, Some(dir_path));
                    Ok(())
                });
            }
            while let Some(res) = dir_set.join_next().await {
                match res {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        dir_set.abort_all();
                        return Err(e);
                    }
                    Err(e) if !e.is_cancelled() => {
                        dir_set.abort_all();
                        return Err(AppError::Ftp(format!("FTP rmdir task panicked: {e}")));
                    }
                    Err(_) => {}
                }
            }
        }

        emit_arc(DeletePhase::Completed, total, total, None);
        Ok(())
    }

    pub async fn chmod_entry(
        &self,
        path: &str,
        mode: u32,
        recursive: bool,
    ) -> Result<(), AppError> {
        let target = normalize_ftp_path(path);
        validate_ftp_arg(&target, "Remote path")?;
        if mode > 0o7777 {
            return Err(AppError::InvalidInput(format!(
                "Permissions out of range 0000-7777 (got {mode:o})"
            )));
        }

        let (permit, mut client) = self.acquire_client().await?;
        let res = client
            .send_cmd(&format!("SITE CHMOD {mode:04o} {target}"))
            .await;
        let healthy = res.is_ok() || !is_likely_stale_error(res.as_ref().unwrap_err());
        self.release_client(permit, client, healthy).await;

        let reply = res?;
        if !matches!(reply.code, 200 | 250) {
            return Err(AppError::Ftp(format!(
                "SITE CHMOD failed ({}): {}",
                reply.code, reply.message
            )));
        }

        if recursive {
            let mut queue = VecDeque::new();
            queue.push_back(target);
            while let Some(dir) = queue.pop_front() {
                if let Ok(entries) = self.list_dir(&dir).await {
                    for entry in entries {
                        let (p, mut c) = self.acquire_client().await?;
                        let r = c
                            .send_cmd(&format!("SITE CHMOD {mode:04o} {}", entry.path))
                            .await;
                        let ok = r.is_ok() || !is_likely_stale_error(r.as_ref().unwrap_err());
                        self.release_client(p, c, ok).await;
                        if entry.is_dir && !entry.is_symlink {
                            queue.push_back(entry.path);
                        }
                    }
                }
            }
        }

        Ok(())
    }

    pub async fn preview_file(&self, path: &str) -> Result<FilePreview, AppError> {
        let remote = normalize_ftp_path(path);
        validate_ftp_arg(&remote, "Remote path")?;
        let limit = tools::preview_read_limit(&remote);

        let (permit, mut client) = self.acquire_client().await?;
        let mut healthy = false;
        let res: Result<(Vec<u8>, u64), AppError> = async {
            let _ = client.send_cmd("TYPE I").await?;
            let size_hint = match client.send_cmd(&format!("SIZE {remote}")).await {
                Ok(r) if r.code == 213 => r.message.trim().parse::<u64>().ok(),
                _ => None,
            };

            let mut data_stream = client.open_data_stream().await?;
            let retr = client.send_cmd(&format!("RETR {remote}")).await?;
            if !matches!(retr.code, 125 | 150) {
                return Err(AppError::Ftp(format!(
                    "RETR failed for '{remote}' ({}): {}",
                    retr.code, retr.message
                )));
            }

            let mut out = Vec::new();
            let mut buf = [0u8; 32 * 1024];
            let mut truncated_early = false;
            while out.len() < limit {
                let want = (limit - out.len()).min(buf.len());
                let n = data_stream
                    .read(&mut buf[..want])
                    .await
                    .map_err(|e| AppError::Ftp(format!("Preview stream error: {e}")))?;
                if n == 0 {
                    break;
                }
                out.extend_from_slice(&buf[..n]);
                if out.len() >= limit {
                    truncated_early = true;
                    break;
                }
            }
            drop(data_stream);

            if !truncated_early {
                let _ = client.read_reply().await;
                healthy = true;
            }
            let total_size = size_hint.unwrap_or(out.len() as u64);
            Ok((out, total_size))
        }
        .await;

        self.release_client(permit, client, healthy).await;
        let (bytes, total_size) = res?;
        Ok(tools::classify_preview(&remote, &bytes, total_size))
    }
}

async fn read_list_listing(client: &mut FtpClient) -> Result<String, AppError> {
    let mut data_stream = client.open_data_stream().await?;
    let cmd_reply = client.send_cmd("LIST").await?;
    if !matches!(cmd_reply.code, 125 | 150) {
        return Err(AppError::Ftp(format!(
            "LIST failed ({}): {}",
            cmd_reply.code, cmd_reply.message
        )));
    }
    let mut bytes = Vec::new();
    tokio::time::timeout(REPLY_TIMEOUT, data_stream.read_to_end(&mut bytes))
        .await
        .map_err(|_| AppError::Ftp("Timed out reading LIST output".into()))?
        .map_err(|e| AppError::Ftp(format!("Failed reading LIST stream: {e}")))?;
    drop(data_stream);
    let end_reply = client.read_reply().await?;
    if !matches!(end_reply.code, 226 | 250) {
        return Err(AppError::Ftp(format!(
            "LIST did not complete cleanly ({}): {}",
            end_reply.code, end_reply.message
        )));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn normalize_ftp_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return "/".to_string();
    }
    let with_slash = if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    };
    if with_slash.len() > 1 {
        with_slash.trim_end_matches('/').to_string()
    } else {
        with_slash
    }
}

fn ftp_parent_dir(path: &str) -> String {
    let clean = normalize_ftp_path(path);
    if clean == "/" {
        return "/".to_string();
    }
    match clean.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(idx) => clean[..idx].to_string(),
    }
}

fn ftp_base_name(path: &str) -> &str {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("/")
}

fn join_ftp(dir: &str, name: &str) -> String {
    if dir == "/" || dir.is_empty() {
        format!("/{name}")
    } else {
        format!("{}/{name}", dir.trim_end_matches('/'))
    }
}

pub fn parse_pwd_path(msg: &str) -> Option<String> {
    let start = msg.find('"')? + 1;
    let bytes = msg.as_bytes();
    let mut i = start;
    let mut out = String::new();
    while i < bytes.len() {
        if bytes[i] == b'"' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                out.push('"');
                i += 2;
                continue;
            }
            return Some(if out.is_empty() { "/".to_string() } else { out });
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    None
}

pub fn parse_epsv_port(msg: &str) -> Option<u16> {
    let open = msg.find('(')?;
    let close = msg[open..].find(')')? + open;
    let inner = &msg[open + 1..close];
    let sep = inner.chars().next()?;
    let parts: Vec<&str> = inner.split(sep).collect();
    if parts.len() >= 4 {
        parts[3].parse::<u16>().ok().filter(|&p| p > 0)
    } else {
        None
    }
}

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || a == 127
        || a == 0
}

pub fn parse_pasv_addr(msg: &str, peer_ip: IpAddr) -> Option<SocketAddr> {
    let open = msg.find('(')?;
    let close = msg[open..].find(')')? + open;
    let nums: Vec<u8> = msg[open + 1..close]
        .split(',')
        .map(|s| s.trim().parse::<u8>().ok())
        .collect::<Option<Vec<_>>>()?;
    if nums.len() != 6 {
        return None;
    }
    let port = ((nums[4] as u16) << 8) | (nums[5] as u16);
    if port == 0 {
        return None;
    }
    let pasv_ip = Ipv4Addr::new(nums[0], nums[1], nums[2], nums[3]);

    // NAT-safe fallback: if server advertises 0.0.0.0, loopback, or a private RFC1918
    // address while we connected to a public peer, connect to the control peer IP.
    let target_ip = match peer_ip {
        IpAddr::V4(peer_v4) => {
            if pasv_ip.is_unspecified()
                || (pasv_ip.is_loopback() && !peer_v4.is_loopback())
                || (is_private_ipv4(pasv_ip) && !is_private_ipv4(peer_v4))
            {
                IpAddr::V4(peer_v4)
            } else {
                IpAddr::V4(pasv_ip)
            }
        }
        IpAddr::V6(_) => peer_ip,
    };

    Some(SocketAddr::new(target_ip, port))
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe as i64 - 719468
}

pub fn parse_mlsd_timestamp(raw: &str) -> Option<u64> {
    if raw.len() < 14 || !raw.as_bytes()[..14].iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let year: i64 = raw[0..4].parse().ok()?;
    let month: i64 = raw[4..6].parse().ok()?;
    let day: i64 = raw[6..8].parse().ok()?;
    let hour: i64 = raw[8..10].parse().ok()?;
    let min: i64 = raw[10..12].parse().ok()?;
    let sec: i64 = raw[12..14].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + min * 60 + sec;
    (secs >= 0).then_some(secs as u64 * 1000)
}

pub fn parse_mlsd_line(line: &str, dir: &str) -> Option<FileEntry> {
    let (facts_part, name_part) = line.split_once(' ')?;
    let name = name_part.trim_end_matches('\r');
    if name.is_empty() {
        return None;
    }

    let mut is_dir = false;
    let mut is_symlink = false;
    let mut size: u64 = 0;
    let mut modified_ms: Option<u64> = None;
    let mut permissions: Option<String> = None;

    for fact in facts_part.split(';') {
        let Some((k, v)) = fact.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match key.as_str() {
            "type" => {
                let t = val.to_ascii_lowercase();
                if t == "dir" || t == "cdir" || t == "pdir" {
                    is_dir = true;
                } else if t.starts_with("os.unix=symlink") || t == "symlink" {
                    is_symlink = true;
                }
                if t == "cdir" || t == "pdir" {
                    return None;
                }
            }
            "size" | "sizd" => {
                if let Ok(n) = val.parse::<u64>() {
                    size = n;
                }
            }
            "modify" => {
                modified_ms = parse_mlsd_timestamp(val);
            }
            "unix.mode" => {
                permissions = Some(val.to_string());
            }
            _ => {}
        }
    }

    Some(FileEntry {
        name: name.to_string(),
        path: join_ftp(dir, name),
        is_dir,
        is_symlink,
        size: if is_dir { 0 } else { size },
        modified_ms,
        permissions,
    })
}

pub fn parse_unix_list_line(line: &str, dir: &str) -> Option<FileEntry> {
    let s = line.trim_end_matches('\r');
    if s.len() < 10 || s.starts_with("total ") {
        return None;
    }
    let first = s.as_bytes()[0];
    if !matches!(first, b'-' | b'd' | b'l' | b'c' | b'b' | b'p' | b's') {
        return None;
    }
    let is_dir = first == b'd';
    let is_symlink = first == b'l';

    // Walk whitespace-separated tokens preserving exact filename spacing after token 8.
    let mut idx = 0;
    let bytes = s.as_bytes();
    let mut tokens: Vec<&str> = Vec::with_capacity(8);
    for _ in 0..8 {
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        let start = idx;
        while idx < bytes.len() && !bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if start == idx {
            return None;
        }
        tokens.push(&s[start..idx]);
    }
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    if idx >= bytes.len() {
        return None;
    }

    let raw_name = &s[idx..];
    let name = if is_symlink {
        raw_name.split(" -> ").next().unwrap_or(raw_name)
    } else {
        raw_name
    };
    if name.is_empty() {
        return None;
    }

    let permissions = Some(tokens[0].to_string());
    let size = if is_dir {
        0
    } else {
        tokens[4].parse::<u64>().unwrap_or(0)
    };
    let modified_ms = parse_unix_ls_date(tokens[5], tokens[6], tokens[7]);

    Some(FileEntry {
        name: name.to_string(),
        path: join_ftp(dir, name),
        is_dir,
        is_symlink,
        size,
        modified_ms,
        permissions,
    })
}

fn parse_unix_ls_date(mon: &str, day: &str, year_or_time: &str) -> Option<u64> {
    let month: i64 = match mon {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let day_num: i64 = day.parse().ok()?;
    let (year, hour, min) = if let Some((h, m)) = year_or_time.split_once(':') {
        let now_secs = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
        let approx_year = 1970 + now_secs / (365 * 86_400 + 21_600);
        (approx_year, h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
    } else {
        (year_or_time.parse::<i64>().ok()?, 0, 0)
    };
    let secs = days_from_civil(year, month, day_num) * 86_400 + hour * 3600 + min * 60;
    (secs >= 0).then_some(secs as u64 * 1000)
}

pub fn parse_dos_list_line(line: &str, dir: &str) -> Option<FileEntry> {
    let mut parts = line.trim().splitn(4, char::is_whitespace);
    let date = parts.next()?;
    let _time = parts.next()?;
    let rest = line.trim();
    // Skip date and time fields.
    let after_date = rest.strip_prefix(date)?.trim_start();
    let time_end = after_date.find(char::is_whitespace)?;
    let time_str = &after_date[..time_end];
    let after_time = after_date[time_end..].trim_start();
    let size_end = after_time.find(char::is_whitespace)?;
    let size_or_dir = &after_time[..size_end];
    let name = after_time[size_end..].trim_start();
    if name.is_empty() {
        return None;
    }

    let is_dir = size_or_dir.eq_ignore_ascii_case("<DIR>");
    let size = if is_dir {
        0
    } else {
        size_or_dir.parse::<u64>().ok()?
    };

    let modified_ms = parse_dos_date(date, time_str);
    Some(FileEntry {
        name: name.to_string(),
        path: join_ftp(dir, name),
        is_dir,
        is_symlink: false,
        size,
        modified_ms,
        permissions: None,
    })
}

fn parse_dos_date(date: &str, time: &str) -> Option<u64> {
    let d: Vec<&str> = date.split('-').collect();
    if d.len() != 3 {
        return None;
    }
    let month: i64 = d[0].parse().ok()?;
    let day: i64 = d[1].parse().ok()?;
    let raw_year: i64 = d[2].parse().ok()?;
    let year = if raw_year < 70 {
        2000 + raw_year
    } else if raw_year < 100 {
        1900 + raw_year
    } else {
        raw_year
    };

    let upper = time.to_ascii_uppercase();
    let (hm, is_pm) = if let Some(s) = upper.strip_suffix("PM") {
        (s, true)
    } else if let Some(s) = upper.strip_suffix("AM") {
        (s, false)
    } else {
        return None;
    };
    let (h_str, m_str) = hm.split_once(':')?;
    let mut hour: i64 = h_str.parse().ok()?;
    let min: i64 = m_str.parse().ok()?;
    if is_pm && hour < 12 {
        hour += 12;
    } else if !is_pm && hour == 12 {
        hour = 0;
    }
    let secs = days_from_civil(year, month, day) * 86_400 + hour * 3600 + min * 60;
    (secs >= 0).then_some(secs as u64 * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tokio::net::TcpListener;

    #[test]
    fn parses_pwd_epsv_and_pasv_with_nat_override() {
        assert_eq!(
            parse_pwd_path("\"/pub/my \"\"docs\"\"\" is current directory."),
            Some("/pub/my \"docs\"".to_string())
        );
        assert_eq!(parse_epsv_port("Entering Extended Passive Mode (|||54321|)"), Some(54321));

        let public_peer = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 10));
        // Private RFC1918 PASV IP overridden with public peer IP.
        assert_eq!(
            parse_pasv_addr("Entering Passive Mode (192,168,1,5,195,149).", public_peer),
            Some(SocketAddr::new(public_peer, 195 * 256 + 149))
        );
        // 0.0.0.0 PASV IP overridden with peer IP.
        assert_eq!(
            parse_pasv_addr("Entering Passive Mode (0,0,0,0,4,0).", public_peer),
            Some(SocketAddr::new(public_peer, 1024))
        );
        // Explicit public IP kept intact.
        assert_eq!(
            parse_pasv_addr("Entering Passive Mode (198,51,100,2,4,1).", public_peer),
            Some(SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(198, 51, 100, 2)),
                1025
            ))
        );
    }

    #[test]
    fn parses_mlsd_unix_and_dos_listings() {
        let mlsd_file = parse_mlsd_line(
            "type=file;size=4096;modify=20261201153045;unix.mode=0644; report final.pdf",
            "/docs",
        )
        .unwrap();
        assert_eq!(mlsd_file.name, "report final.pdf");
        assert_eq!(mlsd_file.path, "/docs/report final.pdf");
        assert!(!mlsd_file.is_dir);
        assert_eq!(mlsd_file.size, 4096);
        assert_eq!(mlsd_file.permissions.as_deref(), Some("0644"));
        assert!(mlsd_file.modified_ms.is_some());

        let mlsd_dir = parse_mlsd_line("type=dir;modify=20261201153045; sub dir", "/").unwrap();
        assert!(mlsd_dir.is_dir);
        assert_eq!(mlsd_dir.path, "/sub dir");

        let unix_link = parse_unix_list_line(
            "lrwxrwxrwx 1 user group 12 Jan 02 2026 latest -> release v2",
            "/pub",
        )
        .unwrap();
        assert!(unix_link.is_symlink);
        assert_eq!(unix_link.name, "latest");
        assert_eq!(unix_link.path, "/pub/latest");

        let unix_file = parse_unix_list_line(
            "-rw-r--r-- 1 user group 987 Dec 05 14:22 my notes.txt",
            "/pub",
        )
        .unwrap();
        assert_eq!(unix_file.name, "my notes.txt");
        assert_eq!(unix_file.size, 987);
        assert_eq!(unix_file.permissions.as_deref(), Some("-rw-r--r--"));

        let dos_dir = parse_dos_list_line("12-05-26  02:22PM       <DIR>          Assets", "/").unwrap();
        assert!(dos_dir.is_dir);
        assert_eq!(dos_dir.name, "Assets");

        let dos_file = parse_dos_list_line("12-05-26  02:22PM                12345 data.bin", "/").unwrap();
        assert!(!dos_file.is_dir);
        assert_eq!(dos_file.size, 12345);
        assert_eq!(dos_file.name, "data.bin");
    }

    #[test]
    fn rejects_crlf_injection_in_ftp_args() {
        assert!(validate_ftp_arg("/ok/path", "Remote path").is_ok());
        assert!(validate_ftp_arg("/bad\r\nDELE /x", "Remote path").is_err());
        assert!(validate_ftp_arg("user\nPASS x", "Username").is_err());
        assert!(validate_ftp_arg("bad\0arg", "Host").is_err());
    }

    #[test]
    fn ftps_tls_mode_selects_explicit_and_implicit_by_port() {
        assert_eq!(resolve_tls_mode(Protocol::Ftp, 21), FtpTlsMode::None);
        assert_eq!(resolve_tls_mode(Protocol::Ftp, 990), FtpTlsMode::None);
        assert_eq!(resolve_tls_mode(Protocol::Ftps, 21), FtpTlsMode::Explicit);
        assert_eq!(resolve_tls_mode(Protocol::Ftps, 2121), FtpTlsMode::Explicit);
        assert_eq!(resolve_tls_mode(Protocol::Ftps, 990), FtpTlsMode::Implicit);
    }

    #[test]
    fn parse_tls_server_name_handles_dns_and_ip() {
        assert!(parse_tls_server_name("ftps.example.com").is_ok());
        assert!(parse_tls_server_name("127.0.0.1").is_ok());
        assert!(parse_tls_server_name("::1").is_ok());
        assert!(parse_tls_server_name("").is_err());
    }

    #[test]
    fn build_ftps_client_config_succeeds() {
        assert!(build_ftps_client_config().is_ok());
    }

    #[tokio::test]
    async fn mock_ftp_server_end_to_end_operations() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let files: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::from([
            ("/hello.txt".to_string(), b"hello world".to_vec()),
        ])));
        let files_srv = Arc::clone(&files);

        let server = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(sock);
            let mut pending_data: Option<TcpListener> = None;
            let mut rename_from: Option<String> = None;
            let mut line = String::new();

            reader.get_mut().write_all(b"220 MockFTP ready\r\n").await.unwrap();

            loop {
                line.clear();
                let n = reader.read_line(&mut line).await.unwrap();
                if n == 0 {
                    break;
                }
                let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                let (cmd, arg) = match trimmed.split_once(' ') {
                    Some((c, a)) => (c.to_ascii_uppercase(), a),
                    None => (trimmed.to_ascii_uppercase(), ""),
                };

                match cmd.as_str() {
                    "USER" => {
                        reader.get_mut().write_all(b"331 Password required\r\n").await.unwrap();
                    }
                    "PASS" => {
                        reader.get_mut().write_all(b"230 Logged in\r\n").await.unwrap();
                    }
                    "OPTS" | "TYPE" | "CWD" => {
                        reader.get_mut().write_all(b"200 OK\r\n").await.unwrap();
                    }
                    "PWD" => {
                        reader.get_mut().write_all(b"257 \"/\" is current directory\r\n").await.unwrap();
                    }
                    "EPSV" => {
                        let dl = TcpListener::bind("127.0.0.1:0").await.unwrap();
                        let dp = dl.local_addr().unwrap().port();
                        pending_data = Some(dl);
                        reader
                            .get_mut()
                            .write_all(format!("229 Entering Extended Passive Mode (|||{dp}|)\r\n").as_bytes())
                            .await
                            .unwrap();
                    }
                    "MLSD" => {
                        let dl = pending_data.take().unwrap();
                        reader.get_mut().write_all(b"150 Opening data\r\n").await.unwrap();
                        let (mut ds, _) = dl.accept().await.unwrap();
                        let map = files_srv.lock().await;
                        for (path, data) in map.iter() {
                            let name = path.trim_start_matches('/');
                            let entry = format!(
                                "type=file;size={};modify=20261201120000; {name}\r\n",
                                data.len()
                            );
                            ds.write_all(entry.as_bytes()).await.unwrap();
                        }
                        let _ = ds.shutdown().await;
                        reader.get_mut().write_all(b"226 Transfer complete\r\n").await.unwrap();
                    }
                    "SIZE" => {
                        let map = files_srv.lock().await;
                        if let Some(data) = map.get(arg) {
                            reader
                                .get_mut()
                                .write_all(format!("213 {}\r\n", data.len()).as_bytes())
                                .await
                                .unwrap();
                        } else {
                            reader.get_mut().write_all(b"550 Not found\r\n").await.unwrap();
                        }
                    }
                    "RETR" => {
                        let dl = pending_data.take().unwrap();
                        let data = files_srv.lock().await.get(arg).cloned().unwrap_or_default();
                        reader.get_mut().write_all(b"150 Opening binary\r\n").await.unwrap();
                        let (mut ds, _) = dl.accept().await.unwrap();
                        ds.write_all(&data).await.unwrap();
                        let _ = ds.shutdown().await;
                        reader.get_mut().write_all(b"226 Transfer complete\r\n").await.unwrap();
                    }
                    "STOR" => {
                        let dl = pending_data.take().unwrap();
                        reader.get_mut().write_all(b"150 Ready to receive\r\n").await.unwrap();
                        let (mut ds, _) = dl.accept().await.unwrap();
                        let mut data = Vec::new();
                        ds.read_to_end(&mut data).await.unwrap();
                        files_srv.lock().await.insert(arg.to_string(), data);
                        reader.get_mut().write_all(b"226 Transfer complete\r\n").await.unwrap();
                    }
                    "MKD" => {
                        reader.get_mut().write_all(format!("257 \"{arg}\" created\r\n").as_bytes()).await.unwrap();
                    }
                    "RNFR" => {
                        rename_from = Some(arg.to_string());
                        reader.get_mut().write_all(b"350 Ready for destination\r\n").await.unwrap();
                    }
                    "RNTO" => {
                        if let Some(from) = rename_from.take() {
                            let mut map = files_srv.lock().await;
                            if let Some(data) = map.remove(&from) {
                                map.insert(arg.to_string(), data);
                            }
                        }
                        reader.get_mut().write_all(b"250 Renamed\r\n").await.unwrap();
                    }
                    "DELE" => {
                        files_srv.lock().await.remove(arg);
                        reader.get_mut().write_all(b"250 Deleted\r\n").await.unwrap();
                    }
                    "QUIT" => {
                        reader.get_mut().write_all(b"221 Bye\r\n").await.unwrap();
                        break;
                    }
                    _ => {
                        reader.get_mut().write_all(b"502 Not implemented\r\n").await.unwrap();
                    }
                }
            }
        });

        let config = ConnectionConfig {
            host: "127.0.0.1".into(),
            port,
            username: "tester".into(),
            protocol: Protocol::Ftp,
            auth: AuthMethod::Password {
                password: "secret".into(),
            },
            proxy_jump: None,
            strict_host_key_checking: false,
        };

        let (conn, cwd) = connect_ftp(&config).await.unwrap();
        let conn = Arc::new(conn);
        assert_eq!(cwd, "/");

        let listing = conn.list_dir("/").await.unwrap();
        assert_eq!(listing.len(), 1);
        assert_eq!(listing[0].name, "hello.txt");

        let temp_dir = std::env::temp_dir().join(format!("ultra-ftp-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&temp_dir).await.unwrap();
        let local_in = temp_dir.join("up.txt");
        let local_out = temp_dir.join("down.txt");
        fs::write(&local_in, b"uploaded via mock ftp").await.unwrap();

        let uploaded = conn
            .upload_file_cancellable(&local_in, "/up.txt", 0, None, |_, _| {})
            .await
            .unwrap();
        assert_eq!(uploaded, 21);

        let downloaded = conn
            .download_file_cancellable("/up.txt", &local_out, 0, None, |_, _| {})
            .await
            .unwrap();
        assert_eq!(downloaded, 21);
        assert_eq!(fs::read(&local_out).await.unwrap(), b"uploaded via mock ftp");

        conn.create_dir("/newdir").await.unwrap();
        conn.rename_entry("/up.txt", "/renamed.txt").await.unwrap();
        let limiter = ConcurrencyLimiter::new(2);
        conn.delete_entries(
            &[DeleteTarget {
                path: "/renamed.txt".into(),
                is_dir: false,
            }],
            limiter,
            |_, _, _, _| {},
        )
        .await
        .unwrap();
        assert!(!files.lock().await.contains_key("/renamed.txt"));

        conn.disconnect_all().await;
        let _ = fs::remove_dir_all(&temp_dir).await;
        server.await.unwrap();
    }
}
