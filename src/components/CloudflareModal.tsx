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
import { apiPost } from '../lib/api.ts';
import type { PublicConfig } from '../types.ts';

interface AndroidBridgeLike {
  openGeckoViewSolver?: () => void;
  openCloudflareSolver?: () => void;
}

interface DesktopBridgeLike {
  platform?: string;
  openVerificationWindow?: () => Promise<{ opened?: boolean }>;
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
  const hasAndroidInAppSolver =
    typeof getAndroidBridge()?.openGeckoViewSolver === 'function' ||
    typeof getAndroidBridge()?.openCloudflareSolver === 'function';
  const hasDesktopInAppSolver =
    typeof getDesktopBridge()?.openVerificationWindow === 'function';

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
        await finishVerification(res.source || 'Browser');
      } else {
        setPhase('error');
        setStatusMessage(
          res.error || 'No cf_clearance cookie found. Open animepahe.pw in your browser first.',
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
      void finishVerification('In-App Verification');
    };
    window.addEventListener('animepahe-cookie-synced', onSynced);
    return () => {
      window.removeEventListener('animepahe-cookie-synced', onSynced);
    };
  }, [open, stopPolling, finishVerification]);

  const handleOpenDesktopWindow = async () => {
    const desktopBridge = getDesktopBridge();
    if (!desktopBridge || typeof desktopBridge.openVerificationWindow !== 'function') return;
    stopPolling();
    setPhase('solving');
    setLaunchedExternally(true);
    pollStartedAtRef.current = Date.now();
    pollAttemptsRef.current = 0;
    setStatusMessage(
      'Opened built-in verification window inside PaheFlow. Complete the human check to auto-detect cf_clearance (or use Solve in Firefox if preferred).',
    );
    try {
      await desktopBridge.openVerificationWindow();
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
              await finishVerification(res.source || 'In-App Verification');
              return;
            }
          } catch {
            // Keep polling until verification finishes
          }
          if (pollAttemptsRef.current >= 90) {
            stopPolling();
          }
        })();
      }, 1500);
    } catch (err) {
      setPhase('error');
      setStatusMessage(
        err instanceof Error ? err.message : 'Could not open built-in verification window.',
      );
    }
  };

  const handleSolveCloudflare = async () => {
    const androidBridge = getAndroidBridge();
    const launchInApp =
      androidBridge?.openGeckoViewSolver ?? androidBridge?.openCloudflareSolver;
    if (androidBridge && typeof launchInApp === 'function') {
      // Launch the built-in Android GeckoView (Firefox engine) verification sheet — never redirect to an external app.
      setPhase('solving');
      setStatusMessage(
        'Opening built-in Firefox (GeckoView) verification page inside PaheFlow. Complete the human check to auto-detect cf_clearance…',
      );
      launchInApp.call(androidBridge);
      return;
    }

    stopPolling();
    setPhase('solving');
    pollStartedAtRef.current = Date.now();
    pollAttemptsRef.current = 0;

    try {
      const openRes = await apiPost<OpenCfPageResponse>('/api/open-cf-page', {});
      if (openRes.launched) {
        setLaunchedExternally(true);
        setStatusMessage(
          `Opened animepahe.pw in ${openRes.browser || 'your browser'}. Complete the human check — PaheFlow is auto-detecting your cookie…`,
        );
      } else {
        setLaunchedExternally(false);
        setStatusMessage(
          'Open animepahe.pw using the link below, complete the check, then wait for auto-sync or paste the cf_clearance cookie below.',
        );
      }
    } catch {
      setLaunchedExternally(false);
      setStatusMessage(
        'Open animepahe.pw using the link below, complete the human check, and paste or auto-detect your cf_clearance cookie.',
      );
    }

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
            const verified = await finishVerification(res.source || 'Browser');
            if (!verified) {
              setPhase('error');
            }
            return;
          }
        } catch {
          // Keep polling until timeout
        }

        if (pollAttemptsRef.current >= 60) {
          stopPolling();
          setPhase('error');
          setStatusMessage(
            'Timed out waiting for automatic cookie detection. Complete the check and paste cf_clearance below, or click Solve Cloudflare again.',
          );
        }
      })();
    }, 1250);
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
                    {hasAndroidInAppSolver
                      ? 'In-App Firefox Verification'
                      : hasDesktopInAppSolver
                        ? 'In-App & Firefox Verification'
                        : 'Firefox Verification'}
                  </h3>
                  <p className="text-xs text-ink-muted">
                    {hasAndroidInAppSolver ? (
                      <>
                        Opens animepahe.pw inside PaheFlow&apos;s built-in Firefox (GeckoView)
                        engine without leaving the app. Complete the human check and{' '}
                        <code className="font-mono text-ink">cf_clearance</code> is captured
                        automatically.
                      </>
                    ) : hasDesktopInAppSolver ? (
                      <>
                        Open the built-in verification window inside PaheFlow or verify in Firefox —
                        PaheFlow automatically captures{' '}
                        <code className="font-mono text-ink">cf_clearance</code> once you finish
                        the human check.
                      </>
                    ) : (
                      <>
                        AnimePahe requires Firefox (not Chromium). Open animepahe.pw in Firefox,
                        complete the human check, and PaheFlow will auto-detect{' '}
                        <code className="font-mono text-ink">cf_clearance</code>.
                      </>
                    )}
                  </p>
                </div>
              </div>

              <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
                {hasDesktopInAppSolver && (
                  <button
                    type="button"
                    disabled={phase === 'verifying' || detecting}
                    onClick={() => void handleOpenDesktopWindow()}
                    className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-hover disabled:opacity-60"
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    In-App Verification Window
                  </button>
                )}

                <button
                  type="button"
                  disabled={phase === 'solving' || phase === 'verifying' || detecting}
                  onClick={() => void handleSolveCloudflare()}
                  className={
                    hasDesktopInAppSolver
                      ? 'inline-flex items-center gap-2 rounded-lg border border-border-strong bg-surface px-3.5 py-2 text-xs font-semibold text-ink transition-colors hover:border-accent disabled:opacity-60'
                      : 'inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-on-accent transition-colors hover:bg-accent-hover disabled:opacity-60'
                  }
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
                      : hasDesktopInAppSolver
                        ? 'Solve in Firefox'
                        : 'Solve Cloudflare'}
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
