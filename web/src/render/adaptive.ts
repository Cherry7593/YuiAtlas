import { t } from '../ui/i18n';
export type Quality = 'ultra' | 'fancy' | 'fast';

export interface DeviceEnv {
  /** Unmasked WebGL renderer string, or null when unavailable. */
  renderer: string | null;
  /** Logical CPU cores (`navigator.hardwareConcurrency`). */
  cores: number | undefined;
  /** Approximate device memory in GiB (`navigator.deviceMemory`). */
  memoryGb: number | undefined;
  /** Coarse touch input (phones / tablets). */
  coarsePointer: boolean;
  /** Compact mobile viewport (`<= 760px`). */
  compactScreen: boolean;
}

const SOFTWARE_GPU = /swiftshader|llvmpipe|softpipe|microsoft basic render|warp|subzero/i;
const STRONG_GPU = /\b(?:rtx\s*\d{4}|gtx\s*1[06]\d{2}|rx\s*[5-9]\d{3}|arc(?:\(tm\))?\s+[ab]\d{3}|apple m\d)/i;

/** Reads the unmasked GPU renderer string safely without throwing on privacy-hardened browsers. */
export function detectGpuRenderer(gl: WebGL2RenderingContext): string | null {
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      const r = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (typeof r === 'string' && r.trim()) return r.trim();
    }
    const fallback = gl.getParameter(gl.RENDERER);
    return typeof fallback === 'string' && fallback.trim() ? fallback.trim() : null;
  } catch {
    return null;
  }
}

/** Collects browser capability hints for first-visit quality auto-selection. */
export function currentDeviceEnv(gpuRenderer: string | null): DeviceEnv {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }) : undefined;
  const mm = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null;
  return {
    renderer: gpuRenderer,
    cores: nav?.hardwareConcurrency,
    memoryGb: nav?.deviceMemory,
    coarsePointer: mm ? mm('(pointer: coarse)').matches : false,
    compactScreen: mm ? mm('(max-width: 760px)').matches : false,
  };
}

/** Only opt into shadows on positively identified capable desktop GPUs. */
export function detectInitialQuality(env: DeviceEnv): Quality {
  const gpu = env.renderer ?? '';
  if (gpu && SOFTWARE_GPU.test(gpu)) return 'fast';
  if (env.memoryGb !== undefined && env.memoryGb <= 2) return 'fast';
  if (env.cores !== undefined && env.cores <= 2) return 'fast';
  if (env.coarsePointer) return 'fast';
  return STRONG_GPU.test(gpu) ? 'fancy' : 'fast';
}

/** Whether to request WebGL MSAA: skip on phones and <= 4 GB devices to save tile-GPU fillrate. */
export function shouldUseAntialias(): boolean {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }) : undefined;
  if (nav?.deviceMemory !== undefined && nav.deviceMemory <= 4) return false;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches && window.matchMedia('(max-width: 760px)').matches) return false;
  }
  return true;
}

export const GUARD_WARMUP_MS = 2500;
export const GUARD_WINDOW_MS = 2500;
const GUARD_LOW_FPS = 28;
const GUARD_RECOVER_FPS = 50;
export const GUARD_RECOVER_MS = 5000;
export const GUARD_SCALE_STEP1 = 0.8;
export const GUARD_SCALE_FLOOR = 0.75;

interface GuardAction {
  renderScale: number;
  quality?: Quality;
  toast?: string;
}

/**
 * Runtime FPS guardrail that prevents weaker machines from getting stuck at low FPS:
 * 1. Sustains < 28 active FPS for 2.5 s -> gently trims renderScale to 0.8 (36% fewer pixels).
 * 2. Still < 28 FPS for another 2.5 s -> steps quality down (`ultra -> fancy -> fast`, unless the user
 *    explicitly pinned a preset in the panel), or lowers renderScale to 0.75 when already in `fast`.
 * 3. Sustains >= 50 active FPS for 5 s while scaled down -> restores renderScale back to 1.0.
 */
export class PerformanceGuard {
  renderScale = 1;
  private userPinned = false;
  private cooldownUntil = -Infinity;
  private lowStart = -1;
  private highStart = -1;
  private emaMs = 16.7;

  constructor(now = 0) {
    this.cooldownUntil = now + GUARD_WARMUP_MS;
  }

  /** Called when the user explicitly selects a quality preset in the HUD. */
  onManualQuality(now: number): void {
    this.userPinned = true;
    this.renderScale = 1;
    this.lowStart = -1;
    this.highStart = -1;
    this.emaMs = 16.7;
    this.cooldownUntil = now + GUARD_WARMUP_MS;
  }

  /** Resets timers after a world switch or tab hide so transient pauses never trigger false downgrades. */
  resetWindow(now: number): void {
    this.lowStart = -1;
    this.highStart = -1;
    this.cooldownUntil = Math.max(this.cooldownUntil, now + 1200);
  }

