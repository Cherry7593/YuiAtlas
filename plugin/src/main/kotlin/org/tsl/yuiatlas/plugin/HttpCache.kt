package org.tsl.yuiatlas.plugin

import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.ConcurrentHashMap

/**
 * HTTP 派生表示（列式目录、LOD0 坐标、gzip 副本、小聚合）的进程内缓存；值都是构建后不再修改的普通对象/数组。
 *
 * - 每个槽只留一份，以快照 ETag 钉版本：ETag 不同即未命中，新值整份替换旧值。
 * - 条目数 ≤ [maxEntries]、估算权重（≈堆字节）之和 ≤ [budget]，超出按 LRU 淘汰；单项超过预算的只构建、不缓存。
 * - 同槽同 ETag 并发未命中时单飞：只有一个线程构建，其余等它的结果；异常原样抛给所有等待者，失败不缓存。
 *   同一线程构建中又请求同一键（重入）时直接再构建一次，不等自己。
 * - [clear] 是终态：清空并永久关闭，之后（含 clear 前已开始、之后才完成的 inflight 构建）一律不再回填，
 *   [getOrBuild] 只构建并返回、不缓存，防止服务器关闭后残留占用堆。
 */
internal class HttpCache(private val budget: Long, private val maxEntries: Int = 64) {
    private class Entry(val etag: String, val value: Any, val weight: Long)
    private class Flight(val owner: Thread) {
        val result = CompletableFuture<Any>()
    }

    private val lru = LinkedHashMap<String, Entry>(16, 0.75f, true)
    private var total = 0L
    private val inflight = ConcurrentHashMap<String, Flight>()

    @Volatile
    private var closed = false

    /** 是否已被 [clear] 关闭 */
    val isClosed: Boolean get() = closed

    /** 当前缓存的估算权重 */
    val weight: Long
        @Synchronized get() = total

    /** 当前缓存条目数 */
    val size: Int
        @Synchronized get() = lru.size

    @Suppress("UNCHECKED_CAST")
    @Synchronized
    fun <V : Any> get(slot: String, etag: String): V? = lru[slot]?.takeIf { it.etag == etag }?.value as V?

    /** 放入并替换该槽旧值；随后按 LRU 淘汰到条目数与预算之内 */
    @Synchronized
    fun put(slot: String, etag: String, value: Any, weight: Long) {
        if (closed) return
        lru.remove(slot)?.let { total -= it.weight }
        if (weight > budget || maxEntries <= 0) return
        lru[slot] = Entry(etag, value, weight)
        total += weight
        val it = lru.values.iterator()
        while (total > budget || lru.size > maxEntries) {
            total -= it.next().weight
            it.remove()
        }
    }

    @Suppress("UNCHECKED_CAST")
    fun <V : Any> getOrBuild(slot: String, etag: String, weigh: (V) -> Long, build: () -> V): V {
        if (closed) return build()
        get<V>(slot, etag)?.let { return it }
        val key = slot + '\u0001' + etag
        val mine = Flight(Thread.currentThread())
        val running = inflight.putIfAbsent(key, mine)
        if (running != null) {
            if (running.owner === mine.owner) return build()
            return try {
                running.result.join() as V
            } catch (e: CompletionException) {
                throw e.cause ?: e
            }
        }
        try {
            // 双重检查：未命中与抢到单飞之间，上一位构建者可能已写入并移除了它的 Flight
            get<V>(slot, etag)?.let {
                mine.result.complete(it)
                return it
            }
            val v = build()
            put(slot, etag, v, weigh(v))
            mine.result.complete(v)
            return v
        } catch (t: Throwable) {
            mine.result.completeExceptionally(t)
            throw t
        } finally {
            inflight.remove(key, mine)
        }
    }

    /** 终态清空：释放全部条目并关闭缓存，此后 inflight 构建完成也不会回填 */
    @Synchronized
    fun clear() {
        closed = true
        lru.clear()
        total = 0
    }
}
