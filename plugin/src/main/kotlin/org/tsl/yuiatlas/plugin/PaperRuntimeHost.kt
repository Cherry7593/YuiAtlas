package org.tsl.yuiatlas.plugin

import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.logging.Level

/** One running generation: the runtime and the Bukkit-side state that belongs to it. */
class ActiveAtlas(
    val generation: Long,
    val runtime: AtlasRuntime,
    val config: AtlasConfig,
    val worlds: PaperWorldSet,
    val capture: ChunkSnapshotAdapter,
) {
    internal val pending = PendingTarget(worlds.idByUuid + worlds.failedByUuid, worlds.nameById, worlds.disabled, runtime.pipeline)

    /** A delayed region task must not hold up either a reload or a disable. */
    fun close() {
        ShutdownSteps.run(listOf(
            ShutdownSteps.Step("stop pipeline") { runtime.pipeline.beginShutdown() },
            ShutdownSteps.Step("capture") { capture.close() },
            ShutdownSteps.Step("runtime") { runtime.close() },
        ))?.let { throw it }
    }
}

/** A generation was cancelled (shutdown began or it was retired) while it was still being built or published. */
internal class GenerationCancelledException(message: String) : CancellationException(message)

/**
 * Cancellation token of one generation. Cancelled when [GenerationLifecycle] begins shutting down or retires
 * the generation; long build / bake stages poll it so nothing is bound, published or written afterwards.
 */
class GenerationToken internal constructor() {
    @Volatile
    var isCancelled: Boolean = false
        private set

    internal fun cancel() {
        isCancelled = true
    }

    /** Throws [GenerationCancelledException] once cancelled; call it before every stage with side effects. */
    fun check(stage: String) {
        if (isCancelled) throw GenerationCancelledException("YuiAtlas generation cancelled before $stage")
    }
}

/**
 * Generation slot plus the single lifecycle thread that serializes everything touching generations.
 * Bukkit-free so the handover rules are unit-tested.
 *
 * Rules:
 * - Every generation gets a [GenerationToken]; it is cancelled when shutdown begins ([beginShutdown] /
 *   [shutdown]) or when the generation is retired, so a build in progress stops at its next checkpoint and a
 *   cancelled build ([GenerationCancelledException]) completes with `null` instead of failing.
 * - [replace] closes the current generation before building the next, all on the lifecycle thread,
 *   so two generations never hold the port or the stores at the same time.
 * - [shutdown] and publishing are mutually exclusive (one lock): after [shutdown] nothing is published
 *   any more, and an instance that was still being built is closed by the lifecycle thread instead of
 *   being published. [shutdown] waits for that close, so no port outlives it.
 * - [withActive] runs on the same thread, so a command can never interleave with a generation handover:
 *   it sees either the old generation before it is closed or the new one after it was published.
 */
