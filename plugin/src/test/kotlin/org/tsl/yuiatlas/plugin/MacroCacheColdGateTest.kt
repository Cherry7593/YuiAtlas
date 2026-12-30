package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.net.http.HttpResponse
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Path
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.CRC32
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * C3：小包 `/macro`（≤ 128 KiB）按 `(worldId, shardTag, lod, span, mx, mz)` + 快照 ETag 单飞有界缓存、304 在前零读、
 * 大包仍流式、换代/compact 不混读、YMCR 字节与流式输出完全一致；冷目录构建走独立小并发门限，饱和时有界等待后 503。
 */
class MacroCacheColdGateTest {
    @TempDir lateinit var temp: Path
    private val servers = ArrayList<AtlasHttpServer>()

    @AfterEach fun tearDown() {
        servers.forEach { it.close() }
    }

    /** 任何 `world`/`wN` 名都映射到同一个存储：同一份数据、互相独立的缓存槽 */
    private fun serve(store: VmapStore): Pair<AtlasHttpServer, Probe> {
        val api = object : AtlasApi {
            override fun meta() = "{}"
            override fun status() = "{}"
            override fun players() = "[]"
            override fun snapshot() = "{}"
            override fun markers(world: String): String? = null
            override fun map(world: String): VmapStore? = if (world == "world" || WORLD.matches(world)) store else null
            override fun baked() = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
        }
        val s = AtlasHttpServer("127.0.0.1", 0, emptyList(), "", null, api)
        servers += s
        s.start()
        return s to Probe(s.localPort)
    }

