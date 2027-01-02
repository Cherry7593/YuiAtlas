/**
 * A1: the opening view's centre coordinate lists and macro tiles are fetched as soon as the shard manifest (or
 * the single-file snapshot) pins their versions — next to the palette and the resource pack — instead of after
 * the first rendered frame.
 */
import { describe, expect, it } from 'vitest';
import type { FetchFn, ShardMeta } from '../src/net/api';
import { TileCache } from '../src/net/tileCache';
import { PREFETCH_MAX_SHARDS, PREFETCH_MAX_TILES, VmapClient, type MacroData, type PrefetchPlan, type SnapshotChange, type VmapClientOptions } from '../src/net/vmapClient';
import { Camera, START_DISTANCE } from '../src/render/camera';
import { MapUpdates } from '../src/net/mapUpdates';
import { OverviewLayer } from '../src/stream/overviewLayer';
import { WorldView } from '../src/stream/worldView';
import type { Renderer } from '../src/render/renderer';
import {
  FIRST_VIEW_MOVE_LIMIT, FIRST_VIEW_TILES, firstViewMoved, firstViewPlan, MAX_MACRO_TASKS, STREAM_QUALITY_PRESETS, WorldStream,
  type WorldStreamOptions,
} from '../src/stream/worldStream';
import { MACRO_HEADER_SIZE, MACRO_MAGIC, MACRO_VERSION } from '../src/vmap/macro';
import type { MeshWorkerPool } from '../src/worker/pool';
import { coordsBytes, paletteBytes, packed, snapshot } from './vmapFixture';

const BASE = '/api/v1/worlds/world';
const MAP = `${BASE}/map.vmap`, SHARDS = `${BASE}/shards`, PALETTE = `${BASE}/palette`, COORDS = `${BASE}/coords`, MACRO = `${BASE}/macro`;
type Pair = [number, number];
interface Call { path: string; q: URLSearchParams; match: string | null; range: string | null; signal: AbortSignal | null | undefined }

const flush = () => new Promise<void>(r => setTimeout(r, 0));
async function until(done: () => boolean) {
  for (let i = 0; i < 80 && !done(); i++) await flush();
  expect(done()).toBe(true);
}
const sorted = (list: readonly Pair[]) => [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1]);

/** A valid, empty YMCR packet for the requested tile. */
function macroPacket(lod: number, span: number, mx: number, mz: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(MACRO_HEADER_SIZE), v = new DataView(b.buffer);
  v.setUint32(0, MACRO_MAGIC, true); b[4] = MACRO_VERSION; b[5] = lod; b[6] = span; b[7] = 0;
  v.setInt32(8, mx, true); v.setInt32(12, mz, true); v.setUint16(16, 0, true);
  return b;
}

/**
 * Sharded server (http-api-v1 §5.7), or with `legacy` a single-file one. With `hold` every request waits for
 * `wave()`, which answers what is in flight: one network round trip.
 */
class Server {
  world = '"w1"';
  paletteTag = '"p1"';
  legacy: ReturnType<typeof snapshot> | null = null;
  readonly shards = new Map<string, { x: number; z: number; etag: string; chunks: Pair[] }>();
  readonly calls: Call[] = [];
  hold = false;
  /** Status forced on `/macro` (e.g. 412). */
  macroStatus = 200;
  /** This many `/macro` answers arrive truncated; `/palette` fails with 500 while set. */
  macroCorrupt = 0;
  paletteDown = false;
  overviewMissing = false;
  private waiting: (() => void)[] = [];

  put(x: number, z: number, etag: string, chunks: Pair[]) { this.shards.set(`${x}:${z}`, { x, z, etag, chunks }); }
  meta(): ShardMeta[] { return [...this.shards.values()].map(s => ({ x: s.x, z: s.z, etag: s.etag, count: s.chunks.length })); }
  paths(from = 0) { return this.calls.slice(from).map(c => c.path.slice(BASE.length + 1)); }
  count(path: string, from = 0) { return this.calls.slice(from).filter(c => c.path === path).length; }
  get inFlight() { return this.waiting.length; }
  answerOne(index: number) { this.waiting.splice(index, 1)[0]!(); }

  /** Answers every request in flight; returns how many. */
  async wave(): Promise<number> {
    const batch = this.waiting.splice(0);
    for (const go of batch) go();
    for (let i = 0; i < 6; i++) await flush();
    return batch.length;
  }

