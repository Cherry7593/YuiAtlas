package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.*
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.WRITE
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.*

class ShardedVmapStoreTest {
    private val edges = listOf(-65, -64, -1, 0, 63, 64)

    private fun sc(x: Int, z: Int, state: String, biome: String = "minecraft:plains") = SuperChunkData(x, z, listOf(
        SurfaceSection(1, 3, 4, intArrayOf(0, 17, 4095), List(3) { state }, byteArrayOf(-16, 33, 15), List(64) { biome }),
    ), (1..4).map { lod ->
        val n = 4096 shr (2 * lod)
        LodGrid(IntArray(n) { (it + x) % 40 - 20 }, List(n) { state }, List(n) { biome }, ByteArray(n) { (it + z).toByte() })
    })

    private fun shardOf(x: Int, z: Int) = Math.floorDiv(x, SHARD_SPAN) to Math.floorDiv(z, SHARD_SPAN)
    private fun shardFile(dir: Path, key: Pair<Int, Int>) = dir.resolve("s.${key.first}.${key.second}.vmap")
    private fun names(dir: Path) = Files.list(dir).use { s -> s.map { it.fileName.toString() }.toList().toSet() }
    private fun tree(dir: Path) = Files.list(dir).use { it.toList() }.associate { it.fileName.toString() to Files.readAllBytes(it).toList() }
    private fun paletteFrameOf(file: Path) = VmapStore(file).read { it.readHeader() }.let { h ->
        Files.readAllBytes(file).copyOfRange(h.paletteOffset.toInt(), h.indexOffset.toInt())
    }
    private fun <T> List<T>.isPrefixOf(other: List<T>) = size <= other.size && this == other.subList(0, size)

    private fun withMaps(action: (Path) -> Unit) {
        val maps = Files.createTempDirectory(Files.createDirectories(Path.of("build/test-work")), "maps-")
        try { action(maps) } finally { maps.toFile().deleteRecursively() }
    }

    /** Legacy `maps/world.vmap` with a replaced superchunk (dead bytes) spread over shards on both sides of zero. */
    private fun writeLegacy(maps: Path, dimension: Dimension = Dimension.OVERWORLD): List<SuperChunkData> {
        val first = edges.flatMap { x -> listOf(-1, 0, 64).map { z -> sc(x, z, "minecraft:stone") } }
        val legacy = VmapStore(maps.resolve("world.vmap"), dimension)
        legacy.putAll(first.take(9), 100); legacy.putAll(first.drop(9), 200)
        val replaced = sc(first[0].scX, first[0].scZ, "minecraft:rail[shape=east_west]", "minecraft:forest")
        legacy.put(replaced, 300)
        return first.drop(1) + replaced
    }

    @Test fun `boundary coordinates map to floorDiv shards and every shard is a standalone VMAP`() = withMaps { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val chunks = edges.flatMap { x -> edges.map { z -> sc(x, z, "minecraft:stone") } }
        assertEquals(listOf(-2, -1, -1, 0, 0, 1), edges.map { Math.floorDiv(it, SHARD_SPAN) })
        store.putAll(chunks, 11)
        chunks.forEach { assertChunk(it, store.readSuperChunk(it.scX, it.scZ)) }
        assertNull(store.readSuperChunk(1, 1)); assertNull(store.readSuperChunk(-66, 0)); assertNull(store.readSuperChunk(1000, -1000))

        val expected = chunks.groupBy { shardOf(it.scX, it.scZ) }
        val view = store.view()
        assertEquals(expected.keys, view.shards.keys)
        assertEquals(chunks.size, view.totalSuperChunks)
        assertEquals(view.shards.values.sumOf { it.fileSize } + Files.size(dir.resolve("palette.vpal")), view.totalFileBytes)
        assertTrue(view.totalLiveBytes in 1..view.totalFileBytes)
        for ((key, list) in expected) {
            val meta = view.shards.getValue(key)
            assertEquals(key, meta.x to meta.z); assertEquals(list.size, meta.count)
            assertEquals(Files.size(shardFile(dir, key)), meta.fileSize)
            val keys = VmapStore(shardFile(dir, key)).read { r ->
                r.readDirectory().filter { it.key.lodLevel == 0 }.map { it.key.scX to it.key.scZ }
            }
            assertEquals(list.map { it.scX to it.scZ }.sortedWith(compareBy({ it.first }, { it.second })), keys)
        }
        // A new handle rebuilds the same summary from disk.
        assertEquals(view.shards.mapValues { it.value.count }, ShardedVmapStore(dir).view().shards.mapValues { it.value.count })
    }

