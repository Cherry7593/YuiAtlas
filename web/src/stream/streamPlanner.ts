import { shardOf, type ShardView } from '../net/shards';
import type { PrefetchTile } from '../net/vmapProtocol';
import type { Camera } from '../render/camera';
import { clamp } from '../render/math';
import { coordKey, type CoordIndex, type MacroIndex } from './streamIndex';
import type { StreamMemory } from './streamMemory';
import {
  DETAIL_RANGES, DIORAMA_MACRO_RADIUS, DIORAMA_MIN_RADIUS, LOD_HYSTERESIS, LOD_RANGES, MACRO_LOD_RANGES, MACRO_MAX_RADIUS, MACRO_VIEW_DISTANCE,
  MAX_DETAIL, MAX_RADIUS, RADIUS_HYSTERESIS, SUPER_CHUNK, VIEW_DISTANCE, type WorldStreamOptions,
} from './streamOptions';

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
const MACRO_TILE = 8 * SUPER_CHUNK;
const MACRO_GROUP = 16 * SUPER_CHUNK;
/** Priority discount (fraction of distance) for superchunks straight ahead of the camera. */
const FORWARD_BIAS = 0.35;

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
  return Math.sqrt(dx * dx + dz * dz + height * height);
}

/** Distance from `(x, z)` to the nearest column of superchunk `(scX, scZ)`, combined with a height. */
export function superChunkDistance(x: number, z: number, height: number, scX: number, scZ: number): number {
  return rectDistance(x, z, height, scX * SUPER_CHUNK, scZ * SUPER_CHUNK, SUPER_CHUNK);
}

/** Distance `d` to the square `[x0, x0+size)²`, discounted when it lies straight ahead of the camera. */
function forwardPriority(eye: readonly number[], fwd: readonly number[], fl: number, x0: number, z0: number, size: number, d: number): number {
  const dx = x0 + size / 2 - eye[0]!, dz = z0 + size / 2 - eye[2]!;
  const dl = Math.sqrt(dx * dx + dz * dz);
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
  const refY = camera.referenceY(eye[1]);
  return { eye, focus, fwd, refY, height: Math.max(0, eye[1] - refY), fl: Math.hypot(fwd[0], fwd[2]) };
}

/** Height the diorama's ground is assumed at (the flat 2D map's), and how far real relief may stray from it. */
const DIORAMA_GROUND_Y = 64, DIORAMA_RELIEF = 96;

/**
 * Ground a parallel view covers: how far ahead of the focus its centre ray lands (a high focus looks far past
 * itself) and the radius around that point reaching every screen corner.
 */
export function parallelFootprint(camera: Camera, aspect: number): { ahead: number; radius: number } {
  const slope = Math.max(0.1, -Math.tan(camera.pitch)), half = camera.distance * Math.tan(camera.fov / 2);
  const corner = half * Math.hypot(aspect, 1 / Math.sin(Math.atan(slope)));
  return {
    ahead: (camera.target[1] - DIORAMA_GROUND_Y) / slope,
    radius: clamp(corner + DIORAMA_RELIEF / slope, DIORAMA_MIN_RADIUS, DIORAMA_MACRO_RADIUS),
  };
}

/** One macro tile the opening view asks for. */
export type FirstViewTile = PrefetchTile;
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
 * The macro tiles (LOD, span and position exactly as `StreamPlanner.planMacro` picks them for a stream with no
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
    if (options.maxMacroLod !== undefined && lod > options.maxMacroLod) return;
    found.push({ lod, span, mx, mz, priority: forwardPriority(eye, fwd, fl, mx * size, mz * size, size, d) });
  };
  // Superchunk indices are i32; past them (a restored view at 1e300) the counters below would never advance.
  const limit = 2 ** 31 * SUPER_CHUNK / MACRO_GROUP;
  const a0 = Math.max(-limit, Math.floor((cx - radius) / MACRO_GROUP)), a1 = Math.min(limit - 1, Math.floor((cx + radius) / MACRO_GROUP));
  const b0 = Math.max(-limit, Math.floor((cz - radius) / MACRO_GROUP)), b1 = Math.min(limit - 1, Math.floor((cz + radius) / MACRO_GROUP));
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
    const key = coordKey(sx, sz);
    if (!shards.has(key)) { shards.add(key); plan.shards.push([sx, sz]); }
  }
  return plan;
}

