import { describe, expect, it } from 'vitest';
import { Api, type FetchFn } from '../src/net/api';
import { CancelledError, VmapClient, decodeCoords, type SnapshotChange, type VmapClientOptions } from '../src/net/vmapClient';
import { unpack } from '../src/vmap/format';
import { coordsBytes, frameRange, snapshot } from './vmapFixture';

const URL = '/api/v1/worlds/world/map.vmap';
const HEADER = 'bytes=0-127';

type Fixture = ReturnType<typeof snapshot>;
interface RangeCall {
  url: string;
  range: string | null;
  match: string | null;
  cache: RequestCache | undefined;
  signal: AbortSignal | null | undefined;
}
type Respond = (call: RangeCall, f: Fixture) => Response | Promise<Response> | undefined;

function rangeResponse(call: RangeCall, f: Fixture): Response {
  const range = /^bytes=(\d+)-(\d+)$/.exec(call.range ?? '');
  if (!range) throw new Error(`unexpected test range: ${call.range}`);
  const start = Number(range[1]);
  const end = Number(range[2]);
  if (call.match !== null && call.match !== f.etag) return new Response(null, { status: 412 });
  if (start > end || end >= f.file.length) throw new Error(`range outside fixture: ${call.range}`);
  return new Response(f.file.slice(start, end + 1), {
    status: 206, headers: { ETag: f.etag, 'Content-Range': `bytes ${start}-${end}/${f.file.length}` },
  });
}

function setup(f: Fixture, options: VmapClientOptions = {}) {
  const calls: RangeCall[] = [];
  const changes: SnapshotChange[] = [];
  const invalidations: number[] = [];
  const sleeps: number[] = [];
  const server: { file: Fixture; respond?: Respond } = { file: f };
  const fetchFn: FetchFn = async (url, init) => {
    const headers = new Headers(init?.headers);
    const call = { url: url.replace(/[?&]v=[^&]*$/, ''), range: headers.get('Range'), match: headers.get('If-Match'), cache: init?.cache, signal: init?.signal };
    calls.push(call);
    return server.respond?.(call, server.file) ?? rangeResponse(call, server.file);
  };
  // These Range-protocol tests pin the map.vmap directory path; /index and /coords have their own tests.
  // The /shards probe is disabled here: sharded worlds are covered by shardedClient.test.ts.
  const client = new VmapClient(URL, fetchFn, { indexUrl: null, coordsUrl: null, frameUrl: null, shardsUrl: null, sleep: async (ms) => { sleeps.push(ms); }, ...options });
  client.onChange((c) => changes.push(c));
  client.onInvalidate((s) => invalidations.push(s));
  const ranges = () => calls.map(({ range, match }) => [range, match]);
  return { client, server, calls, changes, invalidations, sleeps, ranges };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

async function until(done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i++) await flush();
  expect(done()).toBe(true);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}

function metadataRanges(f: Fixture) {
  return [[HEADER, null], [f.paletteRange, f.etag], [f.directoryRange, f.etag]];
}

describe('metadata reconciliation', () => {
  it('does not reset a newer partial snapshot when an older meta response arrives', async () => {
    const before = snapshot(0n), after = snapshot(1n);
    const { client, server, changes, invalidations } = setup(before);
    await client.open();
    const meta = deferred<string>();
    const delivered = meta.promise.then(client.metaReconciler());
    server.file = after;
    await client.mapUpdated(after.etag, [[-2, 3]]);
    meta.resolve(before.etag);
    await delivered;
    expect(client.etag).toBe(after.etag);
    expect(changes.map(c => c.kind)).toEqual(['open', 'partial']);
    expect(invalidations).toEqual([]);
    await client.metaReconciler()(before.etag); // a stable epoch still reconciles a missed update
    expect(invalidations).toHaveLength(1);
  });
  it('identifies baked bytes by the response ETag, not the requested meta hash', async () => {
    const api = new Api('https://fixture.invalid/sub/', async () => Response.json({ atlases: [{ sha256: 'aa' }] }, { headers: { ETag: '"B"' } }));
    expect(await api.baked('A')).toEqual({ hash: 'B', json: { atlases: [{ sha256: 'aa', url: 'https://fixture.invalid/sub/api/v1/resources/atlas/0.png?v=B' }] } });
  });
});

