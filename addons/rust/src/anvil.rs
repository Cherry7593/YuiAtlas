//! Anvil `.mca` region reader, behaviour-compatible with `core/nbt/RegionReader.kt`.
//!
//! * The 1024-entry location table is read once in [`Region::open`] and cached; chunk reads use
//!   positional I/O (`pread`) on a shared handle, so one `Region` can serve many threads (`Region: Sync`).
//! * Compression ids 1 (GZip), 2 (Zlib), 3 (none), 4 (LZ4 block stream) plus the external
//!   `c.<x>.<z>.mcc` flag (0x80). Only map fields are kept while decompressing (see [`prune`]): they are
//!   bounded by [`codec::MAX_DECOMPRESSED`], the whole stream by [`codec::MAX_STREAMED`].
//! * `chunk()` returns `Ok(None)` for absent entries and proto-chunks whose `Status` is not full, and an
//!   error for every corrupt entry (bad sectors, truncated payload, bad stream, bad NBT, bad sections).

mod codec;
mod nbt;
mod parse;
mod prune;
#[cfg(test)]
mod testutil;

use std::{
    fs::File,
    io::{BufRead, BufReader, Cursor, Read},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};

use crate::model::Chunk;

pub const SECTOR: u64 = 4096;
pub const HEADER_BYTES: u64 = 8192;
const EXTERNAL_FLAG: u8 = 0x80;

pub struct Region {
    path: PathBuf,
    file: File,
    rx: i32,
    rz: i32,
    /// Big-endian location entries (`offset << 8 | sectors`); all zero for files shorter than the header.
    locations: Box<[u32; 1024]>,
    /// File length at open time (sector bounds are validated against it).
    len: u64,
}

impl Region {
    /// Opens `path` as region (`rx`, `rz`) — the coordinates name external `.mcc` files. A file shorter
    /// than the 8 KiB header is treated as containing no chunks (like the Kotlin reader).
    pub fn open(path: &Path, rx: i32, rz: i32) -> Result<Region> {
        let file = File::open(path).with_context(|| format!("open region {}", path.display()))?;
        let len = file
            .metadata()
            .with_context(|| format!("stat region {}", path.display()))?
            .len();
        let mut locations = Box::new([0u32; 1024]);
        if len >= HEADER_BYTES {
            let mut head = vec![0u8; SECTOR as usize];
            read_exact_at(&file, &mut head, 0)
                .with_context(|| format!("read header of {}", path.display()))?;
            for (slot, b) in locations.iter_mut().zip(head.chunks_exact(4)) {
                *slot = u32::from_be_bytes([b[0], b[1], b[2], b[3]]);
            }
        }
        Ok(Region {
            path: path.to_path_buf(),
            file,
            rx,
            rz,
            locations,
            len,
        })
    }

    /// True when the header has a non-zero location for region-local (`lx`, `lz`) in `0..32`.
    pub fn present(&self, lx: u8, lz: u8) -> bool {
        lx < 32 && lz < 32 && self.locations[index(lx, lz)] != 0
    }

    /// Decodes one chunk. `Ok(None)`: absent or incomplete (non-full `Status`). `Err`: corrupt entry.
    pub fn chunk(&self, lx: u8, lz: u8) -> Result<Option<Chunk>> {
        ensure!(
            lx < 32 && lz < 32,
            "local chunk coordinates must be 0..31, got ({lx},{lz})"
        );
        let ctx = || format!("chunk ({lx},{lz}) of {}", self.path.display());
        let Some(raw) = self.read_entry(lx, lz).with_context(ctx)? else {
            return Ok(None);
        };
        parse::parse_chunk(&raw).with_context(ctx)
    }

