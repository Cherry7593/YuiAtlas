/**
 * A4: the L2 (Cache API) side of the tile cache is bounded in bytes — the writes waiting for the disk, a single
 * entry, and the estimated size of what is stored — on top of the entry limit.
 */
import { describe, expect, it } from 'vitest';
import {
  TILE_CACHE_ENTRY_ESTIMATE, TILE_CACHE_L2_BYTES, TILE_CACHE_PENDING_BYTES, TILE_CACHE_PENDING_BYTES_LOW, TileCache,
  tileCachePendingBytesFor,
} from '../src/net/tileCache';

const MiB = 1024 * 1024;
const ETAG = '"g2"';
const url = (i: number, v = 'g2') => `/api/v1/worlds/world/macro?lod=2&mx=${i}&mz=0&span=8&v=${v}`;
const ok = (n: number, fill = 7, tag = ETAG) => ({ status: 200, tag, bytes: new Uint8Array(n).fill(fill) });

/** In-memory Cache double with insertion-ordered keys; `gate` holds every put until `release()`. */
class MemCache {
  readonly entries = new Map<string, ArrayBuffer>();
  readonly deleted: string[] = [];
  gate = false;
  /** Like a browser: `keys()` reports requests by absolute URL, whatever the key string was. */
  origin = '';
  /** Bytes of the bodies handed to `put` and not stored yet. */
  writing = 0;
  maxWriting = 0;
  private held: (() => void)[] = [];
  release() { for (const go of this.held.splice(0)) go(); }
  async match(key: RequestInfo | URL): Promise<Response | undefined> {
    const buf = this.entries.get(String(key));
    return buf ? new Response(buf.slice(0), { status: 200 }) : undefined;
  }
  async put(key: RequestInfo | URL, res: Response): Promise<void> {
    const body = await res.arrayBuffer();
    this.writing += body.byteLength;
    this.maxWriting = Math.max(this.maxWriting, this.writing);
    if (this.gate) await new Promise<void>(r => this.held.push(r));
    this.writing -= body.byteLength;
    this.entries.delete(String(key));
    this.entries.set(String(key), body);
  }
  async keys(): Promise<readonly Request[]> {
    return [...this.entries.keys()].map(k => ({ url: this.origin + k }) as Request);
  }
  async delete(req: RequestInfo | URL): Promise<boolean> {
    const k = (typeof req === 'object' && 'url' in req ? req.url : String(req)).slice(this.origin.length);
    if (this.entries.delete(k)) { this.deleted.push(k); return true; }
    return false;
  }
}
function storage() {
  const cache = new MemCache();
  return { cache, storage: { open: async () => cache as unknown as Cache } as unknown as CacheStorage };
}
const flush = () => new Promise<void>(r => setTimeout(r, 0));

