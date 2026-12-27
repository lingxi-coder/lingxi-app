//! The composer completion popup: a small list of candidates shown just above
//! the composer while a `/command` or `@file` token is being typed (ported
//! from the former `palette::CompletionPopup`, plan Phase 4).
//!
//! Presentational + selection only — the app decides how to APPLY the chosen
//! item (a `/command` replaces the whole buffer; an `@file` replaces just the
//! token). Modeled on codex's `bottom_pane` completion popup, anchored above
//! the composer rather than a full-screen modal. Unlike the modal
//! [`crate::bottom_pane::view::BottomPaneView`]s it is NOT stacked: it
//! coexists with the composer (typing keeps filtering), so its state stays
//! with the composer owner (`RataApp` today, `BottomPane` in plan Phase 5).

use client::protocol::text::ClientTextDto;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Widget};

/// Rows shown in the popup before it stops growing (and starts scrolling to
/// follow the highlight).
const MAX_ROWS: usize = 6;

/// One completion candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletionItem {
    /// The text shown in the popup's left column.
    pub label: String,
    /// Exact source text inserted when the item is chosen. `display()` is only
    /// for UI rendering; the composer receives these units unchanged.
    pub insert: ClientTextDto,
    /// A dim right-column hint (command description, or `""`).
    pub desc: String,
}

impl CompletionItem {
    /// Display text for tests and human-visible selection feedback.
    #[must_use]
    pub fn display_insert(&self) -> String {
        self.insert.display()
    }
}

/// Emoji shortcode candidates supported by the composer.  Keeping this table
/// local avoids a heavyweight Unicode-data dependency on the startup path;
/// the entries cover the common GitHub/Slack-style shortcodes Claude Code
/// exposes in its `:` completion surface.
const EMOJI_SHORTCODES: &[(&str, &str)] = &[
    ("+1", "👍"),
    ("-1", "👎"),
    ("100", "💯"),
    ("blush", "😊"),
    ("boom", "💥"),
    ("broken_heart", "💔"),
    ("checkered_flag", "🏁"),
    ("clap", "👏"),
    ("confetti_ball", "🎊"),
    ("eyes", "👀"),
    ("fire", "🔥"),
    ("grinning", "😀"),
    ("heart", "❤️"),
    ("heart_eyes", "😍"),
    ("heavy_check_mark", "✔️"),
    ("joy", "😂"),
    ("laughing", "😆"),
    ("light_bulb", "💡"),
    ("link", "🔗"),
    ("memo", "📝"),
    ("muscle", "💪"),
    ("ok_hand", "👌"),
    ("party_popper", "🎉"),
    ("pray", "🙏"),
    ("question", "❓"),
    ("rocket", "🚀"),
    ("sob", "😭"),
    ("sparkles", "✨"),
    ("star", "⭐"),
    ("tada", "🎉"),
    ("thinking", "🤔"),
    ("warning", "⚠️"),
    ("wave", "👋"),
    ("white_check_mark", "✅"),
    ("x", "❌"),
    ("zap", "⚡"),
];

/// Build emoji suggestions for the text between the leading `:` and cursor.
/// A closing `:` is accepted while filtering, so both `:hea` and `:heart:`
/// resolve to `:heart:`.  Selection inserts the emoji glyph, not the shortcode.
#[must_use]
pub fn emoji_items(fragment: &str) -> Vec<CompletionItem> {
    let query = fragment.trim_end_matches(':').to_ascii_lowercase();
    if query.is_empty() {
        return Vec::new();
    }
    EMOJI_SHORTCODES
        .iter()
        .filter(|(name, _)| name.starts_with(&query))
        .map(|(name, glyph)| CompletionItem {
            label: format!(":{name}:  {glyph}"),
            insert: (*glyph).into(),
            desc: String::new(),
        })
        .collect()
}

/// Resolve a fully typed `name:` fragment to its emoji. The leading `:` is
/// owned by the composer token and is therefore not part of `fragment`.
#[must_use]
pub fn exact_emoji(fragment: &str) -> Option<&'static str> {
    let name = fragment.strip_suffix(':')?;
    EMOJI_SHORTCODES
        .iter()
        .find_map(|(candidate, glyph)| candidate.eq_ignore_ascii_case(name).then_some(*glyph))
}

/// The same command snapshot feeds completion, argument hints and help.
pub use tui_core::orchestrator_bridge::CommandCatalogEntry as RegistrySlashRow;

