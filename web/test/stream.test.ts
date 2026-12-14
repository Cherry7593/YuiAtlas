import { describe, expect, it, vi } from 'vitest';
import { emptyMesh, type MeshResult } from '../src/mesh/vertex';
import { CancelledError, type ClientState, type FrameData, type SnapshotChange, type VmapClient } from '../src/net/vmapClient';
import { Camera } from '../src/render/camera';
import type { Renderer } from '../src/render/renderer';
import { GPU_BUDGET_BYTES, LOD_RANGES, MAX_TASKS, PLAN_INTERVAL_MS, pickLod, superChunkDistance, WorldStream, type WorldStreamOptions } from '../src/stream/worldStream';
import type { MeshJob, MeshWorkerPool } from '../src/worker/pool';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const key = (lod: number, x: number, z: number) => `${lod}:${x}:${z}`;

class FakeClient {
  state: ClientState = 'idle';
  snapshot = 0;
  header: { dimension: number } | null = null;
  palette: { blockStates: string[]; biomes: string[] } | null = null;
  coords: [number, number][] = [];
  lastError: Error | null = null;
  listeners: ((c: SnapshotChange) => void)[] = [];
  invalidListeners: ((snapshot: number) => void)[] = [];
  /** A refresh already reserved its epoch (`begin` / `invalidate`); `publish` completes it. */
  pending = false;
  requests = new Map<string, { priority: number; result: ReturnType<typeof deferred<FrameData | null>> }>();
  cancelled: string[] = [];

  onChange(cb: (c: SnapshotChange) => void): () => void {
    this.listeners.push(cb);
    return () => { this.listeners = this.listeners.filter((l) => l !== cb); };
  }

  onInvalidate(cb: (snapshot: number) => void): () => void {
    this.invalidListeners.push(cb);
    return () => { this.invalidListeners = this.invalidListeners.filter((l) => l !== cb); };
  }

  /** A refresh starts (e.g. a partial map_updated): offsets retired, no event yet. */
  begin(): void {
    this.snapshot++;
    this.state = 'opening';
    this.header = null;
    this.palette = null;
    this.pending = true;
  }

  /** A full rebuild starts (reset / compact / 412 / 416 with a new ETag) and is announced at once. */
  invalidate(): void {
    this.begin();
    for (const cb of [...this.invalidListeners]) cb(this.snapshot);
  }

  /** The pending refresh failed; the client stays in error until its owner retries. */
  failRefresh(err: Error): void {
    this.state = 'error';
    this.lastError = err;
    this.pending = false;
  }

  superChunks(): [number, number][] {
    return this.coords.map(([x, z]) => [x, z]);
  }

  request(lod: number, scX: number, scZ: number, priority: number): Promise<FrameData | null> {
    const k = key(lod, scX, scZ);
    let r = this.requests.get(k);
    if (r) r.priority = priority;
    else this.requests.set(k, r = { priority, result: deferred<FrameData | null>() });
    return r.result.promise;
  }

  setPriority(lod: number, scX: number, scZ: number, priority: number): void {
    const r = this.requests.get(key(lod, scX, scZ));
    if (r) r.priority = priority;
  }

  cancel(lod: number, scX: number, scZ: number): void {
    const k = key(lod, scX, scZ);
    const r = this.requests.get(k);
    if (!r) return;
    this.requests.delete(k);
    this.cancelled.push(k);
    r.result.reject(new CancelledError());
  }

  publish(kind: SnapshotChange['kind'], superChunks: [number, number][] = []): void {
    if (!this.pending) this.snapshot++;
    this.pending = false;
    this.state = 'ready';
    this.lastError = null;
    this.header ??= { dimension: 0 };
    this.palette = { blockStates: ['minecraft:air', `minecraft:s${this.snapshot}`], biomes: ['minecraft:plains'] };
    for (const cb of [...this.listeners]) cb({ kind, superChunks, snapshot: this.snapshot, etag: `"g${this.snapshot}"` });
  }