describe('VMAP HTTP Range handshake', () => {
  it('shares concurrent opens and pins metadata and frames to the strong ETag', async () => {
    const f = snapshot(4n);
    const { client, calls, changes, ranges } = setup(f);
    const opening = client.open();
    expect(client.open()).toBe(opening);
    await opening;
    expect(client.state).toBe('ready');
    expect(client.length).toBe(BigInt(f.file.length));
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(client.palette).toEqual(f.palette);
    expect(changes).toEqual([{ kind: 'open', superChunks: [], snapshot: 1, etag: f.etag }]);
    await expect(client.request(0, 0, 0, 0)).resolves.toBeNull();
    const data = await client.request(0, -2, 3, 0);
    const entry = f.entries[0]!;
    expect(data).toMatchObject({ entry, etag: f.etag, snapshot: 1 });
    expect(unpack(new Uint8Array(data!.bytes), entry.crc32, entry.uncompressedSize)).toEqual(Uint8Array.of(0, 0));
    expect(ranges()).toEqual([...metadataRanges(f), [frameRange(entry), f.etag]]);
    expect(calls.every((c) => c.url === URL && c.cache === 'no-store')).toBe(true);
  });

  it('skips the directory HTTP request for an empty map', async () => {
    const f = snapshot(0n, 0, []);
    const { client, ranges } = setup(f);
    await client.open();
    expect(client.superChunks()).toEqual([]);
    expect(ranges()).toEqual([[HEADER, null], [f.paletteRange, f.etag]]);
  });

  it.each([
    { headers: { ETag: 'W/"g0"', 'Content-Range': 'bytes 0-127/999' }, message: 'missing strong ETag' },
    { headers: { ETag: '"g0"', 'Content-Range': 'bytes 1-128/999' }, message: 'bad Content-Range' },
  ])('rejects $message without requesting metadata', async ({ headers, message }) => {
    const f = snapshot();
    const { client, server, ranges } = setup(f);
    server.respond = () => new Response(f.header, { status: 206, headers });
    await expect(client.open()).rejects.toThrow(message);
    expect(client.state).toBe('error');
    expect(ranges()).toEqual([[HEADER, null]]);
  });

  it('never retries a missing world and rejects its queued frame requests', async () => {
    const { client, server, ranges, sleeps } = setup(snapshot());
    server.respond = () => new Response(null, { status: 404 });
    const queued = expect(client.request(0, -2, 3, 0)).rejects.toMatchObject({ status: 404 });
    await expect(client.open()).rejects.toMatchObject({ status: 404 });
    await queued;
    expect(client.state).toBe('missing');
    expect(client.etag).toBeNull();
    expect(client.directory).toEqual([]);
    expect(client.queued).toBe(0);
    expect(ranges()).toEqual([[HEADER, null]]);
    expect(sleeps).toEqual([]);
  });

  it.each([
    { contentRange: 'bytes 0-0/999', short: false, message: 'unexpected Content-Range' },
    { contentRange: null, short: true, message: 'short range body' },
  ])('rejects an invalid frame response: $message', async ({ contentRange, short, message }) => {
    const f = snapshot();
    const { client, server, ranges } = setup(f);
    const target = frameRange(f.entries[0]!);
    await client.open();
    server.respond = (call, file) => {
      if (call.range !== target) return;
      const good = rangeResponse(call, file);
      const headers = new Headers(good.headers);
      if (contentRange !== null) headers.set('Content-Range', contentRange);
      return new Response(short ? new Uint8Array(1) : f.frames[0]!, { status: 206, headers });
    };
    await expect(client.request(0, -2, 3, 0)).rejects.toThrow(message);
    expect(ranges()).toEqual([...metadataRanges(f), [target, f.etag]]);
    expect(client.state).toBe('ready');
  });
});

