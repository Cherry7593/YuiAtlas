package org.tsl.yuiatlas.plugin

import java.io.BufferedOutputStream
import java.io.IOException
import java.io.OutputStream
import java.net.Socket

/**
 * 单个 TCP 连接。所有写入按 [chunkSize] 分块并打上开始时间戳，
 * 巡检线程据 [stalledMillis] 断开长时间写不动的慢客户端，避免占住线程与文件句柄。
 */
internal class HttpConnection(val socket: Socket, chunkSize: Int) {
    val input = HttpInput(socket)

    @Volatile
    private var writeSince = 0L

    @Volatile
    var closed = false
        private set

    /** 正在处理一个请求（已收到请求首字节、响应尚未结束）；关闭时空闲连接立即断开，忙的等有界 drain */
    @Volatile
    var busy = false

    private val raw: OutputStream = socket.getOutputStream()

    val output: OutputStream = BufferedOutputStream(object : OutputStream() {
        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)

        override fun write(b: ByteArray, off: Int, len: Int) {
            var o = off
            var r = len
            while (r > 0) {
                val n = minOf(r, chunkSize)
                guarded { raw.write(b, o, n) }
                o += n
                r -= n
            }
        }

        override fun flush() = guarded { raw.flush() }

        override fun close() = abort()
    }, 16 * 1024)

    private inline fun guarded(block: () -> Unit) {
        writeSince = System.nanoTime() or 1L
        try {
            block()
        } finally {
            writeSince = 0L
        }
    }

    /** 当前写调用已阻塞的毫秒数；未在写时为 0 */
    fun stalledMillis(nowNanos: Long): Long {
        val since = writeSince
        return if (since == 0L) 0L else (nowNanos - since) / 1_000_000
    }

    /** 立即关闭底层 socket，阻塞中的读写会抛出异常；可重复调用 */
    fun abort() {
        closed = true
        try {
            socket.close()
        } catch (_: IOException) {
        }
    }
}
