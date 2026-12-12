package org.tsl.yuiatlas.plugin

import java.net.URLClassLoader
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.util.jar.JarEntry
import java.util.jar.JarOutputStream
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class HttpStaticFilesTest {
    private val dir: Path = Files.createTempDirectory("yuiatlas-static")

    @AfterTest fun tearDown() {
        dir.toFile().deleteRecursively()
    }

    private fun writeJar(target: Path, index: String) {
        val tmp = Files.createTempFile(dir, "jar-", ".tmp")
        JarOutputStream(Files.newOutputStream(tmp)).use { out ->
            out.putNextEntry(JarEntry("web/index.html"))
            out.write(index.toByteArray(UTF_8))
            out.closeEntry()
        }
        // New file (new inode) at the same path, like a plugin jar replaced for a hot reload.
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
    }

    private fun index(jar: Path): String =
        URLClassLoader(arrayOf(jar.toUri().toURL()), null).use { loader ->
            val content = assertNotNull(HttpStaticFiles(null, loader).resolve(listOf("")))
            String(assertNotNull(content.bytes), UTF_8)
        }

    @Test
    fun `classpath assets are not served from a JVM-wide cached jar after the loader is gone`() {
        // Before the fix the first read parked the jar in the JDK JarFileFactory cache (an open file handle
        // that outlives the plugin class loader), and the replaced jar below was served from that stale copy.
        val jar = dir.resolve("YuiAtlas.jar")
        writeJar(jar, "v1")
        assertEquals("v1", index(jar))
        writeJar(jar, "v2")
        assertEquals("v2", index(jar))
    }

    private fun classpath(): Path {
        val cp = dir.resolve("cp")
        Files.createDirectories(cp.resolve("web/assets"))
        Files.writeString(cp.resolve("web/index.html"), "<!doctype html>")
        Files.writeString(cp.resolve("web/assets/app.js"), APP_JS)
        Files.write(cp.resolve("web/assets/logo.png"), ByteArray(4096) { (it * 31).toByte() })
        return cp
    }

    @Test
    fun `jar assets are read once per instance and keep raw gzip and independent etags`() {
        URLClassLoader(arrayOf(classpath().toUri().toURL()), null).use { loader ->
            val files = HttpStaticFiles(null, loader)
            val first = assertNotNull(files.resolve(listOf("assets", "app.js")))
            assertEquals(1L, files.classpathLoads)
            repeat(10) { assertSame(first.asset, files.resolve(listOf("assets", "app.js"))!!.asset) }
            assertEquals(1L, files.classpathLoads, "cache hits never re-read the jar")

            val asset = assertNotNull(first.asset)
            assertEquals(APP_JS, String(asset.bytes, UTF_8))
            assertEquals("\"" + HttpEncoding.digestTag(asset.bytes) + "\"", asset.etag)
            val gz = assertNotNull(asset.gzip, "a large script gets a gzip copy")
            assertTrue(gz.size < asset.bytes.size)
            assertContentEquals(asset.bytes, gunzip(gz))
            assertNotEquals(asset.etag, asset.gzipEtag, "gzip bytes need their own validator")
            assertEquals("\"" + HttpEncoding.digestTag(gz) + "\"", asset.gzipEtag)

            // 小文件与不可压缩类型没有 gzip 副本
            assertNull(files.resolve(listOf(""))!!.asset!!.gzip)
            assertNull(files.resolve(listOf("assets", "logo.png"))!!.asset!!.gzip)
            assertEquals(3, files.cachedEntries)

            // 未找到的路径不缓存
            repeat(3) { assertNull(files.resolve(listOf("assets", "missing.js"))) }
            assertEquals(3, files.cachedEntries)

            // 另一个实例有自己的缓存（不存在全局缓存）
            val other = HttpStaticFiles(null, loader)
            assertNotNull(other.resolve(listOf("assets", "app.js")))
            assertEquals(1L, other.classpathLoads)
            assertEquals(3L, files.classpathLoads, "one load each for app.js, index.html and logo.png")
        }
    }

    @Test
    fun `the cache is bounded and terminal after close`() {
        URLClassLoader(arrayOf(classpath().toUri().toURL()), null).use { loader ->
            val tiny = HttpStaticFiles(null, loader, cacheBudget = 1024, cacheEntries = 2)
            repeat(3) { assertNotNull(tiny.resolve(listOf("assets", "logo.png"))) }
            assertEquals(3L, tiny.classpathLoads, "an asset over the budget is read each time, never kept")
            assertEquals(0, tiny.cachedEntries)
            assertNotNull(tiny.resolve(listOf("")))
            assertTrue(tiny.cachedBytes <= 1024)

            val files = HttpStaticFiles(null, loader)
            assertNotNull(files.resolve(listOf("assets", "app.js")))
            files.close()
            assertEquals(0, files.cachedEntries)
            assertEquals(0L, files.cachedBytes)
            assertNotNull(files.resolve(listOf("assets", "app.js")), "still serves after close")
            assertEquals(0, files.cachedEntries, "but never caches again")
        }
    }

    @Test
    fun `override files are never cached and hot edits show up immediately`() {
        URLClassLoader(arrayOf(classpath().toUri().toURL()), null).use { loader ->
            val override = dir.resolve("override")
            Files.createDirectories(override.resolve("assets"))
            val file = override.resolve("assets/app.js")
            Files.writeString(file, "v1")
            val files = HttpStaticFiles(override, loader)
            val c1 = assertNotNull(files.resolve(listOf("assets", "app.js")))
            assertNull(c1.asset)
            assertNull(c1.etag)
            assertEquals("v1", c1.openChannel().use { ch -> String(java.nio.channels.Channels.newInputStream(ch).readAllBytes(), UTF_8) })
            Files.writeString(file, "v2-edited")
            val c2 = assertNotNull(files.resolve(listOf("assets", "app.js")))
            assertEquals("v2-edited", c2.openChannel().use { ch -> String(java.nio.channels.Channels.newInputStream(ch).readAllBytes(), UTF_8) })
            assertEquals(0L, files.classpathLoads)
            assertEquals(0, files.cachedEntries)
            Files.delete(file) // 删掉覆盖文件后回退到 Jar 内置资源
            assertEquals(APP_JS, String(files.resolve(listOf("assets", "app.js"))!!.bytes!!, UTF_8))
        }
    }

    private companion object {
        val APP_JS = "export const atlas = 'builtin asset';\n".repeat(256)
    }
}
