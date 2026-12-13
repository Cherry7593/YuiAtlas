package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.*
import java.io.IOException
import java.nio.channels.ClosedChannelException
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.*

internal fun assertChunk(expected: SuperChunkData, actual: SuperChunkData?) {
    assertNotNull(actual)
    assertEquals(expected.scX to expected.scZ, actual.scX to actual.scZ)
    assertEquals(expected.sections.size, actual.sections.size)
    for ((a, b) in expected.sections.zip(actual.sections)) {
        assertEquals(listOf(a.localCx, a.localCz, a.sectionY), listOf(b.localCx, b.localCz, b.sectionY))
        assertContentEquals(a.positions, b.positions); assertEquals(a.states, b.states)
        assertContentEquals(a.lights, b.lights); assertEquals(a.biomes, b.biomes)
    }
    assertEquals(expected.lods.size, actual.lods.size)
    for ((a, b) in expected.lods.zip(actual.lods)) {
        assertContentEquals(a.heights, b.heights); assertEquals(a.states, b.states)
        assertEquals(a.biomes, b.biomes); assertContentEquals(a.lights, b.lights)
        assertEquals(a.underlay, b.underlay)
    }
}

internal fun withMap(action: (Path) -> Unit) {
    val dir = Files.createTempDirectory(Files.createDirectories(Path.of("build/test-work")), "vmap-")
    try { action(dir.resolve("region.vmap")) } finally { dir.toFile().deleteRecursively() }
}

class VmapStoreTest {
    private fun chunk(x: Int, state: String) = SuperChunkData(x, -1, listOf(
        SurfaceSection(0, 2, -4, intArrayOf(0, 130, 4095), List(3) { state }, byteArrayOf(-16, 33, 15), List(64) { "minecraft:plains" })
    ), (1..4).map { lod ->
        val n = 4096 shr (2 * lod)
        LodGrid(IntArray(n) { it % 30 - 20 }, List(n) { state }, List(n) { "minecraft:forest" }, ByteArray(n) { it.toByte() })
    })

    @Test fun `increment, reopen, compact and selectively fetch exact ranges`() = withMap { path ->
        val a = chunk(-3, "minecraft:dirt"); val b = chunk(1, "minecraft:ice"); val c = chunk(1, "minecraft:rail[shape=east_west]")
        val store = VmapStore(path)
        store.putAll(listOf(a, b), 7)
        val old = store.read { it.readDirectory().filter { e -> e.key.scX == -3 } }
        assertChunk(b, VmapStore(path).readSuperChunk(1, -1))
        store.put(c, 9)
        assertEquals(old, store.read { it.readDirectory().filter { e -> e.key.scX == -3 } })
        assertChunk(a, store.readSuperChunk(-3, -1)); assertChunk(c, store.readSuperChunk(1, -1))
        val size = Files.size(path); store.compact(); assertTrue(Files.size(path) < size)
        assertChunk(a, store.readSuperChunk(-3, -1)); assertChunk(c, store.readSuperChunk(1, -1))
        val image = Files.readAllBytes(path); val calls = mutableListOf<Pair<Long, Int>>()
        val r = VmapReader(image.size.toLong()) { off, n -> calls += off to n; image.copyOfRange(off.toInt(), off.toInt()+n) }
        val h = r.readHeader(); val e = r.readDirectory().first()
        val raw = r.readEntry(e.dataOffset, e.compressedSize)
        // Independent wire vector, not produced with the codec: 1 section, first position 0, deltas 130 and 3965.
        assertContentEquals(byteArrayOf(1,0,0,2,-4,-1,3,0,0,-126,1,-3,30,0,0,0,-16,33,15) + ByteArray(64), raw)
        assertEquals(listOf(0L to VMAP_HEADER_SIZE, h.indexOffset to 10*VMAP_ENTRY_SIZE, e.dataOffset to e.compressedSize), calls)
        image[e.dataOffset.toInt()]++
        assertContains(assertFailsWith<IllegalArgumentException> { r.readEntry(e.dataOffset, e.compressedSize) }.message!!, "CRC32")
    }

