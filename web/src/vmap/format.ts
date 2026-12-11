/** VMAP v1 container: header slots, directory, palette and LOD payload decoding (pure, worker-safe). */
import { Decompress } from 'fzstd';
import { ByteReader, VmapError, crc32 } from './codec';

export const MAGIC = 0x50414d56; // "VMAP" little-endian
export const HEADER_SIZE = 128;
export const SLOT_SIZE = 64;
export const ENTRY_SIZE = 40;
export const MAX_BLOCK = 64 * 1024 * 1024;
export const MAX_ENTRIES = 1_000_000;
export const LOD_LEVELS = 5;

export type DimensionId = 0 | 1 | 2;

export interface VmapHeader {
  slot: 0 | 1;
  dimension: DimensionId;
  paletteOffset: bigint;
  paletteSize: number;
  indexOffset: bigint;
  indexCount: number;
  paletteRawSize: number;
  paletteCrc32: number;
  indexCrc32: number;
  generation: bigint;
}

export interface VmapEntry {
  scX: number;
  scZ: number;
  lod: number;
  dataOffset: bigint;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  updatedAtSec: bigint;
}

export interface VmapPalette {
  blockStates: string[];
  biomes: string[];
}

function decodeSlot(bytes: Uint8Array, slot: 0 | 1, length: bigint): VmapHeader | null {
  const raw = bytes.subarray(slot * SLOT_SIZE, (slot + 1) * SLOT_SIZE);
  const r = new ByteReader(raw);
  r.pos = 60;
  if (crc32(raw, 0, 60) !== r.u32()) return null;
  r.pos = 0;
  if (r.u32() !== MAGIC) throw new VmapError('bad magic');
  if (r.u16() !== 1) throw new VmapError('unsupported version');
  if (r.u16() !== 0) throw new VmapError('flags must be 0');
  const dimension = r.u8();
  if (dimension > 2) throw new VmapError('unknown dimension');
  if (r.u8() !== 4) throw new VmapError('superChunkSizeChunks must be 4');
  if (r.u16() !== 0) throw new VmapError('reserved must be 0');
  const h: VmapHeader = {
    slot,
    dimension: dimension as DimensionId,
    paletteOffset: r.u64(),
    paletteSize: r.u32(),
    indexOffset: r.u64(),
    indexCount: r.u32(),
    paletteRawSize: r.u32(),
    paletteCrc32: r.u32(),
    indexCrc32: r.u32(),
    generation: r.u64(),
  };
  if (r.u32() !== 0) throw new VmapError('reserved must be 0');
  const max63 = (1n << 63n) - 1n;
  if (h.generation > max63 || h.paletteOffset > max63 || h.indexOffset > max63) throw new VmapError('offset overflow');
  if (h.generation % 2n !== BigInt(slot)) throw new VmapError('generation parity mismatch');
  if (h.indexCount > MAX_ENTRIES) throw new VmapError('indexCount too large');
  if (h.paletteSize < 1 || h.paletteSize > MAX_BLOCK || h.paletteRawSize < 1 || h.paletteRawSize > MAX_BLOCK)
    throw new VmapError('palette size out of range');
  if (h.paletteOffset < BigInt(HEADER_SIZE) || h.paletteOffset + BigInt(h.paletteSize) !== h.indexOffset)
    throw new VmapError('palette/index layout invalid');
  if (h.indexOffset + BigInt(h.indexCount * ENTRY_SIZE) > length) throw new VmapError('index beyond EOF');
  return h;
}

/**
 * Decodes both 64-byte header slots and returns the valid slot with the highest generation.
 * Slots failing CRC are discarded; a CRC-valid slot violating constraints is an error.
 */
export function decodeHeader(bytes: Uint8Array, length: bigint | number): VmapHeader {
  if (bytes.length < HEADER_SIZE) throw new VmapError('header truncated');
  if (typeof length === 'number' && !Number.isSafeInteger(length)) throw new VmapError('unsafe file length');
  const len = BigInt(length);
  if (len > (1n << 63n) - 1n) throw new VmapError('file length overflow');
  if (len < BigInt(HEADER_SIZE)) throw new VmapError('file shorter than header');
  let best: VmapHeader | null = null;
  for (const slot of [0, 1] as const) {
    const h = decodeSlot(bytes, slot, len);
    if (h && (!best || h.generation > best.generation)) best = h;
  }
  if (!best) throw new VmapError('no valid VMAP header slot');
  return best;
}

export function indexRange(h: VmapHeader): [bigint, number] {
  return [h.indexOffset, h.indexCount * ENTRY_SIZE];
}

export function compareKey(lodA: number, xA: number, zA: number, lodB: number, xB: number, zB: number): number {
  return lodA - lodB || xA - xB || zA - zB;
}