/// A popup candidate: either a static builtin or a registry-backed command.
/// Lets the ranking in [`command_items_merged`] operate over the two surfaces
/// as one unified list, exactly as the reference's single Fuse index does.
enum Cand<'a> {
    Builtin(&'a crate::command::SlashCommand),
    Registry(&'a RegistrySlashRow),
}

impl Cand<'_> {
    /// Command name WITH the leading `/`, kept as exact UTF-16 for matching
    /// and ordering. Display conversion belongs at the popup-label boundary.
    fn name_units(&self) -> Vec<u16> {
        match self {
            Cand::Builtin(c) => c.name.encode_utf16().collect(),
            Cand::Registry(r) => r.name.code_units.clone(),
        }
    }

    fn source_name(&self) -> ClientTextDto {
        match self {
            Cand::Builtin(c) => (*c.name).into(),
            Cand::Registry(r) => r.name.clone(),
        }
    }

    /// Full description — used for match candidacy (the searchable text).
    fn description_units(&self) -> Vec<u16> {
        match self {
            Cand::Builtin(c) => c.describe().encode_utf16().collect(),
            Cand::Registry(r) => r.description.code_units.clone(),
        }
    }

    /// The text shown in the popup's dim right column: the reference's
    /// `menuDescription ?? description`. Builtins have no menu label, so this is
    /// their [`Self::describe`]; a registry row prefers its `menu_description`.
    fn display_desc(&self) -> String {
        match self {
            Cand::Builtin(c) => c.describe(),
            Cand::Registry(r) => r
                .menu_description
                .as_ref()
                .map(ClientTextDto::display)
                .unwrap_or_else(|| r.description.display()),
        }
    }

    /// Alternate names WITH the leading `/`, kept as exact UTF-16.
    fn aliases(&self) -> Vec<Vec<u16>> {
        match self {
            Cand::Builtin(c) => c
                .aliases
                .iter()
                .map(|alias| alias.encode_utf16().collect())
                .collect(),
            Cand::Registry(r) => r
                .aliases
                .iter()
                .map(|alias| alias.code_units.clone())
                .collect(),
        }
    }
}

/// Lowercase valid Unicode scalars while preserving unpaired UTF-16 units.
/// This keeps case-insensitive command matching from making malformed source
/// text collide with the replacement character used only for display.
fn lowercase_units(units: &[u16]) -> Vec<u16> {
    fn flush_valid_run(run: &mut String, lowered: &mut Vec<u16>) {
        let lowercase = run.to_lowercase();
        lowered.extend(lowercase.encode_utf16());
        run.clear();
    }

    let mut lowered = Vec::with_capacity(units.len());
    let mut valid_run = String::new();
    for decoded in char::decode_utf16(units.iter().copied()) {
        match decoded {
            Ok(character) => valid_run.push(character),
            Err(error) => {
                flush_valid_run(&mut valid_run, &mut lowered);
                lowered.push(error.unpaired_surrogate());
            }
        }
    }
    flush_valid_run(&mut valid_run, &mut lowered);
    lowered
}

fn bare_units(units: &[u16]) -> &[u16] {
    units.strip_prefix(&[b'/' as u16]).unwrap_or(units)
}

