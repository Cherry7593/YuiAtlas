/** Snapshot-pinned VMAP reader (§5): direct packets need only coordinates; Range fallback shares a lazy directory. */
import { HttpError, type FetchFn } from './api';
import {
  HEADER_SIZE, LOD_LEVELS, MAX_BLOCK, compareKey, decodeDirectory, decodeHeader, decodePalette, findEntry, indexRange, unpack,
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
  /** YCR1 coordinate list route (lazy directory). Default: `…/coords` next to a `…/map.vmap` URL; null disables it. */
  coordsUrl?: string | null;
  /**
   * Single-frame route. Default: `…/frame` next to a `…/map.vmap` URL; null disables it.
   * `GET frame?lod=&x=&z=&v=<etag>` + `If-Match`: 200 = LE u32 rawSize, LE u32 crc32, then the compressed frame;
   * 204 = no such frame; 404 = old server (falls back to Range reads); 412 = stale snapshot.
   */
  frameUrl?: string | null;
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
  /** null: not loaded (lazy snapshot pinned by its YCR1 coordinate list). */
  directory: VmapEntry[] | null;
  /** LOD0 coordinates in directory order, interleaved `x0, z0, x1, z1, …`. */
  coords: Int32Array;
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
/** A different snapshot always has a different URL. */
function versioned(url: string, etag: string, extra = ''): string {
  const [path, query] = url.split('?', 2) as [string, string | undefined];
  const v = `v=${encodeURIComponent(etag.replace(/"/g, ''))}`;
  return `${path}?${[query, extra, v].filter(Boolean).join('&')}`;
}
const NO_COORDS = new Int32Array(0);
const YCR1 = 0x59435231; // ASCII "YCR1" read big-endian

/**
 * YCR1: ASCII `YCR1`, LE u32 count, then `count` pairs of LE i32 (deltaX, deltaZ), each relative to the
 * previous coordinate (initially 0,0) with i32 wrap-around; same order as the LOD0 directory entries.
 * Returns null for anything else (wrong magic/count/length, unsorted or duplicate coordinates).
 */
export function decodeCoords(bytes: Uint8Array, count: number): Int32Array | null {
  if (bytes.length !== 8 + 8 * count) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, false) !== YCR1 || v.getUint32(4, true) !== count) return null;
  const out = new Int32Array(2 * count);
  let x = 0, z = 0;
  for (let i = 0; i < count; i++) {
    x = (x + v.getInt32(8 + 8 * i, true)) | 0;
    z = (z + v.getInt32(12 + 8 * i, true)) | 0;
    if (i > 0 && compareKey(0, out[2 * i - 2]!, out[2 * i - 1]!, 0, x, z) >= 0) return null;
    out[2 * i] = x;
    out[2 * i + 1] = z;
  }
  return out;
}

function lod0Coords(directory: VmapEntry[]): Int32Array {
  const n = directory.length / LOD_LEVELS;
  const out = new Int32Array(2 * n);
  for (let i = 0; i < n; i++) {
    out[2 * i] = directory[i]!.scX;
    out[2 * i + 1] = directory[i]!.scZ;
  }
  return out;
}

