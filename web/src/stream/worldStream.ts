/**
 * Dual-layer terrain stream. The detail layer refines a hole-free macro base; without /macro it covers all LODs.
 * WorldStream coordinates client invalidations, planning and renderer residency. LayerScheduler owns each
 * layer's work; StreamSession shares the snapshot, palette and per-frame upload allowance between them.
 */
import type { MeshResult } from '../mesh/vertex';
import { shardOf } from '../net/shards';
import type { FrameData, MacroData, SnapshotChange, VmapClient } from '../net/vmapClient';
import type { Camera } from '../render/camera';
import type { Renderer } from '../render/renderer';
import type { MeshJob, MeshWorkerPool } from '../worker/pool';
import { CoordIndex, coordKey, MacroIndex, macroKeyOf, NO_KIDS } from './streamIndex';
import { StreamMemory } from './streamMemory';
import { MAX_MACRO_TASKS, MAX_TASKS, PLAN_INTERVAL_MS, type WorldStreamOptions } from './streamOptions';
import { StreamPlanner, type MacroWant, type Want } from './streamPlanner';
import { LayerScheduler, type Ready } from './streamScheduler';
import { StreamSession } from './streamSession';

export * from './streamOptions';
export { macroKeyOf } from './streamIndex';
export {
  DETAIL_PRESSURE_SCALES, MemoryGovernor, meshBytes, MIN_PRESSURE_DETAIL, PRESSURE_HIGH, PRESSURE_LOW,
  PRESSURE_RAISE_MS, PRESSURE_RECOVER_MAX_MS, PRESSURE_RECOVER_MS, RANGE_PRESSURE_SCALES, RETIRE_ESTIMATE_MS,
  TopHeights, TRANSLUCENT_INDEX_BYTES,
} from './streamMemory';
export {
  FIRST_VIEW_MOVE_LIMIT, FIRST_VIEW_TILES, firstViewMoved, firstViewPlan, LOOKAHEAD_JUMP, LOOKAHEAD_MAX,
  LOOKAHEAD_MS, LOOKAHEAD_PROTECT, pickLod, rectDistance, superChunkDistance, type FirstViewPlan, type FirstViewTile,
} from './streamPlanner';

const NO_COORDS = new Int32Array(0);
let nextStreamId = 1;

export class WorldStream {
  /** Renderer keys of resident meshes inside the current candidate set. */
  readonly visible = new Set<string>();

  private readonly prefix: string;
  private readonly unsubscribe: () => void;
  private readonly interval: number;
  private readonly session: StreamSession;
  private readonly memory: StreamMemory;
  private readonly planner: StreamPlanner;
  private readonly detail: LayerScheduler<Want, FrameData>;
  private readonly macro: LayerScheduler<MacroWant, MacroData>;
  /** Epoch of a full rebuild announced by the client and not yet adopted; -1 = none. */
  private rebuilding = -1;
  private index: CoordIndex | null = null;
  private bytes = 0;
  private lastPlan = -Infinity;
  private readonly planned = { x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, distance: NaN, mode: '', macro: false, lx: 0, lz: 0, aspect: 0 };
  /** Set once `/macro` turned out unavailable: the detail layer alone streams every LOD from then on. */
  private macroOff = false;
  private macroIndex: MacroIndex | null = null;
  private macroBytes = 0;
  /** Macro keys currently in `visible`. */
  private readonly macroShown = new Set<string>();

