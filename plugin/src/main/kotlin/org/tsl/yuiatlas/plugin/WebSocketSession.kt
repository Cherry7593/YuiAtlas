package org.tsl.yuiatlas.plugin

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.Duration
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 一个已握手的 WebSocket 会话。
 *
 * - 发送：[send] 非阻塞入队，独立写线程排空；排队帧数或字节数超限即判定慢客户端并断开，
 *   绝不阻塞广播方。写线程卡死由连接巡检按写停滞时长断开。
 * - 接收：由连接线程运行 [runReader]，只处理控制帧；数据帧按大小与分片顺序校验后丢弃。
 *   TEXT 消息跨分片累积（上限 wsMaxInboundPayload），在末片到达后做严格 UTF-8 校验，失败以 1007 关闭；
 *   分片之间穿插的 ping/pong 照常处理，不影响累积状态。
 * - 保活：读空闲满 ping 间隔发 ping，超过 idle 时限无任何来帧则以 1001 关闭。
 * - 关闭：发出关闭帧后半关闭输出，等待对端关闭帧或宽限超时，再关闭 socket。
 */
internal class WebSocketSession(
    private val conn: HttpConnection,
    private val limits: HttpLimits,
    private val onSlowClient: (WebSocketSession) -> Unit = {},
    /** 存活写线程计数（服务器级，关闭时有界等待归零）；启动前 +1，写线程退出时 -1 */
    private val writerCount: AtomicInteger = AtomicInteger(),
) {
    private val queue = LinkedBlockingDeque<ByteArray>()
    private val queuedFrames = AtomicInteger()
    private val queuedBytes = AtomicLong()
    private val closing = AtomicBoolean()
    private val finished = AtomicBoolean()

    @Volatile
    private var open = true

    @Volatile
    private var closeFrame: ByteArray? = null

    @Volatile
    private var closeDeadline = 0L

    private var writer: Thread? = null

    val isOpen: Boolean get() = open && !closing.get()

    /** 非阻塞入队一个已编码帧；会话已关闭或因超限断开时返回 false */
    fun send(frame: ByteArray): Boolean {
        if (!open || closing.get()) return false
        return enqueue(frame, first = false, force = false)
    }

    /** 插到队首，用于握手后的首帧快照，保证其先于此前排队的广播发出 */
    fun sendFirst(frame: ByteArray): Boolean {
        if (!open || closing.get()) return false
        return enqueue(frame, first = true, force = false)
    }

    private fun enqueue(frame: ByteArray, first: Boolean, force: Boolean): Boolean {
        val frames = queuedFrames.incrementAndGet()
        val bytes = queuedBytes.addAndGet(frame.size.toLong())
        if (!force && (frames > limits.wsMaxQueuedFrames || bytes > limits.wsMaxQueuedBytes)) {
            queuedFrames.decrementAndGet()
            queuedBytes.addAndGet(-frame.size.toLong())
            onSlowClient(this)
            abort()
            return false
        }
        if (first) queue.offerFirst(frame) else queue.offerLast(frame)
        return true
    }

    /** 发起关闭握手；code 为 null 时发送空载荷关闭帧。可重复调用，只生效一次 */
    fun close(code: Int?, reason: String) {
        if (!closing.compareAndSet(false, true)) return
        closeDeadline = System.nanoTime() + maxOf(limits.closeGraceMillis, 100L) * 1_000_000
        val frame = WebSocketCodec.encode(WebSocketCodec.OP_CLOSE, WebSocketCodec.closePayload(code, reason))
        closeFrame = frame
        if (open) enqueue(frame, first = false, force = true)
    }

    /** 立即断开，不做关闭握手 */
    fun abort() {
        open = false
        queue.offerLast(WAKE)
        conn.abort()
    }

    fun startWriter() {
        writerCount.incrementAndGet()
        try {
            writer = Thread.ofVirtual().name("YuiAtlas-ws-writer").start { runWriter() }
        } catch (t: Throwable) {
            writerCount.decrementAndGet()
            throw t
        }
    }

    private fun runWriter() {
        try {
            writeLoop()
        } finally {
            writerCount.decrementAndGet()
        }
    }

    private fun writeLoop() {
        val out = conn.output
        try {
            while (true) {
                val frame = queue.takeFirst()
                if (frame === WAKE) {
                    if (!open) break
                    continue
                }
                queuedFrames.decrementAndGet()
                queuedBytes.addAndGet(-frame.size.toLong())
                out.write(frame)
                if (frame === closeFrame) {
                    out.flush()
                    try {
                        conn.socket.shutdownOutput()
                    } catch (_: IOException) {
                    }
                    break
                }
                if (queue.isEmpty()) out.flush()
            }
        } catch (_: IOException) {
            abort()
        } catch (_: InterruptedException) {
            abort()
        }
    }

    /** 在连接线程上阻塞运行，直到会话结束；返回前已关闭 socket */
    fun runReader() {
        var lastSeen = System.nanoTime()
        var fragmented = false
        var messageBytes = 0L
        var textBuffer: ByteArrayOutputStream? = null
        try {
            while (open) {
                val waitMillis = if (closing.get()) (closeDeadline - System.nanoTime()) / 1_000_000 else limits.wsPingIntervalMillis
                if (waitMillis <= 0) break
                val ready = try {
                    conn.input.awaitByte(waitMillis)
                } catch (_: SocketTimeoutException) {
                    if (closing.get()) break
                    if ((System.nanoTime() - lastSeen) / 1_000_000 >= limits.wsIdleTimeoutMillis) {
                        close(1001, "idle timeout")
                    } else {
                        send(WebSocketCodec.encode(WebSocketCodec.OP_PING, ByteArray(0)))
                    }
                    continue
                }
                if (!ready) break
                val deadline = System.nanoTime() + limits.headerTimeoutMillis * 1_000_000
                val frame = WebSocketCodec.readFrame(conn.input, limits.wsMaxInboundPayload, deadline)
                lastSeen = System.nanoTime()
                when (frame.opcode) {
                    WebSocketCodec.OP_PING -> send(WebSocketCodec.encode(WebSocketCodec.OP_PONG, frame.payload))
                    WebSocketCodec.OP_PONG -> Unit
                    WebSocketCodec.OP_CLOSE -> {
                        val code = WebSocketCodec.closeCodeOf(frame.payload)
                        close(code, "")
                        break
                    }
                    WebSocketCodec.OP_TEXT, WebSocketCodec.OP_BINARY -> {
                        if (fragmented) throw WebSocketProtocolException(1002, "expected continuation frame")
                        messageBytes = frame.payload.size.toLong()
                        val text = frame.opcode == WebSocketCodec.OP_TEXT
                        if (frame.fin) {
                            if (text) requireUtf8(frame.payload)
                        } else {
                            fragmented = true
                            textBuffer = if (text) {
                                ByteArrayOutputStream(minOf(limits.wsMaxInboundPayload, 2 * frame.payload.size + 16))
                                    .apply { write(frame.payload) }
                            } else {
                                null
                            }
                        }
                    }
                    WebSocketCodec.OP_CONTINUATION -> {
                        if (!fragmented) throw WebSocketProtocolException(1002, "unexpected continuation frame")
                        messageBytes += frame.payload.size
                        if (messageBytes > limits.wsMaxInboundPayload) throw WebSocketProtocolException(1009, "message too big")
                        textBuffer?.write(frame.payload)
                        if (frame.fin) {
                            fragmented = false
                            textBuffer?.let { requireUtf8(it.toByteArray()) }
                            textBuffer = null
                        }
                    }
                }
            }
        } catch (e: WebSocketProtocolException) {
            close(e.closeCode, e.message ?: "")
        } catch (_: IOException) {
        } finally {
            finish()
        }
    }

    private fun requireUtf8(payload: ByteArray) {
        if (!WebSocketCodec.isUtf8(payload, 0, payload.size)) {
            throw WebSocketProtocolException(1007, "invalid utf-8 text")
        }
    }

    private fun finish() {
        if (!finished.compareAndSet(false, true)) return
        val pendingClose = closeFrame != null && open
        if (pendingClose) {
            queue.offerLast(WAKE)
            try {
                writer?.join(Duration.ofMillis(maxOf(limits.closeGraceMillis, 100L)))
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        open = false
        queue.clear()
        queue.offerLast(WAKE)
        conn.abort()
    }

    private companion object {
        /** 唤醒写线程的哨兵，按引用比较 */
        val WAKE = ByteArray(0)
    }
}
