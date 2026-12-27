use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

pub struct ProgressUpdate {
    pub percent: f64,
    pub size_str: String,
    pub speed_str: String,
    pub speed_bps: f64,
    pub eta_str: String,
    pub file_name: String,
}

/// Information about a single HLS media segment
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SegmentInfo {
    pub url: String,
    pub seq_num: u64,
    pub key_url: Option<String>,
    pub iv: Option<[u8; 16]>,
}

#[derive(Clone, Debug)]
struct ActiveKey {
    uri: String,
    explicit_iv: Option<[u8; 16]>,
}

/// Configuration bundle for [`HlsDownloader::download_stream`].
///
/// Grouping these into a struct keeps the call-site clean and silences the
/// `clippy::too_many_arguments` lint without changing any behaviour.
pub struct DownloadConfig<F>
where
    F: Fn(ProgressUpdate) + Send + Sync + 'static,
{
    /// URL of the master or media `.m3u8` playlist.
    pub m3u8_url: String,
    /// Optional `Referer` header value sent with every segment request.
    pub referer: Option<String>,
    /// Final output path (e.g. `<anime_dir>/1.mp4`).
    pub dest_path: PathBuf,
    /// Optional stable key for the fragment cache directory (so storage fallbacks reuse cached fragments).
    pub cache_key: Option<String>,
    /// When `true`, replace existing destination file on completion.
    pub replace_existing: bool,
    /// Maximum concurrent fragment downloads (clamped to 1–64).
    pub concurrency: usize,
    /// Shared cancellation flag; set to `true` to abort mid-download.
    pub stop_signal: Arc<AtomicBool>,
    /// Shared pause flag; set to `true` to pause downloading.
    pub pause_signal: Arc<AtomicBool>,
    /// Notify handle to wake up workers when resumed or cancelled.
    pub pause_notify: Arc<tokio::sync::Notify>,
    /// Called after each fragment completes with cumulative progress metrics.
    pub progress_cb: F,
}

async fn wait_for_stop(stop: &AtomicBool, notify: Option<&tokio::sync::Notify>) {
    loop {
        if stop.load(Ordering::Relaxed) {
            return;
        }
        match notify {
            Some(n) => {
                tokio::select! {
                    _ = n.notified() => {}
                    _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                }
            }
            None => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

async fn cancellable_sleep(
    dur: Duration,
    stop: &AtomicBool,
    notify: Option<&tokio::sync::Notify>,
) -> bool {
    if stop.load(Ordering::Relaxed) {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(dur) => stop.load(Ordering::Relaxed),
        _ = wait_for_stop(stop, notify) => true,
    }
}

fn format_reqwest_err(e: &reqwest::Error) -> String {
    let mut parts = vec![e.to_string()];
    let mut source = std::error::Error::source(e);
    while let Some(s) = source {
        parts.push(s.to_string());
        source = s.source();
    }
    if parts.len() > 1 {
        format!("{} ({})", parts[0], parts[1..].join(" -> "))
    } else {
        parts[0].clone()
    }
}

/// Picks the highest-bandwidth (and highest-resolution tie-break) variant URI
/// from an HLS master playlist.
pub(crate) fn pick_best_master_variant(body: &str, base_url: &url::Url) -> Option<String> {
    let lines: Vec<&str> = body.lines().collect();
    let mut best: Option<(u64, u64, String)> = None;
    for i in 0..lines.len() {
        let line = lines[i].trim();
        if !line.starts_with("#EXT-X-STREAM-INF") || i + 1 >= lines.len() {
            continue;
        }
        let next_line = lines[i + 1].trim();
        if next_line.is_empty() || next_line.starts_with('#') {
            continue;
        }
        let attrs = parse_hls_attributes(line.strip_prefix("#EXT-X-STREAM-INF:").unwrap_or(""));
        let bandwidth = attrs
            .iter()
            .find(|(k, _)| k == "BANDWIDTH")
            .and_then(|(_, v)| v.parse::<u64>().ok())
            .unwrap_or(0);
        let height = attrs
            .iter()
            .find(|(k, _)| k == "RESOLUTION")
            .and_then(|(_, v)| v.split_once('x'))
            .and_then(|(_, h)| h.parse::<u64>().ok())
            .unwrap_or(0);
        if let Ok(resolved) = base_url.join(next_line) {
            let score = (bandwidth, height);
            if best
                .as_ref()
                .map(|(b, h, _)| score > (*b, *h))
                .unwrap_or(true)
            {
                best = Some((bandwidth, height, resolved.to_string()));
            }
        }
    }
    best.map(|(_, _, url)| url)
}

fn apply_hls_headers(
    req: reqwest::RequestBuilder,
    referer: Option<&str>,
) -> reqwest::RequestBuilder {
    let mut req = req
        .header("Accept", "*/*")
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Sec-Fetch-Dest", "empty")
        .header("Sec-Fetch-Mode", "cors")
        .header("Sec-Fetch-Site", "cross-site");
    if let Some(ref_str) = referer.filter(|r| !r.is_empty()) {
        req = req.header("Referer", ref_str);
        if let Some(origin) = crate::kwik::origin_of(ref_str) {
            req = req.header("Origin", origin);
        }
    }
    req
}

#[cfg(not(target_os = "android"))]
const HLS_HTTP_POOL_SIZE: usize = 32;
#[cfg(target_os = "android")]
const HLS_HTTP_POOL_SIZE: usize = 24;
const GLOBAL_SEGMENT_CONCURRENCY: usize = 64;
#[cfg(not(target_os = "android"))]
const DISK_WRITE_CONCURRENCY: usize = 16;
#[cfg(target_os = "android")]
const DISK_WRITE_CONCURRENCY: usize = 8;
const POOL_REFRESH_EPISODES: usize = 10;
const POOL_REFRESH_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const POOL_REFRESH_COOLDOWN: Duration = Duration::from_secs(15);
const PROACTIVE_REFRESH_COOLDOWN: Duration = Duration::from_secs(5);
const SLOT_REPLACE_COOLDOWN: Duration = Duration::from_secs(5);
const SEGMENT_TOTAL_TIMEOUT: Duration = Duration::from_secs(60);
const SEGMENT_READ_TIMEOUT: Duration = Duration::from_secs(15);
const SEGMENT_CONNECT_TIMEOUT: Duration = Duration::from_secs(12);
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const DIRECT_403_FALLBACK_THRESHOLD: usize = 3;
const BROWSER_FALLBACK_PROBE_INTERVAL: usize = 32;
#[cfg(target_os = "android")]
const BROWSER_FALLBACK_CONCURRENCY: usize = 12;
#[cfg(not(target_os = "android"))]
const BROWSER_FALLBACK_CONCURRENCY: usize = 16;

/// Computes the deterministic 16-hex-char cache stem used under
/// `<cache_dir>/fragments/` for a given `cache_key` (or `dest_path`).
pub fn stream_cache_stem(cache_key: Option<&str>, dest_path: Option<&Path>) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    if let Some(key) = cache_key {
        key.hash(&mut hasher);
    } else if let Some(path) = dest_path {
        path.hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

/// Removes cached fragment directories and intermediate temp files for a single
/// `cache_key` inside the provided `fragments/` directory.
pub fn cleanup_fragment_cache_for_key_in(cache_frag_root: &Path, cache_key: &str) {
    let stem = stream_cache_stem(Some(cache_key), None);
    let _ = fs::remove_dir_all(cache_frag_root.join(&stem));
    let _ = fs::remove_file(cache_frag_root.join(format!("{}.ts", stem)));
    let _ = fs::remove_file(cache_frag_root.join(format!("{}.part.mp4", stem)));
    let _ = fs::remove_file(cache_frag_root.join(format!("{}.part.mdat.tmp", stem)));
}

/// Removes cached fragment directories and intermediate temp files for a single
/// `cache_key` (e.g. when the user removes a paused/queued episode or anime).
pub fn cleanup_fragment_cache_for_key(cache_key: &str) {
    let cache_frag_root = crate::config::cache_dir().join("fragments");
    cleanup_fragment_cache_for_key_in(&cache_frag_root, cache_key);
}

/// Cleans up leftover crash temp files (`*.ts`, `*.part.mp4`, `*.mdat.tmp`,
/// `*.ts.tmp`) inside the provided `fragments/` directory and prunes orphaned
/// fragment directories older than 14 days not in `active_cache_stems`.
pub fn cleanup_orphan_temp_files_in(cache_frag_root: &Path, active_cache_stems: &HashSet<String>) {
    let Ok(entries) = fs::read_dir(cache_frag_root) else {
        return;
    };
    let max_age = Duration::from_secs(14 * 24 * 3600);
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_file() {
            if name.ends_with(".ts")
                || name.ends_with(".part.mp4")
                || name.ends_with(".mdat.tmp")
                || name.ends_with(".ts.tmp")
            {
                let _ = fs::remove_file(&path);
            }
        } else if path.is_dir() && !active_cache_stems.contains(&name) {
            let stale = fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|mtime| mtime.elapsed().ok())
                .map(|age| age > max_age)
                .unwrap_or(false);
            if stale {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}

/// Cleans up leftover crash temp files (`*.ts`, `*.part.mp4`, `*.mdat.tmp`,
/// `*.ts.tmp`) under `cache/fragments/` at startup and prunes orphaned fragment
/// directories older than 14 days that do not belong to `active_cache_stems`.
pub fn cleanup_orphan_temp_files(active_cache_stems: &HashSet<String>) {
    let cache_frag_root = crate::config::cache_dir().join("fragments");
    cleanup_orphan_temp_files_in(&cache_frag_root, active_cache_stems);
}

/// Locates the `ffmpeg` binary across explicit env override, `PATH`,
/// executable/project local `bin/` folders, and Windows `%LOCALAPPDATA%\PaheFlow\bin`.
pub fn find_ffmpeg() -> Option<PathBuf> {
    if let Ok(env_path) = std::env::var("ANIMEPAHE_FFMPEG_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
            if let Ok(resolved) = which::which(trimmed) {
                return Some(resolved);
            }
        }
    }

    let bin_name = if cfg!(target_os = "windows") {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };

    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("app-bundle").join("bin").join(bin_name));
            candidates.push(exe_dir.join("bin").join(bin_name));
            candidates.push(exe_dir.join(bin_name));
        }
    }
    let project = crate::config::resource_dir();
    candidates.push(project.join("bin").join(bin_name));
    candidates.push(project.join("app-bundle").join("bin").join(bin_name));
    candidates.push(project.join(".uv").join("bin").join(bin_name));

    #[cfg(target_os = "windows")]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            candidates.push(
                PathBuf::from(local)
                    .join("PaheFlow")
                    .join("bin")
                    .join(bin_name),
            );
        }
    }

    if let Some(found) = candidates.into_iter().find(|p| p.is_file()) {
        return Some(found);
    }

    which::which("ffmpeg").ok()
}

/// Optional browser-like fetch context (Android WebView bridge / desktop
/// `curl-impersonate`) used for AES-128 key requests (`mon.key`) and automatic
/// fallback if a segment CDN rejects plain `reqwest` with HTTP 403.
#[derive(Clone)]
pub struct BrowserFetchContext {
    pub client: crate::client::HttpClient,
    pub cfg: crate::config::AppConfig,
}

async fn fetch_segment_via_browser(
    bctx: &BrowserFetchContext,
    browser_sem: &Semaphore,
    seg_url: &str,
    referer: Option<&str>,
    seg_key_bytes: Option<&[u8]>,
    seg_iv: Option<&[u8; 16]>,
    stop: &AtomicBool,
    notify: &tokio::sync::Notify,
) -> Result<Vec<u8>, String> {
    let _b_permit = tokio::select! {
        p = browser_sem.acquire() => p.map_err(|e| e.to_string())?,
        _ = wait_for_stop(stop, Some(notify)) => {
            return Err("Cancelled by user".to_string());
        }
    };
    let bytes = tokio::select! {
        r = bctx.client.fetch_binary(seg_url, referer, &bctx.cfg) => r?,
        _ = wait_for_stop(stop, Some(notify)) => {
            return Err("Cancelled by user".to_string());
        }
    };
    if bytes.is_empty() {
        return Err("Empty fragment response from browser fallback".to_string());
    }
    if let (Some(key), Some(iv)) = (seg_key_bytes, seg_iv) {
        decrypt_aes128_cbc_in_place(bytes, key, iv)
            .map_err(|e| format!("Decrypt failed (corrupt/truncated fragment): {}", e))
    } else {
        Ok(bytes)
    }
}

