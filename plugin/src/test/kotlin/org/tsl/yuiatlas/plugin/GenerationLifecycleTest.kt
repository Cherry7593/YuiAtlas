package org.tsl.yuiatlas.plugin

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class GenerationLifecycleTest {
    private class Gen(val name: String) {
        @Volatile var closedWith: Boolean? = null
    }

    private val events: MutableList<String> = Collections.synchronizedList(ArrayList())

    private fun lifecycle() = GenerationLifecycle<Gen>("test-lifecycle") { gen, shuttingDown ->
        gen.closedWith = shuttingDown
        events += "close ${gen.name}"
    }

    @Test
    fun `replace closes the old generation before building the next`() {
        val lc = lifecycle()
        val a = lc.replace({ events += "build a"; Gen("a") }).get(5, TimeUnit.SECONDS)!!
        val b = lc.replace({ events += "build b"; Gen("b") }).get(5, TimeUnit.SECONDS)!!
        assertEquals(listOf("build a", "close a", "build b"), events.toList())
        assertEquals(false, a.closedWith)
        assertSame(b, lc.active)
        assertTrue(lc.shutdown(5))
        assertEquals(true, b.closedWith)
    }

    @Test
    fun `generation still being built when shutdown starts is closed, never published`() {
        val lc = lifecycle()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val built = Gen("late")
        var published = false
        val future = lc.replace({
            entered.countDown()
            release.await(5, TimeUnit.SECONDS)
            built // e.g. HTTP port already bound
        }, published = { published = true })
        assertTrue(entered.await(5, TimeUnit.SECONDS))

        var finished = false
        val stopper = thread { finished = lc.shutdown(10) }
        while (!lc.isShutdown) Thread.sleep(1)
        release.countDown()
        stopper.join(10_000)

        assertTrue(finished, "shutdown must wait for the lifecycle thread")
        assertNull(future.get(5, TimeUnit.SECONDS))
        assertFalse(published)
        assertNull(lc.active)
        assertEquals(true, built.closedWith, "unpublished instance must be closed before shutdown returns")
    }

    @Test
    fun `nothing is built or published after shutdown`() {
        val lc = lifecycle()
        assertTrue(lc.shutdown(5))
        var built = false
        assertNull(lc.replace({ built = true; Gen("x") }).get(5, TimeUnit.SECONDS))
        assertFalse(built)
        assertNull(lc.active)
        assertFailsWith<ExecutionException> { lc.withActive { it }.get(5, TimeUnit.SECONDS) }
    }

    @Test
    fun `commands are serialized with generation handover`() {
        val lc = lifecycle()
        val a = lc.replace({ Gen("a") }).get(5, TimeUnit.SECONDS)!!

        val release = CountDownLatch(1)
        // Queued before the reload: runs against `a` while `a` is still open.
        val before = lc.withActive { gen -> gen to gen?.closedWith }
        val reload = lc.replace({ release.await(5, TimeUnit.SECONDS); Gen("b") })
        // Queued during the reload: must observe the new generation, never the closed old one.
        val after = lc.withActive { it }
        release.countDown()

        val (seen, closedWhenSeen) = before.get(5, TimeUnit.SECONDS)
        assertSame(a, seen)
        assertNull(closedWhenSeen)
        val b = reload.get(5, TimeUnit.SECONDS)
        assertSame(b, after.get(5, TimeUnit.SECONDS))
        assertTrue(lc.shutdown(5))
    }

    @Test
    fun `beginShutdown cancels the build in progress and hides the active generation at once`() {
        val lc = lifecycle()
        val a = lc.replace({ Gen("a") }).get(5, TimeUnit.SECONDS)!!
        val entered = CountDownLatch(1)
        val stages = Collections.synchronizedList(ArrayList<String>())
        var published = false
        val future = lc.replace({ token ->
            stages += "config"
            entered.countDown()
            while (!token.isCancelled) Thread.sleep(1) // a long stage that polls its token
            token.check("binding HTTP")
            stages += "bound"
            Gen("late")
        }, published = { published = true })
        assertTrue(entered.await(5, TimeUnit.SECONDS))

        lc.beginShutdown()
        assertNull(lc.active, "nothing is visible once shutdown began")
        assertNull(future.get(5, TimeUnit.SECONDS), "a cancelled build completes with null, not an error")
        assertEquals(listOf("config"), stages.toList(), "no stage after the cancellation checkpoint runs")
        assertFalse(published)
        assertTrue(lc.shutdown(5))
        assertEquals(false, a.closedWith, "the retired generation was closed by the reload")
    }

    @Test
    fun `retiring a generation cancels its token and shutdown cancels the active one`() {
        val lc = lifecycle()
        var tokenA: GenerationToken? = null
        var tokenB: GenerationToken? = null
        lc.replace({ tokenA = it; Gen("a") }).get(5, TimeUnit.SECONDS)
        assertFalse(tokenA!!.isCancelled)
        lc.replace({ tokenB = it; Gen("b") }).get(5, TimeUnit.SECONDS)
        assertTrue(tokenA.isCancelled, "late work of a retired generation must see its cancellation")
        assertFalse(tokenB!!.isCancelled)
        assertTrue(lc.shutdown(5))
        assertTrue(tokenB.isCancelled)
    }

    @Test
    fun `generation built while shutdown began is closed instead of published`() {
        val lc = lifecycle()
        val built = Gen("x")
        var published = false
        val future = lc.replace({
            lc.beginShutdown() // e.g. onDisable runs while the last stage finishes without polling
            built
        }, published = { published = true })
        assertNull(future.get(5, TimeUnit.SECONDS))
        assertFalse(published)
        assertEquals(true, built.closedWith)
        assertTrue(lc.shutdown(5))
    }

    @Test
    fun `shutdown waits for an active command before closing its generation`() {
        val lc = lifecycle()
        val active = lc.replace({ Gen("writer") }).get(5, TimeUnit.SECONDS)!!
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val command = lc.withActive {
            entered.countDown()
            release.await(5, TimeUnit.SECONDS)
            it?.closedWith
        }
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val stopper = thread { lc.shutdown(5) }
        try {
            while (!lc.isShutdown) Thread.sleep(1)
            assertNull(active.closedWith)
        } finally { release.countDown() }
        assertNull(command.get(5, TimeUnit.SECONDS))
        stopper.join(5_000)
        assertEquals(true, active.closedWith)
    }

    @Test
    fun `a second reload cancels an unfinished build before it can publish`() {
        val lc = lifecycle()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val first = lc.replace({ token ->
            entered.countDown()
            release.await(5, TimeUnit.SECONDS)
            token.check("binding")
            Gen("old")
        })
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val latest = lc.replace({ Gen("new") })
        release.countDown()
        assertNull(first.get(5, TimeUnit.SECONDS))
        assertEquals("new", latest.get(5, TimeUnit.SECONDS)?.name)
        assertTrue(lc.shutdown(5))
    }

    @Test
    fun `executor timeout cannot bypass a build still writing shared files`() {
        val lc = lifecycle()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val build = lc.replace({ token ->
            entered.countDown()
            release.await(5, TimeUnit.SECONDS)
            token.check("after migration")
            Gen("late")
        })
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val stopper = thread { lc.shutdown(0) }
        try {
            while (!lc.isShutdown) Thread.sleep(1)
            stopper.join(100)
            assertTrue(stopper.isAlive)
        } finally {
            release.countDown()
        }
        stopper.join(5_000)
        assertFalse(stopper.isAlive)
        assertNull(build.get(5, TimeUnit.SECONDS))
    }

    @Test
    fun `shutdown cannot bypass a detached generation still draining a writer`() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val lc = GenerationLifecycle<Gen>("test-lifecycle") { _, _ ->
            entered.countDown()
            release.await(5, TimeUnit.SECONDS)
        }
        lc.replace({ Gen("old") }).get(5, TimeUnit.SECONDS)
        val next = lc.replace({ Gen("new") })
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val stopper = thread { lc.shutdown(0) }
        try {
            while (!lc.isShutdown) Thread.sleep(1)
            stopper.join(100)
            assertTrue(stopper.isAlive)
        } finally { release.countDown() }
        stopper.join(5_000)
        assertFalse(stopper.isAlive)
        assertNull(next.get(5, TimeUnit.SECONDS))
    }

    @Test
    fun `failed build leaves no active generation and later reload still works`() {
        val lc = lifecycle()
        lc.replace({ Gen("a") }).get(5, TimeUnit.SECONDS)
        assertFailsWith<ExecutionException> { lc.replace({ error("boom") }).get(5, TimeUnit.SECONDS) }
        assertNull(lc.active)
        val c = lc.replace({ Gen("c") }).get(5, TimeUnit.SECONDS)
        assertSame(c, lc.active)
        assertTrue(lc.shutdown(5))
    }
}
