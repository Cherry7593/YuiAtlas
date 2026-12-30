//! Byte-exact port of `core/.../extract/SurfaceExtractor.kt` (plus the `ChunkData` / `ChunkSection`
//! accessor defaults it relies on) for one 64×64 superchunk (4×4 chunks).
//!
//! Input sections follow `model.rs`: `states` is the palette (empty = no block data), `indices` is
//! 4096 YZX palette indices (packed or expanded, or uniform), `biome_indices` 64 entries (empty = uniform) and light
//! arrays are raw 2048-byte nibble arrays (low nibble = even index); any other length is treated as
//! absent, exactly like `NibbleArray.of`. Out-of-range palette indices fall back to entry 0.
//!
//! All per-voxel work is integer-only: palette entries are classified once per job (hash lookups per
//! palette entry, never per voxel) and output names are `Arc` clones of the input palette.

pub mod classifier;

use crate::model::{
    BlockIndices, Chunk, Coord, Grid, Name, Section, Surface, SurfaceSection, Underlay,
};
use std::collections::HashMap;
use std::sync::Arc;

#[cfg(test)]
pub const DIM_OVERWORLD: u8 = 0;
pub const DIM_NETHER: u8 = 1;
pub const DIM_END: u8 = 2;

/// Chunks per superchunk side.
pub const SC: i32 = 4;
/// Blocks per superchunk side.
pub const W: i32 = SC * 16;
const G: i32 = W + 2;
const GU: usize = G as usize;
const RING: i32 = SC + 2;
const AIR: u8 = 1;
const OPAQUE: u8 = 2;
const WATER: u8 = 4;
const LAVA: u8 = 8;
const HAS_WATER: u8 = 16;
const DARK_UNDERGROUND_MARGIN: i32 = 2;
const NONE: i32 = i32::MIN;
const NO_FLOOR: i32 = i32::MIN / 4;
const SOLID_GROUND_THICKNESS: i32 = 4;
const SUB_SEA_GROUND_THICKNESS: i32 = 3;
const OPEN_SKY_GAP: i32 = 32;
/// Minimum open air gap under a LOD representative column for a sparse floating underlay record.
const MIN_FLOAT_GAP: i32 = 6;
const SEA_LEVEL: i32 = 62;
const SUB_SEA_LIT_FLOOR: i32 = SEA_LEVEL - 16;
const NIBBLE_BYTES: usize = 2048;
#[cfg(test)]
const BLOCKS: usize = 4096;
const BIOMES: usize = 64;
const AIR_NAME: &str = "minecraft:air";
const DEFAULT_BIOME: &str = "minecraft:plains";

/// Mirror of `ExtractConfig`; [Config::new] yields the Kotlin defaults.
#[derive(Clone, Debug)]
pub struct Config {
    /// 0 overworld, 1 nether, 2 end (vmap header encoding); other values behave like the overworld.
    pub dim: u8,
    pub depth_below_surface: i32,
    pub include_deep_caves: bool,
    pub ceiling_cut_y: i32,
    pub missing_chunk_is_air: bool,
}

impl Config {
    pub fn new(dim: u8) -> Self {
        Config {
            dim,
            depth_below_surface: 28,
            include_deep_caves: false,
            ceiling_cut_y: 120,
            missing_chunk_is_air: true,
        }
    }
    fn default_sky(&self) -> u8 {
        if self.dim == DIM_NETHER { 0 } else { 15 }
    }
}

/// Extracts superchunk `sc` with the default `ExtractConfig` for `dim`. `chunks` is keyed by absolute
/// chunk coordinates and should include the 1-chunk ring around the superchunk.
pub fn extract(sc: Coord, dim: u8, chunks: &HashMap<Coord, Chunk>) -> Surface {
    extract_with(sc, &Config::new(dim), chunks)
}

pub fn extract_with(sc: Coord, config: &Config, chunks: &HashMap<Coord, Chunk>) -> Surface {
    Job::new(sc, config, chunks).run()
}

