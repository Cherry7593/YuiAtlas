package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.*
import java.io.ByteArrayOutputStream
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.*

/**
 * Incremental writes of [VmapStore] / [ShardedVmapStore]: payload-level (decompressed) diffing, skipped commits and
 * publishes, reused entries with their timestamps, frames compressed differently, and open-time shard validation.
 */
class IncrementalWriteTest {
    private fun sc(x: Int, z: Int, state: String = "minecraft:stone", biome: String = "minecraft:plains") = SuperChunkData(x, z, listOf(
        SurfaceSection(1, 3, 4, intArrayOf(0, 17, 4095), List(3) { state }, byteArrayOf(-16, 33, 15), List(64) { biome }),
    ), (1..4).map { lod ->
        val n = 4096 shr (2 * lod)
        LodGrid(IntArray(n) { (it + x) % 40 - 20 }, List(n) { state }, List(n) { biome }, ByteArray(n) { (it + z).toByte() })
    })

    /** Only the LOD0 payload differs (lights; no new palette names). */
    private fun lod0Changed(c: SuperChunkData) = c.copy(sections = c.sections.map { it.copy(lights = byteArrayOf(1, 2, 3)) })

    /** Only the payload of grid [lod] (1..4) differs (lights; no new palette names). */
    private fun gridChanged(c: SuperChunkData, lod: Int) = c.copy(lods = c.lods.mapIndexed { i, g ->
        if (i == lod - 1) g.copy(lights = ByteArray(g.lights.size) { 7 }) else g
    })

    private fun withDir(action: (Path) -> Unit) {
        val dir = Files.createTempDirectory(Files.createDirectories(Path.of("build/test-work")), "incr-")
        try { action(dir) } finally { dir.toFile().deleteRecursively() }
    }

    private fun directory(file: Path) = VmapStore(file).read { r -> r.readDirectory().associateBy { it.key } }
    private fun header(file: Path) = VmapStore(file).read { it.readHeader() }
    private fun tree(dir: Path) = Files.list(dir).use { it.toList() }.associate { it.fileName.toString() to Files.readAllBytes(it).toList() }
    private fun shardFile(dir: Path, sx: Int, sz: Int) = dir.resolve(ShardedVmapStore.shardFileName(sx, sz))

    /** Live bytes recomputed from the file: header + referenced frames + palette + index. */
    private fun liveBytesOf(file: Path) = VmapStore(file).read { r ->
        val h = r.readHeader()
        VMAP_HEADER_SIZE + r.readDirectory().sumOf { it.compressedSize.toLong() } + h.paletteSize + h.indexCount.toLong() * VMAP_ENTRY_SIZE
    }

    /** A valid single Zstd frame made of raw (uncompressed) blocks: decodes like the airlift frame, but other bytes. */
    private fun rawZstd(raw: ByteArray): ByteArray = ByteArrayOutputStream().apply {
        write(byteArrayOf(0x28, 0xB5.toByte(), 0x2F, 0xFD.toByte()))
        write(0xA0) // FCS flag 2 (4-byte content size), single segment, no checksum, no dictionary
        write(le(ByteArray(4)).putInt(raw.size).array())
        var pos = 0
        do {
            val n = minOf(128 * 1024, raw.size - pos)
            val last = pos + n == raw.size
            val bh = (n shl 3) or (if (last) 1 else 0) // block type 0 = raw
            write(bh and 0xff); write((bh ushr 8) and 0xff); write((bh ushr 16) and 0xff)
            write(raw, pos, n); pos += n
        } while (pos < raw.size)
    }.toByteArray()

    /** Rewrites [file] as a fresh generation-0 VMAP with the same directory keys, timestamps and palette frame, but frames from [encode]. */
    private fun recompress(file: Path, encode: (ByteArray) -> ByteArray) {
        val bytes = Files.readAllBytes(file)
        val (h, entries, raws) = VmapStore(file).read { r ->
            val d = r.readDirectory(); Triple(r.readHeader(), d, d.map { r.readEntry(it.dataOffset, it.compressedSize) })
        }
        val palette = bytes.copyOfRange(h.paletteOffset.toInt(), h.indexOffset.toInt())
        val out = ByteArrayOutputStream(); out.write(ByteArray(VMAP_HEADER_SIZE))
        val moved = entries.mapIndexed { i, e ->
            val frame = encode(raws[i]); val at = out.size().toLong(); out.write(frame)
            e.copy(dataOffset = at, compressedSize = frame.size, crc32 = crc(frame))
        }
        val paletteOffset = out.size().toLong(); out.write(palette)
        val index = le(ByteArray(moved.size * VMAP_ENTRY_SIZE)); moved.forEach { it.write(index) }
        val indexOffset = out.size().toLong(); out.write(index.array())
        val image = out.toByteArray()
        VmapHeader(h.dimension, paletteOffset, palette.size, indexOffset, moved.size, h.paletteRawSize, h.paletteCrc32,
            crc(index.array()), 0).encode().copyInto(image, 0)
        Files.write(file, image)
    }

