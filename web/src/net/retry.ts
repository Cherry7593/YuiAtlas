/**
 * Self-healing retries for the first-screen GETs (`/meta`, `baked.json`, atlas pages). A blip while the page
 * opens used to end in a dead map that only a manual reload fixed: the WebSocket and the 30 s refresh that would
 * have recovered it start only after the first load.
 *
 * - Transient failures (no network, 408/425/429, any 5xx) are retried with capped exponential back-off and
 *   jitter; everything else (4xx, a body that is not the expected format, a cancel) is permanent and thrown at once.
 * - While the browser reports being offline no attempt is burnt: the next try waits for the `online` event,
 *   which also cuts a pending back-off short.
 * - One call is one sequential loop: there is never more than one attempt in flight, and the caller continues
 *   exactly once, so nothing downstream (socket, timers) can be started twice.
 */
import { HttpError } from './api';

/** First back-off step; doubles per attempt up to `RETRY_MAX_MS`. */
export const RETRY_BASE_MS = 600;
/** Back-off ceiling: a server that stays down is asked about twice a minute, like the live socket. */
export const RETRY_MAX_MS = 30_000;

export interface OnlineSource {
  /** False only when the browser is sure there is no network. */
  onLine(): boolean;
  /** Calls `cb` whenever the network comes back; returns the unsubscribe. */
  subscribe(cb: () => void): () => void;
}

/** What the loop is about to wait for (shown to the player as a short notice). */
export interface RetryWait {
  /** Failed attempts so far (1 = the first try failed). */
  failures: number;
  /** Back-off in ms, or null while offline (waiting for the `online` event only). */
  delay: number | null;
  offline: boolean;
  error: unknown;
}

interface RetryOptions {
  /** Tries at most, the first one included (default: unlimited, capped back-off). */
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  /** Aborting ends the loop with the abort reason (or an `AbortError`). */
  signal?: AbortSignal;
  random?: () => number;
  /** Timer (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** `navigator.onLine` + the `online` event; null = timers only. */
  online?: OnlineSource | null;
  transient?: (err: unknown) => boolean;
  onWait?: (wait: RetryWait) => void;
}

export const isAbort = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';

/**
 * Worth another try: the network failed (`fetch` rejects with a `TypeError`) or the server answered
 * 408 / 425 / 429 / 5xx. A cancel, any other status and a malformed body (JSON `SyntaxError`, missing ETag,
 * undecodable image) are permanent.
 */
export function isTransient(err: unknown): boolean {
  if (isAbort(err)) return false;
  if (err instanceof HttpError) return err.status === 408 || err.status === 425 || err.status === 429 || err.status >= 500;
  return err instanceof TypeError;
}

/** Back-off before retry number `failures` (1-based): 50–100 % of `min(max, base · 2^(failures-1))`. */
export function retryDelay(failures: number, base = RETRY_BASE_MS, max = RETRY_MAX_MS, rnd = Math.random()): number {
  const cap = Math.min(max, base * 2 ** Math.min(30, Math.max(0, failures - 1)));
  return Math.round(cap * (0.5 + 0.5 * Math.min(1, Math.max(0, rnd))));
}

/** `Retry-After` in ms; null when it is missing, not positive or an HTTP date (callers then use their own back-off). */
export function retryAfterMs(headers: Headers): number | null {
  const seconds = Number(headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** `navigator.onLine` and the window `online` event, or null outside a browser. */
export function browserOnline(): OnlineSource | null {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || typeof window.addEventListener !== 'function') return null;
  return {
    onLine: () => navigator.onLine !== false,
    subscribe(cb) {
      window.addEventListener('online', cb);
      return () => window.removeEventListener('online', cb);
    },
  };
}

const abortError = (signal: AbortSignal): unknown =>
  signal.reason !== undefined ? signal.reason : new DOMException('aborted', 'AbortError');

/**
 * Runs `run` until it succeeds, fails permanently, runs out of `attempts` or `signal` aborts. `run` gets the number
 * of failures so far (0 on the first try).
 */
export async function retryTransient<T>(run: (failures: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const { signal, online = null, onWait, sleep } = options;
  const attempts = options.attempts ?? Infinity, base = options.baseMs ?? RETRY_BASE_MS, max = options.maxMs ?? RETRY_MAX_MS;
  const random = options.random ?? Math.random, transient = options.transient ?? isTransient;
  for (let failures = 0; ; ) {
    if (signal?.aborted) throw abortError(signal);
    try {
      return await run(failures);
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      if (!transient(err) || ++failures >= attempts) throw err;
      const offline = online !== null && !online.onLine();
      const delay = offline ? null : retryDelay(failures, base, max, random());
      onWait?.({ failures, delay, offline, error: err });
      // The notice callback may have stopped the page: an already aborted signal fires no event.
      if (signal?.aborted) throw abortError(signal);
      await new Promise<void>((resolve, reject) => {
        // Declared before anything can call `finish` (a source may notify, and a timer may be stubbed, synchronously).
        let settled = false, off: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (fail: boolean) => {
          if (settled) return;
          settled = true;
          off?.();
          if (timer !== undefined) clearTimeout(timer); // woken early: no timer (and closure) left behind
          signal?.removeEventListener('abort', onAbort);
          if (fail) reject(abortError(signal!)); else resolve();
        };
        const onAbort = () => finish(true);
        signal?.addEventListener('abort', onAbort, { once: true });
        // Back online: try now instead of sitting out the rest of the back-off.
        const unsubscribe = online?.subscribe(() => finish(false));
        if (settled) unsubscribe?.(); else off = unsubscribe;
        if (settled) return;
        if (delay === null) {
          // The network may have come back between the failure and the subscription.
          if (online!.onLine()) finish(false);
        } else if (sleep) void sleep(delay).then(() => finish(false));
        else timer = setTimeout(() => { timer = undefined; finish(false); }, delay);
      });
    }
  }
}
