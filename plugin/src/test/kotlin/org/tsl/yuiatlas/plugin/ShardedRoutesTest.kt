package org.tsl.yuiatlas.plugin

import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VMAP_HEADER_SIZE
import org.tsl.yuiatlas.core.vmap.VmapKey
import org.tsl.yuiatlas.core.vmap.VmapReader
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import java.net.http.HttpResponse
import java.nio.ByteBuffer
import java.nio.ByteOrder.LITTLE_ENDIAN
import java.nio.charset.StandardCharsets.US_ASCII
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.CRC32
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * 分片世界 HTTP 协议黑盒回归（全部走真实 HTTP）。分片世界只有这些路由：
 *  - `/shards` 清单 `{shardSpan, worldEtag, paletteEtag, shards:[{x, z, etag, count}]}`，所有 etag 都是含双引号的强 ETag；
 *  - `/palette`；`/coords?sx=&sz=`（单分片 YCR1）；`/frame?x=&z=&lod=`（超区块坐标）；`/macro?mx=&mz=&lod=&span=`；
 *  - 旧版 `map.vmap`、`/index`、`/coords`（无分片参数，整世界）。没有 `/shard`。
 *
 * 分片级请求可用该分片 ETag 钉住（`If-Match` 头，或 `v=<去引号分片 ETag>&if-match=v`），别的分片更新不让它失效；
 * 世界级 ETag（`map.vmap` 的 ETag）只接受最新一代，旧的一律 412。
 */
class ShardedRoutesTest {
    @TempDir lateinit var temp: Path
    private val servers = ArrayList<AtlasHttpServer>()

    @AfterEach fun tearDown() {
        servers.forEach { it.close() }
    }

    private object Routes {
        const val BASE = "/api/v1/worlds/world"
        const val SHARDS = "$BASE/shards"
        const val PALETTE = "$BASE/palette"
        const val MAP = "$BASE/map.vmap"
        const val COORDS = "$BASE/coords"
        fun coords(sx: Int, sz: Int) = "$BASE/coords?sx=$sx&sz=$sz"
        fun frame(lod: Int, x: Int, z: Int) = "$BASE/frame?x=$x&z=$z&lod=$lod"
        fun macro(lod: Int, mx: Int, mz: Int, span: Int) = "$BASE/macro?mx=$mx&mz=$mz&lod=$lod&span=$span"
    }

    private class Api(private val store: WorldMapStore?) : AtlasApi {
        override fun meta() = "{}"
        override fun status() = "{}"
        override fun players() = "[]"
        override fun snapshot() = "{}"
        override fun markers(world: String): String? = null
        override fun map(world: String): WorldMapStore? = if (world == "world") store else null
        override fun baked() = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
    }

    private fun serve(store: WorldMapStore?): Pair<AtlasHttpServer, Probe> {
        val s = AtlasHttpServer(
            "127.0.0.1", 0, emptyList(), "", null, Api(store),
            loader = AtlasHttpServer::class.java.classLoader,
        )
        servers += s
        s.start()
        return s to Probe(s.localPort)
    }

    private fun newStore() = ShardedVmapStore(temp.resolve("world"), Dimension.OVERWORLD)

