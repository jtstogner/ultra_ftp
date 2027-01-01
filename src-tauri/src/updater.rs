use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use url::Url;
use uuid::Uuid;

use crate::error::AppError;

pub const GITHUB_RELEASES_API: &str =
    "https://api.github.com/repos/jtstogner/ultra_ftp/releases/latest";
pub const GITHUB_RELEASES_PAGE: &str =
    "https://github.com/jtstogner/ultra_ftp/releases/latest";

const EXPECTED_DOWNLOAD_PREFIX: &str = "/jtstogner/ultra_ftp/releases/download/";
const ALLOWED_REDIRECT_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
];
const MAX_REDIRECT_HOPS: usize = 5;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(60);

static INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct InstallGuard;

impl InstallGuard {
    fn acquire() -> Result<Self, AppError> {
        if INSTALL_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(AppError::Update(
                "An update installation is already in progress.".into(),
            ));
        }
        Ok(Self)
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALL_IN_PROGRESS.store(false, Ordering::Release);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InstallKind {
    AppImage,
    Deb,
    Rpm,
    Nsis,
    Msi,
    MacosAppTar,
    Dmg,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubReleaseAssetInfo {
    pub name: String,
    pub download_url: String,
    pub size: u64,
    pub sha256: Option<String>,
    pub install_kind: InstallKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubReleaseInfo {
    pub version: String,
    pub date: Option<String>,
    pub body: Option<String>,
    pub release_url: String,
    pub asset: Option<GitHubReleaseAssetInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub fraction: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallUpdateOutcome {
    pub relaunching: bool,
    pub launched_external: bool,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
struct RawGitHubAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct RawGitHubRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<RawGitHubAsset>,
}

fn emit_progress(
    app: &AppHandle,
    phase: &str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    fraction: Option<f64>,
) {
    let _ = app.emit(
        "update://progress",
        UpdateProgressEvent {
            phase: phase.to_string(),
            downloaded_bytes,
            total_bytes,
            fraction,
        },
    );
}

fn encode_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn parse_sha256_digest(digest: Option<&str>) -> Option<String> {
    let raw = digest?.trim();
    let hex = raw.strip_prefix("sha256:")?;
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(hex.to_ascii_lowercase())
}

pub fn validate_download_url(raw: &str) -> Result<Url, AppError> {
    let url = Url::parse(raw.trim())
        .map_err(|e| AppError::Update(format!("Invalid download URL: {e}")))?;
    if url.scheme() != "https" {
        return Err(AppError::Update("Download URL must use HTTPS.".into()));
    }
    if url.host_str() != Some("github.com") {
        return Err(AppError::Update(
            "Download URL must originate from github.com.".into(),
        ));
    }
    if !url.path().starts_with(EXPECTED_DOWNLOAD_PREFIX) {
        return Err(AppError::Update(
            "Download URL must point to UltraFTP GitHub releases.".into(),
        ));
    }
    Ok(url)
}

pub fn is_allowed_redirect_url(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    match url.host_str() {
        Some(host) => ALLOWED_REDIRECT_HOSTS.contains(&host),
        None => false,
    }
}

pub fn sanitize_asset_filename(name: &str) -> Result<&str, AppError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("..")
    {
        return Err(AppError::Update(format!("Invalid asset filename: '{name}'")));
    }
    Ok(trimmed)
}

#[cfg(any(target_os = "macos", test))]
pub fn find_enclosing_macos_app_bundle(exe: &Path) -> Option<PathBuf> {
    for ancestor in exe.ancestors() {
        if ancestor
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("app"))
            .unwrap_or(false)
        {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

fn candidate_asset_matches(name: &str, os: &str, arch: &str, kind: InstallKind) -> bool {
    let lower = name.to_ascii_lowercase();
    match (os, arch, kind) {
        ("linux", "x86_64", InstallKind::AppImage) => lower.ends_with("_amd64.appimage"),
        ("linux", "x86_64", InstallKind::Deb) => lower.ends_with("_amd64.deb"),
        ("linux", "x86_64", InstallKind::Rpm) => lower.ends_with(".x86_64.rpm"),

        ("linux", "aarch64", InstallKind::AppImage) => lower.ends_with("_aarch64.appimage"),
        ("linux", "aarch64", InstallKind::Deb) => lower.ends_with("_arm64.deb"),
        ("linux", "aarch64", InstallKind::Rpm) => lower.ends_with(".aarch64.rpm"),

        ("windows", "x86_64", InstallKind::Nsis) => lower.ends_with("_x64-setup.exe"),
        ("windows", "x86_64", InstallKind::Msi) => {
            lower.ends_with("_x64_en-us.msi") || lower.ends_with("_x64.msi")
        }

        ("windows", "aarch64", InstallKind::Nsis) => lower.ends_with("_arm64-setup.exe"),
        ("windows", "aarch64", InstallKind::Msi) => {
            lower.ends_with("_arm64_en-us.msi") || lower.ends_with("_arm64.msi")
        }

        ("macos", "aarch64", InstallKind::MacosAppTar) => {
            lower.ends_with("_aarch64.app.tar.gz")
        }
        ("macos", "aarch64", InstallKind::Dmg) => lower.ends_with("_aarch64.dmg"),

        ("macos", "x86_64", InstallKind::MacosAppTar) => lower.ends_with("_x64.app.tar.gz"),
        ("macos", "x86_64", InstallKind::Dmg) => lower.ends_with("_x64.dmg"),

        _ => false,
    }
}

fn select_best_asset(
    assets: &[RawGitHubAsset],
    os: &str,
    arch: &str,
    preferred: Option<InstallKind>,
) -> Option<GitHubReleaseAssetInfo> {
    let mut order: Vec<InstallKind> = Vec::new();
    if let Some(pref) = preferred {
        order.push(pref);
    }

    match os {
        "linux" => {
            for fallback in [InstallKind::AppImage, InstallKind::Deb, InstallKind::Rpm] {
                if !order.contains(&fallback) {
                    order.push(fallback);
                }
            }
        }
        "windows" => {
            for fallback in [InstallKind::Nsis, InstallKind::Msi] {
                if !order.contains(&fallback) {
                    order.push(fallback);
                }
            }
        }
        "macos" => {
            // Only pick MacosAppTar when explicitly preferred (bundle is writable).
            if !order.contains(&InstallKind::Dmg) {
                order.push(InstallKind::Dmg);
            }
        }
        _ => return None,
    }

    for kind in order {
        if let Some(asset) = assets
            .iter()
            .find(|a| candidate_asset_matches(&a.name, os, arch, kind))
        {
            return Some(GitHubReleaseAssetInfo {
                name: asset.name.clone(),
                download_url: asset.browser_download_url.clone(),
                size: asset.size,
                sha256: parse_sha256_digest(asset.digest.as_deref()),
                install_kind: kind,
            });
        }
    }

    None
}

#[cfg(target_os = "linux")]
fn detect_install_kind() -> Option<InstallKind> {
    if std::env::var_os("APPIMAGE")
        .filter(|v| !v.is_empty())
        .is_some()
    {
        return Some(InstallKind::AppImage);
    }

    if let Ok(exe) = std::env::current_exe() {
        let exe_str = exe.to_string_lossy().into_owned();
        if std::process::Command::new("dpkg-query")
            .args(["-S", &exe_str])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
        {
            return Some(InstallKind::Deb);
        }
        if std::process::Command::new("rpm")
            .args(["-qf", &exe_str])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
        {
            return Some(InstallKind::Rpm);
        }
    }

    if Path::new("/usr/bin/dpkg").exists() || Path::new("/bin/dpkg").exists() {
        return Some(InstallKind::Deb);
    }
    if Path::new("/usr/bin/rpm").exists() || Path::new("/bin/rpm").exists() {
        return Some(InstallKind::Rpm);
    }

    None
}

#[cfg(target_os = "windows")]
fn detect_install_kind() -> Option<InstallKind> {
    Some(InstallKind::Nsis)
}

#[cfg(target_os = "macos")]
fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".ultra-ftp-write-test-{}", Uuid::new_v4()));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(target_os = "macos")]
fn detect_install_kind() -> Option<InstallKind> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(bundle) = find_enclosing_macos_app_bundle(&exe) {
            if let Some(parent) = bundle.parent() {
                if is_dir_writable(parent) {
                    return Some(InstallKind::MacosAppTar);
                }
            }
        }
    }
    Some(InstallKind::Dmg)
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
fn detect_install_kind() -> Option<InstallKind> {
    None
}

fn build_http_client() -> Result<reqwest::Client, AppError> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECT_HOPS {
            return attempt.error("Too many redirects while downloading update");
        }
        if !is_allowed_redirect_url(attempt.url()) {
            return attempt.error("Blocked redirect to disallowed host");
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .redirect(redirect_policy)
        .connect_timeout(Duration::from_secs(20))
        .user_agent(format!("UltraFTP/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| AppError::Update(format!("Failed to initialize HTTP client: {e}")))
}

pub async fn check_github_release_update() -> Result<Option<GitHubReleaseInfo>, AppError> {
    let client = build_http_client()?;
    let resp = client
        .get(GITHUB_RELEASES_API)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| AppError::Update(format!("GitHub release check failed: {e}")))?;

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(AppError::Update(format!(
            "GitHub release check failed (HTTP {}).",
            resp.status().as_u16()
        )));
    }

    let release: RawGitHubRelease = resp
        .json()
        .await
        .map_err(|e| AppError::Update(format!("Failed to parse GitHub release metadata: {e}")))?;

    let tag = release.tag_name.trim();
    if tag.is_empty() {
        return Ok(None);
    }

    let version = tag
        .strip_prefix('v')
        .or_else(|| tag.strip_prefix('V'))
        .unwrap_or(tag)
        .to_string();
    let release_url = release
        .html_url
        .filter(|u| !u.trim().is_empty())
        .unwrap_or_else(|| GITHUB_RELEASES_PAGE.to_string());

    let preferred = detect_install_kind();
    let asset = select_best_asset(
        &release.assets,
        std::env::consts::OS,
        std::env::consts::ARCH,
        preferred,
    );

    Ok(Some(GitHubReleaseInfo {
        version,
        date: release.published_at,
        body: release.body,
        release_url,
        asset,
    }))
}

async fn download_asset_to_staging(
    app: &AppHandle,
    url: Url,
    dest_path: &Path,
    fallback_size: u64,
    expected_sha256: Option<&str>,
) -> Result<(), AppError> {
    let client = build_http_client()?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| AppError::Update(format!("Failed to download update: {e}")))?;

