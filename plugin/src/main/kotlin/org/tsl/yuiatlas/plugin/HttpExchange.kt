package org.tsl.yuiatlas.plugin

import java.nio.charset.StandardCharsets.UTF_8
import java.util.concurrent.atomic.AtomicInteger

internal const val JSON = "application/json; charset=utf-8"
private const val EXPOSE = "X-YuiAtlas-If-Match, ETag, Content-Range, Accept-Ranges, Content-Length, Content-Encoding, Last-Modified"
internal const val CACHE_NONE = "no-store"
internal const val CACHE_REVALIDATE = "no-cache"
internal const val CACHE_IMMUTABLE = "public, max-age=31536000, immutable"

/** 请求和响应状态仅由连接工作线程访问；升级后立即从 HTTP drain 计数中移除。 */
internal class HttpExchange(
    val conn: HttpConnection,
    private val requests: AtomicInteger,
    private val running: () -> Boolean,
    private val securityPolicy: String,
) : AutoCloseable {
    lateinit var req: HttpRequest
    var keepAlive = false
    var committed = false
    var corsOrigin: String? = null
    val vary = LinkedHashSet<String>()
    val isHead: Boolean get() = ::req.isInitialized && req.method == "HEAD"
    private var active = true

    init {
        requests.incrementAndGet()
    }

    override fun close() {
        if (active) {
            active = false
            requests.decrementAndGet()
        }
    }

    fun acceptsGzip() = HttpEncoding.acceptsGzip(req.header("accept-encoding"))

    fun sendJson(body: String, cache: String, etag: Boolean) {
        val payload = body.toByteArray(UTF_8)
        val tag = if (etag) HttpEncoding.etag(payload) else null
        sendJsonBytes(payload, cache, tag)
    }

    fun sendJsonBytes(payload: ByteArray, cache: String, tag: String?, gzip: Boolean = false) {
        val head = HttpResponseHead(200).set("Content-Type", JSON).set("Cache-Control", cache)
        if (tag != null) {
            head.set("ETag", tag)
            val inm = req.header("if-none-match")
            if (inm != null && EntityTags.ifNoneMatch(inm, tag)) {
                send(HttpResponseHead(304).set("ETag", tag).set("Cache-Control", cache), null)
                return
            }
        }
        if (gzip) head.set("Content-Encoding", "gzip")
        send(head, payload)
    }

    /** 内存中的静态资源直接按区间写出；底层 HttpConnection 负责分块和写超时巡检。 */
    fun sendAsset(
        bytes: ByteArray, etag: String?, contentType: String, cache: String,
        ranges: Boolean = false, contentEncoding: String? = null,
    ) {
        ranged(bytes.size.toLong(), etag, contentType, cache, ranges, contentEncoding = contentEncoding) { head, start, count ->
            commit(head, count)
            if (!isHead) conn.output.write(bytes, start.toInt(), count.toInt())
            conn.output.flush()
        }
    }

    /**
     * If-Match → If-None-Match → If-Range → Range。v1 不提供 Last-Modified，日期不能命中。
     * [etag] 为 null 表示无校验器：If-Match 仅 `*` 通过，If-None-Match 仅 `*` 命中，且必须 [ranges]=false。
     * HEAD 一律忽略 Range 与 If-Range，回与无 Range 的 GET 相同的 200 头；If-Match/If-None-Match 照常生效。
     */
    fun ranged(
        length: Long,
        etag: String?,
        contentType: String,
        cache: String,
        ranges: Boolean = true,
        strictRange: Boolean = false,
        contentEncoding: String? = null,
        respond: (HttpResponseHead, Long, Long) -> Unit,
    ) {
        require(etag == null || (HttpResponseHead.isFieldValue(etag) && etag.isNotEmpty())) { "invalid etag" }
        require(!ranges || etag != null) { "ranges require a strong validator" }
        fun base(status: Int) = HttpResponseHead(status).set("Cache-Control", cache).also { h ->
            if (etag != null) h.set("ETag", etag)
            h.set("Accept-Ranges", if (ranges) "bytes" else "none")
            if (strictRange) h.set("X-YuiAtlas-If-Match", "v")
            if (contentEncoding != null && (status < 400 || contentEncoding == "identity")) h.set("Content-Encoding", contentEncoding)
        }

        req.header("if-match")?.let { im ->
            val ok = if (etag == null) im.trim() == "*" else EntityTags.ifMatch(im, etag)
            if (!ok) return sendError(412, base(412))
        }
        val inm = req.header("if-none-match")
        if (inm != null) {
            val hit = if (etag == null) inm.trim() == "*" else EntityTags.ifNoneMatch(inm, etag)
            if (hit) return send(base(304), null)
        }
        var range = if (!ranges || isHead) HttpRange.None else HttpRange.parse(req.header("range"), length, strictRange)
        val ifRange = req.header("if-range")?.trim()
        if (ifRange != null && range != HttpRange.None && (!ifRange.startsWith('"') || ifRange != etag)) {
            range = HttpRange.None
        }
        val (head, start, count) = when (val r = range) {
            HttpRange.Unsatisfiable -> {
                val h = base(416).set("Content-Range", "bytes */$length")
                return sendError(416, h)
            }
            is HttpRange.Slice -> Triple(
                base(206).set("Content-Range", "bytes ${r.start}-${r.endInclusive}/$length"), r.start, r.length,
            )
            HttpRange.None -> Triple(base(200), 0L, length)
        }
        head.set("Content-Type", contentType)
        respond(head, start, count)
    }

    /** 每份响应至多分配一个分块缓冲区，read 必须填满请求的区间。 */
    fun stream(head: HttpResponseHead, start: Long, count: Long, read: (Long, ByteArray, Int, Int) -> Unit) {
        // 先读首块再提交响应头：兼容视图的单帧 Range 若读取失败（分片已换代），仍可回 412 而非截断的 200/206
        var offset = start
        val end = start + count
        if (isHead || count == 0L) {
            commit(head, count)
            return conn.output.flush()
        }
        val bytes = ByteArray(minOf(count, conn.chunkSize.toLong()).toInt())
        while (offset < end) {
            val n = minOf(end - offset, conn.chunkSize.toLong()).toInt()
            read(offset, bytes, 0, n)
            if (offset == start) commit(head, count)
            conn.output.write(bytes, 0, n)
            offset += n
        }
        conn.output.flush()
    }

    /** 503 + Retry-After（错误响应一律 no-store） */
    fun unavailable(retryAfterSeconds: Int) =
        sendError(503, HttpResponseHead(503).set("Retry-After", retryAfterSeconds.toString()))

    fun sendError(status: Int, head: HttpResponseHead = HttpResponseHead(status)) {
        head.set("Content-Type", JSON).set("Cache-Control", CACHE_NONE)
        send(head, HttpStatus.errorBody(status))
    }

    /** body 为 null 表示无实体（204/304）；HEAD 请求保留 Content-Length 但不写实体 */
    fun send(head: HttpResponseHead, body: ByteArray?) {
        val noBody = head.status == 204 || head.status == 304
        commit(head, if (noBody) null else (body?.size ?: 0).toLong())
        val out = conn.output
        if (!noBody && body != null && !isHead) out.write(body)
        out.flush()
    }

    fun commit(head: HttpResponseHead, contentLength: Long?) {
        head.set("Date", HttpDates.now())
        head.set("Server", "YuiAtlas")
        head.set("X-Content-Type-Options", "nosniff")
        head.set("Referrer-Policy", "no-referrer")
        head.set("Content-Security-Policy", securityPolicy)
        corsOrigin?.let {
            head.set("Access-Control-Allow-Origin", it)
            head.set("Access-Control-Expose-Headers", EXPOSE)
        }
        if (vary.isNotEmpty()) head.set("Vary", vary.joinToString(", "))
        if (contentLength != null) head.set("Content-Length", contentLength.toString())
        if (!running()) keepAlive = false
        head.set("Connection", if (keepAlive) "keep-alive" else "close")
        committed = true
        conn.output.write(head.encode())
    }
}
