//! Port of `core/src/test/kotlin/org/tsl/yuiatlas/core/extract/SurfaceExtractorTest.kt`.

use super::*;
use std::collections::HashSet;
use std::ops::RangeInclusive;

const STONE: &str = "minecraft:stone";
const AIR_S: &str = "minecraft:air";
const WATER_S: &str = "minecraft:water[level=0]";
const NETHERRACK: &str = "minecraft:netherrack";
const BEDROCK: &str = "minecraft:bedrock";
const END_STONE: &str = "minecraft:end_stone";

fn constant_nibbles(v: u8) -> Vec<u8> {
    vec![(v << 4) | v; NIBBLE_BYTES]
}

/// `ChunkSection.of`: palette in first-seen order, indices only when the palette has > 1 entry.
fn section(
    biome: Option<&str>,
    block: Option<Vec<u8>>,
    sky: Option<Vec<u8>>,
    state: impl Fn(i32, i32, i32) -> &'static str,
) -> Section {
    let mut palette: Vec<&'static str> = Vec::new();
    let mut lookup: HashMap<&'static str, u16> = HashMap::new();
    let mut indices = vec![0u16; BLOCKS];
    let mut last: Option<(&'static str, u16)> = None;
    for ly in 0..16 {
        for lz in 0..16 {
            for lx in 0..16 {
                let s = state(lx, ly, lz);
                let i = match last {
                    Some((ls, li)) if ls == s => li,
                    _ => *lookup.entry(s).or_insert_with(|| {
                        palette.push(s);
                        (palette.len() - 1) as u16
                    }),
                };
                last = Some((s, i));
                indices[block_index(lx, ly, lz)] = i;
            }
        }
    }
    Section {
        states: palette.iter().map(|s| Arc::from(*s)).collect(),
        indices: if palette.len() > 1 {
            BlockIndices::Expanded(indices)
        } else {
            BlockIndices::Uniform
        },
        biomes: biome.map(|b| vec![Arc::from(b)]).unwrap_or_default(),
        biome_indices: Vec::new(),
        sky,
        block,
    }
}

/// Chunks `cx in xs, cz in zs` whose block at world (x, y, z) is `block`.
fn world(
    xs: RangeInclusive<i32>,
    zs: RangeInclusive<i32>,
    sections: RangeInclusive<i32>,
    biome: Option<&str>,
    block_light: Option<Vec<u8>>,
    sky_light: Option<Vec<u8>>,
    block: impl Fn(i32, i32, i32) -> &'static str,
) -> HashMap<Coord, Chunk> {
    let mut out = HashMap::new();
    for cz in zs {
        for cx in xs.clone() {
            let mut chunk = Chunk::new();
            for sy in sections.clone() {
                let s = section(
                    biome,
                    block_light.clone(),
                    sky_light.clone(),
                    |lx, ly, lz| block(cx * 16 + lx, sy * 16 + ly, cz * 16 + lz),
                );
                chunk.insert(sy as i16, s);
            }
            out.insert((cx, cz), chunk);
        }
    }
    out
}

#[test]
fn row_masks_match_scalar_faces_including_fluid_and_ceiling_edges() {
    let chunks = world(0..=1, 0..=0, -1..=1, None, None, None, |x, y, z| {
        if y < 0 || x >= 16 {
            return STONE;
        }
        match (x * 17 + y * 11 + z * 7) % 31 {
            0..=3 => AIR_S,
            4..=9 => WATER_S,
            10..=15 => "minecraft:lava[level=0]",
            16 => "minecraft:glass",
            _ => STONE,
        }
    });
    for dim in [DIM_OVERWORLD, DIM_NETHER, DIM_END] {
        for missing_chunk_is_air in [false, true] {
            let config = Config {
                include_deep_caves: true,
                ceiling_cut_y: 23,
                missing_chunk_is_air,
                ..Config::new(dim)
            };
            let mut job = Job::new((0, 0), &config, &chunks);
            job.compute_columns();
            let mut expected = HashSet::new();
            for y in -16..=31 {
                for z in 0..16 {
                    for x in 0..32 {
                        let c = col(x, z);
                        let f = job.effective_flags(c, y);
                        if f & AIR == 0 && job.exposed(c, y, f) {
                            expected.insert((x, y, z));
                        }
                    }
                }
            }
            let out = extract_with((0, 0), &config, &chunks);
            let actual: HashSet<_> = blocks((0, 0), &out)
                .iter()
                .map(|b| (b.x, b.y, b.z))
                .collect();
            assert_eq!(actual, expected, "{config:?}");
        }
    }
}

#[test]
fn opaque_run_crosses_zero_and_stops_at_the_first_gap() {
    let config = Config::new(DIM_OVERWORLD);
    for (sky, expected) in [(0, 15), (15, -18)] {
        let chunks = world(
            0..=0,
            0..=0,
            -2..=0,
            None,
            None,
            Some(constant_nibbles(sky)),
            |x, y, _| {
                if y == -17 {
                    AIR_S
                } else if x == 0 {
                    STONE
                } else {
                    BEDROCK
                }
            },
        );
        let job = Job::new((0, 0), &config, &chunks);
        let view = job.view(col(0, 0)).unwrap();
        assert_eq!(job.opaque_floor(view, 0, 0, 15), expected);
    }
}

fn flat(
    block: impl Fn(i32, i32, i32) -> &'static str,
    sections: RangeInclusive<i32>,
) -> HashMap<Coord, Chunk> {
    world(
        ring_range(0),
        ring_range(0),
        sections,
        None,
        None,
        None,
        block,
    )
}

/// The superchunk's 4×4 chunks plus the 1-chunk ring.
fn ring_range(sc: i32) -> RangeInclusive<i32> {
    (sc * 4 - 1)..=(sc * 4 + 4)
}

#[derive(Debug, Clone)]
struct Blk {
    x: i32,
    y: i32,
    z: i32,
    state: String,
    light: u8,
    biome: String,
}

/// Flattens sections to world-space blocks and checks structural invariants of the output.
fn blocks(sc: Coord, data: &Surface) -> Vec<Blk> {
    let mut out = Vec::new();
    let mut keys = HashSet::new();
    for s in &data.sections {
        assert!(s.x < 4 && s.z < 4);
        assert!(keys.insert((s.x, s.z, s.y)), "duplicate section");
        assert!(!s.positions.is_empty(), "empty sections must be omitted");
        assert_eq!(s.positions.len(), s.states.len());
        assert_eq!(s.positions.len(), s.lights.len());
        assert_eq!(
            64,
            s.biomes.len(),
            "biomes are a 4x4x4 grid per section, not per voxel"
        );
        for w in s.positions.windows(2) {
            assert!(w[1] > w[0], "positions strictly increasing");
        }
        for (i, &p) in s.positions.iter().enumerate() {
            let p = p as i32;
            assert!((0..4096).contains(&p));
            out.push(Blk {
                x: sc.0 * 64 + s.x as i32 * 16 + (p & 15),
                y: s.y as i32 * 16 + (p >> 8),
                z: sc.1 * 64 + s.z as i32 * 16 + ((p >> 4) & 15),
                state: s.states[i].to_string(),
                light: s.lights[i],
                biome: s.biomes[((((p >> 8) >> 2) * 4 + (((p >> 4) & 15) >> 2)) * 4
                    + ((p & 15) >> 2)) as usize]
                    .to_string(),
            });
        }
    }
    out
}

fn lod(data: &Surface, level: usize) -> &Grid {
    &data.lods[level - 1]
}

fn cfg(dim: u8) -> Config {
    Config::new(dim)
}

// ---- overworld ------------------------------------------------------------------------------

#[test]
fn flat_world_keeps_only_the_top_layer_when_the_ring_is_supplied() {
    let chunks = world(
        ring_range(0),
        ring_range(0),
        0..=4,
        Some("minecraft:forest"),
        Some(constant_nibbles(9)),
        None,
        |_, y, _| {
            if y <= 63 { STONE } else { AIR_S }
        },
    );
    let data = extract((0, 0), DIM_OVERWORLD, &chunks);
    let b = blocks((0, 0), &data);
    assert_eq!(4096, b.len());
    assert!(
        b.iter()
            .all(|it| it.y == 63 && it.state == STONE && it.biome == "minecraft:forest")
    );
    assert!(
        b.iter().all(|it| it.light == 0xF9),
        "sky 15 (default) | block 9"
    );
    assert_eq!(16, data.sections.len());
    assert!(
        data.sections
            .iter()
            .all(|s| s.y == 3 && s.positions.len() == 256)
    );
    assert_eq!(
        vec![(0, 0), (1, 0), (2, 0), (3, 0), (0, 1)],
        data.sections
            .iter()
            .take(5)
            .map(|s| (s.x, s.z))
            .collect::<Vec<_>>(),
        "z-major chunk order"
    );

    assert_eq!(
        vec![1024, 256, 64, 16],
        data.lods
            .iter()
            .map(|g| g.heights.len())
            .collect::<Vec<_>>()
    );
    for g in &data.lods {
        assert!(g.heights.iter().all(|&h| h == 63));
        assert!(g.states.iter().all(|s| &**s == STONE));
        assert!(g.biomes.iter().all(|s| &**s == "minecraft:forest"));
        assert!(g.lights.iter().all(|&l| l == 0xF9));
    }
}

#[test]
fn missing_neighbour_chunks_follow_the_configured_policy() {
    let inner = world(0..=3, 0..=3, 0..=4, None, None, None, |_, y, _| {
        if y <= 63 { STONE } else { AIR_S }
    });
    let open = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &inner));
    // Missing neighbours expose faces but cannot supply light below the surface margin.
    assert_eq!(4096 + 252 * 2, open.len());
    assert!(
        open.iter()
            .filter(|it| it.y < 63)
            .all(|it| it.y >= 61 && (it.x == 0 || it.x == 63 || it.z == 0 || it.z == 63))
    );

    let closed_cfg = Config {
        missing_chunk_is_air: false,
        ..cfg(DIM_OVERWORLD)
    };
    let closed = blocks((0, 0), &extract_with((0, 0), &closed_cfg, &inner));
    assert_eq!(4096, closed.len());
}

