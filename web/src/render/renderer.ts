import type { MeshResult } from '../mesh/vertex';
import type { BakedJson, CompiledResources } from '../resources/baked';
import type { Camera } from './camera';
import { boxVisible, frustumPlanes, invert, mat4, multiply, perspective, transformPoint, viewRotation, type Vec3 } from './math';
import { Geometry, type ChunkBuffer } from './webgl2/geometry';
import { atmosphere, SHADOW_SIZE, shadowMatrix } from './webgl2/lighting';
import { allocateMaterials, decodeMaterials } from './webgl2/materials';
import { MAIN_FS, MAIN_VS, SHADOW_FS, SHADOW_VS, SKY_FS, SKY_VS } from './webgl2/shaders';

export interface RenderSettings { time: number; dimension: string; shadows: boolean; raining: boolean }
export interface Renderer {
  loadResources(json: BakedJson | null): Promise<CompiledResources>;
  put(key: string, mesh: MeshResult): void;
  remove(key: string): void;
  draw(camera: Camera, settings: RenderSettings, visible: Set<string>): void;
  project(p: Vec3): [number, number] | null;
  dispose(): void;
}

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
  return init(canvas, gl);
}

function init(canvas: HTMLCanvasElement, gl: GL): Renderer {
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
    const resetChunks = () => { chunks.forEach(c => geo.remove(c)); chunks.clear(); };
    let eye: Vec3 | null = null;
    const vp = mat4(), inv = mat4();
    let cssW = 0, cssH = 0;

    function draw(camera: Camera, settings: RenderSettings, visible: Set<string>): void {
      if (dead || gl.isContextLost()) return;
      cssW = canvas.clientWidth; cssH = canvas.clientHeight;
      if (!cssW || !cssH) { eye = null; return; }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(cssW * dpr)), h = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const e = camera.eye(), f = camera.forward();
      eye = e;
      multiply(vp, perspective(mat4(), camera.fov, w / h, camera.near, camera.far), viewRotation(mat4(), f));
      invert(inv, vp);
      const env = atmosphere(settings.time, settings.dimension, settings.raining);
      const light = shadowMatrix(e, camera.focus(), env.sun);
      const shadows = settings.shadows && env.castsShadow;
      const frustum = frustumPlanes(vp), lightFrustum = shadows ? frustumPlanes(light) : null;
      const viewed: ChunkBuffer[] = [], casters: ChunkBuffer[] = [];
      for (const key of visible) {
        const c = chunks.get(key);
        if (!c) continue;
        const x = c.x - e[0], z = c.z - e[2], y = c.minY - e[1], top = c.maxY - e[1];
        // Baked custom models (fences, signs, etc.) can extend outside their nominal cell.
        const inBox = (p: Float64Array) => boxVisible(p, x - 2, y - 2, z - 2, x + 66, top + 2, z + 66);
        if (inBox(frustum)) viewed.push(c);
        if (lightFrustum && inBox(lightFrustum)) casters.push(c);
      }
      gl.activeTexture(gl.TEXTURE0);
      materials.animate(Math.floor(performance.now() / 50));
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      const pass = (p: typeof main, list: ChunkBuffer[], layer: number) => {
        gl.uniform1i(p.u('uPass'), layer);
        let bound = -1;
        for (const c of list) {
          const l = c.layers[layer];
          if (!l) continue;
          l.sort?.(f);
          gl.bindVertexArray(l.vao);
          gl.uniform3f(p.u('uOffset'), c.x - e[0], -e[1], c.z - e[2]);
          for (const run of l.runs) {
            if (bound !== run.page) {
              const page = materials.pages[run.page]!;
              gl.bindTexture(gl.TEXTURE_2D_ARRAY, page.texture);
              bound = run.page;
            }
            gl.drawElements(gl.TRIANGLES, run.count * 6, gl.UNSIGNED_INT, run.first * 24);
          }
        }
      };
      if (shadows) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, shadow.fbo);
        gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        caster.use();
        gl.uniformMatrix4fv(caster.u('uShadowMat'), false, light);
        gl.uniform1i(caster.u('uTex'), 0);
        pass(caster, casters, 0); pass(caster, casters, 1);
      }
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

      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      main.use();
      gl.uniformMatrix4fv(main.u('uViewProj'), false, vp);
      gl.uniformMatrix4fv(main.u('uShadowMat'), false, light);
      gl.uniform3fv(main.u('uSunDir'), env.sun);
      gl.uniform3fv(main.u('uSunColor'), env.direct);
      gl.uniform3fv(main.u('uAmbient'), env.ambient);
      gl.uniform3f(main.u('uBlockColor'), 1.0, 0.84, 0.63);
      gl.uniform1f(main.u('uSkyless'), +env.skyless);
      gl.uniform3fv(main.u('uFogColor'), env.horizon);
      const focusDistance = camera.mode === 'fly' ? 0 : camera.distance;
      const farFog = Math.min(camera.far, focusDistance + (env.skyless ? 420 : settings.raining ? 680 : 1550));
      gl.uniform2f(main.u('uFog'), farFog * 0.48, farFog);
      gl.uniform1f(main.u('uShadowOn'), +shadows);
      gl.uniform1f(main.u('uShadowTexel'), 1 / SHADOW_SIZE);
      gl.uniform1i(main.u('uTex'), 0);
      gl.uniform1i(main.u('uShadow'), 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, shadow.depth);
      gl.activeTexture(gl.TEXTURE0);
      pass(main, viewed, 0); pass(main, viewed, 1);
      const depth = (c: ChunkBuffer) => (c.x - e[0] + 32) * f[0] + ((c.minY + c.maxY) * 0.5 - e[1]) * f[1] + (c.z - e[2] + 32) * f[2];
      const transparent = viewed.filter(c => c.layers[2]).sort((a, b) => depth(b) - depth(a));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      pass(main, transparent, 2);
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.bindVertexArray(null);
    }

    return {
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
      dispose() {
        if (dead) return;
        dead = true; generation++;
        gl.useProgram(null);
        resetChunks(); materials.dispose(); cleanup.reverse().forEach(fn => fn());
      },
    };
  } catch (err) { cleanup.reverse().forEach(fn => fn()); throw err; }
}
