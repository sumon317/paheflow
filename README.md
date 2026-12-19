<p align="center">
  <img src="static/icon.png" width="112" height="112" alt="PaheFlow Icon" />
</p>

<h1 align="center">PaheFlow</h1>

<p align="center">
  <strong>Fast, lightweight AnimePahe stream extractor and concurrent downloader for Android, Windows &amp; Linux.</strong>
</p>

<p align="center">
  <a href="https://sumon317.github.io/paheflow/"><strong>Website</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="https://github.com/sumon317/paheflow/releases/latest"><strong>Download</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#screenshots"><strong>Screenshots</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#getting-started"><strong>Getting Started</strong></a>
</p>

<p align="center">
  <a href="https://github.com/sumon317/paheflow/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/sumon317/paheflow/ci.yml?style=flat-square&label=CI&labelColor=14171D&logo=github"></a>
  <a href="https://github.com/sumon317/paheflow/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/sumon317/paheflow?style=flat-square&label=release&labelColor=14171D&color=1F5BB0"></a>
  <a href="https://github.com/sumon317/paheflow/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/sumon317/paheflow/total?style=flat-square&label=downloads&labelColor=14171D&color=1F5BB0"></a>
  <img alt="Android 8+" src="https://img.shields.io/badge/Android-8%2B-1E6B6B?style=flat-square&labelColor=14171D&logo=android&logoColor=white">
  <img alt="Core: Rust + Tauri 2" src="https://img.shields.io/badge/core-Rust%20%C2%B7%20Tauri%202-DEA584?style=flat-square&labelColor=14171D&logo=rust&logoColor=white">
  <img alt="UI: React 19 + Vite" src="https://img.shields.io/badge/UI-React%2019%20%2B%20Vite-61DAFB?style=flat-square&labelColor=14171D&logo=react&logoColor=white">
  <a href="LICENSE"><img alt="Licence: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-E8EAF0?style=flat-square&labelColor=14171D"></a>
</p>

<p align="center">
  <a href="https://github.com/sumon317/paheflow/releases"><img src="https://raw.githubusercontent.com/machiav3lli/oandbackupx/034b226cea5c1b30eb4f6a6f313e4dadcbb0ece4/badge_github.png" alt="Get PaheFlow from GitHub" height="56"></a>
  <a href="https://apps.obtainium.imranr.dev/redirect?r=obtainium://add/https://github.com/sumon317/paheflow"><img src="https://raw.githubusercontent.com/ImranR98/Obtainium/main/assets/graphics/badge_obtainium.png" alt="Get it on Obtainium" height="56"></a>
  <a href="https://rookieenough.github.io/Orion-Data/app/?id=paheflow"><img src="static/orion.svg" alt="Get PaheFlow on Orion Store" height="56"></a>
  <a href="https://sumon317.github.io/paheflow/"><img src="static/website.svg" alt="Visit the Website" height="56"></a>
</p>

<p align="center"><sub>Android APK &middot; Windows installer &middot; Linux build &mdash; all on <a href="https://github.com/sumon317/paheflow/releases">GitHub Releases</a></sub></p>

---

## Overview

**PaheFlow** is a modern, high-performance batch downloader built specifically for AnimePahe. It pairs a native **Rust core** (Tokio, Axum, Reqwest) with a **React 19 + Vite + Tailwind CSS** interface, packaged by **Tauri v2** for Android, Windows and Linux. A TypeScript/Express server mirrors the same API for browser-based development and contract-parity tests.

Whether running as an APK on your phone or as a desktop app, PaheFlow removes the friction from streaming and downloading: it handles Cloudflare challenges, extracts HLS playlists directly, and streams concurrent fragments with hardware-accelerated AES-128 decryption.

> **Disclaimer:** This project is not affiliated with AnimePahe. This project and its owner are not responsible for anything.

---

## Screenshots

<p align="center">
  <img src="docs/screenshots/screenshot-01.jpg" width="220" alt="PaheFlow screenshot 1" />
  <img src="docs/screenshots/screenshot-02.jpg" width="220" alt="PaheFlow screenshot 2" />
  <img src="docs/screenshots/screenshot-03.jpg" width="220" alt="PaheFlow screenshot 3" />
  <img src="docs/screenshots/screenshot-04.jpg" width="220" alt="PaheFlow screenshot 4" />
  <img src="docs/screenshots/screenshot-05.jpg" width="220" alt="PaheFlow screenshot 5" />
  <img src="docs/screenshots/screenshot-06.jpg" width="220" alt="PaheFlow screenshot 6" />
  <img src="docs/screenshots/screenshot-07.jpg" width="220" alt="PaheFlow screenshot 7" />
  <img src="docs/screenshots/screenshot-08.jpg" width="220" alt="PaheFlow screenshot 8" />
  <img src="docs/screenshots/screenshot-09.jpg" width="220" alt="PaheFlow screenshot 9" />
  <img src="docs/screenshots/screenshot-10.jpg" width="220" alt="PaheFlow screenshot 10" />
  <img src="docs/screenshots/screenshot-11.jpg" width="220" alt="PaheFlow screenshot 11" />
  <img src="docs/screenshots/screenshot-12.jpg" width="220" alt="PaheFlow screenshot 12" />
  <img src="docs/screenshots/screenshot-13.jpg" width="220" alt="PaheFlow screenshot 13" />