#[test]
fn adjacent_superchunks_join_without_seams_or_duplicates() {
    // Step at the superchunk border x = 64: west plateau at y=10, east plateau at y=20.
    let chunks = world(-1..=8, -1..=4, 0..=1, None, None, None, |x, y, _| {
        if y <= (if x < 64 { 10 } else { 20 }) {
            STONE
        } else {
            AIR_S
        }
    });
    let west = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    let east = blocks((1, 0), &extract((1, 0), DIM_OVERWORLD, &chunks));

    assert_eq!(
        4096,
        west.len(),
        "west side of the cliff is hidden by the east plateau"
    );
    assert!(west.iter().all(|it| it.y == 10 && (0..=63).contains(&it.x)));

    let wall: Vec<_> = east.iter().filter(|it| it.y < 20).collect();
    assert_eq!(
        9 * 64,
        wall.len(),
        "cliff face y=11..19 emitted once, by the owning superchunk"
    );
    assert!(
        wall.iter()
            .all(|it| it.x == 64 && (11..=19).contains(&it.y))
    );
    assert_eq!(4096 + 9 * 64, east.len());

    let all: Vec<_> = west
        .iter()
        .chain(east.iter())
        .map(|it| (it.x, it.y, it.z))
        .collect();
    assert_eq!(all.len(), all.iter().collect::<HashSet<_>>().len());
}

