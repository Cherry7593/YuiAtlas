package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.Dimension
import java.nio.ByteBuffer

/*
 * Legacy single-file VMAP v1 view (`map.vmap`) over a sharded world, as published by ShardedVmapStore.
 *
 * Virtual layout (a fully standard v1 file, see docs/vmap-spec-v1.md), entirely determined by the published WorldState:
 *   [0,128)                       header: published slot = generation % 2, other slot = same layout at generation-1
 *   [128, paletteOffset)          payload area: CompatLayout segments (each one a contiguous physical range
 *                                 `[phys, phys+len)` of one shard file, served byte-for-byte) and zero-filled holes
 *   [paletteOffset, indexOffset)  the world's global palette frame (WorldView.paletteFrame minus its 8-byte prefix)
 *   [indexOffset, length)         the merged (lod, scX, scZ) directory, generated on demand
 *
 * Append semantics (normal putAll, generation +1): every changed shard's new physical tail is mapped after the
 * previous virtual file end, so the new paletteOffset >= the previous length, every unchanged entry keeps its virtual
 * dataOffset and every byte below the previous paletteOffset is unchanged (old palette/index become zero holes).
 * Compaction, bloat or too many segments rebuild the layout densely (generation +2: legacy clients reset).
 *
 * Determinism: all bytes of one etag follow from the published state plus immutable shard bytes (append-only files,
 * reads pinned to the published shard generation). Caches only memoize; an evicted piece is regenerated identically
 * and re-checked against its CRC. A compaction that removed bytes still needed yields VmapStaleSnapshotException
 * (HTTP 412), never other bytes.
 *
 * Cost per world etag (no per-entry state is kept):
 *  - Header: indexCrc32 is combined from per-(lod, shard column) piece CRCs. Pieces are content-keyed by
 *    (layout epoch, lod, column, shard generations), so after a normal batch only the touched columns' pieces are
 *    regenerated (reading those shards' directory slices); a relayout or restart regenerates all once.
 *    Memory: one piece at a time (column super-chunks x 40 B) + ~100 B per piece key.
 *  - Palette / payload ranges: no directory work at all; payload reads go straight to the shard files.
 *  - Index ranges: the overlapped pieces only, from a 16 MiB LRU or regenerated.
 *  - Above COMPAT_MAX_SUPER_CHUNKS no layout is maintained and requests fail with VmapCompatTooLargeException.
 */

/** Above this many super-chunks the legacy single-file view is refused; clients must use the sharded API. */
internal const val COMPAT_MAX_SUPER_CHUNKS = MAX_ENTRIES / 5 // 200k: the most the existing web M3d decoder can handle

/** Enough to serve HEAD and validators without assembling a merged directory or opening any shards. */
class CompatMetadata internal constructor(val etag: String, val length: Long, val indexSize: Long)

fun ShardedVmapStore.compatMetadata(): CompatMetadata {
    val state = compatState()
    val layout = state.layout ?: throw VmapCompatTooLargeException("World exceeds the legacy map.vmap limit")
    val view = state.view
    val indexSize = view.totalSuperChunks.toLong() * 5 * VMAP_ENTRY_SIZE
    return CompatMetadata(view.etag, layout.payloadEnd + (view.paletteFrame.size - PALETTE_FRAME_PREFIX) + indexSize, indexSize)
}

/** A shard or the world moved to another generation while a compat image/range was being read. Map to HTTP 412. */
class VmapStaleSnapshotException(message: String) : IllegalStateException(message)

/** World is too large for a single-file legacy VMAP. Map to HTTP 413/409 and point clients at the sharded API. */
class VmapCompatTooLargeException(message: String) : IllegalStateException(message)

/**
 * Exposes the current world as one standard VMAP v1 file. The snapshot is only valid inside [action]; reads open
 * the needed shards briefly and fail with [VmapStaleSnapshotException] once a needed shard was compacted.
 */
internal fun <T> ShardedVmapStore.compatSnapshot(action: (VmapSnapshot) -> T): T {
    var image: CompatImage? = null
    for (attempt in 1..BUILD_ATTEMPTS) {
        val state = compatState()
        image = try { compat.image(state) } catch (stale: VmapStaleSnapshotException) {
            if (attempt == BUILD_ATTEMPTS || compatState() === state) throw stale // retry only on a fresher publish
            continue
        }
        break
    }
    val img = image!!
    return action(VmapSnapshot(img.length, img.etag, img.updatedAt, img.header, range = img::readInto))
}

private const val BUILD_ATTEMPTS = 3

/** Per-store memo of the latest compat image and of generated index pieces (both bounded). */
internal class CompatCache(val dimension: Dimension) {
    private val lock = Any()
    @Volatile private var latest: CompatImage? = null
    private val pieces = LinkedHashMap<PieceKey, ByteArray>(64, 0.75f, true)
    private var pieceBytes = 0L

