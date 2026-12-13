/**
 * 2D overview layer (docs/http-api-v1.md §5.8): satellite-like image tiles drawn as a flat ground plane under the
 * 3D terrain. The renderer paints it before any mesh and without depth writes, so every resident 3D chunk covers it
 * and every hole the 3D layer still has shows the map underneath: never a blank screen, never a hard switch.
 *
 * - Camera height bands (`terrainAlpha`): above `OVERVIEW_ONLY_HEIGHT` only 2D is drawn and the 3D stream is paused
 *   (no macro/frame requests at all); between the bands 3D dithers in over the 2D base; below
 *   `OVERVIEW_BLEND_HEIGHT` 3D is fully drawn and 2D only fills what 3D does not cover yet (the far field).
 * - Level by on-screen density: a tile pixel is about one screen pixel at its distance (`overviewLevel`).
 * - Planning (`planOverview`) is a best-first quadtree over the view frustum: the nearest tiles refine first and the
 *   wanted set never exceeds `OVERVIEW_MAX_TILES`, whatever the height or tilt.
 * - Loading: version-pinned URLs (immutable HTTP cache), at most `OVERVIEW_CONCURRENCY` in flight, nearest first;
 *   requests whose tile left the plan are aborted; 503 (still generating) and errors back off per tile.
 * - Display: every wanted resident tile, plus the nearest resident ancestor of a wanted tile still loading (its resident
 *   children only when no ancestor is resident), coarse first so finer tiles paint over coarser ones; never more
 *   than twice `OVERVIEW_MAX_TILES` draws.
 * - Residency: GPU textures under a byte budget, least recently used first out; shown and wanted tiles stay.
 *   A tile whose shards changed keeps showing until its refreshed image arrives (at most every 20 s per tile).
 */
import { HttpError } from '../net/api';
import { OVERVIEW_MAX_LEVEL, OVERVIEW_PX, overviewEtag, tileBlocks, type OverviewMember } from '../net/overview';
import type { OverviewTileBody } from '../net/vmapClient';
import type { Camera } from '../render/camera';
import { boxVisible, frustumPlanes, mat4, multiply, perspective, smoothstep, viewRotation } from '../render/math';

/** Above this camera height only the 2D map is drawn (3D paused). */
export const OVERVIEW_ONLY_HEIGHT = 3000;
/** Below this camera height the 3D terrain is fully opaque; in between it dithers in over the 2D base. */
export const OVERVIEW_BLEND_HEIGHT = 1500;
/** Wanted tiles per plan (one screen), whatever the height or tilt. */
export const OVERVIEW_MAX_TILES = 40;
/** Concurrent tile requests. */
export const OVERVIEW_CONCURRENCY = 6;
/** GPU bytes of one resident tile texture (RGBA8 plus its mip chain). */
const OVERVIEW_TILE_BYTES = Math.ceil(OVERVIEW_PX * OVERVIEW_PX * 4 * 4 / 3);
/** Default texture budget (光影); presets scale it (see `STREAM_QUALITY_PRESETS`). */
export const OVERVIEW_BUDGET_BYTES = 96 * 1024 * 1024;
/** A tile whose shards changed is refetched at most this often. */
const OVERVIEW_REFRESH_MS = 20_000;
/** Shortest time between two plans (loads finishing re-run the display selection at once). */
export const OVERVIEW_PLAN_MS = 100;
/** Ground plane height per dimension (the 2D map is drawn flat at this Y). */
export const OVERVIEW_PLANE_Y: Record<string, number> = { overworld: 64, nether: 40, end: 60 };

/** 3D terrain opacity for a camera height above its ground reference: 1 low, 0 high, smoothstep between the bands. */
export function terrainAlpha(height: number): number {
  if (!(height > OVERVIEW_BLEND_HEIGHT)) return 1;
  return smoothstep(OVERVIEW_ONLY_HEIGHT, OVERVIEW_BLEND_HEIGHT, height);
}

