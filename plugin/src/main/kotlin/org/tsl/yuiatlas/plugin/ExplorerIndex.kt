package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.explorer.ExplorerChunk
import org.tsl.yuiatlas.core.explorer.ExplorerExtractor
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.nbt.RegionReader
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.sql.Connection
import java.sql.Driver
import java.sql.PreparedStatement
import java.util.BitSet
import java.util.PriorityQueue
import java.util.Properties
import java.util.UUID
import java.util.concurrent.CancellationException
import java.util.zip.DeflaterOutputStream
import java.util.zip.InflaterInputStream

/**
 * Structure starts and biome cells of one world in its own SQLite file (`<data>/explorer/<world>.db`). The JDBC
 * driver is the one every Paper/Folia server ships; it is not bundled.
 *
 * Incremental: a region file is opened only when its mtime, size or the extraction rules changed, and then only chunks
 * whose last-write time in the region header changed are decoded. Each region is one transaction, so a cancelled or
 * crashed scan keeps every finished region and resumes with the rest.
 *
 * Failures never erase data: an unreadable directory, an empty listing or an unusable region file leaves the index as
 * it is, and an unreadable chunk keeps what was indexed for it before and is tried again by every pass.
 *
 * Nothing here knows about hidden ids; [ExplorerService] filters every query result it hands out.
 *
 * Biome cells are [CELL_BLOCKS] blocks wide, 8×8 per region, stored as one 64-bit mask per (biome, region).
 *
 * Threads: [scan] and [close] belong to one writer thread. Queries may come from any thread, run on a second
 * connection under a lock and see exactly the [revision] they ask for. Memory is bounded by one region plus one
 * fingerprint per region file; queries keep at most `limit` results.
 */
internal class ExplorerIndex(file: Path, private val clock: () -> Long = System::currentTimeMillis) : AutoCloseable {
    private val writer: Connection
    private val reader: Connection
    private val readLock = Any()
    private val structureIds = HashMap<String, Int>()
    private val biomeIds = HashMap<String, Int>()

    /** Distinguishes two index files that reached the same revision number. */
    val instance: String

    /** Increases with every change a query could observe. */
    @Volatile
    var revision: Long
        private set

    /** `true` once every region file was visited at least once. */
    @Volatile
    var complete: Boolean
        private set

    init {
        Files.createDirectories(file.toAbsolutePath().parent)
        writer = connect(file)
        var second: Connection? = null
        try {
            writer.createStatement().use { s ->
                s.execute("PRAGMA busy_timeout=5000")
                s.execute("PRAGMA journal_mode=WAL")
                s.execute("PRAGMA synchronous=NORMAL")
                s.execute("PRAGMA journal_size_limit=16777216")
                val version = s.executeQuery("PRAGMA user_version").use { it.next(); it.getInt(1) }
                if (version != 0 && version != SCHEMA_VERSION) throw IOException("unsupported index version $version")
            }
            transaction {
                writer.createStatement().use { s -> SCHEMA.forEach(s::execute) }
                putMeta("instance", UUID.randomUUID().toString(), replace = false)
                putMeta("revision", "0", replace = false)
            }
            instance = checkNotNull(meta("instance"))
            revision = checkNotNull(meta("revision")).toLong()
            complete = meta("complete") == "1"
            loadIds("structure_ids", structureIds)
            loadIds("biome_ids", biomeIds)
            second = connect(file)
            second.createStatement().use { s ->
                s.execute("PRAGMA busy_timeout=5000")
                s.execute("PRAGMA query_only=ON")
            }
            second.autoCommit = false
            reader = second
        } catch (t: Throwable) {
            runCatching { second?.close() }
            runCatching { writer.close() }
            throw t
        }
    }

    /** A query asked for a revision that is no longer current: take the new [revision] and retry. */
    class StaleRevisionException : RuntimeException(null, null, false, false)

    enum class Outcome { DONE, NO_REGIONS, UNREADABLE }

    /** [failedRegions] region files were unusable and [failedChunks] chunks undecodable in this pass. */
    class ScanReport(val outcome: Outcome, val scanned: Int = 0, val failedRegions: Int = 0, val failedChunks: Int = 0, val problem: String? = null)

    private class RegionFile(val rx: Int, val rz: Int, val path: Path, val mtime: Long, val size: Long)
    private class Fingerprint(val mtime: Long, val size: Long, val version: Int, val failures: Int)
    private data class StructureRow(val slot: Int, val type: Int, val x: Int, val y: Int, val z: Int)

