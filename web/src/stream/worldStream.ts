/**
 * Streams VMAP superchunks around the camera into the renderer.
 *
 * - Plans at most every ~100 ms (immediately after a snapshot change): a bucketed spatial index limits
 *   the directory lookup to the coordinate range around the focus point.
 * - Near-first, forward-biased priorities; LOD 0..4 picked by eye distance including camera height,
 *   with hysteresis on both the LOD bands and the candidate radius.
 * - At most `maxTasks` (default 6) fetch+mesh tasks. Tasks leaving the candidate set (or whose LOD
 *   changed) are cancelled; a cancelled mesh job keeps its worker slot until it settles, then is dropped.
 * - New meshes replace the displayed one atomically (`renderer.put` on the same key). Meshes outside the
 *   view stay resident until a GPU byte budget forces least-recently-used eviction.
 * - At most `uploadsPerFrame` (default 3) meshes are uploaded between two `update` calls (one per frame);
 *   a burst of finished worker jobs waits in a small queue instead of stalling a single frame. The queue is
 *   hard-bounded (2 × maxTasks, running tasks reserve their slot): while it is full no new fetch starts, so a paused tab cannot pile meshes up.
 * - Full invalidations (world reset, compact, 412/416 recovery) evict every mesh as soon as the client
 *   retires its offsets, before the replacement opens: a failed rebuild must not keep showing old meshes.
 *   The failure is reported once through `onError`; retrying is the owner's job.
 * - Partial invalidations keep the displayed mesh of a listed coordinate until its replacement is ready
 *   (atomic swap); unlisted coordinates are untouched, including while the refresh is in flight.
 * - Results are only uploaded if they belong to the current stream generation (full invalidation,
 *   resource reload, dispose) and to a snapshot not older than a partial invalidation.
 */
import { CancelledError, type FrameData, type SnapshotChange, type VmapClient } from '../net/vmapClient';
import type { MeshResult } from '../mesh/vertex';
import type { Camera } from '../render/camera';
import type { Renderer } from '../render/renderer';
import type { MeshWorkerPool } from '../worker/pool';

export const SUPER_CHUNK = 64;
export const PLAN_INTERVAL_MS = 100;
export const MAX_TASKS = 6;
/**
 * Upper eye distance (blocks) of LOD 0..3; anything farther is LOD 4. The 480-block opening view sits in
 * LOD 2..4 (light, fills the landscape at once); zooming in to ~100 blocks swaps the area ahead to LOD 1 → 0.
 */
export const LOD_RANGES: readonly number[] = [144, 300, 620, 1280];
export const LOD_HYSTERESIS = 0.12;
export const RADIUS_HYSTERESIS = 0.1;
export const VIEW_DISTANCE = 1024;
export const MAX_RADIUS = 3072;
export const GPU_BUDGET_BYTES = 256 * 1024 * 1024;
export const UPLOADS_PER_FRAME = 3;
/** Priority discount (fraction of distance) for superchunks straight ahead of the camera. */
const FORWARD_BIAS = 0.35;
/** Ground reference for free-fly cameras, which have no orbit target. */
const FLY_GROUND_Y = 64;
const BUCKET = 16;

export interface WorldStreamOptions {
  /** Horizontal candidate radius around the focus at ground level; grows with camera height. */
  viewDistance?: number;
  maxRadius?: number;
  budgetBytes?: number;
  maxTasks?: number;
  planIntervalMs?: number;
  lodRanges?: readonly number[];
  /** Mesh uploads between two `update` calls; the rest wait for the next frames. */
  uploadsPerFrame?: number;
}

/**
 * LOD for a distance. With `current`, the level only changes once the distance leaves the
 * current band by more than the hysteresis margin, so jitter at a boundary does not thrash.
 */
export function pickLod(distance: number, current?: number, ranges: readonly number[] = LOD_RANGES, h = LOD_HYSTERESIS): number {
  let base = 0;
  while (base < ranges.length && distance > ranges[base]!) base++;
  if (current === undefined || !Number.isInteger(current) || current < 0 || current > ranges.length) return base;
  let lod = current;
  while (lod < ranges.length && distance > ranges[lod]! * (1 + h)) lod++;
  while (lod > 0 && distance < ranges[lod - 1]! * (1 - h)) lod--;
  return lod;
}

