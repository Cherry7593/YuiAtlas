/** Pinned response lookup and first-view speculation. Only validated bodies enter TileCache. */
import { MACRO_LODS, MACRO_MAX_BYTES, MACRO_SPANS, validateMacro } from '../vmap/macro';
import { SHARD_MAX_COUNT, inShard, shardKey, shardOf, type ShardManifest } from './shards';
import type { TileCache } from './tileCache';
import {
  StaleSnapshotError, abortable, checked, decodeCoords, frameUrl, macroUrl, shardCoordsUrl,
  type FrameData, type MacroData, type PrefetchTile,
} from './vmapProtocol';
import type { PinnedBody, VmapTransport } from './vmapTransport';

/**
 * What the opening view will ask for first (see `VmapClient.setFirstView`): the shards under the screen centre
 * (their coordinate lists) and the centre macro tiles, most urgent first.
 */
export interface PrefetchPlan {
  shards: readonly (readonly [number, number])[];
  macro: readonly PrefetchTile[];
}
/** A prefetch never asks for more than this many coordinate lists / macro tiles. */
export const PREFETCH_MAX_SHARDS = 4;
export const PREFETCH_MAX_TILES = 4;

/**
 * One prefetched pinned response. While `promise` is pending the regular request of the same URL joins it instead
 * of asking the network twice. Afterwards the bytes live in the tile cache; without one, `bytes` keeps them until
 * the first taker (or `cancelPrefetch`).
 */
interface PrefetchSlot {
  etag: string;
  /** Shard the response belongs to (dropped when that shard's ETag moves); null = pinned to the snapshot ETag. */
  shard: string | null;
  abort: AbortController;
  promise: Promise<Uint8Array<ArrayBuffer> | null>;
  /** Without a tile cache: the fetched bytes, owned by the slot until exactly one request takes them. */
  bytes: Uint8Array<ArrayBuffer> | null;
  /** The tile cache holds its own copy: every request joining `promise` gets a private copy of its result. */
  shared: boolean;
}

export class VmapTiles {
  private readonly prefetched = new Map<string, PrefetchSlot>();

  constructor(
    private readonly transport: VmapTransport,
    readonly cache: TileCache | null,
    private readonly stats: { prefetch: number; prefetchHits: number },
    private readonly coordsUrl: string | null,
    private readonly macroUrl: string | null,
    private readonly frameUrl: string | null,
  ) {}

  /** Admits a verified pinned body into the tile cache (copied: the caller may transfer it; already cached = no-op). */
  keep(url: string, etag: string, bytes: Uint8Array): void {
    this.cache?.put(url, etag, { status: 200, tag: etag, bytes });
  }

  /**
   * Decodes a pinned body and caches it only when that succeeds. A refused body may itself have come from the cache
   * (damaged on disk): drop it, or every retry would replay the same bad copy.
   */
  admit<T>(url: string, etag: string, bytes: Uint8Array, decode: () => T): T {
    let value: T;
    try { value = decode(); } catch (e) { this.cache?.delete(url, etag); throw e; }
    this.keep(url, etag, bytes);
    return value;
  }

  keepMacro(url: string, etag: string, body: Uint8Array, tile: PrefetchTile): void {
    if (this.cache) this.admitMacro(url, etag, body, tile);
  }

  /** Regular requests defer malformed packets to the worker; prefetch must discard them even without a cache. */
  private admitMacro(url: string, etag: string, body: Uint8Array, tile: PrefetchTile): boolean {
    try { validateMacro(body, tile); } catch { return false; }
    this.keep(url, etag, body);
    return true;
  }

  /**
   * Drops the cached bytes of a frame or macro tile a worker refused (corrupt in transit, CRC mismatch): the next
   * request fetches it from the network again instead of replaying the bad copy.
   */
  forget(data: FrameData | MacroData): void {
    if (!this.cache) return;
    if ('entry' in data) {
      if (this.frameUrl) this.cache.delete(frameUrl(this.frameUrl, data.etag, data.entry), data.etag);
    } else if (this.macroUrl) {
      this.cache.delete(macroUrl(this.macroUrl, data.etag, data), data.etag);
    }
  }

  /**
   * One pinned GET with transient retries. 204/400/404/405/412/501, and a 200 for another ETag, are returned
   * without a body for the caller to interpret; a 200 for `etag` carries its bytes. Throws StaleSnapshotError
   * as soon as `current()` turns false. A first-view prefetch of the same URL and ETag (in flight or done) and the
   * tile cache answer before the network does.
   */
  async getPinned(url: string, etag: string, max: number, signal: AbortSignal, current: () => boolean, label: string,
    onAttempt?: () => void): Promise<PinnedBody> {
    const slot = this.prefetched.get(url);
    if (slot && slot.etag === etag) {
      const got = await abortable(slot.promise, signal);
      checked(signal);
      let bytes: Uint8Array<ArrayBuffer> | null = null;
      if (got && got.byteLength <= max) {
        // Callers transfer their buffer to a worker, so nobody may share one. With a tile cache (which holds its own
        // copy) every joiner gets a private copy; without one the slot's bytes go to exactly one taker, and anyone
        // else (a second joiner, or a slot cancelled meanwhile) falls through to the network.
        if (slot.shared) bytes = got.slice();
        else if (slot.bytes === got && this.prefetched.get(url) === slot) {
          this.prefetched.delete(url);
          slot.bytes = null;
          bytes = got;
        }
      }
      if (bytes) {
        if (!current()) throw new StaleSnapshotError();
        this.stats.prefetchHits++;
        return { status: 200, tag: etag, bytes };
      }
    }
    // Without a cache the request leaves in this very turn (no extra microtask hop).
    const hit = this.cache ? await this.cached(url, etag, max, signal) : null;
    if (hit) {
      if (!current()) throw new StaleSnapshotError();
      return { status: 200, tag: etag, bytes: hit };
    }
    return this.transport.fetchPinned(url, etag, max, signal, current, label, this.transport.retries, onAttempt);
  }