fn contains_units(haystack: &[u16], needle: &[u16]) -> bool {
    needle.is_empty()
        || haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

fn description_has_word_prefix(description: &[u16], query: &[u16]) -> bool {
    fn matches_word(word: &[u16], query: &[u16]) -> bool {
        let mut characters: Vec<(Vec<u16>, bool)> = Vec::new();
        for decoded in char::decode_utf16(word.iter().copied()) {
            match decoded {
                Ok(character) => {
                    let mut encoded = [0; 2];
                    characters.push((
                        character.encode_utf16(&mut encoded).to_vec(),
                        character.is_alphanumeric(),
                    ));
                }
                Err(error) => characters.push((vec![error.unpaired_surrogate()], false)),
            }
        }
        let Some(first) = characters
            .iter()
            .position(|(_, alphanumeric)| *alphanumeric)
        else {
            return false;
        };
        let last = characters
            .iter()
            .rposition(|(_, alphanumeric)| *alphanumeric)
            .expect("a first alphanumeric character exists");
        let trimmed: Vec<u16> = characters[first..=last]
            .iter()
            .flat_map(|(units, _)| units.iter().copied())
            .collect();
        lowercase_units(&trimmed).starts_with(query)
    }

    let mut word = Vec::new();
    for decoded in char::decode_utf16(description.iter().copied()) {
        match decoded {
            Ok(character) if character.is_whitespace() => {
                if matches_word(&word, query) {
                    return true;
                }
                word.clear();
            }
            Ok(character) => {
                let mut encoded = [0; 2];
                word.extend_from_slice(character.encode_utf16(&mut encoded));
            }
            Err(error) => {
                word.push(error.unpaired_surrogate());
            }
        }
    }
    matches_word(&word, query)
}

/// The builtin commands matching `prefix` (a `/`-led token), as completion
/// items — derived from the single [`crate::command::BUILTIN`] registry.
/// Empty when `prefix` is not a command fragment. Equivalent to
/// [`command_items_merged`] with an empty registry snapshot.
#[must_use]
pub fn command_items(prefix: &str) -> Vec<CompletionItem> {
    let prefix = lingxi_core::types::utf16_json::Utf16JsonProjection::from(prefix);
    command_items_merged(&prefix, &[])
}

/// The commands matching `prefix`, merging the static builtins with the
/// registry-backed `registry` snapshot (user commands, skills, plugin/bundled
/// commands) into ONE ranked surface — the full claude-code 2.1.205
/// `generateCommandSuggestions` candidate set. Passing `&[]` reproduces
/// [`command_items`] byte-for-byte.
///
/// A registry row is dropped when a builtin already owns its name — the builtin
/// surface is authoritative and never duplicated.
///
/// Ordering and matching are a port of `generateCommandSuggestions`:
/// - bare `/` lists every command **alphabetically**;
/// - a query ranks candidates exact-name > exact-alias > prefix-name (shorter
///   first) > prefix-alias (shorter first) > fuzzy, with the tie-break falling
///   back to alphabetical (the reference tie-breaks on Fuse score + usage;
///   deterministic alphabetical stands in for that fuzzy-score tail);
/// - fuzzy candidacy is name/alias substring or description word-prefix (a
///   deterministic stand-in for the reference's Fuse.js index over the same
///   keys);
/// - a hidden builtin surfaces when its exact name is typed (the reference's
///   `hiddenExact` rule);
/// - the matched alias is shown in parens only when the user typed it
///   (`findMatchedAlias`), e.g. `/quit` → `/exit (quit)`.
#[must_use]
pub fn command_items_merged<'a>(
    prefix: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    registry: &'a [RegistrySlashRow],
) -> Vec<CompletionItem> {
    let Some(prefix_units) = prefix.string_units("") else {
        return Vec::new();
    };
    if prefix_units.first().copied() != Some(b'/' as u16) {
        return Vec::new();
    }
    let rest_units = &prefix_units[1..];
    // `hasCommandArgs`: once arguments are being typed there are no command
    // suggestions. Inspect decoded source units so malformed UTF-16 remains
    // distinct from the replacement character used by display rendering.
    if char::decode_utf16(rest_units.iter().copied())
        .any(|decoded| decoded.is_ok_and(char::is_whitespace))
    {
        return Vec::new();
    }
    let query = lowercase_units(rest_units);
    let replaces_builtin = |name: &str| {
        registry.iter().any(|row| {
            row.replaces_builtin && row.name.code_units == name.encode_utf16().collect::<Vec<_>>()
        })
    };
    let registry_is_available = |row: &&RegistrySlashRow| {
        row.replaces_builtin
            || !crate::command::BUILTIN.iter().any(|builtin| {
                builtin
                    .name
                    .encode_utf16()
                    .eq(row.name.code_units.iter().copied())
            })
    };

    // Registry rows whose name a builtin already owns are dropped (the builtin
    // table is authoritative). Inlined at both use sites below — a shared
    // closure confuses lifetime inference on the borrowed `registry` slice.

    // Bare "/": every command, alphabetically. The registry iterator leads the
    // `chain` so the item type binds to the borrowed `registry` lifetime and the
    // `'static` builtins coerce down (covariance); order is irrelevant — the
    // result is sorted by name below.
    if query.is_empty() {
        let mut commands: Vec<Cand<'a>> = registry
            .iter()
            .filter(registry_is_available)
            .filter(|row| !row.hidden)
            .map(|r| Cand::Registry(r))
            .collect();
        commands.extend(
            crate::command::advertised()
                .filter(|command| !replaces_builtin(command.name))
                .map(|command| {
                    let command: &'a crate::command::SlashCommand = command;
                    Cand::Builtin(command)
                }),
        );
        commands.sort_by_cached_key(Cand::name_units);
        return commands
            .into_iter()
            .map(|c| item_source(&c.source_name(), c.display_desc(), None))
            .collect();
    }

    // `hiddenExact`: an unadvertised builtin typed out in full surfaces — unless
    // a visible command shares the name. Only builtins carry a hidden flag;
    // registry rows are always visible.
    let hidden_exact = registry
        .iter()
        .filter(registry_is_available)
        .filter(|row| row.hidden)
        .find(|row| lowercase_units(bare_units(&row.name.code_units)) == query)
        .map(Cand::Registry)
        .or_else(|| {
            crate::command::BUILTIN
                .iter()
                .filter(|command| !replaces_builtin(command.name))
                .filter(|command| {
                    !command.advertised || crate::command::is_runtime_hidden(command.name)
                })
                .find(|command| {
                    lowercase_units(bare_units(&command.name.encode_utf16().collect::<Vec<_>>()))
                        == query
                })
                .map(|command| {
                    let command: &'a crate::command::SlashCommand = command;
                    Cand::Builtin(command)
                })
        });

    // Candidates: commands the reference's Fuse index would match — name/alias
    // substring, name-part prefix, or description word prefix.
    let mut candidates: Vec<Cand<'a>> = registry
        .iter()
        .filter(registry_is_available)
        .filter(|row| !row.hidden)
        .map(|r| Cand::Registry(r))
        .collect();
    candidates.extend(
        crate::command::advertised()
            .filter(|command| !replaces_builtin(command.name))
            .map(|command| {
                let command: &'a crate::command::SlashCommand = command;
                Cand::Builtin(command)
            }),
    );
    // Normalize each candidate once. Ranking uses the shortest matching
    // alias, while the label deliberately uses the first matching alias.
    let mut ranked: Vec<_> =
        candidates
            .into_iter()
            .filter_map(|c| {
                let source = c.source_name();
                let name = lowercase_units(bare_units(&source.code_units));
                let mut tier = if name == query {
                    (0, 0)
                } else if name.starts_with(&query) {
                    (2, name.len())
                } else {
                    (4, 0)
                };
                let mut matched_alias = None;
                let mut matches = contains_units(&name, &query);
                for alias in c.aliases() {
                    let bare = bare_units(&alias);
                    let lower = lowercase_units(bare);
                    if lower.starts_with(&query) {
                        matched_alias.get_or_insert_with(|| bare.to_vec());
                        tier = tier.min(if lower == query {
                            (1, 0)
                        } else {
                            (3, lower.len())
                        });
                        matches = true;
                    } else if !matches {
                        matches = contains_units(&lower, &query);
                    }
                }
                // A name-part prefix is already a name substring.
                (matches || description_has_word_prefix(&c.description_units(), &query))
                    .then_some((tier, source, matched_alias, c))
            })
            .collect();
    ranked.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.code_units.cmp(&b.1.code_units))
    });

    let mut items: Vec<CompletionItem> = ranked
        .into_iter()
        .map(|(_, source, matched_alias, c)| {
            let mut suggestion = item_source(&source, c.display_desc(), matched_alias.as_deref());
            if matched_alias.is_some()
                && resolve_catalog_name_units(&suggestion.insert.code_units, registry).as_deref()
                    != Some(source.code_units.as_slice())
            {
                suggestion.insert = source;
            }
            suggestion
        })
        .collect();
    if let Some(hidden) = hidden_exact {
        let name = hidden.source_name();
        if !items.iter().any(|i| i.insert.code_units == name.code_units) {
            items.insert(0, item_source(&name, hidden.display_desc(), None));
        }
    }
    items
}

