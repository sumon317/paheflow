use axum::{
    body::Body,
    extract::{Query, State},
    http::{header, HeaderMap, HeaderName, Method, Request, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use futures_util::stream::Stream;

use std::collections::HashMap;
use std::convert::Infallible;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::api;
use crate::client::HttpClient;
use crate::config::{public_config, read_config, resource_dir, write_config, PublicConfig};
use crate::library;
use crate::runner::Runner;
use crate::stream::{StreamManager, StreamProxyError, StreamResolveRequest};

pub struct AppState {
    pub client: HttpClient,
    pub runner: Arc<Runner>,
    pub stream_manager: Arc<StreamManager>,
    pub token: String,
    pub last_credential_sync_at: Arc<AtomicU64>,
}

impl AppState {
    pub fn mark_credential_sync(&self) {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.last_credential_sync_at
            .store(now_ms, Ordering::SeqCst);
    }
}

pub fn generate_token() -> String {
    if let Ok(env_token) = std::env::var("ANIMEPAHE_APP_TOKEN") {
        let trimmed = env_token.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let mut bytes = [0u8; 18];
    for b in &mut bytes {
        *b = fastrand::u8(..);
    }
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn create_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/index.html", get(serve_index))
        .route("/assets/*path", get(serve_client_asset))
        .route("/static/*path", get(serve_static))
        .route("/api/state", get(get_state))
        .route("/api/config", get(get_config).post(post_config))
        .route("/api/health", get(get_health))
        .route("/api/deps", get(get_deps))
        .route("/api/catalog", get(get_catalog))
        .route("/api/search", get(get_search))
        .route("/api/latest", get(get_latest_releases))
        .route("/api/latest/meta", post(post_latest_meta))
        .route("/api/thumb", get(get_thumbnail))
        .route("/api/episodes", get(get_episodes))
        .route("/api/episode-options", get(get_episode_options))
        .route("/api/status", get(get_status))
        .route("/api/logs", get(get_logs))
        .route("/api/events", get(get_events))
        .route("/api/run", post(post_run))
        .route("/api/queue", post(post_queue))
        .route("/api/queue/remove", post(post_queue_remove))
        .route("/api/queue/clear", post(post_queue_clear))
        .route("/api/queue/pause", post(post_queue_pause))
        .route("/api/queue/resume", post(post_queue_resume))
        .route("/api/queue/ep/pause", post(post_queue_ep_pause))
        .route("/api/queue/ep/resume", post(post_queue_ep_resume))
        .route("/api/queue/ep/remove", post(post_queue_ep_remove))
        .route("/api/queue/ep/move-up", post(post_queue_ep_move_up))
        .route("/api/queue/group/pause", post(post_queue_group_pause))
        .route("/api/queue/group/resume", post(post_queue_group_resume))
        .route("/api/pause", post(post_pause))
        .route("/api/resume", post(post_resume))
        .route("/api/stop", post(post_stop))
        .route("/api/shutdown", post(post_shutdown))
        .route("/api/clear-logs", post(post_clear_logs))
        .route("/api/library", get(get_library))
        .route("/api/library/delete", post(post_library_delete))
        .route(
            "/api/library/delete-folder",
            post(post_library_delete_folder),
        )
        .route("/api/open", post(post_open))
        .route("/api/check-update", get(get_check_update))
        .route("/api/apply-update", post(post_apply_update))
        .route("/api/test-connection", post(post_test_connection))
        .route("/api/pick-folder", post(post_pick_folder))
        .route("/api/sync-credentials", post(post_sync_credentials))
        .route("/api/auto-detect-cookie", post(post_auto_detect_cookie))
        .route("/api/open-cf-page", post(post_open_cf_page))
        .route("/api/stream/resolve", post(post_stream_resolve))
        .route("/api/stream/close", post(post_stream_close))
        .route(
            "/api/stream/hls/:id/playlist.m3u8",
            get(get_stream_playlist),
        )
        .route("/api/stream/hls/:id/key/:idx", get(get_stream_key))
        .route("/api/stream/hls/:id/map/:idx", get(get_stream_map))
        .route("/api/stream/hls/:id/seg/:idx", get(get_stream_segment))
        .layer(extension_cors())
        .layer(middleware::from_fn(validate_host))
        .with_state(state)
}

/// Only browser extensions need cross-origin access (the auto-sync feature).
/// Regular web pages receive no CORS permission.
fn extension_cors() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _parts| {
            let value = origin.as_bytes();
            value.starts_with(b"chrome-extension://") || value.starts_with(b"moz-extension://")
        }))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE, HeaderName::from_static("x-app-token")])
}

fn host_is_allowed(host: &str) -> bool {
    let host = host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }

    let hostname = if let Some(rest) = host.strip_prefix('[') {
        match rest.split_once(']') {
            Some((inside, remainder)) if remainder.is_empty() || remainder.starts_with(':') => {
                inside
            }
            _ => return false,
        }
    } else if host.matches(':').count() > 1 {
        // Unbracketed IPv6 literal.
        host.as_str()
    } else {
        host.split(':').next().unwrap_or(&host)
    };

    matches!(hostname, "127.0.0.1" | "localhost" | "::1")
}

/// Reject DNS-rebinding attempts: only loopback host names may reach the GUI.
async fn validate_host(request: Request<Body>, next: Next) -> Response {
    let allowed = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(host_is_allowed)
        .unwrap_or(false);

    if !allowed {
        return (
            StatusCode::FORBIDDEN,
            "Invalid Host header. This server only accepts loopback requests.",
        )
            .into_response();
    }

    next.run(request).await
}

fn check_token(headers: &HeaderMap, state: &AppState) -> bool {
    headers
        .get("X-App-Token")
        .and_then(|value| value.to_str().ok())
        .map(|token| token == state.token)
        .unwrap_or(false)
}

/// `EventSource` cannot set request headers, so the SSE endpoint may also use
/// `?token=...`. Every other route requires the header.
fn check_token_any(headers: &HeaderMap, query: &HashMap<String, String>, state: &AppState) -> bool {
    check_token(headers, state)
        || query
            .get("token")
            .map(|token| token == &state.token)
            .unwrap_or(false)
}

fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(',').any(|enc| {
                enc.trim().eq_ignore_ascii_case("gzip")
                    || enc.trim().to_ascii_lowercase().starts_with("gzip;")
            })
        })
        .unwrap_or(false)
}

fn has_explicit_resource_override() -> bool {
    std::env::var_os("ANIMEPAHE_GUI_RESOURCES")
        .map(|v| !v.is_empty())
        .unwrap_or(false)
}

async fn serve_index(headers: HeaderMap, State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let res_root = resource_dir();
    let html = fs::read_to_string(res_root.join("dist").join("client").join("index.html"))
        .or_else(|_| fs::read_to_string(res_root.join("static").join("index.html")))
        .ok()
        .or_else(|| {
            crate::assets::lookup_dist_asset("index.html")
                .and_then(|b| std::str::from_utf8(b).ok().map(str::to_string))
        })
        .unwrap_or_else(|| {
            "<!DOCTYPE html><html><head><meta name=\"app-token\" content=\"__APP_TOKEN__\"></head><body><h1>PaheFlow frontend not built. Run npm run build.</h1></body></html>".to_string()
        });
    let replaced = html.replace("__APP_TOKEN__", &state.token);

    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::VARY, "Accept-Encoding")
        .header("X-Content-Type-Options", "nosniff");

    if accepts_gzip(&headers) {
        if let Some(gz) = crate::assets::gzip_dynamic(replaced.as_bytes()) {
            builder = builder.header(header::CONTENT_ENCODING, "gzip");
            return builder.body(Body::from(gz)).unwrap();
        }
    }

    builder.body(Body::from(replaced)).unwrap()
}

async fn serve_client_asset(
    headers: HeaderMap,
    axum::extract::Path(path): axum::extract::Path<String>,
) -> impl IntoResponse {
    let clean_rel = path.trim_start_matches(['/', '\\']);
    if clean_rel.is_empty() || clean_rel.contains("..") {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::from("Asset not found"))
            .unwrap();
    }

    let assets_root = resource_dir().join("dist").join("client").join("assets");
    let loaded = if let Some(file_path) = resolve_static_in(&assets_root, clean_rel) {
        let mime = mime_guess::from_path(&file_path).first_or_octet_stream();
        fs::read(&file_path)
            .ok()
            .map(|bytes| (mime.to_string(), bytes))
    } else {
        None
    }
    .or_else(|| {
        let key = format!("assets/{}", clean_rel.replace('\\', "/"));
        crate::assets::lookup_dist_asset(&key).map(|bytes| {
            let mime = mime_guess::from_path(&key).first_or_octet_stream();
            (mime.to_string(), bytes.to_vec())
        })
    });

    let Some((mime, bytes)) = loaded else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::from("Asset not found"))
            .unwrap();
    };

    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, mime.as_str())
        .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
        .header(header::VARY, "Accept-Encoding")
        .header("X-Content-Type-Options", "nosniff");
    if accepts_gzip(&headers) && should_gzip_mime(mime.as_str()) {
        if let Some(gz) = crate::assets::gzip_dynamic(&bytes) {
            builder = builder.header(header::CONTENT_ENCODING, "gzip");
            return builder.body(Body::from(gz)).unwrap();
        }
    }
    builder.body(Body::from(bytes)).unwrap()
}

