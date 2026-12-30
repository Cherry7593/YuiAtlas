/**
 * Compact interleaved GPU vertex format (20 bytes, was 36), shared by every track and LOD:
 *
 * | off | type      | meaning                                                                                |
 * |----:|-----------|----------------------------------------------------------------------------------------|
 * |   0 | u16 × 2   | x, z relative to the superchunk origin: (v + 32) × 256 → [-32, 224) at 1/256 block     |
 * |   4 | u32       | bits 0-19 y: (y - yBase + 2048) × 256; bits 20-27 flags (0-2 shade dir, 3+ flags); 28-31 emission |
 * |   8 | u8 × 4    | tint rgb (normalised) + ambient occlusion factor                                        |
 * |  12 | u8 × 2    | sky light ×17, block light ×17 (smooth, interpolated)                                   |
 * |  14 | u16       | texture array layer (global id from the mesher, page slice after upload)               |
 * |  16 | u32       | direct uv: (u + 8) × 4096 \| (v + 8) × 4096 << 16 (any baked uv in [-8, 8));            |
 * |     |           | TILE: s × 16 (11 bits) \| t × 16 << 11 \| affine id << 22 (s, t rebased per quad)       |
 *
 * 1/256 block positions keep every baked model coordinate (1/16 pixel) and the 1/256 overlay offsets exact.
 * `yBase` (per mesh, 0 for every vanilla height range) keeps exotic VMAP section heights out of the clamp.
 * Tile (s, t) only matter modulo 1 (`fract` in the shader), so each quad is shifted by whole blocks to start
 * at 0; the per-quad sprite affine lives in a shared table (see `AffineTable`) and is referenced by id.
 *
 * Quads are 4 consecutive vertices drawn as triangles (0,1,2) (0,2,3) with a shared index buffer.
 */

export const VERTEX_BYTES = 20;
export const QUAD_BYTES = VERTEX_BYTES * 4;
/** Six dynamic indices per quad. WebGL2 reserves 0xffff for fixed-index primitive restart. */
export const TRANSLUCENT_INDEX_BYTES = 24;
export const translucentIndexBytes = (quads: number) => quads < 16384 ? 12 : TRANSLUCENT_INDEX_BYTES;
/** Byte offset of the u16 texture layer inside a vertex. */
export const LAYER_OFFSET = 14;

export const FLAG_TILE = 8;
export const FLAG_WATER = 16;
export const FLAG_EMISSIVE = 32;
export const FLAG_OPAQUE = 64;

const XZ_BIAS = 32;
const Y_BIAS = 2048;
const POS_SCALE = 256;
const UV_SCALE = 4096;
const UV_BIAS = 8;
const ST_SCALE = 16;
const Y_MAX = (1 << 20) - 1;

const clampInt = (v: number, max: number) => (v < 0 ? 0 : v > max ? max : v);

interface DecodedVertex {
  x: number; y: number; z: number;
  /** Direct sprite uv (non-tiled vertices) or rebased tangent (s, t) when the TILE flag is set. */
  u: number; v: number;
  affine: number;
  layer: number;
  rgb: number; ao: number;
  sky: number; block: number;
  flags: number;
  /** Emission level ×17 (0..255). */
  emission: number;
}

/** Reads one packed vertex (tests, sorting and diagnostics). `yBase` is the mesh's `MeshResult.yBase`. */
export function decodeVertex(view: DataView, at: number, yBase = 0): DecodedVertex {
  const w1 = view.getUint32(at + 4, true);
  const flags = (w1 >>> 20) & 255;
  const uv = view.getUint32(at + 16, true);
  const tiled = (flags & FLAG_TILE) !== 0;
  return {
    x: view.getUint16(at, true) / POS_SCALE - XZ_BIAS,
    y: (w1 & Y_MAX) / POS_SCALE - Y_BIAS + yBase,
    z: view.getUint16(at + 2, true) / POS_SCALE - XZ_BIAS,
    u: tiled ? (uv & 2047) / ST_SCALE : (uv & 65535) / UV_SCALE - UV_BIAS,
    v: tiled ? ((uv >>> 11) & 2047) / ST_SCALE : (uv >>> 16) / UV_SCALE - UV_BIAS,
    affine: tiled ? uv >>> 22 : -1,
    layer: view.getUint16(at + LAYER_OFFSET, true),
    rgb: (view.getUint8(at + 8) << 16) | (view.getUint8(at + 9) << 8) | view.getUint8(at + 10),
    ao: view.getUint8(at + 11),
    sky: view.getUint8(at + 12),
    block: view.getUint8(at + 13),
    flags,
    emission: (w1 >>> 28) * 17,
  };
}

