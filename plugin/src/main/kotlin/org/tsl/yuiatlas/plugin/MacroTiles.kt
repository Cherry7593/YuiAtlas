package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VmapSnapshot
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.CRC32

/**
 * `GET /api/v1/worlds/{world}/macro` 的纯逻辑：参数校验、按快照缓存的 LOD1..4 目录索引、`YMCR` v1 帧头编码。
 *
 * YMCR v1（全小端）：18 字节头 `"YMCR" u8 version=1, u8 lod, u8 span, u8 0, i32 mx, i32 mz, u16 count`，
 * 随后 count 条 `u8 localScX, u8 localScZ, u32 compressedSize, u32 uncompressedSize, u32 crc32, bytes[compressedSize]`。
 * 帧字节是 VMAP 文件中的原 Zstd 帧，服务端不解压也不重压。
 *
 * 同一索引也服务 `GET /api/v1/worlds/{world}/frame?lod=&x=&z=`（单帧，LOD0..4）：
 * 正文为 8 字节头 `u32 uncompressedSize, u32 crc32`（小端），随后 `compressedSize` 字节原帧；快照中不存在该帧时 204。
 */
internal object MacroTiles {
    const val MAGIC = "YMCR"
    const val VERSION = 1
    const val HEADER_SIZE = 18
    const val RECORD_HEADER_SIZE = 14
    /** 单次聚合响应上限（含头）；超出返回 413 */
    const val MAX_RESPONSE = 16L * 1024 * 1024
    /** 整包（含头）≤ 该字节数的小包在内存编码并入有界缓存，更大的继续从快照流式输出 */
    const val SMALL_RESPONSE = 128L * 1024
    /** 与 VMAP v1 单帧上限一致 */
    private const val MAX_FRAME = 64 * 1024 * 1024
    private const val VMAP_HEADER = 128L
    val LODS = setOf(1, 2, 3, 4)
    val SPANS = setOf(8, 16)
    /** 单帧响应头：`u32 uncompressedSize, u32 crc32`（小端） */
    const val FRAME_HEADER_SIZE = 8
    val FRAME_LODS = 0..4

    /** 单帧查询：(lod, scX, scZ) */
    data class FrameQuery(val lod: Int, val x: Int, val z: Int)

    data class Query(val lod: Int, val mx: Int, val mz: Int, val span: Int) {
        val minScX: Long get() = mx.toLong() * span
        val minScZ: Long get() = mz.toLong() * span
    }

    private fun Map<String, String>.int(name: String): Int? = this[name]?.queryInt(allowNegativeZero = true)

    /** `/frame` 严格解析：`lod` 0..4，`x`/`z` 为 i32 十进制；否则 null（→ 400） */
    fun parseFrame(query: Map<String, String>): FrameQuery? {
        val lod = query.int("lod")?.takeIf { it in FRAME_LODS } ?: return null
        val x = query.int("x") ?: return null
        val z = query.int("z") ?: return null
        return FrameQuery(lod, x, z)
    }

    /** 严格解析；任一参数缺失、非十进制、越界或不在白名单内时返回 null（→ 400） */
    fun parse(query: Map<String, String>): Query? {
        val lod = query.int("lod")?.takeIf { it in LODS } ?: return null
        val span = query.int("span")?.takeIf { it in SPANS } ?: return null
        val mx = query.int("mx") ?: return null
        val mz = query.int("mz") ?: return null
        return Query(lod, mx, mz, span)
    }

    /** 一条将要输出的子帧（文件内原字节区间） */
    class Record(val localX: Int, val localZ: Int, val offset: Long, val compressedSize: Int, val uncompressedSize: Int, val crc32: Int)

