use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_FRAGMENTS: usize = 8;
pub const MIN_FRAGMENTS: usize = 1;
pub const MAX_FRAGMENTS: usize = 64;

pub const DEFAULT_CONCURRENT_EPISODES: usize = 1;
pub const MIN_CONCURRENT_EPISODES: usize = 1;
pub const MAX_CONCURRENT_EPISODES: usize = 5;

const RESOURCES_ENV: &str = "ANIMEPAHE_GUI_RESOURCES";
const DATA_ENV: &str = "ANIMEPAHE_GUI_DATA_DIR";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    #[serde(default)]
    pub cf: String,
    #[serde(default)]
    pub ua: String,
    #[serde(default = "default_fragments")]
    pub concurrent_fragments: usize,
    #[serde(default = "default_concurrent_episodes")]
    pub concurrent_episodes: usize,
    #[serde(default)]
    pub download_dir: Option<String>,
    /// Cached IP family (0 = auto, 4 = IPv4, 6 = IPv6) that matched cf_clearance
    /// across restarts/updates on dual-stack networks.
    #[serde(default)]
    pub preferred_ip_family: u8,
}

fn default_fragments() -> usize {
    DEFAULT_FRAGMENTS
}

fn default_concurrent_episodes() -> usize {
    DEFAULT_CONCURRENT_EPISODES
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            cf: String::new(),
            ua: String::new(),
            concurrent_fragments: DEFAULT_FRAGMENTS,
            concurrent_episodes: DEFAULT_CONCURRENT_EPISODES,
            download_dir: None,
            preferred_ip_family: 0,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicConfig {
    pub ua: String,
    pub concurrent_fragments: usize,
    #[serde(rename = "concurrent_fragments")]
    pub concurrent_fragments_snake: usize,
    pub concurrent_episodes: usize,
    pub download_dir: String,
    pub default_download_dir: String,
    pub cf_configured: bool,
    pub cf_length: usize,
}

/// Directory that contains the read-only application assets (`static/`, `anime.list`).
///
/// The project checkout is preferred when it is the current directory. Otherwise
/// walk up from the executable location so a binary run from `target/release`
/// still finds the project resources. A packaged installation can override the
/// location with `ANIMEPAHE_GUI_RESOURCES`.
pub fn resource_dir() -> PathBuf {
    if let Some(value) = std::env::var_os(RESOURCES_ENV) {
        let path = PathBuf::from(value);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }

    let has_frontend = |dir: &Path| {
        dir.join("dist").join("client").join("index.html").is_file()
            || dir.join("static").join("index.html").is_file()
    };

    if let Ok(cwd) = std::env::current_dir() {
        if has_frontend(&cwd) {
            return cwd;
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        let mut current = exe.parent().map(Path::to_path_buf);
        while let Some(dir) = current {
            if has_frontend(&dir) {
                return dir;
            }
            current = dir.parent().map(Path::to_path_buf);
        }
    }

    let xdg_data = default_data_dir();
    if has_frontend(&xdg_data) {
        return xdg_data;
    }

    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn home_dir() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(home));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(profile));
    }
    if let (Some(drive), Some(path)) = (
        std::env::var_os("HOMEDRIVE").filter(|v| !v.is_empty()),
        std::env::var_os("HOMEPATH").filter(|v| !v.is_empty()),
    ) {
        let mut combined = drive;
        combined.push(path);
        return Some(PathBuf::from(combined));
    }
    None
}

fn default_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            return PathBuf::from(local).join("PaheFlow");
        }
        if let Some(roaming) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            return PathBuf::from(roaming).join("PaheFlow");
        }
        if let Some(home) = home_dir() {
            return home.join("AppData").join("Local").join("PaheFlow");
        }
    }

    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
        let path = PathBuf::from(xdg);
        if !path.as_os_str().is_empty() {
            return path.join("animepahe-gui");
        }
    }
    if let Some(home) = home_dir() {
        return home.join(".local").join("share").join("animepahe-gui");
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

#[cfg(target_os = "windows")]
fn is_windows_program_files(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    for env_key in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Some(pf) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
            let pf_lower = PathBuf::from(pf).to_string_lossy().to_ascii_lowercase();
            if !pf_lower.is_empty() && lower.starts_with(&pf_lower) {
                return true;
            }
        }
    }
    false
}