const firstViewFocus: [number, number, number] = [0, 0, 0];
/** True once the camera focus left the area a first-view plan was made for. */
export function firstViewMoved(plan: Pick<FirstViewPlan, 'x' | 'z'>, camera: Camera, limit = FIRST_VIEW_MOVE_LIMIT): boolean {
  const f = camera.focus(firstViewFocus);
  return !(Math.hypot(f[0] - plan.x, f[2] - plan.z) <= limit);
}

export interface Want { coord: string; scX: number; scZ: number; lod: number; priority: number }
/** `group`: key of the span-16 group holding the tile (its own key for a span-16 tile). */
export interface MacroWant { key: string; group: string; span: number; mx: number; mz: number; lod: number; priority: number }
type LodMap = ReadonlyMap<string, { lod: number }>;
type PlanView = ReturnType<StreamPlanner['view']>;

/** Geometry and priorities only. No requests or renderer mutations during candidate selection. */
export class StreamPlanner {
  private readonly viewDistance: number;
  private readonly maxRadius: number;
  private readonly lodRanges: readonly number[];
  detailRanges: readonly number[];
  private maxDetail: number;
  private macroLodRanges: readonly number[];
  private macroViewDistance: number;
  private macroMaxRadius: number;
  maxMacroLod: number | undefined;
  /** Smoothed horizontal focus motion (blocks/ms) and the resulting lookahead offset. */
  private readonly motion = { x: NaN, z: NaN, t: 0, movedAt: 0, vx: 0, vz: 0 };
  private readonly lead: [number, number] = [0, 0];
  private readonly focusScratch: [number, number, number] = [0, 0, 0];

  constructor(options: WorldStreamOptions, private readonly memory: StreamMemory) {
    this.viewDistance = options.viewDistance ?? VIEW_DISTANCE;
    this.maxRadius = options.maxRadius ?? MAX_RADIUS;
    this.lodRanges = options.lodRanges ?? LOD_RANGES;
    this.detailRanges = options.detailRanges ?? DETAIL_RANGES;
    this.maxDetail = options.maxDetail ?? MAX_DETAIL;
    this.macroLodRanges = options.macroLodRanges ?? MACRO_LOD_RANGES;
    this.macroViewDistance = options.macroViewDistance ?? MACRO_VIEW_DISTANCE;
    this.macroMaxRadius = options.macroMaxRadius ?? MACRO_MAX_RADIUS;
    this.maxMacroLod = options.maxMacroLod;
  }

  setOptions(options: WorldStreamOptions): void {
    if (options.detailRanges !== undefined) this.detailRanges = options.detailRanges;
    if (options.maxDetail !== undefined) this.maxDetail = options.maxDetail;
    if (options.macroLodRanges !== undefined) this.macroLodRanges = options.macroLodRanges;
    if (options.macroViewDistance !== undefined) this.macroViewDistance = options.macroViewDistance;
    if ('maxMacroLod' in options) this.maxMacroLod = options.maxMacroLod;
    if (options.macroMaxRadius !== undefined) this.macroMaxRadius = options.macroMaxRadius;
  }

  /**
   * Current velocity lookahead offset `[dx, dz]` in blocks (zero at rest or right after a jump). A live view,
   * updated in place by every `update`: copy it to keep a value across frames.
   */
  get lookahead(): readonly [number, number] {
    return this.lead;
  }

