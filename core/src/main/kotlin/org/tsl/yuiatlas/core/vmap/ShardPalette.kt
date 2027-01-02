package org.tsl.yuiatlas.core.vmap

import org.tsl.yuiatlas.core.extract.Dimension
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardOpenOption.READ
import java.security.MessageDigest
import java.time.Instant
import java.util.HexFormat
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Append-only world IDs. Shard writers may use a seed only after its file and directory have been synced. */
internal class ShardPalette(private val dir: Path, private val dimension: Dimension, hasShards: Boolean) {
    private val path = dir.resolve(ShardedVmapStore.PALETTE_FILE)
    private val names = Palette()
    private val fileLock = ReentrantLock()

    /** Can be ahead of the published world, never behind a seed already handed to a writer. */
    @Volatile var durable: PaletteState
        private set

    init {
        if (Files.notExists(path)) {
            // Rebuilding from shard files could renumber IDs other shards (and clients) depend on.
            check(!hasShards) { "Shards exist but $path is missing; refusing to rebuild the global palette" }
            write(VmapPalette(emptyList(), emptyList()))
        }
        durable = openingVmap(path) { read() }
        durable.palette.blockStates.forEach(names.states::id)
        durable.palette.biomes.forEach(names.biomes::id)
    }

    fun covering(states: Collection<String>, biomes: Collection<String>): VmapPalette {
        val cur = durable
        val newStates = states.filterNot(cur.stateIds::contains)
        val newBiomes = biomes.filterNot(cur.biomeIds::contains)
        if (newStates.isEmpty() && newBiomes.isEmpty()) return cur.palette

        // Reserve IDs in encounter order. Never wait for the file lock while holding the names monitor.
        val (needStates, needBiomes) = synchronized(names) {
            newStates.forEach(names.states::id)
            newBiomes.forEach(names.biomes::id)
            names.states.strings.size to names.biomes.strings.size
        }
        return fileLock.withLock {
            val current = durable.palette
            if (current.blockStates.size >= needStates && current.biomes.size >= needBiomes) return current
            val target = synchronized(names) { VmapPalette(names.states.strings.toList(), names.biomes.strings.toList()) }
            write(target)
            val next = read()
            check(next.palette == target) { "Palette re-read mismatch" }
            durable = next
            next.palette
        }
    }

    private fun write(palette: VmapPalette) {
        val tmp = dir.resolve(".palette-${UUID.randomUUID()}.tmp")
        replaceVmap(path, tmp) {
            VmapStore.exclusive(tmp, dimension).putAll(emptyList(), Instant.now().epochSecond, palette)
        }
    }

    private fun read(): PaletteState = FileChannel.open(path, READ).use { ch ->
        val size = ch.size()
        val reader = VmapReader(size) { off, n -> ch.readAt(off, n) }
        val h = reader.readHeader()
        require(h.dimension == dimension) { "Wrong VMAP dimension: $path" }
        require(reader.readDirectory().isEmpty()) { "Palette VMAP must have an empty directory" }
        val (palette, packed) = reader.readPaletteWithFrame()
        PaletteState(palette, h.paletteRawSize, h.paletteCrc32, packed, size, Files.getLastModifiedTime(path).toMillis())
    }
}

internal class PaletteState(
    val palette: VmapPalette, rawSize: Int, crc32: Int, packed: ByteArray, val fileSize: Long, val updatedAt: Long,
) {
    val frame: ByteArray = le(ByteArray(PALETTE_FRAME_PREFIX + packed.size)).putInt(rawSize).putInt(crc32).put(packed).array()
    val etag: String = "\"" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(frame)) + "\""
    val liveBytes = VMAP_HEADER_SIZE + packed.size.toLong()
    val stateIds: Set<String> = HashSet(palette.blockStates)
    val biomeIds: Set<String> = HashSet(palette.biomes)
}
