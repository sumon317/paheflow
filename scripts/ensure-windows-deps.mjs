#!/usr/bin/env node
/**
 * Ensures all Windows runtime dependencies are downloaded into `src-tauri/bin/`
 * and `src-tauri/firefox/` before Tauri bundles them into `<install_dir>/app-bundle/`:
 *   - curl-impersonate.exe (TLS/HTTP2 browser impersonation for Cloudflare)
 *   - ffmpeg.exe           (fallback stream remuxer)
 *   - mpv.exe (+ DLLs)     (optional external media player)
 *   - firefox/ (Gecko)     (built-in Firefox/Gecko engine for Cloudflare verification)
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
const SHINCHIRO_LATEST_API = 'https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases/latest';
const GYAN_FFMPEG_ZIP = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
const FIREFOX_WIN64_URL = 'https://download.mozilla.org/?product=firefox-latest-ssl&os=win64&lang=en-US';

fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(firefoxDir, { recursive: true });

if (process.platform !== 'win32') {
  process.exit(0);
}

function githubHeaders() {
  const headers = {
    'User-Agent': 'PaheFlow-Build/1.0',
    Accept: 'application/vnd.github+json',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  return headers;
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

function find7zBinary() {
  const candidates = [
    '7z',
    '7za',
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--help'], { stdio: 'ignore' });
      return bin;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function extractArchive(archivePath, destDir) {
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    execFileSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'inherit' });
    return;
  }
  if (lower.endsWith('.7z')) {
    const sevenZip = find7zBinary();
    if (sevenZip) {
      execFileSync(sevenZip, ['x', '-y', `-o${destDir}`, archivePath], { stdio: 'inherit' });
      return;
    }
    // Windows 11 bsdtar supports .7z natively as fallback
    execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'inherit' });
    return;
  }
  if (lower.endsWith('.zip')) {
    try {
      execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'inherit' });
      return;
    } catch {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
        ],
        { stdio: 'inherit' },
      );
      return;
    }
  }
  throw new Error(`Unsupported archive format: ${archivePath}`);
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

async function ensureCurlImpersonate() {
  const targetPath = path.join(binDir, 'curl-impersonate.exe');
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 500_000) {
    console.log(`[ensure-windows-deps] Using existing curl-impersonate.exe (${fs.statSync(targetPath).size} bytes)`);
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paheflow-curl-imp-'));
  try {
    const archivePath = path.join(tmpDir, 'curl-impersonate-win64.tar.gz');
    await downloadFile(CURL_IMPERSONATE_URL, archivePath);
    extractArchive(archivePath, tmpDir);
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

let shinchiroAssetsPromise = null;
function fetchShinchiroAssets() {
  if (!shinchiroAssetsPromise) {
    shinchiroAssetsPromise = (async () => {
      const resp = await fetch(SHINCHIRO_LATEST_API, { headers: githubHeaders() });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} querying ${SHINCHIRO_LATEST_API}`);
      }
      const data = await resp.json();
      return Array.isArray(data.assets) ? data.assets : [];
    })();
  }
  return shinchiroAssetsPromise;
}

async function ensureFfmpeg() {
  const targetPath = path.join(binDir, 'ffmpeg.exe');
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 5_000_000) {
    console.log(`[ensure-windows-deps] Using existing ffmpeg.exe (${fs.statSync(targetPath).size} bytes)`);
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paheflow-ffmpeg-'));
  try {
    let extracted = null;
    try {
      const assets = await fetchShinchiroAssets();
      const asset = assets.find(
        (a) =>
          typeof a.name === 'string' &&
          a.name.startsWith('ffmpeg-x86_64-') &&
          !a.name.includes('-v3-') &&
          a.name.endsWith('.7z'),
      );
      if (asset?.browser_download_url) {
        const archivePath = path.join(tmpDir, asset.name);
        await downloadFile(asset.browser_download_url, archivePath);
        extractArchive(archivePath, tmpDir);
        extracted = findFileRecursive(tmpDir, 'ffmpeg.exe');
      }
    } catch (err) {
      console.warn(`[ensure-windows-deps] shinchiro ffmpeg fetch failed (${err.message}), trying gyan.dev zip fallback...`);
    }

    if (!extracted) {
      const zipPath = path.join(tmpDir, 'ffmpeg-release-essentials.zip');
      await downloadFile(GYAN_FFMPEG_ZIP, zipPath);
      extractArchive(zipPath, tmpDir);
      extracted = findFileRecursive(tmpDir, 'ffmpeg.exe');
    }

    if (!extracted) {
      throw new Error('ffmpeg.exe not found inside downloaded archive');
    }
    fs.copyFileSync(extracted, targetPath);
    const size = fs.statSync(targetPath).size;
    if (size < 5_000_000) {
      throw new Error(`Extracted ffmpeg.exe looks too small (${size} bytes)`);
    }
    console.log(`[ensure-windows-deps] Bundled ffmpeg.exe (${size} bytes)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function ensureMpv() {
  const targetPath = path.join(binDir, 'mpv.exe');
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 5_000_000) {
    console.log(`[ensure-windows-deps] Using existing mpv.exe (${fs.statSync(targetPath).size} bytes)`);
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paheflow-mpv-'));
  try {
    const assets = await fetchShinchiroAssets();
    const asset = assets.find(
      (a) =>
        typeof a.name === 'string' &&
        a.name.startsWith('mpv-x86_64-') &&
        !a.name.includes('-v3-') &&
        !a.name.includes('-dev-') &&
        a.name.endsWith('.7z'),
    );
    if (!asset?.browser_download_url) {
      throw new Error('Could not locate mpv-x86_64-*.7z asset in shinchiro/mpv-winbuild-cmake latest release');
    }
    const archivePath = path.join(tmpDir, asset.name);
    await downloadFile(asset.browser_download_url, archivePath);
    extractArchive(archivePath, tmpDir);
    const extracted = findFileRecursive(tmpDir, 'mpv.exe');
    if (!extracted) {
      throw new Error('mpv.exe not found inside downloaded archive');
    }
    fs.copyFileSync(extracted, targetPath);

    // Copy any companion DLLs (such as d3dcompiler_43.dll) sitting alongside mpv.exe
    const mpvDir = path.dirname(extracted);
    for (const entry of fs.readdirSync(mpvDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.dll')) {
        fs.copyFileSync(path.join(mpvDir, entry.name), path.join(binDir, entry.name));
      }
    }

    const size = fs.statSync(targetPath).size;
    if (size < 5_000_000) {
      throw new Error(`Extracted mpv.exe looks too small (${size} bytes)`);
    }
    console.log(`[ensure-windows-deps] Bundled mpv.exe (${size} bytes)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const FIREFOX_SKIP_NAMES = new Set([
  'updater.exe',
  'updater.ini',
  'update-settings.ini',
  'maintenanceservice.exe',
  'maintenanceservice_installer.exe',
  'crashreporter.exe',
  'crashreporter.ini',
  'minidump-analyzer.exe',
  'pingsender.exe',
  'default-browser-agent.exe',
  'uninstall',
]);

function copyFilteredDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (FIREFOX_SKIP_NAMES.has(entry.name.toLowerCase())) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

async function ensureFirefoxGecko() {
  const targetExe = path.join(firefoxDir, 'firefox.exe');
  const targetXul = path.join(firefoxDir, 'xul.dll');
  if (
    fs.existsSync(targetExe) &&
    fs.existsSync(targetXul) &&
    fs.statSync(targetXul).size > 20_000_000
  ) {
    console.log(
      `[ensure-windows-deps] Using existing bundled Firefox Gecko runtime (${fs.statSync(targetXul).size} bytes xul.dll)`,
    );
    return;
  }

  const sevenZip = find7zBinary();
  if (!sevenZip) {
    throw new Error('7-Zip (7z.exe) is required to extract the bundled Mozilla Firefox Gecko runtime');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paheflow-firefox-gecko-'));
  try {
    const setupPath = path.join(tmpDir, 'firefox-setup.exe');
    await downloadFile(FIREFOX_WIN64_URL, setupPath);
    const extractDir = path.join(tmpDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync(sevenZip, ['x', '-y', `-o${extractDir}`, setupPath], { stdio: 'inherit' });

    const extractedExe = findFileRecursive(extractDir, 'firefox.exe');
    if (!extractedExe) {
      throw new Error('firefox.exe not found inside extracted Mozilla Firefox installer');
    }
    const coreDir = path.dirname(extractedExe);

    // Clean any stale files in src-tauri/firefox (preserving .gitkeep)
    for (const entry of fs.readdirSync(firefoxDir)) {
      if (entry === '.gitkeep') continue;
      fs.rmSync(path.join(firefoxDir, entry), { recursive: true, force: true });
    }

    copyFilteredDir(coreDir, firefoxDir);

    if (!fs.existsSync(targetExe) || !fs.existsSync(targetXul)) {
      throw new Error('Bundled Firefox Gecko runtime is incomplete (missing firefox.exe or xul.dll)');
    }
    console.log(
      `[ensure-windows-deps] Bundled Firefox Gecko runtime in src-tauri/firefox/ (xul.dll: ${fs.statSync(targetXul).size} bytes)`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await ensureCurlImpersonate();
await ensureFfmpeg();
await ensureMpv();
await ensureFirefoxGecko();
console.log('[ensure-windows-deps] All Windows runtime binaries & Firefox Gecko runtime are ready.');
