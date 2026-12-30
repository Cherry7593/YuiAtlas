//! Streaming chunk NBT filter (mirrors `core/nbt/ChunkNbtFilter.kt`).
//!
//! Copies only the fields the map parser reads ([`super::parse::MAP_FIELDS`], at the root and inside
//! `Level`) from a decompressed stream into memory. Everything else (block entities, entities,
//! structures, heightmaps, ...) is still validated structurally, but is dropped as it streams by, so a
//! chunk holding a huge storage hall costs no more memory than an empty one.
//!
//! Two independent bounds replace the former whole-chunk limit: [`Limits::retained`] caps the bytes kept
//! in memory and [`Limits::streamed`] caps the total decompressed bytes, i.e. the time a bomb can burn.

use std::io::{ErrorKind, Read};

use anyhow::{Context, Result, bail};

use super::nbt::{
    BYTE, BYTE_ARRAY, COMPOUND, DOUBLE, END, FLOAT, INT, INT_ARRAY, LIST, LONG, LONG_ARRAY, SHORT,
    STRING, check_depth, decode_mutf8, min_payload_size, type_name, validate_mutf8,
};
use super::parse::{LEVEL, MAP_FIELDS};

/// Must hold one compound entry header: type byte, u16 length and a maximal (65535 byte) key.
const BUFFER: usize = 128 * 1024;

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Bytes of map data kept in memory.
    pub retained: usize,
    /// Total decompressed bytes read, including skipped fields and trailing data.
    pub streamed: u64,
}

/// Which compound the walker is in; fields are filtered only in the first two.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Root,
    Level,
    Inner,
}

/// Returns a complete NBT document holding only the map fields. The stream is always read to its end, so
/// checksum and end-mark errors of the codec are reported even though the root tag ended earlier.
pub fn map_fields(src: impl Read, limits: Limits) -> Result<Vec<u8>> {
    // One bounded input window per Rayon worker, never a retained chunk. A fresh
    // walker starts with end == 0 even after a corrupt or truncated predecessor.
    thread_local! {
        static INPUT: std::cell::RefCell<Vec<u8>> = std::cell::RefCell::new(vec![0; BUFFER]);
    }
    INPUT.with_borrow_mut(|buf| filter(src, limits, buf))
}

fn filter(src: impl Read, limits: Limits, buf: &mut [u8]) -> Result<Vec<u8>> {
    let mut w = Walker {
        src,
        buf,
        pos: 0,
        end: 0,
        read: 0,
        limits,
        out: Vec::new(),
    };
    w.need(1)?;
    let ty = w.buf[w.pos];
    w.advance(1, true)?;
    if ty != END {
        w.utf(true)?;
        if ty != COMPOUND {
            bail!("root tag is {}, expected TAG_Compound", type_name(ty));
        }
        w.compound(1, true, Scope::Root)?;
    }
    w.drain()?;
    Ok(w.out)
}

struct Walker<'a, R> {
    src: R,
    buf: &'a mut [u8],
    pos: usize,
    end: usize,
    read: u64,
    limits: Limits,
    out: Vec<u8>,
}

