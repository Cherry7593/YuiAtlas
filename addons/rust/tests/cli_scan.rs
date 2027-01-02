//! CLI-level acceptance tests for `yuiatlas-scan` over reproducible synthetic worlds
//! (`tests/fixtures/gen_world.py`, python3 standard library only).
//!
//! Byte-exact / field-exact comparison with the Kotlin implementation lives in `tests/interop/run_interop.sh`.
//! Output checks cover the CLI summary, global palette, directory and frame bytes.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::Duration;

const BIN: &str = env!("CARGO_BIN_EXE_yuiatlas-scan");

fn python() -> String {
    std::env::var("YUIATLAS_PYTHON").unwrap_or_else(|_| "python3".into())
}

fn generate(world: &Path, stage: &str) {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/gen_world.py");
    let st = Command::new(python())
        .arg(script)
        .arg(world)
        .arg(stage)
        .status()
        .expect("python3 is required");
    assert!(st.success(), "fixture stage {stage} failed");
}

struct Cli;
impl Cli {
    fn scan_cmd(&self, world: &Path, out: &Path, incremental: bool) -> Command {
        let mut c = Command::new(BIN);
        c.args(["scan", "--dimension", "overworld", "--world-dir"])
            .arg(world)
            .arg("--out-dir")
            .arg(out)
            .arg("--json");
        if incremental {
            c.arg("--incremental");
        }
        c
    }
    fn scan(&self, world: &Path, out: &Path, incremental: bool) -> Output {
        self.scan_cmd(world, out, incremental)
            .output()
            .expect("spawn scan")
    }

    fn verify(&self, out: &Path) -> Output {
        let mut c = Command::new(BIN);
        c.args(["verify", "--dir"]).arg(out);
        c.arg("--json");
        c.output().expect("spawn verify")
    }
}

fn counters(o: &Output) -> (i64, i64) {
    let text = std::str::from_utf8(&o.stdout).unwrap();
    assert_eq!(text.lines().count(), 1, "--json must emit exactly one line");
    let json: serde_json::Value = serde_json::from_str(text).unwrap();
    (
        json["regions_scanned"].as_i64().unwrap(),
        json["regions_skipped"].as_i64().unwrap(),
    )
}

fn ok(o: &Output, what: &str) {
    assert!(
        o.status.success(),
        "{what}: {:?}\nstdout: {}\nstderr: {}",
        o.status,
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    );
}

fn files(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    fs::read_dir(dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_file())
        .map(|e| {
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read(e.path()).unwrap(),
            )
        })
        .collect()
}

fn shard_names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = files(dir)
        .into_keys()
        .filter(|n| n.starts_with("s.") && n.ends_with(".vmap"))
        .collect();
    v.sort();
    v
}

fn region_count(world: &Path) -> i64 {
    fs::read_dir(world.join("region"))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.file_name().to_string_lossy().ends_with(".mca"))
        .count() as i64
}

fn copy_dir(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for e in fs::read_dir(src).unwrap().filter_map(Result::ok) {
        if e.path().is_file() {
            fs::copy(e.path(), dst.join(e.file_name())).unwrap();
        }
    }
}

fn setup() -> (Cli, tempfile::TempDir) {
    (Cli, tempfile::tempdir().unwrap())
}

