package org.tsl.yuiatlas.core.vmap

import com.sun.management.ThreadMXBean
import org.junit.jupiter.api.Timeout
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.SurfaceExtractor
import org.tsl.yuiatlas.core.nbt.RegionReader
import java.lang.management.ManagementFactory
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat
import kotlin.test.Test

/** Opt-in full-region measurements, never a wall-clock assertion. See addons/rust/TESTING.md. */
@EnabledIfEnvironmentVariable(named = "YUIATLAS_BENCH_MCA", matches = ".+")
class PipelineBenchmark {
    private val bean = ManagementFactory.getThreadMXBean() as ThreadMXBean

    private fun <T> measure(label: String, fn: () -> T): T {
        val samples = List(10) {
            val before = bean.currentThreadAllocatedBytes
            val cpu = bean.currentThreadCpuTime
            val start = System.nanoTime()
            val result = fn()
            val elapsed = System.nanoTime() - start
            java.lang.ref.Reference.reachabilityFence(result)
            Triple(elapsed, bean.currentThreadAllocatedBytes - before, bean.currentThreadCpuTime - cpu)
        }.drop(3)
        println("bench $label ms=${samples.map { it.first }.sorted()[3] / 1e6} " +
            "cpuMs=${samples.map { it.third }.sorted()[3] / 1e6} bytes=${samples.map { it.second }.sorted()[3]}")
        return fn()
    }

    @Test @Timeout(180) fun pipeline() {
        val mca = Path.of(System.getenv("YUIATLAS_BENCH_MCA"))
        val chunks = measure("read") {
            val reader = RegionReader(mca)
            reader.readAll().also { check(it.size == 1024 && reader.errors.isEmpty()) }
        }
        fun extract(d: Dimension) = SurfaceExtractor(ExtractConfig(dimension = d)).let { ex ->
            List(64) { ex.extract(it % 8, it / 8, chunks) }
        }
        val data = measure("surface") { extract(Dimension.OVERWORLD) }
        fun encode(d: Dimension): List<ByteArray> {
            val p = Palette()
            val tiles = if (d == Dimension.OVERWORLD) data else extract(d)
            return tiles.flatMap { tile ->
                listOf(Payload.sections(tile.sections, p)) + tile.lods.mapIndexed { i, g -> Payload.grid(i + 1, g, p) }
            } + listOf(p.encode())
        }
        val raw = measure("encode") { encode(Dimension.OVERWORLD) }.dropLast(1)
        val packed = measure("pack") { raw.map(::pack) }
        val restored = measure("unpack") { packed.mapIndexed { i, b -> unpack(b, raw[i].size) } }
        check(restored.indices.all { raw[it].contentEquals(restored[it]) })
        println("bench raw=${raw.sumOf { it.size }} packed=${packed.sumOf { it.size }}")
        val dir = Files.createTempDirectory("pipeline")
        try {
            var n = 0
            val store = measure("publish") {
                ShardedVmapStore(dir.resolve((n++).toString())).also { it.putAll(data, 1) }
            }
            measure("unchanged") { check(!store.putAllChanges(data, 2).published) }
            println("bench store=${store.view().totalFileBytes}")
            val plain = VmapStore(dir.resolve("plain.vmap")).also { it.putAll(data, 1) }
            measure("plain-unchanged") { check(!plain.putAllChanges(data, 2).published) }
        } finally {
            dir.toFile().deleteRecursively()
        }
        for (d in Dimension.entries) {
            val digest = MessageDigest.getInstance("SHA-256")
            encode(d).forEach { digest.update(it) }
            println("bench $d raw+palette=${HexFormat.of().formatHex(digest.digest())}")
        }
    }
}
