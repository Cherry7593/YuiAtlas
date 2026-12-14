package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Companion.superChunksAroundBlock
import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Companion.superChunksAroundChunk
import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Key
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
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
        assertTrue(q.add("old", 0, 0))
        assertEquals(2, q.size)
        assertEquals(listOf(Key("other", 1, 1)), q.drain(1))
        assertEquals(1, q.sizeOf("old"))
        assertEquals(listOf(Key("old", 0, 0)), q.drain())
        assertEquals(0, q.size)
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
