package org.tsl.yuiatlas.plugin

import com.sun.management.ThreadMXBean
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.LodGrid
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.overview.OverviewColors
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.io.OutputStream
import java.lang.management.ManagementFactory
import java.net.Socket
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

/** Opt-in only: YUIATLAS_PERF=1 build-gate ./gradlew :plugin:test --tests '*TransferPerfTest' --rerun --info */
@EnabledIfEnvironmentVariable(named = "YUIATLAS_PERF", matches = "1")
class TransferPerfTest {
    @TempDir lateinit var temp: Path
    private val bean = ManagementFactory.getThreadMXBean() as ThreadMXBean
    private val chunk = SuperChunkData(0, 0, emptyList(), (1..4).map { lod ->
        val n = (64 shr lod) * (64 shr lod)
        LodGrid(IntArray(n) { 60 + (it * 17 % 29) }, List(n) { "minecraft:stone" },
            List(n) { "minecraft:plains" }, ByteArray(n) { 0xf0.toByte() })
    })
    private val colors = OverviewService.Colors("res1", OverviewColors.parse(
        """{"version":1,"states":{"minecraft:stone":[8421504,0,16777215,0]},"biomes":{},"default":[9551193,7842607,10526825,4159204]}""",
    ))

    // Median of batches after two warm-up batches. Do not assert wall-clock thresholds on shared machines.
    private fun measure(name: String, batch: Int, local: Boolean = true, run: () -> Int) {
        var sink = 0L
        val samples = List(7) {
            val bytes = bean.currentThreadAllocatedBytes
            val start = System.nanoTime()
            repeat(batch) { sink += run() }
            val ns = System.nanoTime() - start
            ns / batch to (bean.currentThreadAllocatedBytes - bytes) / batch
        }.drop(2)
        val alloc = if (local) "${samples.map { it.second }.sorted()[2]} B/op" else ""
        println("T830 $name ${samples.map { it.first }.sorted()[2]} ns/op $alloc checksum=$sink")
    }

    @Test fun transport() {
        val store = ShardedVmapStore(temp.resolve("map"))
        val n = 96
        store.putAll(List(n) { chunk.copy(scX = it * SHARD_SPAN) }, 1)
        val api = object : AtlasApi {
            override fun meta() = "{}"
            override fun status() = "{}"
            override fun players() = "[]"
            override fun snapshot() = "{}"
            override fun markers(world: String) = "[]"
            override fun map(world: String) = store
            override fun baked() = error("not requested")
        }
        AtlasHttpServer("127.0.0.1", 0, emptyList(), "", null, api).use { server ->
            server.start()
            val cold = AtomicInteger()
            server.worlds.beforeColdBuild = { cold.incrementAndGet() }
            val probe = Probe(server.localPort)
            val gzip = mapOf("Accept-Encoding" to "gzip")
            probe.client.use {
                measure("coords-gzip-96-loopback", 1, local = false) {
                    cold.set(0)
                    (0 until n).sumOf { x ->
                        val r = probe.exchange("GET", "/api/v1/worlds/w/coords?sx=$x&sz=0", gzip)
                        check(r.statusCode() == 200 && r.header("Content-Encoding") == "gzip")
                        r.body().size
                    }
                }
                println("T830 coords cold builds in last sweep=${cold.get()}")
            }
        }
        // Measure cold server allocation alone, not JDK HttpClient or socket costs.
        val limits = HttpLimits()
        val requests = AtomicInteger()
        val input = (0 until n).joinToString("") {
            "GET /coords?sx=$it&sz=0 HTTP/1.1\r\nHost: localhost\r\nAccept-Encoding: gzip\r\n\r\n"
        }.byteInputStream()
        val socket = object : Socket() {
            override fun getInputStream() = input
            override fun getOutputStream() = OutputStream.nullOutputStream()
            override fun setSoTimeout(timeout: Int) {}
        }
        socket.use {
            val conn = HttpConnection(socket, limits.chunkSize)
            val parsed = List(n) { HttpRequest.parse(conn.input, limits, System.nanoTime() + 10_000_000_000)!! }
            measure("coords-cold-96-handler", 1) {
                HttpWorldRoutes(api, limits) { true }.use { routes ->
                    for (request in parsed) HttpExchange(conn, requests, { true }, "frame-ancestors 'self'").use { ex ->
                        ex.req = request
                        routes.serve(ex, "w", listOf("coords"))
                        check(ex.committed)
                    }
                    routes.derivedCacheEntries
                }
            }
        }
        measure("warm-submit-96", 1) {
            val stop = CountDownLatch(1)
            OverviewService(temp.resolve("warm"), threads = 1).use { service ->
                service.beforeJob = { _, _ -> stop.await() }
                service.warm("w", store)
                service.directoryReads.get().toInt()
            }
        }
        val shards = (0 until 4096).associate { i ->
            val x = i / 64 - 32; val z = i % 64 - 32
            (x to z) to ShardMeta(x, z, "\"${i.toString(16).padStart(64, '0')}\"", 1, 2500, 1, 1)
        }
        val view = store.view().copy(shards = shards, totalSuperChunks = 4096 * 2500)
        measure("manifest-4096", 8) { HttpShards.manifest(view).toByteArray().size }
    }

