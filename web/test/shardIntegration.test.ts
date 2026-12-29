import { describe, expect, it, vi } from 'vitest';
import type { FetchFn } from '../src/net/api';
import { VmapClient } from '../src/net/vmapClient';
import { Camera } from '../src/render/camera';
import { exactSurface } from '../src/render/pick';
import type { Renderer } from '../src/render/renderer';
import { compileResources } from '../src/resources/baked';
import { WorldStream } from '../src/stream/worldStream';
import { MeshWorkerPool } from '../src/worker/pool';
import { coordsBytes, paletteBytes, packed } from './vmapFixture';

const BASE = '/api/v1/worlds/world';
const MAP = `${BASE}/map.vmap`;
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

/** LOD0 payload: one section, one voxel of block state 1, every biome cell id 1 (both beyond the first palette). */
function newIdsFrame(): Uint8Array {
  const raw = new Uint8Array(2 + 6 + 3 + 64);
  // count; cx, cz, y (i16), n (u16); position 0, state 1, light; then 64 biome ids
  raw.set([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0xf0]);
  raw.fill(1, 11);
  return raw;
}

/** Minimal sharded server speaking only URL-pinned requests; records every call. */
class Server {
  world = '"w1"';
  paletteTag = '"p1"';
  states = ['minecraft:air'];
  biomes = ['minecraft:plains'];
  readonly near = { etag: '"a1"', chunks: [[0, 0]] as [number, number][] };
  /** Thousands of far-away shards the first screen must never touch. */
  readonly far = Array.from({ length: 3000 }, (_, i) => ({ x: 100 + (i % 60), z: 100 + Math.floor(i / 60), etag: `"f${i}"`, count: 4096 }));
  readonly calls: { path: string; q: URLSearchParams; headers: Headers }[] = [];

  /** The palette grew and the manifest moved on; nothing is pushed over a WebSocket. */
  grow(): void {
    this.world = '"w2"';
    this.paletteTag = '"p2"';
    this.states = ['minecraft:air', 'minecraft:stone'];
    this.biomes = ['minecraft:plains', 'minecraft:desert'];
  }

  at(path: string) { return this.calls.filter(c => c.path === `${BASE}/${path}`); }

  readonly fetch: FetchFn = async (url, init) => {
    const u = new globalThis.URL(url, 'http://fixture.invalid');
    const call = { path: u.pathname, q: u.searchParams, headers: new Headers(init?.headers) };
    this.calls.push(call);
    const pinned = (tag: string) => call.q.get('if-match') === 'v' && `"${call.q.get('v')}"` === tag;
    const ok = (body: Uint8Array<ArrayBuffer>, etag: string) => new Response(body, { headers: { ETag: etag } });
    const sx = call.q.get('sx'), sz = call.q.get('sz');
    switch (u.pathname.slice(BASE.length + 1)) {
      case 'shards':
        return Response.json({
          shardSpan: 64, worldEtag: this.world, paletteEtag: this.paletteTag,
          shards: [{ x: 0, z: 0, etag: this.near.etag, count: 1 }, ...this.far],
        }, { headers: { ETag: this.world, 'X-YuiAtlas-If-Match': 'v' } });
      case 'palette':
        return pinned(this.paletteTag) ? ok(packed(paletteBytes(this.states, this.biomes)), this.paletteTag) : new Response(null, { status: 412 });
      case 'coords':
        return pinned(this.near.etag) && sx === '0' && sz === '0' ? ok(coordsBytes(this.near.chunks), this.near.etag) : new Response(null, { status: 412 });
      case 'frame':
        return pinned(this.near.etag) && call.q.get('lod') === '0' && call.q.get('x') === '0' && call.q.get('z') === '0'
          ? ok(packed(newIdsFrame()), this.near.etag) : new Response(null, { status: 412 });
    }
    return new Response(null, { status: 404 });
  };
}

