package org.tsl.yuiatlas.plugin

import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.vmap.VMAP_HEADER_SIZE
import org.tsl.yuiatlas.core.vmap.VmapReader
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.WebSocket
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPInputStream
import kotlin.random.Random
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * 真实随机端口上的 HttpClient / JDK WebSocket 验收。
 * WebSocket 文本帧约定为 JSON，且含字符串字段 `type`：
 * snapshot、players、world_state、map_updated、markers_updated。
 */
class AtlasServiceTest {
    @TempDir lateinit var temp: Path

    private val warnings = ArrayList<String>()
    private var runtime: AtlasRuntime? = null
    private lateinit var openedStore: VmapStore
    private val token = "s3cret-token"
    private val version = "9.9.9-test"
    private val serverName = "AtlasSrv"
    private val origin = "https://maps.example"
    private val worldId = "overworld"

    @AfterEach fun tearDown() {
        runtime?.close()
        runtime = null
    }

    @Test fun `static meta players markers baked and status-only token cors redaction`() {
        val rt = startRuntime()
        val http = Probe(rt.localPort)

        val root = http.exchange("GET", "/")
        assertEquals(200, root.statusCode())
        assertTrue(root.header("content-type").contains("text/html"), root.header("content-type"))
        assertTrue(root.text().contains("YuiAtlas"))

        val js = http.exchange("GET", appPath(root.text()))
        assertEquals(200, js.statusCode())
        assertTrue(js.header("content-type").contains("javascript"), js.header("content-type"))
        assertTrue(js.text().contains("api/v1/meta"))
        assertEquals(404, http.exchange("GET", "/assets/../secret.txt").statusCode())
        assertEquals(404, http.exchange("GET", "/plugin.yml").statusCode())

        val meta = http.exchange("GET", "/api/v1/meta")
        assertEquals(200, meta.statusCode())
        assertTrue(version in meta.text() && serverName in meta.text() && worldId in meta.text(), meta.text())
        assertEquals("https://example.org/{uuid}", JsonParser.parseString(meta.text()).asJsonObject.get("avatarUrl").asString)
        assertEquals("TSL 3D 地图", JsonParser.parseString(meta.text()).asJsonObject.get("title").asString)
        assertRedacted(meta)

        assertEquals(200, http.exchange("GET", "/api/v1/players").statusCode())
        rt.updatePlayers(listOf(player()))
        val players = http.exchange("GET", "/api/v1/players")
        assertEquals(200, players.statusCode())
        assertTrue("Steve" in players.text(), players.text())
        assertRedacted(players)

        val added = rt.markerStore.add(worldId, "Spawn Point", 1.0, 64.0, 2.0)
        val markers = http.exchange("GET", "/api/v1/worlds/$worldId/markers")
        assertEquals(200, markers.statusCode())
        assertTrue(added.id in markers.text() && "Spawn Point" in markers.text(), markers.text())
        assertEquals(404, http.exchange("GET", "/api/v1/worlds/missing/markers").statusCode())
        assertRedacted(markers)

        assertEquals(401, http.exchange("GET", "/api/v1/status").statusCode())
        assertEquals(401, http.exchange("GET", "/api/v1/status?token=$token").statusCode())
        assertEquals(401, http.exchange("GET", "/api/v1/status", mapOf("Authorization" to "Bearer wrong")).statusCode())
        val status = http.exchange(
            "GET", "/api/v1/status",
            mapOf("Authorization" to "Bearer $token", "Origin" to origin),
        )
        assertEquals(200, status.statusCode())
        assertEquals(origin, status.header("access-control-allow-origin"))
        assertTrue(worldId in status.text(), status.text())
        assertRedacted(status)
        assertFalse(status.headers().map().values.flatten().any { token in it })

        val evil = http.exchange(
            "GET", "/api/v1/status",
            mapOf("Authorization" to "Bearer $token", "Origin" to "https://evil.example"),
        )
        assertEquals(200, evil.statusCode())
        assertTrue(evil.headers().firstValue("access-control-allow-origin").isEmpty)
        assertRedacted(evil)

        val preflight = http.exchange(
            "OPTIONS", "/api/v1/status",
            mapOf(
                "Origin" to origin,
                "Access-Control-Request-Method" to "GET",
            ),
        )
        assertEquals(204, preflight.statusCode())
        assertEquals(origin, preflight.header("access-control-allow-origin"))
        assertTrue(preflight.header("access-control-allow-methods").contains("GET"))
        val denied = http.exchange(
            "OPTIONS", "/api/v1/status",
            mapOf("Origin" to "https://evil.example", "Access-Control-Request-Method" to "GET"),
        )
        assertEquals(403, denied.statusCode())
        assertRedacted(denied)

        // meta 不需要 token，即使带了错误 Authorization 也不应因此 401
        assertEquals(200, http.exchange("GET", "/api/v1/meta", mapOf("Authorization" to "Bearer wrong")).statusCode())

        val plain = http.exchange("GET", "/api/v1/resources/baked.json")
        assertEquals(200, plain.statusCode())
        assertFalse(plain.header("content-encoding").contains("gzip"))
        assertTrue(plain.text().contains("yuiatlas-baked-v1"), plain.text().take(200))
        val hash = plain.header("etag").trim().removePrefix("W/").trim('"')
        assertTrue(hash.isNotEmpty())

        val gzipped = http.exchange(
            "GET", "/api/v1/resources/baked.json?v=$hash",
            mapOf("Accept-Encoding" to "gzip"),
        )
        assertEquals(200, gzipped.statusCode())
        assertEquals("gzip", gzipped.header("content-encoding"))
        assertTrue(gzipped.header("cache-control").contains("immutable"), gzipped.header("cache-control"))
        assertEquals(plain.body().toList(), gunzip(gzipped.body()).toList())
        assertRedacted(plain)
        assertTrue(warnings.none { token in it || temp.toAbsolutePath().toString() in it })
    }

