package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.SuperChunkData
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.READ
import java.nio.file.attribute.BasicFileAttributes
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.HexFormat
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Super-chunks per shard edge: shard (sx, sz) holds scX in [sx*SHARD_SPAN, (sx+1)*SHARD_SPAN). */
const val SHARD_SPAN = 64

/** Published metadata of one shard file; [etag] equals the etag of [ShardedVmapStore.shardSnapshot] for that generation. */
data class ShardMeta(
    val x: Int, val z: Int, val etag: String, val generation: Long,
    /** Super-chunks (each one has five LOD entries). */
    val count: Int,
    val fileSize: Long,
    /** Bytes a compacted copy would need: header + live frames + palette + index. */
    val liveBytes: Long,
) {
    /** Garbage a compaction would reclaim: superseded frames, old palettes/indexes, unpublished tails. Never negative. */
    val deadBytes: Long get() = maxOf(0L, fileSize - liveBytes)
}

/**
 * Immutable, atomically published state of a sharded world. Do not mutate [paletteFrame].
 *
 * [generation] grows by exactly 1 per publish (one `putAll` batch that changed a frame or the palette, a palette-only
 * extension; an unchanged batch publishes nothing) and by 2 when the
 * legacy compat layout is rebuilt (compaction, bloat), so a legacy client counting one publication per
 * `map_updated` event can never mistake a relayout for an append. After a restart it starts at twice the
 * generation sum derived from the files, which is never below any generation published before.
 * [etag] is `instance nonce + generation`: never reused for other content, different after every restart.
 */
data class WorldView(
    val etag: String, val generation: Long, val totalSuperChunks: Int,
    val totalFileBytes: Long, val totalLiveBytes: Long,
    /** Epoch milliseconds of the newest published file. */
    val updatedAt: Long,
    val paletteEtag: String, val palette: VmapPalette,
    /** LE u32 uncompressedSize + LE u32 crc32(compressed), then the Zstd palette frame (same as `/frame`). */
    val paletteFrame: ByteArray,
    /** Constant-time lookup by shard coordinates; contains no frame directories. */
    val shards: Map<Pair<Int, Int>, ShardMeta>,
)

/**
 * Directory of independent [VmapStore] shard files plus one append-only global palette ([PALETTE_FILE], a VMAP with
 * an empty directory). Every shard embeds a prefix of the global palette, so state/biome IDs agree across shards.
 *
 * Writes: unknown names are appended in memory under a short lock, `palette.vpal` is atomically replaced by a longer
 * copy (serialized, coalescing, directory-synced), then each shard of the batch is written under its own
 * [VmapStore] lock (writers of different shards never wait on each other). The whole batch, including the durable
 * palette, becomes visible with ONE short publish (copy-on-write of the shard metadata map, O(shards) + O(changed),
 * no directory reads or content digests): world generation +1. A failing batch still publishes the shards written before the
 * failure (and the palette) before rethrowing. A shard's published generation only grows, so a batch publishing
 * late never rolls back a newer description of the same shard; the description is read after the write, so any
 * transaction that reached the file is covered by its own or a later publish.
 *
 * Crash boundaries: the palette is fsynced, renamed and directory-synced before any shard uses its IDs; each shard
 * write is atomic ([VmapStore]); a batch is NOT atomic across shards (after a crash, any prefix of its shards may be
 * on disk, each one complete).
 *
 * A shard snapshot may briefly be newer than [view]; callers compare its etag with [ShardMeta.etag] and retry.
 * Use one instance per directory and process (reload exclusion is the caller's job).
 */
