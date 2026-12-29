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

    private fun add(key: Key): Boolean {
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

    /** Unmarks [key]. Its ticket stays behind and is skipped, or serves a later mark of the same key. */
    fun remove(key: Key): Boolean = worlds[key.world]?.remove(key) == true

    fun removeWorld(world: String): Boolean = worlds.remove(world)?.isNotEmpty() == true
    val size: Int get() = worlds.values.sumOf { it.size }
    fun sizeOf(world: String): Int = worlds[world]?.size ?: 0

    companion object {
        /** Blocks per superchunk side. */
        const val BLOCKS = 64

        /** Superchunk containing a block / chunk coordinate (floor division, safe for negatives). */
        fun superChunkOfBlock(block: Int): Int = block shr 6
        fun superChunkOfChunk(chunk: Int): Int = chunk shr 2

        /**
         * Superchunks whose render depends on the block column at ([x], [z]): its own superchunk plus the
         * side neighbours whose culling halo contains it (blocks on a superchunk border). Culling only looks
         * at the four side neighbours, so diagonal superchunks are never affected. 1 to 3 entries.
         */
        fun superChunksAroundBlock(x: Int, z: Int): List<Pair<Int, Int>> {
            val sx = superChunkOfBlock(x); val sz = superChunkOfBlock(z)
            val out = arrayListOf(sx to sz)
            edge(x)?.let { out += (sx + it) to sz }
            edge(z)?.let { out += sx to (sz + it) }
            return out
        }

        /** Superchunks affected by a whole chunk (e.g. chunk load / generation); 1 to 3 entries. */
        fun superChunksAroundChunk(cx: Int, cz: Int): List<Pair<Int, Int>> {
            val sx = superChunkOfChunk(cx); val sz = superChunkOfChunk(cz)
            val out = arrayListOf(sx to sz)
            when (cx and 3) { 0 -> out += (sx - 1) to sz; 3 -> out += (sx + 1) to sz }
            when (cz and 3) { 0 -> out += sx to (sz - 1); 3 -> out += sx to (sz + 1) }
            return out
        }

        private fun edge(block: Int): Int? = when (block and (BLOCKS - 1)) {
            0 -> -1
            BLOCKS - 1 -> 1
            else -> null
        }
    }
}
