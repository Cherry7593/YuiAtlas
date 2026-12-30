import { describe, expect, it } from 'vitest';
import { cornerSampler } from '../src/mesh/lod0Lighting';
import { meshLod0 } from '../src/mesh/lod0';
import { meshLodGrid, meshMacroLodN } from '../src/mesh/lodn';
import { mapPalette, meshResources } from '../src/mesh/palette';
import { decodeVertex, FLAG_EMISSIVE, FLAG_OPAQUE, FLAG_TILE, FLAG_WATER, QUAD_BYTES, VERTEX_BYTES, type LayerMesh } from '../src/mesh/vertex';
import { compileResources, Dir, Layer, TintKind, unitFace, type BakedJson } from '../src/resources/baked';
import type { Lod0Section, LodGrid } from '../src/vmap/format';

const AIR = 0;
const STONE = 1;
const PLANT = 2;
const WATER = 3;
const LAVA = 4;
const ICE = 5;
const air = 'minecraft:air';
const stone = 'minecraft:stone';
const plant = 'fixture:plant';
const ice = 'minecraft:ice';
const names = [air, stone, plant, 'minecraft:water[level=0]', 'minecraft:lava[level=4]', ice];
const stoneTexture = 'fixture:stone';
const plantTexture = 'fixture:plant';
const iceTexture = 'minecraft:block/ice';
const waterTint = 0x123456;
const grassTint = 0x4080ff;
const partPos = [0.125, 0.25, 0.5, 0.125, 0.75, 0.5, 0.875, 0.75, 0.5, 0.875, 0.25, 0.5];
const partUv = [0, 1, 0, 0, 1, 0, 1, 1];

function resources() {
  const json: BakedJson = {
    format: 'yuiatlas-baked-v1', pngs: [], textures: {}, quads: [], blocks: {},
  };
  for (const id of [stoneTexture, plantTexture, iceTexture, 'minecraft:block/water_still', 'minecraft:block/water_flow',
    'minecraft:block/lava_still', 'minecraft:block/lava_flow']) {
    json.textures[id] = { png: 0, w: 16, h: 16, present: true };
  }
  const cube = Array.from({ length: 6 }, (_, dir) => {
    const { pos, uv } = unitFace(dir);
    return json.quads.push([...pos, ...uv, stoneTexture, dir, dir, 0, TintKind.GRASS, 0, Layer.SOLID, dir, 0, 1]) - 1;
  });
  const iceCube = Array.from({ length: 6 }, (_, dir) => {
    const { pos, uv } = unitFace(dir);
    return json.quads.push([...pos, ...uv, iceTexture, dir, dir, -1, TintKind.NONE, 0, Layer.TRANSLUCENT, dir, 0, 1]) - 1;
  });
  const north = unitFace(Dir.NORTH);
  const culled = json.quads.push([...north.pos, ...north.uv, plantTexture, Dir.NORTH, Dir.NORTH, 0, TintKind.GRASS, 0, Layer.CUTOUT, Dir.NORTH, 0, 1]) - 1;
  const direct = json.quads.push([...partPos, ...partUv, plantTexture, Dir.NORTH, -1, 0, TintKind.GRASS, 0, Layer.CUTOUT, Dir.NORTH, 5, 1]) - 1;
  json.blocks[air] = { state: air, t: 'air' };
  json.blocks[stone] = { state: stone, t: 'cube', o: 1, a: [[1, cube]] };
  json.blocks[plant] = { state: plant, t: 'custom', m: [[[1, [culled]]], [[1, [direct]]]] };
  json.blocks[ice] = { state: ice, t: 'cube', o: 0, a: [[1, iceCube]] };
  const compiled = compileResources(json);
  const stoneLayer = compiled.layerIds.indexOf(stoneTexture);
  const plantLayer = compiled.layerIds.indexOf(plantTexture);
  const iceLayer = compiled.layerIds.indexOf(iceTexture);
  compiled.layerAvg[plantLayer] = 0x804020;
  const res = meshResources(compiled);
  const pal = mapPalette(res, names, ['minecraft:plains']);
  pal.biomes[0] = { ...pal.biomes[0]!, water: waterTint, grass: grassTint };
  return { pal, res, stoneLayer, plantLayer, iceLayer };
}

