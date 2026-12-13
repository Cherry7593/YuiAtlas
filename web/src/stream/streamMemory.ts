import type { MeshResult } from '../mesh/vertex';
import { SHARD_SPAN, shardOf } from '../net/shards';
import { coordKey } from './streamIndex';
import { GPU_BUDGET_BYTES, MACRO_BUDGET_BYTES, type WorldStreamOptions } from './streamOptions';

/**
 * How long a replaced mesh is assumed to stay on the GPU next to its replacement (the renderer cross-fades LOD
 * swaps of visible chunks for `MACRO_CROSSFADE_MS`, starting with the next drawn frame).
 */
export const RETIRE_ESTIMATE_MS = 400;
/** Pinned bytes / budget at which refinement is deferred one more step… */
export const PRESSURE_HIGH = 0.9;
/** …and the projected ratio (after giving a step back) below which it returns. */
export const PRESSURE_LOW = 0.72;
/** Shortest time between two deferral steps. */
export const PRESSURE_RAISE_MS = 400;
/** Calm time before a step is given back; doubles (up to `PRESSURE_RECOVER_MAX_MS`) when a recovery had to be undone. */
export const PRESSURE_RECOVER_MS = 3000;
export const PRESSURE_RECOVER_MAX_MS = 60_000;
/** A deferral step within this time of a recovery counts as that recovery failing. */
const PRESSURE_RELAPSE_MS = 10_000;
/** Detail superchunk cap per governor level (share of `maxDetail`); the nearest ones always stay. */
export const DETAIL_PRESSURE_SCALES: readonly number[] = [1, 0.7, 0.5, 0.35, 0.25];
/** Fine-LOD ring reach per governor level (share of the macro / fallback LOD ranges). */
export const RANGE_PRESSURE_SCALES: readonly number[] = [1, 0.8, 0.62, 0.48, 0.36];
/** Detail superchunks kept under any pressure: the 3×3 around the focus. */
export const MIN_PRESSURE_DETAIL = 9;

/** GPU index bytes per blended quad: only translucent layers own a (sortable) index buffer, 6 × uint32 a quad. */
export const TRANSLUCENT_INDEX_BYTES = 24;
/** GPU memory a mesh occupies once uploaded: its vertex buffers plus the index buffer of its translucent layer. */
export const meshBytes = (m: MeshResult): number =>
  m.solid.vertices.byteLength + m.cutout.vertices.byteLength + m.translucent.vertices.byteLength +
  m.translucent.quads * TRANSLUCENT_INDEX_BYTES;

/**
 * Defers refinement in steps while the pinned bytes of a layer sit close to its budget, and gives the steps back
 * with hysteresis.
 *
 * - `ratio >= PRESSURE_HIGH`: one step up (at most one per `PRESSURE_RAISE_MS`).
 * - A step is given back only after the ratio *projected to the lower level* (`ratio · (scale[l-1] / scale[l])^growth`,
 *   what the freed refinement would cost again) stayed at or below `PRESSURE_LOW` for the recovery time. In between
 *   the level holds.
 * - A step up shortly after a recovery means that recovery was wrong: the recovery time doubles (up to a minute),
 *   so a view sitting right at the limit settles instead of flapping.
 */
export class MemoryGovernor {
  level = 0;
  private changedAt = -Infinity;
  private loweredAt = -Infinity;
  private calmSince = -1;
  private recoverMs = PRESSURE_RECOVER_MS;

  /** `scales[level]` is the share of refinement kept; `growth`: how pinned bytes grow with that share (1 = linear). */
  constructor(readonly scales: readonly number[], private readonly growth = 1) {}

  get scale(): number {
    return this.scales[this.level]!;
  }

  /** Feeds the current pinned / budget ratio; returns whether the level changed. */
  update(ratio: number, now: number): boolean {
    if (!Number.isFinite(ratio)) return false;
    if (ratio >= PRESSURE_HIGH) {
      this.calmSince = -1;
      if (this.level >= this.scales.length - 1 || now - this.changedAt < PRESSURE_RAISE_MS) return false;
      if (now - this.loweredAt < PRESSURE_RELAPSE_MS) this.recoverMs = Math.min(PRESSURE_RECOVER_MAX_MS, this.recoverMs * 2);
      this.level++;
      this.changedAt = now;
      return true;
    }
    if (this.level === 0) {
      // Long calm at full detail: the next episode starts with the short recovery time again.
      if (now - this.changedAt > PRESSURE_RECOVER_MAX_MS) this.recoverMs = PRESSURE_RECOVER_MS;
      return false;
    }
    const projected = ratio * (this.scales[this.level - 1]! / this.scale) ** this.growth;
    if (projected > PRESSURE_LOW) { this.calmSince = -1; return false; }
    if (this.calmSince < 0) { this.calmSince = now; return false; }
    if (now - this.calmSince < this.recoverMs) return false;
    this.level--;
    this.calmSince = -1;
    this.changedAt = this.loweredAt = now;
    return true;
  }

