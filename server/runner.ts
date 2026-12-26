import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  epMatches,
  episodeValueStr,
  fetchAllReleases,
  fetchBytes,
  fetchPlaySources,
  fetchText,
  loadReleaseCache,
  titleForSlug,
} from './api.ts';
import {
  clampConcurrentEpisodes,
  clampFragments,
  dataDir,
  readConfig,
  resolveDownloadDir,
} from './config.ts';
import { extractM3u8FromKwik } from './kwik.ts';
import { humanSize } from './library.ts';
import { recordDownloadStat } from './stats.ts';

const MAX_LOGS = 2000;

export interface LogEntry {
  seq: number;
  time: number;
  level: string;
  text: string;
}

export interface ProgressState {
  percent: number | null;
  size: string | null;
  speed: string | null;
  eta: string | null;
  file: string | null;
}

export interface EpisodeProgress {
  requested: string[];
  current: string | null;
  completed: string[];
  failed: string[];
}

export interface AnimeMeta {
  slug: string;
  title: string;
  name: string;
}

export interface QueueEpisodeItem {
  epId: string;
  label: string;
  status: string; // "queued" | "downloading" | "done" | "failed" | "paused" | "skipped"
  percent: number;
  speed: string;
  eta: string;
  size: string;
  error: string;
}

export interface QueueEntry {
  id: number;
  slug: string;
  title: string;
  episodes: string;
  resolution: string;
  audio: string;
  replace: boolean;
  listOnly: boolean;
  status: string; // "queued" | "downloading" | "failed" | "paused" | "done"
  error: string;
  addedAt: number;
  episodeItems: QueueEpisodeItem[];
  expandedFromReleases: boolean;
}

export interface JobState {
  running: boolean;
  exitCode: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  args: string[];
  command: string;
  anime: AnimeMeta;
  episodes: EpisodeProgress;
  progress: ProgressState;
  playlists: string[];
  listOnly: boolean;
  stopped: boolean;
  paused: boolean;
  logs?: LogEntry[];
  logSeq: number;
  queue: QueueEntry[];
  queueHold: boolean;
}

interface QueueFile {
  version: number;
  hold: boolean;
  nextId: number;
  entries: QueueEntry[];
}

function queueFilePath(): string {
  return path.join(dataDir(), 'queue.json');
}

function parseEpisodesSpec(raw: string): string[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(token);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1], 10);
      const end = Number.parseInt(rangeMatch[2], 10);
      const step = start <= end ? 1 : -1;
      const count = Math.min(Math.abs(end - start) + 1, 500);
      for (let i = 0; i < count; i++) {
        const ep = String(start + i * step);
        if (!seen.has(ep)) {
          seen.add(ep);
          out.push(ep);
        }
      }
    } else if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function formatEpLabel(epId: string): string {
  const num = Number(epId);
  if (Number.isInteger(num) && num >= 0 && num < 10) return `EP 0${num}`;
  return `EP ${epId}`;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'Anime';
}

export class Runner extends EventEmitter {
  private state: JobState;
  private logs: LogEntry[] = [];
  private seq = 0;
  private nextQueueId = 1;
  private stopRequested = false;
  private pauseRequested = false;
  private cancelledEpKey: string | null = null;
  private pausedGroupSlug: string | null = null;
  private pumpActive = false;
  private pumpPending = false;

  constructor() {
    super();
    this.state = this.defaultState();
    this.loadQueue();
  }

  private defaultState(): JobState {
    return {
      running: false,
      exitCode: null,
      startedAt: null,
      finishedAt: null,
      args: [],
      command: '',
      anime: { slug: '', title: '', name: '' },
      episodes: { requested: [], current: null, completed: [], failed: [] },
      progress: { percent: null, size: null, speed: null, eta: null, file: null },
      playlists: [],
      listOnly: false,
      stopped: false,
      paused: false,
      logSeq: 0,
      queue: [],
      queueHold: false,
    };
  }

  private loadQueue(): void {
    const p = queueFilePath();
    if (!fs.existsSync(p)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<QueueFile>;
      const entries = Array.isArray(raw.entries) ? raw.entries : [];
      for (const entry of entries) {
        if (entry.status === 'downloading') entry.status = 'queued';
        for (const item of entry.episodeItems || []) {
          if (item.status === 'downloading') {
            item.status = 'queued';
            item.speed = '';
            item.eta = '';
          }
        }
      }
      this.state.queue = entries;
      this.state.queueHold = Boolean(raw.hold);
      const maxId = entries.reduce((acc, e) => Math.max(acc, e.id || 0), 0);
      this.nextQueueId = Math.max(Number(raw.nextId || 1), maxId + 1);
    } catch {
      // Ignore corrupt queue file
    }
  }

