package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MapPipelineBoundaryTest {
    @TempDir lateinit var root: Path

    private fun world(id: String) = AtlasWorld(
        id, id, Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), root.resolve(id),
        VmapStore(root.resolve("$id.vmap")), false, 120,
    )

    @Test fun `a mixed batch records every attempted world and retries only the failed capture`() {
        val worlds = listOf("failed", "empty", "ready").associateWith { world(it) }
        for (id in listOf("failed", "ready")) {
            TestRegions.writeFlat(worlds.getValue(id).folder.resolve("region"), listOf(-1 to 0))
        }
        var fail = true
        val updates = mutableListOf<String>()
        val p = MapPipeline(worlds, 2, 3600, 0.0, { id, x, z ->
            if (fail && id == "failed" && x == -1 && z == 0) CompletableFuture.failedFuture(IllegalStateException("busy"))
            else CompletableFuture.completedFuture(null)
        }, { id, _ -> updates += id }, {})
        p.use {
            worlds.keys.forEach { p.dirty(it, -1, 0) }
            p.flushNow()
            val progress = p.progress().worlds.associateBy { it.id }
            assertTrue(progress.values.all { it.lastFlushAtMs != null })
            assertEquals(1L, progress.getValue("failed").liveFailures)
            assertEquals(1, progress.getValue("failed").pendingDirty)
            assertEquals(0, progress.getValue("empty").pendingDirty)
            assertFalse(Files.exists(root.resolve("failed.vmap")))
            assertFalse(Files.exists(root.resolve("empty.vmap")))
            assertEquals(listOf("ready"), updates)
            fail = false
            p.flushNow()
            assertEquals(0, p.queueSize)
            assertEquals(listOf("ready", "failed"), updates)
            assertNotNull(worlds.getValue("failed").store.readSuperChunk(-1, 0))
        }
    }

    @Test fun `close cancels only the dependent capture and late completion cannot publish`() {
        val w = world("world")
        val provider = CompletableFuture<ChunkData?>()
        val registered = CountDownLatch(1)
        val updates = mutableListOf<String>()
        val p = MapPipeline(mapOf(w.id to w), 1, 3600, 0.0, { _, x, z ->
            // Encountering the next ring position means the pipeline already registered the pending copy.
            if (x == -1 && z == -1) provider else {
                registered.countDown()
                CompletableFuture.completedFuture(null)
            }
        }, { id, _ -> updates += id }, {}, captureTimeoutMillis = 60_000, closeCaptureTimeoutMillis = 1)
        try {
            p.dirty(w.id, 0, 0)
            val flush = CompletableFuture.runAsync { p.flushNow() }
            assertTrue(registered.await(10, TimeUnit.SECONDS))
            p.close()
            flush.get(5, TimeUnit.SECONDS)
            assertTrue(provider.complete(null), "provider future was cancelled or timed out")
            assertTrue(p.poolsShutdown)
            assertEquals(1, p.queueSize)
            assertTrue(updates.isEmpty())
            assertFalse(Files.exists(root.resolve("world.vmap")))
        } finally {
            provider.complete(null)
            p.close()
        }
    }

    @Test fun `failed compaction releases the world and does not publish or start cooldown`() {
        val base = world("world")
        base.store.putAll(emptyList())
        val store = object : WorldMapStore by base.store {
            var attempts = 0
            override fun compact() {
                if (++attempts == 1) error("first compaction failed")
                base.store.compact()
            }
        }
        val updates = mutableListOf<List<Pair<Int, Int>>>()
        val p = MapPipeline(mapOf(base.id to base.copy(store = store)), 1, 3600, 1.0,
            { _, _, _ -> CompletableFuture.completedFuture(null) }, { _, coords -> updates += coords }, {})
        p.use {
            assertFalse(p.compactBlocking(base.id))
            val failed = p.progress().worlds.single()
            assertFalse(failed.compacting)
            assertEquals(0L, failed.compactions)
            assertNull(failed.lastCompactAtMs)
            assertTrue(updates.isEmpty())
            assertTrue(p.compactBlocking(base.id))
            assertEquals(1L, p.progress().worlds.single().compactions)
            assertTrue(updates.single().isEmpty())
        }
    }
}
