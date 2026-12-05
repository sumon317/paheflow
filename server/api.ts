import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from './config.ts';
import { cacheDir, dataDir, DEFAULT_UA, resourceDir } from './config.ts';

export const HOST = 'https://animepahe.pw';
export const API_URL = 'https://animepahe.pw/api';

export interface CatalogEntry {
  slug: string;
  title: string;
  poster?: string;
}

export interface SearchItem {
  slug: string;
  title: string;
  type: string;
  episodes: unknown;
  status: string;
  score: unknown;
  year: unknown;
  poster: string;
  cover: string;
}

export interface EpisodeItem {
  episode: string | number;
  audio: string;
  created_at: string;
  duration: string;
  session: string;
  episode2: unknown;
}

export interface PlaySource {
  url: string;
  resolution: string;
  audio: string;
  av1: string;
  kwik: boolean;
  filesize?: string;
}

export interface AvailableOptions {
  episode: string | number;
  session: string;
  resolutions: string[];
  audios: string[];
  combinations: Array<{ resolution: string; audio: string; filesize?: string }>;
  sourceCount: number;
  filesizes: Record<string, string>;
}

export interface LatestReleaseItem {
  id: number | null;
  anime_id: number | null;
  anime_title: string;
  anime_session: string;
  episode: string | number | null;
  snapshot: string | null;
  duration: string | null;
  session: string | null;
  created_at: string | null;
  audio: string | null;
  has_sub: boolean;
  has_dub: boolean;
  filesize?: string;
  filesizes?: Record<string, string>;
  resolutions?: string[];
  meta_resolved: boolean;
}

export interface LatestMetaQuery {
  slug: string;
  session?: string;
  episode?: string;
}

export interface LatestMetaResult {
  slug: string;
  session: string;
  episode: string;
  has_sub: boolean;
  has_dub: boolean;
  audios: string[];
  resolutions: string[];
  filesizes: Record<string, string>;
  filesize?: string;
}

export function isCloudflareError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('cloudflare') ||
    lower.includes('cf_clearance') ||
    lower.includes('ddos-guard') ||
    lower.includes('http 403') ||
    lower.includes('status 403') ||
    lower.includes('just a moment')
  );
}

export function epMatches(a: string, b: string): boolean {
  const ac = a.trim();
  const bc = b.trim();
  if (!ac || !bc) return false;
  if (ac.toLowerCase() === bc.toLowerCase()) return true;
  const an = ac.replace(/^0+/, '') || '0';
  const bn = bc.replace(/^0+/, '') || '0';
  return an === bn;
}

export function episodeValueStr(ep: unknown): string {
  if (typeof ep === 'number') return String(ep);
  if (typeof ep === 'string') return ep.trim();
  return '';
}

function buildHeaders(cfg: AppConfig, referer?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': cfg.ua?.trim() || DEFAULT_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: referer || `${HOST}/`,
  };
  const cf = cfg.cf?.trim();
  if (cf) {
    const cookieVal = cf.includes('=') ? cf : `cf_clearance=${cf}`;
    headers.Cookie = cookieVal.includes('__ddg1_') ? cookieVal : `${cookieVal}; __ddg1_=; __ddg2_=`;
  } else {
    headers.Cookie = '__ddg1_=; __ddg2_=';
  }
  return headers;
}

export async function fetchText(
  url: string,
  cfg: AppConfig,
  referer?: string,
  timeoutMs = 15000,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: buildHeaders(cfg, referer),
      redirect: 'follow',
      signal: controller.signal,
    });
    const text = await res.text();
    if (res.status === 403 || text.includes('Just a moment...') || text.includes('cf-browser-verification')) {
      throw new Error(
        `Cloudflare blocked the request (HTTP ${res.status}). Update your cf_clearance cookie and matching User-Agent in Settings.`,
      );
    }
    if (!res.ok) {
      throw new Error(`Upstream HTTP ${res.status} for ${url}`);
    }
    return text;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Request timed out after ${timeoutMs / 1000}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson<T = Record<string, unknown>>(
  url: string,
  cfg: AppConfig,
  referer?: string,
  timeoutMs = 15000,
): Promise<T> {
  const text = await fetchText(url, cfg, referer, timeoutMs);
  try {
    return JSON.parse(text) as T;
  } catch {
    if (text.toLowerCase().includes('cloudflare') || text.includes('<html')) {
      throw new Error('Cloudflare returned HTML instead of JSON. Please refresh your cf_clearance cookie in Settings.');
    }
    throw new Error('Invalid JSON response from animepahe.pw');
  }
}

