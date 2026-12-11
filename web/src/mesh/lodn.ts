/**
 * LOD1..4 far-field mesher: one top quad per grid cell (step 2/4/8/16) plus vertical skirts toward lower
 * neighbours and fixed-depth skirts on superchunk borders / beside empty cells, so mixed-LOD seams never
 * show background. Flat, uniform areas (oceans, plains, plateaus) collapse into aligned regions drawn as one
 * surface, without ever leaving a T-junction (see `regionLevel` in `meshCells`). Opaque cubes keep their tiled top texture; plants, leaves and other cut-out tops
 * use the texture's average colour; biome tint and recorded lighting are preserved.
 */
import { AFFINE_SIDE, AFFINE_TOP, DIR_AXIS, DIR_VEC, Fluid, QI, QI_EMISSION, QI_TEX, QI_TINT_KIND, QI_TINT_RGB, Track, WHITE_LAYER, tangentAxes } from '../resources/baked';
import type { LodGrid, LodUnderlay } from '../vmap/format';
import { RECT_ORDER, tintColor } from './lod0';
import type { MeshResources, PaletteMapping } from './palette';
import { FLAG_EMISSIVE, FLAG_OPAQUE, FLAG_TILE, FLAG_WATER, VertexWriter, emptyMesh, yBaseFor, type MeshResult } from './vertex';

const LAVA_RGB = 0xd96415;
/** Minimum height drop on both sides to classify a narrow linear ridge as a floating bridge/railway in LOD1..4. */
const BRIDGE_DROP_MIN = 10;
/** Opposite-side base elevation tolerance (blocks) so hillside cliffs never trigger bridge floating. */
const BRIDGE_BASE_TOL = 8;
/** Max per-step elevation change along a continuous bridge deck / ramp. */
const BRIDGE_DECK_TOL = 5;

/**
 * Identifies narrow elevated linear spans (e.g. floating railways / viaducts / bridges) in an LOD1..4
 * heightmap grid so they render as thin floating decks above continuous ground/water instead of solid
 * curtain walls reaching down to the ground. Wide buildings and isolated towers/pillars stay grounded.
 *
 * Returns a per-cell index into `styles` of the lower ground/water neighbour to infill underneath, or -1.
 */
function detectFloatingSpans(w: number, step: number, styles: readonly CellStyle[]): Int32Array {
  const baseOf = new Int32Array(w * w).fill(-1);
  const maxWidth = Math.max(1, Math.ceil(6 / step));
  const minLen = step >= 8 ? 3 : 4;
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]] as const;

  const crossBase = (gx: number, gz: number, top: number, dx: number, dz: number): number => {
    let neg = 0;
    while (neg < maxWidth) {
      const nx = gx - dx * (neg + 1), nz = gz - dz * (neg + 1);
      if (nx < 0 || nx >= w || nz < 0 || nz >= w) return -1;
      const st = styles[nz * w + nx]!;
      if (st.empty) return -1;
      if (Math.abs(st.top - top) > BRIDGE_DECK_TOL) break;
      neg++;
    }
    const ax = gx - dx * (neg + 1), az = gz - dz * (neg + 1);
    if (ax < 0 || ax >= w || az < 0 || az >= w) return -1;
    const sa = styles[az * w + ax]!;
    if (sa.empty || top - sa.top < BRIDGE_DROP_MIN) return -1;

    let pos = 0;
    while (1 + neg + pos < maxWidth) {
      const nx = gx + dx * (pos + 1), nz = gz + dz * (pos + 1);
      if (nx < 0 || nx >= w || nz < 0 || nz >= w) return -1;
      const st = styles[nz * w + nx]!;
      if (st.empty) return -1;
      if (Math.abs(st.top - top) > BRIDGE_DECK_TOL) break;
      pos++;
    }
    if (1 + neg + pos > maxWidth) return -1;
    const bx = gx + dx * (pos + 1), bz = gz + dz * (pos + 1);
    if (bx < 0 || bx >= w || bz < 0 || bz >= w) return -1;
    const sb = styles[bz * w + bx]!;
    if (sb.empty || top - sb.top < BRIDGE_DROP_MIN) return -1;
    if (Math.abs(sa.top - sb.top) > BRIDGE_BASE_TOL) return -1;
    return sa.top <= sb.top ? az * w + ax : bz * w + bx;
  };

  const isElongated = (gx: number, gz: number, top: number, baseTop: number): boolean => {
    const floorMin = baseTop + BRIDGE_DROP_MIN;
    for (const [dx, dz] of dirs) {
      let count = 1;
      for (const sign of [-1, 1] as const) {
        let prev = top;
        for (let k = 1; k < minLen && count < minLen; k++) {
          const nx = gx + dx * sign * k, nz = gz + dz * sign * k;
          if (nx < 0 || nx >= w || nz < 0 || nz >= w) break;
          const st = styles[nz * w + nx]!;
          if (st.empty || st.top < floorMin || Math.abs(st.top - prev) > BRIDGE_DECK_TOL) break;
          prev = st.top;
          count++;
        }
      }
      if (count >= minLen) return true;
    }
    return false;
  };

  for (let gz = 0; gz < w; gz++) {
    for (let gx = 0; gx < w; gx++) {
      const i = gz * w + gx;
      const st = styles[i]!;
      if (st.empty) continue;
      let base = crossBase(gx, gz, st.top, 1, 0);
      if (base < 0) base = crossBase(gx, gz, st.top, 0, 1);
      if (base >= 0 && isElongated(gx, gz, st.top, styles[base]!.top)) {
        baseOf[i] = base;
      }
    }
  }
  return baseOf;
}