describe('VMAP snapshot recovery', () => {
  it('restarts the handshake after metadata returns 412, with no mixed generations', async () => {
    const before = snapshot();
    const after = snapshot(1n, 500);
    const { client, server, changes, invalidations, ranges } = setup(before);
    server.respond = (call) => {
      if (call.match === before.etag && call.range === before.paletteRange) {
        server.file = after;
        return new Response(null, { status: 412 });
      }
    };
    await client.open();
    expect(ranges()).toEqual([...metadataRanges(before), ...metadataRanges(after)]);
    expect(invalidations).toEqual([1]);
    expect(changes).toEqual([{ kind: 'reset', superChunks: [], snapshot: 1, etag: after.etag }]);
    expect(client.header?.generation).toBe(1n);
    expect(client.directory).toEqual(after.entries);
  });

  it.each([412, 416])('on frame %i discards old offsets and requeues against a new header', async (status) => {
    const before = snapshot();
    const after = snapshot(1n, 1024);
    const { client, server, calls, changes, invalidations, ranges, sleeps } = setup(before);
    await client.open();
    const oldRange = frameRange(before.entries[0]!);
    const newEntry = after.entries[0]!;
    const palette = deferred<void>();
    const newPalette = (c: RangeCall) => c.match === after.etag && c.range === after.paletteRange;
    server.respond = (call, file) => {
      if (call.match === before.etag && call.range === oldRange) {
        server.file = after;
        return new Response(null, { status });
      }
      if (newPalette(call)) return palette.promise.then(() => rangeResponse(call, file));
    };
    const pending = client.request(0, -2, 3, 0);
    await until(() => calls.some(newPalette));
    // Display owners hear about the full invalidation before the replacement snapshot exists.
    expect(invalidations).toEqual([2]);
    expect(changes).toHaveLength(1);
    expect(client.state).toBe('opening');
    palette.resolve();
    await expect(pending).resolves.toMatchObject({ entry: newEntry, etag: after.etag, snapshot: 2 });
    expect(invalidations).toEqual([2]);
    expect(ranges()).toEqual([...metadataRanges(before), [oldRange, before.etag], ...metadataRanges(after), [frameRange(newEntry), after.etag]]);
    expect(changes.at(-1)).toEqual({ kind: 'reset', superChunks: [], snapshot: 2, etag: after.etag });
    expect(client.stats.stale).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('rechecks a frame 416 under an unchanged ETag without a full invalidation', async () => {
    const f = snapshot();
    const { client, server, changes, invalidations, ranges } = setup(f);
    await client.open();
    const target = frameRange(f.entries[0]!);
    server.respond = (call) => call.range === target ? new Response(null, { status: 416 }) : undefined;
    await expect(client.request(0, -2, 3, 0)).rejects.toMatchObject({ status: 416 });
    expect(invalidations).toEqual([]);
    expect(changes.at(-1)).toEqual({ kind: 'partial', superChunks: [], snapshot: 2, etag: f.etag });
    // The rejected range is never sent again under the same ETag.
    expect(ranges()).toEqual([...metadataRanges(f), [target, f.etag], ...metadataRanges(f)]);
    expect(client.state).toBe('ready');
  });

  it('announces a reset before its IO and stays invalidated when the rebuild fails', async () => {
    const f = snapshot();
    const { client, server, changes, invalidations } = setup(f, { retries: 0 });
    await client.open();
    server.respond = () => new Response(null, { status: 503 });
    const rebuilding = client.open('reset');
    expect(invalidations).toEqual([2]); // synchronous: no header has been read yet
    expect(client.etag).toBeNull();
    await expect(rebuilding).rejects.toMatchObject({ status: 503 });
    expect(client.state).toBe('error');
    expect(client.lastError).toMatchObject({ status: 503 });
    expect(changes).toHaveLength(1); // no snapshot event: nothing may be adopted
    await expect(client.request(0, -2, 3, 0)).rejects.toMatchObject({ status: 503 });
    // A later partial update cannot be classified against nothing: it rebuilds and is announced.
    server.respond = undefined;
    const retry = client.mapUpdated(f.etag, [[-2, 3]]);
    expect(invalidations).toEqual([2, 3]);
    await retry;
    expect(changes.at(-1)).toEqual({ kind: 'reset', superChunks: [], snapshot: 3, etag: f.etag });
  });

  it('retries a network error and a 503 with the same Range and If-Match', async () => {
    const f = snapshot();
    const { client, server, ranges, sleeps } = setup(f, { retries: 2 });
    const target = frameRange(f.entries[0]!);
    await client.open();
    let attempts = 0;
    server.respond = (call) => {
      if (call.range !== target) return;
      if (++attempts === 1) throw new TypeError('connection reset');
      if (attempts === 2) return new Response(null, { status: 503, headers: { 'Retry-After': '5' } });
    };
    await expect(client.request(0, -2, 3, 0)).resolves.toMatchObject({ etag: f.etag, snapshot: 1 });
    expect(ranges()).toEqual([...metadataRanges(f), ...Array.from({ length: 3 }, () => [target, f.etag])]);
    expect(sleeps).toEqual([800, 5000]);
  });

  it('limits transient retries instead of silently discarding a readable snapshot', async () => {
    const f = snapshot();
    const { client, server, ranges, sleeps } = setup(f, { retries: 1 });
    const target = frameRange(f.entries[0]!);
    await client.open();
    server.respond = () => new Response(null, { status: 503 });
    await expect(client.request(0, -2, 3, 0)).rejects.toMatchObject({ status: 503 });
    expect(ranges()).toEqual([...metadataRanges(f), [target, f.etag], [target, f.etag]]);
    expect(sleeps).toEqual([1000]);
    expect(client.state).toBe('ready');
    expect(client.etag).toBe(f.etag);
  });

  it('distinguishes partial updates from compact, which forces an unconditional header read', async () => {
    const before = snapshot();
    const after = snapshot(1n, 256);
    const compact = snapshot(2n);
    const { client, server, changes, invalidations, ranges } = setup(before);
    await client.open();
    await client.mapUpdated(before.etag, [[-2, 3]]);
    expect(ranges()).toEqual([...metadataRanges(before), ...metadataRanges(before)]);
    server.file = after;
    await client.mapUpdated(after.etag, [[-2, 3]]);
    expect(invalidations).toEqual([]); // partial updates keep unrelated meshes
    server.file = compact;
    const reopening = client.mapUpdated(compact.etag, []);
    expect(client.directory).toEqual([]);
    expect(client.etag).toBeNull();
    expect(invalidations).toEqual([4]); // compact: announced before the new header arrives
    await reopening;
    expect(invalidations).toEqual([4]);
    expect(changes).toEqual([
      { kind: 'open', superChunks: [], snapshot: 1, etag: before.etag },
      { kind: 'partial', superChunks: [[-2, 3]], snapshot: 2, etag: before.etag },
      { kind: 'partial', superChunks: [[-2, 3]], snapshot: 3, etag: after.etag },
      { kind: 'reset', superChunks: [], snapshot: 4, etag: compact.etag },
    ]);
    expect(client.directory).toEqual(compact.entries);
    expect(ranges()).toEqual([...metadataRanges(before), ...metadataRanges(before), ...metadataRanges(after), ...metadataRanges(compact)]);
  });
});

describe('VMAP frame queue', () => {
  it('honors bounded concurrency, priority changes and duplicate-key coalescing', async () => {
    const f = snapshot();
    const { client, server, ranges } = setup(f, { concurrency: 1 });
    const gate = deferred<Response>();
    await client.open();
    const [range0, range1, range2, range3] = f.entries.map(frameRange);
    server.respond = (call) => call.range === range0 ? gate.promise : undefined;
    const first = client.request(0, -2, 3, 0);
    const second = client.request(1, -2, 3, 10);
    const third = client.request(2, -2, 3, 20);
    const thirdDuplicate = client.request(2, -2, 3, 5);
    const fourth = client.request(3, -2, 3, 100);
    client.setPriority(3, -2, 3, 1);
    expect(client.inFlight).toBe(1);
    expect(client.queued).toBe(3);
    expect(ranges().slice(3)).toEqual([[range0, f.etag]]);
    gate.resolve(rangeResponse({ url: URL, range: range0!, match: f.etag, cache: undefined, signal: undefined }, f));
    const [, , data, duplicate] = await Promise.all([first, second, third, thirdDuplicate, fourth]);
    expect(duplicate).toBe(data);
    expect(ranges().slice(3)).toEqual([range0, range3, range2, range1].map((range) => [range, f.etag]));
  });

  it('cancels queued keys without fetching them and aborts started ones', async () => {
    const f = snapshot();
    const { client, server, calls, ranges } = setup(f, { concurrency: 1 });
    const gate = deferred<Response>();
    await client.open();
    const startedRange = frameRange(f.entries[0]!);
    server.respond = (call) => {
      if (call.range !== startedRange) return;
      call.signal?.addEventListener('abort', () => gate.reject(new Error('fetch aborted')), { once: true });
      return gate.promise;
    };
    const started = expect(client.request(0, -2, 3, 0)).rejects.toBeInstanceOf(CancelledError);
    const queued = expect(client.request(1, -2, 3, 1)).rejects.toBeInstanceOf(CancelledError);
    const duplicate = expect(client.request(1, -2, 3, 1)).rejects.toBeInstanceOf(CancelledError);
    client.cancel(1, -2, 3);
    await Promise.all([queued, duplicate]);
    const signal = calls.at(-1)?.signal;
    expect(signal?.aborted).toBe(false);
    client.cancel(0, -2, 3);
    await started;
    expect(signal?.aborted).toBe(true);
    // The aborted fetch releases its concurrency slot and does not block another key.
    const nextRange = frameRange(f.entries[2]!);
    await expect(client.request(2, -2, 3, 0)).resolves.toMatchObject({ snapshot: 1 });
    expect(ranges().slice(3)).toEqual([[startedRange, f.etag], [nextRange, f.etag]]);
  });
});

describe('compressed directory route (/index)', () => {
  const INDEX = '/api/v1/worlds/world/index';
  function indexBody(f: Fixture) {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(f.directoryRange)!;
    return f.file.slice(Number(a), Number(b) + 1);
  }

  it('derives the route next to map.vmap and loads the directory from it instead of a Range', async () => {
    const f = snapshot(2n);
    const { client, server, calls, ranges } = setup(f, { indexUrl: undefined });
    expect(client.indexUrl).toBe(INDEX);
    server.respond = (call, file) => call.url === INDEX
      ? (call.match === file.etag ? new Response(indexBody(file), { status: 200, headers: { ETag: file.etag } }) : new Response(null, { status: 412 }))
      : undefined;
    await client.open();
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(client.stats).toMatchObject({ index: 1, directory: 0 });
    expect(calls.find(c => c.url === INDEX)).toMatchObject({ match: f.etag, cache: 'force-cache' });
    expect(ranges().filter(([r]) => r === f.directoryRange)).toEqual([]);
  });

  it('falls back to the map.vmap Range on 404 and stops asking', async () => {
    const f = snapshot(3n);
    const { client, server, ranges } = setup(f, { indexUrl: INDEX });
    server.respond = (call) => call.url === INDEX ? new Response('{"status":404}', { status: 404 }) : undefined;
    await client.open();
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(ranges().filter(([r]) => r !== null)).toEqual([[HEADER, null], [f.paletteRange, f.etag], [f.directoryRange, f.etag]]); // palette runs alongside /index
    await client.open('reset');
    expect(client.stats).toMatchObject({ index: 1, directory: 2 });
  });

  it('ignores an answer that is not this snapshot directory (static hosting fallback page)', async () => {
    const f = snapshot(3n);
    const { client, server } = setup(f, { indexUrl: INDEX });
    server.respond = (call) => call.url === INDEX ? new Response('<!doctype html>', { status: 200, headers: { ETag: '"spa"' } }) : undefined;
    await client.open();
    expect(client.state).toBe('ready');
    expect(client.stats).toMatchObject({ index: 1, directory: 1 });
  });

  it('cancels an oversized /index body instead of buffering it and falls back to the Range read', async () => {
    const f = snapshot(3n);
    const { client, server } = setup(f, { indexUrl: INDEX });
    let cancelled = false;
    server.respond = (call, file) => {
      if (call.url !== INDEX) return undefined;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) { c.enqueue(new Uint8Array(1 << 16)); },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { status: 200, headers: { ETag: file.etag } });
    };
    await client.open();
    expect(cancelled).toBe(true);
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(client.stats).toMatchObject({ index: 1, directory: 1 });
  });

  it('still opens when /index answers 412 forever under an unchanged header ETag', async () => {
    const f = snapshot(3n);
    const { client, server } = setup(f, { indexUrl: INDEX });
    server.respond = (call) => call.url === INDEX ? new Response(null, { status: 412 }) : undefined;
    await client.open();
    expect(client.state).toBe('ready');
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(client.stats).toMatchObject({ index: 1, directory: 1 });
  });

  it('treats a 412 from /index like a stale snapshot and restarts the handshake', async () => {
    const before = snapshot(1n), after = snapshot(2n);
    const { client, server, invalidations } = setup(before, { indexUrl: INDEX });
    let first = true;
    server.respond = (call, file) => {
      if (call.url !== INDEX) return undefined;
      if (first) { first = false; server.file = after; return new Response(null, { status: 412 }); }
      return new Response(indexBody(file), { status: 200, headers: { ETag: file.etag } });
    };
    await client.open();
    expect(client.etag).toBe(after.etag);
    expect(client.stats.stale).toBe(1);
    expect(invalidations).toHaveLength(1); // the stale open escalated to one full invalidation
  });
});