  readonly fetch: FetchFn = async (url, init) => {
    const u = new globalThis.URL(url, 'http://fixture.invalid');
    const headers = new Headers(init?.headers);
    const call: Call = { path: u.pathname, q: u.searchParams, match: headers.get('If-Match'), range: headers.get('Range'), signal: init?.signal };
    this.calls.push(call);
    if (this.hold) {
      await new Promise<void>((resolve, reject) => {
        this.waiting.push(resolve);
        call.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    }
    return this.answer(call);
  };

  private answer(c: Call): Response {
    const tagged = (body: BodyInit | null, etag: string, status = 200) => new Response(body, { status, headers: { ETag: etag } });
    if (this.legacy && c.path !== MAP && c.path !== MACRO) return new Response(null, { status: 404 });
    switch (c.path) {
      case SHARDS: return Response.json({ shardSpan: 64, worldEtag: this.world, paletteEtag: this.paletteTag, shards: this.meta() });
      case `${BASE}/overview`: return this.overviewMissing ? new Response(null, { status: 404 }) : tagged(new Uint8Array([1]), `"${c.q.get('v')}"`);
      case PALETTE:
        if (this.paletteDown) return new Response(null, { status: 500 });
        return c.match === this.paletteTag ? tagged(packed(paletteBytes(['minecraft:air'], ['minecraft:plains'])), this.paletteTag) : new Response(null, { status: 412 });
      case COORDS: {
        const s = this.shards.get(`${c.q.get('sx')}:${c.q.get('sz')}`);
        return s && c.match === s.etag ? tagged(coordsBytes(sorted(s.chunks)), s.etag) : new Response(null, { status: 412 });
      }
      case MACRO: {
        const span = Number(c.q.get('span')), mx = Number(c.q.get('mx')), mz = Number(c.q.get('mz')), lod = Number(c.q.get('lod'));
        const pin = this.legacy ? this.legacy.etag : this.shards.get(`${Math.floor(mx * span / 64)}:${Math.floor(mz * span / 64)}`)?.etag;
        if (this.macroStatus !== 200) return new Response(null, { status: this.macroStatus });
        if (c.match === null || c.match !== pin) return new Response(null, { status: 412 });
        return tagged(this.macroCorrupt-- > 0 ? macroPacket(lod, span, mx, mz).slice(0, 11) : macroPacket(lod, span, mx, mz), c.match);
      }
      case MAP: {
        const f = this.legacy, range = /^bytes=(\d+)-(\d+)$/.exec(c.range ?? '');
        if (!f || !range) return new Response(null, { status: 404 });
        if (c.match !== null && c.match !== f.etag) return new Response(null, { status: 412 });
        const [start, end] = [Number(range[1]), Number(range[2])];
        return new Response(f.file.slice(start, end + 1), { status: 206, headers: { ETag: f.etag, 'Content-Range': `bytes ${start}-${end}/${f.file.length}` } });
      }
    }
    return new Response(null, { status: 404 });
  }
}

/** Two macro tiles and the shard under the opening view, as `firstViewPlan` would name them. */
const PLAN: PrefetchPlan = { shards: [[0, 0]], macro: [{ lod: 1, span: 8, mx: 0, mz: 0 }, { lod: 2, span: 8, mx: 1, mz: 0 }] };
const VIEW = { x: 100, z: 100, radius: 600 };

function setup(options: VmapClientOptions = {}, plan: PrefetchPlan | null = PLAN) {
  const server = new Server();
  server.put(0, 0, '"a1"', [[1, 2], [9, 1]]);
  server.put(1, 0, '"b1"', [[64, 0]]);
  const client = new VmapClient(MAP, server.fetch, { sleep: async () => {}, ...options });
  const changes: SnapshotChange[] = [];
  client.onChange(c => changes.push(c));
  let planned = 0;
  if (plan) client.setFirstView(() => { planned++; return plan; });
  return { server, client, changes, planned: () => planned };
}

function openingView(decode = async () => ({} as ImageBitmap), distance = 6000, tileCache?: TileCache) {
  const { server, client, changes } = setup({ retries: 0, tileCache }, null);
  server.hold = true;
  const camera = new Camera();
  camera.jumpTo([128, 64, 128], distance);
  const pool = { setPalette() {}, dropPalette() {} } as unknown as MeshWorkerPool;
  const stream = new WorldStream(client, pool, {} as Renderer, () => {});
  const tiles = new Set<string>();
  const overview = new OverviewLayer(client, {
    putOverview: k => tiles.add(k), removeOverview: k => tiles.delete(k),
  }, 'pack', { decode });
  const view = new WorldView(client, stream, overview, new MapUpdates('world', client, () => {}, () => {}), camera, () => ({}));
  const update = (wave: number) => view.update(wave * 150, 1280, 720, 'overworld', false);
  return { server, client, changes, update, tiles, view };
}

describe('first-view overview waterfall', () => {
  it('keeps overview behind a delayed palette cache lookup at the default 3D opening distance', async () => {
    const gate = deferred<void>();
    const storage = { open: async () => {
      await gate.promise;
      return { match: async () => undefined, put: async () => {}, keys: async () => [] };
    } } as unknown as CacheStorage;
    const cache = new TileCache({ storage });
    const { server, client, view, update } = openingView(undefined, START_DISTANCE, cache);
    const opened = client.open();
    await server.wave();
    update(1);
    expect(server.paths()).toEqual(['shards']);
    gate.resolve();
    await until(() => server.count(PALETTE) === 1 && server.count(COORDS) > 0 && server.count(MACRO) > 0);
    update(2);
    const paths = server.paths();
    expect(paths.indexOf('overview')).toBeGreaterThan(paths.indexOf('palette'));
    expect(client.palette).toBeNull(); // overlap the network response, not the cache lookup
    expect(client.sharded).toBe(false);
    await server.wave();
    await opened;
    await cache.idle();
    view.dispose();
  });

  it('plans overview from the pinned table without a network attempt on a warm palette hit', async () => {
    const cache = new TileCache({ storage: null });
    const { server, client, view, update, tiles } = openingView(undefined, 6000, cache);
    const bytes = packed(paletteBytes(['minecraft:air'], ['minecraft:plains']));
    cache.put(`${PALETTE}?v=p1`, server.paletteTag, { status: 200, tag: server.paletteTag, bytes });
    const opened = client.open();
    await server.wave();
    await opened;
    expect(client.sharded).toBe(true);
    update(1);
    expect(server.paths()).toEqual(['shards', 'overview', 'overview']);
    await server.wave();
    expect(tiles.size).toBe(2);
    view.dispose();
  });

  it('falls back to 3D when overview returns 404 during the opening handshake', async () => {
    const { server, client, view, update } = openingView();
    server.overviewMissing = true;
    const opened = client.open();
    await server.wave();
    update(1);
    server.answerOne(1);
    await until(() => client.overviewSupported === false);
    expect(server.calls[3]!.signal?.aborted).toBe(true);
    await server.wave();
    await opened;
    expect(client.sharded).toBe(true);
    expect(update(2)).toBeUndefined();
    expect(view.alpha).toBe(1);
    view.dispose();
  });

  it('drops the preview before a stale manifest falls back to a single file', async () => {
    const { server, client, view, update, tiles } = openingView();
    const opened = client.open();
    await server.wave();
    update(1);
    server.answerOne(1);
    await until(() => tiles.size === 1);
    server.paletteTag = '"p2"';
    server.answerOne(0);
    await until(() => server.count(SHARDS) === 2);
    server.legacy = snapshot();
    server.hold = false;
    await server.wave();
    await opened;
    expect(client.etag).toBe(server.legacy.etag);
    expect(client.shardVersion).toBeNull();
    expect(tiles.size).toBe(0);
    expect(update(2)).toBeUndefined();
    expect(view.alpha).toBe(1);
    view.dispose();
  });

  it('shows the first tile in two HTTP waves without waiting for the pack or starting 3D', async () => {
    const { server, client, view, update, tiles } = openingView();
    const opened = client.open();
    const waves: string[][] = [];
    for (let i = 0; i < 4 && !tiles.size; i++) {
      update(i);
      waves.push(server.paths(server.calls.length - server.inFlight));
      await server.wave();
    }
    await opened;
    expect(tiles.size).toBeGreaterThan(0);
    expect(view.firstView).toBe(true);
    expect(waves).toEqual([['shards'], ['palette', 'overview', 'overview']]);
    update(5);
    expect(server.inFlight).toBe(0);
    view.dispose();
  });

  it.each(['reset', 'dispose'])('drops the unpinned preview on %s, including a late decode', async action => {
    let finish!: (image: ImageBitmap) => void, decoding = false, closed = 0;
    const late = new Promise<ImageBitmap>(resolve => { finish = resolve; });
    const { server, client, view, update, tiles } = openingView(async () => { decoding = true; return late; });
    const opened = client.open();
    await server.wave();
    update(1);
    server.answerOne(1);
    await until(() => decoding);
    if (action === 'reset') void client.open('reset');
    else view.dispose();
    expect(client.shardVersion).toBeNull();
    expect(server.calls.slice(1, 4).every(c => c.signal?.aborted)).toBe(true);
    if (action === 'dispose') await expect(opened).rejects.toThrow('cancelled');
    else {
      await server.wave();
      await server.wave();
      await opened;
    }
    finish({ close: () => { closed++; } } as ImageBitmap);
    await until(() => closed === 1);
    expect(tiles.size).toBe(0);
    expect(view.overview.inFlight).toBe(0);
    view.dispose();
  });

  it('cancels the entire preview after a failed palette and leaves no visible layer', async () => {
    const { server, client, view, update, tiles } = openingView();
    server.paletteDown = true;
    const opened = client.open();
    await server.wave();
    update(1);
    expect(view.overview.inFlight).toBe(2);
    server.answerOne(1);
    await until(() => tiles.size === 1);
    server.answerOne(0);
    await expect(opened).rejects.toThrow();
    expect(client.shardVersion).toBeNull();
    expect(view.overview.gpuBytes).toBe(0);
    expect(view.overview.inFlight).toBe(0);
    expect(tiles.size).toBe(0);
    expect(server.calls[3]!.signal?.aborted).toBe(true);
    view.dispose();
  });

  it('retires preview images and aborts downloads on a stale palette; never exposes provisional 3D state', async () => {
    const { server, client, changes, view, update, tiles } = openingView();
    const opened = client.open();
    await server.wave();
    update(1);
    expect(client.sharded).toBe(false);
    expect(client.palette).toBeNull();
    expect(changes).toEqual([]);
    server.answerOne(1); // first overview before palette
    await until(() => tiles.size === 1);
    expect(view.firstView).toBe(true);
    server.paletteTag = '"p2"';
    server.answerOne(0);
    await until(() => server.count(SHARDS) === 2);
    expect(tiles.size).toBe(0);
    expect(server.calls[3]!.signal?.aborted).toBe(true);
    expect(update(2)).toBeUndefined();
    await server.wave();
    await server.wave();
    await opened;
    expect(client.paletteEtag).toBe('"p2"');
    update(3);
    await server.wave();
    expect(tiles.size).toBe(2);
    view.dispose();
  });
});

describe('first-view prefetch (VmapClient)', () => {
  it('asks for the centre coordinates and macro tiles in the same round trip as the palette', async () => {
    const { server, client, planned } = setup();
    server.hold = true;
    const opened = client.open();
    await flush();
    expect(server.paths()).toEqual(['shards']);
    await server.wave(); // the manifest arrives
    // One wave: palette, the centre shard's coordinates and both centre tiles are in flight together.
    expect(server.paths(1).sort()).toEqual(['coords', 'macro', 'macro', 'palette']);
    expect(client.state).toBe('opening'); // not ready yet: no shard state was touched
    expect(planned()).toBe(1);
    // Each one is pinned to the shard ETag of the manifest it came from.
    expect(server.calls.filter(c => c.path !== SHARDS && c.path !== PALETTE).every(c => c.match === '"a1"' && c.q.get('v') === 'a1')).toBe(true);
    expect(client.prefetching).toBe(3);
    await server.wave();
    await opened;
    expect(client.state).toBe('ready');
    expect(client.shardCoords(0, 0)).toBeUndefined(); // parked, not installed: the regular load does that
    expect(client.stats.prefetch).toBe(3);
  });

  for (const cached of [true, false]) {
    it(`the first frame then finds coordinates and tiles without the network (${cached ? 'tile cache' : 'no tile cache: slots'})`, async () => {
      const tileCache = cached ? new TileCache({ storage: null }) : null;
      const { server, client, changes } = setup({ tileCache });
      await client.open();
      await until(() => server.count(MACRO) === 2 && server.count(COORDS) === 1 && client.prefetching === (cached ? 0 : 3));
      const before = server.calls.length;
      // What WorldStream does on its first frame.
      client.planShards([VIEW], 0);
      await until(() => changes.some(c => c.shard));
      expect(sorted(client.superChunks())).toEqual([[1, 2], [9, 1]]);
      const tile = await client.fetchMacro(1, 0, 0, 8);
      const other = await client.fetchMacro(2, 1, 0, 8);
      expect(server.calls.length).toBe(before); // zero requests: both waves were paid before the first frame
      expect(new Uint8Array(tile!.bytes)).toEqual(macroPacket(1, 8, 0, 0));
      expect(new Uint8Array(other!.bytes)).toEqual(macroPacket(2, 8, 1, 0));
      expect(tile!.etag).toBe('"a1"');
      if (cached) expect(tileCache!.stats.l1Hits).toBeGreaterThanOrEqual(3);
      else expect(client.stats.prefetchHits).toBe(3);
      expect(client.prefetching).toBe(0); // slots are handed over exactly once
      // A buffer handed out is private: transferring it to a worker cannot hurt a later reader.
      structuredClone(tile!.bytes, { transfer: [tile!.bytes] });
      if (cached) expect(new Uint8Array((await client.fetchMacro(1, 0, 0, 8))!.bytes)).toEqual(macroPacket(1, 8, 0, 0));
    });
  }

  it('cuts the round trips before the first macro tile from four to two', async () => {
    /** Round trips until the centre tile is in hand, the first frame coming as soon as the client is ready. */
    const roundTrips = async (prefetch: boolean) => {
      const { server, client, changes } = setup({ tileCache: new TileCache({ storage: null }) }, prefetch ? PLAN : null);
      server.hold = true;
      let tile: MacroData | null = null, framed = false, waves = 0;
      void client.open();
      await flush();
      for (; !tile && waves < 10; waves++) {
        await server.wave();
        if (client.state === 'ready' && !framed) {
          framed = true;
          client.planShards([VIEW], 0);
          void client.fetchMacro(1, 0, 0, 8).then(t => { tile = t; });
          for (let i = 0; i < 6; i++) await flush();
        }
      }
      expect(changes.some(c => c.shard)).toBe(true);
      return waves;
    };
    expect(await roundTrips(false)).toBe(4); // manifest → palette → coordinates → macro
    expect(await roundTrips(true)).toBe(2); // manifest → palette ∥ coordinates ∥ macro
  });

  it('a regular request joins a prefetch still in flight instead of asking twice', async () => {
    const { server, client } = setup({ tileCache: new TileCache({ storage: null }) });
    server.hold = true;
    void client.open();
    await flush();
    await server.wave(); // manifest
    const palette = server.calls.findIndex(c => c.path === PALETTE);
    expect(palette).toBeGreaterThan(0);
    // Let only the palette answer: the client turns ready while its prefetches are still in flight.
    const held = server as unknown as { waiting: (() => void)[] };
    const order = server.calls.slice(1).map(c => c.path);
    held.waiting.splice(order.indexOf(PALETTE), 1)[0]!();
    await until(() => client.state === 'ready');
    expect(client.prefetching).toBe(3);
    const tile = client.fetchMacro(1, 0, 0, 8);
    client.planShards([VIEW], 0);
    for (let i = 0; i < 6; i++) await flush();
    expect(server.count(MACRO)).toBe(2);
    expect(server.count(COORDS)).toBe(1); // no duplicate of either
    await server.wave();
    expect(new Uint8Array((await tile)!.bytes)).toEqual(macroPacket(1, 8, 0, 0));
    await until(() => client.shardCoords(0, 0) !== undefined);
    expect(server.count(MACRO)).toBe(2);
    expect(server.count(COORDS)).toBe(1);
    expect(client.stats.prefetchHits).toBe(2);
  });

  it('never serves another version: a shard whose ETag moved is fetched again under the new one', async () => {
    const { server, client } = setup({ tileCache: null });
    await client.open();
    await until(() => client.prefetching === 3);
    server.put(0, 0, '"a2"', [[1, 2]]);
    await client.updateShards('"w2"', [{ x: 0, z: 0, etag: '"a2"', count: 1 }]);
    expect(client.prefetching).toBe(0); // dropped with the old ETag
    const before = server.calls.length;
    client.planShards([VIEW], 1);
    await until(() => client.shardCoords(0, 0) !== undefined);
    const tile = await client.fetchMacro(1, 0, 0, 8);
    expect(tile!.etag).toBe('"a2"');
    expect(server.calls.slice(before).map(c => [c.path.slice(BASE.length + 1), c.match])).toEqual([['coords', '"a2"'], ['macro', '"a2"']]);
    expect(client.stats.prefetchHits).toBe(0);
    expect(sorted(client.superChunks())).toEqual([[1, 2]]);
  });

  it('a prefetch answered 412 is dropped silently: no resync, no stale mark, no change event', async () => {
    const { server, client, changes } = setup({ tileCache: new TileCache({ storage: null }) });
    server.macroStatus = 412;
    await client.open();
    await until(() => client.prefetching === 0);
    expect(server.count(SHARDS)).toBe(1);
    expect(client.stats.stale).toBe(0);
    expect(changes.map(c => c.kind)).toEqual(['open']);
    // The coordinates were fine and are still used.
    const before = server.count(COORDS);
    client.planShards([VIEW], 0);
    await until(() => client.shardCoords(0, 0) !== undefined);
    expect(server.count(COORDS)).toBe(before);
  });

  for (const cached of [true, false]) {
    it(`a prefetched tile damaged in transit is dropped, not handed to a worker (${cached ? 'tile cache' : 'slots'})`, async () => {
      const tileCache = cached ? new TileCache({ storage: null }) : null;
      const { server, client } = setup({ tileCache });
      server.macroCorrupt = 2; // both prefetched tiles arrive truncated
      await client.open();
      await until(() => server.count(MACRO) === 2 && client.prefetching === (cached ? 0 : 1)); // only the coordinates are parked
      const tile = await client.fetchMacro(1, 0, 0, 8);
      expect(server.count(MACRO)).toBe(3); // fetched again, from the network
      expect(new Uint8Array(tile!.bytes)).toEqual(macroPacket(1, 8, 0, 0));
      expect(client.stats.prefetchHits).toBe(0);
      if (cached) {
        expect(tileCache!.size).toBe(3); // the palette, the coordinates and the good tile…
        expect(await tileCache!.get(`${MACRO}?lod=2&mx=1&mz=0&span=8&v=a1`, '"a1"')).toBeNull(); // …never a damaged one
      }
    });
  }

  it('without a tile cache a parked response goes to exactly one request: a second one asks the network', async () => {
    const { server, client } = setup({ tileCache: null });
    server.hold = true;
    void client.open();
    await flush();
    await server.wave(); // manifest
    await server.wave(); // palette and the prefetches
    await until(() => client.state === 'ready');
    const a = client.fetchMacro(1, 0, 0, 8), b = client.fetchMacro(1, 0, 0, 8);
    for (let i = 0; i < 6; i++) await flush();
    await server.wave();
    const [x, y] = await Promise.all([a, b]);
    expect(server.count(MACRO)).toBe(3); // 2 prefetched + 1 for the second request
    expect(x!.bytes).not.toBe(y!.bytes);
    structuredClone(x!.bytes, { transfer: [x!.bytes] }); // one being transferred to a worker…
    expect(new Uint8Array(y!.bytes)).toEqual(macroPacket(1, 8, 0, 0)); // …leaves the other intact
  });

  it('an open that fails after its manifest leaves nothing in flight or parked', async () => {
    const { server, client } = setup({ tileCache: null, retries: 0 });
    server.paletteDown = true;
    server.hold = true;
    const opened = client.open().catch(e => e);
    await flush();
    await server.wave(); // manifest: palette and prefetches go out
    const ahead = server.calls.filter(c => c.path === COORDS || c.path === MACRO);
    expect(ahead).toHaveLength(3);
    // The palette answers 500 first; the prefetches are still on the wire.
    const held = server as unknown as { waiting: (() => void)[] };
    held.waiting.splice(server.calls.slice(1).findIndex(c => c.path === PALETTE), 1)[0]!();
    expect(await opened).toBeInstanceOf(Error);
    expect(client.state).toBe('error');
    expect(ahead.every(c => c.signal?.aborted)).toBe(true);
    expect(client.prefetching).toBe(0);
  });

  it('a world switch (dispose), a moved camera (cancelPrefetch) and a retired snapshot abort what is in flight', async () => {
    for (const how of ['dispose', 'cancel', 'reset'] as const) {
      const { server, client } = setup();
      server.hold = true;
      void client.open().catch(() => {});
      await flush();
      await server.wave();
      const ahead = server.calls.filter(c => c.path === COORDS || c.path === MACRO);
      expect(ahead).toHaveLength(3);
      expect(ahead.some(c => c.signal?.aborted)).toBe(false);
      if (how === 'dispose') client.dispose();
      else if (how === 'cancel') client.cancelPrefetch();
      else void client.open('reset').catch(() => {});
      expect(ahead.every(c => c.signal?.aborted)).toBe(true);
      expect(client.prefetching).toBe(0);
      client.dispose();
    }
  });

  it('is one shot, capped, and disarmed by cancelPrefetch before the manifest arrives', async () => {
    const many: PrefetchPlan = {
      shards: [[0, 0], [1, 0], [0, 0], [7, 7], [8, 8], [9, 9]],
      macro: Array.from({ length: 9 }, (_, i) => ({ lod: 2, span: 8, mx: i % 8, mz: 0 })),
    };
    const a = setup({}, many);
    await a.client.open();
    await until(() => a.server.count(MACRO) === PREFETCH_MAX_TILES);
    expect(PREFETCH_MAX_TILES).toBe(4);
    expect(PREFETCH_MAX_SHARDS).toBe(4);
    expect(a.server.count(COORDS)).toBe(2); // only shards the manifest lists, each once
    await a.client.open('reset');
    await flush();
    expect(a.planned()).toBe(1);
    expect(a.server.count(MACRO)).toBe(PREFETCH_MAX_TILES);

    const b = setup();
    b.client.cancelPrefetch();
    await b.client.open();
    await flush();
    expect(b.planned()).toBe(0);
    expect(b.server.paths().sort()).toEqual(['palette', 'shards']);

    // Nonsense from the planner is ignored, a throwing planner too.
    const c = setup({}, { shards: [[0.5, 0], [0, 0]], macro: [{ lod: 9, span: 8, mx: 0, mz: 0 }, { lod: 1, span: 7, mx: 0, mz: 0 }, { lod: 1, span: 8, mx: NaN, mz: 0 }] });
    await c.client.open();
    await flush();
    expect(c.server.count(MACRO)).toBe(0);
    const d = setup({}, null);
    d.client.setFirstView(() => { throw new Error('boom'); });
    await d.client.open();
    expect(d.client.state).toBe('ready');
  });

  it('single-file snapshots prefetch the centre tiles that hold a superchunk, pinned to the snapshot ETag', async () => {
    const server = new Server();
    server.legacy = snapshot(3n, 0, [[1, 2], [70, 0]]);
    const client = new VmapClient(MAP, server.fetch, { sleep: async () => {}, tileCache: new TileCache({ storage: null }) });
    client.setFirstView(() => ({ shards: [[0, 0]], macro: [{ lod: 1, span: 8, mx: 0, mz: 0 }, { lod: 2, span: 8, mx: 3, mz: 3 }, { lod: 4, span: 16, mx: 4, mz: 0 }] }));
    await client.open();
    await until(() => server.count(MACRO) === 2 && client.prefetching === 0);
    // Tile 8:3:3 holds nothing and is never asked for.
    expect(server.calls.filter(c => c.path === MACRO).map(c => `${c.q.get('span')}:${c.q.get('mx')}:${c.q.get('mz')}@${c.match}`).sort())
      .toEqual([`16:4:0@${server.legacy.etag}`, `8:0:0@${server.legacy.etag}`]);
    const tile = await client.fetchMacro(1, 0, 0, 8);
    expect(server.count(MACRO)).toBe(2);
    expect(tile!.etag).toBe(server.legacy.etag);
  });
});

// ------------------------------------------------------------------ the plan itself

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

/** Records the macro tiles a real WorldStream asks for. */
class PlanClient {
  state = 'ready' as const;
  snapshot = 1;
  header = { dimension: 0 };
  palette = { blockStates: ['minecraft:air'], biomes: ['minecraft:plains'] };
  macroSupported: boolean | null = null;
  lastError = null;
  coords: Pair[] = [];
  log: string[] = [];
  onChange() { return () => {}; }
  onInvalidate() { return () => {}; }
  superChunks(): Pair[] { return this.coords; }
  request() { return deferred<null>().promise; }
  setPriority() {}
  cancel() {}
  fetchMacro(lod: number, mx: number, mz: number, span: number): Promise<MacroData | null> {
    this.log.push(`${span}:${mx}:${mz}@${lod}`);
    return deferred<MacroData | null>().promise;
  }
}

function firstRequests(camera: Camera, options: WorldStreamOptions, maxMacroTasks = MAX_MACRO_TASKS): string[] {
  const client = new PlanClient();
  for (let x = -96; x < 96; x++) for (let z = -96; z < 96; z++) client.coords.push([x, z]);
  const pool = { setPalette() {}, dropPalette() {}, hasPalette: () => true };
  const renderer = { put() {}, remove() {} };
  const stream = new WorldStream(client as unknown as VmapClient, pool as unknown as MeshWorkerPool, renderer as unknown as Renderer, () => {}, { ...options, maxMacroTasks });
  stream.update(camera, 0);
  stream.dispose();
  return client.log;
}

describe('firstViewPlan', () => {
  const views: [string, () => Camera][] = [
    ['the 720-block opening view', () => { const c = new Camera(); c.jumpTo([137, 64, -420], START_DISTANCE); return c; }],
    ['a 160-block deep link', () => { const c = new Camera(); c.jumpTo([-1900, 70, 333], 160); return c; }],
    ['a tilted far overview', () => { const c = new Camera(); c.jumpTo([40, 64, 40], 3000); c.yaw = 1.1; c.pitch = -0.5; c.settle(); return c; }],
  ];
  for (const [name, make] of views) {
    for (const quality of ['ultra', 'fancy', 'fast'] as const) {
      it(`names exactly the tiles a fresh stream asks for first: ${name}, ${quality}`, () => {
        const preset = STREAM_QUALITY_PRESETS[quality];
        const plan = firstViewPlan(make(), preset);
        expect(plan.macro).toHaveLength(FIRST_VIEW_TILES);
        expect(FIRST_VIEW_TILES).toBe(4);
        const keys = plan.macro.map(t => `${t.span}:${t.mx}:${t.mz}@${t.lod}`);
        // Same tiles, same LOD, same order as the stream's own first requests (so the URLs are identical).
        expect(firstRequests(make(), preset).slice(0, FIRST_VIEW_TILES)).toEqual(keys);
        // Every tile of the plan is one the stream wants at that LOD.
        const all = firstRequests(make(), preset, 4096);
        for (const k of keys) expect(all).toContain(k);
        // The shards are those of the tiles: 1–4 of them.
        expect(plan.shards.length).toBeGreaterThanOrEqual(1);
        expect(plan.shards.length).toBeLessThanOrEqual(4);
        for (const t of plan.macro) expect(plan.shards).toContainEqual([Math.floor(t.mx * t.span / 64), Math.floor(t.mz * t.span / 64)]);
      });
    }
  }

  it('is anchored on the focus and goes stale once the camera leaves it', () => {
    const camera = new Camera();
    camera.jumpTo([5000, 64, -3000], START_DISTANCE);
    const plan = firstViewPlan(camera, STREAM_QUALITY_PRESETS.fancy);
    expect([plan.x, plan.z]).toEqual([5000, -3000]);
    expect(firstViewMoved(plan, camera)).toBe(false);
    camera.jumpTo([5000 + FIRST_VIEW_MOVE_LIMIT - 1, 64, -3000]);
    expect(firstViewMoved(plan, camera)).toBe(false);
    camera.jumpTo([5000 + FIRST_VIEW_MOVE_LIMIT + 1, 64, -3000]);
    expect(firstViewMoved(plan, camera)).toBe(true);
    camera.jumpTo([NaN, 64, 0]);
    expect(firstViewMoved(plan, camera)).toBe(true);
    expect(firstViewPlan(camera, STREAM_QUALITY_PRESETS.fancy).macro).toEqual([]); // nothing sensible to fetch
    expect(firstViewPlan(new Camera(), {}, 0).macro).toEqual([]);
    // Finite, but beyond every superchunk: a tile counter would never advance there.
    for (const p of [1e300, -1e300]) {
      camera.jumpTo([p, 64, p], START_DISTANCE);
      expect(firstViewPlan(camera, STREAM_QUALITY_PRESETS.fancy)).toEqual({ x: p, z: p, shards: [], macro: [] });
    }
  });
});