#[test]
fn water_hides_its_interior_but_keeps_plants_and_dark_seabed() {
    let kelp = "minecraft:kelp_plant";
    let slab = "minecraft:oak_slab[type=bottom,waterlogged=true]";
    let chunks = world(
        ring_range(0),
        ring_range(0),
        -2..=4,
        None,
        None,
        Some(constant_nibbles(0)),
        |x, y, z| match (x, y, z) {
            (_, ..=-20, _) => STONE,
            (15, -19..=45, 24) => kelp,
            (16, 45, 24) => slab,
            (_, ..=62, _) => WATER_S,
            _ => AIR_S,
        },
    );
    let data = extract((0, 0), DIM_OVERWORLD, &chunks);
    let b = blocks((0, 0), &data);
    assert_eq!(
        4096,
        b.iter()
            .filter(|v| v.y == -20 && v.state == STONE && v.light == 0)
            .count()
    );
    assert_eq!(4096, b.iter().filter(|v| v.state == WATER_S).count());
    assert!(b.iter().filter(|v| v.state == WATER_S).all(|v| v.y == 62));
    assert_eq!(65, b.iter().filter(|v| v.state == kelp).count());
    assert_eq!(1, b.iter().filter(|v| v.state == slab).count());
    assert!(lod(&data, 1).heights.iter().all(|&h| h == 62));
    assert!(lod(&data, 1).states.iter().all(|s| &**s == WATER_S));
}

#[test]
fn lod_cells_pick_the_highest_column_at_each_level() {
    let chunks = flat(
        |x, y, z| {
            let h = if x == 5 && z == 9 { 80 } else { 63 };
            if y <= h { STONE } else { AIR_S }
        },
        0..=5,
    );
    let data = extract((0, 0), DIM_OVERWORLD, &chunks);
    let l1 = lod(&data, 1); // 2-block cells, 32×32
    assert_eq!(80, l1.heights[(9 / 2) * 32 + 5 / 2]);
    assert_eq!(63, l1.heights[(9 / 2) * 32 + 6 / 2]);
    let l2 = lod(&data, 2); // 4-block cells, 16×16
    assert_eq!(80, l2.heights[(9 / 4) * 16 + 5 / 4]);
    assert_eq!(255, l2.heights.iter().filter(|&&h| h == 63).count());
    // flat layer minus the tower's covered y=63 block, plus the tower's exposed blocks y=64..80
    assert_eq!(4096 - 1 + 17, blocks((0, 0), &data).len());

    assert_eq!(
        vec![1024, 256, 64, 16],
        data.lods
            .iter()
            .map(|g| g.heights.len())
            .collect::<Vec<_>>()
    );
}

#[test]
fn empty_superchunk_yields_no_sections_and_empty_lod_cells() {
    let data = extract((5, -3), DIM_OVERWORLD, &HashMap::new());
    assert!(data.sections.is_empty());
    for g in &data.lods {
        assert!(g.heights.iter().all(|&h| h == 0));
        assert!(g.states.iter().all(|s| &**s == AIR_S));
        assert!(g.biomes.iter().all(|s| &**s == "minecraft:plains"));
        assert!(g.lights.iter().all(|&l| l == 0));
    }
}

// ---- nether ---------------------------------------------------------------------------------

/// Floor 0..31, open cave 32..111, ceiling 112..122, bedrock roof 123..127; one solid pillar at (20, 20).
fn nether_world() -> HashMap<Coord, Chunk> {
    flat(
        |x, y, z| {
            if y >= 123 {
                BEDROCK
            } else if (x == 20 && z == 20) || y <= 31 || y >= 112 {
                NETHERRACK
            } else {
                AIR_S
            }
        },
        0..=7,
    )
}

#[test]
fn nether_only_considers_blocks_below_the_ceiling_cut() {
    let config = cfg(DIM_NETHER);
    assert_eq!(120, config.ceiling_cut_y);
    let data = extract((0, 0), DIM_NETHER, &nether_world());
    let b = blocks((0, 0), &data);

    assert!(
        b.iter().all(|it| it.state != BEDROCK),
        "bedrock roof is cut away"
    );
    assert!(b.iter().all(|it| it.y < 120));
    assert!(
        b.iter().all(|it| (it.light >> 4) == 0),
        "no sky light in the Nether"
    );
    let flat_part: Vec<_> = b.iter().filter(|it| !(it.x == 20 && it.z == 20)).collect();
    assert_eq!(
        HashSet::from([31, 112, 119]),
        flat_part.iter().map(|it| it.y).collect::<HashSet<_>>(),
        "Nether cave floor is not clipped by the Overworld depth limit"
    );
    assert_eq!(4095 * 3, flat_part.len());
    let mut pillar: Vec<i32> = b
        .iter()
        .filter(|it| it.x == 20 && it.z == 20)
        .map(|it| it.y)
        .collect();
    pillar.sort();
    assert_eq!((32..=111).chain([119]).collect::<Vec<_>>(), pillar);
    assert!(lod(&data, 1).heights.iter().all(|&h| h == 119));
    assert!(lod(&data, 1).states.iter().all(|s| &**s == NETHERRACK));
}

/// Bedrock at y=127 only, ground up to y=59, a 5×5 brick building from y=60 to 63.
fn roofed_world() -> HashMap<Coord, Chunk> {
    flat(
        |x, y, z| {
            if y == 127 {
                BEDROCK
            } else if y <= 59 {
                NETHERRACK
            } else if (60..=63).contains(&y) && (10..=14).contains(&x) && (10..=14).contains(&z) {
                "minecraft:bricks"
            } else {
                AIR_S
            }
        },
        0..=7,
    )
}

