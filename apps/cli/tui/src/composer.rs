//! The composer: the multi-line input buffer with a cursor + submitted-prompt
//! history recall.
//!
//! Backend-neutral editing state (no ratatui/crossterm types on the model): the
//! app routes key semantics into these methods and reads [`Composer::lines`] +
//! [`Composer::cursor_row_col`] to render. The buffer is a `Vec<char>` so cursor
//! indexing is O(1) and free of byte/char-boundary bugs.
//!
//! Multi-line: `Enter` submits, a modified `Enter` (Alt/Shift) inserts a
//! newline. `Up`/`Down` move the cursor between lines, and recall history only
//! from an empty buffer or an unedited recalled entry at a text boundary.
//!
//! Rendering lives in the separate [`ComposerView`] (the model above stays
//! backend-neutral): a [`Renderable`] that draws codex's borderless shape (a
//! background-styled block with a bold `›` gutter prompt) into
//! `(Rect, &mut Buffer)` and reports the CJK-aware cursor position.

use std::ops::Range;

use lingxi_core::types::utf16_json::Utf16JsonProjection;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::Span;
use ratatui::widgets::Widget;

use crate::renderable::Renderable;

fn source_segments_from_text(text: &str) -> Vec<Vec<u16>> {
    text.chars()
        .map(|character| {
            let mut buffer = [0; 2];
            character.encode_utf16(&mut buffer).to_vec()
        })
        .collect()
}

fn display_segments_from_units(units: &[u16]) -> (Vec<char>, Vec<Vec<u16>>) {
    let mut chars = Vec::new();
    let mut segments = Vec::new();
    let mut index = 0;
    while index < units.len() {
        let unit = units[index];
        if (0xd800..=0xdbff).contains(&unit)
            && units
                .get(index + 1)
                .is_some_and(|next| (0xdc00..=0xdfff).contains(next))
        {
            let low = units[index + 1];
            let scalar = 0x10000 + ((u32::from(unit) - 0xd800) << 10) + u32::from(low) - 0xdc00;
            chars.push(char::from_u32(scalar).expect("paired UTF-16 is a scalar"));
            segments.push(vec![unit, low]);
            index += 2;
        } else {
            chars.push(char::from_u32(u32::from(unit)).unwrap_or('\u{fffd}'));
            segments.push(vec![unit]);
            index += 1;
        }
    }
    (chars, segments)
}

fn flatten_source_segments(segments: &[Vec<u16>]) -> Vec<u16> {
    segments.iter().flatten().copied().collect()
}

/// Maximum composer content lines shown before the box stops growing and the
/// content scrolls to follow the cursor.
pub const MAX_VISIBLE_LINES: usize = 6;

/// The exact text mutation produced by one composer edit.
///
/// Keeping this separate from the rendered buffer lets accessibility surfaces
/// announce only the current character/deletion instead of re-reading the
/// entire input line on every key.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EditDelta {
    /// Text inserted by the edit, in logical order.
    pub inserted: String,
    /// Text removed by the edit, in logical order.
    pub deleted: String,
}

impl EditDelta {
    /// An insertion-only delta.
    #[must_use]
    pub fn inserted(text: impl Into<String>) -> Self {
        Self {
            inserted: text.into(),
            deleted: String::new(),
        }
    }

    /// A deletion-only delta.
    #[must_use]
    pub fn deleted(text: impl Into<String>) -> Self {
        Self {
            inserted: String::new(),
            deleted: text.into(),
        }
    }

    /// Whether this edit changed no text.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.inserted.is_empty() && self.deleted.is_empty()
    }

    /// Derive the single contiguous edit between two composer snapshots.
    ///
    /// Composer key operations mutate one contiguous range, so a shared
    /// prefix/suffix diff yields the exact inserted/deleted text without
    /// exposing internal cursor indices to the Vim layer.
    #[must_use]
    pub fn between(before: &str, after: &str) -> Self {
        if before == after {
            return Self::default();
        }
        let before_chars = before.chars().collect::<Vec<_>>();
        let after_chars = after.chars().collect::<Vec<_>>();
        let prefix = before_chars
            .iter()
            .zip(&after_chars)
            .take_while(|(left, right)| left == right)
            .count();
        let max_suffix = before_chars.len().min(after_chars.len()) - prefix;
        let suffix = before_chars[prefix..]
            .iter()
            .rev()
            .zip(after_chars[prefix..].iter().rev())
            .take(max_suffix)
            .take_while(|(left, right)| left == right)
            .count();
        Self {
            inserted: after_chars[prefix..after_chars.len() - suffix]
                .iter()
                .collect(),
            deleted: before_chars[prefix..before_chars.len() - suffix]
                .iter()
                .collect(),
        }
    }
}

/// The input buffer + cursor + submitted-prompt history.
#[derive(Debug, Default)]
pub struct Composer {
    chars: Vec<char>,
    /// Exact UTF-16 units for each corresponding display character. Valid
    /// surrogate pairs occupy one display slot; isolated units display as
    /// U+FFFD while remaining unchanged here.
    source_segments: Vec<Vec<u16>>,
    /// Cursor position as a char index in `0..=chars.len()`.
    cursor: usize,
    /// Submitted prompts, oldest first.
    history: Vec<Vec<u16>>,
    /// `None` while editing the live buffer; `Some(i)` while browsing
    /// `history[i]`.
    browse: Option<usize>,
    /// The live buffer saved while browsing history (restored on return).
    stash: Vec<u16>,
    /// Visual-selection anchor (char index); `Some` while a selection is active.
    anchor: Option<usize>,
    /// The inner width the view last wrapped at (0 = never rendered). Written
    /// by [`ComposerView`] during render so `Up`/`Down` can move across
    /// VISUAL (soft-wrapped) rows — codex's textarea wrap-cache seam.
    last_wrap_width: std::cell::Cell<u16>,
    /// Sticky target display column for consecutive `Up`/`Down` moves (codex
    /// `preferred_col`): set on the first vertical move, kept while moving
    /// through shorter lines, cleared by any other edit or motion.
    preferred_col: Option<usize>,
    /// Lazily computed visual rows for `(width, revision)` — recomputed by
    /// [`Self::rows_for`] only when the width or the text changes, so the
    /// per-frame render/height/cursor passes and Up/Down share one layout
    /// instead of rescanning the buffer each call (codex `WrapCache`).
    wrap_cache: std::cell::RefCell<Option<WrapCache>>,
    /// Bumped on every text mutation; part of the wrap-cache key.
    revision: u64,
}

/// Cached [`wrap_layout`] output plus the key it was computed for.
#[derive(Debug)]
struct WrapCache {
    width: u16,
    revision: u64,
    rows: Vec<Range<usize>>,
}

/// One display column per char, except wide (CJK/emoji) chars.
fn char_width(c: char) -> usize {
    unicode_width::UnicodeWidthChar::width(c).unwrap_or(0)
}

/// Word-wrap `chars` at `width` display columns into visual rows of char
/// ranges — the single source of truth shared by rendering, cursor
/// positioning, scrolling and `Up`/`Down` movement (codex `wrap_ranges`).
///
/// Greedy first-fit: whole words move to the next row when they don't fit;
/// words wider than a full row break at display-column boundaries; trailing
/// spaces stay on the row they follow (and may overflow — rendering clips).
///
/// Each returned range carries a +1 sentinel slot past its drawable content
/// (`chars[start..end - 1]`): the terminating `\n`, the first char of the
/// next row (soft wrap), or one-past-the-end on the final row. The sentinel
/// makes ranges overlap so a cursor ON a soft boundary belongs to the LATER
/// row (`row_index` picks the last row whose start ≤ cursor), exactly like
/// codex's `wrapped_line_index_by_start`.
fn wrap_layout(chars: &[char], width: usize) -> Vec<Range<usize>> {
    let mut rows = Vec::new();
    let mut line_start = 0usize;
    loop {
        let line_end = chars[line_start..]
            .iter()
            .position(|&c| c == '\n')
            .map_or(chars.len(), |i| line_start + i);
        wrap_logical_line(chars, line_start, line_end, width, &mut rows);
        if line_end >= chars.len() {
            break;
        }
        line_start = line_end + 1;
    }
    rows
}

/// Wrap one logical line `[start, end)` (no `\n` inside) into `rows`.
fn wrap_logical_line(
    chars: &[char],
    start: usize,
    end: usize,
    width: usize,
    rows: &mut Vec<Range<usize>>,
) {
    if width == 0 {
        rows.push(start..end + 1);
        return;
    }
    let mut row_start = start;
    let mut col = 0usize;
    let mut i = start;
    while i < end {
        if chars[i] == ' ' {
            // Trailing spaces stay on the current row (may overflow the
            // width; rendering clips them — textwrap/codex behavior).
            col += 1;
            i += 1;
            continue;
        }
        // Measure the word [i, j).
        let mut j = i;
        let mut w = 0usize;
        while j < end && chars[j] != ' ' {
            w += char_width(chars[j]);
            j += 1;
        }
        if col > 0 && col + w > width {
            // The whole word moves to a fresh row (+1 sentinel overlap).
            rows.push(row_start..i + 1);
            row_start = i;
            col = 0;
        }
        if w > width {
            // A word wider than a full row breaks at column boundaries.
            while i < j {
                let cw = char_width(chars[i]);
                if col > 0 && col + cw > width {
                    rows.push(row_start..i + 1);
                    row_start = i;
                    col = 0;
                }
                col += cw;
                i += 1;
            }
        } else {
            col += w;
            i = j;
        }
    }
    rows.push(row_start..end + 1);
}