    // ---- VmapStore ----

    @Test fun `an identical rewrite commits nothing and leaves the file byte-for-byte untouched`() = withDir { dir ->
        val path = dir.resolve("region.vmap"); val store = VmapStore(path)
        val a = sc(0, 0); val b = sc(1, -1, "minecraft:dirt")
        store.putAll(listOf(a, b), 7)
        val bytes = Files.readAllBytes(path); val h = header(path); val etag = store.snapshot { it.etag }
        val r = store.putAllChanges(listOf(b, a), 99)
        assertEquals(emptySet(), r.changed); assertEquals(setOf(1 to -1, 0 to 0), r.unchanged); assertFalse(r.published)
        assertContentEquals(bytes, Files.readAllBytes(path))
        assertEquals(h, header(path)); assertEquals(etag, store.snapshot { it.etag })
        store.putAll(listOf(a), 100); store.put(b, 101) // the legacy signatures are incremental as well
        assertContentEquals(bytes, Files.readAllBytes(path))
        assertTrue(directory(path).values.all { it.updatedAtSec == 7L }, "unchanged frames keep their timestamps")
    }

    @Test fun `a partial change appends only the changed frames and reuses every other entry`() = withDir { dir ->
        val path = dir.resolve("region.vmap"); val store = VmapStore(path)
        val a = sc(0, 0); val b = sc(5, 5)
        store.putAll(listOf(a, b), 10)
        val before = directory(path); val h0 = header(path)

        val a2 = lod0Changed(a)
        val r = store.putAllChanges(listOf(a2, b), 20)
        assertEquals(setOf(0 to 0), r.changed); assertEquals(setOf(5 to 5), r.unchanged); assertTrue(r.published)
        val after = directory(path); val h1 = header(path)
        assertEquals(h0.generation + 1, h1.generation)
        assertEquals(before.keys, after.keys)
        val k0 = VmapKey(0, 0, 0)
        for ((k, e) in after) if (k != k0) assertEquals(before.getValue(k), e, "entry $k reused with its offset, CRC and timestamp")
        val fresh = after.getValue(k0)
        assertEquals(20L, fresh.updatedAtSec); assertTrue(fresh.dataOffset >= h0.indexOffset + h0.indexCount * VMAP_ENTRY_SIZE)
        // Exactly one frame was appended between the old index end and the new palette.
        assertEquals(h0.indexOffset + h0.indexCount.toLong() * VMAP_ENTRY_SIZE + fresh.compressedSize, h1.paletteOffset)
        assertChunk(a2, store.readSuperChunk(0, 0)); assertChunk(b, store.readSuperChunk(5, 5))

        // Only one coarse LOD changes: only that frame is new.
        val b3 = gridChanged(b, 3)
        assertEquals(setOf(5 to 5), store.putAllChanges(listOf(b3), 30).changed)
        val third = directory(path)
        for ((k, e) in third) {
            if (k == VmapKey(3, 5, 5)) assertEquals(30L, e.updatedAtSec) else assertEquals(after.getValue(k), e, "$k")
        }
        assertChunk(b3, store.readSuperChunk(5, 5))
    }

    @Test fun `new source states alone still commit the palette without touching frames`() = withDir { dir ->
        val path = dir.resolve("region.vmap"); val store = VmapStore(path)
        val a = sc(0, 0); store.putAll(listOf(a), 1)
        val before = directory(path); val g = header(path).generation
        val r = store.putAllChanges(listOf(a), 2, listOf("minecraft:buried_ore"))
        assertEquals(emptySet(), r.changed); assertTrue(r.published)
        assertEquals(g + 1, header(path).generation)
        assertTrue("minecraft:buried_ore" in store.read { it.readPalette() }.blockStates)
        assertEquals(before, directory(path))
        // Known source states add nothing: no commit.
        val bytes = Files.readAllBytes(path)
        assertFalse(store.putAllChanges(listOf(a), 3, listOf("minecraft:buried_ore", "minecraft:stone")).published)
        assertContentEquals(bytes, Files.readAllBytes(path))
    }

