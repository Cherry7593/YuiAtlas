package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.LodGrid
import org.tsl.yuiatlas.core.extract.LodUnderlay
import org.tsl.yuiatlas.core.extract.SurfaceSection
import org.tsl.yuiatlas.core.model.BlockStateId
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

data class VmapPalette(val blockStates: List<String>, val biomes: List<String>)

private class BoundedOutput(capacity: Int = 32) : ByteArrayOutputStream(capacity) {
    override fun write(b: Int) { require(count < MAX_BLOCK); super.write(b) }
    override fun write(b: ByteArray, off: Int, len: Int) { require(len <= MAX_BLOCK - count); super.write(b, off, len) }
}
private fun ByteArrayOutputStream.u16(n: Int) { write(n); write(n ushr 8) }
private fun ByteBuffer.u16() = short.toInt() and 65535
private fun ByteArrayOutputStream.uint(value: Int) {
    require(value >= 0)
    var n = value
    while (n >= 128) { write(n or 128); n = n ushr 7 }
    write(n)
}
private fun ByteBuffer.uint(): Int {
    var n = 0
    for (shift in 0..28 step 7) {
        val b = get().toInt() and 255
        require(shift != 28 || b <= 7) { "VarInt overflow" }
        n = n or ((b and 127) shl shift)
        if (b < 128) { require(shift == 0 || b != 0); return n }
    }
    error("Invalid VarInt")
}
private fun ByteBuffer.bytes(n: Int): ByteArray { require(n in 0..remaining()); return ByteArray(n).also { get(it) } }
private inline fun <T> decode(raw: ByteArray, read: ByteBuffer.() -> T): T = le(raw).run {
    read().also { require(!hasRemaining()) { "Trailing VMAP payload bytes" } }
}

private val resourceId = Regex("[a-z0-9_.-]+:[a-z0-9_./-]+")
private val property = Regex("[a-z0-9_.-]+")
internal class StringTable(private val states: Boolean) {
    private val names = ArrayList<String>()
    val strings: List<String> = java.util.Collections.unmodifiableList(names)
    private val ids = HashMap<String, Int>()
    fun id(s: String): Int = ids.getOrPut(s) {
        if (states) {
            val state = BlockStateId.parse(s)
            require(state.canonical == s && resourceId.matches(state.name) && state.properties.all { property.matches(it.key) && property.matches(it.value) }) { "Invalid block state: $s" }
        } else require(resourceId.matches(s)) { "Invalid biome: $s" }
        require(names.size < 1_000_000 && s.length <= 65535)
        names.add(s); names.lastIndex
    }
    operator fun get(i: Int): String = names[i]
    fun write(out: ByteArrayOutputStream) {
        out.uint(names.size)
        for (s in names) { val bytes = s.encodeToByteArray(); out.uint(bytes.size); out.write(bytes) }
    }
    fun read(b: ByteBuffer) {
        val count = b.uint(); require(count <= minOf(1_000_000, b.remaining() / 2))
        repeat(count) { i ->
            val len = b.uint(); require(len in 1..65535)
            require(len <= b.remaining())
            val start = b.arrayOffset() + b.position()
            val name = b.array().decodeToString(start, start + len, throwOnInvalidSequence = true)
            b.position(b.position() + len)
            require(id(name) == i) { "Duplicate palette entry" }
        }
    }
}
internal class Palette(val states: StringTable = StringTable(true), val biomes: StringTable = StringTable(false)) {
    fun encode() = BoundedOutput().apply { states.write(this); biomes.write(this) }.toByteArray()
    companion object { fun parse(raw: ByteArray) = decode(raw) { Palette().also { it.states.read(this); it.biomes.read(this) } } }
}

internal object Payload {
    private val heights = (-32768 * 16)..(32768 * 16 - 1)
    private fun sectionCapacity(list: List<SurfaceSection>): Int {
        require(list.size <= 65535)
        // Single-byte IDs: header + biome grid + at most 31 two-byte position deltas per section.
        // Cap speculation for unusually large / invalid inputs; wider IDs grow on demand.
        return minOf(1 shl 20, 2 + list.sumOf { 6 + 64 + 31 + 3 * minOf(4096, it.positions.size) })
    }