export async function fetchBytes(
  url: string,
  cfg: AppConfig,
  referer?: string,
  timeoutMs = 15000,
): Promise<{ bytes: Buffer; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: buildHeaders(cfg, referer),
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const arrayBuf = await res.arrayBuffer();
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    return { bytes: Buffer.from(arrayBuf), contentType };
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ Catalog

interface CatalogCache {
  path: string;
  mtimeMs: number;
  size: number;
  entries: CatalogEntry[];
}

let catalogCache: CatalogCache | null = null;

export function catalogPath(): string {
  const dataFile = path.join(dataDir(), 'anime.list');
  if (fs.existsSync(dataFile)) return dataFile;
  const resFile = path.join(resourceDir(), 'anime.list');
  if (fs.existsSync(resFile)) return resFile;
  return dataFile;
}

function parseCatalogLine(line: string): CatalogEntry | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const closeIdx = trimmed.indexOf(']');
  if (closeIdx <= 1) return null;
  const slug = trimmed.slice(1, closeIdx).trim();
  if (!slug) return null;
  const rest = trimmed.slice(closeIdx + 1).trim();
  const pipeIdx = rest.indexOf('|');
  if (pipeIdx >= 0) {
    const title = rest.slice(0, pipeIdx).trim();
    const poster = rest.slice(pipeIdx + 1).trim();
    return poster ? { slug, title, poster } : { slug, title };
  }
  return { slug, title: rest };
}

export function getCatalog(): CatalogEntry[] {
  const p = catalogPath();
  if (!fs.existsSync(p)) return [];
  try {
    const stat = fs.statSync(p);
    if (
      catalogCache &&
      catalogCache.path === p &&
      catalogCache.mtimeMs === stat.mtimeMs &&
      catalogCache.size === stat.size
    ) {
      return catalogCache.entries;
    }
    const raw = fs.readFileSync(p, 'utf8');
    const entries: CatalogEntry[] = [];
    const seen = new Set<string>();
    for (const line of raw.split(/\r?\n/)) {
      const entry = parseCatalogLine(line);
      if (entry && !seen.has(entry.slug)) {
        seen.add(entry.slug);
        entries.push(entry);
      }
    }
    catalogCache = { path: p, mtimeMs: stat.mtimeMs, size: stat.size, entries };
    return entries;
  } catch {
    return [];
  }
}

export function titleForSlug(slug: string): string {
  const found = getCatalog().find((e) => e.slug === slug);
  return found ? found.title : '';
}

export async function refreshCatalog(cfg: AppConfig): Promise<CatalogEntry[]> {
  const html = await fetchText(`${HOST}/anime`, cfg);
  const entries: CatalogEntry[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*href="\/anime\/([^"]+)"[^>]*title="([^"]+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const slug = m[1].trim();
    const title = m[2]
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .trim();
    if (slug && title && !seen.has(slug)) {
      seen.add(slug);
      entries.push({ slug, title });
    }
  }
  if (entries.length === 0) {
    throw new Error('Could not parse anime list from animepahe.pw/anime');
  }
  const p = catalogPath();
  const content = entries.map((e) => `[${e.slug}] ${e.title.replace(/[\r\n]+/g, ' ')}   \n`).join('');
  fs.writeFileSync(`${p}.tmp`, content, 'utf8');
  fs.renameSync(`${p}.tmp`, p);
  catalogCache = null;
  return getCatalog();
}

// ------------------------------------------------------------------ Search & Latest

export async function searchAnime(query: string, cfg: AppConfig): Promise<SearchItem[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const url = `${API_URL}?m=search&q=${encodeURIComponent(trimmed)}`;
  const json = await fetchJson<{ data?: Array<Record<string, unknown>> }>(url, cfg);
  const data = Array.isArray(json.data) ? json.data : [];
  return data.map((item) => ({
    slug: String(item.session || ''),
    title: String(item.title || ''),
    type: String(item.type || ''),
    episodes: item.episodes ?? null,
    status: String(item.status || ''),
    score: item.score ?? null,
    year: item.year ?? null,
    poster: String(item.poster || ''),
    cover: String(item.cover || ''),
  }));
}

function normalizeSnapshotUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  let url = s.startsWith('//')
    ? `https:${s}`
    : s.startsWith('/')
      ? `${HOST}${s}`
      : !s.startsWith('http://') && !s.startsWith('https://')
        ? `https://${s}`
        : s;
  url = url.replace('i.animepahe.ru', 'i.animepahe.com').replace('i.animepahe.si', 'i.animepahe.com');
  return url;
}

function parseLatestItem(it: Record<string, unknown>): LatestReleaseItem | null {
  const animeTitle = String(it.anime_title || '');
  const animeSession = String(it.anime_session || '');
  if (!animeTitle || !animeSession) return null;

  const rawAudio = String(it.audio || '').trim().toLowerCase();
  const titleLower = animeTitle.toLowerCase();
  const isDub =
    rawAudio === 'dub' ||
    rawAudio === 'eng' ||
    titleLower.includes('(dub)') ||
    titleLower.includes('[dub]') ||
    titleLower.endsWith(' dub') ||
    titleLower.includes(' dub ');

  const ep = (it.episode as string | number | null) ?? null;
  const epStr = episodeValueStr(ep);
  const epSession = typeof it.session === 'string' ? it.session : null;

  let hasSub = true;
  let hasDub = isDub;
  let filesize: string | undefined;
  let filesizes: Record<string, string> | undefined;
  let resolutions: string[] | undefined;
  let metaResolved = false;

  if (epStr) {
    const cached = loadOptionsCache(animeSession, epStr);
    if (cached && Object.keys(cached.filesizes).length > 0) {
      const [sFlag, dFlag] = audioFlagsFromList(cached.audios, isDub);
      hasSub = sFlag;
      hasDub = dFlag || isDub;
      filesize = pickPreferredFilesize(cached.resolutions, cached.filesizes);
      filesizes = cached.filesizes;
      resolutions = cached.resolutions;
      metaResolved = true;
    }
  }

  return {
    id: typeof it.id === 'number' ? it.id : null,
    anime_id: typeof it.anime_id === 'number' ? it.anime_id : null,
    anime_title: animeTitle,
    anime_session: animeSession,
    episode: ep,
    snapshot: normalizeSnapshotUrl(it.snapshot),
    duration: typeof it.duration === 'string' ? it.duration : null,
    session: epSession,
    created_at: typeof it.created_at === 'string' ? it.created_at : null,
    audio: isDub ? 'dub' : 'sub',
    has_sub: hasSub,
    has_dub: hasDub,
    ...(filesize ? { filesize } : {}),
    ...(filesizes ? { filesizes } : {}),
    ...(resolutions ? { resolutions } : {}),
    meta_resolved: metaResolved,
  };
}

export async function latestReleases(page: number, cfg: AppConfig, all: boolean) {
  const safePage = Math.max(1, page || 1);
  const url = `${API_URL}?m=airing&page=${all ? 1 : safePage}`;
  const json = await fetchJson<{
    current_page?: number;
    last_page?: number;
    total?: number;
    data?: Array<Record<string, unknown>>;
  }>(url, cfg);

  const items: LatestReleaseItem[] = [];
  for (const raw of json.data || []) {
    const parsed = parseLatestItem(raw);
    if (parsed) items.push(parsed);
  }

  const lastPage = Number(json.last_page || 1);
  const currentPage = Number(json.current_page || safePage);
  const total = Number(json.total || items.length);

  return {
    page: currentPage,
    current_page: currentPage,
    last_page: lastPage,
    lastPage,
    total,
    items,
    data: items,
  };
}

// ------------------------------------------------------------------ Episodes & Cache

function safeSlugName(slug: string): string {
  return slug.replace(/[^A-Za-z0-9_-]/g, '');
}

function releaseCacheFile(slug: string): string {
  return path.join(cacheDir(), `${safeSlugName(slug)}.json`);
}

