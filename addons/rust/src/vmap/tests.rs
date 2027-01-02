use super::payload::grid_cells;
use super::*;
use crate::model::{Grid, Name, Surface, SurfaceSection, Underlay};
use std::sync::Arc;

fn nm(s: &str) -> Name {
    Arc::from(s)
}

fn grid(lod: usize, top: i32, state: &str) -> Grid {
    let n = grid_cells(lod);
    Grid {
        heights: (0..n).map(|i| top - (i % 3) as i32).collect(),
        states: vec![nm(state); n],
        biomes: vec![nm("minecraft:plains"); n],
        lights: vec![0xf0; n],
        underlay: Vec::new(),
    }
}

fn surface(state: &str, top: i32) -> Surface {
    Surface {
        sections: vec![SurfaceSection {
            x: 0,
            z: 2,
            y: -4,
            positions: vec![0, 130, 4095],
            states: vec![nm(state); 3],
            lights: vec![0xf0, 0x21, 0x0f],
            biomes: vec![nm("minecraft:plains"); 64],
        }],
        lods: [
            grid(1, top, state),
            grid(2, top, state),
            grid(3, top, state),
            grid(4, top, state),
        ],
    }
}

fn regions(list: &[(i32, i32)]) -> BTreeSet<(i32, i32)> {
    list.iter().copied().collect()
}

fn header_of(path: &Path) -> Header {
    Image::open(path).unwrap().header
}

fn directory_of(path: &Path) -> Vec<Entry> {
    Image::open(path).unwrap().directory().unwrap()
}

/// Shard s.0.0 with superchunks (0,0) [region (0,0)] and (9,1) [region (1,0)], plus palette.vpal.
fn build(dir: &Path) -> PathBuf {
    let path = dir.join(shard_file_name((0, 0)));
    let mut p = load_global(dir, 0).unwrap();
    let mut w = Writer::start(&path, 0, 3, &p, &BTreeSet::new()).unwrap();
    w.put((0, 0), &surface("minecraft:stone", 64), &mut p, 100)
        .unwrap();
    w.put((9, 1), &surface("minecraft:dirt", 70), &mut p, 100)
        .unwrap();
    p.add_state("minecraft:chest[facing=north,waterlogged=false]")
        .unwrap();
    save_global(dir, 0, &p, 3).unwrap();
    w.finish(&p).unwrap();
    path
}

fn mutate(path: &Path, f: impl FnOnce(&mut Vec<u8>)) {
    let mut b = fs::read(path).unwrap();
    f(&mut b);
    fs::write(path, b).unwrap();
}

fn files(dir: &Path) -> BTreeSet<String> {
    fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect()
}

/// Same populated region as PipelineBenchmark.kt; manual release run, not a CI timing gate.
#[test]
#[ignore = "requires YUIATLAS_BENCH_MCA; see TESTING.md"]
fn bench_region_stages() {
    use crate::{anvil::Region, surface::extract};
    use std::{collections::HashMap, hint::black_box, time::Instant};

    fn measure<T>(name: &str, f: impl Fn() -> T) -> T {
        let mut samples = Vec::new();
        for i in 0..10 {
            let start = Instant::now();
            let output = black_box(f());
            if i >= 3 {
                samples.push(start.elapsed());
            }
            drop(output);
        }
        samples.sort();
        println!("bench {name} {:?}", samples[3]);
        f()
    }

    let path = PathBuf::from(std::env::var_os("YUIATLAS_BENCH_MCA").unwrap());
    let chunks = measure("read", || {
        let region = Region::open(&path, 0, 0).unwrap();
        (0..1024)
            .map(|i| {
                let (x, z) = (i % 32, i / 32);
                ((x, z), region.chunk(x as u8, z as u8).unwrap().unwrap())
            })
            .collect::<HashMap<_, _>>()
    });
    let tiles = measure("surface", || {
        (0..64)
            .map(|i| {
                let sc = (i % 8, i / 8);
                (sc, extract(sc, 0, &chunks))
            })
            .collect::<Vec<_>>()
    });
    let raw = measure("encode", || {
        let mut p = Palette::default();
        tiles
            .iter()
            .map(|(sc, s)| encode(*sc, s, &mut p).unwrap())
            .collect::<Vec<_>>()
    });
    let frames = || raw.iter().flat_map(|t| &t.lods);
    println!("bench raw={}", frames().map(Vec::len).sum::<usize>());
    for level in [1, 3, 6, 12, 19] {
        let packed = measure(&format!("pack-{level}"), || {
            raw.iter()
                .map(|t| t.compress(level).unwrap())
                .collect::<Vec<_>>()
        });
        let stored = || packed.iter().flat_map(|t| &t.lods);
        println!("bench bytes={}", stored().map(|f| f.0.len()).sum::<usize>());
        let restored = measure(&format!("unpack-{level}"), || {
            stored()
                .map(|f| unpack(&f.0, f.1 as usize).unwrap())
                .collect::<Vec<_>>()
        });
        assert!(frames().eq(&restored));

        // Non-v1 size experiment only: one frame per row and LOD, with eight u32 lengths.
        // Never sent to Writer: random access would have to decompress eight tiles.
        if matches!(level, 3 | 19) {
            let mut grouped = 0;
            for row in raw.chunks_exact(8) {
                for lod in 0..LOD_COUNT {
                    let mut data = Vec::new();
                    for tile in row {
                        data.extend_from_slice(&(tile.lods[lod].len() as u32).to_le_bytes());
                        data.extend_from_slice(&tile.lods[lod]);
                    }
                    grouped += pack(&data, level).unwrap().len();
                }
            }
            println!("bench grouped-8 bytes={grouped}");
        }
    }
}

