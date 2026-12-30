# Web viewer performance notes

Running checklist of the memory / GPU tuning of `web/`: what shipped, how it was measured, and what was tried and
dropped. Keep it short; add a line whenever an idea is tested, whichever way it goes.

Numbers come from Node (`--expose-gc`, typed-array and heap deltas), a recording / silent WebGL stand-in, and a
real WebGL2 context (headless Chromium + SwiftShader) for shader compilation and pixel comparison. Terrain is
synthetic value noise (sea level 62); a real world will differ, mostly with its share of water and plains.
None of this was measured on a physical integrated GPU or phone: frame-rate effects are expected, not measured.

## Current frame and GPU policy

`main.ts` advances input, camera and streaming on visible animation ticks. `render/adaptive.ts` budgets **WebGL draws**, not rAF callbacks. The rolling one-second count on `#map[data-draw-fps]` counts completed draws. A fractional deadline preserves the average cap on non-divisor refresh rates; missed frames are not banked.

| State (highest priority first) | Target draws/s |
| --- | ---: |
| Hidden document or zero-sized canvas | 0 |
| Visible but unfocused, if a draw is needed | ≤5 |
| Camera moving or buffer resize/restore | Native refresh, ≤120; ≤60 with 节能锁帧 |
| Streaming alone, visual changes, fades or pending renderer work | ≤30 |
| Stationary with visible animated terrain | 5 |
| Stationary with no animation and no work | 0 |

- During 3D motion, `MotionResolution` uses 75% of the current linear render scale. It restores the full guard scale (normally 100%) after 140 ms without motion. Pure overview cancels that reduction immediately. `webgl2/shadows.ts` reuses a valid nearby shadow map during motion; a missing or too-distant map still needs a pass. The restore frame refreshes deferred shadows. Caster-only streaming changes are throttled to one pass per 150 ms.
- WebGL2 uses the browser's `default` power preference, never a high-performance adapter request. Unknown, software, low-core (≤2), low-memory (≤2 GiB) and coarse-pointer devices start at `fast`; only recognized capable desktops default to `fancy`. A saved manual preset wins. MSAA is skipped at ≤4 GiB or on compact coarse-pointer screens. DPR caps for `fast` / `fancy` / `ultra` are 1 / 1.5 / 2 before scaling.
- `PerformanceGuard` samples only continuous foreground motion, not intentional idle/loading gaps. Sustained <28 FPS for 2.5 s after warm-up trims scale to 0.8, then may lower an unpinned preset or trim scale to 0.75. Sustained ≥50 FPS for 5 s restores scale. A manual selection pins quality, not scale. One context loss saves the view for a reload on restoration; repeated loss within a minute stops automatic reloads and enables a tab-local `fast` fallback without overwriting saved quality.
- `ext/overlay.ts` and `ui/places.ts` reproject only on a drawn camera/viewport change or dirty data. HUD telemetry can still refresh while the GPU sleeps. Road and POI culling share one clip projection. `ext/vectorLayer.ts` caps polygon base fills at 6%, multiplied by smoothstep from 800 to 2,000 blocks above the base; roofs use half that alpha. Outlines remain. HUD styles use flat fills, no live backdrop blur; `hudBase.css` owns the light extension tokens and `hud.css` orders the sections and responsive overrides.

## Streaming and resource ownership

- `stream/worldView.ts` coordinates first-view prefetch, 2D planning (100 ms minimum interval, 40 wanted tiles, six requests) and the 3D pause/blend. Overview supports a 100,000-block zoom ceiling; unsharded worlds or a missing overview route fall back to 3D and 6,000. `net/mapUpdates.ts` serializes publications and defers sharded deltas until the opening view settles. A 2D opening plan with only empty tiles or retries in backoff also releases the queue. `ext/markerSync.ts` coalesces marker updates per world. Switching worlds cancels the old work.
- `net/vmapClient.ts` coordinates shard changes and frame requests. `vmapProtocol`, `vmapTransport`, `vmapSnapshot` and `vmapTiles` separate packet validation, bounded HTTP reads/retries, single-file handshake/directory recovery and version-pinned cache/prefetch. An ETag change cannot reuse stale bytes. The shared tile cache has a 48 MiB heap LRU and a 192 MiB disk target; pending disk writes are capped at 16 MiB (8 MiB on ≤4 GiB devices).
- `stream/worldStream.ts` owns residency and invalidation; `streamPlanner` and `streamIndex` select candidates every 60 ms or on invalidation. Two `streamScheduler` queues (12 macro and 12 detail tasks) share palette recovery and a `streamSession` upload allowance of 2.5 ms / 10 uploads per update, macro first. The first upload is allowed even if it exhausts the time budget. `streamMemory` includes queued and recently retired meshes in pressure estimates. Pure overview drops unuploaded meshes but keeps resident geometry for the return to 3D.
- `streamOptions` budgets in MiB (detail / macro / overview): `fast` 160 / 144 / 56, `fancy` 256 / 256 / 96, `ultra` 384 / 320 / 160. Wanted/visible tiles can exceed those budgets. The ready-queue high-water mark is 64 MiB, split evenly; all four budgets scale down on low-memory devices. The worker pool uses ¾ of logical cores, normally 2–8 workers, capped at 2 / 3 / 4 for ≤2 / 4 / 6 GiB, two jobs per worker. Shutdown rejects queued and posted jobs, detaches endpoints and releases palette/resource references.
- `render/renderer.ts` orchestrates passes; `webgl2/drawLists.ts` owns culling, ordering, masks and fades, `resources.ts` owns programs and overview textures. Initialization failures roll back acquired resources. The overview closes decoded images even on cancellation or failed upload. `resources/baked.ts` compiles shared block and quad tables; `mesh/lod0*` and `mesh/lod*` share winding and tint through `mesh/surface.ts`.

