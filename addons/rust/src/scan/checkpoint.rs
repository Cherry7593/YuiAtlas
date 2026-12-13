//! Incremental scan state. Trust dependency stamps only for the exact published shard header.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{BufReader, Read, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};

use super::{Catalog, Dependencies, REGIONS_PER_SHARD, Summary, deps, selected};
use crate::{Scan, model::Coord, vmap};

#[derive(Serialize, Deserialize)]
pub(super) struct Checkpoint {
    version: u32,
    source: PathBuf,
    header: Vec<u8>,
    regions: BTreeMap<String, Dependencies>,
}

fn header_bytes(path: &Path) -> Result<Vec<u8>> {
    let mut bytes = vec![0; 128];
    File::open(path)?.read_exact(&mut bytes)?;
    Ok(bytes)
}

impl Checkpoint {
    pub(super) fn load(path: &Path, source: &Path, shard: &Path) -> Result<Self> {
        let mut cp: Self = if path.try_exists()? {
            serde_json::from_reader(BufReader::new(File::open(path)?))
                .with_context(|| format!("Invalid {}", path.display()))?
        } else {
            Self {
                version: 1,
                source: source.to_owned(),
                header: Vec::new(),
                regions: BTreeMap::new(),
            }
        };
        ensure!(
            cp.version == 1 && cp.source == source,
            "Checkpoint {} belongs to another source/version; use a new output directory",
            path.display()
        );
        if !shard.try_exists()? {
            cp.regions.clear();
        } else if cp.header != header_bytes(shard)? {
            // A crash after shard publication can leave a stale manifest. Recover even
            // out-of-bounds regions for later deletion. No live center matches all None.
            cp.regions.clear();
            for (x, z) in vmap::represented_regions(shard)? {
                cp.regions.insert(format!("{x},{z}"), Default::default());
            }
        }
        Ok(cp)
    }

    /// Stage changes in memory only. The writer replaces both changed and removed regions.
    pub(super) fn replacements(
        &mut self,
        shard: Coord,
        regions: &Catalog,
        scan: &Scan,
        summary: &mut Summary,
    ) -> BTreeSet<Coord> {
        let mut replace = BTreeSet::new();
        let axis = |s: i32| {
            (0..REGIONS_PER_SHARD)
                .filter_map(move |i| s.checked_mul(REGIONS_PER_SHARD)?.checked_add(i))
        };
        for x in axis(shard.0) {
            for z in axis(shard.1) {
                let c = (x, z);
                if !selected(c, scan) {
                    continue;
                }
                let key = format!("{x},{z}");
                if regions.contains_key(&c) {
                    let stamp = deps(c, regions);
                    if scan.incremental && self.regions.get(&key) == Some(&stamp) {
                        summary.regions_skipped += 1;
                        continue;
                    }
                    self.regions.insert(key, stamp);
                } else if self.regions.remove(&key).is_some() {
                    summary.regions_removed += 1;
                } else {
                    continue;
                }
                replace.insert(c);
            }
        }
        replace
    }

    /// Call only after publishing the corresponding shard.
    pub(super) fn save(mut self, path: &Path, shard: &Path) -> Result<()> {
        self.header = header_bytes(shard)?;
        let dir = path.parent().unwrap();
        let mut tmp = vmap::temp_in(dir)?;
        serde_json::to_writer(&mut tmp, &self)?;
        tmp.flush()?;
        tmp.as_file().sync_all()?;
        tmp.persist(path)?;
        #[cfg(unix)]
        File::open(dir)?.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Dimension, surface,
        vmap::{Palette, Writer},
    };
    use std::collections::HashMap;

    #[test]
    fn stale_checkpoint_recovers_out_of_bounds_regions_and_invalidates_skips() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let shard = (-1, 0);
        let path = dir.join(vmap::shard_file_name(shard));
        let manifest = dir.join("scan.-1.0.json");
        let mut scan = Scan {
            world_dir: dir.to_owned(),
            out_dir: dir.to_owned(),
            dimension: Dimension::Overworld,
            threads: None,
            mem_budget_mb: 300,
            zstd_level: 3,
            incremental: true,
            min_region: Some((-1, 0)),
            max_region: Some((-1, 0)),
            json: false,
        };
        let mut palette = Palette::default();
        let mut writer = Writer::start(&path, 0, 3, &palette, &BTreeSet::new()).unwrap();
        let center = (-1, 0);
        let surface = surface::extract(center, 0, &HashMap::new());
        writer.put(center, &surface, &mut palette, 1).unwrap();
        writer.finish(&palette).unwrap();
        let mut regions = Catalog::from([(center, Default::default())]);
        let mut summary = Summary::default();
        let mut cp = Checkpoint::load(&manifest, dir, &path).unwrap();
        assert_eq!(
            cp.replacements(shard, &regions, &scan, &mut summary),
            BTreeSet::from([center])
        );
        cp.save(&manifest, &path).unwrap();

        let mut cp = Checkpoint::load(&manifest, dir, &path).unwrap();
        assert!(
            cp.replacements(shard, &regions, &scan, &mut summary)
                .is_empty()
        );
        assert_eq!(summary.regions_skipped, 1);
        // Halo changes across a shard boundary invalidate the center even outside scan bounds.
        regions.insert((0, 0), Default::default());
        assert_eq!(
            cp.replacements(shard, &regions, &scan, &mut summary),
            BTreeSet::from([center])
        );
        regions.remove(&(0, 0));

        // The new shard now includes region -8, but the process stops before writing its manifest.
        let mut writer = Writer::start(&path, 0, 3, &palette, &BTreeSet::new()).unwrap();
        writer.put((-64, 0), &surface, &mut palette, 2).unwrap();
        writer.finish(&palette).unwrap();
        let mut cp = Checkpoint::load(&manifest, dir, &path).unwrap();
        assert_eq!(
            cp.replacements(shard, &regions, &scan, &mut summary),
            BTreeSet::from([center])
        );
        assert_eq!(summary.regions_removed, 0);
        cp.save(&manifest, &path).unwrap();
        scan.min_region = None;
        let mut cp = Checkpoint::load(&manifest, dir, &path).unwrap();
        assert_eq!(
            cp.replacements(shard, &regions, &scan, &mut summary),
            BTreeSet::from([(-8, 0)])
        );
        assert_eq!(summary.regions_removed, 1);
        assert_eq!(summary.regions_skipped, 2);
    }
}
