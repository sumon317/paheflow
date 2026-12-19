use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, Mutex};

use crate::api::{self, ep_matches, PlaySource};
use crate::client::HttpClient;
use crate::config::{
    clamp_concurrent_episodes, clamp_fragments, read_config, resolve_download_dir, AppConfig,
};
use crate::hls::{BrowserFetchContext, DownloadConfig, HlsDownloader, ProgressUpdate};
use crate::kwik;

pub const MAX_LOGS: usize = 2000;
const MAX_EPISODE_RANGE: u32 = 5000;

/// Fetches an HLS manifest through the browser-like HTTP client.
///
/// The CDN in front of Kwik streams rejects plain `reqwest` requests with
/// HTTP 403 based on their TLS fingerprint. `HttpClient` uses
/// curl-impersonate on desktop and the Chromium WebView bridge on Android —
/// the same path that successfully loads the Kwik embed page — so the
/// manifest must be fetched through it too.
async fn fetch_manifest_via_client(
    client: &HttpClient,
    m3u8_url: &str,
    referer: &str,
    cfg: &AppConfig,
) -> Result<(String, String), String> {
    let mut body = client.fetch(m3u8_url, Some(referer), cfg).await?;
    if !body.contains("#EXTM3U") {
        return Err("Manifest response was not an HLS playlist".to_string());
    }
    let mut url = m3u8_url.to_string();

    // Resolve master playlists through the same client so the selected
    // variant cannot fail the same 403 check.
    if body.contains("#EXT-X-STREAM-INF") {
        let base = url::Url::parse(&url).map_err(|_| "Invalid m3u8 URL".to_string())?;
        if let Some(best) = crate::hls::pick_best_master_variant(&body, &base) {
            body = client.fetch(&best, Some(referer), cfg).await?;
            if !body.contains("#EXTM3U") {
                return Err("Variant playlist response was not an HLS playlist".to_string());
            }
            url = best;
        }
    }

    Ok((body, url))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntry {
    pub seq: u64,
    pub time: f64,
    pub level: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProgressState {
    pub percent: Option<f64>,
    pub size: Option<String>,
    pub speed: Option<String>,
    pub eta: Option<String>,
    pub file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeProgress {
    pub requested: Vec<String>,
    pub current: Option<String>,
    pub completed: Vec<String>,
    pub failed: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimeMeta {
    pub slug: String,
    pub title: String,
    pub name: String,
}

/// Per-episode state inside a queue entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeItem {
    pub ep_id: String,  // e.g. "1", "2.5", "3"
    pub label: String,  // display label e.g. "EP 01"
    pub status: String, // "queued" | "downloading" | "done" | "failed" | "paused" | "skipped"
    pub percent: f64,
    pub speed: String,
    pub eta: String,
    pub size: String,
    pub error: String,
}

/// One anime waiting for (or undergoing) a queue-driven download.
/// `status` is one of "queued", "downloading", "failed".
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueueEntry {
    pub id: u64,
    pub slug: String,
    pub title: String,
    pub episodes: String,
    pub resolution: String,
    pub audio: String,
    pub replace: bool,
    pub list_only: bool,
    pub status: String,
    #[serde(default)]
    pub error: String,
    pub added_at: f64,
    #[serde(default)]
    pub episode_items: Vec<EpisodeItem>,
    #[serde(default)]
    pub expanded_from_releases: bool,
}

impl QueueEntry {
    /// Adapt this entry into the same JSON spec `Runner::start` accepts.
    pub fn to_spec_value(&self) -> serde_json::Value {
        serde_json::json!({
            "slug": self.slug,
            "title": self.title,
            "episodes": self.episodes,
            "resolution": self.resolution,
            "audio": self.audio,
            "replace": self.replace,
            "listOnly": self.list_only,
        })
    }
}

/// On-disk representation of the download queue (`queue.json` next to
/// `config.json`). Written after every queue mutation so the queue survives
/// app restarts.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct QueueFile {
    pub version: u32,
    pub hold: bool,
    pub next_id: u64,
    pub entries: Vec<QueueEntry>,
}

pub fn queue_file_path() -> PathBuf {
    crate::config::data_dir().join("queue.json")
}

/// Serialize + atomically replace the queue file (tmp file, then rename).
pub fn save_queue_file(path: &Path, file: &QueueFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_vec(file).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &json).map_err(|e| e.to_string())?;
    let mut last_err = None;
    for attempt in 0..4 {
        let _ = attempt;
        match std::fs::rename(&tmp, path) {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(e) => {
                last_err = Some(e);
                #[cfg(windows)]
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(25 * (attempt + 1) as u64));
                    continue;
                }
                break;
            }
        }
    }
    if let Some(e) = last_err {
        #[cfg(windows)]
        {
            if std::fs::copy(&tmp, path).is_ok() {
                let _ = std::fs::remove_file(&tmp);
                return Ok(());
            }
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

/// Load the queue file; a missing or corrupted file falls back to an empty
/// queue. A "downloading" mark can never survive a restart meaningfully, so
/// it is normalized back to "queued".
pub fn load_queue_file(path: &Path) -> QueueFile {
    let data = match std::fs::read(path) {
        Ok(data) => data,
        Err(_) => return QueueFile::default(),
    };
    let mut file: QueueFile = match serde_json::from_slice(&data) {
        Ok(f) => f,
        Err(_) => return QueueFile::default(),
    };
    if file.version == 0 {
        file.version = 1;
    }
    for entry in &mut file.entries {
        if entry.status == "downloading" {
            entry.status = "queued".to_string();
        }
        for item in &mut entry.episode_items {
            if item.status == "downloading" {
                item.status = "queued".to_string();
                item.speed.clear();
                item.eta.clear();
            }
        }
        if entry.status == "queued"
            && !entry.episode_items.is_empty()
            && !entry.episode_items.iter().any(|i| i.status == "queued")
            && entry.episode_items.iter().any(|i| i.status == "paused")
        {
            entry.status = "paused".to_string();
        }
    }
    if file.next_id <= file.entries.iter().map(|e| e.id).max().unwrap_or(0) {
        file.next_id = file.entries.iter().map(|e| e.id).max().unwrap_or(0) + 1;
    }
    file
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobState {
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at: Option<f64>,
    pub finished_at: Option<f64>,
    pub args: Vec<String>,
    pub command: String,
    pub anime: AnimeMeta,
    pub episodes: EpisodeProgress,
    pub progress: ProgressState,
    pub playlists: Vec<String>,
    pub list_only: bool,
    pub stopped: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logs: Option<Vec<LogEntry>>,
    pub log_seq: u64,
    /// Snapshot of the download queue, delivered with every state update.
    #[serde(default)]
    pub queue: Vec<QueueEntry>,
    /// True when the queue pump is holding off (manual stop / user pause).
    #[serde(default)]
    pub queue_hold: bool,
}

impl Default for JobState {
    fn default() -> Self {
        Self {
            running: false,
            exit_code: None,
            started_at: None,
            finished_at: None,
            args: Vec::new(),
            command: String::new(),
            anime: AnimeMeta {
                slug: String::new(),
                title: String::new(),
                name: String::new(),
            },
            episodes: EpisodeProgress {
                requested: Vec::new(),
                current: None,
                completed: Vec::new(),
                failed: Vec::new(),
            },
            progress: ProgressState {
                percent: None,
                size: None,
                speed: None,
                eta: None,
                file: None,
            },
            playlists: Vec::new(),
            list_only: false,
            stopped: false,
            paused: false,
            logs: None,
            log_seq: 0,
            queue: Vec::new(),
            queue_hold: false,
        }
    }
}

pub struct Runner {
    state: Arc<Mutex<JobState>>,
    logs: Arc<Mutex<VecDeque<LogEntry>>>,
    seq: Arc<AtomicU64>,
    state_rev: Arc<AtomicU64>,
    stop_signal: Arc<AtomicBool>,
    pause_signal: Arc<AtomicBool>,
    ep_cancel_signal: Arc<AtomicBool>,
    cancelled_eps: Arc<std::sync::Mutex<HashSet<(String, String)>>>,
    job_pause_signal: Arc<AtomicBool>,
    suppress_hold_on_stop: Arc<AtomicBool>,
    pause_notify: Arc<tokio::sync::Notify>,
    pump_notify: Arc<tokio::sync::Notify>,
    event_tx: broadcast::Sender<String>,
    /// FIFO of queued anime. Lock ordering: `state` first, then `queue`.
    /// Never hold the `queue` lock when acquiring `state` (or logging).
    queue: Arc<Mutex<Vec<QueueEntry>>>,
    queue_hold: Arc<AtomicBool>,
    queue_next_id: Arc<AtomicU64>,
    /// Consecutive auto-started jobs that ended failed; trips the pump breaker.
    queue_failures: Arc<AtomicU64>,
    persist_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Default for Runner {
    fn default() -> Self {
        Self::new()
    }
}

impl Runner {
    pub fn cancel_current_ep(&self) {
        self.ep_cancel_signal.store(true, Ordering::Relaxed);
        self.pause_notify.notify_waiters();
    }
}

fn probe_dir_writable(dir: &Path) -> bool {
    crate::config::check_dir_writable(dir).is_ok()
}

impl Runner {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(1024);
        let persisted = load_queue_file(&queue_file_path());
        let next_id = persisted.next_id.max(1);
        #[cfg(not(test))]
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let mut active_stems = HashSet::new();
            for entry in &persisted.entries {
                for item in &entry.episode_items {
                    if item.status != "done" && item.status != "skipped" {
                        for is_dub in [false, true] {
                            let key = format!("{}:{}:{}", entry.slug, item.ep_id, is_dub);
                            active_stems.insert(crate::hls::stream_cache_stem(Some(&key), None));
                        }
                    }
                }
            }
            handle.spawn_blocking(move || {
                crate::hls::cleanup_orphan_temp_files(&active_stems);
            });
        }
        Self {
            state: Arc::new(Mutex::new(JobState::default())),
            logs: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_LOGS))),
            seq: Arc::new(AtomicU64::new(0)),
            state_rev: Arc::new(AtomicU64::new(1)),
            stop_signal: Arc::new(AtomicBool::new(false)),
            pause_signal: Arc::new(AtomicBool::new(false)),
            ep_cancel_signal: Arc::new(AtomicBool::new(false)),
            cancelled_eps: Arc::new(std::sync::Mutex::new(HashSet::new())),
            job_pause_signal: Arc::new(AtomicBool::new(false)),
            suppress_hold_on_stop: Arc::new(AtomicBool::new(false)),
            pause_notify: Arc::new(tokio::sync::Notify::new()),
            pump_notify: Arc::new(tokio::sync::Notify::new()),
            event_tx: tx,
            queue: Arc::new(Mutex::new(persisted.entries)),
            queue_hold: Arc::new(AtomicBool::new(persisted.hold)),
            queue_next_id: Arc::new(AtomicU64::new(next_id)),
            queue_failures: Arc::new(AtomicU64::new(0)),
            persist_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.event_tx.subscribe()
    }

    pub fn state_revision(&self) -> u64 {
        self.state_rev.load(Ordering::Relaxed)
    }

    #[inline]
    fn bump_state_rev(&self) {
        self.state_rev.fetch_add(1, Ordering::Relaxed);
    }

    pub async fn snapshot(&self, include_logs: bool) -> JobState {
        let mut st = self.state.lock().await.clone();
        st.log_seq = self.seq.load(Ordering::Relaxed);
        let mut queue = self.queue.lock().await.clone();
        st.queue_hold = self.queue_hold.load(Ordering::Relaxed);

        // Mirror episode progress from JobState into the active downloading
        // queue entry's episode_items so the frontend gets live per-episode state.
        if st.running {
            let job_slug = st.anime.slug.clone();
            if let Some(entry) = queue
                .iter_mut()
                .find(|e| e.slug == job_slug && e.status == "downloading")
            {
                if entry.episodes == "*" && !entry.expanded_from_releases {
                    let mut item_idx: std::collections::HashMap<String, usize> = entry
                        .episode_items
                        .iter()
                        .enumerate()
                        .map(|(i, item)| (item.ep_id.clone(), i))
                        .collect();

                    for ep_id in &st.episodes.completed {
                        if let Some(&idx) = item_idx.get(ep_id) {
                            let item = &mut entry.episode_items[idx];
                            if item.status != "paused" && item.status != "skipped" {
                                item.status = "done".to_string();
                                item.percent = 100.0;
                            }
                        } else {
                            let label = if let Ok(n) = ep_id.parse::<u32>() {
                                format!("EP {:02}", n)
                            } else {
                                format!("EP {}", ep_id)
                            };
                            let new_idx = entry.episode_items.len();
                            entry.episode_items.push(EpisodeItem {
                                ep_id: ep_id.clone(),
                                label,
                                status: "done".to_string(),
                                percent: 100.0,
                                speed: String::new(),
                                eta: String::new(),
                                size: String::new(),
                                error: String::new(),
                            });
                            item_idx.insert(ep_id.clone(), new_idx);
                        }
                    }
                    for ep_id in &st.episodes.failed {
                        if let Some(&idx) = item_idx.get(ep_id) {
                            let item = &mut entry.episode_items[idx];
                            if item.status != "paused" && item.status != "skipped" {
                                item.status = "failed".to_string();
                            }
                        } else {
                            let label = if let Ok(n) = ep_id.parse::<u32>() {
                                format!("EP {:02}", n)
                            } else {
                                format!("EP {}", ep_id)
                            };
                            let new_idx = entry.episode_items.len();
                            entry.episode_items.push(EpisodeItem {
                                ep_id: ep_id.clone(),
                                label,
                                status: "failed".to_string(),
                                percent: 0.0,
                                speed: String::new(),
                                eta: String::new(),
                                size: String::new(),
                                error: String::new(),
                            });
                            item_idx.insert(ep_id.clone(), new_idx);
                        }
                    }
                }

                // Mark currently downloading episode with live progress
                if let Some(ref cur_ep) = st.episodes.current.clone() {
                    if let Some(item) = entry
                        .episode_items
                        .iter_mut()
                        .find(|i| i.ep_id == *cur_ep)
                    {
                        if item.status != "paused"
                            && item.status != "skipped"
                            && item.status != "done"
                            && item.status != "failed"
                        {
                            item.status = "downloading".to_string();
                            if let Some(pct) = st.progress.percent {
                                if pct > item.percent {
                                    item.percent = pct;
                                }
                            }
                            if let Some(ref spd) = st.progress.speed {
                                if !spd.is_empty() {
                                    item.speed = spd.clone();
                                }
                            }
                            if let Some(ref eta) = st.progress.eta {
                                if !eta.is_empty() {
                                    item.eta = eta.clone();
                                }
                            }
                            if let Some(ref sz) = st.progress.size {
                                if !sz.is_empty() {
                                    item.size = sz.clone();
                                }
                            }
                        }
                    } else if entry.episodes == "*" {
                        let label = if let Ok(n) = cur_ep.parse::<u32>() {
                            format!("EP {:02}", n)
                        } else {
                            format!("EP {}", cur_ep)
                        };
                        entry.episode_items.push(EpisodeItem {
                            ep_id: cur_ep.clone(),
                            label,
                            status: "downloading".to_string(),
                            percent: st.progress.percent.unwrap_or(0.0),
                            speed: st.progress.speed.clone().unwrap_or_default(),
                            eta: st.progress.eta.clone().unwrap_or_default(),
                            size: st.progress.size.clone().unwrap_or_default(),
                            error: String::new(),
                        });
                    }
                }
            }
        }

        st.queue = queue;
        if include_logs {
            let logs_guard = self.logs.lock().await;
            st.logs = Some(logs_guard.iter().cloned().collect());
        }
        st
    }

    pub async fn logs_since(&self, after: u64) -> Vec<LogEntry> {
        let logs_guard = self.logs.lock().await;
        logs_guard
            .iter()
            .filter(|e| e.seq > after)
            .cloned()
            .collect()
    }

    pub async fn clear_logs(&self) {
        let mut logs_guard = self.logs.lock().await;
        logs_guard.clear();
    }

    #[allow(dead_code)]
    pub async fn add_log(&self, level: &str, text: &str) {
        let next_seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let entry = LogEntry {
            seq: next_seq,
            time: chrono::Utc::now().timestamp_millis() as f64 / 1000.0,
            level: level.to_string(),
            text: text.to_string(),
        };

        {
            let mut logs_guard = self.logs.lock().await;
            if logs_guard.len() >= MAX_LOGS {
                logs_guard.pop_front();
            }
            logs_guard.push_back(entry.clone());
        }

        let _ = self
            .event_tx
            .send(serde_json::to_string(&entry).unwrap_or_default());
    }

    pub async fn pause(&self) -> bool {
        let (paused_title, has_next_queued) = {
            let mut st = self.state.lock().await;
            if !st.running {
                return false;
            }
            let active_slug = st.anime.slug.clone();
            let cur_ep = st.episodes.current.clone();
            let cur_pct = st.progress.percent.unwrap_or(0.0);
            let cur_size = st.progress.size.clone().unwrap_or_default();

            self.job_pause_signal.store(true, Ordering::Relaxed);
            self.ep_cancel_signal.store(true, Ordering::Relaxed);
            self.pause_signal.store(false, Ordering::Relaxed);
            st.episodes.current = None;
            st.progress = ProgressState::default();

            let mut q = self.queue.lock().await;
            let mut title = None;
            let idx = q
                .iter()
                .position(|e| e.slug == active_slug && e.status == "downloading")
                .or_else(|| q.iter().position(|e| e.slug == active_slug));
            if let Some(idx) = idx {
                let entry = &mut q[idx];
                title = Some(entry.title.clone());
                for item in &mut entry.episode_items {
                    if item.status == "downloading"
                        || (cur_ep.as_deref() == Some(item.ep_id.as_str())
                            && item.status == "queued")
                    {
                        item.status = "paused".to_string();
                        if cur_ep.as_deref() == Some(item.ep_id.as_str()) {
                            if cur_pct > item.percent {
                                item.percent = cur_pct;
                            }
                            if !cur_size.is_empty() {
                                item.size = cur_size.clone();
                            }
                        }
                        item.speed.clear();
                        item.eta.clear();
                    } else if item.status == "queued" {
                        item.status = "paused".to_string();
                    }
                }
                entry.status = "paused".to_string();
                entry.error.clear();
            }
            let has_next = q.iter().any(|e| {
                e.status == "queued"
                    && (e.episode_items.is_empty()
                        || e.episode_items.iter().any(|i| i.status == "queued"))
            });
            st.paused = !has_next;
            (title, has_next)
        };

        self.pause_notify.notify_waiters();
        self.pump_notify.notify_one();
        self.queue_persist().await;

        let msg = match (paused_title, has_next_queued) {
            (Some(t), true) => format!("Paused '{}' — starting next queued anime.", t),
            (Some(t), false) => format!("Paused '{}'.", t),
            (None, true) => "Download paused — starting next queued anime.".to_string(),
            (None, false) => "Download paused.".to_string(),
        };
        self.add_log("info", &msg).await;
        true
    }

    pub async fn resume(&self) -> bool {
        let active_slug = {
            let mut st = self.state.lock().await;
            if st.running
                && st.paused
                && !self.job_pause_signal.load(Ordering::Relaxed)
                && !self.stop_signal.load(Ordering::Relaxed)
            {
                self.pause_signal.store(false, Ordering::Relaxed);
                st.paused = false;
                self.pause_notify.notify_waiters();
                drop(st);
                self.add_log("info", "Download resumed.").await;
                return true;
            }
            if !st.running {
                st.stopped = false;
                self.stop_signal.store(false, Ordering::Relaxed);
                self.job_pause_signal.store(false, Ordering::Relaxed);
                self.ep_cancel_signal.store(false, Ordering::Relaxed);
            } else if self.stop_signal.load(Ordering::Relaxed) {
                self.suppress_hold_on_stop.store(true, Ordering::Relaxed);
            }
            st.paused = false;
            st.anime.slug.clone()
        };
        self.cancelled_eps
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();

        let resumed_title = {
            let mut q = self.queue.lock().await;
            let idx = q
                .iter()
                .position(|e| e.slug == active_slug && e.status == "paused")
                .or_else(|| q.iter().position(|e| e.status == "paused"))
                .or_else(|| {
                    q.iter().position(|e| {
                        e.status == "queued"
                            && !e.episode_items.is_empty()
                            && !e.episode_items.iter().any(|i| i.status == "queued")
                            && e.episode_items
                                .iter()
                                .any(|i| i.status == "paused" || i.status == "failed")
                    })
                })
                // Last resort: retry an anime that ended up "failed" so Resume never
                // reports "nothing to resume" while a failed entry is sitting in the queue.
                .or_else(|| q.iter().position(|e| e.status == "failed"));
            if let Some(i) = idx {
                let was_cf = crate::client::is_cloudflare_error(&q[i].error)
                    || q[i]
                        .episode_items
                        .iter()
                        .any(|item| crate::client::is_cloudflare_error(&item.error));
                let primary_title = q[i].title.clone();
                for item in &mut q[i].episode_items {
                    if item.status == "paused" || item.status == "failed" {
                        item.status = "queued".to_string();
                        item.error.clear();
                    }
                }
                q[i].status = "queued".to_string();
                q[i].error.clear();

                // When resuming after a Cloudflare pause, also unpause any sibling
                // entries that were paused due to Cloudflare challenges.
                if was_cf {
                    for (j, entry) in q.iter_mut().enumerate() {
                        if j == i {
                            continue;
                        }
                        let entry_cf = entry.status == "paused"
                            && (crate::client::is_cloudflare_error(&entry.error)
                                || entry
                                    .episode_items
                                    .iter()
                                    .any(|item| crate::client::is_cloudflare_error(&item.error)));
                        if entry_cf {
                            for item in &mut entry.episode_items {
                                if item.status == "paused" || item.status == "failed" {
                                    item.status = "queued".to_string();
                                    item.error.clear();
                                }
                            }
                            entry.status = "queued".to_string();
                            entry.error.clear();
                        }
                    }
                }
                Some(primary_title)
            } else {
                None
            }
        };

        if let Some(title) = resumed_title {
            self.queue_hold.store(false, Ordering::Relaxed);
            self.queue_failures.store(0, Ordering::Relaxed);
            self.pump_notify.notify_one();
            self.queue_persist().await;
            self.add_log("info", &format!("Resumed '{}'.", title)).await;
            return true;
        }

        if self.queue_hold.swap(false, Ordering::Relaxed) {
            self.queue_failures.store(0, Ordering::Relaxed);
            self.pump_notify.notify_one();
            self.queue_persist().await;
            self.add_log("info", "Download queue resumed.").await;
            return true;
        }

        false
    }

    /// Global queue resume used by the Downloads tab "Resume downloads" controls.
    /// Clears any queue hold / stop flag, unpauses all paused queue entries and
    /// episodes, and retries failed entries if nothing else is runnable.
    pub async fn queue_resume_all(&self) -> bool {
        {
            let mut st = self.state.lock().await;
            if !st.running {
                st.stopped = false;
                self.stop_signal.store(false, Ordering::Relaxed);
                self.job_pause_signal.store(false, Ordering::Relaxed);
                self.ep_cancel_signal.store(false, Ordering::Relaxed);
            } else if self.stop_signal.load(Ordering::Relaxed) {
                self.suppress_hold_on_stop.store(true, Ordering::Relaxed);
            }
            st.paused = false;
        }
        self.cancelled_eps
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();

        let was_held = self.queue_hold.swap(false, Ordering::Relaxed);
        let (unpaused_count, has_runnable) = {
            let mut q = self.queue.lock().await;
            let mut touched = 0usize;
            for entry in q.iter_mut() {
                let mut entry_changed = false;
                for item in &mut entry.episode_items {
                    if item.status == "paused" {
                        item.status = "queued".to_string();
                        item.error.clear();
                        entry_changed = true;
                    }
                }
                if entry.status == "paused" {
                    entry.status = "queued".to_string();
                    entry.error.clear();
                    entry_changed = true;
                }
                if entry_changed {
                    touched += 1;
                }
            }
            let mut runnable_now = q.iter().any(|e| {
                e.status == "downloading"
                    || (e.status == "queued"
                        && (e.episode_items.is_empty()
                            || e.episode_items.iter().any(|i| i.status == "queued")))
            });
            // If nothing is runnable after unpausing, retry any failed entries/episodes
            // so Resume Queue never appears to do nothing when only failed items remain.
            if !runnable_now {
                for entry in q.iter_mut() {
                    let mut entry_changed = false;
                    for item in &mut entry.episode_items {
                        if item.status == "failed" {
                            item.status = "queued".to_string();
                            item.error.clear();
                            entry_changed = true;
                        }
                    }
                    if entry.status == "failed" {
                        entry.status = "queued".to_string();
                        entry.error.clear();
                        entry_changed = true;
                    }
                    if entry_changed {
                        touched += 1;
                    }
                }
                runnable_now = q.iter().any(|e| {
                    e.status == "downloading"
                        || (e.status == "queued"
                            && (e.episode_items.is_empty()
                                || e.episode_items.iter().any(|i| i.status == "queued")))
                });
            }
            (touched, runnable_now)
        };

        if was_held || unpaused_count > 0 || has_runnable {
            self.queue_failures.store(0, Ordering::Relaxed);
            if has_runnable {
                self.pump_notify.notify_one();
            }
            self.queue_persist().await;
            self.add_log("info", "Download queue resumed.").await;
            return true;
        }

        self.resume().await
    }

    pub async fn stop(&self) -> bool {
        let mut st = self.state.lock().await;
        if st.running {
            self.stop_signal.store(true, Ordering::Relaxed);
            self.pause_signal.store(false, Ordering::Relaxed);
            self.job_pause_signal.store(false, Ordering::Relaxed);
            self.ep_cancel_signal.store(true, Ordering::Relaxed);
            self.pause_notify.notify_waiters();
            st.stopped = true;
            st.paused = false;
            self.bump_state_rev();
            true
        } else if st.paused {
            st.paused = false;
            st.stopped = true;
            self.bump_state_rev();
            true
        } else {
            false
        }
    }

    pub async fn start(
        &self,
        spec: serde_json::Value,
        client: HttpClient,
    ) -> Result<JobState, String> {
        self.start_internal(spec, client, false).await
    }

    async fn start_internal(
        &self,
        spec: serde_json::Value,
        client: HttpClient,
        from_queue: bool,
    ) -> Result<JobState, String> {
        let mut st = self.state.lock().await;
        if st.running {
            return Err("A job is already running — stop it first.".to_string());
        }

        let slug = spec
            .get("slug")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let title = spec
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        if slug.is_empty() {
            return Err("No anime selected.".to_string());
        }
        if !valid_slug(&slug) {
            return Err("Invalid anime slug.".to_string());
        }

        let resolved_title = if !title.is_empty() {
            title.clone()
        } else {
            let cat_title = api::title_for_slug(&slug);
            if !cat_title.is_empty() {
                cat_title
            } else {
                slug.clone()
            }
        };

        let episode_spec = spec
            .get("episodes")
            .and_then(|v| v.as_str())
            .unwrap_or("*")
            .trim()
            .to_string();
        let resolution = spec
            .get("resolution")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let title_lower = resolved_title.to_lowercase();
        let is_dub_title = title_lower.contains("(dub)")
            || title_lower.contains("[dub]")
            || title_lower.ends_with(" dub")
            || title_lower.contains(" dub ");
        let audio_raw = spec
            .get("audio")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let audio = match audio_raw.to_lowercase().as_str() {
            "dub" => "eng".to_string(),
            "sub" => "jpn".to_string(),
            "" if is_dub_title => "eng".to_string(),
            other => other.to_string(),
        };
        let replace = spec
            .get("replace")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let list_only = spec
            .get("listOnly")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let folder_name = sanitize_folder_name(&resolved_title, &slug);

        api::ensure_entry(&slug, &resolved_title);

        let cfg = read_config();
        let fragments = clamp_fragments(
            spec.get("concurrent_fragments")
                .or_else(|| spec.get("concurrentFragments"))
                .and_then(|v| v.as_u64())
                .map(|v| v as usize)
                .unwrap_or(cfg.concurrent_fragments),
        );
        let concurrent_episodes = clamp_concurrent_episodes(
            spec.get("concurrent_episodes")
                .or_else(|| spec.get("concurrentEpisodes"))
                .and_then(|v| v.as_u64())
                .map(|v| v as usize)
                .unwrap_or(cfg.concurrent_episodes),
        );

        let download_root = resolve_download_dir(&cfg);
        let planned_dir = download_root.join(&folder_name);
        let mut anime_dir = planned_dir.clone();
        let mut storage_warning: Option<String> = None;

        let app_ext_dir = crate::config::android_app_ext_download_dir().join(&folder_name);

        if !probe_dir_writable(&anime_dir) {
            eprintln!("[Runner] Planned anime dir {:?} is not writable", anime_dir);
            let default_root = crate::config::default_download_dir();
            let default_anime_dir = default_root.join(&folder_name);
            if default_anime_dir != planned_dir && probe_dir_writable(&default_anime_dir) {
                anime_dir = default_anime_dir;
                storage_warning = Some(format!(
                    "Notice: Folder '{}' is not writable (Operation not permitted). Saving to default location: '{}'.",
                    planned_dir.display(),
                    anime_dir.display()
                ));
            } else if probe_dir_writable(&app_ext_dir) {
                anime_dir = app_ext_dir.clone();
                storage_warning = Some(format!(
                    "Storage permission missing for '{}' (Operation not permitted). Saving anime to app storage: '{}'. Grant 'All files access' in Android Settings to save directly to Download/PaheFlow.",
                    planned_dir.display(),
                    anime_dir.display()
                ));
            } else {
                let internal_dir = crate::config::data_dir()
                    .join("downloads")
                    .join(&folder_name);
                let _ = std::fs::create_dir_all(&internal_dir);
                anime_dir = internal_dir;
                storage_warning = Some(format!(
                    "Storage permission missing for '{}'. Saving to internal app storage: '{}'. Grant 'All files access' in Android Settings to save directly to Download/PaheFlow.",
                    planned_dir.display(),
                    anime_dir.display()
                ));
            }
        }

        let requested_episodes = parse_episode_spec(&episode_spec);

        self.stop_signal.store(false, Ordering::Relaxed);
        self.pause_signal.store(false, Ordering::Relaxed);
        self.ep_cancel_signal.store(false, Ordering::Relaxed);
        self.cancelled_eps
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.job_pause_signal.store(false, Ordering::Relaxed);
        self.suppress_hold_on_stop.store(false, Ordering::Relaxed);
        if !from_queue {
            self.queue_hold.store(false, Ordering::Relaxed);
            self.queue_failures.store(0, Ordering::Relaxed);
        }

        let (queue_snapshot, queue_hold_snapshot, effective_requested) = {
            let mut q = self.queue.lock().await;
            let eff_req = if let Some(entry) = q.iter_mut().find(|e| e.slug == slug) {
                entry.status = "downloading".to_string();
                entry.error.clear();
                if from_queue {
                    if entry.episode_items.is_empty() {
                        entry.episode_items =
                            build_or_cached_episode_items(&episode_spec, &audio, &slug);
                    }
                } else {
                    entry.title = resolved_title.clone();
                    entry.resolution = resolution.clone();
                    entry.audio = audio.clone();
                    entry.replace = replace;
                    entry.list_only = list_only;
                    let new_items = build_or_cached_episode_items(&episode_spec, &audio, &slug);
                    if new_items.is_empty() {
                        entry.episodes = "*".to_string();
                        entry.expanded_from_releases = false;
                        for item in &mut entry.episode_items {
                            if item.status == "paused" || item.status == "failed" {
                                item.status = "queued".to_string();
                                item.error.clear();
                            }
                        }
                    } else {
                        let had_existing = !entry.episode_items.is_empty();
                        for new_item in new_items {
                            if let Some(existing) = entry
                                .episode_items
                                .iter_mut()
                                .find(|i| i.ep_id == new_item.ep_id)
                            {
                                if replace || existing.status != "done" {
                                    existing.status = "queued".to_string();
                                    existing.error.clear();
                                }
                            } else {
                                entry.episode_items.push(new_item);
                            }
                        }
                        if !had_existing {
                            entry.episodes = episode_spec.clone();
                        } else if entry.episodes != "*" {
                            entry.episodes = entry
                                .episode_items
                                .iter()
                                .map(|i| i.ep_id.as_str())
                                .collect::<Vec<_>>()
                                .join(",");
                        }
                    }
                }
                if entry.episode_items.is_empty() {
                    requested_episodes.clone()
                } else {
                    entry
                        .episode_items
                        .iter()
                        .map(|i| i.ep_id.clone())
                        .collect()
                }
            } else {
                let id = self.queue_next_id.fetch_add(1, Ordering::Relaxed) + 1;
                let episode_items = build_or_cached_episode_items(&episode_spec, &audio, &slug);
                let eff = if episode_items.is_empty() {
                    requested_episodes.clone()
                } else {
                    episode_items.iter().map(|i| i.ep_id.clone()).collect()
                };
                q.insert(
                    0,
                    QueueEntry {
                        id,
                        slug: slug.clone(),
                        title: resolved_title.clone(),
                        episodes: episode_spec.clone(),
                        resolution: resolution.clone(),
                        audio: audio.clone(),
                        replace,
                        list_only,
                        status: "downloading".to_string(),
                        error: String::new(),
                        added_at: chrono::Utc::now().timestamp_millis() as f64 / 1000.0,
                        episode_items,
                        expanded_from_releases: false,
                    },
                );
                eff
            };
            (q.clone(), self.queue_hold.load(Ordering::Relaxed), eff_req)
        };
        self.queue_persist().await;

        *st = JobState {
            running: true,
            exit_code: None,
            started_at: Some(chrono::Utc::now().timestamp_millis() as f64 / 1000.0),
            finished_at: None,
            args: Vec::new(),
            command: format!(
                "Native download · {} · episodes {}",
                resolved_title, episode_spec
            ),
            anime: AnimeMeta {
                slug: slug.clone(),
                title: resolved_title.clone(),
                name: resolved_title.clone(),
            },
            episodes: EpisodeProgress {
                requested: effective_requested,
                current: None,
                completed: Vec::new(),
                failed: Vec::new(),
            },
            progress: ProgressState {
                percent: None,
                size: None,
                speed: None,
                eta: None,
                file: None,
            },
            playlists: Vec::new(),
            list_only,
            stopped: false,
            paused: false,
            logs: None,
            log_seq: self.seq.load(Ordering::Relaxed),
            queue: queue_snapshot,
            queue_hold: queue_hold_snapshot,
        };

        // Spawn background worker
        let state_arc = self.state.clone();
        let stop_arc = self.stop_signal.clone();
        let pause_arc = self.pause_signal.clone();
        let ep_cancel_arc = self.ep_cancel_signal.clone();
        let cancelled_eps_arc = self.cancelled_eps.clone();
        let job_pause_arc = self.job_pause_signal.clone();
        let suppress_hold_arc = self.suppress_hold_on_stop.clone();
        let pause_notify_arc = self.pause_notify.clone();
        let pump_notify_arc = self.pump_notify.clone();
        let runner_seq = self.seq.clone();
        let state_rev_arc = self.state_rev.clone();
        let event_tx = self.event_tx.clone();
        let logs_arc = self.logs.clone();
        let queue_arc = self.queue.clone();
        let queue_hold_arc = self.queue_hold.clone();
        let queue_next_id_arc = self.queue_next_id.clone();
        let persist_lock_arc = self.persist_lock.clone();
        self.bump_state_rev();

        tokio::spawn(async move {
            let runner_helper = RunnerHelper {
                state: state_arc,
                queue: queue_arc,
                queue_hold: queue_hold_arc,
                queue_next_id: queue_next_id_arc,
                stop: stop_arc,
                pause: pause_arc,
                ep_cancel: ep_cancel_arc,
                cancelled_eps: cancelled_eps_arc,
                job_pause: job_pause_arc,
                suppress_hold_on_stop: suppress_hold_arc,
                pause_notify: pause_notify_arc,
                pump_notify: pump_notify_arc,
                seq: runner_seq,
                state_rev: state_rev_arc,
                event_tx,
                logs: logs_arc,
                persist_lock: persist_lock_arc,
            };

            runner_helper
                .run_job(JobSpec {
                    client,
                    slug,
                    anime_title: resolved_title,
                    requested_episodes,
                    resolution,
                    audio,
                    replace,
                    list_only,
                    fragments,
                    concurrent_episodes,
                    anime_dir,
                    app_ext_dir,
                    storage_warning,
                    cfg,
                })
                .await;
        });

        Ok(st.clone())
    }

    /* ─────────────────────────────────────────────────────────────────
     *  Download queue
     *
     *  A FIFO of anime that the background pump (`run_queue_pump`) starts
     *  automatically whenever the engine is idle. Lock discipline: take
     *  the `state` lock (via `snapshot`) before the `queue` lock, and
     *  drop the `queue` lock before logging or persisting.
     * ───────────────────────────────────────────────────────────────── */

    /// Persist the current queue + hold state to `queue.json` off the async
    /// runtime threads while serializing writes via `persist_lock`.
    async fn queue_persist(&self) {
        self.bump_state_rev();
        persist_queue_snapshot(
            &self.queue,
            &self.queue_hold,
            &self.queue_next_id,
            &self.persist_lock,
        )
        .await;
    }

    /// Add an anime to the download queue (or refresh its options when it is
    /// already queued). Clears a queue hold: interacting with the queue
    /// signals intent to continue.
    pub async fn queue_add(&self, spec: &serde_json::Value) -> Result<(String, bool), String> {
        let slug = spec
            .get("slug")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if slug.is_empty() {
            return Err("No anime selected.".to_string());
        }
        if !valid_slug(&slug) {
            return Err("Invalid anime slug.".to_string());
        }

        let title = spec
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let resolved_title = if !title.is_empty() {
            title
        } else {
            let cat_title = api::title_for_slug(&slug);
            if cat_title.is_empty() {
                slug.clone()
            } else {
                cat_title
            }
        };

        let mut episodes = spec
            .get("episodes")
            .and_then(|v| v.as_str())
            .unwrap_or("*")
            .trim()
            .chars()
            .take(100_000)
            .collect::<String>();
        if episodes.is_empty() {
            episodes = "*".to_string();
        }
        let resolution = spec
            .get("resolution")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(16)
            .collect::<String>();
        let title_lower = resolved_title.to_lowercase();
        let is_dub_title = title_lower.contains("(dub)")
            || title_lower.contains("[dub]")
            || title_lower.ends_with(" dub")
            || title_lower.contains(" dub ");
        let audio_raw = spec
            .get("audio")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let audio = match audio_raw.to_lowercase().as_str() {
            "dub" => "eng".to_string(),
            "sub" => "jpn".to_string(),
            "" if is_dub_title => "eng".to_string(),
            _ => audio_raw.chars().take(16).collect(),
        };
        let replace = spec
            .get("replace")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let list_only = spec
            .get("listOnly")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut q = self.queue.lock().await;
        if let Some(index) = q.iter().position(|e| e.slug == slug) {
            if q[index].status == "downloading" {
                let title = q[index].title.clone();
                let new_items = build_or_cached_episode_items(&episodes, &audio, &slug);
                let mut touched = 0usize;
                if new_items.is_empty() {
                    if episodes == "*" {
                        q[index].episodes = "*".to_string();
                        q[index].expanded_from_releases = false;
                        for item in &mut q[index].episode_items {
                            if item.status == "paused" || item.status == "failed" {
                                item.status = "queued".to_string();
                                item.error.clear();
                                touched += 1;
                            }
                        }
                    }
                } else {
                    for new_item in new_items {
                        if let Some(existing) = q[index]
                            .episode_items
                            .iter_mut()
                            .find(|i| i.ep_id == new_item.ep_id)
                        {
                            if existing.status == "paused"
                                || existing.status == "failed"
                                || (replace && existing.status == "done")
                            {
                                existing.status = "queued".to_string();
                                existing.error.clear();
                                touched += 1;
                            }
                        } else {
                            q[index].episode_items.push(new_item);
                            touched += 1;
                        }
                    }
                    if touched > 0 && q[index].episodes != "*" {
                        q[index].episodes = q[index]
                            .episode_items
                            .iter()
                            .map(|i| i.ep_id.as_str())
                            .collect::<Vec<_>>()
                            .join(",");
                    }
                }
                drop(q);
                if touched > 0 {
                    self.queue_persist().await;
                    self.pump_notify.notify_one();
                    let msg = format!(
                        "Added/queued {} episode(s) to active download '{}'.",
                        touched, title
                    );
                    self.add_log("info", &msg).await;
                    return Ok((msg, true));
                }
                return Ok((format!("'{}' is already downloading.", title), true));
            }

            q[index].title = resolved_title.clone();
            q[index].resolution = resolution;
            q[index].audio = audio.clone();
            q[index].replace = replace;
            q[index].list_only = list_only;
            q[index].status = "queued".to_string();
            q[index].error.clear();

            let new_items = build_or_cached_episode_items(&episodes, &audio, &slug);
            if episodes == "*" || new_items.is_empty() {
                q[index].episodes = "*".to_string();
                q[index].expanded_from_releases = false;
                for item in &mut q[index].episode_items {
                    if item.status == "paused" || item.status == "failed" {
                        item.status = "queued".to_string();
                        item.error.clear();
                    }
                }
            } else if q[index].episode_items.is_empty() {
                q[index].episodes = episodes;
                q[index].episode_items = new_items;
                q[index].expanded_from_releases = false;
            } else {
                for new_item in new_items {
                    if let Some(existing) = q[index]
                        .episode_items
                        .iter_mut()
                        .find(|i| i.ep_id == new_item.ep_id)
                    {
                        if replace || existing.status != "done" {
                            existing.status = "queued".to_string();
                            existing.error.clear();
                        }
                    } else {
                        q[index].episode_items.push(new_item);
                    }
                }
                if q[index].episodes != "*" {
                    q[index].episodes = q[index]
                        .episode_items
                        .iter()
                        .map(|i| i.ep_id.as_str())
                        .collect::<Vec<_>>()
                        .join(",");
                }
            }
            drop(q);
            self.queue_failures.store(0, Ordering::Relaxed);
            self.queue_persist().await;
            if !self.queue_hold.load(Ordering::Relaxed) {
                self.pump_notify.notify_one();
            }
            let message = format!(
                "'{}' already queued — options updated (position {}).",
                resolved_title,
                index + 1
            );
            self.add_log("info", &message).await;
            return Ok((message, true));
        }

        let id = self.queue_next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let position = q.len() + 1;
        let episode_items = build_or_cached_episode_items(&episodes, &audio, &slug);
        q.push(QueueEntry {
            id,
            slug,
            title: resolved_title.clone(),
            episodes,
            resolution,
            audio,
            replace,
            list_only,
            status: "queued".to_string(),
            error: String::new(),
            added_at: chrono::Utc::now().timestamp_millis() as f64 / 1000.0,
            episode_items,
            expanded_from_releases: false,
        });
        drop(q);
        self.queue_failures.store(0, Ordering::Relaxed);
        self.queue_persist().await;
        if !self.queue_hold.load(Ordering::Relaxed) {
            self.pump_notify.notify_one();
        }
        let message = format!("'{}' queued (position {}).", resolved_title, position);
        self.add_log("info", &message).await;
        Ok((message, false))
    }

    /// Remove a queue entry by slug. If that entry is actively downloading,
    /// it cancels the download and removes it from the queue cleanly without
    /// pausing the rest of the queue.
    pub async fn queue_remove(&self, slug: &str) -> Result<String, String> {
        let is_active = {
            let st = self.state.lock().await;
            st.running && st.anime.slug == slug
        };
        if is_active {
            self.suppress_hold_on_stop.store(true, Ordering::Relaxed);
            self.stop().await;
        }
        let removed_entry = {
            let mut q = self.queue.lock().await;
            let position = q
                .iter()
                .position(|e| e.slug == slug)
                .ok_or_else(|| "That anime is not in the queue.".to_string())?;
            q.remove(position)
        };
        let title = removed_entry.title.clone();
        spawn_cleanup_entry_cache(removed_entry, is_active);
        self.queue_persist().await;
        self.pump_notify.notify_one();
        self.add_log("info", &format!("Removed '{}' from the queue.", title))
            .await;
        Ok(title)
    }

    /// Drop every entry that is not actively downloading.
    pub async fn queue_clear(&self) -> usize {
        let removed_entries = {
            let mut q = self.queue.lock().await;
            let mut dropped = Vec::new();
            let mut kept = Vec::with_capacity(q.len());
            for entry in q.drain(..) {
                if entry.status == "downloading" {
                    kept.push(entry);
                } else {
                    dropped.push(entry);
                }
            }
            *q = kept;
            dropped
        };
        let removed = removed_entries.len();
        if removed > 0 {
            for entry in removed_entries {
                spawn_cleanup_entry_cache(entry, false);
            }
            self.queue_persist().await;
            self.add_log("info", &format!("Cleared {} queue entries.", removed))
                .await;
        }
        removed
    }

    /// Pause (`hold = true`) or resume the automatic queue pump.
    /// When `hold = true`, any actively downloading job/episode is paused
    /// immediately (keeping it `queued` with saved progress) instead of letting
    /// the current episode finish first.
    pub async fn queue_set_hold(&self, hold: bool) {
        let previous = self.queue_hold.swap(hold, Ordering::Relaxed);
        if !hold && previous {
            // Explicit resume counts as fresh intent.
            self.queue_failures.store(0, Ordering::Relaxed);
        }

        if hold {
            let active_snapshot = {
                let mut st = self.state.lock().await;
                if st.running {
                    let slug = st.anime.slug.clone();
                    let cur_ep = st.episodes.current.clone();
                    let cur_pct = st.progress.percent.unwrap_or(0.0);
                    let cur_size = st.progress.size.clone().unwrap_or_default();

                    self.job_pause_signal.store(true, Ordering::Relaxed);
                    self.ep_cancel_signal.store(true, Ordering::Relaxed);
                    self.pause_signal.store(false, Ordering::Relaxed);
                    st.paused = true;
                    st.episodes.current = None;
                    st.progress = ProgressState::default();
                    Some((slug, cur_ep, cur_pct, cur_size))
                } else {
                    None
                }
            };

            if let Some((active_slug, cur_ep, cur_pct, cur_size)) = active_snapshot {
                let mut q = self.queue.lock().await;
                let idx = q
                    .iter()
                    .position(|e| e.slug == active_slug && e.status == "downloading")
                    .or_else(|| q.iter().position(|e| e.slug == active_slug));
                if let Some(idx) = idx {
                    let entry = &mut q[idx];
                    if entry.status == "downloading" {
                        entry.status = "queued".to_string();
                        entry.error.clear();
                    }
                    for item in &mut entry.episode_items {
                        if item.status == "downloading" {
                            item.status = "queued".to_string();
                            item.speed.clear();
                            item.eta.clear();
                            if cur_ep.as_deref() == Some(item.ep_id.as_str()) {
                                if cur_pct > item.percent {
                                    item.percent = cur_pct;
                                }
                                if !cur_size.is_empty() {
                                    item.size = cur_size.clone();
                                }
                            }
                        } else if cur_ep.as_deref() == Some(item.ep_id.as_str())
                            && item.status == "queued"
                        {
                            if cur_pct > item.percent {
                                item.percent = cur_pct;
                            }
                            if !cur_size.is_empty() {
                                item.size = cur_size.clone();
                            }
                            item.speed.clear();
                            item.eta.clear();
                        }
                    }
                }
            }
            self.pause_notify.notify_waiters();
        } else {
            let mut st = self.state.lock().await;
            st.paused = false;
            if !st.running {
                st.stopped = false;
                self.stop_signal.store(false, Ordering::Relaxed);
                self.job_pause_signal.store(false, Ordering::Relaxed);
                self.ep_cancel_signal.store(false, Ordering::Relaxed);
            } else if self.stop_signal.load(Ordering::Relaxed) {
                self.suppress_hold_on_stop.store(true, Ordering::Relaxed);
            }
        }

        if !hold {
            self.pump_notify.notify_one();
        }
        self.queue_persist().await;
        if hold != previous {
            self.add_log(
                "info",
                if hold {
                    "Downloads paused."
                } else {
                    "Download queue resumed."
                },
            )
            .await;
        }
    }

    /// Background loop: reap finished queue jobs and start the next queued
    /// entry whenever the engine is idle. Spawned once per server lifetime.
    pub async fn run_queue_pump(self: Arc<Self>, client: HttpClient) {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(600)) => {}
                _ = self.pump_notify.notified() => {}
            }
            if self.queue_tick(client.clone()).await {
                self.queue_tick(client.clone()).await;
            }
        }
    }

    /// One iteration of the queue pump. Returns `true` if a finished or stale
    /// entry was reaped so the caller can immediately check for the next entry.
    async fn queue_tick(&self, client: HttpClient) -> bool {
        let snap = self.snapshot(false).await;
        let hold = self.queue_hold.load(Ordering::Relaxed);

        match pump_decision(
            snap.running,
            snap.stopped,
            snap.exit_code,
            &snap.anime.slug,
            hold,
            &snap.queue,
        ) {
            PumpDecision::Idle => false,
            PumpDecision::HoldAfterStop => {
                self.queue_hold.store(true, Ordering::Relaxed);
                self.queue_persist().await;
                self.add_log(
                    "warn",
                    "Download stopped — queue paused so nothing else starts. Resume it in the Queue tab.",
                )
                .await;
                false
            }
            PumpDecision::Requeue { id } => {
                if let Some(entry) = self.queue_entry(id).await {
                    {
                        let mut q = self.queue.lock().await;
                        if let Some(e) = q.iter_mut().find(|e| e.id == id) {
                            e.status = "queued".to_string();
                            e.error.clear();
                            for item in &mut e.episode_items {
                                if item.status == "downloading" {
                                    item.status = "queued".to_string();
                                    item.speed.clear();
                                    item.eta.clear();
                                }
                            }
                        }
                    }
                    self.queue_hold.store(true, Ordering::Relaxed);
                    self.queue_persist().await;
                    self.add_log(
                        "warn",
                        &format!(
                            "Stopped '{}' — it stays first in the queue. Queue paused; resume in the Queue tab.",
                            entry.title
                        ),
                    )
                    .await;
                }
                false
            }
            PumpDecision::RequeueIncomplete { id } => {
                if let Some(entry) = self.queue_entry(id).await {
                    {
                        let mut q = self.queue.lock().await;
                        if let Some(e) = q.iter_mut().find(|e| e.id == id) {
                            let has_queued = e.episode_items.iter().any(|i| i.status == "queued");
                            e.status = if has_queued {
                                "queued".to_string()
                            } else {
                                "paused".to_string()
                            };
                            e.error.clear();
                        }
                    }
                    self.queue_persist().await;
                    self.add_log(
                        "info",
                        &format!(
                            "Queue: '{}' paused with remaining episodes. Moving to next queued anime.",
                            entry.title
                        ),
                    )
                    .await;
                }
                true
            }
            PumpDecision::DropDone { id } => {
                let title = {
                    let mut q = self.queue.lock().await;
                    let index = q.iter().position(|e| e.id == id);
                    match index {
                        Some(i) => q.remove(i).title,
                        None => return false,
                    }
                };
                self.queue_failures.store(0, Ordering::Relaxed);
                self.queue_persist().await;
                let remaining = self
                    .queue
                    .lock()
                    .await
                    .iter()
                    .filter(|e| e.status == "queued")
                    .count();
                self.add_log(
                    "info",
                    &format!(
                        "Queue: '{}' finished. {}",
                        title,
                        if remaining > 0 {
                            format!("Next up: {} queued anime.", remaining)
                        } else {
                            "Queue is now empty.".to_string()
                        }
                    ),
                )
                .await;
                true
            }
            PumpDecision::MarkFailed { id } => {
                let failures = self.queue_failures.fetch_add(1, Ordering::Relaxed) + 1;
                let title = {
                    let mut q = self.queue.lock().await;
                    let index = q.iter().position(|e| e.id == id);
                    let Some(i) = index else { return false };
                    q[i].error = match snap.exit_code {
                        Some(0) => "Some episodes failed".to_string(),
                        Some(code) => format!("Download failed (exit {})", code),
                        None => "Download failed".to_string(),
                    };
                    if failures >= 3 {
                        // Breaker: repeated failures usually mean the network
                        // or Cloudflare cookie is broken. Pause the queue so we
                        // do not burn through the remaining entries.
                        q[i].status = "queued".to_string();
                        q[i].error.clear();
                    } else {
                        // Keep it visible as a failed entry; the pump moves on
                        // to later entries instead of restarting this one.
                        q[i].status = "failed".to_string();
                    }
                    q[i].title.clone()
                };
                if failures >= 3 {
                    self.queue_hold.store(true, Ordering::Relaxed);
                    self.queue_failures.store(0, Ordering::Relaxed);
                    self.queue_persist().await;
                    self.add_log(
                        "warn",
                        &format!(
                            "Queue paused after 3 consecutive failed downloads (last: '{}'). Check the connection / Cloudflare cookie, then resume in the Queue tab.",
                            title
                        ),
                    )
                    .await;
                    false
                } else {
                    self.queue_persist().await;
                    self.add_log(
                        "error",
                        &format!(
                            "Queue: '{}' failed. Trying the next entry in a moment…",
                            title
                        ),
                    )
                    .await;
                    true
                }
            }
            PumpDecision::RevertStale { id } => {
                let mut q = self.queue.lock().await;
                if let Some(e) = q.iter_mut().find(|e| e.id == id) {
                    e.status = "queued".to_string();
                    for item in &mut e.episode_items {
                        if item.status == "downloading" {
                            item.status = "queued".to_string();
                            item.speed.clear();
                            item.eta.clear();
                        }
                    }
                }
                drop(q);
                self.queue_persist().await;
                true
            }
            PumpDecision::Start { id } => {
                self.queue_start_entry(id, client).await;
                false
            }
        }
    }

    /// Fetch a queue entry clone by id.
    async fn queue_entry(&self, id: u64) -> Option<QueueEntry> {
        self.queue.lock().await.iter().find(|e| e.id == id).cloned()
    }

    /// Mark an entry as downloading and hand it to the engine.
    async fn queue_start_entry(&self, id: u64, client: HttpClient) {
        let entry = {
            let mut q = self.queue.lock().await;
            let Some(i) = q.iter().position(|e| e.id == id) else {
                return;
            };
            if q[i].status != "queued" {
                return;
            }
            q[i].status = "downloading".to_string();
            q[i].error.clear();
            q[i].clone()
        };
        self.queue_persist().await;
        self.add_log(
            "info",
            &format!(
                "Queue: starting '{}' ({})…",
                entry.title,
                if entry.episodes == "*" {
                    "all episodes".to_string()
                } else {
                    format!("episodes {}", entry.episodes)
                }
            ),
        )
        .await;

        if let Err(e) = self
            .start_internal(entry.to_spec_value(), client, true)
            .await
        {
            {
                let mut q = self.queue.lock().await;
                if let Some(i) = q.iter().position(|e| e.id == id) {
                    if e.contains("already running") {
                        // A manual run raced us — retry once the engine frees up.
                        q[i].status = "queued".to_string();
                    } else {
                        q[i].status = "failed".to_string();
                        q[i].error = e.clone();
                    }
                }
            }
            self.queue_persist().await;
            self.add_log(
                "error",
                &format!("Queue: could not start '{}': {}", entry.title, e),
            )
            .await;
        }
    }

    /// Set status of a specific episode in a queue entry.
    pub async fn queue_ep_set_status(
        &self,
        queue_id: u64,
        ep_id: &str,
        status: &str,
    ) -> Result<(), String> {
        let (is_running, active_slug, active_cur_ep, cur_pct, cur_size) = {
            let st = self.state.lock().await;
            (
                st.running,
                st.anime.slug.clone(),
                st.episodes.current.clone(),
                st.progress.percent.unwrap_or(0.0),
                st.progress.size.clone().unwrap_or_default(),
            )
        };

        let (is_active_ep, entry_slug, has_remaining_queued, has_other_queued) = {
            let mut q = self.queue.lock().await;
            let entry = q
                .iter_mut()
                .find(|e| e.id == queue_id)
                .ok_or_else(|| format!("Queue entry {} not found.", queue_id))?;
            let is_active_entry =
                is_running && entry.slug == active_slug && entry.status == "downloading";
            let entry_slug = entry.slug.clone();

            let item = entry
                .episode_items
                .iter_mut()
                .find(|i| i.ep_id == ep_id)
                .ok_or_else(|| {
                    format!("Episode {} not found in queue entry {}.", ep_id, queue_id)
                })?;

            let is_active_ep = is_active_entry
                && (item.status == "downloading" || active_cur_ep.as_deref() == Some(ep_id));

            // A finished episode can never be paused (it would turn a completed
            // download back into a pending one).
            if status == "paused" && (item.status == "done" || item.status == "skipped") {
                return Err(format!("Episode {} is already completed.", ep_id));
            }
            item.status = status.to_string();
            if status == "queued" {
                item.error.clear();
            } else if status == "paused" {
                item.speed.clear();
                item.eta.clear();
                if is_active_ep && active_cur_ep.as_deref() == Some(ep_id) {
                    if cur_pct > item.percent {
                        item.percent = cur_pct;
                    }
                    if !cur_size.is_empty() {
                        item.size = cur_size.clone();
                    }
                }
            }

            let has_queued = entry.episode_items.iter().any(|i| i.status == "queued");
            let has_downloading = entry
                .episode_items
                .iter()
                .any(|i| i.status == "downloading");
            if is_active_entry {
                if status == "paused" && !has_queued && !has_downloading {
                    // Nothing queued and nothing downloading in the active anime: pause the
                    // anime so the next queued anime starts. (If a different episode is
                    // still downloading, the anime stays active until it finishes.)
                    entry.status = "paused".to_string();
                }
            } else if status == "queued" {
                entry.status = "queued".to_string();
                entry.error.clear();
            } else {
                let all_incomplete_paused = entry
                    .episode_items
                    .iter()
                    .filter(|i| i.status != "done" && i.status != "skipped")
                    .all(|i| i.status == "paused" || i.status == "failed");
                if all_incomplete_paused {
                    entry.status = "paused".to_string();
                }
            }
            let has_other = q.iter().any(|e| {
                e.id != queue_id
                    && e.status == "queued"
                    && (e.episode_items.is_empty()
                        || e.episode_items.iter().any(|i| i.status == "queued"))
            });
            (is_active_ep, entry_slug, has_queued, has_other)
        };

        if status == "queued" {
            // Unpausing an episode indicates intent to resume downloading
            self.cancelled_eps
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|(s, e)| !(s == &entry_slug && e == ep_id));
            {
                let mut st = self.state.lock().await;
                st.paused = false;
                if !st.running {
                    st.stopped = false;
                    self.stop_signal.store(false, Ordering::Relaxed);
                    self.job_pause_signal.store(false, Ordering::Relaxed);
                    self.ep_cancel_signal.store(false, Ordering::Relaxed);
                } else if self.stop_signal.load(Ordering::Relaxed) {
                    self.suppress_hold_on_stop.store(true, Ordering::Relaxed);
                }
            }
            self.queue_hold.store(false, Ordering::Relaxed);
            self.queue_failures.store(0, Ordering::Relaxed);
        }
        if is_active_ep && status == "paused" {
            self.cancelled_eps
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert((entry_slug, ep_id.to_string()));
            {
                let mut st = self.state.lock().await;
                if st.episodes.current.as_deref() == Some(ep_id) {
                    st.episodes.current = None;
                    st.progress = ProgressState::default();
                }
                if !has_remaining_queued
                    && !has_other_queued
                    && !self.queue_hold.load(Ordering::Relaxed)
                {
                    st.paused = true;
                }
            }
            if !has_remaining_queued {
                self.job_pause_signal.store(true, Ordering::Relaxed);
            }
            self.cancel_current_ep();
            self.pump_notify.notify_one();
            self.queue_persist().await;
            self.add_log(
                "info",
                &if has_remaining_queued {
                    format!("Paused episode {} — starting next queued episode.", ep_id)
                } else if has_other_queued {
                    format!(
                        "Paused episode {} (no queued episodes left) — starting next queued anime.",
                        ep_id
                    )
                } else {
                    format!("Paused episode {}.", ep_id)
                },
            )
            .await;
        } else if status == "queued" {
            self.pump_notify.notify_one();
            self.queue_persist().await;
        } else {
            self.queue_persist().await;
        }
        Ok(())
    }

    /// Set status of all non-finished episodes in a queue entry.
    pub async fn queue_group_set_status(&self, queue_id: u64, status: &str) -> Result<(), String> {
        let (is_running, active_slug, cur_ep, cur_pct, cur_size) = {
            let st = self.state.lock().await;
            (
                st.running,
                st.anime.slug.clone(),
                st.episodes.current.clone(),
                st.progress.percent.unwrap_or(0.0),
                st.progress.size.clone().unwrap_or_default(),
            )
        };

        let (was_active, entry_slug, has_other_queued) = {
            let mut q = self.queue.lock().await;
            let entry = q
                .iter_mut()
                .find(|e| e.id == queue_id)
                .ok_or_else(|| format!("Queue entry {} not found.", queue_id))?;
            let entry_slug = entry.slug.clone();
            let is_active_entry =
                entry.status == "downloading" || (is_running && entry.slug == active_slug);
            for item in &mut entry.episode_items {
                if item.status != "done"
                    && item.status != "skipped"
                    && (status == "queued" || item.status != "failed")
                {
                    item.status = status.to_string();
                    if status == "queued" {
                        item.error.clear();
                    } else if status == "paused" {
                        item.speed.clear();
                        item.eta.clear();
                        if is_active_entry && cur_ep.as_deref() == Some(item.ep_id.as_str()) {
                            if cur_pct > item.percent {
                                item.percent = cur_pct;
                            }
                            if !cur_size.is_empty() {
                                item.size = cur_size.clone();
                            }
                        }
                    }
                }
            }
            // Resuming an anime that is already actively downloading must not demote
            // it to "queued" (that would hide its live progress and confuse the pump).
            let keep_downloading = status == "queued"
                && is_running
                && entry.slug == active_slug
                && entry.status == "downloading";
            if !keep_downloading {
                entry.status = status.to_string();
            }
            if status == "queued" {
                entry.error.clear();
            }
            let has_other = q.iter().any(|e| {
                e.id != queue_id
                    && e.status == "queued"
                    && (e.episode_items.is_empty()
                        || e.episode_items.iter().any(|i| i.status == "queued"))
            });
            (is_active_entry, entry_slug, has_other)
        };

        if status == "queued" {
            self.cancelled_eps
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|(s, _)| s != &entry_slug);
            {
                let mut st = self.state.lock().await;
                st.paused = false;
                if !st.running {
                    st.stopped = false;
                    self.stop_signal.store(false, Ordering::Relaxed);
                    self.job_pause_signal.store(false, Ordering::Relaxed);
                    self.ep_cancel_signal.store(false, Ordering::Relaxed);
                } else if self.stop_signal.load(Ordering::Relaxed) {
                    self.suppress_hold_on_stop.store(true, Ordering::Relaxed);
                }
            }
            self.queue_hold.store(false, Ordering::Relaxed);
            self.queue_failures.store(0, Ordering::Relaxed);
        }
        if was_active && status == "paused" {
            {
                let mut st = self.state.lock().await;
                if st.anime.slug == active_slug {
                    st.episodes.current = None;
                    st.progress = ProgressState::default();
                }
                if !has_other_queued && !self.queue_hold.load(Ordering::Relaxed) {
                    st.paused = true;
                }
            }
            self.job_pause_signal.store(true, Ordering::Relaxed);
            self.cancel_current_ep();
            self.pump_notify.notify_one();
            self.queue_persist().await;
            self.add_log(
                "info",
                if has_other_queued {
                    "Anime paused — starting next queued anime."
                } else {
                    "Anime paused."
                },
            )
            .await;
        } else if status == "queued" {
            self.pump_notify.notify_one();
            self.queue_persist().await;
        } else {
            self.queue_persist().await;
        }
        Ok(())
    }

    /// Remove a specific episode from a queue entry.
    pub async fn queue_ep_remove(&self, queue_id: u64, ep_id: &str) -> Result<(), String> {
        let (is_running, active_slug, cur_ep) = {
            let st = self.state.lock().await;
            (
                st.running,
                st.anime.slug.clone(),
                st.episodes.current.clone(),
            )
        };

        let (is_active_ep, entry_slug, pause_job) = {
            let mut q = self.queue.lock().await;
            let pos = q
                .iter()
                .position(|e| e.id == queue_id)
                .ok_or_else(|| format!("Queue entry {} not found.", queue_id))?;
            let was_downloading = q[pos]
                .episode_items
                .iter()
                .any(|i| i.ep_id == ep_id && i.status == "downloading");
            let before = q[pos].episode_items.len();
            q[pos].episode_items.retain(|i| i.ep_id != ep_id);
            if q[pos].episode_items.len() == before {
                return Err(format!(
                    "Episode {} not found in queue entry {}.",
                    ep_id, queue_id
                ));
            }
            let entry_slug = q[pos].slug.clone();
            let is_active_entry =
                is_running && q[pos].slug == active_slug && q[pos].status == "downloading";
            let active_ep =
                is_active_entry && (was_downloading || cur_ep.as_deref() == Some(ep_id));
            let has_queued = q[pos].episode_items.iter().any(|i| i.status == "queued");
            let has_downloading = q[pos]
                .episode_items
                .iter()
                .any(|i| i.status == "downloading");

            if !is_active_entry {
                if q[pos].episode_items.is_empty()
                    || q[pos]
                        .episode_items
                        .iter()
                        .all(|i| i.status == "done" || i.status == "skipped")
                {
                    q.remove(pos);
                } else if !has_queued && q[pos].episode_items.iter().all(|i| i.status != "failed") {
                    q[pos].status = "paused".to_string();
                }
            } else if active_ep
                && !has_queued
                && !has_downloading
                && q[pos].episode_items.iter().any(|i| i.status == "paused")
            {
                q[pos].status = "paused".to_string();
            }

            // Only force the whole job to pause when paused episodes remain. If the removed
            // episode was the last unfinished one, let the job end naturally so the pump
            // drops the finished entry instead of leaving an empty "paused" shell behind.
            let pause_job = active_ep
                && !has_queued
                && !has_downloading
                && q[pos].episode_items.iter().any(|i| i.status == "paused");
            (active_ep, entry_slug, pause_job)
        };
        self.queue_persist().await;

        let slug_for_cleanup = entry_slug.clone();
        let ep_for_cleanup = ep_id.to_string();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(move || {
                if is_active_ep {
                    std::thread::sleep(Duration::from_millis(250));
                }
                for is_dub in [false, true] {
                    let key = format!("{}:{}:{}", slug_for_cleanup, ep_for_cleanup, is_dub);
                    crate::hls::cleanup_fragment_cache_for_key(&key);
                }
            });
        }

        if is_active_ep {
            self.cancelled_eps
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert((entry_slug, ep_id.to_string()));
            {
                let mut st = self.state.lock().await;
                if st.episodes.current.as_deref() == Some(ep_id) {
                    st.episodes.current = None;
                    st.progress = ProgressState::default();
                }
            }
            if pause_job {
                self.job_pause_signal.store(true, Ordering::Relaxed);
            }
            self.cancel_current_ep();
            self.pump_notify.notify_one();
            self.add_log(
                "info",
                &format!(
                    "Removed active episode {} — starting next queued episode.",
                    ep_id
                ),
            )
            .await;
        }
        Ok(())
    }

    /// Move episode up in its group's priority (swap with the previous non-done item).
    pub async fn queue_ep_move_up(&self, queue_id: u64, ep_id: &str) -> Result<(), String> {
        {
            let mut q = self.queue.lock().await;
            let entry = q
                .iter_mut()
                .find(|e| e.id == queue_id)
                .ok_or_else(|| format!("Queue entry {} not found.", queue_id))?;
            let pos = entry
                .episode_items
                .iter()
                .position(|i| i.ep_id == ep_id)
                .ok_or_else(|| {
                    format!("Episode {} not found in queue entry {}.", ep_id, queue_id)
                })?;
            if pos == 0 {
                return Err(format!("Episode {} is already at the top.", ep_id));
            }
            let mut target_pos = None;
            for i in (0..pos).rev() {
                let st = entry.episode_items[i].status.as_str();
                if st == "queued" || st == "paused" {
                    target_pos = Some(i);
                    break;
                }
            }
            if let Some(prev) = target_pos {
                entry.episode_items.swap(prev, pos);
                if entry.episodes != "*" {
                    entry.episodes = entry
                        .episode_items
                        .iter()
                        .map(|i| i.ep_id.as_str())
                        .collect::<Vec<_>>()
                        .join(",");
                }
            } else {
                return Err(format!(
                    "Episode {} is already at the highest active priority.",
                    ep_id
                ));
            }
        }
        self.queue_persist().await;
        Ok(())
    }
}

