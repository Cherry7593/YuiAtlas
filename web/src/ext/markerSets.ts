/**
 * Extension marker sets (docs/http-api-v1.md §9): wire types, defensive parsing and distance culling.
 * Server JSON and `window.yuiAtlas.addClientLayer` input go through the same validation, so every
 * string that reaches the DOM is plain text and every URL is a same-origin extension path or an image data URL.
 */
import { apiUrl } from '../net/api';
import type { Vec3 } from '../render/math';

interface Base { id: string; label: string; detail: string | null; minDistance: number; maxDistance: number; listed: boolean; link: string | null }
export interface PoiMarker extends Base { type: 'poi'; x: number; y: number; z: number; iconUrl: string | null; iconAnchorX: number; iconAnchorY: number }
/** `box` is the world bounding box [minX, minY, minZ, maxX, maxY, maxZ] used for distance culling. */
export interface LineMarker extends Base { type: 'line'; points: Vec3[]; color: string; alpha: number; lineWidth: number; depthTest: boolean; box: number[] }
export interface ShapeMarker extends Base {
  type: 'shape'; polygon: [number, number][]; minY: number; maxY: number | null;
  lineColor: string; fillColor: string; fillAlpha: number; lineWidth: number; depthTest: boolean; box: number[];
}
export type MapMarker = PoiMarker | LineMarker | ShapeMarker;
export type VectorMarker = LineMarker | ShapeMarker;

export interface MarkerSet {
  id: string; label: string; owner: string; toggleable: boolean; defaultHidden: boolean; sorting: number;
  markers: MapMarker[];
  /** Client layers only: restrict to one world id (null = every world). */
  world: string | null;
}

/** `addClientLayer` input: the wire shape with optional fields; `markers` may be an array or an id-keyed record. */
export interface MarkerSetSpec {
  label: string; toggleable?: boolean; defaultHidden?: boolean; sorting?: number; world?: string | null;
  markers: unknown[] | Record<string, unknown>;
}

export const KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const EXT_PATH = /^\/api\/v1\/ext\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}){1,16}$/;
const DATA_ICON = /^data:image\/(?:svg\+xml|png);base64,[A-Za-z0-9+/]+={0,2}$/;
const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGBA = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0|1|0?\.\d{1,6}|1\.0{1,6})\s*\)$/;
const MAX_MARKERS = 20_000, MAX_POINTS = 200_000, MAX_LABEL = 128, MAX_DETAIL = 4000, MAX_ICON = 64 * 1024;

const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const text = (x: unknown, max: number, multiline = false): x is string => typeof x === 'string' && x.length <= max &&
  !(multiline ? /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/ : /[\u0000-\u001f\u007f-\u009f]/).test(x);
const unit = (x: unknown, fallback: number) => x === undefined ? fallback : num(x) && x >= 0 && x <= 1 ? x : NaN;
const width = (x: unknown) => x === undefined ? 2 : num(x) && x > 0 && x <= 64 ? x : NaN;

function isColor(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  if (HEX.test(v)) return true;
  const m = RGBA.exec(v);
  return !!m && [m[1], m[2], m[3]].every(c => Number(c) <= 255);
}

/** Resolved icon URL, or null when unsafe: only image data URLs and same-origin `/api/v1/ext/…` paths. */
export function safeIconUrl(url: unknown, base: string): string | null {
  if (typeof url !== 'string' || url.length > MAX_ICON) return null;
  if (DATA_ICON.test(url)) return url;
  return EXT_PATH.test(url) ? apiUrl(base, url) : null;
}

/** Page address for the popup's link button: plain `http(s):` only, everything else (`javascript:` …) is null. */
export function safeLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\/[^\s\\/?#][^\s\\]*$/i.test(value)) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function bbox(points: readonly (readonly number[])[]): number[] {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const p of points) for (let i = 0; i < 3; i++) { b[i] = Math.min(b[i]!, p[i]!); b[i + 3] = Math.max(b[i + 3]!, p[i]!); }
  return b;
}