class ShardedVmapStore @JvmOverloads constructor(
    dir: Path, override val dimension: Dimension = Dimension.OVERWORLD, checkOpening: () -> Unit = {},
) : WorldMapStore {
    val dir: Path = dir.toAbsolutePath().normalize()
    private val palettePath: Path = this.dir.resolve(PALETTE_FILE)

    /** Stable handles (also of not yet published shards), so concurrent writers of a new shard share one lock. */
    private val handles = ConcurrentHashMap<Long, Shard>()
    /** Short: guards [names]. */
    private val namesLock = Any()
    /** Append-only superset of `palette.vpal`; names may be ahead of it only while being persisted. */
    private val names = Palette()
    /** Serializes `palette.vpal` replacement; the file only ever grows. */
    private val paletteFileLock = ReentrantLock()
    /** Latest durable palette: every seed handed to a shard writer is a prefix of it; published with the next batch. */
    @Volatile private var durable: PaletteState
    /** Short: swaps [state]. */
    private val publishLock = Any()
    @Volatile private var state: WorldState
    private val nonce = HexFormat.of().formatHex(ByteArray(8).also(SecureRandom()::nextBytes))

    /** Legacy single-file view cache (see CompatSnapshot.kt); lives and dies with this store. */
    internal val compat = CompatCache(dimension)

    init {
        checkOpening()
        prepareShardDirectory(this.dir, dimension)
        checkOpening()
        val found = scan()
        if (Files.notExists(palettePath)) {
            // Rebuilding the palette from shard files could renumber IDs other shards (and clients) depend on.
            check(found.isEmpty()) { "Shards exist but $palettePath is missing; refusing to rebuild the global palette" }
            writePalette(VmapPalette(emptyList(), emptyList()))
        }
        val palette = readPalette()
        palette.palette.blockStates.forEach(names.states::id); palette.palette.biomes.forEach(names.biomes::id)
        durable = palette
        val entries = HashMap<Pair<Int, Int>, ShardEntry>()
        var derived = palette.palette.blockStates.size.toLong() + palette.palette.biomes.size
        for ((k, path) in found) {
            checkOpening()
            val shard = Shard(keyX(k), keyZ(k), path, VmapStore.exclusive(path, dimension)).also { handles[k] = it }
            val e = describe(shard, palette.palette)
            entries[e.key] = e
            derived = Math.addExact(derived, e.meta.generation + 1)
        }
        var count = 0L; var fileBytes = palette.fileSize; var liveBytes = palette.liveBytes; var updatedAt = palette.updatedAt
        for (e in entries.values) {
            count += e.meta.count; fileBytes += e.meta.fileSize; liveBytes += e.meta.liveBytes
            updatedAt = maxOf(updatedAt, e.updatedAt)
        }
        val layout = if (count <= COMPAT_MAX_SUPER_CHUNKS) relayout(entries, 0L) else null
        state = worldState(Math.multiplyExact(2L, derived), entries, palette, layout, count, fileBytes, liveBytes, updatedAt)
    }

    /** O(1): the latest atomically published view. */
    fun view(): WorldView = state.view

    /** O(1): the latest published state including the legacy compat layout. */
    internal fun compatState(): WorldState = state

    /**
     * Pins the current generation of a published shard (null if the view has none); no store lock is held in [action].
     * The snapshot may be newer than [view]: compare [VmapSnapshot.etag] with the view's [ShardMeta.etag].
     */
    fun <T> shardSnapshot(sx: Int, sz: Int, action: (VmapSnapshot) -> T): T? =
        state.entries[sx to sz]?.shard?.store?.snapshot(action)

    override fun <T> snapshot(action: (VmapSnapshot) -> T): T = this.compatSnapshot(action)

    override fun readSuperChunk(x: Int, z: Int): SuperChunkData? =
        state.entries[shardOf(x) to shardOf(z)]?.shard?.store?.readSuperChunk(x, z)

    /** Writes every shard of the batch, then publishes once (generation +1); see the class comment for failures. */
    override fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>) {
        putAllChanges(chunks, updatedAtSec, sourceStates)
    }

    /**
     * Incremental [putAll]: each shard compares decompressed payloads ([VmapStore.putAllChanges]). A shard without a
     * changed frame is neither committed nor re-described; a batch without any change and without new palette names
     * publishes nothing (generation and etag stay). New names (also from [sourceStates]) still publish the palette, so
     * `published && changed.isEmpty()` is possible. On failure the shards written before it (and the palette) are
     * published and the error is rethrown, exactly like [putAll].
     */
    override fun putAllChanges(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>): VmapWriteResult =
        putAllChanges(chunks, updatedAtSec, sourceStates) {}

    /** Check cancellation only between independent commits, never during an append or fsync. */
    fun putAllChanges(
        chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>, checkpoint: () -> Unit,
    ): VmapWriteResult {
        val groups = LinkedHashMap<Long, MutableList<SuperChunkData>>()
        val states = LinkedHashSet<String>(); val biomes = LinkedHashSet<String>()
        for (c in chunks) {
            require(c.lods.size == 4) { "Expected four LOD grids" }
            groups.getOrPut(key(shardOf(c.scX), shardOf(c.scZ))) { ArrayList() }.add(c)
            for (s in c.sections) { states.addAll(s.states); biomes.addAll(s.biomes) }
            for (g in c.lods) {
                // Payload.grid order: cell states, then underlay ground states (ascending cell); biomes likewise.
                states.addAll(g.states); g.underlay.forEach { states.add(it.groundState) }
                biomes.addAll(g.biomes); g.underlay.forEach { biomes.add(it.groundBiome) }
            }
        }
        states.addAll(sourceStates)
        checkpoint()
        val seed = paletteCovering(states, biomes).palette
        val done = ArrayList<ShardEntry>(groups.size)
        val changed = LinkedHashSet<Pair<Int, Int>>(); val unchanged = LinkedHashSet<Pair<Int, Int>>()
        var failure: Throwable? = null
        for ((k, list) in groups) {
            try {
                checkpoint()
                val shard = handle(k)
                val c = shard.store.putAll(list, updatedAtSec, seed) // a new shard file is created + directory-synced by VmapStore
                changed += c.result.changed; unchanged += c.result.unchanged
                // An untouched shard is re-described only if its file is ahead of the published view (e.g. an earlier
                // batch committed it but failed before publishing).
                val known = state.entries[shard.x to shard.z]?.meta?.generation
                if (c.result.published || known == null || known < c.generation) done += describe(shard, null, c)
            } catch (t: Throwable) { failure = t; break }
        }
        var published = false
        try { published = publish(done) } catch (t: Throwable) { failure?.addSuppressed(t) ?: run { failure = t } }
        failure?.let { throw it }
        unchanged.removeAll(changed)
        return VmapWriteResult(changed, unchanged, published)
    }

    /** Rewrites one shard without garbage (one publish, which rebuilds the compat layout). False if the shard does not exist. */
    fun compactShard(sx: Int, sz: Int): Boolean {
        val shard = state.entries[sx to sz]?.shard ?: return false
        val compacted = try { shard.store.compact(); describe(shard, null) } catch (t: Throwable) {
            // A failure after the rename must still publish the new file (no-op when the old file is still current).
            runCatching { publish(listOf(describe(shard, null))) }.exceptionOrNull()?.let(t::addSuppressed)
            throw t
        }
        publish(listOf(compacted))
        return true
    }

    /**
     * Compacts every shard holding garbage (`palette.vpal` is always written whole). Each shard is published right
     * after its rewrite, so legacy reads of a replaced file fail (412) only for that shard's short window.
     */
    fun compactAll() {
        for (m in view().shards.values.sortedByDescending { it.deadBytes }) {
            if (m.deadBytes == 0L) break
            compactShard(m.x, m.z)
        }
    }

    override fun compact() = compactAll()

    private fun handle(k: Long): Shard = handles.computeIfAbsent(k) {
        val path = this.dir.resolve(shardFileName(keyX(k), keyZ(k)))
        Shard(keyX(k), keyZ(k), path, VmapStore.exclusive(path, dimension))
    }

    // ---- publication ----

    /**
     * The only writer of [state]: O(shards) map copy + O(changed) layout work. A batch whose shards are all already
     * described by a newer publish (and that brings no palette) changes nothing and does not bump the generation.
     * Returns whether a new state was published.
     */
    private fun publish(updates: List<ShardEntry>): Boolean = synchronized(publishLock) {
        val cur = state
        val pal = durable
        val fresh = LinkedHashMap<Pair<Int, Int>, ShardEntry>()
        for (e in updates) {
            val known = fresh[e.key] ?: cur.entries[e.key]
            if (known == null || e.meta.generation > known.meta.generation) fresh[e.key] = e
        }
        if (fresh.isEmpty() && pal === cur.palette) return@synchronized false
        val entries = HashMap(cur.entries)
        var count = cur.view.totalSuperChunks.toLong()
        var fileBytes = cur.view.totalFileBytes - cur.palette.fileSize + pal.fileSize
        var liveBytes = cur.view.totalLiveBytes - cur.palette.liveBytes + pal.liveBytes
        var updatedAt = maxOf(cur.view.updatedAt, pal.updatedAt)
        for (e in fresh.values) {
            val old = entries.put(e.key, e)
            if (old != null) { count -= old.meta.count; fileBytes -= old.meta.fileSize; liveBytes -= old.meta.liveBytes }
            count += e.meta.count; fileBytes += e.meta.fileSize; liveBytes += e.meta.liveBytes
            updatedAt = maxOf(updatedAt, e.updatedAt)
        }
        val prev = cur.layout
        var layout: CompatLayout? = null
        var rebuilt = false
        if (count <= COMPAT_MAX_SUPER_CHUNKS) {
            val replaced = fresh.values.any { e ->
                val old = cur.entries[e.key]
                old != null && e.fileEpoch != old.fileEpoch
            }
            if (prev != null && !replaced) layout = append(prev, cur, fresh, entries)
            if (layout == null) { layout = relayout(entries, cur.view.generation + 1); rebuilt = prev != null }
        }
        val generation = Math.addExact(cur.view.generation, if (rebuilt) 2L else 1L)
        state = worldState(generation, entries, pal, layout, count, fileBytes, liveBytes, updatedAt)
        true
    }

    /**
     * Maps every changed shard's new physical tail `[old paletteOffset, new paletteOffset)` (new frames plus the shard's
     * previous palette/index, which no entry references) to a fresh virtual range placed after the previous virtual
     * file end. Unchanged entries keep their virtual offsets; the old virtual palette/index become a zero-filled hole.
     * Returns null (→ relayout) when holes or segments exceed their bounds.
     */
    private fun append(
        prev: CompatLayout, cur: WorldState, fresh: Map<Pair<Int, Int>, ShardEntry>,
        entries: MutableMap<Pair<Int, Int>, ShardEntry>,
    ): CompatLayout? {
        val prevLength = prev.payloadEnd + (cur.palette.frame.size - PALETTE_FRAME_PREFIX) +
            cur.view.totalSuperChunks.toLong() * 5 * VMAP_ENTRY_SIZE
        var cursor = prevLength
        var mapped = prev.mapped
        val added = ArrayList<VSeg>()
        for (e in fresh.values) {
            val old = cur.entries[e.key]
            val from = old?.paletteOffset ?: VMAP_HEADER_SIZE.toLong()
            var segs = old?.segments ?: NO_SEGMENTS
            if (e.paletteOffset > from) {
                val seg = VSeg(cursor, from, e.paletteOffset - from, e.shard)
                cursor += seg.len; mapped += seg.len
                segs = segs + seg; added += seg
            }
            entries[e.key] = e.withSegments(segs)
        }
        val segments = prev.segments + added
        val holes = cursor - VMAP_HEADER_SIZE - mapped
        if (segments.size > maxOf(MIN_SEGMENT_BOUND, SEGMENTS_PER_SHARD * entries.size) ||
            holes > BLOAT_FACTOR * mapped + BLOAT_SLACK) return null
        return CompatLayout(prev.epoch, cursor, mapped, segments)
    }

    /** Dense relayout: one virtual segment per shard, `[128, paletteOffset)` of its file. */
    private fun relayout(entries: MutableMap<Pair<Int, Int>, ShardEntry>, epoch: Long): CompatLayout {
        var cursor = VMAP_HEADER_SIZE.toLong()
        val segments = ArrayList<VSeg>(entries.size)
        for (slot in entries.entries) {
            val e = slot.value
            val len = e.paletteOffset - VMAP_HEADER_SIZE
            if (len > 0) {
                val seg = VSeg(cursor, VMAP_HEADER_SIZE.toLong(), len, e.shard)
                cursor += len; segments += seg
                slot.setValue(e.withSegments(arrayOf(seg)))
            } else slot.setValue(e.withSegments(NO_SEGMENTS))
        }
        return CompatLayout(epoch, cursor, cursor - VMAP_HEADER_SIZE, segments.toTypedArray())
    }

    private fun worldState(
        generation: Long, entries: Map<Pair<Int, Int>, ShardEntry>, pal: PaletteState, layout: CompatLayout?,
        count: Long, fileBytes: Long, liveBytes: Long, updatedAt: Long,
    ): WorldState {
        val view = WorldView(
            "\"w$nonce.$generation\"", generation, Math.toIntExact(count), fileBytes, liveBytes, updatedAt,
            pal.etag, pal.palette, pal.frame, Collections.unmodifiableMap(entries.mapValues { it.value.meta }),
        )
        return WorldState(view, entries, pal, layout) // entries is private to this state from now on
    }

    // ---- palette ----

    /** Returns a durable palette containing every given name (published with the caller's batch). */
    private fun paletteCovering(states: Collection<String>, biomes: Collection<String>): PaletteState {
        val cur = durable
        val newStates = states.filterNot(cur.stateIds::contains)
        val newBiomes = biomes.filterNot(cur.biomeIds::contains)
        if (newStates.isEmpty() && newBiomes.isEmpty()) return cur
        val (needStates, needBiomes) = synchronized(namesLock) {
            newStates.forEach { names.states.id(it) }; newBiomes.forEach { names.biomes.id(it) }
            names.states.strings.size to names.biomes.strings.size
        }
        return paletteFileLock.withLock {
            val p = durable
            if (p.palette.blockStates.size >= needStates && p.palette.biomes.size >= needBiomes) return p // coalesced
            val target = synchronized(namesLock) { VmapPalette(names.states.strings.toList(), names.biomes.strings.toList()) }
            writePalette(target)
            val next = readPalette()
            check(next.palette == target) { "Palette re-read mismatch" }
            durable = next
            next
        }
    }

    /** Writes [palette] as a fresh empty-directory VMAP, atomically replaces `palette.vpal` and syncs the directory. */
    private fun writePalette(palette: VmapPalette) {
        val tmp = dir.resolve("$PALETTE_TMP${UUID.randomUUID()}$TMP_SUFFIX")
        try {
            VmapStore(tmp, dimension).putAll(emptyList(), Instant.now().epochSecond, palette)
            Files.move(tmp, palettePath, ATOMIC_MOVE, REPLACE_EXISTING)
            syncVmapDirectory(dir)
        } finally { Files.deleteIfExists(tmp) }
    }

    private fun readPalette(): PaletteState = FileChannel.open(palettePath, READ).use { ch ->
        val r = VmapReader(ch.size()) { o, n -> ch.readAt(o, n) }
        val h = r.readHeader()
        require(h.dimension == dimension) { "Wrong VMAP dimension: $palettePath" }
        require(r.readDirectory().isEmpty()) { "Palette VMAP must have an empty directory" }
        val palette = r.readPalette()
        val packed = ch.readAt(h.paletteOffset, h.paletteSize).also { verify(it, h.paletteCrc32) }
        PaletteState(palette, h.paletteRawSize, h.paletteCrc32, packed, ch.size(), Files.getLastModifiedTime(palettePath).toMillis())
    }

    // ---- shards ----

    /**
     * Lists shard files and removes leftovers of our own temp-file patterns only (strict names, regular files,
     * untouched for [STALE_TMP_MILLIS], so a temp file still being written by an old instance survives).
     */
    private fun scan(): Map<Long, Path> {
        val found = HashMap<Long, Path>()
        val cutoff = System.currentTimeMillis() - STALE_TMP_MILLIS
        Files.newDirectoryStream(dir).use { stream ->
            for (p in stream) {
                val name = p.fileName.toString()
                if (STALE_TMP.matches(name)) { deleteStale(p, cutoff); continue }
                val m = SHARD_FILE.matchEntire(name) ?: continue
                val sx = m.groupValues[1].toIntOrNull() ?: continue
                val sz = m.groupValues[2].toIntOrNull() ?: continue
                if (shardFileName(sx, sz) == name) found[key(sx, sz)] = p
            }
        }
        return found
    }

    private fun deleteStale(p: Path, cutoff: Long) {
        try {
            val a = Files.readAttributes(p, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
            if (a.isRegularFile && a.lastModifiedTime().toMillis() < cutoff) Files.deleteIfExists(p)
        } catch (_: IOException) { } // best effort: a busy or vanished temp file is simply kept
    }

    /**
     * Reads one pinned generation's metadata; the directory is never kept. With [global] (on open) the index is read
     * once through [VmapReader] (CRC, entry bounds, order, overlap, LOD sets) while key ranges are checked and
     * compressedSize is summed in the same walk, then the palette prefix is validated. Otherwise the live frame bytes
     * come from [written] when it describes this very generation, else from one raw index read (no entry objects).
     */
    private fun describe(shard: Shard, global: VmapPalette?, written: VmapStore.VmapCommit? = null): ShardEntry = shard.store.snapshot { s ->
        val h = s.header
        require(h.indexCount % 5 == 0) { "Incomplete LOD sets: ${shard.path}" }
        val frames: Long
        if (global != null) {
            frames = validateShard(s, shard, global)
        } else if (written != null && written.generation == h.generation) {
            frames = written.liveFrameBytes
        } else {
            val raw = le(s.read(h.indexOffset, h.indexCount * VMAP_ENTRY_SIZE))
            var sum = 0L
            for (i in 0 until h.indexCount) sum += raw.getInt(i * VMAP_ENTRY_SIZE + 20).toLong() and 0xffff_ffffL
            frames = sum
        }
        val live = VMAP_HEADER_SIZE + frames + h.paletteSize + h.indexCount.toLong() * VMAP_ENTRY_SIZE
        val meta = ShardMeta(shard.x, shard.z, s.etag, h.generation, h.indexCount / 5, maxOf(s.length, Files.size(shard.path)), live)
        ShardEntry(shard, meta, s.updatedAt, h.paletteOffset, h.indexOffset, s.fileEpoch, NO_SEGMENTS)
    }

    companion object {
        const val PALETTE_FILE = "palette.vpal"
        private const val PALETTE_TMP = ".palette-"
        private const val TMP_SUFFIX = ".tmp"
        /** Exactly the temp names written by [VmapStore] (`createTempFile`), [writePalette] and the previous shard writer. */
        private val STALE_TMP = Regex("""\.vmap-\d+\.tmp|\.palette-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp|\.shard-[0-9A-Za-z_-]+\.tmp""")
        /** A temp file modified within this window may still be written by another (reloading) instance. */
        internal const val STALE_TMP_MILLIS = 15 * 60_000L
        private val SHARD_FILE = Regex("s\\.(-?\\d+)\\.(-?\\d+)\\.vmap")

        /** Relayout once virtual holes exceed `BLOAT_FACTOR * mapped + BLOAT_SLACK` bytes. */
        private const val BLOAT_FACTOR = 4L
        private const val BLOAT_SLACK = 256L shl 20
        /** Relayout once the world has more than `max(MIN_SEGMENT_BOUND, SEGMENTS_PER_SHARD * shards)` virtual segments. */
        private const val MIN_SEGMENT_BOUND = 4096
        private const val SEGMENTS_PER_SHARD = 8

        /** File name of shard (sx, sz) inside the store directory (same as the legacy migration writes). */
        fun shardFileName(sx: Int, sz: Int) = "s.$sx.$sz.vmap"
        /** Shard coordinate of a super-chunk coordinate. */
        fun shardOf(sc: Int) = Math.floorDiv(sc, SHARD_SPAN)

        private fun key(sx: Int, sz: Int) = (sx.toLong() shl 32) or (sz.toLong() and 0xffffffffL)
        private fun keyX(k: Long) = (k shr 32).toInt()
        private fun keyZ(k: Long) = k.toInt()
    }
}

