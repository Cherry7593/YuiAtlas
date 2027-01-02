package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.ChunkData
import org.tsl.yuiatlas.core.extract.ChunkSection
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.nbt.NbtByte
import org.tsl.yuiatlas.core.nbt.NbtCompound
import org.tsl.yuiatlas.core.nbt.NbtInt
import org.tsl.yuiatlas.core.nbt.NbtIntArray
import org.tsl.yuiatlas.core.nbt.NbtList
import org.tsl.yuiatlas.core.nbt.NbtString
import org.tsl.yuiatlas.core.nbt.NbtTag
import org.tsl.yuiatlas.core.nbt.NbtType
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.Path

/** Synthetic Anvil fixtures for plugin tests (uncompressed chunks, 1.18+ section layout). */
object TestRegions {
    const val STONE = "minecraft:stone"
    const val GOLD = "minecraft:gold_block"

    /** Scratch directory inside the module build folder (never outside the workspace). */
    fun workDir(prefix: String): Path =
        Files.createTempDirectory(Files.createDirectories(Path.of("build", "test-work")), prefix)

    /** One full chunk whose section 0 (y 0..15) is filled with [state]; nothing above. */
    fun chunkNbt(cx: Int, cz: Int, state: String = STONE): ByteArray {
        val section = NbtCompound.of(
            "Y" to NbtByte(0),
            "block_states" to NbtCompound.of("palette" to NbtList.ofStrings(listOf(state))),
            "biomes" to NbtCompound.of("palette" to NbtList.ofStrings(listOf("minecraft:plains"))),
        )
        val root = NbtCompound.of(
            "DataVersion" to NbtInt(4440),
            "xPos" to NbtInt(cx),
            "zPos" to NbtInt(cz),
            "Status" to NbtString("minecraft:full"),
            "sections" to NbtList(NbtType.COMPOUND, listOf(section)),
        )
        return encode(root)
    }

    /** In-memory chunk equivalent to [chunkNbt] (what a live capture returns). */
    fun chunk(cx: Int, cz: Int, state: String): ChunkData =
        ChunkData(cx, cz, listOf(ChunkSection.of(0, "minecraft:plains") { _, _, _ -> state }), status = "minecraft:full")

    /** Writes flat stone chunks at absolute positions [chunks], one `r.x.z.mca` per region, into [dir]. */
    fun writeFlat(dir: Path, chunks: Iterable<Pair<Int, Int>>, state: String = STONE) {
        for ((region, group) in chunks.groupBy { (it.first shr 5) to (it.second shr 5) }) {
            writeRegion(dir, region.first, region.second, group.associateWith { chunkNbt(it.first, it.second, state) })
        }
    }

    /** A full chunk with one biome and structure starts (`id` to a one-block piece at x, y, z). */
    fun explorerChunk(biome: String, vararg structures: Pair<String, Triple<Int, Int, Int>>): ByteArray {
        val starts = structures.associate { (id, p) ->
            val piece = NbtCompound.of("BB" to NbtIntArray(intArrayOf(p.first, p.second, p.third, p.first, p.second, p.third)))
            id to NbtCompound.of("id" to NbtString(id), "Children" to NbtList.of(piece))
        }
        val section = NbtCompound.of("Y" to NbtByte(4), "biomes" to NbtCompound.of("palette" to NbtList.ofStrings(listOf(biome))))
        return encode(NbtCompound.of("Status" to NbtString("minecraft:full"), "sections" to NbtList.of(section),
            "structures" to NbtCompound.of("starts" to NbtCompound(starts))))
    }

    /**
     * [payloads] keyed by absolute chunk position; raw NBT bytes stored with compression 3 (none).
     * [times] are last-write times in epoch seconds (0 when missing).
     */
    fun writeRegion(dir: Path, rx: Int, rz: Int, payloads: Map<Pair<Int, Int>, ByteArray>, times: Map<Pair<Int, Int>, Int> = emptyMap()): Path {
        Files.createDirectories(dir)
        val header = ByteBuffer.allocate(8192)
        val body = ByteArrayOutputStream()
        var sector = 2
        for ((pos, payload) in payloads) {
            require(pos.first shr 5 == rx && pos.second shr 5 == rz) { "chunk $pos is not in region ($rx,$rz)" }
            val entry = ByteBuffer.allocate(5 + payload.size).putInt(payload.size + 1).put(3.toByte()).put(payload).array()
            val sectors = (entry.size + 4095) / 4096
            body.write(entry)
            body.write(ByteArray(sectors * 4096 - entry.size))
            header.putInt(((pos.first and 31) + (pos.second and 31) * 32) * 4, (sector shl 8) or sectors)
            header.putInt(4096 + ((pos.first and 31) + (pos.second and 31) * 32) * 4, times[pos] ?: 0)
            sector += sectors
        }
        val file = dir.resolve("r.$rx.$rz.mca")
        Files.write(file, header.array() + body.toByteArray())
        return file
    }

    data class Block(val x: Int, val y: Int, val z: Int, val state: String)

    /** World-space blocks emitted in LOD0. */
    fun blocks(d: SuperChunkData): List<Block> = d.sections.flatMap { s ->
        s.positions.indices.map { i ->
            val p = s.positions[i]
            Block(
                d.scX * 64 + s.localCx * 16 + (p and 15),
                s.sectionY * 16 + (p shr 8),
                d.scZ * 64 + s.localCz * 16 + ((p shr 4) and 15),
                s.states[i],
            )
        }
    }

    private fun encode(root: NbtCompound): ByteArray {
        val bos = ByteArrayOutputStream()
        DataOutputStream(bos).use { out ->
            out.writeByte(NbtType.COMPOUND)
            out.writeUTF("")
            payload(out, root)
        }
        return bos.toByteArray()
    }

    private fun payload(out: DataOutputStream, tag: NbtTag) {
        when (tag) {
            is NbtByte -> out.writeByte(tag.value.toInt())
            is NbtInt -> out.writeInt(tag.value)
            is NbtString -> out.writeUTF(tag.value)
            is NbtIntArray -> { out.writeInt(tag.value.size); tag.value.forEach(out::writeInt) }
            is NbtList -> {
                out.writeByte(tag.elementType)
                out.writeInt(tag.value.size)
                tag.value.forEach { payload(out, it) }
            }
            is NbtCompound -> {
                for ((k, v) in tag.value) {
                    out.writeByte(v.type); out.writeUTF(k); payload(out, v)
                }
                out.writeByte(NbtType.END)
            }
            else -> error("unsupported test tag $tag")
        }
    }
}
