package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.*
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import java.util.Random
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.*

/** Legacy `map.vmap` compat view of a sharded world: append semantics, determinism and publication counting. */
class CompatSnapshotTest {
    private fun sc(x: Int, z: Int, state: String, biome: String = "minecraft:plains") = SuperChunkData(x, z, listOf(
        SurfaceSection(1, 3, 4, intArrayOf(0, 17, 4095), List(3) { state }, byteArrayOf(-16, 33, 15), List(64) { biome }),
    ), (1..4).map { lod ->
        val n = 4096 shr (2 * lod)
        LodGrid(IntArray(n) { (it + x) % 40 - 20 }, List(n) { state }, List(n) { biome }, ByteArray(n) { (it + z).toByte() })
    })

    private fun withDir(action: (Path) -> Unit) {
        val maps = Files.createTempDirectory(Files.createDirectories(Path.of("build/test-work")), "compat-")
        try { action(maps.resolve("world")) } finally { maps.toFile().deleteRecursively() }
    }

    /** One whole compat generation, read in a single snapshot. */
    private class Compat(val etag: String, val header: VmapHeader, val length: Long, val bytes: ByteArray) {
        val reader = VmapReader(length) { o, n -> bytes.copyOfRange(o.toInt(), o.toInt() + n) }
        val dir: Map<VmapKey, VmapEntry> = reader.readDirectory().associateBy { it.key }
        fun frame(e: VmapEntry) = bytes.copyOfRange(e.dataOffset.toInt(), e.dataOffset.toInt() + e.compressedSize)
    }

    private fun compat(store: ShardedVmapStore) = store.snapshot { s ->
        Compat(s.etag, s.header, s.length, s.read(0, Math.toIntExact(s.length)))
    }

    private fun assertDecodes(c: Compat, chunks: Collection<SuperChunkData>) {
        assertEquals(chunks.size * 5, c.dir.size)
        chunks.forEach { assertChunk(it, c.reader.readSuperChunk(it.scX, it.scZ)) }
    }

    @Test fun `readInto overwrites holes and only the requested slice for real and virtual snapshots`() = withDir { dir ->
        val store = ShardedVmapStore(dir)
        store.put(sc(0, 0, "minecraft:stone"))
        store.put(sc(0, 0, "minecraft:dirt"))
        store.put(sc(65, 3, "minecraft:sand"))
        fun check(s: VmapSnapshot) {
            val expected = s.read(0, s.length.toInt())
            val dest = ByteArray(263)
            for (at in expected.indices step 251) {
                dest.fill(42)
                val n = minOf(251, expected.size - at)
                s.readInto(at.toLong(), dest, 7, n)
                assertContentEquals(expected.copyOfRange(at, at + n), dest.copyOfRange(7, 7 + n))
                assertEquals(42, dest[6].toInt())
                assertEquals(42, dest[7 + n].toInt())
            }
            s.readInto(s.length, dest, dest.size, 0)
            assertFailsWith<IllegalArgumentException> { s.readInto(s.length, dest, 0, 1) }
            assertFailsWith<IllegalArgumentException> { s.readInto(0, dest, Int.MAX_VALUE, 1) }
            assertFailsWith<IllegalArgumentException> { s.readInto(0, dest, 0, -1) }
        }
        store.snapshot(::check)
        store.shardSnapshot(0, 0, ::check)
    }

    @Test fun `crc32Combine equals the CRC32 of the concatenation`() {
        val rnd = Random(3)
        for (sizes in listOf(0 to 0, 0 to 5, 7 to 0, 1 to 1, 40 to 4000, 12345 to 99999)) {
            val a = ByteArray(sizes.first).also(rnd::nextBytes); val b = ByteArray(sizes.second).also(rnd::nextBytes)
            assertEquals(crc(a + b), crc32Combine(crc(a), crc(b), b.size.toLong()), "$sizes")
        }
    }