  /** Feeds one active (non-idle-throttled) rendered frame duration in ms. */
  sample(now: number, dtMs: number, quality: Quality): GuardAction | null {
    // Ignore tab-switch / GC spikes (> 250 ms) and tiny sub-ms bursts.
    if (dtMs <= 0 || dtMs > 250) return null;
    this.emaMs += (dtMs - this.emaMs) * 0.12;
    if (now < this.cooldownUntil) return null;

    const fps = 1000 / Math.max(1, this.emaMs);
    if (fps < GUARD_LOW_FPS) {
      this.highStart = -1;
      if (this.lowStart < 0) { this.lowStart = now; return null; }
      if (now - this.lowStart < GUARD_WINDOW_MS) return null;
      this.lowStart = -1;

      if (this.renderScale > GUARD_SCALE_STEP1 + 0.01) {
        this.renderScale = GUARD_SCALE_STEP1;
        this.cooldownUntil = now + GUARD_WARMUP_MS;
        return { renderScale: this.renderScale };
      }
      if (!this.userPinned && quality !== 'fast') {
        const next: Quality = quality === 'ultra' ? 'fancy' : 'fast';
        this.renderScale = 1;
        this.emaMs = 16.7;
        this.cooldownUntil = now + GUARD_WARMUP_MS;
        return {
          renderScale: this.renderScale,
          quality: next,
          toast: next === 'fast'
            ? t('toastGuardFast')
            : t('toastGuardFancy'),
        };
      }
      if (this.renderScale > GUARD_SCALE_FLOOR + 0.01) {
        this.renderScale = GUARD_SCALE_FLOOR;
        this.cooldownUntil = now + GUARD_WARMUP_MS;
        return { renderScale: this.renderScale };
      }
      this.cooldownUntil = now + GUARD_WARMUP_MS;
      return null;
    }

    this.lowStart = -1;
    if (this.renderScale < 0.999 && fps >= GUARD_RECOVER_FPS) {
      if (this.highStart < 0) { this.highStart = now; return null; }
      if (now - this.highStart >= GUARD_RECOVER_MS) {
        this.renderScale = 1;
        this.highStart = -1;
        this.cooldownUntil = now + GUARD_WARMUP_MS;
        return { renderScale: this.renderScale };
      }
    } else {
      this.highStart = -1;
    }
    return null;
  }
}

const DRAW_FPS = { motion: 120, powerSave: 60, loading: 30, idle: 5 } as const;
const MOTION_SETTLE_MS = 140;

/** Debounce buffer resizes and shadow refreshes, never the frame rate. */
export class MotionResolution {
  private until = -Infinity;
  moving = false;

  update(now: number, motion: boolean, alpha: number): void {
    if (alpha === 0) this.until = -Infinity;
    else if (motion) this.until = now + MOTION_SETTLE_MS;
    this.moving = now < this.until;
  }

  scale(base: number): number {
    return Math.max(0.5, base * (this.moving ? 0.75 : 1));
  }
}

/** Reused by the viewer; motion and resize are relative to the last *drawn* frame. */
interface FrameInput {
  drawable: boolean;
  motion: boolean;
  resized: boolean;
  alpha: number;
  loading: boolean;
  animated: boolean;
  focused: boolean;
  powerSave: boolean;
}

/** Keep the resolution debounce and overlay projection on the same clock as terrain draws. */
export class FramePacer {
  readonly idle = new IdleThrottle();
  readonly resolution = new MotionResolution();
  private lastDrawMoving = false;
  private resumePending = false;
  projectionChanged = false;

  shouldDraw(now: number, f: FrameInput): boolean {
    this.projectionChanged = false;
    if (!f.drawable) {
      // Pins may be dirtied while the viewport is collapsed. Reproject even if the same size returns.
      this.resumePending = true;
      return false;
    }
    this.resolution.update(now, f.motion && f.focused, f.alpha);
    const restoring = this.lastDrawMoving && !this.resolution.moving;
    const reproject = f.motion || f.resized || this.resumePending;
    if (!this.idle.shouldDraw(now, reproject || restoring, f.loading, f.animated && f.alpha > 0, f.focused, f.powerSave)) return false;
    this.resumePending = false;
    this.lastDrawMoving = this.resolution.moving;
    this.projectionChanged = reproject;
    return true;
  }
}

/**
 * Keep the fractional deadline across refreshes (e.g. alternating 2/3 ticks on 144 Hz).
 * Never bank missed draws during a stall or a quiet period.
 */
export class IdleThrottle {
  private lastDraw = -Infinity;
  private deadline = -Infinity;
  private rate = 0;

  private lastHud = -Infinity;
  private readonly draws = new Float64Array(DRAW_FPS.motion + 2);
  private head = 0;
  private count = 0;

  /** Draws in (now − 1 s, now], not rAF ticks. Leave room for rounding at both ends. */
  drawFps(now: number, drew: boolean): number {
    const ring = this.draws;
    while (this.count && ring[this.head]! <= now - 1000) {
      this.head = (this.head + 1) % ring.length;
      this.count--;
    }
    if (drew) {
      ring[(this.head + this.count) % ring.length] = now;
      if (this.count < ring.length) this.count++;
      else this.head = (this.head + 1) % ring.length;
    }
    return this.count;
  }

  /** Keep the rolling FPS display alive even when terrain stops drawing entirely. */
  shouldUpdateHud(now: number, drew: boolean, dirty: boolean): boolean {
    if (!drew && !dirty && now - this.lastHud < 250) return false;
    this.lastHud = now;
    return true;
  }

  /** Returns whether this rAF tick should render a frame. */
  shouldDraw(now: number, motion: boolean, loading: boolean, animated: boolean, focused: boolean, powerSave = false): boolean {
    if (!motion && !loading && !animated) return false;
    const rate = !focused ? DRAW_FPS.idle : motion ? (powerSave ? DRAW_FPS.powerSave : DRAW_FPS.motion)
      : loading ? DRAW_FPS.loading : DRAW_FPS.idle;
    const interval = 1000 / rate;
    const due = rate === this.rate ? this.deadline : this.lastDraw + interval;
    if (now + 0.25 < due) return false; // rAF timestamps are rounded
    this.deadline = (now - due >= interval ? now : due) + interval;
    this.rate = rate;
    this.lastDraw = now;
    return true;
  }
}
