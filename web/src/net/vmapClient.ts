/**
 * Snapshot-pinned HTTP Range reader (docs/http-api-v1.md §5). The directory is fetched from the
 * gzip-capable `/index` route of the same snapshot when available (§5.4), else by Range from map.vmap.
 * Far-field macro tiles (YMCR, §5.5) come from `/macro` pinned to the same ETag; a 404 there disables
 * them (`macroSupported = false`) and the stream falls back to per-superchunk Range reads.
 */
import { HttpError, type FetchFn } from './api';
import {
  HEADER_SIZE, compareKey, decodeDirectory, decodeHeader, decodePalette, findEntry, indexRange, unpack,
  type VmapEntry, type VmapHeader, type VmapPalette,
} from '../vmap/format';
import { MACRO_MAX_BYTES } from '../vmap/macro';

export class StaleSnapshotError extends Error {
  constructor(message = 'VMAP snapshot changed (412)') {
    super(message);
    this.name = 'StaleSnapshotError';
  }
}

export class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
  }
}

/** One `/macro` response (YMCR v1 bytes, decoded and meshed in a worker). */
export interface MacroData {
  lod: number;
  span: number;
  mx: number;
  mz: number;
  bytes: ArrayBuffer;
  etag: string;
  snapshot: number;
}

export interface FrameData {
  entry: VmapEntry;
  bytes: ArrayBuffer;
  etag: string;
  snapshot: number;
}

export interface SnapshotChange {
  /** partial: only display meshes outside these coordinates may survive; NEVER reuse old offsets. */
  kind: 'open' | 'reset' | 'partial';
  superChunks: [number, number][];
  snapshot: number;
  etag: string;
}

export type ClientState = 'idle' | 'opening' | 'ready' | 'missing' | 'error';

