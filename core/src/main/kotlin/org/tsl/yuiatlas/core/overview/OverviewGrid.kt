package org.tsl.yuiatlas.core.overview

import org.tsl.yuiatlas.core.vmap.pack as zstdPack
import org.tsl.yuiatlas.core.vmap.unpack as zstdUnpack
import java.nio.ByteBuffer
import java.util.zip.CRC32

/**
 * Raster behind one 2D overview tile (docs/http-api-v1.md §5.8): [PX]×[PX] pixels, each a representative surface
 * (height + raw palette ids + light). It is never served as is; [OverviewImage] turns it into the tile image.
 *
 * Level 0 comes straight from LOD2 frames (one 4-block LOD2 cell = one pixel); level k+1 halves four level-k
 * children: every pixel keeps the lower median (by height, ties in source order) of its present 2×2 sources, so a
 * single peak never floods a pixel and oceans stay oceans. Block light instead preserves clusters and fades isolated lights. It never touches `.vmap` bytes.
 */
class OverviewGrid(val size: Int = PX) {
    val present = BooleanArray(size * size)
    val heights = IntArray(size * size)
    val states = IntArray(size * size)
    val biomes = IntArray(size * size)
    val lights = ByteArray(size * size)

    val isEmpty: Boolean get() = present.none { it }

    /** Halves [src] (2·n per side) into the n×n block of this grid starting at ([dx], [dz]). */
    fun downsampleFrom(src: OverviewGrid, dx: Int = 0, dz: Int = 0) {
        val n = src.size / 2
        require(src.size % 2 == 0 && dx + n <= size && dz + n <= size)
        val pick = IntArray(4)
        for (z in 0 until n) for (x in 0 until n) {
            var k = 0
            var maxBl = 0
            var litCount = 0
            for (oz in 0..1) for (ox in 0..1) {
                val i = (2 * z + oz) * src.size + 2 * x + ox
                if (!src.present[i]) continue
                pick[k++] = i
                val bl = src.lights[i].toInt() and 0x0f
                if (bl > 0) {
                    litCount++
                    maxBl = maxOf(maxBl, bl)
                }
            }
            if (k == 0) continue
            for (a in 1 until k) { // stable insertion sort by height
                val v = pick[a]
                var b = a - 1
                while (b >= 0 && src.heights[pick[b]] > src.heights[v]) { pick[b + 1] = pick[b]; b-- }
                pick[b + 1] = v
            }
            val from = pick[(k - 1) / 2]
            val to = (dz + z) * size + dx + x
            present[to] = true
            heights[to] = src.heights[from]; states[to] = src.states[from]; biomes[to] = src.biomes[from]
            val sky = (src.lights[from].toInt() and 0xff) ushr 4
            val newBl = if (litCount == 1) (maxBl - 1).coerceAtLeast(0) else maxBl
            lights[to] = ((sky shl 4) or newBl).toByte()
        }
    }

    /**
     * Raw form: presence bitmap (bit i = pixel i, LSB first), then for the present pixels in order ZigZag-delta
     * heights (prev starts at 0), state ids, biome ids (all unsigned LEB128) and one light byte each.
     */
    fun encode(): ByteArray {
        // Count variable-length fields while walking the pixels, then write into the final array.
        // Dense 512² tiles otherwise grow several times and copy the whole stream again at the end.
        val bitmap = present.size / 8
        var length = bitmap
        var prev = 0
        for (i in present.indices) if (present[i]) {
            val d = heights[i] - prev
            prev = heights[i]
            length += varintSize((d shl 1) xor (d shr 31)) + varintSize(states[i]) + varintSize(biomes[i]) + 1
        }
        val out = ByteBuffer.allocate(length)
        out.position(bitmap)
        prev = 0
        for (i in present.indices) if (present[i]) {
            val at = i ushr 3
            out.put(at, (out.get(at).toInt() or (1 shl (i and 7))).toByte())
            val d = heights[i] - prev
            out.varint((d shl 1) xor (d shr 31))
            prev = heights[i]
        }
        for (i in present.indices) if (present[i]) out.varint(states[i])
        for (i in present.indices) if (present[i]) out.varint(biomes[i])
        for (i in present.indices) if (present[i]) out.put(lights[i])
        return out.array()
    }

    /** Zstd frame of [encode] (same codec as VMAP payloads), CRC-checked by [unpack]. */
    fun pack(): Packed {
        val raw = encode()
        val z = zstdPack(raw)
        return Packed(z, raw.size, CRC32().apply { update(z) }.value.toInt())
    }

    class Packed(val bytes: ByteArray, val rawSize: Int, val crc32: Int)

