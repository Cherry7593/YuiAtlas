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
  AFFINE_SIDE,
  AFFINE_TOP,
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

const LAVA_RGB = 0xd96415;
const AO_CURVE = [107, 158, 209, 255];
const WIDTH = 64;
const AREA = WIDTH * WIDTH;

// Tangents (x,z), (x,y), (z,y): outward-facing winding for down/up, north/south, west/east.
const CCW = [0, 1, 2, 3], CW = [0, 3, 2, 1];
export const RECT_ORDER = [CCW, CW, CW, CCW, CCW, CW];

/** Growable struct-of-arrays face list for greedy meshing. */
class Faces {
  n = 0;
  cap = 0;
  dir = new Uint8Array(0);
  sub = new Uint32Array(0);
  slice = new Int32Array(0);
  s = new Int32Array(0);
  t = new Int32Array(0);
  quad = new Int32Array(0);
  ao = new Uint8Array(0);
  sky = new Uint32Array(0);
  blk = new Uint32Array(0);
  tint = new Uint32Array(0);
  uniform = new Uint8Array(0);
  layer = new Uint8Array(0);
  height = new Uint8Array(0);
  flags = new Uint8Array(0);
  emis = new Uint8Array(0);
  tex = new Uint16Array(0);

  reset(): void {
    this.n = 0;
  }

  push(): number {
    if (this.n >= this.cap) this.grow();
    return this.n++;
  }

  private grow(): void {
    const cap = Math.max(1024, this.cap * 2);
    const g = <T extends Uint8Array | Int32Array | Uint32Array | Uint16Array>(a: T, C: new (n: number) => T): T => {
      const b = new C(cap);
      b.set(a as never);
      return b;
    };
    this.dir = g(this.dir, Uint8Array);
    this.sub = g(this.sub, Uint32Array);
    this.slice = g(this.slice, Int32Array);
    this.s = g(this.s, Int32Array);
    this.t = g(this.t, Int32Array);
    this.quad = g(this.quad, Int32Array);
    this.ao = g(this.ao, Uint8Array);
    this.sky = g(this.sky, Uint32Array);
    this.blk = g(this.blk, Uint32Array);
    this.tint = g(this.tint, Uint32Array);
    this.uniform = g(this.uniform, Uint8Array);
    this.layer = g(this.layer, Uint8Array);
    this.height = g(this.height, Uint8Array);
    this.flags = g(this.flags, Uint8Array);
    this.emis = g(this.emis, Uint8Array);
    this.tex = g(this.tex, Uint16Array);
    this.cap = cap;
  }
}

const faces = new Faces();
const random = new LegacyRandom();
const chosen: number[] = [];

export interface Lod0Options {
  /** Sky light assumed for open cells (15 overworld/end, 0 nether). */
  skyDefault: number;
}