  resolve(lod: number, scX: number, scZ: number, snapshot = this.snapshot): void {
    const k = key(lod, scX, scZ);
    const r = this.requests.get(k);
    if (!r) throw new Error(`no request ${k}`);
    this.requests.delete(k);
    r.result.resolve({
      entry: { scX, scZ, lod, dataOffset: 128n, compressedSize: 8, uncompressedSize: 8, crc32: 0, updatedAtSec: 0n },
      bytes: new ArrayBuffer(8), etag: `"g${snapshot}"`, snapshot,
    });
  }

  requested(): string[] {
    return [...this.requests.keys()];
  }
}

class FakePool {
  palettes = new Map<string, string[]>();
  dropped: string[] = [];
  jobs: { job: MeshJob; result: ReturnType<typeof deferred<MeshResult>> }[] = [];

  hasPalette(k: string): boolean { return this.palettes.has(k); }
  setPalette(k: string, blockStates: string[]): void { this.palettes.set(k, blockStates); }
  dropPalette(k: string): void { this.palettes.delete(k); this.dropped.push(k); }

  mesh(job: MeshJob): Promise<MeshResult> {
    const result = deferred<MeshResult>();
    this.jobs.push({ job, result });
    return result.promise;
  }

  private take(scX: number, scZ: number) {
    const i = this.jobs.findIndex((j) => j.job.scX === scX && j.job.scZ === scZ);
    if (i < 0) throw new Error(`no mesh job ${scX}:${scZ}`);
    return this.jobs.splice(i, 1)[0]!;
  }

  finish(scX: number, scZ: number, bytes = 144): void {
    const { job, result } = this.take(scX, scZ);
    const mesh = emptyMesh(scX, scZ, job.lod);
    mesh.solid = { vertices: new ArrayBuffer(bytes), quads: bytes / 144 };
    result.resolve(mesh);
  }

  fail(scX: number, scZ: number, err: Error): void {
    this.take(scX, scZ).result.reject(err);
  }
}

class FakeRenderer {
  log: { op: 'put' | 'remove'; key: string; lod?: number }[] = [];
  put(k: string, mesh: MeshResult): void { this.log.push({ op: 'put', key: k, lod: mesh.lod }); }
  remove(k: string): void { this.log.push({ op: 'remove', key: k }); }
  puts(): string[] { return this.log.filter((l) => l.op === 'put').map((l) => `${l.key.replace(/^w\d+:/, '')}@${l.lod}`); }
  removes(): string[] { return this.log.filter((l) => l.op === 'remove').map((l) => l.key.replace(/^w\d+:/, '')); }
}

/** Camera looking straight down at block (x, z) from `height` blocks above the target. */
function topCamera(x: number, z: number, height = 10): Camera {
  const c = new Camera();
  c.mode = 'orbit';
  c.target = [x, 64, z];
  c.yaw = 0;
  c.pitch = -Math.PI / 2;
  c.distance = height;
  return c;
}

function grid(n: number): [number, number][] {
  const out: [number, number][] = [];
  for (let x = -n; x <= n; x++) for (let z = -n; z <= n; z++) out.push([x, z]);
  return out;
}

function setup(coords: [number, number][], options: WorldStreamOptions = {}, open = false) {
  const client = new FakeClient();
  client.coords = coords;
  if (open) client.publish('open');
  const pool = new FakePool();
  const renderer = new FakeRenderer();
  const errors: Error[] = [];
  const stream = new WorldStream(client as unknown as VmapClient, pool as unknown as MeshWorkerPool,
    // Scheduling tests keep the original M2 LOD bands; the M3 defaults have their own tests.
    renderer as unknown as Renderer, (e) => errors.push(e), { viewDistance: 200, lodRanges: [192, 384, 768, 1536], ...options });
  const visible = () => [...stream.visible].map((k) => k.replace(/^w\d+:/, '')).sort();
  return { client, pool, renderer, errors, stream, visible };
}

