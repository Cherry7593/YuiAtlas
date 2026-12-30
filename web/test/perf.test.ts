/**
 * Regression tests of the memory / fill-rate tuning: shared translucent sort workspace, front-to-back opaque order,
 * per-quality shadow resolution and anisotropy, low-memory budgets, watertight far-field merging, shared worker
 * tables and the allocation-free per-frame helpers.
 */
import { serialize } from 'node:v8';
import { packResources, unpackResources } from '../src/worker/resourceMessage';
import { CoordIndex, MacroIndex } from '../src/stream/streamIndex';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { meshLodGrid, meshMacroLodN, MERGE_BLOCKS } from '../src/mesh/lodn';
import { mapPalette, meshResources } from '../src/mesh/palette';
import { chooseQuads, LegacyRandom } from '../src/mesh/random';
import { decodeVertex, emptyMesh, FLAG_TILE, FLAG_WATER, VERTEX_BYTES, VertexWriter, type MeshResult } from '../src/mesh/vertex';
import {
  TILE_CACHE_L1_BYTES, TILE_CACHE_L1_BYTES_LOW, TILE_CACHE_L1_BYTES_MID, TileCache, tileCacheBytesFor,
} from '../src/net/tileCache';
import { Camera } from '../src/render/camera';
import { frustumPlanes, mat4, transformPoint, viewRotation, type Vec3 } from '../src/render/math';
import { initRenderer, type RenderSettings } from '../src/render/renderer';
import { Geometry, quadCenters, SortScratch } from '../src/render/webgl2/geometry';
import { SHADOW_SIZE, SHADOW_SIZE_FANCY, shadowMatrix, shadowSizeFor } from '../src/render/webgl2/lighting';
import { allocateMaterials, ANISOTROPY, anisotropyFor } from '../src/render/webgl2/materials';
import { MAIN_FS, MAIN_VS, SHADOW_FS, SHADOW_VS } from '../src/render/webgl2/shaders';
import {
  AFFINE_TOP, compileBlock, compileResources, DIR_VEC, Layer, QuadTable, TintKind, unitFace, type BakedJson,
} from '../src/resources/baked';
import {
  GPU_BUDGET_BYTES, LOW_MEMORY_BUDGET_SCALE, MACRO_BUDGET_BYTES, meshBytes, STREAM_QUALITY_PRESETS, streamPresetFor,
  TRANSLUCENT_INDEX_BYTES,
} from '../src/stream/worldStream';
import type { LodGrid } from '../src/vmap/format';
import { ANISOTROPY_EXT, fakeGl } from './fakeGl';

afterEach(() => vi.restoreAllMocks());

const WATER = 'minecraft:block/water_still';
const BIG = 'fixture:big_glass';
const K = (gl: WebGL2RenderingContext) => gl as unknown as Record<string, number>;
const named = (calls: { name: string; args: unknown[] }[], fn: string, uniform: string) =>
  calls.filter(c => c.name === fn && (c.args[0] as { name?: string } | null)?.name === uniform);