    // ---- scan -------------------------------------------------------------------------------------

    /**
     * Brings the index up to date with [dir]. [checkpoint] runs before every chunk and may throw
     * [CancellationException]; the region in progress is then discarded. [progress] gets (regions done, total).
     */
    fun scan(dir: Path, dimension: Dimension, checkpoint: () -> Unit, progress: (Int, Int) -> Unit = { _, _ -> }): ScanReport {
        val files = try {
            if (Files.notExists(dir)) return ScanReport(Outcome.NO_REGIONS)
            listRegions(dir)
        } catch (e: IOException) {
            return ScanReport(Outcome.UNREADABLE, problem = describe(e))
        } catch (e: java.io.UncheckedIOException) {
            return ScanReport(Outcome.UNREADABLE, problem = describe(e))
        }
        // An unmounted or not yet restored world looks like this too, so nothing is pruned.
        if (files.isEmpty()) return ScanReport(Outcome.NO_REGIONS)

        // Data of another folder stays until the first readable region of this one replaces it, in one transaction.
        var foreign = belongsElsewhere(dir)
        if (meta("source") == null) putMeta("source", source(dir))
        val version = ExplorerExtractor.VERSION * 8 + dimension.ordinal
        val known = if (foreign) emptyMap() else fingerprints()
        val pending = files.filter { f ->
            val k = known[key(f.rx, f.rz)]
            k == null || k.mtime != f.mtime || k.size != f.size || k.version != version || k.failures > 0
        }.sortedBy { it.rx.toLong() * it.rx + it.rz.toLong() * it.rz }
        var done = files.size - pending.size
        var failedRegions = 0
        var failedChunks = 0
        var problem: String? = null
        progress(done, files.size)
        for (f in pending) {
            checkpoint()
            try {
                val failures = scanRegion(f, known[key(f.rx, f.rz)]?.version == version, version, dimension, if (foreign) dir else null, checkpoint)
                if (foreign) foreign = belongsElsewhere(dir)
                failedChunks += failures.count
                if (problem == null && failures.first != null) problem = "r.${f.rx}.${f.rz}.mca ${failures.first}"
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                failedRegions++
                if (problem == null) problem = "r.${f.rx}.${f.rz}.mca ${describe(e)}"
            } catch (e: RuntimeException) {
                failedRegions++
                if (problem == null) problem = "r.${f.rx}.${f.rz}.mca ${describe(e)}"
            }
            progress(++done, files.size)
        }
        if (foreign) return ScanReport(Outcome.DONE, pending.size, failedRegions, failedChunks, problem)
        val present = files.mapTo(HashSet()) { key(it.rx, it.rz) }
        for (k in known.keys) {
            if (k in present) continue
            checkpoint()
            val rx = (k shr 32).toInt()
            val rz = k.toInt()
            if (Files.notExists(dir.resolve("r.$rx.$rz.mca"))) removeRegion(rx, rz)
        }
        if (!complete) {
            transaction { putMeta("complete", "1"); bumpRevision() }
            complete = true
            revision++
        }
        return ScanReport(Outcome.DONE, pending.size, failedRegions, failedChunks, problem)
    }

    /** `true` when the data was indexed from another region folder, i.e. possibly another world: do not serve it. */
    fun belongsElsewhere(dir: Path): Boolean = meta("source")?.let { it != source(dir) } ?: false

    private class Failures(val count: Int, val first: String?)

