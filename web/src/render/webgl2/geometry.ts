import { QUAD_BYTES, VERTEX_BYTES, type LayerMesh, type MeshResult } from '../../mesh/vertex';
import type { Vec3 } from '../math';
import type { Materials } from './materials';

type GL = WebGL2RenderingContext;
interface Run { page: number; first: number; count: number }
interface LayerBuffer {
  vao: WebGLVertexArrayObject;
  vertices: WebGLBuffer;
  indices: WebGLBuffer | null;
  runs: Run[];
  sort?: (forward: Vec3) => void;
}
export interface ChunkBuffer {
  x: number;
  z: number;
  minY: number;
  maxY: number;
  layers: (LayerBuffer | null)[];
}

function indices(dst: Uint32Array, at: number, q: number): void {
  const v = q * 4;
  dst[at] = v; dst[at + 1] = v + 1; dst[at + 2] = v + 2;
  dst[at + 3] = v; dst[at + 4] = v + 2; dst[at + 5] = v + 3;
}

/** Most layers share the same immutable quad topology. Only blended geometry needs a sortable index buffer. */
export class Geometry {
  private readonly shared: WebGLBuffer;
  private capacity = 0;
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

  private layer(mesh: LayerMesh, m: Materials, blended: boolean): LayerBuffer | null {
    const n = mesh.quads;
    if (!n) return null;
    if (mesh.vertices.byteLength !== n * QUAD_BYTES) throw new Error('无效的四边形顶点缓冲');
    const gl = this.gl;
    const layerIds = new Uint16Array(mesh.vertices);
    const pages = new Uint16Array(n);
    const counts = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const global = layerIds[(i * QUAD_BYTES + 26) / 2]!;
      if (global >= m.pageOf.length) throw new Error('网格与材质版本不匹配');
      const page = m.pageOf[global]!;
      pages[i] = page;
      counts.set(page, (counts.get(page) ?? 0) + 1);
    }
    const runs: Run[] = [];
    const cursors = new Map<number, number>();
    let at = 0;
    for (const [page, count] of counts) {
      runs.push({ page, first: at, count });
      cursors.set(page, at);
      at += count;
    }
    // Pack opaque batches together once. Translucent vertices keep their original quad ids for depth sorting.
    const src = new Uint8Array(mesh.vertices);
    const data = m.pages.length === 1 ? src : new Uint8Array(src.length);
    if (data !== src) {
      const local = new Uint16Array(data.buffer);
      for (let i = 0; i < n; i++) {
        const page = pages[i]!;
        const dst = blended ? i : cursors.get(page)!;
        if (!blended) cursors.set(page, dst + 1);
        data.set(src.subarray(i * QUAD_BYTES, (i + 1) * QUAD_BYTES), dst * QUAD_BYTES);
        const slice = m.sliceOf[layerIds[(i * QUAD_BYTES + 26) / 2]!]!;
        for (let k = 0; k < 4; k++) local[(dst * QUAD_BYTES + k * VERTEX_BYTES + 26) / 2] = slice;
      }
    }
    if (!blended) this.ensure(n);
    const vao = gl.createVertexArray(), vertices = gl.createBuffer();
    const dynamic = blended ? gl.createBuffer() : null;
    if (!vao || !vertices || (blended && !dynamic)) {
      gl.deleteBuffer(vertices); gl.deleteBuffer(dynamic); gl.deleteVertexArray(vao);
      throw new Error('无法分配地形缓冲');
    }
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, dynamic ?? this.shared);
    const attr = (i: number, size: number, type: number, off: number, normalized = false) => {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, size, type, normalized, VERTEX_BYTES, off);
    };
    attr(0, 3, gl.FLOAT, 0); attr(1, 2, gl.FLOAT, 12);
    attr(2, 4, gl.BYTE, 20); attr(3, 2, gl.BYTE, 24);
    attr(4, 1, gl.UNSIGNED_SHORT, 26); attr(5, 4, gl.UNSIGNED_BYTE, 28, true);
    attr(6, 4, gl.UNSIGNED_BYTE, 32);
    gl.bindVertexArray(null);
    const layer: LayerBuffer = { vao, vertices, indices: dynamic, runs };
    if (dynamic) layer.sort = makeSorter(gl, vao, data, pages, runs);
    return layer;
  }

  upload(mesh: MeshResult, m: Materials): ChunkBuffer {
    const c: ChunkBuffer = { x: mesh.scX * 64, z: mesh.scZ * 64, minY: mesh.minY, maxY: mesh.maxY, layers: [] };
    try {
      for (const [i, layer] of [mesh.solid, mesh.cutout, mesh.translucent].entries()) c.layers.push(this.layer(layer, m, i === 2));
      return c;
    } catch (err) { this.remove(c); throw err; }
  }

  remove(chunk: ChunkBuffer): void {
    for (const l of chunk.layers) if (l) {
      this.gl.deleteVertexArray(l.vao);
      this.gl.deleteBuffer(l.vertices);
      this.gl.deleteBuffer(l.indices);
    }
  }
  dispose(): void { this.gl.deleteBuffer(this.shared); }
}

function makeSorter(gl: GL, vao: WebGLVertexArrayObject, data: Uint8Array, pages: Uint16Array, runs: Run[]): (forward: Vec3) => void {
  const n = pages.length, pos = new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
  const centers = new Float32Array(n * 3), depths = new Float32Array(n);
  const order = new Uint32Array(n), elements = new Uint32Array(n * 6);
  for (let i = 0; i < n; i++) {
    order[i] = i;
    for (let j = 0; j < 3; j++) {
      const v = i * QUAD_BYTES / 4 + j;
      centers[i * 3 + j] = (pos[v]! + pos[v + 9]! + pos[v + 18]! + pos[v + 27]!) / 4;
    }
  }
  let direction = -1;
  return (f) => {
    // Translation does not change relative view depths. Re-sort only after a noticeable rotation.
    const key = (Math.round(f[0] * 64) + 64) * 129 ** 2 + (Math.round(f[1] * 64) + 64) * 129 + Math.round(f[2] * 64) + 64;
    if (key === direction) return;
    direction = key;
    for (let i = 0; i < n; i++) depths[i] = centers[i * 3]! * f[0] + centers[i * 3 + 1]! * f[1] + centers[i * 3 + 2]! * f[2];
    order.sort((a, b) => depths[b]! - depths[a]! || a - b);
    runs.length = 0;
    let run: Run | undefined;
    for (let i = 0; i < n; i++) {
      const q = order[i]!, page = pages[q]!;
      if (!run || run.page !== page) { run = { page, first: i, count: 0 }; runs.push(run); }
      run.count++;
      indices(elements, i * 6, q);
    }
    gl.bindVertexArray(vao);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, elements, gl.DYNAMIC_DRAW);
  };
}
