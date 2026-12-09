package org.tsl.yuiatlas.core.vmap

import com.github.luben.zstd.Zstd
import org.tsl.yuiatlas.core.extract.SuperChunkData
import java.util.Collections
import java.lang.foreign.Arena
import com.github.luben.zstd.ZstdDecompressCtx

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
        for (entry in entries.sortedBy { it.dataOffset }) {
            require(entry.dataOffset >= end) { "Overlapping VMAP frames" }
            end = entry.dataOffset + entry.compressedSize
        }
        require(entries.size % 5 == 0)
        val n = entries.size / 5
        for ((i, e) in entries.withIndex()) {
            val base = entries[i % n].key
            require(e.key == VmapKey(i / n, base.scX, base.scZ)) { "Incomplete LOD set" }
        }
        Collections.unmodifiableList(entries)
    }
    private val byOffset by lazy { directory.associateBy { it.dataOffset } }
    internal val palette by lazy {
        val bytes = fetch(header.paletteOffset, header.paletteSize); verify(bytes, header.paletteCrc32)
        Palette.parse(unpack(bytes, header.paletteRawSize))
    }
    fun readPalette() = VmapPalette(palette.states.strings, palette.biomes.strings)
    fun readHeader(): VmapHeader = header
    fun readDirectory(): List<VmapEntry> = directory
    fun find(key: VmapKey): VmapEntry? = directory.binarySearchBy(key) { it.key }.let { if (it >= 0) directory[it] else null }
    /** Returns the decompressed SoA payload. Only exact, indexed ranges are accepted. */
    fun readEntry(offset: Long, size: Int): ByteArray {
        val e = requireNotNull(byOffset[offset]?.takeIf { it.compressedSize == size }) { "Not an indexed range" }
        return unpack(stored(e), e.uncompressedSize)
    }
    internal fun stored(e: VmapEntry) = fetch(e.dataOffset, e.compressedSize).also { verify(it, e.crc32) }
    fun readSuperChunk(x: Int, z: Int): SuperChunkData? {
        val first = find(VmapKey(0, x, z)) ?: return null
        fun raw(e: VmapEntry) = readEntry(e.dataOffset, e.compressedSize)
        return SuperChunkData(x, z, Payload.sections(raw(first), palette), (1..4).map { lod ->
            Payload.grid(lod, raw(requireNotNull(find(VmapKey(lod, x, z)))), palette)
        })
    }
}
internal fun pack(raw: ByteArray): ByteArray {
    require(raw.size in 1..MAX_BLOCK)
    return Zstd.compress(raw, 15).also { require(it.size <= MAX_BLOCK) }
}
private fun unpack(bytes: ByteArray, size: Int): ByteArray {
    require(Zstd.getFrameContentSize(bytes) == size.toLong()) { "Wrong Zstd content size" }
    return Arena.ofConfined().use { arena ->
        val src = arena.allocate(bytes.size.toLong()).asByteBuffer().put(bytes).flip()
        val dst = arena.allocate(size.toLong()).asByteBuffer()
        ZstdDecompressCtx().use { ctx ->
            do {
                val input = src.position(); val output = dst.position()
                val done = ctx.decompressDirectByteBufferStream(dst, src)
                require(done || input < src.position() || output < dst.position()) { "Incomplete Zstd frame" }
            } while (!done)
            require(!src.hasRemaining() && !dst.hasRemaining()) { "Expected one complete Zstd frame" }
        }
        ByteArray(size).also { dst.flip().get(it) }
    }
}
