/**
 * `yuiatlas-baked-v1` (docs/http-api-v1.md §4.4) → compact, structured-clone friendly tables for the
 * mesh workers. Enum ordinals mirror `:core`:
 * Direction 0=DOWN 1=UP 2=NORTH 3=SOUTH 4=WEST 5=EAST · TintKind 0=NONE 1=GRASS 2=FOLIAGE 3=DRY_FOLIAGE 4=WATER 5=CONSTANT
 * RenderLayer 0=SOLID 1=CUTOUT 2=TRANSLUCENT · RenderTrack air|cube|custom|fluid|invisible · FluidKind water|lava
 */
import type { Colormaps } from './biomes';

export enum Dir {
  DOWN = 0,
  UP = 1,
  NORTH = 2,
  SOUTH = 3,
  WEST = 4,
  EAST = 5,
}
export const DIR_VEC: readonly (readonly [number, number, number])[] = [
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
  [-1, 0, 0],
  [1, 0, 0],
];
export const DIR_AXIS = [1, 1, 2, 2, 0, 0] as const;
export const DIR_POSITIVE = [false, true, false, true, false, true] as const;

export enum TintKind {
  NONE = 0,
  GRASS = 1,
  FOLIAGE = 2,
  DRY_FOLIAGE = 3,
  WATER = 4,
  CONSTANT = 5,
}

export enum Layer {
  SOLID = 0,
  CUTOUT = 1,
  TRANSLUCENT = 2,
}

export enum Track {
  AIR = 0,
  CUBE = 1,
  CUSTOM = 2,
  FLUID = 3,
  INVISIBLE = 4,
}

export enum Fluid {
  NONE = 0,
  WATER = 1,
  LAVA = 2,
}

export const TRACK_NAMES = ['air', 'cube', 'custom', 'fluid', 'invisible'] as const;

/**
 * One sprite (see `BakedResourcesJson.kt`). Indexed: `atlas` = [page, start, frames] into an index page's red
 * channel. `pal` = [offset, count] for indexed colour, or absent for channel deltas. Without `atlas`,
 * use the legacy `png` sheet (row-major frame grid).
 */
export interface BakedTextureJson {
  png?: number;
  atlas?: [page: number, start: number, frames: number];
  pal?: [offset: number, count: number];
  w: number;
  h: number;
  present: boolean;
  anim?: { order: number[]; times: number[]; interp: boolean };
}

/** Raw JSON shape. */
export interface BakedJson {
  format: string;
  pngs: string[];
  /** Index pages; `url` is attached by the client (api.ts), never sent by the server. */
  atlases?: { sha256: string; url?: string }[];
  /** All sprite palettes concatenated: base64 R,G,B per colour and base64 straight alpha per colour. */
  palette?: { rgb: string; a: string };
  textures: Record<string, BakedTextureJson>;
  quads: (number | string)[][];
  blocks: Record<string, BakedBlockJson>;
}

export interface BakedBlockJson {
  state: string;
  t: string;
  o?: number;
  fl?: string;
  u?: number;
  a?: [number, number[]][];
  m?: [number, number[]][][];
}

/** A weighted list of quad sets: `weights[i]` → `quads[i]`. */
export interface Weighted {
  weights: number[];
  total: number;
  quads: number[][];
}

export interface CompiledBlock {
  state: string;
  blockId: string;
  track: Track;
  opaque: boolean;
  fluid: Fluid;
  /** Fluid `level` property (0 = source); 0 for waterlogged. */
  level: number;
  /** Variants (single entry for plain blocks). Null for multipart. */
  alts: Weighted | null;
  /** Multipart: one weighted list per matched part. */
  parts: Weighted[] | null;
  /** Same-block neighbours cull each other (glass, ice, slime, honey ...). */
  selfCull: boolean;
  /** Quad used for LOD top / side colouring (-1 when none). */
  lodTop: number;
  lodSide: number;
  /** True when LOD should use the flat average colour instead of tiling the texture. */
  lodFlat: boolean;
  /** Placeholder (no baked data): flat colour block. */
  synthetic: boolean;
}

export interface FluidSprites {
  waterStill: number;
  waterFlow: number;
  lavaStill: number;
  lavaFlow: number;
}

export interface CompiledResources {
  hasResources: boolean;
  quadF: Float32Array;
  quadI: Int32Array;
  quadT: Int8Array;
  quadTileable: Uint8Array;
  /** Interned tile affine id per quad (-1 = not tileable). */
  quadAffine: Int16Array;
  /** Flat affine table (6 × int8 per id) shared with the renderer. */
  affines: Int8Array;
  quadCount: number;
  blockNames: string[];
  blocks: CompiledBlock[];
  /** Texture id per array layer (index 0 = built-in white). */
  layerIds: string[];
  /** Alpha-weighted average RGB per layer (`0xRRGGBB`), filled after texture decode. */
  layerAvg: Uint32Array;
  fluids: FluidSprites;
  colormaps: Colormaps;
}

export const WHITE_LAYER = 0;
export const COLORMAP_IDS = ['minecraft:colormap/grass', 'minecraft:colormap/foliage', 'minecraft:colormap/dry_foliage'];
