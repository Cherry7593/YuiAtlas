package org.tsl.yuiatlas.core.interop

import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.StringPool
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.extract.SurfaceExtractor
import org.tsl.yuiatlas.core.nbt.RegionReadOptions
import org.tsl.yuiatlas.core.nbt.RegionReader
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.Payload
import org.tsl.yuiatlas.core.vmap.VmapReader
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * Kotlin oracle for the Rust scanner (addons/rust). NOT part of the repository build: `run_interop.py` copies this
 * file into a temp directory and adds it to `:core`'s test source set through a Gradle init script.
 *
 * Reference pipeline = [RegionReader] + [SurfaceExtractor] with the same absent/unreadable/withheld rules as the
 * plugin's WorldRegionScanner, applied to a whole world at once. The Rust output directory is opened through
 * [ShardedVmapStore] (on a private copy) AND read again through raw [VmapReader]s of every shard file; LOD0..4 of every
 * superchunk, the global palette (including buried states) and the shard palettes are compared field by field.
 */
class RustInteropOracleTest {
    @Test
    fun rustOutputMatchesKotlinReference() {
        val manifest = JsonParser.parseString(
            Files.readString(Path.of(requireNotNull(System.getProperty("yuiatlas.interop.manifest")) { "manifest property missing" })),
        ).asJsonObject
        val reportPath = Path.of(requireNotNull(System.getProperty("yuiatlas.interop.report")) { "report property missing" })
        val worlds = HashMap<String, Path>()
        for ((k, v) in manifest.getAsJsonObject("worlds").entrySet()) worlds[k] = Path.of(v.asString)
        val forbidden = manifest.getAsJsonArray("forbidden_states")?.map { it.asString } ?: emptyList()
        val scratch = Files.createTempDirectory("yuiatlas-interop-")
        val cache = HashMap<String, Expected>()
        val failures = ArrayList<String>()
        val report = JsonObject()
        val steps = JsonArray()
        try {
            for (el in manifest.getAsJsonArray("steps")) {
                val step = el.asJsonObject
                val name = step.get("name").asString
                val bad = ArrayList<String>()
                val out = try {
                    runStep(step, worlds, cache, forbidden, scratch, bad)
                } catch (t: Throwable) {
                    bad += "exception: ${t.javaClass.simpleName}: ${t.message}"
                    JsonObject().also { it.addProperty("name", name) }
                }
                out.addProperty("ok", bad.isEmpty())
                out.add("mismatches", strArr(bad.take(60)))
                out.addProperty("mismatch_count", bad.size)
                steps.add(out)
                bad.take(60).forEach { failures += "[$name] $it" }
            }
        } finally {
            scratch.toFile().deleteRecursively()
        }
        report.add("steps", steps)
        report.addProperty("ok", failures.isEmpty())
        Files.writeString(reportPath, GsonBuilder().setPrettyPrinting().create().toJson(report))
        assertTrue(failures.isEmpty(), "Rust output differs from the Kotlin reference:\n" + failures.take(80).joinToString("\n"))
    }
}

private typealias Key = Pair<Int, Int>

private val keyOrder = compareBy<Key>({ it.first }, { it.second })
private fun fmt(k: Key) = "${k.first},${k.second}"
private fun strArr(c: Collection<String>) = JsonArray().also { a -> c.forEach { s -> a.add(s) } }

// ------------------------------------------------------------------------------------------------
// Kotlin reference
// ------------------------------------------------------------------------------------------------

private class Expected(
    val superChunks: Map<Key, SuperChunkData>,
    val withheld: Set<Key>,
    val sourceStates: Set<String>,
    val failedChunks: Set<Key>,
)

private val REGION = Regex("""r\.(-?\d+)\.(-?\d+)\.mca""")
private val LOCAL = Regex("""^chunk \((\d+),(\d+)\): """)

