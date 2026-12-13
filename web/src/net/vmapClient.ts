/**
 * Snapshot-pinned VMAP reader (§5): direct packets need only coordinates; Range fallback shares a lazy directory.
 * Sharded worlds (§5.7) are read shard by shard: a manifest, one shared palette, and per-shard coordinate lists
 * loaded on demand around the views passed to `planShards`.
 */
import { HttpError, type FetchFn, type ShardMeta } from './api';
import {
  SHARD_MAX_COUNT, ShardTable, inShard, parseManifest, shardKey, shardOf, strongTag,
  type ShardManifest, type ShardState, type ShardView,
} from './shards';
import {
  HEADER_SIZE, LOD_LEVELS, MAX_BLOCK, compareKey, decodeDirectory, decodeHeader, decodePalette, findEntry, indexRange, unpack,
  type VmapEntry, type VmapHeader, type VmapPalette,
} from '../vmap/format';
import { MACRO_MAX_BYTES, decodeMacro } from '../vmap/macro';
import { tileShards, type OverviewMember } from './overview';
import type { TileCache } from './tileCache';

/** Default concurrent frame requests: HTTP/2 multiplexes them over one connection. */
export const DEFAULT_CONCURRENCY = 16;
export const DEFAULT_SHARD_CONCURRENCY = 8;
export const DEFAULT_SHARD_CACHE = 64;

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
/** One `/overview` answer: the image (null = empty tile) and the version the server served. */
export interface OverviewTileBody { body: Blob | null; etag: string }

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
  /** Pinned snapshot ETag (sharded worlds: the world ETag). */
  etag: string;
  /**
   * Sharded worlds only: this shard's coordinate list was (re)loaded, evicted or removed, so everything displayed
   * inside it is invalid from `snapshot` on (`superChunks` is then empty). A partial change without `shard` and
   * without `superChunks` is a palette extension: append-only, every previously fetched frame stays decodable.
   */
  shard?: { x: number; z: number };
}

export type ClientState = 'idle' | 'opening' | 'ready' | 'missing' | 'error';

/** One macro tile of a first-view prefetch (the same parameters `fetchMacro` takes). */
export interface PrefetchTile { lod: number; span: number; mx: number; mz: number }
/**
 * What the opening view will ask for first (see `VmapClient.setFirstView`): the shards under the screen centre
 * (their coordinate lists) and the centre macro tiles, most urgent first.
 */
export interface PrefetchPlan {
  shards: readonly (readonly [number, number])[];
  macro: readonly PrefetchTile[];
}
/** A prefetch never asks for more than this many coordinate lists / macro tiles. */
export const PREFETCH_MAX_SHARDS = 4;
export const PREFETCH_MAX_TILES = 4;

/**
 * One prefetched pinned response. While `promise` is pending the regular request of the same URL joins it instead
 * of asking the network twice. Afterwards the bytes live in the tile cache; without one, `bytes` keeps them until
 * the first taker (or `cancelPrefetch`).
 */
interface PrefetchSlot {
  etag: string;
  /** Shard the response belongs to (dropped when that shard's ETag moves); null = pinned to the snapshot ETag. */
  shard: string | null;
  abort: AbortController;
  promise: Promise<Uint8Array<ArrayBuffer> | null>;
  /** Without a tile cache: the fetched bytes, owned by the slot until exactly one request takes them. */
  bytes: Uint8Array<ArrayBuffer> | null;
  /** The tile cache holds its own copy: every request joining `promise` gets a private copy of its result. */
  shared: boolean;
}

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
  /** Shard manifest route (§5.7.1). Default: `…/shards` next to a `…/map.vmap` URL; null disables sharded reads. */
  shardsUrl?: string | null;
  /** Shared palette route of sharded worlds (§5.7.2). Default: `…/palette` next to a `…/map.vmap` URL. */
  paletteUrl?: string | null;
  /** 2D overview tile route (§5.8). Default: `…/overview` next to a `…/map.vmap` URL; null disables it. */
  overviewUrl?: string | null;
  /** Dimension id (0 overworld, 1 nether, 2 end) from `/meta`; sharded worlds have no VMAP header to read it from. */
  dimension?: number;
  /** Concurrent shard coordinate loads (default 8). */
  shardConcurrency?: number;
  /** Loaded shards kept outside every view, least recently used first out (default 64). */
  shardCache?: number;
  /** Concurrent frame requests (default 16). */
  concurrency?: number;
  /** Two-level cache of immutable version-pinned responses (`/macro`, `/frame`, `/coords`, `/palette`); null = none. */
  tileCache?: TileCache | null;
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