describe('L2 write queue byte budget', () => {
  it('allows 16 MiB of pending writes, 8 MiB on low-memory devices, a quarter of that per entry', () => {
    expect(TILE_CACHE_PENDING_BYTES).toBe(16 * MiB);
    expect(TILE_CACHE_PENDING_BYTES_LOW).toBe(8 * MiB);
    expect([undefined, 16, 8, 4.01, 0, NaN].map(tileCachePendingBytesFor)).toEqual(Array(6).fill(16 * MiB));
    expect([4, 3, 2, 1, 0.5].map(tileCachePendingBytesFor)).toEqual(Array(5).fill(8 * MiB));
    const regular = new TileCache({ storage: null });
    expect([regular.maxPendingBytes, regular.maxWriteBytes, regular.maxL2Bytes]).toEqual([16 * MiB, 4 * MiB, TILE_CACHE_L2_BYTES]);
    const low = new TileCache({ storage: null, maxPendingBytes: tileCachePendingBytesFor(2) });
    expect([low.maxPendingBytes, low.maxWriteBytes]).toEqual([8 * MiB, 2 * MiB]);
    expect(new TileCache({ storage: null, maxPendingBytes: 100, maxWriteBytes: 1000 }).maxWriteBytes).toBe(100); // never above the queue
  });

  it('a slow disk can hold at most the budget: further tiles skip L2 instead of queueing', async () => {
    const s = storage();
    s.cache.gate = true;
    const c = new TileCache({ storage: s.storage, maxBytes: 64 * MiB, maxPendingBytes: 8 * MiB });
    // 40 tiles of 1 MiB arrive while nothing reaches the disk (the old queue held all 40 MiB).
    for (let i = 0; i < 40; i++) expect(c.put(url(i), ETAG, ok(MiB, i))).toBe(true);
    await flush();
    expect(c.pendingBytes).toBe(8 * MiB);
    expect(c.stats.l2Skipped).toBe(32);
    expect(s.cache.maxWriting).toBeLessThanOrEqual(8 * MiB);
    // The request path never waited and loses nothing: every tile is served from L1.
    for (const i of [0, 7, 8, 39]) expect(new Uint8Array((await c.get(url(i), ETAG))!)[0]).toBe(i);
    s.cache.release();
    await c.idle();
    expect(c.pendingBytes).toBe(0);
    expect([...s.cache.entries.keys()]).toEqual(Array.from({ length: 8 }, (_, i) => url(i))); // in arrival order
    // With the disk caught up, writes flow again.
    s.cache.gate = false;
    expect(c.put(url(100), ETAG, ok(MiB))).toBe(true);
    await c.idle();
    expect(s.cache.entries.has(url(100))).toBe(true);
    expect(c.stats.l2Writes).toBe(9);
  });

  it('pending writes no longer pin what L1 already evicted beyond the budget', async () => {
    const s = storage();
    s.cache.gate = true;
    const c = new TileCache({ storage: s.storage, maxBytes: 2 * MiB, maxPendingBytes: 4 * MiB, maxWriteBytes: MiB });
    for (let i = 0; i < 64; i++) c.put(url(i), ETAG, ok(MiB, i));
    await flush();
    // L1 keeps 2 MiB; the write queue adds at most 4 MiB on top — not the 62 MiB the old queue would hold.
    expect(c.bytes).toBe(2 * MiB);
    expect(c.pendingBytes).toBe(4 * MiB);
    expect(c.bytes + c.pendingBytes).toBeLessThanOrEqual(6 * MiB);
    s.cache.release();
    await c.idle();
    expect(c.pendingBytes).toBe(0);
  });

  it('an entry above the per-entry limit stays in L1 only', async () => {
    const s = storage();
    const c = new TileCache({ storage: s.storage, maxPendingBytes: 4 * MiB });
    expect(c.maxWriteBytes).toBe(MiB);
    expect(c.put(url(1), ETAG, ok(MiB + 1, 9))).toBe(true);
    expect(c.put(url(2), ETAG, ok(MiB, 3))).toBe(true);
    await c.idle();
    expect([...s.cache.entries.keys()]).toEqual([url(2)]);
    expect(c.stats.l2Skipped).toBe(1);
    expect(new Uint8Array((await c.get(url(1), ETAG))!)[0]).toBe(9);
  });

  it('a refused write (quota) releases its share of the budget too', async () => {
    const s = storage();
    const c = new TileCache({ storage: s.storage, maxPendingBytes: 1000, maxWriteBytes: 1000 });
    s.cache.put = async () => { throw new DOMException('quota', 'QuotaExceededError'); };
    for (let i = 0; i < 5; i++) { c.put(url(i), ETAG, ok(600)); await c.idle(); }
    expect(c.pendingBytes).toBe(0);
    expect(c.stats.l2Errors).toBe(5);
    expect(c.stats.l2Skipped).toBe(0);
  });

  it('a delete still follows the write it undoes, and versions stay apart', async () => {
    const s = storage();
    s.cache.gate = true;
    const c = new TileCache({ storage: s.storage });
    c.put(url(1), ETAG, ok(64, 1));
    c.delete(url(1), ETAG); // refused by a decoder while its write is still queued
    c.put(url(1, 'g3'), '"g3"', ok(64, 3, '"g3"'));
    await flush();
    s.cache.release();
    await c.idle();
    expect([...s.cache.entries.keys()]).toEqual([url(1, 'g3')]);
    expect(c.pendingBytes).toBe(0);
    expect(await c.get(url(1), ETAG)).toBeNull();
    expect(await c.get(url(1, 'g3'), ETAG)).toBeNull(); // another version's bytes are never returned for this ETag
    expect(new Uint8Array((await c.get(url(1, 'g3'), '"g3"'))!)[0]).toBe(3);
  });
});

