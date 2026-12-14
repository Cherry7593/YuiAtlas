package org.tsl.yuiatlas.core.overview

import kotlin.math.sqrt

/**
 * Turns an [OverviewGrid] into tile pixels: top-view colour ([OverviewColors]) times a hillshade computed from the
 * height differences at the tile's own scale (light from the north-west, 45° up), like a shaded relief map.
 * Pure and deterministic: the same raster, level and colour table always give the same pixels.
 */
object OverviewImage {
    // v2: reserve 0 for holes and keep all 16 block-light levels above the shader's discard threshold.
    private const val ALPHA_BASE = 140
    private const val ALPHA_SPAN = 115

    /** Light direction (towards the light): from the north-west (−X, −Z), 45° above the horizon. */
    private val LIGHT = doubleArrayOf(-0.5, sqrt(0.5), -0.5)
    private const val MIN_SHADE = 0.74
    private const val MAX_SHADE = 1.12

    /**
     * `0xAARRGGBB` pixels, row-major (z rows, x columns); alpha 0 where nothing is mapped. [level] sets the scale
     * (`4 << level` blocks per pixel); coarse levels exaggerate relief (up to 2×) so mountains still read.
     */
    fun render(g: OverviewGrid, level: Int, colors: OverviewColors, states: List<String>, biomes: List<String>): IntArray {
        val n = g.size
        val out = IntArray(n * n)
        // Small per-render direct-mapped cache. Always compare the full state/biome pair on collisions.
        val keys = LongArray(1024) { -1L }
        val values = IntArray(keys.size)
        val blocksPerPx = (4 shl level).toDouble()
        val exaggeration = (1.0 + level * 0.22).coerceAtMost(2.0)
        val k = exaggeration / (2 * blocksPerPx)
        for (z in 0 until n) for (x in 0 until n) {
            val i = z * n + x
            if (!g.present[i]) continue
            val s = g.states[i]; val b = g.biomes[i]
            val key = (s.toLong() shl 32) or (b.toLong() and 0xffffffffL)
            val slot = (s * 31 + b) and keys.lastIndex
            if (s < 0) continue
            if (keys[slot] != key) {
                val name = states.getOrNull(s)
                values[slot] = if (name == null) -1 else colors.color(name, biomes.getOrNull(b) ?: "") or
                    (if (colors.isWater(name)) WATER_BIT else 0)
                keys[slot] = key
            }
            val rgb = values[slot]
            if (rgb == -1) continue
            val h = g.heights[i]
            fun at(xx: Int, zz: Int): Int {
                if (xx < 0 || zz < 0 || xx >= n || zz >= n) return h
                val j = zz * n + xx
                return if (g.present[j]) g.heights[j] else h
            }
            var shade = 1.0
            if (rgb and WATER_BIT == 0) {
                val dx = (at(x + 1, z) - at(x - 1, z)) * k
                val dz = (at(x, z + 1) - at(x, z - 1)) * k
                val len = sqrt(dx * dx + 1 + dz * dz)
                // normal (−dx, 1, −dz)/len · light, relative to a flat surface
                shade = ((-dx * LIGHT[0] + LIGHT[1] - dz * LIGHT[2]) / len / LIGHT[1]).coerceIn(MIN_SHADE, MAX_SHADE)
            }
            val bl = g.lights[i].toInt() and 0x0f
            val alpha = ALPHA_BASE + (bl * ALPHA_SPAN + 7) / 15
            out[i] = (alpha shl 24) or scale(rgb and 0xffffff, shade)
        }
        return out
    }

    private const val WATER_BIT = 1 shl 24

    private fun scale(rgb: Int, f: Double): Int {
        fun ch(s: Int) = Math.round(((rgb shr s) and 255) * f).toInt().coerceIn(0, 255)
        return (ch(16) shl 16) or (ch(8) shl 8) or ch(0)
    }
}
