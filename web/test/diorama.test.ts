/** 3D diorama: orthographic projection, its camera range, picking, streaming and wiring. */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyMesh, VertexWriter } from '../src/mesh/vertex';
import type { MapUpdates } from '../src/net/mapUpdates';
import type { VmapClient } from '../src/net/vmapClient';
import {
  autoPitch, Camera, DIORAMA_ENTRY_DISTANCE, DIORAMA_MAX_DISTANCE, DIORAMA_PITCH, DIORAMA_PITCH_MAX, DIORAMA_YAW, MIN_DISTANCE,
  START_DISTANCE, type CameraPose, type ViewMode,
} from '../src/render/camera';
import { blendedNear, blendedProjection, boxVisible, frustumPlanes, invert, mat4, multiply, ortho, perspective, transformPoint, viewRotation, type Vec3 } from '../src/render/math';
import { depthRange, initRenderer, type RenderSettings } from '../src/render/renderer';
import { SHADOW_RADIUS, SHADOW_RADIUS_WIDE, shadowRadiusFor } from '../src/render/webgl2/lighting';
import { OVERVIEW_BLEND_HEIGHT, OVERVIEW_MAX_TILES, planOverview, viewOfCamera, type OverviewLayer } from '../src/stream/overviewLayer';
import { CoordIndex, MacroIndex } from '../src/stream/streamIndex';
import { StreamMemory } from '../src/stream/streamMemory';
import { DIORAMA_MACRO_RADIUS, OVERVIEW_MACRO_RADIUS, STREAM_QUALITY_PRESETS } from '../src/stream/streamOptions';
import { parallelFootprint, StreamPlanner } from '../src/stream/streamPlanner';
import { WorldView } from '../src/stream/worldView';
import type { WorldStream } from '../src/stream/worldStream';
import { noteContextLoss, takeSavedPose } from '../src/ui/contextRecovery';
import { MESSAGES } from '../src/ui/i18n';
import { Gestures, MapInput } from '../src/ui/input';
import { fakeGl } from './fakeGl';

const W = 1600, H = 900, DEG = Math.PI / 180;
const settings: RenderSettings = { viewport: { width: W, height: H }, time: 6000, dimension: 'overworld', shadows: false, raining: false, quality: 'fast' };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** Drives the animation clock (`performance.now`) and the frame clock together. */
function clock(start = 1000) {
  let now = start;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  return {
    run(c: Camera, ms: number, each?: () => void) { for (const end = now + ms; now < end;) { now += 16; c.update(now); each?.(); } },
  };
}
function diorama(target: Vec3 = [0, 64, 0], distance = 200, yaw = DIORAMA_YAW, pitch = DIORAMA_PITCH): Camera {
  const c = new Camera();
  expect(c.restore({ ...c.capture(), mode: 'diorama', target, distance, yaw, pitch })).toBe(true);
  return c;
}
function renderer() {
  const fake = fakeGl();
  const canvas = { width: 0, height: 0, clientWidth: W, clientHeight: H } as HTMLCanvasElement;
  return { fake, r: initRenderer(canvas, fake.gl, { now: () => 0 }) };
}

describe('blended projection', () => {
  const near = 2, far = 5000, d = 300, fov = 55 * DEG, aspect = 1.6;
  it('is the plain perspective matrix at 0 and `ortho` times the focus depth at 1', () => {
    expect(blendedProjection(mat4(), fov, aspect, near, far, d, 0)).toEqual(perspective(mat4(), fov, aspect, near, far));
    const h = d * Math.tan(fov / 2), flat = ortho(mat4(), -h * aspect, h * aspect, -h, h, -900, far);
    const got = blendedProjection(mat4(), fov, aspect, -900, far, d, 1);
    for (let i = 0; i < 16; i++) expect(got[i]! / d).toBeCloseTo(flat[i]!, 6);
  });

  it('keeps the scale at the focus and maps the whole depth range for every blend', () => {
    for (let k = 0; k <= 1; k += 0.05) {
      const blend = Math.min(1, k), n = blendedNear(near, d, blend, 2200);
      const m = blendedProjection(mat4(), fov, aspect, n, far, d, blend);
      const focus = transformPoint(m, [20, 30, -d]), a = transformPoint(m, [0, 0, -n]), b = transformPoint(m, [0, 0, -far]);
      expect(focus[1] / focus[3]).toBeCloseTo(30 / (d * Math.tan(fov / 2)), 5);
      expect(a[3]).toBeGreaterThan(0);
      expect(a[2] / a[3]).toBeCloseTo(-1, 3);
      expect(b[2] / b[3]).toBeCloseTo(1, 3);
    }
  });
});

