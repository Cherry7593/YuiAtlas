package org.tsl.yuiatlas.plugin

import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.nio.file.Files
import java.nio.file.Path
import com.google.gson.JsonParser
import java.security.MessageDigest
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.imageio.ImageIO
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

class BakedResourceManagerTest {
    private val root: Path = Files.createTempDirectory("baked-mgr-test")
    private val data: Path = root.resolve("data").also { Files.createDirectories(it) }
    private val warnings = ArrayList<String>()
    private val gate = BakedResourceManager.CacheDir()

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
        BakedResourceManager(data, vanilla, packs, { warnings += it }, gate) { false }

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
        assertEquals(m.current().atlases.size, reloaded.current().atlases.size)
        m.current().atlases.indices.forEach { assertContentEquals(m.current().atlases[it], reloaded.current().atlases[it]) }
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

    private fun sha(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

    @Test
    fun `atlas pages are hashed into the json and index exact sprite pixels`() {
        val m = manager(vanillaJar())
        m.refresh(setOf("minecraft:stone"))
        val a = m.current()
        assertEquals(1, a.atlases.size)
        val root = JsonParser.parseString(text(a.json)).asJsonObject
        assertEquals(a.atlases.map(::sha), root["atlases"].asJsonArray.map { it.asJsonObject["sha256"].asString })
        val stone = root["textures"].asJsonObject["minecraft:block/stone"].asJsonObject
        // 索引页：红通道（栅格值）为调色板下标，颜色取自 JSON 顶层 palette
        val (page, start, frames) = stone["atlas"].asJsonArray.map { it.asInt }
        val (off, count) = stone["pal"].asJsonArray.map { it.asInt }
        assertEquals(listOf(1, 1), listOf(frames, count))
        val pal = root["palette"].asJsonObject
        val rgb = java.util.Base64.getDecoder().decode(pal["rgb"].asString)
        val alpha = java.util.Base64.getDecoder().decode(pal["a"].asString)
        val img = ImageIO.read(a.atlases[page].inputStream())
        for (p in start until start + 256) {
            val k = off + img.raster.getSample(p % img.width, p / img.width, 0)
            val argb = listOf(alpha[k], rgb[3 * k], rgb[3 * k + 1], rgb[3 * k + 2]).fold(0) { acc, b -> (acc shl 8) or (b.toInt() and 0xFF) }
            assertEquals(0xFF808080.toInt(), argb)
        }
    }

    @Test
    fun `tampered atlas page is rejected and stale pages are removed`() {
        val jar = vanillaJar()
        Files.createDirectories(cache)
        Files.write(cache.resolve("baked-resources.atlas-1.png"), byteArrayOf(1, 2, 3)) // 上次烘焙残留
        val m = manager(jar)
        m.refresh(setOf("minecraft:stone"))
        val good = m.current().hash
        assertTrue(Files.isRegularFile(cache.resolve("baked-resources.atlas-0.png")))
        assertTrue(Files.notExists(cache.resolve("baked-resources.atlas-1.png")))

        val page = cache.resolve("baked-resources.atlas-0.png")
        val bytes = Files.readAllBytes(page)
        bytes[bytes.size / 2] = (bytes[bytes.size / 2] + 1).toByte()
        Files.write(page, bytes)
        assertNotEquals(good, manager(jar).current().hash)
        Files.delete(page)
        assertNotEquals(good, manager(jar).current().hash)
    }

    @Test
    fun `legacy v1 cache is served then upgraded with atlases on next refresh`() {
        val jar = vanillaJar()
        val m = manager(jar)
        m.refresh(setOf("minecraft:stone"))
        val good = m.current()

        val legacy = """{"format":"yuiatlas-baked-v1","pngs":[],"textures":{},"quads":[],"blocks":{}}""".toByteArray()
        val gz = ByteArrayOutputStream().also { bos -> GZIPOutputStream(bos).use { it.write(legacy) } }.toByteArray()
        Files.write(cache.resolve("baked-resources.json"), legacy)
        Files.write(cache.resolve("baked-resources.json.gz"), gz)
        Files.delete(cache.resolve("baked-resources.atlas-0.png"))
        Files.writeString(
            cache.resolve("baked-resources.meta.json"),
            """{"version":1,"fingerprint":"old","jsonSha256":"${sha(legacy)}","jsonSize":${legacy.size},
               "gzipSha256":"${sha(gz)}","gzipSize":${gz.size},"packs":[],"states":["minecraft:stone"]}""",
        )

        val up = manager(jar)
        assertContentEquals(legacy, up.current().json) // 校验通过的旧缓存先照常提供
        assertTrue(up.current().atlases.isEmpty())
        up.refresh(emptySet()) // 旧缓存的状态集合被保留，且必定重新烘焙
        assertEquals(good.hash, up.current().hash)
        assertEquals(1, up.current().atlases.size)
        val meta = JsonParser.parseString(Files.readString(cache.resolve("baked-resources.meta.json"))).asJsonObject
        assertEquals(2, meta["version"].asInt)
        assertEquals(good.hash, manager(jar).current().hash)
    }

    private val metaFile get() = cache.resolve("baked-resources.meta.json")

    @Test
    fun `closed manager neither publishes nor writes the cache`() {
        val m = manager(vanillaJar())
        val empty = m.current()
        assertTrue(m.close(1_000))
        m.refresh(setOf("minecraft:stone"))
        assertSame(empty, m.current())
        assertTrue(Files.notExists(metaFile))
    }

    @Test
    fun `cancelled generation neither publishes nor writes the cache`() {
        var cancelled = false
        val m = BakedResourceManager(data, vanillaJar(), emptyList(), { warnings += it }, gate) { cancelled }
        m.refresh(setOf("minecraft:stone"))
        val first = m.current()
        val meta = Files.readAllBytes(metaFile)
        cancelled = true
        m.refresh(setOf("minecraft:air"))
        assertSame(first, m.current(), "no late publication after the generation was cancelled")
        assertContentEquals(meta, Files.readAllBytes(metaFile))
    }

    @Test
    fun `superseded manager never overwrites the newer generation's cache`() {
        val jar = vanillaJar()
        val old = manager(jar)
        val oldEmpty = old.current()
        val fresh = manager(jar) // the next generation claims the cache directory
        old.refresh(setOf("minecraft:stone"))
        assertSame(oldEmpty, old.current(), "a superseded generation publishes nothing")
        assertTrue(Files.notExists(metaFile), "a superseded generation writes nothing")

        fresh.refresh(setOf("minecraft:stone"))
        val meta = Files.readAllBytes(metaFile)
        val json = Files.readAllBytes(cache.resolve("baked-resources.json"))
        old.refresh(setOf("minecraft:stone", "minecraft:air"))
        assertContentEquals(meta, Files.readAllBytes(metaFile))
        assertContentEquals(json, Files.readAllBytes(cache.resolve("baked-resources.json")))
        assertEquals(fresh.current().hash, manager(jar).current().hash)
    }

    @Test
    fun `close waits for the refresh in flight, whose result is then discarded`() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        var calls = 0
        // The first checkpoint blocks inside refresh (holding the refresh lock) until released.
        val m = BakedResourceManager(data, null, emptyList(), { warnings += it }, gate) {
            if (calls++ == 0) {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            false
        }
        val empty = m.current()
        val worker = thread { m.refresh(setOf("minecraft:stone")) }
        assertTrue(entered.await(5, TimeUnit.SECONDS))

        assertFalse(m.close(50), "the refresh is still running")
        release.countDown()
        worker.join(5_000)
        assertFalse(worker.isAlive)
        assertTrue(m.close(1_000))
        assertSame(empty, m.current(), "a refresh that saw close() at its next checkpoint publishes nothing")
        assertTrue(Files.notExists(metaFile))
    }

    @Test
    fun `new manager waits for a cache write in progress before loading`() {
        val jar = vanillaJar()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        var blocking = false
        // Blocks inside the warn callback, which persist() calls while it holds the directory write lock.
        Files.createDirectories(cache)
        Files.createDirectories(cache.resolve("baked-resources.atlas-0.png")) // a directory: the atlas write fails
        val old = BakedResourceManager(data, jar, emptyList(), { msg ->
            warnings += msg
            if (blocking && msg.contains("写入磁盘失败")) {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
        }, gate) { false }
        blocking = true
        val writer = thread { old.refresh(setOf("minecraft:stone")) }
        assertTrue(entered.await(5, TimeUnit.SECONDS))

        var fresh: BakedResourceManager? = null
        val loader = thread { fresh = manager(jar) }
        loader.join(100)
        assertTrue(loader.isAlive, "the next generation must not open the cache while the old writer is inside it")
        release.countDown()
        writer.join(5_000)
        loader.join(5_000)
        assertFalse(loader.isAlive)
        assertTrue(fresh != null)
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
