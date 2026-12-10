package org.tsl.yuiatlas.core.extract

/**
 * Surface extraction policy.
 *
 * - **OVERWORLD**: column top = highest non-air block; below the local floor’s two-block margin, exposed faces
 *   need recorded sky light, or block light within [depthBelowSurface]. [includeDeepCaves] disables this rule.
 * - **END**: full 3D. Column top = highest non-air block and no depth rule applies: every exposed block
 *   is kept so floating-island undersides and void-facing sides render.
 * - **NETHER**: only blocks with `y < ceilingCutY` are considered; everything at or above the cut is
 *   treated as air. The column top is the highest non-air block below the cut. Nothing is ever skipped:
 *   a column without a roof keeps its real surface. All exposed terrain below the cut is eligible.
 *
 * A block is emitted when it is non-air and at least one of its 6 neighbours does not hide the face.
 * A neighbour hides it when it is a full opaque cube, when lava touches lava, or when pure water touches a water-bearing neighbour. Non-full shaped blocks (slabs, stairs, fences, ...) never hide a face just because the id
 * matches. Missing neighbour chunks are ignored for the depth minimum; below the lowest stored section
 * counts as opaque except in the End, where island undersides remain visible. The rules only depend on a block's own column and its direct
 * neighbours, so superchunks extracted independently join without seams as long as the 1-chunk ring
 * around the superchunk is supplied.
 *
 * Output: LOD0 is the per-voxel `sections`; `lods` always holds the four fixed levels 1..4
 * (`2^L`-block cells, `(64 >> L)²` row-major (z, x) grids: 32², 16², 8², 4²).
 */
data class ExtractConfig(
    val dimension: Dimension = Dimension.OVERWORLD,
    /** Depth below the local opaque floor at which block-lit interiors are still eligible. */
    val depthBelowSurface: Int = 28,
    /** Keep deep caves: disables the Overworld depth rule. */
    val includeDeepCaves: Boolean = false,
    /** Nether only: blocks at `y >= ceilingCutY` are ignored (vanilla roof is y 123..127). */
    val ceilingCutY: Int = 120,
    /**
     * How columns of chunks absent from the input map are treated for culling. `true` (default) keeps
     * faces facing unloaded / ungenerated chunks, so world borders never show holes.
     */
    val missingChunkIsAir: Boolean = true,
) {
    init {
        require(ceilingCutY in -524288..524288)
        require(depthBelowSurface in 0..4096) { "depthBelowSurface must be in 0..4096" }
    }

    /** Sky light assumed when a section has no SkyLight array (the Nether has no sky light). */
    val defaultSkyLight: Int get() = if (dimension == Dimension.NETHER) 0 else 15

    companion object {
        /** The fixed LOD levels stored in [SuperChunkData.lods]. */
        val LOD_LEVELS: IntRange = 1..4
    }
}
