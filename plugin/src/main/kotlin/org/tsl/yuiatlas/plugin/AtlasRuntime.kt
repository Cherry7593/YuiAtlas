package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VmapReader
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import org.tsl.yuiatlas.core.vmap.WorldView
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Internal handles are intentionally separate from all wire DTOs. */
data class AtlasWorld(val id: String, val displayName: String, val dimension: Dimension, val spawn: List<Double>,
                      val folder: Path, val store: WorldMapStore, val deepCaves: Boolean, val netherCeilingY: Int)
data class WorldStat(val id: String, val displayName: String, val dimension: String, val spawn: List<Double>,
                     val etag: String, val generation: Long, val superChunkCount: Int, val fileSize: Long, val updatedAt: Long)
data class LivePlayer(val uuid: String, val name: String, val world: String, val x: Double, val y: Double,
                      val z: Double, val yaw: Float, val pitch: Float)
private data class Weather(val time: Long, val raining: Boolean, val thundering: Boolean)

/**
 * One runtime generation, constructed and started on the lifecycle worker, not a game thread.
 *
 * [cancelled] is the generation token: once it (or [close]) fires, [start] stops at its next stage, nothing is
 * published to clients any more and the resource bake neither publishes nor writes the shared cache.
 */
class AtlasRuntime(private val data: Path, private val version: String, private val serverName: String,
                   private val worlds: Map<String, AtlasWorld>, threads: Int, flushSeconds: Long, compactRatio: Double,
                   capture: (String, Int, Int) -> CompletableFuture<ChunkData?>, vanilla: Path?, packs: List<Path>,
                   private val warn: (String) -> Unit,
                   private val extensions: AtlasExtensions = AtlasExtensions(),
                   bakeGate: BakedResourceManager.CacheDir = BakedResourceManager.CacheDir(),
                   private val avatarUrl: String = "",
                   private val title: String = "",
                   private val ui: WebUi = WebUi(),
                   private val healthSource: HealthSource? = null,
                   private val explorerSettings: ExplorerSettings = ExplorerSettings(),
                   private val cancelled: () -> Boolean = { false }) : AtlasApi, AutoCloseable {
    @Volatile private var closed = false
    private val json = com.google.gson.GsonBuilder().serializeNulls().create()
    private val resources = BakedResourceManager(data, vanilla, packs, warn, bakeGate, ::stale)
    private val states = ConcurrentHashMap.newKeySet<String>()
    // Sharded palettes are append-only for this runtime. Written during startup and serialized publications only.
    private val indexedStates = HashMap<String, Int>()
    private val stats = ConcurrentHashMap<String, WorldStat>()
    private val weather = ConcurrentHashMap<String, Weather>()
    /** Last published (immutable) [WorldView.shards] per world; a changed etag marks a dirty shard (also after a compaction). */
    private val shardMetas = ConcurrentHashMap<String, Map<Pair<Int, Int>, ShardMeta>>()
    @Volatile private var online: List<LivePlayer> = emptyList()
    @Volatile private var http: AtlasHttpServer? = null
    /** Latest immutable report; null until the first sample. Only written by [healthMonitor]'s thread. */
    @Volatile private var health: ServerHealth? = null
    @Volatile private var healthMonitor: HealthMonitor? = null
    /** Null unless `explorer.enabled`; then nothing is scanned, stored or served. */
    @Volatile private var explorerService: ExplorerService? = null
    /** 2D 俯视瓦片：后台低优先级线程生成，缓存落在 `data/overview/<world>/` */
    private val overviewTiles = OverviewService(data.resolve("overview"), warn = warn)
    private val packWatch = Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().inheritInheritableThreadLocals(false).daemon().name("YuiAtlas-resources").factory())
    val markerStore: MarkerStore = MarkerStore(data.resolve("markers.json"), ::markersChanged)
    val pipeline = MapPipeline(worlds, threads, flushSeconds, compactRatio, capture, ::published, warn)
    /** Worlds with a pending `marker_sets_updated`: bursts of API writes within [MARKER_SETS_DEBOUNCE_MS] become one push. */
    private val pendingSets = ConcurrentHashMap.newKeySet<String>()
    private val onMarkerSets: (String) -> Unit = ::markerSetsChanged
    val wsCount get() = http?.wsCount ?: 0
    val localPort get() = http?.localPort ?: -1

    /** `true` once this generation was closed or its token was cancelled (disable / reload). */
    private fun stale() = closed || cancelled()
    private fun checkLive(stage: String) {
        if (stale()) throw GenerationCancelledException("YuiAtlas generation cancelled before $stage")
    }

    /** Throws [GenerationCancelledException] when the generation is cancelled between stages; the caller then [close]s. */
    fun start(bind: String, port: Int, cors: List<String>, token: String, staticDir: Path?, enabled: Boolean,
              frameAncestors: List<String> = AtlasConfig.DEFAULT_FRAME_ANCESTORS) {
        for (w in worlds.values) {
            checkLive("inspecting world ${w.id}")
            try { inspect(w) } catch (_: NoSuchFileException) {
                checkLive("initializing world ${w.id}")
                w.store.putAll(emptyList()); inspect(w)
            }
        }
        checkLive("baking resources")
        resources.refresh(states.toSet())
        if (explorerSettings.enabled) {
            checkLive("opening the explorer index")
            explorerService = ExplorerService(worlds, data.resolve("explorer"), explorerSettings, ExplorerLabels.load(data, warn), warn)
        }
        checkLive("binding HTTP")
        if (enabled) {
            // Assigned before start() so close() always releases a bound port.
            val server = AtlasHttpServer(bind, port, cors, token, staticDir, this, frameAncestors = frameAncestors)
            http = server
            server.start()
        }
        checkLive("starting the pipeline")
        extensions.attach(onMarkerSets)
        pipeline.start()
        explorerService?.start()
        if (enabled && ui.features.healthMonitor && healthSource != null) {
            healthMonitor = HealthMonitor(ui.health.sampleIntervalSeconds, healthSource, warn, ::publishHealth).also { it.start() }
        }
        if (enabled) for (w in worlds.values) (w.store as? ShardedVmapStore)?.let { overviewTiles.warm(w.id, it) }
        packWatch.scheduleWithFixedDelay({
            if (stale()) return@scheduleWithFixedDelay
            try { resources.refresh(states.toSet()) } catch (e: Exception) { warn("Resource refresh failed: ${e.javaClass.simpleName}") }
        }, 30, 30, TimeUnit.SECONDS)
    }

    /** Sharded stores use the cheap [WorldView] (no world-level virtual snapshot); the legacy store reads its snapshot. */
    private fun inspect(w: AtlasWorld): WorldStat {
        val store = w.store
        if (store is ShardedVmapStore) return inspect(w, store.view())
        return store.snapshot { s ->
            states.addAll(VmapReader(s.length, s::read).readPalette().blockStates)
            WorldStat(w.id, w.displayName, w.dimension.name.lowercase(), w.spawn, s.etag, s.header.generation,
                s.header.indexCount / 5, s.length, s.updatedAt).also { stats[w.id] = it }
        }
    }
    private fun inspect(w: AtlasWorld, v: WorldView): WorldStat {
        val names = v.palette.blockStates
        val from = indexedStates.put(w.id, names.size) ?: 0
        if (from < names.size) states.addAll(names.subList(from, names.size))
        shardMetas.putIfAbsent(w.id, v.shards)
        return WorldStat(w.id, w.displayName, w.dimension.name.lowercase(), w.spawn, v.etag, v.generation,
            v.totalSuperChunks, v.totalFileBytes, v.updatedAt).also { stats[w.id] = it }
    }
    /** Pipeline callback; dropped once the generation is closed or cancelled (no late publication after a handover). */
    @Synchronized private fun published(world: String, chunks: List<Pair<Int, Int>>) {
        if (stale()) return
        val w = worlds.getValue(world)
        val store = w.store
        // Pack changes have their own watcher. No filesystem walk or fingerprint for an ordinary terrain update.
        val known = states.size
        if (store !is ShardedVmapStore) {
            val s = inspect(w)
            if (states.size != known) resources.refresh(states.toSet())
            if (wsCount == 0) return
            emit("map_updated", "world" to world, "etag" to s.etag, "generation" to s.generation,
                "superChunks" to chunks.map { listOf(it.first, it.second) })
            return
        }
        val view = store.view()
        val now = view.shards
        val before = shardMetas.put(world, now)
        val s = inspect(w, view)
        if (states.size != known) resources.refresh(states.toSet())
        if (wsCount == 0) return
        // Dirty shards: those of the reported superchunks plus any shard whose etag changed (compaction, partial write).
        val dirty = sortedSetOf<Pair<Int, Int>>(compareBy({ it.first }, { it.second }))
        for ((sx, sz) in chunks) dirty += Math.floorDiv(sx, SHARD_SPAN) to Math.floorDiv(sz, SHARD_SPAN)
        for ((k, m) in now) if (before?.get(k)?.etag != m.etag) dirty += k
        dirty.retainAll(now.keys) // a shard that no longer exists has nothing to refetch
        emit("map_updated", "world" to world, "etag" to s.etag, "generation" to s.generation,
            "paletteEtag" to view.paletteEtag,
            "superChunks" to chunks.map { listOf(it.first, it.second) },
            "shards" to dirty.map { k ->
                val m = now.getValue(k)
                mapOf("x" to k.first, "z" to k.second, "etag" to m.etag, "count" to m.count)
            })
    }
    private fun emit(type: String, vararg fields: Pair<String, Any>) {
        if (stale()) return
        http?.broadcastJson { json.toJson(mapOf("type" to type, *fields)) }
    }
    private fun markersChanged(world: String) {
        if (wsCount > 0) emit("markers_updated", "world" to world, "markers" to markerStore.list(world))
    }
    private fun markerSetsChanged(world: String) {
        if (world !in worlds || !pendingSets.add(world)) return
        try {
            packWatch.schedule({
                pendingSets.remove(world)
                emit("marker_sets_updated", "world" to world)
            }, MARKER_SETS_DEBOUNCE_MS, TimeUnit.MILLISECONDS)
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            pendingSets.remove(world) // closing
        }
    }
    /** With `web.features.players` off nothing is ever stored, so no route or push can expose a position or count. */
    fun updatePlayers(players: List<LivePlayer>) {
        if (stale() || !ui.features.players) return
        val next = players.filter { it.world in worlds }.sortedBy { it.uuid }
        if (next != online) { online = next; emit("players", "players" to next) }
    }
    fun updateWorld(id: String, time: Long, raining: Boolean, thundering: Boolean) {
        if (stale()) return
        val next = Weather(time, raining, thundering)
        if (id in worlds && weather.put(id, next) != next) emit("world_state", "world" to id, "time" to time,
            "raining" to raining, "thundering" to thundering)
    }
    /** Runs on the monitor thread, never on a server or request thread. */
    private fun publishHealth(sample: HealthSample) {
        if (stale()) return
        val report = ServerHealth.of(sample, online, worlds.mapValues { it.value.displayName }, ui.health.showRegions,
            System.currentTimeMillis())
        health = report
        emit("server_health", "health" to report)
    }
    private fun currentHealth(): ServerHealth? =
        if (ui.features.healthMonitor) health ?: ServerHealth.pending(online.size) else null
    fun worldStats() = stats.values.sortedBy { it.id }
    override fun baked() = resources.current()
    override fun map(world: String) = worlds[world]?.store
    override fun markers(world: String) = worlds[world]?.let { json.toJson(markerStore.list(world)) }
    override fun markerSets(world: String) = if (world in worlds) extensions.markerSets.body(world) else null
    override fun extManifest() = extensions.web.manifest()
    override fun extAsset(namespace: String, path: String) = extensions.web.asset(namespace, path)
    override fun overview() = overviewTiles
    override fun explorer() = explorerService
    override fun players(): String = json.toJson(online)
    override fun health(): String? = currentHealth()?.let(json::toJson)
    private val featuresMeta = ui.features.run {
        mapOf("globalSearch" to globalSearch, "themeToggle" to themeToggle, "localeToggle" to localeToggle,
            "altitude" to altitude, "stats" to stats, "coordsCopy" to coordsCopy, "players" to players,
            "markers" to markers, "healthMonitor" to healthMonitor, "healthShowRegions" to ui.health.showRegions) +
            // Left out while off, so nothing tells visitors that the server has such an index.
            if (explorerSettings.enabled) mapOf("explorer" to true) else emptyMap()
    }
    override fun meta(): String = json.toJson(mapOf("version" to version, "serverName" to serverName,
        "title" to title, "avatarUrl" to avatarUrl, "locale" to ui.locale, "theme" to ui.theme,
        "logoUrl" to ui.logoUrl, "accentColor" to ui.accentColor, "healthEnabled" to ui.features.healthMonitor,
        "features" to featuresMeta, "resourcesHash" to baked().hash, "worlds" to worldStats(), "onlinePlayers" to online.size,
        "timeMs" to System.currentTimeMillis()))
    override fun status(): String = pipeline.progress().let { progress ->
        json.toJson(mapOf("running" to progress.running, "version" to version, "queueSize" to progress.queueSize,
            "pipeline" to progress, "worlds" to worldStats(), "wsCount" to wsCount, "resourcePacks" to resources.packNames))
    }
    override fun snapshot(): String = json.toJson(buildMap {
        put("type", "snapshot")
        put("version", version)
        put("players", online)
        put("worlds", worlds.keys.associateWith { weather[it] ?: Weather(0, false, false) })
        put("markers", worlds.keys.associateWith(markerStore::list))
        currentHealth()?.let { put("health", it) }
    })

    /**
     * Bounded; every executor is shut down even if an earlier step throws or the wait is interrupted.
     * Marks the generation closed first, so late pipeline / live callbacks and a running bake publish nothing.
     */
    override fun close() {
        closed = true
        ShutdownSteps.run(listOf(
            ShutdownSteps.Step("detach") { extensions.detach(onMarkerSets) },
            ShutdownSteps.Step("stop health monitor") { healthMonitor?.stop() },
            ShutdownSteps.Step("stop refresh") { packWatch.shutdown() },
            ShutdownSteps.Step("stop scans and captures") { pipeline.beginShutdown() },
            ShutdownSteps.Step("stop explorer scan") { explorerService?.beginShutdown() },
            ShutdownSteps.Step("stop overview jobs") { overviewTiles.beginShutdown() },
            ShutdownSteps.Step("HTTP") { try { http?.close() } finally { http = null } },
            ShutdownSteps.Step("pipeline") { pipeline.close() },
            ShutdownSteps.Step("overview") { overviewTiles.close() },
            ShutdownSteps.Step("explorer") { explorerService?.close() },
            ShutdownSteps.Step("health monitor") { healthMonitor?.close() },
            ShutdownSteps.Step("refresh drain") {
                try {
                    if (!packWatch.awaitTermination(10, TimeUnit.SECONDS)) warn("YuiAtlas resources: a refresh is still running at shutdown")
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            },
            ShutdownSteps.Step("bake") {
                if (!resources.close()) warn("YuiAtlas resources: a bake is still running at shutdown; its result is discarded")
            },
        ))?.let { throw it }
    }

    private companion object {
        const val MARKER_SETS_DEBOUNCE_MS = 250L
    }
}
