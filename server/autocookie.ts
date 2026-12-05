import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AutoCookieResult {
  found: boolean;
  cf?: string;
  ua?: string;
  browser?: string;
  host?: string;
  reason?: string;
}

export interface LaunchSolverResult {
  launched: boolean;
  browser?: string;
  url: string;
}

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

const TARGET_URL = 'https://animepahe.pw/';

function listFirefoxProfileCookieFiles(): Array<{ browser: string; file: string }> {
  const home = os.homedir();
  const appData = process.env.APPDATA || '';
  const roots: Array<{ browser: string; dir: string }> = [
    { browser: 'Firefox', dir: path.join(home, '.mozilla', 'firefox') },
    { browser: 'Firefox (Snap)', dir: path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox') },
    {
      browser: 'Firefox (Flatpak)',
      dir: path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
    },
    { browser: 'LibreWolf', dir: path.join(home, '.librewolf') },
    { browser: 'Zen Browser', dir: path.join(home, '.zen') },
    {
      browser: 'Firefox',
      dir: path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles'),
    },
    {
      browser: 'Zen Browser',
      dir: path.join(home, 'Library', 'Application Support', 'zen', 'Profiles'),
    },
  ];

  if (appData) {
    roots.push(
      { browser: 'Firefox', dir: path.join(appData, 'Mozilla', 'Firefox', 'Profiles') },
      { browser: 'LibreWolf', dir: path.join(appData, 'librewolf', 'Profiles') },
      { browser: 'Zen Browser', dir: path.join(appData, 'zen', 'Profiles') },
    );
  }

  const found: Array<{ browser: string; file: string; mtimeMs: number }> = [];

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const cookieDb = path.join(root.dir, entry.name, 'cookies.sqlite');
      try {
        const stat = fs.statSync(cookieDb);
        if (stat.isFile() && stat.size > 0) {
          found.push({ browser: root.browser, file: cookieDb, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // Skip unreadable profile
      }
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.map(({ browser, file }) => ({ browser, file }));
}

function detectFirefoxUserAgent(): string | undefined {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Firefox.app/Contents/MacOS/firefox', 'firefox']
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
            'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
            ...(localAppData ? [path.join(localAppData, 'Mozilla Firefox', 'firefox.exe')] : []),
            'firefox',
          ]
        : ['firefox', 'firefox-esr', 'librewolf'];

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['--version'], {
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
      });
      const match = /(\d+(?:\.\d+)?)/.exec(out);
      if (!match) continue;
      const major = match[1].split('.')[0];
      if (process.platform === 'darwin') {
        return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${major}.0) Gecko/20100101 Firefox/${major}.0`;
      }
      if (process.platform === 'win32') {
        return `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${major}.0) Gecko/20100101 Firefox/${major}.0`;
      }
      return `Mozilla/5.0 (X11; Linux x86_64; rv:${major}.0) Gecko/20100101 Firefox/${major}.0`;
    } catch {
      // Try next binary
    }
  }
  return undefined;
}

async function loadSqlite(): Promise<SqliteModule | null> {
  try {
    const modName = 'node:sqlite';
    const mod = (await import(modName)) as unknown as SqliteModule;
    return typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    return null;
  }
}

export async function autoDetectBrowserCookie(): Promise<AutoCookieResult> {
  const profiles = listFirefoxProfileCookieFiles();
  if (profiles.length === 0) {
    return {
      found: false,
      reason:
        'No local Firefox browser profiles found on this server. Open animepahe.pw in your browser and paste your cf_clearance cookie below.',
    };
  }

  const sqlite = await loadSqlite();
  if (!sqlite) {
    return {
      found: false,
      reason: 'SQLite reader is unavailable in this Node runtime. Paste your cf_clearance cookie manually.',
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  let best: {
    value: string;
    host: string;
    browser: string;
    score: number;
  } | null = null;

  for (const profile of profiles) {
    const tempBase = path.join(
      os.tmpdir(),
      `paheflow-cookies-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sqlite`,
    );
    const copiedFiles: string[] = [];

    try {
      fs.copyFileSync(profile.file, tempBase);
      copiedFiles.push(tempBase);

      for (const suffix of ['-wal', '-shm']) {
        const src = `${profile.file}${suffix}`;
        if (fs.existsSync(src)) {
          const dst = `${tempBase}${suffix}`;
          fs.copyFileSync(src, dst);
          copiedFiles.push(dst);
        }
      }

      const db = new sqlite.DatabaseSync(tempBase, { readOnly: true });
      try {
        const rows = db
          .prepare(
            `SELECT value, host, expiry, lastAccessed, creationTime
             FROM moz_cookies
             WHERE name = 'cf_clearance'
               AND (host LIKE '%animepahe%')
             ORDER BY lastAccessed DESC, creationTime DESC
             LIMIT 10`,
          )
          .all();

        const toSecs = (ts: number): number => {
          if (ts <= 0) return 0;
          if (ts > 1e14) return ts / 1_000_000;
          if (ts > 1e11) return ts / 1_000;
          return ts;
        };

        for (const row of rows) {
          const value = typeof row.value === 'string' ? row.value.trim() : '';
          const host = typeof row.host === 'string' ? row.host : '';
          const expiry = Number(row.expiry || 0);
          const lastAccessed = Number(row.lastAccessed || 0);
          const created = Number(row.creationTime || 0);
          if (!value || value.length < 10) continue;
          if (expiry > 0 && toSecs(expiry) <= nowSec) continue;
          if (created > 0 && nowSec - toSecs(created) > 86_400) continue;

          const score = lastAccessed > 0 ? lastAccessed : toSecs(expiry) * 1_000_000;
          if (!best || score > best.score) {
            best = { value, host, browser: profile.browser, score };
          }
        }
      } finally {
        db.close();
      }
    } catch {
      // Ignore locked/corrupt profile DB
    } finally {
      for (const f of copiedFiles) {
        try {
          fs.unlinkSync(f);
        } catch {
          // Ignore cleanup error
        }
      }
    }
  }

  if (!best) {
    return {
      found: false,
      reason:
        'No active cf_clearance cookie found for animepahe.pw in local Firefox profiles. Complete the verification check first.',
    };
  }

  return {
    found: true,
    cf: best.value,
    ua: detectFirefoxUserAgent(),
    browser: best.browser,
    host: best.host,
  };
}

export function launchCfSolverBrowser(): LaunchSolverResult {
  const hasDesktopDisplay =
    process.platform === 'darwin' ||
    process.platform === 'win32' ||
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

  if (!hasDesktopDisplay) {
    return { launched: false, url: TARGET_URL };
  }

  const localAppData = process.env.LOCALAPPDATA || '';
  const winFirefoxBins = [
    'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
    'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
    ...(localAppData ? [path.join(localAppData, 'Mozilla Firefox', 'firefox.exe')] : []),
  ].filter((p) => fs.existsSync(p));

  const commands: Array<{ bin: string; args: string[]; label: string }> =
    process.platform === 'darwin'
      ? [
          { bin: 'open', args: ['-a', 'Firefox', TARGET_URL], label: 'Firefox' },
          { bin: 'open', args: [TARGET_URL], label: 'Default Browser' },
        ]
      : process.platform === 'win32'
        ? [
            ...winFirefoxBins.map((bin) => ({ bin, args: ['-new-tab', TARGET_URL], label: 'Firefox' })),
            { bin: 'cmd', args: ['/c', 'start', '', TARGET_URL], label: 'Default Browser' },
          ]
        : [
            { bin: 'firefox', args: ['--new-tab', TARGET_URL], label: 'Firefox' },
            { bin: 'xdg-open', args: [TARGET_URL], label: 'Default Browser' },
          ];

  for (const cmd of commands) {
    try {
      const child = spawn(cmd.bin, cmd.args, {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { launched: true, browser: cmd.label, url: TARGET_URL };
    } catch {
      // Try next launcher
    }
  }

  return { launched: false, url: TARGET_URL };
}
