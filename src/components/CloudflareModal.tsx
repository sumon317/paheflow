import {
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Radar,
  Shield,
  ShieldCheck,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { apiPost, getAppToken } from '../lib/api.ts';
import type { PublicConfig } from '../types.ts';

interface AndroidBridgeLike {
  hasInbuiltGecko?: () => boolean;
  solverEngine?: () => string;
  openGeckoViewSolver?: () => void;
  openGeckoViewSolverWithAuth?: (apiBase: string, appToken: string) => void;
  openCloudflareSolver?: () => void;
  openCloudflareSolverWithAuth?: (apiBase: string, appToken: string) => void;
}

interface DesktopBridgeLike {
  platform?: string;
  engine?: string;
  openVerificationWindow?: () => Promise<{
    opened?: boolean;
    browser?: string | null;
    engine?: string;
    error?: string | null;
  }>;
  pickFolder?: (currentPath?: string) => Promise<{ cancelled?: boolean; path?: string }>;
  openPath?: (targetPath: string) => Promise<{ ok?: boolean }>;
  closeApp?: () => Promise<void>;
}

interface CloudflareModalProps {
  open: boolean;
  config: PublicConfig;
  onClose: () => void;
  onGoToSettings: () => void;
  onConfigUpdated: (cfg: PublicConfig) => void;
  onSaveConfig: (payload: Record<string, unknown>) => Promise<PublicConfig>;
  onVerified: () => void;
}

interface AutoDetectResponse {
  ok: boolean;
  config?: PublicConfig;
  source?: string;
  error?: string;
}

interface OpenCfPageResponse {
  ok: boolean;
  launched?: boolean;
  browser?: string | null;
  engine?: string;
  error?: string | null;
  url?: string;
}

interface TestConnectionResponse {
  ok: boolean;
  message: string;
  elapsed: number;
}

type SolverPhase = 'idle' | 'solving' | 'verifying' | 'verified' | 'error';

export function CloudflareModal({
  open,
  config,
  onClose,
  onGoToSettings,
  onConfigUpdated,
  onSaveConfig,
  onVerified,
}: CloudflareModalProps) {
  const [phase, setPhase] = useState<SolverPhase>('idle');
  const [statusMessage, setStatusMessage] = useState('');
  const [launchedExternally, setLaunchedExternally] = useState(false);
  const [detecting, setDetecting] = useState(false);

  const isFirefoxBrowser =
    typeof navigator !== 'undefined' && /Firefox\//i.test(navigator.userAgent || '');

  // Manual quick-entry state
  const [cfInput, setCfInput] = useState('');
  const [showCf, setShowCf] = useState(false);
  const [syncUa, setSyncUa] = useState(isFirefoxBrowser);
  const [savingManual, setSavingManual] = useState(false);

  const pollTimerRef = useRef<number | null>(null);
  const pollAttemptsRef = useRef(0);
  const pollStartedAtRef = useRef(0);

  const getAndroidBridge = () =>
    (window as unknown as { AndroidBridge?: AndroidBridgeLike }).AndroidBridge;
  const getDesktopBridge = () =>
    (window as unknown as { DesktopBridge?: DesktopBridgeLike }).DesktopBridge;
  const androidBridgeNow = getAndroidBridge();
  const hasAndroidInAppSolver =
    typeof androidBridgeNow?.openCloudflareSolverWithAuth === 'function' ||
    typeof androidBridgeNow?.openGeckoViewSolverWithAuth === 'function' ||
    typeof androidBridgeNow?.openGeckoViewSolver === 'function' ||
    typeof androidBridgeNow?.openCloudflareSolver === 'function';
  const androidSolverEngine: 'gecko' | 'webview' = (() => {
    if (!androidBridgeNow) return 'gecko';
    try {
      const eng = androidBridgeNow.solverEngine?.();
      if (eng === 'webview') return 'webview';
      if (eng === 'gecko') return 'gecko';
      if (typeof androidBridgeNow.hasInbuiltGecko === 'function') {
        return androidBridgeNow.hasInbuiltGecko() ? 'gecko' : 'webview';
      }
    } catch {
      // Fallback below
    }
    return 'gecko';
  })();
  const isAndroidWebView = hasAndroidInAppSolver && androidSolverEngine === 'webview';

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollAttemptsRef.current = 0;
  }, []);

  useEffect(() => {
    if (!open) {
      stopPolling();
      setPhase('idle');
      setStatusMessage('');
      setLaunchedExternally(false);
      setCfInput('');
    }
    return () => stopPolling();
  }, [open, stopPolling]);

  const finishVerification = useCallback(
    async (sourceLabel: string) => {
      setPhase('verifying');
      setStatusMessage(`Detected cookie from ${sourceLabel} — verifying connection…`);
      try {
        const testRes = await apiPost<TestConnectionResponse>('/api/test-connection', {});
        if (testRes.ok) {
          setPhase('verified');
          setStatusMessage(`Cloudflare verified via ${sourceLabel} (${testRes.elapsed}s).`);
          toast.success(`Cloudflare verified via ${sourceLabel}`);
          onVerified();
          window.setTimeout(() => {
            onClose();
          }, 850);
          return true;
        }
        setPhase('error');
        setStatusMessage(
          testRes.message || 'Cookie saved, but animepahe.pw still rejected the request.',
        );
        return false;
      } catch (err) {
        setPhase('error');
        setStatusMessage(err instanceof Error ? err.message : 'Verification check failed.');
        return false;
      }
    },
    [onClose, onVerified],
  );

  const handleAutoDetect = async () => {
    stopPolling();
    setDetecting(true);
    setStatusMessage('');
    try {
      const res = await apiPost<AutoDetectResponse>('/api/auto-detect-cookie', {});
      if (res.ok && res.config) {
        onConfigUpdated(res.config);
        await finishVerification(res.source || 'Firefox');
      } else {
        setPhase('error');
        setStatusMessage(
          res.error || 'No cf_clearance cookie found. Complete Firefox verification first.',
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not auto-detect cookie.';
      setPhase('error');
      setStatusMessage(msg);
      toast.info(msg);
    } finally {
      setDetecting(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onSynced = () => {
      stopPolling();
      void finishVerification(
        isAndroidWebView ? 'In-App WebView Verification' : 'Built-in Gecko Verification',
      );
    };
    const onClosed = () => {
      stopPolling();
      setPhase((cur) => (cur === 'solving' ? 'idle' : cur));
      setStatusMessage((cur) =>
        cur.includes('GeckoView') || cur.includes('WebView')
          ? `Verification window closed before clearance was captured. Tap ${
              isAndroidWebView ? 'In-App Verification' : 'In-App Gecko Verification'
            } to try again.`
          : cur,
      );
    };
    window.addEventListener('animepahe-cookie-synced', onSynced);
    window.addEventListener('animepahe-solver-closed', onClosed);
    return () => {
      window.removeEventListener('animepahe-cookie-synced', onSynced);
      window.removeEventListener('animepahe-solver-closed', onClosed);
    };
  }, [open, stopPolling, finishVerification, isAndroidWebView]);

  const startCookiePolling = useCallback(() => {
    pollStartedAtRef.current = Date.now();
    pollAttemptsRef.current = 0;

    pollTimerRef.current = window.setInterval(() => {
      pollAttemptsRef.current += 1;
      void (async () => {
        try {
          const res = await apiPost<AutoDetectResponse>('/api/auto-detect-cookie', {
            since: pollStartedAtRef.current,
          });
          if (res.ok && res.config) {
            stopPolling();
            onConfigUpdated(res.config);
            const verified = await finishVerification(res.source || 'Firefox Verification');
            if (!verified) {
              setPhase('error');
            }
            return;
          }
        } catch {
          // Keep polling until verification finishes
        }

        if (pollAttemptsRef.current >= 90) {
          stopPolling();
          setPhase('error');
          setStatusMessage(
            'Timed out waiting for automatic cookie detection. Complete the check in the Firefox window and click Auto-Detect Cookie, or paste cf_clearance below.',
          );
        }
      })();
    }, 1250);
  }, [finishVerification, onConfigUpdated, stopPolling]);

  const handleInAppFirefoxVerification = async () => {
    const androidBridge = getAndroidBridge();
    if (androidBridge && hasAndroidInAppSolver) {
      stopPolling();
      setPhase('solving');
      setLaunchedExternally(true);
      setStatusMessage(
        isAndroidWebView
          ? 'Opening PaheFlow’s built-in Android WebView solver. Complete the human check — cf_clearance will sync automatically…'
          : 'Opening PaheFlow’s built-in Firefox (GeckoView) engine. Complete the human check — cf_clearance will sync automatically…',
      );
      startCookiePolling();
      if (typeof androidBridge.openCloudflareSolverWithAuth === 'function') {
        androidBridge.openCloudflareSolverWithAuth(window.location.origin, getAppToken());
      } else if (typeof androidBridge.openGeckoViewSolverWithAuth === 'function') {
        androidBridge.openGeckoViewSolverWithAuth(window.location.origin, getAppToken());
      } else if (typeof androidBridge.openGeckoViewSolver === 'function') {
        androidBridge.openGeckoViewSolver();
      } else if (typeof androidBridge.openCloudflareSolver === 'function') {
        androidBridge.openCloudflareSolver();
      }
      return;
    }

    stopPolling();
    setPhase('solving');
    setStatusMessage('Launching PaheFlow’s built-in Gecko verification window…');

    const desktopBridge = getDesktopBridge();
    if (desktopBridge && typeof desktopBridge.openVerificationWindow === 'function') {
      try {
        const res = await desktopBridge.openVerificationWindow();
        if (res?.opened) {
          setLaunchedExternally(true);
          setStatusMessage(
            `Opened ${res.browser || 'Built-in Gecko'} verification window. Complete the human check — PaheFlow will capture cf_clearance and close the window automatically…`,
          );
          startCookiePolling();
          return;
        }
        setPhase('error');
        setLaunchedExternally(false);
        setStatusMessage(
          res?.error ||
            'Could not launch the built-in Gecko verification engine. Reinstall PaheFlow or paste cf_clearance below.',
        );
        return;
      } catch (err) {
        // Fall through to HTTP backend endpoint if Tauri IPC fails
        console.warn('DesktopBridge.openVerificationWindow failed, trying HTTP backend:', err);
      }
    }

    try {
      const openRes = await apiPost<OpenCfPageResponse>('/api/open-cf-page', {});
      if (openRes.launched) {
        setLaunchedExternally(true);
        setStatusMessage(
          `Opened ${openRes.browser || 'Firefox'} (Gecko) verification window. Complete the human check — PaheFlow is auto-capturing cf_clearance…`,
        );
        startCookiePolling();
      } else {
        setPhase('error');
        setLaunchedExternally(false);
        setStatusMessage(
          openRes.error ||
            'No Firefox-based browser was found. Install Mozilla Firefox or open animepahe.pw in Firefox and paste cf_clearance below.',
        );
      }
    } catch (err) {
      setPhase('error');
      setLaunchedExternally(false);
      setStatusMessage(
        err instanceof Error
          ? err.message
          : 'Could not launch Firefox verification window. Open animepahe.pw in Firefox and click Auto-Detect Cookie.',
      );
    }
  };

  const handleManualSaveAndVerify = async () => {
    const trimmed = cfInput.trim();
    if (!trimmed) {
      toast.error('Paste a cf_clearance cookie value first');
      return;
    }
    stopPolling();
    setSavingManual(true);
    try {
      const payload: Record<string, unknown> = { cf: trimmed };
      if (syncUa && navigator.userAgent) {
        payload.ua = navigator.userAgent;
      }
      const saved = await onSaveConfig(payload);
      onConfigUpdated(saved);
      setCfInput('');
      await finishVerification('Manual Cookie');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save cookie';
      setPhase('error');
      setStatusMessage(msg);
      toast.error(msg);
    } finally {
      setSavingManual(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Cloudflare setup"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="w-full max-w-xl rounded-xl border border-border-subtle bg-surface p-6 shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2.5">
                  <Shield className="h-5 w-5 text-accent" />
                  <h2 className="font-display text-lg font-semibold text-ink">Cloudflare Setup</h2>
                </div>
                <p className="text-xs text-ink-muted">
                  Status:{' '}
                  <span
                    className={`font-medium tabular-nums ${
                      config.cfConfigured ? 'text-ok' : 'text-warn'
                    }`}
                  >
                    {config.cfConfigured
                      ? `Configured · ${config.cfLength} chars`
                      : 'Not configured'}
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close modal"
                className="rounded-md p-1 text-ink-muted hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Primary Solver & Auto-Detect Block */}
            <div className="mt-5 rounded-xl border border-border-subtle bg-canvas p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold text-ink">
                    {isAndroidWebView ? 'In-App Cloudflare Verification' : 'In-App Gecko Verification'}
                  </h3>
                  <p className="text-xs text-ink-muted">
                    {isAndroidWebView ? (
                      <>
                        Opens animepahe.pw inside PaheFlow&apos;s built-in Android WebView solver —
                        complete the human check and{' '}
                        <code className="font-mono text-ink">cf_clearance</code> is captured
                        automatically.
                      </>
                    ) : hasAndroidInAppSolver ? (
                      <>
                        Opens animepahe.pw inside PaheFlow&apos;s built-in Firefox (GeckoView)
                        engine — no external browser required. Complete the human check and{' '}
                        <code className="font-mono text-ink">cf_clearance</code> is captured
                        automatically.
                      </>
                    ) : (
                      <>
                        Opens PaheFlow&apos;s built-in Firefox (Gecko) verification window — no
                        separate browser installation needed. Complete the human check and{' '}
                        <code className="font-mono text-ink">cf_clearance</code> is captured
                        automatically.
                      </>
                    )}
                  </p>
                </div>
              </div>

              <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={phase === 'verifying' || detecting}
                  onClick={() => void handleInAppFirefoxVerification()}
                  className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-hover disabled:opacity-60"
                >
                  {phase === 'solving' || phase === 'verifying' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-3.5 w-3.5" />
                  )}
                  {phase === 'solving'
                    ? 'Waiting for Verification…'
                    : phase === 'verifying'
                      ? 'Verifying…'
                      : isAndroidWebView
                        ? 'In-App Verification'
                        : 'In-App Gecko Verification'}
                </button>

                <button
                  type="button"
                  disabled={detecting || phase === 'verifying'}
                  onClick={() => void handleAutoDetect()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3.5 py-2 text-xs font-medium text-ink transition-colors hover:border-border-strong disabled:opacity-60"
                >
                  {detecting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Radar className="h-3.5 w-3.5 text-accent" />
                  )}
                  {detecting ? 'Scanning…' : 'Auto-Detect Cookie'}
                </button>

                {phase === 'solving' && (
                  <button
                    type="button"
                    onClick={() => {
                      stopPolling();
                      setPhase('idle');
                      setStatusMessage('Stopped waiting for verification.');
                    }}
                    className="rounded-lg border border-border-subtle bg-surface px-3 py-2 text-xs font-medium text-ink-muted hover:text-ink"
                  >
                    Stop
                  </button>
                )}
              </div>

              {/* Live status readout */}
              {statusMessage && (
                <div
                  className={`mt-3.5 rounded-lg border px-3.5 py-2.5 text-xs ${
                    phase === 'verified'
                      ? 'border-ok/35 bg-ok/10 text-ok'
                      : phase === 'error'
                        ? 'border-warn/35 bg-warn/10 text-ink'
                        : 'border-border-subtle bg-surface text-ink-muted'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {phase === 'verified' ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" />
                    ) : phase === 'solving' || phase === 'verifying' ? (
                      <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                    ) : null}
                    <div className="min-w-0 flex-1 space-y-2">
                      <p>{statusMessage}</p>
                      {phase === 'solving' && !launchedExternally && (
                        <a
                          href="https://animepahe.pw/"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent transition-colors hover:bg-accent/20"
                        >
                          Open animepahe.pw to Verify
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Direct Paste & Verify */}
            <div className="mt-4 space-y-2.5 rounded-xl border border-border-subtle bg-canvas p-4">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="modalCfInput" className="text-xs font-semibold text-ink">
                  Or paste cf_clearance directly
                </label>
                <a
                  href="https://animepahe.pw/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                >
                  animepahe.pw
                  <ExternalLink className="h-3 w-3" />
                </a>
              </div>

              <div className="flex gap-2">
                <div className="relative flex-1">
                  <input
                    id="modalCfInput"
                    type={showCf ? 'text' : 'password'}
                    value={cfInput}
                    onChange={(e) => setCfInput(e.target.value)}
                    placeholder="Paste cf_clearance value from DevTools → Cookies"
                    className="h-9 w-full rounded-lg border border-border-subtle bg-surface pl-3 pr-9 font-mono text-xs text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowCf((s) => !s)}
                    aria-label={showCf ? 'Hide cookie' : 'Show cookie'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-faint hover:text-ink"
                  >
                    {showCf ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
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
                      toast.info('Clipboard read blocked — paste manually.');
                    }
                  }}
                  title="Paste from clipboard"
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-surface text-ink-muted hover:text-ink"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={savingManual || !cfInput.trim()}
                  onClick={() => void handleManualSaveAndVerify()}
                  className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-surface-elevated border border-border-strong px-3 text-xs font-semibold text-ink transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
                >
                  {savingManual ? 'Saving…' : 'Save & Verify'}
                </button>
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-muted">
                <input
                  type="checkbox"
                  checked={syncUa}
                  onChange={(e) => setSyncUa(e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent"
                />
                <span>
                  {isFirefoxBrowser
                    ? 'Also match User-Agent to this Firefox browser'
                    : 'Overwrite User-Agent with this browser (keep unchecked if pasting from Firefox — AnimePahe blocks Chromium)'}
                </span>
              </label>
            </div>

            {/* Footer */}
            <div className="mt-5 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onGoToSettings();
                }}
                className="text-xs font-medium text-ink-muted hover:text-ink"
              >
                Open Full Settings →
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-border-subtle bg-canvas px-4 py-2 text-xs font-medium text-ink-muted hover:text-ink"
              >
                Close
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
