//! Scrollable model picker view for `/model`: a centered, bordered selection
//! list over the session's [`ModelRow`]s (ported from the former
//! `picker::ModelPicker`, plan Phases 4 + 11).
//!
//! Unlike the read-only [`crate::bottom_pane::screen_view::ScreenView`] it is
//! INTERACTIVE — arrow keys move a highlight (the viewport follows), `Enter`
//! confirms the model ([`ViewOutcome::SwitchModel`]), `Esc` cancels. The
//! currently active model is marked with a `●`. An empty model list renders
//! its explanation INSIDE the view (plan Phase 11 step 5 — previously an
//! app-side transcript message). Modeled on codex's `list_selection_view` +
//! the modal contract of [`crate::bottom_pane::dialog_view::DialogView`].

use std::any::Any;

use crossterm::event::{KeyCode, KeyEvent};
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Widget};

use crate::bottom_pane::dialog_view::centered_rect;
use crate::bottom_pane::view::{BottomPaneView, ViewOutcome};
use crate::renderable::Renderable;
use crate::session::ModelRow;

/// Rows shown in the picker viewport before it scrolls.
const VIEWPORT: usize = 12;
const DETAIL_PANEL_ROWS: usize = 4;

/// What the picker shows when the session has no models (plan Phase 11
/// step 5: the empty state lives IN the view, not in the transcript). The
/// first sentence is the pre-Phase-11 app-side message, byte-preserved.
const EMPTY_MESSAGE: &str = "No models available. Configure a provider to enable /model.";

/// An interactive, scrollable, search-filterable model selection list.
pub struct ModelPickerView {
    /// The full grouped set (every eligible provider's rows). The search
    /// `query` filters this into [`Self::rows`]; a connected aggregator like
    /// OpenRouter contributes hundreds of models, so type-to-filter is what
    /// keeps the picker navigable.
    all_rows: Vec<ModelRow>,
    /// The currently visible rows — `all_rows` filtered by `query`.
    rows: Vec<ModelRow>,
    /// Case-insensitive search filter (matches display name, provider label,
    /// or wire id). Empty → every row shows.
    query: String,
    selected: usize,
    /// Top row index of the scroll window.
    offset: usize,
}

impl ModelPickerView {
    /// Build a picker over `rows`, starting the highlight on the current model
    /// (the row with `is_current`), or the first row when none is marked.
    #[must_use]
    pub fn new(rows: Vec<ModelRow>) -> Self {
        let all_rows = group_by_provider(rows);
        let selected = all_rows.iter().position(|r| r.is_current).unwrap_or(0);
        let offset = selected.saturating_sub(VIEWPORT - 1);
        Self {
            rows: all_rows.clone(),
            all_rows,
            query: String::new(),
            selected,
            offset,
        }
    }

    /// Recompute the visible `rows` from `all_rows` against the current
    /// `query` (case-insensitive substring on display / provider / wire id),
    /// then re-anchor the highlight on the current model if it survives the
    /// filter, else the first match.
    fn apply_filter(&mut self) {
        let q = self.query.to_ascii_lowercase();
        self.rows = self
            .all_rows
            .iter()
            .filter(|r| {
                q.is_empty()
                    || r.display.to_ascii_lowercase().contains(&q)
                    || r.provider_label.to_ascii_lowercase().contains(&q)
                    || r.request_model.to_ascii_lowercase().contains(&q)
                    || r.searchable_detail_text().to_ascii_lowercase().contains(&q)
            })
            .cloned()
            .collect();
        self.selected = self.rows.iter().position(|r| r.is_current).unwrap_or(0);
        self.offset = self.selected.saturating_sub(VIEWPORT - 1);
    }

    /// Number of dim provider header rows the render emits — one per distinct
    /// NON-EMPTY provider group (rows with an empty provider label render no
    /// header, matching [`Renderable::render`]).
    fn group_count(&self) -> usize {
        let mut n = 0usize;
        let mut prev: Option<&str> = None;
        for r in &self.rows {
            let provider = provider_key(r);
            if prev != Some(provider) {
                prev = Some(provider);
                if !r.provider_label.is_empty() {
                    n += 1;
                }
            }
        }
        n
    }

