import { Copy, Film, FolderOpen, Play, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { apiGet, apiPost } from '../lib/api.ts';
import type { HistoryEntry } from '../types.ts';

const getAndroidBridge = () =>
  (window as unknown as { AndroidBridge?: { openFile?: (path?: string) => void } }).AndroidBridge;

export function HistoryView() {
  const [items, setItems] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<HistoryEntry | null>(null);
  const isAndroid =
    typeof getAndroidBridge()?.openFile === 'function';

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<{ items: HistoryEntry[] }>('/api/history');
      setItems(res.items || []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load history');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openFile = async (entry: HistoryEntry) => {
    const bridge = getAndroidBridge();
    if (bridge && typeof bridge.openFile === 'function') {
      bridge.openFile(entry.path);
      setSelected(null);
      return;
    }
    try {
      await apiPost('/api/history/open', { path: entry.path, mode: 'file' });
      setSelected(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not open the file');
    }
  };

  const openFolder = async (entry: HistoryEntry) => {
    try {
      await apiPost('/api/history/open', { path: entry.path, mode: 'folder' });
      setSelected(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not open the folder');
    }
  };

  const copyPath = async (entry: HistoryEntry) => {
    try {
      await navigator.clipboard.writeText(entry.path);
      toast.success('Path copied');
    } catch {
      toast.error('Clipboard is not available');
    }
  };

  const clearAll = async () => {
    if (!window.confirm('Clear the whole download history?')) return;
    try {
      await apiPost('/api/history/clear', {});
      setItems([]);
      toast.success('History cleared');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to clear history');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-semibold text-ink">Download history</h2>
          <p className="text-xs text-ink-muted">
            {items.length} item{items.length === 1 ? '' : 's'} &middot; tap one to open it
          </p>
        </div>
        <button
          type="button"
          onClick={() => void clearAll()}
          disabled={items.length === 0}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-ink-muted transition-colors hover:border-border-strong hover:text-ink disabled:opacity-50"
        >
          <Trash2 className="h-3.5 w-3.5" />
          Clear
        </button>
      </div>

      {loading ? (
        <p className="text-sm text-ink-muted">Loading history…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-ink-muted">
          Nothing here yet. Completed downloads will show up with the folder they were saved to.
        </p>
      ) : (
        <ul className="space-y-2">
          {items.map((entry) => (
            <li key={`${entry.path}-${entry.timestamp}`}>
              <button
                type="button"
                onClick={() => setSelected(entry)}
                className="w-full rounded-xl border border-border-subtle bg-surface p-3 text-left transition-colors hover:border-border-strong"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Film className="h-4 w-4 shrink-0 text-ink-muted" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-ink">
                        {entry.title}
                        {entry.episode ? ` · ${entry.episode}` : ''}
                      </p>
                      <p className="truncate font-mono text-[11px] text-ink-muted">{entry.path}</p>
                    </div>
                  </div>
                  <div className="shrink-0 text-right text-[11px] text-ink-muted">
                    <p className="tabular-nums">{entry.sizeText}</p>
                    <p className="tabular-nums">{entry.timestampText}</p>
                  </div>
                </div>
                {!entry.exists && (
                  <p className="mt-1 text-[11px] text-warn">File is no longer on disk</p>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 sm:items-center"
          onClick={() => setSelected(null)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-border-subtle bg-surface-elevated p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="truncate text-sm font-semibold text-ink">
              {selected.title}
              {selected.episode ? ` · ${selected.episode}` : ''}
            </p>
            <p className="mt-1 break-all font-mono text-[11px] text-ink-muted">{selected.path}</p>

            <div className="mt-4 grid gap-2">
              <button
                type="button"
                onClick={() => void openFile(selected)}
                disabled={!selected.exists}
                className="inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm font-semibold text-on-accent transition-colors hover:bg-accent-hover disabled:opacity-50"
              >
                <Play className="h-4 w-4" />
                Open file
              </button>
              {!isAndroid && (
                <button
                  type="button"
                  onClick={() => void openFolder(selected)}
                  className="inline-flex items-center gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-sm font-medium text-ink transition-colors hover:border-border-strong"
                >
                  <FolderOpen className="h-4 w-4" />
                  Open containing folder
                </button>
              )}
              <button
                type="button"
                onClick={() => void copyPath(selected)}
                className="inline-flex items-center gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-sm font-medium text-ink transition-colors hover:border-border-strong"
              >
                <Copy className="h-4 w-4" />
                Copy path
              </button>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="rounded-lg px-3 py-2 text-sm font-medium text-ink-muted transition-colors hover:text-ink"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
