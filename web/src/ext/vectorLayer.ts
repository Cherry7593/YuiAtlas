/**
 * 2D canvas vector layer for line and shape markers. World points go through the renderer's
 * view-projection (clip space); segments are clipped at the renderer's own near plane (WebGL keeps
 * z ≥ -w), interpolated in clip space where that is linear, so geometry passing the camera is cut
 * exactly where the terrain is instead of being mirrored or dropped.
 */
import type { Vec3 } from '../render/math';
import type { VectorMarker } from './markerSets';

export type Clip = (p: Vec3) => readonly [number, number, number, number] | null;
type C4 = readonly [number, number, number, number];
export type Pt = [number, number];

/** Keeps canvas coordinates sane for points just in front of the near plane. */
const LIMIT = 1e6;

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

function polygon(ctx: VectorContext, poly: Pt[], fill: string, fillAlpha: number, line: string, lineWidth: number): void {
  ctx.beginPath();
  ctx.moveTo(poly[0]![0], poly[0]![1]);
  for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i]![0], poly[i]![1]);
  ctx.closePath();
  if (fillAlpha > 0) { ctx.globalAlpha = fillAlpha; ctx.fillStyle = fill; ctx.fill(); }
  ctx.globalAlpha = 1; ctx.strokeStyle = line; ctx.lineWidth = lineWidth; ctx.stroke();
}

/**
 * Redraws every marker (already distance-culled) onto a canvas of [w]×[h] CSS px at [dpr].
 * Returns the number of markers that produced visible geometry.
 */
export function drawVectors(ctx: VectorContext, markers: readonly VectorMarker[], clip: Clip, w: number, h: number, dpr: number): number {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  let drawn = 0;
  for (const m of markers) {
    if (m.type === 'line') {
      ctx.beginPath();
      if (!path(ctx, projectPolyline(m.points, clip, w, h))) continue;
      ctx.globalAlpha = m.alpha; ctx.strokeStyle = m.color; ctx.lineWidth = m.lineWidth; ctx.stroke();
      drawn++;
      continue;
    }
    const ring = (y: number) => m.polygon.map(([x, z]) => [x, y, z] as Vec3);
    const bottom = projectPolygon(ring(m.minY), clip, w, h);
    let any = false;
    if (bottom) { polygon(ctx, bottom, m.fillColor, m.fillAlpha, m.lineColor, m.lineWidth); any = true; }
    if (m.maxY !== null && m.maxY > m.minY) {
      const top = projectPolygon(ring(m.maxY), clip, w, h);
      if (top) { polygon(ctx, top, m.fillColor, m.fillAlpha * 0.5, m.lineColor, m.lineWidth); any = true; }
      ctx.beginPath();
      const edges = m.polygon.flatMap(([x, z]) => projectPolyline([[x, m.minY, z], [x, m.maxY!, z]], clip, w, h));
      if (path(ctx, edges)) { ctx.globalAlpha = 1; ctx.strokeStyle = m.lineColor; ctx.lineWidth = m.lineWidth; ctx.stroke(); any = true; }
    }
    if (any) drawn++;
  }
  ctx.globalAlpha = 1;
  return drawn;
}
