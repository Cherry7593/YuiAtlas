//! VMAP v1 sharded store (`docs/vmap-spec-v1.md`): streaming shard writer, global palette and strict verifier.
//!
//! Byte-compatible with the Kotlin reference in `core/src/main/kotlin/org/tsl/yuiatlas/core/vmap/`
//! (`VmapFormat.kt`, `Payload.kt`, `VmapStore.kt`, `ShardedVmapStore.kt`):
//! - a shard `s.{sx}.{sz}.vmap` holds superchunks with `scX.div_euclid(64) == sx` (same for Z);
//! - `palette.vpal` is a VMAP with an empty directory; every shard palette is a prefix of it;
//! - a rewrite is a fresh copy in a scanner-owned sibling temporary file,
//!   with both header slots valid (generation `g-1` and `g`), fsynced, atomically renamed and directory-synced.
//!
//! Encode in palette order, then compress each tile independently before ordered commit.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, anyhow, bail, ensure};
use tempfile::NamedTempFile;

use crate::model::{Coord, Grid, Name, Surface, SurfaceSection};

const SLOT: usize = 64;
const HEADER_SIZE: u64 = 128;
const ENTRY_SIZE: usize = 40;
const MAX_BLOCK: usize = 64 << 20;
const MAX_ENTRIES: usize = 1_000_000;
const MAX_TABLE: usize = 1_000_000;
const MAX_V: u32 = 0x7fff_ffff;
const I64_MAX: u64 = i64::MAX as u64;
const HEIGHT_MIN: i32 = -524_288;
const HEIGHT_MAX: i32 = 524_287;
/// Superchunks per shard edge (Kotlin `SHARD_SPAN`).
pub const SHARD_SPAN: i32 = 64;
/// Superchunks per Anvil region edge (32 chunks / 4).
pub const REGION_SPAN: i32 = 8;
pub const PALETTE_FILE: &str = "palette.vpal";
const TMP_PREFIX: &str = ".yuiatlas-scan-";
const TMP_SUFFIX: &str = ".tmp";
const WRITE_BUFFER: usize = 1 << 20;

pub fn shard_of(sc: (i32, i32)) -> (i32, i32) {
    (sc.0.div_euclid(SHARD_SPAN), sc.1.div_euclid(SHARD_SPAN))
}
pub fn region_of(sc: (i32, i32)) -> (i32, i32) {
    (sc.0.div_euclid(REGION_SPAN), sc.1.div_euclid(REGION_SPAN))
}
pub fn shard_file_name(s: (i32, i32)) -> String {
    format!("s.{}.{}.vmap", s.0, s.1)
}
/// Parses a canonical shard file name (`s.-1.0.vmap`); anything else (`s.01.0.vmap`, `s.-0.0.vmap`) is `None`.
pub fn parse_shard_name(name: &str) -> Option<(i32, i32)> {
    let body = name.strip_prefix("s.")?.strip_suffix(".vmap")?;
    let (x, z) = body.split_once('.')?;
    let s = (x.parse().ok()?, z.parse().ok()?);
    (shard_file_name(s) == name).then_some(s)
}

fn crc(bytes: &[u8]) -> u32 {
    crc32fast::hash(bytes)
}

// ---------------------------------------------------------------- byte coding

fn put_v(out: &mut Vec<u8>, value: u32) -> Result<()> {
    ensure!(value <= MAX_V, "VarInt out of range: {value}");
    let mut n = value;
    while n >= 0x80 {
        out.push((n as u8) | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
    Ok(())
}

/// Bounds-checked little-endian reader over one decoded block.
struct Rd<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Rd<'a> {
    fn new(b: &'a [u8]) -> Self {
        Rd { b, p: 0 }
    }
    fn rem(&self) -> usize {
        self.b.len() - self.p
    }
    fn bytes(&mut self, n: usize) -> Result<&'a [u8]> {
        ensure!(n <= self.rem(), "Truncated VMAP data");
        let s = &self.b[self.p..self.p + n];
        self.p += n;
        Ok(s)
    }
    fn arr<const N: usize>(&mut self) -> Result<[u8; N]> {
        Ok(self.bytes(N)?.try_into().expect("length checked"))
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.arr::<1>()?[0])
    }
    fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.arr()?))
    }
    fn i16(&mut self) -> Result<i16> {
        Ok(i16::from_le_bytes(self.arr()?))
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.arr()?))
    }
    fn i32(&mut self) -> Result<i32> {
        Ok(i32::from_le_bytes(self.arr()?))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.arr()?))
    }
    fn i64(&mut self) -> Result<i64> {
        Ok(i64::from_le_bytes(self.arr()?))
    }
    /// Shortest unsigned LEB128 in `0..=0x7fffffff`; rejects overflow, truncation and overlong encodings.
    fn v(&mut self) -> Result<u32> {
        let mut n = 0u32;
        for shift in (0..=28).step_by(7) {
            let b = self.u8()?;
            ensure!(shift != 28 || b <= 7, "VarInt overflow");
            n |= u32::from(b & 0x7f) << shift;
            if b < 0x80 {
                ensure!(shift == 0 || b != 0, "Overlong VarInt");
                return Ok(n);
            }
        }
        bail!("Invalid VarInt")
    }
    fn id(&mut self, limit: usize) -> Result<u32> {
        let id = self.v()?;
        ensure!(
            (id as usize) < limit,
            "Palette ID {id} out of range (table size {limit})"
        );
        Ok(id)
    }
    fn end(&self) -> Result<()> {
        ensure!(self.rem() == 0, "Trailing VMAP payload bytes");
        Ok(())
    }
}

// ---------------------------------------------------------------- Zstd

