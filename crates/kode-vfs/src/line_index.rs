//! VFS-004/005 line index and coordinate conversion.
//!
//! - [`LineIndex`] built once, queried many times: a table of line-start byte offsets + binary search;
//!   hover/completion queries **do no full-text split and copy no text** (VFS-005);
//!   text is accessed as a borrowed `&str`.
//! - LSP coordinates: `Position { line, character }`, character counted in **UTF-16 code units**
//!   (LSP spec) — emoji (surrogate pairs) take 2, ASCII takes 1 (VFS-004).
//! - Line terminators: `\n` and `\r\n`; the line content range excludes the terminator (a CRLF file's `\r`
//!   does not count into character). A standalone `\r` is treated as an ordinary content character.
//! - Out-of-range / surrogate-pair-middle coordinates are **clamped to the nearest legal boundary** (aligned with rust-analyzer
//!   semantics), never panic, never split a character in half.
//!
//! Three-way coordinate parity (UTF-16 ↔ bytes ↔ line/col) lives in `tests/coordinates.rs`:
//! emoji/CRLF samples compare every coordinate exhaustively against a naive reference implementation.

use std::sync::Arc;

/// LSP position: line 0-based, character counted in UTF-16 code units (VFS-004).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Position {
    pub line: u32,
    pub character: u32,
}

impl Position {
    pub fn new(line: u32, character: u32) -> Position {
        Position { line, character }
    }
}

/// LSP range (half-open: start included, end included within the content coordinate system).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Range {
    pub start: Position,
    pub end: Position,
}

impl Range {
    pub fn new(start: Position, end: Position) -> Range {
        Range { start, end }
    }
}

/// One text replacement: no range = full-text replacement (LSP full sync), with range = incremental.
#[derive(Debug, Clone)]
pub struct TextChange {
    pub range: Option<Range>,
    pub text: String,
}

impl TextChange {
    pub fn full(text: impl Into<String>) -> TextChange {
        TextChange {
            range: None,
            text: text.into(),
        }
    }

    pub fn ranged(range: Range, text: impl Into<String>) -> TextChange {
        TextChange {
            range: Some(range),
            text: text.into(),
        }
    }
}

/// Line-start index: the starting byte offset of each line's content, ascending; `line_starts[0] == 0`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LineIndex {
    line_starts: Vec<u32>,
}

impl LineIndex {
    /// Scan the bytes once (no split, no text copy) to build the index.
    pub fn new(text: &str) -> LineIndex {
        let mut line_starts = Vec::with_capacity(16);
        line_starts.push(0u32);
        for (i, byte) in text.bytes().enumerate() {
            if byte == b'\n' {
                line_starts.push(i as u32 + 1);
            }
        }
        LineIndex { line_starts }
    }

    pub fn line_count(&self) -> usize {
        self.line_starts.len()
    }

    /// Line content byte range `[start, end)`: end excludes the line terminator (`\n`, or the `\r` of `\r\n`).
    pub fn line_range(&self, text: &str, line: u32) -> Option<(usize, usize)> {
        let line = line as usize;
        if line >= self.line_starts.len() {
            return None;
        }
        let start = self.line_starts[line] as usize;
        let end = if line + 1 < self.line_starts.len() {
            let next = self.line_starts[line + 1] as usize;
            // next holds at least 1 byte '\n'; if it is "\r\n", give up the '\r' too.
            if next >= 2 && text.as_bytes()[next - 2] == b'\r' {
                next - 2
            } else {
                next - 1
            }
        } else {
            text.len()
        };
        debug_assert!(start <= end);
        Some((start, end))
    }

    /// Line terminator byte length: 0 on the last line, 2 for a `"\r\n"` ending, 1 for a `"\n"` ending.
    pub fn line_terminator_len(&self, text: &str, line: u32) -> usize {
        let line = line as usize;
        if line + 1 >= self.line_starts.len() {
            return 0;
        }
        let next = self.line_starts[line + 1] as usize;
        if next >= 2 && text.as_bytes()[next - 2] == b'\r' {
            2
        } else {
            1
        }
    }