export interface LodOptions {
  skyDefault: number;
  /**
   * false = one quad per cell, never a merged flat region: the reference output the merged mesh must cover
   * identically (regression tests, diagnostics). Default true.
   */
  mergeFlat?: boolean;
}

function multiply(a: number, b: number): number {
  const r = Math.round((((a >> 16) & 255) * ((b >> 16) & 255)) / 255);
  const g = Math.round((((a >> 8) & 255) * ((b >> 8) & 255)) / 255);
  const bl = Math.round(((a & 255) * (b & 255)) / 255);
  return (r << 16) | (g << 8) | bl;
}

interface CellStyle {
  empty: boolean;
  top: number;
  topLayer: number;
  topRgb: number;
  /** Interned tile affine id of the top texture, -1 = flat colour. */
  topAffine: number;
  sideLayer: number;
  sideTint: number;
  /** Interned tile affine id of the side texture for LOD1–2 step walls, -1 = flat colour. */
  sideAffine: number;
  sideRgb: number;
  flags: number;
  emission: number;
}

/** Visual style of one far-field cell (state + biome + height), shared by superchunk and macro meshes. */
function cellStyle(state: number, biomeId: number, h: number, pal: PaletteMapping, res: MeshResources): CellStyle {
  const Q = res.quads;
  const qi = Q.i;
  const b = pal.blocks[state]!;
  const biome = pal.biomes[biomeId];
  const st: CellStyle = { empty: false, top: h + 1, topLayer: WHITE_LAYER, topRgb: 0x808080, topAffine: -1, sideLayer: WHITE_LAYER, sideTint: 0xffffff, sideAffine: -1, sideRgb: 0x707070, flags: 0, emission: 0 };
  if (b.track === Track.AIR && b.fluid === Fluid.NONE) {
    st.empty = true;
    return st;
  }
  if (b.track === Track.INVISIBLE && b.fluid === Fluid.NONE) {
    // Fluid-free invisible state (baked or resource-less): LOD0 draws nothing, so baked ones stay empty here too.
    // Resource-less barriers/lights draw nothing; plants read as low green ground cover.
    if (!b.synthetic || /^minecraft:(barrier|light|structure_void)\b/.test(b.state)) {
      st.empty = true;
      return st;
    }
    st.top = h;
    st.topRgb = 0x6b8f3f;
    st.sideRgb = 0x5a7a35;
    st.flags = FLAG_OPAQUE;
    return st;
  }
  if (b.track === Track.FLUID || (b.fluid !== Fluid.NONE && b.track !== Track.CUBE)) {
    const water = b.fluid === Fluid.WATER;
    st.top = h + (b.track === Track.FLUID ? 0.875 : 1);
    st.topLayer = water ? res.fluids.waterStill : res.fluids.lavaStill;
    // Resource-less lava samples the white layer, so give it its own orange instead of white.
    st.topRgb = water ? tintColor(4, 0, biome) : st.topLayer === WHITE_LAYER ? LAVA_RGB : 0xffffff;
    st.topAffine = AFFINE_TOP;
    st.sideRgb = water ? multiply(res.layerAvg[st.topLayer] ?? 0xffffff, st.topRgb) : LAVA_RGB;
    st.flags = FLAG_TILE | FLAG_OPAQUE | (water ? FLAG_WATER : FLAG_EMISSIVE);
    st.emission = water ? 0 : 15;
    return st;
  }
  if (b.track === Track.CUSTOM && !b.opaque) st.top = h + 0.5;
  const top = b.lodTop;
  const side = b.lodSide >= 0 ? b.lodSide : top;
  if (top >= 0) {
    st.emission = qi[top * QI + QI_EMISSION]!;
    const tex = qi[top * QI + QI_TEX]!;
    const tint = tintColor(qi[top * QI + QI_TINT_KIND]!, qi[top * QI + QI_TINT_RGB]!, biome);
    if (!b.lodFlat && Q.tileable[top]) {
      st.topLayer = tex;
      st.topRgb = tint;
      st.topAffine = Q.affine[top]!;
      st.flags = FLAG_TILE;
    } else {
      st.topRgb = multiply(res.layerAvg[tex] ?? 0xffffff, tint);
      st.flags = FLAG_OPAQUE;
    }
  }
  if (st.emission > 0) st.flags |= FLAG_EMISSIVE;
  if (side >= 0) {
    const tex = qi[side * QI + QI_TEX]!;
    const tint = tintColor(qi[side * QI + QI_TINT_KIND]!, qi[side * QI + QI_TINT_RGB]!, biome);
    st.sideRgb = multiply(res.layerAvg[tex] ?? 0xffffff, tint);
    if (!b.lodFlat && Q.tileable[side]) {
      st.sideLayer = tex;
      st.sideTint = tint;
      st.sideAffine = AFFINE_SIDE;
    }
  } else st.sideRgb = st.topRgb;
  return st;
}