    /** One compressed LOD2 frame of a level-0 tile, exactly as stored in the VMAP (CRC over [bytes]). */
    class Frame(val localX: Int, val localZ: Int, val bytes: ByteArray, val rawSize: Int, val crc32: Int)

    companion object {
        /** Pixels per tile side. */
        const val PX = 512
        private const val LOD2_CELLS = 16
        /** Superchunks per side of a level-0 tile (LOD2: 16 cells of 4 blocks per superchunk). */
        const val LEVEL0_SPAN = PX / LOD2_CELLS

        fun decode(raw: ByteArray, size: Int = PX): OverviewGrid {
            val g = OverviewGrid(size)
            val bitmap = size * size / 8
            require(raw.size >= bitmap) { "Truncated overview bitmap" }
            for (i in 0 until size * size) g.present[i] = (raw[i ushr 3].toInt() ushr (i and 7)) and 1 == 1
            val b = ByteBuffer.wrap(raw).position(bitmap)
            var y = 0
            for (i in g.present.indices) if (g.present[i]) { val v = b.varint(); y += (v ushr 1) xor -(v and 1); g.heights[i] = y }
            for (i in g.present.indices) if (g.present[i]) g.states[i] = b.varint()
            for (i in g.present.indices) if (g.present[i]) g.biomes[i] = b.varint()
            for (i in g.present.indices) if (g.present[i]) g.lights[i] = b.get()
            require(!b.hasRemaining()) { "Trailing overview bytes" }
            return g
        }

        fun unpack(p: Packed, size: Int = PX): OverviewGrid {
            require(CRC32().apply { update(p.bytes) }.value.toInt() == p.crc32) { "Overview CRC32 mismatch" }
            return decode(zstdUnpack(p.bytes, p.rawSize), size)
        }

        /**
         * Level-0 raster from the LOD2 frames of a [LEVEL0_SPAN]² superchunk tile (CRC-checked, then decompressed).
         * Cells whose state is [emptyState] (the palette id of `minecraft:air`, or -1) stay empty; a trailing sparse
         * underlay (vmap-spec §5) is ignored.
         */
        fun fromLod2(frames: Iterable<Frame>, emptyState: Int): OverviewGrid {
            val g = OverviewGrid(PX)
            val n = LOD2_CELLS * LOD2_CELLS
            val h = IntArray(n); val s = IntArray(n); val bio = IntArray(n)
            for (f in frames) {
                val lx = f.localX; val lz = f.localZ
                require(lx in 0 until LEVEL0_SPAN && lz in 0 until LEVEL0_SPAN) { "LOD2 frame outside the tile" }
                require(CRC32().apply { update(f.bytes) }.value.toInt() == f.crc32) { "LOD2 frame CRC32 mismatch" }
                val b = ByteBuffer.wrap(zstdUnpack(f.bytes, f.rawSize))
                var y = 0
                for (i in 0 until n) { val v = b.varint(); y += (v ushr 1) xor -(v and 1); h[i] = y }
                for (i in 0 until n) s[i] = b.varint()
                for (i in 0 until n) bio[i] = b.varint()
                for (i in 0 until n) {
                    val light = b.get()
                    if (s[i] == emptyState) continue
                    val at = (lz * LOD2_CELLS + i / LOD2_CELLS) * PX + lx * LOD2_CELLS + i % LOD2_CELLS
                    g.present[at] = true
                    g.heights[at] = h[i]; g.states[at] = s[i]; g.biomes[at] = bio[i]; g.lights[at] = light
                }
            }
            return g
        }

        /** Parent raster from four children (`children[qz * 2 + qx]`, null = no data). */
        fun merge(children: List<OverviewGrid?>): OverviewGrid {
            require(children.size == 4)
            val g = OverviewGrid(PX)
            children.forEachIndexed { q, c -> if (c != null) g.downsampleFrom(c, (q and 1) * PX / 2, (q shr 1) * PX / 2) }
            return g
        }

        private fun varintSize(value: Int): Int {
            require(value >= 0)
            val bits = Int.SIZE_BITS - (value or 1).countLeadingZeroBits()
            return (bits + 6) / 7
        }

        private fun ByteBuffer.varint(value: Int) {
            var n = value
            while (n >= 128) { put((n or 128).toByte()); n = n ushr 7 }
            put(n.toByte())
        }

        private fun ByteBuffer.varint(): Int {
            var n = 0
            for (shift in 0..28 step 7) {
                val b = get().toInt() and 255
                require(shift != 28 || b <= 7) { "VarInt overflow" }
                n = n or ((b and 127) shl shift)
                if (b < 128) return n
            }
            error("Invalid VarInt")
        }
    }
}
