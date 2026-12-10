package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.WorldMapStore

/** Thread-safe read-only data sources; the transport has no Bukkit dependencies. */
interface AtlasApi {
    fun meta(): String
    fun status(): String
    fun players(): String
    fun snapshot(): String
    fun markers(world: String): String?
    fun map(world: String): WorldMapStore?
    fun baked(): BakedAsset
}
