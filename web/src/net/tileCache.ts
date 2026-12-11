/**
 * Two-level cache for immutable, version-pinned VMAP responses (`/macro`, `/frame`, `/coords`, `/palette`
 * carrying `v=<etag>` of the pinned snapshot or shard):
 *
 * - L1: in-memory LRU of compressed bytes (default 48 MiB). Every hit returns an independent copy
 *   (`slice(0)`): callers transfer buffers to mesh workers, which detaches them, and the cached original must
 *   survive that. Panning back, zooming or switching quality reuses GPU-evicted tiles with zero network latency.
 * - L2: the browser Cache API (`yuiatlas-tiles-v1`), written asynchronously, so a reload or the next day's visit
 *   draws from disk. Entries beyond `maxEntries` are trimmed lazily, oldest first.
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

/**
 * L1 byte budget for a device with `memoryGb` GiB of RAM (undefined when the browser does not tell: the full
 * 48 MiB). Low-memory devices keep fewer compressed tiles in the JS heap; evicted ones are re-read from the
 * Cache API (disk) instead of the network, so panning back stays cheap.
 */
export function tileCacheBytesFor(memoryGb: number | undefined): number {
  if (memoryGb === undefined || !(memoryGb > 0)) return TILE_CACHE_L1_BYTES;
  return memoryGb <= 2 ? TILE_CACHE_L1_BYTES_LOW : memoryGb <= 4 ? TILE_CACHE_L1_BYTES_MID : TILE_CACHE_L1_BYTES;
}
/** An L2 trim keeps this fraction of `maxEntries`, so the next ones stay rare. */
const TRIM_KEEP = 0.9;
/** A write refused by the storage (quota) drops this fraction of the oldest entries, whatever their count. */
const QUOTA_DROP = 0.2;
const IMMUTABLE_ROUTE = /\/(macro|frame|coords|palette)$/;

export interface TileCacheOptions {
  /** L1 byte budget (compressed payloads). */
  maxBytes?: number;
  /** L2 entry limit. */
  maxEntries?: number;
  cacheName?: string;
  /** CacheStorage to use; default `globalThis.caches`; null disables L2. */
  storage?: CacheStorage | null;
}

/** Bytes of a pinned response, as handed to `put`. */
export interface PinnedResponse {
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
  const params = url.slice(q + 1).split('&').filter(p => p !== 'if-match=v');
  const v = params.filter(p => p.startsWith('v='));
  if (v.length !== 1 || v[0] !== `v=${encodeURIComponent(etag.replace(/"/g, ''))}`) return null;
  return `${path}?${params.join('&')}`;
}

const copyOf = (bytes: Uint8Array | ArrayBuffer): ArrayBuffer =>
  bytes instanceof ArrayBuffer ? bytes.slice(0) : (bytes.slice() as Uint8Array<ArrayBuffer>).buffer;

export class TileCache {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly cacheName: string;
  readonly stats = { l1Hits: 0, l2Hits: 0, misses: 0, l2Writes: 0, l2Errors: 0, l2Trims: 0 };

  /** Insertion order = recency (a hit re-inserts). */
  private readonly l1 = new Map<string, ArrayBuffer>();
  private l1Used = 0;
  private storage: CacheStorage | null;
  private opened: Promise<Cache | null> | null = null;
  /** Estimated L2 entry count: unknown until the first trim counts the keys, then bumped per write. */
  private l2Count: number | null = null;
  private trimming: Promise<void> | null = null;
  private quotaPending = false;
  /** Pending L2 writes (tests and shutdown may await them). */
  private readonly inflight = new Set<Promise<void>>();
  /** Per-key L2 operation chains: a delete never overtakes the write it must undo. */
  private readonly chains = new Map<string, Promise<void>>();
  /** Bumped by every `delete`: an L2 read overlapping one is not trusted. */
  private deletions = 0;

  constructor(options: TileCacheOptions = {}) {
    this.maxBytes = Math.max(0, options.maxBytes ?? TILE_CACHE_L1_BYTES);
    this.maxEntries = Math.max(0, options.maxEntries ?? TILE_CACHE_L2_ENTRIES);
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
        const r = await cache.match(key);
        if (r && r.status === 200) {
          const buf = await r.arrayBuffer();
          if (deletions !== this.deletions) {
            this.stats.misses++;
            return null; // possibly the very bytes just refused: go to the network
          }
          this.remember(key, buf);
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
    if (this.storage) this.enqueue(key, () => this.write(key, buf));
    return true;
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
    this.enqueue(key, async () => {
      try {
        const cache = await this.cache();
        if (cache && await cache.delete(key) && this.l2Count !== null) this.l2Count = Math.max(0, this.l2Count - 1);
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
      if (this.l2Count === null || ++this.l2Count > this.maxEntries) this.trim();
    } catch {
      // Quota exceeded or storage gone: make room for later writes, never fail the caller.
      this.stats.l2Errors++;
      this.trim(true);
    }
  }

  /**
   * Counts L2 and, beyond `maxEntries`, deletes the oldest entries down to 90 % of it (Cache keys come back in
   * insertion order); `quota` (a refused write) also drops the oldest 20 % below the limit. Single flight, in the
   * background; writes landing meanwhile stay counted and trigger another round once it is done.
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
        const extra = keys.length - keep;
        if (extra <= 0) return;
        for (const req of keys.slice(0, extra)) {
          await cache.delete(req);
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
        } else if (done && this.l2Count !== null && this.l2Count > this.maxEntries) this.trim();
      }
    })();
  }
}