fn pack(raw: &[u8], level: i32) -> Result<Vec<u8>> {
    ensure!(
        (1..=MAX_BLOCK).contains(&raw.len()),
        "Raw block size {} out of range",
        raw.len()
    );
    let packed = zstd::bulk::compress(raw, level).context("Zstd compression failed")?;
    ensure!(
        (1..=MAX_BLOCK).contains(&packed.len()),
        "Compressed block too large"
    );
    ensure!(
        matches!(zstd::zstd_safe::get_frame_content_size(&packed), Ok(Some(n)) if n == raw.len() as u64),
        "Zstd frame without content size"
    );
    Ok(packed)
}

/// Strict single standard Zstd frame: no dictionary, declared content size equal to `size`, no trailing data.
fn unpack(bytes: &[u8], size: usize) -> Result<Vec<u8>> {
    ensure!(
        (1..=MAX_BLOCK).contains(&size),
        "Raw block size out of range"
    );
    ensure!(
        bytes.len() >= 5 && bytes[..4] == [0x28u8, 0xb5, 0x2f, 0xfd],
        "Invalid Zstd magic"
    );
    ensure!(
        bytes[4] & 0x03 == 0,
        "External Zstd dictionary is not allowed"
    );
    ensure!(
        zstd::zstd_safe::find_frame_compressed_size(bytes).ok() == Some(bytes.len()),
        "Expected one complete Zstd frame"
    );
    ensure!(
        matches!(zstd::zstd_safe::get_frame_content_size(bytes), Ok(Some(n)) if n == size as u64),
        "Wrong Zstd content size"
    );
    let out =
        zstd::bulk::decompress(bytes, size).map_err(|e| anyhow!("Malformed Zstd frame: {e}"))?;
    ensure!(out.len() == size, "Incomplete Zstd frame");
    Ok(out)
}

// ---------------------------------------------------------------- palette

fn is_ns(c: u8) -> bool {
    matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-')
}
fn is_resource(s: &str) -> bool {
    match s.split_once(':') {
        Some((ns, path)) => {
            !ns.is_empty()
                && !path.is_empty()
                && ns.bytes().all(is_ns)
                && path.bytes().all(|c| is_ns(c) || c == b'/')
        }
        None => false,
    }
}
/// `resource` or `resource[k1=v1,k2=v2]` with keys unique and ASCII-ascending, no spaces.
fn is_block_state(s: &str) -> bool {
    let Some(open) = s.find('[') else {
        return is_resource(s);
    };
    let Some(body) = s[open + 1..].strip_suffix(']') else {
        return false;
    };
    if !is_resource(&s[..open]) {
        return false;
    }
    let mut prev: Option<&str> = None;
    for kv in body.split(',') {
        let Some((k, v)) = kv.split_once('=') else {
            return false;
        };
        let ok = |t: &str| !t.is_empty() && t.bytes().all(is_ns);
        if !ok(k) || !ok(v) || prev.is_some_and(|p| p >= k) {
            return false;
        }
        prev = Some(k);
    }
    true
}

#[derive(Default, Clone, Debug)]
struct Table {
    /// Bytes occupied by length-prefixed names (not the table count).
    wire_bytes: usize,
    names: Vec<Name>,
    ids: HashMap<Name, u32>,
}

impl Table {
    fn id(&mut self, s: &Name, states: bool) -> Result<u32> {
        match self.ids.get(&**s) {
            Some(&i) => Ok(i),
            None => self.push(s.clone(), states),
        }
    }
    fn push(&mut self, s: Name, states: bool) -> Result<u32> {
        ensure!(
            (1..=65535).contains(&s.len()),
            "Palette entry length out of range: {s:?}"
        );
        if states {
            ensure!(is_block_state(&s), "Invalid block state: {s:?}");
        } else {
            ensure!(is_resource(&s), "Invalid biome: {s:?}");
        }
        ensure!(self.names.len() < MAX_TABLE, "Palette table is full");
        ensure!(
            !self.ids.contains_key(&*s),
            "Duplicate palette entry: {s:?}"
        );
        let len_prefix = (usize::BITS - s.len().leading_zeros()).div_ceil(7) as usize;
        let new_size = self.wire_bytes + len_prefix + s.len();
        ensure!(new_size < MAX_BLOCK, "Palette table exceeds 64 MiB");
        self.wire_bytes = new_size;
        let i = self.names.len() as u32;
        self.ids.insert(s.clone(), i);
        self.names.push(s);
        Ok(i)
    }
    fn write(&self, out: &mut Vec<u8>) -> Result<()> {
        put_v(out, self.names.len() as u32)?;
        for s in &self.names {
            put_v(out, s.len() as u32)?;
            out.extend_from_slice(s.as_bytes());
        }
        Ok(())
    }
    fn read(r: &mut Rd, states: bool) -> Result<Table> {
        let count = r.v()? as usize;
        ensure!(
            count <= MAX_TABLE.min(r.rem() / 2),
            "Palette count out of range"
        );
        let mut t = Table::default();
        for _ in 0..count {
            let len = r.v()? as usize;
            ensure!(
                (1..=65535).contains(&len),
                "Palette entry length out of range"
            );
            let s = std::str::from_utf8(r.bytes(len)?).context("Palette entry is not UTF-8")?;
            t.push(Arc::from(s), states)?;
        }
        Ok(t)
    }
    fn is_prefix_of(&self, other: &Table) -> bool {
        self.names.len() <= other.names.len() && self.names[..] == other.names[..self.names.len()]
    }
}

/// Append-only global palette: BlockState and Biome tables; IDs are zero-based insertion order.
#[derive(Default, Clone, Debug)]
pub struct Palette {
    states: Table,
    biomes: Table,
}

