import { boxVisible, frustumPlanes, lerp, smoothstep, type Mat4, type Vec3 } from '../math';
import type { ChunkBuffer, Geometry } from './geometry';

/** Bidirectional Bayer crossfade & horizon fog-emerge durations (ms). */
export const DETAIL_FADE_IN_MS = 250;
export const DETAIL_FADE_OUT_MS = 220;
export const MACRO_FADE_IN_MS = 280;
export const MACRO_CROSSFADE_MS = 220;
/** Detail-coverage mask window edge, in superchunks (one uint32 row per z). */
const MASK = 32;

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

const overlaps = (a: ChunkBuffer, b: ChunkBuffer) =>
  a.x < b.x + b.extent && a.x + a.extent > b.x && a.z < b.z + b.extent && a.z + a.extent > b.z;

function fadeProgress(f: FadeAnim, now: number): number {
  if (f.start < 0) f.start = now;
  if (f.duration <= 0 || now - f.start >= f.duration) return f.to;
  return lerp(f.from, f.to, smoothstep(0, f.duration, now - f.start));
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
export class ChunkList {
  readonly items: (ChunkBuffer | undefined)[] = [];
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
    for (let i = this.n; i < this.filled; i++) this.items[i] = undefined;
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
function sortByDepth(list: (ChunkBuffer | undefined)[], n: number, descending: boolean): void {
  for (let i = 1; i < n; i++) {
    const c = list[i]!, d = c.sortDepth;
    let j = i - 1;
    while (j >= 0 && (descending ? list[j]!.sortDepth < d : list[j]!.sortDepth > d)) { list[j + 1] = list[j]!; j--; }
    list[j + 1] = c;
  }
}

/** Owns uploaded chunks through their last fade. `eye` and `fwd` are the renderer's stable scratch vectors. */
export function createDrawLists(geo: Geometry, eye: Vec3, fwd: Vec3) {
  let animated = false;
  const chunks = new Map<string, ChunkBuffer>();
  const fades = new Map<string, FadeAnim>();
  const retiring = new Map<string, RetiringChunk>();
  const prevVisible = new Set<string>();
  // A pure overview frame can skip prepare entirely. Do not retain the last frame's sort buffers.
  const clearFrame = () => {
    viewed.clear(); macros.clear(); transparent.clear(); visibleMacros.clear();
  };
  const resetChunks = () => {
    chunks.forEach(c => geo.remove(c)); chunks.clear();
    retiring.forEach(r => geo.remove(r.chunk)); retiring.clear();
    fades.clear(); prevVisible.clear();
    clearFrame();
    forgetChanges();
  };
  /** Detail mask window origin of the current frame, in superchunks. */
  let mox = 0, moz = 0;
  const frustum = new Float64Array(24);
  const viewed = new ChunkList(), macros = new ChunkList(), transparent = new ChunkList();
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
    if (!r) return false;
    geo.remove(r.chunk); retiring.delete(key);
    return true;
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

  function updateFades(visible: Set<string>, now: number): void {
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
  }

  function prepare(visible: Set<string>, vp: Mat4, now: number, addCaster: ((c: ChunkBuffer) => void) | null, centre = eye): boolean {
    animated = false;
    frustumPlanes(vp, frustum);
    viewed.reset(); macros.reset();
    mask.fill(0); fadeMask.fill(0);
    mox = Math.floor(centre[0] / 64) - MASK / 2; moz = Math.floor(centre[2] / 64) - MASK / 2;
    updateFades(visible, now);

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
        // Even detail outside the camera frustum may cast a shadow into it.
        addCaster?.(c);
      }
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
    viewed.seal(); macros.seal();
    sortNearFirst(viewed);
    sortNearFirst(macros);
    return animated;
  }

  function put(key: string, next: ChunkBuffer): void {
    const prev = chunks.get(key);
    if (prev) {
      dropRetiring(key);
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
  }

  function remove(key: string): boolean {
    const c = chunks.get(key);
    if (c) { geo.remove(c); chunks.delete(key); }
    const dropped = dropRetiring(key);
    fades.delete(key);
    prevVisible.delete(key);
    return !!c || dropped;
  }

  /** Meshes on screen (not the ones fading out), always with live buffers even between a swap and the next frame. */
  function shown(): ChunkBuffer[] {
    const out: ChunkBuffer[] = [];
    for (const key of prevVisible) {
      const c = chunks.get(key);
      if (c) out.push(c);
    }
    return out;
  }

  return {
    shown, put, remove, resetChunks, clearFrame, prepare, sortBackToFront, viewed, macros, transparent, mask, fadeMask,
    get maskX() { return mox * 64; },
    get maskZ() { return moz * 64; },
    get fading() { return fades.size > 0 || retiring.size > 0; },
  };
}