/// What the queue pump should do on a given tick. Pure so it is unit-testable.
#[derive(Debug, Clone, PartialEq)]
enum PumpDecision {
    Idle,
    /// A manually stopped job finished while queued entries remain pending.
    HoldAfterStop,
    /// A queue-launched job was manually stopped: back to the front, hold.
    Requeue {
        id: u64,
    },
    /// A queue-launched job finished its unpaused episodes while remaining are paused:
    /// requeue without hold so the next queued anime can start immediately.
    RequeueIncomplete {
        id: u64,
    },
    /// A queue-launched job succeeded: drop it and proceed.
    DropDone {
        id: u64,
    },
    /// A queue-launched job failed: mark it (breaker handled by the caller).
    MarkFailed {
        id: u64,
    },
    /// A "downloading" mark lost its job (e.g. app restart): back to queued.
    RevertStale {
        id: u64,
    },
    /// Start the next queued entry.
    Start {
        id: u64,
    },
}

fn pump_decision(
    running: bool,
    stopped: bool,
    exit_code: Option<i32>,
    job_slug: &str,
    hold: bool,
    entries: &[QueueEntry],
) -> PumpDecision {
    if running {
        return PumpDecision::Idle;
    }
    if let Some(entry) = entries.iter().find(|e| e.status == "downloading") {
        if entry.slug == job_slug && exit_code.is_some() {
            if stopped {
                return PumpDecision::Requeue { id: entry.id };
            }
            let has_queued = entry.episode_items.iter().any(|i| i.status == "queued");
            let has_paused = entry.episode_items.iter().any(|i| i.status == "paused");
            let has_failed = entry.episode_items.iter().any(|i| i.status == "failed");
            if exit_code == Some(0) {
                if has_queued || has_paused {
                    return PumpDecision::RequeueIncomplete { id: entry.id };
                }
                if has_failed {
                    return PumpDecision::MarkFailed { id: entry.id };
                }
                return PumpDecision::DropDone { id: entry.id };
            }
            if has_queued || has_paused {
                return PumpDecision::RequeueIncomplete { id: entry.id };
            }
            return PumpDecision::MarkFailed { id: entry.id };
        }
        // Marked entry whose job is gone (restart / race): requeue it.
        return PumpDecision::RevertStale { id: entry.id };
    }
    if stopped && exit_code.is_some() && !hold && entries.iter().any(|e| e.status == "queued") {
        return PumpDecision::HoldAfterStop;
    }
    if hold {
        return PumpDecision::Idle;
    }
    match entries.iter().find(|e| {
        e.status == "queued"
            && (e.episode_items.is_empty() || e.episode_items.iter().any(|i| i.status == "queued"))
    }) {
        Some(entry) => PumpDecision::Start { id: entry.id },
        None => PumpDecision::Idle,
    }
}

