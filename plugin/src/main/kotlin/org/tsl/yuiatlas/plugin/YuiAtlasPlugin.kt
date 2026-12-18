package org.tsl.yuiatlas.plugin

import org.bstats.bukkit.Metrics
import org.bukkit.command.PluginCommand
import org.bukkit.event.HandlerList
import org.bukkit.plugin.java.JavaPlugin
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicReference
import java.util.logging.Level

/**
 * Paper / Folia entry point. All map IO (config parsing, store opening, HTTP startup) happens on the
 * host's lifecycle thread; the server thread only registers listeners and snapshots world metadata.
 */
class YuiAtlasPlugin : JavaPlugin() {
    private val gate = EnableGate()
    private val metrics = AtomicReference<Metrics?>()

    @Volatile
    private var host: PaperRuntimeHost? = null

    @Volatile
    private var live: PaperLiveCollector? = null

    @Volatile
    private var extensions: AtlasExtensions? = null

    @Volatile
    private var command: PluginCommand? = null

    override fun onEnable() {
        val epoch = gate.open()
        // The public API outlives runtime generations (/yuiatlas reload) and is registered before
        // dependent plugins enable, so they can find it in their own onEnable.
        val extensions = AtlasExtensions(
            worlds = { this.host?.active?.worlds?.worlds?.keys ?: emptySet() },
            url = { this.host?.active?.config?.web?.publicUrl },
        ).also { this.extensions = it }
        // A reload can supersede the initial build. Register on the first successful publication.
        val host = PaperRuntimeHost(this, extensions) { scheduleServiceRegistration(epoch, extensions) }
            .also { this.host = it }
        val commands = PaperCommands(this, host)
        getCommand("yuiatlas")?.let {
            it.setExecutor(commands)
            it.tabCompleter = commands
            command = it
        } ?: logger.warning("Command 'yuiatlas' missing from plugin.yml")

        server.pluginManager.registerEvents(PaperDirtyListener(host), this)
        val live = PaperLiveCollector(this, host).also { this.live = it }
        server.pluginManager.registerEvents(live, this)
        live.start()

        // bStats reads/writes its config; initialize once per enable on the lifecycle thread.
        host.withActive {
            if (!gate.isOpen(epoch)) return@withActive
            val instance = Metrics(this, 36129)
            if (!gate.runIfOpen(epoch) { metrics.set(instance) }) instance.shutdown()
        }.whenComplete { _, t ->
            if (t != null) logger.log(Level.WARNING, "Failed to start bStats", t)
        }

        // Worlds are loaded at this point (load: POSTWORLD); start the first generation in the background,
        // then register YuiAtlasApi once worlds and publicUrl are ready so ServiceRegisterEvent listeners
        // immediately observe active worlds instead of an empty set.
        host.start(serverStart = true).whenComplete { _, t ->
            if (!gate.isOpen(epoch)) return@whenComplete // disabled meanwhile: nothing to report or register
            if (t != null) {
                logger.warning("YuiAtlas did not start; fix the problem above and run /yuiatlas reload")
            }
        }
        logger.info("YuiAtlas ${pluginMeta.version} enabled.")
    }

    /**
     * One-shot global-region task. It captures only the plugin, the services manager, the gate and the API
     * object (no host / generation), and registers under the gate so it can never run after onDisable's
     * unregisterAll (that would leave a reference into this class loader behind).
     */
    private fun scheduleServiceRegistration(epoch: Long, api: AtlasExtensions) {
        val plugin = this
        val gate = gate
        val services = server.servicesManager
        try {
            gate.runIfOpen(epoch) {
                server.globalRegionScheduler.run(plugin) {
                    gate.runIfOpen(epoch) { AtlasServices.register(services, plugin, api) }
                }
            }
        } catch (t: Throwable) {
            // Disabled in between (scheduler rejects disabled plugins): nothing to register.
        }
    }

    private fun stopMetrics() {
        metrics.getAndSet(null)?.shutdown()
    }

