import { OVERVIEW_BUDGET_BYTES } from './overviewLayer';

export const SUPER_CHUNK = 64;
export const PLAN_INTERVAL_MS = 60;
export const MAX_TASKS = 12;
/**
 * Upper eye distance (blocks) of LOD 0..3; anything farther is LOD 4. The 720-block opening view sits in
 * LOD 2..4 (light, fills the landscape at once); zooming in to ~100 blocks swaps the area ahead to LOD 1 → 0.
 */
export const LOD_RANGES: readonly number[] = [144, 300, 620, 1280];
export const LOD_HYSTERESIS = 0.12;
export const RADIUS_HYSTERESIS = 0.1;
export const VIEW_DISTANCE = 1024;
export const MAX_RADIUS = 3072;
export const GPU_BUDGET_BYTES = 256 * 1024 * 1024;
/** Upload time budget per frame (ms spent in `renderer.put`); the first upload of a frame always runs. */
export const UPLOAD_BUDGET_MS = 2.5;
/** Upload count ceiling per frame under the time budget. */
export const MAX_UPLOADS_PER_FRAME = 10;
/** Detail layer bands while macro tiles are available: pure LOD0 (1×1×1) below 420 blocks; macro LOD1 (2×2) takes over seamlessly outside. */
export const DETAIL_RANGES: readonly number[] = [420];
/** Detail superchunks at most (100% dedicated to true 1×1×1 LOD0 while macro LOD1 covers the midground). */
export const MAX_DETAIL = 96;
/** Macro bands (eye distance to the tile): LOD1 (2×2) below 900, LOD2 (4×4) below 2000, LOD3 (8×8) below 3800, LOD4 (span 16) beyond. */
export const MACRO_LOD_RANGES: readonly number[] = [900, 2000, 3800];
/** Macro candidate radius around the focus at ground level; grows by twice the camera height. */
export const MACRO_VIEW_DISTANCE = 2400;
export const MACRO_MAX_RADIUS = 9000;
/** Let the 2D overview fill the far field instead of streaming coarse macro tiles. */
export const OVERVIEW_MACRO_RADIUS = 1400;
export const OVERVIEW_MAX_MACRO_LOD = 1;
/** Candidate radius limit of the diorama, which asks for its screen footprint only: fits 32:9 at the widest, flattest view. */
export const DIORAMA_MACRO_RADIUS = 1800;
/** Smallest diorama radius, so panning a close view finds its surroundings loaded. */
export const DIORAMA_MIN_RADIUS = 768;
/** Concurrent macro tile tasks (fetch + mesh); HTTP/2 multiplexes the requests over one connection. */
export const MAX_MACRO_TASKS = 12;
export const MACRO_BUDGET_BYTES = 256 * 1024 * 1024;
/**
 * Byte high-water mark of the meshes waiting for an upload slot (half for each layer's queue). The queues were
 * bounded by entries only (24 + 16): a burst of very dense meshes could hold hundreds of megabytes of vertex data
 * in the JS heap. While a queue is above its half no new fetch of that layer starts.
 */
export const READY_BUDGET_BYTES = 64 * 1024 * 1024;