    @Test fun `all shards share one append-only palette and decode with the world palette`() = withMaps { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        val dirt = sc(0, 0, "minecraft:dirt", "minecraft:forest")
        val ice = sc(64, 0, "minecraft:ice", "minecraft:frozen_ocean")
        store.put(dirt); store.put(ice); store.put(sc(-1, -1, "minecraft:dirt"))
        val before = store.view().palette
        val rail = sc(130, 5, "minecraft:rail[shape=east_west]")
        store.put(rail)
        val after = store.view()
        assertTrue(before.blockStates.isPrefixOf(after.palette.blockStates)); assertTrue(before.biomes.isPrefixOf(after.palette.biomes))
        assertEquals(after.palette.blockStates.distinct(), after.palette.blockStates)
        assertEquals(setOf("minecraft:dirt", "minecraft:ice", "minecraft:rail[shape=east_west]"), after.palette.blockStates.toSet())
        for (key in after.shards.keys) VmapStore(shardFile(dir, key)).read { r ->
            val p = r.readPalette()
            assertTrue(p.blockStates.isPrefixOf(after.palette.blockStates) && p.biomes.isPrefixOf(after.palette.biomes), "shard $key")
        }
        // A raw LOD0 frame from one shard decodes with only the world palette.
        val world = Palette().also { p -> after.palette.blockStates.forEach(p.states::id); after.palette.biomes.forEach(p.biomes::id) }
        val sections = VmapStore(shardFile(dir, 1 to 0)).read { r ->
            val e = requireNotNull(r.find(VmapKey(0, 64, 0)))
            Payload.sections(r.readEntry(e.dataOffset, e.compressedSize), world)
        }
        assertEquals(ice.sections.single().states, sections.single().states)
        assertEquals(ice.sections.single().biomes, sections.single().biomes)
        assertChunk(rail, store.readSuperChunk(130, 5))
        // palette.vpal is a standard VMAP with an empty directory; paletteFrame = 8-byte header + the same Zstd frame.
        val vpal = dir.resolve("palette.vpal")
        VmapStore(vpal).read { r -> assertEquals(after.palette, r.readPalette()); assertEquals(emptyList(), r.readDirectory()) }
        val frame = paletteFrameOf(vpal)
        assertContentEquals(frame, after.paletteFrame.copyOfRange(8, after.paletteFrame.size))
        assertEquals(VmapStore(vpal).read { it.readHeader().paletteRawSize }, le(after.paletteFrame).int)
    }

    @Test fun `compacting one shard leaves other shards untouched and pins open snapshots`() = withMaps { maps ->
        val store = ShardedVmapStore(maps.resolve("world"))
        val ice = sc(1, 1, "minecraft:ice"); val sand = sc(-5, 3, "minecraft:sand")
        store.put(sc(1, 1, "minecraft:dirt")); store.put(ice); store.put(sand)
        val before = store.view()
        val a = before.shards.getValue(0 to 0); val b = before.shards.getValue(-1 to 0)
        assertTrue(a.liveBytes < a.fileSize)
        assertEquals(a.etag, store.shardSnapshot(0, 0) { it.etag })
        assertNull(store.shardSnapshot(5, 5) { it.etag })

        store.shardSnapshot(0, 0) { pinned ->
            val bytes = pinned.read(0, pinned.length.toInt())
            store.compactShard(0, 0)
            assertContentEquals(bytes, pinned.read(0, pinned.length.toInt()))
            assertChunk(ice, VmapReader(pinned.length) { off, n -> pinned.read(off, n) }.readSuperChunk(1, 1))
        }
        val after = store.view()
        val compacted = after.shards.getValue(0 to 0)
        assertNotEquals(a.etag, compacted.etag)
        assertTrue(compacted.fileSize < a.fileSize)
        assertEquals(1, compacted.count)
        assertEquals(b, after.shards.getValue(-1 to 0))
        assertEquals(compacted.etag, store.shardSnapshot(0, 0) { it.etag })
        assertEquals(b.etag, store.shardSnapshot(-1, 0) { it.etag })
        assertChunk(ice, store.readSuperChunk(1, 1)); assertChunk(sand, store.readSuperChunk(-5, 3))
    }

