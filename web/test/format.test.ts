import { describe, expect, it } from 'vitest';
import { crc32, encodeVarint, zigzagEncode } from '../src/vmap/codec';
import {
  decodeDirectory, decodeHeader, decodeLod0, decodeLodGrid, decodePalette, findEntry, indexRange, unpack,
  zstdContentSize, type VmapEntry,
} from '../src/vmap/format';
import { directoryBytes, join, paletteBytes, rawFrame, sealSlot, snapshot } from './vmapFixture';

describe('VMAP header and directory', () => {
  it('selects the highest generation and falls back only when the new slot CRC fails', () => {
    const old = snapshot(2n);
    const next = snapshot(3n, 1024);
    next.header.set(old.header.subarray(0, 64));
    expect(decodeHeader(next.header, next.file.length)).toMatchObject({ slot: 1, generation: 3n });
    next.header[124] = next.header[124]! ^ 1;
    expect(decodeHeader(next.header, next.file.length)).toMatchObject({ slot: 0, generation: 2n });
    expect(() => decodeHeader(new Uint8Array(128), next.file.length)).toThrow('no valid VMAP header slot');
  });

  const invalidSlots: { field: number; value: number; message: string }[] = [
    { field: 0, value: 0, message: 'bad magic' },
    { field: 4, value: 2, message: 'unsupported version' },
    { field: 6, value: 1, message: 'flags must be 0' },
    { field: 8, value: 3, message: 'unknown dimension' },
    { field: 9, value: 3, message: 'superChunkSizeChunks must be 4' },
    { field: 56, value: 1, message: 'reserved must be 0' },
    { field: 48, value: 2, message: 'generation parity mismatch' },
    { field: 55, value: 128, message: 'offset overflow' },
    { field: 34, value: 255, message: 'indexCount too large' },
    { field: 23, value: 5, message: 'palette size out of range' },
    { field: 24, value: 0, message: 'palette/index layout invalid' },
  ];
  it.each(invalidSlots)('rejects a CRC-valid slot with $message instead of falling back', ({ field, value, message }) => {
    const f = snapshot(1n);
    f.header.set(snapshot().header.subarray(0, 64));
    f.header[64 + field] = value;
    sealSlot(f.header, 1);
    expect(() => decodeHeader(f.header, f.file.length)).toThrow(message);
  });

  it('rejects truncated headers and directories extending beyond EOF', () => {
    const f = snapshot();
    expect(() => decodeHeader(f.header.subarray(0, 127), f.file.length)).toThrow('header truncated');
    expect(() => decodeHeader(f.header, 127n)).toThrow('file shorter than header');
    expect(() => decodeHeader(f.header, f.file.length - 1)).toThrow('index beyond EOF');
  });

  it('decodes signed keys and timestamps, and binary searches by LOD, X, Z', () => {
    const f = snapshot(0n, 0, [[-2, -7], [-2, 3], [1, -5]]);
    const h = decodeHeader(f.header, f.file.length);
    expect(indexRange(h)).toEqual([BigInt(f.file.length - f.directory.length), f.directory.length]);
    const entries = decodeDirectory(f.directory, h);
    expect(entries).toEqual(f.entries);
    expect(findEntry(entries, 0, -2, -7)).toEqual(f.entries[0]);
    expect(findEntry(entries, 4, 1, -5)).toEqual(f.entries.at(-1));
    expect(findEntry(entries, 4, -2, 3)?.updatedAtSec).toBe(-12n);
    expect(findEntry(entries, 2, -2, 0)).toBeUndefined();
    expect(findEntry([], 0, 0, 0)).toBeUndefined();
  });

  it('checks directory length and CRC before parsing entries', () => {
    const f = snapshot();
    const h = decodeHeader(f.header, f.file.length);
    expect(() => decodeDirectory(f.directory.subarray(1), h)).toThrow('directory length mismatch');
    f.directory[0] = 0;
    expect(() => decodeDirectory(f.directory, h)).toThrow('directory CRC32 mismatch');
    const empty = snapshot(0n, 0, []);
    expect(decodeDirectory(empty.directory, decodeHeader(empty.header, empty.file.length))).toEqual([]);
  });

  const invalidDirectories: { message: string; change: (entries: VmapEntry[]) => void }[] = [
    { message: 'directory unsorted or duplicate', change: (e) => { [e[0], e[1]] = [e[1]!, e[0]!]; } },
    { message: 'directory unsorted or duplicate', change: (e) => { e[1] = { ...e[0]! }; } },
    { message: 'entry size out of range', change: (e) => { e[0]!.compressedSize = 0; } },
    { message: 'entry size out of range', change: (e) => { e[0]!.uncompressedSize = 64 * 1024 * 1024 + 1; } },
    { message: 'entry outside payload area', change: (e) => { e[0]!.dataOffset = 127n; } },
    { message: 'overlapping frames', change: (e) => { e[1]!.dataOffset = e[0]!.dataOffset + 1n; } },
    { message: 'incomplete LOD sets', change: (e) => { e.pop(); } },
    { message: 'incomplete LOD set', change: (e) => { e[4]!.scZ++; } },
    { message: 'bad directory entry', change: (e) => { e[4]!.lod = 5; } },
  ];
  it.each(invalidDirectories)('rejects $message even with a fresh directory CRC', ({ message, change }) => {
    const f = snapshot();
    const h = decodeHeader(f.header, f.file.length);
    change(f.entries);
    const directory = directoryBytes(f.entries);
    expect(() => decodeDirectory(directory, { ...h, indexCount: f.entries.length, indexCrc32: crc32(directory) })).toThrow(message);
  });
});

