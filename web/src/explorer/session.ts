/**
 * State of the structure and biome search: the catalogue of the current world, the selected entries with their
 * positions, and the map layer drawn from them. No DOM here; `ui/explorerPanel.ts` renders it.
 *
 * Nothing is requested before the panel is opened. Everything belongs to one world: switching it, or switching the
 * module off, cancels all requests and drops selection and layer, and a late answer never reaches the next world.
 */
import type { MarkerSetSpec } from '../ext/markerSets';
import { HttpError } from '../net/api';
import { isTransient, retryTransient } from '../net/retry';
import { buildLayer, KINDS, parseCatalog, parsePositions, planLayer, REQUEST_LIMIT, type Catalog, type ExplorerEntry, type ExplorerKind, type Loaded, type Plan, type Positions } from './data';

export interface ExplorerSource {
  catalog(world: string, signal: AbortSignal): Promise<unknown>;
  positions(world: string, kind: ExplorerKind, id: string, query: { x: number; z: number; limit: number }, signal: AbortSignal): Promise<unknown>;
}
export interface SessionHost extends ExplorerSource {
  /** Where the visitor looks, and from how far. */
  view(): { x: number; z: number; distance: number };
  layer(spec: MarkerSetSpec | null): void;
  /** Catalogue, selection or drawn amounts changed. */
  changed(): void;
}
export interface Selected { readonly seq: number; entry: ExplorerEntry; status: 'loading' | 'ready' | 'error'; data: Positions | null;
  /** `data` is still that of an earlier view: asking again for this one failed. */
  stale: boolean;
}
interface Item extends Selected { abort: AbortController | null; failures: number; retryAt: number }

export const MAX_SELECTED = 40;
/** The server builds two answers at a time and turns others away after a short wait. */
const PARALLEL = 2;
const ATTEMPTS = 4, RETRY_MS = 1000;
/** While the first index is still growing and the panel is open. */
const POLL_MS = 30_000;
/** Opening the panel again sooner keeps the catalogue. */
const FRESH_MS = 30_000;
const FOLLOW_MS = 400, REFETCH_MS = 1000, REFETCH_MAX_MS = 60_000;
const WORLD_LIMIT = 30_000_000;

const EMPTY: Plan = { points: [], rects: [], amount: { structures: { shown: 0, total: 0 }, biomes: { shown: 0, total: 0 } } };
const keyOf = (e: Pick<ExplorerEntry, 'kind' | 'id'>) => `${e.kind}/${e.id}`;
const block = (v: number) => Math.round(Math.max(-WORLD_LIMIT, Math.min(WORLD_LIMIT, v)));

export class ExplorerSession {
  catalog: Catalog | null = null;
  /** `missing`: switched on, but this world has no usable index (yet). */
  status: 'idle' | 'loading' | 'ready' | 'missing' | 'error' = 'idle';
  plan: Plan = EMPTY;
  private world: string | null = null;
  private enabled = false;
  private active = false;
  private items = new Map<string, Item>();
  private seq = 0;
  /** The catalogue request in flight. */
  private request: AbortController | null = null;
  private loadedAt = -Infinity;
  /** The last check of a catalogue still on display failed: it may list what is hidden by now. */
  private unchecked = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = 0;
  private queue: Item[] = [];
  private shown = '';
  private planned = { x: 0, z: 0 };
  private followAt = 0;

  constructor(private readonly host: SessionHost) {}

