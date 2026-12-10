package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore.Companion.PALETTE_FILE
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore.Companion.shardFileName
import java.io.ByteArrayOutputStream
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.READ
import java.nio.file.StandardOpenOption.WRITE
import java.util.HexFormat
import java.util.TreeMap
import java.util.zip.CRC32

/**
 * Makes `maps/{world}/` ready for [ShardedVmapStore]. A legacy single file `maps/{world}.vmap` is split once: its
 * CRC-checked Zstd frames are copied byte-for-byte (never decompressed) into `s.{sx}.{sz}.vmap` shards that keep the
 * same palette IDs, and its palette frame becomes `palette.vpal`, a standard VMAP with an empty directory.
 *
 * Everything is built in the sibling `.{world}.migrating/`, re-read and verified, then stamped with the source identity.
 * Only then is the source renamed to `{world}.vmap.migrated` and the staging directory atomically renamed to `{world}/`.
 * A rerun resumes a stamp that matches its source or rebuilds an unstamped one. Files that are not ours (an existing
 * backup, unknown files in the staging directory, a symlink or non-directory staging path, a legacy file next to an
 * existing world directory, a stamp in an existing world directory that does not match the backup) are never touched.
 * [afterStep] is a fault-injection point for tests ("staged", "backedUp").
 */
internal fun prepareShardDirectory(dir: Path, dimension: Dimension, afterStep: (String) -> Unit = {}) =
    LegacyMigration.prepare(dir.toAbsolutePath().normalize(), dimension, afterStep)

private object LegacyMigration {
    const val STAMP = ".migration-complete"
    const val BATCH = 4096 // directory entries per streamed read (160 KiB)
    const val COALESCE = 8 shl 20 // read one superchunk's adjacent frames at once up to this size
    val ours = Regex("""s\.-?\d+\.-?\d+\.vmap|""" + Regex.escape(PALETTE_FILE) + """|\.migration-complete""")
    const val MAX_STAMP = 1024L

    fun prepare(dir: Path, dimension: Dimension, afterStep: (String) -> Unit): Unit = synchronized(this) {
        val name = dir.fileName.toString()
        val legacy = dir.resolveSibling("$name.vmap")
        val backup = dir.resolveSibling("$name.vmap.migrated")
        val staging = dir.resolveSibling(".$name.migrating")
        if (Files.isDirectory(dir)) { dropOwnStamp(dir, backup); return }
        check(Files.notExists(dir, NOFOLLOW_LINKS)) { "$dir exists but is not a directory" }
        if (Files.exists(staging, NOFOLLOW_LINKS)) {
            check(Files.isDirectory(staging, NOFOLLOW_LINKS)) { "Refusing to use $staging: not a real directory" }
            if (!resumable(staging, legacy, backup)) discard(staging)
        }
        if (Files.notExists(staging, NOFOLLOW_LINKS)) {
            if (Files.notExists(legacy)) { Files.createDirectories(dir); return }
            check(Files.notExists(backup, NOFOLLOW_LINKS)) { "Refusing to migrate $legacy: $backup already exists" }
            try { stage(legacy, staging, dimension) } catch (e: Throwable) {
                runCatching { discard(staging) }.exceptionOrNull()?.let(e::addSuppressed)
                throw e
            }
            afterStep("staged")
        }
        if (Files.exists(legacy)) {
            check(Files.notExists(backup, NOFOLLOW_LINKS)) { "Refusing to overwrite $backup" }
            Files.move(legacy, backup, ATOMIC_MOVE); syncVmapDirectory(dir.parent)
            afterStep("backedUp")
        }
        check(Files.notExists(dir, NOFOLLOW_LINKS)) { "Refusing to replace $dir" }
        Files.move(staging, dir, ATOMIC_MOVE); syncVmapDirectory(dir.parent)
        Files.delete(dir.resolve(STAMP))
    }

    /** Finishes a crash between publishing and stamp removal, but only for a real directory whose stamp names our backup. */
    fun dropOwnStamp(dir: Path, backup: Path) {
        val stamp = dir.resolve(STAMP)
        if (!Files.isDirectory(dir, NOFOLLOW_LINKS) || !Files.isRegularFile(stamp, NOFOLLOW_LINKS)) return
        if (!Files.isRegularFile(backup, NOFOLLOW_LINKS) || Files.size(stamp) > MAX_STAMP) return
        if (Files.readString(stamp) == identity(backup)) Files.delete(stamp)
    }

