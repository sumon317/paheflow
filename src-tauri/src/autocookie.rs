use crate::config::{read_config, resource_dir, write_config, AppConfig};
use std::path::PathBuf;
use std::process::Command;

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

fn is_windows_store_python_stub(path: &std::path::Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        path.to_string_lossy()
            .to_ascii_lowercase()
            .contains("\\microsoft\\windowsapps\\")
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        false
    }
}

fn find_python_candidates() -> Vec<PathBuf> {
    let project = resource_dir();
    let mut out = Vec::new();
    let local_candidates = [
        project
            .join(".uv")
            .join("win")
            .join("tools")
            .join("animepahe-curl")
            .join("Scripts")
            .join("python.exe"),
        project
            .join(".uv")
            .join("win")
            .join("Scripts")
            .join("python.exe"),
        project
            .join(".uv")
            .join("win")
            .join("bin")
            .join("python.exe"),
        project.join(".uv").join("bin").join("python3"),
        project.join(".uv").join("bin").join("python.exe"),
        project.join(".uv").join("Scripts").join("python.exe"),
    ];
    for c in local_candidates {
        if c.is_file() && !out.contains(&c) {
            out.push(c);
        }
    }

    let names: &[&str] = if cfg!(target_os = "windows") {
        &["python", "py", "python3"]
    } else {
        &["python3", "python"]
    };
    for name in names {
        if let Ok(paths) = which::which_all(name) {
            for path in paths {
                if !is_windows_store_python_stub(&path) && !out.contains(&path) {
                    out.push(path);
                }
            }
        }
    }
    out
}

