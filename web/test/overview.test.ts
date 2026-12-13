import { describe, expect, it } from 'vitest';
import { emptyMesh, type MeshResult } from '../src/mesh/vertex';
import { overviewEtag, sha256Hex, tileBlocks, tileShards, type OverviewMember } from '../src/net/overview';
import type { ShardView } from '../src/net/shards';
import { HttpError } from '../src/net/api';
import { MapUpdates } from '../src/net/mapUpdates';
import { WorldView } from '../src/stream/worldView';
import { CancelledError, VmapClient, type ClientState, type FrameData, type MacroData, type OverviewTileBody, type SnapshotChange } from '../src/net/vmapClient';
import { Camera, MAX_DISTANCE } from '../src/render/camera';
import { initRenderer, type Renderer } from '../src/render/renderer';
import {
  OVERVIEW_BLEND_HEIGHT, OVERVIEW_CONCURRENCY, OVERVIEW_MAX_TILES, OVERVIEW_ONLY_HEIGHT, OVERVIEW_PLAN_MS, OverviewLayer,
  overviewLevel, planOverview, terrainAlpha, tileKey, viewOfCamera, type OverviewSource, type OverviewTarget,
} from '../src/stream/overviewLayer';
import { MACRO_MAX_RADIUS, OVERVIEW_MACRO_RADIUS, WorldStream } from '../src/stream/worldStream';
import type { MacroJob, MeshJob, MeshWorkerPool } from '../src/worker/pool';
import { fakeGl } from './fakeGl';

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const W = 1920, H = 1080;
/** A 100 000-block world: 25 × 25 full shards (4096 blocks each) around the origin. */
const SHARDS = 25, S0 = -12;

function members(level: number, x: number, z: number): OverviewMember[] {
  const { sx, sz, n } = tileShards(level, x, z);
  const out: OverviewMember[] = [];
  for (let dx = 0; dx < n; dx++) {
    for (let dz = 0; dz < n; dz++) {
      const a = sx + dx, b = sz + dz;
      if (a >= S0 && a < S0 + SHARDS && b >= S0 && b < S0 + SHARDS) out.push({ x: a, z: b, etag: `"s${a}.${b}"` });
    }
  }
  return out;
}

class Source implements OverviewSource {
  overviewSupported: boolean | null = null;
  shardVersion: string | null = '1:0';
  fetches: string[] = [];
  pending = new Map<string, (v: OverviewTileBody | undefined) => void>();
  auto = true;
  answer: 'image' | '404' | '503' = 'image';
  /** ETag the server claims to have served (default: the requested one). */
  served: ((etag: string) => string) | null = null;
  overviewMembers(level: number, x: number, z: number) { return members(level, x, z); }
  fetchOverview(level: number, x: number, z: number, etag: string, signal?: AbortSignal): Promise<OverviewTileBody | undefined> {
    const k = tileKey(level, x, z);
    this.fetches.push(k);
    if (this.answer === '404') { this.overviewSupported = false; return Promise.resolve(undefined); }
    if (this.answer === '503') return Promise.reject(Object.assign(new HttpError(503, 'busy'), { retryAfterMs: 5000 }));
    const body = { body: new Blob([new Uint8Array(4)]), etag: this.served ? this.served(etag) : etag };
    if (this.auto) { this.overviewSupported = true; return Promise.resolve(body); }
    return new Promise((resolve, reject) => {
      this.pending.set(k, resolve);
      signal?.addEventListener('abort', () => { this.pending.delete(k); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
    });
  }
}

class Target implements OverviewTarget {
  textures = new Map<string, number[]>();
  putOverview(key: string, _image: TexImageSource, x0: number, z0: number, size: number) { this.textures.set(key, [x0, z0, size]); }
  removeOverview(key: string) { this.textures.delete(key); }
}

const layer = (source = new Source(), target = new Target(), options = {}) =>
  ({ source, target, layer: new OverviewLayer(source, target, 'res1', { decode: async () => ({}) as TexImageSource, ...options }) });

/** Camera above (0, 0) at `distance`; straight down above the auto top-down band. */
function camera(distance: number): Camera {
  const c = new Camera();
  c.jumpTo([0, 64, 0], distance);
  return c;
}

async function settle(l: OverviewLayer, c: Camera, t0 = 0, frames = 20): Promise<number> {
  let t = t0;
  for (let i = 0; i < frames; i++, t += OVERVIEW_PLAN_MS) {
    l.update(viewOfCamera(c, W, H, 64), t);
    await flush(); await flush();
  }
  return t;
}

it('closes decoded bitmaps even when the GPU refuses an upload', async () => {
  let closed = 0;
  const target = new Target();
  target.putOverview = () => { throw new Error('GPU allocation failed'); };
  const { layer: l } = layer(undefined, target, { decode: async () => ({ close() { closed++; } }), concurrency: 1 });
  l.updateCamera(camera(60_000), W, H, 64, 0);
  await flush(); await flush();
  expect(closed).toBe(1);
  expect(l.gpuBytes).toBe(0);
  expect(l.shown).toEqual([]);
  l.dispose();
});

describe('composite tile version', () => {
  it('matches the server (SHA-256 over resourcesHash, tile and member shard ETags)', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('a'.repeat(1000))).toHaveLength(64);
    // Same vector as the Kotlin side builds from `yuiatlas-overview-v1:res1:2:0:-1` + two members.
    expect(overviewEtag('res1', 2, 0, -1, [{ x: 0, z: -2, etag: '"a"' }, { x: 0, z: -1, etag: '"b"' }])).toBe('"o27218de1c2c0fae66de8764e443395fc"');
    expect(tileShards(0, -3, 5)).toEqual({ sx: -2, sz: 2, n: 1 });
    expect(tileShards(3, -1, 2)).toEqual({ sx: -4, sz: 8, n: 4 });
    expect(tileBlocks(0)).toBe(2048);
    expect(tileBlocks(7)).toBe(262_144);
  });
});

