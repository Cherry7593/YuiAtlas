package org.tsl.yuiatlas.plugin

import org.bukkit.configuration.ConfigurationSection
import org.tsl.yuiatlas.core.extract.Dimension
import java.nio.file.Files
import java.nio.file.Path

data class WebSettings(
    val enabled: Boolean,
    val bind: String,
    val port: Int,
    /** External base URL used by `/yuiatlas link`, without trailing `/`; empty when not configured. */
    val publicUrl: String,
    val corsOrigins: List<String>,
    val apiToken: String,
    val staticOverrideDir: Path?,
    /** Page title shown in the browser tab and map header; empty means the web default `YuiAtlas 3D 地图`. */
    val title: String = "",
)

data class RenderSettings(
    val workerThreads: Int,
    val flushIntervalSeconds: Long,
    val compactDeadRatio: Double,
    val initialScanOnStart: Boolean,
)

data class ResourceSettings(
    val vanillaJar: Path?,
    val resourcePacks: List<Path>,
)

data class LiveSettings(
    val playerUpdateIntervalMs: Long,
    val hideSpectators: Boolean,
    val hideVanished: Boolean,
    val avatarUrl: String = "",
) {
    /** Update interval in server ticks (50 ms each), rounded up, at least 1. */
    val intervalTicks: Long get() = ((playerUpdateIntervalMs + 49) / 50).coerceAtLeast(1)
}

/** Per-world options; [dimension] `null` means "derive from the world environment". */
data class WorldSettings(
    val enabled: Boolean = true,
    val displayName: String? = null,
    val dimension: Dimension? = null,
    val deepCaves: Boolean = false,
    val netherCeilingY: Int = DEFAULT_NETHER_CEILING_Y,
) {
    companion object {
        const val DEFAULT_NETHER_CEILING_Y = 120
    }
}

/**
 * Parsed `config.yml`. Parsing never throws for bad user values: each invalid entry is reported
 * through `warn` and replaced by its default, so a typo never prevents the map from starting.
 */
