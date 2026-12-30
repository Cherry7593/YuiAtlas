package org.tsl.yuiatlas.plugin

import com.google.gson.Gson
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VmapSnapshot
import org.tsl.yuiatlas.core.vmap.WorldView
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.OutputStream
import java.io.StringWriter
import java.nio.ByteBuffer
import java.nio.ByteOrder.LITTLE_ENDIAN
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardOpenOption.READ
import java.nio.file.StandardOpenOption.WRITE
import java.util.zip.GZIPOutputStream

/**
 * 分片存储相关 HTTP 纯逻辑（不碰 socket）：分片坐标解析、LOD0 坐标读取、YCR1 编码、世界级聚合、`/shards` JSON。
 * 分片 `(sx, sz)` 覆盖超区块 `scX ∈ [sx*SHARD_SPAN, (sx+1)*SHARD_SPAN)`（z 同理），即 `sx = floorDiv(scX, SHARD_SPAN)`。
 */
internal object HttpShards {
    /** ASCII `YCR1`（小端 u32） */
    const val YCR1_MAGIC = 0x31524359

    val SHARD_MIN: Int = Math.floorDiv(Int.MIN_VALUE, SHARD_SPAN)
    val SHARD_MAX: Int = Math.floorDiv(Int.MAX_VALUE, SHARD_SPAN)

    private val GSON = Gson()

    init {
        // /macro 的 span(8|16) 必须整除分片边长，一个大块才恰落在一个分片内
        check(SHARD_SPAN > 0 && SHARD_SPAN % 16 == 0) { "SHARD_SPAN must be a positive multiple of 16" }
    }

    /** query 里的分片坐标；非规范十进制或超出 i32 超区块可达范围时 null（→ 400） */
    fun parseShard(raw: String): Int? =
        raw.queryInt()?.takeIf { it in SHARD_MIN..SHARD_MAX }

    fun shardOf(sc: Int): Int = Math.floorDiv(sc, SHARD_SPAN)
    fun shardOf(sc: Long): Int = Math.floorDiv(sc, SHARD_SPAN.toLong()).toInt()

    fun shardSlot(world: String, sx: Int, sz: Int): String = "$world\u0000$sx\u0000$sz"

    /** MacroTiles.Index 的列式数组估算：每条目 5 个 int + 1 个 long */
    fun indexWeight(indexCount: Int): Long = 28L * indexCount + 512

    /** 把 [write] 的输出收进字节数组；[gzip] 时边写边压缩 */
    fun encode(gzip: Boolean, chunk: Int, write: (OutputStream) -> Unit): ByteArray {
        val bos = ByteArrayOutputStream(maxOf(256, chunk))
        (if (gzip) GZIPOutputStream(bos, chunk) else bos).use(write)
        return bos.toByteArray()
    }

    fun tempFile(dir: Path?, prefix: String): Path =
        if (dir == null) Files.createTempFile(prefix, ".tmp") else Files.createTempFile(dir, prefix, ".tmp")

    // ---------------------------------------------------------------- 坐标与 YCR1

    /** 一个快照的 LOD0 超区块坐标，按 (x, z) 有符号升序；构建后不再修改 */
    class Coords(val x: IntArray, val z: IntArray) {
        val size: Int get() = x.size
        val weight: Long get() = 8L * x.size + 64
    }

    /**
     * 按块读取目录的 LOD0 前缀（目录按 lod, scX, scZ 升序），遇到首个非 0 lod 即停。
     * [shard] 非空时校验每个坐标都在该分片内；乱序或越界抛异常，保证后续归并可信。
     */
    fun readLod0(s: VmapSnapshot, shard: Pair<Int, Int>?, chunk: Int): Coords {
        val h = s.header
        val per = maxOf(1, chunk / VMAP_ENTRY_SIZE)
        var xs = IntArray(minOf(h.indexCount, 4096).coerceAtLeast(1))
        var zs = IntArray(xs.size)
        var n = 0
        var i = 0
        scan@ while (i < h.indexCount) {
            val k = minOf(per, h.indexCount - i)
            val size = k * VMAP_ENTRY_SIZE
            val bytes = s.read(h.indexOffset + i.toLong() * VMAP_ENTRY_SIZE, size)
            if (bytes.size != size) throw EOFException("short index read")
            val b = ByteBuffer.wrap(bytes).order(LITTLE_ENDIAN)
            for (j in 0 until k) {
                val at = j * VMAP_ENTRY_SIZE
                if (bytes[at + 8].toInt() != 0) break@scan
                val x = b.getInt(at)
                val z = b.getInt(at + 4)
                if (n > 0) check(xs[n - 1] < x || (xs[n - 1] == x && zs[n - 1] < z)) { "unsorted VMAP index" }
                if (shard != null) check(shardOf(x) == shard.first && shardOf(z) == shard.second) { "VMAP coords outside shard" }
                if (n == xs.size) {
                    xs = xs.copyOf(n * 2)
                    zs = zs.copyOf(n * 2)
                }
                xs[n] = x
                zs[n] = z
                n++
            }
            i += k
        }
        return if (n == xs.size) Coords(xs, zs) else Coords(xs.copyOf(n), zs.copyOf(n))
    }

