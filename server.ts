import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  detectAvailableAudios,
  enrichLatestMeta,
  fetchAllReleases,
  fetchAvailableOptions,
  fetchBytes,
  fetchReleasePage,
  filterEpisodesByAudio,
  getCatalog,
  latestReleases,
  loadReleaseCache,
  refreshCatalog,
  saveReleaseCache,
  searchAnime,
  type LatestMetaQuery,
} from './server/api.ts';
import { autoDetectBrowserCookie, launchCfSolverBrowser } from './server/autocookie.ts';
import {
  APP_VERSION,
  cacheDir,
  publicConfig,
  readConfig,
  resourceDir,
  writeConfig,
} from './server/config.ts';
import {
  deleteLibraryFile,
  deleteLibraryFolder,
  scanLibrary,
} from './server/library.ts';
import { Runner, type JobState, type LogEntry } from './server/runner.ts';
import { StreamError, StreamManager, type StreamResolveRequest } from './server/stream.ts';

const PORT = Number(process.env.PORT || process.env.ANIMEPAHE_GUI_PORT || 3000);
const HOST = process.env.ANIMEPAHE_GUI_HOST || '0.0.0.0';

const TOKEN = process.env.ANIMEPAHE_APP_TOKEN?.trim() || crypto.randomBytes(18).toString('base64url');
const runner = new Runner();
const streamManager = new StreamManager();
let lastCredentialSyncAt = 0;

const app = express();
app.use(express.json({ limit: '2mb' }));

// Allow browser extensions (auto-sync) CORS access while preserving same-origin defaults
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-App-Token');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
  }
  next();
});

function hasValidToken(req: Request, allowQuery = false): boolean {
  const headerToken = req.header('X-App-Token') || '';
  if (headerToken === TOKEN) return true;
  if (allowQuery && typeof req.query.token === 'string' && req.query.token === TOKEN) {
    return true;
  }
  return false;
}

function requireToken(allowQuery = false) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!hasValidToken(req, allowQuery)) {
      res.status(403).json({ error: 'Invalid or missing session token' });
      return;
    }
    next();
  };
}

function depsPayload() {
  return [
    {
      name: 'Node.js Runtime',
      purpose: 'Built-in HTTP client, catalog search & HLS stream proxy',
      required: true,
      found: true,
      path: process.execPath,
    },
    {
      name: 'HLS Downloader',
      purpose: 'Built-in concurrent HLS segment fetcher & AES-128 decryptor',
      required: true,
      found: true,
      path: 'built-in-node',
    },
    {
      name: 'Web Stream Player',
      purpose: 'Built-in browser HLS video player',
      required: false,
      found: true,
      path: 'browser-hls',
    },
  ];
}

function healthPayload() {
  const cfg = readConfig();
  const cf = cfg.cf.trim();
  const ua = cfg.ua.trim();
  return {
    cfConfigured: cf.length > 0,
    uaConfigured: ua.length > 0,
    cfLength: cf.length,
    error: '',
  };
}

function queuePayload(extra: Record<string, unknown> = {}) {
  const snap = runner.snapshot(false);
  return {
    ok: true,
    queue: snap.queue,
    queueHold: snap.queueHold,
    job: snap,
    ...extra,
  };
}

// ------------------------------------------------------------------ Static icons & legacy assets

app.use(
  '/static',
  express.static(path.join(resourceDir(), 'static'), {
    etag: true,
    maxAge: 0,
  }),
);

// ------------------------------------------------------------------ Core State & Config

app.get('/api/state', requireToken(), (_req: Request, res: Response) => {
  const cfg = readConfig();
  res.json({
    config: publicConfig(cfg),
    health: healthPayload(),
    dependencies: depsPayload(),
    catalog: { items: getCatalog() },
    job: runner.snapshot(false),
  });
});

app.get('/api/health', requireToken(), (_req: Request, res: Response) => {
  res.json(healthPayload());
});

app.get('/api/deps', requireToken(), (_req: Request, res: Response) => {
  res.json(depsPayload());
});

app.get('/api/config', requireToken(), (_req: Request, res: Response) => {
  res.json(publicConfig(readConfig()));
});

