//! App-managed Firefox (Gecko) verification window for Cloudflare clearance.
//!
//! AnimePahe + Cloudflare frequently reject Edge WebView2 / Chromium windows.
//! Instead of spawning a Chromium webview, PaheFlow launches a dedicated,
//! chromeless real Firefox (Gecko) window backed by an isolated solver profile,
//! watches its `cookies.sqlite` (+ WAL/SHM) in pure Rust, saves the fresh
//! `cf_clearance` + matching Firefox User-Agent automatically, and closes the
//! verification window as soon as clearance is captured.

use crate::server::AppState;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct FirefoxLaunchResult {
    pub launched: bool,
    pub browser: Option<String>,
    pub engine: &'static str,
    pub error: Option<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use super::FirefoxLaunchResult;
    use crate::autocookie::{
        detect_from_firefox, detect_from_profile_dir_with_fallback, read_major_from_binary,
    };
    use crate::config::{data_dir, read_config, resource_dir, write_config};
    use crate::server::AppState;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Duration;

    const TARGET_CF_URL: &str = "https://animepahe.pw/";

    static SOLVER_GENERATION: AtomicU64 = AtomicU64::new(0);
    static ACTIVE_CHILD: OnceLock<Mutex<Option<(u64, Child)>>> = OnceLock::new();

    fn child_slot() -> &'static Mutex<Option<(u64, Child)>> {
        ACTIVE_CHILD.get_or_init(|| Mutex::new(None))
    }

    pub fn solver_profile_dir() -> PathBuf {
        data_dir().join("firefox-solver-profile")
    }

    /// Locate a genuine Firefox / Gecko engine binary across bundled portable
    /// folders, standard OS install locations, Microsoft Store AppX packages,
    /// and `PATH`.
    pub fn find_firefox_binary() -> Option<(PathBuf, String)> {
        let mut candidates: Vec<(PathBuf, &'static str)> = Vec::new();

        // 1. Bundled or PaheFlow-managed portable Firefox
        let exe_name = if cfg!(target_os = "windows") {
            "firefox.exe"
        } else {
            "firefox"
        };
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                candidates.push((
                    exe_dir.join("app-bundle").join("firefox").join(exe_name),
                    "Firefox (Bundled)",
                ));
                candidates.push((exe_dir.join("firefox").join(exe_name), "Firefox (Bundled)"));
            }
        }
        let res = resource_dir();
        candidates.push((res.join("firefox").join(exe_name), "Firefox (Bundled)"));
        candidates.push((
            res.join("app-bundle").join("firefox").join(exe_name),
            "Firefox (Bundled)",
        ));

        #[cfg(target_os = "windows")]
        {
            if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
                let local_path = PathBuf::from(&local);
                candidates.push((
                    local_path.join("PaheFlow").join("firefox").join("firefox.exe"),
                    "Firefox (Portable)",
                ));
                candidates.push((
                    local_path
                        .join("Microsoft")
                        .join("WindowsApps")
                        .join("firefox.exe"),
                    "Firefox (Store)",
                ));
            }

            for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
                if let Some(base) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
                    let base = PathBuf::from(base);
                    for (rel, label) in [
                        (r"Mozilla Firefox\firefox.exe", "Firefox"),
                        (
                            r"Mozilla Firefox Developer Edition\firefox.exe",
                            "Firefox Developer Edition",
                        ),
                        (r"Firefox Nightly\firefox.exe", "Firefox Nightly"),
                        (r"LibreWolf\librewolf.exe", "LibreWolf"),
                        (r"Waterfox\waterfox.exe", "Waterfox"),
                        (r"Ablaze Floorp\floorp.exe", "Floorp"),
                        (r"Zen Browser\zen.exe", "Zen Browser"),
                    ] {
                        candidates.push((base.join(rel), label));
                    }
                }
            }
        }

        #[cfg(target_os = "macos")]
        {
            for (path, label) in [
                ("/Applications/Firefox.app/Contents/MacOS/firefox", "Firefox"),
                (
                    "/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox",
                    "Firefox Developer Edition",
                ),
                (
                    "/Applications/LibreWolf.app/Contents/MacOS/librewolf",
                    "LibreWolf",
                ),
                (
                    "/Applications/Waterfox.app/Contents/MacOS/waterfox",
                    "Waterfox",
                ),
                ("/Applications/Floorp.app/Contents/MacOS/floorp", "Floorp"),
                (
                    "/Applications/Zen Browser.app/Contents/MacOS/zen",
                    "Zen Browser",
                ),
            ] {
                candidates.push((PathBuf::from(path), label));
            }
        }

        for (path, label) in candidates {
            if path.is_file() {
                return Some((path, label.to_string()));
            }
        }

        for (bin, label) in [
            ("firefox", "Firefox"),
            ("firefox-esr", "Firefox ESR"),
            ("librewolf", "LibreWolf"),
            ("waterfox", "Waterfox"),
            ("floorp", "Floorp"),
            ("zen-browser", "Zen Browser"),
            ("zen", "Zen Browser"),
            ("mullvad-browser", "Mullvad Browser"),
        ] {
            if let Ok(path) = which::which(bin) {
                return Some((path, label.to_string()));
            }
        }

        None
    }

    fn prepare_solver_profile(profile_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(profile_dir).map_err(|e| format!("Failed creating solver profile: {e}"))?;
        let chrome_dir = profile_dir.join("chrome");
        fs::create_dir_all(&chrome_dir)
            .map_err(|e| format!("Failed creating solver chrome dir: {e}"))?;

        // Configure a distraction-free, first-run-free Firefox profile that
        // keeps real Gecko TLS/JS fingerprints intact (no webdriver/marionette).
        let user_js = r#"
user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.startup.page", 0);
user_pref("datareporting.policy.firstRunURL", "");
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("browser.tabs.warnOnClose", false);
user_pref("browser.warnOnQuit", false);
user_pref("browser.download.panel.shown", true);
user_pref("browser.rights.3.shown", true);
user_pref("trailhead.firstrun.didSeeAboutWelcome", true);
user_pref("privacy.clearOnShutdown.cookies", false);
"#;
        let _ = fs::write(profile_dir.join("user.js"), user_js.trim_start());

        // Hide Firefox's tab bar / URL bar / bookmarks toolbar so the Gecko
        // verification window feels like a clean, focused in-app verification modal.
        let user_chrome_css = r#"
#navigator-toolbox,
#TabsToolbar,
#nav-bar,
#PersonalToolbar {
  visibility: collapse !important;
  max-height: 0 !important;
  min-height: 0 !important;
  overflow: hidden !important;
}
"#;
        let _ = fs::write(chrome_dir.join("userChrome.css"), user_chrome_css.trim_start());

        // Seed a compact modal-like window geometry on first launch.
        let xulstore = profile_dir.join("xulstore.json");
        if !xulstore.exists() {
            let initial_store = r#"{"chrome://browser/content/browser.xhtml":{"main-window":{"width":"660","height":"760","sizemode":"normal"}}}"#;
            let _ = fs::write(&xulstore, initial_store);
        }

        // Remove ALL stale animepahe cookies (cf_clearance, __cf_bm, etc.) and
        // checkpoint/remove dirty WAL/SHM files left by prior killed runs so
        // Firefox starts a 100% clean Cloudflare session on the first solve.
        let cookies_db = profile_dir.join("cookies.sqlite");
        if cookies_db.is_file() {
            if let Ok(conn) = rusqlite::Connection::open(&cookies_db) {
                let _ = conn.execute(
                    "DELETE FROM moz_cookies WHERE host LIKE '%animepahe%'",
                    [],
                );
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            }
            let _ = fs::remove_file(profile_dir.join("cookies.sqlite-wal"));
            let _ = fs::remove_file(profile_dir.join("cookies.sqlite-shm"));
        }

        Ok(())
    }

    fn terminate_active_child_if_gen(expected_gen: Option<u64>) {
        if let Ok(mut guard) = child_slot().lock() {
            let should_kill = match (&*guard, expected_gen) {
                (Some((g, _)), Some(exp)) => *g == exp,
                (Some(_), None) => true,
                (None, _) => false,
            };
            if should_kill {
                if let Some((_, mut child)) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    }

    fn is_child_exited(expected_gen: u64) -> bool {
        if let Ok(mut guard) = child_slot().lock() {
            if let Some((g, child)) = guard.as_mut() {
                if *g != expected_gen {
                    return true;
                }
                match child.try_wait() {
                    Ok(Some(_)) => {
                        *guard = None;
                        return true;
                    }
                    Ok(None) => return false,
                    Err(_) => return false,
                }
            }
        }
        true
    }

    pub fn launch_firefox_verification(
        backend: Arc<AppState>,
        on_synced: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> FirefoxLaunchResult {
        let Some((bin_path, browser_label)) = find_firefox_binary() else {
            return FirefoxLaunchResult {
                launched: false,
                browser: None,
                engine: "firefox-gecko",
                error: Some(
                    "Firefox (Gecko) is required for AnimePahe verification, but no Firefox-based browser was found. Install Mozilla Firefox (or LibreWolf, Waterfox, Floorp, or Zen Browser) and try again."
                        .to_string(),
                ),
            };
        };

        // Close any previous PaheFlow solver window before spawning a fresh one.
        terminate_active_child_if_gen(None);

        let profile_dir = solver_profile_dir();
        if let Err(err) = prepare_solver_profile(&profile_dir) {
            return FirefoxLaunchResult {
                launched: false,
                browser: Some(browser_label),
                engine: "firefox-gecko",
                error: Some(err),
            };
        }

        let binary_major = read_major_from_binary(&bin_path);
        let prev_cf = read_config().cf.trim().to_string();
        let initial_profile_cf =
            detect_from_profile_dir_with_fallback(&profile_dir, binary_major.as_deref())
                .map(|d| d.cf)
                .unwrap_or_default();
        let initial_global_cf = detect_from_firefox().map(|d| d.cf).unwrap_or_default();

        let child = match Command::new(&bin_path)
            .arg("-no-remote")
            .arg("-profile")
            .arg(&profile_dir)
            .arg("-new-window")
            .arg(TARGET_CF_URL)
            .spawn()
        {
            Ok(c) => c,
            Err(err) => {
                return FirefoxLaunchResult {
                    launched: false,
                    browser: Some(browser_label),
                    engine: "firefox-gecko",
                    error: Some(format!("Failed to launch Firefox verification window: {err}")),
                };
            }
        };

        let generation = SOLVER_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut guard) = child_slot().lock() {
            *guard = Some((generation, child));
        }

        let watcher_profile = profile_dir.clone();
        let watcher_browser = browser_label.clone();
        let watcher_major = binary_major;

        if let Ok(rt_handle) = tokio::runtime::Handle::try_current() {
            rt_handle.spawn(async move {
                // Brief grace period while Firefox boots and loads animepahe.pw
                tokio::time::sleep(Duration::from_millis(700)).await;

                for _ in 0..700 {
                    if SOLVER_GENERATION.load(Ordering::SeqCst) != generation {
                        break;
                    }

                    let exited = is_child_exited(generation);

                    let profile_for_task = watcher_profile.clone();
                    let major_for_task = watcher_major.clone();
                    let profile_hit = tokio::task::spawn_blocking(move || {
                        detect_from_profile_dir_with_fallback(
                            &profile_for_task,
                            major_for_task.as_deref(),
                        )
                    })
                    .await
                    .ok()
                    .flatten();

                    let mut matched = None;
                    if let Some(det) = profile_hit {
                        let is_new = det.cf != initial_profile_cf
                            && (prev_cf.is_empty() || det.cf != prev_cf);
                        if is_new {
                            matched = Some(det);
                        }
                    }

                    // Secondary fallback: if user verified in their regular Firefox window
                    // during the same session, accept it only if it changed since launch.
                    if matched.is_none() {
                        if let Ok(Some(det)) = tokio::task::spawn_blocking(detect_from_firefox).await
                        {
                            let is_new = det.cf != initial_global_cf
                                && det.cf != initial_profile_cf
                                && (prev_cf.is_empty() || det.cf != prev_cf);
                            if is_new {
                                matched = Some(det);
                            }
                        }
                    }

                    if let Some(detected) = matched {
                        let mut cfg = read_config();
                        cfg.cf = detected.cf;
                        if !detected.ua.trim().is_empty() {
                            cfg.ua = detected.ua;
                        }
                        if write_config(cfg).is_ok() {
                            println!(
                                "[Firefox-Solver] Captured fresh cf_clearance from {} ({})",
                                watcher_browser, detected.source
                            );
                            backend.mark_credential_sync();
                            terminate_active_child_if_gen(Some(generation));
                            if let Some(cb) = &on_synced {
                                cb();
                            }
                            break;
                        }
                    }

                    if exited {
                        break;
                    }

                    tokio::time::sleep(Duration::from_millis(350)).await;
                }
            });
        }

        FirefoxLaunchResult {
            launched: true,
            browser: Some(browser_label),
            engine: "firefox-gecko",
            error: None,
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn find_firefox_binary() -> Option<(std::path::PathBuf, String)> {
    desktop::find_firefox_binary()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn solver_profile_dir() -> std::path::PathBuf {
    desktop::solver_profile_dir()
}

pub fn launch_firefox_verification(
    backend: Arc<AppState>,
    on_synced: Option<Arc<dyn Fn() + Send + Sync>>,
) -> FirefoxLaunchResult {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::launch_firefox_verification(backend, on_synced)
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (backend, on_synced);
        FirefoxLaunchResult {
            launched: false,
            browser: None,
            engine: "webview",
            error: Some("Use Android WebView verification on mobile.".to_string()),
        }
    }
}
