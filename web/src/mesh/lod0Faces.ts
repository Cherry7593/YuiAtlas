import { AFFINE_SIDE, AFFINE_TOP, DIR_AXIS, DIR_POSITIVE, tangentAxes } from '../resources/baked';
import { RECT_ORDER } from './surface';
import type { VertexWriter } from './vertex';

export const AO_CURVE = [107, 158, 209, 255];
export const WIDTH = 64;
export const AREA = WIDTH * WIDTH;

/** Growable struct-of-arrays face list for greedy meshing. */
export class Faces {
  n = 0;
  cap = 0;
  dir = new Uint8Array(0);
  sub = new Uint32Array(0);
  slice = new Int32Array(0);
  s = new Int32Array(0);
  t = new Int32Array(0);
  quad = new Int32Array(0);
  ao = new Uint8Array(0);
  sky = new Uint32Array(0);
  blk = new Uint32Array(0);
  tint = new Uint32Array(0);
  uniform = new Uint8Array(0);
  layer = new Uint8Array(0);
  height = new Uint8Array(0);
  flags = new Uint8Array(0);
  emis = new Uint8Array(0);
  tex = new Uint16Array(0);

  reset(): void {
    this.n = 0;
  }

  push(): number {
    if (this.n >= this.cap) this.grow();
    return this.n++;
  }

  private grow(): void {
    const cap = Math.max(1024, this.cap * 2);
    const g = <T extends Uint8Array | Int32Array | Uint32Array | Uint16Array>(a: T, C: new (n: number) => T): T => {
      const b = new C(cap);
      b.set(a);
      return b;
    };
    this.dir = g(this.dir, Uint8Array);
    this.sub = g(this.sub, Uint32Array);
    this.slice = g(this.slice, Int32Array);
    this.s = g(this.s, Int32Array);
    this.t = g(this.t, Int32Array);
    this.quad = g(this.quad, Int32Array);
    this.ao = g(this.ao, Uint8Array);
    this.sky = g(this.sky, Uint32Array);
    this.blk = g(this.blk, Uint32Array);
    this.tint = g(this.tint, Uint32Array);
    this.uniform = g(this.uniform, Uint8Array);
    this.layer = g(this.layer, Uint8Array);
    this.height = g(this.height, Uint8Array);
    this.flags = g(this.flags, Uint8Array);
    this.emis = g(this.emis, Uint8Array);
    this.tex = g(this.tex, Uint16Array);
    this.cap = cap;
  }
}