/** Decodes and validates the directory bytes (CRC, ordering, overlap and complete 5-LOD sets). */
export function decodeDirectory(bytes: Uint8Array, h: VmapHeader): VmapEntry[] {
  if (bytes.length !== h.indexCount * ENTRY_SIZE) throw new VmapError('directory length mismatch');
  if (crc32(bytes) !== h.indexCrc32) throw new VmapError('directory CRC32 mismatch');
  const r = new ByteReader(bytes);
  const out: VmapEntry[] = new Array(h.indexCount);
  for (let i = 0; i < h.indexCount; i++) {
    const scX = r.i32();
    const scZ = r.i32();
    const lod = r.u8();
    if (lod > 4 || r.u8() !== 0 || r.u16() !== 0) throw new VmapError('bad directory entry');
    const e: VmapEntry = {
      scX,
      scZ,
      lod,
      dataOffset: r.u64(),
      compressedSize: r.u32(),
      uncompressedSize: r.u32(),
      crc32: r.u32(),
      updatedAtSec: r.i64(),
    };
    if (e.compressedSize < 1 || e.compressedSize > MAX_BLOCK || e.uncompressedSize < 1 || e.uncompressedSize > MAX_BLOCK)
      throw new VmapError('entry size out of range');
    if (e.dataOffset < BigInt(HEADER_SIZE) || e.dataOffset + BigInt(e.compressedSize) > h.paletteOffset)
      throw new VmapError('entry outside payload area');
    if (i > 0) {
      const p = out[i - 1]!;
      if (compareKey(p.lod, p.scX, p.scZ, e.lod, e.scX, e.scZ) >= 0) throw new VmapError('directory unsorted or duplicate');
    }
    out[i] = e;
  }
  const byOffset = [...out].sort((a, b) => (a.dataOffset < b.dataOffset ? -1 : a.dataOffset > b.dataOffset ? 1 : 0));
  let end = BigInt(HEADER_SIZE);
  for (const e of byOffset) {
    if (e.dataOffset < end) throw new VmapError('overlapping frames');
    end = e.dataOffset + BigInt(e.compressedSize);
  }
  if (out.length % LOD_LEVELS !== 0) throw new VmapError('incomplete LOD sets');
  const n = out.length / LOD_LEVELS;
  for (let i = 0; i < out.length; i++) {
    const base = out[i % n]!;
    const e = out[i]!;
    if (e.lod !== Math.floor(i / n) || e.scX !== base.scX || e.scZ !== base.scZ) throw new VmapError('incomplete LOD set');
  }
  return out;
}

