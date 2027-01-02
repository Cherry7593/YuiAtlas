package org.tsl.yuiatlas.plugin

import org.bukkit.configuration.file.YamlConfiguration
import java.nio.file.Files
import java.nio.file.Paths
import kotlin.test.Test
import kotlin.test.assertEquals

class AtlasMessagesTest {

    @Test
    fun `fixed copy matches the final wording`() {
        assertEquals("你没有权限执行该操作", AtlasMessages.NO_PERMISSION)
        assertEquals("该命令需要由玩家在游戏内执行", AtlasMessages.PLAYER_ONLY)
        assertEquals("点击打开当前位置的 3D 地图", AtlasMessages.LINK_TEXT)
        assertEquals("点击在浏览器中打开 YuiAtlas 3D 地图", AtlasMessages.LINK_HOVER)
        assertEquals("网页地图访问地址尚未配置，请联系管理员设置 public-url", AtlasMessages.PUBLIC_URL_MISSING)
        assertEquals("YuiAtlas 运行状态", AtlasMessages.STATUS_HEADER)
        assertEquals("当前世界还没有地标", AtlasMessages.NO_MARKERS)
        assertEquals("已重载 YuiAtlas 配置与资源包", AtlasMessages.RELOADED)
    }

    @Test
    fun `help lists every command for admins and only link for players`() {
        assertEquals(
            listOf(
                "YuiAtlas 常用指令",
                "/yuiatlas link - 获取当前位置的 3D 地图链接",
                "/yuiatlas status - 查看地图体积与后台任务状态",
                "/yuiatlas render <世界|all> - 后台全量扫描地图",
                "/yuiatlas marker add|remove|list - 管理网页地图地标",
                "/yuiatlas compact <世界|all> - 整理压缩地图归档",
                "/yuiatlas explorer status|scan|stop - 管理群系与结构索引",
                "/yuiatlas reload - 重载配置与资源包",
            ),
            AtlasMessages.help(admin = true),
        )
        assertEquals(
            listOf("YuiAtlas 常用指令", "/yuiatlas link - 获取当前位置的 3D 地图链接"),
            AtlasMessages.help(admin = false),
        )
    }

    @Test
    fun `dispatch help and completion use the same command and permission table`() {
        assertEquals(listOf("link"), AtlasSubcommand.visible(false).map { it.key })
        val commands = AtlasSubcommand.visible(true)
        assertEquals(listOf("link", "status", "render", "marker", "compact", "explorer", "reload"), commands.map { it.key })
        for (sub in commands) {
            assertEquals(sub, AtlasSubcommand.parse(sub.key.uppercase()))
            assertEquals(sub.key, sub.helpLine.split(' ')[1])
            assertEquals(sub != AtlasSubcommand.LINK, sub.adminOnly)
        }
        assertEquals(null, AtlasSubcommand.parse(null))
        assertEquals(null, AtlasSubcommand.parse("unknown"))
    }

    @Test
    fun `dynamic copy is formatted exactly`() {
        assertEquals(
            "网页服务 运行中｜监听端口 8125｜在线观看 3 人｜待更新超区块 12 个",
            AtlasMessages.webStatus(running = true, port = 8125, wsCount = 3, queueSize = 12),
        )
        assertEquals(
            "网页服务 已关闭｜监听端口 8125｜在线观看 0 人｜待更新超区块 0 个",
            AtlasMessages.webStatus(running = false, port = 8125, wsCount = 0, queueSize = 0),
        )
        assertEquals("· 主世界：42 个超区块｜1.5 MB｜版本 #7", AtlasMessages.worldStatus("主世界", 42, 1536L * 1024, 7))
        assertEquals("  3/10｜30.0%", AtlasMessages.scanProgress(3, 10, 30.0))
        assertEquals("已开始后台扫描世界 world，进度可通过 /yuiatlas status 查看", AtlasMessages.scanStarted("world"))
        assertEquals("世界 world 正在扫描中，请稍后再试", AtlasMessages.scanBusy("world"))
        assertEquals("未找到已启用的世界 nope", AtlasMessages.worldNotFound("nope"))
        assertEquals("已添加地标「出生点」（编号 ab12cd34），网页地图将自动同步", AtlasMessages.markerAdded("出生点", "ab12cd34"))
        assertEquals("已移除地标「出生点」（编号 ab12cd34）", AtlasMessages.markerRemoved("出生点", "ab12cd34"))
        assertEquals("未找到编号为 ab12cd34 的地标", AtlasMessages.markerNotFound("ab12cd34"))
        assertEquals("已提交 world 的地图压缩整理任务", AtlasMessages.compactQueued("world"))
    }

    @Test
    fun `explorer copy matches the final wording`() {
        assertEquals("/yuiatlas explorer status|scan|stop - 管理群系与结构索引", AtlasMessages.HELP_EXPLORER)
        assertEquals("群系与结构搜索未开启，请在 config.yml 中启用 explorer.enabled 后重载", AtlasMessages.EXPLORER_DISABLED)
        assertEquals("已开始后台建立世界 主世界 的群系与结构索引，进度可通过 /yuiatlas explorer status 查看",
            AtlasMessages.explorerScanStarted("主世界"))
        assertEquals("群系与结构索引正在扫描中，请稍后再试", AtlasMessages.EXPLORER_BUSY)
        assertEquals("已停止索引扫描，已完成的部分会保留", AtlasMessages.EXPLORER_STOPPED)
        assertEquals("当前没有进行中的索引扫描", AtlasMessages.EXPLORER_IDLE)
        assertEquals("· 主世界：已索引 12 个区域文件｜结构 340 处，共 20 种｜群系 15 种", AtlasMessages.explorerWorld("主世界", 12, 340, 20, 15))
        assertEquals("  有 2 个区域文件存在读取出错的区块，已保留原有数据", AtlasMessages.explorerDamaged(2))
        assertEquals("· 下界：索引文件无法使用，请查看控制台日志", AtlasMessages.explorerUnavailable("下界"))
    }

    @Test
    fun `map link points at the block position`() {
        assertEquals(
            "https://map.example.com/?world=world_nether&x=-13&y=64&z=200",
            AtlasMessages.mapLink("https://map.example.com/", "world_nether", -12.5, 64.9, 200.0),
        )
    }

    @Test
    fun `plugin yml declares the yuiatlas command and two permissions`() {
        val yml = YamlConfiguration().apply {
            options().pathSeparator('/')
            loadFromString(Files.readString(Paths.get("src/main/resources/plugin.yml")))
        }
        val cmd = yml.getConfigurationSection("commands")!!
        assertEquals(setOf("yuiatlas"), cmd.getKeys(false))
        assertEquals(listOf("atlas"), cmd.getStringList("yuiatlas/aliases"))
        assertEquals("yuiatlas.use", cmd.getString("yuiatlas/permission"))
        assertEquals("你没有权限执行该操作", cmd.getString("yuiatlas/permission-message"))
        val perms = yml.getConfigurationSection("permissions")!!
        assertEquals(setOf("yuiatlas.use", "yuiatlas.admin"), perms.getKeys(false))
        assertEquals(PaperCommands.PERM_USE, cmd.getString("yuiatlas/permission"))
        assertEquals(true, perms.getBoolean("${PaperCommands.PERM_ADMIN}/children/${PaperCommands.PERM_USE}"))
        assertEquals("true", perms.get("yuiatlas.use/default").toString())
        assertEquals("op", perms.getString("yuiatlas.admin/default"))
    }
}