    fun image(state: WorldState): CompatImage {
        latest?.takeIf { it.state === state }?.let { return it }
        synchronized(lock) { // single-flight: concurrent legacy requests for a new state share one build
            latest?.takeIf { it.state === state }?.let { return it }
            return CompatImage.build(state, this, latest).also { latest = it }
        }
    }

    fun piece(key: PieceKey): ByteArray? = synchronized(pieces) { pieces[key] }

    fun remember(key: PieceKey, bytes: ByteArray) {
        if (bytes.size > PIECE_CACHE_BYTES / 4) return
        synchronized(pieces) {
            pieces.put(key, bytes)?.let { pieceBytes -= it.size }
            pieceBytes += bytes.size
            val it = pieces.values.iterator()
            while ((pieceBytes > PIECE_CACHE_BYTES || pieces.size > 64) && it.hasNext()) { pieceBytes -= it.next().size; it.remove() }
        }
    }

    /** Test hook: drops every memo, as memory pressure or a restart of the cache would. */
    internal fun clear() {
        synchronized(lock) { latest = null }
        synchronized(pieces) { pieces.clear(); pieceBytes = 0 }
    }

    private companion object { const val PIECE_CACHE_BYTES = 16L shl 20 }
}

/** Content key of one index piece: the directory slice of lod [lod] of shard column [x] under layout [epoch]. */
internal class PieceKey(val epoch: Long, val lod: Int, val x: Int, private val shards: LongArray) {
    private val hash = (31 * (31 * epoch.hashCode() + lod) + x) * 31 + shards.contentHashCode()
    override fun hashCode() = hash
    override fun equals(other: Any?) = other is PieceKey && other.hash == hash && other.epoch == epoch &&
        other.lod == lod && other.x == x && other.shards.contentEquals(shards)
}

