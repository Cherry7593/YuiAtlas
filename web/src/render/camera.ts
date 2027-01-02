/**
 * Dual-mode camera (orbit / free-fly) plus a top-down preset and an orthographic diorama.
 *
 * Orbit and top views are damped BlueMap-style: input edits a goal pose (`goal`) and `update()` eases the
 * rendered pose toward it with frame-rate independent exponential smoothing (`1 - exp(-k·dt)`). A released
 * drag keeps a decaying velocity (inertia). Long hops use an eased fly-to animation.
 * World positions are kept in float64 on the CPU; rendering is camera-relative.
 */
import { clamp, copyVec3, length, lerp, type Vec3 } from './math';

const VIEW_MODES = ['orbit', 'top', 'fly', 'diorama'] as const;
export type ViewMode = typeof VIEW_MODES[number];
export const isViewMode = (v: unknown): v is ViewMode => (VIEW_MODES as readonly unknown[]).includes(v);

interface Pose {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
  fov: number;
}

/** A complete camera pose (`Camera.capture` / `Camera.restore`): enough to come back to the very same view. */
export interface CameraPose {
  mode: ViewMode;
  target: Vec3;
  distance: number;
  yaw: number;
  pitch: number;
  fov: number;
  flyPos: Vec3;
}

const DEG = Math.PI / 180;
const PITCH_MIN = -89.5 * DEG;
export const PITCH_MAX = 89.5 * DEG;
export const TOP_PITCH = -89.4 * DEG;
const ORBIT_FOV = 55 * DEG;
const TOP_FOV = 32 * DEG;
const FLY_FOV = 70 * DEG;
/** Opening view: high above the spawn so a dozen macro tiles fill the whole landscape at once. */
export const START_DISTANCE = 720;
export const START_PITCH = -58 * DEG;
export const MIN_DISTANCE = 6;
/**
 * Highest orbit: with the 55° orbit FOV a straight-down view spans ~1.04 × distance vertically (×aspect across),
 * so 100 000 blocks shows a whole 100k-block world on one screen. Only reachable while the 2D overview is served.
 */
export const MAX_DISTANCE = 100_000;
/** Ceiling without the 2D overview (old server, static hosting): the 3D-only far field stops here. */
export const LEGACY_MAX_DISTANCE = 6000;
/** Auto pitch turns from the oblique overview (≤ this distance)… */
export const AUTO_TOP_START = 950;
/** …to straight down (reached at this distance: the camera is then above the 2D-only height). */
export const AUTO_TOP_END = 1500;
/** Diorama: the classic isometric view (all three cube axes equally long on screen)… */
export const DIORAMA_PITCH = -Math.atan(Math.SQRT1_2);
export const DIORAMA_YAW = 45 * DEG;
/** …never flatter than this: a parallel view toward the horizon has no end, and the 3D radius does. */
export const DIORAMA_PITCH_MAX = -25 * DEG;
/** Entering from farther away moves in to here, where LOD0 and the wide shadow map fill most of the screen. */
export const DIORAMA_ENTRY_DISTANCE = 420;
/**
 * Zoom ceiling of the diorama (it shows `2 · distance · tan(fov / 2)` blocks vertically). Even straight down the eye
 * stays below `OVERVIEW_BLEND_HEIGHT`, so 3D never dissolves into the flat 2D map.
 */
export const DIORAMA_MAX_DISTANCE = 640;
/** Duration of the perspective ↔ orthographic blend (s). */
const ORTHO_BLEND_S = 0.5;
/** Smoothing rates (1/s): position + zoom, angles. */
const K_MOVE = 13;
const K_TURN = 16;
/** Inertia decay rate (1/s) after a released drag. */
const K_FLING = 4.2;
const SETTLED = 1e-4;

/** Heights a typed or linked coordinate may focus: far above or below the world there is nothing to look at. */
export const focusHeight = (y: number): number => clamp(y, -128, 700);

function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/**
 * Pitch the orbit camera settles to at a distance while the player has not set one by hand: close views
 * flatten toward building facades, far views tilt up to overlook the map. About -58° at the 720-block start.
 */