  reset(): void {
    this.level = 0;
    this.changedAt = this.loweredAt = -Infinity;
    this.calmSince = -1;
    this.recoverMs = PRESSURE_RECOVER_MS;
  }
}

const NO_HEIGHT = NaN;
interface HeightBlock { y: Float32Array; max: number; refs: number; stale: boolean }

/**
 * Known roof height per superchunk, stored per 64×64 shard (one `Float32Array`, 16 KiB) instead of one string-keyed
 * map entry per superchunk ever seen. A block lives exactly as long as some resident mesh (detail superchunk or
 * macro tile) of its shard does (`retain` / `release`): heights of everything on screen or cached are always there,
 * and a long flight frees the shards left behind. `max` is the highest roof of the live blocks, so it also comes
 * back down.
 */
export class TopHeights {
  private readonly blocks = new Map<string, HeightBlock>();
  private peak = -Infinity;
  private dirty = false;

  /** Live shard blocks. */
  get size(): number {
    return this.blocks.size;
  }

  /** Highest known roof of the live shards (-Infinity when none). */
  get max(): number {
    if (this.dirty) {
      this.dirty = false;
      let peak = -Infinity;
      for (const b of this.blocks.values()) {
        if (b.stale) {
          b.stale = false;
          let m = -Infinity;
          for (let i = 0; i < b.y.length; i++) if (b.y[i]! > m) m = b.y[i]!; // NaN never compares greater
          b.max = m;
        }
        if (b.max > peak) peak = b.max;
      }
      this.peak = peak;
    }
    return this.peak;
  }

  get(scX: number, scZ: number): number | undefined {
    const b = this.blocks.get(coordKey(shardOf(scX), shardOf(scZ)));
    if (!b) return undefined;
    const y = b.y[TopHeights.cell(scX, scZ)]!;
    return y === y ? y : undefined;
  }

  /** Records a roof height; ignored for a shard nothing retains. Returns the previous value. */
  set(scX: number, scZ: number, y: number): number | undefined {
    const b = this.blocks.get(coordKey(shardOf(scX), shardOf(scZ)));
    if (!b) return undefined;
    const i = TopHeights.cell(scX, scZ), prev = b.y[i]!;
    y = Math.fround(y); // as stored: the maxima must compare equal to the cells they came from
    b.y[i] = y;
    if (y >= b.max) {
      b.max = y;
      if (y > this.peak && !this.dirty) this.peak = y;
    } else if (prev === b.max) {
      b.stale = true; // the block's highest roof was lowered: recount lazily
      this.dirty = true;
    }
    return prev === prev ? prev : undefined;
  }

  /** A resident mesh of shard `(sx, sz)` appeared. */
  retain(sx: number, sz: number): void {
    const key = coordKey(sx, sz);
    const b = this.blocks.get(key);
    if (b) b.refs++;
    else this.blocks.set(key, { y: new Float32Array(SHARD_SPAN * SHARD_SPAN).fill(NO_HEIGHT), max: -Infinity, refs: 1, stale: false });
  }

  /** A resident mesh of shard `(sx, sz)` went away; the last one frees the shard's heights. */
  release(sx: number, sz: number): void {
    const key = coordKey(sx, sz);
    const b = this.blocks.get(key);
    if (!b || --b.refs > 0) return;
    this.blocks.delete(key);
    if (b.max >= this.peak) this.dirty = true;
  }

  clear(): void {
    this.blocks.clear();
    this.peak = -Infinity;
    this.dirty = false;
  }

  private static cell(scX: number, scZ: number): number {
    return (scZ - shardOf(scZ) * SHARD_SPAN) * SHARD_SPAN + (scX - shardOf(scX) * SHARD_SPAN);
  }
}

