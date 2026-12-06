use crate::config::{read_config, write_config, AppConfig};

pub struct DetectedCookie {
    pub cf: String,
    pub ua: String,
    pub source: String,
}

impl DetectedCookie {
    /// Non-secret fingerprint so callers can detect whether a cookie changed
    /// without exposing or comparing raw cookie strings in the UI.
    pub fn fingerprint(&self) -> String {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.cf.hash(&mut hasher);
        self.ua.hash(&mut hasher);
        format!("{:016x}", hasher.finish())
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use super::DetectedCookie;
    use std::collections::HashSet;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn read_major_from_compat(profile_dir: &Path) -> Option<String> {
        let compat = profile_dir.join("compatibility.ini");
        let content = fs::read_to_string(compat).ok()?;
        for line in content.lines() {
            if let Some(rest) = line.strip_prefix("LastVersion=") {
                let ver = rest.trim().split('_').next().unwrap_or("");
                let major = ver.split('.').next().unwrap_or("");
                if !major.is_empty() && major.chars().all(|c| c.is_ascii_digit()) {
                    return Some(major.to_string());
                }
            }
        }
        None
    }

    pub fn read_major_from_binary(bin_path: &Path) -> Option<String> {
        let parent = bin_path.parent()?;
        let mut candidates = vec![parent.join("application.ini")];
        if let Some(grandparent) = parent.parent() {
            candidates.push(grandparent.join("Resources").join("application.ini"));
        }
        for ini_path in candidates {
            let Ok(content) = fs::read_to_string(&ini_path) else {
                continue;
            };
            for line in content.lines() {
                if let Some(rest) = line.strip_prefix("Version=") {
                    let major = rest.trim().split('.').next().unwrap_or("");
                    if !major.is_empty() && major.chars().all(|c| c.is_ascii_digit()) {
                        return Some(major.to_string());
                    }
                }
            }
        }
        None
    }

    fn build_firefox_ua(major: &str) -> String {
        #[cfg(target_os = "windows")]
        {
            format!(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:{major}.0) Gecko/20100101 Firefox/{major}.0"
            )
        }
        #[cfg(target_os = "macos")]
        {
            format!(
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:{major}.0) Gecko/20100101 Firefox/{major}.0"
            )
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            format!(
                "Mozilla/5.0 (X11; Linux x86_64; rv:{major}.0) Gecko/20100101 Firefox/{major}.0"
            )
        }
    }

    fn firefox_profile_roots() -> Vec<PathBuf> {
        let mut roots = Vec::new();

        #[cfg(target_os = "windows")]
        {
            if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
                let base = PathBuf::from(appdata);
                roots.push(base.join("Mozilla").join("Firefox").join("Profiles"));
                roots.push(base.join("librewolf").join("Profiles"));
                roots.push(base.join("Waterfox").join("Profiles"));
                roots.push(base.join("Floorp").join("Profiles"));
                roots.push(base.join("zen").join("Profiles"));
            }
            if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
                let packages = PathBuf::from(local).join("Packages");
                if let Ok(entries) = fs::read_dir(packages) {
                    for entry in entries.flatten() {
                        let name = entry.file_name();
                        let name_str = name.to_string_lossy();
                        if name_str.starts_with("Mozilla.Firefox_") {
                            roots.push(
                                entry
                                    .path()
                                    .join("LocalCache")
                                    .join("Roaming")
                                    .join("Mozilla")
                                    .join("Firefox")
                                    .join("Profiles"),
                            );
                        }
                    }
                }
            }
        }

        #[cfg(target_os = "macos")]
        {
            if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
                let app_support = PathBuf::from(home).join("Library").join("Application Support");
                roots.push(app_support.join("Firefox").join("Profiles"));
                roots.push(app_support.join("LibreWolf").join("Profiles"));
                roots.push(app_support.join("Waterfox").join("Profiles"));
                roots.push(app_support.join("Floorp").join("Profiles"));
                roots.push(app_support.join("zen").join("Profiles"));
            }
        }

        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
                let h = PathBuf::from(home);
                roots.push(h.join(".config").join("mozilla").join("firefox"));
                roots.push(h.join(".mozilla").join("firefox"));
                roots.push(
                    h.join(".var")
                        .join("app")
                        .join("org.mozilla.firefox")
                        .join(".mozilla")
                        .join("firefox"),
                );
                roots.push(
                    h.join("snap")
                        .join("firefox")
                        .join("common")
                        .join(".mozilla")
                        .join("firefox"),
                );
                roots.push(h.join(".librewolf"));
                roots.push(
                    h.join(".var")
                        .join("app")
                        .join("io.gitlab.librewolf-community")
                        .join(".librewolf"),
                );
                roots.push(h.join(".waterfox"));
                roots.push(h.join(".floorp"));
                roots.push(h.join(".zen"));
                roots.push(
                    h.join(".var")
                        .join("app")
                        .join("app.zen_browser.zen")
                        .join(".zen"),
                );
            }
        }

        roots
    }

    fn collect_cookie_dbs() -> Vec<PathBuf> {
        let mut seen = HashSet::new();
        let mut dbs = Vec::new();

        let solver_db = crate::firefox_solver::solver_profile_dir().join("cookies.sqlite");
        if solver_db.is_file() && seen.insert(solver_db.clone()) {
            dbs.push(solver_db);
        }

        for root in firefox_profile_roots() {
            let Ok(entries) = fs::read_dir(&root) else {
                continue;
            };
            for entry in entries.flatten() {
                let profile_dir = entry.path();
                if !profile_dir.is_dir() {
                    continue;
                }
                let db = profile_dir.join("cookies.sqlite");
                if db.is_file() && seen.insert(db.clone()) {
                    dbs.push(db);
                }
            }
        }

        dbs
    }

    const MAX_CF_COOKIE_AGE_SECS: f64 = 86_400.0;

    /// Firefox's `moz_cookies` stores timestamps in microseconds (`~1.7e15`),
    /// milliseconds (`~1.7e12`), or seconds (`~1.7e9`) depending on column and
    /// Firefox version. Normalize all three to Unix seconds.
    pub(super) fn firefox_ts_to_secs(ts: i64) -> f64 {
        if ts <= 0 {
            return 0.0;
        }
        if ts > 100_000_000_000_000 {
            ts as f64 / 1_000_000.0
        } else if ts > 100_000_000_000 {
            ts as f64 / 1_000.0
        } else {
            ts as f64
        }
    }

    pub(super) fn is_fresh_cf_cookie(expiry: i64, created: i64, now_sec: f64) -> bool {
        if expiry > 0 {
            let exp_sec = firefox_ts_to_secs(expiry);
            if exp_sec <= now_sec {
                return false;
            }
        }
        if created > 0 {
            let created_sec = firefox_ts_to_secs(created);
            if now_sec - created_sec > MAX_CF_COOKIE_AGE_SECS {
                return false;
            }
        }
        true
    }

    struct CandidateRow {
        cf: String,
        last_accessed: i64,
        source: PathBuf,
        profile_dir: PathBuf,
    }

    fn query_profile_db(db_path: &Path) -> Option<CandidateRow> {
        let profile_dir = db_path.parent()?.to_path_buf();
        let tmp_dir = std::env::temp_dir().join(format!(
            "paheflow_ff_{}_{}",
            std::process::id(),
            fastrand::u64(..)
        ));
        fs::create_dir_all(&tmp_dir).ok()?;

        let tmp_db = tmp_dir.join("cookies.sqlite");
        let copy_ok = fs::copy(db_path, &tmp_db).is_ok();
        if !copy_ok {
            let _ = fs::remove_dir_all(&tmp_dir);
            return None;
        }

        // Copy the WAL sidecar WITHOUT `-shm` so SQLite rebuilds the WAL index
        // fresh from all committed frames in `-wal` (copying a live `-shm` from
        // a running Firefox process can hide newly appended cf_clearance rows).
        let mut wal_os = db_path.as_os_str().to_os_string();
        wal_os.push("-wal");
        let src_wal = PathBuf::from(wal_os);
        if src_wal.is_file() {
            let _ = fs::copy(&src_wal, tmp_dir.join("cookies.sqlite-wal"));
        }

        let result = (|| -> Option<CandidateRow> {
            let conn = rusqlite::Connection::open(&tmp_db).ok()?;
            let mut stmt = conn
                .prepare(
                    "SELECT value, COALESCE(lastAccessed, 0), COALESCE(expiry, 0), COALESCE(creationTime, 0) \
                     FROM moz_cookies \
                     WHERE name = 'cf_clearance' AND host LIKE '%animepahe%' \
                     ORDER BY creationTime DESC, lastAccessed DESC",
                )
                .ok()?;

            let now_sec = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs_f64())
                .unwrap_or(0.0);

            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                })
                .ok()?;

            for item in rows.flatten() {
                let (val, last_acc, expiry, created) = item;
                let trimmed = val.trim();
                if trimmed.len() < 10 {
                    continue;
                }
                if !is_fresh_cf_cookie(expiry, created, now_sec) {
                    continue;
                }
                return Some(CandidateRow {
                    cf: trimmed.to_string(),
                    last_accessed: last_acc,
                    source: db_path.to_path_buf(),
                    profile_dir: profile_dir.clone(),
                });
            }
            None
        })();

        let _ = fs::remove_dir_all(&tmp_dir);
        result
    }

    pub fn detect_from_profile_dir_with_fallback(
        profile_dir: &Path,
        fallback_major: Option<&str>,
    ) -> Option<DetectedCookie> {
        let db = profile_dir.join("cookies.sqlite");
        if !db.is_file() {
            return None;
        }
        let winning = query_profile_db(&db)?;
        let major = read_major_from_compat(&winning.profile_dir)
            .or_else(|| fallback_major.map(|s| s.to_string()))
            .or_else(|| {
                crate::firefox_solver::find_firefox_binary()
                    .and_then(|(p, _)| read_major_from_binary(&p))
            })
            .unwrap_or_else(|| "155".to_string());
        let ua = build_firefox_ua(&major);

        Some(DetectedCookie {
            cf: winning.cf,
            ua,
            source: winning.source.to_string_lossy().to_string(),
        })
    }

    pub fn detect_from_profile_dir(profile_dir: &Path) -> Option<DetectedCookie> {
        detect_from_profile_dir_with_fallback(profile_dir, None)
    }

    pub fn detect_from_firefox() -> Option<DetectedCookie> {
        let mut best: Option<CandidateRow> = None;
        for db in collect_cookie_dbs() {
            if let Some(cand) = query_profile_db(&db) {
                let replace = match &best {
                    None => true,
                    Some(cur) => cand.last_accessed > cur.last_accessed,
                };
                if replace {
                    best = Some(cand);
                }
            }
        }

        let winning = best?;
        let major = read_major_from_compat(&winning.profile_dir)
            .or_else(|| {
                crate::firefox_solver::find_firefox_binary()
                    .and_then(|(p, _)| read_major_from_binary(&p))
            })
            .unwrap_or_else(|| "155".to_string());
        let ua = build_firefox_ua(&major);

        Some(DetectedCookie {
            cf: winning.cf,
            ua,
            source: winning.source.to_string_lossy().to_string(),
        })
    }
}