#[test]
fn nether_maps_the_y60_building_and_never_the_y127_bedrock() {
    let data = extract((0, 0), DIM_NETHER, &roofed_world());
    let b = blocks((0, 0), &data);
    assert!(b.iter().all(|it| it.state != BEDROCK && it.y < 120));
    assert_eq!(
        4071,
        b.iter()
            .filter(|it| it.y == 59 && it.state == NETHERRACK)
            .count()
    );
    assert_eq!(
        25,
        b.iter()
            .filter(|it| it.y == 63 && it.state == "minecraft:bricks")
            .count()
    );
    assert_eq!(
        16 * 3,
        b.iter()
            .filter(|it| (60..=62).contains(&it.y) && it.state == "minecraft:bricks")
            .count(),
        "only the building shell"
    );
    assert_eq!(4071 + 25 + 48, b.len());
    assert_eq!(63, lod(&data, 1).heights[(12 / 2) * 32 + 12 / 2]);
    assert_eq!(59, lod(&data, 1).heights[0]);
}

#[test]
fn overworld_keeps_both_a_floating_ceiling_and_the_ground_beneath_it() {
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &roofed_world()));
    assert_eq!(
        4096,
        b.iter()
            .filter(|it| it.y == 127 && it.state == BEDROCK)
            .count(),
        "floating canopy is kept"
    );
    assert_eq!(
        4071,
        b.iter()
            .filter(|it| it.y == 59 && it.state == NETHERRACK)
            .count(),
        "ground under floating canopy is kept"
    );
    assert_eq!(
        25,
        b.iter()
            .filter(|it| it.y == 63 && it.state == "minecraft:bricks")
            .count(),
        "building under floating canopy is kept"
    );
}

#[test]
fn floating_platform_high_above_ocean_keeps_water_surface_and_seabed_while_hiding_deep_caves() {
    // Y=100 grass platform 38 blocks above Y=62 sea level, seabed at Y=55, closed deep cave at Y=10..15.
    let grass = "minecraft:grass_block[snowy=false]";
    let chunks = flat(
        move |x, y, z| {
            if y == 100 && (10..=50).contains(&x) && (10..=50).contains(&z) {
                grass
            } else if (56..=62).contains(&y) {
                WATER_S
            } else if (10..=15).contains(&y) && (20..=30).contains(&x) && (20..=30).contains(&z) {
                AIR_S
            } else if y <= 55 {
                STONE
            } else {
                AIR_S
            }
        },
        0..=6,
    );
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    let under: HashSet<(i32, &str)> = b
        .iter()
        .filter(|it| it.x == 30 && it.z == 30)
        .map(|it| (it.y, it.state.as_str()))
        .collect();
    assert_eq!(
        HashSet::from([(100, grass), (62, WATER_S), (55, STONE)]),
        under,
        "platform, ocean surface, and seabed are all kept while the deep cave at y=10..15 stays hidden"
    );
}

#[test]
fn thick_high_altitude_floating_build_keeps_ground_and_ocean_beneath_while_mountain_and_deep_caves_stay_culled()
 {
    let r = |v: i32, a: i32, b: i32| (a..=b).contains(&v);
    let chunks = world(
        ring_range(0),
        ring_range(0),
        -3..=31,
        None,
        None,
        Some(constant_nibbles(0)),
        move |x, y, z| {
            if r(x, 10, 26) && r(z, 10, 26) && r(y, 471, 500) {
                STONE
            } else if r(x, 38, 56) && r(z, 38, 56) && y <= 200 {
                if r(x, 42, 52) && r(z, 42, 52) && r(y, 80, 94) {
                    AIR_S
                } else {
                    STONE
                }
            } else if r(x, 14, 22) && r(z, 14, 22) && r(y, -40, -1) {
                AIR_S
            } else if r(y, 56, 62) {
                WATER_S
            } else if y <= 55 {
                STONE
            } else {
                AIR_S
            }
        },
    );
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    let under: HashSet<(i32, &str)> = b
        .iter()
        .filter(|it| it.x == 18 && it.z == 18)
        .map(|it| (it.y, it.state.as_str()))
        .collect();
    assert_eq!(
        HashSet::from([(500, STONE), (471, STONE), (62, WATER_S), (55, STONE)]),
        under,
        "30-block-thick aircraft at Y=500 keeps ocean surface and seabed beneath, while deep -40..-1 cavern stays hidden"
    );
    assert!(
        !b.iter()
            .any(|it| it.x == 47 && it.z == 47 && r(it.y, 79, 95)),
        "closed mountain cave inside solid Y=200 mountain stays culled"
    );
}

#[test]
fn sky_lit_blocks_below_the_depth_threshold_are_always_preserved() {
    // Closed deep cavity at Y=10..15 whose section y=0..15 carries sky light 6 (e.g. sunlit ravine/quarry).
    let mut chunks = HashMap::new();
    for cz in ring_range(0) {
        for cx in ring_range(0) {
            let mut chunk = Chunk::new();
            for sy in 0..=4 {
                let sky = if sy == 0 {
                    constant_nibbles(6)
                } else {
                    constant_nibbles(0)
                };
                chunk.insert(
                    sy as i16,
                    section(None, None, Some(sky), |lx, ly, lz| {
                        let (wx, wy, wz) = (cx * 16 + lx, sy * 16 + ly, cz * 16 + lz);
                        if wy > 63
                            || (10..=20).contains(&wx)
                                && (10..=20).contains(&wz)
                                && (10..=15).contains(&wy)
                        {
                            AIR_S
                        } else {
                            STONE
                        }
                    }),
                );
            }
            chunks.insert((cx, cz), chunk);
        }
    }
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    assert!(
        b.iter().any(|it| it.x == 15 && it.z == 15 && it.y == 9),
        "sky-lit floor below threshold is kept"
    );
}

