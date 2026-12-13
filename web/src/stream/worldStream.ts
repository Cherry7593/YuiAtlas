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
 * - Plans at most every ~60 ms (immediately after a snapshot change): a bucketed spatial index limits
 *   the directory lookup to the coordinate range around the focus point.
 * - Near-first, forward-biased priorities; LOD 0..4 picked by eye distance including camera height,
 *   with hysteresis on both the LOD bands and the candidate radius. While the focus moves, squares ahead of
 *   the smoothed motion (velocity lookahead, at most 192 blocks) are leaned forward, never past the squares
 *   around the focus itself.
 * - At most `maxTasks` (default 12) fetch+mesh tasks. Tasks leaving the candidate set (or whose LOD
 *   changed) are cancelled; a mesh job still queued in the pool is dropped at once, a running one keeps its
 *   worker slot until it settles, then is dropped.
 * - New meshes replace the displayed one atomically (`renderer.put` on the same key). Meshes outside the
 *   view stay resident until a GPU byte budget forces least-recently-used eviction.
 * - Uploads between two `update` calls (one per frame) are bounded by a time budget (default 2.5 ms of
 *   `renderer.put`, at least one mesh, at most 10; an explicit `uploadsPerFrame` is a plain count instead);
 *   a burst of finished worker jobs waits in a small queue instead of stalling a single frame. The queue is
 *   hard-bounded (2 × maxTasks, running tasks reserve their slot): while it is full no new fetch starts, so a paused tab cannot pile meshes up.
 *   A frame replans before uploading: queued meshes the new view no longer wants are dropped, the rest go nearest-first.
 * - Full invalidations (compact, 412/416 recovery, same-dimension reset) stop every in-flight old-offset
 *   fetch and discard late results at once, while keeping already-rendered meshes visible on screen until
 *   fresh tiles atomically swap over them (no blackout). Only a vanished world (404), dimension switch, or
 *   resource reload clears the screen. A failed rebuild reports once through `onError`; retrying is the owner's job.
 * - Partial invalidations keep the displayed mesh of a listed coordinate until its replacement is ready
 *   (atomic swap); unlisted coordinates are untouched, including while the refresh is in flight.
 * - Results are only uploaded if they belong to the current stream generation (full invalidation,
 *   resource reload, dispose) and to a snapshot not older than a partial invalidation.
 *
 * Sharded worlds (docs/http-api-v1.md §5.7, `client.sharded`):
 *
 * - Lazy loading: every plan hands the client the circles it needs (`planShards`): the macro radius around the
 *   focus and the detail radius around the eye. The client loads / evicts 64×64-superchunk shards accordingly.
 * - A change carrying `shard` invalidates that whole shard: its coordinates are swapped into the spatial indexes
 *   in place (no global rebuild), its work is cancelled, its displayed meshes are marked stale but stay on screen
 *   until replaced, and coordinates that left it (all of them when it vanished or was evicted) drop. Work of other
 *   shards survives every snapshot bump. A 412 on one shard only retries that tile.
 * - The palette is keyed by `paletteEtag` (append-only, shared by every shard), so shard changes never resend it.
 *   A worker failing with a block state / biome id out of range refreshes the palette once (shared by all
 *   failing jobs) and refetches the frame: its transferred buffer is detached by then.
 *
 * Memory guard rails:
 *
 * - Roof heights (`TopHeights`) are stored per 64×64-superchunk shard and freed with the last resident mesh of
 *   that shard, so a long flight no longer leaves a height per superchunk ever seen behind.
 * - The upload queues are also bounded in bytes (`readyBudgetBytes`), not only in entries.
 * - Meshes the view wants are never evicted, so a very dense area could pin more than the budgets. Once the
 *   pinned bytes (wanted or displayed meshes, queued uploads, meshes still cross-fading out) come close to a
 *   budget, a `MemoryGovernor` defers the refinement farthest from the camera first: fewer detail superchunks
 *   (the macro tile under them stays on screen) and narrower fine-LOD macro rings (coarser tiles cover the same
 *   ground). Coverage is never given up; the refinement returns with hysteresis once there is room again.
 */
import { SHARD_SPAN, shardOf, type ShardView } from '../net/shards';
import { CancelledError, StaleSnapshotError, type FrameData, type MacroData, type SnapshotChange, type VmapClient } from '../net/vmapClient';
import type { MeshResult } from '../mesh/vertex';
import type { Camera } from '../render/camera';
import type { Renderer } from '../render/renderer';
import { MeshJobError, type MeshWorkerPool } from '../worker/pool';
import { OVERVIEW_BUDGET_BYTES } from './overviewLayer';

export const SUPER_CHUNK = 64;
export const PLAN_INTERVAL_MS = 60;
export const MAX_TASKS = 12;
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
/** Upload time budget per frame (ms spent in `renderer.put`); the first upload of a frame always runs. */
export const UPLOAD_BUDGET_MS = 2.5;
/** Upload count ceiling per frame under the time budget. */
export const MAX_UPLOADS_PER_FRAME = 10;
/** Velocity lookahead: the lead is the smoothed focus velocity times this horizon… */
export const LOOKAHEAD_MS = 600;
/** …capped to this many blocks. */
export const LOOKAHEAD_MAX = 192;
/** A focus jump farther than this between two updates is a teleport: the velocity resets. */
export const LOOKAHEAD_JUMP = 256;
/** Squares within this horizontal distance of the focus are never leaned past. */
export const LOOKAHEAD_PROTECT = 96;
/** Largest priority discount (fraction) for squares straight along the motion at full lead. */
const LEAD_BIAS = 0.3;
/** Velocity smoothing time constant, and how long the focus must rest before the lead drops to zero. */
const VELOCITY_SMOOTH_MS = 120;
const STILL_MS = 120;
/** Detail layer bands while macro tiles are available: pure LOD0 (1×1×1) below 420 blocks; macro LOD1 (2×2) takes over seamlessly outside. */
export const DETAIL_RANGES: readonly number[] = [420];
/** Detail superchunks at most (100% dedicated to true 1×1×1 LOD0 while macro LOD1 covers the midground). */
export const MAX_DETAIL = 96;
/** Macro bands (eye distance to the tile): LOD1 (2×2) below 900, LOD2 (4×4) below 2000, LOD3 (8×8) below 3800, LOD4 (span 16) beyond. */
export const MACRO_LOD_RANGES: readonly number[] = [900, 2000, 3800];
/** Macro candidate radius around the focus at ground level; grows by twice the camera height. */
export const MACRO_VIEW_DISTANCE = 2400;
export const MACRO_MAX_RADIUS = 9000;
/**
 * Macro candidate radius while the 2D overview is drawn underneath: 3D only streams below 3000 blocks of camera
 * height, and the far field beyond this radius is the 2D map's (no far macro requests at all).
 */
export const OVERVIEW_MACRO_RADIUS = 3200;
/** Concurrent macro tile tasks (fetch + mesh); HTTP/2 multiplexes the requests over one connection. */
export const MAX_MACRO_TASKS = 12;
export const MACRO_BUDGET_BYTES = 256 * 1024 * 1024;
/**
 * Byte high-water mark of the meshes waiting for an upload slot (half for each layer's queue). The queues were
 * bounded by entries only (24 + 16): a burst of very dense meshes could hold hundreds of megabytes of vertex data
 * in the JS heap. While a queue is above its half no new fetch of that layer starts.
 */
export const READY_BUDGET_BYTES = 64 * 1024 * 1024;
/**
 * How long a replaced mesh is assumed to stay on the GPU next to its replacement (the renderer cross-fades LOD
 * swaps of visible chunks for `MACRO_CROSSFADE_MS`, starting with the next drawn frame).
 */
export const RETIRE_ESTIMATE_MS = 400;
/** Pinned bytes / budget at which refinement is deferred one more step… */
export const PRESSURE_HIGH = 0.9;
/** …and the projected ratio (after giving a step back) below which it returns. */
export const PRESSURE_LOW = 0.72;
/** Shortest time between two deferral steps. */
export const PRESSURE_RAISE_MS = 400;
/** Calm time before a step is given back; doubles (up to `PRESSURE_RECOVER_MAX_MS`) when a recovery had to be undone. */
export const PRESSURE_RECOVER_MS = 3000;
export const PRESSURE_RECOVER_MAX_MS = 60_000;
/** A deferral step within this time of a recovery counts as that recovery failing. */
const PRESSURE_RELAPSE_MS = 10_000;
/** Detail superchunk cap per governor level (share of `maxDetail`); the nearest ones always stay. */
export const DETAIL_PRESSURE_SCALES: readonly number[] = [1, 0.7, 0.5, 0.35, 0.25];
/** Fine-LOD ring reach per governor level (share of the macro / fallback LOD ranges). */
export const RANGE_PRESSURE_SCALES: readonly number[] = [1, 0.8, 0.62, 0.48, 0.36];
/** Detail superchunks kept under any pressure: the 3×3 around the focus. */
export const MIN_PRESSURE_DETAIL = 9;

/** Streaming LOD/budget presets paired with HUD quality chips (极清 / 光影 / 流畅). */
export const STREAM_QUALITY_PRESETS = {
  ultra: {
    detailRanges: [520] as readonly number[],
    maxDetail: 160,
    budgetBytes: 384 * 1024 * 1024,
    macroLodRanges: [1300, 2600, 4400] as readonly number[],
    macroViewDistance: 3200,
    macroBudgetBytes: 320 * 1024 * 1024,
    overviewBudgetBytes: 160 * 1024 * 1024,
  },
  fancy: {
    detailRanges: DETAIL_RANGES,
    maxDetail: MAX_DETAIL,
    budgetBytes: GPU_BUDGET_BYTES,
    macroLodRanges: MACRO_LOD_RANGES,
    macroViewDistance: MACRO_VIEW_DISTANCE,
    macroBudgetBytes: MACRO_BUDGET_BYTES,
    overviewBudgetBytes: OVERVIEW_BUDGET_BYTES,
  },
  fast: {
    detailRanges: [260] as readonly number[],
    maxDetail: 48,
    budgetBytes: 160 * 1024 * 1024,
    macroLodRanges: [550, 1400, 2800] as readonly number[],
    macroViewDistance: 1800,
    macroBudgetBytes: 144 * 1024 * 1024,
    overviewBudgetBytes: 56 * 1024 * 1024,
  },
} as const;
export type StreamQuality = keyof typeof STREAM_QUALITY_PRESETS;
/** Share of the mesh cache budgets kept on a low-memory device (`navigator.deviceMemory`, GiB). */
export const LOW_MEMORY_BUDGET_SCALE = { low: 0.4, mid: 0.6 } as const;

