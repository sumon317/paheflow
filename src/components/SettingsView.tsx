import {
  Check,
  ClipboardPaste,
  Copy,
  Eye,
  EyeOff,
  FolderSearch,
  Minus,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Shield,
  Terminal,
  Trash2,
  Wifi,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { apiGet, apiPost } from '../lib/api.ts';
import type { DependencyItem, PublicConfig, ThemeId, UpdateCheckResponse } from '../types.ts';

interface SettingsViewProps {
  config: PublicConfig;
  dependencies: DependencyItem[];
  theme: ThemeId;
  onThemeChange: (theme: ThemeId) => void;
  onSaveConfig: (payload: Record<string, unknown>) => Promise<PublicConfig>;
  onConfigUpdated: (cfg: PublicConfig) => void;
  onOpenCfModal: () => void;
  onOpenLogs: () => void;
  onShutdown: () => Promise<void>;
}

const THEMES: Array<{ id: ThemeId; name: string; canvas: string; surface: string; accent: string }> = [
  { id: 'midnight', name: 'Midnight', canvas: '#090b10', surface: '#161a26', accent: '#e5484d' },
  { id: 'daylight', name: 'Daylight', canvas: '#f7f8fa', surface: '#ffffff', accent: '#d9383e' },
  { id: 'ink', name: 'Ink OLED', canvas: '#000000', surface: '#12141b', accent: '#3b82f6' },
  { id: 'nord', name: 'Nord', canvas: '#1f2430', surface: '#2e3545', accent: '#5e81ac' },
  { id: 'sepia', name: 'Sepia', canvas: '#f4eee1', surface: '#fbf8f0', accent: '#b45309' },
  { id: 'rose', name: 'Rose', canvas: '#130f14', surface: '#231c26', accent: '#e11d48' },
];

const UA_PRESETS = [
  {
    label: 'Firefox Linux (Default)',
    value: 'Mozilla/5.0 (X11; Linux x86_64; rv:158.0) Gecko/20100101 Firefox/158.0',
  },
  {
    label: 'Firefox Windows',
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0',
  },
  {
    label: 'Firefox macOS',
    value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:158.0) Gecko/20100101 Firefox/158.0',
  },
  {
    label: 'Firefox Android',
    value: 'Mozilla/5.0 (Android 14; Mobile; rv:158.0) Gecko/158.0 Firefox/158.0',
  },
];

interface AndroidStorageBridge {
  hasAllFilesAccess?: () => boolean;
  requestAllFilesAccess?: () => void;
  pickDownloadFolder?: (current?: string) => void;
}

const getAndroidBridge = () =>
  (window as unknown as { AndroidBridge?: AndroidStorageBridge }).AndroidBridge;

// In the Android app and the Tauri desktop shell, /api/shutdown also exits the
// process; in the browser dev server it only stops the active jobs.
const hasNativeShell = () =>
  typeof window !== 'undefined' && ('AndroidBridge' in window || 'DesktopBridge' in window);