    /// Whether the picker has any rows to choose from.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    /// The currently highlighted row index (exposed for tests).
    #[must_use]
    pub fn selected(&self) -> usize {
        self.selected
    }

    /// The rows currently shown (grouped by provider), for inspection/tests.
    #[must_use]
    #[cfg(test)]
    pub(crate) fn rows(&self) -> &[ModelRow] {
        &self.rows
    }

    /// Keep the highlighted row inside the scroll window.
    fn follow(&mut self) {
        if self.selected < self.offset {
            self.offset = self.selected;
        } else if self.selected >= self.offset + VIEWPORT {
            self.offset = self.selected + 1 - VIEWPORT;
        }
    }

    fn max_width(&self) -> usize {
        if self.rows.is_empty() {
            return EMPTY_MESSAGE.chars().count();
        }
        // The widest of a model row (` › ● {display}` = display + 4 gutter cols)
        // and a provider header (its label). Both must fit inside the modal.
        let widest_model = self
            .rows
            .iter()
            .map(|r| {
                // ` › ● {display}` = display + 4 gutter cols, plus the `· 无思考`
                // suffix width for a non-thinking row (drawn at render time).
                let reasoning_tag = if r.supports_reasoning {
                    0
                } else {
                    crate::session::NON_THINKING_TAG.chars().count()
                };
                let multimodal_tag = if r.supports_multimodal {
                    crate::session::MULTIMODAL_TAG.chars().count()
                } else {
                    0
                };
                let managed_tag = if r.is_current && r.provenance.is_managed() {
                    crate::session::MANAGED_MODEL_TAG.chars().count()
                } else {
                    0
                };
                let summary = r.summary().map_or(0, |summary| summary.chars().count() + 3);
                r.display.chars().count()
                    + 4
                    + reasoning_tag
                    + multimodal_tag
                    + managed_tag
                    + summary
            })
            .max()
            .unwrap_or(0);
        let widest_header = self
            .rows
            .iter()
            .map(|r| r.provider_label.chars().count())
            .max()
            .unwrap_or(0);
        let widest_detail = self
            .rows
            .iter()
            .flat_map(|row| row.detail_panel_lines().iter())
            .map(|line| line.chars().count())
            .max()
            .unwrap_or(0);
        widest_model.max(widest_header).max(widest_detail)
    }

    fn selected_detail_lines(&self) -> &[String] {
        self.rows
            .get(self.selected)
            .map(ModelRow::detail_panel_lines)
            .unwrap_or(&[])
    }
}

fn provider_key(row: &ModelRow) -> &str {
    row.profile
        .as_deref()
        .unwrap_or(row.provider_label.as_str())
}

/// Stable-group rows under their provider so same-provider models render
/// contiguously beneath one dim provider header. Provider order is
/// first-appearance (the catalog's routable-first ordering); within a provider
/// the incoming order is preserved.
fn group_by_provider(rows: Vec<ModelRow>) -> Vec<ModelRow> {
    use std::collections::HashMap;

    #[derive(Default)]
    struct Group {
        positions: HashMap<String, usize>,
        rows: Vec<ModelRow>,
    }

    let mut providers = HashMap::<String, usize>::new();
    let mut groups = Vec::<Group>::new();
    for row in rows {
        let key = provider_key(&row);
        let index = providers.get(key).copied().unwrap_or_else(|| {
            let index = groups.len();
            groups.push(Group::default());
            providers.insert(key.to_owned(), index);
            index
        });
        let group = &mut groups[index];
        if let Some(&position) = group.positions.get(&row.request_model) {
            // Keep the first occurrence unless a later twin is the active one.
            if row.is_current && !group.rows[position].is_current {
                group.rows[position] = row;
            }
        } else {
            group
                .positions
                .insert(row.request_model.clone(), group.rows.len());
            group.rows.push(row);
        }
    }
    groups.into_iter().flat_map(|group| group.rows).collect()
}

