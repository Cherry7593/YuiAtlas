//! Streaming Anvil chunk payload decoders (mirrors `RegionReader.decode`).
//!
//! Codecs: 1 GZip (Java `GZIPInputStream` semantics: concatenated members, malformed trailing data
//! ignored), 2 Zlib, 3 none, 4 LZ4 block stream (`net.jpountz.lz4.LZ4BlockInputStream` 1.15 rules,
//! including the 28-bit masked XXHash32 block checksum). 127 (custom) and unknown ids are errors.
//! Decoders never hold more than one block (and its compressed form); callers bound the output (see [`super::prune`]).

use std::io::{self, BufRead, ErrorKind, Read};

use anyhow::{Result, bail};

pub const GZIP: u8 = 1;
pub const ZLIB: u8 = 2;
pub const NONE: u8 = 3;
pub const LZ4: u8 = 4;
pub const CUSTOM: u8 = 127;

/// `RegionReadOptions.maxDecompressedBytes` default: map data kept in memory per chunk.
pub const MAX_DECOMPRESSED: usize = 64 * 1024 * 1024;
/// `RegionReadOptions.maxStreamedBytes` default: total decompressed bytes per chunk (zip-bomb guard).
pub const MAX_STREAMED: u64 = 1024 * 1024 * 1024;

/// Opens a decoder over the compressed payload `src`.
pub fn open<'a>(codec: u8, src: impl BufRead + 'a) -> Result<Box<dyn Read + 'a>> {
    Ok(match codec {
        NONE => Box::new(src),
        GZIP => Box::new(GzipMembers {
            dec: Some(flate2::bufread::GzDecoder::new(src)),
        }),
        ZLIB => Box::new(flate2::bufread::ZlibDecoder::new(src)),
        LZ4 => Box::new(Lz4Blocks {
            src,
            packed: Vec::new(),
            block: Vec::new(),
            pos: 0,
            done: false,
        }),
        CUSTOM => bail!("custom (127) compression is not supported"),
        other => bail!("unknown compression type {other}"),
    })
}

/// Concatenated gzip members; `None` once the last one ended.
struct GzipMembers<R> {
    dec: Option<flate2::bufread::GzDecoder<R>>,
}

impl<R: BufRead> Read for GzipMembers<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while let Some(dec) = &mut self.dec {
            let n = dec.read(buf)?;
            if n > 0 || buf.is_empty() {
                return Ok(n);
            }
            let mut rest = self.dec.take().expect("current member").into_inner();
            if !rest.fill_buf()?.is_empty() {
                // GZIPInputStream.readTrailer: a malformed header after a member is treated as end of stream.
                let next = flate2::bufread::GzDecoder::new(rest);
                self.dec = next.header().is_some().then_some(next);
            }
        }
        Ok(0)
    }
}

const LZ4_MAGIC: &[u8; 8] = b"LZ4Block";
const LZ4_HEADER: usize = 21;
const LZ4_RAW: u8 = 0x10;
const LZ4_LZ4: u8 = 0x20;
const LZ4_LEVEL_BASE: u32 = 10;
/// `LZ4BlockOutputStream.DEFAULT_SEED`.
pub const LZ4_SEED: u32 = 0x9747_B28C;

fn le_i32(b: &[u8]) -> i32 {
    i32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

/// `LZ4Utils.maxCompressedLength`.
fn lz4_max_compressed(n: i64) -> i64 {
    n + n / 255 + 16
}

fn lz4_corrupt(what: impl std::fmt::Display) -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        format!("LZ4 stream is corrupted ({what})"),
    )
}

fn lz4_truncated() -> io::Error {
    io::Error::new(ErrorKind::UnexpectedEof, "LZ4 stream ended prematurely")
}

/// Holds one decoded block, at most `1 << 25` bytes by the format's level field.
struct Lz4Blocks<R> {
    src: R,
    packed: Vec<u8>,
    block: Vec<u8>,
    pos: usize,
    done: bool,
}

