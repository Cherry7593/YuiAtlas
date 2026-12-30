package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.overview.OverviewColors
import org.tsl.yuiatlas.core.overview.OverviewGrid
import org.tsl.yuiatlas.core.overview.OverviewImage
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.WorldView
import org.tsl.yuiatlas.plugin.OverviewTiles.Tile
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.HexFormat
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.PriorityBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 2D 俯视瓦片金字塔的生成与缓存（`/overview`，docs/http-api-v1.md §5.8）。
 *
 * - **不在调用线程上生成**：HTTP 线程只查内存图片缓存；未命中时把任务交给 [threads] 个低优先级后台线程
 *   （有界并发，同一瓦片同一版本单飞），至多等 `waitMillis`，没好就回 [Result.Busy]（→ 503 Retry-After），任务继续跑完并入缓存。
 * - **内容寻址，增量只失效受影响的部分**：level 0 栅格的键是该瓦片 32×32 超区块 LOD2 目录项（坐标、大小、CRC）的摘要，
 *   上层键是四个子键的摘要。某个超区块变了只有它所在的 level 0 瓦片与其祖先换键重建，同分片其他瓦片沿用缓存。
 *   各节点的「所含分片 ETag 摘要 → 键」有备忘，未变的子树不再下探。
 * - **落盘**：栅格（zstd）与图片按键写在 `root/<world>/<level>/<x>.<z>.{grid,img}`，重载/重启后键相同即直接用。
 * - 仅分片世界；颜色表随资源烘焙（[OverviewColors]），换资源只重画图片、不重建栅格。
 */