const EMPTY_STYLE: CellStyle = { empty: true, top: 0, topLayer: WHITE_LAYER, topRgb: 0, topAffine: -1, sideLayer: WHITE_LAYER, sideTint: 0xffffff, sideAffine: -1, sideRgb: 0, flags: 0, emission: 0 };

/** Floating cell: a deck spanning `[deck, style.top]` above an optional real ground / sea surface. */
interface Underlay {
  deck: number;
  /** Null when the ground block renders nothing (barrier, structure void, ...). */
  ground: CellStyle | null;
  groundLight: number;
}

function underlayOf(u: LodUnderlay, pal: PaletteMapping, res: MeshResources): Underlay {
  const ground = cellStyle(u.groundState, u.groundBiome, u.groundY, pal, res);
  return { deck: u.deckBottom, ground: ground.empty ? null : ground, groundLight: u.groundLight };
}

/**
 * Attaches underlay record `u` to field cell `at`. A deck that renders nothing (barrier, structure void, ...)
 * must not hide the real ground beneath it: the visible ground then becomes the cell's ordinary surface.
 */
function applyUnderlay(
  u: LodUnderlay, at: number, styles: CellStyle[], lights: Uint8Array, under: (Underlay | undefined)[],
  pal: PaletteMapping, res: MeshResources,
): void {
  const ul = underlayOf(u, pal, res);
  if (!styles[at]!.empty) under[at] = ul;
  else if (ul.ground) {
    styles[at] = ul.ground;
    lights[at] = u.groundLight;
  }
}

/**
 * Largest merged far-field region (blocks per side): one superchunk footprint. The packed tile (s, t) of a quad
 * spans at most 127.9 blocks, and aligned 64-block regions never straddle a superchunk.
 */
export const MERGE_BLOCKS = 64;

/** Packed vertex y covers `[yBase - 2048, yBase + 2048)` blocks (`Y_BIAS` in vertex.ts). */
const VERTEX_Y_HALF = 2048;

/**
 * `yBaseFor` over `[lo - skirt, hi]`; when its 256-aligned origin would clip, the real surfaces `[lo, hi]` are kept
 * exact first (origin as low as the top allows) and only the fixed-depth skirts below may be clipped.
 */
function lodYBase(lo: number, hi: number, skirt: number): number {
  const base = yBaseFor(lo - skirt, hi);
  if (lo - skirt - base >= -VERTEX_Y_HALF && hi - base < VERTEX_Y_HALF) return base;
  return Math.ceil(hi) - (VERTEX_Y_HALF - 1);
}

/**
 * Meshes a `w×w` cell field (`step` blocks per cell). Positions are written in mesh units of `scale` blocks
 * (1 for a superchunk; the macro span for macro tiles) while heights stay in blocks and tiled (s, t) stay in
 * world blocks, so the 16-bit x/z of the 20-byte vertex covers 64·scale blocks without changing the format.
 *
 * Every cell occupies up to two vertical intervals: a grounded column `(-∞, top]`, or for a floating cell
 * (`under[i]`) a deck `[deck, top]` plus the real ground column `(-∞, ground.top]` beneath it. A side wall is
 * drawn only where the cell's own interval is not covered by the neighbour's intervals, so floating decks stop
 * at their underside, the ground under them joins the surrounding terrain seamlessly, and grounded towers still
 * reach the ground. Border / hole skirts drop a fixed depth so mixed-LOD seams never show background.
 *
 * `legacy[i]` marks cells of grids without any underlay record (pre-underlay files): only those may use the
 * narrow-bridge geometry heuristic.
 */
