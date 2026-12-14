import { describe, expect, it, vi } from 'vitest';
import { AUTO_TOP_END, AUTO_TOP_START, autoPitch, Camera, LEGACY_MAX_DISTANCE, MAX_DISTANCE, START_DISTANCE, START_PITCH, TOP_PITCH } from '../src/render/camera';
import { depthRange } from '../src/render/renderer';
import { Gestures, MapInput, observeViewport } from '../src/ui/input';

const W = 1000, H = 800;
const DEG = Math.PI / 180;

it('uses one CSS box for hover, drag and wheel until resize, and disconnects on abort', () => {
  const win = new EventTarget(), abort = new AbortController();
  const measure = vi.fn(() => ({ left: 12, top: 10, width: W, height: H }));
  const canvas = Object.assign(new EventTarget(), { getBoundingClientRect: measure, focus() {}, setPointerCapture() {} });
  const fire = (type: string, clientX: number) => canvas.dispatchEvent(Object.assign(new Event(type), {
    pointerId: 1, pointerType: 'mouse', button: 0, clientX, clientY: H / 2 + 10, deltaY: -10, deltaMode: 2,
  }));
  try {
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { querySelectorAll: () => [] }));
    const map = canvas as unknown as HTMLCanvasElement;
    const box = observeViewport(map, abort.signal), camera = new Camera();
    new MapInput(map, camera, () => {}, abort.signal, box);
    fire('pointermove', 0);
    fire('pointerdown', W / 2 + 12);
    for (let i = 0; i < 100; i++) fire('pointermove', W / 2 + 12 + i);
    fire('wheel', W / 2 + 12);
    expect(camera.target[0]).not.toBe(0);
    expect(camera.goal.distance).toBeLessThan(START_DISTANCE);
    expect(measure).toHaveBeenCalledTimes(1);
    measure.mockReturnValue({ left: 0, top: 0, width: 420, height: 700 });
    win.dispatchEvent(new Event('resize'));
    expect(box.width).toBe(420);
    abort.abort();
    win.dispatchEvent(new Event('resize'));
    expect(measure).toHaveBeenCalledTimes(2);
  } finally { abort.abort(); vi.unstubAllGlobals(); }
});

function rig(x = 0, z = 0, distance = 200) {
  const camera = new Camera();
  camera.jumpTo([x, 64, z], distance);
  const g = new Gestures(camera, () => ({ width: W, height: H }));
  return { camera, g };
}

/** Run the damped camera for `ms` at 60 FPS starting at `t0`. */
function settle(c: Camera, t0: number, ms = 3000): number {
  let t = t0;
  for (; t <= t0 + ms; t += 16) c.update(t);
  return t;
}

function drag(g: Gestures, button: number, from: [number, number], to: [number, number], t0 = 0, steps = 10) {
  g.down({ id: 1, x: from[0], y: from[1], button, type: 'mouse' }, t0);
  for (let i = 1; i <= steps; i++) {
    g.move({ id: 1, x: from[0] + (to[0] - from[0]) * i / steps, y: from[1] + (to[1] - from[1]) * i / steps, button, type: 'mouse' }, t0 + i * 16);
  }
  g.up(1, t0 + steps * 16 + 200); // paused before release: no fling
}