    fun sections(list: List<SurfaceSection>, p: Palette): ByteArray = BoundedOutput(sectionCapacity(list)).apply {
        u16(list.size)
        val seen = HashSet<Int>()
        for (s in list) {
            require(s.localCx in 0..3 && s.localCz in 0..3 && s.sectionY in -32768..32767)
            require(seen.add((s.sectionY shl 4) or (s.localCz shl 2) or s.localCx))
            val n = s.positions.size
            require(n in 1..4096 && s.states.size == n && s.lights.size == n && s.biomes.size == 64)
            write(s.localCx); write(s.localCz); u16(s.sectionY); u16(n)
            var prev = 0
            s.positions.forEachIndexed { i, v -> require(v in 0..4095 && (i == 0 || v > prev)); uint(v - prev); prev = v }
            s.states.forEach { uint(p.states.id(it)) }; write(s.lights); s.biomes.forEach { uint(p.biomes.id(it)) }
        }
    }.toByteArray()

    fun sections(raw: ByteArray, p: Palette) = decode(raw) {
        val count = u16(); require(count <= remaining() / 73)
        val seen = HashSet<Int>()
        List(count) {
            val x = get().toInt(); val z = get().toInt(); val y = short.toInt(); val n = u16()
            require(x in 0..3 && z in 0..3 && n in 1..4096 && remaining() >= 3 * n + 64)
            require(seen.add((y shl 4) or (z shl 2) or x))
            var pos = 0
            val positions = IntArray(n) { i -> val d = uint(); require(d <= 4095 - pos && (i == 0 || d > 0)); pos += d; pos }
            SurfaceSection(x, z, y, positions, List(n) { p.states[uint()] }, bytes(n), List(64) { p.biomes[uint()] })
        }
    }

    fun grid(lod: Int, g: LodGrid, p: Palette) = ByteArrayOutputStream(4 * g.heights.size.coerceAtMost(1024)).apply {
        require(lod in 1..4) { "Invalid grid LOD $lod" }
        val n = 4096 shr (lod * 2)
        require(g.heights.size == n && g.states.size == n && g.biomes.size == n && g.lights.size == n)
        var prev = 0
        for (v in g.heights) { require(v in heights); val d = v - prev; uint((d shl 1) xor (d shr 31)); prev = v }
        g.states.forEach { uint(p.states.id(it)) }; g.biomes.forEach { uint(p.biomes.id(it)) }; write(g.lights)
        if (g.underlay.isEmpty()) return@apply // grounded grids stay byte-identical to the original layout
        require(g.underlay.size <= n)
        write(UNDERLAY_MAGIC); uint(g.underlay.size)
        var cell = -1
        for (u in g.underlay) {
            require(u.cell in 0 until n && u.cell > cell) { "Underlay cells must strictly increase within 0..${n - 1}" }
            val top = g.heights[u.cell]
            require(u.deckBottom in heights && u.deckBottom <= top && u.groundY in heights && u.groundY < u.deckBottom) {
                "Invalid underlay span at cell ${u.cell}"
            }
            uint(if (cell < 0) u.cell else u.cell - cell); cell = u.cell
            uint(top - u.deckBottom); uint(u.deckBottom - u.groundY)
            uint(p.states.id(u.groundState)); uint(p.biomes.id(u.groundBiome)); write(u.groundLight.toInt())
        }
    }.toByteArray()

    fun grid(lod: Int, raw: ByteArray, p: Palette) = decode(raw) {
        require(lod in 1..4) { "Invalid grid LOD $lod" }
        val n = 4096 shr (lod * 2); var y = 0
        val h = IntArray(n) { val v = uint(); y = Math.addExact(y, (v ushr 1) xor -(v and 1)); require(y in heights); y }
        val states = List(n) { p.states[uint()] }; val biomes = List(n) { p.biomes[uint()] }; val lights = bytes(n)
        LodGrid(h, states, biomes, lights, if (hasRemaining()) underlay(n, h, p) else emptyList())
    }

    private fun ByteBuffer.underlay(n: Int, h: IntArray, p: Palette): List<LodUnderlay> {
        require(get().toInt() and 255 == UNDERLAY_MAGIC) { "Invalid LOD underlay magic" }
        val count = uint(); require(count in 1..n && count <= remaining() / 6) { "Invalid LOD underlay count" }
        var cell = -1
        return List(count) {
            val d = uint()
            require(if (cell < 0) d < n else d in 1 until n - cell) { "Underlay cells must strictly increase" }
            cell = if (cell < 0) d else cell + d
            val deck = h[cell].toLong() - uint(); require(deck >= heights.first) { "Underlay deck out of range" }
            val gap = uint(); val ground = deck - gap; require(gap >= 1 && ground >= heights.first) { "Underlay ground out of range" }
            LodUnderlay(cell, deck.toInt(), ground.toInt(), p.states[uint()], p.biomes[uint()], get())
        }
    }

    /** ASCII `U`: start of the optional LOD1..4 sparse underlay trailer. */
    private const val UNDERLAY_MAGIC = 0x55
}
