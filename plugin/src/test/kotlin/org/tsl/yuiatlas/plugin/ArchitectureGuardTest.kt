package org.tsl.yuiatlas.plugin

import java.nio.file.Files
import java.nio.file.Paths
import kotlin.test.Test
import kotlin.test.assertTrue

/**
 * 基础架构与 2.0 文案/UI 红线守卫（对齐 TSLplugins）：
 * 1. Folia 线程安全零基线：严禁旧 BukkitScheduler；
 * 2. UI 规范：严禁已弃用的字符串 ItemMeta API；
 * 3. 文案 2.0：拦截玩家可见句末句号、「您」、半角中文括号、模糊「点击切换」与开发黑话。
 */
class ArchitectureGuardTest {

    private fun productionSources() = sequence {
        val srcRoot = Paths.get("src/main")
        if (!Files.exists(srcRoot)) return@sequence
        Files.walk(srcRoot).use { stream ->
            stream.filter { Files.isRegularFile(it) && (it.toString().endsWith(".kt") || it.toString().endsWith(".java")) }
                .toList()
        }.forEach { yield(it) }
    }

    @Test
    fun `production code never calls the legacy scheduler getter`() {
        val legacyGetter = Regex("""\.\s*getScheduler\s*\(\s*\)""")
        val violations = mutableListOf<String>()
        productionSources().forEach { file ->
            val text = Files.readString(file)
            legacyGetter.findAll(text).forEach { match ->
                val line = text.take(match.range.first).count { it == '\n' } + 1
                violations += "$file:$line"
            }
        }
        assertTrue(violations.isEmpty(), "禁止使用旧 BukkitScheduler（Folia 不兼容）:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `production items use Adventure Component setters`() {
        val legacyItemSetter = Regex(
            """\b(?:setDisplayName|setLore)\s*\(|\b(?:\w*[Mm]eta|it)\s*\??\.\s*(?:lore|displayName)\s*=(?!=)""",
        )
        val violations = mutableListOf<String>()
        productionSources().forEach { file ->
            val text = Files.readString(file)
            legacyItemSetter.findAll(text).forEach { match ->
                val line = text.take(match.range.first).count { it == '\n' } + 1
                violations += "$file:$line: ${match.value}"
            }
        }
        assertTrue(violations.isEmpty(), "禁止回退到已弃用的字符串 ItemMeta API:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `player-facing strings follow TSL copy 2_0 baseline`() {
        val stringLiteral = Regex(""""([^"\\]*(?:\\.[^"\\]*)*)"""")
        val logLine = Regex("""(logger\.|logDebug|logWarning|logInfo|logSevere|IllegalArgumentException|IllegalStateException|^\s*(?://|\*))""")
        val cnParen = Regex("""[\p{IsHan}]\s*\([^()\n]*(?:[\p{IsHan}0-9]|\{[\w.-]+})[^()\n]*\)""")
        val forbiddenCopy = Regex("回退命令|首期|点击切换")
        val violations = mutableListOf<String>()

        productionSources().forEach { file ->
            Files.readAllLines(file).forEachIndexed { idx, line ->
                if (logLine.containsMatchIn(line)) return@forEachIndexed
                stringLiteral.findAll(line).forEach { m ->
                    val v = m.groupValues[1].trim()
                    if (v.endsWith('。')) violations += "$file:${idx + 1}: 句末句号 -> $v"
                    if ('您' in v) violations += "$file:${idx + 1}: 禁用「您」 -> $v"
                    if (cnParen.containsMatchIn(v)) violations += "$file:${idx + 1}: 中文半角括号 -> $v"
                    if (forbiddenCopy.containsMatchIn(v)) violations += "$file:${idx + 1}: 禁用文案 -> $v"
                }
            }
        }
        assertTrue(violations.isEmpty(), "发现不符合 TSL 文案 2.0 标准的字符串:\n${violations.joinToString("\n")}")
    }
}