    if !resp.status().is_success() {
        return Err(AppError::Update(format!(
            "Update download failed (HTTP {}).",
            resp.status().as_u16()
        )));
    }

    let total_bytes = resp
        .content_length()
        .filter(|&len| len > 0)
        .or_else(|| (fallback_size > 0).then_some(fallback_size));

    emit_progress(
        app,
        "started",
        0,
        total_bytes,
        total_bytes.map(|_| 0.0),
    );

    let mut file = File::create(dest_path)
        .map_err(|e| AppError::Update(format!("Failed to create temporary update file: {e}")))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    let mut stream = resp.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res
            .map_err(|e| AppError::Update(format!("Download interrupted: {e}")))?;
        file.write_all(&chunk)
            .map_err(|e| AppError::Update(format!("Failed to write update file: {e}")))?;
        hasher.update(&chunk);
        downloaded = downloaded.saturating_add(chunk.len() as u64);

        if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            let fraction = total_bytes
                .filter(|&t| t > 0)
                .map(|t| (downloaded as f64 / t as f64).clamp(0.0, 1.0));
            emit_progress(app, "progress", downloaded, total_bytes, fraction);
            last_emit = Instant::now();
        }
    }

    file.flush()
        .map_err(|e| AppError::Update(format!("Failed to flush update file: {e}")))?;
    drop(file);

    emit_progress(app, "finished", downloaded, total_bytes, Some(1.0));

    if let Some(expected) = expected_sha256 {
        let actual = encode_hex_lower(&hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(AppError::Update(
                "Downloaded update failed SHA-256 checksum verification.".into(),
            ));
        }
    }

    Ok(())
}

