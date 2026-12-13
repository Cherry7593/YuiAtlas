package org.tsl.yuiatlas.plugin

import java.io.EOFException
import java.io.InputStream
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets.UTF_8

private val QUERY_INT = Regex("0|-?[1-9][0-9]{0,9}")

/** ASCII 十进制 i32；旧版 /frame、/macro 还接受 -0，分片与概览坐标要求规范表示。 */
internal fun String.queryInt(allowNegativeZero: Boolean = false): Int? =
    if (allowNegativeZero && this == "-0") 0 else takeIf(QUERY_INT::matches)?.toIntOrNull()

/** 请求阶段的协议错误：回复对应状态码后关闭连接 */
internal class HttpException(val status: Int, message: String) : Exception(message)

/**
 * 带缓冲、按截止时间读取的 socket 输入。每次向内核取数前把 soTimeout 设为剩余时间，
 * 因此逐字节拖延的慢客户端也受总时限约束。HTTP 解析与 WebSocket 帧读取共用同一缓冲，
 * 握手后流水线残留字节不会丢失。
 */
internal class HttpInput(private val socket: Socket, size: Int = 8 * 1024) {
    private val stream: InputStream = socket.getInputStream()
    private val buf = ByteArray(size)
    private var pos = 0
    private var lim = 0

    /** 等待至少一个字节可读。超时抛 [SocketTimeoutException]，EOF 返回 false */
    fun awaitByte(timeoutMillis: Long): Boolean =
        pos < lim || fill(System.nanoTime() + timeoutMillis * 1_000_000)

    private fun fill(deadlineNanos: Long): Boolean {
        val remaining = (deadlineNanos - System.nanoTime()) / 1_000_000
        if (remaining <= 0) throw SocketTimeoutException("read deadline exceeded")
        socket.soTimeout = remaining.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        val n = stream.read(buf, 0, buf.size)
        if (n <= 0) return false
        pos = 0
        lim = n
        return true
    }

    fun read(deadlineNanos: Long): Int {
        if (pos >= lim && !fill(deadlineNanos)) return -1
        return buf[pos++].toInt() and 0xFF
    }

    fun readFully(dst: ByteArray, off: Int, len: Int, deadlineNanos: Long) {
        var o = off
        var r = len
        while (r > 0) {
            if (pos >= lim && !fill(deadlineNanos)) throw EOFException("unexpected end of stream")
            val n = minOf(r, lim - pos)
            System.arraycopy(buf, pos, dst, o, n)
            pos += n
            o += n
            r -= n
        }
    }

    /**
     * 读取一行（以 LF 结尾，去掉行尾 CR），按 ISO-8859-1 逐字节映射为字符。
     * 首字节前即 EOF 返回 null；行长超过 [limit] 抛 [HttpException]（状态码 [tooLongStatus]）。
     */
    fun readLine(limit: Int, deadlineNanos: Long, tooLongStatus: Int): String? {
        val sb = StringBuilder(64)
        var count = 0
        while (true) {
            val b = read(deadlineNanos)
            if (b < 0) {
                if (count == 0) return null
                throw EOFException("truncated line")
            }
            count++
            if (b == '\n'.code) {
                if (sb.isNotEmpty() && sb[sb.length - 1] == '\r') sb.setLength(sb.length - 1)
                return sb.toString()
            }
            if (count > limit) throw HttpException(tooLongStatus, "line too long")
            sb.append(b.toChar())
        }
    }
}

/**
 * 已解析的请求头。头名统一小写，重复头按 ", " 合并。
 * [segments] 为逐段百分号解码后的路径段；编码非法或含控制字符时为 null。
 */
