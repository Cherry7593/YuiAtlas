/**
 * A2: long routes are drawn through a segment index (bounding-box culling, error-bounded strides, crowding
 * filter) and the 查找 index keeps its static marker half across player updates.
 */
import { describe, expect, it } from 'vitest';
import {
  PATH_LEVELS, PATH_SEGMENT_EDGES, buildPathIndex, inRange, parseMarker, pathIndexOf, poiInRange,
  type LineMarker, type PoiMarker, type ShapeMarker,
} from '../src/ext/markerSets';
import {
  CROWD_TOLERANCE_PX, STRIDE_TOLERANCE_PX, boxDepth, clipView, drawVectors, mayShow, projectPolygon, projectPolyline,
  type Clip, type Pt, type VectorContext,
} from '../src/ext/vectorLayer';
import type { Marker, Player } from '../src/net/api';
import { Camera } from '../src/render/camera';
import { mat4, multiply, perspective, transformPoint, viewRotation, type Vec3 } from '../src/render/math';
import { PlaceIndex, coalesced } from '../src/ui/placeIndex';

const BASE = 'https://map.example/';
const W = 1280, H = 720;

/** The renderer's `clip` / `project` for a camera: view-projection of the eye-relative position. */
function rig(camera: Camera) {
  const eye = camera.eye();
  const vp = multiply(mat4(), perspective(mat4(), camera.fov, W / H, camera.near, camera.far), viewRotation(mat4(), camera.forward()));
  let calls = 0;
  const clip: Clip = p => { calls++; return transformPoint(vp, [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]); };
  const project = (p: Vec3): Pt | null => {
    const [x, y, z, w] = transformPoint(vp, [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]);
    if (!(w > 0 && Math.abs(x) <= w && Math.abs(y) <= w && Math.abs(z) <= w)) return null;
    return [(x / w + 1) * W / 2, (1 - y / w) * H / 2];
  };
  return { eye, clip, project, calls: () => calls };
}

/** Records the paths a draw produces: one point list per moveTo, and which ones were closed. */
function recorder() {
  const runs: Pt[][] = [], closed: Pt[][] = [];
  let lineTos = 0, strokes = 0, fills = 0;
  const ctx = {
    globalAlpha: 1, lineWidth: 1, lineJoin: 'round', lineCap: 'round', strokeStyle: '', fillStyle: '',
    setTransform() {}, clearRect() {}, beginPath() {},
    moveTo(x: number, y: number) { runs.push([[x, y]]); },
    lineTo(x: number, y: number) { runs[runs.length - 1]!.push([x, y]); lineTos++; },
    closePath() { closed.push(runs[runs.length - 1]!); },
    stroke() { strokes++; }, fill() { fills++; },
  } as unknown as VectorContext;
  return { ctx, runs, closed, counts: () => ({ lineTos, strokes, fills }) };
}

const onScreen = (p: Pt, pad = 0) => p[0] >= -pad && p[0] <= W + pad && p[1] >= -pad && p[1] <= H + pad;
function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], len = dx * dx + dy * dy;
  const t = len > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
}
/**
 * Distance from an on-screen point to the nearest segment of `runs` (`ring`: each run also closes), exact up to
 * `CELL` px and Infinity beyond: segments are bucketed in a screen grid so that comparing two long paths stays
 * linear.
 */