impl<R: Read> Walker<'_, R> {
    /// Stream offset of `pos` (for messages).
    fn offset(&self) -> u64 {
        self.read - (self.end - self.pos) as u64
    }

    /// Appends to the buffer; `false` at the end of the stream.
    fn refill(&mut self) -> Result<bool> {
        let n = loop {
            match self.src.read(&mut self.buf[self.end..]) {
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                r => break r.context("decompression failed")?,
            }
        };
        self.end += n;
        self.read += n as u64;
        if self.read > self.limits.streamed {
            bail!("chunk stream exceeds {} bytes", self.limits.streamed);
        }
        Ok(n > 0)
    }

    /// Makes `n <= BUFFER` contiguous bytes available at `pos`.
    fn need(&mut self, n: usize) -> Result<()> {
        if self.end - self.pos >= n {
            return Ok(());
        }
        self.buf.copy_within(self.pos..self.end, 0);
        self.end -= self.pos;
        self.pos = 0;
        while self.end < n {
            if !self.refill()? {
                bail!(
                    "unexpected end of NBT data at {} (need {n}, have {})",
                    self.offset(),
                    self.end
                );
            }
        }
        Ok(())
    }

    /// Consumes `n` bytes of any size, copying them to the output when `keep` is set.
    fn advance(&mut self, mut n: u64, keep: bool) -> Result<()> {
        while n > 0 {
            if self.pos == self.end {
                self.need(1)?;
            }
            let k = n.min((self.end - self.pos) as u64) as usize;
            if keep {
                if k > self.limits.retained - self.out.len() {
                    bail!(
                        "decompressed chunk exceeds {} bytes of map data",
                        self.limits.retained
                    );
                }
                self.out
                    .extend_from_slice(&self.buf[self.pos..self.pos + k]);
            }
            self.pos += k;
            n -= k as u64;
        }
        Ok(())
    }

    fn drain(&mut self) -> Result<()> {
        loop {
            (self.pos, self.end) = (0, 0);
            if !self.refill()? {
                return Ok(());
            }
        }
    }

    fn utf(&mut self, keep: bool) -> Result<()> {
        self.need(2)?;
        let len = u16::from_be_bytes([self.buf[self.pos], self.buf[self.pos + 1]]) as usize;
        self.need(2 + len)?;
        let at = self.offset() as usize + 2;
        validate_mutf8(&self.buf[self.pos + 2..self.pos + 2 + len], at)?;
        self.advance(2 + len as u64, keep)
    }

    fn array(&mut self, elem: u64, what: &str, keep: bool) -> Result<()> {
        self.need(4)?;
        let n = self.peek_i32(0);
        if n < 0 {
            bail!("negative {what} length {n} at {}", self.offset());
        }
        self.advance(4 + n as u64 * elem, keep)
    }

    fn peek_i32(&self, at: usize) -> i32 {
        let b = &self.buf[self.pos + at..];
        i32::from_be_bytes([b[0], b[1], b[2], b[3]])
    }

    fn payload(&mut self, ty: u8, depth: usize, keep: bool) -> Result<()> {
        match ty {
            BYTE => self.advance(1, keep),
            SHORT => self.advance(2, keep),
            INT | FLOAT => self.advance(4, keep),
            LONG | DOUBLE => self.advance(8, keep),
            BYTE_ARRAY => self.array(1, "byte array", keep),
            STRING => self.utf(keep),
            LIST => self.list(depth + 1, keep),
            COMPOUND => self.compound(depth + 1, keep, Scope::Inner),
            INT_ARRAY => self.array(4, "int array", keep),
            LONG_ARRAY => self.array(8, "long array", keep),
            _ => bail!("unknown tag type {ty} at {}", self.offset()),
        }
    }

    fn list(&mut self, depth: usize, keep: bool) -> Result<()> {
        check_depth(depth)?;
        self.need(5)?;
        let et = self.buf[self.pos];
        let n = self.peek_i32(1);
        if n < 0 {
            bail!("negative list length {n} at {}", self.offset());
        }
        if et == END {
            if n != 0 {
                bail!("list of TAG_End with length {n}");
            }
            return self.advance(5, keep);
        }
        let min = min_payload_size(et)?;
        self.advance(5, keep)?;
        if matches!(et, BYTE..=DOUBLE) {
            return self.advance(n as u64 * min as u64, keep);
        }
        for _ in 0..n {
            self.payload(et, depth, keep)?;
        }
        Ok(())
    }

    fn compound(&mut self, depth: usize, keep: bool, scope: Scope) -> Result<()> {
        check_depth(depth)?;
        loop {
            self.need(1)?;
            let ty = self.buf[self.pos];
            if ty == END {
                return self.advance(1, keep);
            }
            self.need(3)?;
            let len = u16::from_be_bytes([self.buf[self.pos + 1], self.buf[self.pos + 2]]) as usize;
            self.need(3 + len)?;
            let at = self.offset() as usize + 3;
            let key = &self.buf[self.pos + 3..self.pos + 3 + len];
            validate_mutf8(key, at)?;
            let (keep, level) = match scope {
                Scope::Inner => (keep, false),
                _ => {
                    // Decoded like the parser does, so an overlong key can never be parsed but dropped here.
                    let key = decode_mutf8(key);
                    let level = scope == Scope::Root && key == LEVEL;
                    (level || MAP_FIELDS.contains(&key.as_str()), level)
                }
            };
            self.advance(3 + len as u64, keep)?;
            if level && ty == COMPOUND {
                self.compound(depth + 1, keep, Scope::Level)?;
            } else {
                self.payload(ty, depth, keep)?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::anvil::testutil::{T, encode, encode_named};

    const LIMITS: Limits = Limits {
        retained: 1 << 20,
        streamed: 1 << 20,
    };

    fn prune(doc: &[u8]) -> Result<Vec<u8>> {
        map_fields(doc, LIMITS)
    }

    #[test]
    fn reused_input_does_not_supply_truncated_bytes_or_leak_failures() {
        let valid = encode(&T::comp(vec![("Status", T::str("full"))]));
        assert_eq!(prune(&valid).unwrap(), valid);
        assert!(prune(&valid[..valid.len() - 1]).is_err());
        assert_eq!(prune(&valid).unwrap(), valid);
    }

    /// One byte per `read`: every buffer boundary is exercised.
    struct Trickle<'a>(&'a [u8]);
    impl Read for Trickle<'_> {
        fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
            let n = b.len().min(self.0.len()).min(1);
            b[..n].copy_from_slice(&self.0[..n]);
            self.0 = &self.0[n..];
            Ok(n)
        }
    }

    fn map(body: &str) -> Vec<(&'static str, T)> {
        vec![
            ("DataVersion", T::Int(4440)),
            ("xPos", T::Int(-3)),
            ("zPos", T::Long(9)),
            ("Status", T::str("minecraft:full")),
            (
                "sections",
                T::List(
                    COMPOUND,
                    vec![T::comp(vec![
                        ("Y", T::Byte(1)),
                        ("Heightmaps", T::str(body)), // unknown names below the filtered levels stay
                    ])],
                ),
            ),
            ("Sections", T::List(END, vec![])),
        ]
    }

    /// Every tag type, nested, under names the map never reads.
    fn junk() -> Vec<(&'static str, T)> {
        let all = || {
            T::comp(vec![
                ("b", T::Byte(1)),
                ("s", T::Short(2)),
                ("i", T::Int(3)),
                ("l", T::Long(4)),
                ("f", T::Float(5.0)),
                ("d", T::Double(6.0)),
                ("ba", T::Bytes(vec![0; 300])),
                ("ia", T::Ints(vec![1; 30])),
                ("la", T::Longs(vec![1; 30])),
                ("str", T::str("h\u{e9}\u{0}\u{1D11E}")),
                ("empty", T::List(END, vec![])),
                ("nums", T::List(SHORT, vec![T::Short(1), T::Short(2)])),
                (
                    "lists",
                    T::List(LIST, vec![T::List(STRING, vec![T::str("x")])]),
                ),
                ("sections", T::str("nested map names are not map data")),
            ])
        };
        [
            "block_entities",
            "TileEntities",
            "entities",
            "Entities",
            "structures",
            "Heightmaps",
        ]
        .into_iter()
        .map(|k| (k, T::List(COMPOUND, vec![all(), all()])))
        .collect()
    }

    fn mixed(body: &str) -> Vec<(&'static str, T)> {
        let mut junk = junk().into_iter();
        let mut out = Vec::new();
        for field in map(body) {
            out.extend(junk.next());
            out.push(field);
        }
        out.extend(junk);
        out
    }

    #[test]
    fn keeps_exactly_the_map_fields_of_both_layouts() {
        let modern = encode(&T::comp(mixed("a")));
        assert_eq!(prune(&modern).unwrap(), encode(&T::comp(map("a"))));
        assert_eq!(
            map_fields(Trickle(&modern), LIMITS).unwrap(),
            encode(&T::comp(map("a")))
        );
        let mut old = junk();
        old.push(("Level", T::comp(mixed("b"))));
        old.push(("DataVersion", T::Int(2230)));
        assert_eq!(
            prune(&encode(&T::comp(old))).unwrap(),
            encode(&T::comp(vec![
                ("Level", T::comp(map("b"))),
                ("DataVersion", T::Int(2230)),
            ]))
        );
        // Only a root-level compound named Level is filtered as a body.
        let odd = encode(&T::comp(vec![
            ("Level", T::Int(1)),
            ("Status", T::str("full")),
        ]));
        assert_eq!(prune(&odd).unwrap(), odd);
        let nested = encode(&T::comp(vec![(
            "Level",
            T::comp(vec![("Level", T::comp(map("c")))]),
        )]));
        assert_eq!(
            prune(&nested).unwrap(),
            encode(&T::comp(vec![("Level", T::comp(vec![]))]))
        );
    }

    #[test]
    fn overlong_keys_are_matched_like_the_parser_does() {
        // "xPos" with 'x' written as the overlong pair C1 B8.
        let doc = [
            10, 0, 0, INT, 0, 5, 0xC1, 0xB8, b'P', b'o', b's', 0, 0, 0, 7, END,
        ];
        assert_eq!(prune(&doc).unwrap(), doc);
    }

    #[test]
    fn malformed_data_in_skipped_fields_is_still_an_error() {
        let doc = encode(&T::comp(mixed("a")));
        for n in 0..doc.len() {
            assert!(prune(&doc[..n]).is_err(), "prefix {n} accepted");
        }
        let with = |ty: u8, payload: &[u8]| {
            let mut v = vec![10, 0, 0, ty, 0, 4];
            v.extend_from_slice(b"junk");
            v.extend_from_slice(payload);
            v.push(END);
            prune(&v).unwrap_err().to_string()
        };
        assert!(with(13, &[]).contains("unknown tag type"));
        assert!(with(BYTE_ARRAY, &[0xFF; 4]).contains("negative"));
        assert!(with(LONG_ARRAY, &[0x7F, 0xFF, 0xFF, 0xFF]).contains("unexpected end"));
        assert!(with(LIST, &[INT, 0xFF, 0xFF, 0xFF, 0xFF]).contains("negative list"));
        assert!(with(LIST, &[END, 0, 0, 0, 1]).contains("TAG_End"));
        assert!(with(LIST, &[13, 0, 0, 0, 0]).contains("unknown list element"));
        assert!(with(STRING, &[0, 1, 0xFF]).contains("lead byte"));
        let mut deep = Vec::new();
        for _ in 0..600 {
            deep.extend_from_slice(&[LIST, 0, 0, 0, 1]);
        }
        assert!(with(LIST, &deep).contains("deeper"));
        assert!(
            prune(&encode_named(&T::Int(1)))
                .unwrap_err()
                .to_string()
                .contains("expected TAG_Compound")
        );
        assert_eq!(prune(&[0]).unwrap(), [0]);
    }

    #[test]
    fn longest_keys_and_deepest_nesting_match_the_parser() {
        let long = "k".repeat(65535);
        let doc = encode(&T::comp(vec![
            ("pad", T::Bytes(vec![0; BUFFER - 70_000])), // the key straddles the first buffer end
            (&long, T::Byte(1)),
            ("Status", T::str("full")),
        ]));
        let kept = encode(&T::comp(vec![("Status", T::str("full"))]));
        assert_eq!(prune(&doc).unwrap(), kept);
        let nested = |levels: usize| {
            let mut v = vec![COMPOUND, 0, 0];
            for _ in 1..levels {
                v.extend_from_slice(&[COMPOUND, 0, 1, b'n']);
            }
            v.extend(std::iter::repeat_n(END, levels));
            v
        };
        for levels in [512, 513] {
            let doc = nested(levels);
            assert_eq!(prune(&doc).is_ok(), levels == 512);
            assert_eq!(super::super::nbt::root(&doc).is_ok(), levels == 512);
        }
    }

    #[test]
    fn retained_and_streamed_bytes_are_bounded_separately() {
        let doc = encode(&T::comp(mixed("a")));
        let kept = encode(&T::comp(map("a"))).len();
        assert!(doc.len() > kept * 2);
        let run = |retained, streamed| map_fields(&doc[..], Limits { retained, streamed });
        let total = doc.len() as u64;
        assert_eq!(run(kept, total).unwrap().len(), kept, "both limits exact");
        assert!(
            run(kept - 1, total)
                .unwrap_err()
                .to_string()
                .contains("exceeds")
        );
        assert!(
            run(kept, total - 1)
                .unwrap_err()
                .to_string()
                .contains("chunk stream exceeds")
        );
        // An endless stream after the root tag ends at the stream bound.
        let endless = [0u8].chain(std::io::repeat(0));
        assert!(
            map_fields(endless, LIMITS)
                .unwrap_err()
                .to_string()
                .contains("chunk stream exceeds")
        );
    }
}
