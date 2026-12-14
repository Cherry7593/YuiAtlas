package org.tsl.yuiatlas.core.model

import org.tsl.yuiatlas.core.model.TestPacks.vertex
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class VanillaResourceBakerTest {
    private val gray = 0xFF808080.toInt()

    private fun assertNear(expected: Float, actual: Float, msg: String = "") =
        assertTrue(abs(expected - actual) <= 1e-4f, "$msg expected $expected but was $actual")

    private fun baker(b: TestPacks.Builder) = VanillaResourceBaker(b.build())

    private fun cubePack() = TestPacks.Builder().withCubeTemplates()
        .blockstate("test_cube", """{"variants":{"":{"model":"minecraft:block/test_cube"}}}""")
        .model("block/test_cube", """{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/test_tex"}}""")
        .texture("block/test_tex", TestPacks.solid(gray))

    @Test
    fun `cube_all bakes to a greedy-meshable opaque cube with vanilla vertex order and uvs`() {
        baker(cubePack()).use { baker ->
            val b = baker.bake("test_cube")
            assertEquals("minecraft:test_cube", b.state)
            assertEquals(RenderTrack.CUBE, b.track)
            assertTrue(b.opaqueFull)
            assertTrue(b.resolved)
            assertEquals(6, b.quads.size)
            assertTrue(b.quads.all { it.layer == RenderLayer.SOLID && it.texture == "minecraft:block/test_tex" })
            assertTrue(b.quads.all { it.cullface == it.direction && it.isFullFace && it.tint == Tint.NONE })
            val faces = assertNotNull(b.cubeFaces)
            Direction.entries.forEach { assertEquals(1, faces[it.ordinal].size, "face $it") }

            val north = b.quads.single { it.direction == Direction.NORTH }
            assertContentEquals(floatArrayOf(1f, 1f, 0f, 1f, 0f, 0f, 0f, 0f, 0f, 0f, 1f, 0f), north.positions)
            assertContentEquals(floatArrayOf(0f, 0f, 0f, 1f, 1f, 1f, 1f, 0f), north.uvs)
            val up = b.quads.single { it.direction == Direction.UP }
            for (i in 0 until 4) {
                val (x, _, z) = up.vertex(i)
                assertNear(x, up.uvs[i * 2]); assertNear(z, up.uvs[i * 2 + 1])
            }
        }
    }

    private fun halfSlabPack() = TestPacks.Builder()
        .model(
            "block/half",
            """
            {"textures":{"t":"block/test_tex"},"elements":[{"from":[0,0,0],"to":[16,8,16],"faces":{
              "up":{"texture":"#t"},"north":{"texture":"#t","cullface":"north"}}}]}
            """.trimIndent(),
        )
        .blockstate(
            "test_rot",
            """
            {"variants":{
              "facing=east":{"model":"block/half","y":90,"uvlock":true},
              "facing=west":{"model":"block/half","y":90},
              "facing=up":{"model":"block/half","x":90}}}
            """.trimIndent(),
        )
        .texture("block/test_tex", TestPacks.solid(gray))

    @Test
    fun `uvlock keeps the top texture world aligned after y rotation`() {
        baker(halfSlabPack()).use { baker ->
            val b = baker.bake("minecraft:test_rot[facing=east]")
            assertEquals(RenderTrack.CUSTOM, b.track)
            val up = b.quads.single { it.direction == Direction.UP }
            for (i in 0 until 4) {
                val (x, y, z) = up.vertex(i)
                assertNear(0.5f, y)
                assertNear(x, up.uvs[i * 2], "u==x"); assertNear(z, up.uvs[i * 2 + 1], "v==z")
            }
            val side = b.quads.single { it.direction == Direction.EAST }
            assertEquals(Direction.EAST, side.cullface, "north cullface rotated by y=90")
        }
    }

    @Test
    fun `without uvlock the texture rotates with the model`() {
        baker(halfSlabPack()).use { baker ->
            val up = baker.bake("minecraft:test_rot[facing=west]").quads.single { it.direction == Direction.UP }
            for (i in 0 until 4) {
                val (x, _, z) = up.vertex(i)
                assertNear(z, up.uvs[i * 2], "u==z"); assertNear(1f - x, up.uvs[i * 2 + 1], "v==1-x")
            }
        }
    }

    @Test
    fun `x rotation maps up to north and north to down`() {
        baker(halfSlabPack()).use { baker ->
            val b = baker.bake("minecraft:test_rot[facing=up]")
            val dirs = b.quads.map { it.direction }.toSet()
            assertEquals(setOf(Direction.NORTH, Direction.DOWN), dirs)
            assertEquals(Direction.DOWN, b.quads.single { it.direction == Direction.DOWN }.cullface)
        }
    }

    @Test
    fun `rescaled 45 degree element reaches block corners like vanilla cross`() {
        val pack = TestPacks.Builder()
            .model(
                "block/diag",
                """
                {"textures":{"t":"block/test_tex"},"elements":[{"from":[0.8,0,8],"to":[15.2,16,8],
                  "rotation":{"origin":[8,8,8],"axis":"y","angle":45,"rescale":true},
                  "faces":{"north":{"texture":"#t"}}}]}
                """.trimIndent(),
            )
            .blockstate("test_diag", """{"variants":{"":{"model":"block/diag"}}}""")
            .texture("block/test_tex", TestPacks.solid(gray))
        baker(pack).use { baker ->
            val q = baker.bake("test_diag").quads.single()
            val (x0, y0, z0) = q.vertex(0)
            assertNear(0.95f, x0); assertNear(1f, y0); assertNear(0.05f, z0)
            val (x2, y2, z2) = q.vertex(2)
            assertNear(0.05f, x2); assertNear(0f, y2); assertNear(0.95f, z2)
            assertFalse(q.isFullFace)
        }
    }

    @Test
    fun `euler xyz element rotation applies x then y then z`() {
        val pack = TestPacks.Builder()
            .model(
                "block/euler",
                """
                {"textures":{"t":"block/test_tex"},"elements":[{"from":[0,0,0],"to":[16,16,16],
                  "rotation":{"origin":[8,8,8],"x":90,"y":90},
                  "faces":{"up":{"texture":"#t"}}}]}
                """.trimIndent(),
            )
            .blockstate("test_euler", """{"variants":{"":{"model":"block/euler"}}}""")
            .texture("block/test_tex", TestPacks.solid(gray))
        baker(pack).use { baker ->
            // Rx(+90) maps +Y to +Z, then Ry(+90) maps +Z to +X.
            assertEquals(Direction.EAST, baker.bake("test_euler").quads.single().direction)
        }
    }

    private fun multipartPack(): TestPacks.Builder {
        val b = TestPacks.Builder()
        for (n in listOf("a", "b", "c", "d", "e")) {
            b.model(
                "block/mp_$n",
                """{"textures":{"t":"block/mp_$n"},"elements":[{"from":[0,0,0],"to":[16,1,16],"faces":{"up":{"texture":"#t"}}}]}""",
            )
            b.texture("block/mp_$n", TestPacks.solid(gray))
        }
        return b.blockstate(
            "test_mp",
            """
            {"multipart":[
              {"apply":{"model":"block/mp_a"}},
              {"when":{"north":"!true"},"apply":{"model":"block/mp_b"}},
              {"when":{"OR":[{"east":"true"},{"south":"true"}]},"apply":{"model":"block/mp_c"}},
              {"when":{"AND":[{"east":"true"},{"west":"low|tall"}]},"apply":{"model":"block/mp_d"}},
              {"when":{"west":"none"},"apply":[{"model":"block/mp_e","weight":3},{"model":"block/mp_a"}]}
            ]}
            """.trimIndent(),
        )
    }

    @Test
    fun `multipart evaluates negation, alternatives, OR and AND`() {
        baker(multipartPack()).use { baker ->
            fun textures(state: String) = baker.bake(state).quads.map { it.texture.substringAfterLast('_') }.toSet()
            assertEquals(setOf("a", "b", "c", "d"), textures("test_mp[east=true,north=false,south=false,west=tall]"))
            assertEquals(setOf("a", "e"), textures("test_mp[east=false,north=true,south=false,west=none]"))
            assertEquals(setOf("a", "b", "c"), textures("test_mp[east=false,north=false,south=true,west=low]"))
            // booleans referenced only as "true" are completed with "false"
            assertEquals(2 * 2 * 2 * 3, baker.statesOf("minecraft:test_mp").size)
        }
    }

    @Test
    fun `multipart enumeration checks remaining budget before multiplication`() {
        assertTrue(VanillaResourceBaker.canEnumerate(listOf(64, 64)))
        assertTrue(!VanillaResourceBaker.canEnumerate(listOf(64, 65)))
        assertTrue(!VanillaResourceBaker.canEnumerate(List(64) { 2 }))
    }

    @Test
    fun `multipart requires guaranteed coverage across weighted choices and combines independent parts`() {
        val pack = cubePack()
            .model("block/empty", """{"elements":[]}""")
            .blockstate("test_coverage", """{"multipart":[
              {"apply":[{"model":"block/test_cube","weight":3},{"model":"block/empty"}]},
              {"when":{"solid":"true"},"apply":{"model":"block/test_cube"}}
            ]}""")
        baker(pack).use { baker ->
            val optional = baker.bake("test_coverage[solid=false]")
            assertEquals(listOf(3, 1), optional.parts.single().map { it.weight })
            assertEquals(6, optional.quads.size)
            assertEquals(RenderTrack.CUSTOM, optional.track)
            assertFalse(optional.opaqueFull)

            val guaranteed = baker.bake("test_coverage[solid=true]")
            assertEquals(12, guaranteed.quads.size)
            assertEquals(RenderTrack.CUBE, guaranteed.track)
            assertTrue(guaranteed.opaqueFull)
        }
    }

    @Test
    fun `multipart keeps every part with its weighted variants`() {
        baker(multipartPack()).use { baker ->
            val b = baker.bake("test_mp[east=false,north=true,south=false,west=none]")
            // matching parts: always-on `a`, and the weighted `e|a` part
            assertEquals(2, b.parts.size)
            assertEquals(listOf(1), b.parts[0].map { it.weight })
            assertEquals(listOf(3, 1), b.parts[1].map { it.weight })
            assertEquals(listOf("mp_e"), b.parts[1][0].quads.map { it.texture.substringAfterLast('/') })
            assertEquals(listOf("mp_a"), b.parts[1][1].quads.map { it.texture.substringAfterLast('/') })
            assertEquals(setOf("mp_a", "mp_e"), b.quads.map { it.texture.substringAfterLast('/') }.toSet(), "primary = first of each part")
            assertTrue(baker.bake("test_cube").parts.isEmpty())
        }
    }

    @Test
    fun `json is compact, dedupes png bytes and quads, and keeps multipart parts`() {
        val pack = multipartPack()
            .texture("block/mp_dup", TestPacks.solid(gray)) // byte-identical to the other gray textures
            .model("block/dup", """{"textures":{"t":"block/mp_dup"},"elements":[{"from":[0,0,0],"to":[16,1,16],"faces":{"up":{"texture":"#t"}}}]}""")
            .blockstate("test_dup", """{"variants":{"":{"model":"block/dup"}}}""")
        baker(pack).use { baker ->
            val res = baker.bakeStates(listOf("test_mp[east=false,north=true,south=false,west=none]", "test_dup"))
            val root = com.google.gson.JsonParser.parseString(BakedResourcesJson.toJson(res)).asJsonObject
            assertEquals(BakedResourcesJson.FORMAT, root["format"].asString)
            val textures = root["textures"].asJsonObject
            val pngs = root["pngs"].asJsonArray
            assertEquals(res.textures.size, textures.size())
            assertTrue(pngs.size() < textures.size(), "png table is de-duplicated")
            assertEquals(pngs.map { it.asString }.toSet().size, pngs.size(), "no duplicate png entries")
            assertEquals(
                textures["minecraft:block/mp_a"].asJsonObject["png"].asInt,
                textures["minecraft:block/mp_dup"].asJsonObject["png"].asInt,
            )
            val text = root.toString()
            assertFalse(text.contains("\"frames\"") || text.contains("\"argb\""), "no pixel arrays")
            val blocks = root["blocks"].asJsonObject
            val mp = blocks["test_mp[east=false,north=true,south=false,west=none]"].asJsonObject
            assertFalse(mp.has("a"), "multipart quads are not repeated as alternatives")
            val parts = mp["m"].asJsonArray
            assertEquals(2, parts.size())
            assertEquals(listOf(3, 1), parts[1].asJsonArray.map { it.asJsonArray[0].asInt })
            assertEquals("custom", mp["t"].asString)
            val dup = blocks["test_dup"].asJsonObject
            assertEquals(1, dup["a"].asJsonArray.size())
            // every referenced quad index exists, and the quad of test_dup is not stored twice
            val quads = root["quads"].asJsonArray
            val used = HashSet<Int>()
            fun collect(w: com.google.gson.JsonArray) = w.forEach { e -> e.asJsonArray[1].asJsonArray.forEach { used += it.asInt } }
            collect(dup["a"].asJsonArray); parts.forEach { collect(it.asJsonArray) }
            assertTrue(used.all { it in 0 until quads.size() })
            assertEquals(quads.size(), quads.map { it.toString() }.toSet().size, "quad table has no duplicates")
        }
    }

    private fun workDir(): Path =
        Files.createTempDirectory(Files.createDirectories(Paths.get("build/test-work")), "baker")

    private fun writeZip(path: Path, files: Map<String, ByteArray>) {
        ZipOutputStream(Files.newOutputStream(path)).use { z ->
            for ((n, b) in files) { z.putNextEntry(ZipEntry(n)); z.write(b); z.closeEntry() }
        }
    }

    @Test
    fun `open applies resource packs in order so the last pack wins over earlier packs and the jar`() {
        val dir = workDir()
        try {
            val red = 0xFFFF0000.toInt(); val green = 0xFF00FF00.toInt(); val blue = 0xFF0000FF.toInt()
            val jar = dir.resolve("client.jar")
            writeZip(jar, cubePack().files)
            val tex = "assets/minecraft/textures/block/test_tex.png"
            val first = dir.resolve("first.zip"); writeZip(first, mapOf(tex to TestPacks.solid(red)))
            val second = dir.resolve("second.zip"); writeZip(second, mapOf(tex to TestPacks.solid(green)))
            val third = dir.resolve("third"); Files.createDirectories(third.resolve("assets/minecraft/textures/block"))
            Files.write(third.resolve(tex), TestPacks.solid(blue))

            fun color(vararg packs: Path) = VanillaResourceBaker.open(jar, packs.toList()).use { it.texture("minecraft:block/test_tex").argb[0] }
            assertEquals(gray, VanillaResourceBaker.open(jar).use { it.texture("minecraft:block/test_tex").argb[0] })
            assertEquals(red, color(first))
            assertEquals(green, color(first, second), "later pack overrides earlier pack")
            assertEquals(red, color(second, first))
            assertEquals(blue, color(first, second, third))
        } finally {
            dir.toFile().deleteRecursively()
        }
    }

    @Test
    fun `texture slot inheritance resolves references and force_translucent materials`() {
        val pack = TestPacks.Builder()
            .model(
                "block/parent_tpl",
                """
                {"textures":{"a":"#b","particle":"#a"},"elements":[{"from":[0,0,0],"to":[16,16,16],"faces":{
                  "up":{"texture":"#a","tintindex":0}}}]}
                """.trimIndent(),
            )
            .model("block/child", """{"parent":"block/parent_tpl","textures":{"b":{"sprite":"block/glassy","force_translucent":true}}}""")
            .model("block/child_plain", """{"parent":"block/parent_tpl","textures":{"b":"block/glassy"}}""")
            .blockstate("test_tex", """{"variants":{"kind=a":{"model":"block/child"},"kind=b":{"model":"block/child_plain"}}}""")
            .texture("block/glassy", TestPacks.solid(gray))
        baker(pack).use { baker ->
            val q = baker.bake("test_tex[kind=a]").quads.single()
            assertEquals("minecraft:block/glassy", q.texture)
            assertEquals(RenderLayer.TRANSLUCENT, q.layer)
            assertEquals(0, q.tintIndex)
            assertEquals(Tint.NONE, q.tint, "unknown block has no tint source")
            assertEquals(RenderLayer.SOLID, baker.bake("test_tex[kind=b]").quads.single().layer)
            // missing property -> first variant domain value via defaults
            assertTrue(baker.bake("test_tex").resolved)
        }
    }

    @Test
    fun `render layer uses only the alpha inside the face uv rect`() {
        val halfClear = TestPacks.png(16, 16) { x, _ -> if (x < 8) 0x00000000 else gray }
        val pack = TestPacks.Builder()
            .model(
                "block/rects",
                """
                {"textures":{"t":"block/half_clear"},"elements":[{"from":[0,0,0],"to":[16,16,16],"faces":{
                  "up":{"texture":"#t","uv":[8,0,16,16]},"down":{"texture":"#t"}}}]}
                """.trimIndent(),
            )
            .blockstate("test_rect", """{"variants":{"":{"model":"block/rects"}}}""")
            .texture("block/half_clear", halfClear)
        baker(pack).use { baker ->
            val quads = baker.bake("test_rect").quads
            assertEquals(RenderLayer.SOLID, quads.single { it.direction == Direction.UP }.layer)
            assertEquals(RenderLayer.CUTOUT, quads.single { it.direction == Direction.DOWN }.layer)
        }
    }

    @Test
    fun `missing sprite on a full cube cannot occlude neighbours`() {
        val pack = TestPacks.Builder().withCubeTemplates()
            .blockstate("no_sprite", """{"variants":{"":{"model":"block/no_sprite"}}}""")
            .model("block/no_sprite", """{"parent":"block/cube_all","textures":{"all":"block/absent"}}""")
        baker(pack).use { baker ->
            val block = baker.bake("no_sprite")
            assertEquals(6, block.quads.size)
            assertTrue(block.quads.all { it.texture == BakedTexture.MISSING_ID })
            assertFalse(block.opaqueFull)
        }
    }

    @Test
    fun `animated frame rows use the full source stride in a two dimensional grid`() {
        val png = TestPacks.png(6, 4) { x, y -> gray + y * 6 + x }
        val meta = """{"animation":{"width":3,"height":2}}""".toByteArray()
        val texture = assertNotNull(BakedTexture.decode("grid", png, meta))
        assertEquals(4, texture.frames.size)
        assertContentEquals(intArrayOf(15, 16, 17, 21, 22, 23), texture.frames[3].map { it - gray }.toIntArray())
    }

    @Test
    fun `animated sprite exposes frames and first frame pixels`() {
        val red = 0xFFFF0000.toInt()
        val blue = 0xFF0000FF.toInt()
        val pack = TestPacks.Builder()
            .texture("block/anim", TestPacks.png(16, 32) { _, y -> if (y < 16) red else blue }, """{"animation":{"frametime":2,"frames":[1,{"index":0,"time":5}]}}""")
        baker(pack).use { baker ->
            val t = baker.texture("block/anim")
            assertTrue(t.present)
            assertEquals(16, t.width); assertEquals(16, t.height)
            assertEquals(2, t.frames.size)
            val anim = assertNotNull(t.animation)
            assertContentEquals(intArrayOf(1, 0), anim.frameOrder)
            assertContentEquals(intArrayOf(2, 5), anim.frameTimes)
            assertEquals(blue, t.argb[0], "first displayed frame is index 1")
            assertFalse(baker.texture("block/does_not_exist").present)
        }
    }

    @Test
    fun `top resource pack layer overrides blockstates models and textures`() {
        val base = cubePack().build("vanilla")
        val green = 0xFF00FF00.toInt()
        val pack = TestPacks.Builder()
            .texture("block/test_tex", TestPacks.solid(green))
            .build("pack")
        VanillaResourceBaker(LayeredResourceSource(listOf(pack, base))).use { baker ->
            val res = baker.bakeStates(listOf("minecraft:test_cube", "minecraft:test_cube"))
            assertEquals(1, res.blocks.size)
            val tex = res.textures.getValue("minecraft:block/test_tex")
            assertTrue(tex.argb.all { it == green })
            assertTrue(res.textures.keys.containsAll(VanillaResourceBaker.COLORMAPS + VanillaResourceBaker.FLUID_SPRITES))
            assertTrue(res.unresolved.isEmpty())
        }
    }

    @Test
    fun `unknown block variants share a single resource lookup`() {
        val empty = MemoryResourceSource("empty", emptyMap())
        var reads = 0
        val resources = object : ResourceSource by empty {
            override fun read(path: String): ByteArray? {
                if (path == "assets/minecraft/blockstates/unknown.json") reads++
                return null
            }
        }
        VanillaResourceBaker(resources).use { baker ->
            baker.statesOf("unknown")
            assertFalse(baker.bake("unknown[a=1]").resolved)
            assertFalse(baker.bake("unknown[a=2]").resolved)
            assertEquals(1, reads)
        }
    }

    @Test
    fun `unknown blocks and missing models are reported unresolved`() {
        baker(cubePack().blockstate("broken", """{"variants":{"":{"model":"block/nope"}}}""")).use { baker ->
            val res = baker.bakeStates(listOf("mod:unknown", "minecraft:broken", "minecraft:test_cube"))
            assertEquals(listOf("mod:unknown", "minecraft:broken"), res.unresolved)
            assertEquals(RenderTrack.INVISIBLE, res.blocks.getValue("mod:unknown").track)
            assertEquals(RenderTrack.INVISIBLE, res.blocks.getValue("minecraft:broken").track)
        }
    }

    @Test
    fun `air, fluids and waterlogging`() {
        baker(cubePack()).use { baker ->
            assertEquals(RenderTrack.AIR, baker.bake("minecraft:cave_air").track)
            assertEquals(RenderTrack.AIR, baker.bake("minecraft:bubble_column[drag=true]").track)
            val water = baker.bake("minecraft:water[level=0]")
            assertEquals(RenderTrack.FLUID, water.track)
            assertEquals(FluidKind.WATER, water.fluid)
            assertFalse(water.opaqueFull)
            assertEquals(FluidKind.LAVA, baker.bake("lava").fluid)
            assertEquals(FluidKind.WATER, baker.bake("minecraft:test_cube[waterlogged=true]").fluid)
            assertNull(baker.bake("minecraft:test_cube").fluid)
        }
    }

    @Test
    fun `vanilla tint table`() {
        assertEquals(Tint.GRASS, VanillaTints.resolve("minecraft:grass_block", emptyMap(), 0))
        assertEquals(Tint.NONE, VanillaTints.resolve("minecraft:grass_block", emptyMap(), -1))
        assertEquals(Tint.NONE, VanillaTints.resolve("minecraft:pink_petals", emptyMap(), 0))
        assertEquals(Tint.GRASS, VanillaTints.resolve("minecraft:pink_petals", emptyMap(), 1))
        assertEquals(Tint.constant(0x619961), VanillaTints.resolve("minecraft:spruce_leaves", emptyMap(), 0))
        assertEquals(Tint.FOLIAGE, VanillaTints.resolve("minecraft:mangrove_leaves", emptyMap(), 0))
        assertEquals(Tint.WATER, VanillaTints.resolve("minecraft:water", emptyMap(), 0))
        assertEquals(Tint.constant(0x208030), VanillaTints.resolve("minecraft:lily_pad", emptyMap(), 0))
        // stem age 7 == attached stem colour
        assertEquals(Tint.constant(0xE0C71C), VanillaTints.resolve("minecraft:melon_stem", mapOf("age" to "7"), 0))
        assertEquals(0x4C0000, VanillaTints.redstoneColor(0))
        val p15 = VanillaTints.redstoneColor(15)
        assertEquals(0xFF, p15 shr 16)
        assertEquals(0, p15 and 0xFF)
        assertEquals(TintKind.CONSTANT, VanillaTints.resolve("minecraft:redstone_wire", mapOf("power" to "15"), 0).kind)
    }
}
