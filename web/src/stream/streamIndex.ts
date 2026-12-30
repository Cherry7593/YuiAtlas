import { SHARD_SPAN } from '../net/shards';

const BUCKET = 16;

/** Key of the macro tile (`span` 8 or 16) containing superchunk `(scX, scZ)`. */
export function macroKeyOf(span: number, scX: number, scZ: number): string {
  return `${span}:${Math.floor(scX / span)}:${Math.floor(scZ / span)}`;
}

export const coordKey = (x: number, z: number) => `${x}:${z}`;

/** Insertion-ordered local offsets, not a second string key per superchunk. */
interface Bucket { x0: number; z0: number; cells: number[] }
const localCell = (x: number, z: number) => (x & 15) * BUCKET + (z & 15);

/** Superchunk coordinates bucketed in 16×16 cells so planning never scans the whole directory. */
export class CoordIndex {
  private readonly buckets = new Map<string, Bucket>();

  /** Bounds only grow (removals keep them): they merely clip the scanned range. */
  private minX = Infinity; private maxX = -Infinity;
  private minZ = Infinity; private maxZ = -Infinity;

  constructor(coords: readonly (readonly [number, number])[]) {
    for (const [x, z] of coords) this.add(x, z);
  }

  private bucket(x: number, z: number): Bucket {
    const bx = Math.floor(x / BUCKET), bz = Math.floor(z / BUCKET), key = coordKey(bx, bz);
    let b = this.buckets.get(key);
    if (!b) {
      b = { x0: bx * BUCKET, z0: bz * BUCKET, cells: [] };
      this.buckets.set(key, b);
      this.minX = Math.min(this.minX, b.x0); this.maxX = Math.max(this.maxX, b.x0 + BUCKET - 1);
      this.minZ = Math.min(this.minZ, b.z0); this.maxZ = Math.max(this.maxZ, b.z0 + BUCKET - 1);
    }
    return b;
  }

  add(x: number, z: number): void {
    const { cells } = this.bucket(x, z), cell = localCell(x, z);
    if (!cells.includes(cell)) cells.push(cell);
  }

  /** Replaces the coordinates of shard `(sx, sz)` (interleaved, all inside it) in place: only its 4×4 buckets change. */
  replaceShard(sx: number, sz: number, coords: Int32Array): void {
    const per = SHARD_SPAN / BUCKET;
    for (let bx = sx * per; bx < (sx + 1) * per; bx++) {
      for (let bz = sz * per; bz < (sz + 1) * per; bz++) {
        this.buckets.delete(coordKey(bx, bz));
      }
    }
    // YCR1 already guarantees unique, in-shard coordinates. Preserve first-seen bucket and cell order.
    const local: Bucket[] = [];
    for (let i = 0; i < coords.length; i += 2) {
      const x = coords[i]!, z = coords[i + 1]!;
      const slot = Math.floor((x - sx * SHARD_SPAN) / BUCKET) * per + Math.floor((z - sz * SHARD_SPAN) / BUCKET);
      const b = local[slot] ??= this.bucket(x, z);
      b.cells.push(localCell(x, z));
    }
  }

  /** Only consulted for resident meshes on invalidations, never during the planning scan. */
  has(coord: string): boolean {
    const colon = coord.indexOf(':'), x = Number(coord.slice(0, colon)), z = Number(coord.slice(colon + 1));
    const b = this.buckets.get(coordKey(Math.floor(x / BUCKET), Math.floor(z / BUCKET)));
    return b?.cells.includes(localCell(x, z)) ?? false;
  }

  forEach(minX: number, maxX: number, minZ: number, maxZ: number, fn: (x: number, z: number) => void): void {
    minX = Math.max(minX, this.minX); maxX = Math.min(maxX, this.maxX);
    minZ = Math.max(minZ, this.minZ); maxZ = Math.min(maxZ, this.maxZ);
    if (!(minX <= maxX && minZ <= maxZ)) return;
    const bx0 = Math.floor(minX / BUCKET), bx1 = Math.floor(maxX / BUCKET);
    const bz0 = Math.floor(minZ / BUCKET), bz1 = Math.floor(maxZ / BUCKET);
    const visit = (b: Bucket) => {
      for (const cell of b.cells) {
        const x = b.x0 + (cell >> 4), z = b.z0 + (cell & 15);
        if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) fn(x, z);
      }
    };
    if ((bx1 - bx0 + 1) * (bz1 - bz0 + 1) > this.buckets.size) {
      for (const b of this.buckets.values()) visit(b);
      return;
    }
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let bz = bz0; bz <= bz1; bz++) {
        const b = this.buckets.get(`${bx}:${bz}`);
        if (b) visit(b);
      }
    }
  }
}

/** A span-8 macro tile holding at least one superchunk of the directory. */
interface MacroTile { key: string; mx: number; mz: number }
export const NO_KIDS: readonly MacroTile[] = [];

/**
 * Macro tiles (`span:mx:mz`) holding at least one superchunk of the directory. A span-16 group maps to its
 * existing span-8 children, so planning and display share one quadtree. Updated in place per shard.
 */
export class MacroIndex {
  private readonly tiles = new Map<string, MacroTile[] | null>();
  /** Span-16 group range of the directory: planning never loops outside it (huge or far coordinates). Only grows. */
  readonly bounds = { a0: Infinity, a1: -Infinity, b0: Infinity, b1: -Infinity };

  has(key: string): boolean {
    return this.tiles.has(key);
  }

  get(key: string): MacroTile[] | null | undefined {
    return this.tiles.get(key);
  }

  add(x: number, z: number): void {
    const key = macroKeyOf(8, x, z);
    if (this.tiles.has(key)) return;
    this.tiles.set(key, null);
    const tile = { key, mx: Math.floor(x / 8), mz: Math.floor(z / 8) };
    const a = Math.floor(x / 16), b = Math.floor(z / 16), group = `16:${a}:${b}`;
    const kids = this.tiles.get(group);
    if (kids) {
      kids.push(tile);
      return;
    }
    this.tiles.set(group, [tile]);
    const bounds = this.bounds;
    bounds.a0 = Math.min(bounds.a0, a); bounds.a1 = Math.max(bounds.a1, a);
    bounds.b0 = Math.min(bounds.b0, b); bounds.b1 = Math.max(bounds.b1, b);
  }

  /** Replaces the tiles of shard `(sx, sz)` (its 4×4 span-16 groups and their children) in place. */
  replaceShard(sx: number, sz: number, coords: Int32Array): void {
    const per = SHARD_SPAN / 16;
    for (let a = sx * per; a < (sx + 1) * per; a++) {
      for (let b = sz * per; b < (sz + 1) * per; b++) {
        const group = `16:${a}:${b}`;
        const kids = this.tiles.get(group);
        if (!kids) continue;
        for (const t of kids) this.tiles.delete(t.key);
        this.tiles.delete(group);
      }
    }
    // Up to 64 superchunks name the same span-8 tile. Only the first one needs string keys.
    const side = SHARD_SPAN / 8, mask = SHARD_SPAN - 1;
    const seen = new Uint8Array(side * side);
    for (let i = 0; i < coords.length; i += 2) {
      const x = coords[i]!, z = coords[i + 1]!;
      const slot = ((x & mask) >> 3) * side + ((z & mask) >> 3);
      if (!seen[slot]) { seen[slot] = 1; this.add(x, z); }
    }
  }
}
