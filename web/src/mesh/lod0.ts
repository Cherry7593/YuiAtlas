/**
 * LOD0 exact-surface mesher (dual track + fluids) for one 64×64 superchunk.
 *
 * VMAP stores exposed voxels only. A missing voxel may be air, fluid, or unrecorded
 * terrain; it is not enough evidence to hide a face. Only recorded neighbours cull.
 *
 * - `cube` track → 6-direction greedy meshing with 4-corner AO, smooth light and biome tint.
 * - `custom` track → baked quads (variants by vanilla position hash, multipart parts) with cullfaces.
 * - fluids → top / side / bottom faces culled against solids and the same fluid, greedy merged.
 */
import {
  DIR_VEC,
  Fluid,
  QI,
  QI_AO,
  QI_CULL,
  QI_DIR,
  QI_EMISSION,
  QI_LAYER,
  QI_SHADE,
  QI_TEX,
  QI_TINT_KIND,
  QI_TINT_RGB,
  QF,
  DIR_AXIS,
  Track,
  WHITE_LAYER,
  tangentAxes,
  type CompiledBlock,
} from '../resources/baked';
import type { BiomeColors } from '../resources/biomes';
import type { Lod0Section } from '../vmap/format';
import type { MeshResources, PaletteMapping } from './palette';
import { LegacyRandom, chooseQuads } from './random';
import {
  FLAG_EMISSIVE,
  FLAG_TILE,
  FLAG_WATER,
  VertexWriter,
  type MeshResult,
  emptyMesh,
  yBaseFor,
} from './vertex';
import { AO_CURVE, AREA, Faces, WIDTH, mergeFaces } from './lod0Faces';
import { cornerSampler } from './lod0Lighting';
import { LAVA_RGB, tintColor } from './surface';

const faces = new Faces();
const random = new LegacyRandom();
const chosen: number[] = [];
// Like the face scratch, local to one synchronous worker. Zero means absent; store voxel index + 1.
let dense = new Uint16Array(0);
const MAX_GRID_CELLS = 128 * AREA; // at most 1 MiB per worker, allocated on demand

interface Lod0Options {
  /** Sky light assumed for open cells (15 overworld/end, 0 nether). */
  skyDefault: number;
}

