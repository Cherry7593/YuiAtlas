import type { MeshResult } from '../mesh/vertex';
import { CancelledError, StaleSnapshotError, type FrameData, type MacroData } from '../net/vmapClient';
import { abortable } from '../net/vmapProtocol';
import { meshBytes } from './streamMemory';
import type { StreamSession } from './streamSession';

interface Candidate { lod: number; priority: number }
// Preserve distance ordering within the sharp bands; discount them against coarse background jobs.
const meshPriority = (w: Candidate) => w.lod <= 1 ? w.priority * 0.75 : w.priority;

interface Task<W> {
  key: string;
  want: W;
  gen: number;
  stage: 'fetch' | 'mesh';
  /** A cancelled worker still occupies a slot until its promise settles. */
  orphan: boolean;
  abort: AbortController;
}
interface Failure<W> { want: W; count: number; until: number }
/** `snapshot` is the epoch the mesh was built from, not the epoch of its upload. */
interface Resident { lod: number; bytes: number; used: number; snapshot: number; sx: number; sz: number }
export interface Ready<W> { want: W; gen: number; mesh: MeshResult; snapshot: number; bytes: number }

/** Per-layer differences: detail fetches are keyed and reprioritizable; macro fetches use an abort signal. */
interface LayerOps<W, D> {
  key(w: W): string;
  enabled?(): boolean;
  fetch(w: W, priority: number, signal: AbortSignal): Promise<D | null>;
  cancelFetch?(w: W): void;
  reprioritize?(w: W): void;
  accept?(data: D): boolean;
  missing(w: W): void;
  mesh(w: W, data: D, palette: string, priority: number, signal: AbortSignal): Promise<MeshResult>;
  install(ready: Ready<W>): void;
}

class ReadyQueue<W extends Candidate> {
  private readonly map = new Map<string, Ready<W>>();
  bytes = 0;

  get size(): number { return this.map.size; }
  has(key: string): boolean { return this.map.has(key); }
  entries() { return this.map.entries(); }

  set(key: string, ready: Ready<W>): void {
    this.delete(key);
    this.map.set(key, ready);
    this.bytes += ready.bytes;
  }

  delete(key: string): void {
    const r = this.map.get(key);
    if (!r) return;
    this.map.delete(key);
    this.bytes -= r.bytes;
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }

  /** Only discard stale results here; new completions can arrive out of order before drain. */
  replan(wants: ReadonlyMap<string, W>): void {
    for (const [key, r] of this.map) if (wants.get(key)?.lod !== r.want.lod) this.delete(key);
  }

  /** Bounded to twice the task count; pick only as many as fit, without sorting or copying the queue. */
  take(wants: ReadonlyMap<string, W>): Ready<W> {
    let best: Ready<W> | undefined, key = '', priority = Infinity;
    for (const [k, r] of this.map) {
      const p = wants.get(k)?.priority ?? Infinity;
      if (!best || p < priority) { best = r; key = k; priority = p; }
    }
    this.delete(key);
    return best!;
  }
}

const toError = (e: unknown): Error => e instanceof Error ? e : new Error(String(e));

/** One independent queue per layer. Only the session (not the task or ready slots) is shared. */
export class LayerScheduler<W extends Candidate, D extends FrameData | MacroData> {
  readonly residents = new Map<string, Resident>();
  readonly finished = new ReadyQueue<W>();
  wants = new Map<string, W>();
  private readonly since = new Map<string, number>();
  private readonly tasks = new Map<string, Task<W>>();
  private readonly failures = new Map<string, Failure<W>>();
  private readonly queue: W[] = [];
  private head = 0;
  private orphans = 0;

  constructor(private readonly session: StreamSession, private readonly limit: number, private readonly ops: LayerOps<W, D>) {}

  get inFlight(): number { return this.tasks.size + this.orphans; }

  valid(key: string): boolean {
    return (this.residents.get(key)?.snapshot ?? -Infinity) >= (this.since.get(key) ?? this.session.base);
  }

  private startable(key: string, w: W): boolean {
    if (this.tasks.has(key) || this.finished.has(key)) return false;
    const r = this.residents.get(key);
    if (r && r.lod === w.lod && r.snapshot >= (this.since.get(key) ?? this.session.base)) return false;
    const failure = this.failures.get(key);
    if (!failure || failure.want.lod !== w.lod || failure.until <= this.session.now) return true;
    this.session.replanAt = Math.min(this.session.replanAt, failure.until);
    return false;
  }

  replan(wants: Map<string, W>): void {
    this.wants = wants;
    for (const task of this.tasks.values()) {
      const w = wants.get(task.key);
      if (!w || w.lod !== task.want.lod) this.cancel(task);
      else if (task.stage === 'fetch') this.ops.reprioritize?.(w);
      else this.session.reprioritize(task.abort.signal, meshPriority(w));
    }
    this.finished.replan(wants);
    this.queue.length = 0;
    for (const w of wants.values()) if (this.startable(this.ops.key(w), w)) this.queue.push(w);
    this.queue.sort((a, b) => a.priority - b.priority);
    this.head = 0;
  }

