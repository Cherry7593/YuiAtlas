package org.tsl.yuiatlas.api

/**
 * YuiAtlas 对其他插件公开的扩展 API，通过 Bukkit `ServicesManager` 获取：
 *
 * ```kotlin
 * val atlas = server.servicesManager.load(YuiAtlasApi::class.java) ?: return
 * ```
 *
 * 全部方法线程安全，不做 IO、不等待其他线程的长任务，可从任意异步或区域线程调用；写入会在调用线程上校验并
 * 序列化（耗时与图层大小成正比），大图层建议在异步线程提交。YuiAtlas `/yuiatlas reload` 不会清空已注册内容；
 * YuiAtlas 自身停用时服务注销、实例永久失效（之后写入抛 [IllegalStateException]，删除类调用无效）。附属插件停用时应调用
 * [clearMarkerSetsByOwner] 与 [unregisterWebExtension] 清理自己的内容。参数不合法时抛 [IllegalArgumentException]，
 * 超出容量上限抛 [IllegalStateException]。
 *
 * 安全键（setId、markerId、owner）：1..128 个 ASCII 字母数字或 `_ . : -`，首字符为字母数字。
 * 命名空间：1..64 个 ASCII 字母数字或 `_ -`。资源路径：以 `/` 分隔的 1..16 段，每段 1..128 个 ASCII 字母数字或 `_ . -`，
 * 首字符为字母数字或 `_`（因此不可能出现 `.`、`..` 或隐藏文件）。
 */
interface YuiAtlasApi {
    /** 当前地图启用的世界 id（与网页 `/api/v1/worlds/{world}` 一致）；尚未启动时为空集合 */
    fun worldIds(): Set<String>

    /** 配置的公开访问地址（无末尾 `/`），未配置时为 null */
    fun publicUrl(): String?

    /** 新增或整体替换 [world] 下的标记图层 [setId]（[set] 的 id 必须等于 [setId]）；内容不变时不推送 */
    fun putMarkerSet(world: String, setId: String, set: MarkerSetSpec)

    /** 删除 [world] 下的标记图层；不存在时什么也不做 */
    fun removeMarkerSet(world: String, setId: String)

    /** 删除所有世界中 owner 等于 [owner] 的标记图层 */
    fun clearMarkerSetsByOwner(owner: String)

    /** 注册（或替换）网页扩展静态资源，经 `/api/v1/ext/{namespace}/{path}` 对外提供；单个最大 32 MiB，全部合计最大 256 MiB */
    fun registerWebAsset(namespace: String, path: String, contentType: String, bytes: ByteArray)

    /** 让地图页自动加载一个已注册的 JavaScript 资源（必须先 [registerWebAsset]，类型为 `text/javascript`） */
    fun registerWebScript(namespace: String, path: String)

    /** 让地图页自动加载一个已注册的样式表资源（必须先 [registerWebAsset]，类型为 `text/css`） */
    fun registerWebStyle(namespace: String, path: String)

    /** 移除该命名空间的全部资源与脚本、样式注册 */
    fun unregisterWebExtension(namespace: String)
}

data class Point2d(val x: Double, val z: Double)

data class Point3d(val x: Double, val y: Double, val z: Double)

/**
 * 一个可在网页侧边栏开关的标记图层。[owner] 通常填插件命名空间，便于 [YuiAtlasApi.clearMarkerSetsByOwner] 一键清理；
 * [markers] 的键必须等于对应标记的 id。[sorting] 越小越靠前。
 */
data class MarkerSetSpec @JvmOverloads constructor(
    val id: String,
    val label: String,
    val owner: String = "",
    val toggleable: Boolean = true,
    val defaultHidden: Boolean = false,
    val sorting: Int = 0,
    val markers: Map<String, MapMarker> = emptyMap(),
)

/**
 * 地图标记。所有文本按纯文本显示（网页端只用 textContent）。距离裁切：相机到标记的距离在
 * `[minDistance, maxDistance]` 内才显示。
 */
sealed class MapMarker {
    abstract val id: String
    abstract val label: String
    abstract val detail: String?
    abstract val minDistance: Double
    abstract val maxDistance: Double
    /** 是否出现在侧边栏「查找 · 地标」列表中 */
    abstract val listed: Boolean
}

/**
 * 兴趣点。[iconUrl] 只能是 `data:image/svg+xml;base64,…`、`data:image/png;base64,…` 或 `/api/v1/ext/{namespace}/{path}`；
 * [iconAnchorX]/[iconAnchorY] 为图标内对准坐标点的像素位置。
 */
data class PoiMarker @JvmOverloads constructor(
    override val id: String,
    override val label: String,
    override val detail: String?,
    val x: Double,
    val y: Double,
    val z: Double,
    val iconUrl: String? = null,
    val iconAnchorX: Int = 16,
    val iconAnchorY: Int = 16,
    override val minDistance: Double = 0.0,
    override val maxDistance: Double = Double.POSITIVE_INFINITY,
    override val listed: Boolean = true,
) : MapMarker()

/** 折线。颜色只接受 `#RGB`、`#RRGGBB`、`#RRGGBBAA` 或 `rgba(r, g, b, a)` */
data class LineMarker @JvmOverloads constructor(
    override val id: String,
    override val label: String,
    override val detail: String?,
    val points: List<Point3d>,
    val color: String,
    val alpha: Float = 1f,
    val lineWidth: Float = 2f,
    val depthTest: Boolean = false,
    override val minDistance: Double = 0.0,
    override val maxDistance: Double = Double.POSITIVE_INFINITY,
    override val listed: Boolean = true,
) : MapMarker()

/** 水平多边形（x/z），位于 [minY]；给出 [maxY] 时画成立体框（顶面、底面与竖边） */
data class ShapeMarker @JvmOverloads constructor(
    override val id: String,
    override val label: String,
    override val detail: String?,
    val polygon: List<Point2d>,
    val minY: Double,
    val maxY: Double? = null,
    val lineColor: String,
    val fillColor: String,
    val fillAlpha: Float = 0.25f,
    val lineWidth: Float = 2f,
    val depthTest: Boolean = false,
    override val minDistance: Double = 0.0,
    override val maxDistance: Double = Double.POSITIVE_INFINITY,
    override val listed: Boolean = true,
) : MapMarker()
