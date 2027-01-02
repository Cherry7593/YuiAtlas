package org.tsl.yuiatlas.plugin

import com.google.gson.Gson
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/**
 * 群系与结构搜索的只读接口（docs/http-api-v1.md §5.9）：
 * - `/api/v1/worlds/{world}/explorer`：目录，可按 `kind`、`source`、`q` 过滤；
 * - `/api/v1/worlds/{world}/explorer/{structures|biomes}?id=`：一种结构的坐标或一种群系的网格，按离 `x`/`z` 的距离排序，至多 `limit` 条。
 *
 * 功能关闭、世界未知、索引不可用，以及 ID 不存在或被隐藏，一律是同样的 404。
 * 响应一律 `no-cache`，不支持 `v=` 的长期缓存：隐藏规则改动后，中间缓存不得继续给出旧内容。
 */
internal class HttpExplorerRoutes(private val api: AtlasApi, private val running: () -> Boolean) : AutoCloseable {
    private val cache = HttpCache(CACHE_BUDGET, CACHE_ENTRIES)
    private val gate = Semaphore(BUILD_PERMITS)
    private val json = Gson()

    /** 查询许可等待超时或服务器关闭中 */
    private class Busy : RuntimeException(null, null, false, false)

    private class Filter(val kind: ExplorerKind?, val origin: ExplorerOrigin?, val text: String) {
        fun accepts(e: ExplorerService.Entry) = (kind == null || e.kind == kind) && (origin == null || e.origin == origin) &&
            (text.isEmpty() || e.id.contains(text) || e.name.lowercase().contains(text))
    }

    override fun close() = cache.clear()

    fun serve(ex: HttpExchange, world: String, rest: List<String>) {
        ex.vary += "Accept-Encoding"
        val target = api.explorer()?.world(world) ?: return ex.sendError(404)
        val query = ex.req.query
        val kind = rest.firstOrNull()?.let { ExplorerKind.parse(it) ?: return ex.sendError(404) }
        if (rest.size > 1) return ex.sendError(404)
        val answer: (Long) -> Boolean
        if (kind == null) {
            val filter = filter(query) ?: return ex.sendError(400)
            answer = { revision -> catalog(ex, target, revision, filter) }
        } else {
            val id = query["id"]?.takeIf { it.isNotEmpty() } ?: return ex.sendError(400)
            val x = coordinate(query["x"]) ?: return ex.sendError(400)
            val z = coordinate(query["z"]) ?: return ex.sendError(400)
            val limit = (if ("limit" in query) query["limit"]?.queryInt() else DEFAULT_LIMIT)?.takeIf { it in 1..MAX_LIMIT }
                ?: return ex.sendError(400)
            answer = { revision -> positions(ex, target, revision, kind, id.lowercase(), x, z, limit) }
        }
        try {
            repeat(ATTEMPTS) {
                try {
                    if (answer(target.index!!.revision)) return
                } catch (_: ExplorerIndex.StaleRevisionException) {
                    // 索引刚更新：换新版本重新校验，绝不给新内容贴旧 ETag
                }
            }
        } catch (_: Busy) {
        }
        ex.unavailable(1)
    }

    private fun filter(query: Map<String, String>): Filter? {
        val kind = query["kind"]?.let { ExplorerKind.parse(it) ?: return null }
        val origin = query["source"]?.takeIf { it != "all" }?.let { ExplorerOrigin.parse(it) ?: return null }
        val text = query["q"].orEmpty().trim().lowercase()
        return if (text.length > MAX_TEXT) null else Filter(kind, origin, text)
    }

    private fun coordinate(raw: String?): Int? = if (raw == null) 0 else raw.queryInt()?.takeIf { it in -MAX_COORDINATE..MAX_COORDINATE }

