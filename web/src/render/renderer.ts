import { t } from '../ui/i18n';
import type { MeshResult } from '../mesh/vertex';
import type { BakedJson, CompiledResources } from '../resources/baked';
import { detectGpuRenderer, shouldUseAntialias, type Quality } from './adaptive';
import type { Camera } from './camera';
import { blendedNear, blendedProjection, copyVec3, invert, mat4, multiply, perspective, transformPoint, viewRotation, type Mat4, type Vec3 } from './math';
import { boxEntry, raycastQuads, type Ray, type SurfaceHit } from './pick';
import { createDrawLists, type ChunkList } from './webgl2/drawLists';
import { Geometry, type LayerBuffer } from './webgl2/geometry';
import { atmosphere, shadowRadiusFor, shadowSizeFor } from './webgl2/lighting';
import { allocateMaterials, anisotropyFor, decodeMaterials } from './webgl2/materials';
import { createOverviewTextures, program, resourceScope } from './webgl2/resources';
import { MAIN_FS, MAIN_VS, OVERVIEW_FS, OVERVIEW_VS, SHADOW_FS, SHADOW_VS, SKY_FS, SKY_VS } from './webgl2/shaders';
import { createShadowMap } from './webgl2/shadows';

const BLOCK_COLOR: Vec3 = [1.0, 0.8, 0.56];

export { DETAIL_FADE_IN_MS, DETAIL_FADE_OUT_MS, MACRO_FADE_IN_MS, MACRO_CROSSFADE_MS } from './webgl2/drawLists';
export { SHADOW_CASTER_RADIUS, SHADOW_CASTER_MAX_LOD, SHADOW_ANCHOR_STEP, SHADOW_CASTER_THROTTLE_MS } from './webgl2/shadows';

/** 'ultra' = 极清 (shadows, DPR ≤ 2, wider LOD0/LOD1); 'fancy' = 光影 (shadows, DPR ≤ 1.5); 'fast' = 流畅 (no shadows, DPR 1). */
export type { Quality } from './adaptive';
export interface RenderSettings {
  /** Shared CSS dimensions from the viewer's resize observer. */
  viewport?: { width: number; height: number };
  time: number;
  dimension: string;
  shadows: boolean;
  raining: boolean;
  quality?: Quality;
  /** Optional dynamic resolution scale in [0.5, 1.0] (default 1.0) for the runtime FPS guardrail. */
  renderScale?: number;
  /** Sustained guard scale before the short motion reduction, used for tile level selection. */
  overviewScale?: number;
  /** Includes the short resolution debounce after camera motion. */
  moving?: boolean;
  /** 2D overview tiles to paint under the terrain (coarse first) on the plane `y`; see `stream/overviewLayer.ts`. */
  overview?: { keys: readonly string[]; y: number };
  /** 3D terrain opacity over the 2D overview in [0, 1] (default 1); 0 skips every mesh pass. */
  terrainAlpha?: number;
}
interface RenderStats {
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
  /** Device pixels at the selected quality and guard scale, independent of temporary motion scaling. */
  readonly overviewViewport: Readonly<{ width: number; height: number }>;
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
  project(p: Vec3, out?: [number, number]): [number, number] | null;
  /** Clip-space position (view-projection of the last drawn frame) without frustum culling; null before the first frame. */
  clip(p: Vec3): [number, number, number, number] | null;
  /** View ray of the last drawn frame through a CSS pixel; null before the first frame. */
  ray(x: number, y: number): Ray | null;
  /** The surface the last drawn frame shows at a CSS pixel: 3D terrain, else the 2D overview; null for sky and holes. */
  pick(x: number, y: number): SurfaceHit | null;
  dispose(): void;
}

/** Macro tiles are pushed back in depth so coplanar detail superchunks always win (no z-fighting). */
export const MACRO_POLYGON_OFFSET: readonly [factor: number, units: number] = [2, 4];

export function createRenderer(canvas: HTMLCanvasElement): Renderer {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: shouldUseAntialias(), powerPreference: 'default' });
  if (!gl) throw new Error(t('errorNoWebgl'));
  return initRenderer(canvas, gl);
}

/**
 * Near / far planes of a frame. A high overview never has terrain right at the lens: the near plane follows the
 * orbit distance (≤ 8 blocks up to 2400, then 1/300 of it), so far / near stays below ~1000 and 24-bit depth keeps
 * about one block of precision even at the 100 000-block ceiling.
 */