data class AtlasConfig(
    val web: WebSettings,
    val render: RenderSettings,
    val resources: ResourceSettings,
    val live: LiveSettings,
    val worldDefaults: WorldSettings,
    val worldOverrides: Map<String, WorldSettings>,
) {
    /**
     * Effective settings for a Bukkit world name (exact match first, then case-insensitive).
     * World names containing `.` cannot be overridden: YAML keys with dots become nested sections.
     */
    fun world(name: String): WorldSettings =
        worldOverrides[name]
            ?: worldOverrides.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
            ?: worldDefaults

    companion object {
        const val DEFAULT_PORT = 8125
        const val DEFAULT_BIND = "0.0.0.0"
        val DEFAULT_CORS_ORIGINS = listOf("*")
        const val DEFAULT_WORKER_THREADS = 2
        const val DEFAULT_FLUSH_INTERVAL_SECONDS = 60L
        const val DEFAULT_COMPACT_DEAD_RATIO = 0.35
        const val DEFAULT_PLAYER_UPDATE_INTERVAL_MS = 1000L
        const val MAX_THREADS = 64
        /** Longest accepted `web.title`, in Unicode code points. */
        const val MAX_TITLE_LENGTH = 64
        private val LINE_BREAKS = Regex("[\\r\\n]+")
        private const val DEFAULTS_KEY = "default"
        private val AVATAR_URL = Regex("https?://[^\\s/?#]+\\S*", RegexOption.IGNORE_CASE)
        private val PUBLIC_URL = Regex("https?://[^\\s/?#]+(/[^\\s?#]*)?", RegexOption.IGNORE_CASE)

        /**
         * @param dataFolder plugin data folder; relative paths (vanilla jar, resource packs, static override dir) resolve against it.
         * @param checkFiles when `true` (default) configured files must exist, otherwise they are dropped with a warning.
         */
        fun parse(
            root: ConfigurationSection,
            dataFolder: Path,
            warn: (String) -> Unit,
            checkFiles: Boolean = true,
        ): AtlasConfig {
            val r = ConfigReader(warn)

            val web = WebSettings(
                enabled = r.bool(root, "web.enabled", true),
                bind = r.string(root, "web.bind", DEFAULT_BIND).ifBlank { DEFAULT_BIND },
                port = r.long(root, "web.port", DEFAULT_PORT.toLong(), 0L..65535L).toInt(),
                publicUrl = r.string(root, "web.public-url", "").trimEnd('/').let { url ->
                    if (url.isEmpty() || PUBLIC_URL.matches(url)) url
                    else "".also { warn("配置 web.public-url=$url 无效，需以 http:// 或 https:// 开头，已改为未配置") }
                },
                corsOrigins = if (root.get("web.cors-origins") == null) DEFAULT_CORS_ORIGINS
                else r.stringList(root, "web.cors-origins"),
                apiToken = r.string(root, "web.api-token", ""),
                staticOverrideDir = r.string(root, "web.static-override-dir", "").takeIf { it.isNotBlank() }?.let { raw ->
                    val p = resolve(dataFolder, raw)
                    if (!checkFiles || Files.isDirectory(p)) p
                    else null.also { warn("web.static-override-dir 指向的目录不存在：$p，已改用内置前端") }
                },
                title = r.string(root, "web.title", "").replace(LINE_BREAKS, " ").trim().let { title ->
                    val length = title.codePointCount(0, title.length)
                    if (length <= MAX_TITLE_LENGTH) title
                    else title.substring(0, title.offsetByCodePoints(0, MAX_TITLE_LENGTH)).trimEnd().also {
                        warn("配置 web.title 过长（$length 字符），已截断为前 $MAX_TITLE_LENGTH 个字符")
                    }
                },
            )

            val render = RenderSettings(
                workerThreads = r.long(
                    root, "render.worker-threads", DEFAULT_WORKER_THREADS.toLong(), 1L..MAX_THREADS.toLong(),
                ).toInt(),
                flushIntervalSeconds = r.long(root, "render.flush-interval-seconds", DEFAULT_FLUSH_INTERVAL_SECONDS, 1L..3600L),
                compactDeadRatio = r.ratio(root, "render.compact-dead-ratio", DEFAULT_COMPACT_DEAD_RATIO),
                initialScanOnStart = r.bool(root, "render.initial-scan-on-start", false),
            )

            val resources = ResourceSettings(
                vanillaJar = r.string(root, "resources.vanilla-jar", "").takeIf { it.isNotBlank() }?.let { raw ->
                    val p = resolve(dataFolder, raw)
                    if (!checkFiles || Files.isRegularFile(p)) p
                    else null.also { warn("resources.vanilla-jar 指向的文件不存在：$p，方块模型将不可用") }
                },
                resourcePacks = r.stringList(root, "resources.resource-packs").mapNotNull { raw ->
                    val p = resolve(dataFolder, raw)
                    if (!checkFiles || Files.exists(p)) p
                    else null.also { warn("resources.resource-packs 中的资源包不存在，已跳过：$p") }
                },
            )

            val live = LiveSettings(
                playerUpdateIntervalMs = r.long(
                    root, "live.player-update-interval-ms", DEFAULT_PLAYER_UPDATE_INTERVAL_MS, 50L..60_000L,
                ),
                hideSpectators = r.bool(root, "live.hide-spectators", true),
                hideVanished = r.bool(root, "live.hide-vanished", true),
                avatarUrl = r.string(root, "live.avatar-url", "").let { url ->
                    if (url.isEmpty() || AVATAR_URL.matches(url)) url
                    else "".also { warn("配置 live.avatar-url 无效，需以 http:// 或 https:// 开头，已改为未配置") }
                },
            )

            val worldsSection = root.getConfigurationSection("worlds")
            val defaults = worldsSection?.getConfigurationSection(DEFAULTS_KEY)
                ?.let { r.world(it, "worlds.$DEFAULTS_KEY", WorldSettings(), allowName = false) }
                ?: WorldSettings()
            val overrides = LinkedHashMap<String, WorldSettings>()
            worldsSection?.getKeys(false)?.forEach { key ->
                if (key == DEFAULTS_KEY) return@forEach
                val sec = worldsSection.getConfigurationSection(key)
                if (sec == null) {
                    warn("worlds.$key 不是有效的配置段，已忽略")
                    return@forEach
                }
                overrides[key] = r.world(sec, "worlds.$key", defaults, allowName = true)
            }

            return AtlasConfig(web, render, resources, live, defaults, overrides)
        }

        private fun resolve(base: Path, raw: String): Path {
            val p = Path.of(raw.trim())
            return (if (p.isAbsolute) p else base.resolve(p)).normalize()
        }
    }
}

private class ConfigReader(private val warn: (String) -> Unit) {
    fun bool(sec: ConfigurationSection, path: String, def: Boolean, label: String = path): Boolean {
        val v = sec.get(path) ?: return def
        return when (v) {
            is Boolean -> v
            else -> when (v.toString().trim().lowercase()) {
                "true", "yes", "on" -> true
                "false", "no", "off" -> false
                else -> def.also { invalid(label, v, def) }
            }
        }
    }

    fun string(sec: ConfigurationSection, path: String, def: String): String {
        val v = sec.get(path) ?: return def
        if (v is ConfigurationSection || v is List<*>) return def.also { invalid(path, v, def) }
        return v.toString().trim()
    }

    fun long(sec: ConfigurationSection, path: String, def: Long, range: LongRange, label: String = path): Long {
        val v = sec.get(path) ?: return def
        val n = when (v) {
            is Int, is Long, is Short, is Byte -> (v as Number).toLong()
            is Number -> v.toDouble().takeIf { it % 1.0 == 0.0 && it in Long.MIN_VALUE.toDouble()..Long.MAX_VALUE.toDouble() }?.toLong()
            else -> v.toString().trim().toLongOrNull()
        }
        if (n == null || n !in range) {
            warn("配置 $label=$v 无效，取值范围 ${range.first}~${range.last}，已改用 $def")
            return def
        }
        return n
    }

