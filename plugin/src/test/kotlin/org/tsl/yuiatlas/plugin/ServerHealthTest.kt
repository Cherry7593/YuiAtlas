package org.tsl.yuiatlas.plugin

import com.google.gson.Gson
import io.papermc.paper.threadedregions.FakeLevel
import io.papermc.paper.threadedregions.FakeReport
import io.papermc.paper.threadedregions.ThreadedRegionizer
import io.papermc.paper.threadedregions.TickRegions
import org.bukkit.craftbukkit.CraftWorld
import java.net.URLClassLoader
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ServerHealthTest {
    private val names = mapOf("world" to "主世界")
    private fun key(x: Int, z: Int) = RegionSample.sectionKey(x, z)
    private fun region(tps: Double, mspt: Double, util: Double, vararg sections: Long, world: String? = "world") =
        RegionSample(world, TickStats(tps, mspt, util), 400, 320, 5, sections)
    private fun player(x: Double, z: Double, world: String = "world") = LivePlayer("u$x$z", "p", world, x, 64.0, z, 0f, 0f)

    @Test
    fun `section keys round-trip negative coordinates`() {
        for (x in listOf(-3, 0, 7)) for (z in listOf(-9, 0, 5)) {
            assertEquals(x, RegionSample.sectionX(key(x, z)))
            assertEquals(z, RegionSample.sectionZ(key(x, z)))
        }
    }

    @Test
    fun `aggregates bounds and public player counts`() {
        val square = region(19.0, 12.4, 0.25, key(-1, -1), key(0, -1), key(-1, 0), key(0, 0))
        val far = region(20.0, 2.0, 0.1, key(10, 10))
        val hidden = region(18.0, 4.0, 0.05, world = null)
        val players = listOf(player(-512.0, 511.9), player(3.0, 3.0), player(5200.0, 5200.0), player(3.0, 3.0, "other"))
        val h = ServerHealth.of(HealthSample(true, 16, TickStats(20.0, 1.2, 0.02), listOf(far, square, hidden)), players, names, true, 7)

        assertTrue(h.folia)
        assertEquals(3, h.regionCount, "unmapped worlds count towards the totals")
        assertEquals(4, h.onlinePlayers)
        assertEquals(1200L, h.totalChunks)
        assertEquals(960L, h.totalEntities)
        assertEquals(0.42, h.totalUtil)
        assertEquals(2.63, h.overallPercent)
        assertEquals(listOf(18.0, 19.0, 20.0), listOf(h.minTps, h.medianTps, h.maxTps))
        assertEquals(listOf(2.0, 4.0, 12.4), listOf(h.minMspt, h.medianMspt, h.maxMspt))
        assertEquals(2, h.regions.size, "unmapped worlds are never listed")
        assertEquals(
            RegionHealth("world", "主世界", 0, 0, -512, 511, -512, 511, 19.0, 12.4, 0.25, 400, 2, 320), h.regions[0],
        )
        assertEquals(1, h.regions[1].players)
        assertTrue(ServerHealth.of(HealthSample(true, 16, ServerHealth.IDLE, listOf(square)), players, names, false, 7).regions.isEmpty())
    }

    @Test
    fun `center of an irregular region lies inside it`() {
        // L shape: the middle of its bounds falls into a section it does not own.
        val r = region(20.0, 1.0, 0.1, key(0, 0), key(0, 1), key(0, 2), key(1, 2), key(2, 2))
        val h = ServerHealth.of(HealthSample(true, 1, ServerHealth.IDLE, listOf(r)), emptyList(), names, true, 1).regions.single()
        assertTrue(key(h.centerX shr 9, h.centerZ shr 9) in r.sections!!.toList(), "$h")
        assertEquals(listOf(0, 1535, 0, 1535), listOf(h.minX, h.maxX, h.minZ, h.maxZ))
    }

    @Test
    fun `non-finite input and zero threads never reach the JSON`() {
        val bad = TickStats(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY)
        val h = ServerHealth.of(
            HealthSample(true, 0, bad, listOf(region(Double.NaN, Double.NaN, Double.NaN, key(0, 0)), region(20.0, 3.0, 0.5, key(1, 0)))),
            emptyList(), names, true, 1,
        )
        assertEquals(0.0, h.overallPercent)
        assertEquals(0.5, h.totalUtil)
        assertEquals(0.0, h.globalTps)
        val json = Gson().toJson(h) // throws on NaN and infinities
        assertFalse("NaN" in json || "Infinity" in json, json)
        assertEquals(10.0, h.medianTps)
    }

    @Test
    fun `paper sample and pending report only carry global figures`() {
        val paper = ServerHealth.of(HealthSample(false, 0, TickStats(19.5, 8.0, 0.0), emptyList()), emptyList(), names, true, 1)
        assertFalse(paper.folia)
        assertEquals(listOf(19.5, 19.5, 19.5, 8.0), listOf(paper.globalTps, paper.minTps, paper.maxTps, paper.medianMspt))
        assertTrue(paper.regions.isEmpty())
        val pending = ServerHealth.pending(3)
        assertEquals(0L, pending.sampledAtMs)
        assertEquals(3, pending.onlinePlayers)
        assertEquals(20.0, pending.globalTps)
    }

    @Test
    fun `probe reads Folia statistics without taking the region lock twice`() {
        fun region(report: FakeReport?, vararg sections: Long) = ThreadedRegionizer.ThreadedRegion(
            TickRegions.TickRegionData(report, TickRegions.RegionStats(12, 34)), sections.toList())
        val world = CraftWorld(FakeLevel(ThreadedRegionizer(4, listOf(
            region(FakeReport(18.5, 12.4e6, 0.25), key(-1, 2)),
            region(null, key(4, 4)), // has not ticked yet
            region(FakeReport(1.0, 1.0, 1.0)), // killed after it was listed
        ))))
        val loader = javaClass.classLoader
        assertTrue(FoliaRegionProbe.isFolia(loader))
        val s = FoliaRegionProbe(loader).sample(listOf(FoliaRegionProbe.Target(world, "world")), true)
        assertEquals(16, s.maxThreads)
        assertEquals(TickStats(20.0, 1.2, 0.02), s.global)
        assertEquals(listOf(TickStats(18.5, 12.4, 0.25), ServerHealth.IDLE), s.regions.map { it.stats })
        assertEquals(listOf(12, 34, 4), s.regions[0].run { listOf(chunks, entities, sectionShift) })
        assertContentEquals(longArrayOf(key(-1, 2)), s.regions[0].sections)

        val aggregate = FoliaRegionProbe(loader).sample(listOf(FoliaRegionProbe.Target(world, "world")), false)
        assertTrue(aggregate.regions.all { it.sections == null })
        val unmapped = FoliaRegionProbe(loader).sample(listOf(FoliaRegionProbe.Target(world, null)), true)
        assertNull(unmapped.regions.first().sections)
    }

    @Test
    fun `probe is unavailable without Folia classes`() {
        URLClassLoader(emptyArray(), ClassLoader.getPlatformClassLoader()).use { plain ->
            assertFalse(FoliaRegionProbe.isFolia(plain))
            assertFailsWith<ClassNotFoundException> { FoliaRegionProbe(plain) }
        }
    }

    @Test
    fun `stopping releases the source and drops a sample delivered late`() {
        val delivered = CountDownLatch(1)
        val published = AtomicInteger()
        val closed = AtomicInteger()
        lateinit var late: (HealthSample) -> Unit
        val source = object : HealthSource {
            override fun sample(accept: (HealthSample) -> Unit) { late = accept; delivered.countDown() }
            override fun close() { closed.incrementAndGet() }
        }
        val monitor = HealthMonitor(60, source, {}) { published.incrementAndGet() }
        monitor.start()
        assertTrue(delivered.await(10, TimeUnit.SECONDS))
        monitor.stop()
        assertEquals(1, closed.get())
        late(HealthSample(false, 0, ServerHealth.IDLE, emptyList()))
        monitor.close()
        assertTrue(monitor.isTerminated)
        assertEquals(0, published.get())
    }

    @Test
    fun `monitor survives failures warns once and stops on close`() {
        val calls = AtomicInteger()
        val published = CountDownLatch(1)
        val threads = CopyOnWriteArrayList<String>()
        val warnings = CopyOnWriteArrayList<String>()
        val monitor = HealthMonitor(1, { accept ->
            if (calls.incrementAndGet() == 1) error("boom")
            // Delivered from a foreign thread, as the global region does.
            Thread { accept(HealthSample(false, 0, ServerHealth.IDLE, emptyList())) }.apply { start(); join() }
        }, { warnings += it }) { threads += Thread.currentThread().name; published.countDown() }
        monitor.start()
        assertTrue(published.await(10, TimeUnit.SECONDS))
        monitor.close()
        assertTrue(monitor.isTerminated)
        assertEquals("YuiAtlas-health", threads.first())
        assertEquals(1, warnings.size, warnings.toString())
        val after = calls.get()
        Thread.sleep(1_300)
        assertEquals(after, calls.get(), "no sampling after close")
    }
}
