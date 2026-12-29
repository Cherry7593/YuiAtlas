//! Zero-copy, allocation-free validating NBT reader (Java Edition, big-endian).
//!
//! Mirrors `core/nbt/NbtReader.kt`: every length prefix is checked against the remaining bytes, nesting
//! is capped at [MAX_DEPTH], and modified UTF-8 is validated with the same rules. Instead of building a
//! tree, [root] validates the *whole* document once and returns a [Tag] span; accessors then navigate
//! the already-validated bytes on demand, so memory stays bounded by the decompressed buffer no matter
//! how many tags a hostile chunk contains.

use anyhow::{Result, bail};

pub const END: u8 = 0;
pub const BYTE: u8 = 1;
pub const SHORT: u8 = 2;
pub const INT: u8 = 3;
pub const LONG: u8 = 4;
pub const FLOAT: u8 = 5;
pub const DOUBLE: u8 = 6;
pub const BYTE_ARRAY: u8 = 7;
pub const STRING: u8 = 8;
pub const LIST: u8 = 9;
pub const COMPOUND: u8 = 10;
pub const INT_ARRAY: u8 = 11;
pub const LONG_ARRAY: u8 = 12;

/// Vanilla compound/list nesting limit (`NbtLimits.maxDepth`).
pub const MAX_DEPTH: usize = 512;

pub fn type_name(ty: u8) -> &'static str {
    match ty {
        END => "TAG_End",
        BYTE => "TAG_Byte",
        SHORT => "TAG_Short",
        INT => "TAG_Int",
        LONG => "TAG_Long",
        FLOAT => "TAG_Float",
        DOUBLE => "TAG_Double",
        BYTE_ARRAY => "TAG_Byte_Array",
        STRING => "TAG_String",
        LIST => "TAG_List",
        COMPOUND => "TAG_Compound",
        INT_ARRAY => "TAG_Int_Array",
        LONG_ARRAY => "TAG_Long_Array",
        _ => "TAG_Unknown",
    }
}

/// A validated tag payload: `buf[start..end]` holds the payload of type `ty` (no type byte / name).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tag {
    pub ty: u8,
    pub start: usize,
    pub end: usize,
}