fn build_hls_client(ua: &str, resolver: Arc<crate::dns::SmartDnsResolver>) -> reqwest::Client {
    // Use independent HTTP/2-capable client pools sharing one SmartDnsResolver
    // (which round-robins across CDN edge IPv4s). Keeping pool idle lifetime
    // bounded and proactively rotating clients prevents long-lived TCP/HTTP2
    // flows from being bandwidth-shaped by CDN edges after multiple episodes.
    reqwest::Client::builder()
        .dns_resolver(resolver)
        .tcp_nodelay(true)
        .http2_adaptive_window(true)
        .http2_initial_stream_window_size(2 * 1024 * 1024)
        .http2_initial_connection_window_size(8 * 1024 * 1024)
        .http2_keep_alive_interval(Some(Duration::from_secs(15)))
        .http2_keep_alive_timeout(Duration::from_secs(10))
        .pool_max_idle_per_host(if HLS_HTTP_POOL_SIZE >= 32 {
            2
        } else if HLS_HTTP_POOL_SIZE >= 16 {
            4
        } else {
            8
        })
        .timeout(SEGMENT_TOTAL_TIMEOUT)
        .read_timeout(SEGMENT_READ_TIMEOUT)
        .connect_timeout(SEGMENT_CONNECT_TIMEOUT)
        .user_agent(ua)
        .tcp_keepalive(Duration::from_secs(20))
        .pool_idle_timeout(POOL_IDLE_TIMEOUT)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Detects a slow-drip / bandwidth-shaped segment stream before `SEGMENT_TOTAL_TIMEOUT`
/// is hit. Calibrated against `peak_bps` so users on genuinely slower connections are
/// never falsely aborted, while throttled sockets on high-bandwidth lines are recycled fast.
fn detect_slow_drip_bps(bytes: usize, elapsed: Duration, peak_bps: u64) -> Option<u64> {
    let secs = elapsed.as_secs_f64();
    if secs < 6.0 {
        return None;
    }
    let bps = (bytes as f64 / secs) as u64;
    if secs >= 10.0 && bps < 8 * 1024 {
        return Some(bps);
    }
    if peak_bps >= 3 * 1024 * 1024 && secs >= 8.0 && bps < 96 * 1024 {
        return Some(bps);
    }
    if peak_bps >= 1_536 * 1024 && bps < 48 * 1024 {
        return Some(bps);
    }
    None
}

/// Returns `true` when sustained aggregate throughput has collapsed far below
/// the session's observed peak bandwidth (e.g. 10 MiB/s -> 150 KiB/s).
fn is_throughput_collapse(current_bps: u64, peak_bps: u64) -> bool {
    peak_bps >= 2 * 1024 * 1024 && current_bps < 600 * 1024 && current_bps.saturating_mul(5) < peak_bps
}

fn step_down_adaptive_cap(current_cap: usize, max_workers: usize) -> usize {
    let max_w = max_workers.max(1);
    let floor = 4usize.min(max_w).max(1);
    let reduced = current_cap.saturating_mul(3) / 4;
    reduced.max(floor).min(max_w)
}

fn step_up_adaptive_cap(current_cap: usize, max_workers: usize) -> usize {
    current_cap.saturating_add(1).min(max_workers.max(1)).max(1)
}

fn atomic_step_down_adaptive_cap(
    cap: &AtomicUsize,
    last_step_down_ms: &AtomicU64,
    now_ms: u64,
    max_workers: usize,
) -> bool {
    const STEP_DOWN_DEBOUNCE_MS: u64 = 1500;
    let prev = last_step_down_ms.load(Ordering::Acquire);
    if prev != 0 && now_ms.saturating_sub(prev) < STEP_DOWN_DEBOUNCE_MS {
        return false;
    }
    if last_step_down_ms
        .compare_exchange(prev, now_ms.max(1), Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return false;
    }
    let mut cur = cap.load(Ordering::Acquire);
    loop {
        let next = step_down_adaptive_cap(cur, max_workers);
        if next == cur {
            break;
        }
        match cap.compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => break,
            Err(actual) => cur = actual,
        }
    }
    true
}

fn atomic_step_up_adaptive_cap(cap: &AtomicUsize, max_workers: usize) {
    let mut cur = cap.load(Ordering::Acquire);
    loop {
        let next = step_up_adaptive_cap(cur, max_workers);
        if next == cur {
            break;
        }
        match cap.compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => break,
            Err(actual) => cur = actual,
        }
    }
}

/// Removes the wrapped file when dropped, including while unwinding from a
/// panic, so temporary mux artifacts never outlive a failed remux.
struct TempPathGuard(Option<PathBuf>);

impl TempPathGuard {
    fn new(path: Option<PathBuf>) -> Self {
        Self(path)
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for TempPathGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

enum SegmentReadError {
    Cancelled,
    SlowDrip {
        bytes: usize,
        elapsed_ms: u64,
        bps: u64,
    },
    Transport(String),
}

async fn read_segment_body_with_stall_guard(
    mut res: reqwest::Response,
    peak_bps: u64,
    enable_stall_abort: bool,
    stop: &AtomicBool,
    notify: &tokio::sync::Notify,
) -> Result<Vec<u8>, SegmentReadError> {
    let hint = res
        .content_length()
        .unwrap_or(0)
        .min(16 * 1024 * 1024) as usize;
    let mut buf = Vec::with_capacity(hint);
    let started = Instant::now();
    let mut stall_tick = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(2),
        Duration::from_secs(2),
    );
    stall_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        let chunk_res = tokio::select! {
            c = res.chunk() => c,
            _ = stall_tick.tick(), if enable_stall_abort => {
                let elapsed = started.elapsed();
                if let Some(bps) = detect_slow_drip_bps(buf.len(), elapsed, peak_bps) {
                    return Err(SegmentReadError::SlowDrip {
                        bytes: buf.len(),
                        elapsed_ms: elapsed.as_millis() as u64,
                        bps,
                    });
                }
                continue;
            }
            _ = wait_for_stop(stop, Some(notify)) => {
                return Err(SegmentReadError::Cancelled);
            }
        };
        match chunk_res {
            Ok(Some(chunk)) => {
                buf.extend_from_slice(&chunk);
                if enable_stall_abort {
                    let elapsed = started.elapsed();
                    if let Some(bps) = detect_slow_drip_bps(buf.len(), elapsed, peak_bps) {
                        return Err(SegmentReadError::SlowDrip {
                            bytes: buf.len(),
                            elapsed_ms: elapsed.as_millis() as u64,
                            bps,
                        });
                    }
                }
            }
            Ok(None) => return Ok(buf),
            Err(e) => return Err(SegmentReadError::Transport(format_reqwest_err(&e))),
        }
    }
}

struct HlsClientPool {
    user_agent: String,
    resolver: Arc<crate::dns::SmartDnsResolver>,
    clients: RwLock<Vec<reqwest::Client>>,
    slot_last_replaced: Mutex<Vec<Option<Instant>>>,
    last_full_refresh: Mutex<Option<Instant>>,
    created_at: Instant,
    generation: AtomicU64,
    bytes_since_refresh: AtomicU64,
    episodes_since_refresh: AtomicUsize,
    peak_bps: AtomicU64,
    rate_limit_until_ms: AtomicU64,
    next_episode_slot_offset: AtomicUsize,
    slow_events_window: Mutex<(Instant, usize)>,
}

impl HlsClientPool {
    fn new(ua: &str) -> Self {
        let resolver = Arc::new(crate::dns::SmartDnsResolver::new());
        let mut clients = Vec::with_capacity(HLS_HTTP_POOL_SIZE);
        for _ in 0..HLS_HTTP_POOL_SIZE {
            clients.push(build_hls_client(ua, resolver.clone()));
        }
        let now = Instant::now();
        Self {
            user_agent: ua.to_string(),
            resolver,
            clients: RwLock::new(clients),
            slot_last_replaced: Mutex::new(vec![None; HLS_HTTP_POOL_SIZE]),
            last_full_refresh: Mutex::new(None),
            created_at: now,
            generation: AtomicU64::new(0),
            bytes_since_refresh: AtomicU64::new(0),
            episodes_since_refresh: AtomicUsize::new(0),
            peak_bps: AtomicU64::new(0),
            rate_limit_until_ms: AtomicU64::new(0),
            next_episode_slot_offset: AtomicUsize::new(0),
            slow_events_window: Mutex::new((now, 0)),
        }
    }

    fn client_for(&self, idx: usize) -> reqwest::Client {
        let guard = self.clients.read().unwrap_or_else(|e| e.into_inner());
        guard[idx % guard.len()].clone()
    }

    fn allocate_episode_slot_offset(&self, worker_count: usize) -> usize {
        self.next_episode_slot_offset
            .fetch_add(worker_count.max(1), Ordering::Relaxed)
    }

    fn generation(&self) -> u64 {
        self.generation.load(Ordering::Relaxed)
    }

    fn replace_slot(&self, slot_idx: usize) -> bool {
        let slot = slot_idx % HLS_HTTP_POOL_SIZE;
        {
            let mut times = self
                .slot_last_replaced
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = times[slot] {
                if prev.elapsed() < SLOT_REPLACE_COOLDOWN {
                    return false;
                }
            }
            times[slot] = Some(Instant::now());
        }
        let fresh = build_hls_client(&self.user_agent, self.resolver.clone());
        let mut guard = self.clients.write().unwrap_or_else(|e| e.into_inner());
        if slot < guard.len() {
            guard[slot] = fresh;
            true
        } else {
            false
        }
    }

    fn refresh_all(&self, clear_dns: bool, min_cooldown: Duration) -> bool {
        {
            let mut last = self
                .last_full_refresh
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = *last {
                if !min_cooldown.is_zero() && prev.elapsed() < min_cooldown {
                    return false;
                }
            }
            *last = Some(Instant::now());
        }
        if clear_dns {
            self.resolver.clear_cache();
        }
        let mut fresh_clients = Vec::with_capacity(HLS_HTTP_POOL_SIZE);
        for _ in 0..HLS_HTTP_POOL_SIZE {
            fresh_clients.push(build_hls_client(&self.user_agent, self.resolver.clone()));
        }
        {
            let mut guard = self.clients.write().unwrap_or_else(|e| e.into_inner());
            *guard = fresh_clients;
        }
        {
            let mut times = self
                .slot_last_replaced
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for slot in times.iter_mut() {
                *slot = None;
            }
        }
        self.bytes_since_refresh.store(0, Ordering::Relaxed);
        self.episodes_since_refresh.store(0, Ordering::Relaxed);
        self.generation.fetch_add(1, Ordering::Relaxed);
        true
    }

    fn on_episode_start(&self) -> bool {
        let eps = self.episodes_since_refresh.load(Ordering::Relaxed);
        let bytes = self.bytes_since_refresh.load(Ordering::Relaxed);
        if eps >= POOL_REFRESH_EPISODES || bytes >= POOL_REFRESH_BYTES {
            if self.refresh_all(true, PROACTIVE_REFRESH_COOLDOWN) {
                eprintln!(
                    "[HLS] Proactively rotated HTTP connection pool (after {} episodes, {:.1} MiB transferred)",
                    eps,
                    bytes as f64 / 1_048_576.0
                );
                return true;
            }
        }
        false
    }

    fn on_episode_finish(&self) {
        self.episodes_since_refresh.fetch_add(1, Ordering::Relaxed);
    }

    fn record_bytes(&self, n: u64) {
        self.bytes_since_refresh.fetch_add(n, Ordering::Relaxed);
    }

    fn update_peak_bps(&self, bps: u64) {
        self.peak_bps.fetch_max(bps, Ordering::Relaxed);
    }

    fn peak_bps(&self) -> u64 {
        self.peak_bps.load(Ordering::Relaxed)
    }

    fn note_rate_limit(&self, delay: Duration) {
        let now_ms = self.created_at.elapsed().as_millis() as u64;
        let until = now_ms.saturating_add(delay.as_millis() as u64);
        self.rate_limit_until_ms.fetch_max(until, Ordering::Relaxed);
    }

    async fn wait_rate_limit(&self, stop: &AtomicBool, notify: &tokio::sync::Notify) -> bool {
        let now_ms = self.created_at.elapsed().as_millis() as u64;
        let until = self.rate_limit_until_ms.load(Ordering::Relaxed);
        if until > now_ms {
            let wait_ms = (until - now_ms).min(10_000) + fastrand::u64(25..150);
            return cancellable_sleep(Duration::from_millis(wait_ms), stop, Some(notify)).await;
        }
        false
    }

    /// Records a slow-drip or rate-limit event. If 3+ events occur within 20s,
    /// triggers a debounced full HTTP pool + DNS rotation and returns `true`.
    fn note_slow_or_throttle_event(&self) -> bool {
        let should_refresh = {
            let mut win = self
                .slow_events_window
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if win.0.elapsed() > Duration::from_secs(20) {
                *win = (Instant::now(), 1);
                false
            } else {
                win.1 += 1;
                if win.1 >= 3 {
                    *win = (Instant::now(), 0);
                    true
                } else {
                    false
                }
            }
        };
        if should_refresh {
            self.refresh_all(true, POOL_REFRESH_COOLDOWN)
        } else {
            false
        }
    }
}

pub struct HlsDownloader {
    pool: Arc<HlsClientPool>,
    global_seg_sem: Arc<Semaphore>,
    browser_fallback_sem: Arc<Semaphore>,
    disk_write_sem: Arc<Semaphore>,
}

impl Default for HlsDownloader {
    fn default() -> Self {
        Self::new(None)
    }
}

impl HlsDownloader {
    pub fn new(user_agent: Option<&str>) -> Self {
        let ua = match user_agent {
            Some(u) if !u.trim().is_empty() => u.trim(),
            _ => "Mozilla/5.0 (X11; Linux x86_64; rv:159.0) Gecko/20100101 Firefox/159.0",
        };
        Self {
            pool: Arc::new(HlsClientPool::new(ua)),
            global_seg_sem: Arc::new(Semaphore::new(GLOBAL_SEGMENT_CONCURRENCY)),
            browser_fallback_sem: Arc::new(Semaphore::new(BROWSER_FALLBACK_CONCURRENCY)),
            disk_write_sem: Arc::new(Semaphore::new(DISK_WRITE_CONCURRENCY)),
        }
    }

    /// Forces a fresh HTTP connection pool (and optionally clears cached DNS)
    /// so subsequent requests open new TCP/TLS sockets.
    pub fn refresh_pool(&self, clear_dns: bool) {
        self.pool.refresh_all(clear_dns, Duration::ZERO);
    }

    /// Returns the number of times this downloader's HTTP pool has been rotated.
    pub fn pool_generation(&self) -> u64 {
        self.pool.generation()
    }

    fn client_for(&self, idx: usize) -> reqwest::Client {
        self.pool.client_for(idx)
    }

    /// Resolves an m3u8 playlist to its segment information (including AES-128 decryption keys).
    pub async fn parse_playlist(
        &self,
        m3u8_url: &str,
        referer: Option<&str>,
    ) -> Result<Vec<SegmentInfo>, String> {
        self.parse_playlist_cancellable(m3u8_url, referer, None)
            .await
    }

