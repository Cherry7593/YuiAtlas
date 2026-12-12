/**
 * A3: a transient failure of a first-screen GET is retried (capped back-off with jitter, at once when the
 * browser comes back online) instead of leaving a dead page, and requests carry an abort signal.
 */
import { describe, expect, it, vi } from 'vitest';
import { Api, HttpError, type FetchFn } from '../src/net/api';
import { RETRY_BASE_MS, RETRY_MAX_MS, isAbort, isTransient, retryDelay, retryTransient, type OnlineSource, type RetryWait } from '../src/net/retry';

const flush = () => new Promise<void>(r => setTimeout(r, 0));
const network = () => new TypeError('Failed to fetch');
const abortError = () => new DOMException('aborted', 'AbortError');

/** Manual timers: `sleep` resolves only when the test says so. */
function clock() {
  const sleeps: { ms: number; wake: () => void }[] = [];
  return {
    sleeps,
    sleep: (ms: number) => new Promise<void>(resolve => { sleeps.push({ ms, wake: resolve }); }),
    async tick() { sleeps[sleeps.length - 1]!.wake(); await flush(); },
  };
}
/** `navigator.onLine` and the `online` event. */
function onlineSource(initial = true) {
  const listeners = new Set<() => void>();
  let on = initial;
  const source: OnlineSource = { onLine: () => on, subscribe: cb => { listeners.add(cb); return () => { listeners.delete(cb); }; } };
  return { source, listeners, set(v: boolean) { on = v; if (v) for (const cb of [...listeners]) cb(); } };
}
/** Fails with each of `errors` in turn, then resolves `value`. */
function flaky<T>(errors: unknown[], value: T) {
  const seen: number[] = [];
  let active = 0, overlap = false;
  const run = async (failures: number) => {
    seen.push(failures);
    if (++active > 1) overlap = true;
    await flush();
    active--;
    if (errors.length) throw errors.shift();
    return value;
  };
  return { run, seen, overlapped: () => overlap };
}

describe('transient vs permanent failures', () => {
  it('retries network errors, 408/425/429 and 5xx only', () => {
    expect(isTransient(network())).toBe(true);
    for (const status of [408, 425, 429, 500, 502, 503, 504, 599]) expect(isTransient(new HttpError(status, 'x'))).toBe(true);
    // Client errors, a stale pin, and a 200 whose body is not what it should be: retrying cannot help.
    for (const status of [200, 204, 304, 400, 401, 403, 404, 410, 412, 416]) expect(isTransient(new HttpError(status, 'x'))).toBe(false);
    expect(isTransient(new SyntaxError('Unexpected token < in JSON'))).toBe(false);
    expect(isTransient(new Error('材质调色板缺失'))).toBe(false);
    expect(isTransient(new DOMException('The source image could not be decoded.', 'InvalidStateError'))).toBe(false);
    expect(isTransient(abortError())).toBe(false);
    expect(isAbort(abortError())).toBe(true);
    expect(isAbort(network())).toBe(false);
  });

  it('backs off exponentially with 50–100 % jitter, capped at 30 s', () => {
    expect(RETRY_BASE_MS).toBe(600);
    expect(RETRY_MAX_MS).toBe(30_000);
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(n => retryDelay(n, 600, 30_000, 1))).toEqual([600, 1200, 2400, 4800, 9600, 19_200, 30_000, 30_000]);
    expect([1, 2, 7].map(n => retryDelay(n, 600, 30_000, 0))).toEqual([300, 600, 15_000]);
    for (let i = 0; i < 200; i++) {
      const d = retryDelay(3);
      expect(d).toBeGreaterThanOrEqual(1200);
      expect(d).toBeLessThanOrEqual(2400);
    }
    expect(retryDelay(1e9)).toBeLessThanOrEqual(30_000); // no overflow, no NaN
  });
});