  /** Each layer has half the byte allowance and reserves a ready slot for each running task. */
  pump(): void {
    const s = this.session;
    if (s.paused || !s.ready() || this.ops.enabled?.() === false) return;
    while (this.inFlight < this.limit && this.finished.size + this.tasks.size < this.limit * 2 &&
        (!this.finished.size || this.finished.bytes < s.readyBudget / 2) && this.head < this.queue.length) {
      const want = this.queue[this.head++]!, key = this.ops.key(want);
      if (this.wants.get(key) !== want || !this.startable(key, want)) continue;
      const task: Task<W> = { key, want, gen: s.gen, stage: 'fetch', orphan: false, abort: new AbortController() };
      this.tasks.set(key, task);
      void this.run(task);
    }
  }

  private cancel(task: Task<W>): void {
    if (this.tasks.get(task.key) !== task) return;
    this.tasks.delete(task.key);
    if (task.stage === 'fetch') this.ops.cancelFetch?.(task.want);
    else {
      task.orphan = true;
      this.orphans++;
    }
    // A job still waiting in the pool rejects promptly; a running one keeps its slot until finally.
    task.abort.abort();
  }

  cancelAll(fetchOnly = false): void {
    for (const t of this.tasks.values()) if (!fetchOnly || t.stage === 'fetch') this.cancel(t);
  }

  invalidate(key: string, snapshot: number): void {
    this.since.set(key, snapshot);
    const task = this.tasks.get(key);
    if (task) this.cancel(task);
    this.finished.delete(key);
    this.failures.delete(key);
  }

  invalidateShard(inside: (w: W) => boolean): void {
    for (const t of this.tasks.values()) if (inside(t.want)) this.cancel(t);
    for (const [k, r] of this.finished.entries()) if (inside(r.want)) this.finished.delete(k);
    for (const [k, f] of this.failures) if (inside(f.want)) this.failures.delete(k);
  }

  /** Stop all work without removing any displayed meshes. */
  reset(): void {
    this.cancelAll();
    this.finished.clear();
    this.since.clear();
    this.failures.clear();
    this.wants.clear();
    this.queue.length = this.head = 0;
  }

  private current(task: Task<W>, snapshot: number | null): boolean {
    return this.tasks.get(task.key) === task && this.session.live(task.gen, snapshot, this.since.get(task.key));
  }

  private backOff(key: string, want: W, error: Error | null): void {
    const prev = this.failures.get(key);
    const count = prev && prev.want.lod === want.lod ? prev.count + 1 : 1;
    const until = this.session.now + Math.min(60_000, 2000 * 2 ** (count - 1));
    this.failures.set(key, { want, count, until });
    this.session.replanAt = Math.min(this.session.replanAt, until);
    if (error) this.session.onError(error, true);
  }

  private async run(task: Task<W>): Promise<void> {
    const { key, want, gen, abort } = task, s = this.session;
    try {
      for (let retried = false; ; retried = true) {
        task.stage = 'fetch';
        const data = await this.ops.fetch(want, this.wants.get(key)?.priority ?? want.priority, abort.signal);
        if (!this.current(task, data?.snapshot ?? null) || !s.paletteKey) return;
        if (!data) {
          this.ops.missing(want);
          // An unsupported layer resets itself. A missing individual frame retries silently.
          if (this.tasks.get(key) === task) this.backOff(key, want, null);
          return;
        }
        if (this.ops.accept?.(data) === false) { s.dirty = true; return; }
        task.stage = 'mesh';
        const palette = s.paletteKey;
        let mesh: MeshResult;
        try {
          mesh = await this.ops.mesh(want, data, palette, meshPriority(this.wants.get(key) ?? want), abort.signal);
        } catch (e) {
          s.forgetRefused(data, e);
          if (retried || !s.paletteMismatch(e) || !this.current(task, data.snapshot)) throw e;
          // The transferred buffer is detached. Share one palette refresh, then refetch the bytes once.
          task.stage = 'fetch';
          // Stop waiting for a cancelled tile without interrupting other users of the shared refresh.
          await abortable(s.recoverPalette(palette), abort.signal);
          if (!this.current(task, null)) return;
          continue;
        }
        if (!this.current(task, data.snapshot)) return;
        const ready = { want, gen, mesh, snapshot: data.snapshot, bytes: meshBytes(mesh) };
        if (s.uploads.canUpload() && !this.finished.size) this.upload(key, ready);
        else this.finished.set(key, ready);
        return;
      }
    } catch (e) {
      if (s.disposed || e instanceof CancelledError || gen !== s.gen || this.tasks.get(key) !== task) return;
      if (e instanceof StaleSnapshotError) { s.dirty = true; return; } // retry on the next plan without backoff
      this.backOff(key, want, toError(e));
    } finally {
      if (task.orphan) this.orphans--;
      if (this.tasks.get(key) === task) this.tasks.delete(key);
      if (!s.disposed) this.pump();
    }
  }

  private upload(key: string, ready: Ready<W>): void {
    this.session.replanAt = 0; // account for newly pinned bytes at the next planning tick
    this.session.uploads.timedUpload(() => this.ops.install(ready));
    this.failures.delete(key);
  }

  /** A queued result has no live task: check both generation and partial invalidation before uploading. */
  drain(): void {
    if (this.finished.size) {
      while (this.finished.size && this.session.uploads.canUpload()) {
        const r = this.finished.take(this.wants), key = this.ops.key(r.want);
        if (this.wants.get(key)?.lod !== r.want.lod || !this.session.live(r.gen, r.snapshot, this.since.get(key))) continue;
        try {
          this.upload(key, r);
        } catch (e) {
          this.backOff(key, r.want, toError(e));
        }
      }
    }
    this.pump();
  }
}