/** Fetch + mesh one superchunk to completion. */
async function load(client: FakeClient, pool: FakePool, lod: number, x: number, z: number, bytes?: number) {
  client.resolve(lod, x, z);
  await flush();
  pool.finish(x, z, bytes);
  await flush();
}

describe('LOD selection', () => {
  it('maps distance bands to LOD 0..4', () => {
    expect(LOD_RANGES).toEqual([144, 300, 620, 1280]);
    expect(pickLod(0)).toBe(0);
    expect(pickLod(144)).toBe(0);
    expect(pickLod(145)).toBe(1);
    expect(pickLod(1280)).toBe(3);
    expect(pickLod(1281)).toBe(4);
    expect(pickLod(1e6)).toBe(4);
  });

  it('holds the current level inside the hysteresis margin on both sides', () => {
    expect(pickLod(150, 0)).toBe(0); // 144 * 1.12 = 161.28
    expect(pickLod(161, 0)).toBe(0);
    expect(pickLod(162, 0)).toBe(1);
    expect(pickLod(130, 1)).toBe(1); // 144 * 0.88 = 126.72
    expect(pickLod(126, 1)).toBe(0);
    expect(pickLod(1200, 4)).toBe(4); // 1280 * 0.88 = 1126.4
    expect(pickLod(1100, 4)).toBe(3);
    expect(pickLod(2000, 0)).toBe(4);
    expect(pickLod(10, 4)).toBe(0);
  });

  it('counts the top-down camera height in the distance', () => {
    expect(superChunkDistance(32, 32, 0, 0, 0)).toBe(0);
    expect(superChunkDistance(32, 32, 0, 2, 0)).toBe(96);
    expect(superChunkDistance(32, 32, 72, 2, 0)).toBe(120);
    expect(superChunkDistance(32, 32, 0, -2, 0)).toBe(96);
    expect(pickLod(superChunkDistance(32, 32, 300, 0, 0))).toBe(1);
  });
});

describe('WorldStream lifecycle', () => {
  it('skips a view outside the directory and resumes when the camera returns', () => {
    const { stream, client } = setup([[0, 0]], {}, true);
    stream.update(topCamera(2 ** 38, 2 ** 38), 0);
    expect(client.requested()).toEqual([]);
    stream.update(topCamera(32, 32), 1000);
    expect(client.requested()).toEqual(['0:0:0']);
  });
  it('waits for an idle client to open, then installs the palette and fetches nearest first', () => {
    const { client, pool, stream } = setup(grid(3));
    stream.update(topCamera(32, 32), 0);
    expect(client.requested()).toEqual([]);
    expect(pool.palettes.size).toBe(0);
    client.publish('open');
    expect([...pool.palettes.keys()]).toEqual([expect.stringMatching(/palette:1$/)]);
    stream.update(topCamera(32, 32), 1); // a snapshot change plans immediately
    const req = client.requested();
    expect(req).toHaveLength(MAX_TASKS);
    expect(req).toEqual(expect.arrayContaining(['0:0:0', '0:1:0', '0:-1:0', '0:0:1', '0:0:-1']));
    expect(stream.inFlight).toBe(MAX_TASKS);
  });

  it('starts immediately when constructed over an already open client', () => {
    const { client, pool, stream } = setup([[0, 0]], {}, true);
    expect(pool.palettes.size).toBe(1);
    stream.update(topCamera(32, 32), 0);
    expect(client.requested()).toEqual(['0:0:0']);
  });

  it('does not upload results that arrive after dispose', async () => {
    const { client, pool, renderer, stream } = setup([[0, 0], [1, 0]], {}, true);
    stream.update(topCamera(32, 32), 0);
    client.resolve(0, 0, 0);
    await flush();
    expect(pool.jobs).toHaveLength(1);
    stream.dispose();
    expect(client.cancelled).toEqual(['0:1:0']);
    expect(client.listeners).toHaveLength(0);
    expect(client.invalidListeners).toHaveLength(0);
    expect(pool.palettes.size).toBe(0);
    pool.finish(0, 0);
    await flush();
    expect(renderer.puts()).toEqual([]);
    stream.update(topCamera(32, 32), 1000);
    expect(client.requested()).toEqual([]);
  });
});

