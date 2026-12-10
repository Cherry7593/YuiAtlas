package org.tsl.yuiatlas.plugin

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
    /**
     * Closes the runtime (HTTP port, pipeline, stores) and the chunk capture.
     *
     * On a reload ([shuttingDown] = `false`) region threads keep ticking, so the pipeline may finish its
     * last flush with live snapshots before capture closes. On plugin shutdown region threads may never
     * run the snapshot tasks again, so capture closes first and fails pending captures immediately
     * (the pipeline then falls back to region files) instead of waiting for the capture timeout.
     */
    fun close(shuttingDown: Boolean = false) {
        if (shuttingDown) {
            try {
                capture.close()
            } finally {
                runtime.close()
            }
        } else {
            try {
                runtime.close()
            } finally {
                capture.close()
            }
        }
    }
}

/**
 * Generation slot plus the single lifecycle thread that serializes everything touching generations.
 * Bukkit-free so the handover rules are unit-tested.
 *
 * Rules:
 * - [replace] closes the current generation before building the next, all on the lifecycle thread,
 *   so two generations never hold the port or the stores at the same time.
 * - [shutdown] and publishing are mutually exclusive (one lock): after [shutdown] nothing is published
 *   any more, and an instance that was still being built is closed by the lifecycle thread instead of
 *   being published. [shutdown] waits (bounded) for that close, so no port outlives it.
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
    var active: T? = null
        private set

    val isShutdown: Boolean get() = closed

    /**
     * Retires the current generation, then [build]s and publishes the next one and calls [published]
     * with it. Completes with `null` (nothing published) when [shutdown] won the race.
     */
    fun replace(build: () -> T, published: (T) -> Unit = {}): CompletableFuture<T?> {
        if (closed) return CompletableFuture.completedFuture(null)
        return submit {
            if (closed) return@submit null
            retire()
            if (closed) return@submit null
            val next = build()
            val ok = synchronized(lock) {
                if (closed) false else {
                    active = next
                    true
                }
            }
            if (!ok) {
                closeGeneration(next, true)
                return@submit null
            }
            published(next)
            next
        }
    }

    /**
     * Runs [action] on the lifecycle thread with the generation that is active *there and then*
     * (`null` when none is running or after [shutdown]).
     */
    fun <R> withActive(action: (T?) -> R): CompletableFuture<R> = submit { action(if (closed) null else active) }

    /**
     * Stops publishing, closes the active generation on the calling thread and waits up to
     * [awaitSeconds] for queued lifecycle work (which now sees the shutdown and closes whatever it
     * built). Returns `false` when the lifecycle thread did not finish in time.
     */
    fun shutdown(awaitSeconds: Long = 30): Boolean {
        val old = synchronized(lock) {
            closed = true
            active.also { active = null }
        }
        try {
            old?.let { closeGeneration(it, true) }
        } finally {
            executor.shutdown()
        }
        return try {
            if (executor.awaitTermination(awaitSeconds, TimeUnit.SECONDS)) true
            else {
                executor.shutdownNow()
                executor.awaitTermination(5, TimeUnit.SECONDS)
            }
        } catch (e: InterruptedException) {
            executor.shutdownNow()
            Thread.currentThread().interrupt()
            false
        }
    }

    private fun retire() {
        val old = synchronized(lock) { active.also { active = null } } ?: return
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
class PaperRuntimeHost(private val plugin: YuiAtlasPlugin, private val extensions: AtlasExtensions) {
    private val generations = AtomicLong()
    private val lifecycle = GenerationLifecycle<ActiveAtlas>("YuiAtlas-Lifecycle", ::closeGeneration)

    /** The published generation; a racy snapshot for read-only callers (listeners, tab completion). */
    val active: ActiveAtlas? get() = lifecycle.active

    @Volatile
    var lastError: String? = null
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
        return lifecycle.replace(build = { build(infos) }, published = { announce(it, serverStart) })
    }

    /**
     * Runs [action] on the lifecycle thread against the generation active at that moment, serialized
     * with every generation handover. Use it for commands that write generation-owned files
     * (e.g. `markers.json`) so an old generation can never overwrite what a newer one loaded.
     */
    fun <R> withActive(action: (ActiveAtlas?) -> R): CompletableFuture<R> = lifecycle.withActive(action)

    private fun build(infos: List<PaperWorldInfo>): ActiveAtlas {
        val gen = generations.incrementAndGet()
        val log = plugin.logger
        val warn: (String) -> Unit = { log.warning(it) }
        val data = plugin.dataFolder.toPath()

        var capture: ChunkSnapshotAdapter? = null
        var runtime: AtlasRuntime? = null
        try {
            plugin.saveDefaultConfig()
            plugin.reloadConfig()
            val config = AtlasConfig.parse(plugin.config, data, warn)
            val worlds = PaperWorldSet.build(infos, config, data, warn)
            if (worlds.worlds.isEmpty()) log.warning("没有启用任何世界，地图将为空")

            val adapter = ChunkSnapshotAdapter(plugin, config.render.workerThreads, resolveWorld = { id ->
                worlds.uuidById[id]?.let { plugin.server.getWorld(it) }
            })
            capture = adapter
            runtime = AtlasRuntime(
                data = data,
                version = plugin.pluginMeta.version,
                serverName = plugin.server.name,
                worlds = worlds.worlds,
                threads = config.render.workerThreads,
                flushSeconds = config.render.flushIntervalSeconds,
                compactRatio = config.render.compactDeadRatio,
                capture = adapter::capture,
                vanilla = config.resources.vanillaJar,
                packs = config.resources.resourcePacks,
                warn = warn,
                extensions = extensions,
            )
            val web = config.web
            runtime.start(web.bind, web.port, web.corsOrigins, web.apiToken, web.staticOverrideDir, web.enabled)
            return ActiveAtlas(gen, runtime, config, worlds, adapter)
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            log.log(Level.SEVERE, "YuiAtlas failed to start", t)
            val shuttingDown = lifecycle.isShutdown
            if (shuttingDown) closeQuietly(t) { capture?.close() }
            closeQuietly(t) { runtime?.close() }
            if (!shuttingDown) closeQuietly(t) { capture?.close() }
            throw t
        }
    }

    /** Runs on the lifecycle thread right after [next] was published. */
    private fun announce(next: ActiveAtlas, serverStart: Boolean) {
        lastError = null
        val log = plugin.logger
        val keys = next.worlds.worlds.keys
        if (serverStart && next.config.render.initialScanOnStart) {
            for (id in keys) {
                if (!next.runtime.pipeline.scan(id)) log.warning("YuiAtlas initial scan of $id was not started")
            }
            log.info("YuiAtlas initial scan started for $keys")
        }
        val web = next.config.web
        if (web.enabled) log.info("YuiAtlas web map listening on ${web.bind}:${next.runtime.localPort}, worlds: $keys")
        else log.info("YuiAtlas started without web server, worlds: $keys")
    }

    private fun closeGeneration(old: ActiveAtlas, shuttingDown: Boolean) {
        try {
            old.close(shuttingDown)
        } catch (t: Throwable) {
            plugin.logger.log(Level.WARNING, "YuiAtlas failed to stop runtime generation ${old.generation}", t)
        }
    }

    private inline fun closeQuietly(primary: Throwable, action: () -> Unit) {
        try {
            action()
        } catch (c: Throwable) {
            primary.addSuppressed(c)
        }
    }

    /**
     * Called from onDisable: stops publishing, closes the current generation and waits for pending
     * lifecycle work (a generation still being built is closed, never published).
     */
    fun shutdown() {
        if (!lifecycle.shutdown(30)) plugin.logger.warning("YuiAtlas lifecycle tasks did not finish in time")
    }
}