function sameCoords(directory: VmapEntry[], coords: Int32Array): boolean {
  if (directory.length !== (coords.length / 2) * LOD_LEVELS) return false;
  for (let i = 0; i < coords.length / 2; i++) {
    if (directory[i]!.scX !== coords[2 * i] || directory[i]!.scZ !== coords[2 * i + 1]) return false;
  }
  return true;
}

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
  if (!prev.directory || !next.directory) {
    // VMAP append publications preserve unlisted frames. Only trust a complete, pinned WS batch:
    // compact/replacement can't be inferred from a coordinate list and must soft-rebuild instead.
    if (prev.etag !== next.etag && (!batch.target || next.header.paletteOffset < prev.length)) return { kind: 'reset', superChunks: [] };
    let i = 0;
    const a = prev.coords, b = next.coords;
    for (let j = 0; j < b.length; j += 2) {
      if (a[i] === b[j] && a[i + 1] === b[j + 1]) i += 2;
      else if (!batch.chunks.has(coordKey(b[j]!, b[j + 1]!))) return { kind: 'reset', superChunks: [] };
    }
    return i === a.length ? { kind: 'partial', superChunks: [...batch.chunks.values()] } : { kind: 'reset', superChunks: [] };
  }
  const prevDir = prev.directory, nextDir = next.directory;
  // Both directories are sorted. Compare in linear time; new, removed and replaced entries
  // invalidate every displayed LOD at the affected coordinates.
  let i = 0, j = 0;
  while (i < prevDir.length || j < nextDir.length) {
    const a = prevDir[i], b = nextDir[j];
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
  /** Full directory of the pinned snapshot; empty until `directoryLoaded` (lazy snapshots load it on demand). */
  directory: VmapEntry[] = [];
  get directoryLoaded(): boolean { return this.directory.length === this.header?.indexCount; }
  palette: VmapPalette | null = null;
  /** Reserve the next epoch as soon as offsets are retired, not when replacement IO finishes.
   * A worker finishing during 'opening' must already see its FrameData.snapshot as obsolete. */
  snapshot = 0;
  lastError: Error | null = null;

  private refresh: Refresh | null = null;
  private disposed = false;
  private coords: Int32Array = NO_COORDS;
  /** The single in-flight lazy directory load of the pinned snapshot; aborted when the snapshot is retired. */
  private dirLoad: AbortController | null = null;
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
  readonly stats = { header: 0, directory: 0, index: 0, palette: 0, frames: 0, stale: 0, macro: 0, coords: 0 };
  readonly indexUrl: string | null;
  readonly macroUrl: string | null;
  readonly coordsUrl: string | null;
  readonly frameUrl: string | null;
  /** `/frame` availability: null = not tried yet, false after a 404 or an unusable answer (old server). */
  frameSupported: boolean | null = null;
  private urlPin = false;
  // Chromium bypasses its HTTP cache for literal If-Match. Use the equivalent URL precondition
  // only when the pinned header response advertises it; older servers still get the standard header.
  private pinnedFetch(url: string, etag: string, signal: AbortSignal) {
    return this.urlPin ? this.fetchFn(url + '&if-match=v', { signal }) :
      this.fetchFn(url, { headers: { 'If-Match': etag }, cache: 'force-cache', signal });
  }
  private readonly disabled = new Set<'coords' | 'index'>();
  private readonly rejected: Partial<Record<'coords' | 'index', string>> = {};
  /** `/macro` availability: null = not tried yet, false after a 404 or an unusable answer (static hosting). */
  macroSupported: boolean | null = null;
  // Only a second 412 on a *rebuilt* snapshot with the same ETag disables that packet route.
  private readonly packetRejected: Partial<Record<'macro' | 'frame', { etag: string; snapshot: number }>> = {};

  constructor(readonly url: string, private readonly fetchFn: FetchFn, opts: VmapClientOptions = {}) {
    this.concurrency = opts.concurrency ?? 6;
    this.retries = opts.retries ?? 3;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1 || !Number.isSafeInteger(this.retries) || this.retries < 0)
      throw new RangeError('invalid VMAP request limits');
    this.sleep = opts.sleep ?? defaultSleep;
    const sibling = (name: string) => /\/map\.vmap(?=$|[?#])/.test(url) ? url.replace(/\/map\.vmap(?=$|[?#])/, `/${name}`) : null;
    this.indexUrl = opts.indexUrl !== undefined ? opts.indexUrl : sibling('index');
    this.macroUrl = opts.macroUrl !== undefined ? opts.macroUrl : sibling('macro');
    this.coordsUrl = opts.coordsUrl !== undefined ? opts.coordsUrl : sibling('coords');
    this.frameUrl = opts.frameUrl !== undefined ? opts.frameUrl : sibling('frame');
    if (!this.macroUrl) this.macroSupported = false;
    if (!this.frameUrl) this.frameSupported = false;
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

  /** Superchunk coordinates of the pinned snapshot (LOD0 directory order); available without the directory. */
  superChunks(): [number, number][] {
    const c = this.coords;
    const out: [number, number][] = new Array(c.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = [c[2 * i]!, c[2 * i + 1]!];
    return out;
  }

  /** Number of superchunks in the pinned snapshot (0 while not ready). */
  get superChunkCount(): number {
    return this.coords.length / 2;
  }

  /** Directory entry, or undefined when absent or while a lazy directory is not loaded yet. */
  find(lod: number, scX: number, scZ: number): VmapEntry | undefined {
    return findEntry(this.directory, lod, scX, scZ);
  }

  /** Whether the pinned snapshot has `(lod, scX, scZ)`, answered from the coordinate list. */
  private hasFrame(lod: number, scX: number, scZ: number): boolean {
    if (!Number.isInteger(lod) || lod < 0 || lod >= LOD_LEVELS) return false;
    const c = this.coords;
    let lo = 0, hi = c.length / 2 - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cmp = compareKey(0, c[2 * mid]!, c[2 * mid + 1]!, 0, scX, scZ);
      if (cmp === 0) return true;
      if (cmp < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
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

  mapUpdated(etag: string, superChunks: [number, number][], publications?: Iterable<string>): Promise<void> {
    return this.reload(superChunks.length ? 'partial' : 'reset', superChunks, etag, false, publications);
  }

  private reload(kind: SnapshotChange['kind'], chunks: [number, number][], target: string | null, recheck = false, publications?: Iterable<string>): Promise<void> {
    if (this.disposed) return Promise.reject(new CancelledError());
    let batch = this.refresh;
    if (!batch) {
      const previous = this.etag && this.header && this.palette ? {
        etag: this.etag, length: this.length, header: this.header, palette: this.palette,
        directory: this.directoryLoaded ? this.directory : null, coords: this.coords,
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
    if (publications) for (const tag of publications) batch.tags.add(tag);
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
      this.etag = next.etag;
      this.length = next.length;
      this.header = next.header;
      this.palette = next.palette;
      this.coords = next.coords;
      this.directory = next.directory ?? [];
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

  /** Retires the pinned snapshot, including its in-flight lazy directory load. */
  private dropSnapshot(): void {
    this.dirLoad?.abort();
    this.dirLoad = null;
    this.etag = null;
    this.header = null;
    this.directory = [];
    this.coords = NO_COORDS;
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
    const count = header.indexCount / LOD_LEVELS;
    // The palette depends only on the header: fetch it concurrently with /coords or /index (or the Range directory).
    const work = new AbortController();
    const link = () => work.abort();
    signal.addEventListener('abort', link, { once: true });
    const ws = work.signal;
    try {
      const meta = async () => {
        const bytes = size && this.macroSupported !== false && Number.isInteger(count)
          ? await this.routeBytes('coords', etag, 8 + 8 * count, ws) : null;
        checked(ws);
        const list = bytes && decodeCoords(bytes, count);
        if (bytes && !list) this.disabled.add('coords');
        const directory = list ? null : await this.fetchDirectory(etag, length, header, ws);
        return { directory, coords: list ?? lod0Coords(directory!) };
      };
      this.stats.palette++;
      const [{ directory, coords }, pal] = await Promise.all([
        meta(), this.range(header.paletteOffset, header.paletteSize, etag, length, ws),
      ]);
      checked(signal);
      const palette = decodePalette(unpack(pal.bytes, header.paletteCrc32, header.paletteRawSize));
      return { etag, length, header, directory, coords, palette };
    } catch (e) {
      work.abort(); // one failed half must not leave the other in flight
      throw e;
    } finally {
      signal.removeEventListener('abort', link);
    }
  }

  private async fetchDirectory(etag: string, length: bigint, header: VmapHeader, signal: AbortSignal): Promise<VmapEntry[]> {
    const [offset, size] = indexRange(header);
    if (!size) return decodeDirectory(new Uint8Array(0), header);
    const compact = await this.routeBytes('index', etag, size, signal);
    checked(signal);
    if (compact) {
      try { return decodeDirectory(compact, header); } catch { this.disabled.add('index'); }
    }
    this.stats.directory++;
    const { bytes } = await this.range(offset, size, etag, length, signal);
    checked(signal);
    return decodeDirectory(bytes, header);
  }

  private async loadDirectory(): Promise<void> {
    const { signal } = this.dirLoad = new AbortController();
    const etag = this.etag!;
    try {
      const dir = await this.fetchDirectory(etag, this.length, this.header!, signal);
      checked(signal);
      if (!sameCoords(dir, this.coords)) {
        this.disabled.add('coords');
        throw new StaleSnapshotError('directory disagrees with /coords');
      }
      this.directory = dir;
    } catch (e) {
      if (signal.aborted) return;
      const err = e instanceof Error ? e : new Error(String(e));
      if (err instanceof StaleSnapshotError || err instanceof RangeRejected) {
        this.stats.stale++;
        for (const q of this.queue.values()) if (++q.reloads > 8) {
          this.queue.delete(q.key);
          q.result.reject(err);
        }
        const retry = err instanceof RangeRejected ? this.reload('partial', [], etag, true) : this.open('reset');
        void retry.catch(() => {});
      } else if (err instanceof HttpError && err.status === 404) this.missing(err);
      else this.failQueue(err);
    } finally {
      if (!signal.aborted) { this.dirLoad = null; this.pump(); }
    }
  }

  /** The world vanished (404): retire the snapshot and fail every request. */
  private missing(err: Error): void {
    ++this.snapshot;
    this.state = 'missing';
    this.lastError = err;
    this.dropSnapshot();
    this.failQueue(err);
  }

  /** Optional metadata routes fall back independently on static hosts. Re-handshake once on a 412. */
  private async routeBytes(route: 'coords' | 'index', etag: string, size: number, signal: AbortSignal): Promise<Uint8Array | null> {
    const url = route === 'coords' ? this.coordsUrl : this.indexUrl;
    if (!url || this.disabled.has(route) || this.rejected[route] === etag) return null;
    this.stats[route]++;
    let r: Response | undefined;
    try {
      r = await this.pinnedFetch(versioned(url, etag), etag, signal);
      checked(signal);
      if (r.status === 412) {
        this.rejected[route] = etag;
        throw new StaleSnapshotError();
      }
      if (r.status === 200 && r.headers.get('ETag') === etag) return await exactBody(r, size, signal);
      if (r.status !== 429 && r.status < 500) this.disabled.add(route);
    } catch (e) {
      checked(signal);
      if (e instanceof StaleSnapshotError) throw e;
      if (e instanceof HttpError) this.disabled.add(route);
    } finally {
      if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {});
    }
    return null;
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
    const url = versioned(this.macroUrl, etag, `lod=${lod}&mx=${mx}&mz=${mz}&span=${span}`);
    const body = await this.packet('macro', url, etag, snapshot, signal ?? new AbortController().signal);
    return body ? { lod, span, mx, mz, bytes: body.buffer, etag, snapshot } : null;
  }

  /** Both optional packet routes share retry, version checks and capability detection.
   * null = no frame (204); undefined = unsupported, use the directory/Range path. */
  private async packet(route: 'frame' | 'macro', url: string, etag: string, snapshot: number, signal: AbortSignal) {
    const flag = route === 'macro' ? 'macroSupported' : 'frameSupported';
    const max = route === 'macro' ? MACRO_MAX_BYTES : MAX_BLOCK + 8;
    const current = () => !this.disposed && this.snapshot === snapshot && this.etag === etag;
    for (let attempt = 0; ; attempt++) {
      checked(signal);
      if (route === 'macro') this.stats.macro++;
      let r: Response | undefined;
      let delay = Math.min(8000, 400 * 2 ** (attempt + 1));
      try {
        try { r = await this.pinnedFetch(url, etag, signal); }
        catch (e) { throw new HttpError(503, `${route} fetch failed: ${e}`); }
        checked(signal);
        if (!current()) throw new StaleSnapshotError();
        if (r.status === 412) {
          const prev = this.packetRejected[route];
          if (prev?.etag === etag && prev.snapshot !== snapshot) { this[flag] = false; return undefined; }
          this.packetRejected[route] = { etag, snapshot };
          if (route === 'macro') { this.stats.stale++; void this.open('reset').catch(() => {}); }
          throw new StaleSnapshotError(); // queued /frame requests are re-pinned by start()
        }
        const absent = route === 'frame' && r.status === 204;
        if ([400, 404, 405, 501].includes(r.status) || ((absent || r.status === 200) && r.headers.get('ETag') !== etag)) {
          this[flag] = false;
          return undefined;
        }
        if (absent) { this[flag] = true; return null; }
        if (r.status !== 200) {
          const retry = Number(r.headers.get('Retry-After'));
          if (retry > 0) delay = Math.min(10, retry) * 1000;
          throw new HttpError(r.status, `${route}: expected 200, got ${r.status}`);
        }
        const cl = r.headers.get('Content-Length'), coding = r.headers.get('Content-Encoding');
        if (cl !== null && (!/^\d+$/.test(cl) || Number(cl) > max)) throw new HttpError(413, `${route} response too large`);
        const bytes = cl !== null && (!coding || coding === 'identity')
          ? await exactBody(r, Number(cl), signal) : await boundedBody(r, max, signal);
        checked(signal);
        if (!current()) throw new StaleSnapshotError();
        this[flag] = true;
        return bytes;
      } catch (e) {
        checked(signal);
        if (!(e instanceof HttpError) || !transient(e.status) || attempt >= this.retries) throw e;
      } finally {
        if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {});
      }
      await this.backoff(delay, signal);
    }
  }

  private async fetchFrame(q: QueuedRequest, etag: string, snapshot: number, signal: AbortSignal): Promise<FrameData | null | undefined> {
    const url = versioned(this.frameUrl!, etag, `lod=${q.lod}&x=${q.scX}&z=${q.scZ}`);
    const body = await this.packet('frame', url, etag, snapshot, signal);
    if (!body) return body;
    if (body.length <= 8) throw new HttpError(200, 'short frame body');
    const v = new DataView(body.buffer, body.byteOffset, 8);
    const uncompressedSize = v.getUint32(0, true), crc32 = v.getUint32(4, true);
    if (!uncompressedSize || uncompressedSize > MAX_BLOCK) throw new HttpError(200, 'invalid frame rawSize');
    const entry = { scX: q.scX, scZ: q.scZ, lod: q.lod, dataOffset: 0n, compressedSize: body.length - 8, uncompressedSize, crc32, updatedAtSec: 0n };
    return { entry, bytes: body.slice(8).buffer, etag, snapshot };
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
    if (this.dirLoad) return;
    const direct = this.frameUrl !== null && this.frameSupported !== false;
    if (this.state === 'ready' && !this.directoryLoaded && !direct) {
      // Lazy snapshot: absent frames resolve from the coordinate list; the rest wait for one shared load.
      let waiting = false;
      for (const q of this.queue.values()) {
        if (q.abort) continue;
        if (this.hasFrame(q.lod, q.scX, q.scZ)) waiting = true;
        else {
          this.queue.delete(q.key);
          q.result.resolve(null);
        }
      }
      if (waiting) void this.loadDirectory();
      return;
    }
    while (this.state === 'ready' && this.active < this.concurrency) {
      let best: QueuedRequest | null = null;
      for (const q of this.queue.values()) if (!q.abort && (!best || q.priority < best.priority)) best = q;
      if (!best) return;
      // Direct frames need no directory: the coordinate list already says whether a frame exists.
      const entry = this.find(best.lod, best.scX, best.scZ);
      if (direct ? !this.hasFrame(best.lod, best.scX, best.scZ) : !entry) {
        this.queue.delete(best.key);
        best.result.resolve(null);
      } else void this.start(best, direct ? undefined : entry);
    }
  }

  private async start(q: QueuedRequest, entry: VmapEntry | undefined): Promise<void> {
    const controller = q.abort = new AbortController();
    const signal = controller.signal;
    const etag = this.etag!;
    const snapshot = this.snapshot;
    this.active++;
    this.stats.frames++;
    try {
      let frame: FrameData | null | undefined;
      if (entry) {
        const { bytes } = await this.range(entry.dataOffset, entry.compressedSize, etag, this.length, signal);
        frame = { entry, bytes: bytes.buffer, etag, snapshot };
      } else frame = await this.fetchFrame(q, etag, snapshot, signal);
      checked(signal);
      if (frame === undefined) { q.abort = null; return; } // no /frame route: pump() requeues it on the Range path
      this.queue.delete(q.key);
      q.result.resolve(frame);
    } catch (e) {
      if (signal.aborted) return;
      const err = e instanceof Error ? e : new Error(String(e));
      if (err instanceof StaleSnapshotError || err instanceof RangeRejected) {
        // A concurrent refresh already retired this snapshot: its rebuild serves the request; never reset the new one.
        if (this.snapshot !== snapshot || this.etag !== etag) { q.abort = null; return; }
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
        this.missing(err);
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
