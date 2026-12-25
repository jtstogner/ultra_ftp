# UltraFTP

A fast, cross-platform desktop **SFTP / SCP** file transfer manager built with **Tauri v2**, **Rust** (`russh` + `russh-sftp`), and **React 19 + TypeScript + Tailwind CSS v4**.

![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-pure--async-CE422B?logo=rust&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Platforms](https://img.shields.io/badge/Platforms-Linux%20%7C%20macOS%20%7C%20Windows-555555)

![UltraFTP Dark Mode](docs/screenshots/main-dark.png)

## Features

- **Dual-Pane SFTP & SCP** — Browse local and remote filesystems side-by-side with full recursive folder uploads and downloads, permissions, file sizes, and timestamps.
- **High-Concurrency Transfers & Adaptive SSH Pooling** — Configure `1–16` parallel file transfers (with parallel depth-grouped directory creation). In SCP mode, UltraFTP lazily pools SSH connections with per-connection channel caps and adaptive retry so high concurrency doesn't hit server `MaxSessions` limits.
- **Live Remote View** — Background auto-refresh keeps the remote pane up to date during transfers, deletions, and external server-side edits without spinner flashes or losing your selection, with a one-click **Live / Paused** toggle.
- **Drag-and-Drop & Marquee Selection** — Drag files and folders between panes, into subfolders, or directly from your OS file manager. Draw a rubber-band selection box across rows (with `Ctrl/Cmd` toggle, `Shift` union, and edge auto-scrolling), or use `Ctrl/Cmd+A`.
- **Parallel Multi-Delete with Progress** — Delete single or multiple files and folders at once via right-click menu, toolbar button, or `Delete` / `Cmd+Backspace`, backed by deduplicated parallel two-phase removal and a live progress bar.
- **Encrypted Connection Manager** — Save reusable SFTP/SCP profiles with default local/remote paths, group tags, and **AES-256-GCM** encrypted passwords and key passphrases backed by your OS keyring.
- **Remote File Editing** — Open any remote file in your default editor (VS Code, Cursor, Zed, Sublime Text, Notepad++, or system default). UltraFTP watches the temporary file for saves and prompts before uploading changes back to the server.
- **Resizable Panes & Theme Support** — Drag the vertical and horizontal splitters to resize the remote pane and transfer queue (persisted automatically, double-click to reset). Switch seamlessly between **System**, **Light**, and **Dark** themes.
- **Custom Context Menus** — Native browser context menus are disabled globally in favor of app-specific menus for files, folders, transfer queue items, and text inputs.

## Screenshots

### Light Theme & Remote Editing

Connected via **SCP** with an active transfer queue and a remote config file (`nginx.site.conf`) open in the editor bar for quick save-and-upload.

![UltraFTP Light Mode](docs/screenshots/main-light.png)

### Connection Manager

Manage saved sites with SSH key or password authentication, encrypted credential indicators, `known_hosts` strict checking, and one-click connect.

![UltraFTP Connection Manager](docs/screenshots/site-manager.png)

### Settings

Tune concurrent file transfers (`1–16`) and configure your preferred remote file editor command or executable.

![UltraFTP Settings](docs/screenshots/settings.png)

## Downloads

Prebuilt installers are produced by the [Release Build workflow](.github/workflows/release.yml) for:

| Platform | Architecture | Artifacts |
| --- | --- | --- |
| **Linux** | x64 (`ubuntu-22.04` / glibc 2.35+) | `.deb`, `.rpm`, `.AppImage` |
| **Windows** | x64 | `.msi`, NSIS `.exe` |
| **macOS** | Apple Silicon (`aarch64`) & Intel (`x86_64`) | `.dmg` |

- Trigger a manual cross-platform build anytime via **Actions → Release Build → Run workflow** to download installers as workflow artifacts.
- Push a version tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`) to create a draft GitHub Release with all platform installers attached.

## Development & Building from Source

### Prerequisites

- **Node.js** `20.19+` or `22.12+` (CI uses Node `22`)
- **Rust** stable toolchain (`rustup`)
- **Linux only** (Ubuntu / Debian):
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf \
    libssl-dev libgtk-3-dev libxdo-dev build-essential curl wget file
  ```
- **macOS**: Xcode Command Line Tools (`xcode-select --install`)
- **Windows**: Visual Studio Build Tools (C++ workload) and WebView2 Runtime

### Commands

```bash
# Install frontend dependencies
npm install

# Run the desktop app in development mode
npm run tauri dev

# Build frontend production bundle (tsc + vite)
npm run build

# Check & run Rust backend unit tests
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml

# Build native release installers for the current OS
npm run tauri build
```

## Architecture & Security

- **Backend (`src-tauri/src/`)**: Pure-Rust async SSH/SFTP/SCP client powered by `russh`, `russh-sftp`, and Tokio — no external `ssh` or `scp` binary required.
  - `ssh/` — SSH authentication (password, keyboard-interactive fallback, Ed25519/RSA SHA-2 keys), `known_hosts` host-key verification, SFTP subsystem, SCP protocol implementation, and adaptive SSH connection pooling.
  - `vault.rs` & `profiles.rs` — Credentials are encrypted with **AES-256-GCM** using profile-ID associated data (AAD), storing the vault key in the OS keyring (with a `0600` local keyfile fallback when headless). Plaintext secrets are never written to disk or sent back to the WebView, and in-memory session credentials are zeroized on disconnect.
  - `local_fs.rs` — Cross-platform directory listing, SSH key directory detection (`~/.ssh` / `%USERPROFILE%\.ssh`), drag-and-drop path inspection, and parallel two-phase deletion.
  - `remote_edit.rs` — Cross-platform editor launcher and debounced content-hash watcher emitting change prompts.
  - `transfer_limiter.rs` — Dynamic concurrency limiter shared across transfers, directory creation, and deletions.
- **Frontend (`src/`)**: React 19, TypeScript, Tailwind CSS v4, and Lucide icons with memoized file rows, coalesced progress event updates, direct-DOM marquee/splitter handling, and typed Tauri IPC wrappers (`src/api/tauri.ts`).

> Screenshots in `docs/screenshots/` are populated with fictional demo data (`acme-cloud.io`, `/home/alex/...`).