function optionsCacheFile(slug: string, ep: string): string {
  const safeEp = ep.replace(/[^A-Za-z0-9._-]/g, '').replace(/\.\./g, '_');
  return path.join(cacheDir(), `${safeSlugName(slug)}.opts.${safeEp}.json`);
}

export function loadReleaseCache(slug: string): { items: EpisodeItem[]; savedAt: number | null } {
  const p = releaseCacheFile(slug);
  if (!fs.existsSync(p)) return { items: [], savedAt: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as {
      items?: EpisodeItem[];
      savedAt?: number;
    };
    return {
      items: Array.isArray(parsed.items) ? parsed.items : [],
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : null,
    };
  } catch {
    return { items: [], savedAt: null };
  }
}

export function saveReleaseCache(slug: string, items: EpisodeItem[]): void {
  if (!items.length) return;
  const p = releaseCacheFile(slug);
  const payload = JSON.stringify({ slug, savedAt: Math.floor(Date.now() / 1000), items });
  fs.writeFileSync(`${p}.tmp`, payload, 'utf8');
  fs.renameSync(`${p}.tmp`, p);
}

export function loadOptionsCache(slug: string, ep: string): AvailableOptions | null {
  const p = optionsCacheFile(slug, ep);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as AvailableOptions;
  } catch {
    return null;
  }
}

export function saveOptionsCache(slug: string, ep: string, opts: AvailableOptions): void {
  const p = optionsCacheFile(slug, ep);
  fs.writeFileSync(`${p}.tmp`, JSON.stringify(opts), 'utf8');
  fs.renameSync(`${p}.tmp`, p);
}

export function detectAvailableAudios(items: EpisodeItem[]): string[] {
  if (!items.length) return [];
  const audios = ['jpn'];
  const hasEng = items.some((ep) => {
    const a = (ep.audio || '').trim().toLowerCase();
    return a === 'eng' || a === 'dub';
  });
  if (hasEng) audios.push('eng');
  return audios;
}

export function filterEpisodesByAudio(items: EpisodeItem[], audioFilter: string): EpisodeItem[] {
  const norm = audioFilter.trim().toLowerCase();
  if (!norm || norm === 'all' || norm === 'default') return items;
  if (norm === 'dub' || norm === 'eng') {
    return items.filter((ep) => {
      const a = (ep.audio || '').trim().toLowerCase();
      return a === 'eng' || a === 'dub';
    });
  }
  if (norm === 'sub' || norm === 'jpn') {
    // AnimePahe marks dual-audio episodes as "eng" even though Japanese Sub
    // is hosted on the same episode session. Include all episodes and label
    // them "jpn" for the Sub view.
    return items.map((ep) => ({ ...ep, audio: 'jpn' }));
  }
  return items.filter((ep) => (ep.audio || '').trim().toLowerCase() === norm);
}

export async function fetchReleasePage(
  slug: string,
  page: number,
  cfg: AppConfig,
): Promise<{ items: EpisodeItem[]; lastPage: number }> {
  const url = `${API_URL}?m=release&id=${encodeURIComponent(slug)}&sort=episode_asc&page=${Math.max(1, page)}`;
  const json = await fetchJson<{
    last_page?: number;
    data?: Array<Record<string, unknown>>;
  }>(url, cfg);

  const items: EpisodeItem[] = (json.data || []).map((d) => ({
    episode: (d.episode as string | number) ?? '',
    audio: String(d.audio || 'jpn'),
    created_at: String(d.created_at || ''),
    duration: String(d.duration || ''),
    session: String(d.session || ''),
    episode2: d.episode2 ?? 0,
  }));

  return {
    items,
    lastPage: Number(json.last_page || 1),
  };
}

export async function fetchAllReleases(slug: string, cfg: AppConfig): Promise<EpisodeItem[]> {
  const first = await fetchReleasePage(slug, 1, cfg);
  const all = [...first.items];
  const maxPages = Math.min(first.lastPage, 25);
  for (let p = 2; p <= maxPages; p++) {
    const next = await fetchReleasePage(slug, p, cfg);
    all.push(...next.items);
  }
  if (all.length > 0) {
    saveReleaseCache(slug, all);
  }
  return all;
}

// ------------------------------------------------------------------ Play Sources & Options