/**
 * Streaming preset of a quality chip for this device. LOD ranges and detail counts (what is on screen) never
 * change; only the mesh cache budgets and the 2D overview texture budget shrink on low-memory devices — <= 4 GiB keeps 60 %, <= 2 GiB 40 % — so
 * off-screen meshes are evicted sooner instead of pushing an integrated GPU (which shares system RAM) into an
 * out-of-memory tab kill or a lost WebGL context. Wanted and displayed meshes are never evicted by a budget.
 */
export function streamPresetFor(quality: StreamQuality, memoryGb?: number): WorldStreamOptions {
  const preset = STREAM_QUALITY_PRESETS[quality];
  const scale = memoryGb === undefined || !(memoryGb > 0) ? 1
    : memoryGb <= 2 ? LOW_MEMORY_BUDGET_SCALE.low : memoryGb <= 4 ? LOW_MEMORY_BUDGET_SCALE.mid : 1;
  if (scale === 1) return preset;
  return {
    ...preset, budgetBytes: Math.round(preset.budgetBytes * scale), macroBudgetBytes: Math.round(preset.macroBudgetBytes * scale),
    readyBudgetBytes: Math.round(READY_BUDGET_BYTES * scale), overviewBudgetBytes: Math.round(preset.overviewBudgetBytes * scale),
  };
}
const MACRO_TILE = 8 * 64;
const MACRO_GROUP = 16 * 64;
/** Priority discount (fraction of distance) for superchunks straight ahead of the camera. */
const FORWARD_BIAS = 0.35;
/** Ground reference for free-fly cameras, which have no orbit target. */
const FLY_GROUND_Y = 64;
const BUCKET = 16;
const NO_COORDS = new Int32Array(0);
const PALETTE_RANGE = /\b(block state|biome) id out of range\b/;

export interface WorldStreamOptions {
  /** Horizontal candidate radius around the focus at ground level; grows with camera height. */
  viewDistance?: number;
  maxRadius?: number;
  budgetBytes?: number;
  maxTasks?: number;
  planIntervalMs?: number;
  lodRanges?: readonly number[];
  /**
   * Fixed mesh upload count between two `update` calls (no time budget); the rest wait for the next frames.
   * Default: time budgeted (`uploadBudgetMs`, at most `MAX_UPLOADS_PER_FRAME`).
   */
  uploadsPerFrame?: number;
  /** Upload time budget per frame in ms (ignored with an explicit `uploadsPerFrame`). */
  uploadBudgetMs?: number;
  /** Clock for the upload budget (default `performance.now`). */
  clock?: () => number;
  /** Detail LOD0 / LOD1 upper eye distances while the macro layer is active. */
  detailRanges?: readonly number[];
  maxDetail?: number;
  /** Macro LOD2 / LOD3 upper eye distances; farther tiles are LOD4. */
  macroLodRanges?: readonly number[];
  macroViewDistance?: number;
  macroMaxRadius?: number;
  maxMacroTasks?: number;
  macroBudgetBytes?: number;
  /** Byte high-water mark of the upload queues (default `READY_BUDGET_BYTES`). */
  readyBudgetBytes?: number;
  /** GPU texture budget of the 2D overview layer (`OverviewLayer`; the stream itself ignores it). */
  overviewBudgetBytes?: number;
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

/** Distance `d` to the square `[x0, x0+size)²`, discounted when it lies straight ahead of the camera. */
function forwardPriority(eye: readonly number[], fwd: readonly number[], fl: number, x0: number, z0: number, size: number, d: number): number {
  const dx = x0 + size / 2 - eye[0]!, dz = z0 + size / 2 - eye[2]!;
  const dl = Math.hypot(dx, dz);
  // Looking straight down (fl ≈ 0) has no horizontal forward direction.
  const dot = fl > 1e-6 && dl > 1e-6 ? (fwd[0]! * dx + fwd[2]! * dz) / (fl * dl) : 0;
  return d * (1 - FORWARD_BIAS * dot * Math.min(1, fl));
}

/** `[lod1, lod2, lod3]` upper distances of the macro bands; `lod1` is -1 for the two-band form (no LOD1 tiles). */
function macroBands(ranges: readonly number[]): [number, number, number] {
  return ranges.length >= 3 ? [ranges[0]!, ranges[1]!, ranges[2]!] : [-1, ranges[0]!, ranges[1]!];
}

/** LOD of a span-8 tile at eye distance `d8` (`cur`: its wanted or resident LOD, for the hysteresis). */
function macroFineLod(d8: number, cur: number | undefined, lod1: number, lod2: number): number {
  return lod1 >= 0
    ? 1 + pickLod(d8, cur === undefined ? undefined : cur - 1, [lod1, lod2])
    : 2 + pickLod(d8, cur === undefined ? undefined : cur - 2, [lod2]);
}

/** Camera quantities every plan starts from. */
function viewOf(camera: Camera) {
  const eye = camera.eye(), focus = camera.focus(), fwd = camera.forward();
  const refY = camera.mode === 'fly' ? Math.min(eye[1], FLY_GROUND_Y) : camera.target[1];
  return { eye, focus, fwd, refY, height: Math.max(0, eye[1] - refY), fl: Math.hypot(fwd[0], fwd[2]) };
}

/** One macro tile the opening view asks for. */
export interface FirstViewTile { lod: number; span: number; mx: number; mz: number }
/**
 * What a fresh stream requests first for a camera: the most urgent macro tiles around the focus and the shards
 * holding them, plus the focus the plan was made for (`x`, `z`).
 */
export interface FirstViewPlan { x: number; z: number; shards: [number, number][]; macro: FirstViewTile[] }
/** Macro tiles named by a first-view plan. */
export const FIRST_VIEW_TILES = 4;
/** A focus this far (blocks) from the planned one makes a first-view plan useless: one macro tile. */
export const FIRST_VIEW_MOVE_LIMIT = 512;

/**
 * The macro tiles (LOD, span and position exactly as `WorldStream.planMacro` picks them for a stream with no
 * wants and no residents yet) a first frame with `camera` starts with, most urgent first, at most `max`, and the
 * shards they lie in. Pure: the page uses it to fetch those tiles and coordinate lists while the resource pack is
 * still loading (see `VmapClient.setFirstView`). The directory is unknown here, so a named tile may not exist.
 */
export function firstViewPlan(camera: Camera, options: WorldStreamOptions = {}, max = FIRST_VIEW_TILES): FirstViewPlan {
  const { eye, focus, fwd, height, fl } = viewOf(camera);
  const cx = focus[0], cz = focus[2];
  const plan: FirstViewPlan = { x: cx, z: cz, shards: [], macro: [] };
  if (![cx, cz, height, ...eye].every(Number.isFinite) || max <= 0) return plan;
  const radius = Math.min(options.macroMaxRadius ?? MACRO_MAX_RADIUS, (options.macroViewDistance ?? MACRO_VIEW_DISTANCE) + 2 * height);
  const [lod1, lod2, lod3] = macroBands(options.macroLodRanges ?? MACRO_LOD_RANGES);
  const found: (FirstViewTile & { priority: number })[] = [];
  const add = (lod: number, span: number, mx: number, mz: number, d: number) => {
    const size = span * SUPER_CHUNK;
    found.push({ lod, span, mx, mz, priority: forwardPriority(eye, fwd, fl, mx * size, mz * size, size, d) });
  };
  const a0 = Math.floor((cx - radius) / MACRO_GROUP), a1 = Math.floor((cx + radius) / MACRO_GROUP);
  const b0 = Math.floor((cz - radius) / MACRO_GROUP), b1 = Math.floor((cz + radius) / MACRO_GROUP);
  for (let a = a0; a <= a1; a++) {
    for (let b = b0; b <= b1; b++) {
      if (rectDistance(cx, cz, 0, a * MACRO_GROUP, b * MACRO_GROUP, MACRO_GROUP) > radius) continue;
      const d16 = rectDistance(eye[0], eye[2], height, a * MACRO_GROUP, b * MACRO_GROUP, MACRO_GROUP);
      if (d16 > lod3) { add(4, 16, a, b, d16); continue; }
      for (let i = 0; i < 4; i++) {
        const mx = 2 * a + (i & 1), mz = 2 * b + (i >> 1);
        const d8 = rectDistance(eye[0], eye[2], height, mx * MACRO_TILE, mz * MACRO_TILE, MACRO_TILE);
        add(macroFineLod(d8, undefined, lod1, lod2), 8, mx, mz, d8);
      }
    }
  }
  found.sort((p, q) => p.priority - q.priority);
  const shards = new Set<string>();
  for (const t of found.slice(0, max)) {
    plan.macro.push({ lod: t.lod, span: t.span, mx: t.mx, mz: t.mz });
    const sx = shardOf(t.mx * t.span), sz = shardOf(t.mz * t.span);
    if (!shards.has(coordKey(sx, sz))) { shards.add(coordKey(sx, sz)); plan.shards.push([sx, sz]); }
  }
  return plan;
}

/** True once the camera focus left the area a first-view plan was made for. */
export function firstViewMoved(plan: Pick<FirstViewPlan, 'x' | 'z'>, camera: Camera, limit = FIRST_VIEW_MOVE_LIMIT): boolean {
  const f = camera.focus();
  return !(Math.hypot(f[0] - plan.x, f[2] - plan.z) <= limit);
}

/**
 * Defers refinement in steps while the pinned bytes of a layer sit close to its budget, and gives the steps back
 * with hysteresis.
 *
 * - `ratio >= PRESSURE_HIGH`: one step up (at most one per `PRESSURE_RAISE_MS`).
 * - A step is given back only after the ratio *projected to the lower level* (`ratio · (scale[l-1] / scale[l])^growth`,
 *   what the freed refinement would cost again) stayed at or below `PRESSURE_LOW` for the recovery time. In between
 *   the level holds.
 * - A step up shortly after a recovery means that recovery was wrong: the recovery time doubles (up to a minute),
 *   so a view sitting right at the limit settles instead of flapping.
 */
export class MemoryGovernor {
  level = 0;
  private changedAt = -Infinity;
  private loweredAt = -Infinity;
  private calmSince = -1;
  private recoverMs = PRESSURE_RECOVER_MS;

