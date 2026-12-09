# YuiAtlas

Lightweight, high-definition 3D voxel web map for Minecraft (Paper / Folia).

- **10x–15x smaller storage** than pre-baked mesh maps (zero tiny-file explosion via chunked `.vmap` single-file containers).
- **100% vanilla fidelity**: dual-track greedy meshing + exact vanilla JSON block models (`blockstates` + `models/block`), real block/sky light, biome tinting, and 2048 real-time sun shadows.
- **Drop-in single Jar** for Paper/Folia servers, plus optional **Rust companion accelerator** sharing the open `.vmap` v1 spec.

## Modules
- `docs/vmap-spec-v1.md` — Open binary container specification (64×64 superchunks, Zstd, LOD0–LOD4)
- `core/` — Pure JVM `.vmap` codec, Anvil MCA reader, surface voxel extractor, LOD builder & vanilla resource baker
- `plugin/` — Paper/Folia single-Jar plugin (WIP, M2)
- `web/` — Framework-free WebGPU/WebGL2 streaming renderer (WIP, M2–M3)
- `addons/rust/` — Optional offline scanner CLI & external worker (WIP, M4)

## License
MIT © Chryui
