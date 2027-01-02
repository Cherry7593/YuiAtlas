package org.tsl.yuiatlas.plugin

import org.bukkit.configuration.InvalidConfigurationException
import org.bukkit.configuration.file.YamlConfiguration
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path

/** `explorer` section of `config.yml`. Off by default: it publishes structure and biome positions to every visitor. */
data class ExplorerSettings(
    val enabled: Boolean = false,
    val hiddenStructures: List<String> = emptyList(),
    /** Structures that stay visible although [hiddenStructures] matches them. */
    val forceIncludeStructures: List<String> = emptyList(),
    val hiddenBiomes: List<String> = emptyList(),
)

enum class ExplorerKind(val key: String) {
    STRUCTURES("structures"), BIOMES("biomes");

    companion object {
        fun parse(key: String) = entries.firstOrNull { it.key == key }
    }
}

/** `vanilla` is the `minecraft` namespace, everything else comes from a data pack. */
enum class ExplorerOrigin(val key: String) {
    VANILLA("vanilla"), DATAPACK("datapack");

    companion object {
        fun of(id: String) = if (id.startsWith("minecraft:")) VANILLA else DATAPACK
        fun parse(key: String) = entries.firstOrNull { it.key == key }
    }
}

/** Server-side visibility of ids. Patterns match the whole id, `*` matches anything, a missing namespace is `minecraft`. */
internal class ExplorerVisibility(settings: ExplorerSettings) {
    private val hiddenStructures = settings.hiddenStructures.map(::compile)
    private val forcedStructures = settings.forceIncludeStructures.map(::compile)
    private val hiddenBiomes = settings.hiddenBiomes.map(::compile)

    fun visible(kind: ExplorerKind, id: String): Boolean = when (kind) {
        ExplorerKind.STRUCTURES -> hiddenStructures.none { it.matches(id) } || forcedStructures.any { it.matches(id) }
        ExplorerKind.BIOMES -> hiddenBiomes.none { it.matches(id) }
    }

    companion object {
        private val PATTERN = Regex("[a-z0-9_.*-]+(:[a-z0-9_./*-]+)?|[a-z0-9_./*-]+")

        fun isPattern(raw: String): Boolean = PATTERN.matches(raw.trim().lowercase())

        private fun compile(raw: String): Regex {
            val pattern = raw.trim().lowercase()
            val full = if (':' in pattern || pattern.startsWith("*")) pattern else "minecraft:$pattern"
            return Regex(full.split(Regex("\\*+")).joinToString(".*") { Regex.escape(it) })
        }
    }
}

/** Display names: the owner's file wins over the bundled names, and an id without a name is made readable. */
internal class ExplorerLabels(private val names: Map<Pair<ExplorerKind, String>, String>) {
    fun name(kind: ExplorerKind, id: String): String = names[kind to id]
        ?: id.substringAfter(':').substringAfterLast('/').split('_', '-', '.').filter(String::isNotEmpty)
            .joinToString(" ") { it.replaceFirstChar(Char::uppercaseChar) }.ifEmpty { id }

    /** Identifies this set of names, for validators. */
    val digest: String = HttpEncoding.digestTag(names.entries.map { (k, v) -> "${k.first.key}\u0000${k.second}\u0000$v" }.sorted().joinToString("\n").toByteArray())

    companion object {
        const val FILE = "explorer-translations.yml"
        private const val BUNDLED = "explorer-names.yml"
        private const val MAX_NAME_LENGTH = 64

        /** Reads [data]`/explorer-translations.yml`, creating an empty template when it is missing. Blocking IO. */
        fun load(data: Path, warn: (String) -> Unit): ExplorerLabels {
            val names = HashMap(parse(resource(BUNDLED)))
            val file = data.resolve(FILE)
            try {
                if (Files.exists(file)) names += parse(Files.readString(file))
                else {
                    Files.createDirectories(data)
                    Files.writeString(file, resource(FILE))
                }
            } catch (e: InvalidConfigurationException) {
                warn("$FILE 格式有误，已忽略其中的自定义名称：${e.message?.lineSequence()?.firstOrNull()}")
            } catch (e: IOException) {
                warn("$FILE 无法读写，已使用内置名称：${e.javaClass.simpleName}")
            }
            return ExplorerLabels(names)
        }

        fun parse(text: String): Map<Pair<ExplorerKind, String>, String> {
            val yaml = YamlConfiguration()
            yaml.options().pathSeparator('\u0000') // ids may contain dots
            yaml.loadFromString(text)
            val out = HashMap<Pair<ExplorerKind, String>, String>()
            for (kind in ExplorerKind.entries) {
                yaml.getConfigurationSection(kind.key)?.getValues(false)?.forEach { (id, value) ->
                    val name = (value as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return@forEach
                    out[kind to id.trim().lowercase()] = name.takeLabel(MAX_NAME_LENGTH)
                }
            }
            return out
        }

        private fun resource(name: String): String =
            checkNotNull(ExplorerLabels::class.java.classLoader.getResourceAsStream(name)) { "missing resource $name" }
                .use { it.readBytes().toString(Charsets.UTF_8) }
    }
}
