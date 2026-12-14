package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.VmapStore
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.Socket
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.nio.charset.StandardCharsets.UTF_8
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * C1：活动请求 / 连接线程 / WebSocket 写线程 / 巡检线程的计数与关闭时的有界 drain。
 * - 在途请求在宽限内写完（`Connection: close`），空闲 keep-alive 连接立即断开；
 * - 卡死的处理器不会拖住 close（总时长有上界）；
 * - WebSocket 收到 1001 关闭帧、握手结束后写线程归零；关闭后所有计数归零、巡检停止。
 */
class HttpLifecycleDrainTest {
    private val servers = ArrayList<AtlasHttpServer>()
    private val releaseAll = CountDownLatch(1)

    @AfterTest
    fun cleanup() {
        releaseAll.countDown()
        servers.forEach { it.close() }
    }

    /** `/api/v1/meta` 在 [gate] 打开前阻塞，用来制造在途请求 */
    private class SlowApi(val gate: CountDownLatch, val entered: CountDownLatch?) : AtlasApi {
        override fun meta(): String {
            entered?.countDown()
            gate.await(30, TimeUnit.SECONDS)
            return """{"slow":true}"""
        }
        override fun status() = "{}"
        override fun players() = "[]"
        override fun snapshot() = """{"type":"snapshot"}"""
        override fun markers(world: String): String? = null
        override fun map(world: String): VmapStore? = null
        override fun baked() = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
    }

    private fun server(api: AtlasApi, graceMillis: Long): AtlasHttpServer {
        val s = AtlasHttpServer("127.0.0.1", 0, emptyList(), "", null, api, limits = HttpLimits(closeGraceMillis = graceMillis))
        servers += s
        s.start()
        return s
    }

    @Test
    fun `close drains every in-flight request within grace then releases all threads`() {
        val gate = CountDownLatch(1)
        val n = 8
        val entered = CountDownLatch(n)
        val s = server(SlowApi(gate, entered), graceMillis = 5_000)
        assertTrue(s.reaperRunning)
        val pool = Executors.newFixedThreadPool(n)
        try {
            val responses = (0 until n).map {
                pool.submit<Response> {
                    Socket("127.0.0.1", s.localPort).use { sock ->
                        sock.soTimeout = 15_000
                        writeRequest(sock.getOutputStream(), "GET", "/api/v1/meta", keepAlive = true)
                        readResponse(sock.getInputStream())
                    }
                }
            }
            assertTrue(entered.await(10, TimeUnit.SECONDS))
            assertEquals(n, s.activeRequestCount)
            assertEquals(n, s.workerCount)

            val closer = Thread { s.close() }.apply { start() }
            Thread.sleep(200)
            assertTrue(closer.isAlive, "close waits for in-flight requests")
            assertEquals(n, s.activeRequestCount)
            gate.countDown()
            closer.join(5_000)
            assertFalse(closer.isAlive)

            for (f in responses) {
                val r = f.get(10, TimeUnit.SECONDS)
                assertEquals(200, r.status)
                assertEquals("close", r.headers["connection"], "responses finished during drain close the connection")
                assertEquals("""{"slow":true}""", String(r.body, UTF_8))
            }
        } finally {
            gate.countDown()
            pool.shutdownNow()
        }
        assertEquals(0, s.activeRequestCount)
        assertEquals(0, s.workerCount)
        assertEquals(0, s.wsWriterCount)
        assertFalse(s.reaperRunning)
        assertEquals(0, s.worlds.derivedCacheEntries)
    }

    @Test
    fun `a hung handler cannot stall close beyond its bound`() {
        val entered = CountDownLatch(1)
        val grace = 200L
        val s = server(SlowApi(releaseAll, entered), graceMillis = grace)
        val sock = Socket("127.0.0.1", s.localPort)
        sock.use {
            sock.soTimeout = 10_000
            writeRequest(sock.getOutputStream(), "GET", "/api/v1/meta", keepAlive = true)
            assertTrue(entered.await(10, TimeUnit.SECONDS))
            assertEquals(1, s.activeRequestCount)

            val started = System.nanoTime()
            s.close()
            val tookMs = (System.nanoTime() - started) / 1_000_000
            // drain ≤ grace，之后线程等待与巡检/accept 回收各 ≤ max(grace, 100ms)
            assertTrue(tookMs < grace + 3 * maxOf(grace, 100L) + 1_000, "close took ${tookMs}ms")
            assertTrue(tookMs >= grace - 20, "close honoured the drain grace: ${tookMs}ms")
            assertFalse(s.reaperRunning)
            assertConnectionClosed(sock.getInputStream())
        }
        // 卡住的处理器放行后，线程与计数如数归零
        releaseAll.countDown()
        awaitZero("active requests") { s.activeRequestCount }
        awaitZero("workers") { s.workerCount }
    }