/** Resident, queued and cross-fading bytes share the same pressure thresholds, not the same LRU. */
export class StreamMemory {
  budget: number;
  macroBudget: number;
  /** Known top Y per superchunk (learned from loaded macro & detail meshes) so tall/high builds switch to LOD0 near their roofs. */
  readonly topHeights = new TopHeights();
  /** Replaced meshes the renderer may still hold while they cross-fade out (estimate), oldest first. */
  private readonly retiring: { bytes: number; until: number; macro: boolean }[] = [];
  private retiringDetail = 0;
  private retiringMacro = 0;
  /** Bytes of the meshes the last plan wanted or displayed, per layer. */
  pinnedDetail = 0;
  pinnedMacro = 0;
  /** Detail refinement kept under memory pressure (superchunk cap, or the LOD ranges of the fallback mode). */
  private readonly detailGovernor = new MemoryGovernor(DETAIL_PRESSURE_SCALES);
  private readonly rangeGovernor = new MemoryGovernor(RANGE_PRESSURE_SCALES, 2);
  /** Fine-LOD macro rings kept under memory pressure (bytes grow with the ring area). */
  private readonly macroGovernor = new MemoryGovernor(RANGE_PRESSURE_SCALES, 2);

  constructor(options: WorldStreamOptions) {
    this.budget = options.budgetBytes ?? GPU_BUDGET_BYTES;
    this.macroBudget = options.macroBudgetBytes ?? MACRO_BUDGET_BYTES;
  }

  detailCap(max: number): number {
    if (!this.detailGovernor.level) return max;
    return Math.min(max, Math.max(MIN_PRESSURE_DETAIL, Math.round(max * this.detailGovernor.scale)));
  }

  fallbackRanges(ranges: readonly number[]): readonly number[] {
    return this.scaled(ranges, this.rangeGovernor);
  }

  macroRanges(ranges: readonly number[]): readonly number[] {
    return this.scaled(ranges, this.macroGovernor);
  }

  private scaled(ranges: readonly number[], governor: MemoryGovernor): readonly number[] {
    const k = governor.scale;
    return k === 1 ? ranges : ranges.map(r => r * k);
  }

  /**
   * Memory guard state (diagnostics, tests): bytes of the queued uploads and of the meshes assumed to be fading
   * out, live roof-height shards and their peak, and the governor levels (0 = nothing deferred).
   */
  stats(readyBytes: number): {
    readyBytes: number; retiringBytes: number; heightShards: number; maxTopY: number;
    detailLevel: number; rangeLevel: number; macroLevel: number; pinnedDetail: number; pinnedMacro: number;
  } {
    return {
      readyBytes, retiringBytes: this.retiringDetail + this.retiringMacro,
      heightShards: this.topHeights.size, maxTopY: this.topHeights.max,
      detailLevel: this.detailGovernor.level, rangeLevel: this.rangeGovernor.level, macroLevel: this.macroGovernor.level,
      pinnedDetail: this.pinnedDetail, pinnedMacro: this.pinnedMacro,
    };
  }

  /** A mesh replaced while visible: the renderer keeps the old one for the cross-fade, so it still counts. */
  retire(bytes: number, macro: boolean, now: number): void {
    if (!(bytes > 0)) return;
    this.retiring.push({ bytes, until: now + RETIRE_ESTIMATE_MS, macro });
    if (macro) this.retiringMacro += bytes; else this.retiringDetail += bytes;
  }

  expireRetiring(now: number): void {
    const list = this.retiring;
    let n = 0;
    while (n < list.length && list[n]!.until <= now) {
      const r = list[n++]!;
      if (r.macro) this.retiringMacro -= r.bytes; else this.retiringDetail -= r.bytes;
    }
    if (n) list.splice(0, n);
  }

  reset(): void {
    this.retiring.length = 0;
    this.retiringDetail = this.retiringMacro = 0;
    this.topHeights.clear();
    this.pinnedDetail = this.pinnedMacro = 0;
    this.detailGovernor.reset();
    this.rangeGovernor.reset();
    this.macroGovernor.reset();
  }

  /** Feeds the governors with what the last plan pinned; a changed level replans. */
  govern(now: number, macro: boolean, ready: number, macroReady: number): boolean {
    const ratio = (pinned: number, queued: number, retiring: number, budget: number) => budget > 0 ? (pinned + queued + retiring) / budget : 0;
    const detail = ratio(this.pinnedDetail, ready, this.retiringDetail, this.budget);
    // With macro tiles underneath, far detail can simply wait; without them only coarser LODs keep the ground covered.
    let changed = macro ? this.detailGovernor.update(detail, now) : this.rangeGovernor.update(detail, now);
    if (macro && this.macroGovernor.update(ratio(this.pinnedMacro, macroReady, this.retiringMacro, this.macroBudget), now)) changed = true;
    return changed;
  }
}
