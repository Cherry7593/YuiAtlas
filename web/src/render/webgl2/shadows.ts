import { boxVisible, dot, frustumPlanes, mat4, multiply, type Mat4, type Vec3 } from '../math';
import { ChunkList } from './drawLists';
import type { ChunkBuffer } from './geometry';
import { SHADOW_RADIUS, SHADOW_SIZE_FANCY, shadowMatrix } from './lighting';

type GL = WebGL2RenderingContext;
type DrawCasters = (casters: ChunkList, anchor: Vec3, light: Mat4) => void;

/** Only near terrain casts sun shadows: LOD0 / LOD1 within this horizontal radius of the shadow anchor (scaled with a wider map). */
export const SHADOW_CASTER_RADIUS = 192;
export const SHADOW_CASTER_MAX_LOD = 1;
/** The shadow map follows the focus in steps of this many blocks (moves below it reuse the cached map). */
export const SHADOW_ANCHOR_STEP = 16;
/**
 * While only the caster set changes (streaming bursts), the shadow map is re-rendered at most this often. A sun turn,
 * an anchor move or a missing map still re-render at once.
 */
export const SHADOW_CASTER_THROTTLE_MS = 150;
/** Re-render the shadow map once the sun turned by more than ~0.25°. */
const SUN_EPSILON = 1 - Math.cos(0.25 * Math.PI / 180);

const snap = (v: number) => Math.round(v / SHADOW_ANCHOR_STEP) * SHADOW_ANCHOR_STEP;

/** A `size`×`size` depth-only render target with hardware comparison (PCF) sampling. */
function shadowTarget(gl: GL, size: number) {
  const depth = gl.createTexture();
  let fbo: WebGLFramebuffer | null = null;
  const dispose = () => { gl.deleteTexture(depth); gl.deleteFramebuffer(fbo); };
  try {
    fbo = gl.createFramebuffer();
    if (!depth || !fbo) throw new Error('无法创建阴影缓冲');
    gl.bindTexture(gl.TEXTURE_2D, depth);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, size, size);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('阴影缓冲不完整');
    return { depth, fbo, size, dispose };
  } catch (err) { dispose(); throw err; } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }
}

