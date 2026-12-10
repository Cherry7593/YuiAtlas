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
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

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
}