describe('diorama camera', () => {
  it('enters at the isometric angle, orthographic, without a jump on the way from any view', () => {
    for (const [from, distance] of [['orbit', START_DISTANCE], ['orbit', 90], ['orbit', 60_000], ['top', 3000], ['fly', 200]] as [ViewMode, number][]) {
      const t = clock(), c = new Camera();
      c.jumpTo([100, 70, -40], distance);
      if (from !== 'orbit') { c.setMode(from); t.run(c, 1200); }
      c.setMode('diorama');
      let last = c.distance, blend = c.ortho;
      t.run(c, 1200, () => {
        expect(Math.abs(Math.log(c.distance / last)), `${from} ${distance}`).toBeLessThan(0.8);
        expect(c.ortho).toBeGreaterThanOrEqual(blend);
        expect(c.ortho - blend).toBeLessThan(0.05);
        last = c.distance; blend = c.ortho;
      });
      expect([c.ortho, c.pitch, c.moving]).toEqual([1, DIORAMA_PITCH, false]);
      expect(Math.cos(c.yaw - DIORAMA_YAW)).toBeCloseTo(1, 9);
      expect(c.distance).toBeLessThanOrEqual(DIORAMA_ENTRY_DISTANCE);
      if (from !== 'fly') expect(c.target).toEqual([100, 70, -40]);
    }
  });

  it('gives 3D, 2D and fly back exactly as they behave without it', () => {
    const t = clock(), c = new Camera();
    c.jumpTo([0, 64, 0], 300);
    c.setMode('diorama'); t.run(c, 1200);
    c.rotate(30, 60); t.run(c, 1500); // tilting the diorama is not a hand-set 3D pitch
    c.setMode('orbit'); t.run(c, 1200);
    expect([c.ortho, c.distance, c.pitchFollowsZoom]).toEqual([0, 300, true]);
    expect(c.pitch).toBeCloseTo(autoPitch(300), 9);
    c.zoom(1e9, null); t.run(c, 3000);
    expect(c.distance).toBe(c.maxDistance);

    const manual = new Camera();
    manual.jumpTo([0, 64, 0], 300);
    manual.rotate(0, -50); t.run(manual, 1500);
    const pitch = manual.pitch;
    manual.setMode('diorama'); t.run(manual, 1200);
    manual.setMode('orbit'); t.run(manual, 1200);
    expect(manual.pitch).toBeCloseTo(pitch, 9);

    c.jumpTo([0, 64, 0], 300);
    c.setMode('diorama'); t.run(c, 1200);
    c.setMode('top'); t.run(c, 1200);
    expect([c.ortho, c.pitch / DEG, c.fov / DEG].map(v => +v.toFixed(6))).toEqual([0, -89.4, 32]);
    c.setMode('diorama'); t.run(c, 1200);
    c.setMode('fly');
    expect([c.ortho, c.fov / DEG]).toEqual([0, 70]);
  });

  it('zooms by the view width within its own range and never tilts to the horizon', () => {
    const t = clock(), c = diorama();
    c.zoom(1e6, null); t.run(c, 3000);
    expect(c.distance).toBe(DIORAMA_MAX_DISTANCE);
    c.zoom(1e-6, null); t.run(c, 3000);
    expect(c.distance).toBe(MIN_DISTANCE);
    c.rotate(0, -4000); t.run(c, 2000);
    expect(c.pitch).toBe(DIORAMA_PITCH_MAX);
    c.rotate(0, 4000); t.run(c, 2000);
    expect(c.pitch).toBeLessThan(-89 * DEG);
    c.flyTo([500, 64, 500], 50_000); t.run(c, 1500);
    expect(c.distance).toBe(DIORAMA_MAX_DISTANCE);
    c.jumpTo([0, 64, 0], START_DISTANCE);
    expect(c.distance).toBe(DIORAMA_MAX_DISTANCE);
    const yaw = c.yaw;
    c.resetNorth(); t.run(c, 600);
    expect([yaw !== 0, Math.abs(c.yaw) < 1e-9, c.ortho]).toEqual([true, true, 1]);
  });

  it('finishes the switch when a drag interrupts it', () => {
    const t = clock(), c = new Camera();
    c.jumpTo([0, 64, 0], 50_000);
    c.setMode('diorama'); t.run(c, 200);
    expect(c.ortho).toBeGreaterThan(0);
    expect(c.ortho).toBeLessThan(1);
    c.panBy(1, 1, true);
    expect(c.animating).toBe(false);
    t.run(c, 3000);
    expect([c.ortho, c.distance, c.moving]).toEqual([1, DIORAMA_MAX_DISTANCE, false]);
    expect(c.pitch).toBeLessThanOrEqual(DIORAMA_PITCH_MAX);
  });

  it('reaches its own pose when the compass, a hop or a world switch replaces the animation', () => {
    const interrupts: [string, (c: Camera) => void][] = [
      ['compass', c => c.resetNorth()], ['hop', c => c.flyTo([50, 64, 50])], ['double click', c => c.focusOn([50, 64, 50])],
      ['world', c => c.jumpTo([9, 64, 9], START_DISTANCE)],
    ];
    for (const [name, act] of interrupts) for (const from of ['orbit', 'top', 'fly'] as const) {
      const t = clock(), c = new Camera();
      c.jumpTo([0, 64, 0], 3000);
      if (from !== 'orbit') { c.setMode(from); t.run(c, 1200); }
      if (from === 'fly') c.pitch = 30 * DEG; // looking up at the sky
      c.setMode('diorama'); t.run(c, 200);
      act(c); t.run(c, 1500);
      expect(c.distance, `${name} ${from}`).toBeLessThanOrEqual(DIORAMA_MAX_DISTANCE);
      expect(c.pitch, `${name} ${from}`).toBeCloseTo(DIORAMA_PITCH, 9);
      expect([c.fov / DEG, c.ortho, c.moving].map(v => typeof v === 'number' ? +v.toFixed(6) : v)).toEqual([55, 1, false]);
    }
  });

  it('keeps the scale on screen when a drag interrupts the fov change from 2D', () => {
    const t = clock(), c = new Camera();
    c.jumpTo([0, 64, 0], 400);
    c.setMode('top'); t.run(c, 1200);
    c.setMode('diorama'); t.run(c, 200);
    const span = c.distance * Math.tan(c.fov / 2);
    expect(c.fov).toBeLessThan(50 * DEG);
    c.cancelAnimation();
    expect(c.fov / DEG).toBeCloseTo(55, 9);
    expect(c.distance * Math.tan(c.fov / 2)).toBeCloseTo(span, 6);
  });

  it('survives a lost context and clamps a tampered pose', () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
    const c = diorama([12, 70, -9], 333, 2, -0.9);
    noteContextLoss(store, 1000, { world: 'w', ...c.capture() });
    const back = new Camera();
    expect(back.restore(takeSavedPose(store, 2000)!)).toBe(true);
    expect([back.capture(), back.ortho, back.moving]).toEqual([c.capture(), 1, false]);
    expect(back.restore({ ...c.capture(), distance: 1e9, pitch: 1 } as CameraPose)).toBe(true);
    expect([back.distance, back.pitch]).toEqual([DIORAMA_MAX_DISTANCE, DIORAMA_PITCH_MAX]);
    expect(back.restore({ ...c.capture(), mode: 'orbit' })).toBe(true);
    expect(back.ortho).toBe(0);
  });
});