    async fn parse_playlist_cancellable(
        &self,
        m3u8_url: &str,
        referer: Option<&str>,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<Vec<SegmentInfo>, String> {
        let mut last_err = String::new();
        let mut body = String::new();

        for attempt in 1..=4 {
            if let Some((stop, _)) = cancel {
                if stop.load(Ordering::Relaxed) {
                    return Err("Cancelled by user".to_string());
                }
            }
            let req = apply_hls_headers(self.client_for(attempt - 1).get(m3u8_url), referer);

            let send_res = if let Some((stop, notify)) = cancel {
                tokio::select! {
                    r = req.send() => r,
                    _ = wait_for_stop(stop, Some(notify)) => {
                        return Err("Cancelled by user".to_string());
                    }
                }
            } else {
                req.send().await
            };

            let mut retry_delay = Duration::from_millis(500 * attempt as u64);

            match send_res {
                Ok(res) => {
                    let status = res.status();
                    if !status.is_success() {
                        last_err = format!("m3u8 request failed with HTTP {}", status);
                        if status == reqwest::StatusCode::NOT_FOUND
                            || status == reqwest::StatusCode::GONE
                        {
                            return Err(last_err);
                        }
                        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                            let ra = res
                                .headers()
                                .get(reqwest::header::RETRY_AFTER)
                                .and_then(|v| v.to_str().ok())
                                .and_then(|s| s.parse::<u64>().ok())
                                .unwrap_or(2);
                            retry_delay = Duration::from_secs(ra.clamp(1, 10));
                        } else if status == reqwest::StatusCode::FORBIDDEN && attempt >= 2 {
                            return Err(last_err);
                        }
                    } else {
                        let text_res = if let Some((stop, notify)) = cancel {
                            tokio::select! {
                                t = res.text() => t,
                                _ = wait_for_stop(stop, Some(notify)) => {
                                    return Err("Cancelled by user".to_string());
                                }
                            }
                        } else {
                            res.text().await
                        };
                        match text_res {
                            Ok(b) => {
                                let lower = b.to_ascii_lowercase();
                                if !b.contains("#EXTM3U")
                                    && (lower.contains("<html") || lower.contains("<!doctype"))
                                {
                                    last_err = "m3u8 request returned HTML instead of a playlist"
                                        .to_string();
                                } else {
                                    body = b;
                                    break;
                                }
                            }
                            Err(e) => {
                                last_err =
                                    format!("Failed to read m3u8 body: {}", format_reqwest_err(&e));
                            }
                        }
                    }
                }
                Err(e) => {
                    last_err = format!("Failed to fetch m3u8: {}", format_reqwest_err(&e));
                }
            }
            if attempt < 4 {
                if let Some((stop, notify)) = cancel {
                    if cancellable_sleep(retry_delay, stop, Some(notify)).await {
                        return Err("Cancelled by user".to_string());
                    }
                } else {
                    tokio::time::sleep(retry_delay).await;
                }
            }
        }

        if body.is_empty() {
            return Err(if !last_err.is_empty() {
                last_err
            } else {
                "Empty m3u8 response".to_string()
            });
        }
        self.parse_playlist_from_body_cancellable(&body, m3u8_url, referer, cancel)
            .await
    }