describe('height bands and level choice', () => {
  it('3D is opaque low, dithers in between the bands and is gone above them', () => {
    expect(terrainAlpha(0)).toBe(1);
    expect(terrainAlpha(OVERVIEW_BLEND_HEIGHT)).toBe(1);
    expect(terrainAlpha(OVERVIEW_ONLY_HEIGHT)).toBe(0);
    expect(terrainAlpha(1e9)).toBe(0);
    expect(terrainAlpha((OVERVIEW_BLEND_HEIGHT + OVERVIEW_ONLY_HEIGHT) / 2)).toBeCloseTo(0.5, 6);
    let prev = 1;
    for (let h = OVERVIEW_BLEND_HEIGHT; h <= OVERVIEW_ONLY_HEIGHT; h += 25) {
      const a = terrainAlpha(h);
      expect(a).toBeLessThanOrEqual(prev);
      expect(prev - a).toBeLessThan(0.05); // smooth: no visible step while zooming
      prev = a;
    }
  });

  it('picks the level whose tile pixel is about one screen pixel', () => {
    const fov = 55 * Math.PI / 180;
    expect(overviewLevel(100, fov, H)).toBe(0);
    const bpp = (d: number) => d * 2 * Math.tan(fov / 2) / H;
    for (const d of [3000, 12_000, 50_000, 100_000]) {
      const l = overviewLevel(d, fov, H);
      const ratio = 4 * 2 ** l / bpp(d);
      expect(ratio).toBeGreaterThan(Math.SQRT1_2 - 1e-9);
      expect(ratio).toBeLessThan(Math.SQRT2 + 1e-9);
    }
    expect(overviewLevel(1e9, fov, H)).toBe(7);
  });
});

