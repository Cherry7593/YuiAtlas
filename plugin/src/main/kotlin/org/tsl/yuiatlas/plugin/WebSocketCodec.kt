package org.tsl.yuiatlas.plugin

import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.nio.charset.StandardCharsets.UTF_8
import java.security.MessageDigest
import java.util.Base64

/** 需要以指定关闭码结束会话的协议错误 */
internal class WebSocketProtocolException(val closeCode: Int, message: String) : IOException(message)

internal class WebSocketFrame(val fin: Boolean, val opcode: Int, val payload: ByteArray)

/** RFC 6455 帧编解码。不协商扩展与子协议；服务端帧不加掩码，客户端帧必须加掩码 */
internal object WebSocketCodec {
    const val OP_CONTINUATION = 0x0
    const val OP_TEXT = 0x1
    const val OP_BINARY = 0x2
    const val OP_CLOSE = 0x8
    const val OP_PING = 0x9
    const val OP_PONG = 0xA

    private const val GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    fun isValidKey(key: String?): Boolean =
        key != null && try {
            Base64.getDecoder().decode(key.trim()).size == 16
        } catch (_: IllegalArgumentException) {
            false
        }

    fun acceptKey(key: String): String =
        Base64.getEncoder().encodeToString(
            MessageDigest.getInstance("SHA-1").digest((key.trim() + GUID).toByteArray(ISO_8859_1)),
        )

    fun encode(opcode: Int, payload: ByteArray): ByteArray {
        val n = payload.size
        val headerLen = when {
            n < 126 -> 2
            n <= 0xFFFF -> 4
            else -> 10
        }
        val out = ByteArray(headerLen + n)
        out[0] = (0x80 or opcode).toByte()
        when (headerLen) {
            2 -> out[1] = n.toByte()
            4 -> {
                out[1] = 126
                out[2] = (n ushr 8).toByte()
                out[3] = n.toByte()
            }
            else -> {
                out[1] = 127
                val len = n.toLong()
                for (i in 0 until 8) out[2 + i] = (len ushr (56 - 8 * i)).toByte()
            }
        }
        System.arraycopy(payload, 0, out, headerLen, n)
        return out
    }

    fun text(message: String): ByteArray = encode(OP_TEXT, message.toByteArray(UTF_8))

    /** 关闭帧载荷；code 为 null 时为空载荷。原因按 UTF-8 截断到 123 字节以内 */
    fun closePayload(code: Int?, reason: String): ByteArray {
        if (code == null) return ByteArray(0)
        var chars = reason.length
        var r = reason.toByteArray(UTF_8)
        while (r.size > 123) r = reason.take(--chars).toByteArray(UTF_8)
        val out = ByteArray(2 + r.size)
        out[0] = (code ushr 8).toByte()
        out[1] = code.toByte()
        System.arraycopy(r, 0, out, 2, r.size)
        return out
    }

    /** 解析对端关闭帧，返回其关闭码（空载荷为 null）；非法内容抛 1002/1007 */
    fun closeCodeOf(payload: ByteArray): Int? {
        if (payload.isEmpty()) return null
        if (payload.size == 1) throw WebSocketProtocolException(1002, "invalid close payload")
        val code = ((payload[0].toInt() and 0xFF) shl 8) or (payload[1].toInt() and 0xFF)
        val valid = code in 1000..1003 || code in 1007..1014 || code in 3000..4999
        if (!valid) throw WebSocketProtocolException(1002, "invalid close code")
        if (!isUtf8(payload, 2, payload.size - 2)) throw WebSocketProtocolException(1007, "invalid close reason")
        return code
    }

    fun isUtf8(bytes: ByteArray, off: Int, len: Int): Boolean = try {
        UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes, off, len))
        true
    } catch (_: CharacterCodingException) {
        false
    }

    /** 读取一个客户端帧并去掩码。整帧须在 [deadlineNanos] 前读完 */
    fun readFrame(input: HttpInput, maxPayload: Int, deadlineNanos: Long): WebSocketFrame {
        val b0 = input.read(deadlineNanos)
        val b1 = input.read(deadlineNanos)
        if (b0 < 0 || b1 < 0) throw java.io.EOFException("websocket stream closed")
        val fin = b0 and 0x80 != 0
        if (b0 and 0x70 != 0) throw WebSocketProtocolException(1002, "reserved bits set")
        val opcode = b0 and 0x0F
        val control = opcode >= 0x8
        when (opcode) {
            OP_CONTINUATION, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG -> Unit
            else -> throw WebSocketProtocolException(1002, "unknown opcode")
        }
        if (b1 and 0x80 == 0) throw WebSocketProtocolException(1002, "client frame not masked")
        var len = (b1 and 0x7F).toLong()
        if (len == 126L) {
            len = 0
            repeat(2) { len = (len shl 8) or readByte(input, deadlineNanos).toLong() }
        } else if (len == 127L) {
            len = 0
            repeat(8) { len = (len shl 8) or readByte(input, deadlineNanos).toLong() }
            if (len < 0) throw WebSocketProtocolException(1002, "invalid length")
        }
        if (control && (!fin || len > 125)) throw WebSocketProtocolException(1002, "invalid control frame")
        if (len > maxPayload) throw WebSocketProtocolException(1009, "message too big")
        val mask = ByteArray(4)
        input.readFully(mask, 0, 4, deadlineNanos)
        val payload = ByteArray(len.toInt())
        input.readFully(payload, 0, payload.size, deadlineNanos)
        for (i in payload.indices) payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
        return WebSocketFrame(fin, opcode, payload)
    }

    private fun readByte(input: HttpInput, deadlineNanos: Long): Int {
        val b = input.read(deadlineNanos)
        if (b < 0) throw java.io.EOFException("websocket stream closed")
        return b
    }
}