describe('YCR1 coordinate list and lazy directory (/coords)', () => {
  const COORDS = '/api/v1/worlds/world/coords';
  const CHUNKS: [number, number][] = [[-2, 3], [-2, 4], [5, -1]];

  function ycr(call: RangeCall, f: Fixture): Response | undefined {
    if (call.url !== COORDS) return undefined;
    return call.match === f.etag
      ? new Response(f.coords, { status: 200, headers: { ETag: f.etag } })
      : new Response(null, { status: 412 });
  }

  /** `hooks.extra` answers first; `/coords` serves the current fixture; everything else is a plain Range. */
  function lazySetup(f: Fixture, options: VmapClientOptions = {}) {
    const s = setup(f, { coordsUrl: COORDS, ...options });
    const hooks: { extra?: Respond } = {};
    s.server.respond = (call, file) => hooks.extra?.(call, file) ?? ycr(call, file);
    return { ...s, hooks };
  }

  function lazyRanges(f: Fixture) {
    return [[HEADER, null], [null, f.etag], [f.paletteRange, f.etag]];
  }

  it('decodes YCR1 with i32 wrap-around and rejects malformed lists', () => {
    const wrap: [number, number][] = [[-(2 ** 31), 2 ** 31 - 1], [2 ** 31 - 1, -(2 ** 31)]];
    expect([...decodeCoords(coordsBytes(wrap), 2)!]).toEqual(wrap.flat());
    expect(decodeCoords(coordsBytes([]), 0)).toEqual(new Int32Array(0));
    const badMagic = coordsBytes(CHUNKS);
    badMagic[3] = 0x32;
    expect(decodeCoords(badMagic, 3)).toBeNull();
    expect(decodeCoords(coordsBytes(CHUNKS), 2)).toBeNull(); // count differs from the header
    expect(decodeCoords(coordsBytes([[5, -1], [-2, 3]]), 2)).toBeNull(); // not in LOD0 directory order
    expect(decodeCoords(coordsBytes([[1, 1], [1, 1]]), 2)).toBeNull(); // duplicate
    expect(decodeCoords(coordsBytes(CHUNKS).subarray(0, 20), 3)).toBeNull();
  });

  it('opens from the coordinate list and loads the directory once, on demand', async () => {
    const f = snapshot(4n, 0, CHUNKS);
    const { client, calls, ranges, changes, hooks } = lazySetup(f, { indexUrl: undefined });
    hooks.extra = (call) => call.url === client.indexUrl || call.url.startsWith(client.macroUrl + '?')
      ? new Response(call.url === client.indexUrl ? f.directory : new Uint8Array(18), { headers: { ETag: f.etag } }) : undefined;
    expect(client.coordsUrl).toBe(COORDS);
    await client.open();
    expect(client.state).toBe('ready');
    expect(client.directoryLoaded).toBe(false);
    expect(client.directory).toEqual([]);
    expect(client.superChunks()).toEqual(CHUNKS);
    expect(client.superChunkCount).toBe(3);
    expect(changes).toEqual([{ kind: 'open', superChunks: [], snapshot: 1, etag: f.etag }]);
    expect(ranges()).toEqual(lazyRanges(f));
    expect(calls[1]).toMatchObject({ url: COORDS, cache: 'force-cache' });
    // Absent frames are answered from the coordinate list without loading the directory.
    await expect(client.request(0, 0, 0, 0)).resolves.toBeNull();
    await expect(client.request(7, -2, 3, 0)).resolves.toBeNull();
    expect(client.stats.directory).toBe(0);
    await client.fetchMacro(4, 0, 0, 16);
    expect(client.stats.index).toBe(0);
    // Concurrent requests share a single directory load.
    const [a, b, dup] = await Promise.all([client.request(0, -2, 3, 0), client.request(4, 5, -1, 1), client.request(0, -2, 3, 0)]);
    expect(a).toMatchObject({ entry: f.entries[0], etag: f.etag, snapshot: 1 });
    expect(b).toMatchObject({ entry: f.entries[14], etag: f.etag, snapshot: 1 });
    expect(dup).toBe(a);
    expect(client.directoryLoaded).toBe(true);
    expect(client.stats).toMatchObject({ coords: 1, macro: 1, index: 1, directory: 0 });
    expect(calls[4]).toMatchObject({ url: client.indexUrl, match: f.etag });
  });

  it('serves frames at the i32 coordinate extremes', async () => {
    const wrap: [number, number][] = [[-(2 ** 31), 2 ** 31 - 1], [2 ** 31 - 1, -(2 ** 31)]];
    const f = snapshot(0n, 0, wrap);
    const { client } = lazySetup(f);
    await client.open();
    expect(client.superChunks()).toEqual(wrap);
    await expect(client.request(2, 2 ** 31 - 1, -(2 ** 31), 0)).resolves.toMatchObject({ entry: f.entries[5] });
  });

  it.each([
    { name: '404', answer: (_f: Fixture) => new Response(null, { status: 404 }) },
    { name: 'a malformed body', answer: (f: Fixture) => new Response(new Uint8Array(f.coords.length), { status: 200, headers: { ETag: f.etag } }) },
    { name: 'a 200 for another ETag', answer: (_f: Fixture) => new Response(new Uint8Array(32), { status: 200, headers: { ETag: '"spa"' } }) },
  ])('falls back to the full directory on $name and stops asking', async ({ answer }) => {
    const f = snapshot(3n, 0, CHUNKS);
    const { client, hooks, ranges } = lazySetup(f);
    hooks.extra = (call, file) => call.url === COORDS ? answer(file) : undefined;
    await client.open();
    expect(client.directoryLoaded).toBe(true);
    expect(client.superChunks()).toEqual(CHUNKS);
    expect(ranges()).toEqual([[HEADER, null], [null, f.etag], [f.paletteRange, f.etag], [f.directoryRange, f.etag]]);
    await client.open('reset');
    expect(client.stats).toMatchObject({ coords: 1, directory: 2 });
  });

  it('restarts the handshake when /coords answers 412', async () => {
    const before = snapshot(1n, 0, CHUNKS), after = snapshot(2n, 0, CHUNKS);
    const { client, server, hooks, invalidations } = lazySetup(before);
    hooks.extra = (call) => {
      if (call.url !== COORDS || server.file !== before) return undefined;
      server.file = after;
      return new Response(null, { status: 412 });
    };
    await client.open();
    expect(client.etag).toBe(after.etag);
    expect(client.directoryLoaded).toBe(false);
    expect(client.stats).toMatchObject({ stale: 1, coords: 2, directory: 0 });
    expect(invalidations).toHaveLength(1);
  });

  it('a lazy directory 412 rebuilds the snapshot and serves the queued request from the new one', async () => {
    const before = snapshot(0n, 0, CHUNKS), after = snapshot(1n, 512, CHUNKS);
    const { client, server, hooks, invalidations, ranges } = lazySetup(before);
    await client.open();
    hooks.extra = (call) => {
      if (call.range !== before.directoryRange || call.match !== before.etag) return undefined;
      server.file = after;
      return new Response(null, { status: 412 });
    };
    await expect(client.request(0, -2, 3, 0)).resolves.toMatchObject({ entry: after.entries[0], etag: after.etag, snapshot: 2 });
    expect(invalidations).toEqual([2]);
    expect(client.stats.stale).toBe(1);
    expect(ranges()).toEqual([
      ...lazyRanges(before), [before.directoryRange, before.etag],
      ...lazyRanges(after), [after.directoryRange, after.etag], [frameRange(after.entries[0]!), after.etag],
    ]);
  });

  it('a lazy directory 404 marks the world missing and fails every request', async () => {
    const f = snapshot(0n, 0, CHUNKS);
    const { client, hooks } = lazySetup(f);
    await client.open();
    hooks.extra = (call) => call.range === f.directoryRange ? new Response(null, { status: 404 }) : undefined;
    const a = client.request(0, -2, 3, 0), b = client.request(1, 5, -1, 1);
    await expect(a).rejects.toMatchObject({ status: 404 });
    await expect(b).rejects.toMatchObject({ status: 404 });
    expect(client.state).toBe('missing');
    expect(client.snapshot).toBe(2);
    expect(client.etag).toBeNull();
    expect(client.superChunks()).toEqual([]);
    await expect(client.request(0, -2, 3, 0)).rejects.toMatchObject({ status: 404 });
  });

  it('a refresh aborts the in-flight lazy directory and never installs it', async () => {
    const before = snapshot(0n, 0, CHUNKS), after = snapshot(1n, 256, CHUNKS);
    const { client, server, hooks, calls, changes, invalidations } = lazySetup(before);
    await client.open();
    const gate = deferred<Response>();
    hooks.extra = (call) => {
      if (call.range !== before.directoryRange) return undefined;
      call.signal?.addEventListener('abort', () => gate.reject(new Error('fetch aborted')), { once: true });
      return gate.promise;
    };
    const pending = client.request(0, -2, 3, 0);
    await until(() => calls.some(c => c.range === before.directoryRange));
    const signal = calls.find(c => c.range === before.directoryRange)!.signal!;
    server.file = after;
    await client.mapUpdated(after.etag, [[-2, 4]]);
    expect(signal.aborted).toBe(true);
    expect(invalidations).toEqual([]);
    expect(changes.at(-1)).toMatchObject({ kind: 'reset', snapshot: 2, etag: after.etag });
    await expect(pending).resolves.toMatchObject({ entry: after.entries[0], etag: after.etag, snapshot: 2 });
    expect(client.stats.directory).toBe(2);
  });

  it('cancelling one waiting request does not abort the shared directory load', async () => {
    const f = snapshot(0n, 0, CHUNKS);
    const { client, hooks, calls, ranges } = lazySetup(f);
    await client.open();
    const gate = deferred<Response>();
    hooks.extra = (call) => call.range === f.directoryRange ? gate.promise : undefined;
    const a = client.request(0, -2, 3, 0), b = client.request(0, -2, 4, 1);
    await until(() => calls.some(c => c.range === f.directoryRange));
    const dirCall = calls.find(c => c.range === f.directoryRange)!;
    client.cancel(0, -2, 3);
    await expect(a).rejects.toBeInstanceOf(CancelledError);
    expect(dirCall.signal?.aborted).toBe(false);
    gate.resolve(rangeResponse(dirCall, f));
    await expect(b).resolves.toMatchObject({ entry: f.entries[1], snapshot: 1 });
    expect(ranges().slice(3)).toEqual([[f.directoryRange, f.etag], [frameRange(f.entries[1]!), f.etag]]);
  });

  it('dispose aborts the lazy directory and rejects waiting requests', async () => {
    const f = snapshot(0n, 0, CHUNKS);
    const { client, hooks, calls } = lazySetup(f);
    await client.open();
    hooks.extra = (call) => call.range === f.directoryRange ? new Promise<Response>(() => {}) : undefined;
    const a = client.request(0, -2, 3, 0);
    await until(() => calls.some(c => c.range === f.directoryRange));
    client.dispose();
    await expect(a).rejects.toBeInstanceOf(CancelledError);
    expect(calls.find(c => c.range === f.directoryRange)!.signal?.aborted).toBe(true);
  });

  it('a failed lazy directory rejects the waiting requests and a later request retries it', async () => {
    const f = snapshot(0n, 0, CHUNKS);
    const { client, hooks } = lazySetup(f, { retries: 0 });
    await client.open();
    hooks.extra = (call) => call.range === f.directoryRange ? new Response(null, { status: 503 }) : undefined;
    await expect(client.request(0, -2, 3, 0)).rejects.toMatchObject({ status: 503 });
    expect(client.state).toBe('ready');
    expect(client.directoryLoaded).toBe(false);
    hooks.extra = undefined;
    await expect(client.request(0, -2, 3, 0)).resolves.toMatchObject({ entry: f.entries[0], snapshot: 1 });
    expect(client.stats.directory).toBe(2);
  });

  it('a directory disagreeing with /coords disables the route and rebuilds from the directory', async () => {
    const f = snapshot(0n, 0, [[-2, 3]]);
    const { client, hooks, invalidations } = lazySetup(f);
    hooks.extra = (call, file) => call.url === COORDS
      ? new Response(coordsBytes([[-2, 4]]), { status: 200, headers: { ETag: file.etag } }) : undefined;
    await client.open();
    expect(client.superChunks()).toEqual([[-2, 4]]);
    await expect(client.request(0, -2, 4, 0)).resolves.toBeNull();
    expect(invalidations).toEqual([2]);
    expect(client.directoryLoaded).toBe(true);
    expect(client.superChunks()).toEqual([[-2, 3]]);
    expect(client.stats.coords).toBe(1);
  });

  it('merged append publications after a detail read stay lazy and keep unlisted meshes', async () => {
    const before = snapshot(0n, 0, CHUNKS), after = snapshot(2n, before.file.length, CHUNKS);
    const { client, server, changes, ranges } = lazySetup(before);
    await client.open();
    await client.request(0, -2, 3, 0);
    const seen = ranges().length;
    server.file = after;
    await client.mapUpdated(after.etag, [[-2, 3]], ['"g1"', after.etag]);
    expect(ranges().slice(seen)).toEqual(lazyRanges(after));
    expect(client.directoryLoaded).toBe(false);
    expect(changes.at(-1)).toMatchObject({ kind: 'partial', superChunks: [[-2, 3]], snapshot: 2 });
  });
});

