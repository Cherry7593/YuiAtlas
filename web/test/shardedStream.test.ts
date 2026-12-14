import { describe, expect, it } from 'vitest';
import { emptyMesh, type MeshResult } from '../src/mesh/vertex';
import type { ShardView } from '../src/net/shards';
import { CancelledError, StaleSnapshotError, type ClientState, type FrameData, type MacroData, type SnapshotChange, type VmapClient } from '../src/net/vmapClient';
import { Camera } from '../src/render/camera';
import type { Renderer } from '../src/render/renderer';
import {
  DETAIL_RANGES, LOD_HYSTERESIS, MACRO_MAX_RADIUS, MACRO_VIEW_DISTANCE, RADIUS_HYSTERESIS, WorldStream, type WorldStreamOptions,
} from '../src/stream/worldStream';
import type { MacroJob, MeshJob, MeshWorkerPool } from '../src/worker/pool';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const frameKey = (lod: number, x: number, z: number) => `${lod}:${x}:${z}`;
const tileKey = (span: number, mx: number, mz: number) => `${span}:${mx}:${mz}`;
type Coord = [number, number];

/** Lazy sharded client double emitting the real client's events: whole-shard changes and palette extensions. */
class ShardClient {
  readonly sharded = true;
  dimension = 0;
  state: ClientState = 'idle';
  snapshot = 0;
  header: null = null;
  palette: { blockStates: string[]; biomes: string[] } | null = null;
  paletteEtag: string | null = null;
  lastError: Error | null = null;
  macroSupported: boolean | null = null;
  shards = new Map<string, Coord[]>();
  listeners: ((c: SnapshotChange) => void)[] = [];
  invalidListeners: ((snapshot: number) => void)[] = [];
  views: { views: ShardView[]; now: number }[] = [];
  superChunksCalls = 0;
  shardCoordsCalls = 0;
  paletteRefreshes = 0;
  paletteGate = deferred<void>();
  /** Requests carry the snapshot current when they started (the stream must accept older ones of other shards). */
  requests = new Map<string, { snapshot: number; result: ReturnType<typeof deferred<FrameData | null>> }>();
  frameLog: string[] = [];
  cancelled: string[] = [];
  macros = new Map<string, { lod: number; snapshot: number; result: ReturnType<typeof deferred<MacroData | null>> }>();
  macroLog: string[] = [];

