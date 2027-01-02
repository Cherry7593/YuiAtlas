package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.model.BakedResources
import org.tsl.yuiatlas.core.model.BakedResourcesJson
import org.tsl.yuiatlas.core.model.ResourceSources
import org.tsl.yuiatlas.core.model.VanillaResourceBaker
import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import org.tsl.yuiatlas.core.overview.OverviewColors

/**
 * 烘焙产物：原始 JSON、gzip 压缩副本，以及 JSON 内容的 SHA-256（十六进制，可作 ETag）。
 * [atlases] 为 JSON `atlases[i]` 对应的图集 PNG；JSON 内含各图集哈希，故 [hash] 也覆盖图集内容。
 * [overview] 为同一次烘焙导出的 2D 俯视颜色表（随 [hash] 换版）；读到缺颜色表的旧缓存时为 null，直到重新烘焙。
 */
class BakedAsset(
    val json: ByteArray, val gzip: ByteArray, val hash: String, val atlases: List<ByteArray> = emptyList(),
    val overview: OverviewColors? = null,
)

/**
 * 管理烘焙资源（方块模型、贴图）的生成与缓存。
 *
 * - 资源叠加顺序：原版 jar，然后 [packs]，然后 `data/resourcepacks` 中的 ZIP（按文件名字母序，后者覆盖前者）。
 * - [refresh] 同步执行（含磁盘 IO 与烘焙），调用者须在后台线程调用。
 * - 状态集合只增不减：每次 [refresh] 与此前见过的状态取并集，保证产物稳定。
 * - 输入（状态集合、原版 jar、资源包的名称/大小/修改时间）未变化时不会重新烘焙。
 * - 原版 jar 缺失或烘焙失败时降级：保留旧产物，若无旧产物则输出不含模型的空产物。
 * - 缓存写入 `data/cache/baked-resources.json`、`.json.gz`、`baked-resources.atlas-<i>.png` 与 `.meta.json`
 *   （元数据含指纹、状态集合、包名及各文件的 SHA-256/大小，最后写入）；
 *   加载时重新校验磁盘文件哈希，任一不符（截断、损坏、半更新）即丢弃并重新烘焙。
 * - 旧版（version 1，无图集）缓存校验通过后先照常提供，但首次 [refresh] 必定重新烘焙以生成图集。
 * - 日志与 [packNames] 只含文件名，不暴露服务器绝对路径。
 * - 代际安全：同一宿主任一时刻只有最新构造的管理器（新一代）拥有写权；构造时在目录写锁内认领，
 *   旧写者正在写盘时新管理器等它写完再读缓存。[close]、[cancelled] 或被新管理器取代后，[refresh] 在各阶段检查点放弃，
 *   既不发布到 [current] 也不写盘，绝不覆盖新一代的缓存。
 */
