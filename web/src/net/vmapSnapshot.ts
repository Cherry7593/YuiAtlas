/** Single-file VMAP snapshots: metadata handshake, optional lazy directory and update classification. */
import {
  HEADER_SIZE, LOD_LEVELS, compareKey, decodeDirectory, decodeHeader, decodePalette, indexRange, unpack,
  type VmapEntry, type VmapHeader, type VmapPalette,
} from '../vmap/format';
import { HttpError } from './api';
import { StaleSnapshotError, checked, decodeCoords, versioned, type deferred } from './vmapProtocol';
import { exactBody, type VmapTransport } from './vmapTransport';
import type { VmapTiles } from './vmapTiles';

export interface SnapshotChange {
  /** partial: only display meshes outside these coordinates may survive; NEVER reuse old offsets. */
  kind: 'open' | 'reset' | 'partial';
  superChunks: [number, number][];
  snapshot: number;
  /** Pinned snapshot ETag (sharded worlds: the world ETag). */
  etag: string;
  /**
   * Sharded worlds only: this shard's coordinate list was (re)loaded, evicted or removed, so everything displayed
   * inside it is invalid from `snapshot` on (`superChunks` is then empty). A partial change without `shard` and
   * without `superChunks` is a palette extension: append-only, every previously fetched frame stays decodable.
   */
  shard?: { x: number; z: number };
}

export interface Snapshot {
  etag: string;
  length: bigint;
  header: VmapHeader;
  /** null: not loaded (lazy snapshot pinned by its YCR1 coordinate list). */
  directory: VmapEntry[] | null;
  /** LOD0 coordinates in directory order, interleaved `x0, z0, x1, z1, …`. */
  coords: Int32Array;
  palette: VmapPalette;
}

export interface Refresh {
  kind: SnapshotChange['kind'];
  previous: Snapshot | null;
  chunks: Map<string, [number, number]>;
  tags: Set<string>;
  target: string | null;
  /** The last reload rechecks `target` after a frame 416: a different header ETag is a full invalidation. */
  recheck: boolean;
  /** Invalidation listeners were already told that nothing displayed survives this batch. */
  announced: boolean;
  abort: AbortController;
  result: ReturnType<typeof deferred<void>>;
}

export const coordKey = (x: number, z: number) => `${x}:${z}`;

function lod0Coords(directory: VmapEntry[]): Int32Array {
  const n = directory.length / LOD_LEVELS;
  const out = new Int32Array(2 * n);
  for (let i = 0; i < n; i++) {
    out[2 * i] = directory[i]!.scX;
    out[2 * i + 1] = directory[i]!.scZ;
  }
  return out;
}

export function sameCoords(directory: VmapEntry[], coords: Int32Array): boolean {
  if (directory.length !== (coords.length / 2) * LOD_LEVELS) return false;
  for (let i = 0; i < coords.length / 2; i++) {
    if (directory[i]!.scX !== coords[2 * i] || directory[i]!.scZ !== coords[2 * i + 1]) return false;
  }
  return true;
}

/** Append-only palette extensions leave all old IDs intact. Compare the freshly pinned
 * directory too: event coordinates alone are not proof that an old mesh is still correct. */
export function classify(batch: Refresh, next: Snapshot): Pick<SnapshotChange, 'kind' | 'superChunks'> {
  const prev = batch.previous;
  const prefix = (a: string[], b: string[]) => a.length <= b.length && a.every((s, i) => s === b[i]);
  if (batch.kind !== 'partial') return { kind: batch.kind, superChunks: [] };
  const publications = batch.tags.size - Number(prev !== null && batch.tags.has(prev.etag));
  if (!prev || (batch.target !== null && batch.target !== next.etag) || prev.header.dimension !== next.header.dimension ||
      (batch.target !== null && next.header.generation !== prev.header.generation + BigInt(publications)) ||
      !prefix(prev.palette.blockStates, next.palette.blockStates) || !prefix(prev.palette.biomes, next.palette.biomes)) {
    return { kind: 'reset', superChunks: [] };
  }
  if (!prev.directory || !next.directory) {
    // VMAP append publications preserve unlisted frames. Only trust a complete, pinned WS batch:
    // compact/replacement can't be inferred from a coordinate list and must soft-rebuild instead.
    if (prev.etag !== next.etag && (!batch.target || next.header.paletteOffset < prev.length)) return { kind: 'reset', superChunks: [] };
    let i = 0;
    const a = prev.coords, b = next.coords;
    for (let j = 0; j < b.length; j += 2) {
      if (a[i] === b[j] && a[i + 1] === b[j + 1]) i += 2;
      else if (!batch.chunks.has(coordKey(b[j]!, b[j + 1]!))) return { kind: 'reset', superChunks: [] };
    }
    return i === a.length ? { kind: 'partial', superChunks: [...batch.chunks.values()] } : { kind: 'reset', superChunks: [] };
  }
  const prevDir = prev.directory, nextDir = next.directory;
  // Both directories are sorted. Compare in linear time; new, removed and replaced entries
  // invalidate every displayed LOD at the affected coordinates.
  let i = 0, j = 0;
  while (i < prevDir.length || j < nextDir.length) {
    const a = prevDir[i], b = nextDir[j];
    const cmp = !a ? 1 : !b ? -1 : compareKey(a.lod, a.scX, a.scZ, b.lod, b.scX, b.scZ);
    const entry = cmp <= 0 ? a! : b!;
    if (cmp !== 0 || a!.dataOffset !== b!.dataOffset || a!.crc32 !== b!.crc32 || a!.compressedSize !== b!.compressedSize ||
        a!.uncompressedSize !== b!.uncompressedSize || a!.updatedAtSec !== b!.updatedAtSec) {
      batch.chunks.set(coordKey(entry.scX, entry.scZ), [entry.scX, entry.scZ]);
    }
    if (cmp <= 0) i++;
    if (cmp >= 0) j++;
  }
  return { kind: 'partial', superChunks: [...batch.chunks.values()] };
}

