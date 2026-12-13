/**
 * 2D canvas vector layer for line and shape markers. World points go through the renderer's
 * view-projection (clip space); segments are clipped at the renderer's own near plane (WebGL keeps
 * z ≥ -w), interpolated in clip space where that is linear, so geometry passing the camera is cut
 * exactly where the terrain is instead of being mirrored or dropped.
 *
 * Long routes (a set may carry 200,000 points) are drawn through the marker's `PathIndex`:
 *
 * 1. The view-projection is read out of `clip` once per repaint (it is affine in the world position), so
 *    projecting a vertex is a dozen multiplications and allocates nothing.
 * 2. Every 128-edge segment is tested against the view with its bounding box (padded by the line width). A
 *    polyline skips segments outside it; a polygon ring keeps only their two end vertices — the chord and the
 *    skipped chain both lie in the box's hull, which is off screen, so neither outline nor fill changes on screen
 *    and no edge goes missing.
 * 3. A segment in view that is small on screen is drawn from every 2^k-th vertex, k chosen so the skipped
 *    vertices stay within half a pixel (a conservative bound from the segment's nearest depth); segments near or
 *    across the near plane always use every vertex.
 * 4. Projected vertices closer than half a pixel to the last one drawn are dropped (the end of a run is always
 *    drawn), so the canvas path is at most about one pixel from the full-resolution route.
 *
 * Markers of a few vertices take the same path and come out vertex for vertex as before.
 */
import type { Vec3 } from '../render/math';
import { PATH_LEVELS, PATH_SEGMENT_EDGES, pathIndexOf, type PathIndex, type VectorMarker } from './markerSets';

/** Clip-space position of a world point; must be an affine map of the point (a view-projection), or null. */
export type Clip = (p: Vec3) => readonly [number, number, number, number] | null;
type C4 = readonly [number, number, number, number];
export type Pt = [number, number];

/** Keeps canvas coordinates sane for points just in front of the near plane. */
const LIMIT = 1e6;
/** Screen error (CSS px) allowed for skipping vertices of a far segment, and for dropping crowded ones. */
export const STRIDE_TOLERANCE_PX = 0.5;
export const CROWD_TOLERANCE_PX = 0.5;
/** Rings up to this many drawn vertices are never thinned (small shapes come out vertex for vertex). */
const RING_EXACT = 16;

/** Subset of CanvasRenderingContext2D the layer uses (a recording fake in tests). */
export interface VectorContext {
  globalAlpha: number;
  lineWidth: number;
  lineJoin: CanvasLineJoin;
  lineCap: CanvasLineCap;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  stroke(): void;
  fill(): void;
}

function screen(c: C4, w: number, h: number): Pt {
  const x = (c[0] / c[3] + 1) * w / 2, y = (1 - c[1] / c[3]) * h / 2;
  return [Math.max(-LIMIT, Math.min(LIMIT, x)), Math.max(-LIMIT, Math.min(LIMIT, y))];
}

/** Signed distance to the near clip plane; ≥ 0 means in front (OpenGL/WebGL: -w ≤ z). */
const near = (c: C4) => c[2] + c[3];
const front = (c: C4) => near(c) >= 0 && c[3] > 0;

function cut(a: C4, b: C4): C4 {
  const t = near(a) / (near(a) - near(b));
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t];
}

/** Visible screen runs (CSS px) of a world polyline; empty when entirely behind the camera. */
export function projectPolyline(points: readonly Vec3[], clip: Clip, w: number, h: number, closed = false): Pt[][] {
  const cs: (C4 | null)[] = points.map(clip);
  if (closed && cs.length > 2) cs.push(cs[0]!);
  const runs: Pt[][] = [];
  let run: Pt[] | null = null;
  for (let i = 0; i + 1 < cs.length; i++) {
    const a = cs[i], b = cs[i + 1];
    if (!a || !b) { run = null; continue; }
    const av = front(a), bv = front(b);
    if (!av && !bv) { run = null; continue; }
    if (!run || !av) { run = [screen(av ? a : cut(a, b), w, h)]; runs.push(run); }
    run.push(screen(bv ? b : cut(a, b), w, h));
    if (!bv) run = null;
  }
  return runs;
}

