package org.tsl.yuiatlas.plugin

import io.papermc.paper.threadedregions.scheduler.RegionScheduler
import org.bukkit.Server
import org.bukkit.World
import org.bukkit.plugin.Plugin
import java.lang.reflect.Proxy
import java.util.concurrent.CompletionException
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Uses JDK proxies for the Bukkit interfaces; region tasks are queued and run by the test ("region thread"). */
class ChunkSnapshotAdapterTest {
    private val regionTasks = ConcurrentLinkedQueue<Runnable>()
    private val chunkReads = AtomicInteger()

    private val world: World = fake { name, _ ->
        when (name) {
            "isChunkLoaded" -> false
            "getChunkAt" -> { chunkReads.incrementAndGet(); null }
            "getMinHeight" -> -64
            "getMaxHeight" -> 320
            "hasSkyLight" -> true
            else -> null
        }
    }
    private val scheduler: RegionScheduler = fake { name, args ->
        if (name == "execute" && args.size == 5) regionTasks += args[4] as Runnable
        null
    }
    private val server: Server = fake { name, _ -> if (name == "getRegionScheduler") scheduler else null }
    private val plugin: Plugin = fake { name, _ ->
        when (name) {
            "isEnabled" -> true
            "getServer" -> server
            else -> null
        }
    }

    private fun adapter() = ChunkSnapshotAdapter(plugin, 1, resolveWorld = { world })

    private fun runRegionTasks(threadName: String = "Region Thread") {
        thread(name = threadName) { while (true) (regionTasks.poll() ?: break).run() }.join(5_000)
    }

    @Test
    fun `result is completed on the conversion pool, never on the region thread`() {
        val adapter = adapter()
        val completedOn = AtomicReference<String>()
        val future = adapter.capture("overworld", 3, 4)
        val observed = future.thenApply { completedOn.set(Thread.currentThread().name); it }
        runRegionTasks()
        assertNull(observed.get(5, TimeUnit.SECONDS)) // unloaded chunk -> null, caller reads the .mca
        assertTrue(completedOn.get().startsWith("YuiAtlas-Snapshot"), "completed on ${completedOn.get()}")
        adapter.close()
    }

    @Test
    fun `close fails pending captures at once and the late region task does nothing`() {
        val adapter = adapter()
        val future = adapter.capture("overworld", 0, 0)
        adapter.close()
        val e = assertFailsWith<CompletionException> { future.join() }
        assertIs<CaptureClosedException>(e.cause)

        runRegionTasks() // the region thread gets to the task only after close
        assertEquals(0, chunkReads.get(), "no snapshot after close")
        assertIs<CaptureClosedException>(assertFailsWith<CompletionException> { future.join() }.cause)
    }

    @Test
    fun `capture after close fails without scheduling region work`() {
        val adapter = adapter()
        adapter.close()
        val e = assertFailsWith<CompletionException> { adapter.capture("overworld", 0, 0).join() }
        assertIs<CaptureClosedException>(e.cause)
        assertTrue(regionTasks.isEmpty())
    }
}

private inline fun <reified T> fake(noinline answer: (String, Array<out Any?>) -> Any?): T =
    Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { proxy, method, args ->
        val a = args ?: emptyArray()
        when (method.name) {
            "hashCode" -> System.identityHashCode(proxy)
            "equals" -> proxy === a.getOrNull(0)
            "toString" -> "fake " + T::class.java.simpleName
            else -> answer(method.name, a) ?: defaultValue(method.returnType)
        }
    } as T

private fun defaultValue(type: Class<*>): Any? = when (type) {
    java.lang.Boolean.TYPE -> false
    java.lang.Integer.TYPE -> 0
    java.lang.Long.TYPE -> 0L
    java.lang.Double.TYPE -> 0.0
    java.lang.Float.TYPE -> 0f
    java.lang.Short.TYPE -> 0.toShort()
    java.lang.Byte.TYPE -> 0.toByte()
    java.lang.Character.TYPE -> 0.toChar()
    else -> null
}
