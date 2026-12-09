package org.tsl.yuiatlas.core.nbt

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.OutputStream

/** Big-endian (Java Edition) NBT encoder. Strings use Java modified UTF-8 (max 65535 encoded bytes). */
class NbtWriter(out: OutputStream) {
    private val out = if (out is DataOutputStream) out else DataOutputStream(out)

    fun writeNamed(name: String, tag: NbtTag) {
        if (tag is NbtEnd) throw NbtException("root tag cannot be TAG_End")
        out.writeByte(tag.type)
        writeUtf(name)
        writePayload(tag)
        out.flush()
    }

    fun writeUnnamed(tag: NbtTag) {
        out.writeByte(tag.type)
        if (tag !is NbtEnd) writePayload(tag)
        out.flush()
    }

    private fun writePayload(tag: NbtTag) {
        when (tag) {
            NbtEnd -> throw NbtException("TAG_End has no payload")
            is NbtByte -> out.writeByte(tag.value.toInt())
            is NbtShort -> out.writeShort(tag.value.toInt())
            is NbtInt -> out.writeInt(tag.value)
            is NbtLong -> out.writeLong(tag.value)
            is NbtFloat -> out.writeFloat(tag.value)
            is NbtDouble -> out.writeDouble(tag.value)
            is NbtByteArray -> {
                out.writeInt(tag.value.size); out.write(tag.value)
            }
            is NbtString -> writeUtf(tag.value)
            is NbtList -> {
                val elementType = if (tag.value.isEmpty()) tag.elementType else tag.value[0].type
                out.writeByte(elementType)
                out.writeInt(tag.value.size)
                for (e in tag.value) {
                    if (e.type != elementType) throw NbtException("heterogeneous list")
                    writePayload(e)
                }
            }
            is NbtCompound -> {
                for ((k, v) in tag.value) {
                    if (v is NbtEnd) throw NbtException("compound entry '$k' cannot be TAG_End")
                    out.writeByte(v.type)
                    writeUtf(k)
                    writePayload(v)
                }
                out.writeByte(NbtType.END)
            }
            is NbtIntArray -> {
                out.writeInt(tag.value.size); for (v in tag.value) out.writeInt(v)
            }
            is NbtLongArray -> {
                out.writeInt(tag.value.size); for (v in tag.value) out.writeLong(v)
            }
        }
    }

    private fun writeUtf(s: String) {
        try {
            out.writeUTF(s) // DataOutputStream.writeUTF is exactly modified UTF-8 with a u16 length prefix
        } catch (e: java.io.UTFDataFormatException) {
            throw NbtException("string too long for NBT (${s.length} chars)", e)
        }
    }

    companion object {
        fun encode(tag: NbtTag, name: String = ""): ByteArray {
            val bos = ByteArrayOutputStream()
            NbtWriter(bos).writeNamed(name, tag)
            return bos.toByteArray()
        }
    }
}