const CELL = 32, COLS = Math.ceil(W / CELL) + 2, ROWS = Math.ceil(H / CELL) + 2;
function pathDistanceOf(runs: readonly Pt[][], ring = false): (p: Pt) => number {
  const cells: number[][] = Array.from({ length: COLS * ROWS }, () => []);
  const segs: Pt[] = [];
  const col = (x: number) => Math.max(0, Math.min(COLS - 1, Math.floor(x / CELL) + 1));
  const row = (y: number) => Math.max(0, Math.min(ROWS - 1, Math.floor(y / CELL) + 1));
  const add = (a: Pt, b: Pt) => {
    // Only what touches the screen (plus one cell) matters; near-plane points may sit a million px away.
    if (Math.max(a[0], b[0]) < -CELL || Math.min(a[0], b[0]) > W + CELL || Math.max(a[1], b[1]) < -CELL || Math.min(a[1], b[1]) > H + CELL) return;
    const id = segs.length;
    segs.push(a, b);
    for (let c = col(Math.min(a[0], b[0])); c <= col(Math.max(a[0], b[0])); c++)
      for (let r = row(Math.min(a[1], b[1])); r <= row(Math.max(a[1], b[1])); r++) cells[r * COLS + c]!.push(id);
  };
  for (const r of runs) {
    for (let i = 0; i + 1 < r.length; i++) add(r[i]!, r[i + 1]!);
    if (ring && r.length > 2) add(r[r.length - 1]!, r[0]!);
    if (r.length === 1) add(r[0]!, r[0]!);
  }
  return p => {
    let best = Infinity;
    const c0 = col(p[0]), r0 = row(p[1]);
    for (let c = Math.max(0, c0 - 1); c <= Math.min(COLS - 1, c0 + 1); c++) {
      for (let r = Math.max(0, r0 - 1); r <= Math.min(ROWS - 1, r0 + 1); r++) {
        for (const id of cells[r * COLS + c]!) best = Math.min(best, segmentDistance(p, segs[id]!, segs[id + 1]!));
      }
    }
    return best;
  };
}
/** Largest distance from an on-screen vertex of `from` to the path `to`. */
function worstGap(from: readonly Pt[][], to: readonly Pt[][], ring = false): number {
  const distance = pathDistanceOf(to, ring);
  let worst = 0;
  for (const r of from) for (const p of r) if (onScreen(p)) worst = Math.max(worst, distance(p));
  return worst;
}
function inside(p: Pt, poly: readonly Pt[]): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

/** A deterministic winding road: `n` points about 3 blocks apart, gently rolling in height. */
function road(n: number, seed = 7): Vec3[] {
  let s = seed >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
  const out: Vec3[] = [];
  let x = 0, z = 0, heading = 0.3;
  for (let i = 0; i < n; i++) {
    out.push([x, 64 + 6 * Math.sin(i / 40), z]);
    heading += (rnd() - 0.5) * 0.25;
    x += Math.cos(heading) * 3; z += Math.sin(heading) * 3;
  }
  return out;
}
const lineOf = (points: Vec3[], lineWidth = 3) => parseMarker({ type: 'line', id: 'r', label: 'Road', points, color: '#fa0', lineWidth }, BASE) as LineMarker;
function orbit(target: Vec3, distance: number, yaw = 0.6, pitch = -0.9): Camera {
  const c = new Camera();
  c.jumpTo(target, distance); c.yaw = yaw; c.pitch = pitch; c.settle();
  return c;
}

