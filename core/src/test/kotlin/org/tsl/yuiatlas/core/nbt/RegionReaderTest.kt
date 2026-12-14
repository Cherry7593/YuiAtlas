package org.tsl.yuiatlas.core.nbt

import org.tsl.yuiatlas.core.extract.ChunkNbtParser
import org.tsl.yuiatlas.core.extract.PackedIndices
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.Path
import org.junit.jupiter.api.io.TempDir
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RegionReaderTest {

    // ---- NBT builders -----------------------------------------------------------------------------

    private fun str(s: String) = NbtString(s)

    private fun section(
        y: Int,
        palette: NbtList,
        data: LongArray? = null,
        biomes: NbtCompound? = null,
        blockLight: ByteArray? = null,
        skyLight: ByteArray? = null,
    ): NbtCompound {
        val states = LinkedHashMap<String, NbtTag>()
        states["palette"] = palette
        if (data != null) states["data"] = NbtLongArray(data)
        val m = LinkedHashMap<String, NbtTag>()
        m["Y"] = NbtByte(y.toByte())
        m["block_states"] = NbtCompound(states)
        if (biomes != null) m["biomes"] = biomes
        if (blockLight != null) m["BlockLight"] = NbtByteArray(blockLight)
        if (skyLight != null) m["SkyLight"] = NbtByteArray(skyLight)
        return NbtCompound(m)
    }

    private fun chunk(x: Int, z: Int, sections: List<NbtCompound>, status: String = "minecraft:full") = NbtCompound.of(
        "DataVersion" to NbtInt(5023),
        "xPos" to NbtInt(x),
        "zPos" to NbtInt(z),
        "Status" to str(status),
        "sections" to NbtList(NbtType.COMPOUND, sections),
    )

    private fun simpleChunk(x: Int, z: Int, block: String, status: String = "minecraft:full") =
        chunk(x, z, listOf(section(0, NbtList.ofStrings(listOf(block)))), status)

    @TempDir lateinit var temp: Path

    // ---- container / compression ------------------------------------------------------------------

    @Test
    fun `reads gzip zlib raw lz4 and external chunks with absolute keys`() {
        val dir = temp
        val rx = -1
        val rz = 2
        fun abs(lx: Int, lz: Int) = (rx * 32 + lx) to (rz * 32 + lz)
        val file = McaTestWriter.write(dir, rx, rz, mapOf(
            (0 to 0) to McaTestWriter.Chunk(simpleChunk(abs(0, 0).first, abs(0, 0).second, "minecraft:stone"), RegionReader.GZIP),
            (1 to 0) to McaTestWriter.Chunk(simpleChunk(abs(1, 0).first, abs(1, 0).second, "minecraft:dirt"), RegionReader.ZLIB),
            (2 to 0) to McaTestWriter.Chunk(simpleChunk(abs(2, 0).first, abs(2, 0).second, "minecraft:sand"), RegionReader.NONE),
            (3 to 0) to McaTestWriter.Chunk(simpleChunk(abs(3, 0).first, abs(3, 0).second, "minecraft:gravel"), RegionReader.LZ4),
            (31 to 31) to McaTestWriter.Chunk(simpleChunk(abs(31, 31).first, abs(31, 31).second, "minecraft:clay"), RegionReader.ZLIB, external = true),
        ))
        val reader = RegionReader(file)
        assertEquals(-1, reader.regionX)
        assertEquals(2, reader.regionZ)
        val all = reader.readAll()
        assertEquals(emptyList(), reader.errors)
        assertEquals(
            mapOf(
                abs(0, 0) to "minecraft:stone", abs(1, 0) to "minecraft:dirt", abs(2, 0) to "minecraft:sand",
                abs(3, 0) to "minecraft:gravel", abs(31, 31) to "minecraft:clay",
            ),
            all.mapValues { it.value.states().single() },
        )
        assertEquals("minecraft:gravel", reader.readChunk(3, 0)!!.blockState(5, 7, 9))
        assertNull(reader.readChunk(10, 10))
    }

    @Test
    fun `isolates corrupt entries and skips proto chunks`() {
        val dir = temp
        fun header(length: Int, type: Int, pad: Int = 0) =
            ByteBuffer.allocate(5 + pad).putInt(length).put(type.toByte()).array()
        val file = McaTestWriter.write(dir, 0, 0, mapOf(
            (0 to 0) to McaTestWriter.Chunk(simpleChunk(0, 0, "minecraft:stone"), RegionReader.ZLIB),
            (1 to 0) to McaTestWriter.Raw(sectorOffset = 1, sectorCount = 1),           // overlaps header
            (2 to 0) to McaTestWriter.Raw(sectorOffset = 99_999, sectorCount = 1),      // beyond EOF
            (3 to 0) to McaTestWriter.Raw(-1, 1, header(length = 100_000, type = 2)),    // longer than sectors
            (4 to 0) to McaTestWriter.Raw(-1, 1, header(length = 2, type = 9, pad = 1)), // unknown codec
            (5 to 0) to McaTestWriter.Raw(-1, 1, header(length = 0, type = 2)),          // zero length
            (6 to 0) to McaTestWriter.Raw(-1, 1, header(length = 8, type = 2, pad = 7)), // garbage zlib
            (7 to 0) to McaTestWriter.Chunk(simpleChunk(7, 0, "minecraft:dirt", "minecraft:features"), RegionReader.ZLIB),
            (8 to 0) to McaTestWriter.Chunk(simpleChunk(8, 0, "minecraft:dirt"), RegionReader.ZLIB, external = true),
        ))
        Files.delete(dir.resolve("c.8.0.mcc")) // external payload missing
        val reader = RegionReader(file)
        val all = reader.readAll()
        assertEquals(setOf(0 to 0), all.keys)
        assertEquals(7, reader.errors.size, reader.errors.joinToString("\n"))
        assertTrue(reader.errors.none { it.startsWith("chunk (7,0)") }, "proto chunk is skipped, not an error")
        assertFailsWith<RegionFormatException> { reader.readChunk(1, 0) }

        val lenient = RegionReader(file, RegionReadOptions(skipIncomplete = false))
        assertEquals(setOf(0 to 0, 7 to 0), lenient.readAll().keys)
    }

    @Test
    fun `reused inflate buffer respects exact limit and isolates truncated NBT between valid slots`() {
        val big = simpleChunk(0, 0, "a".repeat(20_000))
        val limit = NbtWriter.encode(big).size
        val truncated = McaTestWriter.compress(RegionReader.ZLIB, byteArrayOf(10, 0, 0))
        val raw = ByteBuffer.allocate(5 + truncated.size).putInt(1 + truncated.size)
            .put(RegionReader.ZLIB.toByte()).put(truncated).array()
        val file = McaTestWriter.write(temp, 0, 0, mapOf(
            (0 to 0) to McaTestWriter.Chunk(big, RegionReader.ZLIB),
            (1 to 0) to McaTestWriter.Raw(-1, 1, raw),
            (2 to 0) to McaTestWriter.Chunk(simpleChunk(2, 0, "stone"), RegionReader.GZIP),
        ))
        val reader = RegionReader(file, RegionReadOptions(maxDecompressedBytes = limit))
        val result = reader.readSelected(listOf(0 to 0, 1 to 0, 2 to 0))
        assertEquals(setOf(1 to 0), result.failures.keys)
        assertEquals("minecraft:" + "a".repeat(20_000), result.chunks.getValue(0 to 0).states().single())
        assertEquals("minecraft:stone", result.chunks.getValue(2 to 0).states().single())
    }

    @Test
    fun `enforces the decompressed size limit`() {
        val dir = temp
        val big = chunk(0, 0, listOf(section(0, NbtList.ofStrings(listOf("minecraft:stone")), blockLight = ByteArray(2048) { 7 })))
        val file = McaTestWriter.write(dir, 0, 0, mapOf((0 to 0) to McaTestWriter.Chunk(big, RegionReader.GZIP)))
        val reader = RegionReader(file, RegionReadOptions(maxDecompressedBytes = 512))
        assertTrue(reader.readAll().isEmpty())
        assertTrue(reader.errors.single().contains("exceeds 512"), reader.errors.toString())
    }

    @Test
    fun `tiny or empty region files yield no chunks`() {
        val dir = temp
        val empty = Files.write(dir.resolve("r.0.0.mca"), ByteArray(0))
        assertTrue(RegionReader(empty).readAll().isEmpty())
        val short = Files.write(dir.resolve("r.1.0.mca"), ByteArray(100))
        val reader = RegionReader(short)
        assertTrue(reader.readAll().isEmpty())
        assertEquals(1, reader.errors.size)
    }

    // ---- palette / storage decoding ---------------------------------------------------------------

    @Test
    fun `parses heterogeneous palette entry formats into canonical states`() {
        val legacyName = NbtList.of(
            NbtCompound.of("Name" to str("minecraft:air")),
            NbtCompound.of("Name" to str("minecraft:oak_log"), "Properties" to NbtCompound.of("axis" to str("y"))),
        )
        val idProps = NbtList.of(
            NbtCompound.of("id" to str("minecraft:lava"), "properties" to NbtCompound.of("level" to str("2"))),
            NbtCompound.of("id" to str("Stone")),
        )
        val emptyKey = NbtList.of(NbtCompound.of("" to str("minecraft:deepslate")), NbtCompound.of("" to str("minecraft:tuff")))
        val strings = NbtList.ofStrings(listOf("minecraft:packed_ice", "minecraft:chest[waterlogged=false,facing=north]"))
        val half = PackedIndices.pack(IntArray(4096) { if (it < 2048) 0 else 1 }, 4)
        val nbt = chunk(0, 0, listOf(
            section(0, legacyName, half),
            section(1, idProps, half),
            section(2, emptyKey, half),
            section(3, strings, half),
            section(5, NbtList.of(NbtCompound.of("" to NbtCompound.of("id" to str("rail"), "properties" to NbtCompound.of("shape" to str("east_west")))))),
            section(4, NbtList.of(NbtCompound.of("Name" to NbtInt(5)), NbtCompound())), // unusable entries → air
        ))
        val c = ChunkNbtParser.parse(nbt, 0, 0)
        assertEquals(
            listOf(
                "minecraft:air", "minecraft:oak_log[axis=y]", "minecraft:lava[level=2]", "minecraft:stone",
                "minecraft:deepslate", "minecraft:tuff", "minecraft:packed_ice", "minecraft:chest[facing=north,waterlogged=false]",
                "minecraft:rail[shape=east_west]",
            ),
            c.states().toList(),
        )
        // index (y*16+z)*16+x: y < 8 is the first half
        assertEquals("minecraft:air", c.blockState(3, 7, 15))
        assertEquals("minecraft:oak_log[axis=y]", c.blockState(3, 8, 0))
        assertEquals("minecraft:lava[level=2]", c.blockState(0, 16, 0))
        assertEquals("minecraft:stone", c.blockState(15, 31, 15))
        assertEquals("minecraft:deepslate", c.blockState(0, 32, 0))
        assertEquals("minecraft:chest[facing=north,waterlogged=false]", c.blockState(0, 63, 0))
        assertEquals("minecraft:air", c.blockState(0, 64, 0))
        assertEquals("minecraft:air", c.blockState(0, 500, 0), "above any section")
    }

    @Test
    fun `decodes multi-bit non-spanning and legacy spanning storage`() {
        val names = (0 until 17).map { "minecraft:b$it" }
        val values = IntArray(4096) { (it * 7 + it / 13) % 17 }
        val bits = PackedIndices.bitsFor(17, 4)
        assertEquals(5, bits)
        val modern = PackedIndices.pack(values, bits)
        assertEquals(342, modern.size)
        val legacy = PackedIndices.packSpanning(values, bits)
        assertEquals(320, legacy.size)

        val modernChunk = ChunkNbtParser.parse(chunk(0, 0, listOf(section(-4, NbtList.ofStrings(names), modern))), 0, 0)
        val legacyRoot = NbtCompound.of(
            "DataVersion" to NbtInt(2230),
            "Level" to NbtCompound.of(
                "xPos" to NbtInt(3), "zPos" to NbtInt(-2), "Status" to str("full"),
                "Sections" to NbtList.of(
                    NbtCompound.of(
                        "Y" to NbtByte(-4),
                        "Palette" to NbtList(NbtType.COMPOUND, names.map { NbtCompound.of("Name" to str(it)) }),
                        "BlockStates" to NbtLongArray(legacy),
                    ),
                ),
            ),
        )
        val legacyChunk = ChunkNbtParser.parse(legacyRoot, 0, 0)
        assertEquals(3, legacyChunk.x)
        assertEquals(-2, legacyChunk.z)
        assertEquals(2230, legacyChunk.dataVersion)
        for (i in listOf(0, 1, 12, 13, 63, 64, 2047, 4095)) {
            val lx = i and 15
            val lz = (i shr 4) and 15
            val y = -64 + (i shr 8)
            assertEquals(names[values[i]], modernChunk.blockState(lx, y, lz), "modern index $i")
            assertEquals(names[values[i]], legacyChunk.blockState(lx, y, lz), "legacy index $i")
        }
    }

    @Test
    fun `readSelected uses one open and one location table read and isolates bad slots`() {
        val file = McaTestWriter.write(temp, 0, 0, mapOf(
            (0 to 0) to McaTestWriter.Chunk(simpleChunk(0, 0, "minecraft:stone"), RegionReader.ZLIB),
            (1 to 0) to McaTestWriter.Raw(5000, 1), // beyond file end
            (2 to 0) to McaTestWriter.Chunk(simpleChunk(5, 5, "minecraft:dirt"), RegionReader.ZLIB), // slot mismatch
            (3 to 0) to McaTestWriter.Chunk(simpleChunk(3, 0, "minecraft:sand"), RegionReader.ZLIB),
        ))
        val reader = RegionReader(file)
        val r = reader.readSelected(listOf(0 to 0, 1 to 0, 2 to 0, 4 to 0, 3 to 0, 0 to 0))
        assertNull(r.headerProblem)
        assertEquals(setOf(0 to 0, 2 to 0, 3 to 0), r.chunks.keys)
        assertEquals(2, r.chunks.getValue(2 to 0).x, "slot position wins over NBT position")
        assertEquals(setOf(1 to 0), r.failures.keys)
        assertTrue("beyond file end" in r.failures.getValue(1 to 0))
        assertEquals(1, reader.openCount)
        assertEquals(1, reader.locationTableReads)
        assertTrue(reader.errors.any { "mismatches file slot" in it })
    }

    @Test
    fun `readSelected reports truncated header and tolerates empty files and empty selection`() {
        val short = temp.resolve("r.0.0.mca")
        Files.write(short, ByteArray(100))
        val reader = RegionReader(short)
        val r = reader.readSelected(listOf(0 to 0, 1 to 1))
        assertTrue(r.chunks.isEmpty() && r.failures.isEmpty())
        assertTrue("shorter than header" in r.headerProblem!!)

        val empty = temp.resolve("r.1.0.mca")
        Files.write(empty, ByteArray(0))
        val e = RegionReader(empty).readSelected(listOf(0 to 0))
        assertNull(e.headerProblem)
        assertTrue(e.chunks.isEmpty())

        val none = RegionReader(short)
        none.readSelected(emptyList())
        assertEquals(0, none.openCount)
        assertFailsWith<IllegalArgumentException> { none.readSelected(listOf(32 to 0)) }
    }

    @Test
    fun `invalid storage lengths fall back to the first palette entry`() {
        val palette = NbtList.ofStrings(listOf("minecraft:stone", "minecraft:dirt", "minecraft:sand"))
        val badLength = ChunkNbtParser.parse(chunk(0, 0, listOf(section(0, palette, LongArray(3) { -1L }))), 0, 0)
        assertEquals("minecraft:stone", badLength.blockState(1, 2, 3))
        val missingData = ChunkNbtParser.parse(chunk(0, 0, listOf(section(0, palette, null))), 0, 0)
        assertEquals("minecraft:stone", missingData.blockState(1, 2, 3))
        // index 15 > palette size → entry 0
        val outOfRange = ChunkNbtParser.parse(chunk(0, 0, listOf(section(0, palette, LongArray(256) { -1L }))), 0, 0)
        assertEquals("minecraft:stone", outOfRange.blockState(0, 0, 0))
        assertNull(PackedIndices.of(4096, 3, 4, LongArray(7)))
    }

    @Test
    fun `decodes biomes and nibble light`() {
        // cells 5 = (y0, z1, x1) and 53 = (y3, z1, x1) use the second palette entry
        val biomeData = PackedIndices.pack(IntArray(64) { if (it == 5 || it == 53) 1 else 0 }, 1)
        val biomes = NbtCompound.of(
            "palette" to NbtList.of(NbtCompound.of("" to str("minecraft:plains")), NbtCompound.of("" to str("cherry_grove"))),
            "data" to NbtLongArray(biomeData),
        )
        val blockLight = ByteArray(2048).also { it[0] = 0x3A } // index0 = 0xA (low), index1 = 0x3 (high)
        val sky = ByteArray(2048) { 0xFF.toByte() }
        val c = ChunkNbtParser.parse(
            chunk(0, 0, listOf(section(0, NbtList.ofStrings(listOf("minecraft:stone")), null, biomes, blockLight, sky))),
            0, 0,
        )
        // biome index 5 = (y/4=0, z/4=1, x/4=1)
        assertEquals("minecraft:cherry_grove", c.biome(4, 0, 4))
        assertEquals("minecraft:plains", c.biome(0, 0, 0))
        assertEquals("minecraft:plains", c.biome(4, 0, 4 + 4))
        assertEquals("minecraft:cherry_grove", c.biome(5, 200, 6), "y above data clamps to nearest section")
        assertEquals(0xA, c.blockLight(0, 0, 0))
        assertEquals(0x3, c.blockLight(1, 0, 0))
        assertEquals(0, c.blockLight(2, 0, 0))
        assertEquals(15, c.skyLight(9, 9, 9))
        assertNull(c.skyLight(0, 40, 0), "no SkyLight array outside stored sections")
        val wrongSize = ChunkNbtParser.parse(
            chunk(0, 0, listOf(section(0, NbtList.ofStrings(listOf("minecraft:stone")), blockLight = ByteArray(100)))), 0, 0,
        )
        assertEquals(0, wrongSize.blockLight(0, 0, 0))
    }

}