function meshCells(
  scX: number, scZ: number, lod: number, w: number, step: number, scale: number,
  styles: readonly CellStyle[], lights: Uint8Array, voxels: number,
  under: (Underlay | undefined)[], legacy: Uint8Array, mergeFlat = true,
): MeshResult {
  if (legacy.some((v) => v !== 0)) {
    const floatBase = detectFloatingSpans(w, step, styles);
    const deckThick = Math.min(3, Math.max(1.5, step * 0.75));
    for (let i = 0; i < w * w; i++) {
      const b = floatBase[i]!;
      if (b >= 0 && legacy[i] && !under[i]) under[i] = { deck: styles[i]!.top - deckThick, ground: styles[b]!, groundLight: lights[b]! };
    }
  }
  // Flat regions merge (see `regionLevel` below): start small, the writer doubles when a rough tile needs more.
  const writer = new VertexWriter(Math.min(w * w * 4, 1 << 16));
  let hLo = Infinity, hHi = -Infinity;
  for (let i = 0; i < w * w; i++) {
    const st = styles[i]!;
    if (st.empty) continue;
    hLo = Math.min(hLo, st.top);
    hHi = Math.max(hHi, st.top);
    const u = under[i];
    if (u) {
      hLo = Math.min(hLo, u.deck);
      if (u.ground) hLo = Math.min(hLo, u.ground.top);
    }
  }
  const skirt = step * 2 + 6;
  writer.yBase = lodYBase(hLo, hHi, skirt);
  let minY = Infinity;
  let maxY = -Infinity;
  const inv = 1 / scale, p = [0, 0, 0];

  const topAoCurve = [255, 222, 196, 176];
  const cornerAo = [255, 255, 255, 255];
  const rect = (
    dir: number,
    plane: number,
    s0: number,
    s1: number,
    t0: number,
    t1: number,
    layer: number,
    rgb: number,
    affine: number,
    flags: number,
    sky: number,
    blk: number,
    emission: number,
    aoCorners?: readonly number[],
  ): void => {
    const [sa, ta] = tangentAxes(dir), axis = DIR_AXIS[dir]!;
    const v = writer.beginQuad(), ord = RECT_ORDER[dir]!;
    p[axis] = plane;
    for (let k = 0; k < 4; k++) {
      const c = ord[k]!;
      const s = c === 1 || c === 2 ? s1 : s0;
      const t = c === 2 || c === 3 ? t1 : t0;
      p[sa] = s;
      p[ta] = t;
      const ao = aoCorners ? aoCorners[c]! : 255;
      // Flat-colour quads sample the white layer: their uv does not matter. Tiles repeat per world block.
      writer.vertex(v + k, p[0]! * inv, p[1]!, p[2]! * inv, affine < 0 ? 0 : s, affine < 0 ? 0 : t, affine, layer, rgb, ao, sky, blk, flags | dir, emission);
    }
    if (dir !== 1 && dir !== 0) {
      if (t0 < minY) minY = t0;
    } else if (plane < minY) minY = plane;
    if (dir === 1 && plane > maxY) maxY = plane;
  };

  /** Occupied intervals `[lo0, hi0, lo1, hi1]` (ascending, -∞ = down to the ground) of cell `j`, or null if empty. */
  const occ = new Float64Array(4);
  const occupancy = (j: number): number => {
    const st = styles[j]!;
    if (st.empty) return 0;
    const u = under[j];
    if (!u) {
      occ[0] = -Infinity; occ[1] = st.top;
      return 2;
    }
    if (!u.ground) {
      occ[0] = u.deck; occ[1] = st.top;
      return 2;
    }
    occ[0] = -Infinity; occ[1] = u.ground.top; occ[2] = u.deck; occ[3] = st.top;
    return 4;
  };

  const sideAo = [196, 196, 255, 255];
  /** Side walls of the interval `[a, b]` of cell (gx, gz) wherever no neighbour interval covers it. */
  const walls = (gx: number, gz: number, a: number, b: number, style: CellStyle, sky: number, blk: number): void => {
    for (let dir = 2; dir < 6; dir++) wallDir(gx, gz, dir, 1, a, b, style, sky, blk);
  };
  /**
   * The `dir` wall of cell (gx, gz). With `cells` > 1 it is the shared wall of that many identical cells in a row
   * (a clean side of a flat region, starting at this cell): one quad instead of one per cell.
   */
  const wallDir = (gx: number, gz: number, dir: number, cells: number, a: number, b: number, style: CellStyle, sky: number, blk: number): void => {
    const x0 = gx * step, z0 = gz * step;
    const baseFlags = FLAG_OPAQUE | (style.flags & (FLAG_WATER | FLAG_EMISSIVE));
    const wallSky = Math.max(0, sky - 17);
    const dv = DIR_VEC[dir]!;
    const nx = gx + dv[0];
    const nz = gz + dv[2];
    const n = nx < 0 || nx >= w || nz < 0 || nz >= w ? 0 : occupancy(nz * w + nx);
    const interior = n > 0;
    const plane = dir === 2 ? z0 : dir === 3 ? z0 + step : dir === 4 ? x0 : x0 + step;
    const s0 = dir < 4 ? x0 : z0;
    const emit = (lo: number, hi: number): void => {
      const isSkirt = lo === -Infinity;
      if (isSkirt) lo = hi - skirt;
      if (hi <= lo) return;
      const useTex = interior && !isSkirt && lod <= 2 && style.sideAffine >= 0 && hi - lo <= 120;
      const layer = useTex ? style.sideLayer : WHITE_LAYER;
      const rgb = useTex ? style.sideTint : style.sideRgb;
      const affine = useTex ? style.sideAffine : -1;
      const flags = (useTex ? FLAG_TILE : 0) | baseFlags;
      rect(dir, plane, s0, s0 + cells * step, lo, hi, layer, rgb, affine, flags, wallSky, blk, style.emission * 17, interior && !isSkirt && lod <= 3 ? sideAo : undefined);
    };
    let cur = a;
    let done = false;
    for (let k = 0; k < n && !done; k += 2) {
      const lo = occ[k]!, hi = occ[k + 1]!;
      if (hi <= cur) continue;
      if (lo >= b) break;
      if (lo > cur) emit(cur, lo);
      cur = Math.max(cur, hi);
      if (cur >= b) done = true;
    }
    if (!done && cur < b) emit(cur, b);
  };
  const computeTopAo = (gx: number, gz: number, top: number): readonly number[] | undefined => {
    if (lod > 3) return undefined;
    const higher = (x: number, z: number): number => {
      if (x < 0 || x >= w || z < 0 || z >= w) return 0;
      const j = z * w + x;
      const nb = styles[j]!;
      if (nb.empty) return 0;
      const u = under[j];
      const h = u ? (u.ground ? u.ground.top : -Infinity) : nb.top;
      return h > top + 0.5 ? 1 : 0;
    };
    // Corner order for dir=1 (UP, tangents x,z): 0=(x0,z0) 1=(x1,z0) 2=(x1,z1) 3=(x0,z1)
    const xm = higher(gx - 1, gz), xp = higher(gx + 1, gz), zm = higher(gx, gz - 1), zp = higher(gx, gz + 1);
    cornerAo[0] = topAoCurve[xm + zm + (xm && zm ? 1 : higher(gx - 1, gz - 1))]!;
    cornerAo[1] = topAoCurve[xp + zm + (xp && zm ? 1 : higher(gx + 1, gz - 1))]!;
    cornerAo[2] = topAoCurve[xp + zp + (xp && zp ? 1 : higher(gx + 1, gz + 1))]!;
    cornerAo[3] = topAoCurve[xm + zp + (xm && zp ? 1 : higher(gx - 1, gz + 1))]!;
    return cornerAo;
  };

  // ---------------------------------------------------------------- flat regions (watertight merge)
  // Packed corner AO of every grounded top; UNSHADED (all four corners 255) tops are the only ones that may merge.
  const UNSHADED = 0xffffffff;
  const topAo = new Uint32Array(w * w).fill(UNSHADED);
  if (lod <= 3) {
    for (let gz = 0; gz < w; gz++) {
      for (let gx = 0; gx < w; gx++) {
        const i = gz * w + gx;
        if (styles[i]!.empty || under[i]) continue;
        const ao = computeTopAo(gx, gz, styles[i]!.top)!;
        topAo[i] = (ao[0]! | (ao[1]! << 8) | (ao[2]! << 16) | (ao[3]! << 24)) >>> 0;
      }
    }
  }
  /** Same surface: two grounded cells that draw identical tops and identical walls. */
  const sameSurface = (i: number, j: number): boolean => {
    const a = styles[i]!, b = styles[j]!;
    return lights[i] === lights[j] && a.top === b.top && a.topLayer === b.topLayer && a.topRgb === b.topRgb &&
      a.topAffine === b.topAffine && a.flags === b.flags && a.emission === b.emission && a.sideLayer === b.sideLayer &&
      a.sideTint === b.sideTint && a.sideAffine === b.sideAffine && a.sideRgb === b.sideRgb;
  };
  /**
   * `regionLevel[cell]` = L > 0 when the cell belongs to a flat region: an aligned 2^L × 2^L block (quadtree inside
   * each superchunk footprint, at most `MERGE_BLOCKS` per side) whose cells all show the same unshaded surface.
   * A region draws as ONE surface instead of one quad per cell. Unlike a plain greedy merge it stays watertight:
   * a region edge is a single segment only where everything across it shares that exact segment (a region of
   * the same level, or the tile border and its skirt); elsewhere the edge keeps a vertex at every cell corner, so
   * no long edge ever runs past a neighbour's vertices (no T-junctions, hence no see-through pixels).
   */
  const regionLevel = new Uint8Array(w * w);
  const maxCells = Math.min(w, Math.floor(MERGE_BLOCKS / step));
  const maxLevel = mergeFlat && maxCells >= 2 && (maxCells & (maxCells - 1)) === 0 && w % maxCells === 0 ? Math.log2(maxCells) : 0;
  if (maxLevel > 0) {
    let prev = new Uint8Array(w * w);
    for (let i = 0; i < w * w; i++) prev[i] = !styles[i]!.empty && !under[i] && topAo[i] === UNSHADED ? 1 : 0;
    const flat: Uint8Array[] = [prev];
    for (let k = 1; k <= maxLevel; k++) {
      const half = 1 << (k - 1), n = w >> k, pn = w >> (k - 1);
      const cur = new Uint8Array(n * n);
      for (let bz = 0; bz < n; bz++) {
        for (let bx = 0; bx < n; bx++) {
          const c = bz * 2 * pn + bx * 2;
          if (!(prev[c]! & prev[c + 1]! & prev[c + pn]! & prev[c + pn + 1]!)) continue;
          const o = (bz << k) * w + (bx << k);
          if (sameSurface(o, o + half) && sameSurface(o, o + half * w) && sameSurface(o, o + half * w + half)) cur[bz * n + bx] = 1;
        }
      }
      flat.push(prev = cur);
    }
    // Largest blocks first: a cell belongs to the biggest flat block around it.
    for (let k = maxLevel; k >= 1; k--) {
      const n = w >> k, size = 1 << k, f = flat[k]!;
      for (let bz = 0; bz < n; bz++) {
        for (let bx = 0; bx < n; bx++) {
          if (!f[bz * n + bx]) continue;
          const o = (bz << k) * w + (bx << k);
          if (regionLevel[o]) continue;
          for (let r = 0; r < size; r++) regionLevel.fill(k, o + r * w, o + r * w + size);
        }
      }
    }
  }
  /** Boundary of the region being drawn, in drawing order (x, z pairs, closed). */
  const ring = new Float64Array((4 * Math.max(1, maxCells) + 1) * 2);
  /** Draws the flat region of `n × n` cells whose first cell is (gx, gz): its top and its four sides. */
  const region = (gx: number, gz: number, n: number, st: CellStyle, sky: number, blk: number): void => {
    const level = regionLevel[gz * w + gx]!;
    const x0 = gx * step, z0 = gz * step, size = n * step, x1 = x0 + size, z1 = z0 + size, top = st.top;
    // A side is clean when the block across it is a region of the same level, or lies outside the tile.
    const cleanSide = (nx: number, nz: number): boolean =>
      nx < 0 || nx >= w || nz < 0 || nz >= w || regionLevel[nz * w + nx] === level;
    const north = cleanSide(gx, gz - n), south = cleanSide(gx, gz + n), west = cleanSide(gx - n, gz), east = cleanSide(gx + n, gz);
    // Walls: one for a whole clean side (every cell along it is identical on both sides), else one per cell.
    if (north) wallDir(gx, gz, 2, n, -Infinity, top, st, sky, blk);
    else for (let k = 0; k < n; k++) wallDir(gx + k, gz, 2, 1, -Infinity, top, st, sky, blk);
    if (south) wallDir(gx, gz + n - 1, 3, n, -Infinity, top, st, sky, blk);
    else for (let k = 0; k < n; k++) wallDir(gx + k, gz + n - 1, 3, 1, -Infinity, top, st, sky, blk);
    if (west) wallDir(gx, gz, 4, n, -Infinity, top, st, sky, blk);
    else for (let k = 0; k < n; k++) wallDir(gx, gz + k, 4, 1, -Infinity, top, st, sky, blk);
    if (east) wallDir(gx + n - 1, gz, 5, n, -Infinity, top, st, sky, blk);
    else for (let k = 0; k < n; k++) wallDir(gx + n - 1, gz + k, 5, 1, -Infinity, top, st, sky, blk);
    if (north && south && west && east) {
      rect(1, top, x0, x1, z0, z1, st.topLayer, st.topRgb, st.topAffine, st.flags, sky, blk, st.emission * 17);
      return;
    }
    // Some side keeps its per-cell vertices: fan the top from the block centre to every boundary segment, two
    // triangles per quad. The boundary runs in the winding of an ordinary top quad (RECT_ORDER[UP]).
    let m = 0;
    const leg = (ax: number, az: number, bx: number, bz: number, clean: boolean): void => {
      const parts = clean ? 1 : n;
      for (let k = 0; k < parts; k++) {
        ring[m * 2] = ax + ((bx - ax) * k) / parts;
        ring[m * 2 + 1] = az + ((bz - az) * k) / parts;
        m++;
      }
    };
    leg(x0, z0, x0, z1, west);
    leg(x0, z1, x1, z1, south);
    leg(x1, z1, x1, z0, east);
    leg(x1, z0, x0, z0, north);
    ring[m * 2] = x0; ring[m * 2 + 1] = z0;
    const cx = x0 + size / 2, cz = z0 + size / 2;
    const tiled = st.topAffine >= 0, flags = st.flags | 1, emission = st.emission * 17;
    for (let i = 0; i < m; i += 2) {
      const v = writer.beginQuad();
      for (let k = 0; k < 4; k++) {
        // Vertex 0 is the centre; an odd last triangle repeats its final corner (a zero-area second triangle).
        const at = k === 0 ? -1 : Math.min(i + k - 1, m);
        const px = at < 0 ? cx : ring[at * 2]!, pz = at < 0 ? cz : ring[at * 2 + 1]!;
        writer.vertex(v + k, px * inv, top, pz * inv, tiled ? px : 0, tiled ? pz : 0, st.topAffine, st.topLayer, st.topRgb, 255, sky, blk, flags, emission);
      }
    }
    if (top < minY) minY = top;
    if (top > maxY) maxY = top;
  };

  for (let gz = 0; gz < w; gz++) {
    for (let gx = 0; gx < w; gx++) {
      const i = gz * w + gx;
      const st = styles[i]!;
      if (st.empty) continue;
      const light = lights[i]!;
      const sky = (light >> 4) * 17;
      const blk = Math.max(light & 15, st.emission) * 17;
      const level = regionLevel[i]!;
      if (level) {
        // Drawn once, from the region's first cell.
        const n = 1 << level;
        if ((gx & (n - 1)) === 0 && (gz & (n - 1)) === 0) region(gx, gz, n, st, sky, blk);
        continue;
      }
      const x0 = gx * step;
      const z0 = gz * step;
      const top = st.top;
      const u = under[i];
      let ao: readonly number[] | undefined;
      if (!u && topAo[i] !== UNSHADED) {
        const packed = topAo[i]!;
        for (let c = 0; c < 4; c++) cornerAo[c] = (packed >>> (c * 8)) & 255;
        ao = cornerAo;
      }
      rect(1, top, x0, x0 + step, z0, z0 + step, st.topLayer, st.topRgb, st.topAffine, st.flags, sky, blk, st.emission * 17, ao);
      if (!u) {
        // Grounded column: walls toward every lower neighbour surface (or a fixed skirt at borders / holes).
        walls(gx, gz, -Infinity, top, st, sky, blk);
        continue;
      }
      // Floating deck: darker underside, walls that stop at the deck bottom.
      const deckFlags = FLAG_OPAQUE | (st.flags & (FLAG_WATER | FLAG_EMISSIVE));
      rect(0, u.deck, x0, x0 + step, z0, z0 + step, WHITE_LAYER, st.sideRgb, -1, deckFlags, Math.max(0, sky - 51), blk, st.emission * 17);
      walls(gx, gz, u.deck, top, st, sky, blk);
      const g = u.ground;
      if (!g) continue;
      // The real ground / sea surface beneath, joined to the surrounding terrain.
      const gl = u.groundLight;
      const gSky = (gl >> 4) * 17;
      const gBlk = Math.max(gl & 15, g.emission) * 17;
      rect(1, g.top, x0, x0 + step, z0, z0 + step, g.topLayer, g.topRgb, g.topAffine, g.flags, gSky, gBlk, g.emission * 17);
      walls(gx, gz, -Infinity, g.top, g, gSky, gBlk);
    }
  }
  const result: MeshResult = {
    scX,
    scZ,
    lod,
    yBase: writer.yBase,
    solid: { vertices: writer.take(), quads: writer.quads },
    cutout: { vertices: new ArrayBuffer(0), quads: 0 },
    translucent: { vertices: new ArrayBuffer(0), quads: 0 },
    minY: Math.floor(minY),
    maxY: Math.ceil(maxY),
    stats: { voxels, faces: writer.quads, mergedQuads: writer.quads },
  };
  if (scale !== 1) result.unitScale = scale;
  return result;
}

