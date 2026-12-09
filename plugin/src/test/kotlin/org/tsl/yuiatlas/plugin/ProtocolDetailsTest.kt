package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.VmapStore
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLClassLoader
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CyclicBarrier
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * 传输层细节的正向验收：生命周期串行化、同源三元组、静态校验器、HEAD 与 Range、
 * 入站 TEXT 跨分片累积（含 UTF-8 边界切分与穿插 ping）、OPTIONS 预检契约。
 */
class ProtocolDetailsTest {
    private val root: Path = Files.createTempDirectory("protocol-details-test")
    private val classpathRoot: Path = root.resolve("cp").also { cp ->
        Files.createDirectories(cp.resolve("web/assets"))
        Files.writeString(cp.resolve("web/index.html"), "<!doctype html><title>atlas</title>")
        Files.write(cp.resolve("web/assets/app.js"), BUILTIN_JS)
    }
    private val loader = URLClassLoader(arrayOf(classpathRoot.toUri().toURL()), null)
    private val servers = ArrayList<AtlasHttpServer>()

    @AfterTest
    fun cleanup() {
        servers.forEach { it.close() }
        loader.close()
        Files.walk(root).use { s -> s.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) } }
    }

    private fun server(
        cors: List<String> = emptyList(),
        staticDir: Path? = null,
        port: Int = 0,
        start: Boolean = true,
    ): AtlasHttpServer {
        val s = AtlasHttpServer("127.0.0.1", port, cors, "", staticDir, FakeApi, loader = loader)
        servers += s
        if (start) s.start()
        return s
    }

    // ------------------------------------------------------------ 1. 生命周期

    @Test
    fun `bind failure leaves no listener or watchdog and instance stays closed`() {
        ServerSocket().use { blocker ->
            blocker.bind(InetSocketAddress("127.0.0.1", 0))
            val s = server(port = blocker.localPort, start = false)
            assertFailsWith<IOException> { s.start() }
            assertEquals(-1, s.localPort)
            assertFailsWith<IllegalStateException> { s.start() }
            s.close()
        }
        awaitServerThreadsGone()
    }

    @Test
    fun `start then close releases listener and watchdog`() {
        val s = server()
        val port = s.localPort
        assertTrue(port > 0)
        assertEquals(200, get(port, "GET", "/").status)
        s.close()
        s.close()
        assertFailsWith<IOException> { Socket("127.0.0.1", port).close() }
        assertFailsWith<IllegalStateException> { s.start() }
        awaitServerThreadsGone()
    }

    @Test
    fun `concurrent start and close are serialized`() {
        repeat(16) {
            val s = server(start = false)
            val barrier = CyclicBarrier(2)
            val starter = Thread {
                barrier.await()
                try {
                    s.start()
                } catch (_: IllegalStateException) {
                }
            }
            val closer = Thread {
                barrier.await()
                s.close()
            }
            starter.start()
            closer.start()
            starter.join(5_000)
            closer.join(5_000)
            assertFalse(starter.isAlive || closer.isAlive)
            val port = s.localPort
            if (port > 0) assertFailsWith<IOException> { Socket("127.0.0.1", port).close() }
        }
        awaitServerThreadsGone()
    }

    // ------------------------------------------------------------ 2. 同源

    @Test
    fun `same origin requires http scheme host and port triple`() {
        assertTrue(HttpOrigins.isSameHttpOrigin("http://127.0.0.1:8123", "127.0.0.1:8123"))
        assertTrue(HttpOrigins.isSameHttpOrigin("http://Map.Example.com", "map.example.com:80"))
        assertTrue(HttpOrigins.isSameHttpOrigin("http://map.example.com:80", "map.example.com"))
        assertTrue(HttpOrigins.isSameHttpOrigin("http://[::1]:8123", "[::1]:8123"))

        assertFalse(HttpOrigins.isSameHttpOrigin("http://map.example.com:8080", "map.example.com"))
        assertFalse(HttpOrigins.isSameHttpOrigin("http://map.example.com", "other.example.com"))
        // HTTPS 反向代理不再被隐式视为同源，须走 cors 名单
        assertFalse(HttpOrigins.isSameHttpOrigin("https://map.example.com", "map.example.com"))
        assertFalse(HttpOrigins.isSameHttpOrigin("https://map.example.com", "map.example.com:443"))
        assertFalse(HttpOrigins.isSameHttpOrigin("http://map.example.com", null))
        assertFalse(HttpOrigins.isSameHttpOrigin("null", "map.example.com"))
    }

    @Test
    fun `websocket accepts same http origin and cors listed https origin`() {
        val plain = server()
        val p = plain.localPort
        openWebSocket(p, host = "127.0.0.1:$p", origin = "http://127.0.0.1:$p").use { ws ->
            assertEquals(WebSocketCodec.OP_TEXT, readServerFrame(ws.input).opcode)
        }

        val proxied = server(cors = listOf("https://map.example.com"))
        openWebSocket(proxied.localPort, host = "map.example.com", origin = "https://map.example.com").use { ws ->
            assertEquals(WebSocketCodec.OP_TEXT, readServerFrame(ws.input).opcode)
        }
    }

    // ------------------------------------------------------------ 3/4. 静态校验器与 HEAD

    @Test
    fun `builtin asset uses content hash etag and supports range on GET`() {
        val p = server().localPort
        val tag = "\"" + HttpEncoding.digestTag(BUILTIN_JS) + "\""

        val full = get(p, "GET", "/assets/app.js")
        assertEquals(200, full.status)
        assertEquals(tag, full.header("etag"))
        assertEquals("no-cache", full.header("cache-control"))
        assertEquals("bytes", full.header("accept-ranges"))
        assertNull(full.header("last-modified"))
        assertContentEquals(BUILTIN_JS, full.body)

        val part = get(p, "GET", "/assets/app.js", "Range" to "bytes=0-3", "If-Range" to tag)
        assertEquals(206, part.status)
        assertEquals("bytes 0-3/${BUILTIN_JS.size}", part.header("content-range"))
        assertContentEquals(BUILTIN_JS.copyOfRange(0, 4), part.body)

        assertEquals(304, get(p, "GET", "/assets/app.js", "If-None-Match" to tag).status)
    }

    @Test
    fun `HEAD ignores range but keeps if-match and if-none-match`() {
        val p = server().localPort
        val tag = "\"" + HttpEncoding.digestTag(BUILTIN_JS) + "\""

        val head = get(p, "HEAD", "/assets/app.js", "Range" to "bytes=0-3")
        assertEquals(200, head.status)
        assertEquals(BUILTIN_JS.size.toString(), head.header("content-length"))
        assertNull(head.header("content-range"))
        assertEquals(tag, head.header("etag"))
        assertEquals(0, head.body.size)

        val matched = get(p, "HEAD", "/assets/app.js", "Range" to "bytes=0-3", "If-Match" to tag)
        assertEquals(200, matched.status)
        assertNull(matched.header("content-range"))
        assertEquals(0, matched.body.size)

        val stale = get(p, "HEAD", "/assets/app.js", "If-Match" to "\"0000\"")
        assertEquals(412, stale.status)
        assertEquals(0, stale.body.size)

        val notModified = get(p, "HEAD", "/assets/app.js", "Range" to "bytes=0-3", "If-None-Match" to tag)
        assertEquals(304, notModified.status)
        assertEquals(tag, notModified.header("etag"))
        assertEquals(0, notModified.body.size)
    }

    @Test
    fun `override file is served without validators as no-store full stream`() {
        val staticDir = root.resolve("override")
        Files.createDirectories(staticDir.resolve("assets"))
        val content = "console.log('override');\n".repeat(64).toByteArray(UTF_8)
        Files.write(staticDir.resolve("assets/app.js"), content)
        val p = server(staticDir = staticDir).localPort

        val full = get(p, "GET", "/assets/app.js")
        assertEquals(200, full.status)
        assertNull(full.header("etag"))
        assertNull(full.header("last-modified"))
        assertEquals("no-store", full.header("cache-control"))
        assertEquals("none", full.header("accept-ranges"))
        assertEquals(content.size.toString(), full.header("content-length"))
        assertContentEquals(content, full.body)

        val ranged = get(p, "GET", "/assets/app.js", "Range" to "bytes=0-3")
        assertEquals(200, ranged.status)
        assertNull(ranged.header("content-range"))
        assertContentEquals(content, ranged.body)

        assertEquals(200, get(p, "GET", "/assets/app.js", "If-Match" to "*").status)

        val head = get(p, "HEAD", "/assets/app.js")
        assertEquals(200, head.status)
        assertEquals(content.size.toString(), head.header("content-length"))
        assertEquals(0, head.body.size)

        // 覆盖目录缺失的文件回退到内置资源，仍带内容摘要 ETag
        val index = get(p, "GET", "/")
        assertEquals(200, index.status)
        assertNotNull(index.header("etag"))
    }

    // ------------------------------------------------------------ 5. 入站 TEXT 分片

    @Test
    fun `fragmented text split inside utf-8 sequences with interleaved ping stays open`() {
        val p = server().localPort
        openWebSocket(p, host = "127.0.0.1:$p", origin = null).use { ws ->
            val snapshot = readServerFrame(ws.input)
            assertEquals(WebSocketCodec.OP_TEXT, snapshot.opcode)
            assertEquals("""{"type":"snapshot"}""", String(snapshot.payload, UTF_8))

            // "héllo €" = 68 C3 A9 6C 6C 6F 20 E2 82 AC，分别在 é 与 € 的多字节序列中间切开
            val message = "héllo €".toByteArray(UTF_8)
            val cut1 = 2
            val cut2 = message.size - 2
            writeClientFrame(ws.output, fin = false, WebSocketCodec.OP_TEXT, message.copyOfRange(0, cut1))
            writeClientFrame(ws.output, fin = true, WebSocketCodec.OP_PING, "a".toByteArray(UTF_8))
            assertPong(readServerFrame(ws.input), "a")
            writeClientFrame(ws.output, fin = false, WebSocketCodec.OP_CONTINUATION, message.copyOfRange(cut1, cut2))
            writeClientFrame(ws.output, fin = true, WebSocketCodec.OP_CONTINUATION, message.copyOfRange(cut2, message.size))

            // 末片校验通过后会话仍可用
            writeClientFrame(ws.output, fin = true, WebSocketCodec.OP_PING, "b".toByteArray(UTF_8))
            assertPong(readServerFrame(ws.input), "b")

            // 未分片的多字节文本与恰好 4 KiB 上限的分片文本同样接受
            writeClientFrame(ws.output, fin = true, WebSocketCodec.OP_TEXT, "地图✓".toByteArray(UTF_8))
            val big = "é".repeat(2048).toByteArray(UTF_8)
            assertEquals(4096, big.size)
            writeClientFrame(ws.output, fin = false, WebSocketCodec.OP_TEXT, big.copyOfRange(0, 1001))
            writeClientFrame(ws.output, fin = true, WebSocketCodec.OP_CONTINUATION, big.copyOfRange(1001, big.size))
            writeClientFrame(ws.output, fin = true, WebSocketCodec.OP_PING, "c".toByteArray(UTF_8))
            assertPong(readServerFrame(ws.input), "c")

            writeClientFrame(ws.output, fin = true, WebSocketCodec.OP_CLOSE, WebSocketCodec.closePayload(1000, ""))
            val close = readServerFrame(ws.input)
            assertEquals(WebSocketCodec.OP_CLOSE, close.opcode)
            assertEquals(1000, WebSocketCodec.closeCodeOf(close.payload))
        }
    }

    // ------------------------------------------------------------ 6. OPTIONS 契约

    @Test
    fun `preflight advertises methods headers max-age and vary`() {
        val origin = "https://app.example.com"
        val p = server(cors = listOf(origin)).localPort

        val pre = get(
            p, "OPTIONS", "/api/v1/worlds/world/map.vmap",
            "Origin" to origin,
            "Access-Control-Request-Method" to "GET",
            "Access-Control-Request-Headers" to "range, if-match, authorization",
        )
        assertEquals(204, pre.status)
        assertEquals(origin, pre.header("access-control-allow-origin"))
        assertEquals("GET, HEAD, OPTIONS", pre.header("access-control-allow-methods"))
        assertEquals("GET, HEAD, OPTIONS", pre.header("allow"))
        val allowed = tokens(pre.header("access-control-allow-headers"))
        for (h in listOf("authorization", "range", "if-match", "if-none-match", "if-range")) {
            assertTrue(h in allowed, "Access-Control-Allow-Headers missing $h: $allowed")
        }
        assertEquals("600", pre.header("access-control-max-age"))
        val vary = tokens(pre.header("vary"))
        assertTrue(vary.containsAll(listOf("origin", "access-control-request-method", "access-control-request-headers")), "vary=$vary")
        assertNull(pre.header("content-length"))
        assertEquals(0, pre.body.size)

        val actual = get(p, "GET", "/assets/app.js", "Origin" to origin)
        assertEquals(200, actual.status)
        assertEquals(origin, actual.header("access-control-allow-origin"))
        val exposed = tokens(actual.header("access-control-expose-headers"))
        assertTrue(exposed.containsAll(listOf("etag", "content-range", "accept-ranges", "content-length")), "expose=$exposed")
    }

    @Test
    fun `plain OPTIONS returns allow without preflight headers`() {
        val p = server(cors = listOf("https://app.example.com")).localPort
        for (target in listOf("*", "/api/v1/meta")) {
            val r = get(p, "OPTIONS", target)
            assertEquals(204, r.status)
            assertEquals("GET, HEAD, OPTIONS", r.header("allow"))
            assertNull(r.header("access-control-allow-methods"))
            assertNull(r.header("access-control-allow-headers"))
            assertNull(r.header("access-control-allow-origin"))
            assertEquals(0, r.body.size)
        }
    }

    // ------------------------------------------------------------ helpers

    private object FakeApi : AtlasApi {
        override fun meta() = """{"version":"test"}"""
        override fun status() = """{"running":true}"""
        override fun players() = "[]"
        override fun snapshot() = """{"type":"snapshot"}"""
        override fun markers(world: String): String? = if (world == "world") "[]" else null
        override fun map(world: String): VmapStore? = null
        override fun baked() = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
    }

    private class Response(val status: Int, private val headers: Map<String, String>, val body: ByteArray) {
        fun header(name: String): String? = headers[name.lowercase()]
    }

    private class ServerFrame(val opcode: Int, val payload: ByteArray)

    private class Ws(val socket: Socket) : AutoCloseable {
        val input: InputStream = socket.getInputStream()
        val output: OutputStream = socket.getOutputStream()
        override fun close() = socket.close()
    }

    /** 发一个 `Connection: close` 请求并读到 EOF；HEAD/204/304 的 body 必须为空 */
    private fun get(port: Int, method: String, target: String, vararg headers: Pair<String, String>): Response {
        Socket("127.0.0.1", port).use { s ->
            s.soTimeout = 5_000
            val req = buildString {
                append(method).append(' ').append(target).append(" HTTP/1.1\r\n")
                append("Host: 127.0.0.1:").append(port).append("\r\n")
                append("Connection: close\r\n")
                for ((k, v) in headers) append(k).append(": ").append(v).append("\r\n")
                append("\r\n")
            }
            s.getOutputStream().apply { write(req.toByteArray(ISO_8859_1)); flush() }
            val input = s.getInputStream()
            val head = readHead(input)
            return Response(head.status, head.headers, input.readAllBytes())
        }
    }

    private class Head(val status: Int, val headers: Map<String, String>)

    private fun readHead(input: InputStream): Head {
        val buf = ByteArrayOutputStream()
        var tail = 0
        while (tail != 0x0D0A0D0A) {
            val b = input.read()
            if (b < 0) throw EOFException("response head truncated")
            buf.write(b)
            tail = (tail shl 8) or b
        }
        val lines = buf.toString(ISO_8859_1).trimEnd().split("\r\n")
        val status = lines[0].split(' ')[1].toInt()
        val headers = LinkedHashMap<String, String>()
        for (line in lines.drop(1)) {
            val colon = line.indexOf(':')
            headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
        }
        return Head(status, headers)
    }

    private fun openWebSocket(port: Int, host: String, origin: String?): Ws {
        val socket = Socket("127.0.0.1", port)
        socket.soTimeout = 5_000
        val ws = Ws(socket)
        val req = buildString {
            append("GET /ws/v1/live HTTP/1.1\r\n")
            append("Host: ").append(host).append("\r\n")
            append("Upgrade: websocket\r\nConnection: Upgrade\r\n")
            append("Sec-WebSocket-Version: 13\r\n")
            append("Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n")
            if (origin != null) append("Origin: ").append(origin).append("\r\n")
            append("\r\n")
        }
        ws.output.apply { write(req.toByteArray(ISO_8859_1)); flush() }
        val head = readHead(ws.input)
        if (head.status != 101) {
            socket.close()
            fail("expected 101, got ${head.status}")
        }
        assertEquals("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", head.headers["sec-websocket-accept"])
        return ws
    }

    private fun writeClientFrame(out: OutputStream, fin: Boolean, opcode: Int, payload: ByteArray) {
        val mask = byteArrayOf(0x3A, 0x5C, 0x1F, 0x77)
        val frame = ByteArrayOutputStream()
        frame.write((if (fin) 0x80 else 0) or opcode)
        val n = payload.size
        when {
            n < 126 -> frame.write(0x80 or n)
            n <= 0xFFFF -> {
                frame.write(0x80 or 126)
                frame.write(n ushr 8)
                frame.write(n and 0xFF)
            }
            else -> fail("test frames stay below 64 KiB")
        }
        frame.write(mask)
        for (i in payload.indices) frame.write(payload[i].toInt() xor mask[i and 3].toInt())
        out.write(frame.toByteArray())
        out.flush()
    }

    private fun readServerFrame(input: InputStream): ServerFrame {
        val b0 = input.read()
        val b1 = input.read()
        if (b0 < 0 || b1 < 0) throw EOFException("websocket closed")
        assertEquals(0, b1 and 0x80, "server frames must not be masked")
        var len = (b1 and 0x7F).toLong()
        if (len == 126L) {
            len = ((input.read() shl 8) or input.read()).toLong()
        } else if (len == 127L) {
            len = 0
            repeat(8) { len = (len shl 8) or input.read().toLong() }
        }
        val payload = input.readNBytes(len.toInt())
        assertEquals(len.toInt(), payload.size)
        return ServerFrame(b0 and 0x0F, payload)
    }

    private fun assertPong(frame: ServerFrame, expected: String) {
        assertEquals(WebSocketCodec.OP_PONG, frame.opcode)
        assertEquals(expected, String(frame.payload, UTF_8))
    }

    private fun tokens(header: String?): List<String> =
        header.orEmpty().split(',').map { it.trim().lowercase() }.filter { it.isNotEmpty() }

    private fun awaitServerThreadsGone() {
        val deadline = System.nanoTime() + 5_000_000_000L
        while (true) {
            val live = Thread.getAllStackTraces().keys.filter {
                it.isAlive && (it.name == "YuiAtlas-http-reaper" || it.name == "YuiAtlas-http-accept")
            }
            if (live.isEmpty()) return
            if (System.nanoTime() > deadline) fail("leaked server threads: ${live.map { it.name }}")
            Thread.sleep(20)
        }
    }

    private companion object {
        val BUILTIN_JS: ByteArray = "export const atlas = 'builtin';\n".repeat(32).toByteArray(UTF_8)
    }
}