/// The visual row a cursor char-index belongs to: the LAST row whose start is
/// ≤ `pos` (sentinel overlap assigns soft-boundary positions to the later
/// row — codex `wrapped_line_index_by_start`).
fn row_index(rows: &[Range<usize>], pos: usize) -> usize {
    rows.partition_point(|r| r.start <= pos).saturating_sub(1)
}

impl Composer {
    /// The current buffer text (may contain `\n`).
    #[must_use]
    pub fn text(&self) -> String {
        self.chars.iter().collect()
    }

    /// The exact source projection for the current logical buffer.
    #[must_use]
    pub fn source_projection(&self) -> Utf16JsonProjection {
        let units = flatten_source_segments(&self.source_segments);
        Utf16JsonProjection::root_string(self.text(), units)
            .expect("composer display is derived from its exact source units")
    }

    /// Exact UTF-16 units for command routing and source-preserving completion.
    #[must_use]
    pub fn source_units(&self) -> Vec<u16> {
        flatten_source_segments(&self.source_segments)
    }

    /// Removing text can make two previously isolated surrogates adjacent.
    /// Merge that boundary into one display character, keeping the cursor
    /// after the newly formed scalar instead of between its UTF-16 units.
    fn join_source_surrogates_at(&mut self, boundary: usize) {
        let Some(previous) = boundary.checked_sub(1) else {
            return;
        };
        let (Some([high]), Some([low])) = (
            self.source_segments.get(previous).map(Vec::as_slice),
            self.source_segments.get(boundary).map(Vec::as_slice),
        ) else {
            return;
        };
        let (high, low) = (*high, *low);
        if !(0xd800..=0xdbff).contains(&high) || !(0xdc00..=0xdfff).contains(&low) {
            return;
        }
        self.source_segments[previous].push(low);
        self.source_segments.remove(boundary);
        self.chars[previous] = char::decode_utf16([high, low])
            .next()
            .expect("surrogate pair has one scalar")
            .expect("checked high and low surrogate pair");
        self.chars.remove(boundary);
        if self.cursor > boundary {
            self.cursor -= 1;
        }
        if let Some(anchor) = self.anchor.as_mut() {
            if *anchor > boundary {
                *anchor -= 1;
            }
        }
    }
    /// Whether the buffer holds no characters at all.
    ///
    /// O(1) and allocation-free, unlike [`Self::text`], which collects the
    /// `Vec<char>` into a fresh `String`. The key path asks this on EVERY
    /// keystroke (the ←-on-empty gesture needs to know emptiness before and
    /// after each key), so it must not allocate.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.chars.is_empty()
    }

    /// Whether the buffer is empty ignoring surrounding whitespace.
    #[must_use]
    pub fn is_blank(&self) -> bool {
        self.text().trim().is_empty()
    }

    /// The buffer split into visual lines (always at least one line).
    #[must_use]
    pub fn lines(&self) -> Vec<String> {
        self.text().split('\n').map(str::to_string).collect()
    }

    /// The cursor's `(row, col)` in the line grid (both 0-based, in `char`s).
    #[must_use]
    pub fn cursor_row_col(&self) -> (usize, usize) {
        let mut row = 0;
        let mut col = 0;
        for &c in &self.chars[..self.cursor] {
            if c == '\n' {
                row += 1;
                col = 0;
            } else {
                col += 1;
            }
        }
        (row, col)
    }

    /// Check whether a repeated motion made progress without scanning the text.
    pub(crate) fn cursor_index(&self) -> usize {
        self.cursor
    }

    /// Insert a character at the cursor (adopts the browsed history line as the
    /// live buffer first).
    pub fn insert(&mut self, c: char) -> EditDelta {
        self.detach_history();
        self.chars.insert(self.cursor, c);
        let mut buffer = [0; 2];
        self.source_segments
            .insert(self.cursor, c.encode_utf16(&mut buffer).to_vec());
        self.cursor += 1;
        EditDelta::inserted(c.to_string())
    }

    /// Insert a newline at the cursor (modified-Enter).
    pub fn insert_newline(&mut self) -> EditDelta {
        self.insert('\n')
    }

    /// Replace the whole buffer with `text`, cursor at the end (used by command
    /// completion). Detaches any history browsing.
    pub fn replace_all(&mut self, text: &str) {
        self.detach_history();
        self.chars = text.chars().collect();
        self.source_segments = source_segments_from_text(text);
        self.cursor = self.chars.len();
    }

    /// Replace the buffer from exact UTF-16 source units, preserving isolated
    /// surrogates while the cursor and renderer use display characters.
    pub fn replace_all_source_units(&mut self, units: &[u16]) {
        self.detach_history();
        (self.chars, self.source_segments) = display_segments_from_units(units);
        self.cursor = self.chars.len();
    }

    /// If the whitespace-delimited token ending at the cursor starts with `@`,
    /// return `(at_index, fragment)` — the char index of the `@` and the text
    /// between it and the cursor (used to drive `@file` completion).
    #[must_use]
    pub fn at_fragment(&self) -> Option<(usize, String)> {
        let mut start = self.cursor;
        while start > 0 && !self.chars[start - 1].is_whitespace() {
            start -= 1;
        }
        if start < self.cursor && self.chars[start] == '@' {
            let fragment = self.chars[start + 1..self.cursor].iter().collect();
            Some((start, fragment))
        } else {
            None
        }
    }

    /// If the whitespace-delimited token ending at the cursor is an emoji
    /// shortcode (`:hea` / `:heart:`), return its start and filter fragment.
    /// Tokens containing a second non-terminal `:` are not shortcode
    /// candidates (for example URLs and `key:value` text).
    #[must_use]
    pub fn emoji_fragment(&self) -> Option<(usize, String)> {
        let mut start = self.cursor;
        while start > 0 && !self.chars[start - 1].is_whitespace() {
            start -= 1;
        }
        if start >= self.cursor || self.chars[start] != ':' {
            return None;
        }
        let fragment: String = self.chars[start + 1..self.cursor].iter().collect();
        let core = fragment.strip_suffix(':').unwrap_or(&fragment);
        if core.is_empty()
            || core
                .chars()
                .any(|ch| !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '+' | '-')))
        {
            return None;
        }
        Some((start, fragment))
    }

    /// Replace the complete shortcode token (including an optional trailing
    /// `:`) with the selected emoji glyph.
    pub fn complete_emoji(&mut self, start: usize, insert: &str) {
        self.detach_history();
        let end = self.cursor.min(self.chars.len());
        if start <= end {
            self.chars.splice(start..end, insert.chars());
            self.source_segments
                .splice(start..end, source_segments_from_text(insert));
            self.cursor = start + insert.chars().count();
            self.join_source_surrogates_at(self.cursor);
        }
    }

    /// Replace the current `@`-token's fragment (from just after the `@` at
    /// `at_index` up to the cursor) with `insert`, leaving the cursor after it.
    pub fn complete_at(&mut self, at_index: usize, insert: &str) {
        self.detach_history();
        let start = at_index + 1;
        let end = self.cursor.min(self.chars.len());
        if start <= end {
            self.chars.splice(start..end, insert.chars());
            self.source_segments
                .splice(start..end, source_segments_from_text(insert));
            self.cursor = start + insert.chars().count();
            self.join_source_surrogates_at(self.cursor);
        }
    }

    /// Delete the character before the cursor (`Backspace`).
    pub fn backspace(&mut self) -> EditDelta {
        self.detach_history();
        if self.cursor > 0 {
            self.cursor -= 1;
            self.source_segments.remove(self.cursor);
            let deleted = self.chars.remove(self.cursor).to_string();
            self.join_source_surrogates_at(self.cursor);
            return EditDelta::deleted(deleted);
        }
        EditDelta::default()
    }

    /// Delete the character at the cursor (`Delete`).
    pub fn delete(&mut self) -> EditDelta {
        self.detach_history();
        if self.cursor < self.chars.len() {
            self.source_segments.remove(self.cursor);
            let deleted = self.chars.remove(self.cursor).to_string();
            self.join_source_surrogates_at(self.cursor);
            return EditDelta::deleted(deleted);
        }
        EditDelta::default()
    }

    /// Move the cursor one char left.
    pub fn move_left(&mut self) {
        self.cursor = self.cursor.saturating_sub(1);
        self.preferred_col = None;
    }

    /// Move the cursor one char right.
    pub fn move_right(&mut self) {
        if self.cursor < self.chars.len() {
            self.cursor += 1;
        }
        self.preferred_col = None;
    }

    /// Move the cursor to the start of the current line.
    pub fn home(&mut self) {
        self.cursor = self.line_start(self.cursor);
        self.preferred_col = None;
    }

    /// Move the cursor to the end of the current line.
    pub fn end(&mut self) {
        self.cursor = self.line_end(self.cursor);
        self.preferred_col = None;
    }

    /// Move the cursor to the start of the previous word.
    pub fn move_word_left(&mut self) {
        self.cursor = self.word_left_from(self.cursor);
        self.preferred_col = None;
    }

    /// Move the cursor to the start of the next word.
    pub fn move_word_right(&mut self) {
        let mut i = self.cursor;
        while i < self.chars.len() && self.chars[i].is_whitespace() {
            i += 1;
        }
        while i < self.chars.len() && !self.chars[i].is_whitespace() {
            i += 1;
        }
        self.cursor = i;
        self.preferred_col = None;
    }

    /// Vim `w`: move to the START of the next word (skip the rest of the current
    /// word, then any whitespace).
    pub fn next_word_start(&mut self) {
        let mut i = self.cursor;
        while i < self.chars.len() && !self.chars[i].is_whitespace() {
            i += 1;
        }
        while i < self.chars.len() && self.chars[i].is_whitespace() {
            i += 1;
        }
        self.cursor = i;
        self.preferred_col = None;
    }

    /// Vim `e`: move to the END of the current/next word (advance at least one,
    /// skip whitespace, then land on the last char of the word).
    pub fn word_end(&mut self) {
        let mut i = self.cursor + 1;
        while i < self.chars.len() && self.chars[i].is_whitespace() {
            i += 1;
        }
        while i + 1 < self.chars.len() && !self.chars[i + 1].is_whitespace() {
            i += 1;
        }
        self.cursor = i.min(self.chars.len().saturating_sub(1));
        self.preferred_col = None;
    }

    /// Begin a visual selection anchored at the cursor.
    pub fn start_selection(&mut self) {
        self.anchor = Some(self.cursor);
    }

    /// Drop any active selection.
    pub fn clear_selection(&mut self) {
        self.anchor = None;
    }

    /// Whether a selection is active.
    #[must_use]
    pub fn has_selection(&self) -> bool {
        self.anchor.is_some()
    }

    /// The inclusive-of-cursor selection span `[start, end)` in char indices
    /// (anchor..=cursor, normalized), or `None` when no selection is active.
    #[must_use]
    pub fn selection_range(&self) -> Option<(usize, usize)> {
        self.anchor.map(|a| {
            let lo = a.min(self.cursor);
            let hi = a.max(self.cursor);
            // Vim visual is inclusive of the cursor cell.
            (lo, (hi + 1).min(self.chars.len()))
        })
    }

    /// The selected text, or `None` when no selection is active.
    #[must_use]
    pub fn selected_text(&self) -> Option<String> {
        self.selection_range()
            .map(|(lo, hi)| self.chars[lo..hi].iter().collect())
    }

    /// Delete the active selection, returning the removed text; clears the
    /// selection and places the cursor at its start. `None` when inactive.
    pub fn delete_selection(&mut self) -> Option<String> {
        let (lo, hi) = self.selection_range()?;
        self.detach_history();
        let removed: String = self.chars.drain(lo..hi).collect();
        self.source_segments.drain(lo..hi);
        self.cursor = lo;
        self.anchor = None;
        self.join_source_surrogates_at(self.cursor);
        Some(removed)
    }

    /// The last `n` chars before the cursor (paste-burst retro-capture
    /// window) — bounded so the hot input path never copies the whole
    /// buffer prefix.
    #[must_use]
    pub fn chars_before_cursor(&self, n: usize) -> String {
        let start = self.cursor.saturating_sub(n);
        self.chars[start..self.cursor].iter().collect()
    }

    /// Remove the `n` chars immediately before the cursor (paste-burst
    /// retro-capture: they were typed, then reclassified as pasted text and
    /// moved into the burst buffer).
    pub fn remove_chars_before_cursor(&mut self, n: usize) {
        self.detach_history();
        let start = self.cursor.saturating_sub(n);
        self.chars.drain(start..self.cursor);
        self.source_segments.drain(start..self.cursor);
        self.cursor = start;
        self.join_source_surrogates_at(self.cursor);
    }

    /// Insert a string at the cursor (used by vim paste), cursor after it.
    pub fn insert_str(&mut self, s: &str) -> EditDelta {
        self.detach_history();
        let chars: Vec<char> = s.chars().collect();
        let n = chars.len();
        self.chars.splice(self.cursor..self.cursor, chars);
        self.source_segments
            .splice(self.cursor..self.cursor, source_segments_from_text(s));
        self.cursor += n;
        EditDelta::inserted(s)
    }

    /// Delete from the cursor back to the previous word boundary.
    pub fn delete_word(&mut self) -> EditDelta {
        self.detach_history();
        let target = self.word_left_from(self.cursor);
        let deleted = self.chars[target..self.cursor].iter().collect::<String>();
        self.chars.drain(target..self.cursor);
        self.source_segments.drain(target..self.cursor);
        self.cursor = target;
        self.join_source_surrogates_at(self.cursor);
        EditDelta::deleted(deleted)
    }

    /// Delete from the start of the current line up to the cursor.
    pub fn kill_to_line_start(&mut self) -> EditDelta {
        self.detach_history();
        let start = self.line_start(self.cursor);
        let deleted = self.chars[start..self.cursor].iter().collect::<String>();
        self.chars.drain(start..self.cursor);
        self.source_segments.drain(start..self.cursor);
        self.cursor = start;
        self.join_source_surrogates_at(self.cursor);
        EditDelta::deleted(deleted)
    }

    /// Delete from the cursor to the end of the current line (vim `D`).
    pub fn kill_to_line_end(&mut self) -> EditDelta {
        self.detach_history();
        let end = self.line_end(self.cursor);
        let deleted = self.chars[self.cursor..end].iter().collect::<String>();
        self.chars.drain(self.cursor..end);
        self.source_segments.drain(self.cursor..end);
        self.join_source_surrogates_at(self.cursor);
        EditDelta::deleted(deleted)
    }

    /// Delete the whole current line, including its trailing newline (vim `dd`).
    pub fn delete_line(&mut self) -> EditDelta {
        self.detach_history();
        let start = self.line_start(self.cursor);
        let mut end = self.line_end(self.cursor);
        if end < self.chars.len() && self.chars[end] == '\n' {
            end += 1;
        }
        let deleted = self.chars[start..end].iter().collect::<String>();
        self.chars.drain(start..end);
        self.source_segments.drain(start..end);
        self.cursor = start.min(self.chars.len());
        self.join_source_surrogates_at(self.cursor);
        EditDelta::deleted(deleted)
    }

    /// Move the cursor up one line preserving the column (vim `k`); unlike
    /// [`Self::up`], never recalls history.
    pub fn cursor_line_up(&mut self) {
        let (row, col) = self.cursor_row_col();
        if row > 0 {
            self.set_cursor_row_col(row - 1, col);
        }
    }

    /// Move the cursor down one line preserving the column (vim `j`); unlike
    /// [`Self::down`], never recalls history.
    pub fn cursor_line_down(&mut self) {
        let (row, col) = self.cursor_row_col();
        if row + 1 < self.lines().len() {
            self.set_cursor_row_col(row + 1, col);
        }
    }

    fn line_start(&self, from: usize) -> usize {
        let mut i = from;
        while i > 0 && self.chars[i - 1] != '\n' {
            i -= 1;
        }
        i
    }

    fn line_end(&self, from: usize) -> usize {
        let mut i = from;
        while i < self.chars.len() && self.chars[i] != '\n' {
            i += 1;
        }
        i
    }

    fn word_left_from(&self, from: usize) -> usize {
        let mut i = from;
        while i > 0 && self.chars[i - 1].is_whitespace() {
            i -= 1;
        }
        while i > 0 && !self.chars[i - 1].is_whitespace() {
            i -= 1;
        }
        i
    }

    /// The visual rows wrapped at `width`, through the `(width, revision)`
    /// cache — recomputed only when the width or the text changed.
    fn rows_for(&self, width: u16) -> std::cell::Ref<'_, Vec<Range<usize>>> {
        {
            let mut cache = self.wrap_cache.borrow_mut();
            let stale = cache
                .as_ref()
                .is_none_or(|c| c.width != width || c.revision != self.revision);
            if stale {
                *cache = Some(WrapCache {
                    width,
                    revision: self.revision,
                    rows: wrap_layout(&self.chars, usize::from(width)),
                });
            }
        }
        std::cell::Ref::map(self.wrap_cache.borrow(), |c| &c.as_ref().unwrap().rows)
    }

    /// The current visual-row layout at the width the view last rendered at,
    /// or `None` before the first render (logical-line fallback).
    fn visual_rows(&self) -> Option<Vec<Range<usize>>> {
        let width = self.last_wrap_width.get();
        (width > 0).then(|| self.rows_for(width).clone())
    }

    /// The cursor's display column within visual row `row` (CJK-aware).
    fn display_col_in(&self, row: &Range<usize>) -> usize {
        self.chars[row.start..self.cursor]
            .iter()
            .map(|&c| char_width(c))
            .sum()
    }

    /// Place the cursor at display column `target` on the visual row `row`
    /// (clamped to the row's drawable content — codex
    /// `move_to_display_col_on_line`).
    fn set_display_col_in(&mut self, row: &Range<usize>, target: usize) {
        let content_end = (row.end - 1).min(self.chars.len());
        let mut col = 0usize;
        for i in row.start..content_end {
            let cw = char_width(self.chars[i]);
            if col + cw > target {
                self.cursor = i;
                return;
            }
            col += cw;
        }
        // Landing past the row's content: on a SOFT-wrapped row the boundary
        // index is the NEXT row's start (sentinel overlap), so parking there
        // would bounce `row_index` forward again and Up/Down could never
        // leave a full-width row — stop on the row's last char instead. Hard
        // (newline-terminated) and final rows keep the true end-of-content.
        let soft = content_end < self.chars.len() && self.chars[content_end] != '\n';
        self.cursor = if soft {
            content_end.saturating_sub(1).max(row.start)
        } else {
            content_end
        };
    }

    /// `Up`: move the cursor to the previous VISUAL row preserving the display
    /// column (sticky across shorter lines), or recall the previous history
    /// entry from an empty draft or unedited recall at either text boundary.
    /// Falls back to logical-line
    /// movement before the first render (codex `move_cursor_up`).
    pub fn up(&mut self) {
        if self.can_recall_history() {
            self.history_prev();
            return;
        }
        if let Some(rows) = self.visual_rows() {
            let idx = row_index(&rows, self.cursor);
            if idx == 0 {
                self.history_prev();
                return;
            }
            let col = self
                .preferred_col
                .unwrap_or_else(|| self.display_col_in(&rows[idx]));
            self.preferred_col = Some(col);
            self.set_display_col_in(&rows[idx - 1], col);
            return;
        }
        let (row, col) = self.cursor_row_col();
        if row == 0 {
            self.history_prev();
        } else {
            self.set_cursor_row_col(row - 1, col);
        }
    }

    /// `Down`: move the cursor to the next VISUAL row preserving the display
    /// column (sticky across shorter lines), or recall the next history entry
    /// from unedited recall at either text boundary. Falls back to logical-line movement
    /// before the first render (codex `move_cursor_down`).
    pub fn down(&mut self) {
        if self.can_recall_history() {
            self.history_next();
            return;
        }
        if let Some(rows) = self.visual_rows() {
            let idx = row_index(&rows, self.cursor);
            if idx + 1 >= rows.len() {
                self.history_next();
                return;
            }
            let col = self
                .preferred_col
                .unwrap_or_else(|| self.display_col_in(&rows[idx]));
            self.preferred_col = Some(col);
            self.set_display_col_in(&rows[idx + 1], col);
            return;
        }
        let (row, col) = self.cursor_row_col();
        if row + 1 >= self.lines().len() {
            self.history_next();
        } else {
            self.set_cursor_row_col(row + 1, col);
        }
    }

    /// Seed the recall history from the persistent prompt-history store
    /// (`history.jsonl`), OLDEST first — up-arrow recall walks backward from
    /// the end, so the last element is the first recall candidate. Called once
    /// at startup, before any live submission is pushed; a live [`Self::take`]
    /// then appends after the seeded entries exactly like claude-code's
    /// in-memory-before-disk merge order.
    pub fn seed_history(&mut self, entries: Vec<String>) {
        debug_assert!(self.history.is_empty(), "seed before live submissions");
        self.replace_history(entries);
    }

    /// Replace recall candidates after an acknowledged session switch.
    pub(crate) fn replace_history(&mut self, entries: Vec<String>) {
        self.history = entries
            .into_iter()
            .map(|entry| entry.encode_utf16().collect())
            .collect();
        self.browse = None;
    }

    /// Take the current text, pushing it to history (when non-blank) and
    /// resetting the buffer. Returns the raw (untrimmed) text.
    pub fn take(&mut self) -> Utf16JsonProjection {
        let text = self.text();
        let units = flatten_source_segments(&self.source_segments);
        if !text.trim().is_empty() {
            self.history.push(units.clone());
        }
        self.chars.clear();
        self.source_segments.clear();
        self.cursor = 0;
        self.anchor = None;
        self.browse = None;
        self.stash.clear();
        self.preferred_col = None;
        self.revision = self.revision.wrapping_add(1);
        Utf16JsonProjection::root_string(text, units)
            .expect("composer display is derived from its exact source units")
    }

    fn can_recall_history(&self) -> bool {
        !self.has_selection()
            && (self.chars.is_empty()
                || (self.browse.is_some() && (self.cursor == 0 || self.cursor == self.chars.len())))
    }

    /// Recall the previous (older) history entry.
    fn history_prev(&mut self) {
        if self.history.is_empty() || !self.can_recall_history() {
            return;
        }
        let next = match self.browse {
            None => {
                self.stash = flatten_source_segments(&self.source_segments);
                self.history.len() - 1
            }
            Some(0) => return,
            Some(i) => i - 1,
        };
        self.load_history(next);
    }

    /// Recall the next (newer) history entry, or restore the live buffer.
    fn history_next(&mut self) {
        if !self.can_recall_history() {
            return;
        }
        match self.browse {
            None => {}
            Some(i) if i + 1 < self.history.len() => self.load_history(i + 1),
            Some(_) => {
                let units = std::mem::take(&mut self.stash);
                (self.chars, self.source_segments) = display_segments_from_units(&units);
                self.cursor = self.chars.len();
                self.browse = None;
                self.preferred_col = None;
                self.revision = self.revision.wrapping_add(1);
            }
        }
    }

    fn load_history(&mut self, i: usize) {
        (self.chars, self.source_segments) = display_segments_from_units(&self.history[i]);
        self.cursor = self.chars.len();
        self.browse = Some(i);
        self.preferred_col = None;
        self.revision = self.revision.wrapping_add(1);
    }

    /// Editing a browsed history entry adopts it as the live buffer. Every
    /// edit funnels through here, so it also drops the sticky `Up`/`Down`
    /// column.
    fn detach_history(&mut self) {
        self.browse = None;
        self.stash.clear();
        self.preferred_col = None;
        self.revision = self.revision.wrapping_add(1);
    }

    fn set_cursor_row_col(&mut self, row: usize, col: usize) {
        let mut r = 0;
        let mut idx = 0;
        let mut line_start = 0;
        while idx < self.chars.len() && r < row {
            if self.chars[idx] == '\n' {
                r += 1;
                line_start = idx + 1;
            }
            idx += 1;
        }
        // Clamp the column to the target line's length.
        let mut end = line_start;
        while end < self.chars.len() && self.chars[end] != '\n' {
            end += 1;
        }
        self.cursor = (line_start + col).min(end);
    }
}

