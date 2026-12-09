# YuiAtlas

Lightweight, high-definition 3D voxel web map for Minecraft (Paper / Folia).

- **10x–15x smaller storage** than pre-baked mesh maps (zero tiny-file explosion via chunked `.vmap` single-file containers).
- **100% vanilla fidelity**: dual-track greedy meshing + exact vanilla JSON block models (`blockstates` + `models/block`), real block/sky light, biome tinting, and 2048 real-time sun shadows.
- **Drop-in single Jar** for Paper/Folia servers, plus optional **Rust companion accelerator** sharing the open `.vmap` v1 spec.

## Modules
- `docs/vmap-spec-v1.md` — Open binary container specification (64×64 superchunks, Zstd, LOD0–LOD4)
- `core/` — Pure JVM `.vmap` codec, Anvil MCA reader, surface voxel extractor, LOD builder & vanilla resource baker
- `plugin/` — Paper/Folia 26.2+ server, background map pipeline and embedded 3D map viewer
- [`docs/http-api-v1.md`](docs/http-api-v1.md) — HTTP Range, baked resources, diagnostics and live WebSocket contract
- `web/` — Framework-free WebGL2 streaming renderer and mesh Worker pool (WebGPU planned for M3)
- `addons/rust/` — Optional offline scanner CLI & external worker (WIP, M4)

## Plugin quick start

Build with JDK 25 and use `plugin/build/libs/YuiAtlas-0.1.0-SNAPSHOT.jar` (not the `-plain.jar`). The embedded server listens on `0.0.0.0:8125` by default. Start a full map with `/yuiatlas render all`; startup scans are opt-in. Supply your own client jar in `resources.vanilla-jar` and use `/yuiatlas reload` to bake models. Without it the map API continues to work with an empty baked resource set.

Set `web.public-url` for clickable in-game links. **Map bytes, markers and visible player positions are public**; `web.api-token` protects only `/api/v1/status`. For private maps or TLS, restrict the bind address and put authentication on the reverse proxy. Open `/` to explore the map, or `/yuiatlas link` to jump to your location.

## Development & build requirements

- **JDK 25** and the bundled Gradle wrapper.
- **Node.js 24 + npm** on `PATH`: `./gradlew build` runs `npm ci` and `npm run build` in `web/` (tasks `webNpmCi` / `webBuild`, incremental on `package.json`, `package-lock.json`, `index.html` and `web/src`), then packages the generated `plugin/src/main/resources/web/` directory into the single Jar.
- Frontend only: `cd web && npm ci && npm run dev` (or `npm test`, `npm run typecheck`); for a real-data preview run `./gradlew :plugin:devServer`.

## Core example

```kotlin
val chunks = RegionReader(regionPath).readAll()  // r.0.0.mca; keys are absolute chunk coordinates
val extractor = SurfaceExtractor()               // Overworld surface + 28 blocks of depth
val map = VmapStore(mapPath)
map.putAll((0 until 64).asSequence().map { extractor.extract(it % 8, it / 8, chunks) }.asIterable())
map.read { snapshot ->
    val entry = snapshot.find(VmapKey(lodLevel = 2, scX = 1, scZ = 3))!!
    val soa = snapshot.readEntry(entry.dataOffset, entry.compressedSize) // validated, decompressed LOD2
    val palette = snapshot.readPalette()                                // resolve its global IDs
}
```

For region edges, include the neighbouring region's boundary chunks in `chunks` before extraction (missing neighbours default to air). See [VMAP v1](docs/vmap-spec-v1.md) for the wire layout and HTTP snapshot rules. For geometry, `VanillaResourceBaker.open(clientJar, packs).use { it.bakeStates(states) }` resolves later packs over earlier ones; `BakedResourcesJson.toJson` exports the quad and PNG tables. No client assets are shipped.

Run `./gradlew test build` with JDK 25. The real-region and client tests use optional, git-ignored files `.local-fixtures/r.0.0.mca` and `.local-fixtures/mc_client.jar`; synthetic format, Anvil, geometry and concurrency tests do not need either file.

## License
MIT © Chryui