    /** With [replaceAllFrom] everything indexed so far belongs to another folder and is dropped together with this commit. */
    private fun scanRegion(
        f: RegionFile, reuse: Boolean, version: Int, dimension: Dimension, replaceAllFrom: Path?, checkpoint: () -> Unit,
    ): Failures {
        val startedAt = clock()
        val old = if (replaceAllFrom == null) loadSlots(f.rx, f.rz) else Slots()
        val next = old.copy()
        val times = IntArray(1024)
        val stamps = LongArray(1024)
        val replaced = BitSet(1024)
        val read = ArrayList<StructureRow>()
        var usable = 0
        var failures = 0
        var first: String? = null
        RegionReader(f.path).forEachNbt(ExplorerExtractor.FIELDS, wanted@{ slot, location, time ->
            if (location == 0) {
                replaced.set(slot)
                next.stamp[slot] = 0
                next.biomes[slot] = null
                return@wanted false
            }
            times[slot] = time
            stamps[slot] = if (time == 0) 0 else (time.toLong() shl 32) or (location.toLong() and 0xFFFFFFFFL)
            val unchanged = reuse && stamps[slot] != 0L && old.biomes[slot] != null && old.stamp[slot] == stamps[slot]
            if (unchanged) usable++
            !unchanged
        }) { slot, root, problem ->
            checkpoint()
            var failure = problem
            val chunk: ExplorerChunk? = if (root == null) null else try {
                ExplorerExtractor.extract(root, f.rx * 32 + (slot and 31), f.rz * 32 + (slot shr 5), dimension)
            } catch (e: RuntimeException) {
                failure = e; null
            }
            if (chunk == null) {
                next.stamp[slot] = 0 // keeps what was indexed before
                failures++
                if (first == null) first = "chunk (${slot and 31},${slot shr 5}): ${failure?.let(::describe)}"
            } else {
                usable++
                replaced.set(slot)
                // Header times have one-second resolution: a chunk written just now may be written again unnoticed.
                next.stamp[slot] = if (times[slot] >= startedAt / 1000 - SETTLE_SECONDS) 0 else stamps[slot]
                next.biomes[slot] = IntArray(chunk.biomes.size) { idOf("biome_ids", biomeIds, chunk.biomes[it]) }
                chunk.structures.mapTo(read) { StructureRow(slot, idOf("structure_ids", structureIds, it.id), it.x, it.y, it.z) }
            }
        }
        // A zeroed or garbled header looks like deleted chunks.
        if (usable == 0 && old.biomes.any { it != null }) throw IOException("no readable chunk left${first?.let { ", first: $it" }.orEmpty()}")

        // An empty region file proves nothing about the new folder; the next pass records it.
        if (usable == 0 && replaceAllFrom != null) return Failures(failures, first)

        val before = if (replaceAllFrom == null) loadStructures(f.rx, f.rz) else emptySet()
        val after = before.filterTo(HashSet()) { !replaced[it.slot] }.also { it += read }
        val oldMasks = old.masks()
        val newMasks = next.masks()
        val attributes = Files.readAttributes(f.path, BasicFileAttributes::class.java)
        val untouched = attributes.lastModifiedTime().toMillis() == f.mtime && attributes.size() == f.size
        val settled = untouched && startedAt - f.mtime > SETTLE_SECONDS * 1000
        val changed = before != after || oldMasks != newMasks || replaceAllFrom != null
        checkpoint()
        transaction {
            if (replaceAllFrom != null) {
                writer.createStatement().use { s -> for (table in REGION_TABLES) s.executeUpdate("DELETE FROM $table") }
                putMeta("source", source(replaceAllFrom))
                putMeta("complete", "0")
            }
            if (before != after) {
                update("DELETE FROM structures WHERE rx=? AND rz=?", f.rx, f.rz)
                writer.prepareStatement("INSERT INTO structures(rx, rz, slot, type, x, y, z) VALUES (?,?,?,?,?,?,?)").use { s ->
                    for (r in after) { s.bind(f.rx, f.rz, r.slot, r.type, r.x, r.y, r.z); s.addBatch() }
                    s.executeBatch()
                }
            }
            if (oldMasks != newMasks) {
                update("DELETE FROM biome_cells WHERE rx=? AND rz=?", f.rx, f.rz)
                writer.prepareStatement("INSERT INTO biome_cells(biome, rx, rz, mask, cells) VALUES (?,?,?,?,?)").use { s ->
                    for ((biome, mask) in newMasks) { s.bind(biome, f.rx, f.rz, mask, mask.countOneBits()); s.addBatch() }
                    s.executeBatch()
                }
            }
            update("INSERT OR REPLACE INTO regions(rx, rz, mtime, size, version, failures, slots) VALUES (?,?,?,?,?,?,?)",
                f.rx, f.rz, if (settled) f.mtime else STALE.toLong(), f.size, if (untouched) version else STALE, failures, next.encode())
            if (changed) bumpRevision()
        }
        if (replaceAllFrom != null) complete = false
        if (changed) revision++
        return Failures(failures, first)
    }

    private fun removeRegion(rx: Int, rz: Int) {
        transaction {
            for (table in REGION_TABLES) update("DELETE FROM $table WHERE rx=? AND rz=?", rx, rz)
            bumpRevision()
        }
        revision++
    }

    // ---- queries ----------------------------------------------------------------------------------

    class TypeCount(val id: String, val count: Long)
    class Catalog(val structures: List<TypeCount>, val biomes: List<TypeCount>, val complete: Boolean)
    class Stats(val regions: Int, val structures: Long, val structureTypes: Int, val biomeTypes: Int, val damagedRegions: Int)

