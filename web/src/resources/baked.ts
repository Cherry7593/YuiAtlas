/** Public resource compiler and stable entry point for the worker tables. */
import type { Colormaps } from './biomes';
import { COLORMAP_IDS, WHITE_LAYER, type BakedJson, type CompiledBlock, type CompiledResources } from './bakedTypes';
import { BlockInterner, compileBlock } from './blocks';
import { QuadTable } from './quads';

export * from './bakedTypes';
export * from './blocks';
export * from './quads';

/** Texture ids that become array layers (colormaps are sampled on the CPU instead). */
function textureLayerIds(json: BakedJson | null): string[] {
  const ids = json ? Object.keys(json.textures).filter((k) => !COLORMAP_IDS.includes(k)).sort() : [];
  return ['yuiatlas:white', ...ids];
}

/** Compiles baked JSON into worker tables. `json` null → resource-less flat-colour preview. */
export function compileResources(json: BakedJson | null, colormaps: Colormaps = {}): CompiledResources {
  const batches = compileBatches(json, colormaps);
  let step = batches.next();
  while (!step.done) step = batches.next();
  return step.value;
}

/** Same row order and interner across checkpoints. The GL loader can yield without cloning the source JSON. */
export function* compileBatches(json: BakedJson | null, colormaps: Colormaps = {}): Generator<void, CompiledResources> {
  const layerIds = textureLayerIds(json);
  const layerOf = new Map<string, number>();
  layerIds.forEach((id, i) => layerOf.set(id, i));
  const table = QuadTable.empty(Math.max(64, json?.quads.length ?? 0));
  if (json) {
    // Reuse the integer row, and read both position and UV directly from the baked row.
    const ints = new Int32Array(10);
    for (const q of json.quads) {
      ints[0] = layerOf.get(String(q[20])) ?? WHITE_LAYER;
      for (let k = 1; k < ints.length; k++) ints[k] = Number(q[20 + k]);
      table.add(q as number[], q as number[], ints, 12);
      if (table.count % 512 === 0) yield;
    }
  }
  const blockNames = json ? Object.keys(json.blocks) : [];
  const blocks: CompiledBlock[] = [];
  if (json) {
    const interner = new BlockInterner();
    for (const name of blockNames) {
      blocks.push(compileBlock(name, json.blocks[name]!, table, interner));
      if (blocks.length % 512 === 0) yield;
    }
  }
  const fluid = (id: string) => layerOf.get(id) ?? WHITE_LAYER;
  return {
    hasResources: blocks.length > 0,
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
