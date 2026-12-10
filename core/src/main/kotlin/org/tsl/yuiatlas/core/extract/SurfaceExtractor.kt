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
                threshold[c] = if (mf <= NO_FLOOR) NO_FLOOR else mf - config.depthBelowSurface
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
         * Finds the top of the real ground/seabed rather than a thin floating platform, bridge, roof, or
         * hollow building. A column counts as solid ground once at least [SOLID_GROUND_THICKNESS]
         * consecutive opaque blocks lie below it (blocks below `minY` count as opaque in Overworld).
         */
        private fun opaqueFloor(v: ChunkView, lx: Int, lz: Int, top: Int): Int {
            var y = top
            var runTop = NO_FLOOR
            var run = 0
            while (y >= v.minY) {
                if (run == 0 && v.sectionAllAir(y shr 4)) {
                    y = (y shr 4 shl 4) - 1
                    continue
                }
                if (v.flags(lx, y, lz) and OPAQUE != 0) {
                    if (run == 0) runTop = y
                    if (++run >= SOLID_GROUND_THICKNESS) return runTop
                } else {
                    run = 0
                }
                y--
            }
            return if (run > 0) runTop else v.minY - 1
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
                yLo = minOf(yLo, maxOf(threshold[c], v.minY))
            }
            if (yHi == NONE) return
            val positions = IntArray(4096)
            val lights = ByteArray(4096)
            for (sy in (yLo shr 4)..(yHi shr 4)) {
                val states = ArrayList<String>()
                for (ly in 0 until 16) {
                    val y = (sy shl 4) + ly
                    for (lz in 0 until 16) for (lx in 0 until 16) {
                        val c = col(lcx * 16 + lx, lcz * 16 + lz)
                        if (y > top[c] || y < threshold[c]) continue
                        val f = v.flags(lx, y, lz)
                        if (f and AIR != 0) continue
                        if (!exposed(c, y, f)) continue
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
         * A face is visible unless the neighbour is a full opaque cube, or both blocks are the same fluid
         * (water/lava interior faces). Same-id shaped blocks never hide each other.
         */
        private fun exposed(c: Int, y: Int, self: Int): Boolean =
            visible(effectiveFlags(c, y + 1), self) || visible(effectiveFlags(c, y - 1), self) ||
                visible(effectiveFlags(c - 1, y), self) || visible(effectiveFlags(c + 1, y), self) ||
                visible(effectiveFlags(c - G, y), self) || visible(effectiveFlags(c + G, y), self)

        private fun visible(neighbour: Int, self: Int): Boolean {
            if (neighbour and OPAQUE != 0) return false
            return self != neighbour || (self != WATER && self != LAVA)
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
            }
            return LodGrid(heights, states, biomes, lights)
        }

        private fun col(x: Int, z: Int) = (z + 1) * G + (x + 1)

        private fun classify(state: String): Int = classes.getOrPut(state) {
            when {
                BlockClassifier.isAir(state) -> AIR
                BlockClassifier.isOpaqueFull(state) -> OPAQUE
                state.substringBefore('[') == "minecraft:water" -> WATER
                state.substringBefore('[') == "minecraft:lava" -> LAVA
                else -> 0
            }
        }

        // ---- chunk access with lazily decoded sections ------------------------------------------

        private inner class ChunkView(val chunk: ChunkData) {
            val hasBlocks = chunk.minBlockSectionY != null
            val minY = (chunk.minBlockSectionY ?: 0) shl 4
            val maxY = ((chunk.maxBlockSectionY ?: -1) + 1 shl 4) - 1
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
            fun skyLight(lx: Int, y: Int, lz: Int): Int = chunk.skyLight(lx, y, lz) ?: defaultSky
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
        private const val NONE = Int.MIN_VALUE
        private const val NO_FLOOR = Int.MIN_VALUE / 4
        /** Minimum consecutive opaque blocks required to anchor the Overworld cave-culling floor. */
        private const val SOLID_GROUND_THICKNESS = 16
    }
}