fn parse_episode_spec(spec: &str) -> Vec<String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return vec!["*".to_string()];
    }
    trimmed
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Parse an episode spec string (e.g. "1,2,3,5-8") into individual episode
/// number strings. Returns an empty vec when the spec is "*" (lazy population).
fn build_episode_items(episodes: &str) -> Vec<EpisodeItem> {
    let trimmed = episodes.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return Vec::new();
    }
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    for part in trimmed.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if let Some((start_str, end_str)) = part.split_once('-') {
            if let (Ok(start), Ok(end)) = (
                start_str.trim().parse::<u32>(),
                end_str.trim().parse::<u32>(),
            ) {
                if end >= start && end - start <= MAX_EPISODE_RANGE {
                    for n in start..=end {
                        let ep_id = n.to_string();
                        if seen.insert(ep_id.clone()) {
                            items.push(EpisodeItem {
                                ep_id,
                                label: format!("EP {:02}", n),
                                status: "queued".to_string(),
                                percent: 0.0,
                                speed: String::new(),
                                eta: String::new(),
                                size: String::new(),
                                error: String::new(),
                            });
                        }
                    }
                    continue;
                }
            }
        }
        // Single episode (possibly non-integer like "2.5")
        let ep_id = part.to_string();
        if seen.insert(ep_id.clone()) {
            let label = if let Ok(n) = part.parse::<u32>() {
                format!("EP {:02}", n)
            } else {
                format!("EP {}", part)
            };
            items.push(EpisodeItem {
                ep_id,
                label,
                status: "queued".to_string(),
                percent: 0.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            });
        }
    }
    items
}

fn audio_matches_pref(ep_audio: &str, audio_pref: &str) -> bool {
    let pref = audio_pref.trim().to_lowercase();
    if pref.is_empty() {
        return true;
    }
    let a = ep_audio.trim().to_lowercase();
    if pref == "eng" || pref == "dub" {
        a == "eng" || a == "dub"
    } else if pref == "jpn" || pref == "sub" {
        a == "jpn" || a == "sub" || a.is_empty()
    } else {
        a == pref
    }
}

fn build_or_cached_episode_items(episodes: &str, audio: &str, slug: &str) -> Vec<EpisodeItem> {
    let mut items = build_episode_items(episodes);
    if items.is_empty() {
        let cached = api::load_release_cache(slug);
        if !cached.is_empty() {
            let cat_title = api::title_for_slug(slug).to_lowercase();
            let is_dub = cat_title.contains("(dub)")
                || cat_title.contains("[dub]")
                || cat_title.ends_with(" dub")
                || cat_title.contains(" dub ");
            let pref_audio = if audio.trim().is_empty() && is_dub {
                "eng"
            } else {
                audio
            };
            let filtered = api::filter_episodes_by_audio(&cached, pref_audio);
            let source_items = if filtered.is_empty() { cached } else { filtered };
            let mut seen = std::collections::HashSet::new();
            for item in source_items {
                let ep_str = match &item.episode {
                    serde_json::Value::Number(n) => n.to_string(),
                    serde_json::Value::String(s) => s.clone(),
                    _ => continue,
                };
                if seen.insert(ep_str.clone()) {
                    let label = if let Ok(n) = ep_str.parse::<u32>() {
                        format!("EP {:02}", n)
                    } else {
                        format!("EP {}", ep_str)
                    };
                    items.push(EpisodeItem {
                        ep_id: ep_str,
                        label,
                        status: "queued".to_string(),
                        percent: 0.0,
                        speed: String::new(),
                        eta: String::new(),
                        size: String::new(),
                        error: String::new(),
                    });
                }
            }
        }
    }
    items
}

/// Slugs are UUID-like identifiers. Reject anything that could be injected
/// into URLs, catalog lines, or filesystem paths.
fn valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 128
        && slug
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

const RESERVED_FOLDER_NAMES: &[&str] = &[
    "app",
    "static",
    "tests",
    "cache",
    ".git",
    ".zcode",
    "__pycache__",
    ".uv",
    "src",
    "src-tauri",
    "target",
    "tools",
    "anime.list",
    "config.json",
    "config.json.bak",
    "config.json.tmp",
    "cargo.toml",
    "cargo.lock",
    "readme.md",
];

fn is_forbidden_fs_char(c: char) -> bool {
    matches!(
        c,
        '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
    ) || c.is_control()
}

fn clean_component(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| if is_forbidden_fs_char(c) { ' ' } else { c })
        .collect();
    cleaned
        .split_whitespace()
        .filter(|part| *part != "." && *part != "..")
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches('.')
        .trim()
        .to_string()
}

fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim();
    matches!(
        stem.to_ascii_lowercase().as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    )
}

/// Build a single, safe directory name for an anime title. The result never
/// contains separators and cannot escape the download root or collide with
/// application folders in a project checkout or Windows reserved device names.
fn sanitize_folder_name(title: &str, fallback: &str) -> String {
    let fallback = {
        let cleaned = clean_component(fallback);
        if cleaned.is_empty() || is_windows_reserved_device_name(&cleaned) {
            "anime".to_string()
        } else {
            cleaned
        }
    };

    let cleaned = clean_component(title);
    let mut name = if cleaned.is_empty() {
        fallback.clone()
    } else {
        cleaned
    };

    let lower = name.to_lowercase();
    if RESERVED_FOLDER_NAMES.contains(&lower.as_str()) || is_windows_reserved_device_name(&name) {
        name = format!("{} (anime)", fallback);
    }

    let name: String = name.chars().take(120).collect();
    let name = name.trim().trim_end_matches('.').trim().to_string();
    if name.is_empty() {
        fallback.chars().take(120).collect()
    } else {
        name
    }
}

/// Keep an episode label usable as `"<label>.mp4"` without allowing path
/// separators or hidden-file names.
fn sanitize_episode_label(label: &str) -> String {
    let cleaned = label
        .chars()
        .map(|c| if is_forbidden_fs_char(c) { '_' } else { c })
        .collect::<String>();
    let cleaned = cleaned.trim().trim_matches('.').trim();
    if cleaned.is_empty() {
        "episode".to_string()
    } else {
        cleaned.chars().take(80).collect()
    }
}

