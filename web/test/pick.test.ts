import { afterEach, describe, expect, it, vi } from 'vitest';
import { meshLod0 } from '../src/mesh/lod0';
import { meshLodGrid, meshMacroLodN } from '../src/mesh/lodn';
import { mapPalette, meshResources } from '../src/mesh/palette';
import type { MeshResult } from '../src/mesh/vertex';
import { Camera } from '../src/render/camera';
import type { Vec3 } from '../src/render/math';
import { exactSurface, raycastMesh, type Ray, type SurfaceHit } from '../src/render/pick';
import { initRenderer, type RenderSettings } from '../src/render/renderer';
import type { Lod0Section, LodGrid } from '../src/vmap/format';
import { fakeGl } from './fakeGl';

const W = 1000, H = 800;
const NAMES = ['minecraft:air', 'minecraft:stone', 'minecraft:water[level=0]'];
const floor = (p: Vec3 | null | undefined) => p && p.map(Math.floor);

/** A renderer whose vertex buffers can be read back, plus the resource-less block tables it accepts. */
async function setup() {
  const fake = fakeGl();
  const stored = new WeakMap<object, Uint8Array>();
  let bound: object | null = null;
  const gl = new Proxy(fake.gl, { get(target, key) {
    const real = Reflect.get(target, key) as (...a: unknown[]) => unknown;
    if (key === 'bindBuffer') return (type: number, b: object | null) => { if (type === target.ARRAY_BUFFER) bound = b; real(type, b); };
    if (key === 'bufferData') return (type: number, data: Uint8Array, ...rest: unknown[]) => {
      if (type === target.ARRAY_BUFFER && bound) stored.set(bound, data.slice());
      real(type, data, ...rest);
    };
    if (key === 'deleteBuffer') return (b: object | null) => { if (b) stored.delete(b); real(b); };
    if (key === 'getBufferSubData') return (_type: number, _at: number, out: Uint8Array) => {
      const data = bound && stored.get(bound);
      if (!data) throw new Error('read of a deleted buffer');
      expect(data.byteLength).toBe(out.byteLength);
      out.set(data); real();
    };
    return real;
  } });
  const canvas = { width: 0, height: 0, clientWidth: W, clientHeight: H } as HTMLCanvasElement;
  const renderer = initRenderer(canvas, gl, { now: () => 0 });
  const res = meshResources(await renderer.loadResources(null));
  const pal = mapPalette(res, NAMES, ['minecraft:plains']);
  const chunk = (scX: number, scZ: number, blocks: readonly (readonly [number, number, number, number?])[]) => {
    const sections = new Map<string, { s: Lod0Section; rows: [number, number][] }>();
    for (const [x, y, z, state = 1] of blocks) {
      const cx = x >> 4, cz = z >> 4, sy = y >> 4, key = `${cx}:${cz}:${sy}`;
      if (!sections.has(key)) sections.set(key, { rows: [], s: { localCx: cx, localCz: cz, sectionY: sy } as Lod0Section });
      sections.get(key)!.rows.push([((y & 15) * 16 + (z & 15)) * 16 + (x & 15), state]);
    }
    return meshLod0(scX, scZ, [...sections.values()].map(({ s, rows }) => {
      rows.sort((a, b) => a[0] - b[0]);
      return { ...s, positions: Uint16Array.from(rows, r => r[0]), states: Uint32Array.from(rows, r => r[1]),
        lights: new Uint8Array(rows.length), biomes: new Uint32Array(64) };
    }), pal, res, { skyDefault: 15 });
  };
  const grid = (lod: number, y: number): LodGrid => {
    const width = 64 >> lod, n = width * width;
    return { lod, width, heights: new Int32Array(n).fill(y), states: new Uint32Array(n).fill(1), biomes: new Uint32Array(n), lights: new Uint8Array(n).fill(0xf0) } as unknown as LodGrid;
  };
  return { fake, renderer, chunk, lod: (scX: number, scZ: number, lod: number, y: number) => meshLodGrid(scX, scZ, grid(lod, y), pal, res, { skyDefault: 15 }),
    macro: (mx: number, mz: number, y: number) => meshMacroLodN(2, 8, mx, mz, Array.from({ length: 64 }, () => grid(2, y)), pal, res, { skyDefault: 15 }) };
}
type Block = [number, number, number];
const slab = (y: number) => Array.from({ length: 4096 }, (_, i): Block => [i & 63, y, i >> 6]);
const settings = (extra: Partial<RenderSettings> = {}): RenderSettings =>
  ({ viewport: { width: W, height: H }, time: 6000, dimension: 'overworld', shadows: false, raining: false, quality: 'fast', ...extra });
