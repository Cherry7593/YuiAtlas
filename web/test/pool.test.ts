import { afterEach, describe, expect, it, vi } from 'vitest';
import { snapshot } from './vmapFixture';
import { emptyMesh, transferables } from '../src/mesh/vertex';
import { CancelledError } from '../src/net/vmapClient';
import { compileResources } from '../src/resources/baked';
import { MeshHandler, type WorkerRequest } from '../src/worker/handler';
import { MAX_INFLIGHT_PER_WORKER, MeshJobError, MeshWorkerPool, defaultWorkerCount, type MacroJob, type MeshJob } from '../src/worker/pool';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  posted: { type: string; job?: number; scX?: number; mx?: number; key?: string }[] = [];
  terminated = false;
  throwOnMesh = false;
  constructor() {
    FakeWorker.instances.push(this);
  }
  postMessage(msg: { type: string; job?: number; scX?: number; mx?: number; key?: string }): void {
    if (this.throwOnMesh && msg.type === 'mesh') throw new Error('DataCloneError');
    this.posted.push(msg);
  }
  terminate(): void {
    this.terminated = true;
  }
}

const res = compileResources(null);
const job = (): MeshJob => ({
  paletteKey: 'p', lod: 0, scX: 0, scZ: 0, compressed: new ArrayBuffer(4), crc32: 0, rawSize: 0, skyDefault: 15,
});
const makePool = (count = 1) => {
  vi.stubGlobal('Worker', FakeWorker);
  const pool = new MeshWorkerPool(() => new FakeWorker() as unknown as Worker, count);
  pool.setResources(res);
  pool.setPalette('p', ['minecraft:air'], ['minecraft:plains']);
  return pool;
};

afterEach(() => {
  FakeWorker.instances = [];
  vi.unstubAllGlobals();
});

it('sends packed resources through structured clone and meshes the same bytes as the inline handler', async () => {
  vi.stubGlobal('Worker', FakeWorker);
  const handler = new MeshHandler(), worker = new FakeWorker();
  let packed = false;
  const endpoint = Object.assign(worker, {
    postMessage(msg: WorkerRequest, transfer: Transferable[] = []) {
      const request = structuredClone(msg, { transfer });
      if (request.type === 'init') packed = !Array.isArray(request.resources.blocks);
      const out = handler.handle(request);
      if (out) {
        const data = structuredClone(out.response, { transfer: out.transfer });
        queueMicrotask(() => worker.onmessage?.({ data }));
      }
    },
  });
  const remote = new MeshWorkerPool(() => endpoint as unknown as Worker, 1), inline = new MeshWorkerPool(null);
  const tables = compileResources({
    format: 'yuiatlas-baked-v1', pngs: [], textures: {}, quads: [],
    blocks: { pool_alias: { state: 'minecraft:water[level=5]', t: 'fluid', fl: 'water' } },
  });
  const f = snapshot(), entry = f.entries[4]!; // all cells reference palette slot zero
  const run = (pool: MeshWorkerPool) => {
    pool.setResources(tables);
    pool.setPalette('p', ['pool_alias'], ['minecraft:plains']);
    return pool.mesh({ ...job(), lod: entry.lod, compressed: f.frames[4]!.slice().buffer,
      crc32: entry.crc32, rawSize: entry.uncompressedSize });
  };
  try {
    const actual = await run(remote), reference = await run(inline);
    expect(packed).toBe(true);
    expect(worker.terminated).toBe(false); // the endpoint did not silently fail over
    expect(reference.solid.quads).toBeGreaterThan(0);
    expect(new Uint8Array(actual.solid.vertices)).toEqual(new Uint8Array(reference.solid.vertices));
  } finally { remote.dispose(); inline.dispose(); }
});