describe('BlueMap-style camera', () => {
  it('opens high above the map (720 blocks), looking down at -58°', () => {
    const c = new Camera();
    expect(c.distance).toBe(720);
    expect(START_DISTANCE).toBe(720);
    expect(c.pitch).toBeCloseTo(START_PITCH, 6);
    expect(START_PITCH / DEG).toBeCloseTo(-58, 6);
    expect(autoPitch(START_DISTANCE) / DEG).toBeCloseTo(-58, 0);
    expect(c.eye()[1] - c.target[1]).toBeCloseTo(611, 0);
    expect(MAX_DISTANCE).toBe(100_000);
    expect(c.far).toBeGreaterThan(c.distance * 2);
  });

  it('climbs to the 100 000-block ceiling with a far plane, depth range and picking that still hold there', () => {
    const { camera: c } = rig(0, 0, START_DISTANCE);
    for (let i = 0; i < 40; i++) c.zoom(1.5, null);
    settle(c, 0, 6000);
    expect(c.distance).toBe(MAX_DISTANCE);
    // straight down: the whole 100k-block world fits the 55° view vertically (≈ 1.04 × distance)
    expect(c.pitch).toBeCloseTo(TOP_PITCH, 3);
    expect(2 * c.distance * Math.tan(c.fov / 2)).toBeGreaterThan(100_000);
    const [near, far] = depthRange(c);
    expect(far).toBeGreaterThanOrEqual(c.distance * 1.8 + 2800); // fog end (renderer) is inside the frustum
    expect(far / near).toBeLessThan(1000);
    expect(near).toBeLessThan(c.eye()[1] - 320); // never clips the highest terrain
    const centre = c.groundPoint(0, 0, H)!;
    expect(Math.hypot(centre[0] - c.target[0], centre[2] - c.target[2])).toBeLessThan(10);
    const corner = c.groundPoint(W / 2 - 1, H / 2 - 1, H)!; // bottom-right pixel still hits the ground plane
    expect(Math.hypot(corner[0], corner[2])).toBeGreaterThan(30_000);
    // close views keep the old precision
    expect(depthRange(rig(0, 0, 100).camera)[0]).toBeLessThanOrEqual(8);
  });

  it('turns to straight down smoothly above the oblique band, and re-engages after a hand tilt', () => {
    let prev = autoPitch(AUTO_TOP_START * 0.5);
    for (let d = AUTO_TOP_START * 0.5; d <= AUTO_TOP_END * 2; d *= 1.02) {
      const p = autoPitch(d);
      expect(p).toBeLessThanOrEqual(prev + 1e-9); // never tilts back up while climbing
      expect(prev - p).toBeLessThan(2 * DEG); // no jump
      prev = p;
    }
    expect([AUTO_TOP_START, AUTO_TOP_END]).toEqual([950, 1500]);
    expect(autoPitch(AUTO_TOP_START)).toBe(autoPitch(AUTO_TOP_START, false));
    expect(autoPitch(AUTO_TOP_END)).toBeCloseTo(TOP_PITCH, 6);
    const { camera: c } = rig(0, 0, 800);
    c.rotate(0, 60); // hand tilt (flatter)
    let t = settle(c, 0);
    expect(c.pitchFollowsZoom).toBe(false);
    for (let i = 0; i < 12; i++) c.zoom(1.5, null);
    t = settle(c, t);
    expect(c.distance).toBeGreaterThan(AUTO_TOP_END);
    expect(c.pitchFollowsZoom).toBe(true);
    expect(c.pitch).toBeCloseTo(TOP_PITCH, 3);
    for (let i = 0; i < 12; i++) c.zoom(1 / 1.5, null); // back down: the view flattens again
    settle(c, t);
    expect(c.pitch).toBeCloseTo(autoPitch(c.distance), 3);
    expect(c.pitch).toBeGreaterThan(-70 * DEG);
  });

  it('falls back to the 3D-only camera without the 2D overview', () => {
    const { camera: c } = rig(0, 0, 20_000);
    c.setOverview(false);
    expect(c.distance).toBe(LEGACY_MAX_DISTANCE);
    c.zoom(10, null);
    expect(c.goal.distance).toBe(LEGACY_MAX_DISTANCE);
    // no straight-down takeover: the old oblique overview, and a hand tilt survives zooming out
    let t = settle(c, 0);
    expect(c.pitch).toBeCloseTo(autoPitch(LEGACY_MAX_DISTANCE, false), 3);
    expect(c.pitch).toBeGreaterThan(-63 * DEG);
    c.rotate(0, 40);
    t = settle(c, t);
    const manual = c.pitch;
    c.zoom(0.5, null); t = settle(c, t);
    c.zoom(4, null); settle(c, t);
    expect(c.pitchFollowsZoom).toBe(false);
    expect(c.pitch).toBeCloseTo(manual, 6);
    // an animation started under the 100k ceiling never overshoots the fallback ceiling
    const d = rig(0, 0, 800).camera;
    d.flyTo([0, 64, 0], 40_000);
    d.update(0); d.update(200);
    d.setOverview(false);
    for (let now = 216; now < 1500; now += 16) { d.update(now); expect(d.distance).toBeLessThanOrEqual(LEGACY_MAX_DISTANCE); }
  });

  it('zooming in flattens the pitch toward facades and zooming out tilts it up, until tilted by hand', () => {
    const { camera: c } = rig(0, 0, START_DISTANCE);
    for (let i = 0; i < 10; i++) c.zoom(0.7, null);
    let t = settle(c, 0);
    expect(c.distance).toBeLessThan(40);
    expect(c.pitch).toBeGreaterThan(-30 * DEG);
    c.zoom(20, null);
    t = settle(c, t);
    expect(c.pitch).toBeLessThan(-50 * DEG);
    c.rotate(0, -40); // the player sets the pitch: zoom stops overriding it
    t = settle(c, t);
    const manual = c.pitch;
    c.zoom(0.3, null);
    settle(c, t);
    expect(c.pitch).toBeCloseTo(manual, 6);
    expect(c.pitchFollowsZoom).toBe(false);
  });

  it('damps toward the goal frame-rate independently and comes to rest exactly', () => {
    const fast = rig(0, 0, 200).camera, slow = rig(0, 0, 200).camera;
    fast.zoom(0.5, null); slow.zoom(0.5, null);
    for (let t = 0; t <= 400; t += 8) fast.update(t);
    for (let t = 0; t <= 400; t += 40) slow.update(t);
    expect(fast.distance).toBeCloseTo(slow.distance, 0);
    expect(fast.distance).toBeLessThan(110);
    settle(fast, 400);
    expect(fast.distance).toBe(100);
    expect(fast.moving).toBe(false);
  });
});

