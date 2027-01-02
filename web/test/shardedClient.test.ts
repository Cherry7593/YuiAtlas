import { describe, expect, it } from 'vitest';
import type { FetchFn, ShardMeta } from '../src/net/api';
import { ShardTable, parseManifest } from '../src/net/shards';
import { TileCache } from '../src/net/tileCache';
import { StaleSnapshotError, VmapClient, type SnapshotChange, type VmapClientOptions } from '../src/net/vmapClient';
import { MemStorage } from './memStorage';
import { coordsBytes, paletteBytes, packed, snapshot } from './vmapFixture';

const BASE = '/api/v1/worlds/world';
const MAP = `${BASE}/map.vmap`;
const SHARDS = `${BASE}/shards`;
const PALETTE = `${BASE}/palette`;
const COORDS = `${BASE}/coords`;
const FRAME = `${BASE}/frame`;
const MACRO = `${BASE}/macro`;
const BIOMES = ['minecraft:plains'];
const SHARD = 64 * 64; // blocks per shard side

/** Block-unit views: A only, A and B, C only. */
const A_VIEW = { x: 100, z: 100, radius: 1000 };
const AB_VIEW = { x: 100, z: 100, radius: 5000 };
const C_VIEW = { x: 5 * SHARD + 100, z: 5 * SHARD + 100, radius: 1000 };

type Pair = [number, number];
interface Call { path: string; q: URLSearchParams; match: string | null; range: string | null; signal: AbortSignal | null | undefined }
type Hook = (c: Call) => Response | Promise<Response> | undefined;
interface FakeShard { x: number; z: number; etag: string; chunks: Pair[] }

const sorted = (list: readonly Pair[]) => [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
async function until(done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i++) await flush();
  expect(done()).toBe(true);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}

/** In-memory sharded server (http-api-v1 §5.7); `legacy` turns it into a single-file server (404 for /shards). */
class FakeServer {
  world = '"w1"';
  paletteTag = '"p1"';
  states = ['minecraft:air'];
  legacy: ReturnType<typeof snapshot> | null = null;
  readonly shards = new Map<string, FakeShard>();
  readonly calls: Call[] = [];
  hook?: Hook;

  put(x: number, z: number, etag: string, chunks: Pair[]) { this.shards.set(`${x}:${z}`, { x, z, etag, chunks }); }
  meta(): ShardMeta[] {
    return [...this.shards.values()].sort((a, b) => a.x - b.x || a.z - b.z).map(s => ({ x: s.x, z: s.z, etag: s.etag, count: s.chunks.length }));
  }
  manifest() { return { shardSpan: 64, worldEtag: this.world, paletteEtag: this.paletteTag, shards: this.meta() }; }
  count(path: string) { return this.calls.filter(c => c.path === path).length; }

  readonly fetch: FetchFn = async (url, init) => {
    const u = new globalThis.URL(url, 'http://fixture.invalid');
    const headers = new Headers(init?.headers);
    const call: Call = { path: u.pathname, q: u.searchParams, match: headers.get('If-Match'), range: headers.get('Range'), signal: init?.signal };
    this.calls.push(call);
    return (await this.hook?.(call)) ?? this.answer(call);
  };

  answer(c: Call): Response {
    const tagged = (body: BodyInit | null, etag: string, status = 200) => new Response(body, { status, headers: { ETag: etag } });
    if (this.legacy && c.path !== MAP) return new Response(null, { status: 404 });
    switch (c.path) {
      case SHARDS: return Response.json(this.manifest(), { headers: { ETag: this.world } });
      case PALETTE:
        return c.match === this.paletteTag ? tagged(packed(paletteBytes(this.states, BIOMES)), this.paletteTag) : new Response(null, { status: 412 });
      case COORDS: {
        const s = this.shards.get(`${c.q.get('sx')}:${c.q.get('sz')}`);
        if (!s) return new Response(null, { status: c.match ? 412 : 204 });
        return c.match === s.etag ? tagged(coordsBytes(sorted(s.chunks)), s.etag) : new Response(null, { status: 412 });
      }
      case FRAME: case MACRO: {
        const macro = c.path === MACRO, span = macro ? Number(c.q.get('span')) : 1;
        const x = Number(c.q.get(macro ? 'mx' : 'x')) * span, z = Number(c.q.get(macro ? 'mz' : 'z')) * span;
        const s = this.shards.get(`${Math.floor(x / 64)}:${Math.floor(z / 64)}`);
        if (c.match === null || (c.match !== s?.etag && c.match !== this.world)) return new Response(null, { status: 412 });
        if (macro) return tagged(new Uint8Array(18), c.match);
        if (!s?.chunks.some(([a, b]) => a === x && b === z)) return tagged(null, c.match, 204);
        return tagged(packed(new Uint8Array(2)), c.match);
      }
      case MAP: {
        const f = this.legacy;
        const range = /^bytes=(\d+)-(\d+)$/.exec(c.range ?? '');
        if (!f || !range) return new Response(null, { status: 404 });
        if (c.match !== null && c.match !== f.etag) return new Response(null, { status: 412 });
        const [start, end] = [Number(range[1]), Number(range[2])];
        return new Response(f.file.slice(start, end + 1), {
          status: 206, headers: { ETag: f.etag, 'Content-Range': `bytes ${start}-${end}/${f.file.length}` },
        });
      }
    }
    return new Response(null, { status: 404 });
  }
}