export function meshLodGrid(scX: number, scZ: number, g: LodGrid, pal: PaletteMapping, res: MeshResources, opts: LodOptions): MeshResult {
  const w = g.width;
  const styles: CellStyle[] = new Array(w * w);
  for (let i = 0; i < w * w; i++) styles[i] = cellStyle(g.states[i]!, g.biomes[i]!, g.heights[i]!, pal, res);
  const under: (Underlay | undefined)[] = new Array(w * w);
  const records = g.underlay ?? [];
  const lights = records.length ? g.lights.slice() : g.lights;
  for (const u of records) applyUnderlay(u, u.cell, styles, lights, under, pal, res);
  if (styles.every((st) => st.empty)) return emptyMesh(scX, scZ, g.lod);
  const legacy = new Uint8Array(w * w).fill(records.length === 0 ? 1 : 0);
  return meshCells(scX, scZ, g.lod, w, 64 / w, 1, styles, lights, w * w, under, legacy, opts.mergeFlat !== false);
}

/**
 * Merges the LOD grids of a span×span macro tile (`grids[localZ * span + localX]`, null = no superchunk) into
 * ONE mesh: one upload and one or two draw calls for 512×512 / 1024×1024 blocks. Neighbour heights and floating
 * underlays are read across superchunk borders, so only real height steps get a wall: no seam skirts inside the tile.
 * The result has `scX = mx·span`, `scZ = mz·span` and `unitScale = span`.
 */
