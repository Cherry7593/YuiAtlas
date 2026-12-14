package org.tsl.yuiatlas.plugin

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

    @Test fun `cancellation during reading or extraction never returns partial region data`() {
        writeFlat(root.resolve("region"), inner8)
        val scanner = scanner(root)
        for (stopAt in listOf(2, inner8.size + 3)) {
            var checks = 0
            assertFailsWith<java.util.concurrent.CancellationException> {
                scanner.scanRegion(0, 0) {
                    if (++checks == stopAt) throw java.util.concurrent.CancellationException()
                }
            }
            assertEquals(stopAt, checks)
        }
        assertEquals(4, scanner.scanRegion(0, 0).superChunks.size)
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
        // The unloaded west neighbour has no recorded light: only the two-block margin survives.
        assertEquals(63 * 2, westWall(b.superChunks.first { it.at(0, 0) }))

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

    @Test fun `halo and disk fallback open each region file once with one location table read`() {
        val dir = root.resolve("region")
        val halo = (-1..32).flatMap { x -> (-1..32).map { z -> x to z } }
            .filter { (x, z) -> x !in 0..31 || z !in 0..31 }
        assertEquals(132, halo.size)
        writeFlat(dir, inner8 + halo)
        val readers = ArrayList<org.tsl.yuiatlas.core.nbt.RegionReader>()
        val s = WorldRegionScanner(root, ExtractConfig(Dimension.OVERWORLD)) { p, o, pool ->
            org.tsl.yuiatlas.core.nbt.RegionReader(p, o, pool).also { readers += it }
        }
        val r = s.scanRegion(0, 0)
        assertTrue(r.errors.isEmpty(), r.errors.joinToString())
        val haloReaders = readers.filter { it.path.fileName.toString() != "r.0.0.mca" }
        assertEquals(8, haloReaders.size)
        for (h in haloReaders) {
            assertEquals(1, h.openCount, h.path.toString())
            assertEquals(1, h.locationTableReads, h.path.toString())
        }
        assertEquals(haloReaders.map { it.path }.toSet().size, haloReaders.size, "one reader per halo file")

        readers.clear()
        val failed = HashSet<Pair<Int, Int>>()
        assertNotNull(s.extractSuperChunk(1, 1, errors = ArrayList(), failed = failed))
        assertTrue(failed.isEmpty())
        assertEquals(1, readers.size, "36-chunk ring lives in a single region file")
        assertEquals(1, readers.single().openCount)
        assertEquals(1, readers.single().locationTableReads)
    }

    @Test fun `overlapping live rings plan one read per file across negative region boundaries`() {
        val rings = (-1..0).flatMap { x -> (-1..0).flatMap { z -> WorldRegionScanner.ring(x, z) } }
        val positions = rings.toSet()
        assertEquals(144, rings.size)
        assertEquals(100, positions.size)
        writeFlat(root.resolve("region"), positions)
        val readers = ArrayList<org.tsl.yuiatlas.core.nbt.RegionReader>()
        val s = WorldRegionScanner(root, ExtractConfig(Dimension.OVERWORLD)) { p, o, pool ->
            org.tsl.yuiatlas.core.nbt.RegionReader(p, o, pool).also { readers += it }
        }
        val reads = s.diskReads(positions)
        assertEquals(4, reads.size)
        assertTrue(readers.isEmpty(), "planning must not perform IO")
        val results = reads.map { it() }
        assertTrue(results.all { it.failures.isEmpty() })
        assertEquals(positions, results.flatMap { it.chunks.keys }.toSet())
        assertEquals(4, readers.map { it.path }.distinct().size)
        assertEquals(4, readers.sumOf { it.openCount })
        assertEquals(4, readers.sumOf { it.locationTableReads })
    }

    @Test fun `main palettes are sorted and deduplicated without halo states`() {
        val dir = root.resolve("region")
        writeRegion(dir, 0, 0, mapOf((0 to 0) to chunkNbt(0, 0), (1 to 0) to chunkNbt(1, 0, GOLD), (2 to 0) to chunkNbt(2, 0)))
        writeFlat(dir, listOf(-1 to 0), "minecraft:dirt")
        assertEquals(listOf(GOLD, TestRegions.STONE), scanner(root).scanRegion(0, 0).sourceStates.toList())
    }

    @Test fun `one corrupt chunk does not poison its neighbours in the same file`() {
        val dir = root.resolve("region")
        writeRegion(dir, 0, 0, mapOf(
            (0 to 0) to chunkNbt(0, 0),
            (1 to 0) to ByteArray(0), // zero-length payload
            (2 to 0) to chunkNbt(2, 0),
        ))
        val errors = ArrayList<String>()
        val failed = HashSet<Pair<Int, Int>>()
        val s = scanner(root)
        assertNull(s.extractSuperChunk(0, 0, errors = errors, failed = failed))
        assertEquals(setOf(1 to 0), failed)
        assertEquals(1, errors.size, errors.joinToString())
        assertNotNull(s.readChunk(0, 0))
        assertNotNull(s.readChunk(2, 0))
        val single = ArrayList<String>()
        assertNull(s.readChunk(1, 0, single))
        assertEquals(1, single.size)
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
}