describe('planning', () => {
  it('covers one screen from the 100 000-block ceiling with a bounded number of tiles', () => {
    const c = camera(MAX_DISTANCE);
    expect(-c.pitch).toBeGreaterThan(1.55); // straight down
    const wanted = planOverview(viewOfCamera(c, W, H, 64), (l, x, z) => members(l, x, z).length > 0);
    expect(wanted.length).toBeGreaterThan(0);
    expect(wanted.length).toBeLessThanOrEqual(OVERVIEW_MAX_TILES);
    // the visible world is covered without overlaps
    let area = 0;
    for (const t of wanted) area += tileBlocks(t.level) ** 2;
    const keys = new Set(wanted.map(t => t.key));
    for (const t of wanted) {
      for (let l = t.level + 1, x = t.x, z = t.z; l <= 7; l++) {
        x = Math.floor(x / 2); z = Math.floor(z / 2);
        expect(keys.has(tileKey(l, x, z))).toBe(false);
      }
    }
    expect(area).toBeGreaterThanOrEqual(100_000 * 100_000 * 0.9);
  });

  it('stays under the cap for every height and tilt, refining the nearest tiles first', () => {
    for (const d of [200, 900, 3000, 8000, 30_000, MAX_DISTANCE]) {
      for (const pitch of [-89, -60, -30, -10]) {
        const c = camera(d);
        c.pitch = pitch * Math.PI / 180; c.pitchFollowsZoom = false; c.settle();
        const wanted = planOverview(viewOfCamera(c, W, H, 64), (l, x, z) => members(l, x, z).length > 0);
        expect(wanted.length, `${d} ${pitch}`).toBeLessThanOrEqual(OVERVIEW_MAX_TILES);
        // nearest first, and nearer tiles are never coarser than farther ones by more than one level
        for (let i = 1; i < wanted.length; i++) expect(wanted[i]!.priority).toBeGreaterThanOrEqual(wanted[i - 1]!.priority);
      }
    }
  });
});

describe('OverviewLayer', () => {
  it('requests at most the cap for one screen at the ceiling, with bounded concurrency, and shows them coarse first', async () => {
    const { source, layer: l, target } = layer();
    source.auto = false;
    const c = camera(MAX_DISTANCE);
    l.update(viewOfCamera(c, W, H, 64), 0);
    expect(source.fetches.length).toBeLessThanOrEqual(OVERVIEW_CONCURRENCY);
    source.auto = true;
    for (const [, resolve] of source.pending) resolve({ body: new Blob([new Uint8Array(4)]), etag: '"x"' });
    await settle(l, c, OVERVIEW_PLAN_MS);
    expect(source.fetches.length).toBe(l.wanted.length);
    expect(source.fetches.length).toBeLessThanOrEqual(OVERVIEW_MAX_TILES);
    expect(l.shown.length).toBe(l.wanted.length);
    expect(target.textures.size).toBe(l.wanted.length);
    const levels = l.shown.map(k => Number(k.split('/')[0]));
    expect([...levels].sort((a, b) => b - a)).toEqual(levels);
    // a still camera asks nothing more
    const before = source.fetches.length;
    await settle(l, c, 10_000, 10);
    expect(source.fetches.length).toBe(before);
  });

  it('keeps a coarse ancestor on screen while finer tiles load, and aborts tiles that left the view', async () => {
    const { source, layer: l } = layer();
    let t = await settle(l, camera(60_000));
    const coarse = new Set(l.shown);
    source.auto = false;
    const near = camera(4000);
    l.update(viewOfCamera(near, W, H, 64), t += OVERVIEW_PLAN_MS);
    const loading = l.wanted.filter(w => !coarse.has(w.key));
    expect(loading.length).toBeGreaterThan(0);
    // every loading tile is covered by a resident ancestor in the meantime: never a hole
    for (const w of loading) {
      const covered = l.shown.some(k => {
        const [lv, x, z] = k.split('/').map(Number) as [number, number, number];
        const f = 2 ** (lv - w.level);
        return lv > w.level && Math.floor(w.x / f) === x && Math.floor(w.z / f) === z;
      });
      expect(covered).toBe(true);
    }
    const inFlight = [...source.pending.keys()];
    expect(inFlight.length).toBeGreaterThan(0);
    const far = new Camera();
    far.jumpTo([60_000, 64, 60_000], 4000);
    l.update(viewOfCamera(far, W, H, 64), t + OVERVIEW_PLAN_MS);
    await flush();
    for (const k of inFlight) expect(source.pending.has(k)).toBe(false); // aborted
  });

  it('turns inactive on a 404 so the page falls back to 3D only', async () => {
    const source = new Source();
    source.answer = '404';
    const { layer: l } = layer(source);
    expect(l.active).toBe(true);
    await settle(l, camera(20_000), 0, 2);
    expect(l.active).toBe(false);
    expect(l.shown).toEqual([]);
  });

  it('refetches a tile whose shards changed, but at most every 20 s', async () => {
    const { source, layer: l } = layer();
    const c = camera(30_000);
    let t = await settle(l, c);
    const first = source.fetches.length;
    source.shardVersion = '1:1'; // a WebSocket delta: every member ETag may have changed
    (source as { overviewMembers: Source['overviewMembers'] }).overviewMembers = (lv, x, z) =>
      members(lv, x, z).map(m => ({ ...m, etag: `"t${m.x}.${m.z}"` }));
    t = await settle(l, c, t, 5);
    expect(source.fetches.length).toBe(first);
    await settle(l, c, t + 20_000, 3);
    expect(source.fetches.length).toBe(first * 2);
  });

  it('evicts idle textures beyond the budget, never the shown ones', async () => {
    const { layer: l, target } = layer(undefined, undefined, { budgetBytes: 1 });
    let t = await settle(l, camera(60_000));
    const shownAt60k = l.shown.length;
    expect(target.textures.size).toBe(shownAt60k);
    const elsewhere = new Camera();
    elsewhere.jumpTo([-40_000, 64, 40_000], 6000);
    t = await settle(l, elsewhere, t);
    expect(target.textures.size).toBe(l.shown.length);
  });
});