function setup(options: VmapClientOptions = {}) {
  const server = new FakeServer();
  server.put(0, 0, '"a1"', [[1, 2], [3, 4]]);
  server.put(1, 0, '"b1"', [[64, 0]]);
  server.put(5, 5, '"c1"', [[320, 320]]);
  const client = new VmapClient(MAP, server.fetch, { sleep: async () => {}, ...options });
  const changes: SnapshotChange[] = [];
  const invalidations: number[] = [];
  client.onChange(c => changes.push(c));
  client.onInvalidate(s => invalidations.push(s));
  const shardEvents = () => changes.filter(c => c.shard).map(c => c.shard);
  const coordsCalls = () => server.calls.filter(c => c.path === COORDS).map(c => [`${c.q.get('sx')}:${c.q.get('sz')}`, c.match]);
  return { server, client, changes, invalidations, shardEvents, coordsCalls };
}

describe('shard manifest and table', () => {
  it('rejects anything but a valid 64-span manifest', () => {
    const ok = { shardSpan: 64, worldEtag: '"w"', paletteEtag: '"p"', shards: [{ x: -1, z: 0, etag: '"s"', count: 3 }] };
    expect(parseManifest(ok)).toEqual({ worldEtag: '"w"', paletteEtag: '"p"', shards: [{ x: -1, z: 0, etag: '"s"', count: 3 }] });
    expect(parseManifest({ ...ok, shardSpan: 32 })).toBeNull();
    expect(parseManifest({ ...ok, worldEtag: 'W/"w"' })).toBeNull();
    expect(parseManifest({ ...ok, shards: [{ x: 0.5, z: 0, etag: '"s"', count: 1 }] })).toBeNull();
    expect(parseManifest({ ...ok, shards: [{ x: 0, z: 0, etag: '"s"', count: 4097 }] })).toBeNull();
    expect(parseManifest({ ...ok, shards: [ok.shards[0], ok.shards[0]] })).toBeNull();
    expect(parseManifest('<!doctype html>')).toBeNull();
  });

  it('finds the shards a block-unit circle touches, nearest distance per shard', () => {
    const table = new ShardTable([
      { x: 0, z: 0, etag: '"a"', count: 1 }, { x: 1, z: 0, etag: '"b"', count: 1 }, { x: -1, z: -1, etag: '"c"', count: 1 },
    ]);
    const wanted = table.wanted([{ x: 100, z: 100, radius: 5000 }]);
    expect([...wanted].map(([s, d]) => [s.key, Math.round(d)])).toEqual([['0:0', 0], ['1:0', SHARD - 100], ['-1:-1', Math.round(Math.hypot(100, 100))]]);
    // A huge radius scans the table instead of every empty cell.
    expect(table.wanted([{ x: 0, z: 0, radius: 1e12 }]).size).toBe(3);
    expect(table.wanted([{ x: NaN, z: 0, radius: 10 }]).size).toBe(0);
  });
});

