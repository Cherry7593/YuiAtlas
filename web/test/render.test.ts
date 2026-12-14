import { describe, expect, it, vi } from 'vitest';
import { decodeVertex, emptyMesh, FLAG_TILE, FLAG_WATER, QUAD_BYTES, VERTEX_BYTES, VertexWriter, type MeshResult } from '../src/mesh/vertex';
import { Camera } from '../src/render/camera';
import { FramePacer } from '../src/render/adaptive';
import {
  DETAIL_FADE_IN_MS, DETAIL_FADE_OUT_MS, initRenderer, MACRO_CROSSFADE_MS, MACRO_FADE_IN_MS,
  SHADOW_CASTER_THROTTLE_MS, type RenderSettings,
} from '../src/render/renderer';
import { Geometry } from '../src/render/webgl2/geometry';
import { allocateMaterials, animator, mipChain, type Animation } from '../src/render/webgl2/materials';
import { AFFINE_TOP, type BakedJson } from '../src/resources/baked';
import { fakeGl } from './fakeGl';

const WATER = 'minecraft:block/water_still';
const ICE = 'minecraft:block/ice';
const GLASS = 'minecraft:block/red_stained_glass';
const BIG = 'fixture:big_glass';

function pack(extra: Record<string, { w: number; h: number }> = {}): BakedJson {
  const t = (w = 16, h = 16) => ({ png: 0, w, h, present: true });
  const textures: BakedJson['textures'] = {
    [WATER]: { ...t(), anim: { order: [0, 1, 2, 3], times: [2, 2, 2, 2], interp: false } },
    [ICE]: t(), [GLASS]: t(),
  };
  for (const [id, s] of Object.entries(extra)) textures[id] = t(s.w, s.h);
  return { format: 'yuiatlas-baked-v1', pngs: [], blocks: {}, quads: [], textures };
}

/** A translucent superchunk with `n` alternating water / ice / glass quads scattered over 64×64. */
function translucentMesh(layers: number[], n: number): MeshResult {
  const w = new VertexWriter(n * 4);
  for (let q = 0; q < n; q++) {
    const x = (q * 7) % 64, z = (q * 13) % 64, y = 62 + (q % 5);
    const v = w.beginQuad();
    const corners = [[0, 0], [0, 1], [1, 1], [1, 0]];
    corners.forEach(([dx, dz], k) => w.vertex(v + k, x + dx!, y + 0.875, z + dz!, dx!, dz!, AFFINE_TOP,
      layers[q % layers.length]!, 0x3f76e4, 255, 255, 0, FLAG_TILE | FLAG_WATER | 1, 0));
  }
  const m = emptyMesh(0, 0, 0);
  m.translucent = { vertices: w.take(), quads: w.quads };
  m.minY = 62; m.maxY = 67;
  return m;
}

describe('compact vertex format', () => {
  it('packs a vertex into at most 20 bytes (was 36) without losing model precision', () => {
    expect(VERTEX_BYTES).toBeLessThanOrEqual(20);
    expect(QUAD_BYTES).toBe(VERTEX_BYTES * 4);
    const w = new VertexWriter(4);
    const v = w.beginQuad();
    // 1/16-pixel model coordinates, a 1/256 overlay offset, deep and high Y, direct uv and emission
    const pts = [[0.0625, -63.99609375, 63.9375], [-1.5, 319.875, 65.25], [8.125, 2031.5, 0.00390625], [64, -2032, 0]];
    pts.forEach(([x, y, z], k) => w.vertex(v + k, x!, y!, z!, 0.1875 * k, 1 - 0.0625 * k, -1, 1041, 0x123456, 209, 136, 51, 5, 5 * 17));
    const view = new DataView(w.take());
    pts.forEach(([x, y, z], k) => {
      const d = decodeVertex(view, k * VERTEX_BYTES);
      expect([d.x, d.y, d.z]).toEqual([x, y, z]);
      expect([d.u, d.v]).toEqual([0.1875 * k, 1 - 0.0625 * k]);
      expect(d).toMatchObject({ layer: 1041, rgb: 0x123456, ao: 209, sky: 136, block: 51, flags: 5, emission: 85, affine: -1 });
    });
  });

  it('rebases tiled (s, t) per quad by whole blocks and keeps the affine id', () => {
    const w = new VertexWriter(4);
    const v = w.beginQuad();
    [[30, 300], [30 + 64, 300], [30 + 64, 300.875], [30, 300.875]].forEach(([s, t], k) =>
      w.vertex(v + k, 0, 0, 0, s!, t!, 7, 1, 0, 255, 0, 0, FLAG_TILE, 0));
    const view = new DataView(w.take());
    const st = [0, 1, 2, 3].map(k => { const d = decodeVertex(view, k * VERTEX_BYTES); return [d.u, d.v, d.affine]; });
    expect(st).toEqual([[0, 0, 7], [64, 0, 7], [64, 0.875, 7], [0, 0.875, 7]]);
  });
});

