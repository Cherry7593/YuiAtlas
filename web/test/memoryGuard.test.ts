/**
 * B1: browser memory guard rails of the stream — roof heights that are freed per shard, upload queues bounded in
 * bytes, and a governor that defers far refinement (never coverage) when the pinned meshes approach a budget.
 */
import { describe, expect, it } from 'vitest';
import { emptyMesh, type MeshResult } from '../src/mesh/vertex';
import { CancelledError, type ClientState, type FrameData, type MacroData, type SnapshotChange, type VmapClient } from '../src/net/vmapClient';
import { Camera } from '../src/render/camera';
import { MACRO_CROSSFADE_MS, type Renderer } from '../src/render/renderer';
import {
  DETAIL_PRESSURE_SCALES, LOW_MEMORY_BUDGET_SCALE, MAX_DETAIL, MAX_MACRO_TASKS, MIN_PRESSURE_DETAIL, MemoryGovernor, PRESSURE_HIGH,
  PRESSURE_LOW, PRESSURE_RAISE_MS, PRESSURE_RECOVER_MAX_MS, PRESSURE_RECOVER_MS, RANGE_PRESSURE_SCALES, READY_BUDGET_BYTES,
  RETIRE_ESTIMATE_MS, TopHeights, WorldStream, streamPresetFor, type WorldStreamOptions,
} from '../src/stream/worldStream';
import type { MacroJob, MeshJob, MeshWorkerPool } from '../src/worker/pool';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = () => new Promise<void>(r => setTimeout(r, 0));
const MiB = 1024 * 1024;

class FakeClient {
  state: ClientState = 'idle';
  snapshot = 0;
  header: { dimension: number } | null = null;
  palette: { blockStates: string[]; biomes: string[] } | null = null;
  coords: [number, number][] = [];
  lastError: Error | null = null;
  macroSupported: boolean | null = null;
  /** false: this client has no `/macro` (the stream streams every LOD superchunk by superchunk). */
  listeners: ((c: SnapshotChange) => void)[] = [];
  requests = new Map<string, ReturnType<typeof deferred<FrameData | null>>>();
  macros = new Map<string, { lod: number; result: ReturnType<typeof deferred<MacroData | null>> }>();
  macroLog: string[] = [];
  frameLog: string[] = [];

  onChange(cb: (c: SnapshotChange) => void) { this.listeners.push(cb); return () => {}; }
  onInvalidate() { return () => {}; }
  superChunks(): [number, number][] { return this.coords; }
  open(): void {
    this.snapshot++; this.state = 'ready'; this.header = { dimension: 0 };
    this.palette = { blockStates: ['minecraft:air'], biomes: ['minecraft:plains'] };
    for (const cb of [...this.listeners]) cb({ kind: 'open', superChunks: [], snapshot: this.snapshot, etag: '"g"' });
  }
  request(lod: number, scX: number, scZ: number): Promise<FrameData | null> {
    const k = `${lod}:${scX}:${scZ}`;
    let r = this.requests.get(k);
    if (!r) { this.requests.set(k, r = deferred()); this.frameLog.push(k); }
    return r.promise;
  }
  setPriority(): void {}
  cancel(lod: number, scX: number, scZ: number): void {
    const k = `${lod}:${scX}:${scZ}`, r = this.requests.get(k);
    if (r) { this.requests.delete(k); r.reject(new CancelledError()); }
  }
  fetchMacro(lod: number, mx: number, mz: number, span: number, signal?: AbortSignal): Promise<MacroData | null> {
    const k = `${span}:${mx}:${mz}`, result = deferred<MacroData | null>();
    this.macros.set(k, { lod, result });
    this.macroLog.push(`${k}@${lod}`);
    signal?.addEventListener('abort', () => { if (this.macros.get(k)?.result === result) this.macros.delete(k); result.reject(new CancelledError()); }, { once: true });
    return result.promise;
  }
  answer(): void {
    for (const [k, m] of [...this.macros]) {
      this.macros.delete(k);
      const [span, mx, mz] = k.split(':').map(Number) as [number, number, number];
      this.macroSupported = true;
      m.result.resolve({ lod: m.lod, span, mx, mz, bytes: new ArrayBuffer(18), etag: '"g"', snapshot: this.snapshot });
    }
    for (const [k, r] of [...this.requests]) {
      this.requests.delete(k);
      const [lod, scX, scZ] = k.split(':').map(Number) as [number, number, number];
      r.resolve({ entry: { scX, scZ, lod, dataOffset: 128n, compressedSize: 8, uncompressedSize: 8, crc32: 0, updatedAtSec: 0n }, bytes: new ArrayBuffer(8), etag: '"g"', snapshot: this.snapshot });
    }
  }
}

