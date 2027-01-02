package org.tsl.yuiatlas.plugin

import org.bukkit.configuration.ConfigurationSection
import org.tsl.yuiatlas.core.extract.Dimension
import java.nio.file.Files
import java.nio.file.InvalidPathException
import java.nio.file.Path

/** Optional map page modules (`web.features`); published in `/api/v1/meta` as `features`. */
data class WebFeatures(
    val globalSearch: Boolean = true,
    val themeToggle: Boolean = true,
    val localeToggle: Boolean = true,
    val altitude: Boolean = false,
    val stats: Boolean = true,
    val coordsCopy: Boolean = true,
    /** Also a privacy switch: when `false` the server never publishes positions or player counts. */
    val players: Boolean = true,
    val markers: Boolean = true,
    /** Off by default: it exposes TPS and the location of active regions to every visitor. */
    val healthMonitor: Boolean = false,
)

/** Only effective while [WebFeatures.healthMonitor] is on. */
data class HealthSettings(
    val sampleIntervalSeconds: Long = 5,
    /** Folia: publish the bounds and load of every active region. */
    val showRegions: Boolean = true,
)

/** Presentation defaults and module switches forwarded to the map page. */
data class WebUi(
    /** `auto`, `zh-CN` or `en`. */
    val locale: String = "auto",
    /** `light`, `dark` or `system`. */
    val theme: String = "light",
    /** HTTP(S) URL or same-origin path; empty when not configured. */
    val logoUrl: String = "",
    /** Lowercase `#rrggbb`; empty when not configured. */
    val accentColor: String = "",
    val features: WebFeatures = WebFeatures(),
    val health: HealthSettings = HealthSettings(),
)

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
    /** CSP `frame-ancestors` sources, validated and never empty. */
    val frameAncestors: List<String> = AtlasConfig.DEFAULT_FRAME_ANCESTORS,
    val ui: WebUi = WebUi(),
) {
    // AtlasConfig's generated toString delegates here; never include credentials or URLs.
    override fun toString() = "WebSettings(enabled=$enabled, port=$port, apiToken=<redacted>)"
}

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
    val explorer: ExplorerSettings = ExplorerSettings(),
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
        val DEFAULT_FRAME_ANCESTORS = listOf("'self'")
        val WEB_LOCALES = listOf("auto", "zh-CN", "en")
        val WEB_THEMES = listOf("light", "dark", "system")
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

        /** Absolute HTTP(S), `./…` or `/…` but not `//…`; browsers read `\` as `/`, so it is rejected everywhere. */
        private val LOGO_URL = Regex("(https?://([^\\s\\p{Cntrl}\\\\/?#]+)|\\./|/(?!/))[^\\s\\p{Cntrl}\\\\]*", RegexOption.IGNORE_CASE)
        private val ACCENT_COLOR = Regex("#[0-9a-fA-F]{6}")
        /** `https://` + the longest DNS name + `:65535`. */
        private const val MAX_ORIGIN_LENGTH = 8 + 253 + 6
        private const val HOST_LABEL = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"
        private val FRAME_ORIGIN = Regex("https?://$HOST_LABEL(\\.$HOST_LABEL)*(:([0-9]{1,5}))?")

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
            fun resolve(key: String, raw: String): Path? = try {
                dataFolder.resolve(raw).normalize()
            } catch (_: InvalidPathException) {
                warn("配置 $key 路径无效，已忽略")
                null
            }

            val web = WebSettings(
                enabled = r.bool(root, "web.enabled", true),
                bind = r.string(root, "web.bind", DEFAULT_BIND).ifBlank { DEFAULT_BIND },
                port = r.long(root, "web.port", DEFAULT_PORT.toLong(), 0L..65535L).toInt(),
                publicUrl = r.string(root, "web.public-url", "").trimEnd('/').let { url ->
                    if (url.isEmpty() || PUBLIC_URL.matches(url)) url
                    else "".also { warn("配置 web.public-url 无效，需以 http:// 或 https:// 开头，已改为未配置") }
                },
                corsOrigins = if (root.get("web.cors-origins") == null) DEFAULT_CORS_ORIGINS
                else r.stringList(root, "web.cors-origins"),
                apiToken = r.string(root, "web.api-token", ""),
                staticOverrideDir = r.string(root, "web.static-override-dir", "").takeIf { it.isNotBlank() }?.let { raw ->
                    val p = resolve("web.static-override-dir", raw) ?: return@let null
                    if (!checkFiles || Files.isDirectory(p)) p
                    else null.also { warn("web.static-override-dir 指向的目录不存在，已改用内置前端") }
                },
                title = r.string(root, "web.title", "").replace(LINE_BREAKS, " ").trim().let { title ->
                    val length = title.codePointCount(0, title.length)
                    if (length <= MAX_TITLE_LENGTH) title
                    else title.substring(0, title.offsetByCodePoints(0, MAX_TITLE_LENGTH)).trimEnd().also {
                        warn("配置 web.title 过长（$length 字符），已截断为前 $MAX_TITLE_LENGTH 个字符")
                    }
                },
                frameAncestors = frameAncestors(root, r, warn),
                ui = webUi(root, r, warn),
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
                    val p = resolve("resources.vanilla-jar", raw) ?: return@let null
                    if (!checkFiles || Files.isRegularFile(p)) p
                    else null.also { warn("resources.vanilla-jar 指向的文件不存在，方块模型将不可用") }
                },
                resourcePacks = r.stringList(root, "resources.resource-packs").mapNotNull { raw ->
                    val p = resolve("resources.resource-packs", raw) ?: return@mapNotNull null
                    if (!checkFiles || Files.exists(p)) p
                    else null.also { warn("resources.resource-packs 中的资源包不存在，已跳过") }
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

            return AtlasConfig(web, render, resources, live, defaults, overrides, explorer(root, r, warn))
        }

        /** Fails closed: a hiding rule that cannot be understood keeps the whole search off instead of leaking positions. */
        private fun explorer(root: ConfigurationSection, r: ConfigReader, warn: (String) -> Unit): ExplorerSettings {
            r.expectSection(root, "explorer")
            if (!r.bool(root, "explorer.enabled", false)) return ExplorerSettings()
            var valid = true
            fun patterns(key: String): List<String> {
                val path = "explorer.$key"
                val raw = root.get(path)
                if (raw != null && raw !is List<*> && raw !is String) {
                    valid = false
                    warn("配置 $path 需要字符串列表，为避免误公开位置，群系与结构搜索未开启")
                    return emptyList()
                }
                return r.stringList(root, path).onEach {
                    if (ExplorerVisibility.isPattern(it)) return@onEach
                    valid = false
                    warn("配置 $path 中的 $it 不是有效的 ID，为避免误公开位置，群系与结构搜索未开启")
                }
            }
            val settings = ExplorerSettings(true, patterns("hidden-structures"), patterns("force-include-structures"), patterns("hidden-biomes"))
            return if (valid) settings else ExplorerSettings()
        }

        private fun webUi(root: ConfigurationSection, r: ConfigReader, warn: (String) -> Unit): WebUi {
            r.expectSection(root, "web.features")
            r.expectSection(root, "web.health")
            val features = WebFeatures()
            val health = HealthSettings()
            fun feature(key: String, def: Boolean) = r.bool(root, "web.features.$key", def)
            return WebUi(
                locale = r.choice(root, "web.locale", WEB_LOCALES, "auto"),
                theme = r.choice(root, "web.theme", WEB_THEMES, "light"),
                logoUrl = r.string(root, "web.logo-url", "").let { url ->
                    if (url.isEmpty() || isLogoUrl(url)) url
                    else "".also { warn("配置 web.logo-url 无效，需为 http(s) 地址或以 ./、/ 开头的站内路径，已改为未配置") }
                },
                accentColor = r.string(root, "web.accent-color", "").let { color ->
                    if (color.isEmpty() || ACCENT_COLOR.matches(color)) color.lowercase()
                    else "".also { warn("配置 web.accent-color 无效，格式为 #RRGGBB，已改为未配置") }
                },
                features = WebFeatures(
                    globalSearch = feature("global-search", features.globalSearch),
                    themeToggle = feature("theme-toggle", features.themeToggle),
                    localeToggle = feature("locale-toggle", features.localeToggle),
                    altitude = feature("altitude", features.altitude),
                    stats = feature("stats", features.stats),
                    coordsCopy = feature("coords-copy", features.coordsCopy),
                    players = feature("players", features.players),
                    markers = feature("markers", features.markers),
                    healthMonitor = feature("health-monitor", features.healthMonitor),
                ),
                health = HealthSettings(
                    sampleIntervalSeconds = r.long(
                        root, "web.health.sample-interval-seconds", health.sampleIntervalSeconds, 1L..60L,
                    ),
                    showRegions = r.bool(root, "web.health.show-regions", health.showRegions),
                ),
            )
        }

        /** Fails closed: an empty list, or one whose entries are all invalid, forbids embedding. */
        private fun frameAncestors(root: ConfigurationSection, r: ConfigReader, warn: (String) -> Unit): List<String> {
            val path = "web.frame-ancestors"
            val raw = root.get(path) ?: return DEFAULT_FRAME_ANCESTORS
            if (raw !is List<*> && raw !is String) {
                warn("配置 $path 需要字符串列表，已改用 'self'")
                return DEFAULT_FRAME_ANCESTORS
            }
            val sources = r.stringList(root, path).mapNotNull { item ->
                val source = item.lowercase()
                when {
                    // YAML strips the quotes of a plain 'self' / 'none' entry.
                    source.trim('\'') == "self" -> "'self'"
                    source.trim('\'') == "none" -> "'none'"
                    isFrameOrigin(source) -> source
                    else -> null.also { warn("配置 $path 中的条目无效，只支持 'self'、'none' 或 http(s)://域名[:端口]，已忽略") }
                }
            }.distinct()
            return if (sources.isEmpty() || "'none'" in sources) listOf("'none'") else sources
        }

        private fun isLogoUrl(url: String): Boolean {
            val match = LOGO_URL.matchEntire(url) ?: return false
            val authority = match.groupValues[2]
            return authority.isEmpty() || HttpOrigins.parseAuthority(authority) != null
        }

        private fun isFrameOrigin(source: String): Boolean {
            // Also bounds the regex: its repeated labels recurse once per label.
            if (source.length > MAX_ORIGIN_LENGTH) return false
            val match = FRAME_ORIGIN.matchEntire(source) ?: return false
            val port = match.groupValues.last()
            return port.isEmpty() || port.toInt() in 1..65535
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
                else -> def.also { invalid(label, def) }
            }
        }
    }

    fun string(sec: ConfigurationSection, path: String, def: String): String {
        val v = sec.get(path) ?: return def
        if (v is ConfigurationSection || v is List<*>) return def.also { invalid(path, def) }
        return v.toString().trim()
    }

    /** One of [options], ignoring case and treating `_` as `-`; blank means [def]. */
    fun choice(sec: ConfigurationSection, path: String, options: List<String>, def: String): String {
        val raw = string(sec, path, def).ifEmpty { return def }
        val key = raw.replace('_', '-')
        return options.firstOrNull { it.equals(key, ignoreCase = true) } ?: def.also {
            warn("配置 $path 无效，可选 ${options.joinToString("、")}，已改用 $def")
        }
    }

    fun expectSection(sec: ConfigurationSection, path: String) {
        val v = sec.get(path) ?: return
        if (v !is ConfigurationSection) warn("$path 不是有效的配置段，已使用默认值")
    }

    fun long(sec: ConfigurationSection, path: String, def: Long, range: LongRange, label: String = path): Long {
        val v = sec.get(path) ?: return def
        val n = when (v) {
            is Int, is Long, is Short, is Byte -> (v as Number).toLong()
            is Number -> v.toDouble().takeIf { it % 1.0 == 0.0 && it in Long.MIN_VALUE.toDouble()..Long.MAX_VALUE.toDouble() }?.toLong()
            else -> v.toString().trim().toLongOrNull()
        }
        if (n == null || n !in range) {
            warn("配置 $label 无效，取值范围 ${range.first}~${range.last}，已改用 $def")
            return def
        }
        return n
    }

    fun ratio(sec: ConfigurationSection, path: String, def: Double): Double {
        val v = sec.get(path) ?: return def
        val d = (v as? Number)?.toDouble() ?: v.toString().trim().toDoubleOrNull()
        if (d == null || d.isNaN() || d <= 0.0 || d > 1.0) {
            warn("配置 $path 无效，需大于 0 且不超过 1，已改用 $def")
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
            else -> base.dimension.also { warn("配置 $label.dimension 无效，可选 auto、overworld、nether、end") }
        }
        val name = if (allowName) {
            sec.get("display-name")?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.takeLabel(64) ?: base.displayName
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

    private fun invalid(path: String, def: Any) = warn("配置 $path 无效，已改用 $def")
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
    fun storePath(data: Path, id: String): Path = shardDir(data, id).resolveSibling("$id.vmap")
}
