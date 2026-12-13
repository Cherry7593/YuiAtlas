package org.tsl.yuiatlas.core.model

import kotlin.math.max
import kotlin.math.min

internal class ResolvedModel(
    val textures: Map<String, TextureSlot.Material>,
    val elements: List<ModelElement>,
    val ambientOcclusion: Boolean,
    val complete: Boolean,
)

/** Geometry and material resolution for a single variant, independent of blockstate selection. */
internal class VanillaFaceBakery(private val texture: (String) -> BakedTexture) {
    fun bake(model: ResolvedModel, vm: VariantModel, blockId: String, props: Map<String, String>): List<BakedQuad> {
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
        return out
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

    private companion object {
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
        fun defaultUv(from: FloatArray, to: FloatArray, d: Direction): FloatArray = when (d) {
            Direction.DOWN -> floatArrayOf(from[0], 16f - to[2], to[0], 16f - from[2])
            Direction.UP -> floatArrayOf(from[0], from[2], to[0], to[2])
            Direction.NORTH -> floatArrayOf(16f - to[0], 16f - to[1], 16f - from[0], 16f - from[1])
            Direction.SOUTH -> floatArrayOf(from[0], 16f - to[1], to[0], 16f - from[1])
            Direction.WEST -> floatArrayOf(from[2], 16f - to[1], to[2], 16f - from[1])
            Direction.EAST -> floatArrayOf(16f - to[2], 16f - to[1], 16f - from[2], 16f - from[1])
        }

        /** Inverse of `BlockMath.getFaceTransformation(rotation, face)` (uvlock), or null when identity. */
        fun uvLockInverse(rotation: Mat3, face: Direction): Mat3? {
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
}