/// Generate destination filename differentiated by audio track so Sub and Dub
/// versions of an episode can coexist in the same directory without collision.
pub(crate) fn episode_filename(ep_num: &str, is_dub: bool) -> String {
    let clean = sanitize_episode_label(ep_num);
    if is_dub {
        format!("{} (Dub).mp4", clean)
    } else {
        format!("{}.mp4", clean)
    }
}

/// All parameters for a single download job, passed as one value to
/// [`RunnerHelper::run_job`] to avoid an overlong argument list.
struct JobSpec {
    client: HttpClient,
    slug: String,
    anime_title: String,
    requested_episodes: Vec<String>,
    resolution: String,
    audio: String,
    replace: bool,
    list_only: bool,
    fragments: usize,
    concurrent_episodes: usize,
    anime_dir: PathBuf,
    app_ext_dir: PathBuf,
    storage_warning: Option<String>,
    cfg: AppConfig,
}

fn spawn_cleanup_entry_cache(entry: QueueEntry, delay_for_cancel: bool) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn_blocking(move || {
        if delay_for_cancel {
            std::thread::sleep(Duration::from_millis(250));
        }
        for item in &entry.episode_items {
            if item.status != "done" && item.status != "skipped" {
                for is_dub in [false, true] {
                    let key = format!("{}:{}:{}", entry.slug, item.ep_id, is_dub);
                    crate::hls::cleanup_fragment_cache_for_key(&key);
                }
            }
        }
    });
}

async fn persist_queue_snapshot(
    queue: &Arc<Mutex<Vec<QueueEntry>>>,
    queue_hold: &Arc<AtomicBool>,
    queue_next_id: &Arc<AtomicU64>,
    persist_lock: &Arc<tokio::sync::Mutex<()>>,
) {
    let entries = queue.lock().await.clone();
    let file = QueueFile {
        version: 1,
        hold: queue_hold.load(Ordering::Relaxed),
        next_id: queue_next_id.load(Ordering::Relaxed),
        entries,
    };
    let path = queue_file_path();
    let _guard = persist_lock.lock().await;
    match tokio::task::spawn_blocking(move || save_queue_file(&path, &file)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => eprintln!("[Queue] Failed to save queue.json: {}", e),
        Err(e) => eprintln!("[Queue] Queue persist task failed: {}", e),
    }
}

struct RunGuard {
    state: Arc<Mutex<JobState>>,
    pump_notify: Arc<tokio::sync::Notify>,
    state_rev: Arc<AtomicU64>,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        let state = self.state.clone();
        let pump_notify = self.pump_notify.clone();
        let state_rev = self.state_rev.clone();
        tokio::spawn(async move {
            let mut st = state.lock().await;
            st.running = false;
            st.episodes.current = None;
            if st.finished_at.is_none() {
                st.finished_at = Some(chrono::Utc::now().timestamp_millis() as f64 / 1000.0);
            }
            drop(st);
            state_rev.fetch_add(1, Ordering::Relaxed);
            pump_notify.notify_one();
        });
    }
}

#[derive(Clone)]
struct RunnerHelper {
    state: Arc<Mutex<JobState>>,
    queue: Arc<Mutex<Vec<QueueEntry>>>,
    queue_hold: Arc<AtomicBool>,
    queue_next_id: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
    pause: Arc<AtomicBool>,
    ep_cancel: Arc<AtomicBool>,
    cancelled_eps: Arc<std::sync::Mutex<HashSet<(String, String)>>>,
    job_pause: Arc<AtomicBool>,
    suppress_hold_on_stop: Arc<AtomicBool>,
    pause_notify: Arc<tokio::sync::Notify>,
    pump_notify: Arc<tokio::sync::Notify>,
    seq: Arc<AtomicU64>,
    state_rev: Arc<AtomicU64>,
    event_tx: broadcast::Sender<String>,
    logs: Arc<Mutex<VecDeque<LogEntry>>>,
    persist_lock: Arc<tokio::sync::Mutex<()>>,
}

struct DownloadSlotGuard {
    active: Arc<std::sync::atomic::AtomicUsize>,
    notify: Arc<tokio::sync::Notify>,
}

impl Drop for DownloadSlotGuard {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
        // notify_one stores a permit when no waiter is registered yet, so a
        // wakeup between the consumer's state check and its select! is not lost.
        self.notify.notify_one();
    }
}

/// One concurrent-download slot that can be released early (once the
/// fragments are on disk, so the next episode may start downloading while this
/// one remuxes) and re-acquired when a retry hits the network again.
struct DownloadSlot {
    active: Arc<std::sync::atomic::AtomicUsize>,
    notify: Arc<tokio::sync::Notify>,
    limit: usize,
    guard: std::sync::Mutex<Option<DownloadSlotGuard>>,
}

impl DownloadSlot {
    /// Wraps an already-counted slot (the caller increments `active`).
    fn new(
        active: Arc<std::sync::atomic::AtomicUsize>,
        notify: Arc<tokio::sync::Notify>,
        limit: usize,
    ) -> Self {
        Self {
            guard: std::sync::Mutex::new(Some(DownloadSlotGuard {
                active: active.clone(),
                notify: notify.clone(),
            })),
            active,
            notify,
            limit,
        }
    }

    fn release(&self) {
        if let Ok(mut guard) = self.guard.lock() {
            let _ = guard.take();
        }
    }

    fn is_held(&self) -> bool {
        self.guard
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(true)
    }

    /// Waits for a free slot, then holds it until the next `release`.
    async fn acquire(&self) {
        loop {
            // Register interest before re-reading the counter so a release
            // between the check and the await is not lost.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            let cur = self.active.load(Ordering::Acquire);
            if cur < self.limit {
                if self
                    .active
                    .compare_exchange(cur, cur + 1, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
                {
                    if let Ok(mut guard) = self.guard.lock() {
                        *guard = Some(DownloadSlotGuard {
                            active: self.active.clone(),
                            notify: self.notify.clone(),
                        });
                    }
                    return;
                }
                continue;
            }
            notified.await;
        }
    }
}

impl RunnerHelper {
    #[inline]
    fn bump_state_rev(&self) {
        self.state_rev.fetch_add(1, Ordering::Relaxed);
    }