/** Immutable description of one published state's compat file; regenerates index pieces on demand. */
internal class CompatImage private constructor(
    val state: WorldState, private val cache: CompatCache, private val layout: CompatLayout,
    private val shards: Array<ShardEntry>,
    /** Column c spans shards[colStart[c] until colStart[c+1]]; colPrefix[c] = super-chunks before column c. */
    private val colStart: IntArray, private val colPrefix: LongArray,
    private val keys: Array<PieceKey>, val header: VmapHeader, private val headerBytes: ByteArray,
    private val pieceCrcs: Map<PieceKey, Int>,
) {
    val etag: String get() = state.view.etag
    val updatedAt: Long get() = state.view.updatedAt
    private val n: Long = state.view.totalSuperChunks.toLong()
    private val columns = colStart.size - 1
    val length: Long = header.indexOffset + header.indexCount.toLong() * VMAP_ENTRY_SIZE

    fun readInto(offset: Long, out: ByteArray, dest: Int, size: Int) {
        val outBase = offset - dest
        val end = offset + size
        fun span(start: Long, stop: Long, copy: (from: Long, to: Long) -> Unit) {
            val from = maxOf(offset, start); val to = minOf(end, stop)
            if (from < to) copy(from, to)
        }
        span(0, VMAP_HEADER_SIZE.toLong()) { from, to ->
            headerBytes.copyInto(out, (from - outBase).toInt(), from.toInt(), to.toInt())
        }
        span(VMAP_HEADER_SIZE.toLong(), header.paletteOffset) { from, to -> readPayload(from, to, out, outBase) }
        span(header.paletteOffset, header.indexOffset) { from, to ->
            val base = PALETTE_FRAME_PREFIX - header.paletteOffset
            state.view.paletteFrame.copyInto(out, (from - outBase).toInt(), (from + base).toInt(), (to + base).toInt())
        }
        span(header.indexOffset, length) { from, to -> readIndex(from, to, out, outBase) }
    }

    /** Payload area: segment bytes from their shard files (one pin per shard per call), holes stay zero. */
    private fun readPayload(from: Long, to: Long, out: ByteArray, outBase: Long) {
        val segs = layout.segments
        var lo = 0; var hi = segs.size // first segment ending after `from`
        while (lo < hi) { val mid = (lo + hi) ushr 1; if (segs[mid].virt + segs[mid].len <= from) lo = mid + 1 else hi = mid }
        val byShard = LinkedHashMap<Shard, MutableList<VSeg>>()
        var i = lo
        var cursor = from
        while (i < segs.size && segs[i].virt < to) {
            val seg = segs[i++]
            // Reused buffers, unlike freshly allocated arrays, can contain earlier response bytes.
            if (cursor < seg.virt) out.fill(0, (cursor - outBase).toInt(), (seg.virt - outBase).toInt())
            cursor = seg.virt + seg.len
            byShard.getOrPut(seg.shard) { ArrayList() } += seg
        }
        if (cursor < to) out.fill(0, (cursor - outBase).toInt(), (to - outBase).toInt())
        for ((shard, list) in byShard) {
            val e = state.entries[shard.x to shard.z] ?: throw VmapStaleSnapshotException("Shard (${shard.x},${shard.z}) vanished")
            e.pinned { s ->
                for (seg in list) {
                    val a = maxOf(from, seg.virt); val b = minOf(to, seg.virt + seg.len)
                    s.readInto(seg.phys + (a - seg.virt), out, (a - outBase).toInt(), (b - a).toInt())
                }
            }
        }
    }

    private fun readIndex(from: Long, to: Long, out: ByteArray, outBase: Long) {
        val lodBytes = n * VMAP_ENTRY_SIZE
        var pos = from - header.indexOffset
        val stop = to - header.indexOffset
        while (pos < stop) {
            val lod = (pos / lodBytes).toInt()
            val q = (pos % lodBytes) / VMAP_ENTRY_SIZE
            var lo = 0; var hi = columns - 1 // last column starting at or before q (skips empty columns)
            while (lo < hi) { val mid = (lo + hi + 1) ushr 1; if (colPrefix[mid] <= q) lo = mid else hi = mid - 1 }
            val bytes = pieceBytes(lod, lo)
            val start = lod * lodBytes + colPrefix[lo] * VMAP_ENTRY_SIZE
            val next = minOf(stop, start + bytes.size)
            bytes.copyInto(out, (header.indexOffset + pos - outBase).toInt(), (pos - start).toInt(), (next - start).toInt())
            pos = next
        }
    }

    private fun pieceBytes(lod: Int, c: Int): ByteArray {
        val key = keys[lod * columns + c]
        cache.piece(key)?.let { return it }
        val bytes = generate(shards, colStart[c], colStart[c + 1], lod)
        if (crc(bytes) != pieceCrcs.getValue(key)) throw VmapStaleSnapshotException("Index piece changed; restart with a fresh header")
        cache.remember(key, bytes)
        return bytes
    }

    companion object {
        fun build(state: WorldState, cache: CompatCache, previous: CompatImage?): CompatImage {
            val v = state.view
            val layout = state.layout ?: throw VmapCompatTooLargeException(
                "World has ${v.totalSuperChunks} super-chunks; legacy map.vmap is limited to $COMPAT_MAX_SUPER_CHUNKS")
            val shards = state.entries.values.sortedWith(compareBy({ it.meta.x }, { it.meta.z })).toTypedArray()
            val starts = ArrayList<Int>(); val prefix = ArrayList<Long>()
            var total = 0L
            for ((i, e) in shards.withIndex()) {
                if (i == 0 || shards[i - 1].meta.x != e.meta.x) { starts += i; prefix += total }
                total += e.meta.count
            }
            check(total == v.totalSuperChunks.toLong()) { "Published counts disagree" }
            starts += shards.size; prefix += total
            val colStart = starts.toIntArray(); val colPrefix = prefix.toLongArray()
            val columns = colStart.size - 1

            val keys = Array(5 * columns) { k ->
                val lod = k / columns; val c = k % columns
                val ids = LongArray(2 * (colStart[c + 1] - colStart[c]))
                for (j in colStart[c] until colStart[c + 1]) {
                    ids[2 * (j - colStart[c])] = shards[j].meta.z.toLong(); ids[2 * (j - colStart[c]) + 1] = shards[j].meta.generation
                }
                PieceKey(layout.epoch, lod, shards[colStart[c]].meta.x, ids)
            }
            // Reuse CRCs of unchanged pieces from the previous image; regenerate (and keep in the LRU) the rest.
            val crcs = HashMap<PieceKey, Int>(keys.size * 2)
            var indexCrc = 0
            for ((k, key) in keys.withIndex()) {
                val c = k % columns
                val len = (colPrefix[c + 1] - colPrefix[c]) * VMAP_ENTRY_SIZE
                val pieceCrc = previous?.pieceCrcs?.get(key) ?: run {
                    val bytes = generate(shards, colStart[c], colStart[c + 1], k / columns)
                    cache.remember(key, bytes)
                    crc(bytes)
                }
                crcs[key] = pieceCrc
                indexCrc = crc32Combine(indexCrc, pieceCrc, len)
            }

            val frame = v.paletteFrame
            val prefixBuf = le(frame)
            val paletteSize = frame.size - PALETTE_FRAME_PREFIX
            val generation = v.generation
            val count = Math.toIntExact(total * 5)
            val header = VmapHeader(cache.dimension, layout.payloadEnd, paletteSize,
                layout.payloadEnd + paletteSize, count, prefixBuf.getInt(0), prefixBuf.getInt(4), indexCrc, generation)
            val headerBytes = ByteArray(VMAP_HEADER_SIZE)
            header.encode().copyInto(headerBytes, ((generation % 2) * SLOT).toInt())
            if (generation >= 1) { // like compact(): both slots agree on the layout
                header.copy(generation = generation - 1).encode().copyInto(headerBytes, (((generation - 1) % 2) * SLOT).toInt())
            }
            val length = header.indexOffset + count.toLong() * VMAP_ENTRY_SIZE
            check(VmapHeader.decode(headerBytes, length) == header) { "Compat header self-check failed" }
            return CompatImage(state, cache, layout, shards, colStart, colPrefix, keys, header, headerBytes, crcs)
        }

        /**
         * One index piece: lod [lod] of the shards [from, to) of one column (ascending z), merged by scX, with dataOffset
         * translated through each shard's segments. Each shard's slice is read from its published generation.
         */
        private fun generate(shards: Array<ShardEntry>, from: Int, to: Int, lod: Int): ByteArray {
            val k = to - from
            val slices = arrayOfNulls<ByteBuffer>(k)
            var total = 0
            for (i in 0 until k) {
                val e = shards[from + i]; val count = e.meta.count
                total += count
                slices[i] = if (count == 0) le(ByteArray(0)) else e.pinned { s ->
                    le(s.read(e.indexOffset + lod.toLong() * count * VMAP_ENTRY_SIZE, count * VMAP_ENTRY_SIZE))
                }
            }
            val out = ByteArray(total * VMAP_ENTRY_SIZE)
            val w = le(out)
            val pos = IntArray(k)
            var filled = 0
            while (filled < out.size) {
                val before = filled
                var minX = Int.MAX_VALUE
                for (i in 0 until k) if (pos[i] < slices[i]!!.capacity()) minX = minOf(minX, slices[i]!!.getInt(pos[i]))
                for (i in 0 until k) {
                    val b = slices[i]!!; val e = shards[from + i]
                    while (pos[i] < b.capacity() && b.getInt(pos[i]) == minX) {
                        val at = pos[i]
                        check(b.get(at + 8).toInt() == lod && ShardedVmapStore.shardOf(minX) == e.meta.x) { "Shard directory out of order: ${e.shard.path}" }
                        b.array().copyInto(out, filled, at, at + VMAP_ENTRY_SIZE)
                        w.putLong(filled + 12, translate(e, b.getLong(at + 12), b.getInt(at + 20)))
                        filled += VMAP_ENTRY_SIZE; pos[i] += VMAP_ENTRY_SIZE
                    }
                }
                check(filled > before) { "Shard directories ended early" }
            }
            return out
        }

        private fun translate(e: ShardEntry, phys: Long, size: Int): Long {
            val segs = e.segments
            var lo = 0; var hi = segs.size - 1 // last segment starting at or before phys
            while (lo < hi) { val mid = (lo + hi + 1) ushr 1; if (segs[mid].phys <= phys) lo = mid else hi = mid - 1 }
            val s = segs.getOrNull(lo)
            check(s != null && phys >= s.phys && phys + (size.toLong() and 0xffff_ffffL) <= s.phys + s.len) {
                "Frame at $phys outside the mapped payload of ${e.shard.path}"
            }
            return s.virt + (phys - s.phys)
        }
    }
}

