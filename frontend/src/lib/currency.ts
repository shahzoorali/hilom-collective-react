/**
 * Viewer currency: visitors outside the Philippines see prices in USD.
 *
 * Display only. Every charge still goes to PayMongo in PHP — the ledger,
 * splits and payouts are all peso-denominated, and PayMongo settles in PHP.
 * A card issued abroad is charged the peso amount and the issuer converts it,
 * so the USD figure is an approximation and checkout says so.
 *
 * Location is inferred from the browser's time zone (no IP lookup): only
 * `Asia/Manila` means the Philippines. A visitor can override it with the
 * toggle, which is remembered in localStorage.
 *
 * **Exchange rate.** Fetched from open.er-api.com (free, no key, refreshed
 * once a day upstream) and cached in localStorage for 24 hours, so a visitor
 * makes at most one request a day. Until it arrives, or if it fails, the last
 * cached rate is used, then FALLBACK_PHP_PER_USD. The host must stay in the
 * CSP `connect-src` (customHttp.yml).
 */
import { useSyncExternalStore } from 'react';

export type ViewerCurrency = 'PHP' | 'USD';

/** Used only when no rate has ever been fetched. VITE_PHP_PER_USD overrides it. */
const FALLBACK_PHP_PER_USD = Number(import.meta.env.VITE_PHP_PER_USD) || 58;
const RATE_URL = 'https://open.er-api.com/v6/latest/USD';
const RATE_TTL_MS = 24 * 60 * 60 * 1000;

const CURRENCY_KEY = 'hilom.viewerCurrency';
const RATE_KEY = 'hilom.phpPerUsd';

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage blocked */
  }
}
function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function detect(): ViewerCurrency {
  const saved = load(CURRENCY_KEY);
  if (saved === 'PHP' || saved === 'USD') return saved;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz === 'Asia/Manila') return 'PHP';
    if (tz) return 'USD';
  } catch {
    /* fall through */
  }
  return 'PHP';
}

interface CachedRate {
  rate: number;
  fetchedAt: number;
}

function cachedRate(): CachedRate | null {
  try {
    const parsed = JSON.parse(load(RATE_KEY) ?? 'null') as CachedRate | null;
    if (parsed && Number.isFinite(parsed.rate) && parsed.rate > 0) return parsed;
  } catch {
    /* bad JSON */
  }
  return null;
}

const isBrowser = typeof window !== 'undefined';
let current: ViewerCurrency = isBrowser ? detect() : 'PHP';
let rate: number = (isBrowser && cachedRate()?.rate) || FALLBACK_PHP_PER_USD;
let snapshot = `${current}|${rate}`;
const refreshSnapshot = () => {
  snapshot = `${current}|${rate}`;
};

let inFlight: Promise<void> | null = null;

/** Refreshes the rate if the cached one is older than a day. Safe to call often. */
export function ensureFreshRate(): Promise<void> {
  if (!isBrowser) return Promise.resolve();
  const cached = cachedRate();
  if (cached && Date.now() - cached.fetchedAt < RATE_TTL_MS) return Promise.resolve();
  inFlight ??= fetch(RATE_URL)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((body: { result?: string; rates?: Record<string, number> }) => {
      const php = body.rates?.PHP;
      // Sanity bounds: a garbage value must never reprice the whole site.
      if (body.result !== 'success' || !php || php < 20 || php > 200) throw new Error('bad rate');
      store(RATE_KEY, JSON.stringify({ rate: php, fetchedAt: Date.now() } satisfies CachedRate));
      rate = php;
      refreshSnapshot();
      notify();
    })
    .catch((err) => console.warn('[currency] rate fetch failed; using cached/fallback', err))
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

if (isBrowser) void ensureFreshRate();

export function getViewerCurrency(): ViewerCurrency {
  return current;
}

/** Pesos per US dollar currently in use. */
export function phpPerUsd(): number {
  return rate;
}

export function setViewerCurrency(next: ViewerCurrency): void {
  current = next;
  store(CURRENCY_KEY, next);
  refreshSnapshot();
  notify();
}

/**
 * Subscribes the calling component to currency and rate changes. Any component
 * that renders viewerPrice/viewerMoney should call it (or sit under one that
 * does), so a toggle or a fresh rate re-renders the prices.
 */
export function useViewerCurrency(): ViewerCurrency {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => snapshot,
    () => 'PHP|0',
  );
  return snap.split('|')[0] as ViewerCurrency;
}

/** True when the given amount will be shown converted to USD. */
export function showsUsd(currency = 'PHP'): boolean {
  return current === 'USD' && currency === 'PHP';
}

/** Centavos → US cents at the current rate. */
export function centavosToUsdCents(centavos: number): number {
  return Math.round(centavos / rate);
}

/** US dollars (as typed) → centavos at the current rate. */
export function usdToCentavos(dollars: number): number {
  return Math.round(dollars * rate * 100);
}

export function formatUsdCents(cents: number, trimZeroCents = false): string {
  const out = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', currencyDisplay: 'code' })
    .format(cents / 100)
    .replace(/^USD\s?/, 'US$');
  return trimZeroCents ? out.replace(/\.00$/, '') : out;
}

function php(centavos: number, currency: string): string {
  return new Intl.NumberFormat('en-PH', { style: 'currency', currency }).format(centavos / 100);
}

/** Like Layout's `money()`, in the viewer's currency. */
export function viewerMoney(centavos: number, currency = 'PHP'): string {
  return showsUsd(currency) ? formatUsdCents(centavosToUsdCents(centavos)) : php(centavos, currency);
}

/** Like Layout's `displayPrice()` (".00" trimmed), in the viewer's currency. */
export function viewerPrice(centavos: number, currency = 'PHP'): string {
  return showsUsd(currency)
    ? formatUsdCents(centavosToUsdCents(centavos), true)
    : php(centavos, currency).replace(/\.00$/, '');
}

/** Always the real charged amount, for the "charged as" note. */
export function chargedMoney(centavos: number, currency = 'PHP'): string {
  return php(centavos, currency);
}

/**
 * For payment buttons: in USD mode both figures, so the peso amount on
 * PayMongo's page is no surprise — "US$10.74 (₱688.00)". Otherwise as money().
 */
export function payButtonMoney(centavos: number, currency = 'PHP'): string {
  return showsUsd(currency) ? `${viewerMoney(centavos, currency)} (${php(centavos, currency)})` : php(centavos, currency);
}
