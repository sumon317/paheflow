//! Cross-platform release asset selection, SHA-256 verification, and
//! self-update application for Windows (`.exe`, `.msi`) and Linux (`.AppImage`).

use std::fs;
#[cfg(not(target_os = "android"))]
use std::path::Path;
use std::sync::Arc;
#[cfg(not(target_os = "android"))]
use std::time::Duration;

use crate::runner::Runner;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SelectedReleaseAsset {
    pub platform: &'static str,
    pub asset_kind: &'static str,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub sha256_url: Option<String>,
    pub apk_url: Option<String>,
    pub can_self_update: bool,
}

#[derive(Clone, Debug)]
pub struct ApplyUpdateResult {
    pub restarting: bool,
    pub message: String,
}

pub fn default_repo() -> String {
    std::env::var("PAHEFLOW_REPO")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "sumon317/paheflow".to_string())
}

pub fn is_trusted_update_url(raw_url: &str, repo: &str) -> bool {
    let Ok(uri) = url::Url::parse(raw_url) else {
        return false;
    };
    if uri.scheme() != "https" {
        return false;
    }
    let Some(host) = uri.host_str() else {
        return false;
    };
    let lower_host = host.to_ascii_lowercase();
    match lower_host.as_str() {
        "github.com" => {
            let expected_prefix = format!("/{}/releases/download/", repo.to_ascii_lowercase());
            uri.path()
                .to_ascii_lowercase()
                .starts_with(&expected_prefix)
        }
        "objects.githubusercontent.com"
        | "release-assets.githubusercontent.com"
        | "github-releases.githubusercontent.com" => true,
        _ => false,
    }
}

pub fn parse_sha256_text(text: &str) -> Option<String> {
    for line in text.lines() {
        let token = line.split_whitespace().next().unwrap_or("").trim();
        if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(token.to_ascii_lowercase());
        }
    }
    None
}

pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0x00);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        out.push_str(&format!("{:08x}", word));
    }
    out
}

fn find_sha256_url(assets: &[serde_json::Value], asset_name: &str) -> Option<String> {
    let target = format!("{}.sha256", asset_name);
    for asset in assets {
        let name = asset.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if name == target {
            if let Some(url) = asset.get("browser_download_url").and_then(|v| v.as_str()) {
                return Some(url.to_string());
            }
        }
    }
    None
}

fn find_asset_by_suffix<'a>(
    assets: &'a [serde_json::Value],
    suffix: &str,
) -> Option<(&'a str, &'a str)> {
    for asset in assets {
        let Some(name) = asset.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        if name.ends_with(suffix) && !name.ends_with(".sha256") {
            let Some(url) = asset.get("browser_download_url").and_then(|v| v.as_str()) else {
                continue;
            };
            return Some((name, url));
        }
    }
    None
}

pub fn select_release_asset(assets: &[serde_json::Value]) -> SelectedReleaseAsset {
    let is_windows_msi = {
        #[cfg(target_os = "windows")]
        {
            std::env::current_exe()
                .ok()
                .map(|p| {
                    let s = p.to_string_lossy().to_ascii_lowercase();
                    s.contains("\\programs\\paheflow\\") || s.contains("\\program files\\")
                })
                .unwrap_or(false)
        }
        #[cfg(not(target_os = "windows"))]
        {
            false
        }
    };
    select_release_asset_for_platform(
        assets,
        if cfg!(target_os = "android") {
            "android"
        } else if cfg!(target_os = "windows") {
            "windows"
        } else {
            "linux"
        },
        is_windows_msi,
    )
}

