import type { Camera, ViewMode } from '../render/camera';
import { clamp, type Vec3 } from '../render/math';

/**
 * BlueMap-style map controls.
 *
 * 3D / 2D / diorama: left drag pans (the ground stays under the cursor), right / middle / Shift / Ctrl drag rotates,
 * the wheel zooms toward the cursor, a double click (double tap) flies to the point and closer, WASD / arrows
 * pan at a speed that scales with the view distance. Touch: one finger pans, two fingers pinch-zoom and
 * twist, a vertical two-finger swipe tilts. Free fly: left drag (or pointer lock) looks around.
 *
 * All positions are CSS pixels relative to the viewport's top-left corner.
 */
type DragAction = 'pan' | 'rotate' | 'look';
interface PointerSample {
  id: number;
  x: number;
  y: number;
  /** 0 left, 1 middle, 2 right. */
  button: number;
  type: string;
  shift?: boolean;
  ctrl?: boolean;
}
interface Point { x: number; y: number; sx: number; sy: number; t0: number; action: DragAction; type: string }
interface Sample { t: number; dx: number; dz: number; yaw: number }

const FLING_WINDOW_MS = 100;
const FLING_STALE_MS = 60;
const TAP_SLOP = 6;
const DOUBLE_TAP_MS = 320;
/** Mouse travel that turns a click into a drag. */
const CLICK_SLOP = 4;
const LONG_PRESS_MS = 500;

export class Gestures {
  private readonly from: Vec3 = [0, 0, 0];
  private readonly to: Vec3 = [0, 0, 0];
  private pointers = new Map<number, Point>();
  private samples: Sample[] = [];
  private twoFinger: 'pending' | 'pinch' | 'tilt' | null = null;
  private lastTap: { t: number; x: number; y: number } | null = null;

  constructor(private camera: Camera, private size: () => { width: number; height: number }) {}

  get active(): number { return this.pointers.size; }

  reset(): void { this.pointers.clear(); this.samples = []; this.twoFinger = null; }

  /** Decides what a new pointer does; returns its action. */
  down(e: PointerSample, now = performance.now()): DragAction {
    const fly = this.camera.mode === 'fly';
    // Ctrl+click is the macOS secondary click, so it rotates like a right drag.
    const secondary = e.button === 1 || e.button === 2 || !!e.shift || !!e.ctrl;
    const action: DragAction = fly ? 'look' : secondary && e.type !== 'touch' ? 'rotate' : 'pan';
    this.pointers.set(e.id, { x: e.x, y: e.y, sx: e.x, sy: e.y, t0: now, action, type: e.type });
    this.samples = [];
    this.camera.cancelAnimation();
    if (this.pointers.size === 2) {
      // Both fingers measure the two-finger gesture from the moment the second one lands.
      this.twoFinger = 'pending';
      for (const p of this.pointers.values()) { p.sx = p.x; p.sy = p.y; }
    }
    return action;
  }

  move(e: PointerSample, now = performance.now()): void {
    const prev = this.pointers.get(e.id);
    if (!prev) return;
    const dx = e.x - prev.x, dy = e.y - prev.y;
    if (!dx && !dy) return;
    if (this.pointers.size >= 2) this.multi(prev, e.x, e.y);
    else if (prev.action === 'pan') this.drag(prev.x, prev.y, e.x, e.y, now);
    else {
      this.camera.rotate(dx, prev.action === 'rotate' && this.camera.mode === 'top' ? 0 : dy);
      this.record(now, 0, 0, dx * 0.005);
    }
    prev.x = e.x; prev.y = e.y;
  }

