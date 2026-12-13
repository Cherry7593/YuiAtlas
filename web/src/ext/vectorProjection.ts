import type { Vec3 } from '../render/math';

/** Clip-space position of a world point; must be an affine map of the point (a view-projection), or null. */
export type Clip = (p: Vec3) => readonly [number, number, number, number] | null;
type C4 = readonly [number, number, number, number];
export type Pt = [number, number];

/** Keeps canvas coordinates sane for points just in front of the near plane. */
export const LIMIT = 1e6;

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