  get selected(): readonly Selected[] { return [...this.items.values()]; }
  get count(): number { return this.items.size; }
  get(entry: Pick<ExplorerEntry, 'kind' | 'id'>): Selected | undefined { return this.items.get(keyOf(entry)); }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on; this.reset();
  }

  setWorld(world: string | null): void {
    if (world === this.world) return;
    this.world = world; this.reset();
  }

  /** The panel was opened or closed. */
  setActive(on: boolean): void {
    this.active = on;
    if (!on && this.unchecked && this.items.size) return; // what is on the map still needs its check
    clearTimeout(this.timer);
    if (on && (this.unchecked || this.status !== 'ready' || !this.catalog?.complete || Date.now() - this.loadedAt > FRESH_MS)) void this.refresh();
  }

  /** The connection came back, maybe with other hiding rules: check what is on screen. */
  revalidate(): void {
    // An answer still under way may be from before the change.
    this.request?.abort(); this.request = null;
    if (this.active || this.items.size) { void this.refresh(); return; }
    // Nothing on display: ask when the panel is opened again, and show nothing of the old answer then.
    clearTimeout(this.timer);
    this.catalog = null; this.status = 'idle'; this.unchecked = false;
  }

  dispose(): void { this.enabled = this.active = false; this.reset(); }

  private reset(): void {
    this.request?.abort(); this.request = null;
    clearTimeout(this.timer);
    this.catalog = null; this.status = 'idle'; this.loadedAt = -Infinity; this.unchecked = false;
    this.drop();
    if (this.active) void this.refresh();
    this.host.changed();
  }

  private drop(): void {
    for (const item of this.items.values()) this.cancel(item);
    this.items.clear();
    this.draw();
  }

  private cancel(item: Item): void {
    item.abort?.abort(); item.abort = null;
    this.queue = this.queue.filter(i => i !== item);
  }

  async refresh(): Promise<void> {
    const { world } = this;
    if (!this.enabled || world === null || this.request) return;
    const { signal } = this.request = new AbortController();
    clearTimeout(this.timer);
    if (!this.catalog) { this.status = 'loading'; this.host.changed(); }
    try {
      const raw = await retryTransient(() => this.host.catalog(world, signal), { signal, attempts: ATTEMPTS, baseMs: RETRY_MS });
      if (signal.aborted) return;
      const catalog = parseCatalog(raw, world);
      if (!catalog) throw new Error('unexpected explorer catalogue');
      this.catalog = catalog; this.status = 'ready'; this.loadedAt = Date.now(); this.unchecked = false;
      this.reconcile(catalog);
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof HttpError && err.status === 404) {
        // No longer published: nothing of it may stay on the map either.
        this.catalog = null; this.status = 'missing'; this.unchecked = false;
        this.drop();
      } else {
        console.warn('YuiAtlas', err);
        if (this.catalog) this.unchecked = true; else this.status = 'error';
      }
    }
    this.request = null;
    const growing = this.active && (this.status === 'missing' || (this.catalog && !this.catalog.complete));
    if (growing || (this.unchecked && (this.active || this.items.size))) {
      this.timer = setTimeout(() => { if (this.active || this.items.size) void this.refresh(); }, POLL_MS);
    }
    this.host.changed();
  }

  /** Selected entries the server no longer lists (hidden or gone) are dropped, changed ones load again. */
  private reconcile(catalog: Catalog): void {
    const now = new Map(KINDS.flatMap(kind => catalog[kind]).map(e => [keyOf(e), e]));
    for (const [key, item] of this.items) {
      const entry = now.get(key);
      if (!entry) { this.cancel(item); this.items.delete(key); continue; }
      const changed = entry.count !== item.entry.count;
      item.entry = entry;
      if (changed && item.retryAt !== Infinity) this.load(item); // a lasting failure waits for the visitor
    }
    this.draw();
  }

  /** Selects what still fits; false when `MAX_SELECTED` left some out. */
  select(entries: readonly ExplorerEntry[]): boolean {
    let fits = true;
    for (const entry of entries) {
      const key = keyOf(entry);
      if (this.items.has(key)) continue;
      if (this.items.size >= MAX_SELECTED) { fits = false; break; }
      const item: Item = { seq: ++this.seq, entry, status: 'loading', data: null, stale: false, abort: null, failures: 0, retryAt: 0 };
      this.items.set(key, item);
      this.load(item);
    }
    this.host.changed();
    return fits;
  }

  deselect(entry: ExplorerEntry): void {
    const key = keyOf(entry), item = this.items.get(key);
    if (!item) return;
    this.cancel(item); this.items.delete(key);
    this.draw(); this.host.changed();
  }

  clear(): void { this.drop(); this.host.changed(); }

  retry(entry: ExplorerEntry): void {
    const item = this.items.get(keyOf(entry));
    if (item && (item.stale || item.status === 'error')) { this.load(item); this.host.changed(); }
  }

  /** Queues a request; positions already on the map stay until the new ones arrive. */
  private load(item: Item): void {
    this.cancel(item); item.abort = new AbortController();
    if (!item.data) item.status = 'loading';
    this.queue.push(item);
    this.pump();
  }

  private pump(): void {
    while (this.running < PARALLEL) {
      const item = this.queue.shift();
      if (!item) return;
      this.running++;
      void this.fetch(item, item.abort!.signal).finally(() => { this.running--; this.pump(); });
    }
  }

  private async fetch(item: Item, signal: AbortSignal): Promise<void> {
    const { kind, id } = item.entry, world = this.world!, view = this.host.view(), x = block(view.x), z = block(view.z);
    try {
      const raw = await retryTransient(() => this.host.positions(world, kind, id, { x, z, limit: REQUEST_LIMIT[kind] }, signal), { signal, attempts: ATTEMPTS, baseMs: RETRY_MS });
      if (signal.aborted) return;
      const data = parsePositions(raw, item.entry, [x, z]);
      if (!data) throw new Error('unexpected explorer positions');
      item.data = data; item.status = 'ready'; item.stale = false; item.failures = 0;
      item.retryAt = Date.now() + REFETCH_MS;
    } catch (err) {
      if (signal.aborted) return;
      console.warn('YuiAtlas', err);
      const gone = err instanceof HttpError && err.status === 404;
      if (gone) { item.data = null; void this.refresh(); }
      if (item.data) item.stale = true; else item.status = 'error';
      // Following the view goes on by itself only after a passing problem, ever more slowly.
      item.retryAt = isTransient(err) ? Date.now() + Math.min(REFETCH_MAX_MS, REFETCH_MS * 2 ** ++item.failures) : Infinity;
    }
    item.abort = null;
    this.draw(); this.host.changed();
  }

  /** Every tick: keeps capped results around the view, asking again once it left the middle of what was loaded. */
  follow(now: number): void {
    if (!this.items.size || now < this.followAt) return;
    this.followAt = now + FOLLOW_MS;
    const { x, z, distance } = this.host.view();
    for (const item of this.items.values()) {
      const { data } = item;
      if (data?.truncated && !item.abort && Date.now() >= item.retryAt && Math.hypot(x - data.center[0], z - data.center[1]) > Math.max(64, data.radius / 4)) this.load(item);
    }
    if (KINDS.every(kind => this.plan.amount[kind].shown >= this.plan.amount[kind].total)) return;
    if (Math.hypot(x - this.planned.x, z - this.planned.z) <= Math.max(32, distance * .15)) return;
    this.draw(); this.host.changed();
  }

  /** Redraws the layer; `force` also when only its texts changed. */
  draw(force = false): void {
    const { x, z } = this.host.view();
    this.planned = { x, z };
    const loaded: Loaded[] = [];
    for (const { seq, entry, data } of this.items.values()) if (data) loaded.push({ seq, entry, data });
    this.plan = loaded.length ? planLayer(loaded, x, z) : EMPTY;
    const spec = this.world === null ? null : buildLayer(this.plan, this.world);
    // The same markers again would only rebuild their elements (and swallow a click on one).
    const shown = spec ? (spec.markers as { id: string; label: string }[]).map(m => `${m.id} ${m.label}`).sort().join('\n') : '';
    if (shown === this.shown && !force) return;
    this.shown = shown;
    this.host.layer(spec);
  }
}