  onChange(cb: (c: SnapshotChange) => void) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter(l => l !== cb); }; }
  onInvalidate(cb: (s: number) => void) { this.invalidListeners.push(cb); return () => { this.invalidListeners = this.invalidListeners.filter(l => l !== cb); }; }

  superChunks(): Coord[] {
    this.superChunksCalls++;
    return [...this.shards.values()].flat().map(([x, z]) => [x, z] as Coord);
  }

  get superChunkCount(): number {
    let n = 0;
    for (const c of this.shards.values()) n += c.length;
    return n;
  }

  shardCoords(x: number, z: number): Int32Array | undefined {
    this.shardCoordsCalls++;
    const c = this.shards.get(`${x}:${z}`);
    return c ? Int32Array.from(c.flat()) : undefined;
  }

  planShards(views: readonly ShardView[], now: number): void {
    this.views.push({ views: views.map(v => ({ ...v })), now });
  }

  private emit(change: Pick<SnapshotChange, 'kind' | 'shard'>): void {
    const c: SnapshotChange = { superChunks: [], snapshot: this.snapshot, etag: `"w${this.snapshot}"`, ...change };
    for (const cb of [...this.listeners]) cb(c);
  }

  open(shards: Record<string, Coord[]> = {}): void {
    for (const [k, c] of Object.entries(shards)) this.shards.set(k, c);
    this.snapshot++;
    this.state = 'ready';
    this.palette = { blockStates: ['minecraft:air', 'minecraft:stone'], biomes: ['minecraft:plains'] };
    this.paletteEtag = '"p1"';
    this.emit({ kind: 'open' });
  }

  /** One shard loaded / changed (`coords`) or vanished / evicted (`null`): everything inside it is invalid. */
  setShard(sx: number, sz: number, coords: Coord[] | null): void {
    if (coords) this.shards.set(`${sx}:${sz}`, coords);
    else this.shards.delete(`${sx}:${sz}`);
    this.snapshot++;
    this.emit({ kind: 'partial', shard: { x: sx, z: sz } });
  }

  /** The append-only palette grew: a partial without shard and without coordinates. */
  growPalette(): void {
    const n = this.palette!.blockStates.length;
    this.palette = { blockStates: [...this.palette!.blockStates, `minecraft:new${n}`], biomes: this.palette!.biomes };
    this.paletteEtag = `"p${n}"`;
    this.snapshot++;
    this.emit({ kind: 'partial' });
  }

  refreshPalette(): Promise<void> {
    this.paletteRefreshes++;
    return this.paletteGate.promise.then(() => this.growPalette());
  }

  request(lod: number, scX: number, scZ: number): Promise<FrameData | null> {
    const k = frameKey(lod, scX, scZ);
    let r = this.requests.get(k);
    if (!r) {
      this.requests.set(k, r = { snapshot: this.snapshot, result: deferred() });
      this.frameLog.push(k);
    }
    return r.result.promise;
  }

  setPriority(): void {}

  requested(): string[] {
    return [...this.requests.keys()];
  }

  cancel(lod: number, scX: number, scZ: number): void {
    const k = frameKey(lod, scX, scZ);
    const r = this.requests.get(k);
    if (!r) return;
    this.requests.delete(k);
    this.cancelled.push(k);
    r.result.reject(new CancelledError());
  }

  resolveFrame(k: string, present = true): void {
    const r = this.requests.get(k);
    if (!r) throw new Error(`no request ${k}`);
    this.requests.delete(k);
    if (!present) { r.result.resolve(null); return; }
    const [lod, scX, scZ] = k.split(':').map(Number) as [number, number, number];
    r.result.resolve({
      entry: { scX, scZ, lod, dataOffset: 128n, compressedSize: 8, uncompressedSize: 8, crc32: 0, updatedAtSec: 0n },
      bytes: new ArrayBuffer(8), etag: `"s${r.snapshot}"`, snapshot: r.snapshot,
    });
  }

  fetchMacro(lod: number, mx: number, mz: number, span: number, signal?: AbortSignal): Promise<MacroData | null> {
    const k = tileKey(span, mx, mz);
    const result = deferred<MacroData | null>();
    this.macros.set(k, { lod, snapshot: this.snapshot, result });
    this.macroLog.push(k);
    signal?.addEventListener('abort', () => {
      if (this.macros.get(k)?.result === result) this.macros.delete(k);
      result.reject(new CancelledError());
    }, { once: true });
    return result.promise;
  }

  resolveMacro(k: string): void {
    const m = this.macros.get(k);
    if (!m) throw new Error(`no macro ${k}`);
    this.macros.delete(k);
    const [span, mx, mz] = k.split(':').map(Number) as [number, number, number];
    this.macroSupported = true;
    m.result.resolve({ lod: m.lod, span, mx, mz, bytes: new ArrayBuffer(18), etag: `"s${m.snapshot}"`, snapshot: m.snapshot });
  }

  rejectMacro(k: string, err: Error): void {
    const m = this.macros.get(k)!;
    this.macros.delete(k);
    m.result.reject(err);
  }
}

class FakePool {
  palettes = new Map<string, string[]>();
  setCalls = 0;
  dropped: string[] = [];
  jobs: { job: MeshJob; result: ReturnType<typeof deferred<MeshResult>> }[] = [];
  macroJobs: { job: MacroJob; result: ReturnType<typeof deferred<MeshResult>> }[] = [];

  hasPalette(k: string): boolean { return this.palettes.has(k); }
  setPalette(k: string, blockStates: string[]): void { this.setCalls++; this.palettes.set(k, blockStates); }
  dropPalette(k: string): void { this.palettes.delete(k); this.dropped.push(k); }
  mesh(job: MeshJob): Promise<MeshResult> { const result = deferred<MeshResult>(); this.jobs.push({ job, result }); return result.promise; }
  macro(job: MacroJob): Promise<MeshResult> { const result = deferred<MeshResult>(); this.macroJobs.push({ job, result }); return result.promise; }