type Voxel = [x: number, y: number, z: number, state: number, light?: number];
function section(voxels: readonly Voxel[], sectionY = 0): Lod0Section {
  const rows = voxels.map(([x, y, z, state, light = 0]) => ({ p: y * 256 + z * 16 + x, state, light }));
  rows.sort((a, b) => a.p - b.p);
  return { localCx: 0, localCz: 0, sectionY, positions: Uint16Array.from(rows, (r) => r.p),
    states: Uint32Array.from(rows, (r) => r.state), lights: Uint8Array.from(rows, (r) => r.light), biomes: new Uint32Array(64) };
}

type Point = [x: number, y: number, z: number];
function readQuads(layer: LayerMesh) {
  expect(layer.vertices.byteLength).toBe(layer.quads * QUAD_BYTES);
  const view = new DataView(layer.vertices);
  return Array.from({ length: layer.quads }, (_, q) => Array.from({ length: 4 }, (_, v) => {
    const d = decodeVertex(view, (q * 4 + v) * VERTEX_BYTES);
    const point: Point = [d.x, d.y, d.z];
    return { point, flags: d.flags, dir: d.flags & 7, u: d.u, v: d.v, tex: d.layer, rgb: d.rgb,
      ao: d.ao, sky: d.sky, block: d.block, emission: d.emission };
  }));
}

type Quad = ReturnType<typeof readQuads>[number];
function atDir(quads: readonly Quad[], dir: Dir) {
  return quads.filter((q) => q[0]!.dir === dir);
}
function span(q: Quad, axis: 0 | 1 | 2): [number, number] {
  return [Math.min(...q.map(({ point }) => point[axis])), Math.max(...q.map(({ point }) => point[axis]))];
}
function normalY(q: Quad): number {
  const [a, b, c] = q.map((v) => v.point);
  return (b![2] - a![2]) * (c![0] - a![0]) - (b![0] - a![0]) * (c![2] - a![2]);
}

function grid(lod: number, cells: readonly { x: number; z: number; state: number; y: number; light?: number }[]): LodGrid {
  const width = 64 >> lod;
  const n = width * width;
  const g = { lod, width, heights: new Int32Array(n), states: new Uint32Array(n).fill(AIR),
    biomes: new Uint32Array(n), lights: new Uint8Array(n) };
  for (const { x, z, state, y, light = 0 } of cells) {
    const i = z * width + x;
    g.states[i] = state;
    g.heights[i] = y;
    g.lights[i] = light;
  }
  return g;
}