impl Palette {
    /// Adds a (validated) block state if missing; existing IDs never change.
    pub fn add_state(&mut self, s: &str) -> Result<()> {
        if !self.states.ids.contains_key(s) {
            self.states.push(Arc::from(s), true)?;
        }
        Ok(())
    }
    pub(crate) fn state_id(&mut self, s: &Name) -> Result<u32> {
        self.states.id(s, true)
    }
    pub(crate) fn biome_id(&mut self, s: &Name) -> Result<u32> {
        self.biomes.id(s, false)
    }
    pub(crate) fn state_count(&self) -> usize {
        self.states.names.len()
    }
    pub(crate) fn biome_count(&self) -> usize {
        self.biomes.names.len()
    }
    /// Table-wise prefix (both tables).
    fn is_prefix_of(&self, other: &Palette) -> bool {
        self.states.is_prefix_of(&other.states) && self.biomes.is_prefix_of(&other.biomes)
    }
    fn encode(&self) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        ensure!(
            self.states.wire_bytes + self.biomes.wire_bytes < MAX_BLOCK,
            "Palette exceeds 64 MiB"
        );
        self.states.write(&mut out)?;
        self.biomes.write(&mut out)?;
        ensure!(out.len() <= MAX_BLOCK, "Palette exceeds 64 MiB");
        Ok(out)
    }
    fn decode(raw: &[u8]) -> Result<Palette> {
        let mut r = Rd::new(raw);
        let p = Palette {
            states: Table::read(&mut r, true)?,
            biomes: Table::read(&mut r, false)?,
        };
        r.end()?;
        Ok(p)
    }
}

// ---------------------------------------------------------------- payloads

fn encode_sections(list: &[SurfaceSection], p: &mut Palette) -> Result<Vec<u8>> {
    ensure!(list.len() <= 65535, "Too many sections");
    let mut out = Vec::new();
    out.extend_from_slice(&(list.len() as u16).to_le_bytes());
    let mut seen = HashSet::new();
    for s in list {
        ensure!(s.x <= 3 && s.z <= 3, "Local chunk out of range");
        ensure!(
            seen.insert((s.x, s.z, s.y)),
            "Duplicate section ({}, {}, {})",
            s.x,
            s.z,
            s.y
        );
        let n = s.positions.len();
        ensure!((1..=4096).contains(&n), "Section voxel count out of range");
        ensure!(
            s.states.len() == n && s.lights.len() == n && s.biomes.len() == 64,
            "Section column size mismatch"
        );
        out.extend_from_slice(&[s.x, s.z]);
        out.extend_from_slice(&s.y.to_le_bytes());
        out.extend_from_slice(&(n as u16).to_le_bytes());
        let mut prev = 0u16;
        for (i, &v) in s.positions.iter().enumerate() {
            ensure!(
                v <= 4095 && (i == 0 || v > prev),
                "Section positions must strictly increase within 0..=4095"
            );
            put_v(&mut out, u32::from(v - prev))?;
            prev = v;
        }
        for st in &s.states {
            put_v(&mut out, p.state_id(st)?)?;
        }
        out.extend_from_slice(&s.lights);
        for b in &s.biomes {
            put_v(&mut out, p.biome_id(b)?)?;
        }
        ensure!(out.len() <= MAX_BLOCK, "LOD0 payload exceeds 64 MiB");
    }
    Ok(out)
}

fn grid_cells(lod: usize) -> usize {
    4096 >> (2 * lod)
}

fn encode_grid(lod: usize, g: &Grid, p: &mut Palette) -> Result<Vec<u8>> {
    let n = grid_cells(lod);
    ensure!(
        g.heights.len() == n && g.states.len() == n && g.biomes.len() == n && g.lights.len() == n,
        "LOD{lod} grid must have {n} cells"
    );
    let mut out = Vec::with_capacity(n * 4);
    let mut prev = 0i32;
    for &y in &g.heights {
        ensure!(
            (HEIGHT_MIN..=HEIGHT_MAX).contains(&y),
            "Height {y} out of range"
        );
        let d = y - prev;
        put_v(&mut out, ((d << 1) ^ (d >> 31)) as u32)?;
        prev = y;
    }
    for s in &g.states {
        put_v(&mut out, p.state_id(s)?)?;
    }
    for b in &g.biomes {
        put_v(&mut out, p.biome_id(b)?)?;
    }
    out.extend_from_slice(&g.lights);
    if g.underlay.is_empty() {
        // Grounded grids stay byte-identical to the original layout.
        return Ok(out);
    }
    ensure!(g.underlay.len() <= n, "Too many underlay records");
    out.push(UNDERLAY_MAGIC);
    put_v(&mut out, g.underlay.len() as u32)?;
    let mut prev: Option<u32> = None;
    for u in &g.underlay {
        ensure!(
            (u.cell as usize) < n && prev.is_none_or(|c| u.cell > c),
            "Underlay cells must strictly increase within 0..{n}"
        );
        let top = g.heights[u.cell as usize];
        ensure!(
            (HEIGHT_MIN..=HEIGHT_MAX).contains(&u.deck_bottom)
                && u.deck_bottom <= top
                && (HEIGHT_MIN..=HEIGHT_MAX).contains(&u.ground_y)
                && u.ground_y < u.deck_bottom,
            "Invalid underlay span at cell {}",
            u.cell
        );
        put_v(&mut out, prev.map_or(u.cell, |c| u.cell - c))?;
        prev = Some(u.cell);
        put_v(&mut out, (top - u.deck_bottom) as u32)?;
        put_v(&mut out, (u.deck_bottom - u.ground_y) as u32)?;
        put_v(&mut out, p.state_id(&u.ground_state)?)?;
        put_v(&mut out, p.biome_id(&u.ground_biome)?)?;
        out.push(u.ground_light);
    }
    Ok(out)
}

/// ASCII `U`: start of the optional LOD1..4 sparse underlay trailer.
const UNDERLAY_MAGIC: u8 = 0x55;

/// One compressed LOD frame: (Zstd bytes, raw size, CRC32 of the compressed bytes).
type Frame = (Vec<u8>, u32, u32);

/// A tile in transit from palette encoding through parallel compression to ordered commit.
pub struct Tile<F> {
    sc: Coord,
    lods: [F; 5],
    need: (usize, usize),
}