/// The composer's [`Renderable`] view: codex's borderless shape (a
/// background-styled block, no box glyphs) with a bold `›` prompt rendered
/// into a 2-column left gutter on the textarea's first visible row, scrolled
/// so the cursor row stays visible. The cursor position is reported in
/// DISPLAY columns (CJK/wide chars are 2 columns), clamped inside the inset
/// textarea.
///
/// When [`Self::attached_images`] is non-empty, dim `📎 label` indicator rows
/// are drawn above the prompt — claude-code input attachment parity. The
/// composer's height grows by one row per attached image.
///
/// Extracted from the former `RataApp::render_viewport`'s composer zone (plan
/// Phase 2): the view renders into `(Rect, &mut Buffer)`; only the terminal
/// draw boundary ([`crate::chat_widget::ChatWidget::render_frame`]) adapts a
/// [`crate::terminal::Frame`].
pub struct ComposerView<'a> {
    composer: &'a Composer,
    /// Non-editable argument hint appended after the draft's rendered text.
    argument_hint: Option<&'a str>,
    /// Session accent tint (`/color`): there is no border to tint since the
    /// borderless-composer rework (Task 3) — it now tints the `›` prompt.
    accent: Option<ratatui::style::Color>,
    /// Attached image labels shown as dim indicators above the text input.
    /// Empty when no images are attached (the default). claude-code parity.
    attached_images: &'a [String],
}