internal class HttpRequest private constructor(
    val method: String,
    private val version: String,
    private val headers: Map<String, String>,
    val rawPath: String,
    rawQuery: String?,
) {
    val query: Map<String, String> by lazy { parseQuery(rawQuery) }

    val segments: List<String>? by lazy {
        if (!rawPath.startsWith("/")) return@lazy null
        val out = ArrayList<String>()
        for (raw in rawPath.substring(1).split('/')) {
            val seg = percentDecode(raw, plusAsSpace = false) ?: return@lazy null
            if (seg.any { Character.isISOControl(it) }) return@lazy null
            out += seg
        }
        out
    }

    fun header(name: String): String? = headers[name]

    fun hasToken(headerName: String, token: String): Boolean =
        headers[headerName]?.split(',')?.any { it.trim().equals(token, ignoreCase = true) } == true

    val keepAlive: Boolean
        get() = if (version == "HTTP/1.1") !hasToken("connection", "close") else hasToken("connection", "keep-alive")

    companion object {
        private val TCHAR = BooleanArray(128).also { t ->
            for (c in '0'..'9') t[c.code] = true
            for (c in 'a'..'z') t[c.code] = true
            for (c in 'A'..'Z') t[c.code] = true
            for (c in "!#$%&'*+-.^_`|~") t[c.code] = true
        }

        fun isToken(s: String) = s.isNotEmpty() && s.all { it.code < 128 && TCHAR[it.code] }

        /**
         * 读取一个请求头部。连接在首字节前干净关闭时返回 null。
         * 不接受请求体：Content-Length>0 回 413，Transfer-Encoding 回 501。
         */
        fun parse(input: HttpInput, limits: HttpLimits, deadlineNanos: Long): HttpRequest? {
            var line: String
            var blank = 0
            while (true) {
                line = input.readLine(limits.maxRequestLineBytes, deadlineNanos, 414) ?: return null
                if (line.isNotEmpty()) break
                if (++blank > 4) throw HttpException(400, "too many empty lines")
            }
            val parts = line.split(' ')
            if (parts.size != 3) throw HttpException(400, "malformed request line")
            val (method, target, version) = parts
            if (!isToken(method)) throw HttpException(400, "invalid method")
            when {
                version == "HTTP/1.1" || version == "HTTP/1.0" -> Unit
                version.matches(Regex("HTTP/[2-9](\\.\\d)?")) -> throw HttpException(505, "unsupported version")
                else -> throw HttpException(400, "invalid version")
            }
            if (target.isEmpty() || target.any { it <= ' ' || it == '\u007f' }) throw HttpException(400, "invalid target")

            val headers = LinkedHashMap<String, String>()
            var total = line.length
            var count = 0
            while (true) {
                val h = input.readLine(limits.maxHeaderBytes, deadlineNanos, 431) ?: throw EOFException("truncated headers")
                if (h.isEmpty()) break
                total += h.length + 2
                if (total > limits.maxHeaderBytes || ++count > limits.maxHeaderCount) throw HttpException(431, "headers too large")
                if (h[0] == ' ' || h[0] == '\t') throw HttpException(400, "obsolete line folding")
                val colon = h.indexOf(':')
                if (colon <= 0) throw HttpException(400, "malformed header")
                val name = h.substring(0, colon)
                if (!isToken(name)) throw HttpException(400, "invalid header name")
                val value = h.substring(colon + 1).trim(' ', '\t')
                if (value.any { it == '\r' || it == '\u0000' || it == '\n' }) throw HttpException(400, "invalid header value")
                val key = name.lowercase()
                if (key == "host" && key in headers) throw HttpException(400, "duplicate host")
                headers[key] = headers[key]?.let { "$it, $value" } ?: value
            }
            if (version == "HTTP/1.1" && "host" !in headers) throw HttpException(400, "missing host")
            if ("transfer-encoding" in headers) throw HttpException(501, "request bodies not supported")
            headers["content-length"]?.let { cl ->
                val values = cl.split(',').map { it.trim() }.distinct()
                val n = values.singleOrNull()?.takeIf { v -> v.isNotEmpty() && v.all { it in '0'..'9' } }?.toLongOrNull()
                    ?: throw HttpException(400, "invalid content-length")
                if (n > 0) throw HttpException(413, "request bodies not supported")
            }

            val (rawPath, rawQuery) = splitTarget(method, target)
            return HttpRequest(method, version, headers, rawPath, rawQuery)
        }

        private fun splitTarget(method: String, target: String): Pair<String, String?> {
            if (target == "*") {
                if (method != "OPTIONS") throw HttpException(400, "asterisk target")
                return "*" to null
            }
            var t = target
            val scheme = t.indexOf("://")
            if (scheme > 0 && !t.startsWith("/")) {
                val slash = t.indexOf('/', scheme + 3)
                t = if (slash < 0) "/" else t.substring(slash)
            }
            if (!t.startsWith("/")) throw HttpException(400, "invalid target")
            val hash = t.indexOf('#')
            if (hash >= 0) t = t.substring(0, hash)
            val q = t.indexOf('?')
            return if (q < 0) t to null else t.substring(0, q) to t.substring(q + 1)
        }

        private fun parseQuery(raw: String?): Map<String, String> {
            if (raw.isNullOrEmpty()) return emptyMap()
            val out = LinkedHashMap<String, String>()
            for (pair in raw.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                val k = percentDecode(if (eq < 0) pair else pair.substring(0, eq), plusAsSpace = true) ?: continue
                val v = percentDecode(if (eq < 0) "" else pair.substring(eq + 1), plusAsSpace = true) ?: continue
                out.putIfAbsent(k, v)
            }
            return out
        }
    }
}

/** 严格 UTF-8 百分号解码；非法转义或非法 UTF-8 返回 null。原始高位字符按字节处理 */
internal fun percentDecode(s: String, plusAsSpace: Boolean): String? {
    if (s.all { it.code in 0x20..0x7e && it != '%' && !(plusAsSpace && it == '+') }) return s
    val bytes = ByteArray(s.length)
    var n = 0
    var i = 0
    while (i < s.length) {
        val c = s[i]
        when {
            c == '%' -> {
                if (i + 2 >= s.length) return null
                val hi = Character.digit(s[i + 1], 16)
                val lo = Character.digit(s[i + 2], 16)
                if (hi < 0 || lo < 0) return null
                bytes[n++] = ((hi shl 4) or lo).toByte()
                i += 3
                continue
            }
            plusAsSpace && c == '+' -> bytes[n++] = ' '.code.toByte()
            c.code > 0xFF -> return null
            else -> bytes[n++] = c.code.toByte()
        }
        i++
    }
    return try {
        UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes, 0, n))
            .toString()
    } catch (_: CharacterCodingException) {
        null
    }
}