/// Resolve a request path below `static/`, rejecting traversal and symlink
/// escapes. Returns `None` for anything that is not an existing regular file
/// inside the static directory.
fn resolve_static_in(root: &Path, raw_path: &str) -> Option<PathBuf> {
    let canonical_root = root.canonicalize().ok()?;
    let candidate = root.join(raw_path.trim_start_matches(['/', '\\']));
    let canonical = candidate.canonicalize().ok()?;
    if canonical.starts_with(&canonical_root) && canonical.is_file() {
        Some(canonical)
    } else {
        None
    }
}

fn resolve_static_file(raw_path: &str) -> Option<PathBuf> {
    resolve_static_in(&resource_dir().join("static"), raw_path)
}

fn should_gzip_mime(mime: &str) -> bool {
    mime.starts_with("text/")
        || mime.contains("javascript")
        || mime.contains("json")
        || mime.contains("svg")
}

fn serve_embedded_asset(headers: &HeaderMap, asset: crate::assets::EmbeddedAsset) -> Response {
    if let Some(if_none_match) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    {
        if if_none_match.trim() == asset.etag {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, asset.etag)
                .header(header::CACHE_CONTROL, "no-cache")
                .header(header::VARY, "Accept-Encoding")
                .body(Body::empty())
                .unwrap();
        }
    }

    let mut builder = Response::builder()
        .header(header::CONTENT_TYPE, asset.content_type)
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::ETAG, asset.etag)
        .header(header::VARY, "Accept-Encoding")
        .header("X-Content-Type-Options", "nosniff");

    if accepts_gzip(headers) {
        builder = builder.header(header::CONTENT_ENCODING, "gzip");
        builder.body(Body::from(asset.gzip)).unwrap()
    } else {
        builder.body(Body::from(asset.raw)).unwrap()
    }
}

async fn serve_static(
    headers: HeaderMap,
    axum::extract::Path(path): axum::extract::Path<String>,
) -> impl IntoResponse {
    if !has_explicit_resource_override() {
        if let Some(asset) = crate::assets::lookup_static(&path) {
            return serve_embedded_asset(&headers, asset);
        }
    }

    let Some(file_path) = resolve_static_file(&path) else {
        if let Some(asset) = crate::assets::lookup_static(&path) {
            return serve_embedded_asset(&headers, asset);
        }
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::from("Static file not found"))
            .unwrap();
    };

    let etag = fs::metadata(&file_path).ok().and_then(|meta| {
        let mtime = meta
            .modified()
            .ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos();
        Some(format!("\"{:x}-{:x}\"", meta.len(), mtime))
    });

    if let (Some(ref tag), Some(if_none_match)) = (
        &etag,
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
    ) {
        if if_none_match.trim() == tag.as_str() {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, tag.as_str())
                .header(header::CACHE_CONTROL, "no-cache")
                .header(header::VARY, "Accept-Encoding")
                .body(Body::empty())
                .unwrap();
        }
    }

    let mime = mime_guess::from_path(&file_path).first_or_octet_stream();
    match fs::read(&file_path) {
        Ok(bytes) => {
            let mut builder = Response::builder()
                .header(header::CONTENT_TYPE, mime.as_ref())
                .header(header::CACHE_CONTROL, "no-cache")
                .header(header::VARY, "Accept-Encoding")
                .header("X-Content-Type-Options", "nosniff");
            if let Some(ref tag) = etag {
                builder = builder.header(header::ETAG, tag.as_str());
            }
            if accepts_gzip(&headers) && should_gzip_mime(mime.as_ref()) {
                if let Some(gz) = crate::assets::gzip_dynamic(&bytes) {
                    builder = builder.header(header::CONTENT_ENCODING, "gzip");
                    return builder.body(Body::from(gz)).unwrap();
                }
            }
            builder.body(Body::from(bytes)).unwrap()
        }
        Err(_) => Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .body(Body::from("Error reading static file"))
            .unwrap(),
    }
}

async fn get_health(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let cfg = read_config();
    Ok(Json(serde_json::json!({
        "cfConfigured": !cfg.cf.trim().is_empty(),
        "uaConfigured": !cfg.ua.trim().is_empty(),
        "cfLength": cfg.cf.trim().len(),
        "error": ""
    })))
}

#[cfg(target_os = "android")]
fn deps_payload() -> serde_json::Value {
    serde_json::json!([
        {
            "name": "Cloudflare client",
            "purpose": "Built-in native HTTP client & in-app web solver",
            "required": true,
            "found": true,
            "path": "native-rust"
        },
        {
            "name": "Rust Engine",
            "purpose": "Built-in concurrent HLS downloader & unpacker",
            "required": true,
            "found": true,
            "path": "native-rust"
        },
        {
            "name": "Stream Assembler",
            "purpose": "Built-in video/audio stream multiplexer (replaces ffmpeg)",
            "required": true,
            "found": true,
            "path": "native-rust"
        },
        {
            "name": "Media Player",
            "purpose": "Android system media player (VLC, MX Player, Gallery)",
            "required": false,
            "found": true,
            "path": "android-system"
        }
    ])
}

#[cfg(not(target_os = "android"))]
fn deps_payload() -> serde_json::Value {
    let ffmpeg_path = crate::hls::find_ffmpeg();
    let mpv_path = which::which("mpv").ok();
    let cf_client = HttpClient::find_cf_client();

    serde_json::json!([
        {
            "name": "Cloudflare client",
            "purpose": "Cloudflare bypass (curl-impersonate or animepahe-curl)",
            "required": true,
            "found": cf_client.is_some(),
            "path": cf_client
                .as_ref()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default()
        },
        {
            "name": "Rust Engine",
            "purpose": "Built-in concurrent HLS downloader & unpacker",
            "required": true,
            "found": true,
            "path": "native-rust"
        },
        {
            "name": "Stream Assembler",
            "purpose": "Built-in MPEG-TS to MP4 multiplexer (no external ffmpeg required)",
            "required": true,
            "found": true,
            "path": "native-rust"
        },
        {
            "name": "ffmpeg",
            "purpose": "Optional fallback for non-H.264/AAC stream remuxing",
            "required": false,
            "found": ffmpeg_path.is_some(),
            "path": ffmpeg_path
                .as_ref()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default()
        },
        {
            "name": "mpv",
            "purpose": "Optional: play a playlist link",
            "required": false,
            "found": mpv_path.is_some(),
            "path": mpv_path
                .as_ref()
                .map(|path| path.to_string_lossy().to_string())
                .unwrap_or_default()
        }
    ])
}

async fn get_deps(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(Json(deps_payload()))
}

async fn get_config(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<PublicConfig>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let cfg = read_config();
    Ok(Json(public_config(&cfg)))
}

async fn post_config(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<PublicConfig>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }

    let mut current = read_config();
    let previous_download_dir = current.download_dir.clone();
    if let Some(cf) = body.get("cf").and_then(|v| v.as_str()) {
        current.cf = cf.trim().to_string();
    }
    if let Some(ua) = body.get("ua").and_then(|v| v.as_str()) {
        current.ua = ua.trim().to_string();
    }
    if let Some(frags) = body
        .get("concurrent_fragments")
        .or_else(|| body.get("concurrentFragments"))
        .and_then(|v| v.as_u64())
    {
        current.concurrent_fragments = frags as usize;
    }
    if let Some(eps) = body
        .get("concurrent_episodes")
        .or_else(|| body.get("concurrentEpisodes"))
        .and_then(|v| v.as_u64())
    {
        current.concurrent_episodes = eps as usize;
    }
    let mut download_dir_changed = false;
    if let Some(ddir) = body.get("download_dir").and_then(|v| v.as_str()) {
        let normalized = crate::config::normalize_download_dir_input(ddir);
        if normalized != previous_download_dir {
            current.download_dir = normalized;
            download_dir_changed = true;
        }
    }

    if download_dir_changed && current.download_dir.is_some() {
        let resolved = crate::config::resolve_download_dir(&current);
        let default_dir = crate::config::default_download_dir();
        if resolved != default_dir {
            if let Err(e) = crate::config::check_dir_writable(&resolved) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                ));
            }
        }
    }

    let saved = write_config(current).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e })),
        )
    })?;
    Ok(Json(public_config(&saved)))
}

async fn post_sync_credentials(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "ok": false, "error": "Invalid or missing session token" })),
        ));
    }

    let mut current = read_config();
    let mut updated = false;

    if let Some(cf) = body.get("cf").and_then(|v| v.as_str()) {
        let trimmed = cf.trim();
        if !trimmed.is_empty() {
            current.cf = trimmed.to_string();
            updated = true;
        }
    }

    if let Some(ua) = body.get("ua").and_then(|v| v.as_str()) {
        let trimmed = ua.trim();
        if !trimmed.is_empty() {
            current.ua = trimmed.to_string();
            updated = true;
        }
    }

    if updated {
        let saved = write_config(current).map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "ok": false, "error": e })),
            )
        })?;
        state.mark_credential_sync();
        println!(
            "[Extension Sync] Cloudflare credentials automatically updated from browser extension."
        );
        Ok(Json(serde_json::json!({
            "ok": true,
            "message": "Credentials updated successfully",
            "config": public_config(&saved)
        })))
    } else {
        Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "ok": false, "error": "No cf or ua fields provided" })),
        ))
    }
}

async fn get_state(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }

    let cfg = read_config();
    let job_snap = state.runner.snapshot(false).await;
    let catalog_items = api::catalog();

    Ok(Json(serde_json::json!({
        "config": public_config(&cfg),
        "health": {
            "cfConfigured": !cfg.cf.trim().is_empty(),
            "uaConfigured": !cfg.ua.trim().is_empty(),
            "cfLength": cfg.cf.trim().len(),
            "error": ""
        },
        "dependencies": deps_payload(),
        "catalog": { "items": catalog_items },
        "job": job_snap
    })))
}

