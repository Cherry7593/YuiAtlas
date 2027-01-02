package org.tsl.yuiatlas.plugin

import org.bukkit.World
import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import org.tsl.yuiatlas.core.vmap.VmapOpenException
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.CancellationException

/** Immutable copy of the Bukkit world facts the map needs; taken on a server thread, used anywhere. */
data class PaperWorldInfo(
    val uuid: UUID,
    val name: String,
    val environment: World.Environment,
    val spawn: List<Double>,
    val folder: Path,
) {
    companion object {
        fun of(world: World): PaperWorldInfo {
            val spawn = world.spawnLocation
            return PaperWorldInfo(world.uid, world.name, world.environment, listOf(spawn.x, spawn.y, spawn.z), world.worldPath)
        }
    }
}

/** Worlds of one runtime generation plus the Bukkit-side lookups used by listeners and capture. */
class PaperWorldSet(
    val worlds: Map<String, AtlasWorld>,
    /** Bukkit world uid -> map id, only for enabled worlds. */
    val idByUuid: Map<UUID, String>,
    val uuidById: Map<String, UUID>,
    /** Map id -> Bukkit world name of every enabled world, including [failedByUuid]. Names, unlike ids, do not depend on the other worlds. */
    val nameById: Map<String, String> = emptyMap(),
    /** Bukkit world uid -> reserved map id of the enabled worlds skipped because their store could not be opened. */
    val failedByUuid: Map<UUID, String> = emptyMap(),
    /** Names of loaded worlds the config disables. */
    val disabled: Set<String> = emptySet(),
) {
    fun id(world: World): String? = idByUuid[world.uid]

    /** Names of the worlds in [failedByUuid]. */
    val failed: Set<String> get() = failedByUuid.values.mapTo(LinkedHashSet()) { nameById.getValue(it) }

    companion object {
        fun dimensionOf(env: World.Environment): Dimension = when (env) {
            World.Environment.NETHER -> Dimension.NETHER
            World.Environment.THE_END -> Dimension.END
            else -> Dimension.OVERWORLD
        }

        /**
         * Builds the enabled worlds. Ids are assigned over *all* worlds (stable even when one is
         * disabled); each store is a shard directory `<data>/maps/<id>` (a legacy `<id>.vmap` is migrated automatically). Performs file-system IO, so call it
         * off the server threads.
         *
         * A store that cannot be opened only takes its own world offline: it is reported through [severe] and
         * skipped; a damaged file stays as it is. Cancellation of [token] always propagates.
         */
        fun build(
            infos: List<PaperWorldInfo>, config: AtlasConfig, data: Path, warn: (String) -> Unit,
            severe: (String, Throwable) -> Unit, token: GenerationToken? = null,
        ): PaperWorldSet {
            val ids = AtlasPaths.uniqueIds(infos.map { it.name })
            Files.createDirectories(AtlasPaths.mapsDir(data))
            val worlds = LinkedHashMap<String, AtlasWorld>()
            val byUuid = HashMap<UUID, String>()
            val byId = HashMap<String, UUID>()
            val names = HashMap<String, String>()
            val failed = LinkedHashMap<UUID, String>()
            val disabled = HashSet<String>()
            for (info in infos) {
                val settings = config.world(info.name)
                if (!settings.enabled) {
                    disabled += info.name
                    continue
                }
                val id = ids.getValue(info.name)
                names[id] = info.name
                if (id != AtlasPaths.worldId(info.name)) warn("世界 ${info.name} 的地图编号与其他世界冲突，已改用 $id")
                val dimension = settings.dimension ?: dimensionOf(info.environment)
                token?.check("opening $id")
                val dir = AtlasPaths.shardDir(data, id)
                val store = try {
                    ShardedVmapStore(dir, dimension) { token?.check("opening shards of $id") }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    token?.check("opening $id") // a failure during a disable or reload says nothing about the files
                    val damaged = e as? VmapOpenException
                    val reason = damaged?.cause ?: e
                    // Anything else can come from a migration that had already renamed the legacy file.
                    val where = if (damaged != null) "文件 ${damaged.file} 保持原样"
                    else "请检查目录 $dir 以及旁边的 $id.vmap 和 $id.vmap.migrated"
                    severe("世界 ${info.name} 的地图数据无法打开，已跳过该世界，其他世界不受影响；$where，" +
                        "原因：${reason.message ?: reason.javaClass.simpleName}。处理后执行 /yuiatlas reload 重新加载", e)
                    failed[info.uuid] = id
                    continue
                }
                worlds[id] = AtlasWorld(
                    id = id,
                    displayName = settings.displayName ?: info.name,
                    dimension = dimension,
                    spawn = info.spawn,
                    folder = info.folder,
                    store = store,
                    deepCaves = settings.deepCaves,
                    netherCeilingY = settings.netherCeilingY,
                )
                byUuid[info.uuid] = id
                byId[id] = info.uuid
            }
            return PaperWorldSet(worlds, byUuid, byId, names, failed, disabled)
        }
    }
}
