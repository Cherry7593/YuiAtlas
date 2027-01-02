package org.tsl.yuiatlas.core.nbt

import net.jpountz.lz4.LZ4BlockInputStream
import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.ChunkNbtParser
import org.tsl.yuiatlas.core.extract.StringPool
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardOpenOption
import java.util.zip.GZIPInputStream
import java.util.zip.InflaterInputStream

/** A chunk entry that could not be decoded; reported instead of aborting the whole region. */
class RegionFormatException(message: String, cause: Throwable? = null) : IOException(message, cause)

data class RegionReadOptions(
    /** Upper bound for the decompressed data of a single chunk that is kept in memory (the map fields). */
    val maxDecompressedBytes: Int = 64 * 1024 * 1024,
    /** Skip proto-chunks whose `Status` is present and not `full` (half-generated border chunks). */
    val skipIncomplete: Boolean = true,
    val nbtLimits: NbtLimits = NbtLimits(),
    /** Upper bound for a chunk's whole decompressed stream, including skipped fields (zip-bomb guard). */
    val maxStreamedBytes: Long = 1024L * 1024 * 1024,
)

/**
 * Anvil `.mca` reader. Supports compression ids 1 (GZip), 2 (Zlib), 3 (none), 4 (LZ4 block stream)
 * and the external `c.<x>.<z>.mcc` flag (0x80).
 *
 * Only the sectors of each chunk are read (random access), fields the map does not use (block entities, entities,
 * ...) are dropped while decompressing (see [ChunkNbtFilter]), the NBT tree is discarded after parsing,
 * and palette strings are interned through [pool], so reading all 1024 chunks stays compact.
 */
