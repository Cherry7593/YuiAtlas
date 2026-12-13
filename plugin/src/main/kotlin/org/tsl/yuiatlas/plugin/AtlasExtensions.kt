package org.tsl.yuiatlas.plugin

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import org.bukkit.plugin.Plugin
import org.bukkit.plugin.ServicePriority
import org.bukkit.plugin.ServicesManager
import org.tsl.yuiatlas.api.LineMarker
import org.tsl.yuiatlas.api.MapMarker
import org.tsl.yuiatlas.api.MarkerSetSpec
import org.tsl.yuiatlas.api.PoiMarker
import org.tsl.yuiatlas.api.ShapeMarker
import org.tsl.yuiatlas.api.YuiAtlasApi
import java.nio.charset.StandardCharsets.UTF_8
import java.util.concurrent.atomic.AtomicReference

/** 扩展 API 的输入校验；规则与 `YuiAtlasApi` 文档、`docs/http-api-v1.md` 第 9 节一致 */
internal object ExtensionRules {
    private val KEY = Regex("[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")
    private val NAMESPACE = Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
    private val SEGMENT = Regex("[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
    private val HEX = Regex("#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})")
    private val RGBA = Regex("""rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(0|1|0?\.\d{1,6}|1\.0{1,6})\s*\)""")
    private val DATA_ICON = Regex("data:image/(?:svg\\+xml|png);base64,[A-Za-z0-9+/]+={0,2}")
    const val EXT_PREFIX = "/api/v1/ext/"
    private const val MAX_ICON = 64 * 1024

    fun isKey(v: String) = KEY.matches(v)
    fun isNamespace(v: String) = NAMESPACE.matches(v)
    fun isPath(v: String) = v.length <= 1024 && v.split('/').let { s -> s.size in 1..16 && s.all(SEGMENT::matches) }
    fun isWorld(v: String) = v.isNotBlank() && v.length <= 128 && v.none(Char::isISOControl)
    fun isColor(v: String) = HEX.matches(v) ||
        RGBA.matchEntire(v)?.groupValues?.subList(1, 4)?.all { it.toInt() <= 255 } == true
    fun isIconUrl(v: String): Boolean {
        if (v.length > MAX_ICON) return false
        if (DATA_ICON.matches(v)) return true
        if (!v.startsWith(EXT_PREFIX)) return false
        val rest = v.substring(EXT_PREFIX.length)
        val slash = rest.indexOf('/')
        return slash > 0 && isNamespace(rest.substring(0, slash)) && isPath(rest.substring(slash + 1))
    }
    /** 纯文本：非空白（[allowBlank] 时可空）、长度上限，单行文本拒绝全部控制字符，多行只放行 `\n` 与 `\t` */
    fun isText(v: String, max: Int, multiline: Boolean = false, allowBlank: Boolean = false) =
        v.length <= max && (allowBlank || v.isNotBlank()) &&
            v.none { it.isISOControl() && !(multiline && (it == '\n' || it == '\t')) }

    fun key(v: String, what: String) = require(isKey(v)) { "invalid $what" }
    fun namespace(v: String) = require(isNamespace(v)) { "invalid namespace" }
    fun path(v: String) = require(isPath(v)) { "invalid path" }
    fun world(v: String) = require(isWorld(v)) { "invalid world" }
}

/**
 * 按世界分组的结构化标记图层，纯内存、线程安全。写入时立即校验并序列化成 JSON（之后调用方再改自己的集合也不影响），
 * 每个世界的整体响应体与强 ETag 在锁外惰性构建，按版本发布并缓存到下次变更；锁内只做常数级的表操作，
 * 所以一个世界的大图层不会挡住其他世界的写入。[changed] 在锁外以世界 id 调用；内容未变的写入不通知。
 * [close] 之后写入抛 [IllegalStateException]，删除类调用静默无效。
 */
internal class MarkerSetRegistry(private val changed: (String) -> Unit) {
    private class Entry(val id: String, val owner: String, val sorting: Int, val json: String)
    private class World {
        val sets = HashMap<String, Entry>()
        var version = 0L
        var body: ExtensionBody? = null
        /** JSON 字符数之和（内存预算） */
        var chars = 0L
        /** 同一世界同时只构建一份正文 */
        val build = Any()
    }

    private val lock = Any()
    private val worlds = HashMap<String, World>()
    /** 全局单调版本：世界被删空后重建也不会与旧快照撞号 */
    private var stamp = 0L
    private var total = 0L
    private var closed = false

    private fun touch(w: World) {
        w.version = ++stamp
        w.body = null
    }