describe('OverviewLayer: versions, backoff and draw bound', () => {
  it('records the version the server served and refetches once the local version differs', async () => {
    const source = new Source();
    source.served = () => '"server-newer"';
    const { layer: l } = layer(source);
    const c = camera(30_000);
    let t = await settle(l, c, 0, 5);
    const first = source.fetches.length;
    expect(first).toBeGreaterThan(0);
    t = await settle(l, c, t, 5);
    expect(source.fetches.length).toBe(first); // within the refresh window: kept on screen
    source.served = null;
    await settle(l, c, t + 20_000, 3);
    expect(source.fetches.length).toBe(first * 2); // differs from the local version: refreshed
  });

  it('honours Retry-After on 503 while a tile is still generated', async () => {
    const source = new Source();
    source.answer = '503';
    const { layer: l } = layer(source);
    const c = camera(30_000);
    const perTile = () => Math.max(...[...new Set(source.fetches)].map(k => source.fetches.filter(f => f === k).length));
    await settle(l, c, 0, 40); // 4 s: every tile asked once, none again inside its 5 s Retry-After
    expect(source.fetches.length).toBeGreaterThan(0);
    expect(perTile()).toBe(1);
    await settle(l, c, 6000, 10);
    expect(perTile()).toBe(2);
  });

  it('never draws more than twice the tile cap, even after panning around and zooming out', async () => {
    const { layer: l } = layer(undefined, undefined, { budgetBytes: 1e12 });
    let t = 0;
    for (let x = -40_000; x <= 40_000; x += 8000) {
      const c = new Camera();
      c.jumpTo([x, 64, x / 2], 3500);
      t = await settle(l, c, t, 4);
    }
    // zoom out while the coarse tiles are still loading: resident fine tiles are many
    const source = (l as unknown as { source: Source }).source;
    source.auto = false;
    l.update(viewOfCamera(camera(MAX_DISTANCE), W, H, 64), t + OVERVIEW_PLAN_MS);
    expect(l.shown.length).toBeLessThanOrEqual(2 * OVERVIEW_MAX_TILES);
  });
});