/** Binary search of a sorted directory by `(lod, scX, scZ)`. */
export function findEntry(dir: readonly VmapEntry[], lod: number, scX: number, scZ: number): VmapEntry | undefined {
  if (![lod, scX, scZ].every(Number.isInteger)) return undefined;
  let lo = 0;
  let hi = dir.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const e = dir[mid]!;
    const c = compareKey(e.lod, e.scX, e.scZ, lod, scX, scZ);
    if (c === 0) return e;
    if (c < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

function zstdHeader(bytes: Uint8Array) {
  const r = new ByteReader(bytes);
  if (r.remaining < 5) throw new VmapError('zstd frame truncated');
  if (r.u32() !== 0xfd2fb528) throw new VmapError('not a zstd frame');
  const descriptor = r.u8();
  if (descriptor & 0x18) throw new VmapError('invalid zstd frame flags');
  const single = (descriptor & 32) !== 0;
  const dictBytes = [0, 1, 2, 4][descriptor & 3]!;
  const flag = descriptor >> 6;
  const sizeBytes = flag ? 1 << flag : Number(single);
  if (r.remaining < Number(!single) + dictBytes + sizeBytes) throw new VmapError('zstd frame truncated');
  const wd = single ? 0 : r.u8();
  const base = 2 ** (10 + (wd >> 3)); // arithmetic, not a wrapping 32-bit shift
  for (const b of r.slice(dictBytes)) {
    if (b !== 0) throw new VmapError('external zstd dictionary');
  }
  let size = sizeBytes === 0 ? -1 : sizeBytes === 2 ? 256 : 0;
  const field = r.slice(sizeBytes);
  for (let i = 0; i < field.length; i++) size += field[i]! * 256 ** i;
  if (!Number.isSafeInteger(size)) throw new VmapError('zstd size overflow');
  const window = single ? size : base + base / 8 * (wd & 7);
  if (window > MAX_BLOCK) throw new VmapError('zstd window too large');
  return { r, size, window, checksum: (descriptor & 4) !== 0 };
}

/** Zstd frame content size from the frame header, or -1 when absent. */
export function zstdContentSize(bytes: Uint8Array): number {
  return zstdHeader(bytes).size;
}

/** Verifies compressed CRC, frame boundaries, declared AND actually produced output length. */
export function unpack(compressed: Uint8Array, expectedCrc: number, rawSize: number): Uint8Array {
  if (compressed.length < 1 || compressed.length > MAX_BLOCK || !Number.isInteger(rawSize) || rawSize < 1 || rawSize > MAX_BLOCK)
    throw new VmapError('zstd payload size out of range');
  if (crc32(compressed) !== expectedCrc) throw new VmapError('payload CRC32 mismatch');
  const { r, size, window, checksum } = zstdHeader(compressed);
  if (size !== rawSize) throw new VmapError(`zstd content size ${size} != ${rawSize}`);
  // fzstd accepts concatenated/skippable frames and skips the optional checksum field. Locate
  // the last block and its trailer ourselves, before giving any bytes to the decompressor.
  let last: boolean;
  do {
    const block = r.u16() | (r.u8() << 16);
    last = (block & 1) !== 0;
    const type = (block >> 1) & 3;
    const n = block >>> 3;
    if (type === 3 || (type === 2 && n < 2) || n > Math.min(window, 128 * 1024)) throw new VmapError('zstd: invalid block');
    const stored = type === 1 ? 1 : n;
    r.need(stored);
    r.pos += stored;
  } while (!last);
  if (checksum) r.u32();
  r.expectEnd('zstd frame');

  // decompress() may return a zero-padded declared-size buffer on a short frame. Stream into
  // one bounded destination instead, counting the bytes emitted by each decoded block.
  const out = new Uint8Array(rawSize);
  let written = 0;
  try {
    new Decompress((chunk) => {
      if (chunk.length > rawSize - written) throw new VmapError('zstd output exceeds declared size');
      out.set(chunk, written);
      written += chunk.length;
    }).push(compressed, true);
  } catch (e) {
    throw new VmapError(`zstd: ${(e as Error).message}`);
  }
  if (written !== rawSize) throw new VmapError('zstd length mismatch');
  return out;
}

const RESOURCE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const PROPERTY = /^([a-z0-9_.-]+)=[a-z0-9_.-]+$/;
// Preserve a BOM as U+FEFF so the resource grammar rejects it, rather than stripping it.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function validPaletteName(s: string, states: boolean): boolean {
  const bracket = s.indexOf('[');
  if (bracket < 0) return RESOURCE.test(s);
  if (!states || !s.endsWith(']') || !RESOURCE.test(s.slice(0, bracket))) return false;
  let previous = '';
  for (const prop of s.slice(bracket + 1, -1).split(',')) {
    const key = PROPERTY.exec(prop)?.[1];
    if (!key || key <= previous) return false;
    previous = key;
  }
  return true;
}

function readTable(r: ByteReader, states: boolean): string[] {
  const count = r.varint();
  if (count > MAX_ENTRIES || count > r.remaining / 2) throw new VmapError('palette count out of range');
  const out: string[] = new Array(count);
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const len = r.varint();
    if (len < 1 || len > 65535) throw new VmapError('palette string length out of range');
    let s: string;
    try {
      s = utf8.decode(r.slice(len));
    } catch {
      throw new VmapError('palette string not UTF-8');
    }
    if (!validPaletteName(s, states)) throw new VmapError('invalid palette entry');
    if (seen.has(s)) throw new VmapError('duplicate palette entry');
    seen.add(s);
    out[i] = s;
  }
  return out;
}

export function decodePalette(raw: Uint8Array): VmapPalette {
  const r = new ByteReader(raw);
  const blockStates = readTable(r, true);
  const biomes = readTable(r, false);
  r.expectEnd('palette');
  return { blockStates, biomes };
}

/** One LOD0 section in structure-of-arrays form (ids index the global palette). */
export interface Lod0Section {
  localCx: number;
  localCz: number;
  sectionY: number;
  /** `(y*16+z)*16+x`, strictly increasing. */
  positions: Uint16Array;
  states: Uint32Array;
  /** `(sky << 4) | block`. */
  lights: Uint8Array;
  /** 64 biome ids, index `((y>>2)*4+(z>>2))*4+(x>>2)`. */
  biomes: Uint32Array;
}

