import { crc32 } from '../src/vmap/codec';
import type { VmapEntry } from '../src/vmap/format';

export function join(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** Single-segment Zstandard frame, one last uncompressed block, no checksum or dictionary. */
export function rawFrame(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  if (raw.length > 255) throw new RangeError('fixture needs a one-byte frame content size');
  const block = (raw.length << 3) | 1;
  return join(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x20, raw.length, block & 255, block >> 8, 0), raw);
}

/** `[u32 rawSize, u32 crc32]` + one Zstd frame, like `/palette` and `/frame`. */
export function packed(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  const frame = rawFrame(raw);
  const out = new Uint8Array(8 + frame.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, raw.length, true);
  v.setUint32(4, crc32(frame), true);
  out.set(frame, 8);
  return out;
}

export function paletteBytes(blockStates: readonly string[], biomes: readonly string[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const table = (strings: readonly string[]) => {
    if (strings.length > 127) throw new RangeError('fixture table count must fit in one byte');
    return join(Uint8Array.of(strings.length), ...strings.map((s) => {
      const bytes = encoder.encode(s);
      if (bytes.length > 127) throw new RangeError('fixture string length must fit in one byte');
      return join(Uint8Array.of(bytes.length), bytes);
    }));
  };
  return join(table(blockStates), table(biomes));
}

export function directoryBytes(entries: readonly VmapEntry[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(entries.length * 40);
  const v = new DataView(bytes.buffer);
  entries.forEach((e, i) => {
    const o = i * 40;
    v.setInt32(o, e.scX, true);
    v.setInt32(o + 4, e.scZ, true);
    v.setUint8(o + 8, e.lod);
    v.setBigUint64(o + 12, e.dataOffset, true);
    v.setUint32(o + 20, e.compressedSize, true);
    v.setUint32(o + 24, e.uncompressedSize, true);
    v.setUint32(o + 28, e.crc32, true);
    v.setBigInt64(o + 32, e.updatedAtSec, true);
  });
  return bytes;
}

/** YCR1 coordinate list: ASCII magic, LE u32 count, LE i32 (dx, dz) pairs relative to the previous coordinate. */
export function coordsBytes(chunks: readonly (readonly [number, number])[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(8 + 8 * chunks.length);
  const v = new DataView(bytes.buffer);
  bytes.set([0x59, 0x43, 0x52, 0x31]);
  v.setUint32(4, chunks.length, true);
  let px = 0, pz = 0;
  chunks.forEach(([x, z], i) => {
    v.setInt32(8 + 8 * i, (x - px) | 0, true);
    v.setInt32(12 + 8 * i, (z - pz) | 0, true);
    px = x;
    pz = z;
  });
  return bytes;
}

export function sealSlot(header: Uint8Array, slot: number): void {
  const start = slot * 64;
  new DataView(header.buffer, header.byteOffset, header.byteLength)
    .setUint32(start + 60, crc32(header, start, start + 60), true);
}

export function snapshot(generation = 0n, padding = 0, chunks: readonly (readonly [number, number])[] = [[-2, 3]]) {
  const header = new Uint8Array(128);
  const frames: Uint8Array<ArrayBuffer>[] = [];
  const entries: VmapEntry[] = [];
  let offset = 128 + padding;
  for (let lod = 0; lod < 5; lod++) {
    for (const [scX, scZ] of chunks) {
      // LOD0 has zero sections. A far-LOD grid uses zero deltas, ids and light.
      const raw = new Uint8Array(lod === 0 ? 2 : 4 * (64 >> lod) ** 2);
      // Larger zero grids use a Zstd RLE block with a two-byte content size.
      const size = raw.length - 256;
      const block = (raw.length << 3) | 3;
      const frame = raw.length < 256 ? rawFrame(raw) :
        Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x60, size & 255, size >> 8, block & 255, block >> 8, 0, 0);
      frames.push(frame);
      entries.push({ scX, scZ, lod, dataOffset: BigInt(offset), compressedSize: frame.length,
        uncompressedSize: raw.length, crc32: crc32(frame), updatedAtSec: -12n });
      offset += frame.length;
    }
  }
  const palette = { blockStates: ['minecraft:air'], biomes: ['minecraft:plains'] };
  const paletteRaw = paletteBytes(palette.blockStates, palette.biomes);
  const packedPalette = rawFrame(paletteRaw);
  const directory = directoryBytes(entries);
  const slot = Number(generation % 2n);
  const v = new DataView(header.buffer, slot * 64, 64);
  v.setUint32(0, 0x50414d56, true);
  v.setUint16(4, 1, true);
  v.setUint8(9, 4);
  v.setBigUint64(12, BigInt(offset), true);
  v.setUint32(20, packedPalette.length, true);
  v.setBigUint64(24, BigInt(offset + packedPalette.length), true);
  v.setUint32(32, entries.length, true);
  v.setUint32(36, paletteRaw.length, true);
  v.setUint32(40, crc32(packedPalette), true);
  v.setUint32(44, crc32(directory), true);
  v.setBigUint64(48, generation, true);
  sealSlot(header, slot);
  const file = join(header, new Uint8Array(padding), ...frames, packedPalette, directory);
  const paletteRange = `bytes=${offset}-${offset + packedPalette.length - 1}`;
  const directoryRange = `bytes=${offset + packedPalette.length}-${file.length - 1}`;
  return {
    file, header, directory, entries, frames, palette, paletteRange, directoryRange, coords: coordsBytes(chunks),
    etag: `"g${generation}"`,
  };
}

export function frameRange(e: VmapEntry): string {
  return `bytes=${e.dataOffset}-${e.dataOffset + BigInt(e.compressedSize) - 1n}`;
}
