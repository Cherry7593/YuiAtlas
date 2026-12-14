package org.tsl.yuiatlas.core.vmap

import io.airlift.compress.MalformedInputException
import io.airlift.compress.zstd.ZstdCompressor
import io.airlift.compress.zstd.ZstdDecompressor
import org.tsl.yuiatlas.core.extract.SuperChunkData
import java.lang.ref.WeakReference
import java.util.Collections

/** The source must address a single immutable generation (e.g. HTTP Range + strong If-Match). */
class VmapReader(private val length: Long, private val range: (offset: Long, size: Int) -> ByteArray) {
    private fun fetch(offset: Long, size: Int): ByteArray {
        require(offset >= 0 && size >= 0 && offset <= length - size)
        return range(offset, size).also { require(it.size == size) { "Short VMAP range" } }
    }
    private val header by lazy { VmapHeader.decode(fetch(0, VMAP_HEADER_SIZE), length) }
    private val directory by lazy {
        val bytes = fetch(header.indexOffset, header.indexCount * VMAP_ENTRY_SIZE); verify(bytes, header.indexCrc32)
        val b = le(bytes)
        val entries = List(header.indexCount) { VmapEntry.read(b, header.paletteOffset) }
        for (i in 1 until entries.size) require(entries[i-1].key < entries[i].key) { "Unsorted or duplicate VMAP key" }
        var end = VMAP_HEADER_SIZE.toLong()
        for (entry in entries.sortedWith { a, b -> a.dataOffset.compareTo(b.dataOffset) }) {
            require(entry.dataOffset >= end) { "Overlapping VMAP frames" }
            end = entry.dataOffset + entry.compressedSize
        }
        require(entries.size % 5 == 0)
        val n = entries.size / 5
        for ((i, e) in entries.withIndex()) {
            val base = entries[i % n].key
            require(e.key.lodLevel == i / n && e.key.scX == base.scX && e.key.scZ == base.scZ) { "Incomplete LOD set" }
        }
        Collections.unmodifiableList(entries)
    }
    private val byOffset by lazy { directory.associateBy { it.dataOffset } }
    private fun paletteFrame() = fetch(header.paletteOffset, header.paletteSize).also { verify(it, header.paletteCrc32) }
    private fun decodePalette(bytes: ByteArray) = Palette.parse(unpack(bytes, header.paletteRawSize))
    private fun Palette.view() = VmapPalette(states.strings, biomes.strings)
    internal val palette by lazy { decodePalette(paletteFrame()) }
    fun readPalette() = palette.view()

    /** One-shot load for callers that also need the exact stored bytes, without retaining them on every reader. */
    internal fun readPaletteWithFrame(): Pair<VmapPalette, ByteArray> {
        val packed = paletteFrame()
        return decodePalette(packed).view() to packed
    }
    fun readHeader(): VmapHeader = header
    fun readDirectory(): List<VmapEntry> = directory
    fun find(key: VmapKey): VmapEntry? = directory.binarySearchBy(key) { it.key }.let { if (it >= 0) directory[it] else null }
    /** Returns the decompressed SoA payload. Only exact, indexed ranges are accepted. */
    fun readEntry(offset: Long, size: Int): ByteArray {
        val e = requireNotNull(byOffset[offset]?.takeIf { it.compressedSize == size }) { "Not an indexed range" }
        return raw(e)
    }
    private fun raw(e: VmapEntry) = unpack(stored(e), e.uncompressedSize)
    internal fun stored(e: VmapEntry) = fetch(e.dataOffset, e.compressedSize).also { verify(it, e.crc32) }
    fun readSuperChunk(x: Int, z: Int): SuperChunkData? {
        val first = find(VmapKey(0, x, z)) ?: return null
        return SuperChunkData(x, z, Payload.sections(raw(first), palette), (1..4).map { lod ->
            Payload.grid(lod, raw(requireNotNull(find(VmapKey(lod, x, z)))), palette)
        })
    }
}
private val compressor = ZstdCompressor() // aircompressor 0.27: stateless
// A host-owned thread may outlive this jar: never store a plugin-loaded value strongly on it.
private val decoderCache = ThreadLocal<WeakReference<ZstdDecompressor>>()

