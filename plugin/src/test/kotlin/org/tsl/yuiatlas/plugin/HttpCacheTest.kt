package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class HttpCacheTest {
    @Test fun `lru evicts by budget and by entry count`() {
        val c = HttpCache(budget = 100, maxEntries = 3)
        c.put("a", "1", "A", 40)
        c.put("b", "1", "B", 40)
        assertEquals("A", c.get<String>("a", "1")) // a 变成最近使用
        c.put("c", "1", "C", 40) // 120 > 100 → 淘汰最久未用的 b
        assertNull(c.get<String>("b", "1"))
        assertEquals(80L, c.weight)
        c.put("d", "1", "D", 10)
        c.put("e", "1", "E", 10) // 4 条 > 3 → 淘汰 a
        assertNull(c.get<String>("a", "1"))
        assertEquals(listOf("C", "D", "E"), listOf("c", "d", "e").map { c.get<String>(it, "1") })
        assertEquals(3, c.size)
        assertEquals(60L, c.weight)
        c.clear()
        assertEquals(0, c.size)
        assertEquals(0L, c.weight)
    }

    @Test fun `new etag replaces the slot and oversized values are never kept`() {
        val c = HttpCache(budget = 100)
        c.put("s", "1", "old", 30)
        assertNull(c.get<String>("s", "2"), "other etag misses")
        c.put("s", "2", "new", 30)
        assertEquals(1, c.size)
        assertNull(c.get<String>("s", "1"))
        assertEquals("new", c.get<String>("s", "2"))
        c.put("s", "3", "huge", 101)
        assertEquals(0, c.size, "oversized value drops the stale one and is not cached")
        assertEquals(0L, c.weight)
        val builds = AtomicInteger()
        repeat(2) { assertEquals("huge", c.getOrBuild("s", "3", { _: String -> 101L }) { builds.incrementAndGet(); "huge" }) }
        assertEquals(2, builds.get(), "oversized results are rebuilt, not cached")
    }

    @Test fun `concurrent misses on one slot build once`() {
        val c = HttpCache(budget = 1 shl 20)
        val builds = AtomicInteger()
        val threads = 16
        val barrier = CyclicBarrier(threads)
        val pool = Executors.newFixedThreadPool(threads)
        try {
            val results = (0 until threads).map {
                pool.submit<IntArray> {
                    barrier.await()
                    c.getOrBuild("slot", "e1", { a: IntArray -> 4L * a.size }) {
                        builds.incrementAndGet()
                        Thread.sleep(100)
                        IntArray(8)
                    }
                }
            }.map { it.get(10, TimeUnit.SECONDS) }
            assertEquals(1, builds.get())
            results.forEach { assertSame(results[0], it) }
        } finally {
            pool.shutdownNow()
        }
    }

    @Test fun `build failure reaches the waiter and is not cached`() {
        val c = HttpCache(budget = 1 shl 20)
        val entered = CountDownLatch(1)
        val go = CountDownLatch(1)
        val builderError = AtomicReference<Throwable>()
        val builder = Thread {
            runCatching {
                c.getOrBuild("s", "e", { _: String -> 1L }) {
                    entered.countDown()
                    go.await()
                    throw IllegalStateException("boom")
                }
            }.onFailure(builderError::set)
        }.apply { start() }
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val waiterResult = AtomicReference<Any>()
        val waiter = Thread {
            waiterResult.set(runCatching { c.getOrBuild("s", "e", { _: String -> 1L }) { "waiter built" } }.exceptionOrNull() ?: "no error")
        }.apply { start() }
        val deadline = System.nanoTime() + 5_000_000_000
        while (waiter.state != Thread.State.WAITING && System.nanoTime() < deadline) Thread.sleep(5)
        assertEquals(Thread.State.WAITING, waiter.state, "waiter joins the running build")
        go.countDown()
        builder.join(5_000)
        waiter.join(5_000)
        assertTrue(builderError.get() is IllegalStateException)
        val seen = waiterResult.get()
        assertTrue(seen is IllegalStateException && seen.message == "boom", "waiter sees the build error: $seen")
        assertEquals(0, c.size)
        assertEquals("ok", c.getOrBuild("s", "e", { _: String -> 1L }) { "ok" }, "failure is not cached")
    }

    @Test fun `clear is terminal and an inflight build never backfills`() {
        val c = HttpCache(budget = 1 shl 20)
        c.put("warm", "e", "W", 10)
        val entered = CountDownLatch(1)
        val go = CountDownLatch(1)
        val result = AtomicReference<Any>()
        val builder = Thread {
            result.set(runCatching {
                c.getOrBuild("s", "e", { _: String -> 1L }) {
                    entered.countDown()
                    go.await()
                    "late"
                }
            }.getOrElse { it })
        }.apply { start() }
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        c.clear() // 服务器关闭：构建仍在进行
        assertTrue(c.isClosed)
        assertEquals(0, c.size)
        go.countDown()
        builder.join(5_000)
        assertEquals("late", result.get(), "the caller still gets its value")
        assertEquals(0, c.size, "inflight build completed after clear must not backfill")
        assertEquals(0L, c.weight)
        assertNull(c.get<String>("s", "e"))

        c.put("x", "e", "X", 1)
        assertEquals(0, c.size, "put after clear is ignored")
        val builds = AtomicInteger()
        repeat(3) { assertEquals("v", c.getOrBuild("y", "e", { _: String -> 1L }) { builds.incrementAndGet(); "v" }) }
        assertEquals(3, builds.get(), "closed cache builds but never caches")
        assertEquals(0, c.size)
        assertEquals(0L, c.weight)
    }

    @Test fun `reentrant build of the same key does not deadlock`() {
        val c = HttpCache(budget = 1 shl 20)
        val pool = Executors.newSingleThreadExecutor()
        try {
            val v = pool.submit<String> {
                c.getOrBuild("s", "e", { _: String -> 1L }) {
                    c.getOrBuild("s", "e", { _: String -> 1L }) { "inner" } + "-outer"
                }
            }.get(5, TimeUnit.SECONDS)
            assertEquals("inner-outer", v)
        } finally {
            pool.shutdownNow()
        }
        assertEquals("inner-outer", c.get<String>("s", "e"))
    }
}