    @Test
    fun `idle keep-alive connections are closed at once instead of waiting for grace`() {
        val s = server(SlowApi(CountDownLatch(0), null), graceMillis = 5_000)
        val sockets = (0 until 4).map { Socket("127.0.0.1", s.localPort).apply { soTimeout = 10_000 } }
        try {
            for (sock in sockets) {
                writeRequest(sock.getOutputStream(), "GET", "/api/v1/players", keepAlive = true)
                val r = readResponse(sock.getInputStream())
                assertEquals(200, r.status)
                assertEquals("keep-alive", r.headers["connection"])
            }
            awaitZero("active requests") { s.activeRequestCount }
            assertEquals(4, s.workerCount, "idle keep-alive connections keep their worker")

            val started = System.nanoTime()
            s.close()
            val tookMs = (System.nanoTime() - started) / 1_000_000
            assertTrue(tookMs < 2_000, "no in-flight work → no grace wait, took ${tookMs}ms")
            for (sock in sockets) assertConnectionClosed(sock.getInputStream())
            assertEquals(0, s.workerCount)
            assertEquals(0, s.activeRequestCount)
        } finally {
            sockets.forEach { it.close() }
        }
    }

    @Test
    fun `websocket close handshake is drained and writer threads are counted`() {
        val s = server(SlowApi(CountDownLatch(0), null), graceMillis = 3_000)
        val sockets = (0 until 3).map { openWebSocket(s.localPort) }
        try {
            for (ws in sockets) assertEquals(WebSocketCodec.OP_TEXT, readServerFrame(ws.getInputStream()).first)
            awaitValue("ws writers", 3) { s.wsWriterCount }
            assertEquals(3, s.wsCount)
            assertEquals(3, s.workerCount)
            assertEquals(0, s.activeRequestCount, "an upgraded connection is no longer an active HTTP request")

            val closer = Thread { s.close() }.apply { start() }
            for (ws in sockets) {
                val (op, payload) = readServerFrame(ws.getInputStream())
                assertEquals(WebSocketCodec.OP_CLOSE, op)
                assertEquals(1001, WebSocketCodec.closeCodeOf(payload))
                writeClientClose(ws.getOutputStream())
            }
            closer.join(5_000)
            assertFalse(closer.isAlive)
            assertEquals(0, s.wsCount)
            assertEquals(0, s.wsWriterCount)
            assertEquals(0, s.workerCount)
            assertFalse(s.reaperRunning)
        } finally {
            sockets.forEach { it.close() }
        }
    }

    @Test
    fun `broadcast serializes once for all peers and skips empty audiences`() {
        val s = server(SlowApi(CountDownLatch(0), null), graceMillis = 500)
        var calls = 0
        fun push() = s.broadcastJson { """{"type":"players","seq":${++calls}}""" }
        push()
        assertEquals(0, calls)
        val sockets = List(3) { openWebSocket(s.localPort) }
        try {
            for (ws in sockets) readServerFrame(ws.getInputStream()) // initial snapshot
            push()
            for (ws in sockets) {
                val (op, payload) = readServerFrame(ws.getInputStream())
                assertEquals(WebSocketCodec.OP_TEXT, op)
                assertEquals("""{"type":"players","seq":1}""", String(payload, UTF_8))
            }
            assertEquals(1, calls)
        } finally {
            sockets.forEach { it.close() }
        }
    }

    @Test
    fun `backpressure drops only the session whose initial snapshot is stuck`() {
        val entered = CountDownLatch(1)
        val api = object : AtlasApi by SlowApi(releaseAll, null) {
            override fun snapshot(): String {
                if (entered.count > 0) {
                    entered.countDown()
                    releaseAll.await(15, TimeUnit.SECONDS)
                }
                return "{}"
            }
        }
        val s = AtlasHttpServer("127.0.0.1", 0, emptyList(), "", null, api, limits = HttpLimits(wsMaxQueuedFrames = 1))
        servers += s
        s.start()
        openWebSocket(s.localPort).use { slow ->
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            openWebSocket(s.localPort).use { fast ->
                readServerFrame(fast.getInputStream())
                for (i in 1..3) {
                    s.broadcast("update$i")
                    assertEquals("update$i", String(readServerFrame(fast.getInputStream()).second, UTF_8))
                }
                assertConnectionClosed(slow.getInputStream())
                releaseAll.countDown()
                awaitValue("sessions", 1) { s.wsCount }
            }
        }
    }

