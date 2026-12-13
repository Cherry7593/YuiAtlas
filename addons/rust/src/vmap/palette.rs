//! VMAP's two append-only name tables. Only insertion order determines wire IDs.

use std::collections::{HashMap, hash_map::Entry};

use anyhow::{Context, Result, bail, ensure};

use super::{MAX_BLOCK, Rd, put_v};
use crate::model::Name;

const MAX_TABLE: usize = 1_000_000;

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

fn varint_len(n: usize) -> usize {
    ((usize::BITS - n.leading_zeros()).div_ceil(7) as usize).max(1)
}

#[derive(Default, Clone, Debug, PartialEq)]
struct Table {
    /// Bytes occupied by length-prefixed names (not the table count).
    wire_bytes: usize,
    names: Vec<Name>,
    ids: HashMap<Name, u32>,
}

impl Table {
    fn id(&mut self, s: &Name, states: bool) -> Result<u32> {
        match self.ids.get(s) {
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
        let Entry::Vacant(entry) = self.ids.entry(s.clone()) else {
            bail!("Duplicate palette entry: {s:?}");
        };
        let new_size = self.wire_bytes + varint_len(s.len()) + s.len();
        ensure!(new_size < MAX_BLOCK, "Palette table exceeds 64 MiB");
        self.wire_bytes = new_size;
        let i = self.names.len() as u32;
        entry.insert(i);
        self.names.push(s);
        Ok(i)
    }
    fn encoded_len(&self) -> usize {
        varint_len(self.names.len()) + self.wire_bytes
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
            t.push(Name::from(s), states)?;
        }
        Ok(t)
    }
}

/// Append-only global palette: BlockState and Biome tables; IDs are zero-based insertion order.
#[derive(Default, Clone, Debug, PartialEq)]
pub struct Palette {
    states: Table,
    biomes: Table,
}

impl Palette {
    /// Adds a (validated) block state if missing; existing IDs never change.
    pub fn add_state(&mut self, s: &str) -> Result<()> {
        if !self.states.ids.contains_key(s) {
            self.states.push(Name::from(s), true)?;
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
    pub(super) fn is_prefix_of(&self, other: &Palette) -> bool {
        other.states.names.starts_with(&self.states.names)
            && other.biomes.names.starts_with(&self.biomes.names)
    }
    pub(super) fn encode(&self) -> Result<Vec<u8>> {
        let size = self.states.encoded_len() + self.biomes.encoded_len();
        ensure!(size <= MAX_BLOCK, "Palette exceeds 64 MiB");
        let mut out = Vec::with_capacity(size);
        self.states.write(&mut out)?;
        self.biomes.write(&mut out)?;
        debug_assert_eq!(out.len(), size);
        Ok(out)
    }
    pub(super) fn decode(raw: &[u8]) -> Result<Palette> {
        let mut r = Rd::new(raw);
        let p = Palette {
            states: Table::read(&mut r, true)?,
            biomes: Table::read(&mut r, false)?,
        };
        r.end()?;
        Ok(p)
    }
}
