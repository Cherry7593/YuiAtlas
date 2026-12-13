package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VMAP_ENTRY_SIZE
import org.tsl.yuiatlas.core.vmap.VmapCompatTooLargeException
import org.tsl.yuiatlas.core.vmap.VmapSnapshot
import org.tsl.yuiatlas.core.vmap.VmapStaleSnapshotException
import org.tsl.yuiatlas.core.vmap.WorldView
import java.io.EOFException
import java.io.IOException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.logging.Level
import java.util.logging.Logger
import java.util.zip.GZIPOutputStream

/**
 * YuiAtlas 轻量 HTTP/1.1 + WebSocket 服务器，零第三方依赖，自带线程，不触碰任何服务端调度器。
 *
 * 线程模型：一个平台守护线程负责 accept，每个连接一个虚拟线程，WebSocket 额外一个写虚拟线程，
 * 一个守护巡检线程断开写停滞的连接。[broadcast] 可从任意线程调用且永不阻塞。
 *
 * 路由见 [dispatch]。仅 `/api/v1/status` 在 token 非空时校验 `Authorization: Bearer`（不接受 URL token），其余公开。
 *
 * 地图存储两种：旧单文件 `VmapStore` 走原路径；`ShardedVmapStore` 额外提供 `/shards` 清单、`/palette` 与
 * `/coords?sx=&sz=` 单分片坐标，`/frame`、`/macro` 只读所在分片、世界级 `/coords` 按分片聚合，
 * 从不锁整个世界、从不把不同代的分片拼进同一响应（见 [withShard]、[serveAggregateCoords]）。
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
                for (c in connections) c.abort()
                reaper?.shutdownNow()
                derived.clear()
                macroCache.clear()
                statics.close()
                awaitUntil(tail) {
                    acceptor?.isAlive != true && !reaperRunning && liveWorkers.get() == 0 && wsWriters.get() == 0
                }
            }
        }
    }

    /** 轮询等待 [done] 至多 [millis]；中断时保留中断标志并立即返回 */
    private fun awaitUntil(millis: Long, done: () -> Boolean): Boolean {
        val deadline = System.nanoTime() + millis * 1_000_000
        try {
            while (!done()) {
                if (System.nanoTime() - deadline >= 0) return false
                Thread.sleep(5)
            }
            return true
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return done()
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
                val active = ActiveRequest(activeRequests)
                conn.busy = true
                try {
                    val deadline = System.nanoTime() + limits.headerTimeoutMillis * 1_000_000
                    val req = try {
                        HttpRequest.parse(conn.input, limits, deadline) ?: break
                    } catch (e: HttpException) {
                        val ex = Exchange(conn, null, keepAlive = false, active = active)
                        sendError(ex, e.status)
                        break
                    }
                    served++
                    val keep = req.keepAlive && served < limits.maxRequestsPerConnection
                    val ex = Exchange(conn, req, keep, active = active)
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
                } finally {
                    active.release()
                    conn.busy = false
                }
            }
        } catch (_: SocketTimeoutException) {
        } catch (_: EOFException) {
        } catch (_: IOException) {
        } catch (t: Throwable) {
            logger.log(Level.WARNING, "YuiAtlas HTTP connection failed", t)
        } finally {
            release(conn)
            liveWorkers.decrementAndGet()
        }
    }

    /** 一个活动请求的计数凭证：创建时 +1，[release] 幂等 -1 */
    private class ActiveRequest(private val counter: AtomicInteger) {
        private val done = AtomicBoolean()

        init {
            counter.incrementAndGet()
        }

        fun release() {
            if (done.compareAndSet(false, true)) counter.decrementAndGet()
        }
    }

    // ---------------------------------------------------------------- 路由

    private class Exchange(
        val conn: HttpConnection,
        val req: HttpRequest?,
        var keepAlive: Boolean,
        val active: ActiveRequest? = null,
    ) {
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
            path.size >= 3 && path[0] == "worlds" && path[1].isNotEmpty() -> routeWorld(ex, path[1], path.subList(2, path.size))
            path == listOf("ext", "manifest.json") -> sendJson(ex, api.extManifest(), CACHE_REVALIDATE, etag = true)
            path.size >= 3 && path[0] == "ext" -> serveExtAsset(ex, path[1], path.subList(2, path.size))
            else -> sendError(ex, 404)
        }
    }

    private fun routeWorld(ex: Exchange, world: String, rest: List<String>) {
        if (rest.size != 1) return sendError(ex, 404)
        try {
            routeWorldResource(ex, world, rest[0])
        } catch (_: ColdGateBusy) {
            // 冷目录构建门限在提交响应头之前就会判定；保险起见已提交则断开连接
            if (ex.committed) throw EOFException("cold index gate busy mid-response")
            unavailable(ex, 1)
        }
    }

    private fun routeWorldResource(ex: Exchange, world: String, resource: String) {
        when (resource) {
            "markers" -> {
                val body = api.markers(world)
                if (body == null) sendError(ex, 404) else sendJson(ex, body, CACHE_REVALIDATE, etag = true)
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
            else -> sendError(ex, 404)
        }
    }

    // ---------------------------------------------------------------- 插件扩展

    /** 扩展标记图层：JSON、强 ETag（正文摘要）、`no-cache`，可协商 gzip（按 ETag 缓存压缩结果） */
    private fun serveMarkerSets(ex: Exchange, world: String) {
        ex.vary += "Accept-Encoding"
        val body = api.markerSets(world) ?: return sendError(ex, 404)
        val v = validate(ex, listOf(body.etag), CACHE_REVALIDATE, identity = false) ?: return
        val head = v.head(200).set("Content-Type", body.contentType)
        if (!acceptsGzip(ex)) return send(ex, head, body.bytes)
        val gz = derived.getOrBuild("msets\u0000$world", body.etag, ::bytesWeight) { HttpEncoding.gzip(body.bytes) }
        send(ex, head.set("Content-Encoding", "gzip"), gz)
    }

    /**
     * 扩展静态资源 `/api/v1/ext/{namespace}/{path…}`：命名空间与每个路径段都必须是安全 ASCII（`.`、`..`、空段、
     * 隐藏文件一律 404，绝不触碰文件系统）。按注册的类型输出，强 ETag，`no-cache`，不支持 Range。
     */
    private fun serveExtAsset(ex: Exchange, namespace: String, path: List<String>) {
        // 段已逐个解码：段内的 %2F 不得被当成分隔符拼出别名
        if (path.any { '/' in it }) return sendError(ex, 404)
        val asset = api.extAsset(namespace, path.joinToString("/")) ?: return sendError(ex, 404)
        val bytes = asset.bytes
        serveRanged(ex, bytes.size.toLong(), asset.etag, asset.contentType, CACHE_REVALIDATE, null, ranges = false) { offset, n ->
            bytes.copyOfRange(offset.toInt(), offset.toInt() + n)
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

    // ---------------------------------------------------------------- 地图快照路由（旧单文件 VmapStore 与分片存储）

    /** 列式目录、LOD0 坐标、gzip 副本与小聚合的缓存：估算堆占用 ≤ [CACHE_BUDGET] 且条目数 ≤ [CACHE_ENTRIES] */
    private val derived = HttpCache(CACHE_BUDGET, CACHE_ENTRIES)

    /** 每个服务器同时至多一个大聚合在构建/发送；拿不到立即 503（公开路由，防读放大） */
    internal val largeAggregateGate = Semaphore(1)

    /** 聚合 YCR1 ≤ 该字节数时在内存构建并缓存，否则按请求写临时文件（测试可调小） */
    @Volatile internal var aggregateMemoryBytes: Long = AGGREGATE_MEMORY_BYTES

    /** 单个分片列的 z 值 ≤ 该字节数时在堆上重排，否则落临时文件（测试可调小） */
    @Volatile internal var columnMemoryBytes: Long = AGGREGATE_MEMORY_BYTES

    /** 大聚合临时文件目录；null 为系统临时目录 */
    @Volatile internal var spoolDir: Path? = null

    /** 仅供测试：聚合读每个分片前回调，用来在构建中途制造换代或异常 */
    @Volatile internal var beforeAggregateShard: ((ShardMeta) -> Unit)? = null

    /** 派生表示缓存当前条目数、估算占用与上限（字节），供测试与诊断只读 */
    internal val derivedCacheEntries: Int get() = derived.size
    internal val derivedCacheBytes: Long get() = derived.weight
    internal val derivedCacheBudget: Long get() = CACHE_BUDGET

    /**
     * 小包 `/macro`（整包 ≤ [macroMemoryBytes]）的有界缓存：槽为 `(worldId, shardTag, lod, span, mx, mz)`，
     * 以快照（分片）ETag 钉版本，同槽同 ETag 单飞构建。与 [derived] 分开，大量小包不会挤掉目录与坐标。
     */
    private val macroCache = HttpCache(MACRO_CACHE_BUDGET, MACRO_CACHE_ENTRIES)

    /** 小包上限（含 YMCR 头）；更大的包按请求从快照流式输出、不缓存（测试可调） */
    @Volatile internal var macroMemoryBytes: Long = MacroTiles.SMALL_RESPONSE

    /** 小包缓存当前条目数与估算占用，供测试与诊断只读 */
    internal val macroCacheEntries: Int get() = macroCache.size
    internal val macroCacheBytes: Long get() = macroCache.weight

    /** 仅供测试：小包真正构建（未命中缓存）时回调，参数为缓存槽 */
    @Volatile internal var beforeMacroBuild: ((String) -> Unit)? = null

    /**
     * 冷目录/索引构建（列式帧目录、目录 gzip 副本、单快照 LOD0 坐标）的独立小并发门限，与 [largeAggregateGate] 互不占用。
     * 只有单飞的构建者取许可，同键等待者不占；至多等 [coldIndexWaitMillis]，拿不到或服务器已关闭 → 503。
     */
    internal val coldIndexGate = Semaphore(COLD_INDEX_PERMITS)

    /** 冷构建等待门限的上限（毫秒，测试可调） */
    @Volatile internal var coldIndexWaitMillis: Long = COLD_INDEX_WAIT_MILLIS

    /** 仅供测试：拿到冷构建许可后、开始读快照前回调，参数为缓存槽 */
    @Volatile internal var beforeColdBuild: ((String) -> Unit)? = null

    /** 冷构建门限等待超时或服务器关闭中 */
    private class ColdGateBusy : RuntimeException(null, null, false, false)

    /** 在 [coldIndexGate] 内执行一次冷构建；等待中每 50ms 复查服务器状态，关闭时立即放弃 */
    private fun <T> coldBuild(slot: String, build: () -> T): T {
        val deadline = System.nanoTime() + coldIndexWaitMillis * 1_000_000
        try {
            while (true) {
                if (state.get() != RUNNING) throw ColdGateBusy()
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
    private class Validator(val etag: String, val cache: String, private val identity: Boolean, private val announce: Boolean = false) {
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
    private fun validate(ex: Exchange, tags: List<String>, fallback: String, identity: Boolean, announce: Boolean = false): Validator? {
        val req = ex.req!!
        val v = req.query["v"]
        val vTag = tags.firstOrNull { it.removeSurrounding("\"") == v }
        val im = req.header("if-match")
        val ok = (listOfNotNull(vTag) + tags).filter { im == null || EntityTags.ifMatch(im, it) }
        val etag = if (req.query["if-match"] == "v") vTag?.takeIf { it in ok } else ok.firstOrNull()
        if (etag == null) {
            sendError(ex, 412, Validator(tags[0], CACHE_NONE, identity, announce).head(412))
            return null
        }
        fun pick(tag: String) = Validator(tag, if (tag == vTag) CACHE_SNAPSHOT else fallback, identity, announce)
        req.header("if-none-match")?.let { inm ->
            val hit = (listOf(etag) + tags).firstOrNull { EntityTags.ifNoneMatch(inm, it) }
            if (hit != null) {
                send(ex, pick(hit).head(304), null)
                return null
            }
        }
        return pick(etag)
    }

    /**
     * 钉住分片 `(sx, sz)`：取当前世界视图；视图里没有该分片 → `action(view, null)`；否则在分片快照回调内核对
     * 快照 ETag 等于视图记录的分片 ETag 才执行 [action]，保证世界 ETag 与帧字节同代。两步之间分片换代则重试，
     * 超过 [SHARD_ATTEMPTS] 次回 503。全程不锁整个世界。
     */
    private fun withShard(ex: Exchange, store: ShardedVmapStore, sx: Int, sz: Int, action: (WorldView, VmapSnapshot?) -> Unit) {
        repeat(SHARD_ATTEMPTS) {
            val view = store.view()
            val meta = view.shards[sx to sz] ?: return action(view, null)
            val served = store.shardSnapshot(sx, sz) { s ->
                if (s.etag != meta.etag) {
                    false
                } else {
                    action(view, s)
                    true
                }
            }
            if (served == true) return
        }
        unavailable(ex, 1)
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
    private fun copySnapshot(s: VmapSnapshot, offset: Long, size: Long, out: OutputStream) {
        var at = 0L
        while (at < size) {
            val n = minOf(size - at, limits.chunkSize.toLong()).toInt()
            val bytes = s.read(offset + at, n)
            if (bytes.size != n) throw EOFException("short snapshot read")
            out.write(bytes)
            at += n
        }
    }

    // ---- 与存储形态无关的表示输出（快照已钉住）

    /** VMAP：按原字节 Range 读取，显式 Content-Encoding: identity；非法/多段 Range 一律 416；If-Match 不符回 412 */
    private fun sendVmap(ex: Exchange, s: VmapSnapshot) {
        serveRanged(ex, s.length, s.etag, OCTET, CACHE_VMAP, null, strictRange = true, contentEncoding = "identity") { offset, size ->
            val bytes = s.read(offset, size)
            if (bytes.size != size) throw EOFException("short vmap read")
            bytes
        }
    }

    /** 目录区间原字节：强 ETag，不支持 Range；identity 按块流式输出（HEAD 不读盘），gzip 按槽单飞生成并缓存 */
    private fun sendIndex(ex: Exchange, s: VmapSnapshot, slot: String) {
        val v = validate(ex, listOf(s.etag), CACHE_REVALIDATE, identity = false) ?: return
        val h = s.header
        val size = VMAP_ENTRY_SIZE.toLong() * h.indexCount
        if (size == 0L || !acceptsGzip(ex)) {
            serveRanged(ex, size, s.etag, OCTET, v.cache, null, ranges = false) { offset, n ->
                val bytes = s.read(h.indexOffset + offset, n)
                if (bytes.size != n) throw EOFException("short index read")
                bytes
            }
            return
        }
        val key = "igz\u0000$slot"
        val body = derived.getOrBuild(key, s.etag, ::bytesWeight) {
            coldBuild(key) {
                HttpShards.encode(gzip = true, limits.chunkSize) { copySnapshot(s, h.indexOffset, size, it) }
            }
        }
        send(ex, v.head(200).set("Content-Type", OCTET).set("Content-Encoding", "gzip"), body)
    }

    /**
     * 单个快照（旧单文件世界或一个分片）的 YCR1：只读目录 LOD0 前缀，坐标按槽缓存；
     * identity 流式编码，gzip 按槽缓存。[shard] 非空时校验坐标都在该分片内。
     */
    private fun sendCoords(ex: Exchange, s: VmapSnapshot, slot: String, shard: Pair<Int, Int>?) {
        val v = validate(ex, listOf(s.etag), CACHE_REVALIDATE, identity = false) ?: return
        val key = "crd\u0000$slot"
        val coords = derived.getOrBuild(key, s.etag, { c: HttpShards.Coords -> c.weight }) {
            coldBuild(key) { HttpShards.readLod0(s, shard, limits.chunkSize) }
        }
        val head = v.head(200).set("Content-Type", OCTET)
        if (acceptsGzip(ex)) {
            val body = derived.getOrBuild("cgz\u0000$slot", s.etag, ::bytesWeight) {
                HttpShards.encode(gzip = true, limits.chunkSize) { HttpShards.writeYcr(it, coords, limits.chunkSize) }
            }
            return send(ex, head.set("Content-Encoding", "gzip"), body)
        }
        commit(ex, head, HttpShards.ycrSize(coords.size.toLong()))
        if (!ex.isHead) HttpShards.writeYcr(ex.conn.output, coords, limits.chunkSize)
        ex.conn.output.flush()
    }

    /**
     * 单帧：正文 = `u32 uncompressedSize, u32 crc32`（小端）+ 原 Zstd 帧字节。
     * 快照中无此帧（含分片不存在，[s] 为 null）→ 204（带 ETag，无实体）。
     */
    private fun sendFrame(ex: Exchange, s: VmapSnapshot?, slot: String, tags: List<String>, q: MacroTiles.FrameQuery) {
        val v = validate(ex, tags, CACHE_VMAP, identity = true) ?: return
        val r = s?.let { frameIndex(it, slot).find(q.lod, q.x, q.z) } ?: return send(ex, v.head(204), null)
        commit(ex, v.head(200).set("Content-Type", OCTET), MacroTiles.FRAME_HEADER_SIZE + r.compressedSize.toLong())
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
    private fun sendMacro(ex: Exchange, s: VmapSnapshot?, slot: String, cacheSlot: String, tags: List<String>, q: MacroTiles.Query) {
        val v = validate(ex, tags, CACHE_VMAP, identity = true) ?: return
        val head = v.head(200).set("Content-Type", OCTET)
        if (s == null) return send(ex, head, MacroTiles.header(q, 0))
        macroCache.get<ByteArray>(cacheSlot, s.etag)?.let { return send(ex, head, it) }
        val records = frameIndex(s, slot).records(q)
        val total = MacroTiles.responseSize(records)
        if (total > MacroTiles.MAX_RESPONSE) return sendError(ex, 413, v.head(413))
        if (total <= macroMemoryBytes) {
            if (ex.isHead) {
                commit(ex, head, total)
                return ex.conn.output.flush()
            }
            val body = macroCache.getOrBuild(cacheSlot, s.etag, ::bytesWeight) {
                beforeMacroBuild?.invoke(cacheSlot)
                MacroTiles.encode(q, records) { r -> s.read(r.offset, r.compressedSize) }
            }
            return send(ex, head, body)
        }
        commit(ex, head, total)
        val out = ex.conn.output
        if (!ex.isHead) {
            out.write(MacroTiles.header(q, records.size))
            for (r in records) {
                out.write(MacroTiles.recordHeader(r))
                copySnapshot(s, r.offset, r.compressedSize.toLong(), out)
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
    private fun withSnapshot(ex: Exchange, world: String, action: (VmapSnapshot) -> Unit) {
        val store = api.map(world) ?: return sendError(ex, 404)
        try {
            store.snapshot(action)
        } catch (e: VmapStaleSnapshotException) {
            if (store !is ShardedVmapStore) throw e
            if (ex.committed) throw EOFException("shard changed mid-response")
            sendError(ex, 412, HttpResponseHead(412).set("ETag", store.view().etag).set("Accept-Ranges", "none"))
        } catch (_: VmapCompatTooLargeException) {
            if (ex.committed) throw EOFException("world outgrew the compat view")
            sendError(ex, 413, HttpResponseHead(413).set("Link", "<shards>; rel=\"alternate\""))
        }
    }

    private fun serveMap(ex: Exchange, world: String) = withSnapshot(ex, world) { s -> sendVmap(ex, s) }

    private fun serveIndex(ex: Exchange, world: String) {
        ex.vary += "Accept-Encoding"
        withSnapshot(ex, world) { s -> sendIndex(ex, s, world) }
    }

    /**
     * `/coords`：无 `sx`/`sz` 时为世界级 YCR1（旧存储读单文件目录；分片世界按分片聚合，ETag = 世界 ETag，绝不构建虚拟整图目录）。
     * 带 `sx`+`sz` 时只取该分片的 YCR1，ETag = 分片 ETag：缺一个或不合法 400，分片不存在 204，未知世界或非分片世界 404。
     */
    private fun serveCoords(ex: Exchange, world: String) {
        val store = api.map(world) ?: return sendError(ex, 404)
        val query = ex.req!!.query
        ex.vary += "Accept-Encoding"
        if ("sx" in query || "sz" in query) {
            val sx = query["sx"]?.let(HttpShards::parseShard)
            val sz = query["sz"]?.let(HttpShards::parseShard)
            if (sx == null || sz == null) return sendError(ex, 400)
            if (store !is ShardedVmapStore) return sendError(ex, 404)
            store.shardSnapshot(sx, sz) { s -> sendCoords(ex, s, HttpShards.shardSlot(world, sx, sz), sx to sz) }
                ?: missingShard(ex)
            return
        }
        if (store is ShardedVmapStore) return serveAggregateCoords(ex, world, store)
        store.snapshot { s -> sendCoords(ex, s, world, null) }
    }

    /** 分片不存在：任何 `If-Match`（含 `*`）或 `if-match=v` → 412；否则 204、`no-cache`、无 ETag */
    private fun missingShard(ex: Exchange) {
        val req = ex.req!!
        if (req.header("if-match") != null || req.query["if-match"] == "v") {
            return sendError(ex, 412, HttpResponseHead(412).set("Accept-Ranges", "none"))
        }
        send(ex, HttpResponseHead(204).set("Cache-Control", CACHE_REVALIDATE).set("Accept-Ranges", "none"), null)
    }

    /** 单帧 `GET /api/v1/worlds/{world}/frame?lod=<0..4>&x=<scX>&z=<scZ>`；分片世界只读该帧所在分片 */
    private fun serveFrame(ex: Exchange, world: String) {
        val store = api.map(world) ?: return sendError(ex, 404)
        val q = MacroTiles.parseFrame(ex.req!!.query) ?: return sendError(ex, 400)
        if (store is ShardedVmapStore) {
            return serveInShard(ex, world, store, HttpShards.shardOf(q.x), HttpShards.shardOf(q.z)) { s, slot, tags ->
                sendFrame(ex, s, slot, tags, q)
            }
        }
        store.snapshot { s -> sendFrame(ex, s, world, listOf(s.etag), q) }
    }

    /** 大块聚合（YMCR v1，见 [MacroTiles]）；span 整除分片边长，分片世界一个大块恰落在一个分片内 */
    private fun serveMacro(ex: Exchange, world: String) {
        val store = api.map(world) ?: return sendError(ex, 404)
        val q = MacroTiles.parse(ex.req!!.query) ?: return sendError(ex, 400)
        if (store is ShardedVmapStore) {
            val sx = HttpShards.shardOf(q.minScX)
            val sz = HttpShards.shardOf(q.minScZ)
            val cacheSlot = MacroTiles.cacheSlot(world, "$sx,$sz", q)
            return serveInShard(ex, world, store, sx, sz) { s, slot, tags ->
                sendMacro(ex, s, slot, cacheSlot, tags, q)
            }
        }
        val cacheSlot = MacroTiles.cacheSlot(world, "-", q)
        store.snapshot { s -> sendMacro(ex, s, world, cacheSlot, listOf(s.etag), q) }
    }

    /**
     * 分片世界的 `/frame`、`/macro`：只读所在分片（已核对与世界视图同代）。可接受的强 ETag 依次为分片 ETag、世界 ETag，
     * 客户端钉哪个就回应哪个（见 [validate]）；分片不存在时只有世界 ETag。
     */
    private fun serveInShard(
        ex: Exchange, world: String, store: ShardedVmapStore, sx: Int, sz: Int,
        action: (VmapSnapshot?, String, List<String>) -> Unit,
    ) = withShard(ex, store, sx, sz) { view, s ->
        action(s, HttpShards.shardSlot(world, sx, sz), listOfNotNull(s?.etag, view.etag))
    }

    /**
     * 分片世界的聚合 YCR1（全局 (x, z) 升序，ETag = 世界 ETag），只用一个世界视图：每个分片快照都必须等于视图记录的
     * 分片 ETag，否则丢弃本次结果换新视图重试，超过 [SHARD_ATTEMPTS] 次回 503。
     * - 小（≤ [aggregateMemoryBytes]）：内存构建，按 world + gzip 槽、世界 ETag 缓存。
     * - 大：不缓存。identity 的 HEAD 直接按元数据算长度；其余经 [largeAggregateGate]（拿不到 503），
     *   按请求写临时文件（gzip 时写入即压缩）、再按实际长度流式发出，结束或异常都删除文件。
     */
    private fun serveAggregateCoords(ex: Exchange, world: String, store: ShardedVmapStore) {
        val gzip = acceptsGzip(ex)
        repeat(SHARD_ATTEMPTS) {
            val view = store.view()
            val v = validate(ex, listOf(view.etag), CACHE_REVALIDATE, identity = false) ?: return
            val head = v.head(200).set("Content-Type", OCTET)
            if (gzip) head.set("Content-Encoding", "gzip")
            val length = HttpShards.ycrSize(view.shards.values.sumOf { it.count.toLong() })
            try {
                if (length <= aggregateMemoryBytes) {
                    val body = derived.getOrBuild("agg\u0000$world\u0000$gzip", view.etag, ::bytesWeight) {
                        HttpShards.encode(gzip, limits.chunkSize) { aggregate(it, store, world, view) }
                    }
                    return send(ex, head, body)
                }
                if (ex.isHead && !gzip) {
                    commit(ex, head, length)
                    return ex.conn.output.flush()
                }
                if (!largeAggregateGate.tryAcquire()) return unavailable(ex, 5)
                try {
                    sendLargeAggregate(ex, head, gzip) { aggregate(it, store, world, view) }
                } finally {
                    largeAggregateGate.release()
                }
                return
            } catch (_: StaleShard) {
            }
        }
        unavailable(ex, 1)
    }

    private fun sendLargeAggregate(ex: Exchange, head: HttpResponseHead, gzip: Boolean, write: (OutputStream) -> Unit) {
        val file = HttpShards.tempFile(spoolDir, "yuiatlas-coords-")
        try {
            Files.newOutputStream(file).buffered(limits.chunkSize).use { raw ->
                if (gzip) GZIPOutputStream(raw, limits.chunkSize).use(write) else write(raw)
            }
            commit(ex, head, Files.size(file))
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
    private fun serveManifest(ex: Exchange, world: String) {
        ex.vary += "Accept-Encoding"
        val store = api.map(world) as? ShardedVmapStore ?: return sendError(ex, 404)
        val view = store.view()
        val v = validate(ex, listOf(view.etag), CACHE_REVALIDATE, identity = false, announce = true) ?: return
        val gzip = acceptsGzip(ex)
        val head = v.head(200).set("Content-Type", JSON)
        if (gzip) head.set("Content-Encoding", "gzip")
        val body = derived.getOrBuild("manifest\u0000$world\u0000$gzip", view.etag, ::bytesWeight) {
            HttpShards.encode(gzip, limits.chunkSize) { it.write(HttpShards.manifest(view).toByteArray(UTF_8)) }
        }
        send(ex, head, body)
    }

    /**
     * 全世界共享调色板 `GET /api/v1/worlds/{world}/palette`：正文为 8 字节头（`u32 uncompressedSize, u32 crc32`）+ Zstd 帧，
     * 强 ETag = 调色板 ETag，identity、不支持 Range。未知世界或非分片世界 404。
     */
    private fun servePalette(ex: Exchange, world: String) {
        val store = api.map(world) as? ShardedVmapStore ?: return sendError(ex, 404)
        val view = store.view()
        val v = validate(ex, listOf(view.paletteEtag), CACHE_VMAP, identity = true, announce = true) ?: return
        send(ex, v.head(200).set("Content-Type", OCTET), view.paletteFrame)
    }

    /** 2D 俯视瓦片的最长同步等待；超出回 503 + Retry-After，后台继续生成（测试可调） */
    @Volatile internal var overviewWaitMillis: Long = OVERVIEW_WAIT_MILLIS

    /**
     * 2D 俯视瓦片 `GET /api/v1/worlds/{world}/overview?level=&x=&z=`（见 [OverviewTiles]）：JPEG/PNG，强 ETag 为所含分片
     * ETag 与 resourcesHash 的复合摘要，条件请求与 `v=`/`if-match=v` 同其它快照派生路由；没有所含分片回 204。
     * 生成在 [OverviewService] 的后台线程，本请求（含分片换代重试）合计至多等 [overviewWaitMillis]。未分片世界或未启用 404。
     */
    private fun serveOverview(ex: Exchange, world: String) {
        val store = api.map(world) as? ShardedVmapStore ?: return sendError(ex, 404)
        val service = api.overview() ?: return sendError(ex, 404)
        val tile = OverviewTiles.parse(ex.req!!.query) ?: return sendError(ex, 400)
        // One wait budget for the whole request, even when a shard changes mid-build and the tile is retried.
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(overviewWaitMillis)
        repeat(SHARD_ATTEMPTS) {
            val baked = api.baked()
            val colors = baked.overview ?: return unavailable(ex, 2)
            val view = store.view()
            val members = OverviewTiles.members(view, tile)
            val etag = OverviewTiles.etag(baked.hash, tile, members)
            val v = validate(ex, listOf(etag), CACHE_REVALIDATE, identity = false) ?: return
            if (members.isEmpty()) return send(ex, v.head(204), null)
            val left = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
            if (left <= 0) return unavailable(ex, 1)
            when (val r = service.image(world, store, view, tile, etag, OverviewService.Colors(baked.hash, colors), left)) {
                is OverviewService.Result.Ready -> return send(ex, v.head(200).set("Content-Type", r.image.contentType), r.image.bytes)
                OverviewService.Result.Busy -> return unavailable(ex, 1)
                OverviewService.Result.Stale -> {}
            }
        }
        unavailable(ex, 1)
    }

    private fun acceptsGzip(ex: Exchange) = HttpEncoding.acceptsGzip(ex.req!!.header("accept-encoding"))

    private fun bytesWeight(b: ByteArray): Long = b.size + 64L

    /** 503 + Retry-After（错误响应一律 no-store） */
    private fun unavailable(ex: Exchange, retryAfterSeconds: Int) =
        sendError(ex, 503, HttpResponseHead(503).set("Retry-After", retryAfterSeconds.toString()))

    /**
     * 内置资源：内容摘要强 ETag，支持单段 Range；文件名带构建 hash（`app-<hash>.js` 等，见
     * [HttpStaticFiles.isHashedAsset]）时 immutable 强缓存，其余（含 index.html）`no-cache`。
     * 原文/gzip 取自实例级有界缓存，命中与 304 不重读 Jar。有 gzip 副本时 `Vary: Accept-Encoding`：
     * 客户端接受 gzip 且不是 Range 请求（HEAD 忽略 Range）→ gzip 表示（独立 ETag、`Accept-Ranges: none`）；
     * Range 请求一律按 identity 原文切片（If-Range 只认 identity ETag）。条件请求按所选表示的 ETag 判定。
     * 覆盖目录文件：mtime/长度不足以当强校验器，故不发 ETag/Last-Modified，`no-store`，`Accept-Ranges: none`，
     * 忽略 Range，按打开时的句柄与长度流式输出整份文件。
     */
    private fun serveStatic(ex: Exchange, segs: List<String>) {
        val c = statics.resolve(segs) ?: return sendError(ex, 404)
        val type = HttpStaticFiles.contentType(c.name)
        val asset = c.asset
        if (asset != null) {
            val cache = if (HttpStaticFiles.isHashedAsset(c.name)) CACHE_IMMUTABLE else CACHE_REVALIDATE
            val gz = asset.gzip
            if (gz != null) {
                ex.vary += "Accept-Encoding"
                val ranged = !ex.isHead && ex.req!!.header("range") != null
                if (!ranged && acceptsGzip(ex)) {
                    serveRanged(ex, gz.size.toLong(), asset.gzipEtag, type, cache, null, ranges = false, contentEncoding = "gzip") { offset, n ->
                        gz.copyOfRange(offset.toInt(), offset.toInt() + n)
                    }
                    return
                }
            }
            val bytes = asset.bytes
            serveRanged(ex, bytes.size.toLong(), asset.etag, type, cache, null) { offset, n ->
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
            if (contentEncoding != null && (status < 400 || contentEncoding == "identity")) h.set("Content-Encoding", contentEncoding)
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
        // 先读首块再提交响应头：兼容视图的单帧 Range 若读取失败（分片已换代），仍可回 412 而非截断的 200/206
        val first = if (ex.isHead || count == 0L) null else read(start, minOf(count, limits.chunkSize.toLong()).toInt())
        commit(ex, head, count)
        val out = ex.conn.output
        if (first != null) {
            out.write(first)
            var offset = start + first.size
            var remaining = count - first.size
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
            val session = WebSocketSession(
                ex.conn, limits,
                onSlowClient = { logger.fine("YuiAtlas WebSocket dropped: slow client ${ex.conn.socket.remoteSocketAddress}") },
                writerCount = wsWriters,
            )
            sessions += session
            // 已升级：会话由 sessions/写线程计数跟踪，不再算作活动 HTTP 请求
            ex.active?.release()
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
        const val OCTET = "application/octet-stream"

        /** 派生表示缓存（列式目录 + 坐标 + gzip 副本等）的估算堆上限，保证 < 50 MB */
        const val CACHE_BUDGET = 48L * 1024 * 1024
        /** 派生表示缓存的条目上限 */
        const val CACHE_ENTRIES = 64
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
        const val CACHE_NONE = "no-store"
        const val CACHE_REVALIDATE = "no-cache"
        const val CACHE_IMMUTABLE = "public, max-age=31536000, immutable"
        const val CACHE_VMAP = "no-cache, no-transform"
        /** URL 已用 `v=<快照 ETag>` 钉死版本的快照派生响应 */
        const val CACHE_SNAPSHOT = "public, max-age=604800, immutable, no-transform"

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
