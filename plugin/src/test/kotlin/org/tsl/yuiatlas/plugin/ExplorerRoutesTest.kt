package org.tsl.yuiatlas.plugin

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.util.concurrent.CompletableFuture
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** `/api/v1/worlds/{world}/explorer…` over real sockets, from region files to JSON. */
class ExplorerRoutesTest {
    @TempDir lateinit var temp: Path
    private var runtime: AtlasRuntime? = null
    private val warnings = java.util.concurrent.CopyOnWriteArrayList<String>()
    private val region get() = temp.resolve("world/region")
    private val base = "/api/v1/worlds/world/explorer"

    @AfterEach fun tearDown() { runtime?.close() }

    private fun writeWorld() {
        val file = TestRegions.writeRegion(region, 0, 0, mapOf(
            (0 to 0) to TestRegions.explorerChunk("minecraft:plains", "minecraft:village_plains" to Triple(3, 71, 5), "minecraft:buried_treasure" to Triple(7777, 33, 8888)),
            (8 to 0) to TestRegions.explorerChunk("mypack:crystal_forest", "mypack:sky_tower" to Triple(135, 90, 9)),
            (16 to 0) to TestRegions.explorerChunk("mypack:secret_garden", "minecraft:village_plains" to Triple(260, 72, 1)),
        ))
        Files.setLastModifiedTime(file, FileTime.fromMillis(1_600_000_000_000))
    }

    private fun start(settings: ExplorerSettings): AtlasRuntime {
        runtime?.close()
        val store = VmapStore(Files.createDirectories(temp.resolve("maps")).resolve("world.vmap"), Dimension.OVERWORLD)
        val world = AtlasWorld("world", "World", Dimension.OVERWORLD, listOf(0.5, 64.0, 0.5), temp.resolve("world"), store, false, 120)
        return AtlasRuntime(
            data = temp, version = "test", serverName = "srv", worlds = mapOf("world" to world), threads = 1,
            flushSeconds = 3600, compactRatio = 0.5, capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
            vanilla = null, packs = emptyList(), warn = { warnings += it }, explorerSettings = settings,
        ).also {
            runtime = it
            it.start("127.0.0.1", 0, listOf("https://a.example"), "", null, true)
        }
    }

    private fun AtlasRuntime.indexed() = apply {
        val explorer = assertNotNull(explorer())
        val deadline = System.currentTimeMillis() + 10_000
        while (explorer.scanning || !explorer.status().single().complete) {
            check(System.currentTimeMillis() < deadline) { "index not finished: $warnings" }
            Thread.sleep(10)
        }
    }
    private fun get(path: String, headers: Map<String, String> = emptyMap()) = Probe(runtime!!.localPort).exchange("GET", path, headers)
    private fun HttpResponse<ByteArray>.json(): JsonObject = JsonParser.parseString(text()).asJsonObject
    private fun JsonObject.ids(kind: String) = this[kind].asJsonArray.map { it.asJsonObject["id"].asString }

    @Test
    fun `switched off by default nothing is scanned stored or served`() {
        writeWorld()
        val rt = start(ExplorerSettings(hiddenBiomes = listOf("*")))
        assertNull(rt.explorer())
        for (path in listOf(base, "$base/structures?id=minecraft:village_plains", "$base/biomes?id=minecraft:plains")) {
            assertEquals(404, get(path).statusCode(), path)
            assertTrue("Accept-Encoding" in get(path).header("vary"))
        }
        assertFalse(Files.exists(temp.resolve("explorer")))
        assertFalse(Files.exists(temp.resolve("explorer-translations.yml")))
        assertFalse("explorer" in get("/api/v1/meta").text())
    }

