/**
 * Streams the map around the camera into the renderer, BlueMap-style, in two independent layers:
 *
 * - Macro layer (when the server has `/macro`, docs/http-api-v1.md §5.5): span×span superchunks of one far
 *   LOD come back in ONE request and are merged by a worker into ONE mesh (1-2 draw calls). LOD2 / LOD3 tiles
 *   cover 512×512 blocks (span 8), LOD4 tiles 1024×1024 (span 16); a dozen requests cover the opening view.
 *   A coarse tile stays displayed until the finer tiles replacing it all are resident (no holes, no overlap);
 *   the renderer draws this layer after the detail layer, pushed back in depth and cut out under it.
 * - Detail layer: single superchunks at LOD0 (eye distance < 190) / LOD1 (< 360), at most `maxDetail` of them
 *   in front of the camera. None at all from high above: the macro base covers everything there.
 * - Fallback (no `/macro`: 404 or static hosting): the detail layer alone streams LOD 0..4 as before.
 *
 * Detail layer details:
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
 * - Full invalidations (compact, 412/416 recovery, same-dimension reset) stop every in-flight old-offset
 *   fetch and discard late results at once, while keeping already-rendered meshes visible on screen until
 *   fresh tiles atomically swap over them (no blackout). Only a vanished world (404), dimension switch, or
 *   resource reload clears the screen. A failed rebuild reports once through `onError`; retrying is the owner's job.
 * - Partial invalidations keep the displayed mesh of a listed coordinate until its replacement is ready
 *   (atomic swap); unlisted coordinates are untouched, including while the refresh is in flight.
 * - Results are only uploaded if they belong to the current stream generation (full invalidation,
 *   resource reload, dispose) and to a snapshot not older than a partial invalidation.
 */
import { CancelledError, StaleSnapshotError, type FrameData, type SnapshotChange, type VmapClient } from '../net/vmapClient';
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
/** Detail layer bands while macro tiles are available: LOD0 below 190, LOD1 below 360 blocks, else macro only. */
export const DETAIL_RANGES: readonly number[] = [190, 360];
/** Detail superchunks at most (≈ 5×5 in front of the camera). */
export const MAX_DETAIL = 25;
/** Macro bands (eye distance to the tile): LOD2 below 1100 blocks, LOD3 below 2400, LOD4 (span 16) beyond. */
export const MACRO_LOD_RANGES: readonly number[] = [1100, 2400];
/** Macro candidate radius around the focus at ground level; grows by twice the camera height. */
export const MACRO_VIEW_DISTANCE = 1600;
export const MACRO_MAX_RADIUS = 9000;
export const MAX_MACRO_TASKS = 6;
export const MACRO_BUDGET_BYTES = 192 * 1024 * 1024;
const MACRO_TILE = 8 * 64;
const MACRO_GROUP = 16 * 64;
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
  /** Detail LOD0 / LOD1 upper eye distances while the macro layer is active. */
  detailRanges?: readonly number[];
  maxDetail?: number;
  /** Macro LOD2 / LOD3 upper eye distances; farther tiles are LOD4. */
  macroLodRanges?: readonly number[];
  macroViewDistance?: number;
  macroMaxRadius?: number;
  maxMacroTasks?: number;
  macroBudgetBytes?: number;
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

/** Distance from `(x, z)` to the nearest column of the square `[x0, x0+size) × [z0, z0+size)`, combined with a height. */
export function rectDistance(x: number, z: number, height: number, x0: number, z0: number, size: number): number {
  const dx = x < x0 ? x0 - x : x > x0 + size ? x - x0 - size : 0;
  const dz = z < z0 ? z0 - z : z > z0 + size ? z - z0 - size : 0;
  return Math.hypot(dx, dz, height);
}

/** Distance from `(x, z)` to the nearest column of superchunk `(scX, scZ)`, combined with a height. */
export function superChunkDistance(x: number, z: number, height: number, scX: number, scZ: number): number {
  return rectDistance(x, z, height, scX * SUPER_CHUNK, scZ * SUPER_CHUNK, SUPER_CHUNK);
}