    private fun drop(world: String, w: World, e: Entry) {
        w.sets.remove(e.id)
        w.chars -= e.json.length
        total -= e.json.length
        if (w.sets.isEmpty()) worlds.remove(world) else touch(w)
    }

    fun put(world: String, setId: String, spec: MarkerSetSpec) {
        ExtensionRules.world(world)
        ExtensionRules.key(setId, "setId")
        require(spec.id == setId) { "set.id must equal setId" }
        val json = encode(spec)
        while (true) {
            // 大图层的逐字比较放在锁外；回锁后旧条目已被别人换掉就重来
            val old = synchronized(lock) {
                check(!closed) { "YuiAtlas is disabled" }
                worlds[world]?.sets?.get(setId)
            }
            if (old?.json == json) return
            val stored = synchronized(lock) {
                check(!closed) { "YuiAtlas is disabled" }
                val w = worlds[world]
                if (w?.sets?.get(setId) !== old) return@synchronized false
                val delta = json.length - (old?.json?.length ?: 0).toLong()
                check(old != null || (w?.sets?.size ?: 0) < MAX_SETS_PER_WORLD) { "too many marker sets in $world" }
                check((w?.chars ?: 0) + delta <= MAX_WORLD_CHARS) { "marker sets of $world exceed $MAX_WORLD_CHARS characters" }
                check(total + delta <= MAX_TOTAL_CHARS) { "marker sets exceed $MAX_TOTAL_CHARS characters" }
                val target = w ?: World().also { worlds[world] = it }
                target.sets[setId] = Entry(setId, spec.owner, spec.sorting, json)
                target.chars += delta
                total += delta
                touch(target)
                true
            }
            if (stored) break
        }
        changed(world)
    }

    fun remove(world: String, setId: String) {
        synchronized(lock) {
            val w = worlds[world] ?: return
            drop(world, w, w.sets[setId] ?: return)
        }
        changed(world)
    }

    fun clearOwner(owner: String) {
        ExtensionRules.key(owner, "owner")
        val touched = synchronized(lock) {
            val out = ArrayList<String>()
            val it = worlds.entries.iterator()
            while (it.hasNext()) {
                val (world, w) = it.next()
                val gone = w.sets.values.filter { it.owner == owner }
                if (gone.isEmpty()) continue
                out += world
                for (e in gone) {
                    w.sets.remove(e.id)
                    w.chars -= e.json.length
                    total -= e.json.length
                }
                if (w.sets.isEmpty()) it.remove() else touch(w)
            }
            out
        }
        touched.forEach(changed)
    }

    /** 停用：永久关闭并清空，不通知 */
    fun close() = synchronized(lock) {
        closed = true
        worlds.clear()
        total = 0
    }

    fun size(world: String): Int = synchronized(lock) { worlds[world]?.sets?.size ?: 0 }

    /** `GET /api/v1/worlds/{world}/marker-sets` 的正文：按 (sorting, id) 排序的图层数组 */
    fun body(world: String): ExtensionBody {
        while (true) {
            val w = synchronized(lock) {
                val w = worlds[world] ?: return EMPTY
                w.body?.let { return it }
                w
            }
            // 锁外构建；同一世界的并发未命中排队等第一份结果，不重复拼接整份正文
            synchronized(w.build) {
                val snapshot = synchronized(lock) {
                    if (worlds[world] === w) w.body ?: (w.sets.values.toList() to w.version) else null
                }
                when (snapshot) {
                    null -> Unit // 世界在等待期间被删空或重建：重新取
                    is ExtensionBody -> return snapshot
                    else -> {
                        @Suppress("UNCHECKED_CAST")
                        val (sets, version) = snapshot as Pair<List<Entry>, Long>
                        val sorted = sets.sortedWith(compareBy<Entry>({ it.sorting }, { it.id }))
                        val body = jsonBody(sorted.joinToString(",", "[", "]") { it.json }.toByteArray(UTF_8))
                        synchronized(lock) { if (w.version == version) w.body = body }
                        return body
                    }
                }
            }
        }
    }