    /// Parses an already-downloaded playlist body. Used when the manifest was
    /// fetched by the browser-like client (which can pass Cloudflare checks
    /// that plain `reqwest` cannot) instead of by this downloader.
    pub(crate) async fn parse_playlist_from_body_cancellable(
        &self,
        body: &str,
        m3u8_url: &str,
        referer: Option<&str>,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<Vec<SegmentInfo>, String> {
        let base_url = match url::Url::parse(m3u8_url) {
            Ok(u) => u,
            Err(_) => return Err("Invalid m3u8 URL".to_string()),
        };

        // If master playlist with STREAM-INF, choose the highest-bandwidth
        // variant instead of blindly taking the first (often the lowest).
        if body.contains("#EXT-X-STREAM-INF") {
            if let Some(best_url) = pick_best_master_variant(body, &base_url) {
                return Box::pin(self.parse_playlist_cancellable(&best_url, referer, cancel)).await;
            }
        }

        parse_media_playlist(body, &base_url)
    }

    /// Downloads segments concurrently with progress tracking and muxes to MP4.
    ///
    /// All options are passed via [`DownloadConfig`] to avoid an overlong argument list.
    pub async fn download_stream<F>(&self, config: DownloadConfig<F>) -> Result<(), String>
    where
        F: Fn(ProgressUpdate) + Send + Sync + 'static,
    {
        self.download_stream_inner(config, None, None, None).await
    }

    /// Same as [`Self::download_stream`], but uses an already-fetched playlist
    /// body. This lets the caller fetch the manifest through curl-impersonate
    /// (desktop) or the WebView bridge (Android), which can pass Cloudflare's
    /// TLS-fingerprint checks that plain `reqwest` cannot.
    pub async fn download_stream_with_optional_playlist<F>(
        &self,
        config: DownloadConfig<F>,
        playlist_body: Option<String>,
    ) -> Result<(), String>
    where
        F: Fn(ProgressUpdate) + Send + Sync + 'static,
    {
        self.download_stream_inner(config, playlist_body, None, None)
            .await
    }

    /// Same as [`Self::download_stream_with_optional_playlist`], and also
    /// provides a browser-like fetch context for AES-128 keys (`mon.key`) and
    /// automatic HTTP 403 segment fallback.
    pub async fn download_stream_with_context<F>(
        &self,
        config: DownloadConfig<F>,
        playlist_body: Option<String>,
        browser_ctx: Option<BrowserFetchContext>,
    ) -> Result<(), String>
    where
        F: Fn(ProgressUpdate) + Send + Sync + 'static,
    {
        self.download_stream_inner(config, playlist_body, browser_ctx, None)
            .await
    }

    /// Same as [`Self::download_stream_with_context`], and invokes
    /// `on_fragments_downloaded` immediately after all HLS fragments finish
    /// downloading (before local assembly/remuxing) so the runner can pipeline
    /// the next episode's network download while this episode remuxes.
    pub async fn download_stream_with_context_and_hook<F>(
        &self,
        config: DownloadConfig<F>,
        playlist_body: Option<String>,
        browser_ctx: Option<BrowserFetchContext>,
        on_fragments_downloaded: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<(), String>
    where
        F: Fn(ProgressUpdate) + Send + Sync + 'static,
    {
        self.download_stream_inner(config, playlist_body, browser_ctx, on_fragments_downloaded)
            .await
    }

    async fn download_stream_inner<F>(
        &self,
        config: DownloadConfig<F>,
        playlist_body: Option<String>,
        browser_ctx: Option<BrowserFetchContext>,
        on_fragments_downloaded: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<(), String>
    where
        F: Fn(ProgressUpdate) + Send + Sync + 'static,
    {
        let DownloadConfig {
            m3u8_url,
            referer,
            dest_path,
            cache_key,
            replace_existing,
            concurrency,
            stop_signal,
            pause_signal,
            pause_notify,
            progress_cb,
        } = config;

        let m3u8_url = m3u8_url.as_str();
        let referer = referer.as_deref();
        let dest_path: &Path = dest_path.as_path();

        let final_mp4 = dest_path.to_path_buf();
        if final_mp4.exists() && !replace_existing {
            return Ok(());
        }

        if stop_signal.load(Ordering::Relaxed) {
            return Err("Cancelled by user".to_string());
        }

        // Store intermediate fragments and temporary assembly in the application cache.
        // On Android, this avoids writing hundreds of tiny chunks and dot/temp files
        // through the MediaProvider FUSE layer in public storage (e.g. Download/PaheFlow),
        // which triggers "Operation not permitted" (EPERM / os error 1).
        let stream_hash = stream_cache_stem(cache_key.as_deref(), Some(&final_mp4));

        let cache_frag_root = crate::config::cache_dir().join("fragments");
        let temp_dir = cache_frag_root.join(&stream_hash);
        let temp_ts = cache_frag_root.join(format!("{}.ts", stream_hash));
        let target_file = cache_frag_root.join(format!("{}.part.mp4", stream_hash));

        fs::create_dir_all(&cache_frag_root).map_err(|e| {
            format!(
                "Failed to create cache fragments root {:?}: {}",
                cache_frag_root, e
            )
        })?;

        let playlist_body = playlist_body.filter(|body| body.contains("#EXTM3U"));
        let segments = if let Some(ref body) = playlist_body {
            self.parse_playlist_from_body_cancellable(
                body,
                m3u8_url,
                referer,
                Some((&stop_signal, &pause_notify)),
            )
            .await?
        } else {
            self.parse_playlist_cancellable(m3u8_url, referer, Some((&stop_signal, &pause_notify)))
                .await?
        };
        let total_segments = segments.len();

        if stop_signal.load(Ordering::Relaxed) {
            return Err("Cancelled by user".to_string());
        }

        // Pre-fetch any decryption keys required by the stream
        let mut unique_keys = HashSet::new();
        for seg in &segments {
            if let Some(ref k) = seg.key_url {
                unique_keys.insert(k.clone());
            }
        }

        let mut keys_map: HashMap<String, Arc<Vec<u8>>> = HashMap::new();
        for key_url in unique_keys {
            if stop_signal.load(Ordering::Relaxed) {
                return Err("Cancelled by user".to_string());
            }
            let mut key_bytes = None;
            let mut last_err = String::new();

            // AES-128 keys (`mon.key`) are typically hosted on the same
            // Cloudflare-protected CDN as `uwu.m3u8`, so try the browser-like
            // client (Android WebView / desktop curl-impersonate) first.
            if let Some(ref bctx) = browser_ctx {
                let b_res = tokio::select! {
                    r = bctx.client.fetch_binary(&key_url, referer, &bctx.cfg) => r,
                    _ = wait_for_stop(&stop_signal, Some(&pause_notify)) => {
                        return Err("Cancelled by user".to_string());
                    }
                };
                match b_res {
                    Ok(bytes) if bytes.len() == 16 => {
                        key_bytes = Some(bytes);
                    }
                    Ok(bytes) => {
                        last_err = format!(
                            "Invalid AES key length from browser client (expected 16 bytes, got {})",
                            bytes.len()
                        );
                    }
                    Err(e) => {
                        eprintln!(
                            "[HLS] Browser-like key fetch failed ({}), falling back to direct fetch",
                            e
                        );
                        last_err = e;
                    }
                }
            }

            if key_bytes.is_none() {
                for attempt in 1..=6 {
                    if stop_signal.load(Ordering::Relaxed) {
                        return Err("Cancelled by user".to_string());
                    }
                    let req =
                        apply_hls_headers(self.client_for(attempt - 1).get(&key_url), referer);
                    let send_res = tokio::select! {
                        r = req.send() => r,
                        _ = wait_for_stop(&stop_signal, Some(&pause_notify)) => {
                            return Err("Cancelled by user".to_string());
                        }
                    };
                    let mut retry_delay = Duration::from_millis(500 * attempt as u64);
                    match send_res {
                        Ok(res) => {
                            let status = res.status();
                            if !status.is_success() {
                                last_err = format!("Key request failed with HTTP {}", status);
                                if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                                    retry_delay = Duration::from_secs(2);
                                } else if status == reqwest::StatusCode::NOT_FOUND
                                    || status == reqwest::StatusCode::GONE
                                    || (status == reqwest::StatusCode::FORBIDDEN && attempt >= 2)
                                {
                                    return Err(last_err);
                                }
                            } else {
                                let bytes_res = tokio::select! {
                                    b = res.bytes() => b,
                                    _ = wait_for_stop(&stop_signal, Some(&pause_notify)) => {
                                        return Err("Cancelled by user".to_string());
                                    }
                                };
                                match bytes_res {
                                    Ok(bytes) => {
                                        if bytes.len() != 16 {
                                            last_err = format!(
                                                "Invalid AES key length (expected 16 bytes, got {})",
                                                bytes.len()
                                            );
                                        } else {
                                            key_bytes = Some(bytes.to_vec());
                                            break;
                                        }
                                    }
                                    Err(e) => {
                                        last_err = format!(
                                            "Failed to read key bytes: {}",
                                            format_reqwest_err(&e)
                                        );
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            last_err = format!(
                                "Failed to fetch key {}: {}",
                                key_url,
                                format_reqwest_err(&e)
                            );
                        }
                    }
                    if attempt < 6
                        && cancellable_sleep(retry_delay, &stop_signal, Some(&pause_notify)).await
                    {
                        return Err("Cancelled by user".to_string());
                    }
                }
            }
            let bytes = key_bytes.ok_or(last_err)?;
            keys_map.insert(key_url, Arc::new(bytes));
        }

        // Preserve cached fragments across pause/resume and retries even when
        // `replace_existing` is true, as long as the stream signature matches.
        // Only wipe if the stream switched (e.g. different quality/track) or
        // an un-tagged legacy cache exists with `replace_existing`.
        let m3u8_path_sig = url::Url::parse(m3u8_url)
            .map(|u| u.path().to_string())
            .unwrap_or_else(|_| m3u8_url.to_string());
        let expected_meta = format!("{}|{}", m3u8_path_sig, total_segments);
        let meta_path = temp_dir.join(".stream_meta");
        let existing_meta = fs::read_to_string(&meta_path).ok();
        let cache_compatible = match existing_meta.as_deref() {
            Some(m) => m.trim() == expected_meta,
            None => !replace_existing,
        };
        if !cache_compatible {
            let _ = fs::remove_dir_all(&temp_dir);
            let _ = fs::remove_file(&temp_ts);
            let _ = fs::remove_file(&target_file);
        }
        fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("Failed to create fragments directory {:?}: {}", temp_dir, e))?;
        let _ = fs::write(&meta_path, &expected_meta);

        // Remove partial fragment writes left behind by a previous crash.
        // Complete `.ts` fragments are intentionally reused to resume.
        if let Ok(entries) = fs::read_dir(&temp_dir) {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().ends_with(".ts.tmp") {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }

        let mut preexisting_count = 0usize;
        let mut preexisting_bytes = 0u64;
        let mut missing_segments = Vec::new();
        for (idx, seg) in segments.into_iter().enumerate() {
            let seg_path = temp_dir.join(format!("{:06}.ts", idx));
            let valid_existing = fs::metadata(&seg_path)
                .map(|m| if m.len() > 0 { Some(m.len()) } else { None })
                .ok()
                .flatten();
            if let Some(len) = valid_existing {
                preexisting_count += 1;
                preexisting_bytes += len;
            } else {
                missing_segments.push((idx, seg, seg_path));
            }
        }

        let file_name = dest_path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let progress_cb = Arc::new(progress_cb);

        if preexisting_count > 0 {
            let pct = (preexisting_count as f64 / total_segments as f64) * 100.0;
            let size_str = format!("{:.1} MiB", preexisting_bytes as f64 / 1_048_576.0);
            progress_cb(ProgressUpdate {
                percent: pct,
                size_str,
                speed_str: "Resuming...".to_string(),
                speed_bps: 0.0,
                eta_str: "--:--".to_string(),
                file_name: file_name.clone(),
            });
        }

        // Proactively rotate pooled HTTP/2 TCP sockets between episodes after
        // sustained multi-episode/multi-hundred-MiB transfers so CDN edges do
        // not bandwidth-shape long-lived flows.
        self.pool.on_episode_start();

        let worker_count = concurrency.clamp(1, 64).min(missing_segments.len());
        let missing_arc = Arc::new(missing_segments);
        let work_cursor = Arc::new(AtomicUsize::new(0));
        let keys_map = Arc::new(keys_map);
        let completed_segments = Arc::new(AtomicUsize::new(preexisting_count));
        let total_bytes_acc = Arc::new(AtomicU64::new(preexisting_bytes));
        let session_bytes_acc = Arc::new(AtomicU64::new(0));
        let last_progress_ms = Arc::new(AtomicU64::new(0));
        let start_time = Instant::now();
        let speed_window: Arc<Mutex<std::collections::VecDeque<(Instant, u64)>>> =
            Arc::new(Mutex::new(std::collections::VecDeque::from([(
                start_time, 0u64,
            )])));

        let use_browser_segments = Arc::new(AtomicBool::new(false));
        let direct_403_streak = Arc::new(AtomicUsize::new(0));
        let adaptive_cap = Arc::new(AtomicUsize::new(worker_count.max(1)));
        let adaptive_step_down_ms = Arc::new(AtomicU64::new(0));
        let clean_fast_streak = Arc::new(AtomicUsize::new(0));
        let collapse_since: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
        let ep_slot_offset = self.pool.allocate_episode_slot_offset(worker_count);

        // Decouple segment disk writes from network workers via a bounded channel
        // so workers immediately fetch the next fragment instead of blocking on
        // flash/FUSE fs::write + fs::rename, while keeping buffered RAM strictly bounded.
        let (write_tx, mut write_rx) =
            tokio::sync::mpsc::channel::<(usize, PathBuf, Vec<u8>)>(DISK_WRITE_CONCURRENCY * 2);
        let writer_dw_sem = self.disk_write_sem.clone();
        let writer_stop = stop_signal.clone();
        let writer_task: tokio::task::JoinHandle<Result<(), String>> = tokio::spawn(async move {
            let mut active_writes: JoinSet<Result<(), String>> = JoinSet::new();
            while let Some((idx, seg_path_write, payload)) = write_rx.recv().await {
                if writer_stop.load(Ordering::Relaxed) {
                    active_writes.abort_all();
                    return Err("Cancelled by user".to_string());
                }
                while let Some(res) = active_writes.try_join_next() {
                    match res {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => {
                            active_writes.abort_all();
                            return Err(e);
                        }
                        Err(e) => {
                            active_writes.abort_all();
                            return Err(format!("Fragment write task failed: {}", e));
                        }
                    }
                }
                let permit = writer_dw_sem
                    .clone()
                    .acquire_owned()
                    .await
                    .map_err(|_| "Disk write semaphore closed".to_string())?;
                active_writes.spawn_blocking(move || -> Result<(), String> {
                    let _permit = permit;
                    let tmp_seg = seg_path_write.with_extension("ts.tmp");
                    fs::write(&tmp_seg, &payload)
                        .map_err(|e| format!("Writing fragment {} failed: {}", idx, e))?;
                    if fs::rename(&tmp_seg, &seg_path_write).is_err() {
                        if let Err(e) = fs::copy(&tmp_seg, &seg_path_write) {
                            let _ = fs::remove_file(&tmp_seg);
                            return Err(format!("Saving fragment {} failed: {}", idx, e));
                        }
                        let _ = fs::remove_file(&tmp_seg);
                    }
                    Ok(())
                });
            }
            while let Some(res) = active_writes.join_next().await {
                match res {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        active_writes.abort_all();
                        return Err(e);
                    }
                    Err(e) => {
                        active_writes.abort_all();
                        return Err(format!("Fragment write task failed: {}", e));
                    }
                }
            }
            Ok(())
        });

        let mut join_set = JoinSet::new();

        for worker_id in 0..worker_count {
            let missing = missing_arc.clone();
            let cursor = work_cursor.clone();
            let keys = keys_map.clone();
            let pool = self.pool.clone();
            let global_sem = self.global_seg_sem.clone();
            let browser_sem = self.browser_fallback_sem.clone();
            let write_tx_w = write_tx.clone();
            let referer_str = referer.map(|s| s.to_string());
            let browser_for_seg = browser_ctx.clone();
            let use_browser = use_browser_segments.clone();
            let direct_403 = direct_403_streak.clone();
            let adaptive_cap_w = adaptive_cap.clone();
            let adaptive_step_down_ms_w = adaptive_step_down_ms.clone();
            let clean_streak_w = clean_fast_streak.clone();
            let collapse_since_w = collapse_since.clone();
            let completed = completed_segments.clone();
            let total_acc = total_bytes_acc.clone();
            let session_acc = session_bytes_acc.clone();
            let last_prog_ms = last_progress_ms.clone();
            let speed_win = speed_window.clone();
            let stop = stop_signal.clone();
            let pause = pause_signal.clone();
            let p_notify = pause_notify.clone();
            let cb = progress_cb.clone();
            let fname = file_name.clone();

            join_set.spawn(async move {
                loop {
                    while pause.load(Ordering::Relaxed) && !stop.load(Ordering::Relaxed) {
                        tokio::select! {
                            _ = p_notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                        }
                    }

                    if stop.load(Ordering::Relaxed) {
                        return Err("Cancelled by user".to_string());
                    }

                    if cursor.load(Ordering::Relaxed) >= missing.len() {
                        break;
                    }

                    // Park excess workers while adaptive concurrency is stepped down
                    // after HTTP 429 or sustained CDN throttling, exiting immediately
                    // once all segments have been claimed.
                    while worker_id >= adaptive_cap_w.load(Ordering::Relaxed)
                        && !stop.load(Ordering::Relaxed)
                        && cursor.load(Ordering::Relaxed) < missing.len()
                    {
                        if cancellable_sleep(Duration::from_millis(200), &stop, Some(&p_notify))
                            .await
                        {
                            return Err("Cancelled by user".to_string());
                        }
                    }

                    if stop.load(Ordering::Relaxed) {
                        return Err("Cancelled by user".to_string());
                    }

                    let pos = cursor.fetch_add(1, Ordering::Relaxed);
                    let Some((idx, seg, seg_path)) = missing.get(pos) else {
                        break;
                    };
                    let idx = *idx;
                    let seg_url = seg.url.as_str();
                    let seg_key_bytes = seg.key_url.as_ref().and_then(|k| keys.get(k).cloned());
                    let seg_iv = seg.iv;

                    let _global_permit = tokio::select! {
                        p = global_sem.acquire() => p.map_err(|e| e.to_string())?,
                        _ = wait_for_stop(&stop, Some(&p_notify)) => {
                            return Err("Cancelled by user".to_string());
                        }
                    };

                    // Download + decrypt segment with up to 8 retries so transient CDN
                    // truncations, slow-drip throttling, or decryption failures recover cleanly.
                    let mut payload_opt = None;
                    let mut last_err = String::from("No response");
                    for attempt in 1..=8 {
                        while pause.load(Ordering::Relaxed) && !stop.load(Ordering::Relaxed) {
                            tokio::select! {
                                _ = p_notify.notified() => {}
                                _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                            }
                        }
                        if stop.load(Ordering::Relaxed) {
                            return Err("Cancelled by user".to_string());
                        }

                        // Respect coordinated cooldown set by any worker on HTTP 429 or
                        // throughput collapse so workers do not thundering-herd the CDN.
                        if pool.wait_rate_limit(&stop, &p_notify).await {
                            return Err("Cancelled by user".to_string());
                        }

                        let mut retry_delay = Duration::from_millis(
                            (400 * (1u64 << (attempt - 1).min(4))).min(8000)
                                + fastrand::u64(50..250),
                        );

                        // Pin each worker to its own dedicated client pool slot on attempt 1
                        // (eliminating cross-worker HTTP/2 TCP head-of-line collisions), and
                        // shift to a fresh slot on retries to escape throttled sockets immediately.
                        let slot_idx = ep_slot_offset
                            .wrapping_add(worker_id)
                            .wrapping_add(attempt - 1);

                        // Periodically probe direct `reqwest` even if browser fallback was
                        // tripped earlier so transient 403 bursts do not trap the whole
                        // episode on slower subprocess fetches.
                        let probe_direct =
                            idx % BROWSER_FALLBACK_PROBE_INTERVAL == 0 && attempt == 1;
                        if use_browser.load(Ordering::Relaxed) && !probe_direct {
                            if let Some(ref bctx) = browser_for_seg {
                                match fetch_segment_via_browser(
                                    bctx,
                                    &browser_sem,
                                    seg_url,
                                    referer_str.as_deref(),
                                    seg_key_bytes.as_deref().map(Vec::as_slice),
                                    seg_iv.as_ref(),
                                    &stop,
                                    &p_notify,
                                )
                                .await
                                {
                                    Ok(bytes) => {
                                        payload_opt = Some(bytes);
                                        break;
                                    }
                                    Err(e) if e == "Cancelled by user" => return Err(e),
                                    Err(e) => {
                                        last_err = e;
                                        if last_err.contains("429") {
                                            pool.note_rate_limit(Duration::from_secs(2));
                                        }
                                        if (last_err.contains("403")
                                            || last_err.contains("404")
                                            || last_err.contains("410"))
                                            && attempt >= 2
                                        {
                                            break;
                                        }
                                    }
                                }
                                if attempt < 8
                                    && cancellable_sleep(retry_delay, &stop, Some(&p_notify)).await
                                {
                                    return Err("Cancelled by user".to_string());
                                }
                                continue;
                            }
                        }

                        let client = pool.client_for(slot_idx);
                        let req = apply_hls_headers(client.get(seg_url), referer_str.as_deref());

                        let send_res = tokio::select! {
                            r = req.send() => r,
                            _ = wait_for_stop(&stop, Some(&p_notify)) => {
                                return Err("Cancelled by user".to_string());
                            }
                        };

                        match send_res {
                            Ok(res) => {
                                let status = res.status();
                                if status.is_success() {
                                    let read_res = read_segment_body_with_stall_guard(
                                        res,
                                        pool.peak_bps(),
                                        attempt <= 3,
                                        &stop,
                                        &p_notify,
                                    )
                                    .await;
                                    match read_res {
                                        Ok(bytes) => {
                                            if bytes.is_empty() {
                                                last_err = "Empty fragment response".to_string();
                                            } else if let (Some(ref key), Some(ref iv)) =
                                                (&seg_key_bytes, &seg_iv)
                                            {
                                                match decrypt_aes128_cbc_in_place(bytes, key, iv) {
                                                    Ok(dec) => {
                                                        direct_403.store(0, Ordering::Relaxed);
                                                        if use_browser.load(Ordering::Relaxed) {
                                                            use_browser
                                                                .store(false, Ordering::Relaxed);
                                                        }
                                                        if adaptive_cap_w.load(Ordering::Relaxed)
                                                            < worker_count
                                                        {
                                                            let streak = clean_streak_w
                                                                .fetch_add(1, Ordering::Relaxed)
                                                                + 1;
                                                            if streak >= 12 {
                                                                clean_streak_w
                                                                    .store(0, Ordering::Relaxed);
                                                                atomic_step_up_adaptive_cap(
                                                                    &adaptive_cap_w,
                                                                    worker_count,
                                                                );
                                                            }
                                                        }
                                                        payload_opt = Some(dec);
                                                        break;
                                                    }
                                                    Err(e) => {
                                                        last_err = format!(
                                                            "Decrypt failed (corrupt/truncated fragment): {}",
                                                            e
                                                        );
                                                    }
                                                }
                                            } else {
                                                direct_403.store(0, Ordering::Relaxed);
                                                if use_browser.load(Ordering::Relaxed) {
                                                    use_browser.store(false, Ordering::Relaxed);
                                                }
                                                if adaptive_cap_w.load(Ordering::Relaxed)
                                                    < worker_count
                                                {
                                                    let streak = clean_streak_w
                                                        .fetch_add(1, Ordering::Relaxed)
                                                        + 1;
                                                    if streak >= 12 {
                                                        clean_streak_w.store(0, Ordering::Relaxed);
                                                        atomic_step_up_adaptive_cap(
                                                            &adaptive_cap_w,
                                                            worker_count,
                                                        );
                                                    }
                                                }
                                                payload_opt = Some(bytes);
                                                break;
                                            }
                                        }
                                        Err(SegmentReadError::Cancelled) => {
                                            return Err("Cancelled by user".to_string());
                                        }
                                        Err(SegmentReadError::SlowDrip {
                                            bytes,
                                            elapsed_ms,
                                            bps,
                                        }) => {
                                            last_err = format!(
                                                "Slow/stalled socket ({} bytes in {}ms, {:.1} KiB/s)",
                                                bytes,
                                                elapsed_ms,
                                                bps as f64 / 1024.0
                                            );
                                            pool.replace_slot(slot_idx);
                                            if pool.note_slow_or_throttle_event() {
                                                eprintln!(
                                                    "[HLS] Multiple slow sockets detected; rotated HTTP pool & DNS"
                                                );
                                                clean_streak_w.store(0, Ordering::Relaxed);
                                                atomic_step_down_adaptive_cap(
                                                    &adaptive_cap_w,
                                                    &adaptive_step_down_ms_w,
                                                    start_time.elapsed().as_millis() as u64,
                                                    worker_count,
                                                );
                                                pool.note_rate_limit(Duration::from_millis(800));
                                            }
                                            retry_delay =
                                                Duration::from_millis(150 + fastrand::u64(50..200));
                                        }
                                        Err(SegmentReadError::Transport(err_msg)) => {
                                            last_err =
                                                format!("Failed to read fragment body: {}", err_msg);
                                            pool.replace_slot(slot_idx);
                                        }
                                    }
                                } else if status == reqwest::StatusCode::FORBIDDEN {
                                    // Replace the socket first so a single transient 403 does not
                                    // permanently force the whole episode into slower subprocess
                                    // fallback; only switch globally after repeated 403s.
                                    last_err = format!("HTTP {}", status);
                                    let streak = direct_403.fetch_add(1, Ordering::Relaxed) + 1;
                                    pool.replace_slot(slot_idx);
                                    if attempt == 1 && streak < DIRECT_403_FALLBACK_THRESHOLD {
                                        retry_delay =
                                            Duration::from_millis(200 + fastrand::u64(50..150));
                                    } else if let Some(ref bctx) = browser_for_seg {
                                        match fetch_segment_via_browser(
                                            bctx,
                                            &browser_sem,
                                            seg_url,
                                            referer_str.as_deref(),
                                            seg_key_bytes.as_deref().map(Vec::as_slice),
                                            seg_iv.as_ref(),
                                            &stop,
                                            &p_notify,
                                        )
                                        .await
                                        {
                                            Ok(bytes) => {
                                                if streak >= DIRECT_403_FALLBACK_THRESHOLD {
                                                    use_browser.store(true, Ordering::Relaxed);
                                                }
                                                payload_opt = Some(bytes);
                                                break;
                                            }
                                            Err(e) if e == "Cancelled by user" => return Err(e),
                                            Err(e) => {
                                                last_err = e;
                                                if attempt >= 2 {
                                                    break;
                                                }
                                            }
                                        }
                                    } else if attempt >= 2 {
                                        break;
                                    }
                                } else {
                                    last_err = format!("HTTP {}", status);
                                    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
                                        let ra = res
                                            .headers()
                                            .get(reqwest::header::RETRY_AFTER)
                                            .and_then(|v| v.to_str().ok())
                                            .and_then(|s| s.parse::<u64>().ok())
                                            .unwrap_or(2);
                                        let wait = Duration::from_secs(ra.clamp(1, 10));
                                        retry_delay = wait;
                                        pool.note_rate_limit(wait);
                                        pool.replace_slot(slot_idx);
                                        pool.note_slow_or_throttle_event();
                                        clean_streak_w.store(0, Ordering::Relaxed);
                                        atomic_step_down_adaptive_cap(
                                            &adaptive_cap_w,
                                            &adaptive_step_down_ms_w,
                                            start_time.elapsed().as_millis() as u64,
                                            worker_count,
                                        );
                                    } else if status == reqwest::StatusCode::SERVICE_UNAVAILABLE {
                                        let ra = res
                                            .headers()
                                            .get(reqwest::header::RETRY_AFTER)
                                            .and_then(|v| v.to_str().ok())
                                            .and_then(|s| s.parse::<u64>().ok());
                                        retry_delay = ra
                                            .map(|secs| Duration::from_secs(secs.clamp(1, 10)))
                                            .unwrap_or_else(|| {
                                                Duration::from_millis(
                                                    (500 * attempt as u64).min(4000)
                                                        + fastrand::u64(50..200),
                                                )
                                            });
                                        pool.replace_slot(slot_idx);
                                        if pool.note_slow_or_throttle_event() {
                                            clean_streak_w.store(0, Ordering::Relaxed);
                                            atomic_step_down_adaptive_cap(
                                                &adaptive_cap_w,
                                                &adaptive_step_down_ms_w,
                                                start_time.elapsed().as_millis() as u64,
                                                worker_count,
                                            );
                                            pool.note_rate_limit(Duration::from_millis(800));
                                        }
                                    } else if (status == reqwest::StatusCode::NOT_FOUND
                                        || status == reqwest::StatusCode::GONE)
                                        && attempt >= 2
                                    {
                                        break;
                                    }
                                }
                            }
                            Err(e) => {
                                last_err = format!("Connection error: {}", format_reqwest_err(&e));
                                pool.replace_slot(slot_idx);
                                if e.is_timeout() || e.is_connect() {
                                    pool.note_slow_or_throttle_event();
                                }
                            }
                        }

                        if attempt < 8
                            && cancellable_sleep(retry_delay, &stop, Some(&p_notify)).await
                        {
                            return Err("Cancelled by user".to_string());
                        }
                    }

                    let payload = payload_opt.ok_or_else(|| {
                        format!("Fragment {} failed after retries: {}", idx, last_err)
                    })?;

                    // Release network concurrency permit before blocking disk I/O so
                    // slow filesystem/AV flushes never stall active downloads.
                    drop(_global_permit);

                    let byte_len = payload.len() as u64;
                    let seg_path_write = seg_path.clone();
                    tokio::select! {
                        send_res = write_tx_w.send((idx, seg_path_write, payload)) => {
                            if send_res.is_err() {
                                return Err(format!("Fragment {} disk writer stopped unexpectedly", idx));
                            }
                        }
                        _ = wait_for_stop(&stop, Some(&p_notify)) => {
                            return Err("Cancelled by user".to_string());
                        }
                    }

                    pool.record_bytes(byte_len);
                    let total_bytes = total_acc.fetch_add(byte_len, Ordering::Relaxed) + byte_len;
                    let session_bytes =
                        session_acc.fetch_add(byte_len, Ordering::Relaxed) + byte_len;
                    let done = completed.fetch_add(1, Ordering::Relaxed) + 1;

                    // Throttle progress computations and UI callbacks (~180 ms) while
                    // always emitting on final segment completion so high-concurrency
                    // downloads do not flood the mutex/state lock.
                    let elapsed_ms = start_time.elapsed().as_millis() as u64;
                    let mut should_emit = done >= total_segments;
                    if !should_emit {
                        let prev_ms = last_prog_ms.load(Ordering::Relaxed);
                        if elapsed_ms.saturating_sub(prev_ms) >= 180
                            && last_prog_ms
                                .compare_exchange(
                                    prev_ms,
                                    elapsed_ms,
                                    Ordering::Relaxed,
                                    Ordering::Relaxed,
                                )
                                .is_ok()
                        {
                            should_emit = true;
                        }
                    } else {
                        last_prog_ms.store(elapsed_ms, Ordering::Relaxed);
                    }

                    if should_emit {
                        // Update progress metrics using a 4-second rolling window for responsive live speed
                        let now = Instant::now();
                        let speed_bps = {
                            let mut win = speed_win.lock().unwrap_or_else(|e| e.into_inner());
                            win.push_back((now, session_bytes));
                            while win.len() > 2
                                && now.duration_since(win[1].0) >= Duration::from_secs(4)
                            {
                                win.pop_front();
                            }
                            let (anchor_time, anchor_bytes) =
                                win.front().copied().unwrap_or((start_time, 0));
                            let elapsed = now.duration_since(anchor_time).as_secs_f64().max(0.1);
                            let delta = session_bytes.saturating_sub(anchor_bytes);
                            delta as f64 / elapsed
                        };

                        let speed_u64 = speed_bps.max(0.0) as u64;
                        if elapsed_ms >= 3000 && session_bytes >= 2 * 1024 * 1024 {
                            pool.update_peak_bps(speed_u64);
                        }
                        if elapsed_ms >= 8000 && done < total_segments {
                            let peak = pool.peak_bps();
                            let triggered_collapse = {
                                let mut since =
                                    collapse_since_w.lock().unwrap_or_else(|e| e.into_inner());
                                if is_throughput_collapse(speed_u64, peak) {
                                    let first = *since.get_or_insert(now);
                                    if now.duration_since(first) >= Duration::from_secs(6) {
                                        *since = None;
                                        true
                                    } else {
                                        false
                                    }
                                } else {
                                    *since = None;
                                    false
                                }
                            };
                            if triggered_collapse && pool.refresh_all(true, POOL_REFRESH_COOLDOWN) {
                                eprintln!(
                                    "[HLS] Throughput collapse detected ({:.1} KiB/s vs peak {:.2} MiB/s); rotating HTTP pool & DNS",
                                    speed_bps / 1024.0,
                                    peak as f64 / 1_048_576.0
                                );
                                clean_streak_w.store(0, Ordering::Relaxed);
                                atomic_step_down_adaptive_cap(
                                    &adaptive_cap_w,
                                    &adaptive_step_down_ms_w,
                                    elapsed_ms,
                                    worker_count,
                                );
                                pool.note_rate_limit(Duration::from_millis(1200));
                            }
                        }

                        let pct = (done as f64 / total_segments as f64) * 100.0;

                        let avg_seg_bytes = if done > 0 {
                            total_bytes as f64 / done as f64
                        } else {
                            0.0
                        };
                        let rem_segs = total_segments.saturating_sub(done) as f64;
                        let rem_bytes = (avg_seg_bytes * rem_segs).max(0.0);
                        let eta_secs = if speed_bps > 0.0 {
                            rem_bytes / speed_bps
                        } else {
                            0.0
                        };

                        let eta_str = if eta_secs > 0.0 && eta_secs < 86400.0 {
                            let mins = (eta_secs as u64) / 60;
                            let secs = (eta_secs as u64) % 60;
                            format!("{:02}:{:02}", mins, secs)
                        } else {
                            "--:--".to_string()
                        };

                        let speed_str = if speed_bps > 1_048_576.0 {
                            format!("{:.2} MiB/s", speed_bps / 1_048_576.0)
                        } else {
                            format!("{:.1} KiB/s", speed_bps / 1024.0)
                        };

                        let size_str = format!("{:.1} MiB", total_bytes as f64 / 1_048_576.0);

                        cb(ProgressUpdate {
                            percent: pct,
                            size_str,
                            speed_str,
                            speed_bps,
                            eta_str,
                            file_name: fname.clone(),
                        });
                    }
                }

                Ok::<(), String>(())
            });
        }

        // Drop our sender handle so `writer_task` exits once all worker senders drop.
        drop(write_tx);

        // Wait for all remaining fragments; abort all tasks immediately on
        // stop_signal or first permanent failure.
        loop {
            if stop_signal.load(Ordering::Relaxed) {
                join_set.abort_all();
                writer_task.abort();
                while join_set.join_next().await.is_some() {}
                return Err("Cancelled by user".to_string());
            }
            tokio::select! {
                res = join_set.join_next() => {
                    match res {
                        Some(Ok(Ok(()))) => {}
                        Some(Ok(Err(e))) => {
                            join_set.abort_all();
                            writer_task.abort();
                            while join_set.join_next().await.is_some() {}
                            return Err(e);
                        }
                        Some(Err(e)) => {
                            join_set.abort_all();
                            writer_task.abort();
                            while join_set.join_next().await.is_some() {}
                            return Err(format!("Task error: {}", e));
                        }
                        None => break,
                    }
                }
                _ = wait_for_stop(&stop_signal, Some(&pause_notify)) => {
                    join_set.abort_all();
                    writer_task.abort();
                    while join_set.join_next().await.is_some() {}
                    return Err("Cancelled by user".to_string());
                }
            }
        }

        // Ensure every buffered fragment has been written and renamed on disk
        // before signalling completion or starting remuxing.
        match writer_task.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(e),
            Err(e) => return Err(format!("Disk writer task failed: {}", e)),
        }

        self.pool.on_episode_finish();

        while pause_signal.load(Ordering::Relaxed) && !stop_signal.load(Ordering::Relaxed) {
            tokio::select! {
                _ = pause_notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(200)) => {}
            }
        }

        if stop_signal.load(Ordering::Relaxed) {
            return Err("Cancelled by user".to_string());
        }

        let final_size_str = format!(
            "{:.1} MiB",
            total_bytes_acc.load(Ordering::Relaxed) as f64 / 1_048_576.0
        );
        let emit_phase = |phase: &str| {
            progress_cb(ProgressUpdate {
                percent: 100.0,
                size_str: final_size_str.clone(),
                speed_str: phase.to_string(),
                speed_bps: 0.0,
                eta_str: "--:--".to_string(),
                file_name: file_name.clone(),
            });
        };

        // Notify caller that network fragment downloading is complete so the
        // next episode can immediately start downloading while we remux locally.
        if let Some(ref hook) = on_fragments_downloaded {
            hook();
        }

        // Ensure final destination directory exists before muxing so we can
        // write the remuxed MP4 directly onto the destination filesystem (when
        // writable) and finish with an O(1) atomic rename instead of a second
        // cross-filesystem copy.
        let direct_mux_dst: Option<PathBuf> = if let Some(parent) = final_mp4.parent() {
            if fs::create_dir_all(parent).is_ok() {
                let tmp_name = format!(
                    ".paheflow_mux_{}_{}.mp4.tmp",
                    final_mp4
                        .file_stem()
                        .and_then(|n| n.to_str())
                        .unwrap_or("ep"),
                    fastrand::u64(..)
                );
                let candidate = parent.join(tmp_name);
                // Probe writability before committing to direct destination muxing.
                match File::create(&candidate) {
                    Ok(_) => {
                        let _ = fs::remove_file(&candidate);
                        Some(candidate)
                    }
                    Err(_) => None,
                }
            } else {
                None
            }
        } else {
            None
        };

        let mux_output_path = direct_mux_dst.clone().unwrap_or_else(|| target_file.clone());
        // Best-effort cleanup of the destination-side temp file on every exit
        // path (early errors, task panic, failed final replace), not just the
        // explicit cancellation branches below.
        let mut direct_tmp_guard = TempPathGuard::new(direct_mux_dst.clone());

        emit_phase("Remuxing...");

        // Primary fast path: stream ordered .ts fragments directly into the
        // pure-Rust MPEG-TS -> MP4 (+faststart) muxer without writing an
        // intermediate concatenated .ts file.
        let native_mux_res = {
            let temp_dir_blk = temp_dir.clone();
            let dst_blk = mux_output_path.clone();
            let stop_blk = stop_signal.clone();
            tokio::task::spawn_blocking(move || {
                crate::muxer::remux_segments_to_mp4(
                    &temp_dir_blk,
                    total_segments,
                    &dst_blk,
                    &stop_blk,
                )
            })
            .await
            .map_err(|e| format!("Native muxer task failed: {}", e))?
        };

        if stop_signal.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&mux_output_path);
            let _ = fs::remove_file(&temp_ts);
            let _ = fs::remove_file(&target_file);
            return Err("Cancelled by user".to_string());
        }