    @Test fun `concurrent writers on different shards keep every chunk and a duplicate-free palette`() = withMaps { maps ->
        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir); val threads = 8
        val chunks = (0 until threads).map { t -> List(6) { i -> sc(t * 64 + i, -t * 64 - 1, "minecraft:t${t}_$i", "minecraft:b$t") } }
        val start = CountDownLatch(1)
        Executors.newFixedThreadPool(threads).use { pool ->
            val jobs = chunks.map { list -> pool.submit { check(start.await(10, TimeUnit.SECONDS)); list.forEach { store.put(it) } } }
            start.countDown()
            jobs.forEach { it.get(60, TimeUnit.SECONDS) }
        }
        val view = store.view()
        assertEquals((0 until threads).map { it to -it - 1 }.toSet(), view.shards.keys)
        assertTrue(view.shards.values.all { it.count == 6 })
        assertEquals(threads * 6, view.totalSuperChunks)
        val states = chunks.flatten().map { it.sections.single().states.first() }
        assertEquals(states.toSet(), view.palette.blockStates.toSet()); assertEquals(states.size, view.palette.blockStates.size)
        assertEquals(threads, view.palette.biomes.size)
        for (key in view.shards.keys) VmapStore(shardFile(dir, key)).read { r ->
            assertTrue(r.readPalette().blockStates.isPrefixOf(view.palette.blockStates))
        }
        val reopened = ShardedVmapStore(dir)
        chunks.flatten().forEach { assertChunk(it, store.readSuperChunk(it.scX, it.scZ)); assertChunk(it, reopened.readSuperChunk(it.scX, it.scZ)) }
    }

    @Test fun `legacy single file migrates byte-for-byte and keeps a migrated backup`() = withMaps { maps ->
        val latest = writeLegacy(maps)
        val legacyPath = maps.resolve("world.vmap"); val legacyBytes = Files.readAllBytes(legacyPath)
        val (legacyPalette, frames) = VmapStore(legacyPath).read { r -> r.readPalette() to r.readDirectory().associate { it.key to (it to r.stored(it)) } }
        val legacyPaletteFrame = paletteFrameOf(legacyPath)

        val dir = maps.resolve("world"); val store = ShardedVmapStore(dir)
        assertEquals(setOf("world", "world.vmap.migrated"), names(maps))
        assertContentEquals(legacyBytes, Files.readAllBytes(maps.resolve("world.vmap.migrated")))
        latest.forEach { assertChunk(it, store.readSuperChunk(it.scX, it.scZ)) }
        val view = store.view()
        assertEquals(legacyPalette, view.palette)
        assertEquals(latest.size, view.totalSuperChunks)
        assertEquals(latest.groupingBy { shardOf(it.scX, it.scZ) }.eachCount(), view.shards.mapValues { it.value.count })
        assertEquals(view.shards.keys.map { "s.${it.first}.${it.second}.vmap" }.toSet() + "palette.vpal", names(dir))

        // Zero recompression: every frame keeps its compressed bytes, sizes, CRC32 and updatedAtSec.
        var copied = 0
        for (key in view.shards.keys) VmapStore(shardFile(dir, key)).read { r ->
            assertEquals(legacyPalette, r.readPalette())
            assertContentEquals(legacyPaletteFrame, paletteFrameOf(shardFile(dir, key)))
            for (e in r.readDirectory()) {
                val (old, bytes) = frames.getValue(e.key)
                assertEquals(key, shardOf(e.key.scX, e.key.scZ))
                assertContentEquals(bytes, r.stored(e)); assertEquals(old.copy(dataOffset = e.dataOffset), e)
                copied++
            }
        }
        assertEquals(frames.size, copied)
        assertEquals(setOf(100L, 200L, 300L), frames.values.map { it.first.updatedAtSec }.toSet())
        val vpal = dir.resolve("palette.vpal")
        assertContentEquals(legacyPaletteFrame, paletteFrameOf(vpal))
        VmapStore(vpal).read { r -> assertEquals(emptyList(), r.readDirectory()); assertEquals(legacyPalette, r.readPalette()) }

        // New writes after migration extend the migrated palette without renumbering.
        val sand = sc(-65, 1000, "minecraft:sand"); store.put(sand)
        assertTrue(legacyPalette.blockStates.isPrefixOf(store.view().palette.blockStates))
        assertChunk(sand, store.readSuperChunk(-65, 1000))
    }

    @Test fun `migration is idempotent and never touches a legacy file beside an existing world directory`() = withMaps { maps ->
        val latest = writeLegacy(maps)
        val dir = maps.resolve("world")
        ShardedVmapStore(dir)
        val shards = tree(dir); val backup = Files.readAllBytes(maps.resolve("world.vmap.migrated"))
        prepareShardDirectory(dir, Dimension.OVERWORLD)
        val again = ShardedVmapStore(dir)
        assertEquals(shards, tree(dir))
        // An old file copied back is ignored, not re-imported or overwritten.
        Files.write(maps.resolve("world.vmap"), backup)
        prepareShardDirectory(dir, Dimension.OVERWORLD); ShardedVmapStore(dir)
        assertEquals(shards, tree(dir))
        assertEquals(setOf("world", "world.vmap", "world.vmap.migrated"), names(maps))
        assertContentEquals(backup, Files.readAllBytes(maps.resolve("world.vmap")))
        assertContentEquals(backup, Files.readAllBytes(maps.resolve("world.vmap.migrated")))
        latest.forEach { assertChunk(it, again.readSuperChunk(it.scX, it.scZ)) }
    }

    @Test fun `concurrent openers migrate exactly once`() = withMaps { maps ->
        val latest = writeLegacy(maps); val dir = maps.resolve("world")
        Executors.newFixedThreadPool(4).use { pool ->
            List(4) { pool.submit<ShardedVmapStore> { ShardedVmapStore(dir) } }.map { it.get(60, TimeUnit.SECONDS) }
        }.forEach { store -> latest.forEach { assertChunk(it, store.readSuperChunk(it.scX, it.scZ)) } }
        assertEquals(setOf("world", "world.vmap.migrated"), names(maps))
    }

    private class Crash : RuntimeException()

    @Test fun `a crash after staging or after the backup rename resumes without data loss`() {
        for (step in listOf("staged", "backedUp")) withMaps { maps ->
            val latest = writeLegacy(maps); val dir = maps.resolve("world")
            val original = Files.readAllBytes(maps.resolve("world.vmap"))
            assertFailsWith<Crash> { prepareShardDirectory(dir, Dimension.OVERWORLD) { if (it == step) throw Crash() } }
            assertFalse(Files.exists(dir))
            val source = if (step == "staged") "world.vmap" else "world.vmap.migrated"
            assertEquals(setOf(".world.migrating", source), names(maps), step)
            assertContentEquals(original, Files.readAllBytes(maps.resolve(source)))

            val store = ShardedVmapStore(dir)
            assertEquals(setOf("world", "world.vmap.migrated"), names(maps), step)
            assertFalse(".migration-complete" in names(dir))
            assertContentEquals(original, Files.readAllBytes(maps.resolve("world.vmap.migrated")))
            latest.forEach { assertChunk(it, store.readSuperChunk(it.scX, it.scZ)) }
        }
    }

    @Test fun `an unfinished staging directory is rebuilt but foreign files in it are never deleted`() = withMaps { maps ->
        val latest = writeLegacy(maps); val dir = maps.resolve("world"); val staging = maps.resolve(".world.migrating")
        Files.createDirectories(staging); Files.write(staging.resolve("s.0.0.vmap"), byteArrayOf(1, 2, 3))
        val store = ShardedVmapStore(dir)
        latest.forEach { assertChunk(it, store.readSuperChunk(it.scX, it.scZ)) }
        assertEquals(setOf("world", "world.vmap.migrated"), names(maps))

        withMaps { other ->
            writeLegacy(other); val stale = other.resolve(".world.migrating")
            Files.createDirectories(stale); Files.writeString(stale.resolve("notes.txt"), "keep")
            assertFailsWith<IllegalStateException> { prepareShardDirectory(other.resolve("world"), Dimension.OVERWORLD) }
            assertEquals("keep", Files.readString(stale.resolve("notes.txt")))
            assertEquals(setOf(".world.migrating", "world.vmap"), names(other))
        }
    }

    @Test fun `a symlinked or non-directory staging path is refused and nothing behind it is read, written or deleted`() = withMaps { maps ->
        writeLegacy(maps); val dir = maps.resolve("world"); val staging = maps.resolve(".world.migrating")
        val outside = Files.createDirectories(maps.resolve("outside"))
        Files.write(outside.resolve("s.0.0.vmap"), byteArrayOf(9, 9)); Files.writeString(outside.resolve(".migration-complete"), "x")
        try { Files.createSymbolicLink(staging, outside) } catch (e: IOException) { return@withMaps } catch (e: UnsupportedOperationException) { return@withMaps }
        val before = tree(outside)
        assertFailsWith<IllegalStateException> { prepareShardDirectory(dir, Dimension.OVERWORLD) }
        assertTrue(Files.isSymbolicLink(staging)); assertEquals(before, tree(outside)); assertFalse(Files.exists(dir))
        assertTrue(Files.exists(maps.resolve("world.vmap"))); assertFalse(Files.exists(maps.resolve("world.vmap.migrated")))

        Files.delete(staging); Files.writeString(staging, "a file, not a directory")
        assertFailsWith<IllegalStateException> { prepareShardDirectory(dir, Dimension.OVERWORLD) }
        assertEquals("a file, not a directory", Files.readString(staging)); assertTrue(Files.exists(maps.resolve("world.vmap")))
    }

    @Test fun `an existing world directory keeps a foreign stamp but drops the stamp of its own finished migration`() = withMaps { maps ->
        val dir = Files.createDirectories(maps.resolve("world")); val stamp = dir.resolve(".migration-complete")
        Files.writeString(stamp, "foreign")
        prepareShardDirectory(dir, Dimension.OVERWORLD)
        assertEquals("foreign", Files.readString(stamp))
        Files.writeString(maps.resolve("world.vmap.migrated"), "some other backup")
        prepareShardDirectory(dir, Dimension.OVERWORLD)
        assertEquals("foreign", Files.readString(stamp))

        withMaps { other -> // crash between publishing the directory and removing its stamp
            val latest = writeLegacy(other); val world = other.resolve("world")
            assertFailsWith<Crash> { prepareShardDirectory(world, Dimension.OVERWORLD) { if (it == "backedUp") throw Crash() } }
            Files.move(other.resolve(".world.migrating"), world)
            assertTrue(Files.exists(world.resolve(".migration-complete")))
            prepareShardDirectory(world, Dimension.OVERWORLD)
            assertFalse(Files.exists(world.resolve(".migration-complete")))
            val store = ShardedVmapStore(world)
            latest.forEach { assertChunk(it, store.readSuperChunk(it.scX, it.scZ)) }
        }
    }

    @Test fun `syncVmapDirectory forces an existing directory and reports real IO errors`() = withMaps { maps ->
        syncVmapDirectory(maps)
        assertFailsWith<IOException> { syncVmapDirectory(maps.resolve("missing")) }
    }

    @Test fun `corrupt, wrong-dimension or conflicting sources fail without publishing or losing anything`() {
        withMaps { maps -> // CRC failure in a frame
            writeLegacy(maps); val legacy = maps.resolve("world.vmap")
            val e = VmapStore(legacy).read { it.readDirectory()[3] }
            val bad = Files.readAllBytes(legacy).also { it[e.dataOffset.toInt()]++ }; Files.write(legacy, bad)
            assertContains(assertFailsWith<IllegalArgumentException> { prepareShardDirectory(maps.resolve("world"), Dimension.OVERWORLD) }.message!!, "CRC32")
            assertEquals(setOf("world.vmap"), names(maps)); assertContentEquals(bad, Files.readAllBytes(legacy))
        }
        withMaps { maps -> // wrong dimension
            val latest = writeLegacy(maps, Dimension.NETHER)
            assertFailsWith<IllegalArgumentException> { prepareShardDirectory(maps.resolve("world"), Dimension.OVERWORLD) }
            assertEquals(setOf("world.vmap"), names(maps))
            val store = ShardedVmapStore(maps.resolve("world"), Dimension.NETHER)
            assertEquals(Dimension.NETHER, store.dimension)
            assertEquals(latest.size, store.view().totalSuperChunks)
        }
        withMaps { maps -> // an existing backup is never overwritten
            writeLegacy(maps); Files.writeString(maps.resolve("world.vmap.migrated"), "older backup")
            assertFailsWith<IllegalStateException> { prepareShardDirectory(maps.resolve("world"), Dimension.OVERWORLD) }
            assertEquals(setOf("world.vmap", "world.vmap.migrated"), names(maps))
            assertEquals("older backup", Files.readString(maps.resolve("world.vmap.migrated")))
        }
        withMaps { maps -> // no legacy: just an empty world directory, even when only a backup remains
            Files.writeString(maps.resolve("world.vmap.migrated"), "old")
            val store = ShardedVmapStore(maps.resolve("world"))
            assertTrue(Files.isDirectory(maps.resolve("world"))); assertEquals(emptyMap(), store.view().shards)
            assertEquals("old", Files.readString(maps.resolve("world.vmap.migrated")))
        }
    }

    @Test fun `empty legacy migrates to a palette-only world`() = withMaps { maps ->
        VmapStore(maps.resolve("world.vmap")).putAll(emptyList(), 1)
        val store = ShardedVmapStore(maps.resolve("world"))
        assertEquals(setOf("palette.vpal"), names(maps.resolve("world")))
        assertEquals(0, store.view().totalSuperChunks)
        val c = sc(-1, 64, "minecraft:snow"); store.put(c); assertChunk(c, store.readSuperChunk(-1, 64))
    }

    /** One reusable legal superchunk: its five stored Zstd frames, entries and palette frame. */
    private class Template(val chunk: SuperChunkData, val header: VmapHeader, val entries: List<VmapEntry>, val frames: List<ByteArray>, val palette: ByteArray)

    /** Grows a seeded random (incompressible LOD0) superchunk until its five stored frames total at least [bytes]. */
    private fun highEntropyTemplate(work: Path, bytes: Long): Template {
        val rnd = java.util.Random(20260101)
        val states = List(127) { "minecraft:r$it" }; val biomes = List(8) { "minecraft:b$it" }
        val lods = sc(0, 0, "minecraft:r0", "minecraft:b0").lods
        var k = 1
        while (true) {
            val sections = List(k) { i ->
                SurfaceSection(i % 4, (i / 4) % 4, i / 16 - 8, IntArray(4096) { it }, List(4096) { states[rnd.nextInt(127)] },
                    ByteArray(4096).also(rnd::nextBytes), List(64) { biomes[rnd.nextInt(8)] })
            }
            val chunk = SuperChunkData(0, 0, sections, lods)
            val file = work.resolve("template-$k.vmap")
            VmapStore(file).putAll(listOf(chunk), 42)
            val (h, entries, frames) = VmapStore(file).read { r -> val d = r.readDirectory(); Triple(r.readHeader(), d, d.map { r.stored(it) }) }
            val total = frames.sumOf { it.size.toLong() }
            val palette = paletteFrameOf(file); Files.delete(file)
            if (total >= bytes) return Template(chunk, h, entries, frames, palette)
            k = maxOf(k + 1, (k * bytes / total).toInt())
        }
    }

    /** Streams a valid legacy VMAP (header, adjacent frames per superchunk, palette, sorted index) reusing the template's bytes. */
    private fun writeLegacyFromTemplate(path: Path, tpl: Template, coords: List<Pair<Int, Int>>) {
        val sorted = coords.sortedWith(compareBy({ it.first }, { it.second })); val n = sorted.size
        val entries = arrayOfNulls<VmapEntry>(5 * n)
        FileChannel.open(path, CREATE_NEW, WRITE).use { out ->
            out.position(VMAP_HEADER_SIZE.toLong())
            sorted.forEachIndexed { i, (x, z) ->
                for (lod in 0..4) {
                    entries[lod * n + i] = tpl.entries[lod].copy(key = VmapKey(lod, x, z), dataOffset = out.position())
                    out.append(tpl.frames[lod])
                }
            }
            val paletteOffset = out.position(); out.append(tpl.palette)
            val index = le(ByteArray(entries.size * VMAP_ENTRY_SIZE)); entries.forEach { it!!.write(index) }
            val indexOffset = out.position(); out.append(index.array())
            out.position(0)
            out.append(VmapHeader(tpl.header.dimension, paletteOffset, tpl.palette.size, indexOffset, entries.size,
                tpl.header.paletteRawSize, tpl.header.paletteCrc32, crc(index.array()), 0).encode())
            out.force(true)
        }
    }

    /**
     * Benchmark-style scenario: 4,096 superchunks over 16 shards; prints prepare/open/read timings for the report.
     * Set YUIATLAS_MIGRATION_BENCH_LARGE=1 locally for a 200-350 MiB legacy file (one incompressible legal template
     * superchunk's frames are written 4,096 times; no large object heap). Prepare time includes verification and backup.
     */
    @Test fun `migration benchmark over sixteen shards`() = withMaps { maps ->
        val coords = (-128 until 128 step 4).flatMap { x -> (-128 until 128 step 4).map { z -> x to z } }
        val large = System.getenv("YUIATLAS_MIGRATION_BENCH_LARGE") == "1"
        val legacy = maps.resolve("world.vmap"); val dir = maps.resolve("world")
        var t = System.nanoTime()
        val tpl = if (large) highEntropyTemplate(maps, (256L shl 20) / coords.size) else null
        fun make(x: Int, z: Int) = if (tpl != null) SuperChunkData(x, z, tpl.chunk.sections, tpl.chunk.lods)
            else sc(x, z, "minecraft:s${(x + z) and 15}", "minecraft:b${x and 7}")
        if (tpl != null) writeLegacyFromTemplate(legacy, tpl, coords)
        else VmapStore(legacy).putAll(coords.asSequence().map { (x, z) -> make(x, z) }.asIterable(), 42)
        val build = System.nanoTime() - t; val size = Files.size(legacy)
        if (large) assertTrue(size in (200L shl 20)..(350L shl 20), "large legacy is $size bytes")
        t = System.nanoTime(); prepareShardDirectory(dir, Dimension.OVERWORLD)
        val prepare = System.nanoTime() - t
        t = System.nanoTime(); val store = ShardedVmapStore(dir); val view = store.view()
        val open = System.nanoTime() - t
        assertEquals(16, view.shards.size); assertEquals(coords.size, view.totalSuperChunks)
        assertTrue(view.shards.values.all { it.count == 256 })
        val sample = coords.shuffled(java.util.Random(7)).take(256)
        t = System.nanoTime(); sample.forEach { (x, z) -> assertChunk(make(x, z), store.readSuperChunk(x, z)) }
        val reads = System.nanoTime() - t
        assertEquals(size, Files.size(maps.resolve("world.vmap.migrated")))
        println("[bench] ${if (large) "LARGE " else ""}legacy ${coords.size} superchunks, $size bytes (${"%.2f".format(size / 1048576.0)} MiB), " +
            "shards ${view.totalFileBytes} bytes: build ${build / 1_000_000} ms, " +
            "prepare ${prepare / 1_000_000} ms, open+view ${open / 1_000_000} ms, 256 random reads ${reads / 1_000_000} ms")
    }
}