/// Resolve canonical names before aliases while keeping source identity in UTF-16 units.
/// It resolves canonical names before aliases without decoding a DTO to display text.
pub(super) fn resolve_catalog_name_units(
    name: &[u16],
    registry: &[RegistrySlashRow],
) -> Option<Vec<u16>> {
    resolve_candidate(name, registry).map(|candidate| candidate.name_units())
}

fn resolve_candidate<'a>(name: &[u16], registry: &'a [RegistrySlashRow]) -> Option<Cand<'a>> {
    let replaces_builtin = |builtin: &str| {
        let builtin_units: Vec<u16> = builtin.encode_utf16().collect();
        registry
            .iter()
            .any(|row| row.replaces_builtin && row.name.code_units == builtin_units)
    };
    let available = |row: &&RegistrySlashRow| {
        row.replaces_builtin
            || !crate::command::BUILTIN.iter().any(|builtin| {
                builtin
                    .name
                    .encode_utf16()
                    .eq(row.name.code_units.iter().copied())
            })
    };
    registry
        .iter()
        .filter(available)
        .find(|row| row.name.code_units.as_slice() == name)
        .map(Cand::Registry)
        .or_else(|| {
            crate::command::BUILTIN
                .iter()
                .find(|command| {
                    command.name.encode_utf16().eq(name.iter().copied())
                        && !replaces_builtin(command.name)
                })
                .map(Cand::Builtin)
        })
        .or_else(|| {
            registry
                .iter()
                .filter(available)
                .find(|row| {
                    row.aliases
                        .iter()
                        .any(|alias| alias.code_units.as_slice() == name)
                })
                .map(Cand::Registry)
        })
        .or_else(|| {
            crate::command::BUILTIN
                .iter()
                .find(|command| {
                    !replaces_builtin(command.name)
                        && command
                            .aliases
                            .iter()
                            .any(|alias| alias.encode_utf16().eq(name.iter().copied()))
                })
                .map(Cand::Builtin)
        })
}

/// Exact /help lookup uses the same canonical-before-alias precedence as
/// completion. Hidden commands are still callable by their exact name.
pub(crate) fn command_help(query: &str, registry: &[RegistrySlashRow]) -> Option<String> {
    let name = format!("/{}", query.strip_prefix('/').unwrap_or(query));
    let candidate = resolve_candidate(&name.encode_utf16().collect::<Vec<_>>(), registry)?;
    let (hint, builtin) = match &candidate {
        Cand::Builtin(command) => (command.hint.to_owned(), true),
        Cand::Registry(row) => (
            row.argument_hint
                .as_ref()
                .map(ClientTextDto::display)
                .unwrap_or_default(),
            row.builtin,
        ),
    };
    let mut text = candidate.source_name().display();
    if !hint.is_empty() {
        text.push(' ');
        text.push_str(&hint);
    }
    text.push('\n');
    text.push_str(&candidate.display_desc());
    let aliases = candidate.aliases();
    if !aliases.is_empty() {
        text.push_str("\nAlso: ");
        text.push_str(
            &aliases
                .iter()
                .map(|alias| String::from_utf16_lossy(alias))
                .collect::<Vec<_>>()
                .join(", "),
        );
    }
    if builtin {
        text.push_str("\nDocs: https://lingxios.net/docs/slash-commands");
    }
    Some(text)
}

/// Build one popup row. The label uses safe display text, while insertion keeps
/// either the exact canonical name or the exact source alias that was matched.
fn item_source(
    name: &ClientTextDto,
    desc: String,
    matched_alias: Option<&[u16]>,
) -> CompletionItem {
    let display = name.display();
    let label = match matched_alias {
        Some(alias) => format!("{display} ({})", String::from_utf16_lossy(alias)),
        None => display,
    };
    let insert = matched_alias.map_or_else(
        || name.clone(),
        |alias| {
            let mut units = vec![b'/' as u16];
            units.extend_from_slice(alias);
            ClientTextDto::from_code_units(units)
        },
    );
    CompletionItem {
        label,
        insert,
        desc,
    }
}

