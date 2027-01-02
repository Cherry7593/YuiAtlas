package org.tsl.yuiatlas.plugin

import java.io.EOFException
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Path
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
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
 * [HttpWorldRoutes] 管理世界快照与派生缓存，[HttpExchange] 负责条件请求与分块输出。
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
    frameAncestors: List<String> = AtlasConfig.DEFAULT_FRAME_ANCESTORS,
) : AutoCloseable {
    /** 每个响应都带；空列表等同禁止嵌入 */
    private val securityPolicy = "frame-ancestors " + frameAncestors.ifEmpty { listOf("'none'") }.joinToString(" ")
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
    private val running = { state.get() == RUNNING }
    internal val worlds = HttpWorldRoutes(api, limits, running)
    private val explorer = HttpExplorerRoutes(api, running)
    private val workers = Thread.ofVirtual().inheritInheritableThreadLocals(false).name("YuiAtlas-http-", 0).factory()

    /** 正在处理的 HTTP 请求数（已收到请求首字节、响应未结束；升级为 WebSocket 后不再计入） */
    private val activeRequests = AtomicInteger()

    /** 存活的连接工作线程数（含 WebSocket 读线程）；启动前 +1，[serve] 退出时 -1 */
    private val liveWorkers = AtomicInteger()

    /** 存活的 WebSocket 写线程数 */
    private val wsWriters = AtomicInteger()

    /** 串行化 [start] 与 [close]：二者互斥，close 不会与半启动状态交错 */
    private val lifecycle = Any()

    @Volatile
    private var server: ServerSocket? = null
    @Volatile
    private var acceptor: Thread? = null

    @Volatile
    private var reaper: ScheduledExecutorService? = null

    /** 实际监听端口；port=0 时为系统分配值。未启动或绑定失败时为 -1 */
    val localPort: Int get() = server?.localPort ?: -1

    /** 当前已握手且未结束的 WebSocket 数 */
    val wsCount: Int get() = sessions.size

    /** 正在处理的 HTTP 请求数（不含已升级的 WebSocket 会话） */
    internal val activeRequestCount: Int get() = activeRequests.get()

    /** 存活的连接工作线程数 */
    internal val workerCount: Int get() = liveWorkers.get()

    /** 存活的 WebSocket 写线程数 */
    internal val wsWriterCount: Int get() = wsWriters.get()

    /** 写停滞巡检线程是否仍在运行 */
    internal val reaperRunning: Boolean get() = reaper?.isTerminated == false

    /** 内置静态资源从 classpath 实际读取的次数（实例级缓存命中与 304 不增加） */
    internal val staticLoads: Long get() = statics.classpathLoads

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
                val sched = Executors.newSingleThreadScheduledExecutor(
                    Thread.ofPlatform().inheritInheritableThreadLocals(false).daemon().name("YuiAtlas-http-reaper").factory(),
                )
                sweeper = sched
                sched.scheduleWithFixedDelay({ reapStalled() }, sweep, sweep, TimeUnit.MILLISECONDS)
                server = ss
                reaper = sched
                state.set(RUNNING)
                acceptor = Thread.ofPlatform().inheritInheritableThreadLocals(false).daemon(true).name("YuiAtlas-http-accept").start { acceptLoop(ss) }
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
    fun broadcast(json: String) = broadcastJson { json }

    /** Construct one immutable frame for the whole audience, none when nobody is listening. */
    internal fun broadcastJson(serialize: () -> String) {
        if (state.get() != RUNNING || sessions.isEmpty()) return
        val frame = WebSocketCodec.text(serialize())
        for (s in sessions) s.send(frame)
    }

    /**
     * 有界 drain 关闭，幂等，可在任意线程调用；与 [start] 互斥执行，未启动时调用会使实例永久关闭。
     * 1. 停止监听；向 WebSocket 发 1001 关闭帧；空闲（未在处理请求）的 keep-alive 连接立即断开。
     * 2. 至多 closeGraceMillis 等在途 HTTP 请求写完（响应带 `Connection: close`）与 WebSocket 关闭握手结束；
     *    期间巡检线程照常断开写停滞的连接。
     * 3. 强制断开剩余连接、停巡检、以终态清空全部缓存（之后完成的构建不再回填），
     *    再至多 max(closeGraceMillis, 100ms) 等连接线程、WebSocket 写线程、巡检与 accept 线程退出。
     * 总耗时上界约 `closeGraceMillis + max(closeGraceMillis, 100ms)`；卡在业务回调里的线程不阻塞关闭。
     */
    override fun close() {
        synchronized(lifecycle) {
            val prev = state.getAndSet(CLOSED)
            if (prev != RUNNING) return
            val tail = maxOf(limits.closeGraceMillis, 100L)
            try {
                runCatching { server?.close() }
                for (s in sessions) s.close(1001, "server shutting down")
                for (c in connections) if (!c.busy) c.abort()
                awaitUntil(limits.closeGraceMillis) { activeRequests.get() == 0 && sessions.isEmpty() }
            } finally {
                // snapshot() 可能仍被业务回调阻塞，不能依赖连接线程的 finally 回收会话及发送队列。
                for (s in sessions) s.abort()
                sessions.clear()
                for (c in connections) c.abort()
                reaper?.shutdownNow()
                worlds.close()
                explorer.close()
                statics.close()
                awaitUntil(tail) {
                    acceptor?.isAlive != true && !reaperRunning && liveWorkers.get() == 0 && wsWriters.get() == 0
                }
            }
        }
    }

    /** 轮询等待 [done] 至多 [millis]；中断时保留中断标志并立即返回 */
    private fun awaitUntil(millis: Long, done: () -> Boolean) {
        val deadline = System.nanoTime() + millis * 1_000_000
        try {
            while (!done()) {
                if (System.nanoTime() - deadline >= 0) return
                Thread.sleep(5)
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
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
            liveWorkers.incrementAndGet()
            try {
                workers.newThread { serve(conn) }.start()
            } catch (t: Throwable) {
                liveWorkers.decrementAndGet()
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
                "Content-Security-Policy: $securityPolicy\r\n" +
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
                if (!conn.input.awaitByte(idle) || state.get() != RUNNING) break
                // 从收到请求首字节起计入活动请求：关闭时只断开空闲连接，忙的等有界 drain
                conn.busy = true
                val ex = HttpExchange(conn, activeRequests, running, securityPolicy)
                try {
                    val deadline = System.nanoTime() + limits.headerTimeoutMillis * 1_000_000
                    val req = try {
                        HttpRequest.parse(conn.input, limits, deadline) ?: break
                    } catch (e: HttpException) {
                        ex.sendError(e.status)
                        break
                    }
                    served++
                    ex.req = req
                    ex.keepAlive = req.keepAlive && served < limits.maxRequestsPerConnection
                    val upgraded = try {
                        dispatch(ex)
                    } catch (e: IOException) {
                        throw e
                    } catch (t: Throwable) {
                        logger.log(Level.WARNING, "YuiAtlas HTTP handler failed for ${req.method} ${req.rawPath}", t)
                        if (ex.committed) break
                        ex.keepAlive = false
                        ex.sendError(500)
                        false
                    }
                    if (upgraded || !ex.keepAlive || state.get() != RUNNING) break
                } finally {
                    ex.close()
                    conn.busy = false
                }
            }
        } catch (_: IOException) {
        } catch (t: Throwable) {
            logger.log(Level.WARNING, "YuiAtlas HTTP connection failed", t)
        } finally {
            release(conn)
            liveWorkers.decrementAndGet()
        }
    }

    // ---------------------------------------------------------------- 路由

    /** 处理一个请求；返回 true 表示连接已升级为 WebSocket 且会话已结束 */
    private fun dispatch(ex: HttpExchange): Boolean {
        val req = ex.req
        val origin = req.header("origin")
        if (corsEnabled) ex.vary += "Origin"
        if (origin != null && originAllowed(origin)) ex.corsOrigin = origin

        if (req.rawPath == "*") {
            ex.send(HttpResponseHead(204).set("Allow", ALLOW), null)
            return false
        }
        val segs = req.segments ?: run {
            ex.sendError(400)
            return false
        }
        if (req.method == "OPTIONS") {
            preflight(ex, origin)
            return false
        }
        if (req.method != "GET" && req.method != "HEAD") {
            ex.sendError(405, HttpResponseHead(405).set("Allow", ALLOW))
            return false
        }
        when {
            segs == listOf("") || segs.firstOrNull() == "assets" -> serveStatic(ex, segs)
            segs.size >= 2 && segs[0] == "api" && segs[1] == "v1" -> routeApi(ex, segs.drop(2))
            segs == listOf("ws", "v1", "live") -> return upgradeWebSocket(ex)
            else -> ex.sendError(404)
        }
        return false
    }

    private fun preflight(ex: HttpExchange, origin: String?) {
        val req = ex.req
        val requestedMethod = req.header("access-control-request-method")
        if (origin == null || requestedMethod == null) {
            ex.send(HttpResponseHead(204).set("Allow", ALLOW), null)
            return
        }
        if (ex.corsOrigin == null) {
            ex.sendError(403)
            return
        }
        ex.vary += "Access-Control-Request-Method"
        ex.vary += "Access-Control-Request-Headers"
        val head = HttpResponseHead(204)
            .set("Allow", ALLOW)
            .set("Access-Control-Allow-Methods", ALLOW)
            .set("Access-Control-Allow-Headers", "Authorization, Range, If-Match, If-None-Match, If-Range, If-Modified-Since, Content-Type")
            .set("Access-Control-Max-Age", "600")
        ex.send(head, null)
    }

    private fun routeApi(ex: HttpExchange, path: List<String>) {
        when {
            path == listOf("meta") -> ex.sendJson(api.meta(), CACHE_REVALIDATE, etag = true)
            path == listOf("status") -> {
                if (!authorized(ex.req)) {
                    ex.sendError(401, HttpResponseHead(401).set("WWW-Authenticate", "Bearer realm=\"YuiAtlas\""))
                } else {
                    ex.sendJson(api.status(), CACHE_NONE, etag = false)
                }
            }
            path == listOf("players") -> ex.sendJson(api.players(), CACHE_NONE, etag = false)
            path == listOf("health") -> {
                val body = api.health() ?: return ex.sendError(404)
                ex.sendJson(body, CACHE_NONE, etag = false)
            }
            path == listOf("resources", "baked.json") -> serveBaked(ex)
            path.size == 3 && path[0] == "resources" && path[1] == "atlas" -> serveAtlas(ex, path[2])
            path.size >= 3 && path[0] == "worlds" && path[1].isNotEmpty() && path[2] == "explorer" ->
                explorer.serve(ex, path[1], path.subList(3, path.size))
            path.size >= 3 && path[0] == "worlds" && path[1].isNotEmpty() -> worlds.serve(ex, path[1], path.subList(2, path.size))
            path == listOf("ext", "manifest.json") -> ex.sendJson(api.extManifest(), CACHE_REVALIDATE, etag = true)
            path.size >= 3 && path[0] == "ext" -> serveExtAsset(ex, path[1], path.subList(2, path.size))
            else -> ex.sendError(404)
        }
    }

    /**
     * 扩展静态资源 `/api/v1/ext/{namespace}/{path…}`：命名空间与每个路径段都必须是安全 ASCII（`.`、`..`、空段、
     * 隐藏文件一律 404，绝不触碰文件系统）。按注册的类型输出，强 ETag，`no-cache`，不支持 Range。
     */
    private fun serveExtAsset(ex: HttpExchange, namespace: String, path: List<String>) {
        // 段已逐个解码：段内的 %2F 不得被当成分隔符拼出别名
        if (path.any { '/' in it }) return ex.sendError(404)
        val asset = api.extAsset(namespace, path.joinToString("/")) ?: return ex.sendError(404)
        ex.sendAsset(asset.bytes, asset.etag, asset.contentType, CACHE_REVALIDATE)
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

    /** 烘焙资源：ETag 为引号 resourcesHash；仅 `?v=<hash>` 等于当前 hash 时 immutable */
    private fun serveBaked(ex: HttpExchange) {
        val req = ex.req
        val baked = api.baked()
        val gzip = baked.gzip.isNotEmpty() && ex.acceptsGzip()
        val hash = bakedHash(baked)
        val tag = "\"" + hash + "\""
        val cache = if (req.query["v"] == hash) CACHE_IMMUTABLE else CACHE_REVALIDATE
        ex.vary += "Accept-Encoding"
        ex.sendJsonBytes(if (gzip) baked.gzip else baked.json, cache, tag, gzip)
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
    private fun serveAtlas(ex: HttpExchange, name: String) {
        val index = ATLAS_NAME.matchEntire(name)?.groupValues?.get(1)?.toInt() ?: return ex.sendError(404)
        val baked = api.baked()
        val hash = bakedHash(baked)
        val v = ex.req.query["v"] ?: return ex.sendError(400)
        if (v != hash) return ex.sendError(412)
        val png = baked.atlases.getOrNull(index) ?: return ex.sendError(404)
        ex.sendAsset(png, "\"$hash-atlas-$index\"", "image/png", CACHE_IMMUTABLE)
    }

    /**
     * 内置资源：内容摘要强 ETag，支持单段 Range；文件名带构建 hash（`app-<hash>.js` 等，见
     * [HttpStaticFiles.isHashedAsset]）时 immutable 强缓存，其余（含 index.html）`no-cache`。
     * 原文/gzip 取自实例级有界缓存，命中与 304 不重读 Jar。有 gzip 副本时 `Vary: Accept-Encoding`：
     * 客户端接受 gzip 且不是 Range 请求（HEAD 忽略 Range）→ gzip 表示（独立 ETag、`Accept-Ranges: none`）；
     * Range 请求一律按 identity 原文切片（If-Range 只认 identity ETag）。条件请求按所选表示的 ETag 判定。
     * 覆盖目录文件：mtime/长度不足以当强校验器，故不发 ETag/Last-Modified，`no-store`，`Accept-Ranges: none`，
     * 忽略 Range，按打开时的句柄与长度流式输出整份文件。
     */
    private fun serveStatic(ex: HttpExchange, segs: List<String>) {
        val c = statics.resolve(segs) ?: return ex.sendError(404)
        val type = HttpStaticFiles.contentType(c.name)
        val asset = c.asset
        if (asset != null) {
            val cache = if (HttpStaticFiles.isHashedAsset(c.name)) CACHE_IMMUTABLE else CACHE_REVALIDATE
            val gz = asset.gzip
            if (gz != null) {
                ex.vary += "Accept-Encoding"
                val ranged = !ex.isHead && ex.req.header("range") != null
                if (!ranged && ex.acceptsGzip()) {
                    return ex.sendAsset(gz, asset.gzipEtag, type, cache, contentEncoding = "gzip")
                }
            }
            return ex.sendAsset(asset.bytes, asset.etag, type, cache, ranges = true)
        }
        val ch = try {
            c.openChannel()
        } catch (_: IOException) {
            return ex.sendError(404)
        } catch (_: SecurityException) {
            return ex.sendError(404)
        } catch (_: UnsupportedOperationException) {
            return ex.sendError(404)
        }
        ch.use {
            ex.ranged(ch.size(), null, type, CACHE_NONE, ranges = false) { head, start, count ->
                ex.stream(head, start, count) { offset, bytes, at, n ->
                    val buf = ByteBuffer.wrap(bytes, at, n)
                    while (buf.hasRemaining()) {
                        if (ch.read(buf, offset + (buf.position() - at)) <= 0) throw EOFException("file truncated")
                    }
                }
            }
        }
    }

    // ---------------------------------------------------------------- WebSocket

    /** `GET /ws/v1/live`：不接受 URL token */
    private fun upgradeWebSocket(ex: HttpExchange): Boolean {
        val req = ex.req
        if (req.method != "GET" || !req.hasToken("upgrade", "websocket") || !req.hasToken("connection", "upgrade")) {
            ex.sendError(426, HttpResponseHead(426).set("Upgrade", "websocket").set("Sec-WebSocket-Version", "13"))
            return false
        }
        val origin = req.header("origin")
        if (origin != null && ex.corsOrigin == null && !HttpOrigins.isSameHttpOrigin(origin, req.header("host"))) {
            ex.sendError(403)
            return false
        }
        if (req.header("sec-websocket-version")?.trim() != "13") {
            ex.sendError(426, HttpResponseHead(426).set("Sec-WebSocket-Version", "13"))
            return false
        }
        val key = req.header("sec-websocket-key")
        if (!WebSocketCodec.isValidKey(key)) {
            ex.sendError(400)
            return false
        }
        if (state.get() != RUNNING || !wsPermits.tryAcquire()) {
            ex.keepAlive = false
            ex.sendError(503, HttpResponseHead(503).set("Retry-After", "5"))
            return false
        }
        try {
            val handshake = HttpResponseHead(101)
                .set("Upgrade", "websocket")
                .set("Connection", "Upgrade")
                .set("Sec-WebSocket-Accept", WebSocketCodec.acceptKey(key!!))
                .set("Content-Security-Policy", securityPolicy)
            ex.committed = true
            ex.conn.output.write(handshake.encode())
            ex.conn.output.flush()
            val session = WebSocketSession(
                ex.conn, limits,
                onSlowClient = { logger.fine("YuiAtlas WebSocket dropped: slow client ${ex.conn.socket.remoteSocketAddress}") },
                writerCount = wsWriters,
            )
            sessions += session
            // 已升级：会话由 sessions/写线程计数跟踪，不再算作活动 HTTP 请求
            ex.close()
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

    private companion object {
        const val NEW = 0
        const val RUNNING = 1
        const val CLOSED = 2

        const val ALLOW = "GET, HEAD, OPTIONS"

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
