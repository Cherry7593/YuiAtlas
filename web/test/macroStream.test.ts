import { describe, expect, it } from 'vitest';
import type { FetchFn } from '../src/net/api';
import { emptyMesh, type MeshResult } from '../src/mesh/vertex';
import {
  CancelledError, StaleSnapshotError, VmapClient, type ClientState, type FrameData, type MacroData, type SnapshotChange,
} from '../src/net/vmapClient';
import { Camera, START_DISTANCE } from '../src/render/camera';
import type { Renderer } from '../src/render/renderer';
import {
  DETAIL_RANGES, LOOKAHEAD_MAX, LOOKAHEAD_PROTECT, MAX_DETAIL, MAX_MACRO_TASKS, MAX_UPLOADS_PER_FRAME, STREAM_QUALITY_PRESETS,
  UPLOAD_BUDGET_MS, WorldStream, rectDistance, type WorldStreamOptions,
} from '../src/stream/worldStream';
import { MeshJobError, type JobOptions, type MacroJob, type MeshJob, type MeshWorkerPool } from '../src/worker/pool';
import { snapshot } from './vmapFixture';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
async function until(done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i++) await flush();
  expect(done()).toBe(true);
}

// ------------------------------------------------------------------ VmapClient.fetchMacro

describe('VmapClient.fetchMacro', () => {
  const URL = '/api/v1/worlds/world/map.vmap';

  function setup(respond: (url: string, match: string | null) => Response | undefined) {
    const f = snapshot(2n);
    const calls: { url: string; match: string | null }[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      const headers = new Headers(init?.headers);
      const match = headers.get('If-Match');
      if (url.includes('/macro')) {
        calls.push({ url, match });
        const r = respond(url, match);
        if (r) return r;
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '');
      if (!range) return new Response(null, { status: 404 });
      const [start, end] = [Number(range[1]), Number(range[2])];
      if (match !== null && match !== f.etag) return new Response(null, { status: 412 });
      return new Response(f.file.slice(start, end + 1), { status: 206, headers: { ETag: f.etag, 'Content-Range': `bytes ${start}-${end}/${f.file.length}` } });
    };
    const invalidations: number[] = [];
    const client = new VmapClient(URL, fetchFn, { indexUrl: null, frameUrl: null, sleep: async () => {} });
    client.onInvalidate(s => invalidations.push(s));
    return { client, calls, f, invalidations };
  }

  it('pins /macro to the snapshot ETag and returns the raw packet', async () => {
    const body = Uint8Array.of(1, 2, 3, 4);
    const { client, calls, f } = setup((_u, match) => new Response(body, { status: 200, headers: { ETag: match ?? '' } }));
    expect(client.macroUrl).toBe('/api/v1/worlds/world/macro');
    expect(client.macroSupported).toBeNull();
    await client.open();
    const data = await client.fetchMacro(3, -2, 5, 8);
    expect(calls).toEqual([{ url: '/api/v1/worlds/world/macro?lod=3&mx=-2&mz=5&span=8&v=g2', match: f.etag }]);
    expect(data).toMatchObject({ lod: 3, span: 8, mx: -2, mz: 5, etag: f.etag, snapshot: client.snapshot });
    expect([...new Uint8Array(data!.bytes)]).toEqual([1, 2, 3, 4]);
    expect(client.macroSupported).toBe(true);
    const lod1 = await client.fetchMacro(1, 0, 0, 8);
    expect(lod1).toMatchObject({ lod: 1, span: 8, mx: 0, mz: 0 });
    await expect(client.fetchMacro(0, 0, 0, 8)).rejects.toThrow(RangeError);
    await expect(client.fetchMacro(2, 0, 0, 4)).rejects.toThrow(RangeError);
  });

  it('a 404 marks the route unsupported and is never asked again', async () => {
    const { client, calls } = setup(() => new Response(null, { status: 404 }));
    await client.open();
    expect(await client.fetchMacro(2, 0, 0, 8)).toBeNull();
    expect(client.macroSupported).toBe(false);
    expect(await client.fetchMacro(2, 1, 0, 8)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('a host ignoring If-Match (200 with another ETag) counts as unsupported', async () => {
    const { client } = setup(() => new Response(new Uint8Array(18), { status: 200, headers: { ETag: '"other"' } }));
    await client.open();
    expect(await client.fetchMacro(4, 0, 0, 16)).toBeNull();
    expect(client.macroSupported).toBe(false);
  });

  it('412 rebuilds the snapshot like a frame 412', async () => {
    const { client, invalidations } = setup(() => new Response(null, { status: 412 }));
    await client.open();
    const before = client.snapshot;
    await expect(client.fetchMacro(2, 0, 0, 8)).rejects.toBeInstanceOf(StaleSnapshotError);
    expect(invalidations).toEqual([before + 1]);
    expect(client.macroSupported).toBeNull();
  });

  it('a second 412 under the same reread ETag disables /macro instead of wiping the map forever', async () => {
    const { client, invalidations, calls } = setup(() => new Response(null, { status: 412 }));
    await client.open();
    await expect(client.fetchMacro(2, 0, 0, 8)).rejects.toBeInstanceOf(StaleSnapshotError);
    await until(() => client.state === 'ready');
    expect(await client.fetchMacro(2, 0, 0, 8)).toBeNull();
    expect(client.macroSupported).toBe(false);
    expect(invalidations).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('concurrent 412 responses from the same snapshot (or during map_updated) never disable /macro', async () => {
    const f1 = snapshot(2n);
    const f2 = snapshot(3n);
    let current = f1;
    const pending: ReturnType<typeof deferred<Response>>[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      const headers = new Headers(init?.headers);
      const match = headers.get('If-Match');
      if (url.includes('/macro')) {
        if (match === f1.etag) {
          const d = deferred<Response>();
          pending.push(d);
          return d.promise;
        }
        return new Response(Uint8Array.of(1, 2, 3, 4), { status: 200, headers: { ETag: current.etag } });
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '');
      if (!range) return new Response(null, { status: 404 });
      const [start, end] = [Number(range[1]), Number(range[2])];
      if (match !== null && match !== current.etag) return new Response(null, { status: 412 });
      return new Response(current.file.slice(start, end + 1), {
        status: 206, headers: { ETag: current.etag, 'Content-Range': `bytes ${start}-${end}/${current.file.length}` },
      });
    };
    const client = new VmapClient(URL, fetchFn, { indexUrl: null, frameUrl: null, sleep: async () => {} });
    await client.open();
    // Three concurrent /macro requests start under f1
    const p1 = client.fetchMacro(2, 0, 0, 8);
    const p2 = client.fetchMacro(2, 1, 0, 8);
    const p3 = client.fetchMacro(2, 0, 1, 8);
    await until(() => pending.length === 3);
    // Server advances to f2 and WS map_updated begins a partial reload before the 412s return
    current = f2;
    const reload = client.mapUpdated(f2.etag, [[0, 0]]);
    for (const d of pending) d.resolve(new Response(null, { status: 412 }));
    await expect(p1).rejects.toBeInstanceOf(StaleSnapshotError);
    await expect(p2).rejects.toBeInstanceOf(StaleSnapshotError);
    await expect(p3).rejects.toBeInstanceOf(StaleSnapshotError);
    await reload;
    // /macro MUST still be enabled and serve tiles under f2
    expect(client.macroSupported).not.toBe(false);
    const data = await client.fetchMacro(2, 0, 0, 8);
    expect(data).not.toBeNull();
    expect(data!.etag).toBe(f2.etag);
    expect(client.macroSupported).toBe(true);
  });

  it('retries transient failures, then honours cancellation', async () => {
    let n = 0;
    const { client, calls } = setup((_u, match) => ++n < 3 ? new Response(null, { status: 503 }) : new Response(new Uint8Array(18), { status: 200, headers: { ETag: match ?? '' } }));
    await client.open();
    expect((await client.fetchMacro(2, 0, 0, 8))!.bytes.byteLength).toBe(18);
    expect(calls).toHaveLength(3);
    const abort = new AbortController();
    abort.abort();
    await expect(client.fetchMacro(2, 0, 0, 8, abort.signal)).rejects.toBeInstanceOf(CancelledError);
  });

  it('is disabled without a map.vmap sibling URL', () => {
    const client = new VmapClient('https://cdn.example/world.bin', async () => new Response(null, { status: 404 }));
    expect(client.macroUrl).toBeNull();
    expect(client.macroSupported).toBe(false);
  });
});

// ------------------------------------------------------------------ dual-layer WorldStream

const frameKey = (lod: number, x: number, z: number) => `${lod}:${x}:${z}`;
const tileKey = (span: number, mx: number, mz: number) => `${span}:${mx}:${mz}`;

class FakeClient {
  state: ClientState = 'idle';
  snapshot = 0;
  header: { dimension: number } | null = null;
  palette: { blockStates: string[]; biomes: string[] } | null = null;
  coords: [number, number][] = [];
  lastError: Error | null = null;
  macroSupported: boolean | null = null;
  listeners: ((c: SnapshotChange) => void)[] = [];
  invalidListeners: ((snapshot: number) => void)[] = [];
  requests = new Map<string, ReturnType<typeof deferred<FrameData | null>>>();
  macros = new Map<string, { lod: number; result: ReturnType<typeof deferred<MacroData | null>> }>();
  /** Every /macro and Range frame request ever issued. */
  macroLog: string[] = [];
  frameLog: string[] = [];

  onChange(cb: (c: SnapshotChange) => void) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter(l => l !== cb); }; }
  onInvalidate(cb: (s: number) => void) { this.invalidListeners.push(cb); return () => { this.invalidListeners = this.invalidListeners.filter(l => l !== cb); }; }
  superChunks(): [number, number][] { return this.coords.map(([x, z]) => [x, z]); }

  publish(kind: SnapshotChange['kind'], superChunks: [number, number][] = []): void {
    this.snapshot++;
    this.state = 'ready';
    this.header = { dimension: 0 };
    this.palette = { blockStates: ['minecraft:air', 'minecraft:stone'], biomes: ['minecraft:plains'] };
    for (const cb of [...this.listeners]) cb({ kind, superChunks, snapshot: this.snapshot, etag: `"g${this.snapshot}"` });
  }

  request(lod: number, scX: number, scZ: number): Promise<FrameData | null> {
    const k = frameKey(lod, scX, scZ);
    let r = this.requests.get(k);
    if (!r) { this.requests.set(k, r = deferred()); this.frameLog.push(k); }
    return r.promise;
  }
  setPriority(): void {}
  cancel(lod: number, scX: number, scZ: number): void {
    const k = frameKey(lod, scX, scZ);
    const r = this.requests.get(k);
    if (r) { this.requests.delete(k); r.reject(new CancelledError()); }
  }

  fetchMacro(lod: number, mx: number, mz: number, span: number, signal?: AbortSignal): Promise<MacroData | null> {
    const k = tileKey(span, mx, mz);
    const result = deferred<MacroData | null>();
    this.macros.set(k, { lod, result });
    this.macroLog.push(`${k}@${lod}`);
    signal?.addEventListener('abort', () => { if (this.macros.get(k)?.result === result) this.macros.delete(k); result.reject(new CancelledError()); }, { once: true });
    return result.promise;
  }

  resolveFrame(k: string): void {
    const r = this.requests.get(k)!;
    this.requests.delete(k);
    const [lod, scX, scZ] = k.split(':').map(Number) as [number, number, number];
    r.resolve({ entry: { scX, scZ, lod, dataOffset: 128n, compressedSize: 8, uncompressedSize: 8, crc32: 0, updatedAtSec: 0n }, bytes: new ArrayBuffer(8), etag: '"g"', snapshot: this.snapshot });
  }

  resolveMacro(k: string, data: 'ok' | 'missing' = 'ok'): void {
    const m = this.macros.get(k)!;
    this.macros.delete(k);
    if (data === 'missing') { this.macroSupported = false; m.result.resolve(null); return; }
    const [span, mx, mz] = k.split(':').map(Number) as [number, number, number];
    this.macroSupported = true;
    m.result.resolve({ lod: m.lod, span, mx, mz, bytes: new ArrayBuffer(18), etag: '"g"', snapshot: this.snapshot });
  }
}

class FakePool {
  palettes = new Set<string>();
  jobs: { job: MeshJob; result: ReturnType<typeof deferred<MeshResult>> }[] = [];
  macroJobs: { job: MacroJob; result: ReturnType<typeof deferred<MeshResult>> }[] = [];
  setPalette(k: string): void { this.palettes.add(k); }
  dropPalette(k: string): void { this.palettes.delete(k); }
  hasPalette(k: string): boolean { return this.palettes.has(k); }
  mesh(job: MeshJob): Promise<MeshResult> { const result = deferred<MeshResult>(); this.jobs.push({ job, result }); return result.promise; }
  macro(job: MacroJob): Promise<MeshResult> { const result = deferred<MeshResult>(); this.macroJobs.push({ job, result }); return result.promise; }
  finishAll(): void {
    for (const { job, result } of this.jobs.splice(0)) {
      const m = emptyMesh(job.scX, job.scZ, job.lod);
      m.solid = { vertices: new ArrayBuffer(80), quads: 1 };
      result.resolve(m);
    }
    for (const { job, result } of this.macroJobs.splice(0)) {
      const m = emptyMesh(job.mx * job.span, job.mz * job.span, job.lod);
      m.unitScale = job.span;
      m.solid = { vertices: new ArrayBuffer(800), quads: 10 };
      result.resolve(m);
    }
  }
}

class FakeRenderer {
  meshes = new Map<string, MeshResult>();
  puts: string[] = [];
  put(k: string, m: MeshResult): void { this.meshes.set(k, m); this.puts.push(k.replace(/^w\d+:/, '')); }
  remove(k: string): void { this.meshes.delete(k); }
}

function world(min: number, max: number): [number, number][] {
  const out: [number, number][] = [];
  for (let x = min; x <= max; x++) for (let z = min; z <= max; z++) out.push([x, z]);
  return out;
}

function setup(coords: [number, number][], options: WorldStreamOptions = {}) {
  const client = new FakeClient();
  client.coords = coords;
  client.publish('open');
  const pool = new FakePool();
  const renderer = new FakeRenderer();
  const errors: Error[] = [];
  const stream = new WorldStream(client as unknown as VmapClient, pool as unknown as MeshWorkerPool,
    renderer as unknown as Renderer, e => errors.push(e), options);
  const shown = () => [...stream.visible].map(k => k.replace(/^w\d+:/, '')).sort();
  const shownTiles = () => shown().filter(k => k.startsWith('m')).map(k => k.slice(1));
  return { client, pool, renderer, errors, stream, shown, shownTiles };
}

/** Runs frames, answering every request and mesh job, until nothing is pending. */
async function settle(s: ReturnType<typeof setup>, camera: Camera, t: number, answer: 'ok' | 'missing' = 'ok'): Promise<number> {
  for (let i = 0; i < 200; i++) {
    s.stream.update(camera, t);
    t += 110;
    const queued = s.stream as unknown as { finished: Map<string, unknown>; macroFinished: Map<string, unknown> };
    const busy = s.client.macros.size + s.client.requests.size + s.pool.jobs.length + s.pool.macroJobs.length +
      queued.finished.size + queued.macroFinished.size;
    for (const k of [...s.client.macros.keys()]) s.client.resolveMacro(k, answer);
    for (const k of [...s.client.requests.keys()]) s.client.resolveFrame(k);
    await flush();
    s.pool.finishAll();
    await flush();
    if (!busy && i > 2) break;
  }
  return t;
}

/** Every superchunk of `coords` lies under exactly one displayed macro tile. */
function coveredOnce(tiles: string[], coords: [number, number][]): boolean {
  return coords.every(([x, z]) => tiles.filter(t => {
    const [span, mx, mz] = t.split(':').map(Number) as [number, number, number];
    return Math.floor(x / span) === mx && Math.floor(z / span) === mz;
  }).length === 1);
}

describe('dual-layer WorldStream', () => {
  it('does not draw cached coarse siblings after enabling the overview cap', async () => {
    const s = setup([[0, 0], [8, 8]]);
    const camera = new Camera();
    camera.pitch = -Math.PI / 2;
    camera.settle();
    const t = await settle(s, camera, 0);
    expect(s.shownTiles()).toEqual(['8:0:0', '8:1:1']);
    s.stream.setOptions({ maxMacroLod: 1 });
    s.stream.update(camera, t);
    expect(s.shownTiles()).toEqual(['8:0:0']);
  });

  it('opens at 720 blocks with macro tiles only: a 2,048×2,048 world in at most 25 requests, zero single superchunks', async () => {
    const coords = world(-16, 15); // 32×32 superchunks = 1024 single-chunk requests in the old scheme
    const s = setup(coords);
    const camera = new Camera();
    expect(camera.distance).toBe(START_DISTANCE);
    camera.jumpTo([0, 64, 0], START_DISTANCE);
    s.stream.update(camera, 0);
    expect(s.client.macros.size).toBeGreaterThan(0);
    expect(s.client.macros.size).toBeLessThanOrEqual(MAX_MACRO_TASKS); // concurrent tile requests
    await settle(s, camera, 1);
    expect(s.client.frameLog).toEqual([]); // not a single LOD0 (or any) superchunk request
    expect(s.client.macroLog.length).toBeLessThanOrEqual(25);
    expect(s.client.macroLog.length * 40).toBeLessThan(coords.length); // ≥ 40× fewer requests than per superchunk
    expect(s.stream.detailCount).toBe(0);
    expect(s.stream.macroCount).toBe(s.client.macroLog.length);
    expect(coveredOnce(s.shownTiles(), coords)).toBe(true);
    expect(s.shownTiles().every(t => /^(8:-?\d+:-?\d+)|(16:-?\d+:-?\d+)$/.test(t))).toBe(true);
    // one merged mesh per tile: unit scale = span
    for (const [k, m] of s.renderer.meshes) expect(m.unitScale).toBe(Number(k.split(':')[1]!.slice(1)));
  });

  it('zooming in to 120 blocks adds LOD0 detail in front of the camera while the macro base stays', async () => {
    const coords = world(-16, 15);
    const s = setup(coords);
    const camera = new Camera();
    camera.jumpTo([0, 64, 0], 860);
    let t = await settle(s, camera, 1);
    const base = s.stream.macroCount;
    const tiles = s.client.macroLog.length;
    camera.jumpTo([0, 64, 0], 120);
    s.stream.update(camera, t);
    const first = [...s.client.requests.keys()];
    expect(first.length).toBeGreaterThan(0);
    expect(first.some(k => k.startsWith('0:'))).toBe(true);
    expect(first.every(k => Number(k.split(':')[0]) < DETAIL_RANGES.length)).toBe(true); // only LOD0 / LOD1
    expect(s.stream.macroCount).toBeGreaterThan(0); // the base never disappears meanwhile
    t = await settle(s, camera, t + 1);
    expect(s.client.frameLog.length).toBeLessThanOrEqual(MAX_DETAIL);
    expect(s.client.frameLog.length).toBeGreaterThanOrEqual(9);
    expect(s.client.frameLog.every(k => Number(k.split(':')[0]) <= 1)).toBe(true);
    expect(s.stream.detailCount).toBe(s.client.frameLog.length);
    expect(s.stream.macroCount).toBeGreaterThan(0);
    expect(coveredOnce(s.shownTiles(), coords)).toBe(true); // still a complete base under the detail
    expect(s.client.macroLog.length).toBeGreaterThanOrEqual(tiles); // finer macro LOD near the eye is allowed
    expect(base).toBeGreaterThan(0);
    // back up high: detail superchunks leave the display, the macro base remains
    camera.jumpTo([0, 64, 0], 860);
    await settle(s, camera, t + 1);
    expect(s.stream.detailCount).toBe(0);
    expect(coveredOnce(s.shownTiles(), coords)).toBe(true);
  });

  it('falls back to per-superchunk Range loading when /macro answers 404', async () => {
    const coords = world(-8, 7);
    const s = setup(coords, { viewDistance: 300 });
    const camera = new Camera();
    camera.jumpTo([0, 64, 0], 860);
    s.stream.update(camera, 0);
    expect(s.client.macros.size).toBeGreaterThan(0);
    expect(s.stream.macroActive).toBe(true);
    await settle(s, camera, 1, 'missing');
    expect(s.stream.macroActive).toBe(false);
    expect(s.client.macroLog.length).toBeLessThanOrEqual(MAX_MACRO_TASKS); // only the first batch was ever asked
    expect(s.client.frameLog.length).toBeGreaterThan(0);
    expect(s.client.frameLog.some(k => Number(k.split(':')[0]) >= 2)).toBe(true); // far LODs per superchunk again
    expect(s.stream.macroCount + s.stream.detailCount).toBe(s.stream.visible.size); // far LOD2+ count as the base
    expect(s.stream.detailCount).toBeLessThan(s.stream.visible.size);
    expect(s.errors).toEqual([]);
  });

  it('map_updated refreshes both the detail superchunk and the macro tiles containing it, swapping atomically', async () => {
    const coords = world(-16, 15);
    const s = setup(coords);
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 120);
    let t = await settle(s, camera, 1);
    expect(s.shown()).toContain('0:0');
    const tile = s.shownTiles().find(k => k === '8:0:0' || k === '16:0:0')!;
    expect(tile).toBeDefined();
    const before = { macro: s.client.macroLog.length, frames: s.client.frameLog.length };
    const shownBefore = s.shown();
    s.client.publish('partial', [[0, 0]]);
    expect(s.shown()).toEqual(shownBefore); // stale meshes stay until their replacement is ready
    s.stream.update(camera, t);
    expect([...s.client.requests.keys()]).toEqual([expect.stringMatching(/^[01]:0:0$/)]);
    expect([...s.client.macros.keys()]).toEqual([tile]);
    t = await settle(s, camera, t + 1);
    expect(s.client.frameLog.length).toBe(before.frames + 1);
    expect(s.client.macroLog.length).toBe(before.macro + 1);
    expect(s.renderer.puts.filter(k => k === `m${tile}`).length).toBe(2); // same key: atomic replacement
    expect(s.shown()).toEqual(shownBefore);
    // an unrelated far tile is untouched
    s.stream.update(camera, t + 500);
    expect(s.client.macros.size + s.client.requests.size).toBe(0);
  });

  it('keeps a coarse LOD4 tile until all of its finer replacements are resident (no holes, no overlap)', async () => {
    const coords = world(0, 15); // exactly one 16×16 group
    const s = setup(coords);
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 6000);
    let t = await settle(s, camera, 1);
    expect(s.shownTiles()).toEqual(['16:0:0']);
    camera.jumpTo([512, 64, 512], 860);
    s.stream.update(camera, t);
    const kids = [...s.client.macros.keys()].sort();
    expect(kids).toEqual(['8:0:0', '8:0:1', '8:1:0', '8:1:1']);
    for (const k of kids.slice(0, 3)) s.client.resolveMacro(k);
    await flush();
    s.pool.finishAll();
    await flush();
    s.stream.update(camera, (t += 200));
    expect(s.shownTiles()).toEqual(['16:0:0']); // 3 of 4 ready: still the parent alone
    s.client.resolveMacro(kids[3]!);
    await flush();
    s.pool.finishAll();
    await flush();
    s.stream.update(camera, (t += 200));
    expect(s.shownTiles()).toEqual(kids);
    expect(coveredOnce(s.shownTiles(), coords)).toBe(true);
  });

  it('a sparse group swaps its coarse tile for exactly the children that exist', async () => {
    const coords = [...world(0, 7), ...world(8, 15)]; // group 16:0:0 holds only 8:0:0 and 8:1:1
    const s = setup(coords);
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 6000);
    let t = await settle(s, camera, 1);
    expect(s.shownTiles()).toEqual(['16:0:0']);
    camera.jumpTo([512, 64, 512], 860);
    s.stream.update(camera, t);
    expect([...s.client.macros.keys()].sort()).toEqual(['8:0:0', '8:1:1']);
    s.client.resolveMacro('8:0:0');
    await flush();
    s.pool.finishAll();
    await flush();
    s.stream.update(camera, (t += 200));
    expect(s.shownTiles()).toEqual(['16:0:0']); // 1 of 2 ready: still the parent alone
    await settle(s, camera, t);
    expect(s.shownTiles()).toEqual(['8:0:0', '8:1:1']);
    expect(coveredOnce(s.shownTiles(), coords)).toBe(true);
  });

  it('a view change drops queued macro uploads it no longer wants before uploading anything', async () => {
    const s = setup(world(0, 15), { uploadsPerFrame: 1 });
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 860);
    s.stream.update(camera, 0);
    const kids = [...s.client.macros.keys()].sort();
    expect(kids).toEqual(['8:0:0', '8:0:1', '8:1:0', '8:1:1']);
    for (const k of kids) s.client.resolveMacro(k);
    await flush();
    s.pool.finishAll();
    await flush();
    expect(s.renderer.puts).toHaveLength(1); // one upload this frame, three queued
    camera.jumpTo([512, 64, 512], 6000);
    s.stream.update(camera, 200);
    expect(s.renderer.puts).toHaveLength(1); // the coarse view discards the queued children unuploaded
    expect((s.stream as unknown as { macroFinished: Map<string, unknown> }).macroFinished.size).toBe(0);
    expect([...s.client.macros.keys()]).toEqual(['16:0:0']);
    await settle(s, camera, 300);
    expect(s.shownTiles()).toEqual(['16:0:0']);
  });

  it('never brings back a cached tile invalidated by map_updated while an up-to-date cover exists', async () => {
    const coords = world(0, 15);
    const s = setup(coords);
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 6000);
    let t = await settle(s, camera, 1);
    camera.jumpTo([512, 64, 512], 860);
    t = await settle(s, camera, t);
    const kids = ['8:0:0', '8:0:1', '8:1:0', '8:1:1'];
    expect(s.shownTiles()).toEqual(kids);
    s.client.publish('partial', [[3, 3]]); // inside 8:0:0 and the cached (now stale) parent 16:0:0
    t = await settle(s, camera, t);
    expect(s.shownTiles()).toEqual(kids);
    // zoom out: the stale parent must not replace the refreshed children before it is refetched itself
    camera.jumpTo([512, 64, 512], 6000);
    s.stream.update(camera, (t += 200));
    expect(s.shownTiles()).toEqual(kids);
    expect([...s.client.macros.keys()]).toEqual(['16:0:0']);
    t = await settle(s, camera, t);
    expect(s.shownTiles()).toEqual(['16:0:0']);
  });

  it('a focus far outside the directory plans nothing and returns at once', () => {
    const s = setup(world(-4, 3));
    const camera = new Camera();
    for (const p of [1e300, -1e300, 2 ** 53]) {
      camera.jumpTo([p, 64, p], 860);
      s.stream.update(camera, 0);
      expect(s.client.macros.size + s.client.requests.size).toBe(0);
    }
  });

  it('a full invalidation keeps both layers displayed until replaced (zero blackout), while resourcesChanged clears them', async () => {
    const s = setup(world(-4, 3));
    const camera = new Camera();
    camera.jumpTo([0, 64, 0], 120);
    let t = await settle(s, camera, 1);
    const macroBefore = s.stream.macroCount;
    const detailBefore = s.stream.detailCount;
    expect(macroBefore).toBeGreaterThan(0);
    expect(detailBefore).toBeGreaterThan(0);
    // Compact / 412 invalidation: must NOT blank out to 0 大块
    for (const cb of [...s.client.invalidListeners]) cb(s.client.snapshot + 1);
    expect(s.stream.macroCount).toBe(macroBefore);
    expect(s.stream.detailCount).toBe(detailBefore);
    expect(s.stream.visible.size).toBeGreaterThan(0);
    expect(s.stream.macroLoaded).toBeGreaterThan(0);
    expect(s.renderer.meshes.size).toBeGreaterThan(0);
    // New snapshot arrives: still no blackout while fresh tiles swap in atomically
    s.client.publish('reset');
    s.stream.update(camera, (t += 10));
    expect(s.stream.macroCount).toBe(macroBefore);
    expect(s.stream.detailCount).toBe(detailBefore);
    await settle(s, camera, t + 1);
    expect(s.stream.macroCount).toBe(macroBefore);
    expect(s.stream.detailCount).toBe(detailBefore);
    // Resource pack reload drops everything cleanly
    s.stream.resourcesChanged();
    expect(s.stream.visible.size).toBe(0);
    expect(s.stream.macroLoaded).toBe(0);
    expect(s.renderer.meshes.size).toBe(0);
  });

  it('partial map_updated aborts stale in-flight macro fetches and retries immediately without backoff', async () => {
    const s = setup(world(-16, 15));
    const camera = new Camera();
    camera.jumpTo([0, 64, 0], 860);
    s.stream.update(camera, 0);
    const first = [...s.client.macros.keys()];
    expect(first.length).toBeGreaterThan(0);
    // Partial update on an unrelated coord: in-flight macro fetches carry the old ETag and must re-issue immediately
    s.client.publish('partial', [[15, 15]]);
    expect(s.client.macros.size).toBe(0);
    s.stream.update(camera, 10); // immediate replan without 2s backoff
    expect(s.client.macros.size).toBeGreaterThan(0);
    await settle(s, camera, 20);
    expect(s.stream.macroActive).toBe(true);
    expect(s.stream.macroCount).toBeGreaterThan(0);
    expect(s.errors).toEqual([]);
  });

  it('tilted orbit view prioritizes LOD0 detail at the screen-centre focus over areas under/behind the eye', async () => {
    const s = setup(world(-12, 12));
    const camera = new Camera();
    // Matches real tilted view: height ~300, distance 522, focus at (168, 65, -17) -> eye ~427 blocks away.
    camera.jumpTo([168, 65, -17], 522);
    camera.yaw = 0;
    camera.pitch = -Math.asin(300 / 522);
    await settle(s, camera, 0);
    // Focus superchunk (2, -1) must receive LOD0 detail instead of losing the cap to chunks near/behind the eye.
    const detailMeshes = [...s.renderer.meshes.values()].filter(m => !m.unitScale);
    const focusMesh = detailMeshes.find(m => m.scX === 2 && m.scZ === -1);
    expect(focusMesh).toBeDefined();
    expect(focusMesh!.lod).toBe(0);
    // A superchunk strictly behind the camera eye must not consume any detail slot.
    const eye = camera.eye(), fwd = camera.forward();
    const behindScX = Math.floor((eye[0] - fwd[0] * 250) / 64);
    const behindScZ = Math.floor((eye[2] - fwd[2] * 250) / 64);
    expect(detailMeshes.some(m => m.scX === behindScX && m.scZ === behindScZ)).toBe(false);
  });

  it('switches a 600-block tower to LOD0 near its roof even when the camera is far above ground Y=64', async () => {
    const s = setup(world(-8, 8));
    // Give superchunk (0, 0) a 600-block tower roof inside its macro height summary while neighbours stay at Y=64.
    const origMacro = s.pool.macro.bind(s.pool);
    s.pool.macro = (job) => origMacro(job).then(mesh => {
      if (job.mx === 0 && job.mz === 0) {
        const scMaxY = new Int16Array(job.span * job.span).fill(64);
        scMaxY[0] = 600;
        mesh.scMaxY = scMaxY;
      }
      return mesh;
    });
    const camera = new Camera();
    // Eye at Y ≈ 750 (686 blocks above ground Y=64, but only 150 blocks above the Y=600 tower roof).
    camera.jumpTo([32, 64, 32], 710);
    camera.pitch = -Math.asin(686 / 710);
    await settle(s, camera, 0);
    const detailMeshes = [...s.renderer.meshes.values()].filter(m => !m.unitScale);
    const tower = detailMeshes.find(m => m.scX === 0 && m.scZ === 0);
    expect(tower).toBeDefined();
    expect(tower!.lod).toBe(0);
    // Flat neighbour 3 superchunks away at Y=64 stays on macro (eye is 686 blocks above it).
    expect(detailMeshes.some(m => m.scX === 3 && m.scZ === 0)).toBe(false);
  });

  it('serves near macro tiles at LOD1 (2×2) and expands the ring live via setOptions(ultra)', async () => {
    const s = setup(world(-24, 23));
    const camera = new Camera();
    camera.jumpTo([0, 64, 0], 860);
    let t = await settle(s, camera, 0);
    // Center tiles within 900 blocks load at macro LOD1 (2×2) even in the opening overview.
    expect(s.client.macroLog.some(k => k.startsWith('8:0:0@1'))).toBe(true);
    // Switching to ultra expands the LOD1 macro ring from 900 to 1300 blocks without reloading.
    s.client.macroLog.length = 0;
    s.stream.setOptions(STREAM_QUALITY_PRESETS.ultra);
    await settle(s, camera, t + 1);
    expect(s.client.macroLog.some(k => k.endsWith('@1'))).toBe(true);
  });
});