class FakePool {
  jobs: { job: MeshJob; result: ReturnType<typeof deferred<MeshResult>> }[] = [];
  macroJobs: { job: MacroJob; result: ReturnType<typeof deferred<MeshResult>> }[] = [];
  /** GPU bytes of a detail / macro mesh, and the roof height of a superchunk. */
  detailBytes: (job: MeshJob) => number = () => 80;
  macroBytes: (job: MacroJob) => number = () => 800;
  roof: (scX: number, scZ: number) => number = () => 70;
  setPalette(): void {}
  dropPalette(): void {}
  hasPalette(): boolean { return true; }
  mesh(job: MeshJob): Promise<MeshResult> { const result = deferred<MeshResult>(); this.jobs.push({ job, result }); return result.promise; }
  macro(job: MacroJob): Promise<MeshResult> { const result = deferred<MeshResult>(); this.macroJobs.push({ job, result }); return result.promise; }
  finishAll(): void {
    for (const { job, result } of this.jobs.splice(0)) {
      const m = emptyMesh(job.scX, job.scZ, job.lod);
      m.solid = { vertices: new ArrayBuffer(this.detailBytes(job)), quads: 1 };
      m.maxY = this.roof(job.scX, job.scZ);
      result.resolve(m);
    }
    for (const { job, result } of this.macroJobs.splice(0)) {
      const m = emptyMesh(job.mx * job.span, job.mz * job.span, job.lod);
      m.unitScale = job.span;
      m.solid = { vertices: new ArrayBuffer(this.macroBytes(job)), quads: 10 };
      m.scMaxY = new Int16Array(job.span * job.span);
      for (let lz = 0; lz < job.span; lz++) for (let lx = 0; lx < job.span; lx++) m.scMaxY[lz * job.span + lx] = this.roof(job.mx * job.span + lx, job.mz * job.span + lz);
      result.resolve(m);
    }
  }
}

class FakeRenderer {
  meshes = new Map<string, MeshResult>();
  put(k: string, m: MeshResult): void { this.meshes.set(k, m); }
  remove(k: string): void { this.meshes.delete(k); }
}

function setup(coords: [number, number][], options: WorldStreamOptions = {}, macro = true) {
  const client = new FakeClient();
  client.coords = coords;
  if (!macro) (client as { fetchMacro?: unknown }).fetchMacro = undefined;
  client.open();
  const pool = new FakePool(), renderer = new FakeRenderer();
  const stream = new WorldStream(client as unknown as VmapClient, pool as unknown as MeshWorkerPool, renderer as unknown as Renderer, () => {}, options);
  const shown = () => [...stream.visible].map(k => k.replace(/^w\d+:/, ''));
  const tiles = () => shown().filter(k => k.startsWith('m')).map(k => k.slice(1));
  const queued = () => (stream as unknown as { finished: { size: number }; macroFinished: { size: number } });
  return { client, pool, renderer, stream, shown, tiles, queued };
}
type Rig = ReturnType<typeof setup>;

/** Runs frames, answering every request and mesh job, until nothing is pending (at least `minMs`). */
async function settle(s: Rig, camera: Camera, t: number, minMs = 0): Promise<number> {
  const end = t + minMs;
  for (let i = 0; i < 400; i++) {
    s.stream.update(camera, t);
    t += 110;
    const busy = s.client.macros.size + s.client.requests.size + s.pool.jobs.length + s.pool.macroJobs.length +
      s.queued().finished.size + s.queued().macroFinished.size;
    s.client.answer();
    await flush();
    s.pool.finishAll();
    await flush();
    if (!busy && i > 2 && t >= end) break;
  }
  return t;
}
function grid(x0: number, x1: number, z0: number, z1: number): [number, number][] {
  const out: [number, number][] = [];
  for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) out.push([x, z]);
  return out;
}
/** Every superchunk within `radius` blocks of (x, z) lies under exactly one displayed macro tile. */
function covered(tiles: string[], coords: [number, number][], x: number, z: number, radius: number): boolean {
  return coords.filter(([cx, cz]) => Math.hypot(cx * 64 + 32 - x, cz * 64 + 32 - z) <= radius).every(([cx, cz]) => tiles.filter(t => {
    const [span, mx, mz] = t.split(':').map(Number) as [number, number, number];
    return Math.floor(cx / span) === mx && Math.floor(cz / span) === mz;
  }).length === 1);
}
function orbit(x: number, z: number, distance: number): Camera {
  const c = new Camera();
  c.jumpTo([x, 64, z], distance);
  return c;
}