/** Distance from `(x, z)` to the nearest column of superchunk `(scX, scZ)`, combined with a height. */
export function superChunkDistance(x: number, z: number, height: number, scX: number, scZ: number): number {
  const x0 = scX * SUPER_CHUNK, z0 = scZ * SUPER_CHUNK;
  const dx = x < x0 ? x0 - x : x > x0 + SUPER_CHUNK ? x - x0 - SUPER_CHUNK : 0;
  const dz = z < z0 ? z0 - z : z > z0 + SUPER_CHUNK ? z - z0 - SUPER_CHUNK : 0;
  return Math.hypot(dx, dz, height);
}

const coordKey = (x: number, z: number) => `${x}:${z}`;

/** Superchunk coordinates bucketed in 16×16 cells so planning never scans the whole directory. */
class CoordIndex {
  private readonly buckets = new Map<string, number[]>();
  private readonly coords = new Set<string>();

  private minX = Infinity; private maxX = -Infinity;
  private minZ = Infinity; private maxZ = -Infinity;

  constructor(coords: readonly (readonly [number, number])[]) {
    for (const [x, z] of coords) {
      this.minX = Math.min(this.minX, x); this.maxX = Math.max(this.maxX, x);
      this.minZ = Math.min(this.minZ, z); this.maxZ = Math.max(this.maxZ, z);
      this.coords.add(coordKey(x, z));
      const k = `${Math.floor(x / BUCKET)}:${Math.floor(z / BUCKET)}`;
      let b = this.buckets.get(k);
      if (!b) this.buckets.set(k, b = []);
      b.push(x, z);
    }
  }

  has(coord: string): boolean {
    return this.coords.has(coord);
  }

  forEach(minX: number, maxX: number, minZ: number, maxZ: number, fn: (x: number, z: number) => void): void {
    minX = Math.max(minX, this.minX); maxX = Math.min(maxX, this.maxX);
    minZ = Math.max(minZ, this.minZ); maxZ = Math.min(maxZ, this.maxZ);
    if (!(minX <= maxX && minZ <= maxZ)) return;
    const bx0 = Math.floor(minX / BUCKET), bx1 = Math.floor(maxX / BUCKET);
    const bz0 = Math.floor(minZ / BUCKET), bz1 = Math.floor(maxZ / BUCKET);
    const visit = (b: number[]) => {
      for (let i = 0; i < b.length; i += 2) {
        const x = b[i]!, z = b[i + 1]!;
        if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) fn(x, z);
      }
    };
    if ((bx1 - bx0 + 1) * (bz1 - bz0 + 1) > this.buckets.size) {
      for (const b of this.buckets.values()) visit(b);
      return;
    }
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let bz = bz0; bz <= bz1; bz++) {
        const b = this.buckets.get(`${bx}:${bz}`);
        if (b) visit(b);
      }
    }
  }
}

interface Task {
  coord: string;
  scX: number;
  scZ: number;
  lod: number;
  gen: number;
  stage: 'fetch' | 'mesh';
  /** Cancelled while its worker job runs: still occupies a slot, result is discarded. */
  orphan: boolean;
}

/** `snapshot`: FrameData epoch the mesh was built from; older than a partial invalidation = stale. */
interface Resident { lod: number; bytes: number; used: number; snapshot: number }
interface Want { coord: string; scX: number; scZ: number; lod: number; priority: number }
interface Failure { lod: number; count: number; until: number }
interface Ready { task: Task; mesh: MeshResult; snapshot: number }

let nextStreamId = 1;

export class WorldStream {
  /** Renderer keys of resident meshes inside the current candidate set. */
  readonly visible = new Set<string>();