impl<R: Read> Lz4Blocks<R> {
    /// Decodes the next block; `false` at the end mark (bytes after it are ignored).
    fn next_block(&mut self) -> io::Result<bool> {
        let mut h = [0u8; LZ4_HEADER];
        self.src.read_exact(&mut h).map_err(|e| match e.kind() {
            ErrorKind::UnexpectedEof => lz4_truncated(),
            _ => e,
        })?;
        if &h[..8] != LZ4_MAGIC {
            return Err(lz4_corrupt("bad magic"));
        }
        let token = h[8];
        let method = token & 0xF0;
        let level = LZ4_LEVEL_BASE + (token & 0x0F) as u32;
        if method != LZ4_RAW && method != LZ4_LZ4 {
            return Err(lz4_corrupt(format_args!("method 0x{method:x}")));
        }
        let compressed = le_i32(&h[9..13]) as i64;
        let original = le_i32(&h[13..17]) as i64;
        let check = le_i32(&h[17..21]);
        if original > 1i64 << level
            || original < 0
            || compressed < 0
            || (original == 0) != (compressed == 0)
            || (method == LZ4_RAW && original != compressed)
            || (method == LZ4_LZ4
                && (compressed >= original || compressed > lz4_max_compressed(original)))
            || (method == LZ4_LZ4 && original > compressed * 255)
        {
            return Err(lz4_corrupt(format_args!(
                "block lengths {compressed}/{original}"
            )));
        }
        if original == 0 {
            if check != 0 {
                return Err(lz4_corrupt("non-zero end-mark checksum"));
            }
            return Ok(false);
        }
        // Raw blocks go straight into `block`, replacing the consumed one.
        let target = if method == LZ4_RAW {
            &mut self.block
        } else {
            &mut self.packed
        };
        target.clear();
        self.src
            .by_ref()
            .take(compressed as u64)
            .read_to_end(target)?;
        if target.len() as i64 != compressed {
            return Err(lz4_truncated());
        }
        if method == LZ4_LZ4 {
            self.block.resize(original as usize, 0);
            let n = lz4_flex::block::decompress_into(&self.packed, &mut self.block)
                .map_err(lz4_corrupt)?;
            if n as i64 != original {
                return Err(lz4_corrupt(format_args!(
                    "block decoded to {n} of {original} bytes"
                )));
            }
        }
        let hash = xxhash_rust::xxh32::xxh32(&self.block, LZ4_SEED) & 0x0FFF_FFFF;
        if hash as i32 != check {
            return Err(lz4_corrupt("checksum mismatch"));
        }
        Ok(true)
    }
}