#[inline]
fn block_index(lx: i32, ly: i32, lz: i32) -> usize {
    ((ly * 16 + lz) * 16 + lx) as usize
}

#[inline]
fn nibble(a: &[u8], i: usize) -> u8 {
    let b = a[i >> 1];
    if i & 1 == 0 { b & 0x0F } else { b >> 4 }
}

fn light_array(a: &Option<Vec<u8>>) -> Option<&[u8]> {
    a.as_deref().filter(|v| v.len() == NIBBLE_BYTES)
}

/// `ChunkSection.biome`: `None` without a biome palette.
fn section_biome(s: &Section, lx: i32, ly: i32, lz: i32) -> Option<&Name> {
    let p = &s.biomes;
    if p.is_empty() {
        return None;
    }
    if s.biome_indices.len() != BIOMES {
        return Some(&p[0]);
    }
    let v = s.biome_indices[(((ly >> 2) * 4 + (lz >> 2)) * 4 + (lx >> 2)) as usize] as usize;
    Some(&p[if v < p.len() { v } else { 0 }])
}

/// Block-carrying section, pre-classified. Absent / empty-palette sections become uniform air.
struct BlockSec<'a> {
    palette: &'a [Name],
    indices: &'a BlockIndices,
    flags: Vec<u8>,
    all_air: bool,
    all_opaque: bool,
}

impl BlockSec<'_> {
    /// Occupied and opaque X masks by local YZ (see SurfaceChunk.fillRows).
    fn rows(&self) -> ([u16; 256], [u16; 256]) {
        if self.all_opaque {
            return ([u16::MAX; 256], [u16::MAX; 256]);
        }
        let mut occupied = [0; 256];
        let mut opaque = [0; 256];
        for row in 0..256 {
            for x in 0..16 {
                let f = self.flags[self.entry(row * 16 + x)];
                occupied[row] |= u16::from(f & AIR == 0) << x;
                opaque[row] |= u16::from(f & OPAQUE != 0) << x;
            }
        }
        (occupied, opaque)
    }

    #[inline]
    fn entry(&self, i: usize) -> usize {
        self.indices.index(i, self.flags.len())
    }
}

/// Read-only view of one input chunk (`ChunkData` + the extractor's `ChunkView`).
struct ChunkView<'a> {
    has_blocks: bool,
    min_y: i32,
    max_y: i32,
    min_block_sec: i32,
    blocks: Vec<BlockSec<'a>>,
    /// Every stored section (blocks, biomes or light only) from `all_min` upward.
    all_min: i32,
    all: Vec<Option<&'a Section>>,
    /// Ascending section Ys whose biome palette is non-empty.
    biome_secs: Vec<i32>,
    /// Highest section carrying a (valid) SkyLight array.
    max_sky_sec: Option<i32>,
    /// Lowest section whose SkyLight array has any non-zero nibble.
    lowest_lit_sec: Option<i32>,
}

