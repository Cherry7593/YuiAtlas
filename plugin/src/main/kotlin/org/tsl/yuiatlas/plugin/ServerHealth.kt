package org.tsl.yuiatlas.plugin

import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Raw tick figures of one region, or of the global tick. [utilisation] is the fraction of one thread. */
data class TickStats(val tps: Double, val mspt: Double, val utilisation: Double)

/** One live Folia region. [sections] are [sectionKey]s; null when bounds were not requested or the world is not mapped. */
class RegionSample(
    /** Map id, or null for a world that is not on the map: it counts towards the totals but is never listed. */
    val worldId: String?,
    val stats: TickStats,
    val chunks: Int,
    val entities: Int,
    /** Chunks per section side = `1 shl sectionShift`. */
    val sectionShift: Int,
    val sections: LongArray?,
) {
    companion object {
        /** Same layout as Folia's region section keys. */
        fun sectionKey(x: Int, z: Int): Long = (z.toLong() shl 32) or (x.toLong() and 0xFFFFFFFFL)
        fun sectionX(key: Long): Int = key.toInt()
        fun sectionZ(key: Long): Int = (key ushr 32).toInt()
    }
}

/** [folia] is `false` on Paper and when Folia's region internals are unavailable; [regions] is empty then. */
class HealthSample(val folia: Boolean, val maxThreads: Int, val global: TickStats, val regions: List<RegionSample>)

/** Called on the monitor thread; may deliver the sample later and from any thread, at most once per call. */
fun interface HealthSource : AutoCloseable {
    fun sample(accept: (HealthSample) -> Unit)

    /** Cancels a sample that is still queued on a server thread. Called when the generation ends; idempotent. */
    override fun close() {}
}

/** Wire DTO of one region: field names are the JSON names. Bounds are inclusive block coordinates. */
data class RegionHealth(
    val world: String, val worldName: String,
    val centerX: Int, val centerZ: Int,
    val minX: Int, val maxX: Int, val minZ: Int, val maxZ: Int,
    val tps: Double, val mspt: Double, val utilisation: Double,
    val chunks: Int, val players: Int, val entities: Int,
)