describe('single-frame route (/frame)', () => {
  const FRAME = '/api/v1/worlds/world/frame';
  const CHUNKS: [number, number][] = [[-2, 3], [-2, 4], [5, -1]];
  const body = (raw: number, crc: number, payload: Uint8Array) => {
    const out = new Uint8Array(8 + payload.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, raw, true);
    v.setUint32(4, crc, true);
    out.set(payload, 8);
    return out;
  };
  const answer = (call: RangeCall, f: Fixture) => {
    if (!call.url.startsWith(FRAME)) return undefined;
    const q = new globalThis.URL(call.url, 'http://x').searchParams;
    if (call.match !== f.etag) return new Response(null, { status: 412 });
    const e = f.entries.findIndex(x => x.lod === Number(q.get('lod')) && x.scX === Number(q.get('x')) && x.scZ === Number(q.get('z')));
    if (e < 0) return new Response(null, { status: 204 });
    const entry = f.entries[e]!;
    return new Response(body(entry.uncompressedSize, entry.crc32, f.frames[e]!), { status: 200, headers: { ETag: f.etag } });
  };
  function frameSetup(f: Fixture, options: VmapClientOptions = {}) {
    const s = setup(f, { frameUrl: FRAME, coordsUrl: '/api/v1/worlds/world/coords', ...options });
    const hooks: { extra?: Respond } = {};
    s.server.respond = (call, file) => hooks.extra?.(call, file) ??
      (call.url === '/api/v1/worlds/world/coords' ? new Response(file.coords, { headers: { ETag: file.etag } }) : answer(call, file));
    return { ...s, hooks };
  }

  it('reads a frame directly (LE rawSize+crc header), versioned by ETag, without loading the directory', async () => {
    const f = snapshot(3n, 0, CHUNKS);
    const { client, calls } = frameSetup(f);
    await client.open();
    const data = await client.request(0, -2, 3, 0);
    const e = f.entries[0]!;
    expect(data).toMatchObject({ etag: f.etag, snapshot: 1, entry: { scX: -2, scZ: 3, lod: 0, crc32: e.crc32, uncompressedSize: e.uncompressedSize } });
    expect(unpack(new Uint8Array(data!.bytes), e.crc32, e.uncompressedSize)).toEqual(Uint8Array.of(0, 0));
    expect(client.stats).toMatchObject({ directory: 0, index: 0 });
    expect(client.frameSupported).toBe(true);
    const frame = calls.find(c => c.url.startsWith(FRAME))!;
    expect(frame).toMatchObject({ match: f.etag, cache: 'force-cache' });
  });

  it('answers absent frames (204) and resolves from the coordinate list', async () => {
    const f = snapshot(3n, 0, CHUNKS);
    const { client, calls, hooks } = frameSetup(f);
    await client.open();
    await expect(client.request(0, 0, 0, 0)).resolves.toBeNull();
    expect(calls.filter(c => c.url.startsWith(FRAME))).toHaveLength(0);
    expect(client.frameSupported).toBeNull();
    hooks.extra = call => call.url.startsWith(FRAME) ? new Response(null, { status: 204, headers: { ETag: f.etag } }) : undefined;
    await expect(client.request(0, -2, 3, 0)).resolves.toBeNull();
    expect(client.frameSupported).toBe(true);
    expect(client.stats.index).toBe(0);
  });

  it('falls back to Range reads on 404 and stops asking', async () => {
    const f = snapshot(3n, 0, CHUNKS);
    const { client, hooks, ranges, calls } = frameSetup(f);
    hooks.extra = (call) => call.url.startsWith(FRAME) ? new Response(null, { status: 404 }) : undefined;
    await client.open();
    await expect(client.request(0, -2, 3, 0)).resolves.toMatchObject({ entry: f.entries[0], snapshot: 1 });
    await expect(client.request(0, -2, 4, 0)).resolves.toMatchObject({ entry: f.entries[1] });
    expect(client.frameSupported).toBe(false);
    expect(calls.filter(c => c.url.startsWith(FRAME))).toHaveLength(1);
    expect(ranges()).toContainEqual([frameRange(f.entries[0]!), f.etag]);
  });

  it('works without /coords on the new frame route', async () => {
    const f = snapshot(3n, 0, CHUNKS);
    const { client, hooks } = frameSetup(f);
    hooks.extra = (call) => call.url === '/api/v1/worlds/world/coords' ? new Response(null, { status: 404 }) : undefined;
    await client.open();
    expect(client.directoryLoaded).toBe(true);
    await expect(client.request(0, -2, 3, 0)).resolves.toMatchObject({ entry: { crc32: f.entries[0]!.crc32 } });
  });

  it('a 412 on a snapshot that already moved on neither resets the new one nor disables the route', async () => {
    const before = snapshot(1n, 0, CHUNKS), after = snapshot(2n, 0, CHUNKS);
    const { client, server, hooks, invalidations } = frameSetup(before);
    await client.open();
    const gate = deferred<Response>();
    hooks.extra = (call) => call.url.startsWith(FRAME) && call.match === before.etag ? gate.promise : undefined;
    const pending = client.request(0, -2, 3, 0);
    await until(() => client.inFlight === 1);
    server.file = after;
    await client.mapUpdated(after.etag, [[-2, 3]]);
    const invalidated = invalidations.length;
    gate.resolve(new Response(null, { status: 412 }));
    await expect(pending).resolves.toMatchObject({ etag: after.etag, snapshot: 2 });
    expect(invalidations).toHaveLength(invalidated);
    expect(client.frameSupported).toBe(true);
  });

  it('a current 412 rebuilds once and serves the request from the new snapshot', async () => {
    const before = snapshot(1n, 0, CHUNKS), after = snapshot(2n, 0, CHUNKS);
    const { client, server, hooks, invalidations } = frameSetup(before);
    await client.open();
    hooks.extra = (call) => {
      if (!call.url.startsWith(FRAME) || call.match !== before.etag) return undefined;
      server.file = after;
      return new Response(null, { status: 412 });
    };
    await expect(client.request(0, -2, 3, 0)).resolves.toMatchObject({ etag: after.etag, snapshot: 2 });
    expect(invalidations).toEqual([2]);
    expect(client.frameSupported).toBe(true);
  });

  it('rejects a frame response shorter than its 8-byte header', async () => {
    const f = snapshot(3n, 0, CHUNKS);
    const { client, hooks } = frameSetup(f);
    hooks.extra = (call, file) => call.url.startsWith(FRAME) ? new Response(new Uint8Array(4), { headers: { ETag: file.etag } }) : undefined;
    await client.open();
    await expect(client.request(0, -2, 3, 0)).rejects.toMatchObject({ status: 200 });
  });

  it('fetches /coords and the palette concurrently, both versioned and cacheable', async () => {
    const f = snapshot(3n, 0, CHUNKS);
    const { client, hooks, calls } = frameSetup(f);
    const coords = deferred<Response>();
    hooks.extra = (call) => call.url === '/api/v1/worlds/world/coords' ? coords.promise : undefined;
    const opened = client.open();
    await until(() => calls.some(c => c.range === f.paletteRange));
    expect(calls.some(c => c.url === '/api/v1/worlds/world/coords')).toBe(true);
    coords.resolve(new Response(f.coords, { headers: { ETag: f.etag } }));
    await opened;
    expect(client.state).toBe('ready');
  });
});