describe('LOD0 mesh render tracks', () => {
  it('samples each shared edge once and masks the diagonal behind two opaque neighbours', () => {
    const sky: number[] = [], block: number[] = [], ao: number[] = [];
    const visits = new Set<number>();
    // Top face in x/z, with a bright diagonal behind opaque west and north sides.
    const samples = [0xff, -1, 0x12, -1, 0x44, 0x00, 0x81, 0x23, 0x77];
    const sample = cornerSampler((x, y, z, own, checkOpaque) => {
      const k = z * 3 + x;
      expect(visits.has(k)).toBe(false);
      visits.add(k);
      expect([y, own, checkOpaque]).toEqual([-512, 15, k !== 4]);
      return samples[k]!;
    }, sky, block, ao);
    for (const enabled of [true, false]) {
      visits.clear();
      sample(1, -512, 1, Dir.UP, enabled, 15);
      expect([...visits].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(ao).toEqual(enabled ? [0, 2, 3, 2] : [3, 3, 3, 3]);
      expect(sky).toEqual([68, 28, 55, 79]);
      expect(block).toEqual([68, 34, 60, 45]);
    }
  });

  it('emits no vertices for an empty section list', () => {
    const { pal, res } = resources();
    const m = meshLod0(-2, 3, [], pal, res, { skyDefault: 15 });
    expect(m).toMatchObject({ scX: -2, scZ: 3, lod: 0, minY: 0, maxY: 0, stats: { voxels: 0, faces: 0, mergedQuads: 0 } });
    expect([m.solid, m.cutout, m.translucent].map(readQuads)).toEqual([[], [], []]);
  });

  it('culls opaque interiors and greedily tiles a shared top at negative Y', () => {
    const { pal, res, stoneLayer } = resources();
    const m = meshLod0(-2, 3, [section([[8, 1, 8, STONE], [9, 1, 8, STONE]], -1)], pal, res, { skyDefault: 15 });
    const quads = readQuads(m.solid);
    expect(m).toMatchObject({ scX: -2, scZ: 3, minY: -15, maxY: -14, stats: { voxels: 2, faces: 10, mergedQuads: 7 } });
    expect(quads).toHaveLength(7);
    expect([...atDir(quads, Dir.WEST), ...atDir(quads, Dir.EAST)].map((q) => span(q, 0))).toEqual([[8, 8], [10, 10]]);
    expect(atDir(quads, Dir.DOWN).every(q => span(q, 1)[0] === -15)).toBe(true); // unknown below a floating platform is not a solid
    const [top] = atDir(quads, Dir.UP);
    expect(span(top!, 0)).toEqual([8, 10]);
    expect(span(top!, 1)).toEqual([-14, -14]);
    expect(normalY(top!)).toBeGreaterThan(0);
    for (const vertex of top!) {
      expect(vertex).toMatchObject({ tex: stoneLayer, rgb: grassTint, sky: 255, block: 0, ao: 255, flags: FLAG_TILE | Dir.UP });
    }
  });

  it('reuses the dense grid without stale neighbours and matches sparse lookup byte for byte', () => {
    const { pal, res } = resources();
    const slope: Voxel[] = Array.from({ length: 256 }, (_, i) =>
      [i & 15, (i & 15) >> 1, i >> 4, i % 7 ? STONE : WATER, i % 5 ? 0 : 0x0f]);
    const s = section(slope, -1);
    const mesh = (sections: Lod0Section[]) => meshLod0(0, 0, sections, pal, res, { skyDefault: 15 });
    // A distant recorded air voxel forces the sparse index but cannot affect light on this slope.
    const reference = mesh([s, { ...section([[0, 0, 0, AIR]], 30), localCx: 3, localCz: 3 }]);
    mesh([section(slope.map(([x, y, z]) => [x, 7 - y, z, STONE]), -1)]);
    const actual = mesh([s]);
    for (const k of ['solid', 'cutout', 'translucent'] as const) {
      expect(new Uint8Array(actual[k].vertices)).toEqual(new Uint8Array(reference[k].vertices));
    }
  });

  it('encodes corner AO and smooth block light beside an overhang', () => {
    const { pal, res } = resources();
    const m = meshLod0(0, 0, [section([[8, 1, 8, STONE], [9, 2, 8, STONE, 0x0c]])], pal, res, { skyDefault: 0 });
    const top = atDir(readQuads(m.solid), Dir.UP).find((q) => span(q, 1)[0] === 2)!;
    const west = top.filter((v) => v.point[0] === 8);
    const east = top.filter((v) => v.point[0] === 9);
    expect(west.map((v) => v.ao)).toEqual([255, 255]);
    expect(east.map((v) => v.ao)).toEqual([209, 209]);
    expect(top.every((v) => v.sky === 0 && v.block > 0 && v.block < 12 * 17)).toBe(true);
  });

  it('keeps uncullable multipart quads, culls opaque neighbors, and preserves direct UV/emission', () => {
    const { pal, res, plantLayer } = resources();
    const solo = meshLod0(0, 0, [section([[8, 1, 8, PLANT]])], pal, res, { skyDefault: 0 });
    expect(readQuads(solo.cutout)).toHaveLength(2);
    const blocked = meshLod0(0, 0, [section([[8, 1, 7, STONE], [8, 1, 8, PLANT]])], pal, res, { skyDefault: 0 });
    const cutout = readQuads(blocked.cutout);
    expect(cutout).toHaveLength(1);
    expect(readQuads(blocked.solid).length).toBeGreaterThan(0);
    expect(readQuads(blocked.translucent)).toEqual([]);
    cutout[0]!.forEach((v, i) => {
      expect(v).toMatchObject({ point: [8 + partPos[i * 3]!, 1 + partPos[i * 3 + 1]!, 8 + partPos[i * 3 + 2]!],
        u: partUv[i * 2], v: partUv[i * 2 + 1], tex: plantLayer, rgb: grassTint,
        flags: FLAG_EMISSIVE | Dir.NORTH, emission: 85, block: 85 });
    });
  });

  it('renders water on both sides of its surface and lava as emissive solid, with no internal fluid wall', () => {
    const { pal, res } = resources();
    const m = meshLod0(0, 0, [section([[8, 1, 8, WATER], [9, 1, 8, WATER], [12, 1, 8, LAVA]])], pal, res, { skyDefault: 0 });
    const water = readQuads(m.translucent);
    const [top] = atDir(water, Dir.UP);
    const underside = atDir(water, Dir.DOWN).find(q => span(q, 1)[0] === 1.875);
    expect(atDir(water, Dir.UP)).toHaveLength(1);
    expect(atDir(water, Dir.DOWN).map(q => span(q, 1)[0]).sort()).toEqual([1, 1.875]);
    expect(span(top!, 0)).toEqual([8, 10]);
    expect(span(top!, 1)).toEqual([1.875, 1.875]);
    expect(span(underside!, 1)).toEqual(span(top!, 1));
    expect(normalY(top!)).toBeGreaterThan(0);
    expect(normalY(underside!)).toBeLessThan(0);
    expect([...atDir(water, Dir.WEST), ...atDir(water, Dir.EAST)].map((q) => span(q, 0))).toEqual([[8, 8], [10, 10]]);
    for (const v of water.flat()) {
      expect(v).toMatchObject({ tex: v.dir < 2 ? res.fluids.waterStill : res.fluids.waterFlow, rgb: waterTint, emission: 0 });
      expect(v.flags & (FLAG_WATER | FLAG_TILE)).toBe(FLAG_WATER | FLAG_TILE);
    }
    const lava = readQuads(m.solid);
    const [lavaTop] = atDir(lava, Dir.UP);
    expect(span(lavaTop!, 1)).toEqual([1.4375, 1.4375]);
    expect(lava.flat().every((v) => v.block === 255 && v.emission === 255 && (v.flags & FLAG_EMISSIVE) !== 0)).toBe(true);
    expect(lavaTop![0]!.tex).toBe(res.fluids.lavaStill);
  });

  it('culls water top face directly under ice and bounds translucent greedy quads to <= 4x4', () => {
    const { pal, res, iceLayer } = resources();
    const voxels: Voxel[] = [];
    for (let x = 0; x < 10; x++) {
      for (let z = 0; z < 10; z++) {
        voxels.push([x, 1, z, WATER], [x, 2, z, ICE]);
      }
    }
    const m = meshLod0(0, 0, [section(voxels)], pal, res, { skyDefault: 15 });
    const trans = readQuads(m.translucent);
    const waterTops = atDir(trans, Dir.UP).filter(q => (q[0]!.flags & FLAG_WATER) !== 0);
    const iceTops = atDir(trans, Dir.UP).filter(q => q[0]!.tex === iceLayer);
    expect(waterTops).toEqual([]);
    expect(iceTops.length).toBeGreaterThanOrEqual(9); // 10x10 capped to <= 4x4 quads
    for (const q of iceTops) {
      const [x0, x1] = span(q, 0), [z0, z1] = span(q, 2);
      expect(x1 - x0).toBeLessThanOrEqual(4);
      expect(z1 - z0).toBeLessThanOrEqual(4);
    }
  });

  it('culls translucent ice sheet walls on 64x64 superchunk borders while keeping freestanding border walls', () => {
    const { pal, res, iceLayer } = resources();
    const voxels: Voxel[] = [];
    // Frozen ocean patch touching West (x=0) and North (z=0) borders, plus a 1-block ice tip next to water on x=0.
    for (let x = 0; x < 4; x++) for (let z = 0; z < 4; z++) voxels.push([x, 2, z, ICE]);
    voxels.push([0, 2, 8, ICE], [1, 2, 8, WATER]);
    // Freestanding 1-block-thick vertical ice wall on x=0 with air inward (x=1 is empty): must keep its West face.
    voxels.push([0, 6, 12, ICE]);
    const m = meshLod0(0, 0, [section(voxels)], pal, res, { skyDefault: 15 });
    const iceQuads = readQuads(m.translucent).filter((q) => q[0]!.tex === iceLayer);
    const westAt0 = atDir(iceQuads, Dir.WEST).filter((q) => span(q, 0)[0] === 0);
    // Only the freestanding ice block at y=6..7 keeps its West border face; sheet & shoreline ice at y=2..3 have none.
    expect(westAt0).toHaveLength(1);
    expect(span(westAt0[0]!, 1)).toEqual([6, 7]);
    expect(atDir(iceQuads, Dir.NORTH).filter((q) => span(q, 2)[0] === 0)).toEqual([]);
    // Interior east edge of the 4x4 patch at x=4 still keeps its vertical wall.
    expect(atDir(iceQuads, Dir.EAST).some((q) => span(q, 0)[0] === 4 && span(q, 1)[0] === 2)).toBe(true);
  });
});

describe('compact vertex heights', () => {
  it('keeps legal but extreme VMAP heights exact through a per-mesh y origin', () => {
    const { pal, res } = resources();
    const m = meshLod0(0, 0, [section([[8, 1, 8, STONE]], 200)], pal, res, { skyDefault: 15 });
    expect(m.yBase).not.toBe(0);
    const view = new DataView(m.solid.vertices);
    const ys = new Set(Array.from({ length: m.solid.quads * 4 }, (_, v) => decodeVertex(view, v * VERTEX_BYTES, m.yBase).y));
    expect([...ys].sort((a, b) => a - b)).toEqual([3201, 3202]);
    expect(m).toMatchObject({ minY: 3201, maxY: 3202 });
    const g = grid(2, [{ x: 0, z: 0, state: STONE, y: -3000 }]);
    const far = meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 });
    const fv = new DataView(far.solid.vertices);
    const tops = Array.from({ length: far.solid.quads * 4 }, (_, v) => decodeVertex(fv, v * VERTEX_BYTES, far.yBase))
      .filter(d => (d.flags & 7) === Dir.UP).map(d => d.y);
    expect(new Set(tops)).toEqual(new Set([-2999]));
  });

  it('uses no y origin for ordinary Minecraft heights', () => {
    const { pal, res } = resources();
    expect(meshLod0(0, 0, [section([[8, 1, 8, STONE]], -4)], pal, res, { skyDefault: 15 }).yBase).toBe(0);
    expect(meshLod0(0, 0, [section([[8, 15, 8, STONE]], 126)], pal, res, { skyDefault: 15 }).yBase).toBe(0);
  });
});

