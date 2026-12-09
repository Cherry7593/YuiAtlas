package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.SuperChunkData
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID
import java.nio.file.StandardCopyOption.*
import java.nio.file.StandardOpenOption.*
import java.time.Instant
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.write

interface VmapWriter {
    fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long = Instant.now().epochSecond)
    fun put(chunk: SuperChunkData, updatedAtSec: Long = Instant.now().epochSecond) = putAll(listOf(chunk), updatedAtSec)
    fun compact()
}

/** Local, single-writer-process store. Different handles for the same path share the publication lock. */
class VmapStore(path: Path, val dimension: Dimension = Dimension.OVERWORLD) : VmapWriter {
    private val path = path.toFile().canonicalFile.toPath()
    private val lock = locks[Math.floorMod(this.path.hashCode(), locks.size)]

    private val instanceId = UUID.randomUUID()

    /** Pin both mutable header slots in memory; all remaining published bytes are append-only on this handle. */
    fun <T> snapshot(action: (VmapSnapshot) -> T): T {
        val (ch, image) = lock.read {
            val channel = FileChannel.open(path, READ)
            try {
                val headerBytes = channel.readAt(0, VMAP_HEADER_SIZE)
                val h = VmapHeader.decode(headerBytes, channel.size())
                require(h.dimension == dimension)
                val attr = Files.readAttributes(path, BasicFileAttributes::class.java)
                val identity = "$instanceId:${attr.fileKey()}:${attr.creationTime()}:${h.generation}"
                val tag = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(identity.toByteArray()))
                val length = h.indexOffset + h.indexCount.toLong() * VMAP_ENTRY_SIZE
                channel to VmapSnapshot(length, "\"$tag\"", attr.lastModifiedTime().toMillis(), h) { off, size ->
                    val prefix = (VMAP_HEADER_SIZE - off).coerceIn(0, size.toLong()).toInt()
                    if (prefix == 0) channel.readAt(off, size)
                    else ByteArray(size).also { dst ->
                        headerBytes.copyInto(dst, 0, off.toInt(), off.toInt() + prefix)
                        if (prefix < size) channel.readAt(off + prefix, size - prefix).copyInto(dst, prefix)
                    }
                }
            } catch (e: Throwable) { channel.close(); throw e }
        }
        return ch.use { action(image) }
    }

    /** Capture the header under lock; the open file and immutable ranges pin this generation even across compact. */
    fun <T> read(action: (VmapReader) -> T): T {
        val (ch, reader) = lock.read {
            val ch = FileChannel.open(path, READ)
            try { ch to checkedReader(ch) } catch (e: Throwable) { ch.close(); throw e }
        }
        return ch.use { action(reader) }
    }
    fun readSuperChunk(x: Int, z: Int) = read { it.readSuperChunk(x, z) }

    override fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long) = putAll(chunks, updatedAtSec, emptyList())

    /** Keep source states from scanned sections, including buried states omitted from LOD0. */
    fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>) = lock.write {
        check(lock.writeHoldCount == 1) { "Nested VMAP write" }
        fun commit(ch: FileChannel, old: VmapReader?) {
            val palette = old?.palette ?: Palette()
            sourceStates.forEach { palette.states.id(it) }
            val entries = old?.readDirectory().orEmpty().associateByTo(sortedMapOf()) { it.key }
            ch.position(maxOf(ch.size(), VMAP_HEADER_SIZE.toLong()))
            for (chunk in chunks) {
                require(chunk.lods.size == 4) { "Expected four LOD grids" }
                for (lod in 0..4) {
                    val key = VmapKey(lod, chunk.scX, chunk.scZ)
                    val raw = if (lod == 0) Payload.sections(chunk.sections, palette) else Payload.grid(lod, chunk.lods[lod-1], palette)
                    val bytes = pack(raw)
                    entries[key] = VmapEntry(key, ch.position(), bytes.size, raw.size, crc(bytes), updatedAtSec)
                    ch.append(bytes)
                }
            }
            publish(ch, entries.values, palette, next(old))
        }
        if (Files.notExists(path)) replace { commit(it, null) }
        else FileChannel.open(path, READ, WRITE).use { commit(it, checkedReader(it)) }
    }

    override fun compact() = lock.write {
        check(lock.writeHoldCount == 1) { "Nested VMAP write" }
        FileChannel.open(path, READ).use { oldChannel ->
            val old = checkedReader(oldChannel)
            replace { dest ->
                dest.position(VMAP_HEADER_SIZE.toLong())
                val entries = old.readDirectory().map { e ->
                    e.copy(dataOffset = dest.position()).also { dest.append(old.stored(e)) }
                }
                publish(dest, entries, old.palette, next(old), freshCopy = true)
            }
        }
    }

    private fun next(old: VmapReader?) = Math.incrementExact(old?.readHeader()?.generation ?: -1L)
    private fun checkedReader(ch: FileChannel) = VmapReader(ch.size()) { offset, size ->
        val buf = ByteBuffer.allocate(size)
        while (buf.hasRemaining()) require(ch.read(buf, offset + buf.position()) > 0) { "Short VMAP file" }
        buf.array()
    }.also { require(it.readHeader().dimension == dimension) { "Wrong VMAP dimension" } }

    private fun publish(ch: FileChannel, entries: Collection<VmapEntry>, palette: Palette, generation: Long, freshCopy: Boolean = false) {
        require(entries.size <= MAX_ENTRIES)
        val raw = palette.encode(); val bytes = pack(raw)
        val paletteOffset = ch.position(); ch.append(bytes)
        val buf = le(ByteArray(entries.size * VMAP_ENTRY_SIZE)); entries.forEach { it.write(buf) }
        val indexOffset = ch.position(); ch.append(buf.array()); ch.force(true)
        val header = VmapHeader(dimension, paletteOffset, bytes.size, indexOffset, entries.size, raw.size,
            crc(bytes), crc(buf.array()), generation)
        if (freshCopy) {
            // Seed the other slot too: a freshly compacted image always starts with VMAP.
            val fallback = header.copy(generation = generation - 1)
            ch.position((fallback.generation % 2) * SLOT); ch.append(fallback.encode())
        }
        ch.position((generation % 2) * SLOT); ch.append(header.encode()); ch.force(true)
    }
    private fun replace(write: (FileChannel) -> Unit) {
        val tmp = Files.createTempFile(path.parent, ".vmap-", ".tmp")
        try {
            FileChannel.open(tmp, WRITE).use(write)
            Files.move(tmp, path, ATOMIC_MOVE, REPLACE_EXISTING)
        } finally { Files.deleteIfExists(tmp) }
    }
    private fun FileChannel.append(bytes: ByteArray) { val b = ByteBuffer.wrap(bytes); while (b.hasRemaining()) write(b) }
    private companion object { val locks = Array(64) { ReentrantReadWriteLock() } }
}