    @Test fun `frames compressed differently but decoding to the same payload count as unchanged`() = withDir { dir ->
        val path = dir.resolve("region.vmap")
        val a = sc(-3, 2); val b = sc(4, 4, "minecraft:ice")
        VmapStore(path).putAll(listOf(a, b), 5)
        val airlift = directory(path)
        recompress(path, ::rawZstd)
        val raw = directory(path)
        assertTrue(raw.any { (k, e) -> e.crc32 != airlift.getValue(k).crc32 }, "test frames must really differ from airlift's")
        val store = VmapStore(path)
        assertChunk(a, store.readSuperChunk(-3, 2))
        val bytes = Files.readAllBytes(path)
        val r = store.putAllChanges(listOf(a, b), 6)
        assertEquals(emptySet(), r.changed); assertFalse(r.published)
        assertContentEquals(bytes, Files.readAllBytes(path))
        // A real change appends an airlift frame; the raw-block frames of everything else stay.
        val b2 = gridChanged(b, 1)
        assertEquals(setOf(4 to 4), store.putAllChanges(listOf(a, b2), 7).changed)
        for ((k, e) in directory(path)) if (k != VmapKey(1, 4, 4)) assertEquals(raw.getValue(k), e, "$k")
        assertChunk(a, store.readSuperChunk(-3, 2)); assertChunk(b2, store.readSuperChunk(4, 4))
    }

    @Test fun `a damaged stored frame is rewritten instead of compared`() = withDir { dir ->
        val path = dir.resolve("region.vmap"); val store = VmapStore(path)
        val a = sc(1, 1); store.putAll(listOf(a), 1)
        val e = directory(path).getValue(VmapKey(2, 1, 1))
        Files.write(path, Files.readAllBytes(path).also { it[e.dataOffset.toInt()]++ })
        assertFailsWith<IllegalArgumentException> { store.readSuperChunk(1, 1) }
        val r = store.putAllChanges(listOf(a), 2)
        assertEquals(setOf(1 to 1), r.changed)
        val now = directory(path)
        assertNotEquals(e.dataOffset, now.getValue(VmapKey(2, 1, 1)).dataOffset)
        assertEquals(1L, now.getValue(VmapKey(0, 1, 1)).updatedAtSec, "intact frames are still reused")
        assertChunk(a, store.readSuperChunk(1, 1))
    }

    @Test fun `the first write of a file stays non-incremental while later batches compare against their own frames`() = withDir { dir ->
        val path = dir.resolve("region.vmap"); val store = VmapStore(path)
        val a = sc(2, 2)
        val first = store.putAllChanges(listOf(a, a), 1) // missing file: written whole, duplicates included
        assertEquals(setOf(2 to 2), first.changed); assertTrue(first.published)
        val h0 = header(path); val frames = directory(path).values.sumOf { it.compressedSize.toLong() }
        assertEquals(VMAP_HEADER_SIZE + 2 * frames, h0.paletteOffset)

        val a2 = lod0Changed(a)
        val r = store.putAllChanges(listOf(a2, a2), 2) // the second copy matches the frame appended by the first
        assertEquals(setOf(2 to 2), r.changed); assertEquals(emptySet(), r.unchanged)
        val h1 = header(path)
        assertEquals(h0.indexOffset + h0.indexCount.toLong() * VMAP_ENTRY_SIZE + directory(path).getValue(VmapKey(0, 2, 2)).compressedSize, h1.paletteOffset)
        assertChunk(a2, store.readSuperChunk(2, 2))
    }

    // ---- ShardedVmapStore ----

    @Test fun `an unchanged sharded batch publishes nothing and touches no file`() = withDir { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val chunks = listOf(sc(0, 0), sc(1, 2), sc(64, 0, "minecraft:dirt"), sc(-1, -1))
        store.putAll(chunks, 10)
        val files = tree(dir); val view = store.view()
        val r = store.putAllChanges(chunks.reversed(), 11)
        assertEquals(emptySet(), r.changed); assertEquals(chunks.map { it.scX to it.scZ }.toSet(), r.unchanged)
        assertFalse(r.published)
        assertSame(view, store.view(), "no publish: same generation, etag and compat state")
        assertEquals(files, tree(dir))
        store.putAll(chunks, 12)
        assertSame(view, store.view())
        assertTrue(view.shards.values.all { it.deadBytes == 0L })
    }

