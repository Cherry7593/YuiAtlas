import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../src/net/api';
import { TILE_CACHE_L1_BYTES, TILE_CACHE_L2_ENTRIES, TILE_CACHE_NAME, TileCache, immutableKey } from '../src/net/tileCache';
import { DEFAULT_CONCURRENCY, DEFAULT_SHARD_CACHE, DEFAULT_SHARD_CONCURRENCY, VmapClient } from '../src/net/vmapClient';
import { LOD_LEVELS } from '../src/vmap/format';
import { MACRO_HEADER_SIZE, MACRO_MAGIC, MACRO_VERSION } from '../src/vmap/macro';
import { snapshot } from './vmapFixture';

const ETAG = '"g2"';
const url = (route: string, i = 0) => `/api/v1/worlds/world/${route}?lod=2&mx=${i}&mz=0&span=8&v=g2`;
const ok = (n: number, fill = 7) => ({ status: 200, tag: ETAG, bytes: new Uint8Array(n).fill(fill) });

/** In-memory CacheStorage double (insertion-ordered keys like the real Cache API). */
class MemCache {
  readonly entries = new Map<string, ArrayBuffer>();
  failPut = false;
  failMatch = false;
  /** Slow disk: every put / delete waits this many ms. */
  delay = 0;
  async match(key: RequestInfo | URL): Promise<Response | undefined> {
    if (this.failMatch) throw new DOMException('gone', 'InvalidStateError');
    const buf = this.entries.get(String(key));
    return buf ? new Response(buf.slice(0), { status: 200 }) : undefined;
  }
  async put(key: RequestInfo | URL, res: Response): Promise<void> {
    if (this.failPut) throw new DOMException('quota', 'QuotaExceededError');
    if (this.delay) await new Promise(r => setTimeout(r, this.delay));
    const k = String(key);
    this.entries.delete(k);
    this.entries.set(k, await res.arrayBuffer());
  }
  async keys(): Promise<readonly Request[]> {
    return [...this.entries.keys()].map(k => ({ url: k }) as Request);
  }
  async delete(req: RequestInfo | URL): Promise<boolean> {
    if (this.delay) await new Promise(r => setTimeout(r, this.delay / 4));
    return this.entries.delete(typeof req === 'object' && 'url' in req ? req.url : String(req));
  }
}
class MemStorage {
  readonly caches = new Map<string, MemCache>();
  failOpen = false;
  async open(name: string): Promise<Cache> {
    if (this.failOpen) throw new DOMException('private mode', 'SecurityError');
    let c = this.caches.get(name);
    if (!c) this.caches.set(name, c = new MemCache());
    return c as unknown as Cache;
  }
}
const storage = (s: MemStorage) => s as unknown as CacheStorage;

describe('immutableKey', () => {
  it('does not confuse a final version with an earlier v= or a value suffix', () => {
    expect(immutableKey('/w/coords?sx=2&v=g1&v=g2', ETAG)).toBeNull();
    expect(immutableKey('/w/frame?key=v=g2', ETAG)).toBeNull();
    expect(immutableKey('/w/frame?if-match=v&x=-1&v=g2', ETAG)).toBe('/w/frame?x=-1&v=g2');
    expect(immutableKey('/w/frame?v=g2&x=-1', ETAG)).toBe('/w/frame?v=g2&x=-1');
  });

  it('admits only the immutable routes pinned by v= to the given ETag', () => {
    for (const r of ['macro', 'frame', 'coords', 'palette']) expect(immutableKey(url(r), ETAG)).toBe(url(r));
    expect(immutableKey('/w/palette?v=g2', ETAG)).toBe('/w/palette?v=g2');
    expect(immutableKey('/w/frame?lod=0&x=1&z=2&v=g2&if-match=v', ETAG)).toBe('/w/frame?lod=0&x=1&z=2&v=g2');
    expect(immutableKey('/w/frame?lod=0&x=1&z=2&v=s%2F1', '"s/1"')).toBe('/w/frame?lod=0&x=1&z=2&v=s%2F1');
    // mutable routes, missing / foreign / doubled versions
    for (const u of ['/w/shards?v=g2', '/w/meta?v=g2', '/w/players?v=g2', '/w/map.vmap?v=g2', '/w/index?v=g2', '/w/frame?lod=0',
      '/w/frame?lod=0&v=g1', '/w/frame?v=g2&v=g2', '/w/frame', '/w/frame?v=g2#x']) expect(immutableKey(u, ETAG)).toBeNull();
    expect(immutableKey(url('macro'), null)).toBeNull();
    expect(immutableKey(url('macro'), '')).toBeNull();
  });
});