pub fn is_version_newer(latest: &str, current: &str) -> bool {
    let parse_nums = |s: &str| -> Vec<u32> {
        s.split('.')
            .filter_map(|p| {
                let digits: String = p.chars().take_while(|c| c.is_ascii_digit()).collect();
                digits.parse::<u32>().ok()
            })
            .collect()
    };
    let v_latest = parse_nums(latest);
    let v_current = parse_nums(current);
    for (l, c) in v_latest.iter().zip(v_current.iter()) {
        if l > c {
            return true;
        }
        if l < c {
            return false;
        }
    }
    v_latest.len() > v_current.len() && v_latest[v_current.len()..].iter().any(|&x| x > 0)
}

async fn get_check_update(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }

    let current_version = env!("CARGO_PKG_VERSION");
    let client = reqwest::Client::builder()
        .user_agent(format!("PaheFlow/{}", current_version))
        .timeout(std::time::Duration::from_secs(6))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let repo = crate::updater::default_repo();
    let url = format!("https://api.github.com/repos/{}/releases/latest", repo);
    let resp = match client.get(url).send().await {
        Ok(r) => r,
        Err(e) => {
            return Ok(Json(serde_json::json!({
                "ok": false,
                "update_available": false,
                "current_version": current_version,
                "error": format!("Network error: {}", e)
            })));
        }
    };

    if !resp.status().is_success() {
        return Ok(Json(serde_json::json!({
            "ok": false,
            "update_available": false,
            "current_version": current_version,
            "error": format!("GitHub returned status {}", resp.status())
        })));
    }

    let release: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            return Ok(Json(serde_json::json!({
                "ok": false,
                "update_available": false,
                "current_version": current_version,
                "error": format!("Failed to parse release JSON: {}", e)
            })));
        }
    };

    let tag = release
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let clean_tag = tag.trim_start_matches('v');
    let title = release.get("name").and_then(|v| v.as_str()).unwrap_or(tag);
    let body = release.get("body").and_then(|v| v.as_str()).unwrap_or("");
    let html_url = release
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let empty_assets: Vec<serde_json::Value> = Vec::new();
    let assets = release
        .get("assets")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty_assets);
    let selected = crate::updater::select_release_asset(assets);

    let is_newer = is_version_newer(clean_tag, current_version);

    Ok(Json(serde_json::json!({
        "ok": true,
        "update_available": is_newer,
        "current_version": current_version,
        "latest_version": clean_tag,
        "title": title,
        "notes": body,
        "html_url": html_url,
        "apk_url": selected.apk_url,
        "platform": selected.platform,
        "asset_kind": selected.asset_kind,
        "asset_name": selected.asset_name,
        "asset_url": selected.asset_url,
        "sha256_url": selected.sha256_url,
        "can_self_update": selected.can_self_update
    })))
}

async fn post_apply_update(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "ok": false, "error": "Invalid token" })),
        ));
    }

    let asset_url = body
        .get("asset_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": "Missing asset_url" })),
            )
        })?;
    let sha256_url = body
        .get("sha256_url")
        .and_then(|v| v.as_str())
        .map(str::trim);
    let asset_kind = body
        .get("asset_kind")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "ok": false, "error": "Missing asset_kind" })),
            )
        })?;

    match crate::updater::apply_desktop_update(
        asset_url,
        sha256_url,
        asset_kind,
        state.runner.clone(),
    )
    .await
    {
        Ok(res) => Ok(Json(serde_json::json!({
            "ok": true,
            "restarting": res.restarting,
            "message": res.message
        }))),
        Err(err) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "ok": false, "error": err })),
        )),
    }
}

async fn get_catalog(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let refresh = query
        .get("refresh")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);
    let cfg = read_config();
    if refresh {
        match api::refresh_catalog(&state.client, &cfg).await {
            Ok(items) => Ok(Json(serde_json::json!({
                "items": items,
                "count": items.len(),
                "refreshed": true
            }))),
            Err(e) => Err((
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e })),
            )),
        }
    } else {
        let items = api::catalog();
        Ok(Json(serde_json::json!({
            "items": items,
            "count": items.len(),
            "refreshed": false
        })))
    }
}

async fn get_search(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let q = query.get("q").cloned().unwrap_or_default();
    let cfg = read_config();
    match api::search(&state.client, &q, &cfg).await {
        Ok(items) => Ok(Json(serde_json::json!({ "items": items }))),
        Err(e) => Err((
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e })),
        )),
    }
}

async fn get_latest_releases(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let page = query
        .get("page")
        .and_then(|p| p.parse::<u32>().ok())
        .unwrap_or(1);
    let all = query
        .get("all")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);
    let cfg = read_config();

    match api::latest_releases(&state.client, page, &cfg, all).await {
        Ok(res) => Ok(Json(serde_json::to_value(&res).unwrap_or_default())),
        Err(e) => Err((
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e })),
        )),
    }
}

async fn post_latest_meta(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let queries: Vec<api::LatestMetaQuery> = body
        .get("items")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let cfg = read_config();
    let items = api::enrich_latest_item_meta(&state.client, queries, &cfg).await;
    Ok(Json(serde_json::json!({ "ok": true, "items": items })))
}

fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && (&bytes[4..12] == b"ftypavif" || &bytes[4..12] == b"ftypavis") {
        return Some("image/avif");
    }
    None
}

async fn get_thumbnail(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Response<Body> {
    if !check_token_any(&headers, &query, &state) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid token"}"#,
        )
            .into_response();
    }

    let raw_url = match query.get("url") {
        Some(u) if !u.trim().is_empty() => u.trim(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "application/json")],
                r#"{"error":"Missing url parameter"}"#,
            )
                .into_response();
        }
    };

    let parsed = match url::Url::parse(raw_url) {
        Ok(u) => u,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "application/json")],
                r#"{"error":"Invalid URL"}"#,
            )
                .into_response();
        }
    };

    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let allowed = host.ends_with(".animepahe.com")
        || host == "animepahe.com"
        || host.ends_with(".animepahe.pw")
        || host == "animepahe.pw"
        || host.ends_with(".animepahe.org")
        || host == "animepahe.org"
        || host.ends_with(".animepahe.ru")
        || host == "animepahe.ru"
        || host.ends_with(".animepahe.si")
        || host == "animepahe.si"
        || host.ends_with(".owocdn.com")
        || host.ends_with(".owocdn.top")
        || host.ends_with(".kwik.cx")
        || host.ends_with(".kwik.si");

    if !allowed {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Host not allowed"}"#,
        )
            .into_response();
    }

    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut hasher = DefaultHasher::new();
    raw_url.hash(&mut hasher);
    let hash_val = hasher.finish();

    let ext = parsed
        .path_segments()
        .and_then(|mut s| s.next_back())
        .and_then(|seg| seg.rsplit('.').next())
        .filter(|e| *e == "jpg" || *e == "jpeg" || *e == "png" || *e == "webp")
        .unwrap_or("jpg");

    let thumb_dir = crate::config::cache_dir().join("thumbs");
    let _ = fs::create_dir_all(&thumb_dir);
    let cache_file = thumb_dir.join(format!("{:016x}.{}", hash_val, ext));

    if let Ok(bytes) = fs::read(&cache_file) {
        if let Some(cached_mime) = detect_image_mime(&bytes) {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, cached_mime)
                .header(header::CACHE_CONTROL, "public, max-age=2592000, immutable")
                .body(Body::from(bytes))
                .unwrap_or_else(|_| {
                    (StatusCode::INTERNAL_SERVER_ERROR, "Build response failed").into_response()
                });
        }
    }

    let mut candidates = Vec::new();
    let mut initial_url = raw_url.to_string();
    if host == "i.animepahe.ru" || host == "i.animepahe.si" {
        initial_url = initial_url
            .replace("i.animepahe.ru", "i.animepahe.com")
            .replace("i.animepahe.si", "i.animepahe.com");
    }
    candidates.push(initial_url);

    if !raw_url.contains("i.animepahe.com") {
        candidates.push(
            raw_url
                .replace("i.animepahe.ru", "i.animepahe.com")
                .replace("i.animepahe.si", "i.animepahe.com")
                .replace("i.animepahe.pw", "i.animepahe.com"),
        );
    }
    if !raw_url.contains("i.animepahe.pw") {
        candidates.push(
            raw_url
                .replace("i.animepahe.ru", "i.animepahe.pw")
                .replace("i.animepahe.si", "i.animepahe.pw")
                .replace("i.animepahe.com", "i.animepahe.pw"),
        );
    }
    candidates.push(raw_url.to_string());
    candidates.dedup();

    let cfg = read_config();
    let mut fetched_data: Option<(Vec<u8>, &'static str)> = None;

    for cand in candidates {
        if let Ok((bytes, _)) = state
            .client
            .fetch_bytes(&cand, Some("https://animepahe.pw/"), &cfg)
            .await
        {
            if let Some(detected_mime) = detect_image_mime(&bytes) {
                fetched_data = Some((bytes, detected_mime));
                break;
            }
        }

        if let Ok(bytes) = state
            .client
            .fetch_binary(&cand, Some("https://animepahe.pw/"), &cfg)
            .await
        {
            if let Some(detected_mime) = detect_image_mime(&bytes) {
                fetched_data = Some((bytes, detected_mime));
                break;
            }
        }
    }

    if let Some((bytes, content_type)) = fetched_data {
        let _ = fs::write(&cache_file, &bytes);
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, content_type)
            .header(header::CACHE_CONTROL, "public, max-age=2592000, immutable")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| {
                (StatusCode::INTERNAL_SERVER_ERROR, "Build response failed").into_response()
            })
    } else {
        (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Thumbnail not found"}"#,
        )
            .into_response()
    }
}