pub fn encode(sc: Coord, s: &Surface, p: &mut Palette) -> Result<Tile<Vec<u8>>> {
    let [g1, g2, g3, g4] = &s.lods;
    let lods = [
        encode_sections(&s.sections, p)?,
        encode_grid(1, g1, p)?,
        encode_grid(2, g2, p)?,
        encode_grid(3, g3, p)?,
        encode_grid(4, g4, p)?,
    ];
    Ok(Tile {
        sc,
        lods,
        need: (p.state_count(), p.biome_count()),
    })
}

impl Tile<Vec<u8>> {
    /// Bulk Zstd sizes its search tables from input size and level. Weight large LOD0 jobs
    /// separately instead of reserving a worst-case context for every small grid.
    pub fn compression_weight(&self, level: i32) -> usize {
        let largest = self.lods.iter().map(Vec::len).max().unwrap();
        (2 << 20) + largest * if level >= 15 { 32 } else { 16 }
    }

    pub fn compress(&self, level: i32) -> Result<Tile<Frame>> {
        let frame = |raw: &[u8]| -> Result<Frame> {
            let bytes = pack(raw, level).with_context(|| format!("Superchunk {:?}", self.sc))?;
            let sum = crc(&bytes);
            Ok((bytes, raw.len() as u32, sum))
        };
        let [a, b, c, d, e] = &self.lods;
        Ok(Tile {
            sc: self.sc,
            lods: [frame(a)?, frame(b)?, frame(c)?, frame(d)?, frame(e)?],
            need: self.need,
        })
    }
}

/// One decoded LOD0 section with raw palette IDs.
#[derive(Debug, PartialEq)]
struct RawSection {
    x: u8,
    z: u8,
    y: i16,
    positions: Vec<u16>,
    states: Vec<u32>,
    lights: Vec<u8>,
    biomes: Vec<u32>,
}

fn decode_sections(raw: &[u8], states: usize, biomes: usize) -> Result<Vec<RawSection>> {
    let mut r = Rd::new(raw);
    let count = r.u16()? as usize;
    ensure!(count <= r.rem() / 73, "Section count exceeds payload");
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let (x, z, y, n) = (r.u8()?, r.u8()?, r.i16()?, r.u16()? as usize);
        ensure!(
            x <= 3 && z <= 3 && (1..=4096).contains(&n),
            "Invalid section header"
        );
        ensure!(r.rem() >= 3 * n + 64, "Truncated section");
        ensure!(seen.insert((x, z, y)), "Duplicate section");
        let mut pos = 0u32;
        let mut positions = Vec::with_capacity(n);
        for i in 0..n {
            let d = r.v()?;
            ensure!(
                d <= 4095 - pos && (i == 0 || d > 0),
                "Invalid section position"
            );
            pos += d;
            positions.push(pos as u16);
        }
        let ids = (0..n).map(|_| r.id(states)).collect::<Result<Vec<_>>>()?;
        let lights = r.bytes(n)?.to_vec();
        let bs = (0..64).map(|_| r.id(biomes)).collect::<Result<Vec<_>>>()?;
        out.push(RawSection {
            x,
            z,
            y,
            positions,
            states: ids,
            lights,
            biomes: bs,
        });
    }
    r.end()?;
    Ok(out)
}

/// Decoded underlay record with raw palette IDs: (cell, deck_bottom, ground_y, state, biome, light).
type RawUnderlay = (u32, i32, i32, u32, u32, u8);
/// Decoded LOD1..4 grid with raw palette IDs: (heights, states, biomes, lights, underlay).
type RawGrid = (Vec<i32>, Vec<u32>, Vec<u32>, Vec<u8>, Vec<RawUnderlay>);

fn decode_grid(lod: usize, raw: &[u8], states: usize, biomes: usize) -> Result<RawGrid> {
    ensure!((1..=4).contains(&lod), "Invalid grid LOD");
    let n = grid_cells(lod);
    let mut r = Rd::new(raw);
    let mut y = 0i32;
    let mut heights = Vec::with_capacity(n);
    for _ in 0..n {
        let v = r.v()?;
        let d = ((v >> 1) as i32) ^ -((v & 1) as i32);
        y = y
            .checked_add(d)
            .filter(|h| (HEIGHT_MIN..=HEIGHT_MAX).contains(h))
            .context("Height out of range")?;
        heights.push(y);
    }
    let s = (0..n).map(|_| r.id(states)).collect::<Result<Vec<_>>>()?;
    let b = (0..n).map(|_| r.id(biomes)).collect::<Result<Vec<_>>>()?;
    let lights = r.bytes(n)?.to_vec();
    let mut underlay = Vec::new();
    if r.rem() > 0 {
        ensure!(r.u8()? == UNDERLAY_MAGIC, "Invalid LOD underlay magic");
        let count = r.v()? as usize;
        ensure!(
            (1..=n).contains(&count) && count <= r.rem() / 6,
            "Invalid LOD underlay count"
        );
        let mut cell: Option<usize> = None;
        for _ in 0..count {
            let d = r.v()? as usize;
            let c = match cell {
                None if d < n => d,
                Some(c) if d >= 1 && d < n - c => c + d,
                _ => bail!("Underlay cells must strictly increase"),
            };
            cell = Some(c);
            let deck = i64::from(heights[c]) - i64::from(r.v()?);
            ensure!(deck >= i64::from(HEIGHT_MIN), "Underlay deck out of range");
            let gap = r.v()?;
            let ground = deck - i64::from(gap);
            ensure!(
                gap >= 1 && ground >= i64::from(HEIGHT_MIN),
                "Underlay ground out of range"
            );
            let (st, bi) = (r.id(states)?, r.id(biomes)?);
            underlay.push((c as u32, deck as i32, ground as i32, st, bi, r.u8()?));
        }
    }
    r.end()?;
    Ok((heights, s, b, lights, underlay))
}

// ---------------------------------------------------------------- header & directory