describe('TopHeights', () => {
  it('stores heights per shard and frees a shard with its last resident mesh', () => {
    const h = new TopHeights();
    expect([h.size, h.max]).toEqual([0, -Infinity]);
    h.set(3, 4, 99); // nothing resident in that shard: not kept
    expect(h.get(3, 4)).toBeUndefined();
    h.retain(0, 0);
    h.retain(0, 0);
    h.retain(-1, 2);
    expect(h.set(3, 4, 99)).toBeUndefined();
    expect(h.set(63, 63, 120)).toBeUndefined();
    expect(h.set(-1, 128, 310)).toBeUndefined(); // shard (-1, 2), cell (63, 0)
    expect(h.set(-64, 191, 12)).toBeUndefined(); // shard (-1, 2), cell (0, 63)
    expect([h.get(3, 4), h.get(63, 63), h.get(-1, 128), h.get(-64, 191), h.get(0, 0), h.get(64, 0)]).toEqual([99, 120, 310, 12, undefined, undefined]);
    expect([h.size, h.max]).toEqual([2, 310]);
    h.release(0, 0);
    expect([h.size, h.get(3, 4)]).toEqual([2, 99]); // one resident left
    h.release(-1, 2);
    expect([h.size, h.max, h.get(-1, 128)]).toEqual([1, 120, undefined]); // the peak comes down with its shard
    h.release(0, 0);
    h.release(0, 0); // extra release: harmless
    expect([h.size, h.max]).toEqual([0, -Infinity]);
  });

  it('lowers the peak when the highest roof is rebuilt lower', () => {
    const h = new TopHeights();
    h.retain(0, 0);
    h.retain(1, 0);
    h.set(1, 1, 200.5); h.set(2, 2, 90); h.set(70, 0, 150);
    expect(h.max).toBe(200.5);
    expect(h.set(1, 1, 80)).toBe(200.5); // the tower was torn down
    expect(h.max).toBe(150);
    h.set(70, 0, 60.3);
    expect(h.max).toBe(90);
    h.set(5, 5, 400);
    expect(h.max).toBe(400);
    h.clear();
    expect([h.size, h.max]).toEqual([0, -Infinity]);
  });
});

