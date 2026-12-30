import {
  Dir, Fluid, Layer, TintKind, Track, TRACK_NAMES, WHITE_LAYER,
  type BakedBlockJson, type CompiledBlock, type Weighted,
} from './bakedTypes';
import { QI, QI_DIR, QI_LAYER, unitFace, type QuadTable } from './quads';

const SELF_CULL = /^minecraft:(glass|tinted_glass|[a-z_]+_stained_glass|ice|frosted_ice|slime_block|honey_block|water|lava)$/;

function blockIdOf(state: string): string {
  const i = state.indexOf('[');
  return i < 0 ? state : state.slice(0, i);
}

function propertyOf(state: string, key: string): string | undefined {
  const i = state.indexOf('[');
  if (i < 0) return undefined;
  for (const kv of state.slice(i + 1, -1).split(',')) {
    const eq = kv.indexOf('=');
    if (kv.slice(0, eq) === key) return kv.slice(eq + 1);
  }
  return undefined;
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
  // Parsing property strings is only needed for fluids, not every variant of every model.
  const levelProp = track === Track.FLUID ? propertyOf(b.state, 'level') ?? propertyOf(name, 'level') : undefined;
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
    level: levelProp ? Number(levelProp) || 0 : 0,
    alts,
    parts,
    selfCull: SELF_CULL.test(id),
    lodTop,
    lodSide,
    lodFlat,
    synthetic: false,
  };
}

/** Built-in flat colour + classification used without baked resources (or for unknown states). */
interface FallbackStyle {
  track: Track;
  opaque: boolean;
  fluid: Fluid;
  rgb: number;
  tint: TintKind;
  layer: Layer;
}

const PLANTS =
  /(^|_)(grass|fern|flower|tulip|poppy|dandelion|orchid|allium|bluet|daisy|cornflower|lily_of_the_valley|rose|sapling|torch|rail|button|lever|sign|carpet|pressure_plate|vine|vines|kelp|seagrass|bush|roots|sprouts|pickle|lichen|petals|wildflowers|dead_bush|sugar_cane|wheat|carrots|potatoes|beetroots|stem|cobweb|tripwire|redstone_wire|ladder|banner|head|skull|frame|lantern|chain|candle|leaf_litter|firefly_bush|cactus_flower|eyeblossom|spore_blossom|hanging_roots|dripleaf|azalea$|mushroom$|fungus$|coral$|coral_fan$|wall_fan$|snow$)/;

function fallbackStyle(state: string): FallbackStyle {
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

/** Builds a synthetic flat-colour block (6 unit faces on the white layer) for unknown states. */
export function syntheticBlock(state: string, table: QuadTable): CompiledBlock {
  const blockId = blockIdOf(state);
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
    blockId,
    track: s.track,
    opaque: s.opaque && s.track === Track.CUBE,
    fluid: s.fluid,
    level: s.track === Track.FLUID ? fluidLevel : 0,
    alts: { weights: [1], total: 1, quads: [quads] },
    parts: null,
    selfCull: SELF_CULL.test(blockId),
    lodTop: quads.length ? quads[Dir.UP]! : -1,
    lodSide: quads.length ? quads[Dir.NORTH]! : -1,
    lodFlat: false,
    synthetic: true,
  };
}
