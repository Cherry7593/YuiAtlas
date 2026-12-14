/**
 * YMCR v1: one `/macro` response packing the raw VMAP frames of up to span×span neighbouring superchunks at
 * one far LOD (docs/http-api-v1.md §5.5). Pure and worker-safe; frames are still checked by `unpack`.
 */
import { ByteReader, VmapError } from './codec';
import { MAX_BLOCK } from './format';

export const MACRO_MAGIC = 0x5243_4d59; // "YMCR" little-endian
export const MACRO_VERSION = 1;
export const MACRO_HEADER_SIZE = 18;
const MACRO_RECORD_HEADER_SIZE = 14;
/** Response cap enforced by the server (header included). */
export const MACRO_MAX_BYTES = 16 * 1024 * 1024;
export const MACRO_LODS: readonly number[] = [1, 2, 3, 4];
export const MACRO_SPANS: readonly number[] = [8, 16];

interface MacroRecord {
  localX: number;
  localZ: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  /** View into the response bytes (one complete Zstd frame). */
  bytes: Uint8Array;
}

interface MacroPacket {
  lod: number;
  span: number;
  mx: number;
  mz: number;
  records: MacroRecord[];
}

interface MacroExpect {
  lod: number;
  span: number;
  mx: number;
  mz: number;
}

/** Strict decode: magic, version, parameters (and the requested ones), record bounds, uniqueness and exact end. */
export function decodeMacro(bytes: Uint8Array, expect?: MacroExpect): MacroPacket {
  return parseMacro(bytes, expect, true);
}

/** Cache admission checks the exact same bounds and headers without materialising worker-only records. */
export function validateMacro(bytes: Uint8Array, expect: MacroExpect): void {
  parseMacro(bytes, expect, false);
}

function parseMacro(bytes: Uint8Array, expect: MacroExpect | undefined, collect: boolean): MacroPacket {
  if (bytes.length > MACRO_MAX_BYTES) throw new VmapError('macro packet too large');
  const r = new ByteReader(bytes);
  if (r.remaining < MACRO_HEADER_SIZE) throw new VmapError('macro header truncated');
  if (r.u32() !== MACRO_MAGIC) throw new VmapError('bad macro magic');
  if (r.u8() !== MACRO_VERSION) throw new VmapError('unsupported macro version');
  const lod = r.u8();
  const span = r.u8();
  if (!MACRO_LODS.includes(lod)) throw new VmapError('macro lod must be 1..4');
  if (!MACRO_SPANS.includes(span)) throw new VmapError('macro span must be 8 or 16');
  if (r.u8() !== 0) throw new VmapError('macro reserved must be 0');
  const mx = r.i32();
  const mz = r.i32();
  const count = r.u16();
  if (count > span * span) throw new VmapError('macro count exceeds span²');
  if (expect && (expect.lod !== lod || expect.span !== span || expect.mx !== mx || expect.mz !== mz))
    throw new VmapError('macro packet does not match the request');
  const seen = new Uint8Array(span * span);
  const records: MacroRecord[] = new Array(collect ? count : 0);
  for (let i = 0; i < count; i++) {
    if (r.remaining < MACRO_RECORD_HEADER_SIZE) throw new VmapError('macro record truncated');
    const localX = r.u8();
    const localZ = r.u8();
    if (localX >= span || localZ >= span) throw new VmapError('macro local coordinate out of range');
    const cell = localZ * span + localX;
    if (seen[cell]) throw new VmapError('duplicate macro record');
    seen[cell] = 1;
    const compressedSize = r.u32();
    const uncompressedSize = r.u32();
    const crc32 = r.u32();
    if (compressedSize < 1 || compressedSize > MAX_BLOCK || uncompressedSize < 1 || uncompressedSize > MAX_BLOCK)
      throw new VmapError('macro frame size out of range');
    if (collect) records[i] = { localX, localZ, compressedSize, uncompressedSize, crc32, bytes: r.slice(compressedSize) };
    else { r.need(compressedSize); r.pos += compressedSize; }
  }
  r.expectEnd('macro packet');
  return { lod, span, mx, mz, records };
}

/** Macro span used for a far LOD: LOD4 tiles cover 16×16 superchunks, LOD2/3 tiles 8×8. */
export function macroSpanFor(lod: number): number {
  return lod >= 4 ? 16 : 8;
}