describe('MemoryGovernor', () => {
  it('steps up near the budget, holds in between, and steps back only when there is room for what returns', () => {
    const g = new MemoryGovernor([1, 0.7, 0.5, 0.35, 0.25]);
    expect([PRESSURE_HIGH, PRESSURE_LOW]).toEqual([0.9, 0.72]);
    expect(g.update(0.89, 0)).toBe(false);
    expect(g.update(0.9, 0)).toBe(true);
    expect([g.level, g.scale]).toEqual([1, 0.7]);
    expect(g.update(1.5, PRESSURE_RAISE_MS - 1)).toBe(false); // one step at a time
    expect(g.update(1.5, PRESSURE_RAISE_MS)).toBe(true);
    expect(g.level).toBe(2);
    // 0.6 of the budget at half the detail would be 0.84 at the previous step: not enough room, hold.
    for (let t = 1000; t < 60_000; t += 100) expect(g.update(0.6, t)).toBe(false);
    expect(g.level).toBe(2);
    // 0.5 projects to 0.7: after the calm time one step returns.
    expect(g.update(0.5, 60_000)).toBe(false);
    expect(g.update(0.5, 60_000 + PRESSURE_RECOVER_MS - 1)).toBe(false);
    expect(g.update(0.5, 60_000 + PRESSURE_RECOVER_MS)).toBe(true);
    expect(g.level).toBe(1);
    // A spike in between restarts the calm time.
    expect(g.update(0.4, 70_000)).toBe(false);
    expect(g.update(0.8, 71_000)).toBe(false);
    expect(g.update(0.4, 72_000)).toBe(false);
    expect(g.update(0.4, 72_000 + PRESSURE_RECOVER_MS - 1)).toBe(false);
    expect(g.update(0.4, 72_000 + PRESSURE_RECOVER_MS)).toBe(true);
    expect(g.level).toBe(0);
    expect(g.update(NaN, 80_000)).toBe(false);
  });

  it('never goes past the last step and resets', () => {
    const g = new MemoryGovernor([1, 0.5]);
    expect(g.update(2, 0)).toBe(true);
    for (let t = 1000; t < 20_000; t += 500) expect(g.update(2, t)).toBe(false);
    expect([g.level, g.scale]).toEqual([1, 0.5]);
    g.reset();
    expect(g.level).toBe(0);
  });

  it('does not flap: a view sitting right at the limit settles', () => {
    for (const [base, growth, scales] of [[1.0, 1, DETAIL_PRESSURE_SCALES], [0.95, 1, DETAIL_PRESSURE_SCALES], [1.6, 2, RANGE_PRESSURE_SCALES], [3.5, 1, DETAIL_PRESSURE_SCALES]] as const) {
      // Closed loop: what is pinned follows the level the governor chose (linear in the cap, quadratic in a ring).
      const g = new MemoryGovernor(scales, growth);
      let changes = 0;
      for (let t = 0; t < 10 * 60_000; t += 60) if (g.update(base * g.scale ** growth, t)) changes++;
      expect(changes).toBe(g.level); // only ever stepped up, then stayed
      expect(base * g.scale ** growth < PRESSURE_HIGH || g.level === scales.length - 1).toBe(true);
    }
  });

  it('a recovery that had to be undone doubles the calm time before the next one', () => {
    const g = new MemoryGovernor([1, 0.7]);
    g.update(1, 0);
    let t = 1000;
    const recover = (): number => { const from = t; g.update(0.1, t); while (!g.update(0.1, t += 100)); return t - from; };
    expect(recover()).toBe(PRESSURE_RECOVER_MS);
    g.update(1, t += 1000); // pressure right back: that recovery was premature
    expect(g.level).toBe(1);
    t += 1000;
    expect(recover()).toBe(PRESSURE_RECOVER_MS * 2);
    for (let i = 0; i < 8; i++) { g.update(1, t += 1000); t += 1000; recover(); }
    g.update(1, t += 1000); t += 1000;
    expect(recover()).toBe(PRESSURE_RECOVER_MAX_MS); // capped at a minute
    // A long quiet spell at full detail forgets the history.
    g.update(0.1, t += PRESSURE_RECOVER_MAX_MS + 1);
    g.update(1, t += 20_000);
    t += 1000;
    expect(recover()).toBe(PRESSURE_RECOVER_MS);
  });
});

describe('roof heights while roaming', () => {
  it('a long flight keeps heights only for shards that still have meshes, and the peak comes back down', async () => {
    // A strip 16 shards long (65,536 blocks) and 1,024 blocks wide; the first shard is a city of 300-block towers.
    const coords = grid(0, 16 * 64 - 1, 0, 15);
    const s = setup(coords, { budgetBytes: 3000, macroBudgetBytes: 30_000 });
    s.pool.roof = scX => scX < 64 ? 300 : 70;
    const camera = orbit(600, 500, 260);
    let t = await settle(s, camera, 0);
    expect(s.stream.memoryStats.maxTopY).toBe(300);
    expect(s.stream.memoryStats.heightShards).toBe(1);
    const seen = new Set<string>();
    let most = 0;
    for (let x = 600; x <= 15.5 * 4096; x += 700) {
      camera.jumpTo([x, 64, 500], 260);
      t = await settle(s, camera, t);
      for (const k of s.renderer.meshes.keys()) seen.add(k);
      most = Math.max(most, s.stream.memoryStats.heightShards);
      // Heights of everything on screen are known: every displayed macro tile's shard is live.
      expect(s.stream.memoryStats.heightShards).toBeGreaterThanOrEqual(1);
    }
    expect(seen.size).toBeGreaterThan(600); // the old map kept a height for each superchunk under all of these, forever
    // Shards behind the camera were released with their evicted meshes.
    expect(most).toBeLessThanOrEqual(6);
    expect(s.stream.memoryStats.heightShards).toBeLessThanOrEqual(6);
    const liveShards = new Set([...s.renderer.meshes.keys()].map(k => {
      const [a, b, c] = k.replace(/^w\d+:m?/, '').split(':').map(Number) as number[];
      return c === undefined ? `${Math.floor(a! / 64)}:${Math.floor(b! / 64)}` : `${Math.floor(b! * a! / 64)}:${Math.floor(c * a! / 64)}`;
    }));
    expect(s.stream.memoryStats.heightShards).toBe(liveShards.size);
    // The city is 60,000 blocks behind: its 300-block roofs no longer raise the detail reach here.
    expect(s.stream.memoryStats.maxTopY).toBe(70);
    // Coming back relearns them.
    camera.jumpTo([600, 64, 500], 260);
    await settle(s, camera, t);
    expect(s.stream.memoryStats.maxTopY).toBe(300);
    s.stream.dispose();
    expect(s.stream.memoryStats.heightShards).toBe(0);
  }, 30_000);
});

