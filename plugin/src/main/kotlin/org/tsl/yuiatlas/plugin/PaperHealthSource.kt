package org.tsl.yuiatlas.plugin

import io.papermc.paper.threadedregions.scheduler.ScheduledTask
import java.lang.reflect.InvocationTargetException
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.function.Consumer

/**
 * Reads tick statistics for one runtime generation.
 *
 * - Folia: straight from the monitor thread through [FoliaRegionProbe], the same calls as Folia's `/tps`.
 * - Paper, or Folia with changed internals: a one-shot global-region task that only copies three numbers.
 *   It must run there because Folia's `Server.getTPS()` throws outside a ticking region.
 */
internal class PaperHealthSource(
    private val plugin: YuiAtlasPlugin,
    private val worldIds: Map<UUID, String>,
    private val showRegions: Boolean,
    private val warn: (String) -> Unit,
) : HealthSource {
    private val warned = AtomicBoolean()
    /** At most one outstanding global task, however long the server thread stalls. */
    private val pending = AtomicBoolean()
    @Volatile private var task: ScheduledTask? = null
    @Volatile private var closed = false
    private val probe: FoliaRegionProbe? = plugin.server.javaClass.classLoader.let { loader ->
        if (!FoliaRegionProbe.isFolia(loader)) null
        else try {
            FoliaRegionProbe(loader)
        } catch (t: Exception) {
            null.also { degraded(t) }
        } catch (t: LinkageError) {
            null.also { degraded(t) }
        }
    }

    override fun sample(accept: (HealthSample) -> Unit) {
        if (closed || !plugin.isEnabled) return
        accept(regions() ?: return sampleGlobal(accept))
    }

    private fun regions(): HealthSample? = try {
        probe?.sample(plugin.server.worlds.map { FoliaRegionProbe.Target(it, worldIds[it.uid]) }, showRegions)
    } catch (t: Exception) {
        null.also { degraded(t) }
    } catch (t: LinkageError) {
        null.also { degraded(t) }
    }

    private fun sampleGlobal(accept: (HealthSample) -> Unit) {
        if (!pending.compareAndSet(false, true)) return
        var scheduled = false
        try {
            val queued = plugin.server.globalRegionScheduler.run(plugin) {
                try {
                    if (closed) return@run
                    val server = plugin.server
                    val tps = server.tps.firstOrNull() ?: ServerHealth.IDLE.tps
                    accept(HealthSample(false, 0, TickStats(tps, server.averageTickTime, 0.0), emptyList()))
                } finally {
                    pending.set(false)
                }
            }
            scheduled = true
            task = queued
            if (closed) queued.cancel()
        } finally {
            if (!scheduled) pending.set(false)
        }
    }

    /** A reload must not leave a queued task behind that samples for, and pins, the retired generation. */
    override fun close() {
        closed = true
        task?.cancel()
        task = null
    }

    private fun degraded(t: Throwable) {
        if (!warned.compareAndSet(false, true)) return
        val cause = (t as? InvocationTargetException)?.targetException ?: t
        warn("YuiAtlas health: Folia region statistics are unavailable (${cause.javaClass.simpleName}: ${cause.message}); reporting global TPS only")
    }
}

/**
 * Read-only reflective view of Folia's region statistics; there is no public API that lists regions.
 * Members were checked against Folia 26.2 and 26.3. Return types are followed instead of naming the
 * `TickData` classes, which have already moved between packages.
 *
 * Thread safety: tick reports are generated under the schedule handle's own monitor, region counters are
 * atomics, and the region list and section keys are copied under the regionizer's read lock. Chunk, entity and
 * player containers are never touched. Usable from any thread.
 */
internal class FoliaRegionProbe(loader: ClassLoader) {
    /** [world] is a `CraftWorld`. */
    class Target(val world: Any, val id: String?)

    private val scheduler = type(loader, "TickRegions").getMethod("getScheduler")
    private val threadCount = scheduler.returnType.getMethod("getTotalThreadCount")
    private val globalHandle = type(loader, SERVER).getMethod("getGlobalTickData")

    private val worldHandle = Class.forName("org.bukkit.craftbukkit.CraftWorld", false, loader).getMethod("getHandle")
    private val regionizer = worldHandle.returnType.getField("regioniser")
    private val forAllRegions = regionizer.type.getMethod("computeForAllRegions", Consumer::class.java)
    private val sectionShift = regionizer.type.getField("sectionChunkShift")

    private val region = type(loader, "ThreadedRegionizer\$ThreadedRegion")
    private val regionData = region.getMethod("getData")
    private val ownedSections = region.getMethod("getOwnedSections")
    private val data = type(loader, "TickRegions\$TickRegionData")
    private val dataHandle = data.getMethod("getRegionSchedulingHandle")
    private val dataStats = data.getMethod("getRegionStats")
    private val chunkCount = dataStats.returnType.getMethod("getChunkCount")
    private val entityCount = dataStats.returnType.getMethod("getEntityCount")

    private val report = dataHandle.returnType.getMethod("getTickReport15s", Long::class.javaPrimitiveType)
    private val utilisation = report.returnType.getMethod("utilisation")
    private val tpsData = report.returnType.getMethod("tpsData")
    private val timePerTick = report.returnType.getMethod("timePerTickData")
    private val segmentAll = tpsData.returnType.getMethod("segmentAll")
    private val average = segmentAll.returnType.getMethod("average")

    fun sample(worlds: List<Target>, withSections: Boolean): HealthSample {
        val now = System.nanoTime()
        val samples = ArrayList<RegionSample>()
        for (target in worlds) {
            val regionizer = regionizer.get(worldHandle.invoke(target.world))
            val shift = sectionShift.getInt(regionizer)
            // Only collect inside the callback: it holds a non-reentrant read lock, and taking it again in
            // getOwnedSections would deadlock as soon as a region thread queues for the write lock.
            val regions = ArrayList<Any>()
            forAllRegions.invoke(regionizer, Consumer<Any> { regions += it })
            for (region in regions) {
                val sections = if (withSections && target.id != null) {
                    @Suppress("UNCHECKED_CAST")
                    (ownedSections.invoke(region) as Collection<Long>).toLongArray()
                } else null
                if (sections != null && sections.isEmpty()) continue // merged away or killed since it was listed
                val data = regionData.invoke(region)
                val counters = dataStats.invoke(data)
                samples += RegionSample(
                    worldId = target.id,
                    stats = stats(dataHandle.invoke(data), now),
                    chunks = chunkCount.invoke(counters) as Int,
                    entities = entityCount.invoke(counters) as Int,
                    sectionShift = shift,
                    sections = sections,
                )
            }
        }
        return HealthSample(true, threadCount.invoke(scheduler.invoke(null)) as Int, stats(globalHandle.invoke(null), now), samples)
    }

    /** 15 second averages; a handle that has not ticked yet has no report. */
    private fun stats(handle: Any, now: Long): TickStats {
        val report = report.invoke(handle, now) ?: return ServerHealth.IDLE
        fun average(segments: Any) = average.invoke(segmentAll.invoke(segments)) as Double
        return TickStats(average(tpsData.invoke(report)), average(timePerTick.invoke(report)) / 1.0E6, utilisation.invoke(report) as Double)
    }

    companion object {
        private const val SERVER = "RegionizedServer"

        fun isFolia(loader: ClassLoader): Boolean = try {
            type(loader, SERVER)
            true
        } catch (_: ClassNotFoundException) {
            false
        }

        private fun type(loader: ClassLoader, name: String): Class<*> =
            Class.forName("io.papermc.paper.threadedregions.$name", false, loader)
    }
}