describe('retryTransient', () => {
  it('a blip no longer ends the load: transient failures are retried until it works', async () => {
    const c = clock(), waits: RetryWait[] = [];
    const job = flaky([new HttpError(503, 'busy'), network(), new HttpError(429, 'slow down')], 'meta');
    const done = retryTransient(job.run, { sleep: c.sleep, random: () => 1, onWait: w => waits.push(w) });
    for (let i = 0; i < 3; i++) { await flush(); await flush(); await c.tick(); }
    expect(await done).toBe('meta');
    expect(job.seen).toEqual([0, 1, 2, 3]);
    expect(c.sleeps.map(s => s.ms)).toEqual([600, 1200, 2400]);
    expect(waits.map(w => [w.failures, w.delay, w.offline])).toEqual([[1, 600, false], [2, 1200, false], [3, 2400, false]]);
    expect(job.overlapped()).toBe(false); // strictly one attempt at a time
  });

  it('a permanent failure is thrown at once, with no wait', async () => {
    const c = clock();
    for (const err of [new HttpError(404, 'no such route'), new SyntaxError('bad json'), new HttpError(200, 'missing baked resource ETag')]) {
      const job = flaky([err], 'never');
      await expect(retryTransient(job.run, { sleep: c.sleep })).rejects.toBe(err);
      expect(job.seen).toEqual([0]);
    }
    expect(c.sleeps).toEqual([]);
  });

  it('keeps trying a server that stays down, never faster than the cap allows', async () => {
    const c = clock();
    const job = flaky(Array.from({ length: 12 }, () => new HttpError(502, 'down')), 'up');
    const done = retryTransient(job.run, { sleep: c.sleep, random: () => 1 });
    for (let i = 0; i < 12; i++) { await flush(); await flush(); await c.tick(); }
    expect(await done).toBe('up');
    expect(c.sleeps.map(s => s.ms)).toEqual([600, 1200, 2400, 4800, 9600, 19_200, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000]);
    // A bounded variant gives up with the last error.
    const last = new HttpError(503, 'still down');
    const bounded = flaky([network(), network(), last], 'x');
    const failed = retryTransient(bounded.run, { attempts: 3, sleep: async () => {} });
    await expect(failed).rejects.toBe(last);
    expect(bounded.seen).toEqual([0, 1, 2]);
  });

  it('offline: waits for the online event instead of burning attempts, then goes on at once', async () => {
    const c = clock(), net = onlineSource(false), waits: RetryWait[] = [];
    const job = flaky([network()], 'meta');
    const done = retryTransient(job.run, { sleep: c.sleep, online: net.source, onWait: w => waits.push(w) });
    await flush(); await flush();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ failures: 1, delay: null, offline: true });
    expect(c.sleeps).toEqual([]); // no timer while offline
    expect(net.listeners.size).toBe(1);
    for (let i = 0; i < 5; i++) await flush();
    expect(job.seen).toEqual([0]); // still waiting, not spinning
    net.set(true);
    expect(await done).toBe('meta');
    expect(job.seen).toEqual([0, 1]);
    expect(net.listeners.size).toBe(0); // unsubscribed
  });

  it('coming back online cuts a pending back-off short', async () => {
    const c = clock(), net = onlineSource(true);
    const job = flaky([new HttpError(503, 'x')], 'ok');
    const done = retryTransient(job.run, { sleep: c.sleep, online: net.source, random: () => 1 });
    await flush(); await flush();
    expect(c.sleeps.map(s => s.ms)).toEqual([600]);
    net.set(true); // the `online` event fires while the timer is still running
    expect(await done).toBe('ok');
    c.sleeps[0]!.wake(); // the stale timer firing later starts nothing
    await flush(); await flush();
    expect(job.seen).toEqual([0, 1]);
    expect(net.listeners.size).toBe(0);
  });

  it('the network returning between the failure and the subscription is not missed', async () => {
    let on = false;
    const source: OnlineSource = { onLine: () => { const v = on; on = true; return v; }, subscribe: () => () => {} };
    const job = flaky([network()], 'ok');
    expect(await retryTransient(job.run, { online: source, sleep: () => new Promise(() => {}) })).toBe('ok');
  });

  it('aborting stops the loop during a wait, during an attempt, and before the first one', async () => {
    const c = clock(), net = onlineSource(true);
    const waiting = new AbortController();
    const job = flaky([network(), network()], 'x');
    const done = retryTransient(job.run, { sleep: c.sleep, online: net.source, signal: waiting.signal });
    await flush(); await flush();
    expect(c.sleeps).toHaveLength(1);
    waiting.abort();
    await expect(done).rejects.toSatisfy(isAbort);
    expect(net.listeners.size).toBe(0);
    await c.tick();
    expect(job.seen).toEqual([0]); // nothing runs after the abort

    const during = new AbortController();
    const late = retryTransient(async () => { during.abort(); throw network(); }, { sleep: c.sleep, signal: during.signal });
    await expect(late).rejects.toSatisfy(isAbort);

    const before = new AbortController();
    before.abort();
    let ran = false;
    await expect(retryTransient(async () => { ran = true; }, { signal: before.signal })).rejects.toSatisfy(isAbort);
    expect(ran).toBe(false);
  });
});

