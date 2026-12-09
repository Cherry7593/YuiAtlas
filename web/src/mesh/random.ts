/**
 * Vanilla variant selection: `Mth.getSeed(pos)` + `LegacyRandomSource` (java.util.Random LCG) +
 * `WeightedList.getRandom` / `MultiPartModel.collectParts`, so weighted `variants` pick the same model
 * as the client at every block position.
 */
import type { Weighted } from '../resources/baked';

/** `Mth.getSeed(x, y, z)` as a signed 64-bit BigInt. */
export function positionSeed(x: number, y: number, z: number): bigint {
  const xi = BigInt(Math.imul(x, 3129871));
  let l = xi ^ (BigInt(z | 0) * 116129781n) ^ BigInt(y | 0);
  l = BigInt.asIntN(64, l * l * 42317861n + l * 11n);
  return l >> 16n;
}

const TWO24 = 16777216;
const M_HI = 0x5de;
const M_LO = 0xece66d;

/** java.util.Random / LegacyRandomSource with 48-bit state held in two 24-bit halves. */
export class LegacyRandom {
  private hi = 0;
  private lo = 0;

  setSeed(seed: bigint): void {
    const s = (BigInt.asUintN(64, seed) ^ 0x5deece66dn) & 0xffffffffffffn;
    this.hi = Number(s >> 24n);
    this.lo = Number(s & 0xffffffn);
  }

  /** Returns the 48-bit state as BigInt (tests). */
  get state(): bigint {
    return (BigInt(this.hi) << 24n) | BigInt(this.lo);
  }

  next(bits: number): number {
    if (!Number.isInteger(bits) || bits < 1 || bits > 32) throw new RangeError('bits must be in 1..32');
    const p0 = this.lo * M_LO + 11;
    const lo = p0 % TWO24;
    const carry = Math.floor(p0 / TWO24);
    const p1 = this.hi * M_LO + this.lo * M_HI + carry;
    this.hi = p1 % TWO24;
    this.lo = lo;
    // seed >>> (48 - bits)
    const v = bits <= 24
      ? Math.floor(this.hi / 2 ** (24 - bits))
      : this.hi * 2 ** (bits - 24) + Math.floor(this.lo / 2 ** (48 - bits));
    return bits === 32 ? v | 0 : v;
  }

  nextInt(bound: number): number {
    if (!Number.isInteger(bound) || bound < 1 || bound > 0x7fffffff) throw new RangeError('bound must be a positive Java int');
    if ((bound & -bound) === bound) {
      // (int)((long)bound * next(31) >> 31)
      return Math.floor((bound * this.next(31)) / 2147483648);
    }
    for (;;) {
      const r = this.next(31);
      const m = r % bound;
      if (r - m + (bound - 1) <= 2147483647) return m;
    }
  }

  nextLong(): bigint {
    const a = this.next(32);
    const b = this.next(32);
    return BigInt.asIntN(64, (BigInt(a) << 32n) + BigInt(b));
  }
}

export function pickWeighted(list: Weighted, random: LegacyRandom): number {
  if (list.quads.length <= 1) return 0;
  const total = list.total;
  if (!Number.isSafeInteger(total) || total < 1) throw new RangeError('invalid total weight');
  let i: number;
  if (total <= 0x7fffffff) {
    i = random.nextInt(total);
  } else {
    // Baked packs can sum past Java's int range. Use an unbiased wider draw.
    const range = 2 ** 53;
    const limit = range - (range % total);
    let r: number;
    do r = random.next(26) * 2 ** 27 + random.next(27); while (r >= limit);
    i = r % total;
  }
  for (let k = 0; k < list.weights.length; k++) {
    i -= list.weights[k]!;
    if (i < 0) return k;
  }
  return list.weights.length - 1;
}

export function needsRandom(alts: Weighted | null, parts: Weighted[] | null): boolean {
  if (alts) return alts.quads.length > 1;
  if (parts) return parts.some((p) => p.quads.length > 1);
  return false;
}

/**
 * Collects quad indices of the chosen variant(s) for a block at a world position, matching
 * `WeightedVariants` / `MultiPartModel.collectParts` random consumption.
 */
export function chooseQuads(
  alts: Weighted | null,
  parts: Weighted[] | null,
  x: number,
  y: number,
  z: number,
  random: LegacyRandom,
  out: number[],
): void {
  out.length = 0;
  if (alts) {
    let k = 0;
    if (alts.quads.length > 1) {
      random.setSeed(positionSeed(x, y, z));
      k = pickWeighted(alts, random);
    }
    for (const q of alts.quads[k]!) out.push(q);
    return;
  }
  if (!parts) return;
  if (!needsRandom(null, parts)) {
    for (const p of parts) for (const q of p.quads[0]!) out.push(q);
    return;
  }
  random.setSeed(positionSeed(x, y, z));
  const seed = random.nextLong();
  for (const p of parts) {
    random.setSeed(seed);
    const k = pickWeighted(p, random);
    for (const q of p.quads[k]!) out.push(q);
  }
}