  private saveQueue(): void {
    try {
      const p = queueFilePath();
      const payload: QueueFile = {
        version: 1,
        hold: this.state.queueHold,
        nextId: this.nextQueueId,
        entries: this.state.queue,
      };
      fs.writeFileSync(`${p}.tmp`, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(`${p}.tmp`, p);
    } catch {
      // Non-fatal in ephemeral environment
    }
  }

  private emitState(): void {
    this.emit('state', this.snapshot(false));
  }

  log(level: string, text: string): void {
    const entry: LogEntry = {
      seq: ++this.seq,
      time: Date.now() / 1000,
      level,
      text,
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_LOGS);
    }
    this.state.logSeq = this.seq;
    this.emit('log', entry);
  }

  logsSince(afterSeq: number): LogEntry[] {
    return this.logs.filter((l) => l.seq > afterSeq);
  }

  clearLogs(): void {
    this.logs = [];
    this.emitState();
  }

  snapshot(includeLogs = false): JobState {
    const copy: JobState = JSON.parse(JSON.stringify(this.state)) as JobState;
    if (includeLogs) {
      copy.logs = [...this.logs];
    } else {
      delete copy.logs;
    }
    return copy;
  }

  queueAdd(spec: Record<string, unknown>): { message: string; updated: boolean } {
    const slug = String(spec.slug || '').trim();
    if (!slug) throw new Error('Missing anime slug.');
    const title = String(spec.title || spec.name || '').trim() || titleForSlug(slug) || slug;
    const episodesRaw = String(spec.episodes || '').trim() || '*';
    const resolution = String(spec.resolution || '').trim();
    const audio = String(spec.audio || '').trim();
    const replace = Boolean(spec.replace);
    const listOnly = Boolean(spec.listOnly ?? spec.list_only);

    const isWildcard = episodesRaw === '*';
    const parsedEps = isWildcard ? [] : parseEpisodesSpec(episodesRaw);
    const existing = this.state.queue.find((e) => e.slug === slug && e.status !== 'done');
    if (existing) {
      if (isWildcard || parsedEps.length === 0) {
        existing.episodes = '*';
        existing.expandedFromReleases = false;
        for (const item of existing.episodeItems) {
          if (item.status === 'paused' || item.status === 'failed') {
            item.status = 'queued';
            item.error = '';
          }
        }
      } else {
        const hadExisting = existing.episodeItems.length > 0;
        for (const ep of parsedEps) {
          const match = existing.episodeItems.find((i) => i.epId === ep);
          if (match) {
            if (
              match.status === 'paused' ||
              match.status === 'failed' ||
              (replace && match.status === 'done')
            ) {
              match.status = 'queued';
              match.error = '';
            }
          } else {
            existing.episodeItems.push({
              epId: ep,
              label: formatEpLabel(ep),
              status: 'queued',
              percent: 0,
              speed: '',
              eta: '',
              size: '',
              error: '',
            });
          }
        }
        if (!hadExisting) {
          existing.episodes = episodesRaw;
        } else if (existing.episodes !== '*') {
          existing.episodes = existing.episodeItems.map((i) => i.epId).join(',');
        }
      }
      if (existing.status !== 'downloading') {
        if (resolution) existing.resolution = resolution;
        if (audio) existing.audio = audio;
        existing.replace = replace;
        existing.listOnly = listOnly;
        existing.status = 'queued';
        existing.error = '';
      }
      this.saveQueue();
      this.emitState();
      this.kickPump();
      return { message: `Updated '${title}' in the download queue.`, updated: true };
    }

    const entry: QueueEntry = {
      id: this.nextQueueId++,
      slug,
      title,
      episodes: episodesRaw,
      resolution,
      audio,
      replace,
      listOnly,
      status: 'queued',
      error: '',
      addedAt: Date.now() / 1000,
      episodeItems: parsedEps.map((ep) => ({
        epId: ep,
        label: formatEpLabel(ep),
        status: 'queued',
        percent: 0,
        speed: '',
        eta: '',
        size: '',
        error: '',
      })),
      expandedFromReleases: parsedEps.length > 0,
    };

    this.state.queue.push(entry);
    this.saveQueue();
    this.emitState();
    this.kickPump();
    return { message: `Queued '${title}' for download.`, updated: false };
  }