export function tintColor(kind: number, rgb: number, c: BiomeColors | undefined): number {
  switch (kind) {
    case 1:
      return c ? c.grass : 0x91bd59;
    case 2:
      return c ? c.foliage : 0x77ab2f;
    case 3:
      return c ? c.dryFoliage : 0xa0a069;
    case 4:
      return c ? c.water : 0x3f76e4;
    case 5:
      return rgb & 0xffffff;
    default:
      return 0xffffff;
  }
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
  const qa = Q.affine;

  // Index only recorded voxels. Use arithmetic, not 32-bit shifts, for signed world Y.
  const total = sections.reduce((sum, section) => sum + section.positions.length, 0);
  if (total === 0) return emptyMesh(scX, scZ, 0);
  const grid = new Map<number, number>();
  const vx = new Uint8Array(total);
  const vy = new Int32Array(total);
  const vz = new Uint8Array(total);
  const vBlock = new Uint32Array(total);
  const vLight = new Uint8Array(total);
  const vBiome = new Uint32Array(total);
  const colTop = new Int32Array(AREA).fill(-2147483648);
  const colHasWater = new Uint8Array(AREA);
  let anyPureWater = false;
  const column = (x: number, z: number): number => z * WIDTH + x;
  const key = (x: number, y: number, z: number): number => y * AREA + column(x, z);
  let n = 0;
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
      const stateId = s.states[i]!;
      vx[n] = x;
      vy[n] = y;
      vz[n] = z;
      vBlock[n] = stateId;
      vLight[n] = s.lights[i]!;
      vBiome[n] = s.biomes[((ly >> 2) * 4 + (lz >> 2)) * 4 + (lx >> 2)]!;
      grid.set(key(x, y, z), n++);
      const c = column(x, z);
      if (y > colTop[c]!) colTop[c] = y;
      const blk = blocks[stateId];
      if (blk && blk.track === Track.FLUID && blk.fluid === Fluid.WATER) {
        colHasWater[c] = 1;
        anyPureWater = true;
      }
    }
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
  const voxelAt = (x: number, y: number, z: number): number | undefined =>
    inside(x, z) ? grid.get(key(x, y, z)) : undefined;
  const blockAt = (x: number, y: number, z: number): CompiledBlock | undefined => {
    const v = voxelAt(x, y, z);
    return v === undefined ? undefined : blocks[vBlock[v]!];
  };
  const occludes = (x: number, y: number, z: number): number => blockAt(x, y, z)?.opaque ? 1 : 0;
  const fluidAt = (x: number, y: number, z: number): number => {
    const b = blockAt(x, y, z);
    if (!b) return isSubmergedWater(x, y, z) ? Fluid.WATER : Fluid.NONE;
    // Full solid-shape translucent cubes (ice, glass, ...) sit flush against water: cap and cull the
    // adjacent water face so frozen lakes and aquariums never overdraw water on top of ice/glass.
    return b.opaque || (b.track === Track.CUBE && b.selfCull) ? -1 : b.fluid;
  };

  /** Use recorded light verbatim; only estimate unrecorded samples. */
  const cellLight = (x: number, y: number, z: number, own?: number): number => {
    const v = voxelAt(x, y, z);
    if (v !== undefined) return vLight[v]!;
    if (own !== undefined) return own;
    const cx = Math.max(0, Math.min(WIDTH - 1, x));
    const cz = Math.max(0, Math.min(WIDTH - 1, z));
    const sky = y > colTop[column(cx, cz)]! ? opts.skyDefault : 0;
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
  /**
   * Fills cSky/cBlk (0..255) and cAo (0..3) for the 4 rect corners of a unit face whose front cell is
   * (fx,fy,fz). Corner order: 0=(s0,t0) 1=(s1,t0) 2=(s1,t1) 3=(s0,t1).
   */
  const sampleCorners = (fx: number, fy: number, fz: number, dir: number, useAo: boolean, fallback?: number): void => {
    const [sa, ta] = tangentAxes(dir);
    const center = cellLight(fx, fy, fz, fallback);
    const s0 = center >> 4;
    const b0 = center & 15;
    for (let c = 0; c < 4; c++) {
      const ds = c === 1 || c === 2 ? 1 : -1;
      const dt = c === 2 || c === 3 ? 1 : -1;
      const p1 = [fx, fy, fz];
      const p2 = [fx, fy, fz];
      const p3 = [fx, fy, fz];
      p1[sa]! += ds;
      p2[ta]! += dt;
      p3[sa]! += ds;
      p3[ta]! += dt;
      const o1 = occludes(p1[0]!, p1[1]!, p1[2]!);
      const o2 = occludes(p2[0]!, p2[1]!, p2[2]!);
      const o3 = o1 && o2 ? 1 : occludes(p3[0]!, p3[1]!, p3[2]!);
      cAo[c] = useAo ? (o1 && o2 ? 0 : 3 - (o1 + o2 + o3)) : 3;
      let ss = s0;
      let bs = b0;
      let cnt = 1;
      for (const [p, blocked] of [[p1, o1], [p2, o2], [p3, o3]] as const) {
        if (blocked) continue;
        const l = cellLight(p[0]!, p[1]!, p[2]!, fallback);
        ss += l >> 4;
        bs += l & 15;
        cnt++;
      }
      cSky[c] = Math.round((ss / cnt) * 17);
      cBlk[c] = Math.round((bs / cnt) * 17);
    }
  };

  const writers = [new VertexWriter(4096), new VertexWriter(1024), new VertexWriter(1024)];
  let yLo = Infinity, yHi = -Infinity;
  for (let i = 0; i < n; i++) { if (vy[i]! < yLo) yLo = vy[i]!; if (vy[i]! > yHi) yHi = vy[i]!; }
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
    const axis = dir < 2 ? 1 : dir < 4 ? 2 : 0;
    const p = [x, y, z];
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
    const axis = dir < 2 ? 1 : dir < 4 ? 2 : 0;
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
    const aoValues = cAo.map((ao) => AO_CURVE[ao]!);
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
      const nf = fluidAt(nx, ny, nz);
      if (nf === kind || nf < 0) continue;
      // A partial surface can still be visible through the gap under a solid above.
      const quad = -1 - kind * 8 - d;
      addFace(d, x, y, z, 3, quad, layer, d < 2 ? still : flow, tint, base | d, emission, d === 1 ? h : 16, false, own);
      if (d === 1 && water && above >= 0) {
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

  // ---------------------------------------------------------------- greedy merge
  // Fixed-size masks cover all 64 horizontal coordinates. Bucket vertical sides
  // into 64-row pages so a gap between recorded heights costs no mask space.
  const groups = new Map<string, number[]>();
  for (let f = 0; f < faces.n; f++) {
    const dir = faces.dir[f]!;
    const page = dir < 2 ? 0 : Math.floor(faces.t[f]! / WIDTH);
    const k = `${dir}:${faces.quad[f]! < 0}:${faces.sub[f]}:${faces.slice[f]}:${page}`;
    const group = groups.get(k);
    if (group) group.push(f);
    else groups.set(k, [f]);
  }

  const mask = new Int32Array(AREA).fill(-1);
  for (const group of groups.values()) {
    let sMin = WIDTH;
    let sMax = 0;
    let tMin = Infinity;
    let tMax = -Infinity;
    for (const f of group) {
      sMin = Math.min(sMin, faces.s[f]!);
      sMax = Math.max(sMax, faces.s[f]!);
      tMin = Math.min(tMin, faces.t[f]!);
      tMax = Math.max(tMax, faces.t[f]!);
    }
    const rows = tMax - tMin + 1;
    for (const f of group) {
      mask[(faces.t[f]! - tMin) * WIDTH + faces.s[f]!] = f;
    }
    for (let r = 0; r < rows; r++) {
      for (let s = sMin; s <= sMax; s++) {
        const f = mask[r * WIDTH + s]!;
        if (f < 0) continue;
        let w = 1;
        let hgt = 1;
        // Keep translucent quads bounded (≤ 4×4) so centroid back-to-front sorting never inverts
        // long ice/glass strips behind smaller water patches at shallow viewing angles.
        const maxSpan = faces.layer[f] === 2 ? 4 : WIDTH;
        if (faces.uniform[f] === 1) {
          while (w < maxSpan && s + w <= sMax && same(f, mask[r * WIDTH + s + w]!)) w++;
          if (faces.height[f]! < 200) {
            outer: while (hgt < maxSpan && r + hgt < rows) {
              for (let c = 0; c < w; c++) if (!same(f, mask[(r + hgt) * WIDTH + s + c]!)) break outer;
              hgt++;
            }
          }
        }
        for (let rr = 0; rr < hgt; rr++) for (let c = 0; c < w; c++) mask[(r + rr) * WIDTH + s + c] = -1;
        emitRect(f, s, r + tMin, w, hgt);
      }
    }
  }

  function same(a: number, b: number): boolean {
    if (b < 0) return false;
    return (
      faces.uniform[b] === 1 &&
      faces.quad[a] === faces.quad[b] &&
      faces.ao[a] === faces.ao[b] &&
      faces.sky[a] === faces.sky[b] &&
      faces.blk[a] === faces.blk[b] &&
      faces.tint[a] === faces.tint[b] &&
      faces.height[a] === faces.height[b] &&
      faces.flags[a] === faces.flags[b] &&
      faces.tex[a] === faces.tex[b]
    );
  }

  function emitRect(f: number, s0: number, t0: number, w: number, hgt: number): void {
    const dir = faces.dir[f]!;
    const [sa, ta] = tangentAxes(dir);
    const axis = dir < 2 ? 1 : dir < 4 ? 2 : 0;
    const positive = dir === 1 || dir === 3 || dir === 5;
    const code = faces.height[f]!;
    const quad = faces.quad[f]!;
    const sub = faces.sub[f]!;
    let plane = faces.slice[f]! + (positive ? 1 : 0);
    let tTop = t0 + hgt;
    if (code < 16 && dir === 1) plane = faces.slice[f]! + code / 16;
    else if (code >= 100 && code < 200) plane = faces.slice[f]! + (code - 100) / 16;
    else if (code >= 200) tTop = t0 + (code - 200) / 16;
    if (quad >= 0 && sub > 0) plane += (positive ? 1 : -1) * sub * (1 / 256);
    // Fluids use the identity affines: tops (u=s, v=t); sides flip v so textures stand upright.
    const affine = quad >= 0 ? qa[quad]! : dir < 2 ? AFFINE_TOP : AFFINE_SIDE;
    const wr = writers[faces.layer[f]!] ?? writers[0]!;
    const aoP = faces.ao[f]!;
    const skyP = faces.sky[f]!;
    const blkP = faces.blk[f]!;
    const ord = RECT_ORDER[dir]!;
    // triangulate along the diagonal whose corners are brighter (AO anisotropy fix)
    const bright = (c: number): number => ((aoP >> (c * 2)) & 3) * 64 + ((skyP >>> (c * 8)) & 255) + ((blkP >>> (c * 8)) & 255);
    const flip = bright(ord[0]!) + bright(ord[2]!) < bright(ord[1]!) + bright(ord[3]!);
    const v = wr.beginQuad();
    const em = faces.emis[f]! * 17;
    const p = [0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const c = ord[flip ? (k + 1) & 3 : k]!;
      const s = c === 1 || c === 2 ? s0 + w : s0;
      const t = c === 2 || c === 3 ? tTop : t0;
      p[axis] = plane;
      p[sa] = s;
      p[ta] = t;
      boundY(p[1]!);
      wr.vertex(
        v + k,
        p[0]!,
        p[1]!,
        p[2]!,
        s,
        t,
        affine,
        faces.tex[f]!,
        faces.tint[f]!,
        AO_CURVE[(aoP >> (c * 2)) & 3]!,
        (skyP >>> (c * 8)) & 255,
        Math.max((blkP >>> (c * 8)) & 255, em),
        faces.flags[f]!,
        em,
      );
    }
  }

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