#[test]
fn full_scan_shards_negative_regions_and_verifies() {
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("world"), tmp.path().join("out"));
    generate(&world, "v1");
    let o = cli.scan(&world, &out, false);
    ok(&o, "scan");
    assert_eq!(counters(&o), (region_count(&world), 0));
    // superchunks of r.-9.0 (shard -2), r.-1.-1 (-1,-1), r.-1.0 (-1,0), r.0.-1 (0,-1), r.0.0 + r.7.0 (0,0), r.8.0 (1,0)
    let mut expected: Vec<String> = [
        "s.-1.-1.vmap",
        "s.-1.0.vmap",
        "s.-2.0.vmap",
        "s.0.-1.vmap",
        "s.0.0.vmap",
        "s.1.0.vmap",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    expected.sort();
    assert_eq!(shard_names(&out), expected);
    let all = files(&out);
    for (name, bytes) in &all {
        if name.ends_with(".vmap") || name == "palette.vpal" {
            assert!(bytes.len() > 128, "{name} too small");
            assert!(
                &bytes[..4] == b"VMAP" || &bytes[64..68] == b"VMAP",
                "{name} has no VMAP header slot"
            );
        }
    }
    assert!(all.contains_key("palette.vpal"));
    assert!(
        all.keys().all(|n| !n.starts_with('.')),
        "temp leftovers after a clean run: {:?}",
        all.keys()
    );
    ok(&cli.verify(&out), "verify");
}

fn directory(bytes: &[u8]) -> (usize, usize) {
    let slot = (0..2)
        .filter(|s| &bytes[s * 64..s * 64 + 4] == b"VMAP")
        .max_by_key(|s| u64::from_le_bytes(bytes[s * 64 + 48..s * 64 + 56].try_into().unwrap()))
        .unwrap();
    let field = |o: usize, n: usize| {
        let mut v = [0u8; 8];
        v[..n].copy_from_slice(&bytes[slot * 64 + o..slot * 64 + o + n]);
        u64::from_le_bytes(v) as usize
    };
    (field(24, 8), field(32, 4))
}

/// Ignore only publication timestamps and the CRCs that cover them.
fn without_timestamps(bytes: &[u8]) -> Vec<u8> {
    let (index, count) = directory(bytes);
    let mut b = bytes.to_vec();
    for s in 0..2 {
        b[s * 64 + 44..s * 64 + 48].fill(0);
        b[s * 64 + 60..s * 64 + 64].fill(0);
    }
    for e in 0..count {
        b[index + e * 40 + 32..index + e * 40 + 40].fill(0);
    }
    b
}

fn store(out: &Path) -> BTreeMap<String, Vec<u8>> {
    files(out)
        .into_iter()
        .filter_map(|(n, b)| {
            if n.ends_with(".vmap") {
                Some((n, without_timestamps(&b)))
            } else {
                (n == "palette.vpal").then_some((n, b))
            }
        })
        .collect()
}

// Compare active frames independently of file offsets / publication generations on resume.
fn assert_frames_eq(a: &[u8], b: &[u8]) {
    fn frames(bytes: &[u8]) -> impl Iterator<Item = (&[u8], usize, Vec<u8>)> {
        let (index, count) = directory(bytes);
        bytes[index..index + count * 40].chunks_exact(40).map(|e| {
            let start = u64::from_le_bytes(e[12..20].try_into().unwrap()) as usize;
            let len = u32::from_le_bytes(e[20..24].try_into().unwrap()) as usize;
            let raw_len = u32::from_le_bytes(e[24..28].try_into().unwrap()) as usize;
            let raw = zstd::bulk::decompress(&bytes[start..start + len], raw_len).unwrap();
            assert_eq!(raw.len(), raw_len);
            (&e[..9], len, raw)
        })
    }
    assert!(
        frames(a).eq(frames(b)),
        "active keys, compressed sizes or raw bytes differ"
    );
}

fn assert_store_eq(a: &BTreeMap<String, Vec<u8>>, b: &BTreeMap<String, Vec<u8>>) {
    assert_eq!(a.keys().collect::<Vec<_>>(), b.keys().collect::<Vec<_>>());
    for (name, bytes) in a {
        if name.ends_with(".vmap") {
            assert_frames_eq(bytes, &b[name]);
        }
        assert!(b[name] == *bytes, "{name} differs");
    }
}