#[test]
fn missing_sky_light_array_below_a_lit_section_resolves_to_0_instead_of_15() {
    // Paper/Anvil omits SkyLight on dark sections (sy=3 under a Y=100 roof) while sy=6 carries one.
    let mut chunks = HashMap::new();
    for cz in ring_range(0) {
        for cx in ring_range(0) {
            let mut chunk = Chunk::new();
            for sy in 0..=6 {
                let sky = (sy == 6).then(|| constant_nibbles(15));
                chunk.insert(
                    sy as i16,
                    section(None, None, sky, |_, ly, _| {
                        let wy = sy * 16 + ly;
                        if wy == 100 {
                            "minecraft:grass_block[snowy=false]"
                        } else if (56..=62).contains(&wy) {
                            WATER_S
                        } else if wy <= 55 {
                            STONE
                        } else {
                            AIR_S
                        }
                    }),
                );
            }
            chunks.insert((cx, cz), chunk);
        }
    }
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    let water_row: Vec<_> = b
        .iter()
        .filter(|it| it.y == 62 && it.state == WATER_S)
        .collect();
    assert_eq!(4096, water_row.len());
    assert!(
        water_row.iter().all(|it| (it.light >> 4) == 0),
        "dark section with omitted SkyLight must stay in shadow"
    );
}

// ---- config / culling / light -----------------------------------------------------------------

#[test]
fn defaults_follow_the_agreed_contract() {
    let c = cfg(DIM_OVERWORLD);
    assert_eq!(28, c.depth_below_surface);
    assert!(!c.include_deep_caves);
    assert_eq!(120, c.ceiling_cut_y);
    assert!(c.missing_chunk_is_air);
    assert_eq!(0, cfg(DIM_NETHER).default_sky());
    assert_eq!(15, cfg(DIM_END).default_sky());
}

/// Solid stone up to y=63 with a closed 11³ air cavity at x,z 10..20, y in `cavity`.
fn cavity_world(cavity: RangeInclusive<i32>) -> HashMap<Coord, Chunk> {
    flat(
        move |x, y, z| {
            if y > 63 || ((10..=20).contains(&x) && (10..=20).contains(&z) && cavity.contains(&y)) {
                AIR_S
            } else {
                STONE
            }
        },
        0..=4,
    )
}

#[test]
fn deep_caves_are_dropped_by_default_and_kept_on_request() {
    let deep = cavity_world(20..=30);
    assert_eq!(
        4096,
        blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &deep)).len()
    );
    let keep = Config {
        include_deep_caves: true,
        ..cfg(DIM_OVERWORLD)
    };
    assert_eq!(
        4096 + 6 * 121,
        blocks((0, 0), &extract_with((0, 0), &keep, &deep)).len()
    );
    // Dark shallow cavity beneath a 17-block solid terrain anchor.
    assert_eq!(
        4096,
        blocks(
            (0, 0),
            &extract((0, 0), DIM_OVERWORLD, &cavity_world(36..=46))
        )
        .len()
    );
    // Shallow caves under a 13-block rock roof are also culled.
    assert_eq!(
        4096,
        blocks(
            (0, 0),
            &extract((0, 0), DIM_OVERWORLD, &cavity_world(40..=50))
        )
        .len()
    );
    // Thin roofs (2 blocks below sea level) still count as overhangs and keep their underside/floor.
    assert_eq!(
        4096 + 6 * 121,
        blocks(
            (0, 0),
            &extract((0, 0), DIM_OVERWORLD, &cavity_world(51..=61))
        )
        .len()
    );
}

#[test]
fn seabed_crust_mountain_spring_and_deep_seabed_lit_chamber_stay_culled() {
    let zero_sky = vec![0u8; NIBBLE_BYTES];
    let lit_blk = vec![0x99u8; NIBBLE_BYTES];
    // 1) Deep ocean seabed crust (3 blocks at y=28..30) over a lit underground chamber at y=10..20.
    let mut ocean = flat(
        |x, y, z| match y {
            ..=9 => STONE,
            10..=20 if (10..=20).contains(&x) && (10..=20).contains(&z) => AIR_S,
            10..=30 => STONE,
            31..=62 => WATER_S,
            _ => AIR_S,
        },
        0..=4,
    );
    for c in ocean.values_mut() {
        for (&sy, sec) in c.iter_mut() {
            sec.sky = Some(zero_sky.clone());
            if sy <= 1 {
                sec.block = Some(lit_blk.clone());
            }
        }
    }
    let ob = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &ocean));
    assert!(
        ob.iter().all(|v| v.y >= 30),
        "3-block seabed anchors the floor and blocks lit chamber rescue under deep ocean"
    );

    // 2) Mountain (y<=140) with a sealed dark cave at y=90..100 containing a water spring at y=95.
    let mut mtn = flat(
        |x, y, z| match y {
            ..=89 => STONE,
            95 if (12..=18).contains(&x) && (12..=18).contains(&z) => WATER_S,
            90..=100 if (10..=20).contains(&x) && (10..=20).contains(&z) => AIR_S,
            90..=140 => STONE,
            _ => AIR_S,
        },
        0..=9,
    );
    for c in mtn.values_mut() {
        for sec in c.values_mut() {
            sec.sky = Some(zero_sky.clone());
        }
    }
    let mb = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &mtn));
    assert_eq!(
        4096,
        mb.len(),
        "underground water spring above sea level must not expose mountain cave"
    );
}

