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

/** Install a synced sibling file. Cleanup failures must not hide the write, move or directory-sync failure. */
internal fun <T> replaceVmap(path: Path, tmp: Path, onMoved: () -> Unit = {}, write: () -> T): T =
    AutoCloseable { Files.deleteIfExists(tmp) }.use {
        val result = write()
        Files.move(tmp, path, ATOMIC_MOVE, REPLACE_EXISTING)
        onMoved() // old pins are stale even if the following sync fails
        syncVmapDirectory(path.parent)
        result
    }

interface VmapWriter {
    fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long = Instant.now().epochSecond)
    fun put(chunk: SuperChunkData, updatedAtSec: Long = Instant.now().epochSecond) = putAll(listOf(chunk), updatedAtSec)
    fun compact()
}

/**
 * What one incremental write actually did (see [WorldMapStore.putAllChanges]). Coordinates are super-chunk (scX, scZ).
 * A super-chunk given more than once in one batch is reported once: in [changed] if any of its occurrences wrote a frame.
 */
class VmapWriteResult(
    /** Super-chunks with at least one LOD frame (re)written, new super-chunks included. */
    val changed: Set<Pair<Int, Int>>,
    /** Super-chunks whose five decompressed payloads all equal the stored ones: nothing was written for them. */
    val unchanged: Set<Pair<Int, Int>>,
    /**
     * True when this call made a new generation visible (frames, palette growth, or a sharded world publish).
     * False: no file was touched and the published etag(s) stay the same.
     */
    val published: Boolean,
) {
    override fun toString() = "VmapWriteResult(changed=$changed, unchanged=$unchanged, published=$published)"
}

