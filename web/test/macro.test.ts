import { describe, expect, it } from 'vitest';
import { meshLodGrid, meshMacroLodN } from '../src/mesh/lodn';
import { mapPalette, meshResources } from '../src/mesh/palette';
import { decodeVertex, emptyMesh, VERTEX_BYTES, VertexWriter, type MeshResult } from '../src/mesh/vertex';
import { Camera } from '../src/render/camera';
import { initRenderer, MACRO_POLYGON_OFFSET, type RenderSettings } from '../src/render/renderer';
import { Geometry } from '../src/render/webgl2/geometry';
import { allocateMaterials } from '../src/render/webgl2/materials';
import { compileResources, Dir, Layer, TintKind, unitFace, type BakedJson } from '../src/resources/baked';
import { statsText } from '../src/ui/hud';
import { crc32 } from '../src/vmap/codec';
import type { LodGrid } from '../src/vmap/format';
import { decodeMacro, MACRO_HEADER_SIZE, macroSpanFor } from '../src/vmap/macro';
import { MeshHandler } from '../src/worker/handler';
import { fakeGl } from './fakeGl';
import { join } from './vmapFixture';

const STONE = 1;
const names = ['minecraft:air', 'minecraft:stone'];

function baked(): BakedJson {
  const json: BakedJson = { format: 'yuiatlas-baked-v1', pngs: [], textures: {}, quads: [], blocks: {} };
  json.textures['fixture:stone'] = { png: 0, w: 16, h: 16, present: true };
  const cube = Array.from({ length: 6 }, (_, dir) => {
    const { pos, uv } = unitFace(dir);
    return json.quads.push([...pos, ...uv, 'fixture:stone', dir, dir, 0, TintKind.NONE, 0, Layer.SOLID, dir, 0, 1]) - 1;
  });
  json.blocks['minecraft:air'] = { state: 'minecraft:air', t: 'air' };
  json.blocks['minecraft:stone'] = { state: 'minecraft:stone', t: 'cube', o: 1, a: [[1, cube]] };
  return json;
}

function resources() {
  const compiled = compileResources(baked());
  const res = meshResources(compiled);
  return { compiled, res, pal: mapPalette(res, names, ['minecraft:plains']) };
}

/** A `lod` grid of one superchunk; `height(gx, gz)` in blocks, all stone. */
function grid(lod: number, height: (gx: number, gz: number) => number): LodGrid {
  const width = 64 >> lod, n = width * width;
  const g: LodGrid = { lod, width, heights: new Int32Array(n), states: new Uint32Array(n).fill(STONE), biomes: new Uint32Array(n), lights: new Uint8Array(n).fill(0xf0) };
  for (let z = 0; z < width; z++) for (let x = 0; x < width; x++) g.heights[z * width + x] = height(x, z);
  return g;
}

/** VMAP LOD grid payload: zigzag height deltas, state ids, biome ids, lights. */
function gridPayload(g: LodGrid): Uint8Array {
  const out: number[] = [];
  const varint = (v: number) => { while (v > 127) { out.push((v & 127) | 128); v >>>= 7; } out.push(v); };
  let prev = 0;
  for (const h of g.heights) { const d = h - prev; prev = h; varint(d >= 0 ? d * 2 : -d * 2 - 1); }
  for (const s of g.states) varint(s);
  for (const b of g.biomes) varint(b);
  for (const l of g.lights) out.push(l);
  return Uint8Array.from(out);
}

/** Single-segment Zstd frame holding one raw block (content size 256..65791 bytes). */
function zstdRaw(raw: Uint8Array): Uint8Array {
  if (raw.length < 256 || raw.length > 65791) throw new RangeError('fixture frame size');
  const size = raw.length - 256, block = (raw.length << 3) | 1;
  return join(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x60, size & 255, size >> 8, block & 255, (block >> 8) & 255, block >> 16), raw);
}

