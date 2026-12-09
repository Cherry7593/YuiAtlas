/** Per-world palette → compiled blocks / biome colours, resolved inside mesh workers. */
import { biomeColors, type BiomeColors } from '../resources/biomes';
import {
  AffineTable,
  QuadTable,
  syntheticBlock,
  type CompiledBlock,
  type CompiledResources,
  type FluidSprites,
} from '../resources/baked';

export interface MeshResources {
  hasResources: boolean;
  quads: QuadTable;
  byName: Map<string, CompiledBlock>;
  layerAvg: Uint32Array;
  fluids: FluidSprites;
  colormaps: CompiledResources['colormaps'];
}

export function meshResources(c: CompiledResources): MeshResources {
  const byName = new Map<string, CompiledBlock>();
  c.blockNames.forEach((n, i) => byName.set(n, c.blocks[i]!));
  return {
    hasResources: c.hasResources,
    quads: new QuadTable(c.quadF, c.quadI, c.quadT, c.quadTileable, c.quadCount, c.quadAffine, new AffineTable(c.affines, true)),
    byName,
    layerAvg: c.layerAvg,
    fluids: c.fluids,
    colormaps: c.colormaps,
  };
}

export interface PaletteMapping {
  blocks: CompiledBlock[];
  biomes: BiomeColors[];
  /** Palette state strings (for diagnostics). */
  names: string[];
}

export function mapPalette(res: MeshResources, blockStates: string[], biomes: string[]): PaletteMapping {
  const blocks = blockStates.map((s) => {
    let b = res.byName.get(s);
    if (!b) {
      b = syntheticBlock(s, res.quads);
      res.byName.set(s, b);
    }
    return b;
  });
  return { blocks, biomes: biomes.map((b) => biomeColors(b, res.colormaps)), names: blockStates };
}
