package org.tsl.yuiatlas.core.model

/**
 * Mesh track for a block state.
 * - [AIR]: nothing (air / cave_air / void_air / bubble_column).
 * - [CUBE]: every quad is a full unit-cube face with a matching cullface and all 6 directions are covered
 *   -> greedy-meshable; see [BakedBlock.cubeFaces] (one or more layers per face, e.g. grass overlay).
 * - [CUSTOM]: arbitrary model quads (stairs, plants, fences, rotated elements ...).
 * - [FLUID]: `water` / `lava`, drawn by the fluid renderer (no model quads); see [BakedBlock.fluid].
 * - [INVISIBLE]: non-air but no model geometry (block-entity rendered: chests, signs*, banners, heads,
 *   shulker boxes; or barrier / light / structure_void / missing definitions).
 */
enum class RenderTrack { AIR, CUBE, CUSTOM, FLUID, INVISIBLE }

enum class FluidKind { WATER, LAVA }

/**
 * One baked quad, equivalent to vanilla `FaceBakery.bakeQuad` output.
 *
 * - [positions]: 4 vertices x (x, y, z) in block-local units (0..1 for a full block; may exceed).
 * - [uvs]: 4 vertices x (u, v) in sprite-local frame space 0..1 (u right, v down), after face rotation
 *   and uvlock. Map into an atlas with `atlasU = u0 + u * (u1 - u0)`.
 * - Vertex order follows vanilla (`FaceInfo`, counter-clockwise seen from outside; rewound when unrotated).
 */
class BakedQuad(
    val positions: FloatArray,
    val uvs: FloatArray,
    /** Sprite id, e.g. `minecraft:block/stone`; [BakedTexture.MISSING_ID] when unresolved. */
    val texture: String,
    /** Facing computed from the vertex normal (vanilla `calculateFacing`). */
    val direction: Direction,
    /** Rotated cullface; skip the quad when the neighbour in this direction is opaque full. */
    val cullface: Direction?,
    val tintIndex: Int,
    val tint: Tint,
    /** Layer from sprite alpha within the UV rect (`force_translucent` -> TRANSLUCENT). */
    val layer: RenderLayer,
    /** 26.x `shade_direction_override` (direction used for directional shading instead of [direction]). */
    val shadeDirectionOverride: Direction?,
    /** 26.x element `light_emission` 0..15 (emissive quads). */
    val lightEmission: Int,
    /** Model `ambientocclusion` flag (default true). */
    val ambientOcclusion: Boolean,
) {
    val shadeDirection: Direction get() = shadeDirectionOverride ?: direction

    /** True if the quad lies on the block boundary for [direction] and covers the whole unit square. */
    val isFullFace: Boolean by lazy { fullFace(this) }

    private companion object {
        const val EPS = 1e-4f

        fun fullFace(q: BakedQuad): Boolean {
            val d = q.direction
            val plane = if (d.positive) 1f else 0f
            var minA = Float.MAX_VALUE; var maxA = -Float.MAX_VALUE
            var minB = Float.MAX_VALUE; var maxB = -Float.MAX_VALUE
            val a = (d.axis + 1) % 3
            val b = (d.axis + 2) % 3
            for (i in 0 until 4) {
                if (kotlin.math.abs(q.positions[i * 3 + d.axis] - plane) > EPS) return false
                val va = q.positions[i * 3 + a]; val vb = q.positions[i * 3 + b]
                if (va < minA) minA = va; if (va > maxA) maxA = va
                if (vb < minB) minB = vb; if (vb > maxB) maxB = vb
            }
            // A full face must be an axis-aligned rectangle covering [0,1]^2: every vertex at a corner.
            for (i in 0 until 4) {
                val va = q.positions[i * 3 + a]; val vb = q.positions[i * 3 + b]
                val cornerA = kotlin.math.abs(va) <= EPS || kotlin.math.abs(va - 1f) <= EPS
                val cornerB = kotlin.math.abs(vb) <= EPS || kotlin.math.abs(vb - 1f) <= EPS
                if (!cornerA || !cornerB) return false
            }
            return minA <= EPS && maxA >= 1f - EPS && minB <= EPS && maxB >= 1f - EPS
        }
    }
}

/** One weighted random choice of a `variants` entry (vanilla picks by position hash). */
class WeightedQuads(val weight: Int, val quads: List<BakedQuad>)

class BakedBlock(
    /** Canonical state string (`namespace:path[k=v,...]`, keys sorted). */
    val state: String,
    val blockId: String,
    val properties: Map<String, String>,
    val track: RenderTrack,
    /** Primary geometry: first weighted entry of the matched variant, or union of first entries of all matching multipart parts. */
    val quads: List<BakedQuad>,
    /** All weighted variant choices (index 0 == [quads]); a single entry for multipart / non-random blocks. */
    val alternatives: List<WeightedQuads>,
    /** For [RenderTrack.CUBE]: quads per face indexed by [Direction.ordinal], base layer first; otherwise null. */
    val cubeFaces: List<List<BakedQuad>>?,
    /** Occludes neighbours: 6 full SOLID faces in every alternative, and not a vanilla `noOcclusion` block. */
    val opaqueFull: Boolean,
    /** Fluid drawn in this cell: water/lava blocks, `waterlogged=true`, seagrass/kelp. */
    val fluid: FluidKind?,
    /** False when the blockstate file or a referenced model was missing (quads may be partial/empty). */
    val resolved: Boolean,
    /**
     * Multipart only: one entry per matching part, each holding that part's weighted variant choices
     * (index 0 of each == the part's contribution to [quads]). Empty for plain `variants` blocks.
     */
    val parts: List<List<WeightedQuads>> = emptyList(),
)

/** Batch bake result. [blocks] is keyed by the caller's ORIGINAL input string. */
class BakedResources(
    val blocks: Map<String, BakedBlock>,
    /** Every sprite referenced by [blocks] + fluid sprites + biome colormaps, keyed by sprite id. */
    val textures: Map<String, BakedTexture>,
    /** Input states whose blockstate/model could not be fully resolved (still present in [blocks]). */
    val unresolved: List<String>,
)
