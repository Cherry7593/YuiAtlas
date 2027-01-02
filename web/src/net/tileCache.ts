/**
 * Two-level cache for immutable, version-pinned VMAP responses (`/macro`, `/frame`, `/coords`, `/palette`
 * carrying `v=<etag>` of the pinned snapshot or shard):
 *
 * - L1: in-memory LRU of compressed bytes (default 48 MiB). Every hit returns an independent copy
 *   (`slice(0)`): callers transfer buffers to mesh workers, which detaches them, and the cached original must
 *   survive that. Panning back, zooming or switching quality reuses GPU-evicted tiles with zero network latency.
 * - L2: the browser Cache API (`yuiatlas-tiles-v1`), written asynchronously, so a reload or the next day's visit
 *   draws from disk. Entries beyond `maxEntries`, or beyond the estimated `maxL2Bytes`, are trimmed lazily, oldest
 *   first. Pending writes are bounded in bytes (`maxPendingBytes`, and `maxWriteBytes` per entry): a tile that
 *   does not fit simply skips L2, so a slow disk can never pin more than that many megabytes of evicted L1
 *   buffers, and nothing on the request path ever waits for a write.
 *
 * Mutable routes (`/shards`, `/meta`, `/players`, …), unpinned URLs and anything but a 200 for the pinned ETag are
 * never admitted. Missing `caches` (insecure context, Node), private-mode exceptions or a full quota silently degrade
 * to L1 / network: no method of this class ever throws or rejects.
 */

export const TILE_CACHE_NAME = 'yuiatlas-tiles-v1';
export const TILE_CACHE_L1_BYTES = 48 * 1024 * 1024;
/** L1 budgets of low-memory devices (`navigator.deviceMemory` <= 4 GiB / <= 2 GiB). The persistent L2 is unchanged. */
export const TILE_CACHE_L1_BYTES_MID = 24 * 1024 * 1024;
export const TILE_CACHE_L1_BYTES_LOW = 16 * 1024 * 1024;
export const TILE_CACHE_L2_ENTRIES = 1200;
/** Estimated byte ceiling of the persistent L2 (the entry limit alone let 1,200 dense tiles grow unbounded). */
export const TILE_CACHE_L2_BYTES = 192 * 1024 * 1024;
/** Bytes of L2 writes that may wait for the disk at once; `_LOW` on devices with <= 4 GiB of RAM. */
export const TILE_CACHE_PENDING_BYTES = 16 * 1024 * 1024;
export const TILE_CACHE_PENDING_BYTES_LOW = 8 * 1024 * 1024;
/** Assumed size of an L2 entry written by an earlier visit until this one has measured its own average. */
export const TILE_CACHE_ENTRY_ESTIMATE = 96 * 1024;

/**
 * L1 byte budget for a device with `memoryGb` GiB of RAM (undefined when the browser does not tell: the full
 * 48 MiB). Low-memory devices keep fewer compressed tiles in the JS heap; evicted ones are re-read from the
 * Cache API (disk) instead of the network, so panning back stays cheap.
 */
export function tileCacheBytesFor(memoryGb: number | undefined): number {
  if (memoryGb === undefined || !(memoryGb > 0)) return TILE_CACHE_L1_BYTES;
  return memoryGb <= 2 ? TILE_CACHE_L1_BYTES_LOW : memoryGb <= 4 ? TILE_CACHE_L1_BYTES_MID : TILE_CACHE_L1_BYTES;
}
/** Pending-write byte budget for a device with `memoryGb` GiB of RAM (unknown = the regular 16 MiB). */
export function tileCachePendingBytesFor(memoryGb: number | undefined): number {
  return memoryGb !== undefined && memoryGb > 0 && memoryGb <= 4 ? TILE_CACHE_PENDING_BYTES_LOW : TILE_CACHE_PENDING_BYTES;
}
/** An L2 trim keeps this fraction of `maxEntries`, so the next ones stay rare. */
const TRIM_KEEP = 0.9;
/** A write refused by the storage (quota) drops this fraction of the oldest entries, whatever their count. */
const QUOTA_DROP = 0.2;
const IMMUTABLE_ROUTE = /\/(macro|frame|coords|palette)$/;