/** Screen polygon (CSS px) of a world polygon clipped to the near plane (Sutherland–Hodgman); null when fully behind. */
export function projectPolygon(points: readonly Vec3[], clip: Clip, w: number, h: number): Pt[] | null {
  const cs = points.map(clip);
  if (cs.some(c => !c)) return null;
  const out: Pt[] = [];
  for (let i = 0; i < cs.length; i++) {
    const a = cs[i]!, b = cs[(i + 1) % cs.length]!;
    const av = front(a), bv = front(b);
    if (av) out.push(screen(a, w, h));
    if (av !== bv) out.push(screen(cut(a, b), w, h));
  }
  return out.length >= 3 ? out : null;
}

/**
 * The view-projection behind a `Clip`, read out once: `clip(p) = m[0..3] + m[4..7]·dx + m[8..11]·dy + m[12..15]·dz`
 * with `d = p - origin`. `gain` bounds how many CSS px a point moves per block of world displacement, times its
 * clip w (a displacement δ at depth w moves the point at most `δ · gain / w` px while it is on screen).
 */
export interface ClipView {
  ox: number; oy: number; oz: number;
  m: Float64Array;
  w: number; h: number;
  gain: number;
}

/**
 * Reads the affine map out of `clip` around `origin` (pass the camera eye: the map is then exact where it
 * matters). Null when `clip` has no frame yet, or does not behave like a view-projection (callers fall back to
 * calling it per vertex).
 */
export function clipView(clip: Clip, w: number, h: number, origin: Vec3): ClipView | null {
  const [ox, oy, oz] = origin;
  const c0 = clip([ox, oy, oz]), cx = clip([ox + 1, oy, oz]), cy = clip([ox, oy + 1, oz]), cz = clip([ox, oy, oz + 1]);
  if (!c0 || !cx || !cy || !cz) return null;
  const m = new Float64Array(16);
  for (let i = 0; i < 4; i++) {
    m[i] = c0[i]!; m[4 + i] = cx[i]! - c0[i]!; m[8 + i] = cy[i]! - c0[i]!; m[12 + i] = cz[i]! - c0[i]!;
  }
  if (!m.every(Number.isFinite)) return null;
  // One probe off the axes: a clip that is not affine would give wrong pictures silently.
  const probe = clip([ox + 3, oy - 2, oz + 5]);
  if (!probe) return null;
  for (let i = 0; i < 4; i++) {
    const want = m[i]! + 3 * m[4 + i]! - 2 * m[8 + i]! + 5 * m[12 + i]!;
    if (!(Math.abs(want - probe[i]!) <= 1e-6 * (1 + Math.abs(want) + Math.abs(probe[i]!)))) return null;
  }
  const row = (i: number) => Math.hypot(m[4 + i]!, m[8 + i]!, m[12 + i]!);
  // d(screen x) = (w/2)/cw · (d cx − (cx/cw) · d cw), with |cx/cw| ≤ ~1 on screen: both terms bounded by the row norms.
  const gain = Math.hypot(w / 2 * (row(0) + 1.25 * row(3)), h / 2 * (row(1) + 1.25 * row(3)));
  return { ox, oy, oz, m, w, h, gain };
}

/** Clip coordinates of the last transformed point (scratch: the draw loops allocate nothing per vertex). */
let CX = 0, CY = 0, CZ = 0, CW = 0;
function xf(v: ClipView, x: number, y: number, z: number): void {
  const m = v.m, dx = x - v.ox, dy = y - v.oy, dz = z - v.oz;
  CX = m[0]! + m[4]! * dx + m[8]! * dy + m[12]! * dz;
  CY = m[1]! + m[5]! * dx + m[9]! * dy + m[13]! * dz;
  CZ = m[2]! + m[6]! * dx + m[10]! * dy + m[14]! * dz;
  CW = m[3]! + m[7]! * dx + m[11]! * dy + m[15]! * dz;
}

/**
 * Tests the box `[x0, y0, z0] … [x1, y1, z1]` against the view grown by `pad` CSS px: NaN when all eight corners
 * lie outside the same plane (left, right, bottom, top or near — the far plane never hides a marker), else the
 * smallest clip w of the corners.
 */
export function boxDepth(v: ClipView, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, pad: number): number {
  const kx = 1 + 2 * pad / Math.max(1, v.w), ky = 1 + 2 * pad / Math.max(1, v.h);
  let left = true, right = true, bottom = true, top = true, behind = true, wmin = Infinity;
  for (let i = 0; i < 8; i++) {
    xf(v, i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0);
    if (CX + kx * CW >= 0) left = false;
    if (kx * CW - CX >= 0) right = false;
    if (CY + ky * CW >= 0) bottom = false;
    if (ky * CW - CY >= 0) top = false;
    if (CZ + CW >= 0) behind = false;
    if (CW < wmin) wmin = CW;
  }
  return left || right || bottom || top || behind ? NaN : wmin;
}