  /** Ends a pointer; a released single drag keeps gliding. Returns true for a double tap. */
  up(id: number, now = performance.now()): boolean {
    const p = this.pointers.get(id);
    if (!p) return false;
    const single = this.pointers.size === 1;
    this.pointers.delete(id);
    if (this.pointers.size < 2) this.twoFinger = null;
    if (!single) { this.samples = []; return false; }
    const recent = this.samples.filter(s => now - s.t <= FLING_WINDOW_MS);
    const last = this.samples[this.samples.length - 1];
    if (recent.length && last && now - last.t <= FLING_STALE_MS && p.action !== 'look') {
      const span = Math.max(16, now - recent[0]!.t) / 1000;
      const sum = recent.reduce((a, s) => ({ dx: a.dx + s.dx, dz: a.dz + s.dz, yaw: a.yaw + s.yaw }), { dx: 0, dz: 0, yaw: 0 });
      this.camera.fling(sum.dx / span, sum.dz / span, sum.yaw / span);
    }
    this.samples = [];
    // Double tap on touch screens (mice get the native dblclick event).
    if (p.type !== 'mouse' && Math.hypot(p.x - p.sx, p.y - p.sy) < TAP_SLOP && now - p.t0 < 300) {
      const tap = this.lastTap;
      if (tap && now - tap.t < DOUBLE_TAP_MS && Math.hypot(tap.x - p.x, tap.y - p.y) < 30) {
        this.lastTap = null;
        this.doubleClick(p.x, p.y);
        return true;
      }
      this.lastTap = { t: now, x: p.x, y: p.y };
    }
    return false;
  }

  cancel(id: number): void {
    this.pointers.delete(id);
    if (this.pointers.size < 2) this.twoFinger = null;
    this.samples = [];
  }

  /** Wheel delta in pixels (positive = away / zoom out). */
  wheel(deltaY: number, x: number, y: number): void {
    this.zoomAt(Math.exp(clamp(deltaY * 0.0015, -0.85, 0.85)), x, y);
  }

  zoomAt(factor: number, x: number, y: number): void {
    const c = this.camera;
    c.zoom(factor, c.mode === 'fly' ? null : this.ground(x, y));
  }

  /** Fly to the point under the cursor and move closer. */
  doubleClick(x: number, y: number): void {
    const c = this.camera;
    if (c.mode === 'fly') return;
    c.focusOn(this.ground(x, y) ?? c.target);
  }

  /** Held-key motion. forward/right in [-1, 1]; up only applies while flying. dt in seconds. */
  keys(forward: number, right: number, up: number, dt: number, boost: number): void {
    const c = this.camera;
    const tick = clamp(dt, 0, 0.075) * boost;
    if (c.mode === 'fly') {
      const step = 48 * tick / Math.max(1, Math.hypot(forward, right, up));
      c.move(forward * step, right * step, up * step);
      return;
    }
    if (!forward && !right) return;
    // Cross the visible area in about a second at any zoom level.
    const speed = Math.max(24, c.goal.distance * 1.1) * tick / Math.hypot(forward, right);
    const fx = Math.sin(c.yaw), fz = -Math.cos(c.yaw), rx = Math.cos(c.yaw), rz = Math.sin(c.yaw);
    c.panBy((fx * forward + rx * right) * speed, (fz * forward + rz * right) * speed);
  }

  private ground(x: number, y: number, out = this.from): Vec3 | null {
    const { width, height } = this.size();
    return this.camera.groundPoint(x - width / 2, y - height / 2, height, out);
  }

  /** Drag the ground: the world point under the previous cursor position follows the cursor. */
  private drag(x0: number, y0: number, x1: number, y1: number, now: number): void {
    const c = this.camera;
    const a = this.ground(x0, y0), b = this.ground(x1, y1, this.to);
    if (a && b) {
      let dx = a[0] - b[0], dz = a[2] - b[2];
      const max = Math.max(32, c.distance * 1.5), len = Math.hypot(dx, dz);
      if (len > max) { dx *= max / len; dz *= max / len; }
      c.panBy(dx, dz, true);
      this.record(now, dx, dz, 0);
    } else {
      c.pan(x1 - x0, y1 - y0, this.size().height);
    }
  }

  private record(t: number, dx: number, dz: number, yaw: number): void {
    this.samples.push({ t, dx, dz, yaw });
    if (this.samples.length > 32) this.samples.shift();
  }