describe('diorama ground and rays', () => {
  it('agrees with the drawn projection over the whole screen, also halfway through a switch', () => {
    const { r } = renderer();
    for (const blend of [0, 0.3, 0.8, 1]) for (const pitch of [-25, -35.264, -60, -89]) for (const distance of [8, 200, 640]) {
      const c = diorama([1000.5, 64, -2000.25], distance, 0.9, pitch * DEG);
      c.ortho = blend;
      r.draw(c, settings, new Set());
      for (const [px, py] of [[0, 0], [-790, 440], [790, -440], [300, 445]] as const) {
        const p = c.groundPoint(px, py, H);
        // Only a flat, still mostly perspective view has sky (or ground beyond reach) at its top edge.
        if (!p) { expect([pitch, blend < 0.5, py < 0]).toEqual([-25, true, true]); continue; }
        expect(p[1]).toBe(64);
        const ray = r.ray(W / 2 + px, H / 2 + py)!, t = (64 - ray.o[1]) / ray.d[1];
        expect(ray.o[0] + ray.d[0] * t).toBeCloseTo(p[0], 1);
        expect(ray.o[2] + ray.d[2] * t).toBeCloseTo(p[2], 1);
        const at = r.project(p)!, clip = r.clip(p)!;
        expect((clip[0] / clip[3] + 1) * W / 2).toBeCloseTo(at[0], 6);
        expect(at[0]).toBeCloseTo(W / 2 + px, 1);
        expect(at[1]).toBeCloseTo(H / 2 + py, 1);
      }
    }
  });

  it('casts parallel rays and draws towers upright', () => {
    const { r } = renderer(), c = diorama();
    r.draw(c, settings, new Set());
    const f = c.forward();
    for (const [x, y] of [[0, 0], [W, H], [300, 800]] as const) r.ray(x, y)!.d.forEach((v, i) => expect(v).toBeCloseTo(f[i]!, 9));
    for (const [x, z] of [[-60, 40], [80, 10], [0, -70]] as const) {
      const foot = r.project([x, 64, z])!, top = r.project([x, 104, z])!;
      expect(top[0]).toBeCloseTo(foot[0], 3);
      expect(foot[1] - top[1]).toBeCloseTo(40 * Math.cos(c.pitch) * H / (2 * c.distance * Math.tan(c.fov / 2)), 2);
    }
  });

  it('keeps the dragged ground point under the cursor, and the wheel zooms toward it', () => {
    const t = clock(), c = diorama([10, 64, 20], 300), g = new Gestures(c, () => ({ width: W, height: H }));
    const from = c.groundPoint(-500, 420, H)!;
    g.down({ id: 1, x: W / 2 - 500, y: H / 2 + 420, button: 0, type: 'mouse' }, 0);
    for (let i = 1; i <= 40; i++) g.move({ id: 1, x: W / 2 - 500 + i * 25, y: H / 2 + 420 - i * 20, button: 0, type: 'mouse' }, i * 16);
    const to = c.groundPoint(500, -380, H)!;
    expect(to[0]).toBeCloseTo(from[0], 6);
    expect(to[2]).toBeCloseTo(from[2], 6);
    g.cancel(1);
    const aim = c.groundPoint(400, -300, H)!;
    g.wheel(-400, W / 2 + 400, H / 2 - 300); t.run(c, 3000);
    const after = c.groundPoint(400, -300, H)!;
    expect(after[0]).toBeCloseTo(aim[0], 3);
    expect(after[2]).toBeCloseTo(aim[2], 3);
  });

  it('tilts with a vertical two-finger swipe', () => {
    const c = diorama(), g = new Gestures(c, () => ({ width: W, height: H }));
    g.down({ id: 1, x: 400, y: 400, button: 0, type: 'touch' }, 0);
    g.down({ id: 2, x: 600, y: 400, button: 0, type: 'touch' }, 0);
    for (let i = 1; i <= 4; i++) for (const [id, x] of [[1, 400], [2, 600]] as const) g.move({ id, x, y: 400 + i * 12, button: 0, type: 'touch' }, i * 16);
    expect(c.goal.pitch).toBeLessThan(DIORAMA_PITCH);
    expect(c.goal.distance).toBe(200);
  });
});