## Historical measurements (not re-benchmarked during cleanup)

| Area | Change | Before → after |
| --- | --- | --- |
| Translucent sort (`render/webgl2/geometry.ts`) | One `SortScratch` per renderer instead of private `depths / bucketOf / order / elements` per layer; no page id per quad for single-page layers | 48.3 → 12.5 bytes of JS heap per translucent quad (64 chunks × 8 192 quads: 24.1 → 6.2 MiB) |
| Far-field mesher (`mesh/lodn.ts`) | Flat aligned regions (quadtree inside each superchunk footprint) draw as one surface, watertight | LOD1 macro tile, quads: ocean 66 560 → 96; 46 % sea 76 628 → 42 636; 19 % sea 82 107 → 63 268; no sea 85 280 → 74 825 (80 bytes each) |
| Opaque draw order (`render/webgl2/drawLists.ts`) | Detail and macro chunks drawn nearest first (stable insertion sort on the reused lists) | Early-Z can reject hidden fragments; overdraw not measured |
| 2D overview (`stream/overviewLayer.ts`, server `/overview`) | Flat image-tile ground plane under the 3D terrain; 3D paused above 3 000 blocks, dithered in from 3 000 to 1 500; macro radius 3 200 while it is drawn; 12 macro tasks instead of 8 | Requests per view on a 100k-block world (`test/overview.test.ts`): 860 → 240 → 185; 2 000: 281 → 172; 6 000: 308 → 10; 100 000: (capped at 6 000 before) → 4. Headless Chromium, dev world, 300 ms RTT: start view settles 28 s → 11.5 s, 6 000-block view 163 requests / 29 s → 29 / 7 s |
| Shadow map | `fancy` 1024², `ultra` 2048², `fast` / shadows off none (1×1 placeholder); allocated on first use | Shadow-pass fill 4.19 M → 1.05 M texels on `fancy`; depth storage 16 → 4 MiB (`fancy`), 16 → 0 MiB (`fast`) |
| Anisotropic filtering | 8× / 4× / 2× for `ultra` / `fancy` / `fast`, switched with `texParameterf` | Was 8× everywhere |
| Shaders | Solid shadow casters skip the uv decode (2 `texelFetch` per vertex); shadow projection only for shadowed detail vertices; bias scales with the texel | Pixel-identical at 2048² (0 of 480 000 pixels differ, 16 views × shadows off / 4-tap / 9-tap) |
| Frame loop | Steady terrain draws reuse lists and camera / atmosphere / light matrices; no signature strings or full visibility-set rebuilds | `renderer.draw` garbage 3 643 → 73 B/frame and 16.8 → 14.4 µs CPU (53 chunks, shadows on, silent GL stand-in, integer eye); with a fractional eye 3 866 → 1 042 B/frame, the rest being float arguments of GL calls boxed for the stand-in. `main` tick 1 017 → ~0 B/frame |
| Low-memory devices | `deviceMemory` ≤ 4 GiB: tile LRU 48 → 24 MiB, mesh cache budgets × 0.6; ≤ 2 GiB: 16 MiB, × 0.4. Cache API untouched | — |
| GPU byte accounting | Budget counts the index buffer of translucent layers (24 bytes per quad) | — |
| Worker tables (`resources/baked.ts`, `mesh/palette.ts`) | Identical variant lists / multipart tables / block ids shared; one string per state in a worker | Synthetic 30 000 states over 6 000 models: 23.2 → 13.8 MiB heap per worker, init message 14.3 → 12.9 MiB |

## Visual changes to know about

