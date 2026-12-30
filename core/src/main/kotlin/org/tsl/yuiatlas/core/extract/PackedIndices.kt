package org.tsl.yuiatlas.core.extract

/**
 * Read-only view over a Minecraft palette index storage (`block_states.data`, `biomes.data`).
 *
 * Two layouts are supported:
 *  - **non-spanning** (1.16+): `64 / bits` values per long, unused high bits padded;
 *  - **spanning** (1.13–1.15 legacy): values packed contiguously and may straddle two longs.
 *
 * The packed longs are retained as-is (no expansion), keeping a 1024-chunk region small in memory.
 */
class PackedIndices private constructor(
    val size: Int,
    val bits: Int,
    val spanning: Boolean,
    private val data: LongArray,
) {
    private val mask = (1L shl bits) - 1
    private val perLong = if (spanning) 0 else 64 / bits

    operator fun get(index: Int): Int {
        if (index < 0 || index >= size) throw IndexOutOfBoundsException("index $index of $size")
        if (!spanning) {
            val word = data[index / perLong]
            return ((word ushr ((index % perLong) * bits)) and mask).toInt()
        }
        val bitIndex = index.toLong() * bits
        val wi = (bitIndex ushr 6).toInt()
        val shift = (bitIndex and 63).toInt()
        var v = data[wi] ushr shift
        if (shift + bits > 64) v = v or (data[wi + 1] shl (64 - shift))
        return (v and mask).toInt()
    }

    /** Called only for [ChunkSection.nibbleIndices], one long per X row. */
    internal fun nibble(i: Int) = ((data[i ushr 4] ushr ((i and 15) * 4)) and 15L).toInt()

    /** Expand a modern section word by word, skipping high padding bits and the unused tail. */
    internal fun decodeSection(paletteSize: Int): ShortArray {
        if (spanning || size != ChunkSection.BLOCKS) {
            return ShortArray(ChunkSection.BLOCKS) { i -> get(i).let { if (it in 0 until paletteSize) it else 0 }.toShort() }
        }
        val out = ShortArray(size)
        var i = 0
        for (word in data) {
            var remaining = word
            val end = minOf(i + perLong, size)
            while (i < end) {
                val v = (remaining and mask).toInt()
                if (v in 0 until paletteSize) out[i] = v.toShort()
                remaining = remaining ushr bits
                i++
            }
        }
        return out
    }

    fun toIntArray(): IntArray = IntArray(size) { get(it) }

    companion object {
        fun nonSpanningLength(size: Int, bits: Int): Int {
            val perLong = 64 / bits
            return (size + perLong - 1) / perLong
        }

        fun spanningLength(size: Int, bits: Int): Int = ((size.toLong() * bits + 63) / 64).toInt()

        fun bitsFor(paletteSize: Int, minBits: Int): Int {
            var bits = 0
            while ((1 shl bits) < paletteSize) bits++
            return maxOf(bits, minBits)
        }

        /**
         * Builds a validated view, or `null` if [data] cannot be interpreted for [paletteSize].
         * Tries the vanilla bit width first, then (to tolerate writers with other minimums) any
         * width in `1..32` whose layout length matches exactly and can address the palette.
         */
        fun of(size: Int, paletteSize: Int, minBits: Int, data: LongArray?): PackedIndices? {
            if (data == null || data.isEmpty() || paletteSize <= 1) return null
            val expected = bitsFor(paletteSize, minBits)
            if (expected in 1..32) {
                if (data.size == nonSpanningLength(size, expected)) return PackedIndices(size, expected, false, data)
                if (data.size == spanningLength(size, expected)) return PackedIndices(size, expected, true, data)
            }
            val needed = bitsFor(paletteSize, 1)
            for (bits in maxOf(needed, 1)..32) {
                if (data.size == nonSpanningLength(size, bits)) return PackedIndices(size, bits, false, data)
            }
            for (bits in maxOf(needed, 1)..32) {
                if (data.size == spanningLength(size, bits)) return PackedIndices(size, bits, true, data)
            }
            return null
        }

        /** Packs [values] in the modern non-spanning layout (used by tests / writers). */
        fun pack(values: IntArray, bits: Int): LongArray {
            require(bits in 1..32) { "bits must be in 1..32" }
            val perLong = 64 / bits
            val out = LongArray(nonSpanningLength(values.size, bits))
            val mask = (1L shl bits) - 1
            for (i in values.indices) {
                out[i / perLong] = out[i / perLong] or ((values[i].toLong() and mask) shl ((i % perLong) * bits))
            }
            return out
        }

        /** Packs [values] in the legacy spanning layout (1.13–1.15). */
        fun packSpanning(values: IntArray, bits: Int): LongArray {
            require(bits in 1..32) { "bits must be in 1..32" }
            val out = LongArray(spanningLength(values.size, bits))
            val mask = (1L shl bits) - 1
            for (i in values.indices) {
                val v = values[i].toLong() and mask
                val bitIndex = i.toLong() * bits
                val wi = (bitIndex ushr 6).toInt()
                val shift = (bitIndex and 63).toInt()
                out[wi] = out[wi] or (v shl shift)
                if (shift + bits > 64) out[wi + 1] = out[wi + 1] or (v ushr (64 - shift))
            }
            return out
        }
    }
}

/** 4-bit light storage (2048 bytes, low nibble = even index), or a constant when uniform/absent. */
class NibbleArray private constructor(private val bytes: ByteArray?, private val constant: Int) {
    operator fun get(index: Int): Int {
        val b = bytes ?: return constant
        val v = b[index shr 1].toInt()
        return if (index and 1 == 0) v and 0x0F else (v shr 4) and 0x0F
    }

    val isConstant: Boolean get() = bytes == null

    /** O(1) check because uniform zero arrays collapse to [CONSTANTS][0] in [of]. */
    val hasNonZero: Boolean get() = bytes != null || constant != 0

    companion object {
        const val BYTES = 2048

        fun constant(value: Int): NibbleArray = NibbleArray(null, value and 0x0F)

        /** Returns `null` for an invalid length. Uniform arrays collapse to a shared constant view. */
        fun of(raw: ByteArray?): NibbleArray? {
            if (raw == null || raw.size != BYTES) return null
            val first = raw[0]
            val lo = first.toInt() and 0x0F
            if ((first.toInt() shr 4) and 0x0F == lo && raw.all { it == first }) return CONSTANTS[lo]
            return NibbleArray(raw, 0)
        }

        private val CONSTANTS = Array(16) { NibbleArray(null, it) }
    }
}
