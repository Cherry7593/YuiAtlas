/** Minimal column-major mat4 / vec3 helpers (Float32Array for GPU, number[] for CPU-side doubles). */

export type Mat4 = Float32Array;
export type Vec3 = [number, number, number];

export function mat4(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

// Synchronous helpers: scratch keeps aliased inputs safe without allocating per draw.
const scratch = new Float64Array(16);

export function multiply(out: Mat4, a: ArrayLike<number>, b: ArrayLike<number>): Mat4 {
  const r = scratch;
  for (let c = 0; c < 4; c++) {
    for (let rr = 0; rr < 4; rr++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + rr]! * b[c * 4 + k]!;
      r[c * 4 + rr] = s;
    }
  }
  out.set(r);
  return out;
}

export function perspective(out: Mat4, fovy: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovy / 2);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) / (near - far);
  out[11] = -1;
  out[14] = (2 * far * near) / (near - far);
  return out;
}

/**
 * Projection between `perspective` (`blend` 0) and orthographic (1). Every blend frames the same area at depth `focus`,
 * so switching never changes the scale there: the viewpoint only retreats to infinity. Clip w is
 * `(1 - blend) · depth + blend · focus`; at 1 this is `ortho` with half height `focus · tan(fovy / 2)`, times `focus`.
 */
export function blendedProjection(out: Mat4, fovy: number, aspect: number, near: number, far: number, focus: number, blend: number): Mat4 {
  perspective(out, fovy, aspect, near, far);
  if (!blend) return out;
  const keep = 1 - blend, shift = blend * focus;
  const wn = keep * near + shift, wf = keep * far + shift, k = (wf + wn) / (far - near);
  out[10] = -k;
  out[11] = -keep;
  out[14] = -wn - k * near;
  out[15] = shift;
  return out;
}

/** Near plane for `blendedProjection`: follows the retreating viewpoint, at most `limit` blocks behind the eye. */
export function blendedNear(near: number, focus: number, blend: number, limit: number): number {
  if (!blend) return near;
  return blend < 1 ? Math.max(-limit, near - 0.95 * focus * blend / (1 - blend)) : -limit;
}

export function ortho(out: Mat4, l: number, r: number, b: number, t: number, n: number, f: number): Mat4 {
  out.fill(0);
  out[0] = 2 / (r - l);
  out[5] = 2 / (t - b);
  out[10] = -2 / (f - n);
  out[12] = -(r + l) / (r - l);
  out[13] = -(t + b) / (t - b);
  out[14] = -(f + n) / (f - n);
  out[15] = 1;
  return out;
}

/**
 * Rotation-only view matrix for a camera at the origin looking along `forward` (unit). Runs every frame:
 * plain scalars, no temporary vectors.
 */
export function viewRotation(out: Mat4, forward: Vec3, up?: Vec3): Mat4 {
  const ux = up ? up[0] : 0, uy = up ? up[1] : 1, uz = up ? up[2] : 0;
  const zl = Math.hypot(forward[0], forward[1], forward[2]) || 1;
  const zx = -forward[0] / zl, zy = -forward[1] / zl, zz = -forward[2] / zl;
  let xx = uy * zz - uz * zy, xy = uz * zx - ux * zz, xz = ux * zy - uy * zx;
  if (Math.hypot(xx, xy, xz) < 1e-6) {
    // `up` is parallel to the view direction: fall back to north as the up hint.
    xx = zy; xy = -zx; xz = 0;
  }
  const xl = Math.hypot(xx, xy, xz) || 1;
  xx /= xl; xy /= xl; xz /= xl;
  out.fill(0);
  out[0] = xx;
  out[4] = xy;
  out[8] = xz;
  out[1] = zy * xz - zz * xy;
  out[5] = zz * xx - zx * xz;
  out[9] = zx * xy - zy * xx;
  out[2] = zx;
  out[6] = zy;
  out[10] = zz;
  out[15] = 1;
  return out;
}