private fun extractWorld(world: Path): Expected {
    val dir = if (Files.isDirectory(world.resolve("region"))) world.resolve("region") else world
    val files = Files.list(dir).use { s -> s.toList() }
        .filter { REGION.matches(it.fileName.toString()) && Files.isRegularFile(it) }
        .sortedBy { it.fileName.toString() }
    val pool = StringPool()
    val chunks = HashMap<Key, ChunkData>()
    val failed = HashSet<Key>()
    for (f in files) {
        val m = REGION.matchEntire(f.fileName.toString())!!
        val rx = m.groupValues[1].toInt()
        val rz = m.groupValues[2].toInt()
        val reader = RegionReader(f, RegionReadOptions(), pool)
        reader.forEachChunk { chunks[it.x to it.z] = it }
        for (msg in reader.errors) {
            if ("mismatches file slot" in msg) continue
            val local = LOCAL.find(msg) ?: error("region $f unreadable: $msg")
            failed += (rx * 32 + local.groupValues[1].toInt()) to (rz * 32 + local.groupValues[2].toInt())
        }
    }
    val scs = HashSet<Key>()
    for ((cx, cz) in chunks.keys) scs += Math.floorDiv(cx, 4) to Math.floorDiv(cz, 4)
    val extractor = SurfaceExtractor(ExtractConfig())
    val out = HashMap<Key, SuperChunkData>()
    val withheld = HashSet<Key>()
    for (sc in scs.sortedWith(keyOrder)) {
        val cx0 = sc.first * 4 - 1
        val cz0 = sc.second * 4 - 1
        val touchesFailed = failed.isNotEmpty() && (0 until 36).any { (cx0 + it % 6) to (cz0 + it / 6) in failed }
        if (touchesFailed) { withheld += sc; continue }
        out[sc] = extractor.extract(sc.first, sc.second, chunks)
    }
    val states = HashSet<String>()
    for (c in chunks.values) c.states().forEach { states += it }
    return Expected(out, withheld, states, failed)
}

private fun statesOf(sc: SuperChunkData): Set<String> {
    val s = HashSet<String>()
    for (sec in sc.sections) s += sec.states
    for (g in sc.lods) { s += g.states; g.underlay.forEach { s += it.groundState } }
    return s
}

private fun biomesOf(sc: SuperChunkData): Set<String> {
    val s = HashSet<String>()
    for (sec in sc.sections) s += sec.biomes
    for (g in sc.lods) { s += g.biomes; g.underlay.forEach { s += it.groundBiome } }
    return s
}

// ------------------------------------------------------------------------------------------------
// Comparison
// ------------------------------------------------------------------------------------------------

private class Stats {
    var superChunks = 0
    var sections = 0L
    var voxels = 0L
    var lodCells = 0L
    var underlay = 0L
}

private fun compare(label: String, exp: SuperChunkData, got: SuperChunkData, st: Stats?, bad: MutableList<String>) {
    fun add(m: String) { if (bad.size < 400) bad += "$label sc(${exp.scX},${exp.scZ}): $m" }
    st?.let { it.superChunks++ }
    if (got.scX != exp.scX || got.scZ != exp.scZ) add("coordinates ${got.scX},${got.scZ}")
    if (got.sections.size != exp.sections.size) add("section count ${got.sections.size} != ${exp.sections.size}")
    val byKey = HashMap<Triple<Int, Int, Int>, org.tsl.yuiatlas.core.extract.SurfaceSection>()
    for (s in got.sections) {
        if (byKey.put(Triple(s.localCx, s.localCz, s.sectionY), s) != null) add("duplicate section ${s.localCx},${s.localCz},${s.sectionY}")
    }
    for (e in exp.sections) {
        val tag = "section(${e.localCx},${e.localCz},${e.sectionY})"
        val g = byKey[Triple(e.localCx, e.localCz, e.sectionY)]
        if (g == null) { add("$tag missing"); continue }
        st?.let { it.sections++; it.voxels += e.positions.size }
        if (!g.positions.contentEquals(e.positions)) add("$tag positions differ")
        if (g.states != e.states) add("$tag states differ")
        if (!g.lights.contentEquals(e.lights)) add("$tag lights differ")
        if (g.biomes != e.biomes) add("$tag biomes differ")
    }
    if (got.lods.size != 4 || exp.lods.size != 4) { add("lod grid count ${got.lods.size}/${exp.lods.size}"); return }
    for (i in 0 until 4) {
        val e = exp.lods[i]
        val g = got.lods[i]
        val tag = "LOD${i + 1}"
        st?.let { it.lodCells += e.heights.size }
        if (!g.heights.contentEquals(e.heights)) add("$tag heights differ")
        if (g.states != e.states) add("$tag states differ")
        if (g.biomes != e.biomes) add("$tag biomes differ")
        if (!g.lights.contentEquals(e.lights)) add("$tag lights differ")
        if (g.underlay != e.underlay) add("$tag underlay differs (${g.underlay.size}/${e.underlay.size} records)")
        st?.let { it.underlay += e.underlay.size }
    }
}

private fun same(a: SuperChunkData, b: SuperChunkData): Boolean {
    val tmp = ArrayList<String>()
    compare("", a, b, null, tmp)
    return tmp.isEmpty()
}

