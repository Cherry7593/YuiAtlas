import { LAYER_OFFSET, QUAD_BYTES, translucentIndexBytes, VERTEX_BYTES, type LayerMesh, type MeshResult } from '../../mesh/vertex';
import type { Vec3 } from '../math';
import type { Materials } from './materials';

type GL = WebGL2RenderingContext;
export interface Run { page: number; first: number; count: number }
export interface LayerBuffer {
  vao: WebGLVertexArrayObject;
  vertices: WebGLBuffer;
  indices: WebGLBuffer | null;
  indexBytes: number;
  quads: number;
  /** One run per texture page in use (never one per alternating quad). */
  runs: Run[];
  sort?: (forward: Vec3, budget?: { left: number }) => void;
}
export interface ChunkBuffer {
  animated: boolean;
  /** Unique per upload: identifies this exact geometry (shadow cache signatures). */
  id: number;
  x: number;
  z: number;
  lod: number;
  /** Blocks per packed x/z unit (`MeshResult.unitScale`): 1 = superchunk, 8 / 16 = macro tile. */
  unitScale: number;
  /** Horizontal footprint edge in blocks (64 · unitScale). */
  extent: number;
  /** Packed y origin of this mesh (`MeshResult.yBase`). */
  yBase: number;
  minY: number;
  maxY: number;
  /**
   * Per-frame scratch sort key (no Map lookups in the sort): first the eye distance that orders the opaque passes
   * front to back, then the view depth that orders translucent chunks back to front.
   */
  sortDepth: number;
  /** Per-frame scratch: Bayer crossfade window [fadeMin, fadeMax) in 0..16, and fog-emerge factor 0..1. */
  fadeMin: number;
  fadeMax: number;
  fogEmerge: number;
  layers: (LayerBuffer | null)[];
}

let nextChunkId = 1;

function indices(dst: Uint16Array | Uint32Array, at: number, q: number): void {
  const v = q * 4;
  dst[at] = v; dst[at + 1] = v + 1; dst[at + 2] = v + 2;
  dst[at + 3] = v; dst[at + 4] = v + 2; dst[at + 5] = v + 3;
}

/** Bind the compact 20-byte vertex layout (see mesh/vertex.ts) on the current VAO. */
function bindVertexLayout(gl: GL): void {
  const S = VERTEX_BYTES;
  const float = (i: number, size: number, type: number, off: number, normalized: boolean) => {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, size, type, normalized, S, off);
  };
  const int = (i: number, off: number) => {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribIPointer(i, 1, gl.UNSIGNED_INT, S, off);
  };
  float(0, 2, gl.UNSIGNED_SHORT, 0, false); // x, z (fixed point)
  int(1, 4); // y | flags | emission
  float(2, 4, gl.UNSIGNED_BYTE, 8, true); // tint rgb + ao
  float(3, 2, gl.UNSIGNED_BYTE, 12, true); // sky, block light
  float(4, 1, gl.UNSIGNED_SHORT, LAYER_OFFSET, false); // texture layer
  int(5, 16); // uv or tile (s, t, affine id)
}

/** Most layers share the same immutable quad topology. Only blended geometry needs a sortable index buffer. */
export class Geometry {
  private readonly shared: WebGLBuffer;
  private capacity = 0;
  /** One sort workspace for every translucent layer of this renderer (sorting is serial on the main thread). */
  readonly sortScratch = new SortScratch();
  constructor(private readonly gl: GL) {
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error('无法创建索引缓冲');
    this.shared = buffer;
  }