impl<'a> ChunkView<'a> {
    fn new(chunk: &'a Chunk, classes: &mut HashMap<Name, u8>) -> Self {
        let all_min = chunk.keys().next().map_or(0, |&y| y as i32);
        let all_max = chunk.keys().next_back().map_or(-1, |&y| y as i32);
        let mut all: Vec<Option<&Section>> = vec![None; (all_max - all_min + 1).max(0) as usize];
        let mut biome_secs = Vec::new();
        let mut max_sky_sec = None;
        let mut lowest_lit_sec = None;
        let mut min_block = None;
        let mut max_block = None;
        for (&sy, s) in chunk {
            let sy = sy as i32;
            all[(sy - all_min) as usize] = Some(s);
            if !s.biomes.is_empty() {
                biome_secs.push(sy);
            }
            if let Some(sky) = light_array(&s.sky) {
                max_sky_sec = Some(sy);
                if lowest_lit_sec.is_none() && sky.iter().any(|&b| b != 0) {
                    lowest_lit_sec = Some(sy);
                }
            }
            if !s.states.is_empty() {
                min_block.get_or_insert(sy);
                max_block = Some(sy);
            }
        }
        let has_blocks = min_block.is_some();
        let min_block_sec = min_block.unwrap_or(0);
        let max_block_sec = max_block.unwrap_or(-1);
        let mut blocks = Vec::new();
        if has_blocks {
            for sy in min_block_sec..=max_block_sec {
                let sec = all[(sy - all_min) as usize].filter(|s| !s.states.is_empty());
                blocks.push(match sec {
                    None => BlockSec {
                        palette: &[],
                        indices: &BlockIndices::Uniform,
                        flags: vec![AIR],
                        all_air: true,
                        all_opaque: false,
                    },
                    Some(s) => {
                        let flags: Vec<u8> =
                            s.states.iter().map(|n| classify(classes, n)).collect();
                        let indices = if s.states.len() > 1 && !s.indices.uniform() {
                            &s.indices
                        } else {
                            &BlockIndices::Uniform
                        };
                        let all_air = indices.uniform() && flags[0] & AIR != 0;
                        BlockSec {
                            palette: &s.states,
                            indices,
                            all_opaque: flags.iter().all(|f| f & OPAQUE != 0),
                            flags,
                            all_air,
                        }
                    }
                });
            }
        }
        ChunkView {
            has_blocks,
            min_y: min_block_sec << 4,
            max_y: ((max_block_sec + 1) << 4) - 1,
            min_block_sec,
            blocks,
            all_min,
            all,
            biome_secs,
            max_sky_sec,
            lowest_lit_sec,
        }
    }

    #[inline]
    fn block_sec(&self, sy: i32) -> &BlockSec<'a> {
        &self.blocks[(sy - self.min_block_sec) as usize]
    }

    #[inline]
    fn section(&self, sy: i32) -> Option<&'a Section> {
        let i = sy - self.all_min;
        if i < 0 {
            None
        } else {
            self.all.get(i as usize).copied().flatten()
        }
    }

    fn section_all_air(&self, sy: i32) -> bool {
        self.block_sec(sy).all_air
    }

    /// `OPAQUE` below the lowest block section (AIR in the End), `AIR` above / without data.
    #[inline]
    fn flags(&self, lx: i32, y: i32, lz: i32, end: bool) -> u8 {
        if !self.has_blocks {
            return AIR;
        }
        if y < self.min_y {
            return if end { AIR } else { OPAQUE };
        }
        if y > self.max_y {
            return AIR;
        }
        let d = self.block_sec(y >> 4);
        d.flags[d.entry(block_index(lx, y & 15, lz))]
    }

    fn state(&self, lx: i32, y: i32, lz: i32, air: &Name) -> Name {
        if !self.has_blocks || y < self.min_y || y > self.max_y {
            return air.clone();
        }
        let d = self.block_sec(y >> 4);
        if d.palette.is_empty() {
            return air.clone();
        }
        d.palette[d.entry(block_index(lx, y & 15, lz))].clone()
    }

    /// `ChunkData.biome`: falls back to the nearest section with biomes (ties -> lower Y).
    fn biome(&self, lx: i32, y: i32, lz: i32) -> Option<&'a Name> {
        let sy = y >> 4;
        if let Some(b) = self
            .section(sy)
            .and_then(|s| section_biome(s, lx, y & 15, lz))
        {
            return Some(b);
        }
        let split = self.biome_secs.partition_point(|&s| s < sy);
        let n = match (
            self.biome_secs[..split].last(),
            self.biome_secs[split..].first(),
        ) {
            (Some(&lo), Some(&hi)) => {
                if sy - lo <= hi - sy {
                    lo
                } else {
                    hi
                }
            }
            (Some(&only), None) | (None, Some(&only)) => only,
            (None, None) => return None,
        };
        let ly = if n < sy { 15 } else { 0 };
        section_biome(self.section(n)?, lx, ly, lz)
    }

    fn recorded_sky(&self, lx: i32, y: i32, lz: i32) -> Option<u8> {
        let a = light_array(&self.section(y >> 4)?.sky)?;
        Some(nibble(a, block_index(lx, y & 15, lz)))
    }

    fn sky_light(&self, lx: i32, y: i32, lz: i32, default_sky: u8, end: bool) -> u8 {
        if let Some(v) = self.recorded_sky(lx, y, lz) {
            return v;
        }
        let Some(hi) = self.max_sky_sec else {
            return default_sky;
        };
        if (y >> 4) <= hi {
            return 0;
        }
        if self.flags(lx, y, lz, end) & OPAQUE != 0 {
            0
        } else {
            default_sky
        }
    }

    fn block_light(&self, lx: i32, y: i32, lz: i32) -> u8 {
        self.section(y >> 4)
            .and_then(|s| light_array(&s.block))
            .map_or(0, |a| nibble(a, block_index(lx, y & 15, lz)))
    }
}