describe('MeshWorkerPool failure handling', () => {
  it('rejects pending jobs on worker onerror and falls back to inline with state replayed', async () => {
    const pool = makePool(1);
    const w = FakeWorker.instances[0]!;
    const p = pool.mesh(job());
    const caught = p.catch((e: Error) => e);
    w.onerror!({ message: 'boom' });
    expect(((await caught) as Error).message).toContain('boom');
    expect(w.terminated).toBe(true);
    expect(pool.inFlight).toBe(0);
    expect(pool.size).toBe(1);
    // A real frame can only succeed if both resources and palette were replayed.
    const f = snapshot();
    const entry = f.entries[0]!;
    const result = await pool.mesh({ ...job(), compressed: f.frames[0]!.buffer, crc32: entry.crc32, rawSize: entry.uncompressedSize });
    expect(result.solid.vertices.byteLength).toBe(0);
    expect(pool.inFlight).toBe(0);
  });

  it('rejects pending jobs on messageerror', async () => {
    const pool = makePool(1);
    const p = pool.mesh(job());
    FakeWorker.instances[0]!.onmessageerror!({});
    await expect(p).rejects.toThrow(/messageerror/);
    expect(pool.inFlight).toBe(0);
  });

  it('only rejects jobs of the failed endpoint when others remain', async () => {
    const pool = makePool(2);
    const [a, b] = FakeWorker.instances as [FakeWorker, FakeWorker];
    const pa = pool.mesh(job());
    const pb = pool.mesh(job());
    const ca = pa.catch((e: Error) => e.message);
    a.onerror!({ message: 'x' });
    expect(await ca).toContain('x');
    expect(pool.inFlight).toBe(1);
    expect(pool.size).toBe(1);
    expect(b.terminated).toBe(false);
    pool.dispose();
    await expect(pb).rejects.toThrow('pool disposed');
  });

  it('handles synchronous postMessage throw by rejecting and failing over', async () => {
    const pool = makePool(1);
    const w = FakeWorker.instances[0]!;
    w.throwOnMesh = true;
    await expect(pool.mesh(job())).rejects.toThrow('DataCloneError');
    expect(w.terminated).toBe(true);
    expect(pool.inFlight).toBe(0);
    expect(pool.size).toBe(1);
  });

  it('dispose rejects pending, terminates workers and ignores later errors', async () => {
    const pool = makePool(1);
    const w = FakeWorker.instances[0]!;
    const p = pool.mesh(job());
    pool.dispose();
    await expect(p).rejects.toThrow('pool disposed');
    expect(w.terminated).toBe(true);
    expect([w.onmessage, w.onerror, w.onmessageerror]).toEqual([null, null, null]);
    const sent = w.posted.length;
    pool.dispose();
    pool.setResources(res);
    pool.setPalette('p', [], []);
    pool.dropPalette('p');
    expect(w.posted).toHaveLength(sent);
    expect(pool.hasPalette('p')).toBe(false);
    expect(pool.size).toBe(0);
    w.onerror?.({ message: 'late' });
    await expect(pool.mesh(job())).rejects.toThrow('pool disposed');
  });
});

/** Mesh/macro jobs posted to a fake worker, as `scX` / `mx` tags. */
const jobsOf = (w: FakeWorker) => w.posted.filter(m => m.type === 'mesh' || m.type === 'macro');
const tagged = (scX: number): MeshJob => ({ ...job(), scX });
/** Answers the oldest unanswered job of `w`. */
function answer(w: FakeWorker, done: Set<number>): number {
  const m = jobsOf(w).find(j => !done.has(j.job!))!;
  done.add(m.job!);
  w.onmessage!({ data: { type: 'mesh', job: m.job, result: emptyMesh(0, 0, 0) } });
  return m.scX ?? m.mx!;
}

describe('defaultWorkerCount', () => {
  it('uses three quarters of the cores, between 2 and 8', () => {
    const at = (hc: number) => { vi.stubGlobal('navigator', { hardwareConcurrency: hc }); return defaultWorkerCount(); };
    expect([1, 2, 3, 4, 6, 8, 11, 12, 16, 64].map(at)).toEqual([2, 2, 2, 3, 4, 6, 8, 8, 8, 8]);
    expect(at(8)).toBe(6);
    expect(at(12)).toBe(8);
    vi.stubGlobal('navigator', {});
    expect(defaultWorkerCount()).toBe(3); // unknown: assume 4 cores
  });

  it('caps workers on low-memory devices while keeping 8+ GB unchanged', () => {
    const at = (hc: number, deviceMemory: number) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: hc, deviceMemory });
      return defaultWorkerCount();
    };
    expect(at(12, 2)).toBe(2);
    expect(at(12, 4)).toBe(3);
    expect(at(12, 6)).toBe(4);
    expect(at(12, 8)).toBe(8);
  });
});

