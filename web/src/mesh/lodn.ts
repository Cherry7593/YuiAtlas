/**
 * LOD1..4 far-field mesher: one top quad per grid cell (step 2/4/8/16) plus vertical skirts toward lower
 * neighbours and fixed-depth skirts on superchunk borders / beside empty cells, so mixed-LOD seams never
 * show background. Flat, uniform areas (oceans, plains, plateaus) collapse into aligned regions drawn as one
 * surface, without ever leaving a T-junction (see `flatRegions` in `lodRegions.ts`). Opaque cubes keep their tiled top texture; plants, leaves and other cut-out tops
 * use the texture's average colour; biome tint and recorded lighting are preserved.
 */
import { DIR_AXIS, DIR_VEC, WHITE_LAYER, tangentAxes } from '../resources/baked';
import type { LodGrid } from '../vmap/format';
import { RECT_ORDER } from './surface';
import { applyUnderlay, cellStyle, EMPTY_STYLE, type CellStyle, type Underlay } from './lodStyles';
import { detectFloatingSpans } from './lodSpans';
import { flatRegions, groundedTopAo, MERGE_BLOCKS, UNSHADED } from './lodRegions';
import type { MeshResources, PaletteMapping } from './palette';
import { FLAG_EMISSIVE, FLAG_OPAQUE, FLAG_TILE, FLAG_WATER, VertexWriter, emptyMesh, yBaseFor, type MeshResult } from './vertex';

export { MERGE_BLOCKS } from './lodRegions';

interface LodOptions {
  skyDefault: number;
  /**
   * false = one quad per cell, never a merged flat region: the reference output the merged mesh must cover
   * identically (regression tests, diagnostics). Default true.
   */
  mergeFlat?: boolean;
}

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
  under: (Underlay | undefined)[], legacy: Uint8Array, skyDefault: number, mergeFlat = true,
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

  const topAo = groundedTopAo(w, lod, styles, under, cornerAo);
  const maxCells = Math.min(w, Math.floor(MERGE_BLOCKS / step));
  const regionLevel = flatRegions(w, maxCells, mergeFlat, styles, lights, under, topAo);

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
      // Top-surface cells in an open-sky world sit directly beneath the sky; Minecraft stores sky light in the
      // air voxel above an opaque block rather than inside the block itself, so recorded sky=0 on a top cell
      // falls back to opts.skyDefault to match LOD0's top-face sampling while preserving non-zero recorded sky.
      const recordedSky = light >> 4;
      const sky = (recordedSky > 0 ? recordedSky : skyDefault) * 17;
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
  return meshCells(scX, scZ, g.lod, w, 64 / w, 1, styles, lights, w * w, under, legacy, opts.skyDefault, opts.mergeFlat !== false);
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
          // Styles are immutable. Match a run or the preceding row within this grid, before
          // underlays replace individual entries. Light and occlusion stay per cell.
          const state = g.states[i]!, biome = g.biomes[i]!, h = g.heights[i]!;
          const prev = x && state === g.states[i - 1] && biome === g.biomes[i - 1] && h === g.heights[i - 1] ? 1
            : z && state === g.states[i - w] && biome === g.biomes[i - w] && h === g.heights[i - w] ? W : 0;
          styles[row + x] = prev ? styles[row + x - prev]! : cellStyle(state, biome, h, pal, res);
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
  const mesh = meshCells(scX, scZ, lod, W, 64 / w, span, styles, lights, voxels, under, legacy, opts.skyDefault, opts.mergeFlat !== false);
  mesh.scMaxY = scMaxY;
  return mesh;
}
