import { tangentAxes, type CompiledBlock } from '../resources/baked';

/** One sampler per mesh. Reuse the caller's corner arrays for both greedy faces and model quads. */
export function cornerSampler(
  cellLight: (x: number, y: number, z: number, own?: number) => number,
  blockAt: (x: number, y: number, z: number) => CompiledBlock | undefined,
  cSky: number[], cBlk: number[], cAo: number[],
) {
  const occludes = (x: number, y: number, z: number): number => blockAt(x, y, z)?.opaque ? 1 : 0;
  /**
   * Fills cSky/cBlk (0..255) and cAo (0..3) for the 4 rect corners of a unit face whose front cell is
   * (fx,fy,fz). Corner order: 0=(s0,t0) 1=(s1,t0) 2=(s1,t1) 3=(s0,t1).
   */
  return (fx: number, fy: number, fz: number, dir: number, useAo: boolean, fallback?: number): void => {
    const [sa, ta] = tangentAxes(dir);
    const center = cellLight(fx, fy, fz, fallback);
    const s0 = center >> 4;
    const b0 = center & 15;
    for (let c = 0; c < 4; c++) {
      const ds = c === 1 || c === 2 ? 1 : -1;
      const dt = c === 2 || c === 3 ? 1 : -1;
      const p1 = [fx, fy, fz];
      const p2 = [fx, fy, fz];
      const p3 = [fx, fy, fz];
      p1[sa]! += ds;
      p2[ta]! += dt;
      p3[sa]! += ds;
      p3[ta]! += dt;
      const o1 = occludes(p1[0]!, p1[1]!, p1[2]!);
      const o2 = occludes(p2[0]!, p2[1]!, p2[2]!);
      const o3 = o1 && o2 ? 1 : occludes(p3[0]!, p3[1]!, p3[2]!);
      cAo[c] = useAo ? (o1 && o2 ? 0 : 3 - (o1 + o2 + o3)) : 3;
      let ss = s0;
      let bs = b0;
      let cnt = 1;
      for (const [p, blocked] of [[p1, o1], [p2, o2], [p3, o3]] as const) {
        if (blocked) continue;
        const l = cellLight(p[0]!, p[1]!, p[2]!, fallback);
        ss += l >> 4;
        bs += l & 15;
        cnt++;
      }
      cSky[c] = Math.round((ss / cnt) * 17);
      cBlk[c] = Math.round((bs / cnt) * 17);
    }
  };
}
