import {
  BarChart3,
  Compass,
  Download,
  Film,
  History,
  Info,
  Menu,
  Settings,
  Shield,
  Terminal,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Toaster, toast } from 'sonner';
import { AboutModal, APP_VERSION, PcDownloadCard } from './components/AboutModal.tsx';
import { BrowseView } from './components/BrowseView.tsx';
import { CloudflareModal } from './components/CloudflareModal.tsx';
import { DownloadsView } from './components/DownloadsView.tsx';
import { EpisodesView } from './components/EpisodesView.tsx';
import { HistoryView } from './components/HistoryView.tsx';
import { LogDrawer } from './components/LogDrawer.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { StatsView } from './components/StatsView.tsx';
import { apiGet, apiPost, formatEpisodesRange, getAppToken, isCloudflareMessage } from './lib/api.ts';
import {
  subscribeToNotificationActions,
  syncDownloadNotification,
} from './lib/android-notifications.ts';
import type {
  AudioFilter,
  AvailableOptions,
  CatalogEntry,
  DependencyItem,
  EpisodeItem,
  EpisodesResponse,
  InitialStateResponse,
  JobState,
  LibraryFolder,
  LogEntry,
  PublicConfig,
  TabId,
  ThemeId,
} from './types.ts';

const LIGHT_THEMES = new Set<ThemeId>(['daylight', 'sepia']);

