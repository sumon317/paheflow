//! Persistent download history: every completed file plus the folder it was
//! stored in, so the UI can list and reopen past downloads.

use chrono::{Local, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_ENTRIES: usize = 1000;

static HISTORY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn history_lock() -> &'static Mutex<()> {
    HISTORY_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub title: String,
    pub episode: String,
    pub path: String,
    pub size: u64,
    pub size_text: String,
    pub timestamp: u64,
    pub timestamp_text: String,
    #[serde(default)]
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct HistoryStore {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    entries: VecDeque<HistoryEntry>,
}

fn default_version() -> u32 {
    1
}

pub fn history_path() -> PathBuf {
    crate::config::data_dir().join("history.json")
}

fn load_store_from(path: &Path) -> Option<HistoryStore> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<HistoryStore>(&raw).ok()
}

fn save_store_to(path: &Path, store: &HistoryStore) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating history directory {:?}: {}", parent, e))?;
    }
    let json = serde_json::to_string(store)
        .map_err(|e| format!("Failed serializing history store: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("Failed writing history temp file: {}", e))?;
    if fs::rename(&tmp, path).is_err() {
        fs::copy(&tmp, path).map_err(|e| format!("Failed replacing history file: {}", e))?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

fn human_size(size: f64) -> String {
    crate::library::human_size(size)
}

fn format_timestamp(seconds: u64) -> String {
    Local
        .timestamp_opt(seconds as i64, 0)
        .single()
        .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

fn make_entry(title: &str, episode: &str, path: &Path, size: u64, timestamp: u64) -> HistoryEntry {
    HistoryEntry {
        title: title.trim().to_string(),
        episode: episode.trim().to_string(),
        path: path.to_string_lossy().to_string(),
        size,
        size_text: human_size(size as f64),
        timestamp,
        timestamp_text: format_timestamp(timestamp),
        exists: path.is_file(),
    }
}

/// Backfills the history from files already on disk the first time it runs, so
/// downloads made before this feature existed are still listed.
fn seed_from_library() -> HistoryStore {
    let mut entries = VecDeque::new();
    for folder in crate::library::scan() {
        for ep in folder.episodes {
            let timestamp = ep.modified.max(0.0) as u64;
            entries.push_back(make_entry(
                &folder.name,
                &ep.file,
                Path::new(&ep.path),
                ep.size,
                timestamp,
            ));
        }
    }
    entries.make_contiguous().sort_by_key(|e| e.timestamp);
    HistoryStore {
        version: 1,
        entries,
    }
}

pub fn record(title: &str, episode: &str, path: &Path, size: u64) {
    let path_str = path.to_string_lossy().to_string();
    let timestamp = Local::now().timestamp().max(0) as u64;
    let entry = make_entry(title, episode, path, size, timestamp);
    let store_path = history_path();
    let _guard = history_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = load_store_from(&store_path).unwrap_or_else(|| HistoryStore {
        version: 1,
        entries: VecDeque::new(),
    });
    store.version = 1;
    store.entries.retain(|e| e.path != path_str);
    store.entries.push_back(entry);
    while store.entries.len() > MAX_ENTRIES {
        store.entries.pop_front();
    }
    let _ = save_store_to(&store_path, &store);
}

pub fn list() -> Vec<HistoryEntry> {
    let store_path = history_path();
    let _guard = history_lock().lock().unwrap_or_else(|e| e.into_inner());
    let store = match load_store_from(&store_path) {
        Some(store) => store,
        None => {
            let seeded = seed_from_library();
            let _ = save_store_to(&store_path, &seeded);
            seeded
        }
    };
    let mut items: Vec<HistoryEntry> = store
        .entries
        .iter()
        .rev()
        .cloned()
        .map(|mut e| {
            e.exists = Path::new(&e.path).is_file();
            e
        })
        .collect();
    items.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
    items
}

pub fn clear() -> Result<(), String> {
    let store_path = history_path();
    let _guard = history_lock().lock().unwrap_or_else(|e| e.into_inner());
    save_store_to(
        &store_path,
        &HistoryStore {
            version: 1,
            entries: VecDeque::new(),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_sizes_and_timestamps() {
        assert_eq!(human_size(1536.0), "1.5 KB");
        assert_eq!(make_entry("Show", "1", Path::new("/tmp/nope.mp4"), 10, 0).exists, false);
    }
}
