import type { Meta, WebFeatures } from '../net/api';

/** Defaults of docs/http-api-v1.md §4.1; older servers send none of these fields. */
export const DEFAULT_FEATURES: Readonly<WebFeatures> = Object.freeze({
  globalSearch: true, themeToggle: true, localeToggle: true, altitude: false, stats: true, coordsCopy: true,
  players: true, markers: true, healthMonitor: false, healthShowRegions: true, explorer: false,
});

/** Module switches from `/meta`: missing or malformed entries keep their default; health needs `healthEnabled`. */
export function resolveFeatures(meta: Pick<Meta, 'features' | 'healthEnabled'>): WebFeatures {
  const out: WebFeatures = { ...DEFAULT_FEATURES }, sent = meta.features;
  if (sent !== null && typeof sent === 'object') {
    for (const key of Object.keys(out) as (keyof WebFeatures)[]) {
      const value: unknown = sent[key];
      if (typeof value === 'boolean') out[key] = value;
    }
  }
  out.healthMonitor = meta.healthEnabled === true;
  return out;
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** `localStorage`, or null where it is unavailable (blocked storage, private mode). */
export function localStore(): Store | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
export function readStored(store: Store | null, key: string): string | null {
  try { return store?.getItem(key) ?? null; } catch { return null; }
}
export function writeStored(store: Store | null, key: string, value: string): void {
  try { store?.setItem(key, value); } catch { /* this visit only */ }
}

/**
 * A viewer setting that can come from the page URL or from an earlier manual choice, in that order.
 * Choosing by hand is remembered and also ends the URL override, so the toggle always has an effect.
 */
export class Preference<T extends string> {
  private url: T | null;
  private saved: T | null;

  constructor(readonly param: string, private readonly key: string, parse: (value: unknown) => T | null, search: string,
    private readonly store: Store | null = localStore()) {
    this.url = parse(new URLSearchParams(search).get(param));
    this.saved = parse(readStored(store, key));
  }

  get explicit(): T | null { return this.url ?? this.saved; }

  /** Still in force from the page URL: kept in the address bar so a reload or an embed stays the same. */
  get override(): T | null { return this.url; }

  choose(value: T): void {
    this.url = null; this.saved = value;
    writeStored(this.store, this.key, value);
  }
}