app.post('/api/config', requireToken(), (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const current = readConfig();
    if (typeof body.cf === 'string') current.cf = body.cf.trim();
    if (typeof body.ua === 'string') current.ua = body.ua.trim();
    if (body.concurrent_fragments !== undefined) {
      current.concurrent_fragments = Number(body.concurrent_fragments);
    } else if (body.concurrentFragments !== undefined) {
      current.concurrent_fragments = Number(body.concurrentFragments);
    }
    const dirVal =
      typeof body.download_dir === 'string'
        ? body.download_dir
        : typeof body.downloadDir === 'string'
          ? body.downloadDir
          : undefined;
    if (dirVal !== undefined) {
      current.download_dir = dirVal.trim() || null;
    }
    const saved = writeConfig(current);
    res.json(publicConfig(saved));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/sync-credentials', requireToken(), (req: Request, res: Response) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const current = readConfig();
  let updated = false;
  if (typeof body.cf === 'string' && body.cf.trim()) {
    current.cf = body.cf.trim();
    updated = true;
  }
  if (typeof body.ua === 'string' && body.ua.trim()) {
    current.ua = body.ua.trim();
    updated = true;
  }
  if (!updated) {
    res.status(400).json({ ok: false, error: 'No cf or ua fields provided' });
    return;
  }
  const saved = writeConfig(current);
  lastCredentialSyncAt = Date.now();
  res.json({ ok: true, message: 'Credentials updated successfully', config: publicConfig(saved) });
});

// ------------------------------------------------------------------ Catalog, Search, Latest, Episodes

app.get('/api/catalog', requireToken(), async (req: Request, res: Response) => {
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    const items = refresh ? await refreshCatalog(readConfig()) : getCatalog();
    res.json({ items, count: items.length, refreshed: refresh });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/search', requireToken(), async (req: Request, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  try {
    const items = await searchAnime(q, readConfig());
    res.json({ items });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/latest', requireToken(), async (req: Request, res: Response) => {
  const page = Number(req.query.page || 1) || 1;
  const all = req.query.all === '1' || req.query.all === 'true';
  try {
    const data = await latestReleases(page, readConfig(), all);
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/latest/meta', requireToken(), async (req: Request, res: Response) => {
  const body = (req.body || {}) as { items?: LatestMetaQuery[] };
  const items = await enrichLatestMeta(Array.isArray(body.items) ? body.items : [], readConfig());
  res.json({ ok: true, items });
});

const ALLOWED_THUMB_DOMAINS = [
  'animepahe.com',
  'animepahe.pw',
  'animepahe.org',
  'animepahe.ru',
  'animepahe.si',
  'owocdn.com',
  'owocdn.top',
  'kwik.cx',
  'kwik.si',
];

function isAllowedThumbHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return ALLOWED_THUMB_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

app.get('/api/thumb', requireToken(true), async (req: Request, res: Response) => {
  const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!rawUrl) {
    res.status(400).json({ error: 'Missing url parameter' });
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    res.status(400).json({ error: 'Invalid URL' });
    return;
  }
  if (!isAllowedThumbHost(parsed.hostname)) {
    res.status(403).json({ error: 'Host not allowed' });
    return;
  }

  const hash = crypto.createHash('sha256').update(rawUrl).digest('hex').slice(0, 16);
  const extMatch = /\.(jpg|jpeg|png|webp)$/i.exec(parsed.pathname);
  const ext = (extMatch ? extMatch[1] : 'jpg').toLowerCase();
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const thumbDir = path.join(cacheDir(), 'thumbs');
  fs.mkdirSync(thumbDir, { recursive: true });
  const cacheFile = path.join(thumbDir, `${hash}.${ext}`);

  if (fs.existsSync(cacheFile)) {
    res
      .status(200)
      .setHeader('Content-Type', mime)
      .setHeader('Cache-Control', 'public, max-age=2592000, immutable')
      .send(fs.readFileSync(cacheFile));
    return;
  }

  const cfg = readConfig();
  const candidates = Array.from(
    new Set([
      rawUrl.replace('i.animepahe.ru', 'i.animepahe.com').replace('i.animepahe.si', 'i.animepahe.com'),
      rawUrl.replace('i.animepahe.com', 'i.animepahe.pw'),
      rawUrl,
    ]),
  );

  for (const cand of candidates) {
    try {
      const { bytes, contentType } = await fetchBytes(cand, cfg, 'https://animepahe.pw/', 10000);
      if (bytes.length > 0) {
        try {
          fs.writeFileSync(cacheFile, bytes);
        } catch {
          // Ignore cache write error
        }
        res
          .status(200)
          .setHeader('Content-Type', contentType)
          .setHeader('Cache-Control', 'public, max-age=2592000, immutable')
          .send(bytes);
        return;
      }
    } catch {
      // Try next mirror
    }
  }

  res.status(404).json({ error: 'Thumbnail not found' });
});