- `fancy` shadows come from a 1024² map (texel 0.31 instead of 0.16 blocks): edges are softer. `ultra` is unchanged.
- `fancy` / `fast` use 4× / 2× anisotropy: distant ground at grazing angles is slightly less sharp. `ultra` is unchanged.
- Merged far-field regions cover exactly the same cells with the same attributes (`perf.test.ts` compares against
  `mergeFlat: false`). In the pixel comparison with flat-colour textures 0–14 of 480 000 pixels differ (sub-pixel
  silhouette snapping); with a random-noise texture ~1 % of pixels differ, almost all by ≤ 4 / 255 (texel-edge
  sampling noise of larger quads, the same effect LOD0 greedy quads already have).
- A flat region on a tile border has one long border edge where the neighbouring tile may have a vertex per cell.
  Tile seams were never vertex-exact (each tile adds its own eye-relative offset) and stay sealed the same way:
  by the fixed-depth border skirts behind them.
- Equal-depth translucent chunks may blend in a different order (ties now follow the front-to-back list).
- A driver that cannot allocate the 2048² map shades `ultra` from the 1024² one; one that cannot allocate any
  renders without shadows instead of failing at start-up (only the 1×1 placeholder is required there).

## Tried and dropped

- **Plain greedy merge of far-field tops and wall runs.** Best numbers (LOD1 tile 82 107 → 28 960 quads) but it
  leaves T-junctions: ~700 see-through pixels per 800×600 frame at oblique views in the software rasteriser, 2–5 with
  the watertight variant above. Dropped for the quadtree regions, which give up most of the gain on rough land.
- **A discard-free program variant for steady opaque detail** (lets tile-based GPUs keep hidden-surface removal).
  Needs a second program with its own uniform calls, which changes the call sequence the `fakeGl` tests pin
  (`uShadowOn`, `uFadeSteps`). Not attempted further.
- **Compressing quad centres to int16** (12 → 6 bytes per translucent quad). Would quantise depths and could reorder
  overlays that sit 1/256 block apart. Not done.
- **`SharedArrayBuffer` for the quad tables shared by workers.** Needs cross-origin isolation headers on the plugin's
  HTTP server, which would break third-party extension resources. Not done.
- **`Math.hypot` → `Math.sqrt` in `viewRotation` / `frustumPlanes`** (hypot allocates a small temporary). Would cost
  bit-identical matrices for ~0.1 KB per frame. Not done.

## Audited, nothing to change

- `VertexWriter.take()` already returns a right-sized buffer; `Geometry.layer` keeps no CPU copy of opaque vertices.
- `mesh/lod0.ts`: no redundant faces found that can be removed without evidence the neighbour is solid (unrecorded
  cells are unknown by design); water undersides and floating-build bottoms are intentional.
- Reprojection still produces CSS transforms proportional to visible pins, not chunks. Planning, resource changes and telemetry updates are not allocation-free.

## Re-measuring

The measurements were one-off harnesses and are not in the tree. The regression tests in `web/test/perf.test.ts`
pin the outcomes (workspace size, draw order, shadow sizes, anisotropy, budgets, merge equivalence, T-junction
freedom, shared tables). `adaptive.test.ts` simulates refresh rates through 240 Hz; `overview.test.ts`, `viewerLifecycle.test.ts`, `pool.test.ts`, `ext.test.ts` and `hudStyle.test.ts` cover transitions, cleanup, overlay alpha and style contracts. These are not physical GPU measurements. For shader changes, compile and compare in a real WebGL2 context before trusting them.

## T-831 C — loading and terrain (baseline `cb50e4a`)

Local synthetic fixtures, macOS, Node 24.21.0. Medians of three paired runs (AB / BA / AB); each process reports
the median of nine warmed **thread CPU** samples, not frame time. Heap deltas after GC exclude typed-array backing
stores and input coordinates. The GL stand-in measures CPU setup, not GPU time. No production server or device FPS sample.