  constructor(
    private readonly client: VmapClient,
    private readonly pool: MeshWorkerPool,
    private readonly renderer: Renderer,
    onError: (err: Error, retryingChunk?: boolean) => void,
    options: WorldStreamOptions = {},
  ) {
    this.prefix = `w${nextStreamId++}:`;
    this.interval = options.planIntervalMs ?? PLAN_INTERVAL_MS;
    const session = this.session = new StreamSession(client, pool, this.prefix, onError, options);
    this.memory = new StreamMemory(options);
    this.planner = new StreamPlanner(options, this.memory);
    this.detail = new LayerScheduler<Want, FrameData>(session, options.maxTasks ?? MAX_TASKS, {
      key: w => w.coord,
      fetch: (w, priority) => client.request(w.lod, w.scX, w.scZ, priority),
      reprioritize: w => client.setPriority(w.lod, w.scX, w.scZ, w.priority),
      cancelFetch: w => client.cancel(w.lod, w.scX, w.scZ),
      missing: w => {
        // A stale mesh whose frame this snapshot no longer has must not linger.
        if (!this.detail.valid(w.coord)) this.drop(w.coord);
      },
      mesh: (w, data, paletteKey, priority, signal) => pool.mesh(this.meshJob(paletteKey, w.scX, w.scZ, w.lod, data), { priority, signal }),
      install: r => this.install(r),
    });
    this.macro = new LayerScheduler<MacroWant, MacroData>(session, options.maxMacroTasks ?? MAX_MACRO_TASKS, {
      key: w => w.key,
      enabled: () => this.macroActive,
      fetch: (w, _, signal) => client.fetchMacro(w.lod, w.mx, w.mz, w.span, signal),
      // A single-file macro must match the installed palette's ETag. Sharded palettes are append-only.
      accept: data => client.sharded || data.snapshot === session.snapshot,
      missing: () => this.disableMacro(),
      mesh: (w, data, paletteKey, priority, signal) => pool.macro({
        paletteKey, lod: w.lod, span: w.span, mx: w.mx, mz: w.mz, payload: data.bytes,
        skyDefault: session.dimension === 1 ? 0 : 15,
      }, { priority, signal }),
      install: r => this.installMacro(r),
    });
    const offChange = client.onChange(this.handleChange);
    const offInvalidate = client.onInvalidate(this.handleInvalidate);
    this.unsubscribe = () => { offChange(); offInvalidate(); };
    // The client may already be open (no 'open' event will follow) or still idle/opening.
    if (client.state === 'ready' && client.palette && (client.header || client.sharded)) {
      this.session.base = client.snapshot;
      this.adopt(client.snapshot);
    }
  }

  get uploads() { return this.session.uploads; }

  private get wants() { return this.detail.wants; }
  private get macroWants() { return this.macro.wants; }
  private get finished() { return this.detail.finished; }
  private get macroFinished() { return this.macro.finished; }

  /** Updates live LOD ranges and memory budgets (e.g. quality switch) and triggers an immediate replan. */
  setOptions(options: Partial<WorldStreamOptions>): void {
    if (options.budgetBytes !== undefined) this.memory.budget = options.budgetBytes;
    this.planner.setOptions(options);
    if (options.macroBudgetBytes !== undefined) this.memory.macroBudget = options.macroBudgetBytes;
    if (options.readyBudgetBytes !== undefined) this.session.readyBudget = Math.max(0, options.readyBudgetBytes);
    this.session.dirty = true;
    this.evict();
    this.evictMacro();
  }

  /**
   * Pauses streaming while only the 2D overview is drawn: running fetches are cancelled, no queued work starts (also
   * not from a task finishing later) and no shard coordinates are requested. Valid meshes stay for the way
   * down unless their shard is invalidated or evicted by the coordinate cache.
   */
  setPaused(paused: boolean): void {
    if (paused === this.session.paused || this.session.disposed) return;
    this.session.paused = paused;
    if (!paused) { this.session.dirty = true; return; }
    this.detail.cancelAll();
    this.macro.cancelAll();
    // No uploads run in overview-only mode. Keep resident geometry but release the CPU staging buffers.
    this.finished.clear();
    this.macroFinished.clear();
    if (this.client.sharded) this.client.planShards([], this.session.now);
  }

  /** Resident superchunk meshes (visible or cached). */
  get loaded(): number {
    return this.detail.residents.size;
  }

  /** Resident macro tile meshes (visible or cached). */
  get macroLoaded(): number {
    return this.macro.residents.size;
  }

  /** Base-layer meshes on screen (HUD «大块»): macro tiles, or far LOD2+ superchunks in the fallback mode. */
  get macroCount(): number {
    return this.hudStats.macro;
  }

