package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.SuperChunkData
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
import kotlin.concurrent.withLock

internal fun pipelineRootMessage(t: Throwable): String {
    var c = t
    while (c is java.util.concurrent.CompletionException || c is java.util.concurrent.ExecutionException) {
        c = c.cause ?: break
    }
    return "${c.javaClass.simpleName}: ${c.message}"
}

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
 * tries a key at most once and the next flush retries it. A render that keeps failing (unreadable input) then
 * cools down for increasingly long periods instead, see [LiveRetryBackoff].
 *
 * Memory: live flushes capture and render only [liveBatch] superchunks at a time, accumulating the rendered
 * results for one write per world; a scan keeps at most two regions in flight and accumulates finished regions
 * (up to 64 superchunks each) into one batch, committed with one `putAll` and one `updated` callback once
 * [scanBatchRegions] regions are pending or [scanBatchMillis] have passed since the last commit (and at the
 * end of the scan). Automatic compaction is skipped while a world is scanning and runs at most once when the scan ends.
 *
 * Shutdown never starts new IO: the running write transaction finishes (threads are never interrupted),
 * unstarted dirty marks stay available through [unrendered] for the next generation. Every store transaction
 * (`putAll`, shard / legacy compaction) runs under the shared gate in [PipelineStores] and re-checks [closing] there;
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
    // Retained for callers; shutdown cancels dependent captures immediately, without waiting on providers.
    @Suppress("UNUSED_PARAMETER") closeCaptureTimeoutMillis: Long = 2_000,
    private val maxPerFlush: Int = 512,
    private val liveBatch: Int = 4,
    /** Scan results never overwrite superchunks rendered live within this window (the `.mca` may be older). */
    private val liveProtectMillis: Long = 15 * 60_000L,
    /** A scan commits its accumulated regions once this many are pending. */
    private val scanBatchRegions: Int = 16,
    /** ... or once this much time has passed since its last commit. */
    private val scanBatchMillis: Long = 12_000,
    /** Minimum interval between automatic live compactions per world (manual / end-of-scan bypasses). */
    compactCooldownMillis: Long = 5 * 60_000L,
    /** Monotonic milliseconds, for the retry cooldown of failing live renders (tests). */
    retryClock: () -> Long = { System.nanoTime() / 1_000_000 },
) : AutoCloseable {
    init {
        require(threads >= 1) { "threads must be >= 1" }
        require(flushSeconds >= 1) { "flushSeconds must be >= 1" }
        require(maxPerFlush >= 1 && liveBatch >= 1)
        require(scanBatchRegions >= 1 && scanBatchMillis >= 0)
        require(compactCooldownMillis >= 0)
    }

    private val closing = AtomicBoolean()
    private val draining = AtomicBoolean()
    private val stores = PipelineStores(closing, compactRatio, compactCooldownMillis, warn, ::notifyUpdated)
    private val states = worlds.mapValues { WorldState(it.value) }
    private val queue = DirtySuperChunkQueue()
    private val backoff = LiveRetryBackoff(retryClock)
    /** Taken from [queue] by the running flush and not settled yet; guarded by itself. Never taken by [dirty]. */
    private val rendering = HashSet<DirtySuperChunkQueue.Key>()
    /** Keys that were cooling down when [close] dropped the [backoff]; guarded by [rendering]. */
    private var parkedAtClose: Set<DirtySuperChunkQueue.Key> = emptySet()
    private val workers: ExecutorService = Executors.newFixedThreadPool(threads, daemon("YuiAtlas-map-worker"))
    private val maintenance: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor(daemon("YuiAtlas-map-flush"))
    private val scanners: ExecutorService = Executors.newCachedThreadPool(daemon("YuiAtlas-map-scan"))
    private val started = AtomicBoolean()
    private val pendingCaptures = ConcurrentHashMap.newKeySet<CompletableFuture<ChunkData?>>()
    @Volatile private var ticker: ScheduledFuture<*>? = null

    /** Superchunks waiting for a live render, including those cooling down after repeated failures. */
    val queueSize: Int get() = queue.size + backoff.size

    /** Starts the periodic flush. Idempotent. */
    fun start() {
        check(!closing.get()) { "MapPipeline is closed" }
        if (!started.compareAndSet(false, true)) return
        ticker = maintenance.scheduleWithFixedDelay(
            { guarded("flush") { flush(captureTimeoutMillis) } }, flushSeconds, flushSeconds, TimeUnit.SECONDS,
        )
    }

    /** Ids of the worlds this pipeline renders. */
    internal val worldIds: Set<String> get() = states.keys

    /**
     * Marks superchunk ([scX], [scZ]) of [world] for a live re-render. Cheap and callable from any thread.
     * `false` when the world is unknown or the pipeline is closing: the caller has to keep the mark.
     */
    fun dirty(world: String, scX: Int, scZ: Int): Boolean {
        if (closing.get() || world !in states) return false
        return enqueueDirty(DirtySuperChunkQueue.Key(world, scX, scZ))
    }

    internal fun dirty(key: DirtySuperChunkQueue.Key): Boolean {
        if (closing.get() || key.world !in states) return false
        return enqueueDirty(key)
    }

    /** [closing] is read again after queueing: an accepted mark is always rendered or part of [unrendered]. */
    private fun enqueueDirty(key: DirtySuperChunkQueue.Key): Boolean {
        // A mark can expedite a parked retry even when the key is also queued.
        if (!backoff.mark(key)) queue.add(key)
        return !closing.get()
    }

    /**
     * Marks without a finished render: queued, cooling down after failures, or held by a flush that outlived the
     * bounded waits of [close]. Complete once [close] returned.
     */
    internal fun unrendered(): Set<DirtySuperChunkQueue.Key> = synchronized(rendering) {
        queue.snapshot() + rendering + backoff.snapshot() + parkedAtClose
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
            maintenance.execute { guarded("compact") { s.store.compactNow() } }
            true
        } catch (e: RejectedExecutionException) {
            false
        }
    }

    fun progress(): PipelineProgress =
        PipelineProgress(started.get() && !closing.get(), queueSize, states.values.map { it.snapshot() })

    /** Stop producers before HTTP grace so no new captures or scans start while connections drain. */
    @Synchronized
    internal fun beginShutdown() {
        if (!closing.compareAndSet(false, true)) return
        pendingCaptures.forEach { it.cancel(false) }
        ticker?.cancel(false)
        maintenance.shutdown()
        scanners.shutdown()
    }

    /**
     * Stops the periodic flush and scans without starting new IO: write transactions already running are
     * allowed to finish (never interrupted), still-queued dirty marks are kept for [unrendered]. Idempotent.
     * Waits without bound (and uninterruptibly) only for store transactions that are already running, never for
     * chunk captures; every other wait is bounded.
     *
     * Every pool is always shut down, even when the waits are interrupted: an idle fixed-pool thread never
     * exits on its own and would pin the plugin class loader after an unload. An interrupted wait stops
     * waiting (the flag is restored); running tasks still finish in the background.
     */
    override fun close() {
        beginShutdown()
        if (!draining.compareAndSet(false, true)) return stores.awaitIdle()
        try {
            stores.awaitIdle()
            if (!maintenance.awaitTermination(15, TimeUnit.SECONDS)) warn("YuiAtlas map: a flush/compaction is still running at shutdown; not interrupting it")
            if (!scanners.awaitTermination(10, TimeUnit.SECONDS)) warn("YuiAtlas map: a scan is still running at shutdown; it stops after its current region")
            val left = unrendered().size
            if (left > 0) warn("YuiAtlas map: $left dirty superchunks were not rendered before shutdown; left for the next start")
            workers.shutdown()
            if (!workers.awaitTermination(10, TimeUnit.SECONDS)) warn("YuiAtlas map: worker threads are still finishing; not interrupting them")
        } catch (_: InterruptedException) {
            warn("YuiAtlas map: shutdown wait was interrupted; running tasks finish in the background")
            Thread.currentThread().interrupt()
        } finally {
            workers.shutdown()
            synchronized(rendering) { parkedAtClose = backoff.close() }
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
        maintenance.submit(Callable { states.getValue(world).store.compactNow() }).get()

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
     * tried at most once per flush (the next flush retries it, close() reports it). Keys cooling down after
     * repeated render failures are parked in [backoff] and rejoin the queue here once their wait is over.
     */
    private fun flush(captureTimeout: Long) {
        val deferred = ArrayList<DirtySuperChunkQueue.Key>()
        val attempted = HashSet<DirtySuperChunkQueue.Key>()
        val byWorld = LinkedHashMap<String, MutableList<SuperChunkData>>()
        val now = System.currentTimeMillis()
        for (s in states.values) s.recentLive.values.removeIf { now - it > liveProtectMillis }
        synchronized(rendering) { queue.addAll(backoff.takeDue()) } // one step for [unrendered]
        var settled = false
        try {
            var processed = 0
            while (processed < maxPerFlush && !closing.get()) {
                val drained = synchronized(rendering) {
                    queue.drain(minOf(liveBatch, maxPerFlush - processed)).also { rendering += it }
                }
                if (drained.isEmpty()) break
                processed += drained.size
                // A new event during capture may be newer than the snapshot. Keep it for the next flush
                // without rendering the same key twice or letting a hot key monopolise the drain.
                val keys = drained.filter { key ->
                    // A mark that raced with parking (see coolDownLive) left the key queued and parked at once.
                    if (backoff.mark(key)) false
                    else if (attempted.add(key)) true else {
                        deferred += key
                        false
                    }
                }
                if (keys.isEmpty()) continue
                renderLiveBatch(keys, captureTimeout, deferred, byWorld)
            }
            for ((world, data) in byWorld) {
                val s = states.getValue(world)
                s.lastFlushAt = System.currentTimeMillis()
                if (data.isEmpty()) continue
                // Commit the whole flush cycle in one putAll per world to avoid appending the directory repeatedly.
                val result = s.writeLock.withLock {
                    s.store.write(data, "live")?.also {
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
                if (result.changed.isNotEmpty() && !s.scanning.get()) s.store.autoCompact(result.changed)
            }
            settled = true
        } finally {
            if (deferred.isNotEmpty()) queue.addAll(deferred)
            synchronized(rendering) {
                // An aborted flush also drops the batches rendered before the failure: queue everything it took
                // again, except what is cooling down (a key waits in one place only).
                if (!settled) queue.addAll(rendering - backoff.snapshot())
                rendering.clear()
            }
        }
    }

    private fun renderLiveBatch(
        keys: List<DirtySuperChunkQueue.Key>,
        captureTimeout: Long,
        deferred: MutableList<DirtySuperChunkQueue.Key>,
        byWorld: MutableMap<String, MutableList<SuperChunkData>>,
    ) {
        // Issue all captures before waiting. Each world owns one batch, never shared across flushes.
        val inputs = HashMap<String, LiveInputs>()
        val rings = keys.map { key ->
            val input = inputs.getOrPut(key.world) { LiveInputs() }
            val ring = WorldRegionScanner.ring(key.scX, key.scZ)
            for (pos in ring) input.captures.getOrPut(pos) { captureSafely(key.world, pos.first, pos.second, captureTimeout) }
            byWorld.getOrPut(key.world) { ArrayList() }
            key to ring
        }
        for (input in inputs.values) input.awaitCaptures()
        val ready = rings.filter { (key, ring) ->
            val input = inputs.getValue(key.world)
            val failure = ring.firstNotNullOfOrNull { input.captureFailures[it] }
            if (failure != null) {
                deferLive(key, failure, deferred)
                false
            } else {
                // No fallback for failed captures. A slot shared by several rings is read only once.
                for (pos in ring) if (pos !in input.chunks) input.missing.add(pos)
                true
            }
        }
        if (closing.get()) {
            for ((key, _) in ready) deferred += key
            return
        }
        val reads = inputs.mapValues { (world, input) ->
            val scanner = states.getValue(world).scanner
            val jobs = scanner.diskReads(input.missing).map { read ->
                CompletableFuture.supplyAsync({
                    if (closing.get()) throw CaptureClosedException()
                    read()
                }, workers)
            }
            // One merge per world, then read-only for all its extractions. No worker waits on another.
            CompletableFuture.allOf(*jobs.toTypedArray()).thenRun {
                for (job in jobs) {
                    val disk = job.join()
                    input.chunks.putAll(disk.chunks)
                    input.unreadable.putAll(disk.failures)
                }
            }
        }
        val jobs = ready.map { (key, ring) ->
            val input = inputs.getValue(key.world)
            val s = states.getValue(key.world)
            key to reads.getValue(key.world).thenApplyAsync({
                if (closing.get()) throw CaptureClosedException()
                if (input.unreadable.isNotEmpty()) {
                    val errors = ring.mapNotNull { input.unreadable[it] }
                    if (errors.isNotEmpty()) {
                        s.chunkErrors.addAndGet(errors.size.toLong())
                        throw UnreadableInputException("${errors.size} unreadable chunks, first: ${errors.first()}")
                    }
                }
                s.scanner.extractResolved(key.scX, key.scZ, input.chunks)
            }, workers)
        }
        for ((key, job) in jobs) {
            try {
                job.join()?.let { byWorld.getValue(key.world).add(it) }
                backoff.succeeded(key)
            } catch (e: Exception) {
                coolDownLive(key, e, deferred)
            }
        }
    }

    private class LiveInputs {
        val captures = HashMap<Pair<Int, Int>, CompletableFuture<ChunkData?>>()
        val captureFailures = HashMap<Pair<Int, Int>, Exception>()
        val chunks = HashMap<Pair<Int, Int>, ChunkData>()
        val missing = LinkedHashSet<Pair<Int, Int>>()
        val unreadable = HashMap<Pair<Int, Int>, String>()

        fun awaitCaptures() {
            for ((pos, stage) in captures) {
                try {
                    stage.join()?.let { chunks[pos] = it }
                } catch (e: Exception) {
                    captureFailures[pos] = e
                }
            }
        }
    }

    /** A failed capture is transient (busy or unloading region): always retried by the next flush. */
    private fun deferLive(key: DirtySuperChunkQueue.Key, e: Exception, deferred: MutableList<DirtySuperChunkQueue.Key>) {
        states.getValue(key.world).liveFailures.incrementAndGet()
        deferred += key
        if (!closing.get()) warn("YuiAtlas map: live render of ${key.world} superchunk (${key.scX},${key.scZ}) " +
            "skipped (previous render kept, retrying next flush): ${pipelineRootMessage(e)}")
    }

    /** The input was there but could not be read or rendered, which tends to repeat: back off. */
    private fun coolDownLive(key: DirtySuperChunkQueue.Key, e: Exception, deferred: MutableList<DirtySuperChunkQueue.Key>) {
        if (closing.get()) return deferLive(key, e, deferred)
        val reason = pipelineRootMessage(e)
        val decision = backoff.failed(key, reason) ?: return deferLive(key, e, deferred)
        states.getValue(key.world).liveFailures.incrementAndGet()
        if (decision.delayMillis == 0L) deferred += key
        else if (queue.remove(key)) backoff.mark(key) // marked again during the attempt: wait in one place only
        if (!decision.warn) return
        val retry = if (decision.delayMillis == 0L) "retrying next flush"
        else "failure ${decision.failures} in a row, retrying in ${decision.delayMillis / 60_000} min"
        warn("YuiAtlas map: live render of ${key.world} superchunk (${key.scX},${key.scZ}) " +
            "skipped (previous render kept, $retry): $reason")
    }

    /** Timeout / cancellation only affects our dependent copy, never a provider-owned future. */
    private fun captureSafely(world: String, cx: Int, cz: Int, timeout: Long): CompletableFuture<ChunkData?> {
        if (closing.get()) return CompletableFuture.failedFuture(CaptureClosedException())
        val stage = try {
            val provider = capture(world, cx, cz)
            if (provider.isDone) return provider // already terminal; no timeout or cancellation to isolate
            provider.copy().orTimeout(timeout, TimeUnit.MILLISECONDS)
        } catch (e: Exception) {
            return CompletableFuture.failedFuture(e)
        }
        if (stage.isDone) return stage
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

        var pending = ArrayList<SuperChunkData>()
        var pendingStates = HashSet<String>()
        var pendingRegions = 0
        var lastCommit = System.currentTimeMillis()

        /** Commits the accumulated batch: one `putAll`, one `updated`. Returns false when the scan must stop. */
        fun commit(): Boolean {
            if (pendingRegions == 0) return true
            val superChunks = pending
            val sourceStates = pendingStates
            val regions = pendingRegions
            pending = ArrayList(); pendingStates = HashSet(); pendingRegions = 0
            lastCommit = System.currentTimeMillis()
            if (superChunks.isEmpty()) return true
            val written = try {
                s.writeLock.withLock {
                    if (closing.get()) return@withLock null
                    val protectSince = System.currentTimeMillis() - liveProtectMillis
                    val before = superChunks.size
                    if (s.recentLive.isNotEmpty()) superChunks.removeIf { d ->
                        (s.recentLive[pack(d.scX, d.scZ)] ?: Long.MIN_VALUE) >= protectSince
                    }
                    s.scanSkipped.addAndGet((before - superChunks.size).toLong())
                    if (superChunks.isEmpty()) return true
                    val result = checkNotNull(s.store.write(superChunks, "scan", sourceStates)) { "store write failed" }
                    s.scanned.addAndGet(superChunks.size.toLong())
                    result
                }
            } catch (e: Exception) {
                if (closing.get()) return false // the write was never started
                // The batch keeps its previous renders; later batches are still attempted.
                regionsSkipped += regions
                s.chunkErrors.addAndGet(regions.toLong())
                warn("YuiAtlas map: $world batch of $regions regions not written, previous render kept: ${pipelineRootMessage(e)}")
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
                        s.scanner.scanRegion(rx, rz) {
                            if (closing.get()) throw java.util.concurrent.CancellationException("pipeline closing")
                        }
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
                    if (closing.get()) break
                    regionsSkipped++
                    s.chunkErrors.incrementAndGet()
                    warn("YuiAtlas map: $world region (${pos.first},${pos.second}) skipped, previous render kept: ${pipelineRootMessage(e)}")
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
            warn("YuiAtlas map: scan of $world failed: ${pipelineRootMessage(t)}")
            if (!closing.get()) runCatching { commit() } // keep what was already scanned
        } finally {
            s.scanState = state
            s.scanFinishedAt = System.currentTimeMillis()
            try {
                s.store.autoCompact() // include garbage left by live writes during the scan
            } finally {
                s.scanning.set(false)
            }
        }
    }

    private fun notifyUpdated(world: String, coords: Collection<Pair<Int, Int>>) {
        if (!closing.get()) guarded("update callback") { updated(world, coords.toList()) }
    }

    // ---- helpers ----------------------------------------------------------------------------------

    private inline fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (t: Throwable) {
            warn("YuiAtlas map: $what failed: ${pipelineRootMessage(t)}")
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
        val store = stores.World(world)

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
                pendingDirty = queue.sizeOf(world.id) + backoff.sizeOf(world.id),
                liveSuperChunks = liveUpdated.get(),
                liveFailures = liveFailures.get(),
                lastFlushAtMs = lastFlushAt,
                storeBytes = store.storeBytes,
                storeLiveBytes = store.storeLiveBytes,
                compacting = store.isCompacting,
                compactions = store.compactionCount,
                lastCompactAtMs = store.lastCompactAt,
            )
        }
    }

    /** A live render hit chunks that exist on disk but cannot be read; retried with a growing cooldown. */
    private class UnreadableInputException(message: String) : java.io.IOException(message)

    private companion object {
        fun pack(scX: Int, scZ: Int): Long = (scX.toLong() shl 32) or (scZ.toLong() and 0xFFFF_FFFFL)

        fun daemon(name: String): ThreadFactory = Thread.ofPlatform().inheritInheritableThreadLocals(false)
            .daemon().priority(Thread.MIN_PRIORITY).name("$name-", 1).factory()
    }
}
