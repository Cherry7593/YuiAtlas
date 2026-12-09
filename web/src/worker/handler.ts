/** Mesh job handler shared by Web Workers and the synchronous in-thread fallback. */
import type { CompiledResources } from '../resources/baked';
import { meshLod0 } from '../mesh/lod0';
import { meshLodGrid } from '../mesh/lodn';
import { mapPalette, meshResources, type MeshResources, type PaletteMapping } from '../mesh/palette';
import { transferables, type MeshResult } from '../mesh/vertex';
import { decodeLod0, decodeLodGrid, unpack } from '../vmap/format';

export type WorkerRequest =
  | { type: 'init'; resources: CompiledResources }
  | { type: 'palette'; key: string; blockStates: string[]; biomes: string[] }
  | { type: 'drop-palette'; key: string }
  | {
      type: 'mesh';
      job: number;
      paletteKey: string;
      lod: number;
      scX: number;
      scZ: number;
      compressed: ArrayBuffer;
      crc32: number;
      rawSize: number;
      skyDefault: number;
    };

export type WorkerResponse =
  | { type: 'mesh'; job: number; result: MeshResult; ms: number }
  | { type: 'error'; job: number; message: string };

export class MeshHandler {
  private res: MeshResources | null = null;
  private palettes = new Map<string, { blockStates: string[]; biomes: string[]; mapped: PaletteMapping | null }>();

  /** Handles one request; returns a response (and transferables) for mesh jobs. */
  handle(msg: WorkerRequest): { response: WorkerResponse; transfer: ArrayBuffer[] } | null {
    switch (msg.type) {
      case 'init':
        this.res = meshResources(msg.resources);
        for (const p of this.palettes.values()) p.mapped = null;
        return null;
      case 'palette':
        this.palettes.set(msg.key, { blockStates: msg.blockStates, biomes: msg.biomes, mapped: null });
        return null;
      case 'drop-palette':
        this.palettes.delete(msg.key);
        return null;
      case 'mesh': {
        const t0 = now();
        try {
          if (!this.res) throw new Error('resources not initialised');
          const p = this.palettes.get(msg.paletteKey);
          if (!p) throw new Error(`unknown palette ${msg.paletteKey}`);
          if (!p.mapped) p.mapped = mapPalette(this.res, p.blockStates, p.biomes);
          const raw = unpack(new Uint8Array(msg.compressed), msg.crc32, msg.rawSize);
          const opts = { skyDefault: msg.skyDefault };
          let result: MeshResult;
          if (msg.lod === 0) {
            const sections = decodeLod0(raw, p.blockStates.length, p.biomes.length);
            result = meshLod0(msg.scX, msg.scZ, sections, p.mapped, this.res, opts);
          } else {
            const grid = decodeLodGrid(raw, msg.lod, p.blockStates.length, p.biomes.length);
            result = meshLodGrid(msg.scX, msg.scZ, grid, p.mapped, this.res, opts);
          }
          return { response: { type: 'mesh', job: msg.job, result, ms: now() - t0 }, transfer: transferables(result) };
        } catch (e) {
          return { response: { type: 'error', job: msg.job, message: (e as Error).message ?? String(e) }, transfer: [] };
        }
      }
    }
  }
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