    fun ycrSize(count: Long): Long = 8 + 8 * count

    /**
     * YCR1 流式写入：count 预先已知，构造时直接写头（不回填）；之后逐个 [add]（i32 回绕差分），[finish] 核对数量。
     * 只刷到 [out]，不关闭它。
     */
    class YcrWriter(private val out: OutputStream, private val count: Long, chunk: Int) {
        private val buf = ByteBuffer.allocate(maxOf(16, chunk / 8 * 8)).order(LITTLE_ENDIAN)
        private var written = 0L
        private var px = 0
        private var pz = 0

        init {
            require(count in 0..Int.MAX_VALUE.toLong()) { "YCR1 count out of range: $count" }
            buf.putInt(YCR1_MAGIC).putInt(count.toInt())
        }

        fun add(x: Int, z: Int) {
            check(written < count) { "more coords than the announced $count" }
            if (buf.remaining() < 8) drain()
            buf.putInt(x - px).putInt(z - pz)
            px = x
            pz = z
            written++
        }

        fun finish() {
            check(written == count) { "expected $count coords, got $written" }
            drain()
        }

        private fun drain() {
            out.write(buf.array(), 0, buf.position())
            buf.clear()
        }
    }

    fun writeYcr(out: OutputStream, c: Coords, chunk: Int) {
        val w = YcrWriter(out, c.size.toLong(), minOf(chunk.toLong(), ycrSize(c.size.toLong())).toInt())
        for (i in 0 until c.size) w.add(c.x[i], c.z[i])
        w.finish()
    }

    // ---------------------------------------------------------------- 世界级聚合

    /**
     * 把 [shards] 的 LOD0 坐标按 (x, z) 全局升序写成一个 YCR1；count 取元数据之和，写完核对。
     *
     * 按分片列（同 sx，按 sz 升序）处理，每次只 [load] 一个分片：同一行（同 x）各分片的 z 区间互不相交且随 sz 递增，
     * 所以列内按「行 → 分片」依次输出即全局有序。列内 z 总量 ≤ [columnMemoryBytes] 时留在堆上；否则顺序追加到
     * [spillDir] 下一个临时文件（各大列复用），输出时按行定位读回，堆上只留每分片 SHARD_SPAN+1 个行起点，
     * 每个坐标只写一次、读一次。临时文件在返回或抛出前关闭并删除。
     */
    fun writeAggregate(
        out: OutputStream,
        shards: Collection<ShardMeta>,
        chunk: Int,
        columnMemoryBytes: Long,
        spillDir: Path?,
        load: (ShardMeta) -> Coords,
    ) {
        val sorted = shards.sortedWith(compareBy({ it.x }, { it.z }))
        val ycr = YcrWriter(out, sorted.sumOf { it.count.toLong() }, chunk)
        var spill: Path? = null
        var channel: FileChannel? = null
        try {
            var i = 0
            while (i < sorted.size) {
                val sx = sorted[i].x
                var j = i
                var n = 0L
                while (j < sorted.size && sorted[j].x == sx) n += sorted[j++].count
                var ch: FileChannel? = null
                if (4 * n > columnMemoryBytes) {
                    if (channel == null) {
                        val path = tempFile(spillDir, "yuiatlas-column-")
                        spill = path
                        channel = FileChannel.open(path, READ, WRITE)
                    }
                    ch = channel!!.truncate(0)
                }
                val column = Column(sx, ch)
                for (k in i until j) column.add(load(sorted[k]))
                column.drainTo(ycr)
                i = j
            }
            ycr.finish()
        } finally {
            channel?.let { runCatching { it.close() } }
            spill?.let { runCatching { Files.deleteIfExists(it) } }
        }
    }