// ---------------------------------------------------------------- vectors

#[test]
fn crc32_is_ieee() {
    assert_eq!(crc(b"123456789"), 0xcbf4_3926);
}

#[test]
fn varint_is_shortest_leb128() {
    let mut o = Vec::new();
    put_v(&mut o, 130).unwrap();
    assert_eq!(o, [0x82, 0x01]);
    assert!(put_v(&mut o, 0x8000_0000).is_err());
    let cases: [(&[u8], Option<u32>); 8] = [
        (&[0x00], Some(0)),
        (&[0x7f], Some(127)),
        (&[0x82, 0x01], Some(130)),
        (&[0xff, 0xff, 0xff, 0xff, 0x07], Some(0x7fff_ffff)),
        (&[0x80, 0x00], None),                         // overlong
        (&[0xff, 0xff, 0xff, 0xff, 0x08], None),       // > 0x7fffffff
        (&[0x80, 0x80, 0x80, 0x80, 0x80, 0x01], None), // too long
        (&[0x80], None),                               // truncated
    ];
    for (bytes, want) in cases {
        let mut r = Rd::new(bytes);
        let got = r.v().ok();
        assert_eq!(got, want, "{bytes:02x?}");
        if want.is_some() {
            assert!(r.end().is_ok());
        }
    }
}

/// Same vector as Kotlin `VmapStoreTest` (positions `[0,130,4095]` → `00 82 01 fd 1e`).
#[test]
fn lod0_matches_kotlin_vector() {
    let mut p = Palette::default();
    let s = surface("minecraft:stone", 0);
    let raw = encode_sections(&s.sections, &mut p).unwrap();
    let mut want = vec![
        1, 0, 0, 2, 0xfc, 0xff, 3, 0, 0x00, 0x82, 0x01, 0xfd, 0x1e, 0, 0, 0, 0xf0, 0x21, 0x0f,
    ];
    want.extend([0u8; 64]);
    assert_eq!(raw, want);
    let back = decode_sections(&raw, 1, 1).unwrap();
    assert_eq!(back[0].positions, vec![0, 130, 4095]);
    assert_eq!(back[0].lights, vec![0xf0, 0x21, 0x0f]);
    assert_eq!((back[0].x, back[0].z, back[0].y), (0, 2, -4));
}

#[test]
fn repeated_names_keep_first_encounter_order_and_multibyte_ids() {
    let mut p = Palette::default();
    for i in 0..127 {
        p.add_state(&format!("test:block_{i}")).unwrap();
    }
    let mut s = surface("test:small", 0);
    let large = nm("test:large");
    s.sections[0].states = vec![nm("test:small"), large.clone(), large];
    let raw = encode_sections(&s.sections, &mut p).unwrap();
    assert_eq!(&raw[13..18], &[127, 128, 1, 128, 1]);
    assert_eq!(p.state_id(&nm("test:large")).unwrap(), 128);
}

#[test]
fn lod0_decode_rejects_bad_payloads() {
    let mut p = Palette::default();
    let raw = encode_sections(&surface("minecraft:stone", 0).sections, &mut p).unwrap();
    assert!(
        decode_sections(&raw, 0, 1).is_err(),
        "state ID out of range"
    );
    assert!(
        decode_sections(&raw, 1, 0).is_err(),
        "biome ID out of range"
    );
    let mut trailing = raw.clone();
    trailing.push(0);
    assert!(decode_sections(&trailing, 1, 1).is_err());
    let mut zero_delta = raw.clone();
    zero_delta[9] = 0x00; // second delta 130 → 0 (then 0x01 would be read as next delta)
    assert!(decode_sections(&zero_delta, 1, 1).is_err());
    let mut bad_x = raw.clone();
    bad_x[2] = 4;
    assert!(decode_sections(&bad_x, 1, 1).is_err());
    assert!(decode_sections(&raw[..raw.len() - 1], 1, 1).is_err());
}