    @Test fun `vmap head range identity conditions and exact decoder slices`() {
        val rt = startRuntime()
        val http = Probe(rt.localPort)
        val path = "/api/v1/worlds/$worldId/map.vmap"
        assertEquals(404, http.exchange("GET", "/api/v1/worlds/missing/map.vmap").statusCode())

        val head = http.exchange("HEAD", path, mapOf("Accept-Encoding" to "gzip"))
        assertEquals(200, head.statusCode())
        assertTrue(head.body().isEmpty())
        val length = head.header("content-length").toLong()
        assertTrue(length > VMAP_HEADER_SIZE)
        assertEquals("identity", head.header("content-encoding"))
        assertEquals("bytes", head.header("accept-ranges"))
        val etag = head.header("etag")
        assertTrue(etag.startsWith("\"") && etag.endsWith("\""), etag)

        val header = http.exchange("GET", path, mapOf("Range" to "bytes=0-${VMAP_HEADER_SIZE - 1}", "Accept-Encoding" to "gzip"))
        assertEquals(206, header.statusCode())
        assertEquals("identity", header.header("content-encoding"))
        assertEquals(VMAP_HEADER_SIZE, header.body().size)
        assertTrue(header.header("content-range").startsWith("bytes 0-${VMAP_HEADER_SIZE - 1}/"))

        val suffix = http.exchange("GET", path, mapOf("Range" to "bytes=-32", "If-Match" to etag))
        assertEquals(206, suffix.statusCode())
        assertEquals(32, suffix.body().size)
        assertTrue(suffix.header("content-range").startsWith("bytes ${length - 32}-${length - 1}/$length"))

        val open = http.exchange("GET", path, mapOf("Range" to "bytes=${length - 32}-"))
        assertEquals(206, open.statusCode())
        assertContentEquals(suffix.body(), open.body())

        val invalid = http.exchange("GET", path, mapOf("Range" to "bytes=0-1,2-3"))
        assertEquals(416, invalid.statusCode())
        assertEquals("bytes */$length", invalid.header("content-range"))
        val past = http.exchange("GET", path, mapOf("Range" to "bytes=$length-${length + 8}"))
        assertEquals(416, past.statusCode())

        val notModified = http.exchange("GET", path, mapOf("If-None-Match" to etag, "Range" to "bytes=0-15"))
        assertEquals(304, notModified.statusCode())
        assertTrue(notModified.body().isEmpty())
        assertEquals(etag, notModified.header("etag"))

        val store = openedStore
        val localBefore = store.read { it.readDirectory() }
        assertTrue(localBefore.isNotEmpty())
        val key = localBefore.first().key
        val chunk = assertNotNull(store.readSuperChunk(key.scX, key.scZ))
        store.putAll(listOf(chunk), 9)
        assertEquals(etag, http.exchange("HEAD", path).header("etag"), "unchanged frames keep their validators")
        chunk.lods.first().heights[0]++
        store.putAll(listOf(chunk), 10)
        val afterWrite = http.exchange("HEAD", path).header("etag")
        assertTrue(afterWrite != etag)
        assertTrue(rt.pipeline.compactBlocking(worldId))
        assertEquals(412, http.exchange("GET", path, mapOf("If-Match" to afterWrite)).statusCode())

        val stale = http.exchange("GET", path, mapOf("If-Match" to etag, "Range" to "bytes=0-15"))
        assertEquals(412, stale.statusCode())
        val freshHead = http.exchange("HEAD", path)
        val fresh = freshHead.header("etag")
        assertTrue(fresh != etag, "etag did not change after write+compact")
        assertEquals(304, http.exchange("GET", path, mapOf("If-None-Match" to fresh)).statusCode())

        val freshLen = freshHead.header("content-length").toLong()
        val httpReader = VmapReader(freshLen) { offset, size ->
            val res = http.exchange(
                "GET", path,
                mapOf("Range" to "bytes=$offset-${offset + size - 1}", "If-Match" to fresh, "Accept-Encoding" to "gzip"),
            )
            assertEquals(206, res.statusCode(), "range $offset+$size -> ${res.statusCode()} ${res.header("content-range")}")
            assertEquals("identity", res.header("content-encoding"))
            assertEquals(size, res.body().size)
            res.body()
        }
        openedStore.read { local ->
            assertEquals(local.readHeader(), httpReader.readHeader())
            assertEquals(local.readDirectory(), httpReader.readDirectory())
            val picked = httpReader.readDirectory().groupBy { it.key.lodLevel }
            assertEquals((0..4).toSet(), picked.keys)
            val sample = (0..4).map { lod -> picked.getValue(lod).shuffled(Random(390)).first() }
            for (e in sample) {
                assertContentEquals(
                    local.readEntry(e.dataOffset, e.compressedSize),
                    httpReader.readEntry(e.dataOffset, e.compressedSize),
                    "lod ${e.key.lodLevel} ${e.key.scX},${e.key.scZ}",
                )
            }
        }
    }