describe('TileCache L1', () => {
  it('defaults to 48 MiB / 1200 entries in yuiatlas-tiles-v1', () => {
    expect(TILE_CACHE_L1_BYTES).toBe(48 * 1024 * 1024);
    expect(TILE_CACHE_L2_ENTRIES).toBe(1200);
    expect(TILE_CACHE_NAME).toBe('yuiatlas-tiles-v1');
    const c = new TileCache({ storage: null });
    expect(c.maxBytes).toBe(TILE_CACHE_L1_BYTES);
    expect(c.persistent).toBe(false);
  });

  it('evicts least recently used entries by byte budget', async () => {
    const c = new TileCache({ maxBytes: 100, storage: null });
    expect(c.put(url('macro', 1), ETAG, ok(40, 1))).toBe(true);
    expect(c.put(url('macro', 2), ETAG, ok(40, 2))).toBe(true);
    expect(c.bytes).toBe(80);
    expect(new Uint8Array((await c.get(url('macro', 1), ETAG))!)[0]).toBe(1); // promotes 1
    c.put(url('macro', 3), ETAG, ok(40, 3)); // 120 > 100: the LRU entry (2) goes
    expect(c.size).toBe(2);
    expect(c.bytes).toBe(80);
    expect(await c.get(url('macro', 2), ETAG)).toBeNull();
    expect(await c.get(url('macro', 1), ETAG)).not.toBeNull();
    expect(await c.get(url('macro', 3), ETAG)).not.toBeNull();
    // immutable: re-admitting a held key (e.g. a cache hit) is a no-op; oversized entries are never kept
    expect(c.put(url('macro', 3), ETAG, ok(50, 4))).toBe(true);
    expect(c.bytes).toBe(80);
    expect(new Uint8Array((await c.get(url('macro', 3), ETAG))!)[0]).toBe(3);
    c.put(url('macro', 9), ETAG, ok(101));
    expect(await c.get(url('macro', 9), ETAG)).toBeNull();
    expect(c.bytes).toBeLessThanOrEqual(100);
    expect(c.stats.l1Hits).toBe(4);
  });

  it('hands out independent copies: transferring (detaching) a hit or the stored buffer never empties the cache', async () => {
    const c = new TileCache({ storage: null });
    const original = new Uint8Array([9, 8, 7, 6]);
    c.put(url('frame'), ETAG, { status: 200, tag: ETAG, bytes: original });
    structuredClone(original.buffer, { transfer: [original.buffer] }); // the client transfers its bytes to a worker
    expect(original.buffer.byteLength).toBe(0);
    const a = (await c.get(url('frame'), ETAG))!;
    expect([...new Uint8Array(a)]).toEqual([9, 8, 7, 6]);
    structuredClone(a, { transfer: [a] });
    expect(a.byteLength).toBe(0);
    const b = (await c.get(url('frame'), ETAG))!;
    expect([...new Uint8Array(b)]).toEqual([9, 8, 7, 6]);
    new Uint8Array(b)[0] = 0;
    expect(new Uint8Array((await c.get(url('frame'), ETAG))!)[0]).toBe(9);
  });

  it('never admits errors, other ETags, mutable routes or unpinned URLs', async () => {
    const c = new TileCache({ storage: null });
    for (const status of [204, 206, 304, 404, 412, 429, 500, 503]) expect(c.put(url('frame'), ETAG, { ...ok(4), status })).toBe(false);
    expect(c.put(url('frame'), ETAG, { ...ok(4), tag: '"g1"' })).toBe(false);
    expect(c.put(url('frame'), ETAG, { ...ok(4), tag: null })).toBe(false);
    expect(c.put(url('frame'), ETAG, { status: 200, tag: ETAG, bytes: null })).toBe(false);
    expect(c.put('/w/shards?v=g2', ETAG, ok(4))).toBe(false);
    expect(c.put('/w/meta', ETAG, ok(4))).toBe(false);
    expect(c.put('/w/frame?lod=0&x=0&z=0', ETAG, ok(4))).toBe(false);
    expect(c.size).toBe(0);
    // a hit is only served for the ETag it was pinned to
    c.put(url('frame'), ETAG, ok(4));
    expect(await c.get(url('frame'), '"g3"')).toBeNull();
  });
});

