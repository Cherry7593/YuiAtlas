package org.tsl.yuiatlas.plugin

import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import java.lang.ref.WeakReference
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLClassLoader
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertTrue

class HotUnloadTest {
    @Test
    fun `runtime drains sockets and workers and its defining loader can be collected`(@TempDir dir: Path) {
        val loader = runGeneration(dir)
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!loader.refersTo(null) && System.nanoTime() < deadline) {
            System.gc()
            Thread.sleep(25)
        }
        assertTrue(loader.refersTo(null), "retired Atlas classes still reachable")
    }

    // A separate frame drops reflection locals. Share dependencies but not test fixture, plugin or core.
    private fun runGeneration(dir: Path): WeakReference<ClassLoader> {
        val urls = arrayOf(UnloadFixture::class.java, AtlasRuntime::class.java, Dimension::class.java)
            .map { it.protectionDomain.codeSource.location }.toTypedArray()
        val loader = object : URLClassLoader(urls, javaClass.classLoader) {
            override fun loadClass(name: String, resolve: Boolean): Class<*> {
                if (!name.startsWith("org.tsl.yuiatlas.")) return super.loadClass(name, resolve)
                synchronized(getClassLoadingLock(name)) {
                    val type = findLoadedClass(name) ?: findClass(name)
                    if (resolve) resolveClass(type)
                    return type
                }
            }
        }
        val thread = Thread.currentThread()
        val parent = thread.contextClassLoader
        loader.use {
            thread.contextClassLoader = loader
            try {
                loader.loadClass(UnloadFixture::class.java.name).getMethod("run", Path::class.java).invoke(null, dir)
            } finally {
                thread.contextClassLoader = parent
            }
        }
        return WeakReference(loader)
    }
}

object UnloadFixture {
    @JvmStatic fun run(dir: Path) {
        val lifecycle = GenerationLifecycle<AtlasRuntime>("YuiAtlas-test-lifecycle") { runtime, _ -> runtime.close() }
        val drain = HotUnloadDrain { check(lifecycle.shutdown()) }
        try {
            val runtime = lifecycle.replace({ token ->
                check(Thread.currentThread().contextClassLoader !== javaClass.classLoader)
                val folder = dir.resolve("world")
                TestRegions.writeFlat(folder.resolve("region"), (0..31).flatMap { x -> (0..31).map { z -> x to z } })
                val world = AtlasWorld("world", "World", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0),
                    folder, ShardedVmapStore(dir.resolve("maps/world")), false, 120)
                AtlasRuntime(data = dir, version = "test", serverName = "test", worlds = mapOf(world.id to world), threads = 1,
                    flushSeconds = 3600, compactRatio = 0.5, capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
                    vanilla = null, packs = emptyList(), warn = {}, cancelled = token::isCancelled).also {
                    it.start("127.0.0.1", 0, emptyList(), "", null, true)
                }
            }).get(10, TimeUnit.SECONDS)!!
            val address = InetSocketAddress("127.0.0.1", runtime.localPort)
            Socket().use { socket ->
                socket.connect(address)
                socket.soTimeout = 2500
                val upgrade = "GET /ws/v1/live HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\n" +
                    "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n" +
                    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
                socket.getOutputStream().write(upgrade.toByteArray())
                val input = socket.getInputStream()
                check(String(input.readNBytes(12)) == "HTTP/1.1 101")
                check(runtime.pipeline.scan("world"))
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
                while (runtime.pipeline.progress().worlds.single().scanRegionsTotal == 0) {
                    check(System.nanoTime() < deadline)
                    Thread.sleep(1)
                }
                lifecycle.beginShutdown()
                drain.prepare().get(2500, TimeUnit.MILLISECONDS)
                check(runtime.pipeline.poolsShutdown)
                check(runtime.pipeline.awaitScans(100))
                // Even a peer that never acknowledges the WS close must be disconnected.
                input.transferTo(java.io.OutputStream.nullOutputStream())
                check(runtime.wsCount == 0)
                ServerSocket().use { it.reuseAddress = true; it.bind(address) }
            }
        } finally {
            drain.finish()
            // The last step of a disable: its thread and timeout must not pin the loader either.
            val pending = PendingWork(dir.resolve("pending.json"), { error(it) }) { null }
            pending.mark(null, DirtySuperChunkQueue.Key("World", 0, 0))
            pending.saveWithin(5_000)
            check("[0,0]" in java.nio.file.Files.readString(dir.resolve("pending.json")))
        }
    }
}