fn classify(classes: &mut HashMap<Name, u8>, state: &Name) -> u8 {
    if let Some(&f) = classes.get(state) {
        return f;
    }
    let id = state.split('[').next().unwrap_or("");
    let f = if classifier::is_air(state) {
        AIR
    } else if classifier::is_opaque_full(state) {
        OPAQUE
    } else if id == "minecraft:water" {
        WATER | HAS_WATER
    } else if id == "minecraft:lava" {
        LAVA
    } else if classifier::has_water(state) {
        HAS_WATER
    } else {
        0
    };
    classes.insert(state.clone(), f);
    f
}

#[inline]
fn visible(neighbour: u8, self_flags: u8) -> bool {
    if neighbour & OPAQUE != 0 {
        return false;
    }
    (self_flags & WATER == 0 || neighbour & HAS_WATER == 0)
        && (self_flags & LAVA == 0 || neighbour & LAVA == 0)
}

#[inline]
fn col(x: i32, z: i32) -> usize {
    ((z + 1) * G + (x + 1)) as usize
}

#[inline]
fn lx_of(c: usize) -> i32 {
    ((c % GU) as i32 + 15) & 15
}

#[inline]
fn lz_of(c: usize) -> i32 {
    ((c / GU) as i32 + 15) & 15
}

struct Job<'a> {
    config: &'a Config,
    end: bool,
    default_sky: u8,
    views: Vec<Option<ChunkView<'a>>>,
    top: Vec<i32>,
    missing: Vec<bool>,
    min_floor: Vec<i32>,
    threshold: Vec<i32>,
    air: Name,
    plains: Name,
}

impl<'a> Job<'a> {
    fn new(sc: Coord, config: &'a Config, chunks: &'a HashMap<Coord, Chunk>) -> Self {
        let mut classes = HashMap::new();
        let cx0 = sc.0 * SC - 1;
        let cz0 = sc.1 * SC - 1;
        let mut views = Vec::with_capacity((RING * RING) as usize);
        for dz in 0..RING {
            for dx in 0..RING {
                views.push(
                    chunks
                        .get(&(cx0 + dx, cz0 + dz))
                        .map(|c| ChunkView::new(c, &mut classes)),
                );
            }
        }
        let n = GU * GU;
        Job {
            config,
            end: config.dim == DIM_END,
            default_sky: config.default_sky(),
            views,
            top: vec![NONE; n],
            missing: vec![false; n],
            min_floor: vec![NO_FLOOR; n],
            threshold: vec![NO_FLOOR; n],
            air: Arc::from(AIR_NAME),
            plains: Arc::from(DEFAULT_BIOME),
        }
    }

    fn run(mut self) -> Surface {
        self.compute_columns();
        let mut sections = Vec::new();
        for lcz in 0..SC {
            for lcx in 0..SC {
                self.emit_chunk(lcx, lcz, &mut sections);
            }
        }
        let lods = [
            self.build_lod(1),
            self.build_lod(2),
            self.build_lod(3),
            self.build_lod(4),
        ];
        Surface { sections, lods }
    }

    // ---- column analysis ----------------------------------------------------------------------