/** One marker, or null when any field is invalid. */
export function parseMarker(raw: unknown, base: string): MapMarker | null {
  if (!record(raw) || typeof raw.id !== 'string' || !KEY.test(raw.id) || !text(raw.label, MAX_LABEL) || !raw.label.trim()) return null;
  const detail = raw.detail ?? null;
  if (detail !== null && !text(detail, MAX_DETAIL, true)) return null;
  const minDistance = raw.minDistance ?? 0, maxDistance = raw.maxDistance ?? Infinity;
  if (!num(minDistance) || minDistance < 0 || typeof maxDistance !== 'number' || Number.isNaN(maxDistance) || maxDistance < minDistance) return null;
  const base0 = { id: raw.id, label: raw.label, detail, minDistance, maxDistance, listed: raw.listed !== false, link: safeLink(raw.link) };
  switch (raw.type) {
    case 'poi': {
      const { x, y, z } = raw;
      if (!num(x) || !num(y) || !num(z)) return null;
      const iconUrl = raw.iconUrl == null ? null : safeIconUrl(raw.iconUrl, base);
      if (raw.iconUrl != null && iconUrl === null) return null;
      const ax = raw.iconAnchorX ?? 16, ay = raw.iconAnchorY ?? 16;
      if (!Number.isInteger(ax) || !Number.isInteger(ay) || (ax as number) < 0 || (ay as number) < 0 || (ax as number) > 512 || (ay as number) > 512) return null;
      return { ...base0, type: 'poi', x, y, z, iconUrl, iconAnchorX: ax as number, iconAnchorY: ay as number };
    }
    case 'line': {
      const pts = raw.points;
      if (!Array.isArray(pts) || pts.length < 2 || pts.length > MAX_POINTS ||
        !pts.every(p => Array.isArray(p) && p.length === 3 && p.every(num)) || !isColor(raw.color)) return null;
      const alpha = unit(raw.alpha, 1), lineWidth = width(raw.lineWidth);
      if (Number.isNaN(alpha) || Number.isNaN(lineWidth)) return null;
      const points = pts.map(p => [p[0], p[1], p[2]] as Vec3);
      return { ...base0, type: 'line', points, color: raw.color, alpha, lineWidth, depthTest: raw.depthTest === true, box: bbox(points) };
    }
    case 'shape': {
      const poly = raw.polygon, minY = raw.minY, maxY = raw.maxY ?? null;
      if (!Array.isArray(poly) || poly.length < 3 || poly.length > MAX_POINTS ||
        !poly.every(p => Array.isArray(p) && p.length === 2 && p.every(num)) || !num(minY) ||
        (maxY !== null && !(num(maxY) && maxY >= minY)) || !isColor(raw.lineColor) || !isColor(raw.fillColor)) return null;
      const fillAlpha = unit(raw.fillAlpha, 0.25), lineWidth = width(raw.lineWidth);
      if (Number.isNaN(fillAlpha) || Number.isNaN(lineWidth)) return null;
      const polygon = poly.map(p => [p[0], p[1]] as [number, number]);
      const box = bbox(polygon.map(([x, z]) => [x, minY, z]));
      box[4] = maxY ?? minY;
      return { ...base0, type: 'shape', polygon, minY, maxY, lineColor: raw.lineColor, fillColor: raw.fillColor, fillAlpha, lineWidth, depthTest: raw.depthTest === true, box };
    }
    default: return null;
  }
}

/** A set with its invalid markers dropped, or null when the set itself is malformed. */
export function parseMarkerSet(raw: unknown, base: string): MarkerSet | null {
  if (!record(raw) || typeof raw.id !== 'string' || !KEY.test(raw.id) || !text(raw.label, MAX_LABEL) || !raw.label.trim()) return null;
  // Record form: like the server API, a key must equal its marker id (mismatches are dropped).
  const list = Array.isArray(raw.markers) ? raw.markers
    : record(raw.markers) ? Object.entries(raw.markers).filter(([k, m]) => record(m) && m.id === k).map(([, m]) => m) : null;
  if (!list || list.length > MAX_MARKERS) return null;
  const markers: MapMarker[] = [], seen = new Set<string>();
  let points = 0;
  for (const m of list) {
    const parsed = parseMarker(m, base);
    if (!parsed || seen.has(parsed.id)) continue;
    points += parsed.type === 'line' ? parsed.points.length : parsed.type === 'shape' ? parsed.polygon.length : 1;
    if (points > MAX_POINTS) break;
    seen.add(parsed.id); markers.push(parsed);
  }
  const sorting = raw.sorting ?? 0;
  return {
    id: raw.id, label: raw.label, owner: typeof raw.owner === 'string' && KEY.test(raw.owner) ? raw.owner : '',
    toggleable: raw.toggleable !== false, defaultHidden: raw.defaultHidden === true,
    sorting: Number.isSafeInteger(sorting) ? sorting as number : 0, markers,
    world: typeof raw.world === 'string' && raw.world ? raw.world : null,
  };
}