  /** `scales[level]` is the share of refinement kept; `growth`: how pinned bytes grow with that share (1 = linear). */
  constructor(readonly scales: readonly number[], private readonly growth = 1) {}

  get scale(): number {
    return this.scales[this.level]!;
  }

  /** Feeds the current pinned / budget ratio; returns whether the level changed. */
  update(ratio: number, now: number): boolean {
    if (!Number.isFinite(ratio)) return false;
    if (ratio >= PRESSURE_HIGH) {
      this.calmSince = -1;
      if (this.level >= this.scales.length - 1 || now - this.changedAt < PRESSURE_RAISE_MS) return false;
      if (now - this.loweredAt < PRESSURE_RELAPSE_MS) this.recoverMs = Math.min(PRESSURE_RECOVER_MAX_MS, this.recoverMs * 2);
      this.level++;
      this.changedAt = now;
      return true;
    }
    if (this.level === 0) {
      // Long calm at full detail: the next episode starts with the short recovery time again.
      if (now - this.changedAt > PRESSURE_RECOVER_MAX_MS) this.recoverMs = PRESSURE_RECOVER_MS;
      return false;
    }
    const projected = ratio * (this.scales[this.level - 1]! / this.scale) ** this.growth;
    if (projected > PRESSURE_LOW) { this.calmSince = -1; return false; }
    if (this.calmSince < 0) { this.calmSince = now; return false; }
    if (now - this.calmSince < this.recoverMs) return false;
    this.level--;
    this.calmSince = -1;
    this.changedAt = this.loweredAt = now;
    return true;
  }

  reset(): void {
    this.level = 0;
    this.changedAt = this.loweredAt = -Infinity;
    this.calmSince = -1;
    this.recoverMs = PRESSURE_RECOVER_MS;
  }
}

const NO_HEIGHT = NaN;
interface HeightBlock { y: Float32Array; max: number; refs: number; stale: boolean }

/**
 * Known roof height per superchunk, stored per 64×64 shard (one `Float32Array`, 16 KiB) instead of one string-keyed
 * map entry per superchunk ever seen. A block lives exactly as long as some resident mesh (detail superchunk or
 * macro tile) of its shard does (`retain` / `release`): heights of everything on screen or cached are always there,
 * and a long flight frees the shards left behind. `max` is the highest roof of the live blocks, so it also comes
 * back down.
 */
export class TopHeights {
  private readonly blocks = new Map<string, HeightBlock>();
  private peak = -Infinity;
  private dirty = false;

  /** Live shard blocks. */
  get size(): number {
    return this.blocks.size;
  }

  /** Highest known roof of the live shards (-Infinity when none). */
  get max(): number {
    if (this.dirty) {
      this.dirty = false;
      let peak = -Infinity;
      for (const b of this.blocks.values()) {
        if (b.stale) {
          b.stale = false;
          let m = -Infinity;
          for (let i = 0; i < b.y.length; i++) if (b.y[i]! > m) m = b.y[i]!; // NaN never compares greater
          b.max = m;
        }
        if (b.max > peak) peak = b.max;
      }
      this.peak = peak;
    }
    return this.peak;
  }

  get(scX: number, scZ: number): number | undefined {
    const b = this.blocks.get(coordKey(shardOf(scX), shardOf(scZ)));
    if (!b) return undefined;
    const y = b.y[TopHeights.cell(scX, scZ)]!;
    return y === y ? y : undefined;
  }

  /** Records a roof height; ignored for a shard nothing retains. Returns the previous value. */
  set(scX: number, scZ: number, y: number): number | undefined {
    const b = this.blocks.get(coordKey(shardOf(scX), shardOf(scZ)));
    if (!b) return undefined;
    const i = TopHeights.cell(scX, scZ), prev = b.y[i]!;
    y = Math.fround(y); // as stored: the maxima must compare equal to the cells they came from
    b.y[i] = y;
    if (y >= b.max) {
      b.max = y;
      if (y > this.peak && !this.dirty) this.peak = y;
    } else if (prev === b.max) {
      b.stale = true; // the block's highest roof was lowered: recount lazily
      this.dirty = true;
    }
    return prev === prev ? prev : undefined;
  }

  /** A resident mesh of shard `(sx, sz)` appeared. */
  retain(sx: number, sz: number): void {
    const key = coordKey(sx, sz);
    const b = this.blocks.get(key);
    if (b) b.refs++;
    else this.blocks.set(key, { y: new Float32Array(SHARD_SPAN * SHARD_SPAN).fill(NO_HEIGHT), max: -Infinity, refs: 1, stale: false });
  }

  /** A resident mesh of shard `(sx, sz)` went away; the last one frees the shard's heights. */
  release(sx: number, sz: number): void {
    const key = coordKey(sx, sz);
    const b = this.blocks.get(key);
    if (!b || --b.refs > 0) return;
    this.blocks.delete(key);
    if (b.max >= this.peak) this.dirty = true;
  }

  clear(): void {
    this.blocks.clear();
    this.peak = -Infinity;
    this.dirty = false;
  }

  private static cell(scX: number, scZ: number): number {
    return (scZ - shardOf(scZ) * SHARD_SPAN) * SHARD_SPAN + (scX - shardOf(scX) * SHARD_SPAN);
  }
}

/** Superchunk coordinates bucketed in 16×16 cells so planning never scans the whole directory. */
class CoordIndex {
  private readonly buckets = new Map<string, number[]>();
  private readonly coords = new Set<string>();

  /** Bounds only grow (removals keep them): they merely clip the scanned range. */
  private minX = Infinity; private maxX = -Infinity;
  private minZ = Infinity; private maxZ = -Infinity;

  constructor(coords: readonly (readonly [number, number])[]) {
    for (const [x, z] of coords) this.add(x, z);
  }

  add(x: number, z: number): void {
    const coord = coordKey(x, z);
    if (this.coords.has(coord)) return;
    this.minX = Math.min(this.minX, x); this.maxX = Math.max(this.maxX, x);
    this.minZ = Math.min(this.minZ, z); this.maxZ = Math.max(this.maxZ, z);
    this.coords.add(coord);
    const k = `${Math.floor(x / BUCKET)}:${Math.floor(z / BUCKET)}`;
    let b = this.buckets.get(k);
    if (!b) this.buckets.set(k, b = []);
    b.push(x, z);
  }

  /** Replaces the coordinates of shard `(sx, sz)` (interleaved, all inside it) in place: only its 4×4 buckets change. */
  replaceShard(sx: number, sz: number, coords: Int32Array): void {
    const per = SHARD_SPAN / BUCKET;
    for (let bx = sx * per; bx < (sx + 1) * per; bx++) {
      for (let bz = sz * per; bz < (sz + 1) * per; bz++) {
        const k = `${bx}:${bz}`;
        const b = this.buckets.get(k);
        if (!b) continue;
        for (let i = 0; i < b.length; i += 2) this.coords.delete(coordKey(b[i]!, b[i + 1]!));
        this.buckets.delete(k);
      }
    }
    for (let i = 0; i < coords.length; i += 2) this.add(coords[i]!, coords[i + 1]!);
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
  /** Aborted on cancel: drops the mesh job while it still waits in the pool queue. */
  abort: AbortController;
}

/** `snapshot`: FrameData epoch the mesh was built from; older than a partial invalidation = stale. `sx`/`sz`: its shard. */
interface Resident { lod: number; bytes: number; used: number; snapshot: number; sx: number; sz: number }
interface Want { coord: string; scX: number; scZ: number; lod: number; priority: number }
interface Failure { lod: number; count: number; until: number }
/** A finished mesh waiting for an upload slot; `bytes`: its GPU size (`meshBytes`), also what it holds in the heap. */
interface Ready<T> { task: T; mesh: MeshResult; snapshot: number; bytes: number }

/** `group`: key of the span-16 group holding the tile (its own key for a span-16 tile). */
interface MacroWant { key: string; group: string; span: number; mx: number; mz: number; lod: number; priority: number }
interface MacroTask {
  key: string; span: number; mx: number; mz: number; lod: number; gen: number;
  stage: 'fetch' | 'mesh'; orphan: boolean; abort: AbortController;
}
/** A span-8 macro tile holding at least one superchunk of the directory. */
interface MacroTile { key: string; mx: number; mz: number }
const NO_KIDS: readonly MacroTile[] = [];

/**
 * Macro tiles (`span:mx:mz`) holding at least one superchunk of the directory. A span-16 group maps to its
 * existing span-8 children, so planning and display share one quadtree. Updated in place per shard.
 */
class MacroIndex {
  private readonly tiles = new Map<string, MacroTile[] | null>();
  /** Span-16 group range of the directory: planning never loops outside it (huge or far coordinates). Only grows. */
  readonly bounds = { a0: Infinity, a1: -Infinity, b0: Infinity, b1: -Infinity };

  has(key: string): boolean {
    return this.tiles.has(key);
  }

  get(key: string): MacroTile[] | null | undefined {
    return this.tiles.get(key);
  }

  add(x: number, z: number): void {
    const key = macroKeyOf(8, x, z);
    if (this.tiles.has(key)) return;
    this.tiles.set(key, null);
    const tile = { key, mx: Math.floor(x / 8), mz: Math.floor(z / 8) };
    const a = Math.floor(x / 16), b = Math.floor(z / 16), group = `16:${a}:${b}`;
    const kids = this.tiles.get(group);
    if (kids) {
      kids.push(tile);
      return;
    }
    this.tiles.set(group, [tile]);
    const bounds = this.bounds;
    bounds.a0 = Math.min(bounds.a0, a); bounds.a1 = Math.max(bounds.a1, a);
    bounds.b0 = Math.min(bounds.b0, b); bounds.b1 = Math.max(bounds.b1, b);
  }

