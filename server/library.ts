import fs from 'node:fs';
import path from 'node:path';
import { readConfig, resolveDownloadDir } from './config.ts';

const VIDEO_SUFFIXES = ['.mp4', '.mkv', '.webm', '.m4v', '.ts'];
const RESERVED_DIRS = new Set([
  'app',
  'static',
  'tests',
  'cache',
  '.git',
  'node_modules',
  'dist',
  'server',
  'src',
  'src-tauri',
  'target',
  'tools',
  'android',
  'docs',
]);

export interface LibraryEpisode {
  file: string;
  path: string;
  size: number;
  sizeText: string;
  modified: number;
  modifiedText: string;
}

export interface LibraryFolder {
  name: string;
  path: string;
  count: number;
  total: number;
  totalText: string;
  modified: number;
  episodes: LibraryEpisode[];
}

export function humanSize(size: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, size);
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return idx === 0 ? `${Math.trunc(value)} ${units[idx]}` : `${value.toFixed(1)} ${units[idx]}`;
}

function formatMtime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isVideo(filename: string): boolean {
  const lower = filename.toLowerCase();
  return VIDEO_SUFFIXES.some((s) => lower.endsWith(s));
}

function episodeSortKey(file: string): [number, number, string] {
  const stem = path.parse(file).name;
  const num = Number(stem);
  if (stem !== '' && Number.isFinite(num)) return [0, num, stem];
  const m = /^(\d+(?:\.\d+)?)/.exec(stem);
  if (m) return [0, Number(m[1]), stem];
  return [1, 0, stem];
}

function downloadRoot(): string {
  return resolveDownloadDir(readConfig());
}

export function scanLibrary(): LibraryFolder[] {
  const root = downloadRoot();
  if (!fs.existsSync(root)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const folders: LibraryFolder[] = [];
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const name = dirent.name;
    if (name.startsWith('.') || RESERVED_DIRS.has(name)) continue;

    const dirPath = path.join(root, name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const episodes: LibraryEpisode[] = [];
    let total = 0;
    let latest = 0;

    const videoFiles = files
      .filter((f) => f.isFile() && isVideo(f.name))
      .map((f) => f.name)
      .sort((a, b) => {
        const ka = episodeSortKey(a);
        const kb = episodeSortKey(b);
        if (ka[0] !== kb[0]) return ka[0] - kb[0];
        if (ka[1] !== kb[1]) return ka[1] - kb[1];
        return ka[2].localeCompare(kb[2]);
      });

    for (const fname of videoFiles) {
      const fpath = path.join(dirPath, fname);
      try {
        const stat = fs.statSync(fpath);
        const mtimeSec = stat.mtimeMs / 1000;
        total += stat.size;
        latest = Math.max(latest, mtimeSec);
        episodes.push({
          file: fname,
          path: fpath,
          size: stat.size,
          sizeText: humanSize(stat.size),
          modified: mtimeSec,
          modifiedText: formatMtime(stat.mtimeMs),
        });
      } catch {
        // Ignore unreadable file
      }
    }

    if (episodes.length > 0) {
      folders.push({
        name,
        path: dirPath,
        count: episodes.length,
        total,
        totalText: humanSize(total),
        modified: latest,
        episodes,
      });
    }
  }

  folders.sort((a, b) => b.modified - a.modified);
  return folders;
}

function resolveSafePath(candidate: string): { root: string; resolved: string } {
  if (!candidate || !candidate.trim()) {
    throw new Error('Missing path.');
  }
  const root = fs.realpathSync(downloadRoot());
  const raw = path.isAbsolute(candidate) ? candidate : path.join(root, candidate);
  const resolved = fs.realpathSync(raw);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error('Refusing to touch a path outside the download folder.');
  }
  return { root, resolved };
}

export function deleteLibraryFile(candidate: string): { deleted: string; remaining: number } {
  const { root, resolved } = resolveSafePath(candidate);
  const parent = path.dirname(resolved);
  if (parent === root || path.dirname(parent) !== root) {
    throw new Error('Only episode files inside a direct anime folder can be deleted.');
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error('Target is not a file.');
  }
  fs.unlinkSync(resolved);
  let remaining = 0;
  try {
    remaining = fs.readdirSync(parent).filter((f) => isVideo(f)).length;
    if (remaining === 0) {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors
  }
  return { deleted: resolved, remaining };
}

export function deleteLibraryFolder(candidate: string): { deleted: string; remaining: number } {
  const { root, resolved } = resolveSafePath(candidate);
  if (resolved === root || path.dirname(resolved) !== root) {
    throw new Error('Only direct anime folders in the library can be deleted.');
  }
  const folderName = path.basename(resolved);
  if (folderName.startsWith('.') || RESERVED_DIRS.has(folderName)) {
    throw new Error('Refusing to delete a reserved folder.');
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  return { deleted: resolved, remaining: 0 };
}
