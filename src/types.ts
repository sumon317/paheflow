export type ThemeId = 'midnight' | 'daylight' | 'ink' | 'nord' | 'sepia' | 'rose';
export type TabId = 'browse' | 'episodes' | 'downloads' | 'stats' | 'history' | 'settings';

export interface HistoryEntry {
  title: string;
  episode: string;
  path: string;
  size: number;
  sizeText: string;
  timestamp: number;
  timestampText: string;
  exists: boolean;
}
export type BrowseMode = 'local' | 'remote' | 'recent';
export type AudioFilter = '' | 'sub' | 'dub';

export interface PublicConfig {
  ua: string;
  concurrentFragments: number;
  concurrent_fragments: number;
  concurrentEpisodes: number;
  downloadDir: string;
  defaultDownloadDir: string;
  cfConfigured: boolean;
  cfLength: number;
}

export interface HealthInfo {
  cfConfigured: boolean;
  uaConfigured: boolean;
  cfLength: number;
  error: string;
}

export interface DependencyItem {
  name: string;
  purpose: string;
  required: boolean;
  found: boolean;
  path: string;
}

export interface CatalogEntry {
  slug: string;
  title: string;
  poster?: string;
}

export interface SearchResultItem {
  slug: string;
  title: string;
  type: string;
  episodes: number | string | null;
  status: string;
  score: number | string | null;
  year: number | string | null;
  poster: string;
  cover: string;
}

export interface LatestReleaseItem {
  id: number | null;
  anime_id: number | null;
  anime_title: string;
  anime_session: string;
  episode: string | number | null;
  snapshot: string | null;
  duration: string | null;
  session: string | null;
  created_at: string | null;
  audio: string | null;
  has_sub: boolean;
  has_dub: boolean;
  filesize?: string;
  filesizes?: Record<string, string>;
  resolutions?: string[];
  meta_resolved: boolean;
}

export interface LatestReleasesResponse {
  page: number;
  current_page: number;
  last_page: number;
  lastPage: number;
  total: number;
  items: LatestReleaseItem[];
}

export interface EpisodeItem {
  episode: string | number;
  audio: string;
  created_at: string;
  duration: string;
  session: string;
  episode2: unknown;
}

export interface EpisodesResponse {
  items: EpisodeItem[];
  lastPage: number;
  page: number;
  slug: string;
  total: number;
  totalAll: number;
  availableAudios: string[];
  audio: string | null;
  stale: boolean;
  notFound?: boolean;
  warning?: string | null;
}

export interface AvailableOptions {
  episode: string | number;
  session: string;
  resolutions: string[];
  audios: string[];
  combinations: Array<{ resolution: string; audio: string; filesize?: string }>;
  sourceCount: number;
  filesizes: Record<string, string>;
}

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

export interface QueueEpisodeItem {
  epId: string;
  label: string;
  status: string;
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
  status: string;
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
  anime: { slug: string; title: string; name: string };
  episodes: EpisodeProgress;
  progress: ProgressState;
  playlists: string[];
  listOnly: boolean;
  stopped: boolean;
  paused: boolean;
  logSeq: number;
  queue: QueueEntry[];
  queueHold: boolean;
}

export interface InitialStateResponse {
  config: PublicConfig;
  health: HealthInfo;
  dependencies: DependencyItem[];
  catalog: { items: CatalogEntry[] };
  job: JobState;
}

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

export interface UpdateCheckResponse {
  ok: boolean;
  update_available: boolean;
  current_version: string;
  latest_version?: string;
  title?: string;
  notes?: string;
  html_url?: string;
  apk_url?: string | null;
  error?: string;
}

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