  private multi(moving: Point, x: number, y: number): void {
    let other: Point | undefined;
    for (const p of this.pointers.values()) if (p !== moving) { other = p; break; }
    if (!other) return;
    const c = this.camera;
    if (c.mode === 'fly') {
      c.rotate((x - moving.x) / 2, (y - moving.y) / 2);
      return;
    }
    if (this.twoFinger === 'pending') {
      const ma = [x - moving.sx, y - moving.sy], mb = [other.x - other.sx, other.y - other.sy];
      const spanNow = Math.hypot(x - other.x, y - other.y), spanStart = Math.hypot(moving.sx - other.sx, moving.sy - other.sy);
      const turned = Math.abs(Math.atan2(y - other.y, x - other.x) - Math.atan2(moving.sy - other.sy, moving.sx - other.sx));
      // A clear spread / twist decides at once; a tilt needs both fingers to have reported a vertical move.
      if (Math.abs(spanNow - spanStart) >= 12 || (turned > 0.12 && turned < 2 * Math.PI - 0.12)) this.twoFinger = 'pinch';
      else if (Math.hypot(ma[0]!, ma[1]!) < 5 || Math.hypot(mb[0]!, mb[1]!) < 5) {
        moving.x = x; moving.y = y; // keep the latest position while undecided
        return;
      } else {
        const vertical = Math.sign(ma[1]!) === Math.sign(mb[1]!) && Math.abs(ma[1]! + mb[1]!) > 2 * Math.abs(ma[0]! + mb[0]!);
        this.twoFinger = vertical && c.mode !== 'top' ? 'tilt' : 'pinch';
      }
    }
    if (this.twoFinger === 'tilt') {
      c.rotate(0, (y - moving.y) / 2);
      return;
    }
    const ocx = (moving.x + other.x) / 2, ocy = (moving.y + other.y) / 2;
    const ncx = (x + other.x) / 2, ncy = (y + other.y) / 2;
    this.drag(ocx, ocy, ncx, ncy, performance.now());
    const oldSpan = Math.hypot(moving.x - other.x, moving.y - other.y), span = Math.hypot(x - other.x, y - other.y);
    if (span > 3 && oldSpan > 3) this.zoomAt(clamp(oldSpan / span, 0.5, 2), ncx, ncy);
    const turn = Math.atan2(y - other.y, x - other.x) - Math.atan2(moving.y - other.y, moving.x - other.x);
    const twist = Math.atan2(Math.sin(turn), Math.cos(turn));
    if (Math.abs(twist) > 1e-4) c.rotate(-twist / 0.005, 0);
  }
}

/** Held-key movement: WASD / arrows move, Space rises, Shift descends (E / Q kept as aliases), Ctrl boosts. */
const MOVE = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyE', 'KeyQ', 'Space', 'ShiftLeft', 'ShiftRight', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const SHIFT = ['ShiftLeft', 'ShiftRight'];
const MODES: Record<string, ViewMode> = { Digit1: 'orbit', Digit2: 'top', Digit3: 'fly', Digit4: 'diorama',
  Numpad1: 'orbit', Numpad2: 'top', Numpad3: 'fly', Numpad4: 'diorama' };
const ZOOM_IN = new Set(['Equal', 'NumpadAdd']), ZOOM_OUT = new Set(['Minus', 'NumpadSubtract']);
const BOOST = 3;

/** The map and both overlay layers fill the same CSS box. Never measure it after a pin write or per input event. */
export function observeViewport(canvas: HTMLCanvasElement, signal: AbortSignal) {
  const box = { left: 0, top: 0, width: 0, height: 0 };
  const measure = () => {
    const rect = canvas.getBoundingClientRect();
    box.left = rect.left; box.top = rect.top;
    box.width = Math.round(rect.width); box.height = Math.round(rect.height);
  };
  measure();
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  }
  window.addEventListener('resize', measure, { signal });
  window.addEventListener('scroll', measure, { signal, passive: true });
  return box;
}

/** `ground`: secondary click, or a long press on touch screens. `area`: plain click or tap. In viewport CSS pixels. */
export type MapPress = (kind: 'ground' | 'area', x: number, y: number) => void;
interface Press { id: number; x: number; y: number; kind: 'ground' | 'area'; slop: number; timer?: ReturnType<typeof setTimeout> }