describe('MeshWorkerPool priority queue', () => {
  it('applies new camera priorities before dispatch without copying the input or mesh output', async () => {
    const pool = makePool(), w = FakeWorker.instances[0]!, done = new Set<number>();
    const post = vi.spyOn(w, 'postMessage');
    const moved = new AbortController(), next = tagged(3);
    const jobs = [pool.mesh(tagged(0)), pool.mesh(tagged(1)), pool.mesh(tagged(2), { priority: 1 }),
      pool.mesh(next, { priority: 100, signal: moved.signal })];
    pool.setPriority(moved.signal, 0);
    answer(w, done);
    expect(jobsOf(w).at(-1)?.scX).toBe(3);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ scX: 3 }), [next.compressed]);
    for (let i = 0; i < 3; i++) answer(w, done);
    await Promise.all(jobs);
    pool.dispose();

    const result = emptyMesh(0, 0, 1);
    result.solid.vertices = new ArrayBuffer(128);
    result.scMaxY = new Int16Array([300]);
    const received = structuredClone(result, { transfer: transferables(result) });
    expect(result.solid.vertices.byteLength).toBe(0);
    expect(result.scMaxY[0]).toBe(300);
    expect(received.scMaxY?.[0]).toBe(300);
  });

  it('posts at most MAX_INFLIGHT_PER_WORKER jobs per worker and keeps the rest on the main thread', () => {
    const pool = makePool(2);
    const [a, b] = FakeWorker.instances as [FakeWorker, FakeWorker];
    for (let i = 0; i < 7; i++) void pool.mesh(tagged(i)).catch(() => {});
    expect(MAX_INFLIGHT_PER_WORKER).toBe(2);
    expect(jobsOf(a)).toHaveLength(2);
    expect(jobsOf(b)).toHaveLength(2);
    expect(pool.queued).toBe(3);
    expect(pool.inFlight).toBe(7);
    pool.dispose();
  });

  it('dispatches queued jobs lowest priority first (FIFO among equals) as workers free up', async () => {
    const pool = makePool(1);
    const w = FakeWorker.instances[0]!;
    const done = new Set<number>();
    const order: number[] = [];
    const results = [
      pool.mesh(tagged(0), { priority: 50 }), pool.mesh(tagged(1), { priority: 40 }), // posted at once (free slots)
      pool.mesh(tagged(2), { priority: 30 }), pool.mesh(tagged(3), { priority: 5 }),
      pool.macro({ paletteKey: 'p', lod: 2, span: 8, mx: 4, mz: 0, payload: new ArrayBuffer(4), skyDefault: 15 } satisfies MacroJob, { priority: 5 }),
      pool.mesh(tagged(5)), // default priority 0: most urgent
    ];
    expect(jobsOf(w).map(m => m.scX ?? m.mx)).toEqual([0, 1]);
    for (let i = 0; i < 6; i++) order.push(answer(w, done));
    await Promise.all(results);
    expect(order).toEqual([0, 1, 5, 3, 4, 2]);
    expect(pool.inFlight).toBe(0);
  });

  it('an aborted queued job never reaches a worker and rejects with CancelledError at once', async () => {
    const pool = makePool(1);
    const w = FakeWorker.instances[0]!;
    const done = new Set<number>();
    const running = [pool.mesh(tagged(0)), pool.mesh(tagged(1))];
    const abort = new AbortController();
    const stale = tagged(2);
    const queued = pool.mesh(stale, { priority: 0, signal: abort.signal });
    const kept = pool.mesh(tagged(3), { priority: 9 });
    expect(pool.queued).toBe(2);
    abort.abort();
    await expect(queued).rejects.toBeInstanceOf(CancelledError);
    expect(pool.queued).toBe(1);
    expect(stale.compressed.byteLength).toBe(4); // never transferred
    answer(w, done);
    answer(w, done);
    answer(w, done);
    await Promise.all([...running, kept]);
    expect(jobsOf(w).map(m => m.scX)).toEqual([0, 1, 3]); // job 2 was never posted
    // An already-aborted signal is refused up front; aborting after dispatch lets the worker finish.
    await expect(pool.mesh(tagged(4), { signal: abort.signal })).rejects.toBeInstanceOf(CancelledError);
    const late = new AbortController();
    const posted = pool.mesh(tagged(5), { signal: late.signal });
    late.abort();
    answer(w, done);
    await expect(posted).resolves.toBeDefined();
    expect(pool.inFlight).toBe(0);
  });

  it('a failed worker hands its queue to the survivors and dispose rejects what still waits', async () => {
    const pool = makePool(2);
    const [a, b] = FakeWorker.instances as [FakeWorker, FakeWorker];
    const jobs = Array.from({ length: 6 }, (_, i) => pool.mesh(tagged(i)).catch((e: Error) => e.message));
    expect(pool.queued).toBe(2);
    a.onerror!({ message: 'gone' });
    expect(jobsOf(b)).toHaveLength(2); // b is still saturated: the queue waits for it
    const done = new Set<number>();
    answer(b, done);
    expect(jobsOf(b)).toHaveLength(3);
    pool.dispose();
    const out = await Promise.all(jobs);
    expect(out.filter(m => typeof m === 'string' && m.includes('gone'))).toHaveLength(2);
    expect(out.filter(m => m === 'pool disposed')).toHaveLength(3);
    expect(pool.inFlight).toBe(0);
  });
});