    @Test fun macro() {
        val store = VmapStore(temp.resolve("map.vmap"))
        store.putAll(List(256) { chunk.copy(scX = it / 16, scZ = it % 16) }, 1)
        val q = MacroTiles.Query(2, 0, 0, 16)
        for (layout in listOf("append", "compact")) {
            if (layout == "compact") store.compact()
            store.snapshot { s ->
                val h = s.header
                val bytes = s.read(h.indexOffset, h.indexCount * VMAP_ENTRY_SIZE)
                val records = MacroTiles.Index.parse(bytes, h.indexCount, h.indexCrc32, h.paletteOffset).records(q)
                check(records.size == 256 && MacroTiles.responseSize(records) <= MacroTiles.SMALL_RESPONSE)
                measure("macro-256-$layout", 80) { MacroTiles.encode(q, records, s).contentHashCode() }
            }
        }
    }

    @Test fun overview() {
        for (count in listOf(1, 1024, 4096)) {
            val store = ShardedVmapStore(temp.resolve("map-$count"))
            store.putAll(List(count) { chunk.copy(scX = it / 64, scZ = it % 64) }, 1)
            val view = store.view()
            val tile = OverviewTiles.Tile(1, 0, 0)
            val tag = OverviewTiles.etag(colors.hash, tile, OverviewTiles.members(view, tile))
            var i = 0
            var builds = 0L
            val allocations = mutableListOf<Long>()
            measure("overview-L1-$count", 1, local = false) {
                OverviewService(temp.resolve("cache-${count}-${i++}"), threads = 1).use { service ->
                    var id = 0L
                    service.beforeJob = { _, _ -> id = Thread.currentThread().threadId() }
                    val result = service.image("w", store, view, tile, tag, colors, 15_000) as OverviewService.Result.Ready
                    allocations += bean.getThreadAllocatedBytes(id)
                    builds = service.rasterBuildCount.get()
                    result.image.bytes.contentHashCode()
                }
            }
            val files = Files.walk(temp.resolve("cache-$count-0")).use { paths -> paths.filter { Files.isRegularFile(it) }.count() }
            println("T830 overview-$count grids=$builds files=$files workerBytes=${allocations.drop(2).sorted()[2]}")
        }
    }

    @Test fun cooldown() {
        val backoff = LiveRetryBackoff { 100L }
        val worlds = List(8) { "world$it" }
        repeat(16_384) { i ->
            val key = DirtySuperChunkQueue.Key(worlds[i % 8], i / 8, 0)
            repeat(2) { backoff.failed(key, "broken") }
        }
        measure("cooldown-16384-idle", 64) { backoff.takeDue().size }
        measure("cooldown-16384-progress", 16) { worlds.sumOf { backoff.sizeOf(it) } }
    }
}