impl<R: Read> Read for Lz4Blocks<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.done {
            return Ok(0);
        }
        if self.pos == self.block.len() {
            if !self.next_block()? {
                self.done = true;
                return Ok(0);
            }
            self.pos = 0;
        }
        let n = buf.len().min(self.block.len() - self.pos);
        buf[..n].copy_from_slice(&self.block[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::anvil::testutil::{hex, lz4_java_stream};
    use anyhow::Context;
    use flate2::Compression;
    use std::io::Write;

    /// Collects a whole decoded stream, failing once it exceeds `limit`.
    fn decompress(codec: u8, payload: Vec<u8>, limit: usize) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        open(codec, &payload[..])?
            .take(limit as u64 + 1)
            .read_to_end(&mut out)
            .context("decompression failed")?;
        if out.len() > limit {
            bail!("decompressed chunk exceeds {limit} bytes");
        }
        Ok(out)
    }

    /// Bytes produced by `java.util.zip` and `net.jpountz.lz4.LZ4BlockOutputStream(out, 1024)` (lz4-java
    /// 1.15.0) for the same 2278-byte chunk NBT (Java `DataOutputStream`): DataVersion 4440, Status
    /// "minecraft:full", one section Y=-1 with palette [stone, oak_log{axis:y}], 256 longs of
    /// 0x1010101010101010 (4-bit, alternating 0/1) and biome palette ["minecraft:plains"].
    pub const JAVA_LZ4: &str = "4c5a34426c6f636b20b4000000000400000274d005f04d0a000003000b4461746156657273696f6e00001158080006537461747573000e6d696e6563726166743a66756c6c09000873656374696f6e730a0000000101000159ff0a000c626c6f636b5f73746174657309000770616c657474652300a6020800044e616d65000f4a006473746f6e6500190016111900ff1d6f616b5f6c6f670a000a50726f706572746965730800046178697300017900000c00046461746100000100100100ffffff325010101010104c5a34426c6f636b200e0000000004000089f4bf031f100100ffffffea5010101010104c5a34426c6f636b2035000000e600000037595a0d1f100100a4f01f000a000662696f6d657309000770616c65747465080000000100106d696e6563726166743a706c61696e730000004c5a34426c6f636b10000000000000000000000000";
    pub const JAVA_GZIP: &str = "1f8b08000000000000ffedd6410ac2301005d05f156da3a8bd8e6bd72208a22b19eb28a169533a53d0d36b14a4dec1bc65e62799e537c010d33529edb915eb6b203fa418ef94b413cc2b5b73d1d25557d7ceb90ca970a1212606409220393e0d6667e78bf224e10e4b8649438e55f91d19a4186da8622cfa97447dcdf80ef27ee0a93c397f3330dbd637dcaa650931ba5b41f20066185dc2a6e1632ca3288aa228fa3b30189fadaf7efb468a4f33e8fb44e3c8d6124e5fc29ac0b8e6080000";
    pub const JAVA_ZLIB: &str = "789cedd6410ac2301005d05f156da3a8bd8e6bd72208a22b19eb28a169533a53d0d36b14a4dec1bc65e62799e537c010d33529edb915eb6b203fa418ef94b413cc2b5b73d1d25557d7ceb90ca970a1212606409220393e0d6667e78bf224e10e4b8649438e55f91d19a4186da8622cfa97447dcdf80ef27ee0a93c397f3330dbd637dcaa650931ba5b41f20066185dc2a6e1632ca3288aa228fa3b30189fadaf7efb468a4f33e8fb44e3c8d6124e5f63e7be92";
    pub const JAVA_RAW_LEN: usize = 2278;

    fn gz(data: &[u8]) -> Vec<u8> {
        let mut e = flate2::write::GzEncoder::new(Vec::new(), Compression::default());
        e.write_all(data).unwrap();
        e.finish().unwrap()
    }

    fn sample(n: usize) -> Vec<u8> {
        (0..n)
            .map(|i| (i * 7 % 13) as u8 ^ (i / 300) as u8)
            .collect()
    }

    #[test]
    fn java_produced_streams_decode_identically() {
        let lz4 = decompress(LZ4, hex(JAVA_LZ4), MAX_DECOMPRESSED).unwrap();
        let gzip = decompress(GZIP, hex(JAVA_GZIP), MAX_DECOMPRESSED).unwrap();
        let zlib = decompress(ZLIB, hex(JAVA_ZLIB), MAX_DECOMPRESSED).unwrap();
        assert_eq!(lz4.len(), JAVA_RAW_LEN);
        assert_eq!(lz4, gzip);
        assert_eq!(lz4, zlib);
        assert_eq!(&lz4[..3], &[10, 0, 0]);
    }

    #[test]
    fn raw_and_limits() {
        let data = sample(1000);
        assert_eq!(decompress(NONE, data.clone(), 1000).unwrap(), data);
        assert!(decompress(NONE, data.clone(), 999).is_err());
        let z = {
            let mut e = flate2::write::ZlibEncoder::new(Vec::new(), Compression::best());
            e.write_all(&vec![0u8; 100_000]).unwrap();
            e.finish().unwrap()
        };
        assert_eq!(decompress(ZLIB, z.clone(), 100_000).unwrap().len(), 100_000);
        assert!(
            decompress(ZLIB, z, 99_999)
                .unwrap_err()
                .to_string()
                .contains("exceeds")
        );
        let g = gz(&vec![0u8; 100_000]);
        assert!(
            decompress(GZIP, g, 50_000)
                .unwrap_err()
                .to_string()
                .contains("exceeds")
        );
        let l = lz4_java_stream(&vec![0u8; 100_000], 1 << 16);
        assert_eq!(decompress(LZ4, l.clone(), 100_000).unwrap().len(), 100_000);
        assert!(
            decompress(LZ4, l, 70_000)
                .unwrap_err()
                .to_string()
                .contains("exceeds")
        );
    }

    #[test]
    fn unsupported_codecs() {
        assert!(
            decompress(CUSTOM, vec![1], MAX_DECOMPRESSED)
                .unwrap_err()
                .to_string()
                .contains("custom")
        );
        assert!(
            decompress(9, vec![1], MAX_DECOMPRESSED)
                .unwrap_err()
                .to_string()
                .contains("unknown")
        );
        assert!(decompress(0, vec![], MAX_DECOMPRESSED).is_err());
    }

    #[test]
    fn gzip_member_handling_matches_java() {
        let (a, b) = (sample(500), sample(800));
        let mut two = gz(&a);
        two.extend(gz(&b));
        let mut both = a.clone();
        both.extend(&b);
        assert_eq!(
            decompress(GZIP, two, MAX_DECOMPRESSED).unwrap(),
            both,
            "concatenated members"
        );
        let mut garbage = gz(&a);
        garbage.extend_from_slice(b"not a gzip header at all");
        assert_eq!(
            decompress(GZIP, garbage, MAX_DECOMPRESSED).unwrap(),
            a,
            "trailing garbage ignored"
        );
        let good = gz(&a);
        let mut bad_crc = good.clone();
        let n = bad_crc.len();
        bad_crc[n - 8] ^= 1;
        assert!(decompress(GZIP, bad_crc, MAX_DECOMPRESSED).is_err());
        assert!(decompress(GZIP, good[..good.len() - 4].to_vec(), MAX_DECOMPRESSED).is_err());
        assert!(decompress(GZIP, good[..20].to_vec(), MAX_DECOMPRESSED).is_err());
        assert!(decompress(GZIP, vec![], MAX_DECOMPRESSED).is_err());
        assert!(decompress(GZIP, b"plain text".to_vec(), MAX_DECOMPRESSED).is_err());
    }

    #[test]
    fn zlib_corruption() {
        let z = hex(JAVA_ZLIB);
        let mut trailing = z.clone();
        trailing.extend_from_slice(&[1, 2, 3]);
        assert_eq!(
            decompress(ZLIB, trailing, MAX_DECOMPRESSED).unwrap().len(),
            JAVA_RAW_LEN
        );
        assert!(
            decompress(ZLIB, z[..z.len() / 2].to_vec(), MAX_DECOMPRESSED).is_err(),
            "truncated"
        );
        let mut adler = z.clone();
        let n = adler.len();
        adler[n - 1] ^= 0xFF;
        assert!(
            decompress(ZLIB, adler, MAX_DECOMPRESSED).is_err(),
            "adler32 mismatch"
        );
        assert!(decompress(ZLIB, vec![0x78], MAX_DECOMPRESSED).is_err());
    }

    #[test]
    fn lz4_raw_and_compressed_blocks_roundtrip() {
        // Incompressible data forces RAW (0x10) blocks; zeros force LZ4 (0x20) blocks.
        let mut x = 0x9E37_79B9_7F4A_7C15u64;
        let mut data: Vec<u8> = (0..3000)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 32) as u8
            })
            .collect();
        data.extend(vec![0u8; 3000]);
        let stream = lz4_java_stream(&data, 1024);
        let tokens: Vec<u8> = stream
            .windows(8)
            .enumerate()
            .filter(|(_, w)| *w == LZ4_MAGIC)
            .map(|(i, _)| stream[i + 8] & 0xF0)
            .collect();
        assert!(tokens.contains(&LZ4_RAW) && tokens.contains(&LZ4_LZ4));
        assert_eq!(
            decompress(LZ4, stream.clone(), MAX_DECOMPRESSED).unwrap(),
            data
        );
        // Empty input still needs the end mark.
        assert!(
            decompress(LZ4, lz4_java_stream(&[], 64), MAX_DECOMPRESSED)
                .unwrap()
                .is_empty()
        );
        // Trailing bytes after the end mark are ignored.
        let mut trailing = stream;
        trailing.extend_from_slice(b"junk");
        assert_eq!(decompress(LZ4, trailing, MAX_DECOMPRESSED).unwrap(), data);
    }

    #[test]
    fn lz4_corruption_is_rejected() {
        let good = hex(JAVA_LZ4);
        let check = |bytes: Vec<u8>, what: &str| {
            assert!(
                decompress(LZ4, bytes, MAX_DECOMPRESSED).is_err(),
                "{what} accepted"
            );
        };
        check(good[..good.len() - LZ4_HEADER].to_vec(), "missing end mark");
        check(good[..good.len() - 1].to_vec(), "truncated end mark");
        check(good[..40].to_vec(), "truncated block");
        check(vec![], "empty stream");
        let mut magic = good.clone();
        magic[0] = b'X';
        check(magic, "bad magic");
        let mut method = good.clone();
        method[8] = 0x30;
        check(method, "unknown method");
        let mut checksum = good.clone();
        checksum[17] ^= 1;
        check(checksum, "checksum");
        let mut body = good.clone();
        body[LZ4_HEADER + 30] ^= 0x55;
        check(body, "corrupt literal");
        assert_eq!(
            good[8], LZ4_LZ4,
            "first Java block: LZ4 method, level 0 (1024-byte blocks)"
        );
        let mut too_big = good.clone();
        too_big[13..17].copy_from_slice(&2048i32.to_le_bytes()); // original > 1 << 10
        check(too_big, "block above level size");
        let mut end_check = good.clone();
        let n = end_check.len();
        end_check[n - 1] = 1;
        check(end_check, "end mark checksum");
        // LZ4 method whose compressed length is not smaller than the original (oversized block).
        let mut oversized = Vec::new();
        oversized.extend_from_slice(LZ4_MAGIC);
        oversized.push(LZ4_LZ4);
        oversized.extend_from_slice(&4i32.to_le_bytes());
        oversized.extend_from_slice(&4i32.to_le_bytes());
        oversized.extend_from_slice(&0i32.to_le_bytes());
        oversized.extend_from_slice(&[0x40, 1, 2, 3]);
        check(oversized, "oversized LZ4 block");
    }
}