        let mut ready_source_file = mux_output_path.clone();
        let remux_success = match native_mux_res {
            Ok(()) => true,
            Err(native_err) => {
                let _ = fs::remove_file(&mux_output_path);
                if native_err.contains("Cancelled") {
                    let _ = fs::remove_file(&temp_ts);
                    let _ = fs::remove_file(&target_file);
                    return Err("Cancelled by user".to_string());
                }
                eprintln!(
                    "[HLS] native MP4 muxer fallback ({}), assembling for ffmpeg",
                    native_err
                );

                emit_phase("Assembling...");
                {
                    let temp_ts_blk = temp_ts.clone();
                    let temp_dir_blk = temp_dir.clone();
                    let stop_blk = stop_signal.clone();
                    tokio::task::spawn_blocking(move || {
                        assemble_segments(&temp_dir_blk, &temp_ts_blk, total_segments, &stop_blk)
                    })
                    .await
                    .map_err(|e| format!("Stream assembly task failed: {}", e))??;
                }

                if stop_signal.load(Ordering::Relaxed) {
                    let _ = fs::remove_file(&temp_ts);
                    return Err("Cancelled by user".to_string());
                }

                emit_phase("Remuxing...");
                ready_source_file = target_file.clone();

                // Secondary fallback: remux with ffmpeg if installed, or fall back to stream copy.
                // `.kill_on_drop(true)` ensures cancelling mid-remux terminates ffmpeg immediately.
                let ffmpeg_bin = find_ffmpeg().unwrap_or_else(|| PathBuf::from("ffmpeg"));
                let mut ffmpeg = Command::new(&ffmpeg_bin);
                #[cfg(target_os = "windows")]
                {
                    ffmpeg.creation_flags(0x08000000);
                }
                ffmpeg
                    .kill_on_drop(true)
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .arg("-y")
                    .arg("-i")
                    .arg(&temp_ts)
                    .arg("-c")
                    .arg("copy")
                    .arg("-bsf:a")
                    .arg("aac_adtstoasc")
                    .arg("-movflags")
                    .arg("+faststart")
                    .arg("-f")
                    .arg("mp4")
                    .arg(&target_file);

                match ffmpeg.spawn() {
                    Ok(child) => {
                        let wait_fut = child.wait_with_output();
                        tokio::select! {
                            out = wait_fut => match out {
                                Ok(output) if output.status.success() => true,
                                Ok(output) => {
                                    let err = String::from_utf8_lossy(&output.stderr);
                                    eprintln!(
                                        "[HLS] ffmpeg exited with error: {}, falling back to assembled stream",
                                        err
                                    );
                                    false
                                }
                                Err(e) => {
                                    eprintln!("[HLS] ffmpeg wait error ({}), falling back", e);
                                    false
                                }
                            },
                            _ = wait_for_stop(&stop_signal, Some(&pause_notify)) => {
                                let _ = fs::remove_file(&temp_ts);
                                let _ = fs::remove_file(&target_file);
                                return Err("Cancelled by user".to_string());
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!(
                            "[HLS] ffmpeg not available ({}), falling back to assembled stream",
                            e
                        );
                        false
                    }
                }
            }
        };

        if stop_signal.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&ready_source_file);
            let _ = fs::remove_file(&temp_ts);
            let _ = fs::remove_file(&target_file);
            return Err("Cancelled by user".to_string());
        }

