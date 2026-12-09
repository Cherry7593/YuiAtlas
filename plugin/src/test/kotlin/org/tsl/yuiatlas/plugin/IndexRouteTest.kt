package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class IndexRouteTest {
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

    private fun filledStore(regionChunks: Int = 32): VmapStore {
        val folder = temp.resolve("world")
        val chunks = (0 until regionChunks).flatMap { x -> (0 until regionChunks).map { z -> x to z } }
        TestRegions.writeFlat(folder.resolve("region"), chunks)
        val store = VmapStore(temp.resolve("world.vmap"), Dimension.OVERWORLD)
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 1, scan.sourceStates)
        return store
    }

    /** `(indexOffset, 40*indexCount)` straight from the file's published header. */
    private fun expectedIndex(store: VmapStore): ByteArray = store.snapshot { s ->
        s.read(s.header.indexOffset, VMAP_ENTRY_SIZE * s.header.indexCount)
    }

    private fun mapRange(p: Probe, etag: String, offset: Long, size: Int): ByteArray {
        val r = p.exchange("GET", "/api/v1/worlds/world/map.vmap", mapOf("Range" to "bytes=$offset-${offset + size - 1}", "If-Match" to etag))
        assertEquals(206, r.statusCode())
        return r.body()
    }

    private val idx = "/api/v1/worlds/world/index"

    @Test fun `identity body equals the map vmap index range and shares its etag`() {
        val store = filledStore()
        val p = serve(store)
        val mapHead = p.exchange("HEAD", "/api/v1/worlds/world/map.vmap")
        val r = p.exchange("GET", idx)
        assertEquals(200, r.statusCode())
        assertEquals(mapHead.header("etag"), r.header("etag"))
        assertEquals("application/octet-stream", r.header("content-type"))
        assertEquals("no-cache", r.header("cache-control"))
        assertEquals("none", r.header("accept-ranges"))
        assertEquals("", r.header("content-encoding"))
        assertTrue(r.header("vary").contains("Accept-Encoding"))
        val expected = expectedIndex(store)
        assertTrue(expected.isNotEmpty() && expected.size % VMAP_ENTRY_SIZE == 0)
        assertContentEquals(expected, r.body())
        val h = store.snapshot { it.header }
        assertContentEquals(r.body(), mapRange(p, r.header("etag"), h.indexOffset, r.body().size))
        // Range is ignored
        assertEquals(200, p.exchange("GET", idx, mapOf("Range" to "bytes=0-9")).statusCode())
    }

    @Test fun `concurrent gzip requests share one compressed copy and identity streams the same bytes`() {
        val store = filledStore()
        val p = serve(store)
        val pool = java.util.concurrent.Executors.newFixedThreadPool(8)
        try {
            val bodies = (1..8).map { pool.submit<ByteArray> { p.exchange("GET", idx, mapOf("Accept-Encoding" to "gzip")).body() } }.map { it.get() }
            for (b in bodies) assertContentEquals(bodies.first(), b)
            assertContentEquals(expectedIndex(store), gunzip(bodies.first()))
        } finally { pool.shutdownNow() }
        val identity = p.exchange("GET", idx)
        assertEquals("", identity.header("content-encoding"))
        assertEquals("none", identity.header("accept-ranges"))
        assertContentEquals(expectedIndex(store), identity.body())
    }

    @Test fun `gzip is negotiated and decompresses to the identity body`() {
        val store = filledStore()
        val p = serve(store)
        val plain = p.exchange("GET", idx)
        val gz = p.exchange("GET", idx, mapOf("Accept-Encoding" to "gzip"))
        assertEquals(200, gz.statusCode())
        assertEquals("gzip", gz.header("content-encoding"))
        assertEquals(plain.header("etag"), gz.header("etag"))
        assertTrue(gz.header("vary").contains("Accept-Encoding"))
        assertContentEquals(plain.body(), gunzip(gz.body()))
        assertTrue(gz.body().size < plain.body().size, "${gz.body().size} !< ${plain.body().size}")
        // second request is served from the per-world cache and is byte-identical
        assertContentEquals(gz.body(), p.exchange("GET", idx, mapOf("Accept-Encoding" to "gzip")).body())
    }

    @Test fun `if-match mismatch is 412 and match is 200`() {
        val p = serve(filledStore())
        val etag = p.exchange("GET", idx).header("etag")
        val bad = p.exchange("GET", idx, mapOf("If-Match" to "\"nope\""))
        assertEquals(412, bad.statusCode())
        assertEquals(etag, bad.header("etag"))
        assertEquals(200, p.exchange("GET", idx, mapOf("If-Match" to etag)).statusCode())
    }

    @Test fun `if-none-match hit is 304 without entity`() {
        val p = serve(filledStore())
        val etag = p.exchange("GET", idx).header("etag")
        val r = p.exchange("GET", idx, mapOf("If-None-Match" to "W/$etag"))
        assertEquals(304, r.statusCode())
        assertEquals(0, r.body().size)
        assertEquals(etag, r.header("etag"))
        assertEquals("no-cache", r.header("cache-control"))
        assertTrue(r.header("vary").contains("Accept-Encoding"))
        assertEquals(200, p.exchange("GET", idx, mapOf("If-None-Match" to "\"other\"")).statusCode())
    }

    @Test fun `head returns content-length without entity`() {
        val store = filledStore()
        val p = serve(store)
        val head = p.exchange("HEAD", idx)
        assertEquals(200, head.statusCode())
        assertEquals(0, head.body().size)
        assertEquals(expectedIndex(store).size.toString(), head.header("content-length"))
        val gzHead = p.exchange("HEAD", idx, mapOf("Accept-Encoding" to "gzip"))
        assertEquals("gzip", gzHead.header("content-encoding"))
        assertEquals(p.exchange("GET", idx, mapOf("Accept-Encoding" to "gzip")).body().size.toString(), gzHead.header("content-length"))
    }

    @Test fun `unknown world is 404`() {
        val p = serve(filledStore(4))
        assertEquals(404, p.exchange("GET", "/api/v1/worlds/nowhere/index").statusCode())
        assertEquals(404, p.exchange("HEAD", "/api/v1/worlds/nowhere/index").statusCode())
    }

    @Test fun `real fixture directory over http equals the map vmap range`() {
        val mca = listOf(Path.of(".local-fixtures", "r.0.0.mca"), Path.of("..", ".local-fixtures", "r.0.0.mca"))
            .map { it.toAbsolutePath().normalize() }.firstOrNull { Files.isRegularFile(it) }
        // Optional local fixture (README): skipped on clean checkouts, like AtlasFixtureTest.
        org.junit.jupiter.api.Assumptions.assumeTrue(mca != null, "local region fixture not installed")
        mca!!
        val folder = temp.resolve("world")
        Files.createDirectories(folder.resolve("region"))
        Files.copy(mca, folder.resolve("region").resolve("r.0.0.mca"))
        val store = VmapStore(temp.resolve("world.vmap"), Dimension.OVERWORLD)
        val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
        store.putAll(scan.superChunks, 1, scan.sourceStates)
        val p = serve(store)

        val gz = p.exchange("GET", idx, mapOf("Accept-Encoding" to "gzip"))
        assertEquals("gzip", gz.header("content-encoding"))
        val body = gunzip(gz.body())
        assertTrue(body.isNotEmpty() && body.size % VMAP_ENTRY_SIZE == 0)
        val h = store.snapshot { it.header }
        assertEquals(h.indexCount * VMAP_ENTRY_SIZE, body.size)
        assertContentEquals(body, mapRange(p, gz.header("etag"), h.indexOffset, body.size))
    }
}