/** Tile level whose pixels are about one screen pixel at `distance` (level k: 4·2^k blocks per tile pixel). */
export function overviewLevel(distance: number, fov: number, viewportH: number): number {
  const bpp = (Math.max(1, distance) * 2 * Math.tan(fov / 2)) / Math.max(1, viewportH);
  const level = Math.round(Math.log2(bpp / 4));
  return Math.max(0, Math.min(OVERVIEW_MAX_LEVEL, Number.isFinite(level) ? level : 0));
}

interface OverviewTile { key: string; level: number; x: number; z: number; priority: number }
export const tileKey = (level: number, x: number, z: number) => `${level}/${x}/${z}`;

interface OverviewView {
  eye: readonly [number, number, number];
  forward: readonly [number, number, number];
  fov: number;
  /** Viewport in device pixels. */
  width: number;
  height: number;
  planeY: number;
  /** Horizontal reach (fog end): nothing farther is planned. */
  reach: number;
}

/** The camera as the planner sees it. */
export function viewOfCamera(camera: Camera, width: number, height: number, planeY: number): OverviewView {
  const eye = camera.eye(), fwd = camera.forward();
  const d = camera.mode === 'fly' ? Math.max(0, eye[1] - planeY) : camera.distance;
  return { eye, forward: fwd, fov: camera.fov, width, height, planeY, reach: Math.max(4096, d * 1.8 + 2800) };
}

/**
 * Best-first quadtree over the tiles that exist (`exists(level, x, z)`), intersect the view frustum and lie within
 * `reach`: the nearest tile splits first while it is coarser than `overviewLevel` at its distance, until the wanted
 * set would exceed `max`. Returns the wanted (non-overlapping) tiles, nearest first.
 */
export function planOverview(view: OverviewView, exists: (level: number, x: number, z: number) => boolean,
  max = OVERVIEW_MAX_TILES): OverviewTile[] {
  const { eye, planeY, reach } = view;
  if (![...eye, planeY, reach].every(Number.isFinite)) return [];
  const vp = mat4(), proj = mat4(), rot = mat4();
  const aspect = Math.max(1e-3, view.width / Math.max(1, view.height));
  multiply(vp, perspective(proj, view.fov, aspect, 1, reach * 4), viewRotation(rot, [view.forward[0], view.forward[1], view.forward[2]]));
  const planes = frustumPlanes(vp);
  const dy = planeY - eye[1];
  const inView = (level: number, x: number, z: number) => {
    const size = tileBlocks(level), x0 = x * size - eye[0], z0 = z * size - eye[2];
    return Math.hypot(Math.max(x0, 0, -(x0 + size)), Math.max(z0, 0, -(z0 + size))) <= reach && boxVisible(planes, x0, dy - 1, z0, x0 + size, dy + 1, z0 + size);
  };
  const distance = (level: number, x: number, z: number) => {
    const size = tileBlocks(level), x0 = x * size, z0 = z * size;
    const hx = Math.max(x0 - eye[0], 0, eye[0] - x0 - size), hz = Math.max(z0 - eye[2], 0, eye[2] - z0 - size);
    return Math.hypot(hx, dy, hz);
  };
  const top = OVERVIEW_MAX_LEVEL, size = tileBlocks(top);
  const heap: OverviewTile[] = [];
  const push = (level: number, x: number, z: number) => {
    if (!exists(level, x, z) || !inView(level, x, z)) return;
    heap.push({ key: tileKey(level, x, z), level, x, z, priority: distance(level, x, z) });
  };
  for (let x = Math.floor((eye[0] - reach) / size); x <= Math.floor((eye[0] + reach) / size); x++) {
    for (let z = Math.floor((eye[2] - reach) / size); z <= Math.floor((eye[2] + reach) / size); z++) push(top, x, z);
  }
  if (heap.length > max) heap.sort((a, b) => a.priority - b.priority).length = max;
  const wanted: OverviewTile[] = [];
  // Invariant: wanted + pending never exceeds `max` (every pending tile becomes at least one want).
  while (heap.length) {
    let best = 0;
    for (let i = 1; i < heap.length; i++) if (heap[i]!.priority < heap[best]!.priority) best = i;
    const t = heap[best]!;
    heap[best] = heap[heap.length - 1]!;
    heap.pop();
    if (t.level > 0 && t.level > overviewLevel(t.priority, view.fov, view.height)) {
      const before = heap.length;
      for (let q = 0; q < 4; q++) push(t.level - 1, 2 * t.x + (q & 1), 2 * t.z + (q >> 1));
      if (wanted.length + heap.length <= max || heap.length === before) continue;
      heap.length = before; // over budget: keep this tile coarse
    }
    wanted.push(t);
  }
  return wanted;
}

