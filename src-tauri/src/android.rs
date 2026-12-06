//! Android platform helpers for `paheflow_core`.
//!
//! Provides pure-Rust HTTP fallbacks for `client.rs` (`android_webview_fetch` and
//! `android_webview_fetch_bytes`) and a post-download hook for `hls.rs` when
//! building the Tauri Android shared library (`aarch64-linux-android`, etc.).

use std::time::Duration;

fn build_android_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed creating Android HTTP client: {e}"))
}

fn format_cookie_header(cf_cookie: &str) -> String {
    crate::client::format_cf_cookie(cf_cookie)
}

pub async fn android_webview_fetch(
    url: &str,
    referer: Option<&str>,
    cf_cookie: &str,
    ua: &str,
) -> Result<String, String> {
    let client = build_android_client()?;
    let mut req = client.get(url);

    let effective_ua = if ua.trim().is_empty() {
        "Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36"
    } else {
        ua.trim()
    };
    req = req
        .header(reqwest::header::USER_AGENT, effective_ua)
        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9");

    if let Some(major) = crate::client::extract_chrome_major(effective_ua) {
        let sec_ch_ua = format!(
            r#""Not A(Brand";v="99", "Google Chrome";v="{0}", "Chromium";v="{0}""#,
            major
        );
        let is_mobile = if effective_ua.contains("Mobile") {
            "?1"
        } else {
            "?0"
        };
        let platform = if effective_ua.contains("Android") {
            r#""Android""#
        } else {
            r#""Linux""#
        };
        req = req
            .header("sec-ch-ua", sec_ch_ua)
            .header("sec-ch-ua-mobile", is_mobile)
            .header("sec-ch-ua-platform", platform);
    }

    let is_animepahe = crate::client::is_animepahe_url(url);
    let fetch_site = if is_animepahe {
        "same-origin"
    } else {
        "cross-site"
    };

    if url.contains("/api") {
        req = req
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/javascript, */*; q=0.01",
            )
            .header("X-Requested-With", "XMLHttpRequest")
            .header("Sec-Fetch-Dest", "empty")
            .header("Sec-Fetch-Mode", "cors")
            .header("Sec-Fetch-Site", fetch_site);
    } else {
        req = req
            .header(
                reqwest::header::ACCEPT,
                "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            )
            .header("Upgrade-Insecure-Requests", "1")
            .header("Sec-Fetch-Dest", "document")
            .header("Sec-Fetch-Mode", "navigate")
            .header("Sec-Fetch-Site", fetch_site)
            .header("Sec-Fetch-User", "?1");
    }

    let cookie_hdr = format_cookie_header(cf_cookie);
    if !cookie_hdr.is_empty() {
        req = req.header(reqwest::header::COOKIE, cookie_hdr);
    }
    let effective_ref = referer.filter(|r| !r.is_empty()).or(if is_animepahe {
        Some("https://animepahe.pw/")
    } else {
        None
    });
    if let Some(ref_url) = effective_ref {
        req = req.header(reqwest::header::REFERER, ref_url);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Android HTTP request failed: {e}"))?;
    let status = resp.status();
    let cf_mitigated = resp
        .headers()
        .get("cf-mitigated")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.eq_ignore_ascii_case("challenge"))
        .unwrap_or(false);

    if cf_mitigated || status == reqwest::StatusCode::FORBIDDEN {
        return Err(
            "Cloudflare is challenging this request (HTTP 403 challenge). Tap 'Solve Cloudflare' or update cf_clearance in Settings."
                .to_string(),
        );
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("HTTP 429 Too Many Requests (rate limit)".to_string());
    }
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }

    resp.text()
        .await
        .map_err(|e| format!("Failed reading Android HTTP response: {e}"))
}

pub async fn android_webview_fetch_bytes(
    url: &str,
    referer: Option<&str>,
    cf_cookie: &str,
    ua: &str,
) -> Result<Vec<u8>, String> {
    let client = build_android_client()?;
    let mut req = client.get(url).header(reqwest::header::ACCEPT, "*/*");

    if !ua.trim().is_empty() {
        req = req.header(reqwest::header::USER_AGENT, ua.trim());
    }
    let cookie_hdr = format_cookie_header(cf_cookie);
    if !cookie_hdr.is_empty() {
        req = req.header(reqwest::header::COOKIE, cookie_hdr);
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
        .map_err(|e| format!("Android binary HTTP request failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }

    resp.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("Failed reading Android binary response: {e}"))
}

pub fn android_post_download(mp4_path: &str) {
    let _ = mp4_path;
}