  private readonly prefix: string;
  private readonly unsubscribe: () => void;
  private readonly viewDistance: number;
  private readonly maxRadius: number;
  private readonly budget: number;
  private readonly maxTasks: number;
  private readonly interval: number;
  private readonly lodRanges: readonly number[];
  private readonly uploadsPerFrame: number;
  /** Finished meshes waiting for an upload slot, in completion order. */
  private readonly finished = new Map<string, Ready>();
  private uploads = 0;

  private disposed = false;
  /** Bumped on every full invalidation; tasks from an older generation never upload. */
  private gen = 0;
  /** Client snapshot adopted through a change event (or at construction); -1 = none. */
  private snapshot = -1;
  /** Epoch of a full rebuild announced by the client and not yet adopted; -1 = none. */
  private rebuilding = -1;
  /** Oldest FrameData snapshot still valid for coordinates without a partial invalidation. */
  private base = 0;
  private readonly since = new Map<string, number>();
  private dimension = -1;
  private index: CoordIndex | null = null;
  private paletteKey: string | null = null;
  private readonly tasks = new Map<string, Task>();
  private orphans = 0;
  private readonly residents = new Map<string, Resident>();
  private bytes = 0;
  private wants = new Map<string, Want>();
  private queue: Want[] = [];
  private head = 0;
  private readonly failures = new Map<string, Failure>();
  private lastPlan = -Infinity;
  private dirty = true;
  private now = 0;

  constructor(
    private readonly client: VmapClient,
    private readonly pool: MeshWorkerPool,
    private readonly renderer: Renderer,
    private readonly onError: (err: Error, retryingChunk?: boolean) => void,
    options: WorldStreamOptions = {},
  ) {
    this.prefix = `w${nextStreamId++}:`;
    this.viewDistance = options.viewDistance ?? VIEW_DISTANCE;
    this.maxRadius = options.maxRadius ?? MAX_RADIUS;
    this.budget = options.budgetBytes ?? GPU_BUDGET_BYTES;
    this.maxTasks = options.maxTasks ?? MAX_TASKS;
    this.interval = options.planIntervalMs ?? PLAN_INTERVAL_MS;
    this.lodRanges = options.lodRanges ?? LOD_RANGES;
    this.uploadsPerFrame = Math.max(1, options.uploadsPerFrame ?? UPLOADS_PER_FRAME);
    const offChange = client.onChange(this.handleChange);
    const offInvalidate = client.onInvalidate(this.handleInvalidate);
    this.unsubscribe = () => { offChange(); offInvalidate(); };
    // The client may already be open (no 'open' event will follow) or still idle/opening.
    if (client.state === 'ready' && client.header && client.palette) {
      this.base = client.snapshot;
      this.adopt(client.snapshot);
    }
  }

  /** Resident superchunk meshes (visible or cached). */
  get loaded(): number {
    return this.residents.size;
  }

  /** Occupied task slots (fetching, meshing, and cancelled meshes still running). */
  get inFlight(): number {
    return this.tasks.size + this.orphans;
  }

  get gpuBytes(): number {
    return this.bytes;
  }

  update(camera: Camera, now: number): void {
    if (this.disposed) return;
    this.now = now;
    if (this.client.state === 'missing' && this.snapshot !== -1 && this.snapshot !== this.client.snapshot) {
      // The world vanished (frame 404): nothing displayed may outlive it.
      this.invalidateAll();
      this.index = null;
      this.snapshot = -1;
    }
    if (this.rebuilding !== -1 && this.rebuilding === this.client.snapshot &&
        (this.client.state === 'error' || this.client.state === 'missing')) {
      // The announced rebuild failed: stay empty and report once; the owner decides when to retry.
      this.rebuilding = -1;
      if (this.client.lastError) this.onError(this.client.lastError);
    }
    this.uploads = 0;
    this.drainReady();
    if (!this.dirty && now - this.lastPlan < this.interval) return;
    if (!this.ready()) return;
    this.dirty = false;
    this.lastPlan = now;
    this.plan(camera, now);
  }

  /** Call after `renderer.loadResources` / `pool.setResources`: the renderer dropped every chunk. */
  resourcesChanged(): void {
    if (this.disposed) return;
    this.invalidateAll();
    this.base = Math.max(this.base, this.snapshot);
  }