  /** Smooths the horizontal focus velocity into a capped lead; teleports, long gaps and rest reset it. */
  track(camera: Camera, now: number): void {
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

  /** Both the sharded client and the candidate scans use these same circles. */
  view(camera: Camera, macro: boolean, aspect = 16 / 9) {
    const { eye, focus, fwd, refY, height, fl } = viewOf(camera);
    const isFly = camera.mode === 'fly', footprint = camera.mode === 'diorama' ? parallelFootprint(camera, aspect) : null;
    const parallel = footprint !== null;
    const cx = focus[0] + (footprint ? Math.sin(camera.yaw) * footprint.ahead : 0);
    const cz = focus[2] - (footprint ? Math.cos(camera.yaw) * footprint.ahead : 0);
    // Anchor the detail circle on what the user is looking at (the screen-centre focus in orbit/top-down,
    // or just ahead of the lens in fly mode) rather than directly beneath the eye behind the view.
    const dcx = isFly ? eye[0] + (fl > 1e-6 ? (fwd[0] / fl) * Math.min(height, 128) : 0) : focus[0];
    const dcz = isFly ? eye[2] + (fl > 1e-6 ? (fwd[2] / fl) * Math.min(height, 128) : 0) : focus[2];
    const peakY = Math.max(refY, this.memory.topHeights.max);
    // Everything in a parallel view has the same size on screen, and only detail casts and receives shadows: its
    // detail follows the distance to the focus alone, or a wide steep view would lose both.
    const minTopH = parallel ? 0 : Math.max(0, eye[1] - peakY);
    const reach = this.detailRanges[this.detailRanges.length - 1]! * (1 + LOD_HYSTERESIS);
    const detailRadius = macro && minTopH < reach ? Math.sqrt(reach * reach - minTopH * minTopH) : null;
    const radius = footprint ? Math.min(footprint.radius, macro ? this.macroMaxRadius : this.maxRadius)
      : macro ? Math.min(this.macroMaxRadius, this.macroViewDistance + 2 * height)
      : Math.min(this.maxRadius, this.viewDistance + height);
    const outer = radius * (1 + RADIUS_HYSTERESIS);
    return { eye, fwd, refY, height, fl, cx, cz, dcx, dcz, isFly, parallel, macro, detailRadius, radius, outer };
  }

  shardViews({ dcx, dcz, cx, cz, detailRadius, outer }: PlanView): ShardView[] {
    const views: ShardView[] = [];
    if (detailRadius !== null) views.push({ x: dcx, z: dcz, radius: detailRadius });
    views.push({ x: cx, z: cz, radius: outer });
    return views;
  }

  planDetail(view: PlanView, index: CoordIndex, prev: LodMap, residents: LodMap): Map<string, Want> {
    const { eye, fwd, refY, height, fl, cx, cz, dcx, dcz, isFly, parallel, macro, detailRadius: hr, radius, outer } = view;
    const wants = new Map<string, Want>();
    if (macro) {
      // Detail centred on the viewed focus: LOD0 / LOD1 superchunks, capped, centre-outward first.
      // Vertical distance is measured to each superchunk's real roof height (not fixed ground Y),
      // so 300–640-block towers and sky builds switch to LOD0 as soon as the lens approaches their top.
      const bands = this.detailRanges.length;
      const near: Want[] = [];
      if (hr !== null) {
        const fx = fl > 0.2 ? fwd[0] / fl : 0, fz = fl > 0.2 ? fwd[2] / fl : 0;
        index.forEach(
          Math.floor((dcx - hr) / SUPER_CHUNK), Math.floor((dcx + hr) / SUPER_CHUNK),
          Math.floor((dcz - hr) / SUPER_CHUNK), Math.floor((dcz + hr) / SUPER_CHUNK),
          (scX, scZ) => {
            // Skip superchunks strictly behind the camera in tilted views so off-screen areas never steal detail slots.
            // The bottom of a parallel view shows ground behind the eye, so there is nothing to skip.
            if (fl > 0.2 && !parallel) {
              const ahead = (scX * SUPER_CHUNK + SUPER_CHUNK / 2 - eye[0]) * fx + (scZ * SUPER_CHUNK + SUPER_CHUNK / 2 - eye[2]) * fz;
              if (ahead < -SUPER_CHUNK) return;
            }
            const coord = coordKey(scX, scZ);
            const was = prev.get(coord);
            const resident = residents.get(coord);
            const topY = Math.max(refY, this.memory.topHeights.get(scX, scZ) ?? refY);
            const topH = parallel ? 0 : Math.max(0, eye[1] - topY);
            const focusD = superChunkDistance(dcx, dcz, topH, scX, scZ);
            const d = isFly || parallel ? focusD : Math.max(focusD, superChunkDistance(eye[0], eye[2], topH, scX, scZ) * 0.55);
            const lod = pickLod(d, was?.lod ?? (resident && resident.lod < bands ? resident.lod : undefined), this.detailRanges);
            if (lod >= bands) return;
            near.push({ coord, scX, scZ, lod, priority: d });
          },
        );
      }
      // Under memory pressure the cap shrinks: the farthest superchunks wait, shown by the macro tile under them.
      const cap = this.memory.detailCap(this.maxDetail);
      if (near.length > cap) {
        // Sticky cap on the plain view priority: superchunks already wanted keep their place against equally
        // close newcomers (residency must not reorder the cap, or loaded and missing ones would swap forever).
        const rank = (w: Want) => w.priority * (prev.has(w.coord) ? 0.8 : 1);
        near.sort((a, b) => rank(a) - rank(b));
        near.length = cap;
      }
      for (const w of near) {
        if (!residents.has(w.coord)) w.priority *= 0.5; // fill holes before refining
        wants.set(w.coord, w);
      }
    } else {
      // No macro base here: under memory pressure the same ground is covered by coarser LODs sooner.
      const lodRanges = this.memory.fallbackRanges(this.lodRanges);
      index.forEach(
        Math.floor((cx - outer) / SUPER_CHUNK), Math.floor((cx + outer) / SUPER_CHUNK),
        Math.floor((cz - outer) / SUPER_CHUNK), Math.floor((cz + outer) / SUPER_CHUNK),
        (scX, scZ) => {
          const coord = coordKey(scX, scZ);
          const was = prev.get(coord);
          if (superChunkDistance(cx, cz, 0, scX, scZ) > (was ? outer : radius)) return;
          const resident = residents.get(coord);
          const d = superChunkDistance(eye[0], eye[2], height, scX, scZ);
          const lod = pickLod(d, was?.lod ?? resident?.lod, lodRanges);
          // A sharded server can expose /overview without /macro. Keep the same clarity cap on direct frames.
          if (this.maxMacroLod !== undefined && lod > this.maxMacroLod) return;
          let priority = forwardPriority(eye, fwd, fl, scX * SUPER_CHUNK, scZ * SUPER_CHUNK, SUPER_CHUNK, d);
          if (!resident) priority *= 0.5; // fill holes before refining
          wants.set(coord, { coord, scX, scZ, lod, priority });
        },
      );
    }
    // Lookahead only reorders loading: the wanted set (and its sticky cap) never depends on the motion.
    this.applyLead(wants.values(), w => [w.scX * SUPER_CHUNK, w.scZ * SUPER_CHUNK, SUPER_CHUNK], macro ? dcx : cx, macro ? dcz : cz);
    return wants;
  }

  /**
   * Macro wants as a two-level quadtree: a 1024-block group beyond the LOD3 band is one LOD4 tile (span 16);
   * nearer groups split into their 512-block children at LOD1..3 (span 8). Wanted tiles never overlap.
   */
  planMacro(view: PlanView, idx: MacroIndex, prev: LodMap, residents: LodMap): Map<string, MacroWant> {
    const { eye, fwd, fl, cx, cz, height, radius, outer } = view;
    const wants = new Map<string, MacroWant>();
    // Under memory pressure the fine rings shrink: the same ground is asked for at a coarser LOD.
    const [lod1, lod2, lod3] = macroBands(this.memory.macroRanges(this.macroLodRanges));
    // Intersect with the directory first: a far-away focus (e.g. a marker at 1e300) must not spin forever.
    const mb = idx.bounds;
    const a0 = Math.max(mb.a0, Math.floor((cx - outer) / MACRO_GROUP)), a1 = Math.min(mb.a1, Math.floor((cx + outer) / MACRO_GROUP));
    const b0 = Math.max(mb.b0, Math.floor((cz - outer) / MACRO_GROUP)), b1 = Math.min(mb.b1, Math.floor((cz + outer) / MACRO_GROUP));
    const want = (key: string, group: string, span: number, mx: number, mz: number, lod: number, d: number) => {
      if (this.maxMacroLod !== undefined && lod > this.maxMacroLod) return;
      const size = span * SUPER_CHUNK;
      let priority = forwardPriority(eye, fwd, fl, mx * size, mz * size, size, d);
      if (!residents.has(key)) priority *= 0.5;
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
          const cur = prev.get(t.key)?.lod ?? residents.get(t.key)?.lod;
          want(t.key, group, 8, t.mx, t.mz, macroFineLod(d8, cur, lod1, lod2), d8);
        }
      }
    }
    this.applyLead(wants.values(), w => {
      const size = w.span * SUPER_CHUNK;
      return [w.mx * size, w.mz * size, size];
    }, cx, cz);
    return wants;
  }
}
