import crypto from 'node:crypto';
import type { AppConfig } from './config.ts';
import { DEFAULT_UA } from './config.ts';
import {
  epMatches,
  episodeValueStr,
  fetchAllReleases,
  fetchBytes,
  fetchPlaySources,
  fetchReleasePage,
  fetchText,
  isCloudflareError,
  loadReleaseCache,
  type PlaySource,
} from './api.ts';
import { extractM3u8FromKwik } from './kwik.ts';

const MAX_STREAM_SESSIONS = 24;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const TOKEN_PLACEHOLDER = '__STREAM_TOKEN__';

export interface StreamResolveRequest {
  slug: string;
  title?: string;
  episode: string;
  session?: string;
  resolution?: string;
  audio?: string;
}

export interface StreamVariantInfo {
  resolution: string;
  audio: string;
  av1: boolean;
  filesize?: string;
  selected: boolean;
}

export interface ResolvedStream {
  ok: true;
  streamId: string;
  playlistUrl: string;
  slug: string;
  title: string;
  episode: string;
  session: string;
  resolution: string;
  audio: string;
  filesize?: string;
  durationSecs: number;
  segmentCount: number;
  variants: StreamVariantInfo[];
}

export class StreamError extends Error {
  cfChallenge: boolean;
  notFound: boolean;
  status: number;

  constructor(message: string, opts?: { cfChallenge?: boolean; notFound?: boolean; status?: number }) {
    super(message);
    this.cfChallenge = opts?.cfChallenge ?? isCloudflareError(message);
    this.notFound = opts?.notFound ?? false;
    this.status = opts?.status ?? (this.cfChallenge ? 403 : this.notFound ? 404 : 502);
  }
}

interface StreamSession {
  id: string;
  createdAt: number;
  lastAccessed: number;
  referer: string;
  userAgent: string;
  rewrittenPlaylist: string;
  keys: string[];
  maps: string[];
  segments: string[];
  keyCache: Map<number, Buffer>;
}

function resolveRelativeUrl(base: string, rel: string): string {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

function selectSource(sources: PlaySource[], resolution?: string, audio?: string): PlaySource | null {
  if (!sources.length) return null;
  const reqAudio = (audio || '').trim().toLowerCase();
  const normAudio = reqAudio === 'dub' ? 'eng' : reqAudio === 'sub' ? 'jpn' : reqAudio;
  const reqRes = (resolution || '').trim();

  const candidates = sources
    .filter((s) => s.url)
    .sort((a, b) => {
      // Prefer non-AV1, matching audio, matching resolution, highest resolution
      const aAv1 = a.av1 === '1' ? 1 : 0;
      const bAv1 = b.av1 === '1' ? 1 : 0;
      if (aAv1 !== bAv1) return aAv1 - bAv1;
      return Number(b.resolution || 0) - Number(a.resolution || 0);
    });

  if (normAudio && reqRes) {
    const exact = candidates.find((s) => s.audio.toLowerCase() === normAudio && s.resolution === reqRes);
    if (exact) return exact;
  }
  if (normAudio) {
    const byAudio = candidates.find((s) => s.audio.toLowerCase() === normAudio);
    if (byAudio) return byAudio;
  }
  if (reqRes) {
    const byRes = candidates.find((s) => s.resolution === reqRes);
    if (byRes) return byRes;
  }
  return candidates[0] ?? null;
}

function rewritePlaylist(
  streamId: string,
  playlistUrl: string,
  rawBody: string,
): { body: string; keys: string[]; maps: string[]; segments: string[]; durationSecs: number } {
  const keys: string[] = [];
  const maps: string[] = [];
  const segments: string[] = [];
  let durationSecs = 0;

  const outLines: string[] = [];
  const lines = rawBody.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const val = Number.parseFloat(line.slice(8).split(',')[0] || '0');
      if (Number.isFinite(val)) durationSecs += val;
      outLines.push(line);
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const rewritten = line.replace(/URI="([^"]+)"/, (_full, uri: string) => {
        const abs = resolveRelativeUrl(playlistUrl, uri);
        let idx = keys.indexOf(abs);
        if (idx === -1) {
          idx = keys.length;
          keys.push(abs);
        }
        return `URI="/api/stream/hls/${streamId}/key/${idx}.key?token=${TOKEN_PLACEHOLDER}"`;
      });
      outLines.push(rewritten);
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const rewritten = line.replace(/URI="([^"]+)"/, (_full, uri: string) => {
        const abs = resolveRelativeUrl(playlistUrl, uri);
        let idx = maps.indexOf(abs);
        if (idx === -1) {
          idx = maps.length;
          maps.push(abs);
        }
        return `URI="/api/stream/hls/${streamId}/map/${idx}.mp4?token=${TOKEN_PLACEHOLDER}"`;
      });
      outLines.push(rewritten);
      continue;
    }

    if (line.startsWith('#')) {
      outLines.push(line);
      continue;
    }

    const absSeg = resolveRelativeUrl(playlistUrl, line);
    const idx = segments.length;
    segments.push(absSeg);
    outLines.push(`/api/stream/hls/${streamId}/seg/${idx}.ts?token=${TOKEN_PLACEHOLDER}`);
  }

  return {
    body: `${outLines.join('\n')}\n`,
    keys,
    maps,
    segments,
    durationSecs,
  };
}

