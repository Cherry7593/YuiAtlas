package org.tsl.yuiatlas.plugin

import io.papermc.paper.threadedregions.scheduler.RegionScheduler
import io.papermc.paper.threadedregions.scheduler.ScheduledTask
import java.util.function.Consumer
import org.bukkit.Server
import org.bukkit.World
import org.bukkit.plugin.Plugin
import org.tsl.yuiatlas.core.extract.ChunkData
import java.lang.ref.WeakReference
import java.lang.reflect.Proxy
import java.util.concurrent.CompletableFuture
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
        check(name == "run" && args.size == 5)
        @Suppress("UNCHECKED_CAST")
        val callback = args[4] as Consumer<ScheduledTask>
        lateinit var task: ScheduledTask
        val queued = Runnable { callback.accept(task) }
        task = fake { method, _ ->
            if (method == "cancel") regionTasks.remove(queued)
            null
        }
        regionTasks += queued
        task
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

    @Test
    fun `unload cancels outstanding entity tasks even if it races scheduler return`() {
        val tasks = PendingFoliaTasks()
        val cancelled = AtomicInteger()
        fun handle() = fake<ScheduledTask> { method, _ ->
            if (method == "cancel") cancelled.incrementAndGet()
            null
        }
        lateinit var late: () -> Boolean
        assertTrue(tasks.schedule { done -> late = done; handle() })
        assertTrue(tasks.schedule { done -> check(done()); handle() })
        assertTrue(!tasks.schedule { tasks.close(); handle() })
        tasks.close()
        assertEquals(2, cancelled.get())
        assertTrue(!late())
        assertTrue(!tasks.schedule { error("submitted after unload") })
    }

    private fun runRegionTasks(threadName: String = "Region Thread") {
        thread(name = threadName) { while (true) (regionTasks.poll() ?: break).run() }.join(5_000)
    }

    @Test
    fun `uniform light stays recorded and mixed pairs preserve the prefix and nibble order`() {
        for (value in 0..15) {
            val light = SnapshotConverter.light(-64) { _, _, _ -> value }
            assertTrue(light.isConstant)
            assertEquals(value, light[4095])
        }
        for (firstChange in listOf(0, 1, 2047, 4094, 4095)) {
            val light = SnapshotConverter.light(-64) { x, y, z ->
                val index = ((y + 64) * 16 + z) * 16 + x
                if (index == firstChange) 2 else 13
            }
            for (i in 0 until 4096) assertEquals(if (i == firstChange) 2 else 13, light[i])
        }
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
        val late = regionTasks.single()
        adapter.close()
        val e = assertFailsWith<CompletionException> { future.join() }
        assertIs<CaptureClosedException>(e.cause)

        assertTrue(regionTasks.isEmpty())
        late.run() // cancellation raced a task already dequeued
        assertEquals(0, chunkReads.get(), "no snapshot after close")
        assertIs<CaptureClosedException>(assertFailsWith<CompletionException> { future.join() }.cause)
    }

    @Test
    fun `close releases the snapshot timeout so a closed adapter is collectable`() {
        // Long timeout: before the fix the common-pool delay scheduler kept the uncompleted snapshot (and
        // through its callback the adapter, i.e. the plugin class loader) reachable for this long.
        val (adapterRef, future) = captureThenClose()
        assertTrue(regionTasks.isEmpty(), "stalled region still holds the plugin callback")
        assertIs<CaptureClosedException>(assertFailsWith<CompletionException> { future.join() }.cause)
        assertTrue(awaitCollected(adapterRef), "closed adapter is still strongly reachable")
    }

    /** Separate frame so no local in the test method keeps the adapter alive. */
    private fun captureThenClose(): Pair<WeakReference<ChunkSnapshotAdapter>, CompletableFuture<ChunkData?>> {
        val adapter = ChunkSnapshotAdapter(plugin, 1, resolveWorld = { world }, timeoutSeconds = 600)
        val future = adapter.capture("overworld", 0, 0)
        adapter.close()
        return WeakReference(adapter) to future
    }

    private fun awaitCollected(ref: WeakReference<*>): Boolean {
        val deadline = System.nanoTime() + 10_000_000_000L
        while (System.nanoTime() < deadline) {
            System.gc()
            if (ref.refersTo(null)) return true
            Thread.sleep(20)
        }
        return false
    }

    @Test
    fun `scheduler rejection is a failed capture not an unloaded chunk`() {
        val bad = fake<Plugin> { name, _ -> if (name == "isEnabled") true else error("scheduler unavailable") }
        ChunkSnapshotAdapter(bad, 1, { world }).use { a ->
            val failure = assertFailsWith<CompletionException> { a.capture("world", 0, 0).join() }
            assertEquals("scheduler unavailable", failure.cause?.message)
        }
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
