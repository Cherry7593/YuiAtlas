import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  detectInitialQuality, GUARD_RECOVER_MS, GUARD_SCALE_FLOOR, GUARD_SCALE_STEP1, GUARD_WARMUP_MS,
  FramePacer, IdleThrottle, MotionResolution, PerformanceGuard, type DeviceEnv,
} from '../src/render/adaptive';

const desktop = (over: Partial<DeviceEnv> = {}): DeviceEnv => ({
  renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11)',
  cores: 12,
  memoryGb: 16,
  coarsePointer: false,
  compactScreen: false,
  ...over,
});

describe('hardware-aware default quality detection', () => {
  it('keeps discrete GPUs, Apple Silicon and capable laptops on fancy', () => {
    expect(detectInitialQuality(desktop())).toBe('fancy');
    expect(detectInitialQuality(desktop({ renderer: 'Apple M3 Pro', cores: 12, memoryGb: 18 }))).toBe('fancy');
    expect(detectInitialQuality(desktop({ renderer: 'AMD Radeon RX 6800 XT' }))).toBe('fancy');
    expect(detectInitialQuality(desktop({ coarsePointer: true }))).toBe('fast');
  });

  it.each([null, 'WebKit WebGL', 'Intel(R) Iris(R) Xe Graphics', 'AMD Radeon 780M', 'Radeon RX Vega 8', 'Apple GPU', 'NVIDIA'])('defaults %s to fast', renderer => {
    expect(detectInitialQuality(desktop({ renderer }))).toBe('fast');
  });

  it('defaults software rasterizers, phones, low-RAM/low-core machines and weak low-RAM iGPUs to fast', () => {
    expect(detectInitialQuality(desktop({ renderer: 'Google SwiftShader' }))).toBe('fast');
    expect(detectInitialQuality(desktop({ renderer: 'llvmpipe (LLVM 15.0)' }))).toBe('fast');
    expect(detectInitialQuality(desktop({ renderer: 'Microsoft Basic Render Driver' }))).toBe('fast');
    expect(detectInitialQuality(desktop({ renderer: 'Apple GPU', coarsePointer: true, compactScreen: true }))).toBe('fast');
    expect(detectInitialQuality(desktop({ memoryGb: 2 }))).toBe('fast');
    expect(detectInitialQuality(desktop({ cores: 2 }))).toBe('fast');
    expect(detectInitialQuality(desktop({ renderer: 'Intel(R) UHD Graphics 620', cores: 4, memoryGb: 4 }))).toBe('fast');
  });
});

