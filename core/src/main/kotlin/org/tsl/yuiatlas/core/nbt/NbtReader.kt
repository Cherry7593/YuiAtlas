package org.tsl.yuiatlas.core.nbt

/** Defensive limits applied while decoding untrusted NBT. */
data class NbtLimits(
    /** Maximum compound/list nesting depth (vanilla uses 512). */
    val maxDepth: Int = 512,
) {
    init {
        require(maxDepth > 0) { "maxDepth must be positive" }
    }
}

/**
 * Big-endian (Java Edition) NBT decoder over an in-memory buffer.
 *
 * Every length prefix is validated against the remaining bytes *before* allocation, so truncated or
 * hostile payloads fail with [NbtException] instead of OOM / IndexOutOfBounds.
 */
class NbtReader(
    private val buf: ByteArray,
    offset: Int = 0,
    length: Int = buf.size - offset,
    private val limits: NbtLimits = NbtLimits(),
) {
    private var pos: Int
    private val end: Int

    init {
        if (offset < 0 || length < 0 || offset > buf.size || length > buf.size - offset) {
            throw NbtException("invalid buffer window offset=$offset length=$length size=${buf.size}")
        }
        pos = offset
        end = offset + length
    }

    val position: Int get() = pos
    val remaining: Int get() = end - pos

    /** Reads a named root tag (standard file / chunk format). A leading TAG_End yields an empty compound. */
    fun readNamed(): NamedTag {
        val type = u8()
        if (type == NbtType.END) return NamedTag("", NbtCompound())
        val name = readUtf()
        return NamedTag(name, readPayload(type, 0))
    }

    /** Reads a nameless root tag (network NBT since 1.20.2). */
    fun readUnnamed(): NbtTag {
        val type = u8()
        if (type == NbtType.END) return NbtEnd
        return readPayload(type, 0)
    }

    /** Reads a named root and requires it to be a compound. */
    fun readRootCompound(): NbtCompound {
        val root = readNamed().tag
        return root as? NbtCompound ?: throw NbtException("root tag is ${NbtType.name(root.type)}, expected TAG_Compound")
    }

    private fun readPayload(type: Int, depth: Int): NbtTag = when (type) {
        NbtType.BYTE -> NbtByte(s8())
        NbtType.SHORT -> NbtShort(s16())
        NbtType.INT -> NbtInt(s32())
        NbtType.LONG -> NbtLong(s64())
        NbtType.FLOAT -> NbtFloat(Float.fromBits(s32()))
        NbtType.DOUBLE -> NbtDouble(Double.fromBits(s64()))
        NbtType.BYTE_ARRAY -> {
            val n = arrayLength(1, "byte array")
            NbtByteArray(buf.copyOfRange(pos, pos + n)).also { pos += n }
        }
        NbtType.STRING -> NbtString(readUtf())
        NbtType.LIST -> readList(depth + 1)
        NbtType.COMPOUND -> readCompound(depth + 1)
        NbtType.INT_ARRAY -> {
            val n = arrayLength(4, "int array")
            NbtIntArray(IntArray(n) { s32() })
        }
        NbtType.LONG_ARRAY -> {
            val n = arrayLength(8, "long array")
            NbtLongArray(LongArray(n) { s64() })
        }
        else -> throw NbtException("unknown tag type $type at ${pos - 1}")
    }

    private fun readList(depth: Int): NbtList {
        checkDepth(depth)
        val elementType = u8()
        val n = s32()
        if (n < 0) throw NbtException("negative list length $n at $pos")
        if (elementType == NbtType.END) {
            if (n != 0) throw NbtException("list of TAG_End with length $n")
            return NbtList(NbtType.END, emptyList())
        }
        val minSize = minPayloadSize(elementType)
        if (n.toLong() * minSize > remaining) {
            throw NbtException("list length $n of ${NbtType.name(elementType)} exceeds remaining $remaining bytes")
        }
        val items = ArrayList<NbtTag>(n)
        repeat(n) { items += readPayload(elementType, depth) }
        return NbtList(elementType, items)
    }

    private fun readCompound(depth: Int): NbtCompound {
        checkDepth(depth)
        val map = LinkedHashMap<String, NbtTag>()
        while (true) {
            val type = u8()
            if (type == NbtType.END) return NbtCompound(map)
            val key = readUtf()
            map[key] = readPayload(type, depth)
        }
    }

    private fun checkDepth(depth: Int) {
        if (depth > limits.maxDepth) throw NbtException("NBT nesting deeper than ${limits.maxDepth}")
    }

    private fun arrayLength(elementSize: Int, what: String): Int {
        val n = s32()
        if (n < 0) throw NbtException("negative $what length $n at $pos")
        if (n.toLong() * elementSize > remaining) {
            throw NbtException("$what length $n exceeds remaining $remaining bytes")
        }
        return n
    }

    private fun need(n: Int) {
        if (n > end - pos) throw NbtException("unexpected end of NBT data at $pos (need $n, have ${end - pos})")
    }

    private fun u8(): Int {
        need(1); return buf[pos++].toInt() and 0xFF
    }

    private fun s8(): Byte {
        need(1); return buf[pos++]
    }

    private fun s16(): Short {
        need(2)
        val v = ((buf[pos].toInt() and 0xFF) shl 8) or (buf[pos + 1].toInt() and 0xFF)
        pos += 2
        return v.toShort()
    }

    private fun s32(): Int {
        need(4)
        val v = ((buf[pos].toInt() and 0xFF) shl 24) or ((buf[pos + 1].toInt() and 0xFF) shl 16) or
            ((buf[pos + 2].toInt() and 0xFF) shl 8) or (buf[pos + 3].toInt() and 0xFF)
        pos += 4
        return v
    }

    private fun s64(): Long {
        val hi = s32().toLong()
        val lo = s32().toLong() and 0xFFFFFFFFL
        return (hi shl 32) or lo
    }

    /** Java "modified UTF-8": u16 byte length, NUL as C0 80, supplementary chars as surrogate pairs. */
    private fun readUtf(): String {
        need(2)
        val len = ((buf[pos].toInt() and 0xFF) shl 8) or (buf[pos + 1].toInt() and 0xFF)
        pos += 2
        need(len)
        return decodeModifiedUtf8(buf, pos, len).also { pos += len }
    }

    companion object {
        /** Convenience: decode an uncompressed named root compound. */
        fun decode(bytes: ByteArray, limits: NbtLimits = NbtLimits()): NbtCompound =
            NbtReader(bytes, limits = limits).readRootCompound()

        /** Smallest encoding of a list element; exact for numeric types. Rejects unknown types. */
        internal fun minPayloadSize(type: Int): Int = when (type) {
            NbtType.BYTE -> 1
            NbtType.SHORT -> 2
            NbtType.INT, NbtType.FLOAT -> 4
            NbtType.LONG, NbtType.DOUBLE -> 8
            NbtType.BYTE_ARRAY, NbtType.INT_ARRAY, NbtType.LONG_ARRAY -> 4
            NbtType.STRING -> 2
            NbtType.LIST -> 5
            NbtType.COMPOUND -> 1
            else -> throw NbtException("unknown list element type $type")
        }
    }
}