  private ensure(quads: number): void {
    if (quads <= this.capacity) return;
    const capacity = 2 ** Math.ceil(Math.log2(quads));
    const data = new Uint32Array(capacity * 6);
    for (let i = 0; i < capacity; i++) indices(data, i * 6, i);
    const gl = this.gl;
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.shared);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data, gl.STATIC_DRAW);
    this.capacity = capacity;
  }

  private layer(mesh: LayerMesh, m: Materials, blended: boolean, chunk: ChunkBuffer): LayerBuffer | null {
    const n = mesh.quads;
    if (!n) return null;
    if (mesh.vertices.byteLength !== n * QUAD_BYTES) throw new Error('无效的四边形顶点缓冲');
    const gl = this.gl;
    const layerIds = new Uint16Array(mesh.vertices);
    // Defer both page bookkeeping and the per-quad array until a second page actually appears.
    let pages: Uint16Array | undefined, firstPage = -1;
    const counts = new Map<number, number>();
    let remap = false;
    for (let i = 0; i < n; i++) {
      const global = layerIds[(i * QUAD_BYTES + LAYER_OFFSET) / 2]!;
      if (global >= m.pageOf.length) throw new Error('网格与材质版本不匹配');
      const page = m.pageOf[global]!;
      if (m.animated[global]) chunk.animated = true;
      if (m.sliceOf[global] !== global) remap = true;
      if (!i) firstPage = page;
      if (!pages) {
        if (page === firstPage) continue;
        pages = new Uint16Array(n);
        pages.fill(firstPage, 0, i);
        counts.set(firstPage, i);
      }
      pages[i] = page;
      counts.set(page, (counts.get(page) ?? 0) + 1);
    }
    if (!pages) counts.set(firstPage, n);
    const runs: Run[] = [];
    const cursors = new Map<number, number>();
    let at = 0;
    for (const [page, count] of counts) {
      runs.push({ page, first: at, count });
      cursors.set(page, at);
      at += count;
    }
    // Pack opaque batches together once. Translucent vertices keep their original quad ids for depth sorting.
    const direct = blended || counts.size === 1;
    const data = new Uint8Array(direct && !remap ? mesh.vertices : new ArrayBuffer(n * QUAD_BYTES));
    const src32 = new Uint32Array(mesh.vertices), dst32 = new Uint32Array(data.buffer);
    if (direct && remap) data.set(new Uint8Array(mesh.vertices));
    const local = new Uint16Array(data.buffer);
    const W = QUAD_BYTES / 4;
    for (let i = 0; (!direct || remap) && i < n; i++) {
      const dst = direct ? i : cursors.get(pages![i]!)!;
      if (!direct) {
        cursors.set(pages![i]!, dst + 1);
        for (let w = 0; w < W; w++) dst32[dst * W + w] = src32[i * W + w]!;
      }
      const slice = m.sliceOf[layerIds[(i * QUAD_BYTES + LAYER_OFFSET) / 2]!]!;
      for (let k = 0; k < 4; k++) local[(dst * QUAD_BYTES + k * VERTEX_BYTES + LAYER_OFFSET) / 2] = slice;
    }
    if (!blended) this.ensure(n);
    const vao = gl.createVertexArray();
    let vertices: WebGLBuffer | null = null, dynamic: WebGLBuffer | null = null;
    try {
      vertices = gl.createBuffer();
      if (blended) dynamic = gl.createBuffer();
      if (!vao || !vertices || (blended && !dynamic)) throw new Error('无法分配地形缓冲');
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, dynamic ?? this.shared);
      const indexBytes = dynamic ? translucentIndexBytes(n) : 24;
      if (dynamic) gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, n * indexBytes, gl.DYNAMIC_DRAW);
      bindVertexLayout(gl);
      gl.bindVertexArray(null);
      const layer: LayerBuffer = { vao, vertices, indices: dynamic, indexBytes, quads: n, runs };
      if (dynamic) layer.sort = makeSorter(gl, vao, data, n, pages, runs, this.sortScratch);
      return layer;
    } catch (err) {
      // upload() owns completed layers only. Never delete the shared index buffer here.
      gl.bindVertexArray(null);
      gl.deleteVertexArray(vao); gl.deleteBuffer(vertices); gl.deleteBuffer(dynamic);
      throw err;
    }
  }

  upload(mesh: MeshResult, m: Materials): ChunkBuffer {
    const unitScale = mesh.unitScale ?? 1;
    if (!(unitScale >= 1 && unitScale <= 64 && Number.isInteger(unitScale))) throw new Error('无效的网格单位缩放');
    const c: ChunkBuffer = {
      id: nextChunkId++, x: mesh.scX * 64, z: mesh.scZ * 64, lod: mesh.lod, unitScale, extent: 64 * unitScale,
      yBase: mesh.yBase ?? 0, minY: mesh.minY, maxY: mesh.maxY, sortDepth: 0,
      fadeMin: 0, fadeMax: 16, fogEmerge: 1, layers: [], animated: false,
    };
    try {
      for (const [i, layer] of [mesh.solid, mesh.cutout, mesh.translucent].entries()) c.layers.push(this.layer(layer, m, i === 2, c));
      return c;
    } catch (err) { this.remove(c); throw err; }
  }

  /** Vertices of an uploaded layer, read back from the GPU: a synchronous stall, only for a click. */
  read(layer: LayerBuffer): ArrayBuffer {
    const out = new Uint8Array(layer.quads * QUAD_BYTES), gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, layer.vertices);
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, out);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return out.buffer;
  }

  remove(chunk: ChunkBuffer): void {
    for (const l of chunk.layers) if (l) {
      this.gl.deleteVertexArray(l.vao);
      this.gl.deleteBuffer(l.vertices);
      this.gl.deleteBuffer(l.indices);
    }
  }
  dispose(): void { this.gl.deleteBuffer(this.shared); this.sortScratch.release(); }
}