export function meshLod0(
  scX: number,
  scZ: number,
  sections: readonly Lod0Section[],
  pal: PaletteMapping,
  res: MeshResources,
  opts: Lod0Options,
): MeshResult {
  if (sections.length === 0) return emptyMesh(scX, scZ, 0);
  const blocks = pal.blocks;
  const Q = res.quads;
  const qi = Q.i;
  const qf = Q.f;

  const total = sections.reduce((sum, section) => sum + section.positions.length, 0);
  if (total === 0) return emptyMesh(scX, scZ, 0);
  const vx = new Uint8Array(total);
  const vy = new Int32Array(total);
  const vz = new Uint8Array(total);
  const vBlock = new Uint32Array(total);
  const vLight = new Uint8Array(total);
  const vBiome = new Uint32Array(total);
  const colTop = new Int32Array(AREA).fill(-2147483648);
  const colHasWater = new Uint8Array(AREA);
  let anyPureWater = false, hasBlockLight = false;
  const column = (x: number, z: number): number => z * WIDTH + x;
  let n = 0, yLo = Infinity, yHi = -Infinity;
  for (const s of sections) {
    const ox = s.localCx * 16;
    const oz = s.localCz * 16;
    const oy = s.sectionY * 16;
    for (let i = 0; i < s.positions.length; i++) {
      const p = s.positions[i]!;
      const lx = p & 15;
      const lz = (p >> 4) & 15;
      const ly = p >> 8;
      const x = ox + lx;
      const z = oz + lz;
      const y = oy + ly;
      if (y < yLo) yLo = y;
      if (y > yHi) yHi = y;
      const stateId = s.states[i]!;
      vx[n] = x;
      vy[n] = y;
      vz[n] = z;
      vBlock[n] = stateId;
      vLight[n] = s.lights[i]!;
      if ((vLight[n]! & 15) > 1) hasBlockLight = true;
      vBiome[n] = s.biomes[((ly >> 2) * 4 + (lz >> 2)) * 4 + (lx >> 2)]!;
      n++;
      const c = column(x, z);
      if (y > colTop[c]!) colTop[c] = y;
      const blk = blocks[stateId];
      if (blk && blk.track === Track.FLUID && blk.fluid === Fluid.WATER) {
        colHasWater[c] = 1;
        anyPureWater = true;
      }
    }
  }
  // Neighbour and corner lighting probe this grid many times per face. Use direct addressing
  // for ordinary relief; sparse towers and exotic signed heights never allocate across a gap.
  const cells = (yHi - yLo + 1) * AREA;
  const sparse = n > 0xffff || cells > Math.min(MAX_GRID_CELLS, n * 128) ? new Map<number, number>() : null;
  if (!sparse) {
    if (dense.length < cells) dense = new Uint16Array(2 ** Math.ceil(Math.log2(cells)));
    else dense.fill(0, 0, cells);
  }
  for (let i = 0; i < n; i++) {
    const key = (vy[i]! - yLo) * AREA + column(vx[i]!, vz[i]!);
    if (sparse) sparse.set(key, i);
    else dense[key] = i + 1;
  }
  const inside = (x: number, z: number): boolean => x >= 0 && x < WIDTH && z >= 0 && z < WIDTH;
  // For columns containing a pure water block, sort recorded voxels by Y so unrecorded interior
  // cells between a water surface and seabed/plants below are recognized as culled internal water.
  let waterCols: number[][] | null = null;
  if (anyPureWater) {
    waterCols = new Array(AREA);
    for (let i = 0; i < n; i++) {
      const c = column(vx[i]!, vz[i]!);
      if (!colHasWater[c]) continue;
      let list = waterCols[c];
      if (!list) waterCols[c] = list = [];
      list.push(i);
    }
    for (let c = 0; c < AREA; c++) {
      const list = waterCols[c];
      if (list && list.length > 1) list.sort((a, b) => vy[a]! - vy[b]!);
    }
  }
  const isSubmergedWater = (x: number, y: number, z: number): boolean => {
    if (!waterCols || !inside(x, z)) return false;
    const list = waterCols[column(x, z)];
    if (!list || y <= vy[list[0]!]!) return false;
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (vy[list[mid]!]! <= y) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= list.length) return false;
    const above = blocks[vBlock[list[lo]!]!]!;
    return above.track === Track.FLUID && above.fluid === Fluid.WATER;
  };
  const voxelAt = (x: number, y: number, z: number): number | undefined => {
    if (y < yLo || y > yHi || !inside(x, z)) return undefined;
    const key = (y - yLo) * AREA + column(x, z);
    if (sparse) return sparse.get(key);
    const entry = dense[key]!;
    return entry ? entry - 1 : undefined;
  };
  const blockAt = (x: number, y: number, z: number): CompiledBlock | undefined => {
    const v = voxelAt(x, y, z);
    return v === undefined ? undefined : blocks[vBlock[v]!];
  };
  const fluidAt = (x: number, y: number, z: number): number => {
    const b = blockAt(x, y, z);
    if (!b) return isSubmergedWater(x, y, z) ? Fluid.WATER : Fluid.NONE;
    // Full solid-shape translucent cubes (ice, glass, ...) sit flush against water: cap and cull the
    // adjacent water face so frozen lakes and aquariums never overdraw water on top of ice/glass.
    return b.opaque || (b.track === Track.CUBE && b.selfCull) ? -1 : b.fluid;
  };

  /** One grid lookup for both occlusion and recorded light. The centre is never masked. */
  const cellLight = (x: number, y: number, z: number, own: number | undefined, checkOpaque: boolean): number => {
    const v = voxelAt(x, y, z);
    if (v !== undefined) return checkOpaque && blocks[vBlock[v]!]?.opaque ? -1 : vLight[v]!;
    if (own !== undefined) return own;
    const cx = Math.max(0, Math.min(WIDTH - 1, x));
    const cz = Math.max(0, Math.min(WIDTH - 1, z));
    const sky = y > colTop[column(cx, cz)]! ? opts.skyDefault : 0;
    // Missing cells receive at most a neighbour's block light minus one.
    if (!hasBlockLight) return sky << 4;
    let block = 0;
    for (const [dx, dy, dz] of DIR_VEC) {
      const neighbour = voxelAt(x + dx, y + dy, z + dz);
      if (neighbour !== undefined) block = Math.max(block, (vLight[neighbour]! & 15) - 1);
    }
    return (sky << 4) | block;
  };

  // corner sampling scratch
  const cSky = [0, 0, 0, 0];
  const cBlk = [0, 0, 0, 0];
  const cAo = [3, 3, 3, 3];
  const sampleCorners = cornerSampler(cellLight, cSky, cBlk, cAo);
  const facePos = [0, 0, 0], aoValues = [0, 0, 0, 0];

  const writers = [new VertexWriter(4096), new VertexWriter(1024), new VertexWriter(1024)];
  const yBase = yBaseFor(yLo, yHi + 1);
  for (const w of writers) w.yBase = yBase;
  faces.reset();
  let faceCount = 0;
  const subCount = new Uint32Array(6);
  let minY = Infinity;
  let maxY = -Infinity;
  const boundY = (y: number): void => {
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  };

  const addFace = (
    dir: number,
    x: number,
    y: number,
    z: number,
    sub: number,
    quad: number,
    layer: number,
    tex: number,
    tint: number,
    flags: number,
    emission: number,
    height: number,
    useAo: boolean,
    fallback: number | undefined,
  ): void => {
    const dv = DIR_VEC[dir]!;
    sampleCorners(x + dv[0], y + dv[1], z + dv[2], dir, useAo, fallback);
    const f = faces.push();
    const [sa, ta] = tangentAxes(dir);
    const axis = DIR_AXIS[dir]!;
    const p = facePos;
    p[0] = x; p[1] = y; p[2] = z;
    faces.dir[f] = dir;
    faces.sub[f] = sub;
    faces.slice[f] = p[axis]!;
    faces.s[f] = p[sa]!;
    faces.t[f] = p[ta]!;
    faces.quad[f] = quad;
    faces.layer[f] = layer;
    faces.tex[f] = tex;
    faces.tint[f] = tint;
    faces.flags[f] = flags;
    faces.emis[f] = emission;
    faces.height[f] = height;
    faces.ao[f] = cAo[0]! | (cAo[1]! << 2) | (cAo[2]! << 4) | (cAo[3]! << 6);
    faces.sky[f] = (cSky[0]! | (cSky[1]! << 8) | (cSky[2]! << 16) | (cSky[3]! << 24)) >>> 0;
    faces.blk[f] = (cBlk[0]! | (cBlk[1]! << 8) | (cBlk[2]! << 16) | (cBlk[3]! << 24)) >>> 0;
    const uni =
      cAo[0] === cAo[1] && cAo[1] === cAo[2] && cAo[2] === cAo[3] &&
      cSky[0] === cSky[1] && cSky[1] === cSky[2] && cSky[2] === cSky[3] &&
      cBlk[0] === cBlk[1] && cBlk[1] === cBlk[2] && cBlk[2] === cBlk[3];
    faces.uniform[f] = uni ? 1 : 0;
    faceCount++;
  };

  // Boundary overlays can be hidden by a recorded solid even without cullface.
  // Do not apply this rule to interior or protruding quads.
  const onBoundary = (q: number, dir: number): boolean => {
    const axis = DIR_AXIS[dir]!;
    const plane = dir & 1;
    for (let v = 0; v < 4; v++) {
      const at = q * QF + v * 3;
      if (Math.abs(qf[at + axis]! - plane) > 1e-4) return false;
      for (let a = 0; a < 3; a++) {
        const p = qf[at + a]!;
        if (p < -1e-4 || p > 1 + 1e-4) return false;
      }
    }
    return true;
  };

  // ---------------------------------------------------------------- per-voxel geometry
  for (let i = 0; i < n; i++) {
    const b = blocks[vBlock[i]!]!;
    const x = vx[i]!;
    const y = vy[i]!;
    const z = vz[i]!;
    const biome = pal.biomes[vBiome[i]!];
    const own = vLight[i]!;
    // Zero sky in an opaque block is not a reading of the air lighting its face.
    const fallback = !b.opaque || (own >> 4) !== 0 ? own : undefined;
    if (b.track === Track.CUBE || b.track === Track.CUSTOM) {
      chooseQuads(b.alts, b.parts, scX * WIDTH + x, y, scZ * WIDTH + z, random, chosen);
      subCount.fill(0);
      for (const q of chosen) {
        const o = q * QI;
        const dir = qi[o + QI_DIR]!;
        const cull = qi[o + QI_CULL]!;
        const explicitCull = cull >= 0 && cull < 6;
        const boundary = dir >= 0 && dir < 6 && (Q.tileable[q] !== 0 || onBoundary(q, dir));
        // Custom models (stairs, rails, ...) follow the baked cullface only; a missing cullface never culls.
        const boundaryCull = boundary && b.track === Track.CUBE;
        if (explicitCull || boundaryCull) {
          const cullDir = explicitCull ? cull : dir;
          const dv = DIR_VEC[cullDir]!;
          const nx = x + dv[0], ny = y + dv[1], nz = z + dv[2];
          // Continuous translucent sheets (frozen ocean ice, stained-glass roofs) must not draw double vertical
          // walls on 64x64 superchunk borders; keep outward walls of freestanding 1-block walls (air inward).
          if (cullDir >= 2 && explicitCull && b.selfCull && qi[o + QI_LAYER] === 2 && !inside(nx, nz)) {
            const inward = blockAt(x - dv[0], y, z - dv[2]);
            if (inward && (inward.blockId === b.blockId || b.blockId === 'minecraft:ice')) continue;
          }
          const nb = blockAt(nx, ny, nz);
          if (nb?.opaque || (explicitCull && b.selfCull && nb?.blockId === b.blockId)) continue;
        }
        const tintKind = qi[o + QI_TINT_KIND]!;
        const tint = tintColor(tintKind, qi[o + QI_TINT_RGB]!, biome);
        const shade = qi[o + QI_SHADE]!;
        const emission = qi[o + QI_EMISSION]!;
        const layer = qi[o + QI_LAYER]!;
        const tex = qi[o + QI_TEX]!;
        let flags = (shade >= 0 && shade < 6 ? shade : dir) & 7;
        if (emission > 0) flags |= FLAG_EMISSIVE;
        const useAo = qi[o + QI_AO]! !== 0;
        const sub = b.track === Track.CUBE && boundary ? subCount[dir]!++ : 0;
        if (b.track === Track.CUBE && boundary && (cull === dir || !explicitCull) && Q.tileable[q]) {
          addFace(dir, x, y, z, sub, q, layer, tex, tint, flags | FLAG_TILE, emission, 16, useAo, fallback);
          continue;
        }
        emitQuad(q, x, y, z, dir, boundary, sub, tint, flags, emission, layer, tex, own, fallback, useAo);
      }
    }
    if (b.fluid !== Fluid.NONE) emitFluid(b, x, y, z, biome, own);
  }

  function emitQuad(
    q: number, x: number, y: number, z: number, dir: number, boundary: boolean, sub: number,
    tint: number, flags: number, emission: number, layer: number, tex: number,
    own: number, fallback: number | undefined, useAo: boolean,
  ): void {
    const dv = DIR_VEC[dir];
    const [sa, ta] = dv ? tangentAxes(dir) : [0, 2] as const;
    if (dv && (boundary || useAo)) {
      // Interior model quads sample around their own voxel, not the next layer.
      const front = boundary ? 1 : 0;
      sampleCorners(x + front * dv[0], y + front * dv[1], z + front * dv[2], dir, useAo, boundary ? fallback : own);
    } else {
      cSky.fill((own >> 4) * 17);
      cBlk.fill((own & 15) * 17);
      cAo.fill(3);
    }
    const w = writers[layer] ?? writers[0]!;
    const v0 = w.beginQuad();
    const fo = q * QF;
    const em = Math.max(0, Math.min(15, emission)) * 17;
    const offset = sub / 256;
    for (let k = 0; k < 4; k++) aoValues[k] = AO_CURVE[cAo[k]!]!;
    for (let k = 0; k < 4; k++) {
      const p = fo + k * 3;
      const s = Math.max(0, Math.min(1, qf[p + sa]!));
      const t = Math.max(0, Math.min(1, qf[p + ta]!));
      const interp = (values: readonly number[]): number => Math.round(
        (1 - t) * ((1 - s) * values[0]! + s * values[1]!) + t * ((1 - s) * values[3]! + s * values[2]!),
      );
      const py = y + qf[p + 1]! + offset * (dv?.[1] ?? 0);
      boundY(py);
      w.vertex(
        v0 + k, x + qf[p]! + offset * (dv?.[0] ?? 0), py, z + qf[p + 2]! + offset * (dv?.[2] ?? 0),
        qf[fo + 12 + k * 2]!, qf[fo + 12 + k * 2 + 1]!, -1, tex, tint,
        interp(aoValues), interp(cSky), Math.max(interp(cBlk), em), flags, em,
      );
    }
    faceCount++;
  }

  function emitFluid(b: CompiledBlock, x: number, y: number, z: number, biome: BiomeColors | undefined, own: number): void {
    const kind = b.fluid;
    const above = fluidAt(x, y + 1, z);
    const lvl = b.track === Track.FLUID ? b.level : 0;
    // Same fluid or a recorded solid directly above: no free surface, so the column is full height.
    const capped = above === kind || above < 0;
    const h = capped ? 16 : lvl === 0 || lvl >= 8 ? 14 : Math.max(2, Math.round(((8 - lvl) / 9) * 16));
    const water = kind === Fluid.WATER;
    const layer = water ? 2 : 0;
    const still = water ? res.fluids.waterStill : res.fluids.lavaStill;
    const flow = water ? res.fluids.waterFlow : res.fluids.lavaFlow;
    // Without a resource pack the sprite is the white layer, so lava needs its own colour.
    const tint = water ? tintColor(4, 0, biome) : still === WHITE_LAYER ? LAVA_RGB : 0xffffff;
    const base = (water ? FLAG_WATER : FLAG_EMISSIVE) | FLAG_TILE;
    const emission = water ? 0 : 15;
    for (let d = 0; d < 6; d++) {
      const dv = DIR_VEC[d]!;
      const nx = x + dv[0], ny = y + dv[1], nz = z + dv[2];
      // Continuous water (still / flowing, not falling waterfalls) must not draw vertical walls on
      // superchunk borders, or neighbouring ocean tiles stack bright Fresnel seams on every 64-block grid.
      if (d >= 2 && water && lvl < 8 && !inside(nx, nz)) continue;
      const nf = d === 1 ? above : fluidAt(nx, ny, nz);
      if (nf === kind || nf < 0) continue;
      // A partial surface can still be visible through the gap under a solid above.
      const quad = -1 - kind * 8 - d;
      addFace(d, x, y, z, 3, quad, layer, d < 2 ? still : flow, tint, base | d, emission, d === 1 ? h : 16, false, own);
      if (d === 1 && water) {
        // underside of the surface, visible from below the water
        addFace(0, x, y + 1, z, 2, quad - 64, layer, still, tint, base, emission, h, false, own);
        const f = faces.n - 1;
        faces.slice[f] = y; // same plane as the top face
        faces.height[f] = 100 + h; // marker: underside at y + h/16
      } else if (d >= 2 && h < 16) {
        faces.height[faces.n - 1] = 200 + h; // side of a partial-height fluid
      }
    }
  }

  mergeFaces(faces, Q.affine, writers, boundY);
  if (faceCount === 0) return emptyMesh(scX, scZ, 0);
  const out = (w: VertexWriter) => ({ vertices: w.take(), quads: w.quads });
  return {
    scX,
    scZ,
    lod: 0,
    yBase,
    solid: out(writers[0]!),
    cutout: out(writers[1]!),
    translucent: out(writers[2]!),
    minY: Math.floor(minY),
    maxY: Math.ceil(maxY),
    stats: { voxels: n, faces: faceCount, mergedQuads: writers.reduce((sum, w) => sum + w.quads, 0) },
  };
}
