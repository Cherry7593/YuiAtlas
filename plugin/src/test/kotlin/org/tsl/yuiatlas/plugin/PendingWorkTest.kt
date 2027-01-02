package org.tsl.yuiatlas.plugin

import org.bukkit.World
import org.bukkit.block.Block
import org.bukkit.block.BlockFace
import org.bukkit.block.BlockState
import org.bukkit.event.block.BlockFertilizeEvent
import org.bukkit.event.block.BlockPistonExtendEvent
import org.bukkit.event.block.LeavesDecayEvent
import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.vmap.VmapStore
import org.tsl.yuiatlas.core.vmap.VmapWriteResult
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import org.tsl.yuiatlas.plugin.TestRegions.GOLD
import org.tsl.yuiatlas.plugin.TestRegions.STONE
import java.lang.reflect.Proxy
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** Dirty marks and interrupted scans survive restarts and reloads. */
class PendingWorkTest {
    private lateinit var root: Path
    private val warnings = CopyOnWriteArrayList<String>()
    private val pipelines = CopyOnWriteArrayList<MapPipeline>()
    private val file get() = root.resolve("pending.json")
    private val chunks = (0..3).flatMap { x -> (0..3).map { z -> x to z } }

    @BeforeTest fun setUp() { root = TestRegions.workDir("pending") }

    @AfterTest fun tearDown() {
        pipelines.forEach { it.close() }
        root.toFile().deleteRecursively()
    }

    private fun terrain(state: String) = TestRegions.writeFlat(root.resolve("world/region"), chunks, state)

