#[cfg(target_os = "android")]
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;
#[cfg(not(target_os = "android"))]
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::config::{resource_dir, AppConfig};

pub const MIN_INTERVAL_MS: u64 = 350;
pub const TIMEOUT_SECS: u64 = 30;
pub const RATE_LIMIT_MARKER: &str = "error code: 1015";

const ANIMEPAHE_DOMAINS: &[&str] = &[
    "animepahe.pw",
    "animepahe.com",
    "animepahe.org",
    "animepahe.ru",
    "animepahe.si",
];

pub fn is_animepahe_url(raw_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw_url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    ANIMEPAHE_DOMAINS
        .iter()
        .any(|d| lower == *d || lower.ends_with(&format!(".{}", d)))
}

fn is_m3u8_url(raw_url: &str) -> bool {
    url::Url::parse(raw_url)
        .map(|u| u.path().to_ascii_lowercase().ends_with(".m3u8"))
        .unwrap_or_else(|_| {
            raw_url
                .split('?')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase()
                .ends_with(".m3u8")
        })
}

pub fn format_cf_cookie(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(idx) = trimmed.find("cf_clearance=") {
        let after = &trimmed[idx + "cf_clearance=".len()..];
        let val = after
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches('"');
        if val.is_empty() {
            String::new()
        } else {
            format!("cf_clearance={}", val)
        }
    } else if trimmed.contains('=') {
        // Reject unrelated key=value cookie strings that do not contain cf_clearance
        String::new()
    } else {
        let val = trimmed.trim_matches('"').trim();
        if val.is_empty() {
            String::new()
        } else {
            format!("cf_clearance={}", val)
        }
    }
}

pub fn is_cloudflare_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("cloudflare")
        || lower.contains("cf_clearance")
        || lower.contains("403 challenge")
        || lower.contains("just a moment")
        || lower.contains("cookie may be expired")
        || lower.contains("cookie blocked")
        || lower.contains("error 1015")
        || lower.contains("returned error: 403")
        || lower.contains("status code 403")
}

#[cfg(any(not(target_os = "android"), test))]
fn is_rate_limit_text(lower_text: &str) -> bool {
    lower_text.contains(RATE_LIMIT_MARKER)
        || lower_text.contains("too many requests")
        || lower_text.contains("rate limit")
        || lower_text.contains("error 1015")
        || lower_text.contains("returned error: 429")
        || lower_text.contains("http/1.1 429")
        || lower_text.contains("http/2 429")
        || lower_text.contains("http/3 429")
        || lower_text.contains("status code 429")
}

#[cfg(any(not(target_os = "android"), test))]
fn is_transient_server_error_html(lower_body: &str) -> bool {
    lower_body.contains("<title>502 ")
        || lower_body.contains("<title>503 ")
        || lower_body.contains("<title>504 ")
        || lower_body.contains("<title>520 ")
        || lower_body.contains("<title>521 ")
        || lower_body.contains("<title>522 ")
        || lower_body.contains("<title>523 ")
        || lower_body.contains("<title>524 ")
        || lower_body.contains("502 bad gateway")
        || lower_body.contains("503 service temporarily unavailable")
        || lower_body.contains("503 service unavailable")
        || lower_body.contains("504 gateway time-out")
        || lower_body.contains("504 gateway timeout")
}

#[cfg(any(not(target_os = "android"), test))]
const STATUS_MARKER: &str = "\n__PAHE_STATUS__:";

#[cfg(any(not(target_os = "android"), test))]
fn split_curl_status_marker(raw: &str) -> (&str, Option<u16>) {
    if let Some(idx) = raw.rfind(STATUS_MARKER) {
        let body = &raw[..idx];
        let code_str = raw[idx + STATUS_MARKER.len()..].trim();
        if let Ok(code) = code_str.parse::<u16>() {
            return (body, Some(code));
        }
    }
    (raw, None)
}

fn is_cloudflare_challenge_body(is_success_status: Option<bool>, lower_body: &str) -> bool {
    // Note: normal HTTP 200 OK AnimePahe HTML pages include Cloudflare's passive
    // background telemetry scripts (`/cdn-cgi/challenge-platform/scripts/precursor/main.js`
    // and `.../scripts/jsd/main.js`). Only match active interstitial markers or
    // `/cdn-cgi/challenge-platform` when paired with a non-2xx status.
    let explicit_marker = lower_body.contains("<title>just a moment")
        || lower_body.contains("<title>attention required! | cloudflare")
        || lower_body.contains("cf-browser-verification")
        || lower_body.contains("_cf_chl_opt")
        || lower_body.contains("/cdn-cgi/challenge-platform/h/");
    if explicit_marker {
        return true;
    }
    is_success_status == Some(false)
        && (lower_body.contains("just a moment...")
            || lower_body.contains("/cdn-cgi/challenge-platform"))
}

pub(crate) fn extract_chrome_major(ua: &str) -> Option<&str> {
    let idx = ua.find("Chrome/").or_else(|| ua.find("Chromium/"))?;
    let after = &ua[idx..];
    let slash = after.find('/')? + 1;
    let ver = &after[slash..];
    let major = ver.split(['.', ' ']).next()?;
    if !major.is_empty() && major.chars().all(|c| c.is_ascii_digit()) {
        Some(major)
    } else {
        None
    }
}

#[cfg(not(target_os = "android"))]
pub(crate) fn impersonate_profile_for_ua(ua: &str) -> &'static str {
    let lower = ua.to_ascii_lowercase();
    if (lower.contains("chrome/") || lower.contains("edg/")) && !lower.contains("firefox/") {
        "chrome145"
    } else {
        "firefox155"
    }
}