    /** 快照目录里 LOD0..4 条目的列式副本，每级 (scX, scZ) 升序；按大块范围或单帧坐标二分查询 */
    class Index private constructor(private val levels: Array<Level?>) {
        private class Level(
            val x: IntArray, val z: IntArray, val offset: LongArray,
            val csize: IntArray, val usize: IntArray, val crc: IntArray,
        ) {
            val size get() = x.size
            fun lowerBound(px: Int, pz: Int): Int {
                var lo = 0
                var hi = size
                while (lo < hi) {
                    val mid = (lo + hi) ushr 1
                    val c = if (x[mid] != px) x[mid].compareTo(px) else z[mid].compareTo(pz)
                    if (c < 0) lo = mid + 1 else hi = mid
                }
                return lo
            }
        }

        /** 单帧精确查找；不存在时 null。返回记录的 localX/localZ 恒为 0 */
        fun find(lod: Int, x: Int, z: Int): Record? {
            val level = levels.getOrNull(lod) ?: return null
            val i = level.lowerBound(x, z)
            if (i >= level.size || level.x[i] != x || level.z[i] != z) return null
            return Record(0, 0, level.offset[i], level.csize[i], level.usize[i], level.crc[i])
        }

        /** 大块内实际存在的子超区块，按 (scX, scZ) 升序 */
        fun records(q: Query): List<Record> {
            val level = levels[q.lod] ?: return emptyList()
            val out = ArrayList<Record>()
            val zMin = q.minScZ
            val zMax = zMin + q.span - 1
            for (dx in 0 until q.span) {
                val sx = q.minScX + dx
                if (sx < Int.MIN_VALUE || sx > Int.MAX_VALUE) continue
                if (zMax < Int.MIN_VALUE || zMin > Int.MAX_VALUE) continue
                val x = sx.toInt()
                var i = level.lowerBound(x, zMin.coerceIn(Int.MIN_VALUE.toLong(), Int.MAX_VALUE.toLong()).toInt())
                while (i < level.size && level.x[i] == x && level.z[i] <= zMax) {
                    out += Record(dx, (level.z[i] - zMin).toInt(), level.offset[i], level.csize[i], level.usize[i], level.crc[i])
                    i++
                }
            }
            return out
        }

        companion object {
            /**
             * [bytes] 为快照 `[indexOffset, indexOffset + 40*count)` 的原字节；[payloadEnd] 为帧区末尾（paletteOffset）。
             * CRC、排序、帧大小或偏移不合法时抛 [IllegalArgumentException]，保证已提交的 `Content-Length` 可信。
             */
            fun parse(bytes: ByteArray, count: Int, expectedCrc: Int, payloadEnd: Long): Index {
                require(bytes.size == count * VMAP_ENTRY_SIZE) { "VMAP index length mismatch" }
                val crc = CRC32().apply { update(bytes) }.value.toInt()
                require(crc == expectedCrc) { "VMAP index CRC32 mismatch" }
                val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
                val counts = IntArray(5)
                for (i in 0 until count) {
                    val lod = bytes[i * VMAP_ENTRY_SIZE + 8].toInt() and 0xFF
                    require(lod in 0..4) { "bad VMAP lod" }
                    counts[lod]++
                }
                val levels = arrayOfNulls<Level>(5)
                for (lod in 0..4) if (counts[lod] > 0) {
                    val n = counts[lod]
                    levels[lod] = Level(IntArray(n), IntArray(n), LongArray(n), IntArray(n), IntArray(n), IntArray(n))
                }
                val fill = IntArray(5)
                for (i in 0 until count) {
                    val at = i * VMAP_ENTRY_SIZE
                    val lod = bytes[at + 8].toInt() and 0xFF
                    val level = levels[lod] ?: continue
                    val k = fill[lod]++
                    level.x[k] = b.getInt(at)
                    level.z[k] = b.getInt(at + 4)
                    level.offset[k] = b.getLong(at + 12)
                    level.csize[k] = b.getInt(at + 20)
                    level.usize[k] = b.getInt(at + 24)
                    level.crc[k] = b.getInt(at + 28)
                    require(level.csize[k] in 1..MAX_FRAME && level.usize[k] in 1..MAX_FRAME) { "VMAP frame size out of range" }
                    require(level.offset[k] >= VMAP_HEADER && level.offset[k] <= payloadEnd - level.csize[k]) { "VMAP frame outside payload area" }
                    // The directory is sorted by (lod, scX, scZ); binary search relies on it.
                    if (k > 0) require(level.x[k - 1] < level.x[k] || (level.x[k - 1] == level.x[k] && level.z[k - 1] < level.z[k])) {
                        "unsorted VMAP index"
                    }
                }
                return Index(levels)
            }
        }
    }