impl<'a> ComposerView<'a> {
    /// A view over `composer`.
    #[must_use]
    pub fn new(composer: &'a Composer) -> Self {
        Self {
            composer,
            argument_hint: None,
            accent: None,
            attached_images: &[],
        }
    }

    /// Tint the `›` gutter prompt with the session accent color (`/color`).
    /// Previously tinted the box border; the border is gone (Task 3).
    #[must_use]
    pub fn with_accent(mut self, accent: Option<ratatui::style::Color>) -> Self {
        self.accent = accent;
        self
    }

    /// Draw the command's argument hint as dim, non-editable text at the end
    /// of the current input line.
    #[must_use]
    pub fn with_argument_hint(mut self, hint: Option<&'a str>) -> Self {
        self.argument_hint = hint;
        self
    }

    /// Attach image labels shown as dim lines above the text input — one per
    /// image, each prefixed with `📎` and the label. Empty clears the row.
    #[must_use]
    pub fn with_attached_images(mut self, images: &'a [String]) -> Self {
        self.attached_images = images;
        self
    }

    /// The first visible visual row when only `visible_rows` rows fit: scrolls
    /// just enough to keep the cursor's visual row inside the window.
    fn first_visible_row(cursor_row: usize, visible_rows: usize) -> usize {
        cursor_row.saturating_sub(visible_rows.saturating_sub(1))
    }

    /// Reserve one editable row and its padding even when a resize leaves
    /// less space than requested for attachments.
    fn attachment_rows(&self, area: Rect) -> u16 {
        u16::try_from(self.attached_images.len())
            .unwrap_or(u16::MAX)
            .min(area.height.saturating_sub(3))
    }