async fn get_episodes(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let mut slug = query.get("slug").cloned().unwrap_or_default();
    let title_param = query.get("title").cloned();
    let page = query.get("page").and_then(|p| p.parse::<u32>().ok());
    let all_param = query
        .get("all")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);
    let refresh = query
        .get("refresh")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);
    let audio_param = query.get("audio").cloned().unwrap_or_default();
    let cfg = read_config();

    let audio_filter = audio_param.trim().to_lowercase();

    // 1. If the anime's full release is already cached on disk (and refresh is not requested), use it directly
    let (cached, saved_at) = api::load_release_cache_with_meta(&slug);
    if !refresh && !cached.is_empty() {
        let available_audios = api::detect_available_audios(&cached);
        let total_all = cached.len();
        let filtered = api::filter_episodes_by_audio(&cached, &audio_filter);
        let total = filtered.len();

        let per_page = 30usize;
        let last_page = total.div_ceil(per_page).max(1) as u32;
        let pg = page.unwrap_or(1).min(last_page).max(1);

        // If all=true, return all episodes without pagination
        let paged_items = if all_param {
            filtered
        } else if page.is_some() {
            let start_idx = ((pg - 1) as usize) * per_page;
            if start_idx < filtered.len() {
                filtered[start_idx..(start_idx + per_page).min(filtered.len())].to_vec()
            } else {
                Vec::new()
            }
        } else {
            filtered
        };

        return Ok(Json(serde_json::json!({
            "items": paged_items,
            "lastPage": if all_param { 1 } else { last_page },
            "page": if all_param { 1 } else { pg },
            "slug": slug,
            "total": total,
            "totalAll": total_all,
            "availableAudios": available_audios,
            "audio": if audio_filter.is_empty() || audio_filter == "all" { serde_json::Value::Null } else { serde_json::json!(audio_filter) },
            "stale": false,
        })));
    }

    // 2. If all episodes requested (all=true) or no specific page, fetch the full release
    if all_param || page.is_none() {
        let mut rel_res = api::release_with_status(&state.client, &slug, &cfg).await;
        let needs_heal = match &rel_res {
            Err(e) => api::is_rotated_or_missing_error(e),
            Ok(rel) => rel.items.is_empty(),
        };
        if needs_heal {
            if let Some(new_slug) =
                api::resolve_active_slug(&state.client, &slug, title_param.as_deref(), &cfg).await
            {
                println!(
                    "[Slug Auto-Heal] Self-healed rotated slug: {} -> {}",
                    slug, new_slug
                );
                slug = new_slug;
                rel_res = api::release_with_status(&state.client, &slug, &cfg).await;
            }
        }
        match rel_res {
            Ok(rel) => {
                let items = rel.items;
                let available_audios = api::detect_available_audios(&items);
                let total_all = items.len();
                let filtered = api::filter_episodes_by_audio(&items, &audio_filter);
                let total = filtered.len();
                let not_found = total_all == 0;
                let warning = if not_found && rel.warning.is_none() {
                    Some("No release data found on AnimePahe. This title may have been removed or unavailable.".to_string())
                } else {
                    rel.warning
                };

                return Ok(Json(serde_json::json!({
                    "items": filtered,
                    "lastPage": 1,
                    "page": 1,
                    "slug": slug,
                    "total": total,
                    "totalAll": total_all,
                    "availableAudios": available_audios,
                    "audio": if audio_filter.is_empty() || audio_filter == "all" { serde_json::Value::Null } else { serde_json::json!(audio_filter) },
                    "stale": rel.stale || not_found,
                    "notFound": not_found,
                    "warning": warning,
                })));
            }
            Err(e) => {
                if !cached.is_empty() {
                    let available_audios = api::detect_available_audios(&cached);
                    let total_all = cached.len();
                    let filtered = api::filter_episodes_by_audio(&cached, &audio_filter);
                    let total = filtered.len();
                    return Ok(Json(serde_json::json!({
                        "items": filtered,
                        "lastPage": 1,
                        "page": 1,
                        "slug": slug,
                        "total": total,
                        "totalAll": total_all,
                        "availableAudios": available_audios,
                        "audio": if audio_filter.is_empty() || audio_filter == "all" { serde_json::Value::Null } else { serde_json::json!(audio_filter) },
                        "stale": true,
                        "warning": format!("Using cached episodes (network rate limit: {})", e),
                    })));
                }

                if api::is_rotated_or_missing_error(&e) {
                    return Ok(Json(serde_json::json!({
                        "items": [],
                        "lastPage": 1,
                        "page": 1,
                        "slug": slug,
                        "total": 0,
                        "totalAll": 0,
                        "availableAudios": [],
                        "audio": serde_json::Value::Null,
                        "stale": true,
                        "notFound": true,
                        "warning": "No release data found on AnimePahe. This title may have been removed or unavailable.",
                    })));
                }

                // If rate limited on full fetch, attempt to return page 1 gracefully
                if e.contains("429")
                    || e.to_lowercase().contains("too many requests")
                    || e.contains("1015")
                {
                    if let Ok((p1_items, last_p)) =
                        api::release_page(&state.client, &slug, 1, &cfg).await
                    {
                        if !p1_items.is_empty() {
                            let available_audios = api::detect_available_audios(&p1_items);
                            let total_all = p1_items.len();
                            let filtered = api::filter_episodes_by_audio(&p1_items, &audio_filter);
                            let total = filtered.len();
                            return Ok(Json(serde_json::json!({
                                "items": filtered,
                                "lastPage": last_p,
                                "page": 1,
                                "slug": slug,
                                "total": total,
                                "totalAll": total_all,
                                "availableAudios": available_audios,
                                "audio": if audio_filter.is_empty() || audio_filter == "all" { serde_json::Value::Null } else { serde_json::json!(audio_filter) },
                                "stale": true,
                                "warning": "AnimePahe rate-limited multi-page episode request. Showing available episodes — please wait a moment.",
                            })));
                        }
                    }
                }

                return Err((
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({ "error": e })),
                ));
            }
        }
    }

    // 3. Paginated single-page request fallback
    if let Some(pg) = page {
        let mut res = api::release_page(&state.client, &slug, pg, &cfg).await;
        let needs_heal = match &res {
            Err(e) => api::is_rotated_or_missing_error(e),
            Ok((items, _)) => items.is_empty() && pg == 1,
        };
        if needs_heal {
            if let Some(new_slug) =
                api::resolve_active_slug(&state.client, &slug, title_param.as_deref(), &cfg).await
            {
                println!(
                    "[Slug Auto-Heal] Self-healed rotated slug: {} -> {}",
                    slug, new_slug
                );
                slug = new_slug;
                res = api::release_page(&state.client, &slug, pg, &cfg).await;
            }
        }
        match res {
            Ok((items, last_page)) => {
                let available_audios = api::detect_available_audios(&items);
                let total_all = items.len();
                let filtered = api::filter_episodes_by_audio(&items, &audio_filter);
                let total = filtered.len();
                let not_found = total_all == 0 && pg == 1;

                // If this is the only page, cache it immediately so subsequent loads are instant
                if last_page <= 1 && !items.is_empty() {
                    api::save_release_cache(&slug, &items);
                }

                Ok(Json(serde_json::json!({
                    "items": filtered,
                    "lastPage": last_page,
                    "page": pg,
                    "slug": slug,
                    "total": total,
                    "totalAll": total_all,
                    "availableAudios": available_audios,
                    "audio": if audio_filter.is_empty() || audio_filter == "all" { serde_json::Value::Null } else { serde_json::json!(audio_filter) },
                    "stale": not_found,
                    "notFound": not_found,
                    "warning": if not_found { Some("No release data found on AnimePahe. This title may have been removed or unavailable.") } else { None },
                })))
            }
            Err(e) => {
                if cached.is_empty() {
                    if api::is_rotated_or_missing_error(&e) {
                        return Ok(Json(serde_json::json!({
                            "items": [],
                            "lastPage": 1,
                            "page": pg,
                            "slug": slug,
                            "total": 0,
                            "totalAll": 0,
                            "availableAudios": [],
                            "audio": serde_json::Value::Null,
                            "stale": true,
                            "notFound": true,
                            "warning": "No release data found on AnimePahe. This title may have been removed or unavailable.",
                        })));
                    }
                    return Err((
                        StatusCode::BAD_GATEWAY,
                        Json(serde_json::json!({ "error": e })),
                    ));
                }
                let warning = api::cache_warning(&e, cached.len(), saved_at);
                let available_audios = api::detect_available_audios(&cached);
                let total_all = cached.len();
                let filtered = api::filter_episodes_by_audio(&cached, &audio_filter);
                let total = filtered.len();
                Ok(Json(serde_json::json!({
                    "items": filtered,
                    "lastPage": 1,
                    "page": 1,
                    "slug": slug,
                    "total": total,
                    "totalAll": total_all,
                    "availableAudios": available_audios,
                    "audio": if audio_filter.is_empty() || audio_filter == "all" { serde_json::Value::Null } else { serde_json::json!(audio_filter) },
                    "stale": true,
                    "warning": warning,
                })))
            }
        }
    } else {
        let mut res = api::release_with_status(&state.client, &slug, &cfg).await;
        let needs_heal = match &res {
            Err(e) => api::is_rotated_or_missing_error(e),
            Ok(list) => list.items.is_empty(),
        };
        if needs_heal {
            if let Some(new_slug) =
                api::resolve_active_slug(&state.client, &slug, title_param.as_deref(), &cfg).await
            {
                println!(
                    "[Slug Auto-Heal] Self-healed rotated slug: {} -> {}",
                    slug, new_slug
                );
                slug = new_slug;
                res = api::release_with_status(&state.client, &slug, &cfg).await;
            }
        }
        match res {
            Ok(list) => {
                let available_audios = api::detect_available_audios(&list.items);
                let total_all = list.items.len();
                let filtered = api::filter_episodes_by_audio(&list.items, &audio_filter);
                let total = filtered.len();
                let not_found = total_all == 0;
                Ok(Json(serde_json::json!({
                    "items": filtered,
                    "lastPage": 1,
                    "page": 1,
                    "slug": slug,
                    "total": total,
                    "totalAll": total_all,
                    "availableAudios": available_audios,
                    "audio": if audio_filter.is_empty() || audio_filter == "all" { serde_json::Value::Null } else { serde_json::json!(audio_filter) },
                    "stale": list.stale || not_found,
                    "notFound": not_found,
                    "warning": list.warning,
                })))
            }
            Err(e) => {
                if cached.is_empty() && api::is_rotated_or_missing_error(&e) {
                    return Ok(Json(serde_json::json!({
                        "items": [],
                        "slug": slug,
                        "total": 0,
                        "totalAll": 0,
                        "availableAudios": [],
                        "audio": serde_json::Value::Null,
                        "stale": true,
                        "notFound": true,
                        "warning": "No release data found on AnimePahe. This title may have been removed or unavailable.",
                    })));
                }
                Err((
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({ "error": e })),
                ))
            }
        }
    }
}