    fun ratio(sec: ConfigurationSection, path: String, def: Double): Double {
        val v = sec.get(path) ?: return def
        val d = (v as? Number)?.toDouble() ?: v.toString().trim().toDoubleOrNull()
        if (d == null || d.isNaN() || d <= 0.0 || d > 1.0) {
            warn("配置 $path=$v 无效，需大于 0 且不超过 1，已改用 $def")
            return def
        }
        return d
    }

    fun stringList(sec: ConfigurationSection, path: String): List<String> {
        val v = sec.get(path) ?: return emptyList()
        val list = when (v) {
            is List<*> -> v
            is String -> if (v.isBlank()) emptyList() else listOf(v)
            else -> return emptyList<String>().also { warn("配置 $path 需要字符串列表，已忽略") }
        }
        return list.mapNotNull { it?.toString()?.trim()?.takeIf(String::isNotEmpty) }.distinct()
    }

    fun world(sec: ConfigurationSection, label: String, base: WorldSettings, allowName: Boolean): WorldSettings {
        val dimRaw = sec.get("dimension")?.toString()?.trim()?.lowercase()
        val dimension = when (dimRaw) {
            null -> base.dimension
            "", "auto" -> null
            "overworld", "normal" -> Dimension.OVERWORLD
            "nether", "the_nether" -> Dimension.NETHER
            "end", "the_end" -> Dimension.END
            else -> base.dimension.also { warn("配置 $label.dimension=$dimRaw 无效，可选 auto、overworld、nether、end") }
        }
        val name = if (allowName) {
            sec.get("display-name")?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.take(64) ?: base.displayName
        } else base.displayName
        return WorldSettings(
            enabled = bool(sec, "enabled", base.enabled, "$label.enabled"),
            displayName = name,
            dimension = dimension,
            deepCaves = bool(sec, "deep-caves", base.deepCaves, "$label.deep-caves"),
            netherCeilingY = long(
                sec, "nether-ceiling-y", base.netherCeilingY.toLong(), -2032L..2031L, "$label.nether-ceiling-y",
            ).toInt(),
        )
    }

    private fun invalid(path: String, value: Any, def: Any) = warn("配置 $path=$value 无效，已改用 $def")
}

/** Safe, collision-free map identifiers and `.vmap` locations under `<data>/maps`. */
object AtlasPaths {
    const val MAPS_DIR = "maps"
    const val MAX_ID_LENGTH = 48
    private val ID = Regex("[a-z0-9][a-z0-9_-]{0,${MAX_ID_LENGTH - 1}}")
    private val WINDOWS_RESERVED = Regex("(con|prn|aux|nul|com[0-9]|lpt[0-9])")

    fun isValidId(id: String): Boolean = ID.matches(id) && !WINDOWS_RESERVED.matches(id)

    /** Lowercase `[a-z0-9_-]` slug of a world name; never empty, never a path segment like `..`. */
    fun worldId(name: String): String {
        val slug = buildString {
            for (c in name.trim().lowercase()) append(if (c in 'a'..'z' || c in '0'..'9' || c == '_' || c == '-') c else '_')
        }.trimStart('_', '-').take(MAX_ID_LENGTH).trimEnd('_', '-')
        return when {
            slug.isEmpty() -> "world"
            WINDOWS_RESERVED.matches(slug) -> "${slug}_"
            else -> slug
        }
    }

    /** Assigns unique ids to world names in iteration order (`name`, `name-2`, `name-3`, ...). */
    fun uniqueIds(names: Iterable<String>): LinkedHashMap<String, String> {
        val used = HashSet<String>()
        val out = LinkedHashMap<String, String>()
        for (name in names) {
            val base = worldId(name)
            var id = base
            var n = 2
            while (!used.add(id)) {
                val suffix = "-${n++}"
                id = base.take(MAX_ID_LENGTH - suffix.length).trimEnd('_', '-') + suffix
            }
            out[name] = id
        }
        return out
    }

    fun mapsDir(data: Path): Path = data.toAbsolutePath().normalize().resolve(MAPS_DIR)

    /** `<data>/maps/<id>` 分片目录（旧 `<id>.vmap` 由 ShardedVmapStore 自动迁移）；id 必须是纯 slug，不得逃出 maps 目录。 */
    fun shardDir(data: Path, id: String): Path {
        require(isValidId(id)) { "invalid map id: $id" }
        val dir = mapsDir(data)
        val sub = dir.resolve(id).normalize()
        require(sub.parent == dir) { "map path escapes maps dir: $sub" }
        return sub
    }

    /** `<data>/maps/<id>.vmap`; rejects ids that are not plain slugs or would escape the maps folder. */
    fun storePath(data: Path, id: String): Path {
        require(isValidId(id)) { "invalid map id: $id" }
        val dir = mapsDir(data)
        val file = dir.resolve("$id.vmap").normalize()
        require(file.parent == dir) { "map path escapes maps dir: $file" }
        return file
    }
}
