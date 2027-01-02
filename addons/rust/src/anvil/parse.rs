//! Chunk NBT -> [`Chunk`], byte-for-byte equivalent to `core/extract/ChunkNbtParser.kt`,
//! `PackedIndices.kt`, `ChunkData.kt` and `model/BlockStateId.kt`.
//!
//! Layouts: 1.18+/26.x root `sections[]` with `block_states{palette,data}` + `biomes{palette,data}`, and
//! 1.13–1.17 `Level.Sections[]` with `Palette` + `BlockStates` (spanning or non-spanning). Palette entries
//! may be `{Name, Properties}`, `{id, properties}`, `{"": "minecraft:x"}`, `{"": {...}}` or bare strings.

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

use anyhow::{Result, bail};

use super::nbt::{self, COMPOUND, Doc, LongArray, STRING, Tag};
use crate::model::{BlockIndices, Chunk, Name, Section};

/// 1.13–1.17 wrapper compound around the chunk body.
pub const LEVEL: &str = "Level";
/// Every chunk body field the map reads, at the root and inside [`LEVEL`]; all others are dropped while
/// decompressing. Keep identical to `ChunkNbtParser.MAP_FIELDS`: both sides must reject the same chunks.
pub const MAP_FIELDS: [&str; 6] = [
    "DataVersion",
    "xPos",
    "zPos",
    "Status",
    "sections",
    "Sections",
];

pub const AIR: &str = "minecraft:air";
pub const BLOCKS: usize = 4096;
pub const BIOMES: usize = 64;
pub const NIBBLES: usize = 2048;
const FULL_STATUSES: [&str; 4] = ["full", "minecraft:full", "postprocessed", "fullchunk"];
/// Bound for rendering exotic (non string / number) property values.
const PROPERTY_RENDER_LIMIT: usize = 64 * 1024;

pub fn is_full_status(status: Option<&str>) -> bool {
    status.is_none_or(|s| FULL_STATUSES.contains(&s.to_lowercase().as_str()))
}

/// Parses an uncompressed chunk document. `Ok(None)` when `Status` is present and not full
/// (`RegionReadOptions.skipIncomplete`); errors for malformed NBT or invalid section shapes.
pub fn parse_chunk(buf: &[u8]) -> Result<Option<Chunk>> {
    let root = nbt::root(buf)?; // validates the entire document
    let d = Doc::new(buf);
    let [level, r_status, r_sections, r_sections_old] =
        d.get(Some(root), [LEVEL, "Status", "sections", "Sections"])?;
    let (b_status, b_sections, b_sections_old) = match d.compound(level) {
        Some(level) => {
            let [s, a, b] = d.get(Some(level), ["Status", "sections", "Sections"])?;
            (s, a, b)
        }
        None => (r_status, r_sections, r_sections_old),
    };
    let status = d.string(b_status).or_else(|| d.string(r_status));

    let mut pool = Pool::default();
    let mut chunk = Chunk::new();
    if let Some(list) = d.list(b_sections).or_else(|| d.list(b_sections_old)) {
        d.for_each_element(list, |s| {
            if s.ty != COMPOUND {
                return Ok(());
            }
            if let Some((y, section)) = parse_section(&d, s, &mut pool)? {
                chunk.insert(y, section); // duplicates keep the last occurrence
            }
            Ok(())
        })?;
    }
    // Kotlin parses fully before checking the status, so corrupt proto-chunks still error.
    if !is_full_status(status.as_deref()) {
        return Ok(None);
    }
    Ok(Some(chunk))
}

/// Per-chunk string interner (`StringPool`).
#[derive(Default)]
struct Pool(HashSet<Name>);

impl Pool {
    fn intern(&mut self, s: String) -> Name {
        if let Some(n) = self.0.get(s.as_str()) {
            return n.clone();
        }
        let n = Name::from(s);
        self.0.insert(n.clone());
        n
    }
}

