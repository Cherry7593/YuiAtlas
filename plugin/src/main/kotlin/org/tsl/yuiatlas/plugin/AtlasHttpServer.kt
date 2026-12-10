package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VmapSnapshot
import java.io.EOFException
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.nio.ByteOrder.LITTLE_ENDIAN
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Path
import java.security.MessageDigest
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger
import java.util.logging.Level
import java.util.logging.Logger

/**
 * YuiAtlas 轻量 HTTP/1.1 + WebSocket 服务器，零第三方依赖，自带线程，不触碰任何服务端调度器。
 *
 * 线程模型：一个平台守护线程负责 accept，每个连接一个虚拟线程，WebSocket 额外一个写虚拟线程，
 * 一个守护巡检线程断开写停滞的连接。[broadcast] 可从任意线程调用且永不阻塞。
 *
 * 路由见 [dispatch]。仅 `/api/v1/status` 在 token 非空时校验 `Authorization: Bearer`（不接受 URL token），其余公开。
 */
class AtlasHttpServer(
    private val bind: String,
    private val port: Int,
    cors: List<String>,
    token: String,
    staticDir: Path?,
    private val api: AtlasApi,
    private val limits: HttpLimits = HttpLimits(),
    private val logger: Logger = Logger.getLogger("YuiAtlas.http"),
    loader: ClassLoader = AtlasHttpServer::class.java.classLoader,
) : AutoCloseable {
    private val corsAny = cors.any { it.trim() == "*" }
    private val corsOrigins = cors.map(::normalizeOrigin).filter { it.isNotEmpty() && it != "*" }.toSet()
    private val corsEnabled = corsAny || corsOrigins.isNotEmpty()
    private val tokenDigest: ByteArray? = token.takeIf { it.isNotBlank() }?.let(::sha256)
    private val statics = HttpStaticFiles(staticDir, loader)

    private val connections: MutableSet<HttpConnection> = ConcurrentHashMap.newKeySet()
    private val sessions: MutableSet<WebSocketSession> = ConcurrentHashMap.newKeySet()
    private val connPermits = Semaphore(limits.maxConnections)
    private val wsPermits = Semaphore(limits.maxWebSockets)
    private val state = AtomicInteger(NEW)
    private val workers = Thread.ofVirtual().name("YuiAtlas-http-", 0).factory()

    /** 串行化 [start] 与 [close]：二者互斥，close 不会与半启动状态交错 */
    private val lifecycle = Any()

    @Volatile
    private var server: ServerSocket? = null
    private var acceptor: Thread? = null
    private var reaper: ScheduledExecutorService? = null

    /** 实际监听端口；port=0 时为系统分配值。未启动或绑定失败时为 -1 */
    val localPort: Int get() = server?.localPort ?: -1

    /** 当前已握手且未结束的 WebSocket 数 */
    val wsCount: Int get() = sessions.size

    /**
     * 绑定并开始接收连接。bind 为空串或 "0.0.0.0" 时监听全部地址。
     * 绑定或线程启动失败时抛出原异常，已创建的监听 socket 与巡检线程全部释放，实例进入关闭态不可复用；
     * 重复调用或已关闭后调用抛 [IllegalStateException]。与 [close] 互斥执行。
     */
    fun start() {
        synchronized(lifecycle) {
            check(state.get() == NEW) { "AtlasHttpServer already started or closed" }
            val ss = ServerSocket()
            var sweeper: ScheduledExecutorService? = null
            try {
                ss.reuseAddress = true
                val address = if (bind.isBlank()) InetSocketAddress(port) else InetSocketAddress(bind.trim(), port)
                ss.bind(address, limits.backlog)
                val sweep = maxOf(100L, minOf(1_000L, limits.writeStallMillis / 4))
                val sched = Executors.newSingleThreadScheduledExecutor { r ->
                    Thread(r, "YuiAtlas-http-reaper").apply { isDaemon = true }
                }
                sweeper = sched
                sched.scheduleWithFixedDelay({ reapStalled() }, sweep, sweep, TimeUnit.MILLISECONDS)
                server = ss
                reaper = sched
                state.set(RUNNING)
                acceptor = Thread.ofPlatform().daemon(true).name("YuiAtlas-http-accept").start { acceptLoop(ss) }
            } catch (e: Throwable) {
                state.set(CLOSED)
                server = null
                reaper = null
                acceptor = null
                runCatching { ss.close() }
                sweeper?.shutdownNow()
                throw e
            }
        }
    }

    /** 向所有 WebSocket 广播一条文本消息。非阻塞；慢客户端超出队列上限会被单独断开 */
    fun broadcast(json: String) {
        if (state.get() != RUNNING || sessions.isEmpty()) return
        val frame = WebSocketCodec.text(json)
        for (s in sessions) s.send(frame)
    }

    /**
     * 停止监听，向 WebSocket 发 1001 关闭帧并等待至多 closeGraceMillis，随后强制断开全部连接。
     * 幂等，可在任意线程调用；与 [start] 互斥执行，未启动时调用会使实例永久关闭。
     */
    override fun close() {
        synchronized(lifecycle) {
            val prev = state.getAndSet(CLOSED)
            if (prev != RUNNING) return
            try {
                runCatching { server?.close() }
                for (s in sessions) s.close(1001, "server shutting down")
                val deadline = System.nanoTime() + limits.closeGraceMillis * 1_000_000
                try {
                    while (sessions.isNotEmpty() && System.nanoTime() < deadline) Thread.sleep(10)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            } finally {
                for (c in connections) c.abort()
                reaper?.shutdownNow()
                try {
                    acceptor?.join(Duration.ofMillis(maxOf(limits.closeGraceMillis, 100L)))
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
        }
    }

    // ---------------------------------------------------------------- 连接管理

    private fun acceptLoop(ss: ServerSocket) {
        while (state.get() == RUNNING) {
            val socket = try {
                ss.accept()
            } catch (e: IOException) {
                if (state.get() != RUNNING) break
                logger.log(Level.WARNING, "YuiAtlas HTTP accept failed", e)
                try {
                    Thread.sleep(50)
                } catch (_: InterruptedException) {
                    break
                }
                continue
            }
            if (!connPermits.tryAcquire()) {
                rejectBusy(socket)
                continue
            }
            val conn = try {
                socket.tcpNoDelay = true
                HttpConnection(socket, limits.chunkSize)
            } catch (e: IOException) {
                runCatching { socket.close() }
                connPermits.release()
                continue
            }
            connections += conn
            if (state.get() != RUNNING) {
                release(conn)
                break
            }
            try {
                workers.newThread { serve(conn) }.start()
            } catch (t: Throwable) {
                release(conn)
                logger.log(Level.WARNING, "YuiAtlas HTTP worker start failed", t)
            }
        }
    }

    private fun rejectBusy(socket: Socket) {
        try {
            socket.soTimeout = 1_000
            val body = HttpStatus.errorBody(503)
            val head = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n" +
                "Content-Length: ${body.size}\r\nRetry-After: 5\r\nConnection: close\r\n\r\n"
            socket.getOutputStream().apply { write(head.toByteArray(ISO_8859_1) + body); flush() }
        } catch (_: IOException) {
        } finally {
            runCatching { socket.close() }
        }
    }

    private fun release(conn: HttpConnection) {
        conn.abort()
        if (connections.remove(conn)) connPermits.release()
    }

    private fun reapStalled() {
        val now = System.nanoTime()
        for (c in connections) {
            if (c.stalledMillis(now) > limits.writeStallMillis) c.abort()
        }
    }

    private fun serve(conn: HttpConnection) {
        try {
            var served = 0
            while (state.get() == RUNNING) {
                val idle = if (served == 0) limits.headerTimeoutMillis else limits.keepAliveTimeoutMillis
                if (!conn.input.awaitByte(idle)) break
                val deadline = System.nanoTime() + limits.headerTimeoutMillis * 1_000_000
                val req = try {
                    HttpRequest.parse(conn.input, limits, deadline) ?: break
                } catch (e: HttpException) {
                    val ex = Exchange(conn, null, keepAlive = false)
                    sendError(ex, e.status)
                    break
                }
                served++
                val keep = req.keepAlive && served < limits.maxRequestsPerConnection
                val ex = Exchange(conn, req, keep)
                val upgraded = try {
                    dispatch(ex)
                } catch (e: IOException) {
                    throw e
                } catch (t: Throwable) {
                    logger.log(Level.WARNING, "YuiAtlas HTTP handler failed for ${req.method} ${req.rawPath}", t)
                    if (ex.committed) break
                    ex.keepAlive = false
                    sendError(ex, 500)
                    false
                }
                if (upgraded || !ex.keepAlive || state.get() != RUNNING) break
            }
        } catch (_: SocketTimeoutException) {
        } catch (_: EOFException) {
        } catch (_: IOException) {
        } catch (t: Throwable) {
            logger.log(Level.WARNING, "YuiAtlas HTTP connection failed", t)
        } finally {
            release(conn)
        }
    }

    // ---------------------------------------------------------------- 路由

    private class Exchange(val conn: HttpConnection, val req: HttpRequest?, var keepAlive: Boolean) {
        var committed = false
        var corsOrigin: String? = null
        val vary = LinkedHashSet<String>()
        val isHead: Boolean get() = req?.method == "HEAD"
    }

    /** 处理一个请求；返回 true 表示连接已升级为 WebSocket 且会话已结束 */
    private fun dispatch(ex: Exchange): Boolean {
        val req = ex.req!!
        val origin = req.header("origin")
        if (corsEnabled) ex.vary += "Origin"
        if (origin != null && originAllowed(origin)) ex.corsOrigin = origin

        if (req.rawPath == "*") {
            send(ex, HttpResponseHead(204).set("Allow", ALLOW), null)
            return false
        }
        val segs = req.segments ?: run {
            sendError(ex, 400)
            return false
        }
        if (req.method == "OPTIONS") {
            preflight(ex, origin)
            return false
        }
        if (req.method != "GET" && req.method != "HEAD") {
            sendError(ex, 405, HttpResponseHead(405).set("Allow", ALLOW))
            return false
        }
        when {
            segs == listOf("") || segs.firstOrNull() == "assets" -> serveStatic(ex, segs)
            segs.size >= 2 && segs[0] == "api" && segs[1] == "v1" -> routeApi(ex, segs.drop(2))
            segs == listOf("ws", "v1", "live") -> return upgradeWebSocket(ex)
            else -> sendError(ex, 404)
        }
        return false
    }

    private fun preflight(ex: Exchange, origin: String?) {
        val req = ex.req!!
        val requestedMethod = req.header("access-control-request-method")
        if (origin == null || requestedMethod == null) {
            send(ex, HttpResponseHead(204).set("Allow", ALLOW), null)
            return
        }
        if (ex.corsOrigin == null) {
            sendError(ex, 403)
            return
        }
        ex.vary += "Access-Control-Request-Method"
        ex.vary += "Access-Control-Request-Headers"
        val head = HttpResponseHead(204)
            .set("Allow", ALLOW)
            .set("Access-Control-Allow-Methods", ALLOW)
            .set("Access-Control-Allow-Headers", "Authorization, Range, If-Match, If-None-Match, If-Range, If-Modified-Since, Content-Type")
            .set("Access-Control-Max-Age", "600")
        send(ex, head, null)
    }

    private fun routeApi(ex: Exchange, path: List<String>) {
        when {
            path == listOf("meta") -> sendJson(ex, api.meta(), CACHE_REVALIDATE, etag = true)
            path == listOf("status") -> {
                if (!authorized(ex.req!!)) {
                    sendError(ex, 401, HttpResponseHead(401).set("WWW-Authenticate", "Bearer realm=\"YuiAtlas\""))
                } else {
                    sendJson(ex, api.status(), CACHE_NONE, etag = false)
                }
            }
            path == listOf("players") -> sendJson(ex, api.players(), CACHE_NONE, etag = false)
            path == listOf("resources", "baked.json") -> serveBaked(ex)
            path.size == 3 && path[0] == "resources" && path[1] == "atlas" -> serveAtlas(ex, path[2])
            path.size == 3 && path[0] == "worlds" && path[1].isNotEmpty() && path[2] == "markers" -> {
                val body = api.markers(path[1])
                if (body == null) sendError(ex, 404) else sendJson(ex, body, CACHE_REVALIDATE, etag = true)
            }
            path.size == 3 && path[0] == "worlds" && path[1].isNotEmpty() && path[2] == "map.vmap" -> serveMap(ex, path[1])
            path.size == 3 && path[0] == "worlds" && path[1].isNotEmpty() && (path[2] == "index" || path[2] == "coords") ->
                serveIndex(ex, path[1], coords = path[2] == "coords")
            path.size == 3 && path[0] == "worlds" && path[1].isNotEmpty() && path[2] == "macro" -> serveMacro(ex, path[1])
            path.size == 3 && path[0] == "worlds" && path[1].isNotEmpty() && path[2] == "frame" -> serveFrame(ex, path[1])
            else -> sendError(ex, 404)
        }
    }

    // ---------------------------------------------------------------- 鉴权与 CORS

    /** token 为空时不鉴权；否则仅接受 `Authorization: Bearer <token>`（严禁 URL token），摘要定长比较 */
    private fun authorized(req: HttpRequest): Boolean {
        val expected = tokenDigest ?: return true
        val auth = req.header("authorization")
        if (auth == null || auth.length <= 7 || !auth.regionMatches(0, "Bearer ", 0, 7, ignoreCase = true)) return false
        val presented = auth.substring(7).trim()
        return MessageDigest.isEqual(sha256(presented), expected)
    }

    private fun originAllowed(origin: String): Boolean = corsAny || normalizeOrigin(origin) in corsOrigins

    // ---------------------------------------------------------------- 资源处理

    /** JSON 响应，不压缩；etag=true 时用内容摘要作强 ETag 支持条件请求 */
    private fun sendJson(ex: Exchange, body: String, cache: String, etag: Boolean) {
        val req = ex.req!!
        val payload = body.toByteArray(UTF_8)
        val head = HttpResponseHead(200)
            .set("Content-Type", JSON)
            .set("Cache-Control", cache)
        if (etag) {
            val tag = "\"" + HttpEncoding.digestTag(payload) + "\""
            head.set("ETag", tag)
            val inm = req.header("if-none-match")
            if (inm != null && EntityTags.ifNoneMatch(inm, tag)) {
                send(ex, HttpResponseHead(304).set("ETag", tag).set("Cache-Control", cache), null)
                return
            }
        }
        send(ex, head, payload)
    }

    /** 烘焙资源（协商 gzip 的路由之一，另见 /index）：ETag 为引号 resourcesHash；仅 `?v=<hash>` 等于当前 hash 时 immutable */
    private fun serveBaked(ex: Exchange) {
        val req = ex.req!!
        val baked = api.baked()
        val gzip = baked.gzip.isNotEmpty() && HttpEncoding.acceptsGzip(req.header("accept-encoding"))
        val hash = bakedHash(baked)
        val tag = "\"" + hash + "\""
        val cache = if (req.query["v"] == hash) CACHE_IMMUTABLE else CACHE_REVALIDATE
        ex.vary += "Accept-Encoding"
        val inm = req.header("if-none-match")
        if (inm != null && EntityTags.ifNoneMatch(inm, tag)) {
            send(ex, HttpResponseHead(304).set("ETag", tag).set("Cache-Control", cache), null)
            return
        }
        val head = HttpResponseHead(200)
            .set("Content-Type", JSON)
            .set("Cache-Control", cache)
            .set("ETag", tag)
        if (gzip) head.set("Content-Encoding", "gzip")
        send(ex, head, if (gzip) baked.gzip else baked.json)
    }

    /** 对外版本号（即 resourcesHash / baked.json ETag 不透明值）：只接受 ASCII 字母数字与 `-_.`，否则用内容摘要 */
    private fun bakedHash(baked: BakedAsset): String =
        baked.hash.takeIf { h -> h.isNotEmpty() && h.all { it.isLetterOrDigit() && it.code < 128 || it in "-_." } }
            ?: HttpEncoding.digestTag(baked.json)

    /**
     * 烘焙贴图图集 `GET /api/v1/resources/atlas/{i}.png?v=<resourcesHash>`：同一 [BakedAsset] 实例内取 hash 与图集，
     * `v` 必须等于当前 hash，否则缺省 400、不符 412（`no-store`），绝不把新图集发给旧 baked.json 的 UV。
     * 命中时 URL 即版本，强缓存 immutable；ETag `"<hash>-atlas-<i>"`，不支持 Range。序号越界或非规范十进制 404。
     */
    private fun serveAtlas(ex: Exchange, name: String) {
        val index = ATLAS_NAME.matchEntire(name)?.groupValues?.get(1)?.toInt() ?: return sendError(ex, 404)
        val baked = api.baked()
        val hash = bakedHash(baked)
        val v = ex.req!!.query["v"] ?: return sendError(ex, 400)
        if (v != hash) return sendError(ex, 412)
        val png = baked.atlases.getOrNull(index) ?: return sendError(ex, 404)
        serveRanged(ex, png.size.toLong(), "\"$hash-atlas-$index\"", "image/png", CACHE_IMMUTABLE, null, ranges = false) { offset, n ->
            png.copyOfRange(offset.toInt(), offset.toInt() + n)
        }
    }

    private val indexGzipCache = ConcurrentHashMap<String, Pair<String, ByteArray>>()
    private val coordsCache = ConcurrentHashMap<String, Pair<String, CoordsEntry>>()
    private val frameIndexCache = ConcurrentHashMap<String, Pair<String, MacroTiles.Index>>()

    /** LOD0..4 列式目录（/macro 与 /frame 共用），每个世界单飞构建并按快照 ETag 缓存 */
    private fun frameIndex(world: String, s: VmapSnapshot): MacroTiles.Index =
        frameIndexCache.pinned(world, s.etag) {
            val h = s.header
            val bytes = s.read(h.indexOffset, VMAP_ENTRY_SIZE * h.indexCount)
            MacroTiles.Index.parse(bytes, h.indexCount, h.indexCrc32, h.paletteOffset)
        }

    /** 从快照按块原样流式输出一帧压缩字节 */
    private fun writeFrame(ex: Exchange, s: VmapSnapshot, r: MacroTiles.Record) {
        val out = ex.conn.output
        var at = 0L
        while (at < r.compressedSize) {
            val n = minOf(r.compressedSize - at, limits.chunkSize.toLong()).toInt()
            val bytes = s.read(r.offset + at, n)
            if (bytes.size != n) throw EOFException("short frame read")
            out.write(bytes)
            at += n
        }
    }

    /**
     * 单帧 `GET /api/v1/worlds/{world}/frame?lod=<0..4>&x=<scX>&z=<scZ>`：免下载目录直接取一帧。
     * 正文 = `u32 uncompressedSize, u32 crc32`（小端）+ 原 Zstd 帧字节（与 map.vmap 对应区间逐字节相同）。
     * 快照中无此帧 → 204（带 ETag，无实体）。缓存、条件请求、编码、Range 语义与 /macro 相同。
     */
    private fun serveFrame(ex: Exchange, world: String) {
        val store = api.map(world) ?: return sendError(ex, 404)
        val req = ex.req!!
        val q = MacroTiles.parseFrame(req.query) ?: return sendError(ex, 400)
        store.snapshot { s ->
            val etag = s.etag
            val cache = snapshotCache(ex, etag, CACHE_VMAP) ?: return@snapshot
            fun base(status: Int) = HttpResponseHead(status)
                .set("Cache-Control", cache).set("ETag", etag)
                .set("Accept-Ranges", "none").set("Content-Encoding", "identity")
            req.header("if-match")?.let { im ->
                if (!EntityTags.ifMatch(im, etag)) return@snapshot sendError(ex, 412, base(412))
            }
            req.header("if-none-match")?.let { inm ->
                if (EntityTags.ifNoneMatch(inm, etag)) return@snapshot send(ex, base(304), null)
            }
            val r = frameIndex(world, s).find(q.lod, q.x, q.z) ?: return@snapshot send(ex, base(204), null)
            commit(ex, base(200).set("Content-Type", "application/octet-stream"), MacroTiles.FRAME_HEADER_SIZE + r.compressedSize.toLong())
            if (!ex.isHead) {
                ex.conn.output.write(MacroTiles.frameHeader(r))
                writeFrame(ex, s, r)
            }
            ex.conn.output.flush()
        }
    }

    /**
     * 快照派生路由的缓存策略：URL 带 `v=<去引号 ETag>` 且恰等于**本次实际服务**的快照时，该 URL 的内容永不再变 → immutable；
     * 否则（缺 v、快照已更新）回落 [fallback]，保证旧 v 的 URL 永远不会把新快照字节当作永久缓存。错误响应由 [sendError] 强制 no-store。
     */
    private fun snapshotCache(ex: Exchange, etag: String, fallback: String): String? {
        val query = ex.req!!.query
        if (query["v"] == etag.removeSurrounding("\"")) return CACHE_SNAPSHOT
        if (query["if-match"] != "v") return fallback
        val head = HttpResponseHead(412).set("ETag", etag).set("Accept-Ranges", "none")
        if (fallback == CACHE_VMAP) head.set("Content-Encoding", "identity")
        sendError(ex, 412, head)
        return null
    }

    /** One representation per world per cache; matching readers never take the build lock. */
    private fun <T> ConcurrentHashMap<String, Pair<String, T>>.pinned(world: String, etag: String, build: () -> T): T =
        get(world)?.takeIf { it.first == etag }?.second ?: compute(world) { _, old ->
            old?.takeIf { it.first == etag } ?: (etag to build())
        }!!.second

    /**
     * 目录区间原字节（同一快照）：强 ETag 同 map.vmap，可 gzip，不支持 Range；If-Match 不符 412，If-None-Match 命中 304。
     * identity 按块流式输出（HEAD 不读盘）；gzip 每个世界单飞生成并按 ETag 缓存，并发请求不会重复读盘、重复压缩。
     */
    private fun serveIndex(ex: Exchange, world: String, coords: Boolean) {
        val store = api.map(world) ?: return sendError(ex, 404)
        val req = ex.req!!
        ex.vary += "Accept-Encoding"
        store.snapshot { s ->
            val etag = s.etag
            val cache = snapshotCache(ex, etag, CACHE_REVALIDATE) ?: return@snapshot
            val h = s.header
            val size = VMAP_ENTRY_SIZE.toLong() * h.indexCount
            val type = "application/octet-stream"
            val gzip = HttpEncoding.acceptsGzip(req.header("accept-encoding"))
            if (!coords && (size == 0L || !gzip)) {
                serveRanged(ex, size, etag, type, cache, null, ranges = false) { offset, n ->
                    val bytes = s.read(h.indexOffset + offset, n)
                    if (bytes.size != n) throw EOFException("short index read")
                    bytes
                }
                return@snapshot
            }
            fun base(status: Int) = HttpResponseHead(status)
                .set("Cache-Control", cache).set("ETag", etag).set("Accept-Ranges", "none")
            req.header("if-match")?.let { im ->
                if (!EntityTags.ifMatch(im, etag)) return@snapshot sendError(ex, 412, base(412))
            }
            req.header("if-none-match")?.let { inm ->
                if (EntityTags.ifNoneMatch(inm, etag)) return@snapshot send(ex, base(304), null)
            }
            val head = base(200).set("Content-Type", type)
            if (gzip) head.set("Content-Encoding", "gzip")
            val body = if (coords) {
                val entry = coordsCache.pinned(world, etag) { CoordsEntry(buildCoords(s)) }
                if (gzip) entry.gzip else entry.raw
            } else indexGzipCache.pinned(world, etag) { gzipRange(s::read, h.indexOffset, size) }
            send(ex, head, body)
        }
    }

    private class CoordsEntry(val raw: ByteArray) {
        val gzip by lazy { HttpEncoding.gzip(raw) }
    }

    /** VMAP v1 has five complete LOD sets; only the sorted LOD0 prefix is needed for YCR1. */
    private fun buildCoords(s: VmapSnapshot): ByteArray {
        val count = s.header.indexCount / 5
        val out = ByteBuffer.allocate(8 + 8 * count).order(LITTLE_ENDIAN)
        out.putInt(0x31524359).putInt(count) // ASCII YCR1
        val perRead = maxOf(1, limits.chunkSize / VMAP_ENTRY_SIZE)
        var x = 0
        var z = 0
        for (i in 0 until count step perRead) {
            val size = minOf(perRead, count - i) * VMAP_ENTRY_SIZE
            val b = ByteBuffer.wrap(s.read(s.header.indexOffset + i.toLong() * VMAP_ENTRY_SIZE, size)).order(LITTLE_ENDIAN)
            for (at in 0 until size step VMAP_ENTRY_SIZE) {
                val nx = b.getInt(at)
                val nz = b.getInt(at + 4)
                out.putInt(nx - x).putInt(nz - z)
                x = nx; z = nz
            }
        }
        return out.array()
    }

    /** 分块读取并压缩，不在堆上同时保留整段原始目录 */
    private fun gzipRange(read: (Long, Int) -> ByteArray, offset: Long, size: Long): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        java.util.zip.GZIPOutputStream(out).use { gz ->
            var at = 0L
            while (at < size) {
                val n = minOf(size - at, limits.chunkSize.toLong()).toInt()
                val bytes = read(offset + at, n)
                if (bytes.size != n) throw EOFException("short index read")
                gz.write(bytes)
                at += n
            }
        }
        return out.toByteArray()
    }

    /**
     * 大块低清聚合（YMCR v1，见 [MacroTiles]）：同一快照强 ETag，If-Match 不符 412，If-None-Match 命中 304；
     * 帧字节直接从快照原样流式输出（零解压/重压），`identity`、不支持 Range。目录列式索引按世界单飞构建并按 ETag 缓存。
     */
    private fun serveMacro(ex: Exchange, world: String) {
        val store = api.map(world) ?: return sendError(ex, 404)
        val req = ex.req!!
        val q = MacroTiles.parse(req.query) ?: return sendError(ex, 400)
        store.snapshot { s ->
            val etag = s.etag
            val cache = snapshotCache(ex, etag, CACHE_VMAP) ?: return@snapshot
            fun base(status: Int) = HttpResponseHead(status)
                .set("Cache-Control", cache).set("ETag", etag)
                .set("Accept-Ranges", "none").set("Content-Encoding", "identity")
            req.header("if-match")?.let { im ->
                if (!EntityTags.ifMatch(im, etag)) return@snapshot sendError(ex, 412, base(412))
            }
            req.header("if-none-match")?.let { inm ->
                if (EntityTags.ifNoneMatch(inm, etag)) return@snapshot send(ex, base(304), null)
            }
            val records = frameIndex(world, s).records(q)
            val total = MacroTiles.responseSize(records)
            if (total > MacroTiles.MAX_RESPONSE) return@snapshot sendError(ex, 413, base(413))
            commit(ex, base(200).set("Content-Type", "application/octet-stream"), total)
            val out = ex.conn.output
            if (!ex.isHead) {
                out.write(MacroTiles.header(q, records.size))
                val header = ByteBuffer.allocate(MacroTiles.RECORD_HEADER_SIZE).order(LITTLE_ENDIAN)
                for (r in records) {
                    header.clear().put(r.localX.toByte()).put(r.localZ.toByte())
                        .putInt(r.compressedSize).putInt(r.uncompressedSize).putInt(r.crc32)
                    out.write(header.array())
                    writeFrame(ex, s, r)
                }
            }
            out.flush()
        }
    }

    /** VMAP：按原字节 Range 读取，显式 Content-Encoding: identity；非法/多段 Range 一律 416；ETag 来自同一快照，If-Match 不符回 412 */
    private fun serveMap(ex: Exchange, world: String) {
        val store = api.map(world) ?: return sendError(ex, 404)
        store.snapshot { s ->
            val etag = s.etag
            serveRanged(ex, s.length, etag, "application/octet-stream", CACHE_VMAP, null, strictRange = true, contentEncoding = "identity") { offset, size ->
                val bytes = s.read(offset, size)
                if (bytes.size != size) throw EOFException("short vmap read")
                bytes
            }
        }
    }

    /**
     * 内置资源：内容摘要强 ETag，支持单段 Range；文件名带构建 hash（`app-<hash>.js` 等，见
     * [HttpStaticFiles.isHashedAsset]）时 immutable 强缓存，其余（含 index.html）`no-cache`。
     * 覆盖目录文件：mtime/长度不足以当强校验器，故不发 ETag/Last-Modified，`no-store`，`Accept-Ranges: none`，
     * 忽略 Range，按打开时的句柄与长度流式输出整份文件。
     */
    private fun serveStatic(ex: Exchange, segs: List<String>) {
        val c = statics.resolve(segs) ?: return sendError(ex, 404)
        val type = HttpStaticFiles.contentType(c.name)
        if (c.bytes != null) {
            val bytes = c.bytes
            val cache = if (HttpStaticFiles.isHashedAsset(c.name)) CACHE_IMMUTABLE else CACHE_REVALIDATE
            serveRanged(ex, bytes.size.toLong(), c.etag, type, cache, null) { offset, n ->
                bytes.copyOfRange(offset.toInt(), offset.toInt() + n)
            }
            return
        }
        val ch = try {
            c.openChannel()
        } catch (_: IOException) {
            return sendError(ex, 404)
        } catch (_: SecurityException) {
            return sendError(ex, 404)
        } catch (_: UnsupportedOperationException) {
            return sendError(ex, 404)
        }
        ch.use {
            val size = ch.size()
            serveRanged(ex, size, null, type, CACHE_NONE, null, ranges = false) { offset, n ->
                val buf = ByteBuffer.allocate(n)
                var pos = offset
                while (buf.hasRemaining()) {
                    val read = ch.read(buf, pos)
                    if (read < 0) throw EOFException("file truncated")
                    pos += read
                }
                buf.array()
            }
        }
    }

    /**
     * 通用条件请求 + 单段 Range 输出。顺序：If-Match(412) → If-None-Match(304) →
     * If-Modified-Since(304，仅无 If-None-Match 时) → If-Range → Range(206/416)。
     * [etag] 为 null 表示无校验器：If-Match 仅 `*` 通过，If-None-Match 仅 `*` 命中，且必须 [ranges]=false。
     * HEAD 一律忽略 Range 与 If-Range，回与无 Range 的 GET 相同的 200 头；If-Match/If-None-Match 照常生效。
     */
    private fun serveRanged(
        ex: Exchange,
        length: Long,
        etag: String?,
        contentType: String,
        cache: String,
        lastModifiedMillis: Long?,
        ranges: Boolean = true,
        strictRange: Boolean = false,
        contentEncoding: String? = null,
        read: (offset: Long, size: Int) -> ByteArray,
    ) {
        val req = ex.req!!
        require(etag == null || (HttpResponseHead.isFieldValue(etag) && etag.isNotEmpty())) { "invalid etag" }
        require(!ranges || etag != null) { "ranges require a strong validator" }
        val lastModified = lastModifiedMillis?.let(HttpDates::format)
        fun base(status: Int) = HttpResponseHead(status).set("Cache-Control", cache).also { h ->
            if (etag != null) h.set("ETag", etag)
            h.set("Accept-Ranges", if (ranges) "bytes" else "none")
            if (strictRange) h.set("X-YuiAtlas-If-Match", "v")
            if (lastModified != null) h.set("Last-Modified", lastModified)
            if (contentEncoding != null) h.set("Content-Encoding", contentEncoding)
        }

        req.header("if-match")?.let { im ->
            val ok = if (etag == null) im.trim() == "*" else EntityTags.ifMatch(im, etag)
            if (!ok) return sendError(ex, 412, base(412))
        }
        val inm = req.header("if-none-match")
        if (inm != null) {
            val hit = if (etag == null) inm.trim() == "*" else EntityTags.ifNoneMatch(inm, etag)
            if (hit) return send(ex, base(304), null)
        } else if (lastModifiedMillis != null) {
            val ims = req.header("if-modified-since")?.let(HttpDates::parse)
            if (ims != null && lastModifiedMillis / 1000 <= ims / 1000) return send(ex, base(304), null)
        }
        var range = if (!ranges || ex.isHead) HttpRange.None else HttpRange.parse(req.header("range"), length, strictRange)
        val ifRange = req.header("if-range")
        if (ifRange != null && range != HttpRange.None && !EntityTags.ifRange(ifRange, etag!!, lastModifiedMillis)) {
            range = HttpRange.None
        }
        val (head, start, count) = when (val r = range) {
            HttpRange.Unsatisfiable -> {
                val h = base(416).set("Content-Range", "bytes */$length")
                return sendError(ex, 416, h)
            }
            is HttpRange.Slice -> Triple(
                base(206).set("Content-Range", "bytes ${r.start}-${r.endInclusive}/$length"), r.start, r.length,
            )
            HttpRange.None -> Triple(base(200), 0L, length)
        }
        head.set("Content-Type", contentType)
        commit(ex, head, count)
        val out = ex.conn.output
        if (!ex.isHead) {
            var offset = start
            var remaining = count
            while (remaining > 0) {
                val n = minOf(remaining, limits.chunkSize.toLong()).toInt()
                out.write(read(offset, n))
                offset += n
                remaining -= n
            }
        }
        out.flush()
    }

    // ---------------------------------------------------------------- WebSocket

    /** `GET /ws/v1/live`：不接受 URL token */
    private fun upgradeWebSocket(ex: Exchange): Boolean {
        val req = ex.req!!
        if (req.method != "GET" || !req.hasToken("upgrade", "websocket") || !req.hasToken("connection", "upgrade")) {
            sendError(ex, 426, HttpResponseHead(426).set("Upgrade", "websocket").set("Sec-WebSocket-Version", "13"))
            return false
        }
        val origin = req.header("origin")
        if (origin != null && ex.corsOrigin == null && !HttpOrigins.isSameHttpOrigin(origin, req.header("host"))) {
            sendError(ex, 403)
            return false
        }
        if (req.header("sec-websocket-version")?.trim() != "13") {
            sendError(ex, 426, HttpResponseHead(426).set("Sec-WebSocket-Version", "13"))
            return false
        }
        val key = req.header("sec-websocket-key")
        if (!WebSocketCodec.isValidKey(key)) {
            sendError(ex, 400)
            return false
        }
        if (state.get() != RUNNING || !wsPermits.tryAcquire()) {
            ex.keepAlive = false
            sendError(ex, 503, HttpResponseHead(503).set("Retry-After", "5"))
            return false
        }
        try {
            val handshake = HttpResponseHead(101)
                .set("Upgrade", "websocket")
                .set("Connection", "Upgrade")
                .set("Sec-WebSocket-Accept", WebSocketCodec.acceptKey(key!!))
            ex.committed = true
            ex.conn.output.write(handshake.encode())
            ex.conn.output.flush()
            val session = WebSocketSession(ex.conn, limits) {
                logger.fine("YuiAtlas WebSocket dropped: slow client ${ex.conn.socket.remoteSocketAddress}")
            }
            sessions += session
            try {
                if (state.get() != RUNNING) {
                    session.close(1001, "server shutting down")
                } else {
                    val snapshot = try {
                        api.snapshot()
                    } catch (t: Throwable) {
                        logger.log(Level.WARNING, "YuiAtlas WebSocket snapshot failed", t)
                        null
                    }
                    if (snapshot != null) session.sendFirst(WebSocketCodec.text(snapshot))
                    else session.close(1011, "snapshot unavailable")
                }
                session.startWriter()
                session.runReader()
            } finally {
                sessions -= session
            }
        } finally {
            wsPermits.release()
        }
        return true
    }

    // ---------------------------------------------------------------- 输出

    private fun sendError(ex: Exchange, status: Int, head: HttpResponseHead = HttpResponseHead(status)) {
        head.set("Content-Type", JSON).set("Cache-Control", CACHE_NONE)
        send(ex, head, HttpStatus.errorBody(status))
    }

    /** body 为 null 表示无实体（204/304）；HEAD 请求保留 Content-Length 但不写实体 */
    private fun send(ex: Exchange, head: HttpResponseHead, body: ByteArray?) {
        val noBody = head.status == 204 || head.status == 304
        commit(ex, head, if (noBody) null else (body?.size ?: 0).toLong())
        val out = ex.conn.output
        if (!noBody && body != null && !ex.isHead) out.write(body)
        out.flush()
    }

    private fun commit(ex: Exchange, head: HttpResponseHead, contentLength: Long?) {
        head.set("Date", HttpDates.now())
        head.set("Server", "YuiAtlas")
        head.set("X-Content-Type-Options", "nosniff")
        head.set("Referrer-Policy", "no-referrer")
        ex.corsOrigin?.let {
            head.set("Access-Control-Allow-Origin", it)
            head.set("Access-Control-Expose-Headers", EXPOSE)
        }
        if (ex.vary.isNotEmpty()) head.set("Vary", ex.vary.joinToString(", "))
        if (contentLength != null) head.set("Content-Length", contentLength.toString())
        if (state.get() != RUNNING) ex.keepAlive = false
        head.set("Connection", if (ex.keepAlive) "keep-alive" else "close")
        ex.committed = true
        ex.conn.output.write(head.encode())
    }

    private companion object {
        const val NEW = 0
        const val RUNNING = 1
        const val CLOSED = 2

        const val ALLOW = "GET, HEAD, OPTIONS"
        const val JSON = "application/json; charset=utf-8"
        const val EXPOSE = "X-YuiAtlas-If-Match, ETag, Content-Range, Accept-Ranges, Content-Length, Content-Encoding, Last-Modified"
        const val CACHE_NONE = "no-store"
        const val CACHE_REVALIDATE = "no-cache"
        const val CACHE_IMMUTABLE = "public, max-age=31536000, immutable"
        const val CACHE_VMAP = "no-cache, no-transform"
        /** URL 已用 `v=<快照 ETag>` 钉死版本的快照派生响应 */
        const val CACHE_SNAPSHOT = "public, max-age=3600, immutable, no-transform"

        /** 图集序号：规范十进制（无前导零），至多 4 位 */
        val ATLAS_NAME = Regex("(0|[1-9][0-9]{0,3})\\.png")

        fun sha256(s: String): ByteArray = MessageDigest.getInstance("SHA-256").digest(s.toByteArray(UTF_8))

        fun normalizeOrigin(origin: String): String = origin.trim().lowercase().removeSuffix("/")
    }
}

/**
 * WebSocket 同源判定。服务端只讲明文 HTTP，故仅当 Origin 为 `http://host[:port]` 且与 `Host` 头的
 * 主机、端口逐项相等时视为同源；两边缺省端口都按 80 计，不借用 Origin 自带的 scheme 去归一化 Host。
 * `https`/`ws`/`wss`、`null` 或带路径/用户信息的 Origin 一律不算同源；HTTPS 反向代理须把公开源写进 cors 名单。
 */
internal object HttpOrigins {
    private const val HTTP_DEFAULT_PORT = 80

    internal data class HostPort(val host: String, val port: Int)

    fun isSameHttpOrigin(origin: String, host: String?): Boolean {
        if (host == null) return false
        val o = origin.trim()
        val prefix = "http://"
        if (o.length <= prefix.length || !o.regionMatches(0, prefix, 0, prefix.length, ignoreCase = true)) return false
        val fromOrigin = parseAuthority(o.substring(prefix.length)) ?: return false
        val fromHost = parseAuthority(host.trim()) ?: return false
        return fromOrigin == fromHost
    }

    /** 解析 `host[:port]` 或 `[v6][:port]`；端口缺省为 80。含路径、查询、片段、用户信息、空白或非 ASCII 时返回 null */
    fun parseAuthority(authority: String): HostPort? {
        if (authority.isEmpty() || authority.any { it <= ' ' || it.code >= 0x7F || it in "/?#@\\" }) return null
        val hostPart: String
        val portPart: String?
        if (authority.startsWith("[")) {
            val close = authority.indexOf(']')
            if (close < 2) return null
            hostPart = authority.substring(0, close + 1)
            val rest = authority.substring(close + 1)
            portPart = when {
                rest.isEmpty() -> null
                rest.startsWith(":") -> rest.substring(1)
                else -> return null
            }
            if (hostPart.substring(1, hostPart.length - 1).any { !(it.isLetterOrDigit() || it == ':' || it == '.') }) return null
        } else {
            val colon = authority.indexOf(':')
            if (colon != authority.lastIndexOf(':')) return null
            hostPart = if (colon < 0) authority else authority.substring(0, colon)
            portPart = if (colon < 0) null else authority.substring(colon + 1)
            if (hostPart.any { it == '[' || it == ']' }) return null
        }
        if (hostPart.isEmpty()) return null
        val port = if (portPart.isNullOrEmpty()) {
            HTTP_DEFAULT_PORT
        } else {
            if (portPart.length > 5 || !portPart.all { it in '0'..'9' }) return null
            portPart.toInt().takeIf { it in 1..65535 } ?: return null
        }
        return HostPort(hostPart.lowercase(Locale.ROOT), port)
    }
}