/** `GET /api/v1/worlds/{world}/marker-sets` body; malformed sets are skipped. */
export function parseMarkerSets(json: unknown, base: string): MarkerSet[] {
  if (!Array.isArray(json)) return [];
  const out: MarkerSet[] = [], seen = new Set<string>();
  for (const raw of json) {
    const set = parseMarkerSet(raw, base);
    if (set && !seen.has(set.id)) { seen.add(set.id); out.push({ ...set, world: null }); }
  }
  return out;
}

/** Edges per segment of a `PathIndex` (a segment and the next share their end vertex). */
export const PATH_SEGMENT_EDGES = 128;
/** Stride levels of a segment: every 1st, 2nd, 4th … 128th vertex. */
export const PATH_LEVELS = 8;

/**
 * Draw-time index of a long polyline or polygon ring, built once per marker:
 *
 * - `xyz`: the vertices as one flat array (a ring keeps `y = 0`; the caller supplies the height).
 * - `boxes`: the bounding box of every run of `PATH_SEGMENT_EDGES` edges, so runs outside the view are skipped
 *   without touching their vertices.
 * - `errors`: per segment and stride level, how far (blocks) a skipped vertex can lie from the chain through
 *   every 2^level-th vertex: a segment that is small on screen is drawn from a fraction of its vertices with a
 *   known error bound.
 */
export interface PathIndex {
  vertices: number;
  /** Edges: `vertices - 1`, or `vertices` for a closed ring (edge `i` joins vertex `i` and `(i + 1) % vertices`). */
  edges: number;
  closed: boolean;
  segments: number;
  xyz: Float64Array;
  /** `[minX, minY, minZ, maxX, maxY, maxZ]` per segment. */
  boxes: Float64Array;
  /** `PATH_LEVELS` values per segment, non-decreasing; level 0 is always 0. */
  errors: Float32Array;
}

/** Squared distance from vertex `i` to the chord between vertices `a` and `b`. */
function pointToChord(p: Float64Array, i: number, a: number, b: number): number {
  const ax = p[3 * a]!, ay = p[3 * a + 1]!, az = p[3 * a + 2]!;
  const dx = p[3 * b]! - ax, dy = p[3 * b + 1]! - ay, dz = p[3 * b + 2]! - az;
  const px = p[3 * i]! - ax, py = p[3 * i + 1]! - ay, pz = p[3 * i + 2]! - az;
  const len = dx * dx + dy * dy + dz * dz;
  const t = len > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy + pz * dz) / len)) : 0;
  const ex = px - dx * t, ey = py - dy * t, ez = pz - dz * t;
  return ex * ex + ey * ey + ez * ez;
}

/** Index of `vertices` points (`xyz`, three numbers each); `closed` adds the edge back to the first one. */
export function buildPathIndex(xyz: Float64Array, vertices: number, closed: boolean): PathIndex {
  const edges = closed ? vertices : vertices - 1;
  const segments = Math.max(0, Math.ceil(edges / PATH_SEGMENT_EDGES));
  const boxes = new Float64Array(segments * 6), errors = new Float32Array(segments * PATH_LEVELS);
  for (let s = 0; s < segments; s++) {
    const i0 = s * PATH_SEGMENT_EDGES, i1 = Math.min(edges, i0 + PATH_SEGMENT_EDGES), len = i1 - i0;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = i0; i <= i1; i++) {
      const v = 3 * (i % vertices), x = xyz[v]!, y = xyz[v + 1]!, z = xyz[v + 2]!;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    boxes.set([x0, y0, z0, x1, y1, z1], s * 6);
    let worst = 0;
    for (let level = 1; level < PATH_LEVELS; level++) {
      const stride = 1 << level;
      // Strides at least as long as the segment all leave just its two end vertices: the same chord.
      if (stride < len * 2) {
        for (let j = 1; j < len; j++) {
          if (j % stride === 0) continue;
          const a = i0 + j - (j % stride), b = Math.min(i1, a + stride);
          const d = pointToChord(xyz, (i0 + j) % vertices, a % vertices, b % vertices);
          if (d > worst) worst = d;
        }
      }
      errors[s * PATH_LEVELS + level] = Math.sqrt(worst);
    }
  }
  return { vertices, edges, closed, segments, xyz, boxes, errors };
}