interface Rec { x: number; z: number; frame: Uint8Array; raw?: number; crc?: number }
function packet(lod: number, span: number, mx: number, mz: number, records: readonly Rec[], header: Partial<{ magic: number; version: number; reserved: number; count: number }> = {}): Uint8Array {
  const head = new Uint8Array(MACRO_HEADER_SIZE);
  const v = new DataView(head.buffer);
  v.setUint32(0, header.magic ?? 0x52434d59, true);
  v.setUint8(4, header.version ?? 1);
  v.setUint8(5, lod);
  v.setUint8(6, span);
  v.setUint8(7, header.reserved ?? 0);
  v.setInt32(8, mx, true);
  v.setInt32(12, mz, true);
  v.setUint16(16, header.count ?? records.length, true);
  return join(head, ...records.map(r => {
    const rh = new Uint8Array(14);
    const rv = new DataView(rh.buffer);
    rv.setUint8(0, r.x); rv.setUint8(1, r.z);
    rv.setUint32(2, r.frame.length, true);
    rv.setUint32(6, r.raw ?? 1, true);
    rv.setUint32(10, r.crc ?? crc32(r.frame), true);
    return join(rh, r.frame);
  }));
}

describe('YMCR v1 decoder', () => {
  const frame = Uint8Array.of(1, 2, 3);
  it('decodes a valid packet and checks it against the request', () => {
    const bytes = packet(3, 8, -2, 7, [{ x: 0, z: 0, frame }, { x: 7, z: 5, frame: Uint8Array.of(9) }]);
    const p = decodeMacro(bytes, { lod: 3, span: 8, mx: -2, mz: 7 });
    expect(p).toMatchObject({ lod: 3, span: 8, mx: -2, mz: 7 });
    expect(p.records.map(r => [r.localX, r.localZ, r.compressedSize, [...r.bytes]])).toEqual([[0, 0, 3, [1, 2, 3]], [7, 5, 1, [9]]]);
    expect(p.records[0]!.crc32).toBe(crc32(frame));
    expect(() => decodeMacro(bytes, { lod: 3, span: 8, mx: -2, mz: 6 })).toThrow(/request/);
    expect(() => decodeMacro(bytes, { lod: 2, span: 8, mx: -2, mz: 7 })).toThrow(/request/);
  });

  it('accepts the 18-byte empty packet', () => {
    const p = decodeMacro(packet(4, 16, 2147483647, -2147483648, []));
    expect(p).toEqual({ lod: 4, span: 16, mx: 2147483647, mz: -2147483648, records: [] });
    expect(packet(4, 16, 0, 0, [])).toHaveLength(18);
  });

  it.each([
    ['bad magic', packet(2, 8, 0, 0, [], { magic: 0x50414d56 }), /magic/],
    ['bad version', packet(2, 8, 0, 0, [], { version: 2 }), /version/],
    ['bad lod', packet(0, 8, 0, 0, []), /lod/],
    ['bad lod high', packet(5, 8, 0, 0, []), /lod/],
    ['bad span', packet(2, 4, 0, 0, []), /span/],
    ['reserved byte', packet(2, 8, 0, 0, [], { reserved: 1 }), /reserved/],
    ['count over span²', packet(2, 8, 0, 0, [], { count: 65 }), /count/],
    ['localScX out of range', packet(2, 8, 0, 0, [{ x: 8, z: 0, frame }]), /range/],
    ['localScZ out of range', packet(4, 16, 0, 0, [{ x: 0, z: 16, frame }]), /range/],
    ['duplicate record', packet(2, 8, 0, 0, [{ x: 1, z: 1, frame }, { x: 1, z: 1, frame }]), /duplicate/],
    ['zero-size frame', packet(2, 8, 0, 0, [{ x: 0, z: 0, frame: new Uint8Array(0) }]), /size/],
    ['trailing bytes', join(packet(2, 8, 0, 0, [{ x: 0, z: 0, frame }]), Uint8Array.of(0)), /trailing|end/i],
    ['truncated record', packet(2, 8, 0, 0, [{ x: 0, z: 0, frame }]).slice(0, -1), /truncated/],
    ['truncated header', packet(2, 8, 0, 0, []).slice(0, 17), /truncated/],
  ])('rejects %s', (_name, bytes, message) => {
    expect(() => decodeMacro(bytes)).toThrow(message);
  });

  it('uses 512-block tiles for LOD2/3 and 1024-block tiles for LOD4', () => {
    expect([2, 3, 4].map(macroSpanFor)).toEqual([8, 8, 16]);
  });
});

