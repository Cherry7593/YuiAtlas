package org.tsl.yuiatlas.plugin

import org.bukkit.ChunkSnapshot
import org.bukkit.World
import org.bukkit.block.Biome
import org.bukkit.block.data.BlockData
import org.bukkit.plugin.Plugin
import org.tsl.yuiatlas.core.extract.BlockStates
import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.ChunkSection
import org.tsl.yuiatlas.core.extract.NibbleArray
import org.tsl.yuiatlas.core.extract.PackedIndices
import org.tsl.yuiatlas.core.model.BlockStateId
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadFactory
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Live chunk capture for the map pipeline.
 *
 * Folia-safe: the snapshot is taken on the region thread that owns the chunk (via the region
 * scheduler, which is the main thread on Paper); only already-loaded chunks are captured, so the map
 * never forces chunk loads or generation. Converting the immutable snapshot into [ChunkData] runs on
 * a private background pool. Unloaded chunks resolve to `null` so the caller can read region files.
 *
 * Threading contract: the region thread only takes the snapshot; every result future is completed on
 * the conversion pool (never inline on a region thread). After [close] every pending and future capture
 * fails with [CaptureClosedException]; nothing is converted inline as a fallback.
 *
 * The 3-argument [org.bukkit.Chunk.getChunkSnapshot] delegates to the 4-argument overload with
 * `includeLightData = true`, which the light arrays below rely on. [ChunkSnapshot.isSectionEmpty] takes
 * a 0-based index relative to the lowest section (CraftChunkSnapshot reads `empty[index]`), while
 * block/biome/light getters take absolute Y.
 */