const pathIndexes = new WeakMap<VectorMarker, PathIndex>();

/** The marker's path index, built on first use (markers are immutable; the index goes with the marker object). */
export function pathIndexOf(m: VectorMarker): PathIndex {
  let idx = pathIndexes.get(m);
  if (idx) return idx;
  if (m.type === 'line') {
    const xyz = new Float64Array(m.points.length * 3);
    for (let i = 0; i < m.points.length; i++) { const p = m.points[i]!; xyz[3 * i] = p[0]; xyz[3 * i + 1] = p[1]; xyz[3 * i + 2] = p[2]; }
    idx = buildPathIndex(xyz, m.points.length, false);
  } else {
    const xyz = new Float64Array(m.polygon.length * 3);
    for (let i = 0; i < m.polygon.length; i++) { const p = m.polygon[i]!; xyz[3 * i] = p[0]; xyz[3 * i + 2] = p[1]; }
    idx = buildPathIndex(xyz, m.polygon.length, true);
  }
  pathIndexes.set(m, idx);
  return idx;
}

/** `inRange` for a POI without allocating: squared distances, no closure (20,000 POIs are checked per camera move). */
export function poiInRange(m: PoiMarker, ex: number, ey: number, ez: number): boolean {
  const dx = m.x - ex, dy = m.y - ey, dz = m.z - ez, d2 = dx * dx + dy * dy + dz * dz;
  return d2 >= m.minDistance * m.minDistance && d2 <= m.maxDistance * m.maxDistance;
}

/** Camera eye → marker distance: the point itself, or the nearest point of a line/shape bounding box. */
export function markerDistance(m: MapMarker, eye: Vec3): number {
  if (m.type === 'poi') return Math.hypot(m.x - eye[0], m.y - eye[1], m.z - eye[2]);
  const b = m.box;
  const d = (i: number) => Math.max(b[i]! - eye[i]!, 0, eye[i]! - b[i + 3]!);
  return Math.hypot(d(0), d(1), d(2));
}

export function inRange(m: MapMarker, eye: Vec3): boolean {
  // The default range covers every validated marker; skip the AABB and hypot on camera moves.
  if (m.minDistance === 0 && m.maxDistance === Infinity) return true;
  const d = markerDistance(m, eye);
  return d >= m.minDistance && d <= m.maxDistance;
}

/** Whether (x, z) lies in the outline, by the non-zero rule the canvas fills with. */
export function shapeContains(m: ShapeMarker, x: number, z: number): boolean {
  const b = m.box;
  if (x < b[0]! || x > b[3]! || z < b[2]! || z > b[5]!) return false;
  let winding = 0, [ax, az] = m.polygon[m.polygon.length - 1]!;
  for (const [bx, bz] of m.polygon) {
    const side = (bx - ax) * (z - az) - (x - ax) * (bz - az);
    if (az <= z) { if (bz > z && side > 0) winding++; } else if (bz <= z && side < 0) winding--;
    ax = bx; az = bz;
  }
  return winding !== 0;
}

/** Representative point (popup anchor, search result): the POI, a line's middle vertex, a shape's vertex centroid on top. */
export function anchorOf(m: MapMarker): Vec3 {
  if (m.type === 'poi') return [m.x, m.y, m.z];
  if (m.type === 'line') return m.points[m.points.length >> 1]!;
  let x = 0, z = 0;
  for (const p of m.polygon) { x += p[0]; z += p[1]; }
  return [x / m.polygon.length, m.maxY ?? m.minY, z / m.polygon.length];
}
