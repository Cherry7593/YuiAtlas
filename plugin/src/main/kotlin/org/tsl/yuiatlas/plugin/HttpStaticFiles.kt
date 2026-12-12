package org.tsl.yuiatlas.plugin

import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardOpenOption
import java.util.concurrent.atomic.AtomicLong

/**
 * 静态资源：仅暴露 `GET /`（web/index.html）与 `GET /assets/{name}`（web/assets/…），其余路径一律 NotFound。
 * 默认取 Jar classpath 的 `web/`；配置了 [overrideRoot] 时按文件优先取覆盖目录，缺失再回退 classpath。
 * 防穿越：路径段逐段校验，拒绝 `.`/`..`、点开头隐藏文件、`/`、`\\`、`:`、NUL 与控制字符、空段；
 * 覆盖目录文件取真实路径（跟随符号链接）后必须仍位于根目录真实路径之下且为普通文件。
 *
 * 校验器：内置资源用内容摘要强 ETag；覆盖目录文件不提供校验器（mtime+长度无法保证字节相同），
 * 由调用方按 `no-store` 经 [Content.openChannel] 打开的句柄流式输出。
 *
 * 缓存：只缓存 Jar（classpath）内置资源，且仅限本实例（随服务器实例创建与 [close]），绝不使用全局/静态缓存；
 * 插件热重载换了新类加载器就是新实例。每条保存原文、可选 gzip 副本与各自独立的强 ETag，
 * 按估算字节 ≤ [cacheBudget]、条目 ≤ [cacheEntries] LRU 淘汰；单项超预算只读不缓存。未找到的路径不缓存。
 * 覆盖目录文件永不进缓存，每次请求都重新解析并读取（热改立即生效）。
 */
