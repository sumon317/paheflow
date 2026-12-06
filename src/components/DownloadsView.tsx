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
import type { JobState, LibraryFolder } from '../types.ts';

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

  const hasRunnableQueued = job.queue.some(
    (e) =>
      e.status === 'downloading' ||
      (e.status === 'queued' &&
        (e.episodeItems.length === 0 || e.episodeItems.some((i) => i.status === 'queued'))),
  );
  const hasPausedEntries = job.queue.some(
    (e) => e.status === 'paused' || e.episodeItems.some((i) => i.status === 'paused'),
  );
  const hasFailedEntries = job.queue.some(
    (e) => e.status === 'failed' || e.episodeItems.some((i) => i.status === 'failed'),
  );
  const showResumeQueue =
    job.queueHold || (!hasRunnableQueued && (hasPausedEntries || hasFailedEntries));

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

      {/* Active Download Progress */}
      {subTab === 'queue' && job.running && (
        <section className="space-y-3 rounded-xl border border-border-subtle bg-surface p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <p className="font-display text-base font-semibold text-ink">
                {job.anime.title || 'Active Download'}
              </p>
              <p className="text-xs text-ink-muted tabular-nums">
                {job.episodes.current ? `Episode ${job.episodes.current}` : 'Preparing'}
                {job.progress.file ? ` · ${job.progress.file}` : ''}
                {job.progress.speed ? ` · ${job.progress.speed}` : ''}
                {job.progress.size ? ` · ${job.progress.size}` : ''}
              </p>
            </div>
            <div className="flex items-center gap-3">
              <span className="font-mono text-sm font-semibold text-accent tabular-nums">
                {job.progress.percent !== null ? `${job.progress.percent.toFixed(1)}%` : '0.0%'}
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

          <div className="h-2 w-full overflow-hidden rounded-full bg-surface-elevated">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-200"
              style={{ width: `${Math.min(100, Math.max(0, job.progress.percent ?? 0))}%` }}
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
              const canResumeGroup =
                entry.status === 'paused' ||
                entry.status === 'failed' ||
                (job.queueHold && entry.status === 'queued') ||
                (entry.status === 'queued' &&
                  entry.episodeItems.length > 0 &&
                  !entry.episodeItems.some(
                    (i) => i.status === 'queued' || i.status === 'downloading',
                  ) &&
                  entry.episodeItems.some(
                    (i) => i.status === 'paused' || i.status === 'failed',
                  ));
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
                        return (
                          <div key={ep.epId} className="px-4 py-2.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                <span className="w-14 shrink-0 font-mono font-medium text-ink tabular-nums">
                                  {ep.label}
                                </span>
                                <span
                                  className={`w-24 shrink-0 font-medium capitalize ${
                                    ep.status === 'done' || ep.status === 'skipped'
                                      ? 'text-ok'
                                      : ep.status === 'failed'
                                        ? 'text-err'
                                        : ep.status === 'downloading'
                                          ? 'text-accent'
                                          : 'text-ink-muted'
                                  }`}
                                >
                                  {ep.status}
                                </span>
                                <div className="hidden flex-1 items-center gap-3 sm:flex">
                                  <div className="h-1.5 max-w-[180px] flex-1 overflow-hidden rounded-full bg-surface-elevated">
                                    <div
                                      className="h-full bg-accent transition-[width] duration-200"
                                      style={{ width: `${Math.min(100, Math.max(0, ep.percent))}%` }}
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
                            {ep.error && (
                              <p className="mt-1 pl-[68px] text-[11px] text-err">{ep.error}</p>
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
