import { DIR_AXIS, DIR_POSITIVE } from './bakedTypes';

/** Per quad: 12 positions + 8 uvs. */
export const QF = 20;
/** Per quad ints: layerTex, dir, cull, tintIndex, tintKind, tintRgb, renderLayer, shade, emission, ao. */
export const QI = 10;
export const QI_TEX = 0;
export const QI_DIR = 1;
export const QI_CULL = 2;
export const QI_TINT_KIND = 4;
export const QI_TINT_RGB = 5;
export const QI_LAYER = 6;
export const QI_SHADE = 7;
export const QI_EMISSION = 8;
export const QI_AO = 9;
/** Per quad tile affine (A.uv, B.uv, C.uv) in 1/32 sprite units; only valid when `quadTileable`. */
export const QT = 6;
const TILE_SCALE = 32;
/** Shared tile affine ids (identical in every table): fluid / LOD tops, fluid sides, then the six default unit faces. */
export const AFFINE_TOP = 0;
export const AFFINE_SIDE = 1;
/** The compact vertex format stores the affine id in 10 bits. */
const MAX_AFFINES = 1024;

/**
 * Interned tile affines (6 × int8 in 1/32 sprite units each). The renderer uploads the table once; vertices
 * only carry the id. Workers receive a sealed copy: a quad whose affine is not already known stays untiled
 * (still correct, just not greedily merged), so ids never diverge between threads.
 */
export class AffineTable {
  readonly values: number[] = [];
  private readonly keys = new Map<string, number>();

  constructor(flat?: ArrayLike<number> | null, readonly sealed = false) {
    if (flat && flat.length) {
      for (let i = 0; i + QT <= flat.length; i += QT) this.put(Array.prototype.slice.call(flat, i, i + QT) as number[]);
      return;
    }
    this.put([0, 0, 32, 0, 0, 32]);
    this.put([0, 32, 32, 0, 0, -32]);
    const f = new Float32Array(QF);
    for (let d = 0; d < 6; d++) {
      const { pos, uv } = unitFace(d);
      f.set(pos, 0);
      f.set(uv, 12);
      const a = tileAffine(f, 0, d);
      if (a) this.put(a);
    }
  }

  get count(): number { return this.values.length / QT; }

  private put(a: readonly number[]): number {
    const key = a.join(',');
    const known = this.keys.get(key);
    if (known !== undefined) return known;
    const id = this.count;
    this.keys.set(key, id);
    for (let k = 0; k < QT; k++) this.values.push(a[k]!);
    return id;
  }

  /** Id of an affine, interning it when allowed; -1 when unknown to a sealed table or the table is full. */
  intern(a: readonly number[]): number {
    const known = this.keys.get(a.join(','));
    if (known !== undefined) return known;
    if (this.sealed || this.count >= MAX_AFFINES) return -1;
    return this.put(a);
  }

  flat(): Int8Array { return Int8Array.from(this.values); }
}

const TANGENTS = [[2, 1], [0, 2], [0, 1]] as const;
/** Shared in-plane (s, t) axes indexed by the face normal axis. */
export function tangentAxes(dir: number): readonly [number, number] {
  return TANGENTS[DIR_AXIS[dir]!];
}

/** True if the quad is a full unit face on the block boundary of its direction. */
function fullFace(f: Float32Array, base: number, dir: number): boolean {
  const axis = DIR_AXIS[dir]!;
  const plane = DIR_POSITIVE[dir] ? 1 : 0;
  const [sa, ta] = tangentAxes(dir);
  let mask = 0;
  for (let v = 0; v < 4; v++) {
    const p = base + v * 3;
    if (Math.abs(f[p + axis]! - plane) > 1e-4) return false;
    const s = f[p + sa]!;
    const t = f[p + ta]!;
    const si = Math.abs(s) < 1e-4 ? 0 : Math.abs(s - 1) < 1e-4 ? 1 : -1;
    const ti = Math.abs(t) < 1e-4 ? 0 : Math.abs(t - 1) < 1e-4 ? 1 : -1;
    if (si < 0 || ti < 0) return false;
    mask |= 1 << (si + 2 * ti);
  }
  return mask === 15;
}

/** Affine UV (A + s·B + t·C) for a full face; null when UVs are not exactly representable. */
function tileAffine(f: Float32Array, base: number, dir: number): number[] | null {
  const [sa, ta] = tangentAxes(dir);
  const uvAt = (si: number, ti: number): [number, number] | null => {
    for (let v = 0; v < 4; v++) {
      const p = base + v * 3;
      if (Math.round(f[p + sa]!) === si && Math.round(f[p + ta]!) === ti) return [f[base + 12 + v * 2]!, f[base + 12 + v * 2 + 1]!];
    }
    return null;
  };
  const a = uvAt(0, 0);
  const b = uvAt(1, 0);
  const c = uvAt(0, 1);
  const d = uvAt(1, 1);
  if (!a || !b || !c || !d) return null;
  const out = [a[0], a[1], b[0] - a[0], b[1] - a[1], c[0] - a[0], c[1] - a[1]];
  if (Math.abs(a[0] + out[2]! + out[4]! - d[0]) > 1e-4 || Math.abs(a[1] + out[3]! + out[5]! - d[1]) > 1e-4) return null;
  const q: number[] = [];
  for (const v of out) {
    const s = v * TILE_SCALE;
    const r = Math.round(s);
    if (Math.abs(s - r) > 1e-3 || r < -127 || r > 127) return null;
    q.push(r);
  }
  return q;
}

