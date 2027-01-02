package org.tsl.yuiatlas.plugin

import net.kyori.adventure.text.Component
import net.kyori.adventure.text.event.ClickEvent
import net.kyori.adventure.text.event.HoverEvent
import net.kyori.adventure.text.format.NamedTextColor
import net.kyori.adventure.text.format.TextDecoration
import org.bukkit.command.BlockCommandSender
import org.bukkit.command.Command
import org.bukkit.command.CommandSender
import org.bukkit.command.ProxiedCommandSender
import org.bukkit.command.TabExecutor
import org.bukkit.entity.Entity
import org.bukkit.entity.Player
import org.bukkit.plugin.Plugin
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.logging.Level

/**
 * `/yuiatlas` (alias `/atlas`).
 *
 * Threading:
 * - Bukkit state (player world / position, world lookup by name) is read on the calling thread, which on
 *   Folia is the sender's own region thread (global region thread for the console).
 * - Commands that act on a generation (`render`, `compact`, `marker`, `explorer scan|stop`) run on the host's lifecycle thread
 *   via [PaperRuntimeHost.withActive]; they resolve the world against the generation active *there*, so
 *   they never write through a generation that a reload has already replaced (e.g. an old
 *   `markers.json` overwriting what the new generation loaded). Read-only `status` uses the async
 *   scheduler.
 * - Replies produced off the calling thread go through [commandReply], which hands them back to the thread
 *   owning the sender (entity scheduler for players, region of the command block, directly for the
 *   console) and drops them when the sender is gone.
 *
 * Every player-visible text comes from [AtlasMessages]; failures without a defined message are logged
 * to the console only. Usage errors and unknown subcommands show the help list.
 */