        if remux_success {
            let _ = fs::remove_file(&temp_ts);
        } else {
            // Fallback: use the assembled MPEG transport stream directly
            let src_blk = temp_ts.clone();
            let dst_blk = target_file.clone();
            let stop_blk = stop_signal.clone();
            tokio::task::spawn_blocking(move || {
                safe_replace_file_cancellable(&src_blk, &dst_blk, &stop_blk)
            })
            .await
            .map_err(|e| format!("Stream assembly fallback task failed: {}", e))?
            .map_err(|e| format!("Stream assembly fallback failed: {}", e))?;
            ready_source_file = target_file.clone();
        }

        // Ensure final destination directory exists before swapping
        if let Some(parent) = final_mp4.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create destination folder {:?}: {}", parent, e))?;
        }

        emit_phase("Saving to disk...");

        // Only swap in the finished file after stream assembly succeeds. A failed or
        // interrupted attempt therefore cannot masquerade as a completed
        // episode on the next run. When `ready_source_file` is already a sibling
        // in `final_mp4.parent()`, `fs::rename` completes in O(1) without copying.
        {
            let src_blk = ready_source_file.clone();
            let dst_blk = final_mp4.clone();
            let stop_blk = stop_signal.clone();
            let cb_blk = progress_cb.clone();
            let size_blk = final_size_str.clone();
            let fname_blk = file_name.clone();
            tokio::task::spawn_blocking(move || {
                safe_replace_file_with_progress(
                    &src_blk,
                    &dst_blk,
                    &stop_blk,
                    Some(&|copied, total| {
                        let pct = if total > 0 {
                            ((copied as f64 / total as f64) * 100.0).clamp(0.0, 100.0)
                        } else {
                            100.0
                        };
                        cb_blk(ProgressUpdate {
                            percent: 100.0,
                            size_str: size_blk.clone(),
                            speed_str: format!("Saving... {:.0}%", pct),
                            speed_bps: 0.0,
                            eta_str: "--:--".to_string(),
                            file_name: fname_blk.clone(),
                        });
                    }),
                )
            })
            .await
            .map_err(|e| format!("Replacing output file task failed: {}", e))?
            .map_err(|e| format!("Replacing output file failed: {}", e))?;
        }
        direct_tmp_guard.disarm();

        let _ = fs::remove_dir_all(&temp_dir);
        let _ = fs::remove_file(&temp_ts);
        let _ = fs::remove_file(&target_file);

        emit_phase("Finalizing...");

        // On Android, notify MediaStore to index the finished MP4 video so the
        // system gallery and file managers automatically generate and display
        // the video's thumbnail natively, without creating loose .jpg image files.
        #[cfg(target_os = "android")]
        {
            let mp4_path = final_mp4.to_string_lossy().to_string();
            let _ = tokio::task::spawn_blocking(move || {
                crate::android::android_post_download(&mp4_path);
            })
            .await;
        }

        #[cfg(not(target_os = "android"))]
        {
            // Desktop file managers (Windows Explorer, macOS Finder, Linux Nautilus/Dolphin)
            // render video thumbnails natively from the MP4 container. Clean up any loose
            // thumbnail file if present so the video exists as a single standalone file.
            let thumb = final_mp4.with_extension("jpg");
            if thumb.exists() {
                let _ = fs::remove_file(&thumb);
            }
        }

        Ok(())
    }
}

fn assemble_segments(
    temp_dir: &Path,
    temp_ts: &Path,
    total_segments: usize,
    stop_signal: &AtomicBool,
) -> Result<(), String> {
    if temp_ts.exists() {
        let _ = fs::remove_file(temp_ts);
    }
    let out = File::create(temp_ts).map_err(|e| {
        format!(
            "Failed to create temporary stream file {:?}: {}",
            temp_ts, e
        )
    })?;
    let mut writer = BufWriter::with_capacity(512 * 1024, out);
    let mut buf = vec![0u8; 256 * 1024];

    for idx in 0..total_segments {
        if stop_signal.load(Ordering::Relaxed) {
            drop(writer);
            let _ = fs::remove_file(temp_ts);
            return Err("Cancelled by user".to_string());
        }
        let seg_path = temp_dir.join(format!("{:06}.ts", idx));
        let mut seg_file =
            File::open(&seg_path).map_err(|e| format!("Missing fragment {:06}.ts: {}", idx, e))?;
        loop {
            if stop_signal.load(Ordering::Relaxed) {
                drop(writer);
                let _ = fs::remove_file(temp_ts);
                return Err("Cancelled by user".to_string());
            }
            let n = seg_file
                .read(&mut buf)
                .map_err(|e| format!("Failed reading fragment {:06}.ts: {}", idx, e))?;
            if n == 0 {
                break;
            }
            writer
                .write_all(&buf[..n])
                .map_err(|e| format!("Failed writing assembled stream to {:?}: {}", temp_ts, e))?;
        }
    }

    writer
        .flush()
        .map_err(|e| format!("Failed flushing assembled stream to {:?}: {}", temp_ts, e))?;
    Ok(())
}

fn safe_replace_file_cancellable(
    src: &Path,
    dst: &Path,
    stop_signal: &AtomicBool,
) -> Result<(), std::io::Error> {
    safe_replace_file_with_progress(src, dst, stop_signal, None)
}

fn safe_replace_file_with_progress(
    src: &Path,
    dst: &Path,
    stop_signal: &AtomicBool,
    progress_cb: Option<&dyn Fn(u64, u64)>,
) -> Result<(), std::io::Error> {
    if stop_signal.load(Ordering::Relaxed) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "Cancelled by user",
        ));
    }

    // Fast path: same filesystem atomic rename (overwrites dst atomically on POSIX)
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }

    // Cross-filesystem path: write completely to a temporary sibling in dst's folder
    // BEFORE touching any existing dst, so failures/cancellations never destroy dst.
    let parent = dst.parent().unwrap_or_else(|| Path::new("."));
    let tmp_name = format!(
        ".paheflow_tmp_{}_{}",
        dst.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        fastrand::u64(..)
    );
    let tmp_dst = parent.join(tmp_name);

    let copy_res = (|| -> Result<(), std::io::Error> {
        let mut reader = File::open(src)?;
        let total_len = reader.metadata().map(|m| m.len()).unwrap_or(0);
        let mut writer = File::create(&tmp_dst)?;
        let mut buf = vec![0u8; 1024 * 1024];
        let mut copied: u64 = 0;
        let mut bytes_since_cb: u64 = 0;
        let mut last_cb = Instant::now();
        loop {
            if stop_signal.load(Ordering::Relaxed) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "Cancelled by user",
                ));
            }
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            writer.write_all(&buf[..n])?;
            copied += n as u64;
            bytes_since_cb += n as u64;
            if let Some(cb) = progress_cb {
                if bytes_since_cb >= 8 * 1024 * 1024
                    || last_cb.elapsed() >= Duration::from_millis(250)
                {
                    cb(copied, total_len);
                    bytes_since_cb = 0;
                    last_cb = Instant::now();
                }
            }
        }
        writer.flush()?;
        if let Some(cb) = progress_cb {
            cb(copied, total_len);
        }
        Ok(())
    })();

    if let Err(e) = copy_res {
        let _ = fs::remove_file(&tmp_dst);
        return Err(e);
    }

    let mut last_rename_err = None;
    for attempt in 0..5 {
        if stop_signal.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&tmp_dst);
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "Cancelled by user",
            ));
        }
        match fs::rename(&tmp_dst, dst) {
            Ok(()) => {
                last_rename_err = None;
                break;
            }
            Err(e) => {
                if dst.exists() {
                    let _ = fs::remove_file(dst);
                    if fs::rename(&tmp_dst, dst).is_ok() {
                        last_rename_err = None;
                        break;
                    }
                }
                last_rename_err = Some(e);
                if attempt < 4 && !stop_signal.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }

    if let Some(e) = last_rename_err {
        let _ = fs::remove_file(&tmp_dst);
        return Err(e);
    }

    let _ = fs::remove_file(src);
    Ok(())
}

/// Decrypts an AES-128-CBC PKCS7-padded segment buffer **in place**, eliminating
/// both the input and output copies (reducing peak per-segment RAM from 3x to 1x).
#[allow(clippy::manual_is_multiple_of)] // Keep compatibility with older Rust toolchains.
pub fn decrypt_aes128_cbc_in_place(
    mut buf: Vec<u8>,
    key: &[u8],
    iv: &[u8; 16],
) -> Result<Vec<u8>, String> {
    use aes::Aes128;
    use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};

    if key.len() != 16 {
        return Err("AES-128 key must be exactly 16 bytes".to_string());
    }
    if buf.is_empty() || buf.len() % 16 != 0 {
        return Err(format!(
            "Encrypted data length ({}) is not a multiple of 16",
            buf.len()
        ));
    }

    let dec = cbc::Decryptor::<Aes128>::new_from_slices(key, iv)
        .map_err(|e| format!("Cipher init error: {}", e))?;
    let pt_len = dec
        .decrypt_padded_mut::<Pkcs7>(&mut buf)
        .map_err(|e| format!("AES decryption/unpadding error: {}", e))?
        .len();
    buf.truncate(pt_len);
    Ok(buf)
}

/// Decrypts an AES-128-CBC PKCS7-padded segment buffer.
pub fn decrypt_aes128_cbc(data: &[u8], key: &[u8], iv: &[u8; 16]) -> Result<Vec<u8>, String> {
    decrypt_aes128_cbc_in_place(data.to_vec(), key, iv)
}

/// Parses key/value attributes from an HLS tag (e.g. #EXT-X-KEY).
pub fn parse_hls_attributes(input: &str) -> Vec<(String, String)> {
    let mut result = Vec::new();
    let mut chars = input.chars().peekable();
    while chars.peek().is_some() {
        while let Some(&c) = chars.peek() {
            if c == ',' || c.is_whitespace() {
                chars.next();
            } else {
                break;
            }
        }
        if chars.peek().is_none() {
            break;
        }
        let mut key = String::new();
        while let Some(&c) = chars.peek() {
            if c == '=' || c == ',' {
                break;
            }
            key.push(c);
            chars.next();
        }
        let key = key.trim().to_uppercase();
        if chars.peek() == Some(&'=') {
            chars.next(); // consume '='
            let mut val = String::new();
            if chars.peek() == Some(&'"') {
                chars.next(); // consume opening quote
                for c in chars.by_ref() {
                    if c == '"' {
                        break;
                    }
                    val.push(c);
                }
            } else {
                while let Some(&c) = chars.peek() {
                    if c == ',' {
                        break;
                    }
                    val.push(c);
                    chars.next();
                }
            }
            result.push((key, val.trim().to_string()));
        }
    }
    result
}

