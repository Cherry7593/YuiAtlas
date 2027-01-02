package org.tsl.yuiatlas.plugin

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * Thread-safe, de-duplicating FIFO of superchunks (64×64 blocks, 4×4 chunks) waiting for a live re-render.
 *
 * Marking an already queued superchunk is a no-op, so bursts of block changes collapse into one entry.
 * [drain] removes entries; a superchunk marked again while it is being rendered is simply queued again.
 */
class DirtySuperChunkQueue {
    data class Key(val world: String, val scX: Int, val scZ: Int)

    // Per-world membership makes a progress snapshot O(worlds), not O(worlds * dirty keys).
    // A removed world's tickets refer only to its retired set, never to a later re-add of the same key.
    private class Ticket(val key: Key, val members: MutableSet<Key>)
    private val worlds = ConcurrentHashMap<String, MutableSet<Key>>()
    private val order = ConcurrentLinkedQueue<Ticket>()

    /** Producers never wait on the drain, metrics, or any map writer. */
    fun add(world: String, scX: Int, scZ: Int): Boolean = add(Key(world, scX, scZ))

    internal fun add(key: Key): Boolean {
        val members = worlds.computeIfAbsent(key.world) { ConcurrentHashMap.newKeySet() }
        if (!members.add(key)) return false
        order.offer(Ticket(key, members))
        return true
    }

    fun addAll(items: Collection<Key>) = items.forEach { add(it) }

    fun drain(max: Int = Int.MAX_VALUE): List<Key> {
        require(max > 0)
        val out = ArrayList<Key>(if (max == Int.MAX_VALUE) size else minOf(max, 64))
        while (out.size < max) {
            val ticket = order.poll() ?: break
            val key = ticket.key
            if (worlds[key.world] === ticket.members && ticket.members.remove(key)) out += key
        }
        return out
    }

    /** Queued entries without removing them. */
    fun snapshot(): Set<Key> = worlds.values.flatMapTo(LinkedHashSet()) { it }

    /** Unmarks [key]. Its ticket stays behind and is skipped, or serves a later mark of the same key. */
    fun remove(key: Key): Boolean = worlds[key.world]?.remove(key) == true

    fun removeWorld(world: String): Boolean = worlds.remove(world)?.isNotEmpty() == true
    val size: Int get() = worlds.values.sumOf { it.size }
    fun sizeOf(world: String): Int = worlds[world]?.size ?: 0

    companion object {
        const val BLOCK_SHIFT = 6
        const val CHUNK_SHIFT = 2
        const val BLOCKS = 1 shl BLOCK_SHIFT

        /** Arithmetic shifts round down, including for negative coordinates. */
        fun superChunkOfBlock(block: Int): Int = block shr BLOCK_SHIFT
        fun superChunkOfChunk(chunk: Int): Int = chunk shr CHUNK_SHIFT

        /** Culling only needs side neighbours; Paper dirty events also mark the diagonal. */
        fun superChunksAroundBlock(x: Int, z: Int): List<Pair<Int, Int>> = buildList {
            visit(x, z, BLOCK_SHIFT, corners = false) { sx, sz -> add(sx to sz) }
        }

        fun superChunksAroundChunk(cx: Int, cz: Int): List<Pair<Int, Int>> = buildList {
            visit(cx, cz, CHUNK_SHIFT, corners = false) { sx, sz -> add(sx to sz) }
        }

        @PublishedApi
        internal inline fun visit(x: Int, z: Int, shift: Int, corners: Boolean, dirty: (Int, Int) -> Unit) {
            val sx = x shr shift
            val sz = z shr shift
            val mask = (1 shl shift) - 1
            val dx = when (x and mask) { 0 -> -1; mask -> 1; else -> 0 }
            val dz = when (z and mask) { 0 -> -1; mask -> 1; else -> 0 }
            dirty(sx, sz)
            if (dx != 0) dirty(sx + dx, sz)
            if (dz != 0) dirty(sx, sz + dz)
            if (corners && dx != 0 && dz != 0) dirty(sx + dx, sz + dz)
        }
    }
}
