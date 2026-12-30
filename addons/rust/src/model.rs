use std::{collections::BTreeMap, sync::Arc};

pub type Name = Arc<str>;
pub type Coord = (i32, i32);

const BLOCKS: usize = 4096;

/// The common four-bit Anvil layout needs one word per X row, not 4096 u16s.
/// Nonstandard widths and spanning layouts keep the general decoder.
#[derive(Debug, Default)]
pub enum BlockIndices {
    #[default]
    Uniform,
    Nibbles(Box<[u64; BLOCKS / 16]>),
    Expanded(Vec<u16>),
}

impl BlockIndices {
    pub fn heap_bytes(&self) -> usize {
        match self {
            Self::Uniform => 0,
            Self::Nibbles(words) => size_of_val(words.as_ref()),
            Self::Expanded(values) => values.capacity() * size_of::<u16>(),
        }
    }

    pub fn uniform(&self) -> bool {
        match self {
            Self::Uniform => true,
            Self::Nibbles(_) => false,
            Self::Expanded(values) => values.len() != BLOCKS,
        }
    }

    #[inline]
    pub fn index(&self, i: usize, palette: usize) -> usize {
        let v = match self {
            Self::Uniform => return 0,
            Self::Nibbles(words) => ((words[i >> 4] >> (4 * (i & 15))) & 15) as usize,
            Self::Expanded(values) => values[i] as usize,
        };
        if v < palette { v } else { 0 }
    }
}

#[derive(Debug, Default)]
pub struct Section {
    pub states: Vec<Name>,
    pub indices: BlockIndices,
    pub biomes: Vec<Name>,
    pub biome_indices: Vec<u8>, // empty means uniform, otherwise 64 in YZX order
    pub sky: Option<Vec<u8>>,
    pub block: Option<Vec<u8>>,
}
#[cfg(test)]
impl Section {
    pub fn decoded_indices(&self) -> Vec<u16> {
        if self.indices.uniform() {
            return Vec::new();
        }
        (0..BLOCKS)
            .map(|i| self.indices.index(i, self.states.len()) as u16)
            .collect()
    }
}

pub type Chunk = BTreeMap<i16, Section>;
pub struct SurfaceSection {
    pub x: u8,
    pub z: u8,
    pub y: i16,
    pub positions: Vec<u16>,
    pub states: Vec<Name>,
    pub lights: Vec<u8>,
    pub biomes: Vec<Name>,
}
/// Floating record of one LOD1..4 cell (VMAP sparse underlay trailer, `docs/vmap-spec-v1.md`).
#[derive(Clone, Debug, PartialEq)]
pub struct Underlay {
    pub cell: u32,
    /// Lowest block Y of the floating deck; its top stays `heights[cell]`.
    pub deck_bottom: i32,
    /// Real ground / sea surface block Y beneath the deck.
    pub ground_y: i32,
    pub ground_state: Name,
    pub ground_biome: Name,
    /// Packed `(sky << 4) | block` of the ground block.
    pub ground_light: u8,
}
#[derive(Default)]
pub struct Grid {
    pub heights: Vec<i32>,
    pub states: Vec<Name>,
    pub biomes: Vec<Name>,
    pub lights: Vec<u8>,
    /// Strictly ascending `cell`; empty for grounded terrain, the Nether and the End.
    pub underlay: Vec<Underlay>,
}
pub struct Surface {
    pub sections: Vec<SurfaceSection>,
    pub lods: [Grid; 4],
}
