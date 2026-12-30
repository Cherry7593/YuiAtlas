/**
 * Mesh worker pool: 2–8 dedicated workers (¾ of `navigator.hardwareConcurrency`), least-loaded dispatch.
 * Each worker runs at most `MAX_INFLIGHT_PER_WORKER` jobs; the rest wait on the main thread in a priority queue
 * (lower `priority` first, FIFO among equals), so a job aborted while still queued is dropped without ever
 * reaching a worker mailbox. Falls back to a synchronous in-thread handler when Workers are unavailable
 * (unit tests, exotic embeds).
 */
import type { CompiledResources } from '../resources/baked';
import { packResources } from './resourceMessage';
import type { MeshResult } from '../mesh/vertex';
import { CancelledError } from '../net/vmapProtocol';
import { MeshHandler, type WorkerRequest, type WorkerResponse } from './handler';

/** Jobs posted to one worker at a time: one running, one ready in its mailbox. */
export const MAX_INFLIGHT_PER_WORKER = 2;

export interface JobOptions {
  /** Lower runs first (default 0). */
  priority?: number;
  /** Aborting before the job reached a worker removes it from the queue and rejects with `CancelledError`. */
  signal?: AbortSignal;
}

/** A worker refused a job. `dataError`: the job's own bytes (CRC, Zstd, format), not the worker state. */
export class MeshJobError extends Error {
  constructor(message: string, readonly dataError: boolean) {
    super(message);
    this.name = 'MeshJobError';
  }
}

interface Waiting {
  seq: number;
  priority: number;
  paletteKey: string;
  message: (id: number) => WorkerRequest;
  transfer: ArrayBuffer;
  resolve: (r: MeshResult) => void;
  reject: (e: Error) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | null;
}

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
    this.worker.onmessage = this.worker.onmessageerror = this.worker.onerror = null;
    this.worker.terminate();
  }
}

/** Synchronous endpoint (responses delivered on a microtask to keep async semantics). */
class InlineEndpoint implements Endpoint {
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

type WorkerFactory = () => Worker;

/** ¾ of the logical cores (2..8), additionally capped on low-RAM devices (<= 6 GB) to avoid memory pressure. */
export function defaultWorkerCount(): number {
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }) : undefined;
  const hc = nav?.hardwareConcurrency ? nav.hardwareConcurrency : 4;
  const mem = nav?.deviceMemory;
  const cap = mem === undefined ? 8 : mem <= 2 ? 2 : mem <= 4 ? 3 : mem <= 6 ? 4 : 8;
  return Math.max(2, Math.min(cap, Math.floor(hc * 0.75)));
}

export class MeshWorkerPool {
  private readonly endpoints: Endpoint[] = [];
  private readonly pending = new Map<number, { resolve: (r: MeshResult) => void; reject: (e: Error) => void; ep: Endpoint }>();
  /** Jobs not yet posted to a worker. */
  private readonly waiting: Waiting[] = [];
  /** Palettes dropped by the owner while queued jobs still use them: dropped in the workers once those are posted. */
  private readonly pendingDrops = new Set<string>();
  /** >0 while state is broadcast to every worker: no job may overtake an `init` / `palette` message. */
  private holdFlush = 0;
  private nextSeq = 0;
  private nextJob = 1;
  private readonly palettes = new Map<string, { blockStates: string[]; biomes: string[] }>();
  private resources: CompiledResources | null = null;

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

  /** Jobs posted to workers or waiting for one. */
  get inFlight(): number {
    return this.pending.size + this.waiting.length;
  }

  /** Jobs waiting on the main thread for a worker slot. */
  get queued(): number {
    return this.waiting.length;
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
    if (this.endpoints.length > 0) { // other healthy endpoints remain
      this.flush();
      return;
    }
    const inline = new InlineEndpoint();
    this.attach(inline);
    this.endpoints.push(inline);
    try {
      if (this.resources) inline.post({ type: 'init', resources: this.resources });
    } catch {
      /* inline init failed; subsequent mesh jobs reject with an error response */
    }
    for (const [key, p] of this.palettes) inline.post({ type: 'palette', key, blockStates: p.blockStates, biomes: p.biomes });
    this.flush();
  }

  /** Posts `msg` to every endpoint before any queued job may be dispatched again. */
  private broadcast(msg: WorkerRequest): void {
    this.holdFlush++;
    try {
      for (const ep of [...this.endpoints]) this.safePost(ep, msg);
    } finally {
      this.holdFlush--;
    }
    this.flush();
  }

  setResources(res: CompiledResources): void {
    if (this.disposed) return;
    this.resources = res;
    const inline = this.endpoints[0] instanceof InlineEndpoint;
    this.broadcast({ type: 'init', resources: inline || !res.blocks.length ? res : packResources(res) });
  }

  hasPalette(key: string): boolean {
    return this.palettes.has(key) && !this.pendingDrops.has(key);
  }

  setPalette(key: string, blockStates: string[], biomes: string[]): void {
    if (this.disposed) return;
    this.pendingDrops.delete(key);
    this.palettes.set(key, { blockStates, biomes });
    this.broadcast({ type: 'palette', key, blockStates, biomes });
  }

