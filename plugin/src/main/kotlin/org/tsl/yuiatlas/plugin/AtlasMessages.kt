package org.tsl.yuiatlas.plugin

import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.Locale

/**
 * Final player-facing command copy. Pure JVM (no Bukkit types) so the exact wording is unit-tested.
 * Commands must not send any text that is not produced here.
 */
object AtlasMessages {
    const val NO_PERMISSION = "你没有权限执行该操作"
    const val PLAYER_ONLY = "该命令需要由玩家在游戏内执行"
    const val LINK_TEXT = "点击打开当前位置的 3D 地图"
    const val LINK_HOVER = "点击在浏览器中打开 YuiAtlas 3D 地图"
    const val PUBLIC_URL_MISSING = "网页地图访问地址尚未配置，请联系管理员设置 public-url"
    const val STATUS_HEADER = "YuiAtlas 运行状态"
    const val WEB_RUNNING = "运行中"
    const val WEB_STOPPED = "已关闭"
    const val NO_MARKERS = "当前世界还没有地标"
    const val RELOADED = "已重载 YuiAtlas 配置与资源包"
    const val HELP_HEADER = "YuiAtlas 常用指令"
    const val HELP_LINK = "/yuiatlas link - 获取当前位置的 3D 地图链接"
    const val HELP_STATUS = "/yuiatlas status - 查看地图体积与后台任务状态"
    const val HELP_RENDER = "/yuiatlas render <世界|all> - 后台全量扫描地图"
    const val HELP_MARKER = "/yuiatlas marker add|remove|list - 管理网页地图地标"
    const val HELP_COMPACT = "/yuiatlas compact <世界|all> - 整理压缩地图归档"
    const val HELP_EXPLORER = "/yuiatlas explorer status|scan|stop - 管理群系与结构索引"
    const val HELP_RELOAD = "/yuiatlas reload - 重载配置与资源包"

    const val STARTING = "YuiAtlas 还没有启动完成，请稍后再试"
    const val EXPLORER_DISABLED = "群系与结构搜索未开启，请在 config.yml 中启用 explorer.enabled 后重载"
    const val EXPLORER_BUSY = "群系与结构索引正在扫描中，请稍后再试"
    const val EXPLORER_STOPPED = "已停止索引扫描，已完成的部分会保留"
    const val EXPLORER_IDLE = "当前没有进行中的索引扫描"
    const val EXPLORER_STATUS_HEADER = "群系与结构索引状态"
    const val EXPLORER_PAUSED = "自动更新已暂停，执行 /yuiatlas explorer scan 可继续"
    const val EXPLORER_QUEUED = "  等待扫描"
    const val EXPLORER_INCOMPLETE = "  首次扫描还没完成，目前只能搜到一部分"

    fun explorerScanStarted(worldName: String) = "已开始后台建立世界 $worldName 的群系与结构索引，进度可通过 /yuiatlas explorer status 查看"
    fun explorerWorld(worldName: String, regions: Int, structures: Long, structureTypes: Int, biomeTypes: Int) =
        "· $worldName：已索引 $regions 个区域文件｜结构 $structures 处，共 $structureTypes 种｜群系 $biomeTypes 种"
    fun explorerUnavailable(worldName: String) = "· $worldName：索引文件无法使用，请查看控制台日志"
    fun explorerDamaged(regions: Int) = "  有 $regions 个区域文件存在读取出错的区块，已保留原有数据"

    /** Help lines in order; the first entry is the header, `link` is the only non-admin command. */
    fun help(admin: Boolean): List<String> = listOf(HELP_HEADER) + AtlasSubcommand.visible(admin).map { it.helpLine }

    fun webStatus(running: Boolean, port: Int, wsCount: Int, queueSize: Int): String =
        "网页服务 ${if (running) WEB_RUNNING else WEB_STOPPED}｜监听端口 $port｜在线观看 $wsCount 人｜待更新超区块 $queueSize 个"

    fun worldStatus(worldName: String, superChunks: Long, sizeBytes: Long, generation: Long): String =
        "· $worldName：$superChunks 个超区块｜${formatSize(sizeBytes)}｜版本 #$generation"

    /** Numeric-only scan progress line shown under a world that is being scanned. */
    fun scanProgress(regionsDone: Int, regionsTotal: Int, percent: Double): String =
        "  $regionsDone/$regionsTotal｜${String.format(Locale.ROOT, "%.1f", percent)}%"

    fun scanStarted(worldName: String) = "已开始后台扫描世界 $worldName，进度可通过 /yuiatlas status 查看"
    fun scanBusy(worldName: String) = "世界 $worldName 正在扫描中，请稍后再试"
    fun worldNotFound(worldName: String) = "未找到已启用的世界 $worldName"
    fun markerAdded(label: String, id: String) = "已添加地标「$label」（编号 $id），网页地图将自动同步"
    fun markerRemoved(label: String, id: String) = "已移除地标「$label」（编号 $id）"
    fun markerNotFound(id: String) = "未找到编号为 $id 的地标"
    fun compactQueued(worldName: String) = "已提交 $worldName 的地图压缩整理任务"

    /** Dynamic data line for `/yuiatlas marker list`. */
    fun markerLine(label: String, id: String, x: Double, y: Double, z: Double): String =
        "· $label（编号 $id）｜${floor(x)}, ${floor(y)}, ${floor(z)}"

    /**
     * Web map URL centred on a block position. [publicUrl] has no trailing `/`; the frontend reads
     * the `world`, `x`, `y` and `z` query parameters.
     */
    fun mapLink(publicUrl: String, worldId: String, x: Double, y: Double, z: Double): String {
        val world = URLEncoder.encode(worldId, StandardCharsets.UTF_8)
        return "${publicUrl.trimEnd('/')}/?world=$world&x=${floor(x)}&y=${floor(y)}&z=${floor(z)}"
    }

    fun formatSize(bytes: Long): String = when {
        bytes < 1024 -> "$bytes B"
        bytes < 1024L * 1024 -> String.format(Locale.ROOT, "%.1f KB", bytes / 1024.0)
        bytes < 1024L * 1024 * 1024 -> String.format(Locale.ROOT, "%.1f MB", bytes / (1024.0 * 1024))
        else -> String.format(Locale.ROOT, "%.2f GB", bytes / (1024.0 * 1024 * 1024))
    }

    private fun floor(v: Double): Long = Math.floor(v).toLong()
}

/** Keep a UTF-16 length budget without splitting a supplementary character. */
internal fun String.takeLabel(limit: Int): String {
    if (length <= limit) return this
    val splitPair = limit > 0 && this[limit - 1].isHighSurrogate() && this[limit].isLowSurrogate()
    return take(if (splitPair) limit - 1 else limit)
}

/** Declaration order is the help and tab-completion order. Unknown commands show help. */
internal enum class AtlasSubcommand(val helpLine: String, val adminOnly: Boolean = true) {
    LINK(AtlasMessages.HELP_LINK, adminOnly = false),
    STATUS(AtlasMessages.HELP_STATUS),
    RENDER(AtlasMessages.HELP_RENDER),
    MARKER(AtlasMessages.HELP_MARKER),
    COMPACT(AtlasMessages.HELP_COMPACT),
    EXPLORER(AtlasMessages.HELP_EXPLORER),
    RELOAD(AtlasMessages.HELP_RELOAD);

    val key = name.lowercase(Locale.ROOT)

    companion object {
        fun parse(arg: String?) = entries.firstOrNull { it.key == arg?.lowercase(Locale.ROOT) }
        fun visible(admin: Boolean) = entries.filter { !it.adminOnly || admin }
    }
}