class BakedResourceManager(
    private val data: Path,
    private val vanilla: Path?,
    private val packs: List<Path>,
    private val warn: (String) -> Unit,
    /** 代际取消：返回 `true` 后不再发布或写入任何产物（不在构造期间调用） */
    private val cacheDir: CacheDir,
    private val cancelled: () -> Boolean,
) {
    constructor(data: Path, vanilla: Path?, packs: List<Path>, warn: (String) -> Unit) :
        this(data, vanilla, packs, warn, CacheDir(), { false })

    /** 串行化 [refresh]；[close] 用它有限等待在飞的烘焙退出 */
    private val lock = ReentrantLock()
    private val dir: Path = data.resolve("cache")
    /** 本管理器认领到的写权纪元；与 [CacheDir.owner] 不等即已被新一代取代 */
    private val epoch: Long

    @Volatile
    private var closed = false
    private val warned = HashSet<String>()
    private val knownStates = java.util.TreeSet<String>()
    private var fingerprint: String? = null

    @Volatile
    private var asset: BakedAsset

    @Volatile
    var packNames: List<String> = emptyList()
        private set

    init {
        // 认领与读取都在目录写锁内：旧写者写到一半时不会读到半成品，认领之后旧写者再也写不进来
        val (claimed, loaded) = cacheDir.claim { runCatching { loadPersisted() }.getOrNull() }
        epoch = claimed
        if (loaded != null) {
            asset = loaded.asset
            fingerprint = loaded.fingerprint
            packNames = loaded.packs
            knownStates += loaded.states
        } else {
            asset = encode(BakedResources(emptyMap(), emptyMap(), emptyList()))
        }
    }

    fun current(): BakedAsset = asset

    /** 已关闭、已取消，或缓存目录已被更新的管理器认领 */
    private fun stale(): Boolean = closed || cacheDir.owner != epoch || cancelled()

    /**
     * 停用：此后 [refresh] 不再发布或写盘；最多等待 [awaitMillis] 让在飞的 [refresh] 退出。
     * 返回 `false` 表示仍有烘焙在跑（它已被取消，结果会被丢弃）。幂等。
     */
    fun close(awaitMillis: Long = 10_000): Boolean {
        closed = true
        // A disk commit already in progress must finish even on plugin/classloader replacement.
        cacheDir.write.withLock { /* barrier */ }
        return try {
            if (lock.tryLock(awaitMillis, TimeUnit.MILLISECONDS)) {
                lock.unlock()
                true
            } else false
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    /** 同步重新烘焙（必要时）。[states] 为需要烘焙的方块状态字符串。 */
    fun refresh(states: Set<String>) {
        lock.withLock {
            if (stale()) return
            knownStates += states
            val resolved = resolvePacks()
            val vanillaPresent = vanilla != null && Files.exists(vanilla)
            if (!vanillaPresent) {
                warnOnce("vanilla-missing", "未找到原版资源 jar，方块将以降级模式输出")
            }
            val fp = computeFingerprint(vanillaPresent, resolved)
            if (fp == fingerprint) return

            val usable = ArrayList<Path>()
            if (vanillaPresent) {
                for (p in resolved) {
                    if (stale()) return
                    val ok = try {
                        ResourceSources.open(p).close()
                        true
                    } catch (e: Exception) {
                        warnOnce("pack-bad:${p.fileName}", "资源包 ${p.fileName} 无法读取，已跳过")
                        false
                    }
                    if (ok) usable.add(p)
                }
            }
            if (stale()) return // 烘焙前检查点
            val baked: BakedResources = if (!vanillaPresent) {
                BakedResources(emptyMap(), emptyMap(), knownStates.toList())
            } else {
                try {
                    VanillaResourceBaker.open(vanilla, usable).use { baker ->
                        baker.bakeStates(knownStates.asSequence().onEach {
                            if (stale()) throw GenerationCancelledException("resource bake cancelled")
                        }.asIterable())
                    }
                } catch (_: GenerationCancelledException) {
                    return
                } catch (e: Exception) {
                    warnOnce("bake-failed", "资源烘焙失败，保留旧产物: ${e.javaClass.simpleName}")
                    return
                }
            }
            if (stale()) return // 烘焙耗时长：完成后再查一次
            val next = encode(baked)
            commit(next, fp, usable.map { it.fileName.toString() })
        }
    }

    /**
     * 发布并写盘。整段持有目录写锁：锁内确认仍拥有写权且未取消才提交，一旦开始写盘就写完整套文件
     * （新管理器的认领会等它），所以旧一代既不会在新一代之后覆盖缓存，也不会与它交错写出半成品。
     */
    private fun commit(next: BakedAsset, fp: String, names: List<String>) {
        cacheDir.write.withLock {
            if (stale()) return
            asset = next
            packNames = names
            fingerprint = fp
            persist(next, fp, names, knownStates.toList())
        }
    }

    // ------------------------------------------------------------ packs

    private fun resolvePacks(): List<Path> {
        val out = ArrayList<Path>()
        val seen = HashSet<Path>()
        for (p in packs) {
            if (!Files.exists(p)) {
                warnOnce("pack-missing:${p.fileName}", "资源包 ${p.fileName} 不存在，已跳过")
                continue
            }
            if (seen.add(p.toAbsolutePath().normalize())) out.add(p)
        }
        val auto = data.resolve("resourcepacks")
        if (Files.isDirectory(auto)) {
            val zips = try {
                Files.list(auto).use { s ->
                    s.filter { Files.isRegularFile(it) && it.fileName.toString().lowercase().endsWith(".zip") }.toList()
                }
            } catch (e: Exception) {
                warnOnce("pack-dir", "无法列出 resourcepacks 目录")
                emptyList()
            }
            zips.sortedWith(compareBy<Path>({ it.fileName.toString().lowercase() }, { it.fileName.toString() }))
                .forEach { if (seen.add(it.toAbsolutePath().normalize())) out.add(it) }
        }
        return out
    }

    private fun computeFingerprint(vanillaPresent: Boolean, resolved: List<Path>): String {
        val sb = StringBuilder()
        sb.append("v1\n")
        sb.append(if (vanillaPresent) describe(vanilla!!) else "no-vanilla").append('\n')
        for (p in resolved) sb.append(describe(p)).append('\n')
        sb.append('#')
        for (s in knownStates) sb.append(s).append('\n')
        return sha256(sb.toString().toByteArray(StandardCharsets.UTF_8))
    }

    private fun describe(p: Path): String = try {
        if (Files.isDirectory(p)) {
            var latest = 0L
            var count = 0L
            Files.walk(p).use { s ->
                s.filter { Files.isRegularFile(it) }.forEach {
                    count++
                    latest = maxOf(latest, Files.getLastModifiedTime(it).toMillis())
                }
            }
            "${p.fileName}|dir|$count|$latest"
        } else {
            "${p.fileName}|${Files.size(p)}|${Files.getLastModifiedTime(p).toMillis()}"
        }
    } catch (e: Exception) {
        "${p.fileName}|unreadable"
    }

    // ------------------------------------------------------------ encode / persist

    private fun encode(res: BakedResources): BakedAsset {
        val enc = BakedResourcesJson.encode(res)
        val json = enc.json.toString().toByteArray(StandardCharsets.UTF_8)
        val bos = ByteArrayOutputStream()
        object : GZIPOutputStream(bos) { init { def.setLevel(9) } }.use { it.write(json) }
        return BakedAsset(json, bos.toByteArray(), sha256(json), enc.atlases, OverviewColors.from(res))
    }

    private fun persist(a: BakedAsset, fp: String, names: List<String>, states: List<String>) {
        try {
            Files.createDirectories(dir)
            a.atlases.forEachIndexed { i, png -> atomicWrite(dir.resolve(atlasName(i)), png) }
            atomicWrite(dir.resolve(JSON_NAME), a.json)
            atomicWrite(dir.resolve(GZ_NAME), a.gzip)
            a.overview?.let { atomicWrite(dir.resolve(COLORS_NAME), (a.hash + "\n" + it.toJson()).toByteArray(StandardCharsets.UTF_8)) }
            val meta = JsonObject().apply {
                addProperty("version", VERSION)
                addProperty("fingerprint", fp)
                addProperty("jsonSha256", a.hash)
                addProperty("jsonSize", a.json.size)
                addProperty("gzipSha256", sha256(a.gzip))
                addProperty("gzipSize", a.gzip.size)
                add("packs", com.google.gson.JsonArray().also { arr -> names.forEach { arr.add(it) } })
                add("states", com.google.gson.JsonArray().also { arr -> states.forEach { arr.add(it) } })
            }
            // 元数据最后写入：它是缓存有效的唯一凭证
            atomicWrite(dir.resolve(META_NAME), GSON.toJson(meta).toByteArray(StandardCharsets.UTF_8))
            // 清理上次烘焙多出的图集页
            var i = a.atlases.size
            while (Files.deleteIfExists(dir.resolve(atlasName(i)))) i++
        } catch (e: Exception) {
            warnOnce("persist", "烘焙产物写入磁盘失败，仅保留在内存: ${e.javaClass.simpleName}")
        }
    }

    /** [fingerprint] 为 null 表示旧版缓存：可先提供，但下次 [refresh] 必须重新烘焙。 */
    private class Persisted(val asset: BakedAsset, val fingerprint: String?, val packs: List<String>, val states: List<String>)

    private fun loadPersisted(): Persisted? {
        val jsonFile = dir.resolve(JSON_NAME)
        val gzFile = dir.resolve(GZ_NAME)
        val metaFile = dir.resolve(META_NAME)
        if (!Files.isRegularFile(jsonFile) || !Files.isRegularFile(gzFile) || !Files.isRegularFile(metaFile)) return null
        val meta = JsonParser.parseString(String(Files.readAllBytes(metaFile), StandardCharsets.UTF_8)).asJsonObject
        val version = meta.get("version").asInt
        if (version != 1 && version != VERSION) return null
        val fp = meta.get("fingerprint").asString.takeIf { it.isNotEmpty() } ?: return null
        val json = Files.readAllBytes(jsonFile)
        val gzip = Files.readAllBytes(gzFile)
        if (json.size != meta.get("jsonSize").asInt || gzip.size != meta.get("gzipSize").asInt) return null
        val jsonHash = sha256(json)
        if (jsonHash != meta.get("jsonSha256").asString || sha256(gzip) != meta.get("gzipSha256").asString) return null
        // gzip 必须能解出与 JSON 完全一致的内容
        if (!GZIPInputStream(gzip.inputStream()).use { it.readBytes() }.contentEquals(json)) return null
        val pages = if (version == 1) null else JsonParser.parseString(String(json, StandardCharsets.UTF_8)).asJsonObject.getAsJsonArray("atlases")
        val atlases = pages?.mapIndexed { i, e ->
            val png = Files.readAllBytes(dir.resolve(atlasName(i)))
            if (sha256(png) != e.asJsonObject.get("sha256").asString) return null
            png
        }.orEmpty()
        val packs = meta.getAsJsonArray("packs").map { it.asString }
        val states = meta.getAsJsonArray("states").map { it.asString }
        // 颜色表缺失或不属于这份 JSON（升级前的缓存）：照常提供资源，但下次 refresh 必须重新烘焙
        val colors = runCatching {
            val text = String(Files.readAllBytes(dir.resolve(COLORS_NAME)), StandardCharsets.UTF_8)
            val nl = text.indexOf('\n')
            if (nl > 0 && text.substring(0, nl) == jsonHash) OverviewColors.parse(text.substring(nl + 1)) else null
        }.getOrNull()
        return Persisted(BakedAsset(json, gzip, jsonHash, atlases, colors), fp.takeIf { version == VERSION && colors != null }, packs, states)
    }

    private fun warnOnce(key: String, message: String) {
        if (warned.add(key)) warn(message)
    }

    /** 宿主在历次重载间共享的写锁与写权纪元，不维护进程级目录表。 */
    class CacheDir {
        internal val write = ReentrantLock()

        @Volatile
        internal var owner = 0L
            private set

        /** 在写锁内认领新纪元并执行 [load]；先等正在写盘的旧写者退出 */
        internal fun <R> claim(load: () -> R): Pair<Long, R> = write.withLock {
            owner++
            owner to load()
        }
    }

    private companion object {
        const val JSON_NAME = "baked-resources.json"
        const val GZ_NAME = "baked-resources.json.gz"
        const val META_NAME = "baked-resources.meta.json"
        const val COLORS_NAME = "baked-resources.overview-colors.json"
        /** 2：新增图集页（`atlases`）；1：仅 `pngs` 的旧格式。 */
        const val VERSION = 2
        val GSON = GsonBuilder().disableHtmlEscaping().create()

        fun atlasName(i: Int) = "baked-resources.atlas-$i.png"

        fun sha256(bytes: ByteArray): String = java.util.HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))
    }
}

/** 先写同目录唯一临时文件并刷盘，再原子替换；失败或 [publish] 在替换前返回 `false` 时清理临时文件，目标不变。 */
internal fun atomicWrite(target: Path, bytes: ByteArray, publish: () -> Boolean = { true }) {
    val dir = target.toAbsolutePath().parent
    val tmp = Files.createTempFile(dir, target.fileName.toString(), ".tmp")
    try {
        java.nio.channels.FileChannel.open(tmp, java.nio.file.StandardOpenOption.WRITE).use { ch ->
            val buf = java.nio.ByteBuffer.wrap(bytes)
            while (buf.hasRemaining()) ch.write(buf)
            ch.force(true)
        }
        if (publish()) Files.move(tmp, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } finally {
        Files.deleteIfExists(tmp)
    }
}
