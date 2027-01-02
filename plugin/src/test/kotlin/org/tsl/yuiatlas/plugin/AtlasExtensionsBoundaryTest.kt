package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.api.MarkerSetSpec
import org.tsl.yuiatlas.api.PoiMarker
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

class AtlasExtensionsBoundaryTest {
    @Test fun `providers already reading during close cannot expose the next enable`() {
        val entered = CountDownLatch(2)
        val resume = CountDownLatch(1)
        fun awaitNextEnable() {
            entered.countDown()
            check(resume.await(5, TimeUnit.SECONDS))
        }
        val api = AtlasExtensions(
            worlds = { awaitNextEnable(); setOf("new-world") },
            url = { awaitNextEnable(); "https://next.example" },
        )
        Executors.newFixedThreadPool(2).use { workers ->
            val ids = workers.submit<Set<String>> { api.worldIds() }
            val url = workers.submit<String?> { api.publicUrl() }
            try {
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                api.close()
            } finally {
                resume.countDown()
            }
            assertTrue(ids.get(5, TimeUnit.SECONDS).isEmpty())
            assertEquals(null, url.get(5, TimeUnit.SECONDS))
        }
    }

    @Test fun `late detach cannot remove a replacement listener and disable is terminal`() {
        val api = AtlasExtensions()
        val calls = mutableListOf<String>()
        val first: (String) -> Unit = { calls += "first:$it" }
        val second: (String) -> Unit = { calls += "second:$it" }
        api.attach(first)
        api.putMarkerSet("world", "a", MarkerSetSpec("a", "A"))
        val body = api.markerSets.body("world")
        api.attach(second)
        assertFalse(api.detach(first))
        assertSame(body, api.markerSets.body("world"))
        api.removeMarkerSet("world", "a")
        assertTrue(api.detach(second))
        api.putMarkerSet("world", "b", MarkerSetSpec("b", "B"))
        api.close()
        api.attach(first)
        assertFalse(api.detach(first), "a late runtime must not be retained after disable")
        assertEquals(listOf("first:world", "second:world"), calls)
        assertEquals(0, api.markerSets.size("world"))
    }

    @Test fun `encoded marker bytes are frozen and rejected replacements preserve the cached response`() {
        val events = mutableListOf<String>()
        val reg = MarkerSetRegistry { events += it }
        val markers = linkedMapOf("p" to PoiMarker("p", "P", null, -1.0, 64.0, 0.0))
        val spec = MarkerSetSpec("a", "A", "team", markers = markers)
        reg.put("world", "a", spec)
        markers.clear()
        val expected = """[{"id":"a","label":"A","owner":"team","toggleable":true,"defaultHidden":false,"sorting":0,"markers":[{"type":"poi","id":"p","label":"P","detail":null,"x":-1.0,"y":64.0,"z":0.0,"iconUrl":null,"iconAnchorX":16,"iconAnchorY":16,"minDistance":0.0,"maxDistance":null,"listed":true}]}]""".toByteArray()
        val before = reg.body("world")
        assertContentEquals(expected, before.bytes)
        assertEquals("\"${HttpEncoding.digestTag(expected)}\"", before.etag)
        assertFailsWith<IllegalArgumentException> {
            reg.put("world", "a", spec.copy(label = "x".repeat(MarkerSetRegistry.MAX_LABEL + 1)))
        }
        assertSame(before, reg.body("world"))
        assertEquals(listOf("world"), events)
        reg.put("world", "a", spec.copy(owner = "new"))
        reg.clearOwner("team")
        assertEquals(1, reg.size("world"))
        assertNotEquals(before.etag, reg.body("world").etag)
        reg.clearOwner("new")
        assertEquals("[]", reg.body("world").bytes.decodeToString())
        assertEquals(3, events.size)
    }

    @Test fun `manifest follows link membership not asset content or namespace prefixes`() {
        val web = WebExtensionRegistry()
        val bytes = byteArrayOf(1, 2)
        web.putAsset("road", "app", "application/javascript", bytes)
        web.addScript("road", "app")
        web.putAsset("roads", "app", "text/css", bytes)
        web.addStyle("roads", "app")
        val manifest = web.manifest()
        val before = requireNotNull(web.asset("road", "app"))
        val originalDigest = HttpEncoding.digestTag(before.contentType.toByteArray() + 0.toByte() + bytes)
        assertEquals("\"$originalDigest\"", before.etag)
        bytes[0] = 3
        assertContentEquals(byteArrayOf(1, 2), before.bytes)
        web.putAsset("road", "app", "text/javascript", bytes)
        assertNotEquals(before.etag, web.asset("road", "app")?.etag)
        assertSame(manifest, web.manifest())
        web.putAsset("road", "app", "text/css", bytes)
        val onlyRoads = """{"scripts":[],"styles":["/api/v1/ext/roads/app"]}"""
        assertEquals(onlyRoads, web.manifest())
        web.addStyle("road", "app")
        assertEquals("""{"scripts":[],"styles":["/api/v1/ext/roads/app","/api/v1/ext/road/app"]}""", web.manifest())
        web.unregister("road")
        assertEquals(onlyRoads, web.manifest())
    }
}
