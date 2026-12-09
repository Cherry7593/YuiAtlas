package org.tsl.yuiatlas.plugin

/**
 * Serializable pipeline snapshot (plain values only, no file paths). Timestamps are epoch milliseconds.
 */
data class PipelineProgress(
    val running: Boolean,
    /** Superchunks waiting for a live re-render, all worlds. */
    val queueSize: Int,
    val worlds: List<WorldProgress>,
)

data class WorldProgress(
    val id: String,
    val displayName: String,
    /** `overworld`, `nether` or `end`. */
    val dimension: String,
    /** `idle`, `scanning`, `done`, `cancelled` or `failed`. */
    val scanState: String,
    val scanRegionsTotal: Int,
    val scanRegionsDone: Int,
    /** 0..100, one decimal. */
    val scanPercent: Double,
    /** Superchunks written by the current / last full scan. */
    val scanSuperChunks: Long,
    /** Scan results dropped because a newer live render already exists. */
    val scanSkippedLive: Long,
    /** Unreadable chunks (corrupt / unsupported) seen by scans and live fallbacks. */
    val chunkErrors: Long,
    val scanStartedAtMs: Long?,
    val scanFinishedAtMs: Long?,
    val pendingDirty: Int,
    val liveSuperChunks: Long,
    val liveFailures: Long,
    val lastFlushAtMs: Long?,
    /** Current `.vmap` size and its live (referenced) bytes; `null` until measured or while absent. */
    val storeBytes: Long?,
    val storeLiveBytes: Long?,
    val compacting: Boolean,
    val compactions: Long,
    val lastCompactAtMs: Long?,
)
