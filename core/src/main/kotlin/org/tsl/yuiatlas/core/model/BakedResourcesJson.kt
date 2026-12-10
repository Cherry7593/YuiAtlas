package org.tsl.yuiatlas.core.model

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import java.awt.image.BufferedImage
import java.awt.image.DataBufferByte
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Base64
import javax.imageio.IIOImage
import javax.imageio.ImageIO
import javax.imageio.ImageWriteParam
import javax.imageio.stream.MemoryCacheImageOutputStream

/**
 * Compact JSON form of [BakedResources] for the web renderer / on-disk cache.
 *
 * ```
 * { "format": "yuiatlas-baked-v1",
 *   "atlases"?: [ { "sha256": hex of the index page PNG bytes }, ... ]   // pages are served out of band
 *   "palette"?: { "rgb": base64 R,G,B per colour, "a": base64 alpha per colour }   // all sprite palettes, concatenated
 *   "pngs":     [ base64 PNG, ... ]                       // de-duplicated by byte content
 *   "textures": { id: { "atlas": [page, start, frames], "pal": [offset, count] | "png": idx,
 *                       "w", "h", "present", "anim"?: {"order","times","interp"} } },
 *   "quads":    [ [ p0..p11, u0..u7, texture, dir, cull|-1, tintIndex, tintKind, tintRgb, layer, shade|-1, light, ao ], ... ],
 *   "blocks":   { inputState: { "state", "t": track, "o"?: 1, "fl"?: fluid, "u"?: 0, "a"?: [[weight,[quadIdx..]]..],
 *                               "m"?: [ [[weight,[quadIdx..]]..] per multipart part ] } } }
 * ```
 * Quads are interned once in `quads` (identical quads across states share an index); no pixel arrays are
 * written, and the derived [BakedBlock.quads] / [BakedBlock.cubeFaces] are not repeated (multipart blocks
 * carry only `m`; their primary geometry is the first entry of each part).
 *
 * The red channel of each greyscale PNG stores a byte stream. Sprite offsets, local palettes and
 * true-colour delta planes are specified in docs/http-api-v1.md §4.4. Oversized sprites keep `png`.
 */
object BakedResourcesJson {
    const val FORMAT = "yuiatlas-baked-v1"

    /** Index page width; a page holds at most `ATLAS_SIZE²` values. */
    const val ATLAS_SIZE = 2048

    /** [json] references [atlases] by index; `json.atlases[i].sha256` is the SHA-256 of `atlases[i]`. */
    class Encoded(val json: JsonObject, val atlases: List<ByteArray>)

    /** Legacy form: every sprite as its own `png` entry, no atlases. */
    @JvmStatic
    fun toJson(res: BakedResources): String = toJsonTree(res).toString()

    @JvmStatic
    fun toJsonTree(res: BakedResources): JsonObject = encode(res, 0).json

