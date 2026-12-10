//! CLI-level acceptance tests for `yuiatlas-scan` over reproducible synthetic worlds
//! (`tests/fixtures/gen_world.py`, python3 standard library only).
//!
//! Byte-exact / field-exact comparison with the Kotlin implementation lives in `tests/interop/run_interop.sh`.
//! These tests only use exit status, stderr, file names and the two counters, never other JSON fields.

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

/// Shard bytes with the per-run parts masked: entry timestamps and the CRCs covering them
/// (directory CRC and slot CRC of both header slots).
fn without_timestamps(bytes: &[u8]) -> Vec<u8> {
    let slot = (0..2)
        .filter(|s| &bytes[s * 64..s * 64 + 4] == b"VMAP")
        .max_by_key(|s| u64::from_le_bytes(bytes[s * 64 + 48..s * 64 + 56].try_into().unwrap()))
        .unwrap();
    let field = |o: usize, n: usize| {
        let mut v = [0u8; 8];
        v[..n].copy_from_slice(&bytes[slot * 64 + o..slot * 64 + o + n]);
        u64::from_le_bytes(v) as usize
    };
    let (index, count) = (field(24, 8), field(32, 4));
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

#[test]
fn output_does_not_depend_on_thread_count() {
    // 1: one superchunk per strip; 3: partial-row strips; 16: multi-row strips.
    let (cli, tmp) = setup();
    let world = tmp.path().join("world");
    generate(&world, "v1");
    let runs: Vec<BTreeMap<String, Vec<u8>>> = ["1", "3", "16"]
        .into_iter()
        .map(|t| {
            let out = tmp.path().join(format!("out-{t}"));
            let o = cli
                .scan_cmd(&world, &out, false)
                .args(["--threads", t, "--zstd-level", "19"])
                .output()
                .unwrap();
            ok(&o, &format!("scan --threads {t}"));
            ok(&cli.verify(&out), &format!("verify --threads {t}"));
            files(&out)
                .into_iter()
                .filter_map(|(n, b)| {
                    if n.ends_with(".vmap") {
                        Some((n, without_timestamps(&b)))
                    } else {
                        (n == "palette.vpal").then_some((n, b))
                    }
                })
                .collect()
        })
        .collect();
    assert!(runs[0].len() > 1, "no shards written");
    for (i, run) in runs.iter().enumerate().skip(1) {
        assert_eq!(
            run.keys().collect::<Vec<_>>(),
            runs[0].keys().collect::<Vec<_>>()
        );
        for (name, bytes) in run {
            assert!(
                runs[0][name] == *bytes,
                "{name} differs between --threads 1 and run {i}"
            );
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
    generate(&world, "v4"); // one unreadable chunk in r.8.0
    let o = cli.scan(&world, &out, true);
    let code = o.status.code().expect("scanner killed by a signal");
    assert!(
        (0..100).contains(&code),
        "scanner crashed (exit {code}): {}",
        String::from_utf8_lossy(&o.stderr)
    );
    ok(&cli.verify(&out), "store must stay valid");
    let after = files(&out);
    // shards that contain no superchunk near the damaged r.8.0 must be byte-identical
    // (s.0.0 / s.1.0 hold r.7.0 / r.8.0 superchunks and may legitimately be republished)
    for name in ["s.-2.0.vmap", "s.-1.-1.vmap", "s.-1.0.vmap", "s.0.-1.vmap"] {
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
    let mut interrupted = 0;
    for (i, delay_ms) in [0u64, 40, 250].into_iter().enumerate() {
        let o = tmp.path().join(format!("k{i}"));
        copy_dir(&out, &o);
        let mut child = cli
            .scan_cmd(&world, &o, true)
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
        assert_eq!(shard_names(&o), shard_names(&clean));
    }
    assert!(
        interrupted >= 1,
        "no run was actually interrupted (vacuous test)"
    );
}