describe('path index', () => {
  it('splits a path into 128-edge segments sharing their end vertices, with boxes and stride errors', () => {
    const pts = road(1000);
    const idx = pathIndexOf(lineOf(pts));
    expect(PATH_SEGMENT_EDGES).toBe(128);
    expect(idx.edges).toBe(999);
    expect(idx.segments).toBe(Math.ceil(999 / 128));
    expect(pathIndexOf(lineOf(pts))).not.toBe(idx); // per marker object…
    const m = lineOf(pts);
    expect(pathIndexOf(m)).toBe(pathIndexOf(m)); // …built once
    for (let s = 0; s < idx.segments; s++) {
      const i0 = s * 128, i1 = Math.min(999, i0 + 128), b = idx.boxes.subarray(s * 6, s * 6 + 6);
      for (let i = i0; i <= i1; i++) {
        const p = pts[i]!;
        for (let k = 0; k < 3; k++) { expect(p[k]!).toBeGreaterThanOrEqual(b[k]!); expect(p[k]!).toBeLessThanOrEqual(b[k + 3]!); }
      }
      const e = idx.errors.subarray(s * PATH_LEVELS, (s + 1) * PATH_LEVELS);
      expect(e[0]).toBe(0);
      for (let l = 1; l < PATH_LEVELS; l++) expect(e[l]!).toBeGreaterThanOrEqual(e[l - 1]!);
    }
  });

  it('measures how far a skipped vertex lies from the thinned chain', () => {
    // A zigzag of amplitude 1 on a straight line: every odd vertex is 1 block off the chain through the even ones.
    const n = 129, xyz = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) { xyz[3 * i] = i; xyz[3 * i + 2] = i % 2; }
    const idx = buildPathIndex(xyz, n, false);
    expect(idx.segments).toBe(1);
    expect(Array.from(idx.errors)).toEqual([0, 1, 1, 1, 1, 1, 1, 1]);
    // A straight line loses nothing at any stride; a closed ring counts the closing edge.
    const flat = new Float64Array(300 * 3);
    for (let i = 0; i < 300; i++) flat[3 * i] = i;
    expect(Math.max(...buildPathIndex(flat, 300, false).errors)).toBeLessThan(1e-9);
    const ring = buildPathIndex(Float64Array.of(0, 0, 0, 4, 0, 0, 4, 0, 4, 0, 0, 4), 4, true);
    expect(ring.edges).toBe(4);
    expect(Array.from(ring.boxes)).toEqual([0, 0, 0, 4, 0, 4]);
    expect(ring.errors[1]).toBeCloseTo(Math.hypot(2, 2), 5); // stride 2 keeps two opposite corners
  });
});

