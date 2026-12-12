package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VMAP_HEADER_SIZE
import org.tsl.yuiatlas.core.vmap.VmapWriteResult
import org.tsl.yuiatlas.core.vmap.WorldView
import java.nio.file.NoSuchFileException
import java.util.concurrent.Callable
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ThreadFactory
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.withLock

internal fun compactionOrder(view: WorldView, shards: List<Pair<Int, Int>>) =
    shards.sortedByDescending { view.shards[it]?.deadBytes ?: 0L }

/**
 * Background map pipeline: full `.mca` scans, the live dirty-superchunk queue, periodic flushes into each
 * world's [AtlasWorld.store], automatic compaction and shutdown. Pure JVM, no Bukkit types; it never
 * touches a region thread itself.
 *
 * Live updates: [dirty] marks a superchunk; every [flushSeconds] the queued superchunks are rendered from
 * the 6×6 chunk ring (4×4 + 1-chunk halo). Each ring chunk is requested through [capture] with absolute
 * chunk coordinates; the Paper layer snapshots loaded chunks on their owning region thread and completes
 * the future with a converted [ChunkData] (conversion off the region thread), or `null` when the chunk is
 * not loaded. Only `null` permits disk fallback. Failed or timed-out captures defer all dependent keys.
 *
 * Damaged input never replaces a good render: a live superchunk whose `.mca` fallback hits an unreadable
 * chunk (corrupt entry, truncated region; slot corrections do not count) is not written, and a scan skips
 * unreadable regions and withholds superchunks touching unreadable chunks (see [WorldRegionScanner]).
 * Keys whose live render or store write failed are re-queued only after the current flush, so each flush
 * tries a key at most once and the next flush retries it.
 *
 * Memory: live flushes drain and render only [liveBatch] superchunks at a time (captures and chunk data are
 * released after each write); a scan keeps at most two regions in flight and accumulates finished regions
 * (up to 64 superchunks each) into one batch, committed with one `putAll` and one `updated` callback once
 * [scanBatchRegions] regions are pending or [scanBatchMillis] have passed since the last commit (and at the
 * end of the scan). Automatic compaction is skipped while a world is scanning and runs at most once when the scan ends.
 *
 * Shutdown never starts new IO: the running write transaction finishes (threads are never interrupted),
 * unstarted dirty marks are dropped with a warning and picked up by the next scan. Every store transaction
 * (`putAll`, shard / legacy compaction) runs under the shared side of [storeGate] and re-checks [closing] there;
 * [close] sets [closing] and then waits for the exclusive side, so after [close] returns no write is running and
 * none can start, and the next generation may open the same files.
 *
 * Callbacks ([capture], [updated], [warn]) are invoked from pipeline threads, never from a region thread.
 *
 * @param threads worker threads for extraction (scan regions and live superchunks).
 * @param compactRatio automatic compaction trigger, as the wasted share of the `.vmap` file: values in
 *   (0, 1) are the wasted fraction (0.35 = compact once more than 35% of the file is garbage, no minimum size); values above 1 are a
 *   file-to-live size factor (2.0 = same as 0.5). `<= 0` or exactly 1 disables automatic compaction.
 */