  queueRemove(slugOrId: { slug?: string; queueId?: number }): string {
    const idx = this.state.queue.findIndex((e) =>
      slugOrId.queueId !== undefined ? e.id === slugOrId.queueId : e.slug === slugOrId.slug,
    );
    if (idx === -1) throw new Error('Queue entry not found.');
    const [removed] = this.state.queue.splice(idx, 1);
    if (this.state.running && this.state.anime.slug === removed.slug) {
      this.pausedGroupSlug = removed.slug;
    }
    this.saveQueue();
    this.emitState();
    this.kickPump();
    return removed.title;
  }

  queueClear(): number {
    const before = this.state.queue.length;
    this.state.queue = this.state.queue.filter((e) => e.status === 'downloading');
    const removed = before - this.state.queue.length;
    this.saveQueue();
    this.emitState();
    return removed;
  }

  queueSetHold(hold: boolean): void {
    this.state.queueHold = hold;
    this.pauseRequested = hold;
    this.state.paused = hold && this.state.running;
    if (hold) {
      for (const entry of this.state.queue) {
        if (entry.status === 'downloading') {
          entry.status = 'queued';
          entry.error = '';
          for (const item of entry.episodeItems) {
            if (item.status === 'downloading') {
              item.status = 'queued';
              item.speed = '';
              item.eta = '';
            }
          }
        }
      }
    } else {
      this.stopRequested = false;
      this.state.stopped = false;
      this.pausedGroupSlug = null;
      this.cancelledEpKey = null;
      for (const entry of this.state.queue) {
        for (const item of entry.episodeItems) {
          if (item.status === 'paused') {
            item.status = 'queued';
            item.error = '';
          }
        }
        if (entry.status === 'paused') {
          entry.status = 'queued';
          entry.error = '';
        }
      }
      const runnableNow = this.state.queue.some(
        (e) =>
          e.status === 'downloading' ||
          (e.status === 'queued' &&
            (e.episodeItems.length === 0 || e.episodeItems.some((i) => i.status === 'queued'))),
      );
      if (!runnableNow) {
        for (const entry of this.state.queue) {
          for (const item of entry.episodeItems) {
            if (item.status === 'failed') {
              item.status = 'queued';
              item.error = '';
            }
          }
          if (entry.status === 'failed') {
            entry.status = 'queued';
            entry.error = '';
          }
        }
      }
    }
    this.saveQueue();
    this.emitState();
    if (!hold) this.kickPump();
  }

  queueEpSetStatus(queueId: number, epId: string, status: string): void {
    const entry = this.state.queue.find((e) => e.id === queueId);
    if (!entry) throw new Error('Queue entry not found.');
    const item = entry.episodeItems.find((i) => i.epId === epId);
    if (!item) throw new Error('Episode not found in queue entry.');
    if (status === 'paused' && (item.status === 'done' || item.status === 'skipped')) {
      throw new Error('Finished episodes cannot be paused.');
    }
    const wasDownloading = item.status === 'downloading';
    item.status = status;
    if (status === 'paused') {
      item.speed = '';
      item.eta = '';
      if (wasDownloading) {
        this.cancelledEpKey = `${entry.slug}::${epId}`;
      }
      const hasRemaining = entry.episodeItems.some(
        (i) => i.status === 'queued' || i.status === 'downloading',
      );
      if (!hasRemaining) {
        entry.status = 'paused';
      }
    } else if (status === 'queued') {
      item.error = '';
      if (entry.status === 'paused' || entry.status === 'failed') {
        entry.status = 'queued';
        entry.error = '';
      }
      if (this.cancelledEpKey === `${entry.slug}::${epId}`) {
        this.cancelledEpKey = null;
      }
      if (this.pausedGroupSlug === entry.slug) {
        this.pausedGroupSlug = null;
      }
      this.state.queueHold = false;
      this.pauseRequested = false;
      this.stopRequested = false;
      this.state.stopped = false;
      this.state.paused = false;
    }
    this.saveQueue();
    this.emitState();
    if (status === 'queued') this.kickPump();
  }

