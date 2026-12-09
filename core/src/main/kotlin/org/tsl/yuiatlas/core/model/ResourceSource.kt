package org.tsl.yuiatlas.core.model

import java.io.Closeable
import java.nio.file.Files
import java.nio.file.Path
import java.util.zip.ZipFile

/** Read-only view over `assets/...` resources (client jar, resource pack zip/dir, or in-memory). */
interface ResourceSource : Closeable {
    val name: String

    /** Bytes for a `/`-separated path such as `assets/minecraft/textures/block/stone.png`, or null. */
    fun read(path: String): ByteArray?

    /** All file paths starting with [prefix]. */
    fun list(prefix: String): Set<String>

    override fun close() {}
}

class ZipResourceSource(path: Path) : ResourceSource {
    override val name: String = path.toString()
    private val zip = ZipFile(path.toFile())
    private val entries: Set<String> by lazy {
        val s = HashSet<String>()
        val e = zip.entries()
        while (e.hasMoreElements()) {
            val entry = e.nextElement()
            if (!entry.isDirectory) s += entry.name
        }
        s
    }

    override fun read(path: String): ByteArray? {
        val entry = zip.getEntry(path) ?: return null
        if (entry.isDirectory) return null
        return zip.getInputStream(entry).use { it.readBytes() }
    }

    override fun list(prefix: String): Set<String> = entries.filterTo(HashSet()) { it.startsWith(prefix) }

    override fun close() = zip.close()
}

class DirectoryResourceSource(private val root: Path) : ResourceSource {
    override val name: String = root.toString()

    override fun read(path: String): ByteArray? {
        val p = root.resolve(path).normalize()
        if (!p.startsWith(root.normalize()) || !Files.isRegularFile(p)) return null
        return Files.readAllBytes(p)
    }

    override fun list(prefix: String): Set<String> {
        if (!Files.isDirectory(root)) return emptySet()
        return Files.walk(root).use { s ->
            s.filter { Files.isRegularFile(it) }
                .map { root.relativize(it).toString().replace('\\', '/') }
                .filter { it.startsWith(prefix) }
                .toList()
                .toSet()
        }
    }
}

class MemoryResourceSource(override val name: String, private val files: Map<String, ByteArray>) : ResourceSource {
    override fun read(path: String): ByteArray? = files[path]
    override fun list(prefix: String): Set<String> = files.keys.filterTo(HashSet()) { it.startsWith(prefix) }
}

/**
 * Resource-pack overlay stack. `layers[0]` has the HIGHEST priority (top resource pack); the vanilla
 * client jar should be the last layer. A file is taken whole from the first layer containing it
 * (same as Minecraft: no JSON merging for models/blockstates).
 */
class LayeredResourceSource(val layers: List<ResourceSource>) : ResourceSource {
    override val name: String = layers.joinToString(" > ") { it.name }

    override fun read(path: String): ByteArray? {
        for (layer in layers) layer.read(path)?.let { return it }
        return null
    }

    override fun list(prefix: String): Set<String> = layers.flatMapTo(HashSet()) { it.list(prefix) }

    override fun close() {
        var first: Throwable? = null
        for (layer in layers) {
            try {
                layer.close()
            } catch (t: Throwable) {
                if (first == null) first = t
            }
        }
        first?.let { throw it }
    }
}

object ResourceSources {
    /** Directory -> [DirectoryResourceSource]; otherwise treated as zip/jar. */
    @JvmStatic
    fun open(path: Path): ResourceSource =
        if (Files.isDirectory(path)) DirectoryResourceSource(path) else ZipResourceSource(path)
}