// ------------------------------------------------------------------------------------------------
// Rust side (real ShardedVmapStore + raw VmapReader)
// ------------------------------------------------------------------------------------------------

private class RustSide(
    val keys: List<Key>,
    val viaStore: Map<Key, SuperChunkData>,
    val states: List<String>,
    val biomes: List<String>,
)

private fun readAt(ch: FileChannel, offset: Long, size: Int): ByteArray {
    val b = ByteBuffer.allocate(size)
    var pos = offset
    while (b.hasRemaining()) {
        val n = ch.read(b, pos)
        require(n > 0) { "short read" }
        pos += n
    }
    return b.array()
}

private fun <T> isPrefix(a: List<T>, b: List<T>) = a.size <= b.size && a == b.subList(0, a.size)

private fun openRust(dir: Path, scratch: Path, bad: MutableList<String>): RustSide {
    val copy = Files.createTempDirectory(scratch, "rust-copy-").resolve("world")
    Files.createDirectories(copy)
    Files.list(dir).use { s ->
        s.filter { Files.isRegularFile(it) }.forEach { Files.copy(it, copy.resolve(it.fileName.toString()), StandardCopyOption.COPY_ATTRIBUTES) }
    }
    val store = ShardedVmapStore(copy)
    val view = store.view()
    val global = view.palette
    val keys = ArrayList<Key>()
    val viaStore = HashMap<Key, SuperChunkData>()
    val viaReader = HashMap<Key, SuperChunkData>()
    for (sk in view.shards.keys.sortedWith(keyOrder)) {
        val entries = store.shardSnapshot(sk.first, sk.second) { snap ->
            VmapReader(snap.length) { o, n -> snap.read(o, n) }.readDirectory()
        } ?: error("shard ${fmt(sk)} not readable")
        if (entries.size % 5 != 0) bad += "shard ${fmt(sk)}: directory has ${entries.size} entries (not a multiple of 5)"
        for (e in entries) if (e.key.lodLevel == 0) {
            val k = e.key.scX to e.key.scZ
            if (ShardedVmapStore.shardOf(k.first) to ShardedVmapStore.shardOf(k.second) != sk) bad += "sc ${fmt(k)} stored in wrong shard ${fmt(sk)}"
            keys += k
            viaStore[k] = store.readSuperChunk(k.first, k.second) ?: error("readSuperChunk(${fmt(k)}) = null")
        }
        val path = copy.resolve(ShardedVmapStore.shardFileName(sk.first, sk.second))
        FileChannel.open(path, StandardOpenOption.READ).use { ch ->
            val r = VmapReader(ch.size()) { o, n -> readAt(ch, o, n) }
            if (r.readHeader().dimension != Dimension.OVERWORLD) bad += "shard ${fmt(sk)}: dimension ${r.readHeader().dimension}"
            val own = r.readPalette()
            if (!isPrefix(own.blockStates, global.blockStates)) bad += "shard ${fmt(sk)}: block palette is not a prefix of palette.vpal"
            if (!isPrefix(own.biomes, global.biomes)) bad += "shard ${fmt(sk)}: biome palette is not a prefix of palette.vpal"
            for (e in r.readDirectory()) if (e.key.lodLevel == 0) {
                val k = e.key.scX to e.key.scZ
                val sc = r.readSuperChunk(k.first, k.second) ?: error("raw readSuperChunk(${fmt(k)}) = null")
                viaReader[k] = sc
                for (lod in 0..4) {
                    val entry = requireNotNull(r.find(e.key.copy(lodLevel = lod)))
                    val raw = r.readEntry(entry.dataOffset, entry.compressedSize)
                    val encoded = if (lod == 0) Payload.sections(sc.sections, r.palette)
                        else Payload.grid(lod, sc.lods[lod - 1], r.palette)
                    if (!raw.contentEquals(encoded)) bad += "LOD$lod payload differs from Kotlin encoding at $k"
                }
            }
        }
    }
    for (k in keys) {
        val r = viaReader[k]
        if (r == null) bad += "raw VmapReader lacks ${fmt(k)}" else compare("raw-vs-store", viaStore.getValue(k), r, null, bad)
    }
    return RustSide(keys.sortedWith(keyOrder), viaStore, global.blockStates, global.biomes)
}

// ------------------------------------------------------------------------------------------------
// Steps
// ------------------------------------------------------------------------------------------------