describe('BlueMap mouse mapping', () => {
  it('left drag pans: the ground point under the cursor follows it, the view angles stay', () => {
    const { camera: c, g } = rig(100, 100);
    const yaw = c.yaw, pitch = c.pitch;
    const grabbed = c.groundPoint(0, 0, H)!;
    drag(g, 0, [W / 2, H / 2], [W / 2 + 120, H / 2 - 60]);
    const under = c.groundPoint(120, -60, H)!;
    expect(under[0]).toBeCloseTo(grabbed[0], 4);
    expect(under[2]).toBeCloseTo(grabbed[2], 4);
    settle(c, 1000);
    expect(c.yaw).toBe(yaw);
    expect(c.pitch).toBe(pitch);
    expect(Math.hypot(c.target[0] - 100, c.target[2] - 100)).toBeGreaterThan(10);
  });

  it('right drag (or Shift / middle drag) rotates yaw and pitch around the target', () => {
    for (const [button, shift] of [[2, false], [1, false], [0, true]] as const) {
      const { camera: c, g } = rig(10, 20);
      const yaw = c.yaw, pitch = c.pitch;
      g.down({ id: 1, x: 500, y: 400, button, type: 'mouse', shift }, 0);
      for (let i = 1; i <= 5; i++) g.move({ id: 1, x: 500 + i * 20, y: 400 + i * 8, button, type: 'mouse' }, i * 16);
      g.up(1, 400);
      settle(c, 400);
      expect(c.yaw).toBeCloseTo(yaw + 100 * 0.005, 6);
      expect(c.pitch).toBeCloseTo(pitch - 40 * 0.005, 6);
      expect(c.target).toEqual([10, 64, 20]);
    }
  });

  it('a released drag glides on with inertia and stops', () => {
    const { camera: c, g } = rig(0, 0);
    g.down({ id: 1, x: 500, y: 400, button: 0, type: 'mouse' }, 0);
    for (let i = 1; i <= 6; i++) g.move({ id: 1, x: 500 + i * 15, y: 400, button: 0, type: 'mouse' }, i * 16);
    const released = [...c.target];
    g.up(1, 6 * 16 + 4);
    settle(c, 100);
    const glide = Math.hypot(c.target[0] - released[0]!, c.target[2] - released[2]!);
    expect(glide).toBeGreaterThan(5);
    expect(c.moving).toBe(false);
  });

  it('double click flies to the point under the cursor and closer', () => {
    const { camera: c, g } = rig(0, 0, START_DISTANCE);
    const p = c.groundPoint(200, 100, H)!;
    g.doubleClick(W / 2 + 200, H / 2 + 100);
    expect(c.animating).toBe(true);
    const start = performance.now();
    settle(c, start, 2000);
    expect(c.target[0]).toBeCloseTo(p[0], 4);
    expect(c.target[2]).toBeCloseTo(p[2], 4);
    expect(c.distance).toBeLessThanOrEqual(120 + 1e-9);
    expect(c.distance).toBeCloseTo(Math.min(START_DISTANCE * 0.45, 120), 4);
  });

  it('double click when already close only recentres, it never pulls the camera back', () => {
    const { camera: c, g } = rig(0, 0, 10);
    g.doubleClick(W / 2 + 40, H / 2 + 40);
    settle(c, performance.now(), 2000);
    expect(c.distance).toBeLessThanOrEqual(10);
  });

  it('a vertical two-finger swipe tilts even when one finger reports first', () => {
    const { camera: c, g } = rig(0, 0, 200);
    g.down({ id: 1, x: 400, y: 400, button: 0, type: 'touch' }, 0);
    g.down({ id: 2, x: 600, y: 400, button: 0, type: 'touch' }, 0);
    const pitch = c.goal.pitch;
    g.move({ id: 1, x: 400, y: 412, button: 0, type: 'touch' }, 16); // first finger alone: undecided
    for (let i = 1; i <= 4; i++) {
      g.move({ id: 2, x: 600, y: 400 + i * 12, button: 0, type: 'touch' }, 16 + i * 16);
      g.move({ id: 1, x: 400, y: 412 + i * 12, button: 0, type: 'touch' }, 24 + i * 16);
    }
    expect(c.goal.pitch).not.toBeCloseTo(pitch, 3);
    expect(c.goal.distance).toBeCloseTo(200, 6);
  });

  it('wheel zooms toward the cursor', () => {
    const { camera: c, g } = rig(0, 0, 300);
    const p = c.groundPoint(-250, 150, H)!;
    g.wheel(-300, W / 2 - 250, H / 2 + 150);
    settle(c, 0);
    expect(c.distance).toBeLessThan(300);
    expect(Math.hypot(c.target[0] - p[0], c.target[2] - p[2])).toBeLessThan(Math.hypot(p[0], p[2]));
  });

  it('WASD pans at a speed scaled by the view distance', () => {
    const near = rig(0, 0, 50), far = rig(0, 0, 800);
    for (const { camera, g } of [near, far]) { g.keys(1, 0, 0, 0.05, 1); settle(camera, 0); }
    const moved = (c: Camera) => Math.hypot(c.target[0], c.target[2]);
    expect(moved(far.camera)).toBeGreaterThan(moved(near.camera) * 5);
  });

  it('touch: one finger pans, two fingers pinch-zoom and twist', () => {
    const { camera: c, g } = rig(0, 0, 200);
    g.down({ id: 1, x: 400, y: 400, button: 0, type: 'touch' }, 0);
    g.move({ id: 1, x: 460, y: 400, button: 0, type: 'touch' }, 16);
    expect(c.target[0]).not.toBe(0);
    g.down({ id: 2, x: 600, y: 400, button: 0, type: 'touch' }, 32);
    const yaw = c.goal.yaw;
    g.move({ id: 2, x: 700, y: 430, button: 0, type: 'touch' }, 48); // spread + twist
    g.move({ id: 2, x: 760, y: 470, button: 0, type: 'touch' }, 64);
    expect(c.goal.distance).toBeLessThan(200);
    expect(c.goal.yaw).not.toBeCloseTo(yaw, 3);
  });
});