export class VertexWriter {
  buf: ArrayBuffer;
  u8: Uint8Array;
  u16: Uint16Array;
  u32: Uint32Array;
  count = 0;
  /** Pending tile (s, t) of the quad being written: rebased once its 4th vertex arrives. */
  private readonly st = new Float64Array(8);
  private readonly stAffine = new Int32Array(4);

  /** Added back by the renderer (`MeshResult.yBase`); choose it with `yBaseFor` before writing. */
  yBase = 0;

  constructor(capacityVertices = 1024) {
    this.buf = new ArrayBuffer(capacityVertices * VERTEX_BYTES);
    this.u8 = new Uint8Array(this.buf);
    this.u16 = new Uint16Array(this.buf);
    this.u32 = new Uint32Array(this.buf);
  }

  reset(): void {
    this.count = 0;
  }

  get quads(): number {
    return this.count >> 2;
  }

  private ensure(extra: number): void {
    const need = (this.count + extra) * VERTEX_BYTES;
    if (need <= this.buf.byteLength) return;
    let cap = this.buf.byteLength * 2;
    while (cap < need) cap *= 2;
    const next = new ArrayBuffer(cap);
    new Uint8Array(next).set(this.u8.subarray(0, this.count * VERTEX_BYTES));
    this.buf = next;
    this.u8 = new Uint8Array(next);
    this.u16 = new Uint16Array(next);
    this.u32 = new Uint32Array(next);
  }

  /** Reserve space for one quad (4 vertices); returns the first vertex index. Vertices are written in order. */
  beginQuad(): number {
    this.ensure(4);
    const v = this.count;
    this.count += 4;
    return v;
  }

  /**
   * `affine` < 0: (u, w) is a direct sprite uv. Otherwise (u, w) are tangent block coordinates tiled with
   * the interned sprite affine `affine`; such quads must set FLAG_TILE. `emission` is the level ×17.
   */
  vertex(
    v: number,
    x: number,
    y: number,
    z: number,
    u: number,
    w: number,
    affine: number,
    layer: number,
    rgb: number,
    ao: number,
    sky: number,
    block: number,
    flags: number,
    emission: number,
  ): void {
    const bo = v * VERTEX_BYTES;
    const h = bo >> 1;
    const u16 = this.u16;
    u16[h] = clampInt(Math.round((x + XZ_BIAS) * POS_SCALE), 65535);
    u16[h + 1] = clampInt(Math.round((z + XZ_BIAS) * POS_SCALE), 65535);
    const em = clampInt(Math.round(emission / 17), 15);
    const w4 = bo >> 2;
    this.u32[w4 + 1] = (clampInt(Math.round((y - this.yBase + Y_BIAS) * POS_SCALE), Y_MAX) | ((flags & 255) << 20) | (em << 28)) >>> 0;
    const u8 = this.u8;
    u8[bo + 8] = (rgb >> 16) & 255;
    u8[bo + 9] = (rgb >> 8) & 255;
    u8[bo + 10] = rgb & 255;
    u8[bo + 11] = ao;
    u8[bo + 12] = sky;
    u8[bo + 13] = block;
    u16[h + 7] = layer;
    if (affine < 0) {
      const qu = clampInt(Math.round((u + UV_BIAS) * UV_SCALE), 65535);
      const qv = clampInt(Math.round((w + UV_BIAS) * UV_SCALE), 65535);
      this.u32[w4 + 4] = (qu | (qv << 16)) >>> 0;
      this.stAffine[v & 3] = -1;
    } else {
      this.st[(v & 3) * 2] = u;
      this.st[(v & 3) * 2 + 1] = w;
      this.stAffine[v & 3] = affine;
    }
    if ((v & 3) === 3) this.finishQuad(v - 3);
  }

