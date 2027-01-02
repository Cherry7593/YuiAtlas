package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import org.tsl.yuiatlas.plugin.TestRegions.GOLD
import org.tsl.yuiatlas.plugin.TestRegions.chunk
import org.tsl.yuiatlas.plugin.TestRegions.chunkNbt
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MapPipelineBackoffTest {
    @TempDir lateinit var root: Path

    private val minute = 60_000L
    private val now = AtomicLong(1_000)
    private val captures = AtomicInteger()
    private val warnings = CopyOnWriteArrayList<String>()
    private val region: Path get() = root.resolve("world").resolve("region")
    private var maxPerFlush = 512
    private var onCapture: (Int, Int) -> ChunkData? = { _, _ -> null }

    private val world by lazy {
        AtlasWorld("world", "world", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), root.resolve("world"),
            VmapStore(root.resolve("world.vmap")), false, 120)
    }
    private val p by lazy {
        MapPipeline(mapOf(world.id to world), 2, 3600, 0.0, { _, x, z ->
            captures.incrementAndGet()
            CompletableFuture.completedFuture(onCapture(x, z))
        }, { _, _ -> }, { warnings += it }, maxPerFlush = maxPerFlush, retryClock = now::get)
    }

    @AfterTest fun close() = p.close()

    /** Superchunk (0,0) depends on the undecodable chunk (1,0); (4,0) is far away and fine. */
    private fun writeBroken() {
        TestRegions.writeRegion(region, 0, 0, mapOf(
            (0 to 0) to chunkNbt(0, 0), (1 to 0) to byteArrayOf(1, 2, 3, 4), (16 to 0) to chunkNbt(16, 0),
        ))
    }

    private fun writeFixed() = TestRegions.writeFlat(region, listOf(0 to 0, 1 to 0, 16 to 0), GOLD)

    /** Runs one flush and tells whether it attempted superchunk (0,0) (36 captures). */
    private fun attempted(): Boolean {
        captures.set(0)
        p.flushNow()
        assertTrue(captures.get() == 0 || captures.get() == 36, "captures: ${captures.get()}")
        return captures.get() == 36
    }

    private fun failures() = p.progress().worlds.single().liveFailures

    @Test fun `repeated unreadable input backs off step by step and recovers without leftovers`() {
        writeBroken()
        p.dirty("world", 0, 0)
        assertTrue(attempted())
        assertTrue(attempted(), "the first failure retries on the next flush")
        for ((i, wait) in listOf(1, 5, 15, 60, 60).withIndex()) {
            repeat(5) { assertTrue(!attempted(), "parked keys cost neither captures nor reads") }
            now.addAndGet(wait * minute - 1)
            assertTrue(!attempted(), "wait ${i + 1} is $wait min")
            assertEquals(1, p.queueSize)
            assertEquals(1, p.progress().worlds.single().pendingDirty)
            now.addAndGet(1)
            assertTrue(attempted(), "due after $wait min")
        }
        assertEquals(7L, failures())
        assertEquals(7, warnings.size, warnings.joinToString("\n"))
        assertTrue("retrying next flush" in warnings.first() && "UnreadableInputException" in warnings.first())
        assertTrue("retrying in 1 min" in warnings[1] && "retrying in 60 min" in warnings.last(), warnings.joinToString("\n"))

        writeFixed()
        now.addAndGet(60 * minute)
        assertTrue(attempted())
        assertEquals(0, p.queueSize)
        val blocks = TestRegions.blocks(assertNotNull(world.store.readSuperChunk(0, 0)))
        assertEquals(setOf(0, 1), blocks.map { it.x shr 4 }.toSet(), "the repaired chunk is rendered too")
        assertTrue(blocks.all { it.state == GOLD })
        now.addAndGet(600 * minute)
        assertTrue(!attempted(), "nothing is left to retry")

        // A later failure starts a new streak instead of continuing the old one.
        writeBroken(); warnings.clear()
        p.dirty("world", 0, 0)
        assertTrue(attempted())
        assertTrue("retrying next flush" in warnings.single())
        assertTrue(attempted())
    }

    @Test fun `new marks shorten the wait but neither bypass it nor spam the log`() {
        writeBroken()
        p.dirty("world", 0, 0)
        attempted(); attempted()
        for (wait in listOf(1, 5, 15)) { now.addAndGet(wait * minute); assertTrue(attempted()) }
        warnings.clear()

        // 60 min cooldown, but the area is busy: marked before every flush, one flush per 70 s, for an hour.
        var attempts = 0
        repeat(51) {
            p.dirty("world", 0, 0)
            assertEquals(1, p.queueSize, "a parked key is not queued twice")
            now.addAndGet(70_000)
            if (attempted()) attempts++
        }
        assertEquals(10, attempts, "at most one attempt per 5 min")
        assertTrue(warnings.size <= 1, "same reason: one line per hour, got ${warnings.size}")

        // Readable again (here: the chunk got loaded): the next mark renders it well before the hour is over.
        onCapture = { x, z -> if (x == 1 && z == 0) chunk(x, z, GOLD) else null }
        p.dirty("world", 0, 0)
        now.addAndGet(5 * minute)
        assertTrue(attempted())
        assertEquals(0, p.queueSize)
        assertNotNull(world.store.readSuperChunk(0, 0))
    }

    @Test fun `batch keys respect world and shutdown guards and wake a parked failure`() {
        val key = DirtySuperChunkQueue.Key("world", 0, 0)
        p.dirty(key.copy(world = "unknown"))
        assertEquals(0, p.queueSize)
        writeBroken()
        p.dirty(key)
        assertTrue(attempted())
        assertTrue(attempted())
        for (wait in listOf(1, 5)) { now.addAndGet(wait * minute); assertTrue(attempted()) }

        // The fourth failure normally waits 15 minutes. A batch mark must wake it at five.
        writeFixed()
        now.addAndGet(5 * minute - 1)
        assertTrue(!attempted())
        PaperDirtyListener.DirtyBatch().mark("world", 1, 1) { p.dirty(it) }
        assertEquals(1, p.queueSize)
        assertTrue(!attempted())
        now.incrementAndGet()
        assertTrue(attempted())
        assertEquals(0, p.queueSize)
        assertNotNull(world.store.readSuperChunk(0, 0))
        p.close()
        p.dirty(key)
        assertEquals(0, p.queueSize)
    }

    @Test fun `a mark during the failing attempt stays parked and other superchunks are unaffected`() {
        writeBroken()
        p.dirty("world", 0, 0)
        attempted()
        onCapture = { x, z -> if (x == 0 && z == 0) p.dirty("world", 0, 0); null }
        assertTrue(attempted()) // second failure parks the key although it was queued again meanwhile
        onCapture = { _, _ -> null }
        assertTrue(!attempted())
        assertEquals(1, p.queueSize)
        p.dirty("world", 4, 0)
        p.flushNow()
        assertNotNull(world.store.readSuperChunk(4, 0))
        assertNull(world.store.readSuperChunk(0, 0))
        assertEquals(1, p.queueSize)
        now.addAndGet(minute)
        assertTrue(attempted())
    }

    @Test fun `a mark during the failing attempt is counted once when the flush budget is used up`() {
        maxPerFlush = 1
        writeBroken()
        p.dirty("world", 0, 0)
        attempted()
        onCapture = { x, z -> if (x == 0 && z == 0) p.dirty("world", 0, 0); null }
        assertTrue(attempted())
        onCapture = { _, _ -> null }
        assertEquals(1, p.queueSize)
        assertEquals(1, p.progress().worlds.single().pendingDirty)
        writeFixed()
        now.addAndGet(minute)
        assertTrue(attempted())
        assertEquals(0, p.queueSize)
        assertTrue(!attempted())
    }

    @Test fun `expedited marks wake an idle queue and progress counts only parked keys per world`() {
        val b = LiveRetryBackoff(now::get)
        val keys = List(128) { DirtySuperChunkQueue.Key(if (it % 2 == 0) "a" else "b", it, 0) }
        for (step in 0..3) {
            for (key in keys) b.failed(key, "x")
            if (step in 1..2) {
                now.addAndGet(LiveRetryBackoff.DELAYS[step])
                assertEquals(keys.toSet(), b.takeDue().toSet())
            }
        }
        assertEquals(64, b.sizeOf("a"))
        assertEquals(64, b.sizeOf("b"))
        now.addAndGet(5 * minute - 1)
        assertTrue(b.takeDue().isEmpty())
        val busy = keys.filter { it.world == "a" }
        Executors.newFixedThreadPool(4).use { pool ->
            val jobs = List(4) { pool.submit { repeat(4) { for (key in busy) check(b.mark(key)) } } }
            jobs.forEach { it.get(5, TimeUnit.SECONDS) }
        }
        assertTrue(b.takeDue().isEmpty())
        now.incrementAndGet()
        assertEquals(busy.toSet(), b.takeDue().toSet())
        assertEquals(0, b.sizeOf("a"))
        assertEquals(64, b.sizeOf("b"))
        assertEquals(64, b.size)
        now.addAndGet(10 * minute)
        assertEquals(64, b.takeDue().size)
        assertEquals(0, b.sizeOf("b"))
        assertTrue(b.takeDue().isEmpty())
    }

    @Test fun `a flush that outlives close cannot bring cooldown state back`() {
        val b = LiveRetryBackoff(now::get)
        val key = DirtySuperChunkQueue.Key("world", 0, 0)
        b.failed(key, "x"); b.failed(key, "x")
        assertEquals(1, b.size)
        b.close()
        repeat(3) { assertNull(b.failed(key, "x")) }
        assertEquals(0, b.size)
        assertTrue(!b.mark(key))
        now.addAndGet(600 * minute)
        assertTrue(b.takeDue().isEmpty())
    }

    @Test fun `close reports parked superchunks and drops the cooldown state`() {
        writeBroken()
        p.dirty("world", 0, 0)
        attempted(); attempted()
        assertEquals(1, p.queueSize)
        warnings.clear()
        p.close()
        assertTrue("1 dirty superchunks were not rendered" in warnings.single(), warnings.joinToString())
        assertEquals(0, p.queueSize)
        p.dirty("world", 0, 0)
        assertEquals(0, p.queueSize)
        assertTrue(p.poolsShutdown)
    }
}
