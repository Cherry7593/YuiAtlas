package org.tsl.yuiatlas.core.extract

/** Positions are strictly increasing (y * 16 + z) * 16 + x. Biomes are 64 quart cells, x fastest. */
data class SurfaceSection(
    val localCx: Int, val localCz: Int, val sectionY: Int,
    val positions: IntArray, val states: List<String>, val lights: ByteArray, val biomes: List<String>,
)

/**
 * Optional floating record of one LOD1..4 cell (VMAP sparse underlay trailer): the representative column is a
 * floating deck whose lowest block is [deckBottom] (its top stays `heights[cell]`), hovering over the real
 * ground / sea surface block at [groundY]. [groundLight] is the packed `(sky << 4) | block` of that block.
 */
data class LodUnderlay(
    val cell: Int, val deckBottom: Int, val groundY: Int,
    val groundState: String, val groundBiome: String, val groundLight: Byte,
)

/**
 * Row-major (z, x) grid. Empty cells: height 0, air, plains, light 0. [underlay] lists floating cells in strictly
 * ascending [LodUnderlay.cell] order; it is empty for grounded terrain, the Nether and the End.
 */
data class LodGrid(
    val heights: IntArray, val states: List<String>, val biomes: List<String>, val lights: ByteArray,
    val underlay: List<LodUnderlay> = emptyList(),
)

/** LOD0 = sections; lods[0] through lods[3] correspond to levels 1 through 4. */
data class SuperChunkData(val scX: Int, val scZ: Int, val sections: List<SurfaceSection>, val lods: List<LodGrid>)

enum class Dimension { OVERWORLD, NETHER, END }
