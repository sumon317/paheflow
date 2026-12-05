//! Pure-Rust PaheFlow backend core and Tauri v2 entry point shared across
//! desktop (`src/main.rs`), Android (`#[tauri::mobile_entry_point]`), and the
//! headless parity server (`src/bin/paheflow_server.rs`).

#[cfg(target_os = "android")]
pub mod android;
pub mod api;
pub mod assets;
pub mod autocookie;
pub mod client;
pub mod config;
pub mod dns;
pub mod hls;
pub mod kwik;
pub mod library;
pub mod muxer;
pub mod runner;
pub mod server;
pub mod stream;
pub mod updater;

use crate::{client::HttpClient, runner::Runner, server::AppState};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use url::Url;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
const TARGET_CF_URL: &str = "https://animepahe.pw/";

#[cfg(not(any(target_os = "android", target_os = "ios")))]
const DESKTOP_BRIDGE_SCRIPT: &str = r#"
(function () {
  if (window.DesktopBridge) return;
  function invokeCmd(cmd, args) {
    if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function') {
      return window.__TAURI__.core.invoke(cmd, args || {});
    }
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
      return window.__TAURI_INTERNALS__.invoke(cmd, args || {});
    }
    return Promise.reject(new Error('Tauri IPC bridge unavailable'));
  }
  window.DesktopBridge = {
    platform: 'win32',
    engine: 'tauri',
    openVerificationWindow: function () {
      return invokeCmd('open_verification_window', { solverUa: navigator.userAgent || null });
    },
    pickFolder: function (currentPath) {
      return invokeCmd('pick_folder', { currentPath: currentPath || null });
    },
    openPath: function (targetPath) {
      return invokeCmd('open_path', { targetPath: targetPath || '' });
    },
    closeApp: function () {
      return invokeCmd('close_app');
    }
  };
})();
"#;

#[allow(dead_code)]
struct DesktopState {
    backend: Arc<AppState>,
    solver_profile_dir: PathBuf,
}

#[derive(Serialize)]
struct OpenSolverResult {
    opened: bool,
}

#[derive(Serialize)]
struct PickFolderResult {
    cancelled: bool,
    path: Option<String>,
}

#[derive(Serialize)]
struct OpenPathResult {
    ok: bool,
    error: Option<String>,
}

fn configure_runtime_paths(app: &AppHandle) -> PathBuf {
    if std::env::var_os("ANIMEPAHE_GUI_RESOURCES").is_none() {
        if let Ok(res_dir) = app.path().resource_dir() {
            let bundled = res_dir.join("app-bundle");
            if bundled.join("dist").join("client").join("index.html").is_file()
                || bundled.join("bin").join("curl-impersonate.exe").is_file()
            {
                std::env::set_var("ANIMEPAHE_GUI_RESOURCES", &bundled);
            }
        }
    }

    let app_data = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let data_dir = app_data.join("data");
    let _ = std::fs::create_dir_all(&data_dir);
    if std::env::var_os("ANIMEPAHE_GUI_DATA_DIR").is_none() {
        std::env::set_var("ANIMEPAHE_GUI_DATA_DIR", &data_dir);
    }

    let solver_profile = app_data.join("cf-solver-profile");
    let _ = std::fs::create_dir_all(&solver_profile);
    solver_profile
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn extract_cf_clearance_from_window(
    win: &tauri::WebviewWindow,
    target_url: &Url,
) -> Option<String> {
    if let Ok(cookies) = win.cookies_for_url(target_url.clone()) {
        if let Some(cf) = cookies
            .into_iter()
            .find(|c| c.name() == "cf_clearance" && c.value().trim().len() >= 10)
        {
            return Some(cf.value().trim().to_string());
        }
    }
    if let Ok(all_cookies) = win.cookies() {
        if let Some(cf) = all_cookies.into_iter().find(|c| {
            c.name() == "cf_clearance"
                && c.value().trim().len() >= 10
                && c.domain()
                    .map(|d| d.to_ascii_lowercase().contains("animepahe"))
                    .unwrap_or(true)
        }) {
            return Some(cf.value().trim().to_string());
        }
    }
    None
}

// IMPORTANT: Must be `async fn` — creating a WebviewWindow from a synchronous
// command on Windows deadlocks WebView2's COM STA message loop.
#[tauri::command]
async fn open_verification_window(
    app: AppHandle,
    state: State<'_, DesktopState>,
    solver_ua: Option<String>,
) -> Result<OpenSolverResult, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use crate::config::{read_config, write_config};

        if let Some(existing) = app.get_webview_window("cf-solver") {
            let _ = existing.set_focus();
            return Ok(OpenSolverResult { opened: true });
        }

        let prev_cf = read_config().cf.trim().to_string();
        let target_url = Url::parse(TARGET_CF_URL).map_err(|e| e.to_string())?;
        let solver_window =
            WebviewWindowBuilder::new(&app, "cf-solver", WebviewUrl::External(target_url.clone()))
                .title("Cloudflare Verification — PaheFlow")
                .inner_size(640.0, 740.0)
                .min_inner_size(420.0, 520.0)
                .data_directory(state.solver_profile_dir.clone())
                .center()
                .build()
                .map_err(|e| e.to_string())?;

        // Snapshot any stale cf_clearance already sitting in the persistent
        // profile so we wait for a fresh clearance instead of immediately
        // slamming the window shut with an expired cookie.
        let initial_solver_cf =
            extract_cf_clearance_from_window(&solver_window, &target_url).unwrap_or_default();

        let app_handle = app.clone();
        let backend = Arc::clone(&state.backend);

        tauri::async_runtime::spawn(async move {
            // Brief initial grace period for WebView2 to finish navigating.
            tokio::time::sleep(Duration::from_millis(1200)).await;
            for _ in 0..300 {
                let Some(win) = app_handle.get_webview_window("cf-solver") else {
                    break;
                };
                if let Some(cf_val) = extract_cf_clearance_from_window(&win, &target_url) {
                    let is_new = cf_val != initial_solver_cf
                        && (prev_cf.is_empty() || cf_val != prev_cf);
                    if is_new {
                        let mut cfg = read_config();
                        cfg.cf = cf_val;
                        if let Some(ref ua) = solver_ua {
                            let trimmed = ua.trim();
                            if !trimmed.is_empty() {
                                cfg.ua = trimmed.to_string();
                            }
                        }
                        if write_config(cfg).is_ok() {
                            backend.mark_credential_sync();
                            if let Some(main_win) = app_handle.get_webview_window("main") {
                                let _ = main_win.eval(
                                    "window.dispatchEvent(new Event('animepahe-cookie-synced'));",
                                );
                            }
                            let _ = win.close();
                            break;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(1200)).await;
            }
        });

        Ok(OpenSolverResult { opened: true })
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, solver_ua);
        Ok(OpenSolverResult { opened: false })
    }
}

