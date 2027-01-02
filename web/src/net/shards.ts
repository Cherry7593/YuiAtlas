/** Shard bookkeeping for sharded worlds (http-api-v1 §5.7): manifest parsing, per-shard state, visibility and LRU. */
import type { ShardMeta } from './api';

/** Superchunks per shard side (`shardSpan`). */
export const SHARD_SPAN = 64;
/** Blocks per shard side: 64 superchunks × 64 blocks. */
const SHARD_BLOCKS = SHARD_SPAN * 64;
/** At most 64 × 64 superchunks fit in one shard. */
export const SHARD_MAX_COUNT = SHARD_SPAN * SHARD_SPAN;
const SHARD_MIN = -33554432, SHARD_MAX = 33554431;

/** A circle in block units (x/z world coordinates) the caller wants mapped. */
export interface ShardView {
  x: number;
  z: number;
  radius: number;
}

export interface ShardManifest {
  worldEtag: string;
  paletteEtag: string;
  shards: ShardMeta[];
}

export const strongTag = (s: unknown): s is string => typeof s === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(s);
const shardCoord = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= SHARD_MIN && v <= SHARD_MAX;

export function validMeta(s: unknown): s is ShardMeta {
  if (!s || typeof s !== 'object' || !('x' in s && 'z' in s && 'etag' in s && 'count' in s)) return false;
  return shardCoord(s.x) && shardCoord(s.z) && strongTag(s.etag) &&
    typeof s.count === 'number' && Number.isSafeInteger(s.count) && s.count >= 0 && s.count <= SHARD_MAX_COUNT;
}

/** `GET /shards` body, or null for anything that is not a valid 64-span manifest (static host fallback page, …). */
export function parseManifest(v: unknown): ShardManifest | null {
  if (typeof v !== 'object' || v === null) return null;
  const m = v as Record<string, unknown>;
  const worldEtag = m.worldEtag, paletteEtag = m.paletteEtag, list = m.shards;
  if (m.shardSpan !== SHARD_SPAN || !strongTag(worldEtag) || !strongTag(paletteEtag) || !Array.isArray(list)) return null;
  const seen = new Set<string>();
  const shards: ShardMeta[] = [];
  for (const s of list as unknown[]) {
    if (!validMeta(s)) return null;
    const key = shardKey(s.x, s.z);
    if (seen.has(key)) return null;
    seen.add(key);
    shards.push({ x: s.x, z: s.z, etag: s.etag, count: s.count });
  }
  return { worldEtag, paletteEtag, shards };
}

/** Map key of an (x, z) pair: superchunks, shards and index buckets alike. */
export const coordKey = (x: number, z: number) => `${x}:${z}`;
export const shardKey = coordKey;
export const shardOf = (sc: number) => Math.floor(sc / SHARD_SPAN);

/** Every coordinate of a decoded YCR1 list lies inside shard (sx, sz). */
export function inShard(coords: Int32Array, sx: number, sz: number): boolean {
  for (let i = 0; i < coords.length; i += 2) if (shardOf(coords[i]!) !== sx || shardOf(coords[i + 1]!) !== sz) return false;
  return true;
}

export interface ShardState {
  readonly x: number;
  readonly z: number;
  readonly key: string;
  /** Latest known shard ETag (manifest or WebSocket). Frames and macro tiles are pinned to it. */
  etag: string;
  count: number;
  /** Loaded coordinate list (sorted `x0, z0, x1, z1, …`) of `loadedEtag`; kept until a replacement is ready. */
  coords: Int32Array | null;
  loadedEtag: string | null;
  /** In-flight coordinate load of `etag`. */
  load: AbortController | null;
  loading: Promise<void> | null;
  /** Last time (caller clock) the shard was wanted; LRU order for eviction. */
  used: number;
  failures: number;
  retryAt: number;
  /** ETag a frame/coords route rejected (412): wait for the manifest before using it again. */
  stale: string | null;
}

/** Rectangle distance in blocks from (x, z) to shard (sx, sz). */
function shardDistance(x: number, z: number, sx: number, sz: number): number {
  const x0 = sx * SHARD_BLOCKS, z0 = sz * SHARD_BLOCKS;
  const dx = Math.max(x0 - x, 0, x - (x0 + SHARD_BLOCKS));
  const dz = Math.max(z0 - z, 0, z - (z0 + SHARD_BLOCKS));
  return Math.hypot(dx, dz);
}