/// Writable directory for `config.json`, `cache/`, `anime.list`, and the
/// default download folder. A project checkout or portable directory keeps
/// everything next to the source tree; an installed binary uses the OS
/// application data directory (`%LOCALAPPDATA%\PaheFlow` on Windows, XDG on Linux).
pub fn data_dir() -> PathBuf {
    if let Some(value) = std::env::var_os(DATA_ENV) {
        let path = PathBuf::from(value);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        #[cfg(target_os = "windows")]
        let skip_cwd = is_windows_program_files(&cwd);
        #[cfg(not(target_os = "windows"))]
        let skip_cwd = false;

        let project_like = !skip_cwd
            && (cwd.join("static").join("index.html").is_file()
                || cwd.join("anime.list").is_file()
                || cwd.join("config.json").is_file());
        if project_like {
            return cwd;
        }
    }

    default_data_dir()
}

/// Directory for temporary download fragments, assembled streams, and cache.
pub fn cache_dir() -> PathBuf {
    if let Some(value) = std::env::var_os("ANIMEPAHE_GUI_CACHE_DIR") {
        let path = PathBuf::from(value);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }
    data_dir().join("cache")
}

/// Backwards-compatible name for the writable application directory.
pub fn project_base_dir() -> PathBuf {
    data_dir()
}

pub fn config_path() -> PathBuf {
    data_dir().join("config.json")
}

/// Persists the winning IP family (0 = auto, 4 = IPv4, 6 = IPv6) in config.json
/// only when it actually changes, preventing unnecessary disk writes.
pub fn persist_preferred_ip_family(family: u8) {
    let mut cfg = read_config();
    if cfg.preferred_ip_family != family {
        cfg.preferred_ip_family = family;
        let _ = write_config(cfg);
    }
}

pub fn clamp_fragments(val: usize) -> usize {
    val.clamp(MIN_FRAGMENTS, MAX_FRAGMENTS)
}

pub fn clamp_concurrent_episodes(val: usize) -> usize {
    val.clamp(MIN_CONCURRENT_EPISODES, MAX_CONCURRENT_EPISODES)
}

pub fn read_config() -> AppConfig {
    let path = config_path();
    if !path.exists() {
        return AppConfig::default();
    }
    match fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => AppConfig::default(),
    }
}

pub fn write_config(mut cfg: AppConfig) -> Result<AppConfig, String> {
    cfg.concurrent_fragments = clamp_fragments(cfg.concurrent_fragments);
    cfg.concurrent_episodes = clamp_concurrent_episodes(cfg.concurrent_episodes);
    let path = config_path();
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid config path".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("Cannot create config directory: {}", e))?;

    let bak_path = path.with_extension("json.bak");
    let tmp_path = path.with_extension("json.tmp");
    let json_bytes = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;

    // Back up the previous config before replacing it.
    if path.exists() {
        let _ = fs::copy(&path, &bak_path);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&bak_path, fs::Permissions::from_mode(0o600));
        }
    }

    // Write to a temporary file first, then rename so a crash or full disk
    // cannot leave a truncated config behind.
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::fs::PermissionsExt;

        let _ = fs::remove_file(&tmp_path);
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| e.to_string())?;
        file.write_all(json_bytes.as_bytes())
            .map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(unix))]
    fs::write(&tmp_path, &json_bytes).map_err(|e| e.to_string())?;

    let mut replace_err = None;
    for attempt in 0..3 {
        let _ = attempt;
        match fs::rename(&tmp_path, &path) {
            Ok(()) => {
                replace_err = None;
                break;
            }
            Err(e) => {
                replace_err = Some(e);
                #[cfg(windows)]
                if attempt < 2 {
                    std::thread::sleep(std::time::Duration::from_millis(30 * (attempt + 1)));
                    continue;
                }
                break;
            }
        }
    }
    if let Some(e) = replace_err {
        #[cfg(windows)]
        {
            if fs::copy(&tmp_path, &path).is_ok() {
                let _ = fs::remove_file(&tmp_path);
                return Ok(cfg);
            }
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Cannot replace config.json: {}", e));
    }

    Ok(cfg)
}