function look(target: Vec3, distance: number, yaw = 0.6, pitch = -1): Camera {
  const c = new Camera();
  c.jumpTo(target, distance); c.yaw = yaw; c.pitch = pitch; c.settle();
  return c;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('ray against meshed blocks', () => {
  it('names the same block as a brute-force box test, at negative coordinates and far from the origin', async () => {
    const { chunk } = await setup();
    let seed = 7;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (const [scX, scZ] of [[0, 0], [-1, -3], [-400_000, 300_001]] as const) {
      const blocks = Array.from({ length: 400 }, (): Block => [Math.floor(rnd() * 24), Math.floor(rnd() * 24) - 40, Math.floor(rnd() * 24)]);
      const mesh = chunk(scX, scZ, [...new Map(blocks.map(b => [b.join(), b])).values()]);
      let hits = 0;
      for (let i = 0; i < 300; i++) {
        const o: Vec3 = [scX * 64 + rnd() * 120 - 48, rnd() * 60 + 5, scZ * 64 + rnd() * 120 - 48];
        const d = [scX * 64 + rnd() * 24 - o[0], rnd() * 24 - 40 - o[1], scZ * 64 + rnd() * 24 - o[2]] as Vec3;
        let best = Infinity, want: number[] | null = null;
        for (const [x, y, z] of blocks) {
          const min = [scX * 64 + x, y, scZ * 64 + z];
          let t0 = 0, t1 = Infinity;
          for (let a = 0; a < 3; a++) {
            const p = (min[a]! - o[a]!) / d[a]!, q = (min[a]! + 1 - o[a]!) / d[a]!;
            t0 = Math.max(t0, Math.min(p, q)); t1 = Math.min(t1, Math.max(p, q));
          }
          if (t0 < t1 && t0 < best) { best = t0; want = min; }
        }
        expect(floor(raycastMesh(mesh, { o, d, near: 0 }))).toEqual(want);
        if (want) hits++;
      }
      expect(hits).toBeGreaterThan(100);
    }
  });

  it('hits a water surface and never the inside of a block it starts in', async () => {
    const { chunk } = await setup();
    const sea = chunk(0, 0, [[5, 62, 5, 2]]);
    expect(floor(raycastMesh(sea, { o: [5.5, 100, 5.5], d: [0, -1, 0], near: 0 }))).toEqual([5, 62, 5]);
    const stone = chunk(0, 0, [[5, 62, 5]]);
    expect(raycastMesh(stone, { o: [5.5, 62.5, 5.5], d: [0, -1, 0], near: 0 })).toBeNull();
  });
});

describe('renderer.pick', () => {
  it('returns the block drawn under the pointer at every zoom, DPR and screen position, round-tripping project()', async () => {
    const { renderer, chunk } = await setup();
    const tower: Block[] = Array.from({ length: 20 }, (_, i) => [20, 65 + i, 30]);
    renderer.put('a', chunk(-1, -1, [...slab(64), ...tower]));
    for (const dpr of [1, 2, 3]) for (const quality of ['fast', 'ultra'] as const) for (const distance of [20, 90, 400]) {
      vi.stubGlobal('devicePixelRatio', dpr);
      renderer.draw(look([-44, 70, -34], distance), settings({ quality }), new Set(['a']));
      for (const p of [[-44 + 0.5, 85, -34 + 0.5], [-40.3, 65, -20.7], [-50.5, 65, -36.2]] as Vec3[]) {
        const [x, y] = renderer.project(p) ?? [NaN, NaN];
        if (!(x >= 0 && y >= 0 && x <= W && y <= H)) continue;
        const hit = renderer.pick(x, y);
        expect(hit?.kind).toBe('exact');
        const want = [Math.floor(p[0]), p[1] - 1, Math.floor(p[2])];
        // The pointer lies within float error of `p`; the tower may legitimately stand in front of ground points.
        if (hit!.point[1] >= 65 && p[1] === 65) expect(floor(hit!.point)!.filter((_, i) => i !== 1)).toEqual([-44, -34]);
        else expect(floor(hit!.point)).toEqual(want);
      }
    }
  });

  it('answers null for sky, holes, unseen meshes and before the first frame', async () => {
    const { renderer, chunk } = await setup();
    renderer.put('a', chunk(0, 0, slab(64)));
    expect(renderer.pick(W / 2, H / 2)).toBeNull();
    expect(renderer.ray(W / 2, H / 2)).toBeNull();
    const camera = look([32, 65, 32], 60, 0, -0.2);
    renderer.draw(camera, settings(), new Set(['a']));
    expect(floor(renderer.pick(W / 2, H / 2)?.point)?.[1]).toBe(64);
    expect(renderer.pick(W / 2, 2)).toBeNull(); // above the horizon
    renderer.draw(look([500, 65, 500], 60), settings(), new Set(['a']));
    expect(renderer.pick(W / 2, H / 2)).toBeNull(); // no terrain there, and never the camera's focus plane
    renderer.draw(camera, settings(), new Set());
    expect(renderer.pick(W / 2, H / 2)).toBeNull();
  });

  it('prefers displayed detail over the macro base it hides, and nearer terrain over farther', async () => {
    const { renderer, chunk, macro } = await setup();
    renderer.put('m', macro(0, 0, 80)); // coarse surface 15 blocks above the real one
    renderer.put('d', chunk(1, 1, slab(64)));
    renderer.draw(look([96, 65, 96], 100, 0, -1.4), settings(), new Set(['m', 'd']));
    const detail = renderer.pick(W / 2, H / 2)!;
    expect([detail.kind, Math.floor(detail.point[1])]).toEqual(['exact', 64]);
    renderer.draw(look([300.5, 81, 300.5], 100, 0, -1.4), settings(), new Set(['m', 'd']));
    const base = renderer.pick(W / 2, H / 2)!;
    expect([base.kind, ...floor(base.point)!]).toEqual(['lod', 300, 80, 300]);
  });

  it('reads live buffers when a mesh was swapped or removed since the last frame', async () => {
    const { renderer, chunk, lod } = await setup();
    renderer.put('a', lod(0, 0, 1, 70));
    renderer.draw(look([32, 65, 32], 80), settings(), new Set(['a']));
    expect(renderer.pick(W / 2, H / 2)?.kind).toBe('lod');
    renderer.put('a', chunk(0, 0, slab(64)));
    expect(renderer.pick(W / 2, H / 2)?.kind).toBe('exact');
    renderer.remove('a');
    expect(renderer.pick(W / 2, H / 2)).toBeNull();
  });

  it('marks the 2D map as flat, only where a tile is shown, and only when no terrain covers it', async () => {
    const { renderer, chunk } = await setup();
    renderer.put('a', chunk(0, 0, slab(100)));
    renderer.putOverview('t', {} as TexImageSource, -1024, -1024, 2048);
    const overview = { keys: ['t', 'gone'], y: 64 }, camera = look([32, 64, 32], 400, 0, -1.55);
    renderer.draw(camera, settings({ overview }), new Set(['a']));
    expect(renderer.pick(W / 2, H / 2)?.kind).toBe('exact');
    renderer.draw(camera, settings({ overview, terrainAlpha: 0 }), new Set(['a']));
    const flat = renderer.pick(W / 2, H / 2)!;
    expect(flat.kind).toBe('flat');
    expect(flat.point[0]).toBeCloseTo(32, 3);
    expect(flat.point[2]).toBeCloseTo(32, 3);
    renderer.draw(look([5000, 64, 5000], 400), settings({ overview, terrainAlpha: 0 }), new Set());
    expect(renderer.pick(W / 2, H / 2)).toBeNull();
  });

  it('reads vertices back only for a click, front to back, and stops at the first hit', async () => {
    const { fake, renderer, chunk } = await setup();
    const keys = new Set<string>();
    for (let i = 0; i < 12; i++) { renderer.put(`c${i}`, chunk(0, -i, slab(64))); keys.add(`c${i}`); }
    renderer.draw(look([32, 65, 32], 60, 0, -0.6), settings(), keys);
    expect(fake.count('getBufferSubData')).toBe(0);
    expect(renderer.pick(W / 2, H / 2)?.kind).toBe('exact');
    expect(fake.count('getBufferSubData')).toBeLessThanOrEqual(2);
  });
});

describe('exactSurface', () => {
  const ray: Ray = { o: [-10, 200, -20.5], d: [0, -1, -0.05], near: 0.5 };
  const hit = (kind: SurfaceHit['kind'], point: Vec3): SurfaceHit => ({ kind, point, ray });

  it('settles far-field and flat hits on the real blocks of that superchunk, not on the drawn height', async () => {
    const { chunk } = await setup();
    const mesh = chunk(-1, -1, [...slab(40), [54, 41, 37], [54, 42, 37]]);
    const load = vi.fn(async () => mesh as MeshResult | null);
    // Along the view ray: z = -20.5 - 0.05 * 159 = -28.45 at the ground.
    expect(floor(await exactSurface(hit('lod', [-10, 71.9, -27]), load))).toEqual([-10, 40, -29]);
    expect(load).toHaveBeenLastCalledWith(-1, -1);
    // The flat map: the column under the picture, whatever the view ray would meet.
    expect(floor(await exactSurface(hit('flat', [-9.4, 64, -26.6]), load))).toEqual([-10, 42, -27]);
    expect(await exactSurface(hit('exact', [1.5, 2.5, 3.5]), async () => { throw new Error('not needed'); })).toEqual([1.5, 2.5, 3.5]);
  });

  it('follows the view ray into the next superchunks when the real surface lies lower, else reports no hit', async () => {
    const { chunk } = await setup();
    // Drawn cell at y = 70; the ground is at 40, where the same ray arrives 60 blocks further on.
    const low: SurfaceHit = { kind: 'lod', point: [50.5, 69.9, 10.2], ray: { o: [-49.5, 120, 10.2], d: [1, -0.5, 0], near: 0 } };
    const asked: string[] = [];
    const ground = async (scX: number, scZ: number) => { asked.push(`${scX}:${scZ}`); return chunk(scX, scZ, slab(40)); };
    expect(floor(await exactSurface(low, ground))).toEqual([108, 40, 10]);
    expect(asked).toEqual(['0:0', '1:0']);
    // The very same view, but nothing there: never the column under the drawn cell.
    expect(await exactSurface(low, async scX => scX === 0 ? chunk(0, 0, slab(40)) : null)).toBeNull();
    const grazing: SurfaceHit = { kind: 'lod', point: [10.2, 70, -10.2], ray: { o: [500, 71, -10], d: [-1, -0.001, -0.3], near: 0 } };
    asked.length = 0;
    expect(await exactSurface(grazing, ground)).toBeNull();
    expect(asked).toHaveLength(5);
    const down: SurfaceHit = { kind: 'lod', point: [10.2, 70, 10.2], ray: { o: [10.2, 200, 10.2], d: [0, -1, 0], near: 0 } };
    expect(await exactSurface(down, async () => chunk(0, 0, [[50, 40, 50]]))).toBeNull();
  });
});
