package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.VmapStore
import java.net.URLClassLoader
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * A5：Jar 内置静态资源的实例级有界缓存（原文 / gzip / 独立 ETag）、Vary 协商、304 零重读、Range 只走 identity，
 * 覆盖目录 `no-store` 热改。读源次数用 [AtlasHttpServer.staticLoads] 量化。
 */
class StaticAssetCacheTest {
    private val root: Path = Files.createTempDirectory("static-cache-test")
    private val cp: Path = root.resolve("cp").also { cp ->
        Files.createDirectories(cp.resolve("web/assets"))
        Files.writeString(cp.resolve("web/index.html"), "<!doctype html><title>atlas</title>")
        Files.write(cp.resolve("web/assets/app-Bx3k9_aQ.js"), APP_JS)
        Files.write(cp.resolve("web/assets/logo.png"), ByteArray(2048) { (it * 7).toByte() })
    }
    private val loader = URLClassLoader(arrayOf(cp.toUri().toURL()), null)
    private val servers = ArrayList<AtlasHttpServer>()

    @AfterTest
    fun cleanup() {
        servers.forEach { it.close() }
        loader.close()
        Files.walk(root).use { s -> s.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) } }
    }

    private fun serve(staticDir: Path? = null): Pair<AtlasHttpServer, Probe> {
        val s = AtlasHttpServer("127.0.0.1", 0, emptyList(), "", staticDir, Api, loader = loader)
        servers += s
        s.start()
        return s to Probe(s.localPort)
    }

    private val gz = mapOf("Accept-Encoding" to "gzip")
    private val js = "/assets/app-Bx3k9_aQ.js"

    @Test
    fun `gzip negotiation uses an independent etag and vary and never re-reads the jar`() {
        val (server, p) = serve()
        val identity = p.exchange("GET", js)
        assertEquals(200, identity.statusCode())
        assertEquals("", identity.header("content-encoding"))
        assertEquals("bytes", identity.header("accept-ranges"))
        assertTrue("accept-encoding" in identity.header("vary").lowercase(), "vary=${identity.header("vary")}")
        assertContentEquals(APP_JS, identity.body())
        val idTag = identity.header("etag")
        assertEquals("\"" + HttpEncoding.digestTag(APP_JS) + "\"", idTag)
        assertEquals(1L, server.staticLoads)

        val zipped = p.exchange("GET", js, gz)
        assertEquals(200, zipped.statusCode())
        assertEquals("gzip", zipped.header("content-encoding"))
        assertEquals("none", zipped.header("accept-ranges"))
        assertTrue("accept-encoding" in zipped.header("vary").lowercase())
        assertEquals("public, max-age=31536000, immutable", zipped.header("cache-control"))
        assertEquals(zipped.body().size.toString(), zipped.header("content-length"))
        assertTrue(zipped.body().size < APP_JS.size / 4, "gzip=${zipped.body().size} raw=${APP_JS.size}")
        assertContentEquals(APP_JS, gunzip(zipped.body()))
        val gzTag = zipped.header("etag")
        assertNotEquals(idTag, gzTag, "gzip and identity bytes must not share a strong etag")

        // 304 按所选表示判定；带 Vary，零重读
        val nm = p.exchange("GET", js, gz + ("If-None-Match" to gzTag))
        assertEquals(304, nm.statusCode())
        assertEquals(gzTag, nm.header("etag"))
        assertTrue("accept-encoding" in nm.header("vary").lowercase())
        assertEquals(0, nm.body().size)
        assertEquals(304, p.exchange("GET", js, mapOf("If-None-Match" to idTag)).statusCode())
        assertEquals(200, p.exchange("GET", js, gz + ("If-None-Match" to idTag)).statusCode(), "identity tag does not validate the gzip body")
        val mismatch = p.exchange("GET", js, gz + ("If-Match" to idTag))
        assertEquals(412, mismatch.statusCode())
        assertEquals("", mismatch.header("content-encoding"))
        assertContentEquals(HttpStatus.errorBody(412), mismatch.body())

        // HEAD 忽略 Range，回与 GET 相同的 gzip 头
        val head = p.exchange("HEAD", js, gz + ("Range" to "bytes=0-9"))
        assertEquals(200, head.statusCode())
        assertEquals("gzip", head.header("content-encoding"))
        assertEquals(zipped.body().size.toString(), head.header("content-length"))
        assertEquals(gzTag, head.header("etag"))
        assertEquals(0, head.body().size)

        // q=0 显式拒绝 gzip → identity
        val refused = p.exchange("GET", js, mapOf("Accept-Encoding" to "gzip;q=0, identity"))
        assertEquals("", refused.header("content-encoding"))
        assertContentEquals(APP_JS, refused.body())

        assertEquals(1L, server.staticLoads, "every hit, 304 and encoding switch is served from the instance cache")
    }

    @Test
    fun `range requests always slice the identity bytes even when gzip is accepted`() {
        val (server, p) = serve()
        val gzTag = p.exchange("GET", js, gz).header("etag")
        val idTag = p.exchange("HEAD", js).header("etag")

        val part = p.exchange("GET", js, gz + ("Range" to "bytes=10-29"))
        assertEquals(206, part.statusCode())
        assertEquals("", part.header("content-encoding"))
        assertEquals("bytes 10-29/${APP_JS.size}", part.header("content-range"))
        assertEquals(idTag, part.header("etag"))
        assertTrue("accept-encoding" in part.header("vary").lowercase())
        assertContentEquals(APP_JS.copyOfRange(10, 30), part.body())

        // If-Range 只认 identity ETag：拿 gzip 的 ETag 续传 → 整份 identity 200
        val stale = p.exchange("GET", js, gz + ("Range" to "bytes=10-29") + ("If-Range" to gzTag))
        assertEquals(200, stale.statusCode())
        assertEquals("", stale.header("content-encoding"))
        assertContentEquals(APP_JS, stale.body())
        val resumed = p.exchange("GET", js, gz + ("Range" to "bytes=10-29") + ("If-Range" to idTag))
        assertEquals(206, resumed.statusCode())

        assertEquals(416, p.exchange("GET", js, gz + ("Range" to "bytes=${APP_JS.size}-")).statusCode())
        assertEquals(1L, server.staticLoads)
    }

    @Test
    fun `incompressible and tiny assets stay identity without vary`() {
        val (server, p) = serve()
        for (path in listOf("/assets/logo.png", "/")) {
            val r = p.exchange("GET", path, gz)
            assertEquals(200, r.statusCode(), path)
            assertEquals("", r.header("content-encoding"), path)
            assertEquals("bytes", r.header("accept-ranges"), path)
            assertTrue("accept-encoding" !in r.header("vary").lowercase(), "$path vary=${r.header("vary")}")
            assertEquals(304, p.exchange("GET", path, gz + ("If-None-Match" to r.header("etag"))).statusCode())
        }
        assertEquals(2L, server.staticLoads)
    }

    @Test
    fun `concurrent cold misses read the jar once`() {
        val (server, p) = serve()
        val n = 16
        val barrier = CyclicBarrier(n)
        val pool = Executors.newFixedThreadPool(n)
        try {
            val bodies = (0 until n).map { i ->
                pool.submit<ByteArray> {
                    barrier.await()
                    val r = p.exchange("GET", js, if (i % 2 == 0) gz else emptyMap())
                    if (i % 2 == 0) gunzip(r.body()) else r.body()
                }
            }.map { it.get(15, TimeUnit.SECONDS) }
            bodies.forEach { assertContentEquals(APP_JS, it) }
        } finally {
            pool.shutdownNow()
        }
        assertEquals(1L, server.staticLoads, "single-flight: $n concurrent cold requests, one jar read")
    }

    @Test
    fun `override files are no-store identity and hot edits are visible without restart`() {
        val dir = root.resolve("override")
        Files.createDirectories(dir.resolve("assets"))
        val file = dir.resolve("assets/app-Bx3k9_aQ.js")
        val v1 = "console.log('override v1');\n".repeat(64).toByteArray(UTF_8)
        Files.write(file, v1)
        val (server, p) = serve(dir)

        val first = p.exchange("GET", js, gz)
        assertEquals(200, first.statusCode())
        assertEquals("no-store", first.header("cache-control"))
        assertEquals("", first.header("etag"))
        assertEquals("", first.header("content-encoding"), "override files are never compressed or cached")
        assertEquals("none", first.header("accept-ranges"))
        assertContentEquals(v1, first.body())

        // More than two full buffers and a short tail: reused bytes must not bleed into the next response.
        val v2 = ByteArray(2 * HttpLimits().chunkSize + 73) { (it * 31 + it / 257).toByte() }
        Files.write(file, v2)
        val second = p.exchange("GET", js, gz)
        assertContentEquals(v2, second.body())
        assertEquals(v2.size.toString(), second.header("content-length"))
        assertEquals(0L, server.staticLoads, "the jar is never consulted while the override exists")

        Files.write(file, ByteArray(0))
        val empty = p.exchange("GET", js)
        assertEquals(200, empty.statusCode())
        assertEquals("0", empty.header("content-length"))
        assertEquals(0, empty.body().size)

        Files.delete(file)
        val fallback = p.exchange("GET", js, gz)
        assertEquals("gzip", fallback.header("content-encoding"))
        assertContentEquals(APP_JS, gunzip(fallback.body()))
        assertEquals(1L, server.staticLoads)
    }

    @Test
    fun `each server instance owns its cache and close releases it`() {
        val (a, pa) = serve()
        val (b, pb) = serve()
        pa.exchange("GET", js)
        pa.exchange("GET", js)
        pb.exchange("GET", js)
        assertEquals(1L, a.staticLoads)
        assertEquals(1L, b.staticLoads, "no JVM-wide cache shared between instances")
        a.close()
        assertEquals(200, pb.exchange("GET", js).statusCode())
        assertEquals(1L, b.staticLoads)
    }

    private object Api : AtlasApi {
        override fun meta() = "{}"
        override fun status() = "{}"
        override fun players() = "[]"
        override fun snapshot() = "{}"
        override fun markers(world: String): String? = null
        override fun map(world: String): VmapStore? = null
        override fun baked() = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "")
    }

    private companion object {
        val APP_JS: ByteArray = "export const atlas = 'builtin bundle';\n".repeat(400).toByteArray(UTF_8)
    }
}
