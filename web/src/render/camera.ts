/**
 * Dual-mode camera (orbit / free-fly) plus a top-down preset, with eased fly-to animations.
 * World positions are kept in float64 on the CPU; rendering is camera-relative.
 */
import { clamp, type Vec3 } from './math';

export type ViewMode = 'orbit' | 'top' | 'fly';

interface Pose {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
  fov: number;
}

const DEG = Math.PI / 180;
export const PITCH_MIN = -89.5 * DEG;
export const PITCH_MAX = 89.5 * DEG;
const TOP_PITCH = -89.4 * DEG;

function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

export class Camera {
  mode: ViewMode = 'orbit';
  target: Vec3 = [0, 64, 0];
  yaw = 35 * DEG;
  pitch = -38 * DEG;
  distance = 180;
  fov = 55 * DEG;
  flyPos: Vec3 = [0, 100, 0];
  near = 0.5;
  far = 6000;
  private anim: { from: Pose; to: Pose; t0: number; dur: number } | null = null;
  private orbitPose: { pitch: number; fov: number } = { pitch: -38 * DEG, fov: 55 * DEG };

  /** Unit look direction. yaw 0 looks toward -Z (north), positive yaw turns toward +X... (clockwise from above). */
  forward(): Vec3 {
    const cp = Math.cos(this.pitch);
    return [Math.sin(this.yaw) * cp, Math.sin(this.pitch), -Math.cos(this.yaw) * cp];
  }

  right(): Vec3 {
    return [Math.cos(this.yaw), 0, Math.sin(this.yaw)];
  }

  eye(): Vec3 {
    if (this.mode === 'fly') return [...this.flyPos];
    const f = this.forward();
    return [this.target[0] - f[0] * this.distance, this.target[1] - f[1] * this.distance, this.target[2] - f[2] * this.distance];
  }

  /** Point the camera "looks at" (orbit target, or a point ahead while flying). */
  focus(): Vec3 {
    if (this.mode !== 'fly') return [...this.target];
    const f = this.forward();
    const d = 48;
    return [this.flyPos[0] + f[0] * d, this.flyPos[1] + f[1] * d, this.flyPos[2] + f[2] * d];
  }

  get animating(): boolean {
    return this.anim !== null;
  }

  private pose(): Pose {
    return { target: [...this.target], yaw: this.yaw, pitch: this.pitch, distance: this.distance, fov: this.fov };
  }

  private animateTo(to: Partial<Pose>, dur = 900): void {
    const from = this.pose();
    let yaw = to.yaw ?? from.yaw;
    while (yaw - from.yaw > Math.PI) yaw -= 2 * Math.PI;
    while (yaw - from.yaw < -Math.PI) yaw += 2 * Math.PI;
    this.anim = {
      from,
      to: { target: to.target ?? from.target, yaw, pitch: to.pitch ?? from.pitch, distance: to.distance ?? from.distance, fov: to.fov ?? from.fov },
      t0: performance.now(),
      dur,
    };
  }

  cancelAnimation(): void {
    this.anim = null;
  }

  /** Advances animations; returns true while moving. */
  update(now: number): boolean {
    if (!this.anim) return false;
    const { from, to, t0, dur } = this.anim;
    const t = clamp((now - t0) / dur, 0, 1);
    const e = easeInOut(t);
    // fly-to arcs slightly outward for long hops
    const hop = Math.hypot(to.target[0] - from.target[0], to.target[2] - from.target[2]);
    const lift = Math.sin(Math.PI * e) * Math.min(400, hop * 0.35);
    for (let i = 0; i < 3; i++) this.target[i] = from.target[i]! + (to.target[i]! - from.target[i]!) * e;
    this.yaw = from.yaw + (to.yaw - from.yaw) * e;
    this.pitch = from.pitch + (to.pitch - from.pitch) * e;
    this.distance = from.distance + (to.distance - from.distance) * e + lift;
    this.fov = from.fov + (to.fov - from.fov) * e;
    if (t >= 1) this.anim = null;
    return true;
  }

