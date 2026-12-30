package org.tsl.yuiatlas.core.extract

import org.tsl.yuiatlas.core.extract.SurfaceChunk.Companion.AIR
import org.tsl.yuiatlas.core.extract.SurfaceChunk.Companion.HAS_WATER
import org.tsl.yuiatlas.core.extract.SurfaceChunk.Companion.LAVA
import org.tsl.yuiatlas.core.extract.SurfaceChunk.Companion.OPAQUE
import org.tsl.yuiatlas.core.extract.SurfaceChunk.Companion.WATER

/**
 * Extracts the visible surface shell of one 64×64-block superchunk (4×4 chunks) plus its LOD grids.
 * See [ExtractConfig] for the culling / dimension rules.
 *
 * [extract] expects chunks keyed by absolute chunk coordinates; supply the 1-chunk ring around the
 * superchunk (6×6 chunks) for seamless borders. Instances are stateless and thread-safe.
 */
class SurfaceExtractor(val config: ExtractConfig = ExtractConfig()) {

    fun extract(scX: Int, scZ: Int, chunks: Map<Pair<Int, Int>, ChunkData>): SuperChunkData =
        Job(scX, scZ, chunks).run()

    private inner class Job(val scX: Int, val scZ: Int, chunks: Map<Pair<Int, Int>, ChunkData>) {
        private val classes = HashMap<String, Int>()
        private val views = arrayOfNulls<SurfaceChunk>(RING * RING)
        private val top = IntArray(G * G) { NONE }
        private val missing = BooleanArray(G * G)
        private val minFloor = IntArray(G * G) { NO_FLOOR }
        private val threshold = IntArray(G * G) { NO_FLOOR }

        init {
            val cx0 = scX * SC - 1
            val cz0 = scZ * SC - 1
            for (dz in 0 until RING) for (dx in 0 until RING) {
                chunks[(cx0 + dx) to (cz0 + dz)]?.let { views[dz * RING + dx] = SurfaceChunk(it, config, classes) }
            }
        }

        fun run(): SuperChunkData {
            computeColumns()
            val sections = ArrayList<SurfaceSection>()
            val positions = IntArray(ChunkSection.BLOCKS)
            val lights = ByteArray(ChunkSection.BLOCKS)
            for (lcz in 0 until SC) for (lcx in 0 until SC) emitChunk(lcx, lcz, sections, positions, lights)
            val lods = ExtractConfig.LOD_LEVELS.map { buildLod(it) }
            return SuperChunkData(scX, scZ, sections, lods)
        }

        // ---- column analysis --------------------------------------------------------------------

        private fun view(c: Int): SurfaceChunk? {
            val x = c % G - 1
            val z = c / G - 1
            return views[((z + 16) shr 4) * RING + ((x + 16) shr 4)]
        }

        private fun lx(c: Int) = (c % G - 1 + 16) and 15
        private fun lz(c: Int) = (c / G - 1 + 16) and 15

        private fun computeColumns() {
            val cullDepth = config.dimension == Dimension.OVERWORLD && !config.includeDeepCaves
            val floor = if (cullDepth) IntArray(G * G) { NO_FLOOR } else null
            for (c in top.indices) {
                val v = view(c)
                if (v == null) {
                    missing[c] = true
                    continue
                }
                val lx = lx(c)
                val lz = lz(c)
                val t = columnTop(v, lx, lz)
                top[c] = t
                if (floor != null && t != NONE) floor[c] = opaqueFloor(v, lx, lz, t)
            }
            if (floor != null) computeDepthLimits(floor)
        }

        private fun computeDepthLimits(floor: IntArray) {
            val offsets = intArrayOf(-1, 1, -G, G)
            for (z in 0 until W) for (x in 0 until W) {
                val c = col(x, z)
                var mf = floor[c]
                for (offset in offsets) {
                    val n = c + offset
                    if (!missing[n]) mf = minOf(mf, floor[n])
                }
                minFloor[c] = mf
                threshold[c] = when {
                    mf <= NO_FLOOR -> NO_FLOOR
                    mf >= SUB_SEA_LIT_FLOOR -> mf - config.depthBelowSurface
                    else -> mf - DARK_UNDERGROUND_MARGIN
                }
            }
        }

        private fun columnTop(v: SurfaceChunk, lx: Int, lz: Int): Int {
            if (!v.hasBlocks) return NONE
            var y = if (config.dimension == Dimension.NETHER) minOf(config.ceilingCutY - 1, v.maxY) else v.maxY
            while (y >= v.minY) {
                if (v.sectionAllAir(y shr 4)) {
                    y = (y shr 4 shl 4) - 1; continue
                }
                if (v.flags(lx, y, lz) and AIR == 0) return y
                y--
            }
            return NONE
        }

        /**
         * Finds the top of the real ground/seabed rather than a floating platform, bridge, roof, or
         * high-altitude build (even one thicker than [SOLID_GROUND_THICKNESS], e.g. a large aircraft or
         * floating island at Y=500).
         *
         * A thick solid span (`>= SOLID_GROUND_THICKNESS`) anchors the Overworld cave-culling floor unless
         * an open space lies directly beneath it:
         * - any non-opaque void underneath carrying recorded sky light (`> 0`), or
         * - an above-sea-level void (`gapTop >= SEA_LEVEL`) that either hits water (ocean/lake below a
         *   floating structure) or spans at least [OPEN_SKY_GAP] blocks of open air.
         *
         * Closed mountain caves (`skyLight == 0`, no water, height < [OPEN_SKY_GAP]) and deep underground
         * caverns (`gapTop < SEA_LEVEL`, `skyLight == 0`) stop the scan at the real terrain surface above,
         * keeping mountain and cave storage overhead near zero.
         */
        private fun opaqueFloor(v: SurfaceChunk, lx: Int, lz: Int, top: Int): Int {
            var y = top
            while (y >= v.minY) {
                while (y >= v.minY) {
                    if (v.sectionAllAir(y shr 4)) {
                        y = (y shr 4 shl 4) - 1
                        continue
                    }
                    if (v.flags(lx, y, lz) and OPAQUE != 0) break
                    y--
                }
                if (y < v.minY) return v.minY - 1

                val segTop = y
                y = v.belowOpaqueRun(lx, segTop, lz)
                val run = segTop - y
                if (y < v.minY) return segTop
                val minRun = if (y < SEA_LEVEL) SUB_SEA_GROUND_THICKNESS else SOLID_GROUND_THICKNESS
                if (run < minRun) continue

                val gapTop = y
                var gap = 0
                var hasWater = false
                var hasSky = false
                while (y >= v.minY) {
                    if (v.sectionAllAir(y shr 4)) {
                        val nextY = (y shr 4 shl 4) - 1
                        val lo = maxOf(nextY + 1, v.minY)
                        gap += y - lo + 1
                        if (!hasSky && ((v.recordedSkyLight(lx, y, lz) ?: 0) > 0 || (v.recordedSkyLight(lx, lo, lz) ?: 0) > 0)) {
                            hasSky = true
                        }
                        y = nextY
                        continue
                    }
                    val f = v.flags(lx, y, lz)
                    if (f and OPAQUE != 0) break
                    gap++
                    if (f and WATER != 0 && y <= SEA_LEVEL) hasWater = true
                    if (!hasSky && (v.recordedSkyLight(lx, y, lz) ?: 0) > 0) hasSky = true
                    y--
                }
                if (!isOpenGap(gapTop, gap, hasSky, hasWater)) return segTop
            }
            return v.minY - 1
        }

        private fun isOpenGap(topY: Int, height: Int, sky: Boolean, water: Boolean): Boolean =
            sky || (topY >= SEA_LEVEL && (water || height >= OPEN_SKY_GAP))

        /** Culling view: the per-dimension top cut applies, below-world counts as opaque except in the End. */
        private fun effectiveFlags(c: Int, y: Int): Int {
            if (missing[c]) return if (config.missingChunkIsAir) AIR else OPAQUE
            if (y > top[c]) return AIR
            return view(c)!!.flags(lx(c), y, lz(c))
        }

        // ---- section emission -------------------------------------------------------------------

        private val occupied = IntArray(256)
        private val opaque = IntArray(256)

        private fun emitChunk(
            lcx: Int, lcz: Int, out: MutableList<SurfaceSection>, positions: IntArray, lights: ByteArray,
        ) {
            val center = (lcz + 1) * RING + (lcx + 1)
            val v = views[center] ?: return
            var yLo = Int.MAX_VALUE
            var yHi = NONE
            for (lz in 0 until 16) for (lx in 0 until 16) {
                val c = col(lcx * 16 + lx, lcz * 16 + lz)
                if (top[c] == NONE) continue
                yHi = maxOf(yHi, top[c])
                yLo = minOf(yLo, maxOf(minOf(threshold[c], minFloor[c] - DARK_UNDERGROUND_MARGIN), v.minY))
            }
            if (yHi == NONE) return
            // Extend downward to any lower section with recorded sky light (e.g. deep open-air quarries/ravines).
            val minSy = yLo shr 4
            val skyMinSy = lowestSkySection(lcx, lcz, minSy, v.minY shr 4)
            if (skyMinSy < minSy) yLo = maxOf(skyMinSy shl 4, v.minY)
            for (sy in (yLo shr 4)..(yHi shr 4)) {
                if (v.sectionAllAir(sy)) continue
                v.fillRows(sy, occupied, opaque)
                val states = ArrayList<String>()
                val lastY = minOf(15, yHi - (sy shl 4))
                // A wholly opaque neighbour proves the adjoining face hidden. Otherwise make
                // no assumption about the halo, missing chunks, world floor or ceiling cut.
                fun solid(idx: Int, y: Int) = if (views[idx]?.sectionAllOpaque(y) == true) 0xffff else 0
                val west = solid(center - 1, sy) and 1
                val east = solid(center + 1, sy) and 0x8000
                val north = solid(center - RING, sy)
                val south = solid(center + RING, sy)
                val below = solid(center, sy - 1)
                val above = if (sy < (yHi shr 4)) solid(center, sy + 1) else 0
                for (row in 0 until (lastY + 1) * 16) {
                    val ly = row shr 4
                    val lz = row and 15
                    val y = (sy shl 4) + ly
                    // Six opaque neighbours hide any material. Retest ambiguous borders and
                    // fluids exactly; other survivors have a known non-opaque neighbour.
                    val hidden = ((opaque[row] shl 1) or west) and ((opaque[row] ushr 1) or east) and
                        (if (lz == 0) north else opaque[row - 1]) and (if (lz == 15) south else opaque[row + 1]) and
                        (if (ly == 0) below else opaque[row - 16]) and (if (ly == lastY) above else opaque[row + 16])
                    var candidates = occupied[row] and hidden.inv()
                    val edge = ly == 0 || ly == lastY || lz == 0 || lz == 15
                    while (candidates != 0) {
                        val lx = candidates.countTrailingZeroBits()
                        candidates = candidates and (candidates - 1)
                        val c = col(lcx * 16 + lx, lcz * 16 + lz)
                        val f = v.flags(lx, y, lz)
                        if ((edge || lx == 0 || lx == 15 || f and (WATER or LAVA) != 0) && !exposed(c, y, f)) continue
                        if (y < minFloor[c] - DARK_UNDERGROUND_MARGIN &&
                            !hasRecordedLight(c, y, f, allowBlock = y >= threshold[c])
                        ) continue
                        positions[states.size] = ChunkSection.blockIndex(lx, ly, lz)
                        lights[states.size] = v.light(lx, y, lz)
                        states.add(v.state(lx, y, lz))
                    }
                }
                if (states.isNotEmpty()) {
                    out += SurfaceSection(lcx, lcz, sy, positions.copyOf(states.size), states, lights.copyOf(states.size), biomeGrid(v, sy))
                }
            }
        }

        /** 4×4×4 biome grid of one section, index `(y/4 * 4 + z/4) * 4 + x/4`; exactly [ChunkSection.BIOMES] entries. */
        private fun biomeGrid(v: SurfaceChunk, sy: Int): List<String> {
            val out = ArrayList<String>(ChunkSection.BIOMES)
            for (cy in 0 until 4) for (cz in 0 until 4) for (cx in 0 until 4) {
                out.add(v.biome(cx * 4, (sy shl 4) + cy * 4, cz * 4))
            }
            return out
        }

        /**
         * Opaque cubes hide all faces; water-bearing neighbours hide pure water, not the reverse.
         */
        private fun exposed(c: Int, y: Int, self: Int): Boolean =
            visible(effectiveFlags(c, y + 1), self) || visible(effectiveFlags(c, y - 1), self) ||
                visible(effectiveFlags(c - 1, y), self) || visible(effectiveFlags(c + 1, y), self) ||
                visible(effectiveFlags(c - G, y), self) || visible(effectiveFlags(c + G, y), self)

        private fun visible(neighbour: Int, self: Int): Boolean {
            if (neighbour and OPAQUE != 0) return false
            if (self and WATER != 0 && neighbour and HAS_WATER != 0) return false
            return self and LAVA == 0 || neighbour and LAVA == 0
        }

        /** Lowest section Y (clamped to [floorSy]) with recorded non-zero sky light in this chunk or its 4 neighbours. */
        private fun lowestSkySection(lcx: Int, lcz: Int, curMinSy: Int, floorSy: Int): Int {
            var best = curMinSy
            val cx = lcx + 1
            val cz = lcz + 1
            for (idx in intArrayOf(cz * RING + cx, cz * RING + cx - 1, cz * RING + cx + 1, (cz - 1) * RING + cx, (cz + 1) * RING + cx)) {
                val nb = views[idx] ?: continue
                for (sec in nb.chunk.sections) {
                    if (sec.y > best) break
                    if (sec.skyLight?.hasNonZero == true) {
                        // A block directly below a lit section (sec.y - 1) can see that sky light through its top face.
                        best = minOf(best, maxOf(sec.y - 1, floorSy))
                        break
                    }
                }
            }
            return best
        }

        /** Below the surface margin, only recorded light counts (never the rendering fallback).
         * Block light rescues interiors only within the depth window; sky light has no depth limit. */
        private fun hasRecordedLight(c: Int, y: Int, self: Int, allowBlock: Boolean): Boolean {
            fun lit(c: Int, y: Int): Boolean {
                val v = view(c) ?: return false
                val x = lx(c)
                val z = lz(c)
                return (v.recordedSkyLight(x, y, z) ?: 0) > 0 || (allowBlock && v.blockLight(x, y, z) > 0)
            }
            fun litFace(c: Int, y: Int) = visible(effectiveFlags(c, y), self) && lit(c, y)
            return (self and OPAQUE == 0 && lit(c, y)) || litFace(c, y + 1) || litFace(c, y - 1) ||
                litFace(c - 1, y) || litFace(c + 1, y) || litFace(c - G, y) || litFace(c + G, y)
        }

        // ---- LOD --------------------------------------------------------------------------------

        /** Strict comparison preserves the first column in z-major order on ties. */
        private fun representative(x: Int, z: Int, cell: Int): Int {
            var best = -1
            var height = NONE
            for (dz in 0 until cell) for (dx in 0 until cell) {
                val c = col(x + dx, z + dz)
                if (top[c] > height) {
                    height = top[c]
                    best = c
                }
            }
            return best
        }

        private fun buildLod(level: Int): LodGrid {
            val cell = 1 shl level
            val n = W shr level
            val heights = IntArray(n * n)
            val states = ArrayList<String>(n * n)
            val biomes = ArrayList<String>(n * n)
            val lights = ByteArray(n * n)
            val underlay = ArrayList<LodUnderlay>()
            for (gz in 0 until n) for (gx in 0 until n) {
                val best = representative(gx * cell, gz * cell, cell)
                val i = gz * n + gx
                if (best < 0) {
                    states.add(BlockStates.AIR); biomes.add(BlockStates.DEFAULT_BIOME); continue
                }
                val v = view(best)!!
                val t = top[best]
                val lx = lx(best)
                val lz = lz(best)
                heights[i] = t
                states.add(v.state(lx, t, lz))
                biomes.add(v.biome(lx, t, lz))
                lights[i] = v.light(lx, t, lz)
                val deck = floatDeck(best)
                if (deck != NONE) {
                    val g = groundOf[best]
                    underlay += LodUnderlay(i, deck, g, v.state(lx, g, lz), v.biome(lx, g, lz), v.light(lx, g, lz))
                }
            }
            return LodGrid(heights, states, biomes, lights, underlay)
        }

        private val deckOf = IntArray(G * G) { UNSCANNED }
        private val groundOf = IntArray(G * G)

        /**
         * Lowest block Y of the floating deck in column [c] (top `top[c]`), or [NONE] for a grounded column; the
         * ground / sea surface block beneath is left in [groundOf]. Overworld only; computed lazily (only LOD
         * representative columns are ever asked).
         *
         * Scanning down from `top - 1`, every maximal air run `[lo, hi]` resting on a non-air block `lo - 1 >= minY`
         * is an open floating gap when `hi - lo + 1 >= MIN_FLOAT_GAP` and (it records sky light `> 0`, or
         * `hi >= SEA_LEVEL` and (the block below is water at/below sea level or the run spans `>= OPEN_SKY_GAP`)).
         * The first open gap fixes the deck (`hi + 1`); each further open gap moves the ground down (`lo - 1`), so a
         * thin railway or multi-story machine floor with water or thick blocks above sea level is never mistaken for
         * the ground. The scan stops at a real surface: sea water (`y <= SEA_LEVEL`), or terrain anchored solidly
         * down through `SEA_LEVEL` (and at least [SOLID_GROUND_THICKNESS] blocks thick).
         */
        private fun floatDeck(c: Int): Int {
            if (deckOf[c] != UNSCANNED) return deckOf[c]
            var deck = NONE
            var ground = NONE
            val v = view(c)
            if (config.dimension == Dimension.OVERWORLD && v != null && top[c] != NONE) {
                val lx = lx(c)
                val lz = lz(c)
                var y = top[c] - 1
                while (y >= v.minY) {
                    if (v.sectionAllOpaque(y shr 4)) { y = (y and -16) - 1; continue }
                    if (v.flags(lx, y, lz) and AIR == 0) { y--; continue }
                    val hi = y
                    var sky = false
                    while (y >= v.minY && v.flags(lx, y, lz) and AIR != 0) {
                        if (!sky && (v.recordedSkyLight(lx, y, lz) ?: 0) > 0) sky = true
                        y--
                    }
                    if (y < v.minY) break
                    val gap = hi - y
                    val water = v.flags(lx, y, lz) and WATER != 0 && y <= SEA_LEVEL
                    if (gap >= MIN_FLOAT_GAP && isOpenGap(hi, gap, sky, water)) {
                        if (deck == NONE) deck = hi + 1
                        ground = y
                        if (water || isAnchoredGround(v, lx, y, lz)) break
                    }
                }
            }
            deckOf[c] = deck
            groundOf[c] = ground
            return deck
        }

        /** True when [y] is anchored to real terrain down through [SEA_LEVEL] with at least [SOLID_GROUND_THICKNESS] non-air blocks. */
        private fun isAnchoredGround(v: SurfaceChunk, lx: Int, y: Int, lz: Int): Boolean {
            val target = minOf(y - SOLID_GROUND_THICKNESS + 1, SEA_LEVEL)
            var yy = y
            while (yy >= target && yy >= v.minY) {
                if (v.flags(lx, yy, lz) and AIR != 0) return false
                yy--
            }
            return true
        }

        private fun col(x: Int, z: Int) = (z + 1) * G + (x + 1)
    }