interface TileCacheOptions {
  /** L1 byte budget (compressed payloads). */
  maxBytes?: number;
  /** L2 entry limit. */
  maxEntries?: number;
  /** Estimated L2 byte limit (default 192 MiB). */
  maxL2Bytes?: number;
  /** Total bytes of L2 writes that may be pending at once (default 16 MiB); a write beyond it is skipped. */
  maxPendingBytes?: number;
  /** Largest single entry written to L2 (default: a quarter of `maxPendingBytes`); larger ones stay in L1 only. */
  maxWriteBytes?: number;
  cacheName?: string;
  /** CacheStorage to use; default `globalThis.caches`; null disables L2. */
  storage?: CacheStorage | null;
}

/** Bytes of a pinned response, as handed to `put`. */
interface PinnedResponse {
  status: number;
  /** Response ETag. */
  tag: string | null;
  bytes: Uint8Array | ArrayBuffer | null;
}

/**
 * The cache key of `url` when it names an immutable versioned route pinned to `etag` (its `v=` parameter is the
 * ETag without quotes, exactly as the client builds it), else null. A trailing `if-match=v` precondition marker is
 * not part of the key.
 */
export function immutableKey(url: string, etag: string | null | undefined): string | null {
  if (!etag) return null;
  const q = url.indexOf('?');
  if (q < 0 || url.includes('#')) return null;
  const path = url.slice(0, q);
  if (!IMMUTABLE_ROUTE.test(path)) return null;
  // versioned() appends v last. Accept only an exact, unique match; keep the general
  // normalizer for precondition markers and hosts with a different parameter order.
  const expected = `v=${encodeURIComponent(etag.replace(/"/g, ''))}`;
  const first = url.startsWith('v=', q + 1) ? q : url.indexOf('&v=', q);
  if (first < 0) return null;
  if (first + 1 + expected.length === url.length && !url.includes('if-match=v', q)) {
    return url.endsWith(expected) ? url : null;
  }
  const params = url.slice(q + 1).split('&').filter(p => p !== 'if-match=v');
  const v = params.filter(p => p.startsWith('v='));
  if (v.length !== 1 || v[0] !== expected) return null;
  return `${path}?${params.join('&')}`;
}

const copyOf = (bytes: Uint8Array | ArrayBuffer): ArrayBuffer =>
  bytes instanceof ArrayBuffer ? bytes.slice(0) : (bytes.slice() as Uint8Array<ArrayBuffer>).buffer;

export class TileCache {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly maxL2Bytes: number;
  readonly maxPendingBytes: number;
  readonly maxWriteBytes: number;
  readonly cacheName: string;
  readonly stats = { l1Hits: 0, l2Hits: 0, misses: 0, l2Writes: 0, l2Errors: 0, l2Trims: 0, l2Skipped: 0 };

  /** Insertion order = recency (a hit re-inserts). */
  private readonly l1 = new Map<string, ArrayBuffer>();
  private l1Used = 0;
  private storage: CacheStorage | null;
  private opened: Promise<Cache | null> | null = null;
  /** Estimated L2 entry count: unknown until the first trim counts the keys, then bumped per write. */
  private l2Count: number | null = null;
  /** Sizes of the L2 entries this page wrote or read (the Cache API cannot tell a size without reading the body). */
  private readonly l2Sizes = new Map<string, number>();
  private l2Known = 0;
  /** Bytes of the L2 writes not settled yet (their closures hold the buffers). */
  private pending = 0;
  private trimming: Promise<void> | null = null;
  private quotaPending = false;
  /** Pending L2 writes (tests and shutdown may await them). */
  private readonly inflight = new Set<Promise<void>>();
  /** Per-key L2 operation chains: a delete never overtakes the write it must undo. */
  private readonly chains = new Map<string, Promise<void>>();
  /** Bumped by every `delete`: an L2 read overlapping one is not trusted. */
  private deletions = 0;
  /** Deleted keys whose L2 copy may still be there (a storage can refuse the delete): not read until overwritten. */
  private readonly refused = new Set<string>();

