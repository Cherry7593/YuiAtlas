package org.tsl.yuiatlas.plugin

/**
 * Thread-safe, de-duplicating FIFO of superchunks (64×64 blocks, 4×4 chunks) waiting for a live re-render.
 *
 * Marking an already queued superchunk is a no-op, so bursts of block changes collapse into one entry.
 * [drain] removes entries; a superchunk marked again while it is being rendered is simply queued again.
 */
class DirtySuperChunkQueue {
    data class Key(val world: String, val scX: Int, val scZ: Int)

    private val keys = java.util.concurrent.ConcurrentHashMap.newKeySet<Key>()
    private val order = java.util.concurrent.ConcurrentLinkedQueue<Key>()

    /** Producers never wait on the drain, metrics, or any map writer. */
    fun add(world: String, scX: Int, scZ: Int): Boolean {
        val key = Key(world, scX, scZ)
        if (!keys.add(key)) return false
        order.offer(key)
        return true
    }

    fun addAll(items: Collection<Key>) = items.forEach { add(it.world, it.scX, it.scZ) }

    fun drain(max: Int = Int.MAX_VALUE): List<Key> {
        require(max > 0)
        val out = ArrayList<Key>(minOf(max, keys.size))
        while (out.size < max) {
            val key = order.poll() ?: break
            if (keys.remove(key)) out += key
        }
        return out
    }

    fun removeWorld(world: String) = keys.removeIf { it.world == world }
    val size: Int get() = keys.size
    fun sizeOf(world: String): Int = keys.count { it.world == world }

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
