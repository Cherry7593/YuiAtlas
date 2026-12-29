package org.tsl.yuiatlas.plugin

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.net.URI
import java.net.http.WebSocket
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** CSP, `/meta` UI fields, the players privacy switch and the health monitor over real sockets. */
class WebSettingsRoutesTest {
    @TempDir lateinit var temp: Path
    private var runtime: AtlasRuntime? = null
    private val samples = AtomicInteger()
    private val source = HealthSource { accept ->
        samples.incrementAndGet()
        accept(HealthSample(true, 16, TickStats(20.0, Double.NaN, 0.02), listOf(
            RegionSample("world", TickStats(19.9, 12.4, Double.POSITIVE_INFINITY), 400, 320, 5, longArrayOf(RegionSample.sectionKey(0, 0))),
        )))
    }

    @AfterEach fun tearDown() { runtime?.close() }

    /** Replaces the running generation, like `/yuiatlas reload`. */
    private fun start(ui: WebUi = WebUi(), source: HealthSource? = null,
                      frame: List<String> = AtlasConfig.DEFAULT_FRAME_ANCESTORS): AtlasRuntime {
        runtime?.close()
        val store = VmapStore(Files.createDirectories(temp.resolve("maps")).resolve("world.vmap"), Dimension.OVERWORLD)
        val world = AtlasWorld("world", "World", Dimension.OVERWORLD, listOf(0.5, 64.0, 0.5), temp, store, false, 120)
        return AtlasRuntime(
            data = temp, version = "test", serverName = "srv", worlds = mapOf("world" to world), threads = 1,
            flushSeconds = 3600, compactRatio = 0.5, capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
            vanilla = null, packs = emptyList(), warn = {}, ui = ui, healthSource = source,
        ).also {
            runtime = it
            it.start("127.0.0.1", 0, emptyList(), "", null, true, frame)
        }
    }

    private fun json(text: String): JsonObject = JsonParser.parseString(text).asJsonObject
    private fun AtlasRuntime.get(path: String) = Probe(localPort).exchange("GET", path)
    private fun AtlasRuntime.listen(ear: LiveEar): WebSocket = Probe(localPort).client.newWebSocketBuilder()
        .buildAsync(URI.create("ws://127.0.0.1:$localPort/ws/v1/live"), ear).get(5, TimeUnit.SECONDS)
    private fun player() = LivePlayer("11111111-1111-1111-1111-111111111111", "Steve", "world", 1.5, 64.0, 2.0, 0f, 0f)

    @Test
    fun `every response carries frame-ancestors and a reload applies the new list`() {
        val first = start()
        for (path in listOf("/", "/api/v1/meta", "/api/v1/players", "/api/v1/worlds/world/map.vmap", "/missing", "/api/v1/health")) {
            assertEquals(listOf("frame-ancestors 'self'"), first.get(path).headers().allValues("content-security-policy"), path)
        }
        val second = start(frame = listOf("'self'", "https://www.example.com:8443"))
        assertEquals("frame-ancestors 'self' https://www.example.com:8443", second.get("/").header("content-security-policy"))
        assertEquals("frame-ancestors 'none'", start(frame = listOf("'none'")).get("/").header("content-security-policy"))
    }

    @Test
    fun `meta publishes UI defaults and configured values`() {
        val features = setOf("globalSearch", "themeToggle", "localeToggle", "altitude", "stats", "coordsCopy", "players",
            "markers", "healthMonitor", "healthShowRegions")
        val defaults = json(start().get("/api/v1/meta").text())
        assertEquals(listOf("auto", "light", "", ""), listOf("locale", "theme", "logoUrl", "accentColor").map { defaults[it].asString })
        assertFalse(defaults["healthEnabled"].asBoolean)
        val on = defaults["features"].asJsonObject
        assertEquals(features, on.keySet())
        assertEquals(setOf("altitude", "healthMonitor"), on.keySet().filterNot { on[it].asBoolean }.toSet())

        val ui = WebUi("zh-CN", "dark", "./logo.svg", "#ff8800",
            WebFeatures(globalSearch = false, altitude = true, healthMonitor = true), HealthSettings(5, false))
        val meta = json(start(ui).get("/api/v1/meta").text())
        assertEquals(listOf("zh-CN", "dark", "./logo.svg", "#ff8800"),
            listOf("locale", "theme", "logoUrl", "accentColor").map { meta[it].asString })
        assertTrue(meta["healthEnabled"].asBoolean)
        meta["features"].asJsonObject.let {
            assertFalse(it["globalSearch"].asBoolean)
            assertTrue(it["altitude"].asBoolean && it["healthMonitor"].asBoolean)
            assertFalse(it["healthShowRegions"].asBoolean)
        }
    }

