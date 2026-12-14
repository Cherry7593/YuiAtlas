package org.tsl.yuiatlas.core.vmap

import java.nio.ByteBuffer
import java.nio.channels.FileChannel

/** A raw HTTP representation; usable only inside its store.snapshot callback. */
class VmapSnapshot internal constructor(
    val length: Long, val etag: String, val updatedAt: Long, val header: VmapHeader,
    internal val fileEpoch: Long = 0L,
    private val range: (Long, ByteArray, Int, Int) -> Unit,
) {
    fun read(offset: Long, size: Int): ByteArray {
        require(offset >= 0 && size >= 0 && offset <= length - size)
        return ByteArray(size).also { range(offset, it, 0, size) }
    }

    /** Fill exactly one slice of a caller-owned response or scratch buffer. */
    fun readInto(offset: Long, dest: ByteArray, start: Int, size: Int) {
        require(offset >= 0 && size >= 0 && offset <= length - size)
        require(start >= 0 && start <= dest.size - size)
        range(offset, dest, start, size)
    }
}

internal fun FileChannel.readIntoAt(offset: Long, dest: ByteArray, start: Int, size: Int) {
    val buffer = ByteBuffer.wrap(dest, start, size)
    while (buffer.hasRemaining()) require(read(buffer, offset + (buffer.position() - start)) > 0) { "Short VMAP file" }
}

internal fun FileChannel.readAt(offset: Long, size: Int): ByteArray =
    ByteArray(size).also { readIntoAt(offset, it, 0, size) }