/** One directory fetch: the validated entries supply both membership checks and live-byte accounting. */
internal fun validateShard(s: VmapSnapshot, shard: Shard, global: VmapPalette): Long {
    val reader = VmapReader(s.length, s::read)
    var sum = 0L
    for (e in reader.readDirectory()) {
        require(ShardedVmapStore.shardOf(e.key.scX) == shard.x && ShardedVmapStore.shardOf(e.key.scZ) == shard.z) {
            "Super-chunk outside its shard: ${shard.path}"
        }
        sum += e.compressedSize
    }
    val own = reader.readPalette()
    require(own.blockStates.isPrefixOf(global.blockStates) && own.biomes.isPrefixOf(global.biomes)) {
        "Shard palette is not a prefix of ${ShardedVmapStore.PALETTE_FILE}: ${shard.path}"
    }
    return sum
}

private fun <T> List<T>.isPrefixOf(other: List<T>) = size <= other.size && this == other.subList(0, size)

internal const val PALETTE_FRAME_PREFIX = 8
internal val NO_SEGMENTS = emptyArray<VSeg>()

/** The single stable handle of one shard file. */
internal class Shard(val x: Int, val z: Int, val path: Path, val store: VmapStore)

/** One published shard generation with its physical layout and its legacy compat segments. */
internal class ShardEntry(
    val shard: Shard, val meta: ShardMeta, val updatedAt: Long,
    /** Physical offsets in the shard file at [ShardMeta.generation]. */
    val paletteOffset: Long, val indexOffset: Long, val fileEpoch: Long,
    /** Virtual segments partitioning `[128, paletteOffset)`, ascending by both phys and virt; empty without a layout. */
    val segments: Array<VSeg>,
) {
    val key: Pair<Int, Int> get() = meta.x to meta.z
    fun withSegments(s: Array<VSeg>) = ShardEntry(shard, meta, updatedAt, paletteOffset, indexOffset, fileEpoch, s)
    fun <T> pinned(action: (VmapSnapshot) -> T): T = shard.store.snapshot { s ->
        if (s.fileEpoch != fileEpoch) throw VmapStaleSnapshotException("Shard $key was replaced")
        action(s)
    }
}

