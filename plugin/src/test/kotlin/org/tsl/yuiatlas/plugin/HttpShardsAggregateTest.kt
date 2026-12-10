package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardMeta
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder.LITTLE_ENDIAN
import java.nio.file.Files
import java.nio.file.Path
import kotlin.random.Random
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** [HttpShards.writeAggregate] / [HttpShards.YcrWriter] 纯函数回归：内存与临时文件两条路径字节一致、全局有序、异常清理 */
class HttpShardsAggregateTest {
    @TempDir lateinit var temp: Path

    private fun spillDir(): Path = Files.createDirectories(temp.resolve("spill"))
    private fun files(dir: Path): Int = Files.list(dir).use { it.count().toInt() }

    private fun meta(sx: Int, sz: Int, count: Int) = ShardMeta(sx, sz, "\"$sx/$sz\"", 1, count, 0, 0)

    private fun coordsOf(cells: List<Pair<Int, Int>>): HttpShards.Coords {
        val s = cells.sortedWith(compareBy({ it.first }, { it.second }))
        return HttpShards.Coords(IntArray(s.size) { s[it].first }, IntArray(s.size) { s[it].second })
    }

    /** 每个分片随机一部分格子；含负坐标、同列多分片、一个稠密大列 */
    private fun world(seed: Int): Map<Pair<Int, Int>, HttpShards.Coords> {
        val rnd = Random(seed)
        val keys = listOf(-3 to 2, -1 to -1, 0 to -5, 0 to 0, 0 to 1, 0 to 7, 2 to 0, 5 to -2, 5 to 3)
        return keys.associateWith { (sx, sz) ->
            val density = if (sx == 0) 0.6 else 0.05
            val cells = ArrayList<Pair<Int, Int>>()
            for (r in 0 until SHARD_SPAN) for (c in 0 until SHARD_SPAN) {
                if (rnd.nextDouble() < density) cells += (sx * SHARD_SPAN + r) to (sz * SHARD_SPAN + c)
            }
            coordsOf(cells)
        }
    }

    private fun decode(body: ByteArray): List<Pair<Int, Int>> {
        val b = ByteBuffer.wrap(body).order(LITTLE_ENDIAN)
        assertEquals(HttpShards.YCR1_MAGIC, b.int)
        val n = b.int
        assertEquals(HttpShards.ycrSize(n.toLong()), body.size.toLong())
        var x = 0
        var z = 0
        return List(n) {
            x += b.int
            z += b.int
            x to z
        }
    }

    private class Run(val bytes: ByteArray, val loads: List<Pair<Int, Int>>, val filesDuringLoad: List<Int>)

    private fun aggregate(
        world: Map<Pair<Int, Int>, HttpShards.Coords>, columnMemory: Long, dir: Path,
        metas: Collection<ShardMeta> = world.map { (k, c) -> meta(k.first, k.second, c.size) },
    ): Run {
        val out = ByteArrayOutputStream()
        val loads = ArrayList<Pair<Int, Int>>()
        val seen = ArrayList<Int>()
        HttpShards.writeAggregate(out, metas.shuffled(Random(7)), chunk = 64, columnMemoryBytes = columnMemory, spillDir = dir) { m ->
            loads += m.x to m.z
            seen += files(dir)
            world.getValue(m.x to m.z)
        }
        return Run(out.toByteArray(), loads, seen)
    }

    @Test fun `memory and spill paths emit identical globally sorted YCR1 and load each shard once in order`() {
        val w = world(1)
        val dir = spillDir()
        val expected = w.values.flatMap { c -> List(c.size) { c.x[it] to c.z[it] } }.sortedWith(compareBy({ it.first }, { it.second }))
        val order = w.keys.sortedWith(compareBy({ it.first }, { it.second }))

        val mem = aggregate(w, Long.MAX_VALUE, dir)
        assertEquals(expected, decode(mem.bytes))
        assertEquals(order, mem.loads)
        assertTrue(mem.filesDuringLoad.all { it == 0 }, "memory path never touches disk")

        val spill = aggregate(w, 0, dir)
        assertContentEquals(mem.bytes, spill.bytes)
        assertEquals(order, spill.loads)
        assertTrue(spill.filesDuringLoad.all { it == 1 }, "spill path reuses one temp file: ${spill.filesDuringLoad}")

        // 只有稠密的 sx=0 列超过阈值
        val bigColumn = 4L * w.filterKeys { it.first == 0 }.values.sumOf { it.size }
        val mixed = aggregate(w, bigColumn - 1, dir)
        assertContentEquals(mem.bytes, mixed.bytes)
        assertEquals(order.map { if (it.first == 0) 1 else if (it.first < 0) 0 else 1 }, mixed.filesDuringLoad, "file opens at the first big column and stays until the end")
        assertEquals(0, files(dir), "temp file removed")
    }