#[test]
fn lod0_encode_validates_sections() {
    let mut p = Palette::default();
    let mut s = surface("minecraft:stone", 0);
    s.sections[0].positions = vec![0, 0, 1];
    assert!(encode_sections(&s.sections, &mut p).is_err());
    let mut s = surface("minecraft:stone", 0);
    let dup = SurfaceSection {
        x: 0,
        z: 2,
        y: -4,
        positions: vec![1],
        states: vec![nm("minecraft:stone")],
        lights: vec![0],
        biomes: vec![nm("minecraft:plains"); 64],
    };
    s.sections.push(dup);
    assert!(
        encode_sections(&s.sections, &mut p).is_err(),
        "duplicate (x,z,y)"
    );
    let mut s = surface("minecraft:stone", 0);
    s.sections[0].biomes.pop();
    assert!(encode_sections(&s.sections, &mut p).is_err());
}

#[test]
fn grid_zigzag_vector_and_roundtrip() {
    let mut p = Palette::default();
    let mut g = grid(4, 0, "minecraft:air");
    g.heights = vec![-1; 16];
    g.heights[..3].copy_from_slice(&[64, 63, 63]);
    let raw = encode_grid(4, &g, &mut p).unwrap();
    // 64 → +64 → 128; 63 → -1 → 1; 63 → 0; -1 → -64 → 127; rest 0.
    assert_eq!(&raw[..5], &[0x80, 0x01, 0x01, 0x00, 0x7f]);
    assert_eq!(raw.len(), 5 + 12 + 16 + 16 + 16);
    let (h, s, b, l, u) = decode_grid(4, &raw, 1, 1).unwrap();
    assert_eq!(h, g.heights);
    assert_eq!((s, b, l), (vec![0; 16], vec![0; 16], vec![0xf0; 16]));
    assert!(u.is_empty(), "no trailer means no underlay");
    assert!(decode_grid(4, &raw[..raw.len() - 1], 1, 1).is_err());
    assert!(decode_grid(3, &raw, 1, 1).is_err());
    g.heights[0] = HEIGHT_MAX + 1;
    assert!(encode_grid(4, &g, &mut p).is_err());
    // Out-of-range height accumulated from valid deltas.
    let mut over = vec![];
    put_v(&mut over, (HEIGHT_MAX as u32 + 1) * 2).unwrap();
    assert!(decode_grid(4, &over, 1, 1).is_err());
}

fn underlay(cell: u32, deck: i32, ground: i32, state: &str, biome: &str, light: u8) -> Underlay {
    Underlay {
        cell,
        deck_bottom: deck,
        ground_y: ground,
        ground_state: nm(state),
        ground_biome: nm(biome),
        ground_light: light,
    }
}