class PaperCommands(
    private val plugin: YuiAtlasPlugin,
    private val host: PaperRuntimeHost,
) : TabExecutor {

    override fun onCommand(sender: CommandSender, command: Command, label: String, args: Array<out String>): Boolean {
        if (!sender.hasPermission(PERM_USE)) {
            error(sender, AtlasMessages.NO_PERMISSION)
            return true
        }
        val sub = AtlasSubcommand.parse(args.firstOrNull())
        if (sub == null) {
            help(sender)
            return true
        }
        if (sub.adminOnly && !sender.hasPermission(PERM_ADMIN)) {
            error(sender, AtlasMessages.NO_PERMISSION)
            return true
        }
        when (sub) {
            AtlasSubcommand.LINK -> link(sender)
            AtlasSubcommand.STATUS -> status(sender)
            AtlasSubcommand.RELOAD -> reload(sender)
            AtlasSubcommand.RENDER, AtlasSubcommand.COMPACT -> worldAction(sender, args.drop(1), render = sub == AtlasSubcommand.RENDER)
            AtlasSubcommand.MARKER -> marker(sender, args.drop(1))
            AtlasSubcommand.EXPLORER -> explorer(sender, args.drop(1))
        }
        return true
    }

    private fun help(sender: CommandSender) {
        val lines = AtlasMessages.help(sender.hasPermission(PERM_ADMIN))
        sender.sendMessage(Component.text(lines.first(), NamedTextColor.AQUA))
        for (line in lines.drop(1)) info(sender, line)
    }

    /** Fully synchronous on the player's own thread. */
    private fun link(sender: CommandSender) {
        if (sender !is Player) {
            error(sender, AtlasMessages.PLAYER_ONLY)
            return
        }
        val world = sender.world
        val active = host.active
        if (active == null) {
            error(sender, AtlasMessages.worldNotFound(world.name))
            return
        }
        val publicUrl = active.config.web.publicUrl
        if (publicUrl.isBlank()) {
            error(sender, AtlasMessages.PUBLIC_URL_MISSING)
            return
        }
        val id = active.worlds.id(world)
        if (id == null) {
            error(sender, AtlasMessages.worldNotFound(world.name))
            return
        }
        val loc = sender.location
        val url = AtlasMessages.mapLink(publicUrl, id, loc.x, loc.y, loc.z)
        sender.sendMessage(
            Component.text(AtlasMessages.LINK_TEXT, NamedTextColor.AQUA)
                .decorate(TextDecoration.UNDERLINED)
                .clickEvent(ClickEvent.openUrl(url))
                .hoverEvent(HoverEvent.showText(Component.text(AtlasMessages.LINK_HOVER, NamedTextColor.GRAY))),
        )
    }

    private fun status(sender: CommandSender) {
        async(sender) {
            val header = Component.text(AtlasMessages.STATUS_HEADER, NamedTextColor.AQUA)
            val active = host.active
                ?: return@async listOf(header, infoLine(AtlasMessages.webStatus(running = false, port = host.configuredPort, wsCount = 0, queueSize = 0)))
            val runtime = active.runtime
            val web = active.config.web
            val running = web.enabled && runtime.localPort > 0
            val port = if (running) runtime.localPort else web.port
            val progress = runtime.pipeline.progress()
            val scans = progress.worlds.associateBy { it.id }
            val lines = mutableListOf<Component>(header)
            lines += infoLine(AtlasMessages.webStatus(running, port, if (running) runtime.wsCount else 0, progress.queueSize))
            for (s in runtime.worldStats()) {
                lines += infoLine(AtlasMessages.worldStatus(s.displayName, s.superChunkCount.toLong(), s.fileSize, s.generation))
                val scan = scans[s.id]
                if (scan != null && scan.scanState == "scanning") {
                    lines += infoLine(AtlasMessages.scanProgress(scan.scanRegionsDone, scan.scanRegionsTotal, scan.scanPercent))
                }
            }
            lines
        }
    }

    private fun reload(sender: CommandSender) {
        val requester = try { sender.name } catch (_: Exception) { "<unknown>" }
        val reply = commandReply(sender, plugin, host.pendingTasks)
        // World info must be read on the global region thread (Folia) / main thread (Paper).
        plugin.server.globalRegionScheduler.execute(plugin) {
            val future = try {
                host.start()
            } catch (t: Throwable) {
                plugin.logger.log(Level.SEVERE, "YuiAtlas reload failed", t)
                return@execute
            }
            // Completes on the lifecycle thread; reply() moves the message to the sender's thread.
            future.whenComplete { active, t ->
                if (t == null && active != null) reply(listOf(successLine(AtlasMessages.RELOADED)))
                else plugin.logger.warning("YuiAtlas reload requested by $requester failed; see the error above")
            }
        }
    }

    private fun worldAction(sender: CommandSender, args: List<String>, render: Boolean) {
        val arg = args.firstOrNull()
        if (arg == null) {
            help(sender)
            return
        }
        val target = WorldRef.byArg(arg, plugin.server.getWorld(arg)?.uid)
        onGeneration(sender) { active ->
            val ids = active?.let { resolveWorlds(it, target) }.orEmpty()
            if (active == null || ids.isEmpty()) return@onGeneration listOf(errorLine(AtlasMessages.worldNotFound(arg)))
            val pipeline = active.runtime.pipeline
            ids.map { id ->
                val name = worldName(active, id)
                if (render) {
                    if (pipeline.scan(id)) successLine(AtlasMessages.scanStarted(name))
                    else errorLine(AtlasMessages.scanBusy(name))
                } else {
                    if (pipeline.compact(id)) successLine(AtlasMessages.compactQueued(name))
                    else errorLine(AtlasMessages.worldNotFound(name))
                }
            }
        }
    }

    private fun explorer(sender: CommandSender, args: List<String>) {
        when (args.firstOrNull()?.lowercase(Locale.ROOT)) {
            "status" -> async(sender) { withExplorer(host.active) { _, explorer -> explorerStatus(explorer) } }
            "scan" -> {
                val arg = args.getOrNull(1) ?: ALL
                val target = WorldRef.byArg(arg, plugin.server.getWorld(arg)?.uid)
                onGeneration(sender) { generation ->
                    withExplorer(generation) { active, explorer ->
                        val ids = resolveWorlds(active, target)
                        when {
                            ids.isEmpty() -> listOf(errorLine(AtlasMessages.worldNotFound(arg)))
                            explorer.scan(ids) -> ids.map { successLine(AtlasMessages.explorerScanStarted(worldName(active, it))) }
                            else -> listOf(errorLine(AtlasMessages.EXPLORER_BUSY))
                        }
                    }
                }
            }
            "stop" -> onGeneration(sender) { generation ->
                withExplorer(generation) { _, explorer ->
                    listOf(if (explorer.stop()) successLine(AtlasMessages.EXPLORER_STOPPED) else infoLine(AtlasMessages.EXPLORER_IDLE))
                }
            }
            else -> help(sender)
        }
    }

    private fun withExplorer(active: ActiveAtlas?, action: (ActiveAtlas, ExplorerService) -> List<Component>): List<Component> {
        if (active == null) return listOf(errorLine(AtlasMessages.STARTING))
        val explorer = active.runtime.explorer() ?: return listOf(errorLine(AtlasMessages.EXPLORER_DISABLED))
        return action(active, explorer)
    }

    private fun explorerStatus(explorer: ExplorerService): List<Component> {
        val lines = mutableListOf<Component>(Component.text(AtlasMessages.EXPLORER_STATUS_HEADER, NamedTextColor.AQUA))
        for (s in explorer.status()) {
            val totals = s.totals
            if (totals == null) {
                lines += errorLine(AtlasMessages.explorerUnavailable(s.world))
                continue
            }
            lines += infoLine(AtlasMessages.explorerWorld(s.world, totals.regions, totals.structures, totals.structureTypes, totals.biomeTypes))
            when (s.state) {
                ExplorerWorldStatus.State.SCANNING -> lines += infoLine(AtlasMessages.scanProgress(s.regionsDone, s.regionsTotal,
                    if (s.regionsTotal == 0) 0.0 else s.regionsDone * 100.0 / s.regionsTotal))
                ExplorerWorldStatus.State.QUEUED -> lines += infoLine(AtlasMessages.EXPLORER_QUEUED)
                ExplorerWorldStatus.State.IDLE -> {}
            }
            if (!s.complete) lines += infoLine(AtlasMessages.EXPLORER_INCOMPLETE)
            if (totals.damagedRegions > 0) lines += errorLine(AtlasMessages.explorerDamaged(totals.damagedRegions))
        }
        if (explorer.paused) lines += infoLine(AtlasMessages.EXPLORER_PAUSED)
        return lines
    }

    private fun marker(sender: CommandSender, args: List<String>) {
        when (args.firstOrNull()?.lowercase(Locale.ROOT)) {
            "add" -> markerAdd(sender, args.drop(1))
            "remove" -> markerRemove(sender, args.getOrNull(1))
            "list" -> markerList(sender, args.getOrNull(1))
            else -> help(sender)
        }
    }

    private fun markerAdd(sender: CommandSender, labelArgs: List<String>) {
        if (sender !is Player) {
            error(sender, AtlasMessages.PLAYER_ONLY)
            return
        }
        val label = labelArgs.joinToString(" ").trim().takeLabel(MAX_MARKER_LABEL).trimEnd()
        if (label.isEmpty()) {
            help(sender)
            return
        }
        val world = sender.world
        val worldUid = world.uid
        val worldName = world.name
        val loc = sender.location
        val x = loc.x
        val y = loc.y
        val z = loc.z
        onGeneration(sender) { active ->
            val id = active?.worlds?.idByUuid?.get(worldUid)
            if (active == null || id == null) return@onGeneration listOf(errorLine(AtlasMessages.worldNotFound(worldName)))
            val m = active.runtime.markerStore.add(id, label, x, y, z)
            listOf(successLine(AtlasMessages.markerAdded(m.label, m.id)))
        }
    }

    /** Looks in the sender's current world first, then in every other enabled world. */
    private fun markerRemove(sender: CommandSender, markerId: String?) {
        if (markerId == null) {
            help(sender)
            return
        }
        val currentUid = (sender as? Player)?.world?.uid
        onGeneration(sender) { active ->
            if (active == null) return@onGeneration listOf(errorLine(AtlasMessages.markerNotFound(markerId)))
            val current = currentUid?.let { active.worlds.idByUuid[it] }
            val order = listOfNotNull(current) + active.worlds.worlds.keys.filter { it != current }
            val store = active.runtime.markerStore
            for (world in order) {
                val removed = store.remove(world, markerId) ?: continue
                return@onGeneration listOf(successLine(AtlasMessages.markerRemoved(removed.label, removed.id)))
            }
            listOf(errorLine(AtlasMessages.markerNotFound(markerId)))
        }
    }

    private fun markerList(sender: CommandSender, worldArg: String?) {
        if (worldArg == null && sender !is Player) {
            error(sender, AtlasMessages.PLAYER_ONLY)
            return
        }
        val target = if (worldArg != null) WorldRef.byArg(worldArg, plugin.server.getWorld(worldArg)?.uid)
        else (sender as Player).world.let { WorldRef(it.name, it.uid, byName = false) }
        onGeneration(sender) { active ->
            val world = active?.let { resolveWorld(it, target) }
            if (active == null || world == null) return@onGeneration listOf(errorLine(AtlasMessages.worldNotFound(target.name)))
            val markers = active.runtime.markerStore.list(world)
            if (markers.isEmpty()) listOf(infoLine(AtlasMessages.NO_MARKERS))
            else markers.take(MAX_LIST).map { infoLine(AtlasMessages.markerLine(it.label, it.id, it.x, it.y, it.z)) }
        }
    }

    override fun onTabComplete(sender: CommandSender, command: Command, alias: String, args: Array<out String>): List<String> {
        if (!sender.hasPermission(PERM_USE)) return emptyList()
        val admin = sender.hasPermission(PERM_ADMIN)
        val active = host.active
        val worldIds = active?.worlds?.worlds?.keys?.toList().orEmpty()
        val sub = AtlasSubcommand.parse(args.firstOrNull())
        val action = args.getOrNull(1)?.lowercase(Locale.ROOT)
        val candidates: List<String> = when {
            args.size == 1 -> AtlasSubcommand.visible(admin).map { it.key }
            !admin -> emptyList()
            args.size == 2 && (sub == AtlasSubcommand.RENDER || sub == AtlasSubcommand.COMPACT) -> worldIds + ALL
            args.size == 2 && sub == AtlasSubcommand.EXPLORER -> listOf("status", "scan", "stop")
            args.size == 3 && sub == AtlasSubcommand.EXPLORER && action == "scan" -> worldIds + ALL
            args.size == 2 && sub == AtlasSubcommand.MARKER -> listOf("add", "remove", "list")
            args.size == 3 && sub == AtlasSubcommand.MARKER && action == "list" -> worldIds
            args.size == 3 && sub == AtlasSubcommand.MARKER && action == "remove" && active != null -> {
                val world = (sender as? Player)?.let { active.worlds.id(it.world) }
                if (world == null) emptyList() else markerIds(active, world)
            }
            else -> emptyList()
        }
        val prefix = args.lastOrNull().orEmpty().lowercase(Locale.ROOT)
        return candidates.filter { it.lowercase(Locale.ROOT).startsWith(prefix) }
    }

    /** Reads only the last committed snapshot, never the writer lock. */
    private fun markerIds(active: ActiveAtlas, world: String): List<String> =
        active.runtime.markerStore.list(world).take(MAX_LIST).map { it.id }

    /**
     * A world named by the sender, captured on the calling thread: the raw [name] (map id or Bukkit world
     * name) and the Bukkit world [uid] it resolved to there, if any. [byName] = `false` means "the
     * sender's own world" (resolve by uid only).
     */
    private data class WorldRef(val name: String, val uid: UUID?, val byName: Boolean) {
        companion object {
            fun byArg(arg: String, uid: UUID?) = WorldRef(arg, uid, byName = true)
        }
    }

    /** `all` = every enabled world, otherwise one world resolved by [resolveWorld]. */
    private fun resolveWorlds(active: ActiveAtlas, ref: WorldRef): List<String> =
        if (ref.byName && ref.name.equals(ALL, ignoreCase = true)) active.worlds.worlds.keys.toList()
        else listOfNotNull(resolveWorld(active, ref))

    /** Map id (exact, then case-insensitive) or Bukkit world of an enabled world in [active]. */
    private fun resolveWorld(active: ActiveAtlas, ref: WorldRef): String? {
        if (ref.byName) {
            val worlds = active.worlds.worlds
            if (ref.name in worlds) return ref.name
            worlds.keys.firstOrNull { it.equals(ref.name, true) }?.let { return it }
        }
        return ref.uid?.let { active.worlds.idByUuid[it] }
    }

    private fun worldName(active: ActiveAtlas, id: String): String = active.worlds.worlds[id]?.displayName ?: id

    /** Runs [action] on the lifecycle thread against the then-active generation and replies its lines. */
    private fun onGeneration(sender: CommandSender, action: (ActiveAtlas?) -> List<Component>) {
        deliver(sender, host.withActive(action))
    }

    /** Read-only work on the async scheduler. */
    private fun async(sender: CommandSender, action: () -> List<Component>) {
        val future = CompletableFuture<List<Component>>()
        try {
            plugin.server.asyncScheduler.runNow(plugin) {
                try {
                    future.complete(action())
                } catch (t: Throwable) {
                    future.completeExceptionally(t)
                }
            }
        } catch (t: Throwable) {
            future.completeExceptionally(t)
        }
        deliver(sender, future)
    }

    private fun deliver(sender: CommandSender, future: CompletableFuture<List<Component>>) {
        val reply = commandReply(sender, plugin, host.pendingTasks)
        future.whenComplete { lines, t ->
            if (t != null) plugin.logger.log(Level.WARNING, "YuiAtlas command failed", t)
            else reply(lines)
        }
    }

    private fun infoLine(text: String): Component = Component.text(text, NamedTextColor.GRAY)
    private fun successLine(text: String): Component = Component.text(text, NamedTextColor.GREEN)
    private fun errorLine(text: String): Component = Component.text(text, NamedTextColor.RED)

    // Synchronous replies, only on the calling (sender-owned) thread.
    private fun info(sender: CommandSender, text: String) = sender.sendMessage(infoLine(text))
    private fun error(sender: CommandSender, text: String) = sender.sendMessage(errorLine(text))

    companion object {
        const val PERM_USE = "yuiatlas.use"
        const val PERM_ADMIN = "yuiatlas.admin"
        private const val ALL = "all"
        private const val MAX_LIST = 50
    }
}

/** Capture sender-owned state on the calling thread, before installing any async completion. */
internal fun commandReply(sender: CommandSender, plugin: Plugin, pending: PendingFoliaTasks): (List<Component>) -> Unit = try {
    val owner = (sender as? ProxiedCommandSender)?.caller ?: sender
    val entity = (owner as? Entity)?.scheduler
    val region = (owner as? BlockCommandSender)?.block?.let { Triple(it.world, it.x shr 4, it.z shr 4) }
    fun(lines: List<Component>) {
        if (lines.isEmpty()) return
        val send = Runnable { for (line in lines) sender.sendMessage(line) }
        try {
            when {
                entity != null -> pending.schedule { done ->
                    entity.run(plugin, { if (done()) send.run() }, { done() })
                }
                region != null -> pending.schedule { done ->
                    val (world, cx, cz) = region
                    plugin.server.regionScheduler.run(plugin, world, cx, cz) { if (done()) send.run() }
                }
                else -> send.run()
            }
        } catch (_: Throwable) {
            // Plugin disabling or sender gone: drop the reply.
        }
    }
} catch (_: Exception) {
    // A sender can disappear during capture. Keep the command and its failure handler intact.
    { _: List<Component> -> }
}