private fun runStep(
    step: JsonObject, worlds: Map<String, Path>, cache: MutableMap<String, Expected>,
    forbidden: List<String>, scratch: Path, bad: MutableList<String>,
): JsonObject {
    val name = step.get("name").asString
    val mode = step.get("mode").asString // exact | allow_stale | interim | guard
    val res = JsonObject()
    res.addProperty("name", name)
    res.addProperty("mode", mode)
    fun expectedOf(w: String): Expected = cache.getOrPut(w) { extractWorld(requireNotNull(worlds[w]) { "unknown world $w" }) }

    val rustDir = Path.of(step.get("rust_out").asString)
    if (!Files.exists(rustDir.resolve("palette.vpal"))) {
        if (step.has("skip_if_empty") && step.get("skip_if_empty").asBoolean) {
            res.addProperty("skipped", true)
            return res
        }
        bad += "no palette.vpal in $rustDir"
        return res
    }
    val rust = openRust(rustDir, scratch, bad)
    val rustKeys = rust.keys.toSet()
    res.addProperty("rust_superchunks", rustKeys.size)
    res.add("rust_palette_states", strArr(rust.states))
    res.add("rust_palette_biomes", strArr(rust.biomes))
    if (rust.states.toSet().size != rust.states.size) bad += "duplicate block states in palette"
    for (f in forbidden) if (f in rust.states) bad += "forbidden state in palette: $f"

    val stats = Stats()
    var expected: Expected? = null
    when (mode) {
        "exact", "allow_stale" -> {
            val exp = expectedOf(step.get("world").asString)
            expected = exp
            val expKeys = exp.superChunks.keys
            val missing = expKeys.filter { it !in rustKeys }.sortedWith(keyOrder)
            val stale = rustKeys.filter { it !in expKeys }.sortedWith(keyOrder)
            missing.take(20).forEach { bad += "missing superchunk ${fmt(it)}" }
            if (mode == "exact") stale.take(20).forEach { bad += "unexpected superchunk ${fmt(it)}" }
            res.add("stale_keys", strArr(stale.map(::fmt)))
            if (expKeys.isEmpty()) bad += "reference produced no superchunks (fixture problem)"
            for (k in expKeys.sortedWith(keyOrder)) {
                val got = rust.viaStore[k] ?: continue
                compare("store", exp.superChunks.getValue(k), got, stats, bad)
            }
            if (expKeys.isNotEmpty() && stats.sections == 0L) bad += "no LOD0 section was compared (vacuous test)"
            if (expKeys.isNotEmpty() && stats.lodCells == 0L) bad += "no LOD cell was compared (vacuous test)"
        }
        "interim", "guard" -> {
            val candidates = step.getAsJsonArray("candidates").map { it.asString }
            val prev = if (mode == "guard") step.get("prev").asString else null
            val cur = if (mode == "guard") step.get("world").asString else null
            val guarded = if (cur != null) expectedOf(cur).withheld else emptySet<Key>()
            var matchedPrev = 0
            var matchedOther = 0
            for (k in rust.keys) {
                val cands = if (k in guarded && prev != null) listOf(prev) else candidates
                val hit = cands.firstOrNull { w -> expectedOf(w).superChunks[k]?.let { same(it, rust.viaStore.getValue(k)) } == true }
                if (hit == null) bad += "superchunk ${fmt(k)} equals none of ${cands} (torn / mixed write?)"
                else { if (hit == candidates.first()) matchedPrev++ else matchedOther++; stats.superChunks++ }
            }
            if (guarded.isNotEmpty()) {
                for (k in guarded) if (k in rustKeys && prev != null && expectedOf(prev).superChunks[k] == null) bad += "withheld superchunk ${fmt(k)} was written"
                res.add("withheld_keys", strArr(guarded.sortedWith(keyOrder).map(::fmt)))
                res.addProperty("withheld_kept_previous", guarded.count { k -> prev != null && expectedOf(prev).superChunks[k] != null && k in rustKeys })
            }
            res.addProperty("matched_first_candidate", matchedPrev)
            res.addProperty("matched_other_candidate", matchedOther)
            expected = null
        }
        else -> bad += "unknown mode $mode"
    }

    // global palette, including buried (sourceStates-only) states
    val palMode = if (step.has("palette")) step.get("palette").asString else "none"
    if (expected != null && palMode != "none") {
        val expStates = HashSet<String>()
        val expBiomes = HashSet<String>()
        val emitted = HashSet<String>()
        for (sc in expected.superChunks.values) { emitted += statesOf(sc); expBiomes += biomesOf(sc) }
        expStates += emitted
        expStates += expected.sourceStates
        val buried = expected.sourceStates.filter { it !in emitted }.sorted()
        val rs = rust.states.toSet()
        val rb = rust.biomes.toSet()
        val missingStates = expStates.filter { it !in rs }.sorted()
        val missingBiomes = expBiomes.filter { it !in rb }.sorted()
        missingStates.take(20).forEach { bad += "palette lacks block state $it" + if (it in buried) " (buried state)" else "" }
        missingBiomes.take(20).forEach { bad += "palette lacks biome $it" }
        if (palMode == "equal") {
            rs.filter { it !in expStates }.sorted().take(20).forEach { bad += "palette has extra block state $it" }
            rb.filter { it !in expBiomes }.sorted().take(20).forEach { bad += "palette has extra biome $it" }
        }
        res.add("buried_states", strArr(buried))
        res.addProperty("buried_missing_in_rust", missingStates.count { it in buried })
        res.addProperty("expected_states", expStates.size)
        res.addProperty("expected_biomes", expBiomes.size)
    }

    // Reference coverage (lets the driver prove the fixture exercised what it claims to)
    if (expected != null) {
        val ex = expected
        val lod0 = HashSet<String>()
        val lodStates = HashSet<String>()
        val lod0Biomes = HashSet<String>()
        val lodBiomes = HashSet<String>()
        var highSections = 0
        var negativeHeights = 0
        var sky0 = 0L
        var sky0WithBlockLight = 0L
        var maxHeight = Int.MIN_VALUE
        var underlayRecords = 0L
        var negX = 0
        var negZ = 0
        val shards = HashSet<String>()
        for ((k, sc) in ex.superChunks) {
            if (k.first < 0) negX++
            if (k.second < 0) negZ++
            shards += fmt(ShardedVmapStore.shardOf(k.first) to ShardedVmapStore.shardOf(k.second))
            for (s in sc.sections) {
                lod0 += s.states
                lod0Biomes += s.biomes
                if (s.sectionY >= 16) highSections++
                for (l in s.lights) {
                    val v = l.toInt() and 0xff
                    if ((v shr 4) == 0) { sky0++; if ((v and 15) != 0) sky0WithBlockLight++ }
                }
            }
            for (g in sc.lods) {
                lodStates += g.states
                lodBiomes += g.biomes
                underlayRecords += g.underlay.size
                for (h in g.heights) { if (h < 0) negativeHeights++; if (h > maxHeight) maxHeight = h }
            }
        }
        val cov = JsonObject()
        cov.addProperty("superchunks", ex.superChunks.size)
        cov.addProperty("negative_scx", negX)
        cov.addProperty("negative_scz", negZ)
        cov.add("shards", strArr(shards.sorted()))
        cov.addProperty("high_sections", highSections)
        cov.addProperty("negative_height_cells", negativeHeights)
        cov.addProperty("max_height", maxHeight)
        cov.addProperty("underlay_records", underlayRecords)
        cov.addProperty("sky0_voxels", sky0)
        cov.addProperty("sky0_voxels_with_block_light", sky0WithBlockLight)
        cov.add("lod0_states", strArr(lod0.sorted()))
        cov.add("lod_states", strArr(lodStates.sorted()))
        cov.add("lod0_biomes", strArr(lod0Biomes.sorted()))
        cov.add("lod_biomes", strArr(lodBiomes.sorted()))
        cov.addProperty("source_states", ex.sourceStates.size)
        cov.addProperty("withheld", ex.withheld.size)
        cov.addProperty("failed_chunks", ex.failedChunks.size)
        res.add("coverage", cov)
        res.addProperty("compared_superchunks", stats.superChunks)
        res.addProperty("compared_sections", stats.sections)
        res.addProperty("compared_voxels", stats.voxels)
        res.addProperty("compared_lod_cells", stats.lodCells)
        res.addProperty("compared_underlay_records", stats.underlay)
    }

    // Difference between two reference worlds: proves a mutation really changed neighbours' output
    if (step.has("prev") && mode != "guard") {
        val a = expectedOf(step.get("prev").asString).superChunks
        val b = expectedOf(step.get("world").asString).superChunks
        val changed = a.keys.filter { it in b && !same(a.getValue(it), b.getValue(it)) }.sortedWith(keyOrder)
        res.add("changed_keys", strArr(changed.map(::fmt)))
        res.add("removed_keys", strArr(a.keys.filter { it !in b }.sortedWith(keyOrder).map(::fmt)))
        res.add("added_keys", strArr(b.keys.filter { it !in a }.sortedWith(keyOrder).map(::fmt)))
    }
    return res
}