describe('texture pages and animation', () => {
  it('keeps animated and static 16×16 textures in one array page', () => {
    const { gl } = fakeGl();
    const m = allocateMaterials(gl, pack());
    const layer = (id: string) => m.resources.layerIds.indexOf(id);
    expect(m.pages).toHaveLength(1);
    expect(new Set([WATER, ICE, GLASS].map(id => m.pageOf[layer(id)]))).toEqual(new Set([0]));
  });

  it('precomputes a 5-level 16×16 mip chain (1364 bytes)', () => {
    const chain = mipChain(new Uint8Array(16 * 16 * 4).fill(200), 16, 16);
    expect(chain.map(l => l.length)).toEqual([1024, 256, 64, 16, 4]);
    expect(chain.reduce((n, l) => n + l.length, 0)).toBe(1364);
    expect(chain[4]![0]).toBe(200);
  });

  it('plays animations with texSubImage3D only: generateMipmap is never called while rendering', () => {
    const fake = fakeGl();
    const m = allocateMaterials(fake.gl, pack());
    const frames = [0, 64, 128, 255].map(v => mipChain(new Uint8Array(16 * 16 * 4).fill(v), 16, 16));
    const anims: Animation[] = [
      { page: 0, slice: 1, frames, ends: [2, 4, 6, 8], order: [0, 1, 2, 3], blend: null, displayed: -1 },
      { page: 0, slice: 2, frames, ends: [3, 6, 9, 12], order: [0, 1, 2, 3], blend: frames[0]!.map(l => new Uint8Array(l.length)), displayed: -1 },
    ];
    m.animate = animator(fake.gl, m.pages, anims);
    fake.reset();
    for (let tick = 0; tick < 40; tick++) m.animate(tick);
    expect(fake.count('generateMipmap')).toBe(0);
    const uploads = fake.calls.filter(c => c.name === 'texSubImage3D');
    expect(uploads.length).toBeGreaterThan(0);
    expect(new Set(uploads.map(c => c.args[1]))).toEqual(new Set([0, 1, 2, 3, 4])); // every mip level, from the CPU
    fake.reset();
    m.animate(39); // same tick: nothing to do
    expect(fake.calls).toHaveLength(0);
  });
});

describe('translucent draw call ceiling', () => {
  it('draws thousands of alternating water / ice / glass quads with at most 2 runs per superchunk', () => {
    const { gl } = fakeGl();
    const m = allocateMaterials(gl, pack());
    const layers = [WATER, ICE, GLASS].map(id => m.resources.layerIds.indexOf(id));
    m.animated[layers[0]!] = 1;
    expect(new Geometry(gl).upload(translucentMesh(layers.slice(1), 4), m).animated).toBe(false);
    const chunk = new Geometry(gl).upload(translucentMesh(layers, 3000), m);
    expect(chunk.animated).toBe(true);
    const l = chunk.layers[2]!;
    for (const f of [[0, -0.7, -0.7], [0.7, -0.7, 0], [-0.3, -0.9, 0.3]] as const) {
      l.sort!([...f]);
      expect(l.runs.length).toBeLessThanOrEqual(2);
      expect(l.runs.reduce((n, r) => n + r.count, 0)).toBe(3000);
    }
    expect(l.runs).toHaveLength(1);
  });

  it('buckets quads by page when a translucent layer really spans two texture sizes', () => {
    const { gl } = fakeGl();
    const m = allocateMaterials(gl, pack({ [BIG]: { w: 32, h: 32 } }));
    expect(m.pages).toHaveLength(2);
    const layers = [WATER, BIG].map(id => m.resources.layerIds.indexOf(id));
    const chunk = new Geometry(gl).upload(translucentMesh(layers, 2000), m);
    const l = chunk.layers[2]!;
    l.sort!([0, -0.6, -0.8]);
    expect(l.runs).toHaveLength(2);
    expect(l.runs.map(r => r.count)).toEqual([1000, 1000]);
  });
});