/// A completion popup over a candidate list.
pub struct CompletionView {
    items: Vec<CompletionItem>,
    selected: usize,
    /// Top item index of the visible [`MAX_ROWS`] window (follows the
    /// highlight so it can never scroll out of view).
    offset: usize,
}

impl CompletionView {
    /// Build a popup over `items` (highlight at the top). Returns `None` when
    /// there is nothing to show.
    #[must_use]
    pub fn new(items: Vec<CompletionItem>) -> Option<Self> {
        if items.is_empty() {
            None
        } else {
            Some(Self {
                items,
                selected: 0,
                offset: 0,
            })
        }
    }

    /// The text the highlighted item inserts.
    #[must_use]
    pub fn selected_insert(&self) -> String {
        self.items[self.selected].insert.display()
    }

    /// Exact text inserted when a completion is selected.
    #[must_use]
    pub fn selected_source_insert(&self) -> &ClientTextDto {
        &self.items[self.selected].insert
    }

    /// Rows the popup wants on screen: the visible item window (at most
    /// [`MAX_ROWS`]) plus the 2 border rows. [`BottomPane`] reserves exactly
    /// this many rows above the composer so the popup is never squeezed
    /// against the pane top (plan Phase 13 layout fix).
    ///
    /// [`BottomPane`]: crate::bottom_pane::BottomPane
    #[must_use]
    pub fn desired_height(&self) -> u16 {
        u16::try_from(self.items.len().min(MAX_ROWS) + 2).unwrap_or(u16::MAX)
    }

    /// Highlighted row index (exposed for tests).
    #[must_use]
    pub fn selected(&self) -> usize {
        self.selected
    }

    /// Visible/testing seam over the full candidate list.
    #[must_use]
    pub fn items(&self) -> &[CompletionItem] {
        &self.items
    }

    /// Move the highlight up (clamped).
    pub fn prev(&mut self) {
        self.selected = self.selected.saturating_sub(1);
        self.follow();
    }

    /// Move the highlight down (clamped).
    pub fn next(&mut self) {
        if self.selected + 1 < self.items.len() {
            self.selected += 1;
        }
        self.follow();
    }

    /// Keep the highlighted row inside the visible window.
    fn follow(&mut self) {
        if self.selected < self.offset {
            self.offset = self.selected;
        } else if self.selected >= self.offset + MAX_ROWS {
            self.offset = self.selected + 1 - MAX_ROWS;
        }
    }

    /// Draw the popup anchored just above `composer` (bordered list, cleared
    /// beneath), rendering into `buf` (`(Rect, &mut Buffer)` contract). Grows
    /// upward from the composer's top edge.
    pub fn render(&self, composer: Rect, buf: &mut Buffer) {
        let height = self.desired_height();
        let y = composer.y.saturating_sub(height);
        let rect = Rect {
            x: composer.x,
            y,
            width: composer.width,
            height: height.min(composer.y),
        };
        Clear.render(rect, buf);
        let block = Block::new().borders(Borders::ALL).title("Complete");
        let inner = block.inner(rect);
        block.render(rect, buf);

        let lines: Vec<Line> = self
            .items
            .iter()
            .enumerate()
            .skip(self.offset)
            .take(MAX_ROWS)
            .map(|(i, item)| {
                let caret = if i == self.selected { "› " } else { "  " };
                let style = if i == self.selected {
                    Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED)
                } else {
                    Style::default()
                };
                let mut spans = vec![Span::styled(format!("{caret}{}", item.label), style)];
                if !item.desc.is_empty() {
                    spans.push(Span::styled(
                        format!("  {}", item.desc),
                        Style::default().add_modifier(Modifier::DIM),
                    ));
                }
                Line::from(spans)
            })
            .collect();
        Paragraph::new(lines).render(inner, buf);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_items_filter_by_prefix() {
        // A bare "/" matches every ADVERTISED registry command, in order.
        let all = command_items("/");
        assert_eq!(all.len(), crate::command::advertised().count());
        // "/m" matches /model + /mcp.
        let m = command_items("/m");
        assert!(m.iter().any(|i| i.display_insert() == "/model"));
        assert!(m.iter().any(|i| i.display_insert() == "/mcp"));
        assert!(!m.iter().any(|i| i.display_insert() == "/help"));
        // Non-slash input yields nothing.
        assert!(command_items("model").is_empty());
        assert!(command_items("/zzz").is_empty());
        // Unadvertised registry entries never surface.
        assert!(!all.iter().any(|i| i.display_insert() == "/image"));
    }

    fn rows(names: &[(&str, &str)]) -> Vec<RegistrySlashRow> {
        names
            .iter()
            .map(|(n, d)| RegistrySlashRow {
                name: (*n).into(),
                description: (*d).into(),
                menu_description: None,
                aliases: Vec::new(),
                hidden: false,
                builtin: false,
                replaces_builtin: false,
                argument_hint: None,
                argument_names: Vec::new(),
            })
            .collect()
    }

