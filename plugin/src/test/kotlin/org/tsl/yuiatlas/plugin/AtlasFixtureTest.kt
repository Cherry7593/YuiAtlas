package org.tsl.yuiatlas.plugin

import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.vmap.VmapReader
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import kotlin.random.Random
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * 真实 region + client jar。缺 fixture 时 assume 跳过。
 * 目录与 LOD 只通过 HTTP Range 拉取，再和本地 [VmapReader] 对比。
 * start 必须根据已有 store 自动烘焙，期望与 core fixture 一致的 1472 个状态。
 */
class AtlasFixtureTest {
    @TempDir lateinit var temp: Path
    private var runtime: AtlasRuntime? = null

    @AfterEach fun tearDown() {
        runtime?.close()
    }

    @Test fun `http range matches reader and baked states are 1472`() {
        val mca = fixture("r.0.0.mca")
        val jar = fixture("mc_client.jar")
        assumeTrue(Files.isRegularFile(mca) && Files.isRegularFile(jar), "local region/client fixtures not installed")

        val worldId = "overworld"
        val folder = temp.resolve("world")
        Files.createDirectories(folder.resolve("region"))
        Files.copy(mca, folder.resolve("region").resolve("r.0.0.mca"))
        val store = VmapStore(java.nio.file.Files.createDirectories(temp.resolve("maps")).resolve("$worldId.vmap"), Dimension.OVERWORLD)
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        assertEquals(1024, scan.chunks, scan.errors.joinToString())
        assertEquals(64, scan.superChunks.size)
        store.putAll(scan.superChunks, 1, scan.sourceStates)

        val world = AtlasWorld(
            id = worldId,
            displayName = "主世界",
            dimension = Dimension.OVERWORLD,
            spawn = listOf(0.5, 80.0, 0.5),
            folder = folder,
            store = store,
            deepCaves = false,
            netherCeilingY = 120,
        )
        val rt = AtlasRuntime(
            data = temp,
            version = "fixture",
            serverName = "Fixture",
            worlds = mapOf(worldId to world),
            threads = 2,
            flushSeconds = 3600,
            compactRatio = 0.5,
            capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
            vanilla = jar,
            packs = emptyList(),
            warn = { },
        )
        rt.start("127.0.0.1", 0, emptyList(), "", null, true)
        runtime = rt
        assertTrue(rt.localPort > 0)

        val http = Probe(rt.localPort)
        val path = "/api/v1/worlds/$worldId/map.vmap"
        val head = http.exchange("HEAD", path)
        assertEquals(200, head.statusCode())
        val length = head.header("content-length").toLong()
        val etag = head.header("etag")
        assertTrue(etag.startsWith("\""))

        val httpReader = VmapReader(length) { offset, size ->
            val res = http.exchange(
                "GET", path,
                mapOf(
                    "Range" to "bytes=$offset-${offset + size - 1}",
                    "If-Match" to etag,
                    "Accept-Encoding" to "gzip",
                ),
            )
            assertEquals(206, res.statusCode())
            assertEquals("identity", res.header("content-encoding"))
            assertEquals(size, res.body().size)
            res.body()
        }
        store.read { local ->
            assertEquals(local.readHeader(), httpReader.readHeader())
            assertEquals(local.readPalette(), httpReader.readPalette())
            val dir = httpReader.readDirectory()
            assertEquals(local.readDirectory(), dir)
            val byLod = dir.groupBy { it.key.lodLevel }
            assertEquals((0..4).toSet(), byLod.keys)
            val sample = (0..4).map { lod -> byLod.getValue(lod).shuffled(Random(390)).first() }
            for (e in sample) {
                assertContentEquals(
                    local.readEntry(e.dataOffset, e.compressedSize),
                    httpReader.readEntry(e.dataOffset, e.compressedSize),
                )
            }
        }

        val baked = awaitBaked(http)
        val json = JsonParser.parseString(baked).asJsonObject
        assertEquals("yuiatlas-baked-v1", json.get("format").asString)
        assertEquals(1472, scan.sourceStates.size)
        assertEquals(scan.sourceStates, json.getAsJsonObject("blocks").keySet())
    }

    private fun awaitBaked(http: Probe): String {
        val deadline = System.nanoTime() + 180L * 1_000_000_000L
        var last = ""
        while (System.nanoTime() < deadline) {
            val res = http.exchange("GET", "/api/v1/resources/baked.json", mapOf("Accept-Encoding" to "identity"))
            assertEquals(200, res.statusCode())
            last = res.text()
            val n = runCatching { JsonParser.parseString(last).asJsonObject.getAsJsonObject("blocks").size() }.getOrDefault(0)
            if (n == 1472) {
                val hash = res.header("etag").trim('"')
                val gz = http.exchange(
                    "GET", "/api/v1/resources/baked.json?v=$hash",
                    mapOf("Accept-Encoding" to "gzip"),
                )
                assertEquals(200, gz.statusCode())
                assertEquals("gzip", gz.header("content-encoding"))
                assertTrue(gz.header("cache-control").contains("immutable"), gz.header("cache-control"))
                assertEquals(last, gunzip(gz.body()).toString(Charsets.UTF_8))
                return last
            }
            Thread.sleep(200)
        }
        error("baked states never reached 1472, last=${last.take(180)}")
    }

    private fun fixture(name: String): Path =
        listOf(Path.of(".local-fixtures", name), Path.of("..", ".local-fixtures", name))
            .map { it.toAbsolutePath().normalize() }
            .firstOrNull { Files.isRegularFile(it) }
            ?: Path.of("..", ".local-fixtures", name)
}
