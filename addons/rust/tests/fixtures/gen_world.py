#!/usr/bin/env python3
"""Deterministic synthetic Anvil (.mca) world generator for the Rust scanner acceptance tests.

Pure Python 3 standard library (no pip, no network, no Cargo dependency).

    gen_world.py <world_dir> <stage>

Stages mutate ``<world_dir>/region`` in place (so incremental scans see the *same path*):

    v1     create the main fixture world (7 region files, see MAIN_REGIONS)
    v2     rewrite r.0.0.mca: fill the pit next to region r.-1.0 (changes the NEIGHBOUR's output),
           add an exposed gold block and a new buried state
    v3     delete r.0.-1.mca (neighbours r.0.0 / r.-1.-1 gain exposed faces towards the missing chunks)
    v4     corrupt one chunk of r.8.0.mca (a damaged .mca must never overwrite a complete earlier render)
    bulk1  create the "bulk" world (3 small regions in separate shards, used for interrupt/kill tests)
    bulk2  rewrite every bulk region with a one-block change per region
    hall   create the "hall" world: chunks whose block entities alone exceed 64 MiB decompressed
    hall0  the same world without block entities (must render identically)
    list   print the stages and expected shard layout as JSON (no files written)

The main world deliberately covers:
  * negative region/chunk/superchunk coordinates and floorDiv sharding (shards -2..1 on X, -1..0 on Z),
    including the shard boundary scX 63|64 between r.7.0 and r.8.0;
  * high-altitude floating build (sections up to Y=20, y=304..323) with open sky beneath;
  * underwater dark zone (sky-light array missing below the water, sea bed lit only by block light);
  * mixed biome grids (packed 4x4x4 data), bare/compound/namespaced biome names, biome-less sections;
  * heterogeneous palette encodings: {Name,Properties}, {id,properties}, {"":name}, bare strings,
    integer property values; legacy 1.13-1.17 Level.Sections (non-spanning and spanning packing);
  * compression 1 (gzip), 2 (zlib), 3 (none), 4 (LZ4Block, raw blocks) and external .mcc chunks;
  * proto-chunk (skipped, its states must NOT reach the palette), NBT position != file slot;
  * buried states (never emitted, yet part of the global palette), bubble_column (= air),
    packed_ice / blue_ice (opaque), negative LOD heights.
"""
import gzip
import json
import os
import struct
import sys
import time
import zlib
from pathlib import Path

AIR = "minecraft:air"
STONE = "minecraft:stone"
GRASS = "minecraft:grass_block[snowy=false]"
WATER = "minecraft:water[level=0]"
M64 = (1 << 64) - 1

# --------------------------------------------------------------------------------------------
# NBT writer
# --------------------------------------------------------------------------------------------


class Tag:
    __slots__ = ("t", "v", "e")

    def __init__(self, t, v, e=0):
        self.t, self.v, self.e = t, v, e


def Byte(v): return Tag(1, v)
def Int(v): return Tag(3, v)
def Str(v): return Tag(8, v)
def ByteArray(b): return Tag(7, bytes(b))
def LongArray(values): return Tag(12, list(values))
def NList(elem_type, items): return Tag(9, list(items), elem_type)


def _string(out, s):
    b = s.encode("utf-8")
    out += struct.pack(">H", len(b)) + b


def _payload(out, t, v, e=0):
    if t == 1:
        out += struct.pack(">b", v)
    elif t == 3:
        out += struct.pack(">i", v)
    elif t == 7:
        out += struct.pack(">i", len(v)) + v
    elif t == 8:
        _string(out, v)
    elif t == 9:
        out += struct.pack(">bi", e, len(v))
        for item in v:
            if isinstance(item, Tag):
                _payload(out, item.t, item.v, item.e)
            else:
                _payload(out, 10, item)
    elif t == 10:
        for k, val in v.items():
            if isinstance(val, dict):
                out.append(10)
                _string(out, k)
                _payload(out, 10, val)
            else:
                out.append(val.t)
                _string(out, k)
                _payload(out, val.t, val.v, val.e)
        out.append(0)
    elif t == 12:
        signed = [((x + (1 << 63)) & M64) - (1 << 63) for x in v]
        out += struct.pack(">i", len(signed)) + struct.pack(">%dq" % len(signed), *signed)
    else:
        raise ValueError(t)