export class StreamManager {
  private sessions = new Map<string, StreamSession>();

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, sess] of this.sessions.entries()) {
      if (now - sess.lastAccessed > SESSION_TTL_MS) {
        this.sessions.delete(id);
      }
    }
    while (this.sessions.size >= MAX_STREAM_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) this.sessions.delete(oldestKey);
      else break;
    }
  }

  async resolveEpisode(cfg: AppConfig, req: StreamResolveRequest): Promise<ResolvedStream> {
    const slug = (req.slug || '').trim();
    const episode = (req.episode || '').trim();
    if (!slug || !episode) {
      throw new StreamError('Missing slug or episode.', { notFound: true });
    }

    let epSession = (req.session || '').trim();
    if (!epSession) {
      let { items } = loadReleaseCache(slug);
      let target = items.find((e) => epMatches(episodeValueStr(e.episode), episode));
      if (!target) {
        try {
          const p1 = await fetchReleasePage(slug, 1, cfg);
          target = p1.items.find((e) => epMatches(episodeValueStr(e.episode), episode));
          if (!target) {
            items = await fetchAllReleases(slug, cfg);
            target = items.find((e) => epMatches(episodeValueStr(e.episode), episode));
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new StreamError(msg);
        }
      }
      if (!target?.session) {
        throw new StreamError(`Episode ${episode} not found.`, { notFound: true });
      }
      epSession = target.session;
    }

    let sources: PlaySource[];
    try {
      sources = await fetchPlaySources(slug, epSession, cfg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StreamError(msg);
    }

    const chosen = selectSource(sources, req.resolution, req.audio);
    if (!chosen) {
      throw new StreamError('No playable streams found for this episode.', { notFound: true });
    }

    let kwikHtml: string;
    try {
      kwikHtml = await fetchText(chosen.url, cfg, 'https://animepahe.pw/');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StreamError(`Failed to load Kwik embed: ${msg}`);
    }

    const m3u8Url = extractM3u8FromKwik(kwikHtml);
    if (!m3u8Url) {
      throw new StreamError('Could not extract HLS playlist URL from Kwik.');
    }

    let playlistText: string;
    try {
      playlistText = await fetchText(m3u8Url, cfg, 'https://kwik.cx/');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StreamError(`Failed to fetch HLS playlist: ${msg}`);
    }

    // If master playlist, follow first variant
    let mediaUrl = m3u8Url;
    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      const lines = playlistText.split(/\r?\n/).map((l) => l.trim());
      const variantLine = lines.find((l) => l && !l.startsWith('#'));
      if (variantLine) {
        mediaUrl = resolveRelativeUrl(m3u8Url, variantLine);
        playlistText = await fetchText(mediaUrl, cfg, 'https://kwik.cx/');
      }
    }

    this.pruneExpired();
    const streamId = crypto.randomBytes(12).toString('hex');
    const rewritten = rewritePlaylist(streamId, mediaUrl, playlistText);

    const now = Date.now();
    this.sessions.set(streamId, {
      id: streamId,
      createdAt: now,
      lastAccessed: now,
      referer: 'https://kwik.cx/',
      userAgent: cfg.ua?.trim() || DEFAULT_UA,
      rewrittenPlaylist: rewritten.body,
      keys: rewritten.keys,
      maps: rewritten.maps,
      segments: rewritten.segments,
      keyCache: new Map(),
    });

    const variants: StreamVariantInfo[] = sources.map((s) => ({
      resolution: s.resolution,
      audio: s.audio,
      av1: s.av1 === '1',
      ...(s.filesize ? { filesize: s.filesize } : {}),
      selected: s.url === chosen.url,
    }));

    return {
      ok: true,
      streamId,
      playlistUrl: `/api/stream/hls/${streamId}/playlist.m3u8`,
      slug,
      title: req.title || slug,
      episode,
      session: epSession,
      resolution: chosen.resolution,
      audio: chosen.audio,
      ...(chosen.filesize ? { filesize: chosen.filesize } : {}),
      durationSecs: rewritten.durationSecs,
      segmentCount: rewritten.segments.length,
      variants,
    };
  }

  closeSession(id: string): boolean {
    return this.sessions.delete(id);
  }

  renderPlaylist(id: string, token: string): string | null {
    const sess = this.sessions.get(id);
    if (!sess) return null;
    sess.lastAccessed = Date.now();
    return sess.rewrittenPlaylist.replaceAll(TOKEN_PLACEHOLDER, encodeURIComponent(token));
  }

  async fetchKey(id: string, idx: number, cfg: AppConfig): Promise<Buffer> {
    const sess = this.sessions.get(id);
    if (!sess || idx < 0 || idx >= sess.keys.length) {
      throw new StreamError('Key not found.', { notFound: true });
    }
    sess.lastAccessed = Date.now();
    const cached = sess.keyCache.get(idx);
    if (cached) return cached;
    const { bytes } = await fetchBytes(sess.keys[idx], cfg, sess.referer);
    sess.keyCache.set(idx, bytes);
    return bytes;
  }

  async fetchMap(id: string, idx: number, cfg: AppConfig): Promise<Buffer> {
    const sess = this.sessions.get(id);
    if (!sess || idx < 0 || idx >= sess.maps.length) {
      throw new StreamError('Map not found.', { notFound: true });
    }
    sess.lastAccessed = Date.now();
    const { bytes } = await fetchBytes(sess.maps[idx], cfg, sess.referer);
    return bytes;
  }

  async fetchSegment(id: string, idx: number, cfg: AppConfig): Promise<Buffer> {
    const sess = this.sessions.get(id);
    if (!sess || idx < 0 || idx >= sess.segments.length) {
      throw new StreamError('Segment not found.', { notFound: true });
    }
    sess.lastAccessed = Date.now();
    const { bytes } = await fetchBytes(sess.segments[idx], cfg, sess.referer, 30000);
    return bytes;
  }
}
