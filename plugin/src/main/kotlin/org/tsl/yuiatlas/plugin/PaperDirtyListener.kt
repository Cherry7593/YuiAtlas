package org.tsl.yuiatlas.plugin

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

/**
 * Marks superchunks dirty when visible blocks change. Handlers run on whichever thread owns the
 * region (Folia) or the main thread (Paper) and only do integer math plus a pipeline enqueue.
 *
 * A superchunk is 64×64 blocks (4×4 chunks). Extraction of a superchunk reads a one-block-deep
 * neighbour ring for face culling, so a change on a superchunk edge also dirties the neighbour.
 */
class PaperDirtyListener(private val host: PaperRuntimeHost) : Listener {

    private fun mark(world: World, blockX: Int, blockZ: Int) {
        val active = host.active ?: return
        val id = active.worlds.id(world) ?: return
        markBlock(blockX, blockZ) { scX, scZ -> active.runtime.pipeline.dirty(id, scX, scZ) }
    }

    private fun mark(block: Block) = mark(block.world, block.x, block.z)
    private fun mark(state: BlockState) = mark(state.world, state.x, state.z)

    private fun markAll(blocks: Collection<Block>) {
        if (blocks.isEmpty()) return
        val active = host.active ?: return
        val id = active.worlds.id(blocks.first().world) ?: return
        val seen = HashSet<Long>()
        for (b in blocks) markBlock(b.x, b.z) { scX, scZ ->
            if (seen.add((scX.toLong() shl 32) or (scZ.toLong() and 0xFFFFFFFFL))) active.runtime.pipeline.dirty(id, scX, scZ)
        }
    }

    private fun markStates(states: Collection<BlockState>) {
        val active = host.active ?: return
        val seen = HashSet<Long>()
        for (s in states) {
            val id = active.worlds.id(s.world) ?: continue
            markBlock(s.x, s.z) { scX, scZ ->
                if (seen.add((scX.toLong() shl 32) or (scZ.toLong() and 0xFFFFFFFFL))) active.runtime.pipeline.dirty(id, scX, scZ)
            }
        }
    }

    private fun markPiston(piston: Block, blocks: List<Block>, direction: BlockFace) {
        mark(piston)
        mark(piston.getRelative(direction))
        if (blocks.isEmpty()) return
        markAll(blocks + blocks.map { it.getRelative(direction) })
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
    fun onBlockExplode(e: BlockExplodeEvent) {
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
        mark(e.location.world ?: return, e.location.blockX, e.location.blockZ)
        markStates(e.blocks)
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onFertilize(e: BlockFertilizeEvent) {
        mark(e.block)
        markStates(e.blocks)
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBucketEmpty(e: PlayerBucketEmptyEvent) = mark(e.block)

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    fun onBucketFill(e: PlayerBucketFillEvent) = mark(e.block)

    /** Newly generated chunks: the whole chunk is new terrain. */
    @EventHandler(priority = EventPriority.MONITOR)
    fun onPopulate(e: ChunkPopulateEvent) {
        val active = host.active ?: return
        val id = active.worlds.id(e.world) ?: return
        markChunk(e.chunk.x, e.chunk.z) { scX, scZ -> active.runtime.pipeline.dirty(id, scX, scZ) }
    }

    /**
     * Catch-all for changes no block event reports (WorldEdit, `/fill`, structure blocks, plugins writing
     * blocks directly): a chunk that is saved on unload gets its superchunk re-rendered on the next flush.
     * Chunks unloaded without saving cannot have changed on disk, so they are skipped.
     */
    @EventHandler(priority = EventPriority.MONITOR)
    fun onChunkUnload(e: ChunkUnloadEvent) {
        if (!e.isSaveChunk) return
        val active = host.active ?: return
        val id = active.worlds.id(e.world) ?: return
        markChunk(e.chunk.x, e.chunk.z) { scX, scZ -> active.runtime.pipeline.dirty(id, scX, scZ) }
    }

    companion object {
        const val SUPERCHUNK_SHIFT = 6
        const val EDGE = (1 shl SUPERCHUNK_SHIFT) - 1

        /** Superchunk containing the block, plus neighbours when the block sits on a superchunk edge. */
        inline fun markBlock(blockX: Int, blockZ: Int, dirty: (Int, Int) -> Unit) {
            val scX = blockX shr SUPERCHUNK_SHIFT
            val scZ = blockZ shr SUPERCHUNK_SHIFT
            val dx = when (blockX and EDGE) { 0 -> -1; EDGE -> 1; else -> 0 }
            val dz = when (blockZ and EDGE) { 0 -> -1; EDGE -> 1; else -> 0 }
            dirty(scX, scZ)
            if (dx != 0) dirty(scX + dx, scZ)
            if (dz != 0) dirty(scX, scZ + dz)
            if (dx != 0 && dz != 0) dirty(scX + dx, scZ + dz)
        }

        /** Superchunk containing the chunk, plus neighbours when the chunk borders another superchunk. */
        inline fun markChunk(chunkX: Int, chunkZ: Int, dirty: (Int, Int) -> Unit) {
            val scX = chunkX shr 2
            val scZ = chunkZ shr 2
            val dx = when (chunkX and 3) { 0 -> -1; 3 -> 1; else -> 0 }
            val dz = when (chunkZ and 3) { 0 -> -1; 3 -> 1; else -> 0 }
            dirty(scX, scZ)
            if (dx != 0) dirty(scX + dx, scZ)
            if (dz != 0) dirty(scX, scZ + dz)
            if (dx != 0 && dz != 0) dirty(scX + dx, scZ + dz)
        }
    }
}
