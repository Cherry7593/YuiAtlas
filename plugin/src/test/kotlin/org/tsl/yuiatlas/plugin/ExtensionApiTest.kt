package org.tsl.yuiatlas.plugin

import com.google.gson.JsonParser
import org.bukkit.plugin.Plugin
import org.bukkit.plugin.ServicePriority
import org.bukkit.plugin.ServicesManager
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.api.LineMarker
import org.tsl.yuiatlas.api.MarkerSetSpec
import org.tsl.yuiatlas.api.Point2d
import org.tsl.yuiatlas.api.Point3d
import org.tsl.yuiatlas.api.PoiMarker
import org.tsl.yuiatlas.api.ShapeMarker
import org.tsl.yuiatlas.api.YuiAtlasApi
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.lang.reflect.Proxy
import java.net.Socket
import java.net.URI
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** 插件扩展 API：注册表校验与并发、服务注册、`/marker-sets` 与 `/api/v1/ext` 路由、`marker_sets_updated` 推送 */
class ExtensionApiTest {
    @TempDir lateinit var temp: Path
    private var runtime: AtlasRuntime? = null

    @AfterEach fun tearDown() {
        runtime?.close()
        runtime = null
    }

    private fun poi(id: String, x: Double = 1.0, icon: String? = null) = PoiMarker(id, "P $id", "line1\nline2", x, 64.0, 2.0, icon)
    private fun set(id: String, owner: String = "road", sorting: Int = 0, markers: Array<out org.tsl.yuiatlas.api.MapMarker> = emptyArray()) =
        MarkerSetSpec(id, "Set $id", owner, sorting = sorting, markers = markers.associateBy { it.id })

    // ------------------------------------------------------------ MarkerSetRegistry

    @Test fun `marker sets are validated, encoded, sorted and notify only on change`() {
        val events = ConcurrentLinkedQueue<String>()
        val reg = MarkerSetRegistry { events += it }
        val line = LineMarker("l1", "Road", null, listOf(Point3d(0.0, 64.0, 0.0), Point3d(10.0, 64.0, 5.0)), "#ff8800", alpha = 0.5f)
        val shape = ShapeMarker("s1", "Zone", "<b>not html</b>", listOf(Point2d(0.0, 0.0), Point2d(8.0, 0.0), Point2d(8.0, 8.0)),
            minY = 60.0, maxY = 80.0, lineColor = "rgba(10, 20, 30, 0.5)", fillColor = "#abc", maxDistance = 900.0)
        reg.put("world", "b", set("b", sorting = 1, markers = arrayOf(poi("p1", icon = "data:image/png;base64,iVBORw0KGgo="))))
        reg.put("world", "a", set("a", sorting = 1, markers = arrayOf(line, shape)))
        reg.put("world", "z", set("z", sorting = -5, markers = arrayOf(poi("p2", icon = "/api/v1/ext/road/icons/a.svg"))))
        val body = reg.body("world")
        assertEquals("\"" + HttpEncoding.digestTag(body.bytes) + "\"", body.etag)
        val arr = JsonParser.parseString(String(body.bytes, UTF_8)).asJsonArray
        assertEquals(listOf("z", "a", "b"), arr.map { it.asJsonObject["id"].asString })
        val markers = arr[1].asJsonObject["markers"].asJsonArray.map { it.asJsonObject }
        assertEquals("line", markers[0]["type"].asString)
        assertEquals(2, markers[0]["points"].asJsonArray.size())
        assertTrue(markers[0]["maxDistance"].isJsonNull, "infinite maxDistance is encoded as null")
        assertEquals("shape", markers[1]["type"].asString)
        assertEquals("<b>not html</b>", markers[1]["detail"].asString)
        assertEquals(900.0, markers[1]["maxDistance"].asDouble)
        assertEquals(80.0, markers[1]["maxY"].asDouble)
        assertEquals(listOf("world", "world", "world"), events.toList())

        assertSame(body, reg.body("world"), "body is cached until a change")
        reg.put("world", "a", set("a", sorting = 1, markers = arrayOf(line, shape)))
        assertEquals(3, events.size, "identical content does not notify")
        reg.remove("world", "missing")
        reg.remove("other", "a")
        assertEquals(3, events.size)
        reg.remove("world", "a")
        assertEquals(4, events.size)
        assertTrue(reg.body("world").etag != body.etag)

        reg.put("nether", "n", set("n", owner = "road"))
        reg.put("nether", "k", set("k", owner = "keep"))
        events.clear()
        reg.clearOwner("road")
        assertEquals(setOf("world", "nether"), events.toSet())
        assertEquals(0, reg.size("world"))
        assertEquals(1, reg.size("nether"))
        assertEquals("[]", String(reg.body("world").bytes, UTF_8))
        // 删空后重建的世界不会命中旧缓存
        reg.put("world", "a", set("a"))
        assertEquals(listOf("a"), JsonParser.parseString(String(reg.body("world").bytes, UTF_8)).asJsonArray.map { it.asJsonObject["id"].asString })
    }