impl Renderable for ModelPickerView {
    /// Draw the picker centered over `area`, clearing the buffer beneath it.
    fn render(&self, area: Rect, buf: &mut Buffer) {
        let width = u16::try_from(self.max_width() + 6)
            .unwrap_or(u16::MAX)
            .min(area.width.saturating_sub(4))
            .max(24);
        let visible = self.rows.len().min(VIEWPORT);
        // A "Search:" filter row sits above the list whenever there are any
        // models (present iff the catalog is non-empty, independent of the
        // current filter). + group_count() for the dim provider header rows.
        let search_row = usize::from(!self.all_rows.is_empty());
        let detail_rows = if self.selected_detail_lines().is_empty() {
            0
        } else {
            2 + self.selected_detail_lines().len().min(DETAIL_PANEL_ROWS)
        };
        let height = u16::try_from(visible + self.group_count() + 4 + search_row + detail_rows)
            .unwrap_or(u16::MAX)
            .min(area.height);
        let rect = centered_rect(width, height, area);

        Clear.render(rect, buf);
        let block = Block::new().borders(Borders::ALL).title("Select model");
        let inner = block.inner(rect);
        block.render(rect, buf);

        let end = (self.offset + VIEWPORT).min(self.rows.len());
        let mut lines: Vec<Line> =
            Vec::with_capacity(visible + self.group_count() + detail_rows + 3);
        if self.all_rows.is_empty() {
            lines.push(Line::from(EMPTY_MESSAGE));
        } else {
            lines.push(Line::from(format!("Search: {}", self.query)));
            if self.rows.is_empty() {
                lines.push(Line::from("No models match."));
            }
        }
        // Group the visible rows under a dim provider header: a header is
        // emitted whenever the provider changes from the previous rendered row
        // (including the first row of the window). The model rows below it show
        // only the model name (the provider is the header now).
        let mut prev_provider: Option<&str> = None;
        for (i, row) in self.rows[self.offset..end].iter().enumerate() {
            let idx = self.offset + i;
            let provider = provider_key(row);
            if prev_provider != Some(provider) {
                prev_provider = Some(provider);
                if !row.provider_label.is_empty() {
                    lines.push(Line::from(Span::styled(
                        row.provider_label.clone(),
                        Style::default().add_modifier(Modifier::DIM),
                    )));
                }
            }
            let marker = if row.is_current { "● " } else { "  " };
            let caret = if idx == self.selected { "› " } else { "  " };
            let style = if idx == self.selected {
                Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED)
            } else {
                Style::default()
            };
            // Models are indented one column under their provider header. A
            // non-thinking model gets a dim `· 无思考` suffix — a SEPARATE dim
            // span so it doesn't join the row's (bold/reversed) style, and so it
            // never enters `ModelRow.display` (which the statusline identity reads).
            let mut spans = vec![Span::styled(
                format!(" {caret}{marker}{}", row.display),
                style,
            )];
            if !row.supports_reasoning {
                spans.push(Span::styled(
                    crate::session::NON_THINKING_TAG,
                    Style::default().add_modifier(Modifier::DIM),
                ));
            }
            if row.supports_multimodal {
                spans.push(Span::styled(
                    crate::session::MULTIMODAL_TAG,
                    Style::default().add_modifier(Modifier::DIM),
                ));
            }
            if row.is_current && row.provenance.is_managed() {
                spans.push(Span::styled(
                    crate::session::MANAGED_MODEL_TAG,
                    Style::default().add_modifier(Modifier::DIM),
                ));
            }
            if let Some(summary) = row.summary() {
                spans.push(Span::styled(
                    format!(" · {summary}"),
                    Style::default().add_modifier(Modifier::DIM),
                ));
            }
            lines.push(Line::from(spans));
        }
        let detail_lines = self.selected_detail_lines();
        if !detail_lines.is_empty() {
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                "详情",
                Style::default().add_modifier(Modifier::DIM),
            )));
            for line in detail_lines.iter().take(DETAIL_PANEL_ROWS) {
                lines.push(Line::from(Span::styled(
                    format!("  {line}"),
                    Style::default().add_modifier(Modifier::DIM),
                )));
            }
        }
        let hint = if self.all_rows.is_empty() {
            "Esc close"
        } else {
            "↑/↓ · type to filter · Esc"
        };
        lines.push(Line::from(Span::styled(
            hint,
            Style::default().add_modifier(Modifier::DIM),
        )));
        Paragraph::new(lines).render(inner, buf);
    }

    /// The bottom-viewport rows the picker claims: its visible model rows + one
    /// dim header per provider group + the "Search:" row + modal chrome. Empty
    /// catalogs keep the 4-row chrome, which fits the in-view empty message +
    /// hint (no search row).
    fn desired_height(&self, _width: u16) -> u16 {
        let search_row = usize::from(!self.all_rows.is_empty());
        let detail_rows = if self.selected_detail_lines().is_empty() {
            0
        } else {
            2 + self.selected_detail_lines().len().min(DETAIL_PANEL_ROWS)
        };
        u16::try_from(self.rows.len().min(12) + self.group_count() + search_row + detail_rows)
            .unwrap_or(0)
            + 4
    }
}