    /** Every indexed id with its number of structure starts / biome cells, sorted by id. */
    fun catalog(expected: Long): Catalog = query(expected) { c ->
        fun types(sql: String) = c.prepareStatement(sql).use { s ->
            s.executeQuery().use { rs -> buildList { while (rs.next()) add(TypeCount(rs.getString(1), rs.getLong(2))) } }
        }
        Catalog(
            types("SELECT i.name, c.n FROM (SELECT type, COUNT(*) n FROM structures GROUP BY type) c JOIN structure_ids i ON i.id=c.type ORDER BY i.name"),
            types("SELECT i.name, c.n FROM (SELECT biome, SUM(cells) n FROM biome_cells GROUP BY biome) c JOIN biome_ids i ON i.id=c.biome ORDER BY i.name"),
            c.createStatement().use { s -> s.executeQuery("SELECT value FROM meta WHERE key='complete'").use { it.next() && it.getString(1) == "1" } },
        )
    }

    /** The structure starts of [id] as `[x, y, z]`, nearest to ([x], [z]) first. */
    fun structures(expected: Long, id: String, x: Int, z: Int, limit: Int): List<IntArray> = query(expected) { c ->
        val nearest = Nearest(x, z, limit)
        c.prepareStatement("SELECT x, y, z FROM structures WHERE type=(SELECT id FROM structure_ids WHERE name=?)").use { s ->
            s.setString(1, id)
            s.executeQuery().use { rs ->
                while (rs.next()) {
                    val sx = rs.getInt(1)
                    val sz = rs.getInt(3)
                    nearest.offer(sx, sz) { intArrayOf(sx, rs.getInt(2), sz) }
                }
            }
        }
        nearest.sorted()
    }

    /** The cells of biome [id] as `[cellX, cellZ]`, nearest cell centre to ([x], [z]) first. */
    fun biomes(expected: Long, id: String, x: Int, z: Int, limit: Int): List<IntArray> = query(expected) { c ->
        val nearest = Nearest(x, z, limit)
        c.prepareStatement("SELECT rx, rz, mask FROM biome_cells WHERE biome=(SELECT id FROM biome_ids WHERE name=?)").use { s ->
            s.setString(1, id)
            s.executeQuery().use { rs ->
                while (rs.next()) {
                    val x0 = rs.getInt(1) * 8
                    val z0 = rs.getInt(2) * 8
                    var mask = rs.getLong(3)
                    while (mask != 0L) {
                        val bit = mask.countTrailingZeroBits()
                        mask = mask and (mask - 1)
                        val cx = x0 + (bit and 7)
                        val cz = z0 + (bit shr 3)
                        nearest.offer(cx * CELL_BLOCKS + CELL_BLOCKS / 2, cz * CELL_BLOCKS + CELL_BLOCKS / 2) { intArrayOf(cx, cz) }
                    }
                }
            }
        }
        nearest.sorted()
    }

    fun stats(): Stats = query(null) { c ->
        fun row(sql: String): Pair<Long, Long> = c.createStatement().use { s -> s.executeQuery(sql).use { it.next(); it.getLong(1) to it.getLong(2) } }
        val (regions, damaged) = row("SELECT COUNT(*), COALESCE(SUM(failures > 0), 0) FROM regions")
        val (structures, types) = row("SELECT COUNT(*), COUNT(DISTINCT type) FROM structures")
        val (biomes, _) = row("SELECT COUNT(DISTINCT biome), 0 FROM biome_cells")
        Stats(regions.toInt(), structures, types.toInt(), biomes.toInt(), damaged.toInt())
    }

    /** One read transaction; with [expected] it must observe exactly that revision. */
    private fun <T> query(expected: Long?, block: (Connection) -> T): T = synchronized(readLock) {
        try {
            val now = reader.prepareStatement("SELECT value FROM meta WHERE key='revision'").use { s ->
                s.executeQuery().use { it.next(); it.getString(1).toLong() }
            }
            if (expected != null && now != expected) throw StaleRevisionException()
            block(reader)
        } finally {
            reader.rollback()
        }
    }

    override fun close() {
        synchronized(readLock) { runCatching { reader.close() } }
        writer.close()
    }

    // ---- persistence ------------------------------------------------------------------------------

    private fun meta(key: String): String? = writer.prepareStatement("SELECT value FROM meta WHERE key=?").use { s ->
        s.setString(1, key)
        s.executeQuery().use { if (it.next()) it.getString(1) else null }
    }