/// Keeps `sec-ch-ua*` headers consistent with an explicit Chromium `-A` User-Agent
/// so `--impersonate chrome145` never sends contradictory Client-Hints versions to Cloudflare.
#[cfg(not(target_os = "android"))]
fn apply_chrome_ch_headers_to_cmd(cmd: &mut Command, ua: &str) {
    if let Some(major) = extract_chrome_major(ua) {
        let sec_ch_ua = format!(
            r#"sec-ch-ua: "Not A(Brand";v="99", "Google Chrome";v="{0}", "Chromium";v="{0}""#,
            major
        );
        let is_mobile = if ua.contains("Mobile") { "?1" } else { "?0" };
        let platform = if ua.contains("Android") {
            r#""Android""#
        } else if ua.contains("Windows") {
            r#""Windows""#
        } else if ua.contains("Mac OS") {
            r#""macOS""#
        } else {
            r#""Linux""#
        };
        cmd.arg("-H")
            .arg(sec_ch_ua)
            .arg("-H")
            .arg(format!("sec-ch-ua-mobile: {}", is_mobile))
            .arg("-H")
            .arg(format!("sec-ch-ua-platform: {}", platform));
    }
}

#[derive(Clone)]
pub struct HttpClient {
    last_request: Arc<AtomicU64>,
    lock: Arc<Mutex<()>>,
    http: reqwest::Client,
    #[cfg(target_os = "android")]
    http_v4: reqwest::Client,
    #[cfg(target_os = "android")]
    http_v6: reqwest::Client,
    preferred_ip_family: Arc<AtomicU8>,
}

impl Default for HttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpClient {
    pub fn new() -> Self {
        let dns = Arc::new(crate::dns::SmartDnsResolver::new());
        let http = reqwest::Client::builder()
            .dns_resolver(dns.clone())
            .timeout(Duration::from_secs(60))
            .read_timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(12))
            .build()
            .unwrap_or_default();

