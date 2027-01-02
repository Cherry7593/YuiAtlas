package org.tsl.yuiatlas.core.nbt

import org.tsl.yuiatlas.core.extract.ChunkNbtParser
import java.io.IOException
import java.io.InputStream

/**
 * Chunk fields a raw read keeps: entries named in [keep] at the root and inside `Level` (`Level` itself is always
 * kept), minus every deeper entry named in [drop]. Names are matched exactly.
 */
class ChunkFields(val keep: Set<String>, val drop: Set<String> = emptySet())

/**
 * Streaming chunk NBT filter (mirrored by `anvil/prune.rs` of the Rust scanner).
 *
 * Copies only the wanted [fields] (by default those the map parser reads, [ChunkNbtParser.MAP_FIELDS]) at the root
 * and inside `Level` from a decompressed stream into memory. Everything else (block entities, entities, structures, heightmaps,
 * ...) is still validated structurally, but is dropped as it streams by, so a chunk holding a huge storage
 * hall costs no more memory than an empty one.
 *
 * Two independent bounds apply: [RegionReadOptions.maxDecompressedBytes] caps the bytes kept in memory and
 * [RegionReadOptions.maxStreamedBytes] the total decompressed bytes, i.e. the time a bomb can burn.
 *
 * Local to one read operation, not thread-safe. [NbtReader] copies tag arrays, so the next slot reuses the buffers.
 */