    /**
     * 小包缓存槽：`(worldId, shardTag, lod, span, mx, mz)`；另由缓存以快照（分片）ETag 钉版本，
     * 换代/compact 后 ETag 必变，旧字节绝不会被当作新一代发出。[shardTag] 旧单文件世界为 `-`，分片世界为 `sx,sz`。
     */
    fun cacheSlot(world: String, shardTag: String, q: Query): String =
        "mac\u0000$world\u0000$shardTag\u0000${q.lod}\u0000${q.span}\u0000${q.mx}\u0000${q.mz}"

    /** 一条记录的 14 字节头：`u8 localScX, u8 localScZ, u32 compressedSize, u32 uncompressedSize, u32 crc32` */
    fun recordHeader(r: Record, buf: ByteBuffer) {
        buf.put(r.localX.toByte()).put(r.localZ.toByte())
            .putInt(r.compressedSize).putInt(r.uncompressedSize).putInt(r.crc32)
    }

    /** 帧直接读到最终 YMCR 缓冲区，不为每条记录分配头和正文副本。 */
    fun encode(q: Query, records: List<Record>, snapshot: VmapSnapshot): ByteArray =
        encode(q, records, snapshot::readInto)

    internal inline fun encode(q: Query, records: List<Record>, read: (Long, ByteArray, Int, Int) -> Unit): ByteArray {
        val total = responseSize(records)
        require(total <= Int.MAX_VALUE) { "macro packet too large to buffer" }
        val buf = ByteBuffer.allocate(total.toInt()).order(ByteOrder.LITTLE_ENDIAN)
        buf.put(header(q, records.size))
        var first = 0
        while (first < records.size) {
            val start = records[first].offset
            var size = records[first].compressedSize
            var end = first + 1
            while (end < records.size && records[end].offset == start + size) {
                size += records[end++].compressedSize
            }
            // Compact files often have whole runs in wire order. Read once, right-aligned in the
            // final buffer. Moving each frame left never overwrites the next frame. Never read gaps.
            var src = buf.position() + (end - first) * RECORD_HEADER_SIZE
            val bytes = buf.array()
            read(start, bytes, src, size)
            for (i in first until end) {
                val r = records[i]
                recordHeader(r, buf)
                if (src != buf.position()) bytes.copyInto(bytes, buf.position(), src, src + r.compressedSize)
                src += r.compressedSize
                buf.position(buf.position() + r.compressedSize)
            }
            first = end
        }
        check(!buf.hasRemaining()) { "macro packet length mismatch" }
        return buf.array()
    }

    /** 整个响应的字节数（头 + 全部记录） */
    fun responseSize(records: List<Record>): Long =
        HEADER_SIZE + records.sumOf { RECORD_HEADER_SIZE.toLong() + it.compressedSize }

    /** 单帧响应头 */
    fun frameHeader(r: Record, payloadSize: Int = 0): ByteArray =
        ByteBuffer.allocate(FRAME_HEADER_SIZE + payloadSize).order(ByteOrder.LITTLE_ENDIAN)
            .putInt(r.uncompressedSize).putInt(r.crc32).array()

    fun header(q: Query, count: Int): ByteArray {
        require(count in 0..q.span * q.span)
        return ByteBuffer.allocate(HEADER_SIZE).order(ByteOrder.LITTLE_ENDIAN).apply {
            put(MAGIC.toByteArray(Charsets.US_ASCII))
            put(VERSION.toByte()); put(q.lod.toByte()); put(q.span.toByte()); put(0)
            putInt(q.mx); putInt(q.mz); putShort(count.toShort())
        }.array()
    }

}