    private fun encode(spec: MarkerSetSpec): String {
        require(ExtensionRules.isText(spec.label, MAX_LABEL)) { "invalid set label" }
        require(spec.owner.isEmpty() || ExtensionRules.isKey(spec.owner)) { "invalid owner" }
        check(spec.markers.size <= MAX_MARKERS) { "too many markers" }
        var points = 0
        var estimate = 0L
        val markers = JsonArray(spec.markers.size)
        for ((key, m) in spec.markers) {
            require(key == m.id) { "marker key must equal marker.id: $key" }
            points += when (m) {
                is LineMarker -> m.points.size
                is ShapeMarker -> m.polygon.size
                is PoiMarker -> 1
            }
            check(points <= MAX_POINTS) { "too many points in set ${spec.id}" }
            // 先按输入估算，超大图层在拼出巨型字符串之前就被拒绝
            estimate += 256L + m.label.length + (m.detail?.length ?: 0) + ((m as? PoiMarker)?.iconUrl?.length ?: 0) +
                72L * when (m) { is LineMarker -> m.points.size; is ShapeMarker -> m.polygon.size; is PoiMarker -> 0 }
            check(estimate <= MAX_SET_CHARS) { "marker set ${spec.id} exceeds $MAX_SET_CHARS characters" }
            markers.add(encode(m))
        }
        return JsonObject().apply {
            addProperty("id", spec.id)
            addProperty("label", spec.label)
            addProperty("owner", spec.owner)
            addProperty("toggleable", spec.toggleable)
            addProperty("defaultHidden", spec.defaultHidden)
            addProperty("sorting", spec.sorting)
            add("markers", markers)
        }.toString().also { check(it.length <= MAX_SET_CHARS) { "marker set ${spec.id} exceeds $MAX_SET_CHARS characters" } }
    }

    private fun encode(m: MapMarker): JsonObject {
        ExtensionRules.key(m.id, "marker id")
        require(ExtensionRules.isText(m.label, MAX_LABEL)) { "invalid label for ${m.id}" }
        require(m.detail?.let { ExtensionRules.isText(it, MAX_DETAIL, multiline = true, allowBlank = true) } != false) { "invalid detail for ${m.id}" }
        require(m.minDistance.isFinite() && m.minDistance >= 0 && !m.maxDistance.isNaN() && m.maxDistance >= m.minDistance) {
            "invalid distance range for ${m.id}"
        }
        val o = JsonObject()
        fun finite(vararg v: Double) = require(v.all(Double::isFinite)) { "coordinates must be finite for ${m.id}" }
        fun color(name: String, v: String) {
            require(ExtensionRules.isColor(v)) { "invalid $name for ${m.id}" }
            o.addProperty(name, v)
        }
        fun unit(name: String, v: Float) {
            require(v.isFinite() && v in 0f..1f) { "$name must be within 0..1 for ${m.id}" }
            o.addProperty(name, v)
        }
        fun width(v: Float) {
            require(v.isFinite() && v > 0f && v <= 64f) { "lineWidth must be within (0, 64] for ${m.id}" }
            o.addProperty("lineWidth", v)
        }
        o.addProperty("type", when (m) { is PoiMarker -> "poi"; is LineMarker -> "line"; is ShapeMarker -> "shape" })
        o.addProperty("id", m.id)
        o.addProperty("label", m.label)
        o.addProperty("detail", m.detail)
        when (m) {
            is PoiMarker -> {
                finite(m.x, m.y, m.z)
                require(m.iconUrl?.let(ExtensionRules::isIconUrl) != false) { "unsafe iconUrl for ${m.id}" }
                require(m.iconAnchorX in 0..512 && m.iconAnchorY in 0..512) { "icon anchor must be within 0..512 for ${m.id}" }
                o.addProperty("x", m.x)
                o.addProperty("y", m.y)
                o.addProperty("z", m.z)
                o.addProperty("iconUrl", m.iconUrl)
                o.addProperty("iconAnchorX", m.iconAnchorX)
                o.addProperty("iconAnchorY", m.iconAnchorY)
            }
            is LineMarker -> {
                require(m.points.size >= 2) { "a line needs at least 2 points: ${m.id}" }
                o.add("points", JsonArray(m.points.size).apply {
                    for (p in m.points) {
                        finite(p.x, p.y, p.z)
                        add(JsonArray(3).apply { add(p.x); add(p.y); add(p.z) })
                    }
                })
                color("color", m.color)
                unit("alpha", m.alpha)
                width(m.lineWidth)
                o.addProperty("depthTest", m.depthTest)
            }
            is ShapeMarker -> {
                require(m.polygon.size >= 3) { "a shape needs at least 3 points: ${m.id}" }
                finite(m.minY)
                m.maxY?.let { require(it.isFinite() && it >= m.minY) { "maxY must be finite and >= minY for ${m.id}" } }
                o.add("polygon", JsonArray(m.polygon.size).apply {
                    for (p in m.polygon) {
                        finite(p.x, p.z)
                        add(JsonArray(2).apply { add(p.x); add(p.z) })
                    }
                })
                o.addProperty("minY", m.minY)
                o.addProperty("maxY", m.maxY)
                color("lineColor", m.lineColor)
                color("fillColor", m.fillColor)
                unit("fillAlpha", m.fillAlpha)
                width(m.lineWidth)
                o.addProperty("depthTest", m.depthTest)
            }
        }
        o.addProperty("minDistance", m.minDistance)
        // JSON 没有 Infinity：不限远时写 null
        o.addProperty("maxDistance", m.maxDistance.takeIf(Double::isFinite))
        o.addProperty("listed", m.listed)
        return o
    }