#[test]
fn huge_block_entities_render_like_an_empty_hall() {
    let (cli, tmp) = setup();
    let mut stores = Vec::new();
    for stage in ["hall", "hall0"] {
        let (world, out) = (
            tmp.path().join(stage),
            tmp.path().join(format!("{stage}-out")),
        );
        generate(&world, stage);
        let o = cli.scan(&world, &out, false);
        ok(&o, stage);
        assert_eq!(counters(&o), (1, 0));
        ok(&cli.verify(&out), "verify");
        stores.push(store(&out));
    }
    assert_store_eq(&stores[0], &stores[1]);
}

#[test]
fn output_does_not_depend_on_threads_or_budget() {
    let (cli, tmp) = setup();
    let world = tmp.path().join("world");
    generate(&world, "v1"); // Negative coordinates, halo and shard boundaries.
    multi_regions(&world, 6, 1); // Distinct new IDs in successive regions of one shard.
    let mut reference = None;
    for (threads, mb) in [("1", "300"), ("4", "300"), ("16", "2048")] {
        let out = tmp.path().join(threads);
        let o = cli
            .scan_cmd(&world, &out, false)
            .args([
                "--threads",
                threads,
                "--mem-budget-mb",
                mb,
                "--zstd-level",
                "19",
            ])
            .output()
            .unwrap();
        ok(&o, "scan");
        // Verify decompresses and validates every active frame; comparing the entire normalized
        // image also checks directory sizes, compressed bytes, order and both palette tables.
        ok(&cli.verify(&out), "verify");
        let image = store(&out);
        assert!(image.contains_key("palette.vpal") && image.len() > 1);
        if let Some(first) = &reference {
            assert_store_eq(first, &image);
        } else {
            reference = Some(image);
        }
    }
}

#[test]
fn incremental_noop_modify_delete_and_far_regions_skipped() {
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("world"), tmp.path().join("out"));
    generate(&world, "v1");
    let n = region_count(&world);
    ok(
        &cli.scan(&world, &out, true),
        "first incremental scan on an empty output",
    );

    let before = files(&out);
    let o = cli.scan(&world, &out, true);
    ok(&o, "noop");
    assert_eq!(
        counters(&o),
        (0, n),
        "unchanged world must skip every region"
    );
    assert_eq!(files(&out), before, "no-op incremental run rewrote files");

    // v2 modifies r.0.0 only; r.7.0 / r.8.0 / r.-9.0 are far away and must stay skipped
    generate(&world, "v2");
    let o = cli.scan(&world, &out, true);
    ok(&o, "modify");
    let (scanned, skipped) = counters(&o);
    assert!(
        scanned >= 1 && skipped >= 1,
        "modify: scanned={scanned} skipped={skipped} n={n}"
    );
    assert_ne!(
        files(&out),
        before,
        "modifying a region did not change the store"
    );
    ok(&cli.verify(&out), "verify after modify");

    // v3 deletes r.0.-1: neighbours' halos change, far regions still skipped
    generate(&world, "v3");
    let o = cli.scan(&world, &out, true);
    ok(&o, "delete");
    let (_, skipped) = counters(&o);
    assert!(skipped >= 1, "delete: far regions were rescanned");
    ok(&cli.verify(&out), "verify after delete");

    // incremental history and a from-scratch scan of the same world agree on the shard set of live regions
    let fresh = tmp.path().join("fresh");
    ok(&cli.scan(&world, &fresh, false), "fresh scan");
    let have = shard_names(&out);
    for s in shard_names(&fresh) {
        assert!(have.contains(&s), "incremental store lacks {s}");
    }
}

