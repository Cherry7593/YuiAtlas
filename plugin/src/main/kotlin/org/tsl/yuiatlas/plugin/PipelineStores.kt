package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VMAP_HEADER_SIZE
import org.tsl.yuiatlas.core.vmap.VmapWriteResult
import org.tsl.yuiatlas.core.vmap.WorldView
import java.nio.file.NoSuchFileException
import java.time.Instant
import java.util.concurrent.CancellationException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read

internal fun compactionOrder(view: WorldView, shards: List<Pair<Int, Int>>) =
    shards.sortedByDescending { view.shards[it]?.deadBytes ?: 0L }

/** One close barrier for the generation; compaction state and byte statistics belong to each world. */
internal class PipelineStores(
    private val closing: AtomicBoolean,
    compactRatio: Double,
    private val compactCooldownMillis: Long,
    private val warn: (String) -> Unit,
    private val notifyUpdated: (String, Collection<Pair<Int, Int>>) -> Unit,
) {
    private val wasteThreshold: Double? = when {
        compactRatio.isNaN() || compactRatio <= 0.0 || compactRatio == 1.0 -> null
        compactRatio < 1.0 -> compactRatio
        else -> 1.0 - 1.0 / compactRatio
    }
    private val gate = ReentrantReadWriteLock()
    private val transactions = ConcurrentHashMap<Thread, String>()

    /** Called after setting [closing]. Never hand the files to a new generation mid-transaction. */
    fun awaitIdle() {
        val exclusive = gate.writeLock()
        val start = System.nanoTime()
        var interrupted = false
        while (true) {
            try {
                if (exclusive.tryLock(15, TimeUnit.SECONDS)) break
            } catch (_: InterruptedException) {
                interrupted = true // never abandon the barrier, even on repeated interrupts
            }
            val elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
            runCatching { warn("YuiAtlas map: waiting ${elapsed}ms for store writes: ${transactions.values.joinToString()}") }
        }
        exclusive.unlock()
        if (interrupted) Thread.currentThread().interrupt()
    }

    private inline fun <T> transaction(stage: String, block: () -> T): T? = gate.read {
        if (closing.get()) return@read null
        val thread = Thread.currentThread()
        transactions[thread] = stage
        try {
            block()
        } finally {
            transactions.remove(thread)
        }
    }

    inner class World(world: AtlasWorld) {
        private val id = world.id
        private val store = world.store
        private val compacting = AtomicBoolean()
        private val shardCompactAt = ConcurrentHashMap<Pair<Int, Int>, Long>()
        private val compactions = AtomicLong()
        val isCompacting get() = compacting.get()
        val compactionCount get() = compactions.get()
        @Volatile var lastCompactAt: Long? = null
            private set
        @Volatile var storeBytes: Long? = null
            private set
        @Volatile var storeLiveBytes: Long? = null
            private set

        /**
         * Null on failure or close. An earlier shard or palette can still have been published: request an
         * etag diff without claiming any of the batch's coordinates, leaving retry decisions to the caller.
         */
        fun write(data: List<SuperChunkData>, source: String, sourceStates: Set<String> = emptySet()): VmapWriteResult? {
            val sharded = store as? ShardedVmapStore
            val before = sharded?.view()?.etag
            val result = transaction("$source $id (${data.size} superchunks)") {
                try {
                    val now = Instant.now().epochSecond
                    if (sharded == null) store.putAllChanges(data, now, sourceStates)
                    else sharded.putAllChanges(data, now, sourceStates) {
                        if (closing.get()) throw CancellationException("pipeline closing between commits")
                    }
                } catch (e: Exception) {
                    warn("YuiAtlas map: $source write of ${data.size} superchunks to $id failed: ${pipelineRootMessage(e)}")
                    null
                }
            }
            if (result == null && sharded != null && sharded.view().etag != before) notifyUpdated(id, emptyList())
            return result
        }

        /** Live writes check only touched shards. A completed scan checks all shards and bypasses cooldown. */
        fun autoCompact(liveChanges: Set<Pair<Int, Int>>? = null) {
            val threshold = wasteThreshold ?: return
            if (closing.get()) return
            try {
                if (store is ShardedVmapStore) {
                    val dirty = liveChanges?.mapTo(HashSet()) { (x, z) ->
                        ShardedVmapStore.shardOf(x) to ShardedVmapStore.shardOf(z)
                    }
                    compactEligible(store, threshold, dirty)
                } else {
                    if (liveChanges != null && !cooledDown(lastCompactAt)) return
                    val (file, live) = measureLegacy() ?: return
                    if (file > 0 && (file - live).toDouble() / file > threshold) compactNow()
                }
            } catch (_: NoSuchFileException) {
                return
            } catch (e: Exception) {
                warn("YuiAtlas map: size check of $id failed: ${pipelineRootMessage(e)}")
            }
        }

        private fun cooledDown(last: Long?): Boolean =
            compactCooldownMillis <= 0 || last == null || System.currentTimeMillis() - last >= compactCooldownMillis

        private fun measure(sharded: ShardedVmapStore): WorldView = sharded.view().also { v ->
            storeBytes = v.totalFileBytes
            storeLiveBytes = v.totalLiveBytes
        }

        /** Single-file store: (file bytes, live bytes), or null when the store does not exist yet. */
        private fun measureLegacy(): Pair<Long, Long>? = try {
            store.read { r ->
                val h = r.readHeader()
                val index = h.indexCount.toLong() * VMAP_ENTRY_SIZE
                val file = h.indexOffset + index
                val live = VMAP_HEADER_SIZE + h.paletteSize.toLong() + index + r.readDirectory().sumOf { it.compressedSize.toLong() }
                file to live
            }.also { (file, live) -> storeBytes = file; storeLiveBytes = live }
        } catch (_: NoSuchFileException) {
            null
        }

        /** Manual requests bypass cooldown; with auto compaction disabled any shard garbage qualifies. */
        fun compactNow(): Boolean {
            if (closing.get()) return false
            if (store is ShardedVmapStore) return compactEligible(store, wasteThreshold ?: 0.0, null)
            if (!compacting.compareAndSet(false, true)) return false
            try {
                if (measureLegacy() == null) return false
                transaction("compact $id") { store.compact() } ?: return false
                compactions.incrementAndGet()
                lastCompactAt = System.currentTimeMillis()
                measureLegacy()
                notifyUpdated(id, emptyList())
                return true
            } catch (e: Exception) {
                warn("YuiAtlas map: compaction of $id failed: ${pipelineRootMessage(e)}")
                return false
            } finally {
                compacting.set(false)
            }
        }

        /** Each shard takes only its own lock. Other shards remain writable; one notification covers all. */
        private fun compactEligible(sharded: ShardedVmapStore, threshold: Double, dirty: Set<Pair<Int, Int>>?): Boolean {
            val view = measure(sharded)
            val due = (dirty ?: view.shards.keys).filter { k ->
                val m = view.shards[k] ?: return@filter false
                m.fileSize > 0 && m.deadBytes.toDouble() / m.fileSize > threshold &&
                    (dirty == null || cooledDown(shardCompactAt[k]))
            }
            if (due.isEmpty() || closing.get() || !compacting.compareAndSet(false, true)) return false
            var done = 0
            try {
                for (key in compactionOrder(sharded.view(), due)) {
                    val (sx, sz) = key
                    try {
                        if (transaction("compact $id ($sx,$sz)") { sharded.compactShard(sx, sz) } ?: break) {
                            shardCompactAt[key] = System.currentTimeMillis()
                            done++
                        }
                    } catch (e: Exception) {
                        warn("YuiAtlas map: compaction of $id shard ($sx,$sz) failed: ${pipelineRootMessage(e)}")
                    }
                }
                if (done == 0) return false
                compactions.addAndGet(done.toLong())
                lastCompactAt = System.currentTimeMillis()
                measure(sharded)
                notifyUpdated(id, emptyList())
                return true
            } finally {
                compacting.set(false)
            }
        }
    }
}