describe('renderer frame costs', () => {
  function chunkMesh(x: number, z: number): MeshResult {
    const w = new VertexWriter(16);
    for (let q = 0; q < 4; q++) {
      const v = w.beginQuad();
      [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], k) => w.vertex(v + k, a!, 63 + q, b!, a!, b!, AFFINE_TOP, 0, 0xffffff, 255, 255, 0, FLAG_TILE | 1, 0));
    }
    const mesh = emptyMesh(x, z, 0);
    mesh.solid = { vertices: w.take(), quads: w.quads };
    mesh.minY = 63; mesh.maxY = 67;
    return mesh;
  }
  function scene() {
    const fake = fakeGl();
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    let now = 1000;
    const r = initRenderer(canvas, fake.gl, { now: () => now });
    const visible = new Set<string>();
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      r.put(`${x}:${z}`, chunkMesh(x, z));
      visible.add(`${x}:${z}`);
    }
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 120);
    /** A newly streamed superchunk next to the scene. */
    const stream = (x: number, z: number) => { r.put(`${x}:${z}`, chunkMesh(x, z)); visible.add(`${x}:${z}`); };
    return { fake, r, visible, camera, canvas, stream, tick: (ms: number) => { now += ms; } };
  }
  const noon: RenderSettings = { time: 6000, dimension: 'overworld', shadows: true, raining: false, quality: 'fancy' };

  it('restores sharpness and repays motion shadow debt in one frame, even within one anchor cell', () => {
    const { r, visible, camera, canvas, tick } = scene();
    const pacer = new FramePacer();
    const { resolution } = pacer;
    const settings = { ...noon, moving: false, renderScale: 1 };
    r.draw(camera, settings, visible);
    tick(1000);
    r.draw(camera, settings, visible);
    const frame = (now: number, motion: boolean) => {
      if (!pacer.shouldDraw(now, {
        drawable: true, motion, resized: false, alpha: 1, loading: r.needsDraw, animated: r.animated, focused: true, powerSave: false,
      })) return false;
      settings.moving = resolution.moving;
      settings.renderScale = resolution.scale(1);
      r.draw(camera, settings, visible);
      return true;
    };
    for (let i = 0; i < 5; i++) {
      camera.jumpTo([32 + i, 64, 32], 120);
      expect(frame(i * 10, true)).toBe(true);
      expect(canvas.width).toBe(600);
      expect(r.stats.shadowPasses).toBe(1);
    }
    expect(frame(179, false)).toBe(false);
    expect(frame(180, false)).toBe(true);
    expect(canvas.width).toBe(800);
    expect(r.stats.shadowPasses).toBe(2);
    expect(r.needsDraw).toBe(false);
    expect(frame(500, false)).toBe(false);
    r.draw(camera, settings, visible);
    expect(r.stats.shadowPasses).toBe(2);
  });

  it('keeps the old map across anchor cells but refreshes beyond 40% of shadow coverage', () => {
    const { r, visible, camera } = scene();
    const moving = { ...noon, moving: true };
    r.draw(camera, moving, visible);
    expect(r.stats.shadowPasses).toBe(1);
    camera.jumpTo([96, 64, 32], 120);
    r.draw(camera, moving, visible);
    expect(r.stats.shadowPasses).toBe(1);
    camera.jumpTo([97, 64, 32], 120);
    r.draw(camera, moving, visible);
    expect(r.stats.shadowPasses).toBe(2);
  });

  it('only requests texture ticks for animated meshes in the 3D frustum', () => {
    const upload = vi.spyOn(Geometry.prototype, 'upload');
    try {
      const { r, visible, camera, tick } = scene();
      for (const result of upload.mock.results) result.value.animated = true;
      for (let i = 0; i < 10; i++) {
        tick(200);
        r.draw(camera, noon, visible);
        expect(r.animated).toBe(true);
      }
      expect(r.stats.shadowPasses).toBe(1);
      r.draw(camera, { ...noon, terrainAlpha: 0 }, visible);
      expect(r.animated).toBe(false);
      camera.jumpTo([30000, 64, 30000], 120);
      r.draw(camera, noon, visible);
      expect(r.animated).toBe(false);
    } finally { upload.mockRestore(); }
  });

  it('keeps a deferred shadow update alive after removing a settled caster', () => {
    const { r, visible, camera, tick } = scene();
    r.draw(camera, noon, visible);
    tick(1000);
    const afternoon = { ...noon, time: 7000 };
    r.draw(camera, afternoon, visible);
    expect(r.needsDraw).toBe(false);
    r.remove('0:0');
    visible.delete('0:0');
    r.draw(camera, afternoon, visible);
    expect(r.needsDraw).toBe(true);
    tick(SHADOW_CASTER_THROTTLE_MS);
    r.draw(camera, afternoon, visible);
    expect(r.stats.shadowPasses).toBe(3);
    expect(r.needsDraw).toBe(false);
  });

  it('renders the shadow map once for ten still frames and reuses it', () => {
    const { r, visible, camera } = scene();
    for (let i = 0; i < 10; i++) r.draw(camera, noon, visible);
    expect(r.animated).toBe(false);
    expect(r.stats.shadowPasses).toBe(1);
    expect(r.stats.shadowDrawCalls).toBe(0);
    expect(r.stats.drawCalls).toBeGreaterThan(0);
    expect(r.stats.triangles).toBe(9 * 4 * 2);
  });

  it('re-renders shadows only when the anchor moves, the sun turns or the casters change', () => {
    const { r, visible, camera, tick } = scene();
    r.draw(camera, noon, visible);
    camera.jumpTo([35, 64, 30], 120); // inside the same 16-block anchor cell
    r.draw(camera, noon, visible);
    expect(r.stats.shadowPasses).toBe(1);
    camera.jumpTo([32 + 48, 64, 32], 120);
    r.draw(camera, noon, visible);
    expect(r.stats.shadowPasses).toBe(2);
    r.draw(camera, { ...noon, time: 7000 }, visible);
    expect(r.stats.shadowPasses).toBe(3);
    r.remove('1:1');
    r.draw(camera, { ...noon, time: 7000 }, visible);
    expect(r.stats.shadowPasses).toBe(3); // caster-only change: throttled
    tick(SHADOW_CASTER_THROTTLE_MS);
    r.draw(camera, { ...noon, time: 7000 }, visible);
    expect(r.stats.shadowPasses).toBe(4);
    r.draw(camera, { ...noon, time: 7000, quality: 'fast' }, visible);
    expect(r.stats.shadowPasses).toBe(4);
    expect(r.stats.shadowDrawCalls).toBe(0);
  });

  it('throttles caster-only shadow redraws during a streaming burst to one per 150 ms', () => {
    const { r, visible, camera, stream, tick } = scene();
    r.draw(camera, noon, visible);
    expect(r.stats.shadowPasses).toBe(1); // no valid map yet: drawn at once
    // LOD0 burst: a new caster every 16 ms frame, sun and anchor unchanged
    const burst = [[2, -2], [2, -1], [2, 0], [2, 1], [2, 2], [-2, -1], [-2, 0], [-2, 1]] as const;
    for (const [x, z] of burst) {
      tick(16);
      stream(x, z);
      r.draw(camera, noon, visible);
    }
    // 8 frames × 16 ms = 128 ms < 150 ms: the cached map is reused throughout
    expect(r.stats.shadowPasses).toBe(1);
    tick(22); // 150 ms since the last pass: the pending caster change is applied
    r.draw(camera, noon, visible);
    expect(r.stats.shadowPasses).toBe(2);
    expect(r.stats.shadowDrawCalls).toBe(9 + 8);
    // nothing changed since: still frames reuse it, however much time passes
    tick(1000);
    r.draw(camera, noon, visible);
    expect(r.stats.shadowPasses).toBe(2);
    expect(SHADOW_CASTER_THROTTLE_MS).toBe(150);
  });

  it('still re-renders at once when the sun turns or the anchor moves in the middle of a burst', () => {
    const { r, visible, camera, stream, tick } = scene();
    r.draw(camera, noon, visible);
    tick(16);
    stream(2, 0);
    r.draw(camera, { ...noon, time: 7000 }, visible); // sun turned + new caster: immediate
    expect(r.stats.shadowPasses).toBe(2);
    tick(16);
    stream(2, 1);
    camera.jumpTo([32 + 48, 64, 32], 120); // anchor moved + new caster: immediate
    r.draw(camera, { ...noon, time: 7000 }, visible);
    expect(r.stats.shadowPasses).toBe(3);
    tick(16);
    stream(2, -1);
    r.draw(camera, { ...noon, time: 7000 }, visible); // caster-only again: throttled
    expect(r.stats.shadowPasses).toBe(3);
    // a lost map (resource reload drops every chunk) is never throttled
    r.remove('2:-1');
    tick(1);
    r.draw(camera, { ...noon, time: 7000, quality: 'fast' }, visible); // shadows off invalidates the map
    r.draw(camera, { ...noon, time: 7000 }, visible);
    expect(r.stats.shadowPasses).toBe(4);
  });

  it('draws solid shadow casters with one textureless call per superchunk', () => {
    const { fake, r, visible, camera } = scene();
    fake.reset();
    r.draw(camera, noon, visible);
    expect(r.stats.shadowDrawCalls).toBe(9);
    // shadow casters never bind an array texture: the only array binds belong to the main passes
    const binds = fake.calls.filter(c => c.name === 'bindTexture' && c.args[0] === (fake.gl as unknown as Record<string, number>).TEXTURE_2D_ARRAY);
    expect(binds.length).toBeLessThanOrEqual(2);
  });

  it('keeps far LODs out of the shadow pass', () => {
    const { r, visible, camera } = scene();
    const w = new VertexWriter(4);
    const v = w.beginQuad();
    [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], k) => w.vertex(v + k, a!, 64, b!, 0, 0, -1, 0, 0xffffff, 255, 255, 0, 1, 0));
    const far = emptyMesh(0, 0, 3);
    far.solid = { vertices: w.take(), quads: 1 };
    far.minY = 64; far.maxY = 64;
    r.put('0:0', far);
    r.draw(camera, noon, visible);
    expect(r.stats.shadowDrawCalls).toBe(8);
  });

  it('skips small-angle translucent re-sorts and respects the per-frame rotation sort budget', () => {
    const fake = fakeGl();
    const m = allocateMaterials(fake.gl, pack());
    const layers = [WATER, ICE].map(id => m.resources.layerIds.indexOf(id));
    const chunk = new Geometry(fake.gl).upload(translucentMesh(layers, 200), m);
    const l = chunk.layers[2]!;
    fake.reset();
    // First sort always runs even when budget.left === 0
    l.sort!([0, -0.7071, -0.7071], { left: 0 });
    const afterFirst = fake.count('bufferData') + fake.count('bufferSubData');
    expect(afterFirst).toBe(1);
    // Tiny ~2° rotation stays under threshold: zero GPU upload
    l.sort!([0.03, -0.7068, -0.7068], { left: 3 });
    expect(fake.count('bufferData') + fake.count('bufferSubData')).toBe(1);
    // Large rotation with exhausted budget defers cleanly
    l.sort!([0.7071, -0.7071, 0], { left: 0 });
    expect(fake.count('bufferData') + fake.count('bufferSubData')).toBe(1);
    // Large rotation with budget consumes exactly 1 slot and uploads once
    const budget = { left: 2 };
    l.sort!([0.7071, -0.7071, 0], budget);
    expect(budget.left).toBe(1);
    expect(fake.count('bufferData') + fake.count('bufferSubData')).toBe(2);
  });
});

