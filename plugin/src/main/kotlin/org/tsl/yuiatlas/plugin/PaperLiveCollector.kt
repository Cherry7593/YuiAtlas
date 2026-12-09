package org.tsl.yuiatlas.plugin

import io.papermc.paper.threadedregions.scheduler.ScheduledTask
import org.bukkit.GameMode
import org.bukkit.entity.Player
import org.bukkit.event.EventHandler
import org.bukkit.event.EventPriority
import org.bukkit.event.Listener
import org.bukkit.event.player.PlayerQuitEvent
import org.bukkit.potion.PotionEffectType
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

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
 */
class PaperLiveCollector(
    private val plugin: YuiAtlasPlugin,
    private val host: PaperRuntimeHost,
) : Listener {
    private val rounds = LiveRounds<ActiveAtlas>()

    @Volatile
    private var task: ScheduledTask? = null

    // Only touched on the global region thread.
    private var ticks = 0L

    fun start() {
        task?.cancel()
        task = plugin.server.globalRegionScheduler.runAtFixedRate(plugin, { tick() }, 20L, 1L)
    }

    fun stop() {
        task?.cancel()
        task = null
        rounds.reset()
    }

    private fun tick() {
        val active = host.active ?: return
        val live = active.config.live
        if (++ticks < live.intervalTicks) return
        ticks = 0

        val server = plugin.server
        val worldStates = active.worlds.uuidById.mapNotNull { (id, uuid) ->
            server.getWorld(uuid)?.let { LiveWorldState(id, it.time, it.hasStorm(), it.isThundering) }
        }
        val online = server.onlinePlayers.toList()
        val staleAfter = TimeUnit.MILLISECONDS.toNanos(maxOf(MIN_STALE_MS, live.playerUpdateIntervalMs * 4))
        val begun = rounds.begin(active, worldStates, online.map { it.uniqueId }, System.nanoTime(), staleAfter)
        begun.expired?.let(::publishAsync)
        val round = begun.round ?: return // previous round still waiting for lagging regions

        for (player in online) {
            val uuid = player.uniqueId
            val scheduled = try {
                player.scheduler.execute(
                    plugin,
                    { if (round.report(uuid, capture(player, active, live))) publishAsync(round) },
                    { if (round.report(uuid, null)) publishAsync(round) }, // retired: quit / removed
                    1L,
                )
            } catch (t: Throwable) {
                false
            }
            if (!scheduled && round.report(uuid, null)) publishAsync(round)
        }
        if (round.seal()) publishAsync(round)
    }

    /** Runs on the player's own thread. `null` = not shown (unmapped world, hidden, or failed). */
    private fun capture(player: Player, active: ActiveAtlas, live: LiveSettings): LivePlayer? = try {
        val id = active.worlds.id(player.world)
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

    private fun publishAsync(round: LiveRounds.Round<ActiveAtlas>) {
        try {
            plugin.server.asyncScheduler.runNow(plugin) { rounds.publish(round, ::applyToRuntime) }
        } catch (t: Throwable) {
            // Plugin disabling: nothing left to publish to.
        }
    }

    /** Called under the [LiveRounds] lock, so publications reach the runtime in round order. */
    private fun applyToRuntime(gen: ActiveAtlas, worlds: List<LiveWorldState>, players: List<LivePlayer>) {
        if (host.active !== gen) return
        val runtime = gen.runtime
        for (w in worlds) runtime.updateWorld(w.id, w.time, w.raining, w.thundering)
        runtime.updatePlayers(players)
    }

    @EventHandler(priority = EventPriority.MONITOR)
    fun onQuit(e: PlayerQuitEvent) {
        val uuid = e.player.uniqueId
        try {
            plugin.server.asyncScheduler.runNow(plugin) { rounds.quit(uuid, ::applyToRuntime) }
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
        private val pending: MutableSet<UUID> = ConcurrentHashMap.newKeySet<UUID>().apply {
            addAll(participants)
            add(SEAL)
        }
        private val results = ConcurrentHashMap<UUID, LivePlayer>()
        private val finished = AtomicBoolean()

        val isFinished: Boolean get() = finished.get()

        /** Records one participant; `true` exactly once, for the call that completed the round. */
        fun report(uuid: UUID, player: LivePlayer?): Boolean {
            if (player != null && uuid != SEAL && !finished.get() && uuid in pending) results[uuid] = player
            return pending.remove(uuid) && pending.isEmpty() && finished.compareAndSet(false, true)
        }

        /** Called by the starter after every participant was scheduled; `true` if that completed the round. */
        fun seal(): Boolean = report(SEAL, null)

        internal fun abandon(): Boolean = finished.compareAndSet(false, true)

        internal fun results(): Map<UUID, LivePlayer> = HashMap(results)
    }

    private class Shown<G : Any>(val gen: G, val players: List<LivePlayer>)

    private val lock = Any()
    private var seq = 0L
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
                if (current.gen === gen && now - current.startedAt < staleAfterNanos) return Begin(null, null)
                if (current.abandon()) expired = current
            }
            val round = Round(++seq, gen, worlds, participants, now)
            inFlight = round
            Begin(round, expired)
        }

    /** Hands [round]'s result to [sink] unless a newer round was already published. */
    fun publish(round: Round<G>, sink: (G, List<LiveWorldState>, List<LivePlayer>) -> Unit): Boolean =
        synchronized(lock) {
            if (round.id <= lastPublished) return false
            lastPublished = round.id
            val players = round.results()
                .filter { (uuid, _) -> (departed[uuid] ?: 0L) < round.id }
                .values.sortedBy { it.uuid }
            departed.values.removeIf { it <= round.id }
            shown = Shown(round.gen, players)
            sink(round.gen, round.worlds, players)
            true
        }

    /** Drops [uuid] from rounds still in flight and from the last published list. */
    fun quit(uuid: UUID, sink: (G, List<LiveWorldState>, List<LivePlayer>) -> Unit): Boolean =
        synchronized(lock) {
            if (seq > lastPublished) departed[uuid] = seq
            val last = shown ?: return false
            val key = uuid.toString()
            if (last.players.none { it.uuid == key }) return false
            val left = last.players.filter { it.uuid != key }
            shown = Shown(last.gen, left)
            sink(last.gen, emptyList(), left)
            true
        }

    fun reset() = synchronized(lock) {
        inFlight?.abandon()
        inFlight = null
        shown = null
        departed.clear()
    }

    private companion object {
        /** Starter's own slot; never a real player id. */
        val SEAL = UUID(0L, 0L)
    }
}
