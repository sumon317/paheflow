import {
  Check,
  ChevronLeft,
  ChevronRight,
  Film,
  ListPlus,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import heroBannerImg from '../assets/images/cinema_hero_banner_1796389866993.jpg';
import { apiGet, apiPost, isCloudflareMessage, thumbProxyUrl } from '../lib/api.ts';
import type {
  BrowseMode,
  CatalogEntry,
  LatestReleaseItem,
  LatestReleasesResponse,
  QueueEntry,
  SearchResultItem,
} from '../types.ts';

interface BrowseViewProps {
  catalog: CatalogEntry[];
  queue: QueueEntry[];
  onRefreshCatalog: () => Promise<void>;
  onSelectAnime: (slug: string, title: string) => void;
  onQueueSeries: (slug: string, title: string) => Promise<void>;
  onRemoveQueueSeries: (slug: string) => Promise<void>;
  onWatchEpisode: (params: {
    slug: string;
    title: string;
    episode: string;
    session?: string;
  }) => void;
  onCloudflareError: (msg: string) => void;
}

const LOCAL_PAGE_SIZE = 60;
const LETTERS = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];

function PosterThumb({ src, title }: { src?: string | null; title: string }) {
  const [failed, setFailed] = useState(false);
  const proxied = src ? thumbProxyUrl(src) : '';
  const initial = (title.trim()[0] || 'A').toUpperCase();

  if (!proxied || failed) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-surface-elevated text-ink-faint">
        <span className="font-display text-lg font-semibold tracking-tight">{initial}</span>
      </div>
    );
  }

  return (
    <img
      src={proxied}
      alt={title}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
    />
  );
}