internal class HttpStaticFiles(
    overrideRoot: Path?,
    private val loader: ClassLoader = HttpStaticFiles::class.java.classLoader,
    cacheBudget: Long = DEFAULT_CACHE_BUDGET,
    cacheEntries: Int = DEFAULT_CACHE_ENTRIES,
) : AutoCloseable {
    private val root: Path? = overrideRoot?.toAbsolutePath()?.normalize()
    private val cache = HttpCache(cacheBudget, cacheEntries)
    private val loads = AtomicLong()

    /** 从 classpath 实际读取内置资源的次数（测试与诊断：缓存命中与 304 不应增加） */
    val classpathLoads: Long get() = loads.get()

    /** 当前缓存的内置资源条目数与估算字节 */
    val cachedEntries: Int get() = cache.size
    val cachedBytes: Long get() = cache.weight

    /**
     * 一份内置资源的不可变表示：原文 [bytes] 与强 ETag [etag]；可压缩类型且 gzip 确实更小时
     * 另有 [gzip] 副本与独立强 ETag [gzipEtag]（不同字节不共用校验器）。
     */
    class Asset(val bytes: ByteArray, val gzip: ByteArray?) {
        private val digest = HttpEncoding.digestTag(bytes)
        val etag: String = "\"" + digest + "\""
        val gzipEtag: String? = gzip?.let { "\"" + HttpEncoding.digestTag(it) + "\"" }
        val weight: Long get() = bytes.size.toLong() + (gzip?.size ?: 0) + 256L
    }

    /**
     * 已解析的静态内容：[name] 用于推断 Content-Type。
     * 内置资源 [asset] 非空（[bytes]/[etag] 为其原文与强 ETag）；覆盖文件 [path] 非空且 [etag] 为 null。
     */
    class Content(val name: String, val asset: Asset?, val path: Path?) {
        val bytes: ByteArray? get() = asset?.bytes
        val etag: String? get() = asset?.etag

        /** 以只读且不跟随末级符号链接的方式打开覆盖文件；调用方负责关闭 */
        fun openChannel(): FileChannel =
            FileChannel.open(checkNotNull(path) { "not an override file" }, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)
    }

    /** 解析路径段；不在 `/`、`/assets/{name}` 白名单内或文件不存在时返回 null */
    fun resolve(segments: List<String>): Content? {
        val rel: List<String> = when {
            segments == listOf("") -> listOf("index.html")
            segments.size >= 2 && segments[0] == "assets" -> segments
            else -> return null
        }
        if (!rel.all(::safeSegment)) return null
        if (rel.size == 1 || rel.last().indexOf('.') < 0) {
            if (rel != listOf("index.html")) return null
        }
        fromOverride(rel)?.let { return Content(rel.last(), null, it) }
        return classpathAsset(rel)?.let { Content(rel.last(), it, null) }
    }

    /** 释放缓存并进入终态：之后仍可解析，但不再缓存（含关闭时正在读取的资源） */
    override fun close() = cache.clear()

    private class Missing : RuntimeException(null, null, false, false)

    /** 实例级缓存命中时不碰 classpath；未命中按路径单飞读取一次（并发未命中只读一遍） */
    private fun classpathAsset(rel: List<String>): Asset? {
        val key = rel.joinToString("/")
        return try {
            cache.getOrBuild(key, JAR_TAG, Asset::weight) {
                val bytes = fromClasspath(rel) ?: throw Missing()
                Asset(bytes, gzipCopy(rel.last(), bytes))
            }
        } catch (_: Missing) {
            null
        }
    }

    private fun fromOverride(rel: List<String>): Path? {
        val base = root ?: return null
        return try {
            val rootReal = base.toRealPath()
            var candidate = rootReal
            for (seg in rel) candidate = candidate.resolve(seg)
            val real = candidate.toRealPath()
            if (real.startsWith(rootReal) && Files.isRegularFile(real) && Files.isReadable(real)) real else null
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        } catch (_: java.nio.file.InvalidPathException) {
            null
        }
    }

    private fun fromClasspath(rel: List<String>): ByteArray? {
        val name = "web/" + rel.joinToString("/")
        return try {
            val url = loader.getResource(name) ?: return null
            if (url.protocol == "file" && Files.isDirectory(Path.of(url.toURI()))) return null
            // A hot-reloaded jar must not stay open in the JVM-wide JarFileFactory cache.
            val conn = url.openConnection()
            conn.useCaches = false
            loads.incrementAndGet()
            conn.getInputStream().use { it.readAllBytes() }
        } catch (_: IOException) {
            null
        } catch (_: java.net.URISyntaxException) {
            null
        }
    }

    private fun safeSegment(seg: String): Boolean =
        seg.isNotEmpty() && seg.length <= 255 && !seg.startsWith(".") &&
            seg.none { it == '/' || it == '\\' || it == ':' || it == '\u0000' || Character.isISOControl(it) }

    companion object {
        /** 内置资源缓存默认估算上限（原文 + gzip）与条目上限 */
        const val DEFAULT_CACHE_BUDGET = 16L * 1024 * 1024
        const val DEFAULT_CACHE_ENTRIES = 256
        /** 小于该字节数的资源不值得压缩 */
        const val MIN_GZIP_BYTES = 256
        private const val JAR_TAG = "jar"
        private val COMPRESSIBLE = setOf("html", "htm", "js", "mjs", "css", "json", "map", "txt", "svg", "wasm", "wgsl", "glsl")

        /** 可压缩类型且足够大时生成 gzip 副本；压后不更小则不提供 */
        internal fun gzipCopy(fileName: String, bytes: ByteArray): ByteArray? {
            if (bytes.size < MIN_GZIP_BYTES) return null
            val dot = fileName.lastIndexOf('.')
            if (dot < 0 || fileName.substring(dot + 1).lowercase() !in COMPRESSIBLE) return null
            return HttpEncoding.gzip(bytes).takeIf { it.size < bytes.size }
        }

        private val TYPES = mapOf(
            "html" to "text/html; charset=utf-8",
            "htm" to "text/html; charset=utf-8",
            "js" to "text/javascript; charset=utf-8",
            "mjs" to "text/javascript; charset=utf-8",
            "css" to "text/css; charset=utf-8",
            "json" to "application/json; charset=utf-8",
            "map" to "application/json; charset=utf-8",
            "txt" to "text/plain; charset=utf-8",
            "wasm" to "application/wasm",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "gif" to "image/gif",
            "webp" to "image/webp",
            "avif" to "image/avif",
            "svg" to "image/svg+xml",
            "ico" to "image/x-icon",
            "woff" to "font/woff",
            "woff2" to "font/woff2",
            "ttf" to "font/ttf",
            "wgsl" to "text/plain; charset=utf-8",
            "glsl" to "text/plain; charset=utf-8",
            "bin" to "application/octet-stream",
            "vmap" to "application/octet-stream",
        )

        // Bundled Vite assets use the default 8-character base64url content hash.
        private val HASHED = Regex("""[\w.]+-[\w-]{8}\.(?:js|css)""")
        fun isHashedAsset(fileName: String): Boolean = HASHED.matches(fileName)

        fun contentType(fileName: String): String {
            val dot = fileName.lastIndexOf('.')
            return if (dot < 0) "application/octet-stream" else TYPES[fileName.substring(dot + 1).lowercase()] ?: "application/octet-stream"
        }
    }
}
