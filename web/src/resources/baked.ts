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
export const OPPOSITE = [1, 0, 3, 2, 5, 4] as const;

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

/** Per quad: 12 positions + 8 uvs. */
export const QF = 20;
/** Per quad ints: layerTex, dir, cull, tintIndex, tintKind, tintRgb, renderLayer, shade, emission, ao. */
export const QI = 10;
export const QI_TEX = 0;
export const QI_DIR = 1;
export const QI_CULL = 2;
export const QI_TINT_INDEX = 3;
export const QI_TINT_KIND = 4;
export const QI_TINT_RGB = 5;
export const QI_LAYER = 6;
export const QI_SHADE = 7;
export const QI_EMISSION = 8;
export const QI_AO = 9;
/** Per quad tile affine (A.uv, B.uv, C.uv) in 1/32 sprite units; only valid when `quadTileable`. */
export const QT = 6;
export const TILE_SCALE = 32;
/** Shared tile affine ids (identical in every table): fluid / LOD tops, fluid sides, then the six default unit faces. */
export const AFFINE_TOP = 0;
export const AFFINE_SIDE = 1;
/** The compact vertex format stores the affine id in 10 bits. */
export const MAX_AFFINES = 1024;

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

const SELF_CULL = /^minecraft:(glass|tinted_glass|[a-z_]+_stained_glass|ice|frosted_ice|slime_block|honey_block|water|lava)$/;

export function blockIdOf(state: string): string {
  const i = state.indexOf('[');
  return i < 0 ? state : state.slice(0, i);
}

export function propertyOf(state: string, key: string): string | undefined {
  const i = state.indexOf('[');
  if (i < 0) return undefined;
  for (const kv of state.slice(i + 1, -1).split(',')) {
    const eq = kv.indexOf('=');
    if (kv.slice(0, eq) === key) return kv.slice(eq + 1);
  }
  return undefined;
}

/** Texture ids that become array layers (colormaps are sampled on the CPU instead). */
export function textureLayerIds(json: BakedJson | null): string[] {
  const ids = json ? Object.keys(json.textures).filter((k) => !COLORMAP_IDS.includes(k)).sort() : [];
  return ['yuiatlas:white', ...ids];
}

/**
 * Shares identical variant lists, multipart tables and block ids between block states while a resource pack
 * compiles. Vanilla has ~30 000 states over a few thousand distinct models (waterlogged, powered, distance,
 * note ... variants render alike): one shared, read-only `Weighted` per distinct list keeps the block table —
 * and its structured clone in every mesh worker, which preserves shared references — several times smaller.
 */
export class BlockInterner {
  private readonly lists = new Map<string, Weighted>();
  private readonly tables = new Map<string, Weighted[]>();
  private readonly ids = new Map<string, string>();

  list(list: [number, number[]][] | undefined): Weighted {
    const key = JSON.stringify(list ?? null);
    let w = this.lists.get(key);
    if (!w) this.lists.set(key, w = weighted(list));
    return w;
  }

  parts(parts: [number, number[]][][]): Weighted[] {
    const key = JSON.stringify(parts);
    let t = this.tables.get(key);
    if (!t) this.tables.set(key, t = parts.map((p) => this.list(p)));
    return t;
  }

  id(id: string): string {
    const known = this.ids.get(id);
    if (known !== undefined) return known;
    this.ids.set(id, id);
    return id;
  }
}

function weighted(list: [number, number[]][] | undefined): Weighted {
  const weights: number[] = [];
  const quads: number[][] = [];
  let total = 0;
  for (const [w, q] of list ?? []) {
    const weight = Math.max(1, Math.floor(w));
    weights.push(weight);
    quads.push(q.slice());
    total += weight;
  }
  if (weights.length === 0) {
    weights.push(1);
    quads.push([]);
    total = 1;
  }
  return { weights, total, quads };
}

const TANGENTS = [[2, 1], [0, 2], [0, 1]] as const;
/** Shared in-plane (s, t) axes indexed by the face normal axis. */
export function tangentAxes(dir: number): readonly [number, number] {
  return TANGENTS[DIR_AXIS[dir]!];
}

