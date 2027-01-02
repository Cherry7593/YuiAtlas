package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.plugin.ExplorerIndex.Outcome
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.util.concurrent.CancellationException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class ExplorerIndexTest {
    @TempDir lateinit var temp: Path
    private val region get() = temp.resolve("world/region")
    private val db get() = temp.resolve("explorer/world.db")
    private var open: ExplorerIndex? = null
    private val index get() = open ?: ExplorerIndex(db).also { open = it }
    private var clock = 1_600_000_000_000L
    private var chunksRead = 0

    @AfterEach fun tearDown() { open?.close() }

    private fun reopen() { open?.close(); open = null }

    /** Every write gets a new, old enough file time; [times] default to one fixed second. */
    private fun write(rx: Int, rz: Int, chunks: Map<Pair<Int, Int>, ByteArray>, times: Map<Pair<Int, Int>, Int> = chunks.mapValues { 1_500_000_000 }) {
        touch(TestRegions.writeRegion(region, rx, rz, chunks, times))
    }

    private fun touch(file: Path) {
        clock += 10_000
        Files.setLastModifiedTime(file, FileTime.fromMillis(clock))
    }

    private fun scan(checkpoint: () -> Unit = {}): ExplorerIndex.ScanReport {
        chunksRead = 0
        val report = index.scan(region, Dimension.OVERWORLD, { checkpoint(); chunksRead++ })
        chunksRead -= 2 * report.scanned // checkpoints before each region and before its commit
        return report
    }

    private fun structures(id: String, x: Int = 0, z: Int = 0, limit: Int = 100) =
        index.structures(index.revision, id, x, z, limit).map { it.toList() }
    private fun biomes(id: String, x: Int = 0, z: Int = 0, limit: Int = 100) =
        index.biomes(index.revision, id, x, z, limit).map { it.toList() }
    private fun counts() = index.catalog(index.revision).let { c -> (c.structures + c.biomes).associate { it.id to it.count } }

    private val village = "minecraft:village_plains"
    private val tower = "mypack:towers/sky.one"

    @Test
    fun `indexes generated chunks and keeps data pack ids`() {
        write(0, 0, mapOf(
            (0 to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple(5, 70, 6)),
            (1 to 0) to TestRegions.explorerChunk("minecraft:plains"),
            (4 to 0) to TestRegions.explorerChunk("mypack:crystal_forest"),
        ))
        write(-1, -1, mapOf((-1 to -1) to TestRegions.explorerChunk("minecraft:plains", tower to Triple(-9, 80, -4))))
        assertEquals(Outcome.DONE, scan().outcome)
        assertEquals(mapOf(village to 1L, tower to 1L, "minecraft:plains" to 2L, "mypack:crystal_forest" to 1L), counts())
        assertEquals(listOf(listOf(-9, 80, -4)), structures(tower))
        assertEquals(listOf(listOf(-1, -1), listOf(0, 0)), biomes("minecraft:plains"), "one cell per 4x4 chunks, ties by coordinate")
        assertEquals(listOf(listOf(1, 0)), biomes("mypack:crystal_forest"))
        assertEquals(emptyList(), structures("minecraft:igloo"))
        assertTrue(index.complete)
    }

    @Test
    fun `results are the nearest ones within the limit`() {
        write(0, 0, (0..9).associate { (it to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple(it * 16, 70, 0)) })
        scan()
        assertEquals(listOf(listOf(96, 70, 0), listOf(112, 70, 0), listOf(80, 70, 0)), structures(village, x = 101, limit = 3))
        assertEquals(listOf(listOf(2, 0)), biomes("minecraft:plains", x = 10_000, limit = 1))
    }

    @Test
    fun `only changed chunks of changed regions are read and a reopened index continues`() {
        val chunks = (0..9).associate { (it to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple(it * 16, 70, 0)) }
        write(0, 0, chunks)
        write(1, 0, mapOf((32 to 0) to TestRegions.explorerChunk("minecraft:desert")))
        scan()
        val before = index.revision
        reopen()
        assertEquals(before, index.revision)
        assertEquals(0, scan().scanned)
        assertEquals(0, chunksRead)

        // Same content, new file time: the header says no chunk was written.
        touch(region.resolve("r.0.0.mca"))
        assertEquals(1, scan().scanned)
        assertEquals(0, chunksRead)
        assertEquals(before, index.revision, "nothing observable changed")

        write(0, 0, chunks + ((3 to 0) to TestRegions.explorerChunk("minecraft:desert")) - (9 to 0), chunks.mapValues { (k, _) -> if (k == (3 to 0)) 1_500_000_100 else 1_500_000_000 })
        scan()
        assertEquals(1, chunksRead)
        assertNotEquals(before, index.revision)
        assertEquals(8L, counts()[village], "one replaced and one deleted chunk")
        assertEquals(2L, counts()["minecraft:desert"])
    }

    @Test
    fun `cancelled scan keeps finished regions and resumes with the rest`() {
        for (rx in 0..3) write(rx, 0, (0..3).associate { ((rx * 32 + it) to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple((rx * 32 + it) * 16, 70, 0)) })
        var budget = 7 // region checkpoints included: stops inside the second region
        assertFailsWith<CancellationException> { scan { if (budget-- == 0) throw CancellationException() } }
        assertEquals(4L, counts()[village])
        assertFalse(index.complete)
        reopen()
        assertEquals(3, scan().scanned)
        assertEquals(16L, counts()[village])
        assertTrue(index.complete)
    }

    @Test
    fun `damaged input never erases indexed data`() {
        val good = mapOf(
            (0 to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple(1, 70, 1)),
            (8 to 0) to TestRegions.explorerChunk("minecraft:desert", tower to Triple(130, 70, 1)),
        )
        write(0, 0, good)
        scan()
        val expected = counts()
        val file = region.resolve("r.0.0.mca")
        val bytes = Files.readAllBytes(file)

        // One undecodable chunk: the other one is updated, the damaged one keeps its data.
        write(0, 0, good + ((0 to 0) to byteArrayOf(99, 1, 2)) + ((8 to 0) to TestRegions.explorerChunk("minecraft:savanna")), good.mapValues { 1_500_000_200 })
        scan().let { assertEquals(1, it.failedChunks); assertTrue("r.0.0.mca" in it.problem!!, it.problem) }
        assertEquals(mapOf(village to 1L, "minecraft:plains" to 1L, "minecraft:savanna" to 1L), counts())
        assertEquals(1, index.stats().damagedRegions)

        // Repaired: everything is read again.
        Files.write(file, bytes); touch(file)
        scan()
        assertEquals(expected, counts())

        for (broken in listOf(ByteArray(0), ByteArray(500), ByteArray(8192))) {
            Files.write(file, broken); touch(file)
            assertEquals(1, scan().failedRegions, "${broken.size} bytes")
            assertEquals(expected, counts(), "${broken.size} bytes")
        }
        Files.delete(file)
        assertEquals(Outcome.NO_REGIONS, scan().outcome)
        assertEquals(expected, counts(), "an empty folder may be an unmounted world")
        Files.delete(region)
        assertEquals(Outcome.NO_REGIONS, scan().outcome)
        assertEquals(expected, counts())
    }

    @Test
    fun `unreadable chunks are retried although the file did not change`() {
        val external = (0 to 0) to byteArrayOf()
        write(0, 0, mapOf(external, (8 to 0) to TestRegions.explorerChunk("minecraft:desert")))
        val file = region.resolve("r.0.0.mca")
        val bytes = Files.readAllBytes(file)
        bytes[2 * 4096 + 4] = (3 or 0x80).toByte() // body lives in c.0.0.mcc, which is missing
        Files.write(file, bytes); touch(file)
        assertEquals(1, scan().failedChunks)
        assertEquals(1, scan().failedChunks)
        Files.write(region.resolve("c.0.0.mcc"), TestRegions.explorerChunk("minecraft:plains"))
        assertEquals(0, scan().failedChunks)
        assertEquals(setOf("minecraft:plains", "minecraft:desert"), counts().keys)
        assertEquals(0, scan().scanned)
    }

    @Test
    fun `empty chunk data and a garbled location table keep indexed data`() {
        val good = mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple(1, 70, 1)), (8 to 0) to TestRegions.explorerChunk("minecraft:desert"))
        write(0, 0, good)
        scan()
        val expected = counts()
        write(0, 0, good + ((0 to 0) to byteArrayOf(0)), good.mapValues { 1_500_000_300 })
        assertEquals(1, scan().failedChunks)
        assertEquals(expected, counts())
        write(0, 0, mapOf((5 to 5) to byteArrayOf(99)))
        assertEquals(1, scan().failedRegions)
        assertEquals(expected, counts())
    }

    @Test
    fun `data of another folder is recognised and replaced only by real regions`() {
        write(0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple(1, 70, 1))))
        scan()
        assertFalse(index.belongsElsewhere(region))
        val other = Files.createDirectories(temp.resolve("other/region"))
        assertTrue(index.belongsElsewhere(other))
        assertEquals(Outcome.NO_REGIONS, index.scan(other, Dimension.OVERWORLD, {}).outcome)
        assertTrue(index.belongsElsewhere(other))
        TestRegions.writeRegion(other, 3, 3, mapOf((96 to 96) to TestRegions.explorerChunk("minecraft:desert")))
        index.scan(other, Dimension.OVERWORLD, {})
        assertFalse(index.belongsElsewhere(other))
        assertEquals(setOf("minecraft:desert"), counts().keys)
    }

    @Test
    fun `damaged or cancelled scan of another folder keeps the old data`() {
        write(0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:plains", village to Triple(1, 70, 1))))
        scan()
        val expected = counts()
        val other = Files.createDirectories(temp.resolve("other/region"))
        Files.write(other.resolve("r.0.0.mca"), ByteArray(300))
        Files.write(other.resolve("r.0.1.mca"), ByteArray(8192))
        TestRegions.writeRegion(other, 1, 0, mapOf((32 to 0) to byteArrayOf(99)))
        assertEquals(1, index.scan(other, Dimension.OVERWORLD, {}).failedRegions)
        assertTrue(index.belongsElsewhere(other))
        assertEquals(expected, counts())
        TestRegions.writeRegion(other, 2, 0, mapOf((64 to 0) to TestRegions.explorerChunk("minecraft:desert")))
        assertFailsWith<CancellationException> { index.scan(other, Dimension.OVERWORLD, { throw CancellationException() }) }
        assertTrue(index.belongsElsewhere(other))
        assertEquals(expected, counts())
        index.scan(other, Dimension.OVERWORLD, {})
        assertFalse(index.belongsElsewhere(other))
        assertEquals(setOf("minecraft:desert"), counts().keys)
    }

    @Test
    fun `a moved chunk is read again even if time and sector shift cancel out`() {
        fun file(chunk: ByteArray, sector: Int, time: Int) {
            val path = TestRegions.writeRegion(region, 0, 0, mapOf((0 to 0) to chunk), mapOf((0 to 0) to time))
            val bytes = Files.readAllBytes(path)
            val moved = bytes.copyOf(sector * 4096) + bytes.copyOfRange(8192, bytes.size)
            java.nio.ByteBuffer.wrap(moved).putInt(0, (sector shl 8) or 1)
            Files.write(path, moved); touch(path)
        }
        file(TestRegions.explorerChunk("minecraft:plains"), 40, 1_500_000_000)
        scan()
        file(TestRegions.explorerChunk("minecraft:desert"), 9, 1_500_000_256)
        scan()
        assertEquals(setOf("minecraft:desert"), counts().keys)
    }

    @Test
    fun `deleted region is dropped once the folder is readable`() {
        write(0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:plains")))
        write(1, 0, mapOf((32 to 0) to TestRegions.explorerChunk("minecraft:desert")))
        scan()
        Files.delete(region.resolve("r.1.0.mca"))
        scan()
        assertEquals(setOf("minecraft:plains"), counts().keys)
    }

    @Test
    fun `a chunk written within the last seconds is read again next time`() {
        val now = System.currentTimeMillis()
        val file = TestRegions.writeRegion(region, 0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:plains")), mapOf((0 to 0) to (now / 1000).toInt()))
        Files.setLastModifiedTime(file, FileTime.fromMillis(now))
        scan()
        TestRegions.writeRegion(region, 0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:desert")), mapOf((0 to 0) to (now / 1000).toInt()))
        Files.setLastModifiedTime(file, FileTime.fromMillis(now))
        scan()
        assertEquals(setOf("minecraft:desert"), counts().keys)
    }

    @Test
    fun `query of an outdated revision is refused`() {
        write(0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:plains")))
        val old = index.revision
        scan()
        assertFailsWith<ExplorerIndex.StaleRevisionException> { index.catalog(old) }
        assertEquals(1, index.catalog(index.revision).biomes.size)
    }
}
