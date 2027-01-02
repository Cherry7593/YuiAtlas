package org.tsl.yuiatlas.core.explorer

import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.nbt.McaTestWriter
import org.tsl.yuiatlas.core.nbt.NbtByte
import org.tsl.yuiatlas.core.nbt.NbtByteArray
import org.tsl.yuiatlas.core.nbt.NbtCompound
import org.tsl.yuiatlas.core.nbt.NbtException
import org.tsl.yuiatlas.core.nbt.NbtInt
import org.tsl.yuiatlas.core.nbt.NbtIntArray
import org.tsl.yuiatlas.core.nbt.NbtList
import org.tsl.yuiatlas.core.nbt.NbtLongArray
import org.tsl.yuiatlas.core.nbt.NbtString
import org.tsl.yuiatlas.core.nbt.NbtTag
import org.tsl.yuiatlas.core.nbt.RegionFormatException
import org.tsl.yuiatlas.core.nbt.RegionReader
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class ExplorerExtractorTest {
    private fun box(vararg v: Int) = NbtCompound.of("BB" to NbtIntArray(v))
    private fun start(id: String, vararg more: Pair<String, NbtTag>) = NbtCompound.of("id" to NbtString(id), *more)
    private fun children(vararg pieces: NbtCompound) = "Children" to NbtList.of(*pieces)

    private fun root(vararg starts: Pair<String, NbtTag>, status: String? = "minecraft:full", sections: List<NbtCompound> = emptyList()) =
        NbtCompound(buildMap {
            status?.let { put("Status", NbtString(it)) }
            put("structures", NbtCompound.of("starts" to NbtCompound.of(*starts)))
            put("sections", NbtList.of(*sections.toTypedArray()))
        })

    /** Fills the 64 entries evenly with [entries] in order, so repeats shift the majority. */
    private fun section(y: Int, vararg entries: String): NbtCompound {
        val palette = entries.distinct()
        val fields = linkedMapOf<String, NbtTag>("palette" to NbtList.ofStrings(palette))
        if (palette.size > 1) {
            val bits = 32 - Integer.numberOfLeadingZeros(palette.size - 1)
            val perLong = 64 / bits
            val data = LongArray((64 + perLong - 1) / perLong)
            for (i in 0 until 64) {
                val entry = palette.indexOf(entries[i * entries.size / 64]).toLong()
                data[i / perLong] = data[i / perLong] or (entry shl ((i % perLong) * bits))
            }
            fields["data"] = NbtLongArray(data)
        }
        return NbtCompound.of("Y" to NbtByte(y.toByte()), "biomes" to NbtCompound(fields))
    }

    private fun extract(root: NbtCompound, cx: Int = 0, cz: Int = 0, dimension: Dimension = Dimension.OVERWORLD) =
        ExplorerExtractor.extract(root, cx, cz, dimension)

    @Test
    fun `structure position is the centre of all pieces with fallbacks`() {
        val root = root(
            "a" to start("minecraft:village_plains", children(box(0, 60, 0, 15, 70, 15), box(16, 62, -20, 40, 80, 4))),
            "b" to start("INVALID", children(box(0, 0, 0, 1, 1, 1))),
            "c" to start("minecraft:desert_pyramid", "BB" to NbtIntArray(intArrayOf(100, 60, 200, 120, 80, 220))),
            "Mineshaft" to NbtCompound.of("ChunkX" to NbtInt(-2), "ChunkZ" to NbtInt(3)),
            "mypack:towers/big.one" to NbtCompound(),
            "d" to start("bad id\nminecraft:x"),
        )
        assertEquals(listOf(
            StructureStart("minecraft:village_plains", 20, 70, -3),
            StructureStart("minecraft:desert_pyramid", 110, 70, 210),
            StructureStart("minecraft:mineshaft", -24, 64, 56),
            StructureStart("mypack:towers/big.one", 88, 64, 120),
        ), extract(root, 5, 7).structures)
    }

    @Test
    fun `legacy Level layout is read`() {
        val root = NbtCompound.of("Level" to NbtCompound.of("Status" to NbtString("full"), "Structures" to NbtCompound.of(
            "Starts" to NbtCompound.of("Village" to start("Village", children(box(48, 60, -16, 79, 80, 15)))))))
        assertEquals(listOf(StructureStart("minecraft:village", 63, 70, -1)), extract(root).structures)
    }

    @Test
    fun `proto chunks are not generated yet and yield nothing`() {
        val start = "a" to start("minecraft:igloo", children(box(0, 0, 0, 1, 1, 1)))
        for (status in listOf("minecraft:structure_starts", "minecraft:biomes", "features")) {
            assertEquals(ExplorerChunk.EMPTY, extract(root(start, status = status, sections = listOf(section(4, "minecraft:plains")))))
        }
        assertEquals(1, extract(root(start, status = null)).structures.size)
    }

    @Test
    fun `overworld lists the surface majority plus cave and custom underground biomes`() {
        val root = root(sections = listOf(
            section(-4, "minecraft:deep_dark"),
            section(-1, "minecraft:plains", "terralith:underground_jungle"),
            section(4, "minecraft:lush_caves", "minecraft:lush_caves", "minecraft:river", "terralith:moonlight_grove"),
            section(5, "minecraft:forest"),
            section(-2, "terralith:moonlight_grove"),
        ))
        assertEquals(listOf("minecraft:deep_dark", "minecraft:lush_caves", "minecraft:river", "terralith:underground_jungle"),
            extract(root).biomes)
        assertEquals(listOf("minecraft:lush_caves"), extract(root(sections = listOf(section(2, "minecraft:lush_caves")))).biomes)
    }

    @Test
    fun `nether lists every biome of every section`() {
        val root = root(sections = listOf(section(0, "minecraft:soul_sand_valley"), section(5, "minecraft:nether_wastes", "minecraft:crimson_forest")))
        assertEquals(listOf("minecraft:crimson_forest", "minecraft:nether_wastes", "minecraft:soul_sand_valley"),
            extract(root, dimension = Dimension.NETHER).biomes)
    }

    @Test
    fun `damaged input is rejected instead of looking empty`() {
        val noData = NbtCompound.of("Y" to NbtByte(4), "biomes" to NbtCompound.of("palette" to NbtList.ofStrings(listOf("a", "b"))))
        assertFailsWith<NbtException> { extract(root(sections = listOf(noData))) }
        assertFailsWith<NbtException> { extract(NbtCompound()) }
        assertFailsWith<NbtException> { extract(NbtCompound.of("DataVersion" to NbtInt(4440))) }
        val full = "Status" to NbtString("minecraft:full")
        assertFailsWith<NbtException> { extract(NbtCompound.of(full)) }
        assertFailsWith<NbtException> { extract(NbtCompound.of("Level" to NbtCompound())) }
        assertFailsWith<NbtException> { extract(NbtCompound.of("Status" to NbtInt(1), "sections" to NbtList.of())) }
        assertFailsWith<NbtException> { extract(NbtCompound.of(full, "sections" to NbtInt(1))) }
        assertFailsWith<NbtException> { extract(NbtCompound.of(full, "sections" to NbtList.of(), "structures" to NbtInt(1))) }
        assertFailsWith<NbtException> { extract(root("a" to NbtInt(1))) }
        assertFailsWith<NbtException> { extract(root(sections = listOf(NbtCompound.of("Y" to NbtByte(4), "biomes" to NbtInt(1))))) }
        val outside = NbtCompound.of("Y" to NbtByte(4), "biomes" to NbtCompound.of(
            "palette" to NbtList.ofStrings(listOf("a", "b", "c")), "data" to NbtLongArray(longArrayOf(-1, -1))))
        assertFailsWith<NbtException> { extract(root(sections = listOf(outside))) }
        assertEquals(ExplorerChunk.EMPTY, extract(NbtCompound.of(full, "sections" to NbtList.of())), "an empty chunk is fine")
    }

    @Test
    fun `raw region read keeps only explorer fields and isolates damaged slots`(@TempDir dir: Path) {
        val chunk = NbtCompound.of(
            "Status" to NbtString("minecraft:full"),
            "Heightmaps" to NbtCompound.of("WORLD_SURFACE" to NbtLongArray(LongArray(37))),
            "structures" to NbtCompound.of(
                "References" to NbtCompound.of("minecraft:igloo" to NbtLongArray(longArrayOf(1))),
                "starts" to NbtCompound.of("minecraft:igloo" to start("minecraft:igloo", children(NbtCompound.of(
                    "BB" to NbtIntArray(intArrayOf(0, 0, 0, 2, 2, 2)), "pool_element" to NbtCompound.of("x" to NbtInt(1))))))),
            "sections" to NbtList.of(NbtCompound.of("Y" to NbtByte(4), "SkyLight" to NbtByteArray(ByteArray(2048)),
                "block_states" to NbtCompound.of("palette" to NbtList.ofStrings(listOf("minecraft:stone"))),
                "biomes" to NbtCompound.of("palette" to NbtList.ofStrings(listOf("minecraft:plains"))))),
        )
        val file = McaTestWriter.write(dir, -1, 0, mapOf(
            (0 to 0) to McaTestWriter.Chunk(chunk, RegionReader.ZLIB),
            (1 to 0) to McaTestWriter.Raw(500, 1),
            (2 to 0) to McaTestWriter.Chunk(chunk, RegionReader.LZ4),
        ))
        val asked = ArrayList<Int>()
        val roots = HashMap<Int, NbtCompound>()
        val problems = HashMap<Int, Exception>()
        RegionReader(file).forEachNbt(ExplorerExtractor.FIELDS, { slot, location, _ -> asked += slot; location == 0 || slot != 2 }) { slot, root, problem ->
            if (root != null) roots[slot] = root else problems[slot] = assertNotNull(problem)
        }
        assertEquals((0 until 1024).toList(), asked)
        assertEquals(setOf(0), roots.keys)
        assertEquals(setOf(1), problems.keys)
        val text = roots.getValue(0).toString()
        for (name in listOf("Heightmaps", "References", "pool_element", "SkyLight", "block_states")) assertTrue(name !in text, name)
        assertEquals(ExplorerChunk(listOf(StructureStart("minecraft:igloo", 1, 1, 1)), listOf("minecraft:plains")), extract(roots.getValue(0)))

        Files.write(file, ByteArray(100))
        assertFailsWith<RegionFormatException> { RegionReader(file).forEachNbt(ExplorerExtractor.FIELDS, { _, _, _ -> true }) { _, _, _ -> } }
    }
}
