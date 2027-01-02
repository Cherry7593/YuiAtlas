package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Companion.superChunksAroundBlock
import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Companion.superChunksAroundChunk
import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Key
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class DirtySuperChunkQueueTest {
    @Test fun `deduplicates and drains in marking order`() {
        val q = DirtySuperChunkQueue()
        assertTrue(q.add("w", 1, 1))
        assertTrue(q.add("w", 0, 0))
        assertFalse(q.add("w", 1, 1))
        assertTrue(q.add("n", 1, 1))
        assertEquals(3, q.size)
        assertEquals(2, q.sizeOf("w"))

        assertEquals(listOf(Key("w", 1, 1), Key("w", 0, 0)), q.drain(2))
        assertEquals(1, q.size)
        assertTrue(q.add("w", 1, 1), "a drained superchunk can be marked again")

        q.removeWorld("n")
        assertEquals(listOf(Key("w", 1, 1)), q.drain())
        assertTrue(q.drain().isEmpty())

        q.addAll(listOf(Key("w", 2, 2), Key("w", 2, 2)))
        assertEquals(1, q.size)
    }

    @Test fun `retired tickets cannot drain a re-added world ahead of other worlds`() {
        val q = DirtySuperChunkQueue()
        q.add("old", 0, 0)
        q.add("other", 1, 1)
        assertTrue(q.removeWorld("old"))
        val fresh = Key("old", 0, 0)
        assertTrue(q.add(fresh))
        assertEquals(2, q.size)
        assertEquals(listOf(Key("other", 1, 1)), q.drain(1))
        assertEquals(1, q.sizeOf("old"))
        assertSame(fresh, q.drain().single())
        assertEquals(0, q.size)
    }

    @Test fun `mixed key and coordinate marks match FIFO across random partial drains and world retirement`() {
        val q = DirtySuperChunkQueue()
        val pending = linkedSetOf<Key>()
        val random = Random(641)
        repeat(5_000) {
            val world = if (random.nextBoolean()) "a" else "b"
            val key = Key(world, random.nextInt(-2, 3), random.nextInt(-2, 3))
            when (random.nextInt(10)) {
                0 -> assertEquals(pending.removeIf { it.world == world }, q.removeWorld(world))
                1, 2 -> {
                    val limit = random.nextInt(1, 8)
                    val expected = pending.take(limit)
                    assertEquals(expected, q.drain(limit))
                    pending.removeAll(expected.toSet())
                }
                3 -> assertEquals(pending.add(key), q.add(world, key.scX, key.scZ))
                else -> assertEquals(pending.add(key), q.add(key))
            }
            assertEquals(pending.size, q.size)
        }
        assertEquals(pending.toList(), q.drain())
    }

    @Test fun `concurrent drain returns every successful atomic add exactly once`() {
        val q = DirtySuperChunkQueue()
        val keys = List(32) { Key(if (it < 16) "a" else "b", it % 16, -1) }
        val start = CountDownLatch(1)
        val done = CountDownLatch(4)
        Executors.newFixedThreadPool(4).use { pool ->
            val producers = List(4) { seed ->
                pool.submit<List<Key>> {
                    val random = Random(seed)
                    val accepted = mutableListOf<Key>()
                    try {
                        start.await()
                        repeat(5_000) {
                            val key = keys.random(random).copy()
                            if (q.add(key)) accepted += key
                        }
                    } finally {
                        done.countDown()
                    }
                    accepted
                }
            }
            val drained = mutableListOf<Key>()
            start.countDown()
            while (done.count != 0L) {
                val batch = q.drain(7)
                if (batch.isEmpty()) done.await(100, TimeUnit.MICROSECONDS) else drained += batch
            }
            drained += q.drain()
            val accepted = producers.flatMap { it.get(5, TimeUnit.SECONDS) }
            assertEquals(accepted.groupingBy { it }.eachCount(), drained.groupingBy { it }.eachCount())
            assertEquals(0, q.size)
        }
    }

    @Test fun `Paper dirty events keep diagonal corners in addition to the queue side halo`() {
        val coords = listOf(Int.MIN_VALUE, -65, -64, -5, -4, -1, 0, 1, 3, 4, 63, 64, Int.MAX_VALUE)
        for (x in coords) for (z in coords) for (span in listOf(64, 4)) {
            val sx = Math.floorDiv(x, span)
            val sz = Math.floorDiv(z, span)
            fun delta(c: Int) = when (Math.floorMod(c, span)) { 0 -> -1; span - 1 -> 1; else -> 0 }
            val dx = delta(x)
            val dz = delta(z)
            val expected = mutableListOf(sx to sz)
            if (dx != 0) expected += sx + dx to sz
            if (dz != 0) expected += sx to sz + dz
            val blocks = span == 64
            assertEquals(expected, if (blocks) superChunksAroundBlock(x, z) else superChunksAroundChunk(x, z))
            if (dx != 0 && dz != 0) expected += sx + dx to sz + dz
            val actual = mutableListOf<Pair<Int, Int>>()
            if (blocks) PaperDirtyListener.markBlock(x, z) { a, b -> actual += a to b }
            else PaperDirtyListener.markChunk(x, z) { a, b -> actual += a to b }
            assertEquals(expected, actual, "x=$x z=$z span=$span")
        }
    }

    @Test fun `border blocks also dirty their side neighbours`() {
        assertEquals(listOf(0 to 0), superChunksAroundBlock(10, 10))
        assertEquals(listOf(0 to 0, -1 to 0, 0 to -1), superChunksAroundBlock(0, 0))
        assertEquals(listOf(0 to 0, 1 to 0), superChunksAroundBlock(63, 5))
        assertEquals(listOf(-1 to -1, 0 to -1, -1 to 0), superChunksAroundBlock(-1, -1))
        assertEquals(listOf(-2 to 0, -1 to 0), superChunksAroundBlock(-65, 1))
    }

    @Test fun `border chunks also dirty their side neighbours`() {
        assertEquals(listOf(1 to 1), superChunksAroundChunk(5, 6))
        assertEquals(listOf(1 to 1, 0 to 1, 1 to 2), superChunksAroundChunk(4, 7))
        assertEquals(listOf(-1 to 0, 0 to 0, -1 to -1), superChunksAroundChunk(-1, 0))
    }
}
