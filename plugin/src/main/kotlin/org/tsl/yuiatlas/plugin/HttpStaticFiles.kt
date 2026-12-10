package org.tsl.yuiatlas.plugin

import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardOpenOption

/**
 * 静态资源：仅暴露 `GET /`（web/index.html）与 `GET /assets/{name}`（web/assets/…），其余路径一律 NotFound。
 * 默认取 Jar classpath 的 `web/`；配置了 [overrideRoot] 时按文件优先取覆盖目录，缺失再回退 classpath。
 * 防穿越：路径段逐段校验，拒绝 `.`/`..`、点开头隐藏文件、`/`、`\\`、`:`、NUL 与控制字符、空段；
 * 覆盖目录文件取真实路径（跟随符号链接）后必须仍位于根目录真实路径之下且为普通文件。
 *
 * 校验器：内置资源用内容摘要强 ETag；覆盖目录文件不提供校验器（mtime+长度无法保证字节相同），
 * 由调用方按 `no-store` 经 [Content.openChannel] 打开的句柄流式输出。
 */
internal class HttpStaticFiles(
    overrideRoot: Path?,
    private val loader: ClassLoader = HttpStaticFiles::class.java.classLoader,
) {
    private val root: Path? = overrideRoot?.toAbsolutePath()?.normalize()

    /**
     * 已解析的静态内容：[name] 用于推断 Content-Type。
     * 内置资源 [bytes] 非空，[etag] 为其内容摘要强 ETag（含引号）；覆盖文件 [path] 非空且 [etag] 为 null。
     */
    class Content(val name: String, val bytes: ByteArray?, val path: Path?) {
        val etag: String? = bytes?.let { "\"" + HttpEncoding.digestTag(it) + "\"" }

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
        return fromClasspath(rel)?.let { Content(rel.last(), it, null) }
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
