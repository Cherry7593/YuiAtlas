package org.tsl.yuiatlas.core.model

/**
 * Parsed block state `namespace:path[k=v,...]`.
 *
 * Parsing is lenient: missing namespace defaults to `minecraft`, ids/keys/values are lower-cased,
 * whitespace is trimmed and properties are sorted by key, so [canonical] matches the extractor's
 * palette strings (`ChunkNbtParser.canonicalState`).
 */
class BlockStateId(val name: String, properties: Map<String, String>) {
    val properties: Map<String, String> = properties.toSortedMap()

    val namespace: String get() = name.substringBefore(':')
    val path: String get() = name.substringAfter(':')

    val canonical: String =
        if (this.properties.isEmpty()) name
        else this.properties.entries.joinToString(",", prefix = "$name[", postfix = "]") { "${it.key}=${it.value}" }

    operator fun get(property: String): String? = properties[property]

    fun with(property: String, value: String): BlockStateId = BlockStateId(name, properties + (property to value))

    override fun equals(other: Any?): Boolean = other is BlockStateId && other.canonical == canonical
    override fun hashCode(): Int = canonical.hashCode()
    override fun toString(): String = canonical

    companion object {
        /** Parses `stone`, `minecraft:stone`, `minecraft:oak_stairs[facing=east, half=top]`. */
        @JvmStatic
        fun parse(state: String): BlockStateId {
            val s = state.trim()
            val bracket = s.indexOf('[')
            if (bracket < 0) return BlockStateId(normalizeId(s), emptyMap())
            val id = normalizeId(s.substring(0, bracket))
            val end = s.lastIndexOf(']').let { if (it < bracket) s.length else it }
            val body = s.substring(bracket + 1, end)
            val props = LinkedHashMap<String, String>()
            for (kv in body.split(',')) {
                val eq = kv.indexOf('=')
                if (eq <= 0) continue
                val k = kv.substring(0, eq).trim().lowercase()
                val v = kv.substring(eq + 1).trim().lowercase()
                if (k.isNotEmpty() && v.isNotEmpty()) props[k] = v
            }
            return BlockStateId(id, props)
        }

        /** Block id part only (no properties), normalized: `Stone[x=1]` -> `minecraft:stone`. */
        @JvmStatic
        fun blockIdOf(state: String): String {
            val bracket = state.indexOf('[')
            return normalizeId(if (bracket < 0) state else state.substring(0, bracket))
        }

        /** Lower-cases and adds the `minecraft:` namespace when missing. Blank ids become `minecraft:air`. */
        @JvmStatic
        fun normalizeId(raw: String): String {
            val s = raw.trim().lowercase()
            if (s.isEmpty() || s == ":") return "minecraft:air"
            return if (':' in s) s else "minecraft:$s"
        }
    }
}

/** Registry defaults for omitted 26.4 Anvil properties. Model JSON alone does not encode these. */
internal object VanillaPropertyDefaults {
    private val defaults = buildMap<String, Map<String, String>> {
        val file = requireNotNull(VanillaPropertyDefaults::class.java.getResourceAsStream("/org/tsl/yuiatlas/core/model/default_properties.tsv"))
        file.bufferedReader().useLines { lines -> lines.filterNot { it.startsWith('#') }.forEach { line ->
            val (properties, ids) = line.split('\t')
            val values = properties.split(',').associate { it.substringBefore('=') to it.substringAfter('=') }
            ids.split(' ').forEach { put("minecraft:$it", values) }
        } }
    }
    fun defaultValue(blockId: String, property: String, domain: Collection<String>?): String? =
        defaults[blockId]?.get(property) ?: domain?.let { if ("false" in it) "false" else it.firstOrNull() }
}