    @Test fun `a partial sharded batch republishes only the changed shard`() = withDir { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val a = sc(0, 0); val b = sc(64, 0); val c = sc(3, 3)
        store.putAll(listOf(a, b, c), 10)
        val v0 = store.view(); val other = Files.readAllBytes(shardFile(dir, 1, 0))
        val before = directory(shardFile(dir, 0, 0))

        val a2 = gridChanged(a, 4)
        val r = store.putAllChanges(listOf(a2, b, c), 20)
        assertEquals(setOf(0 to 0), r.changed); assertEquals(setOf(64 to 0, 3 to 3), r.unchanged); assertTrue(r.published)
        val v1 = store.view()
        assertEquals(v0.generation + 1, v1.generation)
        assertEquals(v0.shards.getValue(1 to 0), v1.shards.getValue(1 to 0), "untouched shard keeps etag and generation")
        assertContentEquals(other, Files.readAllBytes(shardFile(dir, 1, 0)))
        val m = v1.shards.getValue(0 to 0)
        assertEquals(v0.shards.getValue(0 to 0).generation + 1, m.generation)
        val after = directory(shardFile(dir, 0, 0))
        for ((k, e) in after) if (k != VmapKey(4, 0, 0)) assertEquals(before.getValue(k), e, "$k") else assertEquals(20L, e.updatedAtSec)

        // Live bytes from the write path equal a fresh computation, and the dead bytes are exactly the old frame + old palette/index.
        assertEquals(liveBytesOf(shardFile(dir, 0, 0)), m.liveBytes)
        assertEquals(Files.size(shardFile(dir, 0, 0)), m.fileSize)
        assertEquals(m.fileSize - m.liveBytes, m.deadBytes); assertTrue(m.deadBytes > 0)
        assertEquals(v1.totalFileBytes - v1.totalLiveBytes, v1.shards.values.sumOf { it.deadBytes })

        // The legacy compat view appends and decodes the latest data.
        store.snapshot { s ->
            val reader = VmapReader(s.length) { o, n -> s.read(o, n) }
            assertChunk(a2, reader.readSuperChunk(0, 0)); assertChunk(b, reader.readSuperChunk(64, 0)); assertChunk(c, reader.readSuperChunk(3, 3))
        }
        assertTrue(store.compactShard(0, 0))
        assertEquals(0L, store.view().shards.getValue(0 to 0).deadBytes)
        assertChunk(a2, store.readSuperChunk(0, 0))
    }

    @Test fun `new source states publish the palette even when no frame changes`() = withDir { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val a = sc(0, 0); store.putAll(listOf(a), 1)
        val v0 = store.view(); val shard = Files.readAllBytes(shardFile(dir, 0, 0))
        val r = store.putAllChanges(listOf(a), 2, listOf("minecraft:deep_ore"))
        assertEquals(emptySet(), r.changed); assertTrue(r.published)
        val v1 = store.view()
        assertEquals(v0.generation + 1, v1.generation)
        assertTrue("minecraft:deep_ore" in v1.palette.blockStates)
        assertEquals(v0.shards, v1.shards, "the shard itself is not rewritten for a palette-only change")
        assertContentEquals(shard, Files.readAllBytes(shardFile(dir, 0, 0)))
    }

    @Test fun `cancellation either side of palette sync never writes a shard and retry reuses the seed`() = withDir { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val a = sc(-1, 0); val before = store.view(); val initial = tree(dir)
        val stop = CancellationException("cancelled")
        fun cancelAt(step: Int) {
            var checkpoint = 0
            assertSame(stop, assertFailsWith<CancellationException> {
                store.putAllChanges(listOf(a), 1, listOf("minecraft:ore")) {
                    if (++checkpoint == step) throw stop
                }
            })
        }
        cancelAt(1)
        assertSame(before, store.view()); assertEquals(initial, tree(dir))
        cancelAt(2)
        val paletteOnly = store.view()
        assertEquals(before.generation + 1, paletteOnly.generation)
        assertEquals(listOf("minecraft:stone", "minecraft:ore"), paletteOnly.palette.blockStates)
        assertTrue(paletteOnly.shards.isEmpty()); assertTrue(Files.notExists(shardFile(dir, -1, 0)))
        val retry = store.putAllChanges(listOf(a, a), 2, listOf("minecraft:ore"))
        assertEquals(setOf(-1 to 0), retry.changed); assertTrue(retry.unchanged.isEmpty())
        assertSame(paletteOnly.palette, store.view().palette)
        assertChunk(a, ShardedVmapStore(dir).readSuperChunk(-1, 0))
    }

