import type { ViewMode } from '../camera';
import { clamp, lerp, mat4, multiply, normalize, ortho, smoothstep, viewRotation, type Mat4, type Vec3 } from '../math';

/** Shadow map edge of the `ultra` preset (and the reference resolution of the depth bias). */
export const SHADOW_SIZE = 2048;
/** `fancy` renders a quarter of the shadow texels: 75 % less shadow-pass fill and 12 MiB less depth storage. */
export const SHADOW_SIZE_FANCY = 1024;
export const SHADOW_RADIUS = 160;
/** Diorama views wider than the normal map: twice the area edge, about as far as their LOD0 casters reach. */
export const SHADOW_RADIUS_WIDE = 320;
const WIDE_SHADOW_DISTANCE = 180;

/** Half edge of the area the shadow map covers. Two fixed steps: zooming within one keeps the texel grid still. */
export function shadowRadiusFor(mode: ViewMode, distance: number): number {
  return mode === 'diorama' && distance > WIDE_SHADOW_DISTANCE ? SHADOW_RADIUS_WIDE : SHADOW_RADIUS;
}

/** Shadow map edge for a quality preset (`fast` never allocates one). */
export function shadowSizeFor(quality: 'ultra' | 'fancy' | 'fast' | undefined): number {
  return quality === 'ultra' ? SHADOW_SIZE : SHADOW_SIZE_FANCY;
}
const mix = (a: Vec3, b: Vec3, t: number): Vec3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

// Shared with MAIN_FS. The overview is an unoccluded, fully skylit upward face.
export const TOP_HEMI_TINT: Vec3 = [0.98, 1, 1.03];
export const SHADOW_MIN: Vec3 = [0.14, 0.16, 0.21];
export const SHADOW_BOUNCE = 0.46;

function topLight(ambient: Vec3, direct: Vec3, sun: Vec3): Vec3 {
  const ndl = Math.max(sun[1], 0);
  function channel(i: 0 | 1 | 2) {
    const amb = ambient[i] * TOP_HEMI_TINT[i];
    return Math.max(amb, amb * SHADOW_BOUNCE, SHADOW_MIN[i]) + direct[i] * ndl;
  }
  return [channel(0), channel(1), channel(2)];
}

/** MC tick 0 = sunrise in the east (+X), 6000 = noon, 18000 = midnight. */
export function atmosphere(time: number, dimension: string, raining: boolean) {
  const phase = time % 24000 / 24000 * Math.PI * 2;
  const h = Math.sin(phase);
  const sun = normalize([Math.cos(phase), h * 0.94, h * 0.34]);
  const nether = dimension === 'nether' || dimension.endsWith(':the_nether');
  const end = dimension === 'end' || dimension.endsWith(':the_end');
  const skyless = nether || end;
  const day = smoothstep(-0.16, 0.22, h);
  let horizon = mix([0.055, 0.075, 0.14], [0.76, 0.87, 0.99], day);
  const dusk = (1 - smoothstep(0, 0.35, Math.abs(h))) * 0.72;
  horizon = mix(horizon, [0.93, 0.55, 0.38], dusk);
  let zenith = mix([0.015, 0.023, 0.062], [0.37, 0.62, 0.96], day);
  // Cool sky-tinted ambient + warm sunlight create crisp, readable shadows closer to modern shader packs.
  let ambient = mix([0.25, 0.3, 0.44], [0.63, 0.68, 0.76], day);
  const sunScale = smoothstep(-0.02, 0.18, h) * (raining ? 0.18 : 0.64);
  const direct: Vec3 = [sunScale * 1.02, sunScale * (0.95 - dusk * 0.35), sunScale * (0.82 - dusk * 0.56)];
  if (raining) {
    horizon = mix(horizon, mix([0.08, 0.09, 0.11], [0.54, 0.6, 0.65], day), 0.82);
    zenith = mix(zenith, mix([0.04, 0.05, 0.07], [0.39, 0.45, 0.5], day), 0.85);
    ambient = [ambient[0] * 0.82, ambient[1] * 0.84, ambient[2] * 0.86];
  }
  if (skyless) {
    horizon = nether ? [0.34, 0.09, 0.06] : [0.14, 0.105, 0.19];
    zenith = nether ? [0.15, 0.035, 0.028] : [0.054, 0.04, 0.08];
    ambient = nether ? [0.54, 0.37, 0.33] : [0.64, 0.57, 0.71];
    direct.fill(0);
  }
  const glow: Vec3 = [1, 0.77 - dusk * 0.31, 0.48 - dusk * 0.2];
  const glowScale = clamp(day * (raining ? 0.06 : 0.53), 0, 1);
  return { sun, direct, ambient, topLight: topLight(ambient, direct, sun), horizon, zenith, glow: glow.map(v => v * glowScale), night: 1 - day, skyless, castsShadow: !skyless && sun[1] > 0.055 };
}

/** Snap the *absolute* light-space XY to its texel grid. Subtract the camera in CPU doubles
 * before handing translations to GL, including at Minecraft's ±30M-block world border.
 * `size` is the shadow map edge: the snap step is one texel of that map, so any resolution stays shimmer-free. */
export function shadowMatrix(eye: Vec3, focus: Vec3, sun: Vec3, size = SHADOW_SIZE, r = SHADOW_RADIUS): Mat4 {
  const step = 2 * r / size;
  const view = viewRotation(mat4(), [-sun[0], -sun[1], -sun[2]]);
  for (let i = 0; i < 3; i++) {
    const x = view[i]!, y = view[i + 4]!, z = view[i + 8]!;
    const center = x * focus[0] + y * focus[1] + z * focus[2];
    const snapped = i < 2 ? Math.round(center / step) * step : center + 3 * r;
    view[12 + i] = x * eye[0] + y * eye[1] + z * eye[2] - snapped;
  }
  return multiply(mat4(), ortho(mat4(), -r, r, -r, r, 0, 6 * r), view);
}