struct Cur<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cur<'a> {
    fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }

    fn need(&self, n: usize) -> Result<()> {
        if n > self.remaining() {
            bail!(
                "unexpected end of NBT data at {} (need {n}, have {})",
                self.pos,
                self.remaining()
            );
        }
        Ok(())
    }

    fn advance(&mut self, n: usize) -> Result<()> {
        self.need(n)?;
        self.pos += n;
        Ok(())
    }

    fn u8(&mut self) -> Result<u8> {
        self.need(1)?;
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    fn i32(&mut self) -> Result<i32> {
        self.need(4)?;
        let v = be_i32(self.buf, self.pos);
        self.pos += 4;
        Ok(v)
    }

    /// Validates a modified-UTF-8 string and returns its byte range.
    fn utf(&mut self) -> Result<(usize, usize)> {
        self.need(2)?;
        let len = u16::from_be_bytes([self.buf[self.pos], self.buf[self.pos + 1]]) as usize;
        self.pos += 2;
        self.need(len)?;
        let (start, end) = (self.pos, self.pos + len);
        validate_mutf8(&self.buf[start..end], start)?;
        self.pos = end;
        Ok((start, end))
    }

    fn array_len(&mut self, elem: usize, what: &str) -> Result<usize> {
        let n = self.i32()?;
        if n < 0 {
            bail!("negative {what} length {n} at {}", self.pos);
        }
        if n as u64 * elem as u64 > self.remaining() as u64 {
            bail!(
                "{what} length {n} exceeds remaining {} bytes",
                self.remaining()
            );
        }
        Ok(n as usize)
    }

    fn skip_payload(&mut self, ty: u8, depth: usize) -> Result<()> {
        match ty {
            BYTE => self.advance(1),
            SHORT => self.advance(2),
            INT | FLOAT => self.advance(4),
            LONG | DOUBLE => self.advance(8),
            BYTE_ARRAY => {
                let n = self.array_len(1, "byte array")?;
                self.advance(n)
            }
            STRING => self.utf().map(|_| ()),
            LIST => self.skip_list(depth + 1),
            COMPOUND => self.skip_compound(depth + 1),
            INT_ARRAY => {
                let n = self.array_len(4, "int array")?;
                self.advance(n * 4)
            }
            LONG_ARRAY => {
                let n = self.array_len(8, "long array")?;
                self.advance(n * 8)
            }
            _ => bail!("unknown tag type {ty} at {}", self.pos.saturating_sub(1)),
        }
    }

    fn skip_list(&mut self, depth: usize) -> Result<()> {
        check_depth(depth)?;
        let et = self.u8()?;
        let n = self.i32()?;
        if n < 0 {
            bail!("negative list length {n} at {}", self.pos);
        }
        if et == END {
            if n != 0 {
                bail!("list of TAG_End with length {n}");
            }
            return Ok(());
        }
        let min = min_payload_size(et)?;
        if n as u64 * min as u64 > self.remaining() as u64 {
            bail!(
                "list length {n} of {} exceeds remaining {} bytes",
                type_name(et),
                self.remaining()
            );
        }
        // For numeric tags the validated minimum is exact; there are no nested lengths or strings.
        if matches!(et, BYTE..=DOUBLE) {
            return self.advance(n as usize * min);
        }
        for _ in 0..n {
            self.skip_payload(et, depth)?;
        }
        Ok(())
    }

    fn skip_compound(&mut self, depth: usize) -> Result<()> {
        check_depth(depth)?;
        loop {
            let ty = self.u8()?;
            if ty == END {
                return Ok(());
            }
            self.utf()?;
            self.skip_payload(ty, depth)?;
        }
    }
}

pub(super) fn check_depth(depth: usize) -> Result<()> {
    if depth > MAX_DEPTH {
        bail!("NBT nesting deeper than {MAX_DEPTH}");
    }
    Ok(())
}

pub(super) fn min_payload_size(ty: u8) -> Result<usize> {
    Ok(match ty {
        BYTE => 1,
        SHORT => 2,
        INT | FLOAT => 4,
        LONG | DOUBLE => 8,
        BYTE_ARRAY | INT_ARRAY | LONG_ARRAY => 4,
        STRING => 2,
        LIST => 5,
        COMPOUND => 1,
        _ => bail!("unknown list element type {ty}"),
    })
}

fn be_i32(b: &[u8], at: usize) -> i32 {
    i32::from_be_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

fn be_i64(b: &[u8], at: usize) -> i64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[at..at + 8]);
    i64::from_be_bytes(a)
}

/// Java "modified UTF-8" structural check, identical to `NbtReader.readUtf` (overlong forms accepted).
pub(super) fn validate_mutf8(s: &[u8], base: usize) -> Result<()> {
    let mut i = 0;
    while i < s.len() {
        let a = s[i];
        if a < 0x80 {
            i += 1;
        } else if a >> 5 == 0b110 {
            if i + 1 >= s.len() {
                bail!("truncated modified UTF-8 at {}", base + i);
            }
            if s[i + 1] & 0xC0 != 0x80 {
                bail!("malformed modified UTF-8 at {}", base + i);
            }
            i += 2;
        } else if a >> 4 == 0b1110 {
            if i + 2 >= s.len() {
                bail!("truncated modified UTF-8 at {}", base + i);
            }
            if s[i + 1] & 0xC0 != 0x80 || s[i + 2] & 0xC0 != 0x80 {
                bail!("malformed modified UTF-8 at {}", base + i);
            }
            i += 3;
        } else {
            bail!("malformed modified UTF-8 lead byte 0x{a:x} at {}", base + i);
        }
    }
    Ok(())
}