describe('diorama frame', () => {
  it('never cuts a tower behind the eye plane and keeps depth precision', () => {
    for (const distance of [MIN_DISTANCE, 200, DIORAMA_MAX_DISTANCE]) {
      const c = diorama([0, 64, 0], distance, 0, DIORAMA_PITCH_MAX), [near, far] = depthRange(c);
      const m = multiply(mat4(), blendedProjection(mat4(), c.fov, W / H, near, far, distance, 1), viewRotation(mat4(), c.forward()));
      const planes = frustumPlanes(m), eye = c.eye();
      const foot = c.groundPoint(0, H / 2 - 1, H)!;
      // A 600-block tower whose top is on screen although its foot is far below the bottom edge.
      for (const up of [0, 320, 600]) {
        const z = foot[2] + up / Math.tan(-DIORAMA_PITCH_MAX) - eye[2], y = 64 + up - eye[1], x = -eye[0];
        expect(boxVisible(planes, x - 1, y - 1, z - 1, x + 1, y + 1, z + 1), `${distance} ${up}`).toBe(true);
      }
      expect((far - near) / 2 ** 24).toBeLessThan(1e-3);
    }
  });

  it('centres the detail mask on the focus, so detail far ahead of the eye still hides the macro base', () => {
    const { fake, r } = renderer(), c = diorama([32, 64, 32], DIORAMA_MAX_DISTANCE, 0, DIORAMA_PITCH_MAX);
    const tile = (scale: number) => {
      const w = new VertexWriter(4), v = w.beginQuad(), m = emptyMesh(0, 0, scale > 1 ? 1 : 0);
      [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], k) => w.vertex(v + k, a!, 64, b!, 0, 0, -1, 0, 0xffffff, 255, 255, 0, 1, 0));
      m.solid = { vertices: w.take(), quads: 1 }; m.minY = m.maxY = 64; m.unitScale = scale;
      return m;
    };
    r.put('macro', tile(8));
    r.draw(c, settings, new Set(['macro']));
    const origin = fake.calls.filter(k => (k.args[0] as { name?: string } | null)?.name === 'uMaskOrigin').at(-1)!.args as number[];
    expect([origin[1]! + c.eye()[0], origin[2]! + c.eye()[2]].map(v => Math.round(v / 64))).toEqual([-16, -16]);
  });

  it('picks real blocks, also behind the eye plane', () => {
    const { fake, r } = renderer(), stored = new Map<object, Uint8Array>();
    let bound: object = {};
    const real = fake.gl, k = real as unknown as Record<string, number>;
    const gl = new Proxy(real, { get: (target, key) =>
      key === 'bindBuffer' ? (type: number, b: object) => { if (type === k.ARRAY_BUFFER) bound = b; }
        : key === 'bufferData' ? (type: number, data: Uint8Array) => { if (type === k.ARRAY_BUFFER) stored.set(bound, data.slice()); }
          : key === 'getBufferSubData' ? (_t: number, _at: number, out: Uint8Array) => { out.set(stored.get(bound)!); }
            : Reflect.get(target, key) as unknown });
    r.dispose();
    const live = initRenderer({ width: 0, height: 0, clientWidth: W, clientHeight: H } as HTMLCanvasElement, gl, { now: () => 0 });
    const roof = (scX: number, scZ: number, y: number) => {
      const w = new VertexWriter(4), v = w.beginQuad(), m = emptyMesh(scX, scZ, 0);
      [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], i) => w.vertex(v + i, a!, y, b!, 0, 0, -1, 0, 0xffffff, 255, 255, 0, 1, 0));
      m.solid = { vertices: w.take(), quads: 1 }; m.minY = m.maxY = y;
      return m;
    };
    live.put('ground', roof(0, 0, 64)); live.put('tower', roof(0, 4, 320));
    const c = diorama([32, 64, 32], 200, 0);
    live.draw(c, settings, new Set(['ground', 'tower']));
    for (const p of [[32, 64, 32], [20, 64, 50], [32, 320, 300]] as Vec3[]) {
      const [x, y] = live.project(p)!, hit = live.pick(x, y)!;
      expect(hit.kind).toBe('exact');
      hit.point.forEach((v, i) => expect(Math.abs(v - p[i]!)).toBeLessThan(0.05));
    }
    const eye = c.eye(), f = c.forward();
    expect((32 - eye[0]) * f[0] + (320 - eye[1]) * f[1] + (300 - eye[2]) * f[2]).toBeLessThan(0);
  });

  it('gives the sky the perspective directions of the same pose and the water one view direction', () => {
    const { fake, r } = renderer(), c = diorama();
    const uniform = (name: string) => fake.calls.filter(k => (k.args[0] as { name?: string } | null)?.name === name).at(-1)!.args;
    r.draw(c, settings, new Set());
    const sky = (uniform('uInvViewProj')[2] as Float32Array).slice();
    const want = invert(mat4(), multiply(mat4(), perspective(mat4(), c.fov, W / H, c.near, c.far), viewRotation(mat4(), c.forward())))!;
    const dir = (m: ArrayLike<number>, x: number, y: number) => {
      const p = transformPoint(m, [x, y, 1]), v = p.slice(0, 3).map(a => a / p[3]), l = Math.hypot(...v);
      return v.map(a => a / l);
    };
    for (const [x, y] of [[-1, 1], [1, 1], [0, -1]] as const) dir(sky, x, y).forEach((v, i) => expect(v).toBeCloseTo(dir(want, x, y)[i]!, 4));
    expect(dir(sky, 0, 1)).not.toEqual(dir(sky, 0, -1));
    const f = c.forward();
    (uniform('uViewpoint').slice(1) as number[]).forEach((v, i) => expect(v).toBeCloseTo(i < 3 ? -f[i]! * 200 : 0, 6));
    r.draw(new Camera(), settings, new Set());
    expect((uniform('uViewpoint').slice(1) as number[]).map(v => v + 0)).toEqual([0, 0, 0, 1]);
  });

  it('widens the shadow map only for wide diorama views and reuses it while nothing changes', () => {
    for (const mode of ['orbit', 'top', 'fly'] as const) for (const d of [0, 200, 900]) expect(shadowRadiusFor(mode, d)).toBe(SHADOW_RADIUS);
    expect([shadowRadiusFor('diorama', 120), shadowRadiusFor('diorama', 400)]).toEqual([SHADOW_RADIUS, SHADOW_RADIUS_WIDE]);
    const { r } = renderer(), visible = new Set(['near', 'far']);
    const slab = (x: number) => {
      const w = new VertexWriter(4), v = w.beginQuad(), m = emptyMesh(x, 0, 0);
      [[0, 0], [0, 64], [64, 64], [64, 0]].forEach(([a, b], k) => w.vertex(v + k, a!, 64, b!, 0, 0, -1, 0, 0xffffff, 255, 255, 0, 1, 0));
      m.solid = { vertices: w.take(), quads: 1 }; m.minY = m.maxY = 64;
      return m;
    };
    r.put('near', slab(0)); r.put('far', slab(4)); // 256 blocks out: beyond the normal 192-block casters
    const lit = { ...settings, shadows: true, quality: 'fancy' as const };
    r.draw(diorama([0, 64, 0], 150), lit, visible);
    expect([r.stats.shadowPasses, r.stats.shadowDrawCalls]).toEqual([1, 1]);
    r.draw(diorama([0, 64, 0], 400), { ...lit, moving: true }, visible);
    expect(r.stats.shadowPasses).toBe(1); // no re-render mid-zoom
    r.draw(diorama([0, 64, 0], 400), lit, visible);
    expect([r.stats.shadowPasses, r.stats.shadowDrawCalls]).toEqual([2, 2]);
    r.draw(diorama([4, 64, 3], 500), lit, visible);
    expect(r.stats.shadowPasses).toBe(2);
    // Same casters and anchor, at rest: the radius alone invalidates the map.
    visible.delete('far'); r.draw(diorama([0, 64, 0], 150), lit, visible);
    const passes = r.stats.shadowPasses;
    r.draw(diorama([0, 64, 0], 400), lit, visible);
    expect([r.stats.shadowPasses, r.stats.shadowDrawCalls]).toEqual([passes + 1, 1]);
  });
});

