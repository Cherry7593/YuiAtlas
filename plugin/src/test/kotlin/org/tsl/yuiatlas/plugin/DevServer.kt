package org.tsl.yuiatlas.plugin

import org.tsl.yuiatlas.core.extract.Dimension
import org.tsl.yuiatlas.core.extract.ExtractConfig
import org.tsl.yuiatlas.core.extract.LodGrid
import org.tsl.yuiatlas.core.extract.SuperChunkData
import org.tsl.yuiatlas.core.vmap.SHARD_SPAN
import org.tsl.yuiatlas.core.vmap.ShardedVmapStore
import kotlin.math.cos
import kotlin.math.sin
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch

/**
 * 本地前端联调服务器（不进单 Jar，仅测试源集）：用 `.local-fixtures/r.0.0.mca` + `mc_client.jar`
 * 在 `build/dev-server/` 下生成真实 VMAP，再以内置 [AtlasRuntime] 提供完整 HTTP/WS 契约。
 *
 * `./gradlew :plugin:devServer`（可选 `-PdevPort=8765`、`-PdevStatic=<dir>` 覆盖静态目录，
 * `-PdevSynthetic=<n>` 在周围铺 n×n 个分片的程序化地形，联调高空 2D 俯视用）。存储与生产一致为分片目录。
 */
object DevServer {
    @JvmStatic
    fun main(args: Array<String>) {
        val port = args.getOrNull(0)?.toIntOrNull() ?: 8765
        val staticDir = args.getOrNull(1)?.takeIf { it.isNotBlank() }?.let { Path.of(it).toAbsolutePath() }
        val root = Path.of(System.getProperty("yuiatlas.devRoot", "build/dev-server")).toAbsolutePath()
        val fixtures = listOf(Path.of(".local-fixtures"), Path.of("..", ".local-fixtures"))
            .map { it.toAbsolutePath().normalize() }
            .firstOrNull { Files.isRegularFile(it.resolve("r.0.0.mca")) }
            ?: error("missing .local-fixtures/r.0.0.mca")
        val rt = start(root, fixtures, port, staticDir)
        println("YuiAtlas dev server: http://127.0.0.1:${rt.localPort}/")
        Runtime.getRuntime().addShutdownHook(Thread { rt.close() })
        CountDownLatch(1).await()
    }

    fun start(root: Path, fixtures: Path, port: Int, staticDir: Path?): AtlasRuntime {
        val worldId = "overworld"
        val folder = root.resolve("world")
        Files.createDirectories(folder.resolve("region"))
        val region = folder.resolve("region").resolve("r.0.0.mca")
        if (!Files.exists(region)) Files.copy(fixtures.resolve("r.0.0.mca"), region)
        val store = ShardedVmapStore(AtlasPaths.shardDir(root, worldId), Dimension.OVERWORLD)
        if (store.view().shards.isEmpty()) {
            val scan = WorldRegionScanner(folder, ExtractConfig()).scanRegion(0, 0)
            store.putAll(scan.superChunks, 1, scan.sourceStates)
        }
        synthetic(store, Integer.getInteger("yuiatlas.devSynthetic", 0))
        val world = AtlasWorld(
            id = worldId, displayName = "主世界", dimension = Dimension.OVERWORLD,
            spawn = listOf(256.5, 80.0, 256.5), folder = folder, store = store,
            deepCaves = false, netherCeilingY = 120,
        )
        val jar = fixtures.resolve("mc_client.jar").takeIf { Files.isRegularFile(it) }
        val rt = AtlasRuntime(
            data = root, version = "dev", serverName = "YuiAtlas Dev", worlds = mapOf(worldId to world),
            threads = 2, flushSeconds = 3600, compactRatio = 0.5,
            capture = { _, _, _ -> CompletableFuture.completedFuture(null) },
            vanilla = jar, packs = emptyList(), warn = { System.err.println("[warn] $it") },
        )
        rt.start("127.0.0.1", port, listOf("*"), "", staticDir, true)
        rt.markerStore.list(worldId).takeIf { it.isEmpty() }?.let {
            rt.markerStore.add(worldId, "出生点", 256.5, 80.0, 256.5)
            rt.markerStore.add(worldId, "东侧瞭望台", 480.0, 90.0, 200.0)
        }
        rt.updatePlayers(listOf(LivePlayer("853c80ef-3c37-49fd-aa49-938b674adae6", "Steve", worldId, 260.0, 90.0, 250.0, 45f, 0f)))
        rt.updateWorld(worldId, 6000, false, false)
        return rt
    }

    /** n×n shards of rolling procedural terrain (sea, beaches, grass, rock, snow) around the fixture's shard. */
    private fun synthetic(store: ShardedVmapStore, n: Int) {
        val have = store.view().shards.keys
        for (sx in -n / 2 until n - n / 2) for (sz in -n / 2 until n - n / 2) {
            if (sx to sz in have) continue
            val chunks = ArrayList<SuperChunkData>(SHARD_SPAN * SHARD_SPAN)
            for (dx in 0 until SHARD_SPAN) for (dz in 0 until SHARD_SPAN) {
                val scX = sx * SHARD_SPAN + dx; val scZ = sz * SHARD_SPAN + dz
                chunks += SuperChunkData(scX, scZ, emptyList(), (1..4).map { lod ->
                    val w = 64 shr lod; val step = 1 shl lod
                    val h = IntArray(w * w); val st = ArrayList<String>(w * w); val bio = ArrayList<String>(w * w)
                    for (i in 0 until w * w) {
                        val x = scX * 64 + (i % w) * step + step / 2; val z = scZ * 64 + (i / w) * step + step / 2
                        val y = terrain(x.toDouble(), z.toDouble())
                        h[i] = maxOf(y, 62)
                        st += when { y < 62 -> "minecraft:water[level=0]"; y < 65 -> "minecraft:sand"; y > 150 -> "minecraft:snow_block"
                            y > 120 -> "minecraft:stone"; else -> "minecraft:grass_block[snowy=false]" }
                        bio += if (y > 140) "minecraft:snowy_slopes" else if (y < 62) "minecraft:ocean" else "minecraft:plains"
                    }
                    LodGrid(h, st, bio, ByteArray(w * w) { 0xf0.toByte() })
                })
            }
            store.putAll(chunks, 1)
            println("synthetic shard $sx,$sz")
        }
    }

    private fun terrain(x: Double, z: Double): Int =
        (70 + 45 * sin(x / 2300) * cos(z / 1900) + 28 * sin((x + 2 * z) / 780) + 12 * cos((x - z) / 310) + 5 * sin(z / 97)).toInt()
}