export interface VmapClientOptions {
  /** Directory route (§5.4). Default: `…/index` next to a `…/map.vmap` URL; null disables it. */
  indexUrl?: string | null;
  /** Macro tile route (§5.5). Default: `…/macro` next to a `…/map.vmap` URL; null disables it. */
  macroUrl?: string | null;
  concurrency?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

interface QueuedRequest {
  key: string;
  lod: number;
  scX: number;
  scZ: number;
  priority: number;
  result: ReturnType<typeof deferred<FrameData | null>>;
  abort: AbortController | null;
  reloads: number;
}

interface Snapshot {
  etag: string;
  length: bigint;
  header: VmapHeader;
  directory: VmapEntry[];
  palette: VmapPalette;
}

interface Refresh {
  kind: SnapshotChange['kind'];
  previous: Snapshot | null;
  chunks: Map<string, [number, number]>;
  tags: Set<string>;
  target: string | null;
  /** The last reload rechecks `target` after a frame 416: a different header ETag is a full invalidation. */
  recheck: boolean;
  /** Invalidation listeners were already told that nothing displayed survives this batch. */
  announced: boolean;
  abort: AbortController;
  result: ReturnType<typeof deferred<void>>;
}

function subscribe<T>(list: T[], cb: T): () => void {
  list.push(cb);
  return () => {
    const i = list.indexOf(cb);
    if (i >= 0) list.splice(i, 1);
  };
}

export function frameKey(lod: number, scX: number, scZ: number): string {
  return `${lod}:${scX}:${scZ}`;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const strongTag = (s: string | null): s is string => s !== null && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(s);
const transient = (status: number) => [429, 502, 503, 504].includes(status);
const checked = (signal: AbortSignal) => { if (signal.aborted) throw new CancelledError(); };
const coordKey = (x: number, z: number) => `${x}:${z}`;

/** Append-only palette extensions leave all old IDs intact. Compare the freshly pinned
 * directory too: event coordinates alone are not proof that an old mesh is still correct. */
function classify(batch: Refresh, next: Snapshot): Pick<SnapshotChange, 'kind' | 'superChunks'> {
  const prev = batch.previous;
  const prefix = (a: string[], b: string[]) => a.length <= b.length && a.every((s, i) => s === b[i]);
  if (batch.kind !== 'partial') return { kind: batch.kind, superChunks: [] };
  const publications = batch.tags.size - Number(prev !== null && batch.tags.has(prev.etag));
  if (!prev || (batch.target !== null && batch.target !== next.etag) || prev.header.dimension !== next.header.dimension ||
      (batch.target !== null && next.header.generation !== prev.header.generation + BigInt(publications)) ||
      !prefix(prev.palette.blockStates, next.palette.blockStates) || !prefix(prev.palette.biomes, next.palette.biomes)) {
    return { kind: 'reset', superChunks: [] };
  }
  // Both directories are sorted. Compare in linear time; new, removed and replaced entries
  // invalidate every displayed LOD at the affected coordinates.
  let i = 0, j = 0;
  while (i < prev.directory.length || j < next.directory.length) {
    const a = prev.directory[i], b = next.directory[j];
    const cmp = !a ? 1 : !b ? -1 : compareKey(a.lod, a.scX, a.scZ, b.lod, b.scX, b.scZ);
    const entry = cmp <= 0 ? a! : b!;
    if (cmp !== 0 || a!.dataOffset !== b!.dataOffset || a!.crc32 !== b!.crc32 || a!.compressedSize !== b!.compressedSize ||
        a!.uncompressedSize !== b!.uncompressedSize || a!.updatedAtSec !== b!.updatedAtSec) {
      batch.chunks.set(coordKey(entry.scX, entry.scZ), [entry.scX, entry.scZ]);
    }
    if (cmp <= 0) i++;
    if (cmp >= 0) j++;
  }
  return { kind: 'partial', superChunks: [...batch.chunks.values()] };
}

class RangeRejected extends HttpError {
  constructor() { super(416, 'range not satisfiable (416)'); }
}

/** Read at most the promised bytes, even when a proxy lies about Content-Length. */
async function exactBody(r: Response, len: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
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

export class VmapClient {
  state: ClientState = 'idle';
  etag: string | null = null;
  length = 0n;
  header: VmapHeader | null = null;
  directory: VmapEntry[] = [];
  palette: VmapPalette | null = null;
  /** Reserve the next epoch as soon as offsets are retired, not when replacement IO finishes.
   * A worker finishing during 'opening' must already see its FrameData.snapshot as obsolete. */
  snapshot = 0;
  lastError: Error | null = null;

  private refresh: Refresh | null = null;
  private disposed = false;
  private readonly queue = new Map<string, QueuedRequest>();
  private active = 0;
  private readonly listeners: ((c: SnapshotChange) => void)[] = [];
  private readonly invalidListeners: ((snapshot: number) => void)[] = [];
  private readonly concurrency: number;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  // Do not send a rejected offset/size again under the same ETag, even after rereading the header.
  private rejectedTag: string | null = null;
  private readonly rejectedRanges = new Set<string>();
  readonly stats = { header: 0, directory: 0, index: 0, palette: 0, frames: 0, stale: 0, macro: 0 };
  readonly indexUrl: string | null;
  readonly macroUrl: string | null;
  /** `/macro` availability: null = not tried yet, false after a 404 or an unusable answer (static hosting). */
  macroSupported: boolean | null = null;
  /** Snapshot+ETag whose `/macro` answered 412: only a second 412 on a *rebuilt* snapshot carrying the same ETag disables `/macro`. */
  private macroRejected: { etag: string; snapshot: number } | null = null;
  /** Unknown until the first attempt; false after a 404 or an unusable answer (static hosting). */
  private indexRoute: boolean | null = null;
  /** Header ETag whose /index answered 412: if the header still carries it, read the directory by Range. */
  private indexRejected: string | null = null;

  constructor(readonly url: string, private readonly fetchFn: FetchFn, opts: VmapClientOptions = {}) {
    this.concurrency = opts.concurrency ?? 6;
    this.retries = opts.retries ?? 3;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1 || !Number.isSafeInteger(this.retries) || this.retries < 0)
      throw new RangeError('invalid VMAP request limits');
    this.sleep = opts.sleep ?? defaultSleep;
    const sibling = (name: string) => /\/map\.vmap(?=$|[?#])/.test(url) ? url.replace(/\/map\.vmap(?=$|[?#])/, `/${name}`) : null;
    this.indexUrl = opts.indexUrl !== undefined ? opts.indexUrl : sibling('index');
    this.macroUrl = opts.macroUrl !== undefined ? opts.macroUrl : sibling('macro');
    if (!this.macroUrl) this.macroSupported = false;
  }

  /** Fires after a new snapshot is pinned (never for a failed refresh). */
  onChange(cb: (c: SnapshotChange) => void): () => void {
    return subscribe(this.listeners, cb);
  }

  /**
   * Full invalidation (reset, compact, 412, 416 with a changed ETag): nothing displayed from
   * this map may stay on screen. Fires synchronously when the old offsets are retired, before any
   * replacement IO succeeds; the replacement may still fail, and retrying it is the caller's job.
   * Partial updates never fire this. `snapshot` is the epoch the replacement will carry.
   */
  onInvalidate(cb: (snapshot: number) => void): () => void {
    return subscribe(this.invalidListeners, cb);
  }

  superChunks(): [number, number][] {
    return this.directory.slice(0, this.directory.length / 5).map(e => [e.scX, e.scZ]);
  }

  find(lod: number, scX: number, scZ: number): VmapEntry | undefined {
    return findEntry(this.directory, lod, scX, scZ);
  }

  open(kind: SnapshotChange['kind'] = 'open', superChunks: [number, number][] = []): Promise<void> {
    if (kind === 'open' && this.refresh) return this.refresh.result.promise;
    return this.reload(kind === 'open' && this.snapshot > 0 ? 'reset' : kind, superChunks, null);
  }

  /** Capture before fetching /meta. A later WS change or disposal takes precedence over its response. */
  metaReconciler(): (etag: string) => Promise<void> {
    const epoch = this.snapshot, state = this.state;
    return async etag => {
      if (this.disposed || this.snapshot !== epoch || this.state !== state) return;
      if (state === 'error' || (state === 'ready' && etag !== this.etag)) await this.open('reset');
    };
  }

  mapUpdated(etag: string, superChunks: [number, number][]): Promise<void> {
    return this.reload(superChunks.length ? 'partial' : 'reset', superChunks, etag);
  }

  private reload(kind: SnapshotChange['kind'], chunks: [number, number][], target: string | null, recheck = false): Promise<void> {
    if (this.disposed) return Promise.reject(new CancelledError());
    let batch = this.refresh;
    if (!batch) {
      const previous = this.etag && this.header && this.palette ? {
        etag: this.etag, length: this.length, header: this.header, palette: this.palette, directory: this.directory,
      } : null;
      ++this.snapshot;
      batch = this.refresh = {
        kind, target, recheck, announced: false, previous, chunks: new Map(), tags: new Set(),
        abort: new AbortController(), result: deferred<void>(),
      };
    } else {
      batch.abort.abort();
      batch.abort = new AbortController();
      batch.kind = kind === 'reset' || batch.kind === 'reset' ? 'reset' : kind;
      batch.target = target;
      batch.recheck = recheck;
    }
    // Without a pinned previous snapshot (failed refresh, 404) classify() can only rebuild everything.
    if (batch.kind === 'partial' && !batch.previous) batch.kind = 'reset';
    if (batch.kind === 'reset') {
      batch.previous = null;
      batch.chunks.clear();
    } else {
      for (const [x, z] of chunks) batch.chunks.set(coordKey(x, z), [x, z]);
    }
    if (target !== null) batch.tags.add(target);
    this.dropSnapshot();
    this.state = 'opening';
    // Retain the callers' promises and priorities, not the old frame attempts/offsets.
    for (const q of this.queue.values()) {
      q.abort?.abort();
      q.abort = null;
    }
    const signal = batch.abort.signal;
    // Announce before any IO: a failed rebuild must not leave the old meshes on screen.
    if (batch.kind === 'reset') this.invalidate(batch);
    if (!signal.aborted) void this.load(batch, signal); // a listener may have superseded or disposed us
    return batch.result.promise;
  }

  private invalidate(batch: Refresh): void {
    if (batch.announced) return;
    batch.announced = true;
    const snapshot = this.snapshot;
    for (const cb of [...this.invalidListeners]) cb(snapshot);
  }

  private escalate(batch: Refresh): void {
    batch.kind = 'reset';
    batch.previous = null;
    batch.chunks.clear();
    this.invalidate(batch);
  }

  private async load(batch: Refresh, signal: AbortSignal): Promise<void> {
    try {
      let next: Snapshot;
      for (let changes = 0; ; changes++) {
        try {
          next = await this.loadOnce(signal, batch);
          checked(signal);
          break;
        } catch (e) {
          checked(signal);
          if (!(e instanceof StaleSnapshotError || e instanceof RangeRejected) || changes >= 8) throw e;
          this.stats.stale++;
          this.escalate(batch);
          checked(signal);
        }
      }
      const change = classify(batch, next);
      Object.assign(this, next);
      this.state = 'ready';
      this.lastError = null;
      this.refresh = null;
      const event = { ...change, snapshot: this.snapshot, etag: next.etag };
      for (const cb of [...this.listeners]) cb(event);
      batch.result.resolve();
      this.pump();
    } catch (e) {
      if (signal.aborted) return; // superseded or disposed; never settle the replacement load
      const err = e instanceof Error ? e : new Error(String(e));
      if (this.refresh === batch) {
        this.lastError = err;
        this.state = err instanceof HttpError && err.status === 404 ? 'missing' : 'error';
        this.refresh = null;
        this.failQueue(err);
      }
      batch.result.reject(err);
      this.pump();
    }
  }

  private dropSnapshot(): void {
    this.etag = null;
    this.header = null;
    this.directory = [];
    this.palette = null;
    this.length = 0n;
  }

  private async loadOnce(signal: AbortSignal, batch: Refresh): Promise<Snapshot> {
    this.stats.header++;
    const first = await this.range(0n, HEADER_SIZE, null, null, signal);
    checked(signal);
    const { etag, length } = first;
    // http-api-v1 §5.3 step 6: after a 416 a changed ETag is handled like 412, without waiting for the rest.
    if (batch.recheck && batch.kind === 'partial' && etag !== batch.target) {
      this.escalate(batch);
      checked(signal);
    }
    const header = decodeHeader(first.bytes, length);
    const [offset, size] = indexRange(header);
    if (offset + BigInt(size) !== length) throw new HttpError(206, 'VMAP logical length differs from index end');
    if (etag !== this.rejectedTag) {
      this.rejectedTag = etag;
      this.rejectedRanges.clear();
    }
    let dirBytes: Uint8Array = new Uint8Array(0);
    let directory: VmapEntry[] | null = null;
    if (size) {
      const compact = await this.indexBytes(etag, size, signal);
      checked(signal);
      if (compact) {
        try { directory = decodeDirectory(compact, header); } catch { this.indexRoute = false; }
      }
      if (!directory) {
        this.stats.directory++;
        dirBytes = (await this.range(offset, size, etag, length, signal)).bytes;
      }
    }
    checked(signal);
    directory ??= decodeDirectory(dirBytes, header); // empty indexes still have a required CRC
    this.stats.palette++;
    const pal = await this.range(header.paletteOffset, header.paletteSize, etag, length, signal);
    checked(signal);
    const palette = decodePalette(unpack(pal.bytes, header.paletteCrc32, header.paletteRawSize));
    return { etag, length, header, directory, palette };
  }

  /**
   * The directory bytes of snapshot `etag` from the `/index` route (gzip on the wire), or null to fall back
   * to a Range read: route missing (404 / static hosting), a transient failure, or any unexpected answer.
   * 412 means the snapshot changed, exactly like a Range 412.
   */
  private async indexBytes(etag: string, size: number, signal: AbortSignal): Promise<Uint8Array | null> {
    if (!this.indexUrl || this.indexRoute === false || this.indexRejected === etag) return null;
    this.stats.index++;
    let r: Response;
    try {
      r = await this.fetchFn(this.indexUrl, { headers: { 'If-Match': etag }, cache: 'no-store', signal });
    } catch {
      checked(signal);
      return null;
    }
    const discard = () => { if (r.body && !r.bodyUsed) void r.body.cancel().catch(() => {}); };
    checked(signal);
    if (r.status === 412) {
      // Normally a newer snapshot; a host whose /index never matches must not stall the map, so the
      // same header ETag is next read through the map.vmap Range path (its own If-Match decides).
      discard();
      this.indexRejected = etag;
      throw new StaleSnapshotError();
    }
    if (r.status !== 200 || r.headers.get('ETag') !== etag) {
      discard();
      if (r.status !== 503 && r.status !== 429 && !(r.status >= 500 && r.status < 600)) this.indexRoute = false;
      return null;
    }
    let bytes: Uint8Array;
    try {
      // Bounded read: an oversized (decoded) body is cancelled at once instead of buffered.
      bytes = await exactBody(r, size, signal);
    } catch (e) {
      checked(signal);
      if (e instanceof HttpError && /body/.test(e.message)) this.indexRoute = false;
      return null;
    }
    this.indexRoute = true;
    return bytes;
  }

  private async range(start: bigint, len: number, etag: string | null, total: bigint | null, signal: AbortSignal) {
    const end = start + BigInt(len) - 1n;
    const key = `${start}-${end}`;
    if (etag !== null && this.rejectedTag === etag && this.rejectedRanges.has(key)) throw new HttpError(416, 'range already rejected for this ETag');
    const headers: Record<string, string> = { Range: `bytes=${key}` };
    if (etag !== null) headers['If-Match'] = etag;
    for (let attempt = 0; ; attempt++) {
      checked(signal);
      let r: Response | undefined;
      let delay = Math.min(8000, 400 * 2 ** (attempt + 1));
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
          delay = Number.isFinite(retry) && retry > 0 ? Math.min(10, retry) * 1000 : Math.min(8000, 500 * 2 ** (attempt + 1));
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

  request(lod: number, scX: number, scZ: number, priority: number): Promise<FrameData | null> {
    if (this.disposed) return Promise.reject(new CancelledError());
    if (this.state === 'error' || this.state === 'missing') return Promise.reject(this.lastError);
    const key = frameKey(lod, scX, scZ);
    let q = this.queue.get(key);
    if (q) q.priority = priority;
    else {
      q = { key, lod, scX, scZ, priority, result: deferred<FrameData | null>(), abort: null, reloads: 0 };
      this.queue.set(key, q);
      this.pump();
    }
    return q.result.promise;
  }

  /**
   * One macro tile of the pinned snapshot (`If-Match`), or null when the route is unavailable (404, static
   * hosting, a host ignoring `If-Match`): `macroSupported` is then false and callers fall back to `request`.
   * 412 retires the snapshot exactly like a frame 412 (full rebuild) and rejects with `StaleSnapshotError`.
   * Transient failures (429/5xx, network) are retried with backoff, then rejected.
   */
  async fetchMacro(lod: number, mx: number, mz: number, span: number, signal?: AbortSignal): Promise<MacroData | null> {
    if (this.disposed) throw new CancelledError();
    if (!this.macroUrl || this.macroSupported === false) return null;
    if (![2, 3, 4].includes(lod) || ![8, 16].includes(span) || !Number.isSafeInteger(mx) || !Number.isSafeInteger(mz) ||
        mx < -(2 ** 31) || mx >= 2 ** 31 || mz < -(2 ** 31) || mz >= 2 ** 31) throw new RangeError('invalid macro tile');
    if (this.state !== 'ready' || !this.etag) throw new StaleSnapshotError('snapshot not ready');
    const etag = this.etag, snapshot = this.snapshot;
    const sig = signal ?? new AbortController().signal;
    const [path, query] = this.macroUrl.split('?', 2) as [string, string | undefined];
    const url = `${path}?${query ? `${query}&` : ''}lod=${lod}&mx=${mx}&mz=${mz}&span=${span}`;
    for (let attempt = 0; ; attempt++) {
      checked(sig);
      this.stats.macro++;
      let r: Response | undefined;
      let delay = Math.min(8000, 400 * 2 ** (attempt + 1));
      try {
        try {
          r = await this.fetchFn(url, { headers: { 'If-Match': etag }, cache: 'no-store', signal: sig });
        } catch (e) {
          checked(sig);
          throw new HttpError(503, `macro fetch failed: ${(e as Error)?.message ?? e}`);
        }
        checked(sig);
        if (r.status === 404 || r.status === 400 || r.status === 405 || r.status === 501) {
          this.macroSupported = false;
          return null;
        }
        if (r.status === 412) {
          this.stats.stale++;
          // If the client already moved on (WS map_updated or another concurrent 412 started a reload),
          // a 412 for this older ETag is expected and must never disable `/macro`.
          if (this.disposed || this.snapshot !== snapshot || this.etag !== etag) {
            throw new StaleSnapshotError();
          }
          if (this.macroRejected && this.macroRejected.etag === etag && this.macroRejected.snapshot !== snapshot) {
            // The rebuilt snapshot still carries this ETag (map.vmap's own If-Match accepts it): a host whose
            // /macro never matches must not wipe the map forever. Use per-superchunk Range reads instead.
            this.macroSupported = false;
            return null;
          }
          this.macroRejected = { etag, snapshot };
          // Same as a frame 412 (§5.3 step 5): rebuild once.
          void this.open('reset').catch(() => {});
          throw new StaleSnapshotError();
        }
        if (r.status !== 200) {
          const retry = Number(r.headers.get('Retry-After'));
          if (Number.isFinite(retry) && retry > 0) delay = Math.min(10, retry) * 1000;
          throw new HttpError(r.status, `macro: expected 200, got ${r.status}`);
        }
        if (r.headers.get('ETag') !== etag) {
          // A 200 for another representation means If-Match was ignored: not a usable macro route.
          this.macroSupported = false;
          return null;
        }
        const cl = r.headers.get('Content-Length');
        if (cl !== null && (!/^\d+$/.test(cl) || Number(cl) > MACRO_MAX_BYTES)) throw new HttpError(413, 'macro response too large');
        const bytes = await boundedBody(r, MACRO_MAX_BYTES, sig);
        checked(sig);
        this.macroSupported = true;
        return { lod, span, mx, mz, bytes: bytes.buffer, etag, snapshot };
      } catch (e) {
        if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {});
        checked(sig);
        if (e instanceof StaleSnapshotError || !(e instanceof HttpError) || !transient(e.status) || attempt >= this.retries) throw e;
        await this.backoff(delay, sig);
      }
    }
  }

  setPriority(lod: number, scX: number, scZ: number, priority: number): void {
    const q = this.queue.get(frameKey(lod, scX, scZ));
    if (q) q.priority = priority;
  }

  cancel(lod: number, scX: number, scZ: number): void {
    const key = frameKey(lod, scX, scZ);
    const q = this.queue.get(key);
    if (!q) return;
    this.queue.delete(key);
    q.abort?.abort();
    q.result.reject(new CancelledError());
  }

  get queued(): number {
    let n = 0;
    for (const q of this.queue.values()) if (!q.abort) n++;
    return n;
  }

  get inFlight(): number { return this.active; }

  private failQueue(err: Error): void {
    for (const q of this.queue.values()) {
      q.abort?.abort();
      q.result.reject(err);
    }
    this.queue.clear();
  }

  private pump(): void {
    while (this.state === 'ready' && this.active < this.concurrency) {
      let best: QueuedRequest | null = null;
      for (const q of this.queue.values()) if (!q.abort && (!best || q.priority < best.priority)) best = q;
      if (!best) return;
      const entry = this.find(best.lod, best.scX, best.scZ);
      if (!entry) {
        this.queue.delete(best.key);
        best.result.resolve(null);
      } else void this.start(best, entry);
    }
  }

  private async start(q: QueuedRequest, entry: VmapEntry): Promise<void> {
    const controller = q.abort = new AbortController();
    const signal = controller.signal;
    const etag = this.etag!;
    const snapshot = this.snapshot;
    this.active++;
    this.stats.frames++;
    try {
      const { bytes } = await this.range(entry.dataOffset, entry.compressedSize, etag, this.length, signal);
      checked(signal);
      this.queue.delete(q.key);
      q.result.resolve({ entry, bytes: bytes.buffer, etag, snapshot });
    } catch (e) {
      if (signal.aborted) return;
      const err = e instanceof Error ? e : new Error(String(e));
      if (err instanceof StaleSnapshotError || err instanceof RangeRejected) {
        this.stats.stale++;
        if (++q.reloads > 8) {
          this.queue.delete(q.key);
          q.result.reject(err);
        }
        // 416 alone does not establish a new snapshot. Recheck the header; the rejected range
        // stays blocked if the tag is unchanged, otherwise classify() forces a full reset.
        const recheck = err instanceof RangeRejected ? this.reload('partial', [], etag, true) : this.open('reset');
        void recheck.catch(() => {});
      } else if (err instanceof HttpError && err.status === 404) {
        ++this.snapshot;
        this.state = 'missing';
        this.lastError = err;
        this.dropSnapshot();
        this.failQueue(err);
      } else {
        this.queue.delete(q.key);
        q.result.reject(err);
      }
    } finally {
      this.active--;
      this.pump();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    ++this.snapshot;
    const err = new CancelledError();
    this.refresh?.abort.abort();
    this.refresh?.result.reject(err);
    this.refresh = null;
    this.failQueue(err);
    this.listeners.length = 0;
    this.invalidListeners.length = 0;
    this.dropSnapshot();
    this.state = 'idle';
  }
}