/// Decodes already-validated modified UTF-8 (unpaired surrogates become U+FFFD).
pub fn decode_mutf8(s: &[u8]) -> String {
    if s.is_ascii() {
        // ASCII bytes are identical in modified UTF-8 and UTF-8 (raw NUL included).
        return String::from_utf8(s.to_vec()).expect("ascii");
    }
    let mut units = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        let a = s[i] as u16;
        if a < 0x80 {
            units.push(a);
            i += 1;
        } else if a >> 5 == 0b110 {
            units.push(((a & 0x1F) << 6) | (s[i + 1] as u16 & 0x3F));
            i += 2;
        } else {
            units.push(
                ((a & 0x0F) << 12) | ((s[i + 1] as u16 & 0x3F) << 6) | (s[i + 2] as u16 & 0x3F),
            );
            i += 3;
        }
    }
    String::from_utf16_lossy(&units)
}

/// Validates the whole document and returns the root compound (`NbtReader.readRootCompound`).
/// A leading TAG_End yields an empty compound; trailing bytes after the root are ignored.
pub fn root(buf: &[u8]) -> Result<Tag> {
    let mut c = Cur { buf, pos: 0 };
    let ty = c.u8()?;
    if ty == END {
        // Span over the END byte itself: iterating it yields an empty compound.
        return Ok(Tag {
            ty: COMPOUND,
            start: 0,
            end: 1,
        });
    }
    c.utf()?;
    let start = c.pos;
    c.skip_payload(ty, 0)?;
    if ty != COMPOUND {
        bail!("root tag is {}, expected TAG_Compound", type_name(ty));
    }
    Ok(Tag {
        ty,
        start,
        end: c.pos,
    })
}

/// Read-only accessors over a document previously validated by [root].
#[derive(Clone, Copy)]
pub struct Doc<'a> {
    pub buf: &'a [u8],
}