    /** Irreversible pre-disable hook. Bukkit service events and listener removal stay on onDisable's thread. */
    fun prepareHotUnload(): CompletableFuture<Void> {
        gate.close()
        val current = host ?: return CompletableFuture.completedFuture(null)
        val failure = ShutdownSteps.run(listOf(
            ShutdownSteps.Step("stop publishing generations") { current.beginShutdown() },
            ShutdownSteps.Step("stop bStats", ::stopMetrics),
            ShutdownSteps.Step("stop live collector") { live?.stop() },
        )) { step, t -> logger.log(Level.WARNING, "YuiAtlas hot unload step '$step' failed", t) }
        val drain = current.prepareHotUnload()
        return if (failure == null) drain else drain.thenRun { throw failure }
    }

    override fun onDisable() {
        // Mark disabled first: late start completions / service registrations become no-ops (the gate waits
        // for one already running, so unregisterAll below covers it).
        gate.close()
        val extensions = this.extensions.also { this.extensions = null }
        val live = this.live.also { this.live = null }
        val host = this.host.also { this.host = null }
        val command = this.command.also { this.command = null }
        val plugin = this

        // Every step runs even when an earlier one fails; the first failure is kept, later ones are suppressed.
        val failure = ShutdownSteps.run(
            listOf(
                ShutdownSteps.Step("stop publishing generations") { host?.beginShutdown() },
                ShutdownSteps.Step("stop bStats", ::stopMetrics),
                ShutdownSteps.Step("unregister services") { server.servicesManager.unregisterAll(plugin) },
                ShutdownSteps.Step("close extension API") { extensions?.close() },
                ShutdownSteps.Step("stop live collector") { live?.stop() },
                ShutdownSteps.Step("cancel global region tasks") { server.globalRegionScheduler.cancelTasks(plugin) },
                ShutdownSteps.Step("cancel async tasks") { server.asyncScheduler.cancelTasks(plugin) },
                ShutdownSteps.Step("unregister listeners") { HandlerList.unregisterAll(plugin) },
                ShutdownSteps.Step("unregister command executor") { command?.setExecutor(null) },
                ShutdownSteps.Step("unregister command completer") { command?.tabCompleter = null },
                ShutdownSteps.Step("shut down runtime host") { host?.shutdown() },
            ),
        ) { step, t -> logger.log(Level.WARNING, "YuiAtlas shutdown step '$step' failed", t) }
        if (failure != null) {
            logger.log(Level.SEVERE, "YuiAtlas did not shut down cleanly", failure)
            if (failure is Error) throw failure
        }
        logger.info("YuiAtlas disabled.")
    }
}

/**
 * Enabled/disabled marker shared by onEnable callbacks and onDisable. [runIfOpen] and [close] hold the same
 * lock, so an action either completes before [close] returns or never runs. [open] starts a new epoch, so
 * callbacks of an earlier enable never run after a re-enable either. Bukkit-free for unit tests.
 */
internal class EnableGate {
    private val lock = Any()
    private var epoch = 0L
    private var open = false

    fun open(): Long = synchronized(lock) {
        open = true
        ++epoch
    }

    fun close() = synchronized(lock) { open = false }

    fun isOpen(epoch: Long): Boolean = synchronized(lock) { open && this.epoch == epoch }

    /** Runs [action] under the gate lock if still open in [epoch]; returns whether it ran. */
    fun runIfOpen(epoch: Long, action: () -> Unit): Boolean = synchronized(lock) {
        if (!open || this.epoch != epoch) return false
        action()
        true
    }
}

/** Ordered teardown that never skips a step. Bukkit-free for unit tests. */
internal object ShutdownSteps {
    class Step(val name: String, val action: () -> Unit)

    /**
     * Runs every step in order, catching all [Throwable]s. Returns the first failure (with every later one
     * attached via [Throwable.addSuppressed]) or `null`. [failed] is told about each failure as it happens.
     */
    fun run(steps: List<Step>, failed: (String, Throwable) -> Unit = { _, _ -> }): Throwable? {
        var first: Throwable? = null
        for (step in steps) {
            try {
                step.action()
            } catch (t: Throwable) {
                try {
                    failed(step.name, t)
                } catch (_: Throwable) {
                    // Reporting must not break the teardown either.
                }
                val primary = first
                if (primary == null) first = t else if (primary !== t) primary.addSuppressed(t)
            }
        }
        return first
    }
}