  private take(scX: number, scZ: number) {
    const i = this.jobs.findIndex(j => j.job.scX === scX && j.job.scZ === scZ);
    if (i < 0) throw new Error(`no mesh job ${scX}:${scZ}`);
    return this.jobs.splice(i, 1)[0]!;
  }

  finish(scX: number, scZ: number): void {
    const { job, result } = this.take(scX, scZ);
    const m = emptyMesh(scX, scZ, job.lod);
    m.solid = { vertices: new ArrayBuffer(144), quads: 1 };
    result.resolve(m);
  }

  fail(scX: number, scZ: number, err: Error): MeshJob {
    const { job, result } = this.take(scX, scZ);
    result.reject(err);
    return job;
  }

  finishMacros(): void {
    for (const { job, result } of this.macroJobs.splice(0)) {
      const m = emptyMesh(job.mx * job.span, job.mz * job.span, job.lod);
      m.unitScale = job.span;
      m.solid = { vertices: new ArrayBuffer(800), quads: 10 };
      result.resolve(m);
    }
  }
}

class FakeRenderer {
  log: { op: 'put' | 'remove'; key: string; lod?: number }[] = [];
  put(k: string, mesh: MeshResult): void { this.log.push({ op: 'put', key: k, lod: mesh.lod }); }
  remove(k: string): void { this.log.push({ op: 'remove', key: k }); }
  puts(): string[] { return this.log.filter(l => l.op === 'put').map(l => `${l.key.replace(/^w\d+:/, '')}@${l.lod}`); }
  removes(): string[] { return this.log.filter(l => l.op === 'remove').map(l => l.key.replace(/^w\d+:/, '')); }
}

/** `macro: false` = the detail layer alone (fallback bands of the scheduling tests). */
function setup(shards: Record<string, Coord[]>, { macro = false, ...options }: WorldStreamOptions & { macro?: boolean } = {}) {
  const client = new ShardClient();
  if (!macro) client.macroSupported = false;
  client.open(shards);
  const pool = new FakePool();
  const renderer = new FakeRenderer();
  const errors: Error[] = [];
  const stream = new WorldStream(client as unknown as VmapClient, pool as unknown as MeshWorkerPool, renderer as unknown as Renderer,
    e => errors.push(e), macro ? options : { viewDistance: 200, lodRanges: [192, 384, 768, 1536], ...options });
  const visible = () => [...stream.visible].map(k => k.replace(/^w\d+:/, '')).sort();
  return { client, pool, renderer, errors, stream, visible };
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

function block(x0: number, x1: number, z0: number, z1: number): Coord[] {
  const out: Coord[] = [];
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) out.push([x, z]);
  return out;
}

async function load(s: ReturnType<typeof setup>, lod: number, x: number, z: number) {
  s.client.resolveFrame(frameKey(lod, x, z));
  await flush();
  s.pool.finish(x, z);
  await flush();
}

/** Shard 0:0 holds 63:0, shard 1:0 holds 64:0; a top camera on their border wants both at LOD0. */
const BORDER = { '0:0': [[63, 0]] as Coord[], '1:0': [[64, 0]] as Coord[] };
const borderCamera = () => topCamera(64 * 64, 32);

