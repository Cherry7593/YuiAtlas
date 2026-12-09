package org.tsl.yuiatlas.plugin

import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class MarkerStoreTest {
    private val root: Path = Files.createTempDirectory("marker-store-test")
    private val file: Path = root.resolve("sub/markers.json")
    private val events = ArrayList<String>()

    @AfterTest
    fun cleanup() {
        Files.walk(root).use { s -> s.sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) } }
    }

    private fun store() = MarkerStore(file) { events += it }

    @Test
    fun `add list remove per world and notify`() {
        val s = store()
        val a = s.add("world", "  Home ", 1.5, 64.0, -3.25)
        val b = s.add("nether", "Fort", 0.0, 70.0, 0.0)
        assertEquals(Marker(a.id, "Home", 1.5, 64.0, -3.25), a)
        assertEquals(listOf(a), s.list("world"))
        assertEquals(listOf(b), s.list("nether"))
        assertTrue(s.list("end").isEmpty())
        assertNull(s.remove("world", "missing"))
        assertNull(s.remove("nether", a.id))
        assertEquals(a, s.remove("world", a.id))
        assertTrue(s.list("world").isEmpty())
        assertEquals(listOf("world", "nether", "world"), events)
    }

    @Test
    fun `ids are unique`() {
        val s = store()
        val ids = (1..200).map { s.add("w", "m$it", 0.0, 0.0, 0.0).id }.toSet()
        assertEquals(200, ids.size)
    }

    @Test
    fun `persists across instances with special characters`() {
        val s = store()
        val m = s.add("my world", "a\\b\tc d", 1e10, -0.5, 3.0)
        s.add("w2", "two", 1.0, 2.0, 3.0)
        val again = store()
        assertEquals(listOf(m), again.list("my world"))
        assertEquals(1, again.list("w2").size)
        Files.list(file.parent).use { st -> assertTrue(st.noneMatch { it.fileName.toString().endsWith(".tmp") }) }
    }

    @Test
    fun `removal is persisted`() {
        val s = store()
        val m = s.add("w", "x", 0.0, 0.0, 0.0)
        s.remove("w", m.id)
        assertTrue(store().list("w").isEmpty())
    }

    @Test
    fun `rejects invalid input without notifying`() {
        val s = store()
        assertFailsWith<IllegalArgumentException> { s.add("", "x", 0.0, 0.0, 0.0) }
        assertFailsWith<IllegalArgumentException> { s.add("w", "   ", 0.0, 0.0, 0.0) }
        assertFailsWith<IllegalArgumentException> { s.add("w", "a\nb", 0.0, 0.0, 0.0) }
        assertFailsWith<IllegalArgumentException> { s.add("w", "x".repeat(65), 0.0, 0.0, 0.0) }
        assertFailsWith<IllegalArgumentException> { s.add("w", "x", Double.NaN, 0.0, 0.0) }
        assertFailsWith<IllegalArgumentException> { s.add("w", "x", 0.0, Double.POSITIVE_INFINITY, 0.0) }
        assertTrue(events.isEmpty())
        assertTrue(s.list("w").isEmpty())
    }

    @Test
    fun `corrupt file is quarantined and store starts empty`() {
        Files.createDirectories(file.parent)
        Files.writeString(file, "garbage\nnot a marker file")
        val s = store()
        assertTrue(s.list("w").isEmpty())
        assertTrue(Files.exists(file.resolveSibling("markers.json.corrupt")))
        s.add("w", "ok", 0.0, 0.0, 0.0)
        assertEquals(1, store().list("w").size)
    }

    @Test
    fun `file is real json`() {
        store().add("w", "a\"b\\c", 1.0, 2.0, 3.0)
        val root = com.google.gson.JsonParser.parseString(Files.readString(file)).asJsonObject
        assertEquals("a\"b\\c", root.getAsJsonObject("worlds").getAsJsonArray("w")[0].asJsonObject.get("label").asString)
    }

    @Test
    fun `bad lines are skipped but good lines survive`() {
        Files.createDirectories(file.parent)
        Files.writeString(
            file,
            """{"format":"yuiatlas-markers","version":1,"worlds":{"w":[
            {"id":"id1","label":"good","x":1.0,"y":2.0,"z":3.0},
            {"id":"id2","label":"bad","x":"x","y":2,"z":3},
            "broken"]}}""",
        )
        assertEquals(listOf(Marker("id1", "good", 1.0, 2.0, 3.0)), store().list("w"))
    }

    @Test
    fun `save failure rolls back memory`() {
        // 目标路径被目录占据，导致原子替换失败
        Files.createDirectories(file.resolve("blocker"))
        val s = MarkerStore(file) { events += it }
        assertFailsWith<IllegalStateException> { s.add("w", "x", 0.0, 0.0, 0.0) }
        assertTrue(s.list("w").isEmpty())
        assertTrue(events.isEmpty())
    }
}
