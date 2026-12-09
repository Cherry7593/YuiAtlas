/**
 * Mesh worker pool: 2–4 dedicated workers (by `navigator.hardwareConcurrency`), least-loaded dispatch,
 * cancellable queued jobs. Falls back to a synchronous in-thread handler when Workers are unavailable
 * (unit tests, exotic embeds).
 */
import type { CompiledResources } from '../resources/baked';
import type { MeshResult } from '../mesh/vertex';
import { MeshHandler, type WorkerRequest, type WorkerResponse } from './handler';

export interface MeshJob {
  paletteKey: string;
  lod: number;
  scX: number;
  scZ: number;
  compressed: ArrayBuffer;
  crc32: number;
  rawSize: number;
  skyDefault: number;
}

/** A YMCR macro tile to merge into one far-field mesh (the payload buffer is transferred). */
export interface MacroJob {
  paletteKey: string;
  lod: number;
  span: number;
  mx: number;
  mz: number;
  payload: ArrayBuffer;
  skyDefault: number;
}

interface Endpoint {
  post(msg: WorkerRequest, transfer?: Transferable[]): void;
  onmessage: ((r: WorkerResponse) => void) | null;
  /** Called on async worker failure (onerror/messageerror). */
  onfail: ((e: Error) => void) | null;
  terminate(): void;
  busy: number;
}

class WorkerEndpoint implements Endpoint {
  busy = 0;
  onmessage: ((r: WorkerResponse) => void) | null = null;
  onfail: ((e: Error) => void) | null = null;

  constructor(private readonly worker: Worker) {
    worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.onmessage?.(e.data);
    worker.onerror = (e: ErrorEvent) => this.onfail?.(new Error(`worker error: ${e?.message ?? 'unknown'}`));
    worker.onmessageerror = () => this.onfail?.(new Error('worker messageerror'));
  }

  post(msg: WorkerRequest, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }

  terminate(): void {
    this.worker.terminate();
  }
}

/** Synchronous endpoint (responses delivered on a microtask to keep async semantics). */
export class InlineEndpoint implements Endpoint {
  busy = 0;
  onmessage: ((r: WorkerResponse) => void) | null = null;
  onfail: ((e: Error) => void) | null = null;
  private readonly handler = new MeshHandler();

  post(msg: WorkerRequest): void {
    const out = this.handler.handle(msg);
    if (out) queueMicrotask(() => this.onmessage?.(out.response));
  }

  terminate(): void {}
}

export type WorkerFactory = () => Worker;

export function defaultWorkerCount(): number {
  const hc = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;
  return Math.max(2, Math.min(4, hc - 1));
}

export class MeshWorkerPool {
  private readonly endpoints: Endpoint[] = [];
  private readonly pending = new Map<number, { resolve: (r: MeshResult) => void; reject: (e: Error) => void; ep: Endpoint }>();
  private nextJob = 1;
  private readonly palettes = new Map<string, { blockStates: string[]; biomes: string[] }>();
  private resources: CompiledResources | null = null;
  /** Rolling mean job time (ms) for the HUD. */
  meanMs = 0;

  constructor(factory: WorkerFactory | null, count = defaultWorkerCount()) {
    for (let i = 0; i < count; i++) {
      let ep: Endpoint;
      try {
        ep = factory && typeof Worker !== 'undefined' ? new WorkerEndpoint(factory()) : new InlineEndpoint();
      } catch {
        ep = new InlineEndpoint();
      }
      this.attach(ep);
      this.endpoints.push(ep);
      if (ep instanceof InlineEndpoint) break; // one inline handler is enough
    }
  }

  get size(): number {
    return this.endpoints.length;
  }

  get inFlight(): number {
    return this.pending.size;
  }

  private attach(ep: Endpoint): void {
    ep.onmessage = (r) => this.onResponse(ep, r);
    ep.onfail = (e) => this.failEndpoint(ep, e);
  }

  /** Safe post to a non-job message; a throwing endpoint is failed over. */
  private safePost(ep: Endpoint, msg: WorkerRequest): void {
    try {
      ep.post(msg);
    } catch (e) {
      this.failEndpoint(ep, e instanceof Error ? e : new Error(String(e)));
    }
  }

