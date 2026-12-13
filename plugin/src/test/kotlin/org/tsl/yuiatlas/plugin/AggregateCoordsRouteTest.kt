package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import java.net.URI
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.ByteBuffer
import java.nio.ByteOrder.LITTLE_ENDIAN
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * 分片世界级 `/coords` 聚合：小世界走内存 + 缓存，大世界（测试里把阈值调到 0）按请求写临时文件再流式发出。
 * 覆盖两条路径字节一致、gzip/HEAD 长度、构建中途分片换代重试、持续换代 503、大聚合闸门 503、异常与关闭后的临时文件清理。
 */
class AggregateCoordsRouteTest {
    @TempDir lateinit var temp: Path
    private val servers = ArrayList<AtlasHttpServer>()

    @AfterEach fun tearDown() {
        servers.forEach { it.close() }
    }

    private val coordsUrl = "/api/v1/worlds/world/coords"
    private val gz = mapOf("Accept-Encoding" to "gzip")

    private class Api(private val store: WorldMapStore) : AtlasApi {
        override fun meta() = "{}"
        override fun status() = "{}"
        override fun players() = "[]"
        override fun snapshot() = "{}"
        override fun markers(world: String): String? = null
        override fun map(world: String): WorldMapStore? = if (world == "world") store else null
        override fun baked() = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
    }

    private val spool: Path by lazy { Files.createDirectories(temp.resolve("spool")) }
    private fun spooled(): Int = Files.list(spool).use { it.count().toInt() }

    /** [large] 时所有世界级聚合都走临时文件路径（含分片列落盘） */
    private fun serve(store: WorldMapStore, large: Boolean): Pair<AtlasHttpServer, Probe> {
        val s = AtlasHttpServer("127.0.0.1", 0, emptyList(), "", null, Api(store), loader = AtlasHttpServer::class.java.classLoader)
        if (large) {
            s.worlds.aggregateMemoryBytes = 0
            s.worlds.columnMemoryBytes = 0
        }
        s.worlds.spoolDir = spool
        servers += s
        s.start()
        return s to Probe(s.localPort)
    }