#[test]
fn grid_underlay_trailer_vector_roundtrip_and_rejection() {
    let mut p = Palette::default();
    let mut g = grid(4, 0, "minecraft:stone");
    g.heights = vec![70; 16];
    g.heights[3] = 100;
    g.heights[9] = 90;
    let plain = encode_grid(4, &g, &mut p).unwrap();
    g.underlay = vec![
        underlay(
            3,
            95,
            62,
            "minecraft:water[level=0]",
            "minecraft:ocean",
            0xe0,
        ),
        underlay(
            9,
            90,
            64,
            "minecraft:grass_block[snowy=false]",
            "minecraft:plains",
            0x30,
        ),
    ];
    let raw = encode_grid(4, &g, &mut p).unwrap();
    assert_eq!(
        &raw[..plain.len()],
        &plain[..],
        "trailer is appended after the 4 columns"
    );
    // 'U', count 2; cell 3, thick 5, gap 33, water 1, ocean 1, e0; delta 6, thick 0, gap 26, grass 2, plains 0, 30.
    assert_eq!(
        &raw[plain.len()..],
        &[0x55, 2, 3, 5, 33, 1, 1, 0xe0, 6, 0, 26, 2, 0, 0x30]
    );
    assert_eq!(p.state_count(), 3);
    assert_eq!(p.biome_count(), 2);
    let (h, _, _, _, u) = decode_grid(4, &raw, 3, 2).unwrap();
    assert_eq!(h, g.heights);
    assert_eq!(u, vec![(3, 95, 62, 1, 1, 0xe0), (9, 90, 64, 2, 0, 0x30)]);

    let tail = plain.len();
    let corrupt = |at: usize, v: u8| {
        let mut b = raw.clone();
        b[tail + at] = v;
        decode_grid(4, &b, 3, 2)
    };
    assert!(corrupt(0, 0x56).is_err(), "bad magic");
    assert!(corrupt(1, 0).is_err(), "zero count");
    assert!(corrupt(1, 17).is_err(), "count above n");
    assert!(corrupt(2, 16).is_err(), "cell out of range");
    assert!(corrupt(8, 0).is_err(), "cell not strictly increasing");
    assert!(corrupt(8, 13).is_err(), "cell past the grid");
    assert!(corrupt(4, 0).is_err(), "zero air gap");
    assert!(corrupt(5, 3).is_err(), "state ID out of range");
    assert!(corrupt(6, 2).is_err(), "biome ID out of range");
    assert!(
        decode_grid(4, &raw[..raw.len() - 1], 3, 2).is_err(),
        "truncated"
    );
    let mut extra = raw.clone();
    extra.push(0);
    assert!(decode_grid(4, &extra, 3, 2).is_err(), "trailing bytes");
    let mut lone = plain.clone();
    lone.push(0x55);
    assert!(
        decode_grid(4, &lone, 3, 2).is_err(),
        "magic without records"
    );
    // Deck below HEIGHT_MIN.
    let mut low = grid(4, HEIGHT_MIN, "minecraft:stone");
    low.heights = vec![HEIGHT_MIN; 16];
    let mut b = encode_grid(4, &low, &mut p).unwrap();
    b.extend_from_slice(&[0x55, 1, 0, 1, 1, 0, 0, 0]);
    assert!(decode_grid(4, &b, 3, 2).is_err());

    for bad in [
        vec![
            underlay(9, 90, 64, "minecraft:stone", "minecraft:plains", 0),
            underlay(3, 95, 62, "minecraft:stone", "minecraft:plains", 0),
        ],
        vec![underlay(
            16,
            60,
            50,
            "minecraft:stone",
            "minecraft:plains",
            0,
        )],
        vec![underlay(
            0,
            71,
            50,
            "minecraft:stone",
            "minecraft:plains",
            0,
        )],
        vec![underlay(
            0,
            60,
            60,
            "minecraft:stone",
            "minecraft:plains",
            0,
        )],
    ] {
        g.underlay = bad;
        assert!(encode_grid(4, &g, &mut p).is_err());
    }
}

#[test]
fn palette_names_are_validated() {
    let mut p = Palette::default();
    for ok in [
        "minecraft:rail[shape=east_west,waterlogged=false]",
        "mod.x-y:path/a_b.c",
        "a:b[k=v]",
    ] {
        p.add_state(ok).unwrap();
    }
    for bad in [
        "stone",
        "Minecraft:stone",
        "minecraft:stone[]",
        "minecraft:rail[waterlogged=false,shape=east_west]",
        "minecraft:rail[shape=a,shape=b]",
        "minecraft:rail[shape=east west]",
        "minecraft:rail[shape=a=b]",
        "minecraft:rail[shape=a",
        "minecraft:rail[shape=a]x",
        "a:b:c",
        ":b",
        "",
    ] {
        assert!(p.add_state(bad).is_err(), "{bad}");
    }
    assert_eq!(p.state_count(), 3);
    p.add_state("a:b[k=v]").unwrap();
    assert_eq!(p.state_count(), 3, "existing names keep their ID");
    assert!(p.biome_id(&nm("minecraft:frozen_ocean")).is_ok());
    assert!(p.biome_id(&nm("minecraft:x[a=b]")).is_err());
}

#[test]
fn palette_encoding_roundtrip_and_rejections() {
    let mut p = Palette::default();
    p.add_state("minecraft:stone").unwrap();
    p.add_state("minecraft:air").unwrap();
    p.biome_id(&nm("minecraft:plains")).unwrap();
    let raw = p.encode().unwrap();
    let mut want = vec![2, 15];
    want.extend(b"minecraft:stone");
    want.push(13);
    want.extend(b"minecraft:air");
    want.push(1);
    want.push(16);
    want.extend(b"minecraft:plains");
    assert_eq!(raw, want);
    let back = Palette::decode(&raw).unwrap();
    assert_eq!(back, p);
    let mut trailing = raw.clone();
    trailing.push(0);
    assert!(Palette::decode(&trailing).is_err());
    let mut dup = vec![2, 3];
    dup.extend(b"a:b");
    dup.push(3);
    dup.extend(b"a:b");
    dup.push(0);
    assert!(Palette::decode(&dup).is_err());
    assert!(Palette::decode(&[1, 0, 0]).is_err(), "empty name");
}

