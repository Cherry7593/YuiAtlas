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
  // A structured clone hands a worker its own copy of every string: the lookup key, `state` and `blockId` of a
  // block arrive as three separate strings. Point `state` at the key and share one `blockId` per block, so each
  // worker keeps one string per state instead of three (same text; a no-op for the in-thread fallback).
  const ids = new Map<string, string>();
  c.blockNames.forEach((n, i) => {
    const b = c.blocks[i]!;
    if (b.state === n) b.state = n;
    const id = ids.get(b.blockId);
    if (id === undefined) ids.set(b.blockId, b.blockId);
    else b.blockId = id;
    byName.set(n, b);
  });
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