    @Test fun `CRC failures are not silently decoded and a torn header selects the old slot`() = withMap { path ->
        val store = VmapStore(path); val a = chunk(1, "minecraft:dirt"); val b = chunk(1, "minecraft:ice")
        store.put(a); store.put(b)
        val image = Files.readAllBytes(path)
        fun reader(bytes: ByteArray) = VmapReader(bytes.size.toLong()) { off, n -> bytes.copyOfRange(off.toInt(), off.toInt() + n) }
        val valid = reader(image); val h = valid.readHeader(); val entry = valid.readDirectory().first()
        assertEquals(listOf("minecraft:dirt", "minecraft:ice"), valid.readPalette().blockStates)
        fun damaged(at: Long) = image.copyOf().also { it[at.toInt()]++ }
        assertFailsWith<IllegalArgumentException> { reader(damaged(h.paletteOffset)).readPalette() }
        assertFailsWith<IllegalArgumentException> { reader(damaged(h.indexOffset)).readDirectory() }
        assertChunk(a, reader(damaged((h.generation % 2) * SLOT + 60)).readSuperChunk(1, -1))
        Files.write(path, damaged(entry.dataOffset))
        assertContains(assertFailsWith<IllegalArgumentException> { store.readSuperChunk(1, -1) }.message!!, "CRC32")
    }

    @Test fun `palette rejects concatenated frames even when CRC and raw size match`() = withMap { path ->
        val store = VmapStore(path); store.put(chunk(1, "minecraft:ice")); store.compact()
        val image = Files.readAllBytes(path)
        assertContentEquals("VMAP".encodeToByteArray(), image.copyOfRange(0, 4))
        val h = store.read { it.readHeader() }
        val emptyFrame = ByteArray(io.airlift.compress.zstd.ZstdCompressor().maxCompressedLength(0)).let { buf ->
            val n = io.airlift.compress.zstd.ZstdCompressor().compress(byteArrayOf(), 0, 0, buf, 0, buf.size)
            buf.copyOf(n)
        }
        val frames = image.copyOfRange(h.paletteOffset.toInt(), h.indexOffset.toInt()) + emptyFrame
        val bad = h.copy(generation = 0, paletteSize = frames.size, indexOffset = h.paletteOffset + frames.size, paletteCrc32 = crc(frames))
        val r = VmapReader(bad.indexOffset + VMAP_ENTRY_SIZE * bad.indexCount) { off, _ ->
            if (off == 0L) bad.encode() + ByteArray(SLOT) else frames
        }
        assertFailsWith<IllegalArgumentException> { r.readPalette() }
    }

    @Test fun `directory rejects overlap or missing LODs even with a valid CRC`() = withMap { path ->
        val store = VmapStore(path); store.put(chunk(0, "minecraft:snow"))
        val h = store.read { it.readHeader() }; val entries = store.read { it.readDirectory() }
        fun checkInvalid(bad: List<VmapEntry>) {
            val b = le(ByteArray(VMAP_ENTRY_SIZE * bad.size)); bad.forEach { it.write(b) }
            val header = h.copy(indexCount = bad.size, indexCrc32 = crc(b.array())).encode() + ByteArray(SLOT)
            val reader = VmapReader(Files.size(path)) { off, _ -> if (off == 0L) header else b.array() }
            assertFailsWith<IllegalArgumentException> { reader.readDirectory() }
        }
        checkInvalid(entries.drop(1))
        checkInvalid(entries.toMutableList().also { it[1] = it[1].copy(dataOffset = it[0].dataOffset + 1) })
    }

    @Test fun `palette and stored bytes come from one CRC checked range`() = withMap { path ->
        val store = VmapStore(path); store.put(chunk(0, "minecraft:stone"))
        val expected = store.read { it.readPalette() }
        store.snapshot { s ->
            val h = s.header
            var frameReads = 0
            fun reader(damage: Boolean) = VmapReader(s.length) { off, size ->
                s.read(off, size).also { bytes ->
                    if (off == h.paletteOffset) {
                        frameReads++
                        if (damage) bytes[0]++
                    }
                }
            }
            val (palette, frame) = reader(false).readPaletteWithFrame()
            assertEquals(expected, palette); assertEquals(1, frameReads)
            assertContentEquals(s.read(h.paletteOffset, h.paletteSize), frame)
            assertContains(assertFailsWith<IllegalArgumentException> { reader(true).readPaletteWithFrame() }.message!!, "CRC32")
        }
    }

    @Test fun `failed callbacks release both pinned channels and preserve the caller error`() = withMap { path ->
        val store = VmapStore(path); val a = chunk(0, "minecraft:stone"); store.put(a)
        val error = IOException("callback failed")
        lateinit var snapshot: VmapSnapshot
        lateinit var reader: VmapReader
        assertSame(error, assertFailsWith<IOException> { store.snapshot<Unit> { snapshot = it; throw error } })
        assertSame(error, assertFailsWith<IOException> { store.read<Unit> { reader = it; throw error } })
        assertFailsWith<ClosedChannelException> { snapshot.read(VMAP_HEADER_SIZE.toLong(), 1) }
        assertFailsWith<ClosedChannelException> { reader.readDirectory() }
        store.compact(); assertChunk(a, store.readSuperChunk(0, -1))
    }