</p>

---

## Key Features

- ⚡ **High-Speed Multi-Fragment Downloader**: 1–64 concurrent HLS segment streams with automated chunk retries, exponential backoff, rate-limit throttling, and seamless MP4 remuxing.
- 🚀 **Concurrent Episode Downloads**: Download several episodes of the same anime in parallel (configurable via `concurrent_episodes`).
- 📱 **Native Android Application** (arm64-v8a):
  - WebView UI bridged to the high-performance Rust core.
  - **In-App Cloudflare Verification**: Opens AnimePahe inside the app's WebView solver. The captured `cf_clearance` is only saved after the WebView itself can reach the AnimePahe API, so half-finished challenge cookies are never stored.
  - **Scoped Storage Resilient**: Automated writeability probes fall back from `Download/PaheFlow` to app-specific external or sandbox storage, avoiding `os error 1` crashes on Android 11+.
  - In-app storage permission requests and status banners.
- 🦊 **Cloudflare Handling on Desktop**:
  - In-app **Firefox (Gecko)** verification window. Windows automatically downloads a portable Firefox runtime on first use if no Firefox-based browser is installed.
  - Automatic `cf_clearance` detection from local Firefox profiles.
  - TLS/HTTP2 impersonation through `curl-impersonate`.
- 🎧 **Audio & Resolution Filtering**:
  - Filter releases by audio language: **Sub**, **Dub**, or **All**.
  - Choose resolutions: 720p, 1080p, or 360p.
  - Real-time episode file sizes (MB/GB) on episode badges.
- 🎨 **Modern Responsive UI**:
  - Six colour themes: *Midnight* (default), *Daylight*, *Ink*, *Sepia*, *Nord*, and *Rose*.
  - Real-time Server-Sent Events (SSE) log stream, progress bars, download speed, and ETA.
  - One-tap episode range selectors (`1-12`, `13-24`, select all, invert).
- 🛡️ **Robust Networking & Security**:
  - Loopback-only binding (`127.0.0.1`), strict `Host` header enforcement against DNS rebinding, and per-session token authorization (`X-App-Token`).
  - Smart DNS resolution with IPv4/IPv6 fallbacks for AnimePahe and video CDNs.
- 📚 **Library & File Manager**: Built-in video library with safe deletion guards, folder organization, and direct playback launching.
- 📊 **Download Statistics**: Persistent per-anime/episode download counters and sizes.
- 📥 **Download Queue**:
  - Queue anime from Browse (whole series) or the current episode selection from the Episodes tab.
  - A background pump downloads queued anime one after another; the queue pauses on manual stop or repeated failures and resumes from the Queue tab.
  - Persists across restarts in `queue.json`.

---

## Architecture

```
                  ┌───────────────────────────────────────────┐
                  │          PaheFlow UI (React 19)           │
                  │     Vite · Tailwind · SSE · REST          │
                  └──────────────────┬────────────────────────┘
                                     │ HTTP / SSE
                                     ▼
┌─────────────────────────────────────────────────────────────┐
│                    Rust Native Core (src-tauri)             │
│  ┌───────────────────────┐       ┌───────────────────────┐  │
│  │   Axum / Tokio API    │◄─────►│    Runner & Queue     │  │
│  └───────────────────────┘       └───────────┬───────────┘  │
│                                              ▼              │
│  ┌───────────────────────┐       ┌───────────────────────┐  │
│  │ AnimePahe / Kwik API  │       │  HLS Fragment Engine  │  │
│  │  & Cloudflare cookies │       │ (AES-128 In-Flight)   │  │
│  └───────────────────────┘       └───────────────────────┘  │
└───────────────┬──────────────────────────────┬──────────────┘
                │ Tauri IPC                    │ JNI
                ▼                              ▼
┌───────────────────────────────┐  ┌───────────────────────────┐
│  Tauri desktop shell          │  │  Kotlin Android app       │
│  Windows / Linux              │  │  WebView CF solver,       │
│                               │  │  storage bridge           │
└───────────────────────────────┘  └───────────────────────────┘
```

For browser-based development, `server.ts` (Express) mirrors the Rust API and serves the same React frontend; CI runs the API parity suite against both backends.

---

## Getting Started

### Android (APK)

1. Grab the latest `paheflow-vX.Y.Z-arm64-v8a.apk` from the Releases page or build from source below.
2. Install the APK on your device (Android 8.0+ / API 26+).
3. Grant storage permissions when prompted so downloads can be saved to `Download/PaheFlow`.
4. If Cloudflare is challenging requests, tap the in-app verification button, complete the challenge, and PaheFlow captures `cf_clearance` automatically once the session is verified.