  /** LOD0 / LOD1 superchunks on screen (HUD «精细»). */
  get detailCount(): number {
    return this.hudStats.detail;
  }

  /** Summary for the HUD: counts, wanted detail count, and finest displayed detail/macro LOD. */
  get hudStats(): { macro: number; detail: number; detailWanted: number; detailLod: number | null; macroLod: number | null } {
    const bands = this.planner.detailRanges.length;
    let detail = 0, singleMacro = 0;
    let detailLod: number | null = null, macroLod: number | null = null;
    for (const [coord, r] of this.detail.residents) {
      if (!this.visible.has(this.prefix + coord)) continue;
      if (r.lod < bands) {
        detail++;
        if (detailLod === null || r.lod < detailLod) detailLod = r.lod;
      } else {
        singleMacro++;
        if (macroLod === null || r.lod < macroLod) macroLod = r.lod;
      }
    }
    for (const k of this.macroShown) {
      const r = this.macro.residents.get(k);
      if (r && (macroLod === null || r.lod < macroLod)) macroLod = r.lod;
    }
    let detailWanted = 0;
    for (const w of this.wants.values()) if (w.lod < bands) detailWanted++;
    return { macro: this.macroShown.size + singleMacro, detail, detailWanted, detailLod, macroLod };
  }

  /** True while the macro layer is in use (the server answers `/macro`, or has not been asked yet). */
  get macroActive(): boolean {
    const c = this.client;
    return !this.macroOff && typeof c.fetchMacro === 'function' && c.macroSupported !== false;
  }

  /** Occupied task slots (fetching, meshing, and cancelled meshes still running). */
  get inFlight(): number {
    return this.detail.inFlight;
  }

  /** Occupied macro task slots. */
  get macroInFlight(): number {
    return this.macro.inFlight;
  }

  get gpuBytes(): number {
    return this.bytes + this.macroBytes;
  }

  get memoryStats() {
    return this.memory.stats(this.finished.bytes + this.macroFinished.bytes);
  }

  get lookahead(): readonly [number, number] {
    return this.planner.lookahead;
  }

  /** Sharded worlds have no VMAP header; plain clients (and test doubles) only expose the header's. */
  private clientDimension(): number {
    return this.client.sharded ? this.client.dimension : this.client.header?.dimension ?? -1;
  }

  /** `aspect`: viewport width / height; only the diorama's footprint depends on it. */
  update(camera: Camera, now: number, aspect = 16 / 9): void {
    if (this.session.disposed) return;
    this.session.beginFrame(now);
    if (this.client.state === 'missing' &&
        (this.detail.residents.size > 0 || this.macro.residents.size > 0 || (this.session.snapshot !== -1 && this.session.snapshot !== this.client.snapshot))) {
      // The world vanished (404): nothing displayed may outlive it.
      this.invalidateAll();
      this.index = null;
      this.macroIndex = null;
      this.session.snapshot = -1;
    }
    if (this.rebuilding !== -1 && this.rebuilding === this.client.snapshot &&
        (this.client.state === 'error' || this.client.state === 'missing')) {
      // The announced rebuild failed: report once; the owner decides when to retry.
      this.rebuilding = -1;
      if (this.client.lastError) this.session.onError(this.client.lastError);
    }
    this.memory.expireRetiring(now);
    this.planner.track(camera, now);
    // Replan before uploading: a view change drops the queued meshes it no longer wants and reorders the rest.
    if ((this.session.dirty || now - this.lastPlan >= this.interval) && this.session.ready()) {
      this.lastPlan = now;
      const macro = this.macroActive;
      const p = this.planned, pos = camera.mode === 'fly' ? camera.flyPos : camera.target;
      const [lx, lz] = this.lookahead;
      if (this.session.dirty || now >= this.session.replanAt || p.macro !== macro || p.mode !== camera.mode ||
          p.x !== pos[0] || p.y !== pos[1] || p.z !== pos[2] || p.yaw !== camera.yaw || p.pitch !== camera.pitch ||
          p.distance !== camera.distance || p.lx !== lx || p.lz !== lz || (p.mode === 'diorama' && p.aspect !== aspect)) {
        this.session.dirty = false;
        this.session.replanAt = Infinity;
        p.x = pos[0]; p.y = pos[1]; p.z = pos[2]; p.yaw = camera.yaw; p.pitch = camera.pitch;
        p.distance = camera.distance; p.mode = camera.mode; p.macro = macro; p.lx = lx; p.lz = lz; p.aspect = aspect;
        this.plan(camera, now, aspect);
      } else if (this.client.sharded) this.client.tickShards?.(now);
      // Recovery and pressure timers must keep ticking even when the camera is at rest.
      if (this.memory.govern(now, macro, this.finished.bytes, this.macroFinished.bytes)) this.session.dirty = true;
    }
    // Macro uploads fill holes; detail only refines. Both consume the same frame budget.
    this.macro.drain();
    this.detail.drain();
  }

