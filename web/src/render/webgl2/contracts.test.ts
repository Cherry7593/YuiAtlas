import { describe, expect, it } from 'vitest';
import type { BakedJson } from '../../resources/baked';
import { transformPoint, type Vec3 } from '../math';
import { atmosphere, shadowMatrix } from './lighting';
import { allocateMaterials, averageRGB } from './materials';

describe('WebGL2 material and lighting contracts', () => {
  it('averages straight RGB by coverage, ignoring fully transparent pixels', () => {
    expect(averageRGB(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 85, 0, 0, 255, 0]))).toBe(0xbf3f00);
    expect(averageRGB(new Uint8Array(4))).toBe(0);
  });

  it('preserves global texture IDs across native-sized array pages with a small layer limit', () => {
    const storage: number[][] = [];
    const noop = () => {};
    const gl = {
      MAX_ARRAY_TEXTURE_LAYERS: 1, MAX_TEXTURE_SIZE: 2,
      getExtension: () => null,
      getParameter: (k: number) => k === 1 ? 2 : 1024,
      createTexture: () => ({}), deleteTexture: noop, bindTexture: noop,
      texStorage3D: (_t: number, _levels: number, _fmt: number, w: number, h: number, d: number) => storage.push([w, h, d]),
      texParameteri: noop, texSubImage3D: noop, texImage2D: noop,
    } as unknown as WebGL2RenderingContext;
    const sprite = { png: 0, w: 16, h: 16, present: true };
    const json: BakedJson = { format: 'yuiatlas-baked-v1', pngs: [], blocks: {}, quads: [], textures: { a: sprite, b: sprite, c: { ...sprite, w: 32 }, 'minecraft:colormap/grass': sprite } };
    const m = allocateMaterials(gl, json);
    expect(m.resources.layerIds).toEqual(['yuiatlas:white', 'a', 'b', 'c']);
    expect(storage).toEqual([[16, 16, 2], [16, 16, 1], [32, 16, 1]]);
    expect([...m.pageOf]).toEqual([0, 0, 1, 2]);
    expect([...m.sliceOf]).toEqual([0, 1, 0, 0]);
    m.dispose();
  });

  it('keeps the shadow of a fixed world point still through sub-texel pans at the world border', () => {
    const x = 30_000_000, sun: Vec3 = [0, 1, 0];
    const project = (shift: number) => transformPoint(shadowMatrix([x + shift, 100, 0], [x + shift, 64, 0], sun), [10 - shift, -36, 12]);
    const before = project(0), after = project(0.01);
    expect(before[0]).toBeCloseTo(after[0], 6);
    expect(before[1]).toBeCloseTo(after[1], 6);
  });

  it('uses game ticks for day/night and no sun shadows in skyless dimensions', () => {
    expect(atmosphere(6000, 'overworld', false).castsShadow).toBe(true);
    expect(atmosphere(18000, 'overworld', false).night).toBe(1);
    for (const d of ['nether', 'end']) expect(atmosphere(6000, d, false).castsShadow).toBe(false);
  });
});