    #[test]
    fn named_help_uses_the_exact_visible_descriptor_and_declared_alias_order() {
        assert_eq!(command_help("/new", &[]).unwrap(),
            "/clear [name]\nStart a new session with empty context; loops carry over, and the old one stays in /resume\nAlso: /reset, /new\nDocs: https://lingxios.net/docs/slash-commands");
        assert_eq!(command_help("stats", &[]).unwrap(),
            "/usage\nShow session cost, plan usage, and activity stats\nAlso: /cost, /stats\nDocs: https://lingxios.net/docs/slash-commands");
        assert!(command_help("agents", &[])
            .unwrap()
            .starts_with("/agents\n(removed)"));
        assert_eq!(command_help("unknown", &[]), None);
        let mut commands = rows(&[
            ("/deploy", "long model prompt"),
            ("/alias", "canonical command"),
        ]);
        commands[0].menu_description = Some("Deploy changes".into());
        commands[0].argument_hint = Some("<where>".into());
        commands[0].aliases = vec!["/ship".into(), "/alias".into()];
        assert_eq!(
            command_help("ship", &commands).unwrap(),
            "/deploy <where>\nDeploy changes\nAlso: /ship, /alias"
        );
        assert_eq!(
            command_help("alias", &commands).unwrap(),
            "/alias\ncanonical command"
        );
    }

    #[test]
    fn empty_registry_is_identical_to_builtin_only() {
        // The merged surface with an empty snapshot must be byte-for-byte the
        // builtin-only popup — the R1 ordering guarantee is untouched.
        for q in ["/", "/m", "/re", "/help", "/zzz", "model"] {
            assert_eq!(
                command_items_merged(
                    &lingxi_core::types::utf16_json::Utf16JsonProjection::from(q),
                    &[]
                ),
                command_items(q),
                "query {q:?}"
            );
        }
    }