/**
 * crc32(A ++ B) from crc32(A), crc32(B) and |B| (zlib `crc32_combine`, GF(2) operator squaring): O(log |B|).
 * [crc1] of an empty prefix is 0.
 */
internal fun crc32Combine(crc1: Int, crc2: Int, len2: Long): Int {
    if (len2 <= 0) return crc1
    fun times(mat: IntArray, vec: Int): Int {
        var v = vec; var sum = 0; var i = 0
        while (v != 0) { if (v and 1 != 0) sum = sum xor mat[i]; v = v ushr 1; i++ }
        return sum
    }
    fun square(dst: IntArray, mat: IntArray) { for (k in 0 until 32) dst[k] = times(mat, mat[k]) }
    val even = IntArray(32); val odd = IntArray(32)
    odd[0] = 0xedb88320.toInt() // CRC-32 polynomial: operator for one zero bit
    var row = 1
    for (k in 1 until 32) { odd[k] = row; row = row shl 1 }
    square(even, odd) // two zero bits
    square(odd, even) // four zero bits
    var c = crc1; var len = len2
    while (true) {
        square(even, odd) // first pass: one zero byte
        if (len and 1L != 0L) c = times(even, c)
        len = len shr 1
        if (len == 0L) break
        square(odd, even)
        if (len and 1L != 0L) c = times(odd, c)
        len = len shr 1
        if (len == 0L) break
    }
    return c xor crc2
}