  /** Rejects the endpoint's pending jobs, terminates it and swaps in an inline fallback with state replayed. */
  private failEndpoint(ep: Endpoint, err: Error): void {
    const idx = this.endpoints.indexOf(ep);
    if (idx < 0) return; // already handled / disposed
    ep.onmessage = null;
    ep.onfail = null;
    try {
      ep.terminate();
    } catch {
      /* ignore */
    }
    for (const [id, p] of [...this.pending]) {
      if (p.ep !== ep) continue;
      this.pending.delete(id);
      p.reject(err);
    }
    ep.busy = 0;
    this.endpoints.splice(idx, 1);
    if (this.disposed) return;
    if (this.endpoints.length > 0) return; // other healthy endpoints remain
    const inline = new InlineEndpoint();
    this.attach(inline);
    this.endpoints.push(inline);
    try {
      if (this.resources) inline.post({ type: 'init', resources: this.resources });
    } catch {
      /* inline init failed; subsequent mesh jobs reject with an error response */
    }
    for (const [key, p] of this.palettes) inline.post({ type: 'palette', key, blockStates: p.blockStates, biomes: p.biomes });
  }

  setResources(res: CompiledResources): void {
    this.resources = res;
    for (const ep of [...this.endpoints]) this.safePost(ep, { type: 'init', resources: res });
  }

  hasPalette(key: string): boolean {
    return this.palettes.has(key);
  }

  setPalette(key: string, blockStates: string[], biomes: string[]): void {
    this.palettes.set(key, { blockStates, biomes });
    for (const ep of [...this.endpoints]) this.safePost(ep, { type: 'palette', key, blockStates, biomes });
  }

  dropPalette(key: string): void {
    if (!this.palettes.delete(key)) return;
    for (const ep of [...this.endpoints]) this.safePost(ep, { type: 'drop-palette', key });
  }

  /** Runs a mesh job on the least busy worker. The compressed buffer is transferred. */
  mesh(job: MeshJob): Promise<MeshResult> {
    return this.dispatch(id => ({ type: 'mesh', job: id, ...job }), job.compressed);
  }

  /** Decodes and merges a whole macro tile into one mesh on the least busy worker. The payload is transferred. */
  macro(job: MacroJob): Promise<MeshResult> {
    return this.dispatch(id => ({ type: 'macro', job: id, ...job }), job.payload);
  }

  private dispatch(message: (id: number) => WorkerRequest, transfer: ArrayBuffer): Promise<MeshResult> {
    if (this.disposed) return Promise.reject(new Error('pool disposed'));
    if (!this.resources) return Promise.reject(new Error('resources not set'));
    if (this.endpoints.length === 0) return Promise.reject(new Error('no worker endpoints'));
    let ep = this.endpoints[0]!;
    for (const e of this.endpoints) if (e.busy < ep.busy) ep = e;
    const id = this.nextJob++;
    ep.busy++;
    return new Promise<MeshResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, ep });
      try {
        ep.post(message(id), [transfer]);
      } catch (e) {
        this.failEndpoint(ep, e instanceof Error ? e : new Error(String(e)));
        if (this.pending.delete(id)) reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private onResponse(ep: Endpoint, r: WorkerResponse): void {
    const p = this.pending.get(r.job);
    if (!p) return;
    this.pending.delete(r.job);
    ep.busy = Math.max(0, ep.busy - 1);
    if (r.type === 'mesh') {
      this.meanMs = this.meanMs ? this.meanMs * 0.9 + r.ms * 0.1 : r.ms;
      p.resolve(r.result);
    } else p.reject(new Error(r.message));
  }

  private disposed = false;

  dispose(): void {
    this.disposed = true;
    for (const ep of this.endpoints) {
      ep.onmessage = null;
      ep.onfail = null;
      ep.terminate();
    }
    for (const p of this.pending.values()) p.reject(new Error('pool disposed'));
    this.pending.clear();
  }
}