export function mergeFaces(
  faces: Faces, qa: Int16Array, writers: readonly VertexWriter[], boundY: (y: number) => void,
): void {
  // Fixed-size masks cover all 64 horizontal coordinates. Bucket vertical sides
  // into 64-row pages so a gap between recorded heights costs no mask space.
  const groups = new Map<number | string, number[]>();
  for (let f = 0; f < faces.n; f++) {
    const dir = faces.dir[f]!;
    const page = dir < 2 ? 0 : Math.floor(faces.t[f]! / WIDTH);
    // For a side, slice is local x/z (0..63); for a cap it's signed world y and page is zero.
    // Both planes fit the signed 20-bit range of an i16 section coordinate times 16.
    const plane = page * WIDTH + faces.slice[f]!;
    const sub = faces.sub[f]!, kind = dir * 2 + (faces.quad[f]! < 0 ? 1 : 0);
    // Six directions × two tracks. Only pack when the result is a safe integer.
    const k = sub < 2 ** 29 ? (sub * 12 + kind) * 2 ** 20 + plane : `${sub}:${kind}:${plane}`;
    const group = groups.get(k);
    if (group) group.push(f);
    else groups.set(k, [f]);
  }

  const mask = new Int32Array(AREA).fill(-1);
  for (const group of groups.values()) {
    let sMin = WIDTH;
    let sMax = 0;
    let tMin = Infinity;
    let tMax = -Infinity;
    for (const f of group) {
      sMin = Math.min(sMin, faces.s[f]!);
      sMax = Math.max(sMax, faces.s[f]!);
      tMin = Math.min(tMin, faces.t[f]!);
      tMax = Math.max(tMax, faces.t[f]!);
    }
    const rows = tMax - tMin + 1;
    for (const f of group) {
      mask[(faces.t[f]! - tMin) * WIDTH + faces.s[f]!] = f;
    }
    for (let r = 0; r < rows; r++) {
      for (let s = sMin; s <= sMax; s++) {
        const f = mask[r * WIDTH + s]!;
        if (f < 0) continue;
        let w = 1;
        let hgt = 1;
        // Keep translucent quads bounded (≤ 4×4) so centroid back-to-front sorting never inverts
        // long ice/glass strips behind smaller water patches at shallow viewing angles.
        const maxSpan = faces.layer[f] === 2 ? 4 : WIDTH;
        if (faces.uniform[f] === 1) {
          while (w < maxSpan && s + w <= sMax && same(f, mask[r * WIDTH + s + w]!)) w++;
          if (faces.height[f]! < 200) {
            outer: while (hgt < maxSpan && r + hgt < rows) {
              for (let c = 0; c < w; c++) if (!same(f, mask[(r + hgt) * WIDTH + s + c]!)) break outer;
              hgt++;
            }
          }
        }
        for (let rr = 0; rr < hgt; rr++) for (let c = 0; c < w; c++) mask[(r + rr) * WIDTH + s + c] = -1;
        emitRect(f, s, r + tMin, w, hgt);
      }
    }
  }

  function same(a: number, b: number): boolean {
    if (b < 0) return false;
    return (
      faces.uniform[b] === 1 &&
      faces.quad[a] === faces.quad[b] &&
      faces.ao[a] === faces.ao[b] &&
      faces.sky[a] === faces.sky[b] &&
      faces.blk[a] === faces.blk[b] &&
      faces.tint[a] === faces.tint[b] &&
      faces.height[a] === faces.height[b] &&
      faces.flags[a] === faces.flags[b] &&
      faces.tex[a] === faces.tex[b]
    );
  }

  function emitRect(f: number, s0: number, t0: number, w: number, hgt: number): void {
    const dir = faces.dir[f]!;
    const [sa, ta] = tangentAxes(dir);
    const axis = DIR_AXIS[dir]!;
    const positive = DIR_POSITIVE[dir]!;
    const code = faces.height[f]!;
    const quad = faces.quad[f]!;
    const sub = faces.sub[f]!;
    let plane = faces.slice[f]! + (positive ? 1 : 0);
    let tTop = t0 + hgt;
    if (code < 16 && dir === 1) plane = faces.slice[f]! + code / 16;
    else if (code >= 100 && code < 200) plane = faces.slice[f]! + (code - 100) / 16;
    else if (code >= 200) tTop = t0 + (code - 200) / 16;
    if (quad >= 0 && sub > 0) plane += (positive ? 1 : -1) * sub * (1 / 256);
    // Fluids use the identity affines: tops (u=s, v=t); sides flip v so textures stand upright.
    const affine = quad >= 0 ? qa[quad]! : dir < 2 ? AFFINE_TOP : AFFINE_SIDE;
    const wr = writers[faces.layer[f]!] ?? writers[0]!;
    const aoP = faces.ao[f]!;
    const skyP = faces.sky[f]!;
    const blkP = faces.blk[f]!;
    const ord = RECT_ORDER[dir]!;
    // triangulate along the diagonal whose corners are brighter (AO anisotropy fix)
    const bright = (c: number): number => ((aoP >> (c * 2)) & 3) * 64 + ((skyP >>> (c * 8)) & 255) + ((blkP >>> (c * 8)) & 255);
    const flip = bright(ord[0]!) + bright(ord[2]!) < bright(ord[1]!) + bright(ord[3]!);
    const v = wr.beginQuad();
    const em = faces.emis[f]! * 17;
    const p = [0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const c = ord[flip ? (k + 1) & 3 : k]!;
      const s = c === 1 || c === 2 ? s0 + w : s0;
      const t = c === 2 || c === 3 ? tTop : t0;
      p[axis] = plane;
      p[sa] = s;
      p[ta] = t;
      boundY(p[1]!);
      wr.vertex(
        v + k,
        p[0]!,
        p[1]!,
        p[2]!,
        s,
        t,
        affine,
        faces.tex[f]!,
        faces.tint[f]!,
        AO_CURVE[(aoP >> (c * 2)) & 3]!,
        (skyP >>> (c * 8)) & 255,
        Math.max((blkP >>> (c * 8)) & 255, em),
        faces.flags[f]!,
        em,
      );
    }
  }
}
