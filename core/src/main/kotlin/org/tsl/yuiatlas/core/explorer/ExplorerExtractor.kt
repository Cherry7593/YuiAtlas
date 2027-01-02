package org.tsl.yuiatlas.core.explorer

import org.tsl.yuiatlas.core.extract.ChunkNbtParser
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.nbt.ChunkFields
import org.tsl.yuiatlas.core.nbt.NbtCompound
import org.tsl.yuiatlas.core.nbt.NbtException
import org.tsl.yuiatlas.core.nbt.NbtIntArray
import org.tsl.yuiatlas.core.nbt.NbtList
import org.tsl.yuiatlas.core.nbt.NbtLongArray
import org.tsl.yuiatlas.core.nbt.NbtNumber
import org.tsl.yuiatlas.core.nbt.NbtString
import org.tsl.yuiatlas.core.nbt.NbtTag

/** One structure start; the position is the centre of the union of its pieces' bounding boxes. */
data class StructureStart(val id: String, val x: Int, val y: Int, val z: Int)

/** Searchable content of one generated chunk. [biomes] are the biomes this chunk is listed under, sorted. */
data class ExplorerChunk(val structures: List<StructureStart>, val biomes: List<String>) {
    companion object {
        val EMPTY = ExplorerChunk(emptyList(), emptyList())
    }
}

/**
 * Extracts structure starts and biomes from chunk NBT read with [FIELDS]. Pure functions, no IO.
 *
 * - Only fully generated chunks count, the same rule the map uses; proto-chunks yield [ExplorerChunk.EMPTY].
 * - Structures: `structures.starts` (1.18+) or `Level.Structures.Starts`; key case is ignored.
 * - Biomes (1.18+ sections): in the overworld and the end the majority of the section nearest to y=64, plus cave
 *   biomes of any section, plus non-vanilla biomes that only occur below that section. Nether biomes are
 *   three-dimensional, so every biome of every section counts.
 * - Ids keep their full registry form (`namespace:path`); anything that is not a valid id is ignored.
 * - Damaged input throws [NbtException] instead of looking like a chunk without content.
 */
object ExplorerExtractor {
    /** Bump when the rules change: regions indexed by another version are read again. */
    const val VERSION = 1

    val FIELDS = ChunkFields(
        keep = setOf("DataVersion", "Status", "status", "structures", "Structures", "sections", "Sections"),
        drop = setOf(
            "block_states", "BlockStates", "Blocks", "Add", "Data", "Palette", "BlockLight", "SkyLight",
            "References", "pool_element", "junctions",
        ),
    )

    private val CAVE_BIOMES = setOf("minecraft:deep_dark", "minecraft:dripstone_caves", "minecraft:lush_caves", "minecraft:sulfur_caves")

    /** Section that holds y=64, one above sea level. */
    private const val SURFACE_SECTION_Y = 4
    private const val FALLBACK_Y = 64
    private const val BIOME_ENTRIES = 64
    private const val MAX_ID_LENGTH = 256
    private val ID = Regex("[a-z0-9_.-]+:[a-z0-9_./-]+")

    fun extract(root: NbtCompound, chunkX: Int, chunkZ: Int, dimension: Dimension): ExplorerChunk {
        val level = root.typed<NbtCompound>("Level")
        val status = root.typed<NbtString>("Status") ?: level?.typed<NbtString>("Status")
        if (!ChunkNbtParser.isFullStatus(status?.value)) return ExplorerChunk.EMPTY
        // Every generated chunk is saved with its section list, even when all sections are empty.
        if (root.typed<NbtList>("sections") == null && level?.typed<NbtList>("sections") == null &&
            level?.typed<NbtCompound>("structures") == null) throw NbtException("generated chunk without content")
        return ExplorerChunk(structures(root, level, chunkX, chunkZ), biomes(root, dimension))
    }

    /** Lowercase `namespace:path` (default namespace `minecraft`), or null when [raw] is not a valid id. */
    fun normalizeId(raw: String): String? =
        ChunkNbtParser.normalizeId(raw)?.takeIf { it.length <= MAX_ID_LENGTH && ID.matches(it) }

