//! A shard is the atomic publication unit. Within it, read strips with a one-chunk halo,
//! extract in parallel, encode in palette order, and compress in parallel before ordered commit.
use crate::{
    Dimension, Scan,
    anvil::Region,
    model::{Chunk, Coord, Name, Section},
    surface,
    vmap::{self, Palette, Writer},
};
use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs::{self, File},
    io::{BufReader, Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Default, Serialize)]
pub struct Summary {
    pub regions_scanned: usize,
    pub regions_skipped: usize,
    pub regions_removed: usize,
    pub shards_written: usize,
    pub superchunks_written: usize,
}

fn region_dir(s: &Scan) -> Result<PathBuf> {
    let w = &s.world_dir;
    if w.file_name().is_some_and(|n| n == "region") {
        return Ok(w.canonicalize()?);
    }
    let (classic, id) = match s.dimension {
        Dimension::Overworld => ("region", "overworld"),
        Dimension::Nether => ("DIM-1/region", "the_nether"),
        Dimension::End => ("DIM1/region", "the_end"),
    };
    for p in [
        w.join(classic),
        w.join("dimensions/minecraft").join(id).join("region"),
    ] {
        if p.is_dir() {
            return Ok(p.canonicalize()?);
        }
    }
    // A dimension directory can also be passed directly. Never silently scan the
    // overworld as Nether/End when its requested dimension directory is missing.
    if w.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
        n == id
            || matches!(
                (s.dimension, n),
                (Dimension::Nether, "DIM-1") | (Dimension::End, "DIM1")
            )
    }) && w.join("region").is_dir()
    {
        return Ok(w.join("region").canonicalize()?);
    }
    for e in fs::read_dir(w)? {
        if e?
            .file_name()
            .to_str()
            .and_then(|s| file_coords(s, "r.", ".mca"))
            .is_some()
        {
            return Ok(w.canonicalize()?);
        }
    }
    anyhow::bail!(
        "No {id} region directory under {}; for a custom layout pass its .mca directory directly",
        w.display()
    );
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
struct Stamp {
    mca: (u64, u32, u64),
    external_crc: u32,
}
type Catalog = BTreeMap<Coord, Stamp>;
type Dependencies = [Option<Stamp>; 9];
fn file_coords(name: &str, prefix: &str, suffix: &str) -> Option<Coord> {
    let (x, z) = name
        .strip_prefix(prefix)?
        .strip_suffix(suffix)?
        .split_once('.')?;
    let c = (x.parse().ok()?, z.parse().ok()?);
    (name == format!("{prefix}{}.{}{suffix}", c.0, c.1)).then_some(c)
}
fn stat(e: &fs::DirEntry) -> Result<(u64, u32, u64)> {
    let m = e.path().metadata()?;
    ensure!(m.is_file(), "Not a regular file: {}", e.path().display());
    let t = m.modified()?.duration_since(UNIX_EPOCH)?;
    Ok((t.as_secs(), t.subsec_nanos(), m.len()))
}
fn catalog(path: &Path) -> Result<Catalog> {
    let mut regions = Catalog::new();
    let mut external = BTreeMap::new();
    for e in fs::read_dir(path)? {
        let e = e?;
        let name = e.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(c) = file_coords(name, "r.", ".mca") {
            // Even the one-chunk neighbour ring must fit signed chunk coordinates.
            ensure!(
                [c.0, c.1]
                    .into_iter()
                    .all(|v| v > i32::MIN / 32 && v < i32::MAX / 32),
                "Region coordinates out of range: {name}"
            );
            let mca = stat(&e)?;
            regions.insert(
                c,
                Stamp {
                    mca,
                    external_crc: 0,
                },
            );
        } else if let Some(c) = file_coords(name, "c.", ".mcc") {
            external.insert(c, stat(&e)?);
        }
    }
    // External payloads may change without any write to the owning .mca header.
    let mut hashes = BTreeMap::new();
    for ((x, z), (sec, nano, len)) in external {
        let h = hashes
            .entry((x.div_euclid(32), z.div_euclid(32)))
            .or_insert_with(crc32fast::Hasher::new);
        for b in [
            &x.to_le_bytes()[..],
            &z.to_le_bytes(),
            &sec.to_le_bytes(),
            &nano.to_le_bytes(),
            &len.to_le_bytes(),
        ] {
            h.update(b);
        }
    }
    for (key, h) in hashes {
        if let Some(r) = regions.get_mut(&key) {
            r.external_crc = h.finalize();
        }
    }
    Ok(regions)
}
fn nearby((x, z): Coord, i: usize) -> Coord {
    (x + i as i32 % 3 - 1, z + i as i32 / 3 - 1)
}
fn deps(c: Coord, regions: &Catalog) -> Dependencies {
    std::array::from_fn(|i| regions.get(&nearby(c, i)).cloned())
}

