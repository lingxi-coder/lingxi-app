//! Multi-agent presentation model. (M9-01)
//!
//! Pure data held on `AppState`, mutated only by
//! `crate::multiagent::apply::apply_multiagent_event`. Renderers (M9-03+)
//! are pure functions of this state.

use client::protocol::text::ClientTextDto;

/// One background task as surfaced to the TUI. Mirrors the field shape of
/// `lingxi_core::host::task_registry::TaskRecord` (the live task path) so the poller
/// maps one-to-one.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TaskRow {
    /// The registry marks local shell tasks that represent monitors.
    pub is_monitor: bool,
    /// A completed persistent agent can still be stopped while parked.
    pub is_parked: bool,
    /// Result is still unread by its owner.
    pub unread: bool,
    /// Concrete agent model and optional string effort.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Plan approval waits take precedence over the task lifecycle label.
    pub awaiting_plan_approval: bool,
    /// 9-char `[bartmdksfe][0-9a-z]{8}` task id.
    pub task_id: String,
    /// Task type wire string (e.g. `"local_bash"`).
    pub task_type: String,
    /// Status wire string (e.g. `"running"`).
    pub status: String,
    /// Exact task description. Renderers convert to display text at the UI sink.
    pub description: ClientTextDto,
    /// (BASH-ROW-USES-DESCRIPTION-NOT-COMMAND) The shell command, for
    /// `local_bash` tasks only — claude-code's `BackgroundTask.tsx` shows
    /// this (not `description`) for non-monitor local-shell rows. `None`
    /// for every other task type.
    pub command: Option<ClientTextDto>,
    /// `local_fusion` only: the host-owned current progress-stage label.
    /// Values from the registry are sanitized before they reach the TUI.
    pub stage: Option<String>,
    /// Host-owned terminal failure detail, when one was reported. Values from
    /// the registry are sanitized before they reach the TUI.
    pub error: Option<String>,
}

/// Maximum number of display characters retained for a task stage/error line.
/// Task detail is intentionally short because it is rendered into one picker
/// row and may originate outside the TUI process.
pub const MAX_TASK_TEXT_CHARS: usize = 160;

/// Keep ANSI parsing bounded even when a malformed OSC sequence never closes.
const MAX_TASK_TEXT_INPUT_CHARS: usize = MAX_TASK_TEXT_CHARS * 8;

/// Remove terminal control sequences and force task detail onto one bounded
/// display line. This is a presentation boundary, not a substitute for the
/// host-side error sanitization performed before a task is persisted.
#[must_use]
pub fn sanitize_task_text(value: &str) -> String {
    let input = value
        .char_indices()
        .nth(MAX_TASK_TEXT_INPUT_CHARS)
        .map_or(value, |(byte, _)| &value[..byte]);
    let parsed = crate::render::ansi::parse_ansi(input);
    let mut plain = String::new();
    for line in parsed {
        if !plain.is_empty() {
            plain.push(' ');
        }
        plain.push_str(&line.plain_text());
    }
    let cleaned = plain
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let mut output = chars.by_ref().take(MAX_TASK_TEXT_CHARS).collect::<String>();
    if chars.next().is_some() {
        output.pop();
        output.push('\u{2026}');
    }
    output
}

/// One teammate/worker row. Populated from the coordinator surface in M9-06;
/// in M9-01 it is filled only by fixtures/tests (no coordinator dependency).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorkerRow {
    /// Worker agent id (stringified).
    pub agent_id: String,
    /// Display name.
    pub name: String,
    /// Agent-type string (e.g. `"explorer"`).
    pub agent_type: String,
    /// Simplified status label.
    pub status: String,
}

/// Aggregate multi-agent presentation state owned by `AppState`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MultiAgentState {
    /// Background tasks, newest-first as the feed orders them.
    pub tasks: Vec<TaskRow>,
    /// Teammate/worker roster.
    pub workers: Vec<WorkerRow>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_is_empty() {
        let s = MultiAgentState::default();
        assert!(s.tasks.is_empty());
        assert!(s.workers.is_empty());
    }

    #[test]
    fn task_detail_sanitizes_terminal_controls_and_bounds_text() {
        let detail = format!("provider\n\u{1b}[31mfailed\u{1b}[0m\t{}", "x".repeat(256));
        let sanitized = sanitize_task_text(&detail);
        assert!(!sanitized.contains('\u{1b}'));
        assert!(!sanitized.contains('\n'));
        assert!(!sanitized.contains('\t'));
        assert!(sanitized.contains("provider failed"));
        assert!(sanitized.chars().count() <= MAX_TASK_TEXT_CHARS);
    }

    #[test]
    fn task_detail_bounds_an_unterminated_osc_sequence() {
        let detail = format!(
            "\u{1b}]0;{}visible-after-bound",
            "x".repeat(MAX_TASK_TEXT_INPUT_CHARS * 4)
        );
        let sanitized = sanitize_task_text(&detail);
        assert!(sanitized.is_empty());
        assert!(sanitized.chars().count() <= MAX_TASK_TEXT_CHARS);
    }
}