function nearPlane(near: number, d: number): number {
  return Math.max(near, d / 300);
}

/**
 * An orthographic view has no lens for terrain to be in front of: towers near the bottom edge stand behind the eye plane
 * and must not be cut open. Its depth is linear, so the range only covers what the steepest and flattest pitch can show.
 */
export function depthRange(camera: Camera, out: [number, number] = [0, 0]): [number, number] {
  const d = camera.mode === 'fly' ? 0 : camera.distance;
  out[0] = blendedNear(nearPlane(camera.near, d), d, camera.ortho, d * 0.5 + 2048);
  out[1] = camera.ortho === 1 ? d * 3 + 2048 : camera.far;
  return out;
}

interface RendererOptions {
  /** Clock for the shadow re-render throttle (default `performance.now`). */
  now?: () => number;
}

/** Exposed for tests: any WebGL2-compatible context (including a recording fake). */
export function initRenderer(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, options: RendererOptions = {}): Renderer {
  const clock = options.now ?? (() => performance.now());
  const { own, dispose } = resourceScope();
  try {
    const main = own(program(gl, MAIN_VS, MAIN_FS));
    const caster = own(program(gl, SHADOW_VS, SHADOW_FS));
    const sky = own(program(gl, SKY_VS, SKY_FS));
    const ground = own(program(gl, OVERVIEW_VS, OVERVIEW_FS));
    const overviewTex = own(createOverviewTextures(gl));
    const shadow = own(createShadowMap(gl, clock));
    const geo = own(new Geometry(gl));
    let materials = allocateMaterials(gl, null);
    own({ dispose: () => materials.dispose() });
    const gpuRenderer = detectGpuRenderer(gl);
    let generation = 0, dead = false, dirty = true;
    let animated = false, hasEye = false;
    // Per-frame scratch, reused to keep the render loop free of garbage.
    const eye: Vec3 = [0, 0, 0], fwd: Vec3 = [0, 0, 0], focusAt: Vec3 = [0, 0, 0];
    const proj = mat4(), view = mat4(), vp = mat4(), inv = mat4(), range: [number, number] = [0, 0];
    const lists = createDrawLists(geo, eye, fwd);
    const { viewed, macros, transparent, mask, fadeMask, sortBackToFront } = lists;
    own({ dispose: lists.resetChunks });
    /** Last atmosphere and its inputs: the sky only changes when the game clock, weather or dimension does. */
    let env = atmosphere(6000, 'overworld', false), envTime = 6000, envDimension = 'overworld', envRaining = false;
    // Uniform values live on each program, even across frames where a pass was skipped.
    let skyEnv: typeof env | undefined, groundEnv: typeof env | undefined, mainEnv: typeof env | undefined;
    let boundPage = -1;
    const clipPoint: [number, number, number, number] = [0, 0, 0, 0];
    const sortBudget = { left: 0 }, noBudget = { left: 0 };
    let cssW = 0, cssH = 0;
    const overviewViewport = { width: 0, height: 0 };
    let nearShown = 0, orthoShown = 0, shiftShown = 0, terrainShown = false, tilesShown: RenderSettings['overview'];
    const stats: RenderStats = { drawCalls: 0, triangles: 0, shadowDrawCalls: 0, shadowPasses: 0, chunks: 0, macroChunks: 0, overviewTiles: 0 };

    const bindAffines = () => {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, materials.affines);
      gl.activeTexture(gl.TEXTURE0);
    };

    /** Draws one layer of a chunk list. `textured` false (solid shadow casters) = one call per chunk, no binding. */
    const pass = (p: typeof main, list: ChunkList, layer: number, ox: number, oy: number, oz: number,
      f: Vec3 | null, textured: boolean, shadowPass: boolean, sortBudget?: { left: number }) => {
      if (!list.n) return;
      gl.uniform1i(p.u('uPass'), layer);
      const uOffset = p.u('uOffset'), uScale = p.u('uUnitScale');
      const uFade = shadowPass ? null : p.u('uFadeSteps');
      const uFogEmerge = shadowPass ? null : p.u('uFogEmerge');
      let scale = -1, fMin = -1, fMax = -1, fFog = -1;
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
          if (boundPage !== run.page) {
            gl.bindTexture(gl.TEXTURE_2D_ARRAY, materials.pages[run.page]!.texture);
            boundPage = run.page;
          }
          gl.drawElements(gl.TRIANGLES, run.count * 6, l.indexBytes === 12 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, run.first * l.indexBytes);
          stats.drawCalls++; stats.triangles += run.count * 2;
          if (shadowPass) stats.shadowDrawCalls++;
        }
      }
    };

    function drawCasters(casters: ChunkList, anchor: Vec3, light: Mat4): void {
      caster.use();
      gl.uniformMatrix4fv(caster.u('uShadowMat'), false, light);
      gl.uniform1i(caster.u('uTex'), 0);
      gl.uniform1i(caster.u('uAffine'), 2);
      pass(caster, casters, 0, anchor[0], anchor[1], anchor[2], null, false, true);
      pass(caster, casters, 1, anchor[0], anchor[1], anchor[2], null, true, true);
      stats.shadowPasses++;
    }

    function draw(camera: Camera, settings: RenderSettings, visible: Set<string>): void {
      if (dead || gl.isContextLost()) return;
      stats.drawCalls = 0; stats.triangles = 0; stats.shadowDrawCalls = 0;
      animated = false;
      cssW = settings.viewport?.width ?? canvas.clientWidth;
      cssH = settings.viewport?.height ?? canvas.clientHeight;
      if (!cssW || !cssH) { hasEye = false; return; }
      const fast = settings.quality === 'fast';
      const maxDpr = settings.quality === 'ultra' ? 2 : fast ? 1 : 1.5;
      const scale = Math.max(0.5, Math.min(1, settings.renderScale ?? 1));
      const baseDpr = Math.min(maxDpr, globalThis.devicePixelRatio || 1);
      const dpr = Math.max(0.5, baseDpr * scale);
      // Starting or stopping a drag must not cancel pending tiles and request a different LOD.
      const overviewDpr = Math.max(0.5, baseDpr * (settings.overviewScale ?? 1));
      overviewViewport.width = Math.max(1, Math.round(cssW * overviewDpr));
      overviewViewport.height = Math.max(1, Math.round(cssH * overviewDpr));
      const w = Math.max(1, Math.round(cssW * dpr)), h = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      // The camera fills our scratch vectors (a test double may hand back its own arrays: copy those).
      const e = eye, f = fwd, focus = focusAt;
      const ce = camera.eye(e), cf = camera.forward(f), cfo = camera.focus(focus);
      if (ce !== e) copyVec3(e, ce);
      if (cf !== f) copyVec3(f, cf);
      if (cfo !== focus) copyVec3(focus, cfo);
      hasEye = true;
      tilesShown = settings.overview;
      const focusDistance = camera.mode === 'fly' ? 0 : camera.distance;
      const [near, far] = depthRange(camera, range), ortho = camera.ortho;
      viewRotation(view, f);
      if (ortho) {
        // Parallel rays would paint the whole sky in one colour: the backdrop keeps the perspective view of this pose.
        invert(inv, multiply(inv, perspective(proj, camera.fov, w / h, camera.near, camera.far), view));
      }
      multiply(vp, blendedProjection(proj, camera.fov, w / h, near, far, focusDistance, ortho), view);
      if (!ortho) invert(inv, vp);
      if (settings.time !== envTime || settings.dimension !== envDimension || settings.raining !== envRaining) {
        env = atmosphere(settings.time, settings.dimension, settings.raining);
        envTime = settings.time; envDimension = settings.dimension; envRaining = settings.raining;
      }
      nearShown = near; orthoShown = ortho; shiftShown = ortho * focusDistance;
      // `fancy` shades from a 1024² map, `ultra` from 2048²; without shadows only the 1×1 placeholder stays.
      const terrainSteps = Math.max(0, Math.min(16, Math.round((settings.terrainAlpha ?? 1) * 16)));
      terrainShown = terrainSteps > 0;
      const wantShadows = settings.shadows && !fast && env.castsShadow && terrainSteps > 0;
      const addCaster = shadow.begin(focus, env.sun, wantShadows ? shadowSizeFor(settings.quality) : 0, settings.moving,
        shadowRadiusFor(camera.mode, focusDistance));
      const now = clock();
      // At altitude, let outstanding cross-fades release retired buffers, then skip all terrain traversal.
      if (terrainSteps || lists.fading) animated = lists.prepare(visible, vp, now, addCaster, camera.mode === 'diorama' ? focus : e) && terrainSteps > 0;
      stats.chunks = viewed.n + macros.n;
      stats.macroChunks = macros.n;
      if (terrainSteps) {
        gl.activeTexture(gl.TEXTURE0);
        materials.setAnisotropy(anisotropyFor(settings.quality));
        if (animated) materials.animate(Math.floor(now / 50));
        boundPage = -1;
        bindAffines();
      }
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      shadow.render(e, env.sun, drawCasters);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      sky.use();
      gl.uniformMatrix4fv(sky.u('uInvViewProj'), false, inv);
      if (skyEnv !== env) {
        gl.uniform3fv(sky.u('uHorizon'), env.horizon);
        gl.uniform3fv(sky.u('uZenith'), env.zenith);
        gl.uniform3fv(sky.u('uSunDir'), env.sun);
        gl.uniform3fv(sky.u('uSunGlow'), env.glow);
        gl.uniform1f(sky.u('uNight'), env.night);
        gl.uniform1f(sky.u('uClearSky'), settings.raining ? 0.08 : 1);
        gl.uniform1f(sky.u('uSkyless'), +env.skyless);
        skyEnv = env;
      }
      gl.bindVertexArray(null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      stats.drawCalls++;
      stats.overviewTiles = 0;
      const tiles = settings.overview;
      // Both passes need the same fog at the seam, including in rain and skyless dimensions.
      const distance = tiles?.keys.length ? Math.max(focusDistance, e[1] - tiles.y) : focusDistance;
      const farFog = Math.min(camera.far, distance * 1.8 + (env.skyless ? 520 : settings.raining ? 1100 : 2800));
      if (tiles && tiles.keys.length) {
        // The 2D map: painted before any mesh and without depth, so resident 3D terrain always covers it.
        ground.use();
        gl.disable(gl.CULL_FACE);
        gl.uniformMatrix4fv(ground.u('uViewProj'), false, vp);
        if (groundEnv !== env) {
          gl.uniform3f(ground.u('uLight'), ...env.topLight);
          gl.uniform1f(ground.u('uNight'), env.night);
          gl.uniform1f(ground.u('uSkyless'), +env.skyless);
          gl.uniform3fv(ground.u('uBlockColor'), BLOCK_COLOR);
          gl.uniform3fv(ground.u('uFogColor'), env.horizon);
          gl.uniform1i(ground.u('uMap'), 3);
          groundEnv = env;
        }
        gl.uniform2f(ground.u('uFog'), farFog * 0.66, farFog);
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
        lists.clearFrame();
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
      gl.uniformMatrix4fv(main.u('uShadowMat'), false, shadow.matrix);
      if (mainEnv !== env) {
        gl.uniform3fv(main.u('uSunDir'), env.sun);
        gl.uniform3fv(main.u('uSunColor'), env.direct);
        gl.uniform3fv(main.u('uAmbient'), env.ambient);
        gl.uniform3fv(main.u('uBlockColor'), BLOCK_COLOR);
        gl.uniform1f(main.u('uSkyless'), +env.skyless);
        gl.uniform3fv(main.u('uFogColor'), env.horizon);
        mainEnv = env;
      }
      gl.uniform2f(main.u('uFog'), farFog * 0.66, farFog);
      gl.uniform1f(main.u('uShadowOn'), shadow.enabled ? (settings.quality === 'ultra' ? 2 : 1) : 0);
      gl.uniform1f(main.u('uShadowTexel'), 1 / shadow.size);
      gl.uniform4f(main.u('uViewpoint'), -f[0] * shiftShown, -f[1] * shiftShown, -f[2] * shiftShown, 1 - ortho);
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
        gl.uniform2f(main.u('uMaskOrigin'), lists.maskX - e[0], lists.maskZ - e[2]);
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

    function ray(x: number, y: number): Ray | null {
      if (!hasEye || dead) return null;
      const u = (2 * x / cssW - 1) / proj[0]!, v = (1 - 2 * y / cssH) / proj[5]!;
      // `d` has length 1 along the view axis, so `t` is the view depth and the near plane applies directly.
      // Orthographic rays start beside the eye and run parallel (see `blendedProjection`).
      const side = fwd.map((_, i) => u * view[i * 4]! + v * view[i * 4 + 1]!);
      const d = fwd.map((f, i) => f + (1 - orthoShown) * side[i]!) as Vec3;
      return { o: eye.map((e, i) => e + shiftShown * side[i]!) as Vec3, d, near: nearShown };
    }

    function pick(x: number, y: number): SurfaceHit | null {
      const r = ray(x, y);
      if (!r || gl.isContextLost()) return null;
      if (terrainShown) {
        const shown = lists.shown();
        const near = shown.map(c => ({ c, t: boxEntry(r, [c.x - 2, c.minY - 2, c.z - 2],
          [c.x + c.extent + 2, c.maxY + 2, c.z + c.extent + 2]) })).filter(e => e.t < Infinity).sort((a, b) => a.t - b.t);
        const detail = new Set(shown.filter(c => c.unitScale === 1).map(c => `${c.x / 64}:${c.z / 64}`));
        // The macro base is not drawn under a detail superchunk.
        const covered = (px: number, pz: number) => detail.has(`${Math.floor(px / 64)}:${Math.floor(pz / 64)}`);
        let hit: SurfaceHit | null = null, limit = Infinity;
        for (const { c, t } of near) {
          if (t >= limit) break;
          for (const layer of c.layers) {
            const found = layer && raycastQuads(geo.read(layer), c, r, limit, c.unitScale === 1 ? undefined : covered);
            if (!found) continue;
            limit = found.t;
            hit = { ray: r, point: found.point, kind: c.lod === 0 ? 'exact' : 'lod' };
          }
        }
        if (hit) return hit;
      }
      if (!tilesShown || r.d[1] === 0) return null;
      const t = (tilesShown.y - r.o[1]) / r.d[1];
      if (!(t >= r.near)) return null;
      const px = r.o[0] + r.d[0] * t, pz = r.o[2] + r.d[2] * t;
      const onTile = tilesShown.keys.some(key => {
        const tile = overviewTex.get(key);
        return tile && px >= tile.x0 && px < tile.x0 + tile.size && pz >= tile.z0 && pz < tile.z0 + tile.size;
      });
      return onTile ? { ray: r, point: [px, tilesShown.y, pz], kind: 'flat' } : null;
    }

    return {
      stats,
      overviewViewport,
      ray, pick,
      gpuRenderer,
      get needsDraw() { return dirty || shadow.needsDraw || lists.fading; },
      get animated() { return animated; },
      async loadResources(json, signal) {
        if (dead) throw new Error('渲染器已释放');
        const ticket = ++generation;
        const active = () => generation === ticket && !dead && !signal?.aborted;
        const next = json ? await decodeMaterials(gl, json, null, active, signal) : allocateMaterials(gl, null);
        try {
          if (!active()) throw new DOMException('资源加载已取消', 'AbortError');
          lists.resetChunks(); shadow.reset(); dirty = true;
          materials.dispose(); materials = next;
          return next.resources;
        } catch (err) { next.dispose(); throw err; }
      },
      put(key, mesh) {
        if (dead) return;
        lists.put(key, geo.upload(mesh, materials));
        dirty = true;
      },
      remove(key) {
        if (lists.remove(key)) dirty = true;
      },
      putOverview(key, image, x0, z0, size) {
        if (!dead && overviewTex.put(key, image, x0, z0, size)) dirty = true;
      },
      removeOverview(key) {
        if (overviewTex.remove(key)) dirty = true;
      },
      draw,
      project(p, out = [0, 0]) {
        if (!hasEye || dead) return null;
        const [x, y, z, w] = transformPoint(vp, p, eye, clipPoint);
        if (!(w > 0 && Math.abs(x) <= w && Math.abs(y) <= w && Math.abs(z) <= w)) return null;
        out[0] = (x / w + 1) * cssW / 2;
        out[1] = (1 - y / w) * cssH / 2;
        return out;
      },
      clip(p) {
        if (!hasEye || dead) return null;
        return transformPoint(vp, p, eye);
      },
      dispose() {
        if (dead) return;
        dead = true; generation++; dirty = true;
        try { gl.useProgram(null); } finally { dispose(); }
      },
    };
  } catch (err) { dispose(); throw err; }
}