    fn spawn_progress_relay(
        &self,
        slug: String,
        ep_num: String,
        speed_tracker: Arc<EpisodeSpeedTracker>,
    ) -> (
        tokio::task::JoinHandle<()>,
        impl Fn(ProgressUpdate) + Send + Sync + Clone,
    ) {
        let state = self.state.clone();
        let queue = self.queue.clone();
        let state_rev = self.state_rev.clone();
        let max_pct_bits = Arc::new(AtomicU64::new(0));
        let latest: Arc<std::sync::Mutex<Option<(f64, ProgressUpdate)>>> =
            Arc::new(std::sync::Mutex::new(None));
        let notify = Arc::new(tokio::sync::Notify::new());

        let task_latest = latest.clone();
        let task_notify = notify.clone();
        let task = tokio::spawn(async move {
            loop {
                task_notify.notified().await;
                let item = task_latest.lock().unwrap_or_else(|e| e.into_inner()).take();
                if let Some((monotonic_pct, update)) = item {
                    let mut updated = false;
                    // Strict lock discipline: update `state` first and drop it before acquiring `queue`.
                    {
                        let mut st = state.lock().await;
                        if st.running && st.episodes.current.as_deref() == Some(ep_num.as_str()) {
                            st.progress.percent = Some(monotonic_pct);
                            st.progress.size = Some(update.size_str.clone());
                            st.progress.speed = Some(update.speed_str.clone());
                            st.progress.eta = Some(update.eta_str.clone());
                            st.progress.file = Some(update.file_name.clone());
                            updated = true;
                        }
                    }
                    {
                        let mut q = queue.lock().await;
                        if let Some(entry) = q
                            .iter_mut()
                            .find(|e| e.slug == slug && e.status == "downloading")
                        {
                            if let Some(ep_item) =
                                entry.episode_items.iter_mut().find(|i| i.ep_id == ep_num)
                            {
                                if ep_item.status == "downloading" {
                                    if monotonic_pct > ep_item.percent {
                                        ep_item.percent = monotonic_pct;
                                    }
                                    ep_item.size = update.size_str;
                                    ep_item.speed = update.speed_str;
                                    ep_item.eta = update.eta_str;
                                    updated = true;
                                }
                            }
                        }
                    }
                    if updated {
                        state_rev.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        });

        let cb = move |update: ProgressUpdate| {
            speed_tracker.record(update.speed_bps, update.percent);
            let new_pct = update.percent;
            let mut prev_bits = max_pct_bits.load(Ordering::Relaxed);
            while new_pct > f64::from_bits(prev_bits) {
                match max_pct_bits.compare_exchange_weak(
                    prev_bits,
                    new_pct.to_bits(),
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                ) {
                    Ok(_) => break,
                    Err(b) => prev_bits = b,
                }
            }
            let monotonic_pct = f64::from_bits(max_pct_bits.load(Ordering::Relaxed));
            *latest.lock().unwrap_or_else(|e| e.into_inner()) = Some((monotonic_pct, update));
            notify.notify_one();
        };

        (task, cb)
    }

    async fn queue_persist(&self) {
        self.bump_state_rev();
        persist_queue_snapshot(
            &self.queue,
            &self.queue_hold,
            &self.queue_next_id,
            &self.persist_lock,
        )
        .await;
    }
    async fn log(&self, level: &str, text: &str) {
        let next_seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let entry = LogEntry {
            seq: next_seq,
            time: chrono::Utc::now().timestamp_millis() as f64 / 1000.0,
            level: level.to_string(),
            text: text.to_string(),
        };

        {
            let mut logs_guard = self.logs.lock().await;
            if logs_guard.len() >= MAX_LOGS {
                logs_guard.pop_front();
            }
            logs_guard.push_back(entry.clone());
        }

        let _ = self
            .event_tx
            .send(serde_json::to_string(&entry).unwrap_or_default());
    }

    async fn wait_job_cancelled(&self) {
        loop {
            if self.stop.load(Ordering::Relaxed) || self.job_pause.load(Ordering::Relaxed) {
                return;
            }
            tokio::select! {
                _ = self.pause_notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    }

    fn is_this_ep_cancelled(&self, slug: &str, ep_num: &str, single_ep_mode: bool) -> bool {
        if single_ep_mode && self.ep_cancel.load(Ordering::Relaxed) {
            return true;
        }
        let guard = self.cancelled_eps.lock().unwrap_or_else(|e| e.into_inner());
        guard.iter().any(|(s, e)| s == slug && e == ep_num)
    }

    fn take_this_ep_cancelled(&self, slug: &str, ep_num: &str, single_ep_mode: bool) -> bool {
        let matched = {
            let mut guard = self.cancelled_eps.lock().unwrap_or_else(|e| e.into_inner());
            let prev_len = guard.len();
            guard.retain(|(s, e)| !(s == slug && e == ep_num));
            guard.len() < prev_len
        };
        if single_ep_mode {
            self.ep_cancel.swap(false, Ordering::Relaxed) || matched
        } else {
            if matched {
                self.ep_cancel.store(false, Ordering::Relaxed);
            }
            matched
        }
    }

    async fn wait_ep_cancelled_for(&self, slug: &str, ep_num: &str, single_ep_mode: bool) {
        loop {
            if self.stop.load(Ordering::Relaxed)
                || self.job_pause.load(Ordering::Relaxed)
                || self.is_this_ep_cancelled(slug, ep_num, single_ep_mode)
            {
                return;
            }
            tokio::select! {
                _ = self.pause_notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    }

    fn spawn_ep_stop_watcher_for(
        &self,
        this_ep_stop: Arc<AtomicBool>,
        slug: String,
        ep_num: String,
        single_ep_mode: bool,
    ) -> tokio::task::JoinHandle<()> {
        let watcher_stop = self.stop.clone();
        let watcher_ep_cancel = self.ep_cancel.clone();
        let watcher_cancelled_eps = self.cancelled_eps.clone();
        let watcher_job_pause = self.job_pause.clone();
        let notify = self.pause_notify.clone();
        tokio::spawn(async move {
            while !this_ep_stop.load(Ordering::Relaxed) {
                let per_ep = {
                    let g = watcher_cancelled_eps
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    g.iter().any(|(s, e)| s == &slug && e == &ep_num)
                };
                if watcher_stop.load(Ordering::Relaxed)
                    || watcher_job_pause.load(Ordering::Relaxed)
                    || per_ep
                    || (single_ep_mode && watcher_ep_cancel.load(Ordering::Relaxed))
                {
                    this_ep_stop.store(true, Ordering::Relaxed);
                    notify.notify_waiters();
                    break;
                }
                tokio::select! {
                    _ = notify.notified() => {}
                    _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                }
            }
        })
    }

    async fn handle_ep_paused(&self, slug: &str, ep_num: &str) {
        let (cur_pct, cur_size) = {
            let mut st = self.state.lock().await;
            let pct = st.progress.percent.unwrap_or(0.0);
            let sz = st.progress.size.clone().unwrap_or_default();
            if st.episodes.current.as_deref() == Some(ep_num) {
                st.episodes.current = None;
                st.progress = ProgressState::default();
            }
            (pct, sz)
        };
        {
            let mut q = self.queue.lock().await;
            if let Some(entry) = q.iter_mut().find(|e| e.slug == slug) {
                let fallback_status = if entry.status == "queued" {
                    "queued"
                } else {
                    "paused"
                };
                if let Some(item) = entry.episode_items.iter_mut().find(|i| i.ep_id == ep_num) {
                    if item.status == "downloading" {
                        item.status = fallback_status.to_string();
                    }
                    if item.status == "paused" || item.status == "queued" {
                        if cur_pct > item.percent {
                            item.percent = cur_pct;
                        }
                        if !cur_size.is_empty() {
                            item.size = cur_size;
                        }
                        item.speed.clear();
                        item.eta.clear();
                    }
                }
            }
        }
        self.queue_persist().await;
    }

    async fn pause_for_cloudflare(
        &self,
        slug: &str,
        anime_title: &str,
        ep_num: Option<&str>,
        error: &str,
    ) {
        let msg = if let Some(ep) = ep_num {
            format!(
                "Episode {}: Cloudflare verification required. Pausing downloads — tap 'Solve Cloudflare' in the top bar to continue.",
                ep
            )
        } else {
            format!(
                "Cloudflare verification required for '{}'. Pausing downloads — tap 'Solve Cloudflare' in the top bar to continue.",
                anime_title
            )
        };
        self.log("warn", &msg).await;
        {
            let mut st = self.state.lock().await;
            st.paused = false;
            st.episodes.current = None;
            st.progress = ProgressState::default();
        }
        {
            let mut q = self.queue.lock().await;
            if let Some(entry) = q.iter_mut().find(|e| e.slug == slug) {
                entry.status = "paused".to_string();
                entry.error = error.to_string();
                if let Some(ep) = ep_num {
                    if let Some(item) = entry.episode_items.iter_mut().find(|i| i.ep_id == ep) {
                        item.status = "paused".to_string();
                        item.error = error.to_string();
                        item.speed.clear();
                        item.eta.clear();
                    }
                }
            }
        }
        self.job_pause.store(true, Ordering::Relaxed);
        self.queue_hold.store(true, Ordering::Relaxed);
        self.pause_notify.notify_waiters();
        self.queue_persist().await;
    }

    async fn pause_for_consecutive_failures(&self, slug: &str, anime_title: &str, count: u32) {
        let err_msg = format!(
            "Paused after {} consecutive episode failures — tap Resume when connection recovers.",
            count
        );
        self.log("warn", &format!("'{}': {}", anime_title, err_msg))
            .await;
        {
            let mut st = self.state.lock().await;
            st.paused = false;
            st.episodes.current = None;
            st.progress = ProgressState::default();
        }
        {
            let mut q = self.queue.lock().await;
            if let Some(entry) = q.iter_mut().find(|e| e.slug == slug) {
                entry.status = "paused".to_string();
                entry.error = err_msg;
            }
        }
        self.job_pause.store(true, Ordering::Relaxed);
        self.queue_hold.store(true, Ordering::Relaxed);
        self.pause_notify.notify_waiters();
        self.queue_persist().await;
    }
}

type EpPrefetchHandle = tokio::task::JoinHandle<Option<(Vec<PlaySource>, PlaySource, String)>>;

struct EpisodeSpeedTracker {
    started_at: std::time::Instant,
    first_transfer_ms: AtomicU64,
    last_transfer_ms: AtomicU64,
    peak_bps: AtomicU64,
    low_bps: AtomicU64,
}

impl EpisodeSpeedTracker {
    fn new() -> Self {
        Self {
            started_at: std::time::Instant::now(),
            first_transfer_ms: AtomicU64::new(u64::MAX),
            last_transfer_ms: AtomicU64::new(0),
            peak_bps: AtomicU64::new(0),
            low_bps: AtomicU64::new(u64::MAX),
        }
    }

    fn record(&self, speed_bps: f64, percent: f64) {
        if !speed_bps.is_finite() || speed_bps < 1.0 {
            return;
        }
        let bps = speed_bps as u64;
        let now_ms = self.started_at.elapsed().as_millis() as u64;
        let _ = self.first_transfer_ms.compare_exchange(
            u64::MAX,
            now_ms,
            Ordering::Relaxed,
            Ordering::Relaxed,
        );
        self.last_transfer_ms.fetch_max(now_ms, Ordering::Relaxed);
        self.peak_bps.fetch_max(bps, Ordering::Relaxed);
        // Ignore the initial sub-second ramp-up tick when recording the floor speed
        if percent >= 2.0 || now_ms >= 1500 {
            self.low_bps.fetch_min(bps, Ordering::Relaxed);
        }
    }

    fn summary(&self) -> (u64, u64, Option<u64>) {
        let total_ms = self.started_at.elapsed().as_millis() as u64;
        let first = self.first_transfer_ms.load(Ordering::Relaxed);
        let last = self.last_transfer_ms.load(Ordering::Relaxed);
        let transfer_ms = if first != u64::MAX && last > first {
            (last - first).max(100)
        } else {
            total_ms.max(100)
        };
        let peak = self.peak_bps.load(Ordering::Relaxed);
        let low_raw = self.low_bps.load(Ordering::Relaxed);
        let low = if low_raw == u64::MAX {
            None
        } else {
            Some(low_raw)
        };
        (transfer_ms, peak, low)
    }
}

#[derive(Clone)]
struct EpisodeWorkerCtx {
    client: HttpClient,
    downloader: Arc<HlsDownloader>,
    releases: Arc<Vec<crate::api::EpisodeItem>>,
    actual_slug: String,
    anime_title: String,
    resolution: String,
    job_audio: String,
    anime_is_dub: bool,
    replace: bool,
    list_only: bool,
    fragments: usize,
    anime_dir: PathBuf,
    app_ext_dir: PathBuf,
    use_app_ext_dir: Arc<AtomicBool>,
    single_ep_mode: bool,
    fast_skip_count: Arc<std::sync::atomic::AtomicUsize>,
}

#[derive(Default)]
struct EpisodeWorkerOutcome {
    failures: i32,
    succeeded: bool,
    break_job: bool,
    prefetched_next: Option<(String, EpPrefetchHandle)>,
}

impl RunnerHelper {
    async fn finish_ep_in_state_and_queue(
        &self,
        actual_slug: &str,
        ep_num: &str,
        completed: bool,
        failed_err: Option<&str>,
        playlist_url: Option<String>,
    ) {
        self.finish_ep_in_state_and_queue_inner(
            actual_slug,
            ep_num,
            completed,
            failed_err,
            playlist_url,
            true,
        )
        .await;
    }

    async fn finish_ep_in_state_and_queue_inner(
        &self,
        actual_slug: &str,
        ep_num: &str,
        completed: bool,
        failed_err: Option<&str>,
        playlist_url: Option<String>,
        persist: bool,
    ) {
        let mut next_active_ep: Option<String> = None;
        {
            let mut q = self.queue.lock().await;
            if let Some(entry) = q.iter_mut().find(|e| e.slug == actual_slug) {
                if let Some(item) = entry.episode_items.iter_mut().find(|i| i.ep_id == ep_num) {
                    if completed {
                        item.status = "done".to_string();
                        item.percent = 100.0;
                    } else if let Some(err) = failed_err {
                        item.status = "failed".to_string();
                        item.error = err.to_string();
                    }
                    item.speed.clear();
                    item.eta.clear();
                }
                next_active_ep = entry
                    .episode_items
                    .iter()
                    .find(|i| i.status == "downloading")
                    .map(|i| i.ep_id.clone());
            }
        }
        {
            let mut st = self.state.lock().await;
            if let Some(url) = playlist_url {
                st.playlists.push(url);
            }
            if completed {
                st.episodes.completed.push(ep_num.to_string());
            } else if failed_err.is_some() {
                st.episodes.failed.push(ep_num.to_string());
            }
            if st.episodes.current.as_deref() == Some(ep_num) {
                st.episodes.current = next_active_ep;
                st.progress = ProgressState::default();
            }
        }
        if persist {
            self.queue_persist().await;
        } else {
            self.bump_state_rev();
        }
    }

    async fn process_single_episode(
        &self,
        ctx: EpisodeWorkerCtx,
        ep_num: String,
        prev_pct: f64,
        prev_size: String,
        prefetched_next: Option<(String, EpPrefetchHandle)>,
        download_slot: Option<Arc<DownloadSlot>>,
    ) -> EpisodeWorkerOutcome {
        let on_fragments_downloaded: Option<Arc<dyn Fn() + Send + Sync>> =
            download_slot.as_ref().map(|slot_arc| {
                let slot_clone = slot_arc.clone();
                Arc::new(move || {
                    slot_clone.release();
                }) as Arc<dyn Fn() + Send + Sync>
            });
        let mut outcome = EpisodeWorkerOutcome::default();
        let actual_slug = &ctx.actual_slug;
        let single_ep = ctx.single_ep_mode;

        {
            let mut st = self.state.lock().await;
            // In pipelined mode several episodes overlap, so follow whichever
            // episode started downloading last instead of pinning the first
            // one: the progress relay only surfaces updates for
            // `episodes.current`.
            if st.episodes.current.as_deref() != Some(ep_num.as_str()) || single_ep {
                st.episodes.current = Some(ep_num.clone());
                st.progress = ProgressState {
                    percent: if prev_pct > 0.0 { Some(prev_pct) } else { None },
                    size: if prev_size.is_empty() {
                        None
                    } else {
                        Some(prev_size)
                    },
                    ..ProgressState::default()
                };
            }
        }
        self.bump_state_rev();

        self.log("info", &format!("Processing Episode {}...", ep_num))
            .await;

        let target_ep = ctx
            .releases
            .iter()
            .find(|e| {
                let ep_str = match &e.episode {
                    serde_json::Value::Number(n) => n.to_string(),
                    serde_json::Value::String(s) => s.clone(),
                    _ => String::new(),
                };
                ep_matches(&ep_str, &ep_num) && audio_matches_pref(&e.audio, &ctx.job_audio)
            })
            .or_else(|| {
                ctx.releases.iter().find(|e| {
                    let ep_str = match &e.episode {
                        serde_json::Value::Number(n) => n.to_string(),
                        serde_json::Value::String(s) => s.clone(),
                        _ => String::new(),
                    };
                    ep_matches(&ep_str, &ep_num)
                })
            });

        let effective_audio = resolve_effective_audio(&ctx.job_audio, ctx.anime_is_dub);

        let ep_session = match target_ep {
            Some(e) => &e.session,
            None => {
                if let Some((_, pf_handle)) = prefetched_next {
                    pf_handle.abort();
                }
                self.log(
                    "warn",
                    &format!("Episode {} not found in release list.", ep_num),
                )
                .await;
                outcome.failures += 1;
                self.finish_ep_in_state_and_queue(
                    actual_slug,
                    &ep_num,
                    false,
                    Some("Not found in release list"),
                    None,
                )
                .await;
                return outcome;
            }
        };

        // Fast-skip existing non-empty output files before hitting AnimePahe/Kwik
        // so resuming or re-running large batches (100s–1000s of episodes) skips
        // completed episodes instantly without triggering rate limits.
        if !ctx.replace && !ctx.list_only {
            let base_dir = if ctx.use_app_ext_dir.load(Ordering::Relaxed) {
                &ctx.app_ext_dir
            } else {
                &ctx.anime_dir
            };
            let expected_is_dub = audio_track_matches(&effective_audio, "eng");
            let expected_name = episode_filename(&ep_num, expected_is_dub);
            let expected_file = base_dir.join(&expected_name);
            if expected_file
                .metadata()
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false)
            {
                if let Some((_, pf_handle)) = prefetched_next {
                    pf_handle.abort();
                }
                self.log(
                    "info",
                    &format!(
                        "Episode {} already exists ({}); skipping (enable Replace existing to replace).",
                        ep_num, expected_name
                    ),
                )
                .await;
                let n = ctx.fast_skip_count.fetch_add(1, Ordering::Relaxed) + 1;
                self.finish_ep_in_state_and_queue_inner(
                    actual_slug,
                    &ep_num,
                    true,
                    None,
                    None,
                    n % 25 == 0,
                )
                .await;
                outcome.succeeded = true;
                return outcome;
            }
        }

        // Consume prefetched metadata if ready for this episode, otherwise
        // fetch play sources + stream URL normally in foreground.
        let mut current_cfg = read_config();
        let mut prefetched_hit: Option<(Vec<PlaySource>, PlaySource, String)> = None;
        if let Some((pf_ep, mut pf_handle)) = prefetched_next {
            if pf_ep == ep_num {
                prefetched_hit = tokio::select! {
                    res = &mut pf_handle => res.ok().flatten(),
                    _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => {
                        pf_handle.abort();
                        None
                    }
                };
            } else {
                pf_handle.abort();
            }
        }

        let (sources, pre_resolved) = if let Some((pf_sources, pf_src, pf_m3u8)) = prefetched_hit {
            (pf_sources, Some((pf_src, pf_m3u8)))
        } else {
            let mut sources_res = tokio::select! {
                res = api::play_sources(&ctx.client, actual_slug, ep_session, &current_cfg) => res,
                _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => Err("Cancelled".to_string()),
            };

            if let Err(ref e) = sources_res {
                if crate::client::is_cloudflare_error(e) {
                    let fresh_cfg = read_config();
                    if fresh_cfg.cf != current_cfg.cf {
                        current_cfg = fresh_cfg;
                        sources_res = tokio::select! {
                            res = api::play_sources(&ctx.client, actual_slug, ep_session, &current_cfg) => res,
                            _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => Err("Cancelled".to_string()),
                        };
                    }
                }
            }
            let sources = match sources_res {
                Ok(s) => s,
                Err(e) => {
                    if self.stop.load(Ordering::Relaxed) || self.job_pause.load(Ordering::Relaxed) {
                        if self.job_pause.load(Ordering::Relaxed) {
                            self.handle_ep_paused(actual_slug, &ep_num).await;
                        }
                        self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
                        outcome.break_job = true;
                        return outcome;
                    }
                    if self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
                        self.handle_ep_paused(actual_slug, &ep_num).await;
                        return outcome;
                    }

                    if crate::client::is_cloudflare_error(&e) {
                        self.pause_for_cloudflare(actual_slug, &ctx.anime_title, Some(&ep_num), &e)
                            .await;
                        outcome.break_job = true;
                        return outcome;
                    }

                    self.log(
                        "warn",
                        &format!("Episode {}: could not load play page: {}", ep_num, e),
                    )
                    .await;
                    outcome.failures += 1;
                    self.finish_ep_in_state_and_queue(actual_slug, &ep_num, false, Some(&e), None)
                        .await;
                    return outcome;
                }
            };
            (sources, None)
        };

        if self.stop.load(Ordering::Relaxed) || self.job_pause.load(Ordering::Relaxed) {
            if self.job_pause.load(Ordering::Relaxed) {
                self.handle_ep_paused(actual_slug, &ep_num).await;
            }
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
            self.handle_ep_paused(actual_slug, &ep_num).await;
            return outcome;
        }

        let candidate_sources =
            select_candidate_sources(&sources, &ctx.resolution, &effective_audio);
        if candidate_sources.is_empty() && pre_resolved.is_none() {
            self.log(
                "warn",
                &format!("Episode {}: no playable source found.", ep_num),
            )
            .await;
            outcome.failures += 1;
            self.finish_ep_in_state_and_queue(
                actual_slug,
                &ep_num,
                false,
                Some("No playable source found"),
                None,
            )
            .await;
            return outcome;
        }

        let mut resolved_stream: Option<(PlaySource, String)> = pre_resolved;
        let mut stream_cf_error: Option<String> = None;
        let mut cf_blocked_hosts: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        if resolved_stream.is_none() {
            for (idx, src) in candidate_sources.iter().enumerate() {
                if self.stop.load(Ordering::Relaxed)
                    || self.job_pause.load(Ordering::Relaxed)
                    || self.is_this_ep_cancelled(actual_slug, &ep_num, single_ep)
                {
                    break;
                }
                let src_host = url::Url::parse(&src.url)
                    .ok()
                    .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
                    .unwrap_or_default();
                if !src_host.is_empty() && cf_blocked_hosts.contains(&src_host) {
                    continue;
                }
                let mut html_opt = None;
                for attempt in 1..=2 {
                    if self.stop.load(Ordering::Relaxed)
                        || self.job_pause.load(Ordering::Relaxed)
                        || self.is_this_ep_cancelled(actual_slug, &ep_num, single_ep)
                    {
                        break;
                    }
                    let fetch_res = tokio::select! {
                        res = ctx.client.fetch(&src.url, Some("https://animepahe.pw/"), &current_cfg) => res,
                        _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => Err("Cancelled".to_string()),
                    };
                    match fetch_res {
                        Ok(h) => {
                            html_opt = Some(h);
                            break;
                        }
                        Err(e) => {
                            if self.stop.load(Ordering::Relaxed)
                                || self.job_pause.load(Ordering::Relaxed)
                                || self.is_this_ep_cancelled(actual_slug, &ep_num, single_ep)
                            {
                                break;
                            }
                            if crate::client::is_cloudflare_error(&e) {
                                if stream_cf_error.is_none() {
                                    stream_cf_error = Some(e.clone());
                                }
                                if !src_host.is_empty() {
                                    cf_blocked_hosts.insert(src_host.clone());
                                }
                                break;
                            }
                            if attempt < 2 {
                                tokio::select! {
                                    _ = tokio::time::sleep(Duration::from_millis(600)) => {}
                                    _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => {}
                                }
                            } else if idx == candidate_sources.len() - 1 {
                                self.log(
                                    "warn",
                                    &format!(
                                        "Episode {}: could not load stream page: {}",
                                        ep_num, e
                                    ),
                                )
                                .await;
                            }
                        }
                    }
                }

                if let Some(ref html) = html_opt {
                    if let Some(m3u8) = kwik::extract_m3u8_from_kwik(html) {
                        resolved_stream = Some(((*src).clone(), m3u8));
                        break;
                    }
                }
            }
        }

        if self.stop.load(Ordering::Relaxed) || self.job_pause.load(Ordering::Relaxed) {
            if self.job_pause.load(Ordering::Relaxed) {
                self.handle_ep_paused(actual_slug, &ep_num).await;
            }
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
            self.handle_ep_paused(actual_slug, &ep_num).await;
            return outcome;
        }

        let (chosen_source, m3u8_url) = match resolved_stream {
            Some((s, u)) => (Some(s), u),
            None => {
                if let Some(cf_err) = stream_cf_error {
                    self.pause_for_cloudflare(
                        actual_slug,
                        &ctx.anime_title,
                        Some(&ep_num),
                        &cf_err,
                    )
                    .await;
                    outcome.break_job = true;
                    return outcome;
                }
                self.log(
                    "warn",
                    &format!("Episode {}: stream resolver did not find playlist.", ep_num),
                )
                .await;
                outcome.failures += 1;
                self.finish_ep_in_state_and_queue(
                    actual_slug,
                    &ep_num,
                    false,
                    Some("Stream resolver did not find playlist"),
                    None,
                )
                .await;
                return outcome;
            }
        };

        if ctx.list_only {
            self.log("info", &format!("Playlist: {}", m3u8_url)).await;
            self.finish_ep_in_state_and_queue(actual_slug, &ep_num, true, None, Some(m3u8_url))
                .await;
            outcome.succeeded = true;
            return outcome;
        }

        let is_dub = chosen_source
            .as_ref()
            .map(|s| audio_track_matches(&s.audio, "eng"))
            .unwrap_or_else(|| audio_track_matches(&effective_audio, "eng"));

        let base_dir = if ctx.use_app_ext_dir.load(Ordering::Relaxed) {
            ctx.app_ext_dir.clone()
        } else {
            ctx.anime_dir.clone()
        };
        let filename = episode_filename(&ep_num, is_dub);
        let final_file = base_dir.join(&filename);
        if final_file
            .metadata()
            .map(|m| m.is_file() && m.len() > 0)
            .unwrap_or(false)
            && !ctx.replace
        {
            self.log(
                "info",
                &format!(
                    "Episode {} already exists ({}); skipping (enable Replace existing to replace).",
                    ep_num, filename
                ),
            )
            .await;
            self.finish_ep_in_state_and_queue(actual_slug, &ep_num, true, None, None)
                .await;
            outcome.succeeded = true;
            return outcome;
        }

        let size_info = chosen_source
            .as_ref()
            .and_then(|s| s.filesize.as_ref())
            .map(|sz| format!(" ({})", sz))
            .unwrap_or_default();

        self.log(
            "info",
            &format!(
                "Downloading Episode {}{} with {} fragments...",
                ep_num, size_info, ctx.fragments
            ),
        )
        .await;

        let cache_key = format!("{}:{}:{}", actual_slug, ep_num, is_dub);
        let this_ep_stop = Arc::new(AtomicBool::new(false));
        let watcher = self.spawn_ep_stop_watcher_for(
            this_ep_stop.clone(),
            actual_slug.clone(),
            ep_num.clone(),
            single_ep,
        );
        let speed_tracker = Arc::new(EpisodeSpeedTracker::new());
        let mut saved_output_path = final_file.clone();
        let (progress_task, progress_cb) =
            self.spawn_progress_relay(actual_slug.clone(), ep_num.clone(), speed_tracker.clone());

        // Prefetch the next queued episode's metadata when running sequentially.
        if single_ep {
            let next_queued_id = {
                let q = self.queue.lock().await;
                q.iter().find(|e| e.slug == *actual_slug).and_then(|entry| {
                    entry
                        .episode_items
                        .iter()
                        .find(|i| i.status == "queued")
                        .map(|i| i.ep_id.clone())
                })
            };
            if let Some(next_id) = next_queued_id {
                let next_target = ctx
                    .releases
                    .iter()
                    .find(|e| {
                        let ep_str = match &e.episode {
                            serde_json::Value::Number(n) => n.to_string(),
                            serde_json::Value::String(s) => s.clone(),
                            _ => String::new(),
                        };
                        ep_matches(&ep_str, &next_id)
                            && audio_matches_pref(&e.audio, &ctx.job_audio)
                    })
                    .or_else(|| {
                        ctx.releases.iter().find(|e| {
                            let ep_str = match &e.episode {
                                serde_json::Value::Number(n) => n.to_string(),
                                serde_json::Value::String(s) => s.clone(),
                                _ => String::new(),
                            };
                            ep_matches(&ep_str, &next_id)
                        })
                    });
                if let Some(next_rel) = next_target {
                    let next_eff_audio = resolve_effective_audio(&ctx.job_audio, ctx.anime_is_dub);
                    let next_is_dub = audio_track_matches(&next_eff_audio, "eng");
                    let next_file = base_dir.join(episode_filename(&next_id, next_is_dub));
                    if ctx.replace || !next_file.exists() {
                        let pf_client = ctx.client.clone();
                        let pf_slug = actual_slug.clone();
                        let pf_session = next_rel.session.clone();
                        let pf_cfg = current_cfg.clone();
                        let pf_res = ctx.resolution.clone();
                        let pf_stop = self.stop.clone();
                        let pf_job_pause = self.job_pause.clone();
                        let pf_handle = tokio::spawn(async move {
                            if pf_stop.load(Ordering::Relaxed)
                                || pf_job_pause.load(Ordering::Relaxed)
                            {
                                return None;
                            }
                            let sources =
                                api::play_sources(&pf_client, &pf_slug, &pf_session, &pf_cfg)
                                    .await
                                    .ok()?;
                            let candidates =
                                select_candidate_sources(&sources, &pf_res, &next_eff_audio);
                            for src in candidates {
                                if pf_stop.load(Ordering::Relaxed)
                                    || pf_job_pause.load(Ordering::Relaxed)
                                {
                                    return None;
                                }
                                if let Ok(html) = pf_client
                                    .fetch(&src.url, Some("https://animepahe.pw/"), &pf_cfg)
                                    .await
                                {
                                    if let Some(m3u8) = kwik::extract_m3u8_from_kwik(&html) {
                                        let chosen = (*src).clone();
                                        return Some((sources, chosen, m3u8));
                                    }
                                }
                            }
                            None
                        });
                        outcome.prefetched_next = Some((next_id, pf_handle));
                    }
                }
            }
        }

        let stream_referer = chosen_source
            .as_ref()
            .map(|s| kwik::referer_for_embed(&s.url))
            .unwrap_or_else(|| "https://kwik.cx/".to_string());

        let manifest_fetch_res = tokio::select! {
            res = fetch_manifest_via_client(
                &ctx.client,
                &m3u8_url,
                &stream_referer,
                &current_cfg,
            ) => res,
            _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => Err("Cancelled".to_string()),
        };

        if self.stop.load(Ordering::Relaxed) {
            watcher.abort();
            progress_task.abort();
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if self.job_pause.load(Ordering::Relaxed) {
            watcher.abort();
            progress_task.abort();
            self.handle_ep_paused(actual_slug, &ep_num).await;
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
            watcher.abort();
            progress_task.abort();
            self.handle_ep_paused(actual_slug, &ep_num).await;
            self.log(
                "info",
                &format!("Episode {} paused — continuing remaining queue.", ep_num),
            )
            .await;
            return outcome;
        }

        let (dl_url, dl_manifest) = match manifest_fetch_res {
            Ok((body, url)) => (url, Some(body)),
            Err(e) => {
                eprintln!(
                    "[Runner] Browser-like manifest fetch failed ({}), falling back to direct fetch",
                    e
                );
                (m3u8_url.clone(), None)
            }
        };

        let browser_ctx = BrowserFetchContext {
            client: ctx.client.clone(),
            cfg: current_cfg.clone(),
        };

        let mut dl_res = ctx
            .downloader
            .download_stream_with_context_and_hook(
                DownloadConfig {
                    m3u8_url: dl_url.clone(),
                    referer: Some(stream_referer.clone()),
                    dest_path: final_file.clone(),
                    cache_key: Some(cache_key.clone()),
                    replace_existing: ctx.replace,
                    concurrency: ctx.fragments,
                    stop_signal: this_ep_stop.clone(),
                    pause_signal: self.pause.clone(),
                    pause_notify: self.pause_notify.clone(),
                    progress_cb,
                },
                dl_manifest.clone(),
                Some(browser_ctx.clone()),
                on_fragments_downloaded.clone(),
            )
            .await;

        watcher.abort();
        progress_task.abort();

        let finished_ok = dl_res.is_ok();

        if self.stop.load(Ordering::Relaxed) {
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if !finished_ok && self.job_pause.load(Ordering::Relaxed) {
            self.handle_ep_paused(actual_slug, &ep_num).await;
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if !finished_ok && self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
            self.handle_ep_paused(actual_slug, &ep_num).await;
            self.log(
                "info",
                &format!("Episode {} paused — continuing remaining queue.", ep_num),
            )
            .await;
            return outcome;
        }

        if let Err(ref e) = dl_res {
            let err_lower = e.to_lowercase();
            if (err_lower.contains("operation not permitted")
                || err_lower.contains("permission denied")
                || err_lower.contains("failed to create destination folder")
                || err_lower.contains("replacing output file failed"))
                && base_dir != ctx.app_ext_dir
            {
                self.log(
                    "warn",
                    &format!(
                        "Storage write to '{}' failed ({}). Retrying with app storage '{}'...",
                        base_dir.display(),
                        e,
                        ctx.app_ext_dir.display()
                    ),
                )
                .await;
                let fallback_file = ctx.app_ext_dir.join(&filename);
                let retry_watcher = self.spawn_ep_stop_watcher_for(
                    this_ep_stop.clone(),
                    actual_slug.clone(),
                    ep_num.clone(),
                    single_ep,
                );
                let (retry_progress_task, retry_progress_cb) = self.spawn_progress_relay(
                    actual_slug.clone(),
                    ep_num.clone(),
                    speed_tracker.clone(),
                );
                dl_res = ctx
                    .downloader
                    .download_stream_with_context_and_hook(
                        DownloadConfig {
                            m3u8_url: dl_url.clone(),
                            referer: Some(stream_referer.clone()),
                            dest_path: fallback_file.clone(),
                            cache_key: Some(cache_key.clone()),
                            replace_existing: ctx.replace,
                            concurrency: ctx.fragments,
                            stop_signal: this_ep_stop.clone(),
                            pause_signal: self.pause.clone(),
                            pause_notify: self.pause_notify.clone(),
                            progress_cb: retry_progress_cb,
                        },
                        dl_manifest.clone(),
                        Some(browser_ctx.clone()),
                        on_fragments_downloaded.clone(),
                    )
                    .await;
                retry_watcher.abort();
                retry_progress_task.abort();
                if dl_res.is_ok() {
                    saved_output_path = fallback_file;
                    ctx.use_app_ext_dir.store(true, Ordering::Relaxed);
                }
            } else if !self.stop.load(Ordering::Relaxed)
                && !self.is_this_ep_cancelled(actual_slug, &ep_num, single_ep)
                && !self.job_pause.load(Ordering::Relaxed)
            {
                self.log(
                    "warn",
                    &format!(
                        "Episode {} download encountered an interruption ({}). Resuming remaining fragments...",
                        ep_num, e
                    ),
                )
                .await;
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(1500)) => {}
                    _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => {}
                }
                if self.stop.load(Ordering::Relaxed) {
                    self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
                    outcome.break_job = true;
                    return outcome;
                }
                if self.job_pause.load(Ordering::Relaxed) {
                    self.handle_ep_paused(actual_slug, &ep_num).await;
                    self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
                    outcome.break_job = true;
                    return outcome;
                }
                if self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
                    self.handle_ep_paused(actual_slug, &ep_num).await;
                    return outcome;
                }

                let mut retry_m3u8 = m3u8_url.clone();
                let mut retry_referer = stream_referer.clone();
                if let Some(ref src) = chosen_source {
                    let refreshed = tokio::select! {
                        res = ctx.client.fetch(&src.url, Some("https://animepahe.pw/"), &current_cfg) => res,
                        _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => Err("Cancelled".to_string()),
                    };
                    let mut got_fresh = false;
                    if let Ok(ref html) = refreshed {
                        if let Some(fresh_m3u8) = kwik::extract_m3u8_from_kwik(html) {
                            retry_m3u8 = fresh_m3u8;
                            retry_referer = kwik::referer_for_embed(&src.url);
                            got_fresh = true;
                        }
                    }
                    if !got_fresh
                        && !self.stop.load(Ordering::Relaxed)
                        && !self.is_this_ep_cancelled(actual_slug, &ep_num, single_ep)
                        && !self.job_pause.load(Ordering::Relaxed)
                    {
                        for alt in candidate_sources.iter().skip(1) {
                            if !ctx.resolution.trim().is_empty()
                                && alt.resolution != ctx.resolution.trim()
                            {
                                continue;
                            }
                            let alt_res = tokio::select! {
                                res = ctx.client.fetch(&alt.url, Some("https://animepahe.pw/"), &current_cfg) => res,
                                _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => Err("Cancelled".to_string()),
                            };
                            if let Ok(ref html) = alt_res {
                                if let Some(fresh_m3u8) = kwik::extract_m3u8_from_kwik(html) {
                                    retry_m3u8 = fresh_m3u8;
                                    retry_referer = kwik::referer_for_embed(&alt.url);
                                    break;
                                }
                            }
                        }
                    }
                }

                if self.stop.load(Ordering::Relaxed) {
                    self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
                    outcome.break_job = true;
                    return outcome;
                }
                if self.job_pause.load(Ordering::Relaxed) {
                    self.handle_ep_paused(actual_slug, &ep_num).await;
                    self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
                    outcome.break_job = true;
                    return outcome;
                }
                if self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
                    self.handle_ep_paused(actual_slug, &ep_num).await;
                    return outcome;
                }

                let retry_concurrency = (ctx.fragments / 2).max(1);
                let retry_watcher = self.spawn_ep_stop_watcher_for(
                    this_ep_stop.clone(),
                    actual_slug.clone(),
                    ep_num.clone(),
                    single_ep,
                );
                let retry_manifest_res = tokio::select! {
                    res = fetch_manifest_via_client(
                        &ctx.client,
                        &retry_m3u8,
                        &retry_referer,
                        &current_cfg,
                    ) => res,
                    _ = self.wait_ep_cancelled_for(actual_slug, &ep_num, single_ep) => Err("Cancelled".to_string()),
                };
                if self.stop.load(Ordering::Relaxed) {
                    retry_watcher.abort();
                    self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
                    outcome.break_job = true;
                    return outcome;
                }
                if self.job_pause.load(Ordering::Relaxed) {
                    retry_watcher.abort();
                    self.handle_ep_paused(actual_slug, &ep_num).await;
                    self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
                    outcome.break_job = true;
                    return outcome;
                }
                if self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
                    retry_watcher.abort();
                    self.handle_ep_paused(actual_slug, &ep_num).await;
                    return outcome;
                }
                let (retry_url, manifest_for_attempt) = match retry_manifest_res {
                    Ok((body, url)) => (url, Some(body)),
                    Err(_) => (retry_m3u8.clone(), None),
                };
                let retry_browser_ctx = BrowserFetchContext {
                    client: ctx.client.clone(),
                    cfg: current_cfg.clone(),
                };
                let (retry_progress_task, retry_progress_cb) = self.spawn_progress_relay(
                    actual_slug.clone(),
                    ep_num.clone(),
                    speed_tracker.clone(),
                );
                // A retry re-downloads, so hold a slot again: the fragments
                // hook released it earlier for pipelining. Bounded wait so a
                // busy pipeline can never starve the retry forever.
                if let Some(slot) = download_slot.as_ref() {
                    if !slot.is_held()
                        && tokio::time::timeout(Duration::from_secs(60), slot.acquire())
                            .await
                            .is_err()
                    {
                        self.log(
                            "warn",
                            "Retry proceeding without a download slot after 60s wait.",
                        )
                        .await;
                    }
                }
                ctx.downloader.refresh_pool(true);
                dl_res = ctx
                    .downloader
                    .download_stream_with_context_and_hook(
                        DownloadConfig {
                            m3u8_url: retry_url,
                            referer: Some(retry_referer),
                            dest_path: final_file.clone(),
                            cache_key: Some(cache_key.clone()),
                            replace_existing: false, // Resume cached fragments!
                            concurrency: retry_concurrency,
                            stop_signal: this_ep_stop.clone(),
                            pause_signal: self.pause.clone(),
                            pause_notify: self.pause_notify.clone(),
                            progress_cb: retry_progress_cb,
                        },
                        manifest_for_attempt,
                        Some(retry_browser_ctx),
                        on_fragments_downloaded.clone(),
                    )
                    .await;
                retry_watcher.abort();
                retry_progress_task.abort();
            }
        }

        if self.stop.load(Ordering::Relaxed) {
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if dl_res.is_err() && self.job_pause.load(Ordering::Relaxed) {
            self.handle_ep_paused(actual_slug, &ep_num).await;
            self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep);
            outcome.break_job = true;
            return outcome;
        }
        if dl_res.is_err() && self.take_this_ep_cancelled(actual_slug, &ep_num, single_ep) {
            self.handle_ep_paused(actual_slug, &ep_num).await;
            self.log(
                "info",
                &format!("Episode {} paused — continuing remaining queue.", ep_num),
            )
            .await;
            return outcome;
        }

        match dl_res {
            Ok(_) => {
                let (duration_ms, peak_bps, low_bps) = speed_tracker.summary();
                let stat_title = ctx.anime_title.clone();
                let stat_ep = ep_num.clone();
                let stat_file = saved_output_path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let bytes = std::fs::metadata(&stat_file).map(|m| m.len()).unwrap_or(0);
                    crate::history::record(&stat_title, &stat_ep, &stat_file, bytes);
                    crate::stats::record_download_stat(
                        &stat_title,
                        &stat_ep,
                        bytes,
                        duration_ms,
                        peak_bps,
                        low_bps,
                    );
                })
                .await;
                self.log(
                    "info",
                    &format!("Episode {} successfully downloaded.", ep_num),
                )
                .await;
                self.finish_ep_in_state_and_queue(actual_slug, &ep_num, true, None, None)
                    .await;
                outcome.succeeded = true;
            }
            Err(e) => {
                self.log(
                    "error",
                    &format!("Episode {} download failed: {}", ep_num, e),
                )
                .await;
                outcome.failures += 1;
                self.finish_ep_in_state_and_queue(actual_slug, &ep_num, false, Some(&e), None)
                    .await;
            }
        }

        outcome
    }