    #[inline]
    fn view(&self, c: usize) -> Option<&ChunkView<'a>> {
        let x = (c % GU) as i32 - 1;
        let z = (c / GU) as i32 - 1;
        self.views[(((z + 16) >> 4) * RING + ((x + 16) >> 4)) as usize].as_ref()
    }

    fn compute_columns(&mut self) {
        let keep_all_exposed =
            self.config.dim == DIM_NETHER || self.end || self.config.include_deep_caves;
        let mut floor = if keep_all_exposed {
            Vec::new()
        } else {
            vec![NO_FLOOR; GU * GU]
        };
        for c in 0..GU * GU {
            let Some(v) = self.view(c) else {
                self.missing[c] = true;
                continue;
            };
            let (lx, lz) = (lx_of(c), lz_of(c));
            let top = self.column_top(v, lx, lz);
            if !keep_all_exposed && top != NONE {
                floor[c] = self.opaque_floor(v, lx, lz, top);
            }
            self.top[c] = top;
        }
        if keep_all_exposed {
            return;
        }
        for z in 0..W {
            for x in 0..W {
                let c = col(x, z);
                let mut mf = floor[c];
                for n in [c - 1, c + 1, c - GU, c + GU] {
                    if !self.missing[n] {
                        mf = mf.min(floor[n]);
                    }
                }
                self.min_floor[c] = mf;
                self.threshold[c] = if mf <= NO_FLOOR {
                    NO_FLOOR
                } else if mf >= SUB_SEA_LIT_FLOOR {
                    mf - self.config.depth_below_surface
                } else {
                    mf - DARK_UNDERGROUND_MARGIN
                };
            }
        }
    }

    fn column_top(&self, v: &ChunkView, lx: i32, lz: i32) -> i32 {
        if !v.has_blocks {
            return NONE;
        }
        let mut y = if self.config.dim == DIM_NETHER {
            (self.config.ceiling_cut_y - 1).min(v.max_y)
        } else {
            v.max_y
        };
        while y >= v.min_y {
            if v.section_all_air(y >> 4) {
                y = ((y >> 4) << 4) - 1;
                continue;
            }
            if v.flags(lx, y, lz, self.end) & AIR == 0 {
                return y;
            }
            y -= 1;
        }
        NONE
    }

    /// Top of the real ground/seabed (see the Kotlin `opaqueFloor` doc for the Plan B rules).
    fn opaque_floor(&self, v: &ChunkView, lx: i32, lz: i32, top: i32) -> i32 {
        let end = self.end;
        let sky = |y: i32| v.recorded_sky(lx, y, lz).unwrap_or(0) > 0;
        let mut y = top;
        while y >= v.min_y {
            while y >= v.min_y {
                if v.section_all_air(y >> 4) {
                    y = ((y >> 4) << 4) - 1;
                    continue;
                }
                if v.flags(lx, y, lz, end) & OPAQUE != 0 {
                    break;
                }
                y -= 1;
            }
            if y < v.min_y {
                return v.min_y - 1;
            }

            let seg_top = y;
            while y >= v.min_y {
                let sec = v.block_sec(y >> 4);
                if sec.all_opaque {
                    y = (y & !15) - 1;
                    continue;
                }
                if sec.flags[sec.entry(block_index(lx, y & 15, lz))] & OPAQUE == 0 {
                    break;
                }
                y -= 1;
            }
            let run = seg_top - y;
            if y < v.min_y {
                return seg_top;
            }
            let min_run = if y < SEA_LEVEL {
                SUB_SEA_GROUND_THICKNESS
            } else {
                SOLID_GROUND_THICKNESS
            };
            if run < min_run {
                continue;
            }

            let gap_top = y;
            let mut gap = 0;
            let mut has_water = false;
            let mut has_sky = false;
            while y >= v.min_y {
                if v.section_all_air(y >> 4) {
                    let next_y = ((y >> 4) << 4) - 1;
                    let lo = (next_y + 1).max(v.min_y);
                    gap += y - lo + 1;
                    if !has_sky && (sky(y) || sky(lo)) {
                        has_sky = true;
                    }
                    y = next_y;
                    continue;
                }
                let f = v.flags(lx, y, lz, end);
                if f & OPAQUE != 0 {
                    break;
                }
                gap += 1;
                if f & WATER != 0 && y <= SEA_LEVEL {
                    has_water = true;
                }
                if !has_sky && sky(y) {
                    has_sky = true;
                }
                y -= 1;
            }
            let open_beneath =
                has_sky || (gap_top >= SEA_LEVEL && (has_water || gap >= OPEN_SKY_GAP));
            if !open_beneath {
                return seg_top;
            }
        }
        v.min_y - 1
    }

    /// Culling view: the per-dimension top cut applies, below-world counts as opaque.
    #[inline]
    fn effective_flags(&self, c: usize, y: i32) -> u8 {
        if self.missing[c] {
            return if self.config.missing_chunk_is_air {
                AIR
            } else {
                OPAQUE
            };
        }
        if y > self.top[c] {
            return AIR;
        }
        match self.view(c) {
            Some(v) => v.flags(lx_of(c), y, lz_of(c), self.end),
            None => AIR,
        }
    }

    // ---- section emission ---------------------------------------------------------------------

    fn emit_chunk(&self, lcx: i32, lcz: i32, out: &mut Vec<SurfaceSection>) {
        let center = (lcz + 1) * RING + (lcx + 1);
        let Some(v) = self.views[center as usize].as_ref() else {
            return;
        };
        let mut y_lo = i32::MAX;
        let mut y_hi = NONE;
        for lz in 0..16 {
            for lx in 0..16 {
                let c = col(lcx * 16 + lx, lcz * 16 + lz);
                if self.top[c] == NONE {
                    continue;
                }
                y_hi = y_hi.max(self.top[c]);
                y_lo = y_lo.min(
                    self.threshold[c]
                        .min(self.min_floor[c] - DARK_UNDERGROUND_MARGIN)
                        .max(v.min_y),
                );
            }
        }
        if y_hi == NONE {
            return;
        }
        let min_sy = y_lo >> 4;
        let sky_min_sy = self.lowest_sky_section(lcx, lcz, min_sy, v.min_y >> 4);
        if sky_min_sy < min_sy {
            y_lo = (sky_min_sy << 4).max(v.min_y);
        }
        for sy in (y_lo >> 4)..=(y_hi >> 4) {
            if v.section_all_air(sy) {
                continue;
            }
            let mut positions = Vec::new();
            let mut lights = Vec::new();
            let mut states = Vec::new();
            let (occupied, opaque) = v.block_sec(sy).rows();
            let last_y = (y_hi - (sy << 4)).min(15);
            // Only a wholly opaque neighbour proves a border face hidden. Treat missing
            // chunks, the world floor and the top (including a Nether cut) as unknown.
            let solid = |idx: i32, y: i32| {
                let neighbour = self.views[idx as usize]
                    .as_ref()
                    .and_then(|v| v.blocks.get((y - v.min_block_sec) as usize));
                if neighbour.is_some_and(|s| s.all_opaque) {
                    u16::MAX
                } else {
                    0
                }
            };
            let west = solid(center - 1, sy) & 1;
            let east = solid(center + 1, sy) & 0x8000;
            let north = solid(center - RING, sy);
            let south = solid(center + RING, sy);
            let below = solid(center, sy - 1);
            let above = if sy < (y_hi >> 4) {
                solid(center, sy + 1)
            } else {
                0
            };
            for ly in 0..=last_y {
                let y = (sy << 4) + ly;
                for lz in 0..16 {
                    // Six opaque neighbours hide any material. Retest ambiguous borders
                    // and fluids exactly, retaining ascending X order for the wire format.
                    let row = (ly * 16 + lz) as usize;
                    let edge = ly == 0 || ly == last_y || lz == 0 || lz == 15;
                    let hidden = ((opaque[row] << 1) | west)
                        & ((opaque[row] >> 1) | east)
                        & (if lz == 0 { north } else { opaque[row - 1] })
                        & (if lz == 15 { south } else { opaque[row + 1] })
                        & (if ly == 0 { below } else { opaque[row - 16] })
                        & (if ly == last_y {
                            above
                        } else {
                            opaque[row + 16]
                        });
                    let mut candidates = occupied[row] & !hidden;
                    while candidates != 0 {
                        let lx = candidates.trailing_zeros() as i32;
                        candidates &= candidates - 1;
                        let c = col(lcx * 16 + lx, lcz * 16 + lz);
                        let f = v.flags(lx, y, lz, self.end);
                        if (edge || lx == 0 || lx == 15 || f & (WATER | LAVA) != 0)
                            && !self.exposed(c, y, f)
                        {
                            continue;
                        }
                        if y < self.min_floor[c] - DARK_UNDERGROUND_MARGIN
                            && !self.has_recorded_light(c, y, f, y >= self.threshold[c])
                        {
                            continue;
                        }
                        positions.push(block_index(lx, ly, lz) as u16);
                        lights.push(self.light(c, y));
                        states.push(v.state(lx, y, lz, &self.air));
                    }
                }
            }
            if !states.is_empty() {
                out.push(SurfaceSection {
                    x: lcx as u8,
                    z: lcz as u8,
                    y: sy as i16,
                    positions,
                    states,
                    lights,
                    biomes: self.biome_grid(v, sy),
                });
            }
        }
    }

    /// 4×4×4 biome grid of one section, index `(y/4 * 4 + z/4) * 4 + x/4`.
    fn biome_grid(&self, v: &ChunkView, sy: i32) -> Vec<Name> {
        let mut out = Vec::with_capacity(BIOMES);
        for cy in 0..4 {
            for cz in 0..4 {
                for cx in 0..4 {
                    out.push(
                        v.biome(cx * 4, (sy << 4) + cy * 4, cz * 4)
                            .unwrap_or(&self.plains)
                            .clone(),
                    );
                }
            }
        }
        out
    }

    /// Opaque cubes hide all faces; water-bearing neighbours hide pure water, not the reverse.
    fn exposed(&self, c: usize, y: i32, s: u8) -> bool {
        visible(self.effective_flags(c, y + 1), s)
            || visible(self.effective_flags(c, y - 1), s)
            || visible(self.effective_flags(c - 1, y), s)
            || visible(self.effective_flags(c + 1, y), s)
            || visible(self.effective_flags(c - GU, y), s)
            || visible(self.effective_flags(c + GU, y), s)
    }

    /// Lowest section Y (clamped to `floor_sy`) with non-zero sky light in this chunk or its 4 neighbours.
    fn lowest_sky_section(&self, lcx: i32, lcz: i32, cur_min_sy: i32, floor_sy: i32) -> i32 {
        let mut best = cur_min_sy;
        let (cx, cz) = (lcx + 1, lcz + 1);
        for idx in [
            cz * RING + cx,
            cz * RING + cx - 1,
            cz * RING + cx + 1,
            (cz - 1) * RING + cx,
            (cz + 1) * RING + cx,
        ] {
            let Some(nb) = self.views[idx as usize].as_ref() else {
                continue;
            };
            if let Some(s) = nb.lowest_lit_sec {
                if s <= best {
                    best = best.min((s - 1).max(floor_sy));
                }
            }
        }
        best
    }

    /// Check the voxel and visible neighbours once for recorded sky or (within the depth window) block light.
    fn has_recorded_light(&self, c: usize, y: i32, s: u8, allow_block: bool) -> bool {
        let lit = |c, y| {
            self.view(c).is_some_and(|v| {
                let (x, z) = (lx_of(c), lz_of(c));
                v.recorded_sky(x, y, z).unwrap_or(0) > 0
                    || (allow_block && v.block_light(x, y, z) > 0)
            })
        };
        let lit_face = |c, y| visible(self.effective_flags(c, y), s) && lit(c, y);
        (s & OPAQUE == 0 && lit(c, y))
            || lit_face(c, y + 1)
            || lit_face(c, y - 1)
            || lit_face(c - 1, y)
            || lit_face(c + 1, y)
            || lit_face(c - GU, y)
            || lit_face(c + GU, y)
    }

    /// Packed `(sky << 4) | block` of the voxel itself.
    fn light(&self, c: usize, y: i32) -> u8 {
        let Some(v) = self.view(c) else { return 0 };
        let (lx, lz) = (lx_of(c), lz_of(c));
        (v.sky_light(lx, y, lz, self.default_sky, self.end) << 4) | v.block_light(lx, y, lz)
    }

    // ---- LOD ----------------------------------------------------------------------------------

    fn build_lod(&self, level: i32) -> Grid {
        let cell = 1 << level;
        let n = W >> level;
        let cells = (n * n) as usize;
        let mut g = Grid {
            heights: vec![0; cells],
            states: Vec::with_capacity(cells),
            biomes: Vec::with_capacity(cells),
            lights: vec![0; cells],
            underlay: Vec::new(),
        };
        for gz in 0..n {
            for gx in 0..n {
                let mut best: Option<usize> = None;
                for dz in 0..cell {
                    for dx in 0..cell {
                        let c = col(gx * cell + dx, gz * cell + dz);
                        if self.top[c] != NONE && best.is_none_or(|b| self.top[c] > self.top[b]) {
                            best = Some(c);
                        }
                    }
                }
                let i = (gz * n + gx) as usize;
                let Some(b) = best else {
                    g.states.push(self.air.clone());
                    g.biomes.push(self.plains.clone());
                    continue;
                };
                let v = self.view(b).expect("column with a top has a view");
                let t = self.top[b];
                let (lx, lz) = (lx_of(b), lz_of(b));
                g.heights[i] = t;
                g.states.push(v.state(lx, t, lz, &self.air));
                g.biomes
                    .push(v.biome(lx, t, lz).unwrap_or(&self.plains).clone());
                g.lights[i] = self.light(b, t);
                if let Some((deck, ground)) = self.float_span(b) {
                    g.underlay.push(Underlay {
                        cell: i as u32,
                        deck_bottom: deck,
                        ground_y: ground,
                        ground_state: v.state(lx, ground, lz, &self.air),
                        ground_biome: v.biome(lx, ground, lz).unwrap_or(&self.plains).clone(),
                        ground_light: self.light(b, ground),
                    });
                }
            }
        }
        g
    }

    /// `(deck_bottom, ground_y)` of a floating column (see the Kotlin `floatDeck` doc), `None` when grounded.
    fn float_span(&self, c: usize) -> Option<(i32, i32)> {
        if self.config.dim == DIM_NETHER || self.config.dim == DIM_END || self.top[c] == NONE {
            return None;
        }
        let v = self.view(c)?;
        let (lx, lz, end) = (lx_of(c), lz_of(c), self.end);
        let air = |y: i32| v.flags(lx, y, lz, end) & AIR != 0;
        let mut deck = None;
        let mut ground = NONE;
        let mut y = self.top[c] - 1;
        while y >= v.min_y {
            if v.block_sec(y >> 4).all_opaque {
                y = (y & !15) - 1;
                continue;
            }
            if !air(y) {
                y -= 1;
                continue;
            }
            let hi = y;
            let mut sky = false;
            while y >= v.min_y && air(y) {
                if !sky && v.recorded_sky(lx, y, lz).unwrap_or(0) > 0 {
                    sky = true;
                }
                y -= 1;
            }
            if y < v.min_y {
                break;
            }
            let gap = hi - y;
            let water = (v.flags(lx, y, lz, end) & WATER != 0) && y <= SEA_LEVEL;
            if gap >= MIN_FLOAT_GAP && (sky || (hi >= SEA_LEVEL && (water || gap >= OPEN_SKY_GAP)))
            {
                deck.get_or_insert(hi + 1);
                ground = y;
                if water || {
                    let target = (y - SOLID_GROUND_THICKNESS + 1).min(SEA_LEVEL);
                    let mut yy = y;
                    while yy >= target && yy >= v.min_y && !air(yy) {
                        yy -= 1;
                    }
                    yy < target || yy < v.min_y
                } {
                    break;
                }
            }
        }
        deck.map(|d| (d, ground))
    }
}

#[cfg(test)]
mod tests;