describe('sharded frontend integration (real client, stream and worker pool)', () => {
  it('recovers from palette ids newer than the opened palette without a WebSocket, pinning every request by URL', async () => {
    const server = new Server();
    const client = new VmapClient(MAP, server.fetch, { sleep: async () => {} });
    client.macroSupported = false; // the detail layer alone is enough here
    await client.open();
    expect(client.sharded).toBe(true);
    expect(client.superChunkCount).toBe(1 + 4096 * server.far.length);
    expect(client.superChunks()).toEqual([]);

    const pool = new MeshWorkerPool(null);
    pool.setResources(compileResources(null));
    const puts: string[] = [];
    const renderer = { put: (key: string) => puts.push(key.replace(/^w\d+:/, '')), remove() {} };
    const errors: Error[] = [];
    const stream = new WorldStream(client, pool, renderer as unknown as Renderer, e => errors.push(e),
      { viewDistance: 200, lodRanges: [192, 384, 768, 1536] });

    server.grow(); // frames now use ids the installed palette (p1) does not know
    const camera = new Camera();
    camera.mode = 'orbit';
    camera.target = [32, 64, 32];
    camera.yaw = 0;
    camera.pitch = -Math.PI / 2;
    camera.distance = 10;
    for (let i = 0; i < 100 && !puts.length; i++) {
      stream.update(camera, i * 200); // caller clock, not wall time
      await flush();
    }

    expect(errors).toEqual([]);
    expect(puts).toEqual(['0:0']);
    expect(client.paletteEtag).toBe('"p2"');
    expect(client.palette?.blockStates).toEqual(['minecraft:air', 'minecraft:stone']);

    // Palette p1 then p2, frame fetched again once the palette was refreshed; all pinned in the URL, never by header.
    expect(server.at('palette').map(c => c.q.get('v'))).toEqual(['p1', 'p2']);
    expect(server.at('frame').map(c => c.q.get('v'))).toEqual(['a1', 'a1']);
    expect(server.at('shards')).toHaveLength(2);
    for (const c of ['palette', 'coords', 'frame'].flatMap(p => server.at(p))) {
      expect(c.q.get('if-match')).toBe('v');
      expect(c.headers.get('If-Match')).toBeNull();
    }

    // First screen: only the one near shard's coordinates; no map.vmap, /index, /macro, world-wide /coords or far shard.
    expect(server.at('coords').map(c => `${c.q.get('sx')}:${c.q.get('sz')}`)).toEqual(['0:0']);
    expect(server.calls.map(c => c.path.slice(BASE.length + 1)).filter(p => !['shards', 'palette', 'coords', 'frame'].includes(p))).toEqual([]);
    expect(client.superChunks()).toEqual([[0, 0]]);
    stream.dispose();
    client.dispose();
    pool.dispose();
  });

  it.each([
    // Refused (412) then read again; the manifest brought the new palette along.
    ['a republished shard', '"a2"', ['a1', 'a2']],
    // Read, but with an unknown block id: read again once the palette was refreshed.
    ['a palette that grew', '"a1"', ['a1', 'a1']],
  ])('settles a coordinate pick on LOD0 while only the 2D map is shown, coping with %s', async (_, etag, frames) => {
    const server = new Server();
    const client = new VmapClient(MAP, server.fetch, { sleep: async () => {} });
    await client.open();
    server.grow(); // nothing is pushed over a WebSocket
    server.near.etag = etag;
    const pool = new MeshWorkerPool(null);
    pool.setResources(compileResources(null));
    const put = vi.fn();
    const stream = new WorldStream(client, pool, { put, remove() {} } as unknown as Renderer, () => {});
    stream.setPaused(true);
    const { signal } = new AbortController();
    const flat = (x: number, z: number) => exactSurface({ kind: 'flat', point: [x, 64, z], ray: { o: [0, 0, 0], d: [0, -1, 0], near: 0 } },
      (scX, scZ) => stream.exactMesh(scX, scZ, signal));
    expect((await flat(0.4, 0.6))?.map(Math.floor)).toEqual([0, 0, 0]); // the one recorded voxel, not the map's y = 64
    expect(server.at('frame').map(c => c.q.get('v'))).toEqual(frames);
    expect(await flat(5, 5)).toBeNull();
    expect(await flat(-70, 5)).toBeNull(); // no such shard: nothing to ask for
    expect(server.at('frame')).toHaveLength(frames.length + 1);
    expect(server.at('coords')).toEqual([]);
    expect(put).not.toHaveBeenCalled();
    stream.dispose();
    await expect(stream.exactMesh(0, 0, signal)).resolves.toBeNull();
    client.dispose();
    await expect(stream.exactMesh(0, 0, signal)).rejects.toThrow();
    pool.dispose();
  });
});
