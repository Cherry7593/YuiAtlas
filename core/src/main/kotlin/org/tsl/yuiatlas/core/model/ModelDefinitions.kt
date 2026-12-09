package org.tsl.yuiatlas.core.model

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser

/** Resource identifier helpers (`block/stone` -> `minecraft:block/stone`). */
internal object Ids {
    fun normalize(raw: String): String {
        val s = raw.trim()
        return if (':' in s) s else "minecraft:$s"
    }

    fun path(id: String, kind: String, ext: String): String {
        val n = normalize(id)
        return "assets/${n.substringBefore(':')}/$kind/${n.substringAfter(':')}$ext"
    }
}

// ---------------------------------------------------------------- models

internal sealed interface TextureSlot {
    data class Reference(val target: String) : TextureSlot
    data class Material(val sprite: String, val forceTranslucent: Boolean) : TextureSlot
}

internal class ModelFace(
    val cullface: Direction?,
    val tintIndex: Int,
    val texture: String,
    /** `[minU, minV, maxU, maxV]` in 0..16 texels, or null for the vanilla default. */
    val uv: FloatArray?,
    /** Quadrant shift 0..3 (`rotation / 90`). */
    val rotation: Int,
)

/** Element rotation: [origin] in block units (/16) and the final (optionally rescaled) matrix. */
internal class ElementRotation(val origin: FloatArray, val matrix: Mat3)

internal class ModelElement(
    val from: FloatArray,
    val to: FloatArray,
    val faces: Map<Direction, ModelFace>,
    val rotation: ElementRotation?,
    val shadeDirectionOverride: Direction?,
    val lightEmission: Int,
)

internal class UnbakedModel(
    val id: String,
    val parent: String?,
    val textures: Map<String, TextureSlot>,
    val elements: List<ModelElement>?,
    val ambientOcclusion: Boolean?,
)

internal object ModelParser {
    fun parse(id: String, json: String): UnbakedModel {
        val o = JsonParser.parseString(json).asJsonObject
        val textures = LinkedHashMap<String, TextureSlot>()
        o.obj("textures")?.entrySet()?.forEach { (k, v) -> parseSlot(v)?.let { textures[k] = it } }
        val elements = o.get("elements")?.takeIf { it.isJsonArray }?.asJsonArray?.mapNotNull { e ->
            if (e.isJsonObject) parseElement(e.asJsonObject) else null
        }
        val ao = o.get("ambientocclusion")?.takeIf { it.isJsonPrimitive }?.asBoolean
        val parent = o.get("parent")?.takeIf { it.isJsonPrimitive }?.asString
        return UnbakedModel(id, parent, textures, elements, ao)
    }

    private fun parseSlot(v: JsonElement): TextureSlot? = when {
        v.isJsonPrimitive -> {
            val s = v.asString
            if (s.startsWith("#")) TextureSlot.Reference(s.substring(1)) else TextureSlot.Material(Ids.normalize(s), false)
        }
        v.isJsonObject -> {
            val o = v.asJsonObject
            o.get("sprite")?.asString?.let { TextureSlot.Material(Ids.normalize(it), o.get("force_translucent")?.asBoolean ?: false) }
        }
        else -> null
    }

    private fun parseElement(o: JsonObject): ModelElement? {
        val from = o.vec3("from") ?: return null
        val to = o.vec3("to") ?: return null
        val faces = java.util.EnumMap<Direction, ModelFace>(Direction::class.java)
        o.obj("faces")?.entrySet()?.forEach { (k, v) ->
            val dir = Direction.byName(k) ?: return@forEach
            if (!v.isJsonObject) return@forEach
            val f = v.asJsonObject
            val uv = f.get("uv")?.takeIf { it.isJsonArray && it.asJsonArray.size() == 4 }?.asJsonArray?.let { a ->
                FloatArray(4) { a[it].asFloat }
            }
            val rot = Math.floorMod(f.get("rotation")?.asInt ?: 0, 360) / 90
            faces[dir] = ModelFace(
                cullface = Direction.byName(f.get("cullface")?.asString),
                tintIndex = f.get("tintindex")?.asInt ?: -1,
                texture = f.get("texture")?.asString ?: "#missing",
                uv = uv,
                rotation = rot,
            )
        }
        if (faces.isEmpty()) return null
        val rotation = o.obj("rotation")?.let(::parseRotation)
        val shade = Direction.byName(o.get("shade_direction_override")?.takeIf { it.isJsonPrimitive }?.asString)
        val light = o.get("light_emission")?.takeIf { it.isJsonPrimitive }?.asInt?.coerceIn(0, 15) ?: 0
        return ModelElement(from, to, faces, rotation, shade, light)
    }