describe('diorama streaming', () => {
  it('plans a bounded, uniformly sharp 2D base that covers every screen corner', () => {
    for (const distance of [20, 300, DIORAMA_MAX_DISTANCE]) for (const pitch of [-25, -35, -89]) {
      const c = diorama([700, 64, -900], distance, 0.8, pitch * DEG);
      const tiles = planOverview(viewOfCamera(c, W, H, 64), () => true);
      expect(tiles.length).toBeLessThanOrEqual(OVERVIEW_MAX_TILES);
      expect(new Set(tiles.map(t => t.level))).toEqual(new Set([0]));
      for (const [x, y] of [[-W / 2, -H / 2], [W / 2, -H / 2], [-W / 2, H / 2], [W / 2, H / 2]] as const) {
        const p = c.groundPoint(x, y, H)!;
        expect(tiles.some(t => Math.floor(p[0] / 2048) === t.x && Math.floor(p[2] / 2048) === t.z), `${distance} ${pitch}`).toBe(true);
      }
    }
  });

  it('covers the ground in every screen corner with 3D, from phones to 32:9 and from high focus points', () => {
    expect(DIORAMA_MAX_DISTANCE).toBeLessThan(OVERVIEW_BLEND_HEIGHT);
    const index = new MacroIndex();
    for (let x = -640; x <= 640; x += 8) for (let z = -640; z <= 640; z += 8) index.add(x, z);
    for (const quality of ['fast', 'fancy', 'ultra'] as const) {
      const planner = new StreamPlanner({ ...STREAM_QUALITY_PRESETS[quality], macroMaxRadius: DIORAMA_MACRO_RADIUS, maxMacroLod: undefined }, new StreamMemory({}));
      for (const aspect of [9 / 19.5, 16 / 9, 32 / 9]) for (const pitch of [-25, -35, -89]) for (const yaw of [0, 0.4, 0.785]) for (const y of [64, 320, 700]) {
        const c = diorama([100, y, -100], DIORAMA_MAX_DISTANCE, yaw, pitch * DEG);
        const tiles = [...planner.planMacro(planner.view(c, true, aspect), index, new Map(), new Map()).values()];
        expect(tiles.length).toBeLessThan(90);
        const ground = (x: number, up: number) => { // the same screen ray, on the plane y = 64
          const p = c.groundPoint(x, up, H)!, f = c.forward(), t = (64 - y) / f[1];
          return [p[0] + f[0] * t, p[2] + f[2] * t] as const;
        };
        for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
          const [x, z] = ground(sx * aspect * H / 2, sy * H / 2);
          expect(tiles.some(w => { const s = w.span * 64; return x >= w.mx * s && x < (w.mx + 1) * s && z >= w.mz * s && z < (w.mz + 1) * s; }),
            `${quality} ${aspect} ${pitch} ${yaw} ${y}`).toBe(true);
        }
      }
    }
  });

  it('keeps shadow-casting detail around the focus at every tilt, within the same cap as 3D', () => {
    const index = new CoordIndex(Array.from({ length: 1600 }, (_, i) => [i % 40 - 20, Math.floor(i / 40) - 20] as const));
    for (const quality of ['fancy', 'ultra'] as const) for (const pitch of [-25, -35, -89]) {
      const preset = STREAM_QUALITY_PRESETS[quality], planner = new StreamPlanner(preset, new StreamMemory({}));
      const wants = planner.planDetail(planner.view(diorama([32, 64, 32], DIORAMA_MAX_DISTANCE, 0, pitch * DEG), true), index, new Map(), new Map());
      expect(wants.size).toBe(preset.maxDetail);
      for (const w of wants.values()) expect(Math.hypot(w.scX, w.scZ)).toBeLessThan(9);
    }
  });

  it('asks a server without /macro for the screen footprint only', () => {
    const planner = new StreamPlanner({}, new StreamMemory({}));
    const c = diorama([0, 64, 0], 200, 0, -89 * DEG), view = planner.view(c, false, 9 / 19.5);
    expect(view.radius).toBe(parallelFootprint(c, 9 / 19.5).radius);
    expect(view.radius).toBe(768);
    const wide = diorama([0, 64, 0], DIORAMA_MAX_DISTANCE, 0, -89 * DEG);
    expect(planner.view(wide, false).radius).toBeLessThan(800);
  });

  it('asks for the detail at the bottom edge, which lies behind the eye', () => {
    const c = diorama([32, 64, 32], 300, 0, DIORAMA_PITCH_MAX), planner = new StreamPlanner({ maxDetail: 400 }, new StreamMemory({}));
    const index = new CoordIndex(Array.from({ length: 625 }, (_, i) => [i % 25 - 12, Math.floor(i / 25) - 12] as const));
    const keys = () => new Set([...planner.planDetail(planner.view(c, true), index, new Map(), new Map()).values()].map(w => w.scZ));
    const bottom = Math.floor(c.groundPoint(0, H / 2, H)![2] / 64);
    expect(bottom * 64 + 32).toBeGreaterThan(c.eye()[2] + 64);
    expect(keys()).toContain(bottom);
  });

  it('fills the far screen with coarser 3D instead of the flat map, and restores the limit afterwards', () => {
    const c = new Camera(), setOptions = vi.fn();
    const client = { state: 'ready', setFirstView() {}, cancelPrefetch() {} } as unknown as VmapClient;
    const stream = { setOptions, setPaused() {}, update() {}, uploads: { beginFrame() {} }, visible: new Set(['a']) } as unknown as WorldStream;
    const overview = { active: true, shown: [], updateCamera() {} } as unknown as OverviewLayer;
    const view = new WorldView(client, stream, overview, { settle() {} } as unknown as MapUpdates, c, () => ({}));
    view.update(0, W, H, 'overworld');
    expect(setOptions.mock.lastCall![0]).toStrictEqual({ macroMaxRadius: OVERVIEW_MACRO_RADIUS, maxMacroLod: 1 });
    c.restore({ ...c.capture(), mode: 'diorama', distance: DIORAMA_MAX_DISTANCE, pitch: -89 * DEG });
    view.update(16, W, H, 'overworld'); view.update(32, W, H, 'overworld');
    expect(setOptions.mock.lastCall![0]).toStrictEqual({ macroMaxRadius: DIORAMA_MACRO_RADIUS, maxMacroLod: undefined });
    expect([setOptions.mock.calls.length, view.alpha]).toEqual([2, 1]);
    c.restore({ ...c.capture(), mode: 'orbit' });
    view.update(48, W, H, 'overworld');
    expect(setOptions.mock.lastCall![0]).toStrictEqual({ macroMaxRadius: OVERVIEW_MACRO_RADIUS, maxMacroLod: 1 });
  });
});