/** True if the quad is a full unit face on the block boundary of its direction. */
function fullFace(f: Float32Array, base: number, dir: number): boolean {
  const axis = DIR_AXIS[dir as 0]!;
  const plane = DIR_POSITIVE[dir as 0] ? 1 : 0;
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
  add(pos: ArrayLike<number>, uv: ArrayLike<number>, ints: ArrayLike<number>): number {
    if (this.count >= this.tileable.length) this.grow();
    const q = this.count++;
    const fb = q * QF;
    for (let k = 0; k < 12; k++) this.f[fb + k] = pos[k]!;
    for (let k = 0; k < 8; k++) this.f[fb + 12 + k] = uv[k]!;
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
export const FACE_CORNERS: readonly number[][] = [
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

/** Built-in flat colour + classification used without baked resources (or for unknown states). */
export interface FallbackStyle {
  track: Track;
  opaque: boolean;
  fluid: Fluid;
  rgb: number;
  tint: TintKind;
  layer: Layer;
}

const PLANTS =
  /(^|_)(grass|fern|flower|tulip|poppy|dandelion|orchid|allium|bluet|daisy|cornflower|lily_of_the_valley|rose|sapling|torch|rail|button|lever|sign|carpet|pressure_plate|vine|vines|kelp|seagrass|bush|roots|sprouts|pickle|lichen|petals|wildflowers|dead_bush|sugar_cane|wheat|carrots|potatoes|beetroots|stem|cobweb|tripwire|redstone_wire|ladder|banner|head|skull|frame|lantern|chain|candle|leaf_litter|firefly_bush|cactus_flower|eyeblossom|spore_blossom|hanging_roots|dripleaf|azalea$|mushroom$|fungus$|coral$|coral_fan$|wall_fan$|snow$)/;

export function fallbackStyle(state: string): FallbackStyle {
  const id = blockIdOf(state).replace(/^[^:]*:/, '');
  const S = (rgb: number, extra: Partial<FallbackStyle> = {}): FallbackStyle => ({
    track: Track.CUBE,
    opaque: true,
    fluid: Fluid.NONE,
    rgb,
    tint: TintKind.CONSTANT,
    layer: Layer.SOLID,
    ...extra,
  });
  if (/^(air|cave_air|void_air|bubble_column)$/.test(id)) return S(0, { track: Track.AIR, opaque: false });
  if (id === 'water') return S(0x3f76e4, { track: Track.FLUID, opaque: false, fluid: Fluid.WATER, tint: TintKind.WATER, layer: Layer.TRANSLUCENT });
  if (id === 'lava') return S(0xd96415, { track: Track.FLUID, opaque: false, fluid: Fluid.LAVA });
  if (id === 'barrier' || id === 'light' || id === 'structure_void') return S(0, { track: Track.INVISIBLE, opaque: false });
  if (PLANTS.test(id) && !/_block$/.test(id)) return S(0, { track: Track.INVISIBLE, opaque: false });
  if (id === 'grass_block') return S(0xffffff, { tint: TintKind.GRASS });
  if (/leaves$/.test(id)) return S(0xffffff, { tint: TintKind.FOLIAGE, opaque: false, layer: Layer.SOLID });
  const table: [RegExp, number][] = [
    [/snow|powder_snow/, 0xf4fbfb],
    [/packed_ice|blue_ice/, 0x8cb4fc],
    [/ice/, 0x9fc0f5],
    [/sandstone|^sand$|suspicious_sand/, 0xdbcf9f],
    [/red_sand/, 0xbe6621],
    [/gravel/, 0x857f7d],
    [/dirt|mud|rooted|farmland|path/, 0x8b6545],
    [/podzol/, 0x5b3f1d],
    [/mycelium/, 0x6f6265],
    [/clay/, 0xa0a6b3],
    [/deepslate/, 0x4d4d50],
    [/tuff/, 0x6c6d66],
    [/calcite|diorite|quartz/, 0xe0ddd5],
    [/andesite/, 0x888889],
    [/granite/, 0x9a6c5a],
    [/stone|cobble|ore/, 0x7d7d7d],
    [/log|wood|stem|hyphae/, 0x6b5232],
    [/planks|bookshelf|crafting|barrel|chest/, 0xa2834f],
    [/terracotta/, 0x985e43],
    [/netherrack|nylium/, 0x6e3533],
    [/basalt|blackstone/, 0x3a383e],
    [/soul/, 0x4f3b2f],
    [/end_stone|purpur/, 0xdbde9e],
    [/obsidian/, 0x14121d],
    [/glass/, 0xc0d8dc],
    [/moss/, 0x597a30],
    [/magma/, 0x8d3f1a],
    [/glowstone|lantern|shroomlight/, 0xe8c070],
    [/bedrock/, 0x555555],
    [/wool|concrete/, 0xd8d8d8],
    [/brick/, 0x8f5a4a],
    [/prismarine/, 0x5aa595],
  ];
  for (const [re, rgb] of table) if (re.test(id)) return S(rgb, { opaque: !/glass|ice$/.test(id) || /packed|blue/.test(id) });
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  const g = 0x70 + ((h >>> 8) & 0x3f);
  return S((g << 16) | (g << 8) | (g - 8));
}

/** Compiles baked JSON into worker tables. `json` null → resource-less flat-colour preview. */
export function compileResources(json: BakedJson | null, colormaps: Colormaps = {}): CompiledResources {
  const layerIds = textureLayerIds(json);
  const layerOf = new Map<string, number>();
  layerIds.forEach((id, i) => layerOf.set(id, i));
  const table = QuadTable.empty(Math.max(64, json?.quads.length ?? 0));
  if (json) {
    for (const q of json.quads) {
      const pos = q.slice(0, 12) as number[];
      const uv = q.slice(12, 20) as number[];
      const tex = String(q[20]);
      table.add(pos, uv, [
        layerOf.get(tex) ?? WHITE_LAYER,
        Number(q[21]),
        Number(q[22]),
        Number(q[23]),
        Number(q[24]),
        Number(q[25]),
        Number(q[26]),
        Number(q[27]),
        Number(q[28]),
        Number(q[29]),
      ]);
    }
  }
  const blockNames: string[] = [];
  const blocks: CompiledBlock[] = [];
  if (json) {
    const interner = new BlockInterner();
    for (const [name, b] of Object.entries(json.blocks)) {
      blockNames.push(name);
      blocks.push(compileBlock(name, b, table, interner));
    }
  }
  const fluid = (id: string) => layerOf.get(id) ?? WHITE_LAYER;
  return {
    hasResources: !!json && Object.keys(json.blocks).length > 0,
    quadF: table.f,
    quadI: table.i,
    quadT: table.t,
    quadTileable: table.tileable,
    quadAffine: table.affine,
    affines: table.affines.flat(),
    quadCount: table.count,
    blockNames,
    blocks,
    layerIds,
    layerAvg: new Uint32Array(layerIds.length).fill(0xffffff),
    fluids: {
      waterStill: fluid('minecraft:block/water_still'),
      waterFlow: fluid('minecraft:block/water_flow'),
      lavaStill: fluid('minecraft:block/lava_still'),
      lavaFlow: fluid('minecraft:block/lava_flow'),
    },
    colormaps,
  };
}

function trackOf(t: string): Track {
  const i = (TRACK_NAMES as readonly string[]).indexOf(t);
  return i < 0 ? Track.CUSTOM : (i as Track);
}

function pickLodQuad(table: QuadTable, quads: number[], prefer: number): number {
  let any = -1;
  for (const q of quads) {
    const dir = table.i[q * QI + QI_DIR]!;
    if (dir === prefer) return q;
    if (any < 0) any = q;
  }
  return any;
}

export function compileBlock(name: string, b: BakedBlockJson, table: QuadTable, interner?: BlockInterner): CompiledBlock {
  const id = interner ? interner.id(blockIdOf(b.state)) : blockIdOf(b.state);
  const bubble = id === 'minecraft:bubble_column';
  // bubble_column is rendered as air; packed/blue ice are fully opaque cubes whatever the bake says.
  const track = bubble ? Track.AIR : trackOf(b.t);
  const fluid = !bubble && b.fl === 'water' ? Fluid.WATER : !bubble && b.fl === 'lava' ? Fluid.LAVA : Fluid.NONE;
  const alts = b.m ? null : interner ? interner.list(b.a) : weighted(b.a);
  const parts = b.m ? (interner ? interner.parts(b.m) : b.m.map((p) => weighted(p))) : null;
  const primary = alts ? alts.quads[0]! : parts!.flatMap((p) => p.quads[0]!);
  const lodTop = pickLodQuad(table, primary, Dir.UP);
  const lodSide = pickLodQuad(table, primary, Dir.NORTH);
  const levelProp = propertyOf(b.state, 'level') ?? propertyOf(name, 'level');
  const opaque = !bubble && (b.o === 1 || (track === Track.CUBE && (id === 'minecraft:packed_ice' || id === 'minecraft:blue_ice')));
  let lodFlat = track !== Track.CUBE;
  if (lodTop >= 0 && table.i[lodTop * QI + QI_LAYER] !== Layer.SOLID) lodFlat = true;
  if (track === Track.CUBE && opaque) lodFlat = false;
  return {
    // The JSON key and the state are normally the same text: keep one string for both.
    state: b.state === name ? name : b.state,
    blockId: id,
    track,
    opaque,
    fluid,
    level: track === Track.FLUID && levelProp ? Number(levelProp) || 0 : 0,
    alts,
    parts,
    selfCull: SELF_CULL.test(id),
    lodTop,
    lodSide,
    lodFlat,
    synthetic: false,
  };
}

/** Builds a synthetic flat-colour block (6 unit faces on the white layer) for unknown states. */
export function syntheticBlock(state: string, table: QuadTable): CompiledBlock {
  const s = fallbackStyle(state);
  const fluidLevel = Number(propertyOf(state, 'level') ?? 0) || 0;
  const quads: number[] = [];
  if (s.track === Track.CUBE) {
    for (let d = 0; d < 6; d++) {
      const f = unitFace(d);
      quads.push(table.add(f.pos, f.uv, [WHITE_LAYER, d, d, s.tint === TintKind.CONSTANT ? -1 : 0, s.tint, s.rgb, s.layer, -1, 0, 1]));
    }
  }
  return {
    state,
    blockId: blockIdOf(state),
    track: s.track,
    opaque: s.opaque && s.track === Track.CUBE,
    fluid: s.fluid,
    level: s.track === Track.FLUID ? fluidLevel : 0,
    alts: { weights: [1], total: 1, quads: [quads] },
    parts: null,
    selfCull: SELF_CULL.test(blockIdOf(state)),
    lodTop: quads.length ? quads[Dir.UP]! : -1,
    lodSide: quads.length ? quads[Dir.NORTH]! : -1,
    lodFlat: false,
    synthetic: true,
  };
}
