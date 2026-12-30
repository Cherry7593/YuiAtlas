package org.tsl.yuiatlas.core.extract

/** Canonical state strings used when data is absent. */
object BlockStates {
    const val AIR = "minecraft:air"
    const val DEFAULT_BIOME = "minecraft:plains"
}

/**
 * One 16×16×16 section. Block index is `(y * 16 + z) * 16 + x`; biome index (4×4×4 cells) is
 * `(y/4 * 4 + z/4) * 4 + x/4`. Indices are kept packed; out-of-range palette references fall back to
 * entry 0 instead of throwing.
 */
class ChunkSection(
    val y: Int,
    /** Canonical block states, e.g. `minecraft:oak_log[axis=y]`. Empty means "no block data" (air). */
    val palette: List<String>,
    private val blockIndices: PackedIndices?,
    val biomePalette: List<String> = emptyList(),
    private val biomeIndices: PackedIndices? = null,
    /** `null` when the section carries no BlockLight. */
    val blockLight: NibbleArray? = null,
    /** `null` when the section carries no SkyLight (caller decides the default). */
    val skyLight: NibbleArray? = null,
) {
    init { require(y in Short.MIN_VALUE..Short.MAX_VALUE && palette.size <= BLOCKS && biomePalette.size <= BIOMES) }

    val hasBlocks: Boolean get() = palette.isNotEmpty()

    /** True when every block resolves to the same palette entry (no packed data). */
    val isUniform: Boolean get() = blockIndices == null || palette.size <= 1

    fun paletteIndex(index: Int): Int {
        val p = blockIndices ?: return 0
        val v = p[index]
        return if (v in palette.indices) v else 0
    }

    fun blockState(lx: Int, ly: Int, lz: Int): String {
        if (palette.isEmpty()) return BlockStates.AIR
        return palette[paletteIndex(blockIndex(lx, ly, lz))]
    }

    /** The common four-bit layout can be read in place, with no division or cross-word cases. */
    internal fun nibbleIndices() = blockIndices?.takeIf { it.bits == 4 && it.size == BLOCKS }

    /** Expanded palette indices, or `null` for uniform sections. */
    fun decodeIndices(): ShortArray? {
        val p = blockIndices ?: return null
        if (palette.size <= 1) return null
        return p.decodeSection(palette.size)
    }

    fun biome(lx: Int, ly: Int, lz: Int): String? {
        if (biomePalette.isEmpty()) return null
        val p = biomeIndices ?: return biomePalette[0]
        val v = p[((ly shr 2) * 4 + (lz shr 2)) * 4 + (lx shr 2)]
        return biomePalette[if (v in biomePalette.indices) v else 0]
    }

    companion object {
        const val BLOCKS = 4096
        const val BIOMES = 64
        fun blockIndex(lx: Int, ly: Int, lz: Int): Int = (ly * 16 + lz) * 16 + lx

        /** Builds a section from a full block lookup (tests / synthetic data). */
        fun of(
            y: Int,
            biome: String? = null,
            blockLight: NibbleArray? = null,
            skyLight: NibbleArray? = null,
            state: (lx: Int, ly: Int, lz: Int) -> String,
        ): ChunkSection {
            val palette = LinkedHashMap<String, Int>()
            val values = IntArray(BLOCKS)
            for (ly in 0 until 16) for (lz in 0 until 16) for (lx in 0 until 16) {
                val s = state(lx, ly, lz)
                values[blockIndex(lx, ly, lz)] = palette.getOrPut(s) { palette.size }
            }
            val list = palette.keys.toList()
            val indices = if (list.size > 1) {
                val bits = PackedIndices.bitsFor(list.size, 4)
                PackedIndices.of(BLOCKS, list.size, 4, PackedIndices.pack(values, bits))
            } else null
            return ChunkSection(y, list, indices, listOfNotNull(biome), null, blockLight, skyLight)
        }
    }
}

/**
 * Parsed chunk column. Coordinates are absolute chunk coordinates; block accessors take local
 * x/z (0..15) and absolute world y.
 */
class ChunkData(
    val x: Int,
    val z: Int,
    sections: List<ChunkSection>,
    val dataVersion: Int = 0,
    val status: String? = null,
) {
    /** Sections sorted by Y; duplicates keep the last occurrence. */
    val sections: List<ChunkSection> = sections.associateBy { it.y }.values.sortedBy { it.y }

    private val minY: Int = this.sections.firstOrNull()?.y ?: 0
    private val bySection: Array<ChunkSection?> = run {
        if (this.sections.isEmpty()) emptyArray()
        else arrayOfNulls<ChunkSection>(this.sections.last().y - minY + 1).also { a ->
            for (s in this.sections) a[s.y - minY] = s
        }
    }

    /** Lowest / highest section Y that carries block data, or `null` when the chunk has none. */
    val minBlockSectionY: Int? = this.sections.firstOrNull { it.hasBlocks }?.y
    val maxBlockSectionY: Int? = this.sections.lastOrNull { it.hasBlocks }?.y

    fun section(sectionY: Int): ChunkSection? {
        val i = sectionY - minY
        return if (i in bySection.indices) bySection[i] else null
    }

    fun blockState(lx: Int, y: Int, lz: Int): String =
        section(y shr 4)?.blockState(lx, y and 15, lz) ?: BlockStates.AIR

    /** Biome at a position; y outside stored sections clamps to the nearest section with biomes. */
    fun biome(lx: Int, y: Int, lz: Int): String? {
        val sy = y shr 4
        section(sy)?.biome(lx, y and 15, lz)?.let { return it }
        var nearest: ChunkSection? = null
        var distance = Int.MAX_VALUE
        for (s in sections) {
            if (s.biomePalette.isEmpty()) continue
            val d = kotlin.math.abs(s.y - sy)
            if (d >= distance) break // Sorted by Y; the lower section wins ties.
            nearest = s
            distance = d
        }
        nearest ?: return null
        val ly = if (nearest.y < sy) 15 else 0
        return nearest.biome(lx, ly, lz)
    }

    fun blockLight(lx: Int, y: Int, lz: Int): Int =
        section(y shr 4)?.blockLight?.get(ChunkSection.blockIndex(lx, y and 15, lz)) ?: 0

    /** Sky light, or `null` when the section has no SkyLight array (dimension-dependent default). */
    fun skyLight(lx: Int, y: Int, lz: Int): Int? =
        section(y shr 4)?.skyLight?.get(ChunkSection.blockIndex(lx, y and 15, lz))

    /** Distinct palette states across all sections, in first-seen order. */
    fun states(): Sequence<String> = sections.asSequence().flatMap { it.palette.asSequence() }.distinct()

    override fun toString() = "ChunkData(x=$x, z=$z, sections=${sections.size}, status=$status)"
}
