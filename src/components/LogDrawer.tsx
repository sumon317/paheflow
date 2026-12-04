import { Copy, Trash2, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { LogEntry } from '../types.ts';

interface LogDrawerProps {
  open: boolean;
  logs: LogEntry[];
  onClose: () => void;
  onClearLogs: () => Promise<void>;
}

const LEVELS = ['all', 'info', 'warn', 'error', 'debug'] as const;

export function LogDrawer({ open, logs, onClose, onClearLogs }: LogDrawerProps) {
  const [levelFilter, setLevelFilter] = useState<(typeof LEVELS)[number]>('all');
  const [follow, setFollow] = useState(true);
  const listRef = useRef<HTMLDivElement | null>(null);

  const visibleLogs = useMemo(() => {
    if (levelFilter === 'all') return logs;
    return logs.filter((l) => l.level.toLowerCase() === levelFilter);
  }, [logs, levelFilter]);

  useEffect(() => {
    if (open && follow && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [open, follow, visibleLogs.length]);

  const formatTime = (ts: number) => {
    const d = new Date(ts * 1000);
    return d.toLocaleTimeString([], { hour12: false });
  };

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
          />

          <motion.aside
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 flex h-full w-full max-w-xl flex-col border-l border-border-subtle bg-surface shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-4">
              <div>
                <h2 className="font-display text-base font-semibold text-ink">Activity Log</h2>
                <p className="text-xs text-ink-faint tabular-nums">
                  {visibleLogs.length} event{visibleLogs.length === 1 ? '' : 's'}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const text = visibleLogs
                      .map((l) => `[${formatTime(l.time)}] [${l.level.toUpperCase()}] ${l.text}`)
                      .join('\n');
                    void navigator.clipboard?.writeText(text);
                    toast.success('Copied activity log');
                  }}
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-border-subtle bg-surface-elevated px-2.5 text-xs font-medium text-ink-muted hover:text-ink"
                >
                  <Copy className="h-3.5 w-3.5" />
                  Copy
                </button>
                <button
                  type="button"
                  onClick={() => void onClearLogs()}
                  className="inline-flex h-8 items-center gap-1 rounded-md border border-border-subtle bg-surface-elevated px-2.5 text-xs font-medium text-ink-muted hover:text-err"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close activity log"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border-subtle bg-surface-elevated text-ink-muted hover:text-ink"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-5 py-2.5">
              <div className="flex items-center gap-1">
                {LEVELS.map((lv) => (
                  <button
                    key={lv}
                    type="button"
                    onClick={() => setLevelFilter(lv)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors ${
                      levelFilter === lv
                        ? 'bg-surface-elevated text-ink'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    {lv}
                  </button>
                ))}
              </div>
              <label className="inline-flex items-center gap-1.5 text-xs text-ink-muted">
                <input
                  type="checkbox"
                  checked={follow}
                  onChange={(e) => setFollow(e.target.checked)}
                  className="h-3.5 w-3.5 accent-accent"
                />
                Follow
              </label>
            </div>

            <div
              ref={listRef}
              className="flex-1 space-y-1 overflow-y-auto bg-canvas p-4 font-mono text-xs"
            >
              {visibleLogs.length === 0 ? (
                <p className="py-10 text-center text-ink-faint">No log events recorded yet.</p>
              ) : (
                visibleLogs.map((entry) => {
                  const color =
                    entry.level === 'error'
                      ? 'text-err'
                      : entry.level === 'warn'
                        ? 'text-warn'
                        : entry.level === 'debug'
                          ? 'text-ink-faint'
                          : 'text-ink-muted';
                  return (
                    <div key={entry.seq} className="flex gap-2.5 leading-relaxed">
                      <span className="shrink-0 text-ink-faint tabular-nums">
                        {formatTime(entry.time)}
                      </span>
                      <span className={`break-all ${color}`}>{entry.text}</span>
                    </div>
                  );
                })
              )}
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}
