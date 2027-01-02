package org.tsl.yuiatlas.plugin

import com.google.gson.JsonParser
import org.bukkit.World
import org.bukkit.configuration.file.YamlConfiguration
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** One damaged world store must not take the other worlds offline. */
class WorldIsolationTest {
    private lateinit var root: Path
    private val closeables = ArrayList<AutoCloseable>()
    private val warnings = ArrayList<String>()
    private val severe = ArrayList<String>()
    private lateinit var infos: List<PaperWorldInfo>

    @BeforeTest fun setUp() {
        root = TestRegions.workDir("isolation")
        infos = listOf("Bad World", "good").map { name ->
            val folder = root.resolve("worlds").resolve(name)
            TestRegions.writeFlat(folder.resolve("region"), (0..3).flatMap { x -> (0..3).map { z -> x to z } })
            PaperWorldInfo(UUID.randomUUID(), name, World.Environment.NORMAL, listOf(0.0, 64.0, 0.0), folder)
        }
    }

    @AfterTest fun tearDown() {
        closeables.reversed().forEach { it.close() }
        root.toFile().deleteRecursively()
    }

    private fun build(token: GenerationToken? = null): PaperWorldSet {
        val config = AtlasConfig.parse(YamlConfiguration(), root, { warnings += it })
        return PaperWorldSet.build(infos, config, root, { warnings += it }, { text, _ -> severe += text }, token)
    }

    private fun runtime(set: PaperWorldSet) = AtlasRuntime(
        data = root, version = "t", serverName = "s", worlds = set.worlds, threads = 1, flushSeconds = 3600,
        compactRatio = 0.0, capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
        vanilla = null, packs = emptyList(), warn = { warnings += it },
    ).also { closeables += it; it.start("127.0.0.1", 0, emptyList(), "", null, true) }

    /** Renders both worlds once, so each has a shard file and a palette. */
    private fun seed() {
        runtime(build()).use { rt ->
            for (id in listOf("good", "bad_world")) rt.pipeline.dirty(id, 0, 0)
            rt.pipeline.flushNow()
        }
        assertTrue(severe.isEmpty(), severe.toString())
    }

    private fun truncate(file: String): Pair<Path, ByteArray> {
        val path = AtlasPaths.shardDir(root, "bad_world").resolve(file)
        val cut = Files.readAllBytes(path).let { it.copyOf(it.size / 2) }
        Files.write(path, cut)
        return path to cut
    }

    @Test fun `a truncated shard takes only its own world offline`() {
        seed()
        val (path, cut) = truncate(ShardedVmapStore.shardFileName(0, 0))

        val set = build()
        assertEquals(setOf("good"), set.worlds.keys)
        assertEquals(setOf("Bad World"), set.failed)
        assertEquals(setOf(infos[1].uuid), set.idByUuid.keys)
        assertEquals(1, severe.size)
        assertTrue("Bad World" in severe.single() && path.toString() in severe.single(), severe.single())

        val rt = runtime(set)
        val probe = Probe(rt.localPort)
        val meta = probe.exchange("GET", "/api/v1/meta")
        assertEquals(200, meta.statusCode())
        assertEquals(listOf("good"), JsonParser.parseString(meta.text()).asJsonObject["worlds"].asJsonArray
            .map { it.asJsonObject["id"].asString })
        val ear = LiveEar()
        val ws = probe.client.newWebSocketBuilder()
            .buildAsync(URI.create("ws://127.0.0.1:${rt.localPort}/ws/v1/live"), ear).get(5, TimeUnit.SECONDS)
        closeables += AutoCloseable { ws.abort() }
        ear.awaitType("snapshot")
        TestRegions.writeFlat(infos[1].folder.resolve("region"), listOf(0 to 0), TestRegions.GOLD)
        rt.pipeline.dirty("good", 0, 0)
        rt.pipeline.flushNow()
        assertEquals("good", JsonParser.parseString(ear.awaitType("map_updated")).asJsonObject["world"].asString)

        assertContentEquals(cut, Files.readAllBytes(path), "the damaged file stays as it was")
    }

    @Test fun `a truncated palette or legacy file is reported by name and left alone`() {
        seed()
        val (path, cut) = truncate(ShardedVmapStore.PALETTE_FILE)
        assertEquals(setOf("good"), build().worlds.keys)
        assertTrue(path.toString() in severe.single(), severe.single())
        assertContentEquals(cut, Files.readAllBytes(path))

        severe.clear()
        AtlasPaths.shardDir(root, "bad_world").toFile().deleteRecursively()
        val legacy = AtlasPaths.storePath(root, "bad_world")
        Files.write(legacy, cut)
        assertEquals(setOf("good"), build().worlds.keys)
        assertTrue(legacy.toString() in severe.single(), severe.single())
        assertContentEquals(cut, Files.readAllBytes(legacy))
    }

    @Test fun `a failed migration does not claim untouched files`() {
        seed()
        val dir = AtlasPaths.shardDir(root, "bad_world")
        dir.toFile().deleteRecursively()
        val legacy = AtlasPaths.storePath(root, "bad_world")
        Files.write(legacy, byteArrayOf(1))
        Files.write(legacy.resolveSibling("bad_world.vmap.migrated"), byteArrayOf(2)) // refuses to migrate over it
        assertEquals(setOf("good"), build().worlds.keys)
        assertTrue("保持原样" !in severe.single() && dir.toString() in severe.single() && "bad_world.vmap.migrated" in severe.single(), severe.single())
    }

    @Test fun `cancellation is never reported as a damaged world`() {
        seed()
        truncate(ShardedVmapStore.shardFileName(0, 0))
        val token = GenerationToken().apply { cancel() }
        assertFailsWith<GenerationCancelledException> { build(token) }
        assertTrue(severe.isEmpty(), severe.toString())

        // Cancelled while the first world is being reported: the build stops instead of going on to the next one.
        val late = GenerationToken()
        val config = AtlasConfig.parse(YamlConfiguration(), root, {})
        assertFailsWith<GenerationCancelledException> {
            PaperWorldSet.build(infos, config, root, {}, { text, _ -> severe += text; late.cancel() }, late)
        }
        assertEquals(1, severe.size)
    }
}