fn find_preferred_apk<'a>(assets: &'a [serde_json::Value]) -> Option<(&'a str, &'a str)> {
    let mut fallback: Option<(&'a str, &'a str)> = None;
    for asset in assets {
        let Some(name) = asset.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        if !name.ends_with(".apk") || name.ends_with(".sha256") {
            continue;
        }
        let Some(url) = asset.get("browser_download_url").and_then(|v| v.as_str()) else {
            continue;
        };
        if !name.to_ascii_lowercase().contains("geckoview") {
            return Some((name, url));
        }
        if fallback.is_none() {
            fallback = Some((name, url));
        }
    }
    fallback
}

pub fn select_release_asset_for_platform(
    assets: &[serde_json::Value],
    platform: &'static str,
    prefer_windows_msi: bool,
) -> SelectedReleaseAsset {
    let apk_pair = find_preferred_apk(assets);
    let apk_url = apk_pair.map(|(_, url)| url.to_string());

    match platform {
        "android" => {
            let (asset_name, asset_url, sha256_url) = match apk_pair {
                Some((name, url)) => (
                    Some(name.to_string()),
                    Some(url.to_string()),
                    find_sha256_url(assets, name),
                ),
                None => (None, None, None),
            };
            SelectedReleaseAsset {
                platform,
                asset_kind: "apk",
                asset_name,
                asset_url,
                sha256_url,
                apk_url,
                can_self_update: false,
            }
        }
        "windows" => {
            let msi = find_asset_by_suffix(assets, "-windows-x64.msi");
            let exe = find_asset_by_suffix(assets, "-windows-x64.exe");
            let (kind, chosen) = if prefer_windows_msi {
                if msi.is_some() {
                    ("windows-msi", msi)
                } else {
                    ("windows-exe", exe)
                }
            } else if exe.is_some() {
                ("windows-exe", exe)
            } else {
                ("windows-msi", msi)
            };

            let (asset_name, asset_url, sha256_url) = match chosen {
                Some((name, url)) => (
                    Some(name.to_string()),
                    Some(url.to_string()),
                    find_sha256_url(assets, name),
                ),
                None => (None, None, None),
            };
            let can_self_update = asset_url.is_some();
            SelectedReleaseAsset {
                platform,
                asset_kind: kind,
                asset_name,
                asset_url,
                sha256_url,
                apk_url,
                can_self_update,
            }
        }
        _ => {
            let appimage = find_asset_by_suffix(assets, "-linux-x86_64.AppImage");
            let tar = find_asset_by_suffix(assets, "-linux-x86_64.tar.gz");
            let (kind, chosen, can_self_update) = if appimage.is_some() {
                ("linux-appimage", appimage, true)
            } else {
                ("linux-tar", tar, false)
            };
            let (asset_name, asset_url, sha256_url) = match chosen {
                Some((name, url)) => (
                    Some(name.to_string()),
                    Some(url.to_string()),
                    find_sha256_url(assets, name),
                ),
                None => (None, None, None),
            };
            SelectedReleaseAsset {
                platform,
                asset_kind: kind,
                asset_name,
                asset_url,
                sha256_url,
                apk_url,
                can_self_update,
            }
        }
    }
}

/// Cleans up leftover `.old` / `.new` executables from a previous self-update.
pub fn cleanup_old_update_artifacts() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(dir) = exe.parent() else {
        return;
    };
    for name in ["paheflow.exe.old", "paheflow.new.exe", "paheflow.new"] {
        let p = dir.join(name);
        if p.is_file() {
            let _ = fs::remove_file(p);
        }
    }
}

#[cfg(not(target_os = "android"))]
fn build_trusted_client(repo: String) -> Result<reqwest::Client, String> {
    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 8 {
            return attempt.error("Too many redirects while downloading update");
        }
        if !is_trusted_update_url(attempt.url().as_str(), &repo) {
            return attempt.error("Redirected to untrusted update host");
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .user_agent(format!("PaheFlow/{}", env!("CARGO_PKG_VERSION")))
        .redirect(policy)
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("Failed creating HTTP client: {}", e))
}

