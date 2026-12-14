package org.tsl.yuiatlas.core.overview

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.tsl.yuiatlas.core.model.BakedResources
import org.tsl.yuiatlas.core.model.BakedTexture
import org.tsl.yuiatlas.core.model.Direction
import org.tsl.yuiatlas.core.model.FluidKind
import org.tsl.yuiatlas.core.model.RenderTrack
import org.tsl.yuiatlas.core.model.TintKind

/**
 * Top-view colours for the 2D overview, derived once per resource bake (same sources as the web far-field mesher
 * `web/src/mesh/lodn.ts cellStyle`): the texture average of a state's upward quad times its tint, water/lava from the
 * fluid sprites, biome tints from the baked colormaps and the vanilla climate table (port of
 * `web/src/resources/biomes.ts`). Air, invisible and unknown-geometry-free states are empty (transparent).
 */
class OverviewColors private constructor(
    private val states: Map<String, Entry>,
    private val biomes: Map<String, IntArray>,
    private val defaultBiome: IntArray,
) {
    /** [rgb] before tint; [tint] = [TintKind] ordinal; [kind]: 0 surface, 1 water, 2 lava, 3 empty. */
    class Entry(val rgb: Int, val tint: Int, val tintRgb: Int, val kind: Int)

    /** `0xRRGGBB`, or -1 for an empty (transparent) state. Unknown states are mid grey. */
    fun color(state: String, biome: String): Int {
        val e = states[state] ?: return UNKNOWN
        if (e.kind == EMPTY) return -1
        val b = biomes[biomeKey(biome)] ?: defaultBiome
        if (e.kind == WATER) {
            // A faint sky reflection over the biome-tinted sprite, before real-time lighting.
            val water = multiply(e.rgb, b[3])
            fun reflect(shift: Int, sky: Int) = (4 * ((water shr shift) and 255) + sky + 2) / 5
            return (reflect(16, 185) shl 16) or (reflect(8, 223) shl 8) or reflect(0, 255)
        }
        val tint = when (TintKind.entries[e.tint]) {
            TintKind.NONE -> return e.rgb
            TintKind.GRASS -> b[0]
            TintKind.FOLIAGE -> b[1]
            TintKind.DRY_FOLIAGE -> b[2]
            TintKind.WATER -> b[3]
            TintKind.CONSTANT -> e.tintRgb
        }
        return multiply(e.rgb, tint)
    }

    /** True for water surfaces (no hillshade, they are flat anyway). */
    fun isWater(state: String): Boolean = states[state]?.kind == WATER

    fun toJson(): String = JsonObject().apply {
        addProperty("version", 1)
        add("states", JsonObject().also { o ->
            for ((k, e) in states) o.add(k, JsonArray().apply { add(e.rgb); add(e.tint); add(e.tintRgb); add(e.kind) })
        })
        add("biomes", JsonObject().also { o -> for ((k, v) in biomes) o.add(k, JsonArray().apply { v.forEach { add(it) } }) })
        add("default", JsonArray().apply { defaultBiome.forEach { add(it) } })
    }.toString()

    companion object {
        const val WATER = 1
        const val LAVA = 2
        const val EMPTY = 3
        private const val UNKNOWN = 0x808080
        private const val LAVA_RGB = 0xd96415

        fun parse(json: String): OverviewColors {
            val o = JsonParser.parseString(json).asJsonObject
            require(o.get("version").asInt == 1) { "unknown overview colour table" }
            val states = HashMap<String, Entry>()
            for ((k, v) in o.getAsJsonObject("states").entrySet()) {
                val a = v.asJsonArray
                states[k] = Entry(a[0].asInt, a[1].asInt.coerceIn(0, TintKind.entries.size - 1), a[2].asInt, a[3].asInt)
            }
            val biomes = o.getAsJsonObject("biomes").entrySet().associate { (k, v) -> k to v.asJsonArray.map { it.asInt }.toIntArray() }
            val def = o.getAsJsonArray("default").map { it.asInt }.toIntArray()
            require(def.size == 4 && biomes.values.all { it.size == 4 })
            return OverviewColors(states, biomes, def)
        }

        fun from(res: BakedResources): OverviewColors {
            fun avg(id: String?): Int? = id?.let(res.textures::get)?.takeIf { it.present }?.averageArgb
                ?.takeIf { (it ushr 24) != 0 }?.and(0xFFFFFF)
            val water = avg("minecraft:block/water_still") ?: 0xffffff
            val lava = avg("minecraft:block/lava_still") ?: LAVA_RGB
            val states = HashMap<String, Entry>()
            for ((key, b) in res.blocks) {
                val bubble = b.blockId == "minecraft:bubble_column"
                states[key] = when {
                    bubble || (b.track == RenderTrack.AIR && b.fluid == null) -> Entry(0, 0, 0, EMPTY)
                    b.track == RenderTrack.INVISIBLE && b.fluid == null -> Entry(0, 0, 0, EMPTY)
                    b.track == RenderTrack.FLUID || (b.fluid != null && b.track != RenderTrack.CUBE) ->
                        if (b.fluid == FluidKind.LAVA) Entry(lava, 0, 0, LAVA) else Entry(water, 0, 0, WATER)
                    else -> {
                        val q = b.quads.firstOrNull { it.direction == Direction.UP } ?: b.quads.firstOrNull()
                        val rgb = q?.let { avg(it.texture) } ?: UNKNOWN
                        Entry(rgb, q?.tint?.kind?.ordinal ?: 0, q?.tint?.rgb ?: 0xffffff, 0)
                    }
                }
            }
            val maps = BiomeTints.Colormaps(
                res.textures["minecraft:colormap/grass"], res.textures["minecraft:colormap/foliage"],
                res.textures["minecraft:colormap/dry_foliage"],
            )
            val biomes = BiomeTints.CLIMATES.mapValues { (_, c) -> BiomeTints.colors(c, maps) }
            return OverviewColors(states, biomes, BiomeTints.colors(BiomeTints.DEFAULT, maps))
        }

        private fun biomeKey(biome: String): String = biome.removePrefix("minecraft:").takeIf { ':' !in it } ?: ""

        fun multiply(a: Int, b: Int): Int {
            fun ch(s: Int) = Math.round(((a shr s) and 255) * ((b shr s) and 255) / 255.0).toInt()
            return (ch(16) shl 16) or (ch(8) shl 8) or ch(0)
        }
    }
}