/**
 * Decodes and validates [len] bytes at [start]; the caller guarantees that they are in bounds.
 * Errors report positions relative to [base], the document offset of [start].
 */
internal fun decodeModifiedUtf8(buf: ByteArray, start: Int, len: Int, base: Long = start.toLong()): String {
    val stop = start + len
    // Tag names, resource ids and most properties are plain ASCII, also valid modified UTF-8.
    var asciiEnd = start
    while (asciiEnd < stop && buf[asciiEnd] >= 0) asciiEnd++
    if (asciiEnd == stop) return String(buf, start, len, Charsets.ISO_8859_1)
    val sb = StringBuilder(len)
    var i = start
    while (i < stop) {
        val a = buf[i].toInt() and 0xFF
        when {
            a < 0x80 -> {
                sb.append(a.toChar()); i += 1
            }
            a shr 5 == 0b110 -> {
                if (i + 1 >= stop) throw NbtException("truncated modified UTF-8 at ${base + i - start}")
                val b = buf[i + 1].toInt() and 0xFF
                if (b and 0xC0 != 0x80) throw NbtException("malformed modified UTF-8 at ${base + i - start}")
                sb.append((((a and 0x1F) shl 6) or (b and 0x3F)).toChar()); i += 2
            }
            a shr 4 == 0b1110 -> {
                if (i + 2 >= stop) throw NbtException("truncated modified UTF-8 at ${base + i - start}")
                val b = buf[i + 1].toInt() and 0xFF
                val c = buf[i + 2].toInt() and 0xFF
                if (b and 0xC0 != 0x80 || c and 0xC0 != 0x80) throw NbtException("malformed modified UTF-8 at ${base + i - start}")
                sb.append((((a and 0x0F) shl 12) or ((b and 0x3F) shl 6) or (c and 0x3F)).toChar()); i += 3
            }
            else -> throw NbtException("malformed modified UTF-8 lead byte 0x${a.toString(16)} at ${base + i - start}")
        }
    }
    return sb.toString()
}
