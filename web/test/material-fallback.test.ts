import { describe, expect, it } from 'vitest';
import { meshLod0 } from '../src/mesh/lod0';
import { meshLodGrid } from '../src/mesh/lodn';
import { mapPalette, meshResources } from '../src/mesh/palette';
import { decodeVertex, QUAD_BYTES, VERTEX_BYTES, type LayerMesh } from '../src/mesh/vertex';
import { compileResources, Dir, Layer, Track, unitFace, WHITE_LAYER, type BakedJson } from '../src/resources/baked';
import type { Lod0Section, LodGrid } from '../src/vmap/format';

const LAVA_RGB = 0xd96415;
const opts = { skyDefault: 15 };

const S = {
  air: 0,
  stone: 1,
  packed: 2,
  blue: 3,
  bubble: 4,
  glass: 5,
  lava: 6,
  water: 7,
  plant: 8,
  half: 9,
  halfCull: 10,
  bakedInvis: 11,
  bakedInvisWet: 12,
  waterFalling: 13,
} as const;
const names = [
  'minecraft:air',
  'minecraft:stone',
  'minecraft:packed_ice',
  'minecraft:blue_ice',
  'minecraft:bubble_column[drag=true]',
  'minecraft:glass',
  'minecraft:lava[level=0]',
  'minecraft:water[level=0]',
  'minecraft:short_grass',
  'fixture:half',
  'fixture:half_cull',
  'fixture:invis',
  'fixture:invis_wet',
  'minecraft:water[level=8]',
];

/** Resource-less preview: every state becomes a synthetic flat-colour block. */
function noPack() {
  const res = meshResources(compileResources(null));
  return { res, pal: mapPalette(res, names, ['minecraft:plains']) };
}

/** Tiny baked pack: stone cube + two custom half-height WEST-plane quads (with / without cullface). */
function withPack() {
  const tex = 'fixture:tex';
  const json: BakedJson = { format: 'yuiatlas-baked-v1', pngs: [], textures: { [tex]: { png: 0, w: 16, h: 16, present: true } }, quads: [], blocks: {} };
  const cube = Array.from({ length: 6 }, (_, dir) => {
    const { pos, uv } = unitFace(dir);
    return json.quads.push([...pos, ...uv, tex, dir, dir, -1, 0, 0xffffff, Layer.SOLID, dir, 0, 1]) - 1;
  });
  const west = unitFace(Dir.WEST);
  const halfPos = west.pos.map((v, i) => (i % 3 === 1 ? v * 0.5 : v));
  const mk = (cull: number) => json.quads.push([...halfPos, ...west.uv, tex, Dir.WEST, cull, -1, 0, 0xffffff, Layer.SOLID, Dir.WEST, 0, 1]) - 1;
  json.blocks['minecraft:stone'] = { state: 'minecraft:stone', t: 'cube', o: 1, a: [[1, cube]] };
  json.blocks['fixture:half'] = { state: 'fixture:half', t: 'custom', a: [[1, [mk(-1)]]] };
  json.blocks['fixture:half_cull'] = { state: 'fixture:half_cull', t: 'custom', a: [[1, [mk(Dir.WEST)]]] };
  // Baked data that claims ice is translucent and bubble columns are fluid must still be corrected.
  json.blocks['minecraft:packed_ice'] = { state: 'minecraft:packed_ice', t: 'cube', o: 0, a: [[1, cube]] };
  json.blocks['minecraft:bubble_column[drag=true]'] = { state: 'minecraft:bubble_column[drag=true]', t: 'fluid', fl: 'water', a: [[1, []]] };
  json.blocks['fixture:invis'] = { state: 'fixture:invis', t: 'invisible', a: [[1, []]] };
  json.blocks['fixture:invis_wet'] = { state: 'fixture:invis_wet', t: 'invisible', fl: 'water', a: [[1, []]] };
  const res = meshResources(compileResources(json));
  return { res, pal: mapPalette(res, names, ['minecraft:plains']) };
}

type Voxel = [x: number, y: number, z: number, state: number];
function section(voxels: readonly Voxel[]): Lod0Section {
  const rows = voxels.map(([x, y, z, state]) => ({ p: y * 256 + z * 16 + x, state }));
  rows.sort((a, b) => a.p - b.p);
  return {
    localCx: 0,
    localCz: 0,
    sectionY: 0,
    positions: Uint16Array.from(rows, (r) => r.p),
    states: Uint32Array.from(rows, (r) => r.state),
    lights: new Uint8Array(rows.length),
    biomes: new Uint32Array(64),
  };
}