    @Test
    fun `catalogue lists names origins and counts with filters`() {
        writeWorld()
        start(ExplorerSettings(true)).indexed()
        assertTrue(get("/api/v1/meta").json()["features"].asJsonObject["explorer"].asBoolean)
        val all = get(base)
        assertEquals(200, all.statusCode())
        assertEquals("no-cache", all.header("cache-control"))
        val json = all.json()
        assertTrue(json["complete"].asBoolean)
        assertEquals(listOf("minecraft:buried_treasure", "minecraft:village_plains", "mypack:sky_tower"), json.ids("structures"))
        assertEquals(listOf("minecraft:plains", "mypack:crystal_forest", "mypack:secret_garden"), json.ids("biomes"))
        val village = json["structures"].asJsonArray[1].asJsonObject
        assertEquals(listOf("id", "name", "source", "count"), village.keySet().toList())
        assertEquals("vanilla" to 2, village["source"].asString to village["count"].asInt)
        assertEquals("datapack", json["structures"].asJsonArray[2].asJsonObject["source"].asString)
        assertEquals("Sky Tower", json["structures"].asJsonArray[2].asJsonObject["name"].asString)

        get("$base?source=datapack").json().let {
            assertEquals(listOf("mypack:sky_tower"), it.ids("structures"))
            assertEquals(listOf("mypack:crystal_forest", "mypack:secret_garden"), it.ids("biomes"))
        }
        get("$base?source=vanilla&kind=biomes").json().let {
            assertEquals(emptyList(), it.ids("structures"))
            assertEquals(listOf("minecraft:plains"), it.ids("biomes"))
        }
        assertEquals(listOf("minecraft:village_plains"), get("$base?source=all&q=VILLAGE").json().ids("structures"))
        assertEquals(listOf("minecraft:buried_treasure"), get("$base?q=%E5%AE%9D%E8%97%8F").json().ids("structures"), "display names are searched")
    }

    @Test
    fun `positions are sorted limited and validated`() {
        writeWorld()
        start(ExplorerSettings(true)).indexed()
        val path = "$base/structures?id=minecraft:village_plains"
        get(path).json().let {
            assertEquals("[[3,71,5],[260,72,1]]", it["points"].toString())
            assertEquals(2, it["total"].asInt)
            assertFalse(it["truncated"].asBoolean)
        }
        get("$path&x=250&limit=1").json().let {
            assertEquals("[[260,72,1]]", it["points"].toString())
            assertTrue(it["truncated"].asBoolean)
        }
        get("$base/biomes?id=mypack:crystal_forest").json().let {
            assertEquals("[[2,0]]", it["cells"].toString())
            assertEquals(64, it["gridBlocks"].asInt)
        }
        for (bad in listOf("$base?kind=x", "$base?source=x", "$base?q=${"a".repeat(65)}", "$base/structures", "$path&x=1.5", "$path&limit=0", "$path&limit=50001", "$path&z=30000001")) {
            assertEquals(400, get(bad).statusCode(), bad)
        }
        for (missing in listOf("$base/structures?id=minecraft:igloo", "$base/biomes?id=minecraft:village_plains", "$base/x?id=a", "$base/structures/x?id=a", "/api/v1/worlds/nope/explorer")) {
            assertEquals(404, get(missing).statusCode(), missing)
        }
    }