class MapPipeline(
    worlds: Map<String, AtlasWorld>,
    private val threads: Int,
    private val flushSeconds: Long,
    compactRatio: Double,
    private val capture: (String, Int, Int) -> CompletableFuture<ChunkData?>,
    private val updated: (String, List<Pair<Int, Int>>) -> Unit,
    private val warn: (String) -> Unit,
    private val captureTimeoutMillis: Long = 10_000,
    private val closeCaptureTimeoutMillis: Long = 2_000,
    private val maxPerFlush: Int = 512,
    private val liveBatch: Int = 4,
    /** Scan results never overwrite superchunks rendered live within this window (the `.mca` may be older). */
    private val liveProtectMillis: Long = 15 * 60_000L,
    /** A scan commits its accumulated regions once this many are pending. */
    private val scanBatchRegions: Int = 16,
    /** ... or once this much time has passed since its last commit. */
    private val scanBatchMillis: Long = 12_000,
    /** Minimum interval between automatic live compactions per world (manual / end-of-scan bypasses). */
    private val compactCooldownMillis: Long = 5 * 60_000L,
) : AutoCloseable {
    init {
        require(threads >= 1) { "threads must be >= 1" }
        require(flushSeconds >= 1) { "flushSeconds must be >= 1" }
        require(maxPerFlush >= 1 && liveBatch >= 1)
        require(scanBatchRegions >= 1 && scanBatchMillis >= 0)
        require(compactCooldownMillis >= 0)
    }

    private val wasteThreshold: Double? = when {
        compactRatio.isNaN() || compactRatio <= 0.0 || compactRatio == 1.0 -> null
        compactRatio < 1.0 -> compactRatio
        else -> 1.0 - 1.0 / compactRatio
    }

    private val states: Map<String, WorldState> = LinkedHashMap<String, WorldState>().apply {
        for ((id, w) in worlds) put(id, WorldState(w))
    }
    private val queue = DirtySuperChunkQueue()
    private val workers: ExecutorService = Executors.newFixedThreadPool(threads, daemon("YuiAtlas-map-worker"))
    private val maintenance: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor(daemon("YuiAtlas-map-flush"))
    private val scanners: ExecutorService = Executors.newCachedThreadPool(daemon("YuiAtlas-map-scan"))
    private val started = AtomicBoolean()
    private val closing = AtomicBoolean()
    /** Close barrier for store transactions (shared: one transaction; exclusive: [close] waiting them out). */
    private val storeGate = ReentrantReadWriteLock()
    private val transactions = ConcurrentHashMap<Thread, String>()
    private val pendingCaptures = ConcurrentHashMap.newKeySet<CompletableFuture<ChunkData?>>()
    @Volatile private var ticker: ScheduledFuture<*>? = null

    val queueSize: Int get() = queue.size

    /** Starts the periodic flush. Idempotent. */
    fun start() {
        check(!closing.get()) { "MapPipeline is closed" }
        if (!started.compareAndSet(false, true)) return
        ticker = maintenance.scheduleWithFixedDelay(
            { guarded("flush") { flush(captureTimeoutMillis) } }, flushSeconds, flushSeconds, TimeUnit.SECONDS,
        )
    }

    /** Marks superchunk ([scX], [scZ]) of [world] for a live re-render. Cheap and callable from any thread. */
    fun dirty(world: String, scX: Int, scZ: Int) {
        if (!closing.get() && world in states) queue.add(world, scX, scZ)
    }

    /**
     * Starts a full background scan of [world]'s region files. `false` when the world is unknown, the
     * pipeline is closed or a scan of this world is already running.
     */
    fun scan(world: String): Boolean {
        val s = states[world] ?: return false
        if (closing.get() || !s.scanning.compareAndSet(false, true)) return false
        s.resetScan()
        return try {
            scanners.execute { runScan(s) }
            true
        } catch (e: RejectedExecutionException) {
            s.scanState = "idle"; s.scanning.set(false); false
        }
    }

    /** Queues a compaction of [world]'s store on the maintenance thread. `false` when unknown or closed. */
    fun compact(world: String): Boolean {
        val s = states[world] ?: return false
        if (closing.get()) return false
        return try {
            maintenance.execute { guarded("compact") { compactNow(s) } }
            true
        } catch (e: RejectedExecutionException) {
            false
        }
    }

    fun progress(): PipelineProgress =
        PipelineProgress(started.get() && !closing.get(), queue.size, states.values.map { it.snapshot() })

    /**
     * Stops the periodic flush and scans without starting new IO: write transactions already running are
     * allowed to finish (never interrupted), still-queued dirty marks are dropped with a warning (the next
     * scan repairs them). Idempotent. Waits without bound (and uninterruptibly) only for store transactions
     * that are already running, never for chunk captures; every other wait is bounded.
     *
     * Every pool is always shut down, even when the waits are interrupted: an idle fixed-pool thread never
     * exits on its own and would pin the plugin class loader after an unload. An interrupted wait stops
     * waiting (the flag is restored); running tasks still finish in the background.
     */
    override fun close() {
        if (!closing.compareAndSet(false, true)) return awaitStoreIdle()
        pendingCaptures.forEach { it.cancel(false) }
        ticker?.cancel(false)
        maintenance.shutdown()
        scanners.shutdown()
        try {
            awaitStoreIdle()
            if (!maintenance.awaitTermination(15, TimeUnit.SECONDS)) warn("YuiAtlas map: a flush/compaction is still running at shutdown; not interrupting it")
            if (!scanners.awaitTermination(10, TimeUnit.SECONDS)) warn("YuiAtlas map: a scan is still running at shutdown; it stops after its current region")
            val left = queue.size
            if (left > 0) warn("YuiAtlas map: $left dirty superchunks were not rendered before shutdown; the next scan will repair them")
            workers.shutdown()
            if (!workers.awaitTermination(10, TimeUnit.SECONDS)) warn("YuiAtlas map: worker threads are still finishing; not interrupting them")
        } catch (_: InterruptedException) {
            warn("YuiAtlas map: shutdown wait was interrupted; running tasks finish in the background")
            Thread.currentThread().interrupt()
        } finally {
            workers.shutdown()
        }
    }

    /**
     * Close barrier: [closing] is already set, so once the exclusive gate is acquired no store transaction is running
     * and none can start (each re-checks [closing] under the shared gate). Unbounded and uninterruptible on purpose
     * (fail closed): the next generation opens the same files with its own locks.
     */
    private fun awaitStoreIdle() {
        val gate = storeGate.writeLock()
        val start = System.nanoTime()
        var interrupted = false
        while (true) {
            try {
                if (gate.tryLock(15, TimeUnit.SECONDS)) break
            } catch (_: InterruptedException) {
                interrupted = true // never abandon the barrier, even on repeated interrupts
            }
            val elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
            runCatching { warn("YuiAtlas map: waiting ${elapsed}ms for store writes: ${transactions.values.joinToString()}") }
        }
        gate.unlock()
        if (interrupted) Thread.currentThread().interrupt()
    }

    /** Runs [block] as one store transaction inside the close barrier; `null` (nothing started) once closing. */
    private inline fun <T> storeOp(stage: String, block: () -> T): T? {
        val gate = storeGate.readLock()
        gate.lock()
        try {
            if (closing.get()) return null
            transactions[Thread.currentThread()] = stage
            return block()
        } finally {
            transactions.remove(Thread.currentThread())
            gate.unlock()
        }
    }

    // ---- test hooks (same module) -----------------------------------------------------------------

    /** `true` once every pool stopped accepting work, i.e. its idle threads exit. */
    internal val poolsShutdown: Boolean get() = workers.isShutdown && maintenance.isShutdown && scanners.isShutdown

    /** Runs one flush on the maintenance thread and waits for it. */
    internal fun flushNow() {
        maintenance.submit(Callable { flush(captureTimeoutMillis) }).get()
    }

    /** Compacts synchronously on the maintenance thread; `true` when a compaction ran. */
    internal fun compactBlocking(world: String): Boolean =
        maintenance.submit(Callable { compactNow(states.getValue(world)) }).get()

    /** Waits until no scan is running (tests). */
    internal fun awaitScans(timeoutMillis: Long): Boolean {
        val end = System.currentTimeMillis() + timeoutMillis
        while (states.values.any { it.scanning.get() }) {
            if (System.currentTimeMillis() > end) return false
            Thread.sleep(10)
        }
        return true
    }

    // ---- live flush -------------------------------------------------------------------------------

    /**
     * Failed keys are collected in `deferred` and re-queued only when this flush ends, so a failing key is
     * tried at most once per flush (the next flush retries it, close() reports it).
     */
    private fun flush(captureTimeout: Long) {
        val deferred = ArrayList<DirtySuperChunkQueue.Key>()
        val byWorld = LinkedHashMap<String, MutableList<SuperChunkData>>()
        val flushedWorlds = LinkedHashSet<String>()
        val now = System.currentTimeMillis()
        for (s in states.values) s.recentLive.values.removeIf { now - it > liveProtectMillis }
        try {
            var processed = 0
            while (processed < maxPerFlush && !closing.get()) {
                val keys = queue.drain(minOf(liveBatch, maxPerFlush - processed))
                if (keys.isEmpty()) break
                processed += keys.size
                try {
                    renderLiveBatch(keys, captureTimeout, deferred, byWorld, flushedWorlds)
                } catch (t: Throwable) {
                    deferred += keys
                    throw t
                }
            }
            for (world in flushedWorlds) {
                val s = states.getValue(world)
                s.lastFlushAt = System.currentTimeMillis()
                val data = byWorld[world] ?: continue
                // Commit the whole flush cycle in one putAll per world to avoid appending the directory repeatedly.
                val result = s.writeLock.withLock {
                    write(s, data, "live")?.also {
                        // Even an identical capture proves that the current render is fresher than disk.
                        val at = System.currentTimeMillis()
                        for (d in data) s.recentLive[pack(d.scX, d.scZ)] = at
                    }
                }
                if (result == null) {
                    if (!closing.get()) s.liveFailures.incrementAndGet() // during shutdown the write was never started
                    for (d in data) deferred += DirtySuperChunkQueue.Key(world, d.scX, d.scZ) // next flush, or reported at close
                    continue
                }
                if (!result.published && result.changed.isEmpty()) continue
                s.liveUpdated.addAndGet(result.changed.size.toLong())
                notifyUpdated(world, result.changed)
                if (result.changed.isNotEmpty() && !s.scanning.get()) autoCompact(s, shardsOf(result.changed))
            }
        } finally {
            if (deferred.isNotEmpty()) queue.addAll(deferred)
        }
    }

    private fun renderLiveBatch(
        keys: List<DirtySuperChunkQueue.Key>,
        captureTimeout: Long,
        deferred: MutableList<DirtySuperChunkQueue.Key>,
        byWorld: MutableMap<String, MutableList<SuperChunkData>>,
        flushedWorlds: MutableSet<String>,
    ) {
        // Only the maintenance thread populates this map. Drop it after this batch, never across ticks.
        val shared = HashMap<Triple<String, Int, Int>, CompletableFuture<ChunkData?>>()
        val jobs = keys.map { key ->
            key to renderLive(key) { cx, cz ->
                shared.getOrPut(Triple(key.world, cx, cz)) { captureSafely(key.world, cx, cz, captureTimeout) }
            }
        }
        for ((key, job) in jobs) {
            val s = states.getValue(key.world)
            val data = try {
                job.join()
            } catch (e: Exception) {
                s.liveFailures.incrementAndGet()
                deferred += key
                if (!closing.get()) warn("YuiAtlas map: live render of ${key.world} superchunk (${key.scX},${key.scZ}) " +
                    "skipped (previous render kept, retrying next flush): ${rootMessage(e)}")
                null
            }
            flushedWorlds += key.world
            if (data != null) byWorld.getOrPut(key.world) { ArrayList() } += data
        }
    }

    private fun renderLive(key: DirtySuperChunkQueue.Key, captureAt: (Int, Int) -> CompletableFuture<ChunkData?>): CompletableFuture<SuperChunkData?> {
        val s = states.getValue(key.world)
        val ring = WorldRegionScanner.ring(key.scX, key.scZ)
        val captures = ring.map { (cx, cz) -> captureAt(cx, cz) }
        return CompletableFuture.allOf(*captures.toTypedArray()).thenApplyAsync({
            if (closing.get()) return@thenApplyAsync null
            val live = HashMap<Pair<Int, Int>, ChunkData>(64)
            for (i in ring.indices) captures[i].getNow(null)?.let { live[ring[i]] = it }
            val errors = ArrayList<String>()
            val failed = HashSet<Pair<Int, Int>>()
            val data = s.scanner.extractSuperChunk(key.scX, key.scZ, live, errors, failed)
            if (errors.isNotEmpty()) s.chunkErrors.addAndGet(errors.size.toLong())
            if (failed.isNotEmpty()) {
                throw UnreadableInputException("${failed.size} unreadable chunks, first: ${errors.firstOrNull() ?: failed.first()}")
            }
            data
        }, workers)
    }

    /** Timeout / cancellation only affects our dependent copy, never a provider-owned future. */
    private fun captureSafely(world: String, cx: Int, cz: Int, timeout: Long): CompletableFuture<ChunkData?> {
        if (closing.get()) return CompletableFuture.failedFuture(CaptureClosedException())
        val stage = try {
            capture(world, cx, cz).copy().orTimeout(timeout, TimeUnit.MILLISECONDS)
        } catch (e: Exception) {
            return CompletableFuture.failedFuture(e)
        }
        pendingCaptures += stage
        stage.whenComplete { _, _ -> pendingCaptures.remove(stage) }
        if (closing.get()) stage.cancel(false)
        return stage
    }

    // ---- full scan --------------------------------------------------------------------------------

    /**
     * Progress: every region counts towards `scanRegionsDone` once handled, including regions skipped
     * because they were unreadable or their write failed (nothing written for them) — the percentage therefore always reaches 100 on a finished
     * scan. Skipped regions and withheld superchunks are reported through [warn] (per region and as a final
     * summary) and counted in `chunkErrors`; their previous renders stay in the store.
     */
    private fun runScan(s: WorldState) {
        val world = s.world.id
        var regionsSkipped = 0
        var withheld = 0L

        val pending = ArrayList<SuperChunkData>()
        val pendingStates = HashSet<String>()
        var pendingRegions = 0
        var lastCommit = System.currentTimeMillis()

        /** Commits the accumulated batch: one `putAll`, one `updated`. Returns false when the scan must stop. */
        fun commit(): Boolean {
            val superChunks = ArrayList(pending)
            val sourceStates = HashSet(pendingStates)
            val regions = pendingRegions
            pending.clear(); pendingStates.clear(); pendingRegions = 0
            lastCommit = System.currentTimeMillis()
            if (superChunks.isEmpty()) return true
            val written = try {
                s.writeLock.withLock {
                    if (closing.get()) return@withLock null
                    val protectSince = System.currentTimeMillis() - liveProtectMillis
                    val fresh = superChunks.filter { d -> (s.recentLive[pack(d.scX, d.scZ)] ?: Long.MIN_VALUE) < protectSince }
                    s.scanSkipped.addAndGet((superChunks.size - fresh.size).toLong())
                    if (fresh.isEmpty()) return true
                    val result = checkNotNull(write(s, fresh, "scan", sourceStates)) { "store write failed" }
                    s.scanned.addAndGet(fresh.size.toLong())
                    result
                }
            } catch (e: Exception) {
                if (closing.get()) return false // the write was never started
                // The batch keeps its previous renders; later batches are still attempted.
                regionsSkipped += regions
                s.chunkErrors.addAndGet(regions.toLong())
                warn("YuiAtlas map: $world batch of $regions regions not written, previous render kept: ${rootMessage(e)}")
                return true
            } ?: return false
            if (written.published || written.changed.isNotEmpty()) notifyUpdated(world, written.changed)
            return true
        }

        var state = "failed"
        try {
            val regions = s.scanner.regions()
            s.regionsTotal.set(regions.size)
            val window = ArrayDeque<Pair<Pair<Int, Int>, CompletableFuture<WorldRegionScanner.RegionScan>>>()
            val inFlight = minOf(2, maxOf(1, threads - 1)) // bounded memory; keep a worker free for live flushes
            val next = regions.iterator()
            while (!closing.get() && (next.hasNext() || window.isNotEmpty())) {
                while (next.hasNext() && window.size < inFlight) {
                    val (rx, rz) = next.next()
                    window.addLast((rx to rz) to CompletableFuture.supplyAsync({
                        // A region still queued when the pipeline closes never starts its IO.
                        if (closing.get()) throw java.util.concurrent.CancellationException("pipeline closing")
                        s.scanner.scanRegion(rx, rz)
                    }, workers))
                }
                val (pos, job) = window.removeFirst()
                try {
                    // A slow region must not hold back a batch that is already due: commit at the deadline, keep waiting.
                    var stop = false
                    while (pendingRegions > 0 && !job.isDone) {
                        val wait = scanBatchMillis - (System.currentTimeMillis() - lastCommit)
                        if (wait <= 0) {
                            stop = !commit()
                            break
                        }
                        try {
                            job.get(wait, TimeUnit.MILLISECONDS)
                        } catch (_: java.util.concurrent.TimeoutException) {
                        } catch (_: Exception) {
                            break // the failure surfaces from join() below
                        }
                    }
                    if (stop) break
                    // Unreadable region files throw here: nothing of the region is written.
                    val result = job.join()
                    if (result.errors.isNotEmpty()) {
                        s.chunkErrors.addAndGet(result.errors.size.toLong())
                        val kept = if (result.withheld > 0) "; ${result.withheld} superchunks keep their previous render" else ""
                        warn("YuiAtlas map: ${result.errors.size} unreadable chunks in $world region (${pos.first},${pos.second})$kept, first: ${result.errors.first()}")
                    }
                    withheld += result.withheld
                    if (result.superChunks.isNotEmpty()) {
                        pending += result.superChunks
                        pendingStates += result.sourceStates
                        pendingRegions++
                    }
                    if (pendingRegions > 0 &&
                        (pendingRegions >= scanBatchRegions || System.currentTimeMillis() - lastCommit >= scanBatchMillis)
                    ) {
                        if (!commit()) break
                    }
                } catch (e: Exception) {
                    regionsSkipped++
                    s.chunkErrors.incrementAndGet()
                    warn("YuiAtlas map: $world region (${pos.first},${pos.second}) skipped, previous render kept: ${rootMessage(e)}")
                }
                s.regionsDone.incrementAndGet()
            }
            if (!closing.get()) commit()
            state = if (closing.get()) "cancelled" else "done"
            if (regionsSkipped > 0 || withheld > 0) {
                warn("YuiAtlas map: scan of $world finished with $regionsSkipped regions skipped and $withheld superchunks " +
                    "withheld (previous renders kept; skipped regions count as done in the progress)")
            }
        } catch (t: Throwable) {
            if (closing.get()) state = "cancelled"
            warn("YuiAtlas map: scan of $world failed: ${rootMessage(t)}")
            if (!closing.get()) runCatching { commit() } // keep what was already scanned
        } finally {
            s.scanState = state
            s.scanFinishedAt = System.currentTimeMillis()
            autoCompact(s, bypassCooldown = true) // include garbage left by live writes during the scan
            s.scanning.set(false)
        }
    }

    // ---- store ------------------------------------------------------------------------------------

    /**
     * `null` when the write failed or was never started (closing). A sharded `putAll` is atomic per shard only: when a
     * failed write still published something (earlier shards or palette growth), an `updated` without superchunks makes
     * the runtime re-inspect and diff shard etags, so meta and WS clients catch up without the unwritten superchunks
     * being reported as rendered (they stay queued / keep their previous render).
     */
    private fun write(s: WorldState, data: List<SuperChunkData>, source: String, sourceStates: Set<String> = emptySet()): VmapWriteResult? {
        val sharded = s.world.store as? ShardedVmapStore
        val before = sharded?.view()?.etag
        val result = storeOp("$source ${s.world.id} (${data.size} superchunks)") {
            try {
                val now = java.time.Instant.now().epochSecond
                if (sharded == null) s.world.store.putAllChanges(data, now, sourceStates)
                else sharded.putAllChanges(data, now, sourceStates) {
                    if (closing.get()) throw java.util.concurrent.CancellationException("pipeline closing between commits")
                }
            } catch (e: Exception) {
                warn("YuiAtlas map: $source write of ${data.size} superchunks to ${s.world.id} failed: ${rootMessage(e)}")
                null
            }
        }
        if (result == null && sharded != null && sharded.view().etag != before) notifyUpdated(s.world.id, emptyList())
        return result
    }

    private fun notifyUpdated(world: String, coords: Collection<Pair<Int, Int>>) {
        if (!closing.get()) guarded("update callback") { updated(world, coords.toList()) }
    }

    private fun shardsOf(coords: Set<Pair<Int, Int>>): Set<Pair<Int, Int>> =
        coords.mapTo(HashSet()) { ShardedVmapStore.shardOf(it.first) to ShardedVmapStore.shardOf(it.second) }

    private fun wastedShare(m: ShardMeta): Double = if (m.fileSize > 0) m.deadBytes.toDouble() / m.fileSize else 0.0

    /**
     * Measures the store after every write (from the cheap [WorldView], never a world-level virtual snapshot)
     * and compacts when the wasted share exceeds the threshold. Sharded stores judge only [dirtyShards] (the
     * shards this write touched), each with its own cooldown, so a hot shard never forces a whole-map rewrite
     * and other shards are never blocked. The legacy single-file store is judged as a whole. No cached live
     * size is trusted. Never throws.
     */
    private fun autoCompact(s: WorldState, dirtyShards: Set<Pair<Int, Int>>? = null, bypassCooldown: Boolean = false) {
        val threshold = wasteThreshold ?: return
        if (closing.get()) return
        try {
            val store = s.world.store
            if (store is ShardedVmapStore) {
                val view = measure(s) ?: return
                val due = (dirtyShards ?: view.shards.keys).filter { k ->
                    val m = view.shards[k]
                    m != null && wastedShare(m) > threshold && (bypassCooldown || cooledDown(s.shardCompactAt[pack(k.first, k.second)]))
                }
                if (due.isNotEmpty()) compactShards(s, store, due)
            } else {
                if (!bypassCooldown && !cooledDown(s.lastCompactAt)) return
                val (file, live) = measureLegacy(s) ?: return
                if (file > 0 && (file - live).toDouble() / file > threshold) compactNow(s)
            }
        } catch (e: NoSuchFileException) {
            return
        } catch (e: Exception) {
            warn("YuiAtlas map: size check of ${s.world.id} failed: ${rootMessage(e)}")
        }
    }

    private fun cooledDown(last: Long?): Boolean =
        compactCooldownMillis <= 0 || last == null || System.currentTimeMillis() - last >= compactCooldownMillis

    /** Sharded stores only: current [WorldView] (also recording the byte stats). */
    private fun measure(s: WorldState): WorldView? {
        val store = s.world.store as? ShardedVmapStore ?: return null
        return store.view().also { v ->
            s.storeBytes = v.totalFileBytes; s.storeLiveBytes = v.totalLiveBytes
        }
    }

    /** Legacy single-file store: `(file bytes, live bytes)`, or `null` when the store does not exist yet. */
    private fun measureLegacy(s: WorldState): Pair<Long, Long>? = try {
        s.world.store.read { r ->
            val h = r.readHeader()
            val index = h.indexCount.toLong() * VMAP_ENTRY_SIZE
            val file = h.indexOffset + index
            val live = VMAP_HEADER_SIZE + h.paletteSize.toLong() + index + r.readDirectory().sumOf { it.compressedSize.toLong() }
            file to live
        }.also { (file, live) -> s.storeBytes = file; s.storeLiveBytes = live }
    } catch (e: NoSuchFileException) {
        null
    }

    /**
     * Manual compaction. Sharded: every shard whose wasted share exceeds the threshold (any garbage when
     * automatic compaction is disabled), never an unconditional rewrite of every shard. Legacy: whole file.
     */
    private fun compactNow(s: WorldState): Boolean {
        if (closing.get()) return false
        val store = s.world.store
        if (store is ShardedVmapStore) {
            val view = measure(s) ?: return false
            val threshold = wasteThreshold ?: 0.0
            val due = view.shards.values.filter { wastedShare(it) > threshold }.map { it.x to it.z }
            return due.isNotEmpty() && compactShards(s, store, due)
        }
        if (!s.compacting.compareAndSet(false, true)) return false
        try {
            if (measureLegacy(s) == null) return false
            storeOp("compact ${s.world.id}") { store.compact() } ?: return false
            s.compactions.incrementAndGet()
            s.lastCompactAt = System.currentTimeMillis()
            measureLegacy(s)
            notifyUpdated(s.world.id, emptyList())
            return true
        } catch (e: Exception) {
            warn("YuiAtlas map: compaction of ${s.world.id} failed: ${rootMessage(e)}")
            return false
        } finally {
            s.compacting.set(false)
        }
    }

    /**
     * Compacts the given shards one by one; each takes only its own shard lock (not [WorldState.writeLock]),
     * so scans and live writes to other shards continue. One `updated` for all.
     */
    private fun compactShards(s: WorldState, store: ShardedVmapStore, shards: List<Pair<Int, Int>>): Boolean {
        if (closing.get() || !s.compacting.compareAndSet(false, true)) return false
        var done = 0
        try {
            for ((sx, sz) in compactionOrder(store.view(), shards)) {
                try {
                    if (storeOp("compact ${s.world.id} ($sx,$sz)") { store.compactShard(sx, sz) } ?: break) {
                        s.shardCompactAt[pack(sx, sz)] = System.currentTimeMillis()
                        done++
                    }
                } catch (e: Exception) {
                    warn("YuiAtlas map: compaction of ${s.world.id} shard ($sx,$sz) failed: ${rootMessage(e)}")
                }
            }
            if (done == 0) return false
            s.compactions.addAndGet(done.toLong())
            s.lastCompactAt = System.currentTimeMillis()
            measure(s)
            notifyUpdated(s.world.id, emptyList()) // the runtime diffs shard etags, so compacted shards are announced
            return true
        } finally {
            s.compacting.set(false)
        }
    }

    // ---- helpers ----------------------------------------------------------------------------------

    private inline fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (t: Throwable) {
            warn("YuiAtlas map: $what failed: ${rootMessage(t)}")
        }
    }

    private inner class WorldState(val world: AtlasWorld) {
        val scanner = WorldRegionScanner(
            world.folder,
            ExtractConfig(dimension = world.dimension, includeDeepCaves = world.deepCaves, ceilingCutY = world.netherCeilingY),
        )
        val scanning = AtomicBoolean()
        val writeLock = ReentrantLock()
        @Volatile var scanState = "idle"
        val regionsTotal = AtomicInteger()
        val regionsDone = AtomicInteger()
        val scanned = AtomicLong()
        val scanSkipped = AtomicLong()
        val chunkErrors = AtomicLong()
        @Volatile var scanStartedAt: Long? = null
        @Volatile var scanFinishedAt: Long? = null
        val liveUpdated = AtomicLong()
        val liveFailures = AtomicLong()
        @Volatile var lastFlushAt: Long? = null
        /** Packed superchunk -> epoch ms of its last live write (pruned after [liveProtectMillis]). */
        val recentLive = ConcurrentHashMap<Long, Long>()
        val compacting = AtomicBoolean()
        /** Packed shard -> epoch ms of its last compaction (per-shard cooldown). */
        val shardCompactAt = ConcurrentHashMap<Long, Long>()
        val compactions = AtomicLong()
        @Volatile var lastCompactAt: Long? = null
        @Volatile var storeBytes: Long? = null
        @Volatile var storeLiveBytes: Long? = null

        fun resetScan() {
            scanState = "scanning"
            regionsTotal.set(0); regionsDone.set(0)
            scanned.set(0); scanSkipped.set(0)
            scanStartedAt = System.currentTimeMillis(); scanFinishedAt = null
        }

        fun snapshot(): WorldProgress {
            val total = regionsTotal.get()
            val done = regionsDone.get()
            val state = scanState
            val percent = when {
                total > 0 -> Math.round(done * 1000.0 / total) / 10.0
                state == "done" -> 100.0
                else -> 0.0
            }
            return WorldProgress(
                id = world.id,
                displayName = world.displayName,
                dimension = world.dimension.name.lowercase(),
                scanState = state,
                scanRegionsTotal = total,
                scanRegionsDone = done,
                scanPercent = percent,
                scanSuperChunks = scanned.get(),
                scanSkippedLive = scanSkipped.get(),
                chunkErrors = chunkErrors.get(),
                scanStartedAtMs = scanStartedAt,
                scanFinishedAtMs = scanFinishedAt,
                pendingDirty = queue.sizeOf(world.id),
                liveSuperChunks = liveUpdated.get(),
                liveFailures = liveFailures.get(),
                lastFlushAtMs = lastFlushAt,
                storeBytes = storeBytes,
                storeLiveBytes = storeLiveBytes,
                compacting = compacting.get(),
                compactions = compactions.get(),
                lastCompactAtMs = lastCompactAt,
            )
        }
    }

    /** A live render hit chunks that exist on disk but cannot be read; the key is retried next flush. */
    private class UnreadableInputException(message: String) : java.io.IOException(message)

    private companion object {
        fun pack(scX: Int, scZ: Int): Long = (scX.toLong() shl 32) or (scZ.toLong() and 0xFFFF_FFFFL)

        fun rootCause(t: Throwable): Throwable {
            var c: Throwable = t
            while ((c is java.util.concurrent.CompletionException || c is java.util.concurrent.ExecutionException) && c.cause != null) c = c.cause!!
            return c
        }

        fun rootMessage(t: Throwable): String = rootCause(t).let { "${it.javaClass.simpleName}: ${it.message}" }

        fun daemon(name: String): ThreadFactory {
            val n = AtomicInteger()
            return ThreadFactory { r -> Thread(r, "$name-${n.incrementAndGet()}").apply { isDaemon = true; priority = Thread.MIN_PRIORITY } }
        }
    }
}
