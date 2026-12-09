package org.tsl.yuiatlas.core.model

import kotlin.math.floor

/** How a tinted quad gets its colour. Biome kinds are resolved by the renderer from the biome + colormap. */
enum class TintKind { NONE, GRASS, FOLIAGE, DRY_FOLIAGE, WATER, CONSTANT }

/** Resolved tint for one quad. [rgb] is `0xRRGGBB`, meaningful only for [TintKind.CONSTANT]. */
data class Tint(val kind: TintKind, val rgb: Int = 0xFFFFFF) {
    companion object {
        @JvmField val NONE = Tint(TintKind.NONE)
        @JvmField val GRASS = Tint(TintKind.GRASS)
        @JvmField val FOLIAGE = Tint(TintKind.FOLIAGE)
        @JvmField val DRY_FOLIAGE = Tint(TintKind.DRY_FOLIAGE)
        @JvmField val WATER = Tint(TintKind.WATER)
        @JvmStatic fun constant(rgb: Int) = Tint(TintKind.CONSTANT, rgb and 0xFFFFFF)
    }
}

/**
 * Vanilla 26.4 `BlockColors.createDefault()` tint sources (list index = model `tintindex`),
 * transcribed from the client jar bytecode. In-world colours are used (e.g. lily pad `0x208030`).
 */
object VanillaTints {
    private sealed interface Source {
        fun resolve(props: (String) -> String?): Tint
    }

    private data class Fixed(val tint: Tint) : Source {
        override fun resolve(props: (String) -> String?) = tint
    }

    private object Redstone : Source {
        override fun resolve(props: (String) -> String?) = Tint.constant(redstoneColor(props("power")?.toIntOrNull() ?: 0))
    }

    private object Stem : Source {
        override fun resolve(props: (String) -> String?): Tint {
            val age = props("age")?.toIntOrNull() ?: 0
            return Tint.constant(((age * 32) shl 16) or ((255 - age * 8) shl 8) or (age * 4))
        }
    }

    private val BLANK = Fixed(Tint.NONE)
    private val GRASS = Fixed(Tint.GRASS)

    private val table: Map<String, List<Source>> = buildMap {
        fun reg(sources: List<Source>, vararg ids: String) = ids.forEach { put("minecraft:$it", sources) }
        reg(listOf(GRASS), "large_fern", "tall_grass") // doubleTallGrass: grass colour sampled at lower half
        reg(listOf(GRASS), "fern", "short_grass", "potted_fern", "bush")
        reg(listOf(GRASS), "grass_block")
        reg(listOf(BLANK, GRASS), "pink_petals", "wildflowers")
        reg(listOf(Fixed(Tint.constant(0x619961))), "spruce_leaves")
        reg(listOf(Fixed(Tint.constant(0x80A755))), "birch_leaves")
        reg(listOf(Fixed(Tint.FOLIAGE)), "oak_leaves", "jungle_leaves", "acacia_leaves", "dark_oak_leaves", "vine", "mangrove_leaves")
        reg(listOf(Fixed(Tint.DRY_FOLIAGE)), "leaf_litter")
        reg(listOf(Fixed(Tint.WATER)), "water_cauldron", "water", "bubble_column")
        reg(listOf(Redstone), "redstone_wire")
        reg(listOf(GRASS), "sugar_cane")
        reg(listOf(Fixed(Tint.constant(0xE0C71C))), "attached_melon_stem", "attached_pumpkin_stem")
        reg(listOf(Stem), "melon_stem", "pumpkin_stem")
        reg(listOf(Fixed(Tint.constant(0x208030))), "lily_pad")
    }

    /** Tint for [tintIndex] on block [blockId]; `NONE` for untinted (`-1`) or unknown index/block. */
    @JvmStatic
    fun resolve(blockId: String, properties: Map<String, String>, tintIndex: Int): Tint {
        if (tintIndex < 0) return Tint.NONE
        val sources = table[blockId] ?: return Tint.NONE
        if (tintIndex >= sources.size) return Tint.NONE
        return sources[tintIndex].resolve { properties[it] }
    }

    @JvmStatic
    fun isTinted(blockId: String): Boolean = blockId in table

    /** `RedstoneWireBlock.COLORS[power]` as `0xRRGGBB`. */
    @JvmStatic
    fun redstoneColor(power: Int): Int {
        val f = power.coerceIn(0, 15) / 15.0f
        val r = f * 0.6f + (if (f > 0f) 0.4f else 0.3f)
        val g = (f * f * 0.7f - 0.5f).coerceIn(0f, 1f)
        val b = (f * f * 0.6f - 0.7f).coerceIn(0f, 1f)
        fun ch(v: Float) = floor(v * 255.0f).toInt().coerceIn(0, 255)
        return (ch(r) shl 16) or (ch(g) shl 8) or ch(b)
    }
}