    @Test fun `capacity limits throw IllegalStateException`() {
        val reg = MarkerSetRegistry {}
        repeat(MarkerSetRegistry.MAX_SETS_PER_WORLD) { reg.put("world", "s$it", set("s$it")) }
        assertFailsWith<IllegalStateException> { reg.put("world", "one-more", set("one-more")) }
        val many = (0..MarkerSetRegistry.MAX_MARKERS).map { poi("p$it") }.toTypedArray()
        assertFailsWith<IllegalStateException> { reg.put("other", "big", set("big", markers = many)) }
        val pts = List(MarkerSetRegistry.MAX_POINTS + 1) { Point3d(it.toDouble(), 0.0, 0.0) }
        assertFailsWith<IllegalStateException> {
            reg.put("other", "long", set("long", markers = arrayOf(LineMarker("l", "L", null, pts, "#fff"))))
        }
        // 序列化字节预算：合法但巨大的内联图标在拼出整串之前就被拒绝，世界总量也有上限
        val icon = "data:image/png;base64," + "A".repeat(60 * 1024)
        val heavy = (0 until 200).map { poi("h$it", icon = icon) }.toTypedArray()
        assertFailsWith<IllegalStateException> { reg.put("third", "heavy", set("heavy", markers = heavy)) }
        val chunk = (0 until 110).map { poi("c$it", icon = icon) }.toTypedArray()
        repeat(4) { reg.put("fourth", "c$it", set("c$it", markers = chunk)) }
        assertFailsWith<IllegalStateException> { reg.put("fourth", "c4", set("c4", markers = chunk)) }
        reg.remove("fourth", "c0")
        reg.put("fourth", "c4", set("c4", markers = chunk))
        reg.close()
        assertFailsWith<IllegalStateException> { reg.put("world", "s0", set("s0", sorting = 9)) }
        assertEquals(0, reg.size("world"))
    }

