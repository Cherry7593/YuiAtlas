package org.tsl.yuiatlas.core.nbt

/** Thrown for any malformed, truncated or limit-violating NBT payload. */
class NbtException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)

/** NBT tag type ids (Java Edition, big-endian). */
object NbtType {
    const val END = 0
    const val BYTE = 1
    const val SHORT = 2
    const val INT = 3
    const val LONG = 4
    const val FLOAT = 5
    const val DOUBLE = 6
    const val BYTE_ARRAY = 7
    const val STRING = 8
    const val LIST = 9
    const val COMPOUND = 10
    const val INT_ARRAY = 11
    const val LONG_ARRAY = 12

    fun name(type: Int): String = when (type) {
        END -> "TAG_End"; BYTE -> "TAG_Byte"; SHORT -> "TAG_Short"; INT -> "TAG_Int"
        LONG -> "TAG_Long"; FLOAT -> "TAG_Float"; DOUBLE -> "TAG_Double"
        BYTE_ARRAY -> "TAG_Byte_Array"; STRING -> "TAG_String"; LIST -> "TAG_List"
        COMPOUND -> "TAG_Compound"; INT_ARRAY -> "TAG_Int_Array"; LONG_ARRAY -> "TAG_Long_Array"
        else -> "TAG_Unknown($type)"
    }
}

sealed interface NbtTag {
    val type: Int
}

/** Numeric tags expose a widened view for lenient readers (e.g. section `Y` stored as byte or int). */
sealed interface NbtNumber : NbtTag {
    fun toLong(): Long
    fun toDouble(): Double
    fun toInt(): Int = toLong().toInt()
}

data object NbtEnd : NbtTag {
    override val type get() = NbtType.END
}

data class NbtByte(val value: Byte) : NbtNumber {
    override val type get() = NbtType.BYTE
    override fun toLong() = value.toLong()
    override fun toDouble() = value.toDouble()
}

data class NbtShort(val value: Short) : NbtNumber {
    override val type get() = NbtType.SHORT
    override fun toLong() = value.toLong()
    override fun toDouble() = value.toDouble()
}

data class NbtInt(val value: Int) : NbtNumber {
    override val type get() = NbtType.INT
    override fun toLong() = value.toLong()
    override fun toDouble() = value.toDouble()
}

data class NbtLong(val value: Long) : NbtNumber {
    override val type get() = NbtType.LONG
    override fun toLong() = value
    override fun toDouble() = value.toDouble()
}

data class NbtFloat(val value: Float) : NbtNumber {
    override val type get() = NbtType.FLOAT
    override fun toLong() = value.toLong()
    override fun toDouble() = value.toDouble()
}

data class NbtDouble(val value: Double) : NbtNumber {
    override val type get() = NbtType.DOUBLE
    override fun toLong() = value.toLong()
    override fun toDouble() = value
}

class NbtByteArray(val value: ByteArray) : NbtTag {
    override val type get() = NbtType.BYTE_ARRAY
    override fun equals(other: Any?) = other is NbtByteArray && value.contentEquals(other.value)
    override fun hashCode() = value.contentHashCode()
    override fun toString() = "NbtByteArray(size=${value.size})"
}

data class NbtString(val value: String) : NbtTag {
    override val type get() = NbtType.STRING
}

class NbtIntArray(val value: IntArray) : NbtTag {
    override val type get() = NbtType.INT_ARRAY
    override fun equals(other: Any?) = other is NbtIntArray && value.contentEquals(other.value)
    override fun hashCode() = value.contentHashCode()
    override fun toString() = "NbtIntArray(size=${value.size})"
}

class NbtLongArray(val value: LongArray) : NbtTag {
    override val type get() = NbtType.LONG_ARRAY
    override fun equals(other: Any?) = other is NbtLongArray && value.contentEquals(other.value)
    override fun hashCode() = value.contentHashCode()
    override fun toString() = "NbtLongArray(size=${value.size})"
}

/**
 * Homogeneous list. An empty list may carry [NbtType.END] as element type (vanilla behaviour);
 * a non-empty list must have every element of [elementType].
 */
class NbtList(val elementType: Int, val value: List<NbtTag>) : NbtTag, List<NbtTag> by value {
    override val type get() = NbtType.LIST

    init {
        if (value.isNotEmpty()) {
            require(elementType != NbtType.END) { "non-empty list cannot have element type TAG_End" }
            for (tag in value) require(tag.type == elementType) {
                "list element ${NbtType.name(tag.type)} does not match ${NbtType.name(elementType)}"
            }
        }
    }

    override fun equals(other: Any?) =
        other is NbtList && (elementType == other.elementType || value.isEmpty()) && value == other.value

    override fun hashCode() = value.hashCode()
    override fun toString() = "NbtList(${NbtType.name(elementType)}, $value)"

    companion object {
        fun of(vararg tags: NbtTag): NbtList = NbtList(tags.firstOrNull()?.type ?: NbtType.END, tags.toList())
        fun ofStrings(values: Iterable<String>): NbtList = NbtList(NbtType.STRING, values.map { NbtString(it) })
    }
}

/** Insertion-ordered compound. */
class NbtCompound(val value: Map<String, NbtTag> = emptyMap()) : NbtTag, Map<String, NbtTag> by value {
    override val type get() = NbtType.COMPOUND

    fun compound(key: String): NbtCompound? = value[key] as? NbtCompound
    fun list(key: String): NbtList? = value[key] as? NbtList
    fun string(key: String): String? = (value[key] as? NbtString)?.value
    fun number(key: String): NbtNumber? = value[key] as? NbtNumber
    fun int(key: String): Int? = number(key)?.toInt()
    fun long(key: String): Long? = number(key)?.toLong()
    fun byteArray(key: String): ByteArray? = (value[key] as? NbtByteArray)?.value
    fun intArray(key: String): IntArray? = (value[key] as? NbtIntArray)?.value
    fun longArray(key: String): LongArray? = (value[key] as? NbtLongArray)?.value

    override fun equals(other: Any?) = other is NbtCompound && value == other.value
    override fun hashCode() = value.hashCode()
    override fun toString() = "NbtCompound($value)"

    companion object {
        fun of(vararg entries: Pair<String, NbtTag>): NbtCompound = NbtCompound(linkedMapOf(*entries))
    }
}

/** Root tag together with its (usually empty) name. */
data class NamedTag(val name: String, val tag: NbtTag)
