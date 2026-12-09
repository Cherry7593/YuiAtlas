package org.tsl.yuiatlas.core.model

/**
 * Coarse static render class of a block state (see [BlockClassifier.classify]).
 * - [AIR]: nothing is drawn.
 * - [OPAQUE_FULL]: occludes all neighbours (vanilla table).
 * - [TRANSLUCENT]: alpha-blended (water, ice, stained glass, tinted glass, nether portal, honey, slime).
 * - [CUTOUT]: every other non-air block (glass, leaves, rails, plants, slabs, stairs, ...); alpha-tested, never occludes.
 */
enum class BlockClass { AIR, OPAQUE_FULL, TRANSLUCENT, CUTOUT }

/**
 * Static, resource-pack-independent block classification for surface extraction and LOD.
 *
 * - [isAir]: `air`, `cave_air`, `void_air` and `bubble_column` (treated as air by project rule).
 * - [isOpaqueFull]: vanilla 26.4 table (`opaque_full_blocks.txt`) generated from the official client jar:
 *   every face covered by a full, un-rotated, fully opaque (SOLID layer) quad, minus `noOcclusion` blocks.
 *   `packed_ice` / `blue_ice` are opaque; `ice`, glass, leaves, slabs (non-double) etc. are not.
 *
 * Unknown (modded) blocks are never opaque. Inputs are lenient (`stone`, `minecraft:stone[...]`); missing
 * properties fall back to [VanillaPropertyDefaults]. Classification is stateless after loading the tables.
 */
object BlockClassifier {
    private val AIR_IDS = setOf("minecraft:air", "minecraft:cave_air", "minecraft:void_air", "minecraft:bubble_column")

    /** Blocks rendered by the fluid renderer rather than block models. */
    private val FLUID_IDS = setOf("minecraft:water", "minecraft:lava")

    /** Blocks whose fluid state is always water (rendered with a water surface). */
    private val ALWAYS_WATERLOGGED = setOf(
        "minecraft:seagrass", "minecraft:tall_seagrass", "minecraft:kelp", "minecraft:kelp_plant",
    )

    /** block id -> list of required property subsets; empty list = every state is opaque. */
    private val opaqueTable: Map<String, List<Map<String, String>>> by lazy { loadOpaqueTable() }
    private val noOcclusion: Set<String> by lazy { loadLines("no_occlusion_blocks.txt").map { "minecraft:$it" }.toSet() }

    private val TRANSLUCENT_IDS = setOf(
        "minecraft:water", "minecraft:ice", "minecraft:frosted_ice", "minecraft:tinted_glass",
        "minecraft:nether_portal", "minecraft:honey_block", "minecraft:slime_block",
    )

    @JvmStatic
    fun isAir(state: String): Boolean = BlockStateId.blockIdOf(state) in AIR_IDS

    @JvmStatic
    fun isOpaqueFull(state: String): Boolean = computeOpaque(BlockStateId.parse(state))

    /** Direct air / opaque-full / translucent / cutout split; precedence in that order. */
    @JvmStatic
    fun classify(state: String): BlockClass = when {
        isAir(state) -> BlockClass.AIR
        isOpaqueFull(state) -> BlockClass.OPAQUE_FULL
        isTranslucent(state) -> BlockClass.TRANSLUCENT
        else -> BlockClass.CUTOUT
    }

    /** Alpha-blended blocks by id: water, ice (not packed/blue), any `*stained_glass[_pane]`, tinted glass, portal, honey, slime. */
    @JvmStatic
    fun isTranslucent(state: String): Boolean {
        val id = BlockStateId.blockIdOf(state)
        return id in TRANSLUCENT_IDS || id.endsWith("_stained_glass") || id.endsWith("_stained_glass_pane")
    }

    /** True for [BlockClass.CUTOUT]. */
    @JvmStatic
    fun isCutout(state: String): Boolean = classify(state) == BlockClass.CUTOUT

    /** `minecraft:water` / `minecraft:lava` (fluid renderer, no block model geometry). */
    @JvmStatic
    fun isFluidBlock(state: String): Boolean = BlockStateId.blockIdOf(state) in FLUID_IDS

    /** True when the state also renders a water surface: `waterlogged=true`, seagrass, kelp, water itself. */
    @JvmStatic
    fun hasWater(state: String): Boolean {
        val id = BlockStateId.parse(state)
        return id.name == "minecraft:water" || id.name in ALWAYS_WATERLOGGED || (id["waterlogged"] ?: VanillaPropertyDefaults.defaultValue(id.name, "waterlogged", null)) == "true"
    }

    /** Vanilla blocks registered with `noOcclusion()` (never occlude neighbours even if geometry is a full cube). */
    @JvmStatic
    fun isNoOcclusion(blockId: String): Boolean = BlockStateId.normalizeId(blockId) in noOcclusion

    private fun computeOpaque(state: BlockStateId): Boolean {
        val conditions = opaqueTable[state.name] ?: return false
        if (conditions.isEmpty()) return true
        return conditions.any { cond ->
            cond.all { (k, v) -> (state[k] ?: VanillaPropertyDefaults.defaultValue(state.name, k, null)) == v }
        }
    }

    private fun loadOpaqueTable(): Map<String, List<Map<String, String>>> {
        val out = LinkedHashMap<String, MutableList<Map<String, String>>>()
        val all = HashSet<String>()
        for (line in loadLines("opaque_full_blocks.txt")) {
            val parsed = BlockStateId.parse(line)
            if (parsed.properties.isEmpty()) {
                all += parsed.name
                out[parsed.name] = mutableListOf()
            } else if (parsed.name !in all) {
                out.getOrPut(parsed.name) { mutableListOf() }.add(parsed.properties)
            }
        }
        return out
    }

    private fun loadLines(file: String): List<String> {
        val stream = BlockClassifier::class.java.getResourceAsStream("/org/tsl/yuiatlas/core/model/$file")
            ?: error("missing classifier resource $file")
        return stream.bufferedReader(Charsets.UTF_8).use { r ->
            r.readLines().map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("#") }
        }
    }
}