#[test]
fn block_light_saves_only_shallow_cavity_faces() {
    for (lo, expected) in [(36, vec![35]), (20, vec![])] {
        let mut chunks = cavity_world(lo..=lo + 10);
        let light = (0..NIBBLE_BYTES)
            .map(|i| if i / 128 == 4 { 0x99 } else { 0 })
            .collect::<Vec<_>>();
        for c in chunks.values_mut() {
            c.get_mut(&((lo >> 4) as i16)).unwrap().block = Some(light.clone());
        }
        let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
        assert_eq!(
            expected,
            b.iter()
                .filter(|v| v.x == 15 && v.z == 15 && v.y != 63)
                .map(|v| v.y)
                .collect::<Vec<_>>()
        );
    }
}

#[test]
fn shaped_blocks_of_the_same_id_do_not_hide_each_other() {
    let slab = "minecraft:oak_slab[type=bottom,waterlogged=false]";
    let chunks = flat(
        move |_, y, _| match y {
            ..=59 => STONE,
            60..=62 => slab,
            _ => AIR_S,
        },
        0..=4,
    );
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    assert_eq!(3 * 4096, b.iter().filter(|it| it.state == slab).count());
}

#[test]
fn light_is_taken_from_the_voxel_itself() {
    // Local y=0 of every section is block-lit (15), everything else 0.
    let raw: Vec<u8> = (0..NIBBLE_BYTES)
        .map(|i| if i < 128 { 0xFF } else { 0 })
        .collect();
    let chunks = world(
        ring_range(0),
        ring_range(0),
        0..=1,
        None,
        Some(raw),
        None,
        |_, y, _| if y <= 15 { STONE } else { AIR_S },
    );
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    assert_eq!(4096, b.len());
    assert!(
        b.iter().all(|it| it.y == 15 && it.light == 0xF0),
        "sky 15 (default) | own block light 0"
    );
}

#[test]
fn invalid_light_lengths_are_treated_as_absent() {
    let chunks = world(
        ring_range(0),
        ring_range(0),
        0..=1,
        None,
        Some(vec![0xFF; 100]),
        Some(vec![0; 7]),
        |_, y, _| {
            if y <= 15 { STONE } else { AIR_S }
        },
    );
    let b = blocks((0, 0), &extract((0, 0), DIM_OVERWORLD, &chunks));
    assert!(
        b.iter().all(|it| it.light == 0xF0),
        "default sky 15, missing block light 0"
    );
}

#[test]
fn each_section_carries_exactly_64_biome_cells() {
    let chunks = world(
        ring_range(0),
        ring_range(0),
        0..=4,
        Some("minecraft:desert"),
        None,
        None,
        |_, y, _| {
            if y <= 63 { STONE } else { AIR_S }
        },
    );
    let data = extract((0, 0), DIM_OVERWORLD, &chunks);
    assert!(!data.sections.is_empty());
    assert!(
        data.sections
            .iter()
            .all(|s| s.biomes.len() == 64 && s.biomes.iter().all(|b| &**b == "minecraft:desert"))
    );
}

#[test]
fn biome_falls_back_to_the_nearest_section_with_biomes() {
    // Biomes only on sy=0; blocks reach sy=1, whose biome cells clamp to sy=0's top row.
    let mut chunks = HashMap::new();
    for cz in ring_range(0) {
        for cx in ring_range(0) {
            let mut chunk = Chunk::new();
            chunk.insert(
                0,
                section(Some("minecraft:desert"), None, None, |_, _, _| STONE),
            );
            chunk.insert(
                1,
                section(
                    None,
                    None,
                    None,
                    |_, ly, _| if ly <= 3 { STONE } else { AIR_S },
                ),
            );
            chunks.insert((cx, cz), chunk);
        }
    }
    let data = extract((0, 0), DIM_OVERWORLD, &chunks);
    let b = blocks((0, 0), &data);
    assert_eq!(4096, b.len());
    assert!(
        b.iter()
            .all(|it| it.y == 19 && it.biome == "minecraft:desert")
    );
    assert!(
        lod(&data, 4)
            .biomes
            .iter()
            .all(|s| &**s == "minecraft:desert")
    );
}

#[test]
fn biome_fallback_clamps_to_the_nearest_face_and_breaks_ties_downward() {
    let mut chunk = Chunk::new();
    for (sy, biome) in [(-2, "minecraft:ocean"), (2, "minecraft:desert")] {
        let mut s = Section {
            biomes: vec![Arc::from(DEFAULT_BIOME), Arc::from(biome)],
            biome_indices: vec![0; BIOMES],
            ..Section::default()
        };
        let edge = if sy < 0 { 48 } else { 0 };
        s.biome_indices[edge..edge + 16].fill(1);
        chunk.insert(sy, s);
    }
    let view = ChunkView::new(&chunk, &mut HashMap::new());
    let sample = |y| view.biome(0, y, 0).unwrap().as_ref();
    assert_eq!(sample(-33), DEFAULT_BIOME);
    assert_eq!(sample(-1), "minecraft:ocean");
    assert_eq!(sample(0), "minecraft:ocean");
    assert_eq!(sample(15), "minecraft:ocean");
    assert_eq!(sample(16), "minecraft:desert");
    assert_eq!(sample(48), DEFAULT_BIOME);
}

#[test]
fn sparse_end_chunk_emits_only_non_air_sections_in_y_order() {
    let mut chunk = Chunk::new();
    for (sy, name) in [(-3, END_STONE), (-1, AIR_S), (2, END_STONE)] {
        chunk.insert(
            sy,
            Section {
                states: vec![Arc::from(name)],
                ..Section::default()
            },
        );
    }
    let data = extract((-1, -1), DIM_END, &HashMap::from([((-1, -1), chunk)]));
    let emitted: Vec<_> = data.sections.iter().map(|s| (s.x, s.z, s.y)).collect();
    assert_eq!(emitted, [(3, 3, -3), (3, 3, 2)]);
    assert_eq!(lod(&data, 4).heights[15], 47);
}

// ---- end ------------------------------------------------------------------------------------