    private fun putMeta(key: String, value: String, replace: Boolean = true) =
        update("INSERT OR ${if (replace) "REPLACE" else "IGNORE"} INTO meta(key, value) VALUES (?,?)", key, value)

    private fun bumpRevision() = update("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'")

    private fun loadIds(table: String, into: MutableMap<String, Int>) = writer.createStatement().use { s ->
        s.executeQuery("SELECT id, name FROM $table").use { rs -> while (rs.next()) into[rs.getString(2)] = rs.getInt(1) }
    }

    /** Ids are append-only and committed on their own, so a rolled-back region never leaves the cache ahead. */
    private fun idOf(table: String, cache: MutableMap<String, Int>, name: String): Int = cache.getOrPut(name) {
        update("INSERT OR IGNORE INTO $table(name) VALUES (?)", name)
        writer.prepareStatement("SELECT id FROM $table WHERE name=?").use { s ->
            s.setString(1, name)
            s.executeQuery().use { it.next(); it.getInt(1) }
        }
    }

    private fun fingerprints(): Map<Long, Fingerprint> = writer.createStatement().use { s ->
        s.executeQuery("SELECT rx, rz, mtime, size, version, failures FROM regions").use { rs ->
            val out = HashMap<Long, Fingerprint>()
            while (rs.next()) out[key(rs.getInt(1), rs.getInt(2))] = Fingerprint(rs.getLong(3), rs.getLong(4), rs.getInt(5), rs.getInt(6))
            out
        }
    }

    private fun loadSlots(rx: Int, rz: Int): Slots = writer.prepareStatement("SELECT slots FROM regions WHERE rx=? AND rz=?").use { s ->
        s.bind(rx, rz)
        s.executeQuery().use { if (it.next()) Slots.decode(it.getBytes(1)) else Slots() }
    }

    private fun loadStructures(rx: Int, rz: Int): Set<StructureRow> =
        writer.prepareStatement("SELECT slot, type, x, y, z FROM structures WHERE rx=? AND rz=?").use { s ->
            s.bind(rx, rz)
            s.executeQuery().use { rs ->
                buildSet { while (rs.next()) add(StructureRow(rs.getInt(1), rs.getInt(2), rs.getInt(3), rs.getInt(4), rs.getInt(5))) }
            }
        }

    private fun update(sql: String, vararg args: Any) {
        writer.prepareStatement(sql).use { s -> s.bind(*args); s.executeUpdate() }
    }

    private fun PreparedStatement.bind(vararg args: Any) {
        for ((i, a) in args.withIndex()) when (a) {
            is Int -> setInt(i + 1, a)
            is Long -> setLong(i + 1, a)
            is ByteArray -> setBytes(i + 1, a)
            else -> setString(i + 1, a as String)
        }
    }

    private inline fun transaction(block: () -> Unit) {
        writer.autoCommit = false
        try {
            block()
            writer.commit()
        } catch (t: Throwable) {
            try { writer.rollback() } catch (r: Exception) { t.addSuppressed(r) }
            throw t
        } finally {
            writer.autoCommit = true
        }
    }

    /**
     * Per-chunk state of one region: [stamp] combines last-write time and file location (0 = read again), [biomes] are
     * biome ids (null = nothing indexed).
     */
    private class Slots(val stamp: LongArray = LongArray(1024), val biomes: Array<IntArray?> = arrayOfNulls(1024)) {
        fun copy() = Slots(stamp.copyOf(), biomes.copyOf())

        /** Biome id -> occupied cells of the region's 8×8 grid. */
        fun masks(): Map<Int, Long> {
            val out = HashMap<Int, Long>()
            for (slot in 0 until 1024) {
                val bit = 1L shl ((slot shr 7) * 8 + ((slot and 31) shr 2))
                biomes[slot]?.forEach { out.merge(it, bit, Long::or) }
            }
            return out
        }

        fun encode(): ByteArray {
            val bytes = ByteArrayOutputStream()
            DataOutputStream(DeflaterOutputStream(bytes)).use { out ->
                stamp.forEach(out::writeLong)
                for (ids in biomes) {
                    out.writeShort(ids?.size ?: -1)
                    ids?.forEach(out::writeInt)
                }
            }
            return bytes.toByteArray()
        }

        companion object {
            fun decode(bytes: ByteArray): Slots = DataInputStream(InflaterInputStream(bytes.inputStream())).use { input ->
                Slots(LongArray(1024) { input.readLong() }, Array(1024) {
                    val n = input.readShort().toInt()
                    if (n < 0) null else IntArray(n) { input.readInt() }
                })
            }
        }
    }