    /// VFS-004: Position → byte offset. Out-of-range lines/columns and surrogate-pair middles are all clamped.
    pub fn byte_offset(&self, text: &str, pos: Position) -> usize {
        let line = (pos.line as usize).min(self.line_starts.len() - 1);
        let Some((start, end)) = self.line_range(text, line as u32) else {
            return text.len();
        };
        let mut utf16_seen = 0u32;
        let mut offset = start;
        for ch in text[start..end].chars() {
            if utf16_seen >= pos.character {
                break;
            }
            let units = ch.len_utf16() as u32;
            if utf16_seen + units > pos.character {
                break; // character lands in the middle of a surrogate pair: clamp to that character's start
            }
            utf16_seen += units;
            offset += ch.len_utf8();
        }
        offset
    }

    /// VFS-004: byte offset → Position. offset is floored to a character boundary;
    /// out of range clamps to end of text.
    pub fn position_of(&self, text: &str, offset: usize) -> Position {
        let mut offset = offset.min(text.len());
        while offset > 0 && !text.is_char_boundary(offset) {
            offset -= 1;
        }
        // The last line start is <= offset.
        let line = self.line_starts.partition_point(|&s| s as usize <= offset) - 1;
        let line_start = self.line_starts[line] as usize;
        // Within a line, do not go past the line content end (line terminators belong outside this line's coordinates).
        let within = offset.min(
            self.line_range(text, line as u32)
                .map(|(_, e)| e)
                .unwrap_or(offset),
        );
        Position {
            line: line as u32,
            character: utf16_len(&text[line_start..within]),
        }
    }

    /// VFS-004: UTF-16 whole-text offset → byte offset (clamped).
    pub fn utf16_offset_to_byte(&self, text: &str, utf16_offset: u32) -> usize {
        let mut remaining = utf16_offset;
        for line in 0..self.line_count() as u32 {
            let (start, end) = match self.line_range(text, line) {
                Some(range) => range,
                None => break,
            };
            let content_units = utf16_len(&text[start..end]);
            if remaining <= content_units {
                return self.byte_offset(
                    text,
                    Position {
                        line,
                        character: remaining,
                    },
                );
            }
            remaining -= content_units;
            let term = self.line_terminator_len(text, line) as u32;
            if remaining < term {
                // Offset lands inside a terminator: clamp to the line content end.
                return end;
            }
            remaining -= term;
        }
        text.len()
    }

    /// VFS-004: byte offset → UTF-16 whole-text offset (clamped, floored to a character boundary).
    pub fn byte_offset_to_utf16(&self, text: &str, byte_offset: usize) -> u32 {
        let pos = self.position_of(text, byte_offset);
        let line = pos.line as usize;
        let mut total = 0u32;
        for l in 0..line {
            let (start, end) = match self.line_range(text, l as u32) {
                Some(range) => range,
                None => break,
            };
            total += utf16_len(&text[start..end]);
            total += self.line_terminator_len(text, l as u32) as u32;
        }
        let line_start = self.line_starts.get(line).copied().unwrap_or(0) as usize;
        let clamped = byte_offset.min(text.len());
        let clamped = {
            let mut o = clamped;
            while o > line_start && !text.is_char_boundary(o) {
                o -= 1;
            }
            o
        };
        if clamped > line_start {
            total
                + utf16_len(
                    &text[line_start
                        ..clamped.min(
                            self.line_range(text, pos.line)
                                .map(|(_, e)| e)
                                .unwrap_or(clamped),
                        )],
                )
        } else {
            total
        }
    }
}

/// UTF-16 code unit length of a string (exact counting: emoji=2, BMP=1).
pub fn utf16_len(s: &str) -> u32 {
    s.chars().map(|c| c.len_utf16() as u32).sum()
}

