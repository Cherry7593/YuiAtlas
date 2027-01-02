package org.tsl.yuiatlas.plugin

import org.bukkit.configuration.file.YamlConfiguration
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ExplorerRulesTest {
    private fun parse(text: String): Pair<ExplorerSettings, List<String>> {
        val warnings = ArrayList<String>()
        val root = YamlConfiguration().apply { loadFromString(text.trimIndent()) }
        return AtlasConfig.parse(root, Path.of("data"), { warnings += it }, checkFiles = false).explorer to warnings
    }

    @Test
    fun `explorer is off unless enabled`() {
        assertEquals(ExplorerSettings(), parse("").first)
        assertFalse(parse("explorer:\n  hidden-biomes: ['*']").first.enabled)
        assertFalse(parse(Files.readString(Path.of("src/main/resources/config.yml"))).first.enabled)
        val (on, warnings) = parse("""
            explorer:
              enabled: true
              hidden-structures: ['minecraft:village*', buried_treasure]
              force-include-structures: ['minecraft:village_plains']
              hidden-biomes: ['mypack:*']
        """)
        assertEquals(ExplorerSettings(true, listOf("minecraft:village*", "buried_treasure"), listOf("minecraft:village_plains"), listOf("mypack:*")), on)
        assertEquals(emptyList(), warnings)
    }

    @Test
    fun `an unreadable hiding rule keeps the search off`() {
        for (bad in listOf("hidden-structures: ['minecraft：village']", "hidden-biomes: {a: b}", "hidden-structures:\n  - minecraft: village")) {
            val (settings, warnings) = parse("explorer:\n  enabled: true\n  " + bad.replace("\n", "\n  "))
            assertFalse(settings.enabled, bad)
            assertEquals(1, warnings.size, bad)
        }
    }

    @Test
    fun `hidden and forced patterns`() {
        val v = ExplorerVisibility(ExplorerSettings(true, listOf("Village*", "mypack:*", "*treasure"), listOf("mypack:towers/*"), listOf("*:crystal*")))
        fun s(id: String) = v.visible(ExplorerKind.STRUCTURES, id)
        assertFalse(s("minecraft:village_plains"))
        assertFalse(s("minecraft:buried_treasure"))
        assertFalse(s("other:lost_treasure"))
        assertFalse(s("mypack:ruin"))
        assertTrue(s("mypack:towers/sky"), "forced")
        assertTrue(s("other:village_plains"), "a pattern without namespace means minecraft")
        assertTrue(s("minecraft:igloo"))
        assertFalse(v.visible(ExplorerKind.BIOMES, "mypack:crystal_forest"))
        assertTrue(v.visible(ExplorerKind.BIOMES, "mypack:ruin"), "structure rules do not apply to biomes")
        assertFalse(ExplorerVisibility(ExplorerSettings(hiddenStructures = listOf("*"))).visible(ExplorerKind.STRUCTURES, "minecraft:igloo"))
    }

    @Test
    fun `origin follows the namespace`() {
        assertEquals(ExplorerOrigin.VANILLA, ExplorerOrigin.of("minecraft:igloo"))
        assertEquals(ExplorerOrigin.DATAPACK, ExplorerOrigin.of("minecraftplus:igloo"))
    }

    @Test
    fun `owner names win over bundled ones and the template changes nothing`(@TempDir dir: Path) {
        val warnings = ArrayList<String>()
        fun load() = ExplorerLabels.load(dir, warnings::add)
        val bundled = load()
        assertEquals("雪屋", bundled.name(ExplorerKind.STRUCTURES, "minecraft:igloo"))
        assertEquals("Sky One", bundled.name(ExplorerKind.STRUCTURES, "mypack:towers/sky_one"))
        val file = dir.resolve("explorer-translations.yml")
        assertTrue(Files.exists(file))
        assertEquals(bundled.digest, load().digest)

        Files.writeString(file, "structures:\n  mypack:a.b: 点号塔\n  minecraft:igloo: 冰屋\nbiomes:\n  mypack:crystal_forest: 水晶森林\n")
        val custom = load()
        assertEquals("点号塔", custom.name(ExplorerKind.STRUCTURES, "mypack:a.b"))
        assertEquals("冰屋", custom.name(ExplorerKind.STRUCTURES, "minecraft:igloo"))
        assertEquals("水晶森林", custom.name(ExplorerKind.BIOMES, "mypack:crystal_forest"))
        assertEquals(emptyList(), warnings)

        Files.writeString(file, "structures: [\n")
        assertEquals("雪屋", load().name(ExplorerKind.STRUCTURES, "minecraft:igloo"))
        assertEquals(1, warnings.size)
    }
}
