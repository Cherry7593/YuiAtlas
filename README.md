# YuiAtlas

Lightweight, high-definition 3D voxel web map for Minecraft (**Paper / Folia 26.2+**).

- **Fraction of the disk footprint, zero tiny-file explosion**: sharded `.vmap` containers (`64×64` superchunks = `4096×4096` blocks per shard, Zstd-compressed LOD0–LOD4) replace tens of millions of loose tile files with a handful of append-only shards. On a 3.3 GB Overworld test save, YuiAtlas stores full 3D LOD0–LOD4 data in **~250 MB across 17 shards** (~5× smaller and thousands of times fewer files than pre-baked mesh maps).
- **100% vanilla fidelity**: dual-track greedy meshing + exact vanilla JSON block models (`blockstates` + `models/block`), packed lossless texture atlas, real block/sky light, biome tinting, overhanging/high-altitude structure penetration (up to 640+ build height), and real-time 2048 sun shadows with Fancy / Fast quality presets.
- **Instant overview & smooth streaming**: high-altitude `512×512` / `1024×1024` macro tiles fill the horizon in seconds, then seamlessly refine to full-precision LOD0/LOD1 around your focus with BlueMap-style damped orbit, 2D top-down, and free-fly controls.
- **Drop-in single Jar + optional Rust accelerator**: one self-contained Paper/Folia plugin Jar (`~4.1 MB`, embedded HTTP + WebSocket live server + framework-free WebGL2 frontend), paired with an optional out-of-process Rust offline scanner sharing the open `.vmap` v1 specification.

## Architecture

| Module | Description |
| :--- | :--- |
| [`docs/vmap-spec-v1.md`](docs/vmap-spec-v1.md) | Open binary voxel container specification (`64×64` block superchunks, Zstd, LOD0–LOD4, IEEE CRC32) |
| [`docs/http-api-v1.md`](docs/http-api-v1.md) | Sharded HTTP API (`/shards`, `/palette`, `/coords`, `/macro`, `/frame`), Range compatibility, baked resources, and `/ws/v1/live` WebSocket contract |
| `core/` | Pure JVM library (zero Bukkit/Paper dependencies): Anvil `.mca` reader (MC 1.21+ / 26.x), surface extractor, LOD0–LOD4 builder, sharded `.vmap` store + lossless single-file migration, vanilla resource baker |
| `plugin/` | Paper/Folia (`folia-supported: true`) single-Jar server plugin: incremental dirty-chunk pipeline, embedded HTTP/WebSocket server, marker store, commands |
| `web/` | Zero-framework TypeScript + WebGL2 streaming renderer, multi-Worker mesh pool, O(n) bucket-sorted translucent rendering, responsive HUD |
| `addons/rust/` | Optional out-of-process Rust `.mca` → sharded `.vmap` offline scanner for multi-terabyte initial renders (zero JVM heap pressure) |

## Quick Start

1. Build the single Jar with **JDK 25** and **Node.js 24+**:
   ```bash
   ./gradlew :plugin:shadowJar
   ```
   Copy `plugin/build/libs/YuiAtlas-0.1.0-SNAPSHOT.jar` (not `-plain.jar`) into your server's `plugins/` folder.
2. Start the server. The embedded web map listens on `0.0.0.0:8125` by default (configurable in `plugins/YuiAtlas/config.yml`).
3. Supply your Minecraft client jar path in `resources.vanilla-jar` (plus optional resource packs) and run `/yuiatlas reload` to bake exact vanilla block models and texture atlases. No Mojang assets are shipped in this repository.
4. Run `/yuiatlas render all` to perform an initial scan (startup scans are opt-in). Subsequent player edits update live incrementally.
5. Set `web.public-url` for clickable `/yuiatlas link` coordinates.

> **Security note**: Map bytes, markers, and visible player positions are public by default; `web.api-token` protects `/api/v1/status` via `Authorization: Bearer`. For TLS or private maps, bind to `127.0.0.1` behind a reverse proxy (e.g., Nginx/OpenResty/Caddy) with WebSocket upgrade enabled for `/ws/v1/live`.

## Commands

- `/yuiatlas render <all|world|status|pause|resume|cancel>` — Control background world scanning
- `/yuiatlas link` — Generate a deep link to your current coordinates
- `/yuiatlas marker <add|remove|list>` — Manage persistent map markers
- `/yuiatlas reload` — Reload configuration and re-bake vanilla/resource-pack assets

## Development & Testing

Requirements: **JDK 25**, **Node.js 24 + npm** (and **Rust 1.85+** if working on `addons/rust/`).

```bash
# Full build (builds web/, runs all JVM + core + plugin tests, packages shadowJar)
./gradlew test build

# Frontend only (typecheck, unit tests, production bundle)
cd web && npm ci && npm run typecheck && npm test && npm run build

# Real-data frontend preview server
./gradlew :plugin:devServer
```

Optional git-ignored integration fixtures (`.local-fixtures/r.0.0.mca` and `.local-fixtures/mc_client.jar`) enable real-world Anvil and vanilla-jar tests; all synthetic format, sharding, geometry, HTTP, and renderer test suites run without them.

## Core Library Example

```kotlin
val chunks = RegionReader(regionPath).readAll() // r.0.0.mca; keys are absolute chunk coordinates
val extractor = SurfaceExtractor()              // Overworld surface + overhang penetration
val store = ShardedVmapStore(worldDir, Dimension.OVERWORLD)
store.putAll((0 until 64).map { extractor.extract(it % 8, it / 8, chunks) })
```

## License

MIT © Chryui