/** Physical range `[phys, phys+len)` of [shard]'s file appears at virtual `[virt, virt+len)` of the compat file. */
internal class VSeg(val virt: Long, val phys: Long, val len: Long, val shard: Shard)

/**
 * Deterministic legacy layout of one published state: the virtual payload area is `[128, payloadEnd)`, covered by
 * [segments] (ascending virt, disjoint) and zero-filled holes. [epoch] changes on every relayout.
 */
internal class CompatLayout(val epoch: Long, val payloadEnd: Long, val mapped: Long, val segments: Array<VSeg>)

/** Immutable published state; [entries] is never mutated after publication. */
internal class WorldState(
    val view: WorldView, val entries: Map<Pair<Int, Int>, ShardEntry>, val palette: PaletteState,
    /** Null while the world exceeds [COMPAT_MAX_SUPER_CHUNKS]. */
    val layout: CompatLayout?,
)

internal class PaletteState(
    val palette: VmapPalette, rawSize: Int, crc32: Int, packed: ByteArray, val fileSize: Long, val updatedAt: Long,
) {
    val frame: ByteArray = le(ByteArray(PALETTE_FRAME_PREFIX + packed.size)).putInt(rawSize).putInt(crc32).put(packed).array()
    val etag: String = "\"" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(frame)) + "\""
    val liveBytes = VMAP_HEADER_SIZE + packed.size.toLong()
    val stateIds: Set<String> = HashSet(palette.blockStates)
    val biomeIds: Set<String> = HashSet(palette.biomes)
}
