#!/usr/bin/env node
/**
 * Ensures the lightweight Windows runtime binary (`curl-impersonate.exe`) is
 * downloaded into `src-tauri/bin/` before Tauri bundles it into
 * `<install_dir>/app-bundle/bin/`.
 *
 * Heavy optional/on-demand binaries are intentionally NOT bundled so the
 * Windows installer stays compact (~10-15 MB):
 *   - Stream remuxing uses PaheFlow's built-in pure-Rust MPEG-TS -> MP4 muxer
 *     (system `ffmpeg` on PATH is used automatically only if ever needed).
 *   - Cloudflare verification uses an installed Firefox-based browser, or
 *     automatically downloads a portable Firefox runtime into
 *     `%LOCALAPPDATA%\PaheFlow\firefox\` on first use if none is installed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const binDir = path.join(repoRoot, 'src-tauri', 'bin');
const firefoxDir = path.join(repoRoot, 'src-tauri', 'firefox');

const CURL_IMPERSONATE_VERSION = 'v2.3.3';
const CURL_IMPERSONATE_URL = `https://github.com/lexiforest/curl-impersonate/releases/download/${CURL_IMPERSONATE_VERSION}/curl-impersonate-${CURL_IMPERSONATE_VERSION}.x86_64-win32.tar.gz`;

fs.mkdirSync(binDir, { recursive: true });

if (process.platform !== 'win32') {
  process.exit(0);
}

function findFileRecursive(dir, targetLower) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFileRecursive(full, targetLower);
      if (hit) return hit;
    } else if (entry.name.toLowerCase() === targetLower) {
      return full;
    }
  }
  return null;
}

async function downloadFile(url, destPath) {
  console.log(`[ensure-windows-deps] Downloading ${url}...`);
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'PaheFlow-Build/1.0' },
    redirect: 'follow',
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} downloading ${url}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(destPath, buf);
}

function removeLegacyBloatedAssets() {
  for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
    const lower = entry.name.toLowerCase();
    if (lower === 'ffmpeg.exe' || lower === 'mpv.exe' || lower.endsWith('.dll')) {
      fs.rmSync(path.join(binDir, entry.name), { force: true });
      console.log(`[ensure-windows-deps] Removed legacy bundled asset ${entry.name}`);
    }
  }

  if (fs.existsSync(firefoxDir)) {
    for (const entry of fs.readdirSync(firefoxDir)) {
      if (entry === '.gitkeep') continue;
      fs.rmSync(path.join(firefoxDir, entry), { recursive: true, force: true });
    }
  }
}

async function ensureCurlImpersonate() {
  const targetPath = path.join(binDir, 'curl-impersonate.exe');
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 500_000) {
    console.log(
      `[ensure-windows-deps] Using existing curl-impersonate.exe (${fs.statSync(targetPath).size} bytes)`,
    );
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paheflow-curl-imp-'));
  try {
    const archivePath = path.join(tmpDir, 'curl-impersonate-win64.tar.gz');
    await downloadFile(CURL_IMPERSONATE_URL, archivePath);
    execFileSync('tar', ['-xzf', archivePath, '-C', tmpDir], { stdio: 'inherit' });
    const extracted = findFileRecursive(tmpDir, 'curl-impersonate.exe');
    if (!extracted) {
      throw new Error('curl-impersonate.exe not found inside downloaded archive');
    }
    fs.copyFileSync(extracted, targetPath);
    const size = fs.statSync(targetPath).size;
    if (size < 500_000) {
      throw new Error(`Extracted curl-impersonate.exe looks too small (${size} bytes)`);
    }
    console.log(`[ensure-windows-deps] Bundled curl-impersonate.exe (${size} bytes)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

removeLegacyBloatedAssets();
await ensureCurlImpersonate();
console.log('[ensure-windows-deps] Slim Windows runtime dependency (curl-impersonate.exe) is ready.');