pub async fn install_github_release_update(
    asset: GitHubReleaseAssetInfo,
    app: AppHandle,
) -> Result<InstallUpdateOutcome, AppError> {
    let _guard = InstallGuard::acquire()?;

    let url = validate_download_url(&asset.download_url)?;
    let filename = sanitize_asset_filename(&asset.name)?.to_string();
    let expected_sha256 = match asset.sha256.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
                Some(trimmed.to_ascii_lowercase())
            } else {
                parse_sha256_digest(Some(trimmed))
            }
        }
        None => None,
    };

    if asset.sha256.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_some()
        && expected_sha256.is_none()
    {
        return Err(AppError::Update("Invalid SHA-256 checksum metadata.".into()));
    }

    let staging_dir = std::env::temp_dir()
        .join("ultra-ftp-updates")
        .join(Uuid::new_v4().to_string());
    fs::create_dir_all(&staging_dir)
        .map_err(|e| AppError::Update(format!("Failed to create staging directory: {e}")))?;

    let asset_path = staging_dir.join(&filename);
    if let Err(err) = download_asset_to_staging(
        &app,
        url,
        &asset_path,
        asset.size,
        expected_sha256.as_deref(),
    )
    .await
    {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    emit_progress(&app, "installing", asset.size, Some(asset.size), Some(1.0));

    let install_result =
        install_downloaded_asset(asset.install_kind, &asset_path, &staging_dir, &app).await;

    match install_result {
        Ok(outcome) => Ok(outcome),
        Err(err) => {
            let _ = fs::remove_dir_all(&staging_dir);
            Err(err)
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn strip_linux_deleted_suffix(path: &Path) -> PathBuf {
    if let Some(raw) = path.to_str() {
        if let Some(stripped) = raw.strip_suffix(" (deleted)") {
            return PathBuf::from(stripped);
        }
    }
    path.to_path_buf()
}

#[cfg(target_os = "linux")]
fn resolve_linux_relaunch_exe(captured: Option<PathBuf>) -> PathBuf {
    if let Some(path) = captured {
        let cleaned = strip_linux_deleted_suffix(&path);
        if cleaned.exists() {
            return cleaned;
        }
    }
    for candidate in ["/usr/bin/ultra-ftp", "/usr/local/bin/ultra-ftp"] {
        let path = PathBuf::from(candidate);
        if path.exists() {
            return path;
        }
    }
    PathBuf::from("ultra-ftp")
}

#[cfg(target_os = "linux")]
fn schedule_relaunch_and_exit(app: &AppHandle, target_exe: PathBuf) -> Result<(), AppError> {
    std::process::Command::new(&target_exe)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| {
            AppError::Update(format!(
                "Update installed, but failed to relaunch '{}': {e}",
                target_exe.display()
            ))
        })?;

    emit_progress(app, "restarting", 1, Some(1), Some(1.0));
    let app_clone = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        app_clone.exit(0);
    });
    Ok(())
}