/** Largest stride level of segment `s` whose skipped vertices stay within `STRIDE_TOLERANCE_PX` at depth `wmin`. */
function strideLevel(v: ClipView, idx: PathIndex, s: number, wmin: number): number {
  // Close to (or across) the near plane a small displacement is unbounded on screen: every vertex.
  if (!(wmin > 1e-3)) return 0;
  const limit = STRIDE_TOLERANCE_PX * wmin / v.gain, at = s * PATH_LEVELS;
  let level = 0;
  while (level + 1 < PATH_LEVELS && idx.errors[at + level + 1]! <= limit) level++;
  return level;
}

/**
 * Whether a POI may be on screen (conservative: never false for a point `Renderer.project` accepts, far plane
 * aside). Lets the pin layer skip the exact projection, and its array, for everything outside the view.
 */
export function mayShow(v: ClipView, x: number, y: number, z: number): boolean {
  xf(v, x, y, z);
  const w = CW * 1.001 + 1e-9;
  return CW > 0 && CX >= -w && CX <= w && CY >= -w && CY <= w && CZ >= -w;
}

// ---- path sink: near clipping, crowding filter and canvas calls, shared by every path of a repaint.

let sink: VectorContext, sinkW = 0, sinkH = 0;
/** A run is open; last drawn point; a skipped point waiting to become the run's end. */
let runOpen = false, lastX = 0, lastY = 0, held = false, heldX = 0, heldY = 0, drew = false;
/** Previous vertex in clip space. */
let PX = 0, PY = 0, PZ = 0, PW = 0, havePrev = false;

function endRun(): void {
  if (runOpen && held) { sink.lineTo(heldX, heldY); drew = true; }
  runOpen = false; held = false;
}
function sx(x: number, w: number): number {
  const v = (x / w + 1) * sinkW / 2;
  return v > LIMIT ? LIMIT : v < -LIMIT ? -LIMIT : v;
}
function sy(y: number, w: number): number {
  const v = (1 - y / w) * sinkH / 2;
  return v > LIMIT ? LIMIT : v < -LIMIT ? -LIMIT : v;
}
function startRun(x: number, y: number): void {
  endRun();
  sink.moveTo(x, y);
  runOpen = true; lastX = x; lastY = y;
}
function addPoint(x: number, y: number): void {
  const dx = x - lastX, dy = y - lastY;
  if (dx * dx + dy * dy < CROWD_TOLERANCE_PX * CROWD_TOLERANCE_PX) { held = true; heldX = x; heldY = y; return; }
  sink.lineTo(x, y);
  lastX = x; lastY = y; held = false; drew = true;
}
/** Edge from the previous vertex to the one in `C*`, cut at the near plane; then the current vertex becomes the previous. */
function edge(): void {
  const an = PZ + PW, bn = CZ + CW, av = an >= 0 && PW > 0, bv = bn >= 0 && CW > 0;
  if (!av && !bv) endRun();
  else {
    // Where the edge crosses the near plane (interpolated in clip space, where that is linear).
    const t = av && bv ? 0 : an / (an - bn);
    const ix = PX + (CX - PX) * t, iy = PY + (CY - PY) * t, iw = PW + (CW - PW) * t;
    if (!runOpen || !av) { if (av) startRun(sx(PX, PW), sy(PY, PW)); else startRun(sx(ix, iw), sy(iy, iw)); }
    if (bv) addPoint(sx(CX, CW), sy(CY, CW));
    else { addPoint(sx(ix, iw), sy(iy, iw)); endRun(); }
  }
  PX = CX; PY = CY; PZ = CZ; PW = CW;
}

/** Adds the visible runs of an indexed polyline to the current canvas path; true when anything was added. */
function linePath(v: ClipView, idx: PathIndex, pad: number): boolean {
  const { xyz, boxes, vertices, edges } = idx;
  drew = false; runOpen = false; held = false; havePrev = false;
  for (let s = 0; s < idx.segments; s++) {
    const b = s * 6;
    const wmin = boxDepth(v, boxes[b]!, boxes[b + 1]!, boxes[b + 2]!, boxes[b + 3]!, boxes[b + 4]!, boxes[b + 5]!, pad);
    if (wmin !== wmin) { endRun(); havePrev = false; continue; }
    const i0 = s * PATH_SEGMENT_EDGES, i1 = Math.min(edges, i0 + PATH_SEGMENT_EDGES), stride = 1 << strideLevel(v, idx, s, wmin);
    if (!havePrev) {
      const p = 3 * (i0 % vertices);
      xf(v, xyz[p]!, xyz[p + 1]!, xyz[p + 2]!);
      PX = CX; PY = CY; PZ = CZ; PW = CW; havePrev = true;
    }
    for (let i = i0 + stride; ; i += stride) {
      const p = 3 * ((i < i1 ? i : i1) % vertices);
      xf(v, xyz[p]!, xyz[p + 1]!, xyz[p + 2]!);
      edge();
      if (i >= i1) break;
    }
  }
  endRun();
  return drew;
}