  /** LOD0 mesh of one superchunk for a coordinate pick: never uploaded, never counted as resident. */
  async exactMesh(scX: number, scZ: number, signal: AbortSignal): Promise<MeshResult | null> {
    for (let retry = true; ; retry = false) {
      const data = await this.client.fetchExact(scX, scZ, signal);
      const paletteKey = this.session.paletteKey;
      if (!data || !paletteKey) return null;
      try { return await this.pool.mesh(this.meshJob(paletteKey, scX, scZ, 0, data), { priority: -1, signal }); }
      catch (e) {
        this.session.forgetRefused(data, e);
        if (!retry || !this.session.paletteMismatch(e)) throw e;
        await this.session.recoverPalette(paletteKey);
      }
    }
  }

  private meshJob(paletteKey: string, scX: number, scZ: number, lod: number, data: FrameData): MeshJob {
    return {
      paletteKey, lod, scX, scZ, compressed: data.bytes, crc32: data.entry.crc32, rawSize: data.entry.uncompressedSize,
      skyDefault: this.session.dimension === 1 ? 0 : 15,
    };
  }

  /** Call after `renderer.loadResources` / `pool.setResources`: the renderer dropped every chunk. */
  resourcesChanged(): void {
    if (this.session.disposed) return;
    this.invalidateAll();
    this.session.base = Math.max(this.session.base, this.session.snapshot);
  }

  dispose(): void {
    if (this.session.disposed) return;
    this.invalidateAll();
    this.session.disposed = true;
    this.unsubscribe();
    this.index = null;
    this.macroIndex = null;
    this.session.dropPalette();
  }

  /**
   * The client retired its HTTP offsets (reset, compact, 412/416): stop every in-flight old-offset fetch
   * and mesh upload at once, but keep already-rendered meshes on screen so compact / 412 rebuilds never
   * black out the map. Only a missing world (404), dimension switch, or resource reload clears the screen.
   */
  private readonly handleInvalidate = (snapshot: number): void => {
    if (this.session.disposed) return;
    this.softInvalidate();
    this.index = null;
    this.macroIndex = null;
    this.session.snapshot = -1;
    this.rebuilding = snapshot;
  };