/** Vanilla biome climates and colour overrides; port of `web/src/resources/biomes.ts` (keep both in sync). */
internal object BiomeTints {
    class Climate(val temperature: Double, val downfall: Double, val water: Int, val grass: Int? = null,
                  val foliage: Int? = null, val dryFoliage: Int? = null, val grassModifier: Int = 0)

    class Colormaps(val grass: BakedTexture?, val foliage: BakedTexture?, val dryFoliage: BakedTexture?)

    private const val OCEAN = 0x3f76e4
    private const val COLD = 0x3d57d6
    private const val FROZEN = 0x3938c9
    private fun b(t: Double, d: Double, water: Int = OCEAN, grass: Int? = null, foliage: Int? = null, dry: Int? = null, mod: Int = 0) =
        Climate(t, d, water, grass, foliage, dry, mod)
    private fun badlands() = b(2.0, 0.0, grass = 0x90814d, foliage = 0x9e814d)

    val DEFAULT = b(0.8, 0.4)

    val CLIMATES: Map<String, Climate> = mapOf(
        "the_void" to b(0.5, 0.5), "plains" to b(0.8, 0.4), "sunflower_plains" to b(0.8, 0.4),
        "snowy_plains" to b(0.0, 0.5), "ice_spikes" to b(0.0, 0.5), "desert" to b(2.0, 0.0),
        "swamp" to b(0.8, 0.9, 0x617b64, foliage = 0x6a7039, dry = 0x7b5334, mod = 2),
        "mangrove_swamp" to b(0.8, 0.9, 0x3a7a6a, foliage = 0x8db127, dry = 0x7b5334, mod = 2),
        "forest" to b(0.7, 0.8), "flower_forest" to b(0.7, 0.8), "birch_forest" to b(0.6, 0.6),
        "dark_forest" to b(0.7, 0.8, dry = 0x7b5334, mod = 1),
        "pale_garden" to b(0.7, 0.8, 0x76889d, grass = 0x778272, foliage = 0x878d76, dry = 0xa0a69c),
        "old_growth_birch_forest" to b(0.6, 0.6), "old_growth_pine_taiga" to b(0.3, 0.8),
        "old_growth_spruce_taiga" to b(0.25, 0.8), "taiga" to b(0.25, 0.8), "snowy_taiga" to b(-0.5, 0.4, COLD),
        "savanna" to b(2.0, 0.0), "savanna_plateau" to b(2.0, 0.0), "windswept_hills" to b(0.2, 0.3),
        "windswept_gravelly_hills" to b(0.2, 0.3), "windswept_forest" to b(0.2, 0.3), "windswept_savanna" to b(2.0, 0.0),
        "jungle" to b(0.95, 0.9), "sparse_jungle" to b(0.95, 0.8), "bamboo_jungle" to b(0.95, 0.9),
        "badlands" to badlands(), "eroded_badlands" to badlands(), "wooded_badlands" to badlands(),
        "meadow" to b(0.5, 0.8, 0x0e4ecf), "cherry_grove" to b(0.5, 0.8, 0x5db7ef, grass = 0xb6db61, foliage = 0xb6db61),
        "grove" to b(-0.2, 0.8), "snowy_slopes" to b(-0.3, 0.9), "frozen_peaks" to b(-0.7, 0.9), "jagged_peaks" to b(-0.7, 0.9),
        "stony_peaks" to b(1.0, 0.3), "river" to b(0.5, 0.5), "frozen_river" to b(0.0, 0.5, FROZEN),
        "beach" to b(0.8, 0.4), "snowy_beach" to b(0.05, 0.3, COLD), "stony_shore" to b(0.2, 0.3),
        "warm_ocean" to b(0.5, 0.5, 0x43d5ee), "lukewarm_ocean" to b(0.5, 0.5, 0x45adf2),
        "deep_lukewarm_ocean" to b(0.5, 0.5, 0x45adf2), "ocean" to b(0.5, 0.5), "deep_ocean" to b(0.5, 0.5),
        "cold_ocean" to b(0.5, 0.5, COLD), "deep_cold_ocean" to b(0.5, 0.5, COLD), "frozen_ocean" to b(0.0, 0.5, FROZEN),
        "deep_frozen_ocean" to b(0.5, 0.5, FROZEN), "mushroom_fields" to b(0.9, 1.0), "dripstone_caves" to b(0.8, 0.4),
        "lush_caves" to b(0.5, 0.5), "deep_dark" to b(0.8, 0.4), "nether_wastes" to b(2.0, 0.0),
        "soul_sand_valley" to b(2.0, 0.0), "crimson_forest" to b(2.0, 0.0), "warped_forest" to b(2.0, 0.0),
        "basalt_deltas" to b(2.0, 0.0), "the_end" to b(0.5, 0.5), "small_end_islands" to b(0.5, 0.5),
        "end_midlands" to b(0.5, 0.5), "end_highlands" to b(0.5, 0.5), "end_barrens" to b(0.5, 0.5),
    )

