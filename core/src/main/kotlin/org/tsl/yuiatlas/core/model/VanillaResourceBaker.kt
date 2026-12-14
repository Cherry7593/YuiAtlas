package org.tsl.yuiatlas.core.model

import java.io.Closeable
import java.nio.file.Path

/**
 * Bakes block states into vanilla-exact quads from a client jar plus optional resource-pack overlays.
 *
 * Ports of the 26.4 client: `BlockStateModelDispatcher` (variants + multipart, `!`/`|`/AND/OR conditions,
 * weighted lists), model parent/texture-slot inheritance (`TextureSlots.Resolver`, `force_translucent`
 * materials), `UnbakedCuboidGeometry` + `FaceBakery` (default UVs, face rotation, element single-axis /
 * Euler rotation with rescale, variant x/y/z rotation, uvlock, cullface rotation, winding recalculation),
 * 26.x `shade_direction_override` / `light_emission`, per-quad render layer from sprite alpha, and
 * `BlockColors` tint sources ([VanillaTints]).
 *
 * Thread-safe (coarse lock). Close to release the underlying jar/zip handles.
 */
class VanillaResourceBaker(private val resources: ResourceSource) : Closeable {
    private val lock = Any()
    private val faces = VanillaFaceBakery(::texture)
    private val blockStateCache = HashMap<String, BlockStateDefinition?>()
    private val unbakedCache = HashMap<String, UnbakedModel?>()
    private val resolvedCache = HashMap<String, ResolvedModel>()
    private val textureCache = HashMap<String, BakedTexture>()
    private val bakedCache = HashMap<String, BakedBlock>()
    private var blockIdList: List<String>? = null

    companion object {
        /** Max multipart property combinations enumerated per block by [statesOf]. */
        const val MAX_MULTIPART_COMBINATIONS = 4096

        /** Check each factor against the remaining budget before multiplying. */
        internal fun canEnumerate(sizes: List<Int>): Boolean {
            var product = 1
            for (size in sizes) {
                if (size < 1 || size > MAX_MULTIPART_COMBINATIONS / product) return false
                product *= size
            }
            return true
        }

        /** Sprites the fluid renderer needs; always included in [BakedResources.textures]. */
        @JvmField
        val FLUID_SPRITES = listOf(
            "minecraft:block/water_still", "minecraft:block/water_flow", "minecraft:block/water_overlay",
            "minecraft:block/lava_still", "minecraft:block/lava_flow",
        )

        /** Biome colormaps (256x256, index by temperature/downfall); always included. */
        @JvmField
        val COLORMAPS = listOf("minecraft:colormap/grass", "minecraft:colormap/foliage", "minecraft:colormap/dry_foliage")

        /**
         * Opens the official client jar with resource packs layered on top.
         * @param resourcePacks zip files or directories containing `assets/`, in apply order: later packs
         *   override earlier ones (LAST wins), and every pack overrides the client jar.
         */
        @JvmStatic
        @JvmOverloads
        fun open(clientJar: Path, resourcePacks: List<Path> = emptyList()): VanillaResourceBaker {
            val layers = ArrayList<ResourceSource>()
            try {
                resourcePacks.asReversed().forEach { layers += ResourceSources.open(it) }
                layers += ResourceSources.open(clientJar)
            } catch (t: Throwable) {
                layers.forEach { runCatching { it.close() } }
                throw t
            }
            return VanillaResourceBaker(LayeredResourceSource(layers))
        }
    }

    // ------------------------------------------------------------------ public API

    /** All block ids that have a blockstate definition in any layer, sorted (`minecraft:stone`, ...). */
    fun blockIds(): List<String> = synchronized(lock) {
        blockIdList ?: run {
            val re = Regex("^assets/([^/]+)/blockstates/(.+)\\.json$")
            resources.list("assets/").mapNotNull { p -> re.find(p)?.let { "${it.groupValues[1]}:${it.groupValues[2]}" } }
                .sorted()
                .also { blockIdList = it }
        }
    }

