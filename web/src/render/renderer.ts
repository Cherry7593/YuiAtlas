import type { MeshResult } from '../mesh/vertex';
import type { BakedJson, CompiledResources } from '../resources/baked';
import { detectGpuRenderer, shouldUseAntialias } from './adaptive';
import type { Camera } from './camera';
import { boxVisible, frustumPlanes, invert, mat4, multiply, perspective, transformPoint, viewRotation, type Vec3 } from './math';
import { Geometry, type ChunkBuffer, type LayerBuffer } from './webgl2/geometry';
import { atmosphere, SHADOW_RADIUS, SHADOW_SIZE_FANCY, shadowMatrix, shadowSizeFor } from './webgl2/lighting';
import { allocateMaterials, anisotropyFor, decodeMaterials } from './webgl2/materials';
import { MAIN_FS, MAIN_VS, OVERVIEW_FS, OVERVIEW_VS, SHADOW_FS, SHADOW_VS, SKY_FS, SKY_VS } from './webgl2/shaders';

/** 'ultra' = 极清 (shadows, DPR ≤ 2, wider LOD0/LOD1); 'fancy' = 光影 (shadows, DPR ≤ 1.5); 'fast' = 流畅 (no shadows, DPR 1). */
export type Quality = 'ultra' | 'fancy' | 'fast';
export interface RenderSettings {
  time: number;
  dimension: string;
  shadows: boolean;
  raining: boolean;
  quality?: Quality;
  /** Optional dynamic resolution scale in [0.5, 1.0] (default 1.0) for the runtime FPS guardrail. */
  renderScale?: number;
  /** Includes the short resolution debounce after camera motion. */
  moving?: boolean;
  /** 2D overview tiles to paint under the terrain (coarse first) on the plane `y`; see `stream/overviewLayer.ts`. */
  overview?: { keys: readonly string[]; y: number };
  /** 3D terrain opacity over the 2D overview in [0, 1] (default 1); 0 skips every mesh pass. */
  terrainAlpha?: number;
}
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
  /** 2D overview tiles drawn by the last frame. */
  overviewTiles: number;
}
export interface Renderer {
  readonly stats: RenderStats;
  /** Unmasked WebGL GPU renderer string (or null when unavailable). */
  readonly gpuRenderer: string | null;
  /** True while crossfades, fog-emerge animations, or recent mesh/resource mutations require fresh frames. */
  readonly needsDraw: boolean;
  /** At least one frustum-visible terrain mesh uses an animated slice. */
  readonly animated: boolean;
  /** `signal` (optional) cancels the atlas downloads; the call then rejects with an `AbortError`. */
  loadResources(json: BakedJson | null, signal?: AbortSignal): Promise<CompiledResources>;
  put(key: string, mesh: MeshResult): void;
  remove(key: string): void;
  /** Uploads a 2D overview tile image covering `[x0, x0+size) × [z0, z0+size)` (replaces the same key). */
  putOverview(key: string, image: TexImageSource, x0: number, z0: number, size: number): void;
  removeOverview(key: string): void;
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
/** Bidirectional Bayer crossfade & horizon fog-emerge durations (ms). */
export const DETAIL_FADE_IN_MS = 250;
export const DETAIL_FADE_OUT_MS = 220;
export const MACRO_FADE_IN_MS = 280;
export const MACRO_CROSSFADE_MS = 220;
/** Detail-coverage mask window edge, in superchunks (one uint32 row per z). */
const MASK = 32;
/** Re-render the shadow map once the sun turned by more than ~0.25°. */
const SUN_EPSILON = 1 - Math.cos(0.25 * Math.PI / 180);

interface FadeAnim {
  from: number;
  to: number;
  start: number;
  duration: number;
  fogEmerge: boolean;
  /** Complementary fade-out: draws [steps, 16) while the replacement draws [0, steps). */
  invert: boolean;
}
interface RetiringChunk { chunk: ChunkBuffer; fade: FadeAnim }

const smoothstep = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const overlaps = (a: ChunkBuffer, b: ChunkBuffer) =>
  a.x < b.x + b.extent && a.x + a.extent > b.x && a.z < b.z + b.extent && a.z + a.extent > b.z;

function fadeProgress(f: FadeAnim, now: number): number {
  if (f.start < 0) f.start = now;
  if (f.duration <= 0 || now - f.start >= f.duration) return f.to;
  return f.from + (f.to - f.from) * smoothstep((now - f.start) / f.duration);
}

const fadeDone = (f: FadeAnim, now: number) => f.start >= 0 && (f.duration <= 0 || now - f.start >= f.duration);

function applyFade(c: ChunkBuffer, f: FadeAnim, value: number): number {
  const s = f.invert
    ? Math.max(1, Math.min(15, Math.floor((1 - value) * 15) + 1))
    : f.to > f.from
      ? Math.max(1, Math.min(15, Math.floor(value * 15) + 1))
      : Math.max(1, Math.min(15, Math.ceil(value * 15)));
  c.fadeMin = f.invert ? s : 0;
  c.fadeMax = f.invert ? 16 : s;
  c.fogEmerge = f.fogEmerge ? value : 1;
  return f.invert ? 16 - s : s;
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

/** A `size`×`size` depth-only render target with hardware comparison (PCF) sampling. */
function shadowTarget(gl: GL, size: number) {
  const depth = gl.createTexture(), fbo = gl.createFramebuffer();
  const dispose = () => { gl.deleteTexture(depth); gl.deleteFramebuffer(fbo); };
  if (!depth || !fbo) { dispose(); throw new Error('无法创建阴影缓冲'); }
  // Whatever fails on the way, nothing half-built stays allocated or bound.
  let complete = false;
  try {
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
    complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  } catch (err) { dispose(); throw err; } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }
  if (!complete) { dispose(); throw new Error('阴影缓冲不完整'); }
  return { depth, fbo, size, dispose };
}

/**
 * Squared distance from the eye to the nearest point of a chunk's bounding box: the front-to-back key of the
 * opaque passes. Boxes holding the eye tie at 0 and keep their order (the sort below is stable).
 */
function nearDistance(c: ChunkBuffer, ex: number, ey: number, ez: number): number {
  const x1 = c.x + c.extent, z1 = c.z + c.extent;
  const dx = ex < c.x ? c.x - ex : ex > x1 ? ex - x1 : 0;
  const dy = ey < c.minY ? c.minY - ey : ey > c.maxY ? ey - c.maxY : 0;
  const dz = ez < c.z ? c.z - ez : ez > z1 ? ez - z1 : 0;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * A draw list reused frame after frame. `array.length = 0` drops a JS array's backing store, so a list refilled
 * every frame would regrow from nothing each time (kilobytes of garbage per frame at a few hundred chunks): this
 * keeps the store and only moves a counter.
 */
class ChunkList {
  readonly items: ChunkBuffer[] = [];
  /** Entries of the current frame: `items[0 .. n)`. */
  n = 0;
  private filled = 0;

  reset(): void { this.n = 0; }
  push(c: ChunkBuffer): void {
    this.items[this.n++] = c;
    if (this.n > this.filled) this.filled = this.n; // so `seal` / `clear` reach every slot ever written
  }
  /** Call once the list is complete: forgets the tail left by a longer earlier fill (removed chunks must not linger). */
  seal(): void {
    for (let i = this.n; i < this.filled; i++) this.items[i] = undefined as unknown as ChunkBuffer;
    this.filled = this.n;
  }
  /** Drops every reference (the chunks were freed: resource reload, disposal). */
  clear(): void {
    this.n = 0;
    this.seal();
  }
}

/**
 * Stable in-place insertion sort by `sortDepth` (ascending, or descending for back-to-front blending). Draw lists
 * hold at most a few hundred chunks and arrive nearly ordered, and unlike `Array.prototype.sort` this allocates
 * nothing: no comparator closure, no merge buffer.
 */
function sortByDepth(list: ChunkBuffer[], n: number, descending: boolean): void {
  for (let i = 1; i < n; i++) {
    const c = list[i]!, d = c.sortDepth;
    let j = i - 1;
    while (j >= 0 && (descending ? list[j]!.sortDepth < d : list[j]!.sortDepth > d)) { list[j + 1] = list[j]!; j--; }
    list[j + 1] = c;
  }
}

export function createRenderer(canvas: HTMLCanvasElement): Renderer {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: shouldUseAntialias(), powerPreference: 'default' });
  if (!gl) throw new Error('此浏览器未启用 WebGL2');
  return initRenderer(canvas, gl);
}

