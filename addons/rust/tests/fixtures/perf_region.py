"""Reproducible, populated Zlib region for the optional Kotlin/Rust pipeline benchmarks."""
import json
import math
import os
import random
import statistics
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import gen_world as g


def terrain(cx, cz):
    rng = random.Random(32 * cz + cx)
    c = g.Chunk(cx, cz, max_sy=19)
    c.fill(0, 15, -64, 47, 0, 15, g.STONE)
    for sy in range(-4, 3):
        for _ in range(24):
            c.set(rng.randrange(16), sy * 16 + rng.randrange(16), rng.randrange(16), "minecraft:iron_ore")
    c.fill(2, 12, 5, 11, 3, 8, g.AIR)
    for z in range(16):
        for x in range(16):
            wx, wz = 16 * cx + x, 16 * cz + z
            y = int(68 + 10 * math.sin(wx / 18) + 8 * math.cos(wz / 23)) + rng.randrange(3)
            for h in range(48, y):
                c.set(x, h, z, g.STONE if h < y - 3 else "minecraft:dirt")
            c.set(x, y, z, g.GRASS if y >= 62 else "minecraft:sand")
            for h in range(y + 1, 63):
                c.set(x, h, z, g.WATER)
            if y > 62 and rng.random() < 0.06:
                c.set(x, y + 1, z, rng.choice(g.DECOR_A))
    if cx % 5 == 1:
        c.fill(0, 15, 120, 121, 4, 10, "minecraft:iron_block")
    for sy in range(3, 6):
        c.light(sy, sky=lambda x, y, z: 15 if c.get(x, y, z) == g.AIR else 0)
        c.biomes(sy, lambda x, y, z: "minecraft:plains" if (x + cx + z) % 7 else "minecraft:forest")
    # Non-map data exercises streaming skips and a less compressible Anvil payload.
    c.block_entities = [{"data": g.ByteArray(rng.randbytes(4096))}]
    return c


def normalized(out):
    # Fresh, verified generation zero: ignore only timestamps and the CRCs that cover them.
    shard = bytearray((out / "s.0.0.vmap").read_bytes())
    index = struct.unpack_from("<Q", shard, 24)[0]
    for slot in (0, 64):
        shard[slot + 44:slot + 48] = shard[slot + 60:slot + 64] = bytes(4)
    for offset in range(index, len(shard), 40):
        shard[offset + 32:offset + 40] = bytes(8)
    return shard, (out / "palette.vpal").read_bytes()


def compare(directory, binaries, level):
    samples = {b: [] for b in binaries}
    reference = None
    for rep in range(6):
        for binary in (binaries if rep % 2 == 0 else reversed(binaries)):
            with tempfile.TemporaryDirectory(dir=directory.parent) as tmp:
                cmd = [binary, "scan", "--json", "--threads", "4", "--dimension", "overworld",
                       "--zstd-level", str(level), "--world-dir", str(directory), "--out-dir", tmp]
                start = time.monotonic()
                with subprocess.Popen(cmd, stdout=subprocess.PIPE) as proc:
                    _, status, usage = os.wait4(proc.pid, 0)
                    elapsed = time.monotonic() - start
                    proc.returncode = os.waitstatus_to_exitcode(status)
                    if proc.returncode or json.load(proc.stdout)["superchunks_written"] != 64:
                        raise RuntimeError(f"unexpected scan result: {cmd}")
                if rep == 0:
                    subprocess.run([binary, "verify", "--dir", tmp], check=True)
                    image = normalized(Path(tmp))
                    if reference is not None and reference != image:
                        raise RuntimeError("palette or normalized shard differs")
                    reference = image
                else:
                    rss = usage.ru_maxrss / (1048576 if sys.platform == "darwin" else 1024)
                    samples[binary].append((elapsed, rss, usage.ru_utime + usage.ru_stime))
    for binary, values in samples.items():
        wall, rss, cpu = zip(*values)
        print(f"{binary} zstd={level} bytes={sum(map(len, reference))} "
              f"wall={statistics.median(wall):.6f}s cpu={statistics.median(cpu):.6f}s "
              f"peak={max(rss):.2f}MiB", flush=True)


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    if len(sys.argv) == 2:
        directory.mkdir(parents=True, exist_ok=False)
        print(g.write_region(directory, 0, 0, (terrain(x, z) for z in range(32) for x in range(32))))
    else:
        for compression in (3, 19):
            compare(directory, sys.argv[2:], compression)
