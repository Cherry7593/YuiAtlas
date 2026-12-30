import type { CompiledBlock, CompiledResources, Weighted } from '../resources/baked';

/**
 * postMessage walks objects synchronously, once per recipient. Keep the numeric quad tables,
 * but replace the much larger per-state object graph with columns and shared model references.
 * Don't transfer: the renderer and the inline failover still need the original tables.
 */
interface BlockColumns {
  track: Uint8Array;
  fluid: Uint8Array;
  level: Float64Array;
  flags: Uint8Array;
  top: Int32Array;
  side: Int32Array;
  id: Uint32Array;
  ids: string[];
  model: Uint32Array;
  models: (Weighted | Weighted[])[];
  /** Normally the name is already the state. Aliases must still resolve by the original key. */
  aliases: Map<number, string>;
}

export type ResourceMessage = Omit<CompiledResources, 'blocks'> & { blocks: CompiledBlock[] | BlockColumns };

function index<T>(table: Map<T, number>, value: T): number {
  let i = table.get(value);
  if (i === undefined) table.set(value, i = table.size);
  return i;
}

export function packResources(res: CompiledResources): ResourceMessage {
  const n = res.blocks.length;
  const ids = new Map<string, number>(), models = new Map<Weighted | Weighted[], number>();
  const cols: BlockColumns = {
    track: new Uint8Array(n), fluid: new Uint8Array(n), level: new Float64Array(n), flags: new Uint8Array(n),
    top: new Int32Array(n), side: new Int32Array(n), id: new Uint32Array(n), ids: [],
    model: new Uint32Array(n), models: [], aliases: new Map(),
  };
  for (let i = 0; i < n; i++) {
    const b = res.blocks[i]!;
    if (b.state !== res.blockNames[i]) cols.aliases.set(i, b.state);
    cols.id[i] = index(ids, b.blockId);
    cols.model[i] = index(models, b.alts ?? b.parts!);
    cols.track[i] = b.track;
    cols.fluid[i] = b.fluid;
    cols.level[i] = b.level;
    cols.top[i] = b.lodTop;
    cols.side[i] = b.lodSide;
    cols.flags[i] = +b.opaque | (+b.selfCull << 1) | (+b.lodFlat << 2) | (+b.synthetic << 3);
  }
  cols.ids = [...ids.keys()];
  cols.models = [...models.keys()];
  return { ...res, blocks: cols };
}

export function unpackResources(res: ResourceMessage): CompiledResources {
  const c = res.blocks;
  if (Array.isArray(c)) return { ...res, blocks: c }; // inline / direct handler
  const blocks = res.blockNames.map((name, i): CompiledBlock => {
    const model = c.models[c.model[i]!]!, flags = c.flags[i]!;
    return {
      state: c.aliases.get(i) ?? name, blockId: c.ids[c.id[i]!]!,
      track: c.track[i]!, opaque: !!(flags & 1), fluid: c.fluid[i]!, level: c.level[i]!,
      alts: Array.isArray(model) ? null : model, parts: Array.isArray(model) ? model : null,
      selfCull: !!(flags & 2), lodTop: c.top[i]!, lodSide: c.side[i]!, lodFlat: !!(flags & 4), synthetic: !!(flags & 8),
    };
  });
  return { ...res, blocks };
}