describe('drawing long routes', () => {
  it('reads the view-projection once instead of projecting every vertex', () => {
    const pts = road(200_000);
    const m = lineOf(pts);
    pathIndexOf(m);
    const cam = orbit(pts[100_000]!, 300);
    const fast = rig(cam), rec = recorder();
    expect(drawVectors(rec.ctx, [m], fast.clip, W, H, 1, fast.eye)).toBe(1);
    expect(fast.calls()).toBeLessThanOrEqual(5); // the old path: one call (and one array) per vertex
    // The canvas gets the stretch in view, not 200,000 lineTo.
    expect(rec.counts().lineTos).toBeLessThan(3000);
    const slow = rig(cam);
    projectPolyline(pts, slow.clip, W, H);
    expect(slow.calls()).toBe(200_000);
  });

  it('stays within one pixel of the full-resolution route, zoomed in, far out and in between', () => {
    const pts = road(30_000);
    const m = lineOf(pts);
    for (const [at, distance, yaw, pitch] of [[15_000, 120, 0.6, -0.9], [15_000, 900, 2.2, -0.7], [4000, 4000, -1.0, -1.2], [15_000, 6000, 0.1, -1.5]] as const) {
      const cam = orbit(pts[at]!, distance, yaw, pitch);
      const { clip, eye } = rig(cam), rec = recorder();
      drawVectors(rec.ctx, [m], clip, W, H, 1, eye);
      const full = projectPolyline(pts, clip, W, H);
      // Nothing of the route is missing from the picture, and nothing drawn leaves the route.
      expect(worstGap(full, rec.runs)).toBeLessThanOrEqual(STRIDE_TOLERANCE_PX + CROWD_TOLERANCE_PX + 1e-3);
      expect(worstGap(rec.runs, full)).toBeLessThanOrEqual(STRIDE_TOLERANCE_PX + CROWD_TOLERANCE_PX + 1e-3);
      const drawn = rec.runs.reduce((n, r) => n + r.length, 0);
      expect(drawn).toBeGreaterThan(1);
      expect(drawn).toBeLessThan(30_000 / 4); // each of these views needs a fraction of the vertices
    }
  }, 30_000);

  it('cuts runs exactly at the near plane when the route passes through the camera', () => {
    const pts = road(6000);
    const m = lineOf(pts);
    const cam = new Camera();
    cam.mode = 'fly'; cam.fov = 70 * Math.PI / 180;
    cam.flyPos = [pts[3000]![0], pts[3000]![1] + 1.7, pts[3000]![2]];
    cam.yaw = Math.atan2(pts[3040]![0] - pts[3000]![0], -(pts[3040]![2] - pts[3000]![2])); cam.pitch = -0.1;
    const { clip, eye } = rig(cam), rec = recorder();
    expect(drawVectors(rec.ctx, [m], clip, W, H, 1, eye)).toBe(1);
    const full = projectPolyline(pts, clip, W, H);
    expect(full.length).toBeGreaterThan(0);
    expect(worstGap(full, rec.runs)).toBeLessThanOrEqual(1 + 1e-3);
    expect(worstGap(rec.runs, full)).toBeLessThanOrEqual(1 + 1e-3);
    // The run ends are the near-plane cuts themselves, not thinned away.
    const ends = (runs: readonly Pt[][]) => runs.flatMap(r => [r[0]!, r[r.length - 1]!]).filter(p => onScreen(p));
    for (const p of ends(full)) expect(Math.min(...ends(rec.runs).map(q => Math.hypot(p[0] - q[0], p[1] - q[1])))).toBeLessThanOrEqual(1 + 1e-3);
  });

  it('draws small markers vertex for vertex, like the per-vertex path', () => {
    const cam = orbit([10, 64, 10], 80);
    const { clip, eye } = rig(cam);
    const l = lineOf([[0, 64, 0], [12, 66, 3], [20, 64, 18], [5, 70, 30]]);
    const s = parseMarker({ type: 'shape', id: 's', label: 'Zone', polygon: [[0, 0], [20, 0], [24, 16], [8, 26]], minY: 62, maxY: 75, lineColor: '#fff', fillColor: '#08f' }, BASE) as ShapeMarker;
    const rec = recorder();
    expect(drawVectors(rec.ctx, [l, s], clip, W, H, 1, eye)).toBe(2);
    const want: Pt[][] = [
      ...projectPolyline(l.points, clip, W, H),
      projectPolygon(s.polygon.map(([x, z]) => [x, 62, z] as Vec3), clip, W, H)!,
      projectPolygon(s.polygon.map(([x, z]) => [x, 75, z] as Vec3), clip, W, H)!,
      ...s.polygon.flatMap(([x, z]) => projectPolyline([[x, 62, z], [x, 75, z]], clip, W, H)),
    ];
    expect(rec.runs).toHaveLength(want.length);
    rec.runs.forEach((run, i) => {
      expect(run).toHaveLength(want[i]!.length);
      // (A ring may start one vertex later; these do not cross the near plane, so the order is the same.)
      run.forEach((p, k) => { expect(p[0]).toBeCloseTo(want[i]![k]![0], 3); expect(p[1]).toBeCloseTo(want[i]![k]![1], 3); });
    });
    expect(rec.counts()).toMatchObject({ strokes: 4, fills: 0 }); // close-up hides fill, keeps outlines
    // Off screen or behind the camera: no path at all.
    const away = recorder();
    expect(drawVectors(away.ctx, [lineOf([[9000, 64, 9000], [9010, 64, 9000]])], clip, W, H, 1, eye)).toBe(0);
    expect(away.runs).toEqual([]);
    // No frame yet: nothing is drawn, nothing throws.
    expect(drawVectors(recorder().ctx, [l, s], () => null, W, H, 1)).toBe(0);
  });

  it('falls back to the per-vertex path for a clip that is not a view-projection', () => {
    const bent: Clip = p => [p[0], p[1] + 0.001 * p[0] * p[0], p[2] - 1, p[2]];
    expect(clipView(bent, 200, 100, [0, 0, 2])).toBeNull();
    const rec = recorder();
    const l = lineOf([[0, 0, 1], [0.5, 0.5, 1], [0.5, 0.2, 2]]);
    expect(drawVectors(rec.ctx, [l], bent, 200, 100, 1)).toBe(1);
    expect(rec.runs).toEqual(projectPolyline(l.points, bent, 200, 100));
  });
});