    async fn run_job(&self, spec: JobSpec) {
        let _run_guard = RunGuard {
            state: self.state.clone(),
            pump_notify: self.pump_notify.clone(),
            state_rev: self.state_rev.clone(),
        };
        let JobSpec {
            client,
            slug,
            anime_title,
            requested_episodes,
            resolution,
            audio,
            replace,
            list_only,
            fragments,
            concurrent_episodes,
            anime_dir,
            app_ext_dir,
            storage_warning,
            cfg,
        } = spec;
        self.log(
            "info",
            &format!("Starting download task for '{}'...", anime_title),
        )
        .await;

        if let Some(ref warn) = storage_warning {
            self.log("warn", warn).await;
        }

        let mut actual_slug = slug.clone();
        let mut releases_res =
            if self.stop.load(Ordering::Relaxed) || self.job_pause.load(Ordering::Relaxed) {
                Err("Cancelled".to_string())
            } else {
                tokio::select! {
                    res = api::release_with_status(&client, &actual_slug, &cfg) => res,
                    _ = self.wait_job_cancelled() => Err("Cancelled".to_string()),
                }
            };
        let needs_heal = match &releases_res {
            Err(e) => api::is_rotated_or_missing_error(e),
            Ok(list) => list.items.is_empty(),
        };
        if needs_heal
            && !self.stop.load(Ordering::Relaxed)
            && !self.job_pause.load(Ordering::Relaxed)
        {
            let healed_slug = tokio::select! {
                s = api::resolve_active_slug(&client, &actual_slug, Some(&anime_title), &cfg) => s,
                _ = self.wait_job_cancelled() => None,
            };
            if let Some(new_slug) = healed_slug {
                self.log(
                    "info",
                    &format!(
                        "Detected rotated or updated slug for '{}'. Auto-healed session to {}.",
                        anime_title, new_slug
                    ),
                )
                .await;
                actual_slug = new_slug;
                {
                    let mut st = self.state.lock().await;
                    if st.anime.slug == slug {
                        st.anime.slug = actual_slug.clone();
                    }
                }
                {
                    let mut q = self.queue.lock().await;
                    if let Some(entry) = q.iter_mut().find(|e| e.slug == slug) {
                        entry.slug = actual_slug.clone();
                    }
                }
                self.queue_persist().await;
                releases_res = tokio::select! {
                    res = api::release_with_status(&client, &actual_slug, &cfg) => res,
                    _ = self.wait_job_cancelled() => Err("Cancelled".to_string()),
                };
            }
        }

        // Fetch release list
        let mut fetch_failed = false;
        let releases = match releases_res {
            Ok(list) => {
                if let Some(warning) = &list.warning {
                    self.log("warn", warning).await;
                }
                list.items
            }
            Err(e) => {
                if !self.stop.load(Ordering::Relaxed) && !self.job_pause.load(Ordering::Relaxed) {
                    if crate::client::is_cloudflare_error(&e) {
                        self.pause_for_cloudflare(&actual_slug, &anime_title, None, &e)
                            .await;
                    } else if api::is_rotated_or_missing_error(&e) {
                        self.log(
                            "error",
                            &format!(
                                "No releases found for '{}' (HTTP 404). The anime may have been removed or unavailable on AnimePahe.",
                                anime_title
                            ),
                        )
                        .await;
                    } else {
                        self.log("error", &format!("Failed to fetch episodes: {}", e))
                            .await;
                    }
                    fetch_failed = true;
                }
                Vec::new()
            }
        };

        let title_lower = anime_title.to_lowercase();
        let anime_is_dub = title_lower.contains("(dub)")
            || title_lower.contains("[dub]")
            || title_lower.ends_with(" dub")
            || title_lower.contains(" dub ");

        let job_audio = if audio.trim().is_empty() && anime_is_dub {
            "eng".to_string()
        } else {
            audio.clone()
        };

        let is_wildcard = requested_episodes.iter().any(|s| s == "*");
        let mut episode_numbers = Vec::new();
        if !fetch_failed
            && !self.stop.load(Ordering::Relaxed)
            && !self.job_pause.load(Ordering::Relaxed)
        {
            if is_wildcard {
                let filtered = api::filter_episodes_by_audio(&releases, &job_audio);
                let source_items: &[api::EpisodeItem] = if filtered.is_empty() {
                    &releases
                } else {
                    &filtered
                };
                let mut seen = std::collections::HashSet::new();
                for item in source_items {
                    let ep_str = match &item.episode {
                        serde_json::Value::Number(n) => n.to_string(),
                        serde_json::Value::String(s) => s.clone(),
                        _ => continue,
                    };
                    if seen.insert(ep_str.clone()) {
                        episode_numbers.push(ep_str);
                    }
                }
            } else {
                let mut seen = std::collections::HashSet::new();
                for req in &requested_episodes {
                    if let Some((start_str, end_str)) = req.split_once('-') {
                        match (
                            start_str.trim().parse::<u32>(),
                            end_str.trim().parse::<u32>(),
                        ) {
                            (Ok(start), Ok(end)) if end >= start => {
                                if end - start > MAX_EPISODE_RANGE {
                                    self.log(
                                        "warn",
                                        &format!(
                                            "Episode range '{}' is larger than {} episodes; skipping.",
                                            req, MAX_EPISODE_RANGE
                                        ),
                                    )
                                    .await;
                                } else {
                                    for n in start..=end {
                                        let ep_str = n.to_string();
                                        if seen.insert(ep_str.clone()) {
                                            episode_numbers.push(ep_str);
                                        }
                                    }
                                }
                            }
                            (Ok(_), Ok(_)) => {
                                self.log(
                                    "warn",
                                    &format!("Episode range '{}' is reversed; skipping.", req),
                                )
                                .await;
                            }
                            _ => {
                                if seen.insert(req.clone()) {
                                    episode_numbers.push(req.clone());
                                }
                            }
                        }
                    } else if seen.insert(req.clone()) {
                        episode_numbers.push(req.clone());
                    }
                }
            }

            {
                let mut st = self.state.lock().await;
                st.episodes.requested = episode_numbers.clone();
            }

            {
                let mut q = self.queue.lock().await;
                if let Some(entry) = q.iter_mut().find(|e| e.slug == actual_slug) {
                    if entry.episode_items.is_empty() {
                        entry.episode_items = episode_numbers
                            .iter()
                            .map(|ep| {
                                let label = if let Ok(n) = ep.parse::<u32>() {
                                    format!("EP {:02}", n)
                                } else {
                                    format!("EP {}", ep)
                                };
                                EpisodeItem {
                                    ep_id: ep.clone(),
                                    label,
                                    status: "queued".to_string(),
                                    percent: 0.0,
                                    speed: String::new(),
                                    eta: String::new(),
                                    size: String::new(),
                                    error: String::new(),
                                }
                            })
                            .collect();
                        entry.expanded_from_releases = true;
                    } else if is_wildcard && !entry.expanded_from_releases {
                        for ep in &episode_numbers {
                            if !entry.episode_items.iter().any(|i| &i.ep_id == ep) {
                                let label = if let Ok(n) = ep.parse::<u32>() {
                                    format!("EP {:02}", n)
                                } else {
                                    format!("EP {}", ep)
                                };
                                entry.episode_items.push(EpisodeItem {
                                    ep_id: ep.clone(),
                                    label,
                                    status: "queued".to_string(),
                                    percent: 0.0,
                                    speed: String::new(),
                                    eta: String::new(),
                                    size: String::new(),
                                    error: String::new(),
                                });
                            }
                        }
                        entry.expanded_from_releases = true;
                    }
                }
            }
            self.queue_persist().await;
        }

        let effective_concurrency = if list_only {
            1
        } else {
            concurrent_episodes.clamp(1, crate::config::MAX_CONCURRENT_EPISODES)
        };
        let worker_ctx = EpisodeWorkerCtx {
            client: client.clone(),
            downloader: Arc::new(HlsDownloader::new(Some(&cfg.ua))),
            releases: Arc::new(releases),
            actual_slug: actual_slug.clone(),
            anime_title: anime_title.clone(),
            resolution: resolution.clone(),
            job_audio,
            anime_is_dub,
            replace,
            list_only,
            fragments,
            anime_dir,
            app_ext_dir,
            use_app_ext_dir: Arc::new(AtomicBool::new(false)),
            single_ep_mode: list_only,
            fast_skip_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let mut failures = 0;
        let mut consecutive_ep_failures: u32 = 0;
        const MAX_CONSECUTIVE_EP_FAILURES: u32 = 5;
        let mut prefetched_next: Option<(String, EpPrefetchHandle)> = None;

        if !fetch_failed {
            if list_only {
                loop {
                    while self.pause.load(Ordering::Relaxed)
                        && !self.stop.load(Ordering::Relaxed)
                        && !self.job_pause.load(Ordering::Relaxed)
                    {
                        tokio::select! {
                            _ = self.pause_notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                        }
                    }

                    if self.stop.load(Ordering::Relaxed) {
                        self.log("warn", "Download job cancelled by user.").await;
                        break;
                    }
                    if self.job_pause.load(Ordering::Relaxed) {
                        break;
                    }

                    let next_ep = {
                        let mut q = self.queue.lock().await;
                        if let Some(entry) = q.iter_mut().find(|e| e.slug == actual_slug) {
                            if let Some(item) = entry
                                .episode_items
                                .iter_mut()
                                .find(|i| i.status == "queued")
                            {
                                self.ep_cancel.store(false, Ordering::Relaxed);
                                item.status = "downloading".to_string();
                                item.error.clear();
                                Some((item.ep_id.clone(), item.percent, item.size.clone()))
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    };

                    let (ep_num, prev_pct, prev_size) = match next_ep {
                        Some(ep) => ep,
                        None => break,
                    };

                    let outcome = self
                        .process_single_episode(
                            worker_ctx.clone(),
                            ep_num,
                            prev_pct,
                            prev_size,
                            prefetched_next.take(),
                            None,
                        )
                        .await;
                    failures += outcome.failures;
                    if outcome.succeeded {
                        consecutive_ep_failures = 0;
                    } else if outcome.failures > 0 {
                        consecutive_ep_failures += 1;
                    }
                    prefetched_next = outcome.prefetched_next;
                    if outcome.break_job {
                        break;
                    }
                    if consecutive_ep_failures >= MAX_CONSECUTIVE_EP_FAILURES {
                        let has_more = {
                            let q = self.queue.lock().await;
                            q.iter()
                                .find(|e| e.slug == actual_slug)
                                .map(|e| e.episode_items.iter().any(|i| i.status == "queued"))
                                .unwrap_or(false)
                        };
                        if has_more {
                            self.pause_for_consecutive_failures(
                                &actual_slug,
                                &anime_title,
                                consecutive_ep_failures,
                            )
                            .await;
                            break;
                        }
                    }
                }
            } else {
                if effective_concurrency > 1 {
                    self.log(
                        "info",
                        &format!(
                            "Downloading up to {} episodes simultaneously (pipelined remux).",
                            effective_concurrency
                        ),
                    )
                    .await;
                }
                let active_downloads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
                let slot_notify = Arc::new(tokio::sync::Notify::new());
                // Allow up to 2 finished episodes to assemble/remux in the
                // background while `effective_concurrency` episodes download.
                let max_in_flight = effective_concurrency + 2;
                let mut in_flight: tokio::task::JoinSet<EpisodeWorkerOutcome> =
                    tokio::task::JoinSet::new();

                loop {
                    while self.pause.load(Ordering::Relaxed)
                        && !self.stop.load(Ordering::Relaxed)
                        && !self.job_pause.load(Ordering::Relaxed)
                        && in_flight.is_empty()
                    {
                        tokio::select! {
                            _ = self.pause_notify.notified() => {}
                            _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                        }
                    }

                    let stopping = self.stop.load(Ordering::Relaxed)
                        || self.job_pause.load(Ordering::Relaxed)
                        || self.pause.load(Ordering::Relaxed);

                    while !stopping
                        && active_downloads.load(Ordering::Acquire) < effective_concurrency
                        && in_flight.len() < max_in_flight
                    {
                        let next_ep = {
                            let mut q = self.queue.lock().await;
                            if let Some(entry) = q.iter_mut().find(|e| e.slug == actual_slug) {
                                if let Some(item) = entry
                                    .episode_items
                                    .iter_mut()
                                    .find(|i| i.status == "queued")
                                {
                                    item.status = "downloading".to_string();
                                    item.error.clear();
                                    Some((item.ep_id.clone(), item.percent, item.size.clone()))
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        };

                        let Some((ep_num, prev_pct, prev_size)) = next_ep else {
                            break;
                        };
                        active_downloads.fetch_add(1, Ordering::AcqRel);
                        let slot = Arc::new(DownloadSlot::new(
                            active_downloads.clone(),
                            slot_notify.clone(),
                            effective_concurrency,
                        ));
                        let helper = self.clone();
                        let ctx = worker_ctx.clone();
                        in_flight.spawn(async move {
                            let res = helper
                                .process_single_episode(
                                    ctx,
                                    ep_num,
                                    prev_pct,
                                    prev_size,
                                    None,
                                    Some(slot.clone()),
                                )
                                .await;
                            slot.release();
                            res
                        });
                    }

                    if in_flight.is_empty() {
                        if self.stop.load(Ordering::Relaxed) {
                            self.log("warn", "Download job cancelled by user.").await;
                        }
                        break;
                    }

                    let can_pipeline_more = !stopping && in_flight.len() < max_in_flight;
                    let has_free_dl_slot =
                        !stopping && active_downloads.load(Ordering::Acquire) < effective_concurrency;
                    let next_res = if can_pipeline_more {
                        tokio::select! {
                            res = in_flight.join_next() => res,
                            _ = slot_notify.notified() => continue,
                            _ = tokio::time::sleep(Duration::from_millis(300)), if has_free_dl_slot => continue,
                        }
                    } else {
                        in_flight.join_next().await
                    };

                    if let Some(Ok(outcome)) = next_res {
                        failures += outcome.failures;
                        if outcome.succeeded {
                            consecutive_ep_failures = 0;
                        } else if outcome.failures > 0 {
                            consecutive_ep_failures += 1;
                        }
                        let breaker_tripped = !outcome.break_job
                            && consecutive_ep_failures >= MAX_CONSECUTIVE_EP_FAILURES
                            && {
                                let q = self.queue.lock().await;
                                q.iter()
                                    .find(|e| e.slug == actual_slug)
                                    .map(|e| e.episode_items.iter().any(|i| i.status == "queued"))
                                    .unwrap_or(false)
                            };
                        if breaker_tripped {
                            self.pause_for_consecutive_failures(
                                &actual_slug,
                                &anime_title,
                                consecutive_ep_failures,
                            )
                            .await;
                        }
                        if outcome.break_job || breaker_tripped {
                            while let Some(rem) = in_flight.join_next().await {
                                if let Ok(rem_out) = rem {
                                    failures += rem_out.failures;
                                }
                            }
                            break;
                        }
                    }
                }
            }
        }

        if worker_ctx.fast_skip_count.load(Ordering::Relaxed) > 0 {
            self.queue_persist().await;
        }

        if let Some((_, pf_handle)) = prefetched_next.take() {
            pf_handle.abort();
        }

        let was_stopped = self.stop.load(Ordering::Relaxed);
        let suppress_hold = self.suppress_hold_on_stop.swap(false, Ordering::Relaxed);
        let was_job_paused = self.job_pause.swap(false, Ordering::Relaxed);
        self.ep_cancel.store(false, Ordering::Relaxed);

        if was_job_paused {
            let mut changed = false;
            {
                let mut q = self.queue.lock().await;
                if let Some(entry) = q.iter_mut().find(|e| e.slug == actual_slug) {
                    if entry.status == "downloading" {
                        let has_queued = entry.episode_items.iter().any(|i| i.status == "queued");
                        entry.status = if has_queued { "queued" } else { "paused" }.to_string();
                        changed = true;
                    }
                    let fallback_item_status = if entry.status == "paused" {
                        "paused"
                    } else {
                        "queued"
                    };
                    for item in &mut entry.episode_items {
                        if item.status == "downloading" {
                            item.status = fallback_item_status.to_string();
                            item.speed.clear();
                            item.eta.clear();
                            changed = true;
                        }
                    }
                }
                // A pause that raced with the final episode finishing must not leave a
                // fully completed anime behind as a "paused" entry.
                let before = q.len();
                q.retain(|e| {
                    !(e.slug == actual_slug
                        && !e.episode_items.is_empty()
                        && e.episode_items
                            .iter()
                            .all(|i| i.status == "done" || i.status == "skipped"))
                });
                if q.len() != before {
                    changed = true;
                }
            }
            if changed {
                self.queue_persist().await;
            }
        } else if was_stopped {
            // Reset any in-flight episode back to "queued" so resuming later
            // actually retries it instead of leaving it stranded as "downloading".
            let mut changed = false;
            {
                let mut q = self.queue.lock().await;
                if let Some(entry) = q.iter_mut().find(|e| e.slug == actual_slug) {
                    for item in &mut entry.episode_items {
                        if item.status == "downloading" {
                            item.status = "queued".to_string();
                            item.speed.clear();
                            item.eta.clear();
                            changed = true;
                        }
                    }
                }
                let before = q.len();
                q.retain(|e| {
                    !(e.slug == actual_slug
                        && !e.episode_items.is_empty()
                        && e.episode_items
                            .iter()
                            .all(|i| i.status == "done" || i.status == "skipped"))
                });
                if q.len() != before {
                    changed = true;
                }
            }
            if changed {
                self.queue_persist().await;
            }
        }

        let (has_remaining_queued_or_paused, is_cf_pause, has_runnable_queued) = {
            let q = self.queue.lock().await;
            let rem = q
                .iter()
                .find(|e| e.slug == actual_slug)
                .map(|e| {
                    e.episode_items
                        .iter()
                        .any(|i| i.status == "queued" || i.status == "paused")
                })
                .unwrap_or(false);
            let cf_paused = q
                .iter()
                .find(|e| e.slug == actual_slug)
                .map(|e| {
                    e.status == "paused"
                        && (crate::client::is_cloudflare_error(&e.error)
                            || e.episode_items
                                .iter()
                                .any(|i| crate::client::is_cloudflare_error(&i.error)))
                })
                .unwrap_or(false);
            let runnable = !self.queue_hold.load(Ordering::Relaxed)
                && q.iter().any(|e| {
                    e.status == "queued"
                        && (e.episode_items.is_empty()
                            || e.episode_items.iter().any(|i| i.status == "queued"))
                });
            (rem, cf_paused, runnable)
        };

        {
            let mut st = self.state.lock().await;
            st.running = false;
            st.episodes.current = None;
            st.progress = ProgressState::default();
            if was_stopped {
                st.paused = false;
                st.stopped = !suppress_hold;
                st.exit_code = Some(if suppress_hold { 0 } else { 1 });
            } else if was_job_paused {
                st.stopped = false;
                st.exit_code = None;
                st.paused = !is_cf_pause && !has_runnable_queued;
            } else if fetch_failed
                || (failures > 0
                    && st.episodes.completed.is_empty()
                    && !has_remaining_queued_or_paused)
            {
                st.paused = false;
                st.exit_code = Some(1);
            } else {
                st.paused = false;
                st.exit_code = Some(0);
            }
            st.finished_at = Some(chrono::Utc::now().timestamp_millis() as f64 / 1000.0);
        }
        self.bump_state_rev();

        if !was_stopped && !was_job_paused && !fetch_failed {
            if failures > 0 {
                self.log(
                    "error",
                    &format!("Batch finished with {} failed episode(s).", failures),
                )
                .await;
                send_desktop_notification(
                    "PaheFlow Download Warning",
                    &format!(
                        "'{}': batch finished with {} failed episode(s).",
                        anime_title, failures
                    ),
                    true,
                );
            } else {
                self.log("info", "All episodes finished successfully.")
                    .await;
                send_desktop_notification(
                    "PaheFlow Download Complete",
                    &format!(
                        "All requested episodes for '{}' downloaded successfully!",
                        anime_title
                    ),
                    false,
                );
            }
        }
        self.pump_notify.notify_one();
    }
}

fn send_desktop_notification(summary: &str, body: &str, is_error: bool) {
    if which::which("notify-send").is_ok() {
        let mut cmd = std::process::Command::new("notify-send");
        cmd.arg("-a").arg("PaheFlow").arg("-i").arg(if is_error {
            "dialog-warning"
        } else {
            "video-x-generic"
        });
        if is_error {
            cmd.arg("-u").arg("critical");
        }
        cmd.arg(summary).arg(body);
        let _ = cmd.spawn();
    }
}

pub(crate) fn audio_track_matches(track: &str, target: &str) -> bool {
    let t = target.trim().to_lowercase();
    if t.is_empty() || t == "all" || t == "default" {
        return true;
    }
    let s = track.trim().to_lowercase();
    if t == "eng" || t == "dub" || t == "english" {
        s == "eng" || s == "dub" || s == "english"
    } else if t == "jpn" || t == "sub" || t == "japanese" {
        s == "jpn" || s == "sub" || s == "japanese"
    } else {
        s == t
    }
}

/// Resolve the target audio track for a download job.
///
/// AnimePahe marks dual-audio episode rows as `audio: "eng"` even though both
/// Japanese Sub (`jpn`) and English Dub (`eng`) streams live on `/play`.
/// Never infer Dub from the release row's `audio` field — only pick Dub when
/// explicitly requested (`eng`/`dub`) or when the title itself is a Dub listing.
pub(crate) fn resolve_effective_audio(job_audio: &str, anime_is_dub: bool) -> String {
    let norm = job_audio.trim().to_lowercase();
    match norm.as_str() {
        "eng" | "dub" | "english" => "eng".to_string(),
        "jpn" | "sub" | "japanese" => "jpn".to_string(),
        "" | "all" | "default" => {
            if anime_is_dub {
                "eng".to_string()
            } else {
                "jpn".to_string()
            }
        }
        other => other.to_string(),
    }
}

pub(crate) fn select_candidate_sources<'a>(
    sources: &'a [PlaySource],
    resolution: &str,
    audio: &str,
) -> Vec<&'a PlaySource> {
    let mut candidates: Vec<&PlaySource> = sources.iter().collect();

    let lowered = audio.trim().to_lowercase();
    let norm_audio = match lowered.as_str() {
        "dub" | "english" => "eng",
        "sub" | "japanese" | "" | "all" | "default" => "jpn",
        other => other,
    };

    if !norm_audio.is_empty() {
        let audio_matches: Vec<&PlaySource> = candidates
            .iter()
            .cloned()
            .filter(|s| audio_track_matches(&s.audio, norm_audio))
            .collect();
        if !audio_matches.is_empty() {
            candidates = audio_matches;
        }
    }

    let target_res = resolution.trim();
    candidates.sort_by(|a, b| {
        let a_audio_match = !norm_audio.is_empty() && audio_track_matches(&a.audio, norm_audio);
        let b_audio_match = !norm_audio.is_empty() && audio_track_matches(&b.audio, norm_audio);
        if a_audio_match != b_audio_match {
            return b_audio_match.cmp(&a_audio_match);
        }

        let a_res_match = !target_res.is_empty() && a.resolution == target_res;
        let b_res_match = !target_res.is_empty() && b.resolution == target_res;
        if a_res_match != b_res_match {
            return b_res_match.cmp(&a_res_match);
        }

        let a_av1 = a.av1 == "1";
        let b_av1 = b.av1 == "1";
        if a_av1 != b_av1 {
            return a_av1.cmp(&b_av1);
        }

        if a.kwik != b.kwik {
            return b.kwik.cmp(&a.kwik);
        }

        let ar: u32 = a.resolution.parse().unwrap_or(0);
        let br: u32 = b.resolution.parse().unwrap_or(0);
        br.cmp(&ar)
    });

    candidates
}

#[cfg(test)]
fn select_best_source<'a>(
    sources: &'a [PlaySource],
    resolution: &str,
    audio: &str,
) -> Option<&'a PlaySource> {
    select_candidate_sources(sources, resolution, audio)
        .into_iter()
        .next()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn download_slot_waits_and_reacquires_after_release() {
        let active = Arc::new(std::sync::atomic::AtomicUsize::new(1));
        let notify = Arc::new(tokio::sync::Notify::new());
        let slot = Arc::new(DownloadSlot::new(active.clone(), notify.clone(), 1));
        assert!(slot.is_held());

        let waiter = {
            let slot = slot.clone();
            tokio::spawn(async move { slot.acquire().await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            active.load(Ordering::Acquire),
            1,
            "acquire must wait while the slot is held"
        );

        slot.release();
        tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("acquire should complete after release")
            .unwrap();
        assert_eq!(active.load(Ordering::Acquire), 1, "slot is held again");
        assert!(slot.is_held());
    }

    /// queue_file_path() resolves through ANIMEPAHE_GUI_DATA_DIR; tests that
    /// touch it serialize on this lock (std Mutex, not tokio, is intentional).
    static DATA_DIR_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Point data_dir at a fresh temp dir. The caller keeps the returned
    /// guard alive for the whole test so parallel tests cannot remove the
    /// env var mid-test.
    fn with_data_dir(test_id: &str) -> (std::sync::MutexGuard<'static, ()>, PathBuf) {
        let guard = DATA_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir =
            std::env::temp_dir().join(format!("paheflow_queue_{}_{}", test_id, fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("ANIMEPAHE_GUI_DATA_DIR", &dir);
        (guard, dir)
    }

    fn release_data_dir(dir: &Path) {
        std::env::remove_var("ANIMEPAHE_GUI_DATA_DIR");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Build a bare Runner without touching the real `queue.json`: the
    /// ANIMEPAHE_GUI_DATA_DIR override is taken by the caller.
    async fn runner_with(
        entries: Vec<QueueEntry>,
        running: bool,
        stopped: bool,
        exit_code: Option<i32>,
        job_slug: &str,
    ) -> Runner {
        let runner = Runner::new();
        *runner.queue.lock().await = entries;
        {
            let mut st = runner.state.lock().await;
            st.running = running;
            st.stopped = stopped;
            st.exit_code = exit_code;
            st.anime.slug = job_slug.to_string();
        }
        runner
    }

    #[test]
    fn rejects_unsafe_slugs() {
        assert!(valid_slug("92c6126b-c9ad-e1be-81d8-71f159c422b0"));
        assert!(valid_slug("abc_DEF-123"));
        assert!(!valid_slug(""));
        assert!(!valid_slug("../etc/passwd"));
        assert!(!valid_slug("slug?x=1"));
        assert!(!valid_slug("slug/with/slashes"));
    }

    #[test]
    fn sanitizes_anime_folder_names() {
        assert_eq!(sanitize_folder_name("Frieren", "fallback"), "Frieren");
        assert_eq!(sanitize_folder_name("../../etc", "fallback"), "etc");
        assert_eq!(
            sanitize_folder_name("Show / Season 1", "fallback"),
            "Show Season 1"
        );
        assert_eq!(
            sanitize_folder_name("Anitore! XX: Hitotsu Yane no Shita de Specials", "fallback"),
            "Anitore! XX Hitotsu Yane no Shita de Specials"
        );
        assert_eq!(
            sanitize_folder_name("Fate/stay night: Heaven's Feel", "fallback"),
            "Fate stay night Heaven's Feel"
        );
        assert_eq!(sanitize_folder_name("src", "fallback"), "fallback (anime)");
        assert_eq!(sanitize_folder_name("CON", "fallback"), "fallback (anime)");
        assert_eq!(
            sanitize_folder_name("nul.txt", "fallback"),
            "fallback (anime)"
        );
        assert_eq!(sanitize_folder_name("COM1", "aux"), "anime (anime)");
        assert_eq!(sanitize_folder_name("..", "fallback"), "fallback");
        assert_eq!(sanitize_folder_name("   ", "fallback"), "fallback");
    }

    #[test]
    fn sanitizes_episode_file_names() {
        assert_eq!(sanitize_episode_label("12"), "12");
        assert_eq!(sanitize_episode_label("../evil"), "_evil");
        assert_eq!(sanitize_episode_label("SP: 1"), "SP_ 1");
        assert_eq!(sanitize_episode_label("12*special?"), "12_special_");
        assert_eq!(sanitize_episode_label(".."), "episode");
        assert_eq!(sanitize_episode_label(""), "episode");
    }

    #[test]
    fn generates_audio_aware_episode_filenames() {
        assert_eq!(episode_filename("1", false), "1.mp4");
        assert_eq!(episode_filename("1", true), "1 (Dub).mp4");
        assert_eq!(episode_filename("02", false), "02.mp4");
        assert_eq!(episode_filename("02", true), "02 (Dub).mp4");
        assert_eq!(episode_filename("12.5", false), "12.5.mp4");
        assert_eq!(episode_filename("12.5", true), "12.5 (Dub).mp4");
    }

    #[test]
    fn test_ep_matches() {
        assert!(ep_matches("0", "0"));
        assert!(ep_matches("00", "0"));
        assert!(ep_matches("01", "1"));
        assert!(ep_matches("1", "01"));
        assert!(ep_matches("12.5", "12.5"));
        assert!(!ep_matches("0", ""));
        assert!(!ep_matches("", "0"));
        assert!(!ep_matches("1", "2"));
    }

    #[test]
    fn test_select_candidate_sources_prioritizes_non_av1_and_audio() {
        let s1 = PlaySource {
            url: "https://kwik.cx/e1".to_string(),
            resolution: "1080".to_string(),
            audio: "jpn".to_string(),
            av1: "1".to_string(),
            kwik: true,
            filesize: None,
        };
        let s2 = PlaySource {
            url: "https://kwik.cx/e2".to_string(),
            resolution: "1080".to_string(),
            audio: "jpn".to_string(),
            av1: "0".to_string(),
            kwik: true,
            filesize: None,
        };
        let s3 = PlaySource {
            url: "https://kwik.cx/e3".to_string(),
            resolution: "720".to_string(),
            audio: "eng".to_string(),
            av1: "0".to_string(),
            kwik: true,
            filesize: None,
        };
        let sources = vec![s1, s2, s3];
        let chosen = select_best_source(&sources, "1080", "jpn").unwrap();
        assert_eq!(chosen.url, "https://kwik.cx/e2");

        let dub_chosen = select_best_source(&sources, "720", "eng").unwrap();
        assert_eq!(dub_chosen.url, "https://kwik.cx/e3");
    }

    #[test]
    fn test_select_candidate_sources_picks_dub_when_same_resolution() {
        let s_sub = PlaySource {
            url: "https://kwik.cx/sub720".to_string(),
            resolution: "720".to_string(),
            audio: "jpn".to_string(),
            av1: "0".to_string(),
            kwik: true,
            filesize: None,
        };
        let s_dub = PlaySource {
            url: "https://kwik.cx/dub720".to_string(),
            resolution: "720".to_string(),
            audio: "eng".to_string(),
            av1: "0".to_string(),
            kwik: true,
            filesize: None,
        };
        // Even if sub is first in the list, selecting "dub" or "eng" must pick s_dub
        let sources = vec![s_sub, s_dub];
        let chosen_eng = select_best_source(&sources, "720", "eng").unwrap();
        assert_eq!(chosen_eng.url, "https://kwik.cx/dub720");

        let chosen_dub = select_best_source(&sources, "720", "dub").unwrap();
        assert_eq!(chosen_dub.url, "https://kwik.cx/dub720");

        // Default (empty) audio must prefer Sub (jpn) even when dub is listed first
        let dub_first = vec![sources[1].clone(), sources[0].clone()];
        let chosen_default = select_best_source(&dub_first, "720", "").unwrap();
        assert_eq!(chosen_default.url, "https://kwik.cx/sub720");

        // And fall back to Dub if only Dub sources exist
        let dub_only = vec![sources[1].clone()];
        let chosen_fallback = select_best_source(&dub_only, "720", "").unwrap();
        assert_eq!(chosen_fallback.url, "https://kwik.cx/dub720");
    }

    #[test]
    fn test_resolve_effective_audio_defaults_to_sub() {
        assert_eq!(resolve_effective_audio("", false), "jpn");
        assert_eq!(resolve_effective_audio("", true), "eng");
        assert_eq!(resolve_effective_audio("sub", true), "jpn");
        assert_eq!(resolve_effective_audio("jpn", false), "jpn");
        assert_eq!(resolve_effective_audio("dub", false), "eng");
        assert_eq!(resolve_effective_audio("eng", false), "eng");
    }

    #[test]
    fn test_audio_track_matches() {
        assert!(audio_track_matches("eng", "dub"));
        assert!(audio_track_matches("dub", "eng"));
        assert!(audio_track_matches("English", "dub"));
        assert!(audio_track_matches("jpn", "sub"));
        assert!(audio_track_matches("sub", "jpn"));
        assert!(audio_track_matches("Japanese", "sub"));
        assert!(audio_track_matches("any", ""));
        assert!(!audio_track_matches("jpn", "eng"));
        assert!(!audio_track_matches("eng", "jpn"));
    }

    #[test]
    fn test_probe_dir_writable() {
        let temp = std::env::temp_dir().join(format!("paheflow_test_{}", fastrand::u32(..)));
        assert!(probe_dir_writable(&temp));

        let blocker_file = temp.join("not_a_dir");
        std::fs::write(&blocker_file, b"file").unwrap();
        let non_writable = blocker_file.join("probe_fail_test");
        assert!(!probe_dir_writable(&non_writable));

        let _ = std::fs::remove_dir_all(&temp);
    }

    /* ─────────────────── download queue ─────────────────── */

    fn queue_entry(id: u64, slug: &str, status: &str) -> QueueEntry {
        QueueEntry {
            id,
            slug: slug.to_string(),
            title: format!("Anime {}", slug),
            episodes: "*".to_string(),
            resolution: String::new(),
            audio: String::new(),
            replace: false,
            list_only: false,
            status: status.to_string(),
            error: String::new(),
            added_at: 0.0,
            episode_items: Vec::new(),
            expanded_from_releases: false,
        }
    }

    #[test]
    fn queue_entry_serializes_camel_case() {
        let entry = QueueEntry {
            list_only: true,
            added_at: 12.5,
            ..queue_entry(1, "abc", "queued")
        };
        let json = serde_json::to_string(&entry).unwrap();
        assert!(json.contains("\"listOnly\":true"), "json: {}", json);
        assert!(json.contains("\"addedAt\":12.5"), "json: {}", json);
        let back: QueueEntry = serde_json::from_str(&json).unwrap();
        assert!(back.list_only);
        // Missing error field must not break deserialization.
        let minimal: QueueEntry =
            serde_json::from_str("{\"id\":7,\"slug\":\"x\",\"title\":\"t\",\"episodes\":\"*\",\"resolution\":\"\",\"audio\":\"\",\"replace\":false,\"listOnly\":false,\"status\":\"queued\",\"addedAt\":0}").unwrap();
        assert_eq!(minimal.id, 7);
        assert!(minimal.error.is_empty());
    }

    #[test]
    fn queue_file_roundtrip_normalizes_downloading() {
        let dir = std::env::temp_dir().join(format!("paheflow_queue_test_{}", fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("queue.json");
        let mut downloading_entry = queue_entry(2, "b", "downloading");
        downloading_entry.episode_items = vec![
            EpisodeItem {
                ep_id: "1".to_string(),
                label: "EP 01".to_string(),
                status: "done".to_string(),
                percent: 100.0,
                speed: String::new(),
                eta: String::new(),
                size: "120 MiB".to_string(),
                error: String::new(),
            },
            EpisodeItem {
                ep_id: "2".to_string(),
                label: "EP 02".to_string(),
                status: "downloading".to_string(),
                percent: 45.0,
                speed: "4.2 MiB/s".to_string(),
                eta: "00:12".to_string(),
                size: "54 MiB".to_string(),
                error: String::new(),
            },
        ];
        let file = QueueFile {
            version: 1,
            hold: true,
            next_id: 3,
            entries: vec![queue_entry(1, "a", "queued"), downloading_entry],
        };
        save_queue_file(&path, &file).expect("save queue file");

        let loaded = load_queue_file(&path);
        assert_eq!(loaded.version, 1);
        assert!(loaded.hold);
        assert_eq!(loaded.next_id, 3);
        assert_eq!(loaded.entries.len(), 2);
        assert_eq!(loaded.entries[0].status, "queued");
        // A crash mid-download can never leave a wedged "downloading" mark.
        assert_eq!(loaded.entries[1].status, "queued");
        assert_eq!(loaded.entries[1].episode_items[0].status, "done");
        assert_eq!(loaded.entries[1].episode_items[1].status, "queued");
        assert_eq!(loaded.entries[1].episode_items[1].percent, 45.0);
        assert_eq!(loaded.entries[1].episode_items[1].size, "54 MiB");
        assert!(loaded.entries[1].episode_items[1].speed.is_empty());
        assert!(loaded.entries[1].episode_items[1].eta.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_queue_file_tolerates_missing_and_corrupt() {
        let missing = load_queue_file(Path::new("/nonexistent/dir/queue.json"));
        assert!(missing.entries.is_empty());
        assert!(!missing.hold);

        let dir = std::env::temp_dir().join(format!("paheflow_queue_bad_{}", fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("queue.json");
        std::fs::write(&path, b"{not json").unwrap();
        let loaded = load_queue_file(&path);
        assert!(loaded.entries.is_empty());
        assert_eq!(loaded.version, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn queue_file_rejects_path_escape_in_slug() {
        // slugs are validated by valid_slug before reaching the store, and
        // the store only ever serializes them to JSON — but a hand-edited
        // queue.json must not crash loading either.
        let dir = std::env::temp_dir().join(format!("paheflow_queue_evil_{}", fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("queue.json");
        let file = QueueFile {
            entries: vec![queue_entry(1, "../../etc/passwd", "queued")],
            next_id: 2,
            ..QueueFile::default()
        };
        save_queue_file(&path, &file).unwrap();
        assert_eq!(load_queue_file(&path).entries.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!valid_slug("../../etc/passwd"));
    }

    #[test]
    fn pump_starts_queued_entry_only_when_idle_and_not_held() {
        let entries = vec![queue_entry(1, "a", "queued"), queue_entry(2, "b", "queued")];
        assert_eq!(
            pump_decision(false, false, None, "", false, &entries),
            PumpDecision::Start { id: 1 }
        );
        assert_eq!(
            pump_decision(true, false, None, "a", false, &entries),
            PumpDecision::Idle
        );
        assert_eq!(
            pump_decision(false, false, None, "", true, &entries),
            PumpDecision::Idle
        );
        assert_eq!(
            pump_decision(false, false, Some(0), "", false, &[]),
            PumpDecision::Idle
        );
    }

    #[test]
    fn pump_reaps_finished_queue_job() {
        let entries = vec![
            queue_entry(1, "a", "downloading"),
            queue_entry(2, "b", "queued"),
        ];
        // Success: entry removed when all episodes are done or episode_items is empty.
        assert_eq!(
            pump_decision(false, false, Some(0), "a", false, &entries),
            PumpDecision::DropDone { id: 1 }
        );
        // Failure: entry marked failed.
        assert_eq!(
            pump_decision(false, false, Some(1), "a", false, &entries),
            PumpDecision::MarkFailed { id: 1 }
        );
        // Manual stop: entry goes back to queued.
        assert_eq!(
            pump_decision(false, true, Some(1), "a", false, &entries),
            PumpDecision::Requeue { id: 1 }
        );
    }

    #[test]
    fn pump_granular_episode_queue_decisions() {
        // 1. Requeue if finished with Some(0) but some episodes were paused
        let mut entry1 = queue_entry(1, "a", "downloading");
        entry1.episode_items = vec![
            EpisodeItem {
                ep_id: "1".to_string(),
                label: "EP 01".to_string(),
                status: "done".to_string(),
                percent: 100.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            },
            EpisodeItem {
                ep_id: "2".to_string(),
                label: "EP 02".to_string(),
                status: "paused".to_string(),
                percent: 0.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            },
        ];
        assert_eq!(
            pump_decision(false, false, Some(0), "a", false, &[entry1.clone()]),
            PumpDecision::RequeueIncomplete { id: 1 }
        );

        // 2. Skip entry if all of its remaining episodes are paused
        entry1.status = "queued".to_string();
        entry1.episode_items[0].status = "done".to_string();
        entry1.episode_items[1].status = "paused".to_string();

        let mut entry2 = queue_entry(2, "b", "queued");
        entry2.episode_items = vec![EpisodeItem {
            ep_id: "1".to_string(),
            label: "EP 01".to_string(),
            status: "queued".to_string(),
            percent: 0.0,
            speed: String::new(),
            eta: String::new(),
            size: String::new(),
            error: String::new(),
        }];
        assert_eq!(
            pump_decision(
                false,
                false,
                None,
                "",
                false,
                &[entry1.clone(), entry2.clone()]
            ),
            PumpDecision::Start { id: 2 }
        );

        // 3. Drop entry when all episodes are done
        entry1.status = "downloading".to_string();
        entry1.episode_items[1].status = "done".to_string();
        assert_eq!(
            pump_decision(false, false, Some(0), "a", false, &[entry1]),
            PumpDecision::DropDone { id: 1 }
        );
    }

    #[test]
    fn pump_holds_after_manual_stop_of_other_job() {
        let entries = vec![queue_entry(1, "a", "queued"), queue_entry(2, "b", "failed")];
        // Stopping a manual job while queued entries exist pauses the queue…
        assert_eq!(
            pump_decision(false, true, Some(0), "other", false, &entries),
            PumpDecision::HoldAfterStop
        );
        // …but only once: while already on hold there is nothing to decide.
        assert_eq!(
            pump_decision(false, true, Some(0), "other", true, &entries),
            PumpDecision::Idle
        );
        // A normally finished manual job does not pause the queue.
        assert_eq!(
            pump_decision(false, false, Some(0), "other", false, &entries),
            PumpDecision::Start { id: 1 }
        );
    }

    #[test]
    fn pump_reverts_stale_downloading_mark() {
        let entries = vec![queue_entry(1, "a", "downloading")];
        // App restarted mid-download: engine idle, job data is default.
        assert_eq!(
            pump_decision(false, false, None, "", false, &entries),
            PumpDecision::RevertStale { id: 1 }
        );
        // Entry marked, but a different job (manually started) is running.
        assert_eq!(
            pump_decision(true, false, None, "other", false, &entries),
            PumpDecision::Idle
        );
        // Entry marked, engine idle, job never ran for this slug.
        assert_eq!(
            pump_decision(false, false, Some(0), "other", false, &entries),
            PumpDecision::RevertStale { id: 1 }
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn runner_queue_ops_work_with_persistence() {
        let (_env_guard, dir) = with_data_dir("runner");

        let runner = Runner::new();
        let (msg, updated) = runner
            .queue_add(&serde_json::json!({ "slug": "abc-1", "title": "Test Anime" }))
            .await
            .expect("queue add");
        assert!(!updated, "first add should not be an update");
        assert!(msg.contains("position 1"));

        // Duplicate slug updates the entry instead of queueing twice.
        let (msg2, updated2) = runner
            .queue_add(
                &serde_json::json!({ "slug": "abc-1", "title": "Test Anime", "episodes": "1-4" }),
            )
            .await
            .expect("queue update");
        assert!(updated2, "duplicate slug should update");
        assert!(msg2.contains("options updated"));

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue.len(), 1);
        assert_eq!(snap.queue[0].episodes, "1-4");
        assert_eq!(snap.queue[0].status, "queued");

        // Removal + persistence round trip through a fresh Runner.
        runner.queue_remove("abc-1").await.expect("queue remove");
        let file_on_disk = load_queue_file(&queue_file_path());
        assert!(file_on_disk.entries.is_empty());
        assert!(file_on_disk.next_id >= 1);

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn queue_tick_requeues_and_holds_on_manual_stop() {
        let (_env_guard, dir) = with_data_dir("stop");

        let runner = runner_with(
            vec![
                queue_entry(1, "abc", "downloading"),
                queue_entry(2, "b", "queued"),
            ],
            false,
            true,
            Some(1),
            "abc",
        )
        .await;
        runner.queue_tick(HttpClient::new()).await;

        let snap = runner.snapshot(false).await;
        assert_eq!(
            snap.queue[0].status, "queued",
            "stopped entry goes back to the queue"
        );
        assert!(snap.queue[0].error.is_empty());
        assert_eq!(snap.queue[1].status, "queued");
        assert!(snap.queue_hold, "manual stop must hold the queue");
        assert!(
            load_queue_file(&queue_file_path()).hold,
            "hold is persisted"
        );

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn queue_tick_marks_failed_and_drops_on_success() {
        let (_env_guard, dir) = with_data_dir("fail");

        // Failure: entry stays visible as failed, queue not held, next entry may start.
        let runner = runner_with(
            vec![
                queue_entry(1, "abc", "downloading"),
                queue_entry(2, "b", "queued"),
            ],
            false,
            false,
            Some(1),
            "abc",
        )
        .await;
        runner.queue_tick(HttpClient::new()).await;
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "failed");
        assert_eq!(snap.queue[0].error, "Download failed (exit 1)");
        assert!(!snap.queue_hold);

        // Success: the entry is reaped entirely.
        let runner = runner_with(
            vec![queue_entry(7, "abc", "downloading")],
            false,
            false,
            Some(0),
            "abc",
        )
        .await;
        runner.queue_tick(HttpClient::new()).await;
        let snap = runner.snapshot(false).await;
        assert!(snap.queue.is_empty(), "successful queue entry is removed");
        assert_eq!(load_queue_file(&queue_file_path()).entries.len(), 0);

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_episode_level_queue_controls() {
        let (_env_guard, dir) = with_data_dir("ep_controls");
        let runner = Runner::new();
        runner
            .queue_add(&serde_json::json!({
                "slug": "naruto-1",
                "title": "Naruto",
                "episodes": "1,2,3,4"
            }))
            .await
            .unwrap();

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue.len(), 1);
        let qid = snap.queue[0].id;
        assert_eq!(snap.queue[0].episode_items.len(), 4);
        assert_eq!(snap.queue[0].episode_items[0].ep_id, "1");
        assert_eq!(snap.queue[0].episode_items[0].status, "queued");

        // Pause episode 2
        runner
            .queue_ep_set_status(qid, "2", "paused")
            .await
            .unwrap();
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].episode_items[1].status, "paused");

        // Move episode 3 up
        runner.queue_ep_move_up(qid, "3").await.unwrap();
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].episode_items[1].ep_id, "3");

        // Remove episode 4
        runner.queue_ep_remove(qid, "4").await.unwrap();
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].episode_items.len(), 3);

        // Pause group
        runner.queue_group_set_status(qid, "paused").await.unwrap();
        let snap = runner.snapshot(false).await;
        assert!(snap.queue[0]
            .episode_items
            .iter()
            .all(|i| i.status == "paused"));

        // Resume group
        runner.queue_group_set_status(qid, "queued").await.unwrap();
        let snap = runner.snapshot(false).await;
        assert!(snap.queue[0]
            .episode_items
            .iter()
            .all(|i| i.status == "queued"));

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_pause_active_episode_signals_cancel_and_keeps_queue_active() {
        let (_env_guard, dir) = with_data_dir("pause_active");
        let runner = Runner::new();
        runner
            .queue_add(&serde_json::json!({
                "slug": "onepiece-1",
                "title": "One Piece",
                "episodes": "1,2,3"
            }))
            .await
            .unwrap();

        let snap = runner.snapshot(false).await;
        let qid = snap.queue[0].id;

        // Simulate active download on episode 1
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
            q[0].episode_items[0].status = "downloading".to_string();
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = "onepiece-1".to_string();
            st.episodes.current = Some("1".to_string());
        }

        // Pause the active episode 1
        runner
            .queue_ep_set_status(qid, "1", "paused")
            .await
            .unwrap();

        // Check ep_cancel_signal is triggered to stop episode 1 without freezing runner
        assert!(runner.ep_cancel_signal.load(Ordering::Relaxed));
        // Global queue hold must remain FALSE so episode 2 can download
        assert!(!runner.queue_hold.load(Ordering::Relaxed));

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].episode_items[0].status, "paused");
        assert_eq!(snap.queue[0].episode_items[1].status, "queued");

        // Now test RequeueIncomplete when job completes unpaused episodes:
        let mut entry1 = snap.queue[0].clone();
        entry1.episode_items[0].status = "paused".to_string();
        entry1.episode_items[1].status = "done".to_string();
        entry1.episode_items[2].status = "done".to_string();

        let entry2 = queue_entry(2, "other-anime", "queued");

        let decision = pump_decision(
            false,
            false,
            Some(0),
            "onepiece-1",
            false,
            &[entry1, entry2],
        );
        // Must requeue without hold
        assert_eq!(decision, PumpDecision::RequeueIncomplete { id: qid });

        release_data_dir(&dir);
    }

    /// Queue one anime with the given episodes and mark episode 1 as the active download.
    async fn runner_with_active_ep1(slug: &str, episodes: &str) -> (Runner, u64) {
        let runner = Runner::new();
        runner
            .queue_add(&serde_json::json!({
                "slug": slug,
                "title": slug,
                "episodes": episodes
            }))
            .await
            .unwrap();
        let qid = runner.snapshot(false).await.queue[0].id;
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
            q[0].episode_items[0].status = "downloading".to_string();
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = slug.to_string();
            st.episodes.current = Some("1".to_string());
        }
        (runner, qid)
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_pausing_waiting_episode_keeps_active_anime_downloading() {
        let (_env_guard, dir) = with_data_dir("pause_waiting_ep");
        let (runner, qid) = runner_with_active_ep1("anime-w", "1,2").await;

        // EP1 is downloading, EP2 is waiting: pausing EP2 must NOT pause the anime
        // (EP1 is still being downloaded).
        runner
            .queue_ep_set_status(qid, "2", "paused")
            .await
            .unwrap();
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "downloading");
        assert_eq!(snap.queue[0].episode_items[1].status, "paused");
        assert!(!runner.job_pause_signal.load(Ordering::Relaxed));
        assert!(!runner.ep_cancel_signal.load(Ordering::Relaxed));

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_finished_episode_cannot_be_paused() {
        let (_env_guard, dir) = with_data_dir("pause_done_ep");
        let runner = Runner::new();
        runner
            .queue_add(&serde_json::json!({
                "slug": "anime-d",
                "title": "Anime D",
                "episodes": "1,2"
            }))
            .await
            .unwrap();
        let qid = runner.snapshot(false).await.queue[0].id;
        runner.queue.lock().await[0].episode_items[0].status = "done".to_string();

        let err = runner
            .queue_ep_set_status(qid, "1", "paused")
            .await
            .unwrap_err();
        assert!(err.contains("already completed"));
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].episode_items[0].status, "done");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_removing_last_active_episode_lets_job_end_naturally() {
        let (_env_guard, dir) = with_data_dir("remove_last_active");
        let (runner, qid) = runner_with_active_ep1("anime-r", "1").await;

        runner.queue_ep_remove(qid, "1").await.unwrap();

        // The active download is cancelled, but the job is not force-paused: it ends on its
        // own so the pump can drop the now-empty entry instead of leaving a paused shell.
        assert!(runner.ep_cancel_signal.load(Ordering::Relaxed));
        assert!(!runner.job_pause_signal.load(Ordering::Relaxed));
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "downloading");
        assert!(snap.queue[0].episode_items.is_empty());

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_removing_active_episode_with_paused_siblings_pauses_anime() {
        let (_env_guard, dir) = with_data_dir("remove_active_paused_sibling");
        let (runner, qid) = runner_with_active_ep1("anime-s", "1,2").await;
        runner.queue.lock().await[0].episode_items[1].status = "paused".to_string();

        runner.queue_ep_remove(qid, "1").await.unwrap();

        assert!(runner.job_pause_signal.load(Ordering::Relaxed));
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "paused");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_group_resume_does_not_demote_active_anime() {
        let (_env_guard, dir) = with_data_dir("group_resume_active");
        let (runner, qid) = runner_with_active_ep1("anime-g", "1,2,3").await;
        runner.queue.lock().await[0].episode_items[2].status = "paused".to_string();

        runner.queue_group_set_status(qid, "queued").await.unwrap();

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "downloading");
        assert_eq!(snap.queue[0].episode_items[2].status, "queued");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_resume_retries_failed_entry() {
        let (_env_guard, dir) = with_data_dir("resume_failed");
        let runner = Runner::new();
        runner
            .queue_add(&serde_json::json!({
                "slug": "anime-f",
                "title": "Anime F",
                "episodes": "1,2"
            }))
            .await
            .unwrap();
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "failed".to_string();
            q[0].episode_items[0].status = "done".to_string();
            q[0].episode_items[1].status = "failed".to_string();
            q[0].episode_items[1].error = "boom".to_string();
        }

        assert!(runner.resume().await);
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "queued");
        assert_eq!(snap.queue[0].episode_items[0].status, "done");
        assert_eq!(snap.queue[0].episode_items[1].status, "queued");
        assert!(snap.queue[0].episode_items[1].error.is_empty());

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_runner_pause_preserves_progress_and_allows_next_queued_anime() {
        let (_env_guard, dir) = with_data_dir("runner_pause_next");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "anime-a",
                "title": "Anime A",
                "episodes": "1,2"
            }))
            .await
            .unwrap();
        runner
            .queue_add(&serde_json::json!({
                "slug": "anime-b",
                "title": "Anime B",
                "episodes": "1"
            }))
            .await
            .unwrap();

        // Simulate Anime A actively downloading episode 1 at 47.5%
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
            q[0].episode_items[0].status = "downloading".to_string();
        }
        {
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = "anime-a".to_string();
            st.episodes.current = Some("1".to_string());
            st.progress.percent = Some(47.5);
            st.progress.size = Some("45.0 MB / 95.0 MB".to_string());
        }

        // Calling pause() must pause Anime A, preserve partial progress, not set st.paused or stop_signal,
        // and signal job_pause + ep_cancel so the active worker exits cleanly.
        assert!(runner.pause().await);
        assert!(runner.job_pause_signal.load(Ordering::Relaxed));
        assert!(runner.ep_cancel_signal.load(Ordering::Relaxed));
        assert!(!runner.pause_signal.load(Ordering::Relaxed));
        assert!(!runner.stop_signal.load(Ordering::Relaxed));
        assert!(!runner.queue_hold.load(Ordering::Relaxed));

        let snap = runner.snapshot(false).await;
        assert!(!snap.paused);
        assert_eq!(snap.queue[0].status, "paused");
        assert_eq!(snap.queue[0].episode_items[0].status, "paused");
        assert_eq!(snap.queue[0].episode_items[1].status, "paused");
        assert!((snap.queue[0].episode_items[0].percent - 47.5).abs() < 0.01);
        assert_eq!(snap.queue[0].episode_items[0].size, "45.0 MB / 95.0 MB");
        assert_eq!(snap.queue[1].status, "queued");

        // Once the worker drops st.running = false, pump_decision must immediately pick Anime B.
        let decision = pump_decision(false, false, Some(0), "anime-a", false, &snap.queue);
        assert_eq!(
            decision,
            PumpDecision::Start {
                id: snap.queue[1].id
            }
        );

        // Calling resume() when idle must re-queue Anime A and all its paused episodes.
        {
            let mut st = runner.state.lock().await;
            st.running = false;
            st.exit_code = Some(0);
        }
        assert!(runner.resume().await);
        let snap2 = runner.snapshot(false).await;
        assert_eq!(snap2.queue[0].status, "queued");
        assert_eq!(snap2.queue[0].episode_items[0].status, "queued");
        assert_eq!(snap2.queue[0].episode_items[1].status, "queued");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_queue_remove_active_does_not_hold_remaining_queue() {
        let (_env_guard, dir) = with_data_dir("remove_active");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "active-1",
                "title": "Active Anime",
                "episodes": "1,2"
            }))
            .await
            .unwrap();
        runner
            .queue_add(&serde_json::json!({
                "slug": "queued-2",
                "title": "Queued Anime",
                "episodes": "1"
            }))
            .await
            .unwrap();

        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
        }
        {
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = "active-1".to_string();
        }

        runner.queue_remove("active-1").await.unwrap();
        assert!(runner.suppress_hold_on_stop.load(Ordering::Relaxed));
        assert!(runner.stop_signal.load(Ordering::Relaxed));

        // Simulate run_job cleanup seeing suppress_hold_on_stop = true
        let suppress = runner.suppress_hold_on_stop.swap(false, Ordering::Relaxed);
        {
            let mut st = runner.state.lock().await;
            st.running = false;
            st.stopped = !suppress;
            st.exit_code = Some(if suppress { 0 } else { 1 });
        }

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue.len(), 1);
        assert_eq!(snap.queue[0].slug, "queued-2");
        let decision = pump_decision(
            snap.running,
            snap.stopped,
            snap.exit_code,
            &snap.anime.slug,
            snap.queue_hold,
            &snap.queue,
        );
        assert_eq!(
            decision,
            PumpDecision::Start {
                id: snap.queue[0].id
            }
        );

        release_data_dir(&dir);
    }