    /** Vanilla `ColorMapColorUtil.get`. */
    private fun sample(map: BakedTexture?, temperature: Double, downfall: Double, fallback: Int): Int {
        if (map == null || !map.present) return fallback
        val t = temperature.coerceIn(0.0, 1.0)
        val d = downfall.coerceIn(0.0, 1.0) * t
        val x = Math.floor((1 - t) * 255).toInt()
        val y = Math.floor((1 - d) * 255).toInt()
        val fx = minOf(map.width - 1, x * map.width / 256)
        val fy = minOf(map.height - 1, y * map.height / 256)
        val p = map.argb.getOrNull(fy * map.width + fx) ?: return fallback
        return if (p ushr 24 == 0) fallback else p and 0xFFFFFF
    }

    /** `[grass, foliage, dryFoliage, water]` */
    fun colors(c: Climate, maps: Colormaps): IntArray {
        var grass = c.grass ?: sample(maps.grass, c.temperature, c.downfall, 0x91bd59)
        if (c.grassModifier == 1) grass = (((grass and 0xfefefe) + 0x28340a) shr 1) and 0xffffff
        else if (c.grassModifier == 2) grass = 0x6a7039
        val foliage = c.foliage ?: sample(maps.foliage, c.temperature, c.downfall, 0x77ab2f)
        val dry = c.dryFoliage ?: sample(maps.dryFoliage, c.temperature, c.downfall, 0xa0a069)
        return intArrayOf(grass, foliage, dry, c.water)
    }
}