pub async fn apply_desktop_update(
    asset_url: &str,
    sha256_url: Option<&str>,
    asset_kind: &str,
    runner: Arc<Runner>,
) -> Result<ApplyUpdateResult, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (asset_url, sha256_url, asset_kind, runner);
        return Err("Android updates are handled by AndroidBridge".to_string());
    }

    #[cfg(not(target_os = "android"))]
    {
        let repo = default_repo();
        if !is_trusted_update_url(asset_url, &repo) {
            return Err("Untrusted update download URL".to_string());
        }
        if let Some(surl) = sha256_url.filter(|s| !s.trim().is_empty()) {
            if !is_trusted_update_url(surl, &repo) {
                return Err("Untrusted SHA-256 checksum URL".to_string());
            }
        }

        let client = build_trusted_client(repo)?;

        // Fetch expected SHA-256 first when available.
        let expected_sha = if let Some(surl) = sha256_url.filter(|s| !s.trim().is_empty()) {
            let resp = client
                .get(surl)
                .send()
                .await
                .map_err(|e| format!("Failed downloading checksum: {}", e))?;
            if !resp.status().is_success() {
                return Err(format!("Checksum download returned HTTP {}", resp.status()));
            }
            let body = resp
                .text()
                .await
                .map_err(|e| format!("Failed reading checksum: {}", e))?;
            let parsed = parse_sha256_text(&body)
                .ok_or_else(|| "Invalid .sha256 checksum format".to_string())?;
            Some(parsed)
        } else {
            None
        };

        let resp = client
            .get(asset_url)
            .send()
            .await
            .map_err(|e| format!("Failed downloading update: {}", e))?;
        if !resp.status().is_success() {
            return Err(format!("Update download returned HTTP {}", resp.status()));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Failed reading update payload: {}", e))?;
        if bytes.is_empty() {
            return Err("Downloaded update payload was empty".to_string());
        }

        if let Some(ref expected) = expected_sha {
            let actual = sha256_hex(&bytes);
            if &actual != expected {
                return Err(format!(
                    "SHA-256 mismatch (expected {}, got {})",
                    expected, actual
                ));
            }
        }

        match asset_kind {
            "windows-exe" => apply_windows_exe(&bytes, runner),
            "windows-msi" => apply_windows_msi(&bytes, runner),
            "linux-appimage" => apply_linux_appimage(&bytes, runner),
            other => Err(format!(
                "Self-update is not supported for asset type '{}'",
                other
            )),
        }
    }
}

#[cfg(target_os = "windows")]
fn apply_windows_exe(bytes: &[u8], runner: Arc<Runner>) -> Result<ApplyUpdateResult, String> {
    let exe_path =
        std::env::current_exe().map_err(|e| format!("Cannot locate current executable: {}", e))?;
    let exe_dir = exe_path
        .parent()
        .ok_or_else(|| "Current executable has no parent directory".to_string())?;
    let new_path = exe_dir.join("paheflow.new.exe");
    let old_path = exe_dir.join("paheflow.exe.old");

    if old_path.exists() {
        let _ = fs::remove_file(&old_path);
    }
    fs::write(&new_path, bytes)
        .map_err(|e| format!("Failed writing new executable {:?}: {}", new_path, e))?;

    if let Err(e) = fs::rename(&exe_path, &old_path) {
        let _ = fs::remove_file(&new_path);
        return Err(format!("Failed rotating running executable: {}", e));
    }
    if let Err(e) = fs::rename(&new_path, &exe_path) {
        let _ = fs::rename(&old_path, &exe_path);
        let _ = fs::remove_file(&new_path);
        return Err(format!("Failed moving new executable into place: {}", e));
    }

    spawn_replacement_process(&exe_path)?;
    schedule_clean_exit(runner);

    Ok(ApplyUpdateResult {
        restarting: true,
        message: "Update verified and applied. Restarting PaheFlow...".to_string(),
    })
}