describe('bidirectional LOD crossfade and macro fog emergence', () => {
  const noon: RenderSettings = { time: 6000, dimension: 'overworld', shadows: false, raining: false, quality: 'fancy' };

  function solidMesh(scX: number, scZ: number, lod: number, unitScale = 1): MeshResult {
    const w = new VertexWriter(4);
    const v = w.beginQuad();
    [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], k) =>
      w.vertex(v + k, a!, 64, b!, 0, 0, -1, 0, 0xffffff, 255, 255, 0, 1, 0));
    const m = emptyMesh(scX, scZ, lod);
    m.solid = { vertices: w.take(), quads: 1 };
    m.minY = 64; m.maxY = 64;
    if (unitScale !== 1) m.unitScale = unitScale;
    return m;
  }

  function setup() {
    const fake = fakeGl();
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    let now = 1000;
    const r = initRenderer(canvas, fake.gl, { now: () => now });
    const visible = new Set<string>();
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 120);
    const fadeSteps = () => fake.calls
      .filter(c => c.name === 'uniform2i' && (c.args[0] as { name: string }).name === 'uFadeSteps')
      .map(c => [c.args[1], c.args[2]] as [number, number]);
    const fogEmerges = () => fake.calls
      .filter(c => c.name === 'uniform1f' && (c.args[0] as { name: string }).name === 'uFogEmerge')
      .map(c => c.args[1] as number);
    const maskStepsAt = (scX: number, scZ: number) => {
      const e = camera.eye();
      const mox = Math.floor(e[0] / 64) - 16, moz = Math.floor(e[2] / 64) - 16;
      const mx = scX - mox, mz = scZ - moz;
      const maskCall = fake.calls.find(c => c.name === 'uniform1uiv');
      const fadeCall = fake.calls.find(c => c.name === 'uniform4uiv');
      if (!maskCall || !fadeCall) return 0;
      const mask = maskCall.args[1] as Uint32Array;
      const fm = fadeCall.args[1] as Uint32Array;
      if (((mask[mz]! >>> mx) & 1) === 0) return 0;
      return ((fm[mz * 4 + (mx >> 3)]! >>> ((mx & 7) * 4)) & 15) + 1;
    };
    return { fake, r, visible, camera, tick: (ms: number) => { now += ms; }, fadeSteps, fogEmerges, maskStepsAt };
  }

  it('crossfades detail in and out complementarily against the macro mask, and reverses smoothly mid-fade', () => {
    const { fake, r, visible, camera, tick, fadeSteps, fogEmerges, maskStepsAt } = setup();
    r.put('m', solidMesh(0, 0, 2, 8));
    visible.add('m');
    r.draw(camera, noon, visible);
    tick(MACRO_FADE_IN_MS + 10);
    r.draw(camera, noon, visible); // macro is now fully steady

    // Detail enters over macro: pure complementary crossfade (no fog-emerge tint).
    r.put('d', solidMesh(0, 0, 0, 1));
    visible.add('d');
    fake.reset();
    r.draw(camera, noon, visible);
    const startStep = fadeSteps()[0]![1];
    expect(startStep).toBe(1);
    expect(maskStepsAt(0, 0)).toBe(1);
    expect(fogEmerges()[0]).toBe(1);

    // Halfway through DETAIL_FADE_IN_MS: detail and macro mask share the exact same mid step.
    tick(DETAIL_FADE_IN_MS / 2);
    fake.reset();
    r.draw(camera, noon, visible);
    const midIn = fadeSteps()[0]![1];
    expect(midIn).toBeGreaterThan(4);
    expect(midIn).toBeLessThan(14);
    expect(maskStepsAt(0, 0)).toBe(midIn);

    // Finish fade-in: detail reaches steady [0, 16) and mask reaches 16.
    tick(DETAIL_FADE_IN_MS);
    fake.reset();
    r.draw(camera, noon, visible);
    expect(fadeSteps()[0]).toEqual([0, 16]);
    expect(maskStepsAt(0, 0)).toBe(16);

    // Detail leaves visible (stays GPU-resident): keeps drawing while dissolving out over DETAIL_FADE_OUT_MS.
    visible.delete('d');
    r.draw(camera, noon, visible); // frame 0 of fade-out
    tick(DETAIL_FADE_OUT_MS / 2);
    fake.reset();
    r.draw(camera, noon, visible);
    const midOut = fadeSteps()[0]![1];
    expect(midOut).toBeGreaterThan(4);
    expect(midOut).toBeLessThan(12);
    expect(maskStepsAt(0, 0)).toBe(midOut);
    expect(r.stats.chunks).toBe(2); // retiring detail + macro

    // Re-enter mid-fade: reverses from current progress instead of snapping back to step 1.
    visible.add('d');
    r.draw(camera, noon, visible);
    tick(20);
    fake.reset();
    r.draw(camera, noon, visible);
    expect(fadeSteps()[0]![1]).toBeGreaterThan(midOut);

    // Complete fade-in, then fade all the way out cleanly.
    tick(DETAIL_FADE_IN_MS);
    r.draw(camera, noon, visible);
    visible.delete('d');
    r.draw(camera, noon, visible);
    tick(DETAIL_FADE_OUT_MS + 10);
    fake.reset();
    r.draw(camera, noon, visible);
    expect(r.stats.chunks).toBe(1); // macro only
    expect(maskStepsAt(0, 0)).toBe(0);
  });

  it('emerges fresh macro tiles from horizon mist and clears to steady state', () => {
    const { fake, r, visible, camera, tick, fadeSteps, fogEmerges } = setup();
    r.put('m', solidMesh(0, 0, 2, 8));
    visible.add('m');
    fake.reset();
    r.draw(camera, noon, visible);
    expect(fadeSteps()[0]).toEqual([0, 1]);
    expect(fogEmerges()[0]).toBeLessThan(0.1);

    tick(MACRO_FADE_IN_MS / 2);
    fake.reset();
    r.draw(camera, noon, visible);
    expect(fadeSteps()[0]![1]).toBeGreaterThan(4);
    expect(fogEmerges()[0]).toBeGreaterThan(0.3);
    expect(fogEmerges()[0]).toBeLessThan(0.8);

    tick(MACRO_FADE_IN_MS);
    fake.reset();
    r.draw(camera, noon, visible);
    expect(fadeSteps()[0]).toEqual([0, 16]);
    expect(fogEmerges()[0]).toBe(1);
  });

  it('releases a retiring mesh after ascending to a 2D-only view without drawing terrain', () => {
    const { fake, r, visible, camera, tick } = setup();
    r.put('m8:0:0', solidMesh(0, 0, 2, 8));
    visible.add('m8:0:0');
    r.draw(camera, noon, visible);
    r.put('m8:0:0', solidMesh(0, 0, 1, 8));
    const high = { ...noon, terrainAlpha: 0 };
    fake.reset();
    r.draw(camera, high, visible);
    tick(MACRO_CROSSFADE_MS + 1);
    r.draw(camera, high, visible);
    r.draw(camera, high, visible);
    expect(fake.count('deleteVertexArray')).toBe(1);
    expect(fake.count('drawElements')).toBe(0);
    expect(r.stats.chunks).toBe(0);
    r.draw(camera, noon, visible);
    expect(r.stats.chunks).toBe(1);
    r.dispose();
  });

  it('crossfades same-key macro LOD upgrades complementarily without fog tint and frees the retiring mesh', () => {
    const { fake, r, visible, camera, tick, fadeSteps, fogEmerges } = setup();
    r.put('m8:0:0', solidMesh(0, 0, 2, 8));
    visible.add('m8:0:0');
    r.draw(camera, noon, visible);
    tick(MACRO_FADE_IN_MS + 10);
    r.draw(camera, noon, visible);

    // Upgrade LOD2 -> LOD1 in place on the same key while visible.
    r.put('m8:0:0', solidMesh(0, 0, 1, 8));
    r.draw(camera, noon, visible); // starts paired crossfade
    tick(MACRO_CROSSFADE_MS / 2);
    fake.reset();
    r.draw(camera, noon, visible);
    const steps = fadeSteps();
    expect(steps).toHaveLength(2);
    // Replacement owns [0, s) and retiring old LOD owns [s, 16) — exact partition with zero overlap.
    expect(steps[0]![0]).toBe(0);
    expect(steps[1]![1]).toBe(16);
    expect(steps[0]![1]).toBe(steps[1]![0]);
    expect(steps[0]![1]).toBeGreaterThan(4);
    expect(steps[0]![1]).toBeLessThan(12);
    expect(fogEmerges().every(v => v === 1)).toBe(true);
    expect(fake.count('deleteVertexArray')).toBe(0);

    // Once crossfade ends, retiring mesh GPU buffers are freed immediately.
    tick(MACRO_CROSSFADE_MS);
    fake.reset();
    r.draw(camera, noon, visible);
    expect(fake.count('deleteVertexArray')).toBe(1);
    expect(r.stats.macroChunks).toBe(1);
    expect(fadeSteps()).toEqual([[0, 16]]);
  });

  it('crossfades span-16 to span-8 macro swaps without fog flash and cancels cleanly on remove()', () => {
    const { fake, r, visible, camera, tick, fadeSteps, fogEmerges } = setup();
    r.put('m16:0:0', solidMesh(0, 0, 4, 16));
    visible.add('m16:0:0');
    r.draw(camera, noon, visible);
    tick(MACRO_FADE_IN_MS + 10);
    r.draw(camera, noon, visible);

    // Atomic swap from span-16 parent to span-8 child covering the same footprint.
    r.put('m8:0:0', solidMesh(0, 0, 2, 8));
    visible.delete('m16:0:0');
    visible.add('m8:0:0');
    r.draw(camera, noon, visible); // starts paired crossfade
    tick(MACRO_CROSSFADE_MS / 2);
    fake.reset();
    r.draw(camera, noon, visible);
    const steps = fadeSteps();
    expect(steps).toHaveLength(2);
    expect(steps[0]![0]).toBe(0);
    expect(steps[1]![1]).toBe(16);
    expect(steps[0]![1]).toBe(steps[1]![0]);
    expect(steps[0]![1]).toBeGreaterThan(4);
    expect(steps[0]![1]).toBeLessThan(12);
    expect(fogEmerges().every(v => v === 1)).toBe(true);

    // Explicit remove() cancels fading immediately and releases GPU buffers.
    fake.reset();
    r.remove('m16:0:0');
    r.draw(camera, noon, visible);
    expect(fake.count('deleteVertexArray')).toBe(1);
    expect(r.stats.macroChunks).toBe(1);
  });

  it('applies dynamic renderScale, selects 4-tap fancy vs 9-tap ultra shadows, and clears needsDraw once settled', () => {
    const fake = fakeGl();
    const canvas = { clientWidth: 800, clientHeight: 600, width: 0, height: 0 } as unknown as HTMLCanvasElement;
    let now = 1000;
    const r = initRenderer(canvas, fake.gl, { now: () => now });
    const visible = new Set<string>(['d']);
    const camera = new Camera();
    camera.jumpTo([32, 64, 32], 120);
    r.put('d', solidMesh(0, 0, 0, 1));
    expect(r.needsDraw).toBe(true);

    fake.reset();
    r.draw(camera, { ...noon, shadows: true, quality: 'fancy', renderScale: 0.75 }, visible);
    expect(canvas.width).toBe(600);
    expect(canvas.height).toBe(450);
    const shadowMode = () => fake.calls.filter(c => c.name === 'uniform1f' && (c.args[0] as { name: string }).name === 'uShadowOn').map(c => c.args[1]);
    expect(shadowMode()).toEqual([1]); // fancy: 4-tap PCF
    expect(r.needsDraw).toBe(true); // detail fade-in active

    fake.reset();
    now += DETAIL_FADE_IN_MS + 10;
    r.draw(camera, { ...noon, shadows: true, quality: 'ultra', renderScale: 1 }, visible);
    expect(canvas.width).toBe(800);
    expect(shadowMode()).toEqual([2]); // ultra: 9-tap PCF
    expect(r.needsDraw).toBe(false); // settled: idle throttle may engage
  });
});