  queueEpRemove(queueId: number, epId: string): void {
    const entry = this.state.queue.find((e) => e.id === queueId);
    if (!entry) throw new Error('Queue entry not found.');
    const target = entry.episodeItems.find((i) => i.epId === epId);
    if (!target) throw new Error('Episode not found in queue entry.');
    if (target.status === 'downloading') {
      this.cancelledEpKey = `${entry.slug}::${epId}`;
    }
    entry.episodeItems = entry.episodeItems.filter((i) => i.epId !== epId);
    const allFinished =
      entry.episodeItems.length > 0 &&
      entry.episodeItems.every((i) => i.status === 'done' || i.status === 'skipped');
    if (entry.episodeItems.length === 0 || allFinished) {
      this.state.queue = this.state.queue.filter((e) => e.id !== queueId);
      if (this.state.running && this.state.anime.slug === entry.slug) {
        this.pausedGroupSlug = entry.slug;
      }
    } else {
      if (entry.episodes !== '*') {
        entry.episodes = entry.episodeItems.map((i) => i.epId).join(',');
      }
      const hasRunnable = entry.episodeItems.some(
        (i) => i.status === 'queued' || i.status === 'downloading',
      );
      if (!hasRunnable && entry.episodeItems.some((i) => i.status === 'paused')) {
        entry.status = 'paused';
      }
    }
    this.saveQueue();
    this.emitState();
  }

  queueEpMoveUp(queueId: number, epId: string): void {
    const entry = this.state.queue.find((e) => e.id === queueId);
    if (!entry) throw new Error('Queue entry not found.');
    const idx = entry.episodeItems.findIndex((i) => i.epId === epId);
    if (idx === -1) throw new Error('Episode not found in queue entry.');
    if (idx <= 0) throw new Error('Episode is already at the top.');
    let targetIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
      const st = entry.episodeItems[i].status;
      if (st === 'queued' || st === 'paused') {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx === -1) {
      throw new Error('Episode is already at the highest active priority.');
    }
    const tmp = entry.episodeItems[targetIdx];
    entry.episodeItems[targetIdx] = entry.episodeItems[idx];
    entry.episodeItems[idx] = tmp;
    if (entry.episodes !== '*') {
      entry.episodes = entry.episodeItems.map((i) => i.epId).join(',');
    }
    this.saveQueue();
    this.emitState();
  }

  queueGroupSetStatus(queueId: number, status: string): void {
    const entry = this.state.queue.find((e) => e.id === queueId);
    if (!entry) throw new Error('Queue entry not found.');
    const wasDownloading = entry.status === 'downloading';
    for (const item of entry.episodeItems) {
      if (status === 'paused' && (item.status === 'queued' || item.status === 'downloading')) {
        item.status = 'paused';
        item.speed = '';
        item.eta = '';
      } else if (status === 'queued' && (item.status === 'paused' || item.status === 'failed')) {
        item.status = 'queued';
        item.error = '';
      }
    }
    if (status === 'paused') {
      entry.status = 'paused';
      if (wasDownloading) {
        this.pausedGroupSlug = entry.slug;
      }
    } else if (status === 'queued') {
      if (!wasDownloading) {
        entry.status = 'queued';
      }
      entry.error = '';
      if (this.pausedGroupSlug === entry.slug) {
        this.pausedGroupSlug = null;
      }
      if (this.cancelledEpKey?.startsWith(`${entry.slug}::`)) {
        this.cancelledEpKey = null;
      }
      this.state.queueHold = false;
      this.pauseRequested = false;
      this.stopRequested = false;
      this.state.stopped = false;
      this.state.paused = false;
    }
    this.saveQueue();
    this.emitState();
    if (status === 'queued') this.kickPump();
  }

  start(spec: Record<string, unknown>): { queued: boolean; message: string; job: JobState } {
    const res = this.queueAdd(spec);
    this.state.queueHold = false;
    this.pauseRequested = false;
    this.stopRequested = false;
    this.state.stopped = false;
    this.state.paused = false;
    this.saveQueue();
    this.kickPump();
    return {
      queued: this.state.running,
      message: res.message,
      job: this.snapshot(false),
    };
  }

  pause(): boolean {
    this.queueSetHold(true);
    return true;
  }

  resume(): boolean {
    this.queueSetHold(false);
    return true;
  }

  stop(): boolean {
    const wasRunning = this.state.running;
    this.stopRequested = true;
    this.state.stopped = true;
    this.state.queueHold = true;
    for (const entry of this.state.queue) {
      if (entry.status === 'downloading') {
        entry.status = 'queued';
        entry.error = '';
        for (const item of entry.episodeItems) {
          if (item.status === 'downloading') {
            item.status = 'queued';
            item.speed = '';
            item.eta = '';
          }
        }
      }
    }
    this.saveQueue();
    this.emitState();
    return wasRunning;
  }

  private kickPump(): void {
    if (this.state.queueHold) return;
    if (this.pumpActive) {
      this.pumpPending = true;
      return;
    }
    this.pumpActive = true;
    this.pumpPending = false;
    void this.runPump().finally(() => {
      this.pumpActive = false;
      if (this.pumpPending && !this.state.queueHold) {
        this.pumpPending = false;
        this.kickPump();
      }
    });
  }