export function decodeLod0(raw: Uint8Array, stateCount: number, biomeCount: number): Lod0Section[] {
  const r = new ByteReader(raw);
  const count = r.u16();
  if (count > r.remaining / 73) throw new VmapError('section count exceeds payload');
  const out: Lod0Section[] = [];
  const seen = new Set<number>();
  for (let s = 0; s < count; s++) {
    const localCx = r.u8();
    const localCz = r.u8();
    const sectionY = r.i16();
    const n = r.u16();
    if (localCx > 3 || localCz > 3 || n < 1 || n > 4096) throw new VmapError('bad section header');
    const key = sectionY * 16 + localCz * 4 + localCx;
    if (seen.has(key)) throw new VmapError('duplicate section');
    seen.add(key);
    const positions = new Uint16Array(n);
    let p = 0;
    for (let i = 0; i < n; i++) {
      const d = r.varint();
      if (i > 0 && d === 0) throw new VmapError('positions not strictly increasing');
      p += d;
      if (p > 4095) throw new VmapError('position out of range');
      positions[i] = p;
    }
    const states = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const id = r.varint();
      if (id >= stateCount) throw new VmapError('block state id out of range');
      states[i] = id;
    }
    const lights = r.slice(n).slice();
    const biomes = new Uint32Array(64);
    for (let i = 0; i < 64; i++) {
      const id = r.varint();
      if (id >= biomeCount) throw new VmapError('biome id out of range');
      biomes[i] = id;
    }
    out.push({ localCx, localCz, sectionY, positions, states, lights, biomes });
  }
  r.expectEnd('LOD0 payload');
  return out;
}

/**
 * Floating LOD1..4 cell (optional sparse underlay trailer): the cell's column is a deck spanning
 * `[deckBottom, heights[cell]]` that hovers over the real ground / sea surface block at `groundY`.
 */
export interface LodUnderlay {
  cell: number;
  deckBottom: number;
  groundY: number;
  groundState: number;
  groundBiome: number;
  /** `(sky << 4) | block` of the ground block. */
  groundLight: number;
}

/** LOD1..4 grid: `w*w` cells in `gz*w+gx` order. */
export interface LodGrid {
  lod: number;
  width: number;
  heights: Int32Array;
  states: Uint32Array;
  biomes: Uint32Array;
  lights: Uint8Array;
  /** Floating cells in strictly ascending `cell` order; absent (or empty) for grounded frames and legacy files. */
  underlay?: LodUnderlay[];
}

/** ASCII `U`: start of the optional LOD1..4 sparse underlay trailer. */
export const UNDERLAY_MAGIC = 0x55;

export const HEIGHT_MIN = -524288;
export const HEIGHT_MAX = 524287;

export function decodeLodGrid(raw: Uint8Array, lod: number, stateCount: number, biomeCount: number): LodGrid {
  if (!Number.isInteger(lod) || lod < 1 || lod > 4) throw new VmapError('LOD grid level must be 1..4');
  const width = 64 >> lod;
  const n = width * width;
  const r = new ByteReader(raw);
  const heights = new Int32Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const v = r.varint();
    prev += (v >>> 1) ^ -(v & 1);
    if (prev < HEIGHT_MIN || prev > HEIGHT_MAX) throw new VmapError('height out of range');
    heights[i] = prev;
  }
  const states = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const id = r.varint();
    if (id >= stateCount) throw new VmapError('block state id out of range');
    states[i] = id;
  }
  const biomes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const id = r.varint();
    if (id >= biomeCount) throw new VmapError('biome id out of range');
    biomes[i] = id;
  }
  const lights = r.slice(n).slice();
  const grid: LodGrid = { lod, width, heights, states, biomes, lights };
  if (r.remaining > 0) grid.underlay = decodeUnderlay(r, heights, stateCount, biomeCount);
  r.expectEnd('LOD grid payload');
  return grid;
}

function decodeUnderlay(r: ByteReader, heights: Int32Array, stateCount: number, biomeCount: number): LodUnderlay[] {
  const n = heights.length;
  if (r.u8() !== UNDERLAY_MAGIC) throw new VmapError('bad LOD underlay magic');
  const count = r.varint();
  if (count < 1 || count > n || count > r.remaining / 6) throw new VmapError('LOD underlay count out of range');
  const out: LodUnderlay[] = new Array(count);
  let cell = -1;
  for (let k = 0; k < count; k++) {
    const d = r.varint();
    if (cell < 0 ? d >= n : d < 1 || d >= n - cell) throw new VmapError('LOD underlay cells not strictly increasing');
    cell = cell < 0 ? d : cell + d;
    const deckBottom = heights[cell]! - r.varint();
    if (deckBottom < HEIGHT_MIN) throw new VmapError('LOD underlay deck out of range');
    const gap = r.varint();
    const groundY = deckBottom - gap;
    if (gap < 1 || groundY < HEIGHT_MIN) throw new VmapError('LOD underlay ground out of range');
    const groundState = r.varint();
    if (groundState >= stateCount) throw new VmapError('block state id out of range');
    const groundBiome = r.varint();
    if (groundBiome >= biomeCount) throw new VmapError('biome id out of range');
    out[k] = { cell, deckBottom, groundY, groundState, groundBiome, groundLight: r.u8() };
  }
  return out;
}