    private fun scanned(name: String, state: String?): SuperChunkData {
        val folder = temp.resolve(name)
        val chunks = (0 until 8).flatMap { x -> (0 until 8).map { z -> x to z } }
        if (state == null) TestRegions.writeFlat(folder.resolve("region"), chunks)
        else TestRegions.writeFlat(folder.resolve("region"), chunks, state = state)
        return WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0).superChunks.first()
    }

    /** 真实扫描出的超区块模板，按需平移坐标 */
    private val stone: SuperChunkData by lazy { scanned("src-stone", null) }
    private val dirt: SuperChunkData by lazy { scanned("src-dirt", "minecraft:dirt") }
    private fun sc(x: Int, z: Int) = stone.copy(scX = x, scZ = z)

    // ------------------------------------------------------------ helpers

    private fun get(p: Probe, path: String, headers: Map<String, String> = emptyMap()) = p.exchange("GET", path, headers)
    private fun ifMatch(tag: String) = mapOf("If-Match" to tag)
    private fun unq(tag: String) = tag.removeSurrounding("\"")

    /** 版本 URL：`v=<去引号 ETag>&if-match=v`（v 作为强 If-Match 前置条件） */
    private fun pin(path: String, tag: String) = "$path&v=${unq(tag)}&if-match=v"

    private fun le(b: ByteArray, at: Int) = ByteBuffer.wrap(b, at, 4).order(LITTLE_ENDIAN).int
    private fun crc32Of(b: ByteArray, from: Int = 0, to: Int = b.size) = CRC32().apply { update(b, from, to - from) }.value.toInt()

    private fun strong(tag: String): String {
        assertTrue(tag.length > 2 && tag.startsWith('"') && tag.endsWith('"'), "quoted strong etag expected: <$tag>")
        return tag
    }

    private fun ok(r: HttpResponse<ByteArray>, what: String): HttpResponse<ByteArray> {
        assertEquals(200, r.statusCode(), what)
        return r
    }

    private fun stale(r: HttpResponse<ByteArray>, what: String) {
        assertEquals(412, r.statusCode(), what)
        assertTrue("no-store" in r.header("cache-control"), "412 must be no-store: $what")
    }

    private fun immutable(r: HttpResponse<ByteArray>, what: String) {
        ok(r, what)
        assertTrue("immutable" in r.header("cache-control"), "immutable expected: $what -> ${r.header("cache-control")}")
    }

    private class ShardEntry(val etag: String, val count: Int)
    private class Manifest(val etag: String, val worldEtag: String, val paletteEtag: String, val shardSpan: Int, val shards: Map<Pair<Int, Int>, ShardEntry>)

    private fun manifest(p: Probe): Manifest {
        val r = ok(get(p, Routes.SHARDS), "GET /shards")
        val o = JsonParser.parseString(r.text()).asJsonObject
        val shards = o.getAsJsonArray("shards").map { it.asJsonObject }.associate {
            (it.get("x").asInt to it.get("z").asInt) to ShardEntry(strong(it.get("etag").asString), it.get("count").asInt)
        }
        return Manifest(
            strong(r.header("etag")), strong(o.get("worldEtag").asString), strong(o.get("paletteEtag").asString),
            o.get("shardSpan").asInt, shards,
        )
    }

    /** 当前世界级 ETag（旧客户端从 `map.vmap` 拿到的那个） */
    private fun worldTag(p: Probe): String = strong(ok(p.exchange("HEAD", Routes.MAP), "HEAD map.vmap").header("etag"))

    /** YCR1：`"YCR1" u32 count` + count 组 i32 (dx, dz) 回绕差分 */
    private fun ycr1(body: ByteArray): List<Pair<Int, Int>> {
        assertTrue(body.size >= 8, "YCR1 too short")
        assertEquals("YCR1", String(body, 0, 4, US_ASCII))
        val b = ByteBuffer.wrap(body).order(LITTLE_ENDIAN)
        b.position(4)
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

    /** 单帧 / 大块记录：未压缩长度、CRC32（针对压缩字节）、原 Zstd 帧字节 */
    private class Wire(val uncompressed: Int, val crc: Int, val bytes: ByteArray)

    private fun frameBody(body: ByteArray): Wire {
        assertTrue(body.size > 8, "frame too short")
        val w = Wire(le(body, 0), le(body, 4), body.copyOfRange(8, body.size))
        assertEquals(w.crc, crc32Of(w.bytes), "frame crc")
        return w
    }

    /** 严格 YMCR v1 解码，返回 (绝对 scX, scZ) → 帧 */
    private fun ymcr(body: ByteArray, lod: Int, mx: Int, mz: Int, span: Int): Map<Pair<Int, Int>, Wire> {
        assertEquals("YMCR", String(body, 0, 4, US_ASCII))
        val b = ByteBuffer.wrap(body).order(LITTLE_ENDIAN)
        b.position(4)
        assertEquals(1, b.get().toInt())
        assertEquals(lod, b.get().toInt())
        assertEquals(span, b.get().toInt())
        assertEquals(0, b.get().toInt())
        assertEquals(mx, b.int)
        assertEquals(mz, b.int)
        val n = b.short.toInt() and 0xFFFF
        val out = LinkedHashMap<Pair<Int, Int>, Wire>()
        repeat(n) {
            val lx = b.get().toInt() and 0xFF
            val lz = b.get().toInt() and 0xFF
            assertTrue(lx < span && lz < span, "local coords inside the tile")
            val csize = b.int
            val usize = b.int
            val sum = b.int
            val bytes = ByteArray(csize).also { b.get(it) }
            assertEquals(sum, crc32Of(bytes), "macro record crc")
            assertNull(out.put((mx * span + lx) to (mz * span + lz), Wire(usize, sum, bytes)), "duplicate record")
        }
        assertEquals(0, b.remaining(), "trailing bytes")
        return out
    }

    /** 存储里某帧的原压缩字节（直接读分片快照，作测试真值） */
    private fun storedFrame(store: ShardedVmapStore, lod: Int, x: Int, z: Int): ByteArray =
        requireNotNull(store.shardSnapshot(Math.floorDiv(x, SHARD_SPAN), Math.floorDiv(z, SHARD_SPAN)) { s ->
            val e = requireNotNull(VmapReader(s.length) { o, n -> s.read(o, n) }.find(VmapKey(lod, x, z))) { "no frame $lod/$x/$z" }
            s.read(e.dataOffset, e.compressedSize)
        })

    // ------------------------------------------------------------ /shards + /palette

    @Test fun `shards manifest lists every shard with quoted strong etags and palette matches its etag`() {
        val store = newStore()
        store.putAll(listOf(sc(0, 0), sc(1, 1), sc(-1, -1), sc(SHARD_SPAN, 0)), 1L)
        val (_, p) = serve(store)
        val view = store.view()

        val m = manifest(p)
        assertEquals(64, m.shardSpan)
        assertEquals(m.etag, m.worldEtag, "/shards ETag is the world etag")
        assertEquals(listOf(-1 to -1, 0 to 0, 1 to 0), m.shards.keys.toList())
        val gson = com.google.gson.Gson()
        val expected = gson.toJson(mapOf(
            "shardSpan" to SHARD_SPAN, "worldEtag" to view.etag, "paletteEtag" to view.paletteEtag,
            "shards" to m.shards.keys.map { k ->
                val meta = view.shards.getValue(k)
                mapOf("x" to k.first, "z" to k.second, "etag" to meta.etag, "count" to meta.count)
            },
        ))
        assertEquals(expected, get(p, Routes.SHARDS).text(), "streamed manifest must preserve the v1 JSON bytes")
        assertEquals(2, m.shards.getValue(0 to 0).count)
        assertEquals(4, m.shards.values.sumOf { it.count })
        for ((k, meta) in view.shards) assertEquals(strong(meta.etag), m.shards.getValue(k).etag, "shard $k")
        assertEquals(m.shards.size, m.shards.values.map { it.etag }.toSet().size, "shard etags are distinct")
        assertEquals(304, get(p, Routes.SHARDS, mapOf("If-None-Match" to m.worldEtag)).statusCode())

        val pal = ok(get(p, Routes.PALETTE), "GET /palette")
        assertEquals(m.paletteEtag, pal.header("etag"))
        assertContentEquals(view.paletteFrame, pal.body())
        assertEquals(crc32Of(pal.body(), 8), le(pal.body(), 4), "palette frame header crc")
        ok(get(p, Routes.PALETTE, ifMatch(m.paletteEtag)), "palette If-Match current")
        stale(get(p, Routes.PALETTE, ifMatch("\"old\"")), "palette If-Match stale")
        val head = ok(p.exchange("HEAD", Routes.PALETTE), "HEAD /palette")
        assertEquals(0, head.body().size)
        assertEquals(pal.body().size.toString(), head.header("content-length"))
        assertEquals(404, get(p, "/api/v1/worlds/nowhere/shards").statusCode())
    }

    @Test fun `shards and palette announce X-YuiAtlas-If-Match v on 200 304 412 and HEAD`() {
        val store = newStore()
        store.putAll(listOf(sc(0, 0)), 1L)
        val (_, p) = serve(store)
        val m = manifest(p)
        for ((path, tag) in listOf(Routes.SHARDS to m.worldEtag, Routes.PALETTE to m.paletteEtag)) {
            assertEquals("v", ok(get(p, path), "GET $path").header("x-yuiatlas-if-match"), "200 $path")
            assertEquals("v", ok(p.exchange("HEAD", path), "HEAD $path").header("x-yuiatlas-if-match"), "HEAD $path")
            val nm = get(p, path, mapOf("If-None-Match" to tag))
            assertEquals(304, nm.statusCode())
            assertEquals("v", nm.header("x-yuiatlas-if-match"), "304 $path")
            val st = get(p, path, ifMatch("\"old\""))
            assertEquals(412, st.statusCode())
            assertEquals("v", st.header("x-yuiatlas-if-match"), "412 $path")
            // 宣告后 v=...&if-match=v 作强前置条件：版本不符必 412，相符 200
            assertEquals(200, get(p, "$path?v=${tag.removeSurrounding("\"")}&if-match=v").statusCode())
            assertEquals(412, get(p, "$path?v=old&if-match=v").statusCode())
        }
    }

    // ------------------------------------------------------------ update isolation

    @Test fun `updating shard B keeps shard A pinned coords macro and frame 200 and immutable`() {
        val store = newStore()
        store.putAll(listOf(sc(0, 0), sc(1, 2), sc(SHARD_SPAN, 0)), 1L)
        val (_, p) = serve(store)
        val m0 = manifest(p)
        val w0 = worldTag(p)
        val a = 0 to 0
        val b = 1 to 0
        val a0 = m0.shards.getValue(a).etag
        val b0 = m0.shards.getValue(b).etag
        assertNotEquals(a0, b0)

        val aUrls = listOf(
            Routes.coords(0, 0), Routes.frame(0, 0, 0), Routes.frame(4, 1, 2),
            Routes.macro(2, 0, 0, 8), Routes.macro(3, 0, 0, 16),
        )
        val bUrls = listOf(
            Routes.coords(1, 0), Routes.frame(0, SHARD_SPAN, 0),
            Routes.macro(2, SHARD_SPAN / 8, 0, 8), Routes.macro(4, SHARD_SPAN / 16, 0, 16),
        )
        val before = aUrls.associateWith { ok(get(p, it, ifMatch(a0)), "A before: $it").body() }
        bUrls.forEach { ok(get(p, it, ifMatch(b0)), "B before: $it") }
        val bFrameBefore = get(p, Routes.frame(0, SHARD_SPAN, 0)).body()

        // 只重写 B（换方块 → B 内容、调色板、世界 ETag 都变）
        store.putAll(listOf(dirt.copy(scX = SHARD_SPAN, scZ = 0)), 2L)
        val m1 = manifest(p)
        val w1 = worldTag(p)
        val b1 = m1.shards.getValue(b).etag
        assertEquals(a0, m1.shards.getValue(a).etag, "A untouched")
        assertNotEquals(b0, b1)
        assertNotEquals(m0.worldEtag, m1.worldEtag)
        assertNotEquals(w0, w1)

        for (url in aUrls) {
            assertContentEquals(before.getValue(url), ok(get(p, url, ifMatch(a0)), "A If-Match: $url").body(), url)
            val v = get(p, pin(url, a0))
            immutable(v, "A v=: $url")
            assertContentEquals(before.getValue(url), v.body(), url)
            if (url.startsWith(Routes.COORDS)) stale(get(p, url, ifMatch(w1)), "scoped coords require the shard tag")
            else ok(get(p, url, ifMatch(w1)), "A latest world etag: $url")
            stale(get(p, url, ifMatch(w0)), "A old world etag: $url")
        }
        for (url in bUrls) {
            stale(get(p, url, ifMatch(b0)), "B old etag header: $url")
            stale(get(p, pin(url, b0)), "B old etag v=: $url")
            stale(get(p, url, ifMatch(w0)), "B old world etag: $url")
            ok(get(p, url, ifMatch(b1)), "B new etag: $url")
            immutable(get(p, pin(url, b1)), "B new v=: $url")
            if (url.startsWith(Routes.COORDS)) stale(get(p, url, ifMatch(w1)), "scoped coords require the shard tag")
            else immutable(get(p, pin(url, w1)), "B latest world etag: $url")
        }
        val bFrameAfter = ok(get(p, Routes.frame(0, SHARD_SPAN, 0), ifMatch(b1)), "B frame").body()
        assertTrue(!bFrameBefore.contentEquals(bFrameAfter), "B content really changed")
        assertContentEquals(storedFrame(store, 0, SHARD_SPAN, 0), frameBody(bFrameAfter).bytes)
    }

    // ------------------------------------------------------------ missing shard + parameters

    @Test fun `missing shards answer empty and illegal parameters are 400`() {
        val store = newStore()
        store.putAll(listOf(sc(0, 0)), 1L)
        val (_, p) = serve(store)
        val a0 = manifest(p).shards.getValue(0 to 0).etag
        val w = worldTag(p)
        val far = 5 * SHARD_SPAN

        val none = get(p, Routes.frame(0, far, far))
        assertEquals(204, none.statusCode())
        assertEquals(0, none.body().size)
        assertEquals(204, get(p, Routes.frame(0, far, far), ifMatch(w)).statusCode(), "latest world etag on a missing shard")
        stale(get(p, Routes.frame(0, far, far), ifMatch(a0)), "another shard's etag never matches a missing shard")
        assertTrue(ymcr(ok(get(p, Routes.macro(2, far / 8, far / 8, 8)), "empty macro").body(), 2, far / 8, far / 8, 8).isEmpty())
        val crd = get(p, Routes.coords(5, 5))
        assertTrue(crd.statusCode() == 204 || crd.statusCode() == 200, "missing shard coords: ${crd.statusCode()}")
        if (crd.statusCode() == 204) assertEquals(0, crd.body().size) else assertTrue(ycr1(crd.body()).isEmpty())

        for (q in listOf("sx=0", "sz=0", "sx=&sz=0", "sx=01&sz=0", "sx=+1&sz=0", "sx=1.5&sz=0", "sx=a&sz=0", "sx=2147483648&sz=0")) {
            assertEquals(400, get(p, "${Routes.COORDS}?$q").statusCode(), "coords $q")
        }
        for (q in listOf("x=0&z=0", "x=0&z=0&lod=5", "x=0&lod=0", "x=01&z=0&lod=0", "x=a&z=0&lod=0")) {
            assertEquals(400, get(p, "${Routes.BASE}/frame?$q").statusCode(), "frame $q")
        }
        for (q in listOf("mx=0&mz=0&lod=2&span=12", "mx=0&mz=0&lod=0&span=8", "mx=0&lod=2&span=8", "mx=0&mz=01&lod=2&span=16")) {
            assertEquals(400, get(p, "${Routes.BASE}/macro?$q").statusCode(), "macro $q")
        }
        assertEquals(200, get(p, "${Routes.BASE}/macro?mx=0&mz=0&lod=1&span=8").statusCode())
        assertEquals(404, get(p, "/api/v1/worlds/nowhere/coords?sx=0&sz=0").statusCode())
    }

    // ------------------------------------------------------------ gzip + HEAD conditionals

    @Test fun `conditional requests hold for gzip and HEAD`() {
        val store = newStore()
        store.putAll(listOf(sc(0, 0), sc(1, 0), sc(SHARD_SPAN, 3)), 1L)
        val (_, p) = serve(store)
        val a0 = manifest(p).shards.getValue(0 to 0).etag
        val gz = mapOf("Accept-Encoding" to "gzip")

        val none = emptyMap<String, String>()
        for ((url, pinned) in listOf(Routes.SHARDS to none, Routes.COORDS to none, Routes.coords(0, 0) to ifMatch(a0))) {
            val plain = ok(get(p, url, pinned), "identity $url")
            assertNotEquals("gzip", plain.header("content-encoding"), url)
            val zipped = ok(get(p, url, pinned + gz), "gzip $url")
            assertEquals("gzip", zipped.header("content-encoding"), url)
            assertTrue(zipped.header("vary").contains("Accept-Encoding", ignoreCase = true), "vary $url")
            assertContentEquals(plain.body(), gunzip(zipped.body()), url)
            val tag = strong(zipped.header("etag"))

            val hit = get(p, url, gz + ("If-None-Match" to tag))
            assertEquals(304, hit.statusCode(), "gzip 304 $url")
            assertEquals(0, hit.body().size)
            stale(get(p, url, gz + ("If-Match" to "\"stale\"")), "gzip 412 $url")

            val headGz = ok(p.exchange("HEAD", url, pinned + gz), "HEAD gzip $url")
            assertEquals(0, headGz.body().size)
            assertEquals("gzip", headGz.header("content-encoding"), url)
            assertEquals(zipped.body().size.toString(), headGz.header("content-length"), url)
            val head = ok(p.exchange("HEAD", url, pinned), "HEAD $url")
            assertEquals(0, head.body().size)
            assertEquals(plain.body().size.toString(), head.header("content-length"), url)
            assertEquals(304, p.exchange("HEAD", url, mapOf("If-None-Match" to tag)).statusCode(), "HEAD 304 $url")
        }
        assertEquals(listOf(0 to 0, 1 to 0), ycr1(get(p, Routes.coords(0, 0)).body()))

        // frame / macro 永远 identity；HEAD 与 GET 长度一致，条件头照常生效
        for (url in listOf(Routes.frame(0, 0, 0), Routes.macro(2, 0, 0, 8), Routes.macro(2, 0, 0, 16))) {
            val r = ok(get(p, url, ifMatch(a0) + gz), "GET $url")
            assertNotEquals("gzip", r.header("content-encoding"), url)
            val head = ok(p.exchange("HEAD", url, ifMatch(a0) + gz), "HEAD $url")
            assertEquals(0, head.body().size)
            assertEquals(r.body().size.toString(), head.header("content-length"), url)
            assertEquals(304, get(p, url, mapOf("If-None-Match" to strong(r.header("etag")))).statusCode(), "304 $url")
            stale(p.exchange("HEAD", url, ifMatch("\"stale\"")), "HEAD 412 $url")
        }
    }

    // ------------------------------------------------------------ M3d end-to-end (legacy client against a sharded world)

    /**
     * 旧客户端流程：真实 `Range: bytes=0-127` 读头 → 按头里的偏移 Range 读调色板 → 无分片参数的 `/coords`
     * → `/frame`（LOD0..1）与 `/macro`（LOD2..4），全部用 `map.vmap` 的 ETag `If-Match` 钉住；
     * 最后只用 HTTP 拿到的字节（目录取自存储真值）喂给 [VmapReader] 解码，逐帧与存储一致。
     */
    @Test fun `m3d flow - header range, palette range, coords, then frame and macro decode to the stored bytes`() {
        val store = newStore()
        val all = listOf(sc(0, 0), sc(1, 1), sc(-1, -1), sc(SHARD_SPAN, 0), sc(SHARD_SPAN * 2 + 3, -SHARD_SPAN - 1))
        store.putAll(all, 7L)
        val (_, p) = serve(store)

        // 1. 头
        val head = get(p, Routes.MAP, mapOf("Range" to "bytes=0-127"))
        assertEquals(206, head.statusCode())
        val etag = strong(head.header("etag"))
        val length = head.header("content-range").substringAfter('/').toLong()
        assertEquals("bytes 0-127/$length", head.header("content-range"))
        val headerBytes = head.body()
        assertEquals(VMAP_HEADER_SIZE, headerBytes.size)
        assertEquals("VMAP", String(headerBytes, 0, 4, US_ASCII))
        val slot = (0..1).filter { s -> crc32Of(headerBytes, s * 64, s * 64 + 60) == le(headerBytes, s * 64 + 60) }
            .map { s -> ByteBuffer.wrap(headerBytes, s * 64, 64).slice().order(LITTLE_ENDIAN) }
            .maxBy { it.getLong(48) }
        val paletteOffset = slot.getLong(12)
        val paletteSize = slot.getInt(20)
        val indexOffset = slot.getLong(24)
        val indexCount = slot.getInt(32)
        val paletteCrc = slot.getInt(40)

        // 2. 调色板区间
        val pal = get(p, Routes.MAP, mapOf(
            "Range" to "bytes=$paletteOffset-${paletteOffset + paletteSize - 1}", "If-Match" to etag,
        ))
        assertEquals(206, pal.statusCode())
        val paletteBytes = pal.body()
        assertEquals(paletteSize, paletteBytes.size)
        assertEquals(paletteCrc, crc32Of(paletteBytes))
        val frame = store.view().paletteFrame
        assertContentEquals(frame.copyOfRange(8, frame.size), paletteBytes, "compat palette is the global palette frame")

        // 3. 整世界坐标（不带分片参数）
        val coords = ycr1(ok(get(p, Routes.COORDS, ifMatch(etag)), "coords").body())
        assertEquals(all.map { it.scX to it.scZ }.sortedWith(compareBy({ it.first }, { it.second })), coords)
        assertEquals(indexCount, coords.size * 5)

        // 4. 单帧（LOD0..1）+ 大块（LOD2..4，span 8）
        val got = HashMap<VmapKey, Wire>()
        for ((x, z) in coords) for (lod in 0..1) {
            got[VmapKey(lod, x, z)] = frameBody(ok(get(p, Routes.frame(lod, x, z), ifMatch(etag)), "frame $lod/$x/$z").body())
        }
        val tiles = coords.map { (x, z) -> Math.floorDiv(x, 8) to Math.floorDiv(z, 8) }.toSet()
        for (lod in 2..4) for ((mx, mz) in tiles) {
            val r = ok(get(p, Routes.macro(lod, mx, mz, 8), ifMatch(etag)), "macro $lod/$mx/$mz")
            for ((k, w) in ymcr(r.body(), lod, mx, mz, 8)) assertNull(got.put(VmapKey(lod, k.first, k.second), w))
        }
        assertEquals(coords.size * 5, got.size)

        // 5. 解码校验
        store.snapshot { s ->
            assertEquals(etag, s.etag, "same generation as served")
            assertEquals(length, s.length)
            val oracle = VmapReader(s.length) { o, n -> s.read(o, n) }
            val dir = oracle.readDirectory()
            assertEquals(indexCount, dir.size)
            val byOffset = dir.associate { e -> e.dataOffset to got.getValue(e.key) }
            val index = ok(get(p, "${Routes.BASE}/index", ifMatch(etag)), "compat index").body()
            val http = VmapReader(length) { o, n ->
                when {
                    o == 0L && n == VMAP_HEADER_SIZE -> headerBytes
                    o == paletteOffset && n == paletteSize -> paletteBytes
                    o == indexOffset -> index
                    else -> byOffset.getValue(o).bytes.also { assertEquals(n, it.size) }
                }
            }
            assertEquals(oracle.readPalette(), http.readPalette())
            for (e in dir) {
                val w = got.getValue(e.key)
                assertEquals(e.uncompressedSize, w.uncompressed, "usize ${e.key}")
                assertEquals(e.crc32, w.crc, "crc ${e.key}")
                assertContentEquals(s.read(e.dataOffset, e.compressedSize), w.bytes, "raw ${e.key}")
                assertContentEquals(oracle.readEntry(e.dataOffset, e.compressedSize), http.readEntry(e.dataOffset, e.compressedSize), "decoded ${e.key}")
            }
            for ((x, z) in coords) {
                val decoded = assertNotNull(http.readSuperChunk(x, z), "super-chunk $x,$z")
                assertEquals(x to z, decoded.scX to decoded.scZ)
            }
        }
    }

    @Test fun `hot packets and validators need no shard file and cache entries never cross generations`() {
        val store = newStore()
        store.put(sc(0, 0))
        val (_, p) = serve(store)
        val tag = store.view().shards.getValue(0 to 0).etag
        val paths = listOf(Routes.frame(0, 0, 0), Routes.macro(2, 0, 0, 8), Routes.coords(0, 0))
        val warm = paths.associateWith { ok(get(p, it), it).body() }
        val file = store.dir.resolve(ShardedVmapStore.shardFileName(0, 0))
        val worldTag = store.view().etag
        val parked = file.resolveSibling("parked")
        Files.move(file, parked)
        try {
            // Even a cold virtual map/index must not materialize a directory just to validate a tag.
            for (url in listOf(Routes.MAP, "${Routes.BASE}/index")) {
                assertEquals(304, get(p, url, mapOf("If-None-Match" to worldTag)).statusCode())
                assertEquals(412, get(p, url, ifMatch("\"old\"")).statusCode())
                assertEquals(worldTag, ok(p.exchange("HEAD", url), url).header("etag"))
            }
            for ((url, body) in warm) {
                assertContentEquals(body, ok(get(p, pin(url, tag)), url).body())
            }
            for (url in paths + Routes.frame(4, 1, 1) + Routes.macro(4, 1, 1, 8)) {
                assertEquals(304, get(p, url, mapOf("If-None-Match" to "W/$tag")).statusCode())
                assertEquals(412, get(p, url, ifMatch("\"stale\"") + ("If-None-Match" to "*")).statusCode())
            }
        } finally {
            Files.move(parked, file)
        }
        store.put(dirt.copy(scX = 0, scZ = 0))
        for (url in paths) assertEquals(412, get(p, pin(url, tag)).statusCode())
        val fresh = ok(get(p, paths.first()), "new frame")
        assertNotEquals(tag, fresh.header("etag"))
        assertContentEquals(storedFrame(store, 0, 0, 0), frameBody(fresh.body()).bytes)
    }

    // ------------------------------------------------------------ derived cache bounds

    @Test fun `gzip sweep outlives the directory LRU and a changed shard is rebuilt once`() {
        val store = newStore()
        val count = 72
        store.putAll(List(count) { sc(it * SHARD_SPAN, 0) }, 1)
        val (server, p) = serve(store)
        val gz = mapOf("Accept-Encoding" to "gzip")
        val cold = AtomicInteger()
        server.worlds.beforeColdBuild = { cold.incrementAndGet() }
        val first = List(count) { ok(get(p, Routes.coords(it, 0), gz), "first sweep") }
        assertEquals(count, cold.get())
        for ((i, old) in first.withIndex()) {
            val r = ok(get(p, pin(Routes.coords(i, 0), old.header("etag")), gz), "second sweep")
            assertContentEquals(old.body(), r.body())
            immutable(r, "gzip")
        }
        assertEquals(count, cold.get())
        assertEquals(count, server.worlds.shardGzipEntries)
        val url = Routes.coords(0, 0)
        store.put(sc(1, 1))
        stale(get(p, pin(url, first.first().header("etag")), gz), "stale gzip")
        val tag = store.view().shards.getValue(0 to 0).etag
        val start = CyclicBarrier(8)
        Executors.newFixedThreadPool(8).use { pool ->
            val calls = List(8) { pool.submit<HttpResponse<ByteArray>> {
                start.await(10, TimeUnit.SECONDS)
                get(p, pin(url, tag), gz)
            } }
            for (call in calls) {
                val r = ok(call.get(15, TimeUnit.SECONDS), url)
                assertEquals(tag, r.header("etag"))
                assertEquals(listOf(0 to 0, 1 to 1), ycr1(gunzip(r.body())))
            }
        }
        assertEquals(count + 1, cold.get())
        assertEquals(count, server.worlds.shardGzipEntries)
        assertTrue(server.worlds.derivedCacheBytes <= server.worlds.derivedCacheBudget)
        server.close()
        assertEquals(0, server.worlds.shardGzipEntries)
        assertEquals(0L, server.worlds.derivedCacheBytes)
    }

    @Test fun `more than 64 shards really evict derived cache entries and stay within budget`() {
        val store = newStore()
        val n = 72
        store.putAll((0 until n).map { sc(it * SHARD_SPAN, 0) }, 1L)
        val (server, p) = serve(store)
        assertEquals(n, store.view().shards.size)

        for (i in 0 until n) {
            val x = i * SHARD_SPAN
            val f = ok(get(p, Routes.frame(0, x, 0)), "frame shard $i")
            assertContentEquals(storedFrame(store, 0, x, 0), frameBody(f.body()).bytes, "frame shard $i")
            assertEquals(listOf(x to 0), ycr1(ok(get(p, Routes.coords(i, 0)), "coords shard $i").body()))
            assertTrue(server.worlds.derivedCacheEntries <= 64, "entries ${server.worlds.derivedCacheEntries} after shard $i")
            assertTrue(server.worlds.derivedCacheBytes <= server.worlds.derivedCacheBudget, "bytes ${server.worlds.derivedCacheBytes} after shard $i")
        }
        // 72 个分片各建过帧目录与坐标（>64 个不同槽），仍 ≤64 条即证明真实淘汰；被淘汰的分片 0 按需重建且正确
        assertContentEquals(storedFrame(store, 0, 0, 0), frameBody(ok(get(p, Routes.frame(0, 0, 0)), "frame shard 0 again").body()).bytes)
        assertEquals(listOf(0 to 0), ycr1(ok(get(p, Routes.coords(0, 0)), "coords shard 0 again").body()))
        assertTrue(server.worlds.derivedCacheEntries > 0 && server.worlds.derivedCacheEntries <= 64, "entries ${server.worlds.derivedCacheEntries}")
        assertTrue(server.worlds.derivedCacheBytes <= server.worlds.derivedCacheBudget)
    }
}