**In-app updates:** the update checker downloads the latest APK to `Downloads/PaheFlow` and hands it to your file manager or package installer with an **Open with…** dialog. The app never installs anything itself, so it holds no install-packages permission.

> **Play Protect warning on install:** Google may show *"Harmful app blocked"* for sideloaded APKs with no verdict history. This is a heuristic false positive for new apps. Tap **Install anyway** if you trust the source, and verify the APK's SHA-256 against the checksum published with the release.

### Windows Desktop

Download the installer from Releases:

- `PaheFlow_X.Y.Z_x64-setup.exe` (NSIS)
- `PaheFlow_X.Y.Z_x64_en-US.msi` (WiX)

Or run from source with the bundled PowerShell helpers:

```powershell
# Check/install dependencies (ffmpeg, curl-impersonate, Rust, optional mpv)
.\requirements.ps1

# Build if needed and launch in the native Tauri window
.\paheflow.ps1
```

`paheflow.ps1 -Port 8765 -NoBrowser` runs the server only, without opening a browser.

### Linux / Development

Prerequisites: **Node.js 22+**, **npm**, **Rust stable**, and the usual Tauri Linux packages (`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libssl-dev`, `pkg-config`).

```bash
npm ci

# Browser UI + TypeScript backend on http://localhost:3000
npm run dev

# Native Tauri desktop shell (Rust backend)
npm run tauri:dev
```

---

## Configuration & Storage

Settings are saved in `config.json` (created with restricted `0600` permissions):

```json
{
  "cf": "cf_clearance_cookie_value",
  "ua": "Mozilla/5.0 ...",
  "concurrent_fragments": 8,
  "concurrent_episodes": 2,
  "download_dir": "/path/to/downloads"
}
```

The download queue is stored next to it in `queue.json`; remove it to reset the queue.

### Storage Fallback Hierarchy (Android)

On Android 11+, Scoped Storage can prevent arbitrary file creation under `/storage/emulated/0/Download`. PaheFlow uses a 3-tier fallback:

1. **Primary**: `/storage/emulated/0/Download/PaheFlow` (standard Downloads folder).
2. **App-Specific External**: `/storage/emulated/0/Android/data/com.animepahe.paheflow/files/Download` (visible to file managers, unrestricted writes).
3. **App Sandbox**: internal app data directory.

### Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PORT` / `ANIMEPAHE_GUI_PORT` | Port for the local HTTP server | `3000` (TS dev server), `3001` (headless Rust server) |
| `ANIMEPAHE_GUI_HOST` | Bind host for the TS dev server | `0.0.0.0` |
| `ANIMEPAHE_GUI_NO_BROWSER` | Set to `1` to prevent auto-opening a browser | `0` |
| `ANIMEPAHE_GUI_RESOURCES` | Path to static assets (`static/`, `anime.list`, frontend dist) | Current dir / app dir |
| `ANIMEPAHE_GUI_DATA_DIR` | Path for writable cache and `config.json` | Local app directory |

---

## Building from Source

### Prerequisites

- **Node.js 22+** and npm
- **Rust stable** (`rustup`)
- **Tauri v2 system dependencies** for your platform
- For Android: **Java 17**, Android SDK 35, NDK 26.3, and the `aarch64-linux-android` Rust target

### Frontend

```bash
npm ci
npm run build   # vite build && tsc --noEmit
```

### Desktop App (Tauri)

```bash
npm run tauri:dev

# Windows installers (NSIS + MSI)
npm run dist:win
```

Windows builds bundle only `curl-impersonate.exe` into `src-tauri/bin/` via `scripts/ensure-windows-deps.mjs` (MP4 muxing is built in natively, and a portable Firefox runtime is downloaded on first use if no Firefox-based browser is installed).

### Android APK

```bash
rustup target add aarch64-linux-android

# Generate the Android project once
npm run tauri -- android init --ci --skip-targets-install

# Patch icons, cleartext loopback, R8 rules, WebView solver, etc.
node scripts/configure-android-project.mjs

# Build a signed arm64-v8a APK (arm64-v8a only)
npm run tauri -- android build --apk --split-per-abi --target aarch64 --ci
```

Signed release APKs are produced by `.github/workflows/release.yml`, and the Windows installers by `.github/workflows/windows-release.yml`.

---

## Testing & CI/CD

```bash
# TypeScript type-check and frontend build
npm run lint
npm run build

# API contract / TS-Rust parity tests
npm run test:parity

# Rust checks and unit tests
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --lib

# Run the parity suite against the headless Rust backend
cargo build --manifest-path src-tauri/Cargo.toml --bin paheflow_server
PARITY_BASE_URL=http://127.0.0.1:3001 npm run test:parity
```

GitHub Actions runs the full matrix on every push and pull request via `.github/workflows/ci.yml`, plus a Betterleaks secret scan over history and the working tree.

---

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)**. See the [LICENSE](LICENSE) file for the full text.

### Third-Party Attributions

- The legacy helper script `animepahe-dl.sh` is based on [KevCui/animepahe-dl](https://github.com/KevCui/animepahe-dl) and remains under its original WTFPL license.
