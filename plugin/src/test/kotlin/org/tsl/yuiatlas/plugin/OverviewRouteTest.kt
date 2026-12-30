package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.LodGrid
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.overview.OverviewColors
import org.tsl.yuiatlas.core.overview.OverviewGrid
import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VmapStore
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.imageio.ImageIO
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** `/overview` 2D 俯视瓦片：格式与缓存头、层级聚合、增量只重建受影响瓦片、后台有界生成、重载后复用磁盘缓存。 */
class OverviewRouteTest {
    @TempDir lateinit var temp: Path
    private val closers = ArrayList<AutoCloseable>()

    @AfterEach fun tearDown() = closers.reversed().forEach { it.close() }

    private val colors = OverviewColors.parse(
        """{"version":1,"states":{"minecraft:air":[0,0,0,3],"minecraft:stone":[8421504,0,16777215,0],
            "minecraft:water":[16777215,0,0,1]},"biomes":{},"default":[9551193,7842607,10526825,4159204]}""",
    )
    private val baked = BakedAsset("{}".toByteArray(UTF_8), ByteArray(0), "res1", overview = colors)

    private class Api(val store: WorldMapStore, val service: OverviewService, val baked: BakedAsset) : AtlasApi {
        override fun meta() = "{}"
        override fun status() = "{}"
        override fun players() = "[]"
        override fun snapshot() = "{}"
        override fun markers(world: String): String? = null
        override fun map(world: String): WorldMapStore? = if (world == "world") store else null
        override fun baked() = baked
        override fun overview() = service
    }

    private fun serve(store: WorldMapStore, service: OverviewService = OverviewService(temp.resolve("overview"))): Triple<AtlasHttpServer, Probe, OverviewService> {
        closers += service
        val s = AtlasHttpServer("127.0.0.1", 0, emptyList(), "", null, Api(store, service, baked))
        closers += s
        s.start()
        return Triple(s, Probe(s.localPort), service)
    }

    /** A superchunk whose every LOD cell is [state] at [height] (+ x slope when [slope]). */
    private fun sc(x: Int, z: Int, height: Int, state: String = "minecraft:stone", slope: Boolean = false, blockLight: Int = 0) =
        SuperChunkData(x, z, emptyList(), (1..4).map { lod ->
            val w = 64 shr lod
            LodGrid(IntArray(w * w) { height + if (slope) it % w else 0 }, List(w * w) { state }, List(w * w) { "minecraft:plains" },
                ByteArray(w * w) { (0xf0 or blockLight).toByte() })
        })

    private fun store(dir: String = "world") = ShardedVmapStore(temp.resolve(dir), Dimension.OVERWORLD)

    /** Tiles whose raster was really built, in order. */
    private fun OverviewService.builds(): MutableList<String> =
        java.util.Collections.synchronizedList(ArrayList<String>()).also { list -> onRasterBuild = { list += it } }

    private fun path(level: Int, x: Int, z: Int, extra: String = "") = "/api/v1/worlds/world/overview?level=$level&x=$x&z=$z$extra"

    @Test fun `v3 ETag matches the web client including quoted shard tags`() {
        val members = listOf(ShardMeta(0, -2, "\"a\"", 1, 1, 1, 1), ShardMeta(0, -1, "\"b\"", 1, 1, 1, 1))
        assertEquals("\"oa39b18ce4f5cbf41f0992ab20622fb1e\"", OverviewTiles.etag("res1", OverviewTiles.Tile(2, 0, -1), members))
    }