    /** Sprites are indexed into pages of width [atlasSize] holding at most [atlasSize]² values (0 disables pages). */
    @JvmStatic
    @JvmOverloads
    fun encode(res: BakedResources, atlasSize: Int = ATLAS_SIZE): Encoded {
        require(atlasSize in 0..ATLAS_SIZE) { "atlasSize $atlasSize" }
        val pngIndex = HashMap<ByteBuffer, Int>()
        val pngs = JsonArray()
        // identical bytes + frame size => identical frames; one index run / png entry per sprite
        val spriteIndex = LinkedHashMap<Triple<ByteBuffer, Int, Int>, Sprite>()
        val spriteOf = res.textures.mapValues { (_, t) ->
            val bytes = t.png ?: firstFramePng(t)
            spriteIndex.getOrPut(Triple(ByteBuffer.wrap(bytes), t.width, t.height)) { Sprite(t, bytes) }
        }
        val packed = if (atlasSize > 0) pack(spriteIndex.values.toList(), atlasSize) else null
        val textures = JsonObject()
        for ((id, t) in res.textures) {
            val s = spriteOf.getValue(id)
            val o = JsonObject()
            if (s.page >= 0) {
                o.add("atlas", ints(intArrayOf(s.page, s.start, t.frames.size)))
                s.colors?.let { o.add("pal", ints(intArrayOf(s.palOffset, it.size))) }
            } else {
                val idx = pngIndex.getOrPut(ByteBuffer.wrap(s.bytes)) {
                    pngs.add(Base64.getEncoder().encodeToString(s.bytes))
                    pngs.size() - 1
                }
                o.addProperty("png", idx)
            }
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
        val atlases = packed?.pages.orEmpty()
        if (atlases.isNotEmpty()) {
            val arr = JsonArray()
            for (a in atlases) arr.add(JsonObject().also { it.addProperty("sha256", sha256(a)) })
            root.add("atlases", arr)
            root.add("palette", JsonObject().also {
                it.addProperty("rgb", Base64.getEncoder().encodeToString(packed!!.rgb))
                it.addProperty("a", Base64.getEncoder().encodeToString(packed.alpha))
            })
        }
        root.add("pngs", pngs)
        root.add("textures", textures)
        root.add("quads", quads)
        root.add("blocks", blocks)
        return Encoded(root, atlases)
    }

    private class Sprite(val t: BakedTexture, val bytes: ByteArray) {
        val texels: Long get() = t.width.toLong() * t.height * t.frames.size
        /** Palette in first-use order (null: not indexable). */
        var colors: IntArray? = null
        /** One palette index per texel, or four delta planes for true-colour sprites. */
        var run: ByteArray? = null
        var page = -1
        var start = 0
        var palOffset = 0
    }

    private class Packed(val pages: List<ByteArray>, val rgb: ByteArray, val alpha: ByteArray)

    /**
     * Deterministic: indexable sprites are ordered by palette size (stable on insertion order, which groups
     * similar index statistics for deflate) and appended to the current page, opening a new one when full.
     */
    private fun pack(all: List<Sprite>, atlasSize: Int): Packed {
        val capacity = atlasSize * atlasSize
        val fits = all.filter { s ->
            if (s.texels <= capacity) index(s, capacity)
            s.run.let { it != null && it.size <= capacity }
        }
        val pages = ArrayList<ByteArrayOutputStream>()
        val runAt = HashMap<ByteBuffer, Pair<Int, Int>>()
        val palAt = HashMap<List<Int>, Int>()
        val rgb = ByteArrayOutputStream()
        val alpha = ByteArrayOutputStream()
        var palSize = 0
        for (s in fits.sortedBy { it.colors?.size ?: 257 }) {
            val run = s.run!!
            val (page, start) = runAt.getOrPut(ByteBuffer.wrap(run)) {
                if (pages.isEmpty() || pages.last().size() + run.size > capacity) pages += ByteArrayOutputStream()
                val start = pages.last().size()
                pages.last().write(run)
                pages.size - 1 to start
            }
            s.page = page
            s.start = start
            val colors = s.colors ?: continue
            s.palOffset = palAt.getOrPut(colors.asList()) {
                for (c in colors) {
                    rgb.write(c ushr 16); rgb.write(c ushr 8); rgb.write(c)
                    alpha.write(c ushr 24)
                }
                palSize.also { palSize += colors.size }
            }
        }
        return Packed(pages.map { pagePng(it.toByteArray(), atlasSize) }, rgb.toByteArray(), alpha.toByteArray())
    }

    private fun index(s: Sprite, capacity: Int) {
        val n = s.texels.toInt()
        // Smooth biome lookup tables compress better as channel deltas than thousands of palette entries.
        if (s.t.id in VanillaResourceBaker.COLORMAPS) {
            if (n <= capacity / 4) {
                var pos = 0
                val raw = ByteArray(4 * n)
                for (f in s.t.frames) for (shift in intArrayOf(16, 8, 0, 24)) {
                    var prev = 0
                    for (argb in f) {
                        val v = argb ushr shift
                        raw[pos++] = (v - prev).toByte()
                        prev = v
                    }
                }
                s.run = raw
            }
            return
        }
        val slots = LinkedHashMap<Int, Int>()
        val low = ByteArray(n)
        var high: ByteArray? = null
        var i = 0
        for (frame in s.t.frames) for (pixel in frame) {
            val k = slots.getOrPut(pixel) { slots.size }
            if (k > 255) {
                if (n > capacity / 2 || k > 65535) return
                if (high == null) high = ByteArray(n)
                high[i] = (k ushr 8).toByte()
            }
            low[i++] = k.toByte()
        }
        s.colors = slots.keys.toIntArray()
        s.run = if (high == null) low else low + high
    }

    /** 8-bit greyscale PNG of [data] laid out row-major at [atlasSize] per row (ImageIO, deflate level 9). */
    private fun pagePng(data: ByteArray, atlasSize: Int): ByteArray {
        val width = minOf(atlasSize, data.size)
        val img = BufferedImage(width, (data.size + width - 1) / width, BufferedImage.TYPE_BYTE_GRAY)
        data.copyInto((img.raster.dataBuffer as DataBufferByte).data)
        val out = ByteArrayOutputStream()
        val writer = ImageIO.getImageWritersByFormatName("png").next()
        try {
            MemoryCacheImageOutputStream(out).use { ios ->
                writer.output = ios
                writer.write(null, IIOImage(img, null, null), writer.defaultWriteParam.apply {
                    compressionMode = ImageWriteParam.MODE_EXPLICIT
                    compressionQuality = 0f
                })
            }
        } finally {
            writer.dispose()
        }
        return out.toByteArray()
    }

    private fun sha256(b: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

    private fun ints(a: IntArray): JsonArray = JsonArray().also { arr -> a.forEach { arr.add(it) } }

    private fun firstFramePng(t: BakedTexture): ByteArray {
        val img = BufferedImage(t.width, t.height, BufferedImage.TYPE_INT_ARGB)
        img.setRGB(0, 0, t.width, t.height, t.frames.first(), 0, t.width)
        val out = ByteArrayOutputStream()
        check(ImageIO.write(img, "png", out)) { "no png writer" }
        return out.toByteArray()
    }
}