/** Key of the macro tile (`span` 8 or 16) containing superchunk `(scX, scZ)`. */
export function macroKeyOf(span: number, scX: number, scZ: number): string {
  return `${span}:${Math.floor(scX / span)}:${Math.floor(scZ / span)}`;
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

interface MacroWant { key: string; span: number; mx: number; mz: number; lod: number; priority: number }
interface MacroTask {
  key: string; span: number; mx: number; mz: number; lod: number; gen: number;
  stage: 'fetch' | 'mesh'; orphan: boolean; abort: AbortController;
}
interface MacroReady { task: MacroTask; mesh: MeshResult; snapshot: number }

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

  private readonly detailRanges: readonly number[];
  private readonly maxDetail: number;
  private readonly macroLodRanges: readonly number[];
  private readonly macroViewDistance: number;
  private readonly macroMaxRadius: number;
  private readonly maxMacroTasks: number;
  private readonly macroBudget: number;
  /** Set once `/macro` turned out unavailable: the detail layer alone streams every LOD from then on. */
  private macroOff = false;
  /** Keys (`span:mx:mz`) of macro tiles containing at least one superchunk of the directory. */
  private macroIndex: Set<string> | null = null;
  /** Span-16 group range of the directory: planning never loops outside it (huge or far coordinates). */
  private macroBounds = { a0: 0, a1: -1, b0: 0, b1: -1 };
  private macroWants = new Map<string, MacroWant>();
  private macroQueue: MacroWant[] = [];
  private macroHead = 0;
  private readonly macroTasks = new Map<string, MacroTask>();
  private macroOrphans = 0;
  private readonly macroResidents = new Map<string, Resident>();
  private macroBytes = 0;
  private readonly macroFinished = new Map<string, MacroReady>();
  private readonly macroFailures = new Map<string, Failure>();
  private readonly macroSince = new Map<string, number>();
  /** Macro keys currently in `visible`. */
  private readonly macroShown = new Set<string>();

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
    this.detailRanges = options.detailRanges ?? DETAIL_RANGES;
    this.maxDetail = options.maxDetail ?? MAX_DETAIL;
    this.macroLodRanges = options.macroLodRanges ?? MACRO_LOD_RANGES;
    this.macroViewDistance = options.macroViewDistance ?? MACRO_VIEW_DISTANCE;
    this.macroMaxRadius = options.macroMaxRadius ?? MACRO_MAX_RADIUS;
    this.maxMacroTasks = options.maxMacroTasks ?? MAX_MACRO_TASKS;
    this.macroBudget = options.macroBudgetBytes ?? MACRO_BUDGET_BYTES;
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

  /** Resident macro tile meshes (visible or cached). */
  get macroLoaded(): number {
    return this.macroResidents.size;
  }

  /** Base-layer meshes on screen (HUD «大块»): macro tiles, or far LOD2+ superchunks in the fallback mode. */
  get macroCount(): number {
    return this.macroShown.size + this.countShownSingles(lod => lod >= this.detailRanges.length);
  }

  /** LOD0 / LOD1 superchunks on screen (HUD «精细»). */
  get detailCount(): number {
    return this.countShownSingles(lod => lod < this.detailRanges.length);
  }

  /** Summary for the HUD: counts, wanted detail count, and finest displayed detail/macro LOD. */
  get hudStats(): { macro: number; detail: number; detailWanted: number; detailLod: number | null; macroLod: number | null } {
    const bands = this.detailRanges.length;
    let detail = 0, singleMacro = 0;
    let detailLod: number | null = null, macroLod: number | null = null;
    for (const [coord, r] of this.residents) {
      if (!this.visible.has(this.prefix + coord)) continue;
      if (r.lod < bands) {
        detail++;
        if (detailLod === null || r.lod < detailLod) detailLod = r.lod;
      } else {
        singleMacro++;
        if (macroLod === null || r.lod < macroLod) macroLod = r.lod;
      }
    }
    for (const k of this.macroShown) {
      const r = this.macroResidents.get(k);
      if (r && (macroLod === null || r.lod < macroLod)) macroLod = r.lod;
    }
    let detailWanted = 0;
    for (const w of this.wants.values()) if (w.lod < bands) detailWanted++;
    return { macro: this.macroShown.size + singleMacro, detail, detailWanted, detailLod, macroLod };
  }

  private countShownSingles(test: (lod: number) => boolean): number {
    let n = 0;
    for (const [coord, r] of this.residents) {
      if (test(r.lod) && this.visible.has(this.prefix + coord)) n++;
    }
    return n;
  }

  /** True while the macro layer is in use (the server answers `/macro`, or has not been asked yet). */
  get macroActive(): boolean {
    const c = this.client as Partial<Pick<VmapClient, 'fetchMacro' | 'macroSupported'>>;
    return !this.macroOff && typeof c.fetchMacro === 'function' && c.macroSupported !== false;
  }

  /** Occupied task slots (fetching, meshing, and cancelled meshes still running). */
  get inFlight(): number {
    return this.tasks.size + this.orphans;
  }

  /** Occupied macro task slots. */
  get macroInFlight(): number {
    return this.macroTasks.size + this.macroOrphans;
  }

  get gpuBytes(): number {
    return this.bytes + this.macroBytes;
  }

  update(camera: Camera, now: number): void {
    if (this.disposed) return;
    this.now = now;
    if (this.client.state === 'missing' &&
        (this.residents.size > 0 || this.macroResidents.size > 0 || (this.snapshot !== -1 && this.snapshot !== this.client.snapshot))) {
      // The world vanished (404): nothing displayed may outlive it.
      this.invalidateAll();
      this.index = null;
      this.macroIndex = null;
      this.snapshot = -1;
    }
    if (this.rebuilding !== -1 && this.rebuilding === this.client.snapshot &&
        (this.client.state === 'error' || this.client.state === 'missing')) {
      // The announced rebuild failed: report once; the owner decides when to retry.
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
    for (const t of [...this.macroTasks.values()]) this.cancelMacro(t);
    this.disposed = true;
    this.gen++;
    this.unsubscribe();
    this.finished.clear();
    this.macroFinished.clear();
    for (const c of [...this.residents.keys()]) this.drop(c);
    for (const k of [...this.macroResidents.keys()]) this.dropMacro(k);
    this.visible.clear();
    this.macroShown.clear();
    this.macroWants = new Map();
    this.macroQueue = [];
    this.macroIndex = null;
    this.wants = new Map();
    this.queue = [];
    this.head = 0;
    this.index = null;
    if (this.paletteKey) this.pool.dropPalette(this.paletteKey);
    this.paletteKey = null;
  }

  /**
   * The client retired its HTTP offsets (reset, compact, 412/416): stop every in-flight old-offset fetch
   * and mesh upload at once, but keep already-rendered meshes on screen so compact / 412 rebuilds never
   * black out the map. Only a missing world (404), dimension switch, or resource reload clears the screen.
   */
  private readonly handleInvalidate = (snapshot: number): void => {
    if (this.disposed) return;
    this.softInvalidate();
    this.index = null;
    this.macroIndex = null;
    this.snapshot = -1;
    this.rebuilding = snapshot;
  };

  private readonly handleChange = (c: SnapshotChange): void => {
    if (this.disposed) return;
    this.rebuilding = -1;
    const dimension = this.client.header?.dimension ?? -1;
    if (c.kind === 'partial' && this.index && this.snapshot >= 0 && dimension === this.dimension) {
      this.adopt(c.snapshot);
      // Any in-flight /macro fetch carries the previous snapshot's If-Match ETag and would 412 or be
      // discarded on snapshot mismatch; abort them now so they re-issue immediately against the new ETag.
      for (const mt of [...this.macroTasks.values()]) if (mt.stage === 'fetch') this.cancelMacro(mt);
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
        // The macro tiles containing it are refreshed the same way (both spans: either may be displayed).
        for (const span of [8, 16]) {
          const k = macroKeyOf(span, x, z);
          this.macroSince.set(k, c.snapshot);
          const mt = this.macroTasks.get(k);
          if (mt) this.cancelMacro(mt);
          this.macroFinished.delete(k);
          this.macroFailures.delete(k);
          if (!this.macroIndex!.has(k)) this.dropMacro(k);
        }
      }
      this.showMacro();
    } else if (this.dimension >= 0 && dimension === this.dimension && (this.residents.size > 0 || this.macroResidents.size > 0)) {
      // Same-dimension reset (compact, 412 recovery, generation gap): keep existing meshes displayed
      // while fresher tiles stream in and atomically swap over them, dropping only removed coordinates.
      this.softInvalidate();
      this.base = c.snapshot;
      this.adopt(c.snapshot);
      for (const coord of [...this.residents.keys()]) if (!this.index!.has(coord)) this.drop(coord);
      for (const k of [...this.macroResidents.keys()]) if (!this.macroIndex!.has(k)) this.dropMacro(k);
    } else {
      // Initial open or dimension change: nothing from the old world survives.
      this.invalidateAll();
      this.base = c.snapshot;
      this.adopt(c.snapshot);
    }
  };

  private adopt(snapshot: number): void {
    this.snapshot = snapshot;
    this.dimension = this.client.header?.dimension ?? -1;
    const coords = this.client.superChunks();
    this.index = new CoordIndex(coords);
    const macro = new Set<string>();
    const bounds = { a0: Infinity, a1: -Infinity, b0: Infinity, b1: -Infinity };
    for (const [x, z] of coords) {
      macro.add(macroKeyOf(8, x, z));
      macro.add(macroKeyOf(16, x, z));
      const a = Math.floor(x / 16), b = Math.floor(z / 16);
      bounds.a0 = Math.min(bounds.a0, a); bounds.a1 = Math.max(bounds.a1, a);
      bounds.b0 = Math.min(bounds.b0, b); bounds.b1 = Math.max(bounds.b1, b);
    }
    this.macroIndex = macro;
    this.macroBounds = bounds;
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

  /** Stops all in-flight fetches/uploads and resets queues while keeping resident meshes visible on screen. */
  private softInvalidate(): void {
    this.gen++;
    for (const t of [...this.tasks.values()]) this.cancel(t);
    for (const t of [...this.macroTasks.values()]) this.cancelMacro(t);
    this.finished.clear();
    this.macroFinished.clear();
    this.since.clear();
    this.macroSince.clear();
    this.failures.clear();
    this.macroFailures.clear();
    this.wants = new Map();
    this.queue = [];
    this.head = 0;
    this.macroWants = new Map();
    this.macroQueue = [];
    this.macroHead = 0;
    this.dirty = true;
  }

  private invalidateAll(): void {
    this.softInvalidate();
    for (const c of [...this.residents.keys()]) this.drop(c);
    this.clearMacro();
    this.visible.clear();
  }

  /** Cancels and evicts the whole macro layer (full invalidation, or `/macro` unavailable). */
  private clearMacro(): void {
    for (const t of [...this.macroTasks.values()]) this.cancelMacro(t);
    for (const k of [...this.macroResidents.keys()]) this.dropMacro(k);
    this.macroFinished.clear();
    this.macroSince.clear();
    this.macroFailures.clear();
    this.macroWants = new Map();
    this.macroQueue = [];
    this.macroHead = 0;
    for (const k of this.macroShown) this.visible.delete(this.prefix + 'm' + k);
    this.macroShown.clear();
  }

  private plan(camera: Camera, now: number): void {
    const eye = camera.eye(), focus = camera.focus(), fwd = camera.forward();
    const refY = camera.mode === 'fly' ? Math.min(eye[1], FLY_GROUND_Y) : camera.target[1];
    const height = Math.max(0, eye[1] - refY);
    const fl = Math.hypot(fwd[0], fwd[2]);
    const cx = focus[0], cz = focus[2];
    const prev = this.wants;
    const wants = new Map<string, Want>();
    /** Distance discounted for squares straight ahead of the camera. */
    const priorityOf = (x0: number, z0: number, size: number, d: number) => {
      const dx = x0 + size / 2 - eye[0], dz = z0 + size / 2 - eye[2];
      const dl = Math.hypot(dx, dz);
      // Looking straight down (fl ≈ 0) has no horizontal forward direction.
      const dot = fl > 1e-6 && dl > 1e-6 ? (fwd[0] * dx + fwd[2] * dz) / (fl * dl) : 0;
      return d * (1 - FORWARD_BIAS * dot * Math.min(1, fl));
    };
    const macro = this.macroActive;
    if (macro) {
      // Detail only where the eye is close: LOD0 / LOD1 superchunks, capped, nearest-ahead first.
      const bands = this.detailRanges.length;
      const reach = this.detailRanges[bands - 1]! * (1 + LOD_HYSTERESIS);
      const near: Want[] = [];
      if (height < reach) {
        const hr = Math.sqrt(reach * reach - height * height);
        this.index!.forEach(
          Math.floor((eye[0] - hr) / SUPER_CHUNK), Math.floor((eye[0] + hr) / SUPER_CHUNK),
          Math.floor((eye[2] - hr) / SUPER_CHUNK), Math.floor((eye[2] + hr) / SUPER_CHUNK),
          (scX, scZ) => {
            const coord = coordKey(scX, scZ);
            const was = prev.get(coord);
            const resident = this.residents.get(coord);
            const d = superChunkDistance(eye[0], eye[2], height, scX, scZ);
            const lod = pickLod(d, was?.lod ?? (resident && resident.lod < bands ? resident.lod : undefined), this.detailRanges);
            if (lod >= bands) return;
            near.push({ coord, scX, scZ, lod, priority: priorityOf(scX * SUPER_CHUNK, scZ * SUPER_CHUNK, SUPER_CHUNK, d) });
          },
        );
      }
      if (near.length > this.maxDetail) {
        // Sticky cap on the plain view priority: superchunks already wanted keep their place against equally
        // close newcomers (residency must not reorder the cap, or loaded and missing ones would swap forever).
        const rank = (w: Want) => w.priority * (prev.has(w.coord) ? 0.8 : 1);
        near.sort((a, b) => rank(a) - rank(b));
        near.length = this.maxDetail;
      }
      for (const w of near) {
        if (!this.residents.has(w.coord)) w.priority *= 0.5; // fill holes before refining
        wants.set(w.coord, w);
      }
    } else {
      const radius = Math.min(this.maxRadius, this.viewDistance + height);
      const outer = radius * (1 + RADIUS_HYSTERESIS);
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
          let priority = priorityOf(scX * SUPER_CHUNK, scZ * SUPER_CHUNK, SUPER_CHUNK, d);
          if (!resident) priority *= 0.5; // fill holes before refining
          wants.set(coord, { coord, scX, scZ, lod, priority });
        },
      );
    }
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
    if (macro) this.planMacro(eye, cx, cz, height, priorityOf, now);
    else if (this.macroResidents.size || this.macroTasks.size || this.macroWants.size) this.clearMacro();
    this.pump();
    this.pumpMacro();
  }

  /**
   * Macro wants as a two-level quadtree: a 1024-block group beyond the LOD3 band is one LOD4 tile (span 16);
   * nearer groups split into their 512-block children at LOD2 / LOD3 (span 8). Wanted tiles never overlap.
   */
  private planMacro(eye: readonly number[], cx: number, cz: number, height: number,
    priorityOf: (x0: number, z0: number, size: number, d: number) => number, now: number): void {
    const idx = this.macroIndex!;
    const radius = Math.min(this.macroMaxRadius, this.macroViewDistance + 2 * height);
    const outer = radius * (1 + RADIUS_HYSTERESIS);
    const prev = this.macroWants;
    const wants = new Map<string, MacroWant>();
    const [lod2, lod3] = [this.macroLodRanges[0]!, this.macroLodRanges[1]!];
    // Intersect with the directory first: a far-away focus (e.g. a marker at 1e300) must not spin forever.
    const mb = this.macroBounds;
    const a0 = Math.max(mb.a0, Math.floor((cx - outer) / MACRO_GROUP)), a1 = Math.min(mb.a1, Math.floor((cx + outer) / MACRO_GROUP));
    const b0 = Math.max(mb.b0, Math.floor((cz - outer) / MACRO_GROUP)), b1 = Math.min(mb.b1, Math.floor((cz + outer) / MACRO_GROUP));
    const want = (span: number, mx: number, mz: number, lod: number, d: number) => {
      const key = `${span}:${mx}:${mz}`, size = span * SUPER_CHUNK;
      let priority = priorityOf(mx * size, mz * size, size, d);
      if (!this.macroResidents.has(key)) priority *= 0.5;
      wants.set(key, { key, span, mx, mz, lod, priority });
    };
    for (let a = a0; a <= a1; a++) {
      for (let b = b0; b <= b1; b++) {
        const group = `16:${a}:${b}`;
        if (!idx.has(group)) continue;
        const kids: [number, number][] = [[2 * a, 2 * b], [2 * a + 1, 2 * b], [2 * a, 2 * b + 1], [2 * a + 1, 2 * b + 1]];
        const wasCoarse = prev.has(group);
        const wasFine = kids.some(([x, z]) => prev.has(`8:${x}:${z}`));
        if (rectDistance(cx, cz, 0, a * MACRO_GROUP, b * MACRO_GROUP, MACRO_GROUP) > (wasCoarse || wasFine ? outer : radius)) continue;
        const d16 = rectDistance(eye[0]!, eye[2]!, height, a * MACRO_GROUP, b * MACRO_GROUP, MACRO_GROUP);
        const coarse = d16 > lod3 * (wasCoarse ? 1 - LOD_HYSTERESIS : wasFine ? 1 + LOD_HYSTERESIS : 1);
        if (coarse) {
          want(16, a, b, 4, d16);
          continue;
        }
        for (const [x, z] of kids) {
          const key = `8:${x}:${z}`;
          if (!idx.has(key)) continue;
          const d8 = rectDistance(eye[0]!, eye[2]!, height, x * MACRO_TILE, z * MACRO_TILE, MACRO_TILE);
          const cur = prev.get(key)?.lod ?? this.macroResidents.get(key)?.lod;
          want(8, x, z, 2 + pickLod(d8, cur === undefined ? undefined : cur - 2, [lod2]), d8);
        }
      }
    }
    this.macroWants = wants;
    for (const task of [...this.macroTasks.values()]) {
      const w = wants.get(task.key);
      if (!w || w.lod !== task.lod) this.cancelMacro(task);
    }
    const queue: MacroWant[] = [];
    for (const w of wants.values()) {
      if (this.macroFresh(w) || this.macroTasks.has(w.key) || this.macroFinished.has(w.key) || this.macroBackedOff(w)) continue;
      queue.push(w);
    }
    queue.sort((a, b) => a.priority - b.priority);
    this.macroQueue = queue;
    this.macroHead = 0;
    this.showMacro(now);
    this.evictMacro();
  }

  /**
   * Which macro meshes to display: a wanted tile when resident; else whatever covers its area without
   * overlapping (the old coarse parent until ALL its wanted finer children are resident, or the resident
   * children while the wanted coarse parent loads).
   */
  private showMacro(now = this.now): void {
    for (const k of this.macroShown) this.visible.delete(this.prefix + 'm' + k);
    this.macroShown.clear();
    if (!this.macroIndex) return;
    const show = (k: string): boolean => {
      const r = this.macroResidents.get(k);
      if (!r) return false;
      r.used = now;
      this.macroShown.add(k);
      this.visible.add(this.prefix + 'm' + k);
      return true;
    };
    const groups = new Map<string, { a: number; b: number; coarse: boolean; fine: MacroWant[] }>();
    for (const w of this.macroWants.values()) {
      const a = w.span === 16 ? w.mx : Math.floor(w.mx / 2), b = w.span === 16 ? w.mz : Math.floor(w.mz / 2);
      const gk = `${a}:${b}`;
      let g = groups.get(gk);
      if (!g) groups.set(gk, g = { a, b, coarse: false, fine: [] });
      if (w.span === 16) g.coarse = true;
      else g.fine.push(w);
    }
    const has = (k: string) => this.macroResidents.has(k);
    /** Resident and not older than a partial invalidation of its tile. */
    const valid = (k: string) => {
      const r = this.macroResidents.get(k);
      return r !== undefined && r.snapshot >= (this.macroSince.get(k) ?? this.base);
    };
    for (const g of groups.values()) {
      const parent = `16:${g.a}:${g.b}`;
      const kids = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, z]) => `8:${2 * g.a + x!}:${2 * g.b + z!}`)
        .filter(k => this.macroIndex!.has(k));
      // Never trade an up-to-date complete cover for a stale one: a cached tile invalidated by map_updated
      // only stays on screen while nothing current covers the same area.
      const fine = g.coarse ? kids : g.fine.map(w => w.key);
      const fineComplete = fine.length > 0 && fine.every(has);
      const fineCurrent = fineComplete && fine.every(valid);
      if (g.coarse) {
        if (valid(parent) || (has(parent) && !fineCurrent)) show(parent);
        else if (fineComplete || !has(parent)) for (const k of kids) show(k);
        else show(parent);
        continue;
      }
      if (fineCurrent || (fineComplete && !valid(parent)) || !has(parent)) for (const k of fine) show(k);
      else show(parent);
    }
  }

  private macroFresh(w: MacroWant): boolean {
    const r = this.macroResidents.get(w.key);
    return r !== undefined && r.lod === w.lod && r.snapshot >= (this.macroSince.get(w.key) ?? this.base);
  }

  private macroBackedOff(w: MacroWant): boolean {
    const f = this.macroFailures.get(w.key);
    return f !== undefined && f.lod === w.lod && f.until > this.now;
  }

  private pumpMacro(): void {
    if (!this.ready() || !this.macroActive) return;
    while (this.macroTasks.size + this.macroOrphans < this.maxMacroTasks &&
        this.macroFinished.size + this.macroTasks.size < this.maxMacroTasks * 2 && this.macroHead < this.macroQueue.length) {
      const w = this.macroQueue[this.macroHead++]!;
      if (this.macroWants.get(w.key) !== w || this.macroTasks.has(w.key) || this.macroFinished.has(w.key) ||
          this.macroFresh(w) || this.macroBackedOff(w)) continue;
      const task: MacroTask = {
        key: w.key, span: w.span, mx: w.mx, mz: w.mz, lod: w.lod, gen: this.gen, stage: 'fetch', orphan: false,
        abort: new AbortController(),
      };
      this.macroTasks.set(w.key, task);
      void this.runMacro(task);
    }
  }

  private cancelMacro(task: MacroTask): void {
    if (this.macroTasks.get(task.key) === task) this.macroTasks.delete(task.key);
    if (task.stage === 'fetch') task.abort.abort();
    else if (!task.orphan) {
      task.orphan = true;
      this.macroOrphans++;
    }
  }

  private currentMacro(task: MacroTask, snapshot: number | null): boolean {
    return !this.disposed && task.gen === this.gen && this.macroTasks.get(task.key) === task &&
      this.snapshot === this.client.snapshot && this.client.state === 'ready' &&
      (snapshot === null || snapshot >= (this.macroSince.get(task.key) ?? this.base));
  }

  private async runMacro(task: MacroTask): Promise<void> {
    try {
      const data = await this.client.fetchMacro(task.lod, task.mx, task.mz, task.span, task.abort.signal);
      if (!this.currentMacro(task, null) || !this.paletteKey) return;
      if (!data) {
        // No `/macro` here (404 / static hosting): stream every LOD superchunk by superchunk instead.
        this.disableMacro();
        return;
      }
      if (!this.currentMacro(task, data.snapshot)) return;
      if (data.snapshot !== this.snapshot) {
        // Fetched under an older ETag than the palette now installed in the workers: never mix them (§5.5).
        this.dirty = true;
        return;
      }
      task.stage = 'mesh';
      const mesh = await this.pool.macro({
        paletteKey: this.paletteKey, lod: task.lod, span: task.span, mx: task.mx, mz: task.mz, payload: data.bytes,
        skyDefault: this.dimension === 1 ? 0 : 15,
      });
      if (!this.currentMacro(task, data.snapshot)) return;
      if (this.uploads < this.uploadsPerFrame) {
        this.uploads++;
        this.installMacro(task, mesh, data.snapshot);
      } else this.macroFinished.set(task.key, { task, mesh, snapshot: data.snapshot });
    } catch (e) {
      if (this.disposed || e instanceof CancelledError || task.gen !== this.gen || this.macroTasks.get(task.key) !== task) return;
      if (e instanceof StaleSnapshotError) {
        // Snapshot moved on while this fetch was in flight: retry immediately on the next plan, no backoff.
        this.dirty = true;
        return;
      }
      this.failMacro(task, e instanceof Error ? e : new Error(String(e)));
    } finally {
      if (task.orphan) {
        task.orphan = false;
        this.macroOrphans--;
      }
      if (this.macroTasks.get(task.key) === task) this.macroTasks.delete(task.key);
      if (!this.disposed) this.pumpMacro();
    }
  }

  private disableMacro(): void {
    if (this.macroOff) return;
    this.macroOff = true;
    this.clearMacro();
    this.dirty = true;
  }

  private failMacro(task: MacroTask, err: Error | null): void {
    const prev = this.macroFailures.get(task.key);
    const count = prev && prev.lod === task.lod ? prev.count + 1 : 1;
    this.macroFailures.set(task.key, { lod: task.lod, count, until: this.now + Math.min(60_000, 2000 * 2 ** (count - 1)) });
    if (err) this.onError(err, true);
  }

  private installMacro(task: MacroTask, mesh: MeshResult, snapshot: number): void {
    const bytes = mesh.solid.vertices.byteLength + mesh.cutout.vertices.byteLength + mesh.translucent.vertices.byteLength;
    this.renderer.put(this.prefix + 'm' + task.key, mesh); // replaces the previous LOD of this tile in one step
    const prev = this.macroResidents.get(task.key);
    this.macroBytes += bytes - (prev?.bytes ?? 0);
    this.macroResidents.set(task.key, { lod: task.lod, bytes, used: this.now, snapshot });
    this.macroFailures.delete(task.key);
    this.showMacro();
    this.evictMacro();
  }

  private dropMacro(key: string): void {
    const r = this.macroResidents.get(key);
    if (!r) return;
    this.macroResidents.delete(key);
    this.macroBytes -= r.bytes;
    if (this.macroShown.delete(key)) this.visible.delete(this.prefix + 'm' + key);
    this.renderer.remove(this.prefix + 'm' + key);
  }

  /** Least-recently-used eviction of macro meshes neither wanted nor displayed. */
  private evictMacro(): void {
    if (this.macroBytes <= this.macroBudget) return;
    const idle = [...this.macroResidents].filter(([k]) => !this.macroWants.has(k) && !this.macroShown.has(k))
      .sort((a, b) => a[1].used - b[1].used);
    for (const [k] of idle) {
      if (this.macroBytes <= this.macroBudget) break;
      this.dropMacro(k);
    }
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
    // The macro base first: it fills holes, detail only refines.
    for (const [key, r] of this.macroFinished) {
      if (this.uploads >= this.uploadsPerFrame) break;
      this.macroFinished.delete(key);
      const want = this.macroWants.get(key);
      if (this.disposed || r.task.gen !== this.gen || this.snapshot !== this.client.snapshot || this.client.state !== 'ready' ||
          r.snapshot < (this.macroSince.get(key) ?? this.base) || !want || want.lod !== r.task.lod) continue;
      this.uploads++;
      try {
        this.installMacro(r.task, r.mesh, r.snapshot);
      } catch (e) {
        this.failMacro(r.task, e instanceof Error ? e : new Error(String(e)));
      }
    }
    this.pumpMacro();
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