#[test]
fn end_keeps_floating_island_undersides_and_sides() {
    let chunks = flat(
        |x, y, z| {
            if (16..=47).contains(&x) && (16..=47).contains(&z) && (50..=60).contains(&y) {
                END_STONE
            } else {
                AIR_S
            }
        },
        0..=4,
    );
    let data = extract((0, 0), DIM_END, &chunks);
    let b = blocks((0, 0), &data);
    assert_eq!(1024, b.iter().filter(|it| it.y == 60).count());
    assert_eq!(1024, b.iter().filter(|it| it.y == 50).count());
    assert_eq!(
        124 * 9,
        b.iter().filter(|it| (51..=59).contains(&it.y)).count()
    );
    assert_eq!(1024 * 2 + 124 * 9, b.len());
    let l1 = lod(&data, 1);
    assert_eq!(256, l1.heights.iter().filter(|&&h| h == 60).count());
    assert_eq!(
        1024 - 256,
        l1.states.iter().filter(|s| &***s == AIR_S).count(),
        "void cells stay empty"
    );
}

// ---- LOD1..4 floating underlay (port of the Kotlin underlay tests) ---------------------------

const GRASS: &str = "minecraft:grass_block[snowy=false]";
const RAIL: &str = "minecraft:rail[shape=east_west,waterlogged=false]";
const LEAVES: &str = "minecraft:oak_leaves[distance=1,persistent=false,waterlogged=false]";

/// LOD1 cell index of world column (x, z) inside superchunk (0, 0).
fn cell1(x: i32, z: i32) -> u32 {
    ((z / 2) * 32 + x / 2) as u32
}

fn under(g: &Grid, cell: u32) -> &Underlay {
    let mut it = g.underlay.iter().filter(|u| u.cell == cell);
    let u = it.next().expect("underlay record");
    assert!(it.next().is_none());
    u
}

/// Hollow 20×20 station x,z in 20..39: floor y=100, roof y=106, 5-high interior; ocean (sea y=62) or land below.
fn station_world(sky: u8, ocean: bool) -> HashMap<Coord, Chunk> {
    let block = move |x: i32, y: i32, z: i32| -> &'static str {
        let inside = (20..=39).contains(&x) && (20..=39).contains(&z);
        let shell = x == 20 || x == 39 || z == 20 || z == 39;
        if inside && (y == 100 || y == 106 || (shell && (101..=105).contains(&y))) {
            STONE
        } else if ocean && (56..=62).contains(&y) {
            WATER_S
        } else if !ocean && y == 64 {
            GRASS
        } else if y <= if ocean { 55 } else { 63 } {
            STONE
        } else {
            AIR_S
        }
    };
    world(
        ring_range(0),
        ring_range(0),
        0..=7,
        None,
        None,
        Some(constant_nibbles(sky)),
        block,
    )
}

#[test]
fn wide_floating_station_over_ocean_records_its_deck_and_the_sea_beneath_with_or_without_sky_light()
{
    for sky in [15u8, 0] {
        let data = extract((0, 0), 0, &station_world(sky, true));
        let l1 = lod(&data, 1);
        let i = cell1(30, 30);
        assert_eq!(l1.heights[i as usize], 106, "cell top is untouched");
        assert_eq!(&*l1.states[i as usize], STONE);
        let u = under(l1, i);
        assert_eq!(u.deck_bottom, 100, "5-high interior is not an open gap");
        assert_eq!(u.ground_y, 62);
        assert_eq!(&*u.ground_state, WATER_S);
        assert_eq!(&*u.ground_biome, DEFAULT_BIOME);
        assert_eq!(u.ground_light, sky << 4);
        assert_eq!(
            l1.underlay.len(),
            100,
            "exactly the 10×10 station cells float"
        );
        assert!(l1.underlay.windows(2).all(|w| w[0].cell < w[1].cell));
        let l4 = lod(&data, 4);
        assert_eq!(l4.underlay.len(), 4);
        assert!(
            l4.underlay
                .iter()
                .all(|u| u.deck_bottom == 100 && u.ground_y == 62)
        );
        assert!(
            l1.underlay.iter().all(|u| u.cell != cell1(10, 10)),
            "open ocean is grounded"
        );
    }
}

#[test]
fn wide_floating_station_over_land_floats_with_sky_light_and_above_the_open_sky_gap_without_it() {
    let lit_data = extract((0, 0), 0, &station_world(15, false));
    let lit = lod(&lit_data, 2);
    let u = under(lit, ((30 / 4) * 16 + 30 / 4) as u32);
    assert_eq!((u.deck_bottom, u.ground_y), (100, 64));
    assert_eq!(&*u.ground_state, GRASS);
    let dark_data = extract((0, 0), 0, &station_world(0, false));
    let spans = |g: &Grid| {
        g.underlay
            .iter()
            .map(|u| (u.cell, u.deck_bottom, u.ground_y))
            .collect::<Vec<_>>()
    };
    assert_eq!(spans(lit), spans(lod(&dark_data, 2)));
}

#[test]
fn double_floating_layers_keep_the_sea_below_a_railway_that_runs_under_a_station() {
    let chunks = world(
        ring_range(0),
        ring_range(0),
        0..=7,
        None,
        None,
        Some(constant_nibbles(15)),
        |x, y, z| {
            if (20..=39).contains(&x) && (20..=39).contains(&z) && (115..=120).contains(&y) {
                STONE
            } else if (28..=31).contains(&z) && y == 90 {
                RAIL
            } else if (28..=31).contains(&z) && y == 89 {
                STONE
            } else if (56..=62).contains(&y) {
                WATER_S
            } else if y <= 55 {
                STONE
            } else {
                AIR_S
            }
        },
    );
    let data = extract((0, 0), 0, &chunks);
    let l1 = lod(&data, 1);
    let s = under(l1, cell1(30, 30));
    assert_eq!(
        (s.deck_bottom, s.ground_y, &*s.ground_state),
        (115, 62, WATER_S)
    );
    let b = under(l1, cell1(30, 22));
    assert_eq!((b.deck_bottom, b.ground_y), (115, 62));
    let r = under(l1, cell1(10, 30));
    assert_eq!(
        (r.deck_bottom, r.ground_y, &*r.ground_state),
        (89, 62, WATER_S)
    );
    assert_eq!(l1.heights[cell1(10, 30) as usize], 90);
}