    @Test fun `one putAll across shards with new names is one append generation keeping old offsets`() = withDir { dir ->
        val store = ShardedVmapStore(dir)
        val latest = LinkedHashMap<Pair<Int, Int>, SuperChunkData>()
        fun put(vararg list: SuperChunkData) { store.putAll(list.toList(), 10); list.forEach { latest[it.scX to it.scZ] = it } }
        put(sc(0, 0, "minecraft:stone"), sc(1, 2, "minecraft:stone"), sc(64, 0, "minecraft:stone"), sc(-1, -1, "minecraft:dirt"))
        var before = compat(store)
        assertEquals(store.view().etag, before.etag); assertEquals(store.view().generation, before.header.generation)
        assertDecodes(before, latest.values)

        val batches = listOf(
            // Three shards (one new), new block states and a new biome, and one replaced super-chunk.
            listOf(sc(2, 3, "minecraft:new_a"), sc(-1, 70, "minecraft:new_b", "minecraft:new_biome"), sc(64, 0, "minecraft:dirt")),
            listOf(sc(0, 0, "minecraft:new_c")), // rewrite inside an existing shard
            listOf(sc(130, -200, "minecraft:stone"), sc(131, -200, "minecraft:stone")), // new shard only
        )
        for (batch in batches) {
            val v0 = store.view()
            put(*batch.toTypedArray())
            val v1 = store.view()
            assertEquals(v0.generation + 1, v1.generation, "exactly one publish per putAll")
            assertNotEquals(v0.etag, v1.etag)
            val after = compat(store)
            assertEquals(after.length, store.compatMetadata().length)
            assertEquals(v1.etag, after.etag); assertEquals(v1.generation, after.header.generation)
            assertTrue(after.header.paletteOffset >= before.length, "append: new paletteOffset >= previous length")
            // Bytes below the previous paletteOffset are unchanged: every unchanged frame is readable at its old offset.
            val oldPayload = VMAP_HEADER_SIZE until before.header.paletteOffset.toInt()
            assertContentEquals(before.bytes.sliceArray(oldPayload), after.bytes.sliceArray(oldPayload))
            val rewritten = batch.map { it.scX to it.scZ }.toSet()
            for ((key, old) in before.dir) {
                if ((key.scX to key.scZ) in rewritten) continue
                val now = after.dir.getValue(key)
                assertEquals(old, now, "unchanged entry $key keeps its virtual offset")
                assertContentEquals(before.frame(old), store.snapshot { s -> s.read(now.dataOffset, now.compressedSize) })
            }
            for (c in batch) assertTrue(after.dir.getValue(VmapKey(0, c.scX, c.scZ)).dataOffset >= before.length)
            assertDecodes(after, latest.values)
            before = after
        }
    }

    @Test fun `the same etag serves identical bytes after every cache is dropped`() = withDir { dir ->
        val store = ShardedVmapStore(dir)
        val chunks = (-70 until 140 step 9).flatMap { x -> listOf(-65, 0, 64).map { z -> sc(x, z, "minecraft:s${x and 3}") } }
        chunks.chunked(7).forEach { store.putAll(it, 5) } // several append generations
        val first = compat(store)
        store.compat.clear()
        val again = compat(store)
        assertEquals(first.etag, again.etag)
        assertContentEquals(first.bytes, again.bytes)
        // Small, unaligned Ranges across index pieces and payload segments, each with a cold cache.
        store.snapshot { s ->
            var off = 0L
            while (off < s.length) {
                store.compat.clear()
                val n = minOf(37L, s.length - off).toInt()
                assertContentEquals(first.bytes.copyOfRange(off.toInt(), off.toInt() + n), s.read(off, n), "range at $off")
                off += n
            }
        }
        assertDecodes(again, chunks)
    }

    @Test fun `compaction rebuilds the layout with a two-generation jump, then appends resume`() = withDir { dir ->
        val store = ShardedVmapStore(dir)
        val a = sc(1, 1, "minecraft:dirt"); val b = sc(-5, 3, "minecraft:sand"); val a2 = sc(1, 1, "minecraft:ice")
        store.put(a); store.put(b); store.put(a2)
        val before = compat(store)
        val v0 = store.view()
        assertTrue(store.compactShard(0, 0))
        val v1 = store.view()
        assertEquals(v0.generation + 2, v1.generation, "a relayout must never look like one append to a legacy client")
        val compacted = compat(store)
        assertTrue(compacted.length < before.length)
        assertDecodes(compacted, listOf(a2, b))
        val c = sc(2, 2, "minecraft:gravel")
        store.put(c)
        assertEquals(v1.generation + 1, store.view().generation)
        val appended = compat(store)
        assertTrue(appended.header.paletteOffset >= compacted.length)
        assertEquals(compacted.dir.getValue(VmapKey(3, -5, 3)), appended.dir.getValue(VmapKey(3, -5, 3)))
        assertDecodes(appended, listOf(a2, b, c))
    }

