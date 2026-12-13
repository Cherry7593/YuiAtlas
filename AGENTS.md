# YuiAtlas Engineering Guidelines

Open-source under the **MIT License** (Chryui).

## Architecture
- `core/` — Pure JVM library with **zero Bukkit/Paper/NMS dependencies** (enforced by `CorePurityGuardTest`). Owns Anvil `.mca` reading, surface & LOD0–4 extraction, sharded `.vmap` v1 storage, and vanilla resource baking.
- `plugin/` — Single-Jar **Paper / Folia 26.2+** plugin (`folia-supported: true`). Embeds `:core`, the built `web/` bundle (generated into `plugin/src/main/resources/web/` at build time, never committed), HTTP/WebSocket server, marker store, and `YuiAtlasApi`.
- `web/` — Zero-framework TypeScript + WebGL2 streaming renderer with a multi-Worker mesh pool and dual-layer LOD0–4 streaming.
- `addons/rust/` — Optional standalone Rust offline scanner (`yuiatlas-scan`) implementing byte-for-byte parity with `:core` against `docs/vmap-spec-v1.md`.

## Invariants
1. **Core purity**: `:core` must never depend on `org.bukkit.*` or `io.papermc.*`.
2. **Folia safety**: `:plugin` must never call `Bukkit.getScheduler()`; all file I/O, compression, and HTTP/WebSocket handling stay off region threads.
3. **MC 26.x / 1.21+ compatibility**: Anvil `block_states.palette` handles both legacy `{ Name, Properties }` and heterogeneous `{ id, properties }` / shorthand entries; `packed_ice` & `blue_ice` are opaque full cubes, `bubble_column` is air.
4. **Storage**: one writer per world directory. Publish palette extensions before dependent shards; Kotlin incremental writes keep existing entries for unchanged LODs. Never hold the world publication lock across file I/O.
5. **Kotlin ↔ Rust parity**: Any change to extraction or `.vmap` encoding must keep `addons/rust/tests/interop/run_interop.sh --strict-delete --isolate-build` passing.

## Verification
```bash
npm --prefix web ci && npm --prefix web run typecheck && npm --prefix web test
./gradlew test :plugin:shadowJar
(cd addons/rust && cargo test --locked && cargo clippy --all-targets --locked -- -D warnings)
addons/rust/tests/interop/run_interop.sh --strict-delete --isolate-build
```