    /// Decompressed chunk NBT reduced to its map fields, or `None` when the slot is empty.
    fn read_entry(&self, lx: u8, lz: u8) -> Result<Option<Vec<u8>>> {
        let loc = self.locations[index(lx, lz)];
        if loc == 0 {
            return Ok(None);
        }
        let (offset, count) = ((loc >> 8) as u64, (loc & 0xFF) as u64);
        let file_sectors = self.len.div_ceil(SECTOR);
        if offset < 2 {
            bail!("sector offset {offset} overlaps header");
        }
        if count == 0 {
            bail!("zero sector count");
        }
        if offset + count > file_sectors {
            bail!("sectors {offset}+{count} beyond file end ({file_sectors})");
        }
        let base = offset * SECTOR;
        let mut head = [0u8; 5];
        read_exact_at(&self.file, &mut head, base).context("unexpected end of region file")?;
        let length = i32::from_be_bytes([head[0], head[1], head[2], head[3]]);
        let compression = head[4];
        if length <= 0 {
            bail!("invalid chunk length {length}");
        }
        let codec = compression & !EXTERNAL_FLAG;
        let limits = prune::Limits {
            retained: codec::MAX_DECOMPRESSED,
            streamed: codec::MAX_STREAMED,
        };
        let payload: Box<dyn BufRead> = if compression & EXTERNAL_FLAG != 0 {
            let (x, z) = (
                self.rx.wrapping_mul(32).wrapping_add(lx as i32),
                self.rz.wrapping_mul(32).wrapping_add(lz as i32),
            );
            let mcc = self.path.with_file_name(format!("c.{x}.{z}.mcc"));
            let file_name = mcc
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let meta = std::fs::metadata(&mcc).ok().filter(|m| m.is_file());
            let Some(meta) = meta else {
                bail!("missing external chunk file {file_name}")
            };
            if meta.len() > limits.streamed {
                bail!("external chunk too large ({})", meta.len());
            }
            // Streamed, not loaded: an incompressible or uncompressed .mcc is as large as its content.
            let file = File::open(&mcc)
                .with_context(|| format!("read external chunk file {file_name}"))?;
            Box::new(BufReader::with_capacity(
                64 * 1024,
                file.take(limits.streamed),
            ))
        } else {
            let body = (length - 1) as u64;
            if body > count * SECTOR - 5 {
                bail!("chunk length {length} exceeds {count} allocated sectors");
            }
            let mut data = vec![0u8; body as usize];
            read_exact_at(&self.file, &mut data, base + 5)
                .context("unexpected end of region file")?;
            Box::new(Cursor::new(data))
        };
        prune::map_fields(codec::open(codec, payload)?, limits).map(Some)
    }
}

fn index(lx: u8, lz: u8) -> usize {
    lx as usize + lz as usize * 32
}