    @Test
    fun `forced shutdown releases a session even when its initial snapshot is stalled`() {
        val entered = CountDownLatch(1)
        val api = object : AtlasApi by SlowApi(releaseAll, null) {
            override fun snapshot(): String {
                entered.countDown()
                releaseAll.await(15, TimeUnit.SECONDS)
                return "{}"
            }
        }
        val s = server(api, graceMillis = 100)
        openWebSocket(s.localPort).use { sock ->
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertEquals(1, s.wsCount)
            s.broadcast("queued")
            s.close()
            assertEquals(0, s.wsCount)
            assertEquals(0, s.wsWriterCount)
            assertConnectionClosed(sock.getInputStream())
        }
        releaseAll.countDown()
        awaitZero("workers") { s.workerCount }
        assertEquals(0, s.activeRequestCount)
        assertEquals(0, s.wsWriterCount)
    }

    @Test
    fun `counters return to zero after ordinary traffic`() {
        val s = server(SlowApi(CountDownLatch(0), null), graceMillis = 1_000)
        val p = Probe(s.localPort)
        repeat(20) { assertEquals(200, p.exchange("GET", "/api/v1/meta").statusCode()) }
        awaitZero("active requests") { s.activeRequestCount }
        assertTrue(s.workerCount <= 20)
        s.close()
        assertEquals(0, s.workerCount)
        assertEquals(0, s.activeRequestCount)
    }

    // ------------------------------------------------------------ helpers

    private class Response(val status: Int, val headers: Map<String, String>, val body: ByteArray)

    private fun writeRequest(out: OutputStream, method: String, target: String, keepAlive: Boolean) {
        val req = "$method $target HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: ${if (keepAlive) "keep-alive" else "close"}\r\n\r\n"
        out.write(req.toByteArray(ISO_8859_1))
        out.flush()
    }

    private fun readHead(input: InputStream): Pair<Int, Map<String, String>> {
        val buf = ByteArrayOutputStream()
        var tail = 0
        while (tail != 0x0D0A0D0A) {
            val b = input.read()
            if (b < 0) throw EOFException("response head truncated")
            buf.write(b)
            tail = (tail shl 8) or b
        }
        val lines = buf.toString(ISO_8859_1).trimEnd().split("\r\n")
        val headers = LinkedHashMap<String, String>()
        for (line in lines.drop(1)) {
            val colon = line.indexOf(':')
            headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
        }
        return lines[0].split(' ')[1].toInt() to headers
    }

    /** 按 Content-Length 读一个响应，不依赖 EOF（keep-alive 连接） */
    private fun readResponse(input: InputStream): Response {
        val (status, headers) = readHead(input)
        val length = headers["content-length"]?.toInt() ?: 0
        val body = input.readNBytes(length)
        if (body.size != length) throw EOFException("body truncated")
        return Response(status, headers, body)
    }

    private fun assertConnectionClosed(input: InputStream) {
        try {
            val b = input.read()
            assertEquals(-1, b, "connection should be closed by the server")
        } catch (_: IOException) {
            // reset 也算已断开
        }
    }

    private fun openWebSocket(port: Int): Socket {
        val sock = Socket("127.0.0.1", port)
        sock.soTimeout = 10_000
        val req = "GET /ws/v1/live HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
        sock.getOutputStream().apply { write(req.toByteArray(ISO_8859_1)); flush() }
        val (status, _) = readHead(sock.getInputStream())
        if (status != 101) {
            sock.close()
            fail("expected 101, got $status")
        }
        return sock
    }

    private fun readServerFrame(input: InputStream): Pair<Int, ByteArray> {
        val b0 = input.read()
        val b1 = input.read()
        if (b0 < 0 || b1 < 0) throw EOFException("websocket closed")
        var len = (b1 and 0x7F).toLong()
        if (len == 126L) {
            len = ((input.read() shl 8) or input.read()).toLong()
        } else if (len == 127L) {
            len = 0
            repeat(8) { len = (len shl 8) or input.read().toLong() }
        }
        return (b0 and 0x0F) to input.readNBytes(len.toInt())
    }

    private fun writeClientClose(out: OutputStream) {
        val payload = WebSocketCodec.closePayload(1000, "")
        val mask = byteArrayOf(0x11, 0x22, 0x33, 0x44)
        val frame = ByteArrayOutputStream()
        frame.write(0x80 or WebSocketCodec.OP_CLOSE)
        frame.write(0x80 or payload.size)
        frame.write(mask)
        for (i in payload.indices) frame.write(payload[i].toInt() xor mask[i and 3].toInt())
        try {
            out.write(frame.toByteArray())
            out.flush()
        } catch (_: IOException) {
        }
    }

    private fun awaitZero(what: String, value: () -> Int) = awaitValue(what, 0, value)

    private fun awaitValue(what: String, expected: Int, value: () -> Int) {
        val deadline = System.nanoTime() + 10_000_000_000L
        while (value() != expected) {
            if (System.nanoTime() > deadline) fail("$what stayed at ${value()}, expected $expected")
            Thread.sleep(5)
        }
    }
}
