package org.tsl.yuiatlas.plugin

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Key
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.time.Duration
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * The part of one generation [PendingWork] talks to. An enabled world whose store could not be opened is listed in
 * both maps but unknown to [pipeline], which therefore refuses its marks: they wait until the store is repaired.
 */
internal class PendingTarget(
    /** Bukkit world uid -> map id of the enabled worlds. */
    val idByUuid: Map<UUID, String>,
    /** Map id -> Bukkit world name of the enabled worlds. */
    val nameById: Map<String, String>,
    /** Names of loaded worlds the config disables: their pending work is dropped. */
    val disabled: Set<String>,
    val pipeline: MapPipeline,
) {
    val idByName: Map<String, String> = nameById.entries.associate { (id, name) -> name to id }
}

/**
 * Work that outlives a generation: superchunks marked while none was active or left unrendered by the previous one,
 * and worlds whose full scan did not finish. Worlds are kept by Bukkit name, because map ids are only known to a
 * generation. Work of worlds that are not loaded or could not be opened is kept until they are back.
 *
 * [marking] and [mark] are lock-free and safe on region threads. Everything that touches [file] ([handOver] on first
 * use, [save]) must run off the server threads. The file is read once and stays on disk until [save] replaces it, so
 * a crash in between only renders its superchunks again. A damaged file is set aside and never stops the start; a
 * file that can neither be read nor set aside is never overwritten.
 *
 * @param active the published generation at that moment, `null` between two generations.
 */
