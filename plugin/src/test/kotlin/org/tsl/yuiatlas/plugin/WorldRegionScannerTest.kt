package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.plugin.TestRegions.GOLD
import org.tsl.yuiatlas.plugin.TestRegions.blocks
import org.tsl.yuiatlas.plugin.TestRegions.chunk
import org.tsl.yuiatlas.plugin.TestRegions.chunkNbt
import org.tsl.yuiatlas.plugin.TestRegions.writeFlat
import org.tsl.yuiatlas.plugin.TestRegions.writeRegion
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WorldRegionScannerTest {
    private lateinit var root: Path

    @BeforeTest fun setUp() { root = TestRegions.workDir("scanner") }
    @AfterTest fun tearDown() { root.toFile().deleteRecursively() }

    private fun scanner(folder: Path, dimension: Dimension = Dimension.OVERWORLD) =
        WorldRegionScanner(folder, ExtractConfig(dimension))

    private val inner8 = (0..7).flatMap { x -> (0..7).map { z -> x to z } }

    private fun SuperChunkData.at(x: Int, z: Int) = scX == x && scZ == z

    @Test fun `resolves classic, nether, modern and direct region folders`() {
        assertEquals(root.resolve("region"), WorldRegionScanner.regionDirectory(root, Dimension.OVERWORLD))
        Files.createDirectories(root.resolve("DIM-1").resolve("region"))
        assertEquals(root.resolve("DIM-1").resolve("region"), WorldRegionScanner.regionDirectory(root, Dimension.NETHER))
        val modern = root.resolve("dimensions").resolve("minecraft").resolve("the_end").resolve("region")
        Files.createDirectories(modern)
        assertEquals(modern, WorldRegionScanner.regionDirectory(root, Dimension.END))
        val direct = root.resolve("direct")
        writeFlat(direct, listOf(0 to 0))
        assertEquals(direct, WorldRegionScanner.regionDirectory(direct, Dimension.OVERWORLD))
    }

    @Test fun `lists region files sorted and ignores other files`() {
        val dir = root.resolve("region")
        writeFlat(dir, listOf(0 to 0, -32 to 0, 0 to -32))
        Files.writeString(dir.resolve("r.x.0.mca"), "")
        Files.writeString(dir.resolve("notes.txt"), "")
        assertEquals(listOf(-1 to 0, 0 to -1, 0 to 0), scanner(root).regions())
        assertTrue(scanner(root.resolve("missing")).regions().isEmpty())
    }

    @Test fun `region scan reads the halo from neighbour regions`() {
        val withHalo = root.resolve("a")
        val noHalo = root.resolve("b")
        writeFlat(withHalo.resolve("region"), inner8 + (0..7).map { -1 to it })
        writeFlat(noHalo.resolve("region"), inner8)

        val a = scanner(withHalo).scanRegion(0, 0)
        val b = scanner(noHalo).scanRegion(0, 0)
        assertEquals(64, a.chunks)
        assertTrue(a.errors.isEmpty(), a.errors.joinToString())
        assertEquals(setOf(0 to 0, 1 to 0, 0 to 1, 1 to 1), a.superChunks.map { it.scX to it.scZ }.toSet())

        // Column x = 0 below the surface faces west: hidden by the neighbour region, exposed without it.
        fun westWall(d: SuperChunkData) = blocks(d).count { it.x == 0 && it.y < 15 && it.z in 1..63 }
        val sa = a.superChunks.first { it.at(0, 0) }
        assertEquals(0, westWall(sa))
        assertEquals(63 * 15, westWall(b.superChunks.first { it.at(0, 0) }))

        // The per-superchunk path reads the same ring and produces the same shell.
        val single = assertNotNull(scanner(withHalo).extractSuperChunk(0, 0))
        assertEquals(blocks(sa).toSet(), blocks(single).toSet())
    }

    @Test fun `live chunks override disk and empty superchunks are skipped`() {
        writeFlat(root.resolve("region"), (0..3).flatMap { x -> (0..3).map { z -> x to z } })
        val sc = scanner(root)
        val d = assertNotNull(sc.extractSuperChunk(0, 0, mapOf((0 to 0) to chunk(0, 0, GOLD))))
        val bs = blocks(d)
        assertTrue(bs.any { it.state == GOLD && it.x < 16 && it.z < 16 })
        assertTrue(bs.none { it.state == GOLD && (it.x >= 16 || it.z >= 16) })
        assertTrue(bs.any { it.state == TestRegions.STONE && it.x >= 16 })
        assertNull(sc.extractSuperChunk(5, 5))
        // A chunk that only exists in memory (not saved yet) still renders.
        assertNotNull(sc.extractSuperChunk(9, 9, mapOf((36 to 36) to chunk(36, 36, GOLD))))
    }

    @Test fun `corrupt chunks are reported and withhold only the superchunks they touch`() {
        writeRegion(
            root.resolve("region"), 0, 0,
            mapOf((0 to 0) to chunkNbt(0, 0), (1 to 0) to byteArrayOf(1, 2, 3, 4), (8 to 8) to chunkNbt(8, 8)),
        )
        val r = scanner(root).scanRegion(0, 0)
        assertEquals(2, r.chunks)
        assertEquals(1, r.errors.size, r.errors.joinToString())
        assertEquals(setOf(1 to 0), r.failedChunks)
        assertEquals(1, r.withheld, "superchunk (0,0) would be rendered without its corrupt chunk")
        assertEquals(listOf(2 to 2), r.superChunks.map { it.scX to it.scZ })

        // Legacy call (no failure set): unreadable chunks are treated as absent.
        val errors = ArrayList<String>()
        assertNotNull(scanner(root).extractSuperChunk(0, 0, errors = errors))
        assertEquals(1, errors.size, errors.joinToString())
        // Strict call: nothing is extracted and the unreadable chunk is reported.
        val failed = HashSet<Pair<Int, Int>>()
        assertNull(scanner(root).extractSuperChunk(0, 0, errors = ArrayList(), failed = failed))
        assertEquals(setOf(1 to 0), failed)
        assertNull(scanner(root).readChunk(1, 0))
    }

    @Test fun `slot corrections are valid chunks, not failures`() {
        // Slot (1,0) stores NBT claiming position (5,0): RegionReader corrects it to the file slot.
        writeRegion(root.resolve("region"), 0, 0, mapOf((0 to 0) to chunkNbt(0, 0), (1 to 0) to chunkNbt(5, 0, GOLD)))
        val r = scanner(root).scanRegion(0, 0)
        assertEquals(2, r.chunks)
        assertTrue(r.errors.isEmpty(), r.errors.joinToString())
        assertTrue(r.failedChunks.isEmpty())
        assertEquals(0, r.withheld)
        assertTrue(blocks(r.superChunks.single()).any { it.state == GOLD && it.x / 16 == 1 })

        val errors = ArrayList<String>()
        val failed = HashSet<Pair<Int, Int>>()
        val d = assertNotNull(scanner(root).extractSuperChunk(0, 0, errors = errors, failed = failed))
        assertTrue(errors.isEmpty() && failed.isEmpty(), errors.joinToString())
        assertTrue(blocks(d).any { it.state == GOLD && it.x / 16 == 1 })
    }

    @Test fun `truncated region files are unreadable, not absent`() {
        val dir = root.resolve("region")
        writeFlat(dir, (0..3).flatMap { x -> (0..3).map { z -> x to z } })
        Files.write(dir.resolve("r.-1.0.mca"), ByteArray(100)) // west neighbour: shorter than the header

        val failed = HashSet<Pair<Int, Int>>()
        val errors = ArrayList<String>()
        assertNull(scanner(root).extractSuperChunk(0, 0, errors = errors, failed = failed))
        assertEquals((0..4).map { -1 to it }.toSet(), failed, "halo chunks of the truncated neighbour")
        assertTrue(errors.all { "shorter than header" in it }, errors.joinToString())

        val r = scanner(root).scanRegion(0, 0)
        assertEquals(1, r.withheld)
        assertTrue(r.superChunks.isEmpty())
        assertFailsWith<IOException> { scanner(root).scanRegion(-1, 0) }
    }

    @Test fun `real region fixture scans when installed`() {
        val fixture = Path.of("../.local-fixtures/r.0.0.mca") // Gradle test working directory = plugin
        assumeTrue(Files.isRegularFile(fixture), "local region fixture not installed")
        val world = root.resolve("real")
        Files.createDirectories(world.resolve("region"))
        Files.copy(fixture, world.resolve("region").resolve("r.0.0.mca"))
        val r = scanner(world).scanRegion(0, 0)
        assertEquals(1024, r.chunks)
        assertEquals(64, r.superChunks.size)
        assertTrue(r.superChunks.all { it.lods.size == 4 })
        assertTrue(r.superChunks.any { it.sections.isNotEmpty() })
    }
}