  dispose(): void {
    if (this.disposed) return;
    for (const t of [...this.tasks.values()]) this.cancel(t);
    this.disposed = true;
    this.gen++;
    this.unsubscribe();
    this.finished.clear();
    for (const c of [...this.residents.keys()]) this.drop(c);
    this.visible.clear();
    this.wants = new Map();
    this.queue = [];
    this.head = 0;
    this.index = null;
    if (this.paletteKey) this.pool.dropPalette(this.paletteKey);
    this.paletteKey = null;
  }

  /** The client retired every offset (reset, compact, 412/416): evict now, not when the rebuild succeeds. */
  private readonly handleInvalidate = (snapshot: number): void => {
    if (this.disposed) return;
    this.invalidateAll();
    this.index = null;
    this.snapshot = -1;
    this.rebuilding = snapshot;
  };

  private readonly handleChange = (c: SnapshotChange): void => {
    if (this.disposed) return;
    this.rebuilding = -1;
    const dimension = this.client.header?.dimension ?? -1;
    if (c.kind === 'partial' && this.index && this.snapshot >= 0 && dimension === this.dimension) {
      this.adopt(c.snapshot);
      for (const [x, z] of c.superChunks) {
        const coord = coordKey(x, z);
        this.since.set(coord, c.snapshot);
        const t = this.tasks.get(coord);
        if (t) this.cancel(t);
        this.finished.delete(coord);
        this.failures.delete(coord);
        // The stale mesh stays displayed until its replacement is installed by the same renderer key,
        // unless the superchunk left the directory and no replacement will ever come.
        if (!this.index!.has(coord)) this.drop(coord);
      }
    } else {
      // open / reset (compact, 412 recovery, generation gap, dimension change): nothing survives.
      this.invalidateAll();
      this.base = c.snapshot;
      this.adopt(c.snapshot);
    }
  };

  private adopt(snapshot: number): void {
    this.snapshot = snapshot;
    this.dimension = this.client.header?.dimension ?? -1;
    this.index = new CoordIndex(this.client.superChunks());
    this.installPalette();
    this.dirty = true;
  }

  private installPalette(): void {
    const pal = this.client.palette;
    if (!pal) return;
    const key = `${this.prefix}palette:${this.snapshot}`;
    if (key === this.paletteKey) return;
    // Workers process messages in order: jobs already posted with the old key finish first.
    this.pool.setPalette(key, pal.blockStates, pal.biomes);
    if (this.paletteKey) this.pool.dropPalette(this.paletteKey);
    this.paletteKey = key;
  }

  private ready(): boolean {
    return !this.disposed && this.index !== null && this.paletteKey !== null &&
      this.snapshot === this.client.snapshot && this.client.state === 'ready';
  }

  private invalidateAll(): void {
    this.gen++;
    for (const t of [...this.tasks.values()]) this.cancel(t);
    for (const c of [...this.residents.keys()]) this.drop(c);
    this.finished.clear();
    this.since.clear();
    this.failures.clear();
    this.wants = new Map();
    this.queue = [];
    this.head = 0;
    this.visible.clear();
    this.dirty = true;
  }