/** `begin` selects storage and supplies a stable collector; `render` commits a cache key only after both passes. */
export function createShadowMap(gl: GL, clock: () => number) {
  const casters = new ChunkList(), lightFrustum = new Float64Array(24);
  const shift = mat4(), mainShadow = mat4();
  let shadows = false, reuseShadow = false;
  let sum = 0, mix = 0;
  // A 1×1 placeholder keeps the shadow sampler complete; the real map is allocated at the size the active
  // quality needs on the first shadowed frame (`fast` never pays for one) and shrinks back when shadows go off.
  let shadow = shadowTarget(gl, 1);
  /** Smallest shadow map the driver refused: that size and larger ones are never retried (no per-frame attempts). */
  let shadowRefused = Infinity;
  let shadowPending: 'motion' | 'casters' | null = null;
  let light = mat4(), cachedLight = light;
  /** Inputs `light` was built from: an unchanged anchor, sun and map size reuse the matrix as is. */
  const lightKey = { valid: false, ax: 0, ay: 0, az: 0, sx: 0, sy: 0, sz: 0, size: 0, radius: 0 };
  /** What the cached shadow map was rendered for. */
  const shadowKey = { valid: false, ax: 0, ay: 0, az: 0, radius: 0, sun: [0, 0, 0] as Vec3, count: 0, sum: 0, mix: 0, at: -Infinity };
  const anchor: Vec3 = [0, 0, 0];
  let radius = SHADOW_RADIUS;

  /** Swaps the shadow map for one of `size`² texels; false when the driver cannot provide it. */
  const ensureShadow = (size: number): boolean => {
    if (shadow.size === size) return true;
    // Only real maps are remembered as refused: a failed shrink to the placeholder must not rule them out.
    if (size > 1 && size >= shadowRefused) return false;
    gl.activeTexture(gl.TEXTURE0);
    let next: ReturnType<typeof shadowTarget>;
    try { next = shadowTarget(gl, size); } catch { if (size > 1) shadowRefused = size; return false; }
    shadow.dispose();
    shadow = next;
    shadowKey.valid = false;
    return true;
  };

  function begin(focus: Vec3, sun: Vec3, size: number, moving = false, cover = SHADOW_RADIUS) {
    radius = cover;
    // A driver that cannot provide the 2048² map still shades `ultra` from the 1024² one.
    shadows = size > 0 && (ensureShadow(size) || (size > SHADOW_SIZE_FANCY && ensureShadow(SHADOW_SIZE_FANCY)));
    if (!shadows) ensureShadow(1);
    anchor[0] = snap(focus[0]); anchor[1] = snap(focus[1]); anchor[2] = snap(focus[2]);
    const k = shadowKey;
    reuseShadow = shadows && moving && k.valid &&
      Math.hypot(focus[0] - k.ax, focus[1] - k.ay, focus[2] - k.az) <= k.radius * 0.4;
    if (shadows && !reuseShadow) {
      const lk = lightKey;
      if (!lk.valid || lk.ax !== anchor[0] || lk.ay !== anchor[1] || lk.az !== anchor[2] ||
          lk.sx !== sun[0] || lk.sy !== sun[1] || lk.sz !== sun[2] || lk.size !== shadow.size || lk.radius !== radius) {
        // A fresh matrix on purpose: `cachedLight` may still point at the one the stored map was rendered with.
        light = shadowMatrix(anchor, anchor, sun, shadow.size, radius);
        frustumPlanes(light, lightFrustum);
        lk.valid = true; lk.ax = anchor[0]; lk.ay = anchor[1]; lk.az = anchor[2];
        lk.sx = sun[0]; lk.sy = sun[1]; lk.sz = sun[2]; lk.size = shadow.size; lk.radius = radius;
      }
    }
    casters.reset();
    sum = mix = 0;
    return shadows && !reuseShadow ? addCaster : null;
  }

  function addCaster(c: ChunkBuffer): void {
    if (c.lod > SHADOW_CASTER_MAX_LOD) return;
    const ax = c.x - anchor[0], az = c.z - anchor[2];
    const dx = ax > 0 ? ax : ax + 64 < 0 ? -(ax + 64) : 0, dz = az > 0 ? az : az + 64 < 0 ? -(az + 64) : 0;
    const reach = SHADOW_CASTER_RADIUS * radius / SHADOW_RADIUS;
    if (dx * dx + dz * dz > reach * reach) return;
    if (!boxVisible(lightFrustum, ax - 2, c.minY - anchor[1] - 2, az - 2, ax + 66, c.maxY - anchor[1] + 2, az + 66)) return;
    casters.push(c);
    sum = (sum + c.id) % 2147483647; mix = (mix ^ Math.imul(c.id, 2654435761)) >>> 0;
  }

  function render(e: Vec3, sun: Vec3, drawCasters: DrawCasters): void {
    casters.seal();
    const k = shadowKey, count = casters.n;
    if (shadows && !reuseShadow) {
      const turned = 1 - dot(k.sun, sun) > SUN_EPSILON;
      const moved = k.ax !== anchor[0] || k.ay !== anchor[1] || k.az !== anchor[2] || k.radius !== radius;
      const castersChanged = k.count !== count || k.sum !== sum || k.mix !== mix;
      const t = castersChanged && k.valid && !turned && !moved ? clock() : 0;
      // Caster-only changes (tiles streaming in) are throttled; the stale map stays until the next allowed pass.
      if (!k.valid || turned || moved || shadowPending === 'motion' || (castersChanged && t - k.at >= SHADOW_CASTER_THROTTLE_MS)) {
        // Rendered relative to the anchor, so camera moves within one anchor cell reuse it unchanged.
        k.valid = false;
        gl.bindFramebuffer(gl.FRAMEBUFFER, shadow.fbo);
        try {
          gl.viewport(0, 0, shadow.size, shadow.size);
          gl.clear(gl.DEPTH_BUFFER_BIT);
          drawCasters(casters, anchor, light);
        } catch (err) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          throw err;
        }
        cachedLight = light;
        k.ax = anchor[0]; k.ay = anchor[1]; k.az = anchor[2]; k.radius = radius;
        k.count = count; k.sum = sum; k.mix = mix; k.at = clock();
        k.sun[0] = sun[0]; k.sun[1] = sun[1]; k.sun[2] = sun[2];
        k.valid = true;
        shadowPending = null;
      } else shadowPending = castersChanged ? 'casters' : null;
    } else if (reuseShadow) shadowPending = 'motion';
    else { k.valid = false; shadowPending = null; }
    if (shadows) {
      // The cached matrix belongs to its original anchor, not the current focus.
      shift[12] = e[0] - k.ax; shift[13] = e[1] - k.ay; shift[14] = e[2] - k.az;
      multiply(mainShadow, cachedLight, shift);
    }
  }

  function reset(): void {
    casters.clear();
    shadowKey.valid = false;
    shadowPending = null;
  }

  return {
    begin, render, reset,
    get enabled() { return shadows; },
    get matrix() { return shadows ? mainShadow : light; },
    get size() { return shadow.size; },
    get depth() { return shadow.depth; },
    // Motion debt is paid by the full-resolution restore frame, not by polling at 30 Hz.
    get needsDraw() { return shadowPending === 'casters'; },
    dispose() { reset(); shadow.dispose(); },
  };
}
