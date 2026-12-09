import type { Camera, ViewMode } from '../render/camera';
import { clamp, cross, type Vec3 } from '../render/math';

type Point = { x: number; y: number; pan: boolean };
/** Held-key movement: WASD / arrows move, Space rises, Shift descends (E / Q kept as aliases), Ctrl boosts. */
const MOVE = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyE', 'KeyQ', 'Space', 'ShiftLeft', 'ShiftRight', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const SHIFT = ['ShiftLeft', 'ShiftRight'];
const MODES: Record<string, ViewMode> = { Digit1: 'orbit', Digit2: 'top', Digit3: 'fly', Numpad1: 'orbit', Numpad2: 'top', Numpad3: 'fly' };
const ZOOM_IN = new Set(['Equal', 'NumpadAdd']), ZOOM_OUT = new Set(['Minus', 'NumpadSubtract']);
const BOOST = 3;

/** All pointer distances and viewport dimensions are in CSS pixels, not framebuffer pixels. */
export class MapInput {
  private pointers = new Map<number, Point>();
  private keys = new Set<string>();
  private pad = new Map<number, string>();
  private boost = false;
  private clickOrigin: [number, number] | null = null;

  constructor(private canvas: HTMLCanvasElement, private camera: Camera, private setMode: (mode: ViewMode) => void) {
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('pointerdown', e => {
      if (e.button > 2 || document.pointerLockElement === canvas) return;
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(e.pointerId);
      // Ctrl+click is the macOS secondary click, so it pans like a right drag.
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button !== 0 || e.shiftKey || e.ctrlKey });
      this.clickOrigin = e.pointerType === 'mouse' && e.button === 0 && camera.mode === 'fly' ? [e.clientX, e.clientY] : null;
    });
    canvas.addEventListener('pointermove', e => this.drag(e));
    canvas.addEventListener('pointerup', e => {
      const click = this.pointers.has(e.pointerId) && this.clickOrigin && Math.hypot(e.clientX - this.clickOrigin[0], e.clientY - this.clickOrigin[1]) < 4;
      this.pointers.delete(e.pointerId);
      this.clickOrigin = null;
      if (click && camera.mode === 'fly' && canvas.requestPointerLock) {
        // Browsers/embedded viewers may refuse locking; drag-to-look stays available.
        try { Promise.resolve(canvas.requestPointerLock()).catch(() => {}); } catch { /* unsupported */ }
      }
    });
    const cancel = (e: PointerEvent) => { this.pointers.delete(e.pointerId); this.clickOrigin = null; };
    canvas.addEventListener('pointercancel', cancel);
    canvas.addEventListener('lostpointercapture', cancel);
    document.addEventListener('mousemove', e => {
      if (document.pointerLockElement === canvas && camera.mode === 'fly') camera.rotate(e.movementX, e.movementY);
    });
    document.addEventListener('pointerlockchange', () => this.reset());
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1;
      this.zoom(Math.exp(clamp(e.deltaY * unit * .0015, -.85, .85)), e.clientX, e.clientY);
    }, { passive: false });

    document.addEventListener('keydown', e => {
      // Modifier state comes from the event itself so a Ctrl released outside the page never sticks.
      this.boost = e.ctrlKey;
      // macOS swallows keyup for keys pressed while ⌘ is down; drop held keys rather than drift.
      if (e.metaKey) { this.keys.clear(); return; }
      if (e.altKey) return;
      const t = e.target;
      if (t !== document.body && t !== document.documentElement && t !== canvas) return;
      if (e.code === 'ControlLeft' || e.code === 'ControlRight') return;
      if (!e.ctrlKey) {
        const mode = MODES[e.code];
        if (mode) { e.preventDefault(); if (!e.repeat) this.setMode(mode); return; }
        if (ZOOM_IN.has(e.code) || ZOOM_OUT.has(e.code)) {
          e.preventDefault(); camera.zoom(ZOOM_OUT.has(e.code) ? 1.24 : 1 / 1.24, null); return;
        }
      }
      // With Ctrl held only movement keys are claimed (Ctrl+W = boosted forward); Ctrl+1, Ctrl+= and the
      // like stay with the browser. Chromium reserves Ctrl+W outside fullscreen and may still close the tab.
      if (!MOVE.has(e.code)) return;
      e.preventDefault(); this.keys.add(e.code);
    });
    window.addEventListener('keyup', e => {
      this.boost = e.ctrlKey;
      this.keys.delete(e.code);
      if (!e.shiftKey) for (const k of SHIFT) this.keys.delete(k);
      if (e.key === 'Meta') this.keys.clear();
    });
    canvas.addEventListener('blur', () => { this.keys.clear(); this.boost = false; });
    window.addEventListener('blur', () => this.reset());
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.reset(); });

    for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('#flight [data-key]'))) {
      button.addEventListener('pointerdown', e => {
        e.preventDefault(); button.setPointerCapture(e.pointerId); this.pad.set(e.pointerId, button.dataset.key!);
      });
      const release = (e: PointerEvent) => this.pad.delete(e.pointerId);
      button.addEventListener('pointerup', release);
      button.addEventListener('pointercancel', release);
      button.addEventListener('lostpointercapture', release);
      button.addEventListener('click', e => {
        // Non-pointer activation (keyboard or assistive technology) moves one step.
        if (e.detail === 0 && camera.mode === 'fly') {
          const key = button.dataset.key!;
          camera.move(key === 'KeyW' ? 4 : key === 'KeyS' ? -4 : 0, key === 'KeyD' ? 4 : key === 'KeyA' ? -4 : 0, key === 'Space' ? 4 : SHIFT.includes(key) ? -4 : 0);
        }
      });
    }
  }

  reset(): void { this.pointers.clear(); this.keys.clear(); this.pad.clear(); this.boost = false; this.clickOrigin = null; }

  private zoom(factor: number, x: number, y: number): void {
    const c = this.camera;
    let toward: Vec3 | null = null;
    if (c.mode !== 'fly') {
      // Intersect the cursor ray with the horizontal focus plane; avoid runaway near-horizon anchors.
      const rect = this.canvas.getBoundingClientRect();
      const scale = 2 * Math.tan(c.fov / 2) / Math.max(1, rect.height);
      const u = (x - rect.left - rect.width / 2) * scale, v = (rect.top + rect.height / 2 - y) * scale;
      const f = c.forward(), r = c.right(), up = cross(r, f), eye = c.eye();
      const t = (c.target[1] - eye[1]) / (f[1] + up[1] * v);
      if (t > 0 && t < c.distance * 5) toward = [eye[0] + t * (f[0] + r[0]*u + up[0]*v), c.target[1], eye[2] + t * (f[2] + r[2]*u + up[2]*v)];
    }
    c.zoom(factor, toward);
  }

  private drag(e: PointerEvent): void {
    const prev = this.pointers.get(e.pointerId);
    if (!prev || document.pointerLockElement === this.canvas) return;
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    if (this.clickOrigin && Math.hypot(e.clientX - this.clickOrigin[0], e.clientY - this.clickOrigin[1]) >= 4) this.clickOrigin = null;
    if (this.pointers.size === 2) {
      const other = Array.from(this.pointers.entries()).find(([id]) => id !== e.pointerId)![1];
      const oldSpan = Math.hypot(prev.x - other.x, prev.y - other.y);
      const span = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      if (this.camera.mode !== 'fly') this.camera.pan(dx / 2, dy / 2, this.canvas.clientHeight);
      if (span > 3 && oldSpan > 3) this.zoom(clamp(oldSpan / span, .5, 2), (e.clientX + other.x) / 2, (e.clientY + other.y) / 2);
    } else if (this.pointers.size === 1) {
      if (this.camera.mode === 'top' || (prev.pan && this.camera.mode !== 'fly')) this.camera.pan(dx, dy, this.canvas.clientHeight);
      else this.camera.rotate(dx, dy);
    }
    prev.x = e.clientX; prev.y = e.clientY;
  }

  /** dt is elapsed seconds. Clamp long background-tab intervals before integrating motion. */
  update(dt: number): void {
    if (!this.keys.size && !this.pad.size) return;
    const padKeys = Array.from(this.pad.values());
    const held = (...keys: string[]) => Number(keys.some(k => this.keys.has(k) || padKeys.includes(k)));
    const f = held('KeyW', 'ArrowUp') - held('KeyS', 'ArrowDown');
    const r = held('KeyD', 'ArrowRight') - held('KeyA', 'ArrowLeft');
    const u = held('Space', 'KeyE') - held('ShiftLeft', 'ShiftRight', 'KeyQ');
    const tick = clamp(dt, 0, .075) * (this.boost ? BOOST : 1);
    if (this.camera.mode === 'fly') {
      const step = 48 * tick / Math.max(1, Math.hypot(f, r, u));
      this.camera.move(f * step, r * step, u * step);
    } else if (f || r) this.camera.pan(-r * tick * 420, f * tick * 420, this.canvas.clientHeight);
  }
}
