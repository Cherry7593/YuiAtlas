package org.tsl.yuiatlas.core.model

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.ByteArrayInputStream
import javax.imageio.ImageIO
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

/** Vanilla `Transparency`: any alpha==0 pixel -> transparent; any 0<alpha<255 pixel -> translucent. */
data class Transparency(val hasTransparent: Boolean, val hasTranslucent: Boolean) {
    val isOpaque: Boolean get() = !hasTransparent && !hasTranslucent
    fun or(o: Transparency) = Transparency(hasTransparent || o.hasTransparent, hasTranslucent || o.hasTranslucent)

    companion object {
        @JvmField val NONE = Transparency(false, false)
    }
}

/** Vanilla 26.x `ChunkSectionLayer.byTransparency`. */
enum class RenderLayer {
    SOLID, CUTOUT, TRANSLUCENT;

    companion object {
        @JvmStatic
        fun of(t: Transparency): RenderLayer = when {
            t.hasTranslucent -> TRANSLUCENT
            t.hasTransparent -> CUTOUT
            else -> SOLID
        }
    }
}

/** `.png.mcmeta` animation: [frameOrder] indexes into [BakedTexture.frames]; [frameTimes] in game ticks. */
class TextureAnimation(val frameOrder: IntArray, val frameTimes: IntArray, val interpolate: Boolean)

/**
 * Decoded sprite. [width]/[height] are the size of ONE frame; [frames] hold every frame of the source
 * image grid as ARGB (`0xAARRGGBB`, row-major). [argb] is the first displayed frame.
 */