  private plan(camera: Camera, now: number): void {
    const eye = camera.eye(), focus = camera.focus(), fwd = camera.forward();
    const refY = camera.mode === 'fly' ? Math.min(eye[1], FLY_GROUND_Y) : camera.target[1];
    const height = Math.max(0, eye[1] - refY);
    const radius = Math.min(this.maxRadius, this.viewDistance + height);
    const outer = radius * (1 + RADIUS_HYSTERESIS);
    const fl = Math.hypot(fwd[0], fwd[2]);
    const cx = focus[0], cz = focus[2];
    const prev = this.wants;
    const wants = new Map<string, Want>();
    this.index!.forEach(
      Math.floor((cx - outer) / SUPER_CHUNK), Math.floor((cx + outer) / SUPER_CHUNK),
      Math.floor((cz - outer) / SUPER_CHUNK), Math.floor((cz + outer) / SUPER_CHUNK),
      (scX, scZ) => {
        const coord = coordKey(scX, scZ);
        const was = prev.get(coord);
        if (superChunkDistance(cx, cz, 0, scX, scZ) > (was ? outer : radius)) return;
        const resident = this.residents.get(coord);
        const d = superChunkDistance(eye[0], eye[2], height, scX, scZ);
        const lod = pickLod(d, was?.lod ?? resident?.lod, this.lodRanges);
        const dx = scX * SUPER_CHUNK + SUPER_CHUNK / 2 - eye[0], dz = scZ * SUPER_CHUNK + SUPER_CHUNK / 2 - eye[2];
        const dl = Math.hypot(dx, dz);
        // Looking straight down (fl ≈ 0) has no horizontal forward direction.
        const dot = fl > 1e-6 && dl > 1e-6 ? (fwd[0] * dx + fwd[2] * dz) / (fl * dl) : 0;
        let priority = d * (1 - FORWARD_BIAS * dot * Math.min(1, fl));
        if (!resident) priority *= 0.5; // fill holes before refining
        wants.set(coord, { coord, scX, scZ, lod, priority });
      },
    );
    this.wants = wants;
    for (const task of [...this.tasks.values()]) {
      const w = wants.get(task.coord);
      if (!w || w.lod !== task.lod) this.cancel(task);
      else if (task.stage === 'fetch') this.client.setPriority(task.lod, task.scX, task.scZ, w.priority);
    }
    this.visible.clear();
    for (const coord of wants.keys()) {
      const r = this.residents.get(coord);
      if (!r) continue;
      r.used = now;
      this.visible.add(this.prefix + coord);
    }
    const queue: Want[] = [];
    for (const w of wants.values()) {
      if (this.fresh(w) || this.tasks.has(w.coord) || this.finished.has(w.coord) || this.backedOff(w)) continue;
      queue.push(w);
    }
    queue.sort((a, b) => a.priority - b.priority);
    this.queue = queue;
    this.head = 0;
    this.evict();
    this.pump();
  }

  /** Resident at the wanted LOD and not older than a partial invalidation of its coordinate. */
  private fresh(w: Want): boolean {
    const r = this.residents.get(w.coord);
    return r !== undefined && r.lod === w.lod && r.snapshot >= (this.since.get(w.coord) ?? this.base);
  }

  private backedOff(w: Want): boolean {
    const f = this.failures.get(w.coord);
    return f !== undefined && f.lod === w.lod && f.until > this.now;
  }

  private pump(): void {
    if (!this.ready()) return;
    // Reserve a queue slot for every running task: finished meshes can never exceed 2 × maxTasks.
    while (this.tasks.size + this.orphans < this.maxTasks && this.finished.size + this.tasks.size < this.maxTasks * 2 && this.head < this.queue.length) {
      const w = this.queue[this.head++]!;
      if (this.wants.get(w.coord) !== w || this.tasks.has(w.coord) || this.finished.has(w.coord) || this.fresh(w) || this.backedOff(w)) continue;
      const task: Task = { coord: w.coord, scX: w.scX, scZ: w.scZ, lod: w.lod, gen: this.gen, stage: 'fetch', orphan: false };
      this.tasks.set(w.coord, task);
      void this.run(task, w.priority);
    }
  }

  private cancel(task: Task): void {
    if (this.tasks.get(task.coord) === task) this.tasks.delete(task.coord);
    if (task.stage === 'fetch') this.client.cancel(task.lod, task.scX, task.scZ);
    else if (!task.orphan) {
      task.orphan = true;
      this.orphans++;
    }
  }

  private current(task: Task, data: FrameData | null): boolean {
    return !this.disposed && task.gen === this.gen && this.tasks.get(task.coord) === task &&
      this.snapshot === this.client.snapshot && this.client.state === 'ready' &&
      (data === null || data.snapshot >= (this.since.get(task.coord) ?? this.base));
  }