describe('free fly mode', () => {
  it('switches modes from the keyboard map and looks with the left button', () => {
    const { camera: c, g } = rig(0, 0, 200);
    c.setMode('fly');
    expect(c.mode).toBe('fly');
    const action = g.down({ id: 1, x: 500, y: 400, button: 0, type: 'mouse' }, 0);
    expect(action).toBe('look');
    const yaw = c.yaw;
    g.move({ id: 1, x: 540, y: 400, button: 0, type: 'mouse' }, 16);
    expect(c.yaw).toBeCloseTo(yaw + 0.2, 6); // immediate, no damping lag
    g.up(1, 32);
    const before = [...c.flyPos];
    g.keys(1, 0, 1, 0.05, 1);
    expect(c.flyPos).not.toEqual(before);
    c.setMode('orbit');
    expect(g.down({ id: 2, x: 0, y: 0, button: 0, type: 'mouse' }, 100)).toBe('pan');
  });

  it('switching top -> fly -> top/orbit keeps target anchored on the ground instead of stranding the camera in sky fog', () => {
    const { camera: c } = rig(-53, -301, 2300);
    c.setMode('top');
    settle(c, performance.now(), 1500);
    expect(c.distance).toBeLessThanOrEqual(MAX_DISTANCE);

    // Enter free fly from high top-down view: must stay aimed at the map within usable altitude.
    c.setMode('fly');
    expect(c.flyPos[1]).toBeLessThan(600);
    expect(c.flyPos[1]).toBeGreaterThan(64);

    // Even if the user manually flies way up into the sky and looks up, returning to 2D/3D drops target back to groundY.
    c.flyPos = [-53, 2400, -301];
    c.pitch = 15 * DEG;
    c.setMode('top');
    settle(c, performance.now(), 1500);
    expect(c.target[1]).toBeCloseTo(64, 4);
    expect(c.distance).toBeLessThanOrEqual(MAX_DISTANCE);

    c.setMode('orbit');
    settle(c, performance.now(), 1500);
    expect(c.target[1]).toBeCloseTo(64, 4);
    expect(c.distance).toBeLessThanOrEqual(1200);
  });
});