describe('upload queue byte bound', () => {
  it('defaults to 64 MiB, scaled on low-memory devices', () => {
    expect(READY_BUDGET_BYTES).toBe(64 * MiB);
    expect(streamPresetFor('fancy', 4).readyBudgetBytes).toBe(Math.round(64 * MiB * LOW_MEMORY_BUDGET_SCALE.mid));
    expect(streamPresetFor('fast', 2).readyBudgetBytes).toBe(Math.round(64 * MiB * LOW_MEMORY_BUDGET_SCALE.low));
    expect(streamPresetFor('fancy', 8).readyBudgetBytes).toBeUndefined(); // the default applies
  });

  it('drops staged uploads in pure 2D but keeps residents and replans on descent', async () => {
    const s = setup(grid(-24, 23, -24, 23), { uploadsPerFrame: 1 });
    const camera = orbit(0, 0, 860);
    s.stream.update(camera, 0);
    s.client.answer(); await flush(); s.pool.finishAll(); await flush();
    expect(s.stream.memoryStats.readyBytes).toBeGreaterThan(0);
    const loaded = s.stream.macroLoaded;
    expect(loaded).toBeGreaterThan(0);
    s.stream.setPaused(true);
    expect(s.stream.memoryStats.readyBytes).toBe(0);
    expect(s.stream.macroLoaded).toBe(loaded);
    s.stream.setPaused(false);
    await settle(s, camera, 100);
    expect(s.stream.macroLoaded).toBeGreaterThan(loaded);
    s.stream.dispose();
  });

  it('starts no new fetch while the queued meshes are above the high-water mark', async () => {
    const coords = grid(-48, 47, -48, 47);
    // One upload a frame, macro tiles of 800 bytes, 4,000 bytes of queue: 2,000 for the macro layer.
    const s = setup(coords, { uploadsPerFrame: 1, readyBudgetBytes: 4000 });
    const camera = orbit(0, 0, 860);
    // Queue size at the moment each fetch starts.
    const startedAt: number[] = [];
    const fetchMacro = s.client.fetchMacro.bind(s.client);
    s.client.fetchMacro = (...args) => { startedAt.push(s.stream.memoryStats.readyBytes); return fetchMacro(...args); };
    s.stream.update(camera, 0);
    expect(s.client.macros.size).toBe(MAX_MACRO_TASKS);
    const wanted = (s.stream as unknown as { macroWants: Map<string, unknown> }).macroWants.size;
    expect(wanted).toBeGreaterThan(MAX_MACRO_TASKS * 2); // plenty more to start
    s.client.answer(); await flush(); s.pool.finishAll(); await flush();
    // Twelve finished at once: one went up, eleven wait (8,800 bytes > 2,000). Only the three slots freed while the
    // queue was still under the mark were refilled; by count alone (11 < 24) all twelve would have been.
    expect(s.queued().macroFinished.size).toBe(MAX_MACRO_TASKS - 1);
    expect(s.stream.memoryStats.readyBytes).toBe((MAX_MACRO_TASKS - 1) * 800);
    expect(s.client.macros.size).toBe(3);
    let t = 100, peak = 0;
    for (let frame = 0; frame < 80; frame++, t += 100) {
      s.stream.update(camera, t);
      peak = Math.max(peak, s.stream.memoryStats.readyBytes);
      s.client.answer(); await flush(); s.pool.finishAll(); await flush();
    }
    // Above the mark only work already running can still land: never more than one batch on top.
    expect(peak).toBeLessThanOrEqual(2000 + MAX_MACRO_TASKS * 800);
    await settle(s, camera, t);
    expect(s.stream.memoryStats.readyBytes).toBe(0);
    expect(s.stream.macroLoaded).toBe(wanted); // everything still arrives
    // Not one of those fetches started with the queue at or above the mark.
    expect(startedAt.length).toBe(wanted);
    expect(Math.max(...startedAt)).toBeLessThan(2000);
  }, 30_000);

  it('counts a replaced mesh until its cross-fade is over', async () => {
    expect(RETIRE_ESTIMATE_MS).toBeGreaterThanOrEqual(MACRO_CROSSFADE_MS);
    const coords = grid(-16, 15, -16, 15);
    // One batch of macro tasks fits one frame's upload count: every swap of the batch retires in the same frame.
    const s = setup(coords, { maxMacroTasks: 8 });
    const camera = orbit(0, 0, 2600);
    let t = await settle(s, camera, 0);
    expect(s.stream.memoryStats.retiringBytes).toBe(0);
    const before = new Map([...s.renderer.meshes].map(([k, m]) => [k, m.lod]));
    camera.jumpTo([0, 64, 0], 600); // closer: displayed tiles are replaced by finer LODs
    s.stream.update(camera, t);
    s.client.answer(); await flush(); s.pool.finishAll(); await flush();
    const swapped = [...s.renderer.meshes].filter(([k, m]) => before.has(k) && before.get(k) !== m.lod).length;
    expect(swapped).toBeGreaterThan(0);
    expect(s.stream.memoryStats.retiringBytes).toBe(swapped * 800);
    s.stream.update(camera, t + RETIRE_ESTIMATE_MS - 1);
    expect(s.stream.memoryStats.retiringBytes).toBe(swapped * 800);
    s.stream.update(camera, t + RETIRE_ESTIMATE_MS);
    expect(s.stream.memoryStats.retiringBytes).toBe(0);
    t = await settle(s, camera, t + RETIRE_ESTIMATE_MS);
    expect(s.stream.memoryStats.retiringBytes).toBeGreaterThanOrEqual(0);
  });
});

