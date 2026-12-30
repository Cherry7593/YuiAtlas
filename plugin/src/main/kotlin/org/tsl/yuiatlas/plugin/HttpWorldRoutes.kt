package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VmapCompatTooLargeException
import org.tsl.yuiatlas.core.vmap.VmapSnapshot
import org.tsl.yuiatlas.core.vmap.VmapStaleSnapshotException
import org.tsl.yuiatlas.core.vmap.WorldMapStore
import org.tsl.yuiatlas.core.vmap.WorldView
import org.tsl.yuiatlas.core.vmap.compatMetadata
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.io.EOFException
import java.io.OutputStream
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream

/**
 * 地图存储两种：旧单文件 `VmapStore` 走原路径；`ShardedVmapStore` 额外提供 `/shards` 清单、`/palette` 与
 * `/coords?sx=&sz=` 单分片坐标，`/frame`、`/macro` 只读所在分片、世界级 `/coords` 按分片聚合，
 * 从不锁整个世界、从不把不同代的分片拼进同一响应（见 [servePacket]、[serveAggregateCoords]）。
 */
internal class HttpWorldRoutes(
    private val api: AtlasApi,
    private val limits: HttpLimits,
    private val running: () -> Boolean,
) : AutoCloseable {
    /** 目录、LOD0 坐标等派生表示至多 [CACHE_ENTRIES] 条，与独立分片 gzip 缓存合计 ≤ [CACHE_BUDGET]。 */
    private val derived = HttpCache(CACHE_BUDGET - SHARD_GZIP_BUDGET, CACHE_ENTRIES)
    // A world sweep can revisit thousands of tiny gzip packets. Do not charge each against a directory slot.
    private val shardGzip = HttpCache(SHARD_GZIP_BUDGET, SHARD_GZIP_ENTRIES)
    private class OverviewVersion(val etag: String, val empty: Boolean)
    private val overviewVersions = HttpCache(1L shl 20, 2048)

    /** 每个服务器同时至多一个大聚合在构建/发送；拿不到立即 503（公开路由，防读放大） */
    val largeAggregateGate = Semaphore(1)

    /** 聚合 YCR1 ≤ 该字节数时在内存构建并缓存，否则按请求写临时文件（测试可调小） */
    @Volatile var aggregateMemoryBytes: Long = AGGREGATE_MEMORY_BYTES

    /** 单个分片列的 z 值 ≤ 该字节数时在堆上重排，否则落临时文件（测试可调小） */
    @Volatile var columnMemoryBytes: Long = AGGREGATE_MEMORY_BYTES

    /** 大聚合临时文件目录；null 为系统临时目录 */
    @Volatile var spoolDir: Path? = null

    /** 仅供测试：聚合读每个分片前回调，用来在构建中途制造换代或异常 */
    @Volatile var beforeAggregateShard: ((ShardMeta) -> Unit)? = null

    /** 派生表示缓存当前条目数、估算占用与上限（字节），供测试与诊断只读 */
    val derivedCacheEntries: Int get() = derived.size
    val shardGzipEntries: Int get() = shardGzip.size
    val derivedCacheBytes: Long get() = derived.weight + shardGzip.weight
    val derivedCacheBudget: Long get() = CACHE_BUDGET

    /**
     * 小包 `/macro`（整包 ≤ [macroMemoryBytes]）的有界缓存：槽为 `(worldId, shardTag, lod, span, mx, mz)`，
     * 以快照（分片）ETag 钉版本，同槽同 ETag 单飞构建。与 [derived] 分开，大量小包不会挤掉目录与坐标。
     */
    private val macroCache = HttpCache(MACRO_CACHE_BUDGET, MACRO_CACHE_ENTRIES)
    // Isolate small, frequently revisited frames from macro packets and expensive directories.
    private val frameCache = HttpCache(3L shl 20, 1024)

    /** 小包上限（含 YMCR 头）；更大的包按请求从快照流式输出、不缓存（测试可调） */
    @Volatile var macroMemoryBytes: Long = MacroTiles.SMALL_RESPONSE

    /** 小包缓存当前条目数与估算占用，供测试与诊断只读 */
    val macroCacheEntries: Int get() = macroCache.size
    val macroCacheBytes: Long get() = macroCache.weight

    /** 仅供测试：小包真正构建（未命中缓存）时回调，参数为缓存槽 */
    @Volatile var beforeMacroBuild: ((String) -> Unit)? = null

    /**
     * 冷目录/索引构建（列式帧目录、目录 gzip 副本、单快照 LOD0 坐标）的独立小并发门限，与 [largeAggregateGate] 互不占用。
     * 只有单飞的构建者取许可，同键等待者不占；至多等 [coldIndexWaitMillis]，拿不到或服务器已关闭 → 503。
     */
    val coldIndexGate = Semaphore(COLD_INDEX_PERMITS)

    /** 冷构建等待门限的上限（毫秒，测试可调） */
    @Volatile var coldIndexWaitMillis: Long = COLD_INDEX_WAIT_MILLIS

    /** 仅供测试：拿到冷构建许可后、开始读快照前回调，参数为缓存槽 */
    @Volatile var beforeColdBuild: ((String) -> Unit)? = null

    override fun close() {
        derived.clear()
        shardGzip.clear()
        macroCache.clear()
        frameCache.clear()
        overviewVersions.clear()
    }

    fun serve(ex: HttpExchange, world: String, rest: List<String>) {
        if (rest.size != 1) return ex.sendError(404)
        try {
            routeWorldResource(ex, world, rest[0])
        } catch (_: ColdGateBusy) {
            // 冷目录构建门限在提交响应头之前就会判定；保险起见已提交则断开连接
            if (ex.committed) throw EOFException("cold index gate busy mid-response")
            ex.unavailable(1)
        }
    }

    private fun routeWorldResource(ex: HttpExchange, world: String, resource: String) {
        when (resource) {
            "markers" -> {
                val body = api.markers(world)
                if (body == null) ex.sendError(404) else ex.sendJson(body, CACHE_REVALIDATE, etag = true)
            }
            "map.vmap" -> serveMap(ex, world)
            "index" -> serveIndex(ex, world)
            "coords" -> serveCoords(ex, world)
            "macro" -> serveMacro(ex, world)
            "frame" -> serveFrame(ex, world)
            "shards" -> serveManifest(ex, world)
            "palette" -> servePalette(ex, world)
            "overview" -> serveOverview(ex, world)
            "marker-sets" -> serveMarkerSets(ex, world)
            else -> ex.sendError(404)
        }
    }

    /** 扩展标记图层：JSON、强 ETag（正文摘要）、`no-cache`，可协商 gzip（按 ETag 缓存压缩结果） */
    private fun serveMarkerSets(ex: HttpExchange, world: String) {
        ex.vary += "Accept-Encoding"
        val body = api.markerSets(world) ?: return ex.sendError(404)
        val v = validate(ex, listOf(body.etag), CACHE_REVALIDATE, identity = false) ?: return
        val head = v.head(200).set("Content-Type", body.contentType)
        if (!ex.acceptsGzip()) return ex.send(head, body.bytes)
        val gz = derived.getOrBuild("msets\u0000$world", body.etag, ::bytesWeight) { HttpEncoding.gzip(body.bytes) }
        ex.send(head.set("Content-Encoding", "gzip"), gz)
    }

    /** 冷构建门限等待超时或服务器关闭中 */
    private class ColdGateBusy : RuntimeException(null, null, false, false)

    /** 在 [coldIndexGate] 内执行一次冷构建；等待中每 50ms 复查服务器状态，关闭时立即放弃 */
    private fun <T> coldBuild(slot: String, build: () -> T): T {
        val deadline = System.nanoTime() + coldIndexWaitMillis * 1_000_000
        try {
            while (true) {
                if (!running()) throw ColdGateBusy()
                val left = deadline - System.nanoTime()
                if (left <= 0) throw ColdGateBusy()
                if (coldIndexGate.tryAcquire(minOf(left, GATE_POLL_NANOS), TimeUnit.NANOSECONDS)) break
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw ColdGateBusy()
        }
        try {
            beforeColdBuild?.invoke(slot)
            return build()
        } finally {
            coldIndexGate.release()
        }
    }

    /** 分片快照在钉住视图之后又换代：放弃本次聚合，换新视图重试 */
    private class StaleShard : RuntimeException(null, null, false, false)

    /** 本次回应选定的强 ETag 与缓存策略 */
    private class Validator(private val etag: String, private val cache: String, private val identity: Boolean, private val announce: Boolean = false) {
        fun head(status: Int): HttpResponseHead {
            val h = HttpResponseHead(status).set("Cache-Control", cache).set("ETag", etag).set("Accept-Ranges", "none")
            if (identity) h.set("Content-Encoding", "identity")
            if (announce) h.set("X-YuiAtlas-If-Match", "v")
            return h
        }
    }

    /**
     * 快照派生路由的条件请求与缓存策略。[tags] 是本次表示可接受的强 ETag，首个为默认
     * （分片世界的 `/frame`、`/macro` 为「分片 ETag、世界 ETag」，分片不存在时只有世界 ETag；其余路由只有一个）：
     * - `If-Match` 头或 `v=<去引号 ETag>&if-match=v` 钉住哪个就回应哪个；都不符 → 412（错误响应 no-store）。
     * - URL 的 `v` 恰等于回应的 ETag 时该 URL 内容永不再变 → immutable；否则 [fallback]。
     * - `If-None-Match`（弱比较）命中任一可接受 ETag → 304，带被命中的那个。
     * 返回 null 表示已经回应。
     */
    private fun validate(ex: HttpExchange, tags: List<String>, fallback: String, identity: Boolean, announce: Boolean = false): Validator? {
        val req = ex.req
        val v = req.query["v"]
        val vTag = if (v == null) null else tags.firstOrNull { it.removeSurrounding("\"") == v }
        val im = req.header("if-match")
        fun matches(tag: String) = im == null || EntityTags.ifMatch(im, tag)
        val etag = when {
            vTag != null && matches(vTag) -> vTag
            req.query["if-match"] == "v" -> null
            else -> tags.firstOrNull(::matches)
        }
        if (etag == null) {
            ex.sendError(412, Validator(tags[0], CACHE_NONE, identity, announce).head(412))
            return null
        }
        fun pick(tag: String) = Validator(tag, if (tag == vTag) CACHE_SNAPSHOT else fallback, identity, announce)
        req.header("if-none-match")?.let { inm ->
            val hit = if (EntityTags.ifNoneMatch(inm, etag)) etag
                else tags.firstOrNull { it != etag && EntityTags.ifNoneMatch(inm, it) }
            if (hit != null) {
                ex.send(pick(hit).head(304), null)
                return null
            }
        }
        return pick(etag)
    }

    /** LOD0..4 列式目录（/macro 与 /frame 共用），按槽单飞构建、以快照 ETag 钉版本，计入缓存预算 */
    private fun frameIndex(s: VmapSnapshot, slot: String): MacroTiles.Index {
        val h = s.header
        val key = "idx\u0000$slot"
        return derived.getOrBuild(key, s.etag, { _: MacroTiles.Index -> HttpShards.indexWeight(h.indexCount) }) {
            coldBuild(key) {
                val bytes = s.read(h.indexOffset, VMAP_ENTRY_SIZE * h.indexCount)
                MacroTiles.Index.parse(bytes, h.indexCount, h.indexCrc32, h.paletteOffset)
            }
        }
    }

    /** 从快照按块原样复制 `[offset, offset+size)` 到 [out] */
    private fun copySnapshot(
        s: VmapSnapshot, offset: Long, size: Long, out: OutputStream,
        bytes: ByteArray = ByteArray(minOf(size, limits.chunkSize.toLong()).toInt()),
    ) {
        var at = 0L
        while (at < size) {
            val n = minOf(size - at, bytes.size.toLong()).toInt()
            s.readInto(offset + at, bytes, 0, n)
            out.write(bytes, 0, n)
            at += n
        }
    }

    // ---- 与存储形态无关的表示输出（快照已钉住）

    /** VMAP：按原字节 Range 读取，显式 Content-Encoding: identity；非法/多段 Range 一律 416；If-Match 不符回 412 */
    private fun sendVmap(ex: HttpExchange, s: VmapSnapshot) {
        ex.ranged(s.length, s.etag, OCTET, CACHE_VMAP, strictRange = true, contentEncoding = "identity") { head, start, count ->
            ex.stream(head, start, count, s::readInto)
        }
    }

    /** 目录区间原字节：强 ETag，不支持 Range；identity 按块流式输出（HEAD 不读盘），gzip 按槽单飞生成并缓存 */
    private fun sendIndex(ex: HttpExchange, s: VmapSnapshot, slot: String) {
        val v = validate(ex, listOf(s.etag), CACHE_REVALIDATE, identity = false) ?: return
        val h = s.header
        val size = VMAP_ENTRY_SIZE.toLong() * h.indexCount
        if (size == 0L || !ex.acceptsGzip()) {
            return ex.stream(v.head(200).set("Content-Type", OCTET), h.indexOffset, size, s::readInto)
        }
        val key = "igz\u0000$slot"
        val body = derived.getOrBuild(key, s.etag, ::bytesWeight) {
            coldBuild(key) {
                HttpShards.encode(gzip = true, limits.chunkSize) { copySnapshot(s, h.indexOffset, size, it) }
            }
        }
        ex.send(v.head(200).set("Content-Type", OCTET).set("Content-Encoding", "gzip"), body)
    }

    /**
     * 单个快照（旧单文件世界或一个分片）的 YCR1：只读目录 LOD0 前缀，坐标按槽缓存；
     * identity 流式编码，gzip 按槽缓存。[sharded] 时使用独立小包缓存，避免扫过一批分片后重复压缩。
     */
    private fun sendCoords(
        ex: HttpExchange, slot: String, tag: String, v: Validator, sharded: Boolean = false, load: () -> HttpShards.Coords,
    ) {
        val key = "crd\u0000$slot"
        fun coords() = derived.getOrBuild(key, tag, { c: HttpShards.Coords -> c.weight }) { coldBuild(key, load) }
        val head = v.head(200).set("Content-Type", OCTET)
        if (ex.acceptsGzip()) {
            val cache = if (sharded) shardGzip else derived
            // Include a conservative allowance for the slot, validator and LRU node on tiny entries.
            val body = cache.getOrBuild("cgz\u0000$slot", tag, { bytes: ByteArray -> bytes.size + 512L }) {
                val c = coords()
                // One shard contains at most 4096 pairs; don't allocate two 64 KiB buffers for a tiny gzip.
                val buffer = if (sharded) 1024 else limits.chunkSize
                HttpShards.encode(gzip = true, buffer) { HttpShards.writeYcr(it, c, limits.chunkSize) }
            }
            return ex.send(head.set("Content-Encoding", "gzip"), body)
        }
        val coords = coords()
        ex.commit(head, HttpShards.ycrSize(coords.size.toLong()))
        if (!ex.isHead) HttpShards.writeYcr(ex.conn.output, coords, limits.chunkSize)
        ex.conn.output.flush()
    }

    /**
     * 单帧：正文 = `u32 uncompressedSize, u32 crc32`（小端）+ 原 Zstd 帧字节。
     * 快照中无此帧（含分片不存在，[s] 为 null）→ 204（带 ETag，无实体）。
     */
    private fun sendFrame(ex: HttpExchange, s: VmapSnapshot?, slot: String, cacheSlot: String, v: Validator, q: MacroTiles.FrameQuery) {
        val r = s?.let { frameIndex(it, slot).find(q.lod, q.x, q.z) } ?: return ex.send(v.head(204), null)
        val head = v.head(200).set("Content-Type", OCTET)
        val total = MacroTiles.FRAME_HEADER_SIZE + r.compressedSize.toLong()
        if (!ex.isHead && total <= MacroTiles.SMALL_RESPONSE) {
            val body = frameCache.getOrBuild(cacheSlot, s.etag, ::bytesWeight) {
                val bytes = MacroTiles.frameHeader(r, r.compressedSize)
                s.readInto(r.offset, bytes, MacroTiles.FRAME_HEADER_SIZE, r.compressedSize)
                bytes
            }
            return ex.send(head, body)
        }
        ex.commit(head, total)
        if (!ex.isHead) {
            ex.conn.output.write(MacroTiles.frameHeader(r))
            copySnapshot(s, r.offset, r.compressedSize.toLong(), ex.conn.output)
        }
        ex.conn.output.flush()
    }

    /**
     * YMCR v1 大块聚合：帧字节取自快照原样（零解压/重压），`identity`、不支持 Range；[s] 为 null 时是空包。
     * 顺序：条件请求（304/412）在前、零读盘 → 小包缓存命中直接发 → 查列式目录。整包 ≤ [macroMemoryBytes] 时
     * 在同一已钉住快照内编码整包并按 [cacheSlot] + 快照 ETag 单飞缓存；更大的包仍按块流式输出。
     * 缓存以快照 ETag 钉代，换代/compact 后旧字节绝不会与新一代混用。
     */
    private fun sendMacro(ex: HttpExchange, s: VmapSnapshot?, slot: String, cacheSlot: String, v: Validator, q: MacroTiles.Query) {
        val head = v.head(200).set("Content-Type", OCTET)
        if (s == null) return ex.send(head, MacroTiles.header(q, 0))
        val records = frameIndex(s, slot).records(q)
        val total = MacroTiles.responseSize(records)
        if (total > MacroTiles.MAX_RESPONSE) return ex.sendError(413, v.head(413))
        if (total <= macroMemoryBytes) {
            if (ex.isHead) {
                ex.commit(head, total)
                return ex.conn.output.flush()
            }
            val body = macroCache.getOrBuild(cacheSlot, s.etag, ::bytesWeight) {
                beforeMacroBuild?.invoke(cacheSlot)
                MacroTiles.encode(q, records, s)
            }
            return ex.send(head, body)
        }
        ex.commit(head, total)
        val out = ex.conn.output
        if (!ex.isHead) {
            out.write(MacroTiles.header(q, records.size))
            val header = ByteBuffer.allocate(MacroTiles.RECORD_HEADER_SIZE).order(ByteOrder.LITTLE_ENDIAN)
            val bytes = ByteArray(minOf(limits.chunkSize, records.maxOfOrNull { it.compressedSize } ?: 0))
            for (r in records) {
                MacroTiles.recordHeader(r, header.clear())
                out.write(header.array())
                copySnapshot(s, r.offset, r.compressedSize.toLong(), out, bytes)
            }
        }
        out.flush()
    }

    // ---- 世界级路由

    /**
     * 整份快照（`map.vmap`、`/index`）。分片世界由 core 拼出虚拟的标准 v1 整图（兼容视图，仅限小世界）：
     * 超出上限 → 413（`Link` 指向 `/shards`）；读取中分片换代 → 响应头未发出则 412（带当前世界 ETag），
     * 已发出则断开连接，绝不拼接两代字节。
     */
    private fun withSnapshot(ex: HttpExchange, world: String, index: Boolean) {
        val store = api.map(world) ?: return ex.sendError(404)
        try {
            if (store is ShardedVmapStore && (ex.isHead || ex.req.header("if-none-match") != null || ex.req.header("if-match") != null)) {
                val meta = store.compatMetadata()
                if (index) {
                    val v = validate(ex, listOf(meta.etag), CACHE_REVALIDATE, identity = false) ?: return
                    if (ex.isHead && (meta.indexSize == 0L || !ex.acceptsGzip())) {
                        ex.commit(v.head(200).set("Content-Type", OCTET), meta.indexSize)
                        return ex.conn.output.flush()
                    }
                } else {
                    ex.ranged(meta.length, meta.etag, OCTET, CACHE_VMAP, strictRange = true, contentEncoding = "identity") { head, _, count ->
                        if (ex.isHead) {
                            ex.commit(head, count)
                            ex.conn.output.flush()
                        }
                    }
                    if (ex.committed) return
                }
            }
            // A body needs a pinned snapshot. Recheck all preconditions: publication may have raced preflight.
            store.snapshot { s -> if (index) sendIndex(ex, s, world) else sendVmap(ex, s) }
        } catch (e: VmapStaleSnapshotException) {
            if (store !is ShardedVmapStore) throw e
            if (ex.committed) throw EOFException("shard changed mid-response")
            ex.sendError(412, HttpResponseHead(412).set("ETag", store.view().etag).set("Accept-Ranges", "none"))
        } catch (_: VmapCompatTooLargeException) {
            if (ex.committed) throw EOFException("world outgrew the compat view")
            ex.sendError(413, HttpResponseHead(413).set("Link", "<shards>; rel=\"alternate\""))
        }
    }

    private fun serveMap(ex: HttpExchange, world: String) = withSnapshot(ex, world, index = false)

    private fun serveIndex(ex: HttpExchange, world: String) {
        ex.vary += "Accept-Encoding"
        withSnapshot(ex, world, index = true)
    }

    /**
     * `/coords`：无 `sx`/`sz` 时为世界级 YCR1（旧存储读单文件目录；分片世界按分片聚合，ETag = 世界 ETag，绝不构建虚拟整图目录）。
     * 带 `sx`+`sz` 时只取该分片的 YCR1，ETag = 分片 ETag：缺一个或不合法 400，分片不存在 204，未知世界或非分片世界 404。
     */
    private fun serveCoords(ex: HttpExchange, world: String) {
        val store = api.map(world) ?: return ex.sendError(404)
        val query = ex.req.query
        ex.vary += "Accept-Encoding"
        if ("sx" in query || "sz" in query) {
            val sx = query["sx"]?.let(HttpShards::parseShard)
            val sz = query["sz"]?.let(HttpShards::parseShard)
            if (sx == null || sz == null) return ex.sendError(400)
            if (store !is ShardedVmapStore) return ex.sendError(404)
            val shard = sx to sz
            val slot = HttpShards.shardSlot(world, sx, sz)
            repeat(SHARD_ATTEMPTS) {
                val meta = store.view().shards[shard] ?: return missingShard(ex)
                val v = validate(ex, listOf(meta.etag), CACHE_REVALIDATE, identity = false) ?: return
                if (ex.isHead && !ex.acceptsGzip()) {
                    ex.commit(v.head(200).set("Content-Type", OCTET), HttpShards.ycrSize(meta.count.toLong()))
                    return ex.conn.output.flush()
                }
                try {
                    return sendCoords(ex, slot, meta.etag, v, sharded = true) {
                        store.shardSnapshot(sx, sz) { s ->
                            if (s.etag == meta.etag) HttpShards.readLod0(s, shard, limits.chunkSize) else null
                        } ?: throw StaleShard()
                    }
                } catch (_: StaleShard) {
                    // Retry validation against a fresh publish, never label newer coordinates with the old tag.
                }
            }
            return ex.unavailable(1)
        }
        if (store is ShardedVmapStore) return serveAggregateCoords(ex, world, store)
        store.snapshot { s ->
            val v = validate(ex, listOf(s.etag), CACHE_REVALIDATE, identity = false) ?: return@snapshot
            sendCoords(ex, world, s.etag, v) { HttpShards.readLod0(s, null, limits.chunkSize) }
        }
    }

    /** 分片不存在：任何 `If-Match`（含 `*`）或 `if-match=v` → 412；否则 204、`no-cache`、无 ETag */
    private fun missingShard(ex: HttpExchange) {
        val req = ex.req
        if (req.header("if-match") != null || req.query["if-match"] == "v") {
            return ex.sendError(412, HttpResponseHead(412).set("Accept-Ranges", "none"))
        }
        ex.send(HttpResponseHead(204).set("Cache-Control", CACHE_REVALIDATE).set("Accept-Ranges", "none"), null)
    }

    /** 单帧 `GET /api/v1/worlds/{world}/frame?lod=<0..4>&x=<scX>&z=<scZ>`；分片世界只读该帧所在分片 */
    private fun serveFrame(ex: HttpExchange, world: String) {
        val store = api.map(world) ?: return ex.sendError(404)
        val q = MacroTiles.parseFrame(ex.req.query) ?: return ex.sendError(400)
        val cacheSlot = "frame\u0000$world\u0000${q.lod},${q.x},${q.z}"
        servePacket(ex, world, store, HttpShards.shardOf(q.x), HttpShards.shardOf(q.z), frameCache, cacheSlot) { s, slot, v ->
            sendFrame(ex, s, slot, cacheSlot, v, q)
        }
    }

    /** 大块聚合（YMCR v1，见 [MacroTiles]）；span 整除分片边长，分片世界一个大块恰落在一个分片内 */
    private fun serveMacro(ex: HttpExchange, world: String) {
        val store = api.map(world) ?: return ex.sendError(404)
        val q = MacroTiles.parse(ex.req.query) ?: return ex.sendError(400)
        val sx = HttpShards.shardOf(q.minScX)
        val sz = HttpShards.shardOf(q.minScZ)
        val cacheSlot = MacroTiles.cacheSlot(world, if (store is ShardedVmapStore) "$sx,$sz" else "-", q)
        servePacket(ex, world, store, sx, sz, macroCache, cacheSlot) { s, slot, v ->
            sendMacro(ex, s, slot, cacheSlot, v, q)
        }
    }

    /**
     * 条件请求和小包命中只需已发布的不可变视图，不开文件。即便客户端钉世界版本，
     * 缓存仍按分片版本复用。仅冷读钉住文件，对不上视图则在提交响应头前重新校验。
     */
    private fun servePacket(
        ex: HttpExchange, world: String, store: WorldMapStore, sx: Int, sz: Int, cache: HttpCache, cacheSlot: String,
        send: (VmapSnapshot?, String, Validator) -> Unit,
    ) {
        fun onMiss(tags: List<String>): Validator? {
            val v = validate(ex, tags, CACHE_VMAP, identity = true) ?: return null
            val body = cache.get<ByteArray>(cacheSlot, tags.first()) ?: return v
            ex.send(v.head(200).set("Content-Type", OCTET), body)
            return null
        }
        if (store !is ShardedVmapStore) {
            return store.snapshot { s ->
                val v = onMiss(listOf(s.etag)) ?: return@snapshot
                send(s, world, v)
            }
        }
        val slot = HttpShards.shardSlot(world, sx, sz)
        repeat(SHARD_ATTEMPTS) {
            val view = store.view()
            val meta = view.shards[sx to sz]
            val v = onMiss(listOfNotNull(meta?.etag, view.etag)) ?: return
            if (meta == null) return send(null, slot, v)
            val served = store.shardSnapshot(sx, sz) { s ->
                if (s.etag != meta.etag) return@shardSnapshot false
                send(s, slot, v)
                true
            }
            if (served == true) return
        }
        ex.unavailable(1)
    }

    /**
     * 分片世界的聚合 YCR1（全局 (x, z) 升序，ETag = 世界 ETag），只用一个世界视图：每个分片快照都必须等于视图记录的
     * 分片 ETag，否则丢弃本次结果换新视图重试，超过 [SHARD_ATTEMPTS] 次回 503。
     * - 小（≤ [aggregateMemoryBytes]）：内存构建，按 world + gzip 槽、世界 ETag 缓存。
     * - 大：不缓存。identity 的 HEAD 直接按元数据算长度；其余经 [largeAggregateGate]（拿不到 503），
     *   按请求写临时文件（gzip 时写入即压缩）、再按实际长度流式发出，结束或异常都删除文件。
     */
    private fun serveAggregateCoords(ex: HttpExchange, world: String, store: ShardedVmapStore) {
        val gzip = ex.acceptsGzip()
        repeat(SHARD_ATTEMPTS) {
            val view = store.view()
            val v = validate(ex, listOf(view.etag), CACHE_REVALIDATE, identity = false) ?: return
            val head = v.head(200).set("Content-Type", OCTET)
            if (gzip) head.set("Content-Encoding", "gzip")
            val length = HttpShards.ycrSize(view.totalSuperChunks.toLong())
            try {
                if (length <= aggregateMemoryBytes) {
                    val body = derived.getOrBuild("agg\u0000$world\u0000$gzip", view.etag, ::bytesWeight) {
                        HttpShards.encode(gzip, limits.chunkSize) { aggregate(it, store, world, view) }
                    }
                    return ex.send(head, body)
                }
                if (ex.isHead && !gzip) {
                    ex.commit(head, length)
                    return ex.conn.output.flush()
                }
                if (!largeAggregateGate.tryAcquire()) return ex.unavailable(5)
                try {
                    sendLargeAggregate(ex, head, gzip) { aggregate(it, store, world, view) }
                } finally {
                    largeAggregateGate.release()
                }
                return
            } catch (_: StaleShard) {
            }
        }
        ex.unavailable(1)
    }

    private fun sendLargeAggregate(ex: HttpExchange, head: HttpResponseHead, gzip: Boolean, write: (OutputStream) -> Unit) {
        val file = HttpShards.tempFile(spoolDir, "yuiatlas-coords-")
        try {
            Files.newOutputStream(file).buffered(limits.chunkSize).use { raw ->
                if (gzip) GZIPOutputStream(raw, limits.chunkSize).use(write) else write(raw)
            }
            ex.commit(head, Files.size(file))
            if (!ex.isHead) Files.newInputStream(file).use { input ->
                val buf = ByteArray(limits.chunkSize)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    ex.conn.output.write(buf, 0, n)
                }
            }
            ex.conn.output.flush()
        } finally {
            runCatching { Files.deleteIfExists(file) }
        }
    }

    /** 按 [view] 聚合；分片坐标命中 `/coords?sx=&sz=` 的缓存就复用，否则直接读快照且不入缓存（不冲掉热条目） */
    private fun aggregate(out: OutputStream, store: ShardedVmapStore, world: String, view: WorldView) {
        HttpShards.writeAggregate(out, view.shards.values, limits.chunkSize, columnMemoryBytes, spoolDir) { meta ->
            beforeAggregateShard?.invoke(meta)
            val key = "crd\u0000" + HttpShards.shardSlot(world, meta.x, meta.z)
            derived.get<HttpShards.Coords>(key, meta.etag) ?: coldBuild(key) {
                store.shardSnapshot(meta.x, meta.z) { s ->
                    if (s.etag == meta.etag) HttpShards.readLod0(s, meta.x to meta.z, limits.chunkSize) else null
                } ?: throw StaleShard()
            }
        }
    }

    /**
     * 分片清单 `GET /api/v1/worlds/{world}/shards`（JSON，见 [HttpShards.manifest]）。强 ETag = 世界 ETag；
     * 条件请求与 `v=`/`if-match=v` 同其它快照派生路由。未知世界或非分片世界 404。
     */
    private fun serveManifest(ex: HttpExchange, world: String) {
        ex.vary += "Accept-Encoding"
        val store = api.map(world) as? ShardedVmapStore ?: return ex.sendError(404)
        val view = store.view()
        val v = validate(ex, listOf(view.etag), CACHE_REVALIDATE, identity = false, announce = true) ?: return
        val gzip = ex.acceptsGzip()
        val head = v.head(200).set("Content-Type", JSON)
        if (gzip) head.set("Content-Encoding", "gzip")
        fun plain() = derived.getOrBuild("manifest\u0000$world", view.etag, ::bytesWeight) {
            HttpShards.manifest(view).toByteArray(UTF_8)
        }
        val body = if (gzip) derived.getOrBuild("manifest-gz\u0000$world", view.etag, ::bytesWeight) {
            HttpEncoding.gzip(plain())
        } else plain()
        ex.send(head, body)
    }

    /**
     * 全世界共享调色板 `GET /api/v1/worlds/{world}/palette`：正文为 8 字节头（`u32 uncompressedSize, u32 crc32`）+ Zstd 帧，
     * 强 ETag = 调色板 ETag，identity、不支持 Range。未知世界或非分片世界 404。
     */
    private fun servePalette(ex: HttpExchange, world: String) {
        val store = api.map(world) as? ShardedVmapStore ?: return ex.sendError(404)
        val view = store.view()
        val v = validate(ex, listOf(view.paletteEtag), CACHE_VMAP, identity = true, announce = true) ?: return
        ex.send(v.head(200).set("Content-Type", OCTET), view.paletteFrame)
    }

    /** 2D 俯视瓦片的最长同步等待；超出回 503 + Retry-After，后台继续生成（测试可调） */
    @Volatile var overviewWaitMillis: Long = OVERVIEW_WAIT_MILLIS

    /**
     * 2D 俯视瓦片 `GET /api/v1/worlds/{world}/overview?level=&x=&z=`（见 [OverviewTiles]）：JPEG/PNG，强 ETag 为所含分片
     * ETag 与 resourcesHash 的复合摘要，条件请求与 `v=`/`if-match=v` 同其它快照派生路由；没有所含分片回 204。
     * 生成在 [OverviewService] 的后台线程，本请求（含分片换代重试）合计至多等 [overviewWaitMillis]。未分片世界或未启用 404。
     */
    private fun serveOverview(ex: HttpExchange, world: String) {
        val store = api.map(world) as? ShardedVmapStore ?: return ex.sendError(404)
        val service = api.overview() ?: return ex.sendError(404)
        val tile = OverviewTiles.parse(ex.req.query) ?: return ex.sendError(400)
        // One wait budget for the whole request, even when a shard changes mid-build and the tile is retried.
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(overviewWaitMillis)
        repeat(SHARD_ATTEMPTS) {
            val baked = api.baked()
            val colors = baked.overview ?: return ex.unavailable(2)
            val view = store.view()
            // A warm level-7 tile (including 304) need not walk and hash up to 4096 shards again.
            val version = overviewVersions.getOrBuild("$world\u0000$tile", "${view.etag}:${baked.hash}", { 512L }) {
                val members = OverviewTiles.members(view, tile)
                OverviewVersion(OverviewTiles.etag(baked.hash, tile, members), members.isEmpty())
            }
            val etag = version.etag
            val v = validate(ex, listOf(etag), CACHE_REVALIDATE, identity = false) ?: return
            if (version.empty) return ex.send(v.head(204), null)
            val left = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
            if (left <= 0) return ex.unavailable(1)
            when (val r = service.image(world, store, view, tile, etag, OverviewService.Colors(baked.hash, colors), left)) {
                is OverviewService.Result.Ready -> return ex.send(v.head(200).set("Content-Type", r.image.contentType), r.image.bytes)
                OverviewService.Result.Busy -> return ex.unavailable(1)
                OverviewService.Result.Stale -> {}
            }
        }
        ex.unavailable(1)
    }

    private fun bytesWeight(b: ByteArray): Long = b.size + 64L

    private companion object {
        const val OCTET = "application/octet-stream"

        /** 派生表示缓存（列式目录 + 坐标 + gzip 副本等）的估算堆上限，保证 < 50 MB */
        const val CACHE_BUDGET = 48L * 1024 * 1024
        /** 派生表示缓存的条目上限 */
        const val CACHE_ENTRIES = 64
        const val SHARD_GZIP_BUDGET = 4L * 1024 * 1024
        const val SHARD_GZIP_ENTRIES = 4096
        /** 聚合 YCR1 / 单个分片列 z 值的堆内上限，超过则走临时文件 */
        const val AGGREGATE_MEMORY_BYTES = 1L * 1024 * 1024
        /** 分片快照与世界视图不同代时的最大重取次数，超出回 503 */
        const val SHARD_ATTEMPTS = 3
        /** 小包 /macro 缓存的估算堆上限与条目上限（与 [CACHE_BUDGET] 合计仍 < 64 MB） */
        const val MACRO_CACHE_BUDGET = 12L * 1024 * 1024
        const val MACRO_CACHE_ENTRIES = 512
        /** 冷目录/索引构建的并发许可数与最长等待 */
        const val COLD_INDEX_PERMITS = 2
        const val COLD_INDEX_WAIT_MILLIS = 5_000L
        const val GATE_POLL_NANOS = 50_000_000L
        const val OVERVIEW_WAIT_MILLIS = 1_500L
        const val CACHE_VMAP = "no-cache, no-transform"
        /** URL 已用 `v=<快照 ETag>` 钉死版本的快照派生响应 */
        const val CACHE_SNAPSHOT = "public, max-age=604800, immutable, no-transform"
    }
}