describe('diorama wiring', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

  it('binds 1/2/3/4 to the modes their buttons announce', () => {
    const body = new EventTarget(), doc = Object.assign(new EventTarget(), { querySelectorAll: () => [], body, documentElement: {} });
    const canvas = new EventTarget() as unknown as HTMLCanvasElement, abort = new AbortController(), set = vi.fn();
    vi.stubGlobal('window', new EventTarget()); vi.stubGlobal('document', doc);
    new MapInput(canvas, new Camera(), set, abort.signal, { left: 0, top: 0, width: W, height: H });
    const press = (code: string) => {
      const e = Object.assign(new Event('keydown', { cancelable: true }), { code, key: code.at(-1), repeat: false });
      Object.defineProperty(e, 'target', { value: body });
      set.mockClear();
      doc.dispatchEvent(e);
      return set.mock.calls;
    };
    const buttons = [...html.matchAll(/data-mode="(\w+)"[^>]*aria-keyshortcuts="(\d)"/g)].map(m => [m[2], m[1]]);
    expect(buttons).toEqual([['1', 'orbit'], ['2', 'top'], ['3', 'fly'], ['4', 'diorama']]);
    for (const [key, mode] of buttons) for (const row of ['Digit', 'Numpad']) expect(press(row + key)).toEqual([[mode]]);
    abort.abort();
  });

  it('uses the agreed wording', () => {
    const { 'zh-CN': zh, en } = MESSAGES;
    expect([zh.modeDiorama, en.modeDiorama]).toEqual(['3D 沙盘', 'Diorama']);
    expect([zh.hintKeys, en.hintKeys]).toEqual(['1/2/3/4 切换视图 · / 搜索 · WASD 移动 · ? 说明', '1/2/3/4 View · / Search · WASD Move · ? Help']);
    expect(zh.canvasLabel).toContain('数字键 1 至 4 切换模式');
    expect(en.canvasLabel).toContain('1 to 4 to switch views');
    expect(html).toContain(`>${zh.hintKeys}</p>`);
  });
});