    @Test
    fun `players switch hides positions and counts everywhere`() {
        val rt = start(WebUi(features = WebFeatures(players = false, healthMonitor = true)), source)
        val ear = LiveEar()
        val ws = rt.listen(ear)
        try {
            assertEquals(0, json(ear.awaitType("snapshot"))["players"].asJsonArray.size())
            rt.updatePlayers(listOf(player()))
            rt.updateWorld("world", 18000, raining = true, thundering = false)
            val seen = ear.collectUntil("world_state")
            assertTrue(seen.none { "Steve" in it || "\"type\":\"players\"" in it }, seen.toString())
            assertEquals("[]", rt.get("/api/v1/players").text())
            assertEquals(0, json(rt.get("/api/v1/meta").text())["onlinePlayers"].asInt)
            val health = json(rt.get("/api/v1/health").text())
            assertEquals(0, health["onlinePlayers"].asInt)
            assertTrue(health["regions"].asJsonArray.all { it.asJsonObject["players"].asInt == 0 })
        } finally {
            ws.abort()
        }
    }

    @Test
    fun `health is absent while the monitor is off`() {
        val rt = start(source = source)
        val ear = LiveEar()
        val ws = rt.listen(ear)
        try {
            val res = rt.get("/api/v1/health")
            assertEquals(404, res.statusCode())
            assertEquals("no-store", res.header("cache-control"))
            assertFalse(json(ear.awaitType("snapshot")).has("health"))
            Thread.sleep(200)
            rt.updateWorld("world", 1, raining = false, thundering = false)
            assertEquals(1, ear.collectUntil("world_state").size, "nothing but the weather was pushed")
            assertEquals(0, samples.get(), "the source is never sampled")
        } finally {
            ws.abort()
        }
    }

    @Test
    fun `health answers before the first sample`() {
        val rt = start(WebUi(features = WebFeatures(healthMonitor = true)), HealthSource { })
        val res = rt.get("/api/v1/health")
        assertEquals(200, res.statusCode())
        assertEquals(0L, json(res.text())["sampledAtMs"].asLong)
    }

    @Test
    fun `health is served pushed and stops with its generation`() {
        val ui = WebUi(features = WebFeatures(healthMonitor = true), health = HealthSettings(1, true))
        val rt = start(ui, source)
        rt.updatePlayers(listOf(player()))
        val ear = LiveEar()
        val ws = rt.listen(ear)
        try {
            assertTrue(json(ear.awaitType("snapshot"))["health"].isJsonObject)
            ear.awaitType("server_health") // may have been sampled before the player was published
            val pushed = json(ear.awaitType("server_health"))["health"].asJsonObject
            assertEquals(1, pushed["onlinePlayers"].asInt)
            val res = rt.get("/api/v1/health")
            assertEquals(200, res.statusCode())
            assertEquals("no-store", res.header("cache-control"))
            assertFalse("NaN" in res.text() || "Infinity" in res.text(), res.text())
            val body = json(res.text())
            assertEquals(listOf("folia", "regionCount", "onlinePlayers", "totalChunks", "totalEntities", "maxThreads", "totalUtil",
                "overallPercent", "globalTps", "globalMspt", "minTps", "medianTps", "maxTps", "minMspt", "medianMspt", "maxMspt",
                "sampledAtMs", "regions"), body.keySet().toList())
            assertTrue(body["sampledAtMs"].asLong > 0)
            val region = body["regions"].asJsonArray.single().asJsonObject
            assertEquals(listOf("world", "worldName", "centerX", "centerZ", "minX", "maxX", "minZ", "maxZ", "tps", "mspt",
                "utilisation", "chunks", "players", "entities"), region.keySet().toList())
            assertEquals(1, region["players"].asInt)
        } finally {
            ws.abort()
        }
        val off = start(source = source) // reload with the switch turned off
        val before = samples.get()
        Thread.sleep(1_300)
        assertEquals(before, samples.get(), "the old generation stopped sampling")
        assertEquals(404, off.get("/api/v1/health").statusCode())
    }
}