#[derive(Serialize, Deserialize)]
struct Checkpoint {
    version: u32,
    source: PathBuf,
    header: Vec<u8>,
    regions: BTreeMap<String, Dependencies>,
}
fn header_bytes(p: &Path) -> Result<Vec<u8>> {
    let mut b = [0; 128];
    File::open(p)?.read_exact(&mut b)?;
    Ok(b.to_vec())
}
fn save_checkpoint(path: &Path, c: &Checkpoint) -> Result<()> {
    let dir = path.parent().unwrap();
    let mut tmp = vmap::temp_in(dir)?;
    serde_json::to_writer(&mut tmp, &c)?;
    tmp.flush()?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    Ok(())
}
// Split the 300 MiB working-set target between decoded chunks, active jobs and headroom
// for the allocator, decode buffers, compact pending payloads and the global palette/index.
const CACHE_BUDGET: usize = 112 << 20;
const JOB_BUDGET: usize = 96 << 20;
const INITIAL_CHUNK_BYTES: usize = 256 << 10;
const DEFAULT_MAX_THREADS: usize = 32;

/// Keep strips rectangular and row-major (ID order). Narrow even a single row on dense saves.
fn strip_shape(threads: usize, chunk_bytes: usize) -> (usize, usize) {
    let tiles = threads.clamp(1, 32);
    let fits = |w, h| (4 * w + 2) * (4 * h + 2) <= CACHE_BUDGET / chunk_bytes.max(1);
    let width = (1..=tiles.min(8)).rev().find(|&w| fits(w, 1)).unwrap_or(1);
    let height = if width < 8 {
        1
    } else {
        (1..=tiles.div_ceil(8))
            .rev()
            .find(|&h| fits(8, h))
            .unwrap_or(1)
    };
    (width, height)
}

/// Longest prefix that fits; a single oversized job must still make progress.
fn job_count<T>(jobs: &[T], weight: impl Fn(&T) -> usize) -> usize {
    let mut used = 0usize;
    jobs.iter()
        .take_while(|j| {
            let next = used.saturating_add(weight(j));
            let fits = used == 0 || next <= JOB_BUDGET;
            used = next;
            fits
        })
        .count()
}

/// Upper bound on extracted positions, lights and Arc<str> vectors before encoding.
/// Air-only sections do not emit. Do not assume a dense Nether resembles a heightmap.
fn surface_weight(&(x, z): &Coord, chunks: &HashMap<Coord, Chunk>) -> usize {
    let sections = (0..16)
        .filter_map(|i| chunks.get(&(x * 4 + i % 4, z * 4 + i / 4)))
        .flat_map(|c| c.values())
        .filter(|s| match s.states.as_slice() {
            [] => false,
            [s] => s.as_ref() != "minecraft:air",
            _ => true,
        })
        .count();
    (256 << 10) + sections * (4096 * (3 + size_of::<Name>()) + 2048)
}

