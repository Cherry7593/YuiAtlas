use std::{collections::BTreeMap, sync::Arc};

pub type Name = Arc<str>;
pub type Coord = (i32, i32);
#[derive(Debug, Default)]
pub struct Section {
    pub states: Vec<Name>,
    pub indices: Vec<u16>, // empty means uniform, otherwise 4096 in YZX order
    pub biomes: Vec<Name>,
    pub biome_indices: Vec<u8>, // empty means uniform, otherwise 64 in YZX order
    pub sky: Option<Vec<u8>>,
    pub block: Option<Vec<u8>>,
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