function normalizeSizeString(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function audioFlagsFromList(audios: string[], fallbackDub: boolean): [boolean, boolean] {
  if (!audios.length) return [true, fallbackDub];
  const hasSub = audios.some((a) => a.toLowerCase() === 'jpn' || a.toLowerCase() === 'sub');
  const hasDub = audios.some((a) => a.toLowerCase() === 'eng' || a.toLowerCase() === 'dub');
  return [hasSub, hasDub];
}

export function pickPreferredFilesize(
  resolutions: string[],
  filesizes: Record<string, string>,
  preferredRes = '',
): string | undefined {
  const pref = preferredRes.trim();
  if (pref && filesizes[pref]) return `${filesizes[pref]} (${pref}p)`;
  for (const r of resolutions) {
    if (filesizes[r]) return `${filesizes[r]} (${r}p)`;
  }
  const keys = Object.keys(filesizes).sort((a, b) => Number(b) - Number(a));
  return keys[0] ? `${filesizes[keys[0]]} (${keys[0]}p)` : undefined;
}

function parseSourcesFromHtml(html: string): PlaySource[] {
  const sources: PlaySource[] = [];
  const btnRe = /<button\b([^>]*data-src=[^>]*)>([\s\S]*?)<\/button>/gi;
  const attrRe = /data-(src|resolution|audio|av1)\s*=\s*["']([^"']*)["']/gi;
  const sizeRe = /\b\d+(?:\.\d+)?\s*(?:MB|GB|KB)\b/i;

  let m: RegExpExecArray | null;
  while ((m = btnRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    let src = '';
    let resolution = '';
    let audio = 'jpn';
    let av1 = '0';

    let am: RegExpExecArray | null;
    attrRe.lastIndex = 0;
    while ((am = attrRe.exec(attrs)) !== null) {
      const k = am[1].toLowerCase();
      const v = am[2].trim();
      if (k === 'src') src = v;
      else if (k === 'resolution') resolution = v;
      else if (k === 'audio') audio = v;
      else if (k === 'av1') av1 = v;
    }

    const szMatch = sizeRe.exec(inner) || sizeRe.exec(attrs);
    const filesize = szMatch ? normalizeSizeString(szMatch[0]) : undefined;

    if (src) {
      sources.push({
        url: src,
        resolution,
        audio,
        av1,
        kwik: src.includes('kwik'),
        filesize,
      });
    }
  }

  // Enrich with filesizes from download links if present
  const aRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const resRe = /\b(360|480|720|1080|2160)p\b/i;
  while ((m = aRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const inner = m[2] || '';
    if (!attrs.includes('dropdown-item') && !attrs.includes('pahe.win')) continue;
    const rm = resRe.exec(inner);
    const sm = sizeRe.exec(inner);
    if (rm && sm) {
      const res = rm[1];
      const sz = normalizeSizeString(sm[0]);
      const isDub = /\b(eng|dub)\b/i.test(inner);
      for (const s of sources) {
        if (s.resolution === res && !s.filesize && (!isDub || s.audio === 'eng')) {
          s.filesize = sz;
        }
      }
    }
  }

  return sources;
}

export async function fetchPlaySources(
  slug: string,
  session: string,
  cfg: AppConfig,
): Promise<PlaySource[]> {
  const playUrl = `${HOST}/play/${encodeURIComponent(slug)}/${encodeURIComponent(session)}`;
  const html = await fetchText(playUrl, cfg);
  const sources = parseSourcesFromHtml(html);

  if (sources.every((s) => !s.filesize)) {
    try {
      const linksUrl = `${API_URL}?m=links&id=${encodeURIComponent(session)}&p=kwik`;
      const json = await fetchJson<{ data?: Array<Record<string, Record<string, unknown>>> }>(
        linksUrl,
        cfg,
        playUrl,
      );
      for (const item of json.data || []) {
        for (const [resKey, info] of Object.entries(item)) {
          const res = resKey.trim();
          const audio = String(info.audio || 'jpn');
          let sz: string | undefined;
          if (typeof info.filesize === 'number') sz = formatBytes(info.filesize);
          else if (typeof info.filesize === 'string') {
            const n = Number(info.filesize);
            sz = Number.isFinite(n) && n > 0 ? formatBytes(n) : normalizeSizeString(info.filesize);
          }
          for (const s of sources) {
            if (s.resolution === res && (s.audio === audio || !s.audio)) {
              if (!s.filesize && sz) s.filesize = sz;
            }
          }
        }
      }
    } catch {
      // Optional enrichment failure is non-fatal
    }
  }

  return sources;
}

export function buildAvailableOptions(
  episode: string | number,
  session: string,
  sources: PlaySource[],
): AvailableOptions {
  const resSet = new Set<string>();
  const audioSet = new Set<string>();
  const combinations: Array<{ resolution: string; audio: string; filesize?: string }> = [];
  const seenPairs = new Set<string>();
  const filesizes: Record<string, string> = {};

  for (const preferNonAv1 of [true, false]) {
    for (const s of sources) {
      if (preferNonAv1 && s.av1 === '1') continue;
      if (s.resolution && s.filesize && !filesizes[s.resolution]) {
        filesizes[s.resolution] = s.filesize;
      }
    }
  }

  for (const s of sources) {
    if (s.resolution) resSet.add(s.resolution);
    if (s.audio) audioSet.add(s.audio);
    const key = `${s.resolution}|${s.audio}`;
    if (s.resolution && !seenPairs.has(key)) {
      seenPairs.add(key);
      combinations.push({
        resolution: s.resolution,
        audio: s.audio,
        ...(s.filesize ? { filesize: s.filesize } : {}),
      });
    }
  }

  const resolutions = Array.from(resSet).sort((a, b) => Number(b) - Number(a));
  const audios = Array.from(audioSet).sort();

  return {
    episode,
    session,
    resolutions,
    audios,
    combinations,
    sourceCount: sources.length,
    filesizes,
  };
}

export async function fetchAvailableOptions(
  slug: string,
  episodeNum: string,
  cfg: AppConfig,
): Promise<AvailableOptions> {
  const cachedOpts = loadOptionsCache(slug, episodeNum);
  if (cachedOpts && Object.keys(cachedOpts.filesizes).length > 0) {
    return cachedOpts;
  }

  let { items } = loadReleaseCache(slug);
  let target = items.find((e) => epMatches(episodeValueStr(e.episode), episodeNum));
  if (!target) {
    const p1 = await fetchReleasePage(slug, 1, cfg);
    target = p1.items.find((e) => epMatches(episodeValueStr(e.episode), episodeNum));
    if (!target) {
      items = await fetchAllReleases(slug, cfg);
      target = items.find((e) => epMatches(episodeValueStr(e.episode), episodeNum));
    }
  }
  if (!target) {
    throw new Error(`Episode ${episodeNum} not found for this anime`);
  }

  const sources = await fetchPlaySources(slug, target.session, cfg);
  const opts = buildAvailableOptions(target.episode, target.session, sources);
  saveOptionsCache(slug, episodeNum, opts);
  return opts;
}

export async function enrichLatestMeta(
  queries: LatestMetaQuery[],
  cfg: AppConfig,
): Promise<LatestMetaResult[]> {
  const capped = queries
    .filter((q) => q.slug?.trim() && q.session?.trim())
    .slice(0, 12);

  const results = await Promise.all(
    capped.map(async (q): Promise<LatestMetaResult | null> => {
      try {
        const ep = (q.episode || '').trim();
        const cached = ep ? loadOptionsCache(q.slug, ep) : null;
        let opts = cached;
        if (!opts || Object.keys(opts.filesizes).length === 0) {
          const sources = await fetchPlaySources(q.slug, q.session!, cfg);
          opts = buildAvailableOptions(ep, q.session!, sources);
          if (ep) saveOptionsCache(q.slug, ep, opts);
        }
        const [hasSub, hasDub] = audioFlagsFromList(opts.audios, false);
        const filesize = pickPreferredFilesize(opts.resolutions, opts.filesizes);
        return {
          slug: q.slug,
          session: q.session!,
          episode: ep,
          has_sub: hasSub,
          has_dub: hasDub,
          audios: opts.audios,
          resolutions: opts.resolutions,
          filesizes: opts.filesizes,
          ...(filesize ? { filesize } : {}),
        };
      } catch {
        return null;
      }
    }),
  );

  return results.filter((r): r is LatestMetaResult => r !== null);
}