    @Test fun `websocket snapshot players world markers map ping and close`() {
        val rt = startRuntime()
        assertEquals(0, rt.wsCount)
        val ear = LiveEar()
        val ws = Probe(rt.localPort).client.newWebSocketBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .buildAsync(URI.create("ws://127.0.0.1:${rt.localPort}/ws/v1/live"), ear)
            .get(5, TimeUnit.SECONDS)
        val snap = ear.awaitType("snapshot")
        assertTrue(version in snap && worldId in snap, snap)
        assertEquals(1, rt.wsCount)

        rt.updatePlayers(listOf(player()))
        val players = ear.awaitType("players")
        assertTrue("Steve" in players, players)

        rt.updateWorld(worldId, 18000L, raining = true, thundering = false)
        val weather = ear.awaitType("world_state")
        assertTrue("18000" in weather, weather)
        assertTrue(Regex(""""raining"\s*:\s*true""").containsMatchIn(weather), weather)

        val marker = rt.markerStore.add(worldId, "Base", 3.0, 70.0, 4.0)
        val added = ear.awaitType("markers_updated")
        assertTrue(marker.id in added && "Base" in added, added)
        assertNotNull(rt.markerStore.remove(worldId, marker.id))
        val removed = ear.awaitType("markers_updated")
        assertFalse("Base" in removed, removed)

        assertTrue(rt.pipeline.compactBlocking(worldId))
        val updated = ear.awaitType("map_updated")
        assertTrue(worldId in updated, updated)

        val ping = ByteBuffer.wrap(byteArrayOf(9, 8, 7))
        ws.sendPing(ping).join()
        val pong = ear.pongs.poll(5, TimeUnit.SECONDS)
        assertNotNull(pong)
        assertContentEquals(byteArrayOf(9, 8, 7), pong.array().copyOf(pong.remaining()))

        ws.sendClose(WebSocket.NORMAL_CLOSURE, "bye").join()
        assertEquals(WebSocket.NORMAL_CLOSURE, ear.closed.get(5, TimeUnit.SECONDS))
        val deadline = System.nanoTime() + 5_000_000_000L
        while (rt.wsCount != 0 && System.nanoTime() < deadline) Thread.sleep(20)
        assertEquals(0, rt.wsCount)
    }

    private fun player() = LivePlayer(
        uuid = "11111111-1111-1111-1111-111111111111",
        name = "Steve",
        world = worldId,
        x = 1.5,
        y = 64.0,
        z = -2.25,
        yaw = 90f,
        pitch = 0f,
    )

    private fun assertRedacted(res: HttpResponse<ByteArray>) {
        val text = res.text()
        assertFalse(token in text, text.take(500))
        val abs = temp.toAbsolutePath().normalize().toString()
        assertFalse(abs in text, "leaked data path")
        assertFalse(text.contains(temp.resolve("world").toAbsolutePath().normalize().toString()))
    }

    @Test fun `meta publishes an empty title when web title is not configured`() {
        val rt = startRuntime(title = "")
        val meta = Probe(rt.localPort).exchange("GET", "/api/v1/meta")
        assertEquals(200, meta.statusCode())
        val title = JsonParser.parseString(meta.text()).asJsonObject.get("title")
        assertTrue(title.isJsonPrimitive && title.asJsonPrimitive.isString, meta.text())
        assertEquals("", title.asString)
    }

