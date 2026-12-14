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

    private inner class Decoded(section: ChunkSection?) {
        val palette: List<String> = section?.palette?.takeIf { it.isNotEmpty() } ?: listOf(BlockStates.AIR)
        val flags = IntArray(palette.size) { classify(palette[it]) }
        val indices: ShortArray? = section?.decodeIndices()
        val allAir = indices == null && flags[0] and AIR != 0
        val allOpaque = flags.all { it and OPAQUE != 0 }
        fun index(i: Int) = indices?.get(i)?.toInt() ?: 0
    }

    private fun decoded(sy: Int): Decoded {
        val i = sy - minSec
        return cache[i] ?: Decoded(chunk.section(sy)?.takeIf { it.hasBlocks }).also { cache[i] = it }
    }

    fun sectionAllAir(sy: Int): Boolean = decoded(sy).allAir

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
