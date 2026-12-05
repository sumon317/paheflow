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

    struct CandidateRow {
        cf: String,
        last_accessed: i64,
        non_expired: bool,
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

        // Copy WAL/SHM sidecars if present so freshly-written cookies from a
        // currently running Firefox instance are replayed by SQLite cleanly.
        let mut wal_os = db_path.as_os_str().to_os_string();
        wal_os.push("-wal");
        let src_wal = PathBuf::from(wal_os);
        if src_wal.is_file() {
            let _ = fs::copy(&src_wal, tmp_dir.join("cookies.sqlite-wal"));
        }

        let mut shm_os = db_path.as_os_str().to_os_string();
        shm_os.push("-shm");
        let src_shm = PathBuf::from(shm_os);
        if src_shm.is_file() {
            let _ = fs::copy(&src_shm, tmp_dir.join("cookies.sqlite-shm"));
        }

        let result = (|| -> Option<CandidateRow> {
            let conn = rusqlite::Connection::open(&tmp_db).ok()?;
            let mut stmt = conn
                .prepare(
                    "SELECT value, COALESCE(lastAccessed, 0), COALESCE(expiry, 0), COALESCE(creationTime, 0) \
                     FROM moz_cookies \
                     WHERE name = 'cf_clearance' AND host LIKE '%animepahe%' \
                     ORDER BY lastAccessed DESC, creationTime DESC",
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

            let mut fallback: Option<CandidateRow> = None;
            for item in rows.flatten() {
                let (val, last_acc, expiry, _created) = item;
                let trimmed = val.trim();
                if trimmed.len() < 10 {
                    continue;
                }
                let exp_sec = if expiry > 100_000_000_000 {
                    expiry as f64 / 1000.0
                } else {
                    expiry as f64
                };
                let non_expired = expiry == 0 || exp_sec > now_sec;
                let row_cand = CandidateRow {
                    cf: trimmed.to_string(),
                    last_accessed: last_acc,
                    non_expired,
                    source: db_path.to_path_buf(),
                    profile_dir: profile_dir.clone(),
                };
                if non_expired {
                    return Some(row_cand);
                }
                if fallback.is_none() {
                    fallback = Some(row_cand);
                }
            }
            fallback
        })();

        let _ = fs::remove_dir_all(&tmp_dir);
        result
    }

    pub fn detect_from_firefox() -> Option<DetectedCookie> {
        let mut best: Option<CandidateRow> = None;
        for db in collect_cookie_dbs() {
            if let Some(cand) = query_profile_db(&db) {
                let replace = match &best {
                    None => true,
                    Some(cur) => {
                        (cand.non_expired && !cur.non_expired)
                            || (cand.non_expired == cur.non_expired
                                && cand.last_accessed > cur.last_accessed)
                    }
                };
                if replace {
                    best = Some(cand);
                }
            }
        }

        let winning = best?;
        let major = read_major_from_compat(&winning.profile_dir)
            .unwrap_or_else(|| "147".to_string());
        let ua = build_firefox_ua(&major);

        Some(DetectedCookie {
            cf: winning.cf,
            ua,
            source: winning.source.to_string_lossy().to_string(),
        })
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
