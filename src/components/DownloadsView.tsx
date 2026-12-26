import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Copy,
  FolderOpen,
  HardDrive,
  Pause,
  Play,
  RefreshCw,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { isGroupResumable, isQueueResumable } from '../lib/android-notifications.ts';
import type { JobState, LibraryFolder, QueueEpisodeItem } from '../types.ts';

function parseSpeedToBps(raw?: string | null): number {
  if (!raw) return 0;
  const m = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*(B|KB|KiB|MB|MiB|GB|GiB)\/s$/i);
  if (!m) return 0;
  const val = Number.parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return 0;
  switch (m[2].toLowerCase()) {
    case 'gb':
    case 'gib':
      return val * 1024 * 1024 * 1024;
    case 'mb':
    case 'mib':
      return val * 1024 * 1024;
    case 'kb':
    case 'kib':
      return val * 1024;
    default:
      return val;
  }
}

function formatCombinedSpeed(bps: number): string {
  if (bps >= 1024 * 1024 * 1024) return `${(bps / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  if (bps > 0) return `${Math.round(bps)} B/s`;
  return '0.00 MB/s';
}

interface SpeedTierStyle {
  isNeon: boolean;
  color?: string;
}

function getSpeedTier(bps: number): SpeedTierStyle {
  const mbps = bps / (1024 * 1024);
  if (mbps > 30) return { isNeon: true };
  if (mbps >= 25) return { isNeon: false, color: 'var(--pf-speed-6)' };
  if (mbps >= 20) return { isNeon: false, color: 'var(--pf-speed-5)' };
  if (mbps >= 15) return { isNeon: false, color: 'var(--pf-speed-4)' };
  if (mbps >= 10) return { isNeon: false, color: 'var(--pf-speed-3)' };
  if (mbps >= 5) return { isNeon: false, color: 'var(--pf-speed-2)' };
  return { isNeon: false, color: 'var(--pf-speed-1)' };
}

interface EpisodePhaseInfo {
  kind: 'download' | 'merge' | 'remux' | 'save' | 'done' | 'failed' | 'paused' | 'queued';
  label: string;
  barColor: string;
  textColor: string;
  barPercent: number;
  activePulse: boolean;
  hideLabelOnMobile: boolean;
}

function getEpisodePhase(ep: QueueEpisodeItem): EpisodePhaseInfo {
  const status = ep.status.toLowerCase();
  const speedLower = (ep.speed || '').toLowerCase();
  const clampedPct = Math.min(100, Math.max(0, ep.percent));

  if (status === 'done' || status === 'skipped') {
    return {
      kind: 'done',
      label: ep.status,
      barColor: 'var(--pf-ok)',
      textColor: 'var(--pf-ok)',
      barPercent: 100,
      activePulse: false,
      hideLabelOnMobile: false,
    };
  }
  if (status === 'failed') {
    return {
      kind: 'failed',
      label: 'Failed',
      barColor: 'var(--pf-err)',
      textColor: 'var(--pf-err)',
      barPercent: clampedPct,
      activePulse: false,
      hideLabelOnMobile: false,
    };
  }
  if (status === 'paused') {
    return {
      kind: 'paused',
      label: 'Paused',
      barColor: 'var(--pf-ink-faint)',
      textColor: 'var(--pf-ink-muted)',
      barPercent: clampedPct,
      activePulse: false,
      hideLabelOnMobile: false,
    };
  }
  if (status === 'downloading') {
    if (speedLower.includes('assembl') || speedLower.includes('merg')) {
      return {
        kind: 'merge',
        label: 'Merging',
        barColor: 'var(--pf-phase-merge)',
        textColor: 'var(--pf-phase-merge)',
        barPercent: Math.max(clampedPct, 100),
        activePulse: true,
        hideLabelOnMobile: false,
      };
    }
    if (speedLower.includes('remux')) {
      return {
        kind: 'remux',
        label: 'Remuxing',
        barColor: 'var(--pf-phase-remux)',
        textColor: 'var(--pf-phase-remux)',
        barPercent: Math.max(clampedPct, 100),
        activePulse: true,
        hideLabelOnMobile: false,
      };
    }
    if (speedLower.includes('sav') || speedLower.includes('final')) {
      return {
        kind: 'save',
        label: speedLower.includes('final') ? 'Finalizing' : 'Saving',
        barColor: 'var(--pf-phase-save)',
        textColor: 'var(--pf-phase-save)',
        barPercent: Math.max(clampedPct, 100),
        activePulse: true,
        hideLabelOnMobile: false,
      };
    }
    return {
      kind: 'download',
      label: 'Downloading',
      barColor: 'var(--pf-accent)',
      textColor: 'var(--pf-accent)',
      barPercent: clampedPct,
      activePulse: false,
      hideLabelOnMobile: true,
    };
  }
  return {
    kind: 'queued',
    label: ep.status,
    barColor: 'var(--pf-ink-faint)',
    textColor: 'var(--pf-ink-muted)',
    barPercent: clampedPct,
    activePulse: false,
    hideLabelOnMobile: false,
  };
}

interface DownloadsViewProps {
  job: JobState;
  library: LibraryFolder[];
  libraryLoading: boolean;
  onRefreshLibrary: () => Promise<void>;
  onPauseQueue: () => Promise<void>;
  onResumeQueue: () => Promise<void>;
  onClearQueue: () => Promise<void>;
  onRemoveQueue: (queueId: number) => Promise<void>;
  onPauseGroup: (queueId: number) => Promise<void>;
  onResumeGroup: (queueId: number) => Promise<void>;
  onPauseEp: (queueId: number, epId: string) => Promise<void>;
  onResumeEp: (queueId: number, epId: string) => Promise<void>;
  onRemoveEp: (queueId: number, epId: string) => Promise<void>;
  onMoveUpEp: (queueId: number, epId: string) => Promise<void>;
  onStopJob: () => Promise<void>;
  onDeleteLibraryFile: (filePath: string) => Promise<void>;
  onDeleteLibraryFolder: (folderPath: string) => Promise<void>;
  onOpenLogs: () => void;
}

export function DownloadsView({
  job,
  library,
  libraryLoading,
  onRefreshLibrary,
  onPauseQueue,
  onResumeQueue,
  onClearQueue,
  onRemoveQueue,
  onPauseGroup,
  onResumeGroup,
  onPauseEp,
  onResumeEp,
  onRemoveEp,
  onMoveUpEp,
  onStopJob,
  onDeleteLibraryFile,
  onDeleteLibraryFolder,
  onOpenLogs,
}: DownloadsViewProps) {
  const [subTab, setSubTab] = useState<'queue' | 'library'>('queue');
  const [expandedGroups, setExpandedGroups] = useState<Record<number, boolean>>({});
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);

  const toggleGroup = (id: number) =>
    setExpandedGroups((prev) => ({ ...prev, [id]: !(prev[id] ?? true) }));
  const toggleFolder = (p: string) =>
    setExpandedFolders((prev) => ({ ...prev, [p]: !prev[p] }));

  const showResumeQueue = isQueueResumable(job);

  const activeEpisodes = job.queue.flatMap((entry) =>
    entry.episodeItems.filter((ep) => ep.status === 'downloading'),
  );
  const summedActiveBps = activeEpisodes.reduce((acc, ep) => acc + parseSpeedToBps(ep.speed), 0);
  const totalSpeedBps =
    summedActiveBps > 0 ? summedActiveBps : parseSpeedToBps(job.progress.speed);
  const globalSpeedText = formatCombinedSpeed(totalSpeedBps);
  const globalSpeedTier = getSpeedTier(totalSpeedBps);
  const globalPercent =
    activeEpisodes.length > 0
      ? activeEpisodes.reduce((acc, ep) => acc + Math.min(100, Math.max(0, ep.percent)), 0) /
        activeEpisodes.length
      : Math.min(100, Math.max(0, job.progress.percent ?? 0));
  const activePostPhases = activeEpisodes
    .map((ep) => getEpisodePhase(ep))
    .filter((p) => p.kind === 'merge' || p.kind === 'remux' || p.kind === 'save');

  return (
    <div className="space-y-6 pb-10">
      {/* Header & Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border-subtle pb-5">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold tracking-tight text-ink">
            Downloads &amp; Library
          </h2>
          <p className="text-xs text-ink-muted tabular-nums">
            {job.queue.length} queued series
            <span className="mx-2 opacity-50">·</span>
            {library.length} local folder{library.length === 1 ? '' : 's'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenLogs}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong whitespace-nowrap"
          >
            <Terminal className="h-3.5 w-3.5" />
            Activity Log
          </button>
          {subTab === 'queue' ? (
            <>
              <button
                type="button"
                disabled={job.queue.length === 0 && !job.queueHold}
                onClick={() => void (showResumeQueue ? onResumeQueue() : onPauseQueue())}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong disabled:opacity-45 whitespace-nowrap"
              >
                {showResumeQueue ? (
                  <>
                    <Play className="h-3.5 w-3.5 fill-current" />
                    Resume Queue
                  </>
                ) : (
                  <>
                    <Pause className="h-3.5 w-3.5" />
                    Pause Queue
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={job.queue.length === 0}
                onClick={() => void onClearQueue()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs font-medium text-ink-muted transition-colors hover:text-ink disabled:opacity-45 whitespace-nowrap"
              >
                Clear List
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={libraryLoading}
              onClick={() => void onRefreshLibrary()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${libraryLoading ? 'animate-spin' : ''}`} />
              Refresh Library
            </button>
          )}
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="inline-flex items-center gap-1 rounded-lg border border-border-subtle bg-surface p-1">
        <button
          type="button"
          onClick={() => setSubTab('queue')}
          className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
            subTab === 'queue'
              ? 'bg-surface-elevated text-ink'
              : 'text-ink-muted hover:text-ink'
          }`}
        >
          Active &amp; Queue ({job.queue.length})
        </button>
        <button
          type="button"
          onClick={() => setSubTab('library')}
          className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
            subTab === 'library'
              ? 'bg-surface-elevated text-ink'
              : 'text-ink-muted hover:text-ink'
          }`}
        >
          Local Library ({library.length})
        </button>
      </div>

      {/* Hold Banner */}
      {job.queueHold && subTab === 'queue' && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/35 bg-warn/10 px-4 py-3">
          <div className="text-xs text-ink">
            <strong className="font-semibold">Downloads paused.</strong> Automatic queue processing
            is currently on hold.
          </div>
          <button
            type="button"
            onClick={() => void onResumeQueue()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-warn px-3.5 py-1.5 text-xs font-semibold text-black hover:opacity-90"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            Resume
          </button>
        </div>
      )}

      {/* Global Download Throughput Bar */}
      {subTab === 'queue' && job.running && (
        <section className="space-y-3 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <span
                className={`font-mono text-lg font-bold tracking-tight tabular-nums ${
                  globalSpeedTier.isNeon ? 'pf-speed-neon-text' : ''
                }`}
                style={globalSpeedTier.isNeon ? undefined : { color: globalSpeedTier.color }}
              >
                {globalSpeedText}
              </span>
              <span className="text-xs text-ink-muted tabular-nums">
                {activeEpisodes.length > 0
                  ? `${activeEpisodes.length} active download${activeEpisodes.length === 1 ? '' : 's'}`
                  : 'Preparing'}
                {activePostPhases.length > 0 && totalSpeedBps === 0
                  ? ` · ${activePostPhases[0].label}`
                  : ''}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <span
                className={`font-mono text-sm font-semibold tabular-nums ${
                  globalSpeedTier.isNeon ? 'pf-speed-neon-text' : ''
                }`}
                style={globalSpeedTier.isNeon ? undefined : { color: globalSpeedTier.color }}
              >
                {globalPercent.toFixed(1)}%
              </span>
              <button
                type="button"
                onClick={() => void onStopJob()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-err/40 bg-err/10 px-3 py-1.5 text-xs font-medium text-err hover:bg-err/20"
              >
                <Square className="h-3 w-3 fill-current" />
                Stop
              </button>
            </div>
          </div>

          <div className="h-2.5 w-full overflow-hidden rounded-full bg-surface-elevated">
            <div
              className={`h-full rounded-full transition-[width,background-color] duration-300 ${
                globalSpeedTier.isNeon ? 'pf-speed-neon-bar' : ''
              }`}
              style={{
                width: `${Math.min(100, Math.max(0, globalPercent))}%`,
                ...(globalSpeedTier.isNeon ? {} : { backgroundColor: globalSpeedTier.color }),
              }}
            />
          </div>
        </section>
      )}

      {/* Resolved Playlist Links */}
      {subTab === 'queue' && job.playlists.length > 0 && (
        <section className="space-y-3 rounded-xl border border-border-subtle bg-surface p-5">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-ink">
              Resolved Playlist Links ({job.playlists.length})
            </h3>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(job.playlists.join('\n'));
                toast.success('Copied all playlist URLs');
              }}
              className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-1 text-xs font-medium text-ink hover:border-border-strong"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy All
            </button>
          </div>
          <div className="space-y-1.5">
            {job.playlists.map((url, idx) => (
              <div
                key={`${url}-${idx}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-canvas px-3 py-2"
              >
                <code className="truncate font-mono text-xs text-ink-muted">{url}</code>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(url);
                    toast.success('Playlist URL copied');
                  }}
                  className="shrink-0 text-xs font-medium text-ink-muted hover:text-ink"
                >
                  Copy
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* QUEUE LIST */}
      {subTab === 'queue' && (
        <div className="space-y-3">
          {job.queue.length === 0 ? (
            <div className="rounded-xl border border-border-subtle bg-surface px-6 py-14 text-center">
              <p className="font-display text-base font-semibold text-ink">No downloads in queue</p>
              <p className="mt-1 text-sm text-ink-muted">
                Select episodes in the Episodes tab or queue any series from Browse.
              </p>
            </div>
          ) : (
            job.queue.map((entry) => {
              const isOpen = expandedGroups[entry.id] ?? true;
              const canResumeGroup = isGroupResumable(entry, job.queueHold);
              const isDoneGroup = entry.status === 'done';
              const doneCount = entry.episodeItems.filter(
                (i) => i.status === 'done' || i.status === 'skipped',
              ).length;
              return (
                <div
                  key={entry.id}
                  className="overflow-hidden rounded-xl border border-border-subtle bg-surface"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <button
                      type="button"
                      onClick={() => toggleGroup(entry.id)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      {isOpen ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-ink-faint" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" />
                      )}
                      <div className="min-w-0">
                        <p className="truncate font-display text-sm font-semibold text-ink">
                          {entry.title}
                        </p>
                        <p className="text-xs text-ink-muted tabular-nums">
                          {entry.status.toUpperCase()}
                          <span className="mx-1.5 opacity-50">·</span>
                          {doneCount}/{entry.episodeItems.length || '?'} episodes
                          {entry.resolution ? ` · ${entry.resolution}p` : ' · Auto'}
                          {entry.audio ? ` · ${entry.audio === 'eng' ? 'Dub' : 'Sub'}` : ''}
                        </p>
                      </div>
                    </button>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {!isDoneGroup && (
                        <button
                          type="button"
                          onClick={() =>
                            void (canResumeGroup ? onResumeGroup(entry.id) : onPauseGroup(entry.id))
                          }
                          title={
                            entry.status === 'failed'
                              ? 'Retry series'
                              : canResumeGroup
                                ? 'Resume series'
                                : 'Pause series'
                          }
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border-subtle bg-surface-elevated text-ink-muted hover:text-ink"
                        >
                          {canResumeGroup ? (
                            <Play className="h-3.5 w-3.5" />
                          ) : (
                            <Pause className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void onRemoveQueue(entry.id)}
                        title="Remove series from queue"
                        className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border-subtle bg-surface-elevated text-ink-muted hover:border-err/40 hover:text-err"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {entry.error && (
                    <div className="border-t border-border-subtle bg-err/5 px-4 py-2 text-xs text-err">
                      {entry.error}
                    </div>
                  )}

                  {isOpen && entry.episodeItems.length > 0 && (
                    <div className="divide-y divide-border-subtle border-t border-border-subtle">
                      {entry.episodeItems.map((ep, idx) => {
                        const canMoveUp =
                          ep.status === 'queued' &&
                          entry.episodeItems
                            .slice(0, idx)
                            .some((prev) => prev.status === 'queued' || prev.status === 'paused');
                        const phase = getEpisodePhase(ep);
                        const showMobileBar =
                          ep.status === 'downloading' ||
                          ep.percent > 0 ||
                          phase.kind === 'done';
                        return (
                          <div key={ep.epId} className="px-4 py-2.5 text-xs">
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                <span className="w-14 shrink-0 font-mono font-medium text-ink tabular-nums">
                                  {ep.label}
                                </span>
                                <span
                                  className={`w-24 shrink-0 font-medium capitalize ${
                                    phase.hideLabelOnMobile ? 'hidden sm:inline' : ''
                                  }`}
                                  style={{ color: phase.textColor }}
                                >
                                  {phase.label}
                                </span>
                                {/* Desktop / Landscape inline progress bar */}
                                <div className="hidden min-w-0 flex-1 items-center gap-3 sm:flex">
                                  <div className="h-1.5 max-w-[180px] flex-1 overflow-hidden rounded-full bg-surface-elevated">
                                    <div
                                      className={`h-full rounded-full transition-[width,background-color] duration-200 ${
                                        phase.activePulse ? 'pf-phase-active' : ''
                                      }`}
                                      style={{
                                        width: `${phase.barPercent}%`,
                                        backgroundColor: phase.barColor,
                                      }}
                                    />
                                  </div>
                                  <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                                    {ep.percent.toFixed(0)}%{ep.speed ? ` · ${ep.speed}` : ''}
                                    {ep.size ? ` · ${ep.size}` : ''}
                                  </span>
                                </div>
                              </div>

                              <div className="flex items-center gap-1 shrink-0">
                                {canMoveUp && (
                                  <button
                                    type="button"
                                    onClick={() => void onMoveUpEp(entry.id, ep.epId)}
                                    title="Move up"
                                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-subtle text-ink-muted hover:text-ink"
                                  >
                                    <ArrowUp className="h-3 w-3" />
                                  </button>
                                )}
                                {ep.status === 'paused' ||
                                ep.status === 'failed' ||
                                (job.queueHold && ep.status === 'queued') ? (
                                  <button
                                    type="button"
                                    onClick={() => void onResumeEp(entry.id, ep.epId)}
                                    title={ep.status === 'failed' ? 'Retry episode' : 'Resume episode'}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-subtle text-ink-muted hover:text-ink"
                                  >
                                    <Play className="h-3 w-3" />
                                  </button>
                                ) : ep.status === 'queued' || ep.status === 'downloading' ? (
                                  <button
                                    type="button"
                                    onClick={() => void onPauseEp(entry.id, ep.epId)}
                                    title="Pause episode"
                                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-subtle text-ink-muted hover:text-ink"
                                  >
                                    <Pause className="h-3 w-3" />
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => void onRemoveEp(entry.id, ep.epId)}
                                  title="Remove episode"
                                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-subtle text-ink-muted hover:border-err/40 hover:text-err"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                            {/* Mobile portrait progress bar below episode row */}
                            {showMobileBar && (
                              <div className="mt-2 flex items-center gap-2.5 sm:hidden">
                                <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-elevated">
                                  <div
                                    className={`h-full rounded-full transition-[width,background-color] duration-200 ${
                                      phase.activePulse ? 'pf-phase-active' : ''
                                    }`}
                                    style={{
                                      width: `${phase.barPercent}%`,
                                      backgroundColor: phase.barColor,
                                    }}
                                  />
                                </div>
                                <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                                  {ep.percent.toFixed(0)}%{ep.speed ? ` · ${ep.speed}` : ''}
                                  {ep.size ? ` · ${ep.size}` : ''}
                                </span>
                              </div>
                            )}
                            {ep.error && (
                              <p className="mt-1 text-[11px] text-err sm:pl-[68px]">{ep.error}</p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* LOCAL LIBRARY */}
      {subTab === 'library' && (
        <div className="space-y-3">
          {library.length === 0 ? (
            <div className="rounded-xl border border-border-subtle bg-surface px-6 py-14 text-center">
              <HardDrive className="mx-auto h-7 w-7 text-ink-faint" />
              <p className="mt-3 font-display text-base font-semibold text-ink">
                Your local library is empty
              </p>
              <p className="mt-1 text-sm text-ink-muted">
                Completed episode downloads saved to your download directory will appear here.
              </p>
            </div>
          ) : (
            library.map((folder) => {
              const isOpen = Boolean(expandedFolders[folder.path]);
              const confirmingFolder = confirmDeletePath === folder.path;
              return (
                <div
                  key={folder.path}
                  className="overflow-hidden rounded-xl border border-border-subtle bg-surface"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <button
                      type="button"
                      onClick={() => toggleFolder(folder.path)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      {isOpen ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-ink-faint" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" />
                      )}
                      <FolderOpen className="h-4 w-4 shrink-0 text-accent" />
                      <div className="min-w-0">
                        <p className="truncate font-display text-sm font-semibold text-ink">
                          {folder.name}
                        </p>
                        <p className="text-xs text-ink-muted tabular-nums">
                          {folder.count} file{folder.count === 1 ? '' : 's'} · {folder.totalText}
                        </p>
                      </div>
                    </button>

                    <div className="flex items-center gap-2 shrink-0">
                      {confirmingFolder ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeletePath(null);
                              void onDeleteLibraryFolder(folder.path);
                            }}
                            className="rounded-md bg-err px-2.5 py-1 text-xs font-medium text-white"
                          >
                            Confirm Delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeletePath(null)}
                            className="rounded-md border border-border-subtle px-2.5 py-1 text-xs text-ink-muted"
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeletePath(folder.path)}
                          className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:border-err/40 hover:text-err"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Delete Folder
                        </button>
                      )}
                    </div>
                  </div>

                  {isOpen && (
                    <div className="divide-y divide-border-subtle border-t border-border-subtle">
                      {folder.episodes.map((file) => {
                        const confirmingFile = confirmDeletePath === file.path;
                        return (
                          <div
                            key={file.path}
                            className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-mono text-ink">{file.file}</p>
                              <p className="text-[11px] text-ink-faint tabular-nums">
                                {file.sizeText} · {file.modifiedText}
                              </p>
                            </div>
                            {confirmingFile ? (
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmDeletePath(null);
                                    void onDeleteLibraryFile(file.path);
                                  }}
                                  className="rounded bg-err px-2 py-1 text-xs text-white"
                                >
                                  Delete
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeletePath(null)}
                                  className="rounded border border-border-subtle px-2 py-1 text-xs text-ink-muted"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeletePath(file.path)}
                                title="Delete file"
                                className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-subtle text-ink-muted hover:border-err/40 hover:text-err"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