  private readonly handleChange = (c: SnapshotChange): void => {
    if (this.session.disposed) return;
    this.rebuilding = -1;
    const dimension = this.clientDimension();
    if (c.kind === 'partial' && this.index && this.session.snapshot >= 0 && dimension === this.session.dimension && this.client.sharded) {
      // Sharded: one shard (re)loaded, evicted or removed, or (without `shard`) an append-only palette extension.
      this.session.snapshot = c.snapshot;
      this.session.installPalette();
      if (c.shard) this.applyShard(c.shard.x, c.shard.z);
    } else if (c.kind === 'partial' && this.index && this.session.snapshot >= 0 && dimension === this.session.dimension) {
      this.adopt(c.snapshot);
      // Any in-flight /macro fetch carries the previous snapshot's If-Match ETag and would 412 or be
      // discarded on snapshot mismatch; abort them now so they re-issue immediately against the new ETag.
      this.macro.cancelAll(true);
      for (const [x, z] of c.superChunks) {
        const coord = coordKey(x, z);
        this.detail.invalidate(coord, c.snapshot);
        // The stale mesh stays displayed until its replacement is installed by the same renderer key,
        // unless the superchunk left the directory and no replacement will ever come.
        if (!this.index!.has(coord)) this.drop(coord);
        // The macro tiles containing it are refreshed the same way (both spans: either may be displayed).
        for (const span of [8, 16]) {
          const k = macroKeyOf(span, x, z);
          this.macro.invalidate(k, c.snapshot);
          if (!this.macroIndex!.has(k)) this.dropMacro(k);
        }
      }
      this.showMacro();
    } else if (this.session.dimension >= 0 && dimension === this.session.dimension && (this.detail.residents.size > 0 || this.macro.residents.size > 0)) {
      // Same-dimension reset (compact, 412 recovery, generation gap): keep existing meshes displayed
      // while fresher tiles stream in and atomically swap over them, dropping only removed coordinates.
      this.softInvalidate();
      this.session.base = c.snapshot;
      this.adopt(c.snapshot);
      for (const coord of [...this.detail.residents.keys()]) if (!this.index!.has(coord)) this.drop(coord);
      for (const k of [...this.macro.residents.keys()]) if (!this.macroIndex!.has(k)) this.dropMacro(k);
    } else {
      // Initial open or dimension change: nothing from the old world survives.
      this.invalidateAll();
      this.session.base = c.snapshot;
      this.adopt(c.snapshot);
    }
  };

  private adopt(snapshot: number): void {
    this.session.snapshot = snapshot;
    this.session.dimension = this.clientDimension();
    const coords = this.client.superChunks();
    this.index = new CoordIndex(coords);
    const macro = new MacroIndex();
    for (const [x, z] of coords) macro.add(x, z);
    this.macroIndex = macro;
    this.session.installPalette();
    this.session.dirty = true;
  }

  /**
   * Shard `(sx, sz)` was (re)loaded, evicted or removed, which invalidates everything inside it: both indexes are
   * patched in place, its work is cancelled, its displayed meshes are marked stale (they stay on screen until
   * replaced) and coordinates that left it drop at once. Nothing outside the shard is touched.
   */
  private applyShard(sx: number, sz: number): void {
    const index = this.index!, macroIndex = this.macroIndex!;
    const coords = this.client.shardCoords(sx, sz) ?? NO_COORDS;
    index.replaceShard(sx, sz, coords);
    macroIndex.replaceShard(sx, sz, coords);
    const inside = (scX: number, scZ: number) => shardOf(scX) === sx && shardOf(scZ) === sz;
    this.detail.invalidateShard(w => inside(w.scX, w.scZ));
    for (const [k, r] of this.detail.residents) {
      if (r.sx !== sx || r.sz !== sz) continue;
      if (index.has(k)) r.snapshot = -Infinity;
      else this.drop(k);
    }
    // A macro tile never straddles shards: 64 is a multiple of both spans.
    this.macro.invalidateShard(w => inside(w.mx * w.span, w.mz * w.span));
    for (const [k, r] of this.macro.residents) {
      if (r.sx !== sx || r.sz !== sz) continue;
      if (macroIndex.has(k)) r.snapshot = -Infinity;
      else this.dropMacro(k);
    }
    this.showMacro();
    this.session.dirty = true;
  }

  /** Stops all in-flight fetches/uploads and resets queues while keeping resident meshes visible on screen. */
  private softInvalidate(): void {
    this.session.gen++;
    this.detail.reset();
    this.macro.reset();
    this.session.dirty = true;
  }

  private invalidateAll(): void {
    this.softInvalidate();
    for (const c of this.detail.residents.keys()) this.drop(c);
    for (const k of this.macro.residents.keys()) this.dropMacro(k);
    this.visible.clear();
    this.memory.reset();
  }

  private clearMacro(): void {
    this.macro.reset();
    for (const k of this.macro.residents.keys()) this.dropMacro(k);
  }