pub fn read_major_from_binary(bin_path: &std::path::Path) -> Option<String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::read_major_from_binary(bin_path)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = bin_path;
        None
    }
}

pub fn detect_from_profile_dir_with_fallback(
    profile_dir: &std::path::Path,
    fallback_major: Option<&str>,
) -> Option<DetectedCookie> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::detect_from_profile_dir_with_fallback(profile_dir, fallback_major)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (profile_dir, fallback_major);
        None
    }
}

pub fn detect_from_profile_dir(profile_dir: &std::path::Path) -> Option<DetectedCookie> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::detect_from_profile_dir(profile_dir)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = profile_dir;
        None
    }
}

pub fn detect_from_firefox() -> Option<DetectedCookie> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        desktop::detect_from_firefox()
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        None
    }
}

pub fn try_auto_import() -> Option<AppConfig> {
    let mut cfg = read_config();
    if let Some(detected) = detect_from_firefox() {
        if !detected.cf.is_empty() && (cfg.cf.is_empty() || cfg.cf != detected.cf) {
            println!(
                "[Auto-Config] Successfully loaded Cloudflare credentials from Firefox profile: {}",
                detected.source
            );
            cfg.cf = detected.cf;
            cfg.ua = detected.ua;
            if let Ok(saved) = write_config(cfg) {
                return Some(saved);
            }
        }
    }
    None
}

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests {
    use super::desktop::{firefox_ts_to_secs, is_fresh_cf_cookie};

    #[test]
    fn normalizes_firefox_seconds_millis_and_micros() {
        assert!((firefox_ts_to_secs(1_764_000_000) - 1_764_000_000.0).abs() < 0.01);
        assert!((firefox_ts_to_secs(1_764_000_000_000) - 1_764_000_000.0).abs() < 0.01);
        assert!((firefox_ts_to_secs(1_764_000_000_000_000) - 1_764_000_000.0).abs() < 0.01);
    }

    #[test]
    fn rejects_expired_microsecond_and_stale_cookies() {
        let now = 1_764_900_000.0;
        // Expired microsecond timestamp (12 days ago) must be rejected, not divided by 1000.
        let expired_us = ((now - 12.0 * 86_400.0) as i64) * 1_000_000;
        assert!(!is_fresh_cf_cookie(expired_us, expired_us, now));

        // Even if browser expiry is in the future, a 12-day-old cf_clearance is stale.
        let future_us = ((now + 365.0 * 86_400.0) as i64) * 1_000_000;
        let old_created_us = ((now - 12.0 * 86_400.0) as i64) * 1_000_000;
        assert!(!is_fresh_cf_cookie(future_us, old_created_us, now));

        // Freshly created cookie with future microsecond expiry is accepted.
        let fresh_created_us = ((now - 300.0) as i64) * 1_000_000;
        assert!(is_fresh_cf_cookie(future_us, fresh_created_us, now));
    }
}
