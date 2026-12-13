/** Per-client HTTP state: negotiated pin mode, rejected ranges, response limits and retry policy. */
import { HttpError, type FetchFn } from './api';
import { retryDelay } from './retry';
import { parseManifest, strongTag, type ShardManifest } from './shards';
import { CancelledError, StaleSnapshotError, checked, deferred } from './vmapProtocol';

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const transient = (status: number) => [429, 502, 503, 504].includes(status);

export interface PinnedBody {
  status: number;
  tag: string | null;
  bytes: Uint8Array<ArrayBuffer> | null;
}

export class RangeRejected extends HttpError {
  constructor() { super(416, 'range not satisfiable (416)'); }
}

/** Read at most the promised bytes, even when a proxy lies about Content-Length. */
export async function exactBody(r: Response, len: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const reader = r.body?.getReader();
  if (!reader) throw new HttpError(206, 'missing range body');
  const bytes = new Uint8Array(len);
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  let used = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      checked(signal);
      if (done) break;
      if (value.length > len - used) throw new HttpError(206, 'oversized range body');
      bytes.set(value, used);
      used += value.length;
    }
    if (used !== len) throw new HttpError(206, 'short range body');
    return bytes;
  } catch (e) {
    void reader.cancel().catch(() => {});
    throw e;
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/** Whole body, cancelled as soon as it exceeds `max` bytes. */
async function boundedBody(r: Response, max: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const reader = r.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let used = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      checked(signal);
      if (done) break;
      used += value.length;
      if (used > max) throw new HttpError(413, 'macro response too large');
      parts.push(value);
    }
  } catch (e) {
    void reader.cancel().catch(() => {});
    throw e;
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
  const out = new Uint8Array(used);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export class VmapTransport {
  // Do not send a rejected offset/size again under the same ETag, even after rereading the header.
  private rejectedTag: string | null = null;
  private readonly rejectedRanges = new Set<string>();
  private urlPin = false;

  constructor(
    private readonly url: string,
    private readonly fetchFn: FetchFn,
    private readonly stats: { manifest: number },
    readonly retries: number,
    private readonly sleep = defaultSleep,
  ) {}

  // Chromium bypasses its HTTP cache for literal If-Match. Use the equivalent URL precondition
  // only when the pinned header response advertises it; older servers still get the standard header.
  pinnedFetch(url: string, etag: string, signal: AbortSignal) {
    return this.urlPin ? this.fetchFn(url + '&if-match=v', { signal }) :
      this.fetchFn(url, { headers: { 'If-Match': etag }, cache: 'force-cache', signal });
  }

  pinRanges(etag: string): void {
    if (etag !== this.rejectedTag) {
      this.rejectedTag = etag;
      this.rejectedRanges.clear();
    }
  }

  /** `GET /shards`: the manifest, or null when the route/world is not sharded (404). */
  async fetchManifest(url: string | null, signal: AbortSignal, supported: (available: boolean) => void): Promise<ShardManifest | null> {
    if (!url) return null;
    for (let attempt = 0; ; attempt++) {
      checked(signal);
      this.stats.manifest++;
      let r: Response | undefined;
      let delay = retryDelay(attempt + 1, 800, 8000, 1);
      try {
        try { r = await this.fetchFn(url, { cache: 'no-cache', signal }); }
        catch (e) { throw new HttpError(503, `shards fetch failed: ${e}`); }
        checked(signal);
        if (r.status === 404) { supported(false); return null; }
        if (r.status !== 200) {
          const retry = Number(r.headers.get('Retry-After'));
          if (retry > 0) delay = Math.min(10, retry) * 1000;
          throw new HttpError(r.status, `shards: expected 200, got ${r.status}`);
        }
        const manifest = parseManifest(await r.json());
        checked(signal);
        if (!manifest) throw new HttpError(200, 'invalid shard manifest');
        supported(true);
        this.urlPin = r.headers.get('X-YuiAtlas-If-Match') === 'v';
        return manifest;
      } catch (e) {
        checked(signal);
        if (!(e instanceof HttpError) || !(e.status === 429 || e.status >= 500) || attempt >= this.retries) throw e;
      } finally {
        if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {});
      }
      await this.backoff(delay, signal);
    }
  }

  async range(start: bigint, len: number, etag: string | null, total: bigint | null, signal: AbortSignal) {
    const end = start + BigInt(len) - 1n;
    const key = `${start}-${end}`;
    if (etag !== null && this.rejectedTag === etag && this.rejectedRanges.has(key)) throw new HttpError(416, 'range already rejected for this ETag');
    const headers: Record<string, string> = { Range: `bytes=${key}` };
    if (etag !== null) headers['If-Match'] = etag;
    for (let attempt = 0; ; attempt++) {
      checked(signal);
      let r: Response | undefined;
      let delay = retryDelay(attempt + 1, 800, 8000, 1);
      try {
        r = await this.fetchFn(this.url, { headers, cache: 'no-store', signal });
        checked(signal);
        if (r.status === 412) throw new StaleSnapshotError();
        if (r.status === 416 && etag !== null) {
          this.rejectedRanges.add(key);
          throw new RangeRejected();
        }
        if (r.status !== 206) {
          const retry = Number(r.headers.get('Retry-After'));
          delay = Number.isFinite(retry) && retry > 0 ? Math.min(10, retry) * 1000 : retryDelay(attempt + 1, 1000, 8000, 1);
          throw new HttpError(r.status, `expected 206, got ${r.status}`);
        }
        const tag = r.headers.get('ETag');
        if (!strongTag(tag)) throw new HttpError(206, 'missing strong ETag');
        if (etag !== null && etag !== tag) throw new StaleSnapshotError('ETag changed');
        const encoding = r.headers.get('Content-Encoding');
        if (encoding !== null && encoding.toLowerCase() !== 'identity') throw new HttpError(206, 'transformed VMAP range');
        const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('Content-Range') ?? '');
        if (!cr || BigInt(cr[1]!) !== start || BigInt(cr[2]!) !== end) throw new HttpError(206, etag === null ? 'bad Content-Range' : 'unexpected Content-Range');
        const length = BigInt(cr[3]!);
        if (end >= length || (total !== null && length !== total)) throw new HttpError(206, 'unexpected range total');
        const cl = r.headers.get('Content-Length');
        if (cl !== null && (!/^\d+$/.test(cl) || BigInt(cl) !== BigInt(len))) throw new HttpError(206, 'unexpected Content-Length');
        const bytes = await exactBody(r, len, signal);
        checked(signal);
        if (etag === null) this.urlPin = r.headers.get('X-YuiAtlas-If-Match') === 'v';
        return { bytes, etag: tag, length };
      } catch (e) {
        if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {});
        checked(signal);
        if (e instanceof StaleSnapshotError || (e instanceof HttpError && !transient(e.status)) || attempt >= this.retries) throw e;
        await this.backoff(delay, signal);
      }
    }
  }

  /** Cancellation during Retry-After must release the concurrency slot immediately. */
  private async backoff(ms: number, signal: AbortSignal): Promise<void> {
    checked(signal);
    const cancel = deferred<void>();
    const abort = () => cancel.reject(new CancelledError());
    signal.addEventListener('abort', abort, { once: true });
    try { await Promise.race([this.sleep(ms), cancel.promise]); }
    finally { signal.removeEventListener('abort', abort); }
  }

  /** The network half of `getPinned`. */
  async fetchPinned(url: string, etag: string, max: number, signal: AbortSignal, current: () => boolean, label: string,
    retries: number, onAttempt?: () => void): Promise<PinnedBody> {
    for (let attempt = 0; ; attempt++) {
      checked(signal);
      onAttempt?.();
      let r: Response | undefined;
      let delay = retryDelay(attempt + 1, 800, 8000, 1);
      try {
        try { r = await this.pinnedFetch(url, etag, signal); }
        catch (e) { throw new HttpError(503, `${label} fetch failed: ${e}`); }
        checked(signal);
        if (!current()) throw new StaleSnapshotError();
        const tag = r.headers.get('ETag');
        if ([204, 400, 404, 405, 412, 501].includes(r.status) || (r.status === 200 && tag !== etag)) return { status: r.status, tag, bytes: null };
        if (r.status !== 200) {
          const retry = Number(r.headers.get('Retry-After'));
          if (retry > 0) delay = Math.min(10, retry) * 1000;
          throw new HttpError(r.status, `${label}: expected 200, got ${r.status}`);
        }
        const cl = r.headers.get('Content-Length'), coding = r.headers.get('Content-Encoding');
        if (cl !== null && (!coding || coding === 'identity') && (!/^\d+$/.test(cl) || Number(cl) > max)) throw new HttpError(413, `${label} response too large`);
        const bytes = cl !== null && (!coding || coding === 'identity')
          ? await exactBody(r, Number(cl), signal) : await boundedBody(r, max, signal);
        checked(signal);
        if (!current()) throw new StaleSnapshotError();
        // Callers admit the body into the tile cache only after validating it (`keep`).
        return { status: 200, tag, bytes };
      } catch (e) {
        checked(signal);
        if (!(e instanceof HttpError) || !transient(e.status) || attempt >= retries) throw e;
      } finally {
        if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {});
      }
      await this.backoff(delay, signal);
    }
  }
}