describe('sharded WorldStream: lazy shard planning', () => {
  it('asks for the focus-centred detail circle first and the macro circle around the focus, macro only from high above', () => {
    const s = setup({}, { macro: true });
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 120);
    s.stream.update(camera, 5);
    const eye = camera.eye(), h = eye[1] - 64;
    const reach = DETAIL_RANGES[DETAIL_RANGES.length - 1]! * (1 + LOD_HYSTERESIS);
    const near = s.client.views.at(-1)!;
    expect(near.now).toBe(5);
    expect(near.views).toHaveLength(2);
    expect(near.views[0]!.x).toBeCloseTo(512);
    expect(near.views[0]!.z).toBeCloseTo(512);
    expect(near.views[0]!.radius).toBeCloseTo(Math.sqrt(reach * reach - h * h));
    expect(near.views[1]).toEqual({ x: 512, z: 512, radius: Math.min(MACRO_MAX_RADIUS, MACRO_VIEW_DISTANCE + 2 * h) * (1 + RADIUS_HYSTERESIS) });
    camera.jumpTo([512, 64, 512], 6000);
    s.stream.update(camera, 200);
    const high = s.client.views.at(-1)!;
    expect(high.views).toEqual([{ x: 512, z: 512, radius: MACRO_MAX_RADIUS * (1 + RADIUS_HYSTERESIS) }]);
  });

  it('without /macro asks for the candidate circle around the focus', () => {
    const s = setup({});
    s.stream.update(topCamera(100, -50, 10), 0);
    expect(s.client.views.at(-1)!.views).toEqual([{ x: 100, z: -50, radius: (200 + 10) * (1 + RADIUS_HYSTERESIS) }]);
  });

  it('patches a lazily loaded shard into the indexes in place: no global rebuild, no palette resend, its tiles load', async () => {
    const s = setup({}, { macro: true });
    const camera = new Camera();
    camera.jumpTo([512, 64, 512], 6000);
    s.stream.update(camera, 0);
    expect(s.client.macros.size).toBe(0); // nothing loaded yet
    expect(s.client.superChunksCalls).toBe(1);
    expect(s.pool.setCalls).toBe(1);
    s.client.setShard(0, 0, block(0, 15, 0, 15));
    expect(s.client.superChunksCalls).toBe(1); // only the changed shard was read
    expect(s.client.shardCoordsCalls).toBe(1);
    s.stream.update(camera, 10);
    expect([...s.client.macros.keys()]).toEqual(['16:0:0']);
    s.client.resolveMacro('16:0:0');
    await flush();
    s.pool.finishMacros();
    await flush();
    s.stream.update(camera, 20);
    expect(s.stream.macroCount).toBe(1);
    s.client.setShard(1, 0, block(64, 79, 0, 15));
    s.stream.update(camera, 30);
    expect(s.client.superChunksCalls).toBe(1);
    expect(s.pool.setCalls).toBe(1); // the shared palette is keyed by its ETag, never resent per shard
    expect(s.stream.macroCount).toBe(1); // the first shard's tile is untouched (no refetch)
    expect(s.client.macroLog.filter(k => k === '16:0:0')).toHaveLength(1);
    expect(s.errors).toEqual([]);
  });
});