// ------------------------------------------------------------------ shared translucent sort workspace
describe('shared translucent sort workspace', () => {
  function pack(): BakedJson {
    const t = (w = 16, h = 16) => ({ png: 0, w, h, present: true });
    return { format: 'yuiatlas-baked-v1', pngs: [], blocks: {}, quads: [], textures: { [WATER]: t(), [BIG]: t(32, 32) } };
  }
  /** `n` translucent quads scattered in a 64³ box; `seed` makes every chunk different. */
  function translucent(layers: number[], n: number, seed: number): MeshResult {
    const w = new VertexWriter(n * 4);
    for (let q = 0; q < n; q++) {
      const x = (q * 7 + seed * 3) % 63, z = (q * 13 + seed * 5) % 63, y = 40 + ((q * 11 + seed) % 60);
      const v = w.beginQuad();
      [[0, 0], [0, 1], [1, 1], [1, 0]].forEach(([dx, dz], k) => w.vertex(v + k, x + dx!, y + 0.875, z + dz!, dx!, dz!, AFFINE_TOP,
        layers[q % layers.length]!, 0x3f76e4, 255, 255, 0, FLAG_TILE | FLAG_WATER | 1, 0));
    }
    const m = emptyMesh(0, 0, 0);
    m.translucent = { vertices: w.take(), quads: w.quads };
    return m;
  }
  type IndexArray = Uint16Array | Uint32Array;
  /** A fake context that keeps a private copy of every index upload (the workspace itself is reused). */
  function recording() {
    const fake = fakeGl();
    const uploads: IndexArray[] = [];
    const gl = new Proxy(fake.gl, {
      get(target, prop) {
        if (prop === 'bufferSubData') {
          return (_t: number, _at: number, data: IndexArray, srcOffset = 0, length = data.length - srcOffset) => {
            uploads.push(data.slice(srcOffset, srcOffset + length));
          };
        }
        return (target as unknown as Record<string | symbol, unknown>)[prop];
      },
    });
    return { gl, uploads };
  }
  /** Quad ids of an index upload, in draw order. */
  const drawOrder = (idx: IndexArray) => {
    expect(idx.length % 6).toBe(0);
    const order: number[] = [];
    for (let i = 0; i < idx.length; i += 6) {
      const q = idx[i]! / 4;
      expect([...idx.subarray(i, i + 6)]).toEqual([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3]);
      order.push(q);
    }
    return order;
  };
  const views: Vec3[] = [[0, -0.7071, -0.7071], [0.7071, -0.7071, 0], [-0.5, -0.5, 0.7071], [0, 1, 0], [0.6, 0, 0.8]];

  it('sorts interleaved chunks exactly as if each owned its buffers, back to front and per texture page', () => {
    const { gl, uploads } = recording();
    const m = allocateMaterials(gl, pack());
    const water = m.resources.layerIds.indexOf(WATER), big = m.resources.layerIds.indexOf(BIG);
    expect(m.pageOf[water]).not.toBe(m.pageOf[big]);
    const specs = [
      { layers: [water], n: 500 }, { layers: [water, big], n: 3000 }, { layers: [water], n: 120 }, { layers: [big, water], n: 777 },
    ];
    const geo = new Geometry(gl);
    const meshes = specs.map((s, i) => translucent(s.layers, s.n, i + 1));
    const centers = meshes.map((x, i) => quadCenters(new Uint8Array(x.translucent.vertices.slice(0)), specs[i]!.n));
    const chunks = meshes.map(x => geo.upload(x, m));
    // Interleave: every view sorts every chunk before the next view, all through ONE workspace.
    const got: IndexArray[][] = specs.map(() => []);
    for (const f of views) {
      chunks.forEach((c, i) => {
        const before = uploads.length;
        c.layers[2]!.sort!([...f]);
        expect(uploads.length).toBe(before + 1);
        got[i]!.push(uploads[uploads.length - 1]!);
      });
    }
    specs.forEach((spec, i) => {
      // Reference: the same chunk sorted alone, in its own Geometry (own workspace).
      const solo = recording();
      const sm = allocateMaterials(solo.gl, pack());
      const chunk = new Geometry(solo.gl).upload(translucent(spec.layers, spec.n, i + 1), sm);
      views.forEach((f, v) => {
        chunk.layers[2]!.sort!([...f]);
        const idx = got[i]![v]!;
        expect(idx.length).toBe(spec.n * 6); // exactly this layer's quads, never the workspace capacity
        expect(idx).toEqual(solo.uploads[v]);
        const order = drawOrder(idx);
        expect(new Set(order).size).toBe(spec.n); // a permutation: nothing lost, nothing drawn twice
        // Back to front within every texture-page run (512 depth buckets: allow one bucket of slack).
        const c = centers[i]!, depth = (q: number) => c[q * 3]! * f[0] + c[q * 3 + 1]! * f[1] + c[q * 3 + 2]! * f[2];
        const all = order.map(depth), slack = (Math.max(...all) - Math.min(...all)) / 511 + 1e-4;
        for (const run of chunks[i]!.layers[2]!.runs) {
          for (let k = run.first + 1; k < run.first + run.count; k++) expect(all[k - 1]! + slack).toBeGreaterThanOrEqual(all[k]!);
        }
      });
      expect(chunks[i]!.layers[2]!.runs.map(r => r.count).reduce((a, b) => a + b, 0)).toBe(spec.n);
      expect(chunks[i]!.layers[2]!.runs).toHaveLength(spec.layers.length);
    });
  });

  it('keeps the upload order of a layer with no depth spread, per page, after sorting a bigger layer', () => {
    const { gl, uploads } = recording();
    const m = allocateMaterials(gl, pack());
    const water = m.resources.layerIds.indexOf(WATER), big = m.resources.layerIds.indexOf(BIG);
    /** A flat sheet: every quad centre at the same height, so looking straight down gives no depth to sort by. */
    const sheet = (layers: number[], n: number): MeshResult => {
      const w = new VertexWriter(n * 4);
      for (let q = 0; q < n; q++) {
        const x = (q * 5) % 60, z = (q * 9) % 60, v = w.beginQuad();
        [[0, 0], [0, 1], [1, 1], [1, 0]].forEach(([dx, dz], k) => w.vertex(v + k, x + dx!, 62.875, z + dz!, dx!, dz!, AFFINE_TOP,
          layers[q % layers.length]!, 0x3f76e4, 255, 255, 0, FLAG_TILE | FLAG_WATER | 1, 0));
      }
      const mesh = emptyMesh(0, 0, 0);
      mesh.translucent = { vertices: w.take(), quads: w.quads };
      return mesh;
    };
    const geo = new Geometry(gl);
    const noise = geo.upload(translucent([water, big], 900, 7), m), single = geo.upload(sheet([water], 50), m), paged = geo.upload(sheet([water, big], 60), m);
    noise.layers[2]!.sort!([0.3, -0.8, 0.5]); // leaves the workspace full of another layer's data
    // Almost straight down: a depth spread of ~6e-6 that is below the sort threshold. Bucketing it anyway would
    // order the quads by x instead of keeping the mesh order.
    const down: Vec3 = [1e-7, -1, 0];
    single.layers[2]!.sort!([...down]);
    expect(drawOrder(uploads[uploads.length - 1]!)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    noise.layers[2]!.sort!([-0.6, -0.5, 0.62]);
    paged.layers[2]!.sort!([...down]);
    const order = drawOrder(uploads[uploads.length - 1]!);
    // Page of water first (even quads), then the other page (odd quads), each in mesh order.
    const [first, second] = m.pageOf[water]! < m.pageOf[big]! ? [0, 1] : [1, 0];
    expect(order).toEqual([...Array.from({ length: 30 }, (_, i) => i * 2 + first), ...Array.from({ length: 30 }, (_, i) => i * 2 + second)]);
  });

  it('keeps one workspace sized for the largest layer however many chunks are resident', () => {
    const { gl } = fakeGl();
    const m = allocateMaterials(gl, pack());
    const water = m.resources.layerIds.indexOf(WATER);
    const geo = new Geometry(gl);
    const N = 3000, cap = 4096; // next power of two
    const sortAll = (chunks: ReturnType<Geometry['upload']>[]) => { for (const f of views) for (const c of chunks) c.layers[2]!.sort!([...f]); };
    const first = [geo.upload(translucent([water], N, 1), m)];
    sortAll(first);
    const one = geo.sortScratch.bytes;
    // depths (4) + buckets (2) + index data (12) per quad of capacity, plus the 512 bucket counters and page cursors.
    expect(one).toBe(cap * (4 + 2 + 12) + 512 * 4 + geo.sortScratch.cursor.byteLength);
    expect(geo.sortScratch.order.length).toBe(0); // single-page layers never need the placement array
    const many = Array.from({ length: 64 }, (_, i) => geo.upload(translucent([water], 200 + (i * 41) % (N - 200), i + 2), m));
    sortAll(many);
    sortAll(first);
    expect(geo.sortScratch.bytes).toBe(one); // 65 resident translucent chunks: not one byte more
    expect(geo.sortScratch.capacity).toBe(cap);
    // The private buffers this replaces were 34 bytes per translucent quad, per chunk.
    const quads = N + many.reduce((n, c) => n + c.layers[2]!.quads, 0);
    expect(one).toBeLessThan(quads * 34 / 10);
    geo.dispose();
    expect(geo.sortScratch.capacity).toBe(0);
    expect(geo.sortScratch.bytes).toBe(512 * 4);
  });

  it('widens at primitive restart without a capacity change and reuses storage for subsequent small sorts', () => {
    const { gl, uploads } = recording();
    const m = allocateMaterials(gl, pack()), geo = new Geometry(gl);
    const layers = [m.resources.layerIds.indexOf(WATER), m.resources.layerIds.indexOf(BIG)];
    for (const n of [16383, 16384, 16385, 127]) {
      const mesh = translucent(layers, n, 1);
      const layer = geo.upload(mesh, m).layers[2]!;
      layer.sort!([0, 0, 1]);
      const idx = uploads.at(-1)!;
      const bytes = n < 16384 ? 12 : 24;
      expect(idx.byteLength).toBe(n * bytes);
      expect(layer.indexBytes).toBe(bytes);
      expect(meshBytes(mesh)).toBe(mesh.translucent.vertices.byteLength + idx.byteLength);
      let max = 0;
      for (const v of idx) max = Math.max(max, v);
      expect(max).toBe(n * 4 - 1);
    }
    expect(geo.sortScratch.indices(127).buffer).toBe(geo.sortScratch.indices(16385).buffer);
  });

  it('grows the workspace on demand and adds the placement array only for multi-page layers', () => {
    const s = new SortScratch();
    expect(s.capacity).toBe(0);
    s.reserve(100, false, 1);
    expect(s.capacity).toBe(256);
    expect(s.elements.length).toBe(256 * 6);
    expect(s.order.length).toBe(0);
    s.reserve(300, true, 3);
    expect(s.capacity).toBe(512);
    expect(s.order.length).toBe(512);
    expect(s.cursor.length).toBe(3);
    const { depths, elements } = s;
    s.reserve(512, true, 2);
    expect(s.depths).toBe(depths); // fits: nothing is reallocated
    expect(s.elements).toBe(elements);
    s.release();
    expect(s.bytes).toBe(512 * 4);
    // A big single-page layer first, then a small multi-page one: the placement array appears at full capacity.
    s.reserve(1000, false, 0);
    expect([s.capacity, s.order.length, s.cursor.length]).toEqual([1024, 0, 0]);
    s.reserve(100, true, 2);
    expect([s.capacity, s.order.length, s.cursor.length]).toEqual([1024, 1024, 2]);
  });
});

// ------------------------------------------------------------------ renderer frame: order, shadows, filtering
describe('renderer draw order and per-quality GPU cost', () => {
  const noon: RenderSettings = { time: 6000, dimension: 'overworld', shadows: true, raining: false, quality: 'fancy' };

  function chunkMesh(scX: number, scZ: number, opts: { unitScale?: number; translucent?: boolean; lod?: number } = {}): MeshResult {
    const quad = () => {
      const w = new VertexWriter(4);
      const v = w.beginQuad();
      [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], k) => w.vertex(v + k, a!, 64, b!, 0, 0, -1, 0, 0xffffff, 255, 255, 0, 1, 0));
      return { vertices: w.take(), quads: 1 };
    };
    const m = emptyMesh(scX, scZ, opts.lod ?? 0);
    m.solid = quad();
    if (opts.translucent) m.translucent = quad();
    m.minY = 64; m.maxY = 64;
    if (opts.unitScale) m.unitScale = opts.unitScale;
    return m;
  }
  function setup(glOpts: Parameters<typeof fakeGl>[0] = {}) {
    const fake = fakeGl(glOpts);
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    let now = 1000;
    const r = initRenderer(canvas, fake.gl, { now: () => now });
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 200);
    return { fake, r, camera, visible: new Set<string>(), tick: (ms: number) => { now += ms; } };
  }
  /** Eye-relative chunk offsets of the main program's draws, split at the pass boundaries. */
  function offsets(fake: ReturnType<typeof fakeGl>) {
    const k = K(fake.gl);
    const sky = fake.calls.findIndex(c => c.name === 'drawArrays');
    const blend = fake.calls.findIndex((c, i) => i > sky && c.name === 'enable' && c.args[0] === k.BLEND);
    const macroAt = fake.calls.findIndex((c, i) => i > sky && c.name === 'enable' && c.args[0] === k.POLYGON_OFFSET_FILL);
    const at = (from: number, to: number) => fake.calls.slice(from, to)
      .filter(c => c.name === 'uniform3f' && (c.args[0] as { name: string }).name === 'uOffset').map(c => c.args.slice(1) as number[]);
    return {
      detail: at(sky, macroAt >= 0 && macroAt < blend ? macroAt : blend),
      macro: macroAt >= 0 && macroAt < blend ? at(macroAt, blend) : [],
      blended: at(blend, fake.calls.length),
    };
  }
  const settle = (s: ReturnType<typeof setup>, settings: RenderSettings) => {
    s.r.draw(s.camera, settings, s.visible);
    s.tick(1000); // past every fade
    s.r.draw(s.camera, settings, s.visible);
  };

  it('draws opaque detail and macro chunks nearest first and blended chunks farthest first', () => {
    const s = setup();
    // Streamed in far-to-near and shuffled order: the draw order must not depend on it.
    const detail = [[5, 0], [-3, 2], [0, 0], [4, -4], [1, 1], [-6, -1], [2, 3], [0, -5]] as const;
    for (const [x, z] of detail) { s.r.put(`d${x}:${z}`, chunkMesh(x, z, { translucent: true })); s.visible.add(`d${x}:${z}`); }
    const macro = [[1, 0], [-1, 0], [0, 0], [0, -1], [-1, -1], [-2, 0]] as const;
    for (const [x, z] of macro) { s.r.put(`m${x}:${z}`, chunkMesh(x * 8, z * 8, { unitScale: 8, lod: 2 })); s.visible.add(`m${x}:${z}`); }
    settle(s, { ...noon, shadows: false });
    s.fake.reset();
    const sort = vi.spyOn(Array.prototype, 'sort'), some = vi.spyOn(Array.prototype, 'some');
    s.r.draw(s.camera, { ...noon, shadows: false }, s.visible);
    // No comparator closures or merge buffers in a frame: the draw lists are ordered in place.
    expect(sort).not.toHaveBeenCalled();
    expect(some).not.toHaveBeenCalled();
    const o = offsets(s.fake), eye = s.camera.eye(), f = s.camera.forward();
    /**
     * Squared distance from the eye to the box [x, x + ext] × {y = 64} × [z, z + ext], from the eye-relative origin
     * the draw was issued with (its y component is the mesh's y origin, 0 here, minus the eye height).
     */
    const near = (off: number[], ext: number) => {
      const d = (lo: number, hi: number) => (lo > 0 ? lo : hi < 0 ? -hi : 0);
      return d(off[0]!, off[0]! + ext) ** 2 + (off[1]! + 64) ** 2 + d(off[2]!, off[2]! + ext) ** 2;
    };
    const ascending = (v: number[]) => v.every((x, i) => i === 0 || v[i - 1]! <= x);
    const drawnDetail = o.detail.map(off => near(off, 64)), drawnMacro = o.macro.map(off => near(off, 512));
    expect(drawnDetail.length).toBeGreaterThanOrEqual(4);
    expect(drawnMacro.length).toBeGreaterThanOrEqual(3);
    expect(ascending(drawnDetail)).toBe(true);
    expect(ascending(drawnMacro)).toBe(true);
    expect(new Set(drawnDetail).size).toBeGreaterThan(2); // a real ordering, not all ties
    // Every culled-in chunk is still drawn exactly once per pass.
    expect(o.detail.length + o.macro.length).toBe(s.r.stats.chunks);
    expect(new Set(o.detail.map(String)).size).toBe(o.detail.length);
    // Blended water keeps the opposite order: farthest view depth first.
    expect(o.blended.length).toBe(o.detail.length);
    const depth = o.blended.map(off => (off[0]! + 32) * f[0] + (off[1]! + 64) * f[1] + (off[2]! + 32) * f[2]);
    expect(depth.every((x, i) => i === 0 || depth[i - 1]! >= x)).toBe(true);
    expect(eye[1]).toBeGreaterThan(64);
  });

  it('hands the camera scratch vectors instead of allocating a pose per frame', () => {
    const s = setup();
    s.r.put('d', chunkMesh(0, 0)); s.visible.add('d');
    const eye = vi.spyOn(s.camera, 'eye'), fwd = vi.spyOn(s.camera, 'forward'), focus = vi.spyOn(s.camera, 'focus');
    s.r.draw(s.camera, noon, s.visible);
    s.r.draw(s.camera, noon, s.visible);
    for (const spy of [eye, fwd, focus]) {
      expect(spy).toHaveBeenCalledTimes(2);
      expect(Array.isArray(spy.mock.calls[0]![0])).toBe(true);
      expect(spy.mock.calls[1]![0]).toBe(spy.mock.calls[0]![0]); // the same vector, frame after frame
    }
    // project() / clip() still answer from the last drawn eye.
    expect(s.r.project([32, 64, 32])).not.toBeNull();
    // A camera that ignores the scratch argument (a plain test double) keeps working.
    const plain = { ...s.camera, mode: 'orbit', distance: 200, fov: s.camera.fov, near: 0.5, far: 20000,
      eye: () => [32, 180, 160] as Vec3, forward: () => [0, -0.6, -0.8] as Vec3, focus: () => [32, 64, 32] as Vec3 } as unknown as Camera;
    s.r.draw(plain, noon, s.visible);
    expect(s.r.clip([32, 180, 160])![3]).toBeCloseTo(0, 6); // the eye itself: w = 0
  });

  it('renders shadows at 1024² for fancy and 2048² for ultra, and keeps no shadow map at all for fast', () => {
    const s = setup();
    const k = K(s.fake.gl);
    const storage = () => s.fake.calls.filter(c => c.name === 'texStorage2D').map(c => [c.args[3], c.args[4]]);
    const shadowViewports = () => s.fake.calls.filter(c => c.name === 'viewport' && c.args[2] === c.args[3]).map(c => c.args[2]);
    const texel = () => named(s.fake.calls, 'uniform1f', 'uShadowTexel').map(c => c.args[1]);
    // Start-up allocates only the 1×1 placeholder: 16 MiB of depth storage is no longer paid before it is used.
    expect(storage()).toEqual([[1, 1]]);
    expect(SHADOW_SIZE).toBe(2048);
    expect(SHADOW_SIZE_FANCY).toBe(1024);
    expect([shadowSizeFor('ultra'), shadowSizeFor('fancy'), shadowSizeFor(undefined)]).toEqual([2048, 1024, 1024]);
    for (let x = -1; x <= 1; x++) { s.r.put(`${x}`, chunkMesh(x, 0)); s.visible.add(`${x}`); }

    s.fake.reset();
    s.r.draw(s.camera, noon, s.visible);
    expect(storage()).toEqual([[1024, 1024]]);
    expect(shadowViewports()).toEqual([1024]);
    expect(texel()).toEqual([1 / 1024]);
    expect(s.r.stats.shadowPasses).toBe(1);
    expect(s.fake.count('deleteTexture')).toBe(1); // the placeholder it replaced
    // Still frames reuse both the map and its storage.
    s.fake.reset();
    s.r.draw(s.camera, noon, s.visible);
    expect(storage()).toEqual([]);
    expect(shadowViewports()).toEqual([]);
    expect(s.r.stats.shadowPasses).toBe(1);

    // Ultra: a fresh 2048² map, re-rendered at once (never sampled at the wrong resolution).
    s.fake.reset();
    s.r.draw(s.camera, { ...noon, quality: 'ultra' }, s.visible);
    expect(storage()).toEqual([[2048, 2048]]);
    expect(shadowViewports()).toEqual([2048]);
    expect(texel()).toEqual([1 / 2048]);
    expect(named(s.fake.calls, 'uniform1f', 'uShadowOn').map(c => c.args[1])).toEqual([2]);
    expect(s.r.stats.shadowPasses).toBe(2);
    expect(s.fake.count('deleteTexture')).toBe(1);
    expect(s.fake.count('deleteFramebuffer')).toBe(1);

    // Fast (or shadows switched off): the map is released, only the placeholder remains bound.
    s.fake.reset();
    s.r.draw(s.camera, { ...noon, quality: 'fast' }, s.visible);
    expect(storage()).toEqual([[1, 1]]);
    expect(shadowViewports()).toEqual([]);
    expect(named(s.fake.calls, 'uniform1f', 'uShadowOn').map(c => c.args[1])).toEqual([0]);
    expect(s.r.stats.shadowDrawCalls).toBe(0);
    const bound = s.fake.calls.filter(c => c.name === 'bindTexture' && c.args[0] === k.TEXTURE_2D && c.args[1]);
    expect(bound.length).toBeGreaterThan(0); // the shadow sampler never reads an unbound unit
    s.fake.reset();
    s.r.draw(s.camera, { ...noon, shadows: false }, s.visible);
    expect(storage()).toEqual([]); // already released: nothing to do

    s.r.dispose();
  });

  it('falls back to unshadowed frames when the driver refuses the shadow map, without retrying every frame', () => {
    const fake = fakeGl();
    let framebuffers = 0;
    const gl = new Proxy(fake.gl, {
      get(target, prop) {
        // The 1×1 placeholder succeeds; every later (real) framebuffer allocation fails.
        if (prop === 'createFramebuffer') return () => (framebuffers++ === 0 ? { kind: 'framebuffer' } : null);
        return (target as unknown as Record<string | symbol, unknown>)[prop];
      },
    });
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    const r = initRenderer(canvas, gl);
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 200);
    r.put('d', chunkMesh(0, 0));
    const visible = new Set(['d']);
    for (let i = 0; i < 5; i++) expect(() => r.draw(camera, noon, visible)).not.toThrow();
    expect(framebuffers).toBe(2); // one refused attempt, then remembered
    expect(r.stats.shadowPasses).toBe(0);
    expect(r.stats.drawCalls).toBeGreaterThan(0);
    expect(named(fake.calls, 'uniform1f', 'uShadowOn').every(c => c.args[1] === 0)).toBe(true);
  });

  it('shades ultra from the 1024² map when the driver refuses 2048², and remembers the refusal', () => {
    const fake = fakeGl();
    let lastSize = 0, refused = 0;
    const gl = new Proxy(fake.gl, {
      get(target, prop) {
        const real = (target as unknown as Record<string | symbol, unknown>)[prop];
        if (prop === 'texStorage2D') return (...a: number[]) => { lastSize = a[3]!; return (real as (...x: number[]) => void)(...a); };
        // The framebuffer of a 2048² depth texture is reported incomplete.
        if (prop === 'checkFramebufferStatus') return (...a: number[]) => (lastSize === 2048 ? (refused++, 0) : (real as (...x: number[]) => number)(...a));
        return real;
      },
    });
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    const r = initRenderer(canvas, gl);
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 200);
    r.put('d', chunkMesh(0, 0));
    const visible = new Set(['d']);
    const ultra: RenderSettings = { ...noon, quality: 'ultra' };
    fake.reset();
    for (let i = 0; i < 4; i++) r.draw(camera, ultra, visible);
    expect(refused).toBe(1); // asked once, never again
    expect(fake.calls.filter(c => c.name === 'texStorage2D').map(c => c.args[3])).toEqual([2048, 1024]);
    expect(fake.calls.filter(c => c.name === 'viewport' && c.args[2] === c.args[3]).map(c => c.args[2])).toEqual([1024]);
    expect(named(fake.calls, 'uniform1f', 'uShadowOn').map(c => c.args[1])).toEqual([2, 2, 2, 2]); // still the 9-tap ultra filter
    expect(named(fake.calls, 'uniform1f', 'uShadowTexel').map(c => c.args[1])).toEqual([1 / 1024, 1 / 1024, 1 / 1024, 1 / 1024]);
    expect(r.stats.shadowPasses).toBe(1);
    // Fancy keeps using the same map: no reallocation, no new pass.
    fake.reset();
    r.draw(camera, noon, visible);
    expect(fake.count('texStorage2D')).toBe(0);
    expect(r.stats.shadowPasses).toBe(1);
  });

  it('keeps real shadow maps usable after a failed shrink to the placeholder', () => {
    const fake = fakeGl();
    let lastSize = 0, failPlaceholder = false;
    const gl = new Proxy(fake.gl, {
      get(target, prop) {
        const real = (target as unknown as Record<string | symbol, unknown>)[prop];
        if (prop === 'texStorage2D') return (...a: number[]) => { lastSize = a[3]!; return (real as (...x: number[]) => void)(...a); };
        if (prop === 'checkFramebufferStatus') return (...a: number[]) => (failPlaceholder && lastSize === 1 ? 0 : (real as (...x: number[]) => number)(...a));
        return real;
      },
    });
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    const r = initRenderer(canvas, gl);
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 200);
    r.put('d', chunkMesh(0, 0));
    const visible = new Set(['d']);
    r.draw(camera, { ...noon, quality: 'ultra' }, visible);
    failPlaceholder = true;
    expect(() => r.draw(camera, { ...noon, quality: 'fast' }, visible)).not.toThrow(); // the 1×1 swap fails here
    failPlaceholder = false;
    fake.reset();
    r.draw(camera, noon, visible);
    expect(named(fake.calls, 'uniform1f', 'uShadowOn').map(c => c.args[1])).toEqual([1]);
    expect(fake.calls.filter(c => c.name === 'viewport' && c.args[2] === c.args[3]).map(c => c.args[2])).toEqual([1024]);
    r.dispose();
  });

  it('snaps the light to the texel grid of whichever shadow resolution is active', () => {
    const sun: Vec3 = [0.3, 0.9, 0.3];
    for (const size of [SHADOW_SIZE, SHADOW_SIZE_FANCY]) {
      const texel = 2 * 160 / size;
      // However the anchor pans, a fixed world point only ever moves by whole texels of this map (no shimmer)...
      const project = (shift: number) => transformPoint(shadowMatrix([1000 + shift, 100, 0], [1000 + shift, 64, 0], sun, size), [10 - shift, -36, 12]);
      const a = project(0);
      for (const shift of [texel * 0.2, texel * 0.7, 0.01, 3.3, 17.77]) {
        const b = project(shift);
        for (const axis of [0, 1] as const) {
          const texels = (a[axis] - b[axis]) * size / 2;
          expect(Math.abs(texels - Math.round(texels))).toBeLessThan(1e-3);
        }
      }
      expect(texel).toBe(size === SHADOW_SIZE ? 0.15625 : 0.3125);
      // ...and the light-space origin always lands on a whole texel of this map.
      const m = shadowMatrix([0, 0, 0], [123.4, 64, -77.7], sun, size);
      const o = transformPoint(m, [0, 0, 0]);
      for (const c of [o[0], o[1]]) expect(Math.abs(c * size / 2 - Math.round(c * size / 2))).toBeLessThan(1e-3);
    }
    expect(shadowMatrix([0, 0, 0], [0, 0, 0], sun)).toEqual(shadowMatrix([0, 0, 0], [0, 0, 0], sun, SHADOW_SIZE));
  });

  it('retunes anisotropic filtering per quality with one texParameterf per page, only when it changes', () => {
    const s = setup({ anisotropy: 16 });
    const set = () => s.fake.calls.filter(c => c.name === 'texParameterf' && c.args[1] === ANISOTROPY_EXT.TEXTURE_MAX_ANISOTROPY_EXT).map(c => c.args[2]);
    expect(ANISOTROPY).toEqual({ ultra: 8, fancy: 4, fast: 2 });
    expect([anisotropyFor('ultra'), anisotropyFor('fancy'), anisotropyFor('fast'), anisotropyFor(undefined)]).toEqual([8, 4, 2, 4]);
    expect(set()).toEqual([8]); // allocation: the single (white) page starts at the ultra level
    s.r.put('d', chunkMesh(0, 0)); s.visible.add('d');
    s.fake.reset();
    s.r.draw(s.camera, noon, s.visible);
    expect(set()).toEqual([4]);
    s.fake.reset();
    for (let i = 0; i < 3; i++) s.r.draw(s.camera, noon, s.visible);
    expect(set()).toEqual([]); // steady frames never touch the sampler state
    s.fake.reset();
    s.r.draw(s.camera, { ...noon, quality: 'fast' }, s.visible);
    expect(set()).toEqual([2]);
    s.fake.reset();
    s.r.draw(s.camera, { ...noon, quality: 'ultra' }, s.visible);
    expect(set()).toEqual([8]);
  });

  it('clamps anisotropy to the hardware maximum and stays silent without the extension', () => {
    const weak = fakeGl({ anisotropy: 2 });
    const m = allocateMaterials(weak.gl, null);
    expect(m.anisotropy).toBe(2);
    weak.reset();
    m.setAnisotropy(8);
    m.setAnisotropy(4);
    expect(weak.count('texParameterf')).toBe(0); // already at the 2× ceiling
    m.setAnisotropy(1);
    expect(m.anisotropy).toBe(1);
    expect(weak.count('texParameterf')).toBe(1);
    const none = fakeGl();
    const plain = allocateMaterials(none.gl, null);
    expect(plain.anisotropy).toBe(1);
    none.reset();
    plain.setAnisotropy(8);
    expect(none.calls).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ shader contracts
describe('shader hot paths', () => {
  it('skips work whose result is never sampled and keeps every dissolve / mask path', () => {
    // Solid shadow casters decode no uv and fetch no tile affine.
    expect(SHADOW_VS).toMatch(/uniform int uPass;/);
    expect(SHADOW_VS).toMatch(/if \(uPass == 1\) \{\s*vUV = vertexUV\(vFlags, vTileAB, vTileC\);/);
    expect(SHADOW_FS).toMatch(/if \(uPass == 1\)/);
    // The shadow projection is computed only for shadowed detail geometry.
    expect(MAIN_VS).toMatch(/if \(uShadowOn > 0\.5 && uMacro < 0\.5\) \{[^}]*vShadowPos = uShadowMat \* vec4\(rel \+ n \* 0\.04, 1\.0\);/);
    expect(MAIN_FS).toMatch(/float sh = \(ndl > 0\.0 && uMacro < 0\.5\) \? shadowFactor\(n\) : 1\.0;/);
    expect(MAIN_FS).toMatch(/if \(uShadowOn < 0\.5\) return 1\.0;/);
    // Bias follows the texel footprint: ×1 at 2048² (ultra unchanged), ×2 at 1024².
    expect(MAIN_FS).toMatch(/\* \(uShadowTexel \* 2048\.0\)/);
    // Bidirectional Bayer dissolve, detail mask and fog emergence are untouched.
    for (const token of ['int bayer4(ivec2 p)', 'uniform uint uMask[32];', 'uniform uvec4 uFadeMask[32];', 'uniform ivec2 uFadeSteps;',
      'if (bayer < uFadeSteps.x || bayer >= uFadeSteps.y) discard;', 'if (ds >= 16) discard;', 'uFogEmerge']) expect(MAIN_FS).toContain(token);
    // Uniforms shared by both stages keep one type and precision.
    for (const src of [MAIN_VS, MAIN_FS]) {
      expect(src).toContain('precision highp float;');
      expect(src).toContain('uniform float uShadowOn;');
      expect(src).toContain('uniform float uMacro;');
    }
    for (const src of [SHADOW_VS, SHADOW_FS]) expect(src).toContain('precision highp int;');
  });
});

// ------------------------------------------------------------------ per-frame math
describe('allocation-free frame helpers', () => {
  it('returns the same poses with and without a scratch vector in every camera mode', () => {
    const c = new Camera();
    c.jumpTo([10.5, 70, -3.25], 137);
    c.yaw = 0.7; c.pitch = -0.4;
    for (const mode of ['orbit', 'fly'] as const) {
      c.mode = mode;
      c.flyPos = [4, 90, 8];
      for (const fn of ['eye', 'forward', 'focus'] as const) {
        const out: Vec3 = [9, 9, 9];
        const fresh = c[fn]();
        expect(c[fn](out)).toBe(out);
        expect(out).toEqual(fresh);
        expect(c[fn]()).not.toBe(fresh); // no scratch: still a fresh array every call
      }
    }
    c.mode = 'fly';
    expect(c.eye()).toEqual([4, 90, 8]);
    expect(c.eye()).not.toBe(c.flyPos);
  });

  it('builds the same view rotation and frustum planes as the vector formulation', () => {
    const cross = (a: number[], b: number[]) => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
    const norm = (a: number[]) => { const l = Math.hypot(...a) || 1; return a.map(v => v / l); };
    const reference = (f: number[], up = [0, 1, 0]) => {
      const z = norm(f.map(v => -v));
      let x = cross(up, z);
      if (Math.hypot(...x) < 1e-6) x = cross([0, 0, -1], z);
      x = norm(x);
      const y = cross(z, x);
      return Float32Array.from([x[0]!, y[0]!, z[0]!, 0, x[1]!, y[1]!, z[1]!, 0, x[2]!, y[2]!, z[2]!, 0, 0, 0, 0, 1]);
    };
    const dirs: Vec3[] = [[0, -1, 0], [0, 1, 0], [0.3, -0.8, 0.52], [-0.9, 0.1, 0.42], [0, 0, -1], [1, 0, 0], [0.57, -0.58, -0.58]];
    const plus = (m: ArrayLike<number>) => Array.from(m, v => v + 0); // -0 and +0 are the same matrix entry
    for (const f of dirs) {
      expect(plus(viewRotation(mat4(), f))).toEqual(plus(reference(f)));
      expect(plus(viewRotation(mat4(), f, [0, 0, 1]))).toEqual(plus(reference(f, [0, 0, 1])));
    }
    const m = viewRotation(mat4(), [0.3, -0.8, 0.52]);
    m[12] = 3; m[13] = -7; m[14] = 11; m[3] = 0.1; m[7] = -0.2; m[11] = 0.3;
    const planes = frustumPlanes(m);
    const row = (r: number, c: number) => m[c * 4 + r]!;
    [[1, 0], [-1, 0], [1, 1], [-1, 1], [1, 2], [-1, 2]].forEach(([sign, r], i) => {
      const p = [0, 1, 2, 3].map(c => row(3, c) + sign! * row(r!, c));
      const l = Math.hypot(p[0]!, p[1]!, p[2]!) || 1;
      expect(plus(planes.subarray(i * 4, i * 4 + 4))).toEqual(plus(p.map(v => v / l)));
    });
    const out = new Float64Array(24);
    expect(frustumPlanes(m, out)).toBe(out);
  });
});

// ------------------------------------------------------------------ low-memory budgets
describe('low-memory device budgets', () => {
  const MiB = 1024 * 1024;
  it('shrinks the in-heap tile LRU on <= 4 GiB devices and keeps the disk cache', async () => {
    expect([TILE_CACHE_L1_BYTES, TILE_CACHE_L1_BYTES_MID, TILE_CACHE_L1_BYTES_LOW]).toEqual([48 * MiB, 24 * MiB, 16 * MiB]);
    expect([undefined, 8, 6, 4.01].map(tileCacheBytesFor)).toEqual([48 * MiB, 48 * MiB, 48 * MiB, 48 * MiB]);
    expect([4, 3].map(tileCacheBytesFor)).toEqual([24 * MiB, 24 * MiB]);
    expect([2, 1, 0.5, 0.25].map(tileCacheBytesFor)).toEqual([16 * MiB, 16 * MiB, 16 * MiB, 16 * MiB]);
    expect([0, -1, NaN].map(tileCacheBytesFor)).toEqual([48 * MiB, 48 * MiB, 48 * MiB]); // nonsense = unknown
    const low = new TileCache({ maxBytes: tileCacheBytesFor(2), storage: null });
    expect(low.maxBytes).toBe(16 * MiB);
    const etag = '"v1"', url = (i: number) => `https://h/api/maps/w/frame?lod=0&x=${i}&z=0&v=v1`;
    for (let i = 0; i < 5; i++) low.put(url(i), etag, { status: 200, tag: etag, bytes: new Uint8Array(5 * MiB) });
    // 5 × 5 MiB into 16 MiB: the three most recent tiles stay, the oldest two were evicted.
    expect(low.size).toBe(3);
    expect(low.bytes).toBe(15 * MiB);
    expect(await low.get(url(0), etag)).toBeNull();
    expect((await low.get(url(4), etag))!.byteLength).toBe(5 * MiB);
    // The same five tiles all fit the full-size cache.
    const full = new TileCache({ maxBytes: tileCacheBytesFor(8), storage: null });
    for (let i = 0; i < 5; i++) full.put(url(i), etag, { status: 200, tag: etag, bytes: new Uint8Array(5 * MiB) });
    expect(full.size).toBe(5);
  });

  it('scales only the mesh cache budgets of a preset, never what is on screen', () => {
    expect(LOW_MEMORY_BUDGET_SCALE).toEqual({ low: 0.4, mid: 0.6 });
    for (const q of ['ultra', 'fancy', 'fast'] as const) {
      const base = STREAM_QUALITY_PRESETS[q];
      for (const gb of [undefined, 8, 6, 0, NaN]) expect(streamPresetFor(q, gb)).toBe(base); // untouched presets
      for (const [gb, scale] of [[4, 0.6], [3, 0.6], [2, 0.4], [1, 0.4], [0.5, 0.4]] as const) {
        const p = streamPresetFor(q, gb);
        expect(p.budgetBytes).toBe(Math.round(base.budgetBytes * scale));
        expect(p.macroBudgetBytes).toBe(Math.round(base.macroBudgetBytes * scale));
        expect(p).toMatchObject({ detailRanges: base.detailRanges, maxDetail: base.maxDetail, macroLodRanges: base.macroLodRanges, macroViewDistance: base.macroViewDistance });
      }
    }
    expect(streamPresetFor('fancy', 4)).toMatchObject({ budgetBytes: Math.round(GPU_BUDGET_BYTES * 0.6), macroBudgetBytes: Math.round(MACRO_BUDGET_BYTES * 0.6) });
    // The weakest combination still caches some off-screen meshes.
    expect(streamPresetFor('fast', 1).budgetBytes).toBe(64 * MiB);
  });

  it('counts the index buffer of translucent layers in the GPU byte budget', () => {
    const m = emptyMesh(0, 0, 0);
    m.solid = { vertices: new ArrayBuffer(800), quads: 10 };
    m.cutout = { vertices: new ArrayBuffer(160), quads: 2 };
    expect(meshBytes(m)).toBe(960);
    m.translucent = { vertices: new ArrayBuffer(400), quads: 5 };
    expect(TRANSLUCENT_INDEX_BYTES).toBe(24);
    expect(meshBytes(m)).toBe(960 + 400 + 5 * 12);
  });
});

it('preserves bucket iteration, macro children and membership across negative shard boundaries and replacements', () => {
  const coords = new CoordIndex([[0, 0], [0, 0]]), macros = new MacroIndex();
  const scan = () => {
    const out: number[][] = [];
    coords.forEach(-64, 0, -64, 0, (x, z) => out.push([x, z]));
    return out;
  };
  const points = [[-64, -64], [-64, -1], [-63, -63], [-49, -49], [-1, -1]];
  const shard = Int32Array.from(points.flat());
  coords.replaceShard(-1, -1, shard); macros.replaceShard(-1, -1, shard);
  expect(scan()).toEqual([[0, 0], points[0], points[2], points[3], points[1], points[4]]);
  expect(macros.get('16:-4:-4')?.map(t => t.key)).toEqual(['8:-8:-8', '8:-7:-7']);
  for (const [x, z] of points) expect(coords.has(`${x}:${z}`)).toBe(true);
  coords.replaceShard(-1, -1, shard.slice(-2)); macros.replaceShard(-1, -1, shard.slice(-2));
  expect(scan()).toEqual([[0, 0], [-1, -1]]);
  expect(coords.has('-64:-1')).toBe(false);
  expect(macros.has('8:-8:-8')).toBe(false);
  expect(macros.has('8:-1:-1')).toBe(true);
});

// ------------------------------------------------------------------ far-field merge
describe('watertight far-field flat regions', () => {
  const names = ['minecraft:air', 'minecraft:stone', 'minecraft:grass_block', 'minecraft:sand', 'minecraft:water'];
  function resources() {
    const json: BakedJson = { format: 'yuiatlas-baked-v1', pngs: [], textures: {}, quads: [], blocks: {} };
    for (const n of ['stone', 'grass_block', 'sand']) {
      json.textures[`fixture:${n}`] = { png: 0, w: 16, h: 16, present: true };
      const cube = Array.from({ length: 6 }, (_, dir) => {
        const { pos, uv } = unitFace(dir);
        return json.quads.push([...pos, ...uv, `fixture:${n}`, dir, dir, 0, TintKind.NONE, 0, Layer.SOLID, dir, 0, 1]) - 1;
      });
      json.blocks[`minecraft:${n}`] = { state: `minecraft:${n}`, t: 'cube', o: 1, a: [[1, cube]] };
    }
    json.textures[WATER] = { png: 0, w: 16, h: 16, present: true };
    json.blocks['minecraft:air'] = { state: 'minecraft:air', t: 'air' };
    json.blocks['minecraft:water'] = { state: 'minecraft:water', t: 'fluid', fl: 'water' };
    const res = meshResources(compileResources(json));
    return { res, pal: mapPalette(res, names, ['minecraft:plains']) };
  }
  /** Deterministic value noise in [0, 1). */
  function noise(x: number, z: number): number {
    const h = (ix: number, iz: number) => {
      let n = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263);
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
    };
    const ix = Math.floor(x), iz = Math.floor(z), fx = x - ix, fz = z - iz, s = (t: number) => t * t * (3 - 2 * t);
    const a = h(ix, iz), b = h(ix + 1, iz), c = h(ix, iz + 1), d = h(ix + 1, iz + 1);
    return a + (b - a) * s(fx) + (c - a) * s(fz) + (a - b - c + d) * s(fx) * s(fz);
  }
  /** Sea at 62 with beaches, rolling grass, stone peaks, a few holes, dim cells and floating decks. */
  function grids(lod: number, span: number, kind: 'terrain' | 'ocean' | 'plateaus'): (LodGrid | null)[] {
    const w = 64 >> lod, step = 1 << lod, out: (LodGrid | null)[] = [];
    for (let lz = 0; lz < span; lz++) for (let lx = 0; lx < span; lx++) {
      if (kind === 'terrain' && span > 1 && lx === 5 && lz === 2) { out.push(null); continue; } // a missing superchunk
      const n = w * w;
      const g: LodGrid = { lod, width: w, heights: new Int32Array(n), states: new Uint32Array(n), biomes: new Uint32Array(n), lights: new Uint8Array(n).fill(0xf0) };
      const underlay: NonNullable<LodGrid['underlay']> = [];
      for (let z = 0; z < w; z++) for (let x = 0; x < w; x++) {
        const bx = lx * 64 + x * step, bz = lz * 64 + z * step, i = z * w + x;
        let h = 50;
        if (kind === 'terrain') h = Math.round(40 + (noise(bx / 420, bz / 420) * 0.6 + noise(bx / 140, bz / 140) * 0.3 + noise(bx / 40, bz / 40) * 0.1) * 70);
        if (kind === 'plateaus') h = 64 + 6 * Math.floor(noise(bx / 96, bz / 96) * 4);
        const sea = h < 62;
        g.heights[i] = sea ? 62 : h;
        g.states[i] = sea ? 4 : h < 65 ? 3 : h > 95 ? 1 : 2;
        if (kind === 'terrain') {
          if ((bx * 7 + bz * 3) % 197 === 0) g.lights[i] = 0xd4; // a torch-lit cell breaks its region
          if ((bx + 3 * bz) % 613 === 0) g.states[i] = 0; // a hole
          if (sea && (bx * 5 + bz) % 331 === 0) { // a floating deck over the sea
            g.heights[i] = 90; g.states[i] = 1;
            underlay.push({ cell: i, deckBottom: 86, groundY: 62, groundState: 4, groundBiome: 0, groundLight: 0xf0 });
          }
        }
      }
      if (underlay.length) g.underlay = underlay;
      out.push(g);
    }
    return out;
  }
  interface Quad { dir: number; x: number[]; y: number[]; z: number[]; key: string; ao: number[]; aoLo: number; aoHi: number; u: number[]; v: number[]; tiled: boolean }
  // Stream the footprint checks; only the two-pass seam test needs to retain all quads.
  function* quadsOf(m: MeshResult, scale: number): Generator<Quad> {
    const view = new DataView(m.solid.vertices);
    for (let q = 0; q < m.solid.quads; q++) {
      const vs = [0, 1, 2, 3].map(k => decodeVertex(view, (q * 4 + k) * VERTEX_BYTES, m.yBase));
      const v0 = vs[0]!, y = vs.map(v => v.y), lo = Math.min(...y), hi = Math.max(...y);
      // Plain checks (not one `expect` per vertex): these meshes have tens of thousands of quads.
      const fail = (why: string): never => { throw new Error(`quad ${q}: ${why}`); };
      for (const v of vs) {
        if (v.layer !== v0.layer || v.rgb !== v0.rgb || v.flags !== v0.flags || v.sky !== v0.sky || v.block !== v0.block ||
            v.emission !== v0.emission || v.affine !== v0.affine) fail('attributes differ between its vertices');
      }
      // Both triangles (0, 1, 2) (0, 2, 3) face outward (back faces are culled), or have no area (the closing
      // triangle of an odd fan); a quad always keeps some area.
      const dir = v0.flags & 7, outward = DIR_VEC[dir]!;
      let facing = 0;
      for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]] as const) {
        const e1 = [(vs[b]!.x - vs[a]!.x) * scale, vs[b]!.y - vs[a]!.y, (vs[b]!.z - vs[a]!.z) * scale];
        const e2 = [(vs[c]!.x - vs[a]!.x) * scale, vs[c]!.y - vs[a]!.y, (vs[c]!.z - vs[a]!.z) * scale];
        const n = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
        const d = n[0]! * outward[0] + n[1]! * outward[1] + n[2]! * outward[2];
        if (d < 0) fail('a triangle faces inward (it would be culled)');
        if (Math.abs(n[0]!) + Math.abs(n[1]!) + Math.abs(n[2]!) !== Math.abs(d)) fail('a triangle is not in the plane of its face');
        if (d > 0) facing++;
      }
      if (!facing) fail('no area');
      // Tiled tops carry world-block (s, t) rebased by whole blocks: the texture repeats once per block on any
      // quad shape (cell, merged region or fan).
      if (dir === 1 && (v0.flags & FLAG_TILE) !== 0) {
        const du = v0.u - v0.x * scale, dv = v0.v - v0.z * scale;
        if (!Number.isInteger(du) || !Number.isInteger(dv)) fail('tile coordinates are not rebased by whole blocks');
        for (const v of vs) if (v.u - v.x * scale !== du || v.v - v.z * scale !== dv) fail('tile coordinates do not follow the block grid');
      }
      yield {
        dir: v0.flags & 7, x: vs.map(v => v.x * scale), y, z: vs.map(v => v.z * scale),
        key: `${v0.layer}/${v0.rgb.toString(16)}/${v0.flags}/${v0.sky}/${v0.block}/${v0.emission}/${v0.affine}`,
        ao: vs.map(v => v.ao), aoLo: vs.find(v => v.y === lo)!.ao, aoHi: vs.find(v => v.y === hi)!.ao,
        u: vs.map(v => v.u), v: vs.map(v => v.v), tiled: (v0.flags & FLAG_TILE) !== 0,
      };
    }
  }
  /**
   * What a mesh shows, cell by cell: every horizontal face that covers a sample point inside each cell (through
   * its two triangles, so fans count) and every wall segment per cell width, with all their attributes.
   */
  function footprint(m: MeshResult, scale: number, step: number): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const add = (k: string, v: string) => { const list = out.get(k); if (list) list.push(v); else out.set(k, [v]); };
    for (const q of quadsOf(m, scale)) {
      const x0 = Math.min(...q.x), x1 = Math.max(...q.x), z0 = Math.min(...q.z), z1 = Math.max(...q.z), y0 = Math.min(...q.y), y1 = Math.max(...q.y);
      if (q.dir < 2) {
        const inside = (px: number, pz: number, a: number, b: number, c: number) => {
          const d = (i: number, j: number) => (q.x[j]! - q.x[i]!) * (pz - q.z[i]!) - (q.z[j]! - q.z[i]!) * (px - q.x[i]!);
          const d1 = d(a, b), d2 = d(b, c), d3 = d(c, a);
          return (d1 > 0 && d2 > 0 && d3 > 0) || (d1 < 0 && d2 < 0 && d3 < 0);
        };
        // Corner AO as a multiset: a one-cell quad keeps its four corners; a merged surface must be unshaded (4 × 255).
        const aos = [...q.ao].sort((a, b) => a - b).join();
        for (let x = x0; x < x1; x += step) for (let z = z0; z < z1; z += step) {
          const px = x + step * 0.3713, pz = z + step * 0.6127;
          const hits = (inside(px, pz, 0, 1, 2) ? 1 : 0) + (inside(px, pz, 0, 2, 3) ? 1 : 0);
          for (let h = 0; h < hits; h++) add(`${q.dir}:${y0}:${x}:${z}`, `${q.key}|${aos}`);
        }
      } else {
        const alongX = q.dir < 4;
        for (let s = alongX ? x0 : z0; s < (alongX ? x1 : z1); s += step) add(`${q.dir}:${alongX ? z0 : x0}:${s}`, `${y0}..${y1}|${q.key}|${q.aoLo}|${q.aoHi}`);
      }
    }
    for (const v of out.values()) v.sort();
    return out;
  }
  const opts = { skyDefault: 15 };

  it.each([
    ['terrain', 1, 8], ['terrain', 2, 8], ['terrain', 3, 8], ['terrain', 4, 16], ['plateaus', 1, 8], ['plateaus', 2, 8], ['plateaus', 4, 16], ['ocean', 1, 8],
  ] as const)('shows exactly what one quad per cell shows (%s, LOD%i, span %i)', (kind, lod, span) => {
    const { pal, res } = resources();
    const step = 1 << lod;
    const merged = meshMacroLodN(lod, span, 0, 0, grids(lod, span, kind), pal, res, opts);
    const reference = meshMacroLodN(lod, span, 0, 0, grids(lod, span, kind), pal, res, { ...opts, mergeFlat: false });
    expect(merged.solid.quads).toBeLessThanOrEqual(reference.solid.quads); // a region never costs more than its cells
    expect(merged).toMatchObject({ minY: reference.minY, maxY: reference.maxY, yBase: reference.yBase, unitScale: reference.unitScale });
    expect(merged.scMaxY).toEqual(reference.scMaxY);
    const a = footprint(reference, span, step), b = footprint(merged, span, step);
    expect(b.size).toBe(a.size);
    let different = 0;
    for (const [k, v] of a) if (b.get(k)?.join(';') !== v.join(';')) different++;
    expect(different).toBe(0); // same faces, same attributes, each sample covered exactly as often (no gap, no overlap)
  });

  it('shows exactly what one quad per cell shows for single superchunks too', () => {
    const { pal, res } = resources();
    for (const lod of [1, 2, 3, 4]) {
      for (const kind of ['terrain', 'plateaus', 'ocean'] as const) {
        const g = grids(lod, 1, kind)[0]!;
        const merged = meshLodGrid(3, -2, g, pal, res, opts), reference = meshLodGrid(3, -2, g, pal, res, { ...opts, mergeFlat: false });
        expect(merged.solid.quads).toBeLessThanOrEqual(reference.solid.quads);
        const a = footprint(reference, 1, 1 << lod), b = footprint(merged, 1, 1 << lod);
        expect([...b].map(([k, v]) => `${k}=${v}`).sort()).toEqual([...a].map(([k, v]) => `${k}=${v}`).sort());
      }
    }
  });

  it('never runs an edge past a vertex of its neighbours: no T-junctions, so no see-through pixels', () => {
    const { pal, res } = resources();
    for (const [kind, lod, span] of [['terrain', 1, 8], ['plateaus', 2, 8], ['plateaus', 4, 16], ['terrain', 3, 8]] as const) {
      const m = meshMacroLodN(lod, span, 0, 0, grids(lod, span, kind), pal, res, opts);
      const quads = [...quadsOf(m, span)];
      // Every vertex, bucketed by height and by the axis-aligned grid line it lies on.
      const onX = new Map<string, number[]>(), onZ = new Map<string, number[]>();
      const push = (map: Map<string, number[]>, k: string, v: number) => { const l = map.get(k); if (l) l.push(v); else map.set(k, [v]); };
      for (const q of quads) for (let k = 0; k < 4; k++) {
        push(onX, `${q.y[k]}:${q.z[k]}`, q.x[k]!); // lines of constant z: positions along x
        push(onZ, `${q.y[k]}:${q.x[k]}`, q.z[k]!);
      }
      for (const lines of [onX, onZ]) for (const line of lines.values()) line.sort((a, b) => a - b);
      let long = 0;
      for (const q of quads) {
        for (const [i, j] of [[0, 1], [1, 2], [0, 2], [2, 3], [0, 3]] as const) {
          if (q.y[i] !== q.y[j]) continue; // horizontal edges: where tops, wall tops and wall feet meet
          const alongX = q.z[i] === q.z[j], alongZ = q.x[i] === q.x[j];
          if (alongX === alongZ) continue; // a zero-length edge, or a fan diagonal inside its own region
          const [lo, hi] = alongX ? [Math.min(q.x[i]!, q.x[j]!), Math.max(q.x[i]!, q.x[j]!)] : [Math.min(q.z[i]!, q.z[j]!), Math.max(q.z[i]!, q.z[j]!)];
          if (hi - lo > 1 << lod) long++;
          const others = (alongX ? onX.get(`${q.y[i]}:${q.z[i]}`) : onZ.get(`${q.y[i]}:${q.x[i]}`))!;
          // The first point strictly past lo suffices, even when many edges share this grid line.
          let left = 0, right = others.length;
          while (left < right) {
            const mid = (left + right) >>> 1;
            if (others[mid]! <= lo) left = mid + 1;
            else right = mid;
          }
          const p = others[left];
          if (p !== undefined && p < hi) throw new Error(`T-junction at ${p} inside [${lo}, ${hi}] (${kind} LOD${lod})`);
        }
      }
      expect(long).toBeGreaterThan(0); // regions really merged: the check above saw long edges
    }
  });

  it('collapses flat water and plateaus while tiling textures per block, within one superchunk footprint', () => {
    const { pal, res } = resources();
    expect(MERGE_BLOCKS).toBe(64);
    // An all-ocean LOD1 macro tile: 65 536 cells + 1 024 border skirts were 66 560 quads (5.1 MiB of vertices).
    const ocean = meshMacroLodN(1, 8, 0, 0, grids(1, 8, 'ocean'), pal, res, opts);
    expect(meshMacroLodN(1, 8, 0, 0, grids(1, 8, 'ocean'), pal, res, { ...opts, mergeFlat: false }).solid.quads).toBe(65536 + 1024);
    expect(ocean.solid.quads).toBe(64 + 32); // one top per superchunk footprint + one skirt per border side
    expect(ocean.solid.vertices.byteLength).toBe(96 * 80);
    const tops = [...quadsOf(ocean, 8)].filter(q => q.dir === 1);
    for (const q of tops) {
      expect(Math.max(...q.x) - Math.min(...q.x)).toBe(64);
      expect(Math.max(...q.z) - Math.min(...q.z)).toBe(64);
      // Tile coordinates are world blocks (rebased per quad): the water texture still repeats once per block.
      expect(q.tiled).toBe(true);
      expect([Math.min(...q.u), Math.max(...q.u), Math.min(...q.v), Math.max(...q.v)]).toEqual([0, 64, 0, 64]);
    }
    // Terraced land merges too, and a rough tile is never worse than one quad per cell.
    for (const [kind, lod, span] of [['plateaus', 1, 8], ['plateaus', 2, 8], ['terrain', 1, 8]] as const) {
      const merged = meshMacroLodN(lod, span, 0, 0, grids(lod, span, kind), pal, res, opts);
      const reference = meshMacroLodN(lod, span, 0, 0, grids(lod, span, kind), pal, res, { ...opts, mergeFlat: false }).solid.quads;
      expect(merged.solid.quads).toBeLessThan(reference * (kind === 'plateaus' ? 0.5 : 0.95));
      // As in quadsOf, avoid constructing hundreds of thousands of success matchers.
      for (const q of quadsOf(merged, span)) {
        for (const axis of [q.x, q.z]) {
          const lo = Math.min(...axis), hi = Math.max(...axis);
          if (!(hi - lo <= 64)) throw new Error(`oversized quad [${lo}, ${hi}] (${kind} LOD${lod})`);
          if (hi > lo && Math.floor(lo / 64) !== Math.floor((hi - 1e-6) / 64)) {
            throw new Error(`quad straddles a superchunk border [${lo}, ${hi}] (${kind} LOD${lod})`);
          }
        }
      }
    }
  });
});