export function invert(out: Mat4, m: ArrayLike<number>): Mat4 | null {
  const a = m, inv = scratch;
  inv[0] = a[5]! * a[10]! * a[15]! - a[5]! * a[11]! * a[14]! - a[9]! * a[6]! * a[15]! + a[9]! * a[7]! * a[14]! + a[13]! * a[6]! * a[11]! - a[13]! * a[7]! * a[10]!;
  inv[4] = -a[4]! * a[10]! * a[15]! + a[4]! * a[11]! * a[14]! + a[8]! * a[6]! * a[15]! - a[8]! * a[7]! * a[14]! - a[12]! * a[6]! * a[11]! + a[12]! * a[7]! * a[10]!;
  inv[8] = a[4]! * a[9]! * a[15]! - a[4]! * a[11]! * a[13]! - a[8]! * a[5]! * a[15]! + a[8]! * a[7]! * a[13]! + a[12]! * a[5]! * a[11]! - a[12]! * a[7]! * a[9]!;
  inv[12] = -a[4]! * a[9]! * a[14]! + a[4]! * a[10]! * a[13]! + a[8]! * a[5]! * a[14]! - a[8]! * a[6]! * a[13]! - a[12]! * a[5]! * a[10]! + a[12]! * a[6]! * a[9]!;
  inv[1] = -a[1]! * a[10]! * a[15]! + a[1]! * a[11]! * a[14]! + a[9]! * a[2]! * a[15]! - a[9]! * a[3]! * a[14]! - a[13]! * a[2]! * a[11]! + a[13]! * a[3]! * a[10]!;
  inv[5] = a[0]! * a[10]! * a[15]! - a[0]! * a[11]! * a[14]! - a[8]! * a[2]! * a[15]! + a[8]! * a[3]! * a[14]! + a[12]! * a[2]! * a[11]! - a[12]! * a[3]! * a[10]!;
  inv[9] = -a[0]! * a[9]! * a[15]! + a[0]! * a[11]! * a[13]! + a[8]! * a[1]! * a[15]! - a[8]! * a[3]! * a[13]! - a[12]! * a[1]! * a[11]! + a[12]! * a[3]! * a[9]!;
  inv[13] = a[0]! * a[9]! * a[14]! - a[0]! * a[10]! * a[13]! - a[8]! * a[1]! * a[14]! + a[8]! * a[2]! * a[13]! + a[12]! * a[1]! * a[10]! - a[12]! * a[2]! * a[9]!;
  inv[2] = a[1]! * a[6]! * a[15]! - a[1]! * a[7]! * a[14]! - a[5]! * a[2]! * a[15]! + a[5]! * a[3]! * a[14]! + a[13]! * a[2]! * a[7]! - a[13]! * a[3]! * a[6]!;
  inv[6] = -a[0]! * a[6]! * a[15]! + a[0]! * a[7]! * a[14]! + a[4]! * a[2]! * a[15]! - a[4]! * a[3]! * a[14]! - a[12]! * a[2]! * a[7]! + a[12]! * a[3]! * a[6]!;
  inv[10] = a[0]! * a[5]! * a[15]! - a[0]! * a[7]! * a[13]! - a[4]! * a[1]! * a[15]! + a[4]! * a[3]! * a[13]! + a[12]! * a[1]! * a[7]! - a[12]! * a[3]! * a[5]!;
  inv[14] = -a[0]! * a[5]! * a[14]! + a[0]! * a[6]! * a[13]! + a[4]! * a[1]! * a[14]! - a[4]! * a[2]! * a[13]! - a[12]! * a[1]! * a[6]! + a[12]! * a[2]! * a[5]!;
  inv[3] = -a[1]! * a[6]! * a[11]! + a[1]! * a[7]! * a[10]! + a[5]! * a[2]! * a[11]! - a[5]! * a[3]! * a[10]! - a[9]! * a[2]! * a[7]! + a[9]! * a[3]! * a[6]!;
  inv[7] = a[0]! * a[6]! * a[11]! - a[0]! * a[7]! * a[10]! - a[4]! * a[2]! * a[11]! + a[4]! * a[3]! * a[10]! + a[8]! * a[2]! * a[7]! - a[8]! * a[3]! * a[6]!;
  inv[11] = -a[0]! * a[5]! * a[11]! + a[0]! * a[7]! * a[9]! + a[4]! * a[1]! * a[11]! - a[4]! * a[3]! * a[9]! - a[8]! * a[1]! * a[7]! + a[8]! * a[3]! * a[5]!;
  inv[15] = a[0]! * a[5]! * a[10]! - a[0]! * a[6]! * a[9]! - a[4]! * a[1]! * a[10]! + a[4]! * a[2]! * a[9]! + a[8]! * a[1]! * a[6]! - a[8]! * a[2]! * a[5]!;
  let det = a[0]! * inv[0]! + a[1]! * inv[4]! + a[2]! * inv[8]! + a[3]! * inv[12]!;
  if (Math.abs(det) < 1e-30) return null;
  det = 1 / det;
  for (let i = 0; i < 16; i++) out[i] = inv[i]! * det;
  return out;
}

export function copyVec3(out: Vec3, source: Vec3): Vec3 {
  out[0] = source[0]; out[1] = source[1]; out[2] = source[2];
  return out;
}

/** Subtract the optional world origin in CPU doubles before projecting, without a temporary vector. */
export function transformPoint(m: ArrayLike<number>, p: Vec3, origin?: Vec3,
  out: [number, number, number, number] = [0, 0, 0, 0]): [number, number, number, number] {
  const x = origin ? p[0] - origin[0] : p[0];
  const y = origin ? p[1] - origin[1] : p[1];
  const z = origin ? p[2] - origin[2] : p[2];
  out[0] = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
  out[1] = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
  out[2] = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
  out[3] = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
  return out;
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function length(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

export function normalize(a: Vec3): Vec3 {
  const l = length(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Frustum planes (a,b,c,d) extracted from a view-projection matrix; inside when ax+by+cz+d >= 0. */
export function frustumPlanes(m: ArrayLike<number>, out?: Float64Array): Float64Array {
  const p = out ?? new Float64Array(24);
  // Planes 2r / 2r + 1 are (row 3 ± row r), normalised. No closures: this runs every frame.
  for (let i = 0; i < 6; i++) {
    const s = i & 1 ? -1 : 1, r = i >> 1;
    for (let c = 0; c < 4; c++) p[i * 4 + c] = m[c * 4 + 3]! + s * m[c * 4 + r]!;
    const l = Math.hypot(p[i * 4]!, p[i * 4 + 1]!, p[i * 4 + 2]!) || 1;
    for (let c = 0; c < 4; c++) p[i * 4 + c]! /= l;
  }
  return p;
}

/** AABB (camera-relative) vs frustum. */
export function boxVisible(planes: Float64Array, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
  for (let i = 0; i < 6; i++) {
    const a = planes[i * 4]!;
    const b = planes[i * 4 + 1]!;
    const c = planes[i * 4 + 2]!;
    const d = planes[i * 4 + 3]!;
    const x = a >= 0 ? maxX : minX;
    const y = b >= 0 ? maxY : minY;
    const z = c >= 0 ? maxZ : minZ;
    if (a * x + b * y + c * z + d < 0) return false;
  }
  return true;
}