    private val stone: SuperChunkData by lazy {
        val folder = temp.resolve("src")
        TestRegions.writeFlat(folder.resolve("region"), (0 until 8).flatMap { x -> (0 until 8).map { z -> x to z } })
        WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0).superChunks.first()
    }

    private fun sc(x: Int, z: Int) = stone.copy(scX = x, scZ = z)

    private val initial by lazy {
        listOf(
            sc(0, 0), sc(0, 5), sc(1, 1), sc(3, SHARD_SPAN * 3), sc(-1, -1), sc(-1, SHARD_SPAN),
            sc(SHARD_SPAN, 0), sc(SHARD_SPAN * 2 + 3, -SHARD_SPAN - 1),
        )
    }

    private fun newStore(name: String = "world"): ShardedVmapStore =
        ShardedVmapStore(temp.resolve(name), Dimension.OVERWORLD).also { it.putAll(initial, 1L) }

    private fun sorted(cs: List<SuperChunkData>) = cs.map { it.scX to it.scZ }.distinct().sortedWith(compareBy({ it.first }, { it.second }))

    private fun ycr1(body: ByteArray): List<Pair<Int, Int>> {
        val b = ByteBuffer.wrap(body).order(LITTLE_ENDIAN)
        assertEquals(HttpShards.YCR1_MAGIC, b.int)
        val n = b.int
        assertEquals(8L + 8L * n, body.size.toLong(), "YCR1 length")
        var x = 0
        var z = 0
        return List(n) {
            x += b.int
            z += b.int
            x to z
        }
    }

    private fun ok(r: HttpResponse<ByteArray>, what: String): HttpResponse<ByteArray> {
        assertEquals(200, r.statusCode(), what)
        return r
    }

    private fun worldTag(p: Probe) = ok(p.exchange("HEAD", "/api/v1/worlds/world/map.vmap"), "HEAD map.vmap").header("etag")

    private fun awaitNoSpool() {
        val deadline = System.nanoTime() + 5_000_000_000
        while (spooled() != 0 && System.nanoTime() < deadline) Thread.sleep(10)
        assertEquals(0, spooled(), "temp files left behind")
    }

    @Test fun `disk path matches the memory path for identity gzip and HEAD and leaves nothing behind`() {
        val store = newStore()
        val (_, small) = serve(store, large = false)
        val (big, p) = serve(store, large = true)
        val maxFiles = AtomicInteger()
        big.worlds.beforeAggregateShard = { maxFiles.accumulateAndGet(spooled(), ::maxOf) }

        val ref = ok(small.exchange("GET", coordsUrl), "memory identity")
        val refGz = ok(small.exchange("GET", coordsUrl, gz), "memory gzip")
        assertEquals(sorted(initial), ycr1(ref.body()))

        val plain = ok(p.exchange("GET", coordsUrl), "disk identity")
        assertEquals(2, maxFiles.get(), "output file plus one column spill file while building")
        assertContentEquals(ref.body(), plain.body())
        assertEquals(ref.header("etag"), plain.header("etag"))
        assertEquals(worldTag(p), plain.header("etag"))
        assertNotEquals("gzip", plain.header("content-encoding"))
        assertTrue(plain.header("vary").contains("Accept-Encoding", ignoreCase = true))

        val zipped = ok(p.exchange("GET", coordsUrl, gz), "disk gzip")
        assertEquals("gzip", zipped.header("content-encoding"))
        assertContentEquals(ref.body(), gunzip(zipped.body()))
        assertContentEquals(refGz.body(), zipped.body(), "same gzip bytes as the cached small path")

        val head = ok(p.exchange("HEAD", coordsUrl), "disk HEAD")
        assertEquals(0, head.body().size)
        assertEquals(plain.body().size.toString(), head.header("content-length"))
        val headGz = ok(p.exchange("HEAD", coordsUrl, gz), "disk HEAD gzip")
        assertEquals(0, headGz.body().size)
        assertEquals("gzip", headGz.header("content-encoding"))
        assertEquals(zipped.body().size.toString(), headGz.header("content-length"))

        val tag = plain.header("etag")
        assertEquals(304, p.exchange("GET", coordsUrl, mapOf("If-None-Match" to tag)).statusCode())
        assertEquals(412, p.exchange("GET", coordsUrl, mapOf("If-Match" to "\"stale\"")).statusCode())
        assertEquals(0, big.worlds.derivedCacheEntries, "large aggregates are never cached")
        assertEquals(0, spooled())
    }

    @Test fun `shard replaced mid build retries on a fresh view in both paths`() {
        for (large in listOf(false, true)) {
            val store = newStore("world-$large")
            val (server, p) = serve(store, large)
            val before = worldTag(p)
            val added = sc(SHARD_SPAN + 1, 2)
            val fired = AtomicBoolean()
            server.worlds.beforeAggregateShard = { if (fired.compareAndSet(false, true)) store.putAll(listOf(added), 2L) }

            val r = ok(p.exchange("GET", coordsUrl), "large=$large")
            val after = worldTag(p)
            assertNotEquals(before, after, "large=$large")
            assertEquals(after, r.header("etag"), "served the fresh view, large=$large")
            assertEquals(sorted(initial + added), ycr1(r.body()), "large=$large")
            assertEquals(412, p.exchange("GET", coordsUrl, mapOf("If-Match" to before)).statusCode())
            assertEquals(0, spooled(), "large=$large")

            // 请求之间换代：旧缓存不会被当成新代
            server.worlds.beforeAggregateShard = null
            val later = sc(-SHARD_SPAN * 4, 9)
            store.putAll(listOf(later), 3L)
            val r2 = ok(p.exchange("GET", coordsUrl, gz), "after update large=$large")
            assertEquals(worldTag(p), r2.header("etag"))
            assertEquals(sorted(initial + added + later), ycr1(gunzip(r2.body())), "large=$large")
            server.close()
        }
    }

    @Test fun `shards that never settle give 503 Retry-After without leftovers`() {
        val store = newStore()
        val (server, p) = serve(store, large = true)
        val n = AtomicInteger()
        server.worlds.beforeAggregateShard = { store.putAll(listOf(sc(SHARD_SPAN + 1 + n.getAndIncrement() % 60, 4)), 2L) }
        val r = p.exchange("GET", coordsUrl)
        assertEquals(503, r.statusCode())
        assertEquals("1", r.header("retry-after"))
        assertTrue("no-store" in r.header("cache-control"))
        assertEquals(0, spooled())
        assertEquals(1, server.worlds.largeAggregateGate.availablePermits())
    }

    @Test fun `busy gate rejects only large aggregates that need building`() {
        val store = newStore()
        val (server, p) = serve(store, large = true)
        val (smallServer, small) = serve(store, large = false)
        val length = ok(small.exchange("GET", coordsUrl), "small").body().size
        server.worlds.largeAggregateGate.acquire()
        smallServer.worlds.largeAggregateGate.acquire()
        try {
            for (h in listOf(emptyMap<String, String>(), gz)) {
                val busy = p.exchange("GET", coordsUrl, h)
                assertEquals(503, busy.statusCode(), "GET $h")
                assertEquals("5", busy.header("retry-after"))
                assertTrue("no-store" in busy.header("cache-control"))
            }
            assertEquals(503, p.exchange("HEAD", coordsUrl, gz).statusCode(), "HEAD gzip needs the real length")
            val head = ok(p.exchange("HEAD", coordsUrl), "HEAD identity is computed from metadata")
            assertEquals(length.toString(), head.header("content-length"))
            ok(p.exchange("GET", "$coordsUrl?sx=0&sz=0"), "per-shard coords are not gated")
            ok(small.exchange("GET", coordsUrl), "small aggregates are not gated")
        } finally {
            server.worlds.largeAggregateGate.release()
            smallServer.worlds.largeAggregateGate.release()
        }
        assertEquals(length, ok(p.exchange("GET", coordsUrl), "after release").body().size)
        assertEquals(0, spooled())
    }

    @Test fun `failure while building answers 500 frees the gate and deletes temp files`() {
        val store = newStore()
        val (server, p) = serve(store, large = true)
        val failed = AtomicBoolean()
        server.worlds.beforeAggregateShard = {
            assertTrue(spooled() >= 1, "building on disk")
            if (failed.compareAndSet(false, true)) throw IllegalStateException("disk exploded")
        }
        assertEquals(500, p.exchange("GET", coordsUrl, gz).statusCode())
        assertEquals(0, spooled())
        assertEquals(1, server.worlds.largeAggregateGate.availablePermits())
        assertEquals(sorted(initial), ycr1(gunzip(ok(p.exchange("GET", coordsUrl, gz), "retry").body())))
        assertEquals(0, spooled())
    }

    @Test fun `closing the server mid build still deletes temp files and frees the gate`() {
        val store = newStore()
        val (server, p) = serve(store, large = true)
        val entered = CountDownLatch(1)
        val go = CountDownLatch(1)
        server.worlds.beforeAggregateShard = {
            entered.countDown()
            go.await(10, TimeUnit.SECONDS)
        }
        val req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:${server.localPort}$coordsUrl"))
            .timeout(Duration.ofSeconds(15)).GET().build()
        val pending = p.client.sendAsync(req, HttpResponse.BodyHandlers.ofByteArray())
        assertTrue(entered.await(10, TimeUnit.SECONDS), "aggregate started")
        assertTrue(spooled() >= 1, "temp file exists while building")
        server.close()
        go.countDown()
        awaitNoSpool()
        val deadline = System.nanoTime() + 5_000_000_000
        while (server.worlds.largeAggregateGate.availablePermits() != 1 && System.nanoTime() < deadline) Thread.sleep(10)
        assertEquals(1, server.worlds.largeAggregateGate.availablePermits())
        runCatching { pending.get(10, TimeUnit.SECONDS) }.getOrNull()?.let { assertNotEquals(200, it.statusCode()) }
    }
}
