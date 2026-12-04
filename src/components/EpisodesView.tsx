import {
  Check,
  Copy,
  Download,
  Film,
  ListPlus,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Square,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import stageBackdropImg from '../assets/images/cinema_stage_backdrop_1796389868657.jpg';
import { formatEpisodesRange } from '../lib/api.ts';
import type { AudioFilter, AvailableOptions, EpisodeItem } from '../types.ts';

interface EpisodesViewProps {
  selectedAnime: { slug: string; title: string } | null;
  episodes: EpisodeItem[];
  episodesLoading: boolean;
  episodesError: string;
  episodesWarning: string | null;
  availableAudios: string[];
  audioFilter: AudioFilter;
  onAudioFilterChange: (next: AudioFilter) => void;
  selectedEpisodes: string[];
  onSelectedEpisodesChange: (eps: string[]) => void;
  probedOptions: AvailableOptions | null;
  probing: boolean;
  onProbeOptions: (ep?: string) => Promise<void>;
  onReloadEpisodes: (refresh?: boolean) => Promise<void>;
  resolution: string;
  onResolutionChange: (res: string) => void;
  optAudio: string;
  onOptAudioChange: (audio: string) => void;
  listOnly: boolean;
  onListOnlyChange: (v: boolean) => void;
  debugMode: boolean;
  onDebugModeChange: (v: boolean) => void;
  replaceExisting: boolean;
  onReplaceExistingChange: (v: boolean) => void;
  concurrentFragments: number;
  running: boolean;
  onStartDownload: () => Promise<void>;
  onQueueSelection: () => Promise<void>;
  onStopDownload: () => Promise<void>;
  onWatchEpisode: (ep: string, session?: string) => void;
  onGoToBrowse: () => void;
}

export function EpisodesView({
  selectedAnime,
  episodes,
  episodesLoading,
  episodesError,
  episodesWarning,
  availableAudios,
  audioFilter,
  onAudioFilterChange,
  selectedEpisodes,
  onSelectedEpisodesChange,
  probedOptions,
  probing,
  onProbeOptions,
  onReloadEpisodes,
  resolution,
  onResolutionChange,
  optAudio,
  onOptAudioChange,
  listOnly,
  onListOnlyChange,
  debugMode,
  onDebugModeChange,
  replaceExisting,
  onReplaceExistingChange,
  concurrentFragments,
  running,
  onStartDownload,
  onQueueSelection,
  onStopDownload,
  onWatchEpisode,
  onGoToBrowse,
}: EpisodesViewProps) {
  const [filterText, setFilterText] = useState('');
  const [rangeOpen, setRangeOpen] = useState(false);
  const [rangeInput, setRangeInput] = useState('');

  const selectedSet = useMemo(() => new Set(selectedEpisodes), [selectedEpisodes]);

  const filteredEpisodes = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return episodes;
    return episodes.filter(
      (ep) =>
        String(ep.episode).toLowerCase().includes(q) ||
        (ep.audio || '').toLowerCase().includes(q) ||
        (ep.duration || '').toLowerCase().includes(q),
    );
  }, [episodes, filterText]);

  const toggleEpisode = (epStr: string) => {
    if (selectedSet.has(epStr)) {
      onSelectedEpisodesChange(selectedEpisodes.filter((e) => e !== epStr));
    } else {
      onSelectedEpisodesChange([...selectedEpisodes, epStr]);
    }
  };

  const applyRange = () => {
    const raw = rangeInput.trim();
    if (!raw) return;
    const valid = new Set(episodes.map((e) => String(e.episode)));
    const next = new Set<string>();
    for (const part of raw.split(',')) {
      const m = /^(\d+)\s*-\s*(\d+)$/.exec(part.trim());
      if (m) {
        const a = Number(m[1]);
        const b = Number(m[2]);
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (let i = lo; i <= hi; i++) {
          if (valid.has(String(i))) next.add(String(i));
        }
      } else if (valid.has(part.trim())) {
        next.add(part.trim());
      }
    }
    onSelectedEpisodesChange(Array.from(next));
    setRangeOpen(false);
    setRangeInput('');
  };

  const rangeSummary = formatEpisodesRange(selectedEpisodes);

  const jobSummary = useMemo(() => {
    if (!selectedAnime) return 'Select an anime to compose a job';
    const parts = [
      `slug=${selectedAnime.slug}`,
      rangeSummary ? `episodes=${rangeSummary}` : 'episodes=none',
      resolution ? `res=${resolution}p` : 'res=auto',
      optAudio ? `audio=${optAudio}` : 'audio=default',
      `fragments=${concurrentFragments}`,
    ];
    if (listOnly) parts.push('mode=playlist-only');
    if (replaceExisting) parts.push('replace=true');
    if (debugMode) parts.push('debug=true');
    return parts.join(' · ');
  }, [
    selectedAnime,
    rangeSummary,
    resolution,
    optAudio,
    concurrentFragments,
    listOnly,
    replaceExisting,
    debugMode,
  ]);

  if (!selectedAnime) {
    return (
      <div className="mx-auto max-w-2xl py-10">
        <div className="overflow-hidden rounded-xl border border-border-subtle bg-surface">
          <div className="relative h-56 w-full">
            <img
              src={stageBackdropImg}
              alt="Screening room"
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-surface via-surface/50 to-transparent" />
          </div>
          <div className="space-y-4 px-6 pb-8 pt-2 text-center">
            <h2 className="font-display text-xl font-semibold text-ink">No anime selected</h2>
            <p className="mx-auto max-w-md text-sm text-ink-muted">
              Choose a series from the offline catalog, live site search, or recent releases to
              inspect episodes, stream via HLS, or queue batch downloads.
            </p>
            <button
              type="button"
              onClick={onGoToBrowse}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-5 py-2.5 text-sm font-medium text-on-accent transition-colors hover:bg-accent-hover"
            >
              <Film className="h-4 w-4" />
              Browse Catalog
            </button>
          </div>
        </div>
      </div>
    );
  }

  const firstSelectedEp = selectedEpisodes[0] || (episodes[0] ? String(episodes[0].episode) : '');
  const firstSelectedSession = episodes.find((e) => String(e.episode) === firstSelectedEp)?.session;

  return (
    <div className="space-y-6 pb-28">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border-subtle pb-5">
        <div className="min-w-0 space-y-1">
          <h2 className="font-display text-2xl font-semibold tracking-tight text-ink">
            {selectedAnime.title}
          </h2>
          <p className="text-xs text-ink-muted tabular-nums">
            {episodes.length} episode{episodes.length === 1 ? '' : 's'} loaded
            {availableAudios.length > 0 && (
              <>
                <span className="mx-2 opacity-50">·</span>
                Audio: {availableAudios.map((a) => (a === 'eng' ? 'Dub' : 'Sub')).join(' / ')}
              </>
            )}
            <span className="mx-2 opacity-50">·</span>
            <span className="font-mono text-ink-faint">{selectedAnime.slug}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(selectedAnime.slug);
              toast.success('Copied anime slug');
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-ink-muted transition-colors hover:border-border-strong hover:text-ink whitespace-nowrap"
          >
            <Copy className="h-3.5 w-3.5" />
            Copy Slug
          </button>
          <button
            type="button"
            disabled={episodesLoading}
            onClick={() => void onReloadEpisodes(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-border-strong hover:bg-surface-hover disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${episodesLoading ? 'animate-spin' : ''}`} />
            Reload
          </button>
        </div>
      </div>

      {episodesWarning && (
        <div className="rounded-lg border border-warn/30 bg-warn/5 px-4 py-3 text-xs text-ink">
          {episodesWarning}
        </div>
      )}

      {/* Episode Filter & Selection Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-56">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint" />
            <input
              type="search"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter episodes…"
              className="h-9 w-full rounded-lg border border-border-subtle bg-surface pl-8 pr-3 text-xs text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
            />
          </div>

          <div
            role="group"
            aria-label="Audio filter"
            className="inline-flex items-center gap-1 rounded-lg border border-border-subtle bg-surface p-0.5"
          >
            {(
              [
                { id: '', label: 'All' },
                { id: 'sub', label: 'Sub' },
                { id: 'dub', label: 'Dub' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id || 'all'}
                type="button"
                onClick={() => onAudioFilterChange(opt.id)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                  audioFilter === opt.id
                    ? 'bg-surface-elevated text-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onSelectedEpisodesChange(filteredEpisodes.map((e) => String(e.episode)))}
            className="rounded-md border border-border-subtle bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
          >
            All
          </button>
          <button
            type="button"
            onClick={() => onSelectedEpisodesChange([])}
            className="rounded-md border border-border-subtle bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
          >
            None
          </button>
          <button
            type="button"
            onClick={() => {
              const all = filteredEpisodes.map((e) => String(e.episode));
              onSelectedEpisodesChange(all.filter((e) => !selectedSet.has(e)));
            }}
            className="rounded-md border border-border-subtle bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
          >
            Invert
          </button>
          <button
            type="button"
            onClick={() => {
              const latest = episodes[episodes.length - 1];
              if (latest) onSelectedEpisodesChange([String(latest.episode)]);
            }}
            className="rounded-md border border-border-subtle bg-surface px-2.5 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
          >
            Latest
          </button>
          <button
            type="button"
            onClick={() => setRangeOpen((o) => !o)}
            className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
              rangeOpen
                ? 'border-accent bg-accent/10 text-accent'
                : 'border-border-subtle bg-surface text-ink-muted hover:text-ink'
            }`}
          >
            Range…
          </button>
        </div>
      </div>

      {rangeOpen && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-surface p-3">
          <input
            type="text"
            value={rangeInput}
            onChange={(e) => setRangeInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && applyRange()}
            placeholder="e.g. 1-12 or 1,3,5-8"
            className="h-9 flex-1 min-w-[200px] rounded-md border border-border-subtle bg-canvas px-3 font-mono text-xs text-ink focus:border-accent focus:outline-none"
          />
          <button
            type="button"
            onClick={applyRange}
            className="h-9 rounded-md bg-accent px-4 text-xs font-medium text-on-accent hover:bg-accent-hover"
          >
            Apply Range
          </button>
        </div>
      )}

      {/* Episode Grid */}
      {episodesLoading ? (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 12 }).map((_, i) => (
            <div
              key={i}
              className="h-20 animate-pulse rounded-lg border border-border-subtle bg-surface p-3"
            />
          ))}
        </div>
      ) : episodesError ? (
        <div className="rounded-xl border border-err/30 bg-surface p-6">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-err" />
            <div className="space-y-2">
              <h3 className="font-display text-sm font-semibold text-ink">
                Failed to load episodes
              </h3>
              <p className="text-sm text-ink-muted">{episodesError}</p>
              <button
                type="button"
                onClick={() => void onReloadEpisodes(true)}
                className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover"
              >
                Retry
              </button>
            </div>
          </div>
        </div>
      ) : filteredEpisodes.length === 0 ? (
        <div className="rounded-xl border border-border-subtle bg-surface px-6 py-12 text-center">
          <p className="font-display text-sm font-semibold text-ink">No episodes available</p>
          <p className="mt-1 text-xs text-ink-muted">
            Try changing the audio filter or reloading from AnimePahe.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {filteredEpisodes.map((ep) => {
            const epStr = String(ep.episode);
            const selected = selectedSet.has(epStr);
            const audioText = ep.audio === 'eng' ? 'Dub' : 'Sub';
            return (
              <div
                key={`${epStr}-${ep.session}`}
                className={`group flex flex-col justify-between rounded-lg border p-3 transition-colors ${
                  selected
                    ? 'border-accent bg-accent/10'
                    : 'border-border-subtle bg-surface hover:border-border-strong hover:bg-surface-elevated'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => toggleEpisode(epStr)}
                    className="flex flex-1 items-center gap-2 text-left"
                  >
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                        selected
                          ? 'border-accent bg-accent text-on-accent'
                          : 'border-border-strong bg-canvas'
                      }`}
                    >
                      {selected && <Check className="h-3 w-3" />}
                    </span>
                    <span className="font-mono text-sm font-semibold text-ink tabular-nums">
                      EP {epStr}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onWatchEpisode(epStr, ep.session)}
                    title={`Watch Episode ${epStr}`}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-surface-elevated text-ink-muted transition-colors hover:border-accent hover:bg-accent hover:text-on-accent"
                  >
                    <Play className="h-3 w-3 fill-current" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => toggleEpisode(epStr)}
                  className="mt-2.5 text-left text-[11px] text-ink-muted tabular-nums"
                >
                  {audioText}
                  {ep.duration ? ` · ${ep.duration}` : ''}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Download & Stream Options */}
      <section className="space-y-5 rounded-xl border border-border-subtle bg-surface p-5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4 text-ink-muted" />
            <h3 className="font-display text-sm font-semibold text-ink">
              Quality &amp; Job Options
            </h3>
          </div>
          <button
            type="button"
            disabled={probing || !firstSelectedEp}
            onClick={() => void onProbeOptions(firstSelectedEp)}
            className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-border-strong disabled:opacity-40 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${probing ? 'animate-spin' : ''}`} />
            {probing ? 'Probing…' : 'Probe Resolutions'}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
          <label className="space-y-1.5">
            <span className="block text-xs font-medium text-ink-muted">Video resolution</span>
            <select
              value={resolution}
              onChange={(e) => onResolutionChange(e.target.value)}
              className="h-10 w-full rounded-lg border border-border-subtle bg-canvas px-3 text-xs text-ink focus:border-accent focus:outline-none"
            >
              <option value="">Auto — highest available</option>
              {(probedOptions?.resolutions?.length
                ? probedOptions.resolutions
                : ['1080', '720', '360']
              ).map((r) => (
                <option key={r} value={r}>
                  {r}p{probedOptions?.filesizes?.[r] ? ` (${probedOptions.filesizes[r]})` : ''}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1.5">
            <span className="block text-xs font-medium text-ink-muted">Audio language</span>
            <select
              value={optAudio}
              onChange={(e) => onOptAudioChange(e.target.value)}
              className="h-10 w-full rounded-lg border border-border-subtle bg-canvas px-3 text-xs text-ink focus:border-accent focus:outline-none"
            >
              <option value="">Default (All)</option>
              <option value="jpn">Japanese (Sub)</option>
              <option value="eng">English (Dub)</option>
            </select>
          </label>

          <div className="space-y-2">
            <span className="block text-xs font-medium text-ink-muted">Mode switches</span>
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <label className="inline-flex items-center gap-2 text-xs text-ink">
                <input
                  type="checkbox"
                  checked={listOnly}
                  onChange={(e) => onListOnlyChange(e.target.checked)}
                  className="h-4 w-4 rounded border-border-strong accent-accent"
                />
                Playlist only
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-ink">
                <input
                  type="checkbox"
                  checked={replaceExisting}
                  onChange={(e) => onReplaceExistingChange(e.target.checked)}
                  className="h-4 w-4 rounded border-border-strong accent-accent"
                />
                Replace existing
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-ink">
                <input
                  type="checkbox"
                  checked={debugMode}
                  onChange={(e) => onDebugModeChange(e.target.checked)}
                  className="h-4 w-4 rounded border-border-strong accent-accent"
                />
                Debug
              </label>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg border border-border-subtle bg-canvas px-3.5 py-2.5">
          <code className="truncate font-mono text-xs text-ink-muted">{jobSummary}</code>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(jobSummary);
              toast.success('Job summary copied');
            }}
            className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-ink-muted hover:text-ink"
          >
            <Copy className="h-3.5 w-3.5" />
            Copy
          </button>
        </div>
      </section>

      {/* Fixed Contextual Action Bar */}
      <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-border-subtle bg-surface/95 backdrop-blur-md lg:left-60">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex min-w-0 items-center gap-5 text-xs">
            <div className="min-w-0">
              <span className="block text-[11px] text-ink-faint">Selected</span>
              <span className="block max-w-[200px] truncate font-medium text-ink">
                {selectedAnime.title}
              </span>
            </div>
            <div className="hidden sm:block">
              <span className="block text-[11px] text-ink-faint">Episodes</span>
              <span className="font-mono font-medium text-ink tabular-nums">
                {selectedEpisodes.length ? `${selectedEpisodes.length} (${rangeSummary})` : 'None'}
              </span>
            </div>
            <div className="hidden md:block">
              <span className="block text-[11px] text-ink-faint">Quality</span>
              <span className="font-medium text-ink">
                {resolution ? `${resolution}p` : 'Auto'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={!firstSelectedEp}
              onClick={() => onWatchEpisode(firstSelectedEp, firstSelectedSession)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong disabled:opacity-40 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Watch
            </button>
            <button
              type="button"
              disabled={!selectedEpisodes.length}
              onClick={() => void onQueueSelection()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface-elevated px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong disabled:opacity-40 whitespace-nowrap"
            >
              <ListPlus className="h-3.5 w-3.5" />
              Queue
            </button>
            {running && (
              <button
                type="button"
                onClick={() => void onStopDownload()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-err/40 bg-err/10 px-3.5 py-2 text-xs font-medium text-err transition-colors hover:bg-err/20 whitespace-nowrap"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Stop
              </button>
            )}
            <button
              type="button"
              disabled={!selectedEpisodes.length}
              onClick={() => void onStartDownload()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-5 py-2 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-hover disabled:opacity-40 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              {listOnly ? 'Resolve Links' : 'Download'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
