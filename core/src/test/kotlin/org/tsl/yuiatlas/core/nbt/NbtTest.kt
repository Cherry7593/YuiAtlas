package org.tsl.yuiatlas.core.nbt

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class NbtTest {

    private fun bytes(block: DataOutputStream.() -> Unit): ByteArray {
        val bos = ByteArrayOutputStream()
        DataOutputStream(bos).apply(block).flush()
        return bos.toByteArray()
    }

    private fun everyTag(): NbtCompound = NbtCompound.of(
        "byte" to NbtByte(-128),
        "short" to NbtShort(Short.MIN_VALUE),
        "int" to NbtInt(Int.MAX_VALUE),
        "long" to NbtLong(Long.MIN_VALUE),
        "float" to NbtFloat(-0.0f),
        "double" to NbtDouble(Math.PI),
        "bytes" to NbtByteArray(byteArrayOf(0, 1, -1, 127)),
        "string" to NbtString("plain"),
        "unicode" to NbtString("NUL\u0000 é 中文 😀"),
        "emptyString" to NbtString(""),
        "emptyList" to NbtList(NbtType.END, emptyList()),
        "listOfLists" to NbtList.of(NbtList.of(NbtInt(1), NbtInt(2)), NbtList.of(NbtString("x"))),
        "listOfCompounds" to NbtList.of(NbtCompound.of("Name" to NbtString("minecraft:stone")), NbtCompound()),
        "nested" to NbtCompound.of("deeper" to NbtCompound.of("leaf" to NbtByte(1))),
        "ints" to NbtIntArray(intArrayOf(Int.MIN_VALUE, 0, Int.MAX_VALUE)),
        "longs" to NbtLongArray(longArrayOf(Long.MIN_VALUE, -1L, 0x0123456789ABCDEFL)),
        "" to NbtString("empty-key"),
    )

    @Test
    fun `round trips every tag type`() {
        val original = everyTag()
        val encoded = NbtWriter.encode(original, "root")
        val named = NbtReader(encoded).readNamed()
        assertEquals("root", named.name)
        assertEquals(original, named.tag)
        val decoded = named.tag as NbtCompound
        assertEquals("NUL\u0000 é 中文 😀", decoded.string("unicode"))
        assertEquals((-0.0f).toRawBits(), (decoded["float"] as NbtFloat).value.toRawBits())
        assertEquals(Long.MIN_VALUE, decoded.long("long"))
        assertEquals(listOf("byte", "short", "int", "long"), decoded.keys.take(4), "insertion order kept")
    }

    @Test
    fun `encodes big-endian with exact layout`() {
        val encoded = NbtWriter.encode(NbtCompound.of("a" to NbtInt(0x01020304), "l" to NbtLong(0x0102030405060708L)))
        val expected = byteArrayOf(
            10, 0, 0, // compound, empty name
            3, 0, 1, 'a'.code.toByte(), 1, 2, 3, 4,
            4, 0, 1, 'l'.code.toByte(), 1, 2, 3, 4, 5, 6, 7, 8,
            0,
        )
        assertContentEquals(expected, encoded)
    }

    @Test
    fun `uses modified UTF-8 for NUL and supplementary characters`() {
        val encoded = NbtWriter.encode(NbtCompound.of("s" to NbtString("\u0000😀")))
        // payload: u16 length 8 = C0 80 (NUL) + ED A0 BD ED B8 80 (surrogate pair, CESU-8 style)
        val tail = encoded.copyOfRange(encoded.size - 11, encoded.size - 1)
        assertContentEquals(
            byteArrayOf(0, 8, 0xC0.toByte(), 0x80.toByte(), 0xED.toByte(), 0xA0.toByte(), 0xBD.toByte(),
                0xED.toByte(), 0xB8.toByte(), 0x80.toByte()),
            tail,
        )
        assertEquals("\u0000😀", NbtReader.decode(encoded).string("s"))
    }

    @Test
    fun `reads hand-written vanilla style chunk header`() {
        val data = bytes {
            writeByte(10); writeUTF("")
            writeByte(3); writeUTF("DataVersion"); writeInt(5023)
            writeByte(9); writeUTF("sections"); writeByte(10); writeInt(1)
            writeByte(1); writeUTF("Y"); writeByte(-4)
            writeByte(0)
            writeByte(12); writeUTF("data"); writeInt(2); writeLong(-1L); writeLong(42L)
            writeByte(0)
        }
        val root = NbtReader.decode(data)
        assertEquals(5023, root.int("DataVersion"))
        assertEquals(-4, (root.list("sections")!![0] as NbtCompound).int("Y"))
        assertContentEquals(longArrayOf(-1L, 42L), root.longArray("data"))
    }

    @Test
    fun `nameless root and empty root`() {
        val bos = ByteArrayOutputStream()
        NbtWriter(bos).writeUnnamed(NbtString("hi"))
        assertEquals(NbtString("hi"), NbtReader(bos.toByteArray()).readUnnamed())
        assertEquals(NbtCompound(), NbtReader(byteArrayOf(0)).readNamed().tag)
    }

    // ---- defensive decoding -----------------------------------------------------------------------

    private fun rootWith(block: DataOutputStream.() -> Unit) = bytes {
        writeByte(10); writeUTF("")
        block()
    }

    @Test
    fun `rejects negative array lengths`() {
        for (type in listOf(NbtType.BYTE_ARRAY, NbtType.INT_ARRAY, NbtType.LONG_ARRAY)) {
            val data = rootWith { writeByte(type); writeUTF("x"); writeInt(-1); writeByte(0) }
            assertFailsWith<NbtException> { NbtReader.decode(data) }
        }
        val list = rootWith { writeByte(9); writeUTF("x"); writeByte(3); writeInt(-5); writeByte(0) }
        assertFailsWith<NbtException> { NbtReader.decode(list) }
    }

    @Test
    fun `rejects lengths larger than the remaining input without allocating`() {
        val hugeLongs = rootWith { writeByte(12); writeUTF("x"); writeInt(Int.MAX_VALUE); writeLong(1) }
        assertFailsWith<NbtException> { NbtReader.decode(hugeLongs) }
        val hugeBytes = rootWith { writeByte(7); writeUTF("x"); writeInt(1_000_000_000) }
        assertFailsWith<NbtException> { NbtReader.decode(hugeBytes) }
        val hugeList = rootWith { writeByte(9); writeUTF("x"); writeByte(10); writeInt(Int.MAX_VALUE); writeByte(0) }
        assertFailsWith<NbtException> { NbtReader.decode(hugeList) }
        val hugeString = rootWith { writeByte(8); writeUTF("x"); writeShort(0xFFFF); writeByte('a'.code) }
        assertFailsWith<NbtException> { NbtReader.decode(hugeString) }
    }

    @Test
    fun `rejects truncation unknown types and malformed structure`() {
        val full = NbtWriter.encode(everyTag())
        for (cut in listOf(1, 2, 5, full.size / 2, full.size - 1)) {
            assertFailsWith<NbtException>("cut at $cut") { NbtReader.decode(full.copyOf(cut)) }
        }
        assertFailsWith<NbtException> { NbtReader.decode(rootWith { writeByte(13); writeUTF("x"); writeByte(0) }) }
        assertFailsWith<NbtException> {
            NbtReader.decode(rootWith { writeByte(9); writeUTF("x"); writeByte(0); writeInt(3); writeByte(0) })
        }
        assertFailsWith<NbtException> {
            NbtReader.decode(rootWith { writeByte(8); writeUTF("x"); writeShort(1); writeByte(0xFF); writeByte(0) })
        }
        assertFailsWith<NbtException> { NbtReader(byteArrayOf(8, 0, 0, 0, 1, 65)).readRootCompound() }
    }

    @Test
    fun `rejects nesting deeper than the limit`() {
        val depth = 600
        val data = rootWith {
            writeByte(9); writeUTF("x")
            repeat(depth) { writeByte(9); writeInt(1) }
            writeByte(0); writeInt(0)
            writeByte(0)
        }
        val e = assertFailsWith<NbtException> { NbtReader.decode(data) }
        assertTrue("deeper" in e.message!!)
        // The same structure is fine with a generous limit.
        NbtReader.decode(data, NbtLimits(maxDepth = 2048))
    }

    @Test
    fun `rejects invalid buffer windows`() {
        assertFailsWith<NbtException> { NbtReader(ByteArray(4), offset = 3, length = 5) }
        assertFailsWith<NbtException> { NbtReader(ByteArray(4), offset = -1, length = 1) }
    }
}
