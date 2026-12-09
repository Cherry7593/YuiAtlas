package org.tsl.yuiatlas.core

import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import kotlin.test.Test
import kotlin.test.assertTrue

/** :core 必须保持纯 JVM：main 源码禁止引用 Bukkit / Paper / NMS。 */
class CorePurityGuardTest {
    private val forbidden = listOf("org.bukkit", "io.papermc", "net.minecraft", "com.destroystokyo")

    private fun mainSourceRoot(): Path {
        val cwd = Paths.get("").toAbsolutePath()
        val candidates = listOf(cwd.resolve("src/main"), cwd.resolve("core/src/main"))
        return candidates.firstOrNull { Files.isDirectory(it) }
            ?: error("找不到 core main 源目录，cwd=$cwd")
    }

    @Test
    fun `core main sources do not reference platform APIs`() {
        val root = mainSourceRoot()
        val violations = Files.walk(root).use { s ->
            s.filter { Files.isRegularFile(it) && (it.toString().endsWith(".kt") || it.toString().endsWith(".java")) }
                .toList().also { assertTrue(it.isNotEmpty(), "没有检查到 core 源码: $root") }
                .flatMap { file ->
                    Files.readAllLines(file).withIndex().mapNotNull { (i, line) ->
                        val hit = forbidden.firstOrNull { line.contains(it) }
                        if (hit != null) "${root.relativize(file)}:${i + 1} -> $hit" else null
                    }
                }
        }
        assertTrue(violations.isEmpty(), "core 违反模块纯度:\n" + violations.joinToString("\n"))
    }
}
