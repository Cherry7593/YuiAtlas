package org.tsl.yuiatlas.plugin

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import org.tsl.yuiatlas.api.LineMarker
import org.tsl.yuiatlas.api.MapMarker
import org.tsl.yuiatlas.api.MarkerSetSpec
import org.tsl.yuiatlas.api.PoiMarker
import org.tsl.yuiatlas.api.ShapeMarker
import java.nio.charset.StandardCharsets.UTF_8

/**
 * 按世界分组的结构化标记图层。写入时立即校验并序列化，不保留调用方的集合。
 * 大字符串比较、正文构建和 [changed] 通知均在注册表锁外进行；相同内容不通知。
 * [close] 之后写入抛 [IllegalStateException]，删除类调用静默无效。
 */
internal class MarkerSetRegistry(private val changed: (String) -> Unit) {
    private class Entry(val id: String, val owner: String, val sorting: Int, val json: String)
    private class World {
        val sets = HashMap<String, Entry>()
        var version = 0L
        var body: ExtensionBody? = null
        var chars = 0L
        val build = Any()

        fun touch() {
            version++
            body = null
        }
    }

    private val lock = Any()
    private val worlds = HashMap<String, World>()
    private var total = 0L
    private var closed = false

    private fun adjustChars(w: World, delta: Long) {
        w.chars += delta
        total += delta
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
                val delta = json.length.toLong() - (old?.json?.length ?: 0)
                check(old != null || (w?.sets?.size ?: 0) < MAX_SETS_PER_WORLD) { "too many marker sets in $world" }
                check((w?.chars ?: 0L) + delta <= MAX_WORLD_CHARS) { "marker sets of $world exceed $MAX_WORLD_CHARS characters" }
                check(total + delta <= MAX_TOTAL_CHARS) { "marker sets exceed $MAX_TOTAL_CHARS characters" }
                val target = w ?: World().also { worlds[world] = it }
                target.sets[setId] = Entry(setId, spec.owner, spec.sorting, json)
                adjustChars(target, delta)
                target.touch()
                true
            }
            if (stored) break
        }
        changed(world)
    }

    fun remove(world: String, setId: String) {
        synchronized(lock) {
            val w = worlds[world] ?: return
            val removed = w.sets.remove(setId) ?: return
            adjustChars(w, -removed.json.length.toLong())
            if (w.sets.isEmpty()) worlds.remove(world) else w.touch()
        }
        changed(world)
    }

    fun clearOwner(owner: String) {
        ExtensionRules.key(owner, "owner")
        val touched = synchronized(lock) {
            val out = ArrayList<String>()
            val worldsIt = worlds.entries.iterator()
            while (worldsIt.hasNext()) {
                val (world, w) = worldsIt.next()
                var removedChars = 0L
                val removed = w.sets.values.removeIf { entry ->
                    if (entry.owner != owner) return@removeIf false
                    removedChars += entry.json.length
                    true
                }
                if (!removed) continue
                adjustChars(w, -removedChars)
                if (w.sets.isEmpty()) worldsIt.remove() else w.touch()
                out += world
            }
            out
        }
        touched.forEach(changed)
    }

    fun close() = synchronized(lock) {
        closed = true
        worlds.clear()
        total = 0
    }

    fun size(world: String): Int = synchronized(lock) { worlds[world]?.sets?.size ?: 0 }

    /** 同一世界的并发未命中共用一份正文；删空后重建的同名世界不能复用旧版本。 */
    fun body(world: String): ExtensionBody {
        while (true) {
            val w = synchronized(lock) {
                val current = worlds[world] ?: return EMPTY
                current.body?.let { return it }
                current
            }
            synchronized(w.build) build@{
                val (sets, version) = synchronized(lock) {
                    if (worlds[world] !== w) return@build
                    w.body?.let { return it }
                    w.sets.values.toMutableList() to w.version
                }
                sets.sortWith(compareBy<Entry>({ it.sorting }, { it.id }))
                val body = jsonBody(sets.joinToString(",", "[", "]") { it.json }.toByteArray(UTF_8))
                synchronized(lock) {
                    if (worlds[world] === w && w.version == version) w.body = body
                }
                return body
            }
        }
    }

    private fun encode(spec: MarkerSetSpec): String {
        require(ExtensionRules.isText(spec.label, MAX_LABEL)) { "invalid set label" }
        require(spec.owner.isEmpty() || ExtensionRules.isKey(spec.owner)) { "invalid owner" }
        check(spec.markers.size <= MAX_MARKERS) { "too many markers" }
        var points = 0L
        var estimate = 0L
        val markers = JsonArray(spec.markers.size)
        for ((key, m) in spec.markers) {
            require(key == m.id) { "marker key must equal marker.id: $key" }
            val count = when (m) {
                is LineMarker -> m.points.size
                is ShapeMarker -> m.polygon.size
                is PoiMarker -> 1
            }
            points += count
            check(points <= MAX_POINTS) { "too many points in set ${spec.id}" }
            // 先按输入估算，超大图层在拼出巨型字符串之前就被拒绝
            estimate += 256L + m.label.length + (m.detail?.length ?: 0) +
                if (m is PoiMarker) (m.iconUrl?.length ?: 0).toLong() else 72L * count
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
        private fun jsonBody(bytes: ByteArray) = ExtensionBody(bytes, HttpEncoding.etag(bytes), JSON)
    }
}