    @Test fun `late publication cannot roll back a newer shard or shorten its palette`() = withDir { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val a = sc(0, 0); val b = sc(64, 0)
        val newer = sc(0, 0, "minecraft:dirt", "minecraft:forest")
        val neighbor = sc(65, 0, "minecraft:ice", "minecraft:frozen_ocean")
        lateinit var ahead: WorldView
        var checkpoint = 0
        Executors.newSingleThreadExecutor().use { pool ->
            store.putAllChanges(listOf(a, b), 1, emptyList()) {
                if (++checkpoint == 3) { // first shard committed but not published; second still has the old seed
                    ahead = pool.submit<WorldView> {
                        val catchUp = store.putAllChanges(listOf(a), 2)
                        assertTrue(catchUp.published); assertEquals(setOf(0 to 0), catchUp.unchanged)
                        store.putAll(listOf(newer, neighbor), 3)
                        store.view()
                    }.get(10, TimeUnit.SECONDS)
                }
            }
        }
        val view = store.view()
        assertEquals(ahead.generation + 1, view.generation)
        assertEquals(ahead.shards.getValue(0 to 0), view.shards.getValue(0 to 0))
        assertEquals(ahead.palette, VmapStore(shardFile(dir, 1, 0)).read { it.readPalette() })
        assertEquals(3, view.totalSuperChunks)
        store.read { r -> for (c in listOf(newer, b, neighbor)) assertChunk(c, r.readSuperChunk(c.scX, c.scZ)) }
        val mixed = store.putAllChanges(listOf(newer, b, lod0Changed(b), lod0Changed(b)), 4)
        assertEquals(setOf(64 to 0), mixed.changed); assertEquals(setOf(0 to 0), mixed.unchanged)
    }

    @Test fun `cancellation between shard transactions publishes the durable prefix only`() = withDir { maps ->
        val dir = maps.resolve("world")
        val store = ShardedVmapStore(dir)
        val a = sc(0, 0); val b = sc(64, 0)
        assertFailsWith<CancellationException> {
            store.putAllChanges(listOf(a, b), 1, emptyList()) {
                if (Files.exists(shardFile(dir, 0, 0))) throw CancellationException()
            }
        }
        assertEquals(setOf(0 to 0), store.view().shards.keys)
        assertChunk(a, ShardedVmapStore(dir).readSuperChunk(0, 0))
        assertTrue(Files.notExists(shardFile(dir, 1, 0)))
    }

    @Test fun `a failing shard still publishes the changed shards before it and skips the unchanged ones`() = withDir { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val a = sc(0, 0); val b = sc(64, 0)
        store.putAll(listOf(a, b), 1)
        Files.createDirectories(shardFile(dir, 9, 9)) // not writable as a shard file
        val v0 = store.view()
        val a2 = lod0Changed(a)
        assertFails { store.putAllChanges(listOf(a2, b, sc(9 * 64, 9 * 64)), 2) }
        val v1 = store.view()
        assertEquals(v0.generation + 1, v1.generation)
        assertNotEquals(v0.shards.getValue(0 to 0).etag, v1.shards.getValue(0 to 0).etag)
        assertEquals(v0.shards.getValue(1 to 0), v1.shards.getValue(1 to 0))
        assertChunk(a2, store.readSuperChunk(0, 0)); assertChunk(b, store.readSuperChunk(64, 0))
    }

