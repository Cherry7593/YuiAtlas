import type { Quality } from './renderer';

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
const STRONG_GPU = /nvidia|geforce|rtx|gtx|quadro|radeon rx|radeon pro|\brx \d|\barc a\d|apple m\d/i;
const WEAK_IGPU = /intel.*(hd graphics|uhd graphics|gma)|\biris\(tm\) graphics 5|vega [368]\b|mali-[4t]|mali-g[35]|adreno \(tm\) [2345]|powervr/i;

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

/**
 * Picks a sensible default quality on first visit (before the user saves a manual choice):
 * - Discrete GPUs / Apple Silicon / capable desktops stay on `fancy` (no compromise).
 * - Software rasterizers, phones, <= 2 GB RAM, <= 2 cores, or weak low-RAM integrated GPUs start in `fast`.
 */
export function detectInitialQuality(env: DeviceEnv): Quality {
  const gpu = env.renderer ?? '';
  if (gpu && SOFTWARE_GPU.test(gpu)) return 'fast';
  if (env.memoryGb !== undefined && env.memoryGb <= 2) return 'fast';
  if (env.cores !== undefined && env.cores <= 2) return 'fast';
  if (env.coarsePointer && env.compactScreen) return 'fast';
  if (gpu && STRONG_GPU.test(gpu)) return 'fancy';
  if (gpu && WEAK_IGPU.test(gpu) && ((env.memoryGb !== undefined && env.memoryGb <= 4) || (env.cores !== undefined && env.cores <= 4))) {
    return 'fast';
  }
  return 'fancy';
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
export const GUARD_LOW_FPS = 28;
export const GUARD_RECOVER_FPS = 50;
export const GUARD_RECOVER_MS = 5000;
export const GUARD_SCALE_STEP1 = 0.8;
export const GUARD_SCALE_FLOOR = 0.75;

export interface GuardAction {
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
            ? '检测到设备较吃力，已自动切换流畅模式（面板可随时切回）'
            : '检测到帧率偏低，已自动切换光影模式（面板可随时切回）',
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

export const IDLE_DELAY_MS = 800;
export const IDLE_INTERVAL_MS = 100;

/**
 * Throttles redraws to ~10 FPS when the camera, fades and streaming are completely quiet for 800 ms,
 * preventing thermal throttling on laptops and phones while waking on the very first active frame.
 */
export class IdleThrottle {
  private lastActive = -Infinity;
  private lastDraw = -Infinity;
  idle = false;

  /** Returns whether this rAF tick should render a frame. */
  shouldDraw(now: number, active: boolean): boolean {
    if (active) {
      this.lastActive = now;
      this.lastDraw = now;
      this.idle = false;
      return true;
    }
    if (now - this.lastActive < IDLE_DELAY_MS) {
      this.lastDraw = now;
      this.idle = false;
      return true;
    }
    this.idle = true;
    if (now - this.lastDraw >= IDLE_INTERVAL_MS) {
      this.lastDraw = now;
      return true;
    }
    return false;
  }
}
