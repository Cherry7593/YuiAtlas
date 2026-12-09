/**
 * Vanilla biome climate + colour overrides (26.x data-driven defaults) used for grass / foliage / water tint.
 * Colormaps from baked.json are sampled when present; otherwise built-in fallbacks are used.
 */

export interface BiomeClimate {
  temperature: number;
  downfall: number;
  water: number;
  grass?: number;
  foliage?: number;
  dryFoliage?: number;
  /** 0 none, 1 dark_forest, 2 swamp */
  grassModifier?: 0 | 1 | 2;
}

const OCEAN = 0x3f76e4;
const COLD = 0x3d57d6;
const FROZEN = 0x3938c9;
const B = (temperature: number, downfall: number, water = OCEAN, extra: Partial<BiomeClimate> = {}): BiomeClimate => ({
  temperature,
  downfall,
  water,
  ...extra,
});
const BADLANDS = { grass: 0x90814d, foliage: 0x9e814d };

export const BIOMES: Record<string, BiomeClimate> = {
  the_void: B(0.5, 0.5),
  plains: B(0.8, 0.4),
  sunflower_plains: B(0.8, 0.4),
  snowy_plains: B(0, 0.5),
  ice_spikes: B(0, 0.5),
  desert: B(2, 0),
  swamp: B(0.8, 0.9, 0x617b64, { foliage: 0x6a7039, dryFoliage: 0x7b5334, grassModifier: 2 }),
  mangrove_swamp: B(0.8, 0.9, 0x3a7a6a, { foliage: 0x8db127, dryFoliage: 0x7b5334, grassModifier: 2 }),
  forest: B(0.7, 0.8),
  flower_forest: B(0.7, 0.8),
  birch_forest: B(0.6, 0.6),
  dark_forest: B(0.7, 0.8, OCEAN, { dryFoliage: 0x7b5334, grassModifier: 1 }),
  pale_garden: B(0.7, 0.8, 0x76889d, { grass: 0x778272, foliage: 0x878d76, dryFoliage: 0xa0a69c }),
  old_growth_birch_forest: B(0.6, 0.6),
  old_growth_pine_taiga: B(0.3, 0.8),
  old_growth_spruce_taiga: B(0.25, 0.8),
  taiga: B(0.25, 0.8),
  snowy_taiga: B(-0.5, 0.4, COLD),
  savanna: B(2, 0),
  savanna_plateau: B(2, 0),
  windswept_hills: B(0.2, 0.3),
  windswept_gravelly_hills: B(0.2, 0.3),
  windswept_forest: B(0.2, 0.3),
  windswept_savanna: B(2, 0),
  jungle: B(0.95, 0.9),
  sparse_jungle: B(0.95, 0.8),
  bamboo_jungle: B(0.95, 0.9),
  badlands: B(2, 0, OCEAN, BADLANDS),
  eroded_badlands: B(2, 0, OCEAN, BADLANDS),
  wooded_badlands: B(2, 0, OCEAN, BADLANDS),
  meadow: B(0.5, 0.8, 0x0e4ecf),
  cherry_grove: B(0.5, 0.8, 0x5db7ef, { grass: 0xb6db61, foliage: 0xb6db61 }),
  grove: B(-0.2, 0.8),
  snowy_slopes: B(-0.3, 0.9),
  frozen_peaks: B(-0.7, 0.9),
  jagged_peaks: B(-0.7, 0.9),
  stony_peaks: B(1, 0.3),
  river: B(0.5, 0.5),
  frozen_river: B(0, 0.5, FROZEN),
  beach: B(0.8, 0.4),
  snowy_beach: B(0.05, 0.3, COLD),
  stony_shore: B(0.2, 0.3),
  warm_ocean: B(0.5, 0.5, 0x43d5ee),
  lukewarm_ocean: B(0.5, 0.5, 0x45adf2),
  deep_lukewarm_ocean: B(0.5, 0.5, 0x45adf2),
  ocean: B(0.5, 0.5),
  deep_ocean: B(0.5, 0.5),
  cold_ocean: B(0.5, 0.5, COLD),
  deep_cold_ocean: B(0.5, 0.5, COLD),
  frozen_ocean: B(0, 0.5, FROZEN),
  deep_frozen_ocean: B(0.5, 0.5, FROZEN),
  mushroom_fields: B(0.9, 1),
  dripstone_caves: B(0.8, 0.4),
  lush_caves: B(0.5, 0.5),
  deep_dark: B(0.8, 0.4),
  nether_wastes: B(2, 0),
  soul_sand_valley: B(2, 0),
  crimson_forest: B(2, 0),
  warped_forest: B(2, 0),
  basalt_deltas: B(2, 0),
  the_end: B(0.5, 0.5),
  small_end_islands: B(0.5, 0.5),
  end_midlands: B(0.5, 0.5),
  end_highlands: B(0.5, 0.5),
  end_barrens: B(0.5, 0.5),
};

export const DEFAULT_CLIMATE: BiomeClimate = B(0.8, 0.4);

export function climateOf(biome: string): BiomeClimate {
  const colon = biome.indexOf(':');
  const ns = colon < 0 ? 'minecraft' : biome.slice(0, colon);
  const path = colon < 0 ? biome : biome.slice(colon + 1);
  if (ns === 'minecraft') return BIOMES[path] ?? DEFAULT_CLIMATE;
  return DEFAULT_CLIMATE;
}

/** 256x256 RGBA colormap pixels (row-major). */
export interface Colormap {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface Colormaps {
  grass?: Colormap;
  foliage?: Colormap;
  dryFoliage?: Colormap;
}

const FALLBACK_GRASS = 0x91bd59;
const FALLBACK_FOLIAGE = 0x77ab2f;
const FALLBACK_DRY = 0xa0a069;

/** Vanilla `ColorMapColorUtil.get(temperature, downfall, pixels, fallback)`. */
export function sampleColormap(map: Colormap | undefined, temperature: number, downfall: number, fallback: number): number {
  if (!map) return fallback;
  const t = Math.min(1, Math.max(0, temperature));
  const d = Math.min(1, Math.max(0, downfall)) * t;
  const x = Math.floor((1 - t) * 255);
  const y = Math.floor((1 - d) * 255);
  const fx = Math.min(map.width - 1, Math.floor((x * map.width) / 256));
  const fy = Math.min(map.height - 1, Math.floor((y * map.height) / 256));
  const i = (fy * map.width + fx) * 4;
  if (i < 0 || i + 3 >= map.rgba.length) return fallback;
  const a = map.rgba[i + 3]!;
  if (a === 0) return fallback;
  return (map.rgba[i]! << 16) | (map.rgba[i + 1]! << 8) | map.rgba[i + 2]!;
}

export interface BiomeColors {
  grass: number;
  foliage: number;
  dryFoliage: number;
  water: number;
}

export function biomeColors(biome: string, maps: Colormaps): BiomeColors {
  const c = climateOf(biome);
  let grass = c.grass ?? sampleColormap(maps.grass, c.temperature, c.downfall, FALLBACK_GRASS);
  if (c.grassModifier === 1) grass = (((grass & 0xfefefe) + 0x28340a) >> 1) & 0xffffff;
  else if (c.grassModifier === 2) grass = 0x6a7039;
  const foliage = c.foliage ?? sampleColormap(maps.foliage, c.temperature, c.downfall, FALLBACK_FOLIAGE);
  const dryFoliage = c.dryFoliage ?? sampleColormap(maps.dryFoliage, c.temperature, c.downfall, FALLBACK_DRY);
  return { grass, foliage, dryFoliage, water: c.water };
}
