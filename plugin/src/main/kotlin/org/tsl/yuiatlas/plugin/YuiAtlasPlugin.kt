package org.tsl.yuiatlas.plugin

import org.bukkit.plugin.java.JavaPlugin

/**
 * Paper / Folia entry point. All map IO (config parsing, store opening, HTTP startup) happens on the
 * host's lifecycle thread; the server thread only registers listeners and snapshots world metadata.
 */
class YuiAtlasPlugin : JavaPlugin() {
    private var host: PaperRuntimeHost? = null
    private var live: PaperLiveCollector? = null
    private var extensions: AtlasExtensions? = null

    override fun onEnable() {
        // The public API outlives runtime generations (/yuiatlas reload) and is registered before
        // dependent plugins enable, so they can find it in their own onEnable.
        val extensions = AtlasExtensions(
            worlds = { this.host?.active?.worlds?.worlds?.keys ?: emptySet() },
            url = { this.host?.active?.config?.web?.publicUrl },
        ).also { this.extensions = it }
        val host = PaperRuntimeHost(this, extensions).also { this.host = it }
        val commands = PaperCommands(this, host)
        getCommand("yuiatlas")?.let {
            it.setExecutor(commands)
            it.tabCompleter = commands
        } ?: logger.warning("Command 'yuiatlas' missing from plugin.yml")

        server.pluginManager.registerEvents(PaperDirtyListener(host), this)
        val live = PaperLiveCollector(this, host).also { this.live = it }
        server.pluginManager.registerEvents(live, this)
        live.start()

        // Worlds are loaded at this point (load: POSTWORLD); start the first generation in the background,
        // then register YuiAtlasApi once worlds and publicUrl are ready so ServiceRegisterEvent listeners
        // immediately observe active worlds instead of an empty set.
        host.start(serverStart = true).whenComplete { _, t ->
            if (t != null) {
                logger.warning("YuiAtlas did not start; fix the problem above and run /yuiatlas reload")
            } else {
                server.globalRegionScheduler.execute(this) {
                    if (isEnabled && this.extensions === extensions) {
                        AtlasServices.register(server.servicesManager, this, extensions)
                    }
                }
            }
        }
        logger.info("YuiAtlas ${pluginMeta.version} enabled.")
    }

    override fun onDisable() {
        // Unregister first: no other plugin may keep a reference into this class loader after disable.
        AtlasServices.unregister(server.servicesManager, this, extensions)
        extensions = null
        live?.stop()
        live = null
        host?.shutdown()
        host = null
        server.globalRegionScheduler.cancelTasks(this)
        server.asyncScheduler.cancelTasks(this)
        logger.info("YuiAtlas disabled.")
    }
}