    /** Vanilla `CuboidRotation`: single `axis`+`angle`, or 26.x Euler `x`/`y`/`z` (`rotationZYX`). */
    private fun parseRotation(r: JsonObject): ElementRotation? {
        val origin = r.vec3("origin")?.let { floatArrayOf(it[0] / 16f, it[1] / 16f, it[2] / 16f) } ?: floatArrayOf(0.5f, 0.5f, 0.5f)
        val deg = (Math.PI / 180.0).toFloat()
        val matrix = if (r.has("axis") || r.has("angle")) {
            val axis = when (r.get("axis")?.asString?.lowercase()) { "x" -> 0; "y" -> 1; "z" -> 2; else -> return null }
            val angle = r.get("angle")?.asFloat ?: 0f
            if (angle == 0f) Mat3.IDENTITY else Mat3.axisRotation(axis, angle * deg)
        } else {
            val x = r.get("x")?.asFloat ?: 0f
            val y = r.get("y")?.asFloat ?: 0f
            val z = r.get("z")?.asFloat ?: 0f
            Mat3.axisRotation(2, z * deg) * Mat3.axisRotation(1, y * deg) * Mat3.axisRotation(0, x * deg)
        }
        val rescale = r.get("rescale")?.asBoolean ?: false
        return ElementRotation(origin, if (rescale) Mat3.rescale(matrix) else matrix)
    }
}

// ---------------------------------------------------------------- blockstates

/** One `{ "model": ..., "x": 90, "y": 180, "z": 0, "uvlock": true, "weight": 2 }` entry. */
internal class VariantModel(val model: String, val x: Int, val y: Int, val z: Int, val uvlock: Boolean, val weight: Int)

internal sealed interface Condition {
    fun test(value: (String) -> String?): Boolean

    /** All referenced properties with every value mentioned (for state enumeration). */
    fun collect(into: MutableMap<String, LinkedHashSet<String>>)

    class KeyValue(val tests: Map<String, List<Pair<String, Boolean>>>) : Condition {
        override fun test(value: (String) -> String?): Boolean = tests.all { (key, terms) ->
            val v = value(key)
            terms.any { (term, negated) -> if (negated) v != term else v == term }
        }

        override fun collect(into: MutableMap<String, LinkedHashSet<String>>) {
            for ((k, terms) in tests) terms.forEach { into.getOrPut(k) { LinkedHashSet() }.add(it.first) }
        }
    }

    class And(val terms: List<Condition>) : Condition {
        override fun test(value: (String) -> String?) = terms.all { it.test(value) }
        override fun collect(into: MutableMap<String, LinkedHashSet<String>>) = terms.forEach { it.collect(into) }
    }

    class Or(val terms: List<Condition>) : Condition {
        override fun test(value: (String) -> String?) = terms.any { it.test(value) }
        override fun collect(into: MutableMap<String, LinkedHashSet<String>>) = terms.forEach { it.collect(into) }
    }
}