    private fun structures(root: NbtCompound, level: NbtCompound?, chunkX: Int, chunkZ: Int): List<StructureStart> {
        val container = root.typed<NbtCompound>("structures") ?: level?.typed<NbtCompound>("structures") ?: return emptyList()
        val starts = container.typed<NbtCompound>("starts") ?: return emptyList()
        return starts.mapNotNull { (key, value) ->
            val start = value as? NbtCompound ?: throw NbtException("structure start $key is not a compound")
            val id = normalizeId((start.ci("id") as? NbtString)?.value ?: key) ?: return@mapNotNull null
            if (id == "minecraft:invalid" || id == "minecraft:empty") return@mapNotNull null
            val box = Box()
            start.typed<NbtList>("children")?.forEach { piece -> (piece as? NbtCompound)?.let { box.add(it.ci("BB")) } }
            if (box.empty) box.add(start.ci("BB"))
            if (!box.empty) return@mapNotNull StructureStart(id, mid(box.minX, box.maxX), mid(box.minY, box.maxY), mid(box.minZ, box.maxZ))
            val cx = (start.ci("ChunkX") as? NbtNumber)?.toInt() ?: chunkX
            val cz = (start.ci("ChunkZ") as? NbtNumber)?.toInt() ?: chunkZ
            StructureStart(id, cx * 16 + 8, FALLBACK_Y, cz * 16 + 8)
        }
    }

    private class Box {
        var minX = Int.MAX_VALUE; var minY = Int.MAX_VALUE; var minZ = Int.MAX_VALUE
        var maxX = Int.MIN_VALUE; var maxY = Int.MIN_VALUE; var maxZ = Int.MIN_VALUE
        var empty = true
            private set

        fun add(tag: NbtTag?) {
            val bb = (tag as? NbtIntArray)?.value ?: return
            if (bb.size < 6) return
            minX = minOf(minX, bb[0], bb[3]); maxX = maxOf(maxX, bb[0], bb[3])
            minY = minOf(minY, bb[1], bb[4]); maxY = maxOf(maxY, bb[1], bb[4])
            minZ = minOf(minZ, bb[2], bb[5]); maxZ = maxOf(maxZ, bb[2], bb[5])
            empty = false
        }
    }

    private fun biomes(root: NbtCompound, dimension: Dimension): List<String> {
        val sections = sortedMapOf<Int, Map<String, Int>>()
        root.typed<NbtList>("sections")?.forEach { tag ->
            val section = tag as? NbtCompound ?: throw NbtException("section is not a compound")
            val y = (section.ci("Y") as? NbtNumber)?.toInt() ?: return@forEach
            section.typed<NbtCompound>("biomes")?.let(::countEntries)?.let { sections[y] = it }
        }
        if (sections.isEmpty()) return emptyList()
        val out = sortedSetOf<String>()
        if (dimension == Dimension.NETHER) {
            for (section in sections.values) out += section.keys
            return out.toList()
        }
        val surfaceY = sections.keys.minWith(compareBy<Int>({ kotlin.math.abs(it - SURFACE_SECTION_Y) }, { -it }))
        val surface = sections.getValue(surfaceY)
        (majority(surface.filterKeys { it !in CAVE_BIOMES }) ?: majority(surface))?.let { out += it }
        for ((y, section) in sections) for (id in section.keys) {
            if (id in CAVE_BIOMES || (y < surfaceY && !id.startsWith("minecraft:") && id !in surface)) out += id
        }
        return out.toList()
    }

    private fun majority(counts: Map<String, Int>): String? =
        counts.entries.minWithOrNull(compareByDescending<Map.Entry<String, Int>> { it.value }.thenBy { it.key })?.key

    /** Entries per biome of one section's 4×4×4 grid; null when it names no valid biome. */
    private fun countEntries(biomes: NbtCompound): Map<String, Int>? {
        val palette = biomes.typed<NbtList>("palette")?.map { tag -> ChunkNbtParser.resourceId(tag)?.let(::normalizeId) }
        if (palette.isNullOrEmpty()) throw NbtException("biome palette missing")
        if (palette.size == 1) return palette[0]?.let { mapOf(it to BIOME_ENTRIES) }
        val data = biomes.typed<NbtLongArray>("data")?.value ?: throw NbtException("biome data missing")
        val bits = 32 - Integer.numberOfLeadingZeros(palette.size - 1)
        val perLong = 64 / bits
        if (data.size < (BIOME_ENTRIES + perLong - 1) / perLong) throw NbtException("biome data too short")
        val mask = (1L shl bits) - 1
        val counts = HashMap<String, Int>()
        for (i in 0 until BIOME_ENTRIES) {
            val entry = ((data[i / perLong] ushr ((i % perLong) * bits)) and mask).toInt()
            if (entry >= palette.size) throw NbtException("biome index $entry outside palette of ${palette.size}")
            palette[entry]?.let { counts.merge(it, 1, Int::plus) }
        }
        return counts.takeIf { it.isNotEmpty() }
    }

    /** The entry [name], null when absent; damaged when it has another type. */
    private inline fun <reified T : NbtTag> NbtCompound.typed(name: String): T? {
        val tag = ci(name) ?: return null
        return tag as? T ?: throw NbtException("$name has an unexpected type")
    }

    private fun NbtCompound.ci(name: String): NbtTag? =
        value[name] ?: value.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

    private fun mid(a: Int, b: Int): Int = Math.floorDiv(a.toLong() + b.toLong(), 2L).toInt()
}