function readQuads(layer: LayerMesh) {
  expect(layer.vertices.byteLength).toBe(layer.quads * QUAD_BYTES);
  const view = new DataView(layer.vertices);
  return Array.from({ length: layer.quads }, (_, q) =>
    Array.from({ length: 4 }, (_, v) => {
      const d = decodeVertex(view, (q * 4 + v) * VERTEX_BYTES);
      return { point: [d.x, d.y, d.z] as [number, number, number], dir: d.flags & 7, tex: d.layer, rgb: d.rgb };
    }),
  );
}
type Quad = ReturnType<typeof readQuads>[number];
const atDir = (quads: readonly Quad[], dir: Dir) => quads.filter((q) => q[0]!.dir === dir);
const span = (q: Quad, axis: 0 | 1 | 2): [number, number] => [
  Math.min(...q.map((v) => v.point[axis])),
  Math.max(...q.map((v) => v.point[axis])),
];
const all = (m: ReturnType<typeof meshLod0>) => [m.solid, m.cutout, m.translucent].flatMap(readQuads);

function grid(lod: number, cells: readonly { x: number; z: number; state: number; y: number }[]): LodGrid {
  const width = 64 >> lod;
  const n = width * width;
  const g: LodGrid = { lod, width, heights: new Int32Array(n), states: new Uint32Array(n), biomes: new Uint32Array(n), lights: new Uint8Array(n) };
  for (const c of cells) {
    g.states[c.z * width + c.x] = c.state;
    g.heights[c.z * width + c.x] = c.y;
  }
  return g;
}

describe('resource-less material classification', () => {
  it('treats packed_ice / blue_ice as opaque cubes and bubble_column as air', () => {
    const { pal } = noPack();
    expect(pal.blocks[S.packed]).toMatchObject({ track: Track.CUBE, opaque: true });
    expect(pal.blocks[S.blue]).toMatchObject({ track: Track.CUBE, opaque: true });
    expect(pal.blocks[S.bubble]).toMatchObject({ track: Track.AIR, opaque: false });
    expect(pal.blocks[S.glass]).toMatchObject({ track: Track.CUBE, opaque: false, selfCull: true });
  });

  it('keeps baked ice opaque and baked bubble_column as air', () => {
    const { pal } = withPack();
    expect(pal.blocks[S.packed]!.opaque).toBe(true);
    expect(pal.blocks[S.bubble]).toMatchObject({ track: Track.AIR, opaque: false });
  });

  it('culls the shared face between opaque ice blocks but not against bubble_column', () => {
    const { pal, res } = noPack();
    const ice = all(meshLod0(0, 0, [section([[8, 1, 8, S.packed], [9, 1, 8, S.blue]])], pal, res, opts));
    expect([...atDir(ice, Dir.WEST), ...atDir(ice, Dir.EAST)].map((q) => span(q, 0)[0]).sort((a, b) => a - b)).toEqual([8, 10]);
    const bubble = all(meshLod0(0, 0, [section([[8, 1, 8, S.stone], [9, 1, 8, S.bubble]])], pal, res, opts));
    expect(bubble).toHaveLength(6); // bubble column draws nothing and does not hide the stone's east face
    expect(atDir(bubble, Dir.EAST)).toHaveLength(1);
    expect(all(meshLod0(0, 0, [section([[9, 1, 8, S.bubble]])], pal, res, opts))).toHaveLength(0);
  });

  it('self-culls adjacent glass but keeps the outer faces', () => {
    const { pal, res } = noPack();
    const glass = all(meshLod0(0, 0, [section([[8, 1, 8, S.glass], [9, 1, 8, S.glass]])], pal, res, opts));
    const sides = [...atDir(glass, Dir.WEST), ...atDir(glass, Dir.EAST)];
    expect(sides.map((q) => span(q, 0)[0]).sort((a, b) => a - b)).toEqual([8, 10]);
  });

  it('keeps unrecorded-cullface custom quads and culls those with an explicit cullface', () => {
    const { pal, res } = withPack();
    const stoneWest = (state: number) =>
      atDir(all(meshLod0(0, 0, [section([[7, 1, 8, S.stone], [8, 1, 8, state]])], pal, res, opts)), Dir.WEST);
    // stone at x=7 contributes its own WEST face at x=7; the custom block's WEST face sits at x=8.
    expect(stoneWest(S.half).map((q) => span(q, 0))).toContainEqual([8, 8]);
    expect(stoneWest(S.halfCull).map((q) => span(q, 0))).not.toContainEqual([8, 8]);
  });
});

