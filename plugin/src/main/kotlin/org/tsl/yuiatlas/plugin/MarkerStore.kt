package org.tsl.yuiatlas.plugin

import com.google.gson.Gson
import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.util.UUID

internal const val MAX_MARKER_LABEL = 64

data class Marker(val id: String, val label: String, val x: Double, val y: Double, val z: Double)

/**
 * 地图标记的持久化存储，按世界分组。线程安全；写入原子（临时文件加替换）。
 *
 * 文件格式：JSON（`{"format":"yuiatlas-markers","version":1,"worlds":{世界名:[{id,label,x,y,z}]}}`）。
 * 读取时跳过无法解析的条目；整个文件无法解析时改名为 `.corrupt` 备份并从空白开始。
 *
 * [changed] 在新增或删除成功后（锁外）以世界名调用。保存失败时回滚内存并抛出 [IllegalStateException]。
 */
class MarkerStore(private val file: Path, private val changed: (String) -> Unit) {
    private val lock = Any()
    // Published maps are never mutated. Tab completion on a region thread must not wait for disk IO.
    @Volatile private var byWorld: Map<String, Map<String, Marker>> = load()

    fun add(world: String, label: String, x: Double, y: Double, z: Double): Marker {
        require(world.isNotBlank() && world.none { it.isISOControl() }) { "invalid world" }
        val clean = label.trim()
        require(clean.isNotEmpty()) { "label must not be blank" }
        require(clean.length <= MAX_MARKER_LABEL) { "label too long" }
        require(clean.none { it == '\n' || it == '\r' }) { "label must be single line" }
        require(x.isFinite() && y.isFinite() && z.isFinite()) { "coordinates must be finite" }
        return change(world) { map ->
            check(map.size < MAX_PER_WORLD) { "too many markers" }
            var id: String
            do {
                id = UUID.randomUUID().toString().substring(0, 8)
            } while (id in map)
            val marker = Marker(id, clean, x, y, z)
            marker to LinkedHashMap(map).apply { put(id, marker) }
        }
    }

    fun remove(world: String, id: String): Marker? = change(world) { map ->
        val marker = map[id] ?: return null
        marker to LinkedHashMap(map).apply { remove(id) }
    }

    fun list(world: String): List<Marker> = byWorld[world]?.values?.toList().orEmpty()

    private inline fun change(world: String, edit: (Map<String, Marker>) -> Pair<Marker, Map<String, Marker>>): Marker {
        val marker = synchronized(lock) {
            val (result, map) = edit(byWorld[world].orEmpty())
            val next = LinkedHashMap(byWorld)
            next[world] = map
            try {
                save(next)
            } catch (e: Exception) {
                throw IllegalStateException("marker save failed", e)
            }
            if (map.isEmpty()) next.remove(world)
            byWorld = next
            result
        }
        changed(world)
        return marker
    }

    // ------------------------------------------------------------ persistence

    private fun save(snapshot: Map<String, Map<String, Marker>>) {
        val worlds = JsonObject()
        for ((world, map) in snapshot) {
            val arr = JsonArray()
            for (m in map.values) {
                arr.add(JsonObject().apply {
                    addProperty("id", m.id)
                    addProperty("label", m.label)
                    addProperty("x", m.x)
                    addProperty("y", m.y)
                    addProperty("z", m.z)
                })
            }
            worlds.add(world, arr)
        }
        val root = JsonObject().apply {
            addProperty("format", FORMAT)
            addProperty("version", 1)
            add("worlds", worlds)
        }
        Files.createDirectories(file.toAbsolutePath().parent)
        atomicWrite(file, GSON.toJson(root).toByteArray(StandardCharsets.UTF_8))
    }

    private fun load(): Map<String, Map<String, Marker>> {
        if (!Files.isRegularFile(file)) return emptyMap()
        val root = try {
            val text = String(Files.readAllBytes(file), StandardCharsets.UTF_8)
            val el = JsonParser.parseString(text)
            require(el.isJsonObject && el.asJsonObject.get("format")?.asString == FORMAT)
            el.asJsonObject
        } catch (e: Exception) {
            quarantine()
            return emptyMap()
        }
        val worlds = (root.get("worlds") as? JsonObject) ?: run { quarantine(); return emptyMap() }
        val loaded = LinkedHashMap<String, LinkedHashMap<String, Marker>>()
        for ((world, arr) in worlds.entrySet()) {
            if (world.isBlank() || !arr.isJsonArray) continue
            for (el in arr.asJsonArray) {
                val m = parseMarker(el) ?: continue
                loaded.getOrPut(world) { LinkedHashMap() }[m.id] = m
            }
        }
        return loaded
    }

    private fun parseMarker(el: JsonElement): Marker? = try {
        val o = el.asJsonObject
        val id = o.get("id").asString
        val label = o.get("label").asString
        val x = o.get("x").asDouble
        val y = o.get("y").asDouble
        val z = o.get("z").asDouble
        if (id.isEmpty() || !x.isFinite() || !y.isFinite() || !z.isFinite()) null else Marker(id, label, x, y, z)
    } catch (_: Exception) {
        null
    }

    private fun quarantine() {
        try {
            Files.move(file, file.resolveSibling(file.fileName.toString() + ".corrupt"), StandardCopyOption.REPLACE_EXISTING)
        } catch (_: Exception) {
        }
    }

    private companion object {
        const val FORMAT = "yuiatlas-markers"
        const val MAX_PER_WORLD = 10_000
        val GSON: Gson = GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create()
    }
}