describe('TileCache L2 (Cache API)', () => {
  it('writes in the background and serves a fresh page (empty L1) from disk', async () => {
    const s = new MemStorage();
    const first = new TileCache({ storage: storage(s) });
    expect(first.persistent).toBe(true);
    first.put(url('macro'), ETAG, ok(16, 5));
    await first.idle();
    expect([...s.caches.get(TILE_CACHE_NAME)!.entries.keys()]).toEqual([url('macro')]);
    const reload = new TileCache({ storage: storage(s) });
    const hit = (await reload.get(url('macro'), ETAG))!;
    expect([...new Uint8Array(hit)]).toEqual(new Array(16).fill(5));
    expect(reload.stats.l2Hits).toBe(1);
    await reload.get(url('macro'), ETAG); // promoted to L1
    expect(reload.stats.l1Hits).toBe(1);
    expect(await reload.get(url('macro', 7), ETAG)).toBeNull();
    expect(reload.stats.misses).toBe(1);
  });

  it('trims the oldest entries beyond maxEntries', async () => {
    const s = new MemStorage();
    const c = new TileCache({ storage: storage(s), maxEntries: 10 });
    for (let i = 0; i < 25; i++) {
      c.put(url('frame', i), ETAG, ok(4, i));
      await c.idle();
    }
    const keys = [...s.caches.get(TILE_CACHE_NAME)!.entries.keys()];
    expect(keys.length).toBeLessThanOrEqual(10);
    expect(keys.at(-1)).toBe(url('frame', 24)); // newest kept, oldest gone
    expect(keys).not.toContain(url('frame', 0));
    expect(c.stats.l2Trims).toBeGreaterThan(0);
  });

  it('a refused write (quota) drops the oldest entries even below maxEntries', async () => {
    const s = new MemStorage();
    const c = new TileCache({ storage: storage(s), maxEntries: 100 });
    for (let i = 0; i < 10; i++) { c.put(url('frame', i), ETAG, ok(4, i)); await c.idle(); }
    const mem = s.caches.get(TILE_CACHE_NAME)!;
    expect(mem.entries.size).toBe(10);
    mem.failPut = true;
    c.put(url('frame', 10), ETAG, ok(4));
    await c.idle();
    expect(mem.entries.size).toBe(8); // oldest 20 % gone
    expect(mem.entries.has(url('frame', 0))).toBe(false);
    expect(mem.entries.has(url('frame', 9))).toBe(true);
  });

  it('stays bounded when writes land while a trim is running', async () => {
    const s = new MemStorage();
    const c = new TileCache({ storage: storage(s), maxEntries: 10 });
    for (let i = 0; i < 60; i++) c.put(url('frame', i), ETAG, ok(4, i)); // no awaiting in between
    await c.idle();
    const mem = s.caches.get(TILE_CACHE_NAME)!;
    expect(mem.entries.size).toBeLessThanOrEqual(10);
    expect(mem.entries.has(url('frame', 59))).toBe(true);
    const one = new TileCache({ storage: storage(new MemStorage()), maxEntries: 1 });
    one.put(url('frame', 1), ETAG, ok(4)); await one.idle();
    one.put(url('frame', 2), ETAG, ok(4)); await one.idle();
    const fresh = new TileCache({ storage: (one as unknown as { storage: CacheStorage }).storage });
    expect(await fresh.get(url('frame', 2), ETAG)).not.toBeNull(); // maxEntries 1 keeps the newest
  });

  it('a delete right after a put never lets the slow write land afterwards, nor a racing read refill L1', async () => {
    const s = new MemStorage();
    const c = new TileCache({ storage: storage(s) });
    await c.get(url('frame', 0), ETAG); // open
    const mem = s.caches.get(TILE_CACHE_NAME)!;
    mem.delay = 20;
    c.put(url('frame'), ETAG, ok(4, 1));
    c.delete(url('frame'), ETAG); // worker refused it within a millisecond
    await c.idle();
    expect(mem.entries.has(url('frame'))).toBe(false);
    // an L2 read overlapping a delete is not trusted
    mem.delay = 0;
    c.put(url('frame', 2), ETAG, ok(4, 2));
    await c.idle();
    c.clear();
    const read = c.get(url('frame', 2), ETAG);
    c.delete(url('frame', 2), ETAG);
    expect(await read).toBeNull();
    expect(c.size).toBe(0);
  });

  it('delete forgets an entry in both levels', async () => {
    const s = new MemStorage();
    const c = new TileCache({ storage: storage(s) });
    c.put(url('macro'), ETAG, ok(8));
    await c.idle();
    c.delete(url('macro'), ETAG);
    await c.idle();
    expect(c.size).toBe(0);
    expect(s.caches.get(TILE_CACHE_NAME)!.entries.size).toBe(0);
    expect(await c.get(url('macro'), ETAG)).toBeNull();
    c.delete('/w/shards', ETAG); // ignored
  });

  it('degrades silently without caches, in private mode, on quota errors and failing reads', async () => {
    // Node has no globalThis.caches: L1 only, nothing throws
    const none = new TileCache();
    expect(none.persistent).toBe(false);
    expect(none.put(url('frame'), ETAG, ok(4))).toBe(true);
    await none.idle();
    expect(await none.get(url('frame'), ETAG)).not.toBeNull();

    const priv = new MemStorage();
    priv.failOpen = true;
    const p = new TileCache({ storage: storage(priv) });
    expect(await p.get(url('frame'), ETAG)).toBeNull();
    expect(p.persistent).toBe(false);
    expect(p.put(url('frame'), ETAG, ok(4))).toBe(true);
    await p.idle();
    expect(await p.get(url('frame'), ETAG)).not.toBeNull();

    const full = new MemStorage();
    const q = new TileCache({ storage: storage(full) });
    await q.get(url('frame', 1), ETAG); // opens the cache
    full.caches.get(TILE_CACHE_NAME)!.failPut = true;
    expect(q.put(url('frame'), ETAG, ok(4))).toBe(true);
    await q.idle();
    expect(q.stats.l2Errors).toBeGreaterThan(0);
    expect(await q.get(url('frame'), ETAG)).not.toBeNull(); // still served from L1

    const broken = new MemStorage();
    const r = new TileCache({ storage: storage(broken) });
    r.put(url('frame'), ETAG, ok(4));
    await r.idle();
    r.clear();
    broken.caches.get(TILE_CACHE_NAME)!.failMatch = true;
    expect(await r.get(url('frame'), ETAG)).toBeNull();

    const throwing = { open: () => { throw new Error('sync boom'); } } as unknown as CacheStorage;
    const t = new TileCache({ storage: throwing });
    expect(await t.get(url('frame'), ETAG)).toBeNull();
    t.put(url('frame', 2), ETAG, ok(4));
    await t.idle();
    expect(await t.get(url('frame', 2), ETAG)).not.toBeNull();
  });
});