#[test]
fn corrupt_chunk_never_damages_previous_render() {
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("world"), tmp.path().join("out"));
    generate(&world, "v1");
    ok(&cli.scan(&world, &out, false), "scan");
    let before = files(&out);
    generate(&world, "v2"); // An earlier region in the same shard has valid changes.
    generate(&world, "v4"); // r.7.0 must read the damaged halo in r.8.0.
    let o = cli
        .scan_cmd(&world, &out, true)
        .args([
            "--min-region",
            "0,0",
            "--max-region",
            "8,0",
            "--threads",
            "16",
            "--mem-budget-mb",
            "2048",
        ])
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(1));
    ok(&cli.verify(&out), "store must stay valid");
    let after = files(&out);
    // Neither the partially processed shard nor its checkpoint may be published.
    for name in [
        "s.0.0.vmap",
        "scan.0.0.json",
        "s.1.0.vmap",
        "scan.1.0.json",
        "palette.vpal",
    ] {
        assert_eq!(
            before.get(name),
            after.get(name),
            "{name} changed although only r.8.0 is damaged"
        );
    }
}

#[test]
fn stale_manifest_then_bounded_scan_does_not_orphan_copied_regions() {
    let (cli, tmp) = setup();
    let w = tmp.path().join("world");
    let o = tmp.path().join("out");
    generate(&w, "v1");
    ok(&cli.scan(&w, &o, false), "baseline");
    fs::remove_file(o.join("scan.0.0.json")).unwrap();
    let p = cli
        .scan_cmd(&w.join("region"), &o, true)
        .args([
            "--min-region",
            "0,0",
            "--max-region",
            "0,0",
            "--threads",
            "1",
            "--zstd-level",
            "1",
        ])
        .output()
        .unwrap();
    ok(&p, "bounded rebuild");
    assert_eq!(counters(&p), (1, 0));
    fs::remove_file(w.join("region/r.7.0.mca")).unwrap();
    let p = cli.scan(&w, &o, true);
    ok(&p, "prune copied region");
    let j: serde_json::Value = serde_json::from_slice(&p.stdout).unwrap();
    assert_eq!(j["regions_removed"], 1);
    let fresh = tmp.path().join("fresh");
    ok(&cli.scan(&w, &fresh, false), "fresh");
    assert_eq!(cli.verify(&o).stdout, cli.verify(&fresh).stdout);
}

#[test]
fn mismatched_committed_header_forces_rebuild_even_when_mtimes_match() {
    let (cli, tmp) = setup();
    let w = tmp.path().join("world");
    let o = tmp.path().join("out");
    generate(&w, "bulk1");
    // Make both slots CRC-valid. Hashing all 128 bytes here would give a constant
    // CRC residue for every valid pair of slots, falsely accepting the stale checkpoint.
    ok(&cli.scan(&w, &o, false), "baseline");
    ok(&cli.scan(&w, &o, false), "second generation");
    let cp = o.join("scan.0.0.json");
    let stale = fs::read(&cp).unwrap();
    ok(&cli.scan(&w, &o, false), "third generation");
    fs::write(cp, stale).unwrap();
    let p = cli.scan(&w, &o, true);
    ok(&p, "recovery");
    assert_eq!(counters(&p), (1, 2));
}

/// A plugin running as another user must still read what the scanner publishes, and an operator's
/// chmod must survive the next incremental scan.
#[cfg(unix)]
#[test]
fn published_files_use_ordinary_permissions_and_keep_changed_ones() {
    use std::os::unix::fs::PermissionsExt;
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("world"), tmp.path().join("out"));
    generate(&world, "v1");
    ok(&cli.scan(&world, &out, false), "scan");
    let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    // `scan.lock` is created the ordinary way, so it shows what this umask allows.
    let ordinary = mode(&out.join("scan.lock"));
    for name in files(&out).keys() {
        assert_eq!(mode(&out.join(name)), ordinary, "{name}");
    }
    let shard = out.join("s.0.0.vmap");
    let kept = if ordinary == 0o640 { 0o600 } else { 0o640 };
    fs::set_permissions(&shard, fs::Permissions::from_mode(kept)).unwrap();
    ok(&cli.scan(&world, &out, false), "rescan");
    assert_eq!(mode(&shard), kept);
    assert_eq!(mode(&out.join("s.-1.0.vmap")), ordinary);
}

