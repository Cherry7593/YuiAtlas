import { tangentAxes } from '../resources/baked';

/** Sample each of the four edge cells once: adjacent corners share their light and occlusion. */
export function cornerSampler(
  cellLight: (x: number, y: number, z: number, own: number | undefined, checkOpaque: boolean) => number,
  cSky: number[], cBlk: number[], cAo: number[],
) {
  const p = [0, 0, 0];
  const sample = (fallback?: number) => cellLight(p[0]!, p[1]!, p[2]!, fallback, true);
  // Corner order: (s0,t0) (s1,t0) (s1,t1) (s0,t1). -1 denotes a blocked sample, never darkness.
  return (fx: number, fy: number, fz: number, dir: number, useAo: boolean, fallback?: number): void => {
    const [sa, ta] = tangentAxes(dir);
    const center = cellLight(fx, fy, fz, fallback, false);
    p[0] = fx; p[1] = fy; p[2] = fz;
    const s = p[sa]!, t = p[ta]!;
    p[sa] = s - 1;
    const left = sample(fallback);
    p[sa] = s + 1;
    const right = sample(fallback);
    p[sa] = s;
    p[ta] = t - 1;
    const bottom = sample(fallback);
    p[ta] = t + 1;
    const top = sample(fallback);
    for (let c = 0; c < 4; c++) {
      const hiS = c === 1 || c === 2, hiT = c >= 2;
      const a = hiS ? right : left, b = hiT ? top : bottom;
      p[sa] = hiS ? s + 1 : s - 1;
      p[ta] = hiT ? t + 1 : t - 1;
      const diagonal = a < 0 && b < 0 ? -1 : sample(fallback);
      let sky = center >> 4, block = center & 15, count = 1;
      if (a >= 0) { sky += a >> 4; block += a & 15; count++; }
      if (b >= 0) { sky += b >> 4; block += b & 15; count++; }
      if (diagonal >= 0) { sky += diagonal >> 4; block += diagonal & 15; count++; }
      cAo[c] = useAo ? count - 1 : 3;
      cSky[c] = Math.round((sky / count) * 17);
      cBlk[c] = Math.round((block / count) * 17);
    }
  };
}