  /** Smoothly focus a world point. */
  flyTo(p: Vec3, distance = Math.min(this.distance, 140)): void {
    if (this.mode === 'fly') this.setMode('orbit');
    this.animateTo({ target: p, distance: this.mode === 'top' ? Math.max(distance, 220) : distance });
  }

  jumpTo(p: Vec3, distance = this.distance): void {
    this.anim = null;
    this.target = [...p];
    this.distance = distance;
    if (this.mode === 'fly') this.flyPos = [...p];
  }

  setMode(mode: ViewMode): void {
    if (mode === this.mode) return;
    const prev = this.mode;
    if (prev === 'fly') {
      // resume orbiting around a point ahead of the flying camera
      const f = this.forward();
      const d = 60;
      this.target = [this.flyPos[0] + f[0] * d, this.flyPos[1] + f[1] * d, this.flyPos[2] + f[2] * d];
      this.distance = d;
    }
    if (prev === 'orbit') this.orbitPose = { pitch: this.pitch, fov: this.fov };
    this.mode = mode;
    if (mode === 'fly') {
      this.anim = null;
      this.flyPos = this.eyeFor(prev);
      this.fov = 70 * DEG;
      if (this.pitch < -60 * DEG) this.pitch = -35 * DEG;
    } else if (mode === 'top') {
      this.animateTo({ pitch: TOP_PITCH, fov: 32 * DEG, distance: Math.max(this.distance * 1.6, 260) }, 800);
    } else {
      const pitch = prev === 'top' ? Math.max(this.orbitPose.pitch, -70 * DEG) : this.pitch;
      this.animateTo({ pitch: Math.min(pitch, -12 * DEG), fov: this.orbitPose.fov || 55 * DEG, distance: prev === 'top' ? this.distance / 1.6 : this.distance }, 800);
    }
  }

  private eyeFor(mode: ViewMode): Vec3 {
    const m = this.mode;
    this.mode = mode;
    const e = this.eye();
    this.mode = m;
    return e;
  }

  rotate(dx: number, dy: number): void {
    this.anim = null;
    this.yaw += dx * 0.005;
    if (this.mode !== 'top') this.pitch = clamp(this.pitch - dy * 0.005, PITCH_MIN, this.mode === 'fly' ? PITCH_MAX : -2 * DEG);
  }

  /** Pans the orbit target by screen-space pixels. */
  pan(dx: number, dy: number, viewportH: number): void {
    this.anim = null;
    const scale = (2 * this.distance * Math.tan(this.fov / 2)) / Math.max(1, viewportH);
    const r = this.right();
    // ground-plane forward (top view uses the camera's up vector projection)
    const fx = Math.sin(this.yaw);
    const fz = -Math.cos(this.yaw);
    this.target[0] += (-dx * r[0] + dy * fx) * scale;
    this.target[2] += (-dx * r[2] + dy * fz) * scale;
  }

  /** Zoom by factor toward a world point (null → orbit target). */
  zoom(factor: number, toward: Vec3 | null): void {
    this.anim = null;
    if (this.mode === 'fly') {
      const f = this.forward();
      const step = (1 - factor) * 60;
      for (let i = 0; i < 3; i++) this.flyPos[i]! += f[i]! * step;
      return;
    }
    const next = clamp(this.distance * factor, 6, 4000);
    const k = 1 - next / this.distance;
    if (toward) {
      for (let i = 0; i < 3; i++) this.target[i]! += (toward[i]! - this.target[i]!) * k;
    }
    this.distance = next;
  }

  /** Free-fly translation in camera space (blocks). */
  move(forward: number, right: number, up: number): void {
    const f = this.forward();
    const r = this.right();
    this.flyPos[0] += f[0] * forward + r[0] * right;
    this.flyPos[1] += f[1] * forward + up;
    this.flyPos[2] += f[2] * forward + r[2] * right;
  }
}
