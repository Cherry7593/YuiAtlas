/**
 * LOD1..4 far-field mesher: one top quad per grid cell (step 2/4/8/16) plus vertical skirts toward lower
 * neighbours and fixed-depth skirts on superchunk borders / beside empty cells, so mixed-LOD seams never
 * show background. Opaque cubes keep their tiled top texture; plants, leaves and other cut-out tops
 * use the texture's average colour; biome tint and recorded lighting are preserved.
 */
import { AFFINE_TOP, DIR_VEC, Fluid, QI, QI_EMISSION, QI_TEX, QI_TINT_KIND, QI_TINT_RGB, Track, WHITE_LAYER, tangentAxes } from '../resources/baked';
import type { LodGrid } from '../vmap/format';
import { tintColor } from './lod0';
import type { MeshResources, PaletteMapping } from './palette';
import { FLAG_EMISSIVE, FLAG_OPAQUE, FLAG_TILE, FLAG_WATER, VertexWriter, emptyMesh, yBaseFor, type MeshResult } from './vertex';

/** Rect corners 0=(s0,t0) 1=(s1,t0) 2=(s1,t1) 3=(s0,t1) in CCW-from-outside order per direction. */
const ORDER: number[][] = [];
for (let d = 0; d < 6; d++) {
  const [sa, ta] = tangentAxes(d);
  const at = (c: number) => {
    const p = [0, 0, 0];
    p[sa] = c === 1 || c === 2 ? 1 : 0;
    p[ta] = c === 2 || c === 3 ? 1 : 0;
    return p;
  };
  const a = at(0);
  const b = at(1);
  const c = at(2);
  const u = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!];
  const v = [c[0]! - a[0]!, c[1]! - a[1]!, c[2]! - a[2]!];
  const nrm = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
  const dv = DIR_VEC[d]!;
  ORDER.push(nrm[0]! * dv[0] + nrm[1]! * dv[1] + nrm[2]! * dv[2] > 0 ? [0, 1, 2, 3] : [0, 3, 2, 1]);
}

const LAVA_RGB = 0xd96415;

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
  const st: CellStyle = { empty: false, top: h + 1, topLayer: WHITE_LAYER, topRgb: 0x808080, topAffine: -1, sideRgb: 0x707070, flags: 0, emission: 0 };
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
  } else st.sideRgb = st.topRgb;
  return st;
}

const EMPTY_STYLE: CellStyle = { empty: true, top: 0, topLayer: WHITE_LAYER, topRgb: 0, topAffine: -1, sideRgb: 0, flags: 0, emission: 0 };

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
  const inv = 1 / scale;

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
  ): void => {
    const [sa, ta] = tangentAxes(dir);
    const axis = dir < 2 ? 1 : dir < 4 ? 2 : 0;
    const v = wr.beginQuad();
    const ord = ORDER[dir]!;
    const p = [0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const c = ord[k]!;
      const s = c === 1 || c === 2 ? s1 : s0;
      const t = c === 2 || c === 3 ? t1 : t0;
      p[axis] = plane;
      p[sa] = s;
      p[ta] = t;
      // Flat-colour quads sample the white layer: their uv does not matter. Tiles repeat per world block.
      wr.vertex(v + k, p[0]! * inv, p[1]!, p[2]! * inv, affine < 0 ? 0 : s, affine < 0 ? 0 : t, affine, layer, rgb, 255, sky, blk, flags | dir, emission);
    }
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
      rect(writer, 1, top, x0, x0 + step, z0, z0 + step, st.topLayer, st.topRgb, st.topAffine, st.flags, sky, blk, st.emission * 17);
      if (top > maxY) maxY = top;
      // skirts: N(-z) S(+z) W(-x) E(+x)
      for (const dir of [2, 3, 4, 5]) {
        const dv = DIR_VEC[dir]!;
        const nx = gx + dv[0];
        const nz = gz + dv[2];
        let bottom: number;
        if (nx < 0 || nx >= w || nz < 0 || nz >= w || styles[nz * w + nx]!.empty) bottom = top - skirt;
        else {
          const nt = styles[nz * w + nx]!.top;
          if (nt >= top) continue;
          bottom = nt;
        }
        if (bottom < minY) minY = bottom;
        const plane = dir === 2 ? z0 : dir === 3 ? z0 + step : dir === 4 ? x0 : x0 + step;
        const [sa] = tangentAxes(dir);
        const s0 = sa === 0 ? x0 : z0;
        rect(writer, dir, plane, s0, s0 + step, bottom, top, WHITE_LAYER, st.sideRgb, -1, FLAG_OPAQUE | (st.flags & (FLAG_WATER | FLAG_EMISSIVE)), Math.max(0, sky - 17), blk, st.emission * 17);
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
  let any = false, voxels = 0;
  for (let lz = 0; lz < span; lz++) {
    for (let lx = 0; lx < span; lx++) {
      const g = grids[lz * span + lx];
      if (!g) continue;
      if (g.lod !== lod || g.width !== w) throw new RangeError('macro grid LOD mismatch');
      voxels += w * w;
      for (let z = 0; z < w; z++) {
        const row = (lz * w + z) * W + lx * w;
        for (let x = 0; x < w; x++) {
          const i = z * w + x;
          const st = cellStyle(g.states[i]!, g.biomes[i]!, g.heights[i]!, pal, res);
          styles[row + x] = st;
          lights[row + x] = g.lights[i]!;
          if (!st.empty) any = true;
        }
      }
    }
  }
  if (!any) {
    const empty = emptyMesh(scX, scZ, lod);
    empty.unitScale = span;
    return empty;
  }
  return meshCells(scX, scZ, lod, W, 64 / w, span, styles, lights, voxels);
}
