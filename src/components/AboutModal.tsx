import { Download, Globe, Info, Laptop, ShieldCheck, X } from 'lucide-react';
import { useEffect } from 'react';

const PC_DOWNLOAD_URL = 'https://github.com/sumon317/paheflow/releases/latest';
const WEBSITE_URL = 'https://sumon317.github.io/paheflow/';
const REPO_URL = 'https://github.com/sumon317/paheflow';

declare const __APP_VERSION__: string;
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

export function PcDownloadCard() {
  return (
    <a
      href={PC_DOWNLOAD_URL}
      target="_blank"
      rel="noreferrer"
      className="block rounded-lg border border-accent/30 bg-accent/10 p-3 transition-colors hover:border-accent/60 hover:bg-accent/15"
    >
      <div className="flex items-center gap-2 text-xs font-semibold text-ink">
        <Laptop className="h-3.5 w-3.5 text-accent" />
        PaheFlow for PC
      </div>
      <p className="mt-1 text-[11px] leading-snug text-ink-muted">
        Native app for Windows &amp; Linux. Faster downloads on a bigger screen.
      </p>
      <span className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-accent">
        Download
        <Download className="h-3 w-3" />
      </span>
    </a>
  );
}

interface AboutModalProps {
  open: boolean;
  onClose: () => void;
}

export function AboutModal({ open, onClose }: AboutModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const links = [
    { label: 'Website', href: WEBSITE_URL, icon: Globe },
    { label: 'Source code', href: REPO_URL, icon: Info },
    { label: 'Releases', href: PC_DOWNLOAD_URL, icon: Download },
  ];

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="About PaheFlow"
    >
      <button
        type="button"
        aria-label="Close about dialog"
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-xs"
      />
      <div className="relative w-full max-w-md overflow-hidden rounded-2xl border border-border-strong bg-surface p-6 shadow-2xl">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute right-4 top-4 rounded-md p-1.5 text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex items-center gap-3">
          <img
            src="/static/icon.svg"
            alt="PaheFlow logo"
            className="h-12 w-12 rounded-xl"
            referrerPolicy="no-referrer"
          />
          <div>
            <h2 className="font-display text-lg font-bold tracking-tight text-ink">PaheFlow</h2>
            <p className="font-mono text-xs text-ink-muted tabular-nums">v{APP_VERSION}</p>
          </div>
        </div>

        <p className="mt-4 text-sm leading-relaxed text-ink-muted">
          Fast, lightweight AnimePahe stream extractor and concurrent downloader for Android,
          Windows and Linux.
        </p>

        <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] text-ink-faint">
          <span className="rounded-md border border-border-subtle px-2 py-0.5">Rust</span>
          <span className="rounded-md border border-border-subtle px-2 py-0.5">Tauri v2</span>
          <span className="rounded-md border border-border-subtle px-2 py-0.5">React 19</span>
        </div>

        <div className="mt-5 grid grid-cols-3 gap-2">
          {links.map((link) => {
            const Icon = link.icon;
            return (
              <a
                key={link.label}
                href={link.href}
                target="_blank"
                rel="noreferrer"
                className="flex flex-col items-center gap-1.5 rounded-lg border border-border-subtle bg-canvas px-2 py-3 text-center text-[11px] font-medium text-ink-muted transition-colors hover:border-border-strong hover:text-ink"
              >
                <Icon className="h-4 w-4" />
                {link.label}
              </a>
            );
          })}
        </div>

        <div className="mt-5 flex items-center gap-2 rounded-lg border border-border-subtle bg-canvas px-3 py-2 text-[11px] text-ink-muted">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-ok" />
          Licensed under GPL-3.0. Not affiliated with AnimePahe.
        </div>
      </div>
    </div>
  );
}
