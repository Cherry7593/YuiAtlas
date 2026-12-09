/**
 * Interleaved GPU vertex format (36 bytes), shared by every track and LOD:
 *
 * | off | type        | meaning                                                                   |
 * |----:|-------------|---------------------------------------------------------------------------|
 * |   0 | f32 × 3     | position relative to the superchunk origin (x/z in 0..64, y absolute)      |
 * |  12 | f32 × 2     | uv: sprite uv (direct) or tangent (s, t) in blocks when TILE flag set      |
 * |  20 | i8 × 4      | tile affine A.uv, B.uv (1/32 sprite units)                                |
 * |  24 | i8 × 2      | tile affine C.uv                                                          |
 * |  26 | u16         | texture array layer                                                       |
 * |  28 | u8 × 4      | tint rgb (normalised) + ambient occlusion factor                          |
 * |  32 | u8 × 4      | sky light ×17, block light ×17, flags (bits 0-2 shade dir, 3+ flags), emission ×17 |
 *
 * Quads are 4 consecutive vertices drawn as triangles (0,1,2) (0,2,3) with a shared index buffer.
 */

export const VERTEX_BYTES = 36;
export const QUAD_BYTES = VERTEX_BYTES * 4;

export const FLAG_TILE = 8;
export const FLAG_WATER = 16;
export const FLAG_EMISSIVE = 32;
export const FLAG_OPAQUE = 64;
export const FLAG_NO_SHADE = 128;
/** Shade direction code meaning "no directional shading" (fits bits 0-2). */
export const SHADE_NONE = 7;

export class VertexWriter {
  buf: ArrayBuffer;
  f32: Float32Array;
  u8: Uint8Array;
  i8: Int8Array;
  u16: Uint16Array;
  count = 0;

  constructor(capacityVertices = 1024) {
    this.buf = new ArrayBuffer(capacityVertices * VERTEX_BYTES);
    this.f32 = new Float32Array(this.buf);
    this.u8 = new Uint8Array(this.buf);
    this.i8 = new Int8Array(this.buf);
    this.u16 = new Uint16Array(this.buf);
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
    this.f32 = new Float32Array(next);
    this.u8 = new Uint8Array(next);
    this.i8 = new Int8Array(next);
    this.u16 = new Uint16Array(next);
  }

  /** Reserve space for one quad (4 vertices); returns the first vertex index. */
  beginQuad(): number {
    this.ensure(4);
    const v = this.count;
    this.count += 4;
    return v;
  }

  vertex(
    v: number,
    x: number,
    y: number,
    z: number,
    u: number,
    w: number,
    tile: Int8Array | null,
    tileOff: number,
    layer: number,
    rgb: number,
    ao: number,
    sky: number,
    block: number,
    flags: number,
    emission: number,
  ): void {
    const fo = v * 9;
    const f = this.f32;
    f[fo] = x;
    f[fo + 1] = y;
    f[fo + 2] = z;
    f[fo + 3] = u;
    f[fo + 4] = w;
    const bo = v * VERTEX_BYTES;
    const i8 = this.i8;
    if (tile) {
      i8[bo + 20] = tile[tileOff]!;
      i8[bo + 21] = tile[tileOff + 1]!;
      i8[bo + 22] = tile[tileOff + 2]!;
      i8[bo + 23] = tile[tileOff + 3]!;
      i8[bo + 24] = tile[tileOff + 4]!;
      i8[bo + 25] = tile[tileOff + 5]!;
    } else {
      i8[bo + 20] = 0;
      i8[bo + 21] = 0;
      i8[bo + 22] = 32;
      i8[bo + 23] = 0;
      i8[bo + 24] = 0;
      i8[bo + 25] = 32;
    }
    this.u16[(bo + 26) >> 1] = layer;
    const u8 = this.u8;
    u8[bo + 28] = (rgb >> 16) & 255;
    u8[bo + 29] = (rgb >> 8) & 255;
    u8[bo + 30] = rgb & 255;
    u8[bo + 31] = ao;
    u8[bo + 32] = sky;
    u8[bo + 33] = block;
    u8[bo + 34] = flags;
    u8[bo + 35] = emission;
  }

  /** Copies the written vertices into a right-sized transferable buffer. */
  take(): ArrayBuffer {
    return this.buf.slice(0, this.count * VERTEX_BYTES);
  }

  /** Reads a vertex position (tests / bounds). */
  position(v: number): [number, number, number] {
    return [this.f32[v * 9]!, this.f32[v * 9 + 1]!, this.f32[v * 9 + 2]!];
  }
}

export interface LayerMesh {
  vertices: ArrayBuffer;
  quads: number;
}

export interface MeshResult {
  scX: number;
  scZ: number;
  lod: number;
  solid: LayerMesh;
  cutout: LayerMesh;
  translucent: LayerMesh;
  minY: number;
  maxY: number;
  /** Rough work stats for tests / HUD. */
  stats: { voxels: number; faces: number; mergedQuads: number };
}

export function emptyMesh(scX: number, scZ: number, lod: number): MeshResult {
  const e = (): LayerMesh => ({ vertices: new ArrayBuffer(0), quads: 0 });
  return { scX, scZ, lod, solid: e(), cutout: e(), translucent: e(), minY: 0, maxY: 0, stats: { voxels: 0, faces: 0, mergedQuads: 0 } };
}

export function transferables(m: MeshResult): ArrayBuffer[] {
  return [m.solid.vertices, m.cutout.vertices, m.translucent.vertices].filter((b) => b.byteLength > 0);
}

/** Vanilla-like light curve (0..15 → 0..1 brightness), used for HUD previews and tests. */
export function lightCurve(level: number): number {
  const f = level / 15;
  return f / (4 - 3 * f);
}