#[cfg(all(not(target_os = "windows"), not(target_os = "android")))]
fn apply_windows_exe(_bytes: &[u8], _runner: Arc<Runner>) -> Result<ApplyUpdateResult, String> {
    Err("Windows .exe update is only supported on Windows".to_string())
}

#[cfg(target_os = "windows")]
fn apply_windows_msi(bytes: &[u8], runner: Arc<Runner>) -> Result<ApplyUpdateResult, String> {
    use std::os::windows::process::CommandExt;

    let msi_path = std::env::temp_dir().join(format!("paheflow-update-{}.msi", fastrand::u32(..)));
    fs::write(&msi_path, bytes)
        .map_err(|e| format!("Failed writing MSI installer {:?}: {}", msi_path, e))?;

    let escaped = msi_path.to_string_lossy().replace('\'', "''");
    let ps_cmd = format!(
        "Start-Sleep -Milliseconds 900; Start-Process msiexec.exe -ArgumentList '/i','{}','/qb'",
        escaped
    );
    std::process::Command::new("powershell")
        .creation_flags(0x08000000)
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
        .spawn()
        .map_err(|e| format!("Failed launching MSI installer: {}", e))?;

    schedule_clean_exit(runner);

    Ok(ApplyUpdateResult {
        restarting: false,
        message: "MSI installer verified and launched. Follow the installer prompt to complete."
            .to_string(),
    })
}

#[cfg(all(not(target_os = "windows"), not(target_os = "android")))]
fn apply_windows_msi(_bytes: &[u8], _runner: Arc<Runner>) -> Result<ApplyUpdateResult, String> {
    Err("Windows .msi update is only supported on Windows".to_string())
}

#[cfg(all(unix, not(target_os = "android")))]
fn apply_linux_appimage(bytes: &[u8], runner: Arc<Runner>) -> Result<ApplyUpdateResult, String> {
    use std::os::unix::fs::PermissionsExt;

    let target = std::env::var_os("APPIMAGE")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("paheflow"))
        });
    let parent = target
        .parent()
        .ok_or_else(|| "Target executable has no parent directory".to_string())?;
    let tmp_path = parent.join(format!(".paheflow-update-{}.tmp", fastrand::u32(..)));

    fs::write(&tmp_path, bytes)
        .map_err(|e| format!("Failed writing update {:?}: {}", tmp_path, e))?;
    fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("Failed setting executable permissions: {}", e))?;

    if let Err(e) = fs::rename(&tmp_path, &target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed replacing {:?}: {}", target, e));
    }

    spawn_replacement_process(&target)?;
    schedule_clean_exit(runner);

    Ok(ApplyUpdateResult {
        restarting: true,
        message: "Update verified and applied. Restarting PaheFlow...".to_string(),
    })
}

#[cfg(all(not(unix), not(target_os = "android")))]
fn apply_linux_appimage(_bytes: &[u8], _runner: Arc<Runner>) -> Result<ApplyUpdateResult, String> {
    Err("Linux AppImage update is only supported on Linux".to_string())
}

