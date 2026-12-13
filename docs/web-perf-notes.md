# Web viewer performance notes

Running checklist of the memory / GPU tuning of `web/`: what shipped, how it was measured, and what was tried and
dropped. Keep it short; add a line whenever an idea is tested, whichever way it goes.

Numbers come from Node (`--expose-gc`, typed-array and heap deltas), a recording / silent WebGL stand-in, and a
real WebGL2 context (headless Chromium + SwiftShader) for shader compilation and pixel comparison. Terrain is
synthetic value noise (sea level 62); a real world will differ, mostly with its share of water and plains.
None of this was measured on a physical integrated GPU or phone: frame-rate effects are expected, not measured.

## Shipped

| Area | Change | Before → after |
| --- | --- | --- |
| Translucent sort (`render/webgl2/geometry.ts`) | One `SortScratch` per renderer instead of private `depths / bucketOf / order / elements` per layer; no page id per quad for single-page layers | 48.3 → 12.5 bytes of JS heap per translucent quad (64 chunks × 8 192 quads: 24.1 → 6.2 MiB) |
| Far-field mesher (`mesh/lodn.ts`) | Flat aligned regions (quadtree inside each superchunk footprint) draw as one surface, watertight | LOD1 macro tile, quads: ocean 66 560 → 96; 46 % sea 76 628 → 42 636; 19 % sea 82 107 → 63 268; no sea 85 280 → 74 825 (80 bytes each) |
| Opaque draw order (`render/renderer.ts`) | Detail and macro chunks drawn nearest first (stable insertion sort on the reused lists) | Early-Z can reject hidden fragments; overdraw not measured |
| 2D overview (`stream/overviewLayer.ts`, server `/overview`) | Flat image-tile ground plane under the 3D terrain; 3D paused above 3 000 blocks, dithered in from 3 000 to 1 500; macro radius 3 200 while it is drawn; 12 macro tasks instead of 8 | Requests per view on a 100k-block world (`test/overview.test.ts`): 860 → 240 → 185; 2 000: 281 → 172; 6 000: 308 → 10; 100 000: (capped at 6 000 before) → 4. Headless Chromium, dev world, 300 ms RTT: start view settles 28 s → 11.5 s, 6 000-block view 163 requests / 29 s → 29 / 7 s |
| Shadow map | `fancy` 1024², `ultra` 2048², `fast` / shadows off none (1×1 placeholder); allocated on first use | Shadow-pass fill 4.19 M → 1.05 M texels on `fancy`; depth storage 16 → 4 MiB (`fancy`), 16 → 0 MiB (`fast`) |
| Anisotropic filtering | 8× / 4× / 2× for `ultra` / `fancy` / `fast`, switched with `texParameterf` | Was 8× everywhere |
| Shaders | Solid shadow casters skip the uv decode (2 `texelFetch` per vertex); shadow projection only for shadowed detail vertices; bias scales with the texel | Pixel-identical at 2048² (0 of 480 000 pixels differ, 16 views × shadows off / 4-tap / 9-tap) |
| Frame loop | No per-frame closures, `Array.sort`, signature strings, `length = 0` list resets or set rebuilds; camera / atmosphere / light matrix reuse | `renderer.draw` garbage 3 643 → 73 B/frame and 16.8 → 14.4 µs CPU (53 chunks, shadows on, silent GL stand-in, integer eye); with a fractional eye 3 866 → 1 042 B/frame, the rest being float arguments of GL calls boxed for the stand-in. `main` tick 1 017 → ~0 B/frame |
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
- Per-frame strings of HUD place pins and extension pins remain (proportional to visible pins, not to chunks).

## Re-measuring

The measurements were one-off harnesses and are not in the tree. The regression tests in `web/test/perf.test.ts`
pin the outcomes (workspace size, draw order, shadow sizes, anisotropy, budgets, merge equivalence, T-junction
freedom, shared tables). For shader changes, compile and compare in a real WebGL2 context before trusting them.