| Fixture | Before → after | What changed |
| --- | --- | --- |
| 6,000-distance opening, two overview images, pack not ready | 3 → 2 HTTP waves, 4 requests either way | Start the palette first; overview alone may plan against the opening manifest. Promote in place or abort/drop on stale palette, reset or disposal. `firstView.test.ts` holds responses per wave; this is not a wall-clock speedup claim. |
| 64 full 64² shards; replace four in both indexes | 17,323,008 → 3,906,376 heap B; 11.263 → 0.282 ms | Bucket-local offsets in arrival order; one visit per macro key. Only validated unique YCR1 lists skip deduplication. |
| 512 L1 hits + re-admissions, 8 KiB each | 1.738 → 1.402 ms | Avoid splitting canonical versioned URLs. Still copy transferable bytes, reject duplicate versions and normalize preconditions. No change to L2 limits or concurrency. |
| 30k states / 6k models, compile; four init sends; one clone + handler | 55.714 → 41.056; 62.617 → 17.465; 61.353 → 21.506 ms | Only parse fluid levels when needed. One column pack per broadcast, no detaching renderer tables. V8 serialized init 13,377,827 → 7,969,165 B (not HTTP bytes). |
| LOD0, 4096 voxels: sun / zero light / water | 12.839 → 7.562 / 27.744 → 7.925 / 7.183 → 2.939 ms | Reuse a ≤1 MiB grid per worker, sparse fallback, exact numeric face groups; skip propagated block light only if no neighbour could contribute. |
| LOD1 8×8 macro: terraces / ocean / rough | 23.380 → 20.074 / 11.410 → 8.216 / 44.211 → 44.219 ms | Reuse identical styles within a grid, not light or underlays. Rough is neutral. Quad counts and vertex CRCs matched on all six mesh fixtures. |
| 70,254 opaque quads, single page; 8,192 translucent quads | 0.704 → 0.261 ms setup; 196,608 → 98,304 B per sorted upload, 247,808 → 149,504 B scratch | Defer page arrays. Use six u16 indices below 16,384 quads, u32 otherwise (primitive restart); budget actual bytes. Same sort and page runs. |
| 10k vector distance checks, default unrestricted range | 0.175 → 0.071 ms | Skip the bounding-box distance for this case only. Not a DOM or total overlay timing. |

- Headless Chrome 159.0.8154.113, ANGLE SwiftShader, DPR 1: programs compiled/linked, no GL errors, **0 / 2,764,800 pixels changed** (36 × 320×240, four views × three presets × terrain alpha 1 / 0.5 / 0; two texture pages and both index widths). All 36 centre picks matched; two shadow renders on each side.
- Separate local Chrome timing, same 30k-state fixture plus one 16² PNG, one warm-up then nine runs. Measure from `loadResources` call to promise return / resolution: 29.9 → 5.2 / 34.4 → 30.6 ms. Visible compiles check a 5 ms deadline every 512 rows, not a hard cap. `setResources` to return / all four Blob workers acknowledging after `MeshHandler.handle(init)`: 47.4 → 14.8 / 65.4 → 23.0 ms. Trade-off: production app + worker JS together grew 1,711 B (Node gzip).
- Dropped a shared macro writer: modest gains on rough land did not justify retaining worst-case buffers per worker. Heap / binary-insertion pin shortlists improved the dense case but regressed 200 descending markers (0.003 → 0.011 / 0.010 ms); keep the bounded stable sort. No further overlap for meta vs GL or atlas downloads vs compilation: already parallel.
- Backend follow-ups only: profile a versioned, compact baked table to avoid large JSON parses (unchanged control ~29 ms), and measure cold `/overview` generation / 503 retries before considering server-side prewarming. No API, format or cache-header changes here.

Reproduce from the repository root after installing the locked web dependencies. Use the same scripts with both source trees:

```sh
d=$(mktemp -d web/bench.XXXXXX)
mkdir -p "$d/base/scripts"
git archive cb50e4a:web src test/fakeGl.ts | tar xf - -C "$d/base"
cp web/scripts/perf*.ts "$d/base/scripts/"
for tree in "$d/base" web; do
  web/node_modules/.bin/rolldown "$tree/scripts/perf.ts" --platform node -f esm -o "$d/run.mjs"
  node --expose-gc "$d/run.mjs"
  web/node_modules/.bin/rolldown "$tree/scripts/perf-gl.ts" --platform browser -f iife -o "$d/${tree##*/}.js"
done
```

In one fresh local Chromium page (`--headless --use-angle=swiftshader --enable-unsafe-swiftshader`), evaluate
`base.js`, await `window.compare()`, then evaluate `web.js` and await `window.compare()` again. Require
`compared: true` on the second call. Delete the temporary directory afterwards. The separate Chrome worker
timing used a one-off acknowledgement wrapper; the Node harness measures sender and receiver independently.

### T-831 C review follow-up

- The loop above shows **one** AB pair. For the reported Node medians we ran AB, BA, AB manually (reverse the two tree arguments for BA), then took the median of each tree's three outputs.
- At the default 720 distance with a delayed CacheStorage open, `firstView.test.ts` reproduced 1 → 0 overview requests before the palette lookup finished. Gate the preview on the first palette network attempt, not its response; a cache hit uses the pinned table directly. This verifies request order, not network latency. The 3 → 2 wave result is for the separate 6,000-distance fixture only.
- Final app + worker gzip delta after this fix: +1,721 B vs `cb50e4a`. Added byte comparisons for a nonempty resource pack through a structured-clone worker double vs inline, and for a multi-biome macro with underlays vs per-cell compilation.
