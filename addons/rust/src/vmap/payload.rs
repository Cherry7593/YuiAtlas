//! VMAP v1 section / grid payloads, including the optional sparse underlay.

use std::collections::HashSet;

use anyhow::{Context, Result, bail, ensure};

use super::{HEIGHT_MAX, HEIGHT_MIN, MAX_BLOCK, Palette, Rd, put_v};
use crate::model::{Grid, Name, SurfaceSection};

/// Columns frequently repeat the same section-local Arc. Resolve a run once, but
/// still emit each unmodified global ID in first-encounter order.
fn put_names(
    out: &mut Vec<u8>,
    names: &[Name],
    mut id: impl FnMut(&Name) -> Result<u32>,
) -> Result<()> {
    for run in names.chunk_by(std::sync::Arc::ptr_eq) {
        let value = id(&run[0])?;
        if value < 128 {
            out.resize(out.len() + run.len(), value as u8);
        } else {
            for _ in run {
                put_v(out, value)?;
            }
        }
    }
    Ok(())
}

pub(super) fn encode_sections(list: &[SurfaceSection], p: &mut Palette) -> Result<Vec<u8>> {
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
        put_names(&mut out, &s.states, |s| p.state_id(s))?;
        out.extend_from_slice(&s.lights);
        put_names(&mut out, &s.biomes, |b| p.biome_id(b))?;
        ensure!(out.len() <= MAX_BLOCK, "LOD0 payload exceeds 64 MiB");
    }
    Ok(out)
}

pub(super) fn grid_cells(lod: usize) -> usize {
    4096 >> (2 * lod)
}

pub(super) fn encode_grid(lod: usize, g: &Grid, p: &mut Palette) -> Result<Vec<u8>> {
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
    put_names(&mut out, &g.states, |s| p.state_id(s))?;
    put_names(&mut out, &g.biomes, |b| p.biome_id(b))?;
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

/// One decoded LOD0 section with raw palette IDs.
#[derive(Debug, PartialEq)]
pub(super) struct RawSection {
    pub(super) x: u8,
    pub(super) z: u8,
    pub(super) y: i16,
    pub(super) positions: Vec<u16>,
    pub(super) states: Vec<u32>,
    pub(super) lights: Vec<u8>,
    pub(super) biomes: Vec<u32>,
}

pub(super) fn decode_sections(raw: &[u8], states: usize, biomes: usize) -> Result<Vec<RawSection>> {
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
pub(super) type RawUnderlay = (u32, i32, i32, u32, u32, u8);
/// Decoded LOD1..4 grid with raw palette IDs: (heights, states, biomes, lights, underlay).
pub(super) type RawGrid = (Vec<i32>, Vec<u32>, Vec<u32>, Vec<u8>, Vec<RawUnderlay>);

pub(super) fn decode_grid(lod: usize, raw: &[u8], states: usize, biomes: usize) -> Result<RawGrid> {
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