    @Test fun `unsafe keys, urls, colors and numbers are rejected without notifying`() {
        val events = ConcurrentLinkedQueue<String>()
        val reg = MarkerSetRegistry { events += it }
        fun bad(block: () -> Unit) = assertFailsWith<IllegalArgumentException> { block() }
        val line = { color: String -> LineMarker("l", "L", null, listOf(Point3d(0.0, 0.0, 0.0), Point3d(1.0, 0.0, 0.0)), color) }
        bad { reg.put("world", "../x", set("../x")) }
        bad { reg.put("world", "a b", set("a b")) }
        bad { reg.put("world", "a", set("b")) }
        bad { reg.put("", "a", set("a")) }
        bad { reg.put("world", "a", set("a", owner = "bad owner")) }
        bad { reg.put("world", "a", MarkerSetSpec("a", "x", markers = mapOf("k" to poi("other")))) }
        bad { reg.put("world", "a", set("a", markers = arrayOf(poi("<script>")))) }
        for (icon in listOf(
            "javascript:alert(1)", "http://evil.example/a.png", "https://evil.example/a.png", "//evil.example/a.png",
            "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml,<svg onload=alert(1)>", "/api/v1/ext/road/../secret",
            "/api/v1/ext/road/.hidden.png", "/api/v1/ext/road//a.png", "/api/v1/ext/../a.png", "/assets/app.js", "<img src=x>",
        )) bad { reg.put("world", "a", set("a", markers = arrayOf(poi("p", icon = icon)))) }
        for (color in listOf("red", "#12", "#12345", "rgb(1,2,3)", "rgba(256,0,0,1)", "rgba(1,2,3,2)", "url(javascript:x)", "#fff;x"))
            bad { reg.put("world", "a", set("a", markers = arrayOf(line(color)))) }
        bad { reg.put("world", "a", set("a", markers = arrayOf(poi("p", x = Double.NaN)))) }
        bad { reg.put("world", "a", set("a", markers = arrayOf(LineMarker("l", "L", null, listOf(Point3d(0.0, 0.0, 0.0)), "#fff")))) }
        bad { reg.put("world", "a", set("a", markers = arrayOf(PoiMarker("p", "P", null, 0.0, 0.0, 0.0, minDistance = 10.0, maxDistance = 5.0)))) }
        bad { reg.put("world", "a", set("a", markers = arrayOf(PoiMarker("p", "bad\u0000label", null, 0.0, 0.0, 0.0)))) }
        bad {
            reg.put("world", "a", set("a", markers = arrayOf(ShapeMarker("s", "S", null, listOf(Point2d(0.0, 0.0), Point2d(1.0, 0.0), Point2d(1.0, 1.0)),
                minY = 10.0, maxY = 5.0, lineColor = "#fff", fillColor = "#000"))))
        }
        assertTrue(events.isEmpty())
        assertEquals("[]", String(reg.body("world").bytes, UTF_8))
        // 允许的安全形态
        reg.put("world", "ok.set:1", set("ok.set:1", markers = arrayOf(line("rgba(0, 0, 0, .5)"), poi("p", icon = "data:image/svg+xml;base64,PHN2Zy8+"))))
        assertEquals(1, reg.size("world"))
    }