/** Quad centres (superchunk-relative) decoded from the packed positions. */
export function quadCenters(data: Uint8Array, n: number): Float32Array {
  const u16 = new Uint16Array(data.buffer, data.byteOffset, data.byteLength >> 1);
  const u32 = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
  const centers = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    let x = 0, y = 0, z = 0;
    for (let k = 0; k < 4; k++) {
      const v = i * 4 + k, h = v * VERTEX_BYTES >> 1;
      x += u16[h]!;
      z += u16[h + 1]!;
      y += u32[(v * VERTEX_BYTES >> 2) + 1]! & 0xfffff;
    }
    centers[i * 3] = x / 1024 - 32;
    centers[i * 3 + 1] = y / 1024 - 2048;
    centers[i * 3 + 2] = z / 1024 - 32;
  }
  return centers;
}

const SORT_BUCKETS = 512;
const SORT_COS_THRESHOLD = 0.992; // ~7.2 degrees

/**
 * Workspace of the translucent sorters. A sort only needs these arrays while it runs and sorts never overlap
 * (main thread, one layer at a time), so every layer borrows the same ones instead of keeping its own copy:
 * 34 of the former 48 bytes per translucent quad of JS heap were this scratch. Grows by powers of two to the
 * largest layer seen; `release` (renderer disposal) returns the memory.
 */
export class SortScratch {
  depths = new Float32Array(0);
  bucketOf = new Uint16Array(0);
  order = new Uint32Array(0);
  elements: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> = new Uint16Array(0);
  private short = new Uint16Array(0);
  readonly counts = new Uint32Array(SORT_BUCKETS);
  cursor = new Uint32Array(0);

  /** Quads the per-quad arrays currently hold. */
  get capacity(): number { return this.depths.length; }

  /** Bytes held by the workspace (diagnostics and regression tests). */
  get bytes(): number {
    return this.depths.byteLength + this.bucketOf.byteLength + this.order.byteLength + this.elements.byteLength +
      this.counts.byteLength + this.cursor.byteLength;
  }

  /** Makes room for a layer of `quads` quads; `multiPage` layers also need the placement order and page cursors. */
  reserve(quads: number, multiPage: boolean, pages: number): void {
    if (quads > this.depths.length) {
      const cap = 2 ** Math.ceil(Math.log2(Math.max(256, quads)));
      this.depths = new Float32Array(cap);
      this.bucketOf = new Uint16Array(cap);
    }
    // Both widths share one backing store. A 16383-quad layer can already have capacity
    // 16384, so widening must not depend on the other arrays growing.
    const small = translucentIndexBytes(quads) === 12;
    const size = this.capacity * 6;
    if (this.elements.length < size || (!small && this.elements.BYTES_PER_ELEMENT === 2)) {
      this.elements = small ? new Uint16Array(size) : new Uint32Array(size);
      this.short = new Uint16Array(this.elements.buffer);
    }
    if (multiPage && this.order.length < this.depths.length) this.order = new Uint32Array(this.depths.length);
    if (pages > this.cursor.length) this.cursor = new Uint32Array(pages);
  }

  indices(quads: number): Uint16Array | Uint32Array {
    return translucentIndexBytes(quads) === 12 ? this.short : this.elements;
  }

