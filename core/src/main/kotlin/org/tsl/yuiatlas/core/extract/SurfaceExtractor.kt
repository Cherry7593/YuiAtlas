package org.tsl.yuiatlas.core.extract

import org.tsl.yuiatlas.core.model.BlockClassifier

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
        private val views = arrayOfNulls<ChunkView>(RING * RING)
        private val top = IntArray(G * G)
        private val floor = IntArray(G * G)
        private val missing = BooleanArray(G * G)
        private val minFloor = IntArray(G * G) { NO_FLOOR }
        private val threshold = IntArray(G * G)
        private val defaultSky = config.defaultSkyLight

        init {
            val cx0 = scX * SC - 1
            val cz0 = scZ * SC - 1
            for (dz in 0 until RING) for (dx in 0 until RING) {
                chunks[(cx0 + dx) to (cz0 + dz)]?.let { views[dz * RING + dx] = ChunkView(it) }
            }
        }

        fun run(): SuperChunkData {
            computeColumns()
            val sections = ArrayList<SurfaceSection>()
            for (lcz in 0 until SC) for (lcx in 0 until SC) emitChunk(lcx, lcz, sections)
            val lods = ExtractConfig.LOD_LEVELS.map { buildLod(it) }
            return SuperChunkData(scX, scZ, sections, lods)
        }

        // ---- column analysis --------------------------------------------------------------------

        private fun view(c: Int): ChunkView? {
            val x = c % G - 1
            val z = c / G - 1
            return views[((z + 16) shr 4) * RING + ((x + 16) shr 4)]
        }

        private fun lx(c: Int) = (c % G - 1 + 16) and 15
        private fun lz(c: Int) = (c / G - 1 + 16) and 15

        private fun computeColumns() {
            for (c in 0 until G * G) {
                val v = view(c)
                if (v == null) {
                    missing[c] = true; top[c] = NONE; floor[c] = NO_FLOOR; continue
                }
                val lx = lx(c)
                val lz = lz(c)
                val t = columnTop(v, lx, lz)
                top[c] = t
                floor[c] = if (t == NONE) NO_FLOOR else opaqueFloor(v, lx, lz, t)
            }
            val keepAllExposed = config.dimension != Dimension.OVERWORLD || config.includeDeepCaves
            for (z in 0 until W) for (x in 0 until W) {
                val c = (z + 1) * G + (x + 1)
                if (keepAllExposed) {
                    threshold[c] = NO_FLOOR; continue
                }
                var mf = floor[c]
                for (n in intArrayOf(c - 1, c + 1, c - G, c + G)) if (!missing[n]) mf = minOf(mf, floor[n])
                minFloor[c] = mf
                threshold[c] = when {
                    mf <= NO_FLOOR -> NO_FLOOR
                    mf >= SUB_SEA_LIT_FLOOR -> mf - config.depthBelowSurface
                    else -> mf - DARK_UNDERGROUND_MARGIN
                }
            }
        }

        private fun columnTop(v: ChunkView, lx: Int, lz: Int): Int {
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
        private fun opaqueFloor(v: ChunkView, lx: Int, lz: Int, top: Int): Int {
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
                var run = 0
                while (y >= v.minY && v.flags(lx, y, lz) and OPAQUE != 0) {
                    run++
                    y--
                }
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
                val openBeneath = hasSky || (gapTop >= SEA_LEVEL && (hasWater || gap >= OPEN_SKY_GAP))
                if (!openBeneath) return segTop
            }
            return v.minY - 1
        }

        /** Culling view: the per-dimension top cut applies, below-world counts as opaque. */
        private fun effectiveFlags(c: Int, y: Int): Int {
            if (missing[c]) return if (config.missingChunkIsAir) AIR else OPAQUE
            if (y > top[c]) return AIR
            return view(c)!!.flags(lx(c), y, lz(c))
        }

        // ---- section emission -------------------------------------------------------------------

        private fun emitChunk(lcx: Int, lcz: Int, out: MutableList<SurfaceSection>) {
            val v = views[(lcz + 1) * RING + (lcx + 1)] ?: return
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
            val positions = IntArray(4096)
            val lights = ByteArray(4096)
            for (sy in (yLo shr 4)..(yHi shr 4)) {
                val states = ArrayList<String>()
                for (ly in 0 until 16) {
                    val y = (sy shl 4) + ly
                    for (lz in 0 until 16) for (lx in 0 until 16) {
                        val c = col(lcx * 16 + lx, lcz * 16 + lz)
                        if (y > top[c]) continue
                        val f = v.flags(lx, y, lz)
                        if (f and AIR != 0) continue
                        if (!exposed(c, y, f)) continue
                        if (y < minFloor[c] - DARK_UNDERGROUND_MARGIN &&
                            !hasRecordedLight(c, y, f, allowBlock = y >= threshold[c])
                        ) continue
                        positions[states.size] = ChunkSection.blockIndex(lx, ly, lz)
                        lights[states.size] = light(c, y)
                        states.add(v.state(lx, y, lz))
                    }
                }
                if (states.isNotEmpty()) {
                    out += SurfaceSection(lcx, lcz, sy, positions.copyOf(states.size), states, lights.copyOf(states.size), biomeGrid(v, sy))
                }
            }
        }

        /** 4×4×4 biome grid of one section, index `(y/4 * 4 + z/4) * 4 + x/4`; exactly [ChunkSection.BIOMES] entries. */
        private fun biomeGrid(v: ChunkView, sy: Int): List<String> {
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

        /** Packed `(sky << 4) | block` of the voxel itself. */
        private fun light(c: Int, y: Int): Byte {
            val v = view(c)!!
            return ((v.skyLight(lx(c), y, lz(c)) shl 4) or v.blockLight(lx(c), y, lz(c))).toByte()
        }

        // ---- LOD --------------------------------------------------------------------------------

        private fun buildLod(level: Int): LodGrid {
            val cell = 1 shl level
            val n = W shr level
            val heights = IntArray(n * n)
            val states = ArrayList<String>(n * n)
            val biomes = ArrayList<String>(n * n)
            val lights = ByteArray(n * n)
            val underlay = ArrayList<LodUnderlay>()
            for (gz in 0 until n) for (gx in 0 until n) {
                var best = -1
                for (dz in 0 until cell) for (dx in 0 until cell) {
                    val c = col(gx * cell + dx, gz * cell + dz)
                    if (top[c] != NONE && (best < 0 || top[c] > top[best])) best = c
                }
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
                lights[i] = light(best, t)
                if (floatDeck(best) != NONE) {
                    val g = groundOf[best]
                    underlay += LodUnderlay(i, deckOf[best], g, v.state(lx, g, lz), v.biome(lx, g, lz), light(best, g))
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
                    if (gap >= MIN_FLOAT_GAP && (sky || (hi >= SEA_LEVEL && (water || gap >= OPEN_SKY_GAP)))) {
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
        private fun isAnchoredGround(v: ChunkView, lx: Int, y: Int, lz: Int): Boolean {
            val target = minOf(y - SOLID_GROUND_THICKNESS + 1, SEA_LEVEL)
            var yy = y
            while (yy >= target && yy >= v.minY) {
                if (v.flags(lx, yy, lz) and AIR != 0) return false
                yy--
            }
            return true
        }

        private fun col(x: Int, z: Int) = (z + 1) * G + (x + 1)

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

        // ---- chunk access with lazily decoded sections ------------------------------------------

        private inner class ChunkView(val chunk: ChunkData) {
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
                fun index(i: Int) = indices?.get(i)?.toInt() ?: 0
            }

            private fun decoded(sy: Int): Decoded {
                val i = sy - minSec
                return cache[i] ?: Decoded(chunk.section(sy)?.takeIf { it.hasBlocks }).also { cache[i] = it }
            }

            fun sectionAllAir(sy: Int): Boolean = decoded(sy).allAir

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

            /**
             * Minecraft / Paper omits the `SkyLight` array for completely dark sections (all zeros).
             * When the chunk has sky-light data in a higher section, a missing array at or below
             * [maxSkySectionY] means `0` (shadow), not `defaultSky` (15).
             */
            fun skyLight(lx: Int, y: Int, lz: Int): Int {
                chunk.skyLight(lx, y, lz)?.let { return it }
                val hi = maxSkySectionY ?: return defaultSky
                if ((y shr 4) <= hi) return 0
                return if (flags(lx, y, lz) and OPAQUE != 0) 0 else defaultSky
            }
            fun blockLight(lx: Int, y: Int, lz: Int): Int = chunk.blockLight(lx, y, lz)
        }
    }

    companion object {
        /** Chunks per superchunk side (matches the `.vmap` v1 layout). */
        const val SC = 4
        /** Blocks per superchunk side. */
        const val W = SC * 16
        private const val G = W + 2
        private const val RING = SC + 2
        private const val AIR = 1
        private const val OPAQUE = 2
        private const val WATER = 4
        private const val LAVA = 8
        private const val HAS_WATER = 16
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