    @Test fun `tiles are images with a composite ETag, versioned caching and strict parameters`() {
        val st = store()
        st.putAll(listOf(sc(0, 0, 64), sc(1, 0, 70, slope = true), sc(40, 0, 64)), 1)
        val (_, probe, _) = serve(st)
        val r = probe.exchange("GET", path(0, 0, 0))
        assertEquals(200, r.statusCode())
        assertEquals("image/png", r.header("Content-Type")) // partly unmapped → PNG with alpha
        val tile = OverviewTiles.Tile(0, 0, 0)
        val etag = OverviewTiles.etag("res1", tile, OverviewTiles.members(st.view(), tile))
        assertEquals(etag, r.header("ETag"))
        assertEquals("no-cache", r.header("Cache-Control"))
        val img = ImageIO.read(r.body().inputStream())
        assertEquals(512, img.width); assertEquals(512, img.height)
        assertEquals(0x8c808080.toInt(), img.getRGB(3, 3)) // flat stone, unshaded
        assertEquals(0, img.getRGB(100, 100) ushr 24) // nothing mapped there
        assertTrue(img.getRGB(20, 3) and 0xff > 0x80) // slope rising to +X faces the north-west light

        val v = etag.removeSurrounding("\"")
        assertEquals("public, max-age=604800, immutable, no-transform", probe.exchange("GET", path(0, 0, 0, "&v=$v")).header("Cache-Control"))
        assertEquals(304, probe.exchange("GET", path(0, 0, 0), mapOf("If-None-Match" to etag)).statusCode())
        assertEquals(412, probe.exchange("GET", path(0, 0, 0, "&v=o0&if-match=v")).statusCode())
        assertEquals(204, probe.exchange("GET", path(0, 4, 0)).statusCode()) // no shard there
        for (bad in listOf(path(8, 0, 0), path(0, 1, 0).replace("x=1", "x=01"), "/api/v1/worlds/world/overview?level=0&x=0")) {
            assertEquals(400, probe.exchange("GET", bad).statusCode(), bad)
        }
        assertEquals(404, probe.exchange("GET", path(0, 0, 0).replace("/world/", "/nether/")).statusCode())

        // even a fully mapped tile needs PNG to preserve non-maximal block light
        st.putAll((32 until 64).flatMap { x -> (32 until 64).map { z -> sc(x, z, 64) } }, 2)
        val full = probe.exchange("GET", path(0, 1, 1))
        assertEquals("image/png", full.header("Content-Type"))
        assertTrue(full.body().size < 16 * 1024, "flat tile is small: ${full.body().size}")
        assertEquals(140, ImageIO.read(full.body().inputStream()).getRGB(511, 511) ushr 24)
    }

    @Test fun `opaque tiles pick the smaller encoding, tiles with holes keep alpha`() {
        val px = OverviewGrid.PX
        val smooth = IntArray(px * px) { i -> (0xff shl 24) or ((i % px / 2) shl 16) or ((i / px / 2) shl 8) or 0x80 }
        val jpeg = OverviewTiles.encode(smooth)
        assertEquals(OverviewTiles.JPEG, jpeg.contentType) // relief-like gradients: JPEG is far smaller
        val colours = intArrayOf(0xff336699.toInt(), 0xffcc9933.toInt(), 0xff2e7d32.toInt(), 0xffeeeeee.toInt())
        val blocky = IntArray(px * px) { i -> colours[((i % px) / 5 * 31 + (i / px) / 5 * 17) % 4] } // block-art builds
        assertEquals(OverviewTiles.PNG, OverviewTiles.encode(blocky).contentType) // flat colour areas: PNG
        val lit = smooth.copyOf().also { it[0] = 0xc9336699.toInt() }
        val encoded = OverviewTiles.encode(lit)
        assertEquals(OverviewTiles.PNG, encoded.contentType)
        assertEquals(lit[0], ImageIO.read(encoded.bytes.inputStream()).getRGB(0, 0))
        val holes = smooth.copyOf().also { it[0] = 0 }
        val png = OverviewTiles.encode(holes)
        assertEquals(OverviewTiles.PNG, png.contentType)
        assertEquals(0, ImageIO.read(png.bytes.inputStream()).getRGB(0, 0) ushr 24)
    }

    @Test fun `legacy single-file worlds have no overview`() {
        val legacy = VmapStore(temp.resolve("legacy.vmap"), Dimension.OVERWORLD).also { it.putAll(listOf(sc(0, 0, 64)), 1) }
        val (_, probe, _) = serve(legacy)
        assertEquals(404, probe.exchange("GET", path(0, 0, 0)).statusCode())
    }

    @Test fun `parents aggregate children and an update rebuilds only its tile and ancestors`() {
        val st = store()
        st.putAll(listOf(sc(0, 0, 64), sc(40, 0, 64, blockLight = 15)), 1)
        val (_, probe, service) = serve(st)
        val builds = service.builds()
        val l0 = ImageIO.read(probe.exchange("GET", path(0, 0, 0)).body().inputStream())
        val l1 = ImageIO.read(probe.exchange("GET", path(1, 0, 0)).body().inputStream())
        assertEquals(l0.getRGB(0, 0), l1.getRGB(0, 0)) // superchunk (0,0) at half scale
        assertEquals(0, l1.getRGB(8, 0) ushr 24)
        assertEquals(0xff808080.toInt(), l1.getRGB(40 * 8 + 1, 1)) // fully lit cluster in the other child keeps alpha 255
        assertEquals(200, probe.exchange("GET", path(3, 0, 0)).statusCode())
        assertTrue(builds.containsAll(listOf("0/0/0", "0/1/0", "1/0/0", "2/0/0", "3/0/0")))

        builds.clear()
        st.putAll(listOf(sc(1, 0, 90)), 2) // inside level-0 tile (0, 0) only
        assertEquals(200, probe.exchange("GET", path(3, 0, 0)).statusCode())
        assertEquals(listOf("3/0/0", "2/0/0", "1/0/0", "0/0/0"), builds.toList())
        builds.clear()
        assertEquals(200, probe.exchange("GET", path(0, 1, 0)).statusCode()) // new ETag (shard changed) but same raster
        assertEquals(emptyList(), builds.toList())
    }