async fn get_episode_options(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let mut slug = query.get("slug").cloned().unwrap_or_default();
    let title_param = query.get("title").cloned();
    let episode = query.get("episode").cloned().unwrap_or_default();
    let audio_param = query.get("audio").cloned().unwrap_or_default();
    let cfg = read_config();

    let mut res = api::available_options(&state.client, &slug, &episode, &audio_param, &cfg).await;
    if let Err(ref e) = res {
        if api::is_rotated_or_missing_error(e) {
            if let Some(new_slug) =
                api::resolve_active_slug(&state.client, &slug, title_param.as_deref(), &cfg).await
            {
                println!(
                    "[Slug Auto-Heal] Options self-healed rotated slug: {} -> {}",
                    slug, new_slug
                );
                slug = new_slug;
                res = api::available_options(&state.client, &slug, &episode, &audio_param, &cfg)
                    .await;
            }
        }
    }
    match res {
        Ok(opts) => Ok(Json(serde_json::to_value(&opts).unwrap_or_default())),
        Err(e) => {
            if api::is_rotated_or_missing_error(&e) {
                return Ok(Json(serde_json::json!({
                    "episode": episode,
                    "session": "",
                    "resolutions": [],
                    "audios": [],
                    "combinations": [],
                    "sourceCount": 0,
                    "filesizes": {},
                    "notFound": true,
                })));
            }
            Err((
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e })),
            ))
        }
    }
}

async fn get_status(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let snap = state.runner.snapshot(false).await;
    Ok(Json(serde_json::to_value(&snap).unwrap_or_default()))
}

async fn get_logs(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let after: u64 = query.get("after").and_then(|a| a.parse().ok()).unwrap_or(0);
    let logs = state.runner.logs_since(after).await;
    Ok(Json(serde_json::json!({ "logs": logs })))
}

async fn post_run(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let is_running = {
        let snap = state.runner.snapshot(false).await;
        snap.running
    };
    if is_running {
        match state.runner.queue_add(&body).await {
            Ok((message, _)) => {
                let snap = state.runner.snapshot(false).await;
                return Ok(Json(serde_json::json!({
                    "ok": true,
                    "queued": true,
                    "message": message,
                    "job": snap,
                })));
            }
            Err(e) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": e })),
                ));
            }
        }
    }
    match state.runner.start(body.clone(), state.client.clone()).await {
        Ok(job) => Ok(Json(serde_json::json!({ "ok": true, "job": job }))),
        Err(e) => {
            if e.to_lowercase().contains("already running") {
                match state.runner.queue_add(&body).await {
                    Ok((message, _)) => {
                        let snap = state.runner.snapshot(false).await;
                        return Ok(Json(serde_json::json!({
                            "ok": true,
                            "queued": true,
                            "message": message,
                            "job": snap,
                        })));
                    }
                    Err(qe) => {
                        return Err((
                            StatusCode::BAD_REQUEST,
                            Json(serde_json::json!({ "error": qe })),
                        ));
                    }
                }
            }
            Err((
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": e })),
            ))
        }
    }
}

async fn queue_payload(state: &AppState) -> serde_json::Value {
    let snap = state.runner.snapshot(false).await;
    serde_json::json!({ "queue": snap.queue, "queueHold": snap.queue_hold, "job": snap })
}

async fn post_queue(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    match state.runner.queue_add(&body).await {
        Ok((message, updated)) => {
            let mut payload = queue_payload(&state).await;
            payload["ok"] = serde_json::json!(true);
            payload["message"] = serde_json::json!(message);
            payload["updated"] = serde_json::json!(updated);
            Ok(Json(payload))
        }
        Err(e) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )),
    }
}

async fn post_queue_remove(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let slug = body
        .get("slug")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let queue_id = body
        .get("queueId")
        .or_else(|| body.get("id"))
        .and_then(|v| v.as_u64());

    if slug.is_empty() && queue_id.is_none() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "No slug or queueId provided" })),
        ));
    }

    let remove_result = if let Some(qid) = queue_id {
        let q = state.runner.snapshot(false).await.queue;
        if let Some(target) = q.iter().find(|e| e.id == qid) {
            state.runner.queue_remove(&target.slug).await
        } else {
            Err("Queue entry not found.".to_string())
        }
    } else {
        state.runner.queue_remove(&slug).await
    };

    match remove_result {
        Ok(title) => {
            let mut payload = queue_payload(&state).await;
            payload["ok"] = serde_json::json!(true);
            payload["message"] = serde_json::json!(format!("Removed '{}' from the queue.", title));
            Ok(Json(payload))
        }
        Err(e) => Err((
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": e })),
        )),
    }
}

async fn post_queue_clear(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let removed = state.runner.queue_clear().await;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    payload["removed"] = serde_json::json!(removed);
    Ok(Json(payload))
}

async fn post_queue_pause(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    state.runner.queue_set_hold(true).await;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    Ok(Json(payload))
}

async fn post_queue_resume(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let resumed = state.runner.queue_resume_all().await;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    payload["resumed"] = serde_json::json!(resumed);
    Ok(Json(payload))
}

fn parse_ep_body(body: &serde_json::Value) -> Result<(u64, String), String> {
    let queue_id = body
        .get("queueId")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "Missing or invalid queueId".to_string())?;
    let ep_id = body
        .get("epId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing or invalid epId".to_string())?;
    Ok((queue_id, ep_id))
}

async fn post_queue_ep_pause(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let (queue_id, ep_id) = parse_ep_body(&body).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
    })?;
    state
        .runner
        .queue_ep_set_status(queue_id, &ep_id, "paused")
        .await
        .map_err(|e| {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": e })),
            )
        })?;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    Ok(Json(payload))
}

async fn post_queue_ep_resume(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let (queue_id, ep_id) = parse_ep_body(&body).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
    })?;
    state
        .runner
        .queue_ep_set_status(queue_id, &ep_id, "queued")
        .await
        .map_err(|e| {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": e })),
            )
        })?;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    Ok(Json(payload))
}

async fn post_queue_ep_remove(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let (queue_id, ep_id) = parse_ep_body(&body).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
    })?;
    state
        .runner
        .queue_ep_remove(queue_id, &ep_id)
        .await
        .map_err(|e| {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": e })),
            )
        })?;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    Ok(Json(payload))
}

async fn post_queue_ep_move_up(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let (queue_id, ep_id) = parse_ep_body(&body).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )
    })?;
    state
        .runner
        .queue_ep_move_up(queue_id, &ep_id)
        .await
        .map_err(|e| {
            (
                StatusCode::CONFLICT,
                Json(serde_json::json!({ "error": e })),
            )
        })?;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    Ok(Json(payload))
}

async fn post_queue_group_pause(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let queue_id = body
        .get("queueId")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "Missing or invalid queueId" })),
            )
        })?;
    state
        .runner
        .queue_group_set_status(queue_id, "paused")
        .await
        .map_err(|e| {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": e })),
            )
        })?;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    Ok(Json(payload))
}

async fn post_queue_group_resume(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let queue_id = body
        .get("queueId")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "Missing or invalid queueId" })),
            )
        })?;
    state
        .runner
        .queue_group_set_status(queue_id, "queued")
        .await
        .map_err(|e| {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": e })),
            )
        })?;
    let mut payload = queue_payload(&state).await;
    payload["ok"] = serde_json::json!(true);
    Ok(Json(payload))
}