  /** Shift tiled (s, t) by whole blocks so the quad starts at 0 (fract() is unchanged). */
  private finishQuad(v0: number): void {
    const st = this.st, aff = this.stAffine;
    let s0 = Infinity, t0 = Infinity;
    for (let k = 0; k < 4; k++) {
      if (aff[k]! < 0) continue;
      s0 = Math.min(s0, st[k * 2]!);
      t0 = Math.min(t0, st[k * 2 + 1]!);
    }
    if (s0 === Infinity) return;
    s0 = Math.floor(s0 + 1e-6);
    t0 = Math.floor(t0 + 1e-6);
    for (let k = 0; k < 4; k++) {
      const id = aff[k]!;
      if (id < 0) continue;
      const qs = clampInt(Math.round((st[k * 2]! - s0) * ST_SCALE), 2047);
      const qt = clampInt(Math.round((st[k * 2 + 1]! - t0) * ST_SCALE), 2047);
      this.u32[((v0 + k) * VERTEX_BYTES >> 2) + 4] = (qs | (qt << 11) | ((id & 1023) << 22)) >>> 0;
    }
  }

  /** Copies the written vertices into a right-sized transferable buffer. */
  take(): ArrayBuffer {
    return this.buf.slice(0, this.count * VERTEX_BYTES);
  }

  /** Reads a vertex position (tests / bounds). */
  position(v: number): [number, number, number] {
    const d = decodeVertex(new DataView(this.buf), v * VERTEX_BYTES, this.yBase);
    return [d.x, d.y, d.z];
  }
}

export interface LayerMesh {
  vertices: ArrayBuffer;
  quads: number;
}

/**
 * Vertical origin for a mesh spanning [minY, maxY]: 0 whenever the packed ±2048 range already fits (every
 * Minecraft height, -2032..2031), else a 256-aligned centre so legal but exotic VMAP heights stay exact.
 */
export function yBaseFor(minY: number, maxY: number): number {
  const margin = 8; // overhanging model parts (LOD skirts are part of the range passed in)
  if (minY - margin >= -Y_BIAS && maxY + margin < Y_BIAS) return 0;
  return Math.round((minY + maxY) / 2 / 256) * 256;
}

export interface MeshResult {
  scX: number;
  scZ: number;
  lod: number;
  /** Added to every packed y (see `yBaseFor`); absent / 0 for ordinary heights. */
  yBase?: number;
  /**
   * Blocks per packed x/z unit (absent = 1). Macro tiles merge span×span superchunks into one mesh and use
   * `unitScale = span`: the unchanged 16-bit x/z then spans 64·span blocks at 1/256·span precision (1/32 block
   * for 512-block tiles), far finer than the 4..16-block LOD2..4 cells. Heights are never scaled.
   */
  unitScale?: number;
  solid: LayerMesh;
  cutout: LayerMesh;
  translucent: LayerMesh;
  minY: number;
  maxY: number;
  /** Per-superchunk top Y (`span×span`, row-major lz*span+lx; -32768 = empty) for height-aware LOD on tall builds. */
  scMaxY?: Int16Array;
  /** Rough work stats for tests / HUD. */
  stats: { voxels: number; faces: number; mergedQuads: number };
}

export function emptyMesh(scX: number, scZ: number, lod: number): MeshResult {
  const e = (): LayerMesh => ({ vertices: new ArrayBuffer(0), quads: 0 });
  return { scX, scZ, lod, solid: e(), cutout: e(), translucent: e(), minY: 0, maxY: 0, stats: { voxels: 0, faces: 0, mergedQuads: 0 } };
}

export function transferables(m: MeshResult): ArrayBuffer[] {
  const buffers: ArrayBuffer[] = [];
  if (m.solid.vertices.byteLength) buffers.push(m.solid.vertices);
  if (m.cutout.vertices.byteLength) buffers.push(m.cutout.vertices);
  if (m.translucent.vertices.byteLength) buffers.push(m.translucent.vertices);
  // Keep the tiny height summary (at most 16² shorts) in the structured clone.
  return buffers;
}

/** Vanilla-like light curve (0..15 → 0..1 brightness), used for HUD previews and tests. */
export function lightCurve(level: number): number {
  const f = level / 15;
  return f / (4 - 3 * f);
}