    companion object {
        const val JSON = "application/json; charset=utf-8"
        const val MAX_SETS_PER_WORLD = 256
        const val MAX_MARKERS = 20_000
        const val MAX_POINTS = 200_000
        const val MAX_LABEL = 128
        const val MAX_DETAIL = 4_000
        /** 单个图层、单个世界、全部世界的序列化 JSON 字符数上限 */
        const val MAX_SET_CHARS = 8L * 1024 * 1024
        const val MAX_WORLD_CHARS = 32L * 1024 * 1024
        const val MAX_TOTAL_CHARS = 64L * 1024 * 1024
        private val EMPTY = jsonBody("[]".toByteArray(UTF_8))
        private fun jsonBody(bytes: ByteArray) = ExtensionBody(bytes, "\"" + HttpEncoding.digestTag(bytes) + "\"", JSON)
    }
}

/**
 * 网页扩展：按命名空间注册的静态资源，以及地图页需要自动加载的脚本与样式。纯内存、线程安全。
 * 清单（`/api/v1/ext/manifest.json`）按注册顺序列出脚本与样式的站内绝对路径。
 */
internal class WebExtensionRegistry {
    private val lock = Any()
    private val assets = HashMap<String, HashMap<String, ExtensionBody>>()
    private val scripts = LinkedHashSet<String>()
    private val styles = LinkedHashSet<String>()
    private var total = 0L
    private var manifest: String? = null
    private var closed = false

    fun putAsset(namespace: String, path: String, contentType: String, bytes: ByteArray) {
        ExtensionRules.namespace(namespace)
        ExtensionRules.path(path)
        val type = normalizeType(contentType)
        check(bytes.size <= MAX_ASSET) { "asset larger than $MAX_ASSET bytes" }
        val copy = bytes.copyOf()
        // ETag 同时绑定类型：同一字节换了 MIME 也必须让浏览器重新取（304 不带 Content-Type）
        val asset = ExtensionBody(copy, "\"" + HttpEncoding.digestTag(type.toByteArray(UTF_8) + 0.toByte() + copy) + "\"", type)
        synchronized(lock) {
            check(!closed) { "YuiAtlas is disabled" }
            val map = assets.getOrPut(namespace) { HashMap() }
            val next = total - (map[path]?.bytes?.size ?: 0) + copy.size
            if (next > MAX_TOTAL) {
                if (map.isEmpty()) assets.remove(namespace)
                throw IllegalStateException("web extension assets exceed $MAX_TOTAL bytes")
            }
            map[path] = asset
            total = next
            // 替换成别的类型后，旧的脚本/样式登记不再成立
            val url = url(namespace, path)
            if (type != JS) scripts.remove(url)
            if (type != CSS) styles.remove(url)
            manifest = null
        }
    }

    fun addScript(namespace: String, path: String) = link(namespace, path, JS, scripts)

    fun addStyle(namespace: String, path: String) = link(namespace, path, CSS, styles)

    private fun link(namespace: String, path: String, type: String, into: MutableSet<String>) {
        ExtensionRules.namespace(namespace)
        ExtensionRules.path(path)
        synchronized(lock) {
            check(!closed) { "YuiAtlas is disabled" }
            val asset = assets[namespace]?.get(path)
            requireNotNull(asset) { "register the asset $namespace/$path first" }
            require(asset.contentType == type) { "$namespace/$path must be $type" }
            if (into.add(url(namespace, path))) manifest = null
        }
    }

    fun unregister(namespace: String) {
        ExtensionRules.namespace(namespace)
        val prefix = url(namespace, "")
        synchronized(lock) {
            assets.remove(namespace)?.values?.forEach { total -= it.bytes.size }
            scripts.removeIf { it.startsWith(prefix) }
            styles.removeIf { it.startsWith(prefix) }
            manifest = null
        }
    }

    /** 停用：永久关闭并清空 */
    fun close() = synchronized(lock) {
        closed = true
        assets.clear()
        scripts.clear()
        styles.clear()
        total = 0
        manifest = null
    }