#[test]
fn palette_sizes_include_empty_and_multibyte_prefixes() {
    let mut p = Palette::default();
    assert_eq!(p.encode().unwrap(), [0, 0]);
    let name = format!("a:{}", "x".repeat(126));
    p.add_state(&name).unwrap();
    for i in 1..128 {
        p.add_state(&format!("a:b{i}")).unwrap();
    }
    let raw = p.encode().unwrap();
    assert_eq!(&raw[..4], &[0x80, 1, 0x80, 1]);
    assert_eq!(Palette::decode(&raw).unwrap(), p);
    let before = p.clone();
    assert!(p.add_state(&format!("a:{}", "x".repeat(65534))).is_err());
    assert_eq!(p, before);
}

#[test]
fn zstd_frames_are_strict() {
    let raw = b"hello hello hello hello".to_vec();
    let packed = pack(&raw, 3).unwrap();
    assert_eq!(unpack(&packed, raw.len()).unwrap(), raw);
    assert!(unpack(&packed, raw.len() + 1).is_err(), "wrong size");
    let mut two = packed.clone();
    two.extend_from_slice(&packed);
    assert!(unpack(&two, raw.len() * 2).is_err(), "concatenated frames");
    let mut tail = packed.clone();
    tail.push(0);
    assert!(unpack(&tail, raw.len()).is_err(), "trailing byte");
    assert!(
        unpack(&packed[..packed.len() - 1], raw.len()).is_err(),
        "truncated"
    );
    let skippable = [0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0];
    assert!(unpack(&skippable, 1).is_err());
    let mut dict = packed.clone();
    dict[4] |= 1;
    assert!(unpack(&dict, raw.len()).is_err(), "dictionary flag");
}

#[test]
fn header_slots_parity_and_crc() {
    let h = Header {
        dimension: 1,
        palette_offset: 128,
        palette_size: 10,
        index_offset: 138,
        index_count: 0,
        palette_raw: 5,
        palette_crc: 7,
        index_crc: 0,
        generation: 3,
    };
    let mut b = vec![0u8; 138];
    b[64..128].copy_from_slice(&h.encode());
    assert_eq!(Header::decode(&b, 138).unwrap(), h);
    assert!(Header::decode(&b, 137).is_err(), "directory past EOF");
    // Wrong parity in a CRC-valid slot is an error, not a fallback.
    let mut wrong = vec![0u8; 138];
    wrong[..64].copy_from_slice(&h.encode());
    assert!(Header::decode(&wrong, 138).is_err());
    // A CRC-broken newer slot falls back to the older one.
    b[..64].copy_from_slice(&Header { generation: 2, ..h }.encode());
    b[70] ^= 1;
    assert_eq!(Header::decode(&b, 138).unwrap().generation, 2);
    assert!(Header::decode(&[0u8; 128], 128).is_err(), "no valid slot");
    let mut reserved = h.encode();
    reserved[56] = 1;
    let sum = crc(&reserved[..60]);
    reserved[60..].copy_from_slice(&sum.to_le_bytes());
    let mut r = vec![0u8; 138];
    r[64..128].copy_from_slice(&reserved);
    assert!(Header::decode(&r, 138).is_err(), "reserved field");
}

#[test]
fn shard_names_are_canonical() {
    assert_eq!(parse_shard_name("s.-1.0.vmap"), Some((-1, 0)));
    assert_eq!(parse_shard_name("s.12.-34.vmap"), Some((12, -34)));
    for bad in [
        "s.01.0.vmap",
        "s.-0.0.vmap",
        "s.+1.0.vmap",
        "s.1.vmap",
        "s.1.2.3.vmap",
        "x.1.2.vmap",
    ] {
        assert_eq!(parse_shard_name(bad), None, "{bad}");
    }
    assert_eq!(shard_of((-1, 64)), (-1, 1));
    assert_eq!(region_of((-1, 15)), (-1, 1));
}

// ---------------------------------------------------------------- end to end

#[test]
fn new_shard_roundtrip_and_verify() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    assert_eq!(verify(dir).unwrap(), (1, 2));
    assert_eq!(
        files(dir),
        BTreeSet::from([PALETTE_FILE.to_string(), "s.0.0.vmap".to_string()])
    );
    let bytes = fs::read(&path).unwrap();
    assert_eq!(&bytes[..4], b"VMAP");
    assert!(
        bytes[64..128].iter().all(|&b| b == 0),
        "generation 0 leaves slot B empty"
    );
    let h = header_of(&path);
    assert_eq!((h.generation, h.dimension, h.index_count), (0, 0, 10));
    assert_eq!(
        bytes.len() as u64,
        h.index_offset + 400,
        "no trailing bytes"
    );
    let dir_entries = directory_of(&path);
    let keys: Vec<Key> = dir_entries.iter().map(Entry::key).collect();
    let mut sorted = keys.clone();
    sorted.sort();
    assert_eq!(keys, sorted);
    assert!(dir_entries.iter().all(|e| e.ts == 100));
    // Shard palette covers the state added after the puts and equals the global palette.
    let mut img = Image::open(&path).unwrap();
    let shard_pal = img.palette().unwrap();
    let global = load_global(dir, 0).unwrap();
    assert_eq!(shard_pal, global);
    assert_eq!(shard_pal.state_count(), 3);
    // Frames decode to what was written.
    let e = dir_entries.iter().find(|e| e.key() == (0, 9, 1)).unwrap();
    let raw = unpack(&img.frame(e).unwrap(), e.raw as usize).unwrap();
    let back = decode_sections(&raw, 3, 1).unwrap();
    assert_eq!(back[0].states, vec![1, 1, 1]); // stone=0, dirt=1
    assert!(load_global(dir, 1).is_err(), "dimension mismatch");
}