export function BrowseView({
  catalog,
  queue,
  onRefreshCatalog,
  onSelectAnime,
  onQueueSeries,
  onRemoveQueueSeries,
  onWatchEpisode,
  onCloudflareError,
}: BrowseViewProps) {
  const [mode, setMode] = useState<BrowseMode>('local');
  const [query, setQuery] = useState('');
  const [letterFilter, setLetterFilter] = useState('');
  const [localPage, setLocalPage] = useState(1);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);

  // Remote search state
  const [remoteItems, setRemoteItems] = useState<SearchResultItem[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [remoteSearchedTerm, setRemoteSearchedTerm] = useState('');

  // Recent releases state
  const [recentItems, setRecentItems] = useState<LatestReleaseItem[]>([]);
  const [recentPage, setRecentPage] = useState(1);
  const [recentLastPage, setRecentLastPage] = useState(1);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentError, setRecentError] = useState('');

  const queuedSlugs = useMemo(() => new Set(queue.map((q) => q.slug)), [queue]);

  // Filter local catalog
  const filteredLocal = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.filter((item) => {
      if (letterFilter) {
        const first = (item.title.trim()[0] || '').toUpperCase();
        if (letterFilter === '#') {
          if (first >= 'A' && first <= 'Z') return false;
        } else if (first !== letterFilter) {
          return false;
        }
      }
      if (!q) return true;
      return item.title.toLowerCase().includes(q) || item.slug.toLowerCase().includes(q);
    });
  }, [catalog, query, letterFilter]);

  const localTotalPages = Math.max(1, Math.ceil(filteredLocal.length / LOCAL_PAGE_SIZE));
  const clampedLocalPage = Math.min(localPage, localTotalPages);
  const visibleLocal = useMemo(() => {
    const start = (clampedLocalPage - 1) * LOCAL_PAGE_SIZE;
    return filteredLocal.slice(start, start + LOCAL_PAGE_SIZE);
  }, [filteredLocal, clampedLocalPage]);

  useEffect(() => {
    setLocalPage(1);
  }, [query, letterFilter]);

  const runRemoteSearch = async (term?: string) => {
    const q = (term ?? query).trim();
    if (!q) {
      toast.info('Enter an anime title to search AnimePahe.');
      return;
    }
    setMode('remote');
    setRemoteLoading(true);
    setRemoteError('');
    setRemoteSearchedTerm(q);
    try {
      const res = await apiGet<{ items: SearchResultItem[] }>(
        `/api/search?q=${encodeURIComponent(q)}`,
      );
      setRemoteItems(res.items || []);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRemoteError(msg);
      if (isCloudflareMessage(msg)) onCloudflareError(msg);
    } finally {
      setRemoteLoading(false);
    }
  };

  const loadRecent = async (page = 1) => {
    setRecentLoading(true);
    setRecentError('');
    try {
      const res = await apiGet<LatestReleasesResponse>(`/api/latest?page=${page}&all=0`);
      const items = res.items || [];
      setRecentItems(items);
      setRecentPage(res.page || page);
      setRecentLastPage(res.lastPage || res.last_page || 1);

      // Enrich unresolved metadata in background
      const unresolved = items
        .filter((i) => !i.meta_resolved && i.anime_session && i.session)
        .slice(0, 12)
        .map((i) => ({
          slug: i.anime_session,
          session: i.session || '',
          episode: String(i.episode ?? ''),
        }));
      if (unresolved.length > 0) {
        apiPost<{
          items: Array<{
            slug: string;
            session: string;
            has_sub: boolean;
            has_dub: boolean;
            filesize?: string;
          }>;
        }>('/api/latest/meta', { items: unresolved })
          .then((meta) => {
            if (!meta.items?.length) return;
            setRecentItems((prev) =>
              prev.map((item) => {
                const match = meta.items.find(
                  (m) => m.slug === item.anime_session && m.session === item.session,
                );
                if (!match) return item;
                return {
                  ...item,
                  has_sub: match.has_sub,
                  has_dub: match.has_dub,
                  filesize: match.filesize ?? item.filesize,
                  meta_resolved: true,
                };
              }),
            );
          })
          .catch(() => {});
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRecentError(msg);
      if (isCloudflareMessage(msg)) onCloudflareError(msg);
    } finally {
      setRecentLoading(false);
    }
  };

  useEffect(() => {
    if (mode === 'recent' && recentItems.length === 0 && !recentLoading && !recentError) {
      void loadRecent(1);
    }
  }, [mode]);

  const handleRefreshCatalog = async () => {
    setRefreshingCatalog(true);
    try {
      await onRefreshCatalog();
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const toggleQueue = async (slug: string, title: string) => {
    if (queuedSlugs.has(slug)) {
      await onRemoveQueueSeries(slug);
    } else {
      await onQueueSeries(slug, title);
    }
  };

  return (
    <div className="space-y-8 pb-10">
      {/* Editorial Cinema Banner + Integrated Search */}
      <section className="relative overflow-hidden rounded-xl border border-border-subtle bg-surface">
        <div className="relative min-h-[210px] w-full">
          <img
            src={heroBannerImg}
            alt="Tokyo twilight skyline backdrop"
            referrerPolicy="no-referrer"
            className="absolute inset-0 h-full w-full object-cover object-center"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-[#090b10]/95 via-[#090b10]/80 to-[#090b10]/45" />
          <div className="relative z-10 flex flex-col justify-between gap-6 p-6 md:p-8">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="max-w-xl space-y-1.5">
                <h2 className="font-display text-2xl font-semibold tracking-tight text-white md:text-3xl">
                  Catalog &amp; Discovery
                </h2>
                <p className="text-sm text-white/75 tabular-nums">
                  {catalog.length.toLocaleString()} indexed titles available offline
                  <span className="mx-2 opacity-50" aria-hidden="true">
                    ·
                  </span>
                  Search local index or query AnimePahe directly
                </p>
              </div>
              <button
                type="button"
                onClick={handleRefreshCatalog}
                disabled={refreshingCatalog}
                className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/10 px-3.5 py-2 text-xs font-medium text-white backdrop-blur-sm transition-colors hover:bg-white/20 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingCatalog ? 'animate-spin' : ''}`} />
                {refreshingCatalog ? 'Refreshing…' : 'Refresh Catalog'}
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (mode === 'local') {
                  if (query.trim()) void runRemoteSearch(query);
                } else {
                  void runRemoteSearch(query);
                }
              }}
              className="flex flex-col gap-2.5 sm:flex-row sm:items-center"
            >
              <div className="relative flex-1 max-w-2xl">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/60" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search catalog or query animepahe.pw — e.g. Frieren, Attack on Titan"
                  className="h-11 w-full rounded-lg border border-white/15 bg-black/45 pl-10 pr-9 text-sm text-white placeholder:text-white/50 backdrop-blur-md transition-colors focus:border-accent focus:bg-black/65 focus:outline-none"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    aria-label="Clear search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-white/60 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-accent px-5 text-sm font-medium text-on-accent transition-colors hover:bg-accent-hover whitespace-nowrap shrink-0"
              >
                <Search className="h-4 w-4" />
                Search Site
              </button>
            </form>
          </div>
        </div>
      </section>

      {/* Mode Switcher & Results Count */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border-subtle pb-4">
        <div
          role="tablist"
          aria-label="Catalog view mode"
          className="inline-flex items-center gap-1 rounded-lg border border-border-subtle bg-surface p-1"
        >
          {(
            [
              { id: 'local', label: 'Local Catalog' },
              { id: 'remote', label: 'Site Results' },
              { id: 'recent', label: 'Recent Releases' },
            ] as const
          ).map((tab) => {
            const active = mode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setMode(tab.id)}
                className={`relative rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active ? 'text-ink' : 'text-ink-muted hover:text-ink'
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="browseModeActive"
                    transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
                    className="absolute inset-0 rounded-md bg-surface-elevated border border-border-subtle"
                  />
                )}
                <span className="relative z-10">{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="text-xs text-ink-muted tabular-nums">
          {mode === 'local' && (
            <span>
              Showing {visibleLocal.length} of {filteredLocal.length.toLocaleString()} titles
              {letterFilter ? ` · Filter: ${letterFilter}` : ''}
            </span>
          )}
          {mode === 'remote' && (
            <span>
              {remoteSearchedTerm
                ? `${remoteItems.length} result(s) for “${remoteSearchedTerm}”`
                : 'Press Search Site to query AnimePahe live'}
            </span>
          )}
          {mode === 'recent' && (
            <span>
              Page {recentPage} of {recentLastPage}
              {recentItems.length ? ` · ${recentItems.length} releases` : ''}
            </span>
          )}
        </div>
      </div>

      {/* LOCAL CATALOG */}
      {mode === 'local' && (
        <div className="space-y-5">
          {/* Alphabetical Quick Index */}
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setLetterFilter('')}
              className={`h-7 rounded px-2 text-xs font-medium transition-colors ${
                letterFilter === ''
                  ? 'bg-accent text-on-accent'
                  : 'text-ink-muted hover:bg-surface-hover hover:text-ink'
              }`}
            >
              All
            </button>
            {LETTERS.map((l) => (
              <button
                key={l}
                type="button"
                onClick={() => setLetterFilter(letterFilter === l ? '' : l)}
                className={`h-7 w-7 rounded text-xs font-mono font-medium transition-colors ${
                  letterFilter === l
                    ? 'bg-accent text-on-accent'
                    : 'text-ink-muted hover:bg-surface-hover hover:text-ink'
                }`}
              >
                {l}
              </button>
            ))}
          </div>

          {visibleLocal.length === 0 ? (
            <div className="rounded-xl border border-border-subtle bg-surface px-6 py-14 text-center">
              <p className="font-display text-base font-semibold text-ink">No matching titles</p>
              <p className="mt-1 text-sm text-ink-muted">
                Try clearing your filter or searching AnimePahe live.
              </p>
              {query.trim() && (
                <button
                  type="button"
                  onClick={() => void runRemoteSearch(query)}
                  className="mt-4 inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-xs font-medium text-on-accent hover:bg-accent-hover"
                >
                  <Search className="h-3.5 w-3.5" />
                  Search “{query.trim()}” on Site
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {visibleLocal.map((item) => {
                const isQueued = queuedSlugs.has(item.slug);
                return (
                  <div
                    key={item.slug}
                    className="group flex items-center justify-between gap-3 rounded-lg border border-border-subtle bg-surface p-3 transition-colors hover:border-border-strong hover:bg-surface-elevated"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectAnime(item.slug, item.title)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <div className="h-12 w-9 shrink-0 overflow-hidden rounded border border-border-subtle bg-surface-elevated">
                        <PosterThumb src={item.poster} title={item.title} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-ink group-hover:text-accent transition-colors">
                          {item.title}
                        </p>
                        <p className="truncate font-mono text-[11px] text-ink-faint">
                          {item.slug.slice(0, 18)}
                        </p>
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void toggleQueue(item.slug, item.title)}
                        title={isQueued ? 'Remove from queue' : 'Queue whole series'}
                        className={`inline-flex h-8 w-8 items-center justify-center rounded-md border transition-colors ${
                          isQueued
                            ? 'border-ok/40 bg-ok/10 text-ok'
                            : 'border-border-subtle bg-surface-elevated text-ink-muted hover:text-ink hover:border-border-strong'
                        }`}
                      >
                        {isQueued ? <Check className="h-3.5 w-3.5" /> : <ListPlus className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {localTotalPages > 1 && (
            <div className="flex items-center justify-between border-t border-border-subtle pt-4">
              <button
                type="button"
                disabled={clampedLocalPage <= 1}
                onClick={() => setLocalPage((p) => Math.max(1, p - 1))}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Previous
              </button>
              <span className="font-mono text-xs text-ink-muted tabular-nums">
                Page {clampedLocalPage} / {localTotalPages}
              </span>
              <button
                type="button"
                disabled={clampedLocalPage >= localTotalPages}
                onClick={() => setLocalPage((p) => Math.min(localTotalPages, p + 1))}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:bg-surface-hover disabled:opacity-40"
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* REMOTE SITE SEARCH */}
      {mode === 'remote' && (
        <div>
          {remoteLoading ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <div
                  key={i}
                  className="flex h-32 animate-pulse gap-3.5 rounded-xl border border-border-subtle bg-surface p-3.5"
                >
                  <div className="h-full w-20 rounded-md bg-surface-elevated" />
                  <div className="flex-1 space-y-2.5 py-1">
                    <div className="h-4 w-3/4 rounded bg-surface-elevated" />
                    <div className="h-3 w-1/2 rounded bg-surface-elevated" />
                  </div>
                </div>
              ))}
            </div>
          ) : remoteError ? (
            <div className="rounded-xl border border-err/30 bg-surface p-6">
              <div className="flex items-start gap-3">
                <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-err" />
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-ink">
                    Live search could not reach AnimePahe
                  </h3>
                  <p className="text-sm text-ink-muted">{remoteError}</p>
                  <button
                    type="button"
                    onClick={() => void runRemoteSearch()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover"
                  >
                    Retry Search
                  </button>
                </div>
              </div>
            </div>
          ) : remoteItems.length === 0 ? (
            <div className="rounded-xl border border-border-subtle bg-surface px-6 py-14 text-center">
              <Film className="mx-auto h-7 w-7 text-ink-faint" />
              <p className="mt-3 font-display text-base font-semibold text-ink">
                {remoteSearchedTerm ? 'No results found on AnimePahe' : 'Live Site Search'}
              </p>
              <p className="mt-1 text-sm text-ink-muted">
                {remoteSearchedTerm
                  ? `No titles matched “${remoteSearchedTerm}”.`
                  : 'Enter a title in the search bar above and click Search Site.'}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {remoteItems.map((item) => {
                const isQueued = queuedSlugs.has(item.slug);
                const metaParts = [
                  item.type,
                  item.episodes ? `${item.episodes} eps` : null,
                  item.year ? String(item.year) : null,
                  item.score ? `Score ${item.score}` : null,
                ].filter(Boolean);
                return (
                  <div
                    key={item.slug}
                    className="group flex gap-4 rounded-xl border border-border-subtle bg-surface p-3.5 transition-colors hover:border-border-strong hover:bg-surface-elevated"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectAnime(item.slug, item.title)}
                      className="h-28 w-20 shrink-0 overflow-hidden rounded-lg border border-border-subtle bg-surface-elevated"
                    >
                      <PosterThumb src={item.poster || item.cover} title={item.title} />
                    </button>
                    <div className="flex min-w-0 flex-1 flex-col justify-between py-0.5">
                      <div>
                        <button
                          type="button"
                          onClick={() => onSelectAnime(item.slug, item.title)}
                          className="line-clamp-2 text-left font-display text-sm font-semibold text-ink transition-colors group-hover:text-accent"
                        >
                          {item.title}
                        </button>
                        {metaParts.length > 0 && (
                          <p className="mt-1.5 text-xs text-ink-muted tabular-nums">
                            {metaParts.join(' · ')}
                          </p>
                        )}
                        {item.status && (
                          <p className="mt-0.5 text-xs text-ink-faint">{item.status}</p>
                        )}
                      </div>

                      <div className="mt-3 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectAnime(item.slug, item.title)}
                          className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition-colors hover:bg-accent-hover whitespace-nowrap"
                        >
                          Episodes
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggleQueue(item.slug, item.title)}
                          className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                            isQueued
                              ? 'border-ok/40 bg-ok/10 text-ok'
                              : 'border-border-subtle bg-surface-elevated text-ink-muted hover:text-ink'
                          }`}
                        >
                          {isQueued ? <Check className="h-3.5 w-3.5" /> : <ListPlus className="h-3.5 w-3.5" />}
                          {isQueued ? 'Queued' : 'Queue'}
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* RECENT RELEASES */}
      {mode === 'recent' && (
        <div className="space-y-5">
          {recentLoading ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <div
                  key={i}
                  className="animate-pulse overflow-hidden rounded-xl border border-border-subtle bg-surface"
                >
                  <div className="aspect-video w-full bg-surface-elevated" />
                  <div className="space-y-2 p-4">
                    <div className="h-4 w-3/4 rounded bg-surface-elevated" />
                    <div className="h-3 w-1/2 rounded bg-surface-elevated" />
                  </div>
                </div>
              ))}
            </div>
          ) : recentError ? (
            <div className="rounded-xl border border-err/30 bg-surface p-6">
              <div className="flex items-start gap-3">
                <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-err" />
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-ink">
                    Unable to load recent releases
                  </h3>
                  <p className="text-sm text-ink-muted">{recentError}</p>
                  <button
                    type="button"
                    onClick={() => void loadRecent(recentPage)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover"
                  >
                    Retry
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {recentItems.map((item) => {
                  const epStr = String(item.episode ?? '');
                  const audioLabel =
                    item.has_sub && item.has_dub
                      ? 'Sub / Dub'
                      : item.has_dub
                        ? 'Dub'
                        : 'Sub';
                  const metaParts = [
                    `EP ${epStr}`,
                    audioLabel,
                    item.duration || null,
                    item.filesize || null,
                  ].filter(Boolean);
                  return (
                    <article
                      key={`${item.anime_session}-${epStr}-${item.session || ''}`}
                      className="group overflow-hidden rounded-xl border border-border-subtle bg-surface transition-colors hover:border-border-strong"
                    >
                      <div className="relative aspect-video w-full overflow-hidden bg-surface-elevated">
                        <PosterThumb src={item.snapshot} title={item.anime_title} />
                        <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent" />
                        <div className="absolute bottom-3 left-3 right-3 flex items-end justify-between gap-2">
                          <span className="font-mono text-xs font-semibold text-white tabular-nums">
                            Episode {epStr}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              onWatchEpisode({
                                slug: item.anime_session,
                                title: item.anime_title,
                                episode: epStr,
                                session: item.session || undefined,
                              })
                            }
                            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent transition-colors hover:bg-accent-hover whitespace-nowrap"
                          >
                            <Play className="h-3 w-3 fill-current" />
                            Watch
                          </button>
                        </div>
                      </div>

                      <div className="space-y-2.5 p-4">
                        <button
                          type="button"
                          onClick={() => onSelectAnime(item.anime_session, item.anime_title)}
                          className="line-clamp-1 text-left font-display text-sm font-semibold text-ink transition-colors group-hover:text-accent"
                        >
                          {item.anime_title}
                        </button>
                        <p className="text-xs text-ink-muted tabular-nums">
                          {metaParts.join(' · ')}
                        </p>
                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => onSelectAnime(item.anime_session, item.anime_title)}
                            className="rounded-md border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-border-strong hover:bg-surface-hover"
                          >
                            All Episodes
                          </button>
                          <button
                            type="button"
                            onClick={() => void toggleQueue(item.anime_session, item.anime_title)}
                            className="rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-ink-muted transition-colors hover:text-ink"
                          >
                            {queuedSlugs.has(item.anime_session) ? 'Queued' : 'Queue Series'}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              {recentLastPage > 1 && (
                <div className="flex items-center justify-between border-t border-border-subtle pt-4">
                  <button
                    type="button"
                    disabled={recentPage <= 1}
                    onClick={() => void loadRecent(recentPage - 1)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 text-xs font-medium text-ink hover:bg-surface-hover disabled:opacity-40"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    Previous
                  </button>
                  <span className="font-mono text-xs text-ink-muted tabular-nums">
                    Page {recentPage} / {recentLastPage}
                  </span>
                  <button
                    type="button"
                    disabled={recentPage >= recentLastPage}
                    onClick={() => void loadRecent(recentPage + 1)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 text-xs font-medium text-ink hover:bg-surface-hover disabled:opacity-40"
                  >
                    Next
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
