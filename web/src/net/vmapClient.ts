/**
 * Snapshot-pinned VMAP reader (§5): direct packets need only coordinates; Range fallback shares a lazy directory.
 * Sharded worlds (§5.7) are read shard by shard: a manifest, one shared palette, and per-shard coordinate lists
 * loaded on demand around the views passed to `planShards`.
 */
import { HttpError, type FetchFn, type ShardMeta } from './api';
import {
  SHARD_MAX_COUNT, ShardTable, coordKey, inShard, shardKey, shardOf,
  type ShardManifest, type ShardState, type ShardView,
} from './shards';
import {
  LOD_LEVELS, MAX_BLOCK, compareKey, decodePalette, findEntry, unpack,
  type VmapEntry, type VmapHeader, type VmapPalette,
} from '../vmap/format';
import { MACRO_LODS, MACRO_MAX_BYTES, MACRO_SPANS } from '../vmap/macro';
import { tileShards, type OverviewMember } from './overview';
import type { TileCache } from './tileCache';
import { retryAfterMs, retryDelay } from './retry';
import {
  CancelledError, StaleSnapshotError, abortable, checked, decodeCoords, deferred, frameData, frameUrl, macroUrl,
  shardCoordsUrl, versioned, type FrameCoords, type FrameData, type MacroData,
} from './vmapProtocol';
import { SnapshotReader, classify, sameCoords, type Refresh, type Snapshot, type SnapshotChange } from './vmapSnapshot';
import { VmapTiles, type PrefetchPlan } from './vmapTiles';
import { RangeRejected, VmapTransport } from './vmapTransport';

export { CancelledError, StaleSnapshotError, decodeCoords, type FrameData, type MacroData, type PrefetchTile } from './vmapProtocol';
export type { SnapshotChange } from './vmapSnapshot';
export { PREFETCH_MAX_SHARDS, PREFETCH_MAX_TILES, type PrefetchPlan } from './vmapTiles';

/** Default concurrent frame requests: HTTP/2 multiplexes them over one connection. */
export const DEFAULT_CONCURRENCY = 16;
export const DEFAULT_SHARD_CONCURRENCY = 8;
export const DEFAULT_SHARD_CACHE = 64;

/** One `/overview` answer: the image (null = empty tile) and the version the server served. */
export interface OverviewTileBody { body: Blob | null; etag: string }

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

