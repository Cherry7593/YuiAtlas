package org.tsl.yuiatlas.plugin

import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertFailsWith
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** onDisable ordering rules: every teardown step runs, failures are kept, late enable callbacks are fenced. */
class PluginShutdownTest {
    @Test
    fun `hot unload timeout never releases the real writer barrier or repeats teardown`() {
        val release = CountDownLatch(1)
        val runs = AtomicInteger()
        val drain = HotUnloadDrain(50) {
            runs.incrementAndGet()
            release.await(5, TimeUnit.SECONDS)
        }
        val bounded = drain.prepare()
        val disable = thread { drain.finish() }
        try {
            assertSame(bounded, drain.prepare())
            assertTrue(assertFailsWith<ExecutionException> { bounded.get(2, TimeUnit.SECONDS) }.cause is TimeoutException)
            assertTrue(disable.isAlive)
        } finally {
            release.countDown()
            disable.join(5_000)
        }
        assertFalse(disable.isAlive)
        drain.finish()
        assertEquals(1, runs.get())
    }

    @Test
    fun `every step runs in order even when earlier ones fail`() {
        val ran = ArrayList<String>()
        val first = IllegalStateException("unregister")
        val second = RuntimeException("live")
        val third = LinkageError("host")
        val reported = ArrayList<String>()
        val failure = ShutdownSteps.run(
            listOf(
                ShutdownSteps.Step("mark") { ran += "mark" },
                ShutdownSteps.Step("unregister") { ran += "unregister"; throw first },
                ShutdownSteps.Step("api") { ran += "api" },
                ShutdownSteps.Step("live") { ran += "live"; throw second },
                ShutdownSteps.Step("host") { ran += "host"; throw third },
                ShutdownSteps.Step("tasks") { ran += "tasks" },
                ShutdownSteps.Step("listeners") { ran += "listeners" },
            ),
        ) { name, _ -> reported += name }

        assertEquals(listOf("mark", "unregister", "api", "live", "host", "tasks", "listeners"), ran)
        assertSame(first, failure, "the first failure is the primary one")
        assertContentEquals(arrayOf<Throwable>(second, third), failure!!.suppressed)
        assertEquals(listOf("unregister", "live", "host"), reported)
    }

    @Test
    fun `no failure returns null and a throwing reporter does not stop the teardown`() {
        assertNull(ShutdownSteps.run(listOf(ShutdownSteps.Step("ok") {})))
        val ran = ArrayList<String>()
        val boom = IllegalStateException("x")
        val failure = ShutdownSteps.run(
            listOf(
                ShutdownSteps.Step("a") { throw boom },
                ShutdownSteps.Step("b") { ran += "b" },
            ),
        ) { _, _ -> error("logger broken") }
        assertSame(boom, failure)
        assertEquals(listOf("b"), ran)
    }

    @Test
    fun `the same throwable twice is not suppressed into itself`() {
        val boom = IllegalStateException("x")
        val failure = ShutdownSteps.run(
            listOf(ShutdownSteps.Step("a") { throw boom }, ShutdownSteps.Step("b") { throw boom }),
        )
        assertSame(boom, failure)
        assertEquals(0, failure!!.suppressed.size)
    }

    @Test
    fun `gate runs nothing after close and close waits for a running action`() {
        val gate = EnableGate()
        val epoch = gate.open()
        assertTrue(gate.isOpen(epoch))

        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val events = java.util.Collections.synchronizedList(ArrayList<String>())
        val registrar = thread {
            gate.runIfOpen(epoch) {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
                events += "registered"
            }
        }
        assertTrue(entered.await(5, TimeUnit.SECONDS))
        val closer = thread {
            gate.close()
            events += "closed" // onDisable's unregisterAll runs after this point
        }
        Thread.sleep(50)
        assertEquals(emptyList(), events.toList(), "close must wait for the running registration")
        release.countDown()
        registrar.join(5_000)
        closer.join(5_000)
        assertEquals(listOf("registered", "closed"), events.toList())

        assertFalse(gate.isOpen(epoch))
        assertFalse(gate.runIfOpen(epoch) { events += "late" })
        assertEquals(listOf("registered", "closed"), events.toList())
    }

    @Test
    fun `callbacks of an earlier enable never run after a re-enable`() {
        val gate = EnableGate()
        val old = gate.open()
        gate.close()
        val current = gate.open()
        assertFalse(gate.isOpen(old))
        assertFalse(gate.runIfOpen(old) { error("stale callback ran") })
        assertTrue(gate.runIfOpen(current) {})
    }
}
