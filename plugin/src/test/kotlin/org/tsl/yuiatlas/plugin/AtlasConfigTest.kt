package org.tsl.yuiatlas.plugin

import org.bukkit.configuration.file.YamlConfiguration
import org.tsl.yuiatlas.core.extract.Dimension
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import kotlin.io.path.createDirectories
import kotlin.io.path.writeText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AtlasConfigTest {
    private val data: Path = Path.of("/srv/plugins/YuiAtlas")

    private fun yaml(text: String) = YamlConfiguration().apply { loadFromString(text.trimIndent()) }

    private fun parse(text: String, checkFiles: Boolean = false, folder: Path = data): Pair<AtlasConfig, List<String>> {
        val warnings = mutableListOf<String>()
        return AtlasConfig.parse(yaml(text), folder, { warnings += it }, checkFiles) to warnings
    }

    @Test
    fun `bundled config parses without warnings`() {
        val text = Files.readString(Paths.get("src/main/resources/config.yml"))
        val (cfg, warnings) = parse(text)
        assertEquals(emptyList(), warnings)
        assertEquals(WebSettings(true, "0.0.0.0", 8125, "", listOf("*"), "", null), cfg.web)
        assertEquals(RenderSettings(2, 60L, 0.35, false), cfg.render)
        assertEquals(ResourceSettings(null, emptyList()), cfg.resources)
        assertEquals(LiveSettings(1000L, true, true), cfg.live)
        assertEquals(20L, cfg.live.intervalTicks)
        assertEquals(WorldSettings(), cfg.worldDefaults)
        assertEquals("主世界", cfg.world("world").displayName)
        assertEquals("下界", cfg.world("world_nether").displayName)
        assertEquals("末地", cfg.world("world_the_end").displayName)
        assertNull(cfg.world("other").displayName)
    }

    @Test
    fun `bundled config contains exactly the documented keys`() {
        val root = yaml(Files.readString(Paths.get("src/main/resources/config.yml")))
        assertEquals(setOf("web", "render", "resources", "live", "explorer", "worlds"), root.getKeys(false))
        assertEquals(
            setOf("enabled", "bind", "port", "public-url", "cors-origins", "api-token", "static-override-dir", "title",
                "locale", "theme", "logo-url", "accent-color", "frame-ancestors", "features", "health"),
            root.getConfigurationSection("web")!!.getKeys(false),
        )
        assertEquals(
            setOf("global-search", "theme-toggle", "locale-toggle", "altitude", "stats", "coords-copy", "players", "markers",
                "health-monitor"),
            root.getConfigurationSection("web.features")!!.getKeys(false),
        )
        assertEquals(setOf("sample-interval-seconds", "show-regions"), root.getConfigurationSection("web.health")!!.getKeys(false))
        assertEquals(
            setOf("worker-threads", "flush-interval-seconds", "compact-dead-ratio", "initial-scan-on-start"),
            root.getConfigurationSection("render")!!.getKeys(false),
        )
        assertEquals(setOf("vanilla-jar", "resource-packs"), root.getConfigurationSection("resources")!!.getKeys(false))
        assertEquals(
            setOf("avatar-url", "player-update-interval-ms", "hide-spectators", "hide-vanished"),
            root.getConfigurationSection("live")!!.getKeys(false),
        )
        assertEquals(setOf("enabled", "hidden-structures", "force-include-structures", "hidden-biomes"),
            root.getConfigurationSection("explorer")!!.getKeys(false))
    }

    @Test
    fun `empty config falls back to defaults`() {
        val (cfg, warnings) = parse("")
        assertEquals(emptyList(), warnings)
        assertEquals(WebSettings(true, "0.0.0.0", 8125, "", listOf("*"), "", null), cfg.web)
        assertEquals(RenderSettings(2, 60L, 0.35, false), cfg.render)
        assertEquals(ResourceSettings(null, emptyList()), cfg.resources)
        assertEquals(LiveSettings(1000L, true, true), cfg.live)
        assertEquals(WorldSettings(), cfg.world("world"))
    }

    @Test
    fun `web title defaults to empty and is trimmed`() {
        assertEquals("", parse("").first.web.title)
        assertEquals("", parse("web:\n  title: '   '").first.web.title)
        val (cfg, warnings) = parse("web:\n  title: '  TSL 3D 地图  '")
        assertEquals("TSL 3D 地图", cfg.web.title)
        assertTrue(warnings.isEmpty())
    }

    @Test
    fun `web title line breaks become spaces`() {
        val (cfg, warnings) = parse("web:\n  title: \"TSL\\n3D\\r\\n地图\"")
        assertEquals("TSL 3D 地图", cfg.web.title)
        assertTrue(warnings.isEmpty())
    }

    @Test
    fun `overlong web title is truncated with a warning`() {
        val long = "地".repeat(70) + "😀"
        val (cfg, warnings) = parse("web:\n  title: '$long'")
        assertEquals("地".repeat(AtlasConfig.MAX_TITLE_LENGTH), cfg.web.title)
        assertTrue(warnings.single().contains("web.title"), warnings.toString())
        val emoji = "地".repeat(AtlasConfig.MAX_TITLE_LENGTH - 1) + "😀😀"
        assertEquals("地".repeat(AtlasConfig.MAX_TITLE_LENGTH - 1) + "😀", parse("web:\n  title: '$emoji'").first.web.title,
            "truncation never splits a surrogate pair")
        val exact = "a".repeat(AtlasConfig.MAX_TITLE_LENGTH)
        val (ok, none) = parse("web:\n  title: '$exact'")
        assertEquals(exact, ok.web.title)
        assertTrue(none.isEmpty())
    }

    @Test
    fun `web UI settings accept documented values`() {
        val (cfg, warnings) = parse(
            """
            web:
              locale: ZH_cn
              theme: Dark
              logo-url: ./assets/logo.svg
              accent-color: '#FF8800'
              features:
                global-search: false
                altitude: on
                players: false
                health-monitor: true
              health:
                sample-interval-seconds: 60
                show-regions: false
            """,
        )
        assertEquals(emptyList(), warnings)
        assertEquals(
            WebUi("zh-CN", "dark", "./assets/logo.svg", "#ff8800",
                WebFeatures(globalSearch = false, altitude = true, players = false, healthMonitor = true), HealthSettings(60, false)),
            cfg.web.ui,
        )
        assertEquals("en", parse("web:\n  locale: EN").first.web.ui.locale)
        assertEquals("system", parse("web:\n  theme: system").first.web.ui.theme)
    }

    @Test
    fun `invalid web UI settings warn and use defaults`() {
        val (cfg, warnings) = parse(
            """
            web:
              locale: fr
              theme: neon
              accent-color: red
              logo-url: ftp://host/a.png
              features:
                players: maybe
              health:
                sample-interval-seconds: 0
                show-regions: perhaps
            """,
        )
        assertEquals(WebUi(), cfg.web.ui)
        for (key in listOf("web.locale", "web.theme", "web.accent-color", "web.logo-url", "web.features.players",
            "web.health.sample-interval-seconds", "web.health.show-regions")) {
            assertEquals(1, warnings.count { key in it }, "$key in $warnings")
        }
        val (scalar, scalarWarnings) = parse("web:\n  features: 3\n  health: [ ]")
        assertEquals(WebUi(), scalar.web.ui)
        assertEquals(2, scalarWarnings.size, scalarWarnings.toString())
    }

    @Test
    fun `logo url only allows http and same-origin paths`() {
        for (url in listOf("https://cdn.example.com/a.png?v=1", "http://localhost:8080/a.svg", "/logo.png", "./logo.png", "/")) {
            val (cfg, warnings) = parse("web:\n  logo-url: '$url'")
            assertEquals(url, cfg.web.ui.logoUrl)
            assertTrue(warnings.isEmpty(), url)
        }
        for (url in listOf("//evil.example/a.png", "/\\evil.example/a.png", "javascript:alert(1)", "data:image/png;base64,AA", "logo.png",
            "../logo.png", "https://", "https://bad host/a.png", "/a b.png", "https://:8080/a.png", "https://example.org:99999/a.png")) {
            val (cfg, warnings) = parse("web:\n  logo-url: '$url'")
            assertEquals("", cfg.web.ui.logoUrl, url)
            assertTrue(warnings.single().contains("web.logo-url"), url)
        }
        assertEquals("", parse("web:\n  logo-url: \"/a\\nb.png\"").first.web.ui.logoUrl)
        for (color in listOf("#fff", "#12345g", "ff8800", "#ff880011")) {
            assertEquals("", parse("web:\n  accent-color: '$color'").first.web.ui.accentColor, color)
        }
    }

    @Test
    fun `frame ancestors are validated and fail closed`() {
        fun frames(yaml: String) = parse("web:\n  frame-ancestors: $yaml").let { (cfg, warnings) -> cfg.web.frameAncestors to warnings.size }
        assertEquals(listOf("'self'"), parse("").first.web.frameAncestors)
        assertEquals(listOf("'self'", "https://www.example.com", "http://localhost:3000") to 0,
            frames("""["'self'", HTTPS://www.Example.com, "http://localhost:3000"]"""))
        assertEquals(listOf("'self'") to 0, frames("['self']"), "YAML drops the quotes of a plain 'self'")
        assertEquals(listOf("'none'") to 0, frames("""["'self'", "'none'", "https://a.example"]"""))
        assertEquals(listOf("'none'") to 0, frames("[]"))
        assertEquals(listOf("'self'") to 1, frames("12"))
        for (bad in listOf("*", "https:", "https://*.example.com", "https://a.example/path", "https://a.example/", "https://a.example?q",
            "https://a.example#f", "https://a.example;script-src *", "https://a b", "data:", "https://a.example:0", "https://a.example:70000",
            "https://user@a.example", "https://a.example\\nX: y", "https://" + "a.".repeat(50_000) + "a")) {
            assertEquals(listOf("'self'") to 1, frames("[\"'self'\", \"$bad\"]"), bad)
            assertEquals(listOf("'none'") to 1, frames("[\"$bad\"]"), "$bad fails closed")
        }
    }

    @Test
    fun `avatar templates require HTTP or HTTPS`() {
        for (url in listOf("", "http://localhost:8080/{uuid}", "HTTPS://example.org/{uuid-dashed}?name={name}")) {
            val (cfg, warnings) = parse("live:\n  avatar-url: ' $url '")
            assertEquals(url, cfg.live.avatarUrl)
            assertTrue(warnings.isEmpty())
        }
        for (url in listOf("//host/{uuid}", "data:image/png,abc", "ftp://host", "https://", "https://bad host")) {
            val (cfg, warnings) = parse("live:\n  avatar-url: '$url'")
            assertEquals("", cfg.live.avatarUrl)
            assertTrue(warnings.single().contains("live.avatar-url"))
        }
    }

    @Test
    fun `explicit values are parsed`() {
        val (cfg, warnings) = parse(
            """
            web:
              enabled: false
              bind: 127.0.0.1
              port: 0
              public-url: "https://map.example.com/"
              cors-origins: [ "https://map.example.com", "", "https://map.example.com", "http://localhost:5173" ]
              api-token: secret
              static-override-dir: web
            render:
              worker-threads: 6
              flush-interval-seconds: 30
              compact-dead-ratio: 0.25
              initial-scan-on-start: true
            resources:
              vanilla-jar: /opt/mc/client.jar
              resource-packs: [ resourcepacks/a.zip, sub/b ]
            live:
              player-update-interval-ms: 120
              hide-spectators: false
              hide-vanished: off
            """,
        )
        assertEquals(emptyList(), warnings)
        assertEquals(
            WebSettings(
                false, "127.0.0.1", 0, "https://map.example.com",
                listOf("https://map.example.com", "http://localhost:5173"), "secret", data.resolve("web"),
            ),
            cfg.web,
        )
        assertEquals(RenderSettings(6, 30L, 0.25, true), cfg.render)
        assertEquals(
            ResourceSettings(
                Path.of("/opt/mc/client.jar"),
                listOf(data.resolve("resourcepacks/a.zip"), data.resolve("sub/b")),
            ),
            cfg.resources,
        )
        assertEquals(LiveSettings(120L, false, false), cfg.live)
        assertEquals(3L, cfg.live.intervalTicks, "intervals round up to whole ticks")
    }

    @Test
    fun `empty cors-origins list means same-origin only`() {
        assertEquals(emptyList(), parse("web:\n  cors-origins: []").first.web.corsOrigins)
    }

    @Test
    fun `invalid values warn and use defaults`() {
        val (cfg, warnings) = parse(
            """
            web:
              enabled: maybe
              port: 70000
              public-url: map.example.com
              cors-origins: 12
            render:
              worker-threads: 999
              flush-interval-seconds: 0
              compact-dead-ratio: 1.5
              initial-scan-on-start: sometimes
            live:
              player-update-interval-ms: 2.5
            worlds:
              default:
                nether-ceiling-y: 99999
                dimension: moon
              broken: 3
            """,
        )
        assertEquals(true, cfg.web.enabled)
        assertEquals(AtlasConfig.DEFAULT_PORT, cfg.web.port)
        assertEquals("", cfg.web.publicUrl)
        assertEquals(emptyList(), cfg.web.corsOrigins)
        assertEquals(AtlasConfig.DEFAULT_WORKER_THREADS, cfg.render.workerThreads)
        assertEquals(AtlasConfig.DEFAULT_FLUSH_INTERVAL_SECONDS, cfg.render.flushIntervalSeconds)
        assertEquals(AtlasConfig.DEFAULT_COMPACT_DEAD_RATIO, cfg.render.compactDeadRatio)
        assertFalse(cfg.render.initialScanOnStart)
        assertEquals(AtlasConfig.DEFAULT_PLAYER_UPDATE_INTERVAL_MS, cfg.live.playerUpdateIntervalMs)
        assertEquals(WorldSettings.DEFAULT_NETHER_CEILING_Y, cfg.worldDefaults.netherCeilingY)
        assertNull(cfg.worldDefaults.dimension)
        assertFalse("broken" in cfg.worldOverrides)
        val joined = warnings.joinToString("\n")
        for (key in listOf(
            "web.enabled", "web.port", "web.public-url", "web.cors-origins", "render.worker-threads",
            "render.flush-interval-seconds", "render.compact-dead-ratio", "render.initial-scan-on-start",
            "live.player-update-interval-ms", "worlds.default.nether-ceiling-y", "worlds.default.dimension", "worlds.broken",
        )) {
            assertTrue(key in joined, "missing warning for $key in:\n$joined")
        }
        assertTrue(warnings.none { it.endsWith("。") }, "warnings must not end with a full stop")
    }

    @Test
    fun `world overrides inherit defaults`() {
        val (cfg, warnings) = parse(
            """
            worlds:
              default:
                deep-caves: true
                nether-ceiling-y: 110
              world_nether:
                display-name: "  下界  "
                nether-ceiling-y: 100
              Creative:
                enabled: false
              custom_end:
                dimension: end
                deep-caves: false
              custom_auto:
                dimension: auto
            """,
        )
        assertEquals(emptyList(), warnings)
        assertEquals(WorldSettings(true, null, null, true, 110), cfg.world("world"))
        assertEquals(WorldSettings(true, "下界", null, true, 100), cfg.world("world_nether"))
        assertFalse(cfg.world("Creative").enabled)
        assertFalse(cfg.world("creative").enabled, "world lookup falls back to case-insensitive")
        assertEquals(WorldSettings(true, null, Dimension.END, false, 110), cfg.world("custom_end"))
        assertNull(cfg.world("custom_auto").dimension)
    }

    @Test
    fun `world display name never ends in half a character`() {
        val prefix = "地".repeat(63)
        val (cfg, warnings) = parse("worlds:\n  w:\n    display-name: '${prefix}\uD840\uDC00'")
        assertEquals(prefix, cfg.world("w").displayName)
        assertTrue(warnings.isEmpty())
    }

    @Test
    fun `default section ignores display-name`() {
        val (cfg, _) = parse(
            """
            worlds:
              default:
                display-name: shared
            """,
        )
        assertNull(cfg.world("world").displayName)
    }

    @Test
    fun `invalid paths are skipped independently even before checking file existence`() {
        val root = yaml("").apply {
            set("web.static-override-dir", "bad\u0000path")
            set("resources.vanilla-jar", "bad\u0000path")
            set("resources.resource-packs", listOf("a.zip", "bad\u0000path", "sub/../b.zip"))
        }
        val warnings = mutableListOf<String>()
        val config = AtlasConfig.parse(root, data, warnings::add, checkFiles = false)
        assertNull(config.web.staticOverrideDir)
        assertNull(config.resources.vanillaJar)
        assertEquals(listOf(data.resolve("a.zip"), data.resolve("b.zip")), config.resources.resourcePacks)
        assertEquals(3, warnings.size)
        assertTrue(warnings.none { "bad" in it })
    }

    @Test
    fun `configuration diagnostics name fields without echoing secrets or malformed values`() {
        val (cfg, warnings) = parse(
            """
            web:
              api-token: [private-value]
              public-url: 'https://map.example/?token=private-value'
              frame-ancestors: ['https://user:private-value@map.example']
              port: "private-value\ninvalid"
            """,
        )
        assertEquals("", cfg.web.apiToken)
        for (field in listOf("api-token", "public-url", "frame-ancestors", "port")) {
            assertEquals(1, warnings.count { "web.$field" in it })
        }
        assertTrue(warnings.none { "private-value" in it || '\n' in it })
        val valid = parse("web:\n  api-token: private-value").first
        assertEquals("private-value", valid.web.apiToken)
        assertFalse("private-value" in valid.toString())
        assertFalse("private-value" in valid.web.toString())
    }

    @Test
    fun `missing files are dropped with warnings when checked`() {
        val dir = Files.createTempDirectory("yuiatlas-config")
        try {
            dir.resolve("client.jar").writeText("jar")
            dir.resolve("packs/present").createDirectories()
            dir.resolve("web").createDirectories()
            val (ok, okWarnings) = parse(
                """
                web:
                  static-override-dir: web
                resources:
                  vanilla-jar: client.jar
                  resource-packs: [ packs/present ]
                """,
                checkFiles = true,
                folder = dir,
            )
            assertEquals(emptyList(), okWarnings)
            assertEquals(dir.resolve("client.jar"), ok.resources.vanillaJar)
            assertEquals(listOf(dir.resolve("packs/present")), ok.resources.resourcePacks)
            assertEquals(dir.resolve("web"), ok.web.staticOverrideDir)

            val (missing, warnings) = parse(
                """
                web:
                  static-override-dir: nope
                resources:
                  vanilla-jar: absent.jar
                  resource-packs: [ packs/present, gone.zip ]
                """,
                checkFiles = true,
                folder = dir,
            )
            assertNull(missing.web.staticOverrideDir)
            assertNull(missing.resources.vanillaJar)
            assertEquals(listOf(dir.resolve("packs/present")), missing.resources.resourcePacks)
            assertEquals(3, warnings.size, warnings.joinToString("\n"))

            val (blank, blankWarnings) = parse("resources:\n  vanilla-jar: \"\"", checkFiles = true, folder = dir)
            assertNull(blank.resources.vanillaJar)
            assertEquals(emptyList(), blankWarnings)
        } finally {
            dir.toFile().deleteRecursively()
        }
    }

    @Test
    fun `world ids are safe slugs`() {
        assertEquals("world", AtlasPaths.worldId("world"))
        assertEquals("world_nether", AtlasPaths.worldId("World_Nether"))
        assertEquals("evil", AtlasPaths.worldId("../evil"))
        assertEquals("a_b_c", AtlasPaths.worldId("a b/c"))
        assertEquals("world", AtlasPaths.worldId(".."))
        assertEquals("world", AtlasPaths.worldId("世界"))
        assertEquals("con_", AtlasPaths.worldId("CON"))
        assertEquals(AtlasPaths.MAX_ID_LENGTH, AtlasPaths.worldId("x".repeat(200)).length)
        for (name in listOf("world", "../evil", "a b/c", "..", "世界", "CON", "x".repeat(200), "-_-")) {
            assertTrue(AtlasPaths.isValidId(AtlasPaths.worldId(name)), name)
        }
    }

    @Test
    fun `colliding world names get unique ids`() {
        val ids = AtlasPaths.uniqueIds(listOf("World", "world", "WORLD", "other", "x".repeat(60), "X".repeat(60)))
        assertEquals("world", ids["World"])
        assertEquals("world-2", ids["world"])
        assertEquals("world-3", ids["WORLD"])
        assertEquals("other", ids["other"])
        val longIds = listOf(ids.getValue("x".repeat(60)), ids.getValue("X".repeat(60)))
        assertEquals(2, longIds.toSet().size)
        assertTrue(longIds.all { AtlasPaths.isValidId(it) })
        assertEquals(ids.size, ids.values.toSet().size)
    }

    @Test
    fun `store paths stay inside the maps folder`() {
        val base = Path.of("/srv/data")
        assertEquals(Path.of("/srv/data/maps/world.vmap"), AtlasPaths.storePath(base, "world"))
        assertEquals(Path.of("/srv/data/maps/world"), AtlasPaths.shardDir(base, "world"))
        for (bad in listOf("../world", "a/b", "", "World", ".hidden", "con", "a".repeat(AtlasPaths.MAX_ID_LENGTH + 1))) {
            assertFailsWith<IllegalArgumentException>(bad) { AtlasPaths.storePath(base, bad) }
            assertFailsWith<IllegalArgumentException>(bad) { AtlasPaths.shardDir(base, bad) }
        }
    }
}