  private async runPump(): Promise<void> {
    while (!this.state.queueHold) {
      const nextEntry = this.state.queue.find(
        (e) =>
          e.status === 'queued' ||
          (e.status !== 'paused' && e.episodeItems.some((i) => i.status === 'queued')),
      );
      if (!nextEntry) break;
      await this.executeEntry(nextEntry);
      if (this.state.queueHold) break;
    }
  }

  private async executeEntry(entry: QueueEntry): Promise<void> {
    this.stopRequested = false;
    const cfg = readConfig();

    entry.status = 'downloading';
    this.state.running = true;
    this.state.stopped = false;
    this.state.paused = false;
    this.state.exitCode = null;
    this.state.startedAt = Date.now() / 1000;
    this.state.finishedAt = null;
    this.state.listOnly = entry.listOnly;
    this.state.playlists = [];
    this.state.anime = { slug: entry.slug, title: entry.title, name: entry.title };
    this.state.command = `paheflow --slug ${entry.slug}${entry.episodes ? ` --episodes ${entry.episodes}` : ''}`;
    this.state.episodes = {
      requested: entry.episodeItems.map((i) => i.epId),
      current: null,
      completed: [],
      failed: [],
    };
    this.state.progress = { percent: 0, size: null, speed: null, eta: null, file: null };
    this.saveQueue();
    this.emitState();

    this.log('info', `Starting ${entry.listOnly ? 'playlist lookup' : 'download'} for ${entry.title}`);

    try {
      let { items: releases } = loadReleaseCache(entry.slug);
      if (!releases.length) {
        this.log('info', `Fetching episode list for ${entry.title}…`);
        releases = await fetchAllReleases(entry.slug, cfg);
      }

      if (entry.episodeItems.length === 0 && releases.length > 0) {
        entry.episodeItems = releases.map((r) => {
          const epId = episodeValueStr(r.episode);
          return {
            epId,
            label: formatEpLabel(epId),
            status: 'queued',
            percent: 0,
            speed: '',
            eta: '',
            size: '',
            error: '',
          };
        });
        entry.expandedFromReleases = true;
        this.state.episodes.requested = entry.episodeItems.map((i) => i.epId);
        this.saveQueue();
        this.emitState();
      }

      const downloadRoot = resolveDownloadDir(cfg);
      const animeDir = path.join(downloadRoot, sanitizeFilename(entry.title));
      if (!entry.listOnly) {
        fs.mkdirSync(animeDir, { recursive: true });
      }

      const concurrency = clampFragments(cfg.concurrent_fragments);
      const epConcurrency = entry.listOnly ? 1 : clampConcurrentEpisodes(cfg.concurrent_episodes);

      const episodeWorker = async (): Promise<void> => {
        while (!this.stopRequested && !this.pauseRequested && this.pausedGroupSlug !== entry.slug) {
          const epItem = entry.episodeItems.find((i) => i.status === 'queued');
          if (!epItem) break;
        const epKey = `${entry.slug}::${epItem.epId}`;
        if (this.cancelledEpKey === epKey) {
          this.cancelledEpKey = null;
        }

        epItem.status = 'downloading';
        epItem.percent = 0;
        epItem.error = '';
        this.state.episodes.current = epItem.epId;
        this.state.progress = { percent: 0, size: null, speed: null, eta: null, file: null };
        this.saveQueue();
        this.emitState();

        try {
          const rel = releases.find((r) => epMatches(episodeValueStr(r.episode), epItem.epId));
          if (!rel) throw new Error(`Episode ${epItem.epId} not found in release list.`);

          this.log('info', `[EP ${epItem.epId}] Resolving stream sources…`);
          const sources = await fetchPlaySources(entry.slug, rel.session, cfg);
          const titleLower = entry.title.toLowerCase();
          const isDubTitle =
            titleLower.includes('(dub)') ||
            titleLower.includes('[dub]') ||
            titleLower.endsWith(' dub') ||
            titleLower.includes(' dub ');
          const reqAudio = entry.audio.trim().toLowerCase();
          const normAudio =
            reqAudio === 'dub' || reqAudio === 'english'
              ? 'eng'
              : reqAudio === 'sub' || reqAudio === 'japanese'
                ? 'jpn'
                : reqAudio && reqAudio !== 'all' && reqAudio !== 'default'
                  ? reqAudio
                  : isDubTitle
                    ? 'eng'
                    : 'jpn';
          const sorted = [...sources].sort((a, b) => {
            const av = (a.av1 === '1' ? 1 : 0) - (b.av1 === '1' ? 1 : 0);
            if (av !== 0) return av;
            return Number(b.resolution || 0) - Number(a.resolution || 0);
          });
          const chosen =
            (normAudio && entry.resolution
              ? sorted.find((s) => s.audio.toLowerCase() === normAudio && s.resolution === entry.resolution)
              : null) ||
            (normAudio ? sorted.find((s) => s.audio.toLowerCase() === normAudio) : null) ||
            (entry.resolution ? sorted.find((s) => s.resolution === entry.resolution) : null) ||
            sorted[0];

          if (!chosen) throw new Error('No stream sources available.');

          const kwikHtml = await fetchText(chosen.url, cfg, 'https://animepahe.pw/');
          const m3u8Url = extractM3u8FromKwik(kwikHtml);
          if (!m3u8Url) throw new Error('Could not extract HLS playlist URL.');

          this.state.playlists.push(m3u8Url);
          this.log('info', `[EP ${epItem.epId}] Playlist: ${m3u8Url}`);

          if (entry.listOnly) {
            epItem.status = 'done';
            epItem.percent = 100;
            this.state.episodes.completed.push(epItem.epId);
            this.saveQueue();
            this.emitState();
            continue;
          }

          // Download HLS segments into a .ts file
          let playlistBody = await fetchText(m3u8Url, cfg, 'https://kwik.cx/');
          let baseUrl = m3u8Url;
          if (playlistBody.includes('#EXT-X-STREAM-INF')) {
            const variant = playlistBody
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l && !l.startsWith('#'));
            if (variant) {
              baseUrl = new URL(variant, m3u8Url).toString();
              playlistBody = await fetchText(baseUrl, cfg, 'https://kwik.cx/');
            }
          }

          let keyBuf: Buffer | null = null;
          const keyMatch = /#EXT-X-KEY:[^\n]*METHOD=AES-128[^\n]*URI="([^"]+)"/.exec(playlistBody);
          if (keyMatch) {
            const keyUrl = new URL(keyMatch[1], baseUrl).toString();
            const res = await fetchBytes(keyUrl, cfg, 'https://kwik.cx/');
            keyBuf = res.bytes;
          }

          const segUrls = playlistBody
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('#'))
            .map((l) => new URL(l, baseUrl).toString());

          if (!segUrls.length) throw new Error('Empty HLS playlist.');

          const suffix = chosen.audio === 'eng' ? ' (Dub)' : '';
          const outFile = path.join(animeDir, `${epItem.epId}${suffix}.ts`);
          if (!entry.replace && fs.existsSync(outFile)) {
            epItem.status = 'skipped';
            epItem.percent = 100;
            this.state.episodes.completed.push(epItem.epId);
            this.log('info', `[EP ${epItem.epId}] Already exists, skipping.`);
            this.saveQueue();
            this.emitState();
            continue;
          }

          this.state.progress.file = path.basename(outFile);
          const segTmpDir = path.join(
            animeDir,
            `.paheflow_segs_${epItem.epId.replace(/[^a-zA-Z0-9._-]/g, '_')}_${Date.now()}`,
          );
          fs.mkdirSync(segTmpDir, { recursive: true });
          let completedSegs = 0;
          let totalBytes = 0;
          const startedMs = Date.now();
          let firstTransferAt = 0;
          let lastTransferAt = 0;
          let peakBps = 0;
          let lowBps = 0;
          const speedWindow: Array<{ at: number; bytes: number }> = [{ at: startedMs, bytes: 0 }];
          let rateLimitUntilMs = 0;
          let cursor = 0;

          const sleepCancellable = async (ms: number): Promise<void> => {
            const end = Date.now() + ms;
            while (
              Date.now() < end &&
              !this.stopRequested &&
              !this.pauseRequested &&
              this.cancelledEpKey !== epKey &&
              this.pausedGroupSlug !== entry.slug
            ) {
              await new Promise((r) => setTimeout(r, Math.min(200, Math.max(10, end - Date.now()))));
            }
          };

          const worker = async (): Promise<void> => {
            while (
              cursor < segUrls.length &&
              !this.stopRequested &&
              !this.pauseRequested &&
              this.cancelledEpKey !== epKey &&
              this.pausedGroupSlug !== entry.slug
            ) {
              const i = cursor++;
              let bytes: Buffer | null = null;
              let lastErr: unknown = null;
              for (let attempt = 1; attempt <= 4; attempt++) {
                const nowMs = Date.now();
                if (rateLimitUntilMs > nowMs) {
                  await sleepCancellable(Math.min(10000, rateLimitUntilMs - nowMs));
                }
                if (
                  this.stopRequested ||
                  this.pauseRequested ||
                  this.cancelledEpKey === epKey ||
                  this.pausedGroupSlug === entry.slug
                ) {
                  return;
                }
                try {
                  const res = await fetchBytes(segUrls[i], cfg, 'https://kwik.cx/', 25000);
                  if (res.bytes.length > 0) {
                    bytes = res.bytes;
                    break;
                  }
                  lastErr = new Error('Empty fragment response');
                } catch (err) {
                  lastErr = err;
                  const msg = String(err);
                  const isRateLimit = msg.includes('429') || msg.includes('503');
                  const backoffMs = isRateLimit
                    ? Math.min(10000, 1500 * attempt)
                    : Math.min(6000, 400 * Math.pow(2, attempt - 1));
                  if (isRateLimit) {
                    rateLimitUntilMs = Math.max(rateLimitUntilMs, Date.now() + backoffMs);
                  }
                  if (attempt < 4) {
                    await sleepCancellable(backoffMs);
                  }
                }
              }
              if (!bytes) {
                throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'Segment download failed'));
              }
              let data = bytes;
              if (keyBuf && keyBuf.length === 16) {
                const iv = Buffer.alloc(16, 0);
                iv.writeUInt32BE(i, 12);
                const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv);
                data = Buffer.concat([decipher.update(bytes), decipher.final()]);
              }
              const segPath = path.join(segTmpDir, `${String(i).padStart(6, '0')}.ts`);
              await fs.promises.writeFile(segPath, data);
              completedSegs++;
              totalBytes += data.length;
              const now = Date.now();
              if (firstTransferAt === 0) firstTransferAt = startedMs;
              lastTransferAt = now;
              speedWindow.push({ at: now, bytes: totalBytes });
              while (speedWindow.length > 2 && now - speedWindow[1].at >= 4000) {
                speedWindow.shift();
              }
              const anchor = speedWindow[0];
              const elapsedSec = Math.max(0.1, (now - anchor.at) / 1000);
              const bps = Math.max(0, totalBytes - anchor.bytes) / elapsedSec;
              if (bps > 0) {
                if (bps > peakBps) peakBps = bps;
                if ((now - anchor.at >= 250 || completedSegs >= 2) && (lowBps === 0 || bps < lowBps)) {
                  lowBps = bps;
                }
              }
              const pct = Math.round((completedSegs / segUrls.length) * 1000) / 10;
              const speedText = `${humanSize(bps)}/s`;
              const sizeText = humanSize(totalBytes);
              epItem.percent = pct;
              epItem.speed = speedText;
              epItem.size = sizeText;
              this.state.progress = {
                percent: pct,
                size: sizeText,
                speed: speedText,
                eta: null,
                file: path.basename(outFile),
              };
              if (completedSegs % 5 === 0 || completedSegs === segUrls.length) {
                this.emitState();
              }
            }
          };

