package org.tsl.yuiatlas.plugin

import org.bukkit.Chunk
import org.bukkit.World
import org.bukkit.block.Block
import org.bukkit.block.BlockFace
import org.bukkit.block.BlockState
import org.bukkit.event.EventHandler
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.event.block.BlockBreakEvent
import org.bukkit.event.block.BlockBurnEvent
import org.bukkit.event.block.BlockExplodeEvent
import org.bukkit.event.block.BlockFadeEvent
import org.bukkit.event.block.BlockFertilizeEvent
import org.bukkit.event.block.BlockFormEvent
import org.bukkit.event.block.BlockFromToEvent
import org.bukkit.event.block.BlockGrowEvent
import org.bukkit.event.block.BlockIgniteEvent
import org.bukkit.event.block.BlockPistonExtendEvent
import org.bukkit.event.block.BlockPistonRetractEvent
import org.bukkit.event.block.BlockPlaceEvent
import org.bukkit.event.block.BlockSpreadEvent
import org.bukkit.event.block.LeavesDecayEvent
import org.bukkit.event.entity.EntityChangeBlockEvent
import org.bukkit.event.entity.EntityExplodeEvent
import org.bukkit.event.player.PlayerBucketEmptyEvent
import org.bukkit.event.player.PlayerBucketFillEvent
import org.bukkit.event.world.ChunkPopulateEvent
import org.bukkit.event.world.ChunkUnloadEvent
import org.bukkit.event.world.StructureGrowEvent
import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Key

/**
 * Marks superchunks dirty when visible blocks change. Handlers run on whichever thread owns the
 * region (Folia) or the main thread (Paper) and only do integer math plus an enqueue. While no generation is
 * active (startup, `/yuiatlas reload`) [pending] keeps the marks for the next one.
 *
 * A superchunk is 64×64 blocks (4×4 chunks). Extraction of a superchunk reads a one-block-deep
 * neighbour ring for face culling, so a change on a superchunk edge also dirties the neighbour.
 */
class PaperDirtyListener internal constructor(private val pending: PendingWork) : Listener {

    /** [Key.world] for marks of [world] in this event, see [PendingWork.mark]; `null` when the map ignores the world. */
    private fun worldKey(target: PendingTarget?, world: World): String? =
        if (target == null) world.name else target.idByUuid[world.uid]

    private fun mark(world: World, blockX: Int, blockZ: Int) {
        pending.marking { target ->
            val id = worldKey(target, world) ?: return
            markBlock(blockX, blockZ) { scX, scZ -> pending.mark(target, Key(id, scX, scZ)) }
        }
    }

    private fun markChunk(chunk: Chunk) {
        pending.marking { target ->
            val id = worldKey(target, chunk.world) ?: return
            markChunk(chunk.x, chunk.z) { scX, scZ -> pending.mark(target, Key(id, scX, scZ)) }
        }
    }

    private fun mark(block: Block) = mark(block.world, block.x, block.z)

    private fun markAll(blocks: Collection<Block>) = markAll(blocks, Block::getWorld, Block::getX, Block::getZ)
    private fun markStates(states: Collection<BlockState>) = markAll(states, BlockState::getWorld, BlockState::getX, BlockState::getZ)

    private inline fun <T> markAll(items: Collection<T>, world: (T) -> World, x: (T) -> Int, z: (T) -> Int) {
        if (items.isEmpty()) return
        pending.marking { target ->
            val batch = DirtyBatch()
            for (item in items) {
                val id = worldKey(target, world(item)) ?: continue
                batch.mark(id, x(item), z(item)) { pending.mark(target, it) }
            }
        }
    }

    private fun markPiston(piston: Block, blocks: List<Block>, direction: BlockFace) {
        pending.marking { target ->
            visitPiston(piston, blocks, direction, { worldKey(target, it.world) }, Block::getX, Block::getZ) {
                pending.mark(target, it)
            }
        }
    }

    /** One invocation only. Most batches stay inside their first superchunk. */
    internal class DirtyBatch {
        private var first: Key? = null
        private var seen: HashSet<Key>? = null

        private fun newKey(world: String, scX: Int, scZ: Int): Key? {
            val head = first ?: return Key(world, scX, scZ).also { first = it }
            if (head.scX == scX && head.scZ == scZ && head.world == world) return null
            val keys = seen ?: HashSet<Key>().also { it.add(head); seen = it }
            val key = Key(world, scX, scZ)
            return if (keys.add(key)) key else null
        }

