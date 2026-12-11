package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.*
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.*

/** LOD1..4 optional sparse underlay trailer (`docs/vmap-spec-v1.md` §5); vectors mirror `addons/rust/src/vmap/tests.rs`. */
class PayloadUnderlayTest {
    private val stone = "minecraft:stone"
    private val water = "minecraft:water[level=0]"
    private val grass = "minecraft:grass_block[snowy=false]"

    private fun lod4(underlay: List<LodUnderlay> = emptyList()): LodGrid {
        val h = IntArray(16) { 70 }; h[3] = 100; h[9] = 90
        return LodGrid(h, List(16) { stone }, List(16) { "minecraft:plains" }, ByteArray(16) { -16 }, underlay)
    }

    private val records = listOf(
        LodUnderlay(3, 95, 62, water, "minecraft:ocean", 0xe0.toByte()),
        LodUnderlay(9, 90, 64, grass, "minecraft:plains", 0x30),
    )

    @Test fun `trailer is absent for grounded grids and appended after the four columns otherwise`() {
        val plain = Payload.grid(4, lod4(), Palette())
        val p = Palette()
        val raw = Payload.grid(4, lod4(records), p)
        assertContentEquals(plain, raw.copyOf(plain.size))
        val trailer = byteArrayOf(0x55, 2, 3, 5, 33, 1, 1, 0xe0.toByte(), 6, 0, 26, 2, 0, 0x30)
        assertContentEquals(trailer, raw.copyOfRange(plain.size, raw.size))
        assertEquals(listOf(stone, water, grass), p.states.strings, "underlay ground states follow the cell states")
        assertEquals(listOf("minecraft:plains", "minecraft:ocean"), p.biomes.strings)
        val back = Payload.grid(4, raw, p)
        assertEquals(records, back.underlay)
        assertContentEquals(lod4().heights, back.heights)
        assertEquals(emptyList(), Payload.grid(4, plain, p).underlay, "legacy frames decode with no underlay")
    }

    @Test fun `corrupt or trailing underlay bytes are rejected`() {
        val p = Palette()
        val raw = Payload.grid(4, lod4(records), p)
        val tail = raw.size - 14
        fun corrupt(at: Int, v: Int) = raw.copyOf().also { it[tail + at] = v.toByte() }
        for ((at, v) in listOf(0 to 0x56, 1 to 0, 1 to 17, 2 to 16, 8 to 0, 8 to 13, 4 to 0, 5 to 3, 6 to 2)) {
            assertFails("byte $at = $v") { Payload.grid(4, corrupt(at, v), p) }
        }
        assertFails { Payload.grid(4, raw.copyOf(raw.size - 1), p) }
        assertFails { Payload.grid(4, raw + 0.toByte(), p) }
        assertFails { Payload.grid(4, Payload.grid(4, lod4(), p) + 0x55.toByte(), p) }
        val low = LodGrid(IntArray(16) { -524288 }, List(16) { stone }, List(16) { "minecraft:plains" }, ByteArray(16))
        assertFails { Payload.grid(4, Payload.grid(4, low, p) + byteArrayOf(0x55, 1, 0, 1, 1, 0, 0, 0), p) }

        for (bad in listOf(
            records.reversed(),
            listOf(LodUnderlay(16, 60, 50, stone, "minecraft:plains", 0)),
            listOf(LodUnderlay(0, 71, 50, stone, "minecraft:plains", 0)),
            listOf(LodUnderlay(0, 60, 60, stone, "minecraft:plains", 0)),
        )) assertFailsWith<IllegalArgumentException> { Payload.grid(4, lod4(bad), Palette()) }
    }

    @Test fun `underlay-only palette names survive single-file and sharded stores`() {
        val dir = Files.createTempDirectory(Files.createDirectories(Path.of("build/test-work")), "underlay-")
        try {
            val lods = (1..4).map { lod ->
                val n = 4096 shr (2 * lod)
                val u = listOf(LodUnderlay(n - 1, 0, -40, "minecraft:blue_ice", "minecraft:frozen_ocean", 0x7f))
                LodGrid(IntArray(n), List(n) { stone }, List(n) { "minecraft:plains" }, ByteArray(n), u)
            }
            val chunk = SuperChunkData(-1, 2, emptyList(), lods)
            val single = VmapStore(dir.resolve("one.vmap"))
            single.put(chunk, 5)
            assertChunk(chunk, single.readSuperChunk(-1, 2))
            val sharded = ShardedVmapStore(dir.resolve("world"))
            sharded.putAll(listOf(chunk), 5)
            assertChunk(chunk, sharded.readSuperChunk(-1, 2))
            assertTrue("minecraft:blue_ice" in sharded.view().palette.blockStates)
        } finally { dir.toFile().deleteRecursively() }
    }
}