    #[test]
    fn pump_handles_partial_failure_vs_paused_correctly() {
        // Done + Failed + exit 0 -> MarkFailed (not RequeueIncomplete)
        let mut mixed_fail = queue_entry(1, "a", "downloading");
        mixed_fail.episode_items = vec![
            EpisodeItem {
                ep_id: "1".to_string(),
                label: "EP 01".to_string(),
                status: "done".to_string(),
                percent: 100.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            },
            EpisodeItem {
                ep_id: "2".to_string(),
                label: "EP 02".to_string(),
                status: "failed".to_string(),
                percent: 0.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: "timeout".to_string(),
            },
        ];
        assert_eq!(
            pump_decision(false, false, Some(0), "a", false, &[mixed_fail]),
            PumpDecision::MarkFailed { id: 1 }
        );

        // Failed + Paused + exit 1 -> RequeueIncomplete (preserves paused episode)
        let mut fail_paused = queue_entry(2, "b", "downloading");
        fail_paused.episode_items = vec![
            EpisodeItem {
                ep_id: "1".to_string(),
                label: "EP 01".to_string(),
                status: "failed".to_string(),
                percent: 0.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: "timeout".to_string(),
            },
            EpisodeItem {
                ep_id: "2".to_string(),
                label: "EP 02".to_string(),
                status: "paused".to_string(),
                percent: 30.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            },
        ];
        assert_eq!(
            pump_decision(false, false, Some(1), "b", false, &[fail_paused]),
            PumpDecision::RequeueIncomplete { id: 2 }
        );
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_queue_add_merges_active_and_paused_entries() {
        let (_env_guard, dir) = with_data_dir("merge_add");
        let runner = Runner::new();

        // Add episode 1 and mark it downloading
        runner
            .queue_add(&serde_json::json!({
                "slug": "show-1",
                "title": "Show 1",
                "episodes": "1"
            }))
            .await
            .unwrap();
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
        }

        // Adding episode 2 to actively downloading anime merges it in
        let (msg, updated) = runner
            .queue_add(&serde_json::json!({
                "slug": "show-1",
                "title": "Show 1",
                "episodes": "2"
            }))
            .await
            .unwrap();
        assert!(updated);
        assert!(msg.contains("Added/queued 1 episode"));
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].episode_items.len(), 2);
        assert_eq!(snap.queue[0].episode_items[1].ep_id, "2");
        assert_eq!(snap.queue[0].episode_items[1].status, "queued");

