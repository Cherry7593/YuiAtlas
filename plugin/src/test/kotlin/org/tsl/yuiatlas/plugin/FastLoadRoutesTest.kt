package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.vmap.VmapKey
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.net.URLClassLoader
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.zip.CRC32
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * 快速加载协议回归：单帧 `/frame`（8 字节 LE 头 + 原帧，缺帧 204）、
 * 版本钉死的图集 `/resources/atlas/{i}.png?v=<resourcesHash>`（不符即失败，防混图），
 * 以及带构建 hash 的静态资产强缓存。
 */
class FastLoadRoutesTest {
    @TempDir lateinit var temp: Path
    private val servers = ArrayList<AtlasHttpServer>()
    private val loaders = ArrayList<URLClassLoader>()

    @AfterEach fun tearDown() {
        servers.forEach { it.close() }
        loaders.forEach { it.close() }
    }

    private class Api(private val store: VmapStore? = null) : AtlasApi {
        @Volatile var baked = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
        override fun meta() = "{}"
        override fun status() = "{}"
        override fun players() = "[]"
        override fun snapshot() = "{}"
        override fun markers(world: String): String? = null
        override fun map(world: String): VmapStore? = if (world == "world") store else null
        override fun baked() = baked
    }

    private fun serve(api: AtlasApi, staticDir: Path? = null, loader: ClassLoader? = null): Probe {
        val s = AtlasHttpServer(
            "127.0.0.1", 0, emptyList(), "", staticDir, api,
            loader = loader ?: AtlasHttpServer::class.java.classLoader,
        )
        servers += s
        s.start()
        return Probe(s.localPort)
    }

