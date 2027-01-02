package org.tsl.yuiatlas.core.extract

import org.tsl.yuiatlas.core.model.BlockStateId
import org.tsl.yuiatlas.core.nbt.NbtCompound
import org.tsl.yuiatlas.core.nbt.NbtNumber
import org.tsl.yuiatlas.core.nbt.NbtString
import org.tsl.yuiatlas.core.nbt.NbtTag

/** Thread-safe string interner so that 1024 chunks share one copy of each palette string. */
class StringPool {
    private val map = java.util.concurrent.ConcurrentHashMap<String, String>()
    fun intern(s: String): String = map.putIfAbsent(s, s) ?: s
    val size: Int get() = map.size
}

/**
 * Converts a chunk root compound into [ChunkData].
 *
 * Supported layouts:
 *  - 1.18+ / 26.x: root `sections[]` with `block_states{palette,data}`, `biomes{palette,data}`;
 *  - 1.13–1.17: `Level.Sections[]` with `Palette` + `BlockStates` (spanning or non-spanning).
 *
 * Palette entries may be `{Name, Properties}`, `{id, properties}`, `{"": "minecraft:x"}` or a bare string.
 */
object ChunkNbtParser {
    /** 1.13–1.17 wrapper compound around the chunk body. */
    internal const val LEVEL = "Level"

    /**
     * Every chunk body field [parse] reads, at the root and inside [LEVEL]; `RegionReader` drops all others while
     * decompressing. A field read by [parse] must be listed here, and in `MAP_FIELDS` of the Rust scanner.
     */
    internal val MAP_FIELDS = setOf("DataVersion", "xPos", "zPos", "Status", "sections", "Sections")

    private val FULL_STATUSES = setOf("full", "minecraft:full", "postprocessed", "fullchunk")

    fun isFullStatus(status: String?): Boolean = status == null || status.lowercase() in FULL_STATUSES

    fun parse(root: NbtCompound, fallbackX: Int, fallbackZ: Int, pool: StringPool = StringPool()): ChunkData {
        val level = root.compound(LEVEL)
        val body = level ?: root
        val dataVersion = root.int("DataVersion") ?: body.int("DataVersion") ?: 0
        val x = body.int("xPos") ?: fallbackX
        val z = body.int("zPos") ?: fallbackZ
        val status = body.string("Status") ?: root.string("Status")
        val sectionList = body.list("sections") ?: body.list("Sections")
        val sections = ArrayList<ChunkSection>()
        sectionList?.forEach { tag ->
            val s = tag as? NbtCompound ?: return@forEach
            parseSection(s, pool)?.let { sections += it }
        }
        return ChunkData(x, z, sections, dataVersion, status?.let(pool::intern))
    }

    private fun parseSection(s: NbtCompound, pool: StringPool): ChunkSection? {
        val y = s.int("Y") ?: return null

        val blockStates = s.compound("block_states")
        val paletteTag = blockStates?.list("palette") ?: s.list("Palette")
        val data = blockStates?.longArray("data") ?: s.longArray("BlockStates")
        val palette = paletteTag?.map { pool.intern(canonicalState(it)) } ?: emptyList()
        val indices = PackedIndices.of(ChunkSection.BLOCKS, palette.size, 4, data)

        val biomes = s.compound("biomes")
        val biomePalette = biomes?.list("palette")?.mapNotNull { e -> resourceId(e)?.let(pool::intern) } ?: emptyList()
        val biomeIndices = PackedIndices.of(ChunkSection.BIOMES, biomePalette.size, 0, biomes?.longArray("data"))

        val blockLight = NibbleArray.of(s.byteArray("BlockLight"))
        val skyLight = NibbleArray.of(s.byteArray("SkyLight"))

        if (palette.isEmpty() && biomePalette.isEmpty() && blockLight == null && skyLight == null) return null
        return ChunkSection(y, palette, indices, biomePalette, biomeIndices, blockLight, skyLight)
    }

    /** Canonical `namespace:name[k=v,...]` (properties sorted by key). Unparseable entries become air. */
    fun canonicalState(tag: NbtTag): String {
        return when (tag) {
            is NbtString -> BlockStateId.parse(tag.value).canonical
            is NbtCompound -> {
                tag.compound("")?.let { return canonicalState(it) }
                val name = (tag.string("Name") ?: tag.string("id") ?: tag.string("name") ?: tag.string(""))
                    ?: return BlockStates.AIR
                val props = tag.compound("Properties") ?: tag.compound("properties")
                if (props == null || props.isEmpty()) BlockStateId.parse(name).canonical
                else BlockStateId(BlockStateId.normalizeId(name), props.map { (k, v) -> k.lowercase() to propertyValue(v).lowercase() }.toMap()).canonical
            }
            else -> BlockStates.AIR
        }
    }

    private fun propertyValue(v: NbtTag): String = when (v) {
        is NbtString -> v.value
        is NbtNumber -> v.toLong().toString()
        else -> v.toString()
    }

    internal fun resourceId(tag: NbtTag): String? = when (tag) {
        is NbtString -> normalizeId(tag.value)
        is NbtCompound -> (tag.string("") ?: tag.string("id") ?: tag.string("Name") ?: tag.string("name"))?.let(::normalizeId)
        else -> null
    }

    /** Lowercases and adds the `minecraft:` namespace when missing; `null` for blank ids. */
    fun normalizeId(raw: String): String? {
        val s = raw.trim().lowercase()
        if (s.isEmpty() || s == ":") return null
        return if (':' in s) s else "minecraft:$s"
    }
}