/** DOM bindings for `Gestures`. All pointer distances and viewport dimensions are in CSS pixels. */
export class MapInput {
  readonly gestures: Gestures;
  private keys = new Set<string>();
  private pad = new Map<number, string>();
  private boost = false;
  private clickOrigin: [number, number] | null = null;
  /** The pointer that may still become a click; dropped for good by the first real movement, even if it returns. */
  private press: Press | null = null;

  constructor(canvas: HTMLCanvasElement, camera: Camera, setMode: (mode: ViewMode) => void, signal: AbortSignal,
    viewport: ReturnType<typeof observeViewport>, onPress: MapPress = () => {}) {
    const events = { signal };
    const g = this.gestures = new Gestures(camera, () => viewport);
    const sample = (e: PointerEvent) => ({ id: e.pointerId, x: e.clientX - viewport.left, y: e.clientY - viewport.top,
      button: e.button, type: e.pointerType, shift: e.shiftKey, ctrl: e.ctrlKey });
    canvas.addEventListener('contextmenu', e => e.preventDefault(), events);
    canvas.addEventListener('pointerdown', e => {
      if (e.button > 2 || document.pointerLockElement === canvas) return;
      if (e.button === 1) e.preventDefault(); // no middle-click autoscroll
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(e.pointerId);
      g.down(sample(e));
      this.clickOrigin = e.pointerType === 'mouse' && e.button === 0 && camera.mode === 'fly' ? [e.clientX, e.clientY] : null;
      this.endPress();
      // Middle and Shift only rotate; a primary mouse click while flying locks the pointer.
      if (g.active !== 1 || e.button === 1 || e.shiftKey || this.clickOrigin) return;
      const { id, x, y, type } = sample(e);
      const kind = e.button === 2 || e.ctrlKey ? 'ground' : 'area';
      const press: Press = this.press = { id, x, y, kind, slop: type === 'mouse' ? CLICK_SLOP : TAP_SLOP };
      if (type !== 'mouse') press.timer = setTimeout(() => { this.endPress(); onPress('ground', x, y); }, LONG_PRESS_MS);
    }, events);
    canvas.addEventListener('pointermove', e => {
      if (!g.active || document.pointerLockElement === canvas) return;
      if (this.clickOrigin && Math.hypot(e.clientX - this.clickOrigin[0], e.clientY - this.clickOrigin[1]) >= 4) this.clickOrigin = null;
      const s = sample(e), p = this.press;
      // A second mouse button joining in arrives as a move with two bits set.
      if (p && p.id === s.id && (Math.hypot(s.x - p.x, s.y - p.y) >= p.slop || (e.buttons & (e.buttons - 1)))) this.endPress();
      g.move(s);
    }, events);
    canvas.addEventListener('pointerup', e => {
      const click = this.clickOrigin && Math.hypot(e.clientX - this.clickOrigin[0], e.clientY - this.clickOrigin[1]) < 4;
      const { x, y } = sample(e), p = this.press;
      const press = p?.id === e.pointerId && Math.hypot(x - p.x, y - p.y) < p.slop ? p : null;
      this.endPress();
      const doubleTap = g.up(e.pointerId);
      this.clickOrigin = null;
      if (press && !doubleTap) onPress(press.kind, press.x, press.y);
      if (click && camera.mode === 'fly' && canvas.requestPointerLock) {
        // Browsers/embedded viewers may refuse locking; drag-to-look stays available.
        try { Promise.resolve(canvas.requestPointerLock()).catch(() => {}); } catch { /* unsupported */ }
      }
    }, events);
    const cancel = (e: PointerEvent) => { g.cancel(e.pointerId); this.clickOrigin = null; this.endPress(); };
    canvas.addEventListener('pointercancel', cancel, events);
    canvas.addEventListener('lostpointercapture', cancel, events);
    canvas.addEventListener('dblclick', e => {
      if (e.button !== 0 || camera.mode === 'fly') return;
      e.preventDefault();
      g.doubleClick(e.clientX - viewport.left, e.clientY - viewport.top);
    }, events);
    document.addEventListener('mousemove', e => {
      if (document.pointerLockElement === canvas && camera.mode === 'fly') camera.rotate(e.movementX, e.movementY);
    }, events);
    document.addEventListener('pointerlockchange', () => this.reset(), events);
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      this.endPress();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.height : 1;
      g.wheel(e.deltaY * unit, e.clientX - viewport.left, e.clientY - viewport.top);
    }, { passive: false, signal });

    document.addEventListener('keydown', e => {
      // Modifier state comes from the event itself so a Ctrl released outside the page never sticks.
      this.boost = e.ctrlKey;
      if (e.key === 'Escape') this.endPress();
      // macOS swallows keyup for keys pressed while ⌘ is down; drop held keys rather than drift.
      if (e.metaKey) { this.keys.clear(); return; }
      if (e.altKey) return;
      const t = e.target;
      if (t !== document.body && t !== document.documentElement && t !== canvas) return;
      if (e.code === 'ControlLeft' || e.code === 'ControlRight') return;
      if (!e.ctrlKey) {
        const mode = MODES[e.code];
        if (mode) { e.preventDefault(); if (!e.repeat) setMode(mode); return; }
        if (ZOOM_IN.has(e.code) || ZOOM_OUT.has(e.code)) {
          e.preventDefault(); camera.zoom(ZOOM_OUT.has(e.code) ? 1.24 : 1 / 1.24, null); return;
        }
      }
      // With Ctrl held only movement keys are claimed (Ctrl+W = boosted forward); Ctrl+1, Ctrl+= and the
      // like stay with the browser. Chromium reserves Ctrl+W outside fullscreen and may still close the tab.
      if (!MOVE.has(e.code)) return;
      e.preventDefault(); this.keys.add(e.code);
    }, events);
    window.addEventListener('keyup', e => {
      this.boost = e.ctrlKey;
      this.keys.delete(e.code);
      if (!e.shiftKey) for (const k of SHIFT) this.keys.delete(k);
      if (e.key === 'Meta') this.keys.clear();
    }, events);
    canvas.addEventListener('blur', () => { this.keys.clear(); this.boost = false; }, events);
    window.addEventListener('blur', () => this.reset(), events);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.reset(); }, events);

    for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('#flight [data-key]'))) {
      button.addEventListener('pointerdown', e => {
        e.preventDefault(); button.setPointerCapture(e.pointerId); this.pad.set(e.pointerId, button.dataset.key!);
      }, events);
      const release = (e: PointerEvent) => this.pad.delete(e.pointerId);
      button.addEventListener('pointerup', release, events);
      button.addEventListener('pointercancel', release, events);
      button.addEventListener('lostpointercapture', release, events);
      button.addEventListener('click', e => {
        // Non-pointer activation (keyboard or assistive technology) moves one step.
        if (e.detail === 0 && camera.mode === 'fly') {
          const key = button.dataset.key!;
          camera.move(key === 'KeyW' ? 4 : key === 'KeyS' ? -4 : 0, key === 'KeyD' ? 4 : key === 'KeyA' ? -4 : 0, key === 'Space' ? 4 : SHIFT.includes(key) ? -4 : 0);
        }
      }, events);
    }
  }

  reset(): void { this.gestures.reset(); this.keys.clear(); this.pad.clear(); this.boost = false; this.clickOrigin = null; this.endPress(); }

  /** The pointer held now will not count as a click. */
  endPress(): void { clearTimeout(this.press?.timer); this.press = null; }

  private held(a: string, b: string, c?: string): number {
    if (this.keys.has(a) || this.keys.has(b) || (c && this.keys.has(c))) return 1;
    if (this.pad.size) for (const key of this.pad.values()) if (key === a || key === b || key === c) return 1;
    return 0;
  }

  /** dt is elapsed seconds. Clamp long background-tab intervals before integrating motion. */
  update(dt: number): void {
    if (!this.keys.size && !this.pad.size) return;
    const f = this.held('KeyW', 'ArrowUp') - this.held('KeyS', 'ArrowDown');
    const r = this.held('KeyD', 'ArrowRight') - this.held('KeyA', 'ArrowLeft');
    const u = this.held('Space', 'KeyE') - this.held('ShiftLeft', 'ShiftRight', 'KeyQ');
    this.gestures.keys(f, r, u, dt, this.boost ? BOOST : 1);
  }
}