// ------------------------------------------------------------------ frame-time upload budget

describe('time-budgeted uploads', () => {
  /** A stream whose renderer.put costs `cost` ms on a fake clock; `ready` macro meshes finish at once. */
  async function burst(cost: number, ready: number, options: WorldStreamOptions = {}) {
    let now = 0;
    const s = setup(world(-16, 15), { clock: () => now, maxMacroTasks: ready, ...options });
    const put = s.renderer.put.bind(s.renderer);
    s.renderer.put = (k, m) => { now += cost; put(k, m); };
    const camera = new Camera();
    camera.jumpTo([0, 64, 0], 860);
    s.stream.update(camera, 0);
    expect(s.client.macros.size).toBe(ready);
    for (const k of [...s.client.macros.keys()]) s.client.resolveMacro(k);
    await flush();
    s.pool.finishAll();
    await flush();
    const queued = () => (s.stream as unknown as { macroFinished: Map<string, unknown> }).macroFinished.size;
    return { s, camera, queued };
  }

  it('defaults to a 2.5 ms budget capped at 10 uploads per frame', () => {
    expect(UPLOAD_BUDGET_MS).toBe(2.5);
    expect(MAX_UPLOADS_PER_FRAME).toBe(10);
  });

  it('light meshes: up to 10 uploads in one frame, the rest on the next', async () => {
    const { s, camera, queued } = await burst(0.1, 16);
    expect(s.renderer.puts).toHaveLength(MAX_UPLOADS_PER_FRAME);
    expect(queued()).toBe(6);
    s.stream.update(camera, 16);
    expect(s.renderer.puts).toHaveLength(16);
    expect(queued()).toBe(0);
  });

  it('heavy meshes yield the frame once the budget is spent (but always upload at least one)', async () => {
    const medium = await burst(1.5, 8); // 1.5 ms: the second upload ends at 3 ms ≥ 2.5 ms
    expect(medium.s.renderer.puts).toHaveLength(2);
    expect(medium.queued()).toBe(6);
    medium.s.stream.update(medium.camera, 16);
    expect(medium.s.renderer.puts).toHaveLength(4);
    const heavy = await burst(6, 8); // one huge redstone mesh blows the budget alone
    expect(heavy.s.renderer.puts).toHaveLength(1);
    for (let f = 1; f <= 3; f++) heavy.s.stream.update(heavy.camera, 16 * f);
    expect(heavy.s.renderer.puts).toHaveLength(4); // one per frame: still progressing
  });

  it('an explicit uploadsPerFrame is a strict count, whatever the clock says', async () => {
    const { s, queued } = await burst(50, 8, { uploadsPerFrame: 3 });
    expect(s.renderer.puts).toHaveLength(3);
    expect(queued()).toBe(5);
  });
});