// ---- polygon rings

/** Ring vertices picked for this repaint and whether each belongs to a segment in view. */
let picked = new Int32Array(256), pickedVisible = new Uint8Array(256), pickedCount = 0;
/** Screen points of a clipped ring. */
let ring = new Float64Array(512);

function pick(i: number, visible: boolean): void {
  if (pickedCount === picked.length) {
    const a = new Int32Array(picked.length * 2), b = new Uint8Array(picked.length * 2);
    a.set(picked); b.set(pickedVisible);
    picked = a; pickedVisible = b;
  }
  picked[pickedCount] = i; pickedVisible[pickedCount++] = visible ? 1 : 0;
}

/**
 * Picks the ring vertices to draw: segments in view at their stride, segments out of view by their two end
 * vertices only (see the file comment: that changes nothing on screen). The y range of the test is the shape's.
 */
function pickRing(v: ClipView, idx: PathIndex, minY: number, maxY: number, pad: number): void {
  const { boxes, edges, vertices } = idx;
  pickedCount = 0;
  let first = false, last = false;
  for (let s = 0; s < idx.segments; s++) {
    const b = s * 6;
    const wmin = boxDepth(v, boxes[b]!, minY, boxes[b + 2]!, boxes[b + 3]!, maxY, boxes[b + 5]!, pad);
    const visible = wmin === wmin;
    const i0 = s * PATH_SEGMENT_EDGES, i1 = Math.min(edges, i0 + PATH_SEGMENT_EDGES);
    const stride = edges <= RING_EXACT ? 1 : visible ? 1 << strideLevel(v, idx, s, wmin) : PATH_SEGMENT_EDGES;
    if (s === 0) { pick(0, visible); first = visible; }
    else if (visible) pickedVisible[pickedCount - 1] = 1; // the shared end vertex also belongs to this segment
    for (let i = i0 + stride; i < i1; i += stride) pick(i, visible);
    // The last segment ends on vertex 0 again, which is already picked.
    if (i1 < edges || i1 % vertices !== 0) pick(i1 % vertices, visible);
    last = visible;
  }
  if (last || first) pickedVisible[0] = 1;
  if (pickedCount < 3) {
    // A far ring thinned below a triangle still shows as a dot of its outline, as it always did.
    pickedCount = 0;
    for (let k = 0; k < 3; k++) pick(Math.floor(k * vertices / 3), true);
  }
}

/** Clips the picked ring at height `y` to the near plane (Sutherland–Hodgman) into `ring`; returns the point count. */
function clipRing(v: ClipView, idx: PathIndex, y: number): number {
  const xyz = idx.xyz, n = pickedCount;
  if (ring.length < 4 * n + 4) ring = new Float64Array(8 * n + 8);
  let count = 0;
  const p0 = 3 * picked[n - 1]!;
  xf(v, xyz[p0]!, y, xyz[p0 + 2]!);
  PX = CX; PY = CY; PZ = CZ; PW = CW;
  for (let k = 0; k < n; k++) {
    const p = 3 * picked[k]!;
    xf(v, xyz[p]!, y, xyz[p + 2]!);
    const an = PZ + PW, bn = CZ + CW, av = an >= 0 && PW > 0, bv = bn >= 0 && CW > 0;
    if (av !== bv) {
      const t = an / (an - bn), iw = PW + (CW - PW) * t;
      ring[count++] = sx(PX + (CX - PX) * t, iw); ring[count++] = sy(PY + (CY - PY) * t, iw);
    }
    if (bv) { ring[count++] = sx(CX, CW); ring[count++] = sy(CY, CW); }
    PX = CX; PY = CY; PZ = CZ; PW = CW;
  }
  count >>= 1;
  if (count > RING_EXACT) {
    // Drop crowded points; a ring that would collapse below a triangle is kept as it is.
    let kept = 1;
    for (let k = 1; k < count; k++) {
      const dx = ring[2 * k]! - ring[2 * kept - 2]!, dy = ring[2 * k + 1]! - ring[2 * kept - 1]!;
      if (dx * dx + dy * dy < CROWD_TOLERANCE_PX * CROWD_TOLERANCE_PX) continue;
      ring[2 * kept] = ring[2 * k]!; ring[2 * kept + 1] = ring[2 * k + 1]!; kept++;
    }
    if (kept >= 3) count = kept;
  }
  return count;
}