export function meshMacroLodN(
  lod: number, span: number, mx: number, mz: number, grids: readonly (LodGrid | null | undefined)[],
  pal: PaletteMapping, res: MeshResources, opts: LodOptions,
): MeshResult {
  if (!Number.isInteger(lod) || lod < 1 || lod > 4) throw new RangeError('macro LOD must be 1..4');
  if (!Number.isInteger(span) || span < 1 || span > 16) throw new RangeError('macro span must be 1..16');
  if (grids.length !== span * span) throw new RangeError('macro grid count must be span²');
  const w = 64 >> lod;
  const W = w * span;
  const scX = mx * span, scZ = mz * span;
  const styles: CellStyle[] = new Array(W * W).fill(EMPTY_STYLE);
  const lights = new Uint8Array(W * W);
  const under: (Underlay | undefined)[] = new Array(W * W);
  const legacy = new Uint8Array(W * W);
  const scMaxY = new Int16Array(span * span).fill(-32768);
  let any = false, voxels = 0;
  for (let lz = 0; lz < span; lz++) {
    for (let lx = 0; lx < span; lx++) {
      const g = grids[lz * span + lx];
      if (!g) continue;
      if (g.lod !== lod || g.width !== w) throw new RangeError('macro grid LOD mismatch');
      voxels += w * w;
      let localMax = -32768;
      const isLegacy = !g.underlay?.length;
      for (let z = 0; z < w; z++) {
        const row = (lz * w + z) * W + lx * w;
        for (let x = 0; x < w; x++) {
          const i = z * w + x;
          styles[row + x] = cellStyle(g.states[i]!, g.biomes[i]!, g.heights[i]!, pal, res);
          lights[row + x] = g.lights[i]!;
          if (isLegacy) legacy[row + x] = 1;
        }
      }
      for (const u of g.underlay ?? []) {
        applyUnderlay(u, (lz * w + Math.floor(u.cell / w)) * W + lx * w + (u.cell % w), styles, lights, under, pal, res);
      }
      for (let z = 0; z < w; z++) {
        const row = (lz * w + z) * W + lx * w;
        for (let x = 0; x < w; x++) {
          const st = styles[row + x]!;
          if (st.empty) continue;
          any = true;
          const top = Math.ceil(st.top);
          if (top > localMax) localMax = top;
        }
      }
      if (localMax > -32768) scMaxY[lz * span + lx] = Math.max(-32767, Math.min(32767, localMax));
    }
  }
  if (!any) {
    const empty = emptyMesh(scX, scZ, lod);
    empty.unitScale = span;
    return empty;
  }
  const mesh = meshCells(scX, scZ, lod, W, 64 / w, span, styles, lights, voxels, under, legacy, opts.mergeFlat !== false);
  mesh.scMaxY = scMaxY;
  return mesh;
}