/** A per-world map store: legacy single-file [VmapStore] or [ShardedVmapStore]. */
interface WorldMapStore : VmapWriter {
    val dimension: Dimension
    override fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long) { putAll(chunks, updatedAtSec, emptyList()) }
    /**
     * Keep source states from scanned sections, including buried states omitted from LOD0. Same write as
     * [putAllChanges] (incremental for [VmapStore] / [ShardedVmapStore]), result discarded.
     */
    fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>)

    /**
     * Like [putAll], but reports which super-chunks actually changed. The built-in stores compare each LOD's
     * decompressed payload with the stored one: unchanged frames keep their entry (offset, CRC, updatedAtSec), a
     * super-chunk without any changed frame is not recompressed, and a batch without changes (and without palette
     * growth) commits and publishes nothing. Failures propagate exactly like [putAll]. This default (for wrappers)
     * delegates to [putAll] and conservatively reports every given super-chunk as changed and published.
     */
    fun putAllChanges(
        chunks: Iterable<SuperChunkData>, updatedAtSec: Long = Instant.now().epochSecond,
        sourceStates: Iterable<String> = emptyList(),
    ): VmapWriteResult {
        val list = chunks.toList()
        putAll(list, updatedAtSec, sourceStates)
        return VmapWriteResult(list.mapTo(LinkedHashSet()) { it.scX to it.scZ }, emptySet(), true)
    }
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

    /** Pin the file and its mutable header under the lock; user code runs unlocked, with just the channel held. */
    private fun <I, T> pinned(capture: (FileChannel) -> I, action: (I) -> T): T {
        val (ch, image) = lock.read {
            val channel = FileChannel.open(path, READ)
            try {
                channel to capture(channel)
            } catch (t: Throwable) {
                runCatching { channel.close() }.exceptionOrNull()?.let(t::addSuppressed)
                throw t
            }
        }
        return ch.use { action(image) }
    }

    override fun <T> snapshot(action: (VmapSnapshot) -> T): T = pinned(::captureSnapshot, action)

    private fun captureSnapshot(channel: FileChannel): VmapSnapshot {
        val headerBytes = channel.readAt(0, VMAP_HEADER_SIZE)
        val h = VmapHeader.decode(headerBytes, channel.size())
        require(h.dimension == dimension)
        val attr = Files.readAttributes(path, BasicFileAttributes::class.java)
        val identity = "$instanceId:${attr.fileKey()}:${attr.creationTime()}:${h.generation}"
        val tag = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(identity.toByteArray()))
        val length = h.indexOffset + h.indexCount.toLong() * VMAP_ENTRY_SIZE
        return VmapSnapshot(length, "\"$tag\"", attr.lastModifiedTime().toMillis(), h, fileEpoch) { off, dst, start, size ->
            val prefix = (VMAP_HEADER_SIZE - off).coerceIn(0, size.toLong()).toInt()
            if (prefix > 0) headerBytes.copyInto(dst, start, off.toInt(), off.toInt() + prefix)
            if (prefix < size) channel.readIntoAt(off + prefix, dst, start + prefix, size - prefix)
        }
    }

    override fun <T> read(action: (VmapReader) -> T): T = pinned(::checkedReader, action)
    override fun readSuperChunk(x: Int, z: Int): SuperChunkData? = read { it.readSuperChunk(x, z) }

    override fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>) {
        putAllChanges(chunks, updatedAtSec, sourceStates)
    }

    /**
     * Incremental write (see [WorldMapStore.putAllChanges]). New super-chunks and changed LOD frames are appended with
     * [updatedAtSec]; unchanged frames keep their entries. Commits only when a frame was appended or [sourceStates] /
     * new names grew the palette. A missing file is written whole (no comparison), exactly as before.
     */
    override fun putAllChanges(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>): VmapWriteResult =
        writeChunks(chunks, updatedAtSec, frozen = false) { old -> (old ?: Palette()).also { p -> sourceStates.forEach { p.states.id(it) } } }.result

    /**
     * Like [putAllChanges], but IDs come from [seed], a prefix of one append-only global palette. The file keeps the
     * longer of its own palette and [seed] per table (each must be a prefix of the other), so a racing writer holding an
     * older seed never rolls IDs back. Names missing from the result are rejected, never appended locally. Without a
     * changed frame nothing is committed, even when [seed] is longer than the file's palette (the global palette lives
     * elsewhere; the shard palette only has to cover its own frames).
     */
    internal fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, seed: VmapPalette): VmapCommit =
        writeChunks(chunks, updatedAtSec, frozen = true) { old ->
            (old ?: Palette()).also { p -> extend(p.states, seed.blockStates); extend(p.biomes, seed.biomes) }
        }

    private fun writeChunks(
        chunks: Iterable<SuperChunkData>, updatedAtSec: Long, frozen: Boolean, paletteOf: (Palette?) -> Palette,
    ): VmapCommit = lock.write {
        check(lock.writeHoldCount == 1) { "Nested VMAP write" }
        fun commit(ch: FileChannel, old: VmapReader?): VmapCommit {
            // Sizes before paletteOf, which extends the reader's palette object in place.
            val oldStates = old?.palette?.states?.strings?.size; val oldBiomes = old?.palette?.biomes?.strings?.size
            val palette = paletteOf(old?.palette)
            val states = palette.states.strings.size; val biomes = palette.biomes.strings.size
            // The validated directory is already sorted. Index only this batch's replacements;
            // an unchanged flush needs neither a second tree of all entries nor a merged list.
            val previous = old?.readDirectory().orEmpty()
            val updates = sortedMapOf<VmapKey, VmapEntry>()
            ch.position(maxOf(ch.size(), VMAP_HEADER_SIZE.toLong()))
            val changed = LinkedHashSet<Pair<Int, Int>>(); val unchanged = LinkedHashSet<Pair<Int, Int>>()
            for (chunk in chunks) {
                require(chunk.lods.size == 4) { "Expected four LOD grids" }
                var wrote = false
                for (lod in 0..4) {
                    val key = VmapKey(lod, chunk.scX, chunk.scZ)
                    val raw = if (lod == 0) Payload.sections(chunk.sections, palette) else Payload.grid(lod, chunk.lods[lod-1], palette)
                    // A brand-new file keeps the original non-incremental write; otherwise compare decompressed payloads
                    // (IDs are stable: the palette only ever appends), so a frame compressed differently still matches.
                    val prev = if (old != null) updates[key] ?: old.find(key) else null
                    if (prev != null && sameRaw(ch, prev, raw)) continue
                    val bytes = pack(raw)
                    updates[key] = VmapEntry(key, ch.position(), bytes.size, raw.size, crc(bytes), updatedAtSec)
                    ch.append(bytes)
                    wrote = true
                }
                if (wrote) changed += chunk.scX to chunk.scZ else unchanged += chunk.scX to chunk.scZ
            }
            if (frozen) require(palette.states.strings.size == states && palette.biomes.strings.size == biomes) {
                "Name missing from the supplied global palette"
            }
            val grew = states != oldStates || biomes != oldBiomes
            val publishing = old == null || changed.isNotEmpty() || (!frozen && grew)
            val entries = mergeDirectory(previous, updates.values)
            val generation = if (publishing) next(old).also { publish(ch, entries, palette, it) } else old.readHeader().generation
            unchanged.removeAll(changed)
            val frames = entries.sumOf { it.compressedSize.toLong() }
            return VmapCommit(VmapWriteResult(changed, unchanged, publishing), generation, frames)
        }
        if (Files.notExists(path)) replace { commit(it, null) }
        else FileChannel.open(path, READ, WRITE).use { commit(it, checkedReader(it)) }
    }

    private fun mergeDirectory(old: List<VmapEntry>, updates: Collection<VmapEntry>): Collection<VmapEntry> {
        if (updates.isEmpty()) return old
        if (old.isEmpty()) return updates
        val merged = ArrayList<VmapEntry>(old.size + updates.size)
        var i = 0
        for (e in updates) {
            while (i < old.size && old[i].key < e.key) merged.add(old[i++])
            if (i < old.size && old[i].key == e.key) i++
            merged.add(e)
        }
        while (i < old.size) merged.add(old[i++])
        return merged
    }

    /**
     * True if [e]'s stored frame decompresses to exactly [raw]. Reads through the write channel, so entries appended
     * earlier in the same batch are compared too. A damaged frame (CRC, Zstd) counts as changed and gets rewritten.
     */
    private fun sameRaw(ch: FileChannel, e: VmapEntry, raw: ByteArray): Boolean {
        if (e.uncompressedSize != raw.size) return false
        return try {
            val stored = ch.readAt(e.dataOffset, e.compressedSize)
            crc(stored) == e.crc32 && unpack(stored, e.uncompressedSize).contentEquals(raw)
        } catch (_: IllegalArgumentException) { false }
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
    private fun <T> replace(write: (FileChannel) -> T): T {
        val tmp = Files.createTempFile(path.parent, ".vmap-", ".tmp")
        return replaceVmap(path, tmp, onMoved = { fileEpoch++ }) { FileChannel.open(tmp, WRITE).use(write) }
    }

    /**
     * One finished [writeChunks] call: [generation] is the file's current header generation (new when published),
     * [liveFrameBytes] the sum of compressedSize over that generation's directory.
     */
    internal class VmapCommit(val result: VmapWriteResult, val generation: Long, val liveFrameBytes: Long)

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