// ------------------------------------------------------------------ velocity lookahead

describe('velocity lookahead', () => {
  type Internals = { wants: Map<string, { coord: string; scX: number; scZ: number; priority: number }>;
    macroWants: Map<string, { key: string; span: number; mx: number; mz: number; priority: number }> };

  /** Pans the focus east at `speed` blocks/ms in 16 ms frames, ending at the centre of superchunk (0, 0). */
  function pan(s: ReturnType<typeof setup>, camera: Camera, speed: number, frames = 12): number {
    let t = 0;
    camera.target[0] = 32 - speed * 16 * frames;
    for (let f = 0; f <= frames; f++) {
      s.stream.update(camera, t);
      camera.target[0] += f < frames ? speed * 16 : 0;
      t += 16;
    }
    camera.target[0] = 32;
    s.stream.update(camera, (t += 60)); // replans at the final focus, still within the motion window
    return t;
  }

  it('leans loading toward the motion but never past the squares around the focus', () => {
    const s = setup(world(-24, 23));
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 160);
    camera.yaw = 0;
    camera.pitch = -1.45; // near top-down, looking north: symmetric east / west
    pan(s, camera, 0.8);
    const [lx, lz] = s.stream.lookahead;
    expect(lx).toBeCloseTo(LOOKAHEAD_MAX, 6); // 0.8 blocks/ms × 600 ms, capped at 192
    expect(Math.abs(lz)).toBeLessThan(1e-6);
    const st = s.stream as unknown as Internals;
    // Detail: the focus superchunk is the most urgent; every protected square precedes every leaned one.
    const order = [...st.wants.values()].sort((a, b) => a.priority - b.priority);
    expect(order[0]!.coord).toBe('0:0');
    const isProtected = (scX: number, scZ: number) => rectDistance(32, 32, 0, scX * 64, scZ * 64, 64) <= LOOKAHEAD_PROTECT;
    const lastProtected = Math.max(...order.map((w, i) => isProtected(w.scX, w.scZ) ? i : -1));
    const firstLeaned = order.findIndex(w => !isProtected(w.scX, w.scZ) && w.scX > 0);
    expect(lastProtected).toBeGreaterThanOrEqual(0);
    expect(firstLeaned).toBeGreaterThan(lastProtected);
    // Ahead beats behind at equal distance.
    expect(st.wants.get('3:0')!.priority).toBeLessThan(st.wants.get('-3:0')!.priority);
    // Macro layer: no leaned tile ahead overtakes the tile under the focus; ahead beats behind.
    const focusTile = st.macroWants.get('8:0:0')!;
    const leaned = [...st.macroWants.values()].filter(w => rectDistance(32, 32, 0, w.mx * w.span * 64, w.mz * w.span * 64, w.span * 64) > LOOKAHEAD_PROTECT &&
      w.mx * w.span * 64 > 32);
    expect(leaned.length).toBeGreaterThan(0);
    for (const w of leaned) expect(w.priority).toBeGreaterThan(focusTile.priority);
    // ...and every one of them is more urgent than the same tile seen from the same pose at rest.
    const rest = setup(world(-24, 23));
    rest.stream.update(camera, 0);
    const still = (rest.stream as unknown as Internals).macroWants;
    for (const w of leaned) expect(w.priority).toBeLessThan(still.get(w.key)!.priority);
    for (const [k, w] of st.macroWants) if (w.mx * w.span * 64 + w.span * 64 <= 32) expect(w.priority).toBe(still.get(k)!.priority); // behind: untouched
  });

  it('is symmetric at rest, and resets after a pause or a teleport', () => {
    const s = setup(world(-24, 23));
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 160);
    camera.yaw = 0;
    camera.pitch = -1.45;
    s.stream.update(camera, 0);
    s.stream.update(camera, 100);
    expect(s.stream.lookahead).toEqual([0, 0]);
    const st = s.stream as unknown as Internals;
    expect(st.wants.get('3:0')!.priority).toBeCloseTo(st.wants.get('-3:0')!.priority, 6);
    let t = pan(s, camera, 0.8);
    expect(s.stream.lookahead[0]).toBeGreaterThan(0);
    s.stream.update(camera, (t += 200)); // resting > 120 ms
    expect(s.stream.lookahead).toEqual([0, 0]);
    t = pan(s, camera, 0.8);
    camera.target[0] += 1000; // teleport (marker jump)
    s.stream.update(camera, (t += 16));
    expect(s.stream.lookahead).toEqual([0, 0]);
  });
});