async fn post_pause(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let paused = state.runner.pause().await;
    let snap = state.runner.snapshot(false).await;
    Ok(Json(
        serde_json::json!({ "ok": true, "paused": paused, "job": snap }),
    ))
}

async fn post_resume(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let resumed = state.runner.resume().await;
    let snap = state.runner.snapshot(false).await;
    Ok(Json(
        serde_json::json!({ "ok": true, "resumed": resumed, "job": snap }),
    ))
}

async fn post_stop(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let stopped = state.runner.stop().await;
    let snap = state.runner.snapshot(false).await;
    Ok(Json(
        serde_json::json!({ "ok": true, "stopped": stopped, "job": snap }),
    ))
}

async fn post_shutdown(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let runner = state.runner.clone();
    tokio::spawn(async move {
        let _ = runner.stop().await;
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        std::process::exit(0);
    });
    Ok(Json(
        serde_json::json!({ "ok": true, "message": "Shutting down" }),
    ))
}

async fn post_clear_logs(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    state.runner.clear_logs().await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn get_library(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let folders = tokio::task::spawn_blocking(library::scan)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(serde_json::json!({ "items": folders })))
}

async fn post_library_delete(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    match library::delete_file(path) {
        Ok(res) => Ok(Json(
            serde_json::json!({ "ok": true, "deleted": res.get("deleted"), "remaining": res.get("remaining") }),
        )),
        Err(e) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )),
    }
}

async fn post_library_delete_folder(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    match library::delete_folder(path) {
        Ok(res) => Ok(Json(
            serde_json::json!({ "ok": true, "deleted": res.get("deleted"), "remaining": res.get("remaining") }),
        )),
        Err(e) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )),
    }
}

async fn post_open(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }
    let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    match library::open_path(path) {
        Ok(res) => Ok(Json(
            serde_json::json!({ "ok": true, "opened": res.get("opened") }),
        )),
        Err(e) => Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e })),
        )),
    }
}

async fn post_test_connection(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }
    let start = std::time::Instant::now();
    let cfg = read_config();
    match api::search(&state.client, "one piece", &cfg).await {
        Ok(items) => Ok(Json(serde_json::json!({
            "ok": true,
            "message": format!("Connection OK — {} search result(s).", items.len()),
            "elapsed": (start.elapsed().as_millis() as f64) / 1000.0
        }))),
        Err(e) => Ok(Json(serde_json::json!({
            "ok": false,
            "message": e,
            "elapsed": (start.elapsed().as_millis() as f64) / 1000.0
        }))),
    }
}

async fn post_pick_folder(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }

    let raw_current = body.get("current").and_then(|v| v.as_str()).unwrap_or("");
    let initial_candidate = crate::config::normalize_download_dir_input(raw_current)
        .map(std::path::PathBuf::from)
        .unwrap_or_else(crate::config::default_download_dir);
    let mut existing_initial = initial_candidate.clone();
    while !existing_initial.exists() {
        match existing_initial.parent() {
            Some(p) if !p.as_os_str().is_empty() => existing_initial = p.to_path_buf(),
            _ => {
                existing_initial = crate::config::default_download_dir();
                break;
            }
        }
    }
    let initial = existing_initial.to_string_lossy().to_string();

    // Native Windows folder browser dialog: prefer modern Explorer IFileOpenDialog
    // (foregrounded onto the active window) and fall back to FolderBrowserDialog.
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let ps_script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$init = $env:PAHEFLOW_PICK_INITIAL
$picked = $null
try {
    $code = @'
using System;
using System.Runtime.InteropServices;

public static class PaheFlowFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialogRCW {}

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr hwndOwner);
        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise(IntPtr pfde, out uint pdwCookie);
        void Unadvise(uint dwCookie);
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IShellItem psi, int alignment);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close(int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr pFilter);
        void GetResults(out IntPtr ppenum);
        void GetSelectedItems(out IntPtr ppsai);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    public static string PickFolder(string initialPath, string title) {
        var dlg = (IFileOpenDialog)new FileOpenDialogRCW();
        uint options;
        dlg.GetOptions(out options);
        dlg.SetOptions(options | 0x20u | 0x40u | 0x800u);
        if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
        if (!string.IsNullOrEmpty(initialPath) && System.IO.Directory.Exists(initialPath)) {
            try {
                var iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
                IShellItem folder;
                SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref iid, out folder);
                dlg.SetFolder(folder);
            } catch {}
        }
        int hr = dlg.Show(GetForegroundWindow());
        if (hr == 0) {
            IShellItem item;
            dlg.GetResult(out item);
            string path;
            item.GetDisplayName(0x80058000u, out path);
            return path;
        }
        return null;
    }
}
'@
    Add-Type -TypeDefinition $code
    $picked = [PaheFlowFolderPicker]::PickFolder($init, 'Select PaheFlow download folder')
} catch {
    Add-Type -AssemblyName System.Windows.Forms | Out-Null
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.Description = 'Select PaheFlow download folder'
    $dlg.ShowNewFolderButton = $true
    if ($init -and (Test-Path -LiteralPath $init)) {
        $dlg.SelectedPath = $init
    }
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.ShowInTaskbar = $false
    $owner.Opacity = 0
    $owner.StartPosition = 'CenterScreen'
    $owner.Show()
    $owner.Activate()
    $res = $dlg.ShowDialog($owner)
    $owner.Close()
    $owner.Dispose()
    if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
        $picked = $dlg.SelectedPath
    }
}
if ($picked) {
    Write-Output $picked
}
"#;
        let mut cmd = tokio::process::Command::new("powershell.exe");
        cmd.creation_flags(CREATE_NO_WINDOW)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                ps_script,
            ])
            .env("PAHEFLOW_PICK_INITIAL", &initial);
        match cmd.output().await {
            Ok(output) if output.status.success() => {
                let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !chosen.is_empty() {
                    Ok(Json(serde_json::json!({ "ok": true, "path": chosen })))
                } else {
                    Ok(Json(serde_json::json!({ "ok": true, "cancelled": true })))
                }
            }
            Ok(output) => {
                let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
                eprintln!("[Folder Picker] PowerShell dialog failed: {}", err);
                Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({
                        "error": if err.is_empty() { "Native folder picker failed".to_string() } else { err }
                    })),
                ))
            }
            Err(e) => Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(
                    serde_json::json!({ "error": format!("Failed to launch folder picker: {}", e) }),
                ),
            )),
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        // Try KDE kdialog or GNOME zenity
        if which::which("kdialog").is_ok() {
            if let Ok(output) = tokio::process::Command::new("kdialog")
                .arg("--getexistingdirectory")
                .arg(&initial)
                .output()
                .await
            {
                if output.status.success() {
                    let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !chosen.is_empty() {
                        return Ok(Json(serde_json::json!({ "ok": true, "path": chosen })));
                    }
                }
            }
        }

        if which::which("zenity").is_ok() {
            if let Ok(output) = tokio::process::Command::new("zenity")
                .arg("--file-selection")
                .arg("--directory")
                .arg(format!("--filename={}", initial))
                .output()
                .await
            {
                if output.status.success() {
                    let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !chosen.is_empty() {
                        return Ok(Json(serde_json::json!({ "ok": true, "path": chosen })));
                    }
                }
            }
        }

        // Try Python tkinter directory picker if available
        for py_bin in ["python3", "python"] {
            if let Ok(py_path) = which::which(py_bin) {
                let script = "import os, tkinter, tkinter.filedialog as f; root = tkinter.Tk(); root.withdraw(); res = f.askdirectory(initialdir=os.environ.get('PAHEFLOW_PICK_INITIAL', '')); print(res or '')";
                let mut cmd = tokio::process::Command::new(py_path);
                if let Ok(output) = cmd
                    .arg("-c")
                    .arg(script)
                    .env("PAHEFLOW_PICK_INITIAL", &initial)
                    .output()
                    .await
                {
                    if output.status.success() {
                        let chosen = String::from_utf8_lossy(&output.stdout).trim().to_string();
                        if !chosen.is_empty() {
                            return Ok(Json(serde_json::json!({ "ok": true, "path": chosen })));
                        }
                        break;
                    }
                }
            }
        }

        Ok(Json(serde_json::json!({ "ok": true, "cancelled": true })))
    }
}