internal fun pack(raw: ByteArray): ByteArray {
    require(raw.size in 1..MAX_BLOCK)
    val out = ByteArray(compressor.maxCompressedLength(raw.size))
    val len = compressor.compress(raw, 0, raw.size, out, 0, out.size)
    require(len in 1..MAX_BLOCK)
    return out.copyOf(len)
}

/** Strict RFC 8878 single-frame Zstd walk: returns exact frame byte length, rejecting trailing/concatenated frames. */
private fun zstdSingleFrameLength(bytes: ByteArray): Int {
    require(bytes.size >= 5) { "Truncated Zstd frame" }
    require(
        (bytes[0].toInt() and 0xFF) == 0x28 &&
            (bytes[1].toInt() and 0xFF) == 0xB5 &&
            (bytes[2].toInt() and 0xFF) == 0x2F &&
            (bytes[3].toInt() and 0xFF) == 0xFD,
    ) { "Invalid Zstd magic" }
    val fhd = bytes[4].toInt() and 0xFF
    val singleSegment = (fhd and 0x20) != 0
    val contentChecksum = (fhd and 0x04) != 0
    val dictIdFlag = fhd and 0x03
    require(dictIdFlag == 0) { "External Zstd dictionary is not allowed" }
    val fcsFlag = (fhd ushr 6) and 0x03
    val fcsSize = when (fcsFlag) {
        0 -> if (singleSegment) 1 else 0
        1 -> 2
        2 -> 4
        else -> 8
    }
    require(fcsSize > 0) { "Zstd frame missing content size" }
    var pos = 5 + (if (singleSegment) 0 else 1) + fcsSize
    require(pos <= bytes.size) { "Truncated Zstd header" }
    while (true) {
        require(pos + 3 <= bytes.size) { "Truncated Zstd block header" }
        val bh = (bytes[pos].toInt() and 0xFF) or
            ((bytes[pos + 1].toInt() and 0xFF) shl 8) or
            ((bytes[pos + 2].toInt() and 0xFF) shl 16)
        pos += 3
        val last = (bh and 1) != 0
        val type = (bh ushr 1) and 3
        val blockSize = bh ushr 3
        pos += when (type) {
            0, 2 -> blockSize // Raw or Compressed block
            1 -> 1            // RLE block
            else -> throw IllegalArgumentException("Reserved Zstd block type")
        }
        require(pos <= bytes.size) { "Truncated Zstd block" }
        if (last) break
    }
    if (contentChecksum) {
        pos += 4
        require(pos <= bytes.size) { "Truncated Zstd checksum" }
    }
    return pos
}

internal fun unpack(bytes: ByteArray, size: Int): ByteArray {
    val frameLen = zstdSingleFrameLength(bytes)
    require(frameLen == bytes.size) { "Expected one complete Zstd frame" }
    val declared = try {
        ZstdDecompressor.getDecompressedSize(bytes, 0, bytes.size)
    } catch (e: MalformedInputException) {
        throw IllegalArgumentException("Malformed Zstd frame: ${e.message}", e)
    }
    require(declared == size.toLong()) { "Wrong Zstd content size" }
    val dst = ByteArray(size)
    val actual = try {
        val decoder = decoderCache.get()?.get() ?: ZstdDecompressor().also { decoderCache.set(WeakReference(it)) }
        decoder.decompress(bytes, 0, bytes.size, dst, 0, size)
    } catch (e: MalformedInputException) {
        throw IllegalArgumentException("Malformed Zstd frame: ${e.message}", e)
    }
    require(actual == size) { "Incomplete Zstd frame" }
    return dst
}