#[tauri::command]
async fn pick_folder(current_path: Option<String>) -> PickFolderResult {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let mut dialog = rfd::FileDialog::new().set_title("Choose PaheFlow Download Folder");
            if let Some(cur) = current_path {
                let p = PathBuf::from(cur);
                if p.exists() {
                    dialog = dialog.set_directory(p);
                }
            }
            match dialog.pick_folder() {
                Some(folder) => PickFolderResult {
                    cancelled: false,
                    path: Some(folder.to_string_lossy().to_string()),
                },
                None => PickFolderResult {
                    cancelled: true,
                    path: None,
                },
            }
        })
        .await
        .unwrap_or(PickFolderResult {
            cancelled: true,
            path: None,
        })
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = current_path;
        PickFolderResult {
            cancelled: true,
            path: None,
        }
    }
}

#[tauri::command]
fn open_path(target_path: String) -> OpenPathResult {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::process::Command;

        let trimmed = target_path.trim();
        if trimmed.is_empty() {
            return OpenPathResult {
                ok: false,
                error: Some("Empty path".to_string()),
            };
        }

        #[cfg(target_os = "windows")]
        let status = Command::new("explorer").arg(trimmed).spawn();
        #[cfg(target_os = "macos")]
        let status = Command::new("open").arg(trimmed).spawn();
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        let status = Command::new("xdg-open").arg(trimmed).spawn();

        match status {
            Ok(_) => OpenPathResult {
                ok: true,
                error: None,
            },
            Err(e) => OpenPathResult {
                ok: false,
                error: Some(e.to_string()),
            },
        }
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = target_path;
        OpenPathResult {
            ok: false,
            error: Some("Opening local paths directly is not supported on mobile".to_string()),
        }
    }
}

#[tauri::command]
fn close_app(app: AppHandle) {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    app.exit(0);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let solver_profile_dir = configure_runtime_paths(&handle);

            let runner = Arc::new(Runner::new());
            let client = HttpClient::new();
            let backend_state = server::build_app_state(runner, client, None);
            let server_state = Arc::clone(&backend_state);

            let (port_tx, port_rx) = mpsc::channel::<Result<u16, String>>();

            // Run the pure-Rust Axum backend in-process on a dedicated Tokio runtime
            // (zero Node.js runtime or child processes required).
            std::thread::spawn(move || {
                let runtime = match tokio::runtime::Runtime::new() {
                    Ok(rt) => rt,
                    Err(err) => {
                        let _ = port_tx.send(Err(format!("Cannot create Tokio runtime: {err}")));
                        return;
                    }
                };

                runtime.block_on(async move {
                    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", 0)).await {
                        Ok(l) => l,
                        Err(err) => {
                            let _ =
                                port_tx.send(Err(format!("Failed to bind loopback port: {err}")));
                            return;
                        }
                    };
                    let port = match listener.local_addr() {
                        Ok(addr) => addr.port(),
                        Err(err) => {
                            let _ = port_tx.send(Err(format!("Cannot read bound port: {err}")));
                            return;
                        }
                    };
                    if port_tx.send(Ok(port)).is_err() {
                        return;
                    }
                    if let Err(err) =
                        server::serve_on_listener_with_state(listener, server_state).await
                    {
                        eprintln!("PaheFlow Rust backend error: {err}");
                    }
                });
            });

            let port = port_rx
                .recv_timeout(Duration::from_secs(10))
                .map_err(|_| "PaheFlow Rust backend did not start in time")?
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            app.manage(DesktopState {
                backend: backend_state,
                solver_profile_dir,
            });

            let local_url = Url::parse(&format!("http://127.0.0.1:{port}/"))?;

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(local_url))
                    .title("PaheFlow")
                    .inner_size(1280.0, 820.0)
                    .min_inner_size(960.0, 640.0)
                    .center()
                    .initialization_script(DESKTOP_BRIDGE_SCRIPT)
                    .build()?;
            }

            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(local_url)).build()?;
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_verification_window,
            pick_folder,
            open_path,
            close_app
        ])
        .run(tauri::generate_context!())
        .expect("Failed to run PaheFlow app");
}