// ------------------------------------------------------------------ worker tables
describe('shared block tables for mesh workers', () => {
  /** 3 000 states over 300 models, like the waterlogged / powered / facing duplicates of vanilla. */
  function pack(): BakedJson {
    const json: BakedJson = { format: 'yuiatlas-baked-v1', pngs: [], textures: { 'fixture:t': { png: 0, w: 16, h: 16, present: true } }, quads: [], blocks: {} };
    const models = Array.from({ length: 300 }, (_, i) => Array.from({ length: 6 }, (_, dir) => {
      const { pos, uv } = unitFace(dir);
      return json.quads.push([...pos.map(p => p * (0.5 + (i % 7) / 14)), ...uv, 'fixture:t', dir, dir, 0, TintKind.NONE, 0, Layer.SOLID, dir, 0, 1]) - 1;
    }));
    for (let s = 0; s < 3000; s++) {
      const model = models[Math.floor(s / 10)]!;
      const name = `minecraft:block_${Math.floor(s / 10)}[facing=${['north', 'south', 'east', 'west'][s % 4]},n=${s % 10},waterlogged=${s % 2 === 0}]`;
      json.blocks[name] = s % 10 === 9
        ? { state: name, t: 'custom', m: [[[1, model.slice(0, 3)], [3, model.slice(3)]], [[1, model.slice(2, 4)]]] }
        : { state: name, t: 'custom', a: [[1, model], [2, model.slice(0, 2)]] };
    }
    return json;
  }

  it('compiles identical variant lists once and keeps them shared through a structured clone', () => {
    const json = pack();
    const compiled = compileResources(json);
    expect(compiled.blocks).toHaveLength(3000);
    const lists = new Set(compiled.blocks.map(b => b.alts).filter(Boolean));
    const tables = new Set(compiled.blocks.map(b => b.parts).filter(Boolean));
    expect(lists.size).toBe(300); // was one list per state (2 700)
    expect(tables.size).toBe(300);
    expect(new Set(compiled.blocks.map(b => b.blockId)).size).toBe(300);
    // The same blocks compiled one by one (no interner) hold the same data: sharing changes no value.
    const table = new QuadTable(compiled.quadF, compiled.quadI, compiled.quadT, compiled.quadTileable, compiled.quadCount, compiled.quadAffine);
    const plain = Object.entries(json.blocks).map(([n, b]) => compileBlock(n, b, table));
    expect(compiled.blocks).toEqual(plain);
    // Workers receive a structured clone: shared references survive it, so the message and each worker's heap shrink.
    const message = serialize(compiled).byteLength, unshared = serialize({ ...compiled, blocks: plain }).byteLength;
    expect(message).toBeLessThan(unshared * 0.9);
    const cloned = structuredClone(compiled);
    expect(new Set(cloned.blocks.map(b => b.alts).filter(Boolean)).size).toBe(300);
    expect(cloned.blocks[0]!.alts).toBe(cloned.blocks[1]!.alts);
    expect(cloned.blocks[0]!.alts).not.toBe(compiled.blocks[0]!.alts);
  });

  it('round-trips worker columns including aliases, fluid levels, multipart sharing and ordering', () => {
    const json = pack();
    json.blocks.alias = { state: 'minecraft:water[level=5]', t: 'fluid', fl: 'water' };
    json.blocks.glass = { state: 'minecraft:glass', t: 'cube', o: 1 };
    const res = compileResources(json);
    const packed = packResources(res);
    expect(serialize(packed).byteLength).toBeLessThan(serialize(res).byteLength * 0.75);
    const copy = unpackResources(structuredClone(packed));
    expect(copy.blocks).toEqual(res.blocks);
    expect(copy.blocks[0]!.alts).toBe(copy.blocks[1]!.alts);
    expect(copy.blocks[0]!.alts).not.toBe(res.blocks[0]!.alts);
    const pal = mapPalette(meshResources(copy), ['alias', 'glass'], []);
    expect(pal.blocks[0]).toMatchObject({ state: 'minecraft:water[level=5]', level: 5 });
    expect(pal.blocks[1]).toMatchObject({ opaque: true, selfCull: true });
  });

  it('picks the same quads for every state after sharing, in a worker copy and in-thread', () => {
    const json = pack();
    const compiled = compileResources(json);
    const table = new QuadTable(compiled.quadF, compiled.quadI, compiled.quadT, compiled.quadTileable, compiled.quadCount, compiled.quadAffine);
    const plain = Object.entries(json.blocks).map(([n, b]) => compileBlock(n, b, table));
    const names = Object.keys(json.blocks);
    for (const source of [compiled, structuredClone(compiled), unpackResources(structuredClone(packResources(compiled)))]) {
      const res = meshResources(source);
      const pal = mapPalette(res, names, ['minecraft:plains']);
      const random = new LegacyRandom(), a: number[] = [], b: number[] = [];
      names.forEach((name, i) => {
        const block = pal.blocks[i]!;
        expect(block.state).toBe(name);
        expect(block.blockId).toBe(name.slice(0, name.indexOf('[')));
        for (const [x, y, z] of [[0, 64, 0], [17, -3, 911], [-40, 200, 5]] as const) {
          chooseQuads(block.alts, block.parts, x, y, z, random, a);
          chooseQuads(plain[i]!.alts, plain[i]!.parts, x, y, z, random, b);
          expect(a).toEqual(b);
        }
      });
    }
  });
});