  /**
   * Drops a palette in every worker. Workers handle messages in order, so jobs already posted finish first; jobs still
   * queued on the main thread keep it alive until they are posted (or cancelled).
   */
  dropPalette(key: string): void {
    if (!this.palettes.has(key)) return;
    if (this.waiting.some(w => w.paletteKey === key)) {
      this.pendingDrops.add(key);
      return;
    }
    this.pendingDrops.delete(key);
    this.palettes.delete(key);
    this.broadcast({ type: 'drop-palette', key });
  }

  /** Completes deferred drops no queued job needs any more. */
  private settleDrops(): void {
    if (this.pendingDrops.size === 0 || this.disposed) return;
    for (const key of [...this.pendingDrops]) {
      if (this.waiting.some(w => w.paletteKey === key)) continue;
      this.dropPalette(key);
    }
  }

  /** Runs a mesh job on the least busy worker. The compressed buffer is transferred once it is posted. */
  mesh(job: MeshJob, options?: JobOptions): Promise<MeshResult> {
    return this.dispatch(id => ({ type: 'mesh', job: id, ...job }), job.compressed, job.paletteKey, options);
  }

  /** Decodes and merges a whole macro tile into one mesh on the least busy worker. The payload is transferred. */
  macro(job: MacroJob, options?: JobOptions): Promise<MeshResult> {
    return this.dispatch(id => ({ type: 'macro', job: id, ...job }), job.payload, job.paletteKey, options);
  }

  private dispatch(message: (id: number) => WorkerRequest, transfer: ArrayBuffer, paletteKey: string,
    options: JobOptions = {}): Promise<MeshResult> {
    if (this.disposed) return Promise.reject(new Error('pool disposed'));
    if (!this.resources) return Promise.reject(new Error('resources not set'));
    if (this.endpoints.length === 0) return Promise.reject(new Error('no worker endpoints'));
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(new CancelledError());
    const priority = Number.isFinite(options.priority) ? options.priority! : 0;
    const promise = new Promise<MeshResult>((resolve, reject) => {
      const w: Waiting = { seq: this.nextSeq++, priority, paletteKey, message, transfer, resolve, reject, signal, onAbort: null };
      if (signal) {
        w.onAbort = () => {
          const i = this.waiting.indexOf(w);
          if (i < 0) return; // already posted: the worker finishes it, the caller discards the result
          this.waiting.splice(i, 1);
          w.onAbort = null;
          reject(new CancelledError());
          this.settleDrops();
        };
        signal.addEventListener('abort', w.onAbort, { once: true });
      }
      this.waiting.push(w);
    });
    this.flush();
    return promise;
  }

  /** The owning stream may move while a mesh waits behind the worker mailbox limit. */
  setPriority(signal: AbortSignal, priority: number): void {
    if (!Number.isFinite(priority)) return;
    for (const job of this.waiting) if (job.signal === signal) job.priority = priority;
  }

  /** Least busy endpoint with a free slot, or null when every worker is saturated. */
  private freeEndpoint(): Endpoint | null {
    let best: Endpoint | null = null;
    for (const e of this.endpoints) if (e.busy < MAX_INFLIGHT_PER_WORKER && (!best || e.busy < best.busy)) best = e;
    return best;
  }

  /** Index of the most urgent waiting job (lowest priority, then oldest). */
  private nextWaiting(): number {
    let best = 0;
    for (let i = 1; i < this.waiting.length; i++) {
      const a = this.waiting[i]!, b = this.waiting[best]!;
      if (a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
    }
    return best;
  }

  /** Posts waiting jobs, most urgent first, while some worker has a free slot. */
  private flush(): void {
    this.dispatchWaiting();
    if (this.holdFlush === 0) this.settleDrops();
  }

  private dispatchWaiting(): void {
    while (!this.disposed && this.holdFlush === 0 && this.waiting.length > 0) {
      const ep = this.freeEndpoint();
      if (!ep) return;
      const [w] = this.waiting.splice(this.nextWaiting(), 1) as [Waiting];
      if (w.onAbort) {
        w.signal!.removeEventListener('abort', w.onAbort);
        w.onAbort = null;
      }
      const id = this.nextJob++;
      ep.busy++;
      this.pending.set(id, { resolve: w.resolve, reject: w.reject, ep });
      try {
        ep.post(w.message(id), [w.transfer]);
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        if (this.pending.delete(id)) w.reject(err);
        ep.busy = Math.max(0, ep.busy - 1);
        this.failEndpoint(ep, err); // swaps in a fallback and flushes the rest itself
        return;
      }
    }
  }

  private onResponse(ep: Endpoint, r: WorkerResponse): void {
    const p = this.pending.get(r.job);
    if (!p) return;
    this.pending.delete(r.job);
    ep.busy = Math.max(0, ep.busy - 1);
    if (r.type === 'mesh') p.resolve(r.result);
    else p.reject(new MeshJobError(r.message, r.data === true));
    this.flush();
  }

  private disposed = false;

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resources = null;
    this.palettes.clear();
    for (const ep of this.endpoints) {
      ep.onmessage = null;
      ep.onfail = null;
      try { ep.terminate(); } catch { /* still drain all other endpoints and promises */ }
    }
    this.endpoints.length = 0;
    for (const p of this.pending.values()) p.reject(new Error('pool disposed'));
    this.pending.clear();
    for (const w of this.waiting.splice(0)) {
      if (w.onAbort) w.signal!.removeEventListener('abort', w.onAbort);
      w.reject(new Error('pool disposed'));
    }
    this.pendingDrops.clear();
  }
}