describe('lava without a resource pack', () => {
  it('LOD0 lava is orange on the white layer, not white', () => {
    const { pal, res } = noPack();
    expect(res.fluids.lavaStill).toBe(WHITE_LAYER);
    const m = meshLod0(0, 0, [section([[8, 1, 8, S.lava]])], pal, res, opts);
    const quads = readQuads(m.solid);
    expect(quads.length).toBeGreaterThan(0);
    for (const v of quads.flat()) expect(v.rgb).toBe(LAVA_RGB);
  });

  it.each([1, 2, 4])('LOD%i lava top and skirts are orange', (lod) => {
    const { pal, res } = noPack();
    const m = meshLodGrid(0, 0, grid(lod, [{ x: 1, z: 1, state: S.lava, y: 5 }]), pal, res, opts);
    const quads = readQuads(m.solid);
    expect(atDir(quads, Dir.UP)).toHaveLength(1);
    for (const v of quads.flat()) expect(v.rgb).toBe(LAVA_RGB);
  });
});

describe('LOD0 water surface culling', () => {
  it('draws no top or underside when a solid sits directly above, and fills the full height', () => {
    const { pal, res } = noPack();
    const water = readQuads(meshLod0(0, 0, [section([[8, 1, 8, S.water], [8, 2, 8, S.stone]])], pal, res, opts).translucent);
    expect(atDir(water, Dir.UP)).toHaveLength(0);
    expect(atDir(water, Dir.DOWN).map((q) => span(q, 1))).toEqual([[1, 1]]);
    const sides = [Dir.NORTH, Dir.SOUTH, Dir.WEST, Dir.EAST].flatMap((d) => atDir(water, d));
    expect(sides).toHaveLength(4);
    for (const q of sides) expect(span(q, 1)).toEqual([1, 2]);
  });

  it('draws no top between stacked water and no side against a solid neighbour', () => {
    const { pal, res } = noPack();
    const water = readQuads(meshLod0(0, 0, [section([[8, 1, 8, S.water], [8, 2, 8, S.water], [9, 1, 8, S.stone]])], pal, res, opts).translucent);
    expect(atDir(water, Dir.UP).map((q) => span(q, 1)[0])).toEqual([2.875]);
    expect(atDir(water, Dir.EAST).map((q) => span(q, 1))).toEqual([[2, 2.875]]);
    expect(atDir(water, Dir.DOWN).map((q) => span(q, 1)[0]).sort()).toEqual([1, 2.875]);
  });

  it('suppresses superchunk-border walls for continuous water while keeping falling waterfalls', () => {
    const { pal, res } = noPack();
    // x=0, z=0 is on both WEST and NORTH superchunk boundaries.
    const still = readQuads(meshLod0(0, 0, [section([[0, 5, 0, S.water], [1, 5, 0, S.water], [0, 5, 1, S.water], [1, 5, 1, S.water]])], pal, res, opts).translucent);
    expect(atDir(still, Dir.WEST)).toHaveLength(0);
    expect(atDir(still, Dir.NORTH)).toHaveLength(0);
    expect(atDir(still, Dir.UP)).toHaveLength(1);
    const falling = readQuads(meshLod0(0, 0, [section([[0, 5, 0, S.waterFalling]])], pal, res, opts).translucent);
    expect(atDir(falling, Dir.WEST)).toHaveLength(1);
    expect(atDir(falling, Dir.NORTH)).toHaveLength(1);
  });

  it('recognizes culled internal ocean water so submerged waterlogged plants and sea surface draw no false faces', () => {
    const { pal, res } = withPack();
    // 3x3 ocean patch: surface at y=10, culled water y=3..9, seabed stone at y=1, waterlogged plant at center (8,2,8).
    const voxels: Voxel[] = [];
    for (let dx = 7; dx <= 9; dx++) for (let dz = 7; dz <= 9; dz++) {
      voxels.push([dx, 1, dz, S.stone], [dx, 10, dz, S.water]);
    }
    voxels.push([8, 2, 8, S.bakedInvisWet]);
    const water = readQuads(meshLod0(0, 0, [section(voxels)], pal, res, opts).translucent);
    // Only the surface at y=10.875 should emit top + underside; zero faces around the submerged plant at y=2 or y=10 bottom.
    expect(atDir(water, Dir.UP).map((q) => span(q, 1)[0])).toEqual([10.875]);
    expect(atDir(water, Dir.DOWN).map((q) => span(q, 1)[0])).toEqual([10.875]);
    const centerSides = [Dir.NORTH, Dir.SOUTH, Dir.WEST, Dir.EAST]
      .flatMap((d) => atDir(water, d))
      .filter((q) => span(q, 1)[0] < 10);
    expect(centerSides).toHaveLength(0);
  });

  it('does not treat an air cave under a riverbed as submerged water', () => {
    const { pal, res } = withPack();
    // River at y=10, riverbed stone at y=9, cave air y=3..8, cave floor stone at y=1, cave water pool at y=2.
    const voxels: Voxel[] = [
      [8, 1, 8, S.stone],
      [8, 2, 8, S.water],
      [8, 9, 8, S.stone],
      [8, 10, 8, S.water],
    ];
    const water = readQuads(meshLod0(0, 0, [section(voxels)], pal, res, opts).translucent);
    expect(atDir(water, Dir.UP).map((q) => span(q, 1)[0]).sort((a, b) => a - b)).toEqual([2.875, 10.875]);
  });
});

