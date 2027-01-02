package org.tsl.yuiatlas.plugin

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Cooldown for superchunks whose live render keeps failing (typically an unreadable `.mca` entry, which fails
 * the same way until the chunk is saved again).
 *
 * The first failure retries on the next flush; every further consecutive one waits longer ([DELAYS]). Waiting
 * keys are parked here, outside the dirty queue, so they cost no captures and no disk reads. A new dirty mark
 * may mean that the chunk is readable again, so it shortens the wait to [MARKED_DELAY] after the last attempt,
 * but it never resets the streak: a busy farm next to a broken chunk must not bring back a retry per flush.
 *
 * [mark], [snapshot] and the sizes may be used from any thread, everything else only from the flush thread. A key with a
 * streak is always queued, being rendered or parked, so nothing outlives the retry that finally succeeds.
 */
internal class LiveRetryBackoff(private val clock: () -> Long) {
    private class Parked(since: Long, delay: Long) {
        val expedited = since + minOf(delay, MARKED_DELAY)
        @Volatile var due = since + delay
    }

    private class Streak(var failures: Int, var reason: String, var warnedAt: Long)

    /** Wait before the next attempt (0 = next flush) and whether this failure is worth a log line. */
    class Decision(val delayMillis: Long, val failures: Int, val warn: Boolean)

    private val parked = ConcurrentHashMap<DirtySuperChunkQueue.Key, Parked>()
    private val byWorld = ConcurrentHashMap<String, AtomicInteger>()
    private val nextDue = AtomicLong(Long.MAX_VALUE)
    private val streaks = ConcurrentHashMap<DirtySuperChunkQueue.Key, Streak>()
    private var closed = false

    val size: Int get() = parked.size
    fun sizeOf(world: String): Int = byWorld[world]?.get() ?: 0

    /** Waiting keys without releasing them. */
    fun snapshot(): Set<DirtySuperChunkQueue.Key> = parked.keys.toSet()

    /** Notes a new dirty mark; `false` when [key] is not waiting and belongs in the dirty queue. */
    fun mark(key: DirtySuperChunkQueue.Key): Boolean {
        val entry = parked[key] ?: return false
        // Region threads never take the maintenance lock. Racing marks only move the same deadline earlier.
        if (entry.due > entry.expedited) {
            entry.due = entry.expedited
            nextDue.accumulateAndGet(entry.expedited, ::minOf)
        }
        return true
    }

    /** Removes and returns the keys whose wait is over. Their streak continues until [succeeded]. */
    @Synchronized
    fun takeDue(): List<DirtySuperChunkQueue.Key> {
        if (parked.isEmpty()) return emptyList()
        val now = clock()
        if (now < nextDue.get()) return emptyList()
        // Reset BEFORE scanning: a concurrent mark is either observed here or lowers the next wake-up.
        nextDue.set(Long.MAX_VALUE)
        var next = Long.MAX_VALUE
        val ready = ArrayList<DirtySuperChunkQueue.Key>()
        parked.forEach { key, entry ->
            val due = entry.due
            if (due <= now) ready += key else next = minOf(next, due)
        }
        for (key in ready) {
            parked.remove(key)
            byWorld.getValue(key.world).decrementAndGet()
        }
        nextDue.accumulateAndGet(next, ::minOf)
        return ready
    }

    /** Records a failed attempt and parks [key] unless it may retry on the next flush; `null` once closed. */
    fun failed(key: DirtySuperChunkQueue.Key, reason: String): Decision? = record(key, reason, clock())

    @Synchronized
    private fun record(key: DirtySuperChunkQueue.Key, reason: String, now: Long): Decision? {
        if (closed) return null
        val streak = streaks[key]
        val failures = (streak?.failures ?: 0) + 1
        val delay = DELAYS[minOf(failures, DELAYS.size) - 1]
        // Every step of the ladder is logged once; at its end only a new reason or an hour of silence is.
        val warn = streak == null || failures <= DELAYS.size || reason != streak.reason || now - streak.warnedAt >= DELAYS.last()
        streaks[key] = Streak(failures, reason, if (warn) now else streak.warnedAt)
        if (delay > 0) {
            val entry = Parked(now, delay)
            if (parked.put(key, entry) == null) byWorld.computeIfAbsent(key.world) { AtomicInteger() }.incrementAndGet()
            nextDue.accumulateAndGet(entry.due, ::minOf)
        }
        return Decision(delay, failures, warn)
    }

    fun succeeded(key: DirtySuperChunkQueue.Key) {
        streaks.remove(key)
    }

    /**
     * Drops all state for good and returns the keys that were still waiting: a flush that outlives the bounded
     * shutdown wait cannot add any again.
     */
    @Synchronized
    fun close(): Set<DirtySuperChunkQueue.Key> {
        closed = true
        val waiting = snapshot()
        parked.clear()
        byWorld.clear()
        streaks.clear()
        return waiting
    }

    companion object {
        private const val MINUTE = 60_000L
        val DELAYS = longArrayOf(0, 1 * MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE)
        const val MARKED_DELAY = 5 * MINUTE
    }
}