    /** Keeps the [limit] results closest to ([x], [z]); ties are broken by coordinates so the order is stable. */
    private class Nearest(private val x: Int, private val z: Int, private val limit: Int) {
        private class Hit(val distance: Long, val x: Int, val z: Int, val value: IntArray)
        private val order = compareBy<Hit>({ it.distance }, { it.x }, { it.z }, { it.value[1] })
        private val farthestFirst = PriorityQueue(order.reversed())

        fun offer(px: Int, pz: Int, value: () -> IntArray) {
            val dx = px.toLong() - x
            val dz = pz.toLong() - z
            val distance = dx * dx + dz * dz
            val full = farthestFirst.size >= limit
            if (full && distance > farthestFirst.peek().distance) return
            farthestFirst += Hit(distance, px, pz, value())
            if (full) farthestFirst.poll()
        }

        fun sorted(): List<IntArray> = farthestFirst.sortedWith(order).map { it.value }
    }

    companion object {
        /** Edge length of a biome cell: 4 chunks, the footprint of one map superchunk. */
        const val CELL_BLOCKS = 64
        private const val SCHEMA_VERSION = 1
        private const val STALE = -1
        private const val SETTLE_SECONDS = 2L
        private val REGION_TABLES = listOf("structures", "biome_cells", "regions")
        private val REGION = Regex("""r\.(-?\d+)\.(-?\d+)\.mca""")
        private val SCHEMA = listOf(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID",
            "CREATE TABLE IF NOT EXISTS structure_ids (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)",
            "CREATE TABLE IF NOT EXISTS biome_ids (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)",
            """CREATE TABLE IF NOT EXISTS regions (rx INTEGER NOT NULL, rz INTEGER NOT NULL, mtime INTEGER NOT NULL,
                size INTEGER NOT NULL, version INTEGER NOT NULL, failures INTEGER NOT NULL, slots BLOB NOT NULL, UNIQUE (rx, rz))""",
            """CREATE TABLE IF NOT EXISTS structures (rx INTEGER NOT NULL, rz INTEGER NOT NULL, slot INTEGER NOT NULL,
                type INTEGER NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL)""",
            "CREATE INDEX IF NOT EXISTS structures_region ON structures(rx, rz)",
            "CREATE INDEX IF NOT EXISTS structures_type ON structures(type, x, y, z)",
            """CREATE TABLE IF NOT EXISTS biome_cells (biome INTEGER NOT NULL, rx INTEGER NOT NULL, rz INTEGER NOT NULL,
                mask INTEGER NOT NULL, cells INTEGER NOT NULL, PRIMARY KEY (biome, rx, rz)) WITHOUT ROWID""",
            "CREATE INDEX IF NOT EXISTS biome_cells_region ON biome_cells(rx, rz)",
            "PRAGMA user_version=$SCHEMA_VERSION",
        )

        /** Goes through the driver class directly: `DriverManager` only sees drivers of the caller's class loader. */
        private fun connect(file: Path): Connection {
            val driver = Class.forName("org.sqlite.JDBC").getDeclaredConstructor().newInstance() as Driver
            return checkNotNull(driver.connect("jdbc:sqlite:${file.toAbsolutePath()}", Properties())) { "SQLite driver refused $file" }
        }

        private fun key(rx: Int, rz: Int): Long = (rx.toLong() shl 32) or (rz.toLong() and 0xFFFFFFFFL)

        private fun listRegions(dir: Path): List<RegionFile> = Files.list(dir).use { paths ->
            paths.toList().mapNotNull { p ->
                val name = p.fileName.toString()
                val match = REGION.matchEntire(name) ?: return@mapNotNull null
                val rx = match.groupValues[1].toIntOrNull() ?: return@mapNotNull null
                val rz = match.groupValues[2].toIntOrNull() ?: return@mapNotNull null
                if (name != "r.$rx.$rz.mca") return@mapNotNull null
                val a = try {
                    Files.readAttributes(p, BasicFileAttributes::class.java)
                } catch (_: java.nio.file.NoSuchFileException) {
                    return@mapNotNull null
                }
                if (a.isRegularFile) RegionFile(rx, rz, p, a.lastModifiedTime().toMillis(), a.size()) else null
            }
        }

        private fun source(dir: Path) = dir.toAbsolutePath().normalize().toString()

        private fun describe(e: Throwable): String = "${e.javaClass.simpleName}: ${e.message}"
    }
}
