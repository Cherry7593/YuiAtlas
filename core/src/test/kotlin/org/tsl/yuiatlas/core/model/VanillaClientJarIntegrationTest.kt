package org.tsl.yuiatlas.core.model

import org.junit.jupiter.api.Assumptions.assumeTrue
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.io.path.createDirectories
import kotlin.io.path.createTempDirectory
import kotlin.io.path.outputStream
import kotlin.io.path.writeBytes
import kotlin.io.path.writeText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * Real-fixture tests against the official 26.4 client jar in `.local-fixtures/mc_client.jar`
 * (git-ignored; tests are skipped when it is absent).
 */
class VanillaClientJarIntegrationTest {
    private fun clientJar(): Path {
        val p = listOf("../.local-fixtures/mc_client.jar", ".local-fixtures/mc_client.jar")
            .map { Paths.get(it).toAbsolutePath().normalize() }
            .firstOrNull { Files.isRegularFile(it) }
        assumeTrue(p != null, "client jar fixture .local-fixtures/mc_client.jar not present")
        return p!!
    }

    private fun BakedBlock.face(d: Direction): List<BakedQuad> = assertNotNull(cubeFaces, "$state not CUBE")[d.ordinal]

    private fun BakedBlock.textures(): Set<String> = quads.map { it.texture }.toSet()