describe('drawing large polygons', () => {
  /** A wavy 12,000-vertex outline around the origin, mean radius 3000 blocks. */
  const outline = (n = 12_000): [number, number][] => Array.from({ length: n }, (_, i) => {
    const a = i / n * 2 * Math.PI, r = 3000 + 180 * Math.sin(a * 37) + 6 * Math.sin(a * 911);
    return [Math.cos(a) * r, Math.sin(a) * r];
  });
  const zone = (extra: Record<string, unknown> = {}) => parseMarker({
    type: 'shape', id: 'z', label: 'Zone', polygon: outline(), minY: 60, lineColor: '#fff', fillColor: '#08f', lineWidth: 2, ...extra,
  }, BASE) as ShapeMarker;

  it('keeps every edge in view and the fill, while skipping what is off screen', () => {
    const m = zone();
    const ringAt = (y: number) => m.polygon.map(([x, z]) => [x, y, z] as Vec3);
    // On the border looking along it, high above the whole zone, and inside with every edge off screen.
    for (const cam of [orbit([3000, 60, 0], 400, 0.3, -0.6), orbit([0, 60, 0], 5800, 0.9, -1.3), orbit([100, 60, -200], 300, 1.4, -1.2)]) {
      const { clip, eye } = rig(cam), rec = recorder();
      expect(drawVectors(rec.ctx, [m], clip, W, H, 1, eye)).toBe(1);
      const full = projectPolygon(ringAt(60), clip, W, H)!;
      expect(rec.closed).toHaveLength(1);
      const drawn = rec.closed[0]!;
      // (5488 → 1569 on the border, 12000 → 4342 for the whole outline at half-pixel spacing, 6908 → 56 inside.)
      expect(drawn.length).toBeLessThan(full.length / 2);
      // The outline on screen is the full one to within a pixel, both ways: no edge missing, none invented.
      expect(worstGap([full], [drawn], true)).toBeLessThanOrEqual(1 + 1e-3);
      const toFull = pathDistanceOf([full], true);
      const edgeOnScreen = (a: Pt, b: Pt) => Math.max(a[0], b[0]) >= 0 && Math.min(a[0], b[0]) <= W && Math.max(a[1], b[1]) >= 0 && Math.min(a[1], b[1]) <= H;
      for (let i = 0; i < drawn.length; i++) {
        const a = drawn[i]!, b = drawn[(i + 1) % drawn.length]!;
        if (!edgeOnScreen(a, b)) continue;
        for (const t of [0, 0.5]) {
          const p: Pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
          if (onScreen(p)) expect(toFull(p)).toBeLessThanOrEqual(1 + 1e-3);
        }
      }
      // The fill covers the same pixels (sampled away from the outline, where a pixel of error cannot flip it).
      let checked = 0;
      for (let x = 8; x < W; x += 53) {
        for (let y = 8; y < H; y += 47) {
          const p: Pt = [x, y];
          if (toFull(p) < 2) continue;
          expect(inside(p, drawn)).toBe(inside(p, full));
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(200);
    }
  }, 30_000);

  it('a box draws both faces and only the walls in view', () => {
    const m = zone({ maxY: 90 });
    const { clip, eye } = rig(orbit([3000, 60, 0], 400, 0.3, -0.6)), rec = recorder();
    expect(drawVectors(rec.ctx, [m], clip, W, H, 1, eye)).toBe(1);
    expect(rec.closed).toHaveLength(2);
    expect(rec.counts()).toMatchObject({ fills: 0, strokes: 3 }); // close-up hides fill, keeps outlines & walls
    const walls = rec.runs.filter(r => !rec.closed.includes(r));
    expect(walls.length).toBeGreaterThan(10);
    expect(walls.length).toBeLessThan(12_000 / 4); // the per-vertex path walked all 12,000
    expect(walls.every(r => r.length === 2)).toBe(true);
  });

  it('a far shape thinned to nothing still shows as a dot', () => {
    const small = parseMarker({ type: 'shape', id: 'c', label: 'Camp', polygon: Array.from({ length: 300 }, (_, i) => [Math.cos(i / 300 * 6.283) * 2, Math.sin(i / 300 * 6.283) * 2]), minY: 64, lineColor: '#fff', fillColor: '#08f' }, BASE) as ShapeMarker;
    const { clip, eye } = rig(orbit([0, 64, 0], 5000)), rec = recorder();
    expect(drawVectors(rec.ctx, [small], clip, W, H, 1, eye)).toBe(1);
    expect(rec.closed[0]!.length).toBeGreaterThanOrEqual(3);
  });
});

describe('POI screening', () => {
  it('never rejects a point the exact projection shows, and matches the distance rule', () => {
    const cam = orbit([500, 64, -300], 260, 1.1, -0.5);
    const { clip, project, eye } = rig(cam);
    const view = clipView(clip, W, H, eye)!;
    let s = 99;
    const rnd = () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s / 2 ** 32; };
    let shown = 0, screened = 0;
    for (let i = 0; i < 20_000; i++) {
      const p: Vec3 = [500 + (rnd() - 0.5) * 4000, 40 + rnd() * 120, -300 + (rnd() - 0.5) * 4000];
      const may = mayShow(view, p[0], p[1], p[2]);
      if (project(p)) { shown++; expect(may).toBe(true); }
      if (!may) screened++;
      const poi = { type: 'poi', x: p[0], y: p[1], z: p[2], minDistance: 100 * rnd(), maxDistance: 300 + 3000 * rnd() } as PoiMarker;
      expect(poiInRange(poi, eye[0], eye[1], eye[2])).toBe(inRange(poi, eye));
    }
    expect(shown).toBeGreaterThan(100);
    expect(screened).toBeGreaterThan(12_000); // most never reach the exact projection
  });

  it('boxDepth culls a box only when it is outside one plane of the padded view', () => {
    const cam = orbit([0, 64, 0], 200, 0, -0.8);
    const { clip, eye } = rig(cam);
    const view = clipView(clip, W, H, eye)!;
    expect(boxDepth(view, -5, 60, -5, 5, 70, 5, 0)).toBeGreaterThan(0); // in the middle of the screen
    expect(boxDepth(view, -5000, 60, -5000, 5000, 70, 5000, 0)).toBeLessThan(0); // around the camera: kept, depth unknown
    expect(boxDepth(view, 4000, 60, -5, 4010, 70, 5, 0)).toBeNaN(); // far to the side
    expect(boxDepth(view, -5, 60, 900, 5, 70, 910, 0)).toBeNaN(); // behind
    // Just off the screen edge: culled without padding, kept when the stroke width reaches into view.
    let x = 0;
    while (Number.isFinite(boxDepth(view, x, 63, -1, x + 1, 65, 1, 0))) x++;
    expect(boxDepth(view, x, 63, -1, x + 1, 65, 1, 0)).toBeNaN();
    expect(boxDepth(view, x, 63, -1, x + 1, 65, 1, 64)).toBeGreaterThan(0);
  });
});

describe('place index', () => {
  const marker = (i: number): Marker => ({ id: `m${i}`, label: `Station ${i}`, x: i, y: 64, z: -i });
  const player = (i: number, x = i, name = `Player${i}`, world = 'w'): Player => ({ uuid: `u${i}`, name, world, x, y: 70, z: 0, yaw: 90, pitch: 0 });

  it('builds the marker half once per world and marker version, however often players move', () => {
    const idx = new PlaceIndex();
    const markers = Array.from({ length: 200 }, (_, i) => marker(i));
    const listed = Array.from({ length: 20_000 }, (_, i) => ({ ...marker(i), id: `ext:road/${i}`, label: `Stop ${i}` }));
    expect(idx.update([player(1), player(2)], markers, 'w', listed)).toBe(true);
    const first = idx.groups.marker, entry = idx.get('marker:m7'), p1 = idx.get('player:u1');
    expect(first).toHaveLength(20_200);
    expect(idx.pinnedMarkers).toHaveLength(200); // extension markers draw themselves
    for (let tick = 0; tick < 500; tick++) expect(idx.update([player(1, tick), player(2, -tick)], markers, 'w', listed)).toBe(false);
    expect(idx.stats).toEqual({ markerBuilds: 1, playerUpdates: 501, playersCreated: 2 });
    expect(idx.groups.marker).toBe(first); // not one of the 20,200 entries or search strings was rebuilt
    expect(idx.get('marker:m7')).toBe(entry);
    // Players are updated in place: same entry, new position.
    expect(idx.get('player:u1')).toBe(p1);
    expect(p1!.point).toEqual([499, 70, 0]);
    expect(idx.size).toBe(20_202);
  });

  it('follows players joining, leaving, renaming and changing world', () => {
    const idx = new PlaceIndex(), none: Marker[] = [];
    idx.update([player(1), player(2), player(2), player(3, 0, 'Elsewhere', 'nether'), { ...player(4), x: NaN }], none, 'w');
    expect(idx.groups.player.map(p => p.key)).toEqual(['player:u1', 'player:u2']);
    idx.update([player(2, 5, 'Renamed'), player(5)], none, 'w');
    expect(idx.groups.player.map(p => p.name)).toEqual(['Renamed', 'Player5']);
    expect(idx.get('player:u1')).toBeUndefined();
    expect(idx.filtered('player', 'renam')).toHaveLength(1);
    expect(idx.filtered('player', 'player2')).toHaveLength(0);
    expect(idx.stats.markerBuilds).toBe(1);
    idx.update([{ ...player(2), yaw: NaN }], none, 'w');
    expect(idx.get('player:u2')!.yaw).toBeNull();
  });

  it('rebuilds the marker half for a new world or new marker arrays, and reuses a marker search until then', () => {
    const idx = new PlaceIndex();
    const markers = [marker(1), marker(2), marker(12)], listed = [{ ...marker(3), id: 'm1' }, { ...marker(9), id: 'ext:9' }];
    idx.update([], markers, 'w', listed);
    expect(idx.groups.marker.map(m => m.key)).toEqual(['marker:m1', 'marker:m2', 'marker:m12', 'marker:ext:9']); // first id wins
    const hit = idx.filtered('marker', 'station 1');
    expect(hit.map(m => m.name)).toEqual(['Station 1', 'Station 12']);
    idx.update([player(1)], markers, 'w', listed);
    expect(idx.filtered('marker', 'station 1')).toBe(hit); // not searched again per player update
    expect(idx.filtered('marker', '')).toBe(idx.groups.marker);
    expect(idx.update([], [...markers], 'w', listed)).toBe(true);
    expect(idx.filtered('marker', 'station 1')).not.toBe(hit);
    expect(idx.update([], markers, 'nether', listed)).toBe(true);
    expect(idx.update([], markers, 'nether', [...listed])).toBe(true);
    expect(idx.stats.markerBuilds).toBe(4);
    expect(idx.markerVersion).toBe(4);
  });

  it('coalesces a burst of notifications into one update', async () => {
    let runs = 0;
    const sync = coalesced(() => { runs++; });
    for (let i = 0; i < 12; i++) sync(); // one socket snapshot: snapshot, players, markers of ten worlds
    expect(runs).toBe(0);
    await Promise.resolve();
    expect(runs).toBe(1);
    sync(); sync();
    await Promise.resolve();
    expect(runs).toBe(2);
    // A call made while it runs is not lost.
    let again = 0;
    const self: () => void = coalesced(() => { if (again++ === 0) self(); });
    self();
    await Promise.resolve(); await Promise.resolve();
    expect(again).toBe(2);
  });
});
