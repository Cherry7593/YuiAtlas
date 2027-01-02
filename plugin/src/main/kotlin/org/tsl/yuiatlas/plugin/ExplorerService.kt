package org.tsl.yuiatlas.plugin

import java.nio.file.Path
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** Where one world's index stands; only shown to administrators, so the totals include hidden ids. */
class ExplorerWorldStatus(
    val world: String,
    /** null when the index file could not be opened or read. */
    val totals: Totals?,
    val complete: Boolean,
    val state: State,
    val regionsDone: Int,
    val regionsTotal: Int,
) {
    enum class State { IDLE, QUEUED, SCANNING }
    class Totals(val regions: Int, val structures: Long, val structureTypes: Int, val biomeTypes: Int, val damagedRegions: Int)
}

/**
 * Structure and biome search of one runtime generation. Exists only while `explorer.enabled` is on.
 *
 * One minimum-priority daemon thread does all scanning and writing, one world after another: a full catch-up right
 * after [start] (so an existing map needs no re-render) and then a pass every [updateSeconds] that only opens region
 * files the server saved meanwhile. It reads files directly and never touches a region thread.
 *
 * Every id leaves this class through [World.catalog] and [World.find], which drop hidden ones.
 */
class ExplorerService internal constructor(
    worlds: Map<String, AtlasWorld>,
    dir: Path,
    settings: ExplorerSettings,
    private val labels: ExplorerLabels,
    private val warn: (String) -> Unit,
    private val updateSeconds: Long = UPDATE_SECONDS,
) : AutoCloseable {
    private val visibility = ExplorerVisibility(settings)
    private val configTag = HttpEncoding.digestTag("$settings\n${labels.digest}".toByteArray())
    private val worlds: Map<String, World>
    private val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor(
        Thread.ofPlatform().inheritInheritableThreadLocals(false).daemon().priority(Thread.MIN_PRIORITY).name("YuiAtlas-explorer").factory(),
    )
    private val closing = AtomicBoolean()
    private val drained = AtomicBoolean()
    private val current = AtomicReference<Pass?>()

    /** Set by [stop]; automatic updates resume with the next [scan] or a reload. */
    @Volatile
    var paused = false
        private set

    val scanning: Boolean get() = current.get() != null

    init {
        this.worlds = worlds.mapValues { (id, world) ->
            val index = try {
                ExplorerIndex(dir.resolve("$id.db"))
            } catch (e: ClassNotFoundException) {
                warn("当前服务端没有自带 SQLite，世界 $id 的群系与结构搜索无法使用")
                null
            } catch (e: Exception) {
                unusable(id, e)
            } catch (e: LinkageError) {
                unusable(id, e)
            }
            World(world, index)
        }
    }

    private fun unusable(id: String, e: Throwable): ExplorerIndex? {
        warn("群系与结构索引 explorer/$id.db 无法打开，该世界暂时不能搜索；停服后删除该文件可重新建立：${e.javaClass.simpleName}: ${e.message}")
        return null
    }

    private class Pass(val worlds: List<World>) {
        @Volatile var cancelled = false
    }

    /** A visible entry of the catalogue. [count] is structure starts or biome cells. */
    internal class Entry(val kind: ExplorerKind, val id: String, val name: String, val count: Long) {
        val origin = ExplorerOrigin.of(id)
    }

    internal class Listing(val entries: List<Entry>, val complete: Boolean)

    internal inner class World(val world: AtlasWorld, val index: ExplorerIndex?) {
        @Volatile var state = ExplorerWorldStatus.State.IDLE
        @Volatile var done = 0
        @Volatile var total = 0
        /**
         * The file holds another folder's data, or that could not be ruled out yet: not served until a pass confirmed or
         * replaced it. Checked again by every pass, the folder of a running world can change.
         */
        @Volatile var foreign = try {
            index?.belongsElsewhere(regionDirectory()) == true
        } catch (_: Exception) {
            true
        }
        /** Last reported scan problem; the same one is not logged again every pass. */
        var reported: String? = null

        fun regionDirectory(): Path = WorldRegionScanner.regionDirectory(world.folder, world.dimension)

        /** Visible entries at [revision], structures first, each kind sorted by id. */
        fun catalog(revision: Long): Listing {
            val all = index!!.catalog(revision)
            fun of(kind: ExplorerKind, types: List<ExplorerIndex.TypeCount>) = types.mapNotNull {
                if (visibility.visible(kind, it.id)) Entry(kind, it.id, labels.name(kind, it.id), it.count) else null
            }
            return Listing(of(ExplorerKind.STRUCTURES, all.structures) + of(ExplorerKind.BIOMES, all.biomes), all.complete)
        }

        fun find(entry: Entry, revision: Long, x: Int, z: Int, limit: Int): List<IntArray> = when {
            !visibility.visible(entry.kind, entry.id) -> emptyList()
            entry.kind == ExplorerKind.STRUCTURES -> index!!.structures(revision, entry.id, x, z, limit)
            else -> index!!.biomes(revision, entry.id, x, z, limit)
        }

        /** Strong ETag of a response to [query] at [revision]; also changes with the hiding rules and names. */
        fun etag(revision: Long, query: String): String =
            HttpEncoding.etag("explorer-v1\n${index!!.instance}\n$revision\n$configTag\n$query".toByteArray())
    }

    /** Null for an unknown world and for one whose index cannot be used. */
    internal fun world(id: String): World? = worlds[id]?.takeIf { it.index != null && !it.foreign && !closing.get() }

    fun start() {
        try {
            executor.scheduleWithFixedDelay({ if (!paused) claim(worlds.values.toList())?.let(::run) }, 0, updateSeconds, TimeUnit.SECONDS)
        } catch (_: RejectedExecutionException) {
            // closed meanwhile
        }
    }

    /** Queues a pass over [ids] and resumes automatic updates; `false` while another pass is queued or running. */
    fun scan(ids: Collection<String>): Boolean {
        val pass = claim(ids.mapNotNull(worlds::get)) ?: return false
        paused = false
        return try {
            executor.execute { run(pass) }
            true
        } catch (_: RejectedExecutionException) {
            release(pass)
            false
        }
    }

    /** Cancels the pass in progress and pauses automatic updates; `false` when none is queued or running. */
    fun stop(): Boolean {
        val pass = current.get() ?: return false
        paused = true
        pass.cancelled = true
        return true
    }

    /** Reads the index files; not for server threads. */
    fun status(): List<ExplorerWorldStatus> = worlds.values.map { w ->
        val totals = try {
            w.index?.stats()?.let { ExplorerWorldStatus.Totals(it.regions, it.structures, it.structureTypes, it.biomeTypes, it.damagedRegions) }
        } catch (_: java.sql.SQLException) {
            null
        }
        ExplorerWorldStatus(w.world.displayName, totals, w.index?.complete == true, w.state, w.done, w.total)
    }

    private fun claim(targets: List<World>): Pass? {
        val pass = Pass(targets)
        if (closing.get() || !current.compareAndSet(null, pass)) return null
        for (w in targets) if (w.index != null) w.state = ExplorerWorldStatus.State.QUEUED
        return pass
    }

    private fun release(pass: Pass) {
        for (w in pass.worlds) w.state = ExplorerWorldStatus.State.IDLE
        current.compareAndSet(pass, null)
    }

    private fun run(pass: Pass) {
        try {
            for (w in pass.worlds) {
                val index = w.index ?: continue
                w.done = 0
                w.total = 0
                w.state = ExplorerWorldStatus.State.SCANNING
                try {
                    val dir = w.regionDirectory()
                    w.foreign = index.belongsElsewhere(dir)
                    val report = index.scan(dir, w.world.dimension, {
                        if (pass.cancelled || closing.get()) throw CancellationException()
                    }) { done, total ->
                        w.done = done
                        w.total = total
                        if (w.foreign) w.foreign = index.belongsElsewhere(dir)
                    }
                    report(w, report)
                } catch (e: CancellationException) {
                    throw e
                } catch (t: Throwable) {
                    complain(w, "世界 ${w.world.id} 的群系与结构索引更新失败，已保留原有数据：${t.javaClass.simpleName}: ${t.message}")
                }
                w.state = ExplorerWorldStatus.State.IDLE
            }
        } catch (_: CancellationException) {
            // finished regions are already committed
        } finally {
            release(pass)
        }
    }

    private fun report(w: World, r: ExplorerIndex.ScanReport) {
        val id = w.world.id
        when {
            r.outcome == ExplorerIndex.Outcome.UNREADABLE -> complain(w, "世界 $id 的区域文件夹无法读取，已保留原有的群系与结构索引：${r.problem}")
            r.failedRegions + r.failedChunks > 0 -> complain(w,
                "世界 $id 有 ${r.failedRegions} 个区域文件、${r.failedChunks} 个区块读取出错，已保留它们原有的群系与结构索引：${r.problem}")
            else -> w.reported = null
        }
    }

    private fun complain(w: World, message: String) {
        if (w.reported == message) return
        w.reported = message
        warn(message)
    }

    /** Cancels scanning without waiting; queries keep working until [close]. */
    internal fun beginShutdown() {
        closing.set(true)
    }

    /**
     * Returns only after the writing thread closed the files, however long a stalled disk takes: the next generation
     * opens the same files. Scans stop at the next chunk, so normally this is immediate.
     */
    override fun close() {
        beginShutdown()
        if (!drained.compareAndSet(false, true)) return
        executor.execute { for (w in worlds.values) runCatching { w.index?.close() } }
        executor.shutdown()
        var interrupted = false
        var warned = false
        while (true) {
            try {
                if (executor.awaitTermination(10, TimeUnit.SECONDS)) break
                if (!warned) warn("YuiAtlas explorer: still waiting for the index files to close")
                warned = true
            } catch (_: InterruptedException) {
                interrupted = true
            }
        }
        if (interrupted) Thread.currentThread().interrupt()
    }

    internal companion object {
        /** The server saves chunks every few minutes, so checking more often finds nothing new. */
        const val UPDATE_SECONDS = 300L
    }
}