#[cfg(not(target_os = "android"))]
fn spawn_replacement_process(path: &Path) -> Result<(), String> {
    let mut cmd = std::process::Command::new(path);
    cmd.env("ANIMEPAHE_GUI_NO_BROWSER", "1");
    cmd.env("ANIMEPAHE_RESTART_WAIT_MS", "4000");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.spawn()
        .map_err(|e| format!("Failed relaunching {:?}: {}", path, e))?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
fn schedule_clean_exit(runner: Arc<Runner>) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        runner.stop().await;
        std::process::exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn parses_sha256_checksum_file() {
        let content =
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  paheflow-v2.0.7.apk\n";
        assert_eq!(
            parse_sha256_text(content).as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert!(parse_sha256_text("not-a-hash").is_none());
    }

    #[test]
    fn validates_trusted_update_urls() {
        assert!(is_trusted_update_url(
            "https://github.com/sumon317/paheflow/releases/download/v2.0.7/paheflow-v2.0.7.apk",
            "sumon317/paheflow"
        ));
        assert!(is_trusted_update_url(
            "https://objects.githubusercontent.com/github-production-release-asset/foo",
            "sumon317/paheflow"
        ));
        assert!(!is_trusted_update_url(
            "http://github.com/sumon317/paheflow/releases/download/v2.0.7/a.apk",
            "sumon317/paheflow"
        ));
        assert!(!is_trusted_update_url(
            "https://github.com/attacker/paheflow/releases/download/v2.0.7/a.apk",
            "sumon317/paheflow"
        ));
        assert!(!is_trusted_update_url(
            "https://evil.example.com/paheflow.exe",
            "sumon317/paheflow"
        ));
    }

    #[test]
    fn selects_platform_release_assets_and_hashes() {
        let assets = vec![
            serde_json::json!({
                "name": "paheflow-v2.0.8.apk",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8.apk"
            }),
            serde_json::json!({
                "name": "paheflow-v2.0.8.apk.sha256",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8.apk.sha256"
            }),
            serde_json::json!({
                "name": "paheflow-v2.0.8-windows-x64.exe",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8-windows-x64.exe"
            }),
            serde_json::json!({
                "name": "paheflow-v2.0.8-windows-x64.exe.sha256",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8-windows-x64.exe.sha256"
            }),
            serde_json::json!({
                "name": "paheflow-v2.0.8-windows-x64.msi",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8-windows-x64.msi"
            }),
            serde_json::json!({
                "name": "paheflow-v2.0.8-windows-x64.msi.sha256",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8-windows-x64.msi.sha256"
            }),
            serde_json::json!({
                "name": "paheflow-v2.0.8-linux-x86_64.AppImage",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8-linux-x86_64.AppImage"
            }),
            serde_json::json!({
                "name": "paheflow-v2.0.8-linux-x86_64.AppImage.sha256",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8-linux-x86_64.AppImage.sha256"
            }),
        ];

        let android = select_release_asset_for_platform(&assets, "android", false);
        assert_eq!(android.asset_kind, "apk");
        assert!(android
            .sha256_url
            .as_deref()
            .unwrap()
            .ends_with(".apk.sha256"));

        let win_exe = select_release_asset_for_platform(&assets, "windows", false);
        assert_eq!(win_exe.asset_kind, "windows-exe");
        assert!(win_exe.can_self_update);
        assert!(win_exe.asset_url.as_deref().unwrap().ends_with(".exe"));
        assert!(win_exe
            .sha256_url
            .as_deref()
            .unwrap()
            .ends_with(".exe.sha256"));

        let win_msi = select_release_asset_for_platform(&assets, "windows", true);
        assert_eq!(win_msi.asset_kind, "windows-msi");
        assert!(win_msi.can_self_update);
        assert!(win_msi.asset_url.as_deref().unwrap().ends_with(".msi"));

        let linux = select_release_asset_for_platform(&assets, "linux", false);
        assert_eq!(linux.asset_kind, "linux-appimage");
        assert!(linux.can_self_update);
        assert!(linux.asset_url.as_deref().unwrap().ends_with(".AppImage"));
    }

    #[test]
    fn skips_malformed_assets_while_scanning() {
        let assets = vec![
            serde_json::json!({ "unexpected": 123 }),
            serde_json::json!({ "name": "paheflow-v2.0.8.apk" }),
            serde_json::json!({
                "name": "paheflow-v2.0.8-windows-x64.exe",
                "browser_download_url": "https://github.com/sumon317/paheflow/releases/download/v2.0.8/paheflow-v2.0.8-windows-x64.exe"
            }),
        ];
        let win = select_release_asset_for_platform(&assets, "windows", false);
        assert_eq!(win.asset_kind, "windows-exe");
        assert!(win.asset_url.is_some());
    }
}