#[test]
fn rewrite_keeps_unreplaced_regions_and_bumps_generation() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    let before = directory_of(&path);
    let mut p = load_global(dir, 0).unwrap();
    let mut w = Writer::start(&path, 0, 3, &p, &regions(&[(0, 0)])).unwrap();
    w.put((0, 0), &surface("minecraft:sand", 80), &mut p, 200)
        .unwrap();
    assert!(
        w.put((9, 1), &surface("minecraft:sand", 80), &mut p, 200)
            .is_err(),
        "copied region"
    );
    save_global(dir, 0, &p, 3).unwrap();
    w.finish(&p).unwrap();
    assert_eq!(verify(dir).unwrap(), (1, 2));

    let h = header_of(&path);
    assert_eq!(h.generation, 1);
    let bytes = fs::read(&path).unwrap();
    let older = Header::decode_slot(&bytes[..64], 0, bytes.len() as u64).unwrap();
    assert_eq!(
        older,
        Header { generation: 0, ..h },
        "fresh copy fills both slots"
    );

    let after = directory_of(&path);
    for e in &after {
        let old = before.iter().find(|o| o.key() == e.key()).unwrap();
        if e.x == 9 {
            assert_eq!(
                (e.size, e.raw, e.crc, e.ts),
                (old.size, old.raw, old.crc, old.ts),
                "copied verbatim"
            );
        } else {
            assert_eq!(e.ts, 200);
        }
    }

    // Replacing both regions without puts drops everything; generation keeps growing.
    let p = load_global(dir, 0).unwrap();
    let w = Writer::start(&path, 0, 3, &p, &regions(&[(0, 0), (1, 0)])).unwrap();
    w.finish(&p).unwrap();
    assert_eq!(verify(dir).unwrap(), (1, 0));
    assert_eq!(header_of(&path).generation, 2);
}

#[test]
fn coalesced_copy_checks_each_lod_before_publish() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    let p = load_global(dir, 0).unwrap();
    let entry = directory_of(&path)
        .into_iter()
        .find(|e| e.key() == (3, 9, 1))
        .unwrap();
    mutate(&path, |b| b[entry.offset as usize] ^= 1);
    let damaged = fs::read(&path).unwrap();
    let err = Writer::start(&path, 0, 3, &p, &regions(&[(0, 0)]))
        .err()
        .expect("bad CRC inside the second run");
    assert!(format!("{err:#}").contains("CRC32 mismatch at (9, 1) LOD3"));
    assert_eq!(fs::read(path).unwrap(), damaged);
}