/// Default download folder.
///
/// On Android, defaults to `/storage/emulated/0/Download/PaheFlow`.
/// On Windows, defaults to `%USERPROFILE%\Downloads\PaheFlow`.
/// On Linux/macOS desktop, defaults to `~/Downloads/PaheFlow` or `$XDG_DOWNLOAD_DIR/PaheFlow`.
pub fn default_download_dir() -> PathBuf {
    #[cfg(target_os = "android")]
    {
        let parent = Path::new("/storage/emulated/0/Download");
        let android_dl = parent.join("PaheFlow");
        if parent.exists() || Path::new("/storage/emulated/0").exists() {
            let _ = std::fs::create_dir_all(&android_dl);
            return android_dl;
        }
    }

    if let Some(dl) = std::env::var_os("XDG_DOWNLOAD_DIR") {
        let p = PathBuf::from(dl);
        if !p.as_os_str().is_empty() {
            let target = p.join("PaheFlow");
            let _ = std::fs::create_dir_all(&target);
            return target;
        }
    }

    if let Some(home) = home_dir() {
        let p = home.join("Downloads");
        if p.exists() || p.parent().map(|h| h.exists()).unwrap_or(false) {
            let target = p.join("PaheFlow");
            let _ = std::fs::create_dir_all(&target);
            return target;
        }
    }

    project_base_dir()
}

/// Trim surrounding whitespace/quotes from a configured download path and
/// normalize bare Windows drive letters (`E:` -> `E:\`) so `Path::is_absolute`
/// does not treat them as relative paths.
pub fn normalize_download_dir_input(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
    {
        s = s[1..s.len() - 1].trim();
    }
    if s.is_empty() {
        return None;
    }
    #[cfg(target_os = "windows")]
    {
        let bytes = s.as_bytes();
        if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return Some(format!("{}\\", s));
        }
    }
    Some(s.to_string())
}

/// Ensure `dir` exists (or can be created) and accepts file writes.
pub fn check_dir_writable(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Cannot create folder '{}': {}", dir.display(), e))?;
    let test_file = dir.join(format!(
        "paheflow_probe_{}_{}.tmp",
        std::process::id(),
        fastrand::u32(..)
    ));
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&test_file)
        .map_err(|e| format!("Folder '{}' is not writable: {}", dir.display(), e))?;
    drop(file);
    let _ = fs::remove_file(test_file);
    Ok(())
}

pub fn public_config(cfg: &AppConfig) -> PublicConfig {
    let default_dir = default_download_dir().to_string_lossy().to_string();
    let base_internal = project_base_dir().to_string_lossy().to_string();
    let old_android_root = "/storage/emulated/0/Download";
    let old_animepahe = "/storage/emulated/0/Download/AnimePahe";

    let download_dir = cfg
        .download_dir
        .as_deref()
        .and_then(normalize_download_dir_input)
        .filter(|s| s != &base_internal && s != old_android_root && s != old_animepahe)
        .unwrap_or_else(|| default_dir.clone());

    let frags = clamp_fragments(cfg.concurrent_fragments);
    PublicConfig {
        ua: cfg.ua.clone(),
        concurrent_fragments: frags,
        concurrent_fragments_snake: frags,
        concurrent_episodes: clamp_concurrent_episodes(cfg.concurrent_episodes),
        download_dir,
        default_download_dir: default_dir,
        cf_configured: !cfg.cf.trim().is_empty(),
        cf_length: cfg.cf.trim().len(),
    }
}

pub fn resolve_download_dir(cfg: &AppConfig) -> PathBuf {
    let default_dir = default_download_dir();
    let base_internal = project_base_dir().to_string_lossy().to_string();
    let old_android_root = "/storage/emulated/0/Download";
    let old_animepahe = "/storage/emulated/0/Download/AnimePahe";

    if let Some(ref d) = cfg.download_dir {
        if let Some(trimmed) = normalize_download_dir_input(d) {
            if trimmed != base_internal && trimmed != old_android_root && trimmed != old_animepahe {
                let expanded = if trimmed == "~" {
                    home_dir().unwrap_or_else(|| PathBuf::from(&trimmed))
                } else if let Some(stripped) = trimmed
                    .strip_prefix("~/")
                    .or_else(|| trimmed.strip_prefix("~\\"))
                {
                    if let Some(home) = home_dir() {
                        home.join(stripped)
                    } else {
                        PathBuf::from(&trimmed)
                    }
                } else {
                    PathBuf::from(&trimmed)
                };
                if expanded.is_absolute() {
                    return expanded;
                } else {
                    return default_dir.join(expanded);
                }
            }
        }
    }
    default_dir
}