/// Document buffer: `Arc<str>` text + an `Arc<LineIndex>` index.
/// Cloning is O(1); edits produce a new buffer (copy-on-write, old snapshots stay valid as immutable —
/// VFS-011 "the parse cache holds only the latest valid snapshot" thereby guarantees a tear-free read side).
#[derive(Debug, Clone)]
pub struct DocumentBuffer {
    text: Arc<str>,
    index: Arc<LineIndex>,
}

impl DocumentBuffer {
    pub fn new(text: impl Into<Arc<str>>) -> DocumentBuffer {
        let text = text.into();
        let index = Arc::new(LineIndex::new(&text));
        DocumentBuffer { text, index }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn index(&self) -> &LineIndex {
        &self.index
    }

    /// Apply one change (full or ranged), producing a new buffer.
    /// Incremental coordinates go through exact VFS-004 conversion; out-of-range coordinates clamp (no panic).
    pub fn apply_change(&self, change: &TextChange) -> DocumentBuffer {
        match change.range {
            None => DocumentBuffer::new(Arc::from(change.text.as_str())),
            Some(range) => {
                let start = self.index.byte_offset(&self.text, range.start);
                let end = self.index.byte_offset(&self.text, range.end);
                let (start, end) = if start <= end {
                    (start, end)
                } else {
                    (end, start)
                };
                let mut text =
                    String::with_capacity(self.text.len() - (end - start) + change.text.len());
                text.push_str(&self.text[..start]);
                text.push_str(&change.text);
                text.push_str(&self.text[end..]);
                DocumentBuffer::new(Arc::from(text.as_str()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_index_basics_lf() {
        let text = "a\nbb\nccc";
        let index = LineIndex::new(text);
        assert_eq!(index.line_count(), 3);
        assert_eq!(index.line_range(text, 0), Some((0, 1)));
        assert_eq!(index.line_range(text, 1), Some((2, 4)));
        assert_eq!(index.line_range(text, 2), Some((5, 8)));
        assert_eq!(index.line_range(text, 3), None);
        assert_eq!(index.line_terminator_len(text, 2), 0);
    }

    #[test]
    fn line_index_crlf_content_excludes_cr() {
        let text = "a\r\nbb\r\n";
        let index = LineIndex::new(text);
        assert_eq!(index.line_count(), 3);
        // Line 0 content "a" (no \r\n), line 1 content "bb", line 2 is empty and is the last line.
        assert_eq!(index.line_range(text, 0), Some((0, 1)));
        assert_eq!(index.line_range(text, 1), Some((3, 5)));
        assert_eq!(index.line_range(text, 2), Some((7, 7)));
        assert_eq!(index.line_terminator_len(text, 0), 2);
        assert_eq!(index.line_terminator_len(text, 1), 2);
        assert_eq!(index.line_terminator_len(text, 2), 0);
    }

    #[test]
    fn emoji_surrogate_pair_positions() {
        // "👍x": U+1F44D = 4 bytes / 2 UTF-16 units.
        let text = "👍x";
        let index = LineIndex::new(text);
        assert_eq!(index.byte_offset(text, Position::new(0, 0)), 0);
        assert_eq!(index.byte_offset(text, Position::new(0, 1)), 0); // Surrogate pair middle clamps
        assert_eq!(index.byte_offset(text, Position::new(0, 2)), 4);
        assert_eq!(index.byte_offset(text, Position::new(0, 3)), 5);
        assert_eq!(index.position_of(text, 0), Position::new(0, 0));
        assert_eq!(index.position_of(text, 4), Position::new(0, 2));
        assert_eq!(index.position_of(text, 5), Position::new(0, 3));
    }

    #[test]
    fn buffer_ranged_edit_replaces_exactly() {
        let buffer = DocumentBuffer::new("hello\nworld");
        // Replace line 1's "world" with "W".
        let change = TextChange::ranged(Range::new(Position::new(1, 0), Position::new(1, 5)), "W");
        let next = buffer.apply_change(&change);
        assert_eq!(next.text(), "hello\nW");
    }

    #[test]
    fn buffer_full_edit_and_cow_snapshot_semantics() {
        let buffer = DocumentBuffer::new("abc");
        let snapshot = buffer.clone();
        let next = buffer.apply_change(&TextChange::full("xyz"));
        assert_eq!(snapshot.text(), "abc"); // The old snapshot is unaffected
        assert_eq!(next.text(), "xyz");
    }

    #[test]
    fn utf16_offset_helpers_round_trip() {
        let text = "👍\r\nab👍c\n";
        let index = LineIndex::new(text);
        for utf16 in [0u32, 1, 2, 3, 4, 5, 6, 7, 8, 9] {
            let byte = index.utf16_offset_to_byte(text, utf16);
            let back = index.byte_offset_to_utf16(text, byte);
            // Under clamp semantics, back may be smaller than the original (landing on a terminator/surrogate middle),
            // but never larger; monotonic and reproducible.
            assert!(back <= utf16, "utf16 {utf16} → byte {byte} → {back}");
        }
    }

    #[test]
    fn lf_terminator_len_is_one_for_non_last_lines() {
        // A non-last-line LF terminator has length 1 (the last line is 0, CRLF is 2).
        let text = "a\nbb\nccc";
        let index = LineIndex::new(text);
        assert_eq!(index.line_terminator_len(text, 0), 1);
        assert_eq!(index.line_terminator_len(text, 1), 1);
    }

    #[test]
    fn position_of_floors_mid_char_offset_to_char_boundary() {
        // "a\n👍x\nz": the emoji spans bytes 2 to 6; bytes 3/4/5 are all mid-character → floor.
        let text = "a\n👍x\nz";
        let index = LineIndex::new(text);
        assert_eq!(index.position_of(text, 3), Position::new(1, 0));
        assert_eq!(index.position_of(text, 4), Position::new(1, 0));
        assert_eq!(index.position_of(text, 5), Position::new(1, 0));
        assert_eq!(index.position_of(text, 6), Position::new(1, 2));
        // Out-of-range offset clamps to end of text.
        assert_eq!(index.position_of(text, 999), Position::new(2, 1));
    }

    #[test]
    fn utf16_offset_beyond_document_clamps_to_text_end() {
        let text = "ab\n";
        let index = LineIndex::new(text);
        // Whole-text UTF-16 length = 2 content + 1 terminator = 3; beyond that → end-of-text byte offset.
        assert_eq!(index.utf16_offset_to_byte(text, 100), text.len());
    }

    #[test]
    fn byte_offset_to_utf16_floors_mid_char_offset() {
        // Bytes 1/2/3 land inside the emoji → floor to a character boundary before counting.
        let text = "👍x\ny";
        let index = LineIndex::new(text);
        assert_eq!(index.byte_offset_to_utf16(text, 1), 0);
        assert_eq!(index.byte_offset_to_utf16(text, 3), 0);
        assert_eq!(index.byte_offset_to_utf16(text, 4), 2);
        // Out-of-range byte offset clamps to end of text: whole-text UTF-16 = 2+1+1+1 = 5, no panic.
        assert_eq!(index.byte_offset_to_utf16(text, 999), 5);
    }

    #[test]
    fn buffer_index_accessor_exposes_line_index() {
        let buffer = DocumentBuffer::new("ab\ncd");
        // index() accessor: the same index, shared via the O(1) clone face.
        assert_eq!(buffer.index().line_count(), 2);
        assert_eq!(
            buffer
                .index()
                .byte_offset(buffer.text(), Position::new(1, 1)),
            4
        );
    }

    #[test]
    fn buffer_ranged_edit_with_inverted_range_swaps_ends() {
        // LSP does not guarantee start <= end; an inverted range is handled as (min,max), no panic.
        let buffer = DocumentBuffer::new("hello");
        let change = TextChange::ranged(Range::new(Position::new(0, 3), Position::new(0, 1)), "XY");
        let next = buffer.apply_change(&change);
        assert_eq!(next.text(), "hXYlo");
    }
}
