//! The composer shows planning alongside the selected tool permission.
//! The Shift+Tab hint applies only to the permission.

use permission::PermissionMode;
use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};

/// The 2-column indent shared with the key-hint footer (codex `FOOTER_INDENT_COLS`).
const INDENT_COLS: usize = 2;

/// The `(shift+tab to cycle)` hint appended after the mode label, dim.
const CYCLE_HINT: &str = " (shift+tab to cycle)";

/// Claude-code per-mode indicator config: `(symbol, label, accent color)`.
/// Default and internal modes do not need a permission badge.
fn indicator_config(
    mode: PermissionMode,
    theme: &tui_core::theme::Theme,
) -> Option<(&'static str, &'static str, Color)> {
    let (symbol, label, color) = match mode {
        // `{label:"accept edits on",symbol:"⏵⏵",color:"autoAccept"}` → success (green).
        PermissionMode::AcceptEdits => ("\u{23F5}\u{23F5}", "accept edits on", theme.success),
        // Bypass renders in red (`error`) — claude-code's danger accent for the
        // `⏵⏵ bypass permissions on` line.
        PermissionMode::BypassPermissions => {
            ("\u{23F5}\u{23F5}", "bypass permissions on", theme.error)
        }
        // `{label:"auto mode on",symbol:"⏵⏵",color:"warning"}`.
        PermissionMode::Auto => ("\u{23F5}\u{23F5}", "auto mode on", theme.warning),
        // `default` (and the internal `DontAsk`/`Bubble`) show no indicator.
        _ => return None,
    };
    Some((symbol, label, crate::style_adapter::to_ratatui(color)))
}

/// Display the active workflow and tool permission together on one row.
#[must_use]
pub(crate) fn indicator_height(
    mode: PermissionMode,
    plan_mode: bool,
    theme: &tui_core::theme::Theme,
) -> u16 {
    u16::from(plan_mode || indicator_config(mode, theme).is_some())
}

#[must_use]
pub(crate) fn indicator_line(
    mode: PermissionMode,
    plan_mode: bool,
    theme: &tui_core::theme::Theme,
) -> Option<Line<'static>> {
    let permission = indicator_config(mode, theme);
    if !plan_mode && permission.is_none() {
        return None;
    }
    let dim = crate::style_adapter::to_ratatui(theme.dim);
    let mut spans = vec![Span::raw(" ".repeat(INDENT_COLS))];
    if plan_mode {
        let accent = crate::style_adapter::to_ratatui(theme.plan_mode);
        spans.push(Span::styled("⏸ plan mode on", Style::default().fg(accent)));
    }
    if let Some((symbol, label, accent)) = permission {
        if plan_mode {
            spans.push(Span::styled(" · ", Style::default().fg(dim)));
        }
        spans.push(Span::styled(
            format!("{symbol} {label}"),
            Style::default().fg(accent),
        ));
        spans.push(Span::styled(CYCLE_HINT, Style::default().fg(dim)));
    }
    Some(Line::from(spans))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_of(line: &Line<'_>) -> String {
        line.spans.iter().map(|s| s.content.as_ref()).collect()
    }

    #[test]
    fn default_mode_renders_nothing() {
        let theme = tui_core::theme::Theme::dark();
        assert!(indicator_line(PermissionMode::Default, false, &theme).is_none());
        assert_eq!(indicator_height(PermissionMode::Default, false, &theme), 0);
    }

    #[test]
    fn plan_is_visible_alongside_the_active_permission() {
        let theme = tui_core::theme::Theme::dark();
        assert_eq!(indicator_height(PermissionMode::Default, true, &theme), 1);
        let line = indicator_line(PermissionMode::BypassPermissions, true, &theme).unwrap();
        assert_eq!(
            text_of(&line),
            "  ⏸ plan mode on · ⏵⏵ bypass permissions on (shift+tab to cycle)"
        );
    }

    #[test]
    fn bypass_matches_claude_copy() {
        let theme = tui_core::theme::Theme::dark();
        let line =
            indicator_line(PermissionMode::BypassPermissions, false, &theme).expect("indicator");
        assert_eq!(
            text_of(&line),
            "  \u{23F5}\u{23F5} bypass permissions on (shift+tab to cycle)"
        );
        assert_eq!(
            indicator_height(PermissionMode::BypassPermissions, false, &theme),
            1
        );
    }

    #[test]
    fn accept_edits_auto_labels_and_symbols() {
        let theme = tui_core::theme::Theme::dark();
        assert_eq!(
            text_of(&indicator_line(PermissionMode::AcceptEdits, false, &theme).unwrap()),
            "  \u{23F5}\u{23F5} accept edits on (shift+tab to cycle)"
        );
        assert_eq!(
            text_of(&indicator_line(PermissionMode::Auto, false, &theme).unwrap()),
            "  \u{23F5}\u{23F5} auto mode on (shift+tab to cycle)"
        );
    }
}