    @Test fun `generation runs on a bounded background pool and never blocks the request past its wait`() {
        val st = store()
        st.putAll(listOf(sc(0, 0, 64), sc(40, 0, 64), sc(10, 40, 64), sc(40, 40, 64)), 1)
        val service = OverviewService(temp.resolve("overview"), threads = 2)
        val gate = CountDownLatch(1)
        val threads = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        service.beforeJob = { thread, _ -> threads += thread; gate.await(10, TimeUnit.SECONDS) }
        val (server, probe, _) = serve(st, service)
        server.worlds.overviewWaitMillis = 100
        val tiles = listOf(0 to 0, 1 to 0, 0 to 1, 1 to 1).map { (x, z) -> path(0, x, z) } + listOf(path(1, 0, 0), path(2, 0, 0))
        val pool = Executors.newFixedThreadPool(tiles.size)
        val started = System.nanoTime()
        val codes = tiles.map { p -> pool.submit<Int> { probe.exchange("GET", p).statusCode() } }.map { it.get(10, TimeUnit.SECONDS) }
        pool.shutdown()
        assertEquals(List(tiles.size) { 503 }, codes)
        assertTrue(System.nanoTime() - started < TimeUnit.SECONDS.toNanos(5))
        gate.countDown()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (probe.exchange("GET", path(2, 0, 0)).statusCode() != 200) {
            assertTrue(System.nanoTime() < deadline, "tile never finished")
            Thread.sleep(20)
        }
        assertTrue(service.peakActive.get() in 1..2, "peak ${service.peakActive.get()}")
        assertTrue(threads.isNotEmpty() && threads.all { it.startsWith("YuiAtlas-overview-") }, "$threads")
    }

    @Test fun `concurrent quadrant and parent requests share one directory per shard version`() {
        val st = store()
        st.putAll(listOf(sc(0, 0, 64), sc(40, 0, 64), sc(0, 40, 64), sc(40, 40, 64)), 1)
        val (server, probe, service) = serve(st, OverviewService(null, threads = 2))
        server.worlds.overviewWaitMillis = 15_000
        val paths = listOf(path(0, 0, 0), path(0, 1, 0), path(1, 0, 0), path(0, 0, 0))
        val start = CountDownLatch(1)
        Executors.newFixedThreadPool(paths.size).use { pool ->
            val requests = paths.map { url ->
                pool.submit<Int> { start.await(); probe.exchange("GET", url).statusCode() }
            }
            start.countDown()
            for (request in requests) assertEquals(200, request.get(20, TimeUnit.SECONDS))
        }
        assertEquals(1L, service.directoryReads.get())
        assertEquals(5L, service.rasterBuildCount.get()) // four quadrants and their parent
        st.put(sc(0, 0, 85))
        assertEquals(200, probe.exchange("GET", paths.first()).statusCode())
        assertEquals(2L, service.directoryReads.get())
        assertEquals(6L, service.rasterBuildCount.get())
    }