  constructor(options: TileCacheOptions = {}) {
    this.maxBytes = Math.max(0, options.maxBytes ?? TILE_CACHE_L1_BYTES);
    this.maxEntries = Math.max(0, options.maxEntries ?? TILE_CACHE_L2_ENTRIES);
    this.maxL2Bytes = Math.max(0, options.maxL2Bytes ?? TILE_CACHE_L2_BYTES);
    this.maxPendingBytes = Math.max(0, options.maxPendingBytes ?? TILE_CACHE_PENDING_BYTES);
    this.maxWriteBytes = Math.max(0, Math.min(this.maxPendingBytes, options.maxWriteBytes ?? Math.floor(this.maxPendingBytes / 4)));
    this.cacheName = options.cacheName ?? TILE_CACHE_NAME;
    if (options.storage !== undefined) this.storage = options.storage;
    else {
      let s: CacheStorage | null = null;
      try { s = (globalThis as { caches?: CacheStorage }).caches ?? null; } catch { s = null; }
      this.storage = s;
    }
    if (this.maxEntries === 0) this.storage = null;
  }

  /** Bytes held by L1. */
  get bytes(): number {
    return this.l1Used;
  }

  /** L1 entries. */
  get size(): number {
    return this.l1.size;
  }

  /** Bytes of L2 writes still waiting for the disk (never above `maxPendingBytes`). */
  get pendingBytes(): number {
    return this.pending;
  }

  /**
   * Estimated bytes held by L2: the measured sizes of this page's entries plus, for entries of earlier visits
   * (counted by the first trim), their number times the measured average. 0 until anything is known.
   */
  get l2Bytes(): number {
    const unknown = Math.max(0, (this.l2Count ?? this.l2Sizes.size) - this.l2Sizes.size);
    return this.l2Known + unknown * this.entryEstimate();
  }

  private entryEstimate(): number {
    return this.l2Sizes.size ? this.l2Known / this.l2Sizes.size : TILE_CACHE_ENTRY_ESTIMATE;
  }

  private sized(key: string, bytes: number | null): void {
    const prev = this.l2Sizes.get(key);
    if (prev !== undefined) {
      this.l2Sizes.delete(key);
      this.l2Known -= prev;
    }
    if (bytes !== null) {
      this.l2Sizes.set(key, bytes);
      this.l2Known += bytes;
    }
  }

  /** True while the persistent L2 is usable (it turns off for good after the storage refuses to open). */
  get persistent(): boolean {
    return this.storage !== null;
  }

  /**
   * An independent copy of the cached bytes of `url` pinned to `etag`, or null (not immutable, not cached, or L2
   * unavailable). L2 hits are promoted to L1.
   */
  async get(url: string, etag: string | null | undefined): Promise<ArrayBuffer | null> {
    const key = immutableKey(url, etag);
    if (!key) return null;
    const hit = this.l1.get(key);
    if (hit) {
      this.l1.delete(key);
      this.l1.set(key, hit);
      this.stats.l1Hits++;
      return hit.slice(0);
    }
    const deletions = this.deletions;
    const cache = await this.cache();
    if (cache) {
      try {
        // Never read around a pending write/delete of this key.
        const chain = this.chains.get(key);
        if (chain) await chain;
        const r = this.refused.has(key) ? undefined : await cache.match(key);
        if (r && r.status === 200) {
          const buf = await r.arrayBuffer();
          if (deletions !== this.deletions) {
            this.stats.misses++;
            return null; // possibly the very bytes just refused: go to the network
          }
          this.remember(key, buf);
          this.sized(key, buf.byteLength);
          this.stats.l2Hits++;
          return buf.slice(0);
        }
      } catch {
        this.stats.l2Errors++;
      }
    }
    this.stats.misses++;
    return null;
  }

