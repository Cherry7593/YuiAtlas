package org.tsl.yuiatlas.plugin

import org.bukkit.plugin.java.JavaPlugin

/**
 * Paper / Folia entry point. All map IO (config parsing, store opening, HTTP startup) happens on the
 * host's lifecycle thread; the server thread only registers listeners and snapshots world metadata.
 */
class YuiAtlasPlugin : JavaPlugin() {
    private var host: PaperRuntimeHost? = null
    private var live: PaperLiveCollector? = null

    override fun onEnable() {
        val host = PaperRuntimeHost(this).also { this.host = it }
        val commands = PaperCommands(this, host)
        getCommand("yuiatlas")?.let {
            it.setExecutor(commands)
            it.tabCompleter = commands
        } ?: logger.warning("Command 'yuiatlas' missing from plugin.yml")

        server.pluginManager.registerEvents(PaperDirtyListener(host), this)
        val live = PaperLiveCollector(this, host).also { this.live = it }
        server.pluginManager.registerEvents(live, this)
        live.start()

        // Worlds are loaded at this point (load: POSTWORLD); start the first generation in the background.
        host.start(serverStart = true).whenComplete { _, t ->
            if (t != null) logger.warning("YuiAtlas did not start; fix the problem above and run /yuiatlas reload")
        }
        logger.info("YuiAtlas ${pluginMeta.version} enabled.")
    }

    override fun onDisable() {
        live?.stop()
        live = null
        host?.shutdown()
        host = null
        server.globalRegionScheduler.cancelTasks(this)
        server.asyncScheduler.cancelTasks(this)
        logger.info("YuiAtlas disabled.")
    }
}
