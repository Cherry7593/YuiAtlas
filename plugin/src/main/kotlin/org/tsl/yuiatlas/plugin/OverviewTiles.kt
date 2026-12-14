package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.overview.OverviewGrid
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardMeta
import org.tsl.yuiatlas.core.vmap.WorldView
import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.HexFormat
import javax.imageio.IIOImage
import javax.imageio.ImageIO
import javax.imageio.ImageWriteParam
import javax.imageio.stream.MemoryCacheImageOutputStream

/**
 * `GET /api/v1/worlds/{world}/overview?level=&x=&z=` 的纯逻辑（见 docs/http-api-v1.md §5.8）：参数校验、
 * 瓦片所含分片、复合强 ETag 与图片编码。
 *
 * 瓦片 `(level, x, z)` 为 512×512 像素，每像素 `4 << level` 格，覆盖方块 `[x·T, (x+1)·T)`（T = `2048 << level`）。
 * level 0 是 32×32 超区块（半个分片），level ≥ 1 覆盖 `2^(level-1)` × `2^(level-1)` 个分片。
 */
object OverviewTiles {
    const val MAX_LEVEL = 7
    const val BASE_SPAN = OverviewGrid.LEVEL0_SPAN
    const val JPEG = "image/jpeg"
    const val IMAGE_VERSION = "yuiatlas-overview-v3"
    const val PNG = "image/png"
    private const val JPEG_QUALITY = 0.88f

    data class Tile(val level: Int, val x: Int, val z: Int) {
        /** 第一个所含分片坐标（level 0 为所在分片）与每边分片数 */
        val shardX: Long get() = if (level == 0) Math.floorDiv(x, 2).toLong() else x.toLong() shl (level - 1)
        val shardZ: Long get() = if (level == 0) Math.floorDiv(z, 2).toLong() else z.toLong() shl (level - 1)
        val shardsPerSide: Int get() = if (level == 0) 1 else 1 shl (level - 1)

        /** level-1 子瓦片，`[qz * 2 + qx]` */
        fun children(): List<Tile> = List(4) { q -> Tile(level - 1, 2 * x + (q and 1), 2 * z + (q shr 1)) }
        fun parent(): Tile = Tile(level + 1, Math.floorDiv(x, 2), Math.floorDiv(z, 2))
        override fun toString() = "$level/$x/$z"
    }

    /** 严格解析；`level` 0..7，`x`/`z` 为规范 i32 且瓦片的超区块范围不越出 i32；否则 null（→ 400） */
    fun parse(query: Map<String, String>): Tile? {
        val level = query["level"]?.queryInt()?.takeIf { it in 0..MAX_LEVEL } ?: return null
        val x = query["x"]?.queryInt() ?: return null
        val z = query["z"]?.queryInt() ?: return null
        val side = BASE_SPAN.toLong() shl level
        val ok = { v: Int -> v.toLong() * side >= Int.MIN_VALUE && (v.toLong() + 1) * side - 1 <= Int.MAX_VALUE }
        return Tile(level, x, z).takeIf { ok(x) && ok(z) }
    }

    /** 视图里落在瓦片内的分片，按 (x, z) 升序 */
    fun members(view: WorldView, t: Tile): List<ShardMeta> {
        val n = t.shardsPerSide
        val out = ArrayList<ShardMeta>()
        if (n.toLong() * n <= view.shards.size) {
            for (dx in 0 until n) for (dz in 0 until n) {
                val sx = t.shardX + dx; val sz = t.shardZ + dz
                if (sx in Int.MIN_VALUE..Int.MAX_VALUE && sz in Int.MIN_VALUE..Int.MAX_VALUE) view.shards[sx.toInt() to sz.toInt()]?.let(out::add)
            }
            return out
        }
        for (m in view.shards.values) if (m.x - t.shardX in 0 until n && m.z - t.shardZ in 0 until n) out += m
        out.sortWith(compareBy({ it.x }, { it.z }))
        return out
    }

    /**
     * 复合强 ETag：`"o" + SHA-256(UTF-8 文本) 前 32 个十六进制字符`，文本为
     * `yuiatlas-overview-v3:{resourcesHash}:{level}:{x}:{z}`，后接每个所含分片（(x, z) 升序）一行 `\n{sx},{sz},{分片 ETag 含引号}`。
     * 客户端据 `/meta` 的 `resourcesHash` 与 `/shards` 清单自行算出同一值放进 `v=`。
     */
    fun etag(resources: String, t: Tile, members: List<ShardMeta>): String {
        val text = StringBuilder("$IMAGE_VERSION:$resources:${t.level}:${t.x}:${t.z}")
        for (m in members) text.append('\n').append(m.x).append(',').append(m.z).append(',').append(m.etag)
        val digest = MessageDigest.getInstance("SHA-256").digest(text.toString().toByteArray(Charsets.UTF_8))
        return "\"o" + HexFormat.of().formatHex(digest, 0, 16) + "\""
    }

    /** 编码好的瓦片图片 */
    class Image(val bytes: ByteArray, val contentType: String)

    /**
     * 含非满值 alpha（无数据或方块光低于 15）→ 带 alpha 的 PNG；全不透明时 PNG 与 JPEG（q=0.88）都编一遍取较小者：
     * 建筑密集区的块状色面 PNG 更小，带山体阴影渐变的自然地形 JPEG 更小（实测 512² 瓦片 PNG 128 KB / JPEG 181 KB，
     * 合成地形反之）。浏览器按 `Content-Type` 解码，两种都行。JVM 没有可靠的 WebP 编码器，故不用 WebP。
     */
    fun encode(argb: IntArray, size: Int = OverviewGrid.PX): Image {
        val opaque = argb.all { it ushr 24 == 0xff }
        val img = BufferedImage(size, size, if (opaque) BufferedImage.TYPE_INT_RGB else BufferedImage.TYPE_INT_ARGB)
        img.setRGB(0, 0, size, size, argb, 0, size)
        // ImageIO's default stream may spool to a temp file. Keep bounded 512² encodes in memory.
        val png = ByteArrayOutputStream().also { out ->
            MemoryCacheImageOutputStream(out).use { check(ImageIO.write(img, "png", it)) { "no PNG writer" } }
        }.toByteArray()
        if (!opaque) return Image(png, PNG)
        val out = ByteArrayOutputStream()
        val writer = ImageIO.getImageWritersByFormatName("jpeg").next()
        try {
            MemoryCacheImageOutputStream(out).use { ios ->
                writer.output = ios
                val p = writer.defaultWriteParam.apply { compressionMode = ImageWriteParam.MODE_EXPLICIT; compressionQuality = JPEG_QUALITY }
                writer.write(null, IIOImage(img, null, null), p)
            }
        } finally {
            writer.dispose()
        }
        return if (out.size() < png.size) Image(out.toByteArray(), JPEG) else Image(png, PNG)
    }

    init {
        check(SHARD_SPAN == 2 * BASE_SPAN) { "a level-0 overview tile is half a shard" }
    }
}