  /**
   * Admits a 200 response for the pinned ETag of an immutable versioned URL; returns whether it was admitted. The
   * bytes are copied at once (the caller may transfer them); the L2 write runs in the background.
   */
  put(url: string, etag: string | null | undefined, res: PinnedResponse): boolean {
    const key = immutableKey(url, etag);
    if (!key || res.status !== 200 || res.tag !== etag || !res.bytes) return false;
    const held = this.l1.get(key);
    if (held) {
      // Immutable: a re-admission (e.g. of a cache hit) only refreshes recency, no copy, no L2 write.
      this.l1.delete(key);
      this.l1.set(key, held);
      return true;
    }
    const buf = copyOf(res.bytes);
    this.remember(key, buf);
    if (this.storage) this.persist(key, buf);
    return true;
  }

  /**
   * Queues the L2 write of `buf` unless it is too large or the pending writes already hold their byte budget: the
   * tile then lives in L1 only (and is fetched again after an eviction), instead of piling buffers up behind a slow
   * disk. The budget is released when the write settles, whatever its outcome.
   */
  private persist(key: string, buf: ArrayBuffer): void {
    const size = buf.byteLength;
    if (size > this.maxWriteBytes || this.pending + size > this.maxPendingBytes) {
      this.stats.l2Skipped++;
      return;
    }
    this.pending += size;
    this.enqueue(key, () => this.write(key, buf).finally(() => { this.pending -= size; }));
  }

  /** Runs `op` after every earlier L2 operation on `key`. */
  private enqueue(key: string, op: () => Promise<void>): void {
    const prev = this.chains.get(key);
    const p: Promise<void> = (prev ? prev.then(op) : op()).finally(() => {
      this.inflight.delete(p);
      if (this.chains.get(key) === p) this.chains.delete(key);
    });
    this.chains.set(key, p);
    this.inflight.add(p);
  }

  /**
   * Forgets `url` pinned to `etag` in both levels (bytes a decoder refused: corrupt or truncated in transit), so the
   * next request goes to the network again.
   */
  delete(url: string, etag: string | null | undefined): void {
    const key = immutableKey(url, etag);
    if (!key) return;
    const prev = this.l1.get(key);
    if (prev) {
      this.l1.delete(key);
      this.l1Used -= prev.byteLength;
    }
    this.deletions++;
    if (!this.storage) return;
    this.refused.add(key);
    this.enqueue(key, async () => {
      try {
        const cache = await this.cache();
        const gone = cache !== null && await cache.delete(key);
        this.refused.delete(key);
        this.sized(key, null);
        if (gone && this.l2Count !== null) this.l2Count = Math.max(0, this.l2Count - 1);
      } catch {
        this.stats.l2Errors++;
      }
    });
  }

  /** Resolves once every pending L2 write (and trim) settled. */
  async idle(): Promise<void> {
    while (this.inflight.size || this.trimming) {
      await Promise.all([...this.inflight]);
      if (this.trimming) await this.trimming;
    }
  }

  /** Drops L1 (L2 stays). */
  clear(): void {
    this.l1.clear();
    this.l1Used = 0;
  }

  private remember(key: string, buf: ArrayBuffer): void {
    const prev = this.l1.get(key);
    if (prev) {
      this.l1.delete(key);
      this.l1Used -= prev.byteLength;
    }
    if (buf.byteLength > this.maxBytes) return;
    this.l1.set(key, buf);
    this.l1Used += buf.byteLength;
    for (const [k, b] of this.l1) {
      if (this.l1Used <= this.maxBytes) break;
      this.l1.delete(k);
      this.l1Used -= b.byteLength;
    }
  }

