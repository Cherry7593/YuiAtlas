package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import org.tsl.yuiatlas.plugin.TestRegions.GOLD
import org.tsl.yuiatlas.plugin.TestRegions.STONE
import org.tsl.yuiatlas.plugin.TestRegions.blocks
import org.tsl.yuiatlas.plugin.TestRegions.chunk
import org.tsl.yuiatlas.plugin.TestRegions.chunkNbt
import org.tsl.yuiatlas.plugin.TestRegions.writeFlat
import org.tsl.yuiatlas.plugin.TestRegions.writeRegion
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MapPipelineTest {
    private lateinit var root: Path
    private val warnings = CopyOnWriteArrayList<String>()
    private val updates = CopyOnWriteArrayList<Pair<String, List<Pair<Int, Int>>>>()
    private val pipelines = ArrayList<MapPipeline>()

    @BeforeTest fun setUp() { root = TestRegions.workDir("pipeline") }

    @AfterTest fun tearDown() {
        pipelines.forEach { it.close() }
        root.toFile().deleteRecursively()
    }

    private val inner4 = (0..3).flatMap { x -> (0..3).map { z -> x to z } }
    private val inner8 = (0..7).flatMap { x -> (0..7).map { z -> x to z } }

    private fun world(chunks: List<Pair<Int, Int>>, id: String = "world"): AtlasWorld {
        val folder = root.resolve(id)
        writeFlat(folder.resolve("region"), chunks)
        val store = VmapStore(root.resolve("$id.vmap"), Dimension.OVERWORLD)
        return AtlasWorld(id, "Overworld", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), folder, store, false, 120)
    }

    private fun pipeline(
        w: AtlasWorld,
        ratio: Double = 0.0,
        flushSeconds: Long = 3600,
        scanBatchRegions: Int = 16,
        liveBatch: Int = 4,
        compactCooldownMillis: Long = 5 * 60_000L,
        capture: (String, Int, Int) -> CompletableFuture<ChunkData?> = { _, _, _ -> CompletableFuture.completedFuture(null) },
    ) = MapPipeline(
        mapOf(w.id to w), 2, flushSeconds, ratio, capture,
        { id, list -> updates += id to list }, { warnings += it },
        captureTimeoutMillis = 300, liveBatch = liveBatch,
        scanBatchRegions = scanBatchRegions, compactCooldownMillis = compactCooldownMillis,
    ).also { pipelines += it }

    @Test fun `full scan writes every superchunk and reports path-free progress`() {
        val w = world(inner8)
        val p = pipeline(w)
        assertFalse(p.scan("nowhere"))
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))

        val progress = p.progress()
        val wp = progress.worlds.single()
        assertEquals("done", wp.scanState)
        assertEquals(1, wp.scanRegionsTotal)
        assertEquals(1, wp.scanRegionsDone)
        assertEquals(100.0, wp.scanPercent)
        assertEquals(4L, wp.scanSuperChunks)
        assertEquals("overworld", wp.dimension)
        assertFalse(progress.toString().contains(root.fileName.toString()), progress.toString())

        val expected = setOf(0 to 0, 1 to 0, 0 to 1, 1 to 1)
        for ((x, z) in expected) assertNotNull(w.store.readSuperChunk(x, z))
        assertNull(w.store.readSuperChunk(2, 2))
        assertEquals(expected, updates.filter { it.first == "world" }.flatMap { it.second }.toSet())
        assertTrue(warnings.isEmpty(), warnings.joinToString())
    }

    @Test fun `dirty superchunks render from captures with mca fallback`() {
        val calls = AtomicInteger()
        val w = world(inner4)
        val p = pipeline(w) { _, cx, cz ->
            calls.incrementAndGet()
            when {
                cx == 0 && cz == 0 -> CompletableFuture.completedFuture<ChunkData?>(chunk(0, 0, GOLD))
                else -> CompletableFuture.completedFuture<ChunkData?>(null)
            }
        }
        p.dirty("world", 0, 0)
        p.dirty("world", 0, 0)
        p.dirty("nowhere", 0, 0)
        assertEquals(1, p.queueSize)

        p.flushNow()
        assertEquals(0, p.queueSize)
        assertEquals(36, calls.get(), "the 4x4 superchunk plus its 1-chunk halo are captured")

        val bs = blocks(assertNotNull(w.store.readSuperChunk(0, 0)))
        assertTrue(bs.any { it.state == GOLD && it.x < 16 && it.z < 16 })
        for (cx in 1..3) assertTrue(bs.any { it.x / 16 == cx && it.z < 16 && it.y == 15 && it.state == STONE }, "fallback for chunk $cx")
        assertEquals(listOf("world" to listOf(0 to 0)), updates.toList())

        val wp = p.progress().worlds.single()
        assertEquals(1L, wp.liveSuperChunks)
        assertEquals(0, wp.pendingDirty)
        assertNotNull(wp.lastFlushAtMs)
    }

    @Test fun `a new mark during capture survives for the next flush without a second render`() {
        val w = world(listOf(0 to 0))
        lateinit var p: MapPipeline
        var captures = 0
        p = pipeline(w, liveBatch = 1) { _, x, z ->
            if (x == 0 && z == 0 && ++captures == 1) p.dirty(w.id, 0, 0)
            CompletableFuture.completedFuture(null)
        }
        p.dirty(w.id, 0, 0)
        p.flushNow()
        assertEquals(1, captures)
        assertEquals(1, p.queueSize)
        assertNotNull(w.store.readSuperChunk(0, 0))
        p.flushNow()
        assertEquals(2, captures)
        assertEquals(0, p.queueSize)
        assertEquals(1, updates.size, "the second identical render does not publish")
    }

    @Test fun `a shared capture failure or timeout defers every dependent key without stale disk fallback`() {
        val w = world(inner8)
        var attempt = 0
        val stalled = CompletableFuture<ChunkData?>()
        val p = pipeline(w) { _, cx, cz ->
            if (cx != 3 || cz != 3) CompletableFuture.completedFuture(null)
            else when (attempt) {
                0 -> CompletableFuture.completedFuture(chunk(cx, cz, GOLD))
                1 -> throw IllegalStateException("thrown")
                2 -> CompletableFuture.failedFuture(IllegalStateException("failed"))
                3 -> stalled
                else -> CompletableFuture.completedFuture(null)
            }
        }
        fun mark() { for (x in 0..1) for (z in 0..1) p.dirty(w.id, x, z) }
        mark(); p.flushNow()
        val before = Files.readAllBytes(root.resolve("world.vmap"))
        updates.clear(); mark()
        for (i in 1..3) {
            attempt = i
            p.flushNow()
            assertEquals(4, p.queueSize)
            assertTrue(updates.isEmpty())
            assertTrue(before.contentEquals(Files.readAllBytes(root.resolve("world.vmap"))))
        }
        assertFalse(stalled.isDone, "the caller's future is never timed out by the pipeline")
        assertEquals(12L, p.progress().worlds.single().liveFailures)
        attempt = 4
        p.flushNow()
        assertEquals(0, p.queueSize)
        assertTrue(updates.single().second.contains(0 to 0))
    }

    @Test fun `identical live capture protects against stale scans and only changed coordinates publish`() {
        val w = world(inner8)
        val seed = pipeline(w) { _, x, z -> CompletableFuture.completedFuture(if (x == 0 && z == 0) chunk(x, z, GOLD) else null) }
        seed.dirty(w.id, 0, 0); seed.flushNow(); seed.close()
        updates.clear()
        val p = pipeline(w) { _, x, z -> CompletableFuture.completedFuture(if (x == 0 && z == 0) chunk(x, z, GOLD) else null) }
        p.dirty(w.id, 0, 0); p.flushNow()
        assertTrue(updates.isEmpty())
        assertTrue(p.scan(w.id)); assertTrue(p.awaitScans(60_000))
        assertEquals(1L, p.progress().worlds.single().scanSkippedLive)
        assertTrue(blocks(assertNotNull(w.store.readSuperChunk(0, 0))).any { it.state == GOLD })
        updates.clear()
        writeFlat(region(), inner8, GOLD)
        p.dirty(w.id, 1, 1); p.flushNow()
        assertEquals(listOf(1 to 1), updates.single().second)
    }

    @Test fun `scan keeps fresher live renders`() {
        val w = world(inner4)
        val p = pipeline(w) { _, cx, cz ->
            CompletableFuture.completedFuture<ChunkData?>(if (cx == 0 && cz == 0) chunk(0, 0, GOLD) else null)
        }
        p.dirty("world", 0, 0)
        p.flushNow()
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))

        val wp = p.progress().worlds.single()
        assertEquals(1L, wp.scanSkippedLive)
        assertEquals(0L, wp.scanSuperChunks)
        assertTrue(blocks(assertNotNull(w.store.readSuperChunk(0, 0))).any { it.state == GOLD })
    }

    @Test fun `auto compaction reclaims rewritten superchunks`() {
        val w = world(inner4)
        val p = pipeline(w, ratio = 0.3)
        repeat(4) {
            writeFlat(region(), inner4, if (it % 2 == 0) STONE else GOLD)
            p.dirty("world", 0, 0)
            p.flushNow()
        }
        val wp = p.progress().worlds.single()
        assertTrue(wp.compactions >= 1, wp.toString())
        assertTrue(assertNotNull(wp.storeLiveBytes) <= assertNotNull(wp.storeBytes))
        assertNotNull(w.store.readSuperChunk(0, 0))
        assertTrue(warnings.isEmpty(), warnings.joinToString())
    }

    @Test fun `manual compaction`() {
        val w = world(inner4)
        val p = pipeline(w) // ratio 0 disables automatic compaction
        assertFalse(p.compactBlocking("world"), "nothing stored yet")
        repeat(2) {
            p.dirty("world", 0, 0)
            p.flushNow()
        }
        assertEquals(0L, p.progress().worlds.single().compactions)

        assertTrue(p.compactBlocking("world"))
        val wp = p.progress().worlds.single()
        assertEquals(1L, wp.compactions)
        assertEquals(wp.storeBytes, wp.storeLiveBytes)
        assertNotNull(w.store.readSuperChunk(0, 0))
        assertFalse(p.compact("nowhere"))
        assertTrue(p.compact("world"))
    }

    @Test fun `periodic flush renders without manual trigger`() {
        val w = world(inner4)
        val p = pipeline(w, flushSeconds = 1)
        p.start()
        p.start() // idempotent
        assertTrue(p.progress().running)
        p.dirty("world", 0, 0)
        val end = System.currentTimeMillis() + 15_000
        while (updates.isEmpty() && System.currentTimeMillis() < end) Thread.sleep(20)
        assertEquals(listOf("world" to listOf(0 to 0)), updates.toList())
        assertNotNull(w.store.readSuperChunk(0, 0))
    }

    @Test fun `close does not start new writes and rejects new work`() {
        val w = world(inner4)
        val p = pipeline(w)
        p.start()
        p.dirty("world", 0, 0)
        p.close()

        assertNull(runCatching { w.store.readSuperChunk(0, 0) }.getOrNull(), "queued mark is not rendered at shutdown")
        assertEquals(1, p.queueSize)
        assertTrue(warnings.any { "not rendered" in it }, warnings.joinToString())
        p.dirty("world", 1, 1)
        assertEquals(1, p.queueSize)
        assertFalse(p.scan("world"))
        assertFalse(p.compact("world"))
        assertFalse(p.progress().running)
        assertFailsWith<IllegalStateException> { p.start() }
        p.close() // idempotent
    }

    @Test fun `scan writes each region as one batch with one update`() {
        val w = world(inner8)
        val p = pipeline(w)
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))
        assertEquals(1, updates.size)
        assertEquals(4, updates.single().second.size)
    }

    private val threeRegions = listOf(0 to 0, 32 to 0, 64 to 0) // superchunks (0,0) (8,0) (16,0)

    @Test fun `scan batches regions into one update and scanBatchRegions=1 commits per region`() {
        val expected = setOf(0 to 0, 8 to 0, 16 to 0)
        val w = world(threeRegions.flatMap { (x, z) -> (0..3).flatMap { dx -> (0..3).map { dz -> x + dx to z + dz } } })
        val p = pipeline(w)
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))
        assertEquals(1, updates.size)
        assertEquals(expected, updates.single().second.toSet())
        val wp = p.progress().worlds.single()
        assertEquals(3, wp.scanRegionsDone)
        assertEquals(3L, wp.scanSuperChunks)

        updates.clear()
        val w2 = world(threeRegions.flatMap { (x, z) -> (0..3).flatMap { dx -> (0..3).map { dz -> x + dx to z + dz } } }, id = "w2")
        val p2 = pipeline(w2, scanBatchRegions = 1)
        assertTrue(p2.scan("w2"))
        assertTrue(p2.awaitScans(60_000))
        assertEquals(3, updates.size)
        assertTrue(updates.all { it.second.size == 1 })
        assertEquals(expected, updates.flatMap { it.second }.toSet())
    }

    @Test fun `scan does not compact while running and compacts once at the end`() {
        val chunks = threeRegions.flatMap { (x, z) -> (0..3).flatMap { dx -> (0..3).map { dz -> x + dx to z + dz } } }
        val w = world(chunks)
        val p = pipeline(w, ratio = 0.05, scanBatchRegions = 1)
        // Pre-fill so every later batch rewrites garbage above the threshold.
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))
        val before = p.progress().worlds.single().compactions
        writeFlat(region(), chunks, GOLD)
        updates.clear()
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))
        val wp = p.progress().worlds.single()
        assertEquals(before + 1, wp.compactions, wp.toString())
        assertEquals(3, updates.size - 1, "one update per region, then the compaction broadcast")
        assertTrue(updates.dropLast(1).all { it.second.isNotEmpty() })
        assertEquals(emptyList(), updates.last().second)
        assertTrue(warnings.isEmpty(), warnings.joinToString())
    }

    @Test fun `two by two live batch captures exactly 100 distinct chunks instead of 144`() {
        val w = world(inner8)
        val calls = ArrayList<Pair<Int, Int>>()
        val p = pipeline(w) { _, x, z -> calls += x to z; CompletableFuture.completedFuture(null) }
        for (x in 0..1) for (z in 0..1) p.dirty("world", x, z)
        p.flushNow()
        assertEquals(0, p.queueSize)
        assertEquals(100, calls.size)
        assertEquals(100, calls.toSet().size)
        assertEquals(1, updates.size)
        assertEquals(setOf(0 to 0, 1 to 0, 0 to 1, 1 to 1), updates.flatMap { it.second }.toSet())
    }

    private fun region(id: String = "world"): Path = root.resolve(id).resolve("region")

    /** Rewrites region (0,0) with [chunks]; [corrupt] slots get undecodable bytes. */
    private fun rewrite(chunks: List<Pair<Int, Int>>, state: String, corrupt: Pair<Int, Int>) {
        writeRegion(region(), 0, 0, chunks.associateWith { if (it == corrupt) byteArrayOf(1, 2, 3, 4) else chunkNbt(it.first, it.second, state) })
    }

    @Test fun `shared corrupt fallback retries only dependent rings and a fresh capture supersedes it`() {
        val w = world(listOf(0 to 0, 4 to 0, 8 to 0))
        rewrite(listOf(0 to 0, 3 to 0, 4 to 0, 8 to 0), STONE, corrupt = 3 to 0)
        var fresh = false
        val p = pipeline(w) { _, x, z ->
            CompletableFuture.completedFuture(if (fresh && x == 3 && z == 0) chunk(x, z, GOLD) else null)
        }
        for (x in 0..2) p.dirty(w.id, x, 0)
        p.flushNow()
        assertEquals(2, p.queueSize)
        assertEquals(2L, p.progress().worlds.single().liveFailures)
        assertEquals(2L, p.progress().worlds.single().chunkErrors, "one error per dependent ring")
        assertEquals(listOf(2 to 0), updates.single().second)
        assertNull(w.store.readSuperChunk(0, 0))
        assertNull(w.store.readSuperChunk(1, 0))

        fresh = true
        p.flushNow()
        assertEquals(0, p.queueSize)
        assertEquals(setOf(0 to 0, 1 to 0), updates.last().second.toSet())
        assertTrue(blocks(assertNotNull(w.store.readSuperChunk(0, 0))).any { it.state == GOLD })
    }

    @Test fun `live render keeps the previous map when the mca is unreadable and retries next flush`() {
        val calls = AtomicInteger()
        val w = world(inner4)
        val p = pipeline(w) { _, _, _ -> calls.incrementAndGet(); CompletableFuture.completedFuture<ChunkData?>(null) }
        p.dirty("world", 0, 0)
        p.flushNow()
        val before = blocks(assertNotNull(w.store.readSuperChunk(0, 0))).toSet()
        assertTrue(before.any { it.x / 16 == 1 && it.z < 16 }, "chunk (1,0) is part of the first render")

        rewrite(inner4, GOLD, corrupt = 1 to 0)
        updates.clear(); calls.set(0)
        p.dirty("world", 0, 0)
        p.flushNow()
        assertEquals(36, calls.get(), "a failing key is rendered once per flush")
        assertEquals(1, p.queueSize, "the failed key waits for the next flush")
        assertEquals(before, blocks(assertNotNull(w.store.readSuperChunk(0, 0))).toSet(), "previous render kept")
        assertTrue(updates.isEmpty(), updates.toString())
        assertEquals(1L, p.progress().worlds.single().liveFailures)
        assertTrue(warnings.any { "previous render kept" in it }, warnings.joinToString())

        // Next flush retries; once the region is readable again the key renders and leaves the queue.
        writeFlat(region(), inner4, GOLD)
        p.flushNow()
        assertEquals(0, p.queueSize)
        assertTrue(blocks(assertNotNull(w.store.readSuperChunk(0, 0))).all { it.state == GOLD })
        assertEquals(listOf("world" to listOf(0 to 0)), updates.toList())
    }

    @Test fun `scan keeps previous renders for unreadable chunks and skips unreadable regions`() {
        val east = (32..35).flatMap { x -> (0..3).map { z -> x to z } } // region (1,0), superchunk (8,0)
        val w = world(inner8 + east)
        val p = pipeline(w)
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))
        val before00 = blocks(assertNotNull(w.store.readSuperChunk(0, 0))).toSet()
        val before80 = blocks(assertNotNull(w.store.readSuperChunk(8, 0))).toSet()

        rewrite(inner8, GOLD, corrupt = 1 to 0)
        Files.write(region().resolve("r.1.0.mca"), ByteArray(100)) // truncated: shorter than the header
        updates.clear(); warnings.clear()
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))

        val wp = p.progress().worlds.single()
        assertEquals("done", wp.scanState)
        assertEquals(2, wp.scanRegionsTotal)
        assertEquals(2, wp.scanRegionsDone, "skipped regions still count as handled")
        assertEquals(100.0, wp.scanPercent)
        assertEquals(3L, wp.scanSuperChunks)
        assertEquals(before00, blocks(assertNotNull(w.store.readSuperChunk(0, 0))).toSet(), "corrupt chunk keeps the old render")
        assertEquals(before80, blocks(assertNotNull(w.store.readSuperChunk(8, 0))).toSet(), "unreadable region keeps the old render")
        for ((x, z) in listOf(1 to 0, 0 to 1, 1 to 1)) {
            assertTrue(blocks(assertNotNull(w.store.readSuperChunk(x, z))).all { it.state == GOLD }, "($x,$z) rescanned")
        }
        assertEquals(setOf(1 to 0, 0 to 1, 1 to 1), updates.flatMap { it.second }.toSet())
        assertTrue(warnings.any { "region (1,0) skipped" in it }, warnings.joinToString())
        assertTrue(warnings.any { "1 superchunks keep their previous render" in it }, warnings.joinToString())
        assertTrue(warnings.any { "1 regions skipped and 1 superchunks withheld" in it }, warnings.joinToString())
    }

    @Test fun `failed writes are retried next flush, not within the same flush, and close returns`() {
        Files.createDirectories(root.resolve("world.vmap")) // a directory: every store write fails
        val calls = AtomicInteger()
        val w = world(inner4)
        val p = pipeline(w) { _, _, _ -> calls.incrementAndGet(); CompletableFuture.completedFuture<ChunkData?>(null) }
        p.dirty("world", 0, 0)
        p.flushNow()
        assertEquals(36, calls.get(), "one render attempt per flush")
        assertEquals(1, p.queueSize)
        assertEquals(1L, p.progress().worlds.single().liveFailures)
        p.flushNow()
        assertEquals(72, calls.get(), "retried by the next flush")
        assertEquals(1, p.queueSize)
        assertTrue(updates.isEmpty())

        val t0 = System.nanoTime()
        p.close()
        assertTrue(System.nanoTime() - t0 < 10_000_000_000L, "close is bounded")
        assertEquals(1, p.queueSize)
        assertTrue(warnings.any { "not rendered" in it }, warnings.joinToString())
    }

    @Test fun `interrupted close still stops every pool and keeps the interrupt flag`() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val w = world(inner4)
        val p = pipeline(w, flushSeconds = 1) { _, _, _ ->
            entered.countDown()
            release.await(10, TimeUnit.SECONDS) // keeps the periodic flush busy on the maintenance thread
            CompletableFuture.completedFuture<ChunkData?>(null)
        }
        p.start()
        p.dirty("world", 0, 0)
        try {
            assertTrue(entered.await(15, TimeUnit.SECONDS), "periodic flush did not start")
            Thread.currentThread().interrupt()
            p.close() // the flush is still running, so the first wait is interrupted at once
            assertTrue(Thread.interrupted(), "interrupt flag must be restored")
            assertTrue(p.poolsShutdown, "idle pool threads must not outlive close()")
            assertTrue(warnings.any { "interrupted" in it }, warnings.joinToString())
        } finally {
            Thread.interrupted()
            release.countDown()
        }
    }

    @Test fun `auto compaction measures live bytes instead of trusting a stale estimate`() {
        val inner16 = (0..15).flatMap { x -> (0..15).map { z -> x to z } }
        val w = world(inner16)
        val p = pipeline(w, ratio = 0.3)
        assertTrue(p.scan("world"))
        assertTrue(p.awaitScans(60_000))
        assertEquals(0L, p.progress().worlds.single().compactions, "a freshly written store has no waste")

        // The store is replaced by a much smaller one: the live size measured above no longer applies.
        Files.delete(root.resolve("world.vmap"))
        repeat(2) {
            if (it == 1) writeFlat(region(), inner16, GOLD)
            p.dirty("world", 0, 0)
            p.flushNow()
        }
        // Second write: the first copy of (0,0) plus its palette and index are garbage, well above 30%.
        val wp = p.progress().worlds.single()
        assertEquals(1L, wp.compactions, wp.toString())
        assertEquals(wp.storeBytes, wp.storeLiveBytes)
        assertNotNull(w.store.readSuperChunk(0, 0))
        assertNull(w.store.readSuperChunk(1, 1))
        assertTrue(warnings.isEmpty(), warnings.joinToString())
    }

    @Test fun `live flush commits all dirty superchunks across batches in one putAll and one update`() {
        val inner12 = (0..11).flatMap { x -> (0..7).map { z -> x to z } }
        val w = world(inner12)
        val p = pipeline(w, liveBatch = 2)
        val coords = listOf(0 to 0, 1 to 0, 2 to 0, 0 to 1, 1 to 1, 2 to 1)
        for ((x, z) in coords) p.dirty("world", x, z)
        p.flushNow()

        assertEquals(1, updates.size, "one putAll / update per world per flush tick")
        assertEquals(coords.toSet(), updates.single().second.toSet())
        val gen1 = w.store.read { it.readHeader().generation }
        assertEquals(0L, gen1, "initial multi-batch flush writes once")
        for ((x, z) in coords) assertNotNull(w.store.readSuperChunk(x, z))

        updates.clear()
        for ((x, z) in coords) p.dirty("world", x, z)
        p.flushNow()
        assertTrue(updates.isEmpty())
        assertEquals(gen1, w.store.read { it.readHeader().generation })
        writeFlat(region(), inner12, GOLD)
        for ((x, z) in coords) p.dirty("world", x, z)
        p.flushNow()
        assertEquals(1, updates.size, "a changed multi-batch flush still emits one update")
        assertEquals(gen1 + 1L, w.store.read { it.readHeader().generation }, "only one generation bump per flush")
    }

    @Test fun `auto compaction respects cooldown between live flushes while scan end bypasses cooldown`() {
        val w = world(inner4)
        val p = pipeline(w, ratio = 0.05, compactCooldownMillis = 60_000L)
        repeat(4) {
            writeFlat(region(), inner4, if (it % 2 == 0) STONE else GOLD)
            p.dirty("world", 0, 0)
            p.flushNow()
        }
        assertEquals(1L, p.progress().worlds.single().compactions, "live flushes inside cooldown must not re-compact")

        // Full scan bypasses the live compaction cooldown once it finishes
        val w2 = world(inner4, id = "w2")
        val p2 = MapPipeline(
            mapOf(w2.id to w2), 2, 3600, 0.05,
            { _, _, _ -> CompletableFuture.completedFuture(null) },
            { id, list -> updates += id to list }, { warnings += it },
            captureTimeoutMillis = 300, liveProtectMillis = 0, compactCooldownMillis = 60_000L,
        ).also { pipelines += it }
        repeat(2) {
            if (it == 1) writeFlat(region("w2"), inner4, GOLD)
            p2.dirty("w2", 0, 0)
            p2.flushNow()
        }
        assertEquals(1L, p2.progress().worlds.single().compactions, "first live auto-compact")
        writeFlat(region("w2"), inner4, STONE)
        assertTrue(p2.scan("w2"))
        assertTrue(p2.awaitScans(60_000))
        assertEquals(2L, p2.progress().worlds.single().compactions, "scan end bypasses live cooldown")
        assertTrue(p2.compactBlocking("w2"), "manual compact bypasses cooldown")
        assertEquals(3L, p2.progress().worlds.single().compactions)
    }

    @Test fun `rejects invalid settings`() {
        val w = world(inner4)
        val noCapture: (String, Int, Int) -> CompletableFuture<ChunkData?> = { _, _, _ -> CompletableFuture.completedFuture(null) }
        assertFailsWith<IllegalArgumentException> { MapPipeline(mapOf(w.id to w), 0, 5, 0.5, noCapture, { _, _ -> }, {}) }
        assertFailsWith<IllegalArgumentException> { MapPipeline(mapOf(w.id to w), 1, 0, 0.5, noCapture, { _, _ -> }, {}) }
    }
}