describe('fetchExact (coordinate picks)', () => {
  it('survives the stream cancelling the same frame and answers null for missing ones', async () => {
    const { server, client } = setup();
    await client.open();
    const { signal } = new AbortController();
    const frame = client.fetchExact(1, 2, signal);
    client.cancel(0, 1, 2);
    expect((await frame)?.entry).toMatchObject({ lod: 0, scX: 1, scZ: 2 });
    expect(await client.fetchExact(9, 9, signal)).toBeNull();
    const before = server.calls.length;
    expect(await client.fetchExact(-1, 0, signal)).toBeNull();
    expect(server.calls.length).toBe(before);
    const abort = new AbortController();
    const late = client.fetchExact(3, 4, abort.signal);
    abort.abort();
    await expect(late).rejects.toThrow();
  });

  it('reads single-file worlds through Range when the server has no /frame', async () => {
    const { server, client } = setup();
    server.legacy = snapshot();
    await client.open();
    const { signal } = new AbortController();
    expect((await client.fetchExact(-2, 3, signal))?.entry).toMatchObject({ lod: 0, scX: -2, scZ: 3 });
    expect(await client.fetchExact(0, 0, signal)).toBeNull();
    // The stream wants the same frame: each side owns its bytes (workers take them over) and its lifetime.
    const [streamed, picked] = await Promise.all([client.request(0, -2, 3, 0), client.fetchExact(-2, 3, signal)]);
    structuredClone(streamed!.bytes, { transfer: [streamed!.bytes] });
    expect(picked!.bytes.byteLength).toBeGreaterThan(0);
    const cancelled = client.request(0, -2, 3, 0), kept = client.fetchExact(-2, 3, signal);
    client.cancel(0, -2, 3);
    await expect(cancelled).rejects.toThrow();
    expect((await kept)?.bytes.byteLength).toBeGreaterThan(0);
  });
});

