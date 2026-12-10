//! Test-only NBT / LZ4-block / Anvil writers (Rust mirror of `McaTestWriter` / `NbtWriter`).

use std::{
    io::Write,
    path::{Path, PathBuf},
};

use flate2::Compression;

use super::codec::{GZIP, LZ4, LZ4_SEED, NONE, ZLIB};
use super::nbt;

#[derive(Clone)]
pub enum T {
    Byte(i8),
    Short(i16),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    Bytes(Vec<u8>),
    Str(String),
    List(u8, Vec<T>),
    Comp(Vec<(String, T)>),
    Ints(Vec<i32>),
    Longs(Vec<i64>),
}

impl T {
    pub fn comp(entries: Vec<(&str, T)>) -> T {
        T::Comp(
            entries
                .into_iter()
                .map(|(k, v)| (k.to_string(), v))
                .collect(),
        )
    }

    pub fn str(s: &str) -> T {
        T::Str(s.to_string())
    }

    fn ty(&self) -> u8 {
        match self {
            T::Byte(_) => nbt::BYTE,
            T::Short(_) => nbt::SHORT,
            T::Int(_) => nbt::INT,
            T::Long(_) => nbt::LONG,
            T::Float(_) => nbt::FLOAT,
            T::Double(_) => nbt::DOUBLE,
            T::Bytes(_) => nbt::BYTE_ARRAY,
            T::Str(_) => nbt::STRING,
            T::List(..) => nbt::LIST,
            T::Comp(_) => nbt::COMPOUND,
            T::Ints(_) => nbt::INT_ARRAY,
            T::Longs(_) => nbt::LONG_ARRAY,
        }
    }

    fn write(&self, o: &mut Vec<u8>) {
        match self {
            T::Byte(v) => o.push(*v as u8),
            T::Short(v) => o.extend(v.to_be_bytes()),
            T::Int(v) => o.extend(v.to_be_bytes()),
            T::Long(v) => o.extend(v.to_be_bytes()),
            T::Float(v) => o.extend(v.to_be_bytes()),
            T::Double(v) => o.extend(v.to_be_bytes()),
            T::Bytes(v) => {
                o.extend((v.len() as i32).to_be_bytes());
                o.extend(v);
            }
            T::Str(s) => write_utf(o, s),
            T::List(et, items) => {
                o.push(*et);
                o.extend((items.len() as i32).to_be_bytes());
                for i in items {
                    assert_eq!(i.ty(), *et, "heterogeneous test list");
                    i.write(o);
                }
            }
            T::Comp(entries) => {
                for (k, v) in entries {
                    o.push(v.ty());
                    write_utf(o, k);
                    v.write(o);
                }
                o.push(nbt::END);
            }
            T::Ints(v) => {
                o.extend((v.len() as i32).to_be_bytes());
                v.iter().for_each(|x| o.extend(x.to_be_bytes()));
            }
            T::Longs(v) => {
                o.extend((v.len() as i32).to_be_bytes());
                v.iter().for_each(|x| o.extend(x.to_be_bytes()));
            }
        }
    }
}

/// Java `DataOutput.writeUTF` (modified UTF-8).
fn write_utf(o: &mut Vec<u8>, s: &str) {
    let mut b = Vec::new();
    for u in s.encode_utf16() {
        match u {
            1..=0x7F => b.push(u as u8),
            0 | 0x80..=0x7FF => b.extend([0xC0 | (u >> 6) as u8, 0x80 | (u & 0x3F) as u8]),
            _ => b.extend([
                0xE0 | (u >> 12) as u8,
                0x80 | ((u >> 6) & 0x3F) as u8,
                0x80 | (u & 0x3F) as u8,
            ]),
        }
    }
    o.extend((b.len() as u16).to_be_bytes());
    o.extend(b);
}

/// Named root tag with an empty name.
pub fn encode_named(root: &T) -> Vec<u8> {
    let mut o = vec![root.ty()];
    write_utf(&mut o, "");
    root.write(&mut o);
    o
}

pub fn encode(root: &T) -> Vec<u8> {
    encode_named(root)
}

pub fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

/// `PackedIndices.pack` (non-spanning).
pub fn pack(values: &[u32], bits: u32) -> Vec<i64> {
    let per = 64 / bits as usize;
    let mask = (1u64 << bits) - 1;
    let mut out = vec![0u64; values.len().div_ceil(per)];
    for (i, &v) in values.iter().enumerate() {
        out[i / per] |= (v as u64 & mask) << ((i % per) as u32 * bits);
    }
    out.into_iter().map(|v| v as i64).collect()
}

/// `PackedIndices.packSpanning` (1.13–1.15).
pub fn pack_spanning(values: &[u32], bits: u32) -> Vec<i64> {
    let mask = (1u64 << bits) - 1;
    let mut out = vec![0u64; (values.len() * bits as usize).div_ceil(64)];
    for (i, &v) in values.iter().enumerate() {
        let v = v as u64 & mask;
        let bit = i * bits as usize;
        let (wi, shift) = (bit >> 6, (bit & 63) as u32);
        out[wi] |= v << shift;
        if shift + bits > 64 {
            out[wi + 1] |= v >> (64 - shift);
        }
    }
    out.into_iter().map(|v| v as i64).collect()
}

