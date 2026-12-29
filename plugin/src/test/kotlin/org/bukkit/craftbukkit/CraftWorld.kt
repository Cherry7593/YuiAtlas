package org.bukkit.craftbukkit

import io.papermc.paper.threadedregions.FakeLevel

/** Stand-in for FoliaRegionProbeTest; see FakeFolia.kt. */
class CraftWorld(private val level: FakeLevel) {
    fun getHandle() = level
}