describe('invisible blocks: LOD fluid consistency', () => {
  it('baked invisible blocks without fluid draw nothing, matching LOD0', () => {
    const { pal, res } = withPack();
    expect(pal.blocks[S.bakedInvis]).toMatchObject({ track: Track.INVISIBLE, fluid: 0 });
    const m = meshLodGrid(0, 0, grid(2, [{ x: 1, z: 1, state: S.bakedInvis, y: 5 }]), pal, res, opts);
    expect(m.solid.quads + m.translucent.quads + m.cutout.quads).toBe(0);
  });

  it('keeps the fluid of a waterlogged baked invisible block in LODs', () => {
    const baked = withPack();
    const bm = meshLodGrid(0, 0, grid(2, [{ x: 1, z: 1, state: S.bakedInvisWet, y: 5 }]), baked.pal, baked.res, opts);
    const tops = atDir([bm.solid, bm.translucent].flatMap(readQuads), Dir.UP);
    expect(tops).toHaveLength(1);
    expect(span(tops[0]!, 1)).toEqual([6, 6]);
  });
});

describe('LOD1-4 without textures', () => {
  it('uses sensible flat colours for stone, ice, glass and unknown plants', () => {
    const { pal, res } = noPack();
    const cells = [
      { x: 0, z: 0, state: S.packed, y: 3 },
      { x: 1, z: 0, state: S.blue, y: 3 },
      { x: 2, z: 0, state: S.glass, y: 3 },
      { x: 3, z: 0, state: S.stone, y: 3 },
      { x: 4, z: 0, state: S.bubble, y: 3 },
      { x: 5, z: 0, state: S.plant, y: 3 },
    ];
    const m = meshLodGrid(0, 0, grid(2, cells), pal, res, opts);
    const tops = atDir(readQuads(m.solid), Dir.UP);
    const rgbOfCell = (cx: number) => tops.find((q) => span(q, 0)[0] === cx * 4)?.[0]?.rgb;
    expect(rgbOfCell(0)).toBe(0x8cb4fc);
    expect(rgbOfCell(1)).toBe(0x8cb4fc);
    expect(rgbOfCell(2)).toBe(0xc0d8dc);
    expect(rgbOfCell(3)).toBe(0x7d7d7d);
    expect(rgbOfCell(4)).toBeUndefined(); // bubble_column is air
    expect(rgbOfCell(5)).not.toBeUndefined();
    expect(rgbOfCell(5)).not.toBe(0xffffff);
    expect(rgbOfCell(5)).not.toBe(0x808080);
  });
});