    /**
     * Canonical states derivable from the blockstate definition: one per `variants` key, plus the cartesian
     * product of multipart-tested property values (capped at [MAX_MULTIPART_COMBINATIONS]; beyond that the
     * default state and single-property variations). Properties not referenced by models are omitted.
     */
    fun statesOf(blockId: String): List<String> = synchronized(lock) {
        val id = BlockStateId.normalizeId(blockId)
        val def = blockState(id) ?: return@synchronized listOf(id)
        val out = LinkedHashSet<String>()
        for ((props, _) in def.variants) out += BlockStateId(id, props).canonical
        if (def.multipart.isNotEmpty()) {
            val d = def.multipartDomain
            val keys = d.keys.toList()
            val values = keys.map { d.getValue(it).toList() }
            if (canEnumerate(values.map { it.size })) {
                val idx = IntArray(keys.size)
                while (true) {
                    out += BlockStateId(id, keys.indices.associate { keys[it] to values[it][idx[it]] }).canonical
                    var k = keys.size - 1
                    while (k >= 0) {
                        idx[k]++
                        if (idx[k] < values[k].size) break
                        idx[k] = 0
                        k--
                    }
                    if (k < 0) break
                }
            } else {
                val base = keys.associateWith { VanillaPropertyDefaults.defaultValue(id, it, d[it]) ?: d.getValue(it).first() }
                out += BlockStateId(id, base).canonical
                for ((i, k) in keys.withIndex()) for (v in values[i]) out += BlockStateId(id, base + (k to v)).canonical
            }
        }
        if (out.isEmpty()) out += id
        out.toList()
    }

    /** Every state of every block ([blockIds] x [statesOf]) — the full client palette. */
    fun allStates(): List<String> = blockIds().flatMap { statesOf(it) }

    /** Bakes one state string (lenient format, see [BlockStateId.parse]). Cached by canonical form. */
    fun bake(state: String): BakedBlock = synchronized(lock) {
        val parsed = BlockStateId.parse(state)
        bakedCache.getOrPut(parsed.canonical) { bakeUncached(parsed) }
    }

    /**
     * Batch entry point (e.g. every palette entry of a region). Duplicate inputs are baked once.
     * The result also carries every referenced sprite, the fluid sprites and the biome colormaps.
     */
    fun bakeStates(states: Iterable<String>): BakedResources = synchronized(lock) {
        val blocks = LinkedHashMap<String, BakedBlock>()
        val unresolved = ArrayList<String>()
        val spriteIds = LinkedHashSet<String>()
        for (s in states) {
            if (s in blocks) continue
            val b = bake(s)
            blocks[s] = b
            if (!b.resolved) unresolved += s
            for (alt in b.alternatives) for (q in alt.quads) spriteIds += q.texture
            for (part in b.parts) for (alt in part) for (q in alt.quads) spriteIds += q.texture
        }
        spriteIds += FLUID_SPRITES
        spriteIds += COLORMAPS
        val textures = LinkedHashMap<String, BakedTexture>()
        for (id in spriteIds) textures[id] = texture(id)
        BakedResources(blocks, textures, unresolved)
    }

    /** [bakeStates] over [allStates]. */
    fun bakeAllStates(): BakedResources = bakeStates(allStates())

    /** Decoded sprite by id (`minecraft:block/stone`); a missing-texture placeholder if absent/corrupt. */
    fun texture(id: String): BakedTexture = synchronized(lock) {
        val n = Ids.normalize(id)
        textureCache.getOrPut(n) {
            if (n == BakedTexture.MISSING_ID) return@getOrPut BakedTexture.missing()
            val path = Ids.path(n, "textures", ".png")
            val png = resources.read(path) ?: return@getOrPut BakedTexture.missing(n)
            BakedTexture.decode(n, png, resources.read("$path.mcmeta")) ?: BakedTexture.missing(n)
        }
    }

    override fun close() = resources.close()

