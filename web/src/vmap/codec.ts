/** VMAP v1 primitive codecs: IEEE CRC32, shortest unsigned LEB128, ZigZag, little-endian reader. */

export class VmapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VmapError';
  }
}

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** IEEE / ISO-HDLC CRC32 (reflected 0xEDB88320, init and xorout 0xffffffff). */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export const VARINT_MAX = 0x7fffffff;

/** Little-endian cursor over a byte slice with strict bounds checks. */
export class ByteReader {
  readonly view: DataView;
  pos: number;

  constructor(readonly bytes: Uint8Array, pos = 0) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = pos;
  }

  get remaining(): number {
    return this.bytes.length - this.pos;
  }

  need(n: number): void {
    if (n < 0 || this.pos + n > this.bytes.length) throw new VmapError(`truncated: need ${n} at ${this.pos}`);
  }

  u8(): number {
    this.need(1);
    return this.bytes[this.pos++]!;
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  i64(): bigint {
    this.need(8);
    const v = this.view.getBigInt64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /** Shortest unsigned LEB128 in `0..0x7fffffff`; rejects overflow, truncation and overlong forms. */
  varint(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      if (this.pos >= this.bytes.length) throw new VmapError('truncated varint');
      const b = this.bytes[this.pos++]!;
      const group = b & 0x7f;
      if (i === 4 && group > 0x07) throw new VmapError('varint overflow');
      result += group * 2 ** shift;
      if ((b & 0x80) === 0) {
        if (i > 0 && group === 0) throw new VmapError('overlong varint');
        return result;
      }
      shift += 7;
    }
    throw new VmapError('varint overflow');
  }

  slice(n: number): Uint8Array {
    this.need(n);
    const s = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return s;
  }

  expectEnd(what: string): void {
    if (this.pos !== this.bytes.length) throw new VmapError(`${what}: ${this.bytes.length - this.pos} trailing bytes`);
  }
}

/** Shortest unsigned LEB128 encoding (for tests and tooling). */
export function encodeVarint(value: number, out: number[] = []): number[] {
  if (!Number.isInteger(value) || value < 0 || value > VARINT_MAX) throw new VmapError(`varint out of range: ${value}`);
  let v = value;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return out;
}

export function zigzagEncode(d: number): number {
  return d >= 0 ? 2 * d : -2 * d - 1;
}

export function zigzagDecode(v: number): number {
  return (v >>> 1) ^ -(v & 1);
}