#[cfg(target_os = "linux")]
async fn install_downloaded_asset(
    kind: InstallKind,
    asset_path: &Path,
    staging_dir: &Path,
    app: &AppHandle,
) -> Result<InstallUpdateOutcome, AppError> {
    use std::os::unix::fs::PermissionsExt;

    match kind {
        InstallKind::AppImage => {
            let appimage_env = std::env::var_os("APPIMAGE")
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    AppError::Update(
                        "Cannot replace AppImage because APPIMAGE environment variable is not set."
                            .into(),
                    )
                })?;
            let target = PathBuf::from(appimage_env);
            let parent = target.parent().ok_or_else(|| {
                AppError::Update("Invalid AppImage path (missing parent directory).".into())
            })?;
            let staged_next = parent.join(format!(
                ".{}.new-{}",
                target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("UltraFTP.AppImage"),
                Uuid::new_v4()
            ));

            if fs::rename(asset_path, &staged_next).is_err() {
                fs::copy(asset_path, &staged_next).map_err(|e| {
                    AppError::Update(format!("Failed to stage AppImage update: {e}"))
                })?;
                let _ = fs::remove_file(asset_path);
            }

            let mut perms = fs::metadata(&staged_next)
                .map_err(|e| AppError::Update(format!("Failed to read AppImage metadata: {e}")))?
                .permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&staged_next, perms).map_err(|e| {
                let _ = fs::remove_file(&staged_next);
                AppError::Update(format!("Failed to mark updated AppImage executable: {e}"))
            })?;

            fs::rename(&staged_next, &target).map_err(|e| {
                let _ = fs::remove_file(&staged_next);
                AppError::Update(format!("Failed to replace AppImage: {e}"))
            })?;

            let _ = fs::remove_dir_all(staging_dir);
            schedule_relaunch_and_exit(app, target)?;

            Ok(InstallUpdateOutcome {
                relaunching: true,
                launched_external: false,
                message: "Update installed. Restarting UltraFTP…".into(),
            })
        }
        InstallKind::Deb | InstallKind::Rpm => {
            let exe_before_install = std::env::current_exe().ok();
            let pkg_path = asset_path.to_path_buf();
            let status_res = tokio::task::spawn_blocking(move || {
                let mut cmd = std::process::Command::new("pkexec");
                match kind {
                    InstallKind::Deb => {
                        if Path::new("/usr/bin/apt-get").exists()
                            || Path::new("/bin/apt-get").exists()
                        {
                            cmd.args(["apt-get", "install", "-y", "--allow-downgrades"]);
                        } else {
                            cmd.args(["dpkg", "-i"]);
                        }
                    }
                    InstallKind::Rpm => {
                        if Path::new("/usr/bin/dnf").exists() || Path::new("/bin/dnf").exists() {
                            cmd.args(["dnf", "install", "-y"]);
                        } else {
                            cmd.args(["rpm", "-Uvh", "--force"]);
                        }
                    }
                    _ => unreachable!(),
                }
                cmd.arg(&pkg_path).output()
            })
            .await
            .map_err(|e| AppError::Update(format!("Installer task failed: {e}")))?;

            match status_res {
                Ok(output) => {
                    let code = output.status.code();
                    if output.status.success() {
                        let _ = fs::remove_dir_all(staging_dir);
                        let exe = resolve_linux_relaunch_exe(exe_before_install);
                        schedule_relaunch_and_exit(app, exe)?;
                        Ok(InstallUpdateOutcome {
                            relaunching: true,
                            launched_external: false,
                            message: "Update installed. Restarting UltraFTP…".into(),
                        })
                    } else if code == Some(126) || code == Some(127) {
                        Err(AppError::Update("Update installation was cancelled.".into()))
                    } else {
                        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                        let detail = if stderr.is_empty() {
                            format!("exit code {}", code.unwrap_or(-1))
                        } else {
                            stderr
                        };
                        Err(AppError::Update(format!("Package installation failed: {detail}")))
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    let _ = std::process::Command::new("xdg-open")
                        .arg(asset_path)
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .spawn()
                        .map_err(|open_err| {
                            AppError::Update(format!(
                                "pkexec is unavailable and failed to open installer: {open_err}"
                            ))
                        })?;
                    Ok(InstallUpdateOutcome {
                        relaunching: false,
                        launched_external: true,
                        message: "Opened downloaded package installer.".into(),
                    })
                }
                Err(e) => Err(AppError::Update(format!(
                    "Failed to launch package installer: {e}"
                ))),
            }
        }
        other => Err(AppError::Update(format!(
            "Unsupported installer type on Linux: {other:?}"
        ))),
    }
}

