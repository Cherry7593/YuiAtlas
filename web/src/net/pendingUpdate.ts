/** Coalesces `map_updated` events during the reload cooldown without losing any of them. */
import type { ShardMeta } from './api';
import { coordKey } from './shards';

export interface PendingUpdate {
  worldId: string;
  etag: string;
  tags: Set<string>;
  coords: Map<string, [number, number]>;
  /** An event without coordinates (or a gap) means "anything may have changed". */
  reset: boolean;
  /** Per-shard deltas accumulated since the last flush; null after any legacy event (manifest needed). */
  shards: Map<string, ShardMeta> | null;
  paletteEtag?: string;
}

type UpdatePlan =
  | { kind: 'shards'; etag: string; shards: ShardMeta[]; paletteEtag?: string }
  | { kind: 'coords'; etag: string; coords: [number, number][]; tags: Set<string> }
  | { kind: 'reset'; etag: string; tags: Set<string> };

export function mergeUpdate(
  prev: PendingUpdate | null, worldId: string, etag: string, coords: [number, number][],
  shards?: ShardMeta[], paletteEtag?: string,
): PendingUpdate {
  const p: PendingUpdate = prev && prev.worldId === worldId ? prev
    : { worldId, etag, tags: new Set(), coords: new Map(), reset: false, shards: new Map() };
  p.etag = etag;
  p.tags.add(etag);
  if (!coords.length) { p.reset = true; p.coords.clear(); }
  else if (!p.reset) for (const [x, z] of coords) p.coords.set(coordKey(x, z), [x, z]);
  if (!shards) p.shards = null;
  else if (p.shards) for (const s of shards) p.shards.set(coordKey(s.x, s.z), s);
  if (paletteEtag !== undefined) p.paletteEtag = paletteEtag;
  return p;
}

/** A mixed or legacy batch needs a fresh manifest: its shard delta is incomplete. */
export function planUpdate(p: PendingUpdate, sharded: boolean): UpdatePlan {
  if (sharded) {
    return p.shards ? { kind: 'shards', etag: p.etag, shards: [...p.shards.values()], paletteEtag: p.paletteEtag }
      : { kind: 'reset', etag: p.etag, tags: p.tags };
  }
  return p.reset ? { kind: 'reset', etag: p.etag, tags: p.tags }
    : { kind: 'coords', etag: p.etag, coords: [...p.coords.values()], tags: p.tags };
}