describe('PerformanceGuard runtime FPS guardrail', () => {
  it('ignores warmup and single GC spikes, scales resolution first, then steps quality down, and recovers when fast', () => {
    const g = new PerformanceGuard(0);
    // During warmup, even 15 FPS triggers nothing.
    for (let t = 50; t < GUARD_WARMUP_MS; t += 66) expect(g.sample(t, 66, 'fancy')).toBeNull();
    // Single 500 ms tab-switch spike is ignored.
    expect(g.sample(GUARD_WARMUP_MS + 100, 500, 'fancy')).toBeNull();

    // Sustained ~20 FPS (50 ms/frame) for GUARD_WINDOW_MS -> step 1 trims renderScale to 0.8.
    let action = null;
    let t = GUARD_WARMUP_MS + 200;
    for (let i = 0; i < 120 && !action; i++, t += 50) action = g.sample(t, 50, 'fancy');
    expect(action).toEqual({ renderScale: GUARD_SCALE_STEP1 });
    expect(g.renderScale).toBe(GUARD_SCALE_STEP1);

    // Still ~20 FPS after cooldown -> step 2 downgrades fancy -> fast with user-facing toast and resets scale to 1.0.
    action = null;
    t += GUARD_WARMUP_MS;
    for (let i = 0; i < 120 && !action; i++, t += 50) action = g.sample(t, 50, 'fancy');
    expect(action?.quality).toBe('fast');
    expect(action?.renderScale).toBe(1);
    expect(action?.toast).toContain('流畅');

    // Now on fast, if still < 28 FPS, trims scale to 0.8 then 0.75 floor, then recovers to 1.0 when >= 50 FPS.
    action = null;
    t += GUARD_WARMUP_MS;
    for (let i = 0; i < 120 && !action; i++, t += 50) action = g.sample(t, 50, 'fast');
    expect(action).toEqual({ renderScale: GUARD_SCALE_STEP1 });
    action = null;
    t += GUARD_WARMUP_MS;
    for (let i = 0; i < 120 && !action; i++, t += 50) action = g.sample(t, 50, 'fast');
    expect(action).toEqual({ renderScale: GUARD_SCALE_FLOOR });

    // Sustained 60 FPS (16 ms/frame) for GUARD_RECOVER_MS restores renderScale to 1.0.
    action = null;
    t += GUARD_WARMUP_MS;
    const end = t + GUARD_RECOVER_MS + 2000;
    for (; t < end && !action; t += 16) action = g.sample(t, 16, 'fast');
    expect(action).toEqual({ renderScale: 1 });
    expect(g.renderScale).toBe(1);
  });

  it('never overrides a manually pinned quality preset, only trims renderScale', () => {
    const g = new PerformanceGuard(0);
    g.onManualQuality(100);
    let t = 100 + GUARD_WARMUP_MS + 50;
    const actions: Array<{ renderScale: number; quality?: string }> = [];
    for (let i = 0; i < 300; i++, t += 50) {
      const a = g.sample(t, 50, 'ultra');
      if (a) actions.push(a);
    }
    expect(actions.some(a => a.quality !== undefined)).toBe(false);
    expect(g.renderScale).toBe(GUARD_SCALE_FLOOR);
  });
});

describe('IdleThrottle', () => {
  it.each([60, 120, 144, 165, 240])('budgets draws at %i Hz', hz => {
    function count(motion: boolean, loading: boolean, animated: boolean, focused = true, powerSave = false) {
      const throttle = new IdleThrottle();
      let frames = 0;
      for (let i = 0; i < hz * 10; i++) {
        if (throttle.shouldDraw(i * 1000 / hz, motion, loading, animated, focused, powerSave)) frames++;
      }
      return frames / 10;
    }
    expect(count(true, true, true)).toBe(Math.min(hz, 120));
    expect(count(true, false, false)).toBe(Math.min(hz, 120));
    expect(count(true, false, false, true, true)).toBe(60);
    expect(count(false, true, false)).toBe(30);
    expect(count(false, true, true)).toBe(30);
    expect(count(false, false, true)).toBe(5);
    expect(count(false, false, false)).toBe(0);
    expect(count(true, true, true, false)).toBe(5);
    expect(count(false, false, false, false)).toBe(0);
  });

  it('counts actual draws across multiple ring wraps and decays to zero at rest', () => {
    const idle = new IdleThrottle();
    for (let tick = 0; tick < 2400; tick++) {
      const now = tick * 1000 / 240;
      const fps = idle.drawFps(now, idle.shouldDraw(now, true, false, false, true));
      if (tick % 240 === 0 && tick > 0) expect(fps).toBe(120);
    }
    expect(idle.drawFps(11_000, false)).toBe(0);
  });

  it('draws every other tick at 240 Hz', () => {
    const idle = new IdleThrottle();
    for (let i = 0; i < 240; i++) {
      expect(idle.shouldDraw(i * 1000 / 240, true, false, false, true)).toBe(i % 2 === 0);
    }
  });

  it('keeps HUD updates at 4 Hz while still and wakes immediately for draws and dirty data', () => {
    const idle = new IdleThrottle();
    const updates = [];
    for (let i = 0; i < 240; i++) {
      if (idle.shouldUpdateHud(i * 1000 / 240, false, false)) updates.push(i);
    }
    expect(updates).toEqual([0, 60, 120, 180]);
    expect(idle.shouldUpdateHud(755, true, false)).toBe(true);
    expect(idle.shouldUpdateHud(760, false, true)).toBe(true);
    expect(idle.shouldUpdateHud(1000, false, false)).toBe(false);
    expect(idle.shouldUpdateHud(1010, false, false)).toBe(true);
  });

  it('has no grace tail, wakes on motion and never catches up after a pause', () => {
    const idle = new IdleThrottle();
    expect(idle.shouldDraw(0, true, false, false, true)).toBe(true);
    expect(idle.shouldDraw(25, false, false, false, true)).toBe(false);
    expect(idle.shouldDraw(50, true, false, false, false)).toBe(false);
    expect(idle.shouldDraw(60, true, false, false, true)).toBe(true);
    expect(idle.shouldDraw(3000, true, false, false, true)).toBe(true);
    expect(idle.shouldDraw(3005, true, false, false, true, true)).toBe(false);
    expect(idle.shouldDraw(3006, true, false, false, true)).toBe(false);
    expect(idle.shouldDraw(3009, true, false, false, true)).toBe(true);
    expect(idle.shouldDraw(3010, false, true, false, true)).toBe(false);
  });
});

