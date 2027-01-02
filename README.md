<div align="center">

<img src="docs/icon.svg" alt="YuiAtlas" width="72" height="72" />

# YuiAtlas

**A lightweight, high-definition 3D voxel web map for Paper & Folia.**

[![Live Demo](https://img.shields.io/badge/Live%20Demo-map.zenoxs.cn-f59e0b)](https://map.zenoxs.cn)
[![CI](https://github.com/Cherry7593/YuiAtlas/actions/workflows/ci.yml/badge.svg)](https://github.com/Cherry7593/YuiAtlas/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Cherry7593/YuiAtlas?label=release)](https://github.com/Cherry7593/YuiAtlas/releases)
[![Paper / Folia](https://img.shields.io/badge/Paper%20%2F%20Folia-26.2%2B-0ea5e9)](https://papermc.io)
[![License](https://img.shields.io/github/license/Cherry7593/YuiAtlas)](LICENSE)

<br />

<img src="docs/screenshots/dusk-castle-ui.webp" alt="YuiAtlas 3D web map — dusk view of snow fortress, floating sky station, and tactical HUD" width="100%" />

<img src="docs/screenshots/night-village-3d.webp" alt="YuiAtlas 3D web map — night lighting, lanterns, viaduct, and live player avatars" width="100%" />

*Captured live on a production Folia survival server — try the [**Live Demo**](https://map.zenoxs.cn).*

</div>

---

YuiAtlas replaces millions of pre-baked tile files with compact, Zstd-compressed `.vmap` shards streamed directly to a zero-framework WebGL2 viewer. One drop-in Jar handles live incremental updates; an optional Rust CLI handles multi-terabyte initial renders offline.

### Why YuiAtlas

- **Compact, shard-based storage** — Each `.vmap` shard packs `64×64` superchunks (`4,096×4,096` blocks) across LOD0–LOD4 into a single append-only file. On production Overworld regions, Zstd-19 output is **~9× smaller** and **thousands of times fewer files** than 3D mesh tile maps, with zero tiny-file inode bloat.
- **Vanilla-accurate 3D & real-time atmosphere** — Exact vanilla JSON block models (`blockstates` + `models/block`), lossless texture atlases, real sky & block lighting, biome tinting, 2048 real-time sun shadows, and multi-story floating-structure underlay so sky builds never collapse into solid pillars in far LODs.
- **Seamless 3D-to-2D overview & night city lights** — Crisp 1×1×1 LOD0 and 2×2 LOD1 near the camera transition smoothly into a satellite-style 2D tile pyramid above `650–1,050` blocks, sharing the exact same real-time day/dusk/night/weather lighting and illuminating lit player towns in warm amber from orbit.
- **Fast, GPU-friendly WebGL2 viewer** — Zero-framework TypeScript renderer with a multi-Worker mesh pool, responsive industrial HUD, 3D orbit / 2D top-down / free-fly modes, live player avatars, idle frame throttling, and zero live `backdrop-filter` blur overhead.
- **Drop-in single Jar + Rust companion** — One `~4.4 MB` Folia-native plugin Jar with an embedded HTTP/WebSocket server and public plugin integration API (`YuiAtlasApi`), paired with an out-of-process Rust scanner (`yuiatlas-scan`) that shares the open `.vmap` v1 format byte-for-byte.

---

## Quick Start

1. Download the latest `YuiAtlas-*.jar` from [**GitHub Releases**](https://github.com/Cherry7593/YuiAtlas/releases) and place it in `plugins/`.
2. Start the server. By default, the web map listens on `0.0.0.0:8125` (configured in `plugins/YuiAtlas/config.yml`).
3. Copy your matching Minecraft client `.jar` into `plugins/YuiAtlas/`, set `resources.vanilla-jar` (plus optional `resource-packs`), and run `/yuiatlas reload`. No Mojang assets are bundled in this repository.
4. Run `/yuiatlas render all` for the initial scan. Subsequent player edits stream incrementally in the background.
5. Set `web.public-url` (e.g. `https://map.example.com`) to enable clickable `/yuiatlas link` coordinates.

> **Reverse proxy & security** — Map tiles, markers, and visible players are public by default; a nonempty `web.api-token` protects only `/api/v1/status` via `Authorization: Bearer`. For HTTPS, bind to `127.0.0.1:8125` behind Nginx / OpenResty / Caddy, forward WebSocket upgrades on `/ws/v1/live`, and include the public HTTPS origin in `web.cors-origins`.

Set `web.title` for a custom page title. `live.avatar-url` accepts an HTTP(S) template with `{uuid}`, `{uuid-dashed}` or `{name}`; browsers contact that host directly. Leave it empty for initials.

## Structures & Biomes Search

Off by default. Set `explorer.enabled: true` in `plugins/YuiAtlas/config.yml` and run `/yuiatlas reload`; the map then gets a **Structures & Biomes** button that finds every indexed structure and biome, data packs included, by name or ID and marks them on the map.

- **Turning it on makes positions public**: anyone who can open the map can see where structures and biomes are. Keep single ones private with `hidden-structures` and `hidden-biomes` (`*` wildcards); hidden entries never leave the server.
- **Only generated areas can be searched.** The first index is built in the background (`/yuiatlas explorer status`), new chunks follow a few minutes after the server saved them.
- **Names**: vanilla content and some popular data packs come with Chinese names. Add or change names in `plugins/YuiAtlas/explorer-translations.yml`, then `/yuiatlas reload`; anything without a name shows its readable ID. The English page shows readable IDs instead of names in Chinese characters.

## Commands

| Command | Permission | Description |
| :--- | :--- | :--- |
| `/yuiatlas link` | `yuiatlas.use` | Generate a clickable link to your current coordinates |
| `/yuiatlas status` | `yuiatlas.admin` | Show web server status, world shard sizes, and scan progress |
| `/yuiatlas render <world\|all>` | `yuiatlas.admin` | Start a background scan for one world or all enabled worlds |
| `/yuiatlas compact <world\|all>` | `yuiatlas.admin` | Compact dead space in `.vmap` shards |
| `/yuiatlas explorer <status\|scan\|stop>` | `yuiatlas.admin` | Show, refresh or pause the structure and biome index |
| `/yuiatlas marker <add\|remove\|list>` | `yuiatlas.admin` | Manage persistent map markers |
| `/yuiatlas reload` | `yuiatlas.admin` | Reload `config.yml` and re-bake vanilla/resource-pack assets |

Alias: `/atlas`.

## Multi-TB Offline Scanner (`addons/rust`)

For large existing worlds, pre-render shards offline without touching JVM heap using `yuiatlas-scan` from [**Releases**](https://github.com/Cherry7593/YuiAtlas/releases):

```bash
yuiatlas-scan scan \
  --world-dir /path/to/world \
  --dimension overworld \
  --out-dir /path/to/plugins/YuiAtlas/maps/world \
  --threads 32 --mem-budget-mb 4096 --zstd-level 19 --incremental

yuiatlas-scan verify --dir /path/to/plugins/YuiAtlas/maps/world
```

Supports `overworld`, `nether`, and `end`. Keep the plugin stopped when scanning into its map directory. `--incremental` resumes from shard checkpoints; run `verify` separately to check every frame. See [`addons/rust/TESTING.md`](addons/rust/TESTING.md) for details.

## Plugin Integration API

Third-party plugins can register custom marker sets (points, polylines, polygons) and web UI extensions via Bukkit's `ServicesManager` (`org.tsl.yuiatlas.api.YuiAtlasApi`) without bundling HTTP code. See [`docs/http-api-v1.md`](docs/http-api-v1.md) for the REST/WebSocket contract and [`docs/vmap-spec-v1.md`](docs/vmap-spec-v1.md) for the `.vmap` v1 binary specification.

## Repository Layout

| Path | Role |
| :--- | :--- |
| `core/` | Pure JVM library (zero Bukkit/Paper deps): Anvil reader, surface & LOD0–4 extractor, sharded `.vmap` store, resource baker |
| `plugin/` | Paper / Folia single-Jar plugin: dirty-chunk pipeline, HTTP/WebSocket server, marker store, `YuiAtlasApi`, commands |
| `web/` | Zero-framework TypeScript + WebGL2 viewer, multi-Worker mesh pool, responsive HUD |
| `addons/rust/` | Standalone Rust `.mca` → `.vmap` offline scanner and Kotlin ↔ Rust byte-level interop suite |
| `docs/` | Open [`vmap-spec-v1.md`](docs/vmap-spec-v1.md) container format and [`http-api-v1.md`](docs/http-api-v1.md) protocol specs |

## Building from Source

Requires **JDK 25**, **Node.js 24+**, and optionally **Rust 1.85+** for `addons/rust/`.

```bash
# Build plugin single Jar (automatically builds web/ and runs JVM tests)
./gradlew test :plugin:shadowJar

# Web frontend checks only
npm --prefix web ci && npm --prefix web run typecheck && npm --prefix web test

# Rust offline scanner & strict Kotlin <-> Rust byte parity check
(cd addons/rust && cargo test --locked && cargo clippy --all-targets --locked -- -D warnings)
addons/rust/tests/interop/run_interop.sh --strict-delete --isolate-build
```

The shaded plugin is output to `plugin/build/libs/YuiAtlas-<version>.jar` (do not use `-plain.jar`).

## License

[MIT](LICENSE) © Chryui
