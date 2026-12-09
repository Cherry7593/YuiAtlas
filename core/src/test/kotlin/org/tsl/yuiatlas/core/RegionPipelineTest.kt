package org.tsl.yuiatlas.core

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.tsl.yuiatlas.core.extract.SurfaceExtractor
import org.tsl.yuiatlas.core.model.VanillaResourceBaker
import org.tsl.yuiatlas.core.nbt.RegionReader
import org.tsl.yuiatlas.core.vmap.*
import java.nio.file.Files
import java.nio.file.Path
import kotlin.random.Random
import kotlin.test.*
import kotlin.time.TimeSource

class RegionPipelineTest {
    @Test fun `real Anvil region to five LODs, ranged readback and resource bake`() {
        val fixtures = Path.of("../.local-fixtures") // Gradle test working directory = core
        val mca = fixtures.resolve("r.0.0.mca"); val jar = fixtures.resolve("mc_client.jar")
        assumeTrue(Files.isRegularFile(mca) && Files.isRegularFile(jar), "local region/client fixtures not installed")
        val start = TimeSource.Monotonic.markNow()
        val reader = RegionReader(mca); val chunks = reader.readAll()
        assertEquals(1024, chunks.size, reader.errors.joinToString())
        // A misplaced xPos in the fixture is recoverable: Anvil slot coordinates are authoritative.
        assertTrue(reader.errors.all { "mismatches file slot" in it }, reader.errors.joinToString())
        val states = chunks.values.flatMap { it.states().toList() }.toSet()
        assertTrue(states.size > 1000, "distinct states: ${states.size}")
        for (id in listOf("rail", "smooth_stone_slab", "birch_fence", "prismarine_brick_stairs"))
            assertTrue(states.any { it.startsWith("minecraft:$id[") }, id)
        println("Anvil: ${chunks.size} chunks, ${states.size} states, ${start.elapsedNow()}")
        withMap { path ->
            val extractor = SurfaceExtractor(); val store = VmapStore(path)
            val extract = TimeSource.Monotonic.markNow()
            val data = List(64) { extractor.extract(it % 8, it / 8, chunks) }
            val write = TimeSource.Monotonic.markNow(); store.putAll(data, 1)
            val entries = store.read { it.readDirectory() }; assertEquals(320, entries.size)
            val size = Files.size(path)
            println("VMAP: $size bytes (${size / 1024.0} KiB); extract=${write - extract}, write=${write.elapsedNow()}")
            store.read { snapshot ->
                for ((lod, slice) in entries.groupBy { it.key.lodLevel }) {
                    assertEquals(64, slice.size)
                    val fetch = TimeSource.Monotonic.markNow()
                    slice.forEach { e -> assertEquals(e.uncompressedSize, snapshot.readEntry(e.dataOffset, e.compressedSize).size) }
                    println("LOD$lod: ${slice.sumOf { it.compressedSize }} bytes, CRC+decompress=${fetch.elapsedNow()}")
                }
            }
            assertTrue(size < 1_200_000, "$size >= 1.2 MB")
            val sample = data.shuffled(Random(390)).take(6)
            fun verify() = store.read { r -> for (s in sample) assertChunk(s, r.readSuperChunk(s.scX, s.scZ)) }
            verify(); store.put(sample.first(), 2); verify()
        }
        val bake = TimeSource.Monotonic.markNow()
        VanillaResourceBaker.open(jar).use { baker ->
            val resources = baker.bakeStates(states)
            assertEquals(states, resources.blocks.keys); assertTrue(resources.unresolved.isEmpty(), "Unresolved: ${resources.unresolved}")
            println("Baked ${resources.blocks.size} states, ${resources.textures.size} textures in ${bake.elapsedNow()}")
        }
    }
}
