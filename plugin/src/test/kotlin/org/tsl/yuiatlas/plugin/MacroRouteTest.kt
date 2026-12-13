package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.vmap.VmapKey
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.zip.CRC32
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class MacroRouteTest {
    @TempDir lateinit var temp: Path
    private var server: AtlasHttpServer? = null

    @AfterEach fun tearDown() {
        server?.close()
    }

    private fun serve(store: VmapStore): Probe {
        val api = object : AtlasApi {
            override fun meta() = "{}"
            override fun status() = "{}"
            override fun players() = "[]"
            override fun snapshot() = "{}"
            override fun markers(world: String): String? = null
            override fun map(world: String): VmapStore? = if (world == "world") store else null
            override fun baked() = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
        }
        server = AtlasHttpServer("127.0.0.1", 0, emptyList(), "", null, api).also { it.start() }
        return Probe(server!!.localPort)
    }

    /** A full 32×32-chunk region: superchunks (0..7, 0..7). */
    private fun filledStore(regionChunks: Int = 32): VmapStore {
        val folder = temp.resolve("world")
        val chunks = (0 until regionChunks).flatMap { x -> (0 until regionChunks).map { z -> x to z } }
        TestRegions.writeFlat(folder.resolve("region"), chunks)
        val store = VmapStore(temp.resolve("world.vmap"), Dimension.OVERWORLD)
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 1, scan.sourceStates)
        return store
    }

    private fun fixtureStore(): VmapStore? {
        val mca = listOf(Path.of(".local-fixtures", "r.0.0.mca"), Path.of("..", ".local-fixtures", "r.0.0.mca"))
            .map { it.toAbsolutePath().normalize() }.firstOrNull { Files.isRegularFile(it) } ?: return null
        val folder = temp.resolve("fixture")
        Files.createDirectories(folder.resolve("region"))
        Files.copy(mca, folder.resolve("region").resolve("r.0.0.mca"))
        val store = VmapStore(temp.resolve("fixture.vmap"), Dimension.OVERWORLD)
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 1, scan.sourceStates)
        return store
    }

    private class Record(val localX: Int, val localZ: Int, val compressedSize: Int, val uncompressedSize: Int, val crc32: Int, val bytes: ByteArray)
    private class Macro(val lod: Int, val span: Int, val mx: Int, val mz: Int, val records: List<Record>)

    /** Strict YMCR v1 decoder (mirrors web/src/vmap/macro.ts). */
    private fun decode(body: ByteArray): Macro {
        val b = ByteBuffer.wrap(body).order(ByteOrder.LITTLE_ENDIAN)
        val magic = ByteArray(4).also { b.get(it) }
        assertEquals("YMCR", String(magic, Charsets.US_ASCII))
        assertEquals(1, b.get().toInt())
        val lod = b.get().toInt()
        val span = b.get().toInt()
        assertEquals(0, b.get().toInt())
        val mx = b.int
        val mz = b.int
        val count = b.short.toInt() and 0xFFFF
        val seen = HashSet<Int>()
        val records = List(count) {
            val x = b.get().toInt() and 0xFF
            val z = b.get().toInt() and 0xFF
            assertTrue(x < span && z < span && seen.add(z * span + x))
            val c = b.int; val u = b.int; val crc = b.int
            Record(x, z, c, u, crc, ByteArray(c).also { b.get(it) })
        }
        assertEquals(0, b.remaining(), "trailing bytes")
        return Macro(lod, span, mx, mz, records)
    }

    private fun macro(p: Probe, lod: Int, mx: Int, mz: Int, span: Int, headers: Map<String, String> = emptyMap()) =
        p.exchange("GET", "/api/v1/worlds/world/macro?lod=$lod&mx=$mx&mz=$mz&span=$span", headers)

    /** Every record equals the directory entry and the map.vmap bytes of the same snapshot. */
    private fun assertMatchesVmap(p: Probe, store: VmapStore, etag: String, m: Macro) {
        store.read { reader ->
            for (r in m.records) {
                val key = VmapKey(m.lod, m.mx * m.span + r.localX, m.mz * m.span + r.localZ)
                val e = requireNotNull(reader.find(key)) { "no entry $key" }
                assertEquals(e.compressedSize, r.compressedSize)
                assertEquals(e.uncompressedSize, r.uncompressedSize)
                assertEquals(e.crc32, r.crc32)
                assertEquals(e.crc32, CRC32().apply { update(r.bytes) }.value.toInt())
                val range = p.exchange("GET", "/api/v1/worlds/world/map.vmap", mapOf(
                    "Range" to "bytes=${e.dataOffset}-${e.dataOffset + e.compressedSize - 1}", "If-Match" to etag,
                ))
                assertEquals(206, range.statusCode())
                assertContentEquals(range.body(), r.bytes)
                // the frame decodes exactly like a direct read of the indexed range
                assertEquals(e.uncompressedSize, reader.readEntry(e.dataOffset, e.compressedSize).size)
            }
        }
    }

    @Test fun `lod 2 3 4 at span 8 and 16 pack the raw vmap frames of one snapshot`() {
        val store = filledStore()
        val p = serve(store)
        val etag = p.exchange("HEAD", "/api/v1/worlds/world/map.vmap").header("etag")
        for (lod in 2..4) for (span in listOf(8, 16)) {
            val r = macro(p, lod, 0, 0, span)
            assertEquals(200, r.statusCode(), "lod=$lod span=$span")
            assertEquals(etag, r.header("etag"))
            assertEquals("application/octet-stream", r.header("content-type"))
            assertEquals("identity", r.header("content-encoding"))
            assertEquals("no-cache, no-transform", r.header("cache-control"))
            assertEquals("none", r.header("accept-ranges"))
            assertEquals(r.body().size.toString(), r.header("content-length"))
            val m = decode(r.body())
            assertEquals(listOf(lod, span, 0, 0), listOf(m.lod, m.span, m.mx, m.mz))
            assertEquals(64, m.records.size)
            assertEquals((0 until 8).flatMap { x -> (0 until 8).map { z -> x to z } }.toSet(), m.records.map { it.localX to it.localZ }.toSet())
            assertMatchesVmap(p, store, etag, m)
        }
    }

    @Test fun `negative zero remains a legacy frame and macro spelling only`() {
        val query = mapOf("lod" to "1", "x" to "-0", "z" to "0", "level" to "1")
        assertEquals(MacroTiles.FrameQuery(1, 0, 0), MacroTiles.parseFrame(query))
        assertEquals(MacroTiles.Query(1, 0, 0, 8), MacroTiles.parse(query + mapOf("mx" to "-0", "mz" to "0", "span" to "8")))
        assertEquals(null, HttpShards.parseShard("-0"))
        assertEquals(null, OverviewTiles.parse(query))
    }

    @Test fun `an area without superchunks is a valid 18-byte empty packet`() {
        val p = serve(filledStore(8))
        for ((mx, mz, span) in listOf(Triple(1, 0, 8), Triple(-1, -1, 16), Triple(Int.MAX_VALUE, Int.MIN_VALUE, 16))) {
            val r = macro(p, 3, mx, mz, span)
            assertEquals(200, r.statusCode())
            assertEquals(18, r.body().size)
            val m = decode(r.body())
            assertEquals(listOf(3, span, mx, mz, 0), listOf(m.lod, m.span, m.mx, m.mz, m.records.size))
        }
        // a negative macro coordinate only covers its own superchunks: (-1, -1) at span 8 is (-8..-1)
        assertEquals(0, decode(macro(p, 2, -1, -1, 8).body()).records.size)
        assertEquals(4, decode(macro(p, 2, 0, 0, 8).body()).records.size) // 8×8 chunks = 2×2 superchunks
    }

    @Test fun `if-match mismatch is 412 and if-none-match hit is 304`() {
        val p = serve(filledStore(8))
        val etag = macro(p, 2, 0, 0, 8).header("etag")
        val stale = macro(p, 2, 0, 0, 8, mapOf("If-Match" to "\"old\""))
        assertEquals(412, stale.statusCode())
        assertEquals(etag, stale.header("etag"))
        assertEquals(200, macro(p, 2, 0, 0, 8, mapOf("If-Match" to etag)).statusCode())
        val cached = macro(p, 2, 0, 0, 8, mapOf("If-None-Match" to etag))
        assertEquals(304, cached.statusCode())
        assertEquals(0, cached.body().size)
        assertEquals(etag, cached.header("etag"))
        assertEquals(200, macro(p, 2, 0, 0, 8, mapOf("If-None-Match" to "\"other\"")).statusCode())
    }

    @Test fun `head returns the entity length without a body`() {
        val p = serve(filledStore(8))
        val get = macro(p, 4, 0, 0, 16)
        val head = p.exchange("HEAD", "/api/v1/worlds/world/macro?lod=4&mx=0&mz=0&span=16")
        assertEquals(200, head.statusCode())
        assertEquals(0, head.body().size)
        assertEquals(get.body().size.toString(), head.header("content-length"))
    }

    @Test fun `illegal parameters are 400 and an unknown world is 404`() {
        val p = serve(filledStore(4))
        val bad = listOf(
            "lod=5&mx=0&mz=0&span=8", "lod=0&mx=0&mz=0&span=8", "lod=2&mx=0&mz=0&span=4",
            "lod=2&mx=0&mz=0&span=32", "lod=2&mx=a&mz=0&span=8", "lod=2&mx=0&span=8", "lod=2&mx=0&mz=0",
            "mx=0&mz=0&span=8", "lod=2&mx=2147483648&mz=0&span=8", "lod=2&mx=0&mz=-2147483649&span=8",
            "lod=2&mx=1.5&mz=0&span=8", "lod=2&mx=+1&mz=0&span=8", "lod=2&mx=01&mz=0&span=8", "",
        )
        for (q in bad) {
            val r = p.exchange("GET", "/api/v1/worlds/world/macro?$q")
            assertEquals(400, r.statusCode(), q)
            assertEquals("""{"status":400,"error":"Bad Request"}""", r.text())
        }
        assertEquals(200, p.exchange("GET", "/api/v1/worlds/world/macro?lod=1&mx=0&mz=0&span=8").statusCode())
        assertEquals(200, p.exchange("GET", "/api/v1/worlds/world/macro?lod=2&mx=-2147483648&mz=2147483647&span=16").statusCode())
        assertEquals(404, p.exchange("GET", "/api/v1/worlds/nowhere/macro?lod=2&mx=0&mz=0&span=8").statusCode())
    }

    @Test fun `a new publication changes the etag and the packed frames`() {
        val store = filledStore(8)
        val p = serve(store)
        val before = macro(p, 2, 0, 0, 8)
        val folder = temp.resolve("world2")
        TestRegions.writeFlat(folder.resolve("region"), listOf(0 to 0, 9 to 9), state = "minecraft:dirt")
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 2, scan.sourceStates)
        assertEquals(412, macro(p, 2, 0, 0, 8, mapOf("If-Match" to before.header("etag"))).statusCode())
        val after = macro(p, 2, 0, 0, 8)
        assertTrue(after.header("etag") != before.header("etag"))
        val m = decode(after.body())
        assertEquals(5, m.records.size) // (0..1, 0..1) plus the new (2, 2)
        assertMatchesVmap(p, store, after.header("etag"), m)
    }

    @Test fun `the cached index rejects entries whose sizes or offsets the response would trust`() {
        fun entry(lod: Int, x: Int, z: Int, offset: Long, csize: Int, usize: Int = 10): ByteArray =
            ByteBuffer.allocate(40).order(ByteOrder.LITTLE_ENDIAN).apply {
                putInt(x); putInt(z); put(lod.toByte()); put(0); putShort(0)
                putLong(offset); putInt(csize); putInt(usize); putInt(0); putLong(0)
            }.array()
        fun parse(vararg entries: ByteArray): MacroTiles.Index {
            val bytes = entries.fold(ByteArray(0)) { a, b -> a + b }
            return MacroTiles.Index.parse(bytes, entries.size, CRC32().apply { update(bytes) }.value.toInt(), payloadEnd = 1000)
        }
        val ok = parse(entry(2, 0, 0, 128, 10), entry(2, 0, 1, 138, 20), entry(4, 5, 5, 200, 800))
        assertEquals(listOf(0 to 0, 0 to 1), ok.records(MacroTiles.Query(2, 0, 0, 8)).map { it.localX to it.localZ })
        assertEquals(1, ok.records(MacroTiles.Query(4, 0, 0, 8)).size)
        for (bad in listOf(entry(2, 0, 0, 128, -5), entry(2, 0, 0, 128, 0), entry(2, 0, 0, 64, 10), entry(2, 0, 0, 995, 10), entry(3, 0, 0, 128, 10, usize = 0))) {
            kotlin.test.assertFailsWith<IllegalArgumentException> { parse(bad) }
        }
        kotlin.test.assertFailsWith<IllegalArgumentException> { parse(entry(2, 1, 0, 128, 10), entry(2, 0, 0, 200, 10)) } // unsorted
        val bytes = entry(2, 0, 0, 128, 10)
        kotlin.test.assertFailsWith<IllegalArgumentException> { MacroTiles.Index.parse(bytes, 1, 0, 1000) } // CRC
    }

    @Test fun `real fixture region packs one 8x8 macro tile in a single response`() {
        val store = fixtureStore()
        // Optional local fixture (README): skipped on clean checkouts, like AtlasFixtureTest.
        Assumptions.assumeTrue(store != null, "local region fixture not installed")
        store!!
        val p = serve(store)
        val etag = p.exchange("HEAD", "/api/v1/worlds/world/map.vmap").header("etag")
        val present = store.read { r -> r.readDirectory().count { it.key.lodLevel == 2 && it.key.scX in 0..7 && it.key.scZ in 0..7 } }
        assertEquals(64, present, "the fixture region is fully generated")
        var perChunkBytes = 0L
        for (lod in 2..4) {
            val r = macro(p, lod, 0, 0, 8, mapOf("If-Match" to etag))
            assertEquals(200, r.statusCode())
            val m = decode(r.body())
            assertEquals(64, m.records.size)
            assertMatchesVmap(p, store, etag, m)
            if (lod == 2) perChunkBytes = m.records.sumOf { it.compressedSize.toLong() }
            println("YMCR lod=$lod span=8: ${m.records.size} superchunks in ${r.body().size} bytes (1 request instead of 64)")
        }
        val wide = decode(macro(p, 4, 0, 0, 16).body())
        assertEquals(64, wide.records.size)
        assertTrue(perChunkBytes > 0)
    }
}
