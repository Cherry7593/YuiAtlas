import { describe, expect, it } from 'vitest';
import { ByteReader, VARINT_MAX, VmapError, crc32, encodeVarint, zigzagDecode, zigzagEncode } from '../src/vmap/codec';

describe('VMAP primitives', () => {
  it('matches IEEE CRC32 and honors a half-open byte range', () => {
    const text = new TextEncoder().encode('x123456789y');
    expect(crc32(text, 1, 10)).toBe(0xcbf43926);
    expect(crc32(text, 4, 4)).toBe(0);
    expect(crc32(text.subarray(1, 10))).toBe(0xcbf43926);
  });

  const vectors: [number, number[]][] = [
    [0, [0]], [127, [127]], [128, [0x80, 1]], [16383, [0xff, 0x7f]],
    [16384, [0x80, 0x80, 1]], [VARINT_MAX, [0xff, 0xff, 0xff, 0xff, 7]],
  ];
  it.each(vectors)('uses the shortest LEB128 encoding for %i', (value, bytes) => {
    const out = [0xab];
    expect(encodeVarint(value, out)).toBe(out);
    expect(out).toEqual([0xab, ...bytes]);
    const reader = new ByteReader(Uint8Array.from([...out, 0xcd]), 1);
    expect(reader.varint()).toBe(value);
    expect(reader.u8()).toBe(0xcd);
    reader.expectEnd('vector');
  });

  it.each([
    { bytes: [], message: 'truncated varint' },
    { bytes: [0x80], message: 'truncated varint' },
    { bytes: [0x81, 0], message: 'overlong varint' },
    { bytes: [0xff, 0xff, 0xff, 0xff, 8], message: 'varint overflow' },
    { bytes: [0x80, 0x80, 0x80, 0x80, 0x80, 1], message: 'varint overflow' },
  ])('rejects $message for $bytes', ({ bytes, message }) => {
    expect(() => new ByteReader(Uint8Array.from(bytes)).varint()).toThrow(message);
  });

  it.each([-1, 0.5, VARINT_MAX + 1, Infinity, NaN])('rejects encoding %s', (value) => {
    expect(() => encodeVarint(value)).toThrow(VmapError);
  });

  const zigzagVectors: [number, number][] = [[0, 0], [-1, 1], [1, 2], [-2, 3], [-1073741824, 0x7fffffff], [1073741823, 0x7ffffffe]];
  it.each(zigzagVectors)(
    'maps signed delta %i to ZigZag value %i', (delta, encoded) => {
      expect(zigzagEncode(delta)).toBe(encoded);
      expect(zigzagDecode(encoded)).toBe(delta);
    },
  );

  it('reads signed and unsigned little-endian fields inside a byte slice', () => {
    const data = Uint8Array.of(0xab, 0x34, 0x12, 0, 0x80,
      0x78, 0x56, 0x34, 0xf2, 0, 0, 0, 0x80,
      0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0, 0, 0, 0, 0, 0, 0, 0x80, 0x42, 0xcd);
    const r = new ByteReader(data.subarray(1, -1));
    expect(r.u16()).toBe(0x1234);
    expect(r.i16()).toBe(-32768);
    expect(r.u32()).toBe(0xf2345678);
    expect(r.i32()).toBe(-2147483648);
    expect(r.u64()).toBe(0xffffffffffffffffn);
    expect(r.i64()).toBe(-(1n << 63n));
    expect(() => r.expectEnd('fields')).toThrow('fields: 1 trailing bytes');
    expect(() => r.u16()).toThrow(VmapError);
    expect(r.remaining).toBe(1);
    expect(r.slice(1)).toEqual(Uint8Array.of(0x42));
    expect(() => r.u8()).toThrow('truncated');
    r.expectEnd('fields');
  });
});