          const tmpFile = `${outFile}.part`;
          try {
            const workers = Array.from({ length: Math.min(concurrency, segUrls.length) }, () => worker());
            await Promise.all(workers);

            if (this.cancelledEpKey === epKey) {
              this.cancelledEpKey = null;
              epItem.speed = '';
              epItem.eta = '';
              this.saveQueue();
              this.emitState();
              continue;
            }

            if (this.stopRequested || this.pauseRequested || this.pausedGroupSlug === entry.slug) {
              epItem.speed = '';
              epItem.eta = '';
              if (epItem.status === 'downloading') {
                epItem.status = this.pausedGroupSlug === entry.slug ? 'paused' : 'queued';
              }
              break;
            }

            // Stream-merge segment files directly from disk with a fixed 1 MiB buffer
            // so peak RAM stays O(1) instead of holding the entire episode in memory.
            const outHandle = await fs.promises.open(tmpFile, 'w');
            const copyBuf = Buffer.allocUnsafe(1024 * 1024);
            try {
              for (let idx = 0; idx < segUrls.length; idx++) {
                const segPath = path.join(segTmpDir, `${String(idx).padStart(6, '0')}.ts`);
                let segHandle: fs.promises.FileHandle;
                try {
                  segHandle = await fs.promises.open(segPath, 'r');
                } catch {
                  continue;
                }
                try {
                  while (true) {
                    const { bytesRead } = await segHandle.read(copyBuf, 0, copyBuf.length, null);
                    if (bytesRead <= 0) break;
                    let offset = 0;
                    while (offset < bytesRead) {
                      const { bytesWritten } = await outHandle.write(copyBuf, offset, bytesRead - offset);
                      offset += bytesWritten;
                    }
                  }
                } finally {
                  await segHandle.close();
                }
              }
            } finally {
              await outHandle.close();
            }
            fs.renameSync(tmpFile, outFile);
          } finally {
            try {
              fs.rmSync(segTmpDir, { recursive: true, force: true });
            } catch {
              // ignore cleanup errors
            }
            if (fs.existsSync(tmpFile) && !fs.existsSync(outFile)) {
              try {
                fs.unlinkSync(tmpFile);
              } catch {
                // ignore cleanup errors
              }
            }
          }

