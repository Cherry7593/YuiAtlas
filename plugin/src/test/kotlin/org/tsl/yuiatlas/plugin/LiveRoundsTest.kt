package org.tsl.yuiatlas.plugin

import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class LiveRoundsTest {
    private class Gen(val name: String)

    private data class Published(val gen: Gen, val worlds: List<LiveWorldState>, val players: List<LivePlayer>)

    private val out = ArrayList<Published>()
    private val sink: (Gen, List<LiveWorldState>, List<LivePlayer>) -> Unit = { g, w, p -> out += Published(g, w, p) }

    private val alice = UUID(1, 1)
    private val bob = UUID(2, 2)
    private val world = listOf(LiveWorldState("overworld", 1000, raining = false, thundering = false))
    private val stale = 1_000_000_000L

    private fun player(uuid: UUID, x: Double = 0.0, world: String = "overworld") =
        LivePlayer(uuid.toString(), "p$x", world, x, 64.0, 0.0, 0f, 0f)

    @Test
    fun `round completes only after every participant and the seal`() {
        val rounds = LiveRounds<Gen>()
        val gen = Gen("g1")
        val round = rounds.begin(gen, world, listOf(alice, bob), 0, stale).round!!
        assertFalse(round.report(alice, player(alice, 1.0)))
        assertFalse(round.seal())
        assertTrue(round.report(bob, null), "the last report completes the round") // hidden / retired
        assertFalse(round.report(bob, player(bob)), "duplicate reports are ignored")

        assertTrue(rounds.publish(round, sink))
        val p = out.single()
        assertSame(gen, p.gen)
        assertEquals(world, p.worlds)
        assertEquals(listOf(player(alice, 1.0)), p.players)
    }

    @Test
    fun `seal is independent of participant ids and an unfinished round cannot be published`() {
        val rounds = LiveRounds<Gen>()
        val zero = UUID(0, 0)
        val round = rounds.begin(Gen("g"), world, listOf(zero), 0, stale).round!!
        assertFalse(round.seal())
        assertFalse(rounds.publish(round, sink))
        assertTrue(round.report(zero, player(zero)))
        assertFalse(round.seal())
        assertTrue(rounds.publish(round, sink))
        assertEquals(listOf(player(zero)), out.single().players)
    }

    @Test
    fun `racing reports and expiry freeze exactly one result`() {
        val rounds = LiveRounds<Gen>()
        val gen = Gen("g")
        Executors.newFixedThreadPool(3).use { workers ->
            repeat(50) { i ->
                val round = rounds.begin(gen, world, listOf(alice), i.toLong(), 0).round!!
                round.seal()
                val start = CountDownLatch(1)
                val attempts = listOf(player(alice, 1.0), player(alice, 2.0), null).map { result ->
                    workers.submit<Boolean> {
                        start.await()
                        if (result == null) round.finish() else round.report(alice, result)
                    } to result
                }
                start.countDown()
                val winner = attempts.single { it.first.get(2, TimeUnit.SECONDS) }.second
                assertTrue(rounds.publish(round, sink))
                assertEquals(listOfNotNull(winner), out.last().players)
            }
        }
    }

    @Test
    fun `delayed quit does not erase a reconnect in a newer round`() {
        val rounds = LiveRounds<Gen>()
        val gen = Gen("g")
        val old = rounds.begin(gen, world, listOf(alice), 0, stale).round!!
        old.report(alice, player(alice))
        old.seal()
        val through = rounds.latestRoundId
        val next = rounds.begin(gen, world, listOf(alice), 1, stale).round!!
        assertFalse(rounds.quit(alice, sink, through))
        assertTrue(rounds.publish(old, sink))
        assertTrue(out.single().players.isEmpty())
        next.report(alice, player(alice, 7.0))
        next.seal()
        assertTrue(rounds.publish(next, sink))
        assertFalse(rounds.quit(alice, sink, through))
        assertEquals(listOf(player(alice, 7.0)), out.last().players)
    }

    @Test
    fun `empty round completes on seal`() {
        val rounds = LiveRounds<Gen>()
        val round = rounds.begin(Gen("g"), world, emptyList(), 0, stale).round!!
        assertTrue(round.seal())
        assertTrue(rounds.publish(round, sink))
        assertEquals(emptyList(), out.single().players)
    }

    @Test
    fun `only one round per generation is in flight until it goes stale`() {
        val rounds = LiveRounds<Gen>()
        val gen = Gen("g")
        val first = rounds.begin(gen, world, listOf(alice, bob), 0, stale).round!!
        first.seal()
        first.report(alice, player(alice, 5.0))

        val blocked = rounds.begin(gen, world, listOf(alice), stale - 1, stale)
        assertNull(blocked.round)
        assertNull(blocked.expired)

        val next = rounds.begin(gen, world, listOf(alice), stale, stale)
        assertNotNull(next.round)
        val expired = assertNotNull(next.expired)
        assertSame(first, expired)
        assertFalse(first.report(bob, player(bob)), "an expired round accepts no more results")
        assertTrue(rounds.publish(expired, sink))
        assertEquals(listOf(player(alice, 5.0)), out.single().players, "stale round is published with what it has")
    }

    @Test
    fun `a new generation supersedes the in-flight round of the old one`() {
        val rounds = LiveRounds<Gen>()
        val old = Gen("old")
        val new = Gen("new")
        val oldRound = rounds.begin(old, world, listOf(alice), 0, stale).round!!
        oldRound.seal()

        val begun = rounds.begin(new, world, listOf(alice), 1, stale)
        assertSame(oldRound, begun.expired)
        val newRound = begun.round!!
        assertSame(new, newRound.gen)
        newRound.report(alice, player(alice, 9.0))
        assertTrue(newRound.seal())
        assertTrue(rounds.publish(newRound, sink))
        // The old round arrives late: rejected because a newer round was already published.
        assertFalse(rounds.publish(oldRound, sink))
        assertEquals(listOf(new), out.map { it.gen })
    }

    @Test
    fun `older round never overwrites a newer published one`() {
        val rounds = LiveRounds<Gen>()
        val gen = Gen("g")
        val r1 = rounds.begin(gen, world, emptyList(), 0, stale).round!!
        r1.seal()
        val r2 = rounds.begin(gen, world, emptyList(), 1, stale).round!!
        r2.seal()
        assertTrue(rounds.publish(r2, sink))
        assertFalse(rounds.publish(r1, sink))
        assertEquals(1, out.size)
    }

    @Test
    fun `player who quit mid-round is not resurrected by that round`() {
        val rounds = LiveRounds<Gen>()
        val gen = Gen("g")
        val r1 = rounds.begin(gen, world, listOf(alice, bob), 0, stale).round!!
        r1.report(alice, player(alice, 1.0))
        r1.report(bob, player(bob, 2.0))
        r1.seal()
        rounds.publish(r1, sink)
        assertEquals(2, out.last().players.size)

        val r2 = rounds.begin(gen, world, listOf(alice, bob), 1, stale).round!!
        r2.report(alice, player(alice, 3.0)) // captured before alice quit
        assertTrue(rounds.quit(alice, sink), "quit removes alice from the published list at once")
        assertEquals(listOf(player(bob, 2.0)), out.last().players)
        r2.report(bob, player(bob, 4.0))
        r2.seal()
        rounds.publish(r2, sink)
        assertEquals(listOf(player(bob, 4.0)), out.last().players)

        // Alice rejoins: later rounds show her again.
        val r3 = rounds.begin(gen, world, listOf(alice), 2, stale).round!!
        r3.report(alice, player(alice, 7.0))
        r3.seal()
        rounds.publish(r3, sink)
        assertEquals(listOf(player(alice, 7.0)), out.last().players)
    }

    @Test
    fun `hide-vanished conceals every vanish signal`() {
        assertFalse(LiveVisibility.concealed(vanishedMetadata = false, visibleByDefault = true, invisible = false))
        assertTrue(LiveVisibility.concealed(vanishedMetadata = true, visibleByDefault = true, invisible = false))
        assertTrue(LiveVisibility.concealed(vanishedMetadata = false, visibleByDefault = false, invisible = false))
        assertTrue(LiveVisibility.concealed(vanishedMetadata = false, visibleByDefault = true, invisible = true))
    }

    @Test
    fun `quit of a player that is not shown publishes nothing`() {
        val rounds = LiveRounds<Gen>()
        assertFalse(rounds.quit(alice, sink))
        assertTrue(out.isEmpty())
    }

    @Test
    fun `round begun before a reset is never published afterwards`() {
        val rounds = LiveRounds<Gen>()
        val gen = Gen("g")
        val round = rounds.begin(gen, world, listOf(alice), 0, stale).round!!
        rounds.reset() // collector stopped (plugin disabling) while the round was in flight
        round.report(alice, player(alice)) // late entity-scheduler callback
        round.seal()
        assertFalse(rounds.publish(round, sink))
        assertTrue(out.isEmpty())
        assertFalse(rounds.quit(alice, sink))

        // A round started after the reset publishes normally.
        val next = rounds.begin(gen, world, emptyList(), 1, stale).round!!
        assertTrue(next.seal())
        assertTrue(rounds.publish(next, sink))
        assertEquals(1, out.size)
    }

    @Test
    fun `generation numbers are valid keys`() {
        val rounds = LiveRounds<Long>()
        val published = ArrayList<Long>()
        // Outside the Long cache, so each call boxes a distinct object: equality, not identity, must match.
        val first = rounds.begin(7_000L, world, listOf(alice), 0, stale).round!!
        assertNull(rounds.begin(7_000L, world, listOf(alice), 1, stale).round, "same generation: round still in flight")
        assertFalse(first.report(alice, player(alice))) // the starter's seal is still pending
        assertTrue(first.seal())
        assertTrue(rounds.publish(first) { g, _, _ -> published += g })
        assertEquals(listOf(7_000L), published)
    }
}