impl BottomPaneView for ModelPickerView {
    /// Route a key: arrows move the highlight (viewport follows, clamped at
    /// the list edges — locked behavior), `Enter` confirms, `Esc` cancels.
    fn handle_key(&mut self, key: KeyEvent) -> ViewOutcome {
        match key.code {
            KeyCode::Up => {
                self.selected = self.selected.saturating_sub(1);
                self.follow();
                ViewOutcome::Pending
            }
            KeyCode::Down => {
                if self.selected + 1 < self.rows.len() {
                    self.selected += 1;
                }
                self.follow();
                ViewOutcome::Pending
            }
            KeyCode::Enter => self
                .rows
                .get(self.selected)
                .map_or(ViewOutcome::Cancelled, |r| ViewOutcome::SwitchModel {
                    request_model: r.request_model.clone(),
                    profile: r.profile.clone(),
                }),
            KeyCode::Esc => ViewOutcome::Cancelled,
            // Type-to-filter: edit the search query and re-filter in place.
            KeyCode::Char(c) => {
                self.query.push(c);
                self.apply_filter();
                ViewOutcome::Pending
            }
            KeyCode::Backspace => {
                self.query.pop();
                self.apply_filter();
                ViewOutcome::Pending
            }
            _ => ViewOutcome::Pending,
        }
    }

    fn as_any(&self) -> &dyn Any {
        self
    }
}

#[cfg(test)]
mod tests {
    use crossterm::event::KeyModifiers;

    use super::*;