/** Waits for `p` but gives up as soon as `signal` aborts. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new CancelledError());
    signal.addEventListener('abort', abort, { once: true });
    p.then(v => { signal.removeEventListener('abort', abort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', abort); reject(e instanceof Error ? e : new Error(String(e))); });
  });
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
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
  readonly stats = {
    header: 0, directory: 0, index: 0, palette: 0, frames: 0, stale: 0, macro: 0, coords: 0, manifest: 0, shardCoords: 0,
    /** First-view prefetches started / regular requests answered by one. */
    prefetch: 0, prefetchHits: 0, overview: 0,
  };
  readonly indexUrl: string | null;
  readonly macroUrl: string | null;
  readonly coordsUrl: string | null;
  readonly frameUrl: string | null;
  readonly shardsUrl: string | null;
  readonly paletteUrl: string | null;
  readonly overviewUrl: string | null;
  /** `/overview` availability: null = not tried yet, false after a 404 (old server, unsharded world, static hosting). */
  overviewSupported: boolean | null = null;
  /** Bumped whenever a new shard table is pinned (its `seq` restarts). */
  private tableGen = 0;
  /** `/shards` availability: null = not tried yet, false after a 404 or an unusable answer (unsharded world, old server). */
  shardsSupported: boolean | null = null;
  /** Installed palette ETag of a sharded world (null for single-file snapshots, whose palette is pinned by `etag`). */
  paletteEtag: string | null = null;
  /** Non-null exactly while a sharded snapshot is pinned. */
  private table: ShardTable | null = null;
  private views: ShardView[] = [];
  /** Caller clock of the last `planShards` (retry backoff is measured on it). */
  private clock = 0;
  private scheduling = false;
  private rescheduled = false;
  private resyncing: Promise<void> | null = null;
  private resyncAbort: AbortController | null = null;
  // Deltas received while GET /shards is in flight win over that response (including deletions).
  private manifestDelta: { keys: Set<string>; palette: boolean } | null = null;
  private paletteLoad: { etag: string; abort: AbortController; promise: Promise<void> } | null = null;
  private readonly dimensionHint: number;
  private readonly shardConcurrency: number;
  private readonly shardCache: number;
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
  private readonly tileCache: TileCache | null;
  /** Armed first-view planner (one shot) and the responses it fetched ahead, by pinned URL. */
  private firstView: (() => PrefetchPlan | null) | null = null;
  private readonly prefetched = new Map<string, PrefetchSlot>();

  constructor(readonly url: string, private readonly fetchFn: FetchFn, opts: VmapClientOptions = {}) {
    this.concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
    this.tileCache = opts.tileCache ?? null;
    this.retries = opts.retries ?? 3;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1 || !Number.isSafeInteger(this.retries) || this.retries < 0)
      throw new RangeError('invalid VMAP request limits');
    this.sleep = opts.sleep ?? defaultSleep;
    this.shardConcurrency = opts.shardConcurrency ?? DEFAULT_SHARD_CONCURRENCY;
    this.shardCache = opts.shardCache ?? DEFAULT_SHARD_CACHE;
    if (!Number.isSafeInteger(this.shardConcurrency) || this.shardConcurrency < 1 || !Number.isSafeInteger(this.shardCache) || this.shardCache < 0)
      throw new RangeError('invalid shard limits');
    this.dimensionHint = opts.dimension ?? 0;
    const sibling = (name: string) => /\/map\.vmap(?=$|[?#])/.test(url) ? url.replace(/\/map\.vmap(?=$|[?#])/, `/${name}`) : null;
    this.indexUrl = opts.indexUrl !== undefined ? opts.indexUrl : sibling('index');
    this.macroUrl = opts.macroUrl !== undefined ? opts.macroUrl : sibling('macro');
    this.coordsUrl = opts.coordsUrl !== undefined ? opts.coordsUrl : sibling('coords');
    this.frameUrl = opts.frameUrl !== undefined ? opts.frameUrl : sibling('frame');
    this.shardsUrl = opts.shardsUrl !== undefined ? opts.shardsUrl : sibling('shards');
    this.paletteUrl = opts.paletteUrl !== undefined ? opts.paletteUrl : sibling('palette');
    this.overviewUrl = opts.overviewUrl !== undefined ? opts.overviewUrl : sibling('overview');
    if (!this.overviewUrl) this.overviewSupported = false;
    if (!this.macroUrl) this.macroSupported = false;
    if (!this.frameUrl) this.frameSupported = false;
    // Sharded reads need the manifest, the palette, per-shard coordinates and direct frames.
    if (!this.shardsUrl || !this.paletteUrl || !this.coordsUrl || !this.frameUrl) this.shardsSupported = false;
  }

  /** True while a sharded snapshot (§5.7) is pinned: no header/directory, coordinates arrive shard by shard. */
  get sharded(): boolean {
    return this.table !== null;
  }

  /** Dimension of the pinned snapshot: the VMAP header's, or the `/meta` hint for sharded worlds; -1 when unknown. */
  get dimension(): number {
    return this.header?.dimension ?? (this.table ? this.dimensionHint : -1);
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

  /**
   * Superchunk coordinates of the pinned snapshot (LOD0 directory order); available without the directory.
   * Sharded worlds: the coordinates of the currently loaded shards only (see `planShards`).
   */
  superChunks(): [number, number][] {
    if (this.table) return this.table.coords();
    const c = this.coords;
    const out: [number, number][] = new Array(c.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = [c[2 * i]!, c[2 * i + 1]!];
    return out;
  }

  /**
   * Sharded worlds: the loaded coordinate list of shard (x, z) (interleaved `x0, z0, …`, sorted; read-only), or
   * undefined when it is not loaded, evicted or gone. Always undefined for single-file snapshots.
   */
  shardCoords(x: number, z: number): Int32Array | undefined {
    return this.table?.at(x, z)?.coords ?? undefined;
  }

  /**
   * Version of the shard table (manifest + WebSocket deltas): changes whenever any shard ETag may have changed.
   * Null while no sharded snapshot is pinned.
   */
  get shardVersion(): string | null {
    return this.table ? `${this.tableGen}:${this.table.seq}` : null;
  }

  /** Shards (with their ETags) inside overview tile (level, x, z), in (x, z) order; null while not sharded. */
  overviewMembers(level: number, x: number, z: number): OverviewMember[] | null {
    const table = this.table;
    if (!table) return null;
    const { sx, sz, n } = tileShards(level, x, z);
    const out: OverviewMember[] = [];
    for (let dx = 0; dx < n; dx++) {
      for (let dz = 0; dz < n; dz++) {
        const s = table.at(sx + dx, sz + dz);
        if (s) out.push({ x: s.x, z: s.z, etag: s.etag });
      }
    }
    return out;
  }

  /**
   * One overview tile image (§5.8), version-pinned by `v=<etag>` (an immutable HTTP-cache hit once fetched).
   * Resolves the image bytes (null for an empty tile, 204) with the ETag the server answered for: a different one
   * means it served a newer version than the URL names. Undefined when the server has no `/overview` (404:
   * `overviewSupported` turns false and the caller falls back to 3D only). Other statuses throw `HttpError`, with
   * `retryAfterMs` from `Retry-After` when present (503 while a tile is still being generated).
   */
  async fetchOverview(level: number, x: number, z: number, etag: string, signal?: AbortSignal): Promise<OverviewTileBody | undefined> {
    if (!this.overviewUrl || this.overviewSupported === false) return undefined;
    const url = versioned(`${this.overviewUrl}?level=${level}&x=${x}&z=${z}`, etag);
    const res = await this.fetchFn(url, { signal });
    if (res.status === 404) { this.overviewSupported = false; return undefined; }
    if (res.status !== 200 && res.status !== 204) {
      const retry = Number(res.headers.get('Retry-After'));
      throw Object.assign(new HttpError(res.status, `overview ${res.status}`), Number.isFinite(retry) && retry > 0 ? { retryAfterMs: retry * 1000 } : {});
    }
    this.overviewSupported = true;
    this.stats.overview++;
    const served = res.headers.get('ETag') ?? etag;
    return { body: res.status === 204 ? null : await res.blob(), etag: served };
  }

  /** Number of superchunks in the pinned snapshot (0 while not ready); sharded worlds: the manifest total. */
  get superChunkCount(): number {
    return this.table ? this.table.total : this.coords.length / 2;
  }

  /** Directory entry, or undefined when absent or while a lazy directory is not loaded yet. */
  find(lod: number, scX: number, scZ: number): VmapEntry | undefined {
    return findEntry(this.directory, lod, scX, scZ);
  }

  /** Whether the pinned snapshot has `(lod, scX, scZ)`, answered from the coordinate list. */
  private hasFrame(lod: number, scX: number, scZ: number): boolean {
    if (!Number.isInteger(lod) || lod < 0 || lod >= LOD_LEVELS) return false;
    const shard = this.table?.forSuperChunk(scX, scZ);
    if (this.table && !shard) return false;
    const c = shard ? shard.coords : this.coords;
    if (!c) return false;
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

  /** Sharded worlds never reset globally: any reopen re-reads the manifest and refreshes only changed shards. */
  open(kind: SnapshotChange['kind'] = 'open', superChunks: [number, number][] = []): Promise<void> {
    if (kind === 'open' && this.refresh) return this.refresh.result.promise;
    if (this.table) return this.resync();
    return this.reload(kind === 'open' && this.snapshot > 0 ? 'reset' : kind, superChunks, null);
  }

  /** Capture before fetching /meta. A later WS change or disposal takes precedence over its response. */
  metaReconciler(): (etag: string) => Promise<void> {
    const epoch = this.snapshot, state = this.state, table = this.table, seq = table?.seq ?? 0;
    return async etag => {
      if (this.disposed || this.state !== state || this.table !== table) return;
      if (table) {
        // Shard loads move `snapshot` constantly; only a WS update or manifest since the capture supersedes /meta.
        if (table.seq === seq && state === 'ready' && etag !== this.etag) await this.resync();
        return;
      }
      if (this.snapshot !== epoch) return;
      if (state === 'error' || (state === 'ready' && etag !== this.etag)) await this.open('reset');
    };
  }

  /** Legacy `map_updated` (no shard list). On a sharded world it re-reads the manifest instead of resetting. */
  mapUpdated(etag: string, superChunks: [number, number][], publications?: Iterable<string>): Promise<void> {
    if (this.table) return this.resync();
    return this.reload(superChunks.length ? 'partial' : 'reset', superChunks, etag, false, publications);
  }

  /**
   * Sharded `map_updated`: `shards` lists only the affected shards (a zero count removes one). Loaded shards keep
   * their old coordinates until the new list is ready; then one `shard` change is emitted per shard. A newer
   * `paletteEtag` installs the new palette before any changed shard is announced. Not sharded: a full reset.
   */
  async updateShards(etag: string, shards: readonly ShardMeta[], paletteEtag?: string): Promise<void> {
    if (this.disposed) throw new CancelledError();
    if (this.refresh) await this.refresh.result.promise;
    const table = this.table;
    if (!table) return this.mapUpdated(etag, []);
    if (this.manifestDelta) {
      for (const s of shards) this.manifestDelta.keys.add(shardKey(s.x, s.z));
      if (paletteEtag) this.manifestDelta.palette = true;
    }
    ++table.seq;
    this.etag = etag;
    const palette = paletteEtag && paletteEtag !== this.paletteEtag ? this.wantPalette(paletteEtag) : null;
    this.applyShards(table.update(shards));
    this.scheduleShards();
    if (palette) {
      await palette.catch((e: unknown) => {
        if (e instanceof CancelledError || this.table !== table) return;
        return this.resync(); // 412 (palette grew again), 404 or a transient failure: re-read the manifest
      });
    }
  }

  /**
   * A frame referenced a palette id beyond the installed palette: re-read the manifest and install its palette.
   * Single flight (joins a running manifest refresh). Single-file snapshots pin their palette: nothing to do.
   */
  refreshPalette(): Promise<void> {
    if (this.disposed) return Promise.reject(new CancelledError());
    if (!this.table) return Promise.resolve();
    return this.resync();
  }

  /**
   * Sharded worlds: the circles (block units) whose shards should be loaded. Shards load nearest first with bounded
   * concurrency and retry backoff (measured on `now`); loaded shards outside every view are evicted LRU beyond the
   * cache size. Each load or eviction emits a `shard` change. Ignored (but remembered) for single-file snapshots.
   */
  planShards(views: readonly ShardView[], now: number): void {
    if (this.disposed) return;
    this.views = views.map(v => ({ x: v.x, z: v.z, radius: v.radius }));
    if (Number.isFinite(now)) this.clock = now;
    this.scheduleShards();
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
      // Opens and full resets ask for a shard manifest first; a 404 (old server, unsharded world) falls through.
      if (batch.kind !== 'partial' && this.shardsSupported !== false) {
        const manifest = await this.fetchManifest(signal);
        checked(signal);
        // The manifest pins every shard: the centre coordinate lists and macro tiles load next to the palette.
        if (manifest) this.startPrefetch(manifest);
        if (manifest && await this.openSharded(batch, manifest, signal)) return;
        checked(signal);
      }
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
      // Single-file snapshot: the coordinates are in, the centre macro tiles can load before the first frame.
      this.startPrefetch(null);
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
        // The open failed after its manifest was read: nothing fetched ahead for it stays in flight or parked.
        this.clearPrefetch();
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
    this.clearPrefetch();
    this.leaveShards();
  }

  /** Forgets the sharded snapshot and cancels all of its IO (manifest, palette, coordinate loads). */
  private leaveShards(): void {
    const table = this.table;
    this.table = null;
    this.paletteEtag = null;
    this.manifestDelta = null;
    this.resyncAbort?.abort();
    this.resyncAbort = null;
    this.resyncing = null;
    this.paletteLoad?.abort.abort();
    this.paletteLoad = null;
    if (table) for (const s of table.loading) s.load?.abort();
  }

  private emit(change: SnapshotChange): void {
    for (const cb of [...this.listeners]) cb(change);
  }

  /** `GET /shards`: the manifest, or null when the route/world is not sharded (404). */
  private async fetchManifest(signal: AbortSignal): Promise<ShardManifest | null> {
    const url = this.shardsUrl;
    if (!url) return null;
    for (let attempt = 0; ; attempt++) {
      checked(signal);
      this.stats.manifest++;
      let r: Response | undefined;
      let delay = Math.min(8000, 400 * 2 ** (attempt + 1));
      try {
        try { r = await this.fetchFn(url, { cache: 'no-cache', signal }); }
        catch (e) { throw new HttpError(503, `shards fetch failed: ${e}`); }
        checked(signal);
        if (r.status === 404) { this.shardsSupported = false; return null; }
        if (r.status !== 200) {
          const retry = Number(r.headers.get('Retry-After'));
          if (retry > 0) delay = Math.min(10, retry) * 1000;
          throw new HttpError(r.status, `shards: expected 200, got ${r.status}`);
        }
        const manifest = parseManifest(await r.json());
        checked(signal);
        if (!manifest) throw new HttpError(200, 'invalid shard manifest');
        this.shardsSupported = true;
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

  /** `GET /palette` pinned to `tag`: 8-byte LE `[rawSize, crc32]` header plus one Zstd frame. 412 → StaleSnapshotError. */
  private async fetchPalette(tag: string, signal: AbortSignal): Promise<VmapPalette> {
    this.stats.palette++;
    const url = versioned(this.paletteUrl!, tag);
    const res = await this.getPinned(url, tag, MAX_BLOCK + 8, signal, () => !this.disposed, 'palette');
    if (res.status === 412) throw new StaleSnapshotError('palette changed (412)');
    const body = res.bytes;
    if (!body || body.length <= 8) throw new HttpError(res.status, `palette: unusable ${res.status} response`);
    const v = new DataView(body.buffer, body.byteOffset, 8);
    const palette = decodePalette(unpack(body.subarray(8), v.getUint32(4, true), v.getUint32(0, true)));
    this.keep(url, tag, body);
    return palette;
  }

  /** Pins a sharded snapshot: manifest + palette. Returns false when the world stopped being sharded meanwhile. */
  private async openSharded(batch: Refresh, first: ShardManifest, signal: AbortSignal): Promise<boolean> {
    let manifest = first;
    let palette!: VmapPalette;
    for (let attempt = 0; ; attempt++) {
      try {
        palette = await this.fetchPalette(manifest.paletteEtag, signal);
        checked(signal);
        break;
      } catch (e) {
        checked(signal);
        if (!(e instanceof StaleSnapshotError) || attempt >= 1) throw e;
        this.stats.stale++;
        const next = await this.fetchManifest(signal);
        checked(signal);
        // Prefetched against the manifest that just proved outdated: never carried over to the next one.
        this.clearPrefetch();
        if (!next) return false;
        manifest = next;
      }
    }
    this.table = new ShardTable(manifest.shards);
    this.tableGen++;
    this.etag = manifest.worldEtag;
    this.paletteEtag = manifest.paletteEtag;
    this.palette = palette;
    this.state = 'ready';
    this.lastError = null;
    this.refresh = null;
    this.emit({ kind: batch.kind === 'open' ? 'open' : 'reset', superChunks: [], snapshot: this.snapshot, etag: manifest.worldEtag });
    batch.result.resolve();
    this.scheduleShards();
    return true;
  }

  /**
   * Single-flight manifest refresh (WS gap, legacy WS event, /meta mismatch, 412/404 on a shard route, unknown
   * palette id). Concurrent requests join the same read. Never a global reset, unless the manifest
   * itself is gone (404): then the world is rebuilt through the single-file protocol.
   */
  private resync(): Promise<void> {
    if (this.disposed) return Promise.reject(new CancelledError());
    const table = this.table;
    if (!table) return this.refresh?.result.promise ?? Promise.resolve();
    if (this.resyncing) return this.resyncing;
    const abort = this.resyncAbort = new AbortController();
    const run = async (): Promise<void> => {
      try {
        for (let attempt = 0; ; attempt++) {
          const since = table.seq;
          const delta = this.manifestDelta = { keys: new Set<string>(), palette: false };
          const m = await this.fetchManifest(abort.signal);
          checked(abort.signal);
          this.manifestDelta = null;
          if (!m) {
            if (table.seq !== since) { this.shardsSupported = true; return; }
            await this.reload('reset', [], null); return;
          }
          if (table.seq === since) this.etag = m.worldEtag;
          ++table.seq;
          this.applyShards(table.update(m.shards, true, delta.keys));
          if (delta.palette) return;
          try {
            await this.wantPalette(m.paletteEtag);
            return;
          } catch (e) {
            checked(abort.signal);
            if (e instanceof CancelledError && since + 1 !== table.seq) return;
            if (!(e instanceof StaleSnapshotError) || attempt >= 1) throw e;
          }
        }
      } finally {
        if (this.resyncAbort === abort) {
          this.resyncing = null;
          this.manifestDelta = null;
          this.resyncAbort = null;
          // Shards whose routes answered 412 may retry now: either their ETag moved on or the server agrees again.
          for (const s of table.values()) s.stale = null;
          this.scheduleShards();
        }
      }
    };
    return this.resyncing = run();
  }

  private applyShards({ changed, removed }: ReturnType<ShardTable['update']>): void {
    for (const s of changed) this.shardChanged(s);
    for (const s of removed) this.dropShard(s, true);
  }

  /**
   * Installs the palette `tag` (single flight per tag; a newer tag supersedes an older load). Append-only: a palette
   * shorter than the installed one is a late stale answer and is ignored. Emits a partial change without `shard`.
   */
  private wantPalette(tag: string): Promise<void> {
    if (tag === this.paletteEtag) return Promise.resolve();
    if (this.paletteLoad?.etag === tag) return this.paletteLoad.promise;
    this.paletteLoad?.abort.abort();
    const abort = new AbortController();
    const table = this.table;
    const promise = (async () => {
      try {
        const next = await this.fetchPalette(tag, abort.signal);
        checked(abort.signal);
        if (this.table !== table) throw new CancelledError();
        const cur = this.palette;
        if (cur && (next.blockStates.length < cur.blockStates.length || next.biomes.length < cur.biomes.length)) return;
        this.palette = next;
        this.paletteEtag = tag;
        ++this.snapshot;
        this.emit({ kind: 'partial', superChunks: [], snapshot: this.snapshot, etag: this.etag ?? tag });
      } finally {
        if (this.paletteLoad?.abort === abort) this.paletteLoad = null;
      }
    })();
    this.paletteLoad = { etag: tag, abort, promise };
    return promise;
  }

  private shardCurrent(s: ShardState, etag: string): boolean {
    return !this.disposed && this.table !== null && this.table.get(s.key) === s && s.etag === etag;
  }

  private abortLoad(s: ShardState): void {
    s.load?.abort();
    this.endLoad(s);
  }

  private endLoad(s: ShardState): void {
    s.load = null;
    s.loading = null;
    this.table?.loading.delete(s);
  }

  /** One shard event: everything displayed inside the shard is invalid from the new `snapshot` on. */
  private shardEvent(s: ShardState): void {
    ++this.snapshot;
    this.emit({ kind: 'partial', superChunks: [], snapshot: this.snapshot, etag: this.etag!, shard: { x: s.x, z: s.z } });
  }

  /** The shard ETag moved on: its old load and frame attempts can never succeed. Old coordinates stay until reload. */
  private shardChanged(s: ShardState): void {
    this.dropPrefetch(s.key);
    this.abortLoad(s);
    s.failures = 0;
    s.retryAt = -Infinity;
    s.stale = null;
    for (const q of this.queue.values()) {
      if (q.abort && shardOf(q.scX) === s.x && shardOf(q.scZ) === s.z) {
        q.abort.abort();
        q.abort = null; // re-pinned by pump() once the new coordinates are in
      }
    }
  }

  /** Evicts (or, with `remove`, deletes) a shard; emits its event when coordinates were loaded. */
  private dropShard(s: ShardState, remove: boolean): void {
    const table = this.table;
    if (!table) return;
    if (remove) this.dropPrefetch(s.key);
    this.abortLoad(s);
    const had = s.coords !== null;
    if (had) table.setCoords(s, null, null);
    if (remove) {
      table.remove(s);
      for (const q of this.queue.values()) {
        if (q.abort && shardOf(q.scX) === s.x && shardOf(q.scZ) === s.z) { q.abort.abort(); q.abort = null; }
      }
    }
    if (had) this.shardEvent(s);
  }

  private scheduleShards(): void {
    if (this.disposed || !this.table || this.state !== 'ready') return;
    if (this.scheduling) { this.rescheduled = true; return; }
    this.scheduling = true;
    try {
      for (let pass = 0; pass < 4 && this.table; pass++) {
        this.rescheduled = false;
        this.planOnce(this.table);
        if (!this.rescheduled) break;
      }
    } finally {
      this.scheduling = false;
    }
    this.pump();
  }

  private planOnce(table: ShardTable): void {
    const now = this.clock;
    const wanted = table.wanted(this.views);
    for (const s of wanted.keys()) s.used = now;
    // Out of view: stop loading; an outdated list is evicted rather than refreshed.
    for (const s of [...table.loading]) if (!wanted.has(s)) this.abortLoad(s);
    for (const s of [...table.loaded]) if (!wanted.has(s) && s.loadedEtag !== s.etag && this.table === table) this.dropShard(s, false);
    const todo = [...wanted].filter(([s]) => !s.load && s.loadedEtag !== s.etag && s.retryAt <= now && s.stale !== s.etag)
      .sort((a, b) => a[1] - b[1]);
    for (const [s] of todo) {
      if (table.loading.size >= this.shardConcurrency || this.table !== table) break;
      this.loadShard(table, s);
    }
    const idle = [...table.loaded].filter(s => !wanted.has(s));
    if (idle.length > this.shardCache) {
      idle.sort((a, b) => a.used - b.used);
      for (const s of idle.slice(0, idle.length - this.shardCache)) if (this.table === table) this.dropShard(s, false);
    }
  }

  /** Loads the coordinate list of `s.etag` (`/coords?sx=&sz=`); the previous list stays until it is installed. */
  private loadShard(table: ShardTable, s: ShardState): void {
    const etag = s.etag;
    const abort = s.load = new AbortController();
    const signal = abort.signal;
    table.loading.add(s);
    this.stats.shardCoords++;
    s.loading = (async () => {
      try {
        const url = versioned(this.coordsUrl!, etag, `sx=${s.x}&sz=${s.z}`);
        const res = await this.getPinned(url, etag, 8 + 8 * SHARD_MAX_COUNT, signal, () => this.shardCurrent(s, etag), 'coords');
        checked(signal);
        if (!this.shardCurrent(s, etag)) return;
        if (res.status === 204) {
          this.manifestDelta?.keys.add(s.key);
          this.dropShard(s, true);
          this.scheduleShards(); return;
        }
        if (res.status === 412 || res.status === 404) throw new StaleSnapshotError();
        const coords = res.bytes && decodeCoords(res.bytes, s.count);
        if (!coords || !inShard(coords, s.x, s.z)) throw new HttpError(res.status, `invalid coordinate list for shard ${s.key}`);
        this.keep(url, etag, res.bytes!);
        // New content may use palette ids that are still loading: the palette change is announced first.
        while (this.paletteLoad) await abortable(this.paletteLoad.promise.catch(() => {}), signal);
        checked(signal);
        if (!this.shardCurrent(s, etag)) return;
        this.endLoad(s);
        s.failures = 0;
        s.retryAt = -Infinity;
        s.stale = null;
        table.setCoords(s, coords, etag);
        this.shardEvent(s);
      } catch (e) {
        if (signal.aborted) return;
        if (s.load === abort) this.endLoad(s);
        s.failures++;
        s.retryAt = this.clock + Math.min(30_000, 1000 * 2 ** (s.failures - 1));
        if (e instanceof StaleSnapshotError && this.shardCurrent(s, etag)) {
          this.stats.stale++;
          s.stale = etag;
          void this.resync().catch(() => {});
        }
      } finally {
        if (!signal.aborted) {
          this.scheduleShards();
        }
      }
    })();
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
        // Only a list that decodes is cached; a refused one (possibly a bad cached copy) is forgotten.
        if (list) this.keep(versioned(this.coordsUrl!, etag), etag, bytes);
        else if (bytes) {
          this.forgetCoords(etag);
          this.disabled.add('coords');
        }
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
        this.forgetCoords(etag);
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
    const target = versioned(url, etag);
    if (route === 'coords' && this.tileCache) {
      const hit = await this.tileCache.get(target, etag);
      checked(signal);
      if (hit && hit.byteLength === size) return new Uint8Array(hit);
    }
    this.stats[route]++;
    let r: Response | undefined;
    try {
      r = await this.pinnedFetch(target, etag, signal);
      checked(signal);
      if (r.status === 412) {
        this.rejected[route] = etag;
        throw new StaleSnapshotError();
      }
      // The caller caches /coords once it decodes (`keep`).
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
    if (![1, 2, 3, 4].includes(lod) || ![8, 16].includes(span) || !Number.isSafeInteger(mx) || !Number.isSafeInteger(mz) ||
        mx < -(2 ** 31) || mx >= 2 ** 31 || mz < -(2 ** 31) || mz >= 2 ** 31) throw new RangeError('invalid macro tile');
    if (this.state !== 'ready' || !this.etag) throw new StaleSnapshotError('snapshot not ready');
    if (this.table) return this.fetchShardMacro(this.table, lod, mx, mz, span, signal ?? new AbortController().signal);
    const etag = this.etag, snapshot = this.snapshot;
    const url = versioned(this.macroUrl, etag, `lod=${lod}&mx=${mx}&mz=${mz}&span=${span}`);
    const body = await this.packet('macro', url, etag, snapshot, signal ?? new AbortController().signal);
    if (!body) return null;
    this.keepMacro(url, etag, body, lod, span, mx, mz);
    return { lod, span, mx, mz, bytes: body.buffer, etag, snapshot };
  }

  private forgetCoords(etag: string): void {
    if (this.coordsUrl) this.tileCache?.delete(versioned(this.coordsUrl, etag), etag);
  }

  /** Admits a verified pinned body into the tile cache (copied: the caller may transfer it; already cached = no-op). */
  private keep(url: string, etag: string, bytes: Uint8Array): void {
    this.tileCache?.put(url, etag, { status: 200, tag: etag, bytes });
  }

  /** Macro packets are only cached once their framing checks out (no truncated packet is ever persisted). */
  private keepMacro(url: string, etag: string, body: Uint8Array, lod: number, span: number, mx: number, mz: number): void {
    if (!this.tileCache) return;
    try {
      decodeMacro(body, { lod, span, mx, mz });
    } catch {
      return; // the worker reports the error; nothing is cached
    }
    this.keep(url, etag, body);
  }

  /**
   * Drops the cached bytes of a frame or macro tile a worker refused (corrupt in transit, CRC mismatch): the next
   * request fetches it from the network again instead of replaying the bad copy.
   */
  forget(data: FrameData | MacroData): void {
    if (!this.tileCache) return;
    if ('entry' in data) {
      if (this.frameUrl) this.tileCache.delete(versioned(this.frameUrl, data.etag, `lod=${data.entry.lod}&x=${data.entry.scX}&z=${data.entry.scZ}`), data.etag);
    } else if (this.macroUrl) {
      this.tileCache.delete(versioned(this.macroUrl, data.etag, `lod=${data.lod}&mx=${data.mx}&mz=${data.mz}&span=${data.span}`), data.etag);
    }
  }

  /**
   * A macro tile lies in exactly one shard: pin it only to that shard's ETag, never the world ETag. 412/404 refresh the manifest (never a global reset) and reject with StaleSnapshotError.
   * `snapshot` is the client snapshot when the request started.
   */
  private async fetchShardMacro(table: ShardTable, lod: number, mx: number, mz: number, span: number, signal: AbortSignal): Promise<MacroData> {
    const key = shardKey(shardOf(mx * span), shardOf(mz * span));
    let s = table.get(key);
    // Do not fetch against a pin that is about to retire: wait for the shard's coordinates or the manifest.
    if (s?.loading) await abortable(s.loading.catch(() => {}), signal);
    if (s && s.stale === s.etag && this.resyncing) await abortable(this.resyncing.catch(() => {}), signal);
    checked(signal);
    if (this.table !== table || this.state !== 'ready') throw new StaleSnapshotError();
    s = table.get(key);
    if (!s) throw new StaleSnapshotError('macro shard no longer exists');
    const etag = s.etag, snapshot = this.snapshot;
    const current = () => this.shardCurrent(s, etag);
    const url = versioned(this.macroUrl!, etag, `lod=${lod}&mx=${mx}&mz=${mz}&span=${span}`);
    const res = await this.getPinned(url, etag, MACRO_MAX_BYTES, signal, current, 'macro', () => { this.stats.macro++; });
    if (res.status === 412 || res.status === 404) {
      this.stats.stale++;
      s.stale = etag;
      void this.resync().catch(() => {});
      throw new StaleSnapshotError(`macro tile of shard ${key} changed (${res.status})`);
    }
    if (!res.bytes) throw new HttpError(res.status, `macro: unexpected ${res.status} on a sharded world`);
    this.macroSupported = true;
    this.keepMacro(url, etag, res.bytes, lod, span, mx, mz);
    return { lod, span, mx, mz, bytes: res.bytes.buffer, etag, snapshot };
  }

  /**
   * One pinned GET with transient retries. 204/400/404/405/412/501, and a 200 for another ETag, are returned
   * without a body for the caller to interpret; a 200 for `etag` carries its bytes. Throws StaleSnapshotError
   * as soon as `current()` turns false. A first-view prefetch of the same URL and ETag (in flight or done) and the
   * tile cache answer before the network does.
   */
  private async getPinned(url: string, etag: string, max: number, signal: AbortSignal, current: () => boolean, label: string,
    onAttempt?: () => void): Promise<{ status: number; tag: string | null; bytes: Uint8Array<ArrayBuffer> | null }> {
    const slot = this.prefetched.get(url);
    if (slot && slot.etag === etag) {
      const got = await abortable(slot.promise, signal);
      checked(signal);
      let bytes: Uint8Array<ArrayBuffer> | null = null;
      if (got && got.byteLength <= max) {
        // Callers transfer their buffer to a worker, so nobody may share one. With a tile cache (which holds its own
        // copy) every joiner gets a private copy; without one the slot's bytes go to exactly one taker, and anyone
        // else (a second joiner, or a slot cancelled meanwhile) falls through to the network.
        if (slot.shared) bytes = got.slice();
        else if (slot.bytes === got && this.prefetched.get(url) === slot) {
          this.prefetched.delete(url);
          slot.bytes = null;
          bytes = got;
        }
      }
      if (bytes) {
        if (!current()) throw new StaleSnapshotError();
        this.stats.prefetchHits++;
        return { status: 200, tag: etag, bytes };
      }
    }
    // Without a cache the request leaves in this very turn (no extra microtask hop).
    const hit = this.tileCache ? await this.cached(url, etag, max, signal) : null;
    if (hit) {
      if (!current()) throw new StaleSnapshotError();
      return { status: 200, tag: etag, bytes: hit };
    }
    return this.fetchPinned(url, etag, max, signal, current, label, this.retries, onAttempt);
  }

  /** Immutable for this ETag: an L1/L2 hit skips the network (the returned buffer is a private copy). */
  private async cached(url: string, etag: string, max: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
    const cache = this.tileCache;
    if (!cache) return null;
    const hit = await cache.get(url, etag);
    checked(signal);
    return hit && hit.byteLength <= max ? new Uint8Array(hit) : null;
  }

  /** The network half of `getPinned`. */
  private async fetchPinned(url: string, etag: string, max: number, signal: AbortSignal, current: () => boolean, label: string,
    retries: number, onAttempt?: () => void): Promise<{ status: number; tag: string | null; bytes: Uint8Array<ArrayBuffer> | null }> {
    for (let attempt = 0; ; attempt++) {
      checked(signal);
      onAttempt?.();
      let r: Response | undefined;
      let delay = Math.min(8000, 400 * 2 ** (attempt + 1));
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

  /**
   * Arms the first-view prefetch of this client (one shot): `plan` is called once, as soon as the versions are
   * known (the shard manifest of a sharded world, the pinned snapshot of a single-file one), and the centre
   * coordinate lists and macro tiles it names are fetched right away, in parallel with the palette, instead of
   * waiting for the first rendered frame to ask for them.
   *
   * The channel is separate from the regular loads: it touches no shard state, never holds a frame or macro
   * request back, and never reaches a worker. Each response is pinned to the ETag the manifest (or snapshot) gave
   * it, validated, and parked in the tile cache (or, without one, in a slot): the regular request for the same
   * URL under the same ETag then answers without the network; any other version can never match it. A shard whose
   * ETag moves, a retired snapshot, `cancelPrefetch` and `dispose` abort and drop it at once.
   */
  setFirstView(plan: (() => PrefetchPlan | null) | null): void {
    this.firstView = plan;
  }

  /** Prefetched responses in flight or parked in a slot. */
  get prefetching(): number {
    return this.prefetched.size;
  }

  /** Disarms the planner and drops whatever it fetched (camera moved away, resources reloaded, first view shown). */
  cancelPrefetch(): void {
    this.firstView = null;
    this.clearPrefetch();
  }

  private clearPrefetch(): void {
    if (!this.prefetched.size) return;
    const slots = [...this.prefetched.values()];
    this.prefetched.clear();
    for (const slot of slots) {
      slot.bytes = null;
      slot.abort.abort();
    }
  }

  private dropPrefetch(shard: string): void {
    for (const [url, slot] of this.prefetched) {
      if (slot.shard !== shard) continue;
      this.prefetched.delete(url);
      slot.bytes = null;
      slot.abort.abort();
    }
  }

  /** Runs the armed planner against `manifest` (sharded) or the pinned single-file snapshot (null). */
  private startPrefetch(manifest: ShardManifest | null): void {
    const planner = this.firstView;
    if (!planner || this.disposed) return;
    this.firstView = null;
    let plan: PrefetchPlan | null;
    try { plan = planner(); } catch { return; }
    if (!plan) return;
    const tiles = plan.macro.filter(t => [1, 2, 3, 4].includes(t.lod) && [8, 16].includes(t.span) &&
      Number.isSafeInteger(t.mx) && Number.isSafeInteger(t.mz) && Math.abs(t.mx) < 2 ** 31 && Math.abs(t.mz) < 2 ** 31)
      .slice(0, PREFETCH_MAX_TILES);
    const macro = this.macroUrl !== null && this.macroSupported !== false;
    const macroUrl = (t: PrefetchTile, etag: string) => versioned(this.macroUrl!, etag, `lod=${t.lod}&mx=${t.mx}&mz=${t.mz}&span=${t.span}`);
    // A packet whose framing does not check out (truncated in transit) is dropped here: the regular request then
    // fetches a fresh one instead of handing the bad copy to a worker.
    const macroOk = (t: PrefetchTile, url: string, etag: string, body: Uint8Array<ArrayBuffer>) => {
      try { decodeMacro(body, t); } catch { return false; }
      this.keep(url, etag, body);
      return true;
    };
    if (!manifest) {
      const etag = this.etag;
      if (!macro || !etag || this.table) return;
      for (const t of tiles) {
        // Only tiles holding a superchunk exist; an empty one would be answered with an error.
        if (!this.tileHasCoords(t)) continue;
        const url = macroUrl(t, etag);
        this.prefetch(url, etag, null, MACRO_MAX_BYTES, 'macro', body => macroOk(t, url, etag, body));
      }
      return;
    }
    if (!this.coordsUrl) return;
    const byKey = new Map(manifest.shards.map(m => [shardKey(m.x, m.z), m] as const));
    for (const [sx, sz] of plan.shards.slice(0, PREFETCH_MAX_SHARDS)) {
      const m = byKey.get(shardKey(sx, sz));
      if (!m || !m.count) continue;
      const url = versioned(this.coordsUrl, m.etag, `sx=${m.x}&sz=${m.z}`);
      this.prefetch(url, m.etag, shardKey(m.x, m.z), 8 + 8 * SHARD_MAX_COUNT, 'coords', body => {
        const coords = decodeCoords(body, m.count);
        if (!coords || !inShard(coords, m.x, m.z)) return false;
        this.keep(url, m.etag, body);
        return true;
      });
    }
    if (!macro) return;
    for (const t of tiles) {
      // A macro tile lies in exactly one shard and is pinned to that shard's ETag.
      const m = byKey.get(shardKey(shardOf(t.mx * t.span), shardOf(t.mz * t.span)));
      if (!m || !m.count) continue;
      const url = macroUrl(t, m.etag);
      this.prefetch(url, m.etag, shardKey(m.x, m.z), MACRO_MAX_BYTES, 'macro', body => macroOk(t, url, m.etag, body));
    }
  }

  /** Whether the single-file snapshot has a superchunk inside macro tile `t`. */
  private tileHasCoords(t: PrefetchTile): boolean {
    const c = this.coords, x0 = t.mx * t.span, z0 = t.mz * t.span;
    for (let i = 0; i < c.length; i += 2) {
      const x = c[i]!, z = c[i + 1]!;
      if (x >= x0 && x < x0 + t.span && z >= z0 && z < z0 + t.span) return true;
    }
    return false;
  }

  /**
   * Fetches one pinned URL ahead of its regular request (single try, no retries: a failure just leaves the regular
   * path to do its own work). `admit` validates the body and puts it into the tile cache; a body it refuses is
   * dropped. Anything but a 200 for `etag` — including a 412 — is dropped silently: the regular request
   * will get, and handle, the authoritative answer.
   */
  private prefetch(url: string, etag: string, shard: string | null, max: number, label: string,
    admit: (body: Uint8Array<ArrayBuffer>) => boolean): void {
    if (this.prefetched.has(url)) return;
    const abort = new AbortController(), signal = abort.signal;
    const slot: PrefetchSlot = { etag, shard, abort, bytes: null, shared: false, promise: Promise.resolve(null) };
    const live = () => !this.disposed && this.prefetched.get(url) === slot;
    this.prefetched.set(url, slot);
    this.stats.prefetch++;
    slot.promise = (async () => {
      try {
        let body = this.tileCache ? await this.cached(url, etag, max, signal) : null;
        if (!body) body = (await this.fetchPinned(url, etag, max, signal, live, label, 0)).bytes;
        if (!body || !live() || !admit(body)) return null;
        // With a tile cache the validated bytes are in L1 now: the slot only bridged the request in flight.
        if (this.tileCache) { slot.shared = true; this.prefetched.delete(url); }
        else slot.bytes = body;
        return body;
      } catch {
        return null;
      } finally {
        if (!slot.bytes && this.prefetched.get(url) === slot) this.prefetched.delete(url);
      }
    })();
  }

  /** Both optional packet routes share retry, version checks and capability detection.
   * null = no frame (204); undefined = unsupported, use the directory/Range path. */
  private async packet(route: 'frame' | 'macro', url: string, etag: string, snapshot: number, signal: AbortSignal) {
    const flag = route === 'macro' ? 'macroSupported' : 'frameSupported';
    const max = route === 'macro' ? MACRO_MAX_BYTES : MAX_BLOCK + 8;
    const current = () => !this.disposed && this.snapshot === snapshot && this.etag === etag;
    const res = await this.getPinned(url, etag, max, signal, current, route, route === 'macro' ? () => { this.stats.macro++; } : undefined);
    if (res.status === 412) {
      const prev = this.packetRejected[route];
      if (prev?.etag === etag && prev.snapshot !== snapshot) { this[flag] = false; return undefined; }
      this.packetRejected[route] = { etag, snapshot };
      if (route === 'macro') { this.stats.stale++; void this.open('reset').catch(() => {}); }
      throw new StaleSnapshotError(); // queued /frame requests are re-pinned by start()
    }
    if (res.bytes) { this[flag] = true; return res.bytes; }
    if (route === 'frame' && res.status === 204 && res.tag === etag) { this[flag] = true; return null; }
    if (route === 'macro' && res.status === 204) throw new HttpError(204, 'macro: expected 200, got 204');
    this[flag] = false;
    return undefined;
  }

  private async fetchFrame(q: QueuedRequest, etag: string, snapshot: number, signal: AbortSignal): Promise<FrameData | null | undefined> {
    const url = versioned(this.frameUrl!, etag, `lod=${q.lod}&x=${q.scX}&z=${q.scZ}`);
    const body = await this.packet('frame', url, etag, snapshot, signal);
    if (!body) return body;
    const data = this.frameData(q, body, etag, snapshot);
    this.keep(url, etag, body);
    return data;
  }

  /** Sharded frame pinned to the shard ETag. 412/404 → StaleSnapshotError (the caller refreshes the manifest). */
  private async fetchShardFrame(q: QueuedRequest, s: ShardState, etag: string, snapshot: number, signal: AbortSignal): Promise<FrameData | null> {
    const url = versioned(this.frameUrl!, etag, `lod=${q.lod}&x=${q.scX}&z=${q.scZ}`);
    const res = await this.getPinned(url, etag, MAX_BLOCK + 8, signal, () => this.shardCurrent(s, etag), 'frame');
    if (res.status === 204) return null;
    if (res.status === 412 || res.status === 404) throw new StaleSnapshotError(`shard ${s.key} changed (${res.status})`);
    if (!res.bytes) throw new HttpError(res.status, `frame: unexpected ${res.status} on a sharded world`);
    this.frameSupported = true;
    const data = this.frameData(q, res.bytes, etag, snapshot);
    this.keep(url, etag, res.bytes);
    return data;
  }

  private frameData(q: QueuedRequest, body: Uint8Array<ArrayBuffer>, etag: string, snapshot: number): FrameData {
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
  get loadingShardCoords(): boolean { return !!this.table?.loading.size; }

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
    if (!this.table && this.state === 'ready' && !this.directoryLoaded && !direct) {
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
      let shard: ShardState | undefined;
      for (const q of this.queue.values()) {
        if (q.abort || (best && q.priority >= best.priority)) continue;
        const s = this.table?.forSuperChunk(q.scX, q.scZ);
        if (s && (s.load || s.stale === s.etag)) continue;
        best = q;
        shard = s;
      }
      if (!best) return;
      const entry = direct ? undefined : this.find(best.lod, best.scX, best.scZ);
      if (direct || this.table ? !this.hasFrame(best.lod, best.scX, best.scZ) : !entry) {
        this.queue.delete(best.key);
        best.result.resolve(null);
      } else void this.start(best, entry, shard);
    }
  }

  private async start(q: QueuedRequest, entry?: VmapEntry, shard?: ShardState): Promise<void> {
    const controller = q.abort = new AbortController();
    const signal = controller.signal;
    const etag = shard?.etag ?? this.etag!;
    const snapshot = this.snapshot;
    this.active++;
    this.stats.frames++;
    try {
      let frame: FrameData | null | undefined;
      if (shard) frame = await this.fetchShardFrame(q, shard, etag, snapshot, signal);
      else if (entry) {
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
        if (shard ? !this.shardCurrent(shard, etag) : this.snapshot !== snapshot || this.etag !== etag) { q.abort = null; return; }
        this.stats.stale++;
        if (++q.reloads > 8) {
          this.queue.delete(q.key);
          q.result.reject(err);
        }
        if (shard) {
          q.abort = null;
          shard.stale = etag;
          void this.resync().catch(() => {});
          return;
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
    this.firstView = null;
    this.dropSnapshot();
    this.state = 'idle';
  }
}