    @Test fun `concurrent writers keep the registry consistent`() {
        val events = java.util.concurrent.atomic.AtomicInteger()
        val reg = MarkerSetRegistry { events.incrementAndGet() }
        val pool = Executors.newFixedThreadPool(8)
        val start = CountDownLatch(1)
        try {
            val jobs = (0 until 8).map { t ->
                pool.submit {
                    start.await()
                    repeat(200) { i ->
                        val id = "t$t-${i % 20}"
                        reg.put("world", id, set(id, owner = "o$t", markers = arrayOf(poi("p$i", x = i.toDouble()))))
                        if (i % 3 == 0) reg.remove("world", id)
                        reg.body("world")
                    }
                }
            }
            start.countDown()
            jobs.forEach { it.get(30, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
        val ids = JsonParser.parseString(String(reg.body("world").bytes, UTF_8)).asJsonArray.map { it.asJsonObject["id"].asString }
        assertEquals(reg.size("world"), ids.size)
        assertEquals(ids.toSet().size, ids.size)
        assertTrue(events.get() > 0)
        (0 until 8).forEach { reg.clearOwner("o$it") }
        assertEquals(0, reg.size("world"))
    }

    // ------------------------------------------------------------ WebExtensionRegistry

    @Test fun `web assets reject traversal, unknown types and oversize payloads`() {
        val web = WebExtensionRegistry()
        val js = "console.log(1)".toByteArray()
        fun bad(block: () -> Unit) = assertFailsWith<IllegalArgumentException> { block() }
        for (path in listOf("../a.js", "a/../b.js", ".hidden.js", "a//b.js", "/abs.js", "a\\b.js", "a/./b.js", "", "a b.js", "a/"))
            bad { web.putAsset("road", path, "text/javascript", js) }
        for (ns in listOf("", "..", "a.b", "a/b", "ROAD road")) bad { web.putAsset(ns, "a.js", "text/javascript", js) }
        bad { web.putAsset("road", "a.html", "text/html", js) }
        bad { web.putAsset("road", "a.js", "text/javascript; charset=latin1", js) }
        assertFailsWith<IllegalStateException> { web.putAsset("road", "big.bin", "application/octet-stream", ByteArray(WebExtensionRegistry.MAX_ASSET + 1)) }
        bad { web.addScript("road", "missing.js") }

        web.putAsset("road", "js/main.js", "application/javascript", js)
        web.putAsset("road", "css/main.css", "text/css; charset=UTF-8", "a{}".toByteArray())
        bad { web.addScript("road", "css/main.css") }
        bad { web.addStyle("road", "js/main.js") }
        web.addScript("road", "js/main.js")
        web.addScript("road", "js/main.js")
        web.addStyle("road", "css/main.css")
        web.putAsset("biome", "ui.js", "text/javascript", js)
        web.addScript("biome", "ui.js")
        val manifest = JsonParser.parseString(web.manifest()).asJsonObject
        assertEquals(listOf("/api/v1/ext/road/js/main.js", "/api/v1/ext/biome/ui.js"), manifest["scripts"].asJsonArray.map { it.asString })
        assertEquals(listOf("/api/v1/ext/road/css/main.css"), manifest["styles"].asJsonArray.map { it.asString })
        assertEquals(WebExtensionRegistry.JS, web.asset("road", "js/main.js")!!.contentType)
        assertNull(web.asset("road", "../road/js/main.js"))

        // 同一字节换了类型，ETag 也必须变（304 不带 Content-Type）
        val before = web.asset("road", "js/main.js")!!.etag
        web.putAsset("road", "js/main.js", "text/plain", js)
        assertTrue(before != web.asset("road", "js/main.js")!!.etag)
        assertFalse("/api/v1/ext/road/js/main.js" in web.manifest(), "a non-script asset is no longer listed as a script")
        web.unregister("road")
        assertNull(web.asset("road", "js/main.js"))
        val after = JsonParser.parseString(web.manifest()).asJsonObject
        assertEquals(listOf("/api/v1/ext/biome/ui.js"), after["scripts"].asJsonArray.map { it.asString })
        assertEquals(0, after["styles"].asJsonArray.size())
    }

    // ------------------------------------------------------------ 服务注册

    @Test fun `api is registered as a bukkit service and fully released on disable`() {
        val calls = ArrayList<List<Any?>>()
        val plugin = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(Plugin::class.java)) { self, m, args ->
            when (m.name) { "getName", "toString" -> "YuiAtlas"; "hashCode" -> 1; "equals" -> self === args?.get(0); else -> null }
        } as Plugin
        val services = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(ServicesManager::class.java)) { _, m, args ->
            calls += listOf(m.name) + (args?.toList() ?: emptyList())
            null
        } as ServicesManager
        val api = AtlasExtensions(worlds = { setOf("world") }, url = { "" })
        AtlasServices.register(services, plugin, api)
        assertEquals(listOf("register", YuiAtlasApi::class.java, api, plugin, ServicePriority.Normal), calls.single())
        assertEquals(setOf("world"), api.worldIds())
        assertNull(api.publicUrl())

        var pushed = 0
        api.attach { pushed++ }
        api.putMarkerSet("world", "a", set("a"))
        api.registerWebAsset("road", "a.js", "text/javascript", ByteArray(3))
        api.registerWebScript("road", "a.js")
        assertEquals(1, pushed)

        AtlasServices.unregister(plugin, api) { services }
        assertEquals(listOf("unregisterAll", plugin), calls.last())
        assertTrue(api.worldIds().isEmpty())
        assertEquals(0, api.markerSets.size("world"))
        assertNull(api.web.asset("road", "a.js"))
        assertFailsWith<IllegalStateException> { api.putMarkerSet("world", "b", set("b")) }
        assertFailsWith<IllegalStateException> { api.registerWebAsset("road", "a.js", "text/javascript", ByteArray(3)) }
        api.clearMarkerSetsByOwner("road")
        api.removeMarkerSet("world", "a")
        api.unregisterWebExtension("road")
        assertEquals(1, pushed, "listener released on disable")

        var reads = 0
        val stale = AtlasExtensions({ reads++; setOf("old") }, { reads++; "https://map.example" })
        assertEquals(setOf("old"), stale.worldIds())
        assertEquals("https://map.example", stale.publicUrl())
        assertFailsWith<IllegalStateException> {
            AtlasServices.unregister(plugin, stale) { error("services unavailable") }
        }
        assertTrue(stale.worldIds().isEmpty())
        assertNull(stale.publicUrl())
        assertEquals(2, reads, "stale handles no longer call into the plugin")
        assertFailsWith<IllegalStateException> { stale.putMarkerSet("world", "a", set("a")) }
    }

    // ------------------------------------------------------------ HTTP + WebSocket

    @Test fun `marker-sets and ext routes serve etags, gzip and block traversal`() {
        val ext = AtlasExtensions()
        val rt = startRuntime(ext)
        val http = Probe(rt.localPort)

        val empty = http.exchange("GET", "/api/v1/worlds/world/marker-sets")
        assertEquals(200, empty.statusCode())
        assertEquals("[]", empty.text())
        assertEquals("no-cache", empty.header("Cache-Control"))
        assertEquals(404, http.exchange("GET", "/api/v1/worlds/nope/marker-sets").statusCode())

        ext.putMarkerSet("world", "roads", set("roads", markers = (0 until 200).map { poi("p$it", x = it.toDouble()) }.toTypedArray()))
        val full = http.exchange("GET", "/api/v1/worlds/world/marker-sets")
        val tag = full.header("ETag")
        assertTrue(tag.matches(Regex("\"[0-9a-f]{32}\"")), tag)
        assertEquals("roads", JsonParser.parseString(full.text()).asJsonArray[0].asJsonObject["id"].asString)
        assertEquals(304, http.exchange("GET", "/api/v1/worlds/world/marker-sets", mapOf("If-None-Match" to tag)).statusCode())
        val gz = http.exchange("GET", "/api/v1/worlds/world/marker-sets", mapOf("Accept-Encoding" to "gzip"))
        assertEquals("gzip", gz.header("Content-Encoding"))
        assertEquals(tag, gz.header("ETag"))
        assertTrue("Accept-Encoding" in gz.header("Vary"))
        assertContentEquals(full.body(), gunzip(gz.body()))

        assertEquals("""{"scripts":[],"styles":[]}""", http.exchange("GET", "/api/v1/ext/manifest.json").text())
        val js = "window.loaded = true;".toByteArray()
        ext.registerWebAsset("road", "js/main.js", "text/javascript", js)
        ext.registerWebScript("road", "js/main.js")
        val manifest = http.exchange("GET", "/api/v1/ext/manifest.json")
        assertEquals(200, manifest.statusCode())
        assertTrue(manifest.header("ETag").isNotEmpty())
        assertEquals(listOf("/api/v1/ext/road/js/main.js"),
            JsonParser.parseString(manifest.text()).asJsonObject["scripts"].asJsonArray.map { it.asString })

        val asset = http.exchange("GET", "/api/v1/ext/road/js/main.js")
        assertEquals(200, asset.statusCode())
        assertContentEquals(js, asset.body())
        assertEquals("text/javascript; charset=utf-8", asset.header("Content-Type"))
        assertEquals("nosniff", asset.header("X-Content-Type-Options"))
        assertEquals(304, http.exchange("GET", "/api/v1/ext/road/js/main.js", mapOf("If-None-Match" to asset.header("ETag"))).statusCode())
        assertEquals(404, http.exchange("GET", "/api/v1/ext/road/js/other.js").statusCode())

        for (path in listOf(
            "/api/v1/ext/road/../road/js/main.js", "/api/v1/ext/road/js/%2e%2e/js/main.js", "/api/v1/ext/road/%2e%2e%2fjs/main.js",
            "/api/v1/ext/road//js/main.js", "/api/v1/ext/road/.hidden", "/api/v1/ext/../../etc/passwd", "/api/v1/ext/road/js%5cmain.js",
            "/api/v1/ext/road", "/api/v1/ext/road/", "/api/v1/ext/road/js%2fmain.js", "/api/v1/ext/road/js%2Fmain.js",
        )) assertEquals(404, rawStatus(rt.localPort, path), path)

        ext.unregisterWebExtension("road")
        assertEquals(404, http.exchange("GET", "/api/v1/ext/road/js/main.js").statusCode())
    }

    @Test fun `marker set changes push one debounced marker_sets_updated`() {
        val ext = AtlasExtensions()
        val rt = startRuntime(ext)
        val ear = LiveEar()
        val ws = Probe(rt.localPort).client.newWebSocketBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .buildAsync(URI.create("ws://127.0.0.1:${rt.localPort}/ws/v1/live"), ear)
            .get(5, TimeUnit.SECONDS)
        try {
            ear.awaitType("snapshot")
            repeat(10) { ext.putMarkerSet("world", "s$it", set("s$it")) }
            val msg = JsonParser.parseString(ear.awaitType("marker_sets_updated")).asJsonObject
            assertEquals("world", msg["world"].asString)
            assertFailsWith<IllegalStateException> { ear.awaitType("marker_sets_updated", seconds = 1) }

            ext.clearMarkerSetsByOwner("road")
            ear.awaitType("marker_sets_updated")
            // 未启用的世界只登记、不推送，也不能经 HTTP 读取
            ext.putMarkerSet("unknown", "x", set("x"))
            assertFailsWith<IllegalStateException> { ear.awaitType("marker_sets_updated", seconds = 1) }
        } finally {
            ws.abort()
        }
        // 运行代关闭后解除回调，新运行代接手
        rt.close()
        runtime = null
        var pushed = false
        ext.attach { pushed = true }
        ext.putMarkerSet("world", "after", set("after"))
        assertTrue(pushed)
        assertEquals(1, ext.markerSets.size("world"))
    }

    private fun rawStatus(port: Int, path: String): Int = Socket("127.0.0.1", port).use { s ->
        s.soTimeout = 5_000
        s.getOutputStream().apply {
            write("GET $path HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n".toByteArray(ISO_8859_1))
            flush()
        }
        val line = s.getInputStream().bufferedReader(ISO_8859_1).readLine()
        line.split(' ')[1].toInt()
    }

    private fun startRuntime(ext: AtlasExtensions): AtlasRuntime {
        val store = VmapStore(Files.createDirectories(temp.resolve("maps")).resolve("world.vmap"), Dimension.OVERWORLD)
        val world = AtlasWorld("world", "World", Dimension.OVERWORLD, listOf(0.5, 64.0, 0.5), temp, store, false, 120)
        val rt = AtlasRuntime(
            data = temp, version = "test", serverName = "srv", worlds = mapOf("world" to world), threads = 1,
            flushSeconds = 3600, compactRatio = 0.5, capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
            vanilla = null, packs = emptyList(), warn = {}, extensions = ext,
        )
        runtime = rt
        rt.start("127.0.0.1", 0, emptyList(), "", null, true)
        return rt
    }
}