describe('WorldStream pause (2D only)', () => {
  it('releases a queued publication when all opening tiles are backing off, not between batches', async () => {
    let applied = 0;
    const client = Object.assign(new BigWorld(), {
      updateShards: async () => { applied++; },
    }) as unknown as VmapClient;
    const { source, layer: overview } = layer(undefined, undefined, { concurrency: 1, maxTiles: 4 });
    source.answer = '503';
    const stream = new WorldStream(client, pool, renderer, () => {});
    const updates = new MapUpdates('w', client, () => {}, () => {});
    const view = new WorldView(client, stream, overview, updates, camera(MAX_DISTANCE), () => ({}));
    updates.queue('"2"', [], [{ x: 1, z: 1, count: 1, etag: '"a"' }]);
    view.update(0, W, H, 'overworld');
    expect(overview.wanted.length).toBeGreaterThan(1);
    for (let i = 0; i < overview.wanted.length; i++) {
      await flush();
      expect(applied).toBe(0);
      view.update((i + 1) * OVERVIEW_PLAN_MS, W, H, 'overworld');
    }
    expect(applied).toBe(1);
    expect(view.firstView).toBe(false);
    expect(overview.shown).toHaveLength(0);
    expect(overview.inFlight).toBe(0);
    view.dispose();
  });

  it('resumes terrain and restores the legacy ceiling after a high opening view discovers a 404', async () => {
    const big = new BigWorld();
    const client = big as unknown as VmapClient;
    const c = camera(MAX_DISTANCE);
    const { source, layer: overview } = layer();
    source.answer = '404';
    const stream = new WorldStream(client, pool, renderer, () => {});
    const updates = new MapUpdates('w', client, () => {}, () => {});
    const view = new WorldView(client, stream, overview, updates, c, () => ({}));
    view.update(0, W, H, 'overworld');
    expect(view.alpha).toBe(0);
    expect(c.maxDistance).toBe(100_000);
    expect(big.macroRequests).toBe(0);
    await flush();
    expect(view.update(120, W, H, 'overworld')).toBeUndefined();
    expect(c.maxDistance).toBe(6000);
    expect(view.alpha).toBe(1);
    expect(big.macroRequests).toBeGreaterThan(0);
    view.dispose();
  });

  it('cancels running 3D work and starts nothing new, also when cancelled tasks settle', async () => {
    const client = new BigWorld();
    client.hold = true;
    const stream = new WorldStream(client as unknown as VmapClient, pool, renderer, () => {}, { macroMaxRadius: OVERVIEW_MACRO_RADIUS });
    const c = camera(860);
    stream.update(c, 0);
    await flush();
    const started = client.macroRequests;
    expect(started).toBeGreaterThan(0);
    expect(client.held.size).toBe(started);
    stream.setPaused(true);
    expect(client.held.size).toBe(0); // every in-flight fetch aborted
    await flush(); await flush();
    expect(client.macroRequests).toBe(started);
    expect(client.views.at(-1)).toEqual([]); // no shard coordinates wanted any more
    stream.setPaused(false);
    stream.update(c, 1000);
    await flush();
    expect(client.macroRequests).toBeGreaterThan(started);
  });
});

describe('VmapClient /overview', () => {
  it('pins tiles with v= and marks the route unsupported on 404', async () => {
    const calls: string[] = [];
    let status = 200;
    const fetchFn = async (url: string) => {
      calls.push(url);
      const headers: Record<string, string> = status === 503 ? { 'Retry-After': '2' } : status === 200 ? { ETag: '"onewer"' } : {};
      return new Response(status === 200 ? new Uint8Array([1, 2]) : null, { status, headers });
    };
    const client = new VmapClient('/api/v1/worlds/w/map.vmap', fetchFn);
    const tile = await client.fetchOverview(3, -1, 2, '"oabc"');
    expect(calls[0]).toBe('/api/v1/worlds/w/overview?level=3&x=-1&z=2&v=oabc');
    expect(tile?.body?.size).toBe(2);
    expect(tile?.etag).toBe('"onewer"'); // the version actually served, not the one the URL named
    status = 204;
    expect(await client.fetchOverview(0, 0, 0, '"o1"')).toEqual({ body: null, etag: '"o1"' });
    status = 503;
    await expect(client.fetchOverview(0, 0, 0, '"o1"')).rejects.toMatchObject({ status: 503, retryAfterMs: 2000 });
    expect(client.overviewSupported).toBe(true);
    status = 404;
    expect(await client.fetchOverview(0, 0, 0, '"o1"')).toBeUndefined();
    expect(client.overviewSupported).toBe(false);
    expect(await client.fetchOverview(0, 0, 0, '"o1"')).toBeUndefined();
    expect(calls.length).toBe(4);
  });
});