describe('VmapClient with a TileCache', () => {
  const URL = '/api/v1/worlds/world/map.vmap';

  function setup(tileCache: TileCache | null, macroStatus = 200, macroBody: () => Uint8Array<ArrayBuffer> = () => Uint8Array.of(1, 2, 3, 4)) {
    const f = snapshot(2n);
    const macroCalls: string[] = [];
    const fetchFn: FetchFn = async (u, init) => {
      const headers = new Headers(init?.headers);
      const match = headers.get('If-Match');
      if (u.includes('/macro')) {
        macroCalls.push(u);
        return macroStatus === 200
          ? new Response(macroBody(), { status: 200, headers: { ETag: match ?? '' } })
          : new Response(null, { status: macroStatus });
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '');
      if (!range) return new Response(null, { status: 404 });
      const [start, end] = [Number(range[1]), Number(range[2])];
      return new Response(f.file.slice(start, end + 1), { status: 206, headers: { ETag: f.etag, 'Content-Range': `bytes ${start}-${end}/${f.file.length}` } });
    };
    const client = new VmapClient(URL, fetchFn, { indexUrl: null, frameUrl: null, sleep: async () => {}, tileCache });
    return { client, macroCalls };
  }

  it('uses HTTP/2-sized defaults', () => {
    expect([DEFAULT_CONCURRENCY, DEFAULT_SHARD_CONCURRENCY, DEFAULT_SHARD_CACHE]).toEqual([16, 8, 64]);
  });

  /** A valid empty YMCR packet for tile (lod, span, mx, mz). */
  const ymcr = (lod: number, span: number, mx: number, mz: number) => {
    const b = new Uint8Array(MACRO_HEADER_SIZE);
    const v = new DataView(b.buffer);
    v.setUint32(0, MACRO_MAGIC, true); b[4] = MACRO_VERSION; b[5] = lod; b[6] = span; b[7] = 0;
    v.setInt32(8, mx, true); v.setInt32(12, mz, true); v.setUint16(16, 0, true);
    return b;
  };

  it('serves a repeated pinned /macro from L1 without the network, surviving worker transfers', async () => {
    const cache = new TileCache({ storage: null });
    const { client, macroCalls } = setup(cache, 200, () => ymcr(2, 8, 0, 0));
    await client.open();
    const a = (await client.fetchMacro(2, 0, 0, 8))!;
    structuredClone(a.bytes, { transfer: [a.bytes] }); // handed to a mesh worker
    const b = (await client.fetchMacro(2, 0, 0, 8))!;
    expect(macroCalls).toHaveLength(1);
    expect([...new Uint8Array(b.bytes)]).toEqual([...ymcr(2, 8, 0, 0)]);
    expect(b).toMatchObject({ lod: 2, span: 8, mx: 0, mz: 0, snapshot: client.snapshot });
    expect(cache.stats.l1Hits).toBe(1);
    // a second client (another world view) shares the cache
    const other = setup(cache);
    await other.client.open();
    await other.client.fetchMacro(2, 0, 0, 8);
    expect(other.macroCalls).toHaveLength(0);
    // a worker refusing the bytes evicts them: the next request goes to the network
    client.forget(b);
    await client.fetchMacro(2, 0, 0, 8);
    expect(macroCalls).toHaveLength(2);
  });

  it('never caches a truncated or foreign macro packet', async () => {
    const cache = new TileCache({ storage: null });
    const { client, macroCalls } = setup(cache, 200, () => ymcr(2, 8, 0, 0).subarray(0, 10).slice());
    await client.open();
    expect((await client.fetchMacro(2, 0, 0, 8))!.bytes.byteLength).toBe(10); // handed on: the worker reports it
    expect(cache.size).toBe(0);
    await client.fetchMacro(2, 0, 0, 8);
    expect(macroCalls).toHaveLength(2);
    const foreign = setup(cache, 200, () => ymcr(3, 8, 0, 0)); // answers another tile
    await foreign.client.open();
    await foreign.client.fetchMacro(2, 0, 0, 8);
    expect(cache.size).toBe(0);
  });

  it('a repeated hit never rewrites L2', async () => {
    const s = new MemStorage();
    const cache = new TileCache({ storage: storage(s) });
    const { client } = setup(cache, 200, () => ymcr(2, 8, 0, 0));
    await client.open();
    for (let i = 0; i < 5; i++) await client.fetchMacro(2, 0, 0, 8);
    await cache.idle();
    expect(cache.stats.l2Writes).toBe(1);
    expect(cache.stats.l1Hits).toBe(4);
  });

  it('never caches a refused tile', async () => {
    const cache = new TileCache({ storage: null });
    const { client, macroCalls } = setup(cache, 404);
    await client.open();
    expect(await client.fetchMacro(2, 0, 0, 8)).toBeNull();
    expect(cache.size).toBe(0);
    expect(macroCalls).toHaveLength(1);
  });

  it('never caches a single-file /coords list that does not decode', async () => {
    const f = snapshot(2n);
    let client!: VmapClient;
    const coordsCalls: string[] = [];
    const fetchFn: FetchFn = async (u, init) => {
      const headers = new Headers(init?.headers);
      if (u.includes('/coords')) {
        coordsCalls.push(u);
        const count = client.header!.indexCount / LOD_LEVELS;
        return new Response(new Uint8Array(8 + 8 * count), { status: 200, headers: { ETag: f.etag } }); // right size, no YCR1
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '');
      if (!range) return new Response(null, { status: 404 });
      const [start, end] = [Number(range[1]), Number(range[2])];
      return new Response(f.file.slice(start, end + 1), { status: 206, headers: { ETag: f.etag, 'Content-Range': `bytes ${start}-${end}/${f.file.length}` } });
    };
    const cache = new TileCache({ storage: null });
    client = new VmapClient(URL, fetchFn, { indexUrl: null, frameUrl: null, sleep: async () => {}, tileCache: cache });
    await client.open();
    expect(client.state).toBe('ready');
    expect(coordsCalls).toHaveLength(1);
    expect(cache.size).toBe(0); // fell back to the directory, nothing poisoned
  });
});