#[cfg(target_os = "windows")]
async fn install_downloaded_asset(
    kind: InstallKind,
    asset_path: &Path,
    staging_dir: &Path,
    app: &AppHandle,
) -> Result<InstallUpdateOutcome, AppError> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let exe = std::env::current_exe().map_err(|e| {
        AppError::Update(format!("Failed to locate current executable: {e}"))
    })?;
    let installer_cmd = match kind {
        InstallKind::Nsis => format!("\"{}\" /S", asset_path.display()),
        InstallKind::Msi => format!(
            "msiexec /i \"{}\" /passive /norestart",
            asset_path.display()
        ),
        other => {
            return Err(AppError::Update(format!(
                "Unsupported installer type on Windows: {other:?}"
            )))
        }
    };

    let script_path = std::env::temp_dir()
        .join("ultra-ftp-updates")
        .join(format!("apply-update-{}.cmd", Uuid::new_v4()));
    let script_content = format!(
        "@echo off\r\n\
         ping -n 3 127.0.0.1 >nul\r\n\
         {installer_cmd}\r\n\
         start \"\" \"{}\"\r\n\
         rmdir /s /q \"{}\" >nul 2>&1\r\n\
         del \"%~f0\" >nul 2>&1\r\n",
        exe.display(),
        staging_dir.display()
    );
    fs::write(&script_path, script_content)
        .map_err(|e| AppError::Update(format!("Failed to write update helper script: {e}")))?;

    std::process::Command::new("cmd.exe")
        .args(["/C", &script_path.to_string_lossy()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| AppError::Update(format!("Failed to start Windows updater: {e}")))?;

    emit_progress(app, "restarting", 1, Some(1), Some(1.0));
    let app_clone = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        app_clone.exit(0);
    });

    Ok(InstallUpdateOutcome {
        relaunching: true,
        launched_external: false,
        message: "Installing update and restarting UltraFTP…".into(),
    })
}

