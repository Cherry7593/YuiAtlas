package org.tsl.yuiatlas.plugin

import io.papermc.paper.threadedregions.scheduler.ScheduledTask
import org.bukkit.GameMode
import org.bukkit.entity.Player
import org.bukkit.event.EventHandler
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.event.player.PlayerQuitEvent
import org.bukkit.potion.PotionEffectType
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Real-time players, time and weather for the web map.
 *
 * Folia-safe flow, one *round* per interval: the global-region timer reads world time/weather (global
 * state) and asks each online player's own entity scheduler to report its position into that round.
 * When every participant has reported (or was retired by its scheduler, e.g. it quit), the round is
 * published as one consistent result from the async scheduler, so no server thread ever waits on
 * another thread or on network IO. Each round is bound to the generation that started it; results are
 * dropped when that generation is no longer active, so a reload never leaks old positions into the new
 * generation. Positions therefore lag at most one interval (plus region lag).
 *
 * Rounds are keyed by the generation *number*, not the generation itself, and the one-shot entity-scheduler
 * callbacks capture only the round, the player and a tiny [CaptureSpec]: a task held back by a lagging or
 * unloading region never pins a closed runtime (stores, HTTP server) across a reload.
 */
class PaperLiveCollector(
    private val plugin: YuiAtlasPlugin,
    private val host: PaperRuntimeHost,
) : Listener {
    private val rounds = LiveRounds<Long>()
    private val owner = WeakReference(this)
    @Volatile private var captures = PendingFoliaTasks()

    @Volatile
    private var task: ScheduledTask? = null

    @Volatile
    private var running = false

    // Only touched on the global region thread.
    private var ticks = 0L

    /** What a player's own thread needs to build its [LivePlayer]; deliberately free of runtime references. */
    private class CaptureSpec(val idByUuid: Map<UUID, String>, val live: LiveSettings)

    fun start() {
        task?.cancel()
        if (captures.isClosed) captures = PendingFoliaTasks()
        running = true
        task = plugin.server.globalRegionScheduler.runAtFixedRate(plugin, { tick() }, 20L, 1L)
    }

    /** Idempotent; after it no round is started or published (late async publications are dropped). */
    fun stop() {
        running = false
        try {
            task?.cancel()
        } finally {
            task = null
            rounds.reset()
            captures.close()
        }
    }

    private fun tick() {
        if (!running) return
        val active = host.active ?: run {
            // A failed reload may leave the slot empty indefinitely. Retire the old batch once.
            if (rounds.reset()) expireCaptures()
            return
        }
        val live = active.config.live
        if (++ticks < live.intervalTicks) return
        ticks = 0

        val server = plugin.server
        val worldStates = active.worlds.uuidById.mapNotNull { (id, uuid) ->
            server.getWorld(uuid)?.let { LiveWorldState(id, it.time, it.hasStorm(), it.isThundering) }
        }
        // web.features.players=false: positions are not even collected.
        val online = if (active.config.web.ui.features.players) server.onlinePlayers.toList() else emptyList()
        val staleAfter = TimeUnit.MILLISECONDS.toNanos(maxOf(MIN_STALE_MS, live.playerUpdateIntervalMs * 4))
        val begun = rounds.begin(active.generation, worldStates, online.map { it.uniqueId }, System.nanoTime(), staleAfter)
        begun.expired?.let {
            expireCaptures()
            publishAsync(it)
        }
        val round = begun.round ?: return // previous round still waiting for lagging regions

        val spec = CaptureSpec(active.worlds.idByUuid, live)
        for (player in online) schedule(player, round, spec)
        if (round.seal()) publishAsync(round)
    }

    private fun expireCaptures() {
        try {
            captures.expire()
        } catch (e: Exception) {
            plugin.logger.warning("YuiAtlas could not cancel expired captures: ${e.javaClass.simpleName}")
        }
    }

    /** Separate function so the one-shot callbacks cannot capture anything of [tick]'s scope (generation, player list). */
    private fun schedule(player: Player, round: LiveRounds.Round<Long>, spec: CaptureSpec) {
        val uuid = player.uniqueId
        val collector = owner
        val scheduled = try {
            captures.schedule { done ->
                player.scheduler.run(
                    plugin,
                    {
                        val target = collector.get()
                        if (done() && target != null && target.running && !round.isFinished &&
                            round.report(uuid, target.capture(player, spec))) target.publishAsync(round)
                    },
                    { if (done() && round.report(uuid, null)) collector.get()?.publishAsync(round) },
                )
            }
        } catch (t: Throwable) {
            false
        }
        if (!scheduled && round.report(uuid, null)) publishAsync(round)
    }

    /** Runs on the player's own thread. `null` = not shown (unmapped world, hidden, or failed). */
    private fun capture(player: Player, spec: CaptureSpec): LivePlayer? = try {
        val live = spec.live
        val id = spec.idByUuid[player.world.uid]
        if (id == null || hidden(player, live)) null
        else {
            val loc = player.location
            LivePlayer(
                uuid = player.uniqueId.toString(),
                name = player.name,
                world = id,
                x = loc.x,
                y = loc.y,
                z = loc.z,
                yaw = loc.yaw,
                pitch = loc.pitch,
            )
        }
    } catch (t: Throwable) {
        null
    }

    private fun hidden(player: Player, live: LiveSettings): Boolean {
        if (live.hideSpectators && player.gameMode == GameMode.SPECTATOR) return true
        if (!live.hideVanished) return false
        return LiveVisibility.concealed(
            vanishedMetadata = player.getMetadata("vanished").any { it.asBoolean() },
            visibleByDefault = player.isVisibleByDefault,
            invisible = player.isInvisible || player.hasPotionEffect(PotionEffectType.INVISIBILITY),
        )
    }

    private fun publishAsync(round: LiveRounds.Round<Long>) {
        if (!running) return
        try {
            plugin.server.asyncScheduler.runNow(plugin) { rounds.publish(round, ::applyToRuntime) }
        } catch (t: Throwable) {
            // Plugin disabling: nothing left to publish to.
        }
    }

    /** Called under the [LiveRounds] lock, so publications reach the runtime in round order. */
    private fun applyToRuntime(gen: Long, worlds: List<LiveWorldState>, players: List<LivePlayer>) {
        if (!running) return
        val runtime = host.active?.takeIf { it.generation == gen }?.runtime ?: return
        for (w in worlds) runtime.updateWorld(w.id, w.time, w.raining, w.thundering)
        runtime.updatePlayers(players)
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onQuit(e: PlayerQuitEvent) {
        if (!running) return
        val uuid = e.player.uniqueId
        val through = rounds.latestRoundId
        try {
            plugin.server.asyncScheduler.runNow(plugin) { rounds.quit(uuid, ::applyToRuntime, through) }
        } catch (t: Throwable) {
            // Plugin disabling.
        }
    }

    private companion object {
        const val MIN_STALE_MS = 5_000L
    }
}

internal data class LiveWorldState(val id: String, val time: Long, val raining: Boolean, val thundering: Boolean)

/** Privacy rules for `live.hide-vanished`; Bukkit-free so they are unit-tested. */
internal object LiveVisibility {
    /**
     * A player is concealed when any vanish signal is present: the de-facto `vanished` metadata used by
     * vanish plugins, Paper's "not visible by default" flag, or invisibility (effect or entity flag).
     */
    fun concealed(vanishedMetadata: Boolean, visibleByDefault: Boolean, invisible: Boolean): Boolean =
        vanishedMetadata || !visibleByDefault || invisible
}

/**
 * Round bookkeeping for [PaperLiveCollector]. Thread-safe; all publication decisions and the sink call
 * happen under one lock, so a newer round is never overwritten by an older one.
 *
 * - A round completes when every participant reported (a position or `null`) and the starter sealed it.
 * - Only one round per generation is in flight; a newer one starts once it completes or after
 *   `staleAfterNanos` (the stale round is then published with what it has).
 * - Players that quit while a round was in flight are removed from that round's result and from the
 *   last published list.
 * - Generations are compared with `==` (a generation number is a fine key); after [reset] no round begun
 *   before it is ever published.
 */
internal class LiveRounds<G : Any> {
    class Begin<G : Any>(val round: Round<G>?, val expired: Round<G>?)

    class Round<G : Any> internal constructor(
        val id: Long,
        val gen: G,
        val worlds: List<LiveWorldState>,
        participants: Collection<UUID>,
        val startedAt: Long,
    ) {
        private val pending = participants.toHashSet()
        private val results = HashMap<UUID, LivePlayer>()
        private var sealed = false
        @Volatile var isFinished = false
            private set

        // Only bookkeeping is synchronized. Capture stays on the owning region, outside the lock.
        @Synchronized fun report(uuid: UUID, player: LivePlayer?): Boolean {
            if (isFinished || !pending.remove(uuid)) return false
            if (player != null) results[uuid] = player
            return sealed && pending.isEmpty() && finish()
        }

        @Synchronized fun seal(): Boolean {
            sealed = true
            return pending.isEmpty() && finish()
        }

        @Synchronized internal fun finish(): Boolean {
            if (isFinished) return false
            isFinished = true
            return true
        }

        /** The volatile finish flag publishes the now immutable results, even on expiry. */
        internal fun results(): Map<UUID, LivePlayer> {
            check(isFinished)
            return results
        }
    }

    private class Shown<G : Any>(val gen: G, val players: List<LivePlayer>)

    private val lock = Any()
    @Volatile var latestRoundId = 0L
        private set
    private var lastPublished = 0L
    private var inFlight: Round<G>? = null
    private var shown: Shown<G>? = null

    /** uuid -> newest round id that may still contain a stale result of that (departed) player. */
    private val departed = HashMap<UUID, Long>()

    fun begin(gen: G, worlds: List<LiveWorldState>, participants: Collection<UUID>, now: Long, staleAfterNanos: Long): Begin<G> =
        synchronized(lock) {
            val current = inFlight
            var expired: Round<G>? = null
            if (current != null && !current.isFinished) {
                if (current.gen == gen && now - current.startedAt < staleAfterNanos) return Begin(null, null)
                if (current.finish()) expired = current
            }
            val round = Round(++latestRoundId, gen, worlds, participants, now)
            inFlight = round
            Begin(round, expired)
        }

    /** Hands [round]'s result to [sink] unless a newer round was already published. */
    fun publish(round: Round<G>, sink: (G, List<LiveWorldState>, List<LivePlayer>) -> Unit): Boolean =
        synchronized(lock) {
            if (!round.isFinished || round.id <= lastPublished) return false
            lastPublished = round.id
            val players = round.results()
                .filter { (uuid, _) -> (departed[uuid] ?: 0L) < round.id }
                .values.sortedBy { it.uuid }
            departed.values.removeIf { it <= round.id }
            shown = Shown(round.gen, players)
            sink(round.gen, round.worlds, players)
            true
        }

    /** An async quit must not hide a reconnect sampled after the event. */
    fun quit(uuid: UUID, sink: (G, List<LiveWorldState>, List<LivePlayer>) -> Unit, through: Long = latestRoundId): Boolean =
        synchronized(lock) {
            if (lastPublished > through) return false
            if (through > lastPublished) departed[uuid] = maxOf(departed[uuid] ?: 0L, through)
            val last = shown ?: return false
            val key = uuid.toString()
            if (last.players.none { it.uuid == key }) return false
            val left = last.players.filter { it.uuid != key }
            shown = Shown(last.gen, left)
            sink(last.gen, emptyList(), left)
            true
        }

    /** True only on the transition from a sampled generation to idle. */
    fun reset(): Boolean = synchronized(lock) {
        val previous = inFlight ?: return false
        previous.finish()
        inFlight = null
        lastPublished = latestRoundId // late publications of rounds begun before the reset are dropped
        shown = null
        departed.clear()
        true
    }
}