fn parse_section(d: &Doc, s: Tag, pool: &mut Pool) -> Result<Option<(i16, Section)>> {
    let [
        y,
        block_states,
        palette_old,
        data_old,
        biomes,
        block_light,
        sky_light,
    ] = d.get(
        Some(s),
        [
            "Y",
            "block_states",
            "Palette",
            "BlockStates",
            "biomes",
            "BlockLight",
            "SkyLight",
        ],
    )?;
    let Some(y) = d.int(y) else { return Ok(None) };

    let [bs_palette, bs_data] = d.get(d.compound(block_states), ["palette", "data"])?;
    let palette_tag = d.list(bs_palette).or_else(|| d.list(palette_old));
    let data = d.long_array(bs_data).or_else(|| d.long_array(data_old));
    let mut states = Vec::new();
    if let Some(p) = palette_tag {
        let (_, n) = d.list_header(p);
        if n > BLOCKS {
            bail!("section {y}: block palette has {n} entries (max {BLOCKS})");
        }
        states.reserve(n);
        d.for_each_element(p, |e| {
            states.push(pool.intern(canonical_state(d, e)?));
            Ok(())
        })?;
    }

    let [bio_palette, bio_data] = d.get(d.compound(biomes), ["palette", "data"])?;
    let mut biome_names = Vec::new();
    if let Some(p) = d.list(bio_palette) {
        d.for_each_element(p, |e| {
            if let Some(id) = resource_id(d, e)? {
                if biome_names.len() == BIOMES {
                    bail!("section {y}: biome palette exceeds {BIOMES} entries");
                }
                biome_names.push(pool.intern(id));
            }
            Ok(())
        })?;
    }

    let nibbles = |t| {
        d.byte_array(t)
            .filter(|b| b.len() == NIBBLES)
            .map(<[u8]>::to_vec)
    };
    let (block, sky) = (nibbles(block_light), nibbles(sky_light));

    if states.is_empty() && biome_names.is_empty() && block.is_none() && sky.is_none() {
        return Ok(None);
    }
    let Ok(y) = i16::try_from(y) else {
        bail!("section Y {y} outside the short range")
    };

    let indices = match data {
        // Four bits divide 64 exactly, so legacy and modern words have identical layout.
        Some(words) if (2..=16).contains(&states.len()) && words.len() == BLOCKS / 16 => {
            BlockIndices::Nibbles(Box::new(std::array::from_fn(|i| words.get(i))))
        }
        _ => unpack(BLOCKS, states.len(), 4, data)
            .map(|v| BlockIndices::Expanded(v.map(|i| i as u16).collect()))
            .unwrap_or_default(),
    };
    let biome_indices = unpack(BIOMES, biome_names.len(), 0, d.long_array(bio_data))
        .map(|v| v.map(|i| i as u8).collect())
        .unwrap_or_default();
    Ok(Some((
        y,
        Section {
            states,
            indices,
            biomes: biome_names,
            biome_indices,
            sky,
            block,
        },
    )))
}

// ---------------------------------------------------------------------------------------------
// Packed palette indices (PackedIndices.kt)

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Layout {
    pub bits: u32,
    pub spanning: bool,
}

pub fn bits_for(palette: usize, min_bits: u32) -> u32 {
    (usize::BITS - palette.saturating_sub(1).leading_zeros()).max(min_bits)
}

fn non_spanning_len(size: usize, bits: u32) -> usize {
    let per = 64 / bits as usize;
    size.div_ceil(per)
}

fn spanning_len(size: usize, bits: u32) -> usize {
    (size * bits as usize).div_ceil(64)
}

/// `PackedIndices.of`: vanilla width first, then any width in `1..=32` whose length matches exactly.
pub fn layout(size: usize, palette: usize, min_bits: u32, data_len: usize) -> Option<Layout> {
    if data_len == 0 || palette <= 1 {
        return None;
    }
    let expected = bits_for(palette, min_bits);
    if (1..=32).contains(&expected) {
        if data_len == non_spanning_len(size, expected) {
            return Some(Layout {
                bits: expected,
                spanning: false,
            });
        }
        if data_len == spanning_len(size, expected) {
            return Some(Layout {
                bits: expected,
                spanning: true,
            });
        }
    }
    let needed = bits_for(palette, 1);
    for spanning in [false, true] {
        for bits in needed..=32 {
            let len = if spanning {
                spanning_len(size, bits)
            } else {
                non_spanning_len(size, bits)
            };
            if data_len == len {
                return Some(Layout { bits, spanning });
            }
        }
    }
    None
}

/// Stream into the section's u16/u8 indices without an intermediate u32 buffer.
/// Out-of-range references map to 0; uniform sections need no indices.
fn unpack(
    size: usize,
    palette: usize,
    min_bits: u32,
    data: Option<LongArray<'_>>,
) -> Option<impl Iterator<Item = u32>> {
    let data = data?;
    let l = layout(size, palette, min_bits, data.len())?;
    let mask = (1u64 << l.bits) - 1;
    let per = 64 / l.bits as usize;
    // Non-spanning words have padding above their last complete entry. Reload
    // once per word instead of dividing and decoding a big-endian long per voxel.
    let mut words = (0..data.len()).map(move |i| data.get(i));
    let mut word = 0u64;
    let mut remaining = 0;
    Some((0..size).map(move |i| {
        let v = if !l.spanning {
            if remaining == 0 {
                word = words.next().expect("validated non-spanning length");
                remaining = per;
            }
            let v = word & mask;
            word >>= l.bits;
            remaining -= 1;
            v
        } else {
            let bit = i * l.bits as usize;
            let (wi, shift) = (bit >> 6, (bit & 63) as u32);
            let mut v = data.get(wi) >> shift;
            if shift + l.bits > 64 {
                v |= data.get(wi + 1) << (64 - shift);
            }
            v & mask
        };
        if v < palette as u64 { v as u32 } else { 0 }
    }))
}

// ---------------------------------------------------------------------------------------------
// Canonical block states (ChunkNbtParser.canonicalState + BlockStateId)