export function SettingsView({
  config,
  dependencies,
  theme,
  onThemeChange,
  onSaveConfig,
  onConfigUpdated,
  onOpenCfModal,
  onOpenLogs,
  onShutdown,
}: SettingsViewProps) {
  const [cfInput, setCfInput] = useState('');
  const [showCf, setShowCf] = useState(false);
  const [uaInput, setUaInput] = useState(config.ua || '');
  const [downloadDir, setDownloadDir] = useState(config.downloadDir || config.defaultDownloadDir);
  const [fragments, setFragments] = useState(config.concurrent_fragments || 8);
  const [concurrentEpisodes, setConcurrentEpisodes] = useState(
    Math.max(1, Math.min(5, config.concurrentEpisodes || 1)),
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResponse | null>(null);
  const [allFilesAccess, setAllFilesAccess] = useState(true);

  useEffect(() => {
    setUaInput(config.ua || '');
    setDownloadDir(config.downloadDir || config.defaultDownloadDir);
    setFragments(config.concurrent_fragments || 8);
    setConcurrentEpisodes(Math.max(1, Math.min(5, config.concurrentEpisodes || 1)));
  }, [config]);

  useEffect(() => {
    const bridge = getAndroidBridge();
    if (!bridge || typeof bridge.hasAllFilesAccess !== 'function') return;
    const refresh = () => setAllFilesAccess(Boolean(bridge.hasAllFilesAccess?.()));
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  useEffect(() => {
    const w = window as unknown as { __paheflowFolderPicked?: (path: string) => void };
    w.__paheflowFolderPicked = (path: string) => {
      setDownloadDir(path);
      onSaveConfig({ download_dir: path })
        .then(() => toast.success('Download folder updated'))
        .catch((err: unknown) =>
          toast.error(err instanceof Error ? err.message : 'Could not save download folder'),
        );
    };
    return () => {
      delete w.__paheflowFolderPicked;
    };
  }, [onSaveConfig]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        ua: uaInput.trim(),
        concurrent_fragments: Math.max(1, Math.min(64, fragments)),
        concurrent_episodes: Math.max(1, Math.min(5, concurrentEpisodes)),
        download_dir: downloadDir.trim(),
      };
      if (cfInput.trim()) {
        payload.cf = cfInput.trim();
      }
      await onSaveConfig(payload);
      setCfInput('');
      toast.success('Configuration saved');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save configuration');
    } finally {
      setSaving(false);
    }
  };

  const handleClearCf = async () => {
    try {
      await onSaveConfig({ cf: '' });
      setCfInput('');
      toast.success('Cleared cf_clearance cookie');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to clear cookie');
    }
  };

  const [autoDetecting, setAutoDetecting] = useState(false);

  const handleAutoDetect = async () => {
    setAutoDetecting(true);
    try {
      const res = await apiPost<{ ok: boolean; config?: PublicConfig; source?: string; error?: string }>(
        '/api/auto-detect-cookie',
        {},
      );
      if (res.ok && res.config) {
        onConfigUpdated(res.config);
        toast.success(`Cloudflare cookie auto-detected from ${res.source || 'browser'}`);
        await handleTestConnection();
      } else {
        toast.info(res.error || 'No cf_clearance cookie found. Open animepahe.pw first.');
      }
    } catch (err) {
      toast.info(err instanceof Error ? err.message : 'Could not auto-detect cookie');
    } finally {
      setAutoDetecting(false);
    }
  };

  const handlePickFolder = async () => {
    try {
      const androidBridge = getAndroidBridge();
      if (androidBridge && typeof androidBridge.pickDownloadFolder === 'function') {
        androidBridge.pickDownloadFolder(downloadDir);
        return;
      }

      const desktopBridge = (
        window as unknown as {
          DesktopBridge?: {
            pickFolder?: (current?: string) => Promise<{ cancelled?: boolean; path?: string }>;
          };
        }
      ).DesktopBridge;
      if (desktopBridge && typeof desktopBridge.pickFolder === 'function') {
        const picked = await desktopBridge.pickFolder(downloadDir);
        if (picked && !picked.cancelled && picked.path) {
          setDownloadDir(picked.path);
          await onSaveConfig({ download_dir: picked.path });
          toast.success('Download folder updated');
        }
        return;
      }

      const res = await apiPost<{ ok: boolean; cancelled?: boolean; path?: string }>(
        '/api/pick-folder',
        { current: downloadDir },
      );
      if (res.path) {
        setDownloadDir(res.path);
        await onSaveConfig({ download_dir: res.path });
        toast.success('Download folder updated');
      } else {
        toast.info('Enter a custom path directly or use the default folder.');
      }
    } catch {
      toast.info('Folder dialog unavailable in web preview.');
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiPost<{ ok: boolean; message: string; elapsed: number }>(
        '/api/test-connection',
        {},
      );
      setTestResult({ ok: res.ok, message: `${res.message} (${res.elapsed}s)` });
      if (res.ok) toast.success(res.message);
      else toast.error(res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResult({ ok: false, message: msg });
      toast.error(msg);
    } finally {
      setTesting(false);
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    try {
      const res = await apiGet<UpdateCheckResponse>('/api/check-update');
      setUpdateInfo(res);
      if (!res.ok) toast.error(res.error || 'Update check failed');
      else if (res.update_available) toast.info(`Version ${res.latest_version} is available`);
      else toast.success(`You are up to date (v${res.current_version})`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Update check failed');
    } finally {
      setCheckingUpdate(false);
    }
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border-subtle pb-5">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-semibold tracking-tight text-ink">
            Configuration
          </h2>
          <p className="text-xs text-ink-muted">
            Manage Cloudflare credentials, download destination, color theme, and concurrency.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestConnection()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong disabled:opacity-50 whitespace-nowrap"
          >
            <Wifi className={`h-3.5 w-3.5 ${testing ? 'animate-pulse' : ''}`} />
            {testing ? 'Testing…' : 'Test Connection'}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-hover disabled:opacity-50 whitespace-nowrap"
          >
            <Check className="h-3.5 w-3.5" />
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>

      {testResult && (
        <div
          className={`rounded-lg border px-4 py-3 text-xs ${
            testResult.ok
              ? 'border-ok/35 bg-ok/10 text-ok'
              : 'border-err/35 bg-err/10 text-err'
          }`}
        >
          {testResult.message}
        </div>
      )}

      {/* Theme Selector */}
      <section className="space-y-3 rounded-xl border border-border-subtle bg-surface p-5">
        <div className="flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-ink">Appearance Theme</h3>
          <span className="text-xs text-ink-muted capitalize">{theme}</span>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
          {THEMES.map((t) => {
            const active = theme === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onThemeChange(t.id)}
                className={`flex flex-col gap-2 rounded-lg border p-3 text-left transition-colors ${
                  active
                    ? 'border-accent bg-accent/10'
                    : 'border-border-subtle bg-canvas hover:border-border-strong'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <span
                    className="h-4 w-4 rounded-full border border-white/15"
                    style={{ backgroundColor: t.canvas }}
                  />
                  <span
                    className="h-4 w-4 rounded-full border border-white/15"
                    style={{ backgroundColor: t.surface }}
                  />
                  <span
                    className="h-4 w-4 rounded-full"
                    style={{ backgroundColor: t.accent }}
                  />
                </div>
                <span className="text-xs font-medium text-ink">{t.name}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Main 2-column Settings Grid */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Cloudflare Clearance */}
        <section className="space-y-4 rounded-xl border border-border-subtle bg-surface p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display text-sm font-semibold text-ink">Cloudflare Clearance</h3>
            <span
              className={`text-xs font-medium tabular-nums ${
                config.cfConfigured ? 'text-ok' : 'text-warn'
              }`}
            >
              {config.cfConfigured ? `Configured · ${config.cfLength} chars` : 'Not configured'}
            </span>
          </div>

          <div className="space-y-2">
            <label htmlFor="cfInput" className="block text-xs text-ink-muted">
              cf_clearance cookie value
            </label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <input
                  id="cfInput"
                  type={showCf ? 'text' : 'password'}
                  value={cfInput}
                  onChange={(e) => setCfInput(e.target.value)}
                  placeholder={
                    config.cfConfigured
                      ? `Saved (${config.cfLength} chars) — leave blank to keep`
                      : 'Paste cf_clearance cookie value'
                  }
                  className="h-10 w-full rounded-lg border border-border-subtle bg-canvas pl-3 pr-9 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowCf((s) => !s)}
                  aria-label={showCf ? 'Hide cookie' : 'Show cookie'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
                >
                  {showCf ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <button
                type="button"
                onClick={async () => {
                  try {
                    const txt = await navigator.clipboard.readText();
                    if (txt) {
                      setCfInput(txt.trim());
                      toast.success('Pasted from clipboard');
                    }
                  } catch {
                    toast.info('Clipboard read blocked by browser — paste manually.');
                  }
                }}
                title="Paste from clipboard"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-surface-elevated text-ink-muted hover:text-ink"
              >
                <ClipboardPaste className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenCfModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-on-accent hover:bg-accent-hover"
            >
              <Shield className="h-3.5 w-3.5" />
              Solve Cloudflare
            </button>
            <button
              type="button"
              disabled={autoDetecting}
              onClick={() => void handleAutoDetect()}
              className="rounded-lg border border-border-subtle bg-canvas px-3 py-1.5 text-xs font-medium text-ink-muted hover:text-ink disabled:opacity-50"
            >
              {autoDetecting ? 'Detecting…' : 'Auto-Detect Cookie'}
            </button>
            {config.cfConfigured && (
              <button
                type="button"
                onClick={() => void handleClearCf()}
                className="inline-flex items-center gap-1 rounded-lg border border-err/30 bg-err/5 px-3 py-1.5 text-xs font-medium text-err hover:bg-err/15"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear
              </button>
            )}
          </div>
          <p className="text-xs text-ink-faint">
            Stored securely in config.json on the server and never sent back to the browser.
          </p>
        </section>

        {/* User Agent */}
        <section className="space-y-4 rounded-xl border border-border-subtle bg-surface p-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display text-sm font-semibold text-ink">User-Agent</h3>
            <span className="text-xs text-ink-muted">
              {uaInput.trim() ? 'Active' : 'Default'}
            </span>
          </div>

          <div className="space-y-2">
            <label htmlFor="uaInput" className="block text-xs text-ink-muted">
              Header string (must match cookie browser)
            </label>
            <input
              id="uaInput"
              type="text"
              value={uaInput}
              onChange={(e) => setUaInput(e.target.value)}
              className="h-10 w-full rounded-lg border border-border-subtle bg-canvas px-3 font-mono text-xs text-ink focus:border-accent focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="User-Agent preset"
              value=""
              onChange={(e) => {
                if (e.target.value) setUaInput(e.target.value);
              }}
              className="h-9 flex-1 min-w-[180px] rounded-lg border border-border-subtle bg-canvas px-3 text-xs text-ink focus:border-accent focus:outline-none"
            >
              <option value="">Choose a preset…</option>
              {UA_PRESETS.map((p) => (
                <option key={p.label} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => {
                setUaInput(navigator.userAgent);
                if (/Firefox\//i.test(navigator.userAgent)) {
                  toast.success('Filled current Firefox User-Agent');
                } else {
                  toast.warning(
                    'Filled current browser UA — note that AnimePahe blocks Chromium browsers; pick a Firefox preset instead.',
                  );
                }
              }}
              className="h-9 rounded-lg border border-border-subtle bg-surface-elevated px-3 text-xs font-medium text-ink hover:border-border-strong whitespace-nowrap"
            >
              Use This Browser
            </button>
          </div>
        </section>

        {/* Destination Folder & Concurrency */}
        <section className="space-y-4 rounded-xl border border-border-subtle bg-surface p-5">
          <h3 className="font-display text-sm font-semibold text-ink">
            Storage &amp; Concurrency
          </h3>

          <div className="space-y-2">
            <label htmlFor="dlDir" className="block text-xs text-ink-muted">
              Download destination folder
            </label>
            <input
              id="dlDir"
              type="text"
              value={downloadDir}
              onChange={(e) => setDownloadDir(e.target.value)}
              className="h-10 w-full rounded-lg border border-border-subtle bg-canvas px-3 font-mono text-xs text-ink focus:border-accent focus:outline-none"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handlePickFolder()}
                title="Browse folder"
                className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-surface-elevated px-3 text-xs font-medium text-ink hover:border-border-strong"
              >
                <FolderSearch className="h-3.5 w-3.5" />
                Browse
              </button>
              <button
                type="button"
                onClick={() => setDownloadDir(config.defaultDownloadDir)}
                title="Reset to default folder"
                className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-border-subtle bg-canvas text-ink-muted hover:text-ink"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            </div>
            {!allFilesAccess && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2">
                <span className="text-xs text-ink-muted">
                  Android is limiting file access. Grant &quot;All files access&quot; to save to any
                  folder you choose.
                </span>
                <button
                  type="button"
                  onClick={() => getAndroidBridge()?.requestAllFilesAccess?.()}
                  className="shrink-0 rounded-md border border-border-subtle bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:border-border-strong"
                >
                  Grant
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-border-subtle pt-4">
            <div>
              <p className="text-xs font-medium text-ink">Concurrent HLS fragments</p>
              <p className="text-[11px] text-ink-faint">Parallel segment streams (1–64)</p>
            </div>
            <div className="inline-flex items-center rounded-lg border border-border-subtle bg-canvas">
              <button
                type="button"
                onClick={() => setFragments((f) => Math.max(1, f - 1))}
                aria-label="Decrease concurrent fragments"
                className="flex h-9 w-9 items-center justify-center text-ink-muted hover:text-ink"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <span className="w-10 text-center font-mono text-sm font-semibold text-ink tabular-nums">
                {fragments}
              </span>
              <button
                type="button"
                onClick={() => setFragments((f) => Math.min(64, f + 1))}
                aria-label="Increase concurrent fragments"
                className="flex h-9 w-9 items-center justify-center text-ink-muted hover:text-ink"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-border-subtle pt-4">
            <div>
              <p className="text-xs font-medium text-ink">Simultaneous episodes</p>
              <p className="text-[11px] text-ink-faint">Download multiple episodes at once (1–5)</p>
            </div>
            <div className="inline-flex items-center rounded-lg border border-border-subtle bg-canvas">
              <button
                type="button"
                onClick={() => setConcurrentEpisodes((n) => Math.max(1, n - 1))}
                aria-label="Decrease simultaneous episodes"
                className="flex h-9 w-9 items-center justify-center text-ink-muted hover:text-ink"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <span className="w-10 text-center font-mono text-sm font-semibold text-ink tabular-nums">
                {concurrentEpisodes}
              </span>
              <button
                type="button"
                onClick={() => setConcurrentEpisodes((n) => Math.min(5, n + 1))}
                aria-label="Increase simultaneous episodes"
                className="flex h-9 w-9 items-center justify-center text-ink-muted hover:text-ink"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </section>

        {/* Environment & Maintenance */}
        <section className="space-y-4 rounded-xl border border-border-subtle bg-surface p-5">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-ink">Runtime Environment</h3>
            <span className="font-mono text-xs text-ink-faint">v2.0.8</span>
          </div>

          <div className="divide-y divide-border-subtle border-y border-border-subtle">
            {dependencies.map((dep) => (
              <div key={dep.name} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                <div className="min-w-0">
                  <p className="font-medium text-ink">{dep.name}</p>
                  <p className="truncate text-[11px] text-ink-faint">{dep.purpose}</p>
                </div>
                <span className={`shrink-0 font-medium ${dep.found ? 'text-ok' : 'text-warn'}`}>
                  {dep.found ? 'Ready' : 'Missing'}
                </span>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={checkingUpdate}
              onClick={() => void handleCheckUpdate()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink hover:border-border-strong"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
              Check Updates
            </button>
            <button
              type="button"
              onClick={onOpenLogs}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-canvas px-3 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
            >
              <Terminal className="h-3.5 w-3.5" />
              Activity Log
            </button>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(JSON.stringify(config, null, 2));
                toast.success('Copied public config JSON');
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-canvas px-3 py-1.5 text-xs font-medium text-ink-muted hover:text-ink"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy JSON
            </button>
            <button
              type="button"
              onClick={() => void onShutdown()}
              title={
                hasNativeShell()
                  ? 'Stop all downloads and exit the app'
                  : 'Stop all active downloads'
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-err/30 bg-err/5 px-3 py-1.5 text-xs font-medium text-err hover:bg-err/15"
            >
              <Power className="h-3.5 w-3.5" />
              {hasNativeShell() ? 'Stop & Exit' : 'Stop Jobs'}
            </button>
          </div>

          {updateInfo && updateInfo.ok && (
            <p className="text-xs text-ink-muted">
              {updateInfo.update_available
                ? `Update available: v${updateInfo.latest_version} (${updateInfo.title})`
                : `Running latest version v${updateInfo.current_version}`}
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
