# UltraFTP

A fast, cross-platform desktop **SFTP / SCP** file transfer manager built with **Tauri v2**, **Rust**, and **React 19**.

![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-pure--async-CE422B?logo=rust&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Platforms](https://img.shields.io/badge/Platforms-Linux%20%7C%20macOS%20%7C%20Windows-555555)

![UltraFTP Dark Mode](docs/screenshots/main-dark.png)

## Features

- **Dual-Pane SFTP & SCP** — Browse local and remote files side-by-side with recursive folder uploads/downloads, permissions, sizes, timestamps, and live background updates in the remote pane (**Live / Paused** toggle).
- **Multi-Tab Connections** — Connect to multiple servers simultaneously in tabs and switch between them without disconnecting.
- **Fast Parallel Transfers** — Configure `1–16` concurrent transfers with adaptive SSH connection pooling in SCP mode, live speed & ETA, cancel, retry, SFTP resume, and conflict resolution (*Ask*, *Overwrite*, *Skip*, *Overwrite if Newer/Different*, *Resume*, with *Apply to all*).
- **Directory Compare & Sync** — Highlight differences between Local and Remote panes and sync selected changes (*Local → Remote*, *Remote → Local*, or *Bidirectional*).
- **Modern Browsing & Selection** — Sortable columns (`Name`, `Size`, `Modified`), clickable path breadcrumbs with Back/Forward history, quick filter (`Ctrl/Cmd+F`), hidden dotfiles toggle (`.*`), rubber-band box selection, and drag-and-drop between panes, into subfolders, or directly from your OS file manager.
- **Remote Server Tools** — Built-in **Permissions (`chmod`)** dialog, **Quick File Preview** (text/code/logs & images), remote **Compress / Extract** (`.tar.gz` / `.zip`), parallel **Multi-Delete** with progress bar, **Remote File Editing** (save watcher + upload prompt), and an integrated **SSH Terminal Drawer**.
- **SSH & Security** — Supports password, keyboard-interactive, SSH key (Ed25519 / RSA SHA-2), **SSH Agent**, **ProxyJump** bastion hosts, **`~/.ssh/config` import**, interactive `known_hosts` host-key verification (SHA-256 fingerprint prompt), and **AES-256-GCM** encrypted saved credentials backed by your OS keyring.
- **Cross-Platform Polish** — Resizable panes (persisted automatically, double-click to reset), **System / Light / Dark** themes, and custom app context menus.

## Quick Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `↑` / `↓` (`Shift+↑/↓`) | Move or extend selection |
| `Enter` | Open folder or transfer selected file |
| `Space` | Quick Preview selected file |
| `Backspace` / `Alt+↑` | Go to parent directory |
| `Ctrl/Cmd+F` | Filter current pane |
| `Ctrl/Cmd+A` | Select all items in pane |
| `F2` | Rename selected item |
| `F5` | Refresh current pane |
| `Delete` / `Cmd+Backspace` | Delete selected item(s) |
| `Tab` | Switch focus between Local and Remote panes |

## Screenshots

### Light Theme & Remote Editing

Connected via **SCP** with an active transfer queue and a remote config file (`nginx.site.conf`) open in the editor bar for quick save-and-upload.

![UltraFTP Light Mode](docs/screenshots/main-light.png)

### Connection Manager

Manage saved sites with SSH key, password, or SSH Agent authentication, ProxyJump, `~/.ssh/config` import, encrypted credential indicators, and one-click connect.

![UltraFTP Connection Manager](docs/screenshots/site-manager.png)

### Settings

Tune concurrent file transfers (`1–16`), set your default conflict policy, choose a remote file editor, and check for updates.

![UltraFTP Settings](docs/screenshots/settings.png)

## Downloads

Download the latest installer for your operating system from the **Releases** page:

| Platform | Architecture | Installers |
| --- | --- | --- |
| **Linux** | x64 & ARM64 (`aarch64`) | `.deb`, `.rpm`, `.AppImage` |
| **Windows** | x64 (`msi`, `exe`) & ARM64 (`aarch64`, `exe`) | `.msi`, `.exe` |
| **macOS** | Apple Silicon (`aarch64`) & Intel (`x86_64`) | `.dmg` |

## Getting Started (Build from Source)

### Prerequisites

- **Node.js** `20.19+` or `22.12+`
- **Rust** stable toolchain ([rustup.rs](https://rustup.rs))
- **Linux (Ubuntu / Debian)**:
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf \
    libssl-dev libgtk-3-dev libxdo-dev build-essential curl wget file
  ```
- **macOS**: Xcode Command Line Tools (`xcode-select --install`)
- **Windows**: Visual Studio Build Tools (C++ workload) and WebView2 Runtime

### Run & Build

```bash
# Install dependencies
npm install

# Run UltraFTP in development mode
npm run tauri dev

# Build a release installer for your current OS
npm run tauri build
```

For development checks:

```bash
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml
```

## Security

- Uses a pure-Rust SSH/SFTP/SCP backend (`russh` / `russh-sftp`) with no external `ssh` or `scp` binary required.
- Saved passwords and key passphrases are encrypted with **AES-256-GCM** using your OS keyring (with a `0600` local keyfile fallback on headless systems) and are never stored in plaintext or returned to the UI.
- In-memory session credentials are zeroized on disconnect, and unknown or changed server host keys prompt for explicit verification against `~/.ssh/known_hosts`.

> Screenshots in `docs/screenshots/` use fictional demo data (`acme-cloud.io`, `/home/alex/...`).
