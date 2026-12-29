#!/usr/bin/env python3
"""Executable Rust <-> Kotlin interoperability acceptance for addons/rust (yuiatlas-scan).

Drives the real CLI (`scan [--incremental] [--json]`, `verify [--json]`) over reproducible synthetic worlds
(tests/fixtures/gen_world.py), then lets the real Kotlin implementation judge the result through Gradle: a
temporary init script adds tests/interop/oracle/RustInteropOracleTest.kt to :core's *test* source set (copied to a
temp dir; no repository file is touched) and compares, field by field, Kotlin RegionReader + SurfaceExtractor
against what ShardedVmapStore / raw VmapReader read back from the Rust output (LOD0..4, global palette incl. buried
states, shard palettes).

Usage:  run_interop.sh [--bin PATH] [--work DIR] [--skip-gradle] [--no-bulk] [--isolate-build] [--strict-delete]
Exit status 0 = everything passed.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
TESTS = HERE.parent
RUST = TESTS.parent
REPO = RUST.parent.parent
GEN = TESTS / "fixtures" / "gen_world.py"
ORACLE = HERE / "oracle" / "RustInteropOracleTest.kt"
INIT = HERE / "interop.init.gradle"

REQUIRED_LOD0_STATES = [
    "minecraft:oak_stairs[facing=east,half=top,shape=straight,waterlogged=false]",  # {Name,Properties}
    "minecraft:oak_log[axis=x]",
    "minecraft:cherry_log[axis=z]",           # {"": name, Properties}
    "minecraft:birch_log[axis=y]",            # bare string
    "minecraft:redstone_wire[power=7]",       # int property value
    "minecraft:oak_leaves[distance=7,persistent=false]",  # legacy Level.Sections
    "minecraft:grass_block[snowy=false]",
    "minecraft:iron_block", "minecraft:glass", "minecraft:sea_lantern",  # high-altitude build
    "minecraft:sand", "minecraft:water[level=0]", "minecraft:kelp[age=5]",  # underwater
    "minecraft:packed_ice", "minecraft:blue_ice", "minecraft:torch",
]
BURIED_STATES = [
    "minecraft:diamond_ore", "minecraft:deepslate_redstone_ore[lit=false]", "minecraft:lava[level=0]",
    "minecraft:bubble_column[drag=true]",  # air by project rule: never emitted, but part of the source palette
]
GHOST_STATE = "minecraft:sculk_catalyst[bloom=false]"  # only in a skipped proto-chunk
REQUIRED_BIOMES = ["minecraft:plains", "minecraft:cherry_grove", "minecraft:frozen_ocean",
                   "minecraft:deep_frozen_ocean", "minecraft:desert"]

failures = []


def check(cond, msg):
    if not cond:
        failures.append(msg)
        print(f"  FAIL: {msg}", flush=True)
    return bool(cond)


def info(msg):
    print(f"[interop] {msg}", flush=True)


# --------------------------------------------------------------------------------------------
# CLI adapter
# --------------------------------------------------------------------------------------------


def find_key(obj, key):
    if isinstance(obj, dict):
        if key in obj:
            return obj[key]
        for v in obj.values():
            r = find_key(v, key)
            if r is not None:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = find_key(v, key)
            if r is not None:
                return r
    return None


def parse_json(text):
    text = text.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        pass
    for line in reversed(text.splitlines()):
        line = line.strip()
        if line.startswith("{") or line.startswith("["):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


class Cli:
    def __init__(self, binary):
        self.bin = str(binary)

    def scan_cmd(self, world, out, incremental):
        cmd = [self.bin, "scan", "--world-dir", str(world), "--out-dir", str(out), "--dimension", "overworld"]
        if incremental:
            cmd.append("--incremental")
        cmd.append("--json")
        return cmd

    def scan(self, world, out, incremental=False, timeout=900):
        p = subprocess.run(self.scan_cmd(world, out, incremental), capture_output=True, text=True, timeout=timeout)
        p.json = parse_json(p.stdout)
        return p

    def start_scan(self, world, out, incremental=True):
        return subprocess.Popen(self.scan_cmd(world, out, incremental), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def verify(self, out, timeout=600):
        cmd = [self.bin, "verify", "--dir", str(out), "--json"]
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


# --------------------------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------------------------


def gen(world, stage):
    subprocess.run([sys.executable, str(GEN), str(world), stage], check=True)


def snap_dir(src, dst):
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst)
    return dst


def store_state(out):
    return {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(Path(out).iterdir()) if p.is_file()}


def shard_files(out):
    return sorted(p.name for p in Path(out).iterdir() if re.fullmatch(r"s\.-?\d+\.-?\d+\.vmap", p.name))


def counts(proc, what):
    j = proc.json
    scanned = find_key(j, "regions_scanned") if j is not None else None
    skipped = find_key(j, "regions_skipped") if j is not None else None
    check(isinstance(scanned, int) and isinstance(skipped, int),
          f"{what}: --json output lacks integer regions_scanned/regions_skipped (stdout={proc.stdout[-300:]!r})")
    return scanned, skipped


def expect_ok(proc, what):
    return check(proc.returncode == 0, f"{what}: exit status {proc.returncode}; stderr={proc.stderr[-400:]!r}")


def flip_byte(path, offset):
    b = bytearray(Path(path).read_bytes())
    b[offset] ^= 0xFF
    Path(path).write_bytes(bytes(b))


def active_header(data):
    best = None
    for slot in (0, 1):
        raw = data[slot * 64:(slot + 1) * 64]
        if len(raw) == 64 and raw[:4] == b"VMAP":
            gen_ = struct.unpack_from("<Q", raw, 48)[0]
            if best is None or gen_ > best[0]:
                best = (gen_, struct.unpack_from("<Q", raw, 12)[0], struct.unpack_from("<I", raw, 20)[0])
    return best


# --------------------------------------------------------------------------------------------


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--bin", default=os.environ.get("YUIATLAS_SCAN_BIN"))
    ap.add_argument("--work", help="keep everything in this directory (default: temp dir, removed on success)")
    ap.add_argument("--skip-gradle", action="store_true", help="only run the Rust CLI assertions, write manifest.json")
    ap.add_argument("--no-bulk", action="store_true", help="skip the kill/interrupt scenarios")
    ap.add_argument("--isolate-build", action="store_true", help="also redirect :core's build dir to the temp dir (cold build)")
    ap.add_argument("--strict-delete", action="store_true", help="require that outputs of deleted regions are pruned")
    ap.add_argument("--gradle-arg", action="append", default=[], help="extra argument for gradlew (repeatable)")
    args = ap.parse_args()

    binary = Path(args.bin) if args.bin else Path(os.environ.get("CARGO_TARGET_DIR", RUST / "target")) / "release" / "yuiatlas-scan"
    if not binary.exists():
        print(f"scanner binary not found: {binary} (run `cargo build --release` in addons/rust or pass --bin)", file=sys.stderr)
        return 2
    cli = Cli(binary)

    work = Path(args.work) if args.work else Path(tempfile.mkdtemp(prefix="yuiatlas-interop-"))
    work.mkdir(parents=True, exist_ok=True)
    info(f"work dir: {work}")
    expected_shards = sorted(f"s.{x}.{z}.vmap" for x, z in [(-2, 0), (-1, -1), (-1, 0), (0, -1), (0, 0), (1, 0)])

    worlds, steps = {}, []
    snaps, step_dir = work / "snap", work / "steps"

    # ---------------------------------------------------------------- main world: full / noop / modify / delete / corrupt
    world = work / "world"
    gen(world, "v1")
    n_regions = len(list((world / "region").glob("r.*.mca")))
    worlds["v1"] = str(snap_dir(world, snaps / "v1"))
    out = work / "out"

    info("s0: full scan of the main fixture world")
    p = cli.scan(world, out)
    expect_ok(p, "s0 scan")
    scanned, skipped = counts(p, "s0")
    check(scanned == n_regions and skipped == 0, f"s0: expected scanned={n_regions} skipped=0, got {scanned}/{skipped}")
    check(shard_files(out) == expected_shards, f"s0: shard files {shard_files(out)} != {expected_shards} (negative coordinates / floorDiv sharding)")
    check((out / "palette.vpal").is_file(), "s0: palette.vpal missing")
    check(not [f for f in os.listdir(out) if f.startswith(".")], f"s0: temp leftovers after a clean run: {os.listdir(out)}")
    expect_ok(cli.verify(out), "s0 verify")
    snap_dir(out, step_dir / "s0")
    steps.append(dict(name="s0-full", mode="exact", world="v1", rust_out=str(step_dir / "s0"), palette="equal"))

    info("s1: incremental no-op")
    before = store_state(out)
    p = cli.scan(world, out, incremental=True)
    expect_ok(p, "s1 scan")
    scanned, skipped = counts(p, "s1")
    check(scanned == 0 and skipped == n_regions, f"s1: expected scanned=0 skipped={n_regions}, got {scanned}/{skipped}")
    check(store_state(out) == before, "s1: an incremental run without changes rewrote store files")
    snap_dir(out, step_dir / "s1")
    steps.append(dict(name="s1-noop", mode="exact", world="v1", rust_out=str(step_dir / "s1"), palette="equal"))

    info("s2: modify r.0.0 (neighbour r.-1.0 must be re-rendered)")
    gen(world, "v2")
    worlds["v2"] = str(snap_dir(world, snaps / "v2"))
    p = cli.scan(world, out, incremental=True)
    expect_ok(p, "s2 scan")
    scanned, skipped = counts(p, "s2")
    check(scanned is not None and scanned >= 1, f"s2: modified region not rescanned (scanned={scanned})")
    check(skipped is not None and skipped >= 1, f"s2: untouched far regions not skipped (skipped={skipped})")
    expect_ok(cli.verify(out), "s2 verify")
    snap_dir(out, step_dir / "s2")
    steps.append(dict(name="s2-modify", mode="exact", world="v2", prev="v1", rust_out=str(step_dir / "s2"), palette="superset"))

    info("s3: delete r.0.-1 (halo of r.0.0 / r.-1.-1 / r.-1.0 changes)")
    gen(world, "v3")
    worlds["v3"] = str(snap_dir(world, snaps / "v3"))
    p = cli.scan(world, out, incremental=True)
    expect_ok(p, "s3 scan")
    scanned, skipped = counts(p, "s3")
    check(skipped is not None and skipped >= 1, f"s3: untouched far regions not skipped (skipped={skipped})")
    expect_ok(cli.verify(out), "s3 verify")
    snap_dir(out, step_dir / "s3")
    steps.append(dict(name="s3-delete", mode="exact" if args.strict_delete else "allow_stale", world="v3", prev="v2",
                      rust_out=str(step_dir / "s3"), palette="superset"))

    info("s4: corrupt one chunk of r.8.0 (previous render of its superchunks must survive)")
    gen(world, "v4")
    worlds["v4"] = str(snap_dir(world, snaps / "v4"))
    p = cli.scan(world, out, incremental=True)
    check(0 <= p.returncode < 100, f"s4: scan crashed (exit status {p.returncode}); stderr={p.stderr[-300:]!r}")
    expect_ok(cli.verify(out), "s4 verify (store must stay valid)")
    snap_dir(out, step_dir / "s4")
    steps.append(dict(name="s4-corrupt", mode="guard", world="v4", prev="v3", candidates=["v3", "v4"],
                      rust_out=str(step_dir / "s4")))

    info("s5: fresh full scan of the post-delete world == incremental history")
    p = cli.scan(snaps / "v3", work / "out-fresh")
    expect_ok(p, "s5 scan")
    expect_ok(cli.verify(work / "out-fresh"), "s5 verify")
    steps.append(dict(name="s5-fresh-v3", mode="exact", world="v3", rust_out=str(work / "out-fresh"), palette="equal"))

    info("h0: chunks with more than 64 MiB of block entities")
    hall = work / "hall"
    gen(hall, "hall")
    worlds["hall"] = str(hall)
    p = cli.scan(hall, work / "hall-out")
    expect_ok(p, "h0 scan")
    expect_ok(cli.verify(work / "hall-out"), "h0 verify")
    steps.append(dict(name="h0-hall", mode="exact", world="hall", rust_out=str(work / "hall-out"), palette="equal"))

    # ---------------------------------------------------------------- verify must reject damage
    info("verify negative controls")
    for label, target in (("shard frame", "s.0.0.vmap"), ("palette frame", "palette.vpal")):
        bad = snap_dir(step_dir / "s0", work / f"corrupt-{target}")
        data = (bad / target).read_bytes()
        if target == "palette.vpal":
            hdr = active_header(data)
            offset = hdr[1] + hdr[2] // 2 if hdr else 200
        else:
            offset = 128 + 40  # inside the first appended frame
        flip_byte(bad / target, offset)
        v = cli.verify(bad)
        check(v.returncode != 0, f"verify accepted a store with a flipped byte in the {label}")
    empty = work / "empty-store"
    empty.mkdir(exist_ok=True)
    check(cli.verify(empty).returncode != 0, "verify accepted an empty directory")

    # ---------------------------------------------------------------- bulk: interrupts
    interrupted = []
    if not args.no_bulk:
        info("bulk: interrupt (SIGKILL) safety")
        bulk = work / "bulk"
        gen(bulk, "bulk1")
        worlds["b1"] = str(snap_dir(bulk, snaps / "b1"))
        bout = work / "bout"
        p = cli.scan(bulk, bout)
        expect_ok(p, "bulk full scan")
        expect_ok(cli.verify(bout), "bulk verify")
        steps.append(dict(name="b0-full", mode="exact", world="b1", rust_out=str(snap_dir(bout, step_dir / "b0")),
                          palette="equal"))
        gen(bulk, "bulk2")
        worlds["b2"] = str(snap_dir(bulk, snaps / "b2"))
        for i, delay in enumerate([0.0, 0.05, 0.3]):
            o = snap_dir(bout, work / f"bout-k{i}")
            proc = cli.start_scan(bulk, o)
            time.sleep(delay)
            alive = proc.poll() is None
            if alive:
                proc.kill()
            proc.wait()
            interrupted.append(alive)
            expect_ok(cli.verify(o), f"bulk kill#{i} (delay {delay}s, interrupted={alive}): store invalid after interruption")
            steps.append(dict(name=f"b-kill{i}", mode="interim", candidates=["b1", "b2"],
                              rust_out=str(snap_dir(o, step_dir / f"k{i}"))))
            p = cli.scan(bulk, o, incremental=True)
            expect_ok(p, f"bulk resume#{i}")
            expect_ok(cli.verify(o), f"bulk resume#{i} verify")
            steps.append(dict(name=f"b-resume{i}", mode="exact", world="b2", prev="b1",
                              rust_out=str(snap_dir(o, step_dir / f"r{i}")), palette="superset"))
        fresh = work / "bout-fresh-kill"
        proc = cli.start_scan(bulk, fresh)
        alive = proc.poll() is None
        if alive:
            proc.kill()
        proc.wait()
        interrupted.append(alive)
        if (fresh / "palette.vpal").exists():
            expect_ok(cli.verify(fresh), "fresh-dir kill: published store invalid")
            steps.append(dict(name="b-fresh-kill", mode="interim", candidates=["b2"], skip_if_empty=True,
                              rust_out=str(snap_dir(fresh, step_dir / "kf"))))
        p = cli.scan(bulk, fresh, incremental=True)
        expect_ok(p, "fresh-dir resume")
        expect_ok(cli.verify(fresh), "fresh-dir resume verify")
        steps.append(dict(name="b-fresh-resume", mode="exact", world="b2", rust_out=str(snap_dir(fresh, step_dir / "kfr")),
                          palette="superset"))
        check(any(interrupted), "kill harness never interrupted a running scan (scenario would be vacuous)")
        info(f"interrupted runs: {sum(interrupted)}/{len(interrupted)}")

    manifest = dict(worlds=worlds, steps=steps, forbidden_states=[GHOST_STATE])
    mpath = work / "manifest.json"
    mpath.write_text(json.dumps(manifest, indent=1))
    info(f"manifest: {mpath}")

    if not args.skip_gradle:
        oracle_dir = work / "oracle-src"
        oracle_dir.mkdir(exist_ok=True)
        shutil.copy(ORACLE, oracle_dir / ORACLE.name)
        report = work / "report.json"
        if report.exists():
            report.unlink()
        env = dict(os.environ, YUIATLAS_INTEROP_ORACLE_DIR=str(oracle_dir), YUIATLAS_INTEROP_MANIFEST=str(mpath),
                   YUIATLAS_INTEROP_REPORT=str(report), YUIATLAS_INTEROP_OUT=str(work / "gradle-out"))
        if args.isolate_build:
            env["YUIATLAS_INTEROP_ISOLATE_BUILD"] = "1"
        cmd = [str(REPO / "gradlew"), "-I", str(INIT), ":core:test", "--no-configuration-cache", "--no-build-cache",
               "--console=plain"] + args.gradle_arg
        info("running Kotlin oracle: " + " ".join(cmd))
        g = subprocess.run(cmd, cwd=REPO, env=env)
        check(g.returncode == 0, f"Kotlin oracle (gradle) failed with exit status {g.returncode}")
        if report.exists():
            assert_report(json.loads(report.read_text()), args, interrupted)
        else:
            check(False, "oracle wrote no report.json")
    else:
        info("--skip-gradle: Kotlin oracle NOT run")

    if failures:
        print(f"\n{len(failures)} FAILURE(S):", file=sys.stderr)
        for f in failures:
            print(" - " + f, file=sys.stderr)
        info(f"work dir kept: {work}")
        return 1
    if not args.work:
        shutil.rmtree(work, ignore_errors=True)
    info("ALL PASSED")
    return 0


def assert_report(report, args, interrupted):
    by = {s["name"]: s for s in report["steps"]}
    for s in report["steps"]:
        check(s.get("ok"), f"oracle step {s['name']}: {s.get('mismatch_count')} mismatch(es): {s.get('mismatches', [])[:5]}")
        if s["mode"] in ("exact", "allow_stale") and not s.get("skipped"):
            check(s.get("compared_superchunks", 0) > 0 and s.get("compared_sections", 0) > 0 and s.get("compared_lod_cells", 0) > 0,
                  f"oracle step {s['name']}: vacuous comparison {({k: s.get(k) for k in ('compared_superchunks', 'compared_sections', 'compared_lod_cells')})}")

    s0 = by.get("s0-full")
    if s0 and "coverage" in s0:
        info(f"Kotlin full-scan comparison: {s0['compared_superchunks']} superchunks, {s0['compared_sections']} sections, {s0['compared_lod_cells']} LOD1–4 cells")
        cov = s0["coverage"]
        tag = "FIXTURE COVERAGE"
        for st in REQUIRED_LOD0_STATES:
            check(st in cov["lod0_states"], f"{tag}: reference LOD0 lacks {st}")
        for st in REQUIRED_BIOMES:
            check(st in cov["lod0_biomes"], f"{tag}: reference LOD0 lacks biome {st}")
        for st in BURIED_STATES:
            check(st in s0.get("buried_states", []), f"{tag}: {st} is not a buried (source-only) state in the reference")
            check(st not in cov["lod0_states"] and st not in cov["lod_states"], f"{tag}: buried state {st} was emitted")
            check(st in s0["rust_palette_states"], f"Rust palette lacks buried state {st}")
        check(GHOST_STATE not in s0["rust_palette_states"], "Rust palette contains a state of a skipped proto-chunk")
        check(cov["negative_scx"] > 0 and cov["negative_scz"] > 0, f"{tag}: no negative superchunk coordinates")
        check(sorted(cov["shards"]) == sorted(["-2,0", "-1,-1", "-1,0", "0,-1", "0,0", "1,0"]), f"{tag}: shards {cov['shards']}")
        check(cov["high_sections"] > 0 and cov["max_height"] >= 300, f"{tag}: no high-altitude build (max_height={cov['max_height']})")
        check(cov["negative_height_cells"] > 0, f"{tag}: no negative LOD heights")
        check(cov.get("underlay_records", 0) > 0 and s0.get("compared_underlay_records", 0) > 0,
              f"{tag}: no floating LOD1-4 underlay record was produced/compared")
        check(cov["sky0_voxels"] > 0 and cov["sky0_voxels_with_block_light"] > 0, f"{tag}: no dark (sky 0) voxels / block-light-only voxels")
        check(s0.get("buried_missing_in_rust", 1) == 0, "buried states missing from the Rust palette")
    s2 = by.get("s2-modify")
    if s2:
        outside = [k for k in s2.get("changed_keys", []) if not (0 <= int(k.split(",")[0]) < 8 and 0 <= int(k.split(",")[1]) < 8)]
        check(outside, "FIXTURE COVERAGE: modifying r.0.0 changed no superchunk of a neighbouring region (neighbour effect untested)")
    s3 = by.get("s3-delete")
    if s3:
        check(s3.get("changed_keys"), "FIXTURE COVERAGE: deleting r.0.-1 changed no remaining superchunk (neighbour effect untested)")
        check(s3.get("removed_keys"), "FIXTURE COVERAGE: deleting r.0.-1 removed no superchunk")
        if not args.strict_delete:
            info(f"s3: stale superchunks kept for the deleted region: {len(s3.get('stale_keys', []))}")
    s4 = by.get("s4-corrupt")
    if s4:
        check(s4.get("withheld_kept_previous", 0) >= 1, "FIXTURE COVERAGE: no previously rendered superchunk was guarded by the corrupt chunk")


if __name__ == "__main__":
    sys.exit(main())