class BakedTexture(
    val id: String,
    val width: Int,
    val height: Int,
    val frames: List<IntArray>,
    val animation: TextureAnimation?,
    /** Transparency of the whole source image (all frames). */
    val transparency: Transparency,
    /** False for the generated missing-texture placeholder. */
    val present: Boolean,
    /** Original encoded PNG bytes (null for the generated missing placeholder); used for serialization. */
    val png: ByteArray? = null,
) {
    val argb: IntArray get() = frames[animation?.frameOrder?.firstOrNull() ?: 0]

    /** Alpha-weighted average colour of the first frame as `0xAARRGGBB` (alpha = mean alpha). */
    val averageArgb: Int by lazy {
        var r = 0L; var g = 0L; var b = 0L; var a = 0L
        for (p in argb) {
            val al = (p ushr 24) and 0xFF
            a += al
            r += ((p shr 16) and 0xFF) * al.toLong()
            g += ((p shr 8) and 0xFF) * al.toLong()
            b += (p and 0xFF) * al.toLong()
        }
        if (a == 0L) 0 else {
            val n = argb.size.toLong()
            (((a / n).toInt()) shl 24) or ((r / a).toInt() shl 16) or ((g / a).toInt() shl 8) or (b / a).toInt()
        }
    }

    /**
     * Vanilla `SpriteContents.computeTransparency(u0, v0, u1, v1)` over a UV rect in `[0,1]` frame space,
     * scanning every unique animation frame.
     */
    fun transparencyOf(u0: Float, v0: Float, u1: Float, v1: Float): Transparency {
        if (transparency.isOpaque) return transparency
        if (u0 == 0f && v0 == 0f && u1 == 1f && v1 == 1f) return transparency
        val x0 = floor(u0 * width).toInt().coerceIn(0, width)
        val y0 = floor(v0 * height).toInt().coerceIn(0, height)
        val x1 = ceil(u1 * width).toInt().coerceIn(0, width)
        val y1 = ceil(v1 * height).toInt().coerceIn(0, height)
        val order = animation?.frameOrder ?: return scan(frames[0], width, x0, y0, x1, y1)
        val unique = order.distinct()
        var t = Transparency.NONE
        for (f in unique) t = t.or(scan(frames[f], width, x0, y0, x1, y1))
        return t
    }

    companion object {
        const val MISSING_ID = "minecraft:missingno"

        /** Magenta/black 16x16 checker (vanilla missing texture look). */
        @JvmStatic
        fun missing(id: String = MISSING_ID): BakedTexture {
            val px = IntArray(256) { i ->
                val x = i % 16; val y = i / 16
                if ((x < 8) xor (y < 8)) 0xFF000000.toInt() else 0xFFF800F8.toInt()
            }
            return BakedTexture(id, 16, 16, listOf(px), null, Transparency.NONE, present = false)
        }

        internal fun scan(px: IntArray, stride: Int, x0: Int, y0: Int, x1: Int, y1: Int): Transparency {
            var transparent = false
            var translucent = false
            for (y in y0 until y1) {
                val row = y * stride
                for (x in x0 until x1) {
                    val a = (px[row + x] ushr 24) and 0xFF
                    if (a == 0) transparent = true else if (a != 255) translucent = true
                }
                if (transparent && translucent) break
            }
            return Transparency(transparent, translucent)
        }

        /** Decodes PNG bytes + optional `.mcmeta` JSON. Returns null when the image cannot be decoded. */
        @JvmStatic
        fun decode(id: String, png: ByteArray, mcmeta: ByteArray?): BakedTexture? {
            val img = try {
                ImageIO.read(ByteArrayInputStream(png))
            } catch (e: Exception) {
                null
            } ?: return null
            val w = img.width
            val h = img.height
            val all = img.getRGB(0, 0, w, h, null, 0, w)
            val anim = mcmeta?.let { parseAnimation(it) }
            val (fw, fh) = if (anim == null) w to h else anim.frameSize(w, h)
            if (fw <= 0 || fh <= 0 || w % fw != 0 || h % fh != 0) {
                return BakedTexture(id, w, h, listOf(all), null, scan(all, w, 0, 0, w, h), present = true, png = png)
            }
            val cols = w / fw
            val count = cols * (h / fh)
            val frames = if (count == 1) listOf(all) else List(count) { idx ->
                val ox = (idx % cols) * fw
                val oy = (idx / cols) * fh
                IntArray(fw * fh).also { frame ->
                    for (row in 0 until fh) {
                        val start = (oy + row) * w + ox
                        all.copyInto(frame, row * fw, start, start + fw)
                    }
                }
            }
            val animation = anim?.let { a ->
                val order = ArrayList<Int>()
                val times = ArrayList<Int>()
                if (a.frames.isEmpty()) {
                    for (i in 0 until count) { order += i; times += a.frameTime }
                } else {
                    for ((idx, time) in a.frames) {
                        if (idx in 0 until count) { order += idx; times += time ?: a.frameTime }
                    }
                }
                if (order.isEmpty()) null else TextureAnimation(order.toIntArray(), times.toIntArray(), a.interpolate)
            }
            val transparency = scan(all, w, 0, 0, w, h)
            return BakedTexture(id, fw, fh, frames, animation, transparency, present = true, png = png)
        }

        private class AnimMeta(
            val frameTime: Int, val interpolate: Boolean, val width: Int?, val height: Int?,
            val frames: List<Pair<Int, Int?>>,
        ) {
            /** Vanilla `AnimationMetadataSection.calculateFrameSize`. */
            fun frameSize(w: Int, h: Int): Pair<Int, Int> = when {
                width != null -> width to (height ?: h)
                height != null -> w to height
                else -> min(w, h).let { it to it }
            }
        }

        private fun parseAnimation(bytes: ByteArray): AnimMeta? {
            val root = try {
                JsonParser.parseString(String(bytes, Charsets.UTF_8)).asJsonObject
            } catch (e: Exception) {
                return null
            }
            val a = root.get("animation")?.takeIf { it.isJsonObject }?.asJsonObject ?: return null
            val frameTime = a.intOr("frametime", 1).let { max(1, it) }
            val frames = ArrayList<Pair<Int, Int?>>()
            a.get("frames")?.takeIf { it.isJsonArray }?.asJsonArray?.forEach { f ->
                when {
                    f.isJsonPrimitive -> frames += f.asInt to null
                    f.isJsonObject -> {
                        val o = f.asJsonObject
                        frames += o.intOr("index", 0) to o.get("time")?.asInt
                    }
                }
            }
            return AnimMeta(
                frameTime,
                a.get("interpolate")?.asBoolean ?: false,
                a.get("width")?.asInt,
                a.get("height")?.asInt,
                frames,
            )
        }

        private fun JsonObject.intOr(key: String, def: Int): Int =
            get(key)?.takeIf { it.isJsonPrimitive }?.asInt ?: def
    }
}
