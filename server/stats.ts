import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './config.ts';

const MAX_STORED_RECORDS = 20000;
const RECENT_LIMIT = 50;

export interface DownloadStatRecord {
  timestamp: number;
  day: string;
  month: string;
  year: string;
  animeTitle: string;
  episode: string;
  bytes: number;
  durationMs: number;
  avgSpeedBps: number;
  peakSpeedBps: number;
  lowSpeedBps: number;
}

export interface PeriodStats {
  period: string;
  label: string;
  downloads: number;
  totalBytes: number;
  highestSpeedBps: number;
  averageSpeedBps: number;
  lowestSpeedBps: number;
}

export interface StatsResponse {
  overall: PeriodStats;
  daily: PeriodStats[];
  monthly: PeriodStats[];
  yearly: PeriodStats[];
  recent: DownloadStatRecord[];
}

interface StatsStore {
  version: number;
  records: DownloadStatRecord[];
}

function statsPath(): string {
  return path.join(dataDir(), 'stats.json');
}

function loadStore(): StatsStore {
  const p = statsPath();
  if (!fs.existsSync(p)) {
    return { version: 1, records: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<StatsStore>;
    return {
      version: 1,
      records: Array.isArray(raw.records) ? raw.records : [],
    };
  } catch {
    return { version: 1, records: [] };
  }
}

function saveStore(store: StatsStore): void {
  const p = statsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
  try {
    fs.renameSync(tmp, p);
  } catch {
    fs.copyFileSync(tmp, p);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup errors
    }
  }
}

function formatLocalDateParts(d: Date): { day: string; month: string; year: string } {
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return {
    day: `${yyyy}-${mm}-${dd}`,
    month: `${yyyy}-${mm}`,
    year: yyyy,
  };
}

export function recordDownloadStat(
  animeTitle: string,
  episode: string,
  bytes: number,
  durationMs: number,
  peakSpeedBps: number,
  lowSpeedBps?: number | null,
): void {
  const safeBytes = Math.max(0, Math.round(bytes));
  if (safeBytes <= 0) return;

  const now = new Date();
  const { day, month, year } = formatLocalDateParts(now);
  const safeDuration = Math.max(100, Math.round(durationMs));
  const avgSpeedBps = Math.round((safeBytes * 1000) / safeDuration);
  const peak = Math.max(Math.round(peakSpeedBps || 0), avgSpeedBps);
  const low =
    typeof lowSpeedBps === 'number' && Number.isFinite(lowSpeedBps) && lowSpeedBps > 0
      ? Math.min(Math.round(lowSpeedBps), Math.max(1, avgSpeedBps))
      : avgSpeedBps;

  const rec: DownloadStatRecord = {
    timestamp: Math.floor(now.getTime() / 1000),
    day,
    month,
    year,
    animeTitle,
    episode,
    bytes: safeBytes,
    durationMs: safeDuration,
    avgSpeedBps,
    peakSpeedBps: peak,
    lowSpeedBps: low,
  };

  const store = loadStore();
  store.records.push(rec);
  if (store.records.length > MAX_STORED_RECORDS) {
    store.records.splice(0, store.records.length - MAX_STORED_RECORDS);
  }
  saveStore(store);
}

function aggregateBucket(period: string, label: string, records: DownloadStatRecord[]): PeriodStats {
  if (!records.length) {
    return {
      period,
      label,
      downloads: 0,
      totalBytes: 0,
      highestSpeedBps: 0,
      averageSpeedBps: 0,
      lowestSpeedBps: 0,
    };
  }

  let totalBytes = 0;
  let totalDurationMs = 0;
  let highest = 0;
  let lowest = Number.POSITIVE_INFINITY;

  for (const r of records) {
    totalBytes += Math.max(0, r.bytes || 0);
    totalDurationMs += Math.max(1, r.durationMs || 1);
    const recPeak = Math.max(r.peakSpeedBps || 0, r.avgSpeedBps || 0);
    if (recPeak > highest) highest = recPeak;
    const recLow = r.lowSpeedBps > 0 ? r.lowSpeedBps : r.avgSpeedBps || 0;
    if (recLow > 0 && recLow < lowest) lowest = recLow;
  }

  const weightedAvg =
    totalBytes > 0 && totalDurationMs > 0 ? Math.round((totalBytes * 1000) / totalDurationMs) : 0;
  const highestSpeedBps = Math.max(highest, weightedAvg);
  const lowestSpeedBps =
    lowest === Number.POSITIVE_INFINITY ? weightedAvg : Math.min(lowest, Math.max(1, weightedAvg));

  return {
    period,
    label,
    downloads: records.length,
    totalBytes,
    highestSpeedBps,
    averageSpeedBps: weightedAvg,
    lowestSpeedBps,
  };
}

export function getStats(): StatsResponse {
  const store = loadStore();
  const records = store.records;

  const overall = aggregateBucket('all', 'All Time', records);
  const byDay = new Map<string, DownloadStatRecord[]>();
  const byMonth = new Map<string, DownloadStatRecord[]>();
  const byYear = new Map<string, DownloadStatRecord[]>();

  for (const rec of records) {
    if (rec.day) {
      const list = byDay.get(rec.day) || [];
      list.push(rec);
      byDay.set(rec.day, list);
    }
    if (rec.month) {
      const list = byMonth.get(rec.month) || [];
      list.push(rec);
      byMonth.set(rec.month, list);
    }
    if (rec.year) {
      const list = byYear.get(rec.year) || [];
      list.push(rec);
      byYear.set(rec.year, list);
    }
  }

  const daily = Array.from(byDay.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([k, list]) => aggregateBucket(k, k, list));
  const monthly = Array.from(byMonth.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([k, list]) => aggregateBucket(k, k, list));
  const yearly = Array.from(byYear.entries())
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([k, list]) => aggregateBucket(k, k, list));

  const recent = [...records]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, RECENT_LIMIT);

  return {
    overall,
    daily,
    monthly,
    yearly,
    recent,
  };
}

export function clearStats(): StatsResponse {
  saveStore({ version: 1, records: [] });
  return getStats();
}
