import type { CellStyle, Underlay } from './lodStyles';

/**
 * Largest merged far-field region (blocks per side): one superchunk footprint. The packed tile (s, t) of a quad
 * spans at most 127.9 blocks, and aligned 64-block regions never straddle a superchunk.
 */
export const MERGE_BLOCKS = 64;

export const UNSHADED = 0xffffffff;
const topAoCurve = [255, 222, 196, 176];

export function groundedTopAo(
  w: number, lod: number, styles: readonly CellStyle[], under: readonly (Underlay | undefined)[], cornerAo: number[],
): Uint32Array {
  const computeTopAo = (gx: number, gz: number, top: number): readonly number[] => {
    const higher = (x: number, z: number): number => {
      if (x < 0 || x >= w || z < 0 || z >= w) return 0;
      const j = z * w + x;
      const nb = styles[j]!;
      if (nb.empty) return 0;
      const u = under[j];
      const h = u ? (u.ground ? u.ground.top : -Infinity) : nb.top;
      return h > top + 0.5 ? 1 : 0;
    };
    // Corner order for dir=1 (UP, tangents x,z): 0=(x0,z0) 1=(x1,z0) 2=(x1,z1) 3=(x0,z1)
    const xm = higher(gx - 1, gz), xp = higher(gx + 1, gz), zm = higher(gx, gz - 1), zp = higher(gx, gz + 1);
    cornerAo[0] = topAoCurve[xm + zm + (xm && zm ? 1 : higher(gx - 1, gz - 1))]!;
    cornerAo[1] = topAoCurve[xp + zm + (xp && zm ? 1 : higher(gx + 1, gz - 1))]!;
    cornerAo[2] = topAoCurve[xp + zp + (xp && zp ? 1 : higher(gx + 1, gz + 1))]!;
    cornerAo[3] = topAoCurve[xm + zp + (xm && zp ? 1 : higher(gx - 1, gz + 1))]!;
    return cornerAo;
  };
  // Packed corner AO of every grounded top; UNSHADED (all four corners 255) tops are the only ones that may merge.
  const topAo = new Uint32Array(w * w).fill(UNSHADED);
  if (lod <= 3) {
    for (let gz = 0; gz < w; gz++) {
      for (let gx = 0; gx < w; gx++) {
        const i = gz * w + gx;
        if (styles[i]!.empty || under[i]) continue;
        const ao = computeTopAo(gx, gz, styles[i]!.top);
        topAo[i] = (ao[0]! | (ao[1]! << 8) | (ao[2]! << 16) | (ao[3]! << 24)) >>> 0;
      }
    }
  }
  return topAo;
}

export function flatRegions(
  w: number, maxCells: number, mergeFlat: boolean, styles: readonly CellStyle[], lights: Uint8Array,
  under: readonly (Underlay | undefined)[], topAo: Uint32Array,
): Uint8Array {
  /** Same surface: two grounded cells that draw identical tops and identical walls. */
  const sameSurface = (i: number, j: number): boolean => {
    const a = styles[i]!, b = styles[j]!;
    return lights[i] === lights[j] && a.top === b.top && a.topLayer === b.topLayer && a.topRgb === b.topRgb &&
      a.topAffine === b.topAffine && a.flags === b.flags && a.emission === b.emission && a.sideLayer === b.sideLayer &&
      a.sideTint === b.sideTint && a.sideAffine === b.sideAffine && a.sideRgb === b.sideRgb;
  };
  /**
   * `regionLevel[cell]` = L > 0 when the cell belongs to a flat region: an aligned 2^L × 2^L block (quadtree inside
   * each superchunk footprint, at most `MERGE_BLOCKS` per side) whose cells all show the same unshaded surface.
   * A region draws as ONE surface instead of one quad per cell. Unlike a plain greedy merge it stays watertight:
   * a region edge is a single segment only where everything across it shares that exact segment (a region of
   * the same level, or the tile border and its skirt); elsewhere the edge keeps a vertex at every cell corner, so
   * no long edge ever runs past a neighbour's vertices (no T-junctions, hence no see-through pixels).
   */
  const regionLevel = new Uint8Array(w * w);
  const maxLevel = mergeFlat && maxCells >= 2 && (maxCells & (maxCells - 1)) === 0 && w % maxCells === 0 ? Math.log2(maxCells) : 0;
  if (maxLevel > 0) {
    let prev = new Uint8Array(w * w);
    for (let i = 0; i < w * w; i++) prev[i] = !styles[i]!.empty && !under[i] && topAo[i] === UNSHADED ? 1 : 0;
    const flat: Uint8Array[] = [prev];
    for (let k = 1; k <= maxLevel; k++) {
      const half = 1 << (k - 1), n = w >> k, pn = w >> (k - 1);
      const cur = new Uint8Array(n * n);
      for (let bz = 0; bz < n; bz++) {
        for (let bx = 0; bx < n; bx++) {
          const c = bz * 2 * pn + bx * 2;
          if (!(prev[c]! & prev[c + 1]! & prev[c + pn]! & prev[c + pn + 1]!)) continue;
          const o = (bz << k) * w + (bx << k);
          if (sameSurface(o, o + half) && sameSurface(o, o + half * w) && sameSurface(o, o + half * w + half)) cur[bz * n + bx] = 1;
        }
      }
      flat.push(prev = cur);
    }
    // Largest blocks first: a cell belongs to the biggest flat block around it.
    for (let k = maxLevel; k >= 1; k--) {
      const n = w >> k, size = 1 << k, f = flat[k]!;
      for (let bz = 0; bz < n; bz++) {
        for (let bx = 0; bx < n; bx++) {
          if (!f[bz * n + bx]) continue;
          const o = (bz << k) * w + (bx << k);
          if (regionLevel[o]) continue;
          for (let r = 0; r < size; r++) regionLevel.fill(k, o + r * w, o + r * w + size);
        }
      }
    }
  }
  return regionLevel;
}
