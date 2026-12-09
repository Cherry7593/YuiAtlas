package org.tsl.yuiatlas.plugin

/** 单段字节 Range 的解析结果 */
internal sealed interface HttpRange {
    /** 无 Range、语法无效或多段：按规范忽略，返回完整 200 */
    data object None : HttpRange

    /** 416，响应头 Content-Range: bytes 星号/length */
    data object Unsatisfiable : HttpRange

    /** 206，闭区间 [start, endInclusive] */
    data class Slice(val start: Long, val endInclusive: Long) : HttpRange {
        val length: Long get() = endInclusive - start + 1
    }

    companion object {
        /**
         * 解析 `Range: bytes=a-b | a- | -n`。仅支持单段；多段与语法错误在 [strict]=false 时视为 None（忽略），strict=true 时一律 Unsatisfiable（416）。
         * a 越过末尾或后缀长度为 0 时为 Unsatisfiable；b 超出末尾时截断到 length-1。
         */
        fun parse(header: String?, length: Long, strict: Boolean = false): HttpRange {
            if (header == null) return None
            val invalid: HttpRange = if (strict) Unsatisfiable else None
            val eq = header.indexOf('=')
            if (eq < 0 || !header.substring(0, eq).trim().equals("bytes", ignoreCase = true)) return invalid
            val spec = header.substring(eq + 1).trim()
            if (',' in spec) return invalid
            val dash = spec.indexOf('-')
            if (dash < 0) return invalid
            val first = spec.substring(0, dash).trim()
            val last = spec.substring(dash + 1).trim()
            if (first.isEmpty()) {
                val suffix = digits(last) ?: return invalid
                if (suffix == 0L || length == 0L) return Unsatisfiable
                return Slice(maxOf(0L, length - suffix), length - 1)
            }
            val start = digits(first) ?: return invalid
            val end = if (last.isEmpty()) Long.MAX_VALUE else digits(last) ?: return invalid
            if (end < start) return invalid
            if (start >= length) return Unsatisfiable
            return Slice(start, minOf(end, length - 1))
        }

        private fun digits(s: String): Long? =
            if (s.isNotEmpty() && s.all { it in '0'..'9' }) s.toLongOrNull() ?: Long.MAX_VALUE else null
    }
}

/** 实体标签比较。标签保留原始引号，例如 `"abc"` 或 `W/"abc"` */
internal object EntityTags {
    private fun parseList(header: String): List<String> {
        val out = ArrayList<String>()
        var i = 0
        while (i < header.length) {
            while (i < header.length && (header[i] == ' ' || header[i] == '\t' || header[i] == ',')) i++
            if (i >= header.length) break
            val start = i
            if (header.startsWith("W/", i)) i += 2
            if (i < header.length && header[i] == '"') {
                val close = header.indexOf('"', i + 1)
                if (close < 0) break
                i = close + 1
            } else {
                while (i < header.length && header[i] != ',') i++
            }
            out += header.substring(start, i).trim()
        }
        return out
    }

    private fun opaque(tag: String) = tag.removePrefix("W/")

    /** If-Match：强比较；"*" 表示资源存在即通过 */
    fun ifMatch(header: String, current: String): Boolean {
        if (header.trim() == "*") return true
        if (current.startsWith("W/")) return false
        return parseList(header).any { !it.startsWith("W/") && it == current }
    }

    /** If-None-Match：弱比较；命中时 GET/HEAD 回 304 */
    fun ifNoneMatch(header: String, current: String): Boolean {
        if (header.trim() == "*") return true
        val cur = opaque(current)
        return parseList(header).any { opaque(it) == cur }
    }

    /** If-Range：ETag 形式需强匹配；日期形式需与 Last-Modified 精确一致 */
    fun ifRange(header: String, current: String, lastModifiedMillis: Long?): Boolean {
        val v = header.trim()
        if (v.startsWith("\"")) return !current.startsWith("W/") && v == current
        if (v.startsWith("W/")) return false
        val date = HttpDates.parse(v) ?: return false
        return lastModifiedMillis != null && date / 1000 == lastModifiedMillis / 1000
    }
}
