package org.tsl.yuiatlas.plugin

import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.nio.file.Files
import java.nio.file.Path
import java.util.zip.GZIPInputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import javax.imageio.ImageIO
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

class BakedResourceManagerTest {
    private val root: Path = Files.createTempDirectory("baked-mgr-test")
    private val data: Path = root.resolve("data").also { Files.createDirectories(it) }
    private val warnings = ArrayList<String>()

    @AfterTest
    fun cleanup() {
        Files.walk(root).use { s -> s.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) } }
    }

    private fun png(argb: Int): ByteArray {
        val img = BufferedImage(16, 16, BufferedImage.TYPE_INT_ARGB)
        for (y in 0 until 16) for (x in 0 until 16) img.setRGB(x, y, argb)
        return ByteArrayOutputStream().also { check(ImageIO.write(img, "png", it)) }.toByteArray()
    }

    private fun zip(path: Path, files: Map<String, ByteArray>): Path {
        Files.createDirectories(path.parent)
        ZipOutputStream(Files.newOutputStream(path)).use { z ->
            for ((n, b) in files) {
                z.putNextEntry(ZipEntry(n)); z.write(b); z.closeEntry()
            }
        }
        return path
    }

    private fun vanillaJar(): Path = zip(
        root.resolve("client.jar"),
        mapOf(
            "assets/minecraft/blockstates/stone.json" to """{"variants":{"":{"model":"minecraft:block/stone"}}}""".toByteArray(),
            "assets/minecraft/models/block/block.json" to "{}".toByteArray(),
            "assets/minecraft/models/block/cube.json" to
                """{"parent":"block/block","elements":[{"from":[0,0,0],"to":[16,16,16],"faces":{
                "down":{"texture":"#down","cullface":"down"},"up":{"texture":"#up","cullface":"up"},
                "north":{"texture":"#north","cullface":"north"},"south":{"texture":"#south","cullface":"south"},
                "west":{"texture":"#west","cullface":"west"},"east":{"texture":"#east","cullface":"east"}}}]}""".toByteArray(),
            "assets/minecraft/models/block/cube_all.json" to
                """{"parent":"block/cube","textures":{"particle":"#all","down":"#all","up":"#all","north":"#all","east":"#all","south":"#all","west":"#all"}}""".toByteArray(),
            "assets/minecraft/models/block/stone.json" to """{"parent":"block/cube_all","textures":{"all":"block/stone"}}""".toByteArray(),
            "assets/minecraft/textures/block/stone.png" to png(0xFF808080.toInt()),
        ),
    )

    private fun packZip(name: String, argb: Int): Path =
        zip(data.resolve("resourcepacks").resolve(name), mapOf("assets/minecraft/textures/block/stone.png" to png(argb)))

    private fun manager(vanilla: Path?, packs: List<Path> = emptyList()) =
        BakedResourceManager(data, vanilla, packs) { warnings += it }

    private fun text(b: ByteArray) = String(b, Charsets.UTF_8)

    @Test
    fun `missing vanilla degrades with a single sanitized warning`() {
        val m = manager(root.resolve("nope.jar"))
        m.refresh(setOf("minecraft:stone"))
        m.refresh(setOf("minecraft:stone", "minecraft:dirt"))
        val a = m.current()
        assertTrue(text(a.json).contains("yuiatlas-baked-v1"))
        assertEquals(64, a.hash.length)
        assertEquals(1, warnings.size)
        assertTrue(warnings.none { it.contains(root.toString()) })
    }

    @Test
    fun `null vanilla degrades without throwing`() {
        val m = manager(null)
        m.refresh(emptySet())
        assertTrue(text(m.current().json).contains("yuiatlas-baked-v1"))
    }

    @Test
    fun `bakes states and gzip matches json`() {
        val m = manager(vanillaJar())
        m.refresh(setOf("minecraft:stone"))
        val a = m.current()
        assertTrue(text(a.json).contains("minecraft:stone"))
        assertContentEquals(a.json, GZIPInputStream(a.gzip.inputStream()).use { it.readBytes() })
        assertTrue(warnings.isEmpty(), warnings.toString())
    }

    @Test
    fun `unchanged input keeps the same asset and new states change the hash`() {
        val m = manager(vanillaJar())
        m.refresh(setOf("minecraft:stone"))
        val first = m.current()
        m.refresh(setOf("minecraft:stone"))
        assertSame(first, m.current())
        m.refresh(setOf("minecraft:air"))
        assertNotEquals(first.hash, m.current().hash)
        // 状态只增不减
        assertTrue(text(m.current().json).contains("minecraft:stone"))
    }

    @Test
    fun `auto loaded packs are alphabetical, named without paths, and override vanilla`() {
        val jar = vanillaJar()
        val m = manager(jar)
        m.refresh(setOf("minecraft:stone"))
        val base = m.current().hash

        packZip("b_pack.zip", 0xFF00FF00.toInt())
        packZip("A_pack.zip", 0xFFFF0000.toInt())
        Files.writeString(data.resolve("resourcepacks").resolve("readme.txt"), "x")
        m.refresh(setOf("minecraft:stone"))
        assertEquals(listOf("A_pack.zip", "b_pack.zip"), m.packNames)
        val layered = m.current().hash
        assertNotEquals(base, layered)

        // 后者覆盖前者：只保留 b_pack 的结果应与两包叠加一致
        val only = BakedResourceManager(root.resolve("data2"), jar, listOf(data.resolve("resourcepacks/b_pack.zip"))) { }
        only.refresh(setOf("minecraft:stone"))
        assertEquals(layered, only.current().hash)
    }

    @Test
    fun `corrupt pack is skipped with a sanitized warning`() {
        val dir = data.resolve("resourcepacks").also { Files.createDirectories(it) }
        Files.writeString(dir.resolve("broken.zip"), "not a zip")
        packZip("good.zip", 0xFF0000FF.toInt())
        val m = manager(vanillaJar())
        m.refresh(setOf("minecraft:stone"))
        assertEquals(listOf("good.zip"), m.packNames)
        assertTrue(warnings.any { it.contains("broken.zip") })
        assertTrue(warnings.none { it.contains(root.toString()) })
    }

    @Test
    fun `missing explicit pack is skipped`() {
        val m = manager(vanillaJar(), listOf(root.resolve("ghost.zip")))
        m.refresh(setOf("minecraft:stone"))
        assertTrue(m.packNames.isEmpty())
        assertTrue(warnings.any { it.contains("ghost.zip") })
    }

    private val cache get() = data.resolve("cache")

    @Test
    fun `result is persisted atomically and reloaded without rebake`() {
        val jar = vanillaJar()
        val m = manager(jar)
        m.refresh(setOf("minecraft:stone"))
        assertTrue(Files.isRegularFile(cache.resolve("baked-resources.json")))
        assertTrue(Files.isRegularFile(cache.resolve("baked-resources.json.gz")))
        assertTrue(Files.isRegularFile(cache.resolve("baked-resources.meta.json")))
        Files.list(cache).use { s -> assertTrue(s.noneMatch { it.fileName.toString().endsWith(".tmp") }) }

        val reloaded = manager(jar)
        assertEquals(m.current().hash, reloaded.current().hash)
        assertContentEquals(m.current().gzip, reloaded.current().gzip)
        val before = reloaded.current()
        reloaded.refresh(setOf("minecraft:stone"))
        assertSame(before, reloaded.current())
    }

    @Test
    fun `truncated or tampered cache is rebaked`() {
        val jar = vanillaJar()
        val m = manager(jar)
        m.refresh(setOf("minecraft:stone"))
        val good = m.current().hash
        for (name in listOf("baked-resources.json", "baked-resources.json.gz")) {
            val f = cache.resolve(name)
            val bytes = Files.readAllBytes(f)
            Files.write(f, bytes.copyOf(bytes.size / 2))
            val again = manager(jar)
            assertNotEquals(good, again.current().hash) // 未信任损坏缓存
            again.refresh(setOf("minecraft:stone"))
            assertEquals(good, again.current().hash)
            assertContentEquals(m.current().gzip, Files.readAllBytes(cache.resolve("baked-resources.json.gz")))
        }
    }

    @Test
    fun `half-updated cache files are rejected`() {
        val jar = vanillaJar()
        val m = manager(jar)
        m.refresh(setOf("minecraft:stone"))
        val good = m.current().hash
        // json 与 gz 来自不同烘焙
        Files.write(cache.resolve("baked-resources.json.gz"), BakedResourceManager(root.resolve("other"), null, emptyList()) {}.current().gzip)
        assertNotEquals(good, manager(jar).current().hash)
    }
}