/// `LZ4BlockOutputStream(out, blockSize)` framing: RAW blocks when LZ4 does not shrink the data.
pub fn lz4_java_stream(data: &[u8], block_size: usize) -> Vec<u8> {
    let level = (32 - ((block_size - 1) as u32).leading_zeros()).saturating_sub(10) as u8;
    let mut o = Vec::new();
    let header = |o: &mut Vec<u8>, method: u8, c: usize, n: usize, check: u32| {
        o.extend_from_slice(b"LZ4Block");
        o.push(method | level);
        o.extend((c as i32).to_le_bytes());
        o.extend((n as i32).to_le_bytes());
        o.extend(check.to_le_bytes());
    };
    for block in data.chunks(block_size) {
        let check = xxhash_rust::xxh32::xxh32(block, LZ4_SEED) & 0x0FFF_FFFF;
        let c = lz4_flex::block::compress(block);
        if c.len() >= block.len() {
            header(&mut o, 0x10, block.len(), block.len(), check);
            o.extend_from_slice(block);
        } else {
            header(&mut o, 0x20, c.len(), block.len(), check);
            o.extend_from_slice(&c);
        }
    }
    header(&mut o, 0x10, 0, 0, 0);
    o
}

pub fn compress(codec: u8, raw: &[u8]) -> Vec<u8> {
    match codec {
        GZIP => {
            let mut e = flate2::write::GzEncoder::new(Vec::new(), Compression::default());
            e.write_all(raw).unwrap();
            e.finish().unwrap()
        }
        ZLIB => {
            let mut e = flate2::write::ZlibEncoder::new(Vec::new(), Compression::default());
            e.write_all(raw).unwrap();
            e.finish().unwrap()
        }
        NONE => raw.to_vec(),
        LZ4 => lz4_java_stream(raw, 1 << 16),
        _ => panic!("unsupported codec {codec}"),
    }
}

pub enum Entry {
    /// Already-compressed payload with its compression byte; `external` writes `c.<x>.<z>.mcc`.
    Chunk {
        payload: Vec<u8>,
        codec: u8,
        external: bool,
    },
    /// Raw location override. `sector_offset < 0` places `bytes` (written verbatim, sector padded) next.
    Raw {
        sector_offset: i32,
        sector_count: u8,
        bytes: Option<Vec<u8>>,
    },
}

pub fn chunk(codec: u8, nbt: &[u8]) -> Entry {
    Entry::Chunk {
        payload: compress(codec, nbt),
        codec,
        external: false,
    }
}

/// Writes `r.<rx>.<rz>.mca` (plus `.mcc` files) into `dir`.
pub fn write_region(dir: &Path, rx: i32, rz: i32, entries: Vec<((u8, u8), Entry)>) -> PathBuf {
    let mut locations = [0u32; 1024];
    let mut body = Vec::new();
    let mut next = 2u32;
    let mut raws = Vec::new();
    for ((lx, lz), e) in entries {
        let index = lx as usize + lz as usize * 32;
        match e {
            Entry::Raw { .. } => raws.push((index, e)),
            Entry::Chunk {
                payload,
                codec,
                external,
            } => {
                let (data, ty) = if external {
                    let name = format!("c.{}.{}.mcc", rx * 32 + lx as i32, rz * 32 + lz as i32);
                    std::fs::write(dir.join(name), &payload).unwrap();
                    (Vec::new(), codec | 0x80)
                } else {
                    (payload, codec)
                };
                let mut c = ((data.len() + 1) as i32).to_be_bytes().to_vec();
                c.push(ty);
                c.extend(data);
                let sectors = c.len().div_ceil(4096);
                c.resize(sectors * 4096, 0);
                body.extend(c);
                locations[index] = (next << 8) | sectors as u32;
                next += sectors as u32;
            }
        }
    }
    for (index, e) in raws {
        let Entry::Raw {
            sector_offset,
            sector_count,
            bytes,
        } = e
        else {
            unreachable!()
        };
        let offset = if sector_offset < 0 {
            next
        } else {
            sector_offset as u32
        };
        locations[index] = (offset << 8) | sector_count as u32;
        if let Some(mut b) = bytes {
            let sectors = b.len().div_ceil(4096);
            b.resize(sectors * 4096, 0);
            body.extend(b);
            next += sectors as u32;
        }
    }
    let mut file = Vec::with_capacity(8192 + body.len());
    locations.iter().for_each(|l| file.extend(l.to_be_bytes()));
    file.resize(8192, 0);
    file.extend(body);
    let path = dir.join(format!("r.{rx}.{rz}.mca"));
    std::fs::write(&path, file).unwrap();
    path
}