    @Test fun `empty quadrants skip grid IO but still serve transparent PNGs until populated`() {
        val st = store().also { it.put(sc(-1, -1, 64)) }
        val (_, p, service) = serve(st)
        val parent = path(1, -1, -1)
        val empty = path(0, -2, -2)
        val original = p.exchange("GET", parent)
        assertEquals(200, original.statusCode())
        assertEquals(2L, service.rasterBuildCount.get())
        val transparent = p.exchange("GET", empty)
        assertEquals(200, transparent.statusCode())
        assertEquals("image/png", transparent.header("Content-Type"))
        assertContentEquals(OverviewTiles.encode(IntArray(512 * 512)).bytes, transparent.body())
        assertEquals(2L, service.rasterBuildCount.get())
        assertTrue(Files.notExists(temp.resolve("overview/world/0/-2.-2.grid")))
        val tag = transparent.header("ETag")
        assertEquals(304, p.exchange("GET", empty, mapOf("If-None-Match" to tag)).statusCode())

        st.put(sc(-64, -64, 80))
        assertEquals(412, p.exchange("GET", empty, mapOf("If-Match" to tag)).statusCode())
        val fresh = p.exchange("GET", parent, mapOf("If-None-Match" to original.header("ETag")))
        assertEquals(200, fresh.statusCode())
        assertEquals(140, ImageIO.read(fresh.body().inputStream()).getRGB(0, 0) ushr 24)
        assertEquals(4L, service.rasterBuildCount.get(), "only the formerly empty tile and its parent changed")
    }

    @Test fun `bounded background warm-up yields to a requested tile and visits each ancestor once`() {
        val st = store()
        st.putAll(List(4) { sc(64 * it, 0, 64) }, 1)
        val view = st.view()
        val tile = OverviewTiles.Tile(0, 6, 0)
        val etag = OverviewTiles.etag("res1", tile, OverviewTiles.members(view, tile))
        val seen = java.util.concurrent.CopyOnWriteArrayList<OverviewTiles.Tile>()
        val threads = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        val first = CountDownLatch(1)
        val resume = CountDownLatch(1)
        val last = CountDownLatch(1)
        OverviewService(temp.resolve("warm"), threads = 1).use { service ->
            service.beforeJob = { thread, t ->
                threads.add(thread)
                seen += t
                if (seen.size == 1) {
                    first.countDown()
                    resume.await(10, TimeUnit.SECONDS)
                }
                if (t.level == OverviewTiles.MAX_LEVEL) last.countDown()
            }
            try {
                service.warm("w", st)
                assertTrue(first.await(10, TimeUnit.SECONDS))
                assertEquals(0, service.queuedJobs)
                val result = service.image("w", st, view, tile, etag, OverviewService.Colors("res1", colors), 0)
                assertEquals(OverviewService.Result.Busy, result)
                assertEquals(1, service.queuedJobs)
            } finally {
                resume.countDown()
            }
            assertTrue(last.await(15, TimeUnit.SECONDS))
            assertEquals(tile, seen[1])
            assertEquals(listOf(1, 0, 1, 1, 1, 2, 2, 3, 4, 5, 6, 7), seen.map { it.level })
            assertEquals(seen.size, seen.distinct().size)
            assertTrue(threads.all { it.startsWith("YuiAtlas-overview-") })
        }
    }

    @Test fun `a reload reuses the disk cache without rebuilding rasters`() {
        val first = store("w1")
        first.putAll(listOf(sc(0, 0, 64), sc(40, 0, 64)), 1)
        val (_, probe, _) = serve(first)
        val before = probe.exchange("GET", path(2, 0, 0)).body()
        // a plugin reload: new HTTP server and a new service (empty memory) on the same cache directory
        val service2 = OverviewService(temp.resolve("overview"))
        val builds2 = service2.builds()
        val (_, probe2, _) = serve(first, service2)
        val after = probe2.exchange("GET", path(2, 0, 0))
        assertEquals(200, after.statusCode())
        assertEquals(before.toList(), after.body().toList())
        assertEquals(emptyList(), builds2.toList())
    }

    @Test fun `a rebuilt world with the same frame bytes but another palette never reuses the old disk images`() {
        // Same world id and cache directory, identical LOD2 frame bytes (id 0 everywhere), different palettes.
        val a = store("a").also { it.putAll(listOf(sc(0, 0, 64, "minecraft:stone")), 1) }
        val (sa, pa, svcA) = serve(a)
        assertEquals(0x8c808080.toInt(), ImageIO.read(pa.exchange("GET", path(0, 0, 0)).body().inputStream()).getRGB(3, 3))
        sa.close(); svcA.close()
        val b = store("b").also { it.putAll(listOf(sc(0, 0, 64, "minecraft:water")), 1) }
        val (_, pb, _) = serve(b, OverviewService(temp.resolve("overview")))
        val water = ImageIO.read(pb.exchange("GET", path(0, 0, 0)).body().inputStream()).getRGB(3, 3)
        assertEquals(0x8c578be9.toInt(), water)
    }