fn flush_tiles(pending: &mut Vec<vmap::Tile<Vec<u8>>>, w: &mut Writer, ts: i64) -> Result<()> {
    let level = w.level();
    let mut rest = pending.as_slice();
    while !rest.is_empty() {
        let (wave, tail) = rest.split_at(job_count(rest, |t| t.compression_weight(level)));
        let frames = wave
            .par_iter()
            .map(|t| t.compress(level))
            .collect::<Result<Vec<_>>>()?;
        for f in frames {
            w.commit(f, ts)?;
        }
        rest = tail;
    }
    pending.clear();
    Ok(())
}

/// Approximate heap footprint of one decoded chunk.
fn chunk_bytes(c: &Chunk) -> usize {
    const NAME: usize = size_of::<Name>() + 32;
    c.values()
        .map(|s| {
            size_of::<Section>()
                + 64
                + s.indices.capacity() * 2
                + s.biome_indices.capacity()
                + (s.states.capacity() + s.biomes.capacity()) * NAME
                + s.sky.as_ref().map_or(0, Vec::capacity)
                + s.block.as_ref().map_or(0, Vec::capacity)
        })
        .sum()
}

fn selected(c: Coord, s: &Scan) -> bool {
    s.min_region.is_none_or(|lo| c.0 >= lo.0 && c.1 >= lo.1)
        && s.max_region.is_none_or(|hi| c.0 <= hi.0 && c.1 <= hi.1)
}

pub fn run(s: Scan) -> Result<Summary> {
    if let (Some(a), Some(b)) = (s.min_region, s.max_region) {
        ensure!(a.0 <= b.0 && a.1 <= b.1, "Invalid region bounds");
    }
    let source = region_dir(&s)?;
    let regions = catalog(&source)?;
    fs::create_dir_all(&s.out_dir)?;
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(s.out_dir.join("scan.lock"))?;
    let mut lock = fd_lock::RwLock::new(lock);
    let _guard = lock
        .try_write()
        .context("Cannot take output writer lock (another scanner may be running)")?;
    let dim = s.dimension as u8;
    let mut shards: BTreeSet<Coord> = regions
        .keys()
        .copied()
        .filter(|&c| selected(c, &s))
        .map(|(x, z)| (x.div_euclid(8), z.div_euclid(8)))
        .collect();
    for e in fs::read_dir(&s.out_dir)? {
        let e = e?;
        if e.file_name().to_str().is_some_and(vmap::abandoned_temp) && e.file_type()?.is_file() {
            fs::remove_file(e.path())?;
            continue;
        }
        if let Some(key) = e.file_name().to_str().and_then(vmap::parse_shard_name) {
            ensure!(
                s.out_dir.join(vmap::PALETTE_FILE).is_file(),
                "Existing shard without palette.vpal"
            );
            shards.insert(key);
        }
    }
    let mut palette = vmap::load_global(&s.out_dir, dim)?;
    let threads = s.threads.map(usize::from).unwrap_or_else(|| {
        std::thread::available_parallelism()
            .map_or(1, usize::from)
            .min(DEFAULT_MAX_THREADS)
    });
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build()?;
    let mut summary = Summary::default();
    for shard in shards {
        let path = s.out_dir.join(vmap::shard_file_name(shard));
        let checkpoint = s.out_dir.join(format!("scan.{}.{}.json", shard.0, shard.1));
        let mut cp = if checkpoint.try_exists()? {
            serde_json::from_reader(BufReader::new(File::open(&checkpoint)?))
                .with_context(|| format!("Invalid {}", checkpoint.display()))?
        } else {
            Checkpoint {
                version: 1,
                source: source.clone(),
                header: Vec::new(),
                regions: BTreeMap::new(),
            }
        };
        ensure!(
            cp.version == 1 && cp.source == source,
            "Checkpoint {} belongs to another source/version; use a new output directory",
            checkpoint.display()
        );
        let exists = path.try_exists()?;
        let current = exists && cp.header == header_bytes(&path)?;
        if !current {
            cp.regions.clear();
            if exists {
                // Stale/missing manifest: retain knowledge of every region the real index
                // represents, even outside this scan's bounds. None never matches a live center.
                for (x, z) in vmap::represented_regions(&path)? {
                    cp.regions.insert(format!("{x},{z}"), Default::default());
                }
            }
        }
        let mut replace = BTreeSet::new();
        for dx in 0..8 {
            for dz in 0..8 {
                let Some(x) = shard.0.checked_mul(8).and_then(|v| v.checked_add(dx)) else {
                    continue;
                };
                let Some(z) = shard.1.checked_mul(8).and_then(|v| v.checked_add(dz)) else {
                    continue;
                };
                let c = (x, z);
                if !selected(c, &s) {
                    continue;
                }
                let key = format!("{x},{z}");
                if regions.contains_key(&c) {
                    let stamp = deps(c, &regions);
                    if s.incremental && current && cp.regions.get(&key) == Some(&stamp) {
                        summary.regions_skipped += 1;
                        continue;
                    }
                    cp.regions.insert(key, stamp);
                } else if cp.regions.remove(&key).is_some() {
                    summary.regions_removed += 1;
                } else {
                    continue;
                }
                replace.insert(c);
            }
        }
        if replace.is_empty() {
            continue;
        }
        let mut writer = Writer::start(&path, dim, s.zstd_level, &palette, &replace)?;
        for &c in &replace {
            if regions.contains_key(&c) {
                summary.superchunks_written += pool
                    .install(|| scan_region(&source, &regions, c, dim, &mut palette, &mut writer))
                    .with_context(|| format!("Scanning r.{}.{}.mca", c.0, c.1))?;
                summary.regions_scanned += 1;
            }
        }
        vmap::save_global(&s.out_dir, dim, &palette, s.zstd_level)?;
        writer.finish(&palette)?;
        cp.header = header_bytes(&path)?;
        save_checkpoint(&checkpoint, &cp)?;
        summary.shards_written += 1;
        if !s.json {
            eprintln!(
                "Committed {} ({} regions scanned, {} skipped)",
                path.display(),
                summary.regions_scanned,
                summary.regions_skipped
            );
        }
    }
    if !s.out_dir.join(vmap::PALETTE_FILE).try_exists()? {
        vmap::save_global(&s.out_dir, dim, &palette, s.zstd_level)?;
    }
    Ok(summary)
}