app.get('/api/episodes', requireToken(), async (req: Request, res: Response) => {
  const slug = typeof req.query.slug === 'string' ? req.query.slug.trim() : '';
  const allParam = req.query.all === '1' || req.query.all === 'true';
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const pageParam = req.query.page ? Number(req.query.page) : null;
  const audioFilter = typeof req.query.audio === 'string' ? req.query.audio.trim().toLowerCase() : '';
  const cfg = readConfig();

  const cached = loadReleaseCache(slug);
  if (!refresh && cached.items.length > 0) {
    const availableAudios = detectAvailableAudios(cached.items);
    const filtered = filterEpisodesByAudio(cached.items, audioFilter);
    res.json({
      items: filtered,
      lastPage: 1,
      page: 1,
      slug,
      total: filtered.length,
      totalAll: cached.items.length,
      availableAudios,
      audio: !audioFilter || audioFilter === 'all' ? null : audioFilter,
      stale: false,
    });
    return;
  }

  try {
    if (allParam || !pageParam) {
      const items = await fetchAllReleases(slug, cfg);
      const availableAudios = detectAvailableAudios(items);
      const filtered = filterEpisodesByAudio(items, audioFilter);
      const notFound = items.length === 0;
      res.json({
        items: filtered,
        lastPage: 1,
        page: 1,
        slug,
        total: filtered.length,
        totalAll: items.length,
        availableAudios,
        audio: !audioFilter || audioFilter === 'all' ? null : audioFilter,
        stale: notFound,
        notFound,
        warning: notFound ? 'No release data found on AnimePahe.' : null,
      });
    } else {
      const { items, lastPage } = await fetchReleasePage(slug, pageParam, cfg);
      if (lastPage <= 1 && items.length > 0) saveReleaseCache(slug, items);
      const availableAudios = detectAvailableAudios(items);
      const filtered = filterEpisodesByAudio(items, audioFilter);
      res.json({
        items: filtered,
        lastPage,
        page: pageParam,
        slug,
        total: filtered.length,
        totalAll: items.length,
        availableAudios,
        audio: !audioFilter || audioFilter === 'all' ? null : audioFilter,
        stale: false,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cached.items.length > 0) {
      const availableAudios = detectAvailableAudios(cached.items);
      const filtered = filterEpisodesByAudio(cached.items, audioFilter);
      res.json({
        items: filtered,
        lastPage: 1,
        page: 1,
        slug,
        total: filtered.length,
        totalAll: cached.items.length,
        availableAudios,
        audio: !audioFilter || audioFilter === 'all' ? null : audioFilter,
        stale: true,
        warning: `Using cached episodes (${msg})`,
      });
      return;
    }
    res.status(502).json({ error: msg });
  }
});

app.get('/api/episode-options', requireToken(), async (req: Request, res: Response) => {
  const slug = typeof req.query.slug === 'string' ? req.query.slug.trim() : '';
  const episode = typeof req.query.episode === 'string' ? req.query.episode.trim() : '';
  try {
    const opts = await fetchAvailableOptions(slug, episode, readConfig());
    res.json(opts);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ------------------------------------------------------------------ Runner, Queue & SSE

app.get('/api/status', requireToken(), (_req: Request, res: Response) => {
  res.json(runner.snapshot(false));
});

app.get('/api/logs', requireToken(), (req: Request, res: Response) => {
  const after = Number(req.query.after || 0) || 0;
  res.json({ logs: runner.logsSince(after) });
});

app.get('/api/events', requireToken(true), (req: Request, res: Response) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  res.write('retry: 3000\n\n');

  const afterHeader = req.header('Last-Event-ID');
  const afterQuery = typeof req.query.after === 'string' ? req.query.after : '';
  const afterSeq = Math.max(0, Number.parseInt(afterHeader || afterQuery || '0', 10) || 0);

  for (const entry of runner.logsSince(afterSeq)) {
    res.write(`id: ${entry.seq}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`);
  }
  res.write(`event: state\ndata: ${JSON.stringify(runner.snapshot(false))}\n\n`);

  const onLog = (entry: LogEntry) => {
    res.write(`id: ${entry.seq}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`);
  };
  const onState = (snap: JobState) => {
    res.write(`event: state\ndata: ${JSON.stringify(snap)}\n\n`);
  };
  const onDone = (snap: JobState) => {
    res.write(`event: done\ndata: ${JSON.stringify(snap)}\n\n`);
  };

  runner.on('log', onLog);
  runner.on('state', onState);
  runner.on('done', onDone);

  const keepalive = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(keepalive);
    runner.off('log', onLog);
    runner.off('state', onState);
    runner.off('done', onDone);
  });
});

app.post('/api/run', requireToken(), (req: Request, res: Response) => {
  try {
    const result = runner.start((req.body || {}) as Record<string, unknown>);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue', requireToken(), (req: Request, res: Response) => {
  try {
    const { message, updated } = runner.queueAdd((req.body || {}) as Record<string, unknown>);
    res.json(queuePayload({ message, updated }));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue/remove', requireToken(), (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const slug = typeof body.slug === 'string' ? body.slug.trim() : undefined;
    const rawId = body.queueId ?? body.id;
    const queueId = rawId !== undefined ? Number(rawId) : undefined;
    const title = runner.queueRemove({ slug, queueId });
    res.json(queuePayload({ message: `Removed '${title}' from the queue.` }));
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue/clear', requireToken(), (_req: Request, res: Response) => {
  const removed = runner.queueClear();
  res.json(queuePayload({ removed }));
});

app.post('/api/queue/pause', requireToken(), (_req: Request, res: Response) => {
  runner.queueSetHold(true);
  res.json(queuePayload());
});

app.post('/api/queue/resume', requireToken(), (_req: Request, res: Response) => {
  runner.resume();
  res.json(queuePayload());
});

function parseEpAction(body: Record<string, unknown>): { queueId: number; epId: string } {
  const queueId = Number(body.queueId);
  const epId = typeof body.epId === 'string' ? body.epId.trim() : '';
  if (!Number.isFinite(queueId) || !epId) {
    throw new Error('Missing or invalid queueId / epId');
  }
  return { queueId, epId };
}

app.post('/api/queue/ep/pause', requireToken(), (req: Request, res: Response) => {
  try {
    const { queueId, epId } = parseEpAction((req.body || {}) as Record<string, unknown>);
    runner.queueEpSetStatus(queueId, epId, 'paused');
    res.json(queuePayload());
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue/ep/resume', requireToken(), (req: Request, res: Response) => {
  try {
    const { queueId, epId } = parseEpAction((req.body || {}) as Record<string, unknown>);
    runner.queueEpSetStatus(queueId, epId, 'queued');
    res.json(queuePayload());
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue/ep/remove', requireToken(), (req: Request, res: Response) => {
  try {
    const { queueId, epId } = parseEpAction((req.body || {}) as Record<string, unknown>);
    runner.queueEpRemove(queueId, epId);
    res.json(queuePayload());
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue/ep/move-up', requireToken(), (req: Request, res: Response) => {
  try {
    const { queueId, epId } = parseEpAction((req.body || {}) as Record<string, unknown>);
    runner.queueEpMoveUp(queueId, epId);
    res.json(queuePayload());
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue/group/pause', requireToken(), (req: Request, res: Response) => {
  try {
    const queueId = Number((req.body as Record<string, unknown>)?.queueId);
    if (!Number.isFinite(queueId)) throw new Error('Missing or invalid queueId');
    runner.queueGroupSetStatus(queueId, 'paused');
    res.json(queuePayload());
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/queue/group/resume', requireToken(), (req: Request, res: Response) => {
  try {
    const queueId = Number((req.body as Record<string, unknown>)?.queueId);
    if (!Number.isFinite(queueId)) throw new Error('Missing or invalid queueId');
    runner.queueGroupSetStatus(queueId, 'queued');
    res.json(queuePayload());
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/pause', requireToken(), (_req: Request, res: Response) => {
  const paused = runner.pause();
  res.json({ ok: true, paused, job: runner.snapshot(false) });
});

app.post('/api/resume', requireToken(), (_req: Request, res: Response) => {
  const resumed = runner.resume();
  res.json({ ok: true, resumed, job: runner.snapshot(false) });
});

app.post('/api/stop', requireToken(), (_req: Request, res: Response) => {
  const stopped = runner.stop();
  res.json({ ok: true, stopped, job: runner.snapshot(false) });
});

app.post('/api/shutdown', requireToken(), (_req: Request, res: Response) => {
  runner.stop();
  // In hosted web preview, stop active jobs without killing the Node process
  res.json({ ok: true, message: 'Active downloads stopped.' });
});

app.post('/api/clear-logs', requireToken(), (_req: Request, res: Response) => {
  runner.clearLogs();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ Library

app.get('/api/library', requireToken(), (_req: Request, res: Response) => {
  res.json({ items: scanLibrary() });
});

app.post('/api/library/delete', requireToken(), (req: Request, res: Response) => {
  try {
    const p = String((req.body as Record<string, unknown>)?.path || '');
    res.json({ ok: true, ...deleteLibraryFile(p) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/library/delete-folder', requireToken(), (req: Request, res: Response) => {
  try {
    const p = String((req.body as Record<string, unknown>)?.path || '');
    res.json({ ok: true, ...deleteLibraryFolder(p) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/open', requireToken(), (req: Request, res: Response) => {
  const p = String((req.body as Record<string, unknown>)?.path || '');
  res.json({
    ok: true,
    opened: p,
    message: 'Desktop file launcher is unavailable in cloud web preview.',
  });
});

// ------------------------------------------------------------------ Utilities & Updates

app.post('/api/test-connection', requireToken(), async (_req: Request, res: Response) => {
  const started = Date.now();
  try {
    const items = await searchAnime('one piece', readConfig());
    res.json({
      ok: true,
      message: `Connection OK — ${items.length} search result(s).`,
      elapsed: Number(((Date.now() - started) / 1000).toFixed(2)),
    });
  } catch (err) {
    res.json({
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      elapsed: Number(((Date.now() - started) / 1000).toFixed(2)),
    });
  }
});

app.get('/api/check-update', requireToken(), async (_req: Request, res: Response) => {
  const repo = process.env.PAHEFLOW_REPO || 'sumon317/paheflow';
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { 'User-Agent': `PaheFlow/${APP_VERSION}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) {
      res.json({
        ok: false,
        update_available: false,
        current_version: APP_VERSION,
        error: `GitHub returned status ${resp.status}`,
      });
      return;
    }
    const release = (await resp.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    };
    const tag = (release.tag_name || '').replace(/^v/, '');
    const apk = release.assets?.find((a) => a.name?.endsWith('.apk'))?.browser_download_url ?? null;
    res.json({
      ok: true,
      update_available: Boolean(tag && tag !== APP_VERSION),
      current_version: APP_VERSION,
      latest_version: tag || APP_VERSION,
      title: release.name || release.tag_name || APP_VERSION,
      notes: release.body || '',
      html_url: release.html_url || '',
      apk_url: apk,
    });
  } catch (err) {
    res.json({
      ok: false,
      update_available: false,
      current_version: APP_VERSION,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/pick-folder', requireToken(), (_req: Request, res: Response) => {
  res.json({ ok: true, cancelled: true });
});

app.post('/api/auto-detect-cookie', requireToken(), async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as { since?: number };
    const since = typeof body.since === 'number' ? body.since : 0;

    const detected = await autoDetectBrowserCookie();
    if (detected.found && detected.cf) {
      const current = readConfig();
      current.cf = detected.cf;
      if (detected.ua) current.ua = detected.ua;
      const saved = writeConfig(current);
      res.json({
        ok: true,
        config: publicConfig(saved),
        source: detected.browser || 'Firefox',
        host: detected.host || 'animepahe.pw',
      });
      return;
    }

    if (since > 0 && lastCredentialSyncAt > since) {
      const cfg = readConfig();
      if (cfg.cf) {
        res.json({
          ok: true,
          config: publicConfig(cfg),
          source: 'Browser Sync',
        });
        return;
      }
    }

    res.status(404).json({
      ok: false,
      error:
        detected.reason ||
        'No cf_clearance cookie detected yet. Complete the check on animepahe.pw or paste your cookie manually.',
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Auto-detect failed',
    });
  }
});

app.post('/api/open-cf-page', requireToken(), (_req: Request, res: Response) => {
  const result = launchCfSolverBrowser();
  res.json({
    ok: true,
    launched: result.launched,
    browser: result.browser || null,
    url: result.url,
  });
});

// ------------------------------------------------------------------ HLS Stream Proxy

app.post('/api/stream/resolve', requireToken(), async (req: Request, res: Response) => {
  try {
    const resolved = await streamManager.resolveEpisode(
      readConfig(),
      (req.body || {}) as StreamResolveRequest,
    );
    res.json(resolved);
  } catch (err) {
    if (err instanceof StreamError) {
      res.status(err.status).json({
        error: err.message,
        cfChallenge: err.cfChallenge,
        notFound: err.notFound,
      });
      return;
    }
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/stream/close', requireToken(), (req: Request, res: Response) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const id = String(body.streamId || body.id || '').trim();
  const closed = id ? streamManager.closeSession(id) : false;
  res.json({ ok: true, closed });
});

app.get('/api/stream/hls/:id/playlist.m3u8', requireToken(true), (req: Request, res: Response) => {
  const id = String(req.params.id || '');
  const body = streamManager.renderPlaylist(id, TOKEN);
  if (!body) {
    res.status(404).json({ error: 'Stream session not found or expired' });
    return;
  }
  res
    .status(200)
    .setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
    .setHeader('Cache-Control', 'no-store')
    .send(body);
});

function parseStreamIdx(raw: string, suffix: string): number | null {
  const cleaned = raw.endsWith(suffix) ? raw.slice(0, -suffix.length) : raw;
  if (!/^\d+$/.test(cleaned)) return null;
  return Number.parseInt(cleaned, 10);
}

app.get('/api/stream/hls/:id/key/:idx', requireToken(true), async (req: Request, res: Response) => {
  const idx = parseStreamIdx(String(req.params.idx || ''), '.key');
  if (idx === null) {
    res.status(400).json({ error: 'Invalid key index' });
    return;
  }
  try {
    const bytes = await streamManager.fetchKey(String(req.params.id || ''), idx, readConfig());
    res
      .status(200)
      .setHeader('Content-Type', 'application/octet-stream')
      .setHeader('Cache-Control', 'private, max-age=3600')
      .send(bytes);
  } catch (err) {
    const status = err instanceof StreamError ? err.status : 502;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/stream/hls/:id/map/:idx', requireToken(true), async (req: Request, res: Response) => {
  const idx = parseStreamIdx(String(req.params.idx || ''), '.mp4');
  if (idx === null) {
    res.status(400).json({ error: 'Invalid map index' });
    return;
  }
  try {
    const bytes = await streamManager.fetchMap(String(req.params.id || ''), idx, readConfig());
    res
      .status(200)
      .setHeader('Content-Type', 'video/mp4')
      .setHeader('Cache-Control', 'private, max-age=600')
      .send(bytes);
  } catch (err) {
    const status = err instanceof StreamError ? err.status : 502;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/stream/hls/:id/seg/:idx', requireToken(true), async (req: Request, res: Response) => {
  const idx = parseStreamIdx(String(req.params.idx || ''), '.ts');
  if (idx === null) {
    res.status(400).json({ error: 'Invalid segment index' });
    return;
  }
  try {
    const bytes = await streamManager.fetchSegment(String(req.params.id || ''), idx, readConfig());
    res
      .status(200)
      .setHeader('Content-Type', 'video/mp2t')
      .setHeader('Cache-Control', 'private, max-age=600')
      .send(bytes);
  } catch (err) {
    const status = err instanceof StreamError ? err.status : 502;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ------------------------------------------------------------------ Frontend (Vite dev middleware or built dist/client)

async function startServer(): Promise<void> {
  const isProd = process.env.NODE_ENV === 'production';
  const distClientDir = path.join(resourceDir(), 'dist', 'client');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });

    app.use(vite.middlewares);

    app.use(async (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/') || req.method !== 'GET') {
        next();
        return;
      }
      try {
        const htmlPath = path.join(resourceDir(), 'index.html');
        let html = fs.readFileSync(htmlPath, 'utf8');
        html = await vite.transformIndexHtml(req.originalUrl, html);
        html = html.replaceAll('__APP_TOKEN__', TOKEN);
        res
          .status(200)
          .setHeader('Content-Type', 'text/html; charset=utf-8')
          .setHeader('Cache-Control', 'no-store')
          .setHeader('X-Content-Type-Options', 'nosniff')
          .send(html);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        next(err);
      }
    });
  } else {
    app.use(express.static(distClientDir, { index: false }));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/') || req.method !== 'GET') {
        next();
        return;
      }
      const indexPath = path.join(distClientDir, 'index.html');
      if (!fs.existsSync(indexPath)) {
        res.status(404).send('Client build missing. Run npm run build.');
        return;
      }
      const html = fs.readFileSync(indexPath, 'utf8').replaceAll('__APP_TOKEN__', TOKEN);
      res
        .status(200)
        .setHeader('Content-Type', 'text/html; charset=utf-8')
        .setHeader('Cache-Control', 'no-store')
        .setHeader('X-Content-Type-Options', 'nosniff')
        .send(html);
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`PaheFlow web server listening on http://${HOST}:${PORT}`);
  });
}

void startServer();
