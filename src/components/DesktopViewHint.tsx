'use client';

import React, { useEffect, useState } from 'react';
import { Monitor, X } from 'lucide-react';

const STORAGE_KEY = 'pbm-desktop-hint-dismissed';

function readDismissed(): boolean {
  // Storage can throw (Safari with storage blocked, some in-app browsers).
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Small, non-blocking note shown only below the lg breakpoint: every metric is available on a
 * phone, but the wide tables and the map read best on a computer. Dismissal is remembered.
 */
export default function DesktopViewHint({ className = '' }: { className?: string }) {
  // Hidden until mounted so the server render and the dismissed state never disagree.
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(!readDismissed());
  }, []);

  if (!visible) return null;

  const dismiss = () => {
    setVisible(false);
    try {
      window.localStorage.setItem(STORAGE_KEY, '1');
    } catch {
      // Not persisted; the note simply returns on the next visit.
    }
  };

  return (
    <div
      role="note"
      className={`mb-3 flex items-start gap-2 rounded-lg border border-slate-200 bg-white/70 py-1.5 pl-3 pr-1 text-xs leading-5 text-slate-500 lg:hidden ${className}`}
    >
      <Monitor className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      <p className="flex-1 py-0.5">
        Najbardziej szczegółowy widok raportu (szerokie tabele, mapa) jest dostępny na komputerze. Tabele można
        przewijać w bok.
      </p>
      <button
        type="button"
        onClick={dismiss}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-slate-400 active:bg-slate-100"
        aria-label="Zamknij komunikat"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