async fn post_auto_detect_cookie(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    body: Option<Json<serde_json::Value>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }

    let since = body
        .as_ref()
        .and_then(|Json(v)| v.get("since"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    if since > 0 && state.last_credential_sync_at.load(Ordering::SeqCst) > since {
        let cfg = read_config();
        if !cfg.cf.trim().is_empty() {
            return Ok(Json(serde_json::json!({
                "ok": true,
                "config": public_config(&cfg),
                "source": "In-App Verification",
                "length": cfg.cf.trim().len()
            })));
        }
    }

    let detected = tokio::task::spawn_blocking(crate::autocookie::detect_from_firefox)
        .await
        .ok()
        .flatten();

    if let Some(detected) = detected {
        let mut current = read_config();
        let is_unchanged = !current.cf.trim().is_empty() && current.cf.trim() == detected.cf.trim();
        if since == 0 || !is_unchanged {
            current.cf = detected.cf.clone();
            current.ua = detected.ua.clone();
            if let Ok(saved) = write_config(current) {
                state.mark_credential_sync();
                println!(
                    "[Auto-Config] Manual auto-detect imported Cloudflare credentials from {}",
                    detected.source
                );
                return Ok(Json(serde_json::json!({
                    "ok": true,
                    "config": public_config(&saved),
                    "source": detected.source,
                    "length": detected.cf.len(),
                    "fingerprint": detected.fingerprint()
                })));
            }
        }
    }

    Err((
        StatusCode::NOT_FOUND,
        Json(serde_json::json!({
            "ok": false,
            "error": "No animepahe Cloudflare cookie found in local browser profiles."
        })),
    ))
}

async fn post_open_cf_page(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }

    let target_url = "https://animepahe.pw/";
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

    let mut launched = false;
    for bin in firefox_runners {
        if which::which(bin).is_ok()
            && std::process::Command::new(bin)
                .arg(target_url)
                .spawn()
                .is_ok()
        {
            launched = true;
            break;
        }
    }

    if !launched {
        #[cfg(target_os = "windows")]
        {
            for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
                if launched {
                    break;
                }
                if let Some(base) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
                    let base = std::path::PathBuf::from(base);
                    for rel in [
                        r"Mozilla Firefox\firefox.exe",
                        r"LibreWolf\librewolf.exe",
                        r"Waterfox\waterfox.exe",
                        r"Ablaze Floorp\floorp.exe",
                        r"Zen Browser\zen.exe",
                    ] {
                        let exe = base.join(rel);
                        if exe.is_file()
                            && std::process::Command::new(&exe)
                                .arg(target_url)
                                .spawn()
                                .is_ok()
                        {
                            launched = true;
                            break;
                        }
                    }
                }
            }
            if !launched
                && std::process::Command::new("rundll32.exe")
                    .args(["url.dll,FileProtocolHandler", target_url])
                    .spawn()
                    .is_ok()
            {
                launched = true;
            } else if !launched
                && std::process::Command::new("explorer.exe")
                    .arg(target_url)
                    .spawn()
                    .is_ok()
            {
                launched = true;
            }
        }

        #[cfg(target_os = "macos")]
        {
            if std::process::Command::new("open")
                .arg(target_url)
                .spawn()
                .is_ok()
            {
                launched = true;
            }
        }

        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            if (std::env::var_os("DISPLAY").is_some()
                || std::env::var_os("WAYLAND_DISPLAY").is_some())
                && std::process::Command::new("xdg-open")
                    .arg(target_url)
                    .spawn()
                    .is_ok()
            {
                launched = true;
            }
        }
    }

    Ok(Json(serde_json::json!({
        "ok": true,
        "launched": launched,
        "url": target_url
    })))
}

async fn post_stream_resolve(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(payload): Json<StreamResolveRequest>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    if !check_token(&headers, &state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Invalid token" })),
        ));
    }

    let cfg = read_config();
    match state
        .stream_manager
        .resolve_episode(&state.client, &cfg, payload)
        .await
    {
        Ok(resolved) => Ok(Json(serde_json::to_value(&resolved).unwrap_or_default())),
        Err(err) => {
            let status = if err.cf_challenge {
                StatusCode::FORBIDDEN
            } else if err.not_found {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_GATEWAY
            };
            Err((
                status,
                Json(serde_json::json!({
                    "error": err.message,
                    "cfChallenge": err.cf_challenge,
                    "notFound": err.not_found,
                })),
            ))
        }
    }
}

async fn post_stream_close(
    headers: HeaderMap,
    State(state): State<Arc<AppState>>,
    Json(payload): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    if !check_token(&headers, &state) {
        return Err(StatusCode::FORBIDDEN);
    }

    let id = payload
        .get("streamId")
        .or_else(|| payload.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let closed = if id.is_empty() {
        false
    } else {
        state.stream_manager.close_session(id).await
    };
    Ok(Json(serde_json::json!({ "ok": true, "closed": closed })))
}

fn stream_proxy_error_response(err: StreamProxyError) -> Response<Body> {
    match err {
        StreamProxyError::NotFound(msg) => (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "application/json")],
            serde_json::json!({ "error": msg }).to_string(),
        )
            .into_response(),
        StreamProxyError::Upstream { status, message } => {
            let code = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
            (
                code,
                [(header::CONTENT_TYPE, "application/json")],
                serde_json::json!({ "error": message }).to_string(),
            )
                .into_response()
        }
    }
}

fn parse_stream_index(raw: &str, suffix: &str) -> Option<usize> {
    let trimmed = raw.strip_suffix(suffix).unwrap_or(raw);
    trimmed.parse::<usize>().ok()
}

async fn get_stream_playlist(
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Response<Body> {
    if !check_token_any(&headers, &query, &state) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid token"}"#,
        )
            .into_response();
    }

    match state
        .stream_manager
        .render_playlist(&id, &state.token)
        .await
    {
        Some(body) => Response::builder()
            .status(StatusCode::OK)
            .header(
                header::CONTENT_TYPE,
                "application/vnd.apple.mpegurl; charset=utf-8",
            )
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(body))
            .unwrap(),
        None => (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Stream session not found or expired"}"#,
        )
            .into_response(),
    }
}

async fn get_stream_key(
    headers: HeaderMap,
    axum::extract::Path((id, raw_idx)): axum::extract::Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Response<Body> {
    if !check_token_any(&headers, &query, &state) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid token"}"#,
        )
            .into_response();
    }
    let Some(idx) = parse_stream_index(&raw_idx, ".key") else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid key index"}"#,
        )
            .into_response();
    };
    match state.stream_manager.fetch_key(&id, idx).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CONTENT_LENGTH, bytes.len().to_string())
            .header(header::CACHE_CONTROL, "private, max-age=3600")
            .body(Body::from(bytes))
            .unwrap(),
        Err(err) => stream_proxy_error_response(err),
    }
}

async fn get_stream_map(
    headers: HeaderMap,
    axum::extract::Path((id, raw_idx)): axum::extract::Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Response<Body> {
    if !check_token_any(&headers, &query, &state) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid token"}"#,
        )
            .into_response();
    }
    let Some(idx) = parse_stream_index(&raw_idx, ".mp4") else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid map index"}"#,
        )
            .into_response();
    };
    match state.stream_manager.fetch_map(&id, idx).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "video/mp4")
            .header(header::CONTENT_LENGTH, bytes.len().to_string())
            .header(header::CACHE_CONTROL, "private, max-age=600")
            .body(Body::from(bytes))
            .unwrap(),
        Err(err) => stream_proxy_error_response(err),
    }
}

async fn get_stream_segment(
    headers: HeaderMap,
    axum::extract::Path((id, raw_idx)): axum::extract::Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Response<Body> {
    if !check_token_any(&headers, &query, &state) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid token"}"#,
        )
            .into_response();
    }
    let Some(idx) = parse_stream_index(&raw_idx, ".ts") else {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"error":"Invalid segment index"}"#,
        )
            .into_response();
    };
    match state.stream_manager.fetch_segment(&id, idx).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "video/mp2t")
            .header(header::CONTENT_LENGTH, bytes.len().to_string())
            .header(header::CACHE_CONTROL, "private, max-age=600")
            .body(Body::from(bytes))
            .unwrap(),
        Err(err) => stream_proxy_error_response(err),
    }
}

