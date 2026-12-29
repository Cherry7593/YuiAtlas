/** CPU picking on the packed mesh vertices (mesh/vertex.ts): which block does a view ray really hit? */
import { QUAD_BYTES, VERTEX_BYTES, type MeshResult } from '../mesh/vertex';
import type { Vec3 } from './math';

/** World-space ray. `t` is measured in units of `d`; nothing closer than `near` counts. */
export interface Ray { o: Vec3; d: Vec3; near: number }

/** What the last frame shows under a screen point. */
export interface SurfaceHit {
  ray: Ray;
  /** World point just inside the hit surface, so flooring it names the block. */
  point: Vec3;
  /** `exact`: LOD0 geometry. `lod`: simplified far-field cells. `flat`: 2D overview, which has no height at all. */
  kind: 'exact' | 'lod' | 'flat';
}

/** Placement of one packed layer: world origin and blocks per packed x/z unit. */
export interface QuadPlacement { x: number; z: number; yBase: number; unitScale: number }

/** Behind the overlay offsets (3/256) and in front of the back of the thinnest model (a 1/64 lily pad). */
const INSIDE = 1 / 80;
const EDGE = 1e-9;

/** Distance at which the ray enters the box, or Infinity when it misses. */
export function boxEntry(ray: Ray, min: Vec3, max: Vec3): number {
  let t0 = ray.near, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    const o = ray.o[i]!, d = ray.d[i]!;
    if (d === 0) { if (o < min[i]! || o > max[i]!) return Infinity; continue; }
    const a = (min[i]! - o) / d, b = (max[i]! - o) / d;
    t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
  }
  return t0 <= t1 ? t0 : Infinity;
}

/**
 * Nearest front face nearer than `limit` (back faces are culled exactly like on screen). Cut-out quads count as a
 * whole, like block targeting in game. `skip(x, z)` rejects points another layer covers.
 */
export function raycastQuads(vertices: ArrayBuffer, at: QuadPlacement, ray: Ray, limit = Infinity,
  skip?: (x: number, z: number) => boolean): { t: number; point: Vec3 } | null {
  const u16 = new Uint16Array(vertices), u32 = new Uint32Array(vertices);
  const [dx, dy, dz] = ray.d, s = at.unitScale / 256;
  // Ray origin in packed units' space: subtract in doubles, so far-away worlds lose no precision.
  const ox = ray.o[0] - at.x + 32 * at.unitScale, oy = ray.o[1] - at.yBase + 2048, oz = ray.o[2] - at.z + 32 * at.unitScale;
  const p = new Float64Array(12);
  let best: { t: number; point: Vec3 } | null = null;
  for (let q = 0, quads = vertices.byteLength / QUAD_BYTES; q < quads; q++) {
    for (let k = 0; k < 4; k++) {
      const b = q * QUAD_BYTES + k * VERTEX_BYTES;
      p[k * 3] = u16[b >> 1]! * s - ox;
      p[k * 3 + 1] = (u32[(b >> 2) + 1]! & 0xfffff) / 256 - oy;
      p[k * 3 + 2] = u16[(b >> 1) + 1]! * s - oz;
    }
    for (let k = 3; k <= 6; k += 3) { // triangles (0,1,2) and (0,2,3)
      const ax = p[0]!, ay = p[1]!, az = p[2]!;
      const ux = p[k]! - ax, uy = p[k + 1]! - ay, uz = p[k + 2]! - az;
      const vx = p[k + 3]! - ax, vy = p[k + 4]! - ay, vz = p[k + 5]! - az;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const det = -(nx * dx + ny * dy + nz * dz);
      if (!(det > 1e-12)) continue;
      const t = -(ax * nx + ay * ny + az * nz) / det;
      if (!(t >= ray.near && t < limit)) continue;
      const cx = dy * az - dz * ay, cy = dz * ax - dx * az, cz = dx * ay - dy * ax;
      const u = (vx * cx + vy * cy + vz * cz) / det, v = -(ux * cx + uy * cy + uz * cz) / det;
      if (u < -EDGE || v < -EDGE || u + v > 1 + EDGE) continue;
      const inside = INSIDE / Math.hypot(nx, ny, nz);
      const x = ray.o[0] + dx * t - nx * inside, z = ray.o[2] + dz * t - nz * inside;
      if (skip?.(x, z)) continue;
      limit = t;
      best = { t, point: [x, ray.o[1] + dy * t - ny * inside, z] };
    }
  }
  return best;
}

export function raycastMesh(mesh: MeshResult, ray: Ray): Vec3 | null {
  const at = { x: mesh.scX * 64, z: mesh.scZ * 64, yBase: mesh.yBase ?? 0, unitScale: mesh.unitScale ?? 1 };
  let point: Vec3 | null = null, limit = Infinity;
  for (const layer of [mesh.solid, mesh.cutout, mesh.translucent]) {
    const found = raycastQuads(layer.vertices, at, ray, limit);
    if (found) ({ point, t: limit } = found);
  }
  return point;
}

/** Superchunks followed beyond a far-field hit: simplified cells stand on their highest column, so rays reach further. */
const FOLLOW = 4;

/**
 * Point inside the real block under a hit, settled on LOD0 meshes: far-field cells carry one height per 2..16 blocks
 * and the 2D map none. A far-field hit follows the same view ray, into the next superchunks when the real surface lies
 * lower; the flat map, whose picture is not drawn at terrain height, takes the top of that column. Null = nothing hit.
 */
export async function exactSurface(hit: SurfaceHit,
  load: (scX: number, scZ: number) => Promise<MeshResult | null>): Promise<Vec3 | null> {
  if (hit.kind === 'exact') return hit.point;
  const x = Math.floor(hit.point[0]), z = Math.floor(hit.point[2]), { o, d } = hit.ray;
  let scX = Math.floor(x / 64), scZ = Math.floor(z / 64);
  if (hit.kind === 'flat') {
    const mesh = await load(scX, scZ);
    return mesh && raycastMesh(mesh, { o: [x + 0.5, mesh.maxY + 1, z + 0.5], d: [0, -1, 0], near: 0 });
  }
  const leave = (from: number, dir: number, sc: number) => dir ? ((sc + (dir > 0 ? 1 : 0)) * 64 - from) / dir : Infinity;
  for (let i = 0; i <= FOLLOW; i++) {
    const mesh = await load(scX, scZ);
    const point = mesh && raycastMesh(mesh, hit.ray);
    if (!mesh || point) return point;
    const tx = leave(o[0], d[0], scX), tz = leave(o[2], d[2], scZ);
    if (Math.min(tx, tz) === Infinity) return null;
    if (tx < tz) scX += Math.sign(d[0]); else scZ += Math.sign(d[2]);
  }
  return null;
}