describe('LOD1–4 grid mesh', () => {
  it('emits an empty mesh for all-air frames', () => {
    const { pal, res } = resources();
    const m = meshLodGrid(4, -1, grid(4, []), pal, res, { skyDefault: 15 });
    expect(m).toMatchObject({ scX: 4, scZ: -1, lod: 4, minY: 0, maxY: 0 });
    expect([m.solid, m.cutout, m.translucent].map(readQuads)).toEqual([[], [], []]);
  });

  it.each([1, 2, 3, 4])('LOD%i scales cell tops and seals both exterior borders and holes', (lod) => {
    const { pal, res, stoneLayer } = resources();
    const g = grid(lod, [{ x: 0, z: 0, state: STONE, y: -3, light: 0x83 }]);
    const step = 2 ** lod;
    const m = meshLodGrid(4, -1, g, pal, res, { skyDefault: 6 });
    const quads = readQuads(m.solid);
    const [top] = atDir(quads, Dir.UP);
    expect(quads).toHaveLength(5);
    expect(span(top!, 0)).toEqual([0, step]);
    expect(span(top!, 2)).toEqual([0, step]);
    expect(span(top!, 1)).toEqual([-2, -2]);
    expect(normalY(top!)).toBeGreaterThan(0);
    for (const v of top!) expect(v).toMatchObject({ tex: stoneLayer, rgb: grassTint, sky: 136, block: 51, flags: FLAG_TILE | Dir.UP });
    for (const dir of [Dir.NORTH, Dir.SOUTH, Dir.WEST, Dir.EAST]) {
      const [skirt] = atDir(quads, dir);
      expect(span(skirt!, 1)).toEqual([-2 - (step * 2 + 6), -2]);
      expect(skirt![0]).toMatchObject({ tex: 0, sky: 119, block: 51, flags: FLAG_OPAQUE | dir });
    }
    expect(m).toMatchObject({ lod, minY: -2 - (step * 2 + 6), maxY: -2 });
  });

  it('applies skyDefault to solid top cells whose recorded voxel sky light is zero', () => {
    const { pal, res } = resources();
    const g = grid(1, [{ x: 0, z: 0, state: STONE, y: 64, light: 0x00 }]);
    const overworld = atDir(readQuads(meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 }).solid), Dir.UP)[0]!;
    const nether = atDir(readQuads(meshLodGrid(0, 0, g, pal, res, { skyDefault: 0 }).solid), Dir.UP)[0]!;
    for (const v of overworld) expect(v.sky).toBe(255);
    for (const v of nether) expect(v.sky).toBe(0);
  });

  it('only skirts toward lower neighbors and flattens cutouts using the tinted texture average', () => {
    const { pal, res } = resources();
    const g = grid(4, [{ x: 0, z: 0, state: STONE, y: 5 }, { x: 1, z: 0, state: PLANT, y: 1 }]);
    const m = meshLodGrid(0, 0, g, pal, res, { skyDefault: 0 });
    const quads = readQuads(m.solid);
    const wall = atDir(quads, Dir.EAST).find((q) => span(q, 0)[0] === 16)!;
    expect(span(wall, 1)).toEqual([1.5, 6]);
    expect(atDir(quads, Dir.WEST).some((q) => span(q, 0)[0] === 16)).toBe(false);
    const plantTop = atDir(quads, Dir.UP).find((q) => span(q, 0)[0] === 16)!;
    expect(span(plantTop, 1)).toEqual([1.5, 1.5]);
    for (const v of plantTop) expect(v).toMatchObject({ tex: 0, rgb: 0x202020, flags: FLAG_OPAQUE | Dir.UP });
    expect(readQuads(m.cutout)).toEqual([]);
  });

  it('uses opaque far-field water and lava with their respective material flags', () => {
    const { pal, res } = resources();
    const g = grid(4, [{ x: 0, z: 0, state: WATER, y: 4, light: 0x07 }, { x: 1, z: 0, state: LAVA, y: 4 }]);
    const m = meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 });
    const tops = atDir(readQuads(m.solid), Dir.UP);
    expect(tops).toHaveLength(2);
    const [water, lava] = tops;
    expect(span(water!, 1)).toEqual([4.875, 4.875]);
    expect(span(lava!, 1)).toEqual([4.875, 4.875]);
    for (const v of water!) expect(v).toMatchObject({ tex: res.fluids.waterStill, rgb: waterTint, block: 119, flags: FLAG_OPAQUE | FLAG_TILE | FLAG_WATER | Dir.UP });
    for (const v of lava!) expect(v).toMatchObject({ tex: res.fluids.lavaStill, block: 255, emission: 255, flags: FLAG_OPAQUE | FLAG_TILE | FLAG_EMISSIVE | Dir.UP });
    expect(readQuads(m.translucent)).toEqual([]);
  });

  it('extends far-field neighbour skirts all the way to ground so tall towers never float mid-air', () => {
    const { pal, res } = resources();
    const g = grid(4, [{ x: 0, z: 0, state: STONE, y: 200 }, { x: 1, z: 0, state: WATER, y: 62 }]);
    const m = meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 });
    const wall = atDir(readQuads(m.solid), Dir.EAST).find((q) => span(q, 0)[0] === 16)!;
    expect(span(wall, 1)).toEqual([62.875, 201]);
  });

  it('renders narrow elevated railways as thin floating decks above continuous ocean instead of curtain walls', () => {
    const { pal, res } = resources();
    // LOD2 (16x16, step=4): ocean at y=62 across 0..15, elevated 1-cell railway at z=6, x=2..10, y=100.
    const cells: { x: number; z: number; state: number; y: number }[] = [];
    for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      const rail = z === 6 && x >= 2 && x <= 10;
      cells.push({ x, z, state: rail ? STONE : WATER, y: rail ? 100 : 62 });
    }
    const m = meshLodGrid(0, 0, grid(2, cells), pal, res, { skyDefault: 15 });
    const quads = readQuads(m.solid);
    // Mid-span bridge cell (x=6, z=6 -> world x=24..28, z=24..28):
    const northWall = atDir(quads, Dir.NORTH).find((q) => span(q, 0)[0] === 24 && span(q, 2)[0] === 24)!;
    // Deck skirt is capped to 3 blocks (y=98..101), NOT dropping all the way to y=62.875!
    expect(span(northWall, 1)).toEqual([98, 101]);
    // Deck underside exists at y=98, and continuous water infill exists underneath at y=62.875!
    const underside = atDir(quads, Dir.DOWN).find((q) => span(q, 0)[0] === 24 && span(q, 2)[0] === 24)!;
    expect(span(underside, 1)).toEqual([98, 98]);
    const underWater = atDir(quads, Dir.UP).filter((q) => span(q, 0)[0] === 24 && span(q, 2)[0] === 24).map((q) => span(q, 1)[0]).sort((a, b) => a - b);
    expect(underWater).toEqual([62.875, 101]);
  });

  it('keeps isolated narrow towers and wide buildings solidly grounded in LOD1..4', () => {
    const { pal, res } = resources();
    // LOD2 (16x16, step=4): ocean at y=62; isolated 1x1 tower at (3,3) y=100; wide 4x4 building at x=8..11, z=8..11, y=100.
    const cells: { x: number; z: number; state: number; y: number }[] = [];
    for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      const tower = x === 3 && z === 3;
      const bldg = x >= 8 && x <= 11 && z >= 8 && z <= 11;
      cells.push({ x, z, state: tower || bldg ? STONE : WATER, y: tower || bldg ? 100 : 62 });
    }
    const m = meshLodGrid(0, 0, grid(2, cells), pal, res, { skyDefault: 15 });
    const quads = readQuads(m.solid);
    const towerWall = atDir(quads, Dir.NORTH).find((q) => span(q, 0)[0] === 12 && span(q, 2)[0] === 12)!;
    expect(span(towerWall, 1)).toEqual([62.875, 101]);
    const bldgWall = atDir(quads, Dir.NORTH).find((q) => span(q, 0)[0] === 36 && span(q, 2)[0] === 32)!;
    expect(span(bldgWall, 1)).toEqual([62.875, 101]);
  });

  it('textures interior step walls and applies foot/crevice AO on LOD1–2 for crisp mid-field hills', () => {
    const { pal, res, stoneLayer } = resources();
    const g = grid(2, [
      { x: 0, z: 0, state: STONE, y: 70 },
      { x: 1, z: 0, state: STONE, y: 64 },
    ]);
    const quads = readQuads(meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 }).solid);
    const stepWall = atDir(quads, Dir.EAST).find((q) => span(q, 0)[0] === 4)!;
    expect(stepWall[0]!.tex).toBe(stoneLayer);
    expect((stepWall[0]!.flags & FLAG_TILE) !== 0).toBe(true);
    // Foot vertices are slightly shaded (ao < 255) while top edge stays bright (ao = 255).
    const aos = stepWall.map((v) => v.ao).sort((a, b) => a - b);
    expect(aos[0]).toBeLessThan(255);
    expect(aos[3]).toBe(255);
    // Lower cell's top corner adjacent to the taller hill gets crevice AO.
    const lowTop = atDir(quads, Dir.UP).find((q) => span(q, 0)[0] === 4)!;
    expect(Math.min(...lowTop.map((v) => v.ao))).toBeLessThan(255);
  });
});