  private async run(task: Task, priority: number): Promise<void> {
    try {
      const data = await this.client.request(task.lod, task.scX, task.scZ, priority);
      if (!this.current(task, data) || !this.paletteKey) return;
      if (!data) {
        const r = this.residents.get(task.coord);
        // A stale mesh whose frame this snapshot no longer has must not linger.
        if (r && r.snapshot < (this.since.get(task.coord) ?? this.base)) this.drop(task.coord);
        this.fail(task, null); // vanished from the directory; retry later without reporting
        return;
      }
      task.stage = 'mesh';
      const mesh = await this.pool.mesh({
        paletteKey: this.paletteKey, lod: task.lod, scX: task.scX, scZ: task.scZ, compressed: data.bytes,
        crc32: data.entry.crc32, rawSize: data.entry.uncompressedSize, skyDefault: this.dimension === 1 ? 0 : 15,
      });
      if (!this.current(task, data)) return;
      if (this.uploads < this.uploadsPerFrame) {
        this.uploads++;
        this.install(task, mesh, data.snapshot);
      } else this.finished.set(task.coord, { task, mesh, snapshot: data.snapshot });
    } catch (e) {
      if (this.disposed || e instanceof CancelledError || task.gen !== this.gen || this.tasks.get(task.coord) !== task) return;
      this.fail(task, e instanceof Error ? e : new Error(String(e)));
    } finally {
      if (task.orphan) {
        task.orphan = false;
        this.orphans--;
      }
      if (this.tasks.get(task.coord) === task) this.tasks.delete(task.coord);
      if (!this.disposed) this.pump();
    }
  }

  /** Upload queued meshes that are still current and still wanted at their LOD, up to this frame's budget. */
  private drainReady(): void {
    for (const [coord, r] of this.finished) {
      if (this.uploads >= this.uploadsPerFrame) break;
      this.finished.delete(coord);
      const want = this.wants.get(coord);
      if (this.disposed || r.task.gen !== this.gen || this.snapshot !== this.client.snapshot || this.client.state !== 'ready' ||
          r.snapshot < (this.since.get(coord) ?? this.base) || !want || want.lod !== r.task.lod) continue;
      this.uploads++;
      try {
        this.install(r.task, r.mesh, r.snapshot);
      } catch (e) {
        // Same as an immediate upload failure: keep the old mesh, back off, never break the frame loop.
        this.fail(r.task, e instanceof Error ? e : new Error(String(e)));
      }
    }
    this.pump();
  }

  private fail(task: Task, err: Error | null): void {
    const prev = this.failures.get(task.coord);
    const count = prev && prev.lod === task.lod ? prev.count + 1 : 1;
    this.failures.set(task.coord, { lod: task.lod, count, until: this.now + Math.min(60_000, 2000 * 2 ** (count - 1)) });
    if (err) this.onError(err, true);
  }

  private install(task: Task, mesh: MeshResult, snapshot: number): void {
    const key = this.prefix + task.coord;
    const bytes = mesh.solid.vertices.byteLength + mesh.cutout.vertices.byteLength + mesh.translucent.vertices.byteLength;
    this.renderer.put(key, mesh); // replaces the previous LOD in one step
    const prev = this.residents.get(task.coord);
    this.bytes += bytes - (prev?.bytes ?? 0);
    this.residents.set(task.coord, { lod: task.lod, bytes, used: this.now, snapshot });
    this.failures.delete(task.coord);
    if (this.wants.has(task.coord)) this.visible.add(key);
    this.evict();
  }

  private drop(coord: string): void {
    const r = this.residents.get(coord);
    if (!r) return;
    this.residents.delete(coord);
    this.bytes -= r.bytes;
    const key = this.prefix + coord;
    this.visible.delete(key);
    this.renderer.remove(key);
  }

  /** Least-recently-used eviction of meshes outside the candidate set, by GPU bytes. */
  private evict(): void {
    if (this.bytes <= this.budget) return;
    const idle = [...this.residents].filter(([c]) => !this.wants.has(c)).sort((a, b) => a[1].used - b[1].used);
    for (const [coord] of idle) {
      if (this.bytes <= this.budget) break;
      this.drop(coord);
    }
  }
}