class RegionReader(
    val path: Path,
    val options: RegionReadOptions = RegionReadOptions(),
    private val pool: StringPool = StringPool(),
) {
    /** Region coordinates parsed from `r.<x>.<z>.mca`, or `null` for non-standard file names. */
    val regionX: Int?
    val regionZ: Int?

    init {
        val m = NAME.matchEntire(path.fileName?.toString() ?: "")
        regionX = m?.groupValues?.get(1)?.toInt()
        regionZ = m?.groupValues?.get(2)?.toInt()
    }

    private val errorList = java.util.Collections.synchronizedList(ArrayList<String>())

    /** Human-readable problems collected by the last [readAll] / [forEachChunk] call. */
    val errors: List<String> get() = synchronized(errorList) { errorList.toList() }

    /** Reads every present chunk keyed by absolute chunk coordinates. Corrupt entries are skipped (see [errors]). */
    fun readAll(): Map<Pair<Int, Int>, ChunkData> {
        val out = LinkedHashMap<Pair<Int, Int>, ChunkData>()
        forEachChunk { out[it.x to it.z] = it }
        return out
    }

    private fun openRegion(): FileChannel = FileChannel.open(path, StandardOpenOption.READ).also { opens.incrementAndGet() }

    /** Streams chunks one at a time without retaining them. */
    fun forEachChunk(action: (ChunkData) -> Unit) {
        errorList.clear()
        openRegion().use { ch ->
            val header = readHeader(ch) ?: return
            val scratch = ChunkNbtFilter(options)
            for (i in 0 until 1024) {
                val lx = i and 31
                val lz = i shr 5
                val chunk = try {
                    readEntry(ch, header, lx, lz, scratch)?.let { toChunk(it, lx, lz) }
                } catch (e: IOException) {
                    errorList += "chunk ($lx,$lz): ${e.message}"; null
                } catch (e: NbtException) {
                    errorList += "chunk ($lx,$lz): ${e.message}"; null
                } catch (e: RuntimeException) { // any other malformed-structure failure: isolate to this chunk
                    errorList += "chunk ($lx,$lz): ${e.javaClass.simpleName}: ${e.message}"; null
                }
                if (chunk != null) action(chunk)
            }
        }
    }

    /**
     * Streams the raw NBT of selected slots, limited to [fields], proto-chunks included. Slots are `lx + lz * 32`.
     *
     * [wanted] is asked once for each of the 1024 slots, before any chunk is read, with the slot's location entry
     * (0 = no chunk stored) and its last-write time in epoch seconds. [action] then gets each wanted, stored slot with
     * either its root or the problem that made it unreadable; anything [action] throws aborts the read.
     * A file without a complete header throws [RegionFormatException]. Does not touch [errors].
     */
    fun forEachNbt(
        fields: ChunkFields,
        wanted: (slot: Int, location: Int, timestamp: Int) -> Boolean,
        action: (slot: Int, root: NbtCompound?, problem: Exception?) -> Unit,
    ) {
        openRegion().use { ch ->
            if (ch.size() < HEADER_BYTES) throw RegionFormatException("region file shorter than header (${ch.size()} bytes)")
            val tables = ByteBuffer.allocate(HEADER_BYTES)
            tableReads.incrementAndGet()
            readFully(ch, tables, 0)
            val header = IntArray(1024) { tables.getInt(it * 4) }
            val slots = (0 until 1024).filter { wanted(it, header[it], tables.getInt(SECTOR + it * 4)) && header[it] != 0 }
            val scratch = ChunkNbtFilter(options, fields)
            for (slot in slots) {
                var problem: Exception? = null
                val root = try {
                    readEntry(ch, header, slot and 31, slot shr 5, scratch)
                } catch (e: IOException) {
                    problem = e; null
                } catch (e: RuntimeException) {
                    problem = e; null
                }
                action(slot, root, problem)
            }
        }
    }

    /**
     * Outcome of [readSelected]. Keys are region-local `(lx, lz)` slots. [failures] holds unreadable slots
     * (`"<ExceptionName>: <message>"`); [headerProblem] is set when the whole file is unusable (shorter than
     * the location table), in which case every requested slot is unreadable. Absent slots, empty slots and
     * skipped proto-chunks appear nowhere.
     */
    class SelectedRead(
        val chunks: Map<Pair<Int, Int>, ChunkData>,
        val failures: Map<Pair<Int, Int>, String>,
        val headerProblem: String?,
    )

    private val opens = java.util.concurrent.atomic.AtomicInteger()
    private val tableReads = java.util.concurrent.atomic.AtomicInteger()

    /** Number of times this reader opened the region file (diagnostics / tests). */
    val openCount: Int get() = opens.get()

    /** Number of 4 KiB location-table reads performed by this reader (diagnostics / tests). */
    val locationTableReads: Int get() = tableReads.get()

    /**
     * Reads the given region-local slots through a single file handle and a single 4 KiB location-table read.
     * A failure in one slot is isolated to that slot; missing files throw [IOException] on open, a file
     * shorter than the header is reported via [SelectedRead.headerProblem]. Slot corrections and other
     * messages are also appended to [errors].
     */
    fun readSelected(slots: Collection<Pair<Int, Int>>): SelectedRead {
        for ((lx, lz) in slots) require(lx in 0..31 && lz in 0..31) { "local chunk coordinates must be 0..31" }
        errorList.clear()
        val chunks = LinkedHashMap<Pair<Int, Int>, ChunkData>()
        val failures = LinkedHashMap<Pair<Int, Int>, String>()
        if (slots.isEmpty()) return SelectedRead(chunks, failures, null)
        openRegion().use { ch ->
            val header = readHeader(ch) ?: return SelectedRead(chunks, failures, errorList.firstOrNull())
            val scratch = ChunkNbtFilter(options)
            for (slot in LinkedHashSet(slots)) {
                val (lx, lz) = slot
                try {
                    readEntry(ch, header, lx, lz, scratch)?.let { toChunk(it, lx, lz) }?.let { chunks[slot] = it }
                } catch (e: Exception) {
                    val msg = "${e.javaClass.simpleName}: ${e.message}"
                    failures[slot] = msg
                    errorList += "chunk ($lx,$lz): $msg"
                }
            }
        }
        return SelectedRead(chunks, failures, null)
    }

    /**
     * Reads one chunk by region-local coordinates (0..31). Returns `null` when absent or skipped as
     * incomplete; throws [RegionFormatException] / [NbtException] for corrupt data.
     */
    fun readChunk(localX: Int, localZ: Int): ChunkData? {
        require(localX in 0..31 && localZ in 0..31) { "local chunk coordinates must be 0..31" }
        return openRegion().use { ch ->
            val header = readHeader(ch) ?: return null
            readEntry(ch, header, localX, localZ)?.let { toChunk(it, localX, localZ) }
        }
    }

    /** Raw, complete chunk NBT (for diagnostics); all of it counts towards [RegionReadOptions.maxDecompressedBytes]. */
    fun readChunkNbt(localX: Int, localZ: Int): NbtCompound? {
        require(localX in 0..31 && localZ in 0..31) { "local chunk coordinates must be 0..31" }
        return openRegion().use { ch ->
            val header = readHeader(ch) ?: return null
            readEntry(ch, header, localX, localZ, mapFieldsOnly = false)
        }
    }

    private fun toChunk(root: NbtCompound, lx: Int, lz: Int): ChunkData? {
        val fx = (regionX ?: 0) * 32 + lx
        val fz = (regionZ ?: 0) * 32 + lz
        val parsed = ChunkNbtParser.parse(root, fx, fz, pool)
        if (options.skipIncomplete && !ChunkNbtParser.isFullStatus(parsed.status)) return null
        // The file position is authoritative (vanilla does the same) when the region name is standard.
        return if (regionX != null && regionZ != null && (parsed.x != fx || parsed.z != fz)) {
            errorList += "chunk ($lx,$lz): NBT position (${parsed.x},${parsed.z}) mismatches file slot ($fx,$fz)"
            ChunkData(fx, fz, parsed.sections, parsed.dataVersion, parsed.status)
        } else parsed
    }

    private fun readHeader(ch: FileChannel): IntArray? {
        val size = ch.size()
        if (size < HEADER_BYTES) {
            if (size > 0) errorList += "region file shorter than header ($size bytes)"
            return null
        }
        val buf = ByteBuffer.allocate(SECTOR)
        tableReads.incrementAndGet()
        readFully(ch, buf, 0)
        buf.flip()
        return IntArray(1024) { buf.getInt() }
    }

    private fun readEntry(
        ch: FileChannel, header: IntArray, lx: Int, lz: Int,
        scratch: ChunkNbtFilter = ChunkNbtFilter(options), mapFieldsOnly: Boolean = true,
    ): NbtCompound? {
        val loc = header[lx + lz * 32]
        if (loc == 0) return null
        val sectorOffset = loc ushr 8
        val sectorCount = loc and 0xFF
        val fileSectors = (ch.size() + SECTOR - 1) / SECTOR
        if (sectorOffset < 2) throw RegionFormatException("sector offset $sectorOffset overlaps header")
        if (sectorCount == 0) throw RegionFormatException("zero sector count")
        if (sectorOffset.toLong() + sectorCount > fileSectors) {
            throw RegionFormatException("sectors $sectorOffset+$sectorCount beyond file end ($fileSectors)")
        }
        val base = sectorOffset.toLong() * SECTOR
        val head = ByteBuffer.allocate(5)
        readFully(ch, head, base)
        head.flip()
        val length = head.getInt()
        val compression = head.get().toInt() and 0xFF
        if (length <= 0) throw RegionFormatException("invalid chunk length $length")
        val external = compression and EXTERNAL_FLAG != 0
        val codec = compression and EXTERNAL_FLAG.inv()

        val payload: InputStream = if (external) {
            val rx = regionX ?: throw RegionFormatException("external chunk but region name is non-standard")
            val rz = regionZ ?: throw RegionFormatException("external chunk but region name is non-standard")
            val mcc = path.resolveSibling("c.${rx * 32 + lx}.${rz * 32 + lz}.mcc")
            if (!Files.isRegularFile(mcc)) throw RegionFormatException("missing external chunk file ${mcc.fileName}")
            val sz = Files.size(mcc)
            if (sz > options.maxStreamedBytes) throw RegionFormatException("external chunk too large ($sz)")
            // Streamed, not loaded: an incompressible or uncompressed .mcc is as large as its content.
            Files.newInputStream(mcc).buffered(64 * 1024)
        } else {
            if (length.toLong() - 1 > sectorCount.toLong() * SECTOR - 5) {
                throw RegionFormatException("chunk length $length exceeds $sectorCount allocated sectors")
            }
            val data = ByteBuffer.allocate(length - 1)
            readFully(ch, data, base + 5)
            ByteArrayInputStream(data.array())
        }
        return payload.use { source -> decode(codec, source).use { scratch.read(it, mapFieldsOnly) } }.readRootCompound()
    }

    private fun decode(codec: Int, payload: InputStream): InputStream = try {
        when (codec) {
            GZIP -> GZIPInputStream(payload)
            ZLIB -> InflaterInputStream(payload)
            NONE -> payload
            LZ4 -> LZ4BlockInputStream(payload)
            CUSTOM -> throw RegionFormatException("custom (127) compression is not supported")
            else -> throw RegionFormatException("unknown compression type $codec")
        }
    } catch (e: IOException) {
        throw e as? RegionFormatException ?: RegionFormatException("bad compressed stream: ${e.message}", e)
    }

    private fun readFully(ch: FileChannel, buf: ByteBuffer, position: Long) {
        var pos = position
        while (buf.hasRemaining()) {
            val n = ch.read(buf, pos)
            if (n < 0) throw RegionFormatException("unexpected end of region file at $pos")
            pos += n
        }
    }

    companion object {
        const val SECTOR = 4096
        const val HEADER_BYTES = 8192
        const val GZIP = 1
        const val ZLIB = 2
        const val NONE = 3
        const val LZ4 = 4
        const val CUSTOM = 127
        const val EXTERNAL_FLAG = 0x80
        private val NAME = Regex("""r\.(-?\d+)\.(-?\d+)\.mca""")
    }
}