    // ------------------------------------------------------------------ loading

    // getOrPut treats a cached null as absent; many states can share one missing or malformed resource.
    private inline fun <T : Any> MutableMap<String, T?>.loadOnce(id: String, read: () -> T?): T? {
        this[id]?.let { return it }
        if (containsKey(id)) return null
        return read().also { this[id] = it }
    }

    private fun blockState(blockId: String): BlockStateDefinition? = blockStateCache.loadOnce(blockId) {
        val bytes = resources.read(Ids.path(blockId, "blockstates", ".json")) ?: return@loadOnce null
        runCatching { BlockStateParser.parse(String(bytes, Charsets.UTF_8)) }.getOrNull()
    }

    private fun unbaked(modelId: String): UnbakedModel? = unbakedCache.loadOnce(modelId) {
        val bytes = resources.read(Ids.path(modelId, "models", ".json")) ?: return@loadOnce null
        runCatching { ModelParser.parse(modelId, String(bytes, Charsets.UTF_8)) }.getOrNull()
    }

    private fun resolved(modelId: String): ResolvedModel = resolvedCache.getOrPut(modelId) {
        val chain = ArrayList<UnbakedModel>()
        val seen = HashSet<String>()
        var cur: String? = modelId
        var complete = true
        while (cur != null) {
            if (!seen.add(cur)) { complete = false; break }
            val m = unbaked(cur)
            if (m == null) {
                complete = false
                break
            }
            chain += m
            cur = m.parent?.let(Ids::normalize)
        }
        ResolvedModel(
            textures = resolveTextures(chain),
            elements = chain.firstNotNullOfOrNull { it.elements }.orEmpty(),
            ambientOcclusion = chain.firstNotNullOfOrNull { it.ambientOcclusion } ?: true,
            complete = complete,
        )
    }

    /** Apply overrides root to leaf before following references, so child slots can rebind parent aliases. */
    private fun resolveTextures(chain: List<UnbakedModel>): Map<String, TextureSlot.Material> {
        val values = LinkedHashMap<String, TextureSlot.Material>()
        val refs = LinkedHashMap<String, String>()
        for (m in chain.asReversed()) {
            for ((slot, content) in m.textures) {
                when (content) {
                    is TextureSlot.Material -> { refs.remove(slot); values[slot] = content }
                    is TextureSlot.Reference -> { values.remove(slot); refs[slot] = content.target }
                }
            }
        }
        var changed = true
        while (changed && refs.isNotEmpty()) {
            changed = false
            val it = refs.entries.iterator()
            while (it.hasNext()) {
                val (slot, target) = it.next()
                val v = values[target] ?: continue
                values[slot] = v
                it.remove()
                changed = true
            }
        }
        return values
    }

    // ------------------------------------------------------------------ baking