it('reprojects only on drawn motion or resize and never counts a collapsed viewport as drawn', () => {
  const pacer = new FramePacer();
  const frame = { drawable: true, motion: true, resized: false, alpha: 1, loading: false, animated: false, focused: true, powerSave: false };
  const check = (now: number, drew: boolean, projected: boolean) => {
    expect(pacer.shouldDraw(now, frame)).toBe(drew);
    expect(pacer.projectionChanged).toBe(projected);
  };
  check(0, true, true);
  check(4, false, false);
  check(9, true, true);
  frame.motion = false;
  check(149, true, false); // restore sharpness without moving pins
  check(160, false, false);
  frame.loading = true;
  check(200, true, false);
  frame.loading = false;
  frame.resized = true;
  check(210, true, true);
  frame.resized = false;
  frame.drawable = false;
  check(300, false, false);
  frame.drawable = true;
  check(301, true, true); // same size as before the collapse
  check(330, false, false);
  frame.alpha = 0;
  frame.animated = true;
  check(600, false, false);
  frame.motion = true;
  check(601, true, true);
  expect(pacer.resolution.scale(1)).toBe(1);
});

it('avoids live backdrop compositing over the map at every quality', () => {
  const src = new URL('../src/', import.meta.url);
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (/\.(css|ts)$/.test(file) && !file.endsWith('.test.ts')) {
      expect(readFileSync(new URL(file, src), 'utf8'), file).not.toMatch(/backdrop-filter|backdropFilter/i);
    }
  }
});

describe('MotionResolution', () => {
  it('holds the reduced scale across short pauses and restores the guard scale after 140 ms', () => {
    const resolution = new MotionResolution();
    resolution.update(0, true, 1);
    expect(resolution.scale(1)).toBe(0.75);
    expect(resolution.scale(0.8)).toBeCloseTo(0.6);
    expect(resolution.scale(0.6)).toBe(0.5);
    resolution.update(100, true, 0.5);
    resolution.update(239, false, 1);
    expect(resolution.scale(1)).toBe(0.75);
    resolution.update(240, false, 1);
    expect(resolution.moving).toBe(false);
    expect(resolution.scale(1)).toBe(1);
    expect(resolution.scale(0.8)).toBe(0.8);
  });

  it('keeps pure overview sharp and cancels a pending 3D debounce', () => {
    const resolution = new MotionResolution();
    resolution.update(0, true, 1);
    resolution.update(10, true, 0);
    expect(resolution.scale(1)).toBe(1);
    resolution.update(20, false, 1);
    expect(resolution.moving).toBe(false);
  });
});
