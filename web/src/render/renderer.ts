import type { MeshResult } from '../mesh/vertex';
import type { BakedJson, CompiledResources } from '../resources/baked';
import type { Camera } from './camera';
import { boxVisible, frustumPlanes, invert, mat4, multiply, perspective, transformPoint, viewRotation, type Vec3 } from './math';
import { Geometry, type ChunkBuffer, type LayerBuffer } from './webgl2/geometry';
import { atmosphere, SHADOW_SIZE, shadowMatrix } from './webgl2/lighting';
import { allocateMaterials, decodeMaterials } from './webgl2/materials';
import { MAIN_FS, MAIN_VS, SHADOW_FS, SHADOW_VS, SKY_FS, SKY_VS } from './webgl2/shaders';

/** 'ultra' = 极清 (shadows, DPR ≤ 2, wider LOD0/LOD1); 'fancy' = 光影 (shadows, DPR ≤ 1.5); 'fast' = 流畅 (no shadows, DPR 1). */
export type Quality = 'ultra' | 'fancy' | 'fast';
export interface RenderSettings { time: number; dimension: string; shadows: boolean; raining: boolean; quality?: Quality }
export interface RenderStats {
  /** drawElements / drawArrays issued by the last frame (all passes). */
  drawCalls: number;
  triangles: number;
  /** Draw calls of the last frame's shadow pass (0 when the cached map was reused). */
  shadowDrawCalls: number;
  /** Shadow map renders since creation (cache misses). */
  shadowPasses: number;
  chunks: number;
  /** Macro tiles (merged far-field meshes) drawn by the last frame. */
  macroChunks: number;
}
export interface Renderer {
  readonly stats: RenderStats;
  loadResources(json: BakedJson | null): Promise<CompiledResources>;
  put(key: string, mesh: MeshResult): void;
  remove(key: string): void;
  draw(camera: Camera, settings: RenderSettings, visible: Set<string>): void;
  project(p: Vec3): [number, number] | null;
  /** Clip-space position (view-projection of the last drawn frame) without frustum culling; null before the first frame. */
  clip(p: Vec3): [number, number, number, number] | null;
  dispose(): void;
}

/** Only near terrain casts sun shadows: LOD0 / LOD1 within this horizontal radius of the shadow anchor. */
export const SHADOW_CASTER_RADIUS = 192;
export const SHADOW_CASTER_MAX_LOD = 1;
/** The shadow map follows the focus in steps of this many blocks (moves below it reuse the cached map). */
export const SHADOW_ANCHOR_STEP = 16;
/**
 * While only the caster set changes (streaming bursts), the shadow map is re-rendered at most this often. A sun turn,
 * an anchor move or a missing map still re-render at once.
 */
export const SHADOW_CASTER_THROTTLE_MS = 150;
/** Macro tiles are pushed back in depth so coplanar detail superchunks always win (no z-fighting). */
export const MACRO_POLYGON_OFFSET: readonly [factor: number, units: number] = [2, 4];
/** Detail-coverage mask window edge, in superchunks (one uint32 row per z). */
const MASK = 32;
/** Re-render the shadow map once the sun turned by more than ~0.25°. */
const SUN_EPSILON = 1 - Math.cos(0.25 * Math.PI / 180);

type GL = WebGL2RenderingContext;
function program(gl: GL, vs: string, fs: string) {
  const p = gl.createProgram();
  if (!p) throw new Error('无法创建着色器程序');
  const shaders: WebGLShader[] = [];
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('无法创建着色器');
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? '着色器编译失败');
      gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? '着色器链接失败');
  } catch (e) { gl.deleteProgram(p); throw e; }
  finally { shaders.forEach(s => gl.deleteShader(s)); }
  const uniforms = new Map<string, WebGLUniformLocation | null>();
  return { use: () => gl.useProgram(p), dispose: () => gl.deleteProgram(p), u(name: string) {
    if (!uniforms.has(name)) uniforms.set(name, gl.getUniformLocation(p, name));
    return uniforms.get(name)!;
  } };
}