impl<'a> Doc<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Doc { buf }
    }

    /// Visits compound entries in file order as `(raw key bytes, value)`.
    pub fn for_each_entry(
        &self,
        t: Tag,
        mut f: impl FnMut(&'a [u8], Tag) -> Result<()>,
    ) -> Result<()> {
        if t.ty != COMPOUND {
            return Ok(());
        }
        let mut c = Cur {
            buf: &self.buf[..t.end],
            pos: t.start,
        };
        loop {
            let ty = c.u8()?;
            if ty == END {
                return Ok(());
            }
            let (ks, ke) = c.utf()?;
            let start = c.pos;
            c.skip_payload(ty, 0)?;
            f(
                &self.buf[ks..ke],
                Tag {
                    ty,
                    start,
                    end: c.pos,
                },
            )?;
        }
    }

    /// Looks up several keys in one pass. Duplicate keys: the last occurrence wins (LinkedHashMap.put).
    pub fn get<const N: usize>(&self, t: Option<Tag>, keys: [&str; N]) -> Result<[Option<Tag>; N]> {
        let mut out = [None; N];
        if let Some(t) = t {
            // One UTF-16 unit takes at most three modified UTF-8 bytes. Ignore unrelated
            // long keys and decode overlong forms only once per entry, not once per key.
            let max_bytes = keys.iter().map(|key| key.len()).max().unwrap_or(0) * 3;
            self.for_each_entry(t, |k, v| {
                if k.len() > max_bytes {
                    return Ok(());
                }
                let decoded;
                let bytes = if k.is_ascii() {
                    k
                } else {
                    decoded = decode_mutf8(k);
                    decoded.as_bytes()
                };
                for (i, key) in keys.iter().enumerate() {
                    if bytes == key.as_bytes() {
                        out[i] = Some(v);
                    }
                }
                Ok(())
            })?;
        }
        Ok(out)
    }

    /// Compound entries with Kotlin `LinkedHashMap` semantics: first-insertion order, last value wins.
    pub fn entries(&self, t: Tag) -> Result<Vec<(String, Tag)>> {
        let mut out: Vec<(String, Tag)> = Vec::new();
        let mut index = std::collections::HashMap::<String, usize>::new();
        self.for_each_entry(t, |k, v| {
            let key = decode_mutf8(k);
            match index.get(&key) {
                Some(&i) => out[i].1 = v,
                None => {
                    index.insert(key.clone(), out.len());
                    out.push((key, v));
                }
            }
            Ok(())
        })?;
        Ok(out)
    }

    pub fn is_empty_compound(&self, t: Tag) -> bool {
        t.ty == COMPOUND && self.buf[t.start] == END
    }

    pub fn compound(&self, t: Option<Tag>) -> Option<Tag> {
        t.filter(|t| t.ty == COMPOUND)
    }

    pub fn list(&self, t: Option<Tag>) -> Option<Tag> {
        t.filter(|t| t.ty == LIST)
    }

    pub fn string(&self, t: Option<Tag>) -> Option<String> {
        let t = t.filter(|t| t.ty == STRING)?;
        Some(decode_mutf8(&self.buf[t.start + 2..t.end]))
    }

    /// `NbtNumber.toLong()` for any numeric tag (floats saturate, NaN -> 0 like Kotlin).
    pub fn long(&self, t: Option<Tag>) -> Option<i64> {
        let t = t?;
        let b = self.buf;
        Some(match t.ty {
            BYTE => b[t.start] as i8 as i64,
            SHORT => i16::from_be_bytes([b[t.start], b[t.start + 1]]) as i64,
            INT => be_i32(b, t.start) as i64,
            LONG => be_i64(b, t.start),
            FLOAT => f32::from_bits(be_i32(b, t.start) as u32) as i64,
            DOUBLE => f64::from_bits(be_i64(b, t.start) as u64) as i64,
            _ => return None,
        })
    }

    /// `NbtNumber.toInt()` = `toLong().toInt()` (wrapping).
    pub fn int(&self, t: Option<Tag>) -> Option<i32> {
        self.long(t).map(|v| v as i32)
    }

    pub fn byte_array(&self, t: Option<Tag>) -> Option<&'a [u8]> {
        let t = t.filter(|t| t.ty == BYTE_ARRAY)?;
        Some(&self.buf[t.start + 4..t.end])
    }

    pub fn long_array(&self, t: Option<Tag>) -> Option<LongArray<'a>> {
        let t = t.filter(|t| t.ty == LONG_ARRAY)?;
        Some(LongArray {
            bytes: &self.buf[t.start + 4..t.end],
        })
    }

    /// Element type and count of a list tag.
    pub fn list_header(&self, t: Tag) -> (u8, usize) {
        debug_assert_eq!(t.ty, LIST);
        (
            self.buf[t.start],
            be_i32(self.buf, t.start + 1).max(0) as usize,
        )
    }

    /// Visits list elements in order.
    pub fn for_each_element(&self, t: Tag, mut f: impl FnMut(Tag) -> Result<()>) -> Result<()> {
        if t.ty != LIST {
            return Ok(());
        }
        let (et, n) = self.list_header(t);
        let mut c = Cur {
            buf: &self.buf[..t.end],
            pos: t.start + 5,
        };
        for _ in 0..n {
            let start = c.pos;
            c.skip_payload(et, 0)?;
            f(Tag {
                ty: et,
                start,
                end: c.pos,
            })?;
        }
        Ok(())
    }

    /// Kotlin `toString()` of a tag (data-class style), used for exotic property values. Bounded by `limit`.
    pub fn kotlin_string(&self, t: Tag, out: &mut String, limit: usize) -> Result<()> {
        use std::fmt::Write;
        if out.len() > limit {
            bail!("property value rendering exceeds {limit} bytes");
        }
        let b = self.buf;
        match t.ty {
            BYTE => write!(out, "NbtByte(value={})", self.long(Some(t)).unwrap_or(0))?,
            SHORT => write!(out, "NbtShort(value={})", self.long(Some(t)).unwrap_or(0))?,
            INT => write!(out, "NbtInt(value={})", self.long(Some(t)).unwrap_or(0))?,
            LONG => write!(out, "NbtLong(value={})", self.long(Some(t)).unwrap_or(0))?,
            FLOAT => {
                let v = f32::from_bits(be_i32(b, t.start) as u32);
                write!(
                    out,
                    "NbtFloat(value={})",
                    java_float(v as f64, &format!("{v:e}"))
                )?
            }
            DOUBLE => {
                let v = f64::from_bits(be_i64(b, t.start) as u64);
                write!(out, "NbtDouble(value={})", java_float(v, &format!("{v:e}")))?
            }
            STRING => write!(
                out,
                "NbtString(value={})",
                self.string(Some(t)).unwrap_or_default()
            )?,
            BYTE_ARRAY => write!(out, "NbtByteArray(size={})", be_i32(b, t.start))?,
            INT_ARRAY => write!(out, "NbtIntArray(size={})", be_i32(b, t.start))?,
            LONG_ARRAY => write!(out, "NbtLongArray(size={})", be_i32(b, t.start))?,
            LIST => {
                let (et, _) = self.list_header(t);
                write!(out, "NbtList({}, [", type_name(et))?;
                let mut first = true;
                self.for_each_element(t, |e| {
                    if !std::mem::take(&mut first) {
                        out.push_str(", ");
                    }
                    self.kotlin_string(e, out, limit)
                })?;
                out.push_str("])");
            }
            COMPOUND => {
                out.push_str("NbtCompound({");
                for (i, (k, v)) in self.entries(t)?.into_iter().enumerate() {
                    if i > 0 {
                        out.push_str(", ");
                    }
                    out.push_str(&k);
                    out.push('=');
                    self.kotlin_string(v, out, limit)?;
                }
                out.push_str("})");
            }
            _ => out.push_str("NbtEnd"),
        }
        if out.len() > limit {
            bail!("property value rendering exceeds {limit} bytes");
        }
        Ok(())
    }
}

