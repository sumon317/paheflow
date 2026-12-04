import Hls from 'hls.js';
import {
  Copy,
  FastForward,
  Loader2,
  RefreshCw,
  Shield,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import stageBackdropImg from '../assets/images/cinema_stage_backdrop_1796389868657.jpg';
import { apiPost, getAppToken } from '../lib/api.ts';
import type { ResolvedStream } from '../types.ts';

export interface StreamTarget {
  slug: string;
  title: string;
  episode: string;
  session?: string;
  resolution?: string;
  audio?: string;
  allEpisodes?: Array<{ episode: string; session?: string }>;
}

interface StreamPlayerModalProps {
  target: StreamTarget | null;
  onClose: () => void;
  onNavigateEpisode: (episode: string, session?: string) => void;
  onOpenCfModal: () => void;
}

export function StreamPlayerModal({
  target,
  onClose,
  onNavigateEpisode,
  onOpenCfModal,
}: StreamPlayerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const activeStreamIdRef = useRef<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; cfChallenge?: boolean } | null>(null);
  const [resolved, setResolved] = useState<ResolvedStream | null>(null);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [selectedVariant, setSelectedVariant] = useState('');

  const cleanupPlayer = () => {
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
    if (activeStreamIdRef.current) {
      const id = activeStreamIdRef.current;
      activeStreamIdRef.current = null;
      void apiPost('/api/stream/close', { streamId: id }).catch(() => {});
    }
  };

  const resolveStream = async (t: StreamTarget, overrideRes?: string, overrideAudio?: string) => {
    cleanupPlayer();
    setLoading(true);
    setError(null);
    setResolved(null);

    try {
      const data = await apiPost<ResolvedStream>('/api/stream/resolve', {
        slug: t.slug,
        title: t.title,
        episode: t.episode,
        session: t.session || undefined,
        resolution: overrideRes ?? t.resolution ?? undefined,
        audio: overrideAudio ?? t.audio ?? undefined,
      });

      activeStreamIdRef.current = data.streamId;
      setResolved(data);
      setSelectedVariant(`${data.resolution}|${data.audio}`);

      const playlistFullUrl = `${data.playlistUrl}?token=${encodeURIComponent(getAppToken())}`;
      const video = videoRef.current;
      if (video) {
        if (Hls.isSupported()) {
          const hls = new Hls({ autoStartLoad: true, enableWorker: true });
          hlsRef.current = hls;
          hls.loadSource(playlistFullUrl);
          hls.attachMedia(video);
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            video.playbackRate = playbackRate;
            void video.play().catch(() => {});
          });
          hls.on(Hls.Events.ERROR, (_ev, errData) => {
            if (errData.fatal) {
              setError({ message: `Playback error: ${errData.details}` });
            }
          });
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = playlistFullUrl;
          video.playbackRate = playbackRate;
          void video.play().catch(() => {});
        } else {
          setError({ message: 'This browser does not support HLS playback.' });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const cf =
        msg.toLowerCase().includes('cloudflare') ||
        msg.toLowerCase().includes('403') ||
        msg.toLowerCase().includes('cf_clearance');
      setError({ message: msg, cfChallenge: cf });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!target) {
      cleanupPlayer();
      return;
    }
    void resolveStream(target);
    return () => {
      cleanupPlayer();
    };
  }, [target?.slug, target?.episode, target?.session]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, onClose]);

  const epList = target?.allEpisodes || [];
  const currentIdx = target ? epList.findIndex((e) => e.episode === target.episode) : -1;
  const prevEp = currentIdx > 0 ? epList[currentIdx - 1] : null;
  const nextEp = currentIdx >= 0 && currentIdx < epList.length - 1 ? epList[currentIdx + 1] : null;

  const copyHlsUrl = () => {
    if (!resolved) return;
    const full = `${window.location.origin}${resolved.playlistUrl}?token=${encodeURIComponent(getAppToken())}`;
    void navigator.clipboard?.writeText(full);
    toast.success('Copied local HLS playlist URL');
  };

  return (
    <AnimatePresence>
      {target && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 backdrop-blur-md sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label="Anime stream player"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.98, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 8 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="flex w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-border-subtle bg-surface shadow-2xl"
          >
            {/* Player Top Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
              <div className="min-w-0">
                <h2 className="truncate font-display text-base font-semibold text-ink">
                  {target.title}
                </h2>
                <p className="text-xs text-ink-muted tabular-nums">
                  Episode {target.episode}
                  {resolved && (
                    <>
                      <span className="mx-1.5 opacity-50">·</span>
                      {resolved.resolution}p · {resolved.audio === 'eng' ? 'Dub' : 'Sub'}
                      {resolved.filesize ? ` · ${resolved.filesize}` : ''}
                    </>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {resolved && resolved.variants.length > 0 && (
                  <select
                    aria-label="Stream quality"
                    value={selectedVariant}
                    onChange={(e) => {
                      const [res, aud] = e.target.value.split('|');
                      setSelectedVariant(e.target.value);
                      void resolveStream(target, res, aud);
                    }}
                    className="h-8 rounded-md border border-border-subtle bg-canvas px-2.5 text-xs text-ink focus:border-accent focus:outline-none"
                  >
                    {resolved.variants.map((v, i) => (
                      <option key={`${v.resolution}-${v.audio}-${i}`} value={`${v.resolution}|${v.audio}`}>
                        {v.resolution}p · {v.audio === 'eng' ? 'Dub' : 'Sub'}
                        {v.filesize ? ` (${v.filesize})` : ''}
                      </option>
                    ))}
                  </select>
                )}

                <select
                  aria-label="Playback speed"
                  value={String(playbackRate)}
                  onChange={(e) => setPlaybackRate(Number(e.target.value))}
                  className="h-8 rounded-md border border-border-subtle bg-canvas px-2 text-xs font-mono text-ink focus:border-accent focus:outline-none"
                >
                  {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => (
                    <option key={r} value={String(r)}>
                      {r}x
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  disabled={!resolved}
                  onClick={copyHlsUrl}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-2.5 text-xs font-medium text-ink hover:border-border-strong disabled:opacity-40"
                >
                  <Copy className="h-3.5 w-3.5" />
                  Copy URL
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close stream player"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border-subtle bg-surface-elevated text-ink-muted hover:text-ink"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Video Stage */}
            <div className="relative aspect-video w-full bg-black">
              <video
                ref={videoRef}
                controls
                playsInline
                preload="auto"
                className="h-full w-full"
              />

              {loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 text-white">
                  <img
                    src={stageBackdropImg}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="absolute inset-0 h-full w-full object-cover opacity-30"
                  />
                  <Loader2 className="relative z-10 h-7 w-7 animate-spin text-accent" />
                  <p className="relative z-10 text-sm font-medium">
                    Resolving HLS stream from AnimePahe…
                  </p>
                </div>
              )}

              {error && !loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/85 p-6 text-center text-white">
                  <img
                    src={stageBackdropImg}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="absolute inset-0 h-full w-full object-cover opacity-20"
                  />
                  <div className="relative z-10 max-w-md space-y-2">
                    <h3 className="font-display text-lg font-semibold">Unable to play stream</h3>
                    <p className="text-xs text-white/75">{error.message}</p>
                  </div>
                  <div className="relative z-10 flex flex-wrap items-center justify-center gap-2">
                    {error.cfChallenge && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenCfModal();
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-on-accent hover:bg-accent-hover"
                      >
                        <Shield className="h-3.5 w-3.5" />
                        Configure Cloudflare
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void resolveStream(target)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 bg-white/10 px-4 py-2 text-xs font-medium text-white hover:bg-white/20"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Retry
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Player Footer */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle px-5 py-3">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!prevEp}
                  onClick={() => prevEp && onNavigateEpisode(prevEp.episode, prevEp.session)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink hover:border-border-strong disabled:opacity-40"
                >
                  <SkipBack className="h-3.5 w-3.5" />
                  Prev Ep
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (videoRef.current) videoRef.current.currentTime += 85;
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink hover:border-border-strong"
                >
                  <FastForward className="h-3.5 w-3.5" />
                  +85s OP
                </button>
                <button
                  type="button"
                  disabled={!nextEp}
                  onClick={() => nextEp && onNavigateEpisode(nextEp.episode, nextEp.session)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink hover:border-border-strong disabled:opacity-40"
                >
                  Next Ep
                  <SkipForward className="h-3.5 w-3.5" />
                </button>
              </div>
              <span className="text-xs text-ink-faint">Local proxied HLS stream</span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
