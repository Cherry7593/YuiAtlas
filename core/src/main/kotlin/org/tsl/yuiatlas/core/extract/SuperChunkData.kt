package org.tsl.yuiatlas.core.extract

/** Positions are strictly increasing (y * 16 + z) * 16 + x. Biomes are 64 quart cells, x fastest. */
data class SurfaceSection(
    val localCx: Int, val localCz: Int, val sectionY: Int,
    val positions: IntArray, val states: List<String>, val lights: ByteArray, val biomes: List<String>,
)

/** Row-major (z, x) grid. Empty cells: height 0, air, plains, light 0. */
data class LodGrid(val heights: IntArray, val states: List<String>, val biomes: List<String>, val lights: ByteArray)

/** LOD0 = sections; lods[0] through lods[3] correspond to levels 1 through 4. */
data class SuperChunkData(val scX: Int, val scZ: Int, val sections: List<SurfaceSection>, val lods: List<LodGrid>)

enum class Dimension { OVERWORLD, NETHER, END }