    private fun filledStore(regionChunks: Int = 32, name: String = "world", state: String = TestRegions.STONE): VmapStore {
        val folder = temp.resolve("$name-src")
        val chunks = (0 until regionChunks).flatMap { x -> (0 until regionChunks).map { z -> x to z } }
        TestRegions.writeFlat(folder.resolve("region"), chunks, state)
        val store = VmapStore(temp.resolve("$name.vmap"), Dimension.OVERWORLD)
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 1, scan.sourceStates)
        return store
    }

    private fun macroPath(world: String, lod: Int, mx: Int, mz: Int, span: Int) =
        "/api/v1/worlds/$world/macro?lod=$lod&mx=$mx&mz=$mz&span=$span"

    private fun macro(p: Probe, lod: Int, mx: Int, mz: Int, span: Int, headers: Map<String, String> = emptyMap(), world: String = "world") =
        p.exchange("GET", macroPath(world, lod, mx, mz, span), headers)

    /** 严格校验 YMCR v1：头、记录唯一、每帧 CRC32 与记录一致、无尾随字节；返回记录数 */
    private fun checkYmcr(body: ByteArray, lod: Int, span: Int, mx: Int, mz: Int): Int {
        val b = ByteBuffer.wrap(body).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals("YMCR", String(ByteArray(4).also { b.get(it) }, Charsets.US_ASCII))
        assertEquals(listOf(1, lod, span, 0), List(4) { b.get().toInt() })
        assertEquals(mx, b.int)
        assertEquals(mz, b.int)
        val count = b.short.toInt() and 0xFFFF
        val seen = HashSet<Int>()
        repeat(count) {
            val x = b.get().toInt() and 0xFF
            val z = b.get().toInt() and 0xFF
            assertTrue(x < span && z < span && seen.add(z * span + x))
            val c = b.int
            b.int
            val crc = b.int
            val frame = ByteArray(c).also { b.get(it) }
            assertEquals(crc, CRC32().apply { update(frame) }.value.toInt(), "frame bytes and record header from one snapshot")
        }
        assertEquals(0, b.remaining(), "trailing bytes")
        return count
    }

    private val shapes = listOf(2 to 8, 3 to 8, 4 to 8, 2 to 16, 4 to 16)

    // ------------------------------------------------------------ 小包缓存

    @Test fun `in-place macro packing coalesces only adjacent records including overlapping moves`() {
        val source = ByteArray(2048) { (it * 31).toByte() }
        val q = MacroTiles.Query(2, 0, 0, 16)
        val slices = listOf(300 to 1, 301 to 500, 801 to 2, 810 to 11, 128 to 37, 165 to 3)
        val records = slices.mapIndexed { i, (offset, size) ->
            val crc = CRC32().apply { update(source, offset, size) }.value.toInt()
            MacroTiles.Record(0, i, offset.toLong(), size, size * 2, crc)
        }
        val reads = mutableListOf<Pair<Int, Int>>()
        val actual = MacroTiles.encode(q, records) { at, dst, start, n ->
            reads += at.toInt() to n
            source.copyInto(dst, start, at.toInt(), at.toInt() + n)
        }
        assertEquals(listOf(300 to 503, 810 to 11, 128 to 40), reads)
        val expected = ByteBuffer.allocate(actual.size).order(ByteOrder.LITTLE_ENDIAN)
        expected.put(MacroTiles.header(q, records.size))
        for (r in records) {
            MacroTiles.recordHeader(r, expected)
            expected.put(source, r.offset.toInt(), r.compressedSize)
        }
        assertContentEquals(expected.array(), actual)
    }

    @Test fun `cached small packets are byte-identical to the streamed encoding`() {
        val (server, p) = serve(filledStore())
        val builds = AtomicInteger()
        server.worlds.beforeMacroBuild = { builds.incrementAndGet() }

        server.worlds.macroMemoryBytes = 0 // 先全部走流式
        val streamed = shapes.associateWith { (lod, span) -> macro(p, lod, 0, 0, span) }
        assertEquals(0, server.worlds.macroCacheEntries)
        assertEquals(0, builds.get())

        server.worlds.macroMemoryBytes = MacroTiles.SMALL_RESPONSE
        for ((shape, s) in streamed) {
            val (lod, span) = shape
            assertTrue(s.body().size <= MacroTiles.SMALL_RESPONSE, "fixture packet must be small: ${s.body().size}")
            repeat(3) {
                val r = macro(p, lod, 0, 0, span)
                assertEquals(200, r.statusCode())
                assertEquals(s.header("etag"), r.header("etag"))
                assertEquals("identity", r.header("content-encoding"))
                assertEquals("no-cache, no-transform", r.header("cache-control"))
                assertEquals(r.body().size.toString(), r.header("content-length"))
                assertContentEquals(s.body(), r.body(), "YMCR format unchanged for lod=$lod span=$span")
                assertEquals(64, checkYmcr(r.body(), lod, span, 0, 0))
            }
            val head = p.exchange("HEAD", macroPath("world", lod, 0, 0, span))
            assertEquals(s.body().size.toString(), head.header("content-length"))
            assertEquals(0, head.body().size)
        }
        assertEquals(shapes.size, builds.get(), "one build per (lod, span, mx, mz) slot, then cache hits")
        assertEquals(shapes.size, server.worlds.macroCacheEntries)
        assertTrue(server.worlds.macroCacheBytes >= streamed.values.sumOf { it.body().size.toLong() })

        // 不同世界 id 与不同 mx/mz 是不同的槽
        assertContentEquals(streamed.getValue(2 to 8).body(), macro(p, 2, 0, 0, 8, world = "w1").body())
        assertEquals(18, macro(p, 2, 5, 5, 8).body().size)
        assertEquals(shapes.size + 2, server.worlds.macroCacheEntries)
    }

    @Test fun `concurrent misses on one macro slot build once`() {
        val (server, p) = serve(filledStore())
        assertEquals(200, macro(p, 2, 0, 0, 8).statusCode()) // 预热同一世界的目录，只量化小包构建
        val builds = AtomicInteger()
        server.worlds.beforeMacroBuild = {
            builds.incrementAndGet()
            Thread.sleep(150)
        }
        val n = 16
        val barrier = CyclicBarrier(n)
        val pool = Executors.newFixedThreadPool(n)
        try {
            val bodies = (0 until n).map {
                pool.submit<ByteArray> {
                    barrier.await()
                    val r = macro(p, 3, 0, 0, 16)
                    assertEquals(200, r.statusCode())
                    r.body()
                }
            }.map { it.get(20, TimeUnit.SECONDS) }
            bodies.forEach { assertContentEquals(bodies[0], it) }
            checkYmcr(bodies[0], 3, 16, 0, 0)
        } finally {
            pool.shutdownNow()
        }
        assertEquals(1, builds.get(), "$n concurrent misses → one packet build")
    }

    @Test fun `conditional requests are answered before any index or packet work`() {
        val (server, p) = serve(filledStore(8))
        val coldBuilds = AtomicInteger()
        val packetBuilds = AtomicInteger()
        server.worlds.beforeColdBuild = { coldBuilds.incrementAndGet() }
        server.worlds.beforeMacroBuild = { packetBuilds.incrementAndGet() }
        val etag = p.exchange("HEAD", "/api/v1/worlds/world/map.vmap").header("etag")

        repeat(5) {
            val nm = macro(p, 2, 0, 0, 8, mapOf("If-None-Match" to etag))
            assertEquals(304, nm.statusCode())
            assertEquals(etag, nm.header("etag"))
            assertEquals(0, nm.body().size)
            assertEquals(412, macro(p, 2, 0, 0, 8, mapOf("If-Match" to "\"stale\"")).statusCode())
        }
        assertEquals(0, coldBuilds.get(), "304/412 never read the directory")
        assertEquals(0, packetBuilds.get())
        assertEquals(0, server.worlds.macroCacheEntries)
        assertEquals(0, server.worlds.derivedCacheEntries)

        assertEquals(200, macro(p, 2, 0, 0, 8).statusCode())
        assertEquals(1, coldBuilds.get())
        assertEquals(1, packetBuilds.get())
        assertEquals(304, macro(p, 2, 0, 0, 8, mapOf("If-None-Match" to etag)).statusCode())
        assertEquals(1, packetBuilds.get())
    }

    @Test fun `large packets keep streaming and are never cached`() {
        val (server, p) = serve(filledStore())
        val builds = AtomicInteger()
        server.worlds.beforeMacroBuild = { builds.incrementAndGet() }
        val small = macro(p, 2, 0, 0, 16).body()
        assertEquals(1, server.worlds.macroCacheEntries)

        server.worlds.macroMemoryBytes = 64 // 让同样的数据越过小包上限
        repeat(3) {
            val r = macro(p, 3, 0, 0, 16)
            assertEquals(200, r.statusCode())
            assertEquals(r.body().size.toString(), r.header("content-length"))
            assertEquals(64, checkYmcr(r.body(), 3, 16, 0, 0))
        }
        assertContentEquals(small, macro(p, 2, 0, 0, 16).body(), "an entry cached for this etag stays valid")
        val head = p.exchange("HEAD", macroPath("world", 3, 0, 0, 16))
        assertEquals(200, head.statusCode())
        assertTrue(head.header("content-length").toLong() > 64)
        assertEquals(1, builds.get(), "only the earlier small packet was built into memory")
        assertEquals(1, server.worlds.macroCacheEntries)
    }

    @Test fun `publication and compaction never mix generations in the cached packet`() {
        val store = filledStore(8)
        val (server, p) = serve(store)
        val before = macro(p, 2, 0, 0, 8)
        assertEquals(4, checkYmcr(before.body(), 2, 8, 0, 0))
        assertContentEquals(before.body(), macro(p, 2, 0, 0, 8).body())
        assertEquals(1, server.worlds.macroCacheEntries)

        // 换代：新增超区块 (2, 2) 并改写 (0, 0)
        val folder = temp.resolve("next-src")
        TestRegions.writeFlat(folder.resolve("region"), listOf(0 to 0, 9 to 9), state = "minecraft:dirt")
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 2, scan.sourceStates)
        val published = macro(p, 2, 0, 0, 8)
        assertNotEquals(before.header("etag"), published.header("etag"))
        assertEquals(5, checkYmcr(published.body(), 2, 8, 0, 0))
        assertEquals(412, macro(p, 2, 0, 0, 8, mapOf("If-Match" to before.header("etag"))).statusCode())
        assertEquals(1, server.worlds.macroCacheEntries, "the new generation replaces the slot")

        // compact：帧偏移全部改变、ETag 必变；缓存不能拿旧偏移/旧字节应答
        store.compact()
        val compacted = macro(p, 2, 0, 0, 8)
        assertNotEquals(published.header("etag"), compacted.header("etag"))
        assertEquals(5, checkYmcr(compacted.body(), 2, 8, 0, 0))
        val (cold, probe) = serve(store)
        cold.worlds.macroMemoryBytes = 0
        val streamed = macro(probe, 2, 0, 0, 8)
        assertEquals(0, cold.worlds.macroCacheEntries)
        assertEquals(compacted.header("etag"), streamed.header("etag"))
        assertContentEquals(streamed.body(), compacted.body(), "cached packet equals a fresh read of the same snapshot")
        assertEquals(304, macro(p, 2, 0, 0, 8, mapOf("If-None-Match" to compacted.header("etag"))).statusCode())
    }

    // ------------------------------------------------------------ 冷目录门限

    private fun frame(p: Probe, world: String): HttpResponse<ByteArray> =
        p.exchange("GET", "/api/v1/worlds/$world/frame?lod=0&x=0&z=0")

    @Test fun `cold index builds are bounded by an independent small gate`() {
        val (server, p) = serve(filledStore(8))
        val permits = server.worlds.coldIndexGate.availablePermits()
        assertTrue(permits in 1..4, "small gate: $permits")
        val active = AtomicInteger()
        val peak = AtomicInteger()
        val builds = AtomicInteger()
        server.worlds.beforeColdBuild = {
            builds.incrementAndGet()
            val now = active.incrementAndGet()
            peak.accumulateAndGet(now) { a, b -> maxOf(a, b) }
            Thread.sleep(150)
            active.decrementAndGet()
        }
        val n = 6
        val barrier = CyclicBarrier(n)
        val pool = Executors.newFixedThreadPool(n)
        try {
            val codes = (0 until n).map { i ->
                pool.submit<Int> {
                    barrier.await()
                    frame(p, "w$i").statusCode()
                }
            }.map { it.get(20, TimeUnit.SECONDS) }
            assertEquals(List(n) { 200 }, codes)
        } finally {
            pool.shutdownNow()
        }
        assertEquals(n, builds.get(), "one directory per world slot")
        assertTrue(peak.get() in 1..permits, "peak concurrent cold builds ${peak.get()} > $permits")
        assertEquals(permits, server.worlds.coldIndexGate.availablePermits(), "all permits returned")
        assertEquals(1, server.worlds.largeAggregateGate.availablePermits(), "independent of the large aggregate gate")
    }

    @Test fun `same-slot cold misses share one gated build`() {
        val (server, p) = serve(filledStore(8))
        val builds = AtomicInteger()
        server.worlds.beforeColdBuild = {
            builds.incrementAndGet()
            Thread.sleep(150)
        }
        val n = 8
        val barrier = CyclicBarrier(n)
        val pool = Executors.newFixedThreadPool(n)
        try {
            val codes = (0 until n).map {
                pool.submit<Int> {
                    barrier.await()
                    frame(p, "world").statusCode()
                }
            }.map { it.get(20, TimeUnit.SECONDS) }
            assertEquals(List(n) { 200 }, codes)
        } finally {
            pool.shutdownNow()
        }
        assertEquals(1, builds.get())
    }

    @Test fun `a saturated gate answers 503 after a bounded wait and recovers`() {
        val (server, p) = serve(filledStore(8))
        val permits = server.worlds.coldIndexGate.availablePermits()
        server.worlds.coldIndexWaitMillis = 150
        val release = CountDownLatch(1)
        server.worlds.beforeColdBuild = { slot -> if ("blocked" in slot) release.await(20, TimeUnit.SECONDS) }
        val pool = Executors.newFixedThreadPool(permits)
        try {
            val held: List<Future<Int>> = (0 until permits).map { i -> pool.submit<Int> { frame(p, "wblocked$i").statusCode() } }
            val deadline = System.nanoTime() + 10_000_000_000L
            while (server.worlds.coldIndexGate.availablePermits() > 0 && System.nanoTime() < deadline) Thread.sleep(5)
            assertEquals(0, server.worlds.coldIndexGate.availablePermits())

            val started = System.nanoTime()
            val busy = frame(p, "w7")
            val waitedMs = (System.nanoTime() - started) / 1_000_000
            assertEquals(503, busy.statusCode())
            assertEquals("1", busy.header("retry-after"))
            assertEquals("no-store", busy.header("cache-control"))
            assertTrue(waitedMs in 100..5_000, "bounded wait, took ${waitedMs}ms")
            // 304 不需要目录，门限饱和时照样应答
            val tag = p.exchange("HEAD", "/api/v1/worlds/w7/map.vmap").header("etag")
            assertEquals(304, p.exchange("GET", "/api/v1/worlds/w7/frame?lod=0&x=0&z=0", mapOf("If-None-Match" to tag)).statusCode())

            release.countDown()
            held.forEach { assertEquals(200, it.get(20, TimeUnit.SECONDS)) }
            assertEquals(200, frame(p, "w7").statusCode(), "failed builds are not cached; the retry succeeds")
            assertEquals(permits, server.worlds.coldIndexGate.availablePermits())
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    private companion object {
        val WORLD = Regex("w[a-z]*[0-9]+")
    }
}