describe('VMAP Zstandard and palette', () => {
  it('verifies compressed CRC and raw length before exposing decompressed bytes', () => {
    const raw = Uint8Array.of(1, 2, 3);
    const frame = rawFrame(raw);
    expect(zstdContentSize(frame)).toBe(3);
    expect(unpack(frame, crc32(frame), raw.length)).toEqual(raw);
    expect(() => unpack(frame, crc32(frame) ^ 1, raw.length)).toThrow('payload CRC32 mismatch');
    expect(() => unpack(frame, crc32(frame), 4)).toThrow('zstd content size 3 != 4');
    const invalidBlock = frame.slice();
    invalidBlock[6] = 0x1f; // reserved Zstd block type 3
    expect(() => unpack(invalidBlock, crc32(invalidBlock), 3)).toThrow(/^zstd:/);
    expect(() => zstdContentSize(frame.subarray(0, 5))).toThrow('zstd frame truncated');
    expect(() => zstdContentSize(new Uint8Array(9))).toThrow('not a zstd frame');
  });

  it('reads two-byte content sizes and supports RLE blocks', () => {
    const f = snapshot();
    const frame = f.frames[2]!; // LOD2: 16×16, four bytes per cell in this fixture
    expect(zstdContentSize(frame)).toBe(1024);
    expect(unpack(frame, crc32(frame), 1024)).toEqual(new Uint8Array(1024));
    expect(zstdContentSize(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0, 0))).toBe(-1);
  });

  it('preserves block-state properties and biome ID order', () => {
    const blockStates = ['minecraft:air', 'minecraft:oak_log[axis=y]'];
    const biomes = ['minecraft:plains', 'custom:world/forest'];
    expect(decodePalette(paletteBytes(blockStates, biomes))).toEqual({ blockStates, biomes });
    expect(decodePalette(Uint8Array.of(0, 0))).toEqual({ blockStates: [], biomes: [] });
  });

  it.each([
    { bytes: Uint8Array.of(1, 1, 0xff, 0), message: 'not UTF-8' },
    { bytes: Uint8Array.of(1, 0, 0), message: 'string length out of range' },
    { bytes: Uint8Array.of(127, 0, 0), message: 'count out of range' },
    { bytes: paletteBytes(['minecraft:Stone'], []), message: 'invalid palette entry' },
    { bytes: paletteBytes([], ['minecraft:plains[foo=bar]']), message: 'invalid palette entry' },
    { bytes: paletteBytes(['minecraft:air', 'minecraft:air'], []), message: 'duplicate palette entry' },
    { bytes: Uint8Array.of(0, 0, 4), message: 'trailing bytes' },
  ])('rejects palette $message', ({ bytes, message }) => {
    expect(() => decodePalette(bytes)).toThrow(message);
  });
});

function section(deltas = [0, 4095], states = [1, 0], biome = 1) {
  return Uint8Array.from([3, 0, 0x00, 0x80, 2, 0, ...deltas.flatMap((d) => encodeVarint(d)),
    ...states, 0xf2, 0x0e, ...new Uint8Array(64).fill(biome)]);
}

function grid(heights: readonly number[], state = 1, biome = 1) {
  const n = heights.length;
  return Uint8Array.from([...heights.flatMap((h, i) => encodeVarint(zigzagEncode(h - (i === 0 ? 0 : heights[i - 1]!)))),
    ...new Uint8Array(n).fill(state), ...new Uint8Array(n).fill(biome), ...new Uint8Array(n).fill(0x7b)]);
}