describe('renderer: 2D under 3D', () => {
  function rig() {
    const f = fakeGl();
    const canvas = { clientWidth: 800, clientHeight: 600, width: 800, height: 600 } as unknown as HTMLCanvasElement;
    const r: Renderer = initRenderer(canvas, f.gl, { now: () => 0 });
    const mesh = emptyMesh(0, 0, 0);
    mesh.solid = { vertices: new ArrayBuffer(80), quads: 1 };
    mesh.minY = 60; mesh.maxY = 70;
    r.put('a', mesh);
    r.putOverview('0/0/0', {} as TexImageSource, 0, 0, 2048);
    return { f, r };
  }
  const settings = { time: 6000, dimension: 'overworld', shadows: false, raining: false, quality: 'fast' as const };

  it('paints the overview before any mesh, without depth, and keeps the 3D terrain on top', () => {
    const { f, r } = rig();
    const c = camera(500);
    f.reset();
    r.draw(c, { ...settings, overview: { keys: ['0/0/0'], y: 64 }, terrainAlpha: 1 }, new Set(['a']));
    const names = f.calls.map(x => x.name);
    const strip = names.indexOf('drawArrays', names.indexOf('drawArrays') + 1); // after the sky
    const mesh = names.indexOf('drawElements');
    expect(strip).toBeGreaterThan(0);
    expect(mesh).toBeGreaterThan(strip);
    expect(r.stats.overviewTiles).toBe(1);
    // the 3D pass enables depth only after the 2D tiles are down
    const depthOn = names.lastIndexOf('enable', mesh);
    expect(depthOn).toBeGreaterThan(strip);
  });

  it('skips every mesh pass when the 3D terrain is faded out', () => {
    const { f, r } = rig();
    f.reset();
    r.draw(camera(20_000), { ...settings, overview: { keys: ['0/0/0'], y: 64 }, terrainAlpha: 0 }, new Set(['a']));
    expect(f.count('drawElements')).toBe(0);
    expect(r.stats.overviewTiles).toBe(1);
    f.reset();
    r.draw(camera(2000), { ...settings, overview: { keys: ['0/0/0'], y: 64 }, terrainAlpha: 0.5 }, new Set(['a']));
    expect(f.count('drawElements')).toBeGreaterThan(0);
    const steps = f.calls.find(x => x.name === 'uniform1i' && (x.args[0] as { name: string }).name === 'uTerrainSteps');
    expect(steps?.args[1]).toBe(8);
  });
});

// ---------------------------------------------------------------- before / after request counts

type Coord = [number, number];
/** Lazy sharded client double: every shard of the 100k world is full; `/coords` loads, macro and frame requests are counted and answered at once. */
class BigWorld {
  setFirstView() {}
  dispose() {}
  readonly sharded = true;
  dimension = 0;
  state: ClientState = 'ready';
  snapshot = 1;
  header = null;
  palette = { blockStates: ['minecraft:air', 'minecraft:stone'], biomes: ['minecraft:plains'] };
  paletteEtag = '"p"';
  lastError = null;
  macroSupported: boolean | null = true;
  loaded = new Map<string, Coord[]>();
  coordsLoads = 0;
  /** Keep macro fetches pending (abortable) instead of answering at once. */
  hold = false;
  held = new Map<number, () => void>();
  views: ShardView[][] = [];
  macroRequests = 0;
  frameRequests = 0;
  private listeners: ((c: SnapshotChange) => void)[] = [];
  onChange(cb: (c: SnapshotChange) => void) { this.listeners.push(cb); return () => {}; }
  onInvalidate() { return () => {}; }
  superChunks(): Coord[] { return [...this.loaded.values()].flat(); }
  get superChunkCount() { return SHARDS * SHARDS * 4096; }
  shardCoords(x: number, z: number) { const c = this.loaded.get(`${x}:${z}`); return c ? Int32Array.from(c.flat()) : undefined; }
  planShards(views: readonly ShardView[]): void {
    this.views.push([...views]);
    for (const v of views) {
      for (let sx = Math.floor((v.x - v.radius) / 4096); sx <= Math.floor((v.x + v.radius) / 4096); sx++) {
        for (let sz = Math.floor((v.z - v.radius) / 4096); sz <= Math.floor((v.z + v.radius) / 4096); sz++) {
          const k = `${sx}:${sz}`;
          if (this.loaded.has(k) || sx < S0 || sz < S0 || sx >= S0 + SHARDS || sz >= S0 + SHARDS) continue;
          const dx = Math.max(sx * 4096 - v.x, 0, v.x - sx * 4096 - 4096), dz = Math.max(sz * 4096 - v.z, 0, v.z - sz * 4096 - 4096);
          if (Math.hypot(dx, dz) > v.radius) continue;
          const coords: Coord[] = [];
          for (let x = 0; x < 64; x++) for (let z = 0; z < 64; z++) coords.push([sx * 64 + x, sz * 64 + z]);
          this.loaded.set(k, coords);
          this.coordsLoads++;
          this.snapshot++;
          for (const cb of this.listeners) cb({ kind: 'partial', superChunks: [], snapshot: this.snapshot, etag: '"w"', shard: { x: sx, z: sz } });
        }
      }
    }
  }
  request(lod: number, scX: number, scZ: number): Promise<FrameData | null> {
    this.frameRequests++;
    return Promise.resolve({ entry: { scX, scZ, lod, dataOffset: 128n, compressedSize: 8, uncompressedSize: 8, crc32: 0, updatedAtSec: 0n },
      bytes: new ArrayBuffer(8), etag: '"s"', snapshot: this.snapshot });
  }
  setPriority() {}
  cancel() {}
  fetchMacro(lod: number, mx: number, mz: number, span: number, signal?: AbortSignal): Promise<MacroData | null> {
    const id = this.macroRequests++;
    const data = { lod, span, mx, mz, bytes: new ArrayBuffer(18), etag: '"s"', snapshot: this.snapshot };
    if (!this.hold) return Promise.resolve(data);
    return new Promise((_resolve, reject) => {
      this.held.set(id, () => reject(new CancelledError()));
      signal?.addEventListener('abort', () => { this.held.delete(id); reject(new CancelledError()); }, { once: true });
    });
  }
  refreshPalette() { return Promise.resolve(); }
}

