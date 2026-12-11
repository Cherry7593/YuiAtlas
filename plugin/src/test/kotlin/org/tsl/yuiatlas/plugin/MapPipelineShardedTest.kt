package org.tsl.yuiatlas.plugin

import com.google.gson.JsonParser
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/** Sharded-store behaviour of [MapPipeline] (compaction scope) and [AtlasRuntime] (WS `map_updated` shards). */
class MapPipelineShardedTest {
    private lateinit var root: Path
    private val warnings = CopyOnWriteArrayList<String>()
    private val updates = CopyOnWriteArrayList<Pair<String, List<Pair<Int, Int>>>>()
    private val closeables = ArrayList<AutoCloseable>()

    @BeforeTest fun setUp() { root = TestRegions.workDir("pipeline-sharded") }

    @AfterTest fun tearDown() {
        closeables.reversed().forEach { it.close() }
        root.toFile().deleteRecursively()
    }

    /** Superchunk (0,0) lives in shard (0,0); superchunk (64,0) (chunks 256..259) in shard (1,0). */
    private val inShard0 = (0..3).flatMap { x -> (0..3).map { z -> x to z } }
    private val inShard1 = (256..259).flatMap { x -> (0..3).map { z -> x to z } }

    private fun world(id: String = "world"): AtlasWorld {
        val folder = root.resolve(id)
        TestRegions.writeFlat(folder.resolve("region"), inShard0 + inShard1)
        val store = ShardedVmapStore(root.resolve("maps").resolve(id), Dimension.OVERWORLD)
        return AtlasWorld(id, "Overworld", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), folder, store, false, 120)
    }

    private fun pipeline(w: AtlasWorld, ratio: Double = 0.0, cooldown: Long = 0) = MapPipeline(
        mapOf(w.id to w), 2, 3600, ratio, { _, _, _ -> CompletableFuture.completedFuture(null) },
        { id, list -> updates += id to list }, { warnings += it },
        captureTimeoutMillis = 300, compactCooldownMillis = cooldown,
    ).also { closeables += it }

    private fun store(w: AtlasWorld) = w.store as ShardedVmapStore

    private fun addGarbage(w: AtlasWorld, x: Int = 0) {
        val data = assertNotNull(w.store.readSuperChunk(x, 0))
        data.lods.first().heights[0]++
        w.store.putAll(listOf(data), 2)
    }

    @Test fun `manual compaction only rewrites shards over the threshold, even with auto compaction disabled`() {
        val w = world()
        val p = pipeline(w) // ratio 0: automatic compaction disabled
        p.dirty("world", 0, 0); p.dirty("world", 64, 0)
        p.flushNow()
        assertFalse(p.compactBlocking("world"), "fresh shards hold no garbage")
        addGarbage(w)
        val before = store(w).view().shards
        updates.clear()

        assertTrue(p.compactBlocking("world"))
        val after = store(w).view().shards
        assertEquals(before.getValue(1 to 0).etag, after.getValue(1 to 0).etag, "clean shard is not rewritten")
        assertTrue(before.getValue(0 to 0).etag != after.getValue(0 to 0).etag, "garbage shard is compacted")
        assertEquals(1L, p.progress().worlds.single().compactions)
        assertEquals(listOf("world" to emptyList<Pair<Int, Int>>()), updates.toList())
        assertFalse(p.compactBlocking("world"), "nothing left to reclaim")
        assertNotNull(w.store.readSuperChunk(0, 0))
        assertNotNull(w.store.readSuperChunk(64, 0))
        assertTrue(warnings.isEmpty(), warnings.joinToString())
    }

    @Test fun `live auto compaction only checks the shards of the current write`() {
        val w = world()
        val p = pipeline(w, ratio = 0.05)
        p.dirty("world", 0, 0); p.dirty("world", 64, 0)
        p.flushNow()
        addGarbage(w)
        val garbage = store(w).view().shards.getValue(0 to 0)
        assertTrue(garbage.fileSize > garbage.liveBytes)

        addGarbage(w, 64)
        p.dirty("world", 64, 0) // dirties shard (1,0) only
        p.flushNow()
        assertEquals(1L, p.progress().worlds.single().compactions, "only the rewritten shard (1,0) is compacted")
        assertEquals(garbage.etag, store(w).view().shards.getValue(0 to 0).etag)

        p.dirty("world", 0, 0) // now the garbage shard is dirty
        p.flushNow()
        assertEquals(2L, p.progress().worlds.single().compactions)
        val m = store(w).view().shards.getValue(0 to 0)
        assertEquals(m.fileSize, m.liveBytes)
    }

    @Test fun `compaction prioritizes dead bytes among eligible shards`() {
        val w = world()
        val p = pipeline(w)
        p.dirty(w.id, 0, 0); p.dirty(w.id, 64, 0); p.flushNow()
        addGarbage(w, 0)
        repeat(3) { addGarbage(w, 64) }
        val v = store(w).view()
        val a = 0 to 0; val b = 1 to 0
        assertTrue(v.shards.getValue(b).deadBytes > v.shards.getValue(a).deadBytes)
        assertEquals(listOf(b, a), compactionOrder(v, listOf(a, b)))
    }

    @Test fun `live auto compaction honours the per-shard cooldown`() {
        val w = world()
        val p = pipeline(w, ratio = 0.05, cooldown = 60_000)
        repeat(3) { if (it > 0) addGarbage(w); p.dirty("world", 0, 0); p.flushNow() }
        assertEquals(1L, p.progress().worlds.single().compactions, "second and third flush are inside the cooldown")
        // another shard is not affected by shard (0,0)'s cooldown
        repeat(2) { if (it > 0) addGarbage(w, 64); p.dirty("world", 64, 0); p.flushNow() }
        assertEquals(2L, p.progress().worlds.single().compactions)
    }

    /** Delegates to [inner]; `putAll` signals [entered] and blocks until [release]. */
    private class GatedStore(private val inner: WorldMapStore) : WorldMapStore by inner {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val puts = AtomicInteger()
        val finished = AtomicInteger()
        override fun putAllChanges(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>): org.tsl.yuiatlas.core.vmap.VmapWriteResult {
            puts.incrementAndGet()
            entered.countDown()
            release.await()
            return inner.putAllChanges(chunks, updatedAtSec, sourceStates).also { finished.incrementAndGet() }
        }
    }

    @Test fun `close waits for a running store write even when interrupted and starts no new write`() {
        val base = world()
        val gated = GatedStore(base.store)
        val w = base.copy(store = gated)
        val p = pipeline(w)
        p.dirty("world", 0, 0); p.dirty("world", 64, 0)
        val flush = CompletableFuture.runAsync { p.flushNow() }
        assertTrue(gated.entered.await(10, TimeUnit.SECONDS), "flush reached the store")

        val interrupted = CompletableFuture<Boolean>()
        val closer = Thread { p.close(); interrupted.complete(Thread.currentThread().isInterrupted) }.apply { start() }
        Thread.sleep(200)
        closer.interrupt() // an interrupted close must still not hand the files to the next generation
        closer.join(500)
        assertTrue(closer.isAlive, "close returned while a store write was still running")
        assertEquals(0, gated.finished.get())
        assertTrue(warnings.any { "ms for store writes: live world" in it }, warnings.joinToString())

        gated.release.countDown()
        closer.join(30_000)
        assertFalse(closer.isAlive)
        assertEquals(1, gated.finished.get(), "the running write finished before close returned")
        assertTrue(interrupted.get(5, TimeUnit.SECONDS), "interrupt flag is restored")
        flush.get(10, TimeUnit.SECONDS)
        assertFalse(p.compact("world"))
        assertEquals(1, gated.puts.get(), "no store write starts after close")
    }

    private fun runtime(w: AtlasWorld): Pair<AtlasRuntime, LiveEar> {
        val rt = AtlasRuntime(
            data = root, version = "t", serverName = "s", worlds = mapOf(w.id to w), threads = 1, flushSeconds = 3600,
            compactRatio = 0.0, capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
            vanilla = null, packs = emptyList(), warn = { warnings += it },
        )
        closeables += rt
        rt.start("127.0.0.1", 0, emptyList(), "token", null, true)
        val ear = LiveEar()
        val ws = Probe(rt.localPort).client.newWebSocketBuilder().connectTimeout(Duration.ofSeconds(5))
            .buildAsync(URI.create("ws://127.0.0.1:${rt.localPort}/ws/v1/live"), ear).get(5, TimeUnit.SECONDS)
        closeables += AutoCloseable { ws.abort() }
        ear.awaitType("snapshot")
        return rt to ear
    }

    @Test fun `a failed sharded write that still published updates meta and WS without claiming its superchunks`() {
        val w = world()
        val (rt, ear) = runtime(w)
        val initial = rt.worldStats().single().etag
        // Shard (1,0) cannot be written (its file path is a non-empty directory); the palette and shard (0,0) can.
        Files.createDirectories(store(w).dir.resolve(ShardedVmapStore.shardFileName(1, 0)).resolve("blocker"))
        rt.pipeline.dirty(w.id, 0, 0); rt.pipeline.dirty(w.id, 64, 0)
        rt.pipeline.flushNow()

        val msg = JsonParser.parseString(ear.awaitType("map_updated")).asJsonObject
        val view = store(w).view()
        assertTrue(view.etag != initial, "the failed write still published something")
        assertEquals(view.etag, msg["etag"].asString)
        assertEquals(view.etag, rt.worldStats().single().etag, "meta caught up")
        assertEquals(view.paletteEtag, msg["paletteEtag"].asString)
        assertEquals(0, msg["superChunks"].asJsonArray.size(), "unwritten superchunks are not reported as rendered")
        assertEquals(view.shards.keys.toList(), msg["shards"].asJsonArray.map { it.asJsonObject.let { e -> e["x"].asInt to e["z"].asInt } })
        val progress = rt.pipeline.progress().worlds.single()
        assertEquals(0L, progress.liveSuperChunks)
        assertEquals(1L, progress.liveFailures)
        assertEquals(2, rt.pipeline.queueSize, "both superchunks are retried")
    }

    @Test fun `websocket map_updated carries paletteEtag and minimal shard entries, also after compaction`() {
        val w = world()
        val (rt, ear) = runtime(w)

        rt.pipeline.dirty(w.id, 0, 0)
        rt.pipeline.flushNow()
        val first = JsonParser.parseString(ear.awaitType("map_updated")).asJsonObject
        val view = store(w).view()
        assertEquals(view.paletteEtag, first["paletteEtag"].asString)
        val shards = first["shards"].asJsonArray
        assertEquals(1, shards.size())
        val e = shards[0].asJsonObject
        assertEquals(setOf("x", "z", "etag", "count"), e.keySet())
        assertEquals(0, e["x"].asInt); assertEquals(0, e["z"].asInt)
        assertEquals(view.shards.getValue(0 to 0).etag, e["etag"].asString)
        assertEquals(1, e["count"].asInt)
        assertEquals(listOf(listOf(0, 0)), first["superChunks"].asJsonArray.map { a -> a.asJsonArray.map { it.asInt } })

        addGarbage(w)
        assertTrue(rt.pipeline.compactBlocking(w.id))
        val second = JsonParser.parseString(ear.awaitType("map_updated")).asJsonObject
        assertEquals(0, second["superChunks"].asJsonArray.size())
        val compacted = second["shards"].asJsonArray.map { it.asJsonObject }
        assertEquals(listOf(0 to 0), compacted.map { it["x"].asInt to it["z"].asInt })
        assertEquals(store(w).view().shards.getValue(0 to 0).etag, compacted.single()["etag"].asString)
    }
}