export function autoPitch(distance: number, top = true): number {
  const d = Math.max(1, distance);
  // Reach -62° at 1024 blocks so jumping to START_DISTANCE matches the initial -58° pitch.
  const t = clamp((Math.log(d) - Math.log(30)) / (Math.log(1024) - Math.log(30)), 0, 1);
  const oblique = (-22 - 40 * t) * DEG;
  if (!top) return oblique;
  // High above the map the view turns smoothly to straight down (the 2D overview reads like a map from there).
  const u = clamp((Math.log(d) - Math.log(AUTO_TOP_START)) / (Math.log(AUTO_TOP_END) - Math.log(AUTO_TOP_START)), 0, 1);
  return oblique + (TOP_PITCH - oblique) * u * u * (3 - 2 * u);
}

const wrap = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));

export class Camera {
  mode: ViewMode = 'orbit';
  target: Vec3 = [0, 64, 0];
  yaw = 35 * DEG;
  pitch = START_PITCH;
  distance = START_DISTANCE;
  fov = ORBIT_FOV;
  flyPos: Vec3 = [0, 100, 0];
  /** Rendered projection: 0 perspective, 1 orthographic (diorama), in between while switching; see `blendedProjection`. */
  ortho = 0;
  near = 0.5;
  /** Current zoom ceiling: `MAX_DISTANCE`, or `LEGACY_MAX_DISTANCE` once the 2D overview turned out unavailable. */
  maxDistance = MAX_DISTANCE;
  /** High views turn straight down (only while the 2D overview is served; see `setOverview`). */
  autoTop = true;
  /** Pose the damped orbit/top view is easing toward. */
  readonly goal: { target: Vec3; yaw: number; pitch: number; distance: number } = {
    target: [0, 64, 0], yaw: 35 * DEG, pitch: START_PITCH, distance: START_DISTANCE,
  };
  /** Zoom adapts the pitch (see `autoPitch`) until the player tilts by hand. */
  pitchFollowsZoom = true;
  private velocity: Vec3 = [0, 0, 0];
  private yawVelocity = 0;
  private lastUpdate = -1;
  private anim: { from: Pose; to: Pose; t0: number; dur: number } | null = null;
  private orbitPose: { pitch: number; fov: number } = { pitch: START_PITCH, fov: ORBIT_FOV };
  /** Reference ground height for orbit/top modes so exiting high-altitude flight returns to the map. */
  private groundY = 64;

  /** Reference plane for the HUD, terrain streaming and the overview blend. */
  referenceY(eyeY: number): number {
    return this.mode === 'fly' ? Math.min(eyeY, 64) : this.target[1];
  }

  /** Zoom ceiling of the current mode. */
  private get ceiling(): number {
    return this.mode === 'diorama' ? Math.min(DIORAMA_MAX_DISTANCE, this.maxDistance) : this.maxDistance;
  }

  /** Where `ortho` is heading. */
  private get orthoGoal(): number {
    return this.mode === 'diorama' ? 1 : 0;
  }

  private get flattestPitch(): number {
    return this.mode === 'diorama' ? DIORAMA_PITCH_MAX : -2 * DEG;
  }

  /** Far plane: the whole view plus its fogged horizon (fog ends at 1.8 × distance + 2800). */
  get far(): number {
    const d = this.mode === 'fly' ? Math.max(0, this.flyPos[1] - this.groundY) : this.distance;
    return Math.max(20000, d * 3 + 6000);
  }

  /**
   * Whether the 2D overview is served: it sets the zoom ceiling (`MAX_DISTANCE` / `LEGACY_MAX_DISTANCE`) and the
   * straight-down high view. Without it the camera behaves exactly as before the overview: a farther current, goal
   * or animated distance is pulled in.
   */
  setOverview(available: boolean): void {
    this.autoTop = available;
    this.maxDistance = available ? MAX_DISTANCE : LEGACY_MAX_DISTANCE;
    if (this.distance > this.maxDistance) this.distance = this.maxDistance;
    if (this.goal.distance > this.maxDistance) this.goal.distance = this.maxDistance;
    if (this.anim) {
      this.anim.from.distance = Math.min(this.anim.from.distance, this.maxDistance);
      this.anim.to.distance = Math.min(this.anim.to.distance, this.maxDistance);
    }
  }