/// Kotlin/JVM `Char.isWhitespace()` = `Character.isWhitespace || Character.isSpaceChar`.
fn kt_ws(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | '\u{1C}'..='\u{1F}' | ' ' | '\u{A0}' | '\u{1680}'
            | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
    )
}

fn kt_trim(s: &str) -> &str {
    s.trim_matches(kt_ws)
}

/// `BlockStateId.normalizeId`.
pub fn normalize_block_id(raw: &str) -> String {
    normalize_resource_id(raw).unwrap_or_else(|| AIR.to_owned())
}

/// `ChunkNbtParser.normalizeId` (biomes): `None` for blank ids.
pub fn normalize_resource_id(raw: &str) -> Option<String> {
    let s = kt_trim(raw).to_lowercase();
    if s.is_empty() || s == ":" {
        None
    } else if s.contains(':') {
        Some(s)
    } else {
        Some(format!("minecraft:{s}"))
    }
}

/// Java `String.compareTo` (UTF-16 code unit order), used by `toSortedMap`.
fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `BlockStateId(name, props).canonical`; later duplicate keys win, keys sorted like `toSortedMap`.
fn canonical(mut name: String, props: impl IntoIterator<Item = (String, String)>) -> String {
    let mut unique = HashMap::new();
    for (key, value) in props {
        unique.insert(key, value);
    }
    if unique.is_empty() {
        return name;
    }
    let mut pairs: Vec<_> = unique.into_iter().collect();
    pairs.sort_unstable_by(|a, b| utf16_cmp(&a.0, &b.0));
    for (i, (key, value)) in pairs.into_iter().enumerate() {
        name.push(if i == 0 { '[' } else { ',' });
        name.push_str(&key);
        name.push('=');
        name.push_str(&value);
    }
    name.push(']');
    name
}

/// `BlockStateId.parse(state).canonical`.
pub fn parse_state(state: &str) -> String {
    let s = kt_trim(state);
    let Some(bracket) = s.find('[') else {
        return normalize_block_id(s);
    };
    let id = normalize_block_id(&s[..bracket]);
    let end = s.rfind(']').filter(|&e| e > bracket).unwrap_or(s.len());
    let props = s[bracket + 1..end].split(',').filter_map(|kv| {
        let eq = kv.find('=').filter(|&e| e > 0)?;
        let k = kt_trim(&kv[..eq]).to_lowercase();
        let v = kt_trim(&kv[eq + 1..]).to_lowercase();
        (!k.is_empty() && !v.is_empty()).then_some((k, v))
    });
    canonical(id, props)
}

/// `ChunkNbtParser.canonicalState`. Unparseable entries become air.
pub fn canonical_state(d: &Doc, t: Tag) -> Result<String> {
    match t.ty {
        STRING => Ok(parse_state(&d.string(Some(t)).unwrap_or_default())),
        COMPOUND => {
            let [empty_key, name, id, lower_name, props, props_lower] = d.get(
                Some(t),
                ["", "Name", "id", "name", "Properties", "properties"],
            )?;
            if let Some(nested) = d.compound(empty_key) {
                return canonical_state(d, nested);
            }
            let Some(name) = d
                .string(name)
                .or_else(|| d.string(id))
                .or_else(|| d.string(lower_name))
                .or_else(|| d.string(empty_key))
            else {
                return Ok(AIR.to_string());
            };
            let props = d.compound(props).or_else(|| d.compound(props_lower));
            match props.filter(|p| !d.is_empty_compound(*p)) {
                None => Ok(parse_state(&name)),
                Some(p) => {
                    let mut pairs = Vec::new();
                    for (k, v) in d.entries(p)? {
                        pairs.push((k.to_lowercase(), property_value(d, v)?.to_lowercase()));
                    }
                    Ok(canonical(normalize_block_id(&name), pairs))
                }
            }
        }
        _ => Ok(AIR.to_string()),
    }
}

fn property_value(d: &Doc, v: Tag) -> Result<String> {
    if let Some(s) = d.string(Some(v)) {
        return Ok(s);
    }
    if let Some(n) = d.long(Some(v)) {
        return Ok(n.to_string());
    }
    let mut out = String::new();
    d.kotlin_string(v, &mut out, PROPERTY_RENDER_LIMIT)?;
    Ok(out)
}