/** Streaming LOD/budget presets paired with HUD quality chips (极清 / 光影 / 流畅). */
export const STREAM_QUALITY_PRESETS = {
  ultra: {
    detailRanges: [520] as readonly number[],
    maxDetail: 160,
    budgetBytes: 384 * 1024 * 1024,
    macroLodRanges: [1300, 2600, 4400] as readonly number[],
    macroViewDistance: 3200,
    macroBudgetBytes: 320 * 1024 * 1024,
    overviewBudgetBytes: 160 * 1024 * 1024,
  },
  fancy: {
    detailRanges: DETAIL_RANGES,
    maxDetail: MAX_DETAIL,
    budgetBytes: GPU_BUDGET_BYTES,
    macroLodRanges: MACRO_LOD_RANGES,
    macroViewDistance: MACRO_VIEW_DISTANCE,
    macroBudgetBytes: MACRO_BUDGET_BYTES,
    overviewBudgetBytes: OVERVIEW_BUDGET_BYTES,
  },
  fast: {
    detailRanges: [260] as readonly number[],
    maxDetail: 48,
    budgetBytes: 160 * 1024 * 1024,
    macroLodRanges: [550, 1400, 2800] as readonly number[],
    macroViewDistance: 1800,
    macroBudgetBytes: 144 * 1024 * 1024,
    overviewBudgetBytes: 56 * 1024 * 1024,
  },
} as const;
type StreamQuality = keyof typeof STREAM_QUALITY_PRESETS;
/** Share of the mesh cache budgets kept on a low-memory device (`navigator.deviceMemory`, GiB). */
export const LOW_MEMORY_BUDGET_SCALE = { low: 0.4, mid: 0.6 } as const;

/**
 * Streaming preset of a quality chip for this device. LOD ranges and detail counts (what is on screen) never
 * change; only the mesh cache budgets and the 2D overview texture budget shrink on low-memory devices — <= 4 GiB keeps 60 %, <= 2 GiB 40 % — so
 * off-screen meshes are evicted sooner instead of pushing an integrated GPU (which shares system RAM) into an
 * out-of-memory tab kill or a lost WebGL context. Wanted and displayed meshes are never evicted by a budget.
 */
export function streamPresetFor(quality: StreamQuality, memoryGb?: number): WorldStreamOptions {
  const preset = STREAM_QUALITY_PRESETS[quality];
  const scale = memoryGb === undefined || !(memoryGb > 0) ? 1
    : memoryGb <= 2 ? LOW_MEMORY_BUDGET_SCALE.low : memoryGb <= 4 ? LOW_MEMORY_BUDGET_SCALE.mid : 1;
  if (scale === 1) return preset;
  return {
    ...preset, budgetBytes: Math.round(preset.budgetBytes * scale), macroBudgetBytes: Math.round(preset.macroBudgetBytes * scale),
    readyBudgetBytes: Math.round(READY_BUDGET_BYTES * scale), overviewBudgetBytes: Math.round(preset.overviewBudgetBytes * scale),
  };
}

export interface WorldStreamOptions {
  /** Horizontal candidate radius around the focus at ground level; grows with camera height. */
  viewDistance?: number;
  maxRadius?: number;
  budgetBytes?: number;
  maxTasks?: number;
  planIntervalMs?: number;
  lodRanges?: readonly number[];
  /**
   * Fixed mesh upload count between two `update` calls (no time budget); the rest wait for the next frames.
   * Default: time budgeted (`uploadBudgetMs`, at most `MAX_UPLOADS_PER_FRAME`).
   */
  uploadsPerFrame?: number;
  /** Upload time budget per frame in ms (ignored with an explicit `uploadsPerFrame`). */
  uploadBudgetMs?: number;
  /** Clock for the upload budget (default `performance.now`). */
  clock?: () => number;
  /** Detail LOD0 / LOD1 upper eye distances while the macro layer is active. */
  detailRanges?: readonly number[];
  maxDetail?: number;
  /** Macro LOD2 / LOD3 upper eye distances; farther tiles are LOD4. */
  macroLodRanges?: readonly number[];
  macroViewDistance?: number;
  macroMaxRadius?: number;
  /** Skip coarser tiles. Explicit undefined restores all macro LODs. */
  maxMacroLod?: number;
  maxMacroTasks?: number;
  macroBudgetBytes?: number;
  /** Byte high-water mark of the upload queues (default `READY_BUDGET_BYTES`). */
  readyBudgetBytes?: number;
  /** GPU texture budget of the 2D overview layer (`OverviewLayer`; the stream itself ignores it). */
  overviewBudgetBytes?: number;
}