#[test]
fn unfinished_writer_leaves_target_untouched() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    let original = fs::read(&path).unwrap();
    let names = files(dir);
    {
        let mut p = load_global(dir, 0).unwrap();
        let mut w = Writer::start(&path, 0, 3, &p, &regions(&[(0, 0)])).unwrap();
        w.put((0, 0), &surface("minecraft:sand", 1), &mut p, 5)
            .unwrap();
        assert_eq!(
            files(dir).len(),
            names.len() + 1,
            "temp file exists while writing"
        );
        let tmp_name = files(dir)
            .into_iter()
            .find(|n| n.starts_with(TMP_PREFIX))
            .unwrap();
        assert!(tmp_name.ends_with(TMP_SUFFIX));
    }
    assert_eq!(files(dir), names);
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn writer_rejects_invalid_use() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    let global = load_global(dir, 0).unwrap();
    let none = BTreeSet::new();

    assert!(
        Writer::start(&dir.join("foo.vmap"), 0, 3, &global, &none).is_err(),
        "bad name"
    );
    assert!(
        Writer::start(&dir.join("s.01.0.vmap"), 0, 3, &global, &none).is_err(),
        "non-canonical"
    );
    assert!(
        Writer::start(&path, 1, 3, &global, &none).is_err(),
        "dimension"
    );
    assert!(
        Writer::start(&path, 0, 3, &Palette::default(), &none).is_err(),
        "global not a superset"
    );
    let mut other = Palette::default();
    other.add_state("minecraft:dirt").unwrap();
    assert!(
        Writer::start(&path, 0, 3, &other, &none).is_err(),
        "global diverges"
    );

    let mut p = global.clone();
    let mut w = Writer::start(&path, 0, 3, &global, &regions(&[(0, 0)])).unwrap();
    assert!(
        w.put((64, 0), &surface("minecraft:stone", 0), &mut p, 0)
            .is_err(),
        "outside shard"
    );
    assert!(
        w.put((-1, 0), &surface("minecraft:stone", 0), &mut p, 0)
            .is_err(),
        "outside shard"
    );
    assert!(
        w.put((1, 1), &surface("Bad Name", 0), &mut p, 0).is_err(),
        "invalid state"
    );
    let mut short = surface("minecraft:stone", 0);
    short.lods[2].lights.pop();
    assert!(w.put((1, 1), &short, &mut p, 0).is_err(), "grid size");
    w.put((1, 1), &surface("minecraft:stone", 0), &mut p, 0)
        .unwrap();
    assert!(
        w.put((1, 1), &surface("minecraft:stone", 0), &mut p, 0)
            .is_err(),
        "duplicate"
    );
    assert!(
        w.finish(&Palette::default()).is_err(),
        "palette must extend the replaced one"
    );

    let mut p = global.clone();
    let mut w = Writer::start(&path, 0, 3, &global, &regions(&[(0, 0)])).unwrap();
    w.put((1, 1), &surface("minecraft:gravel", 0), &mut p, 0)
        .unwrap();
    assert!(w.finish(&global).is_err(), "palette misses a written ID");
    assert_eq!(
        verify(dir).unwrap(),
        (1, 2),
        "failed writers did not publish"
    );

    // An existing shard holding a superchunk of another shard is refused.
    fs::copy(&path, dir.join("s.1.0.vmap")).unwrap();
    assert!(Writer::start(&dir.join("s.1.0.vmap"), 0, 3, &global, &none).is_err());
}

#[test]
fn global_palette_is_append_only() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    assert_eq!(load_global(dir, 0).unwrap().state_count(), 0);
    assert!(verify(dir).is_err());
    let mut p = Palette::default();
    p.add_state("minecraft:stone").unwrap();
    save_global(dir, 2, &p, 3).unwrap();
    assert_eq!(verify(dir).unwrap(), (0, 0));
    let h = header_of(&dir.join(PALETTE_FILE));
    assert_eq!(
        (h.dimension, h.index_count, h.generation, h.palette_offset),
        (2, 0, 0, 128)
    );
    let mut q = Palette::default();
    q.add_state("minecraft:dirt").unwrap();
    assert!(save_global(dir, 2, &q, 3).is_err(), "would renumber");
    assert!(save_global(dir, 0, &p, 3).is_err(), "dimension");
    p.add_state("minecraft:dirt").unwrap();
    save_global(dir, 2, &p, 3).unwrap();
    assert_eq!(load_global(dir, 2).unwrap(), p);
}

// ---------------------------------------------------------------- corruption

fn corrupted(f: impl FnOnce(&Path, &Path)) -> Result<(usize, usize)> {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    assert!(verify(dir).is_ok());
    f(dir, &path);
    verify(dir)
}

#[test]
fn verify_rejects_corruption() {
    assert!(
        corrupted(|_, p| {
            let e = directory_of(p)[3];
            mutate(p, |b| b[e.offset as usize + e.size as usize / 2] ^= 0x40)
        })
        .is_err(),
        "frame byte"
    );
    assert!(
        corrupted(|_, p| {
            let h = header_of(p);
            mutate(p, |b| b[h.index_offset as usize + 13] ^= 1)
        })
        .is_err(),
        "index byte"
    );
    assert!(
        corrupted(|_, p| {
            let h = header_of(p);
            mutate(p, |b| b[h.palette_offset as usize + 6] ^= 1)
        })
        .is_err(),
        "palette byte"
    );
    assert!(
        corrupted(|_, p| {
            let h = header_of(p);
            mutate(p, |b| b.truncate(h.index_offset as usize + 399))
        })
        .is_err(),
        "truncated"
    );
    assert!(
        corrupted(|_, p| mutate(p, |b| b[..128].fill(0))).is_err(),
        "no header"
    );
    assert!(
        corrupted(|_, p| mutate(p, |b| b[20] ^= 1)).is_err(),
        "only slot has bad CRC"
    );
    assert!(
        corrupted(|d, _| fs::remove_file(d.join(PALETTE_FILE)).unwrap()).is_err(),
        "missing palette.vpal"
    );
    assert!(
        corrupted(|d, p| {
            fs::rename(p, d.join("s.1.0.vmap")).unwrap();
        })
        .is_err(),
        "wrong shard"
    );
    assert!(
        corrupted(|d, p| {
            fs::copy(p, d.join("s.00.0.vmap")).unwrap();
        })
        .is_err(),
        "non-canonical name"
    );
    assert!(
        corrupted(|d, _| {
            fs::remove_file(d.join(PALETTE_FILE)).unwrap();
            let mut p = Palette::default();
            p.add_state("minecraft:dirt").unwrap();
            save_global(d, 0, &p, 3).unwrap();
        })
        .is_err(),
        "shard palette not a prefix"
    );
    assert!(
        corrupted(|d, _| {
            let p = load_global(d, 0).unwrap();
            fs::remove_file(d.join(PALETTE_FILE)).unwrap();
            save_global(d, 1, &p, 3).unwrap();
        })
        .is_err(),
        "dimension mismatch"
    );
    // Trailing uncommitted bytes are not part of the snapshot.
    assert_eq!(
        corrupted(|_, p| mutate(p, |b| b.extend_from_slice(&[0xaa; 17]))).unwrap(),
        (1, 2)
    );
}