  /** Replaces the tiles of shard `(sx, sz)` (its 4×4 span-16 groups and their children) in place. */
  replaceShard(sx: number, sz: number, coords: Int32Array): void {
    const per = SHARD_SPAN / 16;
    for (let a = sx * per; a < (sx + 1) * per; a++) {
      for (let b = sz * per; b < (sz + 1) * per; b++) {
        const group = `16:${a}:${b}`;
        const kids = this.tiles.get(group);
        if (!kids) continue;
        for (const t of kids) this.tiles.delete(t.key);
        this.tiles.delete(group);
      }
    }
    for (let i = 0; i < coords.length; i += 2) this.add(coords[i]!, coords[i + 1]!);
  }
}

const toError = (e: unknown): Error => e instanceof Error ? e : new Error(String(e));
/** GPU index bytes per blended quad: only translucent layers own a (sortable) index buffer, 6 × uint32 a quad. */
export const TRANSLUCENT_INDEX_BYTES = 24;
/** GPU memory a mesh occupies once uploaded: its vertex buffers plus the index buffer of its translucent layer. */
export const meshBytes = (m: MeshResult): number =>
  m.solid.vertices.byteLength + m.cutout.vertices.byteLength + m.translucent.vertices.byteLength +
  m.translucent.quads * TRANSLUCENT_INDEX_BYTES;

/** Finished meshes waiting for an upload slot, in upload order, with their total size. */
class ReadyQueue<T extends { lod: number }> {
  private readonly map = new Map<string, Ready<T>>();
  /** Bytes of the queued meshes. */
  bytes = 0;

  get size(): number {
    return this.map.size;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  keys(): IterableIterator<string> {
    return this.map.keys();
  }

  /** Live iteration: entries may be deleted while it runs. */
  entries(): IterableIterator<[string, Ready<T>]> {
    return this.map.entries();
  }

  set(key: string, ready: Ready<T>): void {
    this.delete(key);
    this.map.set(key, ready);
    this.bytes += ready.bytes;
  }

  delete(key: string): boolean {
    const r = this.map.get(key);
    if (!r) return false;
    this.map.delete(key);
    this.bytes -= r.bytes;
    return true;
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }

  /** Drops queued meshes no longer wanted at their LOD and orders the rest by the new priorities. */
  replan(wants: ReadonlyMap<string, { lod: number; priority: number }>): void {
    if (this.map.size === 0) return;
    const keep = [...this.map].filter(([k, r]) => wants.get(k)?.lod === r.task.lod)
      .sort(([a], [b]) => wants.get(a)!.priority - wants.get(b)!.priority);
    this.clear();
    for (const [k, r] of keep) this.set(k, r);
  }
}

let nextStreamId = 1;

export class WorldStream {
  /** Renderer keys of resident meshes inside the current candidate set. */
  readonly visible = new Set<string>();

  private readonly prefix: string;
  private readonly unsubscribe: () => void;
  private readonly viewDistance: number;
  private readonly maxRadius: number;
  private budget: number;
  private readonly maxTasks: number;
  private readonly interval: number;
  private readonly lodRanges: readonly number[];
  private readonly uploadCap: number;
  /** Infinity with an explicit `uploadsPerFrame` (count only). */
  private readonly uploadBudget: number;
  private readonly clock: () => number;
  /** Finished meshes waiting for an upload slot, nearest first since the last plan. */
  private readonly finished = new ReadyQueue<Task>();
  private uploads = 0;
  /** Time spent uploading since the last `update`. */
  private uploadMs = 0;
  /** Smoothed horizontal focus motion (blocks/ms) and the resulting lookahead offset. */
  private readonly motion = { x: NaN, z: NaN, t: 0, movedAt: 0, vx: 0, vz: 0 };
  private readonly lead: [number, number] = [0, 0];
  private readonly focusScratch: [number, number, number] = [0, 0, 0];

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
  /** The single in-flight palette recovery shared by every job that failed on an unknown id. */
  private paletteRefresh: Promise<void> | null = null;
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

  private detailRanges: readonly number[];
  private maxDetail: number;
  private macroLodRanges: readonly number[];
  private macroViewDistance: number;
  private macroMaxRadius: number;
  private readonly maxMacroTasks: number;
  private macroBudget: number;
  /** 2D-only heights (`setPaused`): nothing new is fetched and running work was cancelled. */
  private paused = false;
  /** Set once `/macro` turned out unavailable: the detail layer alone streams every LOD from then on. */
  private macroOff = false;
  private macroIndex: MacroIndex | null = null;
  private macroWants = new Map<string, MacroWant>();
  private macroQueue: MacroWant[] = [];
  private macroHead = 0;
  private readonly macroTasks = new Map<string, MacroTask>();
  private macroOrphans = 0;
  private readonly macroResidents = new Map<string, Resident>();
  private macroBytes = 0;
  private readonly macroFinished = new ReadyQueue<MacroTask>();
  private readonly macroFailures = new Map<string, Failure>();
  private readonly macroSince = new Map<string, number>();
  /** Macro keys currently in `visible`. */
  private readonly macroShown = new Set<string>();
  /** Known top Y per superchunk (learned from loaded macro & detail meshes) so tall/high builds switch to LOD0 near their roofs. */
  private readonly topHeights = new TopHeights();
  private readyBudget: number;
  /** Replaced meshes the renderer may still hold while they cross-fade out (estimate), oldest first. */
  private readonly retiring: { bytes: number; until: number; macro: boolean }[] = [];
  private retiringDetail = 0;
  private retiringMacro = 0;
  /** Bytes of the meshes the last plan wanted or displayed, per layer. */
  private pinnedDetail = 0;
  private pinnedMacro = 0;
  /** Detail refinement kept under memory pressure (superchunk cap, or the LOD ranges of the fallback mode). */
  private readonly detailGovernor = new MemoryGovernor(DETAIL_PRESSURE_SCALES);
  private readonly rangeGovernor = new MemoryGovernor(RANGE_PRESSURE_SCALES, 2);
  /** Fine-LOD macro rings kept under memory pressure (bytes grow with the ring area). */
  private readonly macroGovernor = new MemoryGovernor(RANGE_PRESSURE_SCALES, 2);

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
    if (options.uploadsPerFrame !== undefined) {
      this.uploadCap = Math.max(1, options.uploadsPerFrame);
      this.uploadBudget = Infinity;
    } else {
      this.uploadCap = MAX_UPLOADS_PER_FRAME;
      this.uploadBudget = Math.max(0, options.uploadBudgetMs ?? UPLOAD_BUDGET_MS);
    }
    this.clock = options.clock ?? (() => performance.now());
    this.detailRanges = options.detailRanges ?? DETAIL_RANGES;
    this.maxDetail = options.maxDetail ?? MAX_DETAIL;
    this.macroLodRanges = options.macroLodRanges ?? MACRO_LOD_RANGES;
    this.macroViewDistance = options.macroViewDistance ?? MACRO_VIEW_DISTANCE;
    this.macroMaxRadius = options.macroMaxRadius ?? MACRO_MAX_RADIUS;
    this.maxMacroTasks = options.maxMacroTasks ?? MAX_MACRO_TASKS;
    this.macroBudget = options.macroBudgetBytes ?? MACRO_BUDGET_BYTES;
    this.readyBudget = Math.max(0, options.readyBudgetBytes ?? READY_BUDGET_BYTES);
    const offChange = client.onChange(this.handleChange);
    const offInvalidate = client.onInvalidate(this.handleInvalidate);
    this.unsubscribe = () => { offChange(); offInvalidate(); };
    // The client may already be open (no 'open' event will follow) or still idle/opening.
    if (client.state === 'ready' && client.palette && (client.header || client.sharded)) {
      this.base = client.snapshot;
      this.adopt(client.snapshot);
    }
  }

  /** Updates live LOD ranges and memory budgets (e.g. quality switch) and triggers an immediate replan. */
  setOptions(options: Partial<WorldStreamOptions>): void {
    if (options.budgetBytes !== undefined) this.budget = options.budgetBytes;
    if (options.detailRanges !== undefined) this.detailRanges = options.detailRanges;
    if (options.maxDetail !== undefined) this.maxDetail = options.maxDetail;
    if (options.macroLodRanges !== undefined) this.macroLodRanges = options.macroLodRanges;
    if (options.macroViewDistance !== undefined) this.macroViewDistance = options.macroViewDistance;
    if (options.macroMaxRadius !== undefined) this.macroMaxRadius = options.macroMaxRadius;
    if (options.macroBudgetBytes !== undefined) this.macroBudget = options.macroBudgetBytes;
    if (options.readyBudgetBytes !== undefined) this.readyBudget = Math.max(0, options.readyBudgetBytes);
    this.dirty = true;
    this.evict();
    this.evictMacro();
  }

  /**
   * Pauses streaming while only the 2D overview is drawn: running fetches are cancelled, no queued work starts (also
   * not from a task finishing later) and no shard coordinates are requested. Resident meshes stay for the way down.
   */
  setPaused(paused: boolean): void {
    if (paused === this.paused || this.disposed) return;
    this.paused = paused;
    if (!paused) { this.dirty = true; return; }
    for (const t of [...this.tasks.values()]) this.cancel(t);
    for (const t of [...this.macroTasks.values()]) this.cancelMacro(t);
    if (this.client.sharded) this.client.planShards([], this.now);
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
    return this.hudStats.macro;
  }

