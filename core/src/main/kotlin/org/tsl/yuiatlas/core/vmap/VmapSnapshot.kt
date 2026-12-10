package org.tsl.yuiatlas.core.vmap

import java.nio.ByteBuffer
import java.nio.channels.FileChannel

/** A raw HTTP representation; usable only inside its store.snapshot callback. */
class VmapSnapshot internal constructor(
    val length: Long, val etag: String, val updatedAt: Long, val header: VmapHeader,
    internal val fileEpoch: Long = 0L,
    private val range: (Long, Int) -> ByteArray,
) {
    fun read(offset: Long, size: Int): ByteArray {
        require(offset >= 0 && size >= 0 && offset <= length - size)
        return range(offset, size)
    }
}

internal fun FileChannel.readAt(offset: Long, size: Int): ByteArray {
    val buffer = ByteBuffer.allocate(size)
    while (buffer.hasRemaining()) require(read(buffer, offset + buffer.position()) > 0) { "Short VMAP file" }
    return buffer.array()
}