    /// Render attachment indicator lines above the text input. Each line is a
    /// dim `📎 label`. The attachment rows consume the TOP of the area, and the
    /// text prompt + gutter shift down by the row count. Returns the number of
    /// rows consumed.
    fn render_attachments(&self, area: Rect, buf: &mut Buffer) -> u16 {
        let rows = self.attachment_rows(area);
        if rows == 0 || area.width <= 3 {
            return 0;
        }
        let dim = ratatui::style::Style::default().fg(ratatui::style::Color::Rgb(0x88, 0x88, 0x88));
        for row in 0..rows {
            let i = usize::from(row);
            let line = if row + 1 == rows && i + 1 < self.attached_images.len() {
                format!("📎 {} attachments", self.attached_images.len() - i)
            } else {
                format!("📎 {}", self.attached_images[i])
            };
            buf.set_span(
                area.x + 2,
                area.y + row,
                &Span::styled(line, dim),
                area.width - 3,
            );
        }
        rows
    }
}

/// Codex-shape composer inner rect: 1-row top/bottom padding, 2-column left
/// gutter (the `›` prompt), 1-column right margin (codex `layout_areas`
/// insets `tlbr(1, LIVE_PREFIX_COLS, 1, 1)` with `LIVE_PREFIX_COLS` = 2).
fn inner_rect(area: Rect) -> Rect {
    Rect {
        x: area.x.saturating_add(2),
        y: area.y.saturating_add(1),
        width: area.width.saturating_sub(3),
        height: area.height.saturating_sub(2),
    }
}