/// Parses a 128-bit hex string (with optional 0x prefix) into a 16-byte array.
pub fn parse_hex_iv(hex_str: &str) -> Option<[u8; 16]> {
    let hex_str = hex_str
        .strip_prefix("0x")
        .or_else(|| hex_str.strip_prefix("0X"))
        .unwrap_or(hex_str);
    if hex_str.is_empty() || hex_str.len() > 32 {
        return None;
    }
    let padded = format!("{:0>32}", hex_str);
    let mut iv = [0u8; 16];
    for i in 0..16 {
        iv[i] = u8::from_str_radix(&padded[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(iv)
}

/// Parses an HLS media playlist body into individual [`SegmentInfo`] items.
pub fn parse_media_playlist(body: &str, base_url: &url::Url) -> Result<Vec<SegmentInfo>, String> {
    let mut segments = Vec::new();
    let mut current_seq: u64 = 0;
    let mut active_key: Option<ActiveKey> = None;

    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(seq) = rest.trim().parse::<u64>() {
                current_seq = seq;
            }
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("#EXT-X-KEY:") {
            let attrs = parse_hls_attributes(rest);
            let mut method = String::new();
            let mut uri = None;
            let mut explicit_iv = None;

            for (k, v) in attrs {
                match k.as_str() {
                    "METHOD" => method = v.to_uppercase(),
                    "URI" => uri = Some(v),
                    "IV" => explicit_iv = parse_hex_iv(&v),
                    _ => {}
                }
            }

            if method == "NONE" || method.is_empty() {
                active_key = None;
            } else if method == "AES-128" {
                if let Some(u) = uri {
                    let resolved = match base_url.join(&u) {
                        Ok(r) => r.to_string(),
                        Err(_) => u,
                    };
                    active_key = Some(ActiveKey {
                        uri: resolved,
                        explicit_iv,
                    });
                }
            }
            continue;
        }

        if trimmed.starts_with('#') {
            continue;
        }

        // It's a segment URI
        let seg_url = match base_url.join(trimmed) {
            Ok(u) => u.to_string(),
            Err(_) => trimmed.to_string(),
        };

        let (key_url, iv) = match &active_key {
            Some(ak) => {
                let iv = ak
                    .explicit_iv
                    .unwrap_or_else(|| (current_seq as u128).to_be_bytes());
                (Some(ak.uri.clone()), Some(iv))
            }
            None => (None, None),
        };

        segments.push(SegmentInfo {
            url: seg_url,
            seq_num: current_seq,
            key_url,
            iv,
        });

        current_seq += 1;
    }

    if segments.is_empty() {
        return Err("No media segments found in playlist".to_string());
    }

    Ok(segments)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::Aes128;
    use cbc::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};

    type Aes128CbcEnc = cbc::Encryptor<Aes128>;

    // Serialize download tests because one test overrides the process-wide cache dir.
    static TEST_CACHE_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[test]
    fn test_parse_attributes() {
        let attrs =
            parse_hls_attributes(r#"METHOD=AES-128,URI="https://example.com/key.bin",IV=0x1234"#);
        assert_eq!(attrs.len(), 3);
        assert_eq!(attrs[0], ("METHOD".to_string(), "AES-128".to_string()));
        assert_eq!(
            attrs[1],
            ("URI".to_string(), "https://example.com/key.bin".to_string())
        );
        assert_eq!(attrs[2], ("IV".to_string(), "0x1234".to_string()));
    }

    #[test]
    fn test_parse_hex_iv() {
        let iv = parse_hex_iv("0x1").unwrap();
        assert_eq!(iv, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);

        let iv2 = parse_hex_iv("0x000102030405060708090a0b0c0d0e0f").unwrap();
        assert_eq!(iv2, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    }

    #[test]
    fn test_parse_media_playlist_aes_128() {
        let playlist = r#"
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:5
#EXT-X-KEY:METHOD=AES-128,URI="mon.key"
#EXTINF:4.0,
seg1.ts
#EXTINF:4.0,
seg2.ts
"#;
        let base = url::Url::parse("https://cdn.example.com/streams/uwu.m3u8").unwrap();
        let segments = parse_media_playlist(playlist, &base).unwrap();
        assert_eq!(segments.len(), 2);

        assert_eq!(segments[0].url, "https://cdn.example.com/streams/seg1.ts");
        assert_eq!(segments[0].seq_num, 5);
        assert_eq!(
            segments[0].key_url.as_deref(),
            Some("https://cdn.example.com/streams/mon.key")
        );
        assert_eq!(segments[0].iv, Some((5u128).to_be_bytes()));

        assert_eq!(segments[1].url, "https://cdn.example.com/streams/seg2.ts");
        assert_eq!(segments[1].seq_num, 6);
        assert_eq!(
            segments[1].key_url.as_deref(),
            Some("https://cdn.example.com/streams/mon.key")
        );
        assert_eq!(segments[1].iv, Some((6u128).to_be_bytes()));
    }

    #[test]
    fn test_cbc_roundtrip() {
        let key = [0x42u8; 16];
        let iv = [0x11u8; 16];
        let plaintext = b"Hello, MPEG-TS encrypted segment data test!";

        // Encrypt using Aes128CbcEnc
        let enc = Aes128CbcEnc::new((&key).into(), (&iv).into());
        let mut buf = [0u8; 64];
        buf[..plaintext.len()].copy_from_slice(plaintext);
        let ct = enc
            .encrypt_padded_mut::<Pkcs7>(&mut buf, plaintext.len())
            .unwrap();

        // Decrypt using our function
        let decrypted = decrypt_aes128_cbc(ct, &key, &iv).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[tokio::test]
    async fn test_download_encrypted_stream_local_server() {
        let _cache_env_guard = TEST_CACHE_ENV_LOCK.lock().await;
        use axum::{routing::get, Router};
        use cbc::cipher::{BlockEncryptMut, KeyIvInit};

        let key = [0x77u8; 16];
        let iv1 = (1u128).to_be_bytes();
        let iv2 = (2u128).to_be_bytes();

        let pt1 = [0x47u8; 188]; // MPEG-TS packet
        let pt2 = [0x47u8; 188];

        let mut buf1 = [0u8; 256];
        buf1[..pt1.len()].copy_from_slice(&pt1);
        let enc1 = Aes128CbcEnc::new((&key).into(), (&iv1).into());
        let ct1 = enc1
            .encrypt_padded_mut::<Pkcs7>(&mut buf1, pt1.len())
            .unwrap()
            .to_vec();

        let mut buf2 = [0u8; 256];
        buf2[..pt2.len()].copy_from_slice(&pt2);
        let enc2 = Aes128CbcEnc::new((&key).into(), (&iv2).into());
        let ct2 = enc2
            .encrypt_padded_mut::<Pkcs7>(&mut buf2, pt2.len())
            .unwrap()
            .to_vec();

        let key_bytes = key.to_vec();
        let app = Router::new()
            .route(
                "/playlist.m3u8",
                get(|| async {
                    r#"#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:1
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:2.0,
seg1.ts
#EXTINF:2.0,
seg2.ts
#EXT-X-ENDLIST
"#
                }),
            )
            .route("/key.bin", get(move || async move { key_bytes }))
            .route("/seg1.ts", get(move || async move { ct1 }))
            .route("/seg2.ts", get(move || async move { ct2 }));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let downloader = HlsDownloader::new(None);
        let stop_signal = Arc::new(AtomicBool::new(false));
        let pause_signal = Arc::new(AtomicBool::new(false));
        let pause_notify = Arc::new(tokio::sync::Notify::new());

        let dest = std::env::temp_dir().join(format!("paheflow_test_{}.mp4", fastrand::u64(..)));

        let m3u8_url = format!("http://127.0.0.1:{}/playlist.m3u8", port);
        let res = downloader
            .download_stream(DownloadConfig {
                m3u8_url,
                referer: None,
                dest_path: dest.clone(),
                cache_key: None,
                replace_existing: true,
                concurrency: 4,
                stop_signal,
                pause_signal,
                pause_notify,
                progress_cb: |_| {},
            })
            .await;

        assert!(res.is_ok(), "Download failed: {:?}", res);
        assert!(dest.exists(), "Output file was not created");
        assert!(dest.metadata().unwrap().len() > 0, "Output file is empty");
        let _ = fs::remove_file(&dest);
    }

    #[tokio::test]
    async fn test_pause_resume_preserves_fragments_even_with_replace_existing() {
        let _cache_env_guard = TEST_CACHE_ENV_LOCK.lock().await;
        use axum::{routing::get, Router};
        use cbc::cipher::{BlockEncryptMut, KeyIvInit};

        let key = [0x55u8; 16];
        let iv1 = (1u128).to_be_bytes();
        let iv2 = (2u128).to_be_bytes();
        let pt = [0x47u8; 188];

        let mut buf1 = [0u8; 256];
        buf1[..pt.len()].copy_from_slice(&pt);
        let ct1 = Aes128CbcEnc::new((&key).into(), (&iv1).into())
            .encrypt_padded_mut::<Pkcs7>(&mut buf1, pt.len())
            .unwrap()
            .to_vec();

        let mut buf2 = [0u8; 256];
        buf2[..pt.len()].copy_from_slice(&pt);
        let ct2 = Aes128CbcEnc::new((&key).into(), (&iv2).into())
            .encrypt_padded_mut::<Pkcs7>(&mut buf2, pt.len())
            .unwrap()
            .to_vec();

        let seg1_hits = Arc::new(AtomicUsize::new(0));
        let seg2_hits = Arc::new(AtomicUsize::new(0));
        let stop_signal = Arc::new(AtomicBool::new(false));
        let pause_notify = Arc::new(tokio::sync::Notify::new());

        let seg1_hits_srv = seg1_hits.clone();
        let seg2_hits_srv = seg2_hits.clone();
        let stop_on_seg2 = stop_signal.clone();
        let notify_on_seg2 = pause_notify.clone();
        let key_bytes = key.to_vec();

        let app = Router::new()
            .route(
                "/stream/test-pause/uwu.m3u8",
                get(|| async {
                    "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:2.0,\nseg1.ts\n#EXTINF:2.0,\nseg2.ts\n#EXT-X-ENDLIST\n"
                }),
            )
            .route("/stream/test-pause/key.bin", get(move || async move { key_bytes }))
            .route(
                "/stream/test-pause/seg1.ts",
                get(move || async move {
                    seg1_hits_srv.fetch_add(1, Ordering::Relaxed);
                    ct1
                }),
            )
            .route(
                "/stream/test-pause/seg2.ts",
                get(move || async move {
                    let hit = seg2_hits_srv.fetch_add(1, Ordering::Relaxed) + 1;
                    if hit == 1 {
                        // Simulate user pressing pause while seg2 is downloading
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        stop_on_seg2.store(true, Ordering::Relaxed);
                        notify_on_seg2.notify_waiters();
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                    ct2
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let downloader = HlsDownloader::new(None);
        let pause_signal = Arc::new(AtomicBool::new(false));
        let test_cache_dir =
            std::env::temp_dir().join(format!("paheflow_frag_cache_{}", fastrand::u64(..)));
        std::env::set_var("ANIMEPAHE_GUI_CACHE_DIR", &test_cache_dir);
        let dest = std::env::temp_dir().join(format!("paheflow_resume_{}.mp4", fastrand::u64(..)));
        let cache_key = format!("test-pause-cache-{}", fastrand::u64(..));
        let m3u8_url = format!("http://127.0.0.1:{}/stream/test-pause/uwu.m3u8", port);

        // First attempt with concurrency=1 downloads seg1, then pauses mid-seg2
        let res1 = downloader
            .download_stream(DownloadConfig {
                m3u8_url: m3u8_url.clone(),
                referer: None,
                dest_path: dest.clone(),
                cache_key: Some(cache_key.clone()),
                replace_existing: true,
                concurrency: 1,
                stop_signal: stop_signal.clone(),
                pause_signal: pause_signal.clone(),
                pause_notify: pause_notify.clone(),
                progress_cb: |_| {},
            })
            .await;
        assert!(res1.is_err());
        assert_eq!(seg1_hits.load(Ordering::Relaxed), 1);

        // Resume with replace_existing STILL true: seg1 MUST NOT be re-downloaded
        stop_signal.store(false, Ordering::Relaxed);
        let res2 = downloader
            .download_stream(DownloadConfig {
                m3u8_url,
                referer: None,
                dest_path: dest.clone(),
                cache_key: Some(cache_key),
                replace_existing: true,
                concurrency: 1,
                stop_signal,
                pause_signal,
                pause_notify,
                progress_cb: |_| {},
            })
            .await;
        assert!(res2.is_ok(), "Resume failed: {:?}", res2);
        assert_eq!(
            seg1_hits.load(Ordering::Relaxed),
            1,
            "Cached seg1.ts must be reused on resume even with replace_existing=true"
        );
        assert!(dest.exists());
        let _ = fs::remove_file(&dest);
        std::env::remove_var("ANIMEPAHE_GUI_CACHE_DIR");
        let _ = fs::remove_dir_all(&test_cache_dir);
    }

    #[tokio::test]
    async fn test_stop_signal_aborts_slow_playlist_fetch_immediately() {
        let _cache_env_guard = TEST_CACHE_ENV_LOCK.lock().await;
        use axum::{routing::get, Router};

        let app = Router::new().route(
            "/slow.m3u8",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                "#EXTM3U\n"
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let downloader = HlsDownloader::new(None);
        let stop_signal = Arc::new(AtomicBool::new(false));
        let pause_signal = Arc::new(AtomicBool::new(false));
        let pause_notify = Arc::new(tokio::sync::Notify::new());
        let dest = std::env::temp_dir().join(format!("paheflow_abort_{}.mp4", fastrand::u64(..)));

        let stop_trig = stop_signal.clone();
        let notify_trig = pause_notify.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            stop_trig.store(true, Ordering::Relaxed);
            notify_trig.notify_waiters();
        });

        let started = Instant::now();
        let res = downloader
            .download_stream(DownloadConfig {
                m3u8_url: format!("http://127.0.0.1:{}/slow.m3u8", port),
                referer: None,
                dest_path: dest,
                cache_key: None,
                replace_existing: false,
                concurrency: 2,
                stop_signal,
                pause_signal,
                pause_notify,
                progress_cb: |_| {},
            })
            .await;

        assert!(res.is_err());
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "Slow playlist fetch took {:?} instead of cancelling immediately",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn test_corrupt_encrypted_segment_retries_and_succeeds() {
        let _cache_env_guard = TEST_CACHE_ENV_LOCK.lock().await;
        use axum::{routing::get, Router};
        use cbc::cipher::{BlockEncryptMut, KeyIvInit};

        let key = [0x33u8; 16];
        let iv1 = (1u128).to_be_bytes();
        let pt = [0x47u8; 188];
        let mut buf = [0u8; 256];
        buf[..pt.len()].copy_from_slice(&pt);
        let ct1 = Aes128CbcEnc::new((&key).into(), (&iv1).into())
            .encrypt_padded_mut::<Pkcs7>(&mut buf, pt.len())
            .unwrap()
            .to_vec();

        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        let key_bytes = key.to_vec();

        let app = Router::new()
            .route(
                "/playlist.m3u8",
                get(|| async {
                    "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:2.0,\nseg1.ts\n#EXT-X-ENDLIST\n"
                }),
            )
            .route("/key.bin", get(move || async move { key_bytes }))
            .route(
                "/seg1.ts",
                get(move || async move {
                    let n = hits_srv.fetch_add(1, Ordering::Relaxed);
                    if n == 0 {
                        // Return invalid non-multiple-of-16 truncated garbage on first try
                        vec![0x01, 0x02, 0x03]
                    } else {
                        ct1
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let downloader = HlsDownloader::new(None);
        let dest = std::env::temp_dir().join(format!("paheflow_corrupt_{}.mp4", fastrand::u64(..)));
        let res = downloader
            .download_stream(DownloadConfig {
                m3u8_url: format!("http://127.0.0.1:{}/playlist.m3u8", port),
                referer: None,
                dest_path: dest.clone(),
                cache_key: None,
                replace_existing: true,
                concurrency: 2,
                stop_signal: Arc::new(AtomicBool::new(false)),
                pause_signal: Arc::new(AtomicBool::new(false)),
                pause_notify: Arc::new(tokio::sync::Notify::new()),
                progress_cb: |_| {},
            })
            .await;

        assert!(res.is_ok(), "Retry after corrupt segment failed: {:?}", res);
        assert!(hits.load(Ordering::Relaxed) >= 2);
        let _ = fs::remove_file(&dest);
    }

    #[tokio::test]
    #[ignore]
    async fn test_download_live_stream() {
        let _cache_env_guard = TEST_CACHE_ENV_LOCK.lock().await;
        let downloader = HlsDownloader::new(None);
        let stop_signal = Arc::new(AtomicBool::new(false));
        let pause_signal = Arc::new(AtomicBool::new(false));
        let pause_notify = Arc::new(tokio::sync::Notify::new());
        let dest = PathBuf::from("/mnt/sdc/entertainment/Anime/5 Centimeters per Second/1.mp4");
        let res = downloader.download_stream(DownloadConfig {
            m3u8_url: "https://vault-12.owocdn.top/stream/12/12/b042d337707e776f90c2e43819650ec82dcf2ad87a18962bbd83ca03510ebbc8/uwu.m3u8".to_string(),
            referer: Some("https://kwik.cx/".to_string()),
            dest_path: dest.clone(),
            cache_key: None,
            replace_existing: true,
            concurrency: 16,
            stop_signal,
            pause_signal,
            pause_notify,
            progress_cb: |p| {
                println!("Progress: {:.1}% | {} | {} | ETA: {}", p.percent, p.size_str, p.speed_str, p.eta_str);
            },
        }).await;
        println!("Result: {:?}", res);
        assert!(res.is_ok());
        assert!(dest.exists());
    }

    #[test]
    fn test_safe_replace_preserves_existing_dst_on_error_or_cancel() {
        let dir = std::env::temp_dir().join(format!("paheflow_safe_replace_{}", fastrand::u64(..)));
        fs::create_dir_all(&dir).unwrap();
        let dst = dir.join("existing.mp4");
        fs::write(&dst, b"precious-completed-episode").unwrap();

        let missing_src = dir.join("does_not_exist.mp4");
        let stop = AtomicBool::new(false);
        assert!(safe_replace_file_cancellable(&missing_src, &dst, &stop).is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"precious-completed-episode");

        let real_src = dir.join("new.mp4");
        fs::write(&real_src, b"replacement").unwrap();
        stop.store(true, Ordering::Relaxed);
        assert!(safe_replace_file_cancellable(&real_src, &dst, &stop).is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"precious-completed-episode");

        stop.store(false, Ordering::Relaxed);
        safe_replace_file_cancellable(&real_src, &dst, &stop).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"replacement");
        assert!(!real_src.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_download_sends_origin_and_referer_headers() {
        let _cache_env_guard = TEST_CACHE_ENV_LOCK.lock().await;
        use axum::http::{HeaderMap, StatusCode};
        use axum::{routing::get, Router};

        let check_headers = |headers: &HeaderMap| -> bool {
            let ref_ok = headers
                .get("referer")
                .and_then(|v| v.to_str().ok())
                .map(|v| v == "https://kwik.si/")
                .unwrap_or(false);
            let origin_ok = headers
                .get("origin")
                .and_then(|v| v.to_str().ok())
                .map(|v| v == "https://kwik.si")
                .unwrap_or(false);
            ref_ok && origin_ok
        };

        let app = Router::new()
            .route(
                "/uwu.m3u8",
                get(move |headers: HeaderMap| async move {
                    if !check_headers(&headers) {
                        return (StatusCode::FORBIDDEN, "forbidden");
                    }
                    (
                        StatusCode::OK,
                        "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST\n",
                    )
                }),
            )
            .route(
                "/seg0.ts",
                get(move |headers: HeaderMap| async move {
                    if !check_headers(&headers) {
                        return (StatusCode::FORBIDDEN, Vec::new());
                    }
                    (StatusCode::OK, vec![0x47u8; 188])
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let downloader = HlsDownloader::new(None);
        let dest = std::env::temp_dir().join(format!("paheflow_hdrs_{}.mp4", fastrand::u64(..)));
        let res = downloader
            .download_stream(DownloadConfig {
                m3u8_url: format!("http://127.0.0.1:{}/uwu.m3u8", port),
                referer: Some("https://kwik.si/".to_string()),
                dest_path: dest.clone(),
                cache_key: None,
                replace_existing: true,
                concurrency: 2,
                stop_signal: Arc::new(AtomicBool::new(false)),
                pause_signal: Arc::new(AtomicBool::new(false)),
                pause_notify: Arc::new(tokio::sync::Notify::new()),
                progress_cb: |_| {},
            })
            .await;

        assert!(
            res.is_ok(),
            "Download with Origin/Referer failed: {:?}",
            res
        );
        let _ = fs::remove_file(&dest);
    }

    #[test]
    fn test_safe_replace_file_cancellable_overwrites_and_cancels() {
        let temp_root =
            std::env::temp_dir().join(format!("paheflow_replace_{}", fastrand::u64(..)));
        fs::create_dir_all(&temp_root).unwrap();

        let src = temp_root.join("src.mp4");
        let dst = temp_root.join("dst.mp4");
        fs::write(&src, b"new video bytes").unwrap();
        fs::write(&dst, b"old video bytes").unwrap();

        let stop_false = AtomicBool::new(false);
        safe_replace_file_cancellable(&src, &dst, &stop_false).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"new video bytes");
        assert!(!src.exists());

        // Pre-cancelled signal must leave existing dst untouched and not create temp leftovers
        fs::write(&src, b"cancelled bytes").unwrap();
        let stop_true = AtomicBool::new(true);
        let err = safe_replace_file_cancellable(&src, &dst, &stop_true).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
        assert_eq!(fs::read(&dst).unwrap(), b"new video bytes");
        let leftover_tmp = fs::read_dir(&temp_root).unwrap().flatten().any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".paheflow_tmp_")
        });
        assert!(!leftover_tmp);

        let _ = fs::remove_dir_all(&temp_root);
    }

    #[test]
    fn test_cleanup_fragment_cache_and_orphan_temps() {
        let dir =
            std::env::temp_dir().join(format!("paheflow_frag_cleanup_{}", fastrand::u64(..)));
        let frag_root = dir.join("fragments");
        fs::create_dir_all(&frag_root).unwrap();

        let key = "slug-abc:1:false";
        let stem = stream_cache_stem(Some(key), None);
        let seg_dir = frag_root.join(&stem);
        fs::create_dir_all(&seg_dir).unwrap();
        fs::write(seg_dir.join("000000.ts"), b"seg").unwrap();
        fs::write(frag_root.join(format!("{}.ts", stem)), b"ts").unwrap();
        fs::write(frag_root.join(format!("{}.part.mp4", stem)), b"mp4").unwrap();
        fs::write(frag_root.join(format!("{}.part.mdat.tmp", stem)), b"mdat").unwrap();

        // Orphan temp files should be cleaned while keeping active directory
        let active: HashSet<String> = [stem.clone()].into_iter().collect();
        cleanup_orphan_temp_files_in(&frag_root, &active);
        assert!(seg_dir.exists());
        assert!(!frag_root.join(format!("{}.ts", stem)).exists());
        assert!(!frag_root.join(format!("{}.part.mp4", stem)).exists());
        assert!(!frag_root.join(format!("{}.part.mdat.tmp", stem)).exists());

        // Explicit key cleanup removes the cached fragment directory too
        cleanup_fragment_cache_for_key_in(&frag_root, key);
        assert!(!seg_dir.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_slow_drip_and_throughput_collapse_thresholds() {
        // Never abort before 6s ramp-up window
        assert!(detect_slow_drip_bps(1024, Duration::from_secs(5), 10 * 1024 * 1024).is_none());

        // On a genuinely slow line (peak 250 KiB/s), a 40 KiB/s segment must NOT falsely abort
        assert!(detect_slow_drip_bps(400 * 1024, Duration::from_secs(10), 250 * 1024).is_none());
        // Near-dead socket (< 8 KiB/s for 10s) aborts regardless of line speed
        assert!(detect_slow_drip_bps(32 * 1024, Duration::from_secs(10), 250 * 1024).is_some());

        // On a fast 10 MiB/s line, a throttled 50 KiB/s socket aborts after 8s
        assert!(detect_slow_drip_bps(400 * 1024, Duration::from_secs(8), 10 * 1024 * 1024).is_some());
        // Healthy 2 MiB/s socket on a 10 MiB/s line does NOT abort
        assert!(
            detect_slow_drip_bps(16 * 1024 * 1024, Duration::from_secs(8), 10 * 1024 * 1024)
                .is_none()
        );

        // Throughput collapse: 10 MiB/s -> 200 KiB/s triggers; slow 400 KiB/s -> 200 KiB/s does not
        assert!(is_throughput_collapse(200 * 1024, 10 * 1024 * 1024));
        assert!(!is_throughput_collapse(3 * 1024 * 1024, 10 * 1024 * 1024));
        assert!(!is_throughput_collapse(200 * 1024, 400 * 1024));
    }

    #[test]
    fn test_adaptive_cap_bounds_never_zero() {
        assert_eq!(step_down_adaptive_cap(1, 1), 1);
        assert_eq!(step_down_adaptive_cap(2, 2), 2);
        assert_eq!(step_down_adaptive_cap(16, 16), 12);
        assert_eq!(step_down_adaptive_cap(5, 16), 4);
        assert_eq!(step_down_adaptive_cap(4, 16), 4);

        assert_eq!(step_up_adaptive_cap(4, 16), 5);
        assert_eq!(step_up_adaptive_cap(16, 16), 16);
        assert_eq!(step_up_adaptive_cap(1, 1), 1);

        // Atomic step-down debounces bursts within 1500ms and steps down cleanly once window elapses
        let cap = AtomicUsize::new(24);
        let last_ms = AtomicU64::new(0);
        assert!(atomic_step_down_adaptive_cap(&cap, &last_ms, 100, 24));
        assert_eq!(cap.load(Ordering::Relaxed), 18);
        assert!(!atomic_step_down_adaptive_cap(&cap, &last_ms, 500, 24));
        assert_eq!(cap.load(Ordering::Relaxed), 18);
        assert!(atomic_step_down_adaptive_cap(&cap, &last_ms, 1700, 24));
        assert_eq!(cap.load(Ordering::Relaxed), 13);
        atomic_step_up_adaptive_cap(&cap, 24);
        assert_eq!(cap.load(Ordering::Relaxed), 14);
    }

    #[test]
    fn test_pool_proactive_and_burst_rotation() {
        let dl = HlsDownloader::new(None);
        assert_eq!(dl.pool_generation(), 0);

        // Under threshold: no proactive rotation yet
        for _ in 0..POOL_REFRESH_EPISODES.saturating_sub(1) {
            dl.pool.on_episode_finish();
        }
        assert!(!dl.pool.on_episode_start());
        assert_eq!(dl.pool_generation(), 0);

        // Reaching POOL_REFRESH_EPISODES rotates pool and resets counters
        dl.pool.on_episode_finish();
        assert!(dl.pool.on_episode_start());
        assert_eq!(dl.pool_generation(), 1);
        assert_eq!(dl.pool.episodes_since_refresh.load(Ordering::Relaxed), 0);

        // Explicit forced refresh always increments generation
        dl.refresh_pool(true);
        assert_eq!(dl.pool_generation(), 2);

        // Byte-volume threshold also triggers proactive rotation once cooldown elapses
        *dl.pool.last_full_refresh.lock().unwrap() = None;
        dl.pool.record_bytes(POOL_REFRESH_BYTES);
        assert!(dl.pool.on_episode_start());
        assert_eq!(dl.pool_generation(), 3);
        assert_eq!(dl.pool.bytes_since_refresh.load(Ordering::Relaxed), 0);

        // Three slow/throttle events within 20s trigger a full pool rotation
        *dl.pool.last_full_refresh.lock().unwrap() = None;
        assert!(!dl.pool.note_slow_or_throttle_event());
        assert!(!dl.pool.note_slow_or_throttle_event());
        assert!(dl.pool.note_slow_or_throttle_event());
        assert_eq!(dl.pool_generation(), 4);
    }
}