internal class ChunkNbtFilter(
    private val options: RegionReadOptions,
    private val fields: ChunkFields = MAP_ONLY,
) {
    private enum class Scope { ROOT, LEVEL, INNER }

    private val buf = ByteArray(BUFFER)
    private var pos = 0
    private var end = 0
    private var streamed = 0L
    private var input: InputStream = InputStream.nullInputStream()

    private var out = ByteArray(0)
    private var size = 0
    private var filtering = true

    /**
     * Reads [source] to its end, so checksum and end-mark errors of the codec are reported even though the
     * root tag ended earlier. With [mapFieldsOnly] `false` the whole document is kept.
     */
    fun read(source: InputStream, mapFieldsOnly: Boolean): NbtReader {
        input = source
        pos = 0; end = 0; streamed = 0; size = 0
        filtering = mapFieldsOnly
        try {
            copyDocument()
            return NbtReader(out, length = size, limits = options.nbtLimits)
        } finally { // also after a failure: a rejected chunk must not pin its buffer for the rest of the region
            input = InputStream.nullInputStream()
            if (out.size > REUSED_OUTPUT) out = ByteArray(0)
        }
    }

    private fun copyDocument() {
        need(1)
        val type = buf[pos].toInt() and 0xFF
        advance(1, true)
        if (type != NbtType.END) {
            utf(true)
            if (type != NbtType.COMPOUND) throw NbtException("root tag is ${NbtType.name(type)}, expected TAG_Compound")
            compound(1, true, Scope.ROOT)
        }
        do { pos = 0; end = 0 } while (refill())
    }

    /** Stream offset of [pos] (for messages). */
    private val offset: Long get() = streamed - (end - pos)

    /** Appends to the buffer; `false` at the end of the stream. */
    private fun refill(): Boolean {
        val n = try {
            input.read(buf, end, buf.size - end)
        } catch (e: IOException) {
            throw RegionFormatException("decompression failed: ${e.message}", e)
        } catch (e: RuntimeException) { // lz4-java signals corrupt input with LZ4Exception (unchecked)
            throw RegionFormatException("decompression failed: ${e.message}", e)
        }
        if (n < 0) return false
        end += n
        streamed += n
        if (streamed > options.maxStreamedBytes) {
            throw RegionFormatException("chunk stream exceeds ${options.maxStreamedBytes} bytes")
        }
        return true
    }

    /** Makes [n] (at most [BUFFER]) contiguous bytes available at [pos]. */
    private fun need(n: Int) {
        if (end - pos >= n) return
        buf.copyInto(buf, 0, pos, end)
        end -= pos
        pos = 0
        while (end < n) if (!refill()) throw NbtException("unexpected end of NBT data at $offset (need $n, have $end)")
    }

    /** Consumes [count] bytes of any size, copying them to the output when [keep] is set. */
    private fun advance(count: Long, keep: Boolean) {
        var left = count
        while (left > 0) {
            if (pos == end) need(1)
            val n = minOf(left, (end - pos).toLong()).toInt()
            if (keep) append(n)
            pos += n
            left -= n
        }
    }

    private fun append(n: Int) {
        val limit = options.maxDecompressedBytes
        if (n > limit - size) throw RegionFormatException("decompressed chunk exceeds $limit bytes of map data")
        if (size + n > out.size) {
            out = out.copyOf(minOf(limit.toLong(), maxOf(16 * 1024L, size + n.toLong(), out.size * 2L)).toInt())
        }
        buf.copyInto(out, size, pos, pos + n)
        size += n
    }

    private fun u16(at: Int): Int = ((buf[at].toInt() and 0xFF) shl 8) or (buf[at + 1].toInt() and 0xFF)
    private fun s32(at: Int): Int = (u16(at) shl 16) or u16(at + 2)

    /** Same rules as [NbtReader] strings; decoding is only needed for the rare non-ASCII ones. */
    private fun validateUtf(at: Int, length: Int) {
        for (i in at until at + length) if (buf[i] < 0) {
            decodeModifiedUtf8(buf, at, length, offset + (at - pos))
            return
        }
    }

    private fun utf(keep: Boolean) {
        need(2)
        val length = u16(pos)
        need(2 + length)
        validateUtf(pos + 2, length)
        advance(2L + length, keep)
    }

    private fun array(elementSize: Int, what: String, keep: Boolean) {
        need(4)
        val n = s32(pos)
        if (n < 0) throw NbtException("negative $what length $n at $offset")
        advance(4 + n.toLong() * elementSize, keep)
    }

    private fun payload(type: Int, depth: Int, keep: Boolean) {
        when (type) {
            NbtType.BYTE, NbtType.SHORT, NbtType.INT, NbtType.LONG, NbtType.FLOAT, NbtType.DOUBLE ->
                advance(NbtReader.minPayloadSize(type).toLong(), keep)
            NbtType.BYTE_ARRAY -> array(1, "byte array", keep)
            NbtType.STRING -> utf(keep)
            NbtType.LIST -> list(depth + 1, keep)
            NbtType.COMPOUND -> compound(depth + 1, keep, Scope.INNER)
            NbtType.INT_ARRAY -> array(4, "int array", keep)
            NbtType.LONG_ARRAY -> array(8, "long array", keep)
            else -> throw NbtException("unknown tag type $type at $offset")
        }
    }

    private fun list(depth: Int, keep: Boolean) {
        checkDepth(depth)
        need(5)
        val elementType = buf[pos].toInt() and 0xFF
        val n = s32(pos + 1)
        if (n < 0) throw NbtException("negative list length $n at $offset")
        if (elementType == NbtType.END) {
            if (n != 0) throw NbtException("list of TAG_End with length $n")
            return advance(5, keep)
        }
        val minSize = NbtReader.minPayloadSize(elementType)
        advance(5, keep)
        // For numeric tags the minimum is exact; there are no nested lengths or strings.
        if (elementType <= NbtType.DOUBLE) return advance(n.toLong() * minSize, keep)
        repeat(n) { payload(elementType, depth, keep) }
    }

    private fun compound(depth: Int, keep: Boolean, scope: Scope) {
        checkDepth(depth)
        while (true) {
            need(1)
            val type = buf[pos].toInt() and 0xFF
            if (type == NbtType.END) return advance(1, keep)
            need(3)
            val length = u16(pos + 1)
            need(3 + length)
            var keepEntry = keep
            var level = false
            if (filtering && scope != Scope.INNER) {
                // Decoded like the parser does, so an overlong key can never be parsed but dropped here.
                val key = decodeModifiedUtf8(buf, pos + 3, length, offset + 3)
                level = scope == Scope.ROOT && key == ChunkNbtParser.LEVEL
                keepEntry = level || key in fields.keep
            } else if (filtering && keep && fields.drop.isNotEmpty()) {
                keepEntry = decodeModifiedUtf8(buf, pos + 3, length, offset + 3) !in fields.drop
            } else {
                validateUtf(pos + 3, length)
            }
            advance(3L + length, keepEntry)
            if (level && type == NbtType.COMPOUND) compound(depth + 1, keepEntry, Scope.LEVEL)
            else payload(type, depth, keepEntry)
        }
    }

    private fun checkDepth(depth: Int) {
        if (depth > options.nbtLimits.maxDepth) throw NbtException("NBT nesting deeper than ${options.nbtLimits.maxDepth}")
    }

    private companion object {
        val MAP_ONLY = ChunkFields(ChunkNbtParser.MAP_FIELDS)
        /** Must hold one compound entry header: type byte, u16 length and a maximal (65535 byte) key. */
        const val BUFFER = 128 * 1024
        const val REUSED_OUTPUT = 256 * 1024
    }
}
