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
