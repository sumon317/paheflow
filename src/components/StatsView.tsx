import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Calendar,
  Compass,
  Download,
  HardDrive,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { apiGet, apiPost } from '../lib/api.ts';
import type { DownloadStatRecord, PeriodStats, StatsResponse } from '../types.ts';

type Granularity = 'all' | 'daily' | 'monthly' | 'yearly';
type ChartMetric = 'bytes' | 'avgSpeed' | 'downloads';

interface StatsViewProps {
  refreshKey: number;
  onBrowse: () => void;
}

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;

function formatVolumePrimary(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.00 MB';
  if (bytes >= BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }
  return `${(bytes / BYTES_PER_MB).toFixed(2)} MB`;
}

function formatVolumeSecondary(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.00 GB';
  if (bytes >= BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_MB).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB`;
  }
  return `${(bytes / BYTES_PER_GB).toFixed(3)} GB`;
}

function formatVolumeCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / BYTES_PER_MB;
  const gb = bytes / BYTES_PER_GB;
  if (gb >= 1) {
    return `${gb.toFixed(2)} GB`;
  }
  return `${mb.toFixed(1)} MB`;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  if (bps >= BYTES_PER_GB) {
    return `${(bps / BYTES_PER_GB).toFixed(2)} GB/s`;
  }
  if (bps >= BYTES_PER_MB) {
    return `${(bps / BYTES_PER_MB).toFixed(2)} MB/s`;
  }
  if (bps >= 1024) {
    return `${(bps / 1024).toFixed(1)} KB/s`;
  }
  return `${Math.round(bps)} B/s`;
}

function formatMbps(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 Mbps';
  const mbps = (bps * 8) / 1_000_000;
  if (mbps >= 100) return `${mbps.toFixed(0)} Mbps`;
  if (mbps >= 10) return `${mbps.toFixed(1)} Mbps`;
  return `${mbps.toFixed(2)} Mbps`;
}

function formatPeriodLabel(period: string, mode: 'daily' | 'monthly' | 'yearly'): string {
  if (mode === 'yearly') return period;
  if (mode === 'monthly') {
    const [y, m] = period.split('-').map(Number);
    if (y && m) {
      return new Date(y, m - 1, 1).toLocaleDateString(undefined, {
        month: 'short',
        year: 'numeric',
      });
    }
    return period;
  }
  const [y, m, d] = period.split('-').map(Number);
  if (y && m && d) {
    return new Date(y, m - 1, d).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }
  return period;
}

function formatAxisTick(period: string, mode: 'daily' | 'monthly' | 'yearly'): string {
  if (mode === 'yearly') return period;
  if (mode === 'monthly') {
    const [y, m] = period.split('-').map(Number);
    if (y && m) {
      return new Date(y, m - 1, 1).toLocaleDateString(undefined, {
        month: 'short',
        year: '2-digit',
      });
    }
    return period;
  }
  const [y, m, d] = period.split('-').map(Number);
  if (y && m && d) {
    return new Date(y, m - 1, d).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    });
  }
  return period;
}

function formatTimestamp(tsSec: number): string {
  if (!Number.isFinite(tsSec) || tsSec <= 0) return '—';
  return new Date(tsSec * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

export function StatsView({ refreshKey, onBrowse }: StatsViewProps) {
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const [granularity, setGranularity] = useState<Granularity>('all');
  const [chartMetric, setChartMetric] = useState<ChartMetric>('bytes');
  const [selectedPeriod, setSelectedPeriod] = useState<string | null>(null);
  const [periodSearch, setPeriodSearch] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [hoveredBar, setHoveredBar] = useState<string | null>(null);

  const loadStats = useCallback(async (silent = false) => {
    if (silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError('');
    try {
      const data = await apiGet<StatsResponse>('/api/stats');
      setStats(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load download statistics');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStats(false);
  }, [loadStats]);

  useEffect(() => {
    if (refreshKey > 0) {
      void loadStats(true);
    }
  }, [refreshKey, loadStats]);

  const handleGranularityChange = (next: Granularity) => {
    setGranularity(next);
    setSelectedPeriod(null);
    setPeriodSearch('');
    setHoveredBar(null);
  };

  const handleClearStats = async () => {
    setClearing(true);
    try {
      const res = await apiPost<{ ok: boolean; stats: StatsResponse }>('/api/stats/clear', {});
      setStats(res.stats);
      setSelectedPeriod(null);
      setConfirmClear(false);
      toast.success('Download statistics cleared');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to clear statistics');
    } finally {
      setClearing(false);
    }
  };

  const breakdownMode: 'daily' | 'monthly' | 'yearly' =
    granularity === 'all' ? 'daily' : granularity;

  const activeBuckets: PeriodStats[] = useMemo(() => {
    if (!stats) return [];
    if (breakdownMode === 'daily') return stats.daily;
    if (breakdownMode === 'monthly') return stats.monthly;
    return stats.yearly;
  }, [stats, breakdownMode]);

  const filteredBuckets = useMemo(() => {
    const q = periodSearch.trim().toLowerCase();
    if (!q) return activeBuckets;
    return activeBuckets.filter((b) => {
      const friendly = formatPeriodLabel(b.period, breakdownMode).toLowerCase();
      return b.period.toLowerCase().includes(q) || friendly.includes(q);
    });
  }, [activeBuckets, periodSearch, breakdownMode]);

  const inspectedSummary: PeriodStats | null = useMemo(() => {
    if (!stats) return null;
    if (selectedPeriod) {
      const found = activeBuckets.find((b) => b.period === selectedPeriod);
      if (found) return found;
    }
    return stats.overall;
  }, [stats, selectedPeriod, activeBuckets]);

  const chartBuckets = useMemo(() => {
    const limit = breakdownMode === 'daily' ? 14 : breakdownMode === 'monthly' ? 12 : 10;
    return activeBuckets.slice(0, limit).reverse();
  }, [activeBuckets, breakdownMode]);

  const chartMax = useMemo(() => {
    if (!chartBuckets.length) return 1;
    let maxVal = 0;
    for (const b of chartBuckets) {
      const val =
        chartMetric === 'bytes'
          ? b.totalBytes
          : chartMetric === 'avgSpeed'
            ? b.averageSpeedBps
            : b.downloads;
      if (val > maxVal) maxVal = val;
    }
    return Math.max(1, maxVal);
  }, [chartBuckets, chartMetric]);

  const filteredRecent: DownloadStatRecord[] = useMemo(() => {
    if (!stats) return [];
    if (!selectedPeriod) return stats.recent;
    return stats.recent.filter((r) => {
      if (breakdownMode === 'daily') return r.day === selectedPeriod;
      if (breakdownMode === 'monthly') return r.month === selectedPeriod;
      return r.year === selectedPeriod;
    });
  }, [stats, selectedPeriod, breakdownMode]);

  const hoveredBucket = useMemo(() => {
    if (!hoveredBar) return null;
    return chartBuckets.find((b) => b.period === hoveredBar) || null;
  }, [hoveredBar, chartBuckets]);

  if (loading && !stats) {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="h-6 w-48 animate-pulse rounded-md bg-surface-elevated" />
            <div className="h-4 w-72 animate-pulse rounded-md bg-surface-elevated" />
          </div>
          <div className="h-9 w-80 animate-pulse rounded-lg bg-surface-elevated" />
        </div>
        <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 xl:grid-cols-5">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div
              key={idx}
              className="h-28 animate-pulse rounded-xl border border-border-subtle bg-surface"
            />
          ))}
        </div>
        <div className="h-64 animate-pulse rounded-xl border border-border-subtle bg-surface" />
      </div>
    );
  }

  if (error && !stats) {
    return (
      <div className="rounded-xl border border-err/30 bg-surface p-8 text-center">
        <p className="font-display text-base font-semibold text-ink">Unable to load statistics</p>
        <p className="mt-1 text-sm text-ink-muted">{error}</p>
        <button
          type="button"
          onClick={() => void loadStats(false)}
          className="mt-4 inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-xs font-medium text-on-accent hover:bg-accent-hover"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Retry
        </button>
      </div>
    );
  }

  const overall = stats?.overall;
  const hasData = Boolean(overall && overall.downloads > 0);
  const summary = inspectedSummary || overall;

  const granularityTabs: Array<{ id: Granularity; label: string }> = [
    { id: 'all', label: 'All Time' },
    { id: 'daily', label: 'Day-wise' },
    { id: 'monthly', label: 'Month-wise' },
    { id: 'yearly', label: 'Year-wise' },
  ];

  const breakdownHeading =
    breakdownMode === 'daily'
      ? 'Day-wise Breakdown'
      : breakdownMode === 'monthly'
        ? 'Month-wise Breakdown'
        : 'Year-wise Breakdown';

  const latestDay = stats?.daily[0] || null;
  const latestMonth = stats?.monthly[0] || null;
  const latestYear = stats?.yearly[0] || null;

  return (
    <div className="space-y-6">
      {/* Header & Granularity Switcher */}
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0">
          <h2 className="font-display text-xl font-bold tracking-tight text-ink">
            Download Statistics
          </h2>
          <p className="mt-1 text-xs text-ink-muted">
            {hasData && overall
              ? `${overall.downloads.toLocaleString()} completed ${
                  overall.downloads === 1 ? 'download' : 'downloads'
                } · ${formatVolumePrimary(overall.totalBytes)} (${formatVolumeSecondary(
                  overall.totalBytes,
                )}) · Avg ${formatSpeed(overall.averageSpeedBps)}`
              : 'Completed downloads automatically record size, duration, and transfer speeds.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Statistics period granularity"
            className="inline-flex items-center rounded-lg border border-border-subtle bg-surface p-1"
          >
            {granularityTabs.map((tab) => {
              const active = granularity === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => handleGranularityChange(tab.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-accent text-on-accent'
                      : 'text-ink-muted hover:bg-surface-hover hover:text-ink'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => void loadStats(true)}
            disabled={refreshing}
            aria-label="Refresh statistics"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs font-medium text-ink-muted transition-colors hover:border-border-strong hover:text-ink disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>

          {hasData &&
            (confirmClear ? (
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-err/40 bg-err/10 px-2.5 py-1.5">
                <span className="text-xs font-medium text-err whitespace-nowrap">Reset all?</span>
                <button
                  type="button"
                  onClick={() => void handleClearStats()}
                  disabled={clearing}
                  className="rounded bg-err px-2 py-0.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {clearing ? 'Clearing…' : 'Confirm'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  disabled={clearing}
                  className="rounded px-1.5 py-0.5 text-[11px] font-medium text-ink-muted hover:text-ink whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs font-medium text-ink-muted transition-colors hover:border-err/40 hover:text-err whitespace-nowrap shrink-0"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Reset
              </button>
            ))}
        </div>
      </div>

      {/* Empty State */}
      {!stats || !hasData || !summary ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-border-subtle bg-surface px-6 py-16 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-border-subtle bg-surface-elevated text-accent">
            <BarChart3 className="h-5 w-5" />
          </div>
          <h3 className="mt-4 font-display text-base font-semibold text-ink">
            No download statistics yet
          </h3>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-ink-muted">
            Once your first episode finishes downloading, PaheFlow will track your total download
            count, volume in MB and GB, and highest, average, and lowest transfer speeds across
            daily, monthly, and yearly history.
          </p>
          <button
            type="button"
            onClick={onBrowse}
            className="mt-5 inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-xs font-medium text-on-accent transition-colors hover:bg-accent-hover"
          >
            <Compass className="h-3.5 w-3.5" />
            Browse Anime
          </button>
        </div>
      ) : (
        <>
          {/* Selected Period Context Strip */}
          {selectedPeriod && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/35 bg-surface px-4 py-2.5 text-xs">
              <div className="flex items-center gap-2 text-ink">
                <Calendar className="h-3.5 w-3.5 text-accent" />
                <span>
                  Inspecting{' '}
                  <strong className="font-semibold">
                    {formatPeriodLabel(selectedPeriod, breakdownMode)}
                  </strong>
                </span>
                <span className="font-mono text-[11px] text-ink-muted">({selectedPeriod})</span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPeriod(null)}
                className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
              >
                <X className="h-3.5 w-3.5" />
                Show All Time
              </button>
            </div>
          )}

          {/* 5 Primary KPI Cards */}
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 xl:grid-cols-5">
            <div className="rounded-xl border border-border-subtle bg-surface p-4">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-muted">
                <span>Downloads</span>
                <Download className="h-3.5 w-3.5 text-ink-faint" />
              </div>
              <div className="mt-2.5 font-mono text-2xl font-semibold tracking-tight text-ink tabular-nums">
                {summary.downloads.toLocaleString()}
              </div>
              <div className="mt-1 text-[11px] text-ink-faint">
                {selectedPeriod
                  ? formatPeriodLabel(selectedPeriod, breakdownMode)
                  : `${stats.daily.length} active ${stats.daily.length === 1 ? 'day' : 'days'}`}
              </div>
            </div>

            <div className="rounded-xl border border-border-subtle bg-surface p-4">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-muted">
                <span>Total Downloaded</span>
                <HardDrive className="h-3.5 w-3.5 text-ink-faint" />
              </div>
              <div className="mt-2.5 font-mono text-2xl font-semibold tracking-tight text-ink tabular-nums">
                {formatVolumePrimary(summary.totalBytes)}
              </div>
              <div className="mt-1 font-mono text-[11px] text-ink-faint tabular-nums">
                {formatVolumeSecondary(summary.totalBytes)}
              </div>
            </div>

            <div className="rounded-xl border border-border-subtle bg-surface p-4">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-muted">
                <span>Highest Speed</span>
                <ArrowUp className="h-3.5 w-3.5 text-ok" />
              </div>
              <div className="mt-2.5 font-mono text-2xl font-semibold tracking-tight text-ok tabular-nums">
                {formatSpeed(summary.highestSpeedBps)}
              </div>
              <div className="mt-1 font-mono text-[11px] text-ink-faint tabular-nums">
                {formatMbps(summary.highestSpeedBps)} peak
              </div>
            </div>

            <div className="rounded-xl border border-border-subtle bg-surface p-4">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-muted">
                <span>Average Speed</span>
                <Activity className="h-3.5 w-3.5 text-accent" />
              </div>
              <div className="mt-2.5 font-mono text-2xl font-semibold tracking-tight text-ink tabular-nums">
                {formatSpeed(summary.averageSpeedBps)}
              </div>
              <div className="mt-1 font-mono text-[11px] text-ink-faint tabular-nums">
                {formatMbps(summary.averageSpeedBps)} weighted avg
              </div>
            </div>

            <div className="col-span-2 rounded-xl border border-border-subtle bg-surface p-4 sm:col-span-1">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-ink-muted">
                <span>Lowest Speed</span>
                <ArrowDown className="h-3.5 w-3.5 text-warn" />
              </div>
              <div className="mt-2.5 font-mono text-2xl font-semibold tracking-tight text-warn tabular-nums">
                {formatSpeed(summary.lowestSpeedBps)}
              </div>
              <div className="mt-1 font-mono text-[11px] text-ink-faint tabular-nums">
                {formatMbps(summary.lowestSpeedBps)} floor
              </div>
            </div>
          </div>

          {/* All Time Quick Period Comparison (Latest Day / Month / Year) */}
          {granularity === 'all' && (latestDay || latestMonth || latestYear) && (
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
              {[
                {
                  title: 'Latest Day',
                  target: 'daily' as const,
                  bucket: latestDay,
                },
                {
                  title: 'Latest Month',
                  target: 'monthly' as const,
                  bucket: latestMonth,
                },
                {
                  title: 'Latest Year',
                  target: 'yearly' as const,
                  bucket: latestYear,
                },
              ].map(({ title, target, bucket }) => (
                <button
                  key={title}
                  type="button"
                  onClick={() => {
                    setGranularity(target);
                    setSelectedPeriod(bucket ? bucket.period : null);
                  }}
                  className="flex flex-col justify-between rounded-xl border border-border-subtle bg-surface p-4 text-left transition-colors hover:border-border-strong hover:bg-surface-hover"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-ink-muted">{title}</span>
                    <span className="font-mono text-[11px] text-ink-faint">
                      {bucket ? formatPeriodLabel(bucket.period, target) : '—'}
                    </span>
                  </div>
                  {bucket ? (
                    <div className="mt-3 space-y-1.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-mono text-lg font-semibold text-ink tabular-nums">
                          {formatVolumePrimary(bucket.totalBytes)}
                        </span>
                        <span className="font-mono text-xs text-ink-muted tabular-nums">
                          {bucket.downloads} {bucket.downloads === 1 ? 'dl' : 'dls'}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-ink-faint tabular-nums">
                        <span>Avg {formatSpeed(bucket.averageSpeedBps)}</span>
                        <span>
                          {formatSpeed(bucket.highestSpeedBps)} / {formatSpeed(bucket.lowestSpeedBps)}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3 text-xs text-ink-faint">No records</div>
                  )}
                </button>
              ))}
            </div>
          )}

          {/* Interactive Trend Chart */}
          {chartBuckets.length > 0 && (
            <section className="rounded-xl border border-border-subtle bg-surface p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-display text-sm font-semibold text-ink">
                    {breakdownMode === 'daily'
                      ? 'Daily Activity'
                      : breakdownMode === 'monthly'
                        ? 'Monthly Activity'
                        : 'Yearly Activity'}
                  </h3>
                  <p className="mt-0.5 text-xs text-ink-muted">
                    {hoveredBucket
                      ? `${formatPeriodLabel(hoveredBucket.period, breakdownMode)} · ${
                          hoveredBucket.downloads
                        } ${hoveredBucket.downloads === 1 ? 'download' : 'downloads'} · ${formatVolumePrimary(
                          hoveredBucket.totalBytes,
                        )} · Avg ${formatSpeed(hoveredBucket.averageSpeedBps)}`
                      : 'Click any bar to inspect that period in the summary above.'}
                  </p>
                </div>

                <div className="inline-flex items-center rounded-lg border border-border-subtle bg-canvas p-0.5">
                  {(
                    [
                      { id: 'bytes', label: 'Volume' },
                      { id: 'avgSpeed', label: 'Avg Speed' },
                      { id: 'downloads', label: 'Downloads' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setChartMetric(m.id)}
                      className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                        chartMetric === m.id
                          ? 'bg-surface-elevated text-ink'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="mt-5">
                <div className="flex h-44 items-end gap-2 border-b border-border-subtle pb-2">
                  {chartBuckets.map((bucket) => {
                    const value =
                      chartMetric === 'bytes'
                        ? bucket.totalBytes
                        : chartMetric === 'avgSpeed'
                          ? bucket.averageSpeedBps
                          : bucket.downloads;
                    const pct = Math.max(6, Math.round((value / chartMax) * 100));
                    const isSelected = selectedPeriod === bucket.period;
                    const isHovered = hoveredBar === bucket.period;
                    const valueLabel =
                      chartMetric === 'bytes'
                        ? formatVolumeCompact(bucket.totalBytes)
                        : chartMetric === 'avgSpeed'
                          ? formatSpeed(bucket.averageSpeedBps)
                          : String(bucket.downloads);

                    return (
                      <button
                        key={bucket.period}
                        type="button"
                        onClick={() =>
                          setSelectedPeriod((prev) => (prev === bucket.period ? null : bucket.period))
                        }
                        onMouseEnter={() => setHoveredBar(bucket.period)}
                        onMouseLeave={() => setHoveredBar(null)}
                        className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1.5 focus:outline-none"
                        title={`${formatPeriodLabel(bucket.period, breakdownMode)}: ${valueLabel}`}
                      >
                        <span
                          className={`truncate font-mono text-[10px] tabular-nums transition-opacity ${
                            isSelected || isHovered
                              ? 'text-ink opacity-100'
                              : 'text-ink-faint opacity-75 group-hover:opacity-100'
                          }`}
                        >
                          {valueLabel}
                        </span>
                        <div className="flex h-32 w-full items-end justify-center">
                          <div
                            className={`w-full max-w-12 rounded-t-md transition-all ${
                              isSelected
                                ? 'bg-accent'
                                : isHovered
                                  ? 'bg-accent/85'
                                  : 'bg-accent/55 group-hover:bg-accent/80'
                            }`}
                            style={{ height: `${pct}%` }}
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="mt-2 flex items-center gap-2">
                  {chartBuckets.map((bucket) => {
                    const isSelected = selectedPeriod === bucket.period;
                    return (
                      <div
                        key={bucket.period}
                        className={`min-w-0 flex-1 truncate text-center font-mono text-[10px] ${
                          isSelected ? 'font-semibold text-accent' : 'text-ink-faint'
                        }`}
                      >
                        {formatAxisTick(bucket.period, breakdownMode)}
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          )}

          {/* Day-wise / Month-wise / Year-wise Table */}
          <section className="rounded-xl border border-border-subtle bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-5 py-4">
              <div>
                <h3 className="font-display text-sm font-semibold text-ink">{breakdownHeading}</h3>
                <p className="mt-0.5 text-xs text-ink-muted">
                  {filteredBuckets.length}{' '}
                  {breakdownMode === 'daily'
                    ? filteredBuckets.length === 1
                      ? 'day'
                      : 'days'
                    : breakdownMode === 'monthly'
                      ? filteredBuckets.length === 1
                        ? 'month'
                        : 'months'
                      : filteredBuckets.length === 1
                        ? 'year'
                        : 'years'}{' '}
                  recorded · Click a row to inspect
                </p>
              </div>

              <div className="relative w-full sm:w-56">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint" />
                <input
                  type="text"
                  value={periodSearch}
                  onChange={(e) => setPeriodSearch(e.target.value)}
                  placeholder={`Filter ${
                    breakdownMode === 'daily'
                      ? 'day (e.g. 2026-12)'
                      : breakdownMode === 'monthly'
                        ? 'month (e.g. Dec)'
                        : 'year (e.g. 2026)'
                  }...`}
                  className="w-full rounded-lg border border-border-subtle bg-canvas py-1.5 pl-8 pr-3 text-xs text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border-subtle text-[11px] font-medium text-ink-muted">
                    <th className="px-5 py-3">Period</th>
                    <th className="px-4 py-3 text-right">Downloads</th>
                    <th className="px-4 py-3 text-right">Total (MB / GB)</th>
                    <th className="px-4 py-3 text-right">Highest Speed</th>
                    <th className="px-4 py-3 text-right">Average Speed</th>
                    <th className="px-5 py-3 text-right">Lowest Speed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {filteredBuckets.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-5 py-8 text-center text-xs text-ink-muted">
                        No matching periods found for &ldquo;{periodSearch}&rdquo;.
                      </td>
                    </tr>
                  ) : (
                    filteredBuckets.map((row) => {
                      const isSelected = selectedPeriod === row.period;
                      return (
                        <tr
                          key={row.period}
                          onClick={() =>
                            setSelectedPeriod((prev) => (prev === row.period ? null : row.period))
                          }
                          className={`cursor-pointer transition-colors ${
                            isSelected
                              ? 'bg-surface-elevated text-ink'
                              : 'hover:bg-surface-hover/70'
                          }`}
                        >
                          <td className="px-5 py-3">
                            <div className="font-medium text-ink">
                              {formatPeriodLabel(row.period, breakdownMode)}
                            </div>
                            {breakdownMode !== 'yearly' && (
                              <div className="font-mono text-[11px] text-ink-faint">
                                {row.period}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right font-mono font-medium text-ink tabular-nums">
                            {row.downloads.toLocaleString()}
                          </td>
                          <td className="px-4 py-3 text-right font-mono tabular-nums">
                            <div className="font-medium text-ink">
                              {formatVolumePrimary(row.totalBytes)}
                            </div>
                            <div className="text-[11px] text-ink-faint">
                              {formatVolumeSecondary(row.totalBytes)}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-ok tabular-nums">
                            {formatSpeed(row.highestSpeedBps)}
                          </td>
                          <td className="px-4 py-3 text-right font-mono font-medium text-ink tabular-nums">
                            {formatSpeed(row.averageSpeedBps)}
                          </td>
                          <td className="px-5 py-3 text-right font-mono text-warn tabular-nums">
                            {formatSpeed(row.lowestSpeedBps)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Recent Completed Downloads */}
          <section className="rounded-xl border border-border-subtle bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-5 py-4">
              <div>
                <h3 className="font-display text-sm font-semibold text-ink">
                  Recent Completed Downloads
                </h3>
                <p className="mt-0.5 text-xs text-ink-muted">
                  {selectedPeriod
                    ? `Filtered to ${formatPeriodLabel(selectedPeriod, breakdownMode)} (${filteredRecent.length} shown)`
                    : `Latest ${filteredRecent.length} completed episodes`}
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border-subtle text-[11px] font-medium text-ink-muted">
                    <th className="px-5 py-3">Anime &amp; Episode</th>
                    <th className="px-4 py-3">Completed</th>
                    <th className="px-4 py-3 text-right">Size</th>
                    <th className="px-4 py-3 text-right">Duration</th>
                    <th className="px-4 py-3 text-right">Avg Speed</th>
                    <th className="px-5 py-3 text-right">High / Low</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {filteredRecent.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-5 py-8 text-center text-xs text-ink-muted">
                        No recent episode entries in this period window.
                      </td>
                    </tr>
                  ) : (
                    filteredRecent.map((rec, idx) => (
                      <tr
                        key={`${rec.timestamp}-${rec.episode}-${idx}`}
                        className="transition-colors hover:bg-surface-hover/50"
                      >
                        <td className="max-w-xs px-5 py-3">
                          <div className="truncate font-medium text-ink" title={rec.animeTitle}>
                            {rec.animeTitle || 'Unknown Anime'}
                          </div>
                          <div className="font-mono text-[11px] text-ink-faint">
                            Episode {rec.episode}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px] text-ink-muted tabular-nums">
                          {formatTimestamp(rec.timestamp)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-medium text-ink tabular-nums">
                          {formatVolumePrimary(rec.bytes)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-ink-muted tabular-nums">
                          {formatDuration(rec.durationMs)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-medium text-ink tabular-nums">
                          {formatSpeed(rec.avgSpeedBps)}
                        </td>
                        <td className="px-5 py-3 text-right font-mono text-[11px] tabular-nums">
                          <span className="text-ok">{formatSpeed(rec.peakSpeedBps)}</span>
                          <span className="mx-1 text-ink-faint">/</span>
                          <span className="text-warn">{formatSpeed(rec.lowSpeedBps)}</span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