describe('LOD1–4 floating underlay', () => {
  /** LOD2 (16×16, step 4) ocean at y=62 with a 6×6-cell (24-block) station x,z 4..9: top y=106, deck 100. */
  function station(extra: (x: number, z: number) => { state: number; y: number } | null = () => null) {
    const cells: { x: number; z: number; state: number; y: number; light?: number }[] = [];
    for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
      const inStation = x >= 4 && x <= 9 && z >= 4 && z <= 9;
      cells.push({ x, z, ...(extra(x, z) ?? (inStation ? { state: STONE, y: 106, light: 0xf0 } : { state: WATER, y: 62 })) });
    }
    const g = grid(2, cells);
    g.underlay = [];
    for (let z = 4; z <= 9; z++) for (let x = 4; x <= 9; x++) {
      g.underlay.push({ cell: z * 16 + x, deckBottom: 100, groundY: 62, groundState: WATER, groundBiome: 0, groundLight: 0xf0 });
    }
    return g;
  }
  const at = (q: Quad, x: number, z: number) => span(q, 0)[0] === x && span(q, 2)[0] === z;
  /** Side walls inside the superchunk (border skirts on the x/z = 0 / 64 planes excluded). */
  const walls = (quads: readonly Quad[]) => quads.filter((q) => q[0]!.dir >= 2
    && ![0, 2].some((axis) => [0, 64].some((p) => span(q, axis as 0 | 2).every((v) => v === p))));

  it('matches per-cell styles across biome, light and underlay changes inside repeated runs', () => {
    const { pal, res } = resources();
    pal.biomes.push({ ...pal.biomes[0]!, water: 0x654321, grass: 0xff8040 });
    const g = station();
    for (let i = 0; i < g.states.length; i++) {
      g.biomes[i] = ((i >> 2) + (i >> 5)) & 1;
      g.lights[i] = i & 255;
    }
    for (const u of g.underlay!) u.groundBiome = 1 - g.biomes[u.cell]!;
    g.states[g.underlay![0]!.cell] = AIR; // only this cell is replaced by its ground
    const opts = { skyDefault: 15 };
    const reference = meshLodGrid(0, 0, g, pal, res, opts);
    const actual = meshMacroLodN(g.lod, 1, 0, 0, [g], pal, res, opts);
    expect(actual.stats).toEqual(reference.stats);
    expect(new Uint8Array(actual.solid.vertices)).toEqual(new Uint8Array(reference.solid.vertices));
  });

  it('draws a wide floating station as [deckBottom, top] plus an underside and the real sea beneath', () => {
    const { pal, res } = resources();
    const m = meshLodGrid(0, 0, station(), pal, res, { skyDefault: 15 });
    const quads = readQuads(m.solid);
    const sides = walls(quads);
    // Besides the superchunk border skirts, only the station perimeter has walls (6 per side), each exactly
    // the deck: never down to the sea.
    expect(sides).toHaveLength(24);
    expect(walls(quads)).toHaveLength(24);
    for (const q of sides) expect(span(q, 1)).toEqual([100, 107]);
    const west = atDir(quads, Dir.WEST).find((q) => at(q, 16, 24))!;
    expect(span(west, 1)).toEqual([100, 107]);
    const undersides = atDir(quads, Dir.DOWN);
    expect(undersides).toHaveLength(36);
    for (const q of undersides) {
      expect(span(q, 1)).toEqual([100, 100]);
      expect(normalY(q)).toBeLessThan(0);
      expect(q[0]!.sky).toBe(255 - 51);
    }
    const under = atDir(quads, Dir.UP).filter((q) => at(q, 24, 24));
    expect(under.map((q) => span(q, 1)[0]).sort((a, b) => a - b)).toEqual([62.875, 107]);
    const sea = under.find((q) => span(q, 1)[0] === 62.875)!;
    for (const v of sea) expect(v).toMatchObject({ tex: res.fluids.waterStill, rgb: waterTint, sky: 255, flags: FLAG_OPAQUE | FLAG_TILE | FLAG_WATER | Dir.UP });
    expect(m).toMatchObject({ minY: Math.floor(62.875 - 14), maxY: 107 }); // border skirts reach 14 below the sea
  });

  it('keeps a real grounded tower next to the station connected to the ground around the deck', () => {
    const { pal, res } = resources();
    // Grounded skyscraper cell (10, 6) at y=120 right beside the station's east edge, plus a lone tower (13, 13).
    const g = station((x, z) => (x === 10 && z === 6) || (x === 13 && z === 13) ? { state: STONE, y: 120 } : null);
    const quads = readQuads(meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 }).solid);
    const towerWest = atDir(quads, Dir.WEST).filter((q) => at(q, 40, 24)).map((q) => span(q, 1));
    expect(towerWest.sort((a, b) => a[0] - b[0])).toEqual([[62.875, 100], [107, 121]]);
    expect(atDir(quads, Dir.EAST).some((q) => at(q, 40, 24))).toBe(false); // station edge is hidden by the tower
    const lone = atDir(quads, Dir.NORTH).find((q) => at(q, 52, 52))!;
    expect(span(lone, 1)).toEqual([62.875, 121]);
  });

  it('keeps the real ground visible under a deck that renders nothing', () => {
    const { pal, res } = resources();
    const g = grid(4, [{ x: 1, z: 1, state: AIR, y: 90 }]);
    g.underlay = [{ cell: 5, deckBottom: 80, groundY: 62, groundState: WATER, groundBiome: 0, groundLight: 0xa0 }];
    const quads = readQuads(meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 }).solid);
    const tops = atDir(quads, Dir.UP);
    expect(tops).toHaveLength(1);
    expect(span(tops[0]!, 1)).toEqual([62.875, 62.875]);
    expect(tops[0]![0]).toMatchObject({ tex: res.fluids.waterStill, sky: 170 });
    expect(atDir(quads, Dir.DOWN)).toEqual([]);
  });

  it.each([4119, 4195])('keeps both a very high deck (y=%i) and its ground exact in 16-bit vertex heights', (deckTop) => {
    const { pal, res } = resources();
    const g = grid(4, [{ x: 0, z: 0, state: STONE, y: deckTop }, { x: 1, z: 0, state: STONE, y: 100 }]);
    g.underlay = [{ cell: 0, deckBottom: deckTop - 9, groundY: 100, groundState: STONE, groundBiome: 0, groundLight: 0xf0 }];
    const m = meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 });
    const view = new DataView(m.solid.vertices);
    const ys = Array.from({ length: m.solid.quads * 4 }, (_, v) => decodeVertex(view, v * VERTEX_BYTES, m.yBase))
      .filter((d) => (d.flags & 7) === Dir.UP).map((d) => d.y);
    expect(new Set(ys)).toEqual(new Set([deckTop + 1, 101]));
    expect(m).toMatchObject({ maxY: deckTop + 1 });
  });

  it('prefers real underlay over the legacy bridge heuristic', () => {
    const { pal, res } = resources();
    // A narrow 1-cell ridge at z=13 would be floated by the legacy heuristic; with real underlay data it is grounded.
    const g = station((x, z) => z === 13 && x >= 2 && x <= 10 ? { state: STONE, y: 100 } : null);
    const quads = readQuads(meshLodGrid(0, 0, g, pal, res, { skyDefault: 15 }).solid);
    const ridge = atDir(quads, Dir.NORTH).find((q) => at(q, 24, 52))!;
    expect(span(ridge, 1)).toEqual([62.875, 101]);
    expect(atDir(quads, Dir.DOWN)).toHaveLength(36);
  });
});