  /** LOD0 / LOD1 superchunks on screen (HUD «精细»). */
  get detailCount(): number {
    return this.hudStats.detail;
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

  /**
   * Memory guard state (diagnostics, tests): bytes of the queued uploads and of the meshes assumed to be fading
   * out, live roof-height shards and their peak, and the governor levels (0 = nothing deferred).
   */
  get memoryStats(): {
    readyBytes: number; retiringBytes: number; heightShards: number; maxTopY: number;
    detailLevel: number; rangeLevel: number; macroLevel: number; pinnedDetail: number; pinnedMacro: number;
  } {
    return {
      readyBytes: this.finished.bytes + this.macroFinished.bytes, retiringBytes: this.retiringDetail + this.retiringMacro,
      heightShards: this.topHeights.size, maxTopY: this.topHeights.max,
      detailLevel: this.detailGovernor.level, rangeLevel: this.rangeGovernor.level, macroLevel: this.macroGovernor.level,
      pinnedDetail: this.pinnedDetail, pinnedMacro: this.pinnedMacro,
    };
  }

  /** A mesh replaced while visible: the renderer keeps the old one for the cross-fade, so it still counts. */
  private retire(bytes: number, macro: boolean): void {
    if (!(bytes > 0)) return;
    this.retiring.push({ bytes, until: this.now + RETIRE_ESTIMATE_MS, macro });
    if (macro) this.retiringMacro += bytes; else this.retiringDetail += bytes;
  }

  private expireRetiring(now: number): void {
    const list = this.retiring;
    let n = 0;
    while (n < list.length && list[n]!.until <= now) {
      const r = list[n++]!;
      if (r.macro) this.retiringMacro -= r.bytes; else this.retiringDetail -= r.bytes;
    }
    if (n) list.splice(0, n);
  }

  private clearRetiring(): void {
    this.retiring.length = 0;
    this.retiringDetail = this.retiringMacro = 0;
  }

  /** Feeds the governors with what the last plan pinned; a changed level replans. */
  private govern(now: number, macro: boolean): void {
    const ratio = (pinned: number, queued: number, retiring: number, budget: number) => budget > 0 ? (pinned + queued + retiring) / budget : 0;
    const detail = ratio(this.pinnedDetail, this.finished.bytes, this.retiringDetail, this.budget);
    // With macro tiles underneath, far detail can simply wait; without them only coarser LODs keep the ground covered.
    let changed = macro ? this.detailGovernor.update(detail, now) : this.rangeGovernor.update(detail, now);
    if (macro && this.macroGovernor.update(ratio(this.pinnedMacro, this.macroFinished.bytes, this.retiringMacro, this.macroBudget), now)) changed = true;
    if (changed) this.dirty = true;
  }

  private scaled(ranges: readonly number[], governor: MemoryGovernor): readonly number[] {
    const k = governor.scale;
    return k === 1 ? ranges : ranges.map(r => r * k);
  }

  /**
   * Current velocity lookahead offset `[dx, dz]` in blocks (zero at rest or right after a jump). A live view,
   * updated in place by every `update`: copy it to keep a value across frames.
   */
  get lookahead(): readonly [number, number] {
    return this.lead;
  }

  /** Smooths the horizontal focus velocity into a capped lead; teleports, long gaps and rest reset it. */
  private track(camera: Camera, now: number): void {
    // Runs every frame: the focus goes into a scratch vector and the lead is updated in place.
    const f = camera.focus(this.focusScratch), m = this.motion;
    const x = f[0], z = f[2];
    const dt = now - m.t;
    if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(m.x) || dt < 0 || dt > 1000) {
      m.x = x; m.z = z; m.t = now; m.movedAt = now; m.vx = 0; m.vz = 0;
      this.lead[0] = 0; this.lead[1] = 0;
      return;
    }
    if (dt === 0) return;
    const dx = x - m.x, dz = z - m.z, dist = Math.hypot(dx, dz);
    m.x = x; m.z = z; m.t = now;
    if (dist > LOOKAHEAD_JUMP) {
      m.vx = 0; m.vz = 0; m.movedAt = now;
    } else if (dist < 1e-3) {
      if (now - m.movedAt >= STILL_MS) { m.vx = 0; m.vz = 0; }
    } else {
      m.movedAt = now;
      const a = 1 - Math.exp(-dt / VELOCITY_SMOOTH_MS);
      m.vx += (dx / dt - m.vx) * a;
      m.vz += (dz / dt - m.vz) * a;
    }
    let lx = m.vx * LOOKAHEAD_MS, lz = m.vz * LOOKAHEAD_MS;
    const len = Math.hypot(lx, lz);
    if (len < 1) lx = lz = 0;
    else if (len > LOOKAHEAD_MAX) { lx *= LOOKAHEAD_MAX / len; lz *= LOOKAHEAD_MAX / len; }
    this.lead[0] = lx; this.lead[1] = lz;
  }

  /**
   * Leans the priorities of squares ahead of the motion forward (discount up to `LEAD_BIAS` × alignment × lead
   * strength). Squares within `LOOKAHEAD_PROTECT` of `(ox, oz)` keep theirs, and no leaned square drops below the
   * least urgent of them: the view centre always loads first.
   */
  private applyLead<T extends { priority: number }>(items: Iterable<T>, rect: (w: T) => readonly [number, number, number],
    ox: number, oz: number): void {
    const [lx, lz] = this.lead;
    const len = Math.hypot(lx, lz);
    if (len < 1) return;
    const strength = LEAD_BIAS * Math.min(1, len / LOOKAHEAD_MAX);
    const ahead: [T, number][] = [];
    let floor = -Infinity;
    for (const w of items) {
      const [x0, z0, size] = rect(w);
      if (rectDistance(ox, oz, 0, x0, z0, size) <= LOOKAHEAD_PROTECT) {
        if (w.priority > floor) floor = w.priority;
        continue;
      }
      const tx = x0 + size / 2 - ox, tz = z0 + size / 2 - oz;
      const dot = (tx * lx + tz * lz) / (Math.hypot(tx, tz) * len);
      if (dot > 0) ahead.push([w, w.priority * (1 - strength * dot)]);
    }
    const above = floor === -Infinity ? -Infinity : floor + Math.abs(floor) * 1e-9 + 1e-9;
    for (const [w, p] of ahead) if (w.priority > above) w.priority = Math.max(p, above);
  }

  /**
   * A worker refused these very bytes (CRC, Zstd, format; not a cancel, a pool/worker failure or an id the shared
   * palette does not know yet): never replay a cached bad copy.
   */
  private forgetRefused(data: FrameData | MacroData, e: unknown): void {
    if (!(e instanceof MeshJobError) || !e.dataError || this.paletteMismatch(e)) return;
    const c = this.client as Partial<Pick<VmapClient, 'forget'>>;
    if (typeof c.forget === 'function') c.forget.call(this.client, data);
  }

  /** Room left in this frame's upload budget (the first upload of a frame always fits). */
  private canUpload(): boolean {
    return this.uploads < this.uploadCap && (this.uploads === 0 || this.uploadMs < this.uploadBudget);
  }

  private timedUpload(install: () => void): void {
    const t0 = this.uploadBudget === Infinity ? 0 : this.clock();
    this.uploads++;
    try {
      install();
    } finally {
      if (this.uploadBudget !== Infinity) this.uploadMs += this.clock() - t0;
    }
  }

  /** Sharded worlds have no VMAP header; plain clients (and test doubles) only expose the header's. */
  private clientDimension(): number {
    return this.client.sharded ? this.client.dimension : this.client.header?.dimension ?? -1;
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
    this.uploadMs = 0;
    if (this.retiring.length) this.expireRetiring(now);
    this.track(camera, now);
    // Replan before uploading: a view change drops the queued meshes it no longer wants and reorders the rest.
    if ((this.dirty || now - this.lastPlan >= this.interval) && this.ready()) {
      this.dirty = false;
      this.lastPlan = now;
      this.plan(camera, now);
    }
    this.drainReady();
  }

  /** Call after `renderer.loadResources` / `pool.setResources`: the renderer dropped every chunk. */
  resourcesChanged(): void {
    if (this.disposed) return;
    this.invalidateAll();
    this.base = Math.max(this.base, this.snapshot);
  }

