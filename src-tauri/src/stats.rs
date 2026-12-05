use chrono::Local;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_STORED_RECORDS: usize = 20_000;
const RECENT_LIMIT: usize = 50;

static STATS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn stats_lock() -> &'static Mutex<()> {
    STATS_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadStatRecord {
    pub timestamp: u64,
    pub day: String,
    pub month: String,
    pub year: String,
    pub anime_title: String,
    pub episode: String,
    pub bytes: u64,
    pub duration_ms: u64,
    pub avg_speed_bps: u64,
    pub peak_speed_bps: u64,
    pub low_speed_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeriodStats {
    pub period: String,
    pub label: String,
    pub downloads: usize,
    pub total_bytes: u64,
    pub highest_speed_bps: u64,
    pub average_speed_bps: u64,
    pub lowest_speed_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StatsResponse {
    pub overall: PeriodStats,
    pub daily: Vec<PeriodStats>,
    pub monthly: Vec<PeriodStats>,
    pub yearly: Vec<PeriodStats>,
    pub recent: Vec<DownloadStatRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StatsStore {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    records: Vec<DownloadStatRecord>,
}

fn default_version() -> u32 {
    1
}

pub fn stats_path() -> PathBuf {
    crate::config::data_dir().join("stats.json")
}

fn load_store_from(path: &Path) -> StatsStore {
    if !path.is_file() {
        return StatsStore {
            version: 1,
            records: Vec::new(),
        };
    }
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str::<StatsStore>(&raw).unwrap_or(StatsStore {
            version: 1,
            records: Vec::new(),
        }),
        Err(_) => StatsStore {
            version: 1,
            records: Vec::new(),
        },
    }
}

fn save_store_to(path: &Path, store: &StatsStore) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating stats directory {:?}: {}", parent, e))?;
    }
    let json = serde_json::to_string(store)
        .map_err(|e| format!("Failed serializing stats store: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json).map_err(|e| format!("Failed writing stats temp file: {}", e))?;
    if fs::rename(&tmp, path).is_err() {
        fs::copy(&tmp, path).map_err(|e| format!("Failed replacing stats file: {}", e))?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

/// Normalizes speed invariants so `0 < low <= avg <= peak` whenever `bytes > 0`.
pub fn build_stat_record(
    anime_title: String,
    episode: String,
    bytes: u64,
    duration_ms: u64,
    peak_speed_bps: u64,
    low_speed_bps: Option<u64>,
) -> DownloadStatRecord {
    let now = Local::now();
    let timestamp = now.timestamp().max(0) as u64;
    let day = now.format("%Y-%m-%d").to_string();
    let month = now.format("%Y-%m").to_string();
    let year = now.format("%Y").to_string();

    let safe_duration = duration_ms.max(100);
    let avg_speed_bps = if bytes > 0 {
        ((bytes as u128).saturating_mul(1000) / (safe_duration as u128))
            .min(u64::MAX as u128) as u64
    } else {
        0
    };
    let peak = peak_speed_bps.max(avg_speed_bps);
    let low = match low_speed_bps.filter(|&v| v > 0) {
        Some(v) => v.min(avg_speed_bps.max(1)),
        None => avg_speed_bps,
    };

    DownloadStatRecord {
        timestamp,
        day,
        month,
        year,
        anime_title,
        episode,
        bytes,
        duration_ms: safe_duration,
        avg_speed_bps,
        peak_speed_bps: peak,
        low_speed_bps: low,
    }
}

pub fn record_download_stat(
    anime_title: &str,
    episode: &str,
    bytes: u64,
    duration_ms: u64,
    peak_speed_bps: u64,
    low_speed_bps: Option<u64>,
) {
    if bytes == 0 {
        return;
    }
    let rec = build_stat_record(
        anime_title.to_string(),
        episode.to_string(),
        bytes,
        duration_ms,
        peak_speed_bps,
        low_speed_bps,
    );
    let path = stats_path();
    let _guard = stats_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut store = load_store_from(&path);
    store.version = 1;
    store.records.push(rec);
    if store.records.len() > MAX_STORED_RECORDS {
        let excess = store.records.len() - MAX_STORED_RECORDS;
        store.records.drain(0..excess);
    }
    let _ = save_store_to(&path, &store);
}

fn aggregate_bucket(period: String, label: String, records: &[&DownloadStatRecord]) -> PeriodStats {
    if records.is_empty() {
        return PeriodStats {
            period,
            label,
            downloads: 0,
            total_bytes: 0,
            highest_speed_bps: 0,
            average_speed_bps: 0,
            lowest_speed_bps: 0,
        };
    }

    let downloads = records.len();
    let mut total_bytes: u64 = 0;
    let mut total_duration_ms: u128 = 0;
    let mut highest: u64 = 0;
    let mut lowest: u64 = u64::MAX;

    for r in records {
        total_bytes = total_bytes.saturating_add(r.bytes);
        total_duration_ms = total_duration_ms.saturating_add(r.duration_ms.max(1) as u128);
        let rec_peak = r.peak_speed_bps.max(r.avg_speed_bps);
        if rec_peak > highest {
            highest = rec_peak;
        }
        let rec_low = if r.low_speed_bps > 0 {
            r.low_speed_bps
        } else {
            r.avg_speed_bps
        };
        if rec_low > 0 && rec_low < lowest {
            lowest = rec_low;
        }
    }

    let weighted_avg = if total_bytes > 0 && total_duration_ms > 0 {
        ((total_bytes as u128).saturating_mul(1000) / total_duration_ms)
            .min(u64::MAX as u128) as u64
    } else {
        0
    };

    let highest_speed_bps = highest.max(weighted_avg);
    let lowest_speed_bps = if lowest == u64::MAX {
        weighted_avg
    } else {
        lowest.min(weighted_avg.max(1))
    };

    PeriodStats {
        period,
        label,
        downloads,
        total_bytes,
        highest_speed_bps,
        average_speed_bps: weighted_avg,
        lowest_speed_bps,
    }
}

pub fn aggregate_records(records: &[DownloadStatRecord]) -> StatsResponse {
    let all_refs: Vec<&DownloadStatRecord> = records.iter().collect();
    let overall = aggregate_bucket("all".to_string(), "All Time".to_string(), &all_refs);

    let mut by_day: BTreeMap<String, Vec<&DownloadStatRecord>> = BTreeMap::new();
    let mut by_month: BTreeMap<String, Vec<&DownloadStatRecord>> = BTreeMap::new();
    let mut by_year: BTreeMap<String, Vec<&DownloadStatRecord>> = BTreeMap::new();

    for rec in records {
        if !rec.day.is_empty() {
            by_day.entry(rec.day.clone()).or_default().push(rec);
        }
        if !rec.month.is_empty() {
            by_month.entry(rec.month.clone()).or_default().push(rec);
        }
        if !rec.year.is_empty() {
            by_year.entry(rec.year.clone()).or_default().push(rec);
        }
    }

    let daily: Vec<PeriodStats> = by_day
        .into_iter()
        .rev()
        .map(|(k, v)| aggregate_bucket(k.clone(), k, &v))
        .collect();
    let monthly: Vec<PeriodStats> = by_month
        .into_iter()
        .rev()
        .map(|(k, v)| aggregate_bucket(k.clone(), k, &v))
        .collect();
    let yearly: Vec<PeriodStats> = by_year
        .into_iter()
        .rev()
        .map(|(k, v)| aggregate_bucket(k.clone(), k, &v))
        .collect();

    let mut recent: Vec<DownloadStatRecord> = records
        .iter()
        .rev()
        .take(RECENT_LIMIT)
        .cloned()
        .collect();
    recent.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));

    StatsResponse {
        overall,
        daily,
        monthly,
        yearly,
        recent,
    }
}

pub fn get_stats() -> StatsResponse {
    let path = stats_path();
    let _guard = stats_lock().lock().unwrap_or_else(|e| e.into_inner());
    let store = load_store_from(&path);
    aggregate_records(&store.records)
}

pub fn clear_stats() -> Result<StatsResponse, String> {
    let path = stats_path();
    let _guard = stats_lock().lock().unwrap_or_else(|e| e.into_inner());
    let empty = StatsStore {
        version: 1,
        records: Vec::new(),
    };
    save_store_to(&path, &empty)?;
    Ok(aggregate_records(&empty.records))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_rec(
        ts: u64,
        day: &str,
        bytes: u64,
        dur_ms: u64,
        peak: u64,
        low: u64,
    ) -> DownloadStatRecord {
        let avg = ((bytes as u128 * 1000) / dur_ms.max(1) as u128) as u64;
        DownloadStatRecord {
            timestamp: ts,
            day: day.to_string(),
            month: day[..7].to_string(),
            year: day[..4].to_string(),
            anime_title: "Test Show".to_string(),
            episode: "1".to_string(),
            bytes,
            duration_ms: dur_ms,
            avg_speed_bps: avg,
            peak_speed_bps: peak.max(avg),
            low_speed_bps: low.min(avg),
        }
    }

    #[test]
    fn aggregates_overall_daily_monthly_and_yearly_correctly() {
        let records = vec![
            sample_rec(100, "2025-11-10", 200_000_000, 20_000, 12_000_000, 6_000_000),
            sample_rec(200, "2026-12-04", 100_000_000, 20_000, 7_000_000, 2_000_000),
            sample_rec(300, "2026-12-05", 300_000_000, 30_000, 15_000_000, 8_000_000),
            sample_rec(400, "2026-12-05", 100_000_000, 10_000, 11_000_000, 9_000_000),
        ];

        let stats = aggregate_records(&records);
        assert_eq!(stats.overall.downloads, 4);
        assert_eq!(stats.overall.total_bytes, 700_000_000);
        assert_eq!(stats.overall.highest_speed_bps, 15_000_000);
        assert_eq!(stats.overall.lowest_speed_bps, 2_000_000);
        // 700MB / 80s = 8,750,000 B/s
        assert_eq!(stats.overall.average_speed_bps, 8_750_000);

        // Daily newest first: 2026-12-05, 2026-12-04, 2025-11-10
        assert_eq!(stats.daily.len(), 3);
        assert_eq!(stats.daily[0].period, "2026-12-05");
        assert_eq!(stats.daily[0].downloads, 2);
        assert_eq!(stats.daily[0].total_bytes, 400_000_000);
        assert_eq!(stats.daily[0].highest_speed_bps, 15_000_000);
        assert_eq!(stats.daily[0].average_speed_bps, 10_000_000);
        assert_eq!(stats.daily[0].lowest_speed_bps, 8_000_000);

        // Monthly newest first: 2026-12 (3 downloads), 2025-11 (1 download)
        assert_eq!(stats.monthly.len(), 2);
        assert_eq!(stats.monthly[0].period, "2026-12");
        assert_eq!(stats.monthly[0].downloads, 3);
        assert_eq!(stats.monthly[0].total_bytes, 500_000_000);

        // Yearly newest first: 2026, 2025
        assert_eq!(stats.yearly.len(), 2);
        assert_eq!(stats.yearly[0].period, "2026");
        assert_eq!(stats.yearly[0].downloads, 3);
        assert_eq!(stats.yearly[1].period, "2025");
        assert_eq!(stats.yearly[1].downloads, 1);

        // Recent sorted newest timestamp first
        assert_eq!(stats.recent[0].timestamp, 400);
        assert_eq!(stats.recent[3].timestamp, 100);
    }

    #[test]
    fn build_stat_record_enforces_speed_invariants() {
        let rec = build_stat_record(
            "Show".to_string(),
            "3".to_string(),
            100_000_000,
            10_000,
            5_000_000, // lower than avg (10 MB/s), should be raised to avg
            Some(20_000_000), // higher than avg, should be clamped to avg
        );
        assert_eq!(rec.avg_speed_bps, 10_000_000);
        assert_eq!(rec.peak_speed_bps, 10_000_000);
        assert_eq!(rec.low_speed_bps, 10_000_000);
    }
}