  /**
   * Unit look direction. yaw 0 looks toward -Z (north), positive yaw turns toward +X... (clockwise from above).
   * `forward`, `eye` and `focus` fill and return `out` when given (per-frame callers pass a scratch vector and
   * allocate nothing); without it they return a fresh array as before.
   */
  forward(out?: Vec3): Vec3 {
    const cp = Math.cos(this.pitch);
    const x = Math.sin(this.yaw) * cp, y = Math.sin(this.pitch), z = -Math.cos(this.yaw) * cp;
    if (!out) return [x, y, z];
    out[0] = x; out[1] = y; out[2] = z;
    return out;
  }

  right(): Vec3 {
    return [Math.cos(this.yaw), 0, Math.sin(this.yaw)];
  }

  eye(out?: Vec3): Vec3 {
    const o: Vec3 = out ?? [0, 0, 0];
    if (this.mode === 'fly') return copyVec3(o, this.flyPos);
    const cp = Math.cos(this.pitch), d = this.distance;
    o[0] = this.target[0] - Math.sin(this.yaw) * cp * d;
    o[1] = this.target[1] - Math.sin(this.pitch) * d;
    o[2] = this.target[2] - -Math.cos(this.yaw) * cp * d;
    return o;
  }

  /** Point the camera "looks at" (orbit target, or a point ahead while flying). */
  focus(out?: Vec3): Vec3 {
    const o: Vec3 = out ?? [0, 0, 0];
    if (this.mode !== 'fly') return copyVec3(o, this.target);
    const cp = Math.cos(this.pitch), d = 48;
    o[0] = this.flyPos[0] + Math.sin(this.yaw) * cp * d;
    o[1] = this.flyPos[1] + Math.sin(this.pitch) * d;
    o[2] = this.flyPos[2] + -Math.cos(this.yaw) * cp * d;
    return o;
  }

  get animating(): boolean {
    return this.anim !== null;
  }

  /** True while the damped pose, inertia or an animation is still moving. */
  get moving(): boolean {
    if (this.anim || this.ortho !== this.orthoGoal) return true;
    const g = this.goal;
    return Math.abs(g.distance - this.distance) > SETTLED * this.distance || Math.abs(wrap(g.yaw - this.yaw)) > SETTLED ||
      Math.abs(g.pitch - this.pitch) > SETTLED || Math.hypot(g.target[0] - this.target[0], g.target[1] - this.target[1], g.target[2] - this.target[2]) > SETTLED ||
      length(this.velocity) > 0.01 || Math.abs(this.yawVelocity) > 1e-4;
  }

  /** Make the goal equal the rendered pose (after direct assignments) and stop any inertia. */
  settle(): void {
    copyVec3(this.goal.target, this.target);
    this.goal.yaw = this.yaw;
    this.goal.pitch = this.pitch;
    this.goal.distance = this.distance;
    this.velocity.fill(0);
    this.yawVelocity = 0;
  }

  private pose(): Pose {
    return { target: [...this.target], yaw: this.yaw, pitch: this.pitch, distance: this.distance, fov: this.fov };
  }

  /** The rendered pose right now (mid-animation included), as plain data. */
  capture(): CameraPose {
    return {
      mode: this.mode, target: [...this.target], distance: this.distance, yaw: this.yaw, pitch: this.pitch, fov: this.fov,
      flyPos: [...this.flyPos],
    };
  }

