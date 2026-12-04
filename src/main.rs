use animepahe_gui::{client, runner, server};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    animepahe_gui::updater::cleanup_old_update_artifacts();

    let port: u16 = std::env::var("ANIMEPAHE_GUI_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .filter(|p| *p > 0)
        .unwrap_or(8765);

    let client = client::HttpClient::new();
    let runner = Arc::new(runner::Runner::new());

    // Bind before launching the browser so a busy port is reported instead of
    // opening a dead page, and so port 0 resolves to a real port.
    // When relaunched by the self-updater, wait briefly for the exiting instance
    // to release the port before concluding another instance is running.
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let restart_wait_ms: u64 = std::env::var("ANIMEPAHE_RESTART_WAIT_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
        .min(10_000);
    let listener = {
        let mut bound = tokio::net::TcpListener::bind(addr).await;
        if bound.is_err() && restart_wait_ms > 0 {
            let deadline = tokio::time::Instant::now() + Duration::from_millis(restart_wait_ms);
            while bound.is_err() && tokio::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(100)).await;
                bound = tokio::net::TcpListener::bind(addr).await;
            }
        }
        match bound {
            Ok(l) => l,
            Err(e) => {
                let url = format!("http://127.0.0.1:{}", port);
                if is_instance_running(port).await {
                    println!("PaheFlow is already running at {}.", url);
                    let no_browser = std::env::var("ANIMEPAHE_GUI_NO_BROWSER")
                        .map(|v| v == "1")
                        .unwrap_or(false);
                    if !no_browser {
                        open_app_window(&url);
                    }
                    return Ok(());
                }
                return Err(format!("Failed to bind http://{}: {}", addr, e).into());
            }
        }
    };
    let actual_port = listener
        .local_addr()
        .map(|bound| bound.port())
        .unwrap_or(port);
    let url = format!("http://127.0.0.1:{}", actual_port);

    // Auto-detect fresh Cloudflare cookies from local browser profiles off the critical path
    tokio::task::spawn_blocking(|| {
        let _ = animepahe_gui::autocookie::try_auto_import();
    });

    let no_browser = std::env::var("ANIMEPAHE_GUI_NO_BROWSER")
        .map(|v| v == "1")
        .unwrap_or(false);
    if !no_browser {
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            open_app_window(&url);
        });
    }

    println!("==================================================");
    println!("  PaheFlow — Native Anime Downloader");
    println!("  Running on: http://127.0.0.1:{}", actual_port);
    println!("  Press Ctrl+C to stop.");
    println!("==================================================");

    let runner_for_stop = runner.clone();
    tokio::select! {
        res = server::serve_on_listener(listener, runner, client) => {
            if let Err(e) = res {
                eprintln!("Server error: {}", e);
                std::process::exit(1);
            }
        }
        _ = tokio::signal::ctrl_c() => {
            println!("\nShutting down PaheFlow...");
            runner_for_stop.stop().await;
        }
    }

    Ok(())
}

fn open_app_window(url: &str) {
    // Prefer Firefox and Firefox-based browsers (never Chromium-based by default)
    let firefox_runners = [
        "firefox",
        "firefox-esr",
        "librewolf",
        "waterfox",
        "floorp",
        "zen-browser",
        "zen",
        "mullvad-browser",
    ];

    for bin in firefox_runners {
        if which::which(bin).is_ok()
            && std::process::Command::new(bin)
                .args(["--new-window", url])
                .spawn()
                .is_ok()
        {
            println!("  Launched in Firefox window via {}", bin);
            return;
        }
    }

    #[cfg(target_os = "windows")]
    {
        for exe in windows_firefox_candidates() {
            if exe.is_file()
                && std::process::Command::new(&exe)
                    .args(["--new-window", url])
                    .spawn()
                    .is_ok()
            {
                println!("  Launched in Firefox window via {}", exe.display());
                return;
            }
        }
        // Fallback to Windows default browser without invoking cmd.exe (safe against `&` in URLs)
        if std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .spawn()
            .is_ok()
        {
            return;
        }
        let _ = std::process::Command::new("explorer.exe").arg(url).spawn();
    }

    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

#[cfg(target_os = "windows")]
fn windows_firefox_candidates() -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let rels = [
        r"Mozilla Firefox\firefox.exe",
        r"LibreWolf\librewolf.exe",
        r"Waterfox\waterfox.exe",
        r"Ablaze Floorp\floorp.exe",
        r"Zen Browser\zen.exe",
        r"Mullvad Browser\Browser\mullvadbrowser.exe",
    ];
    for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Some(base) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
            let base = std::path::PathBuf::from(base);
            for rel in rels {
                out.push(base.join(rel));
            }
        }
    }
    out
}

async fn is_instance_running(port: u16) -> bool {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(500))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let url = format!("http://127.0.0.1:{}/", port);
    client
        .get(&url)
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}
