package org.tsl.yuiatlas.core.nbt

import net.jpountz.lz4.LZ4BlockOutputStream
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.Path
import java.util.zip.DeflaterOutputStream
import java.util.zip.GZIPOutputStream

/** Minimal Anvil writer for synthetic fixtures. */
object McaTestWriter {
    sealed interface Entry
    data class Chunk(val nbt: NbtCompound, val compression: Int, val external: Boolean = false) : Entry
    /** Raw location / payload override to inject corruption. `sectorOffset < 0` = place [payload] at the next free sector. */
    data class Raw(val sectorOffset: Int, val sectorCount: Int, val payload: ByteArray? = null) : Entry

    fun compress(compression: Int, raw: ByteArray): ByteArray {
        val bos = ByteArrayOutputStream()
        when (compression) {
            RegionReader.GZIP -> GZIPOutputStream(bos).use { it.write(raw) }
            RegionReader.ZLIB -> DeflaterOutputStream(bos).use { it.write(raw) }
            RegionReader.NONE -> bos.write(raw)
            RegionReader.LZ4 -> LZ4BlockOutputStream(bos).use { it.write(raw) }
            else -> error("unsupported $compression")
        }
        return bos.toByteArray()
    }

    /** [entries] keyed by region-local (x, z). Writes `r.<rx>.<rz>.mca` plus any `.mcc` into [dir]. */
    fun write(dir: Path, rx: Int, rz: Int, entries: Map<Pair<Int, Int>, Entry>): Path {
        val locations = IntArray(1024)
        val body = ByteArrayOutputStream()
        var nextSector = 2
        val raws = ArrayList<Pair<Int, Raw>>()
        for ((pos, entry) in entries) {
            val index = pos.first + pos.second * 32
            when (entry) {
                is Raw -> raws += index to entry
                is Chunk -> {
                    val compressed = compress(entry.compression, NbtWriter.encode(entry.nbt))
                    val payload: ByteArray
                    val type: Int
                    if (entry.external) {
                        Files.write(dir.resolve("c.${rx * 32 + pos.first}.${rz * 32 + pos.second}.mcc"), compressed)
                        payload = ByteArray(0)
                        type = entry.compression or RegionReader.EXTERNAL_FLAG
                    } else {
                        payload = compressed
                        type = entry.compression
                    }
                    val chunk = ByteBuffer.allocate(5 + payload.size).putInt(payload.size + 1).put(type.toByte()).put(payload)
                    val sectors = (chunk.capacity() + 4095) / 4096
                    body.write(chunk.array())
                    body.write(ByteArray(sectors * 4096 - chunk.capacity()))
                    locations[index] = (nextSector shl 8) or sectors
                    nextSector += sectors
                }
            }
        }
        for ((index, raw) in raws) {
            val offset = if (raw.sectorOffset < 0) nextSector else raw.sectorOffset
            locations[index] = (offset shl 8) or raw.sectorCount
            raw.payload?.let {
                body.write(it)
                body.write(ByteArray((4096 - it.size % 4096) % 4096))
                nextSector += (it.size + 4095) / 4096
            }
        }
        val header = ByteBuffer.allocate(8192)
        for (l in locations) header.putInt(l)
        val file = dir.resolve("r.$rx.$rz.mca")
        Files.write(file, header.array() + body.toByteArray())
        return file
    }
}