    private fun startRuntime(title: String = "TSL 3D 地图"): AtlasRuntime {
        val folder = temp.resolve("world")
        val region = folder.resolve("region")
        TestRegions.writeFlat(region, (0..3).flatMap { x -> (0..3).map { z -> x to z } })
        val store = VmapStore(java.nio.file.Files.createDirectories(temp.resolve("maps")).resolve("$worldId.vmap"), Dimension.OVERWORLD)
        openedStore = store
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        assertEquals(1, scan.superChunks.size, scan.errors.joinToString())
        store.putAll(scan.superChunks, 1, scan.sourceStates)
        val world = AtlasWorld(
            id = worldId,
            displayName = "主世界",
            dimension = Dimension.OVERWORLD,
            spawn = listOf(8.5, 64.0, 8.5),
            folder = folder,
            store = store,
            deepCaves = false,
            netherCeilingY = 120,
        )
        val rt = AtlasRuntime(
            data = temp,
            version = version,
            serverName = serverName,
            worlds = mapOf(worldId to world),
            threads = 1,
            flushSeconds = 3600,
            compactRatio = 0.5,
            capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
            vanilla = null,
            packs = emptyList(),
            warn = { warnings += it },
            avatarUrl = "https://example.org/{uuid}",
            title = title,
        )
        rt.start("127.0.0.1", 0, listOf(origin), token, null, true)
        assertTrue(rt.localPort > 0)
        runtime = rt
        return rt
    }
}

internal class Probe(private val port: Int) {
    val client: HttpClient = HttpClient.newBuilder()
        .version(HttpClient.Version.HTTP_1_1)
        .connectTimeout(Duration.ofSeconds(5))
        .followRedirects(HttpClient.Redirect.NEVER)
        .build()

    fun exchange(method: String, path: String, headers: Map<String, String> = emptyMap()): HttpResponse<ByteArray> {
        val b = HttpRequest.newBuilder(URI.create("http://127.0.0.1:$port$path"))
            .timeout(Duration.ofSeconds(15))
            .method(method, HttpRequest.BodyPublishers.noBody())
        headers.forEach { (k, v) -> b.header(k, v) }
        return client.send(b.build(), HttpResponse.BodyHandlers.ofByteArray())
    }
}

internal fun appPath(html: String): String = Regex("""/assets/app-[\w-]+\.js""").find(html)!!.value

internal fun HttpResponse<ByteArray>.header(name: String): String =
    headers().firstValue(name).orElse("")

internal fun HttpResponse<ByteArray>.text(): String = String(body(), UTF_8)

internal fun gunzip(bytes: ByteArray): ByteArray =
    GZIPInputStream(bytes.inputStream()).use { it.readAllBytes() }

internal class LiveEar : WebSocket.Listener {
    private val text = StringBuilder()
    private val messages = LinkedBlockingQueue<String>()
    val pongs = LinkedBlockingQueue<ByteBuffer>()
    val closed = CompletableFuture<Int>()

    override fun onOpen(webSocket: WebSocket) {
        webSocket.request(1)
    }

    override fun onText(webSocket: WebSocket, data: CharSequence, last: Boolean): CompletionStage<*>? {
        text.append(data)
        if (last) {
            messages.add(text.toString())
            text.clear()
        }
        webSocket.request(1)
        return null
    }

    override fun onPong(webSocket: WebSocket, message: ByteBuffer): CompletionStage<*>? {
        val copy = ByteBuffer.allocate(message.remaining())
        copy.put(message).flip()
        pongs.add(copy)
        webSocket.request(1)
        return null
    }

    override fun onClose(webSocket: WebSocket, statusCode: Int, reason: String): CompletionStage<*>? {
        closed.complete(statusCode)
        return null
    }

    fun awaitType(type: String, seconds: Long = 8): String = collectUntil(type, seconds).last()

    /** Every message received up to and including the first one of [type]. */
    fun collectUntil(type: String, seconds: Long = 8): List<String> {
        val seen = ArrayList<String>()
        val deadline = System.nanoTime() + seconds * 1_000_000_000L
        while (System.nanoTime() < deadline) {
            val waitMs = ((deadline - System.nanoTime()) / 1_000_000L).coerceAtLeast(1)
            val msg = messages.poll(waitMs, TimeUnit.MILLISECONDS) ?: continue
            seen += msg
            val parsed = runCatching { JsonParser.parseString(msg).asJsonObject }.getOrNull()
            val got = parsed?.get("type")?.takeIf { it.isJsonPrimitive }?.asString
            if (got == type) return seen
        }
        error("timed out waiting for type=$type")
    }
}