  /**
   * Jumps to a captured pose: no animation, no inertia, and zoom no longer overrides the pitch (it is the one the
   * player had). Returns false, changing nothing, unless every number is finite; ranges are clamped.
   */
  restore(p: CameraPose): boolean {
    const numbers = [...p.target, ...p.flyPos, p.distance, p.yaw, p.pitch, p.fov];
    if (!isViewMode(p.mode) || numbers.length !== 10 || !numbers.every(Number.isFinite)) return false;
    this.anim = null;
    this.mode = p.mode;
    this.ortho = this.orthoGoal;
    this.target = [p.target[0], p.target[1], p.target[2]];
    this.flyPos = [p.flyPos[0], p.flyPos[1], p.flyPos[2]];
    this.distance = clamp(p.distance, MIN_DISTANCE, this.ceiling);
    this.yaw = wrap(p.yaw);
    this.pitch = clamp(p.pitch, PITCH_MIN, p.mode === 'diorama' ? DIORAMA_PITCH_MAX : PITCH_MAX);
    this.fov = clamp(p.fov, 10 * DEG, 120 * DEG);
    this.groundY = this.target[1];
    this.pitchFollowsZoom = false;
    if (p.mode === 'orbit') this.orbitPose = { pitch: this.pitch, fov: this.fov };
    this.settle();
    return true;
  }

  private animateTo(to: Partial<Pose>, dur = 900): void {
    const from = this.pose();
    if (this.mode === 'diorama') {
      // A hop or compass click on the way in replaces that animation: take over where it was heading, within the
      // diorama's range, or the view would rest at whatever far, flat or narrow pose it had reached.
      const rest = this.anim?.to ?? from;
      to = {
        target: to.target, yaw: to.yaw ?? rest.yaw, fov: ORBIT_FOV,
        pitch: Math.min(to.pitch ?? rest.pitch, DIORAMA_PITCH_MAX), distance: Math.min(to.distance ?? rest.distance, this.ceiling),
      };
    }
    let yaw = to.yaw ?? from.yaw;
    while (yaw - from.yaw > Math.PI) yaw -= 2 * Math.PI;
    while (yaw - from.yaw < -Math.PI) yaw += 2 * Math.PI;
    this.velocity.fill(0);
    this.yawVelocity = 0;
    this.anim = {
      from,
      to: { target: to.target ?? from.target, yaw, pitch: to.pitch ?? from.pitch, distance: to.distance ?? from.distance, fov: to.fov ?? from.fov },
      t0: performance.now(),
      dur,
    };
  }

  /** Stops an animation where it is; the damped pose continues from there. */
  cancelAnimation(): void {
    if (!this.anim) return;
    this.anim = null;
    if (this.mode !== 'diorama') { this.settle(); return; }
    // Interrupted on the way in: trade a leftover fov for distance (same scale on screen), then keep easing into range.
    this.distance = Math.max(MIN_DISTANCE, this.distance * Math.tan(this.fov / 2) / Math.tan(ORBIT_FOV / 2));
    this.fov = ORBIT_FOV;
    this.settle();
    this.goal.distance = Math.min(this.goal.distance, this.ceiling);
    this.goal.pitch = Math.min(this.goal.pitch, DIORAMA_PITCH_MAX);
  }