def encode_root(compound):
    out = bytearray([10])
    _string(out, "")
    _payload(out, 10, compound)
    return bytes(out)


# --------------------------------------------------------------------------------------------
# Packed indices
# --------------------------------------------------------------------------------------------


def pack_nonspanning(values, bits):
    per = 64 // bits
    out = [0] * ((len(values) + per - 1) // per)
    for i, v in enumerate(values):
        out[i // per] |= v << ((i % per) * bits)
    return out


def pack_spanning(values, bits):
    out = [0] * ((len(values) * bits + 63) // 64)
    for i, v in enumerate(values):
        bi = i * bits
        w, s = bi >> 6, bi & 63
        out[w] |= (v << s) & M64
        if s + bits > 64:
            out[w + 1] |= v >> (64 - s)
    return out


# --------------------------------------------------------------------------------------------
# Palette entry encodings
# --------------------------------------------------------------------------------------------


def split_state(state):
    if "[" not in state:
        return state, {}
    name, rest = state.split("[", 1)
    props = {}
    for kv in rest.rstrip("]").split(","):
        k, v = kv.split("=", 1)
        props[k] = v
    return name, props


def block_entry(state, fmt):
    name, props = split_state(state)
    if fmt == "string":
        if not props and name.startswith("minecraft:"):
            return Str(name[len("minecraft:"):])  # namespace-less shorthand
        return Str(state)
    d = {}
    if fmt == "id_props":
        d["id"] = Str(name)
        if props:
            d["properties"] = {k: Str(v) for k, v in reversed(list(props.items()))}
    elif fmt == "empty_key":
        d[""] = Str(name)
        if props:
            d["Properties"] = {k: Str(v) for k, v in props.items()}
    elif fmt == "props_int":
        d["Name"] = Str(name)
        if props:
            d["Properties"] = {k: (Int(int(v)) if v.isdigit() else Str(v)) for k, v in props.items()}
    else:  # name_props
        d["Name"] = Str(name)
        if props:
            d["Properties"] = {k: Str(v) for k, v in props.items()}
    return d


def block_palette_list(palette, fmt):
    entries = [block_entry(s, fmt) for s in palette]
    if fmt == "string":
        return NList(8, entries)
    return NList(10, entries)


def biome_palette_list(palette, biome_fmt):
    if biome_fmt == "compound":
        return NList(10, [{"": Str(b)} for b in palette])
    if biome_fmt == "bare":
        return NList(8, [Str(b[len("minecraft:"):] if b.startswith("minecraft:") else b) for b in palette])
    return NList(8, [Str(b) for b in palette])


def nibbles(fn):
    out = bytearray(2048)
    for y in range(16):
        for z in range(16):
            for x in range(16):
                i = (y * 16 + z) * 16 + x
                v = fn(x, y, z) & 15
                if i & 1:
                    out[i >> 1] |= v << 4
                else:
                    out[i >> 1] |= v
    return bytes(out)


# --------------------------------------------------------------------------------------------
# Sections / chunks
# --------------------------------------------------------------------------------------------


class Section:
    def __init__(self, y):
        self.y = y
        self.uniform = AIR
        self.cells = None
        self.biome_uniform = "minecraft:plains"
        self.biome_cells = None
        self.no_biomes = False
        self.sky = None
        self.block = None
        self._cache = {}

    def set(self, x, ly, z, state):
        if self.cells is None:
            self.cells = [self.uniform] * 4096
        self.cells[(ly * 16 + z) * 16 + x] = state
        self._cache.clear()

    def get(self, x, ly, z):
        return self.uniform if self.cells is None else self.cells[(ly * 16 + z) * 16 + x]

    def block_palette(self):
        if self.cells is None:
            return [self.uniform], None
        pal, idx, vals = [], {}, []
        for s in self.cells:
            i = idx.get(s)
            if i is None:
                i = idx[s] = len(pal)
                pal.append(s)
            vals.append(i)
        return (pal, None) if len(pal) == 1 else (pal, vals)

    def biome_palette(self):
        if self.biome_cells is None:
            return [self.biome_uniform], None
        pal, idx, vals = [], {}, []
        for s in self.biome_cells:
            i = idx.get(s)
            if i is None:
                i = idx[s] = len(pal)
                pal.append(s)
            vals.append(i)
        return (pal, None) if len(pal) == 1 else (pal, vals)

    def to_nbt(self, fmt, biome_fmt, legacy):
        key = (fmt, biome_fmt, legacy)
        hit = self._cache.get(key)
        if hit is not None:
            return hit
        pal, vals = self.block_palette()
        d = {"Y": Byte(self.y)}
        if legacy:
            d["Palette"] = block_palette_list(pal, "name_props")
            if vals is None:
                vals = [0] * 4096
            bits = max(4, (len(pal) - 1).bit_length())
            d["BlockStates"] = LongArray((pack_spanning if legacy == "1.15" else pack_nonspanning)(vals, bits))
        else:
            bs = {"palette": block_palette_list(pal, fmt)}
            if vals is not None:
                bits = max(4, (len(pal) - 1).bit_length())
                bs["data"] = LongArray(pack_nonspanning(vals, bits))
            d["block_states"] = bs
            if not self.no_biomes:
                bpal, bvals = self.biome_palette()
                bd = {"palette": biome_palette_list(bpal, biome_fmt)}
                if bvals is not None:
                    bd["data"] = LongArray(pack_nonspanning(bvals, max(1, (len(bpal) - 1).bit_length())))
                d["biomes"] = bd
        if self.block is not None:
            d["BlockLight"] = ByteArray(self.block)
        if self.sky is not None:
            d["SkyLight"] = ByteArray(self.sky)
        self._cache[key] = d
        return d


class Chunk:
    def __init__(self, cx, cz, *, fmt="name_props", biome_fmt="full", legacy=None, comp="zlib",
                 status="minecraft:full", min_sy=-4, max_sy=3, nbt_pos=None, dv=None):
        self.cx, self.cz = cx, cz
        self.fmt, self.biome_fmt, self.legacy, self.comp, self.status = fmt, biome_fmt, legacy, comp, status
        self.nbt_pos = nbt_pos
        self.block_entities = None
        self.dv = dv or (3955 if not legacy else (2586 if legacy == "1.16" else 2230))
        self.sections = {sy: Section(sy) for sy in range(min_sy, max_sy + 1)}
        self.min_sy = min_sy

    def get(self, x, y, z):
        return self.sections[y >> 4].get(x, y & 15, z)

    def set(self, x, y, z, state):
        self.sections[y >> 4].set(x, y & 15, z, state)

    def fill(self, x0, x1, y0, y1, z0, z1, state):
        for sy in range(y0 >> 4, (y1 >> 4) + 1):
            sec = self.sections[sy]
            ly0, ly1 = max(y0, sy * 16) - sy * 16, min(y1, sy * 16 + 15) - sy * 16
            if (x0, x1, z0, z1, ly0, ly1) == (0, 15, 0, 15, 0, 15):
                sec.uniform, sec.cells = state, None
                sec._cache.clear()
                continue
            for ly in range(ly0, ly1 + 1):
                for z in range(z0, z1 + 1):
                    for x in range(x0, x1 + 1):
                        sec.set(x, ly, z, state)

    def light(self, sy, sky=None, block=None):
        sec = self.sections[sy]
        if sky is not None:
            sec.sky = nibbles(lambda x, y, z: sky(x, sy * 16 + y, z))
        if block is not None:
            sec.block = nibbles(lambda x, y, z: block(x, sy * 16 + y, z))
        sec._cache.clear()

    def biomes(self, sy, fn):
        sec = self.sections[sy]
        sec.biome_cells = [fn(cx4, cy4, cz4) for cy4 in range(4) for cz4 in range(4) for cx4 in range(4)]
        sec._cache.clear()

    def biome_all(self, name):
        for sec in self.sections.values():
            sec.biome_uniform, sec.biome_cells = name, None
            sec._cache.clear()

    def no_biomes(self, *sys_):
        for sy in sys_:
            self.sections[sy].no_biomes = True
            self.sections[sy]._cache.clear()

    def flat(self, ground=63):
        lo = 0 if self.legacy else -64
        self.fill(0, 15, lo, ground - 1, 0, 15, STONE)
        self.fill(0, 15, ground, ground, 0, 15, GRASS)
        return self

    def root(self):
        secs = [self.sections[sy].to_nbt(self.fmt, self.biome_fmt, self.legacy) for sy in sorted(self.sections)]
        px, pz = self.nbt_pos if self.nbt_pos else (self.cx, self.cz)
        extra = {}
        if self.block_entities is not None:
            extra["TileEntities" if self.legacy else "block_entities"] = NList(10, self.block_entities)
        if self.legacy:
            return {
                "DataVersion": Int(self.dv),
                "Level": {**extra, "xPos": Int(px), "zPos": Int(pz), "Status": Str("full" if self.status.endswith("full") else self.status),
                          "Sections": NList(10, secs)},
            }
        return {**extra, "DataVersion": Int(self.dv), "xPos": Int(px), "zPos": Int(pz), "yPos": Int(self.min_sy),
                "Status": Str(self.status), "sections": NList(10, secs)}


# --------------------------------------------------------------------------------------------
# Compression and region files
# --------------------------------------------------------------------------------------------


def xxh32(data, seed=0):
    P1, P2, P3, P4, P5 = 2654435761, 2246822519, 3266489917, 668265263, 374761393
    M = 0xFFFFFFFF

    def rotl(x, r):
        return ((x << r) | (x >> (32 - r))) & M

    n, i = len(data), 0
    if n >= 16:
        v = [(seed + P1 + P2) & M, (seed + P2) & M, seed & M, (seed - P1) & M]
        while i <= n - 16:
            for k in range(4):
                (lane,) = struct.unpack_from("<I", data, i + 4 * k)
                v[k] = (rotl((v[k] + lane * P2) & M, 13) * P1) & M
            i += 16
        h = (rotl(v[0], 1) + rotl(v[1], 7) + rotl(v[2], 12) + rotl(v[3], 18)) & M
    else:
        h = (seed + P5) & M
    h = (h + n) & M
    while i <= n - 4:
        (lane,) = struct.unpack_from("<I", data, i)
        h = (rotl((h + lane * P3) & M, 17) * P4) & M
        i += 4
    while i < n:
        h = (rotl((h + data[i] * P5) & M, 11) * P1) & M
        i += 1
    h ^= h >> 15
    h = (h * P2) & M
    h ^= h >> 13
    h = (h * P3) & M
    h ^= h >> 16
    return h


def lz4_block_stream(raw):
    """lz4-java LZ4BlockOutputStream framing using RAW (0x10) blocks: no LZ4 codec needed to write."""
    out = bytearray()
    step = 1 << 20
    for off in range(0, len(raw), step):
        blk = raw[off:off + step]
        level = max(0, (len(blk) - 1).bit_length() - 10)
        out += b"LZ4Block" + bytes([0x10 | level]) + struct.pack("<iii", len(blk), len(blk), xxh32(blk, 0x9747B28C) & 0x0FFFFFFF) + blk
    out += b"LZ4Block" + bytes([0x10]) + struct.pack("<iii", 0, 0, 0)
    return bytes(out)


def compress(comp, raw):
    if comp == "zlib":
        return 2, zlib.compress(raw, 6)
    if comp == "gzip":
        return 1, gzip.compress(raw, 6, mtime=0)
    if comp == "none":
        return 3, raw
    if comp == "lz4":
        return 4, lz4_block_stream(raw)
    if comp == "external":
        return 2 | 0x80, zlib.compress(raw, 6)
    if comp == "external_none":
        return 3 | 0x80, raw
    raise ValueError(comp)


def write_region(region_dir, rx, rz, chunks):
    region_dir = Path(region_dir)
    region_dir.mkdir(parents=True, exist_ok=True)
    locations = [0] * 1024
    body = bytearray()
    sector = 2
    for ch in chunks:
        lx, lz = ch.cx - rx * 32, ch.cz - rz * 32
        assert 0 <= lx < 32 and 0 <= lz < 32, (rx, rz, ch.cx, ch.cz)
        code, payload = compress(ch.comp, encode_root(ch.root()))
        if code & 0x80:
            (region_dir / f"c.{ch.cx}.{ch.cz}.mcc").write_bytes(payload)
            payload = b""
        rec = struct.pack(">iB", len(payload) + 1, code) + payload
        count = (len(rec) + 4095) // 4096
        body += rec + b"\0" * (count * 4096 - len(rec))
        locations[lx + lz * 32] = (sector << 8) | count
        sector += count
    head = struct.pack(">1024I", *locations) + struct.pack(">1024I", *([1_700_000_000] * 1024))
    path = region_dir / f"r.{rx}.{rz}.mca"
    path.write_bytes(head + bytes(body))
    return path


def bump_mtime(path, step):
    t = time.time() + 60 * step
    os.utime(path, (t, t))


# --------------------------------------------------------------------------------------------
# Main world content
# --------------------------------------------------------------------------------------------

DECOR_A = [
    "minecraft:oak_stairs[facing=east,half=top,shape=straight,waterlogged=false]",
    "minecraft:oak_log[axis=x]",
    "minecraft:rail[shape=east_west,waterlogged=false]",
    "minecraft:lantern[hanging=false,waterlogged=false]",
    "minecraft:oak_fence[east=false,north=true,south=false,waterlogged=false,west=false]",
    "minecraft:glass",
]


def decor(c, states, z=8, y=64, x0=2):
    for i, s in enumerate(states):
        c.set(x0 + i, y, z, s)


def chunk_a(v2):
    c = Chunk(0, 0, max_sy=4, biome_fmt="bare").flat()
    if not v2:
        for y in range(30, 64):  # open pit next to chunk (-1,0): its x=15 column is exposed towards it
            c.set(0, y, 3, AIR)
    # Matched pockets in the shallow depth window, with >16 solid blocks above them.
    # Only the torch-lit pocket should reach the LOD0 payload.
    c.fill(3, 5, 37, 44, 9, 12, AIR)
    c.fill(9, 11, 37, 44, 9, 12, AIR)
    c.set(10, 37, 10, "minecraft:torch")
    c.light(2, block=lambda x, y, z: 10 if 9 <= x <= 11 and 37 <= y <= 44 and 9 <= z <= 12 else 0)
    c.fill(5, 7, 0, 2, 5, 7, AIR)  # sealed cave pocket (culled below the surface threshold)
    c.fill(5, 7, 0, 0, 5, 7, "minecraft:lava[level=0]")
    c.set(8, 10, 8, "minecraft:diamond_ore")                              # buried states
    c.set(9, -30, 9, "minecraft:deepslate_redstone_ore[lit=false]")
    decor(c, DECOR_A)
    if v2:
        c.set(4, 64, 4, "minecraft:gold_block")
        c.set(2, 5, 2, "minecraft:ancient_debris")                        # new buried state in v2
    c.light(3, sky=lambda x, y, z: 15 if y >= 64 else (7 if y == 63 else 0),
            block=lambda x, y, z: (x % 4) if y == 63 else 0)
    c.light(4, sky=lambda x, y, z: 15, block=lambda x, y, z: 5 if x == 3 else 0)
    c.biomes(3, lambda cx4, cy4, cz4: "minecraft:plains" if cx4 < 2 else "minecraft:cherry_grove")
    return c


def chunk_b():
    c = Chunk(1, 0, max_sy=20, fmt="id_props").flat()
    c.fill(2, 13, 304, 323, 2, 13, "minecraft:iron_block")  # 20 thick, open sky beneath: a real floating build
    c.fill(2, 13, 310, 311, 2, 2, "minecraft:glass")
    c.set(2, 306, 7, "minecraft:sea_lantern")
    c.set(7, 303, 7, "minecraft:lantern[hanging=true,waterlogged=false]")
    for sy in range(3, 21):
        c.light(sy, sky=lambda x, y, z, c=c: 15 if (y >= 64 and c.get(x, y, z) == AIR) else 0)
    c.no_biomes(*range(5, 21))  # biome lookup must clamp to the nearest section that has biomes
    return c


def chunk_c():
    c = Chunk(2, 0, max_sy=4)
    c.fill(0, 15, -64, 39, 0, 15, STONE)
    c.fill(0, 15, 40, 40, 0, 15, "minecraft:sand")
    c.fill(0, 15, 41, 62, 0, 15, WATER)
    c.fill(4, 4, 41, 50, 4, 4, "minecraft:kelp[age=5]")
    c.set(5, 41, 5, "minecraft:seagrass")
    c.fill(6, 6, 41, 44, 6, 6, "minecraft:bubble_column[drag=true]")  # treated as air
    c.set(10, 62, 10, "minecraft:packed_ice")
    c.set(11, 62, 10, "minecraft:blue_ice")
    c.set(8, 40, 8, "minecraft:sea_lantern")
    c.light(3, sky=lambda x, y, z: min(15, max(0, y - 47)))   # gradient, sections below have NO SkyLight (dark)
    c.light(4, sky=lambda x, y, z: 15)
    c.light(2, block=lambda x, y, z: 15 if (x, y, z) == (8, 40, 8) else (7 if abs(x - 8) + abs(z - 8) + abs(y - 40) == 1 else 0))
    c.biome_all("minecraft:frozen_ocean")
    c.biomes(2, lambda cx4, cy4, cz4: "minecraft:deep_frozen_ocean" if cx4 < 2 else "minecraft:frozen_ocean")
    return c


def chunk_fmt(cx, cz, fmt, states, biome_fmt="full", biome=None):
    c = Chunk(cx, cz, max_sy=4, fmt=fmt, biome_fmt=biome_fmt).flat()
    decor(c, states)
    if biome:
        c.biome_all(biome)
    return c


def legacy_chunk(cx, cz, kind, comp):
    c = Chunk(cx, cz, legacy=kind, comp=comp, min_sy=0, max_sy=4).flat()
    c.set(3, 64, 3, "minecraft:oak_leaves[distance=7,persistent=false]")
    # 18 entries with air and leaves: exercise 5-bit spanning (1.15) and padded (1.16) rows.
    for x in range(16):
        c.set(x, 64, 11, f"minecraft:redstone_wire[power={x}]")
    return c


def basin(cx, cz):
    c = Chunk(cx, cz, min_sy=-4, max_sy=-2)
    c.fill(0, 15, -64, -22, 0, 15, STONE)
    return c


def tower(cx, cz, xs):
    c = Chunk(cx, cz, max_sy=6).flat()
    c.fill(xs[0], xs[1], 64, 100, 6, 7, STONE)
    return c


def main_regions(v2=False):
    flat = lambda cx, cz, **kw: Chunk(cx, cz, max_sy=3, **kw).flat()
    r = {}
    r[(0, 0)] = [
        chunk_a(v2), chunk_b(), chunk_c(),
        chunk_fmt(0, 1, "empty_key", ["minecraft:cherry_log[axis=z]",
                                      "minecraft:cherry_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]"],
                  biome_fmt="compound"),
        chunk_fmt(0, 2, "string", ["minecraft:birch_log[axis=y]", "minecraft:spruce_planks",
                                   "minecraft:stone_brick_slab[type=bottom,waterlogged=false]"]),
        chunk_fmt(1, 1, "props_int", ["minecraft:redstone_wire[power=7]", "minecraft:wheat[age=5]"],
                  biome_fmt="compound", biome="minecraft:desert"),
        flat(31, 31), flat(0, 31),
    ]
    r[(-1, 0)] = [
        flat(-1, 0),
        legacy_chunk(-2, 0, "1.16", "gzip"),
        legacy_chunk(-3, 0, "1.15", "none"),
        flat(-4, 0, comp="lz4"),
        flat(-5, 0, comp="external"),
        _proto(-6, 0),
        flat(-7, 0, nbt_pos=(999, 999)),
        flat(-8, 0, status="full", fmt="string"),
    ]
    r[(-1, -1)] = [basin(-1, -1), basin(-32, -32)]
    r[(0, -1)] = [flat(0, -1), flat(31, -1)]
    r[(7, 0)] = [tower(255, 0, (14, 15))]
    r[(8, 0)] = [tower(256, 0, (0, 1))]
    r[(-9, 0)] = [flat(-288, 0)]
    return r


def _proto(cx, cz):
    c = Chunk(cx, cz, max_sy=3, status="minecraft:carvers").flat()
    c.set(8, 20, 8, "minecraft:sculk_catalyst[bloom=false]")  # skipped chunk: must never reach the palette
    return c


MAIN_REGIONS = [(0, 0), (-1, 0), (-1, -1), (0, -1), (7, 0), (8, 0), (-9, 0)]
# shard (floorDiv(scX, 64), floorDiv(scZ, 64)) of every superchunk the v1 world produces
EXPECTED_SHARDS_V1 = [(-2, 0), (-1, -1), (-1, 0), (0, -1), (0, 0), (1, 0)]

# --------------------------------------------------------------------------------------------
# Bulk world (kill / interrupt tests): flat 6 regions x 1024 chunks, shared immutable sections
# --------------------------------------------------------------------------------------------

BULK_REGIONS = [(0, 0), (8, 0), (16, 0)]


def _bulk_templates():
    top = Section(3)
    top.cells = [STONE if ((i >> 8) & 15) < 15 else GRASS for i in range(4096)]
    stone = Section(-4)
    stone.uniform = STONE
    return stone, top


def bulk_region(rx, rz, v2):
    stone, top = _bulk_templates()
    chunks = []
    for lz in range(4):
        for lx in range(4):
            cx, cz = rx * 32 + lx, rz * 32 + lz
            c = Chunk(cx, cz, max_sy=4)
            for sy in range(-4, 3):
                c.sections[sy] = stone if sy == -4 else _shared_stone(sy)
            c.sections[3] = top
            if v2 and (lx, lz) == (3, 3):
                c.sections[4] = Section(4)
                c.sections[4].set(5, 0, 5, "minecraft:gold_block")
            chunks.append(c)
    return chunks


_STONES = {}


def _shared_stone(sy):
    s = _STONES.get(sy)
    if s is None:
        s = _STONES[sy] = Section(sy)
        s.uniform = STONE
    return s


# --------------------------------------------------------------------------------------------
# Storage hall: block entities far above the 64 MiB in-memory limit, next to ordinary chunks
# --------------------------------------------------------------------------------------------


def hall_region(with_boxes):
    chunks = [
        chunk_fmt(0, 0, "name_props", DECOR_A),
        legacy_chunk(1, 0, "1.16", "gzip"),
        chunk_fmt(2, 0, "id_props", ["minecraft:shulker_box[facing=up]"], biome="minecraft:desert"),
        chunk_fmt(3, 0, "string", ["minecraft:spruce_planks"]),
    ]
    chunks[2].comp = "external_none"
    if with_boxes:
        items = ByteArray(bytes(i // 512 for i in range(64 * 1024)))
        boxes = [{"id": Str("minecraft:shulker_box"), "Items": items}] * (70 * 16)  # 70 MiB
        for c in chunks[:3]:
            c.block_entities = boxes
    return chunks


# --------------------------------------------------------------------------------------------


def corrupt_chunk(path, lx, lz):
    data = bytearray(Path(path).read_bytes())
    loc = struct.unpack_from(">I", data, 4 * (lx + lz * 32))[0]
    off = (loc >> 8) * 4096
    length = struct.unpack_from(">i", data, off)[0]
    for i in range(off + 5, off + 4 + length):
        data[i] = 0xFF  # not a zlib stream: decompression must fail, the region itself stays well-formed
    Path(path).write_bytes(bytes(data))


def stage(world, name):
    region = Path(world) / "region"
    if name == "v1":
        for (rx, rz), chunks in main_regions().items():
            write_region(region, rx, rz, chunks)
    elif name == "v2":
        write_region(region, 0, 0, main_regions(v2=True)[(0, 0)])
        bump_mtime(region / "r.0.0.mca", 1)
    elif name == "v3":
        (region / "r.0.-1.mca").unlink()
    elif name == "v4":
        corrupt_chunk(region / "r.8.0.mca", 0, 0)
        bump_mtime(region / "r.8.0.mca", 2)
    elif name in ("bulk1", "bulk2"):
        for rx, rz in BULK_REGIONS:
            p = write_region(region, rx, rz, bulk_region(rx, rz, name == "bulk2"))
            bump_mtime(p, 1 if name == "bulk2" else 0)
    elif name in ("hall", "hall0"):
        write_region(region, 0, 0, hall_region(name == "hall"))
    else:
        raise SystemExit(f"unknown stage {name}")


def main(argv):
    if len(argv) == 2 and argv[1] == "list":
        print(json.dumps({"main_regions": MAIN_REGIONS, "expected_shards_v1": EXPECTED_SHARDS_V1,
                          "bulk_regions": BULK_REGIONS}))
        return 0
    if len(argv) != 3:
        print(__doc__)
        return 2
    stage(argv[1], argv[2])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
