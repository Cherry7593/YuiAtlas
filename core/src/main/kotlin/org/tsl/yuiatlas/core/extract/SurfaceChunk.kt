package org.tsl.yuiatlas.core.extract

import org.tsl.yuiatlas.core.model.BlockClassifier

/** One job's lazy section decoder. The ring shares a classification cache, never decoded indices. */
internal class SurfaceChunk(
    val chunk: ChunkData,
    private val config: ExtractConfig,
    private val classes: MutableMap<String, Int>,
) {
    private val defaultSky = config.defaultSkyLight
    val hasBlocks = chunk.minBlockSectionY != null
    val minY = (chunk.minBlockSectionY ?: 0) shl 4
    val maxY = ((chunk.maxBlockSectionY ?: -1) + 1 shl 4) - 1
    /** Highest section Y carrying a SkyLight array, or `null` if the chunk has no sky-light data at all. */
    private val maxSkySectionY: Int? = chunk.sections.lastOrNull { it.skyLight != null }?.y
    private val minSec = chunk.minBlockSectionY ?: 0
    private val cache = arrayOfNulls<Decoded>(if (hasBlocks) chunk.maxBlockSectionY!! - minSec + 1 else 0)

    private inner class Decoded(private val section: ChunkSection?) {
        val palette: List<String> = section?.palette?.takeIf { it.isNotEmpty() } ?: listOf(BlockStates.AIR)
        val flags = IntArray(palette.size) { classify(palette[it]) }
        val allAir = section?.isUniform != false && flags[0] and AIR != 0
        val allOpaque = flags.all { it and OPAQUE != 0 }
        // Solid subsurface sections often carry ore indices but never emit a single block.
        private val nibbles = section?.nibbleIndices()
        private var indices: ShortArray? = null
        fun index(i: Int): Int {
            if (nibbles != null) {
                val value = nibbles.nibble(i)
                return if (value < palette.size) value else 0
            }
            if (section == null || section.isUniform) return 0
            val decoded = indices ?: section.decodeIndices()!!.also { indices = it }
            return decoded[i].toInt()
        }
    }

    private fun decoded(sy: Int): Decoded {
        val i = sy - minSec
        return cache[i] ?: Decoded(chunk.section(sy)?.takeIf { it.hasBlocks }).also { cache[i] = it }
    }

    fun sectionAllAir(sy: Int): Boolean = decoded(sy).allAir

    fun sectionAllOpaque(sy: Int): Boolean = sy - minSec in cache.indices && decoded(sy).allOpaque

    /** One bit per X, indexed by local YZ. Never treat a transparent solid as air. */
    fun fillRows(sy: Int, occupied: IntArray, opaque: IntArray) {
        val d = decoded(sy)
        if (d.allOpaque) {
            occupied.fill(0xffff)
            opaque.fill(0xffff)
            return
        }
        for (row in 0 until 256) {
            var blocks = 0
            var solid = 0
            for (x in 0 until 16) {
                val flags = d.flags[d.index(row * 16 + x)]
                if (flags and AIR == 0) blocks = blocks or (1 shl x)
                if (flags and OPAQUE != 0) solid = solid or (1 shl x)
            }
            occupied[row] = blocks
            opaque[row] = solid
        }
    }

    /** First non-solid Y at or below top; the common solid rock section costs one lookup. */
    fun belowOpaqueRun(lx: Int, top: Int, lz: Int): Int {
        var y = top
        while (y >= minY) {
            val section = decoded(y shr 4)
            val bottom = y and -16
            if (!section.allOpaque) {
                while (y >= bottom) {
                    if (section.flags[section.index(ChunkSection.blockIndex(lx, y and 15, lz))] and OPAQUE == 0) return y
                    y--
                }
            }
            y = bottom - 1
        }
        return y
    }

    /** `OPAQUE` below the chunk's lowest block section (world floor), `AIR` above / without data. */
    fun flags(lx: Int, y: Int, lz: Int): Int {
        if (!hasBlocks) return AIR
        if (y < minY) return if (config.dimension == Dimension.END) AIR else OPAQUE
        if (y > maxY) return AIR
        val d = decoded(y shr 4)
        if (d.allOpaque) return OPAQUE
        return d.flags[d.index(ChunkSection.blockIndex(lx, y and 15, lz))]
    }

    fun state(lx: Int, y: Int, lz: Int): String {
        if (!hasBlocks || y < minY || y > maxY) return BlockStates.AIR
        val d = decoded(y shr 4)
        return d.palette[d.index(ChunkSection.blockIndex(lx, y and 15, lz))]
    }

    fun biome(lx: Int, y: Int, lz: Int): String = chunk.biome(lx, y, lz) ?: BlockStates.DEFAULT_BIOME
    fun recordedSkyLight(lx: Int, y: Int, lz: Int): Int? = chunk.skyLight(lx, y, lz)

    /** Packed `(sky << 4) | block` of the voxel itself. */
    fun light(lx: Int, y: Int, lz: Int): Byte =
        ((skyLight(lx, y, lz) shl 4) or blockLight(lx, y, lz)).toByte()

    /**
     * Minecraft / Paper omits the `SkyLight` array for completely dark sections (all zeros).
     * When the chunk has sky-light data in a higher section, a missing array at or below
     * [maxSkySectionY] means `0` (shadow), not `defaultSky` (15).
     */
    private fun skyLight(lx: Int, y: Int, lz: Int): Int {
        chunk.skyLight(lx, y, lz)?.let { return it }
        val hi = maxSkySectionY ?: return defaultSky
        if ((y shr 4) <= hi) return 0
        return if (flags(lx, y, lz) and OPAQUE != 0) 0 else defaultSky
    }
    fun blockLight(lx: Int, y: Int, lz: Int): Int = chunk.blockLight(lx, y, lz)

    private fun classify(state: String): Int = classes.getOrPut(state) {
        when {
            BlockClassifier.isAir(state) -> AIR
            BlockClassifier.isOpaqueFull(state) -> OPAQUE
            state.substringBefore('[') == "minecraft:water" -> WATER or HAS_WATER
            state.substringBefore('[') == "minecraft:lava" -> LAVA
            BlockClassifier.hasWater(state) -> HAS_WATER
            else -> 0
        }
    }

    companion object {
        const val AIR = 1
        const val OPAQUE = 2
        const val WATER = 4
        const val LAVA = 8
        const val HAS_WATER = 16
    }
}