pub fn detect_from_firefox() -> Option<DetectedCookie> {
    let pythons = find_python_candidates();
    if pythons.is_empty() {
        return None;
    }

    let script = r#"
import glob, os, sys, sqlite3, shutil, json, tempfile, time

def read_major_from_compat(profile_dir):
    compat = os.path.join(profile_dir, 'compatibility.ini')
    if not os.path.isfile(compat):
        return None
    try:
        with open(compat, 'r', encoding='utf-8', errors='ignore') as fh:
            for line in fh:
                if line.startswith('LastVersion='):
                    ver = line.split('=', 1)[1].strip().split('_')[0]
                    major = ver.split('.')[0]
                    if major.isdigit():
                        return major
    except Exception:
        pass
    return None

def build_firefox_ua(major):
    if sys.platform.startswith('win'):
        return f'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:{major}.0) Gecko/20100101 Firefox/{major}.0'
    if sys.platform == 'darwin':
        return f'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:{major}.0) Gecko/20100101 Firefox/{major}.0'
    return f'Mozilla/5.0 (X11; Linux x86_64; rv:{major}.0) Gecko/20100101 Firefox/{major}.0'

def find_cookie():
    candidates = []
    if sys.platform.startswith('win'):
        appdata = os.environ.get('APPDATA', '')
        localappdata = os.environ.get('LOCALAPPDATA', '')
        if appdata:
            candidates.extend([
                os.path.join(appdata, 'Mozilla', 'Firefox', 'Profiles'),
                os.path.join(appdata, 'librewolf', 'Profiles'),
                os.path.join(appdata, 'Waterfox', 'Profiles'),
                os.path.join(appdata, 'Floorp', 'Profiles'),
                os.path.join(appdata, 'zen', 'Profiles'),
            ])
        if localappdata:
            candidates.extend(
                glob.glob(os.path.join(localappdata, 'Packages', 'Mozilla.Firefox_*', 'LocalCache', 'Roaming', 'Mozilla', 'Firefox', 'Profiles'))
            )
    elif sys.platform == 'darwin':
        candidates.extend([
            os.path.expanduser('~/Library/Application Support/Firefox/Profiles'),
            os.path.expanduser('~/Library/Application Support/LibreWolf/Profiles'),
            os.path.expanduser('~/Library/Application Support/Waterfox/Profiles'),
            os.path.expanduser('~/Library/Application Support/Floorp/Profiles'),
            os.path.expanduser('~/Library/Application Support/zen/Profiles'),
        ])
    else:
        candidates.extend([
            os.path.expanduser('~/.config/mozilla/firefox'),
            os.path.expanduser('~/.mozilla/firefox'),
            os.path.expanduser('~/.var/app/org.mozilla.firefox/.mozilla/firefox'),
            os.path.expanduser('~/snap/firefox/common/.mozilla/firefox'),
            os.path.expanduser('~/.librewolf'),
            os.path.expanduser('~/.var/app/io.gitlab.librewolf-community/.librewolf'),
            os.path.expanduser('~/.waterfox'),
            os.path.expanduser('~/.floorp'),
            os.path.expanduser('~/.zen'),
            os.path.expanduser('~/.var/app/app.zen_browser.zen/.zen'),
        ])

    tmp_dir = tempfile.gettempdir()
    newest = None
    for base in candidates:
        if not os.path.isdir(base):
            continue
        dbs = set(glob.glob(os.path.join(base, '*default*', 'cookies.sqlite')))
        dbs.update(glob.glob(os.path.join(base, '*', 'cookies.sqlite')))
        for db in dbs:
            pid = os.getpid()
            profile_dir = os.path.dirname(db)
            bname = os.path.basename(profile_dir)
            tmp = os.path.join(tmp_dir, f'ff_ck_{pid}_{bname}.sqlite')
            tmp_wal = tmp + '-wal'
            tmp_shm = tmp + '-shm'
            try:
                shutil.copy2(db, tmp)
                if os.path.exists(db + '-wal'):
                    try:
                        shutil.copy2(db + '-wal', tmp_wal)
                    except Exception:
                        pass

                conn = sqlite3.connect(tmp)
                cur = conn.cursor()
                cur.execute("SELECT value, lastAccessed, expiry, creationTime FROM moz_cookies WHERE name='cf_clearance' AND host LIKE '%animepahe%' ORDER BY lastAccessed DESC, creationTime DESC")
                rows = cur.fetchall()
                conn.close()
                now_sec = time.time()
                chosen = None
                for val, last_acc, expiry, _created in rows:
                    exp_sec = 0.0
                    if expiry:
                        exp_sec = expiry / 1000.0 if expiry > 1e11 else float(expiry)
                    if expiry == 0 or exp_sec > now_sec:
                        chosen = (val, last_acc)
                        break
                if chosen is None and rows:
                    chosen = (rows[0][0], rows[0][1])
                if chosen:
                    val, last_acc = chosen
                    if not newest or last_acc > newest['last_accessed']:
                        newest = {
                            'cf': val,
                            'last_accessed': last_acc,
                            'source': db,
                            'profile_dir': profile_dir,
                        }
            except Exception:
                pass
            finally:
                for f in (tmp, tmp_wal, tmp_shm):
                    if os.path.exists(f):
                        try: os.remove(f)
                        except Exception: pass
    if newest:
        major = read_major_from_compat(newest.get('profile_dir', ''))
        if not major:
            try:
                import subprocess
                out = subprocess.check_output(['firefox', '--version'], stderr=subprocess.DEVNULL).decode()
                ver = out.strip().split()[-1]
                if ver and ver[0].isdigit():
                    major = ver.split('.')[0]
            except Exception:
                pass
        newest['ua'] = build_firefox_ua(major or '136')
        newest.pop('profile_dir', None)
    return newest

res = find_cookie()
if res:
    print(json.dumps(res))
"#;

    for python in pythons {
        let mut cmd = Command::new(&python);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let Ok(output) = cmd.arg("-c").arg(script).output() else {
            continue;
        };
        if !output.status.success() {
            continue;
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let trimmed = stdout.trim();
        if trimmed.is_empty() {
            // Python ran cleanly but no cookie was found in any profile.
            return None;
        }
        let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };

        let Some(cf) = json.get("cf").and_then(|v| v.as_str()).map(str::to_string) else {
            continue;
        };
        let Some(ua) = json.get("ua").and_then(|v| v.as_str()).map(str::to_string) else {
            continue;
        };
        let Some(source) = json
            .get("source")
            .and_then(|v| v.as_str())
            .map(str::to_string)
        else {
            continue;
        };

        return Some(DetectedCookie { cf, ua, source });
    }

    None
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
