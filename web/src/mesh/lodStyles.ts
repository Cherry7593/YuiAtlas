import { AFFINE_SIDE, AFFINE_TOP, Fluid, QI, QI_EMISSION, QI_TEX, QI_TINT_KIND, QI_TINT_RGB, Track, WHITE_LAYER } from '../resources/baked';
import type { LodUnderlay } from '../vmap/format';
import { LAVA_RGB, tintColor } from './surface';
import type { MeshResources, PaletteMapping } from './palette';
import { FLAG_EMISSIVE, FLAG_OPAQUE, FLAG_TILE, FLAG_WATER } from './vertex';

function multiply(a: number, b: number): number {
  const r = Math.round((((a >> 16) & 255) * ((b >> 16) & 255)) / 255);
  const g = Math.round((((a >> 8) & 255) * ((b >> 8) & 255)) / 255);
  const bl = Math.round(((a & 255) * (b & 255)) / 255);
  return (r << 16) | (g << 8) | bl;
}

export interface CellStyle {
  empty: boolean;
  top: number;
  topLayer: number;
  topRgb: number;
  /** Interned tile affine id of the top texture, -1 = flat colour. */
  topAffine: number;
  sideLayer: number;
  sideTint: number;
  /** Interned tile affine id of the side texture for LOD1–2 step walls, -1 = flat colour. */
  sideAffine: number;
  sideRgb: number;
  flags: number;
  emission: number;
}

/** Visual style of one far-field cell (state + biome + height), shared by superchunk and macro meshes. */
export function cellStyle(state: number, biomeId: number, h: number, pal: PaletteMapping, res: MeshResources): CellStyle {
  const Q = res.quads;
  const qi = Q.i;
  const b = pal.blocks[state]!;
  const biome = pal.biomes[biomeId];
  const st: CellStyle = { empty: false, top: h + 1, topLayer: WHITE_LAYER, topRgb: 0x808080, topAffine: -1, sideLayer: WHITE_LAYER, sideTint: 0xffffff, sideAffine: -1, sideRgb: 0x707070, flags: 0, emission: 0 };
  if (b.track === Track.AIR && b.fluid === Fluid.NONE) {
    st.empty = true;
    return st;
  }
  if (b.track === Track.INVISIBLE && b.fluid === Fluid.NONE) {
    // Fluid-free invisible state (baked or resource-less): LOD0 draws nothing, so baked ones stay empty here too.
    // Resource-less barriers/lights draw nothing; plants read as low green ground cover.
    if (!b.synthetic || /^minecraft:(barrier|light|structure_void)\b/.test(b.state)) {
      st.empty = true;
      return st;
    }
    st.top = h;
    st.topRgb = 0x6b8f3f;
    st.sideRgb = 0x5a7a35;
    st.flags = FLAG_OPAQUE;
    return st;
  }
  if (b.track === Track.FLUID || (b.fluid !== Fluid.NONE && b.track !== Track.CUBE)) {
    const water = b.fluid === Fluid.WATER;
    st.top = h + (b.track === Track.FLUID ? 0.875 : 1);
    st.topLayer = water ? res.fluids.waterStill : res.fluids.lavaStill;
    // Resource-less lava samples the white layer, so give it its own orange instead of white.
    st.topRgb = water ? tintColor(4, 0, biome) : st.topLayer === WHITE_LAYER ? LAVA_RGB : 0xffffff;
    st.topAffine = AFFINE_TOP;
    st.sideRgb = water ? multiply(res.layerAvg[st.topLayer] ?? 0xffffff, st.topRgb) : LAVA_RGB;
    st.flags = FLAG_TILE | FLAG_OPAQUE | (water ? FLAG_WATER : FLAG_EMISSIVE);
    st.emission = water ? 0 : 15;
    return st;
  }
  if (b.track === Track.CUSTOM && !b.opaque) st.top = h + 0.5;
  const top = b.lodTop;
  const side = b.lodSide >= 0 ? b.lodSide : top;
  if (top >= 0) {
    st.emission = qi[top * QI + QI_EMISSION]!;
    const tex = qi[top * QI + QI_TEX]!;
    const tint = tintColor(qi[top * QI + QI_TINT_KIND]!, qi[top * QI + QI_TINT_RGB]!, biome);
    if (!b.lodFlat && Q.tileable[top]) {
      st.topLayer = tex;
      st.topRgb = tint;
      st.topAffine = Q.affine[top]!;
      st.flags = FLAG_TILE;
    } else {
      st.topRgb = multiply(res.layerAvg[tex] ?? 0xffffff, tint);
      st.flags = FLAG_OPAQUE;
    }
  }
  if (st.emission > 0) st.flags |= FLAG_EMISSIVE;
  if (side >= 0) {
    const tex = qi[side * QI + QI_TEX]!;
    const tint = tintColor(qi[side * QI + QI_TINT_KIND]!, qi[side * QI + QI_TINT_RGB]!, biome);
    st.sideRgb = multiply(res.layerAvg[tex] ?? 0xffffff, tint);
    if (!b.lodFlat && Q.tileable[side]) {
      st.sideLayer = tex;
      st.sideTint = tint;
      st.sideAffine = AFFINE_SIDE;
    }
  } else st.sideRgb = st.topRgb;
  return st;
}

export const EMPTY_STYLE: CellStyle = { empty: true, top: 0, topLayer: WHITE_LAYER, topRgb: 0, topAffine: -1, sideLayer: WHITE_LAYER, sideTint: 0xffffff, sideAffine: -1, sideRgb: 0, flags: 0, emission: 0 };

/** Floating cell: a deck spanning `[deck, style.top]` above an optional real ground / sea surface. */
export interface Underlay {
  deck: number;
  /** Null when the ground block renders nothing (barrier, structure void, ...). */
  ground: CellStyle | null;
  groundLight: number;
}

function underlayOf(u: LodUnderlay, pal: PaletteMapping, res: MeshResources): Underlay {
  const ground = cellStyle(u.groundState, u.groundBiome, u.groundY, pal, res);
  return { deck: u.deckBottom, ground: ground.empty ? null : ground, groundLight: u.groundLight };
}

/**
 * Attaches underlay record `u` to field cell `at`. A deck that renders nothing (barrier, structure void, ...)
 * must not hide the real ground beneath it: the visible ground then becomes the cell's ordinary surface.
 */
export function applyUnderlay(
  u: LodUnderlay, at: number, styles: CellStyle[], lights: Uint8Array, under: (Underlay | undefined)[],
  pal: PaletteMapping, res: MeshResources,
): void {
  const ul = underlayOf(u, pal, res);
  if (!styles[at]!.empty) under[at] = ul;
  else if (ul.ground) {
    styles[at] = ul.ground;
    lights[at] = u.groundLight;
  }
}
