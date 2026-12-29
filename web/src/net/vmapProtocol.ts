/** Shared VMAP packet formats, pin keys and cancellation semantics. */
import { MAX_BLOCK, compareKey, type VmapEntry } from '../vmap/format';
import { HttpError } from './api';

export class StaleSnapshotError extends Error {
  constructor(message = 'VMAP snapshot changed (412)') {
    super(message);
    this.name = 'StaleSnapshotError';
  }
}

export class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
  }
}

/** One macro tile of a first-view prefetch (the same parameters `fetchMacro` takes). */
export interface PrefetchTile { lod: number; span: number; mx: number; mz: number }

/** One `/macro` response (YMCR v1 bytes, decoded and meshed in a worker). */
export interface MacroData {
  lod: number;
  span: number;
  mx: number;
  mz: number;
  bytes: ArrayBuffer;
  etag: string;
  snapshot: number;
}

export interface FrameData {
  entry: VmapEntry;
  bytes: ArrayBuffer;
  etag: string;
  snapshot: number;
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Waits for `p` but gives up as soon as `signal` aborts. */
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new CancelledError());
    signal.addEventListener('abort', abort, { once: true });
    p.then(v => { signal.removeEventListener('abort', abort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', abort); reject(e instanceof Error ? e : new Error(String(e))); });
  });
}

export const checked = (signal: AbortSignal) => { if (signal.aborted) throw new CancelledError(); };

/** A different snapshot always has a different URL. */
export function versioned(url: string, etag: string, extra = ''): string {
  const [path, query] = url.split('?', 2) as [string, string | undefined];
  const v = `v=${encodeURIComponent(etag.replace(/"/g, ''))}`;
  return `${path}?${[query, extra, v].filter(Boolean).join('&')}`;
}

export interface FrameCoords { lod: number; scX: number; scZ: number }

export function frameUrl(base: string, etag: string, q: FrameCoords): string {
  return versioned(base, etag, `lod=${q.lod}&x=${q.scX}&z=${q.scZ}`);
}

export function macroUrl(base: string, etag: string, t: PrefetchTile): string {
  return versioned(base, etag, `lod=${t.lod}&mx=${t.mx}&mz=${t.mz}&span=${t.span}`);
}

export function shardCoordsUrl(base: string, etag: string, x: number, z: number): string {
  return versioned(base, etag, `sx=${x}&sz=${z}`);
}

const YCR1 = 0x59435231; // ASCII "YCR1" read big-endian

/**
 * YCR1: ASCII `YCR1`, LE u32 count, then `count` pairs of LE i32 (deltaX, deltaZ), each relative to the
 * previous coordinate (initially 0,0) with i32 wrap-around; same order as the LOD0 directory entries.
 * Returns null for anything else (wrong magic/count/length, unsorted or duplicate coordinates).
 */
export function decodeCoords(bytes: Uint8Array, count: number): Int32Array | null {
  if (bytes.length !== 8 + 8 * count) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, false) !== YCR1 || v.getUint32(4, true) !== count) return null;
  const out = new Int32Array(2 * count);
  let x = 0, z = 0;
  for (let i = 0; i < count; i++) {
    x = (x + v.getInt32(8 + 8 * i, true)) | 0;
    z = (z + v.getInt32(12 + 8 * i, true)) | 0;
    if (i > 0 && compareKey(0, out[2 * i - 2]!, out[2 * i - 1]!, 0, x, z) >= 0) return null;
    out[2 * i] = x;
    out[2 * i + 1] = z;
  }
  return out;
}

export function frameData(q: FrameCoords, body: Uint8Array<ArrayBuffer>, etag: string, snapshot: number): FrameData {
  if (body.length <= 8) throw new HttpError(200, 'short frame body');
  const v = new DataView(body.buffer, body.byteOffset, 8);
  const uncompressedSize = v.getUint32(0, true), crc32 = v.getUint32(4, true);
  if (!uncompressedSize || uncompressedSize > MAX_BLOCK) throw new HttpError(200, 'invalid frame rawSize');
  const entry = { scX: q.scX, scZ: q.scZ, lod: q.lod, dataOffset: 0n, compressedSize: body.length - 8, uncompressedSize, crc32, updatedAtSec: 0n };
  return { entry, bytes: body.slice(8).buffer, etag, snapshot };
}