    @Test fun `pinned compat ranges survive append but reject a replaced shard`() = withDir { dir ->
        val store = ShardedVmapStore(dir)
        store.put(sc(0, 0, "minecraft:stone"))
        store.snapshot { old ->
            val at = VMAP_HEADER_SIZE.toLong()
            val bytes = old.read(at, 16)
            store.put(sc(1, 0, "minecraft:sand"))
            assertContentEquals(bytes, old.read(at, 16))
            assertTrue(store.compactShard(0, 0))
            assertFailsWith<VmapStaleSnapshotException> { old.read(at, 16) }
        }
    }

    @Test fun `a failing shard still publishes earlier shards and the palette in one generation`() = withDir { dir ->
        val store = ShardedVmapStore(dir)
        store.put(sc(0, 0, "minecraft:stone"))
        Files.createDirectories(dir.resolve(ShardedVmapStore.shardFileName(9, 9))) // not writable as a shard file
        val v0 = store.view()
        val ok = sc(3, 3, "minecraft:fresh_a")
        assertFails { store.putAll(listOf(ok, sc(9 * 64, 9 * 64, "minecraft:fresh_b")), 7) }
        val v1 = store.view()
        assertEquals(v0.generation + 1, v1.generation)
        assertTrue(v1.palette.blockStates.containsAll(listOf("minecraft:fresh_a", "minecraft:fresh_b")))
        assertEquals(setOf(0 to 0), v1.shards.keys)
        assertChunk(ok, store.readSuperChunk(3, 3))
        assertDecodes(compat(store), listOf(sc(0, 0, "minecraft:stone"), ok))
    }

    @Test fun `concurrent batches on one shard never roll its published generation back`() = withDir { dir ->
        val store = ShardedVmapStore(dir); val threads = 4; val each = 6
        val chunks = (0 until threads).map { t -> List(each) { i -> sc(t * 8 + i, i, "minecraft:t$t") } }
        val g0 = store.view().generation
        val start = CountDownLatch(1)
        Executors.newFixedThreadPool(threads).use { pool ->
            val jobs = chunks.map { list -> pool.submit { check(start.await(10, TimeUnit.SECONDS)); list.forEach { store.put(it) } } }
            start.countDown()
            jobs.forEach { it.get(60, TimeUnit.SECONDS) }
        }
        val v = store.view()
        val meta = v.shards.getValue(0 to 0)
        assertEquals(threads * each, meta.count)
        assertEquals(store.shardSnapshot(0, 0) { it.header.generation }, meta.generation, "the newest write is published")
        assertTrue(v.generation in g0 + 1..g0 + threads * each)
        assertDecodes(compat(store), chunks.flatten())
    }

    @Test fun `a restart never lowers the generation and changes the etag`() = withDir { dir ->
        val store = ShardedVmapStore(dir)
        repeat(5) { store.put(sc(it * 70, 0, "minecraft:x$it")) }
        store.compactShard(0, 0)
        val v = store.view()
        val reopened = ShardedVmapStore(dir).view()
        assertTrue(reopened.generation >= v.generation)
        assertNotEquals(v.etag, reopened.etag)
    }

    @Test fun `a missing palette is still refused`() = withDir { dir ->
        ShardedVmapStore(dir).put(sc(0, 0, "minecraft:stone"))
        Files.delete(dir.resolve(ShardedVmapStore.PALETTE_FILE))
        assertFailsWith<IllegalStateException> { ShardedVmapStore(dir) }
    }

    @Test fun `only stale temp files of our own patterns are cleaned on open`() = withDir { dir ->
        ShardedVmapStore(dir)
        val old = FileTime.fromMillis(System.currentTimeMillis() - ShardedVmapStore.STALE_TMP_MILLIS - 60_000)
        fun file(name: String, stale: Boolean) = dir.resolve(name).also {
            Files.write(it, byteArrayOf(1)); if (stale) Files.setLastModifiedTime(it, old)
        }
        val gone = listOf(file(".vmap-123456789.tmp", true), file(".palette-${UUID.randomUUID()}.tmp", true))
        val kept = listOf(
            file(".vmap-987.tmp", false), // possibly still written by an old instance
            file(".vmap-abc.tmp", true), file("notes.tmp", true), file(".palette-x.tmp", true), file("s.0.0.vmap.tmp", true),
        )
        ShardedVmapStore(dir)
        gone.forEach { assertFalse(Files.exists(it), "$it") }
        kept.forEach { assertTrue(Files.exists(it), "$it") }
    }
}