describe('L2 byte watermark', () => {
  it('trims the oldest entries, in order, once the stored bytes pass the limit', async () => {
    const s = storage();
    const c = new TileCache({ storage: s.storage, maxEntries: 1000, maxL2Bytes: 10_000, maxPendingBytes: 100_000, maxWriteBytes: 10_000 });
    for (let i = 0; i < 10; i++) { c.put(url(i), ETAG, ok(1000, i)); await c.idle(); }
    expect(s.cache.deleted).toEqual([]); // exactly at the limit: nothing to do
    c.put(url(10), ETAG, ok(1000, 10));
    await c.idle();
    // 11,000 bytes passed 10,000: the oldest go until 90 % (9,000) is reached. Far below the 1,000-entry limit.
    expect(s.cache.deleted).toEqual([url(0), url(1)]);
    expect([...s.cache.entries.keys()]).toEqual(Array.from({ length: 9 }, (_, i) => url(i + 2)));
    expect(c.l2Bytes).toBe(9000);
    expect(c.stats.l2Trims).toBeGreaterThanOrEqual(1);
    // Steady state: the store hovers between 90 % and 100 % of the limit, newest entries always kept.
    for (let i = 11; i < 60; i++) { c.put(url(i), ETAG, ok(1000, i)); await c.idle(); }
    expect(c.l2Bytes).toBeLessThanOrEqual(10_000);
    expect(s.cache.entries.size).toBeGreaterThanOrEqual(9);
    expect(s.cache.entries.has(url(59))).toBe(true);
    expect(s.cache.deleted).toEqual(Array.from({ length: s.cache.deleted.length }, (_, i) => url(i))); // strictly oldest first
  });

  it('recognises its entries when the browser reports them by absolute URL', async () => {
    const s = storage();
    s.cache.origin = 'https://map.example';
    const c = new TileCache({ storage: s.storage, maxEntries: 1000, maxL2Bytes: 10_000, maxPendingBytes: 100_000, maxWriteBytes: 10_000 });
    for (let i = 0; i < 4; i++) { c.put(url(i), ETAG, ok(3000 - i * 800, i)); await c.idle(); } // 3000 + 2200 + 1400 + 600
    expect(c.l2Bytes).toBe(7200);
    c.put(url(4), ETAG, ok(3000, 4));
    await c.idle();
    // 10,200 > 10,000: only the oldest (3,000 bytes) has to go, by its real size, not an average.
    expect(s.cache.deleted).toEqual([url(0)]);
    expect(c.l2Bytes).toBe(7200);
    expect([...s.cache.entries.values()].reduce((n, b) => n + b.byteLength, 0)).toBe(7200);
  });

  it('counts large entries by their size, not as one entry each', async () => {
    const s = storage();
    const c = new TileCache({ storage: s.storage, maxEntries: 1000, maxL2Bytes: 10_000, maxPendingBytes: 100_000, maxWriteBytes: 10_000 });
    for (let i = 0; i < 8; i++) { c.put(url(i), ETAG, ok(100, i)); await c.idle(); }
    c.put(url(50), ETAG, ok(9800, 1));
    await c.idle();
    // 800 + 9800 > 10,000: six small old ones go to get under 9,000… the big new one stays.
    expect(s.cache.entries.has(url(50))).toBe(true);
    expect(c.l2Bytes).toBeLessThanOrEqual(10_000);
    expect(s.cache.deleted[0]).toBe(url(0));
  });

  it('estimates entries of earlier visits from the measured average until they are read', async () => {
    const s = storage();
    // 30 entries a previous page load left behind: the Cache API cannot tell their sizes without reading them.
    for (let i = 0; i < 30; i++) s.cache.entries.set(url(1000 + i), new ArrayBuffer(2000));
    const c = new TileCache({ storage: s.storage, maxEntries: 1000, maxL2Bytes: 40_000, maxPendingBytes: 100_000, maxWriteBytes: 10_000 });
    expect(c.l2Bytes).toBe(0);
    expect(TILE_CACHE_ENTRY_ESTIMATE).toBe(96 * 1024);
    c.put(url(1), ETAG, ok(2000));
    await c.idle();
    // The first write counted the store: 31 entries at the measured 2,000 bytes each = 62,000 > 40,000.
    expect(s.cache.deleted.length).toBeGreaterThan(0);
    expect(s.cache.deleted).toEqual(Array.from({ length: s.cache.deleted.length }, (_, i) => url(1000 + i)));
    expect(c.l2Bytes).toBeLessThanOrEqual(40_000);
    expect(s.cache.entries.size * 2000).toBeLessThanOrEqual(40_000);
    expect(s.cache.entries.has(url(1))).toBe(true);
    // Reading an old entry replaces its estimate with the real size.
    const old = [...s.cache.entries.keys()][0]!;
    s.cache.entries.set(old, new ArrayBuffer(500));
    const before = c.l2Bytes;
    await c.get(old, ETAG);
    expect(c.l2Bytes).toBeLessThan(before);
  });

  it('the entry limit still applies, and a single oversized store never loops', async () => {
    const s = storage();
    const c = new TileCache({ storage: s.storage, maxEntries: 10, maxL2Bytes: 1e9, maxPendingBytes: 100_000, maxWriteBytes: 10_000 });
    for (let i = 0; i < 12; i++) { c.put(url(i), ETAG, ok(10, i)); await c.idle(); }
    expect(s.cache.entries.size).toBeLessThanOrEqual(10);
    expect(s.cache.deleted[0]).toBe(url(0));
    const one = storage();
    const tiny = new TileCache({ storage: one.storage, maxL2Bytes: 100, maxPendingBytes: 100_000, maxWriteBytes: 10_000 });
    tiny.put(url(1), ETAG, ok(5000));
    await tiny.idle(); // terminates: the last entry is never deleted to chase a limit it alone exceeds
    expect(one.cache.entries.size).toBe(1);
  });
});