    /** 8×8 区块 = 超区块 (0..1, 0..1)，每个超区块都有 LOD0..4 五帧 */
    private fun filledStore(): VmapStore {
        val folder = temp.resolve("world")
        val chunks = (0 until 8).flatMap { x -> (0 until 8).map { z -> x to z } }
        TestRegions.writeFlat(folder.resolve("region"), chunks)
        val store = VmapStore(temp.resolve("world.vmap"), Dimension.OVERWORLD)
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 1, scan.sourceStates)
        return store
    }

    private fun frame(p: Probe, lod: Int, x: Int, z: Int, headers: Map<String, String> = emptyMap(), method: String = "GET") =
        p.exchange(method, "/api/v1/worlds/world/frame?lod=$lod&x=$x&z=$z", headers)

    private fun le(body: ByteArray, at: Int) = ByteBuffer.wrap(body, at, 4).order(ByteOrder.LITTLE_ENDIAN).int

    /** 响应 = u32 rawSize + u32 crc32（LE）+ 与 map.vmap 目录区间逐字节相同的压缩帧 */
    private fun assertFrameMatchesVmap(p: Probe, store: VmapStore, etag: String, lod: Int, x: Int, z: Int, body: ByteArray) {
        store.read { reader ->
            val e = requireNotNull(reader.find(VmapKey(lod, x, z))) { "no entry $lod:$x:$z" }
            assertEquals(MacroTiles.FRAME_HEADER_SIZE + e.compressedSize, body.size)
            assertEquals(e.uncompressedSize, le(body, 0), "rawSize")
            assertEquals(e.crc32, le(body, 4), "crc32")
            val frame = body.copyOfRange(MacroTiles.FRAME_HEADER_SIZE, body.size)
            assertEquals(e.crc32, CRC32().apply { update(frame) }.value.toInt())
            val range = p.exchange("GET", "/api/v1/worlds/world/map.vmap", mapOf(
                "Range" to "bytes=${e.dataOffset}-${e.dataOffset + e.compressedSize - 1}", "If-Match" to etag,
            ))
            assertEquals(206, range.statusCode())
            assertContentEquals(range.body(), frame)
            assertEquals(e.uncompressedSize, reader.readEntry(e.dataOffset, e.compressedSize).size)
        }
    }

    // ------------------------------------------------------------ /frame

    @Test fun `frame returns an 8-byte LE header plus the raw vmap frame for every lod`() {
        val store = filledStore()
        val p = serve(Api(store))
        val etag = p.exchange("HEAD", "/api/v1/worlds/world/map.vmap").header("etag")
        for (lod in 0..4) for (x in 0..1) for (z in 0..1) {
            val r = frame(p, lod, x, z, mapOf("If-Match" to etag))
            assertEquals(200, r.statusCode(), "lod=$lod ($x,$z)")
            assertEquals(etag, r.header("etag"))
            assertEquals("application/octet-stream", r.header("content-type"))
            assertEquals("identity", r.header("content-encoding"))
            assertEquals("no-cache, no-transform", r.header("cache-control"))
            assertEquals("none", r.header("accept-ranges"))
            assertEquals(r.body().size.toString(), r.header("content-length"))
            assertFrameMatchesVmap(p, store, etag, lod, x, z, r.body())
        }
    }

    @Test fun `a frame absent from the snapshot is 204 without an entity`() {
        val p = serve(Api(filledStore()))
        val etag = frame(p, 0, 0, 0).header("etag")
        for ((x, z) in listOf(2 to 0, -1 to 0, 5 to 5, Int.MIN_VALUE to Int.MAX_VALUE)) for (lod in listOf(0, 4)) {
            val r = frame(p, lod, x, z, mapOf("If-Match" to etag))
            assertEquals(204, r.statusCode(), "lod=$lod ($x,$z)")
            assertEquals(0, r.body().size)
            assertEquals(etag, r.header("etag"), "204 is pinned to the snapshot it was answered from")
            assertEquals("", r.header("content-type"))
        }
    }

    @Test fun `frame conditionals - stale if-match is 412 before 204 and if-none-match hit is 304`() {
        val p = serve(Api(filledStore()))
        val etag = frame(p, 1, 0, 0).header("etag")
        val stale = frame(p, 1, 0, 0, mapOf("If-Match" to "\"old\""))
        assertEquals(412, stale.statusCode())
        assertEquals(etag, stale.header("etag"))
        assertEquals("no-store", stale.header("cache-control"))
        // a missing frame must not be reported as 204 for a snapshot the client did not pin
        assertEquals(412, frame(p, 1, 9, 9, mapOf("If-Match" to "\"old\"")).statusCode())
        val cached = frame(p, 1, 0, 0, mapOf("If-None-Match" to etag))
        assertEquals(304, cached.statusCode())
        assertEquals(0, cached.body().size)
        assertEquals(etag, cached.header("etag"))
        assertEquals(200, frame(p, 1, 0, 0, mapOf("If-None-Match" to "\"other\"")).statusCode())
        // Range is ignored: always the whole framed body
        val ranged = frame(p, 1, 0, 0, mapOf("Range" to "bytes=0-3"))
        assertEquals(200, ranged.statusCode())
        assertContentEquals(frame(p, 1, 0, 0).body(), ranged.body())
    }

    @Test fun `frame HEAD carries the GET length without a body`() {
        val p = serve(Api(filledStore()))
        val get = frame(p, 0, 1, 1)
        val head = frame(p, 0, 1, 1, method = "HEAD")
        assertEquals(200, head.statusCode())
        assertEquals(0, head.body().size)
        assertEquals(get.body().size.toString(), head.header("content-length"))
        assertEquals(204, frame(p, 0, 7, 7, method = "HEAD").statusCode())
    }

    @Test fun `frame rejects illegal parameters with 400 and unknown worlds with 404`() {
        val p = serve(Api(filledStore()))
        val bad = listOf(
            "lod=5&x=0&z=0", "lod=-1&x=0&z=0", "x=0&z=0", "lod=0&z=0", "lod=0&x=0", "lod=0&x=01&z=0",
            "lod=0&x=+1&z=0", "lod=0&x=1.5&z=0", "lod=0&x=2147483648&z=0", "lod=0&x=0&z=-2147483649",
            "lod=00&x=0&z=0", "lod=0&x=a&z=0", "",
        )
        for (q in bad) {
            val r = p.exchange("GET", "/api/v1/worlds/world/frame?$q")
            assertEquals(400, r.statusCode(), q)
            assertEquals("""{"status":400,"error":"Bad Request"}""", r.text())
        }
        assertEquals(204, p.exchange("GET", "/api/v1/worlds/world/frame?lod=0&x=-2147483648&z=2147483647").statusCode())
        assertEquals(404, p.exchange("GET", "/api/v1/worlds/nowhere/frame?lod=0&x=0&z=0").statusCode())
    }

    @Test fun `a new publication re-pins frames to the new etag`() {
        val store = filledStore()
        val p = serve(Api(store))
        val before = frame(p, 0, 0, 0)
        assertEquals(204, frame(p, 0, 2, 2).statusCode())
        val folder = temp.resolve("world2")
        TestRegions.writeFlat(folder.resolve("region"), listOf(0 to 0, 9 to 9), state = "minecraft:dirt")
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 2, scan.sourceStates)

        assertEquals(412, frame(p, 0, 0, 0, mapOf("If-Match" to before.header("etag"))).statusCode())
        val after = frame(p, 0, 0, 0)
        val etag = after.header("etag")
        assertNotEquals(before.header("etag"), etag)
        assertFrameMatchesVmap(p, store, etag, 0, 0, 0, after.body())
        val added = frame(p, 0, 2, 2, mapOf("If-Match" to etag))
        assertEquals(200, added.statusCode())
        assertFrameMatchesVmap(p, store, etag, 0, 2, 2, added.body())
        // /macro shares the per-snapshot index and sees the same publication
        assertEquals(200, p.exchange("GET", "/api/v1/worlds/world/macro?lod=2&mx=0&mz=0&span=8").statusCode())
    }

    @Test fun `snapshot routes are immutable only when v pins the snapshot actually served`() {
        val store = filledStore()
        val p = serve(Api(store))
        val etag = frame(p, 0, 0, 0).header("etag")
        val v = java.net.URLEncoder.encode(etag.removeSurrounding("\""), UTF_8)
        val immutable = "public, max-age=604800, immutable, no-transform"
        val pinned = mapOf("If-Match" to etag)
        fun get(path: String, headers: Map<String, String> = pinned) = p.exchange("GET", path, headers)

        assertEquals("no-cache, no-transform", frame(p, 0, 0, 0).header("cache-control"), "no v: revalidate")
        val hit = get("/api/v1/worlds/world/frame?lod=0&x=0&z=0&v=$v")
        assertEquals(200, hit.statusCode())
        assertEquals(immutable, hit.header("cache-control"))
        assertContentEquals(frame(p, 0, 0, 0).body(), hit.body())
        val absent = get("/api/v1/worlds/world/frame?lod=0&x=9&z=9&v=$v")
        assertEquals(204, absent.statusCode())
        assertEquals(immutable, absent.header("cache-control"), "absence is a fact of the pinned snapshot")
        for (route in listOf("coords", "index")) for (enc in listOf("gzip", "identity")) {
            val r = get("/api/v1/worlds/world/$route?v=$v", pinned + ("Accept-Encoding" to enc))
            assertEquals(200, r.statusCode(), "$route $enc")
            assertEquals(immutable, r.header("cache-control"), "$route $enc")
            assertEquals("no-cache", get("/api/v1/worlds/world/$route", pinned + ("Accept-Encoding" to enc)).header("cache-control"))
        }
        assertEquals(immutable, get("/api/v1/worlds/world/macro?lod=2&mx=0&mz=0&span=8&v=$v").header("cache-control"))
        assertEquals("no-cache, no-transform", get("/api/v1/worlds/world/frame?lod=0&x=0&z=0&v=bogus").header("cache-control"))

        // republish: the old v must never label the new snapshot's bytes as immutable
        val folder = temp.resolve("world2")
        TestRegions.writeFlat(folder.resolve("region"), listOf(0 to 0), state = "minecraft:dirt")
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 2, scan.sourceStates)
        val stalePinned = get("/api/v1/worlds/world/frame?lod=0&x=0&z=0&v=$v")
        assertEquals(412, stalePinned.statusCode())
        assertEquals("no-store", stalePinned.header("cache-control"))
        for (route in listOf("frame?lod=0&x=0&z=0", "macro?lod=2&mx=0&mz=0&span=8", "coords?", "index?")) {
            val staleUrl = get("/api/v1/worlds/world/$route&v=$v&if-match=v", emptyMap())
            assertEquals(412, staleUrl.statusCode(), route)
            assertEquals("no-store", staleUrl.header("cache-control"))
        }
        val unpinned = get("/api/v1/worlds/world/frame?lod=0&x=0&z=0&v=$v", emptyMap())
        assertEquals(200, unpinned.statusCode())
        assertNotEquals(etag, unpinned.header("etag"))
        assertEquals("no-cache, no-transform", unpinned.header("cache-control"))
        assertEquals("no-cache", get("/api/v1/worlds/world/coords?v=$v", emptyMap()).header("cache-control"))
    }

    @Test fun `index lookup finds exact frames at every lod`() {
        fun entry(lod: Int, x: Int, z: Int, offset: Long, csize: Int): ByteArray =
            ByteBuffer.allocate(40).order(ByteOrder.LITTLE_ENDIAN).apply {
                putInt(x); putInt(z); put(lod.toByte()); put(0); putShort(0)
                putLong(offset); putInt(csize); putInt(csize * 3); putInt(lod * 100 + x); putLong(0)
            }.array()
        val entries = listOf(entry(0, -1, 5, 128, 10), entry(0, 0, 0, 138, 10), entry(1, 0, 0, 148, 10), entry(4, 3, -3, 158, 10))
        val bytes = entries.fold(ByteArray(0)) { a, b -> a + b }
        val index = MacroTiles.Index.parse(bytes, entries.size, CRC32().apply { update(bytes) }.value.toInt(), payloadEnd = 1000)
        val hit = requireNotNull(index.find(0, -1, 5))
        assertEquals(listOf(128L, 10L, 30L, -1L), listOf(hit.offset, hit.compressedSize.toLong(), hit.uncompressedSize.toLong(), hit.crc32.toLong()))
        assertEquals(148L, index.find(1, 0, 0)?.offset)
        assertEquals(158L, index.find(4, 3, -3)?.offset)
        assertEquals(null, index.find(2, 0, 0))
        assertEquals(null, index.find(0, 0, 1))
        assertEquals(null, index.find(0, -1, 4))
        val head = MacroTiles.frameHeader(hit)
        assertEquals(listOf(30, -1), listOf(le(head, 0), le(head, 4)))
    }

    // ------------------------------------------------------------ /resources/atlas

    private fun png(seed: Int) = byteArrayOf(0x89.toByte(), 'P'.code.toByte(), 'N'.code.toByte(), 'G'.code.toByte()) +
        ByteArray(64) { (it * 7 + seed).toByte() }

    private fun asset(hash: String, vararg atlases: ByteArray) =
        BakedAsset(json = "{\"h\":\"$hash\"}".toByteArray(UTF_8), gzip = ByteArray(0), hash = hash, atlases = atlases.toList())

    private fun atlas(p: Probe, name: String, v: String?, headers: Map<String, String> = emptyMap(), method: String = "GET") =
        p.exchange(method, "/api/v1/resources/atlas/$name" + (v?.let { "?v=$it" } ?: ""), headers)

    @Test fun `atlas png is served immutable only for the current resources hash`() {
        val api = Api()
        val a0 = png(1)
        val a1 = png(2)
        api.baked = asset("abc123", a0, a1)
        val p = serve(api)
        // resourcesHash advertised by baked.json is the same opaque value the atlas route pins to
        assertEquals("\"abc123\"", p.exchange("GET", "/api/v1/resources/baked.json").header("etag"))
        for ((i, bytes) in listOf(a0, a1).withIndex()) {
            val r = atlas(p, "$i.png", "abc123")
            assertEquals(200, r.statusCode())
            assertEquals("image/png", r.header("content-type"))
            assertEquals("public, max-age=31536000, immutable", r.header("cache-control"))
            assertEquals("\"abc123-atlas-$i\"", r.header("etag"))
            assertEquals("none", r.header("accept-ranges"))
            assertEquals(bytes.size.toString(), r.header("content-length"))
            assertContentEquals(bytes, r.body())
        }
        val ranged = atlas(p, "0.png", "abc123", mapOf("Range" to "bytes=0-3"))
        assertEquals(200, ranged.statusCode())
        assertContentEquals(a0, ranged.body())
        val revalidated = atlas(p, "1.png", "abc123", mapOf("If-None-Match" to "\"abc123-atlas-1\""))
        assertEquals(304, revalidated.statusCode())
        assertEquals("public, max-age=31536000, immutable", revalidated.header("cache-control"))
        assertEquals(200, atlas(p, "1.png", "abc123", mapOf("If-None-Match" to "\"abc123-atlas-0\"")).statusCode())
        val head = atlas(p, "1.png", "abc123", method = "HEAD")
        assertEquals(200, head.statusCode())
        assertEquals(0, head.body().size)
        assertEquals(a1.size.toString(), head.header("content-length"))
    }

    @Test fun `atlas version mismatch fails uncacheably so stale uv tables never meet new pixels`() {
        val api = Api()
        val old = png(1)
        api.baked = asset("abc123", old)
        val p = serve(api)
        assertContentEquals(old, atlas(p, "0.png", "abc123").body())

        val fresh = png(9)
        api.baked = asset("def456", fresh)
        val stale = atlas(p, "0.png", "abc123")
        assertEquals(412, stale.statusCode())
        assertEquals("no-store", stale.header("cache-control"))
        assertEquals("application/json; charset=utf-8", stale.header("content-type"))
        assertFalse(stale.body().contentEquals(fresh))
        assertEquals(412, atlas(p, "0.png", "abc123", method = "HEAD").statusCode())
        // a validator for the new bake does not bypass the version pin either
        assertEquals(412, atlas(p, "0.png", "abc123", mapOf("If-None-Match" to "\"def456-atlas-0\"")).statusCode())
        for (v in listOf("ABC123", "abc1234", "", "def456,abc123")) assertEquals(412, atlas(p, "0.png", v).statusCode(), v)

        val missing = atlas(p, "0.png", null)
        assertEquals(400, missing.statusCode())
        assertEquals("no-store", missing.header("cache-control"))

        val now = atlas(p, "0.png", "def456")
        assertEquals(200, now.statusCode())
        assertContentEquals(fresh, now.body())
    }

    @Test fun `atlas index must be canonical and in range`() {
        val api = Api()
        api.baked = asset("abc123", png(1), png(2))
        val p = serve(api)
        for (name in listOf("2.png", "01.png", "-1.png", "0.PNG", "0.png.bak", "a.png", "0", ".png", "99999.png", "1e1.png")) {
            assertEquals(404, atlas(p, name, "abc123").statusCode(), name)
        }
        assertEquals(404, p.exchange("GET", "/api/v1/resources/atlas/0.png/x?v=abc123").statusCode())
        assertEquals(404, p.exchange("GET", "/api/v1/resources/atlas?v=abc123").statusCode())

        api.baked = asset("e0")
        assertEquals(404, atlas(p, "0.png", "e0").statusCode(), "a bake without atlases has none to serve")
    }

    @Test fun `atlas pins to the digest fallback when the bake hash is not a safe token`() {
        val api = Api()
        val bytes = png(3)
        api.baked = BakedAsset(json = "{}".toByteArray(UTF_8), gzip = ByteArray(0), hash = "", atlases = listOf(bytes))
        val p = serve(api)
        val v = HttpEncoding.digestTag("{}".toByteArray(UTF_8))
        assertEquals("\"$v\"", p.exchange("GET", "/api/v1/resources/baked.json").header("etag"))
        assertContentEquals(bytes, atlas(p, "0.png", v).body())
        assertEquals(412, atlas(p, "0.png", "").statusCode())
    }

    // ------------------------------------------------------------ hashed static assets

    @Test fun `hashed asset names are recognised conservatively`() {
        for (n in listOf("app-Bx3k9_aQ.js", "app-C0ffEe12.css", "worker-DkL2m3Nq.js", "app-Ab-cdEF1.js", "decode.worker-0a1b2c3d.js", "chunk-12345678.js", "app-abcdefgh.js")) {
            assertTrue(HttpStaticFiles.isHashedAsset(n), n)
        }
        for (n in listOf("app.js", "app.css", "index.html", "my-long-filename.js", "app-Ab1.js", "app-Bx3k9_aQ", "-Bx3k9_aQ.js", "app-Bx3k9!aQ.js")) {
            assertFalse(HttpStaticFiles.isHashedAsset(n), n)
        }
    }

    @Test fun `builtin hashed bundles and workers are immutable while index and unhashed names revalidate`() {
        val cp = temp.resolve("cp")
        Files.createDirectories(cp.resolve("web/assets"))
        Files.writeString(cp.resolve("web/index.html"), "<!doctype html><script src=\"./assets/app-Bx3k9_aQ.js\"></script>")
        val hashed = listOf("app-Bx3k9_aQ.js", "app-C0ffEe12.css", "worker-DkL2m3Nq.js")
        for (n in hashed + "app.js") Files.writeString(cp.resolve("web/assets/$n"), "/* $n */")
        val loader = URLClassLoader(arrayOf(cp.toUri().toURL()), null).also { loaders += it }
        val p = serve(Api(), loader = loader)

        for (n in hashed) {
            val r = p.exchange("GET", "/assets/$n")
            assertEquals(200, r.statusCode(), n)
            assertEquals("public, max-age=31536000, immutable", r.header("cache-control"), n)
            assertEquals("\"" + HttpEncoding.digestTag("/* $n */".toByteArray(UTF_8)) + "\"", r.header("etag"))
            assertEquals(304, p.exchange("GET", "/assets/$n", mapOf("If-None-Match" to r.header("etag"))).statusCode())
        }
        assertEquals("text/javascript; charset=utf-8", p.exchange("GET", "/assets/worker-DkL2m3Nq.js").header("content-type"))
        assertEquals("text/css; charset=utf-8", p.exchange("GET", "/assets/app-C0ffEe12.css").header("content-type"))
        assertEquals("no-cache", p.exchange("GET", "/").header("cache-control"), "index.html must always revalidate")
        assertEquals("no-cache", p.exchange("GET", "/assets/app.js").header("cache-control"))
        assertEquals(404, p.exchange("GET", "/assets/app-Zz9Zz9Zz.js").statusCode())
    }

    @Test fun `override files keep no-store even with hashed names`() {
        val dir = temp.resolve("override")
        Files.createDirectories(dir.resolve("assets"))
        Files.writeString(dir.resolve("assets/app-Bx3k9_aQ.js"), "override")
        val p = serve(Api(), staticDir = dir)
        val r = p.exchange("GET", "/assets/app-Bx3k9_aQ.js")
        assertEquals(200, r.statusCode())
        assertEquals("no-store", r.header("cache-control"))
        assertEquals("override", r.text())
    }
}