    fn rows() -> Vec<ModelRow> {
        vec![
            ModelRow {
                display: "Opus".into(),
                request_model: "claude-opus".into(),
                profile: Some("anthropic".into()),
                provider_label: "Anthropic".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "Sonnet".into(),
                request_model: "claude-sonnet".into(),
                profile: Some("anthropic".into()),
                provider_label: "Anthropic".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: true,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
        ]
    }

    fn press(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn starts_on_current_model() {
        let p = ModelPickerView::new(rows());
        assert_eq!(p.selected(), 1);
    }

    #[test]
    fn enter_confirms_selected_request_model_and_profile() {
        let mut p = ModelPickerView::new(rows());
        p.handle_key(press(KeyCode::Up)); // move to Opus
        assert_eq!(p.selected(), 0);
        assert!(matches!(
            p.handle_key(press(KeyCode::Enter)),
            ViewOutcome::SwitchModel { ref request_model, ref profile }
                if request_model == "claude-opus" && profile.as_deref() == Some("anthropic")
        ));
    }

    #[test]
    fn groups_by_provider_and_dedups_within_a_group() {
        // Two providers, one with a duplicate model (a live + catalog twin).
        let rows = vec![
            ModelRow {
                display: "GLM-5.1".into(),
                request_model: "glm-5.1".into(),
                profile: Some("glm-coding".into()),
                provider_label: "GLM (coding)".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "GPT-5.5".into(),
                request_model: "gpt-5.5".into(),
                profile: Some("openai".into()),
                provider_label: "OpenAI".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: true,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            // Same (provider, display) as the first row — must be de-duped.
            ModelRow {
                display: "GLM-5.1".into(),
                request_model: "glm-5.1".into(),
                profile: Some("glm-coding".into()),
                provider_label: "GLM (coding)".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
        ];
        let p = ModelPickerView::new(rows);
        // GLM-5.1 appears once; the two providers stay grouped (2 rows total).
        assert_eq!(p.rows.len(), 2, "the duplicate GLM-5.1 is removed");
        assert_eq!(p.group_count(), 2, "two provider headers");
        // The current GPT-5.5 remains selectable + highlighted.
        assert_eq!(p.rows[p.selected()].display, "GPT-5.5");
        let text = render_text(&p, Rect::new(0, 0, 60, 12));
        assert!(
            text.contains("GLM (coding)") && text.contains("OpenAI"),
            "{text}"
        );
        assert_eq!(
            text.matches("GLM-5.1").count(),
            1,
            "no duplicate row: {text}"
        );
    }

    #[test]
    fn provider_profile_keeps_same_label_and_model_distinct() {
        let rows = vec![
            ModelRow {
                display: "Shared Model".into(),
                request_model: "shared-model".into(),
                profile: Some("provider-a".into()),
                provider_label: "Custom".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "Shared Model".into(),
                request_model: "shared-model".into(),
                profile: Some("provider-b".into()),
                provider_label: "Custom".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: true,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
        ];
        let mut picker = ModelPickerView::new(rows);

        assert_eq!(picker.rows().len(), 2);
        assert_eq!(picker.group_count(), 2);
        assert_eq!(picker.selected(), 1);
        assert!(matches!(
            picker.handle_key(press(KeyCode::Enter)),
            ViewOutcome::SwitchModel { ref request_model, ref profile }
                if request_model == "shared-model"
                    && profile.as_deref() == Some("provider-b")
        ));
    }

    #[test]
    fn esc_cancels() {
        let mut p = ModelPickerView::new(rows());
        assert!(matches!(
            p.handle_key(press(KeyCode::Esc)),
            ViewOutcome::Cancelled
        ));
    }

    #[test]
    fn model_picker_navigation_clamps_at_edges_by_design() {
        // Plan Phase 12 decision: clamp-at-edges is the deliberate LingXi
        // navigation behavior (no wrap-around) across dialog/picker/completion.
        let mut p = ModelPickerView::new(rows());
        p.handle_key(press(KeyCode::Down)); // already last (index 1), clamps
        assert_eq!(p.selected(), 1);
        p.handle_key(press(KeyCode::Up));
        p.handle_key(press(KeyCode::Up)); // clamps at 0 — does NOT wrap
        assert_eq!(p.selected(), 0);
    }

    #[test]
    fn empty_picker_enter_cancels() {
        let mut p = ModelPickerView::new(Vec::new());
        assert!(p.is_empty());
        assert!(matches!(
            p.handle_key(press(KeyCode::Enter)),
            ViewOutcome::Cancelled
        ));
    }

    #[test]
    fn empty_picker_renders_its_explanation_in_the_view() {
        // Plan Phase 11 step 5: the empty state is a user-facing message
        // INSIDE the picker, not an app-side transcript dump.
        let p = ModelPickerView::new(Vec::new());
        assert_eq!(p.desired_height(80), 4, "chrome fits message + hint");
        let area = Rect::new(0, 0, 80, 6);
        let text = render_text(&p, area);
        assert!(text.contains("Select model"), "{text}");
        assert!(
            text.contains("No models available. Configure a provider to enable /model."),
            "{text}"
        );
        assert!(text.contains("Esc close"), "empty-state hint: {text}");
        assert!(!text.contains("Enter switch"), "no switch hint: {text}");
    }

    fn many_rows(n: usize, current: Option<usize>) -> Vec<ModelRow> {
        (0..n)
            .map(|i| ModelRow {
                display: format!("model-{i:02}"),
                request_model: format!("model-{i:02}"),
                profile: None,
                provider_label: String::new(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: Some(i) == current,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            })
            .collect()
    }

    #[test]
    fn large_groups_keep_first_order_and_the_first_active_twin() {
        let mut rows = many_rows(1024, None);
        let mut other = rows[0].clone();
        other.profile = Some("second".into());
        rows.insert(1, other);
        let mut active = rows[512].clone();
        active.display = "winner".into();
        active.is_current = true;
        rows.push(active.clone());
        active.display = "later".into();
        rows.push(active);
        let picker = ModelPickerView::new(rows);
        assert_eq!(picker.rows.len(), 1025);
        assert_eq!(picker.selected, 511);
        assert_eq!(picker.rows[511].display, "winner");
        assert_eq!(picker.rows[1023].request_model, "model-1023");
        assert_eq!(provider_key(&picker.rows[1024]), "second");
    }

    fn render_text(p: &ModelPickerView, area: Rect) -> String {
        let mut buf = Buffer::empty(area);
        p.render(area, &mut buf);
        (area.top()..area.bottom())
            .map(|y| {
                (area.left()..area.right())
                    .map(|x| {
                        buf.cell(ratatui::layout::Position::new(x, y))
                            .map_or(" ", ratatui::buffer::Cell::symbol)
                    })
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn non_thinking_model_renders_the_dim_tag_without_polluting_display() {
        // The `· 无思考` tag is drawn at render time from `supports_reasoning`,
        // NOT baked into `ModelRow.display` (which the statusline identity reads).
        let rows = vec![
            ModelRow {
                display: "GPT-5.5".into(),
                request_model: "gpt-5.5".into(),
                profile: Some("openai".into()),
                provider_label: "OpenAI".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: true,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "Qwen3 Coder (free)".into(),
                request_model: "qwen/qwen3-coder:free".into(),
                profile: Some("openrouter".into()),
                provider_label: "OpenRouter".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: false,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
        ];
        let p = ModelPickerView::new(rows);
        // The stored display of the non-thinking row is CLEAN (no tag) — so the
        // statusline/welcome identity that read it stay untagged.
        assert!(
            p.rows().iter().any(|r| r.display == "Qwen3 Coder (free)"),
            "stored display must not carry the tag"
        );
        // But the rendered picker shows the tag on the non-thinking row only.
        // (ratatui renders wide CJK glyphs across two cells, so the buffer text
        // has spaces between them — strip spaces before matching.)
        let text = render_text(&p, Rect::new(0, 0, 60, 20));
        let packed = text.replace(' ', "");
        assert!(
            packed.contains("无思考"),
            "non-thinking row shows the tag: {text}"
        );
        assert!(
            packed.contains("·无思考"),
            "tag carries the `·` separator: {text}"
        );
        // The thinking row (GPT-5.5) is NOT tagged — only ONE 无思考 in the view.
        assert_eq!(
            packed.matches("无思考").count(),
            1,
            "only the non-thinking row is tagged: {text}"
        );
        // The clean display name still renders (ASCII, no inter-cell spaces).
        assert!(
            text.contains("Qwen3 Coder (free)"),
            "clean display renders: {text}"
        );
    }

    #[test]
    fn managed_model_renders_an_attribution_tag_without_polluting_display() {
        let rows = vec![
            ModelRow {
                display: "Managed Sonnet".into(),
                request_model: "claude-sonnet-4-5".into(),
                profile: Some("anthropic".into()),
                provider_label: "Anthropic".into(),
                provenance: lingxi_core::host::ModelProvenance::ManagedAdministratorDefault,
                is_current: true,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "User GPT".into(),
                request_model: "gpt-5.5".into(),
                profile: Some("openai".into()),
                provider_label: "OpenAI".into(),
                provenance: lingxi_core::host::ModelProvenance::UserOrEnv,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "Catalog Gemini".into(),
                request_model: "gemini-3.1-pro-preview".into(),
                profile: Some("gemini".into()),
                provider_label: "Google".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "Former Managed".into(),
                request_model: "claude-opus-4-8".into(),
                profile: Some("anthropic".into()),
                provider_label: "Anthropic".into(),
                provenance: lingxi_core::host::ModelProvenance::ManagedAdministratorDefault,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
        ];
        let picker = ModelPickerView::new(rows);
        let text = render_text(&picker, Rect::new(0, 0, 100, 20));
        let packed = text.replace(' ', "");

        assert_eq!(
            packed.matches("Setbyyourorganization").count(),
            1,
            "only the managed row is attributed: {text}"
        );
        assert!(text.contains("Managed Sonnet"), "clean display: {text}");
        assert!(
            text.contains("User GPT"),
            "user row remains visible: {text}"
        );
        assert!(
            text.contains("Catalog Gemini"),
            "catalog row remains visible: {text}"
        );
        assert!(
            picker
                .rows()
                .iter()
                .all(|row| !row.display.contains("Set by")),
            "attribution must be a render-only suffix"
        );
    }

    #[test]
    fn multimodal_catalog_model_renders_the_dim_tag_without_polluting_display() {
        let rows = vec![ModelRow {
            display: "Gemini 3.1 Pro".into(),
            request_model: "gemini-3.1-pro-preview".into(),
            profile: Some("gemini".into()),
            provider_label: "Google".into(),
            provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
            is_current: true,
            catalog_offered: false,
            supports_reasoning: true,
            supports_multimodal: true,
            details: Vec::new(),
            fusion_analyst_capable: false,
        }];
        assert!(rows[0].supports_multimodal);
        let p = ModelPickerView::new(rows);
        let packed = render_text(&p, Rect::new(0, 0, 80, 20)).replace(' ', "");
        assert!(packed.contains("多模态"), "{packed}");
        assert!(p.rows()[0].display == "Gemini 3.1 Pro");

        let anthropic = ModelRow {
            display: "Claude Sonnet 4".into(),
            request_model: "claude-sonnet-4-6".into(),
            profile: Some("anthropic".into()),
            provider_label: "Anthropic".into(),
            provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
            is_current: false,
            catalog_offered: false,
            supports_reasoning: true,
            supports_multimodal: true,
            details: Vec::new(),
            fusion_analyst_capable: false,
        };
        assert!(anthropic.supports_multimodal);
    }

    #[test]
    fn long_list_scrolls_to_keep_the_highlight_visible() {
        // 30 rows, 12 visible: walking to the end scrolls the window so the
        // highlighted row is always rendered; walking back scrolls it up.
        let mut p = ModelPickerView::new(many_rows(30, None));
        for _ in 0..29 {
            p.handle_key(press(KeyCode::Down));
        }
        assert_eq!(p.selected(), 29);
        let area = Rect::new(0, 0, 60, 20);
        let text = render_text(&p, area);
        assert!(text.contains("›   model-29"), "highlight visible: {text}");
        assert!(!text.contains("model-00"), "top rows scrolled out: {text}");
        for _ in 0..29 {
            p.handle_key(press(KeyCode::Up));
        }
        let text = render_text(&p, area);
        assert!(text.contains("›   model-00"), "{text}");
        assert!(
            !text.contains("model-29"),
            "bottom rows scrolled out: {text}"
        );
    }

    #[test]
    fn starts_scrolled_to_a_current_model_deep_in_a_long_list() {
        let p = ModelPickerView::new(many_rows(30, Some(25)));
        assert_eq!(p.selected(), 25);
        let text = render_text(&p, Rect::new(0, 0, 60, 20));
        assert!(
            text.contains("› ● model-25"),
            "current model highlighted and visible: {text}"
        );
    }

    #[test]
    fn wide_layout_centers_the_picker_within_the_area() {
        let p = ModelPickerView::new(rows());
        let area = Rect::new(0, 0, 120, 40);
        let text = render_text(&p, area);
        let title_row = text
            .lines()
            .find(|l| l.contains("Select model"))
            .expect("title row");
        let border = title_row.find('┌').expect("left border");
        assert!(
            border > 30,
            "modal centered in a 120-col frame (left border at {border})"
        );
        assert!(text.contains("› ● Sonnet"), "{text}");
    }

    #[test]
    fn narrow_layout_clips_rows_without_panicking() {
        let p = ModelPickerView::new(many_rows(30, Some(5)));
        let area = Rect::new(0, 0, 40, 12);
        let text = render_text(&p, area);
        assert!(text.contains("Select model"), "{text}");
        assert!(text.contains("› ● model-05"), "{text}");
        // Keys still work at narrow sizes.
        let mut p = p;
        assert!(matches!(
            p.handle_key(press(KeyCode::Enter)),
            ViewOutcome::SwitchModel { ref request_model, .. } if request_model == "model-05"
        ));
    }

    #[test]
    fn desired_height_is_rows_plus_headers_plus_chrome() {
        // 2 Anthropic models + 1 provider header + 1 Search row + 4 chrome = 8.
        assert_eq!(ModelPickerView::new(rows()).desired_height(80), 8);
        let many: Vec<ModelRow> = (0..30)
            .map(|i| ModelRow {
                display: format!("m{i}"),
                request_model: format!("m{i}"),
                profile: None,
                provider_label: String::new(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            })
            .collect();
        // Caps at the 12-row scroll viewport + 1 Search row + 4 chrome.
        assert_eq!(ModelPickerView::new(many).desired_height(80), 17);
    }

    #[test]
    fn render_centers_list_with_current_marker_into_buffer() {
        let p = ModelPickerView::new(rows());
        let area = Rect::new(0, 0, 60, 10);
        let mut buf = Buffer::empty(area);
        p.render(area, &mut buf);
        let text: String = (area.top()..area.bottom())
            .map(|y| {
                (area.left()..area.right())
                    .map(|x| {
                        buf.cell(ratatui::layout::Position::new(x, y))
                            .map_or(" ", ratatui::buffer::Cell::symbol)
                    })
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("Select model"), "{text}");
        // The search filter row sits above the list.
        assert!(text.contains("Search:"), "search row present: {text}");
        // Provider and model labels stay free of account status text.
        let labels: Vec<_> = text
            .lines()
            .filter_map(|line| line.split('│').nth(1))
            .map(str::trim)
            .collect();
        assert!(labels.contains(&"Anthropic"), "provider header: {text}");
        assert!(labels.contains(&"Opus"), "{text}");
        // Sonnet is both current (●) and the starting highlight (›).
        assert!(labels.contains(&"› ● Sonnet"), "{text}");
        // The footer hint advertises the filter affordance.
        assert!(text.contains("type to filter"), "{text}");
    }

    #[test]
    fn typing_filters_the_visible_models_and_backspace_restores_them() {
        let mut p = ModelPickerView::new(vec![
            ModelRow {
                display: "Claude Opus".into(),
                request_model: "claude-opus-4-8".into(),
                profile: Some("anthropic".into()),
                provider_label: "Anthropic".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: true,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "GPT-4o".into(),
                request_model: "openai/gpt-4o".into(),
                profile: Some("openrouter".into()),
                provider_label: "OpenRouter".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
            ModelRow {
                display: "Gemini Pro".into(),
                request_model: "google/gemini-pro".into(),
                profile: Some("openrouter".into()),
                provider_label: "OpenRouter".into(),
                provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                is_current: false,
                catalog_offered: false,
                supports_reasoning: true,
                supports_multimodal: false,
                details: Vec::new(),
                fusion_analyst_capable: false,
            },
        ]);
        assert_eq!(p.rows().len(), 3, "all rows before filtering");
        // Case-insensitive substring; matches the wire id too.
        for c in "gpt".chars() {
            assert!(matches!(
                p.handle_key(press(KeyCode::Char(c))),
                ViewOutcome::Pending
            ));
        }
        let filtered: Vec<&str> = p.rows().iter().map(|r| r.request_model.as_str()).collect();
        assert_eq!(
            filtered,
            vec!["openai/gpt-4o"],
            "only the GPT row matches 'gpt'"
        );
        // Enter switches to the single filtered match.
        let outcome = p.handle_key(press(KeyCode::Enter));
        assert!(matches!(
            outcome,
            ViewOutcome::SwitchModel { ref request_model, .. } if request_model == "openai/gpt-4o"
        ));
        // Backspacing the query restores the full list.
        for _ in 0..3 {
            p.handle_key(press(KeyCode::Backspace));
        }
        assert_eq!(p.rows().len(), 3, "clearing the query restores all rows");
    }
}
