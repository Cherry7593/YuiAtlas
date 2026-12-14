import type { FrameData, MacroData, VmapClient } from '../net/vmapClient';
import { MeshJobError, type MeshWorkerPool } from '../worker/pool';
import { MAX_UPLOADS_PER_FRAME, READY_BUDGET_BYTES, UPLOAD_BUDGET_MS, type WorldStreamOptions } from './streamOptions';

const PALETTE_RANGE = /\b(block state|biome) id out of range\b/;

/** One allowance for all GPU installs between animation frames, including async completions. */
export class FrameUploads {
  private frame = NaN;
  private readonly uploadCap: number;
  /** Infinity with an explicit `uploadsPerFrame` (count only). */
  private readonly uploadBudget: number;
  private readonly clock: () => number;
  private uploads = 0;
  /** Time spent uploading since the last `update`. */
  private uploadMs = 0;

  constructor(options: WorldStreamOptions = {}) {
    if (options.uploadsPerFrame !== undefined) {
      this.uploadCap = Math.max(1, options.uploadsPerFrame);
      this.uploadBudget = Infinity;
    } else {
      this.uploadCap = MAX_UPLOADS_PER_FRAME;
      this.uploadBudget = Math.max(0, options.uploadBudgetMs ?? UPLOAD_BUDGET_MS);
    }
    this.clock = options.clock ?? (() => performance.now());
  }

  beginFrame(now: number): void {
    if (this.frame === now) return;
    this.frame = now;
    this.uploads = 0;
    this.uploadMs = 0;
  }

  /** Room left in this frame's upload budget (the first upload of a frame always fits). */
  canUpload(): boolean {
    return this.uploads < this.uploadCap && (this.uploads === 0 || this.uploadMs < this.uploadBudget);
  }

  timedUpload(install: () => void): void {
    const t0 = this.uploadBudget === Infinity ? 0 : this.clock();
    this.uploads++;
    try {
      install();
    } finally {
      if (this.uploadBudget !== Infinity) this.uploadMs += this.clock() - t0;
    }
  }
}

/** Both layers must use the same snapshot, palette recovery flight and per-frame upload allowance. */
export class StreamSession {
  disposed = false;
  /** Bumped on every full invalidation; tasks from an older generation never upload. */
  gen = 0;
  /** Client snapshot adopted through a change event (or at construction); -1 = none. */
  snapshot = -1;
  /** Oldest FrameData snapshot still valid for coordinates without a partial invalidation. */
  base = 0;
  dimension = -1;
  paletteKey: string | null = null;
  /** The single in-flight palette recovery shared by every job that failed on an unknown id. */
  private paletteRefresh: Promise<void> | null = null;
  dirty = true;
  /** Earliest retry or residency change to consider on the normal planning cadence. */
  replanAt = Infinity;
  now = 0;
  /** 2D-only heights (`setPaused`): nothing new is fetched and running work was cancelled. */
  paused = false;
  readyBudget: number;
  readonly uploads: FrameUploads;

  constructor(
    private readonly client: VmapClient,
    private readonly pool: MeshWorkerPool,
    private readonly prefix: string,
    readonly onError: (err: Error, retryingChunk?: boolean) => void,
    options: WorldStreamOptions,
  ) {
    this.uploads = new FrameUploads(options);
    this.readyBudget = Math.max(0, options.readyBudgetBytes ?? READY_BUDGET_BYTES);
  }

  beginFrame(now: number): void {
    this.now = now;
    this.uploads.beginFrame(now);
  }

  reprioritize(signal: AbortSignal, priority: number): void {
    this.pool.setPriority?.(signal, priority);
  }

  /** Sharded clients bump the snapshot for every shard change: there the stream never pins it. */
  ready(): boolean {
    return !this.disposed && this.snapshot !== -1 && this.paletteKey !== null &&
      (this.client.sharded || this.snapshot === this.client.snapshot) && this.client.state === 'ready';
  }

  /**
   * Same stream generation and client snapshot; a data snapshot must not predate a partial invalidation.
   * Sharded clients bump the snapshot for every shard change: there a shard change cancels its own work instead.
   */
  live(gen: number, snapshot: number | null, since: number | undefined): boolean {
    return !this.disposed && gen === this.gen && (this.client.sharded || this.snapshot === this.client.snapshot) &&
      this.client.state === 'ready' && (snapshot === null || snapshot >= (since ?? this.base));
  }

  installPalette(): void {
    const pal = this.client.palette;
    if (!pal) return;
    // Sharded worlds share one append-only palette keyed by its ETag: shard changes never resend it.
    const tag = this.client.sharded ? this.client.paletteEtag : this.snapshot;
    const key = `${this.prefix}palette:${tag}`;
    if (key === this.paletteKey) return;
    this.pool.setPalette(key, pal.blockStates, pal.biomes);
    // Workers process messages in order (jobs already posted with the old key finish first), and the pool keeps a
    // dropped palette alive for the jobs it still queues on the main thread.
    if (this.paletteKey) this.pool.dropPalette(this.paletteKey);
    this.paletteKey = key;
  }

  /** A worker rejected a frame for an id the installed (append-only) shared palette does not know yet. */
  paletteMismatch(e: unknown): boolean {
    return this.client.sharded && e instanceof Error && PALETTE_RANGE.test(e.message);
  }

  /**
   * Waits until a newer palette than `usedKey` may be installed: refreshes it from the server (single flight shared by
   * every failing job) unless it was replaced meanwhile. The client announces the new palette with a change event.
   */
  async recoverPalette(usedKey: string): Promise<void> {
    if (this.paletteKey !== usedKey) return;
    this.paletteRefresh ??= this.client.refreshPalette().finally(() => { this.paletteRefresh = null; });
    await this.paletteRefresh;
  }

  /**
   * A worker refused these very bytes (CRC, Zstd, format; not a cancel, a pool/worker failure or an id the shared
   * palette does not know yet): never replay a cached bad copy.
   */
  forgetRefused(data: FrameData | MacroData, e: unknown): void {
    if (!(e instanceof MeshJobError) || !e.dataError || this.paletteMismatch(e)) return;
    this.client.forget?.(data);
  }

  dropPalette(): void {
    if (this.paletteKey) this.pool.dropPalette(this.paletteKey);
    this.paletteKey = null;
  }
}