#[derive(Clone, Copy, Debug, PartialEq)]
struct Header {
    dimension: u8,
    palette_offset: u64,
    palette_size: u32,
    index_offset: u64,
    index_count: u32,
    palette_raw: u32,
    palette_crc: u32,
    index_crc: u32,
    generation: u64,
}

impl Header {
    fn encode(&self) -> [u8; SLOT] {
        let mut b = Vec::with_capacity(SLOT);
        b.extend_from_slice(b"VMAP");
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&0u16.to_le_bytes());
        b.extend_from_slice(&[self.dimension, 4, 0, 0]);
        b.extend_from_slice(&self.palette_offset.to_le_bytes());
        b.extend_from_slice(&self.palette_size.to_le_bytes());
        b.extend_from_slice(&self.index_offset.to_le_bytes());
        b.extend_from_slice(&self.index_count.to_le_bytes());
        b.extend_from_slice(&self.palette_raw.to_le_bytes());
        b.extend_from_slice(&self.palette_crc.to_le_bytes());
        b.extend_from_slice(&self.index_crc.to_le_bytes());
        b.extend_from_slice(&self.generation.to_le_bytes());
        b.extend_from_slice(&0u32.to_le_bytes());
        let sum = crc(&b);
        b.extend_from_slice(&sum.to_le_bytes());
        b.try_into().expect("64-byte slot")
    }

    /// A CRC-valid slot must be fully valid; CRC-invalid slots are dropped; the highest generation wins.
    fn decode(bytes: &[u8], length: u64) -> Result<Header> {
        ensure!(bytes.len() >= HEADER_SIZE as usize, "Truncated VMAP header");
        let mut best: Option<Header> = None;
        for slot in 0..2 {
            let raw = &bytes[slot * SLOT..(slot + 1) * SLOT];
            if crc(&raw[..60]) != u32::from_le_bytes(raw[60..].try_into().expect("4 bytes")) {
                continue;
            }
            let h = Self::decode_slot(raw, slot as u64, length)
                .with_context(|| format!("VMAP header slot {slot}"))?;
            if best.is_none_or(|b| h.generation > b.generation) {
                best = Some(h);
            }
        }
        best.context("No valid VMAP header CRC32")
    }

    fn decode_slot(raw: &[u8], slot: u64, length: u64) -> Result<Header> {
        let mut r = Rd::new(raw);
        ensure!(
            r.bytes(4)? == b"VMAP" && r.u16()? == 1 && r.u16()? == 0,
            "Unsupported VMAP header"
        );
        let dimension = r.u8()?;
        ensure!(dimension <= 2, "Unknown dimension {dimension}");
        ensure!(
            r.u8()? == 4 && r.u16()? == 0,
            "Unsupported superchunk size or reserved bits"
        );
        let h = Header {
            dimension,
            palette_offset: r.u64()?,
            palette_size: r.u32()?,
            index_offset: r.u64()?,
            index_count: r.u32()?,
            palette_raw: r.u32()?,
            palette_crc: r.u32()?,
            index_crc: r.u32()?,
            generation: r.u64()?,
        };
        ensure!(r.u32()? == 0, "Reserved header field is not zero");
        ensure!(
            h.generation <= I64_MAX && h.generation % 2 == slot,
            "Generation does not match its slot"
        );
        ensure!(
            h.index_count as usize <= MAX_ENTRIES,
            "Index count out of range"
        );
        ensure!(
            (1..=MAX_BLOCK as u32).contains(&h.palette_size),
            "Palette size out of range"
        );
        ensure!(
            (1..=MAX_BLOCK as u32).contains(&h.palette_raw),
            "Palette raw size out of range"
        );
        ensure!(
            (HEADER_SIZE..=I64_MAX).contains(&h.palette_offset),
            "Palette offset out of range"
        );
        ensure!(
            h.palette_offset.checked_add(u64::from(h.palette_size)) == Some(h.index_offset),
            "Index must follow the palette"
        );
        let end = h
            .index_offset
            .checked_add(u64::from(h.index_count) * ENTRY_SIZE as u64);
        ensure!(
            end.is_some_and(|e| e <= length && e <= I64_MAX),
            "Directory exceeds the file"
        );
        Ok(h)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Entry {
    x: i32,
    z: i32,
    lod: u8,
    offset: u64,
    size: u32,
    raw: u32,
    crc: u32,
    ts: i64,
}

type Key = (u8, i32, i32);

impl Entry {
    fn key(&self) -> Key {
        (self.lod, self.x, self.z)
    }
    fn write(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.x.to_le_bytes());
        out.extend_from_slice(&self.z.to_le_bytes());
        out.extend_from_slice(&[self.lod, 0, 0, 0]);
        out.extend_from_slice(&self.offset.to_le_bytes());
        out.extend_from_slice(&self.size.to_le_bytes());
        out.extend_from_slice(&self.raw.to_le_bytes());
        out.extend_from_slice(&self.crc.to_le_bytes());
        out.extend_from_slice(&self.ts.to_le_bytes());
    }
    fn read(r: &mut Rd, limit: u64) -> Result<Entry> {
        let (x, z, lod) = (r.i32()?, r.i32()?, r.u8()?);
        ensure!(
            lod <= 4 && r.u8()? == 0 && r.u16()? == 0,
            "Invalid directory entry flags"
        );
        let e = Entry {
            x,
            z,
            lod,
            offset: r.u64()?,
            size: r.u32()?,
            raw: r.u32()?,
            crc: r.u32()?,
            ts: r.i64()?,
        };
        ensure!(
            (1..=MAX_BLOCK as u32).contains(&e.size) && (1..=MAX_BLOCK as u32).contains(&e.raw),
            "Frame size out of range"
        );
        let end = e.offset.checked_add(u64::from(e.size));
        ensure!(
            e.offset >= HEADER_SIZE && end.is_some_and(|end| end <= limit),
            "Frame outside the payload area"
        );
        Ok(e)
    }
}

