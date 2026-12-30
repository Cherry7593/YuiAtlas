package org.tsl.yuiatlas.core.extract

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SurfaceExtractorTest {

    private val stone = "minecraft:stone"
    private val air = "minecraft:air"
    private val water = "minecraft:water[level=0]"
    private val netherrack = "minecraft:netherrack"
    private val bedrock = "minecraft:bedrock"
    private val endStone = "minecraft:end_stone"

    /** Chunks `cx in xs, cz in zs` whose block at world (x, y, z) is [block]. */
    private fun world(
        xs: IntRange,
        zs: IntRange,
        sections: IntRange,
        biome: String? = null,
        blockLight: NibbleArray? = null,
        skyLight: NibbleArray? = null,
        block: (x: Int, y: Int, z: Int) -> String,
    ): Map<Pair<Int, Int>, ChunkData> {
        val out = LinkedHashMap<Pair<Int, Int>, ChunkData>()
        for (cz in zs) for (cx in xs) {
            val secs = sections.map { sy ->
                ChunkSection.of(sy, biome, blockLight, skyLight) { lx, ly, lz -> block(cx * 16 + lx, sy * 16 + ly, cz * 16 + lz) }
            }
            out[cx to cz] = ChunkData(cx, cz, secs, status = "minecraft:full")
        }
        return out
    }

    /** The superchunk's 4×4 chunks plus the 1-chunk ring. */
    private fun ringRange(sc: Int) = (sc * 4 - 1)..(sc * 4 + 4)

    private data class Block(val x: Int, val y: Int, val z: Int, val state: String, val light: Int, val biome: String)

    /** Flattens sections to world-space blocks and checks structural invariants of the output. */
    private fun blocks(data: SuperChunkData): List<Block> {
        val out = ArrayList<Block>()
        val keys = HashSet<Triple<Int, Int, Int>>()
        for (s in data.sections) {
            assertTrue(s.localCx in 0..3 && s.localCz in 0..3)
            assertTrue(keys.add(Triple(s.localCx, s.localCz, s.sectionY)), "duplicate section")
            assertTrue(s.positions.isNotEmpty(), "empty sections must be omitted")
            assertEquals(s.positions.size, s.states.size)
            assertEquals(s.positions.size, s.lights.size)
            assertEquals(64, s.biomes.size, "biomes are a 4x4x4 grid per section, not per voxel")
            for (i in 1 until s.positions.size) assertTrue(s.positions[i] > s.positions[i - 1], "positions strictly increasing")
            for (i in s.positions.indices) {
                val p = s.positions[i]
                assertTrue(p in 0 until 4096)
                out += Block(
                    data.scX * 64 + s.localCx * 16 + (p and 15),
                    s.sectionY * 16 + (p shr 8),
                    data.scZ * 64 + s.localCz * 16 + ((p shr 4) and 15),
                    s.states[i], s.lights[i].toInt() and 0xFF,
                    s.biomes[(((p shr 8) shr 2) * 4 + (((p shr 4) and 15) shr 2)) * 4 + ((p and 15) shr 2)],
                )
            }
        }
        return out
    }

    /** `lods` always holds the fixed levels 1..4; level 0 is [SuperChunkData.sections]. */
    private fun lod(data: SuperChunkData, level: Int): LodGrid {
        assertEquals(listOf(1, 2, 3, 4), ExtractConfig.LOD_LEVELS.toList())
        return data.lods[level - 1]
    }

    // ---- overworld ----------------------------------------------------------------------------

    @Test
    fun `bulk decode matches random access across word padding invalid references and legacy packing`() {
        val palette = listOf(air, stone, water) + List(16) { "test:block$it" }
        val values = IntArray(ChunkSection.BLOCKS) { it % 32 }
        val modern = PackedIndices.pack(values, 5)
        for (i in modern.indices) modern[i] = modern[i] or (-1L shl 60)
        for (data in listOf(modern, PackedIndices.packSpanning(values, 5))) {
            val packed = PackedIndices.of(values.size, palette.size, 4, data)!!
            val section = ChunkSection(0, palette, packed)
            val decoded = section.decodeIndices()!!
            val view = SurfaceChunk(ChunkData(0, 0, listOf(section)), ExtractConfig(), HashMap())
            val occupied = IntArray(256)
            val opaque = IntArray(256)
            view.fillRows(0, occupied, opaque)
            for (i in values.indices) {
                assertEquals(section.paletteIndex(i), decoded[i].toInt(), "index $i")
                val x = i and 15
                val y = i shr 8
                val z = (i shr 4) and 15
                val state = section.blockState(x, y, z)
                assertEquals(state, view.state(x, y, z))
                assertEquals(state != air, occupied[i shr 4] and (1 shl x) != 0)
                assertEquals(state == stone, opaque[i shr 4] and (1 shl x) != 0)
            }
        }
    }

    @Test
    fun `packed four bit rows preserve X order and reject invalid references`() {
        val values = IntArray(4096) { (it * 7 + it / 16) and 15 }
        val palette = List(11) { "minecraft:block_$it" }
        val indices = PackedIndices.of(4096, palette.size, 4, PackedIndices.pack(values, 4))!!
        val section = ChunkSection(-1, palette, indices)
        val view = SurfaceChunk(ChunkData(0, 0, listOf(section)), ExtractConfig(), HashMap())
        for (i in values.indices) {
            val expected = palette.getOrElse(values[i]) { palette[0] }
            assertEquals(expected, view.state(i and 15, (i shr 8) - 16, (i shr 4) and 15))
        }
    }

    @Test
    fun `row masks match scalar face tests across borders fluids and a mid-section ceiling`() {
        val lava = "minecraft:lava[level=0]"
        val glass = "minecraft:glass"
        val chunks = world(0..1, 0..0, -1..1) { x, y, z ->
            if (y < 0 || x >= 16) stone else when ((x * 17 + y * 11 + z * 7) % 31) {
                in 0..3 -> air
                in 4..9 -> water
                in 10..15 -> lava
                16 -> glass
                else -> stone
            }
        }
        for (dim in Dimension.entries) for (missingAir in listOf(false, true)) {
            val config = ExtractConfig(dim, includeDeepCaves = true, ceilingCutY = 23, missingChunkIsAir = missingAir)
            val max = if (dim == Dimension.NETHER) 22 else 31
            fun state(x: Int, y: Int, z: Int): String {
                val chunk = chunks[(x shr 4) to (z shr 4)] ?: return if (missingAir) air else stone
                if (y < -16 && dim != Dimension.END) return stone
                if (y > max) return air
                return chunk.blockState(x and 15, y, z and 15)
            }
            val expected = HashSet<Triple<Int, Int, Int>>()
            for (y in -16..max) for (z in 0..15) for (x in 0..31) {
                val s = state(x, y, z)
                if (s == air) continue
                fun visible(t: String) = t != stone && !(s == t && (s == lava || s == water))
                if (visible(state(x - 1, y, z)) || visible(state(x + 1, y, z)) ||
                    visible(state(x, y - 1, z)) || visible(state(x, y + 1, z)) ||
                    visible(state(x, y, z - 1)) || visible(state(x, y, z + 1))
                ) expected.add(Triple(x, y, z))
            }
            val actual = blocks(SurfaceExtractor(config).extract(0, 0, chunks))
            assertEquals(expected, actual.mapTo(HashSet()) { Triple(it.x, it.y, it.z) }, config.toString())
        }
    }

    @Test
    fun `missing biome sections choose the nearest edge with ties going down`() {
        val indices = PackedIndices.of(64, 2, 0, longArrayOf(-1L shl 48))
        fun section(y: Int) = ChunkSection(y, emptyList(), null, listOf("bottom$y", "top$y"), indices)
        val chunk = ChunkData(0, 0, listOf(section(2), section(-2)))
        assertEquals("top-2", chunk.biome(0, 0, 0))
        assertEquals("bottom2", chunk.biome(0, 16, 0))
        assertEquals("top2", chunk.biome(0, 100, 0))
        assertEquals("bottom-2", chunk.biome(0, -100, 0))
    }

    @Test
    fun `flat world keeps only the top layer when the ring is supplied`() {
        val chunks = world(ringRange(0), ringRange(0), 0..4, biome = "minecraft:forest", blockLight = NibbleArray.constant(9)) { _, y, _ ->
            if (y <= 63) stone else air
        }
        val data = SurfaceExtractor().extract(0, 0, chunks)
        val b = blocks(data)
        assertEquals(4096, b.size)
        assertTrue(b.all { it.y == 63 && it.state == stone && it.biome == "minecraft:forest" })
        assertTrue(b.all { it.light == 0xF9 }, "sky 15 (default) | block 9")
        assertEquals(16, data.sections.size)
        assertTrue(data.sections.all { it.sectionY == 3 && it.positions.size == 256 })
        assertEquals(
            listOf(0 to 0, 1 to 0, 2 to 0, 3 to 0, 0 to 1),
            data.sections.take(5).map { it.localCx to it.localCz },
            "z-major chunk order",
        )

        assertEquals(listOf(1024, 256, 64, 16), data.lods.map { it.heights.size })
        for (g in data.lods) {
            assertTrue(g.heights.all { it == 63 })
            assertTrue(g.states.all { it == stone })
            assertTrue(g.biomes.all { it == "minecraft:forest" })
            assertTrue(g.lights.all { (it.toInt() and 0xFF) == 0xF9 })
        }
    }

    @Test
    fun `missing neighbour chunks follow the configured policy`() {
        val inner = world(0..3, 0..3, 0..4) { _, y, _ -> if (y <= 63) stone else air }
        val open = blocks(SurfaceExtractor().extract(0, 0, inner))
        // Missing neighbours can expose faces but cannot supply recorded light below the two-block margin.
        assertEquals(4096 + 252 * 2, open.size)
        assertTrue(open.filter { it.y < 63 }.all { it.y >= 61 && (it.x == 0 || it.x == 63 || it.z == 0 || it.z == 63) })

        val closed = blocks(SurfaceExtractor(ExtractConfig(missingChunkIsAir = false)).extract(0, 0, inner))
        assertEquals(4096, closed.size)
    }

    @Test
    fun `adjacent superchunks join without seams or duplicates`() {
        // Step at the superchunk border x = 64: west plateau at y=10, east plateau at y=20.
        val chunks = world(-1..8, -1..4, 0..1) { x, y, _ -> if (y <= (if (x < 64) 10 else 20)) stone else air }
        val extractor = SurfaceExtractor()
        val west = blocks(extractor.extract(0, 0, chunks))
        val east = blocks(extractor.extract(1, 0, chunks))

        assertEquals(4096, west.size, "west side of the cliff is hidden by the east plateau")
        assertTrue(west.all { it.y == 10 && it.x in 0..63 })

        val wall = east.filter { it.y < 20 }
        assertEquals(9 * 64, wall.size, "cliff face y=11..19 emitted once, by the owning superchunk")
        assertTrue(wall.all { it.x == 64 && it.y in 11..19 })
        assertEquals(4096 + 9 * 64, east.size)

        val all = (west + east).map { Triple(it.x, it.y, it.z) }
        assertEquals(all.size, all.toSet().size)
    }

    @Test
    fun `water hides its interior but keeps the seabed`() {
        val kelp = "minecraft:kelp_plant"
        val wetSlab = "minecraft:oak_slab[type=bottom,waterlogged=true]"
        val chunks = world(ringRange(0), ringRange(0), -2..4, skyLight = NibbleArray.constant(0)) { x, y, z ->
            when {
                y <= -20 -> stone
                x == 15 && z == 24 && y in -19..45 -> kelp
                x == 16 && z == 24 && y == 45 -> wetSlab
                y <= 62 -> water
                else -> air
            }
        }
        val data = SurfaceExtractor().extract(0, 0, chunks)
        val b = blocks(data)
        assertEquals(4096, b.count { it.y == -20 && it.state == stone && it.light == 0 })
        assertEquals(4096, b.count { it.state == water })
        assertTrue(b.filter { it.state == water }.all { it.y == 62 })
        assertEquals(65, b.count { it.state == kelp })
        assertEquals(1, b.count { it.state == wetSlab })
        assertTrue(lod(data, 1).heights.all { it == 62 })
        assertTrue(lod(data, 1).states.all { it == water })
    }

    @Test
    fun `lod cells pick the highest column at each level`() {
        val chunks = world(ringRange(0), ringRange(0), 0..5) { x, y, z ->
            val h = if (x == 5 && z == 9) 80 else 63
            if (y <= h) stone else air
        }
        val data = SurfaceExtractor().extract(0, 0, chunks)
        val l1 = lod(data, 1) // 2-block cells, 32×32
        assertEquals(80, l1.heights[(9 / 2) * 32 + 5 / 2])
        assertEquals(63, l1.heights[(9 / 2) * 32 + 6 / 2])
        val l2 = lod(data, 2) // 4-block cells, 16×16
        assertEquals(80, l2.heights[(9 / 4) * 16 + 5 / 4])
        assertEquals(255, l2.heights.count { it == 63 })
        // flat layer minus the tower's covered y=63 block, plus the tower's exposed blocks y=64..80
        assertEquals(4096 - 1 + 17, blocks(data).size)

        assertEquals(listOf(1024, 256, 64, 16), data.lods.map { it.heights.size })
    }

    @Test
    fun `lod ties keep the first z-major column even at negative heights`() {
        val chunks = world(0..0, 0..0, -1..-1) { x, y, z ->
            when {
                y != -3 -> air
                x == 1 && z == 0 -> stone
                x == 0 && z == 1 -> bedrock
                else -> air
            }
        }
        for (grid in SurfaceExtractor().extract(0, 0, chunks).lods) {
            assertEquals(-3, grid.heights[0])
            assertEquals(stone, grid.states[0])
        }
    }

    @Test
    fun `recorded sky requires six air blocks for a floating underlay even with depth culling disabled`() {
        val chunks = world(0..0, 0..0, 0..0, skyLight = NibbleArray.constant(15)) { x, y, _ ->
            when {
                y == 0 -> stone
                y == (if (x < 2) 6 else 7) -> bedrock
                else -> air
            }
        }
        val data = SurfaceExtractor(ExtractConfig(includeDeepCaves = true)).extract(0, 0, chunks)
        val row = lod(data, 1).underlay.filter { it.cell < 32 }
        assertEquals((1..7).toList(), row.map { it.cell })
        assertTrue(row.all { it.deckBottom == 7 && it.groundY == 0 && it.groundState == stone })
    }

    @Test
    fun `empty superchunk yields no sections and empty lod cells`() {
        val data = SurfaceExtractor().extract(5, -3, emptyMap())
        assertEquals(5, data.scX)
        assertEquals(-3, data.scZ)
        assertTrue(data.sections.isEmpty())
        for (g in data.lods) {
            assertTrue(g.heights.all { it == 0 })
            assertTrue(g.states.all { it == air })
            assertTrue(g.biomes.all { it == "minecraft:plains" })
            assertTrue(g.lights.all { it.toInt() == 0 })
        }
    }

    // ---- nether -------------------------------------------------------------------------------

    /** Floor 0..31, open cave 32..111, ceiling 112..122, bedrock roof 123..127; one solid pillar at (20, 20). */
    private fun netherWorld() = world(ringRange(0), ringRange(0), 0..7) { x, y, z ->
        when {
            y >= 123 -> bedrock
            x == 20 && z == 20 -> netherrack
            y <= 31 || y >= 112 -> netherrack
            else -> air
        }
    }

    @Test
    fun `nether only considers blocks below the ceiling cut`() {
        val config = ExtractConfig(dimension = Dimension.NETHER)
        assertEquals(120, config.ceilingCutY)
        val data = SurfaceExtractor(config).extract(0, 0, netherWorld())
        val b = blocks(data)

        assertTrue(b.none { it.state == bedrock }, "bedrock roof is cut away")
        assertTrue(b.all { it.y < 120 })
        assertTrue(b.all { (it.light shr 4) == 0 }, "no sky light in the Nether")
        val flat = b.filterNot { it.x == 20 && it.z == 20 }
        assertEquals(setOf(31, 112, 119), flat.map { it.y }.toSet(), "Nether cave floor is not clipped by the Overworld depth limit")
        assertEquals(4095 * 3, flat.size)
        val pillar = b.filter { it.x == 20 && it.z == 20 }
        assertEquals((32..111).toList() + 119, pillar.map { it.y }.sorted())
        assertTrue(lod(data, 1).heights.all { it == 119 })
        assertTrue(lod(data, 1).states.all { it == netherrack })
    }

    /** Bedrock at y=127 only, ground up to y=59, a 5×5 brick building from y=60 to 63. */
    private fun roofedWorld() = world(ringRange(0), ringRange(0), 0..7) { x, y, z ->
        when {
            y == 127 -> bedrock
            y <= 59 -> netherrack
            y in 60..63 && x in 10..14 && z in 10..14 -> "minecraft:bricks"
            else -> air
        }
    }

    @Test
    fun `nether maps the y60 building and never the y127 bedrock`() {
        val data = SurfaceExtractor(ExtractConfig(dimension = Dimension.NETHER)).extract(0, 0, roofedWorld())
        val b = blocks(data)
        assertTrue(b.none { it.state == bedrock || it.y >= 120 })
        assertEquals(4071, b.count { it.y == 59 && it.state == netherrack })
        assertEquals(25, b.count { it.y == 63 && it.state == "minecraft:bricks" })
        assertEquals(16 * 3, b.count { it.y in 60..62 && it.state == "minecraft:bricks" }, "only the building shell")
        assertEquals(4071 + 25 + 48, b.size)
        assertEquals(63, lod(data, 1).heights[(12 / 2) * 32 + 12 / 2])
        assertEquals(59, lod(data, 1).heights[0])
    }

    @Test
    fun `overworld keeps both a floating ceiling and the ground beneath it`() {
        val data = SurfaceExtractor().extract(0, 0, roofedWorld())
        val b = blocks(data)
        assertEquals(4096, b.count { it.y == 127 && it.state == bedrock }, "floating canopy is kept")
        assertEquals(4071, b.count { it.y == 59 && it.state == netherrack }, "ground under floating canopy is kept")
        assertEquals(25, b.count { it.y == 63 && it.state == "minecraft:bricks" }, "building under floating canopy is kept")
    }

    @Test
    fun `floating platform high above ocean keeps water surface and seabed while hiding deep caves`() {
        // Y=100 grass platform 38 blocks above Y=62 sea level, seabed at Y=55, closed deep cave at Y=10..15.
        val chunks = world(ringRange(0), ringRange(0), 0..6) { x, y, z ->
            when {
                y == 100 && x in 10..50 && z in 10..50 -> "minecraft:grass_block[snowy=false]"
                y in 56..62 -> water
                y in 10..15 && x in 20..30 && z in 20..30 -> air
                y <= 55 -> stone
                else -> air
            }
        }
        val b = blocks(SurfaceExtractor().extract(0, 0, chunks))
        val underCenter = b.filter { it.x == 30 && it.z == 30 }.map { it.y to it.state }.toSet()
        assertEquals(
            setOf(100 to "minecraft:grass_block[snowy=false]", 62 to water, 55 to stone),
            underCenter,
            "platform, ocean surface, and seabed are all kept while the deep cave at y=10..15 stays hidden",
        )
    }

    @Test
    fun `thick high-altitude floating build keeps ground and ocean beneath while mountain and deep caves stay culled`() {
        // 30-block-thick solid aircraft at Y=471..500 above Y=62 sea / Y=55 seabed (with a 40-block deep cavern at Y=-40..-1),
        // alongside a solid mountain at Y=200 with a closed 15-block cave at Y=80..94.
        val zeroSky = NibbleArray.constant(0)
        val chunks = world(ringRange(0), ringRange(0), -3..31, skyLight = zeroSky) { x, y, z ->
            when {
                // Thick solid floating aircraft in x 10..26, z 10..26, y 471..500 (30 blocks thick!)
                x in 10..26 && z in 10..26 && y in 471..500 -> stone
                // Solid mountain in x 38..56, z 38..56 up to Y=200 with a closed cave at Y=80..94 (15 blocks high)
                x in 38..56 && z in 38..56 && y <= 200 -> if (x in 42..52 && z in 42..52 && y in 80..94) air else stone
                // Deep 40-block cavern under the seabed (gapTop = -1 < SEA_LEVEL, skyLight = 0)
                x in 14..22 && z in 14..22 && y in -40..-1 -> air
                y in 56..62 -> water
                y <= 55 -> stone
                else -> air
            }
        }
        val b = blocks(SurfaceExtractor().extract(0, 0, chunks))
        val underAircraft = b.filter { it.x == 18 && it.z == 18 }.map { it.y to it.state }.toSet()
        assertEquals(
            setOf(500 to stone, 471 to stone, 62 to water, 55 to stone),
            underAircraft,
            "30-block-thick aircraft at Y=500 keeps ocean surface and seabed beneath, while deep -40..-1 cavern stays hidden",
        )
        val mountainCave = b.filter { it.x == 47 && it.z == 47 && it.y in 79..95 }
        assertTrue(mountainCave.isEmpty(), "closed mountain cave inside solid Y=200 mountain stays culled (0 extra overhead)")
    }

    @Test
    fun `sky-lit blocks below the depth threshold are always preserved`() {
        // Closed deep cavity at Y=10..15 with real sky light > 0 inside (e.g. sunlit ravine/quarry opening)
        val rawSky = ByteArray(NibbleArray.BYTES)
        for (ly in 0 until 16) for (lz in 0 until 16) for (lx in 0 until 16) {
            val idx = ChunkSection.blockIndex(lx, ly, lz)
            // Give sky light = 6 to the entire section y=0..15
            rawSky[idx shr 1] = 0x66.toByte()
        }
        val litSky = NibbleArray.of(rawSky)!!
        val chunks = LinkedHashMap<Pair<Int, Int>, ChunkData>()
        for (cz in ringRange(0)) for (cx in ringRange(0)) {
            val secs = (0..4).map { sy ->
                ChunkSection.of(sy, skyLight = if (sy == 0) litSky else NibbleArray.constant(0)) { lx, ly, lz ->
                    val wx = cx * 16 + lx
                    val wy = sy * 16 + ly
                    val wz = cz * 16 + lz
                    when {
                        wy > 63 -> air
                        wx in 10..20 && wz in 10..20 && wy in 10..15 -> air
                        else -> stone
                    }
                }
            }
            chunks[cx to cz] = ChunkData(cx, cz, secs, status = "minecraft:full")
        }
        val b = blocks(SurfaceExtractor().extract(0, 0, chunks))
        assertTrue(b.any { it.x == 15 && it.z == 15 && it.y == 9 }, "sky-lit floor below threshold is kept")
    }

    @Test
    fun `missing SkyLight array below a lit section resolves to 0 instead of 15`() {
        // Simulates Paper/Anvil omitting SkyLight on completely dark sections (sy=3 under a Y=100 stadium roof),
        // while the upper section sy=6 carries a SkyLight array.
        val chunks = LinkedHashMap<Pair<Int, Int>, ChunkData>()
        for (cz in ringRange(0)) for (cx in ringRange(0)) {
            val secs = (0..6).map { sy ->
                val sky = if (sy == 6) NibbleArray.constant(15) else null
                ChunkSection.of(sy, skyLight = sky) { _, ly, _ ->
                    val wy = sy * 16 + ly
                    when {
                        wy == 100 -> "minecraft:grass_block[snowy=false]"
                        wy in 56..62 -> water
                        wy <= 55 -> stone
                        else -> air
                    }
                }
            }
            chunks[cx to cz] = ChunkData(cx, cz, secs, status = "minecraft:full")
        }
        val b = blocks(SurfaceExtractor().extract(0, 0, chunks))
        val waterRow = b.filter { it.y == 62 && it.state == water }
        assertEquals(4096, waterRow.size)
        assertTrue(waterRow.all { (it.light shr 4) == 0 }, "dark section with omitted SkyLight must stay in shadow (0), not 15")
    }

    // ---- LOD1..4 floating underlay ------------------------------------------------------------------

    private val grass = "minecraft:grass_block[snowy=false]"
    private val rail = "minecraft:rail[shape=east_west,waterlogged=false]"
    private val leaves = "minecraft:oak_leaves[distance=1,persistent=false,waterlogged=false]"

    /** LOD1 cell index of world column (x, z) inside superchunk (0, 0). */
    private fun cell1(x: Int, z: Int) = (z / 2) * 32 + x / 2

    /** Hollow 20×20 station x,z in 20..39: floor y=100, roof y=106, 5-high interior; ocean (sea y=62) or land below. */
    private fun stationWorld(sky: Int, ocean: Boolean) =
        world(ringRange(0), ringRange(0), 0..7, skyLight = NibbleArray.constant(sky)) { x, y, z ->
            val inside = x in 20..39 && z in 20..39
            val shell = x == 20 || x == 39 || z == 20 || z == 39
            when {
                inside && (y == 100 || y == 106 || (shell && y in 101..105)) -> stone
                ocean && y in 56..62 -> water
                !ocean && y == 64 -> grass
                y <= (if (ocean) 55 else 63) -> stone
                else -> air
            }
        }

    @Test
    fun `wide floating station over ocean records its deck and the sea beneath with or without sky light`() {
        for (sky in listOf(15, 0)) {
            val data = SurfaceExtractor().extract(0, 0, stationWorld(sky, ocean = true))
            val l1 = lod(data, 1)
            val i = cell1(30, 30)
            assertEquals(106, l1.heights[i], "cell top is untouched")
            assertEquals(stone, l1.states[i])
            val u = l1.underlay.single { it.cell == i }
            assertEquals(100, u.deckBottom, "5-high interior is not an open gap; the deck spans floor..roof")
            assertEquals(62, u.groundY)
            assertEquals(water, u.groundState)
            assertEquals(BlockStates.DEFAULT_BIOME, u.groundBiome)
            assertEquals(sky shl 4, u.groundLight.toInt() and 0xFF)
            assertEquals(100, l1.underlay.size, "exactly the 10×10 station cells float")
            assertEquals(l1.underlay.sortedBy { it.cell }, l1.underlay)
            assertEquals(4, lod(data, 4).underlay.size)
            assertTrue(lod(data, 4).underlay.all { it.deckBottom == 100 && it.groundY == 62 })
            assertTrue(l1.underlay.none { it.cell == cell1(10, 10) }, "open ocean is grounded")
        }
    }

    @Test
    fun `wide floating station over land floats with sky light and above the open sky gap without it`() {
        val lit = lod(SurfaceExtractor().extract(0, 0, stationWorld(15, ocean = false)), 2)
        val u = lit.underlay.single { it.cell == (30 / 4) * 16 + 30 / 4 }
        assertEquals(100 to 64, u.deckBottom to u.groundY)
        assertEquals(grass, u.groundState)
        // Dark land gap 65..99 = 35 >= OPEN_SKY_GAP still counts as open sky above sea level.
        val dark = lod(SurfaceExtractor().extract(0, 0, stationWorld(0, ocean = false)), 2)
        assertEquals(lit.underlay.map { it.cell to it.deckBottom to it.groundY }, dark.underlay.map { it.cell to it.deckBottom to it.groundY })
    }

    @Test
    fun `double floating layers keep the sea below a railway that runs under a station`() {
        val chunks = world(ringRange(0), ringRange(0), 0..7, skyLight = NibbleArray.constant(15)) { x, y, z ->
            when {
                x in 20..39 && z in 20..39 && y in 115..120 -> stone
                z in 28..31 && y == 90 -> rail
                z in 28..31 && y == 89 -> stone
                y in 56..62 -> water
                y <= 55 -> stone
                else -> air
            }
        }
        val l1 = lod(SurfaceExtractor().extract(0, 0, chunks), 1)
        val station = l1.underlay.single { it.cell == cell1(30, 30) }
        assertEquals(Triple(115, 62, water), Triple(station.deckBottom, station.groundY, station.groundState))
        val beside = l1.underlay.single { it.cell == cell1(30, 22) }
        assertEquals(115 to 62, beside.deckBottom to beside.groundY)
        val railway = l1.underlay.single { it.cell == cell1(10, 30) }
        assertEquals(Triple(89, 62, water), Triple(railway.deckBottom, railway.groundY, railway.groundState))
        assertEquals(90, l1.heights[cell1(10, 30)])
    }

    @Test
    fun `multi-story floating machine with thick floors and upper water still reaches real sea or hill ground`() {
        val overOcean = world(ringRange(0), ringRange(0), 0..10, skyLight = NibbleArray.constant(15)) { x, y, z ->
            val m = x in 20..39 && z in 20..39
            when {
                m && y in 158..160 -> stone // roof
                m && y in 135..140 -> stone // 6-block thick middle floor (>= SOLID_GROUND_THICKNESS)
                m && y == 115 -> water // upper flushing water stream (y > SEA_LEVEL)
                m && y in 113..114 -> stone
                y in 56..62 -> water
                y <= 55 -> stone
                else -> air
            }
        }
        val oceanCell = lod(SurfaceExtractor().extract(0, 0, overOcean), 1).underlay.single { it.cell == cell1(30, 30) }
        assertEquals(Triple(158, 62, water), Triple(oceanCell.deckBottom, oceanCell.groundY, oceanCell.groundState))

        val overHill = world(ringRange(0), ringRange(0), 0..11, skyLight = NibbleArray.constant(15)) { x, y, z ->
            val m = x in 20..39 && z in 20..39
            when {
                m && y in 170..172 -> stone // roof
                m && y in 140..145 -> stone // thick mid-air floor
                y == 85 -> grass // real hill anchored continuously down through sea level
                y in 51..84 -> stone
                y in 40..50 -> air // sky-lit cavern underneath the anchored hill must not override hill surface
                y <= 39 -> stone
                else -> air
            }
        }
        val hillCell = lod(SurfaceExtractor().extract(0, 0, overHill), 1).underlay.single { it.cell == cell1(30, 30) }
        assertEquals(Triple(170, 85, grass), Triple(hillCell.deckBottom, hillCell.groundY, hillCell.groundState))
    }

    @Test
    fun `grounded hollow house tower and short tree canopy never float`() {
        val chunks = world(ringRange(0), ringRange(0), 0..7, skyLight = NibbleArray.constant(0)) { x, y, z ->
            val house = x in 20..39 && z in 20..39
            val shell = x == 20 || x == 39 || z == 20 || z == 39
            when {
                house && (y == 80 || (shell && y in 64..79)) -> stone // 16-high dark hall, no sky
                x in 50..53 && z in 50..53 && y <= 200 -> stone // solid skyscraper
                x in 4..8 && z in 4..8 && y in 67..68 -> leaves // canopy with a 3-block gap
                x == 6 && z == 6 && y in 64..66 -> "minecraft:oak_log[axis=y]"
                y <= 63 -> stone
                else -> air
            }
        }
        val data = SurfaceExtractor().extract(0, 0, chunks)
        for (g in data.lods) assertTrue(g.underlay.isEmpty(), "no underlay for grounded builds")
        // Even with sky light, a 3-block canopy gap stays grounded.
        val lit = world(ringRange(0), ringRange(0), 0..4, skyLight = NibbleArray.constant(15)) { x, y, z ->
            when {
                x in 4..8 && z in 4..8 && y in 67..68 -> leaves
                y <= 63 -> stone
                else -> air
            }
        }
        for (g in SurfaceExtractor().extract(0, 0, lit).lods) assertTrue(g.underlay.isEmpty())
    }

    @Test
    fun `nether and end never carry underlay records`() {
        assertTrue(SurfaceExtractor(ExtractConfig(dimension = Dimension.NETHER)).extract(0, 0, roofedWorld()).lods.all { it.underlay.isEmpty() })
        val island = world(ringRange(0), ringRange(0), 0..4) { x, y, z -> if (x in 16..47 && z in 16..47 && y in 50..60) endStone else air }
        assertTrue(SurfaceExtractor(ExtractConfig(dimension = Dimension.END)).extract(0, 0, island).lods.all { it.underlay.isEmpty() })
        // The same canopy in the Overworld floats above its ground.
        assertTrue(SurfaceExtractor().extract(0, 0, roofedWorld()).lods.all { it.underlay.isNotEmpty() })
    }

    // ---- config / culling / light ----------------------------------------------------------------

    @Test
    fun `defaults follow the agreed contract`() {
        val c = ExtractConfig()
        assertEquals(28, c.depthBelowSurface)
        assertEquals(false, c.includeDeepCaves)
        assertEquals(120, c.ceilingCutY)
    }

    /** Solid stone up to y=63 with a closed 11³ air cavity at x,z 10..20, y in [cavityY]. */
    private fun cavityWorld(cavityY: IntRange, light: NibbleArray? = null) = world(ringRange(0), ringRange(0), 0..4, blockLight = light) { x, y, z ->
        when {
            y > 63 -> air
            x in 10..20 && z in 10..20 && y in cavityY -> air
            else -> stone
        }
    }

    @Test
    fun `deep caves are dropped by default and kept on request`() {
        val deep = cavityWorld(20..30)
        assertEquals(4096, blocks(SurfaceExtractor().extract(0, 0, deep)).size)
        assertEquals(4096 + 6 * 121, blocks(SurfaceExtractor(ExtractConfig(includeDeepCaves = true)).extract(0, 0, deep)).size)
        // Even within the depth window, dark cavities under a natural rock roof (4+ blocks) are discarded.
        assertEquals(4096, blocks(SurfaceExtractor().extract(0, 0, cavityWorld(36..46))).size)
        assertEquals(4096, blocks(SurfaceExtractor().extract(0, 0, cavityWorld(40..50))).size)
        // Thin roofs (2 blocks below sea level) still act as overhangs: underside and floor survive.
        assertEquals(4096 + 6 * 121, blocks(SurfaceExtractor().extract(0, 0, cavityWorld(51..61))).size)
    }

    @Test
    fun `seabed crust mountain spring and deep seabed lit chamber stay culled`() {
        val zeroSky = NibbleArray.constant(0)
        val litBlk = NibbleArray.constant(9)
        val ocean = world(ringRange(0), ringRange(0), 0..4, skyLight = zeroSky, blockLight = litBlk) { x, y, z ->
            when {
                y <= 9 -> stone
                y in 10..20 && x in 10..20 && z in 10..20 -> air
                y <= 30 -> stone
                y <= 62 -> water
                else -> air
            }
        }
        val ob = blocks(SurfaceExtractor().extract(0, 0, ocean))
        assertTrue(ob.all { it.y >= 30 }, "3-block seabed anchors floor and skips block-light rescue under deep ocean")

        val mtn = world(ringRange(0), ringRange(0), 0..9, skyLight = zeroSky) { x, y, z ->
            when {
                y <= 89 -> stone
                y == 95 && x in 12..18 && z in 12..18 -> water
                y in 90..100 && x in 10..20 && z in 10..20 -> air
                y <= 140 -> stone
                else -> air
            }
        }
        assertEquals(4096, blocks(SurfaceExtractor().extract(0, 0, mtn)).size, "mountain spring above sea level must not expose cave")
    }

    @Test
    fun `block light on visible air preserves the unlit floor only inside the depth window`() {
        // Torch-lit air at y=36 (local y=4); the opaque floor at threshold y=35 has no light of its own.
        val light = NibbleArray.of(ByteArray(NibbleArray.BYTES) { if (it / 128 == 4) 0x99.toByte() else 0 })
        fun floor(cavity: IntRange) = blocks(SurfaceExtractor().extract(0, 0, cavityWorld(cavity, light)))
            .filter { it.x == 15 && it.z == 15 && it.y != 63 }.map { it.y }
        assertEquals(listOf(35), floor(36..46))
        assertTrue(floor(20..30).isEmpty(), "block light cannot rescue a deep closed room")
    }

    @Test
    fun `shaped blocks of the same id do not hide each other`() {
        val slab = "minecraft:oak_slab[type=bottom,waterlogged=false]"
        val chunks = world(ringRange(0), ringRange(0), 0..4) { _, y, _ ->
            when {
                y <= 59 -> stone
                y <= 62 -> slab
                else -> air
            }
        }
        val b = blocks(SurfaceExtractor().extract(0, 0, chunks))
        assertEquals(3 * 4096, b.count { it.state == slab })
    }

    @Test
    fun `light is taken from the voxel itself`() {
        // Local y=0 of every section is block-lit (15), everything else 0.
        val raw = ByteArray(2048) { if (it < 128) 0xFF.toByte() else 0 }
        val chunks = world(ringRange(0), ringRange(0), 0..1, blockLight = NibbleArray.of(raw)) { _, y, _ -> if (y <= 15) stone else air }
        val b = blocks(SurfaceExtractor().extract(0, 0, chunks))
        assertEquals(4096, b.size)
        assertTrue(b.all { it.y == 15 && it.light == 0xF0 }, "sky 15 (default) | own block light 0; the lit air above is ignored")
    }

    @Test
    fun `each section carries exactly 64 biome cells`() {
        val chunks = world(ringRange(0), ringRange(0), 0..4, biome = "minecraft:desert") { _, y, _ -> if (y <= 63) stone else air }
        val data = SurfaceExtractor().extract(0, 0, chunks)
        assertTrue(data.sections.isNotEmpty())
        assertTrue(data.sections.all { it.biomes.size == 64 && it.biomes.all { b -> b == "minecraft:desert" } })
    }

    // ---- end ----------------------------------------------------------------------------------

    @Test
    fun `end keeps floating island undersides and sides`() {
        val chunks = world(ringRange(0), ringRange(0), 0..4) { x, y, z ->
            if (x in 16..47 && z in 16..47 && y in 50..60) endStone else air
        }
        val config = ExtractConfig(dimension = Dimension.END)
        val data = SurfaceExtractor(config).extract(0, 0, chunks)
        val b = blocks(data)
        assertEquals(1024, b.count { it.y == 60 })
        assertEquals(1024, b.count { it.y == 50 })
        assertEquals(124 * 9, b.count { it.y in 51..59 })
        assertEquals(1024 * 2 + 124 * 9, b.size)
        val l1 = lod(data, 1)
        assertEquals(256, l1.heights.count { it == 60 })
        assertEquals(1024 - 256, l1.states.count { it == air }, "void cells stay empty")
    }
}