/// `ChunkNbtParser.resourceId` (biome palette entries).
fn resource_id(d: &Doc, t: Tag) -> Result<Option<String>> {
    Ok(match t.ty {
        STRING => d.string(Some(t)).and_then(|s| normalize_resource_id(&s)),
        COMPOUND => {
            let [empty_key, id, name, lower_name] = d.get(Some(t), ["", "id", "Name", "name"])?;
            d.string(empty_key)
                .or_else(|| d.string(id))
                .or_else(|| d.string(name))
                .or_else(|| d.string(lower_name))
                .and_then(|s| normalize_resource_id(&s))
        }
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::anvil::nbt::{BYTE, INT, LIST};
    use crate::anvil::testutil::{T, encode, pack, pack_spanning};
    use std::sync::Arc;

    fn section(entries: Vec<(&str, T)>) -> T {
        T::comp(entries)
    }

    fn modern(sections: Vec<T>) -> Vec<u8> {
        encode(&T::comp(vec![
            ("DataVersion", T::Int(4440)),
            ("Status", T::str("minecraft:full")),
            ("sections", T::List(COMPOUND, sections)),
        ]))
    }

    fn names(s: &Section) -> Vec<&str> {
        s.states.iter().map(|n| &**n).collect()
    }

    fn state_at(s: &Section, i: usize) -> &str {
        if s.states.is_empty() {
            return AIR;
        }
        &s.states[s.indices.index(i, s.states.len())]
    }

    #[test]
    fn block_state_id_parsing_matches_kotlin() {
        assert_eq!(parse_state("stone"), "minecraft:stone");
        assert_eq!(
            parse_state("  Minecraft:Oak_Stairs[ Half = Top , facing=EAST ] "),
            "minecraft:oak_stairs[facing=east,half=top]"
        );
        assert_eq!(parse_state("x[a=1,b,=c,d=,a=2]"), "minecraft:x[a=2]");
        assert_eq!(
            parse_state("x[k=v"),
            "minecraft:x[k=v]",
            "missing ] runs to end"
        );
        assert_eq!(parse_state("x]y[k=v"), "minecraft:x]y[k=v]");
        assert_eq!(parse_state("x[k=a=b]"), "minecraft:x[k=a=b]");
        assert_eq!(parse_state(""), AIR);
        assert_eq!(parse_state(":"), AIR);
        assert_eq!(
            parse_state("\u{1F}\u{A0}mod:Thing\u{3000}"),
            "mod:thing",
            "Kotlin whitespace set"
        );
        assert_eq!(
            parse_state("\u{85}stone"),
            "minecraft:\u{85}stone",
            "NEL is not Kotlin whitespace"
        );
        // UTF-16 ordering: U+FF5E sorts before U+1F600 in UTF-8 but after it (D83D < FF5E) in UTF-16.
        assert_eq!(
            parse_state("x[\u{FF5E}=2,\u{1F600}=1]"),
            "minecraft:x[\u{1F600}=1,\u{FF5E}=2]"
        );
        assert_eq!(normalize_resource_id("  "), None);
        assert_eq!(
            normalize_resource_id("Plains").as_deref(),
            Some("minecraft:plains")
        );
        assert!(
            is_full_status(None)
                && is_full_status(Some("Minecraft:FULL"))
                && is_full_status(Some("postprocessed"))
        );
        assert!(!is_full_status(Some("minecraft:features")) && !is_full_status(Some("")));
    }

    #[test]
    fn heterogeneous_palette_entries() {
        let palette = T::List(
            COMPOUND,
            vec![
                T::comp(vec![("Name", T::str("minecraft:air"))]),
                T::comp(vec![
                    ("Name", T::str("Oak_Log")),
                    ("Properties", T::comp(vec![("AXIS", T::str("Y"))])),
                ]),
                T::comp(vec![
                    ("id", T::str("minecraft:repeater")),
                    (
                        "properties",
                        T::comp(vec![
                            ("delay", T::Int(3)),
                            ("facing", T::str("north")),
                            ("Delay", T::Byte(2)),
                        ]),
                    ),
                ]),
                T::comp(vec![("", T::str("minecraft:packed_ice"))]),
                T::comp(vec![("", T::comp(vec![("Name", T::str("blue_ice"))]))]),
                T::comp(vec![
                    ("name", T::str("Stone[Facing=North]")),
                    ("Properties", T::comp(vec![])),
                ]),
                T::comp(vec![("Name", T::Int(5))]),
                T::comp(vec![
                    ("Name", T::str("minecraft:chest")),
                    (
                        "Properties",
                        T::comp(vec![("tags", T::List(INT, vec![T::Int(1)]))]),
                    ),
                ]),
            ],
        );
        let buf = modern(vec![section(vec![
            ("Y", T::Byte(0)),
            ("block_states", T::comp(vec![("palette", palette)])),
        ])]);
        let chunk = parse_chunk(&buf).unwrap().unwrap();
        assert_eq!(
            names(&chunk[&0]),
            [
                "minecraft:air",
                "minecraft:oak_log[axis=y]",
                "minecraft:repeater[delay=2,facing=north]",
                "minecraft:packed_ice",
                "minecraft:blue_ice",
                "minecraft:stone[facing=north]",
                "minecraft:air",
                "minecraft:chest[tags=nbtlist(tag_int, [nbtint(value=1)])]",
            ]
        );
        assert!(chunk[&0].indices.uniform(), "no data => uniform");
        // Bare-string palettes (list of TAG_String) and non-string/compound elements.
        let buf = modern(vec![section(vec![
            ("Y", T::Byte(1)),
            (
                "block_states",
                T::comp(vec![(
                    "palette",
                    T::List(
                        STRING,
                        vec![T::str("Grass_Block[snowy=false]"), T::str("dirt")],
                    ),
                )]),
            ),
        ])]);
        assert_eq!(
            names(&parse_chunk(&buf).unwrap().unwrap()[&1]),
            ["minecraft:grass_block[snowy=false]", "minecraft:dirt"]
        );
        let buf = modern(vec![section(vec![
            ("Y", T::Byte(1)),
            (
                "block_states",
                T::comp(vec![("palette", T::List(INT, vec![T::Int(1)]))]),
            ),
        ])]);
        assert_eq!(names(&parse_chunk(&buf).unwrap().unwrap()[&1]), [AIR]);
    }

    #[test]
    fn non_spanning_ignores_padding_and_resets_invalid_indices() {
        let values: Vec<_> = (0..BLOCKS).map(|i| (i % 32) as u32).collect();
        let mut words = pack(&values, 5);
        for word in &mut words {
            *word |= -1i64 << 60; // Four unused high bits per 12 entries.
        }
        let buf = modern(vec![section(vec![
            ("Y", T::Int(0)),
            (
                "block_states",
                T::comp(vec![
                    (
                        "palette",
                        T::List(STRING, (0..17).map(|i| T::str(&format!("b{i}"))).collect()),
                    ),
                    ("data", T::Longs(words)),
                ]),
            ),
        ])]);
        let chunk = parse_chunk(&buf).unwrap().unwrap();
        let expected: Vec<_> = values
            .into_iter()
            .map(|v| if v < 17 { v as u16 } else { 0 })
            .collect();
        assert_eq!(chunk[&0].decoded_indices(), expected);
    }

    #[test]
    fn multi_bit_non_spanning_and_legacy_spanning() {
        let palette: Vec<T> = (0..20).map(|i| T::str(&format!("b{i}"))).collect();
        let values: Vec<u32> = (0..BLOCKS as u32).map(|i| (i * 7 + i / 16) % 20).collect();
        // Modern: 5 bits non-spanning (12 per long => 342 longs).
        let modern_data = pack(&values, 5);
        assert_eq!(modern_data.len(), 342);
        let buf = modern(vec![section(vec![
            ("Y", T::Int(-4)),
            (
                "block_states",
                T::comp(vec![
                    ("palette", T::List(STRING, palette.clone())),
                    ("data", T::Longs(modern_data)),
                ]),
            ),
        ])]);
        let chunk = parse_chunk(&buf).unwrap().unwrap();
        let s = &chunk[&-4];
        assert_eq!(
            s.decoded_indices()
                .iter()
                .map(|&v| v as u32)
                .collect::<Vec<_>>(),
            values
        );
        assert_eq!(state_at(s, 17), format!("minecraft:b{}", values[17]));
        // Legacy 1.13–1.15: Level.Sections, Palette + spanning BlockStates (320 longs).
        let spanning = pack_spanning(&values, 5);
        assert_eq!(spanning.len(), 320);
        let legacy = encode(&T::comp(vec![
            ("DataVersion", T::Int(1976)),
            (
                "Level",
                T::comp(vec![
                    ("Status", T::str("full")),
                    (
                        "Sections",
                        T::List(
                            COMPOUND,
                            vec![section(vec![
                                ("Y", T::Byte(2)),
                                (
                                    "Palette",
                                    T::List(
                                        COMPOUND,
                                        (0..20)
                                            .map(|i| {
                                                T::comp(vec![("Name", T::str(&format!("b{i}")))])
                                            })
                                            .collect(),
                                    ),
                                ),
                                ("BlockStates", T::Longs(spanning)),
                            ])],
                        ),
                    ),
                ]),
            ),
        ]));
        let chunk = parse_chunk(&legacy).unwrap().unwrap();
        assert_eq!(
            chunk[&2]
                .decoded_indices()
                .iter()
                .map(|&v| v as u32)
                .collect::<Vec<_>>(),
            values
        );
    }

    #[test]
    fn packed_width_boundaries_and_ambiguous_lengths() {
        for (count, bits) in [
            (0, 0),
            (1, 0),
            (2, 1),
            (16, 4),
            (17, 5),
            (4096, 12),
            (usize::MAX, usize::BITS),
        ] {
            assert_eq!(bits_for(count, 0), bits);
            assert_eq!(bits_for(count, 4), bits.max(4));
        }
        // At 64 cells, 7 words fits both modern 6-bit and spanning 7-bit storage.
        assert_eq!(
            layout(BIOMES, 33, 0, 7),
            Some(Layout {
                bits: 6,
                spanning: false
            })
        );
        assert_eq!(
            layout(BIOMES, 33, 7, 7),
            Some(Layout {
                bits: 7,
                spanning: true
            })
        );
    }

    #[test]
    fn storage_fallbacks() {
        // Expected width 4 with 2-entry palette, but data written with 6 bits non-spanning (410 longs).
        let values: Vec<u32> = (0..BLOCKS as u32).map(|i| i % 2).collect();
        let pal = || T::List(STRING, vec![T::str("a"), T::str("b")]);
        let sec = |data: Vec<i64>| {
            modern(vec![section(vec![
                ("Y", T::Byte(0)),
                (
                    "block_states",
                    T::comp(vec![("palette", pal()), ("data", T::Longs(data))]),
                ),
            ])])
        };
        let s = &parse_chunk(&sec(pack(&values, 6))).unwrap().unwrap()[&0];
        assert_eq!(
            s.decoded_indices()
                .iter()
                .map(|&v| v as u32)
                .collect::<Vec<_>>(),
            values
        );
        assert_eq!(
            layout(BLOCKS, 2, 4, 410),
            Some(Layout {
                bits: 6,
                spanning: false
            })
        );
        // Invalid length: uniform view on entry 0.
        let s = &parse_chunk(&sec(vec![0x11; 7])).unwrap().unwrap()[&0];
        assert!(s.indices.uniform());
        assert_eq!(state_at(s, 5), "minecraft:a");
        // Out-of-range indices fall back to 0.
        let s = &parse_chunk(&sec(vec![0x1010_1010_1010_10F2u64 as i64; 256]))
            .unwrap()
            .unwrap()[&0];
        assert_eq!(s.indices.heap_bytes(), 2048);
        assert_eq!(
            &s.decoded_indices()[..4],
            &[0, 0, 0, 1],
            "nibbles 2 and F are out of range"
        );
        // block_states.data missing falls back to section-level BlockStates (Kotlin `?:` chain).
        let buf = modern(vec![section(vec![
            ("Y", T::Byte(0)),
            (
                "block_states",
                T::comp(vec![("palette", pal()), ("data", T::Int(3))]),
            ),
            ("BlockStates", T::Longs(pack(&values, 4))),
        ])]);
        assert_eq!(
            parse_chunk(&buf).unwrap().unwrap()[&0]
                .decoded_indices()
                .len(),
            BLOCKS
        );
        // Single-entry palette ignores data entirely.
        let buf = modern(vec![section(vec![
            ("Y", T::Byte(0)),
            (
                "block_states",
                T::comp(vec![
                    ("palette", T::List(STRING, vec![T::str("a")])),
                    ("data", T::Longs(pack(&values, 4))),
                ]),
            ),
        ])]);
        assert!(parse_chunk(&buf).unwrap().unwrap()[&0].indices.uniform());
        assert_eq!(layout(BLOCKS, 2, 4, 0), None);
        assert_eq!(
            layout(BLOCKS, 20, 4, 320),
            Some(Layout {
                bits: 5,
                spanning: true
            })
        );
        assert_eq!(bits_for(4096, 4), 12);
        assert_eq!(bits_for(1, 0), 0);
    }

    #[test]
    fn biomes_and_light() {
        let mut light = vec![0u8; NIBBLES];
        light[0] = 0xF3;
        let biome_values: Vec<u32> = (0..64).map(|i| (i % 3 == 0) as u32).collect();
        let buf = modern(vec![
            section(vec![
                ("Y", T::Byte(3)),
                (
                    "biomes",
                    T::comp(vec![
                        (
                            "palette",
                            T::List(
                                COMPOUND,
                                vec![
                                    T::comp(vec![("", T::str("Plains"))]),
                                    T::comp(vec![("", T::str("  "))]),
                                    T::comp(vec![("id", T::str("minecraft:desert"))]),
                                    T::comp(vec![("other", T::Int(1))]),
                                ],
                            ),
                        ),
                        ("data", T::Longs(pack(&biome_values, 1))),
                    ]),
                ),
                ("BlockLight", T::Bytes(light.clone())),
                ("SkyLight", T::Bytes(vec![0xFF; 100])),
            ]),
            // Only sky light: kept.
            section(vec![
                ("Y", T::Byte(4)),
                ("SkyLight", T::Bytes(vec![0xFF; NIBBLES])),
            ]),
            // Nothing usable: skipped.
            section(vec![("Y", T::Byte(5)), ("SkyLight", T::Bytes(vec![1; 5]))]),
            // No Y: skipped.
            section(vec![(
                "block_states",
                T::comp(vec![("palette", T::List(STRING, vec![T::str("stone")]))]),
            )]),
        ]);
        let chunk = parse_chunk(&buf).unwrap().unwrap();
        assert_eq!(chunk.keys().copied().collect::<Vec<_>>(), [3, 4]);
        let s = &chunk[&3];
        assert!(s.states.is_empty());
        assert_eq!(
            s.biomes.iter().map(|n| &**n).collect::<Vec<_>>(),
            ["minecraft:plains", "minecraft:desert"]
        );
        assert_eq!(
            s.biome_indices
                .iter()
                .map(|&v| v as u32)
                .collect::<Vec<_>>(),
            biome_values
        );
        assert_eq!(s.block.as_deref(), Some(&light[..]));
        assert!(s.sky.is_none(), "wrong-length SkyLight is dropped");
        assert_eq!(chunk[&4].sky.as_ref().map(Vec::len), Some(NIBBLES));
        // Single biome => uniform.
        let buf = modern(vec![section(vec![
            ("Y", T::Byte(0)),
            (
                "biomes",
                T::comp(vec![
                    ("palette", T::List(STRING, vec![T::str("ocean")])),
                    ("data", T::Longs(vec![0])),
                ]),
            ),
        ])]);
        let s = &parse_chunk(&buf).unwrap().unwrap()[&0];
        assert!(s.biome_indices.is_empty() && &*s.biomes[0] == "minecraft:ocean");
    }

    #[test]
    fn status_and_layout_selection() {
        let stone = || {
            section(vec![
                ("Y", T::Byte(0)),
                (
                    "block_states",
                    T::comp(vec![("palette", T::List(STRING, vec![T::str("stone")]))]),
                ),
            ])
        };
        let doc = |status: Option<&str>| {
            let mut e = vec![("sections", T::List(COMPOUND, vec![stone()]))];
            if let Some(s) = status {
                e.push(("Status", T::str(s)));
            }
            encode(&T::comp(e))
        };
        assert!(parse_chunk(&doc(None)).unwrap().is_some());
        assert!(parse_chunk(&doc(Some("FULL"))).unwrap().is_some());
        assert!(
            parse_chunk(&doc(Some("minecraft:noise")))
                .unwrap()
                .is_none()
        );
        // Level present: body is Level; Status falls back to root when Level lacks it.
        let legacy = encode(&T::comp(vec![
            ("Status", T::str("minecraft:carvers")),
            ("sections", T::List(COMPOUND, vec![stone()])),
            (
                "Level",
                T::comp(vec![("Sections", T::List(COMPOUND, vec![]))]),
            ),
        ]));
        assert!(parse_chunk(&legacy).unwrap().is_none());
        let legacy = encode(&T::comp(vec![
            ("sections", T::List(COMPOUND, vec![stone()])),
            (
                "Level",
                T::comp(vec![("Sections", T::List(COMPOUND, vec![stone()]))]),
            ),
        ]));
        assert_eq!(parse_chunk(&legacy).unwrap().unwrap().len(), 1);
        // A non-compound `Level` is ignored; root is the body.
        let odd = encode(&T::comp(vec![
            ("Level", T::Int(1)),
            ("sections", T::List(COMPOUND, vec![stone()])),
        ]));
        assert_eq!(parse_chunk(&odd).unwrap().unwrap().len(), 1);
        // `sections` of the wrong type falls back to `Sections`; non-compound elements are skipped.
        let odd = encode(&T::comp(vec![
            ("sections", T::Int(0)),
            ("Sections", T::List(LIST, vec![T::List(BYTE, vec![])])),
        ]));
        assert!(parse_chunk(&odd).unwrap().unwrap().is_empty());
        // Empty document (TAG_End root) is an empty full chunk.
        assert!(parse_chunk(&[0]).unwrap().unwrap().is_empty());
        // Corrupt proto-chunks still error (parse happens before the status check).
        let bad = encode(&T::comp(vec![
            ("Status", T::str("empty")),
            (
                "sections",
                T::List(
                    COMPOUND,
                    vec![section(vec![
                        ("Y", T::Int(40000)),
                        ("SkyLight", T::Bytes(vec![0; NIBBLES])),
                    ])],
                ),
            ),
        ]));
        assert!(parse_chunk(&bad).is_err());
    }

    #[test]
    fn section_shape_errors_and_duplicates() {
        let y_out = modern(vec![section(vec![
            ("Y", T::Int(40000)),
            ("SkyLight", T::Bytes(vec![0; NIBBLES])),
        ])]);
        assert!(
            parse_chunk(&y_out)
                .unwrap_err()
                .to_string()
                .contains("short range")
        );
        // Out-of-range Y on an otherwise empty section is skipped, not an error.
        let y_empty = modern(vec![section(vec![("Y", T::Int(40000))])]);
        assert!(parse_chunk(&y_empty).unwrap().unwrap().is_empty());
        // Y as long wraps like `toLong().toInt()`: 2^32 - 1 => -1.
        let y_wrap = modern(vec![section(vec![
            ("Y", T::Long(u32::MAX as i64)),
            ("SkyLight", T::Bytes(vec![0; NIBBLES])),
        ])]);
        assert!(parse_chunk(&y_wrap).unwrap().unwrap().contains_key(&-1));
        let big: Vec<T> = (0..=BLOCKS).map(|i| T::str(&format!("b{i}"))).collect();
        let too_many = modern(vec![section(vec![
            ("Y", T::Byte(0)),
            (
                "block_states",
                T::comp(vec![("palette", T::List(STRING, big))]),
            ),
        ])]);
        assert!(
            parse_chunk(&too_many)
                .unwrap_err()
                .to_string()
                .contains("max 4096")
        );
        let biomes: Vec<T> = (0..=BIOMES).map(|i| T::str(&format!("b{i}"))).collect();
        let too_many = modern(vec![section(vec![
            ("Y", T::Byte(0)),
            (
                "biomes",
                T::comp(vec![("palette", T::List(STRING, biomes))]),
            ),
        ])]);
        assert!(
            parse_chunk(&too_many)
                .unwrap_err()
                .to_string()
                .contains("biome palette")
        );
        // Duplicate Y: last wins.
        let dup = modern(vec![
            section(vec![
                ("Y", T::Byte(0)),
                (
                    "block_states",
                    T::comp(vec![("palette", T::List(STRING, vec![T::str("a")]))]),
                ),
            ]),
            section(vec![
                ("Y", T::Byte(0)),
                (
                    "block_states",
                    T::comp(vec![("palette", T::List(STRING, vec![T::str("b")]))]),
                ),
            ]),
        ]);
        assert_eq!(
            names(&parse_chunk(&dup).unwrap().unwrap()[&0]),
            ["minecraft:b"]
        );
        // Interning shares one allocation per distinct state.
        let shared = modern(vec![
            section(vec![
                ("Y", T::Byte(0)),
                (
                    "block_states",
                    T::comp(vec![("palette", T::List(STRING, vec![T::str("a")]))]),
                ),
            ]),
            section(vec![
                ("Y", T::Byte(1)),
                (
                    "block_states",
                    T::comp(vec![("palette", T::List(STRING, vec![T::str("A")]))]),
                ),
            ]),
        ]);
        let c = parse_chunk(&shared).unwrap().unwrap();
        assert!(Arc::ptr_eq(&c[&0].states[0], &c[&1].states[0]));
        // Truncated NBT is an error.
        assert!(parse_chunk(&shared[..shared.len() - 1]).is_err());
    }

    /// `levels` wrappers around a byte: lists, compounds, or compounds under the empty key.
    fn nested(levels: usize, wrap: impl Fn(T) -> T) -> T {
        (0..levels).fold(T::Byte(1), |inner, _| wrap(inner))
    }

    /// A stack overflow aborts the whole scan, so the depth limit must hold on a default 2 MiB worker.
    #[test]
    fn deepest_accepted_nesting_fits_a_worker_stack() {
        let list = |t: T| {
            let ty = match &t {
                T::Byte(_) => BYTE,
                _ => LIST,
            };
            T::List(ty, vec![t])
        };
        let property = |value| {
            T::comp(vec![
                ("Name", T::str("stone")),
                ("Properties", T::comp(vec![("p", value)])),
            ])
        };
        // Root, sections, section, block_states, palette and entry are six levels; Properties is the seventh.
        let entries = [
            property(nested(505, list)),
            property(nested(505, |t| T::comp(vec![("", t)]))),
            nested(507, |t| T::comp(vec![("", t)])),
        ];
        for entry in entries {
            let states = T::comp(vec![("palette", T::List(COMPOUND, vec![entry]))]);
            let doc = modern(vec![section(vec![
                ("Y", T::Byte(0)),
                ("block_states", states),
            ])]);
            let run = move || {
                let limits = super::super::prune::Limits {
                    retained: 1 << 20,
                    streamed: 1 << 20,
                };
                let kept = super::super::prune::map_fields(&doc[..], limits).unwrap();
                parse_chunk(&kept).unwrap().unwrap().len()
            };
            let worker = std::thread::Builder::new().stack_size(2 << 20);
            assert_eq!(worker.spawn(run).unwrap().join().unwrap(), 1);
        }
    }

    #[test]
    fn damaged_documents_are_errors_or_chunks_but_never_panics() {
        let values: Vec<u32> = (0..4096).map(|i| i % 5).collect();
        let names = ["air", "stone", "water", "oak_log[axis=y]", "x"];
        let doc = modern(vec![section(vec![
            ("Y", T::Byte(-4)),
            (
                "block_states",
                T::comp(vec![
                    (
                        "palette",
                        T::List(STRING, names.iter().map(|n| T::str(n)).collect()),
                    ),
                    ("data", T::Longs(pack(&values, 4))),
                ]),
            ),
            (
                "biomes",
                T::comp(vec![("palette", T::List(STRING, vec![T::str("plains")]))]),
            ),
            ("SkyLight", T::Bytes(vec![0x5A; NIBBLES])),
        ])]);
        let mut x = 0x9E37_79B9_7F4A_7C15u64;
        let mut random = |n: usize| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x % n as u64) as usize
        };
        let (mut ok, mut failed) = (0, 0);
        for _ in 0..4000 {
            let mut damaged = doc.clone();
            for _ in 0..=random(3) {
                // Mostly the structured head: the packed arrays accept any byte.
                let range = if random(4) == 0 { doc.len() } else { 220 };
                let at = random(range);
                damaged[at] = random(256) as u8;
            }
            if random(8) == 0 {
                let len = random(doc.len());
                damaged.truncate(len);
            }
            match parse_chunk(&damaged) {
                Ok(_) => ok += 1,
                Err(_) => failed += 1,
            }
        }
        assert!(ok > 100 && failed > 100, "{ok} accepted, {failed} rejected");
    }
}