  private cache(): Promise<Cache | null> {
    const storage = this.storage;
    if (!storage) return Promise.resolve(null);
    this.opened ??= (async () => {
      try {
        return await storage.open(this.cacheName);
      } catch {
        // Private mode / blocked storage: L1 only from now on.
        this.stats.l2Errors++;
        this.storage = null;
        return null;
      }
    })();
    return this.opened;
  }

  private async write(key: string, buf: ArrayBuffer): Promise<void> {
    try {
      const cache = await this.cache();
      if (!cache) return;
      await cache.put(key, new Response(buf, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.byteLength) },
      }));
      this.stats.l2Writes++;
      this.refused.delete(key);
      const fresh = !this.l2Sizes.has(key);
      this.sized(key, buf.byteLength);
      if (this.l2Count !== null && fresh) this.l2Count++;
      if (this.l2Count === null || this.l2Count > this.maxEntries || this.l2Bytes > this.maxL2Bytes) this.trim();
    } catch {
      // Quota exceeded or storage gone: make room for later writes, never fail the caller.
      this.stats.l2Errors++;
      this.trim(true);
    }
  }

  /**
   * Counts L2 and, beyond `maxEntries` or the estimated `maxL2Bytes`, deletes the oldest entries down to 90 % of the
   * exceeded limit (Cache keys come back in insertion order, and entries always go oldest first, one after the
   * other); `quota` (a refused write) also drops the oldest 20 % below the limits. Single flight, in the background;
   * writes landing meanwhile stay counted and trigger another round once it is done.
   */
  private trim(quota = false): void {
    if (!this.storage) return;
    if (this.trimming) {
      if (quota) this.quotaPending = true; // a running count-based trim may delete nothing: retry for the quota
      return;
    }
    let done = false;
    this.trimming = (async () => {
      try {
        const cache = await this.cache();
        if (!cache) return;
        const keys = await cache.keys();
        this.l2Count = keys.length;
        const keep = keys.length > this.maxEntries ? Math.max(1, Math.floor(this.maxEntries * TRIM_KEEP))
          : quota ? Math.floor(keys.length * (1 - QUOTA_DROP)) : keys.length;
        let extra = keys.length - keep;
        // Byte watermark: walk the oldest entries until the estimate is back under 90 % of the limit.
        const urls = keys.map(req => req.url);
        if (this.l2Bytes > this.maxL2Bytes) {
          const estimate = this.entryEstimate(), target = this.maxL2Bytes * TRIM_KEEP;
          let left = this.l2Bytes, n = 0;
          while (n < keys.length - 1 && left > target) left -= this.l2Sizes.get(this.keyOf(urls[n++]!)) ?? estimate;
          extra = Math.max(extra, n);
        }
        if (extra <= 0) return;
        for (let i = 0; i < extra; i++) {
          await cache.delete(keys[i]!);
          this.sized(this.keyOf(urls[i]!), null);
          this.l2Count = Math.max(0, this.l2Count - 1);
        }
        this.stats.l2Trims++;
        done = true;
      } catch {
        this.stats.l2Errors++;
      } finally {
        this.trimming = null;
        if (quota) this.quotaPending = false; // that refusal was just answered
        if (this.quotaPending) {
          this.quotaPending = false;
          this.trim(true);
        } else if (done && this.l2Count !== null && (this.l2Count > this.maxEntries || this.l2Bytes > this.maxL2Bytes)) this.trim();
      }
    })();
  }

  /** The cache key of a stored request: browsers resolve the path-only key against the page origin. */
  private keyOf(url: string): string {
    if (this.l2Sizes.has(url)) return url;
    const at = url.indexOf('://');
    const path = at < 0 ? -1 : url.indexOf('/', at + 3);
    return path < 0 ? url : url.slice(path);
  }
}