    private fun bakeUncached(state: BlockStateId): BakedBlock {
        val id = state.name
        val canonical = state.canonical
        if (BlockClassifier.isAir(canonical)) {
            return BakedBlock(canonical, id, state.properties, RenderTrack.AIR, emptyList(), listOf(WeightedQuads(1, emptyList())), null, false, null, true)
        }
        val fluidBlock = when (id) {
            "minecraft:water" -> FluidKind.WATER
            "minecraft:lava" -> FluidKind.LAVA
            else -> null
        }
        val def = blockState(id)
        var resolvedOk = def != null
        val value: (String) -> String? = { k ->
            state[k] ?: VanillaPropertyDefaults.defaultValue(id, k, def?.domain?.get(k))
        }
        val effectiveProps = LinkedHashMap(state.properties)
        def?.domain?.keys?.forEach { k -> if (k !in effectiveProps) value(k)?.let { effectiveProps[k] = it } }

        fun bakeChoices(models: List<VariantModel>): List<WeightedQuads> = models.map { vm ->
            val model = resolved(vm.model)
            if (!model.complete) resolvedOk = false
            WeightedQuads(vm.weight, faces.bake(model, vm, id, effectiveProps))
        }

        val alternatives = ArrayList<WeightedQuads>()
        val primary = ArrayList<BakedQuad>()
        val partList = ArrayList<List<WeightedQuads>>()
        var cube = false
        var opaque = false
        if (def != null) {
            val variant = def.variants.firstOrNull { (req, _) -> req.all { (k, v) -> value(k) == v } }
            if (variant != null) {
                alternatives += bakeChoices(variant.second)
                primary += alternatives.first().quads
                cube = alternatives.all { isCube(it.quads) }
                opaque = alternatives.all { solidDirections(it.quads).size == 6 }
            } else {
                for ((condition, models) in def.multipart) {
                    if (condition != null && !condition.test(value)) continue
                    val choices = bakeChoices(models)
                    primary += choices.first().quads
                    partList += choices
                }
                if (partList.isNotEmpty()) {
                    alternatives += WeightedQuads(1, primary.toList())
                    opaque = coversAllSides(partList, ::solidDirections)
                    cube = partList.all { choices -> choices.all { alt ->
                        alt.quads.all { it.isFullFace && it.cullface == it.direction }
                    } } && coversAllSides(partList) { quads -> quads.mapTo(java.util.EnumSet.noneOf(Direction::class.java)) { it.direction } }
                }
                if (def.multipart.isEmpty() && fluidBlock == null) resolvedOk = false
            }
        }
        if (alternatives.isEmpty()) alternatives += WeightedQuads(1, emptyList())
        if (BlockClassifier.isNoOcclusion(id) || fluidBlock != null) opaque = false

        val track = when {
            fluidBlock != null -> RenderTrack.FLUID
            alternatives.all { it.quads.isEmpty() } && partList.all { p -> p.all { it.quads.isEmpty() } } -> RenderTrack.INVISIBLE
            cube -> RenderTrack.CUBE
            else -> RenderTrack.CUSTOM
        }
        val cubeFaces = if (track == RenderTrack.CUBE) {
            Direction.entries.map { d -> primary.filter { it.direction == d } }
        } else null
        val fluid = fluidBlock ?: if (BlockClassifier.hasWater(canonical)) FluidKind.WATER else null
        return BakedBlock(
            state = canonical,
            blockId = id,
            properties = state.properties,
            track = track,
            quads = primary.toList(),
            alternatives = alternatives,
            cubeFaces = cubeFaces,
            opaqueFull = opaque,
            fluid = fluid,
            resolved = resolvedOk,
            parts = partList,
        )
    }

    /** Intersect weighted choices within a part, then union the sides guaranteed by independent parts. */
    private inline fun coversAllSides(
        parts: List<List<WeightedQuads>>,
        directions: (List<BakedQuad>) -> Set<Direction>,
    ): Boolean {
        val covered = java.util.EnumSet.noneOf(Direction::class.java)
        for (choices in parts) {
            val guaranteed = java.util.EnumSet.allOf(Direction::class.java)
            for (choice in choices) guaranteed.retainAll(directions(choice.quads))
            covered.addAll(guaranteed)
        }
        return covered.size == Direction.entries.size
    }

    /** Directions covered by a full-boundary SOLID quad with a real (non-missing) sprite. */
    private fun solidDirections(quads: List<BakedQuad>): Set<Direction> {
        val s = java.util.EnumSet.noneOf(Direction::class.java)
        for (q in quads) {
            // VanillaFaceBakery already substitutes MISSING_ID for every absent sprite.
            if (q.layer == RenderLayer.SOLID && q.texture != BakedTexture.MISSING_ID && q.isFullFace) s += q.direction
        }
        return s
    }

    private fun isCube(quads: List<BakedQuad>): Boolean {
        if (quads.isEmpty()) return false
        val dirs = java.util.EnumSet.noneOf(Direction::class.java)
        for (q in quads) {
            if (!q.isFullFace || q.cullface != q.direction) return false
            dirs += q.direction
        }
        return dirs.size == 6
    }
}