    @Test
    fun `specific vanilla states bake with exact tracks, textures, tints and occlusion`() {
        VanillaResourceBaker.open(clientJar()).use { baker ->
            fun bake(s: String): BakedBlock = baker.bake(s).also { assertTrue(it.resolved, "$s unresolved") }

            bake("minecraft:stone").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertTrue(b.opaqueFull)
                assertEquals(4, b.alternatives.size, "stone has 4 weighted variants (mirrored / y=180)")
                assertEquals(setOf("minecraft:block/stone"), b.textures())
                assertTrue(b.quads.all { it.layer == RenderLayer.SOLID && it.tint == Tint.NONE })
            }

            bake("minecraft:grass_block[snowy=false]").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertTrue(b.opaqueFull)
                val up = b.face(Direction.UP).single()
                assertEquals("minecraft:block/grass_block_top", up.texture)
                assertEquals(Tint.GRASS, up.tint)
                val north = b.face(Direction.NORTH)
                assertEquals(listOf("minecraft:block/grass_block_side", "minecraft:block/grass_block_side_overlay"), north.map { it.texture })
                assertEquals(Tint.NONE, north[0].tint)
                assertEquals(RenderLayer.SOLID, north[0].layer)
                assertEquals(Tint.GRASS, north[1].tint)
                assertEquals(RenderLayer.CUTOUT, north[1].layer)
                assertEquals("minecraft:block/dirt", b.face(Direction.DOWN).single().texture)
            }
            bake("minecraft:grass_block[snowy=true]").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertEquals("minecraft:block/grass_block_snow", b.face(Direction.EAST).first().texture)
            }

            bake("minecraft:oak_log[axis=x]").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertTrue(b.opaqueFull)
                assertEquals("minecraft:block/oak_log_top", b.face(Direction.EAST).single().texture)
                assertEquals("minecraft:block/oak_log_top", b.face(Direction.WEST).single().texture)
                assertEquals("minecraft:block/oak_log", b.face(Direction.UP).single().texture)
            }
            bake("minecraft:oak_log[axis=z]").let { b ->
                assertEquals("minecraft:block/oak_log_top", b.face(Direction.NORTH).single().texture)
            }
            bake("minecraft:furnace[facing=east,lit=false]").let { b ->
                assertEquals("minecraft:block/furnace_front", b.face(Direction.EAST).single().texture)
                assertEquals("minecraft:block/furnace_side", b.face(Direction.NORTH).single().texture)
            }

            bake("minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]").let { b ->
                assertEquals(RenderTrack.CUSTOM, b.track)
                assertFalse(b.opaqueFull)
                assertEquals(setOf("minecraft:block/oak_planks"), b.textures())
                // back of a straight east stair: slab half + step half, both culled against east, neither full
                val east = b.quads.filter { it.cullface == Direction.EAST }
                assertEquals(2, east.size)
                assertTrue(east.none { it.isFullFace })
            }
            bake("minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=true]").let { b ->
                assertEquals(FluidKind.WATER, b.fluid)
            }
            bake("minecraft:oak_slab[type=double,waterlogged=false]").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertTrue(b.opaqueFull)
            }
            bake("minecraft:oak_slab[type=bottom,waterlogged=false]").let { b ->
                assertEquals(RenderTrack.CUSTOM, b.track)
                assertFalse(b.opaqueFull)
                assertTrue(b.quads.all { q -> (0 until 4).all { q.positions[it * 3 + 1] <= 0.5f } })
            }

            bake("minecraft:oak_leaves[distance=1,persistent=false,waterlogged=false]").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertFalse(b.opaqueFull)
                assertTrue(b.quads.all { it.tint == Tint.FOLIAGE && it.layer == RenderLayer.CUTOUT })
            }
            bake("minecraft:spruce_leaves[distance=7,persistent=true,waterlogged=false]").let { b ->
                assertFalse(b.opaqueFull, "noOcclusion")
                assertTrue(b.quads.all { it.tint == Tint.constant(0x619961) && it.layer == RenderLayer.CUTOUT })
            }
            bake("minecraft:birch_leaves[distance=7,persistent=true,waterlogged=false]").let { b ->
                assertTrue(b.quads.all { it.tint == Tint.constant(0x80A755) })
            }

            for (s in listOf("minecraft:packed_ice", "minecraft:blue_ice")) bake(s).let { b ->
                assertEquals(RenderTrack.CUBE, b.track, s)
                assertTrue(b.opaqueFull, s)
                assertTrue(b.quads.all { it.layer == RenderLayer.SOLID }, s)
            }
            bake("minecraft:ice").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertFalse(b.opaqueFull)
                assertTrue(b.quads.all { it.layer == RenderLayer.TRANSLUCENT })
            }
            bake("minecraft:glass").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertFalse(b.opaqueFull)
                // 26.4 glass.json explicitly marks the sprite force_translucent.
                assertTrue(b.quads.all { it.layer == RenderLayer.TRANSLUCENT })
            }

            bake("minecraft:water[level=0]").let { b ->
                assertEquals(RenderTrack.FLUID, b.track); assertEquals(FluidKind.WATER, b.fluid); assertFalse(b.opaqueFull)
            }
            bake("minecraft:lava[level=0]").let { b ->
                assertEquals(RenderTrack.FLUID, b.track); assertEquals(FluidKind.LAVA, b.fluid)
            }
            for (s in listOf("minecraft:air", "minecraft:cave_air", "minecraft:void_air", "minecraft:bubble_column[drag=true]")) {
                assertEquals(RenderTrack.AIR, baker.bake(s).track, s)
            }
            assertEquals(FluidKind.WATER, bake("minecraft:seagrass").fluid)
            assertEquals(RenderTrack.INVISIBLE, bake("minecraft:chest[facing=north,type=single,waterlogged=false]").track)

            bake("minecraft:oak_fence[east=true,north=false,south=false,waterlogged=false,west=false]").let { b ->
                assertEquals(RenderTrack.CUSTOM, b.track)
                assertTrue(b.quads.any { q -> (0 until 4).any { q.positions[it * 3] == 1f } }, "east arm reaches x=1")
                assertFalse(b.quads.any { q -> (0 until 4).any { q.positions[it * 3] == 0f } }, "no west arm")
            }
            bake("minecraft:oak_fence[east=false,north=false,south=false,waterlogged=false,west=false]").let { b ->
                assertTrue(b.quads.all { q -> (0 until 4).all { q.positions[it * 3] in 0.3f..0.7f } }, "post only")
            }
            bake("minecraft:redstone_wire[east=side,north=none,power=15,south=none,west=side]").let { b ->
                val tinted = b.quads.filter { it.tintIndex == 0 }
                assertTrue(tinted.isNotEmpty())
                assertTrue(tinted.all { it.tint == Tint.constant(VanillaTints.redstoneColor(15)) })
            }
            bake("minecraft:short_grass").let { b ->
                assertEquals(RenderTrack.CUSTOM, b.track)
                assertTrue(b.quads.all { it.tint == Tint.GRASS && !it.isFullFace })
            }
            bake("minecraft:pink_petals[facing=north,flower_amount=4]").let { b ->
                assertTrue(b.quads.any { it.tintIndex == 1 && it.tint == Tint.GRASS })
                assertTrue(b.quads.any { it.tintIndex == -1 && it.tint == Tint.NONE })
            }
            bake("minecraft:brown_mushroom_block[down=true,east=true,north=true,south=true,up=true,west=true]").let { b ->
                assertEquals(RenderTrack.CUBE, b.track)
                assertTrue(b.opaqueFull)
                assertTrue(Direction.entries.all { b.face(it).single().texture == "minecraft:block/brown_mushroom_block" })
            }
            bake("minecraft:snow[layers=8]").let { b -> assertTrue(b.opaqueFull) }
            bake("minecraft:snow[layers=1]").let { b -> assertFalse(b.opaqueFull); assertEquals(RenderTrack.CUSTOM, b.track) }
            // 26.x: variant z rotation and Euler element rotation
            assertTrue(bake("minecraft:icicle[attached=false,thickness=tip,vertical_direction=up]").quads.isNotEmpty())
            assertTrue(bake("minecraft:oak_hanging_sign[attached=false,rotation=3,waterlogged=false]").quads.isNotEmpty())
        }
    }

    @Test
    fun `specific states are custom geometry with quads, and slabs and ice cubes are cubes`() {
        VanillaResourceBaker.open(clientJar()).use { baker ->
            for (s in listOf(
                "minecraft:rail[shape=east_west,waterlogged=false]",
                "minecraft:snow",
                "minecraft:smooth_stone_slab[type=top,waterlogged=false]",
                "minecraft:birch_fence[east=true,north=false,south=false,waterlogged=false,west=true]",
                "minecraft:prismarine_brick_stairs[facing=west,half=bottom,shape=straight,waterlogged=false]",
            )) {
                val b = baker.bake(s)
                assertTrue(b.resolved, "$s unresolved")
                assertEquals(RenderTrack.CUSTOM, b.track, s)
                assertTrue(b.quads.isNotEmpty(), "$s has no quads")
                assertFalse(b.opaqueFull, s)
            }
            for (s in listOf("minecraft:packed_ice", "minecraft:blue_ice", "minecraft:smooth_stone_slab[type=double,waterlogged=false]")) {
                val b = baker.bake(s)
                assertEquals(RenderTrack.CUBE, b.track, s)
                assertTrue(b.opaqueFull, s)
                assertEquals(6, b.cubeFaces!!.size, s)
            }
        }
    }

    @Test
    fun `later resource pack zip wins over earlier one for stone png`() {
        val jar = clientJar()
        val tmp = createTempDirectory(Files.createDirectories(Paths.get("build/test-work")), "yuiatlas-order")
        try {
            val a = 0xFF111111.toInt(); val b = 0xFF222222.toInt()
            fun zip(name: String, color: Int): Path = tmp.resolve(name).also { p ->
                ZipOutputStream(p.outputStream()).use { z ->
                    z.putNextEntry(ZipEntry("assets/minecraft/textures/block/stone.png")); z.write(TestPacks.solid(color)); z.closeEntry()
                }
            }
            val za = zip("a.zip", a); val zb = zip("b.zip", b)
            VanillaResourceBaker.open(jar, listOf(za, zb)).use { assertTrue(it.texture("minecraft:block/stone").argb.all { p -> p == b }) }
            VanillaResourceBaker.open(jar, listOf(zb, za)).use { assertTrue(it.texture("minecraft:block/stone").argb.all { p -> p == a }) }
        } finally {
            tmp.toFile().deleteRecursively()
        }
    }

    @Test
    fun `resource pack overlay replaces stone texture (zip) and model (directory)`() {
        val jar = clientJar()
        val tmp = createTempDirectory(Files.createDirectories(Paths.get("build/test-work")), "yuiatlas-pack")
        try {
            val color = 0xFF123456.toInt()
            val zip = tmp.resolve("stone_pack.zip")
            ZipOutputStream(zip.outputStream()).use { z ->
                z.putNextEntry(ZipEntry("pack.mcmeta"))
                z.write("""{"pack":{"pack_format":104,"description":"t"}}""".toByteArray())
                z.closeEntry()
                z.putNextEntry(ZipEntry("assets/minecraft/textures/block/stone.png"))
                z.write(TestPacks.solid(color))
                z.closeEntry()
            }
            val dir = tmp.resolve("model_pack")
            dir.resolve("assets/minecraft/models/block").createDirectories()
            dir.resolve("assets/minecraft/models/block/andesite.json")
                .writeText("""{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/diorite"}}""")
            dir.resolve("pack.mcmeta").writeBytes("{}".toByteArray())

            VanillaResourceBaker.open(jar, listOf(zip, dir)).use { baker ->
                val res = baker.bakeStates(listOf("minecraft:stone", "minecraft:andesite", "minecraft:granite"))
                val stone = res.textures.getValue("minecraft:block/stone")
                assertTrue(stone.present)
                assertTrue(stone.argb.all { it == color }, "overlay stone.png wins")
                assertEquals(color, stone.averageArgb)
                assertEquals(RenderTrack.CUBE, res.blocks.getValue("minecraft:stone").track)
                assertEquals(setOf("minecraft:block/diorite"), res.blocks.getValue("minecraft:andesite").quads.map { it.texture }.toSet())
                assertEquals(setOf("minecraft:block/granite"), res.blocks.getValue("minecraft:granite").quads.map { it.texture }.toSet())
            }
            VanillaResourceBaker.open(jar).use { vanilla ->
                assertFalse(vanilla.texture("minecraft:block/stone").argb.all { it == color }, "vanilla stone untouched")
            }
        } finally {
            tmp.toFile().deleteRecursively()
        }
    }

    @Test
    fun `full client palette bakes completely and agrees with BlockClassifier`() {
        VanillaResourceBaker.open(clientJar()).use { baker ->
            val ids = baker.blockIds()
            assertTrue(ids.size > 1200, "blockstate files: ${ids.size}")
            assertTrue("minecraft:stone" in ids && "minecraft:grass_block" in ids)
            val states = baker.allStates()
            assertTrue(states.size > 10_000, "states: ${states.size}")
            val res = baker.bakeStates(states)
            assertEquals(states.toSet().size, res.blocks.size)
            assertTrue(res.unresolved.isEmpty(), "unresolved: ${res.unresolved.take(20)}")

            val missingTex = res.blocks.values.filter { b -> b.alternatives.any { a -> a.quads.any { it.texture == BakedTexture.MISSING_ID } } }
            assertTrue(missingTex.isEmpty(), "missing sprites: ${missingTex.take(10).map { it.state }}")
            assertTrue(res.textures.values.filter { it.id.startsWith("minecraft:block/") }.all { it.present })
            assertTrue(VanillaResourceBaker.COLORMAPS.all { res.textures.getValue(it).present })

            val mismatches = res.blocks.values.filter { it.opaqueFull != BlockClassifier.isOpaqueFull(it.state) }
            assertTrue(mismatches.isEmpty(), "classifier/baker disagree: ${mismatches.take(20).map { "${it.state} baker=${it.opaqueFull}" }}")
            val airMismatch = res.blocks.values.filter { (it.track == RenderTrack.AIR) != BlockClassifier.isAir(it.state) }
            assertTrue(airMismatch.isEmpty(), "air mismatch: ${airMismatch.take(10).map { it.state }}")
            assertTrue(res.blocks.values.count { it.track == RenderTrack.CUBE } > 1000)
            assertTrue(res.blocks.values.filter { it.track == RenderTrack.CUBE }.all { b -> b.cubeFaces!!.all { it.isNotEmpty() } })
        }
    }
}