describe('sharded WorldStream: shard-scoped invalidation', () => {
  it('a shard change keeps its displayed meshes until replaced and never drops another shard\'s in-flight work', async () => {
    const s = setup(BORDER);
    const camera = borderCamera();
    s.stream.update(camera, 0);
    expect(s.client.requested().sort()).toEqual(['0:63:0', '0:64:0']);
    await load(s, 0, 63, 0);
    expect(s.visible()).toEqual(['63:0']);
    s.client.setShard(0, 0, [[63, 0]]); // shard 0 re-pinned (new ETag): bumps the snapshot
    expect(s.renderer.removes()).toEqual([]);
    expect(s.visible()).toEqual(['63:0']); // the old mesh stays on screen
    expect(s.client.cancelled).toEqual([]); // shard 1's fetch survives the snapshot change
    s.stream.update(camera, 10);
    expect(s.client.requested().sort()).toEqual(['0:63:0', '0:64:0']); // only shard 0 refetches
    expect(s.client.frameLog.filter(k => k === '0:64:0')).toHaveLength(1);
    await load(s, 0, 64, 0); // started under the older snapshot: still valid for its own shard
    await load(s, 0, 63, 0);
    expect(s.renderer.puts()).toEqual(['63:0@0', '64:0@0', '63:0@0']); // same key: atomic swap
    expect(s.renderer.removes()).toEqual([]);
    expect(s.visible()).toEqual(['63:0', '64:0']);
    s.stream.update(camera, 200);
    expect(s.client.requested()).toEqual([]); // the replacements are fresh
    expect(s.errors).toEqual([]);
  });

  it('a result fetched before its own shard changed is discarded', async () => {
    const s = setup(BORDER);
    const camera = borderCamera();
    s.stream.update(camera, 0);
    s.client.resolveFrame('0:63:0'); // fetched, now meshing under the old shard ETag
    await flush();
    s.client.setShard(0, 0, [[63, 0]]);
    s.pool.finish(63, 0);
    await flush();
    expect(s.renderer.puts()).toEqual([]);
    s.stream.update(camera, 10);
    expect(s.client.requested()).toContain('0:63:0');
  });

  it('a shard change refetches every superchunk of that shard, keeping all of them on screen meanwhile', async () => {
    const s = setup({ '0:0': [[0, 0], [1, 0]] });
    const camera = topCamera(64, 32);
    s.stream.update(camera, 0);
    await load(s, 0, 0, 0);
    await load(s, 0, 1, 0);
    s.client.setShard(0, 0, [[0, 0], [1, 0]]);
    s.stream.update(camera, 10);
    expect(s.client.requested().sort()).toEqual(['0:0:0', '0:1:0']);
    expect(s.visible()).toEqual(['0:0', '1:0']);
    s.client.resolveFrame('0:1:0', false); // its frame is gone now: the stale mesh must not linger
    await flush();
    expect(s.renderer.removes()).toEqual(['1:0']);
    expect(s.visible()).toEqual(['0:0']);
  });

  it('a superchunk that left its shard drops at once, the rest of the shard stays', async () => {
    const s = setup({ '0:0': [[0, 0], [1, 0]] });
    const camera = topCamera(64, 32);
    s.stream.update(camera, 0);
    await load(s, 0, 0, 0);
    await load(s, 0, 1, 0);
    s.client.setShard(0, 0, [[0, 0]]);
    expect(s.renderer.removes()).toEqual(['1:0']);
    expect(s.visible()).toEqual(['0:0']);
  });

  it('a 412 on one shard retries only that tile, without backoff, error, or touching other shards', async () => {
    const s = setup({ '0:0': block(0, 15, 0, 15), '1:0': block(64, 79, 0, 15) }, { macro: true });
    const camera = new Camera();
    camera.jumpTo([2560, 64, 512], 6000);
    s.stream.update(camera, 0);
    expect([...s.client.macros.keys()].sort()).toEqual(['16:0:0', '16:4:0']);
    s.client.rejectMacro('16:4:0', new StaleSnapshotError());
    await flush();
    expect([...s.client.macros.keys()]).toEqual(['16:0:0']); // the other shard's fetch is untouched
    s.stream.update(camera, 10); // retried at once, no 2 s backoff
    expect([...s.client.macros.keys()].sort()).toEqual(['16:0:0', '16:4:0']);
    s.client.setShard(1, 0, block(64, 79, 0, 15)); // the client re-pinned shard 1
    expect([...s.client.macros.keys()]).toEqual(['16:0:0']); // only shard 1's tile restarts
    s.client.resolveMacro('16:0:0'); // started two snapshots ago: still valid for shard 0
    await flush();
    s.pool.finishMacros();
    await flush();
    s.stream.update(camera, 20);
    expect(s.stream.macroCount).toBe(1);
    expect(s.client.macroLog.filter(k => k === '16:0:0')).toHaveLength(1);
    expect(s.client.macros.has('16:4:0')).toBe(true);
    expect(s.errors).toEqual([]);
  });

  it('an evicted or vanished (204) shard drops its meshes and in-flight work', async () => {
    const s = setup(BORDER);
    const camera = borderCamera();
    s.stream.update(camera, 0);
    await load(s, 0, 63, 0);
    await load(s, 0, 64, 0);
    s.client.setShard(1, 0, [[64, 0]]);
    s.stream.update(camera, 10);
    expect(s.client.requested()).toEqual(['0:64:0']);
    s.client.setShard(1, 0, null);
    expect(s.client.cancelled).toEqual(['0:64:0']);
    expect(s.renderer.removes()).toEqual(['64:0']);
    expect(s.visible()).toEqual(['63:0']);
    expect(s.stream.loaded).toBe(1);
    s.stream.update(camera, 20);
    expect(s.client.requested()).toEqual([]);
    expect(s.visible()).toEqual(['63:0']);
  });
});