describe('retryTransient housekeeping', () => {
  it('the default timer is cleared when the wait ends early (online event or abort)', async () => {
    vi.useFakeTimers();
    try {
      const net = onlineSource(true);
      let calls = 0;
      const done = retryTransient(async () => { if (calls++ === 0) throw network(); return 'ok'; }, { online: net.source, random: () => 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1); // the 600 ms back-off
      net.set(true);
      expect(await done).toBe('ok');
      expect(vi.getTimerCount()).toBe(0); // not left ticking for the rest of the back-off

      const stop = new AbortController();
      const aborted = retryTransient(async () => { throw network(); }, { signal: stop.signal }).catch(e => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      stop.abort();
      expect(isAbort(await aborted)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Left alone, the timer itself continues the loop.
      let tries = 0;
      const plain = retryTransient(async () => { if (tries++ < 2) throw new HttpError(503, 'x'); return tries; }, { random: () => 1 });
      await vi.advanceTimersByTimeAsync(599);
      expect(tries).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(tries).toBe(2);
      await vi.advanceTimersByTimeAsync(1200);
      expect(await plain).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a notice callback that stops the page ends the loop instead of waiting forever', async () => {
    for (const on of [true, false]) {
      const stop = new AbortController(), net = onlineSource(on);
      const done = retryTransient(async () => { throw network(); }, { signal: stop.signal, online: net.source, sleep: () => new Promise(() => {}), onWait: () => stop.abort() });
      await expect(done).rejects.toSatisfy(isAbort);
      expect(net.listeners.size).toBe(0);
    }
  });

  it('an online source that notifies during the subscription is handled', async () => {
    let subscribed = 0, released = 0;
    const eager: OnlineSource = { onLine: () => true, subscribe: cb => { subscribed++; cb(); return () => { released++; }; } };
    const job = flaky([network(), network()], 'ok');
    expect(await retryTransient(job.run, { online: eager, sleep: () => new Promise(() => {}) })).toBe('ok');
    expect([subscribed, released]).toEqual([2, 2]);
  });
});

describe('request cancellation', () => {
  it('meta, baked and marker sets hand their signal to fetch', async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      seen.push(init?.signal);
      if (url.includes('baked.json')) return new Response('{"format":"x","atlases":[{}]}', { headers: { ETag: '"h1"' } });
      return Response.json([]);
    };
    const api = new Api('https://map.example/atlas/', fetchFn);
    const world = new AbortController();
    await api.meta(world.signal);
    await api.markerSets('world', world.signal);
    const baked = await api.baked('h1', world.signal);
    expect(seen).toEqual([world.signal, world.signal, world.signal]);
    expect(baked.hash).toBe('h1');
    await api.meta(); // optional
    expect(seen[3]).toBeUndefined();
  });

  it('an aborted world request rejects with AbortError, which is neither transient nor reported', async () => {
    const fetchFn: FetchFn = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
    const api = new Api('https://map.example/', fetchFn);
    const world = new AbortController();
    const sets = api.markerSets('old world', world.signal);
    world.abort(); // the player switched worlds
    const err = await sets.catch(e => e);
    expect(isAbort(err)).toBe(true);
    expect(isTransient(err)).toBe(false);
  });

  it('a first load through retryTransient survives a 503 and a dropped connection', async () => {
    const answers: (() => Response)[] = [
      () => new Response(null, { status: 503 }),
      () => { throw network(); },
      () => Response.json({ version: '1', serverName: 's', resourcesHash: 'h', onlinePlayers: 0, timeMs: 0, worlds: [] }),
    ];
    let calls = 0;
    const api = new Api('https://map.example/', async () => { calls++; return answers.shift()!(); });
    const meta = await retryTransient(() => api.meta(), { sleep: async () => {} });
    expect(meta.serverName).toBe('s');
    expect(calls).toBe(3);
    // A 404 on the same route is not retried: the page reports it as before.
    const missing = new Api('https://map.example/', async () => { calls++; return new Response(null, { status: 404 }); });
    await expect(retryTransient(() => missing.meta(), { sleep: async () => {} })).rejects.toMatchObject({ status: 404 });
    expect(calls).toBe(4);
  });
});