fn scan_region(
    dir: &Path,
    catalog: &Catalog,
    r: Coord,
    dim: u8,
    p: &mut Palette,
    w: &mut Writer,
) -> Result<usize> {
    let mut inputs = HashMap::new();
    for i in 0..9 {
        let c = nearby(r, i);
        if let Some(stamp) = catalog.get(&c) {
            ensure!(
                stamp.mca.2 == 0 || stamp.mca.2 >= 8192,
                "Truncated Anvil header at r.{}.{}.mca",
                c.0,
                c.1
            );
            let path = dir.join(format!("r.{}.{}.mca", c.0, c.1));
            inputs.insert(c, Region::open(&path, c.0, c.1)?);
        }
    }
    let center = &inputs[&r];
    let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() as i64;
    let threads = rayon::current_num_threads().max(1);
    let level = w.level();
    let mut estimate = None::<usize>;
    let mut count = 0;
    let mut cached = HashMap::<Coord, Chunk>::new();
    let mut z0 = 0;
    while z0 < 8 {
        let (width, rows) = strip_shape(threads, estimate.unwrap_or(INITIAL_CHUNK_BYTES));
        // Probe the first row before expanding a strip to unknown chunk density.
        let rows = if z0 == 0 { 1 } else { rows.min(8 - z0) };
        for start in (0..8).step_by(width) {
            let mut need = BTreeSet::new();
            let mut tiles = vec![];
            for z in z0..z0 + rows {
                for x in start..(start + width).min(8) {
                    let (x, z) = (x as i32, z as i32);
                    if !(0..16)
                        .any(|i| center.present((x * 4 + i % 4) as u8, (z * 4 + i / 4) as u8))
                    {
                        continue;
                    }
                    let sc = (r.0 * 8 + x, r.1 * 8 + z);
                    tiles.push(sc);
                    for dz in -1..=4 {
                        for dx in -1..=4 {
                            need.insert((sc.0 * 4 + dx, sc.1 * 4 + dz));
                        }
                    }
                }
            }
            cached.retain(|c, _| need.remove(c));
            let loaded = need
                .into_par_iter()
                .map(|(x, z)| -> Result<_> {
                    let reg = (x.div_euclid(32), z.div_euclid(32));
                    let chunk = match inputs.get(&reg) {
                        Some(f) => f.chunk(x.rem_euclid(32) as u8, z.rem_euclid(32) as u8)?,
                        None => None,
                    };
                    Ok(chunk.map(|v| ((x, z), v)))
                })
                .collect::<Result<Vec<_>>>()?;
            cached.extend(loaded.into_iter().flatten());
            if !cached.is_empty() {
                // A denser strip shrinks subsequent strips; do not grow on a sparse outlier.
                let total: usize = cached.values().map(chunk_bytes).sum();
                estimate = Some(estimate.unwrap_or(0).max(total / cached.len()));
            }
            tiles.retain(|&(x, z)| {
                (0..16).any(|i| cached.contains_key(&(x * 4 + i % 4, z * 4 + i / 4)))
            });
            let mut pending = Vec::new();
            let mut pending_weight = 0;
            let mut rest = tiles.as_slice();
            while !rest.is_empty() {
                let (group, tail) =
                    rest.split_at(job_count(rest, |sc| surface_weight(sc, &cached)));
                let surfaces: Vec<_> = group
                    .par_iter()
                    .map(|&sc| surface::extract(sc, dim, &cached))
                    .collect();
                // Assign buried and visible IDs exactly as the sequential writer did. Release each
                // Arc-heavy surface as soon as its much smaller raw payload is available.
                for (&sc, surface) in group.iter().zip(surfaces) {
                    for i in 0..16 {
                        if let Some(chunk) = cached.get(&(sc.0 * 4 + i % 4, sc.1 * 4 + i / 4)) {
                            for sec in chunk.values() {
                                for state in &sec.states {
                                    p.add_state(state)?;
                                }
                            }
                        }
                    }
                    let tile = vmap::encode(sc, &surface, p)?;
                    pending_weight += tile.compression_weight(level);
                    pending.push(tile);
                }
                if pending_weight >= JOB_BUDGET || tail.is_empty() {
                    flush_tiles(&mut pending, w, ts)?;
                    pending_weight = 0;
                }
                rest = tail;
            }
            count += tiles.len();
        }
        z0 += rows;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_scale_but_shrink_for_dense_chunks() {
        assert_eq!(strip_shape(1, INITIAL_CHUNK_BYTES), (1, 1));
        assert_eq!(strip_shape(16, INITIAL_CHUNK_BYTES), (8, 2));
        assert_eq!(strip_shape(32, 32 << 10), (8, 4));
        assert!(strip_shape(32, 1 << 20).0 < 8);
    }

    #[test]
    fn compression_waves_are_weighted_not_just_thread_limited() {
        assert_eq!(job_count(&[2 << 20; 32], |w| *w), 32);
        assert_eq!(job_count(&[48 << 20; 32], |w| *w), 2);
        assert_eq!(job_count(&[usize::MAX; 2], |w| *w), 1);
    }

    #[test]
    fn chunk_bytes_counts_dense_sections() {
        let mut c = Chunk::new();
        assert_eq!(chunk_bytes(&c), 0);
        c.insert(
            0,
            Section {
                indices: vec![0; 4096],
                sky: Some(vec![0; 2048]),
                block: Some(vec![0; 2048]),
                ..Default::default()
            },
        );
        assert!(chunk_bytes(&c) >= 4096 * 2 + 4096);
    }
}