    #[test]
    fn registry_commands_merge_into_the_popup() {
        let reg = rows(&[("/loop", "run a task on a loop"), ("/deploy", "ship it")]);
        // Bare "/" now includes the registry rows alongside the builtins,
        // alphabetically, and one more than the builtin-only count.
        let all = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/"),
            &reg,
        );
        assert_eq!(all.len(), crate::command::advertised().count() + reg.len());
        assert!(all.iter().any(|i| i.display_insert() == "/loop"));
        assert!(all.iter().any(|i| i.display_insert() == "/deploy"));
        // Sorted by name: /deploy precedes /loop.
        let d = all
            .iter()
            .position(|i| i.display_insert() == "/deploy")
            .unwrap();
        let l = all
            .iter()
            .position(|i| i.display_insert() == "/loop")
            .unwrap();
        assert!(d < l);
        // A query surfaces the registry command with its description.
        let lo = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/lo"),
            &reg,
        );
        let loop_row = lo
            .iter()
            .find(|i| i.display_insert() == "/loop")
            .expect("/loop matches /lo");
        assert_eq!(loop_row.desc, "run a task on a loop");
    }

    #[test]
    fn malformed_source_command_name_keeps_exact_completion_insertion() {
        let row = RegistrySlashRow {
            name: ClientTextDto::from_code_units(vec![b'/' as u16, b'x' as u16, 0xd800]),
            description: "source command".into(),
            menu_description: None,
            aliases: Vec::new(),
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: Vec::new(),
        };
        let prefix =
            lingxi_core::types::utf16_json::Utf16JsonProjection::parse(r#""/x\ud800""#).unwrap();
        let candidates = command_items_merged(&prefix, &[row]);
        assert_eq!(candidates.len(), 1);
        assert_eq!(
            candidates[0].insert.code_units,
            vec![b'/' as u16, b'x' as u16, 0xd800]
        );
        assert_eq!(candidates[0].display_insert(), "/x�");
    }

    #[test]
    fn malformed_alias_matching_does_not_collide_with_replacement_character() {
        let row = RegistrySlashRow {
            name: "/custom".into(),
            description: "unrelated command".into(),
            menu_description: None,
            aliases: vec![ClientTextDto::from_code_units(vec![
                b'/' as u16,
                b'a' as u16,
                b'l' as u16,
                b'i' as u16,
                b'a' as u16,
                b's' as u16,
                0xd800,
            ])],
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: Vec::new(),
        };

        let malformed_query =
            lingxi_core::types::utf16_json::Utf16JsonProjection::parse(r#""/alias\ud800""#)
                .unwrap();
        let matching = command_items_merged(&malformed_query, std::slice::from_ref(&row));
        assert_eq!(matching.len(), 1);
        assert_eq!(
            matching[0].insert,
            ClientTextDto::from_code_units(vec![
                b'/' as u16,
                b'a' as u16,
                b'l' as u16,
                b'i' as u16,
                b'a' as u16,
                b's' as u16,
                0xd800,
            ])
        );
        assert_eq!(matching[0].label, "/custom (alias�)");

        let replacement_query =
            lingxi_core::types::utf16_json::Utf16JsonProjection::from("/alias�");
        let nonmatching = command_items_merged(&replacement_query, &[row]);
        assert!(!nonmatching
            .iter()
            .any(|candidate| candidate.insert == ClientTextDto::from_utf8("/custom")));
    }

    #[test]
    fn lowercase_units_preserves_contextual_sigma_and_surrogate_boundaries() {
        let uppercase_sigma: Vec<u16> = "ΟΣ".encode_utf16().collect();
        let final_sigma: Vec<u16> = "ος".encode_utf16().collect();
        assert_eq!(lowercase_units(&uppercase_sigma), final_sigma);

        let mut separated_runs: Vec<u16> = "ΟΣ".encode_utf16().collect();
        separated_runs.push(0xd800);
        separated_runs.extend("Σ".encode_utf16());
        let mut expected: Vec<u16> = "ος".encode_utf16().collect();
        expected.push(0xd800);
        expected.extend("σ".encode_utf16());
        assert_eq!(lowercase_units(&separated_runs), expected);
    }

    #[test]
    fn contextual_sigma_case_folding_matches_registry_aliases() {
        let row = RegistrySlashRow {
            name: "/custom".into(),
            description: "unrelated command".into(),
            menu_description: None,
            aliases: vec!["/ΟΣ".into()],
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: Vec::new(),
        };
        let query = lingxi_core::types::utf16_json::Utf16JsonProjection::from("/ος");
        let matching = command_items_merged(&query, &[row]);
        let selected = matching
            .iter()
            .find(|candidate| candidate.label == "/custom (ΟΣ)")
            .expect("case-insensitive contextual sigma match keeps the alias row");
        assert_eq!(selected.insert, ClientTextDto::from_utf8("/ΟΣ"));
    }

    #[test]
    fn menu_description_is_shown_but_matching_uses_description() {
        // A registry row with a compact menu label: the popup DISPLAYS the menu
        // label (reference `menuDescription ?? description`) but still MATCHES on
        // the full description.
        let reg = vec![RegistrySlashRow {
            name: "/simplify".into(),
            description: "Review the changed code for reuse and altitude cleanups".into(),
            menu_description: Some("Clean up the changed code".into()),
            aliases: Vec::new(),
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: Vec::new(),
        }];
        // Bare "/": the row shows the compact menu label, not the full description.
        let all = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/"),
            &reg,
        );
        let row = all
            .iter()
            .find(|i| i.display_insert() == "/simplify")
            .unwrap();
        assert_eq!(row.desc, "Clean up the changed code");
        // Matching still works off the full description ("altitude" is only there).
        assert!(command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/altitude"),
            &reg
        )
        .iter()
        .any(|i| i.display_insert() == "/simplify"));
        // A row without a menu label falls back to its description.
        let reg2 = rows(&[("/verify", "Verify a code change end-to-end")]);
        let v = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/"),
            &reg2,
        );
        assert_eq!(
            v.iter()
                .find(|i| i.display_insert() == "/verify")
                .unwrap()
                .desc,
            "Verify a code change end-to-end"
        );
    }

    #[test]
    fn completion_preserves_an_alias_only_when_it_resolves_to_the_selected_command() {
        let mut reg = rows(&[("/deploy", "Deploy"), ("/ship-prod", "Canonical owner")]);
        reg[0].aliases = vec!["/ship-prod".into()];
        let items = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/ship-p"),
            &reg,
        );
        let selected = items
            .iter()
            .find(|item| item.label.starts_with("/deploy "))
            .unwrap();
        assert_eq!(
            selected.insert,
            ClientTextDto::from_utf8("/deploy"),
            "a canonical owner wins over the alias"
        );

        reg.pop();
        reg[0].aliases = vec!["/SHIP-prod".into()];
        let items = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/ship-p"),
            &reg,
        );
        // Native alias matching ignores case; insertion preserves its bytes.
        let selected = items
            .iter()
            .find(|item| item.label.starts_with("/deploy "))
            .unwrap();
        assert_eq!(selected.insert, ClientTextDto::from_utf8("/SHIP-prod"));
    }

    #[test]
    fn ranking_uses_the_shortest_alias_but_displays_the_first_match() {
        let mut registry = rows(&[("/z-rank-fixture", ""), ("/a-rank-fixture", "")]);
        registry[0].aliases = vec!["/azprefixed".into(), "/azp".into()];
        registry[1].aliases = vec!["/azprefix".into()];
        let items = command_items_merged(&"/azp".into(), &registry);
        assert!(items[0].label.contains("z-rank-fixture"));
        assert!(items[0].label.contains("azprefixed"));
        assert!(items[1].label.contains("a-rank-fixture"));
    }

    #[test]
    fn registry_row_shadowing_a_builtin_is_dropped() {
        // A registry entry that reuses a builtin name never duplicates the
        // builtin row — the builtin surface is authoritative.
        let reg = rows(&[("/help", "SHOULD NOT WIN")]);
        let all = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/"),
            &reg,
        );
        assert_eq!(all.len(), crate::command::advertised().count());
        let help: Vec<_> = all
            .iter()
            .filter(|i| i.display_insert() == "/help")
            .collect();
        assert_eq!(help.len(), 1);
        assert_ne!(help[0].desc, "SHOULD NOT WIN");
    }

    #[test]
    fn mod_description_replaces_builtin_and_keeps_hidden_exact_match() {
        let mut rows = rows(&[("/help", "Mod help"), ("/secret", "Secret command")]);
        rows[0].replaces_builtin = true;
        rows[1].hidden = true;
        let all = command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/"),
            &rows,
        );
        assert_eq!(
            all.iter()
                .find(|item| item.display_insert() == "/help")
                .unwrap()
                .desc,
            "Mod help"
        );
        assert!(!all.iter().any(|item| item.display_insert() == "/secret"));
        assert!(command_items_merged(
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from("/secret"),
            &rows
        )
        .iter()
        .any(|item| item.display_insert() == "/secret"));
    }

    #[test]
    fn new_is_none_when_empty() {
        assert!(CompletionView::new(Vec::new()).is_none());
        assert!(CompletionView::new(command_items("/h")).is_some());
    }

    #[test]
    fn completion_navigation_clamps_at_edges_by_design() {
        // Plan Phase 12 decision: clamp-at-edges is the deliberate LingXi
        // navigation behavior (no wrap-around) across dialog/picker/completion.
        // The bare-"/" popup lists advertised commands alphabetically
        // (claude-code order).
        let mut names: Vec<_> = crate::command::advertised().map(|c| c.name).collect();
        names.sort_unstable();
        let total = names.len();
        let mut p = CompletionView::new(command_items("/")).unwrap();
        assert_eq!(p.selected(), 0);
        p.prev(); // clamps at 0 — does NOT wrap to the last item
        assert_eq!(p.selected(), 0);
        p.next();
        assert_eq!(p.selected(), 1);
        assert_eq!(p.selected_insert(), names[1]);
        // Walk past the end: the highlight clamps on the last item.
        for _ in 0..total {
            p.next();
        }
        assert_eq!(p.selected(), total - 1);
        assert_eq!(p.selected_insert(), names[total - 1]);
    }

    #[test]
    fn window_follows_the_highlight_past_max_rows() {
        // 10 items, 6 visible: walking to the end scrolls the window so the
        // highlighted row is always rendered.
        let items: Vec<CompletionItem> = (0..10)
            .map(|i| CompletionItem {
                label: format!("/cmd{i}"),
                insert: ClientTextDto::from_code_units(format!("/cmd{i}").encode_utf16().collect()),
                desc: String::new(),
            })
            .collect();
        let mut p = CompletionView::new(items).unwrap();
        for _ in 0..9 {
            p.next();
        }
        assert_eq!(p.selected(), 9);
        let screen = Rect::new(0, 0, 30, 12);
        let composer = Rect::new(0, 10, 30, 2);
        let mut buf = Buffer::empty(screen);
        p.render(composer, &mut buf);
        let text: String = (screen.top()..screen.bottom())
            .map(|y| {
                (screen.left()..screen.right())
                    .map(|x| {
                        buf.cell(ratatui::layout::Position::new(x, y))
                            .map_or(" ", ratatui::buffer::Cell::symbol)
                    })
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("› /cmd9"), "highlight visible: {text}");
        assert!(!text.contains("/cmd0"), "top rows scrolled out: {text}");
        // Walking back up scrolls the window back to the top.
        for _ in 0..9 {
            p.prev();
        }
        let mut buf = Buffer::empty(screen);
        p.render(composer, &mut buf);
        let text: String = (screen.top()..screen.bottom())
            .map(|y| {
                (screen.left()..screen.right())
                    .map(|x| {
                        buf.cell(ratatui::layout::Position::new(x, y))
                            .map_or(" ", ratatui::buffer::Cell::symbol)
                    })
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("› /cmd0"), "{text}");
    }

    #[test]
    fn render_anchors_above_composer_rect_in_buffer() {
        let p = CompletionView::new(command_items("/m")).unwrap();
        let screen = Rect::new(0, 0, 40, 12);
        // Composer occupies the bottom rows; the popup grows upward from its top.
        let composer = Rect::new(0, 8, 40, 4);
        let mut buf = Buffer::empty(screen);
        p.render(composer, &mut buf);
        let text: String = (screen.top()..screen.bottom())
            .map(|y| {
                (screen.left()..screen.right())
                    .map(|x| {
                        buf.cell(ratatui::layout::Position::new(x, y))
                            .map_or(" ", ratatui::buffer::Cell::symbol)
                    })
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Complete"), "{text}");
        // Prefix matches rank shorter-name first: /mcp is highlighted.
        assert!(text.contains("› /mcp"), "highlighted match: {text}");
        assert!(text.contains("/model"), "{text}");
        // Everything the popup drew sits strictly above the composer rows.
        let composer_rows: String = (composer.top()..screen.bottom())
            .map(|y| {
                (screen.left()..screen.right())
                    .map(|x| {
                        buf.cell(ratatui::layout::Position::new(x, y))
                            .map_or(" ", ratatui::buffer::Cell::symbol)
                    })
                    .collect::<String>()
            })
            .collect();
        assert!(
            composer_rows.trim().is_empty(),
            "popup stays above composer"
        );
    }
}
