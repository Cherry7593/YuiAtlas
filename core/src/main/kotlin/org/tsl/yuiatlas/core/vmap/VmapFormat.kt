package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.Dimension
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.zip.CRC32

// Two alternately published records form the fixed header. All sizes/offsets are bytes.
internal const val SLOT = 64
const val VMAP_HEADER_SIZE = SLOT * 2
const val VMAP_ENTRY_SIZE = 40
internal const val MAX_BLOCK = 64 * 1024 * 1024
internal const val MAX_ENTRIES = 1_000_000
internal fun le(bytes: ByteArray) = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
internal fun crc(bytes: ByteArray, length: Int = bytes.size) = CRC32().apply { update(bytes, 0, length) }.value.toInt()
internal fun verify(bytes: ByteArray, expected: Int) {
    require(crc(bytes) == expected) { "VMAP CRC32 mismatch" }
}

data class VmapHeader(
    val dimension: Dimension, val paletteOffset: Long, val paletteSize: Int,
    val indexOffset: Long, val indexCount: Int, val paletteRawSize: Int,
    val paletteCrc32: Int, val indexCrc32: Int, val generation: Long,
) {
    internal fun encode(): ByteArray = le(ByteArray(SLOT)).apply {
        putInt(0x50414d56); putShort(1); putShort(0); put(dimension.ordinal.toByte()); put(4); putShort(0)
        putLong(paletteOffset); putInt(paletteSize); putLong(indexOffset); putInt(indexCount)
        putInt(paletteRawSize); putInt(paletteCrc32); putInt(indexCrc32); putLong(generation); putInt(0)
        putInt(crc(array(), 60))
    }.array()

    internal companion object {
        fun decode(bytes: ByteArray, length: Long): VmapHeader = (0..1).mapNotNull { slot ->
            val raw = bytes.copyOfRange(slot * SLOT, (slot + 1) * SLOT)
            val b = le(raw)
            if (crc(raw, 60) != b.getInt(60)) return@mapNotNull null
            require(b.int == 0x50414d56 && b.short.toInt() == 1 && b.short.toInt() == 0) { "Unsupported VMAP header" }
            val dim = Dimension.entries.getOrNull(b.get().toInt()) ?: error("Unknown dimension")
            require(b.get().toInt() == 4 && b.short.toInt() == 0)
            VmapHeader(dim, b.long, b.int, b.long, b.int, b.int, b.int, b.int, b.long).also { h ->
                require(b.int == 0 && h.generation >= 0 && h.generation % 2 == slot.toLong())
                require(h.indexCount in 0..MAX_ENTRIES && h.paletteSize in 1..MAX_BLOCK && h.paletteRawSize in 1..MAX_BLOCK)
                require(h.indexOffset <= length - h.indexCount * VMAP_ENTRY_SIZE.toLong())
                require(h.paletteOffset >= VMAP_HEADER_SIZE && h.indexOffset - h.paletteSize == h.paletteOffset && h.indexOffset >= VMAP_HEADER_SIZE)
            }
        }.maxByOrNull { it.generation } ?: throw IllegalArgumentException("No valid VMAP header CRC32")
    }
}

data class VmapKey(val lodLevel: Int, val scX: Int, val scZ: Int) : Comparable<VmapKey> {
    override fun compareTo(other: VmapKey): Int = when {
        lodLevel != other.lodLevel -> lodLevel.compareTo(other.lodLevel)
        scX != other.scX -> scX.compareTo(other.scX)
        else -> scZ.compareTo(other.scZ)
    }
}
data class VmapEntry(val key: VmapKey, val dataOffset: Long, val compressedSize: Int, val uncompressedSize: Int, val crc32: Int, val updatedAtSec: Long) {
    internal fun write(b: ByteBuffer) {
        b.putInt(key.scX).putInt(key.scZ).put(key.lodLevel.toByte()).put(0).putShort(0)
        b.putLong(dataOffset).putInt(compressedSize).putInt(uncompressedSize).putInt(crc32).putLong(updatedAtSec)
    }
    internal companion object {
        fun read(b: ByteBuffer, limit: Long): VmapEntry {
            val x = b.int; val z = b.int; val lod = b.get().toInt()
            require(lod in 0..4 && b.get().toInt() == 0 && b.short.toInt() == 0)
            return VmapEntry(VmapKey(lod, x, z), b.long, b.int, b.int, b.int, b.long).also {
                require(it.compressedSize in 1..MAX_BLOCK && it.uncompressedSize in 1..MAX_BLOCK)
                require(it.dataOffset in VMAP_HEADER_SIZE.toLong()..limit - it.compressedSize)
            }
        }
    }
}
