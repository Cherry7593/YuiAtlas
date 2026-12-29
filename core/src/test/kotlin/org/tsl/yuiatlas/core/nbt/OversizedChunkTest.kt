package org.tsl.yuiatlas.core.nbt

import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.ChunkNbtParser
import org.tsl.yuiatlas.core.extract.PackedIndices
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.Path
import java.util.zip.DeflaterOutputStream
import java.util.zip.GZIPOutputStream
import net.jpountz.lz4.LZ4BlockOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** Chunks whose skipped fields (a storage hall's block entities) exceed the 64 MiB in-memory limit. */
class OversizedChunkTest {
    @TempDir lateinit var temp: Path

    private val indices = IntArray(4096) { (it / 3) % 2 }
    private val biomeCells = IntArray(64) { it % 2 }
    private val light = ByteArray(2048) { it.toByte() }

    private fun section(legacy: Boolean): NbtCompound {
        val palette = NbtList.of(
            NbtCompound.of("Name" to NbtString("minecraft:end_stone")),
            NbtCompound.of("Name" to NbtString("minecraft:shulker_box"), "Properties" to NbtCompound.of("facing" to NbtString("up"))),
        )
        val data = NbtLongArray(PackedIndices.pack(indices, 4))
        val fields = LinkedHashMap<String, NbtTag>()
        fields["Y"] = NbtByte(3)
        if (legacy) { fields["Palette"] = palette; fields["BlockStates"] = data }
        else {
            fields["block_states"] = NbtCompound.of("palette" to palette, "data" to data)
            fields["biomes"] = NbtCompound.of(
                "palette" to NbtList.ofStrings(listOf("minecraft:the_end", "minecraft:end_highlands")),
                "data" to NbtLongArray(PackedIndices.pack(biomeCells, 1)),
            )
        }
        fields["BlockLight"] = NbtByteArray(light)
        return NbtCompound(fields)
    }

    private fun DataOutputStream.tag(name: String, tag: NbtTag) {
        val named = ByteArrayOutputStream().also { NbtWriter(it).writeNamed(name, tag) }
        named.writeTo(this)
    }

    /** `list<compound>` of shulker boxes with 64 KiB `Items` each, at least [bytes] long, written without building it. */
    private fun DataOutputStream.boxes(name: String, bytes: Long) {
        val items = ByteArray(64 * 1024) { (it / 512).toByte() }
        val count = (bytes / items.size + 1).toInt()
        writeByte(NbtType.LIST); writeUTF(name); writeByte(NbtType.COMPOUND); writeInt(count)
        repeat(count) {
            tag("id", NbtString("minecraft:shulker_box"))
            writeByte(NbtType.BYTE_ARRAY); writeUTF("Items"); writeInt(items.size); write(items)
            writeByte(NbtType.END)
        }
    }

    private fun document(out: OutputStream, legacy: Boolean, bytes: Long, x: Int, z: Int) {
        val d = DataOutputStream(out)
        d.writeByte(NbtType.COMPOUND); d.writeUTF("")
        d.tag("DataVersion", NbtInt(if (legacy) 2586 else 4440))
        if (legacy) { d.writeByte(NbtType.COMPOUND); d.writeUTF("Level") }
        // The payload comes first, so nothing useful has been read when it starts.
        d.boxes(if (legacy) "TileEntities" else "block_entities", bytes)
        d.tag("xPos", NbtInt(x)); d.tag("zPos", NbtInt(z))
        d.tag(if (legacy) "Sections" else "sections", NbtList.of(section(legacy)))
        d.tag("Heightmaps", NbtCompound.of("WORLD_SURFACE" to NbtLongArray(LongArray(37))))
        d.tag("Status", NbtString(if (legacy) "full" else "minecraft:full"))
        if (legacy) d.writeByte(NbtType.END)
        d.writeByte(NbtType.END)
        d.flush()
    }

    private fun encoder(codec: Int, out: OutputStream): OutputStream = when (codec) {
        RegionReader.GZIP -> GZIPOutputStream(out)
        RegionReader.ZLIB -> DeflaterOutputStream(out)
        RegionReader.LZ4 -> LZ4BlockOutputStream(out)
        else -> out
    }

    private class Counting(private val out: OutputStream) : OutputStream() {
        var count = 0L
        override fun write(b: Int) { out.write(b); count++ }
        override fun write(b: ByteArray, off: Int, len: Int) { out.write(b, off, len); count += len }
        override fun close() = out.close()
    }

    /** Slot of [codec] in region (0,0); returns the raw entry and asserts the decompressed size. */
    private fun entry(codec: Int, legacy: Boolean, bytes: Long, x: Int, external: Boolean): McaTestWriter.Raw {
        val payload = ByteArrayOutputStream()
        val sink = if (external) Files.newOutputStream(temp.resolve("c.$x.0.mcc")).buffered() else payload
        Counting(encoder(codec, sink)).use { document(it, legacy, bytes, x, 0); assertTrue(it.count > bytes) }
        val type = if (external) codec or RegionReader.EXTERNAL_FLAG else codec
        val raw = ByteBuffer.allocate(5 + payload.size()).putInt(payload.size() + 1).put(type.toByte()).put(payload.toByteArray())
        return McaTestWriter.Raw(-1, (raw.capacity() + 4095) / 4096, raw.array())
    }

    private fun check(chunk: ChunkData, legacy: Boolean, x: Int) {
        assertEquals(x to 0, chunk.x to chunk.z)
        assertEquals(if (legacy) 2586 else 4440, chunk.dataVersion)
        assertEquals(if (legacy) "full" else "minecraft:full", chunk.status)
        val s = chunk.sections.single()
        assertEquals(listOf("minecraft:end_stone", "minecraft:shulker_box[facing=up]"), s.palette)
        for (i in 0 until 4096 step 7) {
            assertEquals(s.palette[indices[i]], chunk.blockState(i and 15, 48 + (i shr 8), (i shr 4) and 15))
        }
        if (!legacy) for (i in 0 until 64) {
            val expected = if (biomeCells[i] == 0) "minecraft:the_end" else "minecraft:end_highlands"
            assertEquals(expected, chunk.biome((i and 3) * 4, 48 + (i shr 4) * 4, ((i shr 2) and 3) * 4))
        }
        assertEquals(1, chunk.blockLight(2, 48, 4), "low nibble of byte 0x21")
        assertEquals(2, chunk.blockLight(3, 48, 4), "high nibble of byte 0x21")
    }

    @Test
    fun `70 MiB of block entities decode in every codec and both layouts`() {
        val bytes = 70L * 1024 * 1024
        val cases = listOf(
            Triple(RegionReader.ZLIB, false, false), Triple(RegionReader.GZIP, false, false),
            Triple(RegionReader.LZ4, false, false), Triple(RegionReader.NONE, false, true),
            Triple(RegionReader.ZLIB, true, false), Triple(RegionReader.LZ4, true, true),
        )
        val file = McaTestWriter.write(temp, 0, 0, cases.withIndex().associate { (x, c) ->
            (x to 0) to entry(c.first, c.second, bytes, x, external = c.third)
        })
        assertTrue(Files.size(temp.resolve("c.3.0.mcc")) > 64L * 1024 * 1024, "the raw .mcc file itself is above the limit")
        val reader = RegionReader(file)
        val read = reader.readSelected(cases.indices.map { it to 0 })
        assertEquals(emptyMap(), read.failures)
        for ((x, c) in cases.withIndex()) check(read.chunks.getValue(x to 0), c.second, x)
        // The complete document is still refused where it would have to be held in memory.
        val e = assertFailsWith<RegionFormatException> { reader.readChunkNbt(0, 0) }
        assertTrue("exceeds 67108864" in e.message!!, e.message)
    }

    @Test
    fun `oversized map data and endless streams are still refused`() {
        fun raw(write: DataOutputStream.() -> Unit): McaTestWriter.Raw {
            val payload = ByteArrayOutputStream()
            DataOutputStream(DeflaterOutputStream(payload)).use { it.writeByte(NbtType.COMPOUND); it.writeUTF(""); it.write() }
            val b = ByteBuffer.allocate(5 + payload.size()).putInt(payload.size() + 1).put(2).put(payload.toByteArray())
            return McaTestWriter.Raw(-1, (b.capacity() + 4095) / 4096, b.array())
        }
        val file = McaTestWriter.write(temp, 0, 0, mapOf(
            // More than 64 MiB below a retained field.
            (0 to 0) to raw { boxes("sections", 65L * 1024 * 1024); writeByte(NbtType.END) },
            (1 to 0) to raw { boxes("block_entities", 3L * 1024 * 1024); writeByte(NbtType.END) },
            (2 to 0) to McaTestWriter.Chunk(NbtCompound.of("Status" to NbtString("full")), RegionReader.ZLIB),
        ))
        val kept = RegionReader(file).readSelected(listOf(0 to 0, 1 to 0, 2 to 0))
        assertEquals(setOf(0 to 0), kept.failures.keys)
        assertTrue("decompressed chunk exceeds 67108864 bytes" in kept.failures.getValue(0 to 0), kept.failures.toString())

        val bounded = RegionReader(file, RegionReadOptions(maxStreamedBytes = 2L * 1024 * 1024)).readSelected(listOf(1 to 0, 2 to 0))
        assertEquals(setOf(1 to 0), bounded.failures.keys)
        assertTrue("chunk stream exceeds 2097152 bytes" in bounded.failures.getValue(1 to 0), bounded.failures.toString())
        assertEquals(1024L * 1024 * 1024, RegionReadOptions().maxStreamedBytes)
    }

    // ---- filter semantics -------------------------------------------------------------------------

    private fun filter(doc: ByteArray, options: RegionReadOptions = RegionReadOptions()) =
        ChunkNbtFilter(options).read(doc.inputStream(), mapFieldsOnly = true)

    private val junk: NbtCompound = NbtCompound.of(
        "b" to NbtByte(1), "s" to NbtShort(2), "i" to NbtInt(3), "l" to NbtLong(4), "f" to NbtFloat(5f), "d" to NbtDouble(6.0),
        "bytes" to NbtByteArray(ByteArray(300)), "ints" to NbtIntArray(IntArray(30)), "longs" to NbtLongArray(LongArray(30)),
        "text" to NbtString("é\u0000😀"), "empty" to NbtList(NbtType.END, emptyList()),
        "numbers" to NbtList.of(NbtShort(1), NbtShort(2)), "lists" to NbtList.of(NbtList.ofStrings(listOf("x"))),
        "sections" to NbtString("nested map names are not map data"),
    )
    private val skipped = listOf("block_entities", "TileEntities", "entities", "Entities", "structures", "Heightmaps", "é")

    private fun map() = linkedMapOf(
        "DataVersion" to NbtInt(4440), "xPos" to NbtInt(-3), "zPos" to NbtLong(9), "Status" to NbtString("minecraft:full"),
        "sections" to NbtList.of(NbtCompound(section(false).value + ("Heightmaps" to junk))), "Sections" to NbtList(NbtType.END, emptyList()),
    )

    private fun mixed(): NbtCompound {
        val fields = LinkedHashMap<String, NbtTag>()
        val names = skipped.iterator()
        for ((k, v) in map()) { fields[names.next()] = NbtList.of(junk, junk); fields[k] = v }
        fields[names.next()] = junk
        return NbtCompound(fields)
    }

    @Test
    fun `filter keeps exactly the map fields of both layouts`() {
        assertEquals(ChunkNbtParser.MAP_FIELDS, map().keys)
        val modern = NbtWriter.encode(mixed())
        assertEquals(NbtCompound(map()), filter(modern).readRootCompound())
        val legacy = NbtCompound(mapOf("Level" to mixed(), "DataVersion" to NbtInt(2230), "entities" to junk))
        assertEquals(
            NbtCompound.of("Level" to NbtCompound(map()), "DataVersion" to NbtInt(2230)),
            filter(NbtWriter.encode(legacy)).readRootCompound(),
        )
        val odd = NbtCompound.of("Level" to NbtInt(1), "Status" to NbtString("full"))
        assertEquals(odd, filter(NbtWriter.encode(odd)).readRootCompound())
        assertEquals(NbtCompound(), filter(byteArrayOf(0)).readRootCompound())
        // "xPos" with 'x' as the overlong pair C1 B8 is what the parser reads as xPos.
        val overlong = byteArrayOf(10, 0, 0, 3, 0, 5, 0xC1.toByte(), 0xB8.toByte(), 'P'.code.toByte(), 'o'.code.toByte(), 's'.code.toByte(), 0, 0, 0, 7, 0)
        assertEquals(7, filter(overlong).readRootCompound().int("xPos"))
        // One byte per read exercises every buffer boundary; the reused filter must not leak state.
        val reused = ChunkNbtFilter(RegionReadOptions())
        repeat(2) {
            val source = modern.inputStream()
            val trickle = object : InputStream() {
                override fun read() = source.read()
                override fun read(b: ByteArray, off: Int, len: Int) = source.read(b, off, minOf(len, 1))
            }
            assertEquals(NbtCompound(map()), reused.read(trickle, mapFieldsOnly = true).readRootCompound())
        }
    }

    @Test
    fun `longest keys and deepest nesting match the parser and errors carry document offsets`() {
        val status = NbtCompound.of("Status" to NbtString("full"))
        val pad = "pad" to NbtByteArray(ByteArray(128 * 1024 - 70_000)) // the key straddles the first buffer end
        val doc = NbtCompound(linkedMapOf(pad, "k".repeat(65535) to NbtByte(1)) + status)
        assertEquals(status, filter(NbtWriter.encode(doc)).readRootCompound())
        for (levels in listOf(512, 513)) {
            val nested = byteArrayOf(10, 0, 0) +
                ByteArray((levels - 1) * 4) { byteArrayOf(10, 0, 1, 'n'.code.toByte())[it % 4] } + ByteArray(levels)
            assertEquals(levels == 512, runCatching { filter(nested) }.isSuccess)
            assertEquals(levels == 512, runCatching { NbtReader.decode(nested) }.isSuccess)
        }
        val bad = bytesWithBadString(200_000)
        val expected = assertFailsWith<NbtException> { NbtReader.decode(bad) }.message
        assertEquals(expected, assertFailsWith<NbtException> { filter(bad) }.message)
    }

    /** `{p: byte[pad], s: "<FF>"}`: the malformed byte lies beyond the first buffer. */
    private fun bytesWithBadString(pad: Int): ByteArray {
        val head = NbtWriter.encode(NbtCompound.of("p" to NbtByteArray(ByteArray(pad))))
        return head.copyOf(head.size - 1) + byteArrayOf(8, 0, 1, 's'.code.toByte(), 0, 1, -1, 0)
    }

    @Test
    fun `malformed skipped fields and damaged stream ends are still errors`() {
        val doc = NbtWriter.encode(mixed())
        for (cut in doc.indices) assertFailsWith<NbtException>("cut at $cut") { filter(doc.copyOf(cut)) }
        fun failure(type: Int, vararg payload: Int): String {
            val bytes = byteArrayOf(10, 0, 0, type.toByte(), 0, 1, 'j'.code.toByte()) + ByteArray(payload.size) { payload[it].toByte() } + 0
            return assertFailsWith<NbtException> { filter(bytes) }.message!!
        }
        assertTrue("unknown tag type" in failure(13))
        assertTrue("negative" in failure(NbtType.BYTE_ARRAY, 255, 255, 255, 255))
        assertTrue("unexpected end" in failure(NbtType.LONG_ARRAY, 127, 255, 255, 255))
        assertTrue("negative list" in failure(NbtType.LIST, 3, 255, 255, 255, 255))
        assertTrue("TAG_End" in failure(NbtType.LIST, 0, 0, 0, 0, 1))
        assertTrue("unknown list element" in failure(NbtType.LIST, 13, 0, 0, 0, 0))
        assertTrue("lead byte" in failure(NbtType.STRING, 0, 1, 255))
        assertTrue("deeper" in failure(NbtType.LIST, *IntArray(3000) { if (it % 5 == 0) 9 else if (it % 5 == 4) 1 else 0 }))

        // The root tag ends before the codec's trailer: checksum and end mark must still be verified.
        val chunk = NbtCompound.of("Status" to NbtString("full"), "entities" to junk)
        fun damaged(codec: Int, damage: (ByteArray) -> ByteArray): McaTestWriter.Raw {
            val payload = damage(McaTestWriter.compress(codec, NbtWriter.encode(chunk)))
            return McaTestWriter.Raw(-1, 1, ByteBuffer.allocate(5 + payload.size).putInt(payload.size + 1).put(codec.toByte()).put(payload).array())
        }
        val file = McaTestWriter.write(temp, 0, 0, mapOf(
            (0 to 0) to damaged(RegionReader.GZIP) { it.also { b -> b[b.size - 8] = (b[b.size - 8] + 1).toByte() } },
            (1 to 0) to damaged(RegionReader.ZLIB) { it.also { b -> b[b.size - 1] = (b[b.size - 1] + 1).toByte() } },
            (2 to 0) to damaged(RegionReader.LZ4) { it.copyOf(it.size - 21) },
            (3 to 0) to damaged(RegionReader.ZLIB) { it },
        ))
        val read = RegionReader(file).readSelected((0..4).map { it to 0 })
        assertEquals(setOf(0 to 0, 1 to 0, 2 to 0), read.failures.keys, read.failures.toString())
        assertTrue(read.failures.values.all { "decompression failed" in it }, read.failures.toString())
        assertEquals(setOf(3 to 0), read.chunks.keys)
    }
}