#[test]
fn broken_newest_slot_falls_back_to_previous_generation() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    let p = load_global(dir, 0).unwrap();
    Writer::start(&path, 0, 3, &p, &BTreeSet::new())
        .unwrap()
        .finish(&p)
        .unwrap();
    assert_eq!(header_of(&path).generation, 1);
    mutate(&path, |b| b[64 + 20] ^= 1); // slot B holds generation 1
    assert_eq!(header_of(&path).generation, 0);
    assert_eq!(verify(dir).unwrap(), (1, 2));
}

#[test]
fn valid_crc_but_invalid_payload_is_rejected() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let path = build(dir);
    // Point LOD4 of (0,0) at a well-formed, correctly CRC'd frame holding an out-of-range state ID.
    let mut p = load_global(dir, 0).unwrap();
    let mut w = Writer::start(&path, 0, 3, &p, &regions(&[(0, 0)])).unwrap();
    w.put((0, 0), &surface("minecraft:stone", 64), &mut p, 1)
        .unwrap();
    let mut raw = encode_grid(4, &grid(4, 0, "minecraft:stone"), &mut p).unwrap();
    raw[16] = 0x7f; // heights 0,-1,-2,0.. are 16 one-byte varints; first state ID → 127
    let packed = pack(&raw, 3).unwrap();
    let offset = w.append(&packed).unwrap();
    let e = Entry {
        x: 0,
        z: 0,
        lod: 4,
        offset,
        size: packed.len() as u32,
        raw: raw.len() as u32,
        crc: crc(&packed),
        ts: 1,
    };
    w.entries.insert(e.key(), e);
    w.finish(&p).unwrap();
    let err = verify(dir).unwrap_err();
    assert!(format!("{err:#}").contains("out of range"), "{err:#}");
}

#[test]
fn damaged_payloads_are_errors_but_never_panic() {
    let mut p = Palette::default();
    let tile = encode((0, 0), &surface("minecraft:stone", 70), &mut p).unwrap();
    let table = p.encode().unwrap();
    let mut x = 0x2545_F491_4F6C_DD1Du64;
    let mut random = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x % n as u64) as usize
    };
    let mut rejected = 0;
    for i in 0..6000 {
        let lod = i % 6;
        let mut raw = tile.lods.get(lod).unwrap_or(&table).clone();
        for _ in 0..=random(3) {
            let at = random(raw.len());
            raw[at] = random(256) as u8;
        }
        if random(4) == 0 {
            let len = random(raw.len());
            raw.truncate(len);
        }
        let result = match lod {
            0 => decode_sections(&raw, p.state_count(), p.biome_count()).map(drop),
            5 => Palette::decode(&raw).map(drop),
            _ => decode_grid(lod, &raw, p.state_count(), p.biome_count()).map(drop),
        };
        rejected += usize::from(result.is_err());
    }
    assert!(rejected > 3000, "{rejected} rejected");
}

#[cfg(unix)]
#[test]
fn a_restricted_shard_is_never_more_open_while_it_is_rewritten() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let path = build(tmp.path());
    let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    let palette = load_global(tmp.path(), 0).unwrap();
    for old in [0o600, 0o400] {
        fs::set_permissions(&path, fs::Permissions::from_mode(old)).unwrap();
        let writer = Writer::start(&path, 0, 3, &palette, &BTreeSet::new()).unwrap();
        assert_eq!(mode(writer.out.get_ref().path()), 0o600);
        writer.finish(&palette).unwrap();
        assert_eq!(mode(&path), old);
    }
}