#[cfg(target_os = "macos")]
async fn install_downloaded_asset(
    kind: InstallKind,
    asset_path: &Path,
    staging_dir: &Path,
    app: &AppHandle,
) -> Result<InstallUpdateOutcome, AppError> {
    match kind {
        InstallKind::MacosAppTar => {
            let exe = std::env::current_exe().map_err(|e| {
                AppError::Update(format!("Failed to locate current executable: {e}"))
            })?;
            let target_app = find_enclosing_macos_app_bundle(&exe).ok_or_else(|| {
                AppError::Update("Could not locate enclosing .app bundle.".into())
            })?;
            let extract_dir = staging_dir.join("extracted");
            fs::create_dir_all(&extract_dir).map_err(|e| {
                AppError::Update(format!("Failed to create extraction directory: {e}"))
            })?;

            let tar_path = asset_path.to_path_buf();
            let extract_clone = extract_dir.clone();
            let tar_output = tokio::task::spawn_blocking(move || {
                std::process::Command::new("tar")
                    .args(["-xzf"])
                    .arg(&tar_path)
                    .arg("-C")
                    .arg(&extract_clone)
                    .output()
            })
            .await
            .map_err(|e| AppError::Update(format!("Extraction task failed: {e}")))?
            .map_err(|e| AppError::Update(format!("Failed to run tar: {e}")))?;

            if !tar_output.status.success() {
                let stderr = String::from_utf8_lossy(&tar_output.stderr).trim().to_string();
                return Err(AppError::Update(format!(
                    "Failed to extract update archive: {stderr}"
                )));
            }

            let new_app = fs::read_dir(&extract_dir)
                .map_err(|e| AppError::Update(format!("Failed to inspect extracted archive: {e}")))?
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .find(|p| {
                    p.is_dir()
                        && p.extension()
                            .and_then(|e| e.to_str())
                            .map(|e| e.eq_ignore_ascii_case("app"))
                            .unwrap_or(false)
                })
                .ok_or_else(|| {
                    AppError::Update("Extracted archive did not contain an .app bundle.".into())
                })?;

            let backup_app = target_app.with_extension("app.bak");
            if backup_app.exists() {
                let _ = fs::remove_dir_all(&backup_app);
            }

            fs::rename(&target_app, &backup_app).map_err(|e| {
                AppError::Update(format!("Failed to back up current .app bundle: {e}"))
            })?;

            if let Err(err) = fs::rename(&new_app, &target_app) {
                let _ = fs::rename(&backup_app, &target_app);
                return Err(AppError::Update(format!(
                    "Failed to move new .app bundle into place: {err}"
                )));
            }

            let _ = fs::remove_dir_all(&backup_app);
            let _ = fs::remove_dir_all(staging_dir);

            std::process::Command::new("sh")
                .args([
                    "-c",
                    "sleep 0.6 && open -n \"$1\"",
                    "_",
                    &target_app.to_string_lossy(),
                ])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| {
                    AppError::Update(format!("Update installed, but failed to relaunch: {e}"))
                })?;

            emit_progress(app, "restarting", 1, Some(1), Some(1.0));
            let app_clone = app.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                app_clone.exit(0);
            });

            Ok(InstallUpdateOutcome {
                relaunching: true,
                launched_external: false,
                message: "Update installed. Restarting UltraFTP…".into(),
            })
        }
        InstallKind::Dmg => {
            std::process::Command::new("open")
                .arg(asset_path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| AppError::Update(format!("Failed to open DMG installer: {e}")))?;

            Ok(InstallUpdateOutcome {
                relaunching: false,
                launched_external: true,
                message: "Opened downloaded disk image installer.".into(),
            })
        }
        other => Err(AppError::Update(format!(
            "Unsupported installer type on macOS: {other:?}"
        ))),
    }
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
async fn install_downloaded_asset(
    _kind: InstallKind,
    _asset_path: &Path,
    _staging_dir: &Path,
    _app: &AppHandle,
) -> Result<InstallUpdateOutcome, AppError> {
    Err(AppError::Update(
        "Automatic update installation is not supported on this platform.".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_assets() -> Vec<RawGitHubAsset> {
        let names = [
            "UltraFTP-0.3.0-1.aarch64.rpm",
            "UltraFTP-0.3.0-1.x86_64.rpm",
            "UltraFTP_0.3.0_aarch64.AppImage",
            "UltraFTP_0.3.0_aarch64.dmg",
            "UltraFTP_0.3.0_amd64.AppImage",
            "UltraFTP_0.3.0_amd64.deb",
            "UltraFTP_0.3.0_arm64-setup.exe",
            "UltraFTP_0.3.0_arm64.deb",
            "UltraFTP_0.3.0_x64-setup.exe",
            "UltraFTP_0.3.0_x64.dmg",
            "UltraFTP_0.3.0_x64_en-US.msi",
            "UltraFTP_aarch64.app.tar.gz",
            "UltraFTP_x64.app.tar.gz",
        ];
        names
            .iter()
            .map(|name| RawGitHubAsset {
                name: (*name).to_string(),
                browser_download_url: format!(
                    "https://github.com/jtstogner/ultra_ftp/releases/download/v0.3.0/{name}"
                ),
                size: 1234,
                digest: Some(
                    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
                        .to_string(),
                ),
            })
            .collect()
    }

    #[test]
    fn select_best_asset_covers_all_platforms_and_preferences() {
        let assets = sample_assets();

        assert_eq!(
            select_best_asset(&assets, "linux", "x86_64", Some(InstallKind::AppImage))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_amd64.AppImage"
        );
        assert_eq!(
            select_best_asset(&assets, "linux", "x86_64", Some(InstallKind::Deb))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_amd64.deb"
        );
        assert_eq!(
            select_best_asset(&assets, "linux", "x86_64", Some(InstallKind::Rpm))
                .unwrap()
                .name,
            "UltraFTP-0.3.0-1.x86_64.rpm"
        );
        assert_eq!(
            select_best_asset(&assets, "linux", "aarch64", Some(InstallKind::AppImage))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_aarch64.AppImage"
        );
        assert_eq!(
            select_best_asset(&assets, "linux", "aarch64", Some(InstallKind::Deb))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_arm64.deb"
        );
        assert_eq!(
            select_best_asset(&assets, "linux", "aarch64", Some(InstallKind::Rpm))
                .unwrap()
                .name,
            "UltraFTP-0.3.0-1.aarch64.rpm"
        );

        assert_eq!(
            select_best_asset(&assets, "windows", "x86_64", Some(InstallKind::Nsis))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_x64-setup.exe"
        );
        assert_eq!(
            select_best_asset(&assets, "windows", "x86_64", Some(InstallKind::Msi))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_x64_en-US.msi"
        );
        assert_eq!(
            select_best_asset(&assets, "windows", "aarch64", Some(InstallKind::Nsis))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_arm64-setup.exe"
        );

        assert_eq!(
            select_best_asset(&assets, "macos", "aarch64", Some(InstallKind::MacosAppTar))
                .unwrap()
                .name,
            "UltraFTP_aarch64.app.tar.gz"
        );
        assert_eq!(
            select_best_asset(&assets, "macos", "aarch64", Some(InstallKind::Dmg))
                .unwrap()
                .name,
            "UltraFTP_0.3.0_aarch64.dmg"
        );
        assert_eq!(
            select_best_asset(&assets, "macos", "x86_64", Some(InstallKind::MacosAppTar))
                .unwrap()
                .name,
            "UltraFTP_x64.app.tar.gz"
        );
        assert_eq!(
            select_best_asset(&assets, "macos", "x86_64", None)
                .unwrap()
                .name,
            "UltraFTP_0.3.0_x64.dmg"
        );
    }

    #[test]
    fn validate_download_url_and_redirects_enforce_allowlist() {
        assert!(validate_download_url(
            "https://github.com/jtstogner/ultra_ftp/releases/download/v0.3.0/UltraFTP_0.3.0_amd64.deb"
        )
        .is_ok());
        assert!(validate_download_url(
            "http://github.com/jtstogner/ultra_ftp/releases/download/v0.3.0/UltraFTP_0.3.0_amd64.deb"
        )
        .is_err());
        assert!(validate_download_url(
            "https://evil.example/jtstogner/ultra_ftp/releases/download/v0.3.0/a.deb"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com/other/repo/releases/download/v0.3.0/a.deb"
        )
        .is_err());

        assert!(is_allowed_redirect_url(
            &Url::parse("https://objects.githubusercontent.com/some/path").unwrap()
        ));
        assert!(is_allowed_redirect_url(
            &Url::parse("https://release-assets.githubusercontent.com/some/path").unwrap()
        ));
        assert!(!is_allowed_redirect_url(
            &Url::parse("http://objects.githubusercontent.com/some/path").unwrap()
        ));
        assert!(!is_allowed_redirect_url(
            &Url::parse("https://attacker.example/file").unwrap()
        ));
    }

    #[test]
    fn sha256_parsing_and_nist_abc_vector_match() {
        let mut hasher = Sha256::new();
        hasher.update(b"abc");
        let hex = encode_hex_lower(&hasher.finalize());
        assert_eq!(
            hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        assert_eq!(
            parse_sha256_digest(Some(
                "sha256:BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD"
            )),
            Some(hex)
        );
        assert_eq!(parse_sha256_digest(Some("md5:1234")), None);
        assert_eq!(parse_sha256_digest(Some("sha256:too-short")), None);
        assert_eq!(parse_sha256_digest(None), None);
    }

    #[test]
    fn sanitize_asset_filename_rejects_traversal_and_separators() {
        assert_eq!(
            sanitize_asset_filename("UltraFTP_0.3.0_amd64.deb").unwrap(),
            "UltraFTP_0.3.0_amd64.deb"
        );
        assert!(sanitize_asset_filename("").is_err());
        assert!(sanitize_asset_filename("../evil.deb").is_err());
        assert!(sanitize_asset_filename("dir/file.deb").is_err());
        assert!(sanitize_asset_filename("dir\\file.exe").is_err());
        assert!(sanitize_asset_filename("bad\0name.deb").is_err());
    }

    #[test]
    fn find_enclosing_macos_app_bundle_resolves_contents_macos_binary() {
        let exe = Path::new("/Applications/UltraFTP.app/Contents/MacOS/ultra-ftp");
        assert_eq!(
            find_enclosing_macos_app_bundle(exe),
            Some(PathBuf::from("/Applications/UltraFTP.app"))
        );
        assert_eq!(
            find_enclosing_macos_app_bundle(Path::new("/usr/bin/ultra-ftp")),
            None
        );
    }

    #[test]
    fn strip_linux_deleted_suffix_handles_replaced_binary_path() {
        assert_eq!(
            strip_linux_deleted_suffix(Path::new("/usr/bin/ultra-ftp (deleted)")),
            PathBuf::from("/usr/bin/ultra-ftp")
        );
        assert_eq!(
            strip_linux_deleted_suffix(Path::new("/usr/bin/ultra-ftp")),
            PathBuf::from("/usr/bin/ultra-ftp")
        );
    }
}