    /** A stamped staging directory is resumed only while its stamp still names the file it was built from. */
    fun resumable(staging: Path, legacy: Path, backup: Path): Boolean {
        val stamp = staging.resolve(STAMP)
        if (!Files.isRegularFile(stamp, NOFOLLOW_LINKS) || Files.size(stamp) > MAX_STAMP) return false
        val id = Files.readString(stamp)
        if (Files.exists(legacy)) return Files.notExists(backup, NOFOLLOW_LINKS) && id == identity(legacy)
        // The source is already renamed: the staged copy may be the only published form, so never discard it here.
        check(Files.exists(backup) && id == identity(backup)) { "Cannot match $staging to $backup; resolve manually" }
        return true
    }

    fun identity(file: Path) = FileChannel.open(file, READ).use { identity(it) }
    fun identity(ch: FileChannel) = "${ch.size()}:" + HexFormat.of().formatHex(ch.readAt(0, minOf(ch.size(), VMAP_HEADER_SIZE.toLong()).toInt()))

    fun discard(staging: Path) {
        val files = Files.list(staging).use { it.toList() }
        val foreign = files.filterNot { ours.matches(it.fileName.toString()) && Files.isRegularFile(it, NOFOLLOW_LINKS) }
        check(foreign.isEmpty()) { "Refusing to delete $staging: unexpected ${foreign.map { it.fileName }}" }
        files.forEach(Files::delete); Files.delete(staging)
    }

    fun stage(legacy: Path, staging: Path, dimension: Dimension) {
        Files.createDirectory(staging)
        FileChannel.open(legacy, READ).use { src ->
            val source = VmapReader(src.size()) { off, size -> src.readAt(off, size) }
            val h = source.readHeader()
            require(h.dimension == dimension) { "Wrong VMAP dimension" }
            val states = source.readPalette() // CRC32 and full table decode
            val palette = src.readAt(h.paletteOffset, h.paletteSize).also { verify(it, h.paletteCrc32) }
            val stamp = identity(src)

            // Pass 1: stream the directory once for its CRC32 and strict key order.
            val crc = CRC32(); val all = Cursor(src, h, 0, h.indexCount, crc); var prev: VmapKey? = null
            repeat(h.indexCount) {
                val key = all.next().key
                require(prev.let { it == null || it < key }) { "Unsorted or duplicate VMAP key" }
                prev = key
            }
            require(crc.value.toInt() == h.indexCrc32) { "VMAP CRC32 mismatch" }
            require(h.indexCount % 5 == 0) { "Incomplete LOD set" }

            // Pass 2: (lod,x,z) order puts a superchunk's five entries at i, i+n, ..., i+4n, and x-major order makes every
            // shard column (one sx) a contiguous run, so only that column's raw entries (200 B each) are bucketed by sz.
            val n = h.indexCount / 5
            val lods = List(5) { Cursor(src, h, it * n, (it + 1) * n) }
            val column = TreeMap<Int, ByteArrayOutputStream>()
            var sx = 0; var copied = 0
            fun flush() {
                column.forEach { (sz, raw) -> copied += writeShard(src, staging.resolve(shardFileName(sx, sz)), h, palette, raw.toByteArray()) }
                column.clear()
            }
            repeat(n) {
                val set = lods.map { it.next() }
                val x = set[0].key.scX; val z = set[0].key.scZ
                set.forEachIndexed { lod, e -> require(e.key == VmapKey(lod, x, z)) { "Incomplete LOD set" } }
                if (column.isNotEmpty() && Math.floorDiv(x, SHARD_SPAN) != sx) flush()
                sx = Math.floorDiv(x, SHARD_SPAN)
                val raw = le(ByteArray(5 * VMAP_ENTRY_SIZE)); set.forEach { it.write(raw) }
                column.getOrPut(Math.floorDiv(z, SHARD_SPAN)) { ByteArrayOutputStream() }.write(raw.array())
            }
            flush()
            check(copied == n) { "Migrated $copied of $n superchunks" }
            val paletteFile = staging.resolve(PALETTE_FILE)
            writeShard(src, paletteFile, h, palette, ByteArray(0))
            check(FileChannel.open(paletteFile, READ).use { ch -> VmapReader(ch.size()) { o, s -> ch.readAt(o, s) }.readPalette() } == states)

            syncVmapDirectory(staging)
            FileChannel.open(staging.resolve(STAMP), CREATE_NEW, WRITE).use { it.append(stamp.toByteArray()); it.force(true) }
            syncVmapDirectory(staging)
        }
    }