fn read_at(f: &mut File, offset: u64, len: usize) -> Result<Vec<u8>> {
    f.seek(SeekFrom::Start(offset))?;
    let mut b = vec![0; len];
    f.read_exact(&mut b).context("Short VMAP read")?;
    Ok(b)
}

/// An open VMAP pinned to one header generation.
struct Image {
    file: File,
    header: Header,
}

impl Image {
    fn open(path: &Path) -> Result<Image> {
        let file = File::open(path)?;
        Self::from_file(file)
    }
    fn from_file(mut file: File) -> Result<Image> {
        let length = file.metadata()?.len();
        ensure!(length >= HEADER_SIZE, "Truncated VMAP header");
        let header = Header::decode(&read_at(&mut file, 0, HEADER_SIZE as usize)?, length)?;
        Ok(Image { file, header })
    }
    fn palette(&mut self) -> Result<Palette> {
        let h = self.header;
        let packed = read_at(&mut self.file, h.palette_offset, h.palette_size as usize)?;
        ensure!(crc(&packed) == h.palette_crc, "Palette CRC32 mismatch");
        Palette::decode(&unpack(&packed, h.palette_raw as usize)?)
    }
    /// Full directory validation: CRC, flags, ranges, strict key order, no overlap, complete LOD sets.
    fn directory(&mut self) -> Result<Vec<Entry>> {
        let h = self.header;
        let bytes = read_at(
            &mut self.file,
            h.index_offset,
            h.index_count as usize * ENTRY_SIZE,
        )?;
        ensure!(crc(&bytes) == h.index_crc, "Directory CRC32 mismatch");
        let mut r = Rd::new(&bytes);
        let entries = (0..h.index_count)
            .map(|_| Entry::read(&mut r, h.palette_offset))
            .collect::<Result<Vec<_>>>()?;
        ensure!(
            entries.windows(2).all(|w| w[0].key() < w[1].key()),
            "Unsorted or duplicate VMAP key"
        );
        let mut spans: Vec<(u64, u64)> = entries
            .iter()
            .map(|e| (e.offset, e.offset + u64::from(e.size)))
            .collect();
        spans.sort_unstable();
        ensure!(
            spans.windows(2).all(|w| w[0].1 <= w[1].0),
            "Overlapping VMAP frames"
        );
        ensure!(entries.len() % 5 == 0, "Incomplete LOD set");
        let n = entries.len() / 5;
        for (i, e) in entries.iter().enumerate() {
            let base = &entries[i % n];
            ensure!(
                e.key() == ((i / n) as u8, base.x, base.z),
                "Incomplete LOD set"
            );
        }
        Ok(entries)
    }
    fn frame(&mut self, e: &Entry) -> Result<Vec<u8>> {
        let bytes = read_at(&mut self.file, e.offset, e.size as usize)?;
        ensure!(
            crc(&bytes) == e.crc,
            "Frame CRC32 mismatch at ({}, {}) LOD{}",
            e.x,
            e.z,
            e.lod
        );
        Ok(bytes)
    }
}

fn parent_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

fn sync_dir(dir: &Path) -> Result<()> {
    // Directories cannot be opened as files on Windows; rename durability there is the OS's job.
    if cfg!(unix) {
        File::open(dir)
            .and_then(|d| d.sync_all())
            .with_context(|| format!("fsync {}", dir.display()))?;
    }
    Ok(())
}

pub fn abandoned_temp(name: &str) -> bool {
    name.strip_prefix(TMP_PREFIX)
        .and_then(|s| s.strip_suffix(TMP_SUFFIX))
        .is_some_and(|s| s.len() == 12 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
}

pub fn represented_regions(path: &Path) -> Result<BTreeSet<(i32, i32)>> {
    Ok(Image::open(path)?
        .directory()?
        .iter()
        .filter(|e| e.lod == 0)
        .map(|e| region_of((e.x, e.z)))
        .collect())
}

pub fn temp_in(dir: &Path) -> Result<NamedTempFile> {
    tempfile::Builder::new()
        .prefix(TMP_PREFIX)
        .suffix(TMP_SUFFIX)
        .rand_bytes(12)
        .tempfile_in(dir)
        .with_context(|| format!("Cannot create a temp file in {}", dir.display()))
}

/// Header slots of a fresh copy: `generation` in its slot and, if `generation > 0`, the same layout at `generation - 1`
/// in the other one, so the file always starts with a valid `VMAP` record.
fn write_headers(out: &mut NamedTempFile, h: &Header) -> Result<()> {
    let mut slots = [[0u8; SLOT]; 2];
    slots[(h.generation % 2) as usize] = h.encode();
    if h.generation > 0 {
        slots[((h.generation - 1) % 2) as usize] = Header {
            generation: h.generation - 1,
            ..*h
        }
        .encode();
    }
    out.seek(SeekFrom::Start(0))?;
    out.write_all(&slots.concat())?;
    Ok(())
}

/// fsync, atomic rename over `target`, directory fsync.
fn publish(out: NamedTempFile, target: &Path) -> Result<()> {
    out.as_file().sync_all()?;
    out.persist(target)
        .map_err(|e| e.error)
        .with_context(|| format!("Atomic rename to {}", target.display()))?;
    sync_dir(parent_dir(target))
}

// ---------------------------------------------------------------- global palette

fn read_global(path: &Path) -> Result<(u8, Palette)> {
    let mut img = Image::open(path)?;
    ensure!(
        img.header.index_count == 0 && img.directory()?.is_empty(),
        "{PALETTE_FILE} must have an empty directory"
    );
    let p = img.palette()?;
    Ok((img.header.dimension, p))
}

/// Loads `dir/palette.vpal`; a missing file is an empty palette.
pub fn load_global(dir: &Path, dimension: u8) -> Result<Palette> {
    let path = dir.join(PALETTE_FILE);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Palette::default()),
        Err(e) => return Err(e).with_context(|| path.display().to_string()),
        Ok(_) => {}
    }
    let (dim, p) = read_global(&path).with_context(|| path.display().to_string())?;
    ensure!(
        dim == dimension,
        "Wrong VMAP dimension {dim} in {} (expected {dimension})",
        path.display()
    );
    Ok(p)
}

