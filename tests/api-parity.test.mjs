import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONTRACT = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'shared', 'api-contract.json'), 'utf8'),
);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 3999;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForReady(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/`);
      if (res.status === 200) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Backend at ${baseUrl} did not become ready: ${lastErr}`);
}

function assertHasKeys(obj, keys, label) {
  assert.equal(typeof obj, 'object', `${label} must be an object`);
  assert.notEqual(obj, null, `${label} must not be null`);
  for (const key of keys) {
    assert.ok(key in obj, `${label} missing required key "${key}"`);
  }
}

describe('Shared API Contract — Static Parity (TS vs Rust)', () => {
  const tsSource = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8');
  const rustSource = fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'server.rs'), 'utf8');

  test('every contract route exists in both server.ts and src-tauri/src/server.rs', () => {
    for (const route of CONTRACT.routes) {
      assert.ok(
        tsSource.includes(`'${route.path}'`) || tsSource.includes(`"${route.path}"`),
        `TypeScript server.ts is missing route ${route.method} ${route.path}`,
      );
      assert.ok(
        rustSource.includes(`"${route.path}"`),
        `Rust src-tauri/src/server.rs is missing route ${route.method} ${route.path}`,
      );
    }
  });
});

describe('Shared API Contract — Live Behavioral Parity', () => {
  let baseUrl = process.env.PARITY_BASE_URL || '';
  let childProc = null;
  let tempDataDir = '';
  let token = '';

  before(async () => {
    if (!baseUrl) {
      const port = await getFreePort();
      tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paheflow-parity-'));
      const distIndex = path.join(ROOT, 'dist', 'client', 'index.html');
      const useProd = fs.existsSync(distIndex);
      const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

      childProc = spawn(process.execPath, [tsxCli, path.join(ROOT, 'server.ts')], {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ENV: useProd ? 'production' : 'development',
          PORT: String(port),
          ANIMEPAHE_GUI_HOST: '127.0.0.1',
          ANIMEPAHE_GUI_DATA_DIR: tempDataDir,
          ANIMEPAHE_GUI_CACHE_DIR: path.join(tempDataDir, 'cache'),
          ANIMEPAHE_GUI_RESOURCES: ROOT,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      baseUrl = `http://127.0.0.1:${port}`;
      await waitForReady(baseUrl);
    }

    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const match = html.match(/name="app-token"\s+content="([^"]+)"/);
    assert.ok(match && match[1] && match[1] !== '__APP_TOKEN__', 'index.html must inject session token');
    token = match[1];
  });

  after(() => {
    if (childProc && !childProc.killed) {
      childProc.kill('SIGTERM');
    }
    if (tempDataDir) {
      try {
        fs.rmSync(tempDataDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  const authHeaders = () => ({
    'X-App-Token': token,
    'Content-Type': 'application/json',
  });

  test('rejects missing token with 403 on protected routes', async () => {
    for (const ep of [
      '/api/state',
      '/api/config',
      '/api/events',
    ]) {
      const r = await fetch(`${baseUrl}${ep}`);
      assert.equal(r.status, CONTRACT.auth.missingTokenStatus, `${ep} must return 403 without token`);
    }
  });

  test('GET /api/state matches PublicConfig, HealthInfo, DependencyItem, Catalog, and JobState schemas', async () => {
    const r = await fetch(`${baseUrl}/api/state`, { headers: authHeaders() });
    assert.equal(r.status, 200);
    const body = await r.json();

    assertHasKeys(body.config, CONTRACT.schemas.PublicConfig, 'state.config');
    assert.ok(!('cf' in body.config), 'state.config must never leak raw cf secret');
    assertHasKeys(body.health, CONTRACT.schemas.HealthInfo, 'state.health');
    assert.ok(Array.isArray(body.dependencies) && body.dependencies.length > 0, 'dependencies must be non-empty array');
    assertHasKeys(body.dependencies[0], CONTRACT.schemas.DependencyItem, 'state.dependencies[0]');
    assert.ok(Array.isArray(body.catalog?.items) && body.catalog.items.length > 1000, 'catalog must include anime.list entries');
    assertHasKeys(body.job, CONTRACT.schemas.JobState, 'state.job');
  });

  test('GET /api/health, /api/deps, /api/catalog, /api/library, /api/logs match contract', async () => {
    const health = await (await fetch(`${baseUrl}/api/health`, { headers: authHeaders() })).json();
    assertHasKeys(health, CONTRACT.schemas.HealthInfo, '/api/health');

    const deps = await (await fetch(`${baseUrl}/api/deps`, { headers: authHeaders() })).json();
    assert.ok(Array.isArray(deps) && deps.length > 0);
    assertHasKeys(deps[0], CONTRACT.schemas.DependencyItem, '/api/deps[0]');

    const cat = await (await fetch(`${baseUrl}/api/catalog`, { headers: authHeaders() })).json();
    assert.ok(Array.isArray(cat.items) && cat.items.length > 1000);
    assert.equal(cat.count, cat.items.length);

    const lib = await (await fetch(`${baseUrl}/api/library`, { headers: authHeaders() })).json();
    assert.ok(Array.isArray(lib.items));

    const logsRes = await fetch(`${baseUrl}/api/logs`, { headers: authHeaders() });
    assert.equal(logsRes.status, 200);
    const logs = await logsRes.json();
    assert.ok(Array.isArray(logs.logs));
  });

  test('GET /api/stats and POST /api/stats/clear match StatsResponse and PeriodStats schemas', async () => {
    const res = await fetch(`${baseUrl}/api/stats`, { headers: authHeaders() });
    assert.equal(res.status, 200);
    const stats = await res.json();
    assertHasKeys(stats, CONTRACT.schemas.StatsResponse, '/api/stats');
    assertHasKeys(stats.overall, CONTRACT.schemas.PeriodStats, '/api/stats.overall');
    assert.ok(Array.isArray(stats.daily), 'stats.daily must be an array');
    assert.ok(Array.isArray(stats.monthly), 'stats.monthly must be an array');
    assert.ok(Array.isArray(stats.yearly), 'stats.yearly must be an array');
    assert.ok(Array.isArray(stats.recent), 'stats.recent must be an array');

    const clearRes = await fetch(`${baseUrl}/api/stats/clear`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    assert.equal(clearRes.status, 200);
    const cleared = await clearRes.json();
    assert.equal(cleared.ok, true);
    assertHasKeys(cleared.stats, CONTRACT.schemas.StatsResponse, '/api/stats/clear.stats');
    assertHasKeys(cleared.stats.overall, CONTRACT.schemas.PeriodStats, '/api/stats/clear.stats.overall');
    assert.equal(cleared.stats.overall.downloads, 0);
  });

  test('POST /api/config + POST /api/sync-credentials + POST /api/auto-detect-cookie roundtrip', async () => {
    const saveRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0',
        concurrent_fragments: 24,
        concurrent_episodes: 3,
        cf: 'parity-test-clearance-value-12345',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assertHasKeys(saved, CONTRACT.schemas.PublicConfig, 'POST /api/config');
    assert.equal(saved.concurrentFragments, 24);
    assert.equal(saved.concurrent_fragments, 24);
    assert.equal(saved.concurrentEpisodes, 3);
    assert.equal(saved.cfConfigured, true);
    assert.equal(saved.cfLength, 'parity-test-clearance-value-12345'.length);

    // Ensure concurrent_episodes clamps at 5 max
    const clampRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ concurrent_episodes: 9 }),
    });
    assert.equal(clampRes.status, 200);
    const clamped = await clampRes.json();
    assert.equal(clamped.concurrentEpisodes, 5);

    const beforeSync = Date.now() - 5;
    const syncRes = await fetch(`${baseUrl}/api/sync-credentials`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ cf: 'synced-clearance-token-abcdef1234' }),
    });
    assert.equal(syncRes.status, 200);
    const synced = await syncRes.json();
    assert.equal(synced.ok, true);
    assertHasKeys(synced.config, CONTRACT.schemas.PublicConfig, 'sync-credentials.config');
    assert.equal(synced.config.cfConfigured, true);

    const detectRes = await fetch(`${baseUrl}/api/auto-detect-cookie`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ since: beforeSync }),
    });
    assert.equal(detectRes.status, 200);
    const detected = await detectRes.json();
    assert.equal(detected.ok, true);
    assertHasKeys(detected.config, CONTRACT.schemas.PublicConfig, 'auto-detect.config');

    // Clean up test cookie
    await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ cf: '' }),
    });
  });

  test('queue pause/add/remove/clear lifecycle matches contract', async () => {
    const pauseRes = await fetch(`${baseUrl}/api/queue/pause`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    assert.equal(pauseRes.status, 200);
    const paused = await pauseRes.json();
    assert.equal(paused.job.queueHold, true);

    const addRes = await fetch(`${baseUrl}/api/queue`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ slug: 'parity-test-slug', title: 'Parity Test Anime', episodes: '1-2' }),
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    assert.equal(added.job.queueHold, true);
    assert.ok(Array.isArray(added.job.queue) && added.job.queue.some((q) => q.slug === 'parity-test-slug'));

    const addSecondRes = await fetch(`${baseUrl}/api/queue`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ slug: 'parity-test-slug-2', title: 'Parity Test Anime 2', episodes: '1' }),
    });
    assert.equal(addSecondRes.status, 200);

    const removeRes = await fetch(`${baseUrl}/api/queue/remove`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ slug: 'parity-test-slug-2' }),
    });
    assert.equal(removeRes.status, 200);
    const removed = await removeRes.json();
    assert.ok(!removed.job.queue.some((q) => q.slug === 'parity-test-slug-2'));

    const clearRes = await fetch(`${baseUrl}/api/queue/clear`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    assert.equal(clearRes.status, 200);
    const cleared = await clearRes.json();
    assert.equal(cleared.job.queue.length, 0);

    const resumeRes = await fetch(`${baseUrl}/api/queue/resume`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    assert.equal(resumeRes.status, 200);
    const resumed = await resumeRes.json();
    assert.equal(resumed.job.queueHold, false);
    assert.equal(resumed.job.stopped, false);
  });

  test('queue group/episode pause and stop -> resume clear paused and stopped flags', async () => {
    await fetch(`${baseUrl}/api/queue/pause`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    const addRes = await fetch(`${baseUrl}/api/queue`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ slug: 'resume-test-slug', title: 'Resume Test Anime', episodes: '1-2' }),
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    const entry = added.job.queue.find((q) => q.slug === 'resume-test-slug');
    assert.ok(entry, 'resume-test-slug must be queued');

    // Pause group, then verify queue/resume unpauses it and clears hold
    const grpPauseRes = await fetch(`${baseUrl}/api/queue/group/pause`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ queueId: entry.id }),
    });
    assert.equal(grpPauseRes.status, 200);
    const grpPaused = await grpPauseRes.json();
    assert.equal(grpPaused.job.queue.find((q) => q.id === entry.id)?.status, 'paused');

    // Also simulate stop while held, then pause-queue again so resume doesn't hit network
    await fetch(`${baseUrl}/api/stop`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    const epResumeRes = await fetch(`${baseUrl}/api/queue/ep/resume`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ queueId: entry.id, epId: '1' }),
    });
    assert.equal(epResumeRes.status, 200);
    const epResumed = await epResumeRes.json();
    assert.equal(epResumed.job.queueHold, false);
    assert.equal(epResumed.job.stopped, false);
    const resumedEntry = epResumed.job.queue.find((q) => q.id === entry.id);
    assert.ok(resumedEntry && resumedEntry.status !== 'paused');

    // Clean up
    await fetch(`${baseUrl}/api/queue/pause`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    await fetch(`${baseUrl}/api/queue/clear`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
    await fetch(`${baseUrl}/api/queue/resume`, {
      method: 'POST',
      headers: authHeaders(),
      body: '{}',
    });
  });

  test('GET /api/events opens SSE stream and emits state event', async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    let received = '';
    try {
      const res = await fetch(`${baseUrl}/api/events?token=${encodeURIComponent(token)}`, {
        signal: ctrl.signal,
      });
      assert.equal(res.status, 200);
      assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      while (!received.includes('event: state')) {
        const { value, done } = await reader.read();
        if (done) break;
        received += dec.decode(value, { stream: true });
      }
    } catch (err) {
      if (err?.name !== 'AbortError') throw err;
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
    assert.ok(received.includes('event: state'), `Expected SSE state event, got: ${received.slice(0, 200)}`);
  });
});