function shadowTarget(gl: GL) {
  const depth = gl.createTexture(), fbo = gl.createFramebuffer();
  const dispose = () => { gl.deleteTexture(depth); gl.deleteFramebuffer(fbo); };
  if (!depth || !fbo) { dispose(); throw new Error('无法创建阴影缓冲'); }
  gl.bindTexture(gl.TEXTURE_2D, depth);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, SHADOW_SIZE, SHADOW_SIZE);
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
  const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  if (!complete) { dispose(); throw new Error('阴影缓冲不完整'); }
  return { depth, fbo, dispose };
}

export function createRenderer(canvas: HTMLCanvasElement): Renderer {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'high-performance' });
  if (!gl) throw new Error('此浏览器未启用 WebGL2');
  return initRenderer(canvas, gl);
}

const snap = (v: number) => Math.round(v / SHADOW_ANCHOR_STEP) * SHADOW_ANCHOR_STEP;

export interface RendererOptions {
  /** Clock for the shadow re-render throttle (default `performance.now`). */
  now?: () => number;
}

/** Exposed for tests: any WebGL2-compatible context (including a recording fake). */
export function initRenderer(canvas: HTMLCanvasElement, gl: GL, options: RendererOptions = {}): Renderer {
  const clock = options.now ?? (() => performance.now());
  const cleanup: (() => void)[] = [];
  const own = <T extends { dispose(): void }>(obj: T): T => { cleanup.push(() => obj.dispose()); return obj; };
  try {
    const main = own(program(gl, MAIN_VS, MAIN_FS));
    const caster = own(program(gl, SHADOW_VS, SHADOW_FS));
    const sky = own(program(gl, SKY_VS, SKY_FS));
    const shadow = own(shadowTarget(gl));
    const geo = own(new Geometry(gl));
    let materials = allocateMaterials(gl, null);
    let generation = 0, dead = false;
    const chunks = new Map<string, ChunkBuffer>();
    const resetChunks = () => { chunks.forEach(c => geo.remove(c)); chunks.clear(); shadowKey.valid = false; };
    let eye: Vec3 | null = null;
    // Per-frame scratch, reused to keep the render loop free of garbage.
    const proj = mat4(), view = mat4(), vp = mat4(), inv = mat4(), shift = mat4(), mainShadow = mat4();
    let light = mat4(), cachedLight = light;
    const frustum = new Float64Array(24), lightFrustum = new Float64Array(24);
    const viewed: ChunkBuffer[] = [], macros: ChunkBuffer[] = [], casters: ChunkBuffer[] = [], transparent: ChunkBuffer[] = [];
    const mask = new Uint32Array(MASK);
    let cssW = 0, cssH = 0;
    const stats: RenderStats = { drawCalls: 0, triangles: 0, shadowDrawCalls: 0, shadowPasses: 0, chunks: 0, macroChunks: 0 };
    /** What the cached shadow map was rendered for. */
    const shadowKey = { valid: false, ax: 0, ay: 0, az: 0, sun: [0, 0, 0] as Vec3, count: 0, sum: 0, mix: 0, at: -Infinity };
    const anchor: Vec3 = [0, 0, 0];

    const bindAffines = () => {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, materials.affines);
      gl.activeTexture(gl.TEXTURE0);
    };

    /** Draws one layer of a chunk list. `textured` false (solid shadow casters) = one call per chunk, no binding. */
    const pass = (p: typeof main, list: readonly ChunkBuffer[], layer: number, ox: number, oy: number, oz: number,
      f: Vec3 | null, textured: boolean, shadowPass: boolean, sortBudget?: { left: number }) => {
      gl.uniform1i(p.u('uPass'), layer);
      const uOffset = p.u('uOffset'), uScale = p.u('uUnitScale');
      let bound = -1, scale = -1;
      for (const c of list) {
        const l: LayerBuffer | null | undefined = c.layers[layer];
        if (!l) continue;
        if (f) l.sort?.(f, sortBudget);
        if (c.unitScale !== scale) { gl.uniform1f(uScale, c.unitScale); scale = c.unitScale; }
        gl.bindVertexArray(l.vao);
        gl.uniform3f(uOffset, c.x - ox, c.yBase - oy, c.z - oz);
        if (!textured) {
          gl.drawElements(gl.TRIANGLES, l.quads * 6, gl.UNSIGNED_INT, 0);
          stats.drawCalls++; stats.triangles += l.quads * 2;
          if (shadowPass) stats.shadowDrawCalls++;
          continue;
        }
        for (const run of l.runs) {
          if (bound !== run.page) {
            gl.bindTexture(gl.TEXTURE_2D_ARRAY, materials.pages[run.page]!.texture);
            bound = run.page;
          }
          gl.drawElements(gl.TRIANGLES, run.count * 6, gl.UNSIGNED_INT, run.first * 24);
          stats.drawCalls++; stats.triangles += run.count * 2;
          if (shadowPass) stats.shadowDrawCalls++;
        }
      }
    };

    function draw(camera: Camera, settings: RenderSettings, visible: Set<string>): void {
      if (dead || gl.isContextLost()) return;
      stats.drawCalls = 0; stats.triangles = 0; stats.shadowDrawCalls = 0;
      cssW = canvas.clientWidth; cssH = canvas.clientHeight;
      if (!cssW || !cssH) { eye = null; return; }
      const fast = settings.quality === 'fast';
      const maxDpr = settings.quality === 'ultra' ? 2 : fast ? 1 : 1.5;
      const dpr = Math.min(maxDpr, (globalThis as { devicePixelRatio?: number }).devicePixelRatio || 1);
      const w = Math.max(1, Math.round(cssW * dpr)), h = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const e = camera.eye(), f = camera.forward(), focus = camera.focus();
      eye = e;
      const focusDistance = camera.mode === 'fly' ? 0 : camera.distance;
      // A high overview never has terrain right at the lens: a farther near plane keeps depth precision.
      const near = Math.max(camera.near, Math.min(8, focusDistance / 300));
      multiply(vp, perspective(proj, camera.fov, w / h, near, camera.far), viewRotation(view, f));
      invert(inv, vp);
      const env = atmosphere(settings.time, settings.dimension, settings.raining);
      const shadows = settings.shadows && !fast && env.castsShadow;
      frustumPlanes(vp, frustum);
      viewed.length = 0; macros.length = 0; casters.length = 0;
      mask.fill(0);
      const mox = Math.floor(e[0] / 64) - MASK / 2, moz = Math.floor(e[2] / 64) - MASK / 2;
      anchor[0] = snap(focus[0]); anchor[1] = snap(focus[1]); anchor[2] = snap(focus[2]);
      if (shadows) {
        light = shadowMatrix(anchor, anchor, env.sun);
        frustumPlanes(light, lightFrustum);
      }
      let count = 0, sum = 0, mix = 0;
      const r2 = SHADOW_CASTER_RADIUS * SHADOW_CASTER_RADIUS;
      for (const key of visible) {
        const c = chunks.get(key);
        if (!c) continue;
        const x = c.x - e[0], z = c.z - e[2], y = c.minY - e[1], top = c.maxY - e[1], ext = c.extent;
        const macro = c.unitScale !== 1;
        // Baked custom models (fences, signs, etc.) can extend outside their nominal cell.
        if (boxVisible(frustum, x - 2, y - 2, z - 2, x + ext + 2, top + 2, z + ext + 2)) (macro ? macros : viewed).push(c);
        if (!macro) {
          // Detail coverage: the macro pass discards its surface under every displayed detail superchunk.
          const mx = Math.round(c.x / 64) - mox, mz = Math.round(c.z / 64) - moz;
          if (mx >= 0 && mx < MASK && mz >= 0 && mz < MASK) mask[mz] = (mask[mz]! | (1 << mx)) >>> 0;
        }
        if (!shadows || macro || c.lod > SHADOW_CASTER_MAX_LOD) continue;
        const ax = c.x - anchor[0], az = c.z - anchor[2];
        const dx = ax > 0 ? ax : ax + 64 < 0 ? -(ax + 64) : 0, dz = az > 0 ? az : az + 64 < 0 ? -(az + 64) : 0;
        if (dx * dx + dz * dz > r2) continue;
        if (!boxVisible(lightFrustum, ax - 2, c.minY - anchor[1] - 2, az - 2, ax + 66, c.maxY - anchor[1] + 2, az + 66)) continue;
        casters.push(c);
        count++; sum = (sum + c.id) % 2147483647; mix = (mix ^ Math.imul(c.id, 2654435761)) >>> 0;
      }
      stats.chunks = viewed.length + macros.length;
      stats.macroChunks = macros.length;
      gl.activeTexture(gl.TEXTURE0);
      materials.animate(Math.floor(performance.now() / 50));
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      bindAffines();
      if (shadows) {
        const k = shadowKey;
        const sun = env.sun;
        const turned = 1 - (k.sun[0] * sun[0] + k.sun[1] * sun[1] + k.sun[2] * sun[2]) > SUN_EPSILON;
        const moved = k.ax !== anchor[0] || k.ay !== anchor[1] || k.az !== anchor[2];
        const castersChanged = k.count !== count || k.sum !== sum || k.mix !== mix;
        const t = castersChanged && k.valid && !turned && !moved ? clock() : 0;
        // Caster-only changes (tiles streaming in) are throttled; the stale map stays until the next allowed pass.
        if (!k.valid || turned || moved || (castersChanged && t - k.at >= SHADOW_CASTER_THROTTLE_MS)) {
          // Rendered relative to the anchor, so camera moves within one anchor cell reuse it unchanged.
          gl.bindFramebuffer(gl.FRAMEBUFFER, shadow.fbo);
          gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
          gl.clear(gl.DEPTH_BUFFER_BIT);
          caster.use();
          gl.uniformMatrix4fv(caster.u('uShadowMat'), false, light);
          gl.uniform1i(caster.u('uTex'), 0);
          gl.uniform1i(caster.u('uAffine'), 2);
          pass(caster, casters, 0, anchor[0], anchor[1], anchor[2], null, false, true);
          pass(caster, casters, 1, anchor[0], anchor[1], anchor[2], null, true, true);
          cachedLight = light;
          stats.shadowPasses++;
          Object.assign(k, { valid: true, ax: anchor[0], ay: anchor[1], az: anchor[2], count, sum, mix, at: clock() });
          k.sun[0] = sun[0]; k.sun[1] = sun[1]; k.sun[2] = sun[2];
        }
        // Main pass vertices are eye-relative: shift them back into the anchor frame of the shadow map.
        shift[12] = e[0] - anchor[0]; shift[13] = e[1] - anchor[1]; shift[14] = e[2] - anchor[2];
        multiply(mainShadow, cachedLight, shift);
      } else shadowKey.valid = false;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      sky.use();
      gl.uniformMatrix4fv(sky.u('uInvViewProj'), false, inv);
      gl.uniform3fv(sky.u('uHorizon'), env.horizon);
      gl.uniform3fv(sky.u('uZenith'), env.zenith);
      gl.uniform3fv(sky.u('uSunDir'), env.sun);
      gl.uniform3fv(sky.u('uSunGlow'), env.glow);
      gl.uniform1f(sky.u('uNight'), env.night);
      gl.uniform1f(sky.u('uClearSky'), settings.raining ? 0.08 : 1);
      gl.uniform1f(sky.u('uSkyless'), +env.skyless);
      gl.bindVertexArray(null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      stats.drawCalls++;

      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      main.use();
      gl.uniformMatrix4fv(main.u('uViewProj'), false, vp);
      gl.uniformMatrix4fv(main.u('uShadowMat'), false, shadows ? mainShadow : light);
      gl.uniform3fv(main.u('uSunDir'), env.sun);
      gl.uniform3fv(main.u('uSunColor'), env.direct);
      gl.uniform3fv(main.u('uAmbient'), env.ambient);
      gl.uniform3f(main.u('uBlockColor'), 1.0, 0.8, 0.56);
      gl.uniform1f(main.u('uSkyless'), +env.skyless);
      gl.uniform3fv(main.u('uFogColor'), env.horizon);
      // Voxy-style distant clarity: keep near & mid-field fog-free and push horizon fade far out.
      const farFog = Math.min(camera.far, focusDistance * 1.8 + (env.skyless ? 520 : settings.raining ? 1100 : 2800));
      gl.uniform2f(main.u('uFog'), farFog * 0.66, farFog);
      gl.uniform1f(main.u('uShadowOn'), +shadows);
      gl.uniform1f(main.u('uShadowTexel'), 1 / SHADOW_SIZE);
      gl.uniform1i(main.u('uTex'), 0);
      gl.uniform1i(main.u('uShadow'), 1);
      gl.uniform1i(main.u('uAffine'), 2);
      gl.uniform1f(main.u('uMacro'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, shadow.depth);
      gl.activeTexture(gl.TEXTURE0);
      // Detail layer first (normal depth), then the macro base layer pushed back by a polygon offset and
      // discarded under detail superchunks: no z-fighting, and early-Z rejects most of the base.
      pass(main, viewed, 0, e[0], e[1], e[2], null, true, false);
      pass(main, viewed, 1, e[0], e[1], e[2], null, true, false);
      if (macros.length) {
        gl.uniform1f(main.u('uMacro'), 1);
        gl.uniform1uiv(main.u('uMask'), mask);
        gl.uniform2f(main.u('uMaskOrigin'), mox * 64 - e[0], moz * 64 - e[2]);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(MACRO_POLYGON_OFFSET[0], MACRO_POLYGON_OFFSET[1]);
        pass(main, macros, 0, e[0], e[1], e[2], null, true, false);
        pass(main, macros, 1, e[0], e[1], e[2], null, true, false);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.uniform1f(main.u('uMacro'), 0);
      }
      const sortBackToFront = (list: readonly ChunkBuffer[]) => {
        transparent.length = 0;
        for (const c of list) {
          if (!c.layers[2]) continue;
          transparent.push(c);
          const half = c.extent / 2;
          c.sortDepth = ((c.x - e[0] + half) * f[0] + ((c.minY + c.maxY) * 0.5 - e[1]) * f[1] + (c.z - e[2] + half) * f[2]);
        }
        transparent.sort((a, b) => b.sortDepth - a.sortDepth);
      };
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      // Cap per-frame translucent re-sorts while rotating so spinning stays as smooth as panning.
      const sortBudget = { left: 3 };
      if (macros.length) {
        sortBackToFront(macros);
        if (transparent.length) {
          gl.uniform1f(main.u('uMacro'), 1);
          gl.enable(gl.POLYGON_OFFSET_FILL);
          gl.polygonOffset(MACRO_POLYGON_OFFSET[0], MACRO_POLYGON_OFFSET[1]);
          pass(main, transparent, 2, e[0], e[1], e[2], f, true, false, sortBudget);
          gl.disable(gl.POLYGON_OFFSET_FILL);
          gl.uniform1f(main.u('uMacro'), 0);
        }
      }
      sortBackToFront(viewed);
      // Sort nearest-first within the budget so foreground water/glass refreshes first during fast spins.
      for (let i = transparent.length - 1; i >= 0 && sortBudget.left > 0; i--) {
        transparent[i]!.layers[2]?.sort?.(f, sortBudget);
      }
      if (transparent.length) pass(main, transparent, 2, e[0], e[1], e[2], f, true, false, { left: 0 });
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.bindVertexArray(null);
    }

    return {
      stats,
      async loadResources(json) {
        if (dead) throw new Error('渲染器已释放');
        const ticket = ++generation;
        const next = allocateMaterials(gl, json);
        try {
          if (json) await decodeMaterials(gl, json, next, () => generation === ticket && !dead);
          if (generation !== ticket || dead) throw new DOMException('资源加载已取消', 'AbortError');
          resetChunks(); materials.dispose(); materials = next;
          return next.resources;
        } catch (err) { next.dispose(); throw err; }
      },
      put(key, mesh) {
        if (dead) return;
        const next = geo.upload(mesh, materials);
        const prev = chunks.get(key);
        if (prev) geo.remove(prev);
        chunks.set(key, next);
      },
      remove(key) { const c = chunks.get(key); if (c) { geo.remove(c); chunks.delete(key); } },
      draw,
      project(p) {
        if (!eye || dead) return null;
        const [x, y, z, w] = transformPoint(vp, [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]);
        if (!(w > 0 && Math.abs(x) <= w && Math.abs(y) <= w && Math.abs(z) <= w)) return null;
        return [(x / w + 1) * cssW / 2, (1 - y / w) * cssH / 2];
      },
      clip(p) {
        if (!eye || dead) return null;
        return transformPoint(vp, [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]);
      },
      dispose() {
        if (dead) return;
        dead = true; generation++;
        gl.useProgram(null);
        resetChunks(); materials.dispose(); cleanup.reverse().forEach(fn => fn());
      },
    };
  } catch (err) { cleanup.reverse().forEach(fn => fn()); throw err; }
}