#[test]
fn modification_times_before_1970_scan_and_stay_incremental() {
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("world"), tmp.path().join("out"));
    generate(&world, "v1");
    let region = fs::File::options()
        .write(true)
        .open(world.join("region/r.0.0.mca"))
        .unwrap();
    let set = |secs| {
        region
            .set_modified(std::time::SystemTime::UNIX_EPOCH - Duration::from_secs(secs))
            .unwrap()
    };
    set(86_400);
    ok(&cli.scan(&world, &out, true), "scan");
    let o = cli.scan(&world, &out, true);
    ok(&o, "unchanged");
    assert_eq!(counters(&o), (0, region_count(&world)));
    set(2 * 86_400);
    let o = cli.scan(&world, &out, true);
    ok(&o, "changed");
    assert!(counters(&o).0 > 0);
}

/// Progress goes to a terminal that may be gone (closed SSH session, `| head`) hours into a scan.
#[test]
fn losing_the_progress_reader_does_not_stop_the_scan() {
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("world"), tmp.path().join("out"));
    generate(&world, "v1");
    // The write end of a pipe whose reader has already exited.
    let mut reader = Command::new(BIN)
        .arg("--version")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let broken = reader.stdin.take().unwrap();
    // `wait` would close a stdin still owned by the child; this end stays open.
    assert!(reader.wait().unwrap().success());
    let status = Command::new(BIN)
        .args(["scan", "--dimension", "overworld", "--world-dir"])
        .arg(&world)
        .arg("--out-dir")
        .arg(&out)
        .stdout(Stdio::null())
        .stderr(broken)
        .status()
        .unwrap();
    assert!(status.success());
    assert_eq!(shard_names(&out).len(), 6);
    ok(&cli.verify(&out), "verify");
}

#[test]
fn dimension_roots_and_negative_bounds() {
    let tmp = tempfile::tempdir().unwrap();
    let w = tmp.path().join("world");
    fs::create_dir_all(w.join("region")).unwrap();
    for (dim, sub) in [
        ("nether", "dimensions/minecraft/the_nether"),
        ("end", "DIM1"),
    ] {
        let nested = w.join(sub);
        generate(&nested, "v1");
        for (i, source) in [&w, &nested, &nested.join("region")]
            .into_iter()
            .enumerate()
        {
            let out = tmp.path().join(format!("out-{dim}-{i}"));
            let p = Command::new(BIN)
                .args(["scan", "--world-dir"])
                .arg(source)
                .arg("--out-dir")
                .arg(&out)
                .args([
                    "--dimension",
                    dim,
                    "--min-region",
                    "-1,0",
                    "--max-region",
                    "-1,0",
                    "--json",
                ])
                .output()
                .unwrap();
            ok(&p, "dimension scan");
            assert_eq!(counters(&p), (1, 0));
            assert_eq!(shard_names(&out), ["s.-1.0.vmap"]);
            assert_eq!(
                fs::read(out.join("palette.vpal")).unwrap()[8],
                if dim == "nether" { 1 } else { 2 }
            );
        }
    }
}

#[test]
fn verify_rejects_damage() {
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("world"), tmp.path().join("out"));
    generate(&world, "v1");
    ok(&cli.scan(&world, &out, false), "scan");
    ok(&cli.verify(&out), "pristine");
    for (label, name, offset) in [
        ("frame", "s.0.0.vmap", 168usize),
        ("palette", "palette.vpal", usize::MAX),
    ] {
        let bad = tmp.path().join(format!("bad-{label}"));
        copy_dir(&out, &bad);
        let mut bytes = fs::read(bad.join(name)).unwrap();
        let at = if offset == usize::MAX {
            // active slot = larger generation among valid slots; palette frame starts at u64@12
            let slot = (0..2)
                .filter(|s| &bytes[s * 64..s * 64 + 4] == b"VMAP")
                .max_by_key(|s| {
                    u64::from_le_bytes(bytes[s * 64 + 48..s * 64 + 56].try_into().unwrap())
                })
                .unwrap();
            let off = u64::from_le_bytes(bytes[slot * 64 + 12..slot * 64 + 20].try_into().unwrap())
                as usize;
            let len = u32::from_le_bytes(bytes[slot * 64 + 20..slot * 64 + 24].try_into().unwrap())
                as usize;
            off + len / 2
        } else {
            offset
        };
        bytes[at] ^= 0xFF;
        fs::write(bad.join(name), bytes).unwrap();
        assert!(
            !cli.verify(&bad).status.success(),
            "verify accepted a flipped byte in the {label}"
        );
    }
    let empty: PathBuf = tmp.path().join("empty");
    fs::create_dir_all(&empty).unwrap();
    assert!(
        !cli.verify(&empty).status.success(),
        "verify accepted an empty directory"
    );
}

