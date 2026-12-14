package org.tsl.yuiatlas.core.overview

import org.tsl.yuiatlas.core.vmap.pack
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.HexFormat
import java.util.zip.CRC32
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class OverviewGridTest {
    private val colors = OverviewColors.parse(
        """{"version":1,"states":{"minecraft:air":[0,0,0,3],"minecraft:stone":[8421504,0,16777215,0],
            "minecraft:grass_block":[9737364,1,16777215,0],"minecraft:water":[16777215,0,0,1]},
            "biomes":{"plains":[9551193,7842607,10526825,4159204]},"default":[9551193,7842607,10526825,4159204]}""",
    )
    private val states = listOf("minecraft:air", "minecraft:stone", "minecraft:grass_block", "minecraft:water")
    private val biomes = listOf("minecraft:plains")

    private fun varint(out: java.io.ByteArrayOutputStream, v: Int) {
        var n = v
        while (n >= 128) { out.write(n or 128); n = n ushr 7 }
        out.write(n)
    }

    /** A LOD2 payload (16×16 cells) as the VMAP stores it. */
    private fun lod2(height: (Int, Int) -> Int, state: (Int, Int) -> Int): OverviewGrid.Packed {
        val out = java.io.ByteArrayOutputStream()
        var prev = 0
        for (i in 0 until 256) { val h = height(i % 16, i / 16); val d = h - prev; varint(out, (d shl 1) xor (d shr 31)); prev = h }
        for (i in 0 until 256) varint(out, state(i % 16, i / 16))
        for (i in 0 until 256) varint(out, 0)
        repeat(256) { out.write(0xf0) }
        val raw = out.toByteArray()
        val z = pack(raw)
        return OverviewGrid.Packed(z, raw.size, CRC32().apply { update(z) }.value.toInt())
    }

    private fun frame(lx: Int, lz: Int, p: OverviewGrid.Packed) = OverviewGrid.Frame(lx, lz, p.bytes, p.rawSize, p.crc32)

    @Test fun `level 0 maps every LOD2 cell to one pixel and air stays empty`() {
        val g = OverviewGrid.fromLod2(listOf(
            frame(0, 0, lod2({ x, _ -> 60 + x }) { x, _ -> if (x == 15) 0 else 1 }),
            frame(31, 31, lod2({ _, _ -> 70 }) { _, _ -> 3 }),
        ), emptyState = 0)
        assertTrue(g.present[0]); assertEquals(60, g.heights[0]); assertEquals(1, g.states[0])
        assertFalse(g.present[15]) // air
        assertFalse(g.present[16]) // next superchunk: no frame
        val last = 511 * 512 + 511
        assertTrue(g.present[last]); assertEquals(3, g.states[last]); assertEquals(70, g.heights[last])
        val copy = OverviewGrid.unpack(g.pack())
        assertContentEquals(g.present, copy.present); assertContentEquals(g.heights, copy.heights)
        assertContentEquals(g.states, copy.states); assertContentEquals(g.lights, copy.lights)
    }

    @Test fun `exact sized overview encoding handles varint boundaries and color cache collisions`() {
        val g = OverviewGrid(4)
        g.present.fill(true)
        for ((i, value) in listOf(0, 127, 128, 16383, 16384, 1 shl 21, 1 shl 28, Int.MAX_VALUE).withIndex()) {
            g.biomes[i] = value
            g.heights[i] = if (i % 2 == 0) 524287 else -524288
        }
        val decoded = OverviewGrid.decode(g.encode(), 4)
        assertContentEquals(g.biomes, decoded.biomes)
        assertContentEquals(g.heights, decoded.heights)
        g.biomes.fill(0)
        g.heights.fill(0)
        for (i in g.states.indices) g.states[i] = if (i % 2 == 0) 1 else 1025
        val palette = List(1026) { if (it == 1) "minecraft:stone" else "minecraft:air" }
        val pixels = OverviewImage.render(g, 0, colors, palette, biomes)
        for (i in pixels.indices) assertEquals(if (i % 2 == 0) 0x8c808080.toInt() else 0, pixels[i])
    }

    @Test fun `parents keep the lower median of each 2x2 block`() {
        val child = OverviewGrid(4)
        intArrayOf(80, 10, 30, 20).forEachIndexed { k, h ->
            val i = (k shr 1) * 4 + (k and 1)
            child.present[i] = true; child.heights[i] = h; child.states[i] = k
        }
        child.present[2] = true; child.heights[2] = 5 // lone pixel in the next block
        val parent = OverviewGrid(2).also { it.downsampleFrom(child) }
        assertEquals(20, parent.heights[0]) // sorted 10, 20, 30, 80 → index 1
        assertEquals(3, parent.states[0])
        assertEquals(5, parent.heights[1])
        assertFalse(parent.present[2])
        // merge puts child q into its quadrant
        val kid = OverviewGrid().also { it.present[0] = true; it.heights[0] = 42 }
        val merged = OverviewGrid.merge(listOf(null, kid, null, null))
        assertTrue(merged.present[256]); assertEquals(42, merged.heights[256])
        assertEquals(1, merged.present.count { it })
    }

    @Test fun `clusters keep peak light while isolated lights decay independently of median sky`() {
        val child = OverviewGrid(4)
        fun pixel(i: Int, light: Int) {
            child.present[i] = true
            child.lights[i] = light.toByte()
        }
        pixel(0, 0x3e); pixel(1, 0xb0); pixel(4, 0x57); pixel(5, 0x10)
        pixel(2, 0x99)
        child.lights[3] = 0xff.toByte() // absent: neither counts nor raises the peak
        pixel(8, 0x21); pixel(10, 0xf0)
        val parent = OverviewGrid(2).also { it.downsampleFrom(child) }
        assertEquals(listOf(0xbe, 0x98, 0x20, 0xf0), parent.lights.map { it.toInt() and 255 })
        val root = OverviewGrid(1).also { it.downsampleFrom(parent) }
        assertEquals(14, root.lights[0].toInt() and 15)
    }

    @Test fun `alpha encodes all light levels without changing hillshade or filling holes`() {
        val g = OverviewGrid(5)
        for (bl in 0..15) {
            g.present[bl] = true
            g.states[bl] = 1
            g.lights[bl] = (0xf0 or bl).toByte()
        }
        val pixels = OverviewImage.render(g, 0, colors, states, biomes)
        assertEquals(140, pixels[0] ushr 24)
        assertEquals(255, pixels[15] ushr 24)
        assertEquals(0, pixels[16])
        for (bl in 0..15) {
            assertEquals(bl, Math.round(((pixels[bl] ushr 24) - 140) * 15f / 115))
            assertEquals(0x808080, pixels[bl] and 0xffffff)
        }
    }

    @Test fun `images are deterministic and shaded from the north-west`() {
        val g = OverviewGrid.fromLod2((0 until 32).flatMap { x -> (0 until 32).map { z ->
            frame(x, z, lod2({ cx, cz -> 64 + ((x * 16 + cx) / 8 + (z * 16 + cz) / 8) % 24 }) { cx, cz -> if ((cx + cz) % 7 == 0) 2 else 1 })
        } }, emptyState = 0)
        val a = OverviewImage.render(g, 0, colors, states, biomes)
        val b = OverviewImage.render(OverviewGrid.unpack(g.pack()), 0, colors, states, biomes)
        assertContentEquals(a, b)
        val bytes = ByteBuffer.allocate(a.size * 4).order(ByteOrder.LITTLE_ENDIAN).also { buf -> a.forEach { buf.putInt(it) } }.array()
        assertEquals(PIXEL_HASH, HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)))

        // A slope rising towards +X tilts its face to −X, towards the north-west light: brighter than flat.
        fun shadeOf(h: (Int) -> Int): Int {
            val s = OverviewGrid(OverviewGrid.PX)
            for (i in 0 until 3) { s.present[i] = true; s.heights[i] = h(i); s.states[i] = 1 }
            return OverviewImage.render(s, 0, colors, states, biomes)[1] and 0xff
        }
        val flat = shadeOf { 64 }
        assertEquals(0x80, flat)
        assertEquals(143, shadeOf { 64 + 4 * it }) // round(128 × 1.12)
        assertEquals(95, shadeOf { 64 - 4 * it }) // round(128 × 0.74)
        // water is never shaded; tint follows the biome
        val w = OverviewGrid(OverviewGrid.PX).also { for (i in 0 until 3) { it.present[i] = true; it.heights[i] = 62 + 9 * i; it.states[i] = 3 } }
        assertEquals(0x8c578be9.toInt(), OverviewImage.render(w, 0, colors, states, biomes)[1])
        assertEquals(0, OverviewImage.render(w, 0, colors, states, biomes)[3]) // empty pixel: transparent
    }

    private companion object {
        const val PIXEL_HASH = "38ce35dfabbe28a7210398c660ae52685633e27a397b5ac99268edca673fc83f"
    }
}
