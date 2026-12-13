import type { CellStyle } from './lodStyles';

/** Minimum height drop on both sides to classify a narrow linear ridge as a floating bridge/railway in LOD1..4. */
const BRIDGE_DROP_MIN = 10;
/** Opposite-side base elevation tolerance (blocks) so hillside cliffs never trigger bridge floating. */
const BRIDGE_BASE_TOL = 8;
/** Max per-step elevation change along a continuous bridge deck / ramp. */
const BRIDGE_DECK_TOL = 5;

/**
 * Identifies narrow elevated linear spans (e.g. floating railways / viaducts / bridges) in an LOD1..4
 * heightmap grid so they render as thin floating decks above continuous ground/water instead of solid
 * curtain walls reaching down to the ground. Wide buildings and isolated towers/pillars stay grounded.
 *
 * Returns a per-cell index into `styles` of the lower ground/water neighbour to infill underneath, or -1.
 */
export function detectFloatingSpans(w: number, step: number, styles: readonly CellStyle[]): Int32Array {
  const baseOf = new Int32Array(w * w).fill(-1);
  const maxWidth = Math.max(1, Math.ceil(6 / step));
  const minLen = step >= 8 ? 3 : 4;
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]] as const;

  const crossBase = (gx: number, gz: number, top: number, dx: number, dz: number): number => {
    let neg = 0;
    while (neg < maxWidth) {
      const nx = gx - dx * (neg + 1), nz = gz - dz * (neg + 1);
      if (nx < 0 || nx >= w || nz < 0 || nz >= w) return -1;
      const st = styles[nz * w + nx]!;
      if (st.empty) return -1;
      if (Math.abs(st.top - top) > BRIDGE_DECK_TOL) break;
      neg++;
    }
    const ax = gx - dx * (neg + 1), az = gz - dz * (neg + 1);
    if (ax < 0 || ax >= w || az < 0 || az >= w) return -1;
    const sa = styles[az * w + ax]!;
    if (sa.empty || top - sa.top < BRIDGE_DROP_MIN) return -1;

    let pos = 0;
    while (1 + neg + pos < maxWidth) {
      const nx = gx + dx * (pos + 1), nz = gz + dz * (pos + 1);
      if (nx < 0 || nx >= w || nz < 0 || nz >= w) return -1;
      const st = styles[nz * w + nx]!;
      if (st.empty) return -1;
      if (Math.abs(st.top - top) > BRIDGE_DECK_TOL) break;
      pos++;
    }
    if (1 + neg + pos > maxWidth) return -1;
    const bx = gx + dx * (pos + 1), bz = gz + dz * (pos + 1);
    if (bx < 0 || bx >= w || bz < 0 || bz >= w) return -1;
    const sb = styles[bz * w + bx]!;
    if (sb.empty || top - sb.top < BRIDGE_DROP_MIN) return -1;
    if (Math.abs(sa.top - sb.top) > BRIDGE_BASE_TOL) return -1;
    return sa.top <= sb.top ? az * w + ax : bz * w + bx;
  };

  const isElongated = (gx: number, gz: number, top: number, baseTop: number): boolean => {
    const floorMin = baseTop + BRIDGE_DROP_MIN;
    for (const [dx, dz] of dirs) {
      let count = 1;
      for (const sign of [-1, 1] as const) {
        let prev = top;
        for (let k = 1; k < minLen && count < minLen; k++) {
          const nx = gx + dx * sign * k, nz = gz + dz * sign * k;
          if (nx < 0 || nx >= w || nz < 0 || nz >= w) break;
          const st = styles[nz * w + nx]!;
          if (st.empty || st.top < floorMin || Math.abs(st.top - prev) > BRIDGE_DECK_TOL) break;
          prev = st.top;
          count++;
        }
      }
      if (count >= minLen) return true;
    }
    return false;
  };

  for (let gz = 0; gz < w; gz++) {
    for (let gx = 0; gx < w; gx++) {
      const i = gz * w + gx;
      const st = styles[i]!;
      if (st.empty) continue;
      let base = crossBase(gx, gz, st.top, 1, 0);
      if (base < 0) base = crossBase(gx, gz, st.top, 0, 1);
      if (base >= 0 && isElongated(gx, gz, st.top, styles[base]!.top)) {
        baseOf[i] = base;
      }
    }
  }
  return baseOf;
}