/** Shard table of one sharded snapshot. Pure state; all IO stays in `VmapClient`. */
export class ShardTable {
  private readonly map = new Map<string, ShardState>();
  /** Shards whose coordinate lists are loaded. */
  readonly loaded = new Set<ShardState>();
  /** Shards with an in-flight coordinate load. */
  readonly loading = new Set<ShardState>();
  /** Sum of the manifest counts (O(1) `superChunkCount`). */
  total = 0;
  /** Bumped by every WebSocket update and applied manifest. */
  seq = 0;

  constructor(list: readonly ShardMeta[] = []) { this.update(list); }

  get(key: string): ShardState | undefined { return this.map.get(key); }
  at(sx: number, sz: number): ShardState | undefined { return this.map.get(shardKey(sx, sz)); }
  forSuperChunk(scX: number, scZ: number): ShardState | undefined { return this.at(shardOf(scX), shardOf(scZ)); }
  values(): Iterable<ShardState> { return this.map.values(); }

  /** Presence probes during quadtree descent do not need a sorted member list or any member copies. */
  intersects(sx: number, sz: number, n: number): boolean {
    if (n * n > this.map.size) {
      for (const s of this.map.values()) if (s.x >= sx && s.x < sx + n && s.z >= sz && s.z < sz + n) return true;
    } else {
      for (let x = sx; x < sx + n; x++) for (let z = sz; z < sz + n; z++) if (this.at(x, z)) return true;
    }
    return false;
  }

  /** WS carries a delta; only a complete manifest also removes unlisted entries. */
  update(list: readonly ShardMeta[], full = false, keep?: Set<string>): { changed: ShardState[]; removed: ShardState[] } {
    const changed: ShardState[] = [], removed: ShardState[] = [];
    const missing = full ? new Set(this.map.keys()) : null;
    for (const m of list) {
      const key = shardKey(m.x, m.z);
      missing?.delete(key);
      if (keep?.has(key)) continue;
      const s = this.map.get(key);
      if (!m.count) { if (s) removed.push(s); continue; }
      this.total += m.count - (s?.count ?? 0);
      if (s) {
        s.count = m.count;
        if (s.etag === m.etag) continue;
        s.etag = m.etag;
        changed.push(s);
      } else {
        const added = { ...m, key, coords: null, loadedEtag: null, load: null, loading: null,
          used: -Infinity, failures: 0, retryAt: -Infinity, stale: null };
        this.map.set(key, added);
        changed.push(added);
      }
    }
    if (missing) for (const key of missing) if (!keep?.has(key)) removed.push(this.map.get(key)!);
    return { changed, removed };
  }

  remove(s: ShardState): void {
    if (this.map.get(s.key) !== s) return;
    this.map.delete(s.key);
    this.total -= s.count;
    this.loaded.delete(s);
    this.loading.delete(s);
  }

  setCoords(s: ShardState, coords: Int32Array | null, etag: string | null): void {
    s.coords = coords;
    s.loadedEtag = etag;
    if (coords) this.loaded.add(s);
    else this.loaded.delete(s);
  }

  coords(): [number, number][] {
    const out: [number, number][] = [];
    for (const s of this.loaded) {
      const c = s.coords!;
      for (let i = 0; i < c.length; i += 2) out.push([c[i]!, c[i + 1]!]);
    }
    return out;
  }

  /** Shards intersecting any view circle, with their smallest distance to a view center. */
  wanted(views: readonly ShardView[]): Map<ShardState, number> {
    const out = new Map<ShardState, number>();
    for (const v of views) {
      if (!Number.isFinite(v.x) || !Number.isFinite(v.z) || !Number.isFinite(v.radius) || v.radius < 0) continue;
      const x0 = Math.max(SHARD_MIN, Math.floor((v.x - v.radius) / SHARD_BLOCKS)), x1 = Math.min(SHARD_MAX, Math.floor((v.x + v.radius) / SHARD_BLOCKS));
      const z0 = Math.max(SHARD_MIN, Math.floor((v.z - v.radius) / SHARD_BLOCKS)), z1 = Math.min(SHARD_MAX, Math.floor((v.z + v.radius) / SHARD_BLOCKS));
      if (x0 > x1 || z0 > z1) continue;
      const visit = (s: ShardState) => {
        const d = shardDistance(v.x, v.z, s.x, s.z);
        if (d > v.radius) return;
        const prev = out.get(s);
        if (prev === undefined || d < prev) out.set(s, d);
      };
      // A huge radius must not spin over empty cells: scan the table instead when it is smaller.
      if ((x1 - x0 + 1) * (z1 - z0 + 1) > this.map.size) {
        for (const s of this.map.values()) if (s.x >= x0 && s.x <= x1 && s.z >= z0 && s.z <= z1) visit(s);
      } else {
        for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
          const s = this.map.get(shardKey(x, z));
          if (s) visit(s);
        }
      }
    }
    return out;
  }
}