  dispose(): void {
    if (this.disposed) return;
    this.invalidateAll();
    this.disposed = true;
    this.unsubscribe();
    this.index = null;
    this.macroIndex = null;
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
    const dimension = this.clientDimension();
    if (c.kind === 'partial' && this.index && this.snapshot >= 0 && dimension === this.dimension && this.client.sharded) {
      // Sharded: one shard (re)loaded, evicted or removed, or (without `shard`) an append-only palette extension.
      this.snapshot = c.snapshot;
      this.installPalette();
      if (c.shard) this.applyShard(c.shard.x, c.shard.z);
    } else if (c.kind === 'partial' && this.index && this.snapshot >= 0 && dimension === this.dimension) {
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
    this.dimension = this.clientDimension();
    const coords = this.client.superChunks();
    this.index = new CoordIndex(coords);
    const macro = new MacroIndex();
    for (const [x, z] of coords) macro.add(x, z);
    this.macroIndex = macro;
    this.installPalette();
    this.dirty = true;
  }

  /**
   * Shard `(sx, sz)` was (re)loaded, evicted or removed, which invalidates everything inside it: both indexes are
   * patched in place, its work is cancelled, its displayed meshes are marked stale (they stay on screen until
   * replaced) and coordinates that left it drop at once. Nothing outside the shard is touched.
   */
  private applyShard(sx: number, sz: number): void {
    const index = this.index!, macroIndex = this.macroIndex!;
    const coords = this.client.shardCoords(sx, sz) ?? NO_COORDS;
    index.replaceShard(sx, sz, coords);
    macroIndex.replaceShard(sx, sz, coords);
    const inside = (scX: number, scZ: number) => shardOf(scX) === sx && shardOf(scZ) === sz;
    const detail = (coord: string) => {
      const [x, z] = coord.split(':').map(Number) as [number, number];
      return inside(x, z);
    };
    // A macro tile never straddles shards: 64 is a multiple of both spans.
    const macro = (key: string) => {
      const [span, mx, mz] = key.split(':').map(Number) as [number, number, number];
      return inside(mx * span, mz * span);
    };
    for (const t of this.tasks.values()) if (inside(t.scX, t.scZ)) this.cancel(t);
    for (const k of this.finished.keys()) if (detail(k)) this.finished.delete(k);
    for (const k of this.failures.keys()) if (detail(k)) this.failures.delete(k);
    for (const [k, r] of this.residents) {
      if (!detail(k)) continue;
      if (index.has(k)) r.snapshot = -Infinity;
      else this.drop(k);
    }
    for (const t of this.macroTasks.values()) if (inside(t.mx * t.span, t.mz * t.span)) this.cancelMacro(t);
    for (const k of this.macroFinished.keys()) if (macro(k)) this.macroFinished.delete(k);
    for (const k of this.macroFailures.keys()) if (macro(k)) this.macroFailures.delete(k);
    for (const [k, r] of this.macroResidents) {
      if (!macro(k)) continue;
      if (macroIndex.has(k)) r.snapshot = -Infinity;
      else this.dropMacro(k);
    }
    this.showMacro();
    this.dirty = true;
  }

  private installPalette(): void {
    const pal = this.client.palette;
    if (!pal) return;
    // Sharded worlds share one append-only palette keyed by its ETag: shard changes never resend it.
    const tag = this.client.sharded ? this.client.paletteEtag : this.snapshot;
    const key = `${this.prefix}palette:${tag}`;
    if (key === this.paletteKey) return;
    this.pool.setPalette(key, pal.blockStates, pal.biomes);
    // Workers process messages in order (jobs already posted with the old key finish first), and the pool keeps a
    // dropped palette alive for the jobs it still queues on the main thread.
    if (this.paletteKey) this.pool.dropPalette(this.paletteKey);
    this.paletteKey = key;
  }

  /** A worker rejected a frame for an id the installed (append-only) shared palette does not know yet. */
  private paletteMismatch(e: unknown): boolean {
    return this.client.sharded && e instanceof Error && PALETTE_RANGE.test(e.message);
  }

  /**
   * Waits until a newer palette than `usedKey` may be installed: refreshes it from the server (single flight shared by
   * every failing job) unless it was replaced meanwhile. The client announces the new palette with a change event.
   */
  private async recoverPalette(usedKey: string): Promise<void> {
    if (this.paletteKey !== usedKey) return;
    this.paletteRefresh ??= this.client.refreshPalette().finally(() => { this.paletteRefresh = null; });
    await this.paletteRefresh;
  }

  /** Sharded clients bump the snapshot for every shard change: there the stream never pins it. */
  private ready(): boolean {
    return !this.disposed && this.index !== null && this.paletteKey !== null &&
      (this.client.sharded || this.snapshot === this.client.snapshot) && this.client.state === 'ready';
  }

  /** Stops all in-flight fetches/uploads and resets queues while keeping resident meshes visible on screen. */
  private softInvalidate(): void {
    this.gen++;
    for (const t of [...this.tasks.values()]) this.cancel(t);
    this.finished.clear();
    this.since.clear();
    this.failures.clear();
    this.wants = new Map();
    this.queue = [];
    this.head = 0;
    this.stopMacro();
    this.dirty = true;
  }

  private invalidateAll(): void {
    this.softInvalidate();
    for (const c of [...this.residents.keys()]) this.drop(c);
    this.clearMacro();
    this.visible.clear();
    this.topHeights.clear();
    this.clearRetiring();
    this.pinnedDetail = this.pinnedMacro = 0;
    this.detailGovernor.reset();
    this.rangeGovernor.reset();
    this.macroGovernor.reset();
  }

  /** Cancels macro work and forgets its queues, wants and backoffs; resident tiles stay. */
  private stopMacro(): void {
    for (const t of [...this.macroTasks.values()]) this.cancelMacro(t);
    this.macroFinished.clear();
    this.macroSince.clear();
    this.macroFailures.clear();
    this.macroWants = new Map();
    this.macroQueue = [];
    this.macroHead = 0;
  }

  /** Cancels and evicts the whole macro layer (full invalidation, or `/macro` unavailable). */
  private clearMacro(): void {
    this.stopMacro();
    for (const k of [...this.macroResidents.keys()]) this.dropMacro(k); // also leaves `macroShown` / `visible`
  }

  private plan(camera: Camera, now: number): void {
    const { eye, focus, fwd, refY, height, fl } = viewOf(camera);
    const cx = focus[0], cz = focus[2];
    const isFly = camera.mode === 'fly';
    // Anchor the detail circle on what the user is looking at (the screen-centre focus in orbit/top-down,
    // or just ahead of the lens in fly mode) rather than directly beneath the eye behind the view.
    const dcx = isFly ? eye[0] + (fl > 1e-6 ? (fwd[0] / fl) * Math.min(height, 128) : 0) : cx;
    const dcz = isFly ? eye[2] + (fl > 1e-6 ? (fwd[2] / fl) * Math.min(height, 128) : 0) : cz;
    const peakY = Math.max(refY, this.topHeights.max);
    const minTopH = Math.max(0, eye[1] - peakY);
    const prev = this.wants;
    const wants = new Map<string, Want>();
    /** Distance discounted for squares straight ahead of the camera. */
    const priorityOf = (x0: number, z0: number, size: number, d: number) => forwardPriority(eye, fwd, fl, x0, z0, size, d);
    const macro = this.macroActive;
    // Lazy shards first: synchronous shard changes (e.g. evictions) then land in the indexes read below.
    if (this.client.sharded) this.requestShards(dcx, dcz, cx, cz, height, minTopH, macro, now);
    if (macro) {
      // Detail centred on the viewed focus: LOD0 / LOD1 superchunks, capped, centre-outward first.
      // Vertical distance is measured to each superchunk's real roof height (not fixed ground Y),
      // so 300–640-block towers and sky builds switch to LOD0 as soon as the lens approaches their top.
      const bands = this.detailRanges.length;
      const reach = this.detailRanges[bands - 1]! * (1 + LOD_HYSTERESIS);
      const near: Want[] = [];
      if (minTopH < reach) {
        const hr = Math.sqrt(reach * reach - minTopH * minTopH);
        const fx = fl > 0.2 ? fwd[0] / fl : 0, fz = fl > 0.2 ? fwd[2] / fl : 0;
        this.index!.forEach(
          Math.floor((dcx - hr) / SUPER_CHUNK), Math.floor((dcx + hr) / SUPER_CHUNK),
          Math.floor((dcz - hr) / SUPER_CHUNK), Math.floor((dcz + hr) / SUPER_CHUNK),
          (scX, scZ) => {
            // Skip superchunks strictly behind the camera in tilted views so off-screen areas never steal detail slots.
            if (fl > 0.2) {
              const ahead = (scX * SUPER_CHUNK + SUPER_CHUNK / 2 - eye[0]) * fx + (scZ * SUPER_CHUNK + SUPER_CHUNK / 2 - eye[2]) * fz;
              if (ahead < -SUPER_CHUNK) return;
            }
            const coord = coordKey(scX, scZ);
            const was = prev.get(coord);
            const resident = this.residents.get(coord);
            const topY = Math.max(refY, this.topHeights.get(scX, scZ) ?? refY);
            const topH = Math.max(0, eye[1] - topY);
            const focusD = superChunkDistance(dcx, dcz, topH, scX, scZ);
            const d = isFly ? focusD : Math.max(focusD, superChunkDistance(eye[0], eye[2], topH, scX, scZ) * 0.55);
            const lod = pickLod(d, was?.lod ?? (resident && resident.lod < bands ? resident.lod : undefined), this.detailRanges);
            if (lod >= bands) return;
            near.push({ coord, scX, scZ, lod, priority: d });
          },
        );
      }
      // Under memory pressure the cap shrinks: the farthest superchunks wait, shown by the macro tile under them.
      const cap = this.detailGovernor.level === 0 ? this.maxDetail
        : Math.min(this.maxDetail, Math.max(MIN_PRESSURE_DETAIL, Math.round(this.maxDetail * this.detailGovernor.scale)));
      if (near.length > cap) {
        // Sticky cap on the plain view priority: superchunks already wanted keep their place against equally
        // close newcomers (residency must not reorder the cap, or loaded and missing ones would swap forever).
        const rank = (w: Want) => w.priority * (prev.has(w.coord) ? 0.8 : 1);
        near.sort((a, b) => rank(a) - rank(b));
        near.length = cap;
      }
      for (const w of near) {
        if (!this.residents.has(w.coord)) w.priority *= 0.5; // fill holes before refining
        wants.set(w.coord, w);
      }
    } else {
      const radius = Math.min(this.maxRadius, this.viewDistance + height);
      const outer = radius * (1 + RADIUS_HYSTERESIS);
      // No macro base here: under memory pressure the same ground is covered by coarser LODs sooner.
      const lodRanges = this.scaled(this.lodRanges, this.rangeGovernor);
      this.index!.forEach(
        Math.floor((cx - outer) / SUPER_CHUNK), Math.floor((cx + outer) / SUPER_CHUNK),
        Math.floor((cz - outer) / SUPER_CHUNK), Math.floor((cz + outer) / SUPER_CHUNK),
        (scX, scZ) => {
          const coord = coordKey(scX, scZ);
          const was = prev.get(coord);
          if (superChunkDistance(cx, cz, 0, scX, scZ) > (was ? outer : radius)) return;
          const resident = this.residents.get(coord);
          const d = superChunkDistance(eye[0], eye[2], height, scX, scZ);
          const lod = pickLod(d, was?.lod ?? resident?.lod, lodRanges);
          let priority = priorityOf(scX * SUPER_CHUNK, scZ * SUPER_CHUNK, SUPER_CHUNK, d);
          if (!resident) priority *= 0.5; // fill holes before refining
          wants.set(coord, { coord, scX, scZ, lod, priority });
        },
      );
    }
    // Lookahead only reorders loading: the wanted set (and its sticky cap) never depends on the motion.
    this.applyLead(wants.values(), w => [w.scX * SUPER_CHUNK, w.scZ * SUPER_CHUNK, SUPER_CHUNK], macro ? dcx : cx, macro ? dcz : cz);
    this.wants = wants;
    for (const task of [...this.tasks.values()]) {
      const w = wants.get(task.coord);
      if (!w || w.lod !== task.lod) this.cancel(task);
      else if (task.stage === 'fetch') this.client.setPriority(task.lod, task.scX, task.scZ, w.priority);
    }
    this.finished.replan(wants);
    this.visible.clear();
    let pinned = 0;
    for (const coord of wants.keys()) {
      const r = this.residents.get(coord);
      if (!r) continue;
      r.used = now;
      pinned += r.bytes;
      this.visible.add(this.prefix + coord);
    }
    this.pinnedDetail = pinned;
    this.queue.length = 0;
    for (const w of wants.values()) if (this.startable(w)) this.queue.push(w);
    this.queue.sort((a, b) => a.priority - b.priority);
    this.head = 0;
    this.evict();
    if (macro) this.planMacro(eye, cx, cz, height, priorityOf, now);
    else {
      if (this.macroResidents.size || this.macroTasks.size || this.macroWants.size) this.clearMacro();
      this.pinnedMacro = 0;
    }
    this.govern(now, macro);
    this.pump();
    this.pumpMacro();
  }

  /**
   * Tells a lazy sharded client which areas to keep loaded: the detail circle around the viewed focus (first)
   * and the macro circle around the focus (or the fallback candidate circle).
   */
  private requestShards(
    dcx: number, dcz: number, cx: number, cz: number, height: number, detailBase: number, macro: boolean, now: number,
  ): void {
    const views: ShardView[] = [];
    if (macro) {
      const reach = this.detailRanges[this.detailRanges.length - 1]! * (1 + LOD_HYSTERESIS);
      if (detailBase < reach) views.push({ x: dcx, z: dcz, radius: Math.sqrt(reach * reach - detailBase * detailBase) });
      views.push({ x: cx, z: cz, radius: Math.min(this.macroMaxRadius, this.macroViewDistance + 2 * height) * (1 + RADIUS_HYSTERESIS) });
    } else {
      views.push({ x: cx, z: cz, radius: Math.min(this.maxRadius, this.viewDistance + height) * (1 + RADIUS_HYSTERESIS) });
    }
    this.client.planShards(views, now);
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
    // Under memory pressure the fine rings shrink: the same ground is asked for at a coarser LOD.
    const [lod1, lod2, lod3] = macroBands(this.scaled(this.macroLodRanges, this.macroGovernor));
    // Intersect with the directory first: a far-away focus (e.g. a marker at 1e300) must not spin forever.
    const mb = idx.bounds;
    const a0 = Math.max(mb.a0, Math.floor((cx - outer) / MACRO_GROUP)), a1 = Math.min(mb.a1, Math.floor((cx + outer) / MACRO_GROUP));
    const b0 = Math.max(mb.b0, Math.floor((cz - outer) / MACRO_GROUP)), b1 = Math.min(mb.b1, Math.floor((cz + outer) / MACRO_GROUP));
    const want = (key: string, group: string, span: number, mx: number, mz: number, lod: number, d: number) => {
      const size = span * SUPER_CHUNK;
      let priority = priorityOf(mx * size, mz * size, size, d);
      if (!this.macroResidents.has(key)) priority *= 0.5;
      wants.set(key, { key, group, span, mx, mz, lod, priority });
    };
    for (let a = a0; a <= a1; a++) {
      for (let b = b0; b <= b1; b++) {
        const group = `16:${a}:${b}`;
        const kids = idx.get(group);
        if (!kids) continue;
        const wasCoarse = prev.has(group);
        const wasFine = kids.some(t => prev.has(t.key));
        if (rectDistance(cx, cz, 0, a * MACRO_GROUP, b * MACRO_GROUP, MACRO_GROUP) > (wasCoarse || wasFine ? outer : radius)) continue;
        const d16 = rectDistance(eye[0]!, eye[2]!, height, a * MACRO_GROUP, b * MACRO_GROUP, MACRO_GROUP);
        const coarse = d16 > lod3 * (wasCoarse ? 1 - LOD_HYSTERESIS : wasFine ? 1 + LOD_HYSTERESIS : 1);
        if (coarse) {
          want(group, group, 16, a, b, 4, d16);
          continue;
        }
        for (const t of kids) {
          const d8 = rectDistance(eye[0]!, eye[2]!, height, t.mx * MACRO_TILE, t.mz * MACRO_TILE, MACRO_TILE);
          const cur = prev.get(t.key)?.lod ?? this.macroResidents.get(t.key)?.lod;
          want(t.key, group, 8, t.mx, t.mz, macroFineLod(d8, cur, lod1, lod2), d8);
        }
      }
    }
    this.applyLead(wants.values(), w => {
      const size = w.span * SUPER_CHUNK;
      return [w.mx * size, w.mz * size, size];
    }, cx, cz);
    this.macroWants = wants;
    for (const task of [...this.macroTasks.values()]) {
      const w = wants.get(task.key);
      if (!w || w.lod !== task.lod) this.cancelMacro(task);
    }
    this.macroFinished.replan(wants);
    this.macroQueue.length = 0;
    for (const w of wants.values()) if (this.startableMacro(w)) this.macroQueue.push(w);
    this.macroQueue.sort((a, b) => a.priority - b.priority);
    this.macroHead = 0;
    this.showMacro(now);
    this.evictMacro();
    let pinned = 0;
    for (const [k, r] of this.macroResidents) if (wants.has(k) || this.macroShown.has(k)) pinned += r.bytes;
    this.pinnedMacro = pinned;
  }

  /**
   * Which macro meshes to display, per wanted span-16 group: a wanted tile when resident; else whatever covers
   * the group without overlapping (the old coarse parent until ALL its finer children are resident, or the
   * resident children while the wanted coarse parent loads). Never trades an up-to-date complete cover for a
   * stale one: a tile invalidated by map_updated only stays on screen while nothing current covers its area.
   */
  private showMacro(now = this.now): void {
    for (const k of this.macroShown) this.visible.delete(this.prefix + 'm' + k);
    this.macroShown.clear();
    const idx = this.macroIndex, residents = this.macroResidents;
    if (!idx) return;
    /** Resident and not older than a partial invalidation of its tile. */
    const valid = (k: string) => (residents.get(k)?.snapshot ?? -Infinity) >= (this.macroSince.get(k) ?? this.base);
    const show = (k: string) => {
      const r = residents.get(k);
      if (!r) return;
      r.used = now;
      this.macroShown.add(k);
      this.visible.add(this.prefix + 'm' + k);
    };
    let last = '';
    for (const w of this.macroWants.values()) {
      // planMacro inserts the wants of a group contiguously: visit each group once.
      if (w.group === last) continue;
      last = w.group;
      const p = w.group, kids = idx.get(p) ?? NO_KIDS;
      const complete = kids.length > 0 && kids.every(t => residents.has(t.key));
      const current = complete && kids.every(t => valid(t.key));
      const parent = residents.has(p) && (w.span === 16 ? valid(p) || !current : !current && (valid(p) || !complete));
      if (parent) show(p);
      else for (const t of kids) show(t.key);
    }
  }

  /** Something left to start for `w`: not fresh at its LOD, not running or awaiting upload, not backing off. */
  private startableMacro(w: MacroWant): boolean {
    const k = w.key;
    return !this.macroTasks.has(k) && !this.macroFinished.has(k) &&
      !this.isFresh(this.macroResidents.get(k), w.lod, this.macroSince.get(k)) && !this.isBackedOff(this.macroFailures.get(k), w.lod);
  }

  private pumpMacro(): void {
    if (!this.ready() || !this.macroActive || this.paused) return;
    while (this.macroTasks.size + this.macroOrphans < this.maxMacroTasks &&
        this.macroFinished.size + this.macroTasks.size < this.maxMacroTasks * 2 &&
        this.roomFor(this.macroFinished) && this.macroHead < this.macroQueue.length) {
      const w = this.macroQueue[this.macroHead++]!;
      if (this.macroWants.get(w.key) !== w || !this.startableMacro(w)) continue;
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
    if (task.stage === 'mesh' && !task.orphan) {
      task.orphan = true;
      this.macroOrphans++;
    }
    // Stops the fetch, or drops the mesh job while it still waits in the pool queue (its rejection frees the
    // orphan slot on the next microtask instead of after a whole worker job).
    task.abort.abort();
  }

  private currentMacro(task: MacroTask, snapshot: number | null): boolean {
    return this.macroTasks.get(task.key) === task && this.live(task.gen, snapshot, this.macroSince.get(task.key));
  }

  private async runMacro(task: MacroTask): Promise<void> {
    try {
      for (let retried = false; ; retried = true) {
        task.stage = 'fetch';
        const data = await this.client.fetchMacro(task.lod, task.mx, task.mz, task.span, task.abort.signal);
        if (!this.currentMacro(task, null) || !this.paletteKey) return;
        if (!data) {
          // No `/macro` here (404 / static hosting): stream every LOD superchunk by superchunk instead.
          this.disableMacro();
          return;
        }
        if (!this.currentMacro(task, data.snapshot)) return;
        if (!this.client.sharded && data.snapshot !== this.snapshot) {
          // Fetched under an older ETag than the palette now installed in the workers: never mix them (§5.5).
          // (A sharded palette is append-only: a newer one decodes older shards.)
          this.dirty = true;
          return;
        }
        task.stage = 'mesh';
        const paletteKey = this.paletteKey;
        let mesh: MeshResult;
        try {
          mesh = await this.pool.macro({
            paletteKey, lod: task.lod, span: task.span, mx: task.mx, mz: task.mz, payload: data.bytes,
            skyDefault: this.dimension === 1 ? 0 : 15,
          }, { priority: this.macroWants.get(task.key)?.priority ?? 0, signal: task.abort.signal });
        } catch (e) {
          this.forgetRefused(data, e);
          if (retried || !this.paletteMismatch(e) || !this.currentMacro(task, data.snapshot)) throw e;
          // A shard uses ids newer than the installed palette. The payload was transferred (detached):
          // refresh the palette once, then refetch the tile.
          task.stage = 'fetch';
          await this.recoverPalette(paletteKey);
          if (!this.currentMacro(task, null)) return;
          continue;
        }
        if (!this.currentMacro(task, data.snapshot)) return;
        const ready = { task, mesh, snapshot: data.snapshot, bytes: meshBytes(mesh) };
        if (this.canUpload()) this.timedUpload(() => this.installMacro(ready));
        else this.macroFinished.set(task.key, ready);
        return;
      }
    } catch (e) {
      if (this.disposed || e instanceof CancelledError || task.gen !== this.gen || this.macroTasks.get(task.key) !== task) return;
      if (e instanceof StaleSnapshotError) {
        // Snapshot moved on while this fetch was in flight: retry immediately on the next plan, no backoff.
        this.dirty = true;
        return;
      }
      this.backOff(this.macroFailures, task.key, task.lod, toError(e));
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

  private installMacro({ task, mesh, snapshot, bytes }: Ready<MacroTask>): void {
    const key = this.prefix + 'm' + task.key;
    this.renderer.put(key, mesh); // replaces the previous LOD of this tile in one step
    const prev = this.macroResidents.get(task.key);
    this.macroBytes += bytes - (prev?.bytes ?? 0);
    // A macro tile never straddles shards: 64 is a multiple of both spans.
    const sx = shardOf(task.mx * task.span), sz = shardOf(task.mz * task.span);
    if (!prev) this.topHeights.retain(sx, sz);
    else if (prev.lod !== task.lod && this.visible.has(key)) this.retire(prev.bytes, true);
    this.macroResidents.set(task.key, { lod: task.lod, bytes, used: this.now, snapshot, sx, sz });
    this.macroFailures.delete(task.key);
    if (mesh.scMaxY) {
      let raised = false;
      const span = task.span, baseX = task.mx * span, baseZ = task.mz * span;
      for (let lz = 0; lz < span; lz++) {
        for (let lx = 0; lx < span; lx++) {
          const y = mesh.scMaxY[lz * span + lx]!;
          if (y === -32768) continue;
          const prevY = this.topHeights.get(baseX + lx, baseZ + lz);
          if (prevY !== y) {
            this.topHeights.set(baseX + lx, baseZ + lz, y);
            if (prevY === undefined || y > prevY) raised = true;
          }
        }
      }
      if (raised) this.dirty = true;
    }
    this.showMacro();
    this.evictMacro();
  }

  private dropMacro(key: string): void {
    const r = this.macroResidents.get(key);
    if (!r) return;
    this.macroResidents.delete(key);
    this.macroBytes -= r.bytes;
    this.topHeights.release(r.sx, r.sz);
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

  /** Resident at the wanted LOD and not older than a partial invalidation (`since`) of its coordinate. */
  private isFresh(r: Resident | undefined, lod: number, since: number | undefined): boolean {
    return r !== undefined && r.lod === lod && r.snapshot >= (since ?? this.base);
  }

  private isBackedOff(f: Failure | undefined, lod: number): boolean {
    return f !== undefined && f.lod === lod && f.until > this.now;
  }

  private backOff(failures: Map<string, Failure>, key: string, lod: number, err: Error | null): void {
    const prev = failures.get(key);
    const count = prev && prev.lod === lod ? prev.count + 1 : 1;
    failures.set(key, { lod, count, until: this.now + Math.min(60_000, 2000 * 2 ** (count - 1)) });
    if (err) this.onError(err, true);
  }

  /**
   * Same stream generation and client snapshot; a data snapshot must not predate a partial invalidation.
   * Sharded clients bump the snapshot for every shard change: there a shard change cancels its own work instead.
   */
  private live(gen: number, snapshot: number | null, since: number | undefined): boolean {
    return !this.disposed && gen === this.gen && (this.client.sharded || this.snapshot === this.client.snapshot) &&
      this.client.state === 'ready' && (snapshot === null || snapshot >= (since ?? this.base));
  }

  /**
   * Byte high-water mark of an upload queue (each layer owns half of `readyBudgetBytes`, so detail can never starve
   * the hole-filling macro layer): no new fetch starts while the queued meshes are above it. An empty queue always
   * has room, whatever the size of the next mesh.
   */
  private roomFor(queue: ReadyQueue<Task> | ReadyQueue<MacroTask>): boolean {
    return queue.size === 0 || queue.bytes < this.readyBudget / 2;
  }

  /** Something left to start for `w`: not fresh at its LOD, not running or awaiting upload, not backing off. */
  private startable(w: Want): boolean {
    const c = w.coord;
    return !this.tasks.has(c) && !this.finished.has(c) &&
      !this.isFresh(this.residents.get(c), w.lod, this.since.get(c)) && !this.isBackedOff(this.failures.get(c), w.lod);
  }

  private pump(): void {
    if (!this.ready() || this.paused) return;
    // Reserve a queue slot for every running task: finished meshes can never exceed 2 × maxTasks.
    while (this.tasks.size + this.orphans < this.maxTasks && this.finished.size + this.tasks.size < this.maxTasks * 2 &&
        this.roomFor(this.finished) && this.head < this.queue.length) {
      const w = this.queue[this.head++]!;
      if (this.wants.get(w.coord) !== w || !this.startable(w)) continue;
      const task: Task = {
        coord: w.coord, scX: w.scX, scZ: w.scZ, lod: w.lod, gen: this.gen, stage: 'fetch', orphan: false, abort: new AbortController(),
      };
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
    task.abort.abort(); // a mesh job still queued in the pool never reaches a worker
  }

  private current(task: Task, data: FrameData | null): boolean {
    return this.tasks.get(task.coord) === task && this.live(task.gen, data?.snapshot ?? null, this.since.get(task.coord));
  }

  private async run(task: Task, priority: number): Promise<void> {
    try {
      for (let retried = false; ; retried = true) {
        task.stage = 'fetch';
        const data = await this.client.request(task.lod, task.scX, task.scZ, this.wants.get(task.coord)?.priority ?? priority);
        if (!this.current(task, data) || !this.paletteKey) return;
        if (!data) {
          const r = this.residents.get(task.coord);
          // A stale mesh whose frame this snapshot no longer has must not linger.
          if (r && r.snapshot < (this.since.get(task.coord) ?? this.base)) this.drop(task.coord);
          this.backOff(this.failures, task.coord, task.lod, null); // vanished from the directory; retry later silently
          return;
        }
        task.stage = 'mesh';
        const paletteKey = this.paletteKey;
        let mesh: MeshResult;
        try {
          mesh = await this.pool.mesh({
            paletteKey, lod: task.lod, scX: task.scX, scZ: task.scZ, compressed: data.bytes,
            crc32: data.entry.crc32, rawSize: data.entry.uncompressedSize, skyDefault: this.dimension === 1 ? 0 : 15,
          }, { priority: this.wants.get(task.coord)?.priority ?? priority, signal: task.abort.signal });
        } catch (e) {
          this.forgetRefused(data, e);
          if (retried || !this.paletteMismatch(e) || !this.current(task, data)) throw e;
          // A shard uses ids newer than the installed palette. The frame buffer was transferred (detached):
          // refresh the palette once, then refetch the frame.
          task.stage = 'fetch';
          await this.recoverPalette(paletteKey);
          if (!this.current(task, null)) return;
          continue;
        }
        if (!this.current(task, data)) return;
        const ready = { task, mesh, snapshot: data.snapshot, bytes: meshBytes(mesh) };
        if (this.canUpload()) this.timedUpload(() => this.install(ready));
        else this.finished.set(task.coord, ready);
        return;
      }
    } catch (e) {
      if (this.disposed || e instanceof CancelledError || task.gen !== this.gen || this.tasks.get(task.coord) !== task) return;
      if (e instanceof StaleSnapshotError) {
        // 412 on this frame's shard only: the client re-pins that shard; retry on the next plan, no backoff.
        this.dirty = true;
        return;
      }
      this.backOff(this.failures, task.coord, task.lod, toError(e));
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
    if (this.macroFinished.size) this.drain(this.macroFinished, this.macroWants, this.macroSince, r => this.installMacro(r),
      (t, e) => this.backOff(this.macroFailures, t.key, t.lod, e));
    this.pumpMacro();
    if (this.finished.size) this.drain(this.finished, this.wants, this.since, r => this.install(r), (t, e) => this.backOff(this.failures, t.coord, t.lod, e));
    this.pump();
  }

  private drain<T extends { gen: number; lod: number }>(finished: ReadyQueue<T>, wants: ReadonlyMap<string, { lod: number }>,
    since: ReadonlyMap<string, number>, install: (r: Ready<T>) => void, fail: (task: T, err: Error) => void): void {
    for (const [key, r] of finished.entries()) {
      if (!this.canUpload()) break;
      finished.delete(key);
      if (wants.get(key)?.lod !== r.task.lod || !this.live(r.task.gen, r.snapshot, since.get(key))) continue;
      try {
        this.timedUpload(() => install(r));
      } catch (e) {
        // Same as an immediate upload failure: keep the old mesh, back off, never break the frame loop.
        fail(r.task, toError(e));
      }
    }
  }

  private install({ task, mesh, snapshot, bytes }: Ready<Task>): void {
    const key = this.prefix + task.coord;
    this.renderer.put(key, mesh); // replaces the previous LOD in one step
    const prev = this.residents.get(task.coord);
    this.bytes += bytes - (prev?.bytes ?? 0);
    const sx = shardOf(task.scX), sz = shardOf(task.scZ);
    if (!prev) this.topHeights.retain(sx, sz);
    else if (prev.lod !== task.lod && this.visible.has(key)) this.retire(prev.bytes, false);
    this.residents.set(task.coord, { lod: task.lod, bytes, used: this.now, snapshot, sx, sz });
    if (Number.isFinite(mesh.maxY) && mesh.solid.quads + mesh.cutout.quads + mesh.translucent.quads > 0) {
      const prevY = this.topHeights.get(task.scX, task.scZ);
      if (prevY === undefined || mesh.maxY > prevY) this.topHeights.set(task.scX, task.scZ, mesh.maxY);
    }
    this.failures.delete(task.coord);
    if (this.wants.has(task.coord)) this.visible.add(key);
    this.evict();
  }

  private drop(coord: string): void {
    const r = this.residents.get(coord);
    if (!r) return;
    this.residents.delete(coord);
    this.bytes -= r.bytes;
    this.topHeights.release(r.sx, r.sz);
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
