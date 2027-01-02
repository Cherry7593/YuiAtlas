package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.vmap.WorldMapStore

/** Thread-safe read-only data sources; the transport has no Bukkit dependencies. */
interface AtlasApi {
    fun meta(): String
    fun status(): String
    fun players(): String

    /** Latest published server health (JSON object); null disables `/api/v1/health` (404). Must not sample. */
    fun health(): String? = null
    fun snapshot(): String
    fun markers(world: String): String?
    fun map(world: String): WorldMapStore?
    fun baked(): BakedAsset

    /** Registered marker sets of a configured world (JSON array); null for an unknown world. */
    fun markerSets(world: String): ExtensionBody? = null

    /** `/api/v1/ext/manifest.json` body. */
    fun extManifest(): String = """{"scripts":[],"styles":[]}"""

    /** A registered web extension asset, or null. */
    fun extAsset(namespace: String, path: String): ExtensionBody? = null

    /** 2D overview tile generator (`/overview`); null disables the route (404). */
    fun overview(): OverviewService? = null

    /** Structure and biome search; null while it is switched off (404). */
    fun explorer(): ExplorerService? = null
}

/** An immutable response body with its quoted strong ETag and Content-Type header value. */
class ExtensionBody(val bytes: ByteArray, val etag: String, val contentType: String)
