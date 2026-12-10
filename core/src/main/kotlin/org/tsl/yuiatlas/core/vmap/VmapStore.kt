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

internal fun FileChannel.append(bytes: ByteArray) { val b = ByteBuffer.wrap(bytes); while (b.hasRemaining()) write(b) }

/**
 * Forces directory metadata (renames, creations) to disk. Only platforms that cannot open a directory as a channel
 * (Windows: access denied; no directory channels: unsupported) are skipped; any other IOException propagates.
 */
internal fun syncVmapDirectory(dir: Path) {
    val ch = try { FileChannel.open(dir, READ) }
    catch (e: UnsupportedOperationException) { return }
    catch (e: java.nio.file.AccessDeniedException) {
        if (System.getProperty("os.name", "").startsWith("Windows", ignoreCase = true)) return else throw e
    }
    ch.use { it.force(true) }
}

interface VmapWriter {
    fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long = Instant.now().epochSecond)
    fun put(chunk: SuperChunkData, updatedAtSec: Long = Instant.now().epochSecond) = putAll(listOf(chunk), updatedAtSec)
    fun compact()
}

/** A per-world map store: legacy single-file [VmapStore] or [ShardedVmapStore]. */
interface WorldMapStore : VmapWriter {
    val dimension: Dimension
    override fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long) { putAll(chunks, updatedAtSec, emptyList()) }
    /** Keep source states from scanned sections, including buried states omitted from LOD0. */
    fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>)
    fun readSuperChunk(x: Int, z: Int): SuperChunkData?
    /** One consistent VMAP representation; usable only inside [action]. */
    fun <T> snapshot(action: (VmapSnapshot) -> T): T
    fun <T> read(action: (VmapReader) -> T): T = snapshot { s -> action(VmapReader(s.length) { o, n -> s.read(o, n) }) }
}

/**
 * Local, single-writer-process store. Different public handles for the same path share the publication lock;
 * [exclusive] handles own a private lock and must be the only writer of their path.
 */
class VmapStore private constructor(
    path: Path, override val dimension: Dimension, privateLock: Boolean,
) : WorldMapStore {
    constructor(path: Path, dimension: Dimension = Dimension.OVERWORLD) : this(path, dimension, false)

    private val path = path.toFile().canonicalFile.toPath()
    private val lock = if (privateLock) ReentrantReadWriteLock() else locks[Math.floorMod(this.path.hashCode(), locks.size)]

    private val instanceId = UUID.randomUUID()
    private var fileEpoch = 0L // advanced under the writer lock on atomic replacement, not on append

    /** Pin both mutable header slots in memory; all remaining published bytes are append-only on this handle. */
    override fun <T> snapshot(action: (VmapSnapshot) -> T): T {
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
                channel to VmapSnapshot(length, "\"$tag\"", attr.lastModifiedTime().toMillis(), h, fileEpoch) { off, size ->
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
    override fun <T> read(action: (VmapReader) -> T): T {
        val (ch, reader) = lock.read {
            val ch = FileChannel.open(path, READ)
            try { ch to checkedReader(ch) } catch (e: Throwable) { ch.close(); throw e }
        }
        return ch.use { action(reader) }
    }
    override fun readSuperChunk(x: Int, z: Int): SuperChunkData? = read { it.readSuperChunk(x, z) }

    override fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>): Unit =
        writeChunks(chunks, updatedAtSec, frozen = false) { old -> (old ?: Palette()).also { p -> sourceStates.forEach { p.states.id(it) } } }

    /**
     * Like [putAll], but IDs come from [seed], a prefix of one append-only global palette. The file keeps the longer of
     * its own palette and [seed] per table (each must be a prefix of the other), so a racing writer holding an older
     * seed never rolls IDs back. Names missing from the result are rejected, never appended locally.
     */
    internal fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, seed: VmapPalette): Unit =
        writeChunks(chunks, updatedAtSec, frozen = true) { old ->
            (old ?: Palette()).also { p -> extend(p.states, seed.blockStates); extend(p.biomes, seed.biomes) }
        }

    private fun writeChunks(
        chunks: Iterable<SuperChunkData>, updatedAtSec: Long, frozen: Boolean, paletteOf: (Palette?) -> Palette,
    ): Unit = lock.write {
        check(lock.writeHoldCount == 1) { "Nested VMAP write" }
        fun commit(ch: FileChannel, old: VmapReader?) {
            val palette = paletteOf(old?.palette)
            val states = palette.states.strings.size; val biomes = palette.biomes.strings.size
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
            if (frozen) require(palette.states.strings.size == states && palette.biomes.strings.size == biomes) {
                "Name missing from the supplied global palette"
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
    private fun checkedReader(ch: FileChannel) = VmapReader(ch.size()) { offset, size -> ch.readAt(offset, size) }.also { require(it.readHeader().dimension == dimension) { "Wrong VMAP dimension" } }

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
            fileEpoch++
            syncVmapDirectory(path.parent)
        } finally { Files.deleteIfExists(tmp) }
    }

    internal companion object {
        private val locks = Array(64) { ReentrantReadWriteLock() }

        /** A handle with its own lock (no shared stripe): the caller keeps it as the single stable handle of [path]. */
        fun exclusive(path: Path, dimension: Dimension) = VmapStore(path, dimension, true)

        /** Appends the tail of [seed] after checking that [table] and [seed] agree on their common prefix. */
        private fun extend(table: StringTable, seed: List<String>) {
            val own = table.strings
            val n = minOf(own.size, seed.size)
            require(own.subList(0, n) == seed.subList(0, n)) { "Palette diverges from the global palette prefix" }
            for (i in n until seed.size) require(table.id(seed[i]) == i) { "Duplicate palette entry" }
        }
    }
}