const NO_COORDS = new Int32Array(0);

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
  private readonly transport: VmapTransport;
  private readonly tiles: VmapTiles;
  private readonly reader: SnapshotReader;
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
  private versionSeq = -1;
  private versionKey = '';
  /** `/shards` availability: null = not tried yet, false after a 404 or an unusable answer (unsharded world, old server). */
  shardsSupported: boolean | null = null;
  /** Installed palette ETag of a sharded world (null for single-file snapshots, whose palette is pinned by `etag`). */
  paletteEtag: string | null = null;
  /** Non-null exactly while a sharded snapshot is pinned. */
  private table: ShardTable | null = null;
  private views: ShardView[] = [];
  /** Caller clock of the last `planShards` (retry backoff is measured on it). */
  private clock = 0;
  private shardRetryAt = Infinity;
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
  /** `/macro` availability: null = not tried yet, false after a 404 or an unusable answer (static hosting). */
  macroSupported: boolean | null = null;
  // Only a second 412 on a *rebuilt* snapshot with the same ETag disables that packet route.
  private readonly packetRejected: Partial<Record<'macro' | 'frame', { etag: string; snapshot: number }>> = {};
  /** Armed first-view planner (one shot). */
  private firstView: ((opening?: AbortSignal) => PrefetchPlan | null) | null = null;
  /** Only overview probes may see a manifest before its palette is pinned. */
  private preview: { table?: ShardTable; abort: AbortController } | null = null;

  constructor(readonly url: string, private readonly fetchFn: FetchFn, opts: VmapClientOptions = {}) {
    this.concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
    const retries = opts.retries ?? 3;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1 || !Number.isSafeInteger(retries) || retries < 0)
      throw new RangeError('invalid VMAP request limits');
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

    this.transport = new VmapTransport(url, fetchFn, this.stats, retries, opts.sleep);
    this.tiles = new VmapTiles(this.transport, opts.tileCache ?? null, this.stats, this.coordsUrl, this.macroUrl, this.frameUrl);
    this.reader = new SnapshotReader(this.transport, this.tiles, this.stats, this.coordsUrl, this.indexUrl);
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
   * For the overview only: includes the opening manifest while its palette is downloading.
   */
  get shardVersion(): string | null {
    const table = this.table ?? this.preview?.table;
    if (!table) return null;
    if (this.versionSeq !== table.seq) {
      this.versionSeq = table.seq;
      this.versionKey = `${this.tableGen}:${this.versionSeq}`;
    }
    return this.versionKey;
  }

  hasOverview(level: number, x: number, z: number): boolean {
    const { sx, sz, n } = tileShards(level, x, z);
    return (this.table ?? this.preview?.table)?.intersects(sx, sz, n) ?? false;
  }

  /** Shards (with their ETags) inside overview tile (level, x, z), in (x, z) order; null while not sharded. */
  overviewMembers(level: number, x: number, z: number): OverviewMember[] | null {
    const table = this.table ?? this.preview?.table;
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
    if (signal) checked(signal);
    if (res.status === 404) { this.overviewSupported = false; return undefined; }
    if (res.status !== 200 && res.status !== 204) {
      const wait = retryAfterMs(res.headers);
      throw Object.assign(new HttpError(res.status, `overview ${res.status}`), wait === null ? {} : { retryAfterMs: wait });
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

  /** Stationary camera: advance the retry clock without rebuilding identical shard circles. */
  tickShards(now: number): void {
    this.clock = now;
    if (now >= this.shardRetryAt) this.scheduleShards();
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
    this.abortFrameAttempts();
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
        if (manifest && await this.openSharded(batch, manifest, signal)) return;
        checked(signal);
      }
      let next: Snapshot;
      for (let changes = 0; ; changes++) {
        try {
          next = await this.reader.loadOnce(signal, etag => {
            // After a 416, a changed header pin retires display data before any metadata IO.
            if (batch.recheck && batch.kind === 'partial' && etag !== batch.target) this.escalate(batch);
            return this.macroSupported !== false;
          });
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
      this.emit(event);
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
        this.discardPreview();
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
    this.discardPreview();
    this.leaveShards();
  }

  private discardPreview(): void {
    this.tiles.clearPrefetch();
    const preview = this.preview;
    this.preview = null;
    preview?.abort.abort();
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

  private fetchManifest(signal: AbortSignal): Promise<ShardManifest | null> {
    return this.transport.fetchManifest(this.shardsUrl, signal, available => { this.shardsSupported = available; });
  }

  /** `GET /palette` pinned to `tag`: 8-byte LE `[rawSize, crc32]` header plus one Zstd frame. 412 → StaleSnapshotError. */
  private async fetchPalette(tag: string, signal: AbortSignal, onAttempt?: () => void): Promise<VmapPalette> {
    this.stats.palette++;
    const url = versioned(this.paletteUrl!, tag);
    const res = await this.tiles.getPinned(url, tag, MAX_BLOCK + 8, signal, () => !this.disposed, 'palette', onAttempt);
    if (res.status === 412) throw new StaleSnapshotError('palette changed (412)');
    const body = res.bytes;
    const unusable = () => new HttpError(res.status, `palette: unusable ${res.status} response`);
    if (!body) throw unusable();
    return this.tiles.admit(url, tag, body, () => {
      if (body.length <= 8) throw unusable();
      const v = new DataView(body.buffer, body.byteOffset, 8);
      return decodePalette(unpack(body.subarray(8), v.getUint32(4, true), v.getUint32(0, true)));
    });
  }

  private newShardTable(manifest: ShardManifest): ShardTable {
    this.tableGen++;
    this.versionSeq = -1;
    return new ShardTable(manifest.shards);
  }

  /** Pins a sharded snapshot: manifest + palette. Returns false when the world stopped being sharded meanwhile. */
  private async openSharded(batch: Refresh, first: ShardManifest, signal: AbortSignal): Promise<boolean> {
    let manifest = first;
    let palette!: VmapPalette;
    for (let attempt = 0; ; attempt++) {
      try {
        // Overview bypasses TileCache. Don't let it take connection slots while the palette
        // still waits for disk. A cache hit needs no preview; retries keep the same version.
        if (!attempt && this.firstView && this.overviewSupported !== false) {
          this.preview = { abort: new AbortController() };
        }
        const preview = this.preview;
        const pending = this.fetchPalette(manifest.paletteEtag, signal, preview ? () => {
          preview.table ??= this.newShardTable(manifest);
        } : undefined);
        if (!attempt && this.firstView) this.startPrefetch(manifest);
        palette = await pending;
        checked(signal);
        break;
      } catch (e) {
        checked(signal);
        if (!(e instanceof StaleSnapshotError) || attempt >= 1) throw e;
        this.stats.stale++;
        this.discardPreview();
        const next = await this.fetchManifest(signal);
        checked(signal);
        if (!next) return false;
        manifest = next;
      }
    }
    // Keep overview tasks, bitmaps and negative probes when promoting a network preview.
    this.table = this.preview?.table ?? this.newShardTable(manifest);
    this.preview = null;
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
    this.tiles.dropPrefetch(s.key);
    this.abortLoad(s);
    s.failures = 0;
    s.retryAt = -Infinity;
    s.stale = null;
    this.abortFrameAttempts(s);
  }

  /** Keep the queued requests; pump() will pin fresh attempts once the new coordinates are in. */
  private abortFrameAttempts(shard?: ShardState): void {
    for (const q of this.queue.values()) {
      if (!q.abort || (shard && (shardOf(q.scX) !== shard.x || shardOf(q.scZ) !== shard.z))) continue;
      q.abort.abort();
      q.abort = null;
    }
  }

  /** Evicts (or, with `remove`, deletes) a shard; emits its event when coordinates were loaded. */
  private dropShard(s: ShardState, remove: boolean): void {
    const table = this.table;
    if (!table) return;
    if (remove) this.tiles.dropPrefetch(s.key);
    this.abortLoad(s);
    const had = s.coords !== null;
    if (had) table.setCoords(s, null, null);
    if (remove) {
      table.remove(s);
      this.abortFrameAttempts(s);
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
    this.shardRetryAt = Infinity;
    for (const s of wanted.keys()) {
      s.used = now;
      if (!s.load && s.loadedEtag !== s.etag && s.retryAt > now) this.shardRetryAt = Math.min(this.shardRetryAt, s.retryAt);
    }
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
        const url = shardCoordsUrl(this.coordsUrl!, etag, s.x, s.z);
        const res = await this.tiles.getPinned(url, etag, 8 + 8 * SHARD_MAX_COUNT, signal, () => this.shardCurrent(s, etag), 'coords');
        checked(signal);
        if (!this.shardCurrent(s, etag)) return;
        if (res.status === 204) {
          this.manifestDelta?.keys.add(s.key);
          this.dropShard(s, true);
          this.scheduleShards(); return;
        }
        if (res.status === 412 || res.status === 404) throw new StaleSnapshotError();
        const invalid = () => new HttpError(res.status, `invalid coordinate list for shard ${s.key}`);
        const { bytes } = res;
        if (!bytes) throw invalid();
        const coords = this.tiles.admit(url, etag, bytes, () => {
          const list = decodeCoords(bytes, s.count);
          if (!list || !inShard(list, s.x, s.z)) throw invalid();
          return list;
        });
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
        s.retryAt = this.clock + retryDelay(s.failures, 1000, 30_000, 1);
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

  private async loadDirectory(): Promise<void> {
    const { signal } = this.dirLoad = new AbortController();
    const etag = this.etag!;
    try {
      const dir = await this.reader.fetchDirectory(etag, this.length, this.header!, signal);
      checked(signal);
      if (!sameCoords(dir, this.coords)) {
        this.reader.rejectCoords(etag);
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

  request(lod: number, scX: number, scZ: number, priority: number): Promise<FrameData | null> {
    return this.enqueue(frameKey(lod, scX, scZ), lod, scX, scZ, priority);
  }

  private enqueue(key: string, lod: number, scX: number, scZ: number, priority: number): Promise<FrameData | null> {
    if (this.disposed) return Promise.reject(new CancelledError());
    if (this.state === 'error' || this.state === 'missing') return Promise.reject(this.lastError);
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
   * LOD0 frame of one superchunk for a coordinate pick; null when it has none. Outside the stream's queue, so a replan
   * cannot cancel it, and it works while only the 2D map is shown (no shard coordinates loaded).
   */
  async fetchExact(scX: number, scZ: number, signal: AbortSignal): Promise<FrameData | null> {
    if (this.disposed || this.state !== 'ready' || !this.etag) throw new StaleSnapshotError('snapshot not ready');
    const at = { lod: 0, scX, scZ };
    if (this.table) {
      const load = async () => {
        const s = this.table?.forSuperChunk(scX, scZ);
        return s ? this.fetchShardFrame(at, s, s.etag, this.snapshot, signal) : null;
      };
      try { return await load(); }
      catch (e) {
        // The shard was republished: read the manifest and ask once more for its current version.
        if (!(e instanceof StaleSnapshotError)) throw e;
        await abortable(this.resync(), signal);
        return load();
      }
    }
    const direct = this.frameUrl && this.frameSupported !== false
      ? await this.fetchFrame(at, this.etag, this.snapshot, signal) : undefined;
    // Its own queue key: the stream neither cancels this request nor transfers its bytes to a worker first.
    return direct === undefined ? abortable(this.enqueue(`exact:${frameKey(0, scX, scZ)}`, 0, scX, scZ, 0), signal) : direct;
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
    if (!MACRO_LODS.includes(lod) || !MACRO_SPANS.includes(span) || !Number.isSafeInteger(mx) || !Number.isSafeInteger(mz) ||
        mx < -(2 ** 31) || mx >= 2 ** 31 || mz < -(2 ** 31) || mz >= 2 ** 31) throw new RangeError('invalid macro tile');
    if (this.state !== 'ready' || !this.etag) throw new StaleSnapshotError('snapshot not ready');
    if (this.table) return this.fetchShardMacro(this.table, lod, mx, mz, span, signal ?? new AbortController().signal);
    const etag = this.etag, snapshot = this.snapshot;
    const tile = { lod, span, mx, mz };
    const url = macroUrl(this.macroUrl, etag, tile);
    const body = await this.packet('macro', url, etag, snapshot, signal ?? new AbortController().signal);
    if (!body) return null;
    this.tiles.keepMacro(url, etag, body, tile);
    return { lod, span, mx, mz, bytes: body.buffer, etag, snapshot };
  }

  /**
   * Drops the cached bytes of a frame or macro tile a worker refused (corrupt in transit, CRC mismatch): the next
   * request fetches it from the network again instead of replaying the bad copy.
   */
  forget(data: FrameData | MacroData): void {
    this.tiles.forget(data);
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
    const tile = { lod, span, mx, mz };
    const url = macroUrl(this.macroUrl!, etag, tile);
    const res = await this.tiles.getPinned(url, etag, MACRO_MAX_BYTES, signal, current, 'macro', () => { this.stats.macro++; });
    if (res.status === 412 || res.status === 404) {
      this.stats.stale++;
      s.stale = etag;
      void this.resync().catch(() => {});
      throw new StaleSnapshotError(`macro tile of shard ${key} changed (${res.status})`);
    }
    if (!res.bytes) throw new HttpError(res.status, `macro: unexpected ${res.status} on a sharded world`);
    this.macroSupported = true;
    this.tiles.keepMacro(url, etag, res.bytes, tile);
    return { lod, span, mx, mz, bytes: res.bytes.buffer, etag, snapshot };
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
  setFirstView(plan: ((opening?: AbortSignal) => PrefetchPlan | null) | null): void {
    this.firstView = plan;
  }

  /** Prefetched responses in flight or parked in a slot. */
  get prefetching(): number {
    return this.tiles.prefetching;
  }

  /** Disarms the planner and drops whatever it fetched (camera moved away, resources reloaded, first view shown). */
  cancelPrefetch(): void {
    this.firstView = null;
    this.tiles.clearPrefetch();
  }

  /** Runs the armed planner against `manifest` (sharded) or the pinned single-file snapshot (null). */
  private startPrefetch(manifest: ShardManifest | null): void {
    const planner = this.firstView;
    if (!planner || this.disposed) return;
    this.firstView = null;
    let plan: PrefetchPlan | null;
    try { plan = planner(this.preview?.abort.signal); } catch { return; }
    if (!plan || this.disposed) return;
    const source = manifest ?? (!this.table && this.etag ? { etag: this.etag, coords: this.coords } : null);
    if (source) this.tiles.startPrefetch(plan, source, this.macroSupported);
  }

  /** Both optional packet routes share retry, version checks and capability detection.
   * null = no frame (204); undefined = unsupported, use the directory/Range path. */
  private async packet(route: 'frame' | 'macro', url: string, etag: string, snapshot: number, signal: AbortSignal) {
    const flag = route === 'macro' ? 'macroSupported' : 'frameSupported';
    const max = route === 'macro' ? MACRO_MAX_BYTES : MAX_BLOCK + 8;
    const current = () => !this.disposed && this.snapshot === snapshot && this.etag === etag;
    const res = await this.tiles.getPinned(url, etag, max, signal, current, route, route === 'macro' ? () => { this.stats.macro++; } : undefined);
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

  private async fetchFrame(q: FrameCoords, etag: string, snapshot: number, signal: AbortSignal): Promise<FrameData | null | undefined> {
    const url = frameUrl(this.frameUrl!, etag, q);
    const body = await this.packet('frame', url, etag, snapshot, signal);
    if (!body) return body;
    const data = frameData(q, body, etag, snapshot);
    this.tiles.keep(url, etag, body);
    return data;
  }

  /** Sharded frame pinned to the shard ETag. 412/404 → StaleSnapshotError (the caller refreshes the manifest). */
  private async fetchShardFrame(q: FrameCoords, s: ShardState, etag: string, snapshot: number, signal: AbortSignal): Promise<FrameData | null> {
    const url = frameUrl(this.frameUrl!, etag, q);
    const res = await this.tiles.getPinned(url, etag, MAX_BLOCK + 8, signal, () => this.shardCurrent(s, etag), 'frame');
    if (res.status === 204) return null;
    if (res.status === 412 || res.status === 404) throw new StaleSnapshotError(`shard ${s.key} changed (${res.status})`);
    if (!res.bytes) throw new HttpError(res.status, `frame: unexpected ${res.status} on a sharded world`);
    this.frameSupported = true;
    const data = frameData(q, res.bytes, etag, snapshot);
    this.tiles.keep(url, etag, res.bytes);
    return data;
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
        const { bytes } = await this.transport.range(entry.dataOffset, entry.compressedSize, etag, this.length, signal);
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