class OverviewService(
    private val root: Path?,
    val threads: Int = THREADS,
    private val warn: (String) -> Unit = {},
) : AutoCloseable {
    sealed interface Result {
        class Ready(val image: OverviewTiles.Image) : Result
        data object Busy : Result
        data object Stale : Result
    }

    /** 本次请求用的颜色表及其版本（`/meta` 的 `resourcesHash`） */
    class Colors(val hash: String, val table: OverviewColors)

    private class StaleView : RuntimeException(null, null, false, false)
    /** 服务已关闭：递归构建在下一个瓦片边界放弃 */
    private class Closed : RuntimeException(null, null, false, false)

    private val seq = AtomicLong()
    private abstract inner class Job(val priority: Int) : Runnable, Comparable<Job> {
        val order = seq.incrementAndGet()
        override fun compareTo(other: Job) = compareValuesBy(this, other, Job::priority, Job::order)
    }

    private val executor = ThreadPoolExecutor(
        threads, threads, 30, TimeUnit.SECONDS, PriorityBlockingQueue(),
        Thread.ofPlatform().inheritInheritableThreadLocals(false).daemon().priority(Thread.MIN_PRIORITY)
            .name("YuiAtlas-overview-", 1).factory(),
    ).apply { allowCoreThreadTimeOut(true) }
    private val pendingRequests = AtomicInteger()
    private val flights = ConcurrentHashMap<String, CompletableFuture<Result>>()
    @Volatile private var closed = false

    private val images = HttpCache(IMAGE_BUDGET, 4096)
    private val rasters = HttpCache(RASTER_BUDGET, 2048)
    // Emptiness is extra metadata, not part of the hash: existing YOV3 files keep their keys.
    private class GridKey(val hash: String, val empty: Boolean = false)
    /** 四个象限、父级递归与预热共享一次目录读取和指纹计算。 */
    private class Directory(val entries: Lod2, val prints: Array<GridKey>)
    private val directories = HttpCache(8L shl 20, 512)
    private val keys = HttpCache(4L shl 20, 8192)
    internal val directoryReads = AtomicLong()
    internal val queuedJobs: Int get() = executor.queue.size

    // ---- 诊断与测试
    private val active = AtomicInteger()
    /** 同时在跑的生成任务峰值（≤ [threads]） */
    val peakActive = AtomicInteger()
    /** 真正构建过的栅格数 */
    val rasterBuildCount = AtomicLong()
    /** 仅供测试观察：每次真正构建栅格时回调瓦片（`level/x/z`） */
    @Volatile var onRasterBuild: ((String) -> Unit)? = null
    /** 仅供测试观察：每个任务开始时回调所在线程名与瓦片（断言不在调用线程上生成） */
    @Volatile var beforeJob: ((String, Tile) -> Unit)? = null

    /**
     * 取瓦片图片：内存命中立即返回；否则排队生成并至多等 [waitMillis]。
     * [etag] 为该瓦片当前复合 ETag（同时是内存图片缓存的版本）。
     */
    fun image(world: String, store: ShardedVmapStore, view: WorldView, tile: Tile, etag: String, colors: Colors, waitMillis: Long): Result {
        val slot = slot(world, tile)
        images.get<OverviewTiles.Image>(slot, etag)?.let { return Result.Ready(it) }
        if (closed) return Result.Busy
        val key = "$slot\u0000$etag"
        var created = false
        val flight = flights.computeIfAbsent(key) {
            created = true
            CompletableFuture<Result>()
        }
        if (created) {
            // The previous owner may have filled the cache and removed its flight between get and compute.
            images.get<OverviewTiles.Image>(slot, etag)?.let {
                val ready = Result.Ready(it)
                flight.complete(ready)
                flights.remove(key, flight)
                return ready
            }
            if (pendingRequests.incrementAndGet() > MAX_PENDING) {
                pendingRequests.decrementAndGet()
                flights.remove(key, flight)
                flight.complete(Result.Busy)
                return Result.Busy
            }
            val job = object : Job(0) {
                override fun run() {
                    pendingRequests.decrementAndGet()
                    val r = try {
                        tracked(tile) { render(world, store, view, tile, slot, etag, colors) }
                    } catch (_: StaleView) {
                        Result.Stale
                    } catch (_: Closed) {
                        Result.Busy
                    } catch (t: Throwable) {
                        flight.completeExceptionally(t); flights.remove(key, flight); return
                    }
                    flight.complete(r)
                    flights.remove(key, flight)
                }
            }
            try { executor.execute(job) } catch (_: RejectedExecutionException) {
                pendingRequests.decrementAndGet(); flights.remove(key, flight); flight.complete(Result.Busy)
            }
        }
        return try {
            flight.get(waitMillis, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            Result.Busy
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            Result.Busy
        }
    }

    /**
     * 后台低优先级预热：世界还没有任何最顶层瓦片落盘时（首次部署），按层自底向上生成全部栅格。
     * 按需请求永远排在预热之前；之后的增量靠按需懒重建。
     */
    fun warm(world: String, store: ShardedVmapStore) {
        val dir = root?.takeIf { safe(world) }?.resolve(world)?.resolve(OverviewTiles.MAX_LEVEL.toString()) ?: return
        try {
            executor.execute(object : Job(1) {
                override fun run() {
                    if (closed) return
                    try {
                        if (Files.isDirectory(dir) && Files.list(dir).use { it.findAny().isPresent }) return
                        scheduleWarmup(world, store)
                    } catch (e: Exception) {
                        warn("YuiAtlas overview warm-up $world failed: ${e.javaClass.simpleName}")
                    }
                }
            })
        } catch (_: RejectedExecutionException) { /* closing */ }
    }

    /** Plan one level at a time; at most [threads] chains per world. Yield to requests after each tile. */
    private fun scheduleWarmup(world: String, store: ShardedVmapStore) {
        val order = compareBy<Tile>({ it.x }, { it.z })
        val pending = sequence {
            var level = store.view().shards.keys.mapTo(sortedSetOf(order)) { (x, z) -> Tile(1, x, z) }
            while (level.isNotEmpty()) {
                yieldAll(level)
                if (level.first().level == OverviewTiles.MAX_LEVEL) break
                level = level.mapTo(sortedSetOf(order)) { it.parent() }
            }
        }.iterator()
        fun submitNext() {
            if (closed) return
            val t = synchronized(pending) { if (pending.hasNext()) pending.next() else return }
            try {
                executor.execute(object : Job(1 + t.level) {
                    override fun run() {
                        if (closed) return
                        try {
                            tracked(t) {
                                val v = store.view()
                                raster(world, store, v, t, key(world, store, v, t))
                            }
                        } catch (_: StaleView) {
                        } catch (_: Closed) {
                        } catch (e: Exception) {
                            warn("YuiAtlas overview warm-up $world $t failed: ${e.javaClass.simpleName}")
                        }
                        submitNext()
                    }
                })
            } catch (_: RejectedExecutionException) { /* closing */ }
        }
        repeat(threads) { submitNext() }
    }

    private inline fun <T> tracked(tile: Tile, body: () -> T): T {
        val now = active.incrementAndGet()
        peakActive.accumulateAndGet(now, ::maxOf)
        try {
            beforeJob?.invoke(Thread.currentThread().name, tile)
            return body()
        } finally {
            active.decrementAndGet()
        }
    }

    // ---------------------------------------------------------------- 生成（只在后台线程）

    private fun render(world: String, store: ShardedVmapStore, view: WorldView, tile: Tile, slot: String, etag: String, colors: Colors): Result {
        val gridKey = key(world, store, view, tile)
        val imageKey = "${OverviewTiles.IMAGE_VERSION}:${gridKey.hash}:${colors.hash}"
        val image = readImage(world, tile, imageKey) ?: run {
            val grid = decoded(world, store, view, tile, gridKey)
            val argb = if (grid == null) IntArray(OverviewGrid.PX * OverviewGrid.PX)
            else OverviewImage.render(grid, tile.level, colors.table, view.palette.blockStates, view.palette.biomes)
            OverviewTiles.encode(argb).also { writeImage(world, tile, imageKey, it) }
        }
        images.put(slot, etag, image, image.bytes.size + 64L)
        return Result.Ready(image)
    }

    /** 栅格键；无所含分片为 [NONE] */
    private fun key(world: String, store: ShardedVmapStore, view: WorldView, tile: Tile): GridKey {
        val members = OverviewTiles.members(view, tile)
        if (members.isEmpty()) return NONE
        val slot = slot(world, tile)
        val memo = if (members.size == 1) members[0].etag else
            sha(members.joinToString("\n") { "${it.x},${it.z},${it.etag}" })
        return keys.getOrBuild(slot, memo, { 512L }) {
            if (tile.level == 0) {
                val m = members.single()
                val q = (tile.x - 2 * m.x) + 2 * (tile.z - 2 * m.z)
                directory(world, store, m).prints[q]
            } else {
                val kids = tile.children().map { key(world, store, view, it) }
                GridKey(sha("L${tile.level}:" + kids.joinToString(",") { it.hash }), kids.all { it.empty })
            }
        }
    }

    private fun directory(world: String, store: ShardedVmapStore, m: ShardMeta): Directory {
        val slot = HttpShards.shardSlot(world, m.x, m.z)
        return directories.getOrBuild(slot, m.etag, { d: Directory -> 1024L + d.entries.count * VMAP_ENTRY_SIZE }) {
            store.shardSnapshot(m.x, m.z) { s ->
                if (s.etag != m.etag) throw StaleView()
                directoryReads.incrementAndGet()
                // 同名世界离线重建后相同的帧可能指向不同方块，指纹仍绑定该分片的调色板前缀。
                val palette = "p:${s.header.paletteRawSize}:${s.header.paletteCrc32}".toByteArray(Charsets.US_ASCII)
                val digests = Array(4) { MessageDigest.getInstance("SHA-256").apply { update(palette) } }
                val e = lod2Entries(s.header.indexOffset, s.header.indexCount, s::read)
                val present = BooleanArray(4)
                val b = ByteBuffer.allocate(20).order(ByteOrder.LITTLE_ENDIAN)
                for (i in 0 until e.count) {
                    val q = quadrant(e.x(i), e.z(i))
                    b.clear().putInt(e.x(i)).putInt(e.z(i)).putInt(e.csize(i)).putInt(e.usize(i)).putInt(e.crc(i))
                    present[q] = true
                    digests[q].update(b.array())
                }
                Directory(e, Array(4) { GridKey(HexFormat.of().formatHex(digests[it].digest()), !present[it]) })
            } ?: throw StaleView()
        }
    }

    /** 栅格（zstd）；无数据为 null。内存 → 磁盘 → 构建（子瓦片递归，同一线程） */
    private fun raster(
        world: String, store: ShardedVmapStore, view: WorldView, tile: Tile, key: GridKey,
        onBuilt: ((OverviewGrid) -> Unit)? = null,
    ): OverviewGrid.Packed? {
        if (key.empty) return null
        val slot = slot(world, tile)
        return rasters.getOrBuild(slot, key.hash, { p: OverviewGrid.Packed -> p.bytes.size + 64L }) {
            readRaster(world, tile, key.hash) ?: run {
                val grid = buildRaster(world, store, view, tile)
                val packed = grid.pack()
                writeRaster(world, tile, key.hash, packed)
                onBuilt?.invoke(grid)
                packed
            }
        }
    }

    /** Only the single-flight owner can borrow its fresh grid. Never retain decoded grids in the cache. */
    private fun decoded(world: String, store: ShardedVmapStore, view: WorldView, tile: Tile, key: GridKey): OverviewGrid? {
        var fresh: OverviewGrid? = null
        val packed = raster(world, store, view, tile, key) { fresh = it } ?: return null
        return fresh ?: OverviewGrid.unpack(packed)
    }

    private fun buildRaster(world: String, store: ShardedVmapStore, view: WorldView, tile: Tile): OverviewGrid {
        if (closed) throw Closed()
        rasterBuildCount.incrementAndGet()
        onRasterBuild?.invoke(tile.toString())
        if (tile.level > 0) {
            // Finish recursion before allocating a parent. At the bottom consume each fresh leaf
            // directly, keeping at most a parent and one 3.5 MiB child decoded per worker.
            val children = tile.children()
            val packed = if (tile.level == 1) null else children.map { c ->
                raster(world, store, view, c, key(world, store, view, c))
            }
            val parent = OverviewGrid()
            val half = OverviewGrid.PX / 2
            for ((i, c) in children.withIndex()) {
                if (closed) throw Closed()
                val grid = if (packed == null) decoded(world, store, view, c, key(world, store, view, c))
                    else packed[i]?.let { OverviewGrid.unpack(it) }
                if (grid != null) parent.downsampleFrom(grid, (i and 1) * half, (i shr 1) * half)
            }
            return parent
        }
        val m = OverviewTiles.members(view, tile).single()
        val air = view.palette.blockStates.indexOf("minecraft:air")
        val q = (tile.x - 2 * m.x) + 2 * (tile.z - 2 * m.z)
        val e = directory(world, store, m).entries
        val grid = store.shardSnapshot(m.x, m.z) { s ->
            if (s.etag != m.etag) return@shardSnapshot null
            val frames = (0 until e.count).asSequence().filter { quadrant(e.x(it), e.z(it)) == q }.map { i ->
                if (closed) throw Closed()
                OverviewGrid.Frame(
                    Math.floorMod(e.x(i), OverviewTiles.BASE_SPAN), Math.floorMod(e.z(i), OverviewTiles.BASE_SPAN),
                    s.read(e.offset(i), e.csize(i)), e.usize(i), e.crc(i),
                )
            }
            OverviewGrid.fromLod2(frames.asIterable(), air)
        } ?: throw StaleView()
        return grid
    }

    private fun quadrant(scX: Int, scZ: Int): Int =
        Math.floorMod(scX, SHARD_SPAN) / OverviewTiles.BASE_SPAN + 2 * (Math.floorMod(scZ, SHARD_SPAN) / OverviewTiles.BASE_SPAN)

    /** 目录里的 LOD2 段：目录按 (lod, x, z) 排序且每个超区块恰有 5 级，LOD2 即第 [2n/5, 3n/5) 项 */
    private class Lod2(private val b: ByteBuffer, val count: Int) {
        fun x(i: Int) = b.getInt(i * VMAP_ENTRY_SIZE)
        fun z(i: Int) = b.getInt(i * VMAP_ENTRY_SIZE + 4)
        fun offset(i: Int) = b.getLong(i * VMAP_ENTRY_SIZE + 12)
        fun csize(i: Int) = b.getInt(i * VMAP_ENTRY_SIZE + 20)
        fun usize(i: Int) = b.getInt(i * VMAP_ENTRY_SIZE + 24)
        fun crc(i: Int) = b.getInt(i * VMAP_ENTRY_SIZE + 28)
    }

    private fun lod2Entries(indexOffset: Long, indexCount: Int, read: (Long, Int) -> ByteArray): Lod2 {
        require(indexCount % 5 == 0) { "incomplete LOD sets" }
        val n = indexCount / 5
        val bytes = read(indexOffset + 2L * n * VMAP_ENTRY_SIZE, n * VMAP_ENTRY_SIZE)
        val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until n) require(bytes[i * VMAP_ENTRY_SIZE + 8].toInt() == 2) { "LOD2 section expected" }
        return Lod2(b, n)
    }

    // ---------------------------------------------------------------- 磁盘缓存（尽力而为，失败只告警一次）

    private fun file(world: String, tile: Tile, ext: String): Path? =
        root?.takeIf { safe(world) }?.resolve(world)?.resolve(tile.level.toString())?.resolve("${tile.x}.${tile.z}.$ext")

    /** 磁盘命中先验 CRC；损坏的条目当作未命中重建（随后被新文件覆盖） */
    private fun readRaster(world: String, tile: Tile, key: String): OverviewGrid.Packed? = read(world, tile, "grid", key) { b ->
        val raw = b.int; val crc = b.int
        val bytes = ByteArray(b.remaining()).also(b::get)
        OverviewGrid.Packed(bytes, raw, crc).takeIf { crc32(bytes) == crc }
    }

    private fun writeRaster(world: String, tile: Tile, key: String, p: OverviewGrid.Packed) =
        write(world, tile, "grid", key, 8 + p.bytes.size) { it.putInt(p.rawSize).putInt(p.crc32).put(p.bytes) }

    private fun readImage(world: String, tile: Tile, key: String): OverviewTiles.Image? = read(world, tile, "img", key) { b ->
        val type = if (b.get().toInt() == 1) OverviewTiles.PNG else OverviewTiles.JPEG
        val crc = b.int
        val bytes = ByteArray(b.remaining()).also(b::get)
        OverviewTiles.Image(bytes, type).takeIf { crc32(bytes) == crc }
    }

    private fun writeImage(world: String, tile: Tile, key: String, img: OverviewTiles.Image) =
        write(world, tile, "img", key, 5 + img.bytes.size) {
            it.put(if (img.contentType == OverviewTiles.PNG) 1 else 0).putInt(crc32(img.bytes)).put(img.bytes)
        }

    /** 文件：`YOV3`、u16 键长、键（ASCII）、正文；键不符视为未命中 */
    private fun <T> read(world: String, tile: Tile, ext: String, key: String, body: (ByteBuffer) -> T): T? {
        val f = file(world, tile, ext) ?: return null
        return try {
            val b = ByteBuffer.wrap(Files.readAllBytes(f)).order(ByteOrder.LITTLE_ENDIAN)
            if (b.remaining() < 6 || b.int != FILE_MAGIC) return null
            val len = b.short.toInt() and 0xffff
            if (len != key.length || b.remaining() < len) return null
            val k = ByteArray(len).also(b::get)
            if (String(k, Charsets.US_ASCII) != key) null else body(b)
        } catch (_: java.nio.file.NoSuchFileException) {
            null
        } catch (e: Exception) {
            warnOnce("overview-read", "YuiAtlas overview cache read failed: ${e.javaClass.simpleName}")
            null
        }
    }

    private fun write(world: String, tile: Tile, ext: String, key: String, size: Int, body: (ByteBuffer) -> Unit) {
        if (closed) return
        val f = file(world, tile, ext) ?: return
        try {
            val k = key.toByteArray(Charsets.US_ASCII)
            val b = ByteBuffer.allocate(6 + k.size + size).order(ByteOrder.LITTLE_ENDIAN).putInt(FILE_MAGIC).putShort(k.size.toShort()).put(k)
            body(b)
            Files.createDirectories(f.parent)
            val tmp = Files.createTempFile(f.parent, ".${f.fileName}", ".tmp")
            try {
                Files.write(tmp, b.array())
                // 关闭之后完成的旧任务不再替换文件（新一代可能已在用同一目录）
                if (!closed) Files.move(tmp, f, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } finally {
                Files.deleteIfExists(tmp)
            }
        } catch (e: IOException) {
            warnOnce("overview-write", "YuiAtlas overview cache write failed (memory only): ${e.javaClass.simpleName}")
        }
    }

    private val warned = ConcurrentHashMap.newKeySet<String>()
    private fun warnOnce(k: String, msg: String) { if (warned.add(k)) warn(msg) }

    /** Wake requests before HTTP starts waiting for in-flight handlers. */
    internal fun beginShutdown() {
        closed = true
        executor.shutdownNow()
        pendingRequests.set(0)
        for (f in flights.values) f.complete(Result.Busy)
        flights.clear()
    }

    override fun close() {
        beginShutdown()
        images.clear()
        rasters.clear()
        keys.clear()
        directories.clear()
        try {
            if (!executor.awaitTermination(CLOSE_WAIT_MILLIS, TimeUnit.MILLISECONDS)) warn("YuiAtlas overview: a tile build is still running at shutdown")
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    companion object {
        /** 后台生成线程数：生产机负载高，2 条低优先级线程足够追上按需请求 */
        const val THREADS = 2
        /** 排队中的按需任务上限，超出立即 Busy */
        const val MAX_PENDING = 64
        /** 内存图片缓存（编码后字节）与栅格缓存（zstd）的估算上限 */
        const val IMAGE_BUDGET = 48L * 1024 * 1024
        const val RASTER_BUDGET = 64L * 1024 * 1024
        const val CLOSE_WAIT_MILLIS = 2_000L
        private val NONE = GridKey("-", empty = true)
        private const val FILE_MAGIC = 0x33564f59 // "YOV3"

        private val SAFE = Regex("[A-Za-z0-9_.-]{1,64}")
        private fun safe(world: String) = SAFE.matches(world) && world != "." && world != ".."
        private fun slot(world: String, t: Tile) = "$world\u0000$t"
        private fun crc32(b: ByteArray): Int = java.util.zip.CRC32().apply { update(b) }.value.toInt()
        private fun sha(s: String): String = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.toByteArray(Charsets.UTF_8)))
    }
}