/** Immutable wire DTO of `/api/v1/health`: field names are the JSON names and every number is finite. */
data class ServerHealth(
    val folia: Boolean,
    val regionCount: Int,
    val onlinePlayers: Int,
    val totalChunks: Long,
    val totalEntities: Long,
    val maxThreads: Int,
    val totalUtil: Double,
    val overallPercent: Double,
    val globalTps: Double,
    val globalMspt: Double,
    val minTps: Double,
    val medianTps: Double,
    val maxTps: Double,
    val minMspt: Double,
    val medianMspt: Double,
    val maxMspt: Double,
    /** 0 until the first sample. */
    val sampledAtMs: Long,
    val regions: List<RegionHealth>,
) {
    companion object {
        /** What a server without tick data reports, as in Folia's own `/tps`. */
        val IDLE = TickStats(20.0, 0.0, 0.0)

        fun pending(onlinePlayers: Int): ServerHealth =
            of(HealthSample(false, 0, IDLE, emptyList()), emptyList(), emptyMap(), false, 0).copy(onlinePlayers = onlinePlayers)

        /**
         * @param players the *published* players. Folia's own per-region count includes vanished players and
         * would reveal where they are, so region counts are derived from this list instead.
         * @param worldNames display names of the mapped worlds by map id.
         */
        fun of(sample: HealthSample, players: List<LivePlayer>, worldNames: Map<String, String>, showRegions: Boolean,
               nowMs: Long): ServerHealth {
            val global = sample.global.sanitized()
            val stats = sample.regions.map { it.stats.sanitized() }
            val util = if (sample.folia) global.utilisation + stats.sumOf { it.utilisation } else 0.0
            val tps = stats.map { it.tps }.ifEmpty { listOf(global.tps) }.sorted()
            val mspt = stats.map { it.mspt }.ifEmpty { listOf(global.mspt) }.sorted()
            val threads = sample.maxThreads.coerceAtLeast(0)
            return ServerHealth(
                folia = sample.folia,
                regionCount = sample.regions.size,
                onlinePlayers = players.size,
                totalChunks = sample.regions.sumOf { it.chunks.coerceAtLeast(0).toLong() },
                totalEntities = sample.regions.sumOf { it.entities.coerceAtLeast(0).toLong() },
                maxThreads = threads,
                totalUtil = number(util, 4),
                overallPercent = if (threads == 0) 0.0 else number(util / threads * 100, 2),
                globalTps = number(global.tps, 2),
                globalMspt = number(global.mspt, 2),
                minTps = number(tps.first(), 2),
                medianTps = number(median(tps), 2),
                maxTps = number(tps.last(), 2),
                minMspt = number(mspt.first(), 2),
                medianMspt = number(median(mspt), 2),
                maxMspt = number(mspt.last(), 2),
                sampledAtMs = nowMs,
                regions = if (!showRegions) emptyList() else sample.regions.mapNotNull { region(it, players, worldNames) }
                    .sortedWith(compareByDescending<RegionHealth> { it.utilisation }.thenBy { it.world }
                        .thenBy { it.minX }.thenBy { it.minZ }),
            )
        }

        private fun region(r: RegionSample, players: List<LivePlayer>, worldNames: Map<String, String>): RegionHealth? {
            val world = r.worldId ?: return null
            val name = worldNames[world] ?: return null
            val sections = r.sections?.takeIf { it.isNotEmpty() } ?: return null
            val owned = sections.sortedArray()
            fun owns(key: Long) = owned.binarySearch(key) >= 0
            val shift = r.sectionShift + 4
            val minX = sections.minOf(RegionSample::sectionX)
            val maxX = sections.maxOf(RegionSample::sectionX)
            val minZ = sections.minOf(RegionSample::sectionZ)
            val maxZ = sections.maxOf(RegionSample::sectionZ)
            // Middle of the bounds, unless an irregular region does not own it: then the middle of the nearest section.
            var centerX = (block(minX, shift) + block(maxX + 1L, shift)) / 2
            var centerZ = (block(minZ, shift) + block(maxZ + 1L, shift)) / 2
            if (!owns(RegionSample.sectionKey((centerX shr shift).toInt(), (centerZ shr shift).toInt()))) {
                val half = (1L shl shift) / 2
                fun middle(section: Int) = block(section, shift) + half
                val nearest = owned.minBy {
                    val dx = (middle(RegionSample.sectionX(it)) - centerX).toDouble()
                    val dz = (middle(RegionSample.sectionZ(it)) - centerZ).toDouble()
                    dx * dx + dz * dz
                }
                centerX = middle(RegionSample.sectionX(nearest))
                centerZ = middle(RegionSample.sectionZ(nearest))
            }
            val stats = r.stats.sanitized()
            return RegionHealth(
                world = world, worldName = name,
                centerX = centerX.toInt(), centerZ = centerZ.toInt(),
                minX = block(minX, shift).toInt(), maxX = (block(maxX + 1L, shift) - 1).toInt(),
                minZ = block(minZ, shift).toInt(), maxZ = (block(maxZ + 1L, shift) - 1).toInt(),
                tps = number(stats.tps, 2), mspt = number(stats.mspt, 2), utilisation = number(stats.utilisation, 4),
                chunks = r.chunks.coerceAtLeast(0),
                players = players.count {
                    it.world == world && owns(RegionSample.sectionKey(section(it.x, shift), section(it.z, shift)))
                },
                entities = r.entities.coerceAtLeast(0),
            )
        }

        private fun block(section: Number, shift: Int): Long = section.toLong() shl shift
        private fun section(coordinate: Double, shift: Int): Int = Math.floor(coordinate).toInt() shr shift

        private fun median(sorted: List<Double>): Double {
            val mid = sorted.size / 2
            return if (sorted.size % 2 == 1) sorted[mid] else (sorted[mid - 1] + sorted[mid]) / 2
        }

        private fun TickStats.sanitized() = TickStats(finite(tps), finite(mspt), finite(utilisation))
        private fun finite(v: Double): Double = if (v.isFinite() && v > 0) v else 0.0

        /** Finite, non-negative and rounded: Gson refuses NaN and infinities. */
        private fun number(v: Double, decimals: Int): Double {
            val scale = if (decimals == 4) 10_000.0 else 100.0
            return Math.round(finite(v) * scale) / scale
        }
    }
}

/**
 * Periodic sampling of one runtime generation on its own daemon thread. Samples delivered from a server
 * thread are handed back to that thread, so serialization and fan-out never run on a region thread.
 * [stop] ends it for good without waiting, nothing is published afterwards; [close] also waits for the thread.
 */
internal class HealthMonitor(
    private val intervalSeconds: Long,
    private val source: HealthSource,
    private val warn: (String) -> Unit,
    private val publish: (HealthSample) -> Unit,
) : AutoCloseable {
    private val executor = Executors.newSingleThreadScheduledExecutor(
        Thread.ofPlatform().inheritInheritableThreadLocals(false).daemon().name("YuiAtlas-health").factory(),
    )
    private val warned = AtomicBoolean()

    val isTerminated: Boolean get() = executor.isTerminated

    fun start() {
        executor.scheduleWithFixedDelay({ guarded { source.sample(::accept) } }, 0, intervalSeconds, TimeUnit.SECONDS)
    }

    private fun accept(sample: HealthSample) {
        try {
            executor.execute { guarded { publish(sample) } }
        } catch (_: RejectedExecutionException) {
            // Closed meanwhile.
        }
    }

    /** An exception would silently cancel the periodic task. Reported once, then retried quietly. */
    private inline fun guarded(action: () -> Unit) {
        try {
            action()
        } catch (t: Throwable) {
            if (!executor.isShutdown && warned.compareAndSet(false, true)) {
                warn("YuiAtlas health sampling failed: ${t.javaClass.simpleName}: ${t.message}")
            }
        }
    }

    fun stop() {
        executor.shutdownNow()
        source.close()
    }

    override fun close() {
        stop()
        try {
            if (!executor.awaitTermination(1, TimeUnit.SECONDS)) warn("YuiAtlas health: a sample is still running at shutdown")
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }
}
