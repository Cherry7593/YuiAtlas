/**
 * LOD1..4 far-field mesher: one top quad per grid cell (step 2/4/8/16) plus vertical skirts toward lower
 * neighbours and fixed-depth skirts on superchunk borders / beside empty cells, so mixed-LOD seams never
 * show background. Opaque cubes keep their tiled top texture; plants, leaves and other cut-out tops
 * use the texture's average colour; biome tint and recorded lighting are preserved.
 */
import { AFFINE_SIDE, AFFINE_TOP, DIR_AXIS, DIR_VEC, Fluid, QI, QI_EMISSION, QI_TEX, QI_TINT_KIND, QI_TINT_RGB, Track, WHITE_LAYER, tangentAxes } from '../resources/baked';
import type { LodGrid } from '../vmap/format';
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

/**
 * Meshes a `w×w` cell field (`step` blocks per cell). Positions are written in mesh units of `scale` blocks
 * (1 for a superchunk; the macro span for macro tiles) while heights stay in blocks and tiled (s, t) stay in
 * world blocks, so the 16-bit x/z of the 20-byte vertex covers 64·scale blocks without changing the format.
 * Skirts drop toward lower neighbours inside the field, and by a fixed depth at its border and beside holes.
 */
function meshCells(
  scX: number, scZ: number, lod: number, w: number, step: number, scale: number,
  styles: readonly CellStyle[], lights: Uint8Array, voxels: number,
): MeshResult {
  const writer = new VertexWriter(Math.min(w * w * 4 * 3, 1 << 18));
  let hLo = Infinity, hHi = -Infinity;
  for (let i = 0; i < w * w; i++) if (!styles[i]!.empty) { hLo = Math.min(hLo, styles[i]!.top); hHi = Math.max(hHi, styles[i]!.top); }
  const skirt = step * 2 + 6;
  writer.yBase = yBaseFor(hLo - skirt, hHi);
  let minY = Infinity;
  let maxY = -Infinity;
  const inv = 1 / scale, p = [0, 0, 0];

  const topAoCurve = [255, 222, 196, 176];
  const cornerAo = [255, 255, 255, 255];
  const rect = (
    wr: VertexWriter,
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
    const v = wr.beginQuad(), ord = RECT_ORDER[dir]!;
    p[axis] = plane;
    for (let k = 0; k < 4; k++) {
      const c = ord[k]!;
      const s = c === 1 || c === 2 ? s1 : s0;
      const t = c === 2 || c === 3 ? t1 : t0;
      p[sa] = s;
      p[ta] = t;
      const ao = aoCorners ? aoCorners[c]! : 255;
      // Flat-colour quads sample the white layer: their uv does not matter. Tiles repeat per world block.
      wr.vertex(v + k, p[0]! * inv, p[1]!, p[2]! * inv, affine < 0 ? 0 : s, affine < 0 ? 0 : t, affine, layer, rgb, ao, sky, blk, flags | dir, emission);
    }
  };

  const sideAo = [196, 196, 255, 255];
  const wallRect = (
    dir: number, plane: number, s0: number, s1: number, bottom: number, top: number,
    st: CellStyle, sky: number, blk: number, interior: boolean,
  ): void => {
    const useTex = interior && lod <= 2 && st.sideAffine >= 0 && top - bottom <= 120;
    const layer = useTex ? st.sideLayer : WHITE_LAYER;
    const rgb = useTex ? st.sideTint : st.sideRgb;
    const affine = useTex ? st.sideAffine : -1;
    const flags = (useTex ? FLAG_TILE : 0) | FLAG_OPAQUE | (st.flags & (FLAG_WATER | FLAG_EMISSIVE));
    rect(writer, dir, plane, s0, s1, bottom, top, layer, rgb, affine, flags, Math.max(0, sky - 17), blk, st.emission * 17, interior && lod <= 2 ? sideAo : undefined);
  };

  const floatBase = detectFloatingSpans(w, step, styles);
  const deckThick = Math.min(3, Math.max(1.5, step * 0.75));
  const groundTopOf = (idx: number): number => {
    const b = floatBase[idx]!;
    return b >= 0 ? styles[b]!.top : styles[idx]!.top;
  };
  const computeTopAo = (gx: number, gz: number, top: number): readonly number[] | undefined => {
    if (lod > 2) return undefined;
    const higher = (x: number, z: number): number =>
      x >= 0 && x < w && z >= 0 && z < w && !styles[z * w + x]!.empty && styles[z * w + x]!.top > top + 0.5 ? 1 : 0;
    // Corner order for dir=1 (UP, tangents x,z): 0=(x0,z0) 1=(x1,z0) 2=(x1,z1) 3=(x0,z1)
    const xm = higher(gx - 1, gz), xp = higher(gx + 1, gz), zm = higher(gx, gz - 1), zp = higher(gx, gz + 1);
    cornerAo[0] = topAoCurve[xm + zm + (xm && zm ? 1 : higher(gx - 1, gz - 1))]!;
    cornerAo[1] = topAoCurve[xp + zm + (xp && zm ? 1 : higher(gx + 1, gz - 1))]!;
    cornerAo[2] = topAoCurve[xp + zp + (xp && zp ? 1 : higher(gx + 1, gz + 1))]!;
    cornerAo[3] = topAoCurve[xm + zp + (xm && zp ? 1 : higher(gx - 1, gz + 1))]!;
    return cornerAo;
  };

  for (let gz = 0; gz < w; gz++) {
    for (let gx = 0; gx < w; gx++) {
      const i = gz * w + gx;
      const st = styles[i]!;
      if (st.empty) continue;
      const light = lights[i]!;
      const sky = (light >> 4) * 17;
      const blk = Math.max(light & 15, st.emission) * 17;
      const x0 = gx * step;
      const z0 = gz * step;
      const top = st.top;
      const baseIdx = floatBase[i]!;
      rect(writer, 1, top, x0, x0 + step, z0, z0 + step, st.topLayer, st.topRgb, st.topAffine, st.flags, sky, blk, st.emission * 17, baseIdx >= 0 ? undefined : computeTopAo(gx, gz, top));
      if (top > maxY) maxY = top;
      if (baseIdx >= 0) {
        // Floating linear span (railway / bridge): render a thin deck with underside instead of a full-height wall,
        // and continue the ground/water surface seamlessly underneath.
        const deckBottom = top - deckThick;
        rect(writer, 0, deckBottom, x0, x0 + step, z0, z0 + step, WHITE_LAYER, st.sideRgb, -1, FLAG_OPAQUE | (st.flags & (FLAG_WATER | FLAG_EMISSIVE)), Math.max(0, sky - 51), blk, st.emission * 17);
        for (let dir = 2; dir < 6; dir++) {
          const dv = DIR_VEC[dir]!;
          const nx = gx + dv[0];
          const nz = gz + dv[2];
          let bottom: number;
          const interior = !(nx < 0 || nx >= w || nz < 0 || nz >= w || styles[nz * w + nx]!.empty);
          if (!interior) bottom = deckBottom;
          else {
            const nt = styles[nz * w + nx]!.top;
            if (nt >= top) continue;
            bottom = Math.max(nt, deckBottom);
          }
          if (bottom < minY) minY = bottom;
          const plane = dir === 2 ? z0 : dir === 3 ? z0 + step : dir === 4 ? x0 : x0 + step;
          const s0 = dir < 4 ? x0 : z0;
          wallRect(dir, plane, s0, s0 + step, bottom, top, st, sky, blk, interior);
        }
        const base = styles[baseIdx]!;
        const bLight = lights[baseIdx]!;
        const bSky = (bLight >> 4) * 17;
        const bBlk = Math.max(bLight & 15, base.emission) * 17;
        const bTop = base.top;
        rect(writer, 1, bTop, x0, x0 + step, z0, z0 + step, base.topLayer, base.topRgb, base.topAffine, base.flags, bSky, bBlk, base.emission * 17);
        if (bTop < minY) minY = bTop;
        for (let dir = 2; dir < 6; dir++) {
          const dv = DIR_VEC[dir]!;
          const nx = gx + dv[0];
          const nz = gz + dv[2];
          let bottom: number;
          const interior = !(nx < 0 || nx >= w || nz < 0 || nz >= w || styles[nz * w + nx]!.empty);
          if (!interior) bottom = bTop - skirt;
          else {
            const nt = groundTopOf(nz * w + nx);
            if (nt >= bTop) continue;
            bottom = nt;
          }
          if (bottom < minY) minY = bottom;
          const plane = dir === 2 ? z0 : dir === 3 ? z0 + step : dir === 4 ? x0 : x0 + step;
          const s0 = dir < 4 ? x0 : z0;
          wallRect(dir, plane, s0, s0 + step, bottom, bTop, base, bSky, bBlk, interior);
        }
        continue;
      }
      // skirts: N(-z) S(+z) W(-x) E(+x)
      for (let dir = 2; dir < 6; dir++) {
        const dv = DIR_VEC[dir]!;
        const nx = gx + dv[0];
        const nz = gz + dv[2];
        let bottom: number;
        const interior = !(nx < 0 || nx >= w || nz < 0 || nz >= w || styles[nz * w + nx]!.empty);
        if (!interior) bottom = top - skirt;
        else {
          const nt = groundTopOf(nz * w + nx);
          if (nt >= top) continue;
          bottom = nt;
        }
        if (bottom < minY) minY = bottom;
        const plane = dir === 2 ? z0 : dir === 3 ? z0 + step : dir === 4 ? x0 : x0 + step;
        const s0 = dir < 4 ? x0 : z0;
        wallRect(dir, plane, s0, s0 + step, bottom, top, st, sky, blk, interior);
      }
      if (top < minY) minY = top;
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

export function meshLodGrid(scX: number, scZ: number, g: LodGrid, pal: PaletteMapping, res: MeshResources, _opts: LodOptions): MeshResult {
  const w = g.width;
  const styles: CellStyle[] = new Array(w * w);
  let any = false;
  for (let i = 0; i < w * w; i++) {
    const st = cellStyle(g.states[i]!, g.biomes[i]!, g.heights[i]!, pal, res);
    styles[i] = st;
    if (!st.empty) any = true;
  }
  if (!any) return emptyMesh(scX, scZ, g.lod);
  return meshCells(scX, scZ, g.lod, w, 64 / w, 1, styles, g.lights, w * w);
}

/**
 * Merges the LOD grids of a span×span macro tile (`grids[localZ * span + localX]`, null = no superchunk) into
 * ONE mesh: one upload and one or two draw calls for 512×512 / 1024×1024 blocks. Neighbour heights are read
 * across superchunk borders, so only real height steps get a wall: no seam skirts inside the tile.
 * The result has `scX = mx·span`, `scZ = mz·span` and `unitScale = span`.
 */
export function meshMacroLodN(
  lod: number, span: number, mx: number, mz: number, grids: readonly (LodGrid | null | undefined)[],
  pal: PaletteMapping, res: MeshResources, _opts: LodOptions,
): MeshResult {
  if (!Number.isInteger(lod) || lod < 1 || lod > 4) throw new RangeError('macro LOD must be 1..4');
  if (!Number.isInteger(span) || span < 1 || span > 16) throw new RangeError('macro span must be 1..16');
  if (grids.length !== span * span) throw new RangeError('macro grid count must be span²');
  const w = 64 >> lod;
  const W = w * span;
  const scX = mx * span, scZ = mz * span;
  const styles: CellStyle[] = new Array(W * W).fill(EMPTY_STYLE);
  const lights = new Uint8Array(W * W);
  const scMaxY = new Int16Array(span * span).fill(-32768);
  let any = false, voxels = 0;
  for (let lz = 0; lz < span; lz++) {
    for (let lx = 0; lx < span; lx++) {
      const g = grids[lz * span + lx];
      if (!g) continue;
      if (g.lod !== lod || g.width !== w) throw new RangeError('macro grid LOD mismatch');
      voxels += w * w;
      let localMax = -32768;
      for (let z = 0; z < w; z++) {
        const row = (lz * w + z) * W + lx * w;
        for (let x = 0; x < w; x++) {
          const i = z * w + x;
          const st = cellStyle(g.states[i]!, g.biomes[i]!, g.heights[i]!, pal, res);
          styles[row + x] = st;
          lights[row + x] = g.lights[i]!;
          if (!st.empty) {
            any = true;
            const top = Math.ceil(st.top);
            if (top > localMax) localMax = top;
          }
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
  const mesh = meshCells(scX, scZ, lod, W, 64 / w, span, styles, lights, voxels);
  mesh.scMaxY = scMaxY;
  return mesh;
}