// ------------------------------------------------------------------ pool queue integration

describe('WorldStream ↔ pool queue', () => {
  it('passes priorities and abort signals; a cancelled mesh job still queued frees its slot at once', async () => {
    const s = setup(world(0, 15));
    const opts: JobOptions[] = [];
    const macro = s.pool.macro.bind(s.pool);
    // Emulates MeshWorkerPool: an abort while the job is still queued rejects it with CancelledError.
    s.pool.macro = (job: MacroJob, o?: JobOptions) => {
      opts.push(o ?? {});
      const p = macro(job);
      o?.signal?.addEventListener('abort', () => {
        const i = s.pool.macroJobs.findIndex(j => j.job === job);
        if (i >= 0) s.pool.macroJobs.splice(i, 1)[0]!.result.reject(new CancelledError());
      });
      return p;
    };
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 860);
    s.stream.update(camera, 0);
    for (const k of [...s.client.macros.keys()]) s.client.resolveMacro(k);
    await flush();
    expect(opts).toHaveLength(4);
    expect(opts.every(o => Number.isFinite(o.priority) && o.signal instanceof AbortSignal && !o.signal.aborted)).toBe(true);
    expect(s.stream.macroInFlight).toBe(4);
    camera.jumpTo([512, 64, 512], 6000); // the four children are no longer wanted
    s.stream.update(camera, 200);
    expect(opts.every(o => o.signal!.aborted)).toBe(true);
    await flush();
    expect(s.pool.macroJobs).toHaveLength(0);
    expect(s.stream.macroInFlight).toBe(1); // only the new 16:0:0 fetch: no orphan lingers
    expect(s.errors).toEqual([]);
  });
});

describe('WorldStream cache eviction on refused bytes', () => {
  it('forgets cached bytes only when the worker refused the data itself', async () => {
    const s = setup(world(0, 15));
    const forgotten: string[] = [];
    (s.client as unknown as { forget: (d: MacroData) => void }).forget = d => forgotten.push(`${d.span}:${d.mx}:${d.mz}`);
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 860);
    s.stream.update(camera, 0);
    for (const k of [...s.client.macros.keys()]) s.client.resolveMacro(k);
    await flush();
    const jobs = s.pool.macroJobs.splice(0);
    expect(jobs).toHaveLength(4);
    jobs[0]!.result.reject(new MeshJobError('crc32 mismatch', true));
    jobs[1]!.result.reject(new MeshJobError('unknown palette x', false));
    jobs[2]!.result.reject(new Error('pool disposed'));
    jobs[3]!.result.reject(new Error('worker error: boom'));
    await flush();
    expect(forgotten).toEqual([`8:${jobs[0]!.job.mx}:${jobs[0]!.job.mz}`]);
  });
});