describe('sharded WorldStream: palette', () => {
  it('a palette-only partial swaps the worker palette without refetching or hiding anything', async () => {
    const s = setup({ '0:0': [[0, 0]] });
    const camera = topCamera(32, 32);
    s.stream.update(camera, 0);
    await load(s, 0, 0, 0);
    s.client.growPalette();
    expect([...s.pool.palettes.keys()]).toEqual([expect.stringMatching(/palette:"p2"$/)]);
    expect(s.pool.dropped).toEqual([expect.stringMatching(/palette:"p1"$/)]);
    s.stream.update(camera, 10);
    expect(s.client.requested()).toEqual([]);
    expect(s.renderer.removes()).toEqual([]);
    expect(s.visible()).toEqual(['0:0']);
  });

  it('cancels one palette waiter without cancelling the shared refresh for a visible tile', async () => {
    const s = setup({ '0:0': [[0, 0], [1, 0]] });
    s.stream.update(topCamera(64, 32), 0);
    for (const x of [0, 1]) s.client.resolveFrame(`0:${x}:0`);
    await flush();
    for (const x of [0, 1]) s.pool.fail(x, 0, new Error('block state id out of range'));
    await flush();
    expect(s.client.paletteRefreshes).toBe(1);
    s.stream.update(topCamera(-190, 32), 100);
    expect(s.stream.inFlight).toBe(1);
    s.client.paletteGate.resolve();
    await flush();
    expect(s.client.requested()).toEqual(['0:0:0']);
    expect(s.errors).toEqual([]);
    s.stream.dispose();
  });

  it('an id out of range refreshes the palette once for all failing jobs and refetches (the buffer is detached)', async () => {
    const s = setup({ '0:0': [[0, 0], [1, 0]] });
    const camera = topCamera(64, 32);
    s.stream.update(camera, 0);
    s.client.resolveFrame('0:0:0');
    s.client.resolveFrame('0:1:0');
    await flush();
    const first = s.pool.fail(0, 0, new Error('block state id out of range'));
    s.pool.fail(1, 0, new Error('biome id out of range'));
    await flush();
    expect(first.paletteKey).toMatch(/palette:"p1"$/);
    expect(s.client.paletteRefreshes).toBe(1); // shared by both jobs
    expect(s.client.requested()).toEqual([]);
    s.client.paletteGate.resolve();
    await flush();
    expect(s.client.requested().sort()).toEqual(['0:0:0', '0:1:0']); // refetched, not reposted
    s.client.resolveFrame('0:0:0');
    s.client.resolveFrame('0:1:0');
    await flush();
    const retry = s.pool.jobs.find(j => j.job.scX === 0)!.job;
    expect(retry.paletteKey).toMatch(/palette:"p2"$/);
    expect(retry.compressed).not.toBe(first.compressed);
    s.pool.finish(0, 0);
    s.pool.finish(1, 0);
    await flush();
    expect(s.renderer.puts()).toEqual(['0:0@0', '1:0@0']);
    expect(s.errors).toEqual([]);
  });

  it('retries only once: a second id failure backs off and reports', async () => {
    const s = setup({ '0:0': [[0, 0]] });
    s.client.paletteGate.resolve();
    const camera = topCamera(32, 32);
    s.stream.update(camera, 0);
    s.client.resolveFrame('0:0:0');
    await flush();
    s.pool.fail(0, 0, new Error('block state id out of range'));
    await flush();
    await flush();
    s.client.resolveFrame('0:0:0');
    await flush();
    s.pool.fail(0, 0, new Error('block state id out of range'));
    await flush();
    expect(s.client.paletteRefreshes).toBe(1);
    expect(s.errors.map(e => e.message)).toEqual(['block state id out of range']);
    s.stream.update(camera, 100);
    expect(s.client.requested()).toEqual([]); // backing off
  });

  it('other worker errors never refresh the palette', async () => {
    const s = setup({ '0:0': [[0, 0]] });
    s.stream.update(topCamera(32, 32), 0);
    s.client.resolveFrame('0:0:0');
    await flush();
    s.pool.fail(0, 0, new Error('crc mismatch'));
    await flush();
    expect(s.client.paletteRefreshes).toBe(0);
    expect(s.errors.map(e => e.message)).toEqual(['crc mismatch']);
  });
});