  private plan(camera: Camera, now: number, aspect: number): void {
    const macro = this.macroActive;
    const view = this.planner.view(camera, macro, aspect);
    // Synchronous shard changes (e.g. evictions) must land in the indexes before candidate selection.
    if (this.client.sharded) this.client.planShards(this.planner.shardViews(view), now);
    const wants = this.planner.planDetail(view, this.index!, this.wants, this.detail.residents);
    this.detail.replan(wants);
    this.visible.clear();
    let pinned = 0;
    for (const coord of wants.keys()) {
      const r = this.detail.residents.get(coord);
      if (!r || (this.planner.maxMacroLod !== undefined && r.lod > this.planner.maxMacroLod)) continue;
      r.used = now;
      pinned += r.bytes;
      this.visible.add(this.prefix + coord);
    }
    this.memory.pinnedDetail = pinned;
    this.evict();
    if (macro) {
      this.macro.replan(this.planner.planMacro(view, this.macroIndex!, this.macroWants, this.macro.residents));
      this.showMacro(now);
      this.evictMacro();
      let pinnedMacro = 0;
      for (const [k, r] of this.macro.residents) if (this.macroWants.has(k) || this.macroShown.has(k)) pinnedMacro += r.bytes;
      this.memory.pinnedMacro = pinnedMacro;
    } else {
      if (this.macro.residents.size || this.macro.inFlight || this.macroWants.size) this.clearMacro();
      this.memory.pinnedMacro = 0;
    }
    this.detail.pump();
    this.macro.pump();
  }

  /**
   * Which macro meshes to display, per wanted span-16 group: a wanted tile when resident; else whatever covers
   * the group without overlapping (the old coarse parent until ALL its finer children are resident, or the
   * resident children while the wanted coarse parent loads). Never trades an up-to-date complete cover for a
   * stale one: a tile invalidated by map_updated only stays on screen while nothing current covers its area.
   */
  private showMacro(now = this.session.now): void {
    for (const k of this.macroShown) this.visible.delete(this.prefix + 'm' + k);
    this.macroShown.clear();
    const idx = this.macroIndex, residents = this.macro.residents;
    if (!idx) return;
    /** Resident and not older than a partial invalidation of its tile. */
    const valid = (k: string) => this.macro.valid(k);
    const show = (k: string) => {
      const r = residents.get(k);
      if (!r) return;
      r.used = now;
      this.macroShown.add(k);
      this.visible.add(this.prefix + 'm' + k);
    };
    // A capped plan can intentionally omit siblings. Never fill those gaps with cached coarse meshes.
    const cap = this.planner.maxMacroLod;
    if (cap !== undefined && cap < 4) {
      for (const w of this.macroWants.values()) {
        const resident = residents.get(w.key);
        if (resident && resident.lod <= cap) show(w.key);
      }
      return;
    }
    let last = '';
    for (const w of this.macroWants.values()) {
      // planMacro inserts the wants of a group contiguously: visit each group once.
      if (w.group === last) continue;
      last = w.group;
      const p = w.group, kids = idx.get(p) ?? NO_KIDS;
      const complete = kids.length > 0 && kids.every(t => residents.has(t.key));
      const current = complete && kids.every(t => valid(t.key));
      const parent = residents.has(p) && (w.span === 16 ? valid(p) || !current : !current && (valid(p) || !complete));
      if (parent) show(p);
      else for (const t of kids) show(t.key);
    }
  }

  private disableMacro(): void {
    if (this.macroOff) return;
    this.macroOff = true;
    this.clearMacro();
    this.session.dirty = true;
  }