#[test]
fn killed_incremental_scan_leaves_a_valid_store_and_resumes() {
    let (cli, tmp) = setup();
    let (world, out) = (tmp.path().join("bulk"), tmp.path().join("out"));
    generate(&world, "bulk1");
    ok(&cli.scan(&world, &out, false), "baseline");
    generate(&world, "bulk2"); // touches every region
    multi_regions(&world, 4, 1); // New live regions share a shard with a replacement.
    let mut interrupted = 0;
    for (i, delay_ms) in [0u64, 40, 250].into_iter().enumerate() {
        let o = tmp.path().join(format!("k{i}"));
        copy_dir(&out, &o);
        let mut child = cli
            .scan_cmd(&world, &o, true)
            .args(["--threads", "16", "--mem-budget-mb", "2048"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(delay_ms));
        if child.try_wait().unwrap().is_none() {
            child.kill().unwrap();
            interrupted += 1;
        }
        child.wait().unwrap();
        ok(
            &cli.verify(&o),
            &format!("store invalid after kill (delay {delay_ms} ms)"),
        );
        let r = cli.scan(&world, &o, true);
        ok(&r, "resume");
        let (scanned, skipped) = counters(&r);
        assert!(scanned + skipped > 0, "resume reported no regions");
        ok(&cli.verify(&o), "verify after resume");
        // resumed store is identical in shard set and in total to a clean incremental run
        let clean = tmp.path().join(format!("c{i}"));
        copy_dir(&out, &clean);
        ok(&cli.scan(&world, &clean, true), "clean incremental");
        let shards = shard_names(&clean);
        assert_eq!(shard_names(&o), shards);
        for s in shards {
            assert_frames_eq(
                &fs::read(o.join(&s)).unwrap(),
                &fs::read(clean.join(s)).unwrap(),
            );
        }
        assert_eq!(
            fs::read(o.join("palette.vpal")).unwrap(),
            fs::read(clean.join("palette.vpal")).unwrap()
        );
    }
    assert!(
        interrupted >= 1,
        "no run was actually interrupted (vacuous test)"
    );
}

/// Extra distinct states/biomes per region; scattered rows with deterministic, noisy terrain.
/// The larger benchmark uses the same fixture with more populated slots per tile.
fn multi_regions(world: &Path, count: usize, slots: usize) {
    let script = r#"
from pathlib import Path
import sys, random
sys.path.insert(0, sys.argv[1])
import gen_world as g
for k in range(int(sys.argv[3])):
    rx, rz = k % 8, k // 8 + 1
    chunks = []
    for i in range(4):
        for j in range(int(sys.argv[4])):
            x = rx*32 + ((k + i*3) % 8)*4 + j%4
            z = rz*32 + ((k + i*5) % 8)*4 + j//4
            c = g.Chunk(x,z,min_sy=0,max_sy=2)
            rng = random.Random(x*1000+z)
            rock = f'test:rock_{k}_{i}'
            for sec in c.sections.values():
                sec.cells = [g.AIR if rng.randrange(3)==0 else rock for _ in range(4096)]
                sec.block = rng.getrandbits(2048*8).to_bytes(2048,'little')
            c.biome_all(f'test:biome_{k}')
            chunks.append(c)
    g.write_region(Path(sys.argv[2])/'region',rx,rz,chunks)
"#;
    assert!(
        Command::new(python())
            .args(["-B", "-c", script])
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures"))
            .arg(world)
            .arg(count.to_string())
            .arg(slots.to_string())
            .status()
            .unwrap()
            .success()
    );
}

#[test]
fn memory_budget_cli_bounds() {
    let (cli, tmp) = setup();
    let world = tmp.path().join("world");
    fs::create_dir_all(world.join("region")).unwrap();
    for mb in ["128", "65536", "127", "65537", "nope"] {
        let out = tmp.path().join(mb);
        let o = cli
            .scan_cmd(&world, &out, false)
            .args(["--mem-budget-mb", mb, "--threads", "128"])
            .output()
            .unwrap();
        if matches!(mb, "128" | "65536") {
            ok(&o, "valid budget");
        } else {
            assert!(!o.status.success() && !out.exists());
            assert!(String::from_utf8_lossy(&o.stderr).contains("--mem-budget-mb"));
        }
    }
}

#[cfg(unix)]
#[test]
#[ignore = "release benchmark: 24 regions, Zstd-19, wall time / peak RSS"]
fn bench_cross_region_pipeline() {
    // wait4 measures just the scanner child. macOS reports bytes; Linux reports KiB.
    let measure = r#"
import sys, subprocess, os, time, json
start = time.monotonic()
p = subprocess.Popen(sys.argv[1:])
_, status, ru = os.wait4(p.pid,0)
p.returncode = os.waitstatus_to_exitcode(status)
if p.returncode: sys.exit(p.returncode)
print(json.dumps([time.monotonic()-start, ru.ru_maxrss/(1048576 if sys.platform=='darwin' else 1024),ru.ru_utime+ru.ru_stime]))
"#;
    let (cli, tmp) = setup();
    let world = tmp.path().join("world");
    multi_regions(&world, 24, 16);
    let mut variants = vec![
        (BIN.to_string(), Some("300")),
        (BIN.to_string(), Some("2048")),
    ];
    if let Ok(old) = std::env::var("YUIATLAS_BENCH_BASELINE_BIN") {
        variants.push((old, None));
    }
    let mut reference = None;
    for rep in 0..3 {
        for (bin, mb) in &variants {
            let out = tmp.path().join(format!("out-{rep}-{mb:?}"));
            let mut cmd = Command::new(python());
            cmd.args([
                "-c",
                measure,
                bin,
                "scan",
                "--json",
                "--threads",
                "16",
                "--zstd-level",
                "19",
                "--dimension",
                "overworld",
                "--world-dir",
            ])
            .arg(&world)
            .arg("--out-dir")
            .arg(&out);
            if let Some(mb) = mb {
                cmd.args(["--mem-budget-mb", mb]);
            }
            let o = cmd.output().unwrap();
            ok(&o, "benchmark");
            let output = String::from_utf8(o.stdout).unwrap();
            let (summary, metrics) = output.trim().split_once('\n').unwrap();
            let summary: serde_json::Value = serde_json::from_str(summary).unwrap();
            assert_eq!(summary["superchunks_written"], 96);
            let [wall, rss, cpu]: [f64; 3] = serde_json::from_str(metrics).unwrap();
            println!(
                "run={} budget={} wall={wall:.3}s peak={rss:.1}MiB avg_cores={:.2}",
                rep + 1,
                mb.unwrap_or("original"),
                cpu / wall
            );
            if rep == 0 {
                ok(&cli.verify(&out), "benchmark verify");
                let image = store(&out);
                if let Some(r) = &reference {
                    assert_store_eq(r, &image);
                } else {
                    reference = Some(image);
                }
            }
        }
    }
}