describe('sharded VmapClient', () => {
  it('opens from the manifest and palette without touching map.vmap, and loads no shard by itself', async () => {
    const { server, client, changes, invalidations } = setup({ dimension: 1 });
    await client.open();
    expect(client.sharded).toBe(true);
    expect(client.state).toBe('ready');
    expect(client.header).toBeNull();
    expect(client.dimension).toBe(1);
    expect(client.etag).toBe('"w1"');
    expect(client.paletteEtag).toBe('"p1"');
    expect(client.palette).toEqual({ blockStates: ['minecraft:air'], biomes: BIOMES });
    expect(client.superChunkCount).toBe(4);
    expect(client.superChunks()).toEqual([]);
    expect(changes).toEqual([{ kind: 'open', superChunks: [], snapshot: 1, etag: '"w1"' }]);
    expect(invalidations).toEqual([]);
    expect(server.calls.map(c => [c.path, c.match])).toEqual([[SHARDS, null], [PALETTE, '"p1"']]);
    expect(server.calls[1]!.q.get('v')).toBe('p1');
  });

  it('reopens the manifest exactly once when the opening palette pin expires', async () => {
    const { server, client } = setup();
    server.hook = c => {
      if (c.path === PALETTE && c.match === '"p1"') {
        server.paletteTag = '"p2"';
        return new Response(null, { status: 412 });
      }
    };
    await client.open();
    expect(server.calls.map(c => c.path)).toEqual([SHARDS, PALETTE, SHARDS, PALETTE]);
    expect(client.paletteEtag).toBe('"p2"');
  });

  it('coalesces six rejected macro requests into one manifest read; absent shards never use a world pin', async () => {
    const { server, client } = setup();
    await client.open();
    client.planShards([AB_VIEW], 0);
    await until(() => client.superChunks().length === 3);
    server.put(0, 0, '"a2"', [[1, 2]]);
    const rejected = await Promise.allSettled(Array.from({ length: 6 }, (_, mx) => client.fetchMacro(3, mx, 0, 8)));
    expect(rejected.every(r => r.status === 'rejected' && r.reason instanceof StaleSnapshotError)).toBe(true);
    await until(() => client.shardCoords(0, 0)?.length === 2);
    expect(server.count(SHARDS)).toBe(2); // one handshake and one recovery
    expect(client.macroSupported).not.toBe(false);
    expect(client.frameSupported).not.toBe(false);
    await expect(client.fetchMacro(2, -1, 0, 8)).rejects.toBeInstanceOf(StaleSnapshotError);
    expect(server.count(MACRO)).toBe(6);
  });

  it('retires a shard immediately on coords 204, retaining neighboring lists and pins', async () => {
    const { server, client, invalidations } = setup();
    await client.open();
    client.planShards([AB_VIEW], 0);
    await until(() => client.superChunks().length === 3);
    const neighbor = client.shardCoords(1, 0);
    server.hook = c => c.path === COORDS && c.q.get('sx') === '0' ? new Response(null, { status: 204 }) : undefined;
    await client.updateShards('"w2"', [{ x: 0, z: 0, count: 1, etag: '"gone"' }]);
    await until(() => client.shardCoords(0, 0) === undefined);
    expect(client.shardCoords(1, 0)).toBe(neighbor);
    expect(client.superChunkCount).toBe(2);
    client.planShards([AB_VIEW], 10000);
    expect(server.count(COORDS)).toBe(3);
    expect(invalidations).toEqual([]);
  });

  it('loads visible shards nearest first, bounded, with one shard change each', async () => {
    const { client, changes, coordsCalls } = setup({ shardConcurrency: 1 });
    await client.open();
    client.planShards([AB_VIEW], 0);
    expect(coordsCalls()).toEqual([['0:0', '"a1"']]);
    await until(() => changes.length === 3);
    expect(coordsCalls()).toEqual([['0:0', '"a1"'], ['1:0', '"b1"']]);
    expect(changes.slice(1)).toEqual([
      { kind: 'partial', superChunks: [], snapshot: 2, etag: '"w1"', shard: { x: 0, z: 0 } },
      { kind: 'partial', superChunks: [], snapshot: 3, etag: '"w1"', shard: { x: 1, z: 0 } },
    ]);
    expect(sorted(client.superChunks())).toEqual([[1, 2], [3, 4], [64, 0]]);
    expect(client.superChunkCount).toBe(4);
    expect([...client.shardCoords(0, 0)!]).toEqual([1, 2, 3, 4]);
    expect(client.shardCoords(5, 5)).toBeUndefined(); // listed but out of view: not loaded
  });

  it('keeps loaded coordinates until the replacement arrives and never installs a superseded answer', async () => {
    const { server, client, changes, coordsCalls } = setup();
    await client.open();
    const old = deferred<Response>();
    server.hook = c => c.path === COORDS && c.match === '"a1"' ? old.promise : undefined;
    client.planShards([A_VIEW], 0);
    await until(() => coordsCalls().length === 1);
    const first = server.calls.at(-1)!;
    // The shard moves on (WebSocket) before its first list arrived.
    server.put(0, 0, '"a2"', [[1, 2], [3, 4], [5, 6]]);
    server.world = '"w2"';
    const replacement = deferred<void>();
    server.hook = c => c.path !== COORDS ? undefined : c.match === '"a1"' ? old.promise : replacement.promise.then(() => server.answer(c));
    await client.updateShards('"w2"', [{ x: 0, z: 0, etag: '"a2"', count: 3 }]);
    expect(first.signal?.aborted).toBe(true);
    expect(coordsCalls()).toEqual([['0:0', '"a1"'], ['0:0', '"a2"']]);
    old.resolve(new Response(coordsBytes([[1, 2], [3, 4]]), { headers: { ETag: '"a1"' } }));
    await flush();
    expect(client.superChunks()).toEqual([]);
    expect(client.superChunkCount).toBe(5);
    replacement.resolve();
    await until(() => changes.length === 2);
    expect(changes[1]).toEqual({ kind: 'partial', superChunks: [], snapshot: 2, etag: '"w2"', shard: { x: 0, z: 0 } });
    expect(sorted(client.superChunks())).toEqual([[1, 2], [3, 4], [5, 6]]);

    // A loaded shard keeps serving its old list while the next one loads.
    const next = deferred<void>();
    server.put(0, 0, '"a3"', [[1, 2]]);
    server.hook = c => c.path === COORDS ? next.promise.then(() => server.answer(c)) : undefined;
    await client.updateShards('"w3"', [{ x: 0, z: 0, etag: '"a3"', count: 1 }]);
    await flush();
    expect(sorted(client.superChunks())).toEqual([[1, 2], [3, 4], [5, 6]]);
    expect(changes).toHaveLength(2);
    next.resolve();
    await until(() => changes.length === 3);
    expect(client.superChunks()).toEqual([[1, 2]]);
    expect(changes[2]).toMatchObject({ snapshot: 3, shard: { x: 0, z: 0 } });
  });

  it('a late manifest never overrides a newer WebSocket shard or world ETag', async () => {
    const { server, client, coordsCalls, invalidations } = setup();
    await client.open();
    client.planShards([A_VIEW], 0);
    await until(() => client.superChunks().length === 2);
    const stale = server.manifest();
    const manifest = deferred<Response>();
    server.hook = c => c.path === SHARDS ? manifest.promise : undefined;
    const resync = client.mapUpdated('"w2"', []); // legacy map_updated on a sharded world: re-read the manifest
    await until(() => server.count(SHARDS) === 2);
    server.hook = undefined;
    server.put(0, 0, '"a3"', [[7, 7]]);
    server.world = '"w3"';
    await client.updateShards('"w3"', [{ x: 0, z: 0, etag: '"a3"', count: 1 }]);
    manifest.resolve(Response.json(stale));
    await resync;
    await until(() => client.superChunks().length === 1);
    expect(client.etag).toBe('"w3"');
    expect(client.superChunks()).toEqual([[7, 7]]);
    expect(coordsCalls()).toEqual([['0:0', '"a1"'], ['0:0', '"a3"']]);
    expect(invalidations).toEqual([]);
  });

  it('a frame 412 refreshes only that shard through the manifest, never a global reset', async () => {
    const { server, client, changes, coordsCalls, invalidations } = setup();
    await client.open();
    client.planShards([AB_VIEW], 0);
    await until(() => client.superChunks().length === 3);
    server.put(0, 0, '"a2"', [[1, 2], [3, 4]]); // published without a WebSocket event reaching us
    server.world = '"w2"';
    const data = await client.request(0, 1, 2, 0);
    expect(data).toMatchObject({ etag: '"a2"', snapshot: client.snapshot, entry: { scX: 1, scZ: 2, lod: 0, uncompressedSize: 2 } });
    expect(server.calls.filter(c => c.path === FRAME).map(c => c.match)).toEqual(['"a1"', '"a2"']);
    expect(coordsCalls()).toEqual([['0:0', '"a1"'], ['1:0', '"b1"'], ['0:0', '"a2"']]);
    expect(changes.at(-1)).toMatchObject({ kind: 'partial', shard: { x: 0, z: 0 } });
    expect(invalidations).toEqual([]);
    expect(client.state).toBe('ready');
    expect(client.etag).toBe('"w2"');
    // Absent frames are answered from the loaded list without a request.
    await expect(client.request(0, 1, 3, 0)).resolves.toBeNull();
    expect(server.count(FRAME)).toBe(2);
  });

  it('requests carry their start snapshot and survive other shards\' changes', async () => {
    const { server, client, invalidations } = setup();
    await client.open();
    client.planShards([AB_VIEW], 0);
    await until(() => client.superChunks().length === 3);
    const gate = deferred<void>();
    server.hook = c => c.path === FRAME ? gate.promise.then(() => server.answer(c)) : undefined;
    const started = client.snapshot;
    const pending = client.request(0, 1, 2, 0);
    await until(() => server.count(FRAME) === 1);
    server.put(1, 0, '"b2"', [[64, 0], [65, 0]]);
    await client.updateShards('"w2"', [{ x: 1, z: 0, etag: '"b2"', count: 2 }]);
    await until(() => client.snapshot === started + 1);
    expect(server.calls.find(c => c.path === FRAME)!.signal?.aborted).toBe(false);
    gate.resolve();
    await expect(pending).resolves.toMatchObject({ etag: '"a1"', snapshot: started });
    expect(invalidations).toEqual([]);
  });

  it('pins macro tiles to their shard ETag; a 412 refreshes just that shard', async () => {
    const { server, client, coordsCalls, invalidations } = setup();
    await client.open();
    client.planShards([A_VIEW], 0);
    await until(() => client.superChunks().length === 2);
    await expect(client.fetchMacro(2, 0, 0, 8)).resolves.toMatchObject({ etag: '"a1"', snapshot: client.snapshot, lod: 2, mx: 0 });
    const call = server.calls.find(c => c.path === MACRO)!;
    expect([call.match, call.q.get('v')]).toEqual(['"a1"', 'a1']);
    server.put(0, 0, '"a2"', [[1, 2]]);
    server.world = '"w2"';
    await expect(client.fetchMacro(2, 0, 0, 8)).rejects.toBeInstanceOf(StaleSnapshotError);
    await until(() => coordsCalls().length === 2);
    await expect(client.fetchMacro(2, 0, 0, 8)).resolves.toMatchObject({ etag: '"a2"' });
    expect(coordsCalls()).toEqual([['0:0', '"a1"'], ['0:0', '"a2"']]);
    expect(client.macroSupported).toBe(true);
    expect(invalidations).toEqual([]);
  });

  it('installs a WebSocket palette before announcing the shard that may use it', async () => {
    const { server, client, changes } = setup();
    await client.open();
    client.planShards([A_VIEW], 0);
    await until(() => changes.length === 2);
    server.paletteTag = '"p2"';
    server.states = ['minecraft:air', 'minecraft:stone'];
    server.put(0, 0, '"a2"', [[1, 2], [3, 4], [9, 9]]);
    server.world = '"w2"';
    const gate = deferred<void>();
    server.hook = c => c.path === PALETTE ? gate.promise.then(() => server.answer(c)) : undefined;
    const update = client.updateShards('"w2"', [{ x: 0, z: 0, etag: '"a2"', count: 3 }], '"p2"');
    await until(() => server.count(COORDS) === 2);
    await flush();
    expect(changes).toHaveLength(2); // the new list waits for the palette
    gate.resolve();
    await update;
    await until(() => changes.length === 4);
    expect(changes.slice(2)).toEqual([
      { kind: 'partial', superChunks: [], snapshot: 3, etag: '"w2"' },
      { kind: 'partial', superChunks: [], snapshot: 4, etag: '"w2"', shard: { x: 0, z: 0 } },
    ]);
    expect(client.paletteEtag).toBe('"p2"');
    expect(client.palette?.blockStates).toEqual(['minecraft:air', 'minecraft:stone']);
  });

  it('refreshPalette is single flight: one manifest, one palette, one change without a shard', async () => {
    const { server, client, changes } = setup();
    await client.open();
    server.paletteTag = '"p2"';
    server.states = ['minecraft:air', 'minecraft:stone'];
    server.world = '"w2"';
    const a = client.refreshPalette(), b = client.refreshPalette();
    expect(b).toBe(a);
    await a;
    expect(server.count(SHARDS)).toBe(2);
    expect(server.count(PALETTE)).toBe(2);
    expect(client.paletteEtag).toBe('"p2"');
    expect(changes.at(-1)).toEqual({ kind: 'partial', superChunks: [], snapshot: 2, etag: '"w2"' });
    // Nothing new: no second palette download.
    await client.refreshPalette();
    expect(server.count(PALETTE)).toBe(2);
  });

  it('LRU-evicts loaded shards outside every view beyond the cache', async () => {
    const { client, shardEvents } = setup({ shardCache: 1 });
    await client.open();
    client.planShards([A_VIEW], 0);
    await until(() => client.superChunks().length === 2);
    client.planShards([C_VIEW], 1);
    await until(() => client.superChunks().length === 3);
    expect(shardEvents()).toEqual([{ x: 0, z: 0 }, { x: 5, z: 5 }]);
    client.planShards([{ x: -50000, z: -50000, radius: 10 }], 2);
    expect(shardEvents()).toEqual([{ x: 0, z: 0 }, { x: 5, z: 5 }, { x: 0, z: 0 }]); // A was used least recently
    expect(client.superChunks()).toEqual([[320, 320]]);
    expect(client.superChunkCount).toBe(4);
  });

  it.each(['moving', 'still'])('retries a failed shard load after backoff while %s', async motion => {
    const { server, client, coordsCalls } = setup({ retries: 0 });
    await client.open();
    let fail = true;
    server.hook = c => {
      if (c.path !== COORDS || !fail) return undefined;
      fail = false;
      return new Response(null, { status: 503 });
    };
    client.planShards([A_VIEW], 0);
    await until(() => coordsCalls().length === 1);
    await flush();
    const tick = (now: number) => motion === 'still' ? client.tickShards(now) : client.planShards([A_VIEW], now);
    tick(999);
    expect(coordsCalls()).toHaveLength(1);
    tick(1000);
    await until(() => client.superChunks().length === 2);
    expect(coordsCalls()).toHaveLength(2);
    expect(client.state).toBe('ready');
  });

  it('/meta reconciliation and legacy map_updated re-read the manifest: changed shards reload, removed ones drop', async () => {
    const { server, client, shardEvents, invalidations } = setup();
    await client.open();
    client.planShards([AB_VIEW], 0);
    await until(() => client.superChunks().length === 3);
    const reconcile = client.metaReconciler();
    server.put(0, 0, '"a2"', [[1, 2]]);
    server.shards.delete('1:0');
    server.world = '"w2"';
    await reconcile('"w2"');
    await until(() => shardEvents().length === 4);
    expect(shardEvents().slice(2)).toEqual([{ x: 1, z: 0 }, { x: 0, z: 0 }]);
    expect(client.superChunks()).toEqual([[1, 2]]);
    expect(client.superChunkCount).toBe(2);
    expect(client.etag).toBe('"w2"');
    await client.mapUpdated('"w2"', [[1, 2]]);
    await client.open('reset'); // WebSocket gap
    expect(server.count(SHARDS)).toBe(4);
    expect(invalidations).toEqual([]);
    expect(client.sharded).toBe(true);
  });

  it('falls back to the single-file protocol when /shards is 404 and stops asking', async () => {
    const { server, client, changes } = setup();
    const f = server.legacy = snapshot(0n);
    await client.open();
    expect(client.sharded).toBe(false);
    expect(client.shardsSupported).toBe(false);
    expect(client.header).not.toBeNull();
    expect(client.dimension).toBe(0);
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(changes).toEqual([{ kind: 'open', superChunks: [], snapshot: 1, etag: f.etag }]);
    await client.open('reset');
    expect(server.count(SHARDS)).toBe(1);
    await expect(client.refreshPalette()).resolves.toBeUndefined();
  });

  it('rebuilds through map.vmap with one full invalidation when the manifest disappears', async () => {
    const { server, client, changes, invalidations } = setup();
    await client.open();
    client.planShards([A_VIEW], 0);
    await until(() => client.superChunks().length === 2);
    const f = server.legacy = snapshot(3n);
    await client.open('reset');
    expect(client.sharded).toBe(false);
    expect(client.paletteEtag).toBeNull();
    expect(invalidations).toEqual([client.snapshot]);
    expect(client.etag).toBe(f.etag);
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(changes.at(-1)).toMatchObject({ kind: 'reset', etag: f.etag });
  });

  // 0..8 bytes do not even hold the palette packet's header.
  it.each([
    [0, false], [7, false], [8, false], [24, false], [24, true],
  ])('never replays a damaged %i-byte copy from the disk cache (delete refused: %s)', async (size, failDelete) => {
    const disk = new MemStorage(), storage = disk as unknown as CacheStorage;
    const earlier = new TileCache({ storage });
    const bad = (tag: string) => ({ status: 200, tag, bytes: new Uint8Array(size).fill(7) });
    expect(earlier.put(`${PALETTE}?v=p1`, '"p1"', bad('"p1"'))).toBe(true);
    expect(earlier.put(`${COORDS}?sx=0&sz=0&v=a1`, '"a1"', bad('"a1"'))).toBe(true);
    await earlier.idle();
    const [cache] = disk.caches.values();
    expect(cache!.entries.size).toBe(2);
    cache!.failDelete = failDelete;

    const { server, client, coordsCalls } = setup({ tileCache: new TileCache({ storage }) });
    await expect(client.open()).rejects.toThrow();
    expect(server.count(PALETTE)).toBe(0); // the cached copy answered
    await client.open('reset');
    expect(server.count(PALETTE)).toBe(1);
    expect(client.state).toBe('ready');

    client.planShards([A_VIEW], 0);
    await until(() => !client.loadingShardCoords);
    expect(coordsCalls()).toEqual([]);
    client.planShards([A_VIEW], 5000);
    await until(() => client.superChunks().length === 2);
    expect(coordsCalls()).toEqual([['0:0', '"a1"']]);
  });

  it('dispose cancels shard loads and rejects waiting requests', async () => {
    const { server, client, coordsCalls } = setup();
    await client.open();
    server.hook = c => c.path === COORDS ? new Promise<Response>(() => {}) : undefined;
    client.planShards([A_VIEW], 0);
    await until(() => coordsCalls().length === 1);
    const waiting = client.request(0, 1, 2, 0); // waits for its shard's coordinates
    client.dispose();
    await expect(waiting).rejects.toMatchObject({ name: 'CancelledError' });
    expect(server.calls.at(-1)!.signal?.aborted).toBe(true);
    expect(client.sharded).toBe(false);
  });
});