internal class BlockStateDefinition(
    /** `variants`: (required property values, weighted models). Empty map = matches everything. */
    val variants: List<Pair<Map<String, String>, List<VariantModel>>>,
    /** `multipart`: (condition or null = always, weighted models). */
    val multipart: List<Pair<Condition?, List<VariantModel>>>,
) {
    /** Property -> values in first-seen order, from variant keys and multipart conditions. */
    val domain: Map<String, LinkedHashSet<String>> by lazy {
        val d = LinkedHashMap<String, LinkedHashSet<String>>()
        for ((props, _) in variants) for ((k, v) in props) d.getOrPut(k) { LinkedHashSet() }.add(v)
        for ((cond, _) in multipart) cond?.collect(d)
        completeBooleans(d)
        d
    }

    /** Multipart-only property values (booleans completed), used for state enumeration. */
    val multipartDomain: Map<String, LinkedHashSet<String>> by lazy {
        val d = LinkedHashMap<String, LinkedHashSet<String>>()
        for ((cond, _) in multipart) cond?.collect(d)
        completeBooleans(d)
        d
    }

    private companion object {
        /** `when {"north": "true"}` never mentions `false`; boolean properties always have both values. */
        fun completeBooleans(d: Map<String, LinkedHashSet<String>>) {
            for (values in d.values) {
                if ("true" in values) values += "false"
                if ("false" in values) values += "true"
            }
        }
    }
}

internal object BlockStateParser {
    fun parse(json: String): BlockStateDefinition {
        val o = JsonParser.parseString(json).asJsonObject
        val variants = ArrayList<Pair<Map<String, String>, List<VariantModel>>>()
        o.obj("variants")?.entrySet()?.forEach { (key, value) ->
            val models = parseModels(value)
            if (models.isNotEmpty()) variants += parseVariantKey(key) to models
        }
        val multipart = ArrayList<Pair<Condition?, List<VariantModel>>>()
        o.get("multipart")?.takeIf { it.isJsonArray }?.asJsonArray?.forEach { part ->
            if (!part.isJsonObject) return@forEach
            val p = part.asJsonObject
            val models = p.get("apply")?.let(::parseModels).orEmpty()
            if (models.isEmpty()) return@forEach
            val cond = p.obj("when")?.let(::parseCondition)
            multipart += cond to models
        }
        return BlockStateDefinition(variants, multipart)
    }

    /** `facing=east,half=top` (vanilla `VariantSelector`); `""` / `normal` -> no constraints. */
    fun parseVariantKey(key: String): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for (kv in key.split(',')) {
            val eq = kv.indexOf('=')
            if (eq <= 0) continue
            out[kv.substring(0, eq).trim().lowercase()] = kv.substring(eq + 1).trim().lowercase()
        }
        return out
    }

    private fun parseModels(e: JsonElement): List<VariantModel> = when {
        e.isJsonArray -> (e as JsonArray).mapNotNull { if (it.isJsonObject) parseModel(it.asJsonObject) else null }
        e.isJsonObject -> listOfNotNull(parseModel(e.asJsonObject))
        else -> emptyList()
    }

    private fun parseModel(o: JsonObject): VariantModel? {
        val model = o.get("model")?.asString ?: return null
        return VariantModel(
            model = Ids.normalize(model),
            x = o.get("x")?.asInt ?: 0,
            y = o.get("y")?.asInt ?: 0,
            z = o.get("z")?.asInt ?: 0,
            uvlock = o.get("uvlock")?.asBoolean ?: false,
            weight = (o.get("weight")?.asInt ?: 1).coerceAtLeast(1),
        )
    }

    fun parseCondition(o: JsonObject): Condition {
        val entries = o.entrySet()
        if (entries.size == 1) {
            val (k, v) = entries.first()
            if ((k == "OR" || k == "AND") && v.isJsonArray) {
                val terms = v.asJsonArray.mapNotNull { if (it.isJsonObject) parseCondition(it.asJsonObject) else null }
                return if (k == "OR") Condition.Or(terms) else Condition.And(terms)
            }
        }
        val tests = LinkedHashMap<String, List<Pair<String, Boolean>>>()
        for ((k, v) in entries) {
            if (!v.isJsonPrimitive) continue
            tests[k.lowercase()] = v.asString.lowercase().split('|').filter { it.isNotEmpty() }.map {
                if (it.startsWith("!")) it.substring(1) to true else it to false
            }
        }
        return Condition.KeyValue(tests)
    }
}

private fun JsonObject.obj(key: String): JsonObject? = get(key)?.takeIf { it.isJsonObject }?.asJsonObject

private fun JsonObject.vec3(key: String): FloatArray? {
    val a = get(key)?.takeIf { it.isJsonArray }?.asJsonArray ?: return null
    if (a.size() != 3) return null
    return FloatArray(3) { a[it].asFloat }
}
