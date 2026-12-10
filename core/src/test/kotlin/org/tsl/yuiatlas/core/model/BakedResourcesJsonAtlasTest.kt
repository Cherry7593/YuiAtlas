package org.tsl.yuiatlas.core.model

import com.google.gson.JsonObject
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Base64
import javax.imageio.ImageIO
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class BakedResourcesJsonAtlasTest {
    private fun tex(id: String, png: ByteArray, mcmeta: String? = null) =
        assertNotNull(BakedTexture.decode(id, png, mcmeta?.toByteArray()))

    /** Pixel textures built straight from ARGB frames; [png] is only an identity/size stand-in. */
    private fun raw(id: String, w: Int, h: Int, frames: List<IntArray>, png: ByteArray = id.toByteArray()) = BakedTexture(
        id, w, h, frames,
        if (frames.size > 1) TextureAnimation(IntArray(frames.size) { it }, IntArray(frames.size) { 1 }, false) else null,
        Transparency.NONE, true, png,
    )

    /** [colors] distinct colours (varied alpha, including A=0 with distinct RGB) laid out by a hash. */
    private fun palette(w: Int, h: Int, colors: Int, seed: Int) = IntArray(w * h) { p ->
        val k = if (p < colors) p else (p * 7919 + seed) % colors
        ((k * 37 + seed) and 0xFF shl 24) or (k * 2654435761L.toInt() xor seed and 0xFFFFFF)
    }

    private fun sha256(b: ByteArray) =
        MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

    private fun res(vararg t: BakedTexture) = BakedResources(emptyMap(), t.associateBy { it.id }, emptyList())

    private class Page(val width: Int, val height: Int, val r: IntArray)

    /**
     * Decodes an index page the way the browser does (`createImageBitmap` + `getImageData`, red channel).
     * Also pins the PNG shape the protocol relies on: 8-bit greyscale with only critical chunks (no
     * gAMA/iCCP/sRGB/tRNS, so no colour management or alpha).
     */
    private fun page(png: ByteArray): Page {
        val chunks = ArrayList<String>()
        var o = 8
        while (o < png.size) {
            val len = ByteBuffer.wrap(png, o, 4).int
            chunks += String(png, o + 4, 4, Charsets.US_ASCII)
            o += 12 + len
        }
        assertEquals("IHDR", chunks.first()); assertEquals("IEND", chunks.last())
        assertTrue(chunks.all { it in setOf("IHDR", "IDAT", "IEND") }, "chunks $chunks")
        assertEquals(listOf(8, 0), listOf(png[24].toInt(), png[25].toInt()), "8-bit greyscale")
        val img = ImageIO.read(png.inputStream())
        val r = IntArray(img.width * img.height) { p -> img.raster.getSample(p % img.width, p / img.width, 0) }
        return Page(img.width, img.height, r)
    }

    /** Reads every frame of [id] back from the encoded output exactly as the web worker would. */
    private fun readFrames(enc: BakedResourcesJson.Encoded, id: String): List<IntArray> {
        val o = enc.json["textures"].asJsonObject[id].asJsonObject
        val w = o["w"].asInt
        val h = o["h"].asInt
        if (!o.has("atlas")) {
            assertFalse(o.has("pal"))
            val img = ImageIO.read(Base64.getDecoder().decode(enc.json["pngs"].asJsonArray[o["png"].asInt].asString).inputStream())
            val cols = img.width / w
            return List(cols * (img.height / h)) { i -> img.getRGB((i % cols) * w, (i / cols) * h, w, h, null, 0, w) }
        }
        assertFalse(o.has("png"))
        val (pg, start, frames) = o["atlas"].asJsonArray.map { it.asInt }
        val p = page(enc.atlases[pg])
        val n = w * h
        if (!o.has("pal")) return List(frames) { frame ->
            val pixels = IntArray(n)
            var pos = start + frame * 4 * n
            for (shift in intArrayOf(16, 8, 0, 24)) {
                var v = 0
                for (i in pixels.indices) {
                    v = (v + p.r[pos++]) and 255
                    pixels[i] = pixels[i] or (v shl shift)
                }
            }
            pixels
        }
        val (off, count) = o["pal"].asJsonArray.map { it.asInt }
        val pal = enc.json["palette"].asJsonObject
        val rgb = Base64.getDecoder().decode(pal["rgb"].asString)
        val a = Base64.getDecoder().decode(pal["a"].asString)
        assertEquals(rgb.size, a.size * 3)
        assertTrue(off + count <= a.size)
        val run = frames * n * (if (count > 256) 2 else 1)
        assertTrue(start + run <= p.width * p.height, "$id run inside page")
        return List(frames) { i ->
            IntArray(n) { q ->
                val idx = p.r[start + i * n + q] or (if (count > 256) p.r[start + (frames + i) * n + q] shl 8 else 0)
                assertTrue(idx < count, "$id index $idx < $count")
                val k = off + idx
                ((a[k].toInt() and 0xFF) shl 24) or ((rgb[3 * k].toInt() and 0xFF) shl 16) or
                    ((rgb[3 * k + 1].toInt() and 0xFF) shl 8) or (rgb[3 * k + 2].toInt() and 0xFF)
            }
        }
    }

    private fun assertPixels(enc: BakedResourcesJson.Encoded, t: BakedTexture) {
        val got = readFrames(enc, t.id)
        assertEquals(t.frames.size, got.size, t.id)
        t.frames.forEachIndexed { i, px -> assertContentEquals(px, got[i], "${t.id} frame $i") }
    }

    private fun tex(enc: BakedResourcesJson.Encoded, id: String): JsonObject = enc.json["textures"].asJsonObject[id].asJsonObject

    @Test
    fun `index pages reproduce every frame pixel-exactly including alpha`() {
        val few = raw("minecraft:block/few", 16, 16, listOf(palette(16, 16, 12, 1)))
        val dup = tex("minecraft:block/a", TestPacks.png(16, 16) { x, y -> if ((x + y) % 3 == 0) 0x00FF00FF else 0x80102030.toInt() + x })
        val dupCopy = tex("minecraft:block/a_dup", dup.png!!) // byte-identical
        val vertical = tex(
            "minecraft:block/anim_v", TestPacks.png(16, 48) { x, y -> if (y < 16) 0xFF000000.toInt() or x else 0x40FFFFFF + y },
            """{"animation":{"frames":[2,0,{"index":1,"time":4}]}}""",
        )
        val grid = tex("minecraft:block/anim_grid", TestPacks.png(32, 16) { x, y -> 0xFF000000.toInt() or (x shl 8) or y }, """{"animation":{"width":16,"height":16}}""")
        val rect = raw("minecraft:block/rect", 8, 24, listOf(palette(8, 24, 150, 4)))
        val wide = raw("minecraft:block/wide", 32, 32, List(3) { palette(32, 32, 1000, 5 + it) }) // >256 colours over all frames
        val missing = BakedTexture.missing("minecraft:block/nope")
        val all = listOf(few, dup, dupCopy, vertical, grid, rect, wide, missing)
        assertEquals(2, grid.frames.size)
        assertEquals(3, vertical.frames.size)

        val enc = BakedResourcesJson.encode(res(*all.toTypedArray()))
        for (t in all) assertPixels(enc, t)
        assertEquals(0, enc.json["pngs"].asJsonArray.size())
        assertEquals(enc.atlases.map(::sha256), enc.json["atlases"].asJsonArray.map { it.asJsonObject["sha256"].asString })
        assertTrue(tex(enc, "minecraft:block/wide")["pal"].asJsonArray[1].asInt > 256)
        assertEquals(tex(enc, "minecraft:block/a"), tex(enc, "minecraft:block/a_dup"))
        val v = tex(enc, "minecraft:block/anim_v")
        assertEquals(16, v["w"].asInt); assertEquals(16, v["h"].asInt)
        assertEquals(3, v["atlas"].asJsonArray[2].asInt)
        assertEquals(listOf(2, 0, 1), v["anim"].asJsonObject["order"].asJsonArray.map { it.asInt })
        assertFalse(tex(enc, "minecraft:block/nope")["present"].asBoolean)
    }

    @Test
    fun `runs stay inside small pages without overlap and recolours share one run`() {
        val shape = palette(16, 16, 9, 3)
        val recolours = List(4) { c -> raw("minecraft:block/wool$c", 16, 16, listOf(IntArray(256) { shape[it] xor (c shl 4) })) }
        val many = List(12) { raw("minecraft:block/s$it", 16, 16, listOf(palette(16, 16, 40 + it, 10 + it))) }
        val all = recolours + many
        val enc = BakedResourcesJson.encode(res(*all.toTypedArray()), atlasSize = 32) // 1024 texels per page
        assertTrue(enc.atlases.size > 2, "spills to several pages")
        for (t in all) assertPixels(enc, t)
        for (png in enc.atlases) page(png).let { assertTrue(it.width <= 32 && it.height <= 32) }

        val runs = all.map { tex(enc, it.id)["atlas"].asJsonArray.map { e -> e.asInt } }.distinct()
        for (i in runs.indices) for (j in i + 1 until runs.size) {
            val (p1, s1) = runs[i]; val (p2, s2) = runs[j]
            assertFalse(p1 == p2 && s1 < s2 + 256 && s2 < s1 + 256, "overlap ${runs[i]} ${runs[j]}")
        }
        val woolRuns = recolours.map { tex(enc, it.id)["atlas"] }.toSet()
        assertEquals(1, woolRuns.size, "identical index runs are stored once")
        assertEquals(4, recolours.map { tex(enc, it.id)["pal"] }.toSet().size)
    }

    @Test
    fun `sprites that cannot be indexed keep their original png`() {
        val tall = tex("minecraft:block/tall", TestPacks.png(16, 32) { x, y -> 0xFF000000.toInt() or (x shl 4) or y }) // 512 texels > 256
        val truecolor = tex("minecraft:block/truecolor", TestPacks.png(300, 300) { x, y -> 0xFF000000.toInt() or (y * 300 + x) }) // 90000 colours
        val small = tex("minecraft:block/small", TestPacks.solid(0xFF112233.toInt()))
        val enc = BakedResourcesJson.encode(res(tall, truecolor, small), atlasSize = 16)
        for (t in listOf(tall, truecolor, small)) assertPixels(enc, t)
        val pngs = enc.json["pngs"].asJsonArray.map { Base64.getDecoder().decode(it.asString) }
        assertContentEquals(tall.png, pngs[tex(enc, "minecraft:block/tall")["png"].asInt])
        assertContentEquals(truecolor.png, pngs[tex(enc, "minecraft:block/truecolor")["png"].asInt])
        assertTrue(tex(enc, "minecraft:block/small").has("atlas"))
    }

    @Test
    fun `colormaps and animated sprites share one lossless page`() {
        val colormap = tex("minecraft:colormap/grass", TestPacks.png(256, 256) { x, y -> 0xFF000000.toInt() or (x shl 8) or y })
        val lava = raw("minecraft:block/lava_still", 16, 16, List(20) { palette(16, 16, 200, it) }) // 5120 texels
        val enc = BakedResourcesJson.encode(res(colormap, lava))
        assertEquals(0, enc.json["pngs"].asJsonArray.size())
        assertEquals(1, enc.atlases.size)
        assertTrue(tex(enc, lava.id).has("atlas"))
        for (t in listOf(colormap, lava)) assertPixels(enc, t)
    }

    @Test
    fun `vanilla-scale sprite set fits in one page and output is deterministic`() {
        val statics = List(1100) { i ->
            raw("minecraft:block/s$i", 16, 16, listOf(IntArray(256) { p -> 0xFF000000.toInt() or ((i % 7) shl 16) or (p * (i % 5 + 1) % (i % 40 + 2)) }), byteArrayOf(1, (i shr 8).toByte(), i.toByte()))
        }
        val anims = List(60) { i ->
            val n = 8 + (i % 25)
            raw("minecraft:block/a$i", 16, 16, List(n) { f -> IntArray(256) { p -> 0xFF000000.toInt() or (i shl 16) or ((p + f) % 20) } }, ByteArray(n * 256) { i.toByte() })
        }
        val all = statics + anims
        val r = res(*all.toTypedArray())
        val enc = BakedResourcesJson.encode(r)
        assertEquals(1, enc.atlases.size, "one shared page")
        assertEquals(0, enc.json["pngs"].asJsonArray.size())
        for (t in listOf(statics[0], statics[39], statics.last(), anims[0], anims.last())) assertPixels(enc, t)

        val again = BakedResourcesJson.encode(r)
        assertEquals(enc.json.toString(), again.json.toString())
        enc.atlases.indices.forEach { assertContentEquals(enc.atlases[it], again.atlases[it]) }
        assertNotEquals(0, enc.json["palette"].asJsonObject["a"].asString.length)
    }

    @Test
    fun `legacy toJson keeps png entries and omits atlases`() {
        val root: JsonObject = BakedResourcesJson.toJsonTree(res(tex("minecraft:block/a", TestPacks.solid(0xFF00FF00.toInt()))))
        assertFalse(root.has("atlases"))
        assertFalse(root.has("palette"))
        assertEquals(0, root["textures"].asJsonObject["minecraft:block/a"].asJsonObject["png"].asInt)
    }
}