    /** 一个分片列的 z 值（分片按 sz 升序依次 [add]）与每分片的行起点；[spill] 非空时 z 值放在该文件里 */
    private class Column(sx: Int, private val spill: FileChannel?) {
        private val x0 = sx.toLong() * SHARD_SPAN
        private var z = IntArray(if (spill == null) 256 else 0)
        private var size = 0L
        private var starts = LongArray(4 * (SHARD_SPAN + 1))
        private var shards = 0
        private val io = if (spill == null) null else ByteBuffer.allocate(4 * SHARD_SPAN * SHARD_SPAN).order(LITTLE_ENDIAN)

        fun add(c: Coords) {
            val at = shards * (SHARD_SPAN + 1)
            if (at + SHARD_SPAN + 1 > starts.size) starts = starts.copyOf(starts.size * 2)
            var i = 0
            for (r in 0..SHARD_SPAN) {
                starts[at + r] = size + i
                while (r < SHARD_SPAN && i < c.size && c.x[i] - x0 == r.toLong()) i++
            }
            check(i == c.size) { "shard coords outside its column or unsorted" }
            shards++
            if (spill == null) {
                val end = size.toInt() + c.size
                if (end > z.size) z = z.copyOf(maxOf(end, z.size * 2))
                System.arraycopy(c.z, 0, z, size.toInt(), c.size)
            } else {
                val buf = io!!
                var p = 0
                while (p < c.size) {
                    val k = minOf(c.size - p, buf.capacity() / 4)
                    buf.clear()
                    for (q in p until p + k) buf.putInt(c.z[q])
                    buf.flip()
                    var pos = 4 * (size + p)
                    while (buf.hasRemaining()) pos += spill.write(buf, pos)
                    p += k
                }
            }
            size += c.size
        }

        fun drainTo(w: YcrWriter) {
            for (r in 0 until SHARD_SPAN) {
                val x = (x0 + r).toInt()
                for (k in 0 until shards) {
                    val from = starts[k * (SHARD_SPAN + 1) + r]
                    val to = starts[k * (SHARD_SPAN + 1) + r + 1]
                    if (from == to) continue
                    if (spill == null) {
                        for (p in from.toInt() until to.toInt()) w.add(x, z[p])
                        continue
                    }
                    val buf = io!!
                    buf.clear().limit((4 * (to - from)).toInt())
                    var pos = 4 * from
                    while (buf.hasRemaining()) {
                        val n = spill.read(buf, pos)
                        if (n < 0) throw EOFException("column spill truncated")
                        pos += n
                    }
                    buf.flip()
                    while (buf.hasRemaining()) w.add(x, buf.getInt())
                }
            }
        }
    }

    // ---------------------------------------------------------------- 分片清单

    /**
     * `GET /api/v1/worlds/{world}/shards` 正文：`{shardSpan, worldEtag, paletteEtag, shards:[{x, z, etag, count}]}`，
     * 分片按 (x, z) 升序；ETag 字段是含双引号的原样 HTTP 强 ETag，可直接放进 If-Match。
     */
    fun manifest(view: WorldView): String {
        // Stream into one buffer instead of retaining a tree of JSON objects for the entire world.
        // Approx. 108 chars per row with a quoted SHA-256 tag; cap speculative allocation.
        val out = StringWriter(256 + 108 * view.shards.size.coerceAtMost(65_536))
        GSON.newJsonWriter(out).use { json ->
            json.beginObject()
            json.name("shardSpan").value(SHARD_SPAN.toLong())
            json.name("worldEtag").value(view.etag)
            json.name("paletteEtag").value(view.paletteEtag)
            json.name("shards").beginArray()
            for (m in view.shards.values.sortedWith(compareBy({ it.x }, { it.z }))) {
                json.beginObject()
                json.name("x").value(m.x.toLong())
                json.name("z").value(m.z.toLong())
                json.name("etag").value(m.etag)
                json.name("count").value(m.count.toLong())
                json.endObject()
            }
            json.endArray().endObject()
        }
        return out.toString()
    }
}