        // Pause episode 1 at 50%, mark entry paused, then add episode 3 -> preserves done/paused and adds 3
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "paused".to_string();
            q[0].episode_items[0].status = "done".to_string();
            q[0].episode_items[0].percent = 100.0;
            q[0].episode_items[1].status = "paused".to_string();
            q[0].episode_items[1].percent = 50.0;
        }
        runner
            .queue_add(&serde_json::json!({
                "slug": "show-1",
                "title": "Show 1",
                "episodes": "2,3"
            }))
            .await
            .unwrap();
        let snap2 = runner.snapshot(false).await;
        assert_eq!(snap2.queue[0].status, "queued");
        assert_eq!(snap2.queue[0].episode_items.len(), 3);
        assert_eq!(snap2.queue[0].episode_items[0].status, "done");
        assert_eq!(snap2.queue[0].episode_items[1].status, "queued");
        assert_eq!(snap2.queue[0].episode_items[2].status, "queued");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_queue_set_hold_pauses_active_job_and_keeps_queued_for_resume() {
        let (_env_guard, dir) = with_data_dir("queue_hold_active");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "hold-show",
                "title": "Hold Show",
                "episodes": "1,2"
            }))
            .await
            .unwrap();

        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
            q[0].episode_items[0].status = "downloading".to_string();
        }
        {
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = "hold-show".to_string();
            st.episodes.current = Some("1".to_string());
            st.progress.percent = Some(62.5);
            st.progress.size = Some("60.0 MiB".to_string());
        }

        // Calling queue_set_hold(true) must immediately signal active job & episode to stop,
        // revert active entry + episode back to queued, and preserve partial progress.
        runner.queue_set_hold(true).await;

        assert!(runner.queue_hold.load(Ordering::Relaxed));
        assert!(runner.job_pause_signal.load(Ordering::Relaxed));
        assert!(runner.ep_cancel_signal.load(Ordering::Relaxed));

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "queued");
        assert_eq!(snap.queue[0].episode_items[0].status, "queued");
        assert!((snap.queue[0].episode_items[0].percent - 62.5).abs() < 0.01);
        assert_eq!(snap.queue[0].episode_items[0].size, "60.0 MiB");
        assert_eq!(snap.queue[0].episode_items[1].status, "queued");

        // Resuming the queue clears queue_hold and allows the pump to start right from EP 1.
        runner.queue_set_hold(false).await;
        let snap2 = runner.snapshot(false).await;
        assert!(!snap2.queue_hold);
        assert_eq!(
            pump_decision(false, false, Some(0), "hold-show", false, &snap2.queue),
            PumpDecision::Start {
                id: snap2.queue[0].id
            }
        );

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_handle_ep_paused_does_not_clobber_resumed_queued_item() {
        let (_env_guard, dir) = with_data_dir("handle_ep_paused_queued");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "race-show",
                "title": "Race Show",
                "episodes": "1"
            }))
            .await
            .unwrap();

        {
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = "race-show".to_string();
            st.episodes.current = Some("1".to_string());
            st.progress.percent = Some(33.3);
            st.progress.size = Some("30.0 MiB".to_string());
        }

        // Suppose user re-queued EP 1 (e.g., queue_set_hold or quick pause+resume)
        // before the worker's handle_ep_paused runs.
        let helper = RunnerHelper {
            state: runner.state.clone(),
            queue: runner.queue.clone(),
            queue_hold: runner.queue_hold.clone(),
            queue_next_id: runner.queue_next_id.clone(),
            stop: runner.stop_signal.clone(),
            pause: runner.pause_signal.clone(),
            ep_cancel: runner.ep_cancel_signal.clone(),
            cancelled_eps: runner.cancelled_eps.clone(),
            job_pause: runner.job_pause_signal.clone(),
            suppress_hold_on_stop: runner.suppress_hold_on_stop.clone(),
            pause_notify: runner.pause_notify.clone(),
            pump_notify: runner.pump_notify.clone(),
            seq: runner.seq.clone(),
            state_rev: runner.state_rev.clone(),
            event_tx: runner.event_tx.clone(),
            logs: runner.logs.clone(),
            persist_lock: runner.persist_lock.clone(),
        };

        helper.handle_ep_paused("race-show", "1").await;

        let snap = runner.snapshot(false).await;
        // Status must remain "queued" while still capturing the latest percent/size.
        assert_eq!(snap.queue[0].episode_items[0].status, "queued");
        assert!((snap.queue[0].episode_items[0].percent - 33.3).abs() < 0.01);
        assert_eq!(snap.queue[0].episode_items[0].size, "30.0 MiB");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_pause_for_cloudflare_and_resume_unblocks_all_cf_entries() {
        let (_env_guard, dir) = with_data_dir("cf_pause_resume");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "cf-show-1",
                "title": "CF Show 1",
                "episodes": "1,2"
            }))
            .await
            .unwrap();
        runner
            .queue_add(&serde_json::json!({
                "slug": "cf-show-2",
                "title": "CF Show 2",
                "episodes": "1"
            }))
            .await
            .unwrap();

        // Mark second show as already CF-paused from an earlier attempt
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
            q[0].episode_items[0].status = "downloading".to_string();
            q[1].status = "paused".to_string();
            q[1].error = "Cloudflare is challenging this request (HTTP 403 challenge).".to_string();
            q[1].episode_items[0].status = "paused".to_string();
            q[1].episode_items[0].error = q[1].error.clone();
        }
        {
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = "cf-show-1".to_string();
            st.episodes.current = Some("1".to_string());
        }

        let helper = RunnerHelper {
            state: runner.state.clone(),
            queue: runner.queue.clone(),
            queue_hold: runner.queue_hold.clone(),
            queue_next_id: runner.queue_next_id.clone(),
            stop: runner.stop_signal.clone(),
            pause: runner.pause_signal.clone(),
            ep_cancel: runner.ep_cancel_signal.clone(),
            cancelled_eps: runner.cancelled_eps.clone(),
            job_pause: runner.job_pause_signal.clone(),
            suppress_hold_on_stop: runner.suppress_hold_on_stop.clone(),
            pause_notify: runner.pause_notify.clone(),
            pump_notify: runner.pump_notify.clone(),
            seq: runner.seq.clone(),
            state_rev: runner.state_rev.clone(),
            event_tx: runner.event_tx.clone(),
            logs: runner.logs.clone(),
            persist_lock: runner.persist_lock.clone(),
        };

        helper
            .pause_for_cloudflare(
                "cf-show-1",
                "CF Show 1",
                Some("1"),
                "Cloudflare is challenging this request (HTTP 403 challenge).",
            )
            .await;

        assert!(runner.job_pause_signal.load(Ordering::Relaxed));
        assert!(runner.queue_hold.load(Ordering::Relaxed));
        {
            let mut st = runner.state.lock().await;
            assert!(!st.paused, "CF pause must not set st.paused = true");
            assert!(st.episodes.current.is_none());
            // Simulate run_job epilogue completing
            st.running = false;
            st.exit_code = Some(0);
        }
        runner.job_pause_signal.store(false, Ordering::Relaxed);

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "paused");
        assert_eq!(snap.queue[0].episode_items[0].status, "paused");
        assert!(snap.queue_hold);

        // Resuming after solving Cloudflare must unpause BOTH CF-paused entries and clear hold.
        assert!(runner.resume().await);
        let snap2 = runner.snapshot(false).await;
        assert!(!snap2.queue_hold);
        assert_eq!(snap2.queue[0].status, "queued");
        assert!(snap2.queue[0].error.is_empty());
        assert_eq!(snap2.queue[0].episode_items[0].status, "queued");
        assert!(snap2.queue[0].episode_items[0].error.is_empty());
        assert_eq!(snap2.queue[1].status, "queued");
        assert!(snap2.queue[1].error.is_empty());
        assert_eq!(snap2.queue[1].episode_items[0].status, "queued");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_resume_ignores_intra_job_branch_when_job_pause_active() {
        let (_env_guard, dir) = with_data_dir("resume_job_pause_race");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "race-cf",
                "title": "Race CF",
                "episodes": "1"
            }))
            .await
            .unwrap();

        {
            let mut q = runner.queue.lock().await;
            q[0].status = "paused".to_string();
            q[0].episode_items[0].status = "paused".to_string();
        }
        {
            let mut st = runner.state.lock().await;
            st.running = true;
            st.paused = true;
            st.anime.slug = "race-cf".to_string();
        }
        runner.job_pause_signal.store(true, Ordering::Relaxed);
        runner.queue_hold.store(true, Ordering::Relaxed);

        assert!(runner.resume().await);
        let snap = runner.snapshot(false).await;
        assert!(!snap.paused);
        assert!(!snap.queue_hold);
        assert_eq!(snap.queue[0].status, "queued");
        assert_eq!(snap.queue[0].episode_items[0].status, "queued");

        release_data_dir(&dir);
    }

    #[test]
    fn load_queue_file_normalizes_queued_entry_with_only_paused_items() {
        let dir =
            std::env::temp_dir().join(format!("paheflow_queue_paused_norm_{}", fastrand::u64(..)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("queue.json");

        let mut entry = queue_entry(1, "paused-ep-show", "queued");
        entry.episode_items = vec![
            EpisodeItem {
                ep_id: "1".to_string(),
                label: "EP 01".to_string(),
                status: "done".to_string(),
                percent: 100.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            },
            EpisodeItem {
                ep_id: "2".to_string(),
                label: "EP 02".to_string(),
                status: "paused".to_string(),
                percent: 20.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            },
        ];
        let file = QueueFile {
            version: 1,
            hold: false,
            next_id: 2,
            entries: vec![entry],
        };
        save_queue_file(&path, &file).unwrap();

        let loaded = load_queue_file(&path);
        assert_eq!(loaded.entries[0].status, "paused");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_pause_single_anime_sets_paused_and_resume_restores_queued() {
        let (_env_guard, dir) = with_data_dir("pause_single");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "solo-show",
                "title": "Solo Show",
                "episodes": "1,2"
            }))
            .await
            .unwrap();

        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
            q[0].episode_items[0].status = "downloading".to_string();
        }
        {
            let mut st = runner.state.lock().await;
            st.running = true;
            st.anime.slug = "solo-show".to_string();
            st.episodes.current = Some("1".to_string());
            st.progress.percent = Some(38.0);
        }

        // With no other anime queued, pause() must set st.paused = true immediately.
        assert!(runner.pause().await);
        let snap = runner.snapshot(false).await;
        assert!(snap.paused);
        assert_eq!(snap.queue[0].status, "paused");
        assert_eq!(snap.queue[0].episode_items[0].status, "paused");
        assert_eq!(snap.queue[0].episode_items[1].status, "paused");

        // Simulate run_job winding down after pause (no queued items remain).
        {
            let mut st = runner.state.lock().await;
            st.running = false;
            st.stopped = false;
            st.exit_code = None;
            st.paused = true;
        }
        runner.job_pause_signal.store(false, Ordering::Relaxed);
        runner.ep_cancel_signal.store(false, Ordering::Relaxed);

        // resume() restores queued state and clears st.paused.
        assert!(runner.resume().await);
        let snap2 = runner.snapshot(false).await;
        assert!(!snap2.paused);
        assert!(!snap2.queue_hold);
        assert_eq!(snap2.queue[0].status, "queued");
        assert_eq!(snap2.queue[0].episode_items[0].status, "queued");
        assert_eq!(snap2.queue[0].episode_items[1].status, "queued");
        assert_eq!(
            pump_decision(false, false, None, "solo-show", false, &snap2.queue),
            PumpDecision::Start {
                id: snap2.queue[0].id
            }
        );

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_queue_resume_all_unpauses_when_nothing_runnable() {
        let (_env_guard, dir) = with_data_dir("resume_all");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "p-show-1",
                "title": "P Show 1",
                "episodes": "1"
            }))
            .await
            .unwrap();
        runner
            .queue_add(&serde_json::json!({
                "slug": "p-show-2",
                "title": "P Show 2",
                "episodes": "1"
            }))
            .await
            .unwrap();

        let qid1 = runner.snapshot(false).await.queue[0].id;
        let qid2 = runner.snapshot(false).await.queue[1].id;
        runner.queue_group_set_status(qid1, "paused").await.unwrap();
        runner.queue_group_set_status(qid2, "paused").await.unwrap();
        runner.queue_set_hold(true).await;

        assert!(runner.queue_resume_all().await);
        let snap = runner.snapshot(false).await;
        assert!(!snap.queue_hold);
        assert!(!snap.paused);
        assert_eq!(snap.queue[0].status, "queued");
        assert_eq!(snap.queue[1].status, "queued");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_pausing_one_concurrent_episode_targets_only_that_episode() {
        let (_env_guard, dir) = with_data_dir("concurrent_ep_pause");
        let (runner, qid) = runner_with_active_ep1("multi-ep", "1,2,3").await;
        {
            let mut q = runner.queue.lock().await;
            q[0].episode_items[1].status = "downloading".to_string();
        }

        // Pausing EP 2 while EP 1 is also concurrently downloading must target only ("multi-ep", "2")
        // without pausing the whole anime or flagging EP 1 as cancelled.
        runner
            .queue_ep_set_status(qid, "2", "paused")
            .await
            .unwrap();
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "downloading");
        assert_eq!(snap.queue[0].episode_items[0].status, "downloading");
        assert_eq!(snap.queue[0].episode_items[1].status, "paused");
        assert_eq!(snap.queue[0].episode_items[2].status, "queued");
        assert!(!runner.job_pause_signal.load(Ordering::Relaxed));

        let cancelled = runner
            .cancelled_eps
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        assert!(cancelled.contains(&("multi-ep".to_string(), "2".to_string())));
        assert!(!cancelled.contains(&("multi-ep".to_string(), "1".to_string())));
        drop(cancelled);

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_large_episode_spec_not_truncated_and_deduplicated() {
        let (_env_guard, dir) = with_data_dir("large_spec");
        let runner = Runner::new();

        // Build a >2000 character non-contiguous episode list (e.g. 600 individual numbers)
        // plus an overlapping duplicate range.
        let mut parts: Vec<String> = (1..=600).map(|n| (n * 2).to_string()).collect();
        parts.push("2,4,6".to_string());
        let spec = parts.join(",");
        assert!(spec.len() > 2000);

        runner
            .queue_add(&serde_json::json!({
                "slug": "long-show",
                "title": "Long Show",
                "episodes": spec
            }))
            .await
            .unwrap();

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].episodes.len(), spec.len());
        assert_eq!(snap.queue[0].episode_items.len(), 600);
        assert_eq!(snap.queue[0].episode_items.last().unwrap().ep_id, "1200");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_pause_for_consecutive_failures_holds_and_resumes() {
        let (_env_guard, dir) = with_data_dir("consec_fail_pause");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "big-batch",
                "title": "Big Batch",
                "episodes": "1-10"
            }))
            .await
            .unwrap();
        {
            let mut q = runner.queue.lock().await;
            q[0].status = "downloading".to_string();
        }

        let helper = RunnerHelper {
            state: runner.state.clone(),
            queue: runner.queue.clone(),
            queue_hold: runner.queue_hold.clone(),
            queue_next_id: runner.queue_next_id.clone(),
            stop: runner.stop_signal.clone(),
            pause: runner.pause_signal.clone(),
            ep_cancel: runner.ep_cancel_signal.clone(),
            cancelled_eps: runner.cancelled_eps.clone(),
            job_pause: runner.job_pause_signal.clone(),
            suppress_hold_on_stop: runner.suppress_hold_on_stop.clone(),
            pause_notify: runner.pause_notify.clone(),
            pump_notify: runner.pump_notify.clone(),
            seq: runner.seq.clone(),
            state_rev: runner.state_rev.clone(),
            event_tx: runner.event_tx.clone(),
            logs: runner.logs.clone(),
            persist_lock: runner.persist_lock.clone(),
        };

        helper
            .pause_for_consecutive_failures("big-batch", "Big Batch", 5)
            .await;

        assert!(runner.queue_hold.load(Ordering::Relaxed));
        assert!(runner.job_pause_signal.load(Ordering::Relaxed));
        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue[0].status, "paused");
        assert!(snap.queue[0].error.contains("5 consecutive"));

        // Clear job_pause_signal as run_job epilogue does, then resume()
        runner.job_pause_signal.store(false, Ordering::Relaxed);
        assert!(runner.resume().await);
        let snap2 = runner.snapshot(false).await;
        assert!(!snap2.queue_hold);
        assert_eq!(snap2.queue[0].status, "queued");
        assert!(snap2.queue[0].error.is_empty());

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_queue_add_merges_queued_episodes_without_wiping_existing() {
        let (_env_guard, dir) = with_data_dir("merge_queued");
        let runner = Runner::new();

        runner
            .queue_add(&serde_json::json!({
                "slug": "merge-show",
                "title": "Merge Show",
                "episodes": "1,2"
            }))
            .await
            .unwrap();

        runner
            .queue_add(&serde_json::json!({
                "slug": "merge-show",
                "title": "Merge Show",
                "episodes": "3,4"
            }))
            .await
            .unwrap();

        let snap = runner.snapshot(false).await;
        assert_eq!(snap.queue.len(), 1);
        let ids: Vec<&str> = snap.queue[0]
            .episode_items
            .iter()
            .map(|i| i.ep_id.as_str())
            .collect();
        assert_eq!(ids, vec!["1", "2", "3", "4"]);
        assert_eq!(snap.queue[0].episodes, "1,2,3,4");

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_queue_ep_move_up_skips_downloading_and_done() {
        let (_env_guard, dir) = with_data_dir("move_up_guard");
        let runner = Runner::new();
        runner
            .queue_add(&serde_json::json!({
                "slug": "order-show",
                "title": "Order Show",
                "episodes": "1,2,3,4"
            }))
            .await
            .unwrap();
        let qid = runner.snapshot(false).await.queue[0].id;
        {
            let mut q = runner.queue.lock().await;
            q[0].episode_items[0].status = "done".to_string();
            q[0].episode_items[1].status = "downloading".to_string();
        }

        // EP 3 cannot move above downloading EP 2 or done EP 1
        assert!(runner.queue_ep_move_up(qid, "3").await.is_err());
        // EP 4 can move above queued EP 3
        runner.queue_ep_move_up(qid, "4").await.unwrap();
        let snap = runner.snapshot(false).await;
        let ids: Vec<&str> = snap.queue[0]
            .episode_items
            .iter()
            .map(|i| i.ep_id.as_str())
            .collect();
        assert_eq!(ids, vec!["1", "2", "4", "3"]);

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_queue_tick_requeue_resets_downloading_episodes_to_queued() {
        let (_env_guard, dir) = with_data_dir("requeue_ep_reset");
        let mut entry = queue_entry(1, "stopped-show", "downloading");
        entry.episodes = "1,2".to_string();
        entry.episode_items = vec![
            EpisodeItem {
                ep_id: "1".to_string(),
                label: "EP 01".to_string(),
                status: "downloading".to_string(),
                percent: 42.0,
                speed: "2 MB/s".to_string(),
                eta: "10s".to_string(),
                size: "50 MB".to_string(),
                error: String::new(),
            },
            EpisodeItem {
                ep_id: "2".to_string(),
                label: "EP 02".to_string(),
                status: "queued".to_string(),
                percent: 0.0,
                speed: String::new(),
                eta: String::new(),
                size: String::new(),
                error: String::new(),
            },
        ];

        let runner = runner_with(vec![entry], false, true, Some(1), "stopped-show").await;
        runner.queue_tick(HttpClient::new()).await;

        let snap = runner.snapshot(false).await;
        assert!(snap.queue_hold);
        assert_eq!(snap.queue[0].status, "queued");
        assert_eq!(snap.queue[0].episode_items[0].status, "queued");
        assert_eq!(snap.queue[0].episode_items[0].percent, 42.0);
        assert!(snap.queue[0].episode_items[0].speed.is_empty());

        release_data_dir(&dir);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)] // env-var guard intentionally spans the test
    async fn test_resume_after_stop_clears_stopped_so_pump_starts() {
        let (_env_guard, dir) = with_data_dir("resume_after_stop");
        let entry = queue_entry(1, "stopped-show", "downloading");
        let runner = runner_with(vec![entry], false, true, Some(1), "stopped-show").await;

        // First pump tick requeues and holds the queue after manual stop.
        runner.queue_tick(HttpClient::new()).await;
        let held = runner.snapshot(false).await;
        assert!(held.queue_hold);
        assert!(held.stopped);

        // Resuming the queue must clear both queue_hold AND stopped so the next
        // pump_decision returns Start instead of trapping in HoldAfterStop.
        assert!(runner.queue_resume_all().await);
        let resumed = runner.snapshot(false).await;
        assert!(!resumed.queue_hold);
        assert!(!resumed.stopped);
        assert_eq!(
            pump_decision(
                resumed.running,
                resumed.stopped,
                resumed.exit_code,
                &resumed.anime.slug,
                resumed.queue_hold,
                &resumed.queue,
            ),
            PumpDecision::Start {
                id: resumed.queue[0].id
            }
        );

        release_data_dir(&dir);
    }
}