describe('meshMacroLodN', () => {
  const sides = (m: MeshResult) => {
    const view = new DataView(m.solid.vertices);
    const quads: { dir: number; xs: number[]; zs: number[]; ys: number[]; area: number }[] = [];
    for (let q = 0; q < m.solid.quads; q++) {
      const vs = [0, 1, 2, 3].map(k => decodeVertex(view, (q * 4 + k) * VERTEX_BYTES, m.yBase));
      // Horizontal area of the two triangles (0, 1, 2) (0, 2, 3), in packed units²: a merged flat region may be a
      // single big quad or a fan of quads, so tops are compared by the ground they cover, not by their count.
      const tri = (a: number, b: number, c: number) =>
        Math.abs((vs[b]!.x - vs[a]!.x) * (vs[c]!.z - vs[a]!.z) - (vs[b]!.z - vs[a]!.z) * (vs[c]!.x - vs[a]!.x)) / 2;
      quads.push({ dir: vs[0]!.flags & 7, xs: vs.map(v => v.x), zs: vs.map(v => v.z), ys: vs.map(v => v.y), area: tri(0, 1, 2) + tri(0, 2, 3) });
    }
    return quads;
  };

  it('merges 64 LOD2 superchunks into ONE mesh with unitScale 8 and no seam walls', () => {
    const { pal, res } = resources();
    const grids = Array.from({ length: 64 }, () => grid(2, () => 70));
    const m = meshMacroLodN(2, 8, -1, 2, grids, pal, res, { skyDefault: 15 });
    expect(m).toMatchObject({ scX: -8, scZ: 16, lod: 2, unitScale: 8, minY: 71 - 14, maxY: 71 });
    const quads = sides(m);
    const tops = quads.filter(q => q.dir === Dir.UP);
    const walls = quads.filter(q => q.dir !== Dir.UP);
    // Flat terrain: every superchunk footprint is one flat region, so the 128 × 128 cells draw as 8 × 8 tops of
    // 64 blocks (one quad per cell before), still covering the whole 64 × 64-unit tile...
    expect(tops).toHaveLength(8 * 8);
    expect(tops.reduce((n, q) => n + q.area, 0)).toBe(64 * 64);
    // ...and only the outer border skirts remain (one per region side: 4 × 8), nothing between superchunks.
    expect(walls).toHaveLength(4 * 8);
    for (const w of walls) {
      const onBorder = w.xs.every(x => x === 0) || w.xs.every(x => x === 64) || w.zs.every(z => z === 0) || w.zs.every(z => z === 64);
      expect(onBorder).toBe(true);
    }
    // 64 separate meshes would also wall every superchunk border.
    const separate = grids.reduce((n, g) => n + meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 }).solid.quads, 0);
    expect(separate).toBe(64 * (1 + 4)); // one top and four border skirts each
    expect(m.solid.quads).toBeLessThan(separate);
    // Packed units span the whole 512-block tile: a region top is 64 blocks = 8 units, heights stay in blocks.
    const t = tops[0]!;
    expect(Math.max(...t.xs) - Math.min(...t.xs)).toBe(8);
    expect(new Set(t.ys)).toEqual(new Set([71]));
    expect(m.cutout.quads + m.translucent.quads).toBe(0);
  });

  it('walls only real height steps across superchunk borders and seals holes', () => {
    const { pal, res } = resources();
    // Superchunk (0, 0) at 70, its east neighbour (1, 0) at 60, (2, 0) missing.
    const grids: (LodGrid | null)[] = new Array(64).fill(null);
    grids[0] = grid(4, () => 70);
    grids[1] = grid(4, () => 60);
    const m = meshMacroLodN(4, 8, 0, 0, grids, pal, res, { skyDefault: 15 });
    const east = sides(m).filter(q => q.dir === Dir.EAST);
    // At x = 64 blocks (8 units): a 10-block step down, not a 38-block border skirt.
    const step = east.filter(q => q.xs.every(x => x === 8));
    // Both superchunks are flat regions: the step between them is one wall along the whole shared side.
    expect(step).toHaveLength(1);
    expect([Math.min(...step[0]!.zs), Math.max(...step[0]!.zs)]).toEqual([0, 8]);
    for (const q of step) expect([Math.min(...q.ys), Math.max(...q.ys)]).toEqual([61, 71]);
    // Beside the missing (2, 0): the fixed-depth skirt seals the hole (per cell: nothing shares that side).
    const hole = east.filter(q => q.xs.every(x => x === 16));
    expect(hole).toHaveLength(4);
    for (const q of hole) expect(Math.min(...q.ys)).toBe(61 - 38);
  });

  it('returns an empty but scaled mesh when every cell is air', () => {
    const { pal, res } = resources();
    const air = grid(3, () => 0);
    air.states.fill(0);
    const m = meshMacroLodN(3, 8, 1, 1, [air, ...new Array(63).fill(null)], pal, res, { skyDefault: 15 });
    expect(m).toMatchObject({ scX: 8, scZ: 8, lod: 3, unitScale: 8 });
    expect(m.solid.quads).toBe(0);
  });

  it('uploads as one chunk with at most 2 draw runs', () => {
    const { pal, res } = resources();
    const { gl } = fakeGl();
    const materials = allocateMaterials(gl, baked());
    const m = meshMacroLodN(2, 8, 0, 0, Array.from({ length: 64 }, (_, i) => grid(2, x => 64 + (x + i) % 5)), pal, res, { skyDefault: 15 });
    const chunk = new Geometry(gl).upload(m, materials);
    expect(chunk).toMatchObject({ unitScale: 8, extent: 512, x: 0, z: 0 });
    expect(chunk.layers[0]!.runs.length).toBeGreaterThanOrEqual(1);
    expect(chunk.layers[0]!.runs.length).toBeLessThanOrEqual(2);
    expect(chunk.layers[1]).toBeNull();
    expect(chunk.layers[2]).toBeNull();
  });

  it('the worker verifies, decompresses and merges a whole YMCR tile into one result', () => {
    const { compiled } = resources();
    const h = new MeshHandler();
    h.handle({ type: 'init', resources: compiled });
    h.handle({ type: 'palette', key: 'p', blockStates: names, biomes: ['minecraft:plains'] });
    const records: Rec[] = [];
    for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) {
      const raw = gridPayload(grid(2, (gx, gz) => 60 + ((gx + gz + x) & 3)));
      const frame = zstdRaw(raw);
      records.push({ x, z, frame, raw: raw.length });
    }
    const bytes = packet(2, 8, 3, -4, records);
    const out = h.handle({ type: 'macro', job: 7, paletteKey: 'p', lod: 2, span: 8, mx: 3, mz: -4, payload: bytes.slice().buffer, skyDefault: 15 })!;
    expect(out.response.type).toBe('mesh');
    if (out.response.type !== 'mesh') return;
    const m = out.response.result;
    expect(m).toMatchObject({ scX: 24, scZ: -32, lod: 2, unitScale: 8 });
    expect(m.stats.voxels).toBe(64 * 256);
    expect(m.solid.quads).toBeGreaterThan(128 * 128);
    expect(out.transfer).toEqual([m.solid.vertices]);
    // a corrupted sub-frame fails the whole tile (CRC32 is checked per record)
    records[5] = { ...records[5]!, crc: 1 };
    const bad = h.handle({ type: 'macro', job: 8, paletteKey: 'p', lod: 2, span: 8, mx: 3, mz: -4, payload: packet(2, 8, 3, -4, records).slice().buffer, skyDefault: 15 })!;
    expect(bad.response).toMatchObject({ type: 'error', job: 8, message: expect.stringMatching(/CRC32/) });
    // a packet answering another tile is rejected
    const other = h.handle({ type: 'macro', job: 9, paletteKey: 'p', lod: 2, span: 8, mx: 3, mz: -3, payload: bytes.slice().buffer, skyDefault: 15 })!;
    expect(other.response).toMatchObject({ type: 'error', message: expect.stringMatching(/request/) });
  });
  it('merges floating underlay across superchunk borders: one continuous deck, real ground beneath', () => {
    const { pal, res } = resources();
    // LOD4 (4×4 cells of 16 blocks). Ground stone at 60 everywhere; a deck (top 99, bottom 90) spans the
    // east column of superchunk (0, 0) and the west column of (1, 0).
    const grids: (LodGrid | null)[] = new Array(64).fill(null);
    const a = grid(4, (x) => (x === 3 ? 99 : 60));
    const b = grid(4, (x) => (x === 0 ? 99 : 60));
    a.underlay = [0, 1, 2, 3].map(z => ({ cell: z * 4 + 3, deckBottom: 90, groundY: 60, groundState: STONE, groundBiome: 0, groundLight: 0xf0 }));
    b.underlay = [0, 1, 2, 3].map(z => ({ cell: z * 4, deckBottom: 90, groundY: 60, groundState: STONE, groundBiome: 0, groundLight: 0xf0 }));
    grids[0] = a;
    grids[1] = b;
    const m = meshMacroLodN(4, 8, 0, 0, grids, pal, res, { skyDefault: 15 });
    const quads = sides(m);
    // No wall at the superchunk seam (x = 64 blocks = 8 units) between the two deck halves.
    expect(quads.some(q => (q.dir === Dir.EAST || q.dir === Dir.WEST) && q.xs.every(x => x === 8))).toBe(false);
    // The deck's outer walls stop at its underside instead of dropping to the ground at 61.
    const deckWalls = quads.filter(q => (q.dir === Dir.WEST && q.xs.every(x => x === 6)) || (q.dir === Dir.EAST && q.xs.every(x => x === 10)));
    expect(deckWalls).toHaveLength(8);
    for (const q of deckWalls) expect([Math.min(...q.ys), Math.max(...q.ys)]).toEqual([90, 100]);
    expect(quads.filter(q => q.dir === Dir.DOWN)).toHaveLength(8);
    // Ground continues under the deck at 61 with no step against the surrounding terrain.
    const groundTops = quads.filter(q => q.dir === Dir.UP && q.ys.every(y => y === 61));
    // Both superchunks stay fully covered at 61: 2 × (8 × 8) units, whatever mix of cells and merged regions.
    expect(groundTops.reduce((n, q) => n + q.area, 0)).toBe(2 * 8 * 8);
    expect(quads.some(q => q.dir >= 2 && Math.max(...q.ys) === 61 && !q.zs.every(z => z === 0 || z === 8) && !q.xs.every(x => x === 0 || x === 16))).toBe(false);
  });
});