#[test]
fn multi_story_floating_machine_with_thick_floors_and_upper_water_reaches_real_ground() {
    let over_ocean = world(
        ring_range(0),
        ring_range(0),
        0..=10,
        None,
        None,
        Some(constant_nibbles(15)),
        |x, y, z| {
            let m = (20..=39).contains(&x) && (20..=39).contains(&z);
            if m && ((158..=160).contains(&y)
                || (135..=140).contains(&y)
                || (113..=114).contains(&y))
            {
                STONE
            } else if (m && y == 115) || (56..=62).contains(&y) {
                WATER_S
            } else if y <= 55 {
                STONE
            } else {
                AIR_S
            }
        },
    );
    let ocean_data = extract((0, 0), 0, &over_ocean);
    let oc = under(lod(&ocean_data, 1), cell1(30, 30));
    assert_eq!(
        (oc.deck_bottom, oc.ground_y, &*oc.ground_state),
        (158, 62, WATER_S)
    );

    let over_hill = world(
        ring_range(0),
        ring_range(0),
        0..=11,
        None,
        None,
        Some(constant_nibbles(15)),
        |x, y, z| {
            let m = (20..=39).contains(&x) && (20..=39).contains(&z);
            if m && ((170..=172).contains(&y) || (140..=145).contains(&y)) {
                STONE
            } else if y == 85 {
                GRASS
            } else if (51..=84).contains(&y) || y <= 39 {
                STONE
            } else {
                AIR_S
            }
        },
    );
    let hill_data = extract((0, 0), 0, &over_hill);
    let hc = under(lod(&hill_data, 1), cell1(30, 30));
    assert_eq!(
        (hc.deck_bottom, hc.ground_y, &*hc.ground_state),
        (170, 85, GRASS)
    );
}

#[test]
fn grounded_hollow_house_tower_and_short_tree_canopy_never_float() {
    let chunks = world(
        ring_range(0),
        ring_range(0),
        0..=7,
        None,
        None,
        Some(constant_nibbles(0)),
        |x, y, z| {
            let house = (20..=39).contains(&x) && (20..=39).contains(&z);
            let shell = x == 20 || x == 39 || z == 20 || z == 39;
            let hall = house && (y == 80 || (shell && (64..=79).contains(&y)));
            let tower = (50..=53).contains(&x) && (50..=53).contains(&z) && y <= 200;
            if hall || tower {
                STONE
            } else if (4..=8).contains(&x) && (4..=8).contains(&z) && (67..=68).contains(&y) {
                LEAVES
            } else if x == 6 && z == 6 && (64..=66).contains(&y) {
                "minecraft:oak_log[axis=y]"
            } else if y <= 63 {
                STONE
            } else {
                AIR_S
            }
        },
    );
    let data = extract((0, 0), 0, &chunks);
    assert!(
        data.lods.iter().all(|g| g.underlay.is_empty()),
        "no underlay for grounded builds"
    );
    let lit = world(
        ring_range(0),
        ring_range(0),
        0..=4,
        None,
        None,
        Some(constant_nibbles(15)),
        |x, y, z| {
            if (4..=8).contains(&x) && (4..=8).contains(&z) && (67..=68).contains(&y) {
                LEAVES
            } else if y <= 63 {
                STONE
            } else {
                AIR_S
            }
        },
    );
    assert!(
        extract((0, 0), 0, &lit)
            .lods
            .iter()
            .all(|g| g.underlay.is_empty())
    );
}

#[test]
fn nether_and_end_never_carry_underlay_records() {
    assert!(
        extract_with((0, 0), &cfg(DIM_NETHER), &roofed_world())
            .lods
            .iter()
            .all(|g| g.underlay.is_empty())
    );
    let island = flat(
        |x, y, z| {
            if (16..=47).contains(&x) && (16..=47).contains(&z) && (50..=60).contains(&y) {
                END_STONE
            } else {
                AIR_S
            }
        },
        0..=4,
    );
    assert!(
        extract_with((0, 0), &cfg(DIM_END), &island)
            .lods
            .iter()
            .all(|g| g.underlay.is_empty())
    );
    assert!(
        extract((0, 0), 0, &roofed_world())
            .lods
            .iter()
            .all(|g| !g.underlay.is_empty())
    );
}

#[test]
fn outermost_section_heights_extract_and_encode_without_overflow() {
    for dim in [DIM_OVERWORLD, DIM_NETHER, DIM_END] {
        for y in [i16::MIN, i16::MAX] {
            let section = Section {
                states: vec![Name::from("minecraft:stone")],
                ..Default::default()
            };
            let chunks = HashMap::from([((-4, -4), Chunk::from([(y, section)]))]);
            let s = extract((-1, -1), dim, &chunks);
            let top = (i32::from(y) << 4) + 15;
            // The Nether ceiling cut hides everything above it.
            let shown = dim != DIM_NETHER || top < 120;
            assert_eq!(s.sections.len(), usize::from(shown), "dim {dim} y {y}");
            if shown {
                assert_eq!(s.lods[0].heights[0], top);
            }
            crate::vmap::encode((-1, -1), &s, &mut crate::vmap::Palette::default()).unwrap();
        }
    }
}
