package org.tsl.yuiatlas.plugin

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import org.bukkit.plugin.Plugin
import org.bukkit.plugin.ServicePriority
import org.bukkit.plugin.ServicesManager
import org.tsl.yuiatlas.api.MarkerSetSpec
import org.tsl.yuiatlas.api.YuiAtlasApi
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
        val asset = ExtensionBody(copy, HttpEncoding.etag(copy, type), type)
        synchronized(lock) {
            check(!closed) { "YuiAtlas is disabled" }
            val next = total - (assets[namespace]?.get(path)?.bytes?.size ?: 0) + copy.size
            check(next <= MAX_TOTAL) { "web extension assets exceed $MAX_TOTAL bytes" }
            assets.getOrPut(namespace) { HashMap() }[path] = asset
            total = next
            // 替换成别的类型后，旧的脚本/样式登记不再成立
            val url = url(namespace, path)
            if (type != JS && scripts.remove(url)) manifest = null
            if (type != CSS && styles.remove(url)) manifest = null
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
            val removed = assets.remove(namespace) ?: return
            removed.values.forEach { total -= it.bytes.size }
            if (scripts.removeIf { it.startsWith(prefix) }) manifest = null
            if (styles.removeIf { it.startsWith(prefix) }) manifest = null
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
            "application/json" to JSON,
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
    worlds: () -> Set<String> = { emptySet() },
    url: () -> String? = { null },
) : YuiAtlasApi {
    // Both providers capture the plugin; a stale service handle must not follow a later enable.
    @Volatile private var worlds = worlds
    @Volatile private var url = url

    // null 表示重载间隙，可重新绑定；disabled 表示永久停用，不再接收迟到的运行代回调。
    private val disabled: (String) -> Unit = {}
    private val listener = AtomicReference<((String) -> Unit)?>()
    internal val markerSets = MarkerSetRegistry { world -> listener.get()?.invoke(world) }
    internal val web = WebExtensionRegistry()

    internal fun attach(onMarkerSets: (String) -> Unit) {
        listener.updateAndGet { if (it === disabled) it else onMarkerSets }
    }
    internal fun detach(onMarkerSets: (String) -> Unit) = listener.compareAndSet(onMarkerSets, null)

    fun close() {
        listener.set(disabled)
        worlds = { emptySet() }
        url = { null }
        markerSets.close()
        web.close()
    }

    // close() may have run while an already captured provider was looking up the host.
    override fun worldIds(): Set<String> = worlds().toSet().takeUnless { listener.get() === disabled }.orEmpty()
    override fun publicUrl(): String? = url()?.takeIf { it.isNotBlank() && listener.get() !== disabled }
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

    fun unregister(plugin: Plugin, api: AtlasExtensions?, services: () -> ServicesManager) {
        try {
            services().unregisterAll(plugin)
        } finally {
            api?.close()
        }
    }
}