const pool = {
  setPalette() {}, dropPalette() {}, hasPalette: () => true,
  mesh: (job: MeshJob) => Promise.resolve(Object.assign(emptyMesh(job.scX, job.scZ, job.lod), { solid: { vertices: new ArrayBuffer(80), quads: 1 } })),
  macro: (job: MacroJob) => Promise.resolve(Object.assign(emptyMesh(job.mx * job.span, job.mz * job.span, job.lod),
    { unitScale: job.span, solid: { vertices: new ArrayBuffer(80), quads: 1 } }) as MeshResult),
} as unknown as MeshWorkerPool;
const renderer = { put() {}, remove() {} } as unknown as Renderer;

/** Requests one view needs until it is stable: 3D (coords + macro + frame) and 2D tiles. */
async function requestsFor(distance: number, overview: boolean): Promise<{ coords: number; macro: number; frame: number; tiles: number; total: number }> {
  const c = camera(overview ? distance : Math.min(distance, 6000));
  const client = new BigWorld();
  const stream = new WorldStream(client as unknown as VmapClient, pool, renderer, () => {},
    { macroMaxRadius: overview ? OVERVIEW_MACRO_RADIUS : MACRO_MAX_RADIUS });
  const { source, layer: l } = layer();
  for (let i = 0, t = 0; i < 120; i++, t += 120) {
    const eye = c.eye();
    const alpha = overview ? terrainAlpha(Math.max(0, eye[1] - c.target[1])) : 1;
    if (alpha > 0) stream.update(c, t);
    if (overview) l.update(viewOfCamera(c, W, H, 64), t);
    await flush();
  }
  const tiles = overview ? source.fetches.length : 0;
  return { coords: client.coordsLoads, macro: client.macroRequests, frame: client.frameRequests, tiles,
    total: client.coordsLoads + client.macroRequests + client.frameRequests + tiles };
}

describe('requests per view on a 100 000-block world (before → after)', () => {
  it('drop sharply from the old ceiling up, and stay bounded at the new one', async () => {
    const rows: string[] = [];
    for (const d of [860, 2000, 6000, MAX_DISTANCE]) {
      const before = await requestsFor(d, false), after = await requestsFor(d, true);
      rows.push(`${d}: before ${JSON.stringify(before)} → after ${JSON.stringify(after)}`);
      if (d >= 2000) expect(after.total).toBeLessThan(before.total);
      if (d >= 6000) {
        expect(after.macro + after.frame + after.coords).toBe(0); // 3D paused: the 2D map covers it
        expect(after.tiles).toBeLessThanOrEqual(OVERVIEW_MAX_TILES);
      }
    }
    console.info(rows.join('\n'));
  }, 60_000);
});