    /** Copies CRC-checked frames, appends the palette frame, a (lod,x,z)-sorted index and a generation-0 header, then re-reads it all. */
    fun writeShard(src: FileChannel, path: Path, h: VmapHeader, palette: ByteArray, raw: ByteArray): Int {
        val old = le(raw)
        val sets = List(raw.size / (5 * VMAP_ENTRY_SIZE)) { List(5) { VmapEntry.read(old, h.paletteOffset) } }
        val expected = FileChannel.open(path, CREATE_NEW, WRITE).use { out ->
            out.position(VMAP_HEADER_SIZE.toLong())
            val moved = sets.map { copy(src, out, it) }
            val entries = (0..4).flatMap { lod -> moved.map { it[lod] } }
            val index = le(ByteArray(raw.size)); entries.forEach { it.write(index) }
            val paletteOffset = out.position(); out.append(palette)
            val indexOffset = out.position(); out.append(index.array())
            out.position(0)
            out.append(VmapHeader(h.dimension, paletteOffset, palette.size, indexOffset, entries.size, h.paletteRawSize,
                h.paletteCrc32, crc(index.array()), 0).encode())
            out.force(true)
            entries
        }
        FileChannel.open(path, READ).use { ch ->
            val r = VmapReader(ch.size()) { off, size -> ch.readAt(off, size) }
            val w = r.readHeader()
            check(w.dimension == h.dimension && w.paletteRawSize == h.paletteRawSize && ch.readAt(w.paletteOffset, w.paletteSize).contentEquals(palette))
            check(r.readDirectory() == expected) { "Migrated directory differs in $path" } // CRC32, order, overlap, LOD sets
            expected.forEach { r.stored(it) } // every frame CRC32 re-read from the new file
        }
        return sets.size
    }

    /** One read when a superchunk's frames are adjacent (as VmapStore appends them); each frame's CRC32 is checked. */
    fun copy(src: FileChannel, out: FileChannel, set: List<VmapEntry>): List<VmapEntry> {
        val start = set[0].dataOffset; val end = set[4].dataOffset + set[4].compressedSize
        val adjacent = set.zipWithNext().all { (a, b) -> b.dataOffset == a.dataOffset + a.compressedSize } && end - start <= COALESCE
        if (!adjacent) return set.map { e ->
            val bytes = src.readAt(e.dataOffset, e.compressedSize).also { verify(it, e.crc32) }
            e.copy(dataOffset = out.position()).also { out.append(bytes) }
        }
        val bytes = src.readAt(start, (end - start).toInt())
        for (e in set) {
            val sum = CRC32().apply { update(bytes, (e.dataOffset - start).toInt(), e.compressedSize) }.value.toInt()
            require(sum == e.crc32) { "VMAP CRC32 mismatch" }
        }
        val base = out.position(); out.append(bytes)
        return set.map { it.copy(dataOffset = base + it.dataOffset - start) }
    }

    /** Streams directory entries [pos, end) in bounded batches, optionally feeding the raw bytes to a CRC. */
    class Cursor(private val ch: FileChannel, private val h: VmapHeader, private var pos: Int, private val end: Int, private val crc: CRC32? = null) {
        private var buf = le(ByteArray(0))
        fun next(): VmapEntry {
            if (!buf.hasRemaining()) {
                val count = minOf(BATCH, end - pos); check(count > 0)
                val bytes = ch.readAt(h.indexOffset + pos.toLong() * VMAP_ENTRY_SIZE, count * VMAP_ENTRY_SIZE)
                crc?.update(bytes); pos += count; buf = le(bytes)
            }
            return VmapEntry.read(buf, h.paletteOffset)
        }
    }
}