    @Test fun `legacy unversioned image keys are replaced without rebuilding the grid`() {
        val st = store().also { it.putAll(listOf(sc(0, 0, 64, slope = true)), 1) }
        val (server, probe, old) = serve(st)
        assertEquals(200, probe.exchange("GET", path(0, 0, 0)).statusCode())
        server.close(); old.close()
        val file = temp.resolve("overview/world/0/0.0.img")
        val current = Files.readAllBytes(file)
        // Restore the old gridKey:colorsHash header, retaining a valid image and CRC.
        val prefix = "yuiatlas-overview-v3:"
        assertEquals(prefix, String(current, 6, prefix.length, UTF_8))
        val legacy = current.copyOfRange(0, 6) + current.copyOfRange(6 + prefix.length, current.size)
        val header = java.nio.ByteBuffer.wrap(legacy).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        header.putShort(4, (header.getShort(4) - prefix.length).toShort())
        Files.write(file, legacy)

        val service = OverviewService(temp.resolve("overview"))
        val builds = service.builds()
        val (_, fresh, _) = serve(st, service)
        assertEquals(200, fresh.exchange("GET", path(0, 0, 0)).statusCode())
        assertTrue(current.contentEquals(Files.readAllBytes(file)))
        assertTrue(builds.isEmpty())
    }

    @Test fun `YOV2 images and rasters are rebuilt on demand even with matching keys`() {
        val st = store().also { it.putAll(listOf(sc(0, 0, 64)), 1) }
        val (server, probe, old) = serve(st)
        assertEquals(200, probe.exchange("GET", path(0, 0, 0)).statusCode())
        server.close(); old.close()
        val files = listOf("grid", "img").map { temp.resolve("overview/world/0/0.0.$it") }
        for (file in files) {
            val bytes = Files.readAllBytes(file)
            assertEquals("YOV3", String(bytes, 0, 4, UTF_8))
            bytes[3] = '2'.code.toByte()
            Files.write(file, bytes)
        }
        val service = OverviewService(temp.resolve("overview"))
        val builds = service.builds()
        val (_, fresh, _) = serve(st, service)
        val image = ImageIO.read(fresh.exchange("GET", path(0, 0, 0)).body().inputStream())
        assertEquals(140, image.getRGB(3, 3) ushr 24)
        assertEquals(listOf("0/0/0"), builds.toList())
        for (file in files) assertEquals("YOV3", String(Files.readAllBytes(file), 0, 4, UTF_8))
    }

    @Test fun `corrupt cache files are rebuilt instead of served`() {
        val st = store()
        st.putAll(listOf(sc(0, 0, 64), sc(40, 0, 64), sc(0, 40, 64), sc(40, 40, 64)), 1)
        val (s1, p1, svc1) = serve(st)
        val good = p1.exchange("GET", path(1, 0, 0)).body()
        s1.close(); svc1.close()
        val dir = temp.resolve("overview").resolve("world")
        java.nio.file.Files.walk(dir).use { files ->
            files.filter { java.nio.file.Files.isRegularFile(it) }.forEach { f ->
                val bytes = java.nio.file.Files.readAllBytes(f)
                java.nio.file.Files.write(f, bytes.copyOf(bytes.size - 7)) // truncated tail, header and key intact
            }
        }
        val svc2 = OverviewService(temp.resolve("overview"))
        val builds = svc2.builds()
        val (_, p2, _) = serve(st, svc2)
        val again = p2.exchange("GET", path(1, 0, 0))
        assertEquals(200, again.statusCode())
        assertEquals(good.toList(), again.body().toList())
        assertEquals("1/0/0", builds.first()) // nothing usable on disk: the whole subtree is rebuilt
        assertTrue(builds.containsAll(listOf("0/0/0", "0/1/0", "0/0/1", "0/1/1")))
    }

    @Test fun `shard changes during a build never stretch the wait beyond one budget`() {
        val st = store()
        st.putAll(listOf(sc(0, 0, 64)), 1)
        val service = OverviewService(temp.resolve("overview"))
        var height = 65
        // every build sleeps just under the wait budget, then the shard changes under it (→ stale, retried)
        service.beforeJob = { _, _ -> Thread.sleep(280); synchronized(this) { st.putAll(listOf(sc(1, 0, height++)), 2) } }
        val (server, probe, _) = serve(st, service)
        server.worlds.overviewWaitMillis = 300
        val t0 = System.nanoTime()
        assertEquals(503, probe.exchange("GET", path(0, 0, 0)).statusCode())
        val ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0)
        assertTrue(ms < 650, "waited $ms ms") // three full waits would be ~900 ms
    }
}