        #[cfg(target_os = "android")]
        let http_v4 = reqwest::Client::builder()
            .dns_resolver(dns)
            .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
            .timeout(Duration::from_secs(60))
            .read_timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| http.clone());

        // On dual-stack Android networks (4G/5G & modern Wi-Fi), System WebView
        // often solves Cloudflare over IPv6 while SmartDnsResolver prefers IPv4.
        // Keep an IPv6-bound client backed by Android's OS resolver so AAAA
        // records match WebView's exact outbound IP address.
        #[cfg(target_os = "android")]
        let http_v6 = reqwest::Client::builder()
            .local_address(IpAddr::V6(Ipv6Addr::UNSPECIFIED))
            .timeout(Duration::from_secs(60))
            .read_timeout(Duration::from_secs(25))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| http.clone());

        Self {
            last_request: Arc::new(AtomicU64::new(0)),
            lock: Arc::new(Mutex::new(())),
            http,
            #[cfg(target_os = "android")]
            http_v4,
            #[cfg(target_os = "android")]
            http_v6,
            preferred_ip_family: Arc::new(AtomicU8::new(
                crate::config::read_config().preferred_ip_family,
            )),
        }
    }

    pub fn preferred_ip_family(&self) -> u8 {
        self.preferred_ip_family.load(Ordering::Relaxed)
    }

    pub fn reset_cf_session_hints(&self) {
        self.preferred_ip_family.store(0, Ordering::Relaxed);
        crate::config::persist_preferred_ip_family(0);
    }

    /// Locate a Cloudflare-capable HTTP client. Bundled `curl-impersonate` is
    /// preferred ahead of system `PATH`; `animepahe-curl` (curl_cffi) is a
    /// supported fallback for installations created by `requirements.sh` or `requirements.ps1`.
    pub fn find_cf_client() -> Option<PathBuf> {
        let project = resource_dir();

        let mut candidates = Vec::new();
        let bin_names: &[&str] = if cfg!(target_os = "windows") {
            &[
                "curl-impersonate.exe",
                "animepahe-curl.exe",
                "animepahe-curl.cmd",
            ]
        } else {
            &["curl-impersonate", "animepahe-curl"]
        };

        // Prefer app-bundled binaries so a stale binary on PATH cannot shadow them.
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                for bin in bin_names {
                    candidates.push(exe_dir.join("app-bundle").join("bin").join(bin));
                    candidates.push(exe_dir.join("bin").join(bin));
                    candidates.push(exe_dir.join(bin));
                }
            }
        }

        for dir in [
            project.join("bin"),
            project.join("app-bundle").join("bin"),
            project.join(".uv").join("win").join("bin"),
            project.join(".uv").join("win").join("Scripts"),
            project.join(".uv").join("bin"),
            project.join(".uv").join("Scripts"),
        ] {
            for bin in bin_names {
                candidates.push(dir.join(bin));
            }
        }

        #[cfg(target_os = "windows")]
        {
            if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
                let local_bin = PathBuf::from(local).join("PaheFlow").join("bin");
                for bin in bin_names {
                    candidates.push(local_bin.join(bin));
                }
            }
            if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
                let local_bin = PathBuf::from(profile).join(".local").join("bin");
                for bin in bin_names {
                    candidates.push(local_bin.join(bin));
                }
            }
        }

        if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            let local_bin = PathBuf::from(home).join(".local").join("bin");
            for bin in bin_names {
                candidates.push(local_bin.join(bin));
            }
        }

        for name in ["curl-impersonate", "animepahe-curl"] {
            if let Ok(path) = which::which(name) {
                candidates.push(path);
            }
        }

        candidates.into_iter().find(|path| path.is_file())
    }

    /// Full client lookup, including a plain `curl` fallback for systems that
    /// do not have an impersonating client installed.
    pub fn find_client_binary() -> PathBuf {
        Self::find_cf_client()
            .or_else(|| which::which("curl").ok())
            .unwrap_or_else(|| PathBuf::from("curl"))
    }

    #[cfg(not(target_os = "android"))]
    fn find_impersonate_binary() -> PathBuf {
        Self::find_client_binary()
    }

    pub async fn throttle(&self) {
        let _guard = self.lock.lock().await;
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let last = self.last_request.load(Ordering::Relaxed);
        if last > 0 && now_ms < last + MIN_INTERVAL_MS {
            let wait = last + MIN_INTERVAL_MS - now_ms;
            tokio::time::sleep(Duration::from_millis(wait)).await;
        }
        let stored = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        self.last_request.fetch_max(stored, Ordering::Relaxed);
    }

    pub fn enforce_backoff(&self, backoff_ms: u64) {
        let future_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
            + backoff_ms;
        self.last_request.fetch_max(future_ms, Ordering::Relaxed);
    }

    pub async fn fetch(
        &self,
        url: &str,
        referer: Option<&str>,
        cfg: &AppConfig,
    ) -> Result<String, String> {
        #[cfg(target_os = "android")]
        {
            let is_animepahe = is_animepahe_url(url);
            let cf_cookie = if is_animepahe { cfg.cf.as_str() } else { "" };
            let has_cf = !cf_cookie.trim().is_empty();

            // Cloudflare binds cf_clearance to the exact client IP address.
            // On dual-stack Android networks (4G/5G / Wi-Fi), System WebView
            // frequently solves over IPv6 while SmartDnsResolver prefers IPv4.
            // Probe the alternate IP family automatically and cache the winner.
            let ip_modes: &[u8] = if is_animepahe && has_cf {
                match self.preferred_ip_family.load(Ordering::Relaxed) {
                    4 => &[4, 6],
                    6 => &[6, 4],
                    _ => &[0, 6, 4],
                }
            } else {
                &[0]
            };

            let mut last_cf_err: Option<String> = None;
            let mut last_err = String::from("Request to animepahe failed.");

            for (idx, &ip_mode) in ip_modes.iter().enumerate() {
                let client = match ip_mode {
                    4 => &self.http_v4,
                    6 => &self.http_v6,
                    _ => &self.http,
                };
                let max_attempts = if ip_modes.len() == 1 {
                    5
                } else if ip_mode == 0 {
                    2
                } else {
                    1
                };
                match self
                    .fetch_reqwest_with_client(client, url, referer, cfg, max_attempts)
                    .await
                {
                    Ok(body) => {
                        if ip_mode == 4 || ip_mode == 6 {
                            if self.preferred_ip_family.swap(ip_mode, Ordering::Relaxed) != ip_mode
                            {
                                crate::config::persist_preferred_ip_family(ip_mode);
                            }
                        }
                        return Ok(body);
                    }
                    Err(err) => {
                        let is_cf = is_cloudflare_error(&err) || err.contains("403");
                        if is_cf {
                            last_cf_err = Some(err.clone());
                        }
                        last_err = err;
                        let has_next = idx + 1 < ip_modes.len();
                        if has_next && (is_cf || ip_mode != 0) {
                            continue;
                        }
                        if !is_cf {
                            return Err(last_err);
                        }
                    }
                }
            }

            if last_cf_err.is_some() {
                self.throttle().await;
                if let Ok(body) =
                    crate::android::android_webview_fetch(url, referer, cf_cookie, &cfg.ua).await
                {
                    return Ok(body);
                }
                if let Some(cf_err) = last_cf_err {
                    return Err(cf_err);
                }
            }

            return Err(last_err);
        }

        #[cfg(not(target_os = "android"))]
        {
            let bin = Self::find_impersonate_binary();
            let bin_str = bin.to_string_lossy().to_string();
            let bin_lower = bin_str.to_ascii_lowercase();
            let is_animepahe_curl = bin_lower.contains("animepahe-curl");
            let is_impersonate = bin_lower.contains("impersonate");
            let is_animepahe = is_animepahe_url(url);
            let has_cf = !cfg.cf.trim().is_empty();

            // Cloudflare binds cf_clearance to the exact client IP address.
            // On dual-stack Windows networks, Firefox and curl may pick opposite
            // IP families (IPv6 vs IPv4). If the default attempt hits a 403
            // challenge, automatically probe the alternate IP family and cache it.
            let ip_modes: Vec<u8> = if is_animepahe && has_cf && !is_animepahe_curl {
                match self.preferred_ip_family.load(Ordering::Relaxed) {
                    4 => vec![4, 6],
                    6 => vec![6, 4],
                    _ => vec![0, 4, 6],
                }
            } else {
                vec![0]
            };

            let mut last_error = String::from("Request to animepahe failed.");

            'attempt_loop: for attempt in 1..=5 {
                for (mode_idx, &ip_mode) in ip_modes.iter().enumerate() {
                    self.throttle().await;

                    let mut cmd = Command::new(&bin);
                    #[cfg(target_os = "windows")]
                    {
                        cmd.creation_flags(0x08000000);
                    }
                    cmd.kill_on_drop(true)
                        .arg("-sS")
                        .arg("-L")
                        .arg("--compressed")
                        .arg("--max-time")
                        .arg(TIMEOUT_SECS.to_string())
                        .arg("--connect-timeout")
                        .arg("10");

                    if ip_mode == 4 {
                        cmd.arg("-4");
                    } else if ip_mode == 6 {
                        cmd.arg("-6");
                    }

                    if !is_animepahe_curl {
                        cmd.arg("-w").arg(format!("{}%{{http_code}}", STATUS_MARKER));
                    }

                    if is_impersonate {
                        cmd.arg("--impersonate")
                            .arg(impersonate_profile_for_ua(&cfg.ua));
                    }

                    // Only attach AnimePahe's cf_clearance to animepahe domains.
                    // Do NOT send it to kwik.cx or CDNs, which triggers a Cloudflare block!
                    if is_animepahe {
                        let cookie_hdr = format_cf_cookie(&cfg.cf);
                        if !cookie_hdr.is_empty() {
                            cmd.arg("-b").arg(cookie_hdr);
                        }
                        if url.contains("/api") {
                            cmd.arg("-H")
                                .arg("Accept: application/json, text/javascript, */*; q=0.01")
                                .arg("-H")
                                .arg("X-Requested-With: XMLHttpRequest");
                        }
                    }

                    if !cfg.ua.trim().is_empty() {
                        let ua_trimmed = cfg.ua.trim();
                        cmd.arg("-A").arg(ua_trimmed);
                        if is_impersonate {
                            apply_chrome_ch_headers_to_cmd(&mut cmd, ua_trimmed);
                        }
                    }

                    let effective_ref = referer.or(if is_animepahe {
                        Some("https://animepahe.pw/")
                    } else {
                        None
                    });
                    if let Some(ref_url) = effective_ref {
                        cmd.arg("-H").arg(format!("Referer: {}", ref_url));
                        if is_m3u8_url(url) {
                            if let Some(origin) = crate::kwik::origin_of(ref_url) {
                                cmd.arg("-H").arg(format!("Origin: {}", origin));
                            }
                        }
                    }

                    cmd.arg(url);

                    let output_res = cmd.output().await;
                    match output_res {
                        Ok(output) => {
                            let raw_stdout = String::from_utf8_lossy(&output.stdout).to_string();
                            let (body_slice, http_code) = if is_animepahe_curl {
                                (raw_stdout.as_str(), None)
                            } else {
                                split_curl_status_marker(&raw_stdout)
                            };
                            let stdout_str = body_slice.to_string();
                            let stderr_str = String::from_utf8_lossy(&output.stderr).to_string();
                            let combined = format!("{}\n{}", stdout_str, stderr_str);
                            let lower_combined = combined.to_lowercase();

                            let is_rate_limit =
                                http_code == Some(429) || is_rate_limit_text(&lower_combined);

                            if is_rate_limit {
                                let backoff_ms =
                                    (1200 * (1u64 << attempt.min(4))).min(16_000) + (attempt * 150);
                                let is_cf_1015 = lower_combined.contains(RATE_LIMIT_MARKER)
                                    || lower_combined.contains("error 1015");
                                eprintln!(
                                    "[HttpClient] Rate limit reached on animepahe (curl 429/1015). Backing off for {}ms (attempt {}/5)...",
                                    backoff_ms, attempt
                                );
                                self.enforce_backoff(backoff_ms);
                                last_error = if is_cf_1015 {
                                    format!(
                                        "Cloudflare Error 1015: animepahe.pw rate-limited requests (HTTP 429 Too Many Requests). Backing off {}s...",
                                        backoff_ms / 1000
                                    )
                                } else {
                                    format!(
                                        "animepahe.pw rate-limited requests (HTTP 429 Too Many Requests). Backing off {}s...",
                                        backoff_ms / 1000
                                    )
                                };
                                if attempt < 5 {
                                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                                }
                                continue 'attempt_loop;
                            }

                            let http_ok = http_code
                                .map(|c| (200..400).contains(&c))
                                .unwrap_or_else(|| output.status.success());

                            let missing_impersonate_hint =
                                if !is_impersonate && !is_animepahe_curl {
                                    " (Note: curl-impersonate binary not found; plain curl cannot match browser TLS.)"
                                } else {
                                    ""
                                };

                            let is_cf_challenge =
                                is_cloudflare_challenge_body(Some(http_ok), &lower_combined)
                                    || http_code == Some(403);
                            let has_next_ip_mode = mode_idx + 1 < ip_modes.len();

                            if is_cf_challenge {
                                if has_next_ip_mode {
                                    continue;
                                }
                                return Err(format!(
                                    "Cloudflare is challenging this request (HTTP 403 challenge). Tap 'In-App Firefox Verification' or update cf_clearance in Settings.{missing_impersonate_hint}"
                                ));
                            }
                            if lower_combined.contains("sorry, you have been blocked")
                                || lower_combined.contains("cf-error-details")
                            {
                                if has_next_ip_mode {
                                    continue;
                                }
                                return Err(format!(
                                    "Cloudflare refused this request (IP or cookie blocked). Tap 'In-App Firefox Verification' or copy a fresh cf_clearance into Settings.{missing_impersonate_hint}"
                                ));
                            }
                            if http_code == Some(404) || http_code == Some(410) {
                                return Err(format!(
                                    "HTTP request failed with status code {}",
                                    http_code.unwrap()
                                ));
                            }
                            if matches!(http_code, Some(c) if c >= 500)
                                || is_transient_server_error_html(&lower_combined)
                            {
                                let code_label = http_code
                                    .map(|c| c.to_string())
                                    .unwrap_or_else(|| "5xx".to_string());
                                last_error = format!("HTTP server error ({})", code_label);
                                tokio::time::sleep(Duration::from_millis(800 * attempt)).await;
                                continue 'attempt_loop;
                            }

                            if output.status.success() && http_ok {
                                if ip_mode == 4 || ip_mode == 6 {
                                    if self.preferred_ip_family.swap(ip_mode, Ordering::Relaxed)
                                        != ip_mode
                                    {
                                        crate::config::persist_preferred_ip_family(ip_mode);
                                    }
                                }
                                return Ok(stdout_str);
                            } else {
                                // If an explicit -4 or -6 probe failed to connect (e.g. IPv6 unavailable),
                                // try the remaining IP mode before treating it as a hard failure.
                                if ip_mode != 0 && has_next_ip_mode {
                                    continue;
                                }
                                let stderr_str =
                                    String::from_utf8_lossy(&output.stderr).to_string();
                                last_error = if !stderr_str.trim().is_empty() {
                                    stderr_str
                                } else if let Some(code) = http_code {
                                    format!("HTTP request failed with status code {}", code)
                                } else {
                                    format!(
                                        "HTTP request failed with status code {:?}",
                                        output.status.code()
                                    )
                                };
                                break;
                            }
                        }
                        Err(_) => {
                            // If CLI execution fails (e.g. command not found or SELinux error), fall back to reqwest
                            return self.fetch_reqwest(url, referer, cfg).await;
                        }
                    }
                }

                tokio::time::sleep(Duration::from_millis(600 * attempt)).await;
            }

            Err(last_error)
        }
    }

    /// Fetches raw binary bytes (such as HLS AES-128 `mon.key` files, fMP4 init
    /// maps, or 403-fallback segments) through the browser-like client so
    /// Cloudflare TLS-fingerprint checks pass without corrupting non-UTF-8 bytes.
    pub async fn fetch_binary(
        &self,
        url: &str,
        referer: Option<&str>,
        cfg: &AppConfig,
    ) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "android")]
        {
            let is_animepahe = is_animepahe_url(url);
            if is_animepahe {
                self.throttle().await;
            }
            let cf_cookie = if is_animepahe { cfg.cf.as_str() } else { "" };
            crate::android::android_webview_fetch_bytes(url, referer, cf_cookie, &cfg.ua).await
        }

        #[cfg(not(target_os = "android"))]
        {
            let bin = Self::find_impersonate_binary();
            let bin_str = bin.to_string_lossy().to_string();
            let is_animepahe = is_animepahe_url(url);
            let mut last_error = String::from("Binary HTTP request failed.");

            for attempt in 1..=3 {
                if is_animepahe {
                    self.throttle().await;
                }

                let mut cmd = Command::new(&bin);
                #[cfg(target_os = "windows")]
                {
                    cmd.creation_flags(0x08000000);
                }
                cmd.kill_on_drop(true)
                    .arg("-sS")
                    .arg("--fail")
                    .arg("-L")
                    .arg("--compressed")
                    .arg("--max-time")
                    .arg(TIMEOUT_SECS.to_string())
                    .arg("--connect-timeout")
                    .arg("10")
                    .arg("-H")
                    .arg("Accept: */*");

                let bin_lower = bin_str.to_ascii_lowercase();
                let ip_mode = self.preferred_ip_family.load(Ordering::Relaxed);
                if ip_mode == 4 {
                    cmd.arg("-4");
                } else if ip_mode == 6 {
                    cmd.arg("-6");
                }

                if bin_lower.contains("impersonate") {
                    cmd.arg("--impersonate")
                        .arg(impersonate_profile_for_ua(&cfg.ua));
                }

                if is_animepahe {
                    let cookie_hdr = format_cf_cookie(&cfg.cf);
                    if !cookie_hdr.is_empty() {
                        cmd.arg("-b").arg(cookie_hdr);
                    }
                }

                if !cfg.ua.trim().is_empty() {
                    let ua_trimmed = cfg.ua.trim();
                    cmd.arg("-A").arg(ua_trimmed);
                    if bin_lower.contains("impersonate") {
                        apply_chrome_ch_headers_to_cmd(&mut cmd, ua_trimmed);
                    }
                }

                if let Some(ref_url) = referer.filter(|r| !r.is_empty()) {
                    cmd.arg("-H").arg(format!("Referer: {}", ref_url));
                    if let Some(origin) = crate::kwik::origin_of(ref_url) {
                        cmd.arg("-H").arg(format!("Origin: {}", origin));
                    }
                }

                cmd.arg(url);

                match cmd.output().await {
                    Ok(output) if output.status.success() => {
                        return Ok(output.stdout);
                    }
                    Ok(output) => {
                        let stderr_str = String::from_utf8_lossy(&output.stderr).trim().to_string();
                        if stderr_str.contains("403") {
                            last_error = format!("HTTP 403 Forbidden ({})", stderr_str);
                            if attempt >= 2 {
                                return Err(last_error);
                            }
                        } else if stderr_str.contains("404") || stderr_str.contains("410") {
                            return Err(format!("HTTP error ({})", stderr_str));
                        } else {
                            last_error = if !stderr_str.is_empty() {
                                stderr_str
                            } else {
                                format!(
                                    "Binary HTTP request failed with status {:?}",
                                    output.status.code()
                                )
                            };
                        }
                    }
                    Err(_) => {
                        return self.fetch_bytes_reqwest(url, referer, cfg).await;
                    }
                }

                if attempt < 3 {
                    tokio::time::sleep(Duration::from_millis(400 * attempt)).await;
                }
            }

            Err(last_error)
        }
    }

    #[cfg(not(target_os = "android"))]
    async fn fetch_bytes_reqwest(
        &self,
        url: &str,
        referer: Option<&str>,
        cfg: &AppConfig,
    ) -> Result<Vec<u8>, String> {
        let mut req = self
            .http
            .get(url)
            .header(reqwest::header::ACCEPT, "*/*")
            .header("sec-fetch-dest", "empty")
            .header("sec-fetch-mode", "cors")
            .header("sec-fetch-site", "cross-site");
        if !cfg.ua.trim().is_empty() {
            req = req.header(reqwest::header::USER_AGENT, cfg.ua.trim());
        }
        if let Some(ref_url) = referer.filter(|r| !r.is_empty()) {
            req = req.header(reqwest::header::REFERER, ref_url);
            if let Some(origin) = crate::kwik::origin_of(ref_url) {
                req = req.header(reqwest::header::ORIGIN, origin);
            }
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Binary request failed: {}", e))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("HTTP {}", status));
        }
        resp.bytes()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| format!("Failed reading binary response: {}", e))
    }

    pub async fn fetch_reqwest(
        &self,
        url: &str,
        referer: Option<&str>,
        cfg: &AppConfig,
    ) -> Result<String, String> {
        self.fetch_reqwest_with_client(&self.http, url, referer, cfg, 5)
            .await
    }

    async fn fetch_reqwest_with_client(
        &self,
        http_client: &reqwest::Client,
        url: &str,
        referer: Option<&str>,
        cfg: &AppConfig,
        max_attempts: u64,
    ) -> Result<String, String> {
        let is_animepahe = is_animepahe_url(url);
        let mut last_error = String::from("Request to animepahe failed.");
        let attempts = max_attempts.max(1);

        for attempt in 1..=attempts {
            self.throttle().await;

            let mut req = http_client.get(url);

            let ua = if !cfg.ua.trim().is_empty() {
                cfg.ua.trim()
            } else {
                "Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36"
            };
            req = req.header(reqwest::header::USER_AGENT, ua);
            if let Some(major) = extract_chrome_major(ua) {
                let sec_ch_ua = format!(
                    r#""Not A(Brand";v="99", "Google Chrome";v="{0}", "Chromium";v="{0}""#,
                    major
                );
                let is_mobile = if ua.contains("Mobile") { "?1" } else { "?0" };
                let platform = if ua.contains("Android") {
                    r#""Android""#
                } else if ua.contains("Windows") {
                    r#""Windows""#
                } else if ua.contains("Mac OS") {
                    r#""macOS""#
                } else {
                    r#""Linux""#
                };
                req = req.header("sec-ch-ua", sec_ch_ua);
                req = req.header("sec-ch-ua-mobile", is_mobile);
                req = req.header("sec-ch-ua-platform", platform);
            }
            let fetch_site = if is_animepahe {
                "same-origin"
            } else {
                "cross-site"
            };
            let is_manifest = is_m3u8_url(url);
            if is_manifest {
                req = req.header(reqwest::header::ACCEPT, "*/*");
                req = req.header("sec-fetch-dest", "empty");
                req = req.header("sec-fetch-mode", "cors");
                req = req.header("sec-fetch-site", fetch_site);
            } else if url.contains("/api") {
                req = req.header(
                    reqwest::header::ACCEPT,
                    "application/json, text/javascript, */*; q=0.01",
                );
                req = req.header("X-Requested-With", "XMLHttpRequest");
                req = req.header("sec-fetch-dest", "empty");
                req = req.header("sec-fetch-mode", "cors");
                req = req.header("sec-fetch-site", fetch_site);
            } else {
                req = req.header(
                    reqwest::header::ACCEPT,
                    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                );
                req = req.header("Upgrade-Insecure-Requests", "1");
                req = req.header("Sec-Fetch-User", "?1");
                req = req.header("sec-fetch-dest", "document");
                req = req.header("sec-fetch-mode", "navigate");
                req = req.header("sec-fetch-site", fetch_site);
            }
            req = req.header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9");

            if is_animepahe {
                let cookie_hdr = format_cf_cookie(&cfg.cf);
                if !cookie_hdr.is_empty() {
                    req = req.header(reqwest::header::COOKIE, cookie_hdr);
                }
            }

            let effective_ref = referer.or(if is_animepahe {
                Some("https://animepahe.pw/")
            } else {
                None
            });
            if let Some(ref_url) = effective_ref {
                req = req.header(reqwest::header::REFERER, ref_url);
                if is_manifest {
                    if let Some(origin) = crate::kwik::origin_of(ref_url) {
                        req = req.header(reqwest::header::ORIGIN, origin);
                    }
                }
            }

            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    let cf_mitigated = resp
                        .headers()
                        .get("cf-mitigated")
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.eq_ignore_ascii_case("challenge"))
                        .unwrap_or(false);
                    if cf_mitigated || (status == reqwest::StatusCode::FORBIDDEN && is_animepahe) {
                        return Err(String::from(
                            "Cloudflare is challenging this request (HTTP 403 challenge). Tap 'Solve Cloudflare' or update cf_clearance in Settings.",
                        ));
                    }

                    let is_429 =
                        status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.as_u16() == 429;

                    let retry_after_secs = if is_429 {
                        resp.headers()
                            .get(reqwest::header::RETRY_AFTER)
                            .and_then(|v| v.to_str().ok())
                            .and_then(|s| s.parse::<u64>().ok())
                    } else {
                        None
                    };

                    let text = match resp.text().await {
                        Ok(t) => t,
                        Err(e) => {
                            last_error = format!("Failed to read response body: {}", e);
                            tokio::time::sleep(Duration::from_millis(600 * attempt)).await;
                            continue;
                        }
                    };

                    let lower = text.to_lowercase();
                    let is_rate_limit = is_429
                        || text.contains(RATE_LIMIT_MARKER)
                        || lower.contains("too many requests")
                        || lower.contains("rate limit")
                        || lower.contains("error 1015");

                    if is_rate_limit {
                        let exp_ms =
                            (1200 * (1u64 << attempt.min(4))).min(16_000) + (attempt * 150);
                        let backoff_ms = retry_after_secs
                            .map(|secs| (secs.clamp(1, 30) * 1000).max(exp_ms))
                            .unwrap_or(exp_ms);
                        let is_cf_1015 = lower.contains(RATE_LIMIT_MARKER)
                            || lower.contains("error 1015");
                        eprintln!(
                            "[HttpClient] Rate limit reached on animepahe (HTTP {} / 1015). Backing off for {}ms (attempt {}/{})...",
                            status, backoff_ms, attempt, attempts
                        );
                        self.enforce_backoff(backoff_ms);
                        last_error = if is_cf_1015 {
                            format!(
                                "Cloudflare Error 1015: animepahe.pw rate-limited requests (HTTP 429 Too Many Requests). Backing off {}s...",
                                backoff_ms / 1000
                            )
                        } else {
                            format!(
                                "animepahe.pw rate-limited requests (HTTP 429 Too Many Requests). Backing off {}s...",
                                backoff_ms / 1000
                            )
                        };
                        if attempt < attempts {
                            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                        }
                        continue;
                    }

                    if is_cloudflare_challenge_body(Some(status.is_success()), &lower) {
                        return Err(String::from(
                            "Cloudflare is challenging this request (HTTP 403 challenge). Tap 'Solve Cloudflare' or update cf_clearance in Settings.",
                        ));
                    }
                    if lower.contains("sorry, you have been blocked")
                        || lower.contains("cf-error-details")
                    {
                        return Err(String::from(
                            "Cloudflare refused this request (IP or cookie blocked). Tap 'Solve Cloudflare' or copy a fresh cf_clearance into Settings.",
                        ));
                    }

                    if status.is_success() {
                        return Ok(text);
                    } else if status == reqwest::StatusCode::NOT_FOUND
                        || status == reqwest::StatusCode::GONE
                        || status == reqwest::StatusCode::FORBIDDEN
                    {
                        return Err(format!("HTTP request failed with status code {}", status));
                    } else {
                        last_error = format!("HTTP request failed with status code {}", status);
                    }
                }
                Err(err) => {
                    last_error = format!("HTTP client request failed: {}", err);
                }
            }

            if attempt < attempts {
                tokio::time::sleep(Duration::from_millis(600 * attempt)).await;
            }
        }

        Err(last_error)
    }

    pub async fn fetch_json(
        &self,
        url: &str,
        referer: Option<&str>,
        cfg: &AppConfig,
    ) -> Result<serde_json::Value, String> {
        let body = self.fetch(url, referer, cfg).await?;
        let trimmed = body.trim();
        if trimmed.is_empty() {
            return Err(
                "animepahe.pw returned an empty response — slug may have rotated.".to_string(),
            );
        }
        serde_json::from_str(trimmed).map_err(|e| {
            let lower = trimmed.to_ascii_lowercase();
            if lower.contains("<html") || lower.starts_with("<!doctype") || trimmed.starts_with('<') {
                "animepahe.pw returned HTML instead of JSON — slug may have rotated or cookie expired.".to_string()
            } else {
                format!("Failed to parse JSON response: {}", e)
            }
        })
    }

    pub async fn fetch_bytes(
        &self,
        url: &str,
        referer: Option<&str>,
        cfg: &AppConfig,
    ) -> Result<(Vec<u8>, String), String> {
        let is_animepahe = is_animepahe_url(url);
        let mut last_error = String::from("Failed to download image.");

        for attempt in 1..=3 {
            // Images / posters are hosted on high-bandwidth CDNs; do not throttle them.
            let mut req = self.http.get(url);

            let ua = if !cfg.ua.trim().is_empty() {
                cfg.ua.trim()
            } else {
                "Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36"
            };
            req = req.header(reqwest::header::USER_AGENT, ua);
            req = req.header(
                reqwest::header::ACCEPT,
                "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
            );
            req = req.header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9");

            if is_animepahe {
                let cookie_hdr = format_cf_cookie(&cfg.cf);
                if !cookie_hdr.is_empty() {
                    req = req.header(reqwest::header::COOKIE, cookie_hdr);
                }
            }

            let effective_ref = referer.or(if is_animepahe {
                Some("https://animepahe.pw/")
            } else {
                None
            });
            if let Some(ref_url) = effective_ref {
                req = req.header(reqwest::header::REFERER, ref_url);
            }

            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if status.is_success() {
                        let content_type = resp
                            .headers()
                            .get(reqwest::header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("image/jpeg")
                            .to_string();
                        match resp.bytes().await {
                            Ok(bytes) => return Ok((bytes.to_vec(), content_type)),
                            Err(e) => {
                                last_error = format!("Failed to read image bytes: {}", e);
                            }
                        }
                    } else {
                        last_error = format!("HTTP request failed with status code {}", status);
                        if status == reqwest::StatusCode::FORBIDDEN
                            || status == reqwest::StatusCode::NOT_FOUND
                            || status == reqwest::StatusCode::GONE
                        {
                            return Err(last_error);
                        }
                    }
                }
                Err(err) => {
                    last_error = format!("HTTP client request failed: {}", err);
                }
            }

            tokio::time::sleep(Duration::from_millis(400 * attempt)).await;
        }

        Err(last_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn animepahe_url_checks_hostname_only() {
        assert!(is_animepahe_url("https://animepahe.pw/api?m=search&q=test"));
        assert!(is_animepahe_url("https://i.animepahe.com/posters/1.jpg"));
        assert!(is_animepahe_url("https://animepahe.si/anime/abc"));
        assert!(!is_animepahe_url("https://kwik.cx/e/123?ref=animepahe.pw"));
        assert!(!is_animepahe_url("https://evil-animepahe.pw/api"));
        assert!(!is_animepahe_url("not-a-url"));
    }

    #[test]
    fn rate_limit_detection_ignores_bare_429_numbers() {
        assert!(!is_rate_limit_text("episode 429 released (429 mb)"));
        assert!(is_rate_limit_text("http/2 429 \n too many requests"));
        assert!(is_rate_limit_text(
            "curl: (22) the requested url returned error: 429"
        ));
        assert!(is_rate_limit_text("cloudflare error code: 1015"));
    }

    #[test]
    fn cloudflare_challenge_avoids_false_positives_on_200_ok() {
        assert!(!is_cloudflare_challenge_body(
            Some(true),
            r#"{"title":"just a moment... in time"}"#
        ));
        assert!(!is_cloudflare_challenge_body(
            Some(true),
            r#"<html><head><title>Episode 4 :: animepahe</title></head><body><script>var u='/cdn-cgi/challenge-platform/scripts/precursor/main.js?ray=abc';</script></body></html>"#
        ));
        assert!(is_cloudflare_challenge_body(
            Some(false),
            "just a moment... please wait"
        ));
        assert!(is_cloudflare_challenge_body(
            Some(true),
            "<html><head><title>just a moment...</title></head><body>_cf_chl_opt</body></html>"
        ));
        assert!(is_cloudflare_challenge_body(
            Some(true),
            "<html><head><title>attention required! | cloudflare</title></head></html>"
        ));
    }

    #[test]
    fn chrome_major_version_extracted_only_for_chromium_uas() {
        assert_eq!(
            extract_chrome_major("Mozilla/5.0 Chrome/134.0.0.0 Mobile Safari/537.36"),
            Some("134")
        );
        assert_eq!(
            extract_chrome_major(
                "Mozilla/5.0 (X11; Linux x86_64; rv:147.0) Gecko/20100101 Firefox/147.0"
            ),
            None
        );
    }

    #[test]
    fn format_cf_cookie_handles_raw_or_prefixed_or_delimited() {
        assert_eq!(format_cf_cookie(""), "");
        assert_eq!(format_cf_cookie("   "), "");
        assert_eq!(format_cf_cookie("abc123xyz"), "cf_clearance=abc123xyz");
        assert_eq!(
            format_cf_cookie("cf_clearance=abc123xyz"),
            "cf_clearance=abc123xyz"
        );
        assert_eq!(
            format_cf_cookie("cf_clearance=\"abc123xyz\"; path=/; domain=.animepahe.pw"),
            "cf_clearance=abc123xyz"
        );
        assert_eq!(
            format_cf_cookie("  cf_clearance=abc123xyz; other=value  "),
            "cf_clearance=abc123xyz"
        );
        assert_eq!(format_cf_cookie("cf_clearance="), "");
        assert_eq!(format_cf_cookie("cf_clearance=\"\"; path=/"), "");
        assert_eq!(format_cf_cookie("session=foo"), "");
    }

    #[test]
    fn is_cloudflare_error_detects_all_challenge_variants() {
        assert!(is_cloudflare_error(
            "Cloudflare is challenging this request (HTTP 403 challenge). Tap 'Solve Cloudflare' or update cf_clearance in Settings."
        ));
        assert!(is_cloudflare_error(
            "Cloudflare refused this request (IP or cookie blocked)."
        ));
        assert!(is_cloudflare_error("cloudflare error 1015"));
        assert!(is_cloudflare_error("status code 403"));
        assert!(is_cloudflare_error("just a moment... please wait"));
        assert!(is_cloudflare_error(
            "Cloudflare Error 1015: animepahe.pw rate-limited requests (HTTP 429 Too Many Requests). Backing off 2s..."
        ));
        assert!(!is_cloudflare_error(
            "animepahe.pw rate-limited requests (HTTP 429 Too Many Requests). Backing off 2s..."
        ));
        assert!(!is_cloudflare_error("connection reset by peer"));
        assert!(!is_cloudflare_error("file not found (404)"));
    }

    #[test]
    fn curl_status_marker_splits_body_and_code() {
        let (body, code) = split_curl_status_marker("{\"ok\":true}\n__PAHE_STATUS__:200\n");
        assert_eq!(body, "{\"ok\":true}");
        assert_eq!(code, Some(200));

        let (body2, code2) = split_curl_status_marker("<html>502</html>\n__PAHE_STATUS__:502");
        assert_eq!(body2, "<html>502</html>");
        assert_eq!(code2, Some(502));

        let (body3, code3) = split_curl_status_marker("plain body without marker");
        assert_eq!(body3, "plain body without marker");
        assert_eq!(code3, None);
    }

    #[test]
    fn transient_server_error_html_detected() {
        assert!(is_transient_server_error_html(
            "<html><head><title>502 bad gateway</title></head></html>"
        ));
        assert!(is_transient_server_error_html(
            "<html><body><h1>503 service temporarily unavailable</h1></body></html>"
        ));
        assert!(!is_transient_server_error_html(
            "<html><head><title>animepahe</title></head></html>"
        ));
    }

    #[test]
    fn enforce_backoff_never_shrinks_existing_window() {
        let client = HttpClient::new();
        client.enforce_backoff(10_000);
        let first = client.last_request.load(Ordering::Relaxed);
        client.enforce_backoff(500);
        let second = client.last_request.load(Ordering::Relaxed);
        assert!(second >= first);
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn impersonate_profile_matches_browser_family() {
        assert_eq!(
            impersonate_profile_for_ua(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0"
            ),
            "firefox155"
        );
        assert_eq!(
            impersonate_profile_for_ua(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/145.0.0.0 Safari/537.36"
            ),
            "chrome145"
        );
    }
}