/// Default Android app-specific external download folder.
///
/// The package component must match the application identifier in
/// `tauri.conf.json`; the unit test below keeps the two in sync.
fn default_android_app_ext_download_dir() -> PathBuf {
    PathBuf::from("/storage/emulated/0/Android/data/com.animepahe.paheflow/files/Download")
}

/// External app-files download folder used on Android when the public
/// `Download/PaheFlow` folder is not writable.
pub fn android_app_ext_download_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("ANIMEPAHE_APP_EXT_DOWNLOAD_DIR") {
        let dir = PathBuf::from(dir);
        if !dir.as_os_str().is_empty() {
            return dir;
        }
    }
    default_android_app_ext_download_dir()
}

/// Every root folder that may hold completed downloads: the configured folder
/// first, then the fallback locations the runner uses on Android when it is not
/// writable (app-specific external storage and internal app storage).
pub fn download_roots(cfg: &AppConfig) -> Vec<PathBuf> {
    let mut roots = vec![resolve_download_dir(cfg)];
    for extra in [android_app_ext_download_dir(), data_dir().join("downloads")] {
        if !roots.iter().any(|root| root == &extra) {
            roots.push(extra);
        }
    }
    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_download_dir_quotes_and_whitespace() {
        assert_eq!(normalize_download_dir_input("   "), None);
        assert_eq!(normalize_download_dir_input("\"\""), None);
        assert_eq!(
            normalize_download_dir_input("  \"/tmp/anime\"  "),
            Some("/tmp/anime".to_string())
        );
        assert_eq!(
            normalize_download_dir_input("'/tmp/anime'"),
            Some("/tmp/anime".to_string())
        );
    }

    #[test]
    fn android_app_ext_download_dir_matches_tauri_identifier() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let identifier = conf["identifier"].as_str().expect("identifier");
        assert!(
            default_android_app_ext_download_dir()
                .to_string_lossy()
                .contains(&format!("/{identifier}/")),
            "Android external download dir must live under the app identifier {}",
            identifier
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn normalizes_windows_drive_letter_download_dir() {
        assert_eq!(normalize_download_dir_input("E:"), Some("E:\\".to_string()));
        assert_eq!(
            normalize_download_dir_input("\"E:\""),
            Some("E:\\".to_string())
        );
        let cfg = AppConfig {
            download_dir: Some("E:".to_string()),
            ..AppConfig::default()
        };
        assert_eq!(resolve_download_dir(&cfg), PathBuf::from("E:\\"));
        assert_eq!(public_config(&cfg).download_dir, "E:\\");
    }

    #[test]
    fn check_dir_writable_creates_and_probes_temp_dir() {
        let dir = std::env::temp_dir().join(format!("paheflow_cfg_writable_{}", fastrand::u32(..)));
        assert!(check_dir_writable(&dir).is_ok());
        assert!(dir.is_dir());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_episodes_defaults_and_clamps_correctly() {
        assert_eq!(clamp_concurrent_episodes(0), MIN_CONCURRENT_EPISODES);
        assert_eq!(clamp_concurrent_episodes(4), 4);
        assert_eq!(clamp_concurrent_episodes(99), MAX_CONCURRENT_EPISODES);

        let parsed: AppConfig = serde_json::from_str("{}").expect("empty json parses");
        assert_eq!(parsed.concurrent_episodes, DEFAULT_CONCURRENT_EPISODES);

        let cfg = AppConfig {
            concurrent_episodes: 12,
            ..AppConfig::default()
        };
        assert_eq!(
            public_config(&cfg).concurrent_episodes,
            MAX_CONCURRENT_EPISODES
        );
    }
}