describe('MeshWorkerPool state broadcasts', () => {
  it('a worker failing during setPalette hands its queue to the survivors only after their palette', () => {
    const pool = makePool(2);
    const [a, b] = FakeWorker.instances as [FakeWorker, FakeWorker];
    for (let i = 0; i < 6; i++) void pool.mesh(tagged(i)).catch(() => {});
    expect(pool.queued).toBe(2);
    const post = a.postMessage.bind(a);
    a.postMessage = (msg) => { if (msg.type === 'palette') throw new Error('DataCloneError'); post(msg); };
    const mark = b.posted.length;
    pool.setPalette('q', ['minecraft:air'], ['minecraft:plains']);
    expect(a.terminated).toBe(true);
    expect(pool.size).toBe(1);
    expect(b.posted.slice(mark).map(m => m.type)).toEqual(['palette']);
    const done = new Set<number>();
    answer(b, done);
    answer(b, done);
    expect(b.posted.slice(mark).map(m => m.type)).toEqual(['palette', 'mesh', 'mesh']);
    expect(pool.queued).toBe(0);
    pool.dispose();
  });
});

describe('MeshWorkerPool palette lifetime and errors', () => {
  it('keeps a dropped palette alive for jobs still queued on the main thread, then drops it after them', () => {
    const pool = makePool(1);
    const w = FakeWorker.instances[0]!;
    const done = new Set<number>();
    for (let i = 0; i < 4; i++) void pool.mesh(tagged(i)).catch(() => {}); // 2 posted, 2 queued with palette 'p'
    pool.setPalette('p2', ['minecraft:air'], ['minecraft:plains']);
    pool.dropPalette('p'); // like WorldStream.installPalette on a palette extension
    expect(pool.hasPalette('p')).toBe(false);
    const mark = w.posted.length;
    expect(w.posted.slice(mark)).toEqual([]); // no drop-palette yet
    answer(w, done);
    expect(w.posted.slice(mark).map(m => m.type)).toEqual(['mesh']); // one queued 'p' job left: still alive
    answer(w, done);
    expect(w.posted.slice(mark).map(m => m.type + (m.key ? `:${m.key}` : ''))).toEqual(['mesh', 'mesh', 'drop-palette:p']);
    // re-registering a pending drop cancels it; aborting the last queued user settles it
    const abort = new AbortController();
    void pool.mesh(tagged(8)).catch(() => {});
    void pool.mesh({ ...tagged(9), paletteKey: 'p2' }, { signal: abort.signal }).catch(() => {});
    pool.setPalette('p3', ['minecraft:air'], ['minecraft:plains']);
    pool.dropPalette('p2');
    expect(w.posted.some(m => m.type === 'drop-palette' && m.key === 'p2')).toBe(false);
    abort.abort();
    expect(w.posted.at(-1)).toMatchObject({ type: 'drop-palette', key: 'p2' });
    pool.dispose();
  });

  it('tags worker refusals of the job bytes as data errors', async () => {
    const pool = makePool(1);
    const w = FakeWorker.instances[0]!;
    const a = pool.mesh(tagged(0)), b = pool.mesh(tagged(1));
    const [ja, jb] = jobsOf(w);
    w.onmessage!({ data: { type: 'error', job: ja!.job, message: 'crc32 mismatch', data: true } });
    w.onmessage!({ data: { type: 'error', job: jb!.job, message: 'unknown palette p' } });
    const ea = await a.catch((e: unknown) => e), eb = await b.catch((e: unknown) => e);
    expect(ea).toBeInstanceOf(MeshJobError);
    expect((ea as MeshJobError).dataError).toBe(true);
    expect((eb as MeshJobError).dataError).toBe(false);
  });
});

