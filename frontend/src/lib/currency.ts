/**
 * Viewer currency: visitors outside the Philippines see prices in USD.
 *
 * Display only. Every charge still goes to PayMongo in PHP — the ledger,
 * splits and payouts are all peso-denominated, and PayMongo settles in PHP.
 * A card issued abroad is charged the peso amount and the issuer converts it,
 * so the USD figure is an approximation and checkout says so.
 *
 * Location is inferred from the browser's time zone (no IP lookup, no third
 * party): `Asia/Manila` means the Philippines. A visitor can override it with
 * the toggle, which is remembered in localStorage.
 */
import { useSyncExternalStore } from 'react';

export type ViewerCurrency = 'PHP' | 'USD';

/** Pesos per US dollar. Set VITE_PHP_PER_USD at build time to update it. */
export const PHP_PER_USD = Number(import.meta.env.VITE_PHP_PER_USD) || 58;

const STORAGE_KEY = 'hilom.viewerCurrency';
const listeners = new Set<() => void>();

function detect(): ViewerCurrency {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'PHP' || saved === 'USD') return saved;
  } catch {
    /* storage blocked */
  }
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz === 'Asia/Manila') return 'PHP';
    if (tz) return 'USD';
  } catch {
    /* fall through */
  }
  return 'PHP';
}

let current: ViewerCurrency = typeof window === 'undefined' ? 'PHP' : detect();

export function getViewerCurrency(): ViewerCurrency {
  return current;
}

export function setViewerCurrency(next: ViewerCurrency): void {
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l());
}

export function useViewerCurrency(): ViewerCurrency {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getViewerCurrency,
    () => 'PHP' as ViewerCurrency,
  );
}

/** True when the given amount will be shown converted to USD. */
export function showsUsd(currency = 'PHP'): boolean {
  return current === 'USD' && currency === 'PHP';
}

function usd(centavos: number, trimZeroCents: boolean): string {
  const dollars = centavos / 100 / PHP_PER_USD;
  const s = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'code',
  }).format(dollars);
  // "USD 43.10" -> "US$43.10"
  const out = s.replace(/^USD\s?/, 'US$');
  return trimZeroCents ? out.replace(/\.00$/, '') : out;
}

function php(centavos: number, currency: string): string {
  return new Intl.NumberFormat('en-PH', { style: 'currency', currency }).format(centavos / 100);
}

/** Like Layout's `money()`, in the viewer's currency. */
export function viewerMoney(centavos: number, currency = 'PHP'): string {
  return showsUsd(currency) ? usd(centavos, false) : php(centavos, currency);
}

/** Like Layout's `displayPrice()` (".00" trimmed), in the viewer's currency. */
export function viewerPrice(centavos: number, currency = 'PHP'): string {
  return showsUsd(currency) ? usd(centavos, true) : php(centavos, currency).replace(/\.00$/, '');
}

/** Always the real charged amount, for the "charged as" note. */
export function chargedMoney(centavos: number, currency = 'PHP'): string {
  return php(centavos, currency);
}