    @Test fun `gzip wraps the same stream and an empty world is a bare header`() {
        val w = world(2)
        val raw = aggregate(w, 0, spillDir()).bytes
        val metas = w.map { (k, c) -> meta(k.first, k.second, c.size) }
        val gz = HttpShards.encode(gzip = true, chunk = 64) { out ->
            HttpShards.writeAggregate(out, metas, 64, 0, spillDir()) { w.getValue(it.x to it.z) }
        }
        assertContentEquals(raw, gunzip(gz))
        assertContentEquals(HttpShards.encode(gzip = false, chunk = 64) { HttpShards.writeAggregate(it, metas, 64, 0, spillDir()) { m -> w.getValue(m.x to m.z) } }, raw)

        val empty = ByteArrayOutputStream().also { HttpShards.writeAggregate(it, emptyList(), 64, 0, spillDir()) { error("no shards") } }
        assertEquals(emptyList<Pair<Int, Int>>(), decode(empty.toByteArray()))
        assertEquals(0, files(spillDir()))
    }

    @Test fun `load failure midway propagates and deletes the spill file`() {
        val w = world(3)
        val dir = spillDir()
        var calls = 0
        val metas = w.map { (k, c) -> meta(k.first, k.second, c.size) }
        val e = assertFailsWith<IllegalStateException> {
            HttpShards.writeAggregate(ByteArrayOutputStream(), metas, 64, 0, dir) { m ->
                if (++calls == 4) throw IllegalStateException("shard changed")
                assertEquals(1, files(dir))
                w.getValue(m.x to m.z)
            }
        }
        assertEquals("shard changed", e.message)
        assertEquals(0, files(dir))
    }

    @Test fun `count mismatch and coords outside the column fail without leaving files`() {
        val w = world(4)
        val dir = spillDir()
        for (delta in listOf(-1, 1)) for (memory in listOf(0L, Long.MAX_VALUE)) {
            val metas = w.map { (k, c) -> meta(k.first, k.second, c.size + if (k == (0 to 0)) delta else 0) }
            assertFailsWith<IllegalStateException>("delta $delta memory $memory") { aggregate(w, memory, dir, metas) }
            assertEquals(0, files(dir))
        }
        val stray = mapOf((0 to 0) to coordsOf(listOf(SHARD_SPAN to 0)))
        for (memory in listOf(0L, Long.MAX_VALUE)) {
            assertFailsWith<IllegalStateException> { aggregate(stray, memory, dir) }
            assertEquals(0, files(dir))
        }
    }

    @Test fun `ycr writer writes the known count up front and checks it`() {
        val out = ByteArrayOutputStream()
        val w = HttpShards.YcrWriter(out, 3, chunk = 16)
        w.add(-5, 7)
        w.add(Int.MAX_VALUE, Int.MIN_VALUE)
        w.add(Int.MIN_VALUE, Int.MAX_VALUE)
        assertTrue(out.size() > 0 && ByteBuffer.wrap(out.toByteArray()).order(LITTLE_ENDIAN).getInt(4) == 3, "header already flushed with the final count")
        assertFailsWith<IllegalStateException> { w.add(0, 0) }
        w.finish()
        assertEquals(listOf(-5 to 7, Int.MAX_VALUE to Int.MIN_VALUE, Int.MIN_VALUE to Int.MAX_VALUE), decode(out.toByteArray()))
        assertFailsWith<IllegalStateException> { HttpShards.YcrWriter(ByteArrayOutputStream(), 2, 16).apply { add(1, 1) }.finish() }
        assertFailsWith<IllegalArgumentException> { HttpShards.YcrWriter(ByteArrayOutputStream(), Int.MAX_VALUE + 1L, 16) }
    }
}