impl Renderable for ComposerView<'_> {
    fn render(&self, area: Rect, buf: &mut Buffer) {
        // Codex chat_composer render: a borderless background block…
        let style = crate::style::user_message_style();
        ratatui::widgets::Block::default()
            .style(style)
            .render(area, buf);
        // Attachment indicators consume the top rows; shift the text area down.
        let attach_rows = self.render_attachments(area, buf);
        // Remaining area for the text input.
        let text_area = Rect {
            x: area.x,
            y: area.y + attach_rows,
            width: area.width,
            height: area.height.saturating_sub(attach_rows),
        };
        let inner = inner_rect(text_area);
        if inner.width == 0 || inner.height == 0 {
            return;
        }
        // …with a bold `›` in the 2-column gutter on the first textarea row.
        // The `/color` accent used to tint the (now removed) border; it tints
        // the prompt instead.
        let prompt_style = match self.accent {
            Some(accent) => ratatui::style::Style::default()
                .fg(accent)
                .add_modifier(ratatui::style::Modifier::BOLD),
            None => ratatui::style::Style::default().add_modifier(ratatui::style::Modifier::BOLD),
        };
        buf.set_span(area.x, inner.y, &Span::styled("›", prompt_style), 2);
        // Seed the model's wrap width so `Up`/`Down` move across the same
        // visual rows the user sees (codex textarea wrap-cache seam).
        self.composer.last_wrap_width.set(inner.width);
        let rows = self.composer.rows_for(inner.width);
        let cursor_row = row_index(&rows, self.composer.cursor);
        let first_row = Self::first_visible_row(cursor_row, usize::from(inner.height));
        for (dy, row) in rows
            .iter()
            .skip(first_row)
            .take(usize::from(inner.height))
            .enumerate()
        {
            let content_end = (row.end - 1).min(self.composer.chars.len());
            let content: String = self.composer.chars[row.start..content_end].iter().collect();
            buf.set_stringn(
                inner.x,
                inner.y + u16::try_from(dy).unwrap_or(0),
                content,
                usize::from(inner.width),
                style,
            );
        }
        if let Some(hint) = self.argument_hint {
            // Claude Code keeps the suffix after the whole draft when the
            // caret moves inside it, and hides it only at cursor offset zero.
            // Use the final row, not the caret row, so a multiline draft can
            // never have a hint painted over its existing text.
            let end_row = rows.len() - 1;
            let display_col = self.composer.chars[rows[end_row].start..]
                .iter()
                .map(|&c| char_width(c))
                .sum::<usize>()
                // Native renderedValue includes a synthetic blank under its
                // end cursor. Keep the terminal cursor off the first hint byte.
                + usize::from(self.composer.cursor == self.composer.chars.len());
            if self.composer.cursor > 0
                && end_row >= first_row
                && end_row - first_row < usize::from(inner.height)
                && display_col < usize::from(inner.width)
            {
                let x = inner.x + u16::try_from(display_col).unwrap_or(0);
                let y = inner.y + u16::try_from(end_row - first_row).unwrap_or(0);
                let remaining = inner.x.saturating_add(inner.width).saturating_sub(x);
                let hint =
                    tui_core::render::truncate_to_width_ellipsis(hint, usize::from(remaining));
                buf.set_span(
                    x,
                    y,
                    &Span::styled(
                        hint,
                        ratatui::style::Style::default()
                            .add_modifier(ratatui::style::Modifier::DIM),
                    ),
                    remaining,
                );
            }
        }
    }

    /// Visual (soft-wrapped) lines at `width`, clamped to
    /// [`MAX_VISIBLE_LINES`], plus the 2 padding rows, plus attachment
    /// indicator rows.
    fn desired_height(&self, width: u16) -> u16 {
        // Derive the inner width from `inner_rect` so the gutter/margin inset
        // has a single source of truth (the height fed in is irrelevant).
        let inner_w = inner_rect(Rect::new(0, 0, width, 3)).width;
        let content = self
            .composer
            .rows_for(inner_w)
            .len()
            .clamp(1, MAX_VISIBLE_LINES);
        u16::try_from((content + 2).saturating_add(self.attached_images.len())).unwrap_or(u16::MAX)
    }

    fn cursor_pos(&self, area: Rect) -> Option<(u16, u16)> {
        let attach_rows = self.attachment_rows(area);
        let text_area = Rect {
            x: area.x,
            y: area.y + attach_rows,
            width: area.width,
            height: area.height.saturating_sub(attach_rows),
        };
        let inner = inner_rect(text_area);
        if inner.width == 0 || inner.height == 0 {
            return None;
        }
        let rows = self.composer.rows_for(inner.width);
        let cursor_row = row_index(&rows, self.composer.cursor);
        let disp_col = self.composer.display_col_in(&rows[cursor_row]);
        let first_row = Self::first_visible_row(cursor_row, usize::from(inner.height));
        let cursor_y = inner.y + u16::try_from(cursor_row - first_row).unwrap_or(0);
        let cursor_x =
            inner.x + u16::try_from(disp_col.min(usize::from(inner.width - 1))).unwrap_or(0);
        Some((
            cursor_x,
            cursor_y.min(inner.y + inner.height.saturating_sub(1)),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(s: &str) -> Composer {
        let mut c = Composer::default();
        for ch in s.chars() {
            c.insert(ch);
        }
        c
    }

    #[test]
    fn insert_and_backspace_track_cursor() {
        let mut c = typed("abc");
        assert_eq!(c.text(), "abc");
        assert_eq!(c.cursor_row_col(), (0, 3));
        c.backspace();
        assert_eq!(c.text(), "ab");
        c.move_left();
        c.insert('X');
        assert_eq!(c.text(), "aXb");
    }

    #[test]
    fn left_right_move_and_delete_at_cursor() {
        let mut c = typed("abc");
        c.move_left();
        c.move_left(); // between a|bc
        c.delete(); // removes 'b'
        assert_eq!(c.text(), "ac");
        c.move_left(); // |ac
        c.move_left(); // clamps at 0
        assert_eq!(c.cursor_row_col(), (0, 0));
    }

    #[test]
    fn newline_makes_multiline_and_rowcol_tracks() {
        let mut c = typed("ab");
        c.insert_newline();
        c.insert('c');
        assert_eq!(c.text(), "ab\nc");
        assert_eq!(c.lines(), vec!["ab".to_string(), "c".to_string()]);
        assert_eq!(c.cursor_row_col(), (1, 1));
    }

    #[test]
    fn up_down_move_between_lines_preserving_column() {
        let mut c = typed("abcd");
        c.insert_newline();
        c.insert('e'); // "abcd\ne", cursor at (1,1)
        c.up(); // to row 0, col 1
        assert_eq!(c.cursor_row_col(), (0, 1));
        c.down(); // back to row 1, col clamped to 1
        assert_eq!(c.cursor_row_col(), (1, 1));
    }

    #[test]
    fn up_on_first_line_recalls_history() {
        let mut c = Composer::default();
        for ch in "first".chars() {
            c.insert(ch);
        }
        assert_eq!(c.take().string_at(""), Some("first"));
        for ch in "second".chars() {
            c.insert(ch);
        }
        assert_eq!(c.take().string_at(""), Some("second"));
        // Live buffer is empty; Up walks back newest → oldest.
        c.up();
        assert_eq!(c.text(), "second");
        c.up();
        assert_eq!(c.text(), "first");
        c.up(); // clamps at oldest
        assert_eq!(c.text(), "first");
    }

    #[test]
    fn live_draft_is_not_replaced_by_history() {
        let mut c = Composer::default();
        for ch in "old".chars() {
            c.insert(ch);
        }
        c.take();
        for ch in "draft".chars() {
            c.insert(ch);
        }
        c.up(); // Ordinary drafts retain cursor movement, without history recall.
        assert_eq!(c.text(), "draft");
        c.down();
        assert_eq!(c.text(), "draft");
    }

    #[test]
    fn editing_a_recalled_entry_detaches_history() {
        let mut c = Composer::default();
        for ch in "abc".chars() {
            c.insert(ch);
        }
        c.take();
        c.up(); // recall "abc"
        c.insert('!'); // edit → becomes live
        assert_eq!(c.text(), "abc!");
        c.up(); // editing exits recall, including the older direction
        assert_eq!(c.text(), "abc!");
        c.down(); // no live stash to restore; stays put
        assert_eq!(c.text(), "abc!");
    }

    #[test]
    fn recalled_multiline_history_navigates_only_at_text_boundaries() {
        let mut c = Composer::default();
        c.seed_history(vec!["old".into(), "one\ntwo".into(), "latest".into()]);
        c.up();
        c.up();
        assert_eq!(c.text(), "one\ntwo");
        c.move_left();
        c.up(); // Interior cursor moves within the text.
        assert_eq!(c.text(), "one\ntwo");
        c.cursor = 0;
        c.up();
        assert_eq!(c.text(), "old");
        c.down();
        assert_eq!(c.text(), "one\ntwo");
        c.down();
        assert_eq!(c.text(), "latest");
        c.down();
        assert!(c.text().is_empty());
    }

    #[test]
    fn take_pushes_history_and_clears() {
        let mut c = typed("hi");
        assert_eq!(c.take().string_at(""), Some("hi"));
        assert!(c.text().is_empty());
        assert_eq!(c.cursor_row_col(), (0, 0));
        // Blank input is not pushed to history.
        let mut blank = typed("   ");
        blank.take();
        blank.up();
        assert_eq!(blank.text(), "");
    }

    #[test]
    fn exact_source_units_survive_completion_edit_submit_and_history_recall() {
        let mut c = Composer::default();
        // Slash-command completion replaces the buffer with the selected
        // source name plus one trailing ASCII space, and leaves the cursor
        // after that separator so the next typed argument follows it.
        let completion = vec![b'/' as u16, b'x' as u16, 0xd800, b' ' as u16];
        c.replace_all_source_units(&completion);
        assert_eq!(c.text(), "/x� ");
        assert_eq!(c.source_units(), completion);

        c.insert('a');
        assert_eq!(
            c.source_units(),
            vec![b'/' as u16, b'x' as u16, 0xd800, b' ' as u16, b'a' as u16]
        );

        assert_eq!(c.backspace().deleted, "a");
        assert_eq!(
            c.source_units(),
            vec![b'/' as u16, b'x' as u16, 0xd800, b' ' as u16]
        );
        c.insert('b');
        assert_eq!(
            c.source_units(),
            vec![b'/' as u16, b'x' as u16, 0xd800, b' ' as u16, b'b' as u16]
        );

        let submitted = c.take();
        assert_eq!(submitted.string_units(""), c.history.last().cloned());
        c.up();
        assert_eq!(c.source_units(), submitted.string_units("").unwrap());
        assert_eq!(c.text(), submitted.string_at("").unwrap());
    }

    #[test]
    fn deleting_between_surrogates_keeps_edit_submit_and_recall_consistent() {
        let edits: [(&str, fn(&mut Composer)); 5] = [
            ("backspace", |composer| {
                composer.move_left();
                assert_eq!(composer.backspace().deleted, "x");
            }),
            ("delete", |composer| {
                composer.move_left();
                composer.move_left();
                assert_eq!(composer.delete().deleted, "x");
            }),
            ("selection", |composer| {
                composer.move_left();
                composer.move_left();
                composer.start_selection();
                assert_eq!(composer.delete_selection().as_deref(), Some("x"));
            }),
            ("paste rollback", |composer| {
                composer.move_left();
                composer.remove_chars_before_cursor(1);
            }),
            ("empty replacement", |composer| {
                composer.move_left();
                composer.complete_emoji(6, "");
            }),
        ];
        for (name, edit) in edits {
            let mut composer = Composer::default();
            let source = "/demo"
                .encode_utf16()
                .chain([0xd83d, b'x' as u16, 0xde00])
                .collect::<Vec<_>>();
            composer.replace_all_source_units(&source);
            edit(&mut composer);

            assert_eq!(composer.text(), "/demo😀", "{name}");
            assert_eq!(composer.cursor_row_col(), (0, 6), "{name}");
            assert_eq!(
                composer.source_projection().string_units(""),
                Some("/demo😀".encode_utf16().collect()),
                "{name}"
            );
            composer.insert('!');
            assert_eq!(composer.text(), "/demo😀!", "{name}");
            let submitted = composer.take();
            assert_eq!(submitted.string_at(""), Some("/demo😀!"), "{name}");
            composer.up();
            assert_eq!(composer.source_projection(), submitted, "{name}");
            composer.backspace();
            assert_eq!(composer.backspace().deleted, "😀", "{name}");
            assert_eq!(composer.text(), "/demo", "{name}");
            assert_eq!(composer.source_projection().string_at(""), Some("/demo"));
        }
    }

    #[test]
    fn home_and_end_move_within_current_line() {
        let mut c = typed("ab");
        c.insert_newline();
        for ch in "cdef".chars() {
            c.insert(ch);
        }
        // Cursor is at (1,4); Home goes to line start, End to line end.
        c.home();
        assert_eq!(c.cursor_row_col(), (1, 0));
        c.end();
        assert_eq!(c.cursor_row_col(), (1, 4));
    }

    #[test]
    fn word_motion_skips_words_and_whitespace() {
        let mut c = typed("foo bar baz");
        c.move_word_left(); // to start of "baz"
        assert_eq!(c.cursor_row_col(), (0, 8));
        c.move_word_left(); // to start of "bar"
        assert_eq!(c.cursor_row_col(), (0, 4));
        c.move_word_right(); // back to end of "bar"
        assert_eq!(c.cursor_row_col(), (0, 7));
    }

    #[test]
    fn delete_word_removes_previous_word() {
        let mut c = typed("foo bar");
        let delta = c.delete_word();
        assert_eq!(delta.inserted, "");
        assert_eq!(delta.deleted, "bar");
        assert_eq!(c.text(), "foo ");
        let delta = c.delete_word();
        assert_eq!(delta.deleted, "foo ");
        assert_eq!(c.text(), "");
    }

    #[test]
    fn kill_to_line_start_clears_line_prefix() {
        let mut c = typed("keep");
        c.insert_newline();
        for ch in "drop this".chars() {
            c.insert(ch);
        }
        let delta = c.kill_to_line_start();
        assert_eq!(delta.deleted, "drop this");
        assert_eq!(c.text(), "keep\n");
    }

    #[test]
    fn edit_delta_reports_inserted_and_deleted_text_exactly() {
        let mut c = typed("a 你");
        assert_eq!(
            c.insert(' '),
            EditDelta {
                inserted: " ".to_string(),
                deleted: String::new(),
            }
        );
        assert_eq!(
            c.backspace(),
            EditDelta {
                inserted: String::new(),
                deleted: " ".to_string(),
            }
        );
        assert_eq!(
            c.delete_word(),
            EditDelta {
                inserted: String::new(),
                deleted: "你".to_string(),
            }
        );
    }

    #[test]
    fn at_fragment_detects_at_token_before_cursor() {
        let c = typed("see @src");
        assert_eq!(c.at_fragment(), Some((4, "src".to_string())));
        // No @ token → None.
        let plain = typed("hello");
        assert_eq!(plain.at_fragment(), None);
        // A bare @ yields an empty fragment.
        let bare = typed("@");
        assert_eq!(bare.at_fragment(), Some((0, String::new())));
    }

    #[test]
    fn complete_at_replaces_the_at_token_fragment() {
        let mut c = typed("open @sr");
        let (at, _) = c.at_fragment().unwrap();
        c.complete_at(at, "src/main.rs");
        assert_eq!(c.text(), "open @src/main.rs");
        assert_eq!(c.cursor_row_col(), (0, 17));
    }

    #[test]
    fn kill_to_line_end_and_delete_line() {
        let mut c = typed("keep");
        c.insert_newline();
        for ch in "drop rest".chars() {
            c.insert(ch);
        }
        // Cursor at end of line 2; move to after "drop " then kill to end.
        c.home();
        c.move_right();
        c.move_right();
        c.move_right();
        c.move_right();
        c.move_right(); // after "drop "
        let delta = c.kill_to_line_end();
        assert_eq!(delta.deleted, "rest");
        assert_eq!(c.text(), "keep\ndrop ");
        // dd removes the whole current line + its structure.
        let delta = c.delete_line();
        assert_eq!(delta.deleted, "drop ");
        assert_eq!(c.text(), "keep\n");
    }

    #[test]
    fn cursor_line_up_down_stay_in_text_without_history() {
        let mut c = Composer::default();
        for ch in "old".chars() {
            c.insert(ch);
        }
        c.take(); // history has "old"
        for ch in "a".chars() {
            c.insert(ch);
        }
        c.insert_newline();
        c.insert('b'); // "a\nb", cursor (1,1)
        c.cursor_line_up();
        assert_eq!(c.cursor_row_col(), (0, 1));
        // At the top line, cursor_line_up does NOT pull history (unlike `up`).
        c.cursor_line_up();
        assert_eq!(c.text(), "a\nb");
        assert_eq!(c.cursor_row_col(), (0, 1));
    }

    #[test]
    fn next_word_start_and_word_end_vim_motions() {
        let mut c = typed("foo bar baz");
        c.home();
        c.next_word_start(); // → start of "bar"
        assert_eq!(c.cursor_row_col(), (0, 4));
        c.word_end(); // → end of "bar"
        assert_eq!(c.cursor_row_col(), (0, 6));
        c.next_word_start(); // → start of "baz"
        assert_eq!(c.cursor_row_col(), (0, 8));
    }

    #[test]
    fn selection_range_delete_and_paste() {
        let mut c = typed("hello world");
        c.home();
        c.start_selection();
        for _ in 0..5 {
            c.move_right();
        } // select "hello" (anchor 0, cursor 5)
        assert_eq!(c.selected_text().as_deref(), Some("hello ")); // inclusive of cursor cell
        let removed = c.delete_selection().unwrap();
        assert_eq!(removed, "hello ");
        assert_eq!(c.text(), "world");
        assert!(!c.has_selection());
        // Paste the removed text back at the cursor.
        c.home();
        c.insert_str(&removed);
        assert_eq!(c.text(), "hello world");
    }

    // ===== ComposerView (Renderable contract, plan Phase 2) =====

    use ratatui::layout::Position;

    fn buffer_row(buf: &Buffer, y: u16) -> String {
        (buf.area.left()..buf.area.right())
            .map(|x| {
                buf.cell(Position::new(x, y))
                    .map_or(" ", ratatui::buffer::Cell::symbol)
            })
            .collect()
    }

    fn labels(s: &[&str]) -> Vec<String> {
        s.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn composer_renders_codex_shape_gutter_prompt_no_borders() {
        let c = typed("hi");
        let area = Rect::new(0, 0, 40, 3);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&c).render(area, &mut buf);
        let row = |y: u16| -> String {
            (0..40)
                .map(|x| {
                    buf.cell(ratatui::layout::Position::new(x, y))
                        .unwrap()
                        .symbol()
                        .to_string()
                })
                .collect()
        };
        // Row 0 and row 2 are padding (no border glyphs anywhere).
        assert!(!row(0).contains('┌') && !row(2).contains('└'));
        // Row 1: gutter prompt + text at column 2.
        assert!(row(1).starts_with("› hi"), "row1: {:?}", row(1));
    }

    #[test]
    fn view_renders_argument_hint_after_command_space() {
        let composer = typed("/model ");
        let area = Rect::new(0, 0, 40, 3);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&composer)
            .with_argument_hint(Some("<choice>"))
            .render(area, &mut buf);
        assert!(buffer_row(&buf, 1).contains("/model  <choice>"));
        assert_eq!(ComposerView::new(&composer).cursor_pos(area), Some((9, 1)));
        assert_eq!(buf[(9, 1)].symbol(), " ");
        assert!(buf[(10, 1)]
            .modifier
            .contains(ratatui::style::Modifier::DIM));
        assert_eq!(composer.text(), "/model ");
    }

    #[test]
    fn argument_hint_remains_at_draft_end_when_cursor_moves_and_hides_at_zero() {
        let mut composer = typed("/model ");
        composer.move_left();
        composer.move_left();
        let area = Rect::new(0, 0, 40, 3);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&composer)
            .with_argument_hint(Some("<choice>"))
            .render(area, &mut buf);
        assert!(buffer_row(&buf, 1).contains("/model <choice>"));
        assert_eq!(ComposerView::new(&composer).cursor_pos(area), Some((7, 1)));
        assert_eq!(composer.text(), "/model ");

        composer.home();
        let mut buf = Buffer::empty(area);
        ComposerView::new(&composer)
            .with_argument_hint(Some("<choice>"))
            .render(area, &mut buf);
        assert!(!buffer_row(&buf, 1).contains("<choice>"));
    }

    #[test]
    fn argument_hint_uses_last_visible_row_and_wide_character_width() {
        let mut composer = typed("/deploy 中文\nnext ");
        composer.move_left();
        let area = Rect::new(0, 0, 40, 4);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&composer)
            .with_argument_hint(Some("[mode]"))
            .render(area, &mut buf);
        assert_eq!(buf[(10, 1)].symbol(), "中");
        assert_eq!(buf[(12, 1)].symbol(), "文");
        assert!(buffer_row(&buf, 2).starts_with("  next [mode]"));

        let composer = typed("/deploy 中文 ");
        let mut buf = Buffer::empty(area);
        ComposerView::new(&composer)
            .with_argument_hint(Some("[mode]"))
            .render(area, &mut buf);
        assert_eq!(buf[(16, 1)].symbol(), "[");
        assert_eq!(ComposerView::new(&composer).desired_height(40), 3);
    }

    #[test]
    fn argument_hint_is_clipped_without_growing_or_overwriting_the_input() {
        let composer = typed("/model ");
        for width in [10, 11, 12] {
            let area = Rect::new(0, 0, width, 3);
            let mut buf = Buffer::empty(area);
            let view = ComposerView::new(&composer).with_argument_hint(Some("<choice>"));
            view.render(area, &mut buf);
            assert!(buffer_row(&buf, 1).starts_with("› /model "));
            assert_eq!(view.desired_height(width), 3);
            assert_eq!(composer.text(), "/model ");
            if width == 12 {
                assert_eq!(buf[(10, 1)].symbol(), "…");
            }
        }
        let area = Rect::new(0, 0, 18, 3);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&composer)
            .with_argument_hint(Some("<choice>"))
            .render(area, &mut buf);
        assert!(buffer_row(&buf, 1).contains("/model  <choic…"));
    }

    #[test]
    fn argument_hint_does_not_overwrite_scrolled_out_draft_end() {
        let mut composer = typed("/deploy one\ntwo\nthree ");
        composer.home();
        composer.cursor_line_up();
        composer.cursor_line_up();
        composer.move_right();
        let area = Rect::new(0, 0, 40, 3);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&composer)
            .with_argument_hint(Some("[mode]"))
            .render(area, &mut buf);
        assert!(buffer_row(&buf, 1).contains("/deploy one"));
        assert!(!buffer_row(&buf, 1).contains("[mode]"));
    }

    #[test]
    fn composer_cursor_sits_in_the_inset_textarea() {
        let c = typed("ab");
        let area = Rect::new(0, 0, 40, 3);
        let pos = ComposerView::new(&c).cursor_pos(area);
        // inner.x = 2 (gutter), + display width 2 = 4; row = 1 (below top padding).
        assert_eq!(pos, Some((4, 1)));
    }

    #[test]
    fn view_renders_codex_shape_with_gutter_prompt_pinned_to_the_top_row() {
        let mut c = typed("first");
        c.insert_newline();
        c.insert_str("second");
        let view = ComposerView::new(&c);
        let area = Rect::new(0, 0, 12, 4);
        let mut buf = Buffer::empty(area);
        view.render(area, &mut buf);
        // Row 0 and row 3 are padding: no border glyphs anywhere.
        assert!(!buffer_row(&buf, 0).contains('┌'));
        assert!(!buffer_row(&buf, 3).contains('└'));
        // The `›` gutter prompt always sits on the top visible textarea row;
        // wrapped/continuation lines no longer carry a "  " prefix — they
        // start at the same `inner.x` gutter column as the prompted line.
        assert!(buffer_row(&buf, 1).starts_with("› first"));
        assert!(buffer_row(&buf, 2).starts_with("  second"));
    }

    #[test]
    fn view_desired_height_is_content_plus_padding_clamped_to_cap() {
        let mut c = typed("one");
        assert_eq!(
            ComposerView::new(&c).desired_height(80),
            3,
            "1 line + top/bottom padding"
        );
        for _ in 0..9 {
            c.insert_newline();
        }
        // 10 content lines clamp at MAX_VISIBLE_LINES (6): 6 + 2 = 8.
        assert_eq!(ComposerView::new(&c).desired_height(80), 8);
    }

    #[test]
    fn view_cursor_pos_uses_display_columns_for_cjk() {
        let c = typed("你好");
        let view = ComposerView::new(&c);
        // x = gutter inner.x(2) + two wide chars × 2 columns = 6; y = row 1.
        assert_eq!(view.cursor_pos(Rect::new(0, 0, 20, 3)), Some((6, 1)));
        // An offset area shifts the reported cursor with it.
        assert_eq!(view.cursor_pos(Rect::new(0, 5, 20, 3)), Some((6, 6)));
    }

    #[test]
    fn view_scrolls_to_keep_cursor_row_visible_and_clamps_cursor_inside() {
        let mut c = typed("l0");
        for i in 1..8 {
            c.insert_newline();
            c.insert_str(&format!("l{i}"));
        }
        let view = ComposerView::new(&c);
        // 3 visible content rows for 8 lines with the cursor on the last one:
        // the window scrolls so l7 is the bottom visible row.
        let area = Rect::new(0, 0, 10, 5);
        let mut buf = Buffer::empty(area);
        view.render(area, &mut buf);
        // The `›` gutter prompt is pinned to the top visible row (l5 here),
        // regardless of which logical line scrolled into view.
        assert!(buffer_row(&buf, 1).starts_with("› l5"));
        assert!(buffer_row(&buf, 3).starts_with("  l7"));
        let (x, y) = view.cursor_pos(area).expect("cursor");
        assert_eq!((x, y), (4, 3), "cursor on the bottom visible row");
        assert!(y < area.bottom() - 1, "cursor stays inside the padding");
    }
    #[test]
    fn view_wraps_long_line_and_reports_wrapped_height() {
        let c = typed("hello world this wraps");
        assert_eq!(
            ComposerView::new(&c).desired_height(12),
            6,
            "4 wrapped lines + 2 padding"
        );
        let area = Rect::new(0, 0, 12, 4);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&c).render(area, &mut buf);
        let row2 = buffer_row(&buf, 2).trim().to_string();
        assert!(
            !row2.is_empty(),
            "row2 should have wrapped text, got {:?}",
            buffer_row(&buf, 2)
        );
    }

    #[test]
    fn view_cursor_tracks_into_wrapped_line() {
        let c = typed("abcdefghijkl");
        let view = ComposerView::new(&c);
        assert_eq!(view.desired_height(8), 5, "3 wrapped + 2 padding = 5");
        let area = Rect::new(0, 0, 8, 5);
        let pos = view.cursor_pos(area).expect("cursor");
        assert_eq!((pos.0, pos.1), (4, 3), "cursor at (4,3) in wrapped line");
    }

    #[test]
    fn wrapped_multiword_line_cursor_matches_rendered_row() {
        // Word wrap puts "world" whole on the second visual row; the cursor
        // must land after it (display col 5), matching the RENDERED text —
        // not a char-level rewrap remainder.
        let c = typed("hello world");
        let view = ComposerView::new(&c);
        let area = Rect::new(0, 0, 12, 4); // inner width 9: "hello " | "world"
        let mut buf = Buffer::empty(area);
        view.render(area, &mut buf);
        assert!(
            buffer_row(&buf, 2).starts_with("  world"),
            "row2: {:?}",
            buffer_row(&buf, 2)
        );
        let (x, y) = view.cursor_pos(area).expect("cursor");
        assert_eq!((x, y), (7, 2), "cursor after 'world' on the wrapped row");
    }

    #[test]
    fn cjk_wrapped_cursor_uses_display_cols() {
        let c = typed("你好世界"); // 2 display cols each
        let view = ComposerView::new(&c);
        let area = Rect::new(0, 0, 8, 4); // inner width 5: "你好" | "世界"
        let mut buf = Buffer::empty(area);
        view.render(area, &mut buf);
        // NOTE: buffer_row reads per-CELL symbols — a wide char's trailing
        // cell reads as a space, so "世界" comes back as "世 界".
        assert!(
            buffer_row(&buf, 2).starts_with("  世 界"),
            "row2: {:?}",
            buffer_row(&buf, 2)
        );
        let (x, y) = view.cursor_pos(area).expect("cursor");
        assert_eq!((x, y), (6, 2), "cursor after 世界 at display col 4");
    }

    #[test]
    fn up_moves_within_a_wrapped_logical_line_not_into_history() {
        let mut c = typed("aaaa bbbb cccc");
        let area = Rect::new(0, 0, 12, 5); // inner width 9: "aaaa bbbb " | "cccc"
        let mut buf = Buffer::empty(area);
        ComposerView::new(&c).render(area, &mut buf); // seeds the wrap width
        c.up(); // from the 2nd visual row back into the 1st — NOT history
        assert_eq!(
            c.cursor_row_col(),
            (0, 4),
            "cursor moves to display col 4 of the first visual row"
        );
    }

    #[test]
    fn up_traverses_full_width_soft_rows_without_sticking() {
        // Regression (review #1): an unbroken word wraps into FULL-width rows
        // whose content end equals the next row's start; landing there bounced
        // the cursor back down and Up could never leave the last row.
        let mut c = typed("aaaaaaaaaaaa"); // 12 chars, inner width 4 → 3 rows
        let area = Rect::new(0, 0, 7, 5); // inner width 4
        let mut buf = Buffer::empty(area);
        ComposerView::new(&c).render(area, &mut buf);
        assert_eq!(c.cursor_row_col(), (0, 12));
        c.up(); // row 2 → row 1 (lands on its last char, col 3)
        assert_eq!(c.cursor_row_col(), (0, 7), "one visual row up");
        c.up(); // row 1 → row 0
        assert_eq!(c.cursor_row_col(), (0, 3), "two visual rows up");
        c.up(); // row 0 → history (empty) → no-op
        assert_eq!(c.cursor_row_col(), (0, 3), "first row recalls history");
    }

    #[test]
    fn word_motions_clear_the_sticky_column() {
        // Regression (review #5): move_word_right/next_word_start/word_end
        // must drop preferred_col like every other horizontal motion.
        let mut c = typed("aaaaaaaa\nbb cc\ndd");
        let area = Rect::new(0, 0, 24, 6);
        let mut buf = Buffer::empty(area);
        ComposerView::new(&c).render(area, &mut buf);
        c.up(); // (2,2) → (1,2)? cursor ends at (1,2); seeds preferred_col 2
        c.up(); // → (0,2)
        assert_eq!(c.cursor_row_col(), (0, 2));
        c.up(); // history (empty) no-op; preferred_col still armed
        c.move_word_right(); // horizontal word motion must clear stickiness
        let here = c.cursor_row_col().1;
        c.down();
        assert_eq!(
            c.cursor_row_col(),
            (1, here.min(5)),
            "Down uses the CURRENT column, not the stale sticky one"
        );
    }

    #[test]
    fn up_down_keep_preferred_display_col_across_short_lines() {
        let mut c = typed("abcdef\nab\nabcdef");
        let area = Rect::new(0, 0, 24, 6); // wide: no soft wrap
        let mut buf = Buffer::empty(area);
        ComposerView::new(&c).render(area, &mut buf);
        // Cursor at end (2,6): Up clamps onto the short line, Up again
        // restores the ORIGINAL column on the long line (sticky column).
        c.up();
        assert_eq!(c.cursor_row_col(), (1, 2), "clamped to the short line");
        c.up();
        assert_eq!(c.cursor_row_col(), (0, 6), "sticky col restored");
        c.down();
        assert_eq!(c.cursor_row_col(), (1, 2));
        c.down();
        assert_eq!(c.cursor_row_col(), (2, 6), "sticky col restored downward");
    }

    #[test]
    fn clipped_attachments_keep_the_editor_and_cursor_in_their_area() {
        let c = typed("hi");
        let imgs = vec!["image.png".to_string(); 8];
        let view = ComposerView::new(&c).with_attached_images(&imgs);
        let mut buf = Buffer::empty(Rect::new(0, 0, 40, 10));
        let area = Rect::new(0, 0, 40, 4);
        view.render(area, &mut buf);
        assert!(buffer_row(&buf, 0).contains("8 attachments"));
        assert!(buffer_row(&buf, 2).contains("› hi"));
        assert!(buffer_row(&buf, 4).trim().is_empty());
        assert_eq!(view.cursor_pos(area), Some((4, 2)));
        for height in 0..=3 {
            let tiny = Rect::new(0, 0, 2, height);
            view.render(tiny, &mut Buffer::empty(tiny));
            assert_eq!(view.cursor_pos(tiny), None);
        }
    }

    #[test]
    fn long_trailing_spaces_clamp_to_the_last_column() {
        let mut c = Composer::default();
        c.insert_str(&" ".repeat(usize::from(u16::MAX)));
        let view = ComposerView::new(&c);
        assert_eq!(view.cursor_pos(Rect::new(0, 0, 12, 3)), Some((10, 1)));
    }

    #[test]
    fn attached_images_render_as_dim_indicators_and_shift_prompt_down() {
        let c = typed("hi");
        let imgs = labels(&["photo.png", "screenshot.jpg"]);
        let view = ComposerView::new(&c).with_attached_images(&imgs);
        let area = Rect::new(0, 0, 40, 6); // 2 attach + 2 pad + 2 text = 6
        let mut buf = Buffer::empty(area);
        view.render(area, &mut buf);
        // Row 0 & 1: attachment indicators with 📎
        let row0 = buffer_row(&buf, 0);
        assert!(
            row0.contains("📎") && row0.contains("photo.png"),
            "row0: {row0:?}"
        );
        let row1 = buffer_row(&buf, 1);
        assert!(
            row1.contains("📎") && row1.contains("screenshot.jpg"),
            "row1: {row1:?}"
        );
        // Row 2: padding, row 3: prompt + text
        let row3 = buffer_row(&buf, 3);
        assert!(row3.contains("› hi"), "row3: {row3:?}");
        // Height includes attachment rows
        assert_eq!(view.desired_height(80), 5); // 1 content + 2 pad + 2 attach
    }

    #[test]
    fn attached_images_cursor_pos_adjusts_for_attachment_offset() {
        let c = typed("ab");
        let imgs = labels(&["img.png"]);
        let view = ComposerView::new(&c).with_attached_images(&imgs);
        let area = Rect::new(0, 0, 40, 5);
        let pos = view.cursor_pos(area);
        // inner.x = 2, disp width of "ab" = 2, y = 1 (top pad) + 1 (attach row offset) = 2
        assert_eq!(pos, Some((4, 2)));
    }
}