    @Test
    fun `conditional requests gzip and cors follow the other json routes`() {
        writeWorld()
        start(ExplorerSettings(true)).indexed()
        for (path in listOf(base, "$base/structures?id=minecraft:village_plains")) {
            val plain = get(path, mapOf("Origin" to "https://a.example"))
            val etag = plain.header("etag")
            assertEquals("https://a.example", plain.header("access-control-allow-origin"))
            assertTrue("Accept-Encoding" in plain.header("vary"))
            val zipped = get(path, mapOf("Accept-Encoding" to "gzip"))
            assertEquals("gzip" to etag, zipped.header("content-encoding") to zipped.header("etag"))
            assertEquals(plain.text(), String(gunzip(zipped.body())))
            assertEquals(304, get(path, mapOf("If-None-Match" to etag)).statusCode())
            val pinned = get("$path${if ('?' in path) '&' else '?'}v=${etag.trim('"')}")
            assertEquals("no-cache", pinned.header("cache-control"), "hidden ids must not live on in shared caches")
            assertEquals(0, Probe(runtime!!.localPort).exchange("HEAD", path).body().size)
        }
    }

    @Test
    fun `hidden ids and their positions never leave the server`() {
        writeWorld()
        start(ExplorerSettings(true)).indexed()
        val visible = get(base)
        val rt = start(ExplorerSettings(true, hiddenStructures = listOf("*treasure", "mypack:*"), forceIncludeStructures = listOf("mypack:sky_tower"),
            hiddenBiomes = listOf("mypack:secret*"))).indexed()
        val answers = listOf(base, "$base?q=treasure", "$base?q=secret", "$base?kind=structures&source=vanilla", "$base?kind=biomes&source=datapack",
            "$base/structures?id=minecraft:village_plains&limit=50000", "$base/structures?id=mypack:sky_tower", "$base/biomes?id=minecraft:plains",
            "$base/structures?id=minecraft:buried_treasure", "$base/structures?id=MINECRAFT:BURIED_TREASURE", "$base/biomes?id=mypack:secret_garden",
            "/api/v1/meta", "/api/v1/status", "/api/v1/worlds/world/marker-sets", "/api/v1/worlds/world/markers").associateWith { get(it) }
        for ((path, res) in answers) for (secret in listOf("treasure", "宝藏", "7777", "8888", "secret", "Secret", "[4,0]")) {
            assertFalse(secret in res.text(), "$secret leaked by $path: ${res.text()}")
        }
        val unknown = get("$base/structures?id=minecraft:never_existed")
        for (path in listOf("$base/structures?id=minecraft:buried_treasure", "$base/biomes?id=mypack:secret_garden")) {
            assertEquals(404, answers.getValue(path).statusCode())
            assertEquals(unknown.text(), answers.getValue(path).text(), "hidden and unknown ids look the same")
        }
        assertEquals(listOf("minecraft:village_plains", "mypack:sky_tower"), answers.getValue(base).json().ids("structures"), "forced id stays")
        assertNotEquals(visible.header("etag"), answers.getValue(base).header("etag"))
        assertEquals(200, get(base, mapOf("If-None-Match" to visible.header("etag"))).statusCode(), "a page cached before hiding is refreshed")
        assertEquals(3, rt.explorer()!!.status().single().totals!!.structureTypes, "administrators still see the real totals")
    }

    @Test
    fun `existing map is indexed in the background and follows world changes`() {
        writeWorld()
        val explorer = start(ExplorerSettings(true)).indexed().explorer()!!
        val before = get(base)
        TestRegions.writeRegion(region, 1, 0, mapOf((32 to 0) to TestRegions.explorerChunk("minecraft:desert")))
        Files.setLastModifiedTime(region.resolve("r.1.0.mca"), FileTime.fromMillis(1_600_000_100_000))
        assertTrue(explorer.scan(listOf("world")))
        runtime!!.indexed()
        val after = get(base, mapOf("If-None-Match" to before.header("etag")))
        assertEquals(200, after.statusCode())
        assertTrue("minecraft:desert" in after.json().ids("biomes"))
        assertFalse(explorer.stop(), "nothing is running")
        assertFalse(explorer.paused)
    }

    @Test
    fun `another world behind the same id never shows the old positions`() {
        writeWorld()
        start(ExplorerSettings(true)).indexed()
        assertEquals(200, get(base).statusCode())
        Files.move(temp.resolve("world"), temp.resolve("old"))
        Files.createDirectories(temp.resolve("world/DIM-1/region"))
        runtime!!.close()
        val store = VmapStore(temp.resolve("maps/world.vmap"), Dimension.NETHER)
        val world = AtlasWorld("world", "World", Dimension.NETHER, listOf(0.5, 64.0, 0.5), temp.resolve("world"), store, false, 120)
        ExplorerService(mapOf("world" to world), temp.resolve("explorer"), ExplorerSettings(true), ExplorerLabels(emptyMap()), {}).use { s ->
            assertNull(s.world("world"))
            s.start()
            Thread.sleep(200)
            assertNull(s.world("world"), "an empty folder does not make the old data valid")
        }
    }

    @Test
    fun `an unusable index file disables only the search`() {
        Files.createDirectories(temp.resolve("explorer"))
        Files.write(temp.resolve("explorer/world.db"), ByteArray(5000) { 7 })
        val rt = start(ExplorerSettings(true))
        assertEquals(404, get(base).statusCode())
        assertEquals(200, get("/api/v1/meta").statusCode())
        assertNull(rt.explorer()!!.status().single().totals)
        assertTrue(warnings.any { "explorer/world.db" in it }, warnings.toString())
    }
}