/** What the layer needs from the map client (`VmapClient` implements it). */
export interface OverviewSource {
  overviewSupported: boolean | null;
  readonly shardVersion: string | null;
  overviewMembers(level: number, x: number, z: number): OverviewMember[] | null;
  fetchOverview(level: number, x: number, z: number, etag: string, signal?: AbortSignal): Promise<OverviewTileBody | undefined>;
}

/** What the layer needs from the renderer. */
export interface OverviewTarget {
  putOverview(key: string, image: TexImageSource, x0: number, z0: number, size: number): void;
  removeOverview(key: string): void;
}

interface Resident { etag: string; bytes: number; used: number; loadedAt: number; empty: boolean }
interface Task { abort: AbortController }

interface OverviewLayerOptions {
  budgetBytes?: number;
  maxTiles?: number;
  concurrency?: number;
  /** Image decoder (default `createImageBitmap`). */
  decode?: (blob: Blob) => Promise<TexImageSource>;
}

export class OverviewLayer {
  /** Tile keys to draw, coarse first. */
  shown: string[] = [];
  /** Bumped whenever `shown` changes (cheap redraw check). */
  version = 0;
  /** Wanted tiles of the last plan. */
  wanted: OverviewTile[] = [];
  private readonly residents = new Map<string, Resident>();
  private readonly tasks = new Map<string, Task>();
  private readonly failures = new Map<string, { count: number; until: number }>();
  private readonly etags = new Map<string, { version: string; etag: string }>();
  private exists: { version: string; known: Map<string, boolean> } | null = null;
  private bytes = 0;
  private budget: number;
  private readonly maxTiles: number;
  private readonly concurrency: number;
  private readonly decode: (blob: Blob) => Promise<TexImageSource>;
  private disposed = false;
  private now = 0;
  private lastPlan = -Infinity;