#[cfg(unix)]
fn read_exact_at(f: &File, buf: &mut [u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(f, buf, offset)
}

#[cfg(windows)]
fn read_exact_at(f: &File, buf: &mut [u8], offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut done = 0;
    while done < buf.len() {
        match f.seek_read(&mut buf[done..], offset + done as u64) {
            Ok(0) => return Err(std::io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => done += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::codec::tests::{JAVA_GZIP, JAVA_LZ4, JAVA_ZLIB};
    use super::codec::{CUSTOM, GZIP, LZ4, NONE, ZLIB};
    use super::nbt::{COMPOUND, STRING};
    use super::testutil::{Entry, T, chunk, compress, encode, hex, pack, write_region};
    use super::*;
    use crate::model::Section;

    fn stone_chunk(tag: &str) -> Vec<u8> {
        encode(&T::comp(vec![
            ("DataVersion", T::Int(4440)),
            ("Status", T::str("minecraft:full")),
            (
                "sections",
                T::List(
                    COMPOUND,
                    vec![T::comp(vec![
                        ("Y", T::Byte(-4)),
                        (
                            "block_states",
                            T::comp(vec![("palette", T::List(STRING, vec![T::str(tag)]))]),
                        ),
                    ])],
                ),
            ),
        ]))
    }

    fn top_state(c: &Chunk) -> &str {
        &c[&-4].states[0]
    }

    fn java_section_check(s: &Section) {
        assert_eq!(
            s.states.iter().map(|n| &**n).collect::<Vec<_>>(),
            ["minecraft:stone", "minecraft:oak_log[axis=y]"]
        );
        let indices = s.decoded_indices();
        assert_eq!(indices.len(), 4096);
        assert!(
            indices
                .iter()
                .enumerate()
                .all(|(i, &v)| v as usize == i % 2)
        );
        assert_eq!(&*s.biomes[0], "minecraft:plains");
        assert!(s.biome_indices.is_empty() && s.sky.is_none() && s.block.is_none());
    }

    #[test]
    fn region_is_sync_and_send() {
        fn check<T: Sync + Send>() {}
        check::<Region>();
    }

    #[test]
    fn reads_every_codec_and_external_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_region(
            dir.path(),
            -1,
            2,
            vec![
                ((0, 0), chunk(GZIP, &stone_chunk("gzip"))),
                ((1, 0), chunk(ZLIB, &stone_chunk("zlib"))),
                ((2, 0), chunk(NONE, &stone_chunk("none"))),
                ((3, 0), chunk(LZ4, &stone_chunk("lz4"))),
                (
                    (31, 31),
                    Entry::Chunk {
                        payload: compress(ZLIB, &stone_chunk("external")),
                        codec: ZLIB,
                        external: true,
                    },
                ),
                (
                    (4, 0),
                    Entry::Chunk {
                        payload: hex(JAVA_LZ4),
                        codec: LZ4,
                        external: false,
                    },
                ),
                (
                    (5, 0),
                    Entry::Chunk {
                        payload: hex(JAVA_GZIP),
                        codec: GZIP,
                        external: false,
                    },
                ),
                (
                    (6, 0),
                    Entry::Chunk {
                        payload: hex(JAVA_ZLIB),
                        codec: ZLIB,
                        external: true,
                    },
                ),
            ],
        );
        assert!(
            dir.path().join("c.-1.95.mcc").is_file(),
            "absolute external naming"
        );
        assert!(dir.path().join("c.-26.64.mcc").is_file());
        let r = Region::open(&path, -1, 2).unwrap();
        for (lx, tag) in [(0, "gzip"), (1, "zlib"), (2, "none"), (3, "lz4")] {
            assert!(r.present(lx, 0));
            assert_eq!(
                top_state(&r.chunk(lx, 0).unwrap().unwrap()),
                format!("minecraft:{tag}")
            );
        }
        assert_eq!(
            top_state(&r.chunk(31, 31).unwrap().unwrap()),
            "minecraft:external"
        );
        for lx in 4..=6 {
            java_section_check(&r.chunk(lx, 0).unwrap().unwrap()[&-1]);
        }
        assert!(!r.present(7, 0));
        assert!(r.chunk(7, 0).unwrap().is_none());
        assert!(!r.present(32, 0) && !r.present(0, 255));
        assert!(r.chunk(32, 0).unwrap_err().to_string().contains("0..31"));
    }

    /// `stone_chunk` fields preceded by `bytes` of shulker boxes, below `Level` for the old layout.
    fn storage_hall(legacy: bool, field: &str, bytes: usize) -> Vec<u8> {
        let items: Vec<u8> = (0..64 * 1024).map(|i| (i / 512) as u8).collect();
        let boxes = (0..=bytes / items.len())
            .map(|_| {
                T::comp(vec![
                    ("id", T::str("minecraft:shulker_box")),
                    ("Items", T::Bytes(items.clone())),
                ])
            })
            .collect();
        let palette = T::List(STRING, vec![T::str("end_stone")]);
        let (sections, section) = if legacy {
            ("Sections", ("Palette", palette))
        } else {
            (
                "sections",
                ("block_states", T::comp(vec![("palette", palette)])),
            )
        };
        let body = T::comp(vec![
            (field, T::List(COMPOUND, boxes)),
            ("Status", T::str("full")),
            (
                sections,
                T::List(COMPOUND, vec![T::comp(vec![("Y", T::Byte(-4)), section])]),
            ),
        ]);
        encode(&if legacy {
            T::comp(vec![("DataVersion", T::Int(2586)), ("Level", body)])
        } else {
            body
        })
    }

    #[test]
    fn huge_block_entities_do_not_count_as_map_data() {
        let dir = tempfile::tempdir().unwrap();
        const HUGE: usize = 70 * 1024 * 1024;
        let modern = storage_hall(false, "block_entities", HUGE);
        assert!(modern.len() > codec::MAX_DECOMPRESSED);
        let external = |codec, nbt: &[u8]| Entry::Chunk {
            payload: compress(codec, nbt),
            codec,
            external: true,
        };
        let entries = vec![
            ((0, 0), chunk(ZLIB, &modern)),
            ((1, 0), chunk(GZIP, &modern)),
            ((2, 0), chunk(LZ4, &modern)),
            ((3, 0), external(NONE, &modern)),
            (
                (4, 0),
                chunk(ZLIB, &storage_hall(true, "TileEntities", HUGE)),
            ),
            // The same volume inside a field the map needs is still refused.
            ((5, 0), chunk(ZLIB, &storage_hall(false, "Sections", HUGE))),
        ];
        drop(modern);
        let path = write_region(dir.path(), 0, 0, entries);
        let r = Region::open(&path, 0, 0).unwrap();
        for lx in 0..5 {
            let c = r.chunk(lx, 0).unwrap().unwrap();
            assert_eq!((c.len(), top_state(&c)), (1, "minecraft:end_stone"));
            let kept = r.read_entry(lx, 0).unwrap().unwrap();
            assert!(kept.len() < 256, "chunk {lx} keeps {} bytes", kept.len());
        }
        let err = format!("{:#}", r.chunk(5, 0).unwrap_err());
        assert!(err.contains("chunk exceeds 67108864 bytes"), "{err}");
    }

    #[test]
    fn codec_trailers_are_verified_after_the_root_tag() {
        let dir = tempfile::tempdir().unwrap();
        let nbt = stone_chunk("ok");
        let damaged = |codec, damage: fn(&mut Vec<u8>)| {
            let mut payload = compress(codec, &nbt);
            damage(&mut payload);
            Entry::Chunk {
                payload,
                codec,
                external: false,
            }
        };
        let path = write_region(
            dir.path(),
            0,
            0,
            vec![
                (
                    (0, 0),
                    damaged(GZIP, |b| *b.iter_mut().nth_back(7).unwrap() ^= 1),
                ),
                ((1, 0), damaged(ZLIB, |b| *b.last_mut().unwrap() ^= 1)),
                ((2, 0), damaged(LZ4, |b| b.truncate(b.len() - 21))),
                ((3, 0), damaged(ZLIB, |_| {})),
            ],
        );
        let r = Region::open(&path, 0, 0).unwrap();
        for lx in 0..3 {
            let err = format!("{:#}", r.chunk(lx, 0).unwrap_err());
            assert!(err.contains("decompression failed"), "chunk {lx}: {err}");
        }
        assert!(r.chunk(3, 0).unwrap().is_some());
    }

    #[test]
    fn parallel_random_reads_share_one_region() {
        let dir = tempfile::tempdir().unwrap();
        let entries = (0..64u8)
            .map(|i| {
                (
                    (i % 32, i / 32),
                    chunk(
                        [GZIP, ZLIB, NONE, LZ4][i as usize % 4],
                        &stone_chunk(&format!("s{i}")),
                    ),
                )
            })
            .collect();
        let path = write_region(dir.path(), 0, 0, entries);
        let r = Region::open(&path, 0, 0).unwrap();
        std::thread::scope(|scope| {
            for t in 0..8usize {
                let r = &r;
                scope.spawn(move || {
                    for k in 0..64usize {
                        let i = ((k * 5 + t * 3) % 64) as u8;
                        let c = r.chunk(i % 32, i / 32).unwrap().unwrap();
                        assert_eq!(top_state(&c), format!("minecraft:s{i}"));
                    }
                });
            }
        });
    }

    #[test]
    fn incomplete_chunks_are_none() {
        let dir = tempfile::tempdir().unwrap();
        let proto = encode(&T::comp(vec![
            ("Status", T::str("minecraft:features")),
            ("sections", T::List(COMPOUND, vec![])),
        ]));
        let path = write_region(dir.path(), 0, 0, vec![((0, 0), chunk(ZLIB, &proto))]);
        let r = Region::open(&path, 0, 0).unwrap();
        assert!(r.present(0, 0));
        assert!(r.chunk(0, 0).unwrap().is_none());
    }

    #[test]
    fn tiny_or_empty_files_have_no_chunks() {
        let dir = tempfile::tempdir().unwrap();
        for size in [0usize, 100, 8191] {
            let p = dir.path().join(format!("r.{size}.0.mca"));
            std::fs::write(&p, vec![0xFF; size]).unwrap();
            let r = Region::open(&p, 0, 0).unwrap();
            assert!((0..32).all(|x| (0..32).all(|z| !r.present(x, z))));
            assert!(r.chunk(0, 0).unwrap().is_none());
        }
        assert!(Region::open(&dir.path().join("missing.mca"), 0, 0).is_err());
    }

    #[test]
    fn corrupt_entries_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let good = stone_chunk("ok");
        let framed = |length: i32, ty: u8, data: &[u8]| {
            let mut v = length.to_be_bytes().to_vec();
            v.push(ty);
            v.extend_from_slice(data);
            v
        };
        let gz = compress(GZIP, &good);
        let mut bad_gz = gz.clone();
        let n = bad_gz.len();
        bad_gz[n / 2] ^= 0xFF;
        bad_gz[n - 8] ^= 0xFF;
        let raw = |sector_offset, sector_count, bytes| Entry::Raw {
            sector_offset,
            sector_count,
            bytes,
        };
        let path = write_region(
            dir.path(),
            3,
            4,
            vec![
                ((0, 0), chunk(GZIP, &good)),
                ((1, 0), raw(1, 1, None)),    // overlaps header
                ((2, 0), raw(2, 0, None)),    // zero sectors
                ((3, 0), raw(5000, 1, None)), // beyond EOF
                ((4, 0), raw(-1, 1, Some(framed(0, GZIP, &[])))), // length 0
                ((5, 0), raw(-1, 1, Some(framed(-7, GZIP, &[])))), // negative length
                ((6, 0), raw(-1, 1, Some(framed(5000, NONE, &good)))), // longer than sectors
                ((7, 0), raw(-1, 1, Some(framed(1, GZIP | 0x80, &[])))), // missing .mcc
                (
                    (8, 0),
                    raw(-1, 1, Some(framed(gz.len() as i32 + 1, 9, &gz))),
                ), // unknown codec
                (
                    (9, 0),
                    raw(-1, 1, Some(framed(gz.len() as i32 + 1, CUSTOM, &gz))),
                ), // custom codec
                (
                    (10, 0),
                    raw(-1, 1, Some(framed(bad_gz.len() as i32 + 1, GZIP, &bad_gz))),
                ), // corrupt stream
                ((11, 0), raw(-1, 1, Some(framed(9, NONE, &good[..8])))), // truncated NBT
                ((12, 0), raw(-1, 1, Some(framed(5, NONE, &[1, 0, 0, 5])))), // non-compound root
            ],
        );
        let r = Region::open(&path, 3, 4).unwrap();
        assert_eq!(top_state(&r.chunk(0, 0).unwrap().unwrap()), "minecraft:ok");
        let expect = [
            (1, "overlaps header"),
            (2, "zero sector count"),
            (3, "beyond file end"),
            (4, "invalid chunk length"),
            (5, "invalid chunk length"),
            (6, "exceeds 1 allocated sectors"),
            (7, "missing external chunk file c.103.128.mcc"),
            (8, "unknown compression type 9"),
            (9, "custom (127)"),
            (10, ""),
            (11, "unexpected end of NBT"),
            (12, "expected TAG_Compound"),
        ];
        for (lx, msg) in expect {
            assert!(r.present(lx, 0));
            let err = format!("{:#}", r.chunk(lx, 0).unwrap_err());
            assert!(err.contains(msg), "chunk {lx}: {err}");
            assert!(
                err.contains(&format!("chunk ({lx},0)")),
                "context missing: {err}"
            );
        }
        // Errors are isolated: the good chunk still reads after the failures.
        assert!(r.chunk(0, 0).unwrap().is_some());
    }

    #[test]
    fn truncated_file_tail_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let big: Vec<u8> = (0..20_000u32)
            .flat_map(|i| i.wrapping_mul(2654435761).to_le_bytes())
            .collect();
        let nbt = encode(&T::comp(vec![
            ("junk", T::Bytes(big)),
            ("Status", T::str("full")),
        ]));
        let path = write_region(dir.path(), 0, 0, vec![((0, 0), chunk(NONE, &nbt))]);
        let full = std::fs::read(&path).unwrap();
        // Keep the sector count valid but cut the body short so the positional read hits EOF.
        std::fs::write(&path, &full[..full.len() - 4096 - 100]).unwrap();
        let err = format!(
            "{:#}",
            Region::open(&path, 0, 0).unwrap().chunk(0, 0).unwrap_err()
        );
        assert!(err.contains("beyond file end"), "{err}");
        // Cut 100 payload bytes but stay within the last (partial) sector, which still counts (ceil):
        // the sector check passes and the positional read hits EOF instead.
        let used = HEADER_BYTES as usize + 5 + nbt.len();
        assert!(full.len() - (used - 100) < SECTOR as usize);
        std::fs::write(&path, &full[..used - 100]).unwrap();
        let err = format!(
            "{:#}",
            Region::open(&path, 0, 0).unwrap().chunk(0, 0).unwrap_err()
        );
        assert!(err.contains("unexpected end of region file"), "{err}");
    }

    #[test]
    fn external_chunk_errors_and_packed_data() {
        let dir = tempfile::tempdir().unwrap();
        let values: Vec<u32> = (0..4096).map(|i| i % 3).collect();
        let nbt = encode(&T::comp(vec![(
            "sections",
            T::List(
                COMPOUND,
                vec![T::comp(vec![
                    ("Y", T::Byte(0)),
                    (
                        "block_states",
                        T::comp(vec![
                            (
                                "palette",
                                T::List(STRING, vec![T::str("a"), T::str("b"), T::str("c")]),
                            ),
                            ("data", T::Longs(pack(&values, 4))),
                        ]),
                    ),
                ])],
            ),
        )]));
        let path = write_region(
            dir.path(),
            0,
            0,
            vec![(
                (2, 3),
                Entry::Chunk {
                    payload: compress(LZ4, &nbt),
                    codec: LZ4,
                    external: true,
                },
            )],
        );
        let r = Region::open(&path, 0, 0).unwrap();
        let c = r.chunk(2, 3).unwrap().unwrap();
        assert_eq!(
            c[&0]
                .decoded_indices()
                .iter()
                .map(|&v| v as u32)
                .collect::<Vec<_>>(),
            values
        );
        // Replace the .mcc with garbage: corrupt LZ4 stream error.
        std::fs::write(dir.path().join("c.2.3.mcc"), b"LZ4Blocknonsense-bytes").unwrap();
        assert!(format!("{:#}", r.chunk(2, 3).unwrap_err()).contains("LZ4"));
        // A directory with the .mcc name is not a regular file.
        std::fs::remove_file(dir.path().join("c.2.3.mcc")).unwrap();
        std::fs::create_dir(dir.path().join("c.2.3.mcc")).unwrap();
        assert!(
            format!("{:#}", r.chunk(2, 3).unwrap_err()).contains("missing external chunk file")
        );
    }
}
