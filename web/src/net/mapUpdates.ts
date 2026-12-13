import type { ShardMeta } from './api';
import { mergeUpdate, planUpdate, type PendingUpdate } from './pendingUpdate';
import type { VmapClient } from './vmapClient';

const COOLDOWN_MS = 30_000;

/** One publication queue per world. Never interrupt an opening handshake or a previous publication. */
export class MapUpdates {
  private pending: PendingUpdate | null = null;
  private applying = false;
  private lastReload = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private openingView = true;

  constructor(
    private readonly world: string,
    private readonly client: Pick<VmapClient, 'state' | 'etag' | 'sharded' | 'mapUpdated' | 'updateShards' | 'open'>,
    private readonly refreshMeta: () => void,
    private readonly report: (error: unknown) => void,
  ) {}

  queue(etag: string, coords: [number, number][], shards?: ShardMeta[], paletteEtag?: string): void {
    if (this.disposed) return;
    this.pending = mergeUpdate(this.pending, this.world, etag, coords, shards, paletteEtag);
    this.flush();
  }

  changed(partial: boolean): void {
    if (this.applying) return;
    if (!partial) this.lastReload = performance.now();
    if (this.pending) this.flush();
  }

  settle(): void {
    this.openingView = false;
    if (this.pending) this.flush();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.pending = null;
  }

  private flush = (): void => {
    clearTimeout(this.timer);
    const c = this.client, p = this.pending;
    if (!p || this.applying || c.state === 'opening' || (c.sharded && this.openingView)) return;
    if (c.state === 'ready' && c.etag === p.etag) { this.pending = null; return; }
    const wait = this.lastReload + COOLDOWN_MS - performance.now();
    if (wait > 0 && c.state === 'ready' && !c.sharded) {
      this.timer = setTimeout(this.flush, wait);
      return;
    }
    const plan = planUpdate(p, c.sharded);
    this.pending = null;
    // Set before calling the client: a cached update may notify listeners synchronously.
    this.applying = true;
    const run = plan.kind === 'shards' ? c.updateShards(plan.etag, plan.shards, plan.paletteEtag)
      : plan.kind === 'coords' ? c.mapUpdated(plan.etag, plan.coords, plan.tags)
      : c.sharded ? c.open('reset') : c.mapUpdated(plan.etag, [], plan.tags);
    void run.catch(err => { if (!this.disposed) this.report(err); }).then(() => {
      this.applying = false;
      this.lastReload = performance.now();
      if (this.pending) this.flush();
    });
    this.refreshMeta();
  };
}