async fn get_events(
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, StatusCode> {
    if !check_token_any(&headers, &query, &state) {
        return Err(StatusCode::FORBIDDEN);
    }

    let runner = state.runner.clone();
    let mut rx = runner.subscribe();
    let after_seq: u64 = headers
        .get("Last-Event-ID")
        .and_then(|v| v.to_str().ok())
        .or_else(|| query.get("after").map(|s| s.as_str()))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let stream = async_stream::stream! {
        let mut last_sent_log_seq: u64 = after_seq;

        // Send initial backlog if after_seq requested
        let backlog = runner.logs_since(after_seq).await;
        for entry in backlog {
            last_sent_log_seq = last_sent_log_seq.max(entry.seq);
            yield Ok(Event::default().event("log").id(entry.seq.to_string()).data(serde_json::to_string(&entry).unwrap_or_default()));
        }

        let mut ticker = tokio::time::interval(Duration::from_millis(400));
        let mut last_rev: Option<u64> = None;
        let mut last_marker = String::new();
        let mut last_sent_at = tokio::time::Instant::now() - Duration::from_secs(5);
        let mut last_total_ep_items: usize = 0;
        let mut last_running: Option<bool> = None;

        loop {
            tokio::select! {
                _ = ticker.tick() => {
                    let rev = runner.state_revision();
                    if last_rev == Some(rev) {
                        continue;
                    }
                    if last_running == Some(true)
                        && last_total_ep_items > 150
                        && last_sent_at.elapsed() < Duration::from_millis(750)
                    {
                        continue;
                    }
                    last_rev = Some(rev);

                    let snap = runner.snapshot(false).await;
                    last_total_ep_items = snap.queue.iter().map(|e| e.episode_items.len()).sum();
                    last_running = Some(snap.running);
                    let payload = serde_json::to_string(&snap).unwrap_or_default();
                    if payload != last_marker {
                        last_marker = payload.clone();
                        last_sent_at = tokio::time::Instant::now();
                        let is_done = !snap.running && !snap.paused && snap.exit_code.is_some();
                        if is_done {
                            yield Ok(Event::default().event("state").data(payload.clone()));
                            yield Ok(Event::default().event("done").data(payload));
                        } else {
                            yield Ok(Event::default().event("state").data(payload));
                        }
                    }
                }
                msg = rx.recv() => {
                    match msg {
                        Ok(entry_str) => {
                            if let Ok(entry) = serde_json::from_str::<crate::runner::LogEntry>(&entry_str) {
                                if entry.seq > last_sent_log_seq {
                                    last_sent_log_seq = entry.seq;
                                    yield Ok(Event::default().event("log").id(entry.seq.to_string()).data(entry_str));
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let missed = runner.logs_since(last_sent_log_seq).await;
                            for entry in missed {
                                last_sent_log_seq = last_sent_log_seq.max(entry.seq);
                                yield Ok(Event::default().event("log").id(entry.seq.to_string()).data(serde_json::to_string(&entry).unwrap_or_default()));
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    };

    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

pub fn build_app_state(runner: Arc<Runner>, client: HttpClient, token: Option<String>) -> Arc<AppState> {
    Arc::new(AppState {
        client,
        runner,
        stream_manager: Arc::new(StreamManager::new()),
        token: token.unwrap_or_else(generate_token),
        last_credential_sync_at: Arc::new(AtomicU64::new(0)),
    })
}

pub async fn serve_on_listener_with_state(
    listener: tokio::net::TcpListener,
    state: Arc<AppState>,
) -> Result<(), String> {
    let pump_runner = state.runner.clone();
    let pump_client = state.client.clone();
    tokio::spawn(async move {
        pump_runner.run_queue_pump(pump_client).await;
    });

    let app = create_router(state);

    axum::serve(listener, app)
        .await
        .map_err(|e| format!("Server error: {}", e))?;

    Ok(())
}

pub async fn serve_on_listener(
    listener: tokio::net::TcpListener,
    runner: Arc<Runner>,
    client: HttpClient,
) -> Result<(), String> {
    let state = build_app_state(runner, client, None);
    serve_on_listener_with_state(listener, state).await
}

pub async fn start_server(
    port: u16,
    runner: Arc<Runner>,
    client: HttpClient,
) -> Result<(), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Failed to bind port {}: {}", port, e))?;

    serve_on_listener(listener, runner, client).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn allows_only_loopback_hosts() {
        assert!(host_is_allowed("127.0.0.1:8765"));
        assert!(host_is_allowed("localhost:8765"));
        assert!(host_is_allowed("LOCALHOST"));
        assert!(host_is_allowed("[::1]:8765"));
        assert!(host_is_allowed("::1"));

        assert!(!host_is_allowed(""));
        assert!(!host_is_allowed("evil.example.com:8765"));
        assert!(!host_is_allowed("localhost.evil.example"));
        assert!(!host_is_allowed("192.168.1.5:8765"));
        assert!(!host_is_allowed("127.0.0.1.evil.example"));
        assert!(!host_is_allowed("[::1]evil.example"));
        assert!(!host_is_allowed("[::1"));
    }

    #[test]
    fn rejects_static_traversal_outside_root() {
        let temp =
            std::env::temp_dir().join(format!("animepahe-static-test-{}", std::process::id()));
        let root = temp.join("static");
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::write(root.join("index.html"), b"ok").unwrap();
        fs::write(root.join("assets").join("app.js"), b"js").unwrap();
        fs::write(temp.join("secret.txt"), b"secret").unwrap();

        assert!(resolve_static_in(&root, "index.html").is_some());
        assert!(resolve_static_in(&root, "/assets/app.js").is_some());
        assert!(resolve_static_in(&root, "../secret.txt").is_none());
        assert!(resolve_static_in(&root, "assets/../../secret.txt").is_none());
        assert!(resolve_static_in(&root, "missing.txt").is_none());
        assert!(resolve_static_in(&root, "assets").is_none());

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn audio_filter_normalization_works() {
        let dub_raw = "dub".to_lowercase();
        let norm_dub = match dub_raw.as_str() {
            "dub" => "eng",
            "sub" => "jpn",
            other => other,
        };
        assert_eq!(norm_dub, "eng");

        let sub_raw = "sub".to_lowercase();
        let norm_sub = match sub_raw.as_str() {
            "dub" => "eng",
            "sub" => "jpn",
            other => other,
        };
        assert_eq!(norm_sub, "jpn");
    }

    #[test]
    fn test_is_version_newer() {
        assert!(is_version_newer("1.0.1", "1.0.0"));
        assert!(is_version_newer("1.1.0", "1.0.0"));
        assert!(is_version_newer("2.0.0", "1.0.0"));
        assert!(is_version_newer("1.0.0.1", "1.0.0"));
        assert!(!is_version_newer("1.0.0", "1.0.0"));
        assert!(!is_version_newer("0.9.9", "1.0.0"));
        assert!(!is_version_newer("1.0.0", "1.0.1"));
    }

    #[test]
    fn thumbnail_host_validation_allows_valid_domains() {
        let allowed_urls = [
            "https://i.animepahe.com/uploads/snapshots/123.jpg",
            "https://i.animepahe.pw/snapshots/abc.jpg",
            "https://animepahe.org/snapshots/def.jpg",
            "https://i.animepahe.ru/snapshots/xyz.jpg",
            "https://i.animepahe.si/snapshots/xyz.jpg",
        ];
        for u in allowed_urls {
            let parsed = url::Url::parse(u).unwrap();
            let host = parsed.host_str().unwrap().to_ascii_lowercase();
            let ok = host.ends_with(".animepahe.com")
                || host == "animepahe.com"
                || host.ends_with(".animepahe.pw")
                || host == "animepahe.pw"
                || host.ends_with(".animepahe.org")
                || host == "animepahe.org"
                || host.ends_with(".animepahe.ru")
                || host == "animepahe.ru"
                || host.ends_with(".animepahe.si")
                || host == "animepahe.si"
                || host.ends_with(".owocdn.com")
                || host.ends_with(".owocdn.top")
                || host.ends_with(".kwik.cx")
                || host.ends_with(".kwik.si");
            assert!(ok, "Expected host {} to be allowed", host);
        }

        let disallowed_urls = [
            "https://malicious.site/exploit.jpg",
            "https://google.com/test.jpg",
            "https://animepahe.com.attacker.com/evil.jpg",
        ];
        for u in disallowed_urls {
            let parsed = url::Url::parse(u).unwrap();
            let host = parsed.host_str().unwrap().to_ascii_lowercase();
            let ok = host.ends_with(".animepahe.com")
                || host == "animepahe.com"
                || host.ends_with(".animepahe.pw")
                || host == "animepahe.pw"
                || host.ends_with(".animepahe.org")
                || host == "animepahe.org"
                || host.ends_with(".animepahe.ru")
                || host == "animepahe.ru"
                || host.ends_with(".animepahe.si")
                || host == "animepahe.si"
                || host.ends_with(".owocdn.com")
                || host.ends_with(".owocdn.top")
                || host.ends_with(".kwik.cx")
                || host.ends_with(".kwik.si");
            assert!(!ok, "Expected host {} to be rejected", host);
        }
    }

    #[test]
    fn detect_image_mime_identifies_formats_and_rejects_html() {
        assert_eq!(
            detect_image_mime(b"RIFF\x24\x00\x00\x00WEBPVP8 "),
            Some("image/webp")
        );
        assert_eq!(
            detect_image_mime(b"\xFF\xD8\xFF\xE0\x00\x10JFIF"),
            Some("image/jpeg")
        );
        assert_eq!(
            detect_image_mime(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0d"),
            Some("image/png")
        );
        assert_eq!(detect_image_mime(b"GIF89a\x01\x00"), Some("image/gif"));
        assert_eq!(
            detect_image_mime(b"\x00\x00\x00\x1cftypavif\x00\x00"),
            Some("image/avif")
        );
        assert_eq!(detect_image_mime(b"<!DOCTYPE html><html>403</html>"), None);
        assert_eq!(detect_image_mime(b""), None);
    }

    #[test]
    fn accepts_gzip_parses_header_variants() {
        let mut h = HeaderMap::new();
        assert!(!accepts_gzip(&h));

        h.insert(header::ACCEPT_ENCODING, "deflate, br".parse().unwrap());
        assert!(!accepts_gzip(&h));

        h.insert(
            header::ACCEPT_ENCODING,
            "gzip, deflate, br, zstd".parse().unwrap(),
        );
        assert!(accepts_gzip(&h));

        h.insert(header::ACCEPT_ENCODING, "br, GZIP;q=0.8".parse().unwrap());
        assert!(accepts_gzip(&h));
    }

    #[test]
    fn serves_embedded_static_with_gzip_and_etag() {
        let asset = crate::assets::lookup_static("icon.svg").unwrap();
        let mut h = HeaderMap::new();
        h.insert(header::ACCEPT_ENCODING, "gzip".parse().unwrap());
        let resp = serve_embedded_asset(&h, asset);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok()),
            Some("gzip")
        );

        let asset2 = crate::assets::lookup_static("icon.svg").unwrap();
        h.insert(header::IF_NONE_MATCH, asset2.etag.parse().unwrap());
        let not_mod = serve_embedded_asset(&h, asset2);
        assert_eq!(not_mod.status(), StatusCode::NOT_MODIFIED);
    }

    #[test]
    fn parse_stream_index_accepts_plain_and_suffixed_indices() {
        assert_eq!(parse_stream_index("0.ts", ".ts"), Some(0));
        assert_eq!(parse_stream_index("42.ts", ".ts"), Some(42));
        assert_eq!(parse_stream_index("7", ".ts"), Some(7));
        assert_eq!(parse_stream_index("0.mp4", ".mp4"), Some(0));
        assert_eq!(parse_stream_index("3.key", ".key"), Some(3));
        assert_eq!(parse_stream_index("abc.ts", ".ts"), None);
        assert_eq!(parse_stream_index("-1.ts", ".ts"), None);
    }
}