class ChunkSnapshotAdapter(
    private val plugin: Plugin,
    threads: Int,
    /** Map id -> currently loaded Bukkit world, or `null` when unknown / unloaded. */
    private val resolveWorld: (String) -> World?,
    private val timeoutSeconds: Long = 30,
) : AutoCloseable {
    private val executor: ExecutorService = Executors.newFixedThreadPool(threads.coerceIn(1, 8), daemonFactory("YuiAtlas-Snapshot"))

    @Volatile
    private var closed = false

    private val pending: MutableSet<CompletableFuture<ChunkData?>> = ConcurrentHashMap.newKeySet()

    fun capture(worldId: String, chunkX: Int, chunkZ: Int): CompletableFuture<ChunkData?> {
        if (closed) return CompletableFuture.failedFuture(CaptureClosedException())
        if (!plugin.isEnabled) return CompletableFuture.failedFuture(CaptureClosedException())
        val world = resolveWorld(worldId) ?: return CompletableFuture.completedFuture(null)
        val result = CompletableFuture<ChunkData?>()
        val snapshot = CompletableFuture<(() -> ChunkData)?>()
        pending += result
        result.whenComplete { _, _ ->
            snapshot.cancel(false) // unlink the JVM-wide orTimeout task even if the region never ticks again
            pending.remove(result)
        }
        if (closed) {
            result.completeExceptionally(CaptureClosedException())
            return result
        }
        try {
            plugin.server.regionScheduler.execute(plugin, world, chunkX, chunkZ) {
                try {
                    if (snapshot.isDone) return@execute // do not capture the adapter in a stalled region task
                    if (!world.isChunkLoaded(chunkX, chunkZ)) snapshot.complete(null)
                    else {
                        val snap = world.getChunkAt(chunkX, chunkZ).getChunkSnapshot(false, true, false)
                        val minY = world.minHeight; val maxY = world.maxHeight; val sky = world.hasSkyLight()
                        snapshot.complete { SnapshotConverter.convert(snap, minY, maxY, sky) }
                    }
                } catch (t: Throwable) {
                    snapshot.completeExceptionally(t)
                }
            }
        } catch (e: Throwable) {
            // Scheduler failure is not evidence that disk is up to date.
            result.completeExceptionally(e)
            return result
        }
        // This callback runs on whichever thread completed the snapshot (region thread, timeout thread);
        // it only hands off to the conversion pool and never converts inline.
        snapshot.orTimeout(timeoutSeconds, TimeUnit.SECONDS).whenComplete { convert, error ->
            dispatch(result) {
                if (error != null) result.completeExceptionally(error) else result.complete(convert?.invoke())
            }
        }
        return result
    }

    /** Runs [action] on the conversion pool; once closed the future fails instead of running inline. */
    private fun dispatch(result: CompletableFuture<ChunkData?>, action: () -> Unit) {
        if (closed) {
            result.completeExceptionally(CaptureClosedException())
            return
        }
        try {
            executor.execute {
                try {
                    if (!result.isDone) action()
                } catch (t: Throwable) {
                    result.completeExceptionally(t)
                }
            }
        } catch (e: RejectedExecutionException) {
            result.completeExceptionally(CaptureClosedException())
        }
    }

    /**
     * Idempotent. Fails every pending capture (and its snapshot, which cancels its JVM-wide timeout task)
     * immediately, then stops the conversion pool.
     */
    override fun close() {
        closed = true
        for (f in pending.toTypedArray()) f.completeExceptionally(CaptureClosedException())
        executor.shutdown()
        var interrupted = false
        try {
            if (executor.awaitTermination(10, TimeUnit.SECONDS)) return
        } catch (_: InterruptedException) {
            interrupted = true
        }
        executor.shutdownNow()
        try {
            executor.awaitTermination(2, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            interrupted = true
        } finally {
            if (interrupted) Thread.currentThread().interrupt()
        }
    }

    companion object {
        fun daemonFactory(prefix: String): ThreadFactory {
            val n = AtomicInteger()
            return ThreadFactory { r -> Thread(r, "$prefix-${n.incrementAndGet()}").apply { isDaemon = true } }
        }
    }
}

/** Thrown into capture futures once the adapter (and therefore its generation) is closed. */
class CaptureClosedException : IllegalStateException("chunk capture closed")

/** Pure snapshot -> [ChunkData] conversion; safe on any thread (snapshots are immutable). */
internal object SnapshotConverter {
    private const val FULL_STATUS = "minecraft:full"

    fun convert(snap: ChunkSnapshot, minY: Int, maxY: Int, hasSkyLight: Boolean): ChunkData {
        val states = HashMap<BlockData, String>()
        val biomes = HashMap<Biome, String>()
        val minSection = minY shr 4
        val maxSection = (maxY - 1) shr 4
        val sections = ArrayList<ChunkSection>(maxSection - minSection + 1)
        val values = IntArray(ChunkSection.BLOCKS)
        val biomeValues = IntArray(ChunkSection.BIOMES)
        val local = LinkedHashMap<String, Int>()
        val biomeLocal = LinkedHashMap<String, Int>()
        for (sy in minSection..maxSection) {
            if (Thread.currentThread().isInterrupted) throw CaptureClosedException()
            val baseY = sy shl 4
            val palette: List<String>
            val indices: PackedIndices?
            if (snap.isSectionEmpty(sy - minSection)) {
                palette = AIR_ONLY
                indices = null
            } else {
                local.clear()
                for (ly in 0 until 16) for (lz in 0 until 16) for (lx in 0 until 16) {
                    val data = snap.getBlockData(lx, baseY + ly, lz)
                    val state = states.getOrPut(data) { BlockStateId.parse(data.asString).canonical }
                    values[ChunkSection.blockIndex(lx, ly, lz)] = local.getOrPut(state) { local.size }
                }
                palette = local.keys.toList()
                indices = packed(values, palette.size, ChunkSection.BLOCKS, 4)
            }

            biomeLocal.clear()
            for (cy in 0 until 4) for (cz in 0 until 4) for (cx in 0 until 4) {
                val biome = snap.getBiome(cx shl 2, baseY + (cy shl 2), cz shl 2)
                val key = biomes.getOrPut(biome) { biomeKey(biome) }
                biomeValues[(cy * 4 + cz) * 4 + cx] = biomeLocal.getOrPut(key) { biomeLocal.size }
            }
            val biomePalette = biomeLocal.keys.toList()

            sections += ChunkSection(
                y = sy,
                palette = palette,
                blockIndices = indices,
                biomePalette = biomePalette,
                biomeIndices = packed(biomeValues, biomePalette.size, ChunkSection.BIOMES, 1),
                blockLight = light(baseY) { x, y, z -> snap.getBlockEmittedLight(x, y, z) },
                skyLight = if (hasSkyLight) light(baseY) { x, y, z -> snap.getBlockSkyLight(x, y, z) } else null,
            )
        }
        return ChunkData(snap.x, snap.z, sections, 0, FULL_STATUS)
    }

    private val AIR_ONLY = listOf(BlockStates.AIR)

    private fun biomeKey(biome: Biome): String =
        try {
            biome.key.asString()
        } catch (e: Exception) {
            BlockStates.DEFAULT_BIOME
        }

    private fun packed(values: IntArray, paletteSize: Int, size: Int, minBits: Int): PackedIndices? {
        if (paletteSize <= 1) return null
        val bits = PackedIndices.bitsFor(paletteSize, minBits)
        val src = if (values.size == size) values else values.copyOf(size)
        return PackedIndices.of(size, paletteSize, minBits, PackedIndices.pack(src, bits))
    }

    private val CONSTANT_LIGHT = Array(16) { NibbleArray.constant(it) }

    /** Preserve recorded zero light (not absent). Only allocate packed bytes at the first non-uniform pair. */
    internal inline fun light(baseY: Int, get: (Int, Int, Int) -> Int): NibbleArray {
        var raw: ByteArray? = null
        var uniform = 0
        var i = 0
        for (ly in 0 until 16) for (lz in 0 until 16) for (lx in 0 until 16 step 2) {
            val lo = get(lx, baseY + ly, lz) and 15
            val hi = get(lx + 1, baseY + ly, lz) and 15
            if (i == 0) uniform = lo
            if (raw == null && (lo != uniform || hi != uniform)) {
                raw = ByteArray(NibbleArray.BYTES)
                if (uniform != 0) raw.fill((uniform * 0x11).toByte(), 0, i)
            }
            if (raw != null) raw[i] = (lo or (hi shl 4)).toByte()
            i++
        }
        return if (raw == null) CONSTANT_LIGHT[uniform] else checkNotNull(NibbleArray.of(raw))
    }
}