    private fun catalog(ex: HttpExchange, w: ExplorerService.World, revision: Long, f: Filter): Boolean {
        val all = listing(w, revision)
        return respond(ex, w, revision, "catalog\n${f.kind}\n${f.origin}\n${f.text}") {
            fun list(kind: ExplorerKind) = all.entries.filter { it.kind == kind && f.accepts(it) }.map {
                linkedMapOf("id" to it.id, "name" to it.name, "source" to it.origin.key, "count" to it.count)
            }
            json.toJson(linkedMapOf(
                "world" to w.world.id,
                "complete" to all.complete,
                "gridBlocks" to ExplorerIndex.CELL_BLOCKS,
                "structures" to list(ExplorerKind.STRUCTURES),
                "biomes" to list(ExplorerKind.BIOMES),
            )).toByteArray()
        }
    }

    private fun positions(ex: HttpExchange, w: ExplorerService.World, revision: Long, kind: ExplorerKind, id: String,
                          x: Int, z: Int, limit: Int): Boolean {
        val entry = listing(w, revision).entries.firstOrNull { it.kind == kind && it.id == id }
        if (entry == null) {
            ex.sendError(404)
            return true
        }
        return respond(ex, w, revision, "${kind.key}\n$id\n$x\n$z\n$limit") {
            val rows = w.find(entry, revision, x, z, limit)
            val out = StringBuilder(rows.size * 16 + 256)
            out.append("{\"world\":").append(json.toJson(w.world.id)).append(",\"kind\":\"").append(kind.key)
                .append("\",\"id\":").append(json.toJson(id)).append(",\"name\":").append(json.toJson(entry.name))
                .append(",\"source\":\"").append(entry.origin.key).append("\",\"total\":").append(entry.count)
                .append(",\"truncated\":").append(rows.size < entry.count)
            if (kind == ExplorerKind.BIOMES) out.append(",\"gridBlocks\":").append(ExplorerIndex.CELL_BLOCKS).append(",\"cells\":[")
            else out.append(",\"points\":[")
            for ((i, row) in rows.withIndex()) {
                if (i > 0) out.append(',')
                row.joinTo(out, ",", "[", "]")
            }
            out.append("]}").toString().toByteArray()
        }
    }

    /** 已过滤隐藏项的目录，按索引版本缓存 */
    private fun listing(w: ExplorerService.World, revision: Long): ExplorerService.Listing =
        cache.getOrBuild("listing\u0000${w.world.id}", w.etag(revision, ""), { l: ExplorerService.Listing -> l.entries.size * 256L + 64 }) {
            guarded { w.catalog(revision) }
        }

    private fun respond(ex: HttpExchange, w: ExplorerService.World, revision: Long, query: String, build: () -> ByteArray): Boolean {
        val etag = w.etag(revision, query)
        val inm = ex.req.header("if-none-match")
        if (inm != null && EntityTags.ifNoneMatch(inm, etag)) {
            ex.send(HttpResponseHead(304).set("ETag", etag).set("Cache-Control", CACHE_REVALIDATE), null)
            return true
        }
        val gzip = ex.acceptsGzip()
        val body = cache.getOrBuild("${w.world.id}\u0000$gzip\u0000$query", etag, { b: ByteArray -> b.size + 512L }) {
            guarded { build().let { if (gzip) HttpEncoding.gzip(it) else it } }
        }
        ex.sendJsonBytes(body, CACHE_REVALIDATE, etag, gzip)
        return true
    }

    /** 至多 [BUILD_PERMITS] 个响应同时查询、编码和压缩，其余短暂等待，拿不到回 503；不可嵌套 */
    private fun <T> guarded(build: () -> T): T {
        val acquired = try {
            running() && gate.tryAcquire(WAIT_MILLIS, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
        if (!acquired) throw Busy()
        try {
            return build()
        } finally {
            gate.release()
        }
    }

    private companion object {
        const val DEFAULT_LIMIT = 1_000
        const val MAX_LIMIT = 50_000
        const val MAX_TEXT = 64
        const val MAX_COORDINATE = 30_000_000
        const val ATTEMPTS = 3
        const val BUILD_PERMITS = 2
        const val WAIT_MILLIS = 2_000L
        const val CACHE_BUDGET = 8L * 1024 * 1024
        const val CACHE_ENTRIES = 128
    }
}