internal class PendingWork(
    private val file: Path, private val warn: (String) -> Unit, private val active: () -> PendingTarget?,
) {
    private val marks = DirtySuperChunkQueue()
    private val scans: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val inFlight = AtomicInteger()
    private var loaded = false

    /** Who decides about [file] at the end: the save that publishes it, or the disable that stopped waiting. */
    private enum class Ending { OPEN, PUBLISHED, ABANDONED }
    private val ending = AtomicReference(Ending.OPEN)

    /** Runs the [mark] calls of one event against the generation active right now; [save] waits for it. May be nested. */
    inline fun marking(action: (PendingTarget?) -> Unit) {
        inFlight.incrementAndGet()
        try {
            action(active())
        } finally {
            inFlight.decrementAndGet()
        }
    }

    /**
     * Passes [key] to [target] from [marking], or keeps it for the next generation. [Key.world] is a map id of
     * [target]; without a target it is the Bukkit world name.
     */
    fun mark(target: PendingTarget?, key: Key) {
        if (target != null && target.pipeline.dirty(key)) return
        val kept = if (target == null) key else key.copy(world = target.nameById[key.world] ?: return)
        marks.add(kept)
        // A generation published since [marking] looked may already have taken the kept marks over.
        val next = active()
        if (next != null && next !== target) next.idByName[kept.world]?.let { next.pipeline.dirty(it, kept.scX, kept.scZ) }
    }

    /** Takes over what a closed generation left behind. */
    fun collect(closed: PendingTarget) {
        for (key in closed.pipeline.unrendered()) closed.nameById[key.world]?.let { marks.add(it, key.scX, key.scZ) }
        for (world in closed.pipeline.progress().worlds) {
            val name = closed.nameById[world.id] ?: continue
            when (world.scanState) {
                "idle" -> {} // no scan in this generation: an earlier interruption still stands
                "done" -> scans -= name
                else -> scans += name
            }
        }
    }

    /**
     * [handOver] on its own thread, then [report]. The lifecycle thread publishes under the lock a disable waits for
     * without bound, so it must not read [file] itself. A late run is harmless: a retired [next] refuses the marks.
     */
    fun handOverLater(next: PendingTarget, report: (Map<String, String>) -> Unit) {
        background { report(handOver(next)) }
    }

    private fun background(task: () -> Unit): Thread =
        Thread.ofVirtual().inheritInheritableThreadLocals(false).name("YuiAtlas-pending").start(task)

    /**
     * Queues the kept marks in the just published [next]. Returns its worlds (name -> map id) whose last full scan
     * was interrupted; they stay listed until a scan finishes.
     */
    @Synchronized
    fun handOver(next: PendingTarget): Map<String, String> {
        load()
        val kept = marks.drain().filter { key ->
            val id = next.idByName[key.world]
            if (id != null) !next.pipeline.dirty(id, key.scX, key.scZ) else key.world !in next.disabled
        }
        marks.addAll(kept)
        scans.removeAll(next.disabled)
        return next.idByName.filter { (name, id) -> name in scans && id in next.pipeline.worldIds }
    }

    /**
     * [save] off the calling server thread. The wait cannot be interrupted, so a replacement normally reads the
     * finished file, but it gives up after [millis]: a stalled disk must not hang the stop or a hot reload. The save
     * is then abandoned and leaves the previous file alone, because a replacement may own it by now. Only a rename
     * or delete that the system had already started can still land.
     */
    fun saveWithin(millis: Long) {
        val saving = background(::save)
        val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis)
        var interrupted = false
        var saved: Boolean
        while (true) {
            try {
                // Not CompletableFuture.orTimeout: first used here, its JVM-wide timer thread would pin this class loader.
                saved = saving.join(Duration.ofNanos(end - System.nanoTime()))
                break
            } catch (_: InterruptedException) {
                interrupted = true
            }
        }
        if (interrupted) Thread.currentThread().interrupt()
        if (saved) return
        ending.compareAndSet(Ending.OPEN, Ending.ABANDONED)
        warn("待更新区块在 $millis 毫秒内没有保存完，不再等待；重启后部分位置可能显示旧画面")
    }

    /** Replaces the file with the current state, or removes it when nothing is pending. Never throws. */
    @Synchronized
    fun save() {
        try {
            awaitMarking()
            // Also covers a start that never got published: it must not overwrite what the last run left.
            if (!load()) return warn("待更新区块未保存，保留原有文件 $file")
            val byWorld = marks.snapshot().groupBy { it.world }
            if (byWorld.isEmpty() && scans.isEmpty()) {
                if (publish()) Files.deleteIfExists(file)
                return
            }
            val worlds = JsonObject()
            for (name in byWorld.keys + scans) worlds.add(name, JsonObject().apply {
                addProperty("scan", name in scans)
                add("dirty", JsonArray().apply {
                    for (key in byWorld[name].orEmpty()) add(JsonArray(2).apply { add(key.scX); add(key.scZ) })
                })
            })
            val root = JsonObject().apply {
                addProperty("format", FORMAT)
                addProperty("version", 1)
                add("worlds", worlds)
            }
            Files.createDirectories(file.toAbsolutePath().parent)
            atomicWrite(file, root.toString().toByteArray(), ::publish)
        } catch (t: Throwable) {
            warn("待更新区块保存失败，重启后这些位置可能显示旧画面：$t")
        }
    }

    /** `false` once [saveWithin] gave up: [file] is no longer ours to change. */
    private fun publish(): Boolean = ending.updateAndGet { if (it == Ending.ABANDONED) it else Ending.PUBLISHED } == Ending.PUBLISHED

    /** Lets a region thread that is already inside [marking] finish, so its marks are part of the snapshot. */
    private fun awaitMarking() {
        val end = System.nanoTime() + MARKING_WAIT_NANOS
        while (inFlight.get() > 0) {
            if (System.nanoTime() >= end) return warn("仍有方块变化没有登记完，先保存已登记的待更新区块；重启后个别位置可能显示旧画面")
            Thread.sleep(1)
        }
    }

    /** `false` while the file could be neither read nor set aside; the next call tries again. */
    private fun load(): Boolean {
        if (loaded) return true
        val bytes = try {
            if (Files.notExists(file)) null else Files.readAllBytes(file)
        } catch (e: IOException) {
            warn("待更新区块文件 $file 暂时无法读取：$e")
            return false
        }
        if (bytes != null) try {
            parse(bytes)
        } catch (e: Exception) {
            if (ending.get() == Ending.ABANDONED) return false
            val backup = file.resolveSibling("${file.fileName}.corrupt")
            try {
                Files.move(file, backup, REPLACE_EXISTING)
            } catch (moving: IOException) {
                warn("待更新区块文件 $file 已损坏（$e），改名为 ${backup.fileName} 时失败：$moving")
                return false
            }
            warn("待更新区块文件 $file 已损坏，已忽略并改名为 ${backup.fileName}：$e")
        }
        loaded = true
        return true
    }

    /** All or nothing: a damaged file contributes no work. */
    private fun parse(bytes: ByteArray) {
        val root = JsonParser.parseString(bytes.decodeToString(throwOnInvalidSequence = true)).asJsonObject
        require(root["format"].asString == FORMAT && root["version"].int() == 1) { "unknown format" }
        val keys = ArrayList<Key>()
        val interrupted = ArrayList<String>()
        for ((name, value) in root["worlds"].asJsonObject.entrySet()) {
            val world = value.asJsonObject
            val scan = world["scan"].asJsonPrimitive
            require(scan.isBoolean) { "invalid scan flag $scan" } // asBoolean reads any other value as false
            if (scan.asBoolean) interrupted += name
            for (at in world["dirty"].asJsonArray) {
                val xz = at.asJsonArray.map { it.int() }
                require(xz.size == 2 && xz.all { it in COORDS }) { "invalid superchunk $at" }
                keys += Key(name, xz[0], xz[1])
            }
        }
        marks.addAll(keys)
        scans += interrupted
    }

    /** asInt would accept strings, truncate fractions and wrap large values. */
    private fun JsonElement.int(): Int {
        require(asJsonPrimitive.isNumber) { "not a number: $this" }
        return asString.toInt()
    }

    private companion object {
        const val FORMAT = "yuiatlas-pending"
        const val MARKING_WAIT_NANOS = 2_000_000_000L
        /** Superchunks inside the vanilla world limit of 30M blocks, with room for the culling halo. */
        val COORDS = -468_752..468_752
    }
}