/** Growable quad table so workers can append synthetic (flat colour) quads. */
export class QuadTable {
  f: Float32Array;
  i: Int32Array;
  t: Int8Array;
  tileable: Uint8Array;
  affine: Int16Array;
  count: number;
  readonly affines: AffineTable;

  constructor(f: Float32Array, i: Int32Array, t: Int8Array, tileable: Uint8Array, count: number,
    affine?: Int16Array, affines: AffineTable = new AffineTable()) {
    this.f = f;
    this.i = i;
    this.t = t;
    this.tileable = tileable;
    this.count = count;
    this.affines = affines;
    this.affine = new Int16Array(tileable.length).fill(-1);
    if (affine) this.affine.set(affine.subarray(0, Math.min(affine.length, this.affine.length)));
    else for (let q = 0; q < count; q++) if (tileable[q]) this.affine[q] = this.lookup(q);
  }

  private lookup(q: number): number {
    const id = this.affines.intern(Array.from(this.t.subarray(q * QT, q * QT + QT)));
    if (id < 0) this.tileable[q] = 0;
    return id;
  }

  static empty(capacity = 64): QuadTable {
    return new QuadTable(new Float32Array(capacity * QF), new Int32Array(capacity * QI), new Int8Array(capacity * QT), new Uint8Array(capacity), 0);
  }

  private grow(): void {
    const cap = Math.max(64, this.tileable.length * 2);
    const f = new Float32Array(cap * QF);
    f.set(this.f);
    const i = new Int32Array(cap * QI);
    i.set(this.i);
    const t = new Int8Array(cap * QT);
    t.set(this.t);
    const tl = new Uint8Array(cap);
    tl.set(this.tileable);
    const af = new Int16Array(cap).fill(-1);
    af.set(this.affine);
    this.affine = af;
    this.f = f;
    this.i = i;
    this.t = t;
    this.tileable = tl;
  }

  /** Appends a quad; `ints` follows the QI layout. Returns its index. */
  add(pos: ArrayLike<number>, uv: ArrayLike<number>, ints: ArrayLike<number>, uvOffset = 0): number {
    if (this.count >= this.tileable.length) this.grow();
    const q = this.count++;
    const fb = q * QF;
    for (let k = 0; k < 12; k++) this.f[fb + k] = pos[k]!;
    for (let k = 0; k < 8; k++) this.f[fb + 12 + k] = uv[uvOffset + k]!;
    for (let k = 0; k < QI; k++) this.i[q * QI + k] = ints[k]!;
    const dir = ints[QI_DIR]!;
    if (dir >= 0 && dir < 6 && fullFace(this.f, fb, dir)) {
      const aff = tileAffine(this.f, fb, dir);
      const id = aff ? this.affines.intern(aff) : -1;
      if (id >= 0) {
        this.tileable[q] = 1;
        this.affine[q] = id;
        for (let k = 0; k < QT; k++) this.t[q * QT + k] = aff![k]!;
      }
    }
    return q;
  }
}

/** Vanilla FaceInfo vertex corners per direction (0 = min, 1 = max), counter-clockwise from outside. */
const FACE_CORNERS: readonly number[][] = [
  [0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 1],
  [0, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0],
  [1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0],
  [0, 1, 1, 0, 0, 1, 1, 0, 1, 1, 1, 1],
  [0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1],
  [1, 1, 1, 1, 0, 1, 1, 0, 0, 1, 1, 0],
];

/** Unit-cube face positions + default full UV (u right, v down) matching vanilla `defaultFaceUV`. */
export function unitFace(dir: number): { pos: number[]; uv: number[] } {
  const c = FACE_CORNERS[dir]!;
  const pos = c.slice();
  const uv: number[] = [];
  for (let v = 0; v < 4; v++) {
    const x = c[v * 3]!;
    const y = c[v * 3 + 1]!;
    const z = c[v * 3 + 2]!;
    let u = 0;
    let w = 0;
    switch (dir) {
      case 0: u = x; w = 1 - z; break;
      case 1: u = x; w = z; break;
      case 2: u = 1 - x; w = 1 - y; break;
      case 3: u = x; w = 1 - y; break;
      case 4: u = z; w = 1 - y; break;
      default: u = 1 - z; w = 1 - y; break;
    }
    uv.push(u, w);
  }
  return { pos, uv };
}