    fun asset(namespace: String, path: String): ExtensionBody? {
        if (!ExtensionRules.isNamespace(namespace) || !ExtensionRules.isPath(path)) return null
        return synchronized(lock) { assets[namespace]?.get(path) }
    }

    fun manifest(): String = synchronized(lock) {
        manifest ?: JsonObject().apply {
            add("scripts", JsonArray().apply { scripts.forEach(::add) })
            add("styles", JsonArray().apply { styles.forEach(::add) })
        }.toString().also { manifest = it }
    }

    private fun url(namespace: String, path: String) = ExtensionRules.EXT_PREFIX + namespace + "/" + path

    companion object {
        const val MAX_ASSET = 32 * 1024 * 1024
        const val MAX_TOTAL = 256L * 1024 * 1024
        const val JS = "text/javascript; charset=utf-8"
        const val CSS = "text/css; charset=utf-8"
        private val TYPES = mapOf(
            "text/javascript" to JS,
            "application/javascript" to JS,
            "text/css" to CSS,
            "application/json" to "application/json; charset=utf-8",
            "text/plain" to "text/plain; charset=utf-8",
            "image/png" to "image/png",
            "image/svg+xml" to "image/svg+xml",
            "image/webp" to "image/webp",
            "image/jpeg" to "image/jpeg",
            "image/gif" to "image/gif",
            "font/woff2" to "font/woff2",
            "font/woff" to "font/woff",
            "application/wasm" to "application/wasm",
            "application/octet-stream" to "application/octet-stream",
        )

        /** 只接受白名单内的类型，参数只允许 `charset=utf-8`；返回规范化后的响应头值 */
        fun normalizeType(contentType: String): String {
            val parts = contentType.split(';').map { it.trim().lowercase() }
            val params = parts.drop(1).filter { it.isNotEmpty() }
            require(params.all { it.replace(" ", "") == "charset=utf-8" }) { "unsupported content type parameters" }
            return requireNotNull(TYPES[parts[0]]) { "unsupported content type ${parts[0]}" }
        }
    }
}

/**
 * [YuiAtlasApi] 的实现：两个注册表的门面，生命周期跟随插件（跨 `/yuiatlas reload` 保留）。
 * 当前运行代通过 [attach] 接收标记图层变更，关闭时 [detach]；插件停用时 [close] 永久失效并释放全部内容与回调：
 * 之后的写入抛 [IllegalStateException]，删除类调用静默无效。
 */
class AtlasExtensions(
    private val worlds: () -> Set<String> = { emptySet() },
    private val url: () -> String? = { null },
) : YuiAtlasApi {
    private val listener = AtomicReference<((String) -> Unit)?>()
    internal val markerSets = MarkerSetRegistry { world -> listener.get()?.invoke(world) }
    internal val web = WebExtensionRegistry()

    internal fun attach(onMarkerSets: (String) -> Unit) = listener.set(onMarkerSets)
    internal fun detach(onMarkerSets: (String) -> Unit) = listener.compareAndSet(onMarkerSets, null)

    fun close() {
        markerSets.close()
        web.close()
        listener.set(null)
    }

    override fun worldIds(): Set<String> = worlds().toSet()
    override fun publicUrl(): String? = url()?.takeIf { it.isNotBlank() }
    override fun putMarkerSet(world: String, setId: String, set: MarkerSetSpec) = markerSets.put(world, setId, set)
    override fun removeMarkerSet(world: String, setId: String) = markerSets.remove(world, setId)
    override fun clearMarkerSetsByOwner(owner: String) = markerSets.clearOwner(owner)
    override fun registerWebAsset(namespace: String, path: String, contentType: String, bytes: ByteArray) =
        web.putAsset(namespace, path, contentType, bytes)
    override fun registerWebScript(namespace: String, path: String) = web.addScript(namespace, path)
    override fun registerWebStyle(namespace: String, path: String) = web.addStyle(namespace, path)
    override fun unregisterWebExtension(namespace: String) = web.unregister(namespace)
}

/** Bukkit 服务注册：启用时登记 [YuiAtlasApi]，停用时注销本插件全部服务并清空注册内容（不留跨类加载器的引用） */
internal object AtlasServices {
    fun register(services: ServicesManager, plugin: Plugin, api: AtlasExtensions) =
        services.register(YuiAtlasApi::class.java, api, plugin, ServicePriority.Normal)

    fun unregister(services: ServicesManager, plugin: Plugin, api: AtlasExtensions?) {
        try {
            services.unregisterAll(plugin)
        } finally {
            api?.close()
        }
    }
}
