import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_FRAGMENTS = 8;
export const MIN_FRAGMENTS = 1;
export const MAX_FRAGMENTS = 64;
export const DEFAULT_CONCURRENT_EPISODES = 1;
export const MIN_CONCURRENT_EPISODES = 1;
export const MAX_CONCURRENT_EPISODES = 5;
export const APP_VERSION = '2.0.11';
export const DEFAULT_UA =
  process.platform === 'win32'
    ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0'
    : process.platform === 'darwin'
      ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:158.0) Gecko/20100101 Firefox/158.0'
      : 'Mozilla/5.0 (X11; Linux x86_64; rv:158.0) Gecko/20100101 Firefox/158.0';

export interface AppConfig {
  cf: string;
  ua: string;
  concurrent_fragments: number;
  concurrent_episodes: number;
  download_dir: string | null;
}

export interface PublicConfig {
  ua: string;
  concurrentFragments: number;
  concurrent_fragments: number;
  concurrentEpisodes: number;
  downloadDir: string;
  defaultDownloadDir: string;
  cfConfigured: boolean;
  cfLength: number;
}

export function clampFragments(val: unknown): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return DEFAULT_FRAGMENTS;
  return Math.max(MIN_FRAGMENTS, Math.min(MAX_FRAGMENTS, Math.trunc(num)));
}

export function clampConcurrentEpisodes(val: unknown): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return DEFAULT_CONCURRENT_EPISODES;
  return Math.max(MIN_CONCURRENT_EPISODES, Math.min(MAX_CONCURRENT_EPISODES, Math.trunc(num)));
}

export function resourceDir(): string {
  const override = process.env.ANIMEPAHE_GUI_RESOURCES?.trim();
  if (override) return path.resolve(override);
  return process.cwd();
}

export function dataDir(): string {
  const override = process.env.ANIMEPAHE_GUI_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  return process.cwd();
}

export function cacheDir(): string {
  const override = process.env.ANIMEPAHE_GUI_CACHE_DIR?.trim();
  const dir = override ? path.resolve(override) : path.join(dataDir(), 'cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function configPath(): string {
  return path.join(dataDir(), 'config.json');
}

export function defaultDownloadDir(): string {
  const dir = path.join(dataDir(), 'downloads');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Fallback to temp directory if cwd is read-only
    const tmp = path.join(os.tmpdir(), 'paheflow-downloads');
    fs.mkdirSync(tmp, { recursive: true });
    return tmp;
  }
  return dir;
}

export function readConfig(): AppConfig {
  const p = configPath();
  if (!fs.existsSync(p)) {
    return {
      cf: '',
      ua: DEFAULT_UA,
      concurrent_fragments: DEFAULT_FRAGMENTS,
      concurrent_episodes: DEFAULT_CONCURRENT_EPISODES,
      download_dir: null,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<AppConfig>;
    return {
      cf: typeof raw.cf === 'string' ? raw.cf : '',
      ua: typeof raw.ua === 'string' && raw.ua.trim() ? raw.ua : DEFAULT_UA,
      concurrent_fragments: clampFragments(raw.concurrent_fragments ?? DEFAULT_FRAGMENTS),
      concurrent_episodes: clampConcurrentEpisodes(
        raw.concurrent_episodes ?? DEFAULT_CONCURRENT_EPISODES,
      ),
      download_dir:
        typeof raw.download_dir === 'string' && raw.download_dir.trim()
          ? raw.download_dir.trim()
          : null,
    };
  } catch {
    return {
      cf: '',
      ua: DEFAULT_UA,
      concurrent_fragments: DEFAULT_FRAGMENTS,
      concurrent_episodes: DEFAULT_CONCURRENT_EPISODES,
      download_dir: null,
    };
  }
}

export function writeConfig(cfg: AppConfig): AppConfig {
  const next: AppConfig = {
    cf: (cfg.cf || '').trim(),
    ua: (cfg.ua || '').trim() || DEFAULT_UA,
    concurrent_fragments: clampFragments(cfg.concurrent_fragments),
    concurrent_episodes: clampConcurrentEpisodes(cfg.concurrent_episodes),
    download_dir: cfg.download_dir && cfg.download_dir.trim() ? cfg.download_dir.trim() : null,
  };
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
  return next;
}

export function resolveDownloadDir(cfg: AppConfig): string {
  const def = defaultDownloadDir();
  const d = cfg.download_dir?.trim();
  if (!d) return def;
  const expanded = d.startsWith('~/') ? path.join(os.homedir(), d.slice(2)) : d;
  const target = path.isAbsolute(expanded) ? expanded : path.join(def, expanded);
  try {
    fs.mkdirSync(target, { recursive: true });
    return target;
  } catch {
    return def;
  }
}

export function publicConfig(cfg: AppConfig): PublicConfig {
  const def = defaultDownloadDir();
  const downloadDir = resolveDownloadDir(cfg);
  const frags = clampFragments(cfg.concurrent_fragments);
  const episodes = clampConcurrentEpisodes(cfg.concurrent_episodes);
  const cfTrimmed = (cfg.cf || '').trim();
  return {
    ua: cfg.ua || DEFAULT_UA,
    concurrentFragments: frags,
    concurrent_fragments: frags,
    concurrentEpisodes: episodes,
    downloadDir,
    defaultDownloadDir: def,
    cfConfigured: cfTrimmed.length > 0,
    cfLength: cfTrimmed.length,
  };
}
