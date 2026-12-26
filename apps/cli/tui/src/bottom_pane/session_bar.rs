//! Fullscreen session details. Inline terminals retain native scrollback.
use super::{footer::FooterMode, permission_mode_indicator, BottomPane};
use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::Style,
    text::{Line, Span},
    widgets::{Paragraph, Widget},
};
use unicode_width::UnicodeWidthStr;

/// Current product session values. An absent effort means the provider
/// doesn't expose one. Never infer an account tier or a model from the name.
#[derive(Default)]
pub struct SessionBar {
    /// Read only a bounded, provider-recognized effort name after dispatch.
    pub request_effort: Option<std::sync::Arc<dyn Fn() -> Option<&'static str> + Send + Sync>>,
    pub title: Option<String>,
    pub window_title: Option<String>,
    pub effort: Option<String>,
}

fn rule(width: u16, title: Option<&str>) -> String {
    let cols = usize::from(width);
    let title = title.unwrap_or_default().trim();
    let size = title.width();
    if size == 0 || size.saturating_add(5) > cols || title.chars().any(char::is_control) {
        return "─".repeat(cols);
    }
    format!("{} {title} ─", "─".repeat(cols - size - 3))
}

impl BottomPane {
    pub(crate) fn configure_session_bar(&mut self, bar: SessionBar) {
        self.session_bar = Some(bar);
    }

    pub(crate) fn has_session_bar(&self) -> bool {
        self.session_bar.is_some() && self.session_screen
    }

    pub(crate) fn set_session_screen(&mut self, enabled: bool) {
        self.session_screen = enabled;
    }

    fn session_footer(&self, running: bool) -> bool {
        self.session_screen
            && self.session_bar.is_some()
            && !running
            && !self.has_active_view()
            && self.composer.is_empty()
            && self.attached_image_labels.is_empty()
            && self.accessibility_announcement.is_none()
            && self.vim.is_none()
            && matches!(self.footer_props().mode, FooterMode::Idle)
            && matches!(
                self.permission_mode,
                permission::PermissionMode::Default
                    | permission::PermissionMode::Auto
                    | permission::PermissionMode::AcceptEdits
                    | permission::PermissionMode::BypassPermissions
            )
    }

    pub(super) fn session_rows(&self, running: bool) -> (u16, u16) {
        if self.session_footer(running) {
            (1, 0)
        } else {
            (
                0,
                permission_mode_indicator::indicator_height(
                    self.permission_mode,
                    self.plan_mode,
                    &self.theme,
                ),
            )
        }
    }

    pub(super) fn paint_session_bar(&self, zones: &[Rect], buf: &mut Buffer) -> bool {
        let Some(bar) = &self.session_bar else {
            return false;
        };
        let composer = zones[4];
        if !self.session_screen
            || self.has_active_view()
            || composer.height < 3
            || composer.width < 3
        {
            return false;
        }
        let dim = Style::default().fg(crate::style_adapter::to_ratatui(self.theme.dim));
        let row = |y| Rect::new(composer.x, y, composer.width, 1);
        Paragraph::new(rule(composer.width, bar.title.as_deref()))
            .style(dim)
            .render(row(composer.y), buf);
        Paragraph::new(rule(composer.width, None))
            .style(dim)
            .render(row(composer.bottom() - 1), buf);
        // Preserve the editor's accent, caret, selection and input contents.
        let gutter = (composer.x, composer.y + 1);
        if buf[gutter].symbol() == "›" {
            buf[gutter].set_symbol("❯");
            buf[(composer.x + 1, composer.y + 1)].set_symbol("\u{a0}");
        }
        if !self.session_footer(self.status.running) {
            return false;
        }
        // The empty editor still has a visible cursor cell after the gutter.
        // Do not paint over an input, a selection or an IME pre-edit.
        let caret = &mut buf[(composer.x + 2, composer.y + 1)];
        if caret.symbol() == " " {
            caret.modifier.insert(ratatui::style::Modifier::REVERSED);
        }
        if zones[0].height > 0 {
            let price = self
                .status
                .cost
                .as_deref()
                .map_or(String::new(), |s| format!("  {s}"));
            let hint = bar
                .request_effort
                .as_ref()
                .and_then(|current| current())
                .or(bar.effort.as_deref())
                .filter(|s| !s.contains(char::is_control))
                .map(|s| format!("● {s} · /effort"))
                .unwrap_or_default();
            let width = usize::from(zones[0].width);
            let gap = width.saturating_sub(price.width() + hint.width() + 2);
            let text = if gap > 0 {
                format!("{price}{}{hint}", " ".repeat(gap))
            } else {
                price
            };
            Paragraph::new(text).style(dim).render(zones[0], buf);
        }
        let mut line = permission_mode_indicator::indicator_line(
            self.permission_mode,
            self.plan_mode,
            &self.theme,
        )
        .unwrap_or_else(|| Line::from(Span::styled("  ⏸ manual mode on · ? for shortcuts", dim)));
        line.spans.push(Span::styled(" · ← for agents", dim));
        Paragraph::new(line).render(zones[8], buf);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fits_titles_by_terminal_columns_and_omits_controls() {
        for title in [
            None,
            Some("名字"),
            Some("A\nB"),
            Some("a very long session"),
        ] {
            for width in 0..24 {
                assert_eq!(rule(width, title).width(), usize::from(width));
            }
        }
        assert_eq!(rule(10, Some("名字")), "─── 名字 ─");
        assert_eq!(rule(9, Some("ab\rdef")), "─────────");
    }
}