function ringFace(ctx: VectorContext, count: number, fill: string, fillAlpha: number, line: string, lineWidth: number): boolean {
  if (count < 3) return false;
  ctx.beginPath();
  ctx.moveTo(ring[0]!, ring[1]!);
  for (let i = 1; i < count; i++) ctx.lineTo(ring[2 * i]!, ring[2 * i + 1]!);
  ctx.closePath();
  if (fillAlpha > 0) { ctx.globalAlpha = fillAlpha; ctx.fillStyle = fill; ctx.fill(); }
  ctx.globalAlpha = 1; ctx.strokeStyle = line; ctx.lineWidth = lineWidth; ctx.stroke();
  return true;
}

/** Adds the vertical edges of the picked vertices in view to the current path; crowded ones are drawn once. */
function wallPath(v: ClipView, idx: PathIndex, minY: number, maxY: number): boolean {
  const xyz = idx.xyz, tol = CROWD_TOLERANCE_PX * CROWD_TOLERANCE_PX;
  let any = false, ax = NaN, ay = NaN, bx = NaN, by = NaN;
  for (let k = 0; k < pickedCount; k++) {
    if (!pickedVisible[k]) continue;
    const p = 3 * picked[k]!, x = xyz[p]!, z = xyz[p + 2]!;
    xf(v, x, minY, z);
    const lx = CX, ly = CY, lz = CZ, lw = CW;
    xf(v, x, maxY, z);
    const an = lz + lw, bn = CZ + CW, av = an >= 0 && lw > 0, bv = bn >= 0 && CW > 0;
    if (!av && !bv) continue;
    const t = av && bv ? 0 : an / (an - bn);
    const ix = lx + (CX - lx) * t, iy = ly + (CY - ly) * t, iw = lw + (CW - lw) * t;
    const x0 = av ? sx(lx, lw) : sx(ix, iw), y0 = av ? sy(ly, lw) : sy(iy, iw);
    const x1 = bv ? sx(CX, CW) : sx(ix, iw), y1 = bv ? sy(CY, CW) : sy(iy, iw);
    if ((x0 - ax) ** 2 + (y0 - ay) ** 2 < tol && (x1 - bx) ** 2 + (y1 - by) ** 2 < tol) continue;
    sink.moveTo(x0, y0); sink.lineTo(x1, y1);
    ax = x0; ay = y0; bx = x1; by = y1; any = true;
  }
  return any;
}

// ---- per-vertex fallback (a `clip` that is not a plain view-projection)

function path(ctx: VectorContext, runs: Pt[][]): boolean {
  let any = false;
  for (const r of runs) {
    if (r.length < 2) continue;
    ctx.moveTo(r[0]![0], r[0]![1]);
    for (let i = 1; i < r.length; i++) ctx.lineTo(r[i]![0], r[i]![1]);
    any = true;
  }
  return any;
}

/**
 * Subtle cap and close-up fade for polygon shape fills so area/building overlays never wash out
 * terrain or architecture. At close range (camera ≤ 800 blocks above the shape) fills fade to 0
 * leaving crisp outlines only; from 800–2000 blocks they smoothly fade in up to a 6% ceiling.
 */
export const SHAPE_FILL_MAX_ALPHA = 0.06;
export const SHAPE_FILL_FADE_START = 800;
export const SHAPE_FILL_FADE_END = 2000;

export function shapeFillAlpha(rawAlpha: number, altitude: number | null): number {
  if (!(rawAlpha > 0)) return 0;
  const capped = Math.min(rawAlpha, SHAPE_FILL_MAX_ALPHA);
  if (altitude === null) return capped;
  if (altitude <= SHAPE_FILL_FADE_START) return 0;
  if (altitude >= SHAPE_FILL_FADE_END) return capped;
  const t = (altitude - SHAPE_FILL_FADE_START) / (SHAPE_FILL_FADE_END - SHAPE_FILL_FADE_START);
  return capped * t * t * (3 - 2 * t);
}

