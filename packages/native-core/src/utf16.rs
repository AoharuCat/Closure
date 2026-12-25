/// O(N) UTF-8 <-> UTF-16 offset mapping and 1-based Unicode scalar value (line, column) locator.

pub struct Utf16IndexMap {
    is_ascii: bool,
    utf16_len: usize,
    /// Length = s.len() + 1; for every byte index, the UTF-16 code unit offset.
    byte_to_utf16: Vec<u32>,
    /// Length = utf16_len + 1; maps each UTF-16 offset to the enclosing/starting UTF-8 byte index.
    utf16_to_byte: Vec<u32>,
}

impl Utf16IndexMap {
    pub fn new(s: &str) -> Self {
        if s.is_ascii() {
            return Self {
                is_ascii: true,
                utf16_len: s.len(),
                byte_to_utf16: Vec::new(),
                utf16_to_byte: Vec::new(),
            };
        }

        let byte_len = s.len();
        let mut byte_to_utf16 = vec![0u32; byte_len + 1];
        let mut utf16_to_byte = Vec::with_capacity(byte_len + 1);
        let mut u16_pos: u32 = 0;

        for (byte_idx, ch) in s.char_indices() {
            let u8_len = ch.len_utf8();
            let u16_len = ch.len_utf16();
            for b in byte_idx..(byte_idx + u8_len) {
                byte_to_utf16[b] = u16_pos;
            }
            for _ in 0..u16_len {
                // Both leading and trailing surrogate map back to the char's starting UTF-8 byte
                // (mirrors JS `clampSurr` behavior so we never split a surrogate pair).
                utf16_to_byte.push(byte_idx as u32);
            }
            u16_pos += u16_len as u32;
        }
        byte_to_utf16[byte_len] = u16_pos;
        utf16_to_byte.push(byte_len as u32);

        Self {
            is_ascii: false,
            utf16_len: u16_pos as usize,
            byte_to_utf16,
            utf16_to_byte,
        }
    }

    #[inline]
    pub fn utf16_len(&self) -> usize {
        self.utf16_len
    }

    #[inline]
    pub fn byte_to_utf16(&self, byte_idx: usize) -> usize {
        if self.is_ascii {
            return byte_idx.min(self.utf16_len);
        }
        let clamped = byte_idx.min(self.byte_to_utf16.len().saturating_sub(1));
        self.byte_to_utf16[clamped] as usize
    }

    #[inline]
    pub fn utf16_to_byte(&self, utf16_idx: usize) -> usize {
        if self.is_ascii {
            return utf16_idx.min(self.utf16_len);
        }
        let clamped = utf16_idx.min(self.utf16_to_byte.len().saturating_sub(1));
        self.utf16_to_byte[clamped] as usize
    }
}

/// Fast O(N) build, O(log L + line_len) 1-based Unicode code-point `(line, column)` locator.
/// Matches `vendor/llmlint/src/scanner.ts:locatePosition` 100%.
pub struct LineColLocator {
    line_starts: Vec<usize>,
}

impl LineColLocator {
    pub fn new(s: &str) -> Self {
        let mut line_starts = Vec::with_capacity(64);
        line_starts.push(0);
        for pos in memchr::memchr_iter(b'\n', s.as_bytes()) {
            line_starts.push(pos + 1);
        }
        Self { line_starts }
    }

    #[inline]
    pub fn locate_line_index(&self, byte_idx: usize) -> usize {
        match self.line_starts.binary_search(&byte_idx) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        }
    }

    /// Returns 1-based `(line, column)` where `column` counts Unicode scalar values.
    #[inline]
    pub fn locate_byte(&self, s: &str, byte_idx: usize) -> (u32, u32) {
        let clamped = byte_idx.min(s.len());
        let line_idx = self.locate_line_index(clamped);
        let line_start = self.line_starts[line_idx];
        let col = s[line_start..clamped].chars().count() as u32 + 1;
        ((line_idx + 1) as u32, col)
    }

    /// Returns 1-based inclusive `(end_line, end_column)` matching `repetitionRadar.ts:780-787`.
    #[inline]
    pub fn locate_span_end_byte(&self, s: &str, start_byte: usize, end_byte: usize) -> (u32, u32) {
        let clamped_start = start_byte.min(s.len());
        let clamped_end = end_byte.min(s.len());
        if clamped_end <= clamped_start {
            return self.locate_byte(s, clamped_start);
        }
        // Find the starting byte of the last char strictly before `clamped_end`.
        let mut last_char_byte = clamped_end - 1;
        while last_char_byte > clamped_start && !s.is_char_boundary(last_char_byte) {
            last_char_byte -= 1;
        }
        let line_idx = self.locate_line_index(last_char_byte);
        let line_start = self.line_starts[line_idx];
        let end_col = s[line_start..clamped_end].chars().count() as u32;
        ((line_idx + 1) as u32, end_col)
    }
}

/// UTF-16 code unit length of a `&str` without allocating.
#[inline]
pub fn str_utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.chars().map(char::len_utf16).sum()
    }
}

/// Truncate string safely by UTF-16 code units (mirroring JS `.length > max ? .slice(0, max) + '…'`),
/// without ever splitting a UTF-8 char or UTF-16 surrogate pair.
pub fn truncate_utf16_with_ellipsis(s: &str, max_u16: usize) -> String {
    let mut u16_count = 0usize;
    let mut cut_byte = None;
    for (byte_idx, ch) in s.char_indices() {
        let len16 = ch.len_utf16();
        if u16_count + len16 > max_u16 {
            cut_byte = Some(byte_idx);
            break;
        }
        u16_count += len16;
    }
    if let Some(byte_idx) = cut_byte {
        let mut out = String::with_capacity(byte_idx + 3);
        out.push_str(&s[..byte_idx]);
        out.push('…');
        out
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_map_handles_cjk_and_surrogate_pairs() {
        // '序'(1 u16, 3 u8) + '🔥'(2 u16, 4 u8) + 'A'(1 u16, 1 u8)
        let s = "序🔥A";
        let map = Utf16IndexMap::new(s);
        assert_eq!(map.utf16_len(), 4);
        assert_eq!(map.byte_to_utf16(0), 0);
        assert_eq!(map.byte_to_utf16(3), 1);
        assert_eq!(map.byte_to_utf16(7), 3);
        assert_eq!(map.byte_to_utf16(8), 4);
        assert_eq!(map.utf16_to_byte(0), 0);
        assert_eq!(map.utf16_to_byte(1), 3);
        // Trailing surrogate offset 2 clamps back to byte 3 ('🔥' start)
        assert_eq!(map.utf16_to_byte(2), 3);
        assert_eq!(map.utf16_to_byte(3), 7);
        assert_eq!(map.utf16_to_byte(4), 8);
    }

    #[test]
    fn line_col_locator_counts_unicode_code_points() {
        let s = "序🔥A\n第二行瞳孔微缩测试";
        let loc = LineColLocator::new(s);
        // 'A' is at byte 7 (after '序'=3 + '🔥'=4): line 1, col 3 (code points!)
        assert_eq!(loc.locate_byte(s, 7), (1, 3));
        let start = s.find("瞳孔微缩").unwrap();
        let end = start + "瞳孔微缩".len();
        assert_eq!(loc.locate_byte(s, start), (2, 4));
        assert_eq!(loc.locate_span_end_byte(s, start, end), (2, 7));
    }
}