  /** Immutable for this ETag: an L1/L2 hit skips the network (the returned buffer is a private copy). */
  private async cached(url: string, etag: string, max: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
    const cache = this.cache;
    if (!cache) return null;
    const hit = await cache.get(url, etag);
    checked(signal);
    return hit && hit.byteLength <= max ? new Uint8Array(hit) : null;
  }

  /** Prefetched responses in flight or parked in a slot. */
  get prefetching(): number {
    return this.prefetched.size;
  }

  clearPrefetch(): void {
    if (!this.prefetched.size) return;
    const slots = [...this.prefetched.values()];
    this.prefetched.clear();
    for (const slot of slots) {
      slot.bytes = null;
      slot.abort.abort();
    }
  }

  dropPrefetch(shard: string): void {
    for (const [url, slot] of this.prefetched) {
      if (slot.shard !== shard) continue;
      this.prefetched.delete(url);
      slot.bytes = null;
      slot.abort.abort();
    }
  }

  /** A manifest pins each shard independently; a single file pins all tiles to the same snapshot. */
  startPrefetch(plan: PrefetchPlan, source: ShardManifest | { etag: string; coords: Int32Array },
    macroSupported: boolean | null): void {
    const macro = this.macroUrl !== null && macroSupported !== false;
    const tiles = plan.macro.filter(t => MACRO_LODS.includes(t.lod) && MACRO_SPANS.includes(t.span) &&
      Number.isSafeInteger(t.mx) && Number.isSafeInteger(t.mz) && Math.abs(t.mx) < 2 ** 31 && Math.abs(t.mz) < 2 ** 31)
      .slice(0, PREFETCH_MAX_TILES);
    if ('coords' in source) {
      if (!macro) return;
      const { etag, coords } = source;
      for (const t of tiles) {
        // Only tiles holding a superchunk exist; an empty one would be answered with an error.
        if (!this.tileHasCoords(t, coords)) continue;
        this.prefetchMacro(t, etag, null);
      }
      return;
    }
    if (!this.coordsUrl) return;
    const byKey = new Map(source.shards.map(m => [shardKey(m.x, m.z), m] as const));
    for (const [sx, sz] of plan.shards.slice(0, PREFETCH_MAX_SHARDS)) {
      const m = byKey.get(shardKey(sx, sz));
      if (!m || !m.count) continue;
      const url = shardCoordsUrl(this.coordsUrl, m.etag, m.x, m.z);
      this.prefetch(url, m.etag, shardKey(m.x, m.z), 8 + 8 * SHARD_MAX_COUNT, 'coords', body => {
        const coords = decodeCoords(body, m.count);
        if (!coords || !inShard(coords, m.x, m.z)) return false;
        this.keep(url, m.etag, body);
        return true;
      });
    }
    if (!macro) return;
    for (const t of tiles) {
      // A macro tile lies in exactly one shard and is pinned to that shard's ETag.
      const m = byKey.get(shardKey(shardOf(t.mx * t.span), shardOf(t.mz * t.span)));
      if (!m || !m.count) continue;
      this.prefetchMacro(t, m.etag, shardKey(m.x, m.z));
    }
  }

  private prefetchMacro(tile: PrefetchTile, etag: string, shard: string | null): void {
    const url = macroUrl(this.macroUrl!, etag, tile);
    this.prefetch(url, etag, shard, MACRO_MAX_BYTES, 'macro', body => this.admitMacro(url, etag, body, tile));
  }

  /** Whether the single-file snapshot has a superchunk inside macro tile `t`. */
  private tileHasCoords(t: PrefetchTile, c: Int32Array): boolean {
    const x0 = t.mx * t.span, z0 = t.mz * t.span;
    for (let i = 0; i < c.length; i += 2) {
      const x = c[i]!, z = c[i + 1]!;
      if (x >= x0 && x < x0 + t.span && z >= z0 && z < z0 + t.span) return true;
    }
    return false;
  }

  /**
   * Fetches one pinned URL ahead of its regular request (single try, no retries: a failure just leaves the regular
   * path to do its own work). `admit` validates the body and puts it into the tile cache; a body it refuses is
   * dropped. Anything but a 200 for `etag` — including a 412 — is dropped silently: the regular request
   * will get, and handle, the authoritative answer.
   */
  private prefetch(url: string, etag: string, shard: string | null, max: number, label: string,
    admit: (body: Uint8Array<ArrayBuffer>) => boolean): void {
    if (this.prefetched.has(url)) return;
    const abort = new AbortController(), signal = abort.signal;
    const slot: PrefetchSlot = { etag, shard, abort, bytes: null, shared: false, promise: Promise.resolve(null) };
    const live = () => this.prefetched.get(url) === slot;
    this.prefetched.set(url, slot);
    this.stats.prefetch++;
    slot.promise = (async () => {
      try {
        let body = this.cache ? await this.cached(url, etag, max, signal) : null;
        if (!body) body = (await this.transport.fetchPinned(url, etag, max, signal, live, label, 0)).bytes;
        if (!body || !live() || !admit(body)) return null;
        // With a tile cache the validated bytes are in L1 now: the slot only bridged the request in flight.
        if (this.cache) { slot.shared = true; this.prefetched.delete(url); }
        else slot.bytes = body;
        return body;
      } catch {
        return null;
      } finally {
        if (!slot.bytes && this.prefetched.get(url) === slot) this.prefetched.delete(url);
      }
    })();
  }
}