    private fun world(store: WorldMapStore = VmapStore(root.resolve("world.vmap"), Dimension.OVERWORLD)) =
        AtlasWorld("world", "World", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), root.resolve("world"), store, false, 120)

    /** One generation rendering Bukkit world "World" as map id "world". */
    private fun generation(
        w: AtlasWorld = world(),
        capture: (String, Int, Int) -> CompletableFuture<ChunkData?> = { _, _, _ -> CompletableFuture.completedFuture(null) },
    ): PendingTarget {
        val p = MapPipeline(mapOf(w.id to w), 2, 3600, 0.0, capture, { _, _ -> }, {}).also { pipelines += it }
        return target(p, w.id to "World", "broken" to "Broken") // the store of "Broken" did not open
    }

    private fun target(p: MapPipeline, vararg enabled: Pair<String, String>) =
        PendingTarget(enabled.associate { (id, name) -> uid(name) to id }, enabled.toMap(), setOf("Disabled"), p)

    private fun work(active: () -> PendingTarget? = { null }) = PendingWork(file, { warnings += it }, active)

    private fun uid(name: String) = UUID.nameUUIDFromBytes(name.toByteArray())

    private inline fun <reified T> stub(vararg values: Pair<String, Any?>): T {
        val map = values.toMap()
        return Proxy.newProxyInstance(javaClass.classLoader, arrayOf(T::class.java)) { _, method, _ -> map.getValue(method.name) } as T
    }

    private fun bukkitWorld(name: String): World = stub("getName" to name, "getUID" to uid(name))

    /** Through the real listener: one block in the middle of superchunk ([scX], [scZ]) changes. */
    private fun PendingWork.dirty(world: String, scX: Int, scZ: Int) = PaperDirtyListener(this).onLeavesDecay(LeavesDecayEvent(
        stub<Block>("getWorld" to bukkitWorld(world), "getX" to scX * 64 + 32, "getZ" to scZ * 64 + 32)))

    private fun PendingWork.retire(target: PendingTarget) {
        target.pipeline.close()
        collect(target)
    }

    private fun rendered(w: AtlasWorld) = TestRegions.blocks(assertNotNull(w.store.readSuperChunk(0, 0))).map { it.state }.toSet()

    @Test fun `a change right before a normal stop is rendered after the restart`() {
        terrain(STONE)
        val first = generation()
        val before = work { first }
        before.handOver(first)
        first.pipeline.dirty("world", 0, 0)
        first.pipeline.flushNow()

        before.dirty("World", 0, 0)
        before.retire(first)
        before.save()
        terrain(GOLD) // the server saves its chunks after the plugin stopped

        val w = world()
        assertEquals(setOf(STONE), rendered(w))
        val second = generation(w)
        val after = work()
        assertTrue(after.handOver(second).isEmpty())
        second.pipeline.flushNow()
        assertEquals(setOf(GOLD), rendered(w))

        after.retire(second)
        after.save()
        assertFalse(Files.exists(file), "nothing is pending any more")
        assertTrue(warnings.isEmpty(), warnings.toString())
    }

    @Test fun `marks made while a reload builds the next generation are rendered by it`() {
        terrain(GOLD)
        lateinit var lifecycle: GenerationLifecycle<PendingTarget>
        val work = work { lifecycle.active }
        lifecycle = GenerationLifecycle("test-pending") { old, _ -> work.retire(old) }
        fun mark(x: Int, z: Int) = work.dirty("World", x, z)
        try {
            mark(1, 0) // before the first generation
            lifecycle.replace({ generation() }, { work.handOver(it) }).get(10, TimeUnit.SECONDS)
            assertEquals(1, lifecycle.active!!.pipeline.queueSize)
            mark(2, 0) // queued but not flushed by the old generation
            val w = world()
            val next = lifecycle.replace({
                assertEquals(null, lifecycle.active)
                mark(0, 0)
                mark(0, 0)
                generation(w)
            }, { work.handOver(it) }).get(10, TimeUnit.SECONDS)!!
            assertEquals(3, next.pipeline.queueSize)
            next.pipeline.flushNow()
            assertEquals(setOf(GOLD), rendered(w))
        } finally {
            lifecycle.shutdown(5)
        }
    }

    @Test fun `no mark is lost when region threads race generation handovers`() {
        lateinit var lifecycle: GenerationLifecycle<PendingTarget>
        val work = work { lifecycle.active }
        lifecycle = GenerationLifecycle("test-pending") { old, _ -> work.retire(old) }
        val ready = CountDownLatch(2)
        val writers = (0..1).map { z ->
            thread {
                for (x in 0 until 20_000) {
                    work.dirty("World", x, z)
                    if (x == 100) ready.countDown()
                }
            }
        }
        assertTrue(ready.await(10, TimeUnit.SECONDS))
        repeat(10) { lifecycle.replace({ generation() }, { work.handOver(it) }).get(10, TimeUnit.SECONDS) }
        writers.forEach { it.join() }
        assertTrue(lifecycle.shutdown(10))
        work.save()

        val restored = generation()
        work().handOver(restored)
        assertEquals(40_000, restored.pipeline.queueSize)
    }

    @Test fun `a superchunk of a flush that outlives close stays pending`() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val target = generation { _, _, _ ->
            entered.countDown()
            release.await(10, TimeUnit.SECONDS)
            CompletableFuture.completedFuture(null)
        }
        target.pipeline.dirty("world", 0, 0)
        val flush = thread { runCatching { target.pipeline.flushNow() } }
        try {
            assertTrue(entered.await(10, TimeUnit.SECONDS))
            assertEquals(0, target.pipeline.queueSize)
            Thread.currentThread().interrupt() // gives up the bounded waits at once
            target.pipeline.close()
            assertTrue(Thread.interrupted())
            assertEquals(setOf(DirtySuperChunkQueue.Key("world", 0, 0)), target.pipeline.unrendered())
        } finally {
            Thread.interrupted()
            release.countDown()
            flush.join(10_000)
        }
    }

    @Test fun `a flush aborted in a later batch keeps the batches it had already rendered`() {
        terrain(STONE)
        val target = generation { _, cx, _ ->
            if (cx > 100) throw LinkageError("boom") // not an Exception: aborts the whole flush
            CompletableFuture.completedFuture(null)
        }
        val keys = (0..3).map { it to 0 } + (50 to 0) // four per batch: the last one fails alone
        for ((x, z) in keys) target.pipeline.dirty("world", x, z)
        assertFailsWith<ExecutionException> { target.pipeline.flushNow() }
        assertEquals(keys.toSet(), target.pipeline.unrendered().map { it.scX to it.scZ }.toSet())
        assertEquals(keys.size, target.pipeline.queueSize)
    }

    @Test fun `changes in a world with a damaged store wait for its repair`() {
        val broken = generation()
        val work = work { broken }
        work.handOver(broken)
        work.dirty("Broken", 7, 8)
        work.dirty("Disabled", 7, 8)
        work.dirty("Unknown", 7, 8)
        work.retire(broken)

        val w = world()
        val worlds = listOf("broken", "disabled", "unknown").associateWith { w.copy(id = it) }
        val p = MapPipeline(worlds, 2, 3600, 0.0, { _, _, _ -> CompletableFuture.completedFuture(null) }, { _, _ -> }, {}).also { pipelines += it }
        work.handOver(PendingTarget(emptyMap(), mapOf("broken" to "Broken", "disabled" to "Disabled", "unknown" to "Unknown"), emptySet(), p))
        assertEquals(setOf(DirtySuperChunkQueue.Key("broken", 7, 8)), p.unrendered())
        assertEquals(1, p.queueSize)
    }

    @Test fun `save waits for a region thread that is still marking`() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val marker = CompletableFuture<Thread>()
        val work = work {
            if (Thread.currentThread() === marker.join()) {
                entered.countDown()
                release.await(10, TimeUnit.SECONDS)
            }
            null
        }
        marker.complete(thread { work.dirty("World", 1, 1) })
        assertTrue(entered.await(10, TimeUnit.SECONDS))
        val saver = thread { work.save() }
        saver.join(100)
        assertTrue(saver.isAlive)
        release.countDown()
        marker.join().join(10_000)
        saver.join(10_000)
        assertTrue("[1,1]" in Files.readString(file))
    }

    @Test fun `an unreadable file is never replaced and is read once it is available again`() {
        Files.createDirectories(file) // reading a directory fails with an IOException
        val target = generation()
        val work = work()
        assertTrue(work.handOver(target).isEmpty())
        work.save()
        assertTrue(Files.isDirectory(file), "neither deleted nor overwritten")
        assertFalse(Files.exists(root.resolve("pending.json.corrupt")))

        Files.delete(file)
        Files.writeString(file, """{"format":"yuiatlas-pending","version":1,"worlds":{"World":{"scan":true,"dirty":[[1,2]]}}}""")
        work.dirty("World", 3, 4)
        work.save()
        val saved = Files.readString(file)
        assertTrue("[1,2]" in saved && "[3,4]" in saved && "\"scan\":true" in saved, saved)
    }

    /** Blocks the first write until [release]. */
    private class GatedStore(private val inner: WorldMapStore) : WorldMapStore by inner {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        override fun putAllChanges(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>): VmapWriteResult {
            entered.countDown()
            release.await(10, TimeUnit.SECONDS)
            return inner.putAllChanges(chunks, updatedAtSec, sourceStates)
        }
    }

    @Test fun `an interrupted scan is reported on every start until a scan finishes`() {
        terrain(STONE)
        val gated = GatedStore(world().store)
        val first = generation(world(gated))
        assertTrue(first.pipeline.scan("world"))
        assertTrue(gated.entered.await(10, TimeUnit.SECONDS))
        first.pipeline.beginShutdown()
        gated.release.countDown()
        work().run { retire(first); save() }

        val second = generation()
        work().run {
            assertEquals(mapOf("World" to "world"), handOver(second))
            retire(second) // no scan this time
            save()
        }
        val third = generation()
        work().run {
            assertEquals(mapOf("World" to "world"), handOver(third))
            assertTrue(third.pipeline.scan("world"))
            assertTrue(third.pipeline.awaitScans(10_000))
            retire(third)
            save()
        }
        assertFalse(Files.exists(file))
    }

    @Test fun `a damaged file is set aside and does not stop the start`() {
        val valid = """{"format":"yuiatlas-pending","version":1,"worlds":{"World":{"scan":true,"dirty":[[1,2]]}}}"""
        for (text in listOf("", "{", "[]", valid.dropLast(9), valid.replace("[1,2]", "[1]"),
            valid.replace("[1,2]", "[1,2147483647]"), valid.replace("[1,2]", "[1,2,3]"),
            valid.replace("[1,2]", "[1,4294967297]"), valid.replace("[1,2]", "[1,2.5]"), valid.replace("yuiatlas-pending", "other"),
            valid.replace("[1,2]", "[\"1\",\"2\"]"), valid.replace("[1,2]", "[1,2],[3]"), valid.replace("\"version\":1", "\"version\":1.5"),
            valid.replace("\"version\":1", "\"version\":\"1\""), valid.replace("true", "\"yes\""))) {
            warnings.clear()
            Files.writeString(file, text)
            val target = generation()
            val work = work()
            assertTrue(work.handOver(target).isEmpty(), text)
            assertEquals(0, target.pipeline.queueSize, text)
            assertEquals(1, warnings.size, text)
            assertFalse(Files.exists(file))
            assertEquals(text, Files.readString(root.resolve("pending.json.corrupt")))
        }
        Files.writeString(file, valid)
        val target = generation()
        assertEquals(mapOf("World" to "world"), work().handOver(target))
        assertEquals(1, target.pipeline.queueSize)
    }

    @Test fun `work is checked against the worlds of the new generation`() {
        val stopped = work()
        for (name in listOf("World", "Disabled", "Unloaded")) stopped.dirty(name, 3, -4)
        stopped.save()

        // A run that stops before anything was published must not overwrite the file.
        work().run { dirty("World", 5, 5); save() }

        val target = generation()
        val work = work()
        work.handOver(target)
        assertEquals(setOf(3 to -4, 5 to 5), target.pipeline.unrendered().map { it.scX to it.scZ }.toSet())
        target.pipeline.flushNow() // no chunks there: settled without a render
        work.retire(target)
        work.save()
        val saved = Files.readString(file)
        assertTrue("Unloaded" in saved, saved)
        assertFalse("Disabled" in saved || "\"World\"" in saved, saved)
    }

    @Test fun `superchunks cooling down after failed renders stay pending too`() {
        val region = root.resolve("world/region")
        TestRegions.writeRegion(region, 0, 0, mapOf((0 to 0) to byteArrayOf(1, 2, 3, 4)))
        val w = world()
        val clock = AtomicLong(1_000)
        fun next() = target(MapPipeline(mapOf(w.id to w), 2, 3600, 0.0,
            { _, _, _ -> CompletableFuture.completedFuture(null) }, { _, _ -> }, {}, retryClock = clock::get)
            .also { pipelines += it }, "world" to "World")
        val first = next()
        first.pipeline.dirty("world", 0, 0)
        repeat(3) { first.pipeline.flushNow() } // the second failure parks it outside the queue
        val key = DirtySuperChunkQueue.Key("world", 0, 0)
        assertEquals(setOf(key), first.pipeline.unrendered())
        work().run { retire(first); save() }
        assertEquals(0, first.pipeline.queueSize)

        terrain(GOLD)
        val second = next()
        work().handOver(second)
        assertEquals(setOf(key), second.pipeline.unrendered())
        second.pipeline.flushNow()
        assertEquals(setOf(GOLD), rendered(w))
        assertTrue(second.pipeline.unrendered().isEmpty())
    }

    @Test fun `an aborted flush does not queue a superchunk that is cooling down`() {
        TestRegions.writeRegion(root.resolve("world/region"), 0, 0, mapOf((0 to 0) to byteArrayOf(1, 2, 3, 4)))
        var broken = false
        val p = generation { _, cx, _ ->
            if (broken && cx > 100) throw LinkageError("boom")
            CompletableFuture.completedFuture(null)
        }.pipeline
        p.dirty("world", 0, 0)
        p.flushNow() // first failure: retried by the next flush
        for (x in 1..3) p.dirty("world", x, 0) // fill its batch
        p.dirty("world", 50, 0)
        broken = true
        assertFailsWith<ExecutionException> { p.flushNow() } // second failure parks it, then the next batch aborts
        assertEquals(setOf(0, 1, 2, 3, 50), p.unrendered().map { it.scX }.toSet())
        assertEquals(5, p.queueSize, "parked and queued at once would count twice")
    }

    @Test fun `a stalled save neither hangs the stop nor can be interrupted early`() {
        val work = work()
        work.dirty("World", 1, 1)
        synchronized(work) { // like a handover or save that is stuck in file IO
            Thread.currentThread().interrupt()
            val start = System.nanoTime()
            work.saveWithin(200)
            val waited = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
            assertTrue(Thread.interrupted(), "the flag is kept")
            assertTrue(waited in 190..4_000, "waited $waited ms")
            assertEquals(1, warnings.size)
            assertFalse(Files.exists(file))
        }
    }

    @Test fun `a save in time is silent`() {
        val work = work()
        work.dirty("World", 2, 2)
        work.saveWithin(5_000)
        assertTrue("[2,2]" in Files.readString(file))
        assertTrue(warnings.isEmpty(), warnings.toString())
    }

    @Test fun `an abandoned save neither replaces nor deletes nor sets aside what the next instance saved`() {
        for (leftover in listOf(true, false)) {
            val old = work()
            old.handOver(generation()) // has read the file
            if (leftover) old.dirty("World", 1, 1) // otherwise it would delete the file
            synchronized(old) { old.saveWithin(50) }
            val next = work()
            next.dirty("World", 2, 2)
            next.saveWithin(5_000)
            val saved = Files.readString(file)
            old.save() // after the stall: serialized behind the abandoned one
            assertEquals(saved, Files.readString(file), "leftover=$leftover")
            Files.delete(file)
        }
        val unread = work()
        synchronized(unread) { unread.saveWithin(50) }
        Files.writeString(file, "{")
        unread.save()
        assertEquals("{", Files.readString(file))
        assertEquals(listOf("pending.json"), Files.list(root).use { s -> s.map { it.fileName.toString() }.toList() }, "no temporary files")
    }

    @Test fun `a stalled read of the file does not hold up the lifecycle`() {
        Files.writeString(file, """{"format":"yuiatlas-pending","version":1,"worlds":{"World":{"scan":true,"dirty":[[1,2]]}}}""")
        val text = Files.readString(file)
        lateinit var lifecycle: GenerationLifecycle<PendingTarget>
        val work = work { lifecycle.active }
        lifecycle = GenerationLifecycle("test-pending") { old, _ -> work.retire(old) }
        val reports = CopyOnWriteArrayList<Map<String, String>>()
        synchronized(work) { // the handover thread is stuck in file IO
            lifecycle.replace({ generation() }, { work.handOverLater(it, reports::add) }).get(5, TimeUnit.SECONDS)
            work.dirty("World", 3, 4)
            val stop = CompletableFuture.supplyAsync { lifecycle.shutdown(5) }
            assertTrue(stop.get(5, TimeUnit.SECONDS))
            work.saveWithin(50)
        }
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (reports.isEmpty() && System.nanoTime() < end) Thread.sleep(5)
        assertEquals(mapOf("World" to "world"), reports.single())
        work.save()
        assertEquals(text, Files.readString(file), "the unread file is left for the next start")
    }

    @Test fun `a late handover to a retired generation keeps the work for the next one`() {
        Files.writeString(file, """{"format":"yuiatlas-pending","version":1,"worlds":{"World":{"scan":false,"dirty":[[1,2]]}}}""")
        val work = work()
        val retired = generation()
        work.retire(retired)
        work.handOver(retired)
        val next = generation()
        work.handOver(next)
        assertEquals(setOf(DirtySuperChunkQueue.Key("world", 1, 2)), next.pipeline.unrendered())
    }

    @Test fun `a save that cannot wait for a stuck event says so`() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val work = work()
        work.dirty("World", 1, 1)
        val event = thread { work.marking { entered.countDown(); release.await(20, TimeUnit.SECONDS) } }
        try {
            assertTrue(entered.await(10, TimeUnit.SECONDS))
            work.save()
            assertEquals(1, warnings.size, warnings.toString())
            assertTrue("[1,1]" in Files.readString(file))
        } finally {
            release.countDown()
            event.join(10_000)
        }
    }

    @Test fun `a save never falls between the two halves of one event`() {
        val between = CountDownLatch(1)
        val release = CountDownLatch(1)
        val work = work()
        val w = bukkitWorld("World")
        val states = object : AbstractList<BlockState>() { // read after the first half was marked
            override val size: Int get() { between.countDown(); release.await(10, TimeUnit.SECONDS); return 1 }
            override fun get(index: Int) = stub<BlockState>("getWorld" to w, "getX" to 96, "getZ" to 32)
        }
        val block = stub<Block>("getWorld" to w, "getX" to 32, "getZ" to 32)
        val event = thread { PaperDirtyListener(work).onFertilize(BlockFertilizeEvent(block, null, states)) }
        assertTrue(between.await(10, TimeUnit.SECONDS))
        val saver = thread { work.save() }
        saver.join(100)
        assertTrue(saver.isAlive)
        release.countDown()
        event.join(10_000)
        saver.join(10_000)
        val saved = Files.readString(file)
        assertTrue("[0,0]" in saved && "[1,0]" in saved, saved)
    }

    @Test fun `a damaged file that cannot be set aside is never replaced`() {
        Files.writeString(file, "{")
        Files.createDirectories(root.resolve("pending.json.corrupt/occupied"))
        val target = generation()
        val work = work()
        repeat(2) {
            assertTrue(work.handOver(target).isEmpty())
            work.dirty("Unloaded", it, 0)
            work.save()
            assertEquals("{", Files.readString(file))
        }
    }

    @Test fun `batch and piston events keep their marks with and without a generation`() {
        val w = bukkitWorld("World")
        fun block(x: Int) = stub<Block>("getWorld" to w, "getX" to x, "getZ" to 32)
        fun state(x: Int) = stub<BlockState>("getWorld" to w, "getX" to x, "getZ" to 32)
        fun fire(work: PendingWork) = PaperDirtyListener(work).run {
            onFertilize(BlockFertilizeEvent(block(32), null, listOf(state(96), state(97), state(160))))
            onPistonExtend(BlockPistonExtendEvent(block(300), listOf(block(320 + 62)), BlockFace.EAST)) // pushed onto the edge
        }
        val expected = setOf(0, 1, 2, 4, 5, 6).map { DirtySuperChunkQueue.Key("world", it, 0) }.toSet()

        val live = generation()
        fire(work { live })
        assertEquals(expected, live.pipeline.unrendered())

        val work = work()
        fire(work)
        val next = generation()
        work.handOver(next)
        assertEquals(expected, next.pipeline.unrendered())
    }
}