    @Test fun `temp cleanup failure is suppressed on the original write error`() = withMap { path ->
        val tmp = Files.createDirectory(path.resolveSibling("busy.tmp"))
        Files.createFile(tmp.resolve("blocker"))
        val error = IOException("write failed")
        assertSame(error, assertFailsWith<IOException> { replaceVmap<Unit>(path, tmp) { throw error } })
        assertIs<IOException>(error.suppressed.single())
        assertTrue(Files.notExists(path))
    }

    @Test fun `a nested write from an input generator cannot overwrite an accepted commit`() = withMap { path ->
        val store = VmapStore(path); val a = chunk(0, "minecraft:dirt"); store.put(a)
        val generated = sequence { yield(a); store.put(chunk(0, "minecraft:ice")); yield(a) }
        assertFailsWith<IllegalStateException> { store.putAll(generated.asIterable()) }
        assertChunk(a, store.readSuperChunk(0, -1))
    }

    @Test fun `raw snapshot pins both header slots and bytes during append and replacement`() = withMap { path ->
        val store = VmapStore(path)
        store.put(chunk(0, "minecraft:stone"))
        store.snapshot { pinned ->
            val bytes = Files.readAllBytes(path)
            store.put(chunk(0, "minecraft:ice")); store.put(chunk(1, "minecraft:sand"))
            assertContentEquals(bytes.sliceArray(60 until 140), pinned.read(60, 80))
            store.compact()
            assertContentEquals(bytes, pinned.read(0, pinned.length.toInt()))
            assertNotEquals(pinned.etag, store.snapshot { it.etag })
        }
    }

    @Test fun `failed publication leaves prior generation and live snapshots untouched`() = withMap { path ->
        val a = chunk(5, "minecraft:dirt"); val b = chunk(5, "minecraft:ice"); val store = VmapStore(path)
        store.put(a)
        val captured = CountDownLatch(1); val committed = CountDownLatch(1)
        Executors.newSingleThreadExecutor().use { pool ->
            val old = pool.submit<SuperChunkData?> {
                store.read { r -> captured.countDown(); check(committed.await(10, TimeUnit.SECONDS)); r.readSuperChunk(5, -1) }
            }
            try {
                assertTrue(captured.await(10, TimeUnit.SECONDS)); VmapStore(path).put(b); store.compact()
            } finally { committed.countDown() }
            assertChunk(a, old.get(10, TimeUnit.SECONDS)); assertChunk(b, store.readSuperChunk(5, -1))
        }
        assertFailsWith<IllegalArgumentException> { store.putAll(listOf(a, a.copy(lods = emptyList()))) }
        assertChunk(b, store.readSuperChunk(5, -1))
    }

    @Test fun `codecs do not pin an isolated loader on a surviving caller thread`() {
        // Run on this thread, not a disposable worker that would clear its ThreadLocalMap on exit.
        fun roundTrip(): java.lang.ref.WeakReference<ClassLoader> {
            val urls = listOf(VmapReader::class.java, io.airlift.compress.zstd.ZstdCompressor::class.java, Unit::class.java)
                .map { it.protectionDomain.codeSource.location }.toTypedArray()
            java.net.URLClassLoader(urls, ClassLoader.getPlatformClassLoader()).use { loader ->
                val codec = loader.loadClass("org.tsl.yuiatlas.core.vmap.VmapReaderKt")
                val raw = byteArrayOf(1, 2, 3)
                val bytes = codec.getMethod("pack", ByteArray::class.java).invoke(null, raw)
                val unpack = codec.getDeclaredMethod("unpack", ByteArray::class.java, Int::class.javaPrimitiveType)
                unpack.isAccessible = true
                assertContentEquals(raw, unpack.invoke(null, bytes, raw.size) as ByteArray)
                return java.lang.ref.WeakReference(loader)
            }
        }
        val loader = roundTrip()
        repeat(50) { System.gc(); if (loader.refersTo(null)) return; Thread.sleep(20) }
        fail("VMAP codec retained its defining class loader")
    }

    @Test fun `concurrent Zstd pack and VMAP reads across threads are thread-safe`() = withMap { path ->
        val store = VmapStore(path)
        val sample = chunk(0, "minecraft:stone")
        store.put(sample)
        Executors.newFixedThreadPool(8).use { pool ->
            val tasks = (0 until 8).map { tid ->
                pool.submit {
                    repeat(25) { iter ->
                        val raw = ByteArray(16_384) { ((it * 31 + tid * 17 + iter) and 0xFF).toByte() }
                        val packed = pack(raw)
                        assertTrue(packed.isNotEmpty())
                        assertChunk(sample, store.readSuperChunk(0, -1))
                    }
                }
            }
            tasks.forEach { it.get(15, TimeUnit.SECONDS) }
        }
    }
}