  /** Advances animations, damping and inertia; returns true while moving. */
  update(now: number): boolean {
    const dt = this.lastUpdate < 0 ? 1 / 60 : clamp((now - this.lastUpdate) / 1000, 0, 0.1);
    this.lastUpdate = now;
    // Independent of the pose animation, so a drag that interrupts it never leaves a half-blended projection.
    const blending = this.ortho !== this.orthoGoal;
    if (blending) this.ortho = clamp(this.ortho + (this.orthoGoal ? dt : -dt) / ORTHO_BLEND_S, 0, 1);
    if (this.anim) {
      const { from, to, t0, dur } = this.anim;
      const t = clamp((now - t0) / dur, 0, 1);
      const e = easeInOut(t);
      // fly-to arcs slightly outward for long hops
      const hop = Math.hypot(to.target[0] - from.target[0], to.target[2] - from.target[2]);
      const lift = Math.sin(Math.PI * e) * Math.min(400, hop * 0.35);
      for (let i = 0; i < 3; i++) this.target[i] = lerp(from.target[i]!, to.target[i]!, e);
      this.yaw = lerp(from.yaw, to.yaw, e);
      this.pitch = lerp(from.pitch, to.pitch, e);
      // Entering the diorama from above its ceiling descends smoothly instead of snapping to it.
      this.distance = Math.min(Math.max(this.ceiling, from.distance), lerp(from.distance, to.distance, e) + lift);
      this.fov = lerp(from.fov, to.fov, e);
      if (t >= 1) this.anim = null;
      this.settle();
      return true;
    }
    if (this.mode === 'fly') return false;
    const g = this.goal;
    if (this.yawVelocity === 0 && this.velocity[0] === 0 && this.velocity[2] === 0 &&
        this.yaw === g.yaw && this.pitch === g.pitch && this.distance === g.distance &&
        this.target[0] === g.target[0] && this.target[1] === g.target[1] && this.target[2] === g.target[2]) return blending;
    // inertia keeps gliding the goal after a released drag
    const decay = Math.exp(-K_FLING * dt);
    if (length(this.velocity) > 0.01) {
      for (let i = 0; i < 3; i++) g.target[i]! += this.velocity[i]! * dt;
      for (let i = 0; i < 3; i++) this.velocity[i]! *= decay;
    } else this.velocity.fill(0);
    if (Math.abs(this.yawVelocity) > 1e-4) {
      g.yaw += this.yawVelocity * dt;
      this.yawVelocity *= decay;
    } else this.yawVelocity = 0;
    const move = 1 - Math.exp(-K_MOVE * dt), turn = 1 - Math.exp(-K_TURN * dt);
    const was = this.moving;
    for (let i = 0; i < 3; i++) this.target[i]! += (g.target[i]! - this.target[i]!) * move;
    // ease the distance in log space: zooming feels even at every scale
    this.distance = Math.exp(lerp(Math.log(this.distance), Math.log(g.distance), move));
    this.yaw += wrap(g.yaw - this.yaw) * turn;
    this.pitch += (g.pitch - this.pitch) * turn;
    if (!this.moving) {
      // snap the last fraction so a settled camera is exactly still (no endless sub-pixel replans)
      copyVec3(this.target, g.target); this.distance = g.distance; this.yaw = g.yaw; this.pitch = g.pitch;
    }
    return was;
  }

  /** Smoothly turn the camera heading back to north (yaw = 0, -Z up) along the shortest angle. */
  resetNorth(): void {
    if (this.mode === 'fly') {
      this.yaw = 0;
      this.settle();
      return;
    }
    this.animateTo({ yaw: 0 }, 350);
  }

  /** Smoothly focus a world point. */
  flyTo(p: Vec3, distance = Math.min(this.distance, 140), topMin = 220): void {
    this.groundY = p[1];
    if (this.mode === 'fly') this.setMode('orbit');
    const d = Math.min(this.ceiling, this.mode === 'top' ? Math.max(distance, topMin) : distance);
    const pitch = this.mode === 'orbit' && this.pitchFollowsZoom ? autoPitch(d, this.autoTop) : undefined;
    this.animateTo({ target: [...p], distance: d, pitch });
  }

  /** Double-click focus: fly to a point and move closer (0.45× the distance, at most 120 blocks away, never farther). */
  focusOn(p: Vec3): void {
    const d = Math.min(this.distance, clamp(this.distance * 0.45, 24, 120));
    this.flyTo(p, d, Math.min(40, this.distance));
  }

  jumpTo(p: Vec3, distance = this.distance): void {
    if (this.mode === 'diorama') {
      this.pitch = Math.min(this.anim?.to.pitch ?? this.pitch, DIORAMA_PITCH_MAX);
      this.fov = ORBIT_FOV;
    }
    this.anim = null;
    this.groundY = p[1];
    this.target = [...p];
    this.distance = Math.min(this.ceiling, distance);
    if (this.mode === 'orbit' && this.pitchFollowsZoom) this.pitch = autoPitch(distance, this.autoTop);
    if (this.mode === 'fly') this.flyPos = [...p];
    this.settle();
  }