internal class GenerationLifecycle<T : Any>(
    threadName: String,
    /** Closes a generation; second argument is `true` once [shutdown] has begun. Must not throw. */
    private val closeGeneration: (T, Boolean) -> Unit,
) {
    private val executor: ExecutorService = Executors.newSingleThreadExecutor(ChunkSnapshotAdapter.daemonFactory(threadName))
    private val lock = Any()

    @Volatile
    private var closed = false

    @Volatile
    private var slot: T? = null

    /** Token of the generation being built or active; guarded by [lock]. */
    private var token: GenerationToken? = null
    private var requested = 0L
    // Unlike lock, this gate can be held across IO. Cancellation never waits for it.
    private val handover = Any()

    /** The published generation; `null` once shutdown has begun (even before the old one is closed). */
    val active: T? get() = if (closed) null else slot

    val isShutdown: Boolean get() = closed

    /**
     * Retires the current generation, then [build]s and publishes the next one and calls [published]
     * with it. Completes with `null` (nothing published) when shutdown won the race or [build] observed
     * its cancelled token.
     */
    fun replace(build: (GenerationToken) -> T, published: (T) -> Unit = {}): CompletableFuture<T?> = synchronized(lock) {
        if (closed) return CompletableFuture.completedFuture(null)
        if (slot == null) token?.cancel() // supersede an unpublished build immediately
        val request = ++requested
        submit {
            synchronized(lock) { if (closed || requested != request) return@submit null }
            synchronized(handover) { retire() }
            val current = synchronized(lock) {
                if (closed || requested != request) null else GenerationToken().also { token = it }
            } ?: return@submit null
            // Construction can migrate stores and commit the shared bake cache. Keep the same
            // barrier through publication or disposal, even before a slot exists.
            synchronized(handover) {
                val next = try {
                    current.check("building")
                    build(current)
                } catch (e: GenerationCancelledException) {
                    return@submit null // build cleaned up after itself
                }
                val ok = synchronized(lock) {
                    if (closed || current.isCancelled) false else {
                        slot = next
                        true
                    }
                }
                if (!ok) {
                    closeGeneration(next, closed)
                    return@submit null
                }
                if (!current.isCancelled) published(next)
                next
            }
        }
    }

    /**
     * First step of a plugin disable: stops publishing and cancels the generation token right away, so a
     * build in progress stops at its next checkpoint and readers see no active generation. [shutdown]
     * still has to be called to close the generation and stop the lifecycle thread.
     */
    fun beginShutdown() {
        synchronized(lock) {
            closed = true
            token?.cancel()
        }
    }

    /**
     * Runs [action] on the lifecycle thread with the generation that is active *there and then*
     * (`null` when none is running or after [shutdown]).
     */
    fun <R> withActive(action: (T?) -> R): CompletableFuture<R> = submit { synchronized(handover) { action(active) } }

    /**
     * Stops publication, waits for in-progress writes/build disposal and closes the active generation.
     * Only the remaining executor tail is bounded by [awaitSeconds]; false means it did not terminate.
     */
    fun shutdown(awaitSeconds: Long = 30): Boolean {
        beginShutdown()
        executor.shutdown()
        // Do not hand off the files while a command or detached writer is still committing.
        // In-progress builds observe cancellation at checkpoints; only the executor tail is timed.
        synchronized(handover) { retire() }
        return try {
            // Never interrupt lifecycle IO or silently drop queued command futures.
            executor.awaitTermination(awaitSeconds, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    private fun retire() {
        val old = synchronized(lock) {
            token?.cancel()
            token = null
            slot.also { slot = null }
        } ?: return
        closeGeneration(old, closed)
    }

    private fun <R> submit(task: () -> R): CompletableFuture<R> {
        val future = CompletableFuture<R>()
        try {
            executor.execute {
                try {
                    future.complete(task())
                } catch (t: Throwable) {
                    future.completeExceptionally(t)
                }
            }
        } catch (e: RejectedExecutionException) {
            future.completeExceptionally(IllegalStateException("YuiAtlas lifecycle is shut down", e))
        }
        return future
    }
}

/**
 * Owns runtime generations. Every start / reload / stop and every command that mutates generation
 * state runs on one private lifecycle thread (see [GenerationLifecycle]), so generations never
 * overlap: the previous instance is fully closed (port released, stores flushed) before the next one
 * is built. All construction and startup IO happens on that thread.
 */
class PaperRuntimeHost(
    private val plugin: YuiAtlasPlugin,
    private val extensions: AtlasExtensions,
    private var firstPublication: (() -> Unit)? = null,
) {
    private val generations = AtomicLong()
    private val bakeGate = BakedResourceManager.CacheDir()
    private val lifecycle = GenerationLifecycle<ActiveAtlas>("YuiAtlas-Lifecycle") { old, _ -> closeGeneration(old) }

    /** The published generation; a racy snapshot for read-only callers (listeners, tab completion). */
    val active: ActiveAtlas? get() = lifecycle.active

    /** Dirty marks and interrupted scans that outlive a generation; the listener marks through it. */
    internal val pendingWork = PendingWork(plugin.dataFolder.toPath().resolve("pending.json"),
        { plugin.logger.warning(it) }) { active?.pending }

    /** Last parsed port, including during a handover. Never lazy-load Bukkit config from a region. */
    @Volatile
    internal var configuredPort = AtlasConfig.DEFAULT_PORT
        private set

    /**
     * Starts (or replaces) the runtime. Must be called on a server thread that may read world state
     * (main thread on Paper, global region thread on Folia); the heavy part runs in the background.
     * Completes with `null` when the host was shut down before the new generation could be published.
     *
     * @param serverStart `true` only for the start from `onEnable`; enables `render.initial-scan-on-start`.
     */
    fun start(serverStart: Boolean = false): CompletableFuture<ActiveAtlas?> {
        if (lifecycle.isShutdown) return CompletableFuture.completedFuture(null)
        val infos = plugin.server.worlds.map(PaperWorldInfo::of)
        return lifecycle.replace(build = { token -> build(infos, token) }, published = { announce(it, serverStart) })
    }

    /**
     * Runs [action] on the lifecycle thread against the generation active at that moment, serialized
     * with every generation handover. Use it for commands that write generation-owned files
     * (e.g. `markers.json`) so an old generation can never overwrite what a newer one loaded.
     */
    fun <R> withActive(action: (ActiveAtlas?) -> R): CompletableFuture<R> = lifecycle.withActive(action)

    /**
     * Builds one generation on the lifecycle thread. [token] is polled before every stage with side effects
     * (config files, store directories, capture pool, runtime / stores, resource bake, HTTP bind, publish), so
     * a disable or reload that begins meanwhile stops the build and releases whatever it already opened.
     */
    private fun build(infos: List<PaperWorldInfo>, token: GenerationToken): ActiveAtlas {
        val gen = generations.incrementAndGet()
        val log = plugin.logger
        val warn: (String) -> Unit = { log.warning(it) }
        val data = plugin.dataFolder.toPath()

        var capture: ChunkSnapshotAdapter? = null
        var runtime: AtlasRuntime? = null
        try {
            token.check("loading config")
            plugin.saveDefaultConfig()
            plugin.reloadConfig()
            val config = AtlasConfig.parse(plugin.config, data, warn)
            configuredPort = config.web.port
            token.check("opening world stores")
            val worlds = PaperWorldSet.build(infos, config, data, warn, { text, t -> log.log(Level.SEVERE, text, t) }, token)
            if (worlds.worlds.isEmpty() && worlds.failedByUuid.isEmpty()) log.warning("没有启用任何世界，地图将为空")

            token.check("starting chunk capture")
            val adapter = ChunkSnapshotAdapter(plugin, config.render.workerThreads, resolveWorld = { id ->
                worlds.uuidById[id]?.let { plugin.server.getWorld(it) }
            })
            capture = adapter
            runtime = AtlasRuntime(
                data = data,
                version = plugin.pluginMeta.version,
                serverName = plugin.server.name,
                avatarUrl = config.live.avatarUrl,
                title = config.web.title,
                ui = config.web.ui,
                healthSource = if (config.web.enabled && config.web.ui.features.healthMonitor) {
                    PaperHealthSource(plugin, worlds.idByUuid, config.web.ui.health.showRegions, warn)
                } else null,
                explorerSettings = config.explorer,
                worlds = worlds.worlds,
                threads = config.render.workerThreads,
                flushSeconds = config.render.flushIntervalSeconds,
                compactRatio = config.render.compactDeadRatio,
                capture = adapter::capture,
                vanilla = config.resources.vanillaJar,
                packs = config.resources.resourcePacks,
                warn = warn,
                extensions = extensions,
                bakeGate = bakeGate,
                cancelled = token::isCancelled,
            )
            val web = config.web
            runtime.start(web.bind, web.port, web.corsOrigins, web.apiToken, web.staticOverrideDir, web.enabled,
                web.frameAncestors)
            token.check("publishing")
            return ActiveAtlas(gen, runtime, config, worlds, adapter)
        } catch (t: Throwable) {
            if (t is GenerationCancelledException) {
                log.info("YuiAtlas generation $gen was cancelled while starting (${t.message})")
            } else {
                log.log(Level.SEVERE, "YuiAtlas failed to start", t)
            }
            val shuttingDown = lifecycle.isShutdown
            if (shuttingDown) {
                closeQuietly(t) { runtime?.pipeline?.beginShutdown() }
                closeQuietly(t) { capture?.close() }
            }
            closeQuietly(t) { runtime?.close() }
            if (!shuttingDown) closeQuietly(t) { capture?.close() }
            throw t
        }
    }

    /** Runs on the lifecycle thread right after [next] was published. */
    private fun announce(next: ActiveAtlas, serverStart: Boolean) {
        firstPublication?.invoke()
        firstPublication = null
        val log = plugin.logger
        val keys = next.worlds.worlds.keys
        val interrupted = pendingWork.handOver(next.pending)
        if (serverStart && next.config.render.initialScanOnStart) {
            for (id in keys) {
                if (!next.runtime.pipeline.scan(id)) log.warning("YuiAtlas initial scan of $id was not started")
            }
            log.info("YuiAtlas initial scan started for $keys")
            for (name in interrupted.keys) log.warning("世界 $name 的全量扫描上次没有完成，本次启动已自动重新扫描")
        } else {
            for ((name, id) in interrupted) log.warning("世界 $name 的全量扫描上次没有完成，执行 /yuiatlas render $id 重新扫描")
        }
        val web = next.config.web
        if (web.enabled) log.info("YuiAtlas web map listening on ${web.bind}:${next.runtime.localPort}, worlds: $keys")
        else log.info("YuiAtlas started without web server, worlds: $keys")
    }

    private fun closeGeneration(old: ActiveAtlas) {
        try {
            old.close()
        } catch (t: Throwable) {
            plugin.logger.log(Level.WARNING, "YuiAtlas failed to stop runtime generation ${old.generation}", t)
        }
        pendingWork.collect(old.pending)
    }

    private inline fun closeQuietly(primary: Throwable, action: () -> Unit) {
        try {
            action()
        } catch (c: Throwable) {
            primary.addSuppressed(c)
        }
    }

    /**
     * First step of onDisable: no generation is published or visible any more and a build in progress
     * stops at its next checkpoint. Cheap and non-blocking; [shutdown] does the closing.
     */
    fun beginShutdown() {
        lifecycle.beginShutdown()
        pendingTasks.close()
    }

    internal val pendingTasks = PendingFoliaTasks()

    private val drain = HotUnloadDrain {
        check(lifecycle.shutdown(30)) { "YuiAtlas lifecycle tasks did not finish in time" }
    }

    fun prepareHotUnload(): CompletableFuture<Void> = drain.prepare()

    /**
     * Normal disable starts the same drain. Never hand a still-writing store to a replacement. The pending work is
     * saved last, so it includes marks made while a hot unload was draining; that wait is bounded.
     */
    fun shutdown() {
        try {
            drain.finish()
        } finally {
            pendingWork.saveWithin(PENDING_SAVE_MILLIS)
        }
    }

    private companion object {
        const val PENDING_SAVE_MILLIS = 5_000L
    }
}

/**
 * Only the reloader's view may time out. Cancelling a store commit or treating a timed-out future as
 * the actual close barrier would allow two generations to write the same files. No common-pool task
 * or server scheduler is needed to make progress while the global region waits.
 */
internal class HotUnloadDrain(private val timeoutMillis: Long = 2_300, private val close: () -> Unit) {
    private val completion by lazy {
        CompletableFuture.runAsync({ close() }) { task ->
            Thread.ofVirtual().inheritInheritableThreadLocals(false).name("YuiAtlas-unload").start(task)
        }
    }
    private val bounded by lazy { completion.copy().orTimeout(timeoutMillis, TimeUnit.MILLISECONDS) }

    fun prepare(): CompletableFuture<Void> = bounded
    fun finish() { completion.join() }
}