function polygon(ctx: VectorContext, poly: Pt[], fill: string, fillAlpha: number, line: string, lineWidth: number): void {
  ctx.beginPath();
  ctx.moveTo(poly[0]![0], poly[0]![1]);
  for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i]![0], poly[i]![1]);
  ctx.closePath();
  if (fillAlpha > 0) { ctx.globalAlpha = fillAlpha; ctx.fillStyle = fill; ctx.fill(); }
  ctx.globalAlpha = 1; ctx.strokeStyle = line; ctx.lineWidth = lineWidth; ctx.stroke();
}

function drawSlow(ctx: VectorContext, m: VectorMarker, clip: Clip, w: number, h: number, eye?: Vec3): boolean {
  if (m.type === 'line') {
    ctx.beginPath();
    if (!path(ctx, projectPolyline(m.points, clip, w, h))) return false;
    ctx.globalAlpha = m.alpha; ctx.strokeStyle = m.color; ctx.lineWidth = m.lineWidth; ctx.stroke();
    return true;
  }
  const at = (y: number) => m.polygon.map(([x, z]) => [x, y, z] as Vec3);
  const alpha = shapeFillAlpha(m.fillAlpha, eye ? eye[1] - m.minY : null);
  const bottom = projectPolygon(at(m.minY), clip, w, h);
  let any = false;
  if (bottom) { polygon(ctx, bottom, m.fillColor, alpha, m.lineColor, m.lineWidth); any = true; }
  if (m.maxY !== null && m.maxY > m.minY) {
    const top = projectPolygon(at(m.maxY), clip, w, h);
    if (top) { polygon(ctx, top, m.fillColor, alpha * 0.5, m.lineColor, m.lineWidth); any = true; }
    ctx.beginPath();
    const edges = m.polygon.flatMap(([x, z]) => projectPolyline([[x, m.minY, z], [x, m.maxY!, z]], clip, w, h));
    if (path(ctx, edges)) { ctx.globalAlpha = 1; ctx.strokeStyle = m.lineColor; ctx.lineWidth = m.lineWidth; ctx.stroke(); any = true; }
  }
  return any;
}

function drawFast(ctx: VectorContext, m: VectorMarker, v: ClipView, eye?: Vec3): boolean {
  const pad = m.lineWidth / 2 + 2, b = m.box;
  // The whole marker first: one box test rejects everything behind the camera or beside the screen.
  if (Number.isNaN(boxDepth(v, b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!, pad))) return false;
  const idx = pathIndexOf(m);
  if (m.type === 'line') {
    ctx.beginPath();
    if (!linePath(v, idx, pad)) return false;
    ctx.globalAlpha = m.alpha; ctx.strokeStyle = m.color; ctx.lineWidth = m.lineWidth; ctx.stroke();
    return true;
  }
  const tall = m.maxY !== null && m.maxY > m.minY;
  const alpha = shapeFillAlpha(m.fillAlpha, eye ? eye[1] - m.minY : null);
  pickRing(v, idx, m.minY, tall ? m.maxY! : m.minY, pad);
  let any = ringFace(ctx, clipRing(v, idx, m.minY), m.fillColor, alpha, m.lineColor, m.lineWidth);
  if (tall) {
    if (ringFace(ctx, clipRing(v, idx, m.maxY!), m.fillColor, alpha * 0.5, m.lineColor, m.lineWidth)) any = true;
    ctx.beginPath();
    if (wallPath(v, idx, m.minY, m.maxY!)) { ctx.globalAlpha = 1; ctx.strokeStyle = m.lineColor; ctx.lineWidth = m.lineWidth; ctx.stroke(); any = true; }
  }
  return any;
}

/**
 * Redraws every marker (already distance-culled) onto a canvas of [w]×[h] CSS px at [dpr].
 * Returns the number of markers that produced visible geometry. `eye` (the camera position, when known) anchors
 * the read-out of the view-projection; without it the first marker's position does.
 */
export function drawVectors(ctx: VectorContext, markers: readonly VectorMarker[], clip: Clip, w: number, h: number, dpr: number,
  eye?: Vec3): number {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  let drawn = 0;
  const first = markers[0];
  const view = first ? clipView(clip, w, h, eye ?? [first.box[0]!, first.box[1]!, first.box[2]!]) : null;
  sink = ctx; sinkW = w; sinkH = h;
  for (const m of markers) if (view ? drawFast(ctx, m, view, eye) : drawSlow(ctx, m, clip, w, h, eye)) drawn++;
  ctx.globalAlpha = 1;
  return drawn;
}