const snap = (v: number) => Math.round(v / SHADOW_ANCHOR_STEP) * SHADOW_ANCHOR_STEP;

/**
 * Near / far planes of a frame. A high overview never has terrain right at the lens: the near plane follows the
 * orbit distance (≤ 8 blocks up to 2400, then 1/300 of it), so far / near stays below ~1000 and 24-bit depth keeps
 * about one block of precision even at the 100 000-block ceiling.
 */
export function depthRange(camera: Camera): [number, number] {
  const d = camera.mode === 'fly' ? 0 : camera.distance;
  return [Math.max(camera.near, d <= 2400 ? Math.min(8, d / 300) : d / 300), camera.far];
}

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
    const ground = own(program(gl, OVERVIEW_VS, OVERVIEW_FS));
    /** 2D overview tile textures by key. */
    const overviewTex = new Map<string, { tex: WebGLTexture; x0: number; z0: number; size: number }>();
    cleanup.push(() => { for (const t of overviewTex.values()) gl.deleteTexture(t.tex); overviewTex.clear(); });
    // A 1×1 placeholder keeps the shadow sampler complete; the real map is allocated at the size the active
    // quality needs on the first shadowed frame (`fast` never pays for one) and shrinks back when shadows go off.
    let shadow = shadowTarget(gl, 1);
    cleanup.push(() => shadow.dispose());
    /** Smallest shadow map the driver refused: that size and larger ones are never retried (no per-frame attempts). */
    let shadowRefused = Infinity;
    const geo = own(new Geometry(gl));
    let materials = allocateMaterials(gl, null);
    const gpuRenderer = detectGpuRenderer(gl);
    let generation = 0, dead = false, dirty = true;
    let animated = false;
    let shadowPending: 'motion' | 'casters' | null = null;
    const chunks = new Map<string, ChunkBuffer>();
    const fades = new Map<string, FadeAnim>();
    const retiring = new Map<string, RetiringChunk>();
    const prevVisible = new Set<string>();
    const resetChunks = () => {
      chunks.forEach(c => geo.remove(c)); chunks.clear();
      retiring.forEach(r => geo.remove(r.chunk)); retiring.clear();
      fades.clear(); prevVisible.clear();
      // The draw lists outlive a frame: they must not keep freed chunks (and their sort data) alive.
      viewed.clear(); macros.clear(); casters.clear(); transparent.clear(); visibleMacros.clear();
      forgetChanges();
      shadowKey.valid = false;
      dirty = true;
    };
    let hasEye = false;
    // Per-frame scratch, reused to keep the render loop free of garbage.
    const eye: Vec3 = [0, 0, 0], fwd: Vec3 = [0, 0, 0], focusAt: Vec3 = [0, 0, 0];
    const proj = mat4(), view = mat4(), vp = mat4(), inv = mat4(), shift = mat4(), mainShadow = mat4();
    let light = mat4(), cachedLight = light;
    /** Inputs `light` was built from: an unchanged anchor, sun and map size reuse the matrix as is. */
    const lightKey = { valid: false, ax: 0, ay: 0, az: 0, sx: 0, sy: 0, sz: 0, size: 0 };
    /** Last atmosphere and its inputs: the sky only changes when the game clock, weather or dimension does. */
    let env = atmosphere(6000, 'overworld', false), envTime = 6000, envDimension = 'overworld', envRaining = false;
    const sortBudget = { left: 0 }, noBudget = { left: 0 };
    /** Detail mask window origin of the current frame, in superchunks (set at the top of `draw`). */
    let mox = 0, moz = 0;
    const frustum = new Float64Array(24), lightFrustum = new Float64Array(24);
    const viewed = new ChunkList(), macros = new ChunkList(), casters = new ChunkList(), transparent = new ChunkList();
    const visibleMacros = new ChunkList();
    // Keys that changed visibility this frame: empty (and untouched) on every steady frame.
    const enteredMacro: string[] = [], leftMacro: string[] = [], enteredDetail: string[] = [], leftDetail: string[] = [];
    const stale: string[] = [];
    const forgetChanges = () => {
      if (enteredMacro.length) enteredMacro.length = 0;
      if (leftMacro.length) leftMacro.length = 0;
      if (enteredDetail.length) enteredDetail.length = 0;
      if (leftDetail.length) leftDetail.length = 0;
      if (stale.length) stale.length = 0;
    };
    const mask = new Uint32Array(MASK);
    const fadeMask = new Uint32Array(MASK * 4);
    let cssW = 0, cssH = 0;
    const stats: RenderStats = { drawCalls: 0, triangles: 0, shadowDrawCalls: 0, shadowPasses: 0, chunks: 0, macroChunks: 0, overviewTiles: 0 };
    /** What the cached shadow map was rendered for. */
    const shadowKey = { valid: false, ax: 0, ay: 0, az: 0, sun: [0, 0, 0] as Vec3, count: 0, sum: 0, mix: 0, at: -Infinity };
    const anchor: Vec3 = [0, 0, 0];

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

    const writeMask = (c: ChunkBuffer, steps: number) => {
      if (steps <= 0) return;
      const mx = Math.round(c.x / 64) - mox, mz = Math.round(c.z / 64) - moz;
      if (mx < 0 || mx >= MASK || mz < 0 || mz >= MASK) return;
      const idx = mz * 4 + (mx >> 3), sh = (mx & 7) * 4;
      const prevBit = (mask[mz]! >>> mx) & 1;
      const prevSteps = prevBit ? (((fadeMask[idx]! >>> sh) & 15) + 1) : 0;
      const nextSteps = Math.max(prevSteps, steps);
      mask[mz] = (mask[mz]! | (1 << mx)) >>> 0;
      fadeMask[idx] = ((fadeMask[idx]! & ~(15 << sh)) | ((nextSteps - 1) << sh)) >>> 0;
    };
    const pushVisible = (c: ChunkBuffer) => {
      const x = c.x - eye[0], z = c.z - eye[2], y = c.minY - eye[1], top = c.maxY - eye[1], ext = c.extent;
      // Baked custom models (fences, signs, etc.) can extend outside their nominal cell.
      if (boxVisible(frustum, x - 2, y - 2, z - 2, x + ext + 2, top + 2, z + ext + 2)) {
        (c.unitScale !== 1 ? macros : viewed).push(c);
        animated ||= c.animated;
      }
    };
    const overlapsAny = (c: ChunkBuffer, list: ChunkList) => {
      for (let i = 0; i < list.n; i++) {
        const o = list.items[i]!;
        if (o !== c && overlaps(c, o)) return true;
      }
      return false;
    };
    const overlapsOutgoingMacro = (c: ChunkBuffer) => {
      for (const k of leftMacro) {
        const o = chunks.get(k);
        if (o && o !== c && overlaps(c, o)) return true;
      }
      for (const [k, f] of fades) {
        if (f.to !== 0) continue;
        const o = chunks.get(k);
        if (o && o !== c && o.unitScale !== 1 && overlaps(c, o)) return true;
      }
      return false;
    };
    const dropRetiring = (key: string) => {
      const r = retiring.get(key);
      if (r) { geo.remove(r.chunk); retiring.delete(key); }
    };
    const startLeave = (key: string, duration: number, fogEmerge: boolean, invert: boolean, now: number) => {
      dropRetiring(key);
      const prev = fades.get(key);
      const cur = prev ? fadeProgress(prev, now) : 1;
      if (cur <= 0.001) { fades.delete(key); return; }
      fades.set(key, { from: cur, to: 0, start: now, duration: duration * cur, fogEmerge, invert });
    };
    const startEnter = (key: string, freshDuration: number, fogEmerge: boolean, now: number) => {
      const existing = fades.get(key);
      if (existing && existing.start < 0) return;
      const cur = existing ? fadeProgress(existing, now) : 0;
      const fog = existing ? existing.fogEmerge : fogEmerge;
      fades.set(key, { from: cur, to: 1, start: now, duration: freshDuration * (1 - cur), fogEmerge: fog, invert: false });
    };
    /** Opaque draw order: nearest first, so early-Z rejects whatever hides behind closer terrain before shading it. */
    const sortNearFirst = (list: ChunkList) => {
      if (list.n < 2) return;
      for (let i = 0; i < list.n; i++) list.items[i]!.sortDepth = nearDistance(list.items[i]!, eye[0], eye[1], eye[2]);
      sortByDepth(list.items, list.n, false);
    };
    /** Fills `transparent` with the chunks of `list` that have a blended layer, farthest first. */
    const sortBackToFront = (list: ChunkList) => {
      transparent.reset();
      for (let i = 0; i < list.n; i++) {
        const c = list.items[i]!;
        if (!c.layers[2]) continue;
        transparent.push(c);
        const half = c.extent / 2;
        c.sortDepth = ((c.x - eye[0] + half) * fwd[0] + ((c.minY + c.maxY) * 0.5 - eye[1]) * fwd[1] + (c.z - eye[2] + half) * fwd[2]);
      }
      transparent.seal();
      sortByDepth(transparent.items, transparent.n, true);
    };

    const bindAffines = () => {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, materials.affines);
      gl.activeTexture(gl.TEXTURE0);
    };

    /** Draws one layer of a chunk list. `textured` false (solid shadow casters) = one call per chunk, no binding. */
    const pass = (p: typeof main, list: ChunkList, layer: number, ox: number, oy: number, oz: number,
      f: Vec3 | null, textured: boolean, shadowPass: boolean, sortBudget?: { left: number }) => {
      gl.uniform1i(p.u('uPass'), layer);
      const uOffset = p.u('uOffset'), uScale = p.u('uUnitScale');
      const uFade = shadowPass ? null : p.u('uFadeSteps');
      const uFogEmerge = shadowPass ? null : p.u('uFogEmerge');
      let bound = -1, scale = -1, fMin = -1, fMax = -1, fFog = -1;
      for (let i = 0; i < list.n; i++) {
        const c = list.items[i]!;
        const l: LayerBuffer | null | undefined = c.layers[layer];
        if (!l) continue;
        if (f) l.sort?.(f, sortBudget);
        if (c.unitScale !== scale) { gl.uniform1f(uScale, c.unitScale); scale = c.unitScale; }
        if (!shadowPass) {
          if (c.fadeMin !== fMin || c.fadeMax !== fMax) { gl.uniform2i(uFade, c.fadeMin, c.fadeMax); fMin = c.fadeMin; fMax = c.fadeMax; }
          if (c.fogEmerge !== fFog) { gl.uniform1f(uFogEmerge, c.fogEmerge); fFog = c.fogEmerge; }
        }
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
      animated = false;
      cssW = canvas.clientWidth; cssH = canvas.clientHeight;
      if (!cssW || !cssH) { hasEye = false; return; }
      const fast = settings.quality === 'fast';
      const maxDpr = settings.quality === 'ultra' ? 2 : fast ? 1 : 1.5;
      const scale = Math.max(0.5, Math.min(1, settings.renderScale ?? 1));
      const dpr = Math.max(0.5, Math.min(maxDpr, (globalThis as { devicePixelRatio?: number }).devicePixelRatio || 1) * scale);
      const w = Math.max(1, Math.round(cssW * dpr)), h = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      // The camera fills our scratch vectors (a test double may hand back its own arrays: copy those).
      const e = eye, f = fwd, focus = focusAt;
      const ce = camera.eye(e), cf = camera.forward(f), cfo = camera.focus(focus);
      if (ce !== e) { e[0] = ce[0]; e[1] = ce[1]; e[2] = ce[2]; }
      if (cf !== f) { f[0] = cf[0]; f[1] = cf[1]; f[2] = cf[2]; }
      if (cfo !== focus) { focus[0] = cfo[0]; focus[1] = cfo[1]; focus[2] = cfo[2]; }
      hasEye = true;
      const focusDistance = camera.mode === 'fly' ? 0 : camera.distance;
      const [near, far] = depthRange(camera);
      multiply(vp, perspective(proj, camera.fov, w / h, near, far), viewRotation(view, f));
      invert(inv, vp);
      if (settings.time !== envTime || settings.dimension !== envDimension || settings.raining !== envRaining) {
        env = atmosphere(settings.time, settings.dimension, settings.raining);
        envTime = settings.time; envDimension = settings.dimension; envRaining = settings.raining;
      }
      // `fancy` shades from a 1024² map, `ultra` from 2048²; without shadows only the 1×1 placeholder stays.
      const terrainSteps = Math.max(0, Math.min(16, Math.round((settings.terrainAlpha ?? 1) * 16)));
      const wantShadows = settings.shadows && !fast && env.castsShadow && terrainSteps > 0;
      let shadows = false;
      if (wantShadows) {
        const size = shadowSizeFor(settings.quality);
        // A driver that cannot provide the 2048² map still shades `ultra` from the 1024² one.
        shadows = ensureShadow(size) || (size > SHADOW_SIZE_FANCY && ensureShadow(SHADOW_SIZE_FANCY));
      }
      if (!shadows) ensureShadow(1);
      frustumPlanes(vp, frustum);
      viewed.reset(); macros.reset(); casters.reset();
      mask.fill(0); fadeMask.fill(0);
      const now = clock();
      mox = Math.floor(e[0] / 64) - MASK / 2; moz = Math.floor(e[2] / 64) - MASK / 2;

      // Update bidirectional crossfade & fog-emerge state for newly entering / leaving chunks.
      visibleMacros.reset();
      forgetChanges(); // normally empty already; a frame that threw midway must not leave keys behind
      for (const key of visible) {
        const c = chunks.get(key);
        if (!c) continue;
        const macro = c.unitScale !== 1;
        if (macro) visibleMacros.push(c);
        if (!prevVisible.has(key)) (macro ? enteredMacro : enteredDetail).push(key);
      }
      visibleMacros.seal();
      for (const key of prevVisible) {
        if (visible.has(key)) continue;
        const c = chunks.get(key);
        if (!c) { stale.push(key); continue; }
        (c.unitScale !== 1 ? leftMacro : leftDetail).push(key);
      }
      for (const key of leftMacro) {
        const replaced = overlapsAny(chunks.get(key)!, visibleMacros);
        startLeave(key, MACRO_CROSSFADE_MS, !replaced, replaced, now);
      }
      for (const key of enteredMacro) {
        const hasPrev = overlapsOutgoingMacro(chunks.get(key)!);
        startEnter(key, hasPrev ? MACRO_CROSSFADE_MS : MACRO_FADE_IN_MS, !hasPrev, now);
      }
      for (const key of leftDetail) {
        startLeave(key, DETAIL_FADE_OUT_MS, !overlapsAny(chunks.get(key)!, visibleMacros), false, now);
      }
      for (const key of enteredDetail) {
        startEnter(key, DETAIL_FADE_IN_MS, !overlapsAny(chunks.get(key)!, visibleMacros), now);
      }
      // prevVisible := the visible keys that have a mesh. Patched with this frame's changes only: clearing and
      // refilling the set every frame would rebuild its hash table each time.
      for (const key of leftMacro) prevVisible.delete(key);
      for (const key of leftDetail) prevVisible.delete(key);
      for (const key of enteredMacro) prevVisible.add(key);
      for (const key of enteredDetail) prevVisible.add(key);
      if (stale.length) {
        for (const key of stale) prevVisible.delete(key);
        stale.length = 0;
      }
      // Only non-empty on a frame where visibility changed: no keys stay pinned while the view is still.
      forgetChanges();

      anchor[0] = snap(focus[0]); anchor[1] = snap(focus[1]); anchor[2] = snap(focus[2]);
      const k = shadowKey;
      const reuseShadow = shadows && settings.moving && k.valid &&
        Math.hypot(focus[0] - k.ax, focus[1] - k.ay, focus[2] - k.az) <= SHADOW_RADIUS * 0.4;
      if (shadows && !reuseShadow) {
        const lk = lightKey, sun = env.sun;
        if (!lk.valid || lk.ax !== anchor[0] || lk.ay !== anchor[1] || lk.az !== anchor[2] ||
            lk.sx !== sun[0] || lk.sy !== sun[1] || lk.sz !== sun[2] || lk.size !== shadow.size) {
          // A fresh matrix on purpose: `cachedLight` may still point at the one the stored map was rendered with.
          light = shadowMatrix(anchor, anchor, sun, shadow.size);
          frustumPlanes(light, lightFrustum);
          lk.valid = true; lk.ax = anchor[0]; lk.ay = anchor[1]; lk.az = anchor[2];
          lk.sx = sun[0]; lk.sy = sun[1]; lk.sz = sun[2]; lk.size = shadow.size;
        }
      }
      let count = 0, sum = 0, mix = 0;
      const r2 = SHADOW_CASTER_RADIUS * SHADOW_CASTER_RADIUS;
      for (const key of visible) {
        const c = chunks.get(key);
        if (!c) continue;
        const f = fades.get(key);
        let steps = 16;
        if (f) {
          const val = fadeProgress(f, now);
          if (fadeDone(f, now)) {
            fades.delete(key);
            c.fadeMin = 0; c.fadeMax = 16; c.fogEmerge = 1;
          } else {
            steps = applyFade(c, f, val);
          }
        } else {
          c.fadeMin = 0; c.fadeMax = 16; c.fogEmerge = 1;
        }
        const macro = c.unitScale !== 1;
        pushVisible(c);
        if (!macro) {
          // Detail coverage: the macro pass discards complementarily under every displayed detail superchunk.
          writeMask(c, retiring.has(key) ? 16 : steps);
        }
        if (!shadows || reuseShadow || macro || c.lod > SHADOW_CASTER_MAX_LOD) continue;
        const ax = c.x - anchor[0], az = c.z - anchor[2];
        const dx = ax > 0 ? ax : ax + 64 < 0 ? -(ax + 64) : 0, dz = az > 0 ? az : az + 64 < 0 ? -(az + 64) : 0;
        if (dx * dx + dz * dz > r2) continue;
        if (!boxVisible(lightFrustum, ax - 2, c.minY - anchor[1] - 2, az - 2, ax + 66, c.maxY - anchor[1] + 2, az + 66)) continue;
        casters.push(c);
        count++; sum = (sum + c.id) % 2147483647; mix = (mix ^ Math.imul(c.id, 2654435761)) >>> 0;
      }
      // Keep fading-out resident chunks drawing until their dissolve finishes.
      if (fades.size) for (const [key, f] of fades) {
        if (visible.has(key)) continue;
        const c = chunks.get(key);
        if (!c || f.to > 0) { fades.delete(key); continue; }
        const val = fadeProgress(f, now);
        if (fadeDone(f, now)) { fades.delete(key); continue; }
        const steps = applyFade(c, f, val);
        pushVisible(c);
        if (c.unitScale === 1) writeMask(c, steps);
      }
      // Keep replaced same-key LOD meshes drawing complementarily until crossfade finishes, then free GPU buffers.
      if (retiring.size) for (const [key, r] of retiring) {
        const val = fadeProgress(r.fade, now);
        if (fadeDone(r.fade, now)) { geo.remove(r.chunk); retiring.delete(key); continue; }
        applyFade(r.chunk, r.fade, val);
        pushVisible(r.chunk);
      }
      viewed.seal(); macros.seal(); casters.seal();
      stats.chunks = viewed.n + macros.n;
      stats.macroChunks = macros.n;
      sortNearFirst(viewed);
      sortNearFirst(macros);
      gl.activeTexture(gl.TEXTURE0);
      // 8× / 4× / 2× anisotropic filtering for ultra / fancy / fast; touches GL only when the preset changes.
      materials.setAnisotropy(anisotropyFor(settings.quality));
      animated &&= terrainSteps > 0;
      if (animated) materials.animate(Math.floor(now / 50));
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      bindAffines();
      if (shadows && !reuseShadow) {
        const sun = env.sun;
        const turned = 1 - (k.sun[0] * sun[0] + k.sun[1] * sun[1] + k.sun[2] * sun[2]) > SUN_EPSILON;
        const moved = k.ax !== anchor[0] || k.ay !== anchor[1] || k.az !== anchor[2];
        const castersChanged = k.count !== count || k.sum !== sum || k.mix !== mix;
        const t = castersChanged && k.valid && !turned && !moved ? clock() : 0;
        // Caster-only changes (tiles streaming in) are throttled; the stale map stays until the next allowed pass.
        if (!k.valid || turned || moved || shadowPending === 'motion' || (castersChanged && t - k.at >= SHADOW_CASTER_THROTTLE_MS)) {
          // Rendered relative to the anchor, so camera moves within one anchor cell reuse it unchanged.
          gl.bindFramebuffer(gl.FRAMEBUFFER, shadow.fbo);
          gl.viewport(0, 0, shadow.size, shadow.size);
          gl.clear(gl.DEPTH_BUFFER_BIT);
          caster.use();
          gl.uniformMatrix4fv(caster.u('uShadowMat'), false, light);
          gl.uniform1i(caster.u('uTex'), 0);
          gl.uniform1i(caster.u('uAffine'), 2);
          pass(caster, casters, 0, anchor[0], anchor[1], anchor[2], null, false, true);
          pass(caster, casters, 1, anchor[0], anchor[1], anchor[2], null, true, true);
          cachedLight = light;
          stats.shadowPasses++;
          k.valid = true; k.ax = anchor[0]; k.ay = anchor[1]; k.az = anchor[2];
          k.count = count; k.sum = sum; k.mix = mix; k.at = clock();
          k.sun[0] = sun[0]; k.sun[1] = sun[1]; k.sun[2] = sun[2];
          shadowPending = null;
        } else shadowPending = castersChanged ? 'casters' : null;
      } else if (reuseShadow) shadowPending = 'motion';
      else { k.valid = false; shadowPending = null; }
      if (shadows) {
        // The cached matrix belongs to its original anchor, not the current focus.
        shift[12] = e[0] - k.ax; shift[13] = e[1] - k.ay; shift[14] = e[2] - k.az;
        multiply(mainShadow, cachedLight, shift);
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
      stats.drawCalls++;
      stats.overviewTiles = 0;
      const tiles = settings.overview;
      if (tiles && tiles.keys.length) {
        // The 2D map: painted before any mesh and without depth, so resident 3D terrain always covers it.
        ground.use();
        gl.disable(gl.CULL_FACE);
        gl.uniformMatrix4fv(ground.u('uViewProj'), false, vp);
        const day = 1 - env.night;
        gl.uniform3f(ground.u('uLight'), 0.35 + 0.65 * day, 0.37 + 0.63 * day, 0.45 + 0.55 * day);
        gl.uniform3fv(ground.u('uFogColor'), env.horizon);
        const fogEnd = Math.min(far, Math.max(focusDistance, tiles.y < e[1] ? e[1] - tiles.y : 0) * 1.8 + 2800);
        gl.uniform2f(ground.u('uFog'), fogEnd * 0.66, fogEnd);
        gl.uniform1i(ground.u('uMap'), 3);
        gl.activeTexture(gl.TEXTURE3);
        for (const key of tiles.keys) {
          const t = overviewTex.get(key);
          if (!t) continue;
          gl.bindTexture(gl.TEXTURE_2D, t.tex);
          gl.uniform4f(ground.u('uRect'), t.x0 - e[0], t.z0 - e[2], t.size, tiles.y - e[1]);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          stats.drawCalls++; stats.triangles += 2; stats.overviewTiles++;
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.enable(gl.CULL_FACE);
      }
      if (terrainSteps === 0) {
        stats.chunks = stats.macroChunks = 0;
        gl.bindVertexArray(null);
        dirty = false;
        return;
      }

      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      main.use();
      gl.uniformMatrix4fv(main.u('uViewProj'), false, vp);
      gl.uniform1i(main.u('uTerrainSteps'), terrainSteps);
      gl.uniformMatrix4fv(main.u('uShadowMat'), false, shadows ? mainShadow : light);
      gl.uniform3fv(main.u('uSunDir'), env.sun);
      gl.uniform3fv(main.u('uSunColor'), env.direct);
      gl.uniform3fv(main.u('uAmbient'), env.ambient);
      gl.uniform3f(main.u('uBlockColor'), 1.0, 0.8, 0.56);
      gl.uniform1f(main.u('uSkyless'), +env.skyless);
      gl.uniform3fv(main.u('uFogColor'), env.horizon);
      // Voxy-style distant clarity: keep near & mid-field fog-free and push horizon fade far out.
      const farFog = Math.min(far, focusDistance * 1.8 + (env.skyless ? 520 : settings.raining ? 1100 : 2800));
      gl.uniform2f(main.u('uFog'), farFog * 0.66, farFog);
      gl.uniform1f(main.u('uShadowOn'), shadows ? (settings.quality === 'ultra' ? 2 : 1) : 0);
      gl.uniform1f(main.u('uShadowTexel'), 1 / shadow.size);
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
      if (macros.n) {
        gl.uniform1f(main.u('uMacro'), 1);
        gl.uniform1uiv(main.u('uMask'), mask);
        gl.uniform4uiv(main.u('uFadeMask'), fadeMask);
        gl.uniform2f(main.u('uMaskOrigin'), mox * 64 - e[0], moz * 64 - e[2]);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(MACRO_POLYGON_OFFSET[0], MACRO_POLYGON_OFFSET[1]);
        pass(main, macros, 0, e[0], e[1], e[2], null, true, false);
        pass(main, macros, 1, e[0], e[1], e[2], null, true, false);
        gl.disable(gl.POLYGON_OFFSET_FILL);
        gl.uniform1f(main.u('uMacro'), 0);
      }
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      // Cap per-frame translucent re-sorts while rotating so spinning stays as smooth as panning.
      sortBudget.left = 3; noBudget.left = 0;
      if (macros.n) {
        sortBackToFront(macros);
        if (transparent.n) {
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
      for (let i = transparent.n - 1; i >= 0 && sortBudget.left > 0; i--) {
        transparent.items[i]!.layers[2]?.sort?.(f, sortBudget);
      }
      if (transparent.n) pass(main, transparent, 2, e[0], e[1], e[2], f, true, false, noBudget);
      gl.disable(gl.BLEND);
      gl.depthMask(true);
      gl.bindVertexArray(null);
      // A rotation can leave more translucent chunks waiting for their turn.
      dirty = sortBudget.left === 0;
    }

    return {
      stats,
      gpuRenderer,
      // Motion debt is paid by the full-resolution restore frame, not by polling at 30 Hz.
      get needsDraw() { return dirty || shadowPending === 'casters' || fades.size > 0 || retiring.size > 0; },
      get animated() { return animated; },
      async loadResources(json, signal) {
        if (dead) throw new Error('渲染器已释放');
        const ticket = ++generation;
        const next = allocateMaterials(gl, json);
        const active = () => generation === ticket && !dead && !signal?.aborted;
        try {
          if (json) await decodeMaterials(gl, json, next, active, signal);
          if (!active()) throw new DOMException('资源加载已取消', 'AbortError');
          resetChunks(); materials.dispose(); materials = next;
          return next.resources;
        } catch (err) { next.dispose(); throw err; }
      },
      put(key, mesh) {
        if (dead) return;
        const next = geo.upload(mesh, materials);
        const prev = chunks.get(key);
        if (prev) {
          const oldRet = retiring.get(key);
          if (oldRet) { geo.remove(oldRet.chunk); retiring.delete(key); }
          if (prevVisible.has(key) && prev.lod !== next.lod) {
            retiring.set(key, {
              chunk: prev,
              fade: { from: 1, to: 0, start: -1, duration: MACRO_CROSSFADE_MS, fogEmerge: false, invert: true },
            });
            fades.set(key, { from: 0, to: 1, start: -1, duration: MACRO_CROSSFADE_MS, fogEmerge: false, invert: false });
          } else {
            geo.remove(prev);
          }
        }
        chunks.set(key, next);
        dirty = true;
      },
      remove(key) {
        const c = chunks.get(key);
        if (c) { geo.remove(c); chunks.delete(key); dirty = true; }
        const r = retiring.get(key);
        if (r) { geo.remove(r.chunk); retiring.delete(key); dirty = true; }
        fades.delete(key);
        prevVisible.delete(key);
      },
      putOverview(key, image, x0, z0, size) {
        if (dead) return;
        const tex = overviewTex.get(key)?.tex ?? gl.createTexture();
        if (!tex) return;
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.activeTexture(gl.TEXTURE0);
        overviewTex.set(key, { tex, x0, z0, size });
        dirty = true;
      },
      removeOverview(key) {
        const t = overviewTex.get(key);
        if (!t) return;
        gl.deleteTexture(t.tex);
        overviewTex.delete(key);
        dirty = true;
      },
      draw,
      project(p) {
        if (!hasEye || dead) return null;
        const [x, y, z, w] = transformPoint(vp, [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]);
        if (!(w > 0 && Math.abs(x) <= w && Math.abs(y) <= w && Math.abs(z) <= w)) return null;
        return [(x / w + 1) * cssW / 2, (1 - y / w) * cssH / 2];
      },
      clip(p) {
        if (!hasEye || dead) return null;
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