          const finalBytes = (() => {
            try {
              const st = fs.statSync(outFile);
              return st.size > 0 ? st.size : totalBytes;
            } catch {
              return totalBytes;
            }
          })();
          const transferMs = Math.max(
            100,
            lastTransferAt > firstTransferAt && firstTransferAt > 0
              ? lastTransferAt - firstTransferAt
              : Date.now() - startedMs,
          );
          try {
            recordDownloadStat(
              entry.title,
              epItem.epId,
              finalBytes,
              transferMs,
              peakBps,
              lowBps > 0 ? lowBps : null,
            );
          } catch {
            // Never fail a completed download if stats persistence fails
          }

          epItem.status = 'done';
          epItem.percent = 100;
          epItem.speed = '';
          this.state.episodes.completed.push(epItem.epId);
          this.log('info', `[EP ${epItem.epId}] Saved to ${outFile}`);
          this.saveQueue();
          this.emitState();
        } catch (err) {
          if (this.cancelledEpKey === epKey) {
            this.cancelledEpKey = null;
            epItem.speed = '';
            epItem.eta = '';
            this.saveQueue();
            this.emitState();
            continue;
          }
          if (this.stopRequested || this.pauseRequested || this.pausedGroupSlug === entry.slug) {
            epItem.speed = '';
            epItem.eta = '';
            if (epItem.status === 'downloading') {
              epItem.status = this.pausedGroupSlug === entry.slug ? 'paused' : 'queued';
            }
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          epItem.status = 'failed';
          epItem.error = msg;
          epItem.speed = '';
          epItem.eta = '';
          this.state.episodes.failed.push(epItem.epId);
          this.log('error', `[EP ${epItem.epId}] ${msg}`);
          this.saveQueue();
          this.emitState();
        }
      }
      };

      const epWorkers = Array.from({ length: epConcurrency }, () => episodeWorker());
      await Promise.all(epWorkers);

      const wasGroupPaused = this.pausedGroupSlug === entry.slug;
      if (wasGroupPaused) this.pausedGroupSlug = null;

      for (const item of entry.episodeItems) {
        if (item.status === 'downloading') {
          item.status = wasGroupPaused ? 'paused' : 'queued';
          item.speed = '';
          item.eta = '';
        }
      }

      const stillInQueue = this.state.queue.some((e) => e.id === entry.id);
      const anyFailed = entry.episodeItems.some((i) => i.status === 'failed');
      const anyQueued = entry.episodeItems.some((i) => i.status === 'queued');
      const anyPaused = entry.episodeItems.some((i) => i.status === 'paused');
      const allDone =
        entry.episodeItems.length > 0 &&
        entry.episodeItems.every((i) => i.status === 'done' || i.status === 'skipped');

      if (stillInQueue) {
        if (allDone) {
          this.state.queue = this.state.queue.filter((e) => e.id !== entry.id);
        } else if (this.stopRequested) {
          entry.status = 'queued';
          entry.error = '';
        } else if (wasGroupPaused) {
          entry.status = anyQueued ? 'queued' : 'paused';
        } else if (this.pauseRequested) {
          entry.status = anyQueued ? 'queued' : 'paused';
        } else if (anyPaused) {
          entry.status = 'paused';
        } else if (anyFailed) {
          entry.status = 'failed';
          entry.error = entry.episodeItems.find((i) => i.error)?.error || 'Some episodes failed.';
        } else {
          entry.status = 'done';
        }
      }

      this.state.exitCode = anyFailed ? 1 : 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entry.status = 'failed';
      entry.error = msg;
      this.state.exitCode = 1;
      this.log('error', msg);
    } finally {
      this.state.running = false;
      this.state.finishedAt = Date.now() / 1000;
      this.state.episodes.current = null;
      this.saveQueue();
      const snap = this.snapshot(false);
      this.emit('state', snap);
      this.emit('done', snap);
    }
  }
}