  constructor(private readonly source: OverviewSource, private readonly target: OverviewTarget, private resourcesHash: string,
    options: OverviewLayerOptions = {}) {
    this.budget = options.budgetBytes ?? OVERVIEW_BUDGET_BYTES;
    this.maxTiles = options.maxTiles ?? OVERVIEW_MAX_TILES;
    this.concurrency = options.concurrency ?? OVERVIEW_CONCURRENCY;
    this.decode = options.decode ?? (blob => createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }));
  }

  /** Don't starve publications when the entire opening plan is empty or waiting for retry. */
  get openingSettled(): boolean {
    if (this.shown.length) return true;
    if (this.lastPlan === -Infinity || this.tasks.size) return false;
    for (const t of this.wanted) {
      if (!this.residents.has(t.key) && (this.failures.get(t.key)?.until ?? 0) <= this.now) return false;
    }
    return true;
  }

  /** False once the server answered 404 (no `/overview`): the page falls back to 3D only. */
  get active(): boolean {
    return !this.disposed && this.source.overviewSupported !== false && this.source.shardVersion !== null;
  }

  get gpuBytes(): number { return this.bytes; }
  get inFlight(): number { return this.tasks.size; }

  setBudget(bytes: number): void {
    this.budget = bytes;
    this.evict();
  }

  /** A new resource pack: every tile's colours change (new versions, refreshed lazily like a shard change). */
  setResources(hash: string): void {
    if (hash === this.resourcesHash) return;
    this.resourcesHash = hash;
    this.etags.clear();
    this.lastPlan = -Infinity;
  }

  /** Skip both the view snapshot and planner allocations between planning deadlines. */
  updateCamera(camera: Camera, width: number, height: number, planeY: number, now: number): void {
    this.now = now;
    if (now - this.lastPlan >= OVERVIEW_PLAN_MS) this.update(viewOfCamera(camera, width, height, planeY), now);
  }

  /** Replans for `view` (at most every `OVERVIEW_PLAN_MS`) and starts the most urgent loads. */
  update(view: OverviewView, now: number): void {
    this.now = now;
    if (!this.active || now - this.lastPlan < OVERVIEW_PLAN_MS) return;
    this.lastPlan = now;
    const wanted = planOverview(view, (l, x, z) => this.tileExists(l, x, z), this.maxTiles);
    this.wanted = wanted;
    const keep = new Set(wanted.map(t => t.key));
    for (const [k, t] of this.tasks) if (!keep.has(k)) { t.abort.abort(); this.tasks.delete(k); }
    for (const t of wanted) {
      if (this.tasks.size >= this.concurrency) break;
      if (this.tasks.has(t.key) || (this.failures.get(t.key)?.until ?? 0) > now) continue;
      const etag = this.etagOf(t);
      if (etag === null) continue;
      const r = this.residents.get(t.key);
      if (r && (r.etag === etag || now - r.loadedAt < OVERVIEW_REFRESH_MS)) continue;
      void this.load(t, etag);
    }
    this.show(wanted, now);
    this.evict();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.tasks.values()) t.abort.abort();
    this.tasks.clear();
    for (const [k, r] of this.residents) if (!r.empty) this.target.removeOverview(k);
    this.residents.clear();
    this.etags.clear();
    this.exists = null;
    this.failures.clear();
    this.wanted = [];
    this.shown = [];
    this.bytes = 0;
  }

  private tileExists(level: number, x: number, z: number): boolean {
    const version = this.source.shardVersion;
    if (version === null) return false;
    if (this.exists?.version !== version) this.exists = { version, known: new Map() };
    const key = tileKey(level, x, z), known = this.exists.known;
    let has = known.get(key);
    if (has === undefined) known.set(key, has = (this.source.overviewMembers(level, x, z)?.length ?? 0) > 0);
    return has;
  }

  private etagOf(t: OverviewTile): string | null {
    const version = this.source.shardVersion;
    if (version === null) return null;
    const memo = this.etags.get(t.key);
    if (memo?.version === version) return memo.etag;
    const members = this.source.overviewMembers(t.level, t.x, t.z);
    if (!members) return null;
    const etag = overviewEtag(this.resourcesHash, t.level, t.x, t.z, members);
    this.etags.set(t.key, { version, etag });
    return etag;
  }

  private async load(t: OverviewTile, etag: string): Promise<void> {
    const task: Task = { abort: new AbortController() };
    this.tasks.set(t.key, task);
    try {
      const res = await this.source.fetchOverview(t.level, t.x, t.z, etag, task.abort.signal);
      if (this.tasks.get(t.key) !== task || this.disposed) return;
      if (res === undefined) return; // 404: the layer turns inactive
      // Recorded under the version the server actually served: a newer one than the URL named is refetched once the
      // local shard table catches up, never mistaken for the requested version.
      const served = res.etag;
      const size = tileBlocks(t.level);
      if (res.body === null) {
        this.install(t.key, { etag: served, bytes: 0, used: this.now, loadedAt: this.now, empty: true });
        return;
      }
      const image = await this.decode(res.body);
      try {
        if (this.tasks.get(t.key) !== task || this.disposed) return;
        this.target.putOverview(t.key, image, t.x * size, t.z * size, size);
      } finally {
        if ('close' in image) image.close();
      }
      this.install(t.key, { etag: served, bytes: OVERVIEW_TILE_BYTES, used: this.now, loadedAt: this.now, empty: false });
    } catch (e) {
      if (task.abort.signal.aborted || this.disposed) return;
      const prev = this.failures.get(t.key);
      const count = (prev?.count ?? 0) + 1;
      // 503: the server is still generating (honour its Retry-After); anything else backs off exponentially (≤ 1 min).
      const retryAfter = e instanceof HttpError && 'retryAfterMs' in e && typeof e.retryAfterMs === 'number' ? e.retryAfterMs : 1000;
      const wait = e instanceof HttpError && e.status === 503 ? Math.max(retryAfter, 1000 * Math.min(4, count)) : Math.min(60_000, 2000 * 2 ** (count - 1));
      this.failures.set(t.key, { count, until: this.now + wait });
    } finally {
      if (this.tasks.get(t.key) === task) this.tasks.delete(t.key);
    }
  }

  private install(key: string, r: Resident): void {
    const prev = this.residents.get(key);
    if (prev) this.bytes -= prev.bytes;
    if (prev && !prev.empty && r.empty) this.target.removeOverview(key);
    this.residents.set(key, r);
    this.bytes += r.bytes;
    this.failures.delete(key);
    this.show(this.wanted, this.now);
    this.evict();
  }

  /** Wanted resident tiles, plus resident ancestors / descendants covering wanted tiles that are still loading. */
  private show(wanted: readonly OverviewTile[], now: number): void {
    const out = new Set<string>();
    const add = (k: string) => {
      const r = this.residents.get(k);
      if (!r || r.empty) return false;
      r.used = now;
      out.add(k);
      return true;
    };
    const loading: OverviewTile[] = [];
    for (const t of wanted) {
      const r = this.residents.get(t.key);
      if (r) { add(t.key); continue; }
      let covered = false;
      for (let l = t.level + 1, x = t.x, z = t.z; l <= OVERVIEW_MAX_LEVEL && !covered; l++) {
        x = Math.floor(x / 2); z = Math.floor(z / 2);
        covered = add(tileKey(l, x, z));
      }
      // Zooming out: no coarser tile yet, so the finer ones already resident keep the ground covered meanwhile.
      if (!covered) loading.push(t);
    }
    if (loading.length) {
      for (const k of this.residents.keys()) {
        const [l, x, z] = k.split('/').map(Number) as [number, number, number];
        for (const t of loading) {
          if (l >= t.level) continue;
          const f = 2 ** (t.level - l);
          if (Math.floor(x / f) === t.x && Math.floor(z / f) === t.z) { add(k); break; }
        }
      }
    }
    const next = [...out].sort((a, b) => Number(b.split('/')[0]) - Number(a.split('/')[0]) || (a < b ? -1 : a > b ? 1 : 0));
    // Coarse first: dropping the finest extras keeps every wanted tile covered (by its ancestor) at bounded draws.
    if (next.length > 2 * this.maxTiles) next.length = 2 * this.maxTiles;
    if (next.length !== this.shown.length || next.some((k, i) => k !== this.shown[i])) {
      this.shown = next;
      this.version++;
    }
  }

  /** Least recently used textures beyond the budget; shown and wanted tiles always stay. */
  private evict(): void {
    if (this.bytes <= this.budget) return;
    const keep = new Set([...this.shown, ...this.wanted.map(t => t.key)]);
    const idle = [...this.residents].filter(([k]) => !keep.has(k)).sort((a, b) => a[1].used - b[1].used);
    for (const [k, r] of idle) {
      if (this.bytes <= this.budget) break;
      this.residents.delete(k);
      this.bytes -= r.bytes;
      if (!r.empty) this.target.removeOverview(k);
    }
  }
}
