package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Generation cancellation and late-publication guards of [AtlasRuntime]. */
class AtlasRuntimeLifecycleTest {
    @TempDir
    lateinit var temp: Path

    private val worldId = "overworld"

    private fun runtime(cancelled: () -> Boolean = { false }, worlds: Map<String, AtlasWorld> = emptyMap(),
                        extensions: AtlasExtensions = AtlasExtensions()) = AtlasRuntime(
        data = temp,
        version = "test",
        serverName = "srv",
        worlds = worlds,
        threads = 1,
        flushSeconds = 3600,
        compactRatio = 0.5,
        capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
        vanilla = null,
        packs = emptyList(),
        warn = {},
        extensions = extensions,
        cancelled = cancelled,
    )

    private fun world(): AtlasWorld {
        val maps = Files.createDirectories(temp.resolve("maps"))
        return AtlasWorld(worldId, "Overworld", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), temp.resolve("world"),
            VmapStore(maps.resolve("$worldId.vmap"), Dimension.OVERWORLD), deepCaves = false, netherCeilingY = 120)
    }

    private fun player(uuid: String) = LivePlayer(uuid, "p", worldId, 1.0, 64.0, 2.0, 0f, 0f)

    @Test
    fun `cancelled generation stops before baking or binding`() {
        val rt = runtime(cancelled = { true }, worlds = mapOf(worldId to world()))
        try {
            assertFailsWith<GenerationCancelledException> {
                rt.start("127.0.0.1", 0, emptyList(), "", null, enabled = true)
            }
            assertEquals(-1, rt.localPort, "a cancelled generation must not bind the HTTP port")
            assertFalse(Files.exists(temp.resolve("cache").resolve("baked-resources.meta.json")),
                "a cancelled generation must not write the shared bake cache")
        } finally {
            rt.close()
        }
    }

    @Test
    fun `generation cancelled after the bake stops right before binding`() {
        // The degraded bake (no vanilla jar) commits its cache; the token fires as soon as that is visible,
        // i.e. between the bake and the HTTP bind.
        val meta = temp.resolve("cache").resolve("baked-resources.meta.json")
        val rt = runtime(cancelled = { Files.exists(meta) })
        try {
            assertFailsWith<GenerationCancelledException> {
                rt.start("127.0.0.1", 0, emptyList(), "", null, enabled = true)
            }
            assertTrue(Files.exists(meta), "the bake ran before the token fired")
            assertEquals(-1, rt.localPort, "no HTTP bind after cancellation")
        } finally {
            rt.close()
        }
    }

    @Test
    fun `closed runtime refuses to start`() {
        val rt = runtime()
        rt.close()
        assertFailsWith<GenerationCancelledException> {
            rt.start("127.0.0.1", 0, emptyList(), "", null, enabled = true)
        }
        assertEquals(-1, rt.localPort)
    }

    @Test
    fun `cancelled generation rejects live updates before close begins`() {
        var cancelled = false
        runtime(cancelled = { cancelled }, worlds = mapOf(worldId to world())).use { rt ->
            rt.updatePlayers(listOf(player("first")))
            cancelled = true
            rt.updatePlayers(listOf(player("late")))
            rt.updateWorld(worldId, 1234, raining = true, thundering = false)
            assertTrue(rt.players().contains("first"))
            assertFalse(rt.players().contains("late"))
            assertFalse(rt.snapshot().contains("1234"))
        }
    }

    @Test
    fun `closed runtime ignores late live updates`() {
        val rt = runtime(worlds = mapOf(worldId to world()))
        rt.updatePlayers(listOf(player("a")))
        assertTrue(rt.players().contains("\"a\""))
        rt.close()
        rt.updatePlayers(listOf(player("b")))
        rt.updateWorld(worldId, 1234, raining = true, thundering = false)
        assertTrue(rt.players().contains("\"a\""), "a late live round must not reach a closed generation")
        assertFalse(rt.players().contains("\"b\""))
        assertFalse(rt.snapshot().contains("1234"))
    }
}
