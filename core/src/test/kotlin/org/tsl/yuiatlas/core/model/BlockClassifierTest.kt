package org.tsl.yuiatlas.core.model

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class BlockClassifierTest {
    @Test
    fun `state ids are parsed leniently and canonicalised`() {
        val s = BlockStateId.parse(" Oak_Stairs[ half = top ,facing=east] ")
        assertEquals("minecraft:oak_stairs", s.name)
        assertEquals("minecraft:oak_stairs[facing=east,half=top]", s.canonical)
        assertEquals("minecraft:stone", BlockStateId.parse("stone").canonical)
        assertEquals("mod:thing", BlockStateId.parse("mod:thing[]").canonical)
        assertEquals("minecraft:air", BlockStateId.blockIdOf(""))
        assertEquals("minecraft:grass_block", BlockStateId.blockIdOf("minecraft:grass_block[snowy=false]"))
    }

    @Test
    fun `air includes cave and void air and bubble columns`() {
        for (s in listOf("minecraft:air", "air", "minecraft:cave_air", "minecraft:void_air", "minecraft:bubble_column[drag=true]")) {
            assertTrue(BlockClassifier.isAir(s), s)
        }
        for (s in listOf("minecraft:water[level=0]", "minecraft:stone", "minecraft:barrier", "minecraft:light[level=15,waterlogged=false]")) {
            assertFalse(BlockClassifier.isAir(s), s)
        }
    }

    @Test
    fun `opaque full cubes follow the vanilla table`() {
        val opaque = listOf(
            "minecraft:stone", "minecraft:packed_ice", "minecraft:blue_ice", "minecraft:grass_block[snowy=false]",
            "minecraft:grass_block[snowy=true]", "minecraft:dirt", "minecraft:oak_log[axis=x]", "minecraft:oak_planks",
            "minecraft:smooth_stone_slab[type=double]", "minecraft:oak_slab[type=double,waterlogged=false]", "minecraft:snow[layers=8]", "minecraft:furnace[facing=east,lit=true]",
            "minecraft:brown_mushroom_block[down=true,east=false,north=true,south=true,up=true,west=true]",
            "minecraft:piston[extended=false,facing=up]", "minecraft:deepslate[axis=y]", "minecraft:netherrack",
        )
        for (s in opaque) assertTrue(BlockClassifier.isOpaqueFull(s), s)
        val notOpaque = listOf(
            "minecraft:air", "minecraft:water[level=0]", "minecraft:lava[level=0]", "minecraft:ice", "minecraft:glass",
            "minecraft:oak_leaves[distance=1,persistent=false,waterlogged=false]", "minecraft:spruce_leaves[distance=7,persistent=true,waterlogged=false]",
            "minecraft:oak_slab[type=bottom,waterlogged=false]", "minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]",
            "minecraft:snow[layers=1]", "minecraft:piston[extended=true,facing=up]", "minecraft:short_grass", "minecraft:chest[facing=north,type=single,waterlogged=false]",
            "minecraft:dirt_path", "minecraft:farmland[moisture=7]", "minecraft:barrier", "minecraft:bubble_column[drag=true]",
            "mymod:custom_block", "minecraft:slime_block", "minecraft:honey_block", "minecraft:test_instance_block",
        )
        for (s in notOpaque) assertFalse(BlockClassifier.isOpaqueFull(s), s)
    }

    @Test
    fun `missing properties fall back to vanilla defaults`() {
        assertFalse(BlockClassifier.isOpaqueFull("minecraft:oak_slab"), "default slab type is bottom")
        assertFalse(BlockClassifier.isOpaqueFull("minecraft:snow"), "default layers is 1")
        assertTrue(BlockClassifier.isOpaqueFull("minecraft:piston"), "default piston is retracted")
        assertTrue(BlockClassifier.isOpaqueFull("brown_mushroom_block"))
    }

    @Test
    fun `fluid helpers`() {
        assertTrue(BlockClassifier.isFluidBlock("minecraft:water[level=3]"))
        assertTrue(BlockClassifier.hasWater("minecraft:oak_stairs[facing=east,waterlogged=true]"))
        assertTrue(BlockClassifier.hasWater("minecraft:seagrass"))
        assertFalse(BlockClassifier.hasWater("minecraft:lava"))
        assertTrue(BlockClassifier.isNoOcclusion("oak_leaves"))
    }

    @Test
    fun `classify separates air, opaque full, translucent and cutout`() {
        val expected = mapOf(
            BlockClass.AIR to listOf("minecraft:air", "minecraft:cave_air", "minecraft:void_air", "minecraft:bubble_column[drag=false]"),
            BlockClass.OPAQUE_FULL to listOf(
                "minecraft:stone", "minecraft:packed_ice", "minecraft:blue_ice", "minecraft:oak_slab[type=double,waterlogged=false]",
                "minecraft:snow[layers=8]",
            ),
            BlockClass.TRANSLUCENT to listOf(
                "minecraft:water[level=0]", "minecraft:ice", "minecraft:frosted_ice[age=0]", "minecraft:tinted_glass",
                "minecraft:white_stained_glass", "minecraft:red_stained_glass_pane[east=false,north=false,south=false,waterlogged=false,west=false]",
                "minecraft:nether_portal[axis=x]", "minecraft:honey_block", "minecraft:slime_block",
            ),
            BlockClass.CUTOUT to listOf(
                "minecraft:glass", "minecraft:glass_pane[east=false,north=false,south=false,waterlogged=false,west=false]",
                "minecraft:oak_leaves[distance=1,persistent=false,waterlogged=false]",
                "minecraft:rail[shape=east_west,waterlogged=false]", "minecraft:short_grass", "minecraft:poppy",
                "minecraft:oak_slab[type=bottom,waterlogged=false]", "minecraft:snow[layers=1]", "minecraft:lava[level=0]",
                "mymod:custom_block",
            ),
        )
        for ((cls, states) in expected) for (s in states) assertEquals(cls, BlockClassifier.classify(s), s)
        assertFalse(BlockClassifier.isTranslucent("minecraft:packed_ice"))
        assertFalse(BlockClassifier.isTranslucent("minecraft:blue_ice"))
        assertTrue(BlockClassifier.isCutout("minecraft:glass"))
        assertFalse(BlockClassifier.isCutout("minecraft:stone"))
    }
}