describe('memory pressure', () => {
  it('dense detail near the budget: the far superchunks wait, the macro base keeps every block covered', async () => {
    const coords = grid(-24, 23, -24, 23);
    // 10 kB per detail superchunk against a 300 kB budget: the 96 the view wants would pin 960 kB.
    const s = setup(coords, { budgetBytes: 300_000 });
    s.pool.detailBytes = () => 10_000;
    const camera = orbit(0, 0, 110);
    let t = await settle(s, camera, 0, 4000);
    const stats = s.stream.memoryStats;
    expect(stats.detailLevel).toBe(DETAIL_PRESSURE_SCALES.length - 1);
    const cap = Math.round(MAX_DETAIL * DETAIL_PRESSURE_SCALES[DETAIL_PRESSURE_SCALES.length - 1]!);
    expect(s.stream.hudStats.detailWanted).toBe(cap);
    expect(s.stream.detailCount).toBe(cap);
    expect(stats.pinnedDetail).toBe(cap * 10_000);
    expect(stats.pinnedDetail).toBeLessThanOrEqual(300_000); // was 960,000: 3.2× the budget
    expect(s.stream.gpuBytes).toBeLessThanOrEqual(300_000 + s.stream.macroLoaded * 800);
    // The detail kept is the nearest: every displayed detail superchunk is closer than every one that waits.
    const eye = camera.focus();
    const dist = (k: string) => { const [x, z] = k.split(':').map(Number) as [number, number]; return Math.hypot(x * 64 + 32 - eye[0], z * 64 + 32 - eye[2]); };
    const detail = s.shown().filter(k => !k.startsWith('m'));
    expect(Math.max(...detail.map(dist))).toBeLessThan(420);
    // No hole anywhere: the macro layer still covers every superchunk exactly once, under the detail too.
    expect(covered(s.tiles(), coords, 0, 0, 1400)).toBe(true);
    // Steady: a minute of frames changes nothing (no flapping, no refetching).
    const fetched = s.client.frameLog.length;
    for (let i = 0; i < 600; i++, t += 100) { s.stream.update(camera, t); expect(s.stream.memoryStats.detailLevel).toBe(stats.detailLevel); }
    expect(s.client.frameLog.length).toBe(fetched);
    expect(s.client.requests.size).toBe(0);

    // Room again (a bigger budget, e.g. a quality switch): the detail returns step by step, with a calm time each.
    s.stream.setOptions({ budgetBytes: 4 * MiB });
    const levels: number[] = [];
    for (let i = 0; i < 400 && s.stream.memoryStats.detailLevel > 0; i++) {
      t = await settle(s, camera, t, 500);
      if (levels[levels.length - 1] !== s.stream.memoryStats.detailLevel) levels.push(s.stream.memoryStats.detailLevel);
      expect(covered(s.tiles(), coords, 0, 0, 1400)).toBe(true);
    }
    expect(levels.filter(l => l < 4)).toEqual([3, 2, 1, 0]); // one step at a time, never back up
    t = await settle(s, camera, t, 1000);
    expect(s.stream.hudStats.detailWanted).toBe(MAX_DETAIL);
    expect(s.stream.detailCount).toBe(MAX_DETAIL);
  }, 30_000);

  it('never drops below the 3×3 around the focus, whatever the budget', async () => {
    const s = setup(grid(-24, 23, -24, 23), { budgetBytes: 1000, maxDetail: 20 });
    s.pool.detailBytes = () => 10_000;
    const camera = orbit(0, 0, 110);
    await settle(s, camera, 0, 4000);
    expect(MIN_PRESSURE_DETAIL).toBe(9);
    expect(s.stream.hudStats.detailWanted).toBe(9);
    expect(s.stream.detailCount).toBe(9);
  });

  it('macro tiles near their budget: the fine rings shrink, coarser tiles cover the same ground', async () => {
    const coords = grid(-64, 63, -64, 63);
    const open = setup(coords);
    const camera = orbit(0, 0, 860);
    await settle(open, camera, 0, 2000);
    const fine = open.tiles().filter(t => t.startsWith('8:')).length;
    expect(open.stream.memoryStats.macroLevel).toBe(0);

    const tight = setup(coords, { macroBudgetBytes: 40_000 });
    tight.pool.macroBytes = job => job.lod <= 2 ? 6000 : 800; // fine tiles are the heavy ones
    let t = await settle(tight, camera, 0, 6000);
    expect(tight.stream.memoryStats.macroLevel).toBeGreaterThan(0);
    expect(tight.tiles().filter(k => k.startsWith('8:')).length).toBeLessThan(fine);
    expect(covered(tight.tiles(), coords, 0, 0, 3000)).toBe(true); // nothing uncovered
    const level = tight.stream.memoryStats.macroLevel;
    for (let i = 0; i < 300; i++, t += 100) tight.stream.update(camera, t);
    expect(tight.stream.memoryStats.macroLevel).toBe(level);
  }, 30_000);

  it('without a macro base the same ground is covered by coarser LODs instead of being dropped', async () => {
    const coords = grid(-12, 11, -12, 11);
    const camera = orbit(0, 0, 500);
    const roomy = setup(coords, {}, false);
    await settle(roomy, camera, 0, 3000);
    const tight = setup(coords, { budgetBytes: 60_000 }, false);
    tight.pool.detailBytes = job => 4000 >> job.lod; // each coarser LOD halves the mesh
    await settle(tight, camera, 0, 8000);
    expect(roomy.stream.memoryStats.rangeLevel).toBe(0);
    expect(tight.stream.memoryStats.rangeLevel).toBeGreaterThan(0);
    // The same superchunks are on screen…
    expect(tight.shown().sort()).toEqual(roomy.shown().sort());
    // …at LODs that are never finer, and coarser overall.
    const lods = (r: Rig) => new Map([...r.renderer.meshes].map(([k, m]) => [k.replace(/^w\d+:/, ''), m.lod]));
    const a = lods(roomy), b = lods(tight);
    let coarser = 0;
    for (const [k, lod] of b) { expect(lod).toBeGreaterThanOrEqual(a.get(k)!); if (lod > a.get(k)!) coarser++; }
    expect(coarser).toBeGreaterThan(0);
  }, 30_000);
});
