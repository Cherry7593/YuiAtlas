package org.tsl.yuiatlas.core.model

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.util.Base64
import javax.imageio.ImageIO
import java.awt.image.BufferedImage

/**
 * Compact JSON form of [BakedResources] for the web renderer / on-disk cache.
 *
 * ```
 * { "format": "yuiatlas-baked-v1",
 *   "pngs":     [ base64 PNG, ... ]                       // de-duplicated by byte content
 *   "textures": { id: { "png": idx, "w", "h", "present", "anim"?: {"order","times","interp"} } },
 *   "quads":    [ [ p0..p11, u0..u7, texture, dir, cull|-1, tintIndex, tintKind, tintRgb, layer, shade|-1, light, ao ], ... ],
 *   "blocks":   { inputState: { "state", "t": track, "o"?: 1, "fl"?: fluid, "u"?: 0, "a"?: [[weight,[quadIdx..]]..],
 *                               "m"?: [ [[weight,[quadIdx..]]..] per multipart part ] } } }
 * ```
 * Quads are interned once in `quads` (identical quads across states share an index); no pixel arrays are
 * written, and the derived [BakedBlock.quads] / [BakedBlock.cubeFaces] are not repeated (multipart blocks
 * carry only `m`; their primary geometry is the first entry of each part).
 */
object BakedResourcesJson {
    const val FORMAT = "yuiatlas-baked-v1"

    @JvmStatic
    fun toJson(res: BakedResources): String = toJsonTree(res).toString()

    @JvmStatic
    fun toJsonTree(res: BakedResources): JsonObject {
        val pngIndex = HashMap<ByteBuffer, Int>()
        val pngs = JsonArray()
        val textures = JsonObject()
        for ((id, t) in res.textures) {
            val bytes = t.png ?: encode(t)
            val idx = pngIndex.getOrPut(ByteBuffer.wrap(bytes)) {
                pngs.add(Base64.getEncoder().encodeToString(bytes))
                pngs.size() - 1
            }
            val o = JsonObject()
            o.addProperty("png", idx)
            o.addProperty("w", t.width)
            o.addProperty("h", t.height)
            o.addProperty("present", t.present)
            t.animation?.let { a ->
                val ao = JsonObject()
                ao.add("order", ints(a.frameOrder))
                ao.add("times", ints(a.frameTimes))
                ao.addProperty("interp", a.interpolate)
                o.add("anim", ao)
            }
            textures.add(id, o)
        }

        val quadIndex = HashMap<List<Any>, Int>()
        val quads = JsonArray()
        fun intern(q: BakedQuad): Int {
            val key = ArrayList<Any>(26)
            q.positions.forEach { key += it }
            q.uvs.forEach { key += it }
            key += q.texture; key += q.direction.ordinal; key += (q.cullface?.ordinal ?: -1)
            key += q.tintIndex; key += q.tint.kind.ordinal; key += q.tint.rgb; key += q.layer.ordinal
            key += (q.shadeDirectionOverride?.ordinal ?: -1); key += q.lightEmission; key += q.ambientOcclusion
            return quadIndex.getOrPut(key) {
                val a = JsonArray()
                for (v in key) when (v) {
                    is Float -> a.add(v)
                    is Int -> a.add(v)
                    is String -> a.add(v)
                    is Boolean -> a.add(if (v) 1 else 0)
                }
                quads.add(a)
                quads.size() - 1
            }
        }

        fun weighted(list: List<WeightedQuads>): JsonArray {
            val arr = JsonArray()
            for (w in list) {
                val e = JsonArray()
                e.add(w.weight)
                val ids = JsonArray()
                w.quads.forEach { ids.add(intern(it)) }
                e.add(ids)
                arr.add(e)
            }
            return arr
        }

        val blocks = JsonObject()
        for ((input, b) in res.blocks) {
            val o = JsonObject()
            o.addProperty("state", b.state)
            o.addProperty("t", b.track.name.lowercase())
            if (b.opaqueFull) o.addProperty("o", 1)
            b.fluid?.let { o.addProperty("fl", it.name.lowercase()) }
            if (!b.resolved) o.addProperty("u", 0)
            if (b.parts.isNotEmpty()) {
                val m = JsonArray()
                b.parts.forEach { m.add(weighted(it)) }
                o.add("m", m)
            } else if (b.track != RenderTrack.AIR && b.track != RenderTrack.FLUID) {
                o.add("a", weighted(b.alternatives))
            }
            blocks.add(input, o)
        }

        val root = JsonObject()
        root.addProperty("format", FORMAT)
        root.add("pngs", pngs)
        root.add("textures", textures)
        root.add("quads", quads)
        root.add("blocks", blocks)
        return root
    }

    private fun ints(a: IntArray): JsonArray = JsonArray().also { arr -> a.forEach { arr.add(it) } }

    private fun encode(t: BakedTexture): ByteArray {
        val img = BufferedImage(t.width, t.height, BufferedImage.TYPE_INT_ARGB)
        img.setRGB(0, 0, t.width, t.height, t.frames.first(), 0, t.width)
        val out = ByteArrayOutputStream()
        check(ImageIO.write(img, "png", out)) { "no png writer" }
        return out.toByteArray()
    }
}