    companion object {
        /** Chunks per superchunk side (matches the `.vmap` v1 layout). */
        const val SC = 4
        /** Blocks per superchunk side. */
        const val W = SC * 16
        private const val G = W + 2
        private const val RING = SC + 2
        private const val DARK_UNDERGROUND_MARGIN = 2
        private const val NONE = Int.MIN_VALUE
        private const val NO_FLOOR = Int.MIN_VALUE / 4
        /** Minimum consecutive opaque blocks required to anchor the Overworld cave-culling floor above sea level. */
        private const val SOLID_GROUND_THICKNESS = 4
        /** Minimum consecutive opaque blocks required to anchor a seabed / underground crust below sea level. */
        private const val SUB_SEA_GROUND_THICKNESS = 3
        /** Above-sea-level air gap that identifies a thick floating build rather than a closed mountain cave. */
        private const val OPEN_SKY_GAP = 32
        /** Minimum open air gap under a LOD representative column for a sparse floating underlay record. */
        private const val MIN_FLOAT_GAP = 6
        private const val UNSCANNED = Int.MAX_VALUE
        /** Vanilla Overworld sea level: closed deep caverns below this stay culled regardless of height. */
        private const val SEA_LEVEL = 62
        /** Minimum floor Y for block-light rescue; cavities buried under deep ocean trenches stay culled. */
        private const val SUB_SEA_LIT_FLOOR = SEA_LEVEL - 16
    }
}