/// Atomically replaces `dir/palette.vpal` with `p`; the existing file must be a prefix of `p` (append-only IDs).
pub fn save_global(dir: &Path, dimension: u8, p: &Palette, level: i32) -> Result<()> {
    ensure!(dimension <= 2, "Unknown dimension {dimension}");
    fs::create_dir_all(dir)?;
    let old = load_global(dir, dimension)?;
    ensure!(
        old.is_prefix_of(p),
        "{PALETTE_FILE} is not a prefix of the new palette; refusing to renumber IDs"
    );
    let path = dir.join(PALETTE_FILE);
    if old.state_count() == p.state_count() && old.biome_count() == p.biome_count() && path.exists()
    {
        return Ok(());
    }
    let raw = p.encode()?;
    let packed = pack(&raw, level)?;
    let mut out = temp_in(dir)?;
    out.write_all(&[0; HEADER_SIZE as usize])?;
    out.write_all(&packed)?;
    let h = Header {
        dimension,
        palette_offset: HEADER_SIZE,
        palette_size: packed.len() as u32,
        index_offset: HEADER_SIZE + packed.len() as u64,
        index_count: 0,
        palette_raw: raw.len() as u32,
        palette_crc: crc(&packed),
        index_crc: crc(&[]),
        generation: 0,
    };
    write_headers(&mut out, &h)?;
    publish(out, &path)
}

// ---------------------------------------------------------------- shard writer

/// Streams one shard rewrite into a sibling temp file; nothing is visible until [`Writer::finish`].
/// Dropping an unfinished writer deletes its temp file and leaves the target untouched.
pub struct Writer {
    path: PathBuf,
    dimension: u8,
    level: i32,
    shard: (i32, i32),
    out: BufWriter<NamedTempFile>,
    pos: u64,
    entries: BTreeMap<Key, Entry>,
    supers: BTreeSet<(i32, i32)>,
    generation: u64,
    /// Palette of the replaced file: copied frames use its IDs, so the published palette must extend it.
    base: Palette,
    /// Table sizes the frames written by `put` depend on.
    need: (usize, usize),
    /// Set while an append is in flight; a failed write leaves the writer unusable.
    broken: bool,
}

impl Writer {
    /// Opens a fresh copy of shard `path` (`s.{sx}.{sz}.vmap`). An existing target is validated (header, dimension,
    /// directory, shard range, its palette being a prefix of `global`) and every superchunk outside
    /// `replace_regions` (Anvil region `sc.div_euclid(8)`) is copied frame by frame with CRC checks, keeping
    /// sizes, CRCs and timestamps. The published generation is the old one + 1 (0 for a new file).
    pub fn start(
        path: &Path,
        dimension: u8,
        level: i32,
        global: &Palette,
        replace_regions: &BTreeSet<(i32, i32)>,
    ) -> Result<Writer> {
        ensure!(dimension <= 2, "Unknown dimension {dimension}");
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        let shard = parse_shard_name(name)
            .with_context(|| format!("Not a shard file name: {}", path.display()))?;
        let dir = parent_dir(path);
        fs::create_dir_all(dir)?;
        let mut out = BufWriter::with_capacity(WRITE_BUFFER, temp_in(dir)?);
        out.write_all(&[0; HEADER_SIZE as usize])?;
        let mut w = Writer {
            path: path.to_path_buf(),
            dimension,
            level,
            shard,
            out,
            pos: HEADER_SIZE,
            entries: BTreeMap::new(),
            supers: BTreeSet::new(),
            generation: 0,
            base: Palette::default(),
            need: (0, 0),
            broken: false,
        };
        match File::open(path) {
            Ok(f) => w
                .copy_old(f, global, replace_regions)
                .with_context(|| format!("Existing shard {}", path.display()))?,
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| path.display().to_string()),
        }
        Ok(w)
    }

    fn copy_old(
        &mut self,
        f: File,
        global: &Palette,
        replace: &BTreeSet<(i32, i32)>,
    ) -> Result<()> {
        let mut img = Image::from_file(f)?;
        let h = img.header;
        ensure!(
            h.dimension == self.dimension,
            "Wrong VMAP dimension {} (expected {})",
            h.dimension,
            self.dimension
        );
        let pal = img.palette()?;
        ensure!(
            pal.is_prefix_of(global),
            "Shard palette is not a prefix of {PALETTE_FILE}"
        );
        let dir = img.directory()?;
        let n = dir.len() / 5;
        for i in 0..n {
            let sc = (dir[i].x, dir[i].z);
            ensure!(
                shard_of(sc) == self.shard,
                "Superchunk {sc:?} outside shard {:?}",
                self.shard
            );
            if replace.contains(&region_of(sc)) {
                continue;
            }
            for lod in 0..5 {
                let e = dir[i + lod * n];
                let bytes = img.frame(&e)?;
                let offset = self.append(&bytes)?;
                self.entries.insert(e.key(), Entry { offset, ..e });
            }
            self.supers.insert(sc);
        }
        self.generation = h
            .generation
            .checked_add(1)
            .filter(|g| *g <= I64_MAX)
            .context("Generation overflow")?;
        self.base = pal;
        Ok(())
    }

    fn append(&mut self, bytes: &[u8]) -> Result<u64> {
        ensure!(!self.broken, "Writer failed earlier");
        let at = self.pos;
        let end = at
            .checked_add(bytes.len() as u64)
            .filter(|e| *e <= I64_MAX)
            .context("VMAP offset overflow")?;
        self.broken = true;
        self.out.write_all(bytes)?;
        self.broken = false;
        self.pos = end;
        Ok(at)
    }

    /// Zstd level used for this writer’s frames.
    pub fn level(&self) -> i32 {
        self.level
    }

    /// Encodes the five LOD frames of `sc` (new names are appended to `p`) and streams them to the temp file.
    /// A superchunk already present (written or copied) is rejected. Single-threaded convenience; the scanner
    /// uses [`encode`] + [`Tile::compress`] + [`Writer::commit`] to compress on Rayon.
    #[cfg(test)]
    pub fn put(&mut self, sc: (i32, i32), s: &Surface, p: &mut Palette, ts: i64) -> Result<()> {
        self.accepts(sc)?;
        let frames = encode(sc, s, p)?.compress(self.level)?;
        self.commit(frames, ts)
    }

    fn accepts(&self, sc: (i32, i32)) -> Result<()> {
        ensure!(!self.broken, "Writer failed earlier");
        ensure!(
            shard_of(sc) == self.shard,
            "Superchunk {sc:?} outside shard {:?}",
            self.shard
        );
        ensure!(
            !self.supers.contains(&sc),
            "Superchunk {sc:?} already written (region not replaced?)"
        );
        ensure!(
            self.entries.len() + 5 <= MAX_ENTRIES,
            "Too many VMAP entries"
        );
        Ok(())
    }

    /// Appends compressed frames at the current end of the temp file. Callers commit in a fixed
    /// superchunk order, so frame offsets do not depend on which worker finished first. The palette later
    /// passed to [`Writer::finish`] must cover the one the frames were prepared against.
    pub fn commit(&mut self, f: Tile<Frame>, ts: i64) -> Result<()> {
        let sc = f.sc;
        self.accepts(sc)?;
        self.need = (self.need.0.max(f.need.0), self.need.1.max(f.need.1));
        for (lod, (packed, raw, sum)) in f.lods.into_iter().enumerate() {
            let offset = self.append(&packed)?;
            let e = Entry {
                x: sc.0,
                z: sc.1,
                lod: lod as u8,
                offset,
                size: packed.len() as u32,
                raw,
                crc: sum,
                ts,
            };
            self.entries.insert(e.key(), e);
        }
        self.supers.insert(sc);
        Ok(())
    }

    /// Appends `p` (which must extend the replaced file's palette and cover every ID written) and the sorted index,
    /// writes both header slots, fsyncs, atomically renames over the target and fsyncs the directory.
    pub fn finish(mut self, p: &Palette) -> Result<()> {
        ensure!(!self.broken, "Writer failed earlier");
        ensure!(
            self.base.is_prefix_of(p),
            "Palette does not extend the replaced shard palette"
        );
        ensure!(
            p.state_count() >= self.need.0 && p.biome_count() >= self.need.1,
            "Palette misses IDs written by put"
        );
        let raw = p.encode()?;
        let packed = pack(&raw, self.level)?;
        let palette_offset = self.append(&packed)?;
        let mut index = Vec::with_capacity(self.entries.len() * ENTRY_SIZE);
        self.entries.values().for_each(|e| e.write(&mut index));
        let index_offset = self.append(&index)?;
        let h = Header {
            dimension: self.dimension,
            palette_offset,
            palette_size: packed.len() as u32,
            index_offset,
            index_count: self.entries.len() as u32,
            palette_raw: raw.len() as u32,
            palette_crc: crc(&packed),
            index_crc: crc(&index),
            generation: self.generation,
        };
        let mut out = self.out.into_inner().map_err(|e| e.into_error())?;
        write_headers(&mut out, &h)?;
        publish(out, &self.path)
    }
}