        inline fun mark(world: String, x: Int, z: Int, dirty: (Key) -> Unit) {
            markBlock(x, z) { sx, sz -> newKey(world, sx, sz)?.let(dirty) }
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onPlace(e: BlockPlaceEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBreak(e: BlockBreakEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBurn(e: BlockBurnEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onIgnite(e: BlockIgniteEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onFade(e: BlockFadeEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onForm(e: BlockFormEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onSpread(e: BlockSpreadEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onGrow(e: BlockGrowEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onLeavesDecay(e: LeavesDecayEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onFlow(e: BlockFromToEvent) = mark(e.toBlock)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBlockExplode(e: BlockExplodeEvent) = pending.marking { // one event: a save never sees half of it
        mark(e.block)
        markAll(e.blockList())
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onEntityExplode(e: EntityExplodeEvent) = markAll(e.blockList())

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onPistonExtend(e: BlockPistonExtendEvent) = markPiston(e.block, e.blocks, e.direction)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onPistonRetract(e: BlockPistonRetractEvent) = markPiston(e.block, e.blocks, e.direction)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onEntityChangeBlock(e: EntityChangeBlockEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onStructureGrow(e: StructureGrowEvent) {
        val world = e.location.world ?: return
        pending.marking {
            mark(world, e.location.blockX, e.location.blockZ)
            markStates(e.blocks)
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onFertilize(e: BlockFertilizeEvent) = pending.marking {
        mark(e.block)
        markStates(e.blocks)
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBucketEmpty(e: PlayerBucketEmptyEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBucketFill(e: PlayerBucketFillEvent) = mark(e.block)

    /** Newly generated chunks: the whole chunk is new terrain. */
    @EventHandler(priority = EventPriority.MONITOR)
    fun onPopulate(e: ChunkPopulateEvent) = markChunk(e.chunk)

    /**
     * Catch-all for changes no block event reports (WorldEdit, `/fill`, structure blocks, plugins writing
     * blocks directly): a chunk that is saved on unload gets its superchunk re-rendered on the next flush.
     * Chunks unloaded without saving cannot have changed on disk, so they are skipped.
     */
    @EventHandler(priority = EventPriority.MONITOR)
    fun onChunkUnload(e: ChunkUnloadEvent) {
        if (e.isSaveChunk) markChunk(e.chunk)
    }

    companion object {
        const val SUPERCHUNK_SHIFT = DirtySuperChunkQueue.BLOCK_SHIFT
        const val EDGE = DirtySuperChunkQueue.BLOCKS - 1

        internal inline fun <T> visitPiston(
            piston: T, blocks: List<T>, direction: BlockFace,
            worldId: (T) -> String?, x: (T) -> Int, z: (T) -> Int, dirty: (Key) -> Unit,
        ) {
            val dx = direction.modX
            val dz = direction.modZ
            // As before, the base and head are independent marks, even for an empty move.
            worldId(piston)?.let { id ->
                val px = x(piston)
                val pz = z(piston)
                markBlock(px, pz) { sx, sz -> dirty(Key(id, sx, sz)) }
                markBlock(px + dx, pz + dz) { sx, sz -> dirty(Key(id, sx, sz)) }
            }
            if (blocks.isEmpty()) return

            // Paper's list may materialize a Block on each read. Save only the projected targets
            // so every source is emitted first. Vertical targets already match their sources.
            val batch = DirtyBatch()
            if (dx == 0 && dz == 0) {
                for (block in blocks) batch.mark(worldId(block) ?: continue, x(block), z(block), dirty)
                return
            }
            val coords = IntArray(2 * blocks.size)
            val worlds = arrayOfNulls<String>(blocks.size)
            for ((i, block) in blocks.withIndex()) {
                val id = worldId(block) ?: continue
                val bx = x(block)
                val bz = z(block)
                batch.mark(id, bx, bz, dirty)
                coords[2 * i] = bx + dx
                coords[2 * i + 1] = bz + dz
                worlds[i] = id
            }
            for (i in worlds.indices) {
                batch.mark(worlds[i] ?: continue, coords[2 * i], coords[2 * i + 1], dirty)
            }
        }

        inline fun markBlock(blockX: Int, blockZ: Int, dirty: (Int, Int) -> Unit) =
            DirtySuperChunkQueue.visit(blockX, blockZ, SUPERCHUNK_SHIFT, corners = true, dirty)

        inline fun markChunk(chunkX: Int, chunkZ: Int, dirty: (Int, Int) -> Unit) =
            DirtySuperChunkQueue.visit(chunkX, chunkZ, DirtySuperChunkQueue.CHUNK_SHIFT, corners = true, dirty)
    }
}
