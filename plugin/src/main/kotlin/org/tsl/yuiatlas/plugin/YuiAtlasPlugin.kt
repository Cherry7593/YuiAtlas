package org.tsl.yuiatlas.plugin

import org.bukkit.plugin.java.JavaPlugin

class YuiAtlasPlugin : JavaPlugin() {
    override fun onEnable() {
        logger.info("YuiAtlas ${pluginMeta.version} enabled.")
    }

    override fun onDisable() {
        logger.info("YuiAtlas disabled.")
    }
}
