package org.tsl.yuiatlas.core.model

import java.io.Closeable
import java.nio.file.Path
import kotlin.math.max
import kotlin.math.min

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

        private val FACE_INFO: Map<Direction, IntArray> = mapOf(
            // per vertex: (x, y, z) extent, 0 = min, 1 = max  (vanilla FaceInfo)
            Direction.DOWN to intArrayOf(0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 1),
            Direction.UP to intArrayOf(0, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0),
            Direction.NORTH to intArrayOf(1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0),
            Direction.SOUTH to intArrayOf(0, 1, 1, 0, 0, 1, 1, 0, 1, 1, 1, 1),
            Direction.WEST to intArrayOf(0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1),
            Direction.EAST to intArrayOf(1, 1, 1, 1, 0, 1, 1, 0, 0, 1, 1, 0),
        )

        /** `BlockMath.VANILLA_UV_TRANSFORM_LOCAL_TO_GLOBAL` (exact quarter turns). */
        private val LOCAL_TO_GLOBAL: Map<Direction, Mat3> = mapOf(
            Direction.SOUTH to Mat3.IDENTITY,
            Direction.EAST to Mat3.quarter(1, 1),
            Direction.WEST to Mat3.quarter(1, -1),
            Direction.NORTH to Mat3.quarter(1, 2),
            Direction.UP to Mat3.quarter(0, -1),
            Direction.DOWN to Mat3.quarter(0, 1),
        )
        private val GLOBAL_TO_LOCAL: Map<Direction, Mat3> = LOCAL_TO_GLOBAL.mapValues { it.value.transposed() }

        /** Vanilla `FaceBakery.defaultFaceUV`. */
        internal fun defaultUv(from: FloatArray, to: FloatArray, d: Direction): FloatArray = when (d) {
            Direction.DOWN -> floatArrayOf(from[0], 16f - to[2], to[0], 16f - from[2])
            Direction.UP -> floatArrayOf(from[0], from[2], to[0], to[2])
            Direction.NORTH -> floatArrayOf(16f - to[0], 16f - to[1], 16f - from[0], 16f - from[1])
            Direction.SOUTH -> floatArrayOf(from[0], 16f - to[1], to[0], 16f - from[1])
            Direction.WEST -> floatArrayOf(from[2], 16f - to[1], to[2], 16f - from[1])
            Direction.EAST -> floatArrayOf(16f - to[2], 16f - to[1], 16f - from[2], 16f - from[1])
        }

        /** Inverse of `BlockMath.getFaceTransformation(rotation, face)` (uvlock), or null when identity. */
        internal fun uvLockInverse(rotation: Mat3, face: Direction): Mat3? {
            if (rotation.isIdentity) return null
            val faceAction = rotation * LOCAL_TO_GLOBAL.getValue(face)
            val n = FloatArray(3)
            faceAction.transform(0f, 0f, 1f, n)
            val newSide = Direction.nearest(n[0], n[1], n[2])
            val faceTransform = GLOBAL_TO_LOCAL.getValue(newSide) * faceAction
            val inverse = faceTransform.transposed()
            return if (inverse.isIdentity) null else inverse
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

    private fun blockState(blockId: String): BlockStateDefinition? = blockStateCache.getOrPut(blockId) {
        val bytes = resources.read(Ids.path(blockId, "blockstates", ".json")) ?: return@getOrPut null
        runCatching { BlockStateParser.parse(String(bytes, Charsets.UTF_8)) }.getOrNull()
    }

    private fun unbaked(modelId: String): UnbakedModel? = unbakedCache.getOrPut(modelId) {
        val bytes = resources.read(Ids.path(modelId, "models", ".json")) ?: return@getOrPut null
        runCatching { ModelParser.parse(modelId, String(bytes, Charsets.UTF_8)) }.getOrNull()
    }

    private class ResolvedModel(
        val textures: Map<String, TextureSlot.Material>,
        val elements: List<ModelElement>,
        val ambientOcclusion: Boolean,
        val complete: Boolean,
    )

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
        // TextureSlots.Resolver: walk root -> leaf; values and references override per slot.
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
        ResolvedModel(
            textures = values,
            elements = chain.firstOrNull { it.elements != null }?.elements.orEmpty(),
            ambientOcclusion = chain.firstNotNullOfOrNull { it.ambientOcclusion } ?: true,
            complete = complete,
        )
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

        val alternatives = ArrayList<WeightedQuads>()
        val primary = ArrayList<BakedQuad>()
        val partList = ArrayList<List<WeightedQuads>>()
        var cube = false
        var opaque = false
        if (def != null) {
            val variant = def.variants.firstOrNull { (req, _) -> req.all { (k, v) -> value(k) == v } }
            if (variant != null) {
                for (vm in variant.second) {
                    val r = bakeVariant(vm, id, effectiveProps)
                    if (!r.second) resolvedOk = false
                    alternatives += WeightedQuads(vm.weight, r.first)
                }
                primary += alternatives.first().quads
                cube = alternatives.all { isCube(it.quads) }
                opaque = alternatives.all { solidDirections(it.quads).size == 6 }
            }
            val parts = if (variant == null) def.multipart.filter { (cond, _) -> cond == null || cond.test(value) } else emptyList()
            if (parts.isNotEmpty()) {
                val covered = java.util.EnumSet.noneOf(Direction::class.java)
                for ((_, models) in parts) {
                    var partSolid: MutableSet<Direction>? = null
                    val weighted = ArrayList<WeightedQuads>()
                    models.forEachIndexed { i, vm ->
                        val r = bakeVariant(vm, id, effectiveProps)
                        if (!r.second) resolvedOk = false
                        weighted += WeightedQuads(vm.weight, r.first)
                        if (i == 0) primary += r.first
                        val s = solidDirections(r.first)
                        partSolid = partSolid?.apply { retainAll(s) } ?: s.toMutableSet()
                    }
                    partSolid?.let { covered += it }
                    partList += weighted
                }
                alternatives += WeightedQuads(1, primary.toList())
                opaque = covered.size == 6
                // Every possible choice must consist solely of full faces and guarantee all six sides.
                val guaranteed = partList.flatMap { choices ->
                    choices.map { alt -> alt.quads.map { it.direction }.toSet() }.reduce(Set<Direction>::intersect)
                }.toSet()
                cube = guaranteed.size == 6 && partList.all { choices -> choices.all { alt ->
                    alt.quads.all { it.isFullFace && it.cullface == it.direction }
                } }
            }
            if (variant == null && def.multipart.isEmpty() && fluidBlock == null) resolvedOk = false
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

    /** Directions covered by a full-boundary SOLID quad with a real (non-missing) sprite. */
    private fun solidDirections(quads: List<BakedQuad>): Set<Direction> {
        val s = java.util.EnumSet.noneOf(Direction::class.java)
        for (q in quads) {
            if (q.layer == RenderLayer.SOLID && q.texture != BakedTexture.MISSING_ID && q.isFullFace &&
                texture(q.texture).present
            ) s += q.direction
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

    /** @return quads and whether the model chain was complete. */
    private fun bakeVariant(vm: VariantModel, blockId: String, props: Map<String, String>): Pair<List<BakedQuad>, Boolean> {
        val model = resolved(vm.model)
        val rotation = Mat3.variant(vm.x, vm.y, vm.z)
        val out = ArrayList<BakedQuad>()
        for (el in model.elements) {
            val from = el.from
            val to = el.to
            var drawX = true; var drawY = true; var drawZ = true
            if (from[0] == to[0]) { drawY = false; drawZ = false }
            if (from[1] == to[1]) { drawX = false; drawZ = false }
            if (from[2] == to[2]) { drawX = false; drawY = false }
            if (!drawX && !drawY && !drawZ) continue
            for ((dir, face) in el.faces) {
                val draw = when (dir.axis) { 0 -> drawX; 1 -> drawY; else -> drawZ }
                if (!draw) continue
                out += bakeQuad(el, dir, face, model, rotation, vm.uvlock, blockId, props)
            }
        }
        return out to model.complete
    }

    private fun bakeQuad(
        el: ModelElement, facing: Direction, face: ModelFace, model: ResolvedModel,
        rotation: Mat3, uvlock: Boolean, blockId: String, props: Map<String, String>,
    ): BakedQuad {
        // Vanilla also uses bare slot names (e.g. heavy_core uses "all").
        val material = model.textures[face.texture.removePrefix("#")] ?: face.texture
            .takeUnless { it.startsWith("#") }?.let { TextureSlot.Material(Ids.normalize(it), false) }
        val spriteId = material?.sprite ?: BakedTexture.MISSING_ID
        val uvs = face.uv ?: defaultUv(el.from, el.to, facing)
        val uvTransform = if (uvlock) uvLockInverse(rotation, facing) else null
        val info = FACE_INFO.getValue(facing)
        val pos = FloatArray(12)
        val uv = FloatArray(8)
        val tmp = FloatArray(3)
        for (i in 0 until 4) {
            var x = (if (info[i * 3] == 1) el.to[0] else el.from[0]) / 16f
            var y = (if (info[i * 3 + 1] == 1) el.to[1] else el.from[1]) / 16f
            var z = (if (info[i * 3 + 2] == 1) el.to[2] else el.from[2]) / 16f
            el.rotation?.let { r ->
                r.matrix.transform(x - r.origin[0], y - r.origin[1], z - r.origin[2], tmp)
                x = tmp[0] + r.origin[0]; y = tmp[1] + r.origin[1]; z = tmp[2] + r.origin[2]
            }
            if (!rotation.isIdentity) {
                rotation.transform(x - 0.5f, y - 0.5f, z - 0.5f, tmp)
                x = tmp[0] + 0.5f; y = tmp[1] + 0.5f; z = tmp[2] + 0.5f
            }
            pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z
            val k = (i + face.rotation) % 4
            val rawU = (if (k == 0 || k == 1) uvs[0] else uvs[2]) / 16f
            val rawV = (if (k == 0 || k == 3) uvs[1] else uvs[3]) / 16f
            if (uvTransform != null) {
                uvTransform.transform(rawU - 0.5f, rawV - 0.5f, 0f, tmp)
                uv[i * 2] = tmp[0] + 0.5f; uv[i * 2 + 1] = tmp[1] + 0.5f
            } else {
                uv[i * 2] = rawU; uv[i * 2 + 1] = rawV
            }
        }
        val finalDir = calculateFacing(pos)
        if (el.rotation == null && finalDir != null) recalculateWinding(pos, uv, finalDir)

        val sprite = texture(spriteId)
        val transparency = if (material?.forceTranslucent == true) Transparency(false, true) else sprite.transparencyOf(
            min(uvs[0], uvs[2]) / 16f, min(uvs[1], uvs[3]) / 16f, max(uvs[0], uvs[2]) / 16f, max(uvs[1], uvs[3]) / 16f,
        )
        return BakedQuad(
            positions = pos,
            uvs = uv,
            texture = if (sprite.present) spriteId else BakedTexture.MISSING_ID,
            direction = finalDir ?: Direction.UP,
            cullface = face.cullface?.let { rotation.rotate(it) },
            tintIndex = face.tintIndex,
            tint = VanillaTints.resolve(blockId, props, face.tintIndex),
            layer = RenderLayer.of(transparency),
            shadeDirectionOverride = el.shadeDirectionOverride,
            lightEmission = el.lightEmission,
            ambientOcclusion = model.ambientOcclusion,
        )
    }

    /** Vanilla `FaceBakery.calculateFacing`: normal of (v1-v0) x (v2-v0). */
    private fun calculateFacing(p: FloatArray): Direction? {
        val ax = p[3] - p[0]; val ay = p[4] - p[1]; val az = p[5] - p[2]
        val bx = p[6] - p[0]; val by = p[7] - p[1]; val bz = p[8] - p[2]
        var nx = ay * bz - az * by
        var ny = az * bx - ax * bz
        var nz = ax * by - ay * bx
        val len = kotlin.math.sqrt(nx * nx + ny * ny + nz * nz)
        nx /= len; ny /= len; nz /= len
        return Direction.closest(nx, ny, nz)
    }

    /** Vanilla `FaceBakery.recalculateWinding` (exact float matching; leaves order untouched if not found). */
    private fun recalculateWinding(p: FloatArray, uv: FloatArray, d: Direction) {
        val mn = floatArrayOf(999f, 999f, 999f)
        val mx = floatArrayOf(-999f, -999f, -999f)
        for (i in 0 until 4) for (a in 0..2) {
            val v = p[i * 3 + a]
            if (v < mn[a]) mn[a] = v
            if (v > mx[a]) mx[a] = v
        }
        val info = FACE_INFO.getValue(d)
        for (vertex in 0 until 4) {
            val tx = if (info[vertex * 3] == 1) mx[0] else mn[0]
            val ty = if (info[vertex * 3 + 1] == 1) mx[1] else mn[1]
            val tz = if (info[vertex * 3 + 2] == 1) mx[2] else mn[2]
            var found = -1
            for (i in vertex until 4) {
                if (p[i * 3] == tx && p[i * 3 + 1] == ty && p[i * 3 + 2] == tz) { found = i; break }
            }
            if (found == -1) return
            if (found != vertex) {
                for (a in 0..2) { val t = p[found * 3 + a]; p[found * 3 + a] = p[vertex * 3 + a]; p[vertex * 3 + a] = t }
                for (a in 0..1) { val t = uv[found * 2 + a]; uv[found * 2 + a] = uv[vertex * 2 + a]; uv[vertex * 2 + a] = t }
            }
        }
    }
}
