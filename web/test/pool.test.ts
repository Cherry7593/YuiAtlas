import { afterEach, describe, expect, it, vi } from 'vitest';
import { snapshot } from './vmapFixture';
import { compileResources } from '../src/resources/baked';
import { MeshWorkerPool, type MeshJob } from '../src/worker/pool';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessageerror: ((e: unknown) => void) | null = null;
  posted: { type: string }[] = [];
  terminated = false;
  throwOnMesh = false;
  constructor() {
    FakeWorker.instances.push(this);
  }
  postMessage(msg: { type: string }): void {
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
    w.onerror?.({ message: 'late' });
    await expect(pool.mesh(job())).rejects.toThrow('pool disposed');
  });
});