const EMPTY_JOB: JobState = {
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

const EMPTY_CONFIG: PublicConfig = {
  ua: '',
  concurrentFragments: 8,
  concurrent_fragments: 8,
  concurrentEpisodes: 1,
  downloadDir: '',
  defaultDownloadDir: '',
  cfConfigured: false,
  cfLength: 0,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('browse');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Theme management
  const [theme, setTheme] = useState<ThemeId>(() => {
    const saved = localStorage.getItem('paheflow-theme') as ThemeId | null;
    return saved && ['midnight', 'daylight', 'ink', 'nord', 'sepia', 'rose'].includes(saved)
      ? saved
      : 'midnight';
  });

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    if (LIGHT_THEMES.has(theme)) {
      root.classList.remove('dark');
    } else {
      root.classList.add('dark');
    }
    localStorage.setItem('paheflow-theme', theme);
  }, [theme]);

  // Core app state
  const [config, setConfig] = useState<PublicConfig>(EMPTY_CONFIG);
  const [dependencies, setDependencies] = useState<DependencyItem[]>([]);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [job, setJob] = useState<JobState>(EMPTY_JOB);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [library, setLibrary] = useState<LibraryFolder[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);

  // Selected anime & episodes state
  const [selectedAnime, setSelectedAnime] = useState<{ slug: string; title: string } | null>(null);
  const [episodes, setEpisodes] = useState<EpisodeItem[]>([]);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [episodesError, setEpisodesError] = useState('');
  const [episodesWarning, setEpisodesWarning] = useState<string | null>(null);
  const [availableAudios, setAvailableAudios] = useState<string[]>([]);
  const [audioFilter, setAudioFilter] = useState<AudioFilter>('');
  const [selectedEpisodes, setSelectedEpisodes] = useState<string[]>([]);
  const [probedOptions, setProbedOptions] = useState<AvailableOptions | null>(null);
  const [probing, setProbing] = useState(false);

  // Job options
  const [resolution, setResolution] = useState('');
  const [optAudio, setOptAudio] = useState('');
  const [listOnly, setListOnly] = useState(false);
  const [debugMode, setDebugMode] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);

  // Drawers & Modals
  const [logsOpen, setLogsOpen] = useState(false);
  const [cfModalOpen, setCfModalOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [cfBannerError, setCfBannerError] = useState('');

  const loadLibrary = useCallback(async () => {
    setLibraryLoading(true);
    try {
      const res = await apiGet<{ items: LibraryFolder[] }>('/api/library');
      setLibrary(res.items || []);
    } catch {
      // Non-fatal
    } finally {
      setLibraryLoading(false);
    }
  }, []);

  // Bootstrap state & SSE stream
  useEffect(() => {
    let active = true;
    apiGet<InitialStateResponse>('/api/state')
      .then((init) => {
        if (!active) return;
        setConfig(init.config);
        setDependencies(init.dependencies || []);
        setCatalog(init.catalog?.items || []);
        if (init.job) setJob(init.job);
      })
      .catch((err) => {
        if (active) toast.error(`Failed to connect: ${err instanceof Error ? err.message : String(err)}`);
      });

    void loadLibrary();

    const es = new EventSource(`/api/events?token=${encodeURIComponent(getAppToken())}`);
    es.addEventListener('log', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
        setLogs((prev) => {
          if (prev.some((l) => l.seq === entry.seq)) return prev;
          const next = [...prev, entry];
          return next.length > 2000 ? next.slice(next.length - 2000) : next;
        });
      } catch {
        // Ignore malformed event
      }
    });
    es.addEventListener('state', (ev) => {
      try {
        const snap = JSON.parse((ev as MessageEvent).data) as JobState;
        setJob(snap);
      } catch {
        // Ignore
      }
    });
    es.addEventListener('done', (ev) => {
      try {
        const snap = JSON.parse((ev as MessageEvent).data) as JobState;
        setJob(snap);
        void loadLibrary();
      } catch {
        // Ignore
      }
    });

    return () => {
      active = false;
      es.close();
    };
  }, [loadLibrary]);

  // Fetch episodes for an anime
  const fetchEpisodesFor = useCallback(
    async (slug: string, title: string, audio: AudioFilter, refresh = false) => {
      setEpisodesLoading(true);
      setEpisodesError('');
      setEpisodesWarning(null);
      try {
        const params = new URLSearchParams({
          slug,
          all: '1',
          page: '1',
          title,
        });
        if (audio) params.set('audio', audio);
        if (refresh) params.set('refresh', '1');
        const res = await apiGet<EpisodesResponse>(`/api/episodes?${params.toString()}`);
        setEpisodes(res.items || []);
        setAvailableAudios(res.availableAudios || []);
        setEpisodesWarning(res.warning || null);
        setSelectedEpisodes([]);
        setProbedOptions(null);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setEpisodesError(msg);
        if (isCloudflareMessage(msg)) setCfBannerError(msg);
      } finally {
        setEpisodesLoading(false);
      }
    },
    [],
  );

  const fetchEpisodesForRef = useRef(fetchEpisodesFor);
  fetchEpisodesForRef.current = fetchEpisodesFor;
  const selectedAnimeRef = useRef(selectedAnime);
  selectedAnimeRef.current = selectedAnime;
  const audioFilterRef = useRef(audioFilter);
  audioFilterRef.current = audioFilter;

  const cfModalOpenRef = useRef(cfModalOpen);
  cfModalOpenRef.current = cfModalOpen;

  const refreshAfterCfVerified = useCallback(async (showToast = false) => {
    try {
      const init = await apiGet<InitialStateResponse>('/api/state');
      setConfig(init.config);
      if (init.job) setJob(init.job);
      setCfBannerError('');
      if (showToast) {
        toast.success('Cloudflare verified — credentials auto-detected');
      }

      const currentQueue = init.job?.queue || [];
      const hasCfPaused = currentQueue.some(
        (e) =>
          isCloudflareMessage(e.error) ||
          (Array.isArray(e.episodeItems) &&
            e.episodeItems.some((ep) => isCloudflareMessage(ep.error))),
      );
      if (hasCfPaused || (init.job?.queueHold && currentQueue.length > 0)) {
        try {
          const res = await apiPost<{ job?: JobState }>('/api/queue/resume', {});
          if (res.job) setJob(res.job);
          toast.success('Resuming queued downloads…');
        } catch {
          // Non-fatal
        }
      }

      const currentAnime = selectedAnimeRef.current;
      if (currentAnime) {
        void fetchEpisodesForRef.current(
          currentAnime.slug,
          currentAnime.title,
          audioFilterRef.current,
          false,
        );
      }
    } catch {
      // Ignore transient refresh failure
    }
  }, []);

  // Handle in-app WebView / Gecko verification completion (`animepahe-cookie-synced`)
  useEffect(() => {
    let handling = false;
    const onCookieSynced = () => {
      if (handling) return;
      handling = true;
      void (async () => {
        try {
          if (cfModalOpenRef.current) {
            // Let CloudflareModal complete its single /api/test-connection check
            // before resuming queued downloads or refetching episodes.
            const init = await apiGet<InitialStateResponse>('/api/state');
            setConfig(init.config);
            if (init.job) setJob(init.job);
            return;
          }
          await refreshAfterCfVerified(true);
        } catch {
          // Ignore transient refresh failure
        } finally {
          handling = false;
        }
      })();
    };

    window.addEventListener('animepahe-cookie-synced', onCookieSynced);
    return () => window.removeEventListener('animepahe-cookie-synced', onCookieSynced);
  }, [refreshAfterCfVerified]);

  const handleSelectAnime = (slug: string, title: string) => {
    setSelectedAnime({ slug, title });
    setAudioFilter('');
    setOptAudio('');
    setActiveTab('episodes');
    void fetchEpisodesFor(slug, title, '', false);
  };

  const handleAudioFilterChange = (next: AudioFilter) => {
    setAudioFilter(next);
    setOptAudio(next === 'sub' ? 'jpn' : next === 'dub' ? 'eng' : '');
    if (selectedAnime) {
      void fetchEpisodesFor(selectedAnime.slug, selectedAnime.title, next, false);
    }
  };

  const handleProbeOptions = async (ep?: string) => {
    if (!selectedAnime || !ep) return;
    setProbing(true);
    try {
      const params = new URLSearchParams({
        slug: selectedAnime.slug,
        episode: ep,
        title: selectedAnime.title,
      });
      const opts = await apiGet<AvailableOptions>(`/api/episode-options?${params.toString()}`);
      setProbedOptions(opts);
      toast.success(
        opts.resolutions.length
          ? `Found resolutions: ${opts.resolutions.map((r) => `${r}p`).join(', ')}`
          : 'No extra resolutions found',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
      if (isCloudflareMessage(msg)) setCfBannerError(msg);
    } finally {
      setProbing(false);
    }
  };

  const handleRefreshCatalog = async () => {
    try {
      const res = await apiGet<{ items: CatalogEntry[]; count: number }>('/api/catalog?refresh=1');
      setCatalog(res.items || []);
      toast.success(`Catalog updated (${res.count.toLocaleString()} titles)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(msg);
      if (isCloudflareMessage(msg)) setCfBannerError(msg);
    }
  };

  const applyQueueRes = (res: { job?: JobState; message?: string }) => {
    if (res.job) setJob(res.job);
    if (res.message) toast.success(res.message);
  };

  const handleQueueSeries = async (slug: string, title: string) => {
    try {
      const res = await apiPost<{ job: JobState; message: string }>('/api/queue', { slug, title });
      applyQueueRes(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to queue series');
    }
  };

  const handleRemoveQueueSeries = async (slug: string) => {
    try {
      const res = await apiPost<{ job: JobState; message: string }>('/api/queue/remove', { slug });
      applyQueueRes(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to remove from queue');
    }
  };

  const buildJobPayload = () => {
    if (!selectedAnime) return null;
    return {
      slug: selectedAnime.slug,
      title: selectedAnime.title,
      episodes: formatEpisodesRange(selectedEpisodes),
      resolution,
      audio: optAudio,
      listOnly,
      debug: debugMode,
      replace: replaceExisting,
      concurrent_fragments: config.concurrent_fragments,
      concurrent_episodes: config.concurrentEpisodes || 1,
    };
  };

  const handleStartDownload = async () => {
    const payload = buildJobPayload();
    if (!payload) return;
    try {
      const res = await apiPost<{ job: JobState; message?: string; queued?: boolean }>('/api/run', payload);
      if (res.job) setJob(res.job);
      toast.success(res.message || (res.queued ? 'Added to download queue' : 'Download started'));
      setActiveTab('downloads');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start download');
    }
  };

  const handleQueueSelection = async () => {
    const payload = buildJobPayload();
    if (!payload) return;
    try {
      const res = await apiPost<{ job: JobState; message: string }>('/api/queue', payload);
      applyQueueRes(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to queue selection');
    }
  };

  // Queue / series / episode controls (shared by DownloadsView and the
  // Android notification actions).
  const handlePauseQueue = useCallback(async () => {
    try {
      const res = await apiPost<{ job: JobState }>('/api/queue/pause', {});
      if (res.job) setJob(res.job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to pause queue');
    }
  }, []);

  const handleResumeQueue = useCallback(async () => {
    try {
      const res = await apiPost<{ job: JobState }>('/api/queue/resume', {});
      if (res.job) setJob(res.job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to resume queue');
    }
  }, []);

  const handlePauseGroup = useCallback(async (queueId: number) => {
    try {
      const res = await apiPost<{ job: JobState }>('/api/queue/group/pause', { queueId });
      if (res.job) setJob(res.job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to pause series');
    }
  }, []);

  const handleResumeGroup = useCallback(async (queueId: number) => {
    try {
      const res = await apiPost<{ job: JobState }>('/api/queue/group/resume', { queueId });
      if (res.job) setJob(res.job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to resume series');
    }
  }, []);

  const handlePauseEp = useCallback(async (queueId: number, epId: string) => {
    try {
      const res = await apiPost<{ job: JobState }>('/api/queue/ep/pause', { queueId, epId });
      if (res.job) setJob(res.job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to pause episode');
    }
  }, []);

  const handleResumeEp = useCallback(async (queueId: number, epId: string) => {
    try {
      const res = await apiPost<{ job: JobState }>('/api/queue/ep/resume', { queueId, epId });
      if (res.job) setJob(res.job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to resume episode');
    }
  }, []);

  // Mirror download state into the Android notification bar.
  useEffect(() => {
    syncDownloadNotification(job);
  }, [job]);

  // Handle pause/resume taps on the Android notification.
  useEffect(
    () =>
      subscribeToNotificationActions(({ action, queueId, epId }) => {
        switch (action) {
          case 'queue:pause':
            void handlePauseQueue();
            break;
          case 'queue:resume':
            void handleResumeQueue();
            break;
          case 'group:pause':
            if (queueId >= 0) void handlePauseGroup(queueId);
            break;
          case 'group:resume':
            if (queueId >= 0) void handleResumeGroup(queueId);
            break;
          case 'ep:pause':
            if (queueId >= 0 && epId) void handlePauseEp(queueId, epId);
            break;
          case 'ep:resume':
            if (queueId >= 0 && epId) void handleResumeEp(queueId, epId);
            break;
        }
      }),
    [
      handlePauseQueue,
      handleResumeQueue,
      handlePauseGroup,
      handleResumeGroup,
      handlePauseEp,
      handleResumeEp,
    ],
  );

  const handleSaveConfig = async (payload: Record<string, unknown>) => {
    const saved = await apiPost<PublicConfig>('/api/config', payload);
    setConfig(saved);
    if (saved.cfConfigured) setCfBannerError('');
    return saved;
  };

  const navItems: Array<{ id: TabId; label: string; icon: typeof Compass; count?: number }> = [
    { id: 'browse', label: 'Browse', icon: Compass },
    { id: 'episodes', label: 'Episodes', icon: Film },
    { id: 'downloads', label: 'Downloads', icon: Download, count: job.queue.length || undefined },
    { id: 'history', label: 'History', icon: History },
    { id: 'stats', label: 'Stats', icon: BarChart3 },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const pageTitle: Record<TabId, string> = {
    browse: 'Browse',
    episodes: selectedAnime ? `Episodes / ${selectedAnime.title}` : 'Episodes',
    downloads: 'Downloads & Library',
    history: 'Download History',
    stats: 'Download Statistics',
    settings: 'Settings',
  };

  const isDarkTheme = !LIGHT_THEMES.has(theme);
  const isAndroid = /Android/i.test(navigator.userAgent);

  return (
    <div className="flex h-full min-h-screen bg-canvas text-ink">
      <Toaster
        position="bottom-right"
        theme={isDarkTheme ? 'dark' : 'light'}
        toastOptions={{
          style: {
            background: 'var(--pf-surface-elevated)',
            border: '1px solid var(--pf-border-strong)',
            color: 'var(--pf-ink)',
          },
        }}
      />

      {/* Desktop Left Sidebar (240px) */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-border-subtle bg-surface lg:flex">
        <div className="flex h-16 items-center gap-2.5 border-b border-border-subtle px-5">
          <img
            src="/static/icon.svg"
            alt="PaheFlow logo"
            className="h-7 w-7 rounded-md"
            referrerPolicy="no-referrer"
          />
          <span className="font-display text-lg font-bold tracking-tight text-ink whitespace-nowrap">
            PaheFlow
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary navigation">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-surface-elevated text-ink'
                    : 'text-ink-muted hover:bg-surface-hover hover:text-ink'
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon className={`h-4 w-4 ${active ? 'text-accent' : 'text-ink-faint'}`} />
                  {item.label}
                </span>
                {item.count !== undefined && (
                  <span className="font-mono text-xs text-ink-muted tabular-nums">
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Live Transfer Footer inside Sidebar (only when active) */}
        <div className="space-y-2 border-t border-border-subtle p-3">
          {job.running && (
            <button
              type="button"
              onClick={() => setActiveTab('downloads')}
              className="w-full space-y-1.5 rounded-lg border border-border-subtle bg-canvas p-3 text-left transition-colors hover:border-border-strong"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate font-medium text-ink">
                  {job.anime.title || 'Downloading'}
                </span>
                <span className="font-mono text-[11px] text-accent tabular-nums">
                  {job.progress.percent !== null ? `${job.progress.percent.toFixed(0)}%` : '…'}
                </span>
              </div>
              <div className="h-1 w-full overflow-hidden rounded-full bg-surface-elevated">
                <div
                  className="h-full bg-accent transition-[width] duration-200"
                  style={{ width: `${Math.min(100, Math.max(0, job.progress.percent ?? 0))}%` }}
                />
              </div>
            </button>
          )}

          {isAndroid && <PcDownloadCard />}

          <button
            type="button"
            onClick={() => setAboutOpen(true)}
            className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
          >
            <span className="flex items-center gap-2.5">
              <Info className="h-3.5 w-3.5 text-ink-faint" />
              About
            </span>
            <span className="font-mono text-[11px] text-ink-faint tabular-nums">
              v{APP_VERSION}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setLogsOpen(true)}
            className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
          >
            <span className="flex items-center gap-2.5">
              <Terminal className="h-3.5 w-3.5 text-ink-faint" />
              Activity Log
            </span>
            <span className="font-mono text-[11px] text-ink-faint tabular-nums">{logs.length}</span>
          </button>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      <AnimatePresence>
        {mobileNavOpen && (
          <div className="fixed inset-0 z-50 flex lg:hidden">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMobileNavOpen(false)}
              className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            />
            <motion.aside
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="relative z-10 flex h-full w-64 flex-col border-r border-border-subtle bg-surface pb-[env(safe-area-inset-bottom)]"
            >
              <div className="border-b border-border-subtle pt-[env(safe-area-inset-top)]">
                <div className="flex h-14 items-center justify-between px-4">
                  <span className="font-display text-base font-bold text-ink">PaheFlow</span>
                  <button
                    type="button"
                    onClick={() => setMobileNavOpen(false)}
                    aria-label="Close navigation"
                    className="rounded-md p-1.5 text-ink-muted hover:text-ink"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <nav className="flex-1 space-y-1 p-3">
                {navItems.map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setActiveTab(item.id);
                        setMobileNavOpen(false);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium ${
                        active ? 'bg-surface-elevated text-ink' : 'text-ink-muted'
                      }`}
                    >
                      <span className="flex items-center gap-3">
                        <Icon className={`h-4 w-4 ${active ? 'text-accent' : 'text-ink-faint'}`} />
                        {item.label}
                      </span>
                      {item.count !== undefined && (
                        <span className="font-mono text-xs text-ink-muted tabular-nums">
                          {item.count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
              <div className="space-y-2 border-t border-border-subtle p-3">
                {isAndroid && <PcDownloadCard />}
                <button
                  type="button"
                  onClick={() => {
                    setAboutOpen(true);
                    setMobileNavOpen(false);
                  }}
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
                >
                  <span className="flex items-center gap-2.5">
                    <Info className="h-3.5 w-3.5 text-ink-faint" />
                    About
                  </span>
                  <span className="font-mono text-[11px] text-ink-faint tabular-nums">
                    v{APP_VERSION}
                  </span>
                </button>
              </div>
            </motion.aside>
          </div>
        )}
      </AnimatePresence>

      {/* Main Content Viewport */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Contextual Top Bar */}
        <header className="sticky top-0 z-20 border-b border-border-subtle bg-canvas/90 pt-[env(safe-area-inset-top)] backdrop-blur-md">
          <div className="flex h-14 items-center justify-between gap-4 px-5 lg:h-16 lg:px-8">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileNavOpen(true)}
                aria-label="Open navigation"
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-ink lg:hidden"
              >
                <Menu className="h-4 w-4" />
              </button>
              <h1 className="truncate font-display text-sm font-semibold text-ink sm:text-base">
                {pageTitle[activeTab]}
              </h1>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setCfModalOpen(true)}
                className="inline-flex items-center gap-2 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong hover:bg-surface-elevated whitespace-nowrap shrink-0"
              >
                <Shield className={`h-3.5 w-3.5 ${config.cfConfigured ? 'text-ok' : 'text-warn'}`} />
                {config.cfConfigured ? 'Cloudflare Ready' : 'Cloudflare Setup'}
              </button>
            </div>
          </div>
        </header>

        {/* Scrollable Workspace */}
        <main className="flex-1 overflow-y-auto px-5 py-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] lg:px-8">
          <div className="mx-auto max-w-6xl">
            {/* Cloudflare Alert Banner (only shown if a live request returned a Cloudflare block) */}
            {cfBannerError && (
              <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/35 bg-warn/10 px-4 py-3 text-xs text-ink">
                <div className="min-w-0 flex-1">
                  <strong className="font-semibold">Cloudflare verification required.</strong>{' '}
                  <span className="text-ink-muted">{cfBannerError}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setCfModalOpen(true)}
                    className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-on-accent hover:bg-accent-hover"
                  >
                    Solve Cloudflare
                  </button>
                  <button
                    type="button"
                    onClick={() => setCfBannerError('')}
                    aria-label="Dismiss alert"
                    className="rounded p-1 text-ink-muted hover:text-ink"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            <AnimatePresence mode="wait">
              <motion.div
                key={activeTab}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              >
                {activeTab === 'browse' && (
                  <BrowseView
                    catalog={catalog}
                    queue={job.queue}
                    onRefreshCatalog={handleRefreshCatalog}
                    onSelectAnime={handleSelectAnime}
                    onQueueSeries={handleQueueSeries}
                    onRemoveQueueSeries={handleRemoveQueueSeries}
                    onCloudflareError={(msg) => setCfBannerError(msg)}
                  />
                )}

                {activeTab === 'episodes' && (
                  <EpisodesView
                    selectedAnime={selectedAnime}
                    episodes={episodes}
                    episodesLoading={episodesLoading}
                    episodesError={episodesError}
                    episodesWarning={episodesWarning}
                    availableAudios={availableAudios}
                    audioFilter={audioFilter}
                    onAudioFilterChange={handleAudioFilterChange}
                    selectedEpisodes={selectedEpisodes}
                    onSelectedEpisodesChange={setSelectedEpisodes}
                    probedOptions={probedOptions}
                    probing={probing}
                    onProbeOptions={handleProbeOptions}
                    onReloadEpisodes={async (refresh) => {
                      if (selectedAnime) {
                        await fetchEpisodesFor(
                          selectedAnime.slug,
                          selectedAnime.title,
                          audioFilter,
                          Boolean(refresh),
                        );
                      }
                    }}
                    resolution={resolution}
                    onResolutionChange={setResolution}
                    optAudio={optAudio}
                    onOptAudioChange={setOptAudio}
                    listOnly={listOnly}
                    onListOnlyChange={setListOnly}
                    debugMode={debugMode}
                    onDebugModeChange={setDebugMode}
                    replaceExisting={replaceExisting}
                    onReplaceExistingChange={setReplaceExisting}
                    concurrentFragments={config.concurrent_fragments}
                    running={job.running}
                    onStartDownload={handleStartDownload}
                    onQueueSelection={handleQueueSelection}
                    onStopDownload={async () => {
                      try {
                        const res = await apiPost<{ job: JobState }>('/api/stop', {});
                        if (res.job) setJob(res.job);
                        toast.info('Download stopped');
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to stop download');
                      }
                    }}
                    onGoToBrowse={() => setActiveTab('browse')}
                  />
                )}

                {activeTab === 'downloads' && (
                  <DownloadsView
                    job={job}
                    library={library}
                    libraryLoading={libraryLoading}
                    onRefreshLibrary={loadLibrary}
                    onPauseQueue={handlePauseQueue}
                    onResumeQueue={handleResumeQueue}
                    onClearQueue={async () => {
                      try {
                        const res = await apiPost<{ job: JobState }>('/api/queue/clear', {});
                        if (res.job) setJob(res.job);
                        toast.success('Queue cleared');
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to clear queue');
                      }
                    }}
                    onRemoveQueue={async (queueId) => {
                      try {
                        const res = await apiPost<{ job: JobState; message?: string }>(
                          '/api/queue/remove',
                          { queueId },
                        );
                        applyQueueRes(res);
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to remove series');
                      }
                    }}
                    onPauseGroup={handlePauseGroup}
                    onResumeGroup={handleResumeGroup}
                    onPauseEp={handlePauseEp}
                    onResumeEp={handleResumeEp}
                    onRemoveEp={async (queueId, epId) => {
                      try {
                        const res = await apiPost<{ job: JobState }>('/api/queue/ep/remove', {
                          queueId,
                          epId,
                        });
                        if (res.job) setJob(res.job);
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to remove episode');
                      }
                    }}
                    onMoveUpEp={async (queueId, epId) => {
                      try {
                        const res = await apiPost<{ job: JobState }>('/api/queue/ep/move-up', {
                          queueId,
                          epId,
                        });
                        if (res.job) setJob(res.job);
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to move episode up');
                      }
                    }}
                    onStopJob={async () => {
                      try {
                        const res = await apiPost<{ job: JobState }>('/api/stop', {});
                        if (res.job) setJob(res.job);
                        toast.info('Active download stopped');
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to stop download');
                      }
                    }}
                    onDeleteLibraryFile={async (filePath) => {
                      try {
                        await apiPost('/api/library/delete', { path: filePath });
                        toast.success('File deleted');
                        await loadLibrary();
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to delete file');
                      }
                    }}
                    onDeleteLibraryFolder={async (folderPath) => {
                      try {
                        await apiPost('/api/library/delete-folder', { path: folderPath });
                        toast.success('Folder deleted');
                        await loadLibrary();
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to delete folder');
                      }
                    }}
                    onOpenLogs={() => setLogsOpen(true)}
                  />
                )}

                {activeTab === 'history' && <HistoryView />}

                {activeTab === 'stats' && (
                  <StatsView
                    refreshKey={job.episodes.completed.length}
                    onBrowse={() => setActiveTab('browse')}
                  />
                )}

                {activeTab === 'settings' && (
                  <SettingsView
                    config={config}
                    dependencies={dependencies}
                    theme={theme}
                    onThemeChange={setTheme}
                    onSaveConfig={handleSaveConfig}
                    onConfigUpdated={(cfg) => {
                      setConfig(cfg);
                      if (cfg.cfConfigured) setCfBannerError('');
                    }}
                    onOpenCfModal={() => setCfModalOpen(true)}
                    onOpenLogs={() => setLogsOpen(true)}
                    onShutdown={async () => {
                      const res = await apiPost<{ message?: string }>('/api/shutdown', {});
                      toast.info(res.message || 'Active downloads stopped');
                      const desktopBridge = (
                        window as unknown as { DesktopBridge?: { closeApp?: () => Promise<void> } }
                      ).DesktopBridge;
                      if (desktopBridge && typeof desktopBridge.closeApp === 'function') {
                        await desktopBridge.closeApp();
                      }
                    }}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          </div>
        </main>
      </div>

      {/* Modals & Drawers */}
      <LogDrawer
        open={logsOpen}
        logs={logs}
        onClose={() => setLogsOpen(false)}
        onClearLogs={async () => {
          await apiPost('/api/clear-logs', {});
          setLogs([]);
          toast.success('Logs cleared');
        }}
      />

      <AboutModal open={aboutOpen} onClose={() => setAboutOpen(false)} />

      <CloudflareModal
        open={cfModalOpen}
        config={config}
        onClose={() => setCfModalOpen(false)}
        onGoToSettings={() => setActiveTab('settings')}
        onConfigUpdated={(cfg) => {
          setConfig(cfg);
          if (cfg.cfConfigured) setCfBannerError('');
        }}
        onSaveConfig={handleSaveConfig}
        onVerified={() => {
          setCfBannerError('');
          void refreshAfterCfVerified(false);
        }}
      />
    </div>
  );
}