  setMode(mode: ViewMode): void {
    if (mode === this.mode) return;
    const prev = this.mode;
    const prevFov = this.fov;
    this.anim = null;
    this.settle();
    if (prev === 'fly') {
      // Anchor the orbit target back onto the ground plane so leaving high-altitude flight
      // never traps 2D/3D views up in the sky fog.
      const f = this.forward();
      const above = this.flyPos[1] - this.groundY;
      let d: number;
      if (f[1] < -0.1 && above > MIN_DISTANCE) {
        const hit = above / -f[1];
        if (hit <= 1600) {
          this.target = [this.flyPos[0] + f[0] * hit, this.groundY, this.flyPos[2] + f[2] * hit];
          d = clamp(hit, MIN_DISTANCE, this.maxDistance);
        } else {
          const horiz = Math.min(hit, 600);
          const fx = Math.sin(this.yaw), fz = -Math.cos(this.yaw);
          this.target = [this.flyPos[0] + fx * horiz, this.groundY, this.flyPos[2] + fz * horiz];
          d = clamp(Math.hypot(horiz, Math.min(above, 700)), MIN_DISTANCE, START_DISTANCE);
        }
      } else {
        const ahead = clamp(Math.max(above, 60), 60, 400);
        const fx = Math.sin(this.yaw), fz = -Math.cos(this.yaw);
        this.target = [this.flyPos[0] + fx * ahead, this.groundY, this.flyPos[2] + fz * ahead];
        d = clamp(Math.hypot(ahead, Math.max(above, 40)), MIN_DISTANCE, START_DISTANCE);
      }
      this.distance = d;
      this.settle();
    } else {
      this.groundY = this.target[1];
    }
    if (prev === 'orbit') this.orbitPose = { pitch: this.pitch, fov: this.fov };
    this.mode = mode;
    if (mode === 'fly') {
      this.ortho = 0;
      const fovScale = Math.tan(prevFov / 2) / Math.tan(FLY_FOV / 2);
      const flyDist = clamp(this.distance * fovScale, MIN_DISTANCE, 600);
      this.fov = FLY_FOV;
      if (this.pitch < -60 * DEG) this.pitch = -35 * DEG;
      const f = this.forward();
      this.flyPos = [
        this.target[0] - f[0] * flyDist,
        this.target[1] - f[1] * flyDist,
        this.target[2] - f[2] * flyDist,
      ];
      this.settle();
    } else if (mode === 'top') {
      const fovScale = Math.tan(prevFov / 2) / Math.tan(TOP_FOV / 2);
      const dist = clamp(Math.max(this.distance * fovScale, 260), MIN_DISTANCE, this.maxDistance);
      this.animateTo({ pitch: TOP_PITCH, fov: TOP_FOV, distance: dist }, 800);
    } else if (mode === 'diorama') {
      const fovScale = Math.tan(prevFov / 2) / Math.tan(ORBIT_FOV / 2);
      const dist = clamp(this.distance * fovScale, MIN_DISTANCE, DIORAMA_ENTRY_DISTANCE);
      this.animateTo({ yaw: DIORAMA_YAW, pitch: DIORAMA_PITCH, fov: ORBIT_FOV, distance: dist }, 800);
    } else {
      const nextFov = this.orbitPose.fov || ORBIT_FOV;
      const fovScale = Math.tan(prevFov / 2) / Math.tan(nextFov / 2);
      const dist = clamp(this.distance * fovScale, MIN_DISTANCE, this.maxDistance);
      // The diorama's tilt is its own: 3D comes back at the pitch it would have had.
      const pitch = prev === 'diorama' && this.pitchFollowsZoom ? autoPitch(dist, this.autoTop)
        : prev === 'fly' ? this.pitch : Math.max(this.orbitPose.pitch, -70 * DEG);
      this.animateTo({ pitch: Math.min(pitch, -12 * DEG), fov: nextFov, distance: dist }, 800);
    }
  }

  /** Pointer-driven turn in pixels. Orbit/top are damped; fly looks immediately. */
  rotate(dx: number, dy: number): void {
    this.cancelAnimation();
    this.yawVelocity = 0;
    if (this.mode === 'fly') {
      this.yaw += dx * 0.005;
      this.pitch = clamp(this.pitch - dy * 0.005, PITCH_MIN, PITCH_MAX);
      this.settle();
      return;
    }
    this.goal.yaw += dx * 0.005;
    if (this.mode !== 'top' && dy !== 0) {
      this.goal.pitch = clamp(this.goal.pitch - dy * 0.005, PITCH_MIN, this.flattestPitch);
      if (this.mode === 'orbit') this.pitchFollowsZoom = false;
    }
  }