describe('dual-layer rendering', () => {
  const noon: RenderSettings = { time: 6000, dimension: 'overworld', shadows: true, raining: false, quality: 'fancy' };

  function quadMesh(scX: number, scZ: number, lod: number, unitScale: number, y = 64): MeshResult {
    const w = new VertexWriter(4);
    const v = w.beginQuad();
    [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], k) => w.vertex(v + k, a!, y, b!, 0, 0, -1, 0, 0xffffff, 255, 255, 0, 1, 0));
    const m = emptyMesh(scX, scZ, lod);
    m.solid = { vertices: w.take(), quads: 1 };
    m.minY = y; m.maxY = y;
    if (unitScale !== 1) m.unitScale = unitScale;
    return m;
  }

  function scene() {
    const fake = fakeGl();
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    return { fake, r: initRenderer(canvas, fake.gl), visible: new Set<string>() };
  }

  it('draws the detail layer first, then the macro layer with a polygon offset, unit scale and detail mask', () => {
    const { fake, r, visible } = scene();
    r.put('d', quadMesh(0, 0, 0, 1));
    r.put('m', quadMesh(0, 0, 2, 8));
    visible.add('d'); visible.add('m');
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 120);
    fake.reset();
    r.draw(camera, noon, visible);
    const K = fake.gl as unknown as Record<string, number>;
    const names = fake.calls.map(c => c.name);
    const enable = fake.calls.findIndex(c => c.name === 'enable' && c.args[0] === K.POLYGON_OFFSET_FILL);
    const disable = fake.calls.findIndex(c => c.name === 'disable' && c.args[0] === K.POLYGON_OFFSET_FILL);
    expect(enable).toBeGreaterThan(0);
    expect(disable).toBeGreaterThan(enable);
    const draws = names.map((n, i) => n === 'drawElements' ? i : -1).filter(i => i >= 0);
    const mainDraws = draws.filter(i => i > fake.calls.findIndex(c => c.name === 'drawArrays')); // after the sky
    expect(mainDraws).toHaveLength(2);
    expect(mainDraws[0]!).toBeLessThan(enable);
    expect(mainDraws[1]!).toBeGreaterThan(enable);
    expect(mainDraws[1]!).toBeLessThan(disable);
    expect(fake.calls.find(c => c.name === 'polygonOffset')!.args).toEqual([...MACRO_POLYGON_OFFSET]);
    const scales = fake.calls.filter(c => c.name === 'uniform1f' && (c.args[0] as { name: string }).name === 'uUnitScale').map(c => c.args[1]);
    expect(scales).toContain(1);
    expect(scales).toContain(8);
    const mask = fake.calls.find(c => c.name === 'uniform1uiv')!.args[1] as Uint32Array;
    expect(mask.reduce((n, row) => n + row.toString(2).replace(/0/g, '').length, 0)).toBe(1); // exactly the detail superchunk
    expect(r.stats.macroChunks).toBe(1);
    // macro tiles never cast shadows
    expect(r.stats.shadowDrawCalls).toBe(1);
  });

  it('draws a 4096×4096 overview of 16 LOD4 tiles in at most 30 draw calls', () => {
    const { r, visible } = scene();
    for (let a = -2; a < 2; a++) for (let b = -2; b < 2; b++) {
      r.put(`m${a}:${b}`, quadMesh(a * 16, b * 16, 4, 16));
      visible.add(`m${a}:${b}`);
    }
    const camera = new Camera();
    camera.jumpTo([0, 64, 0], 3000);
    r.draw(camera, noon, visible);
    expect(r.stats.macroChunks).toBeGreaterThan(8);
    expect(r.stats.drawCalls).toBeLessThanOrEqual(30);
    expect(r.stats.shadowDrawCalls).toBe(0);
  });
});

describe('status line', () => {
  it('shows render mode (大块 vs 精细 + LOD), counts, and view distance without punctuation clutter', () => {
    expect(statsText(59.6, 12, 0, { macroLod: 2, distance: 860 })).toBe('60 FPS · 大块 LOD2 · 12 大块 · 视距 860');
    expect(statsText(120, 9, 25, { detailLod: 0, macroLod: 2, distance: 180.4 })).toBe('120 FPS · 精细 LOD0 · 25 精细 / 9 大块 · 视距 180');
    expect(statsText(90, 12, 0, { detailWanted: 4, macroLod: 2, distance: 340 })).toBe('90 FPS · 大块 LOD2 加载精细中 · 12 大块 · 视距 340');
    expect(statsText(60, 12, 0)).toBe('60 FPS · 大块 · 12 大块');
    for (const s of [
      statsText(60, 1, 0, { macroLod: 4, distance: 2600 }),
      statsText(60, 1, 2, { detailLod: 1, distance: 280 }),
    ]) expect(s).not.toMatch(/[。()]/);
  });
});