/// Java `Double.toString` / `Float.toString` layout from Rust's shortest round-trip digits (`{:e}`).
fn java_float(v: f64, sci: &str) -> String {
    if v.is_nan() {
        return "NaN".into();
    }
    if v.is_infinite() {
        return if v > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    let (neg, sci) = sci.strip_prefix('-').map_or((false, sci), |s| (true, s));
    let (mant, exp) = sci.split_once('e').unwrap_or((sci, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let digits: String = mant.chars().filter(|c| c.is_ascii_digit()).collect();
    let sign = if neg { "-" } else { "" };
    let abs = v.abs();
    if abs == 0.0 {
        return format!("{sign}0.0");
    }
    if (1e-3..1e7).contains(&abs) {
        let s = if exp >= 0 {
            let int_len = exp as usize + 1;
            let padded = format!("{digits:0<int_len$}");
            let (i, f) = padded.split_at(int_len);
            format!("{i}.{}", if f.is_empty() { "0" } else { f })
        } else {
            format!("0.{}{digits}", "0".repeat((-exp - 1) as usize))
        };
        return format!("{sign}{s}");
    }
    let (first, rest) = digits.split_at(1);
    format!(
        "{sign}{first}.{}E{exp}",
        if rest.is_empty() { "0" } else { rest }
    )
}

/// Big-endian `long[]` view over validated bytes.
#[derive(Clone, Copy)]
pub struct LongArray<'a> {
    bytes: &'a [u8],
}

impl LongArray<'_> {
    pub fn len(&self) -> usize {
        self.bytes.len() / 8
    }

    pub fn get(&self, i: usize) -> u64 {
        be_i64(self.bytes, i * 8) as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::anvil::testutil::{T, encode, encode_named};

    fn sample() -> Vec<u8> {
        encode(&T::comp(vec![
            ("b", T::Byte(-2)),
            ("s", T::Short(-300)),
            ("i", T::Int(70000)),
            ("l", T::Long(-5_000_000_000)),
            ("f", T::Float(2.75)),
            ("d", T::Double(-1e300)),
            ("ba", T::Bytes(vec![1, 2, 3])),
            ("str", T::str("héllo\u{0}𝄞")),
            ("list", T::List(STRING, vec![T::str("a"), T::str("b")])),
            ("empty", T::List(END, vec![])),
            ("ia", T::Ints(vec![1, -1])),
            ("la", T::Longs(vec![i64::MIN, 7])),
            ("c", T::comp(vec![("x", T::Int(1))])),
        ]))
    }

    #[test]
    fn reads_every_tag_type_from_real_bytes() {
        let buf = sample();
        let r = root(&buf).unwrap();
        let d = Doc::new(&buf);
        let [b, s, i, l, f, dd, ba, st, list, empty, ia, la, c] = d
            .get(
                Some(r),
                [
                    "b", "s", "i", "l", "f", "d", "ba", "str", "list", "empty", "ia", "la", "c",
                ],
            )
            .unwrap();
        assert_eq!(d.int(b), Some(-2));
        assert_eq!(d.int(s), Some(-300));
        assert_eq!(d.int(i), Some(70000));
        assert_eq!(d.long(l), Some(-5_000_000_000));
        assert_eq!(d.int(l), Some((-5_000_000_000i64) as i32));
        assert_eq!(d.long(f), Some(2));
        assert_eq!(
            d.long(dd),
            Some(i64::MIN),
            "doubles saturate like Kotlin toLong"
        );
        assert_eq!(d.byte_array(ba), Some(&[1u8, 2, 3][..]));
        assert_eq!(d.string(st).as_deref(), Some("héllo\u{0}𝄞"));
        let list = d.list(list).unwrap();
        assert_eq!(d.list_header(list), (STRING, 2));
        let mut items = vec![];
        d.for_each_element(list, |e| {
            items.push(d.string(Some(e)).unwrap());
            Ok(())
        })
        .unwrap();
        assert_eq!(items, ["a", "b"]);
        assert_eq!(d.list_header(empty.unwrap()), (END, 0));
        assert_eq!(ia.unwrap().ty, INT_ARRAY);
        let la = d.long_array(la).unwrap();
        assert_eq!((la.len(), la.get(0) as i64, la.get(1)), (2, i64::MIN, 7));
        let [x] = d.get(d.compound(c), ["x"]).unwrap();
        assert_eq!(d.int(x), Some(1));
        // Typed accessors reject other types.
        assert_eq!(d.string(b), None);
        assert!(d.long_array(ia).is_none() && d.compound(list.into()).is_none());
        // Exact modified-UTF-8 bytes: NUL as C0 80, U+1D11E as a surrogate pair (6 bytes).
        let st = st.unwrap();
        assert_eq!(
            &buf[st.start + 2..st.end],
            b"h\xc3\xa9llo\xc0\x80\xed\xa0\xb4\xed\xb4\x9e"
        );
    }

    #[test]
    fn every_truncation_is_an_error() {
        let buf = sample();
        for n in 0..buf.len() {
            assert!(root(&buf[..n]).is_err(), "prefix {n} accepted");
        }
        assert!(root(&buf).is_ok());
        // Trailing garbage after the root is ignored (NbtReader does not check).
        let mut extra = buf.clone();
        extra.extend_from_slice(&[0xFF; 3]);
        assert!(root(&extra).is_ok());
    }

    #[test]
    fn root_shapes() {
        let r = root(&[0]).unwrap();
        let d = Doc::new(&[0]);
        assert!(d.entries(r).unwrap().is_empty() && d.is_empty_compound(r));
        assert!(
            root(&encode_named(&T::Int(1)))
                .unwrap_err()
                .to_string()
                .contains("expected TAG_Compound")
        );
        assert!(
            root(&[99, 0, 0])
                .unwrap_err()
                .to_string()
                .contains("unknown tag type")
        );
        assert!(root(&[]).is_err());
    }

    #[test]
    fn rejects_hostile_lengths() {
        // root compound "" { long_array "a" len=-1 }
        let neg = [10, 0, 0, 12, 0, 1, b'a', 0xFF, 0xFF, 0xFF, 0xFF, 0];
        assert!(root(&neg).unwrap_err().to_string().contains("negative"));
        // huge byte array length
        let huge = [10, 0, 0, 7, 0, 1, b'a', 0x7F, 0xFF, 0xFF, 0xFF, 0];
        assert!(
            root(&huge)
                .unwrap_err()
                .to_string()
                .contains("exceeds remaining")
        );
        // list of 1e9 compounds with only a few bytes left
        let list = [10, 0, 0, 9, 0, 1, b'a', 10, 0x3B, 0x9A, 0xCA, 0x00, 0, 0];
        assert!(
            root(&list)
                .unwrap_err()
                .to_string()
                .contains("exceeds remaining")
        );
        // list of TAG_End with non-zero length
        let end_list = [10, 0, 0, 9, 0, 1, b'a', 0, 0, 0, 0, 1, 0];
        assert!(root(&end_list).unwrap_err().to_string().contains("TAG_End"));
        // unknown list element type, even with zero length
        let bad_elem = [10, 0, 0, 9, 0, 1, b'a', 13, 0, 0, 0, 0, 0];
        assert!(
            root(&bad_elem)
                .unwrap_err()
                .to_string()
                .contains("unknown list element type")
        );
        // negative list length
        let neg_list = [10, 0, 0, 9, 0, 1, b'a', 1, 0xFF, 0xFF, 0xFF, 0xFE, 0];
        assert!(
            root(&neg_list)
                .unwrap_err()
                .to_string()
                .contains("negative list length")
        );
    }

    #[test]
    fn numeric_lists_skip_exactly_their_payload() {
        for (ty, width) in [
            (BYTE, 1),
            (SHORT, 2),
            (INT, 4),
            (LONG, 8),
            (FLOAT, 4),
            (DOUBLE, 8),
        ] {
            let mut buf = vec![COMPOUND, 0, 0, LIST, 0, 1, b'l', ty, 0, 0, 0, 2];
            buf.extend(std::iter::repeat_n(0xff, 2 * width));
            assert!(
                root(&buf[..buf.len() - 1])
                    .unwrap_err()
                    .to_string()
                    .contains("exceeds remaining")
            );
            buf.extend_from_slice(&[BYTE, 0, 1, b'x', 42, END]);
            let d = Doc::new(&buf);
            let [list, x] = d.get(Some(root(&buf).unwrap()), ["l", "x"]).unwrap();
            assert_eq!(d.list_header(list.unwrap()), (ty, 2));
            assert_eq!(d.int(x), Some(42));
        }
        // String lists still validate each element even if the size lower bound fits.
        assert!(
            root(&[
                COMPOUND, 0, 0, LIST, 0, 0, STRING, 0, 0, 0, 1, 0, 1, 0xff, END
            ])
            .is_err()
        );
    }

    #[test]
    fn enforces_depth_limit() {
        fn nested(levels: usize) -> Vec<u8> {
            // root compound counts as depth 1; each nested compound adds one.
            let mut v = vec![10, 0, 0];
            for _ in 1..levels {
                v.extend_from_slice(&[10, 0, 1, b'n']);
            }
            v.extend(std::iter::repeat_n(0u8, levels));
            v
        }
        assert!(root(&nested(MAX_DEPTH)).is_ok());
        assert!(
            root(&nested(MAX_DEPTH + 1))
                .unwrap_err()
                .to_string()
                .contains("deeper")
        );
    }

    #[test]
    fn validates_modified_utf8_like_kotlin() {
        let with_key = |key: &[u8]| {
            let mut v = vec![10, 0, 0, 1, 0, key.len() as u8];
            v.extend_from_slice(key);
            v.extend_from_slice(&[5, 0]);
            v
        };
        assert!(
            root(&with_key(&[0xC3]))
                .unwrap_err()
                .to_string()
                .contains("truncated")
        );
        assert!(
            root(&with_key(&[0xC3, 0x41]))
                .unwrap_err()
                .to_string()
                .contains("malformed")
        );
        assert!(
            root(&with_key(&[0xE2, 0x82]))
                .unwrap_err()
                .to_string()
                .contains("truncated")
        );
        assert!(
            root(&with_key(&[0xF0, 0x9F, 0x98, 0x80]))
                .unwrap_err()
                .to_string()
                .contains("lead byte")
        );
        assert!(
            root(&with_key(&[0x80]))
                .unwrap_err()
                .to_string()
                .contains("lead byte")
        );
        // Overlong 'Y' (C1 99) is accepted and decodes to "Y", so it matches the key lookup.
        let buf = with_key(&[0xC1, 0x99]);
        let r = root(&buf).unwrap();
        let [y, other, repeated] = Doc::new(&buf).get(Some(r), ["Y", "other", "Y"]).unwrap();
        assert_eq!(Doc::new(&buf).int(y), Some(5));
        assert_eq!(y, repeated);
        assert_eq!(other, None);
        let buf = with_key(&[0xe0, 0x81, 0x99]);
        let [y] = Doc::new(&buf)
            .get(Some(root(&buf).unwrap()), ["Y"])
            .unwrap();
        assert_eq!(Doc::new(&buf).int(y), Some(5));
        // A lone surrogate is representable in Java; decoding is lossy but never fails.
        assert_eq!(decode_mutf8(&[0xED, 0xA0, 0x80]), "\u{FFFD}");
    }

    #[test]
    fn duplicate_keys_follow_linked_hash_map() {
        let buf = encode(&T::comp(vec![
            ("k", T::Int(1)),
            ("other", T::Int(2)),
            ("k", T::str("last")),
        ]));
        let r = root(&buf).unwrap();
        let d = Doc::new(&buf);
        let [k] = d.get(Some(r), ["k"]).unwrap();
        assert_eq!(d.string(k).as_deref(), Some("last"));
        let e = d.entries(r).unwrap();
        assert_eq!(
            e.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            ["k", "other"]
        );
        assert_eq!(d.string(Some(e[0].1)).as_deref(), Some("last"));
    }

    #[test]
    fn kotlin_to_string_rendering() {
        let buf = encode(&T::comp(vec![(
            "v",
            T::comp(vec![
                ("a", T::List(INT, vec![T::Int(1), T::Int(2)])),
                ("f", T::Float(1.5)),
                ("g", T::Double(1e10)),
                ("h", T::Double(0.0001)),
                ("b", T::Bytes(vec![0; 4])),
                ("s", T::str("X")),
            ]),
        )]));
        let r = root(&buf).unwrap();
        let d = Doc::new(&buf);
        let [v] = d.get(Some(r), ["v"]).unwrap();
        let mut out = String::new();
        d.kotlin_string(v.unwrap(), &mut out, 1 << 16).unwrap();
        assert_eq!(
            out,
            "NbtCompound({a=NbtList(TAG_Int, [NbtInt(value=1), NbtInt(value=2)]), f=NbtFloat(value=1.5), \
             g=NbtDouble(value=1.0E10), h=NbtDouble(value=1.0E-4), b=NbtByteArray(size=4), s=NbtString(value=X)})"
        );
        let mut small = String::new();
        assert!(d.kotlin_string(v.unwrap(), &mut small, 10).is_err());
        assert_eq!(java_float(100.0, "1e2"), "100.0");
        assert_eq!(java_float(0.00125, "1.25e-3"), "0.00125");
        assert_eq!(java_float(-0.0, "-0e0"), "-0.0");
        assert_eq!(java_float(f64::NAN, "NaN"), "NaN");
    }
}
