package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.StringPool
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.extract.SurfaceExtractor
import org.tsl.yuiatlas.core.nbt.RegionReadOptions
import org.tsl.yuiatlas.core.nbt.RegionReader
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path

/**
 * Pure-JVM, synchronous reader that turns a world's Anvil `.mca` files into superchunks.
 * No Bukkit types: the plugin pipeline drives it from background threads and tests call it directly on
 * fixture folders. Instances are thread-safe (no mutable state besides a resolved directory cache and the
 * thread-safe string pool).
 *
 * Every superchunk is extracted with its 1-chunk halo so borders cull exactly like an all-at-once render;
 * halo chunks are read from the neighbouring region files.
 *
 * Absent vs unreadable: a missing region file, an empty slot or a skipped proto-chunk is *absent* (the chunk
 * simply does not exist). A chunk whose bytes exist but cannot be decoded (corrupt entry, truncated region,
 * IO error) is *unreadable*. An NBT position that disagrees with its file slot is corrected by
 * [RegionReader] and is neither. Superchunks whose 6×6 ring touches an unreadable chunk are never rendered
 * from the remaining chunks, so a damaged `.mca` cannot overwrite a complete earlier render.
 *
 * @param folder the world folder (or directly the `region` directory); see [regionDirectory].
 */
class WorldRegionScanner(
    private val folder: Path,
    val config: ExtractConfig,
    private val readOptions: RegionReadOptions = RegionReadOptions(),
    private val readerFactory: ((Path, RegionReadOptions, StringPool) -> RegionReader)? = null,
) {
    private val extractor = SurfaceExtractor(config)
    private val pool = StringPool()
    @Volatile private var resolved: Path? = null

    /**
     * Result of one region: superchunks that have at least one stored chunk, plus per-chunk problems.
     * [errors] lists unreadable chunks only (slot corrections are not errors). [failedChunks] are the
     * unreadable chunk positions (absolute, including halo chunks of neighbour regions) and [withheld] counts
     * the superchunks left out of [superChunks] because their ring touches one of them.
     */
    data class RegionScan(
        val rx: Int, val rz: Int,
        val superChunks: List<SuperChunkData>,
        val chunks: Int,
        val errors: List<String>,
        val sourceStates: Set<String> = emptySet(),
        val failedChunks: Set<Pair<Int, Int>> = emptySet(),
        val withheld: Int = 0,
    )

    /** Region directory for this world; re-resolved until it exists (a fresh world creates it later). */
    fun regionDirectory(): Path = resolved ?: regionDirectory(folder, config.dimension).also {
        if (Files.isDirectory(it)) resolved = it
    }

    /** Region coordinates of all `r.<x>.<z>.mca` files, sorted by (x, z). Empty when nothing is stored yet. */
    fun regions(): List<Pair<Int, Int>> {
        val dir = regionDirectory()
        if (!Files.isDirectory(dir)) return emptyList()
        return Files.list(dir).use { files ->
            files.toList().mapNotNull { p ->
                REGION.matchEntire(p.fileName.toString())?.takeIf { Files.isRegularFile(p) }
                    ?.let { it.groupValues[1].toInt() to it.groupValues[2].toInt() }
            }
        }.sortedWith(compareBy({ it.first }, { it.second }))
    }

    /** Reads one chunk from disk; `null` when absent, incomplete or corrupt (the problem goes to [errors]). */
    fun readChunk(cx: Int, cz: Int, errors: MutableList<String>? = null): ChunkData? {
        val out = HashMap<Pair<Int, Int>, ChunkData>(1)
        readChunks(listOf(cx to cz), out, errors ?: ArrayList(), null)
        return out[cx to cz]
    }

    /**
     * Extracts every non-empty superchunk of region ([rx], [rz]) (8×8 superchunks), reading the region once
     * plus the bordering chunks of the 8 neighbouring regions for the halo.
     *
     * Superchunks touching an unreadable chunk are withheld (see [RegionScan.withheld]). A region file that
     * cannot be read at all (open failure, truncated header, unattributable problem) throws [IOException]
     * so the caller skips the whole region instead of writing an empty or partial result.
     */
    fun scanRegion(rx: Int, rz: Int): RegionScan = scanRegion(rx, rz) {}

    /** Checkpoints throw on cancellation; never return a partially extracted region to the writer. */
    internal fun scanRegion(rx: Int, rz: Int, checkpoint: () -> Unit): RegionScan {
        val file = regionFile(rx, rz) ?: return RegionScan(rx, rz, emptyList(), 0, emptyList())
        val errors = ArrayList<String>()
        val failed = HashSet<Pair<Int, Int>>()
        val main = reader(file)
        val chunks = HashMap<Pair<Int, Int>, ChunkData>(1200)
        val sourceStates = HashSet<String>()
        main.forEachChunk { chunk ->
            checkpoint()
            chunks[chunk.x to chunk.z] = chunk
            // One distinct set per region, not a sequence and distinct set per chunk. Exclude halo palettes.
            for (section in chunk.sections) sourceStates.addAll(section.palette)
        }
        for (msg in main.errors) {
            if (isCorrection(msg)) continue
            val local = LOCAL_CHUNK.find(msg)
                ?: throw IOException("region ($rx,$rz) unreadable: $msg")
            failed += (rx * 32 + local.groupValues[1].toInt()) to (rz * 32 + local.groupValues[2].toInt())
            errors += "region ($rx,$rz) $msg"
        }
        val stored = chunks.size
        if (stored > 0) {
            val x0 = rx * 32; val z0 = rz * 32
            val halo = ArrayList<Pair<Int, Int>>(132)
            for (i in -1..32) {
                halo += (x0 + i) to (z0 - 1); halo += (x0 + i) to (z0 + 32)
                if (i in 0..31) { halo += (x0 - 1) to (z0 + i); halo += (x0 + 32) to (z0 + i) }
            }
            checkpoint()
            readChunks(halo, chunks, errors, failed)
        }
        val out = ArrayList<SuperChunkData>(64)
        var withheld = 0
        for (sz in 0 until 8) for (sx in 0 until 8) {
            checkpoint()
            val scX = rx * 8 + sx; val scZ = rz * 8 + sz
            if (failed.isNotEmpty() && ring(scX, scZ).any { it in failed }) {
                if (hasInner(scX, scZ, chunks) || inner(scX, scZ).any { it in failed }) withheld++
                continue
            }
            if (hasInner(scX, scZ, chunks)) out += extractor.extract(scX, scZ, chunks)
        }
        return RegionScan(rx, rz, out, stored, errors, sourceStates.toSortedSet(), failed, withheld)
    }

    /**
     * Extracts one superchunk. Chunks in [live] (fresh in-memory captures, absolute chunk coordinates)
     * win; every other chunk of the 6×6 ring is read from disk. Returns `null` when none of the 4×4 inner
     * chunks exists in either source.
     *
     * When [failed] is given, unreadable disk chunks are added to it and nothing is extracted if any exists
     * (the result would be missing data, so callers must keep their previous render). Without it the
     * unreadable chunks are treated as absent (legacy behaviour, problems still go to [errors]).
     */
    fun extractSuperChunk(
        scX: Int, scZ: Int,
        live: Map<Pair<Int, Int>, ChunkData> = emptyMap(),
        errors: MutableList<String>? = null,
        failed: MutableSet<Pair<Int, Int>>? = null,
    ): SuperChunkData? {
        val chunks = HashMap<Pair<Int, Int>, ChunkData>(48)
        val missing = ArrayList<Pair<Int, Int>>(36)
        for (pos in ring(scX, scZ)) {
            val captured = live[pos]
            if (captured != null) chunks[pos] = captured else missing += pos
        }
        val unreadable = HashSet<Pair<Int, Int>>()
        readChunks(missing, chunks, errors ?: ArrayList(), unreadable)
        if (failed != null && unreadable.isNotEmpty()) {
            failed += unreadable
            return null
        }
        return extractResolved(scX, scZ, chunks)
    }

    /** A batch can share a read-only map: the extractor only looks up its own 6x6 ring. */
    internal fun extractResolved(scX: Int, scZ: Int, chunks: Map<Pair<Int, Int>, ChunkData>): SuperChunkData? =
        if (hasInner(scX, scZ, chunks)) extractor.extract(scX, scZ, chunks) else null

    /** Convenience full pass (tests / tools): scans region by region and hands each result to [sink]. */
    fun scanAll(sink: (RegionScan) -> Unit) = regions().forEach { (rx, rz) -> sink(scanRegion(rx, rz)) }

    /**
     * Reads [positions] grouped by region file (one reader per file) into [into]. Absent chunks (no region
     * file, empty slot, proto-chunk) are skipped silently; unreadable ones go to [errors] and [failed].
     * Slot corrections reported by [RegionReader.errors] are accepted (the corrected chunk is used).
     */
    private fun readChunks(
        positions: List<Pair<Int, Int>>,
        into: MutableMap<Pair<Int, Int>, ChunkData>,
        errors: MutableList<String>,
        failed: MutableSet<Pair<Int, Int>>?,
    ) {
        for (read in diskReads(positions)) {
            val result = read()
            into.putAll(result.chunks)
            errors += result.failures.values
            failed?.addAll(result.failures.keys)
        }
    }

    /** Absolute coordinates, so failures can be attributed to exactly the rings that need that slot. */
    internal class DiskChunks {
        val chunks = HashMap<Pair<Int, Int>, ChunkData>()
        val failures = LinkedHashMap<Pair<Int, Int>, String>()
    }

    /** One independent task per file. Planning never touches disk; the caller controls concurrency. */
    internal fun diskReads(positions: Collection<Pair<Int, Int>>): List<() -> DiskChunks> =
        positions.groupBy { (x, z) -> (x shr 5) to (z shr 5) }.map { (region, group) ->
            { readGroup(region, group) }
        }

    /** One file handle and location table for a region's distinct missing slots, including shared halos. */
    private fun readGroup(region: Pair<Int, Int>, group: List<Pair<Int, Int>>): DiskChunks {
        val out = DiskChunks()
        val slots: List<Pair<Int, Int>>
        val result = try {
            val file = regionFile(region.first, region.second) ?: return out
            slots = group.map { (it.first and 31) to (it.second and 31) }
            reader(file).readSelected(slots)
        } catch (e: Exception) {
            for (pos in group) out.failures[pos] = "chunk (${pos.first},${pos.second}): ${e.javaClass.simpleName}: ${e.message}"
            return out
        }
        for ((i, pos) in group.withIndex()) {
            val slot = slots[i]
            val problem = result.headerProblem ?: result.failures[slot]
            if (problem != null) out.failures[pos] = "chunk (${pos.first},${pos.second}): $problem"
            else result.chunks[slot]?.let { out.chunks[pos] = it }
        }
        return out
    }

    private fun reader(file: Path) = readerFactory?.invoke(file, readOptions, pool) ?: RegionReader(file, readOptions, pool)

    private fun regionFile(rx: Int, rz: Int): Path? =
        regionDirectory().resolve("r.$rx.$rz.mca").takeIf { Files.isRegularFile(it) }

    private fun hasInner(scX: Int, scZ: Int, chunks: Map<Pair<Int, Int>, ChunkData>): Boolean {
        for (dz in 0 until 4) for (dx in 0 until 4) if (((scX * 4 + dx) to (scZ * 4 + dz)) in chunks) return true
        return false
    }

    private fun inner(scX: Int, scZ: Int): List<Pair<Int, Int>> = List(16) { (scX * 4 + it % 4) to (scZ * 4 + it / 4) }

    companion object {
        private val REGION = Regex("""r\.(-?\d+)\.(-?\d+)\.mca""")

        /** `chunk (<lx>,<lz>): ...` prefix of per-chunk [RegionReader.errors] entries (region-local coordinates). */
        private val LOCAL_CHUNK = Regex("""^chunk \((\d+),(\d+)\): """)

        /** [RegionReader] fixed an NBT position that disagreed with its file slot: a valid chunk, not a failure. */
        private fun isCorrection(message: String) = "mismatches file slot" in message

        /** The 6×6 chunk positions (4×4 inner plus 1-chunk halo) a superchunk extraction reads. */
        fun ring(scX: Int, scZ: Int): List<Pair<Int, Int>> {
            val cx0 = scX * 4 - 1; val cz0 = scZ * 4 - 1
            return List(36) { (cx0 + it % 6) to (cz0 + it / 6) }
        }

        /**
         * Region directory of a world folder. Accepts the `region` directory itself, the classic Bukkit
         * layout (`region`, `DIM-1/region`, `DIM1/region`) and the per-dimension `dimensions/minecraft/<id>`
         * layout. Returns the first existing candidate, or the classic default when none exists yet.
         */
        fun regionDirectory(folder: Path, dimension: Dimension): Path {
            val classic = when (dimension) {
                Dimension.OVERWORLD -> folder.resolve("region")
                Dimension.NETHER -> folder.resolve("DIM-1").resolve("region")
                Dimension.END -> folder.resolve("DIM1").resolve("region")
            }
            val modern = folder.resolve("dimensions").resolve("minecraft").resolve(
                when (dimension) {
                    Dimension.OVERWORLD -> "overworld"
                    Dimension.NETHER -> "the_nether"
                    Dimension.END -> "the_end"
                },
            ).resolve("region")
            val candidates = listOf(classic, modern, folder.resolve("region"))
            if (containsRegions(folder)) return folder
            return candidates.firstOrNull { Files.isDirectory(it) } ?: classic
        }

        private fun containsRegions(dir: Path): Boolean = Files.isDirectory(dir) &&
            Files.list(dir).use { s -> s.anyMatch { REGION.matches(it.fileName.toString()) } }
    }
}
