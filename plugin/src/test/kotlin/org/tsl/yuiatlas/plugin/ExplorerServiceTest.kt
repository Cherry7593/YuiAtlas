package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ExplorerServiceTest {
    @TempDir lateinit var temp: Path
    private val regions = 40

    @Test
    fun `a folder change while running stops serving the old positions`() {
        val nested = temp.resolve("world/dimensions/minecraft/overworld/region")
        val file = TestRegions.writeRegion(nested, 0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:plains")))
        Files.setLastModifiedTime(file, FileTime.fromMillis(1_600_000_000_000))
        service().use { s ->
            fun pass() { assertTrue(s.scan(listOf("world"))); waitFor("pass") { !s.scanning } }
            pass()
            assertTrue(s.world("world") != null)
            val preferred = Files.createDirectories(temp.resolve("world/region"))
            pass()
            assertEquals(null, s.world("world"), "the empty new folder wins, the old data is not its own")
            TestRegions.writeRegion(preferred, 0, 0, mapOf((0 to 0) to TestRegions.explorerChunk("minecraft:desert")))
            pass()
            val world = s.world("world")!!
            assertEquals(listOf("minecraft:desert"), world.catalog(world.index!!.revision).entries.map { it.id })
        }
    }

    @Test
    fun `an unreadable world folder does not break startup`() {
        val world = Files.createDirectories(temp.resolve("world"))
        org.junit.jupiter.api.Assumptions.assumeTrue(world.toFile().setReadable(false) && !Files.isReadable(world))
        try {
            service().use { s -> assertEquals(null, s.world("world")) }
        } finally {
            world.toFile().setReadable(true)
        }
    }

    private fun service(): ExplorerService {
        val store = VmapStore(Files.createDirectories(temp.resolve("maps")).resolve("world.vmap"), Dimension.OVERWORLD)
        val world = AtlasWorld("world", "主世界", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), temp.resolve("world"), store, false, 120)
        return ExplorerService(mapOf("world" to world), temp.resolve("explorer"), ExplorerSettings(true), ExplorerLabels(emptyMap()), {})
    }

    private fun writeWorld() = repeat(regions) { rx ->
        val chunks = (0 until 1024).associate { ((rx * 32 + (it and 31)) to (it shr 5)) to TestRegions.explorerChunk("minecraft:plains") }
        val file = TestRegions.writeRegion(temp.resolve("world/region"), rx, 0, chunks, chunks.mapValues { 1_500_000_000 })
        Files.setLastModifiedTime(file, FileTime.fromMillis(1_600_000_000_000))
    }

    private fun waitFor(what: String, done: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 30_000
        while (!done()) {
            check(System.currentTimeMillis() < deadline) { "timed out: $what" }
            Thread.sleep(1)
        }
    }

    @Test
    fun `stop keeps finished regions pauses updates and scan resumes`() {
        writeWorld()
        service().use { s ->
            assertFalse(s.stop())
            assertTrue(s.scan(listOf("world")))
            assertFalse(s.scan(listOf("world")), "already busy")
            waitFor("first regions") { s.status().single().regionsDone >= 2 }
            assertTrue(s.stop())
            waitFor("stop") { !s.scanning }
            assertTrue(s.paused)
            val partial = s.status().single()
            assertTrue(partial.totals!!.regions in 2 until regions, "${partial.totals.regions}")
            assertFalse(partial.complete)
            assertEquals(ExplorerWorldStatus.State.IDLE, partial.state)

            assertTrue(s.scan(listOf("world")))
            assertFalse(s.paused)
            waitFor("rest") { !s.scanning }
            assertTrue(s.status().single().complete)
            assertEquals(regions, s.status().single().totals!!.regions)
        }
    }

    @Test
    fun `close aborts a running scan quickly and a new generation continues`() {
        writeWorld()
        val first = service()
        first.start()
        waitFor("first region") { first.status().single().regionsDone >= 1 }
        val started = System.nanoTime()
        first.close()
        assertTrue((System.nanoTime() - started) / 1_000_000 < 5_000)
        assertFalse(first.scan(listOf("world")))
        service().use { s ->
            assertTrue(s.status().single().totals!!.regions >= 1)
            s.start()
            waitFor("complete") { s.status().single().complete }
        }
    }
}