    @Test fun `the opening validator fetches the directory exactly once and reads no payloads`() = withDir { maps ->
        val dir = maps.resolve("world")
        val store = ShardedVmapStore(dir)
        store.putAll(listOf(sc(0, 0), sc(1, 1)), 1)
        val path = shardFile(dir, 0, 0)
        val shard = Shard(0, 0, path, VmapStore(path))
        var indexReads = 0
        shard.store.snapshot { s ->
            val h = s.header
            val counted = VmapSnapshot(s.length, s.etag, s.updatedAt, h) { offset, dest, start, size ->
                if (offset == h.indexOffset) indexReads++
                assertTrue(offset == 0L || offset >= h.paletteOffset, "no terrain reads at open")
                s.readInto(offset, dest, start, size)
            }
            val bytes = validateShard(counted, shard, store.view().palette)
            assertEquals(liveBytesOf(path), VMAP_HEADER_SIZE + bytes + h.paletteSize + h.indexCount * VMAP_ENTRY_SIZE)
        }
        assertEquals(1, indexReads)
    }

    @Test fun `reopening validates every shard and rebuilds the same metadata in one directory pass`() = withDir { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val chunks = listOf(sc(0, 0), sc(5, 7), sc(64, 1), sc(-1, -65))
        store.putAll(chunks, 1)
        store.putAll(listOf(lod0Changed(chunks[0]), gridChanged(chunks[2], 2)), 2)
        store.putAll(chunks, 3) // back to the original payloads: appended again
        val view = store.view()
        val reopened = ShardedVmapStore(dir).view()
        fun norm(m: ShardMeta) = m.copy(etag = "")
        assertEquals(view.shards.mapValues { norm(it.value) }, reopened.shards.mapValues { norm(it.value) })
        assertEquals(view.totalLiveBytes, reopened.totalLiveBytes); assertEquals(view.totalFileBytes, reopened.totalFileBytes)
        for ((k, m) in reopened.shards) assertEquals(liveBytesOf(shardFile(dir, k.first, k.second)), m.liveBytes, "$k")
        assertTrue(reopened.shards.getValue(0 to 0).deadBytes > 0)

        // Every open-time check is kept: key range, palette prefix, directory CRC.
        fun refused(message: String, damage: (Path) -> Unit) = withDir { other ->
            val world = other.resolve("world"); ShardedVmapStore(world).putAll(listOf(sc(0, 0)), 1)
            damage(world)
            assertContains(assertFailsWith<IllegalArgumentException> { ShardedVmapStore(world) }.message!!, message)
        }
        refused("outside its shard") { w -> VmapStore(shardFile(w, 0, 0)).put(sc(100, 0), 2) }
        refused("not a prefix") { w -> VmapStore(shardFile(w, 0, 0)).put(sc(1, 1, "minecraft:foreign"), 2) }
        refused("CRC32") { w ->
            val f = shardFile(w, 0, 0); val h = header(f)
            Files.write(f, Files.readAllBytes(f).also { it[h.indexOffset.toInt() + 3]++ })
        }
    }

    @Test fun `a shard with differently compressed frames opens, reads and stays untouched by an identical batch`() = withDir { maps ->
        val dir = maps.resolve("world")
        val a = sc(0, 0); val b = sc(10, 20, "minecraft:sand")
        ShardedVmapStore(dir).putAll(listOf(a, b), 4)
        recompress(shardFile(dir, 0, 0), ::rawZstd)
        val store = ShardedVmapStore(dir)
        assertChunk(a, store.readSuperChunk(0, 0)); assertChunk(b, store.readSuperChunk(10, 20))
        val files = tree(dir); val view = store.view()
        assertEquals(liveBytesOf(shardFile(dir, 0, 0)), view.shards.getValue(0 to 0).liveBytes)
        val r = store.putAllChanges(listOf(a, b), 5)
        assertEquals(emptySet(), r.changed); assertFalse(r.published)
        assertSame(view, store.view()); assertEquals(files, tree(dir))
    }

    @Test fun `wrappers inherit a conservative putAllChanges`() = withDir { dir ->
        val inner = VmapStore(dir.resolve("region.vmap"))
        val calls = ArrayList<Int>()
        val wrapper = object : WorldMapStore by inner {
            override fun putAll(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>) {
                calls += chunks.count(); inner.putAll(chunks, updatedAtSec, sourceStates)
            }
            override fun putAllChanges(chunks: Iterable<SuperChunkData>, updatedAtSec: Long, sourceStates: Iterable<String>) =
                super.putAllChanges(chunks, updatedAtSec, sourceStates)
        }
        val a = sc(0, 0)
        inner.putAll(listOf(a), 1)
        val r = wrapper.putAllChanges(listOf(a), 2)
        assertEquals(listOf(1), calls)
        assertEquals(setOf(0 to 0), r.changed); assertTrue(r.published)
    }
}
