//! A shard is the atomic publication unit. Within it, read ordered tile windows and their halos,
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
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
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
const MIB: usize = 1 << 20;
const INITIAL_CHUNK_BYTES: usize = 256 << 10;
const DEFAULT_MAX_THREADS: usize = 32;

#[derive(Clone, Copy)]
struct Budget {
    cache: usize,
    jobs: usize,
    wide: bool,
}

impl Budget {
    fn new(mib: u32, threads: usize) -> Self {
        // Keep the original 112/96 MiB split at 300. Reserve allocator, decode and
        // compact-tile headroom even when scaling up on large machines.
        let bytes = u64::from(mib) * MIB as u64;
        let bytes_usize = |n| usize::try_from(n).unwrap_or(usize::MAX);
        Self {
            cache: bytes_usize(bytes * 112 / 300),
            jobs: bytes_usize(bytes * 96 / 300 + (bytes.saturating_sub(300 << 20) * 8 / 100)),
            wide: mib >= 600 && threads > 8,
        }
    }
}

/// Longest prefix that fits; a single oversized job must still make progress.
fn job_count<T>(jobs: &[T], budget: usize, weight: impl Fn(&T) -> usize) -> usize {
    let mut used = 0usize;
    jobs.iter()
        .take_while(|j| {
            let weight = weight(j);
            let fits = used == 0 || weight <= budget.saturating_sub(used);
            used = used.saturating_add(weight);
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

fn flush_tiles(
    pending: &mut Vec<vmap::Tile<Vec<u8>>>,
    w: &mut Writer,
    ts: i64,
    budget: usize,
) -> Result<()> {
    let level = w.level();
    let mut rest = pending.as_slice();
    while !rest.is_empty() {
        let (wave, tail) = rest.split_at(job_count(rest, budget, |t| t.compression_weight(level)));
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
    let budget = Budget::new(s.mem_budget_mb, threads);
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
        let live: Vec<_> = replace
            .iter()
            .copied()
            .filter(|c| regions.contains_key(c))
            .collect();
        // Small machines keep only one region's file handles and halo in play.
        for batch in live.chunks(if budget.wide { 64 } else { 1 }) {
            summary.superchunks_written += pool.install(|| {
                scan_batch(
                    &source,
                    &regions,
                    batch,
                    dim,
                    budget,
                    &mut palette,
                    &mut writer,
                )
            })?;
        }
        summary.regions_scanned += live.len();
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

type Inputs = HashMap<Coord, Region>;

fn plan_batch(dir: &Path, catalog: &Catalog, regions: &[Coord]) -> Result<(Inputs, Vec<Coord>)> {
    // Only headers and tile coordinates are planned up front, never a shard of Chunks.
    let mut inputs = HashMap::new();
    let mut tiles = Vec::new();
    for &r in regions {
        for i in 0..9 {
            let c = nearby(r, i);
            let Some(stamp) = catalog.get(&c) else {
                continue;
            };
            if let std::collections::hash_map::Entry::Vacant(e) = inputs.entry(c) {
                ensure!(
                    stamp.mca.2 == 0 || stamp.mca.2 >= 8192,
                    "Truncated Anvil header at r.{}.{}.mca",
                    c.0,
                    c.1
                );
                let path = dir.join(format!("r.{}.{}.mca", c.0, c.1));
                e.insert(Region::open(&path, c.0, c.1)?);
            }
        }
        let center = &inputs[&r];
        for z in 0..8 {
            for x in 0..8 {
                if (0..16).any(|i| center.present((x * 4 + i % 4) as u8, (z * 4 + i / 4) as u8)) {
                    tiles.push((r.0 * 8 + x, r.1 * 8 + z));
                }
            }
        }
    }
    Ok((inputs, tiles))
}

// Count allocated slots only, and charge a halo shared by multiple tiles only once.
fn next_window(
    todo: &[Coord],
    inputs: &Inputs,
    max_tiles: usize,
    chunk_limit: usize,
) -> (usize, HashSet<Coord>) {
    let mut need = HashSet::new();
    let mut n = 0;
    for &(x, z) in todo.iter().take(max_tiles) {
        let missing: Vec<_> = (0..36)
            .map(|i| (x * 4 + i % 6 - 1, z * 4 + i / 6 - 1))
            .filter(|&(cx, cz)| {
                !need.contains(&(cx, cz))
                    && inputs
                        .get(&(cx.div_euclid(32), cz.div_euclid(32)))
                        .is_some_and(|r| {
                            r.present(cx.rem_euclid(32) as u8, cz.rem_euclid(32) as u8)
                        })
            })
            .collect();
        if n > 0 && need.len() + missing.len() > chunk_limit {
            break;
        }
        need.extend(missing);
        n += 1;
    }
    (n, need)
}

fn scan_batch(
    dir: &Path,
    catalog: &Catalog,
    regions: &[Coord],
    dim: u8,
    budget: Budget,
    p: &mut Palette,
    w: &mut Writer,
) -> Result<usize> {
    let (inputs, tiles) = plan_batch(dir, catalog, regions)?;
    let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() as i64;
    let threads = rayon::current_num_threads();
    let level = w.level();
    let mut cached = HashMap::<Coord, Chunk>::new();
    let mut estimate = None::<usize>;
    let max_tiles = if budget.wide {
        threads
    } else {
        threads.min(32)
    };
    let mut pending = Vec::new();
    let mut pending_weight = 0usize;
    let mut count = 0;
    let mut todo = tiles.as_slice();
    while !todo.is_empty() {
        // Probe a small first window before growing on measured chunk density.
        let cap = if estimate.is_none() {
            max_tiles.min(8)
        } else {
            max_tiles
        };
        let (n, mut need) = next_window(
            todo,
            &inputs,
            cap,
            budget.cache / estimate.unwrap_or(INITIAL_CHUNK_BYTES).max(1),
        );
        let (window, tail) = todo.split_at(n);
        todo = tail;
        cached.retain(|c, _| need.remove(c));
        let loaded = need
            .into_par_iter()
            .map(|(cx, cz)| -> Result<_> {
                let r = &inputs[&(cx.div_euclid(32), cz.div_euclid(32))];
                Ok(r.chunk(cx.rem_euclid(32) as u8, cz.rem_euclid(32) as u8)?
                    .map(|c| ((cx, cz), c)))
            })
            .collect::<Result<Vec<_>>>()?;
        cached.extend(loaded.into_iter().flatten());
        if !cached.is_empty() {
            let average = cached.values().map(chunk_bytes).sum::<usize>() / cached.len();
            estimate = Some(estimate.unwrap_or(0).max(average));
        }
        let active: Vec<_> = window
            .iter()
            .copied()
            .filter(|&(x, z)| (0..16).any(|i| cached.contains_key(&(x * 4 + i % 4, z * 4 + i / 4))))
            .collect();
        count += active.len();
        let mut rest = active.as_slice();
        while !rest.is_empty() {
            let (group, tail) = rest.split_at(job_count(rest, budget.jobs, |sc| {
                surface_weight(sc, &cached)
            }));
            let surfaces: Vec<_> = group
                .par_iter()
                .map(|&sc| surface::extract(sc, dim, &cached))
                .collect();
            // Indexed collect + serial ID assignment preserves region, (z,x), slot,
            // section and palette order even when the workers finish out of order.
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
                pending_weight = pending_weight.saturating_add(tile.compression_weight(level));
                pending.push(tile);
            }
            // No surfaces remain live during compression. On a large host compact tiles
            // can cross extraction-window and region boundaries to fill the next wave.
            if pending_weight >= budget.jobs
                || pending.len() >= threads
                || (!budget.wide && tail.is_empty())
            {
                flush_tiles(&mut pending, w, ts, budget.jobs)?;
                pending_weight = 0;
            }
            rest = tail;
        }
    }
    flush_tiles(&mut pending, w, ts, budget.jobs)?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compression_waves_scale_with_budget() {
        let small = Budget::new(300, 16);
        let large = Budget::new(4096, 64);
        assert_eq!((small.cache, small.jobs), (112 * MIB, 96 * MIB));
        assert!(!small.wide && large.wide);
        let weights = [16 * MIB; 64];
        assert_eq!(job_count(&weights, small.jobs, |w| *w), 6);
        assert_eq!(job_count(&weights, large.jobs, |w| *w), 64);
        assert_eq!(job_count(&[usize::MAX; 2], small.jobs, |w| *w), 1);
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