  /** Pans the orbit target by screen-space pixels (keyboard, fallback). */
  pan(dx: number, dy: number, viewportH: number): void {
    this.cancelAnimation();
    const scale = (2 * this.goal.distance * Math.tan(this.fov / 2)) / Math.max(1, viewportH);
    const r = this.right();
    // ground-plane forward (top view uses the camera's up vector projection)
    const fx = Math.sin(this.yaw);
    const fz = -Math.cos(this.yaw);
    this.goal.target[0] += (-dx * r[0] + dy * fx) * scale;
    this.goal.target[2] += (-dx * r[2] + dy * fz) * scale;
  }

  /** Moves the target by a world-space delta. `immediate` keeps a dragged ground point glued to the cursor. */
  panBy(dx: number, dz: number, immediate = false): void {
    this.cancelAnimation();
    this.velocity.fill(0);
    this.goal.target[0] += dx;
    this.goal.target[2] += dz;
    if (immediate) { this.target[0] += dx; this.target[2] += dz; }
  }

  /** Releases a drag with a world-space velocity (blocks/s) and/or a yaw velocity (rad/s). */
  fling(vx: number, vz: number, yawRate = 0): void {
    if (this.mode === 'fly') return;
    const cap = Math.max(200, this.goal.distance * 6);
    const speed = Math.hypot(vx, vz);
    const k = speed > cap ? cap / speed : 1;
    this.velocity = [vx * k, 0, vz * k];
    this.yawVelocity = clamp(yawRate, -6, 6);
  }

  /** Zoom by factor toward a world point (null → orbit target). */
  zoom(factor: number, toward: Vec3 | null): void {
    this.cancelAnimation();
    if (this.mode === 'fly') {
      const f = this.forward();
      const step = (1 - factor) * 60;
      for (let i = 0; i < 3; i++) this.flyPos[i]! += f[i]! * step;
      return;
    }
    const g = this.goal;
    const next = clamp(g.distance * factor, MIN_DISTANCE, this.ceiling);
    const k = 1 - next / g.distance;
    if (toward) {
      for (let i = 0; i < 3; i++) g.target[i]! += (toward[i]! - g.target[i]!) * k;
    }
    // Zooming out past the top-down band hands the pitch back to the zoom (a hand tilt made lower down would
    // otherwise keep the overview oblique); zooming in again then flattens it naturally.
    if (this.autoTop && factor > 1 && next >= AUTO_TOP_END && g.distance < AUTO_TOP_END) this.pitchFollowsZoom = true;
    g.distance = next;
    if (this.mode === 'orbit' && this.pitchFollowsZoom) g.pitch = autoPitch(next, this.autoTop);
  }

  /**
   * World point on the horizontal plane through the orbit target under a viewport position (pixels from
   * the viewport centre, +y down). Null near or above the horizon. Same ray as `Renderer.ray`: it leaves the eye plane
   * `ortho · distance` off centre and fans out by the perspective remainder.
   */
  groundPoint(px: number, py: number, viewportH: number, out?: Vec3): Vec3 | null {
    const scale = 2 * Math.tan(this.fov / 2) / Math.max(1, viewportH);
    const u = px * scale, v = -py * scale;
    const keep = 1 - this.ortho, shift = this.ortho * this.distance;
    // forward + keep·(u·right + v·up), expanded so a drag needs no temporary ray vectors.
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const dy = sp + cp * v * keep;
    if (dy > -1e-4) return null;
    const eye = this.eye(out);
    const plane = this.mode === 'fly' ? Math.min(eye[1] - 1, 64) : this.target[1];
    const t = (plane - eye[1] - shift * cp * v) / dy;
    const reach = Math.max(this.distance, 60) * 6;
    // `spread` is clip w: how far one unit of u / v reaches sideways at depth t. Parallel rays may meet the ground behind the eye.
    const spread = keep * t + shift;
    if (!(spread > 0) || t * t * (1 + keep * keep * (u * u + v * v)) > reach * reach) return null;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw), ahead = t * cp - spread * sp * v, side = spread * u;
    eye[0] += sy * ahead + cy * side;
    eye[1] = plane;
    eye[2] += -cy * ahead + sy * side;
    return eye;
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
