package org.tsl.yuiatlas.plugin

import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets.ISO_8859_1
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.HexFormat
import java.util.Locale
import java.util.zip.GZIPOutputStream

/** 响应状态行与头部。写出前校验每个字段，杜绝 CR/LF 头注入 */
internal class HttpResponseHead(val status: Int) {
    private val fields = ArrayList<Pair<String, String>>(16)

    fun set(name: String, value: String): HttpResponseHead {
        fields.removeAll { it.first.equals(name, ignoreCase = true) }
        fields += name to value
        return this
    }

    fun get(name: String): String? = fields.firstOrNull { it.first.equals(name, ignoreCase = true) }?.second

    fun encode(): ByteArray {
        val sb = StringBuilder(256)
            .append("HTTP/1.1 ").append(status).append(' ').append(HttpStatus.reason(status)).append("\r\n")
        for ((name, value) in fields) {
            require(HttpRequest.isToken(name)) { "invalid response header name" }
            require(isFieldValue(value)) { "invalid response header value for $name" }
            sb.append(name).append(": ").append(value).append("\r\n")
        }
        return sb.append("\r\n").toString().toByteArray(ISO_8859_1)
    }

    companion object {
        fun isFieldValue(v: String) = v.all { it == '\t' || (it.code in 0x20..0xFF && it.code != 0x7F) }
    }
}

internal object HttpStatus {
    fun reason(code: Int): String = when (code) {
        101 -> "Switching Protocols"
        200 -> "OK"
        204 -> "No Content"
        206 -> "Partial Content"
        301 -> "Moved Permanently"
        304 -> "Not Modified"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        412 -> "Precondition Failed"
        413 -> "Content Too Large"
        414 -> "URI Too Long"
        416 -> "Range Not Satisfiable"
        426 -> "Upgrade Required"
        431 -> "Request Header Fields Too Large"
        500 -> "Internal Server Error"
        501 -> "Not Implemented"
        503 -> "Service Unavailable"
        505 -> "HTTP Version Not Supported"
        else -> "Status"
    }

    /** 统一错误体：{"status":404,"error":"Not Found"} */
    fun errorBody(code: Int): ByteArray = """{"status":$code,"error":"${reason(code)}"}""".toByteArray(ISO_8859_1)
}

internal object HttpDates {
    private val FORMAT: DateTimeFormatter =
        DateTimeFormatter.ofPattern("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).withZone(ZoneOffset.UTC)

    fun format(epochMillis: Long): String = FORMAT.format(Instant.ofEpochMilli(epochMillis))

    fun now(): String = format(System.currentTimeMillis())

    /** 解析 IMF-fixdate / RFC 1123；失败返回 null（按规范忽略该条件头） */
    fun parse(value: String): Long? = try {
        ZonedDateTime.parse(value.trim(), DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
    } catch (_: Exception) {
        null
    }
}

internal object HttpEncoding {
    /** Accept-Encoding 是否接受 gzip，遵守 q=0 显式拒绝与 "*" 通配 */
    fun acceptsGzip(header: String?): Boolean {
        if (header.isNullOrBlank()) return false
        var gzip: Boolean? = null
        var wildcard: Boolean? = null
        for (part in header.split(',')) {
            val pieces = part.split(';')
            val coding = pieces[0].trim().lowercase()
            val q = pieces.drop(1).map { it.trim() }.firstOrNull { it.startsWith("q=", ignoreCase = true) }
                ?.substring(2)?.trim()?.toDoubleOrNull() ?: 1.0
            when (coding) {
                "gzip", "x-gzip" -> gzip = q > 0
                "*" -> wildcard = q > 0
            }
        }
        return gzip ?: wildcard ?: false
    }

    fun gzip(bytes: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(bytes.size / 4 + 64)
        GZIPOutputStream(out).use { it.write(bytes) }
        return out.toByteArray()
    }

    /** 内容摘要强 ETag，不含引号：sha256 前 32 位十六进制 */
    fun digestTag(bytes: ByteArray): String =
        HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)).substring(0, 32)
}
