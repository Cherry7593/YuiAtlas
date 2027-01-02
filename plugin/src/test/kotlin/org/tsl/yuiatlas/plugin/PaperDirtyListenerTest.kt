package org.tsl.yuiatlas.plugin

import com.sun.management.ThreadMXBean
import org.bukkit.block.BlockFace
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import org.junit.jupiter.api.io.TempDir
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.VmapStore
import org.tsl.yuiatlas.plugin.DirtySuperChunkQueue.Key
import java.lang.management.ManagementFactory
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PaperDirtyListenerTest {
    private data class Pos(val world: String?, val x: Int, val z: Int) {
        fun relative(face: BlockFace) = copy(x = x + face.modX, z = z + face.modZ)
    }

    private val faces = listOf(BlockFace.NORTH, BlockFace.SOUTH, BlockFace.EAST, BlockFace.WEST, BlockFace.UP, BlockFace.DOWN)

    // Reference: the old listener emitted the base and head separately, then de-duplicated
    // the concatenation of all sources and all relative blocks in encounter order.
    private inline fun oldMark(pos: Pos, dirty: (String, Int, Int) -> Unit) {
        val world = pos.world ?: return
        PaperDirtyListener.markBlock(pos.x, pos.z) { x, z -> dirty(world, x, z) }
    }

    private inline fun oldBatch(items: List<Pos>, dirty: (String, Int, Int) -> Unit) {
        val seen = HashSet<Key>()
        for (pos in items) oldMark(pos) { world, x, z ->
            if (seen.add(Key(world, x, z))) dirty(world, x, z)
        }
    }

    private inline fun oldPiston(base: Pos, blocks: List<Pos>, face: BlockFace, dirty: (String, Int, Int) -> Unit) {
        oldMark(base, dirty)
        oldMark(base.relative(face), dirty)
        if (blocks.isNotEmpty()) oldBatch(blocks + blocks.map { it.relative(face) }, dirty)
    }

    private inline fun piston(base: Pos, blocks: List<Pos>, face: BlockFace, dirty: (Key) -> Unit) =
        PaperDirtyListener.visitPiston(base, blocks, face, Pos::world, Pos::x, Pos::z, dirty)

    private fun checkPiston(base: Pos, blocks: List<Pos>, face: BlockFace) {
        val reads = IntArray(blocks.size)
        val lazy = object : AbstractList<Pos>() {
            override val size get() = blocks.size
            override fun get(index: Int) = blocks[index].also { reads[index]++ }
        }
        val expected = buildList { oldPiston(base, blocks, face) { w, x, z -> add(Key(w, x, z)) } }
        val actual = buildList { piston(base, lazy, face) { add(it) } }
        assertEquals(expected, actual, "base=$base face=$face")
        assertTrue(reads.all { it == 1 }, "lazy reads: ${reads.toList()}")
    }

    @Test fun `empty moves still mark the head and all sources precede new target neighbours`() {
        for (face in faces) {
            checkPiston(Pos("a", -64, 63), emptyList(), face)
            // EAST from -2 reaches the -1 edge, adding a neighbour not in the source set.
            checkPiston(Pos("a", -65, 64), listOf(
                Pos("a", -2, -64), Pos("b", -2, -64), Pos("a", 63, 63), Pos("a", -64, -1),
            ), face)
        }
    }

    @Test fun `random batches and pistons preserve world-aware first-seen order across events`() {
        val rng = Random(0xD17)
        val worlds = listOf("a", "b", null)
        fun coord() = rng.nextInt(-4, 5) * 64 + rng.nextInt(-3, 4)
        fun pos() = Pos(worlds.random(rng), coord(), coord())
        repeat(500) {
            val head = Pos("a", coord(), coord())
            val items = listOf(head, head, head.copy(world = "b"), head) +
                List(rng.nextInt(32)) { if (rng.nextBoolean()) pos() else head }
            val expected = buildList { oldBatch(items) { w, x, z -> add(Key(w, x, z)) } }
            val actual = buildList {
                val batch = PaperDirtyListener.DirtyBatch()
                for (p in items) batch.mark(p.world ?: continue, p.x, p.z) { add(it) }
            }
            assertEquals(expected, actual)
            checkPiston(pos(), items, faces.random(rng))
        }
    }

    /** Local allocation check, not a throughput benchmark. Run with YUIATLAS_PERF=1. */
    @Test
    @EnabledIfEnvironmentVariable(named = "YUIATLAS_PERF", matches = "1")
    fun `duplicate dirty and piston paths allocate less than the old listener`(@TempDir root: Path) {
        val bean = ManagementFactory.getThreadMXBean() as ThreadMXBean
        assertTrue(bean.isThreadAllocatedMemoryEnabled)
        fun bytes(run: () -> Unit): Long {
            val samples = LongArray(9) {
                val start = bean.currentThreadAllocatedBytes
                repeat(1_000) { run() }
                bean.currentThreadAllocatedBytes - start
            }
            return samples.drop(4).sorted()[2]
        }
        fun compare(name: String, before: () -> Unit, after: () -> Unit) {
            val old = bytes(before)
            val new = bytes(after)
            println("$name: $old -> $new B/1000")
            assertTrue(new < old, "$name: $old -> $new B/1000")
        }

        val w = AtlasWorld("a", "a", Dimension.OVERWORLD, listOf(0.0, 64.0, 0.0), root,
            VmapStore(root.resolve("a.vmap")), false, 120)
        val queue = DirtySuperChunkQueue()
        val backoff = LiveRetryBackoff { 0L }
        fun oldDirty(world: String, x: Int, z: Int) {
            if (!backoff.mark(Key(world, x, z))) queue.add(world, x, z)
        }
        MapPipeline(mapOf(w.id to w), 1, 3600, 0.0, { _, _, _ -> CompletableFuture.completedFuture(null) },
            { _, _ -> }, {}).use { pipeline ->
            compare("repeat dirty", { oldDirty(w.id, 0, 0) }, { pipeline.dirty(w.id, 0, 0) })
            val base = Pos(w.id, 10, 10)
            val blocks = List(12) { base.copy(x = 11 + it) }
            compare("12-block batch", { oldBatch(blocks, ::oldDirty) }, {
                val batch = PaperDirtyListener.DirtyBatch()
                for (p in blocks) batch.mark(p.world ?: continue, p.x, p.z) { pipeline.dirty(it) }
            })
            for (face in listOf(BlockFace.EAST, BlockFace.DOWN)) {
                compare("12-block piston $face", { oldPiston(base, blocks, face, ::oldDirty) },
                    { piston(base, blocks, face) { pipeline.dirty(it) } })
            }
            // The listener's route: counting the event and falling back to the next generation must cost nothing here.
            val target = PendingTarget(emptyMap(), mapOf(w.id to "A"), emptySet(), pipeline)
            val pending = PendingWork(root.resolve("pending.json"), {}) { target }
            compare("12-block batch through pending work", { oldBatch(blocks, ::oldDirty) }, {
                pending.marking { to ->
                    val batch = PaperDirtyListener.DirtyBatch()
                    for (p in blocks) batch.mark(p.world ?: continue, p.x, p.z) { pending.mark(to, it) }
                }
            })
            assertEquals(1, queue.size)
            assertEquals(1, pipeline.queueSize)
        }
    }
}