describe('VMAP LOD payloads', () => {
  it('decodes typed LOD0 columns with negative section Y and both position limits', () => {
    expect(decodeLod0(Uint8Array.of(0, 0), 0, 0)).toEqual([]);
    expect(decodeLod0(join(Uint8Array.of(1, 0), section()), 2, 2)).toEqual([{
      localCx: 3, localCz: 0, sectionY: -32768,
      positions: Uint16Array.of(0, 4095), states: Uint32Array.of(1, 0), lights: Uint8Array.of(0xf2, 0x0e),
      biomes: new Uint32Array(64).fill(1),
    }]);
  });

  it.each([
    { bytes: join(Uint8Array.of(1, 0), section([1, 0])), message: 'positions not strictly increasing' },
    { bytes: join(Uint8Array.of(1, 0), section([0, 4096])), message: 'position out of range' },
    { bytes: join(Uint8Array.of(1, 0), section([0, 1], [2, 0])), message: 'block state id out of range' },
    { bytes: join(Uint8Array.of(1, 0), section([0, 1], [1, 0], 2)), message: 'biome id out of range' },
    { bytes: join(Uint8Array.of(2, 0), section(), section()), message: 'duplicate section' },
    { bytes: join(Uint8Array.of(1, 0, 4), section().subarray(1)), message: 'bad section header' },
    { bytes: Uint8Array.of(1, 0), message: 'section count exceeds payload' },
    { bytes: join(Uint8Array.of(1, 0), section().subarray(0, -1)), message: 'truncated varint' },
    { bytes: join(Uint8Array.of(1, 0), section(), Uint8Array.of(0)), message: 'trailing bytes' },
  ])('rejects LOD0 $message', ({ bytes, message }) => {
    expect(() => decodeLod0(bytes, 2, 2)).toThrow(message);
  });

  it.each([1, 2, 3, 4])('decodes the LOD%i dimensions and carries signed deltas across rows', (lod) => {
    const width = 64 / 2 ** lod;
    const heights = new Int32Array(width * width).fill(3);
    heights[width - 1] = -524288;
    heights[width] = 524287;
    const out = decodeLodGrid(grid([...heights]), lod, 2, 2);
    expect(out).toEqual({ lod, width, heights, states: new Uint32Array(heights.length).fill(1),
      biomes: new Uint32Array(heights.length).fill(1), lights: new Uint8Array(heights.length).fill(0x7b) });
  });

  const heights = new Array<number>(16).fill(0);
  it.each([
    { bytes: grid(heights), lod: 0, message: 'LOD grid level must be 1..4' },
    { bytes: grid(heights), lod: 5, message: 'LOD grid level must be 1..4' },
    { bytes: grid([-524289, ...heights.slice(1)]), lod: 4, message: 'height out of range' },
    { bytes: grid([524287, 524288, ...heights.slice(2)]), lod: 4, message: 'height out of range' },
    { bytes: grid(heights, 2), lod: 4, message: 'block state id out of range' },
    { bytes: grid(heights, 1, 2), lod: 4, message: 'biome id out of range' },
    { bytes: grid(heights).subarray(0, -1), lod: 4, message: 'truncated' },
    { bytes: join(grid(heights), Uint8Array.of(0)), lod: 4, message: 'bad LOD underlay magic' },
  ])('rejects grid $message', ({ bytes, lod, message }) => {
    expect(() => decodeLodGrid(bytes, lod, 2, 2)).toThrow(message);
  });
});

describe('VMAP LOD1..4 sparse underlay trailer', () => {
  // Same vector as core PayloadUnderlayTest and addons/rust vmap tests: tops 70, cell 3 = 100, cell 9 = 90.
  const tops = new Array<number>(16).fill(70);
  tops[3] = 100;
  tops[9] = 90;
  const trailer = Uint8Array.of(0x55, 2, 3, 5, 33, 1, 1, 0xe0, 6, 0, 26, 2, 0, 0x30);

  it('keeps legacy frames free of underlay and decodes the appended records', () => {
    expect(decodeLodGrid(grid(tops), 4, 3, 2).underlay).toBeUndefined();
    const out = decodeLodGrid(join(grid(tops), trailer), 4, 3, 2);
    expect([...out.heights]).toEqual(tops);
    expect(out.underlay).toEqual([
      { cell: 3, deckBottom: 95, groundY: 62, groundState: 1, groundBiome: 1, groundLight: 0xe0 },
      { cell: 9, deckBottom: 90, groundY: 64, groundState: 2, groundBiome: 0, groundLight: 0x30 },
    ]);
  });

  const corrupt = (at: number, v: number) => {
    const t = trailer.slice();
    t[at] = v;
    return join(grid(tops), t);
  };
  it.each([
    { bytes: corrupt(0, 0x56), message: 'bad LOD underlay magic' },
    { bytes: corrupt(1, 0), message: 'LOD underlay count out of range' },
    { bytes: corrupt(1, 17), message: 'LOD underlay count out of range' },
    { bytes: corrupt(2, 16), message: 'not strictly increasing' },
    { bytes: corrupt(8, 0), message: 'not strictly increasing' },
    { bytes: corrupt(8, 13), message: 'not strictly increasing' },
    { bytes: corrupt(4, 0), message: 'LOD underlay ground out of range' },
    { bytes: corrupt(5, 3), message: 'block state id out of range' },
    { bytes: corrupt(6, 2), message: 'biome id out of range' },
    { bytes: join(grid(tops), trailer.subarray(0, -1)), message: 'LOD underlay count out of range' },
    { bytes: join(grid(tops), trailer, Uint8Array.of(0)), message: 'trailing bytes' },
    { bytes: join(grid(tops), Uint8Array.of(0x55)), message: 'truncated' },
    { bytes: join(grid(new Array<number>(16).fill(-524288)), Uint8Array.of(0x55, 1, 0, 1, 1, 0, 0, 0)), message: 'LOD underlay deck out of range' },
  ])('rejects underlay: $message', ({ bytes, message }) => {
    expect(() => decodeLodGrid(bytes, 4, 3, 2)).toThrow(message);
  });
});