export class SnapshotReader {
  private readonly disabled = new Set<'coords' | 'index'>();
  private readonly rejected: Partial<Record<'coords' | 'index', string>> = {};

  constructor(
    private readonly transport: VmapTransport,
    private readonly tiles: VmapTiles,
    private readonly stats: { header: number; palette: number; directory: number; coords: number; index: number },
    private readonly coordsUrl: string | null,
    private readonly indexUrl: string | null,
  ) {}

  /** onHeader may synchronously invalidate the previous pin; its result enables lazy coordinates. */
  async loadOnce(signal: AbortSignal, onHeader: (etag: string) => boolean): Promise<Snapshot> {
    this.stats.header++;
    const first = await this.transport.range(0n, HEADER_SIZE, null, null, signal);
    checked(signal);
    const { etag, length } = first;
    const useCoords = onHeader(etag);
    checked(signal);
    const header = decodeHeader(first.bytes, length);
    const [offset, size] = indexRange(header);
    if (offset + BigInt(size) !== length) throw new HttpError(206, 'VMAP logical length differs from index end');
    this.transport.pinRanges(etag);
    const count = header.indexCount / LOD_LEVELS;
    // The palette depends only on the header: fetch it concurrently with /coords or /index (or the Range directory).
    const work = new AbortController();
    const link = () => work.abort();
    signal.addEventListener('abort', link, { once: true });
    const ws = work.signal;
    try {
      const meta = async () => {
        const bytes = size && useCoords && Number.isInteger(count)
          ? await this.routeBytes('coords', etag, 8 + 8 * count, ws) : null;
        checked(ws);
        const list = bytes && decodeCoords(bytes, count);
        // Only a list that decodes is cached; a refused one (possibly a bad cached copy) is forgotten.
        if (list) this.tiles.keep(versioned(this.coordsUrl!, etag), etag, bytes);
        else if (bytes) this.rejectCoords(etag);
        const directory = list ? null : await this.fetchDirectory(etag, length, header, ws);
        return { directory, coords: list ?? lod0Coords(directory!) };
      };
      this.stats.palette++;
      const [{ directory, coords }, pal] = await Promise.all([
        meta(), this.transport.range(header.paletteOffset, header.paletteSize, etag, length, ws),
      ]);
      checked(signal);
      const palette = decodePalette(unpack(pal.bytes, header.paletteCrc32, header.paletteRawSize));
      return { etag, length, header, directory, coords, palette };
    } catch (e) {
      work.abort(); // one failed half must not leave the other in flight
      throw e;
    } finally {
      signal.removeEventListener('abort', link);
    }
  }

  async fetchDirectory(etag: string, length: bigint, header: VmapHeader, signal: AbortSignal): Promise<VmapEntry[]> {
    const [offset, size] = indexRange(header);
    if (!size) return decodeDirectory(new Uint8Array(0), header);
    const compact = await this.routeBytes('index', etag, size, signal);
    checked(signal);
    if (compact) {
      try { return decodeDirectory(compact, header); } catch { this.disabled.add('index'); }
    }
    this.stats.directory++;
    const { bytes } = await this.transport.range(offset, size, etag, length, signal);
    checked(signal);
    return decodeDirectory(bytes, header);
  }

  rejectCoords(etag: string): void {
    if (this.coordsUrl) this.tiles.cache?.delete(versioned(this.coordsUrl, etag), etag);
    this.disabled.add('coords');
  }

  /** Optional metadata routes fall back independently on static hosts. Re-handshake once on a 412. */
  private async routeBytes(route: 'coords' | 'index', etag: string, size: number, signal: AbortSignal): Promise<Uint8Array | null> {
    const url = route === 'coords' ? this.coordsUrl : this.indexUrl;
    if (!url || this.disabled.has(route) || this.rejected[route] === etag) return null;
    const target = versioned(url, etag);
    if (route === 'coords' && this.tiles.cache) {
      const hit = await this.tiles.cache.get(target, etag);
      checked(signal);
      if (hit && hit.byteLength === size) return new Uint8Array(hit);
    }
    this.stats[route]++;
    let r: Response | undefined;
    try {
      r = await this.transport.pinnedFetch(target, etag, signal);
      checked(signal);
      if (r.status === 412) {
        this.rejected[route] = etag;
        throw new StaleSnapshotError();
      }
      // The caller caches /coords once it decodes (`keep`).
      if (r.status === 200 && r.headers.get('ETag') === etag) return await exactBody(r, size, signal);
      if (r.status !== 429 && r.status < 500) this.disabled.add(route);
    } catch (e) {
      checked(signal);
      if (e instanceof StaleSnapshotError) throw e;
      if (e instanceof HttpError) this.disabled.add(route);
    } finally {
      if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {});
    }
    return null;
  }
}