  release(): void {
    this.depths = new Float32Array(0);
    this.bucketOf = new Uint16Array(0);
    this.order = new Uint32Array(0);
    this.elements = this.short = new Uint16Array(0);
    this.cursor = new Uint32Array(0);
  }
}

/**
 * Back-to-front sorter for one translucent layer. Uses an O(n) 512-bucket counting sort (zero JS
 * comparator callbacks, zero per-sort heap allocations), quantizes rotation by ~7.2° (dot ≥ 0.992),
 * updates the GPU index buffer in place via `bufferSubData`, and supports a per-frame re-sort budget
 * so rotating the camera stays as smooth as panning.
 *
 * The layer itself only keeps its read-only quad centres (12 bytes per quad), plus one page id per quad when it
 * really spans several texture pages; every working array is borrowed from `scratch` for the duration of a sort.
 */
function makeSorter(gl: GL, vao: WebGLVertexArrayObject, data: Uint8Array, n: number, pageOf: Uint16Array | undefined, runs: Run[],
  scratch: SortScratch): (forward: Vec3, budget?: { left: number }) => void {
  const centers = quadCenters(data, n);
  runs.sort((a, b) => a.page - b.page);
  const pageCount = runs[runs.length - 1]!.page + 1;
  let first = 0;
  for (const run of runs) { run.first = first; first += run.count; }
  let hasSorted = false;
  let lastFx = 0, lastFy = 0, lastFz = 0;
  return (f, budget) => {
    // Translation does not change relative view depths. Re-sort only after a noticeable rotation.
    if (hasSorted) {
      if (f[0] * lastFx + f[1] * lastFy + f[2] * lastFz >= SORT_COS_THRESHOLD) return;
      if (budget) {
        if (budget.left <= 0) return;
        budget.left--;
      }
    }
    scratch.reserve(n, !!pageOf, pageOf ? pageCount : 0);
    const { depths, bucketOf, counts } = scratch;
    const elements = scratch.indices(n);
    let minD = Infinity, maxD = -Infinity;
    for (let i = 0; i < n; i++) {
      const d = centers[i * 3]! * f[0] + centers[i * 3 + 1]! * f[1] + centers[i * 3 + 2]! * f[2];
      depths[i] = d;
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }
    const span = maxD - minD;
    // Without page buckets the sorted position is final: write the indices straight away.
    const order = pageOf ? scratch.order : null;
    if (span <= 1e-5) {
      if (order) for (let i = 0; i < n; i++) order[i] = i;
      else for (let i = 0; i < n; i++) indices(elements, i * 6, i);
    } else {
      counts.fill(0);
      const inv = (SORT_BUCKETS - 1) / span;
      for (let i = 0; i < n; i++) {
        // Map farthest (maxD) -> bucket 0, nearest (minD) -> bucket 511 for back-to-front draw order.
        const b = ((maxD - depths[i]!) * inv) | 0;
        const clamped = b < 0 ? 0 : b >= SORT_BUCKETS ? SORT_BUCKETS - 1 : b;
        bucketOf[i] = clamped;
        counts[clamped] = counts[clamped]! + 1;
      }
      let offset = 0;
      for (let b = 0; b < SORT_BUCKETS; b++) {
        const c = counts[b]!;
        counts[b] = offset;
        offset += c;
      }
      for (let i = 0; i < n; i++) {
        const b = bucketOf[i]!;
        const dst = counts[b]!;
        counts[b] = dst + 1;
        if (order) order[dst] = i;
        else indices(elements, dst * 6, i);
      }
    }
    if (order && pageOf) {
      const cursor = scratch.cursor;
      for (const run of runs) cursor[run.page] = run.first;
      for (let i = 0; i < n; i++) {
        const q = order[i]!, s = pageOf[q]!;
        indices(elements, cursor[s]!++ * 6, q);
      }
    }
    gl.bindVertexArray(vao);
    // The workspace is larger than this layer: upload exactly its n quads (WebGL2 srcOffset / length overloads).
    if (typeof gl.bufferSubData === 'function') gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, elements, 0, n * 6);
    else gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, elements, gl.DYNAMIC_DRAW, 0, n * 6);
    hasSorted = true;
    lastFx = f[0]; lastFy = f[1]; lastFz = f[2];
  };
}