  private installMacro({ want: task, mesh, snapshot, bytes }: Ready<MacroWant>): void {
    const key = this.prefix + 'm' + task.key;
    this.renderer.put(key, mesh); // replaces the previous LOD of this tile in one step
    const prev = this.macro.residents.get(task.key);
    this.macroBytes += bytes - (prev?.bytes ?? 0);
    // A macro tile never straddles shards: 64 is a multiple of both spans.
    const sx = shardOf(task.mx * task.span), sz = shardOf(task.mz * task.span);
    if (!prev) this.memory.topHeights.retain(sx, sz);
    else if (prev.lod !== task.lod && this.visible.has(key)) this.memory.retire(prev.bytes, true, this.session.now);
    this.macro.residents.set(task.key, { lod: task.lod, bytes, used: this.session.now, snapshot, sx, sz });
    if (mesh.scMaxY) {
      let raised = false;
      const span = task.span, baseX = task.mx * span, baseZ = task.mz * span;
      for (let lz = 0; lz < span; lz++) {
        for (let lx = 0; lx < span; lx++) {
          const y = mesh.scMaxY[lz * span + lx]!;
          if (y === -32768) continue;
          const prevY = this.memory.topHeights.get(baseX + lx, baseZ + lz);
          if (prevY !== y) {
            this.memory.topHeights.set(baseX + lx, baseZ + lz, y);
            if (prevY === undefined || y > prevY) raised = true;
          }
        }
      }
      if (raised) this.session.dirty = true;
    }
    this.showMacro();
    this.evictMacro();
  }

  private dropMacro(key: string): void {
    const r = this.macro.residents.get(key);
    if (!r) return;
    this.macro.residents.delete(key);
    this.macroBytes -= r.bytes;
    this.memory.topHeights.release(r.sx, r.sz);
    if (this.macroShown.delete(key)) this.visible.delete(this.prefix + 'm' + key);
    this.renderer.remove(this.prefix + 'm' + key);
  }

  /** Least-recently-used eviction of macro meshes neither wanted nor displayed. */
  private evictMacro(): void {
    if (this.macroBytes <= this.memory.macroBudget) return;
    const idle = [...this.macro.residents].filter(([k]) => !this.macroWants.has(k) && !this.macroShown.has(k))
      .sort((a, b) => a[1].used - b[1].used);
    for (const [k] of idle) {
      if (this.macroBytes <= this.memory.macroBudget) break;
      this.dropMacro(k);
    }
  }

  private install({ want: task, mesh, snapshot, bytes }: Ready<Want>): void {
    const key = this.prefix + task.coord;
    this.renderer.put(key, mesh); // replaces the previous LOD in one step
    const prev = this.detail.residents.get(task.coord);
    this.bytes += bytes - (prev?.bytes ?? 0);
    const sx = shardOf(task.scX), sz = shardOf(task.scZ);
    if (!prev) this.memory.topHeights.retain(sx, sz);
    else if (prev.lod !== task.lod && this.visible.has(key)) this.memory.retire(prev.bytes, false, this.session.now);
    this.detail.residents.set(task.coord, { lod: task.lod, bytes, used: this.session.now, snapshot, sx, sz });
    if (Number.isFinite(mesh.maxY) && mesh.solid.quads + mesh.cutout.quads + mesh.translucent.quads > 0) {
      const prevY = this.memory.topHeights.get(task.scX, task.scZ);
      if (prevY === undefined || mesh.maxY > prevY) this.memory.topHeights.set(task.scX, task.scZ, mesh.maxY);
    }
    if (this.wants.has(task.coord)) this.visible.add(key);
    this.evict();
  }

  private drop(coord: string): void {
    const r = this.detail.residents.get(coord);
    if (!r) return;
    this.detail.residents.delete(coord);
    this.bytes -= r.bytes;
    this.memory.topHeights.release(r.sx, r.sz);
    const key = this.prefix + coord;
    this.visible.delete(key);
    this.renderer.remove(key);
  }

  /** Least-recently-used eviction of meshes outside the candidate set, by GPU bytes. */
  private evict(): void {
    if (this.bytes <= this.memory.budget) return;
    const idle = [...this.detail.residents].filter(([c]) => !this.wants.has(c)).sort((a, b) => a[1].used - b[1].used);
    for (const [coord] of idle) {
      if (this.bytes <= this.memory.budget) break;
      this.drop(coord);
    }
  }
}