// ---------------------------------------------------------------- verify

/// Strictly validates a shard directory: `palette.vpal` (empty directory), and for every `s.{sx}.{sz}.vmap`: header
/// slots, dimension, palette prefix, directory (CRC, order, overlap, LOD sets, shard range) and every frame (CRC,
/// single Zstd frame, exact decode with valid IDs). Returns `(shards, superchunks)`.
pub fn verify(dir: &Path) -> Result<(usize, usize)> {
    let mut shards = Vec::new();
    for ent in fs::read_dir(dir).with_context(|| dir.display().to_string())? {
        let ent = ent?;
        let name = ent.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with("s.") && name.ends_with(".vmap") {
            let c = parse_shard_name(name)
                .with_context(|| format!("Non-canonical shard file name: {name}"))?;
            shards.push((c, ent.path()));
        }
    }
    shards.sort();
    let gpath = dir.join(PALETTE_FILE);
    let (dimension, global) = read_global(&gpath).with_context(|| gpath.display().to_string())?;
    let counts = shards
        .iter()
        .map(|(c, path)| {
            verify_shard(path, *c, dimension, &global).with_context(|| path.display().to_string())
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((shards.len(), counts.iter().sum()))
}

fn verify_shard(path: &Path, shard: (i32, i32), dimension: u8, global: &Palette) -> Result<usize> {
    let mut img = Image::open(path)?;
    ensure!(
        img.header.dimension == dimension,
        "Dimension {} differs from {PALETTE_FILE} ({dimension})",
        img.header.dimension
    );
    let pal = img.palette()?;
    ensure!(
        pal.is_prefix_of(global),
        "Shard palette is not a prefix of {PALETTE_FILE}"
    );
    let (ns, nb) = (pal.state_count(), pal.biome_count());
    let dir = img.directory()?;
    let n = dir.len() / 5;
    for e in &dir {
        ensure!(
            shard_of((e.x, e.z)) == shard,
            "Superchunk ({}, {}) outside shard {shard:?}",
            e.x,
            e.z
        );
        let raw = unpack(&img.frame(e)?, e.raw as usize)
            .with_context(|| format!("({}, {}) LOD{}", e.x, e.z, e.lod))?;
        let decoded = if e.lod == 0 {
            decode_sections(&raw, ns, nb).map(drop)
        } else {
            decode_grid(e.lod as usize, &raw, ns, nb).map(drop)
        };
        decoded.with_context(|| format!("({}, {}) LOD{}", e.x, e.z, e.lod))?;
    }
    Ok(n)
}

#[cfg(test)]
mod tests;