describe('WorldStream scheduling', () => {
  it('leaves a stationary queue alone, but reprioritizes after a turn without duplicate requests', () => {
    const { client, stream } = setup(grid(2), {}, true);
    const priorities = vi.spyOn(client, 'setPriority'), request = vi.spyOn(client, 'request');
    const cam = topCamera(32, 32);
    for (let t = 0; t < 1000; t += 10) stream.update(cam, t);
    expect(priorities).not.toHaveBeenCalled();
    cam.yaw += 0.4;
    stream.update(cam, 1100);
    expect(priorities).toHaveBeenCalledTimes(MAX_TASKS);
    expect(request).toHaveBeenCalledTimes(MAX_TASKS);
  });

  it('also enforces the overview clarity cap on the no-macro route', () => {
    const { client, stream } = setup([[0, 0]], { maxMacroLod: 1 }, true);
    stream.update(topCamera(32, 32, 500), 0);
    expect(client.requested()).toEqual([]);
    stream.setOptions({ maxMacroLod: undefined });
    stream.update(topCamera(32, 32, 500), 1);
    expect(client.requested()).toEqual(['2:0:0']);
  });

  it('drains near results ahead of older distant completions even between plans', async () => {
    const { client, pool, renderer, stream } = setup([[0, 0], [1, 0], [2, 0]], { uploadsPerFrame: 1 }, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    for (const x of [1, 2, 0]) client.resolve(0, x, 0);
    await flush();
    for (const x of [1, 2, 0]) pool.finish(x, 0);
    await flush();
    stream.update(cam, 8);
    expect(renderer.puts()).toEqual(['1:0@0', '0:0@0']);
  });

  it('replans at most every PLAN_INTERVAL_MS and cancels tasks that leave the candidates', () => {
    const { client, stream } = setup(grid(3), {}, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    expect(PLAN_INTERVAL_MS).toBe(60);
    expect(client.requested()).toHaveLength(MAX_TASKS);
    cam.target = [-100_000, 64, 32];
    stream.update(cam, PLAN_INTERVAL_MS / 2);
    expect(client.cancelled).toEqual([]);
    stream.update(cam, PLAN_INTERVAL_MS - 1);
    expect(client.cancelled).toEqual([]);
    stream.update(cam, PLAN_INTERVAL_MS);
    expect(client.cancelled).toHaveLength(MAX_TASKS);
    expect(client.requested()).toEqual([]);
    expect(stream.inFlight).toBe(0);
    cam.target = [32, 64, 32];
    stream.update(cam, 2 * PLAN_INTERVAL_MS);
    expect(client.requested()).toHaveLength(MAX_TASKS); // cancelled fetches released their slots
  });

  it('prefers the superchunk ahead of the camera at equal distance', () => {
    for (const [yaw, ahead] of [[0, '0:0:-2'], [Math.PI, '0:0:2']] as const) {
      const { client, stream } = setup([[0, 2], [0, -2]], { maxTasks: 1 }, true);
      const cam = topCamera(32, 32, 0);
      cam.pitch = 0;
      cam.yaw = yaw; // 0 looks north (-Z), PI looks south (+Z)
      stream.update(cam, 0);
      expect(client.requested()).toEqual([ahead]);
    }
  });

  it('keeps the LOD across boundary jitter and switches only past the hysteresis margin', () => {
    const { client, stream } = setup([[0, 0]], {}, true);
    const cam = topCamera(32, 32, 150);
    stream.update(cam, 0);
    expect(client.requested()).toEqual(['0:0:0']);
    cam.distance = 205; // past 192, inside 192 * 1.12
    stream.update(cam, 100);
    expect(client.requested()).toEqual(['0:0:0']);
    expect(client.cancelled).toEqual([]);
    cam.distance = 230;
    stream.update(cam, 200);
    expect(client.cancelled).toEqual(['0:0:0']);
    expect(client.requested()).toEqual(['1:0:0']);
    cam.distance = 180; // inside 192 * 0.88 .. 192
    stream.update(cam, 300);
    expect(client.requested()).toEqual(['1:0:0']);
    cam.distance = 160;
    stream.update(cam, 400);
    expect(client.cancelled).toEqual(['0:0:0', '1:0:0']);
    expect(client.requested()).toEqual(['0:0:0']);
  });

  it('keeps a cancelled mesh job in its slot and discards its result', async () => {
    const { client, pool, renderer, stream } = setup([[0, 0]], { maxTasks: 1 }, true);
    const cam = topCamera(32, 32, 150);
    stream.update(cam, 0);
    client.resolve(0, 0, 0);
    await flush();
    expect(pool.jobs).toHaveLength(1);
    cam.distance = 230;
    stream.update(cam, 100);
    expect(client.requested()).toEqual([]); // the orphaned worker job still occupies the only slot
    expect(stream.inFlight).toBe(1);
    pool.finish(0, 0);
    await flush();
    expect(renderer.puts()).toEqual([]);
    expect(client.requested()).toEqual(['1:0:0']);
  });

  it('replaces a displayed LOD atomically when the new mesh is ready', async () => {
    const { client, pool, renderer, stream, visible } = setup([[0, 0]], {}, true);
    const cam = topCamera(32, 32, 150);
    stream.update(cam, 0);
    await load(client, pool, 0, 0, 0);
    expect(visible()).toEqual(['0:0']);
    cam.distance = 230;
    stream.update(cam, 100);
    expect(client.requested()).toEqual(['1:0:0']);
    expect(visible()).toEqual(['0:0']); // old LOD stays visible meanwhile
    await load(client, pool, 1, 0, 0);
    expect(renderer.puts()).toEqual(['0:0@0', '0:0@1']);
    expect(renderer.removes()).toEqual([]);
    expect(visible()).toEqual(['0:0']);
    expect(stream.loaded).toBe(1);
  });

  it('backs off a failed superchunk and reports the error once', async () => {
    const { client, pool, errors, stream } = setup([[0, 0]], {}, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    client.resolve(0, 0, 0);
    await flush();
    pool.fail(0, 0, new Error('bad frame'));
    await flush();
    expect(errors.map((e) => e.message)).toEqual(['bad frame']);
    stream.update(cam, 100);
    stream.update(cam, 1950); // retry is due at 2000
    expect(client.requested()).toEqual([]);
    stream.update(cam, 2050);
    expect(client.requested()).toEqual(['0:0:0']);
  });
});

describe('WorldStream invalidation', () => {
  async function meshing() {
    const s = setup([[0, 0], [1, 0]], {}, true);
    s.stream.update(topCamera(32, 32), 0);
    s.client.resolve(0, 0, 0);
    s.client.resolve(0, 1, 0);
    await flush();
    expect(s.pool.jobs).toHaveLength(2);
    return s;
  }

  it('partial updates drop only the listed coordinates and rotate the palette', async () => {
    const { client, pool, renderer } = await meshing();
    expect(pool.jobs.every((j) => j.job.paletteKey.endsWith('palette:1'))).toBe(true);
    client.publish('partial', [[0, 0]]);
    expect([...pool.palettes.keys()]).toEqual([expect.stringMatching(/palette:2$/)]);
    expect(pool.dropped).toEqual([expect.stringMatching(/palette:1$/)]);
    pool.finish(0, 0);
    pool.finish(1, 0);
    await flush();
    expect(renderer.puts()).toEqual(['1:0@0']);
  });

  it('partial updates keep the displayed mesh until its replacement is ready, then swap it atomically', async () => {
    const { client, pool, renderer, stream, visible, errors } = await meshing();
    pool.finish(0, 0);
    pool.finish(1, 0);
    await flush();
    expect(visible()).toEqual(['0:0', '1:0']);
    client.begin(); // partial refresh in flight: nothing may flicker meanwhile
    stream.update(topCamera(32, 32), 200);
    stream.update(topCamera(32, 32), 400);
    expect(visible()).toEqual(['0:0', '1:0']);
    expect(renderer.removes()).toEqual([]);
    expect(client.requested()).toEqual([]);
    client.publish('partial', [[1, 0]]);
    expect(renderer.removes()).toEqual([]);
    expect(visible()).toEqual(['0:0', '1:0']); // the stale mesh stays until the new one is ready
    stream.update(topCamera(32, 32), 410); // dirty: replans before the 100 ms tick
    expect(client.requested()).toEqual(['0:1:0']); // only the listed coordinate is refetched
    expect(visible()).toEqual(['0:0', '1:0']);
    await load(client, pool, 0, 1, 0);
    expect(renderer.puts()).toEqual(['0:0@0', '1:0@0', '1:0@0']); // same key: atomic replacement
    expect(renderer.removes()).toEqual([]);
    expect(visible()).toEqual(['0:0', '1:0']);
    expect(stream.loaded).toBe(2);
    stream.update(topCamera(32, 32), 600);
    expect(client.requested()).toEqual([]); // the replacement is fresh, nothing refetches
    expect(errors).toEqual([]);
  });

  it('partial updates drop a mesh whose superchunk left the directory', async () => {
    const { client, pool, renderer, visible } = await meshing();
    pool.finish(0, 0);
    pool.finish(1, 0);
    await flush();
    client.coords = [[0, 0]];
    client.publish('partial', [[1, 0]]);
    expect(renderer.removes()).toEqual(['1:0']);
    expect(visible()).toEqual(['0:0']);
  });

  it('a full invalidation keeps existing meshes displayed until replaced, cancels in-flight work, and clears on 404', async () => {
    const { client, pool, renderer, stream, visible, errors } = setup([[0, 0], [1, 0]], {}, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    await load(client, pool, 0, 0, 0);
    client.resolve(0, 1, 0);
    await flush();
    expect(visible()).toEqual(['0:0']);
    expect(pool.jobs).toHaveLength(1); // 1:0 is meshing
    client.invalidate(); // compact / 412 / reset: announced before the new header arrives
    expect(renderer.removes()).toEqual([]); // no blackout while rebuilding
    expect(visible()).toEqual(['0:0']);
    expect(stream.loaded).toBe(1);
    pool.finish(1, 0); // late result of the retired snapshot must be discarded
    await flush();
    expect(renderer.puts()).toEqual(['0:0@0']);
    client.failRefresh(new Error('rebuild failed'));
    stream.update(cam, 500);
    stream.update(cam, 1000);
    expect(errors.map((e) => e.message)).toEqual(['rebuild failed']); // reported once; the owner retries
    expect(visible()).toEqual(['0:0']); // keeps last good view on transient error
    expect(client.requested()).toEqual([]);
    expect(renderer.puts()).toEqual(['0:0@0']);
    client.publish('reset'); // the owner's retry succeeds
    stream.update(cam, 1010);
    expect(client.requested().sort()).toEqual(['0:0:0', '0:1:0']);
    expect(visible()).toEqual(['0:0']); // still visible until atomically replaced
    // A 404 (missing world) during rebuild MUST evict every resident mesh at once
    client.invalidate();
    client.state = 'missing';
    client.lastError = new Error('not found');
    stream.update(cam, 1200);
    expect(renderer.removes()).toEqual(['0:0']);
    expect(visible()).toEqual([]);
    expect(stream.loaded).toBe(0);
    expect(stream.gpuBytes).toBe(0);
  });

  it('a full invalidation cancels pending fetches', () => {
    const { client, stream } = setup([[0, 0], [1, 0]], {}, true);
    stream.update(topCamera(32, 32), 0);
    expect(client.requested()).toHaveLength(2);
    client.invalidate();
    expect(client.cancelled.sort()).toEqual(['0:0:0', '0:1:0']);
    expect(stream.inFlight).toBe(0);
    stream.update(topCamera(32, 32), 500);
    expect(client.requested()).toEqual([]);
  });

  it('same-dimension reset keeps surviving meshes displayed, drops removed ones, and discards late results', async () => {
    const { client, pool, renderer, stream, visible } = await meshing();
    pool.finish(1, 0);
    await flush();
    expect(visible()).toEqual(['1:0']);
    client.publish('reset');
    expect(renderer.removes()).toEqual([]);
    expect(visible()).toEqual(['1:0']);
    expect(stream.loaded).toBe(1);
    pool.finish(0, 0); // late result from old snapshot is discarded
    await flush();
    expect(renderer.puts()).toEqual(['1:0@0']);
    // Coordinates removed in the new snapshot are dropped immediately
    client.coords = [[0, 0]];
    client.publish('reset');
    expect(renderer.removes()).toEqual(['1:0']);
    expect(visible()).toEqual([]);
    expect(stream.loaded).toBe(0);
  });

  it('discards results that finish while the client reopens a newer snapshot', async () => {
    const { client, pool, renderer } = await meshing();
    client.begin();
    pool.finish(0, 0);
    await flush();
    expect(renderer.puts()).toEqual([]);
  });

  it('discards results meshed against replaced resources', async () => {
    const { pool, renderer, stream } = await meshing();
    stream.resourcesChanged();
    pool.finish(0, 0);
    pool.finish(1, 0);
    await flush();
    expect(renderer.puts()).toEqual([]);
  });
});

describe('WorldStream GPU budget', () => {
  it('evicts the least recently used meshes outside the view once over budget', async () => {
    const { client, pool, renderer, stream, visible } = setup([[0, 0], [10, 0], [20, 0]], { viewDistance: 10, budgetBytes: 250 }, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    await load(client, pool, 0, 0, 0, 100);
    cam.target = [10 * 64 + 32, 64, 32];
    stream.update(cam, 100);
    await load(client, pool, 0, 10, 0, 100);
    expect(stream.loaded).toBe(2); // out-of-view mesh is cached, not shown
    expect(visible()).toEqual(['10:0']);
    expect(renderer.removes()).toEqual([]);
    cam.target = [20 * 64 + 32, 64, 32];
    stream.update(cam, 200);
    await load(client, pool, 0, 20, 0, 100);
    expect(renderer.removes()).toEqual(['0:0']);
    expect(stream.loaded).toBe(2);
    expect(stream.gpuBytes).toBe(200);
    cam.target = [10 * 64 + 32, 64, 32];
    stream.update(cam, 300);
    expect(visible()).toEqual(['10:0']); // cached mesh shows again without refetching
    expect(client.requested()).toEqual([]);
  });
});

describe('WorldStream M3 defaults', () => {
  it('keeps a 256 MiB GPU budget and the BlueMap-like LOD bands', () => {
    expect(GPU_BUDGET_BYTES).toBe(256 * 1024 * 1024);
    // The 480-block opening view (~380 blocks above ground) only asks for LOD 2+ near the focus.
    expect(pickLod(superChunkDistance(32, 32, 380, 0, 0))).toBe(2);
    expect(pickLod(superChunkDistance(32, 32, 90, 0, 0))).toBe(0);
  });

  it('uploads at most uploadsPerFrame meshes between frames and queues the rest', async () => {
    const { client, pool, renderer, stream } = setup(grid(1), { uploadsPerFrame: 2, maxTasks: 6 }, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    const req = client.requested();
    expect(req).toHaveLength(6);
    for (const k of req) { const [, x, z] = k.split(':').map(Number); client.resolve(0, x!, z!); }
    await flush();
    for (const { job } of [...pool.jobs]) pool.finish(job.scX, job.scZ);
    await flush();
    expect(renderer.puts()).toHaveLength(2); // the burst waits instead of stalling one frame
    expect(client.requested().filter(k => req.includes(k))).toEqual([]); // queued results are not refetched
    stream.update(cam, 16);
    expect(renderer.puts()).toHaveLength(4);
    stream.update(cam, 32);
    stream.update(cam, 48);
    expect(renderer.puts()).toHaveLength(6);
    expect(stream.loaded).toBe(6);
  });

  it('a view change replans before uploading: queued meshes go nearest-first, unwanted ones are dropped', async () => {
    const { client, pool, renderer, stream } = setup([[-2, 0], [0, 0], [2, 0]], { uploadsPerFrame: 1 }, true);
    stream.update(topCamera(32, 32), 0);
    expect(client.requested().sort()).toEqual(['0:-2:0', '0:0:0', '0:2:0']);
    for (const x of [-2, 0, 2]) client.resolve(0, x, 0);
    await flush();
    for (const x of [0, 2, -2]) { pool.finish(x, 0); await flush(); }
    expect(renderer.puts()).toEqual(['0:0@0']); // 2:0, then -2:0 wait in completion order
    stream.update(topCamera(-40, 32), 100); // -2:0 is now the nearest
    expect(renderer.puts()).toEqual(['0:0@0', '-2:0@0']);
    stream.update(topCamera(2 ** 38, 2 ** 38), 200); // 2:0 left the view: dropped, never uploaded
    expect(renderer.puts()).toEqual(['0:0@0', '-2:0@0']);
    expect((stream as unknown as { finished: Map<string, unknown> }).finished.size).toBe(0);
  });

  it('a queued upload that throws backs off that superchunk without breaking later frames', async () => {
    const { client, pool, renderer, stream, errors } = setup(grid(1), { uploadsPerFrame: 1 }, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    for (const k of client.requested()) { const [, x, z] = k.split(':').map(Number); client.resolve(0, x!, z!); }
    await flush();
    for (const { job } of [...pool.jobs]) pool.finish(job.scX, job.scZ);
    await flush();
    expect(renderer.puts()).toHaveLength(1);
    const put = renderer.put.bind(renderer);
    let failOnce = true;
    renderer.put = (k, m) => { if (failOnce) { failOnce = false; throw new Error('GL_OUT_OF_MEMORY'); } put(k, m); };
    expect(() => stream.update(cam, 16)).not.toThrow();
    expect(errors.map(e => e.message)).toEqual(['GL_OUT_OF_MEMORY']);
    stream.update(cam, 32);
    stream.update(cam, 48);
    expect(renderer.puts()).toHaveLength(3);
  });

  it('stops starting fetches while the finished queue is full', async () => {
    const { client, pool, stream } = setup(grid(2), { uploadsPerFrame: 1, maxTasks: 2 }, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    for (let round = 0; round < 4; round++) {
      for (const k of client.requested()) { const [, x, z] = k.split(':').map(Number); client.resolve(0, x!, z!); }
      await flush();
      for (const { job } of [...pool.jobs]) pool.finish(job.scX, job.scZ);
      await flush();
    }
    // 1 uploaded at once, the queue holds at most 2 × maxTasks: nothing else was fetched
    expect(client.requested()).toEqual([]);
    expect(pool.jobs).toHaveLength(0);
    expect(stream.loaded).toBe(1);
    expect((stream as unknown as { finished: Map<string, unknown> }).finished.size).toBeLessThanOrEqual(4);
    stream.update(cam, 16); // an upload frees a slot: fetching resumes
    expect(stream.loaded).toBe(2);
    expect(client.requested().length).toBeGreaterThan(0);
  });

  it('drops queued meshes after a full invalidation', async () => {
    const { client, pool, renderer, stream } = setup(grid(1), { uploadsPerFrame: 1 }, true);
    const cam = topCamera(32, 32);
    stream.update(cam, 0);
    for (const k of client.requested()) { const [, x, z] = k.split(':').map(Number); client.resolve(0, x!, z!); }
    await flush();
    for (const { job } of [...pool.jobs]) pool.finish(job.scX, job.scZ);
    await flush();
    expect(renderer.puts()).toHaveLength(1);
    client.publish('reset');
    stream.update(cam, 16);
    expect(renderer.puts()).toHaveLength(1);
  });
});
