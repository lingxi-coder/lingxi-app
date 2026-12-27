//! The bottom pane of the chat UI: the composer plus every transient surface
//! layered over it (plan Phase 5).
//!
//! Modeled on codex-rs `tui/src/bottom_pane/mod.rs`: [`BottomPane`] owns the
//! composer (editable prompt input), the command/file completion popup, the
//! vim editing layer, the status hint row (including the armed-Ctrl-C visual
//! hint), the queued-input preview, and a stack of keyboard-owning
//! [`BottomPaneView`]s (permission prompt, model picker, read-only screens)
//! that temporarily take input away from the composer.
//!
//! Input routing is layered — active view first, then the completion popup,
//! then vim, then the composer — while higher-level intent (interrupt/quit
//! policy, turn submission, slash dispatch, model switching) is decided by
//! the owner acting on the returned [`BottomPaneOutcome`]. The pane never
//! cancels a turn or exits the process by itself.

pub mod agents_view;
pub mod ask_user_question_view;
pub mod cd_confirm_view;
pub mod completion_view;
pub mod computer_access_view;
pub mod connect_key_view;
pub mod connect_method_view;
pub mod connect_picker_view;
pub mod dialog_view;
pub mod exit_background_view;
pub mod focus_view;
pub mod footer;
mod session_bar;
pub use session_bar::SessionBar;
pub mod fusion_setup_view;
pub mod held_peer_view;
pub mod input_status;
pub mod model_picker_view;
mod paste_burst;
pub mod pending_input_preview;
mod permission_input_guard;
pub mod permission_mode_indicator;
pub mod permission_view;
pub mod permissions_editor_view;
pub mod plugins_view;
pub mod resume_picker_view;
pub mod rewind_picker_view;
pub mod screen_view;
pub mod tasks_view;
pub mod theme_picker_view;
pub mod view;
pub mod workflows_view;

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use crossterm::cursor::SetCursorStyle;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use permission::computer_access::ComputerAccessExchange;
use ratatui::buffer::Buffer;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Paragraph, Widget, Wrap};
use tool_api::ask_user_question::AskUserQuestionExchange;
use tui_core::orchestrator_bridge::RunningAgentStatus;
use tui_core::permission_bridge::PermissionExchange;
use tui_core::theme::Theme;

use crate::bottom_pane::ask_user_question_view::AskUserQuestionView;
use crate::bottom_pane::completion_view::{
    command_items_merged, emoji_items, exact_emoji, CompletionView, RegistrySlashRow,
};
use crate::bottom_pane::computer_access_view::ComputerAccessView;
use crate::bottom_pane::model_picker_view::ModelPickerView;
use crate::bottom_pane::pending_input_preview::PendingInputPreview;
use crate::bottom_pane::permission_view::PermissionView;
use crate::bottom_pane::view::{AgentsSnapshot, FocusProjection, OwnerViewUpdate};
use crate::composer::{Composer, ComposerView, EditDelta};
use crate::renderable::Renderable;
use crate::session::ModelRow;
use crate::vim::{VimOutcome, VimState};
pub use rewind_picker_view::RewindRow;
pub use view::{
    BottomPaneView, CommandAction, ConnectAction, FusionSetupAction, PermissionAction,
    PluginAction, RewindScope, TaskAction, ViewAction, ViewOutcome,
};

/// Expand only original, generated labels. No label contains another label's
/// opening delimiter, so the longest match at each start wins (including #20
/// over #2). Display U+FFFD occupies one unit, just like a lone surrogate.
fn expand_submission(
    source: &Utf16JsonProjection,
    pending: &[(String, String)],
) -> Utf16JsonProjection {
    let text = source.string_at("").unwrap_or_default();
    let original = source.string_units("").unwrap_or_default();
    let mut expanded = Vec::new();
    let mut byte = 0;
    let mut unit = 0;
    if !pending.is_empty() && text.contains("[Pasted Content ") {
        let labels: std::collections::HashMap<_, _> = pending
            .iter()
            .map(|(label, actual)| (label.as_str(), actual.as_str()))
            .collect();
        // Generated labels are ASCII, bounded by two usize decimal fields.
        let longest = labels.keys().map(|label| label.len()).max().unwrap_or(0);
        for (start, _) in text.match_indices("[Pasted Content ") {
            let tail = &text[start..];
            let Some((label, actual)) = (1..=longest.min(tail.len()))
                .rev()
                .find_map(|n| labels.get_key_value(tail.get(..n)?))
            else {
                continue;
            };
            let end = unit + text[byte..start].encode_utf16().count();
            expanded.extend_from_slice(&original[unit..end]);
            expanded.extend(actual.encode_utf16());
            byte = start + label.len();
            unit = end + label.len();
        }
    }
    let mut units = if byte == 0 {
        original
    } else {
        expanded.extend_from_slice(&original[unit..]);
        expanded
    };
    // Only whitespace is removed. Work from the two ends so the interior
    // never needs re-encoding, even when it contains unpaired surrogates.
    let mut display = String::from_utf16_lossy(&units);
    let end = display.trim_end().len();
    units.truncate(units.len() - display[end..].encode_utf16().count());
    display.truncate(end);
    let start = display.len() - display.trim_start().len();
    units.drain(..display[..start].encode_utf16().count());
    display.drain(..start);
    Utf16JsonProjection::root_string(display, units)
        .expect("trimmed display matches the exact source units")
}

/// How long an idle Ctrl-C stays "armed" before a second press quits.
const CTRL_C_EXIT_WINDOW: Duration = Duration::from_secs(2);
/// The idle `Esc` double-press window that opens `/rewind`.
const ESC_REWIND_WINDOW: Duration = Duration::from_millis(800);

/// The owner-computed task status the pane renders while a turn is running.
/// The pane holds NO turn state itself (`current_turn`/`turn_started_at`/
/// `activity` stay with the owner); this input struct carries the display
/// result plus the running flag the pane needs for Ctrl-C routing.
/// Pastes longer than this many chars collapse to a `[Pasted Content N
/// chars]` placeholder expanded on submit (codex `LARGE_PASTE_CHAR_THRESHOLD`).
const LARGE_PASTE_CHAR_THRESHOLD: usize = 1000;

#[derive(Debug, Clone, Default)]
pub struct BottomPaneStatus {
    /// Whether a turn is in flight (drives the spinner row and routes Ctrl-C
    /// to [`BottomPaneOutcome::Interrupt`] instead of the arm-to-quit chord).
    pub running: bool,
    /// The spinner/status text shown while running (owner-computed from its
    /// turn state: activity label, elapsed seconds, animation frame).
    pub text: String,
    /// Recovery detail, rendered on a separate, wrapped neutral line.
    pub retry_message: Option<String>,
    /// Session-cumulative cost (`$0.0000` — `TurnEvent::CostUpdated`),
    /// appended dim at the end of the status row when known.
    pub cost: Option<String>,
    /// `Some(percent)` while a `/compact` (forced) compaction is running: the
    /// status row shows claude-code's `Compacting conversation…` line plus a
    /// second row with the pill progress bar + `N%` (time-based estimate). The
    /// interrupt/cancel hint and cost are suppressed in this mode. `None` for a
    /// normal turn.
    pub compact_percent: Option<u16>,
    /// The sweep clock, present for every active compaction phase.
    pub compact_sweep_ms: Option<u128>,
}

/// What the owner must do after the pane routed one key or paste. Local
/// editing/navigation is fully consumed inside the pane; these variants carry
/// only the app-level intents the pane is not allowed to decide itself.
/// What a ← on an empty composer resolved to, inside the pane.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LeftArrowOutcome {
    /// Run the gesture (open the agents view).
    Fire,
    /// Consume the press WITHOUT moving the cursor — the press was spent on
    /// the gesture (armed or absorbed).
    Swallow,
    /// Not a gesture; move the cursor as usual.
    PassThrough,
}

#[derive(Debug)]
pub enum BottomPaneOutcome {
    /// The pane consumed the input; nothing for the owner to do.
    Consumed,
    /// The composer submitted this trimmed source text. Display conversion is
    /// deferred to the UI boundary; command routing uses the original units.
    Submitted(Utf16JsonProjection),
    /// Idle `Esc Esc` on an empty prompt: open the `/rewind` picker.
    OpenRewindPicker,
    /// A stacked view asks the owner to submit `String` as a user prompt.
    SubmitPrompt(String),
    /// Shift+Tab cycled the session permission mode to this new mode. The pane
    /// already updated its indicator; the owner pushes the change to the live
    /// engine (`OrchestratorHandle::set_permission_mode`).
    CyclePermissionMode(permission::PermissionMode),
    /// The user picked a model — the exact `(request_model, profile)` args
    /// `OrchestratorHandle::switch_model` accepts.
    SwitchModel {
        /// The wire model id to switch to.
        request_model: String,
        /// The provider profile the model routes through, when qualified.
        profile: Option<String>,
    },
    /// ← was pressed on an EMPTY composer and the gesture fired: open the
    /// background-agents view, the same one `/tasks` opens. Routed as an
    /// outcome rather than handled in the pane because the row snapshot comes
    /// from the task registry, which only the owner holds.
    OpenAgentsView,
    /// An attached background TUI released its controller lease and should
    /// return to the agents view. This never stops the worker/session.
    Detach,
    /// A view asks the owner to run a command effect on its behalf.
    RunCommand(CommandAction),
    /// A view asks the owner to run a `/connect` effect on its behalf. The whole `/connect` view stack has already been
    /// cleared by [`ViewStack::apply`] by the time this surfaces (see
    /// [`ViewOutcome::RunConnectAction`]).
    RunConnectAction(ConnectAction),
    /// A view asks the owner to run a `/permissions` effect (persist an
    /// added/removed rule) on its behalf. The editor stays OPEN
    /// so the user can make several edits before closing.
    RunPermissionAction(PermissionAction),
    /// A view asks the owner to run a `/tasks` stop effect. The picker stays
    /// OPEN (like `RunPermissionAction`); the kill result is reported into the
    /// transcript.
    RunTaskAction(TaskAction),
    /// A view asks the owner to run a `/plugin` effect (toggle the on-disk
    /// `enabledPlugins` allowlist). The manager stays OPEN, for further edits.
    RunPluginAction(PluginAction),
    /// The `/fusion setup` wizard finished: persist the chosen model roles.
    /// The wizard has already been dismissed by [`ViewStack::apply`].
    RunFusionSetupAction(FusionSetupAction),
    /// The `/rewind` picker resolved: unwind + re-mount (code rewound and/or
    /// conversation truncated). Surfaced up through `ChatOutcome::Rewind` →
    /// `AppExit::Rewind`; the picker stack is cleared by `ViewStack::apply`.
    Rewind {
        /// The target user-message uuid.
        message: uuid::Uuid,
        /// Which parts to restore.
        scope: crate::bottom_pane::view::RewindScope,
    },
    /// The `/rewind` picker asked to SUMMARIZE one side of the conversation at
    /// `message`. Unlike [`Self::Rewind`] the owner must NOT unwind the app
    /// loop: the summarizer runs over the conversation as it stands.
    Summarize {
        /// The split point.
        message: uuid::Uuid,
        /// Which side is summarized.
        direction: lingxi_core::host::SummarizeDirection,
        /// The user's "add context (optional)" text, trimmed; `None` when empty.
        context: Option<String>,
    },
    /// The `/cd` confirm view was accepted: the owner must move the session's
    /// working directory to this (absolute, validated) path off-loop — surfaced
    /// up through `ChatOutcome::PermissionAction(PermissionAction::ChangeDirectory)`
    /// so it reuses the existing permission-effect channel (no new app
    /// callback). The confirm view has already been popped by
    /// [`ViewStack::apply`]'s accepting catch-all.
    ChangeDirectory(std::path::PathBuf),
    /// The `/resume` picker resolved to this session uuid: the owner must
    /// UNWIND its loop and re-mount that session in-process (writer retargeted)
    /// — surfaced up through `ChatOutcome::SwitchSession` → `AppExit`. The
    /// whole picker view stack has already been cleared by [`ViewStack::apply`]
    /// by the time this surfaces.
    SwitchSession(crate::resume::ResumeSelection),
    /// The agents view selected a session. Unlike `/resume`, the CLI must
    /// resolve live ownership and attach/restart safely before deciding whether
    /// a transcript remount is allowed.
    OpenAgentSession(crate::bottom_pane::view::AgentSessionTarget),
    /// Ctrl-O: the owner should toggle transcript verbose mode (and reflect
    /// the new state back via [`BottomPane::set_verbose`]).
    ToggleVerbose,
    /// A held peer-message was delivered: start a skip-append rewake turn
    /// so the released body is injected (`run_async_hook_rewake`).
    RewakePeer,
    /// Ctrl-C or Esc while a task is running: the owner should cancel the
    /// turn (the interrupt-before-quit half of the layered routing policy —
    /// acceptance criterion 14).
    Interrupt,
    /// The user asked to quit (idle Esc with no local surface to consume it,
    /// or a second idle Ctrl-C inside the arm window). The owner's quit
    /// policy applies.
    Quit,
    /// A pasted path to an existing image file: the owner should record it as
    /// an image message (the composer text is untouched).
    PastedImage(String),
}

/// The interactive footer of the chat UI: composer + completion + vim +
/// status hints + queued-input preview + the transient view stack.
pub struct BottomPane {
    session_bar: Option<SessionBar>,
    session_screen: bool,
    /// Shared with the owner's directory commands so completions and image
    /// pastes follow a session-local `/cd` without changing process cwd.
    pub(crate) cwd_provider: Option<std::sync::Arc<dyn Fn() -> std::path::PathBuf + Send + Sync>>,
    /// The multi-line input buffer. Retained even while a view is displayed
    /// so input state survives the view closing.
    composer: Composer,
    /// Command/file completion popup shown while a `/command` or `@file`
    /// token is being typed. NOT a stacked view — it coexists with the
    /// composer (typing keeps filtering).
    completion: Option<CompletionView>,
    /// Whether `:shortcode` emoji suggestions are enabled. Claude Code enables
    /// these by default; `settings.emojiCompletionEnabled=false` disables only
    /// this completion source without affecting `/command` or `@file`.
    emoji_completion_enabled: bool,
    /// The session's active permission mode, shown as the indicator line below
    /// the composer (claude-code `⏵⏵ accept edits on (shift+tab to cycle)`) and
    /// cycled by Shift+Tab. Seeded from the boot mode via
    /// [`Self::set_permission_mode`]; `Default` renders no indicator row.
    permission_mode: permission::PermissionMode,
    plan_mode: bool,
    /// Whether `BypassPermissions` is an available cycle target (the session was
    /// launched with `--dangerously-skip-permissions` /
    /// `--allow-dangerously-skip-permissions`). Gates the Shift+Tab cycle into
    /// bypass, mirroring claude-code `isBypassPermissionsModeAvailable`.
    bypass_available: bool,
    /// `I1(e)` — whether `auto` is an available Shift+Tab cycle target.
    auto_available: bool,
    /// Vim editing state when `/vim` is enabled (`None` → plain editor).
    vim: Option<VimState>,
    /// Whether a custom status line owns rendering the vim mode label.
    hide_vim_mode_indicator: bool,
    /// Vim insert-mode two-key remaps, e.g. `{ "jj": "Escape" }`.
    vim_insert_mode_remaps: BTreeMap<String, String>,
    /// First char of a possible insert-mode remap sequence. The char is held
    /// until the next key decides whether it becomes text or maps to Escape.
    vim_insert_remap_pending: Option<char>,
    /// First unconfirmed idle Ctrl-C, for claude-code's press-twice-to-exit.
    /// Pane-local: it drives the "Press Ctrl-C again to exit" status hint; a
    /// second press within [`CTRL_C_EXIT_WINDOW`] surfaces
    /// [`BottomPaneOutcome::Quit`].
    ctrl_c_at: Option<Instant>,
    /// Composer release stamp for the permission dialog's 600ms input guard.
    last_submission_at: std::cell::Cell<Option<Instant>>,
    submission_needs_frame: std::cell::Cell<bool>,
    /// First idle `Esc` on an empty prompt; the second within
    /// [`ESC_REWIND_WINDOW`] opens `/rewind`.
    esc_rewind_at: Option<Instant>,
    /// ←-on-empty gesture timestamps (`tui_core::left_arrow_gesture`). Pane-
    /// local like `ctrl_c_at`: it drives the "Press ← again to open agents"
    /// footer hint and decides whether the next ← moves the cursor or opens
    /// the agents view.
    left_arrow: tui_core::left_arrow_gesture::LeftArrowState,
    /// The `leftArrowOpensAgents` setting (claude 2.1.220
    /// `kCt = Rt().leftArrowOpensAgents !== false`, default ON). `false`
    /// removes the gesture entirely — `kGt` installs no handler, so ← on an
    /// empty composer is an ordinary cursor move and never arms, hints, or
    /// opens the agents view. The composition root ANDs in the agent-view
    /// enablement gate (`C2t`'s `fleetEnabled: $H()` — a disabled agent view
    /// yields `{ok:false, reason:"fleet-disabled"}`, failing `Zan`).
    left_arrow_opens_agents: bool,
    /// When the gesture armed, so the hint can expire on its own after
    /// `FEEDBACK_TIMEOUT_MS` even if the user never presses anything else.
    left_arrow_hint_at: Option<Instant>,
    /// Monotonic origin for the gesture's millisecond stamps.
    left_arrow_epoch: Instant,
    /// True only while this editor is the controller attached to a live
    /// background PTY session. Its ← gesture detaches instead of stacking an
    /// agents picker over the attached conversation.
    attached_background_session: bool,
    /// Monotonic stamp of the current attach epoch. Gesture timestamps older
    /// than this cannot confirm a detach after reattach.
    attach_stamp_ms: u64,
    /// Non-bracketed paste-burst detector (codex `paste_burst.rs`): rapid
    /// plain-char streams are buffered and flushed as ONE paste through
    /// [`Self::apply_paste_text`] (large-paste placeholder + image-path
    /// detection), with Enter treated as a pasted newline mid-burst.
    paste_burst: paste_burst::PasteBurst,
    /// Escape hatch for terminals/embedders where the burst heuristic is
    /// unwanted — and for tests, whose synthetic machine-speed keystrokes are
    /// indistinguishable from a paste (codex `disable_paste_burst`).
    disable_paste_burst: bool,
    /// An image path detected by a KEY-path burst flush (which cannot bubble
    /// an outcome): parked here and delivered by the next
    /// [`Self::flush_paste_burst_if_due`] tick so the image is never lost.
    deferred_pasted_image: Option<String>,
    /// Large pastes replaced by a `[Pasted Content N chars]` placeholder in
    /// the composer: `(placeholder, full_text)` pairs expanded on submit.
    /// A placeholder the user deleted simply drops its paste (codex
    /// `pending_pastes`).
    pending_pastes: Vec<(String, String)>,
    /// Transient keyboard-owning views stacked over the composer.
    view_stack: ViewStack,
    /// Owner-fed task status (spinner text + running flag).
    status: BottomPaneStatus,
    /// Most recent Mod toast, held only until its timeout expires.
    mod_toast: Option<(client::protocol::text::ClientTextDto, Instant, bool)>,
    /// Insertion-ordered pinned lines, one per plugin.
    mod_statuses: Vec<(String, client::protocol::text::ClientTextDto)>,
    /// Current terminal `AbovePrompt` Mod tree, flattened to its measured row budget.
    mod_render_lines: Vec<String>,
    /// Mirror of the transcript's verbose mode, for the status hint text.
    verbose: bool,
    /// Preview of queued inputs (empty seam until a queue source exists).
    pending_input_preview: PendingInputPreview,
    /// Model-managed working plan rendered directly above the composer.
    planned_tasks: Vec<input_status::PlanTask>,
    /// Hooks currently executing, keyed by a per-run identity. They render
    /// above the composer and are never committed to transcript history.
    running_hooks: BTreeMap<String, String>,
    /// Foreground + background agents currently running, rendered directly
    /// below the composer.
    running_agents: Vec<RunningAgentStatus>,
    /// Full terminal height supplied by the app before sizing/rendering. Claude
    /// uses it to hide or cap the inline task list on short terminals.
    terminal_rows: Option<u16>,
    /// Owner-fed context-pressure banner (`TurnEvent::ContextPressure` — the
    /// claude-code `<TokenWarning>` line). Rendered as its own row between the
    /// status row and the composer; `None` renders nothing.
    context_pressure: Option<lingxi_core::host::ContextPressureBanner>,
    /// Theme for status-row styling.
    theme: Theme,
    /// Session accent color (`/color`): tints the composer's `›` gutter
    /// prompt when set. `None` → the theme default (no tint).
    accent: Option<tui_core::render::StyleColor>,
    attached_image_labels: Vec<String>,
    /// Snapshot of the registry-backed slash commands (user commands, skills,
    /// plugin/bundled commands) merged into the completion popup alongside the
    /// static builtins. Empty until the command registry is wired
    /// ([`ChatWidget::set_command_registry`]); refreshed on `/reload-skills`.
    /// Held here (not read from the async registry per-keystroke) so
    /// [`Self::sync_completion`] stays a cheap synchronous render-thread call.
    ///
    /// [`ChatWidget::set_command_registry`]: crate::chat_widget::ChatWidget::set_command_registry
    registry_commands: Vec<RegistrySlashRow>,
    command_model: Option<String>,
    /// Persistent prompt-history store (`~/.lingxi/history.jsonl`, cc 2.1.218
    /// locked/deduped writes). `None` (tests, headless) keeps recall
    /// session-local. Seeded + set via [`Self::set_prompt_history_store`];
    /// every submission enqueues its raw (placeholder-form) text and flushes
    /// on a background thread — the store's `Drop` is the exit flush.
    history_store: Option<std::sync::Arc<session::prompt_history::PromptHistoryStore>>,
    /// Whether incremental accessibility announcements are enabled for this
    /// mounted editor.
    screen_reader_enabled: bool,
    /// The exact current edit announcement rendered in the footer. Cleared at
    /// the start of the next key so stale text is never re-announced.
    accessibility_announcement: Option<String>,
}

impl BottomPane {
    /// An idle pane with an empty composer.
    #[must_use]
    pub fn new(theme: Theme) -> Self {
        Self {
            session_bar: None,
            session_screen: false,
            cwd_provider: None,
            history_store: None,
            composer: Composer::default(),
            completion: None,
            emoji_completion_enabled: true,
            permission_mode: permission::PermissionMode::Default,
            plan_mode: false,
            bypass_available: false,
            auto_available: false,
            vim: None,
            hide_vim_mode_indicator: false,
            vim_insert_mode_remaps: BTreeMap::new(),
            vim_insert_remap_pending: None,
            ctrl_c_at: None,
            last_submission_at: std::cell::Cell::new(None),
            submission_needs_frame: std::cell::Cell::new(false),
            esc_rewind_at: None,
            left_arrow: tui_core::left_arrow_gesture::LeftArrowState::default(),
            left_arrow_opens_agents: true,
            left_arrow_hint_at: None,
            left_arrow_epoch: Instant::now(),
            attached_background_session: false,
            attach_stamp_ms: 0,
            paste_burst: paste_burst::PasteBurst::default(),
            // Unit tests default the heuristic OFF: synthetic keystrokes
            // arrive at machine speed, which IS the burst signature. Burst
            // tests opt back in with `set_disable_paste_burst(false)`.
            disable_paste_burst: cfg!(test),
            deferred_pasted_image: None,
            pending_pastes: Vec::new(),
            view_stack: ViewStack::new(),
            status: BottomPaneStatus::default(),
            mod_toast: None,
            mod_statuses: Vec::new(),
            mod_render_lines: Vec::new(),
            verbose: false,
            pending_input_preview: PendingInputPreview::new(),
            planned_tasks: Vec::new(),
            running_hooks: BTreeMap::new(),
            running_agents: Vec::new(),
            terminal_rows: None,
            context_pressure: None,
            theme,
            accent: None,
            attached_image_labels: Vec::new(),
            registry_commands: Vec::new(),
            command_model: None,
            screen_reader_enabled: crate::screen_reader::is_enabled(),
            accessibility_announcement: None,
        }
    }

    /// Override the process-derived screen-reader gate (tests/embedders).
    pub fn set_screen_reader_enabled(&mut self, enabled: bool) {
        self.screen_reader_enabled = enabled;
        if !enabled {
            self.accessibility_announcement = None;
        }
    }

    /// Current per-edit announcement, when accessibility mode is active.
    #[must_use]
    pub fn accessibility_announcement(&self) -> Option<&str> {
        self.accessibility_announcement.as_deref()
    }

    fn record_edit_delta(&mut self, delta: &EditDelta) {
        if self.screen_reader_enabled {
            self.accessibility_announcement = crate::screen_reader::input_announcement(delta);
        }
    }

    /// Replace the registry-backed slash-command snapshot merged into the
    /// completion popup (user commands, skills, plugin/bundled commands). Called
    /// when the command registry is wired and after `/reload-skills`.
    pub fn set_registry_commands(&mut self, rows: Vec<RegistrySlashRow>) {
        self.registry_commands = rows;
        self.refresh_command_menu();
    }

    pub(crate) fn set_command_model(&mut self, model: Option<&ModelRow>) {
        self.command_model = model.map(|model| model.display.clone());
        if !self.registry_commands.is_empty() {
            self.refresh_command_menu();
        }
    }

    fn refresh_command_menu(&mut self) {
        // Keep the active provider's display label in sync without mutating
        // the searchable description or overriding a Mod's replacement.
        if let Some(row) = self.registry_commands.iter_mut().find(|row| {
            row.replaces_builtin
                && row
                    .name
                    .code_units
                    .iter()
                    .copied()
                    .eq("/model".encode_utf16())
                && row
                    .description
                    .code_units
                    .iter()
                    .copied()
                    .eq(crate::command::MODEL_DESCRIPTION.encode_utf16())
        }) {
            row.menu_description = self
                .command_model
                .as_ref()
                .map(|label| format!("Switch model (currently {label})").into());
        }
        self.view_stack
            .apply_owner_update(OwnerViewUpdate::Commands(self.registry_commands.clone()));
        self.sync_completion();
    }

    pub(crate) fn registry_commands(&self) -> &[RegistrySlashRow] {
        &self.registry_commands
    }

    /// Native typeahead uses `argumentHint` for an exact `/command `, then
    /// shows the remaining declared argument names after each completed arg.
    fn command_argument_hint(&self) -> Option<String> {
        if self.composer.cursor_row_col() == (0, 0) {
            return None;
        }
        let source = self.composer.source_units();
        let separator = source.iter().position(|unit| *unit == b' ' as u16)?;
        if source.last().copied() != Some(b' ' as u16) {
            return None;
        }
        let name_units = &source[..separator];
        if name_units.len() < 2
            || name_units.first().copied() != Some(b'/' as u16)
            || !name_units[1..].iter().all(|unit| {
                matches!(*unit, 0x30..=0x39 | 0x41..=0x5a | 0x61..=0x7a)
                    || matches!(*unit, 0x2e | 0x3a | 0x5f | 0x2d)
            })
        {
            return None;
        }
        let args = String::from_utf16_lossy(&source[separator + 1..]);
        let decoded_name = String::from_utf16(name_units).ok();

        // Native getCommand resolves canonical names across the whole catalog
        // before considering aliases. A built-in canonical name therefore
        // cannot be shadowed by an earlier registry alias.
        let exact_row = self
            .registry_commands
            .iter()
            .find(|row| row.name.code_units == name_units);
        let exact_builtin = decoded_name.as_deref().and_then(|name| {
            crate::command::BUILTIN
                .iter()
                .find(|command| command.name == name)
        });
        let alias_row = self.registry_commands.iter().find(|row| {
            row.aliases
                .iter()
                .any(|alias| alias.code_units == name_units)
        });
        let row = exact_row.or(if exact_builtin.is_none() {
            alias_row
        } else {
            None
        });
        if let Some(row) = row {
            if args.is_empty() {
                if let Some(hint) = row
                    .argument_hint
                    .as_ref()
                    .map(client::protocol::text::ClientTextDto::display)
                    .filter(|hint| !hint.is_empty())
                {
                    // Interactive 2.1.358 typeahead shows the positional
                    // arguments. /help and the SDK retain every review flag.
                    // Preserve overrides, including a local /code-review.
                    if row.builtin
                        && row.name.code_units.iter().copied().eq("/code-review".encode_utf16())
                        && hint == "[low|medium|high|xhigh|max] [--fix] [--comment] [<pr#>|<branch>|<path>] [--include-nits] [--include-pre-existing] [--stack] [--max-findings <n>|all]"
                    {
                        return Some("[low|medium|high|xhigh|max] [<pr#>|<branch>|<path>]".into());
                    }
                    return Some(hint);
                }
            }
            if row.argument_names.is_empty() {
                return None;
            }
            let count = tui_core::slash_command_argument_count(args)? as usize;
            let remaining = &row.argument_names[count.min(row.argument_names.len())..];
            return (!remaining.is_empty()).then(|| {
                remaining
                    .iter()
                    .map(client::protocol::text::ClientTextDto::display)
                    .map(|name| format!("[{name}]"))
                    .collect::<Vec<_>>()
                    .join(" ")
            });
        }
        if !args.is_empty() {
            return None;
        }
        let name = decoded_name?;
        exact_builtin
            .or_else(|| {
                crate::command::BUILTIN
                    .iter()
                    .find(|command| command.aliases.contains(&name.as_str()))
            })
            .map(|command| command.hint)
            .filter(|hint| !hint.is_empty())
            .map(str::to_owned)
    }

    /// Enable/disable emoji shortcode completion for this mounted session.
    pub fn set_emoji_completion_enabled(&mut self, enabled: bool) {
        self.emoji_completion_enabled = enabled;
        self.sync_completion();
    }

    /// Set the active permission mode shown by the below-composer indicator.
    /// Seeded from the boot mode and refreshed when the engine reports a mode
    /// change. Planning remains visible across permission changes.
    pub fn set_permission_mode(&mut self, mode: permission::PermissionMode) {
        self.permission_mode = mode;
    }

    pub(crate) fn set_plan_mode(&mut self, active: bool) {
        self.plan_mode = active;
    }

    /// The active permission mode (for the owner to read when reporting a cycle).
    #[must_use]
    pub fn permission_mode(&self) -> permission::PermissionMode {
        self.permission_mode
    }

    /// Mark `Auto` as an available Shift+Tab cycle target (claude-code `I1(e)`).
    pub fn set_auto_available(&mut self, available: bool) {
        self.auto_available = available;
    }

    /// Mark `BypassPermissions` as an available Shift+Tab cycle target (the
    /// session was launched with the skip-permissions flag).
    pub fn set_bypass_available(&mut self, available: bool) {
        self.bypass_available = available;
    }

    /// Whether the completion popup owns the next key press. Esc closes the
    /// popup there, so it must not read as a session-level abort.
    #[must_use]
    pub fn completion_is_open(&self) -> bool {
        self.completion.is_some()
    }

    /// Whether the exact command name (without `/`) resolves to a
    /// registry-backed command — by name or alias. Used by
    /// [`ChatWidget::handle_slash`] to route a BUILTIN-miss to the async
    /// dispatcher instead of submitting the text as a literal prompt.
    ///
    /// [`ChatWidget::handle_slash`]: crate::chat_widget::ChatWidget::handle_slash
    #[must_use]
    pub fn is_registry_command(&self, name: &Utf16JsonProjection) -> bool {
        let mut name_units = vec![b'/' as u16];
        name_units.extend(name.string_units("").unwrap_or_default());
        self.registry_commands.iter().any(|r| {
            r.name.code_units == name_units
                || r.aliases.iter().any(|alias| alias.code_units == name_units)
        })
    }

    /// Route one key press. Layered: the active view owns the keyboard until
    /// it resolves, then the completion popup, then vim, then the composer.
    pub fn handle_key(&mut self, key: KeyEvent) -> BottomPaneOutcome {
        self.accessibility_announcement = None;
        if !(key.code == KeyCode::Esc && key.modifiers.is_empty()) {
            self.esc_rewind_at = None;
        }
        if let Some(outcome) = self.view_stack.route_key(key) {
            return Self::map_view_outcome(outcome);
        }
        if self.completion.is_some() {
            // A key that belongs to an in-flight paste burst is PASTED
            // CONTENT, not popup navigation: mid-burst (and for Enter, the
            // suppress window right after one) it must reach the composer's
            // burst layer instead of committing a completion into the middle
            // of the paste (review #2).
            let plain = !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
            let burst_owns_key = !self.disable_paste_burst
                && (self.paste_burst.is_active()
                    || ((plain && key.code == KeyCode::Enter
                        || (key.code == KeyCode::Char('j')
                            && key.modifiers == KeyModifiers::CONTROL))
                        && self
                            .paste_burst
                            .newline_should_insert_instead_of_submit(Instant::now())));
            if !burst_owns_key {
                if let Some(outcome) = self.on_completion_key(key) {
                    return outcome;
                }
            }
        }
        // After views and completion have handled the key, cycle only permissions.
        if key.code == KeyCode::BackTab && self.completion.is_none() {
            let next = permission::next_permission_mode(
                self.permission_mode,
                self.bypass_available,
                self.auto_available,
            );
            self.permission_mode = next;
            return BottomPaneOutcome::CyclePermissionMode(next);
        }
        // ←-gesture bookkeeping wraps BOTH editors (vim and plain), because
        // the vim layer consumes its keys before `on_composer_key`: any key
        // that is not another ← disarms the gesture and takes its hint down
        // (the user moved on, so a later ← must start the confirmation over),
        // and an edit that empties the composer — including a Normal-mode
        // `x`/`dd` — stamps the guard that makes the very next ← ambiguous.
        if !matches!(key.code, KeyCode::Left) {
            self.left_arrow.disarm();
            self.left_arrow_hint_at = None;
        }
        let had_text = !self.composer.is_empty();
        let outcome = self.on_editor_key(key);
        if matches!(outcome, BottomPaneOutcome::Submitted(_)) {
            self.last_submission_at.set(Some(Instant::now()));
            self.submission_needs_frame.set(true);
        }
        if had_text && self.composer.is_empty() {
            let now_ms = self.left_arrow_epoch.elapsed().as_millis() as u64 + 1;
            self.left_arrow.note_edited_to_empty(now_ms);
        }
        outcome
    }

    /// The editing layers under the ←-gesture bookkeeping: the vim layer
    /// (when enabled) first, then the plain composer path.
    fn on_editor_key(&mut self, key: KeyEvent) -> BottomPaneOutcome {
        // When vim is enabled, the vim layer sees the key first. It fully
        // handles Normal-mode motions/edits; Insert-mode typing + all Ctrl
        // chords fall through to the normal composer handling below.
        if self.vim.is_some() {
            if let Some(outcome) = self.on_vim_insert_remap_key(key) {
                self.sync_completion();
                return outcome;
            }
            // Normal-mode ← on an EMPTY composer is the agents-view gesture,
            // exactly like the plain editor — claude routes BOTH editors'
            // onLeft through the same `kGt` handler. It must bypass the vim
            // motion layer (which would swallow it as an `h`-equivalent), so
            // it falls through to `on_composer_key` below, whose ← branch
            // owns the gesture and still degrades to an ordinary cursor move
            // on `PassThrough`. Everything else keeps vim-first routing.
            let normal_left_on_empty = matches!(key.code, KeyCode::Left)
                && key.modifiers.is_empty()
                && self.composer.is_empty()
                && self
                    .vim
                    .as_ref()
                    .is_some_and(|v| v.mode == crate::vim::VimMode::Normal);
            if !normal_left_on_empty {
                let before = self.screen_reader_enabled.then(|| self.composer.text());
                let vim_outcome = {
                    let vim = self.vim.as_mut().expect("vim is Some");
                    crate::vim::handle_key(vim, &mut self.composer, key)
                };
                match vim_outcome {
                    VimOutcome::Consumed => {
                        if let Some(before) = before {
                            let delta = EditDelta::between(&before, &self.composer.text());
                            self.record_edit_delta(&delta);
                        }
                        self.sync_completion();
                        return BottomPaneOutcome::Consumed;
                    }
                    VimOutcome::Submit => {
                        let outcome = self
                            .take_submission_state()
                            .map_or(BottomPaneOutcome::Consumed, BottomPaneOutcome::Submitted);
                        self.sync_completion();
                        return outcome;
                    }
                    VimOutcome::Passthrough => {}
                }
            }
        }
        let outcome = self.on_composer_key(key);
        self.sync_completion();
        outcome
    }

    /// Route a bracketed paste. An active view owns the paste stream (modal
    /// views swallow it by default). Otherwise an image file path (existing
    /// `.png`/`.jpg`/…) surfaces as [`BottomPaneOutcome::PastedImage`];
    /// anything else is inserted into the composer at the cursor.
    pub fn handle_paste(&mut self, text: &str) -> BottomPaneOutcome {
        if let Some(outcome) = self.view_stack.route_paste(text) {
            return Self::map_view_outcome(outcome);
        }
        self.flush_pending_vim_insert_remap();
        // A real bracketed paste arrived: no burst heuristic may affect the
        // next Enter (codex `clear_after_explicit_paste`).
        self.paste_burst.clear_after_explicit_paste();
        self.apply_paste_text(text)
    }

    /// The shared paste pipeline (bracketed pastes AND flushed paste bursts):
    /// large pastes collapse to a `[Pasted Content N chars]` placeholder
    /// expanded on submit; an existing image file path surfaces as
    /// [`BottomPaneOutcome::PastedImage`]; anything else is inserted at the
    /// cursor with line endings normalized.
    fn apply_paste_text(&mut self, text: &str) -> BottomPaneOutcome {
        // Normalize line endings so \r\n (Windows clipboard) and stray \r
        // (legacy Mac) don't become phantom chars that misalign the cursor.
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        let char_count = normalized.chars().count();
        if char_count > LARGE_PASTE_CHAR_THRESHOLD {
            let placeholder = self.next_large_paste_placeholder(char_count);
            self.composer.insert_str(&placeholder);
            self.pending_pastes.push((placeholder, normalized));
            self.sync_completion();
            return BottomPaneOutcome::Consumed;
        }
        let trimmed = normalized.trim();
        if char_count > 1 && has_image_extension(trimmed) {
            let path = self.input_cwd().join(trimmed);
            if let Some(path) = path.to_str().filter(|_| path.is_file()) {
                return BottomPaneOutcome::PastedImage(path.to_owned());
            }
        }
        self.composer.insert_str(&normalized);
        self.sync_completion();
        BottomPaneOutcome::Consumed
    }

    /// Advance the active modal's time-based state. This is separate from
    /// input routing so an idle questionnaire can auto-continue when its
    /// countdown expires.
    pub fn handle_view_tick(&mut self, now: Instant) -> (BottomPaneOutcome, bool) {
        if self
            .mod_toast
            .as_ref()
            .is_some_and(|(_, until, _)| now >= *until)
        {
            self.mod_toast = None;
        }
        let outcome = self.view_stack.route_tick(now);
        let updated = matches!(outcome, Some(ViewOutcome::Updated));
        (
            outcome.map_or(BottomPaneOutcome::Consumed, Self::map_view_outcome),
            updated,
        )
    }

    /// The next `[Pasted Content N chars]` placeholder: the first paste of a
    /// given size uses the bare label, later same-size pastes get ` #2`,
    /// ` #3`… suffixes computed from the placeholders still pending (codex
    /// `next_large_paste_placeholder`).
    fn next_large_paste_placeholder(&self, char_count: usize) -> String {
        let base = format!("[Pasted Content {char_count} chars]");
        let prefix = format!("{base} #");
        let mut max_suffix = 0usize;
        for (placeholder, _) in &self.pending_pastes {
            if placeholder == &base {
                max_suffix = max_suffix.max(1);
                continue;
            }
            if let Some(suffix) = placeholder.strip_prefix(&prefix) {
                if let Ok(value) = suffix.parse::<usize>() {
                    max_suffix = max_suffix.max(value);
                }
            }
        }
        if max_suffix == 0 {
            base
        } else {
            format!("{base} #{}", max_suffix + 1)
        }
    }

    /// Tick hook: flush a DUE paste burst (owner calls once per UI tick). A
    /// held first char flushes as normal typing; a completed burst routes
    /// through the full paste pipeline — so a burst-pasted image path still
    /// becomes [`BottomPaneOutcome::PastedImage`] and a huge burst still
    /// collapses to a placeholder. `None` when nothing was due.
    pub fn flush_paste_burst_if_due(&mut self) -> Option<BottomPaneOutcome> {
        // An image path parked by a key-path flush is delivered first — even
        // when the heuristic has since been disabled.
        if let Some(path) = self.deferred_pasted_image.take() {
            return Some(BottomPaneOutcome::PastedImage(path));
        }
        if self.disable_paste_burst {
            return None;
        }
        match self.paste_burst.flush_if_due(Instant::now()) {
            paste_burst::FlushResult::Paste(text) => {
                // Same routing as a bracketed paste: an active modal view
                // owns the paste stream (the burst began before it opened);
                // otherwise the shared pipeline applies.
                if let Some(outcome) = self.view_stack.route_paste(&text) {
                    return Some(Self::map_view_outcome(outcome));
                }
                Some(self.apply_paste_text(&text))
            }
            paste_burst::FlushResult::Typed(ch) => {
                self.composer.insert(ch);
                self.sync_completion();
                Some(BottomPaneOutcome::Consumed)
            }
            paste_burst::FlushResult::None => None,
        }
    }

    /// Push a transient view; it becomes the active (keyboard-owning) view.
    pub fn show_view(&mut self, view: Box<dyn BottomPaneView>) {
        self.view_stack.push(view);
    }

    pub fn show_focus(&mut self, projection: FocusProjection) {
        self.view_stack
            .push(Box::new(focus_view::FocusView::new(projection, self.theme)));
    }

    pub fn show_agents(&mut self, snapshot: AgentsSnapshot) {
        self.view_stack
            .push(Box::new(agents_view::AgentsView::new(snapshot, self.theme)));
    }

    pub fn refresh_focus(&mut self, projection: FocusProjection) {
        self.view_stack
            .apply_owner_update(OwnerViewUpdate::Focus(projection));
    }

    pub fn refresh_agents(&mut self, snapshot: AgentsSnapshot) {
        self.view_stack
            .apply_owner_update(OwnerViewUpdate::Agents(snapshot));
    }

    pub(crate) fn invalidate_session_usage(&mut self) {
        self.view_stack
            .apply_owner_update(OwnerViewUpdate::SessionUsageChanged);
    }

    #[must_use]
    pub fn dismiss_active_focus_view(&mut self) -> bool {
        self.view_stack.pop_if_active::<focus_view::FocusView>()
    }

    /// Open a permission prompt for `exchange`: it owns the keyboard until
    /// the user resolves it and delivers the response through the exchange's
    /// one-shot channel exactly once.
    /// Whether a stacked modal view (permission prompt, picker, key entry…)
    /// currently owns the keyboard. Used by the widget to keep global chords
    /// (Ctrl+V image paste) from firing behind a modal.
    #[must_use]
    pub fn has_active_view(&self) -> bool {
        self.view_stack.active().is_some()
    }

    /// Whether the active view requests redraws while the app is otherwise
    /// idle. Dynamic views use this to observe external state without taking
    /// keyboard input (for example a branch switch while `/diff` is open).
    #[must_use]
    pub fn active_view_needs_redraw(&self) -> bool {
        self.view_stack
            .active()
            .is_some_and(|view| view.needs_redraw())
    }

    pub(crate) fn poll_input(
        &self,
        now: Instant,
        normal: Duration,
        mut poll: impl FnMut(Duration) -> std::io::Result<bool>,
    ) -> std::io::Result<bool> {
        let timeout = if self.paste_burst_pending() {
            normal.min(Duration::from_millis(10))
        } else {
            normal
        };
        if let Some((wake, slice)) = self
            .view_stack
            .active()
            .and_then(|view| view.pending_wake(now))
        {
            if poll(Duration::ZERO)? {
                return Ok(true);
            }
            wake.wait(slice.min(timeout));
            return poll(Duration::ZERO);
        }
        poll(timeout)
    }

    /// Toggle the non-bracketed paste-burst heuristic (codex
    /// `set_disable_paste_burst`). Flushes any in-flight burst through the
    /// full paste pipeline when turning it off so buffered input (including
    /// an image path) is never lost.
    pub fn set_disable_paste_burst(&mut self, disabled: bool) {
        if disabled {
            if let Some(pasted) = self.paste_burst.flush_before_modified_input() {
                self.flush_burst_text_now(pasted);
            }
            self.paste_burst.clear_after_explicit_paste();
        }
        self.disable_paste_burst = disabled;
    }

    /// Whether burst state is pending (buffering, non-empty buffer, or a
    /// held first char). The app shortens its input-poll timeout while this
    /// is true so held chars echo within ~10ms instead of a full redraw
    /// interval.
    #[must_use]
    pub fn paste_burst_pending(&self) -> bool {
        !self.disable_paste_burst && self.paste_burst.is_active()
    }

    /// Route flushed burst text through the FULL paste pipeline from a path
    /// that cannot bubble an outcome (key handling, the disable setter): a
    /// detected image path is parked in `deferred_pasted_image` for the next
    /// tick pump instead of being dropped.
    fn flush_burst_text_now(&mut self, text: String) {
        if let BottomPaneOutcome::PastedImage(path) = self.apply_paste_text(&text) {
            self.deferred_pasted_image = Some(path);
        }
    }

    /// Open the permission dialog for `exchange` — unless its asker is
    /// already gone (finding 4).
    ///
    /// Every event that unwinds the tool call behind an ask — the owning
    /// turn's cancellation, a `/fusion` panel's `panel_total_timeout_ms`,
    /// the orchestrator's early-abort bar, the pool runner's deallocation,
    /// session teardown — ends the same way: the future holding the
    /// exchange's receiving half is dropped. `oneshot::Sender::is_closed` is
    /// the one signal that covers all of them (it is the same fact
    /// `AdapterPermissionGate::resolve` reads through `send(..).is_err()`),
    /// and it matters most for a queued ask: a `background_owned` prompt sits
    /// in `ChatWidget::pending_prompts` until the current dialog is
    /// dismissed, so by the time it drains its panel may be long dead.
    ///
    /// Stacking such a dialog is not merely useless: it OWNS the keyboard
    /// ([`Self::handle_key`] routes to the view stack before the composer),
    /// every later ask queues invisibly behind it, and
    /// [`ViewStack::dismiss_turn_prompts`] deliberately preserves a
    /// `background_owned` [`PermissionView`], so Ctrl-C does not clear it
    /// either. Dropping `exchange` here closes the channel, which the gate
    /// already maps to `Deny` — the same resolution a dropped view produces.
    pub fn show_permission(&mut self, exchange: PermissionExchange) {
        if exchange.resp_tx.is_closed() {
            return;
        }
        self.view_stack.push(Box::new(
            PermissionView::new(exchange).with_submission_at(self.last_submission_at.get()),
        ));
    }

    #[cfg(test)]
    pub(crate) fn settle_permission_input_for_test(&self) {
        for view in &self.view_stack.views {
            if let Some(permission) = view.as_any().downcast_ref::<PermissionView>() {
                permission.settle_input_for_test();
            }
        }
    }

    pub(crate) fn note_permission_frame_presented(&self, now: Instant) {
        // Native Vk anchors the release to its first completed frame, even if
        // the permission question arrives in a later frame.
        if self.submission_needs_frame.replace(false) {
            self.last_submission_at.set(Some(now));
            for view in &self.view_stack.views {
                if let Some(permission) = view.as_any().downcast_ref::<PermissionView>() {
                    permission.note_submission_frame_presented(now);
                }
            }
        }
        if let Some(permission) = self
            .view_stack
            .active()
            .and_then(|view| view.as_any().downcast_ref::<PermissionView>())
        {
            permission.note_frame_presented(now);
        }
    }

    /// Open the `/cd` confirm dialog for the (already-resolved, absolute)
    /// `target` directory: it owns the keyboard until the user accepts (→
    /// [`ViewOutcome::ChangeDirectory`]) or cancels. `display` is the path
    /// string shown to the user (normally == `target`'s lossy string).
    pub fn show_cd_confirm(&mut self, target: std::path::PathBuf, display: String) {
        self.view_stack
            .push(Box::new(cd_confirm_view::CdConfirmView::new(
                target, display,
            )));
    }

    /// Open the `AskUserQuestion` selection widget for `exchange`: it owns the
    /// keyboard until the user walks every question and submits, delivering the
    /// answer map (question → chosen label(s)) through the exchange's one-shot
    /// channel exactly once (or dropping it on cancel).
    /// An exchange whose asker has already unwound opens nothing (finding 4,
    /// same rule as [`Self::show_permission`]).
    pub fn show_ask_user_question(&mut self, exchange: AskUserQuestionExchange) {
        if exchange.resp_tx.is_closed() {
            return;
        }
        self.view_stack
            .push(Box::new(AskUserQuestionView::new(exchange)));
    }

    /// Open the `computer` tool's `request_access` approval dialog.
    /// An exchange whose asker has already unwound opens nothing (finding 4,
    /// same rule as [`Self::show_permission`]).
    pub fn show_computer_access(&mut self, exchange: ComputerAccessExchange) {
        if exchange.resp_tx.is_closed() {
            return;
        }
        self.view_stack
            .push(Box::new(ComputerAccessView::new(exchange)));
    }

    /// Open the held-peer-message dialog (2.1.232 inbound hold).
    pub fn show_held_peer(&mut self, held: lingxi_core::host::uds_inbox::HeldPeer) {
        self.view_stack
            .push(Box::new(held_peer_view::HeldPeerView::new(held)));
    }

    /// Open the model picker over `rows` (an empty list renders the picker's
    /// own empty-state message — plan Phase 11 step 5).
    pub fn show_model_picker(&mut self, rows: Vec<ModelRow>) {
        self.view_stack.push(Box::new(ModelPickerView::new(rows)));
    }

    /// Open the `/fusion setup` wizard over `snapshot` (the live model catalog
    /// plus the currently configured roles, resolved by the CLI).
    pub fn show_fusion_setup(&mut self, snapshot: crate::fusion::setup::FusionSetupSnapshot) {
        self.view_stack
            .push(Box::new(fusion_setup_view::FusionSetupView::new(snapshot)));
    }

    /// Open the `/permissions` rule editor over `snapshot` (the current
    /// allow/ask/deny rules across the user/project/local settings files).
    pub fn show_permissions_editor(
        &mut self,
        snapshot: permissions_editor_view::PermissionsSnapshot,
    ) {
        self.view_stack.push(Box::new(
            permissions_editor_view::PermissionsEditorView::new(snapshot),
        ));
    }

    /// Open the `/resume` session picker over `rows` (preloaded at startup),
    /// pre-filtered by `query` when non-empty (the `/resume <term>` argument).
    /// The picker paints with the pane's active `theme`.
    /// Open the `/tasks` background-task picker over `rows` (a live snapshot of
    /// the registry supplied by the host pump). The picker paints with
    /// the pane's active `theme`.
    pub fn show_tasks(&mut self, rows: Vec<tui_core::multiagent::TaskRow>) {
        self.view_stack
            .push(Box::new(tasks_view::TasksView::new(rows, self.theme)));
    }

    /// Mount the task dialog with its live registry source.
    pub fn show_live_tasks(
        &mut self,
        rows: Vec<tui_core::multiagent::TaskRow>,
        registry: std::sync::Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>,
    ) {
        self.view_stack.push(Box::new(
            tasks_view::TasksView::new(rows, self.theme).with_registry(registry),
        ));
    }

    /// Open the `/workflows` picker over its initial workflow rows. Pushed
    /// lifecycle events keep the mounted list/detail live. Oracle
    /// `NH_`: with EXACTLY one run, jump straight into its detail view instead
    /// of the list (the initial read is synchronous, so there is no loading gate).
    pub fn show_workflows(
        &mut self,
        rows: Vec<tui_core::multiagent::WorkflowRow>,
        warning_config: workflows_view::WorkflowWarningConfig,
    ) {
        let warning_registry = workflows_view::WorkflowWarningRegistry::default();
        if rows.len() == 1 {
            self.view_stack
                .push(Box::new(workflows_view::WorkflowDetailView::new(
                    rows[0].clone(),
                    self.theme,
                    warning_config,
                    warning_registry,
                )));
        } else {
            self.view_stack
                .push(Box::new(workflows_view::WorkflowsView::new(
                    rows,
                    self.theme,
                    warning_config,
                    warning_registry,
                )));
        }
    }

    /// Deliver one pushed workflow/task event to every stacked view. The list
    /// remains mounted beneath its detail view, so updating the whole stack
    /// prevents stale data when the user presses Esc back to the list.
    pub fn apply_multiagent_event(&mut self, event: &tui_core::multiagent::MultiAgentEvent) {
        self.view_stack.apply_multiagent_event(event);
    }

    /// Open the `/plugin` manager over `snapshot` (installed plugins + enabled
    /// state, resolved by the CLI).
    pub fn show_plugins(&mut self, snapshot: plugins_view::PluginsSnapshot) {
        self.view_stack
            .push(Box::new(plugins_view::PluginsView::new(snapshot)));
    }

    /// Open the `/rewind` restore-point picker over `rows` (the session's
    /// checkpoint index, preloaded at mount via `set_rewind_rows`).
    pub fn show_rewind_picker(&mut self, rows: Vec<rewind_picker_view::RewindRow>) {
        self.view_stack
            .push(Box::new(rewind_picker_view::RewindPickerView::new(
                rows, self.theme,
            )));
    }

    pub fn show_resume_picker(&mut self, rows: Vec<crate::resume::ResumeRow>, query: &str) {
        let view = if query.is_empty() {
            resume_picker_view::ResumePickerView::new(rows, self.theme)
        } else {
            resume_picker_view::ResumePickerView::with_query(rows, self.theme, query)
        };
        self.view_stack.push(Box::new(view));
    }

    /// Open the `/connect` provider picker over `auth_methods` (per-provider
    /// login method tag) joined with `availability` (which providers already
    /// have a usable credential).
    pub fn show_connect_picker(
        &mut self,
        auth_methods: std::collections::BTreeMap<String, String>,
        availability: std::collections::BTreeMap<String, bool>,
    ) {
        self.view_stack
            .push(Box::new(connect_picker_view::ConnectPickerView::new(
                auth_methods,
                availability,
            )));
    }

    /// Feed the owner-computed task status (spinner text + running flag).
    /// Called before routing/rendering so Ctrl-C routing and the status row
    /// reflect the owner's current turn state.
    pub fn set_task_running(&mut self, status: BottomPaneStatus) {
        self.status = status;
    }

    /// Show a transient Mod notification below the composer.
    pub fn set_mod_toast(&mut self, text: client::protocol::text::ClientTextDto, timeout_ms: u64) {
        self.mod_toast = Some((
            text,
            Instant::now() + Duration::from_millis(timeout_ms),
            false,
        ));
    }

    /// Non-blocking command refusal; never becomes a transcript error.
    pub fn set_command_alert(
        &mut self,
        text: client::protocol::text::ClientTextDto,
        timeout_ms: u64,
    ) {
        self.mod_toast = Some((
            text,
            Instant::now() + Duration::from_millis(timeout_ms),
            true,
        ));
    }

    /// Replace or clear one plugin's pinned status without affecting others.
    pub fn set_mod_status(
        &mut self,
        plugin: String,
        text: Option<client::protocol::text::ClientTextDto>,
    ) {
        if let Some(index) = self
            .mod_statuses
            .iter()
            .position(|(name, _)| name == &plugin)
        {
            if let Some(text) = text {
                self.mod_statuses[index].1 = text;
            } else {
                self.mod_statuses.remove(index);
            }
        } else if let Some(text) = text {
            self.mod_statuses.push((plugin, text));
        }
    }

    /// Replace the current Mod `AbovePrompt` tree's terminal rows.
    pub fn set_mod_render_lines(&mut self, lines: Vec<String>, max_rows: u16) {
        self.mod_render_lines = lines.into_iter().take(usize::from(max_rows)).collect();
    }

    pub fn clear_mod_render_lines(&mut self) {
        self.mod_render_lines.clear();
    }

    /// Remaining rows for the `AbovePrompt` site after the pane's other
    /// current contents are accounted for, bounded by the app's viewport.
    #[must_use]
    pub fn mod_ui_row_budget_for(&self, width: u16, running: bool, height_limit: u16) -> u16 {
        if self.full_frame_view().is_some() {
            return 0;
        }
        let rendered_rows = u16::try_from(self.mod_render_lines.len()).unwrap_or(u16::MAX);
        let baseline = self
            .desired_height_for(width, running)
            .saturating_sub(rendered_rows);
        height_limit.saturating_sub(baseline)
    }

    /// Drop transient and pinned Mod UI when the owning session is cleared.
    pub fn clear_mod_ui(&mut self) {
        self.mod_toast = None;
        self.mod_statuses.clear();
        self.mod_render_lines.clear();
    }

    /// Supply the full terminal row count for Claude-compatible task capping.
    pub fn set_terminal_rows(&mut self, rows: u16) {
        self.terminal_rows = Some(rows);
    }

    /// Mirror the transcript's verbose mode for the status hint text.
    pub fn set_verbose(&mut self, enabled: bool) {
        self.verbose = enabled;
    }

    /// Set or clear the owner-fed context-pressure banner
    /// (`TurnEvent::ContextPressure`); `None` removes the banner row.
    pub fn set_context_pressure(
        &mut self,
        banner: Option<lingxi_core::host::ContextPressureBanner>,
    ) {
        self.context_pressure = banner;
    }

    /// Replace the model-managed plan shown above the composer. An all-complete
    /// plan is hidden, matching the task stores' terminal clear behavior.
    pub fn set_planned_tasks(&mut self, tasks: Vec<input_status::PlanTask>) {
        self.planned_tasks = if !tasks.is_empty()
            && tasks
                .iter()
                .all(|task| task.state == input_status::PlanTaskState::Completed)
        {
            Vec::new()
        } else {
            tasks
        };
    }

    /// Current model-managed plan, for event reducers and tests.
    #[must_use]
    pub fn planned_tasks(&self) -> &[input_status::PlanTask] {
        &self.planned_tasks
    }

    /// Add or replace one transient hook status row.
    pub fn set_running_hook(&mut self, id: String, status: String) {
        self.running_hooks.insert(id, status);
    }

    /// Remove one completed hook status row.
    pub fn clear_running_hook(&mut self, id: &str) {
        self.running_hooks.remove(id);
    }

    /// Clear all hook progress at a turn boundary or controller reset.
    pub fn clear_running_hooks(&mut self) {
        self.running_hooks.clear();
    }

    /// Current live hook statuses, exposed for reducer tests.
    #[must_use]
    pub fn running_hooks(&self) -> &BTreeMap<String, String> {
        &self.running_hooks
    }

    /// Replace the live agent snapshot shown below the composer.
    pub fn set_running_agents(&mut self, agents: Vec<RunningAgentStatus>) {
        self.running_agents = agents.clone();
        self.view_stack
            .apply_owner_update(OwnerViewUpdate::RunningAgents(agents));
    }

    /// Current live-agent snapshot, for event reducers and tests.
    #[must_use]
    pub fn running_agents(&self) -> &[RunningAgentStatus] {
        &self.running_agents
    }

    /// The context-pressure banner currently shown, if any (tests/owner).
    #[must_use]
    pub fn context_pressure(&self) -> Option<&lingxi_core::host::ContextPressureBanner> {
        self.context_pressure.as_ref()
    }

    /// Swap the render theme (`/theme` picker commit).
    pub fn set_theme(&mut self, theme: Theme) {
        self.theme = theme;
    }

    /// Set or clear the session accent color (`/color`), tinting the
    /// composer's `›` gutter prompt.
    pub fn set_accent(&mut self, accent: Option<tui_core::render::StyleColor>) {
        self.accent = accent;
    }

    pub fn set_attached_image_labels(&mut self, labels: Vec<String>) {
        self.attached_image_labels = labels;
    }

    /// The session accent color, when one is set (`/color`).
    #[must_use]
    pub fn accent(&self) -> Option<tui_core::render::StyleColor> {
        self.accent
    }

    /// Whether the composer is empty (ignoring surrounding whitespace).
    #[must_use]
    pub fn composer_is_empty(&self) -> bool {
        self.composer.is_blank()
    }

    /// Attach the persistent prompt-history store: seed the composer's recall
    /// list from `history.jsonl` (claude-code `THo`: this project's entries,
    /// current session first, cap 100) and keep the handle so submissions
    /// persist. Recall order from the store is candidate-first; the composer
    /// stores oldest-first, hence the reverse.
    pub fn set_prompt_history_store(
        &mut self,
        store: std::sync::Arc<session::prompt_history::PromptHistoryStore>,
    ) {
        let mut seed = store.recall_displays();
        seed.reverse();
        self.composer.seed_history(seed);
        self.history_store = Some(store);
    }

    /// Rebind persistence and recall after the backend committed a new session.
    pub(crate) fn reset_prompt_history_store(
        &mut self,
        store: std::sync::Arc<session::prompt_history::PromptHistoryStore>,
    ) {
        let mut recall = store.recall_displays();
        recall.reverse();
        self.composer.replace_history(recall);
        self.history_store = Some(store);
    }

    /// Take the composer's submission: pushes non-blank text to history,
    /// clears the buffer, and returns the trimmed text. `None` (buffer
    /// untouched) when the composer is blank.
    pub fn take_submission_state(&mut self) -> Option<Utf16JsonProjection> {
        if self.composer.is_blank() {
            return None;
        }
        let source = self.composer.take();
        // Persist the typed prompt (claude-code `cgr` → queue + background
        // flush). The PRE-expansion text is stored — CC's `display` field also
        // carries the paste placeholders, with contents externalised into
        // `pastedContents` (unported). Flush off-thread so the render loop
        // never blocks on the history lockfile.
        if let Some(store) = &self.history_store {
            store.enqueue(source.string_at("").unwrap_or_default());
            let store = store.clone();
            std::thread::spawn(move || {
                let _ = store.flush();
            });
        }
        // Expand large-paste placeholders (codex `expand_pending_pastes`):
        // each placeholder still present becomes its full pasted text; a
        // placeholder the user deleted drops its paste. Longest-first so the
        // bare label never matches inside its own ` #N` variants. The pairs
        // are KEPT after submit — the composer's recall history stores the
        // placeholder text, so a recalled entry must re-expand on resubmit
        // (codex keeps pending_pastes with its history entries).
        Some(expand_submission(&source, &self.pending_pastes))
    }

    /// Toggle vim editing mode; returns whether vim is now enabled.
    pub fn toggle_vim(&mut self) -> bool {
        let now_on = self.vim.is_none();
        self.vim = if now_on { Some(VimState::new()) } else { None };
        self.vim_insert_remap_pending = None;
        now_on
    }

    /// Replace Vim insert-mode two-key remaps. Entries are canonicalized exactly
    /// like claude-code 2.1.208's `GGy` (NFC source, two printable graphemes,
    /// only the `<Esc>` target survives), so non-`<esc>` targets never register
    /// as a prefix.
    pub fn set_vim_insert_mode_remaps(&mut self, remaps: BTreeMap<String, String>) {
        self.vim_insert_mode_remaps =
            tui_core::theme_persist::canonicalize_vim_insert_mode_remaps(remaps);
        self.vim_insert_remap_pending = None;
    }

    /// Whether vim editing mode is enabled.
    #[must_use]
    pub fn vim_enabled(&self) -> bool {
        self.vim.is_some()
    }

    /// The current vim mode label for the statusline payload's `vim.mode`
    /// (`"NORMAL"` / `"INSERT"`, claude-code's mode strings; the binary emits
    /// `u ?? "INSERT"`). `None` when vim bindings are off — the payload then
    /// omits the `vim` key entirely. Visual mode reports `"NORMAL"`
    /// (claude-code's vim layer has no visual mode, so its payload never
    /// carries another value).
    #[must_use]
    pub fn vim_mode_label(&self) -> Option<&'static str> {
        self.vim.as_ref().map(|v| match v.mode {
            crate::vim::VimMode::Insert => "INSERT",
            crate::vim::VimMode::Normal | crate::vim::VimMode::Visual => "NORMAL",
        })
    }

    /// Whether vim bindings are on AND the composer is in INSERT mode, i.e. an
    /// Esc keypress will be consumed locally as a mode switch. A session-abort
    /// gate must exclude that case: leaving INSERT is not a request to cancel
    /// the turn.
    #[must_use]
    pub fn vim_insert_mode(&self) -> bool {
        self.vim
            .as_ref()
            .is_some_and(|vim| vim.mode == crate::vim::VimMode::Insert)
    }

    /// Hide only the built-in vim indicator. Editing mode and the status-line
    /// JSON `vim.mode` field remain active.
    pub fn set_hide_vim_mode_indicator(&mut self, hide: bool) {
        self.hide_vim_mode_indicator = hide;
    }

    /// Apply configured two-key insert-mode remaps before the generic Vim
    /// insert passthrough. Returns `Some` only when this layer consumed the key.
    fn on_vim_insert_remap_key(&mut self, key: KeyEvent) -> Option<BottomPaneOutcome> {
        if self.vim_insert_mode_remaps.is_empty()
            || !self
                .vim
                .as_ref()
                .is_some_and(|vim| vim.mode == crate::vim::VimMode::Insert)
        {
            self.flush_pending_vim_insert_remap();
            return None;
        }
        let plain = !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        let KeyCode::Char(c) = key.code else {
            self.flush_pending_vim_insert_remap();
            return None;
        };
        if !plain {
            self.flush_pending_vim_insert_remap();
            return None;
        }

        if let Some(first) = self.vim_insert_remap_pending.take() {
            let sequence = format!("{first}{c}");
            if self
                .vim_insert_mode_remaps
                .get(&sequence)
                .is_some_and(|target| is_escape_remap_target(target))
            {
                if let Some(vim) = self.vim.as_mut() {
                    vim.mode = crate::vim::VimMode::Normal;
                }
                self.composer.move_left();
                return Some(BottomPaneOutcome::Consumed);
            }

            self.composer.insert(first);
            if self.is_vim_insert_remap_prefix(c) {
                self.vim_insert_remap_pending = Some(c);
            } else {
                self.composer.insert(c);
            }
            return Some(BottomPaneOutcome::Consumed);
        }

        if self.is_vim_insert_remap_prefix(c) {
            self.vim_insert_remap_pending = Some(c);
            return Some(BottomPaneOutcome::Consumed);
        }

        None
    }

    fn is_vim_insert_remap_prefix(&self, c: char) -> bool {
        self.vim_insert_mode_remaps
            .keys()
            .any(|seq| seq.chars().next() == Some(c))
    }

    fn flush_pending_vim_insert_remap(&mut self) {
        if let Some(c) = self.vim_insert_remap_pending.take() {
            self.composer.insert(c);
        }
    }

    /// Read-only access to the composer (rendering/tests; owners must not
    /// mutate composer internals directly).
    #[must_use]
    pub fn composer(&self) -> &Composer {
        &self.composer
    }

    /// Restore an unsubmitted draft captured by a foreground→background
    /// handoff. The cursor is placed at the end, matching ordinary composer
    /// restoration and preserving Unicode scalar boundaries.
    pub fn restore_composer_text(&mut self, text: &str) {
        self.composer.replace_all(text);
    }

    /// Restore exact source units, including isolated UTF-16 units.
    pub fn restore_composer_source_units(&mut self, units: &[u16]) {
        self.composer.replace_all_source_units(units);
    }

    /// The completion popup, when open.
    #[must_use]
    pub fn completion(&self) -> Option<&CompletionView> {
        self.completion.as_ref()
    }

    /// The transient view stack (queries like "is a permission prompt open?").
    #[must_use]
    pub fn view_stack(&self) -> &ViewStack {
        &self.view_stack
    }

    /// Dismiss permission/question/access prompts owned by the current turn.
    pub fn dismiss_turn_prompts(&mut self) {
        self.view_stack.dismiss_turn_prompts();
    }

    /// Drop every stacked one-shot prompt whose asker has already unwound —
    /// see [`ViewStack::drop_abandoned_prompts`]. Called by the chat widget on
    /// every per-event re-entry (key, paste, view tick), which is where a
    /// panel death that happened off-thread first becomes observable.
    pub fn drop_abandoned_prompts(&mut self) {
        self.view_stack.drop_abandoned_prompts();
    }

    /// Apply the `leftArrowOpensAgents` setting (ANDed with the agent-view
    /// enablement gate by the composition root — see the field doc).
    pub fn set_left_arrow_opens_agents(&mut self, enabled: bool) {
        self.left_arrow_opens_agents = enabled;
        if !enabled {
            self.left_arrow.disarm();
            self.left_arrow_hint_at = None;
        }
    }

    /// Apply the live session kind supplied by the attach composition root.
    ///
    /// Entering attached mode starts a fresh monotonic attach epoch and clears
    /// any foreground gesture state. Leaving it clears the detach hint. No
    /// worker/process lifecycle action happens here; this is controller UI
    /// state only.
    pub fn set_attached_background_session(&mut self, attached: bool) {
        self.attached_background_session = attached;
        self.left_arrow = tui_core::left_arrow_gesture::LeftArrowState::default();
        self.left_arrow_hint_at = None;
        self.attach_stamp_ms = if attached {
            self.left_arrow_epoch.elapsed().as_millis() as u64 + 1
        } else {
            0
        };
    }

    /// Whether the composer currently controls an attached background PTY.
    #[must_use]
    pub fn is_attached_background_session(&self) -> bool {
        self.attached_background_session
    }

    /// The live `leftArrowOpensAgents` gate (for the `/config` screen row).
    #[must_use]
    pub fn left_arrow_opens_agents(&self) -> bool {
        self.left_arrow_opens_agents
    }

    #[must_use]
    fn esc_rewind_armed(&self) -> bool {
        self.esc_rewind_at
            .is_some_and(|t| t.elapsed() <= ESC_REWIND_WINDOW)
    }

    /// The armed ←-gesture hint, if one is showing and has not timed out.
    /// The pane's only gesture handler opens the agents view, so the hint is
    /// `kGt`'s open-agents `confirmHint` (the `GLe` arm), not the state
    /// machine's bare `s ?? "Press ← again"` fallback.
    fn left_arrow_hint(&self) -> Option<&'static str> {
        let at = self.left_arrow_hint_at?;
        if at.elapsed().as_millis() as u64 >= tui_core::left_arrow_gesture::FEEDBACK_TIMEOUT_MS {
            return None;
        }
        Some(if self.attached_background_session {
            tui_core::left_arrow_gesture::BACK_TO_AGENTS_CONFIRM_HINT
        } else {
            tui_core::left_arrow_gesture::OPEN_AGENTS_CONFIRM_HINT
        })
    }

    /// Route a ← pressed on an EMPTY composer through the gesture guard.
    ///
    /// `solo_keypress` is false when the press arrived inside a paste burst —
    /// a ← that is part of pasted content is not a deliberate gesture.
    fn on_left_arrow_on_empty(&mut self, solo_keypress: bool) -> LeftArrowOutcome {
        use tui_core::left_arrow_gesture::{
            apply_left_arrow, decide_left_arrow, LeftArrowAction, LeftArrowInputs,
        };
        // Monotonic, not wall-clock: a system time change must not be able to
        // fire or suppress the gesture.
        let now_ms = self.left_arrow_epoch.elapsed().as_millis() as u64 + 1;
        let action = decide_left_arrow(
            &self.left_arrow,
            &LeftArrowInputs {
                now_ms,
                solo_keypress,
                // On by default, matching the oracle's
                // `Ke("tengu_left_arrow_editing_guard", true)`.
                guard_enabled: true,
                // An attached controller uses the attach-confirm arm. The
                // state machine enforces the 150ms minimum dwell and rejects
                // gesture stamps from before this attach epoch.
                in_attach_quiet_window: self.attached_background_session,
                attach_stamp_ms: self.attach_stamp_ms,
            },
        );
        apply_left_arrow(&mut self.left_arrow, action, now_ms);
        match action {
            LeftArrowAction::Fire => {
                self.left_arrow_hint_at = None;
                LeftArrowOutcome::Fire
            }
            LeftArrowAction::Arm | LeftArrowAction::AttachArm => {
                self.left_arrow_hint_at = Some(Instant::now());
                LeftArrowOutcome::Swallow
            }
            LeftArrowAction::Absorb | LeftArrowAction::AttachAbsorb => LeftArrowOutcome::Swallow,
            LeftArrowAction::Reject => LeftArrowOutcome::PassThrough,
        }
    }

    /// Whether an idle Ctrl-C is currently armed (a second press quits).
    #[must_use]
    pub fn ctrl_c_armed(&self) -> bool {
        self.ctrl_c_at
            .is_some_and(|t| t.elapsed() <= CTRL_C_EXIT_WINDOW)
    }

    /// Replace the queued-input preview contents (the future `ChatWidget`
    /// queue seam; empty in the current data path).
    pub fn set_queued_messages(&mut self, messages: Vec<String>) {
        self.pending_input_preview.set_queued_messages(messages);
    }

    /// Map a completed view's outcome to the pane boundary: view-local
    /// resolutions are consumed here; app-level requests pass through.
    fn map_view_outcome(outcome: ViewOutcome) -> BottomPaneOutcome {
        match outcome {
            // `OpenView` is consumed inside the stack and never surfaces here;
            // the other variants carry no app-level effect (a resolved
            // permission has already answered through its one-shot channel).
            ViewOutcome::Pending
            | ViewOutcome::Updated
            | ViewOutcome::Cancelled
            | ViewOutcome::Accepted(_)
            | ViewOutcome::PermissionResponse(_)
            | ViewOutcome::OpenView(_) => BottomPaneOutcome::Consumed,
            ViewOutcome::SubmitPrompt(prompt) => BottomPaneOutcome::SubmitPrompt(prompt),
            ViewOutcome::SwitchModel {
                request_model,
                profile,
            } => BottomPaneOutcome::SwitchModel {
                request_model,
                profile,
            },
            ViewOutcome::RunCommand(action) => BottomPaneOutcome::RunCommand(action),
            ViewOutcome::RunFusionSetupAction(action) => {
                BottomPaneOutcome::RunFusionSetupAction(action)
            }
            ViewOutcome::RunConnectAction(action) => BottomPaneOutcome::RunConnectAction(action),
            ViewOutcome::RunPermissionAction(action) => {
                BottomPaneOutcome::RunPermissionAction(action)
            }
            ViewOutcome::RunTaskAction(action) => BottomPaneOutcome::RunTaskAction(action),
            ViewOutcome::RunPluginAction(action) => BottomPaneOutcome::RunPluginAction(action),
            ViewOutcome::Rewind { message, scope } => BottomPaneOutcome::Rewind { message, scope },
            ViewOutcome::Summarize {
                message,
                direction,
                context,
            } => BottomPaneOutcome::Summarize {
                message,
                direction,
                context,
            },
            ViewOutcome::ChangeDirectory(path) => BottomPaneOutcome::ChangeDirectory(path),
            ViewOutcome::SwitchSession(uuid) => BottomPaneOutcome::SwitchSession(uuid),
            ViewOutcome::OpenAgentSession(target) => BottomPaneOutcome::OpenAgentSession(target),
            ViewOutcome::RewakePeer => BottomPaneOutcome::RewakePeer,
        }
    }

    /// Handle a key while the completion popup is open. Returns
    /// `Some(outcome)` when the popup consumes the key (nav / complete /
    /// dismiss), or `None` to let it fall through to the composer (so typing
    /// keeps filtering).
    fn on_completion_key(&mut self, key: KeyEvent) -> Option<BottomPaneOutcome> {
        let code = key.code;
        match code {
            KeyCode::Up => {
                self.completion.as_mut()?.prev();
                Some(BottomPaneOutcome::Consumed)
            }
            KeyCode::Down => {
                self.completion.as_mut()?.next();
                Some(BottomPaneOutcome::Consumed)
            }
            KeyCode::Tab => {
                let source_insert = self
                    .completion
                    .as_ref()?
                    .selected_source_insert()
                    .code_units
                    .clone();
                let insert = String::from_utf16_lossy(&source_insert);
                // Emoji and `@file` tokens complete in place; a `/command`
                // replaces the whole buffer.
                if let Some((start, _)) = self
                    .emoji_completion_enabled
                    .then(|| self.composer.emoji_fragment())
                    .flatten()
                {
                    self.composer.complete_emoji(start, &insert);
                } else if let Some((at, _)) = self.composer.at_fragment() {
                    self.composer.complete_at(at, &insert);
                } else {
                    // Native HK completes the selected name/alias with one
                    // ASCII space, making argumentHint visible immediately.
                    let mut completed = source_insert;
                    completed.push(b' ' as u16);
                    self.composer.replace_all_source_units(&completed);
                }
                self.sync_completion();
                Some(BottomPaneOutcome::Consumed)
            }
            // Enter on the popup COMMITS the highlighted item and CLOSES the
            // overlay (baseline iocraft: "Enter always commits the highlighted
            // row outright, overlay closes") — but ONLY when the buffer is not
            // already that exact command. Without this, picking `/model` from
            // the list while the buffer still held a partial "/" fell through
            // and submitted the bare "/". When the buffer ALREADY equals the
            // highlighted `/command` (the user typed it in full), Enter falls
            // through to the composer so the command actually RUNS — that's the
            // second-Enter-after-accept path too (the overlay is closed by then).
            KeyCode::Enter => {
                // Modified Enter (Alt/Shift) inserts a newline — let the composer
                // handle it instead of committing the completion.
                if key
                    .modifiers
                    .intersects(KeyModifiers::ALT | KeyModifiers::SHIFT)
                {
                    return None;
                }
                let source_insert = self
                    .completion
                    .as_ref()?
                    .selected_source_insert()
                    .code_units
                    .clone();
                let insert = String::from_utf16_lossy(&source_insert);
                if let Some((start, _)) = self
                    .emoji_completion_enabled
                    .then(|| self.composer.emoji_fragment())
                    .flatten()
                {
                    self.composer.complete_emoji(start, &insert);
                    self.completion = None;
                    Some(BottomPaneOutcome::Consumed)
                } else if let Some((at, _)) = self.composer.at_fragment() {
                    // `@file`: commit the highlighted path in place + close.
                    self.composer.complete_at(at, &insert);
                    self.completion = None;
                    Some(BottomPaneOutcome::Consumed)
                } else {
                    let is_current_command = {
                        let current = self.composer.source_units();
                        let current_resolved = completion_view::resolve_catalog_name_units(
                            &current,
                            &self.registry_commands,
                        );
                        current == source_insert
                            || current_resolved.is_some()
                                && current_resolved
                                    == completion_view::resolve_catalog_name_units(
                                        &source_insert,
                                        &self.registry_commands,
                                    )
                    };
                    if is_current_command {
                        // Buffer already IS the highlighted command — by name or in
                        // full as one of its aliases (`/quit` highlights `/exit
                        // (quit)`) → let Enter run it (claude-code runs the typed
                        // alias rather than rewriting the buffer).
                        None
                    } else {
                        // Partial/different `/command` → commit it + close the popup.
                        let mut completed = source_insert;
                        completed.push(b' ' as u16);
                        self.composer.replace_all_source_units(&completed);
                        self.completion = None;
                        Some(BottomPaneOutcome::Consumed)
                    }
                }
            }
            KeyCode::Esc => {
                self.completion = None;
                Some(BottomPaneOutcome::Consumed)
            }
            _ => None,
        }
    }

    /// Recompute the completion popup from the current composer text: a
    /// `/command` fragment (whole buffer) shows command matches; an `@file`
    /// token or enabled `:emoji` shortcode at the cursor shows token matches;
    /// anything else closes it.
    fn sync_completion(&mut self) {
        // A fully typed shortcode replaces inline as soon as its closing colon
        // arrives; the popup is only needed for partial fragments/navigation.
        if self.emoji_completion_enabled {
            if let Some((start, fragment)) = self.composer.emoji_fragment() {
                if let Some(glyph) = exact_emoji(&fragment) {
                    self.composer.complete_emoji(start, glyph);
                }
            }
        }
        let text = self.composer.text();
        let source = self.composer.source_projection();
        let is_command =
            text.starts_with('/') && !text.contains('\n') && !text.contains(char::is_whitespace);
        if is_command {
            self.completion =
                CompletionView::new(command_items_merged(&source, &self.registry_commands));
            return;
        }
        if self.emoji_completion_enabled {
            if let Some((_, fragment)) = self.composer.emoji_fragment() {
                self.completion = CompletionView::new(emoji_items(&fragment));
                return;
            }
        }
        if let Some((_, fragment)) = self.composer.at_fragment() {
            self.completion = CompletionView::new(crate::files::file_completions_in(
                &self.input_cwd(),
                &fragment,
            ));
            return;
        }
        self.completion = None;
    }

    fn input_cwd(&self) -> std::path::PathBuf {
        self.cwd_provider.as_ref().map_or_else(
            || std::env::current_dir().unwrap_or_else(|_| ".".into()),
            |read| read(),
        )
    }

    /// Composer-level key handling: editing keys are consumed locally; Esc,
    /// Ctrl-C, Ctrl-O, and Enter surface owner-level outcomes.
    /// Feed one plain char into the burst detector; `Some(outcome)` when the
    /// char was captured (buffered or held) instead of inserted.
    fn on_burst_char(&mut self, c: char, now: Instant) -> Option<BottomPaneOutcome> {
        use paste_burst::CharDecision;
        // Non-ASCII (IME) input is never held — holding feels like dropped
        // input — but still participates in burst detection.
        let decision = if c.is_ascii() {
            Some(self.paste_burst.on_plain_char(c, now))
        } else {
            self.paste_burst.on_plain_char_no_hold(now)
        };
        match decision? {
            CharDecision::BufferAppend | CharDecision::BeginBufferFromPending => {
                self.paste_burst.append_char_to_buffer(c, now);
                Some(BottomPaneOutcome::Consumed)
            }
            CharDecision::BeginBuffer { retro_chars } => {
                // Reclassify the fast-typed tail as pasted text: move it
                // from the composer into the burst buffer.
                let tail = self.composer.chars_before_cursor(usize::from(retro_chars));
                if !self.paste_burst.decide_begin_buffer(now, &tail) {
                    return None;
                }
                self.composer
                    .remove_chars_before_cursor(tail.chars().count());
                self.paste_burst.append_char_to_buffer(c, now);
                self.sync_completion();
                Some(BottomPaneOutcome::Consumed)
            }
            CharDecision::RetainFirstChar => Some(BottomPaneOutcome::Consumed),
        }
    }

    /// Key-path due-burst flush: a held first char renders as typing, a
    /// completed burst routes through the full paste pipeline (an image path
    /// is deferred to the next tick pump — this path returns no outcome).
    fn flush_due_burst_inline(&mut self, now: Instant) {
        match self.paste_burst.flush_if_due(now) {
            paste_burst::FlushResult::Paste(text) => self.flush_burst_text_now(text),
            paste_burst::FlushResult::Typed(ch) => {
                self.composer.insert(ch);
                self.sync_completion();
            }
            paste_burst::FlushResult::None => {}
        }
    }

    fn on_composer_key(&mut self, key: KeyEvent) -> BottomPaneOutcome {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let is_ctrl_c = ctrl && matches!(key.code, KeyCode::Char('c'));
        // Any key other than a repeat Ctrl-C disarms the press-twice-to-exit.
        // (The ←-gesture's disarm/edited-to-empty bookkeeping lives one level
        // up in `handle_key`, so it also covers keys the vim layer consumes.)
        if !is_ctrl_c {
            self.ctrl_c_at = None;
        }
        self.on_composer_key_inner(key, ctrl)
    }

    /// The body of [`Self::on_composer_key`].
    fn on_composer_key_inner(&mut self, key: KeyEvent, ctrl: bool) -> BottomPaneOutcome {
        // Paste-burst layer (codex `handle_input_basic` ordering): flush any
        // DUE burst first so buffered text never lags behind this key, then
        // intercept plain chars/Enter; any other key flushes + closes the
        // classification window before normal handling.
        if !self.disable_paste_burst {
            let now = Instant::now();
            self.flush_due_burst_inline(now);
            let plain = !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
            match key.code {
                KeyCode::Char(c) if plain => {
                    if let Some(outcome) = self.on_burst_char(c, now) {
                        return outcome;
                    }
                }
                KeyCode::Enter if plain => {
                    // Mid-burst Enter is a pasted newline, not submit; right
                    // after a burst (suppress window) it still inserts.
                    if self.paste_burst.append_newline_if_active(now) {
                        return BottomPaneOutcome::Consumed;
                    }
                    if self
                        .paste_burst
                        .newline_should_insert_instead_of_submit(now)
                    {
                        let delta = self.composer.insert_newline();
                        self.record_edit_delta(&delta);
                        self.sync_completion();
                        return BottomPaneOutcome::Consumed;
                    }
                }
                KeyCode::Char('j')
                    if key.modifiers == KeyModifiers::CONTROL
                        && self
                            .paste_burst
                            .newline_should_insert_instead_of_submit(now) =>
                {
                    if self.paste_burst.append_newline_if_active(now) {
                        return BottomPaneOutcome::Consumed;
                    }
                    let delta = self.composer.insert_newline();
                    self.record_edit_delta(&delta);
                    self.sync_completion();
                    return BottomPaneOutcome::Consumed;
                }
                _ => {
                    if let Some(pasted) = self.paste_burst.flush_before_modified_input() {
                        self.flush_burst_text_now(pasted);
                    }
                    self.paste_burst.clear_window_after_non_char();
                }
            }
        }
        match key.code {
            // Esc interrupts an in-flight turn (the spinner's "esc to
            // interrupt" hint); idle it quits. Local surfaces (active view,
            // completion, vim Normal-mode switch) consumed Esc earlier, so
            // this is the widget's interrupt/quit policy layer — last, per
            // acceptance criterion 14 — fed through `status.running`.
            KeyCode::Esc => {
                if self.status.running {
                    BottomPaneOutcome::Interrupt
                } else if self.composer.is_empty() {
                    if self.esc_rewind_armed() {
                        self.esc_rewind_at = None;
                        BottomPaneOutcome::OpenRewindPicker
                    } else {
                        self.esc_rewind_at = Some(Instant::now());
                        BottomPaneOutcome::Consumed
                    }
                } else {
                    BottomPaneOutcome::Quit
                }
            }
            // Ctrl-C interrupts an in-flight turn; when idle it arms, and a
            // second press within the window quits (claude-code parity).
            KeyCode::Char('c') if ctrl => {
                if self.status.running {
                    BottomPaneOutcome::Interrupt
                } else if self.ctrl_c_armed() {
                    BottomPaneOutcome::Quit
                } else {
                    self.ctrl_c_at = Some(Instant::now());
                    BottomPaneOutcome::Consumed
                }
            }
            // Emacs-style composer edits.
            KeyCode::Char('a') if ctrl => {
                self.composer.home();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Char('e') if ctrl => {
                self.composer.end();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Char('w') if ctrl => {
                let delta = self.composer.delete_word();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            KeyCode::Char('u') if ctrl => {
                let delta = self.composer.kill_to_line_start();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            KeyCode::Char('k') if ctrl => {
                let delta = self.composer.kill_to_line_end();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            // Ctrl-O toggles verbose (expand thinking/tool-use/grouped
            // blocks) — transcript state, so the owner executes it.
            KeyCode::Char('o') if ctrl => BottomPaneOutcome::ToggleVerbose,
            // Modified Enter (Alt/Shift) inserts a newline; plain Enter submits.
            KeyCode::Enter
                if key
                    .modifiers
                    .intersects(KeyModifiers::ALT | KeyModifiers::SHIFT) =>
            {
                let delta = self.composer.insert_newline();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            KeyCode::Enter => self
                .take_submission_state()
                .map_or(BottomPaneOutcome::Consumed, BottomPaneOutcome::Submitted),
            KeyCode::Home => {
                self.composer.home();
                BottomPaneOutcome::Consumed
            }
            KeyCode::End => {
                self.composer.end();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Left if ctrl => {
                self.composer.move_word_left();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Right if ctrl => {
                self.composer.move_word_right();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Left => {
                // ← on an EMPTY composer is a gesture (open the agents view),
                // not a cursor move. It is guarded, because ← is also how you
                // step away from a character you just deleted — see
                // `tui_core::left_arrow_gesture`. With `leftArrowOpensAgents`
                // off there is no handler at all (claude's `kCt` gate in
                // `kGt`), so the press falls straight through to the move.
                let shift = key.modifiers.contains(KeyModifiers::SHIFT);
                if self.composer.is_empty()
                    && !shift
                    && (self.attached_background_session || self.left_arrow_opens_agents)
                {
                    // A ← inside a paste burst is pasted content, not a
                    // deliberate keystroke.
                    let solo = !self.paste_burst_pending();
                    match self.on_left_arrow_on_empty(solo) {
                        LeftArrowOutcome::Fire => {
                            return if self.attached_background_session {
                                BottomPaneOutcome::Detach
                            } else {
                                BottomPaneOutcome::OpenAgentsView
                            };
                        }
                        // Armed / absorbed: the press is spent on the gesture,
                        // so it must NOT also move the cursor.
                        LeftArrowOutcome::Swallow => return BottomPaneOutcome::Consumed,
                        // Not a gesture — fall through to the ordinary move.
                        LeftArrowOutcome::PassThrough => {}
                    }
                }
                self.composer.move_left();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Right => {
                self.composer.move_right();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Up => {
                self.composer.up();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Down => {
                self.composer.down();
                BottomPaneOutcome::Consumed
            }
            KeyCode::Backspace if key.modifiers.contains(KeyModifiers::SUPER) => {
                let delta = self.composer.kill_to_line_start();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            KeyCode::Backspace if key.modifiers.contains(KeyModifiers::ALT) => {
                let delta = self.composer.delete_word();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            KeyCode::Backspace => {
                let delta = self.composer.backspace();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            KeyCode::Delete => {
                let delta = self.composer.delete();
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            KeyCode::Char(c) if !ctrl => {
                let delta = self.composer.insert(c);
                self.record_edit_delta(&delta);
                BottomPaneOutcome::Consumed
            }
            _ => BottomPaneOutcome::Consumed,
        }
    }

    /// The running status indicator shown ABOVE the composer (codex
    /// `StatusIndicatorWidget` position): owner-fed spinner text + Ctrl-C
    /// hint + session cost, 2-space indented (codex `LIVE_PREFIX_COLS`). Idle
    /// key hints live in the footer BELOW the composer now
    /// (`footer::footer_line`) — only called while `self.status.running`.
    fn status_indicator_line(&self) -> Line<'static> {
        let dim = crate::style_adapter::to_ratatui(self.theme.dim);
        let claude = crate::style_adapter::to_ratatui(self.theme.claude);
        if self.status.retry_message.is_some() {
            return Line::from(vec![
                Span::raw("  "),
                Span::styled(self.status.text.clone(), Style::default().fg(dim)),
            ]);
        }
        // While compacting (`/compact`), claude-code shows only the
        // `Compacting conversation…` message — no interrupt/cancel hint, no
        // cost (compaction runs off the turn loop and isn't Esc-cancellable
        // here). The pill progress bar renders on the row below via
        // [`Self::compact_bar_line`].
        if let Some(sweep_ms) = self.status.compact_sweep_ms {
            let (before, band, after) =
                crate::spinner_status::compaction_sweep_parts(&self.status.text, sweep_ms);
            let highlighted = crate::style_adapter::to_ratatui(self.theme.text);
            return Line::from(vec![
                Span::raw("  "),
                Span::styled(before.to_owned(), Style::default().fg(claude)),
                Span::styled(band.to_owned(), Style::default().fg(highlighted)),
                Span::styled(after.to_owned(), Style::default().fg(claude)),
            ]);
        }
        // The spinner text carries the verb + live token counter; the interrupt
        // hint lives here in the status row (claude-code keeps it in the footer,
        // not the spinner). Esc while running interrupts (it does NOT quit).
        let mut spans = vec![
            Span::raw("  "),
            Span::styled(self.status.text.clone(), Style::default().fg(claude)),
            Span::styled(
                "   ·  esc to interrupt  ·  Ctrl-C: cancel",
                Style::default().fg(dim),
            ),
        ];
        if let Some(cost) = &self.status.cost {
            spans.push(Span::styled(
                format!("  ·  {cost}"),
                Style::default().fg(dim),
            ));
        }
        Line::from(spans)
    }

    /// The compaction progress-bar row (claude-code's pill `HB` bar): a 2-space
    /// indent, then `filled` filled + `empty` hollow parallelograms, a space,
    /// and a dim `N%`. Filled cells use the default text color, empty cells are
    /// dim — matching claude-code's `fillColor` (default) / `emptyColor`
    /// (`dimColor`). Only called when the bar fits (`width >= 8`).
    fn compact_bar_line(&self, width: u16, percent: u16) -> Line<'static> {
        use crate::spinner_status::{compact_bar_split, COMPACT_BAR_EMPTY, COMPACT_BAR_FILL};
        let text = crate::style_adapter::to_ratatui(self.theme.text);
        let dim = crate::style_adapter::to_ratatui(self.theme.dim);
        let (filled, empty) = compact_bar_split(percent, width);
        Line::from(vec![
            Span::raw("  "),
            Span::styled(
                COMPACT_BAR_FILL.to_string().repeat(usize::from(filled)),
                Style::default().fg(text),
            ),
            Span::styled(
                COMPACT_BAR_EMPTY.to_string().repeat(usize::from(empty)),
                Style::default().fg(dim),
            ),
            Span::styled(format!(" {percent}%"), Style::default().fg(dim)),
        ])
    }

    /// Use the same wrapping for measuring and painting recovery details.
    fn retry_detail(&self) -> Paragraph<'_> {
        Paragraph::new(self.status.retry_message.as_deref().unwrap_or_default())
            .style(Style::default().fg(crate::style_adapter::to_ratatui(self.theme.dim)))
            .wrap(Wrap { trim: false })
    }

    fn running_status_rows(&self, cols: u16) -> u16 {
        if self.status.retry_message.is_some() {
            return 1u16.saturating_add(
                u16::try_from(
                    self.retry_detail()
                        .line_count(cols.saturating_sub(2).max(1)),
                )
                .unwrap_or(u16::MAX),
            );
        }
        if self.status.compact_percent.is_some()
            && crate::spinner_status::compact_bar_width(cols).is_some()
        {
            2
        } else {
            1
        }
    }

    fn status_rows(&self, cols: u16) -> u16 {
        if !self.status.running {
            return 0;
        }
        self.running_status_rows(cols)
    }

    /// Footer props for the current pane state (mode selection that codex
    /// keeps in `ChatComposer::footer_props`).
    fn footer_props(&self) -> footer::FooterProps {
        let mode = if let Some(hint) = self.left_arrow_hint() {
            footer::FooterMode::LeftArrowReminder(hint)
        } else if self.ctrl_c_armed() {
            footer::FooterMode::CtrlCReminder
        } else if self.completion.is_some() {
            footer::FooterMode::CompletionActive
        } else if self.verbose {
            footer::FooterMode::IdleVerbose
        } else {
            footer::FooterMode::Idle
        };
        footer::FooterProps {
            mode,
            vim_label: (!self.hide_vim_mode_indicator)
                .then(|| self.vim.as_ref().map(|v| v.label().to_string()))
                .flatten(),
            cost: self.status.cost.clone(),
            accessibility_announcement: self.accessibility_announcement.clone(),
        }
    }

    /// The context-pressure banner row (claude-code `<TokenWarning>`): the
    /// byte-exact orchestrator-computed text, colored by severity (`Dim` →
    /// theme dim, `Warning`/`Error` → the matching theme colors). Only called
    /// when a banner is set (its zone is zero-height otherwise).
    fn context_pressure_line(
        &self,
        banner: &lingxi_core::host::ContextPressureBanner,
    ) -> Line<'static> {
        let color = match banner.level {
            lingxi_core::host::ContextPressureLevel::Dim => self.theme.dim,
            lingxi_core::host::ContextPressureLevel::Warning => self.theme.warning,
            lingxi_core::host::ContextPressureLevel::Error => self.theme.error,
        };
        Line::from(Span::styled(
            banner.text.clone(),
            Style::default().fg(crate::style_adapter::to_ratatui(color)),
        ))
    }

    fn planned_task_lines(&self) -> Vec<Line<'static>> {
        let mut lines = input_status::hook_lines(&self.running_hooks, &self.theme);
        let tasks = if let Some(rows) = self.terminal_rows {
            let limit = input_status::max_visible_tasks(rows).saturating_sub(lines.len());
            input_status::task_lines_with_limit(&self.planned_tasks, &self.theme, limit)
        } else {
            input_status::task_lines(&self.planned_tasks, &self.theme)
        };
        lines.extend(tasks);
        lines.extend(self.mod_render_lines.iter().map(|text| {
            Line::from(Span::styled(
                text.to_owned(),
                Style::default().fg(crate::style_adapter::to_ratatui(self.theme.dim)),
            ))
        }));
        lines
    }

    fn mod_toast_line(&self) -> Option<Line<'static>> {
        let (text, until, is_error) = self.mod_toast.as_ref()?;
        (Instant::now() < *until).then(|| {
            Line::from(Span::styled(
                text.display(),
                Style::default().fg(crate::style_adapter::to_ratatui(if *is_error {
                    self.theme.error
                } else {
                    self.theme.dim
                })),
            ))
        })
    }

    fn mod_notification_lines(&self) -> Vec<Line<'static>> {
        let mut lines = self.mod_toast_line().into_iter().collect::<Vec<_>>();
        lines.extend(self.mod_statuses.iter().map(|(_, text)| {
            Line::from(Span::styled(
                text.display(),
                Style::default().fg(crate::style_adapter::to_ratatui(self.theme.dim)),
            ))
        }));
        lines
    }

    /// The pane's vertical zones within `area`: running status, context banner,
    /// queued-input preview, planned tasks, composer, Mod toast, live agents,
    /// permission mode, then the completion/footer slot.
    fn zones(&self, area: Rect) -> std::rc::Rc<[Rect]> {
        let below = if self.accessibility_announcement.is_some() {
            footer::footer_height(&self.footer_props())
        } else if let Some(c) = self.completion.as_ref() {
            CompletionView::desired_height(c)
        } else {
            footer::footer_height(&self.footer_props())
        };
        let (bar_row, mode_row) = self.session_rows(self.status.running);
        let task_rows = u16::try_from(self.planned_task_lines().len()).unwrap_or(u16::MAX);
        let agent_rows =
            u16::try_from(input_status::agent_lines(&self.running_agents, &self.theme).len())
                .unwrap_or(u16::MAX);
        Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(self.status_rows(area.width) + bar_row),
                Constraint::Length(u16::from(self.context_pressure.is_some())),
                Constraint::Length(self.pending_input_preview.desired_height(area.width)),
                Constraint::Length(task_rows),
                Constraint::Min(3),
                Constraint::Length(
                    u16::try_from(self.mod_notification_lines().len()).unwrap_or(u16::MAX),
                ),
                Constraint::Length(agent_rows),
                Constraint::Length(mode_row),
                Constraint::Length(below),
            ])
            .split(area)
    }

    /// A full-frame active view (e.g. `/help`), which owns the whole pane
    /// area: no status row, no composer, cursor is the view's to claim.
    fn full_frame_view(&self) -> Option<&dyn BottomPaneView> {
        self.view_stack
            .active()
            .filter(|view| !view.wants_status_line())
    }

    /// [`Renderable::desired_height`], but with `running` supplied by the
    /// caller instead of read from `self.status.running`. The pane's own
    /// running flag is refreshed lazily (only [`Self::set_task_running`]
    /// updates it, called from `handle_key`/`render`), so an owner sizing its
    /// viewport right after a turn starts/ends — before either of those runs
    /// again — would otherwise measure against a stale flag. Height is now
    /// running-dependent (the status indicator adds a row), so
    /// [`crate::chat_widget::ChatWidget::desired_height`] calls this with the
    /// freshly computed value instead.
    #[must_use]
    pub fn desired_height_for(&self, width: u16, running: bool) -> u16 {
        let composer = ComposerView::new(&self.composer)
            .with_attached_images(&self.attached_image_labels)
            .desired_height(width);
        let preview = self.pending_input_preview.desired_height(width);
        let banner = u16::from(self.context_pressure.is_some());
        let task_rows = u16::try_from(self.planned_task_lines().len()).unwrap_or(u16::MAX);
        let agent_rows =
            u16::try_from(input_status::agent_lines(&self.running_agents, &self.theme).len())
                .unwrap_or(u16::MAX);
        // Recovery details and compaction progress can add rows. The caller
        // supplies a fresh `running`; the pane's own flag can be stale by a tick.
        let status = if running {
            self.running_status_rows(width)
        } else {
            0
        };
        let below = if self.accessibility_announcement.is_some() {
            footer::footer_height(&self.footer_props())
        } else if let Some(popup) = &self.completion {
            popup.desired_height()
        } else {
            footer::footer_height(&self.footer_props())
        };
        let (bar_row, mode_row) = self.session_rows(running);
        let notifications = u16::try_from(self.mod_notification_lines().len()).unwrap_or(u16::MAX);
        let base = status
            + bar_row
            + banner
            + preview
            + task_rows
            + composer
            + notifications
            + agent_rows
            + mode_row
            + below;
        let overlay = if let Some(view) = self.view_stack.active() {
            view.desired_height(width)
        } else {
            0
        };
        base.max(overlay)
    }
}

impl Renderable for BottomPane {
    /// Draw the pane: the running status indicator (only while a turn is in
    /// flight) + context-pressure banner + queued-input preview + planned tasks
    /// + composer + live agents + below-composer chrome, with the active view
    /// painted over the full area unless it owns the whole frame.
    fn render(&self, area: Rect, buf: &mut Buffer) {
        if let Some(view) = self.full_frame_view() {
            view.render(area, buf);
            return;
        }
        let zones = self.zones(area);
        if self.status.running {
            let status_area = zones[0];
            // First row: the spinner line (`Compacting conversation…` or the
            // normal verb + counter). Pin it to the top of the status zone.
            let line_area = Rect {
                height: 1,
                ..status_area
            };
            Paragraph::new(self.status_indicator_line()).render(line_area, buf);
            if self.status.retry_message.is_some() && status_area.height > 1 {
                self.retry_detail().render(
                    Rect {
                        x: status_area.x.saturating_add(2),
                        y: status_area.y.saturating_add(1),
                        width: status_area.width.saturating_sub(2),
                        height: status_area.height - 1,
                    },
                    buf,
                );
            }
            // Second row (compaction only): the pill progress bar + `N%`.
            if let Some(percent) = self.status.compact_percent {
                if let (Some(width), true) = (
                    crate::spinner_status::compact_bar_width(area.width),
                    status_area.height >= 2,
                ) {
                    let bar_area = Rect {
                        y: status_area.y + 1,
                        height: 1,
                        ..status_area
                    };
                    Paragraph::new(self.compact_bar_line(width, percent)).render(bar_area, buf);
                }
            }
        }
        if let Some(banner) = &self.context_pressure {
            Paragraph::new(self.context_pressure_line(banner)).render(zones[1], buf);
        }
        self.pending_input_preview.render(zones[2], buf);
        Paragraph::new(self.planned_task_lines()).render(zones[3], buf);
        let argument_hint = self.command_argument_hint();
        ComposerView::new(&self.composer)
            .with_attached_images(&self.attached_image_labels)
            .with_argument_hint(argument_hint.as_deref())
            .with_accent(self.accent.map(crate::style_adapter::to_ratatui))
            .render(zones[4], buf);
        Paragraph::new(self.mod_notification_lines()).render(zones[5], buf);
        Paragraph::new(input_status::agent_lines(&self.running_agents, &self.theme))
            .render(zones[6], buf);
        if self.paint_session_bar(&zones, buf) {
            return;
        }
        if let Some(line) = permission_mode_indicator::indicator_line(
            self.permission_mode,
            self.plan_mode,
            &self.theme,
        ) {
            Paragraph::new(line).render(zones[7], buf);
        }
        let below = zones[8];
        if self.accessibility_announcement.is_some() {
            footer::render_footer(below, buf, &self.footer_props(), &self.theme);
        } else if let Some(popup) = &self.completion {
            // `CompletionView::render` anchors UPWARD from the rect it is
            // given (it grew up from the composer's top edge in the old
            // above-composer layout). Feeding it a zero-height rect pinned
            // to the below-zone's bottom edge makes the same upward-anchor
            // math land exactly on `below` — i.e. the popup now fills the
            // below-composer slot instead of sitting above the composer.
            let anchor = Rect {
                x: below.x,
                y: below.y.saturating_add(below.height),
                width: below.width,
                height: 0,
            };
            popup.render(anchor, buf);
        } else {
            footer::render_footer(below, buf, &self.footer_props(), &self.theme);
        }
        // Only the active (top) view paints: each stacked view is a
        // self-contained modal that `Clear`s just its own centered rect, so
        // painting a covered parent underneath a narrower child leaks the
        // parent's border/rows around the child (the reported `/connect`
        // picker-behind-key-entry overlap). This mirrors `desired_height_for`,
        // which already sizes the pane for the active view alone.
        if let Some(view) = self.view_stack.active() {
            view.render(area, buf);
        }
    }

    /// Desired pane height at `width` columns: running indicator + banner +
    /// preview + composer + the below-composer slot (completion popup or
    /// footer), grown to fit the active stacked view (which reports its own
    /// height). The owner applies the viewport min/max clamp.
    fn desired_height(&self, width: u16) -> u16 {
        self.desired_height_for(width, self.status.running)
    }

    /// The cursor claim, in priority order: a full-frame view's, then a
    /// centered modal that claims one (a text-entry field like the `/connect`
    /// key input — so the caret sits IN the field), then the
    /// composer. List modals claim no cursor, so the composer keeps it exactly
    /// as before.
    fn cursor_pos(&self, area: Rect) -> Option<(u16, u16)> {
        if let Some(view) = self.full_frame_view() {
            return view.cursor_pos(area);
        }
        if let Some(pos) = self
            .view_stack
            .active()
            .and_then(|view| view.cursor_pos(area))
        {
            return Some(pos);
        }
        ComposerView::new(&self.composer)
            .with_attached_images(&self.attached_image_labels)
            .cursor_pos(self.zones(area)[4])
    }

    fn cursor_style(&self, area: Rect) -> SetCursorStyle {
        if let Some(view) = self.full_frame_view() {
            return view.cursor_style(area);
        }
        if let Some(view) = self.view_stack.active() {
            if view.cursor_pos(area).is_some() {
                return view.cursor_style(area);
            }
        }
        ComposerView::new(&self.composer)
            .with_attached_images(&self.attached_image_labels)
            .cursor_style(self.zones(area)[4])
    }
}

fn is_escape_remap_target(target: &str) -> bool {
    // claude-code 2.1.208's `GGy` accepts only `"<esc>"` (case-insensitive) and
    // stores it canonically as `"<Esc>"`; match that single supported target.
    target.trim().eq_ignore_ascii_case("<esc>")
}

/// Check the input before resolving it against the current session directory.
pub(crate) fn has_image_extension(s: &str) -> bool {
    if s.is_empty() || s.contains('\n') {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]
        .iter()
        .any(|e| lower.ends_with(e))
}

/// The transient view stack: the TOP view owns the keyboard; views pop
/// themselves off through the [`ViewOutcome`] they return.
#[derive(Default)]
pub struct ViewStack {
    views: Vec<Box<dyn BottomPaneView>>,
}

impl ViewStack {
    /// An empty stack.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Push `view`; it becomes the active (keyboard-owning) view.
    pub fn push(&mut self, view: Box<dyn BottomPaneView>) {
        self.views.push(view);
    }

    /// Whether no view is open.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.views.is_empty()
    }

    /// How many views are stacked.
    #[must_use]
    pub fn len(&self) -> usize {
        self.views.len()
    }

    /// The active (top) view, if any.
    #[must_use]
    pub fn active(&self) -> Option<&dyn BottomPaneView> {
        self.views.last().map(std::convert::AsRef::as_ref)
    }

    /// Whether any stacked view (not just the top) is a `V` — e.g. "is a
    /// permission prompt open somewhere?".
    #[must_use]
    pub fn contains<V: 'static>(&self) -> bool {
        self.views.iter().any(|view| view.as_any().is::<V>())
    }

    /// All stacked views bottom-to-top, for painting them in order.
    #[must_use]
    pub fn views(&self) -> &[Box<dyn BottomPaneView>] {
        &self.views
    }

    /// Push one multi-agent lifecycle event into every mounted view.
    pub fn apply_multiagent_event(&mut self, event: &tui_core::multiagent::MultiAgentEvent) {
        for view in &mut self.views {
            view.apply_multiagent_event(event);
        }
    }

    pub fn apply_owner_update(&mut self, update: OwnerViewUpdate) {
        for view in &mut self.views {
            view.refresh_from_owner(update.clone());
        }
    }

    pub fn pop_if_active<V: 'static>(&mut self) -> bool {
        if self
            .views
            .last()
            .is_some_and(|view| view.as_any().is::<V>())
        {
            self.views.pop();
            true
        } else {
            false
        }
    }

    /// Drop every turn-owned interactive prompt while preserving unrelated
    /// screens (help, settings, pickers). Dropping these views closes their
    /// one-shot response senders, so a cancelled turn cannot be approved by a
    /// stale dialog after its permission broker has already unwound.
    ///
    /// Finding 22: a `background_owned` or worker-attributed
    /// [`PermissionView`] (a background `/fusion` panel spawned outside the
    /// main loop entirely, or an in-process teammate) is preserved rather
    /// than dismissed, mirroring `AdapterPermissionGate::cancel_owner`'s
    /// "cancel only requests owned by one main turn, preserving child
    /// agents" (client-adapter's own established policy for the exact same
    /// distinction). `worker` alone is NOT sufficient for a Fusion panel —
    /// it is populated only for `ctx.can_show_permission_prompts` dispatches
    /// (in-process teammates), never for a pool-spawned one-shot subagent —
    /// so [`PermissionView::is_background`] also checks the real Fusion
    /// marker, `background_owned`. Only the interactive turn's OWN
    /// unattributed permission ask, ordinary `AskUserQuestionView` and
    /// `ComputerAccessView` are dropped here. Session Goal decisions remain.
    pub fn dismiss_turn_prompts(&mut self) {
        self.views.retain(|view| {
            if let Some(permission) = view.as_any().downcast_ref::<PermissionView>() {
                return permission.is_background();
            }
            if let Some(question) = view.as_any().downcast_ref::<AskUserQuestionView>() {
                return question.is_session_goal_proposal();
            }
            !view.as_any().is::<AskUserQuestionView>() && !view.as_any().is::<ComputerAccessView>()
        });
    }

    /// Drop every stacked one-shot prompt whose asker has already unwound.
    ///
    /// Finding 4 (round 7), the half [`BottomPane::show_permission`]'s entry
    /// guard cannot reach: a dialog that was LIVE when it opened and went
    /// ownerless afterwards (its `/fusion` panel hit `panel_total_timeout_ms`,
    /// the pool runner deallocated it, the session tore down). Such a view
    /// still owns the keyboard — [`BottomPane::handle_key`] routes to the view
    /// stack before the composer, and a `background_owned` [`PermissionView`]
    /// is deliberately PRESERVED by [`Self::dismiss_turn_prompts`], so Ctrl-C
    /// does not clear it either — and every later ask queues invisibly behind
    /// it. Dropping the view closes its sender, the same resolution
    /// (`Deny`) the gate already derives from a dropped view, so no new
    /// semantics are introduced.
    ///
    /// A view whose response was already sent (`resp_tx` taken) is NOT
    /// abandoned and is left alone; it pops itself through the normal outcome
    /// path.
    pub fn drop_abandoned_prompts(&mut self) {
        self.views.retain(|view| {
            if let Some(permission) = view.as_any().downcast_ref::<PermissionView>() {
                return !permission.is_asker_gone();
            }
            if let Some(ask) = view.as_any().downcast_ref::<AskUserQuestionView>() {
                return !ask.is_asker_gone();
            }
            if let Some(computer) = view.as_any().downcast_ref::<ComputerAccessView>() {
                return !computer.is_asker_gone();
            }
            true
        });
    }

    /// Route a key to the active view. Returns `None` when no view is open
    /// (the caller should route the key to the composer instead); otherwise
    /// the stack has already performed the pop/push bookkeeping the outcome
    /// demands and the caller only acts on app-level effects.
    pub fn route_key(&mut self, key: KeyEvent) -> Option<ViewOutcome> {
        let view = self.views.last_mut()?;
        let outcome = view.handle_key(key);
        Some(self.apply(outcome))
    }

    /// Route a bracketed paste to the active view (same contract as
    /// [`Self::route_key`]).
    pub fn route_paste(&mut self, text: &str) -> Option<ViewOutcome> {
        let view = self.views.last_mut()?;
        let outcome = view.handle_paste(text);
        Some(self.apply(outcome))
    }

    /// Advance the active view's time-based state and apply the same stack
    /// completion rules used by keyboard and paste outcomes.
    pub fn route_tick(&mut self, now: Instant) -> Option<ViewOutcome> {
        let view = self.views.last_mut()?;
        let outcome = view.handle_tick(now);
        Some(self.apply(outcome))
    }

    /// Perform the stack bookkeeping `outcome` demands — pop the completed
    /// view, cascade parent dismissal on accept, push opened child views —
    /// and return the outcome the owner still has to act on.
    fn apply(&mut self, outcome: ViewOutcome) -> ViewOutcome {
        match outcome {
            ViewOutcome::Pending | ViewOutcome::Updated => outcome,
            // A `/connect` effect CLOSES the whole flow: the
            // picker → method-choice → key-entry chain is fully dismissed.
            // When another parent surface launched the
            // flow (for example the agents pane's `l` shortcut), preserve that
            // parent and dismiss only the contiguous connect child stack.
            ViewOutcome::RunConnectAction(action) => {
                while self.views.last().is_some_and(|view| view.is_connect_flow()) {
                    self.views.pop();
                }
                ViewOutcome::RunConnectAction(action)
            }
            // A `/permissions` add/remove keeps the editor OPEN so the user can make several edits in one session; the
            // persist result lands in the transcript, and the in-view buckets
            // already updated optimistically. Only `Esc` (→ `Cancelled`)
            // closes it.
            // A finished `/fusion setup` CLOSES the wizard (like `/connect`,
            // unlike a `/permissions` edit): the flow is over, and the wizard
            // holds a snapshot cloned at construction, so leaving it open would
            // show the state the operator just replaced.
            ViewOutcome::RunFusionSetupAction(action) => {
                self.views.clear();
                ViewOutcome::RunFusionSetupAction(action)
            }
            ViewOutcome::RunPermissionAction(action) => ViewOutcome::RunPermissionAction(action),
            // A `/tasks` stop keeps the picker OPEN (like `/permissions`) so
            // several tasks can be stopped in one visit; the row was already
            // marked `killed` optimistically. Only `Esc` closes it.
            ViewOutcome::RunTaskAction(action) => ViewOutcome::RunTaskAction(action),
            // A `/plugin` toggle keeps the manager OPEN (like `/permissions`);
            // the enabled state reflects on the next open after the async write.
            ViewOutcome::RunPluginAction(action) => ViewOutcome::RunPluginAction(action),
            // A `/resume` pick CLOSES the whole picker (like `/connect`): the
            // owner is about to unwind the app loop and re-mount the chosen
            // session, so there is no live view to return to.
            ViewOutcome::SwitchSession(uuid) => {
                self.views.clear();
                ViewOutcome::SwitchSession(uuid)
            }
            ViewOutcome::OpenAgentSession(target) => {
                self.views.clear();
                ViewOutcome::OpenAgentSession(target)
            }
            ViewOutcome::Rewind { message, scope } => {
                self.views.clear();
                ViewOutcome::Rewind { message, scope }
            }
            ViewOutcome::Cancelled => {
                // A cancelled child pops alone: parents stay open (codex
                // parity — cancel returns to the parent flow).
                self.views.pop();
                ViewOutcome::Cancelled
            }
            ViewOutcome::OpenView(child) => {
                // Consumed locally: the requesting view stays open beneath.
                self.views.push(child);
                ViewOutcome::Pending
            }
            ViewOutcome::RunCommand(CommandAction::OpenConnectPicker) => {
                // The agents view launches `/connect` as a child flow. Keep
                // that parent mounted so cancelling or completing the login
                // returns to the same selected agent row.
                ViewOutcome::RunCommand(CommandAction::OpenConnectPicker)
            }
            accepted => {
                // Accepted / SubmitPrompt / SwitchModel / PermissionResponse /
                // RunCommand all complete the active view acceptingly: pop it,
                // then every parent that asked to dismiss with its child.
                self.views.pop();
                while self
                    .views
                    .last()
                    .is_some_and(|view| view.dismiss_after_child_accept())
                {
                    self.views.pop();
                }
                accepted
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::any::Any;

    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use ratatui::buffer::Buffer;
    use ratatui::layout::Rect;

    use super::*;
    use crate::bottom_pane::view::AgentsPaneRow;
    use crate::renderable::Renderable;

    #[test]
    fn command_alert_uses_error_color_and_expires_without_touching_the_composer() {
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_command_alert(
            "Compact is disabled while a chat is in progress".into(),
            5_000,
        );
        let line = pane.mod_toast_line().unwrap();
        assert_eq!(
            line.spans[0].style.fg,
            Some(crate::style_adapter::to_ratatui(pane.theme.error))
        );
        pane.handle_view_tick(Instant::now() + Duration::from_secs(6));
        assert!(pane.mod_toast_line().is_none());
    }

    #[test]
    fn mod_toast_is_visible_below_composer_then_expires() {
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_mod_toast("Done".into(), 10);
        assert_eq!(pane.mod_toast_line().unwrap().spans[0].content, "Done");
        assert!(pane.planned_task_lines().is_empty());
        let zones = pane.zones(Rect::new(0, 0, 80, 20));
        assert_eq!(zones[5].y, zones[4].y + zones[4].height);
        assert_eq!(zones[5].height, 1);
        assert!(pane.mod_toast.is_some());
        pane.handle_view_tick(Instant::now() + Duration::from_millis(11));
        assert!(pane.mod_toast.is_none());
        assert!(pane.mod_toast_line().is_none());
    }

    #[test]
    fn mod_status_is_pinned_per_plugin_until_cleared() {
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_mod_status("one".into(), Some("First".into()));
        pane.set_mod_status("two".into(), Some("Second".into()));
        pane.set_mod_status("one".into(), Some("Updated".into()));
        assert_eq!(pane.mod_notification_lines().len(), 2);
        assert_eq!(
            pane.mod_statuses
                .iter()
                .map(|(plugin, text)| (plugin.as_str(), text.display()))
                .collect::<Vec<_>>(),
            vec![("one", "Updated".into()), ("two", "Second".into())]
        );
        pane.set_mod_status("one".into(), None);
        assert_eq!(
            pane.mod_statuses
                .iter()
                .map(|(plugin, text)| (plugin.as_str(), text.display()))
                .collect::<Vec<_>>(),
            vec![("two", "Second".into())]
        );
        assert!(pane.planned_task_lines().is_empty());
        pane.clear_mod_ui();
        assert!(pane.mod_notification_lines().is_empty());
    }

    #[test]
    fn mod_status_keeps_exact_units_until_rendering() {
        let mut pane = BottomPane::new(Theme::dark());
        let units = vec![b's' as u16, b't' as u16, 0xd800, b'x' as u16];
        pane.set_mod_status(
            "plugin".into(),
            Some(client::protocol::text::ClientTextDto::from_code_units(
                units.clone(),
            )),
        );
        assert_eq!(pane.mod_statuses[0].1.code_units, units);
        assert_eq!(pane.mod_notification_lines()[0].spans[0].content, "st�x");
    }

    #[test]
    fn mod_above_prompt_rows_follow_the_budget_and_clear_with_the_session_ui() {
        let mut pane = BottomPane::new(Theme::dark());
        let baseline = pane.desired_height_for(80, false);
        assert_eq!(pane.mod_ui_row_budget_for(80, false, baseline + 5), 5);
        pane.set_mod_render_lines(
            vec!["First row".into(), "Second row".into(), "Third row".into()],
            2,
        );
        assert_eq!(
            pane.mod_ui_row_budget_for(80, false, baseline + 5),
            5,
            "the measured budget excludes the current tree's rows"
        );
        let lines = pane.planned_task_lines();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].spans[0].content, "First row");
        assert_eq!(lines[1].spans[0].content, "Second row");
        pane.clear_mod_ui();
        assert!(pane.planned_task_lines().is_empty());
        assert_eq!(pane.mod_ui_row_budget_for(80, false, baseline + 5), 5);
    }

    /// A scripted view: returns the next queued outcome per key/paste.
    struct StubView {
        outcomes: Vec<ViewOutcome>,
        dismiss_after_child_accept: bool,
        keys_seen: usize,
        pastes_seen: usize,
    }

    impl StubView {
        fn returning(outcomes: Vec<ViewOutcome>) -> Self {
            Self {
                outcomes,
                dismiss_after_child_accept: false,
                keys_seen: 0,
                pastes_seen: 0,
            }
        }

        fn dismissing_parent() -> Self {
            Self {
                outcomes: Vec::new(),
                dismiss_after_child_accept: true,
                keys_seen: 0,
                pastes_seen: 0,
            }
        }

        fn next_outcome(&mut self) -> ViewOutcome {
            if self.outcomes.is_empty() {
                ViewOutcome::Pending
            } else {
                self.outcomes.remove(0)
            }
        }
    }

    impl Renderable for StubView {
        fn render(&self, _area: Rect, _buf: &mut Buffer) {}
        fn desired_height(&self, _width: u16) -> u16 {
            1
        }
    }

    impl BottomPaneView for StubView {
        fn handle_key(&mut self, _key: KeyEvent) -> ViewOutcome {
            self.keys_seen += 1;
            self.next_outcome()
        }

        fn handle_paste(&mut self, _text: &str) -> ViewOutcome {
            self.pastes_seen += 1;
            self.next_outcome()
        }

        fn dismiss_after_child_accept(&self) -> bool {
            self.dismiss_after_child_accept
        }

        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    /// A second concrete type so `contains::<V>()` has something to miss.
    struct OtherView;

    impl Renderable for OtherView {
        fn render(&self, _area: Rect, _buf: &mut Buffer) {}
        fn desired_height(&self, _width: u16) -> u16 {
            1
        }
    }

    impl BottomPaneView for OtherView {
        fn handle_key(&mut self, _key: KeyEvent) -> ViewOutcome {
            ViewOutcome::Pending
        }

        fn as_any(&self) -> &dyn Any {
            self
        }
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn route_key_is_none_when_no_view_is_open() {
        let mut stack = ViewStack::new();
        assert!(stack.is_empty());
        assert!(stack.route_key(key(KeyCode::Enter)).is_none());
        assert!(stack.route_paste("x").is_none());
    }

    #[test]
    fn push_makes_the_view_active_and_pending_keeps_it_open() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::returning(vec![ViewOutcome::Pending])));
        assert_eq!(stack.len(), 1);
        assert!(stack.active().is_some());
        let outcome = stack.route_key(key(KeyCode::Down)).expect("view active");
        assert!(matches!(outcome, ViewOutcome::Pending));
        assert_eq!(stack.len(), 1, "pending view stays open");
    }

    /// Effects either keep their editor open or dismiss the connect flow.
    #[test]
    fn effect_outcomes_close_or_keep_the_view_stack_per_kind() {
        let drive = |outcome: ViewOutcome| {
            let mut stack = ViewStack::new();
            stack.push(Box::new(StubView::returning(vec![outcome])));
            stack.route_key(key(KeyCode::Enter));
            stack.len()
        };
        // A /connect effect dismisses connect-flow children but preserves the
        // non-connect parent that launched them.
        assert_eq!(
            drive(ViewOutcome::RunConnectAction(ConnectAction::OAuth {
                provider_id: "anthropic".to_string(),
            })),
            1,
            "RunConnectAction preserves a non-connect parent"
        );
        // A /permissions add/remove keeps the editor open (edit in place).
        assert_eq!(
            drive(ViewOutcome::RunPermissionAction(PermissionAction::Add {
                rule: "Bash(npm:*)".to_string(),
                behavior: permission::PermissionBehavior::Allow,
                dest: permission::PermissionUpdateDestination::LocalSettings,
            })),
            1,
            "RunPermissionAction keeps the editor open"
        );
        // A /resume pick clears the picker (the owner unwinds + re-mounts).
        assert_eq!(
            drive(ViewOutcome::SwitchSession(crate::resume::ResumeSelection {
                uuid: uuid::Uuid::new_v4(),
                transcript_path: "/test/session.jsonl".into(),
            })),
            0,
            "SwitchSession clears the picker stack"
        );
    }

    #[test]
    fn only_the_top_view_receives_keys() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::returning(Vec::new())));
        stack.push(Box::new(OtherView));
        stack.route_key(key(KeyCode::Char('x')));
        let bottom = stack.views()[0]
            .as_any()
            .downcast_ref::<StubView>()
            .expect("bottom stub");
        assert_eq!(bottom.keys_seen, 0, "keys never reach covered views");
    }

    #[test]
    fn cancelled_pops_only_the_active_view_even_over_a_dismissing_parent() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::dismissing_parent()));
        stack.push(Box::new(StubView::returning(vec![ViewOutcome::Cancelled])));
        let outcome = stack.route_key(key(KeyCode::Esc)).expect("view active");
        assert!(matches!(outcome, ViewOutcome::Cancelled));
        assert_eq!(stack.len(), 1, "cancel returns to the parent flow");
    }

    #[test]
    fn accepted_pops_the_view_and_keeps_a_non_dismissing_parent() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::returning(Vec::new())));
        stack.push(Box::new(StubView::returning(vec![ViewOutcome::Accepted(
            ViewAction::Selected(2),
        )])));
        let outcome = stack.route_key(key(KeyCode::Enter)).expect("view active");
        assert!(matches!(
            outcome,
            ViewOutcome::Accepted(ViewAction::Selected(2))
        ));
        assert_eq!(stack.len(), 1, "parent without the dismiss flag stays");
    }

    #[test]
    fn child_accept_dismisses_every_flagged_parent_in_a_row() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::returning(Vec::new()))); // unflagged root
        stack.push(Box::new(StubView::dismissing_parent()));
        stack.push(Box::new(StubView::dismissing_parent()));
        stack.push(Box::new(StubView::returning(vec![ViewOutcome::Accepted(
            ViewAction::Selected(0),
        )])));
        stack.route_key(key(KeyCode::Enter));
        assert_eq!(stack.len(), 1, "both flagged parents dismissed with child");
    }

    #[test]
    fn open_view_pushes_a_child_on_top_of_the_requester() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::returning(vec![ViewOutcome::OpenView(
            Box::new(OtherView),
        )])));
        let outcome = stack.route_key(key(KeyCode::Enter)).expect("view active");
        assert!(
            matches!(outcome, ViewOutcome::Pending),
            "OpenView is consumed by the stack"
        );
        assert_eq!(stack.len(), 2);
        assert!(stack.active().expect("child").as_any().is::<OtherView>());
    }

    #[test]
    fn app_level_outcomes_are_forwarded_and_pop_the_view() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::returning(vec![
            ViewOutcome::RunCommand(CommandAction::Quit),
        ])));
        let outcome = stack.route_key(key(KeyCode::Enter)).expect("view active");
        assert!(matches!(
            outcome,
            ViewOutcome::RunCommand(CommandAction::Quit)
        ));
        assert!(stack.is_empty());

        stack.push(Box::new(StubView::returning(vec![
            ViewOutcome::SubmitPrompt("hi".to_string()),
        ])));
        let outcome = stack.route_key(key(KeyCode::Enter)).expect("view active");
        assert!(matches!(outcome, ViewOutcome::SubmitPrompt(ref p) if p == "hi"));
        assert!(stack.is_empty());
    }

    #[test]
    fn paste_routes_to_the_active_view_and_defaults_to_swallowed() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(StubView::returning(Vec::new())));
        stack.push(Box::new(OtherView)); // default handle_paste → Pending
        let outcome = stack.route_paste("pasted").expect("view active");
        assert!(matches!(outcome, ViewOutcome::Pending));
        assert_eq!(stack.len(), 2, "swallowed paste closes nothing");
        let bottom = stack.views()[0]
            .as_any()
            .downcast_ref::<StubView>()
            .expect("bottom stub");
        assert_eq!(bottom.pastes_seen, 0, "paste never reaches covered views");
    }

    #[test]
    fn contains_finds_views_anywhere_in_the_stack() {
        let mut stack = ViewStack::new();
        assert!(!stack.contains::<StubView>());
        stack.push(Box::new(StubView::returning(Vec::new())));
        stack.push(Box::new(OtherView));
        assert!(stack.contains::<StubView>(), "buried view is still found");
        assert!(stack.contains::<OtherView>());
    }

    // ===== BottomPane (plan Phase 5) =====

    use ratatui::layout::Position;

    fn pane() -> BottomPane {
        // The cfg!(test) default already disables the burst heuristic
        // (synthetic keystrokes are machine-speed = the burst signature);
        // burst tests opt back in with set_disable_paste_burst(false).
        BottomPane::new(Theme::dark())
    }

    // ===== Shift+Tab permission-mode cycle =====

    #[test]
    fn shift_tab_cycles_permission_mode_and_reports_it() {
        use permission::PermissionMode;
        let mut pane = pane();
        // Boot in bypass with bypass available (launched with the skip flag).
        pane.set_permission_mode(PermissionMode::BypassPermissions);
        pane.set_bypass_available(true);
        let back_tab = KeyEvent::new(KeyCode::BackTab, KeyModifiers::NONE);
        // bypass → default (next_permission_mode: bypass, no auto → default).
        match pane.handle_key(back_tab) {
            BottomPaneOutcome::CyclePermissionMode(m) => assert_eq!(m, PermissionMode::Default),
            other => panic!("expected CyclePermissionMode, got {other:?}"),
        }
        assert_eq!(pane.permission_mode(), PermissionMode::Default);
        pane.set_plan_mode(true);
        for expected in [
            PermissionMode::AcceptEdits,
            PermissionMode::BypassPermissions,
            PermissionMode::Default,
        ] {
            match pane.handle_key(back_tab) {
                BottomPaneOutcome::CyclePermissionMode(m) => assert_eq!(m, expected),
                other => panic!("expected {expected:?}, got {other:?}"),
            }
            assert!(pane.plan_mode);
        }
    }

    #[test]
    fn shift_tab_honors_bypass_and_auto_availability() {
        use permission::PermissionMode::{AcceptEdits, Auto, BypassPermissions, Default};
        let back_tab = KeyEvent::new(KeyCode::BackTab, KeyModifiers::NONE);
        for (bypass, auto, expected) in [
            (false, false, vec![Default]),
            (false, true, vec![Auto, Default]),
            (true, false, vec![BypassPermissions, Default]),
            (true, true, vec![BypassPermissions, Auto, Default]),
        ] {
            let mut pane = pane();
            pane.set_permission_mode(AcceptEdits);
            pane.set_bypass_available(bypass);
            pane.set_auto_available(auto);
            for next in expected {
                assert!(matches!(pane.handle_key(back_tab),
                    BottomPaneOutcome::CyclePermissionMode(mode) if mode == next));
            }
        }
    }

    // ===== Large-paste placeholders (codex pending_pastes) =====

    #[test]
    fn paste_expansion_is_nonrecursive_and_preserves_exact_units_and_numbering() {
        let base = "[Pasted Content 1200 chars]";
        let pending = vec![
            (base.to_owned(), "🙂".to_owned()),
            (format!("{base} #2"), "two".to_owned()),
            (format!("{base} #20"), base.to_owned()),
        ];
        let mut units = vec![32, 0xd800];
        units.extend(format!("中🙂{base} #20{base} #2{base}").encode_utf16());
        units.extend([0xdc00, 32]);
        let source =
            Utf16JsonProjection::root_string(String::from_utf16_lossy(&units), units).unwrap();
        let result = expand_submission(&source, &pending);
        let mut expected = vec![0xd800];
        expected.extend(format!("中🙂{base}two🙂").encode_utf16());
        expected.push(0xdc00);
        assert_eq!(result.string_units("").unwrap(), expected);
        assert_eq!(
            result.string_at("").unwrap(),
            String::from_utf16_lossy(&expected)
        );
    }

    #[test]
    fn many_equal_and_mixed_length_pastes_expand_only_the_surviving_labels_on_recall() {
        let mut pending = Vec::new();
        let mut input = String::from("  ");
        let mut expected = String::new();
        for number in 1..=128 {
            let size = if number % 2 == 0 { 1100 } else { 1100 + number };
            let mut label = format!("[Pasted Content {size} chars]");
            if number % 2 == 0 && number > 2 {
                label.push_str(&format!(" #{}", number / 2));
            }
            let actual = if number % 3 == 0 { "界" } else { "🙂" }.repeat(size);
            if number % 7 != 0 {
                input.push_str(&label);
                expected.push_str(&actual);
            }
            pending.push((label, actual));
        }
        let source = Utf16JsonProjection::from(input.as_str());
        for _ in 0..2 {
            let result = expand_submission(&source, &pending);
            assert_eq!(result.string_at(""), Some(expected.as_str()));
            assert_eq!(
                result.string_units("").unwrap(),
                expected.encode_utf16().collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn large_paste_collapses_to_placeholder_and_expands_on_submit() {
        let mut pane = pane();
        let big = "x".repeat(1500);
        assert!(matches!(
            pane.handle_paste(&big),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(
            pane.composer().text(),
            "[Pasted Content 1500 chars]",
            "composer shows the placeholder, not 1500 chars"
        );
        let BottomPaneOutcome::Submitted(text) = pane.handle_key(key(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        assert_eq!(
            text.string_at(""),
            Some(big.as_str()),
            "submit expands the placeholder to the paste"
        );
    }

    #[test]
    fn same_size_large_pastes_get_numbered_placeholders() {
        let mut pane = pane();
        let big = "y".repeat(1200);
        let _ = pane.handle_paste(&big);
        let _ = pane.handle_paste(&big);
        assert_eq!(
            pane.composer().text(),
            "[Pasted Content 1200 chars][Pasted Content 1200 chars] #2"
        );
        let BottomPaneOutcome::Submitted(text) = pane.handle_key(key(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        assert_eq!(
            text.string_at(""),
            Some(format!("{big}{big}").as_str()),
            "both placeholders expand"
        );
    }

    #[test]
    fn deleted_placeholder_drops_its_paste_on_submit() {
        let mut pane = pane();
        let _ = pane.handle_paste(&"z".repeat(1100));
        pane.composer.replace_all("keep this");
        let BottomPaneOutcome::Submitted(text) = pane.handle_key(key(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        assert_eq!(
            text.string_at(""),
            Some("keep this"),
            "deleted placeholder drops the paste"
        );
    }

    #[test]
    fn recalled_large_paste_expands_again_on_resubmit() {
        // Review #1: history stores the placeholder text, so the
        // (placeholder, paste) pairs must survive the submit — recalling the
        // entry with Up and resubmitting must send the CONTENT again, not
        // the literal placeholder string.
        let mut pane = pane();
        let big = "x".repeat(1500);
        let _ = pane.handle_paste(&big);
        let BottomPaneOutcome::Submitted(first) = pane.handle_key(key(KeyCode::Enter)) else {
            panic!("expected first submit");
        };
        assert_eq!(first.string_at(""), Some(big.as_str()));
        let _ = pane.handle_key(key(KeyCode::Up)); // recall from history
        assert_eq!(pane.composer().text(), "[Pasted Content 1500 chars]");
        let BottomPaneOutcome::Submitted(second) = pane.handle_key(key(KeyCode::Enter)) else {
            panic!("expected resubmit");
        };
        assert_eq!(
            second.string_at(""),
            Some(big.as_str()),
            "recalled placeholder re-expands to the paste"
        );
    }

    #[test]
    fn mid_burst_enter_is_a_newline_even_with_the_completion_popup_open() {
        // Review #2: the completion popup must not consume a key that
        // belongs to an in-flight paste burst — its Enter is a pasted
        // newline, not a completion commit.
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_disable_paste_burst(false); // burst tests re-enable the heuristic
        let _ = pane.handle_key(key(KeyCode::Char('/')));
        std::thread::sleep(std::time::Duration::from_millis(30));
        let _ = pane.flush_paste_burst_if_due(); // '/' lands, popup opens
        assert_eq!(pane.composer().text(), "/");
        assert!(pane.completion.is_some(), "command completion popup open");
        // A machine-speed burst arrives (chars + an embedded newline).
        for c in "abcd".chars() {
            let _ = pane.handle_key(key(KeyCode::Char(c)));
        }
        let outcome = pane.handle_key(key(KeyCode::Enter));
        assert!(matches!(outcome, BottomPaneOutcome::Consumed));
        std::thread::sleep(std::time::Duration::from_millis(30));
        let _ = pane.flush_paste_burst_if_due();
        assert_eq!(
            pane.composer().text(),
            "/abcd\n",
            "the pasted newline joins the burst; the popup must not commit"
        );
    }

    // ===== Non-bracketed paste bursts (codex paste_burst) =====

    #[test]
    fn machine_speed_chars_reassemble_as_one_paste_with_enter_as_newline() {
        // Burst re-enabled: chars at machine speed are buffered, Enter
        // mid-burst is a pasted newline (NOT submit), and the tick flush
        // lands the whole burst as one insert.
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_disable_paste_burst(false); // burst tests re-enable the heuristic
        for c in "hello world".chars() {
            assert!(matches!(
                pane.handle_key(key(KeyCode::Char(c))),
                BottomPaneOutcome::Consumed
            ));
        }
        assert!(matches!(
            pane.handle_key(key(KeyCode::Enter)),
            BottomPaneOutcome::Consumed
        ));
        std::thread::sleep(std::time::Duration::from_millis(30));
        assert!(pane.flush_paste_burst_if_due().is_some());
        assert_eq!(
            pane.composer().text(),
            "hello world
"
        );
    }

    #[test]
    fn ctrl_j_is_newline_only_inside_paste_burst_window() {
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_disable_paste_burst(false);
        for c in "hello world".chars() {
            let _ = pane.handle_key(key(KeyCode::Char(c)));
        }
        assert!(matches!(
            pane.handle_key(KeyEvent::new(KeyCode::Char('j'), KeyModifiers::CONTROL)),
            BottomPaneOutcome::Consumed
        ));
        std::thread::sleep(std::time::Duration::from_millis(30));
        let _ = pane.flush_paste_burst_if_due();
        assert_eq!(pane.composer().text(), "hello world\n");

        let mut ordinary = BottomPane::new(Theme::dark());
        ordinary.set_disable_paste_burst(false);
        let _ = ordinary.handle_key(KeyEvent::new(KeyCode::Char('j'), KeyModifiers::CONTROL));
        assert_eq!(
            ordinary.composer().text(),
            "",
            "ordinary Ctrl+J keeps its existing shortcut/modal semantics"
        );
    }

    #[test]
    fn accessibility_footer_announces_only_the_latest_edit_delta() {
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_screen_reader_enabled(true);
        let _ = pane.handle_key(key(KeyCode::Char('你')));
        assert_eq!(pane.accessibility_announcement(), Some("你"));
        let _ = pane.handle_key(key(KeyCode::Char(' ')));
        assert_eq!(pane.accessibility_announcement(), Some("space"));
        let _ = pane.handle_key(KeyEvent::new(KeyCode::Backspace, KeyModifiers::ALT));
        assert_eq!(pane.accessibility_announcement(), Some("Deleted 你 "));
    }

    #[test]
    fn held_first_char_flushes_as_normal_typing() {
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_disable_paste_burst(false); // burst tests re-enable the heuristic
        let _ = pane.handle_key(key(KeyCode::Char('a')));
        assert_eq!(
            pane.composer().text(),
            "",
            "first fast char is held briefly (flicker suppression)"
        );
        std::thread::sleep(std::time::Duration::from_millis(30));
        let _ = pane.flush_paste_burst_if_due();
        assert_eq!(pane.composer().text(), "a", "held char lands as typing");
    }

    #[test]
    fn burst_flushed_image_path_still_becomes_an_image_message() {
        // A burst-pasted image path routes through the SAME pipeline as a
        // bracketed paste: it surfaces as PastedImage, not composer text.
        let path = std::env::temp_dir().join(format!("tui-burst-image-{}.png", std::process::id()));
        std::fs::write(&path, b"\x89PNG\r\n\x1a\n").expect("write fixture image");
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_disable_paste_burst(false); // burst tests re-enable the heuristic
        for c in path.display().to_string().chars() {
            let _ = pane.handle_key(key(KeyCode::Char(c)));
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
        let flushed = pane.flush_paste_burst_if_due();
        std::fs::remove_file(&path).ok();
        assert!(
            matches!(flushed, Some(BottomPaneOutcome::PastedImage(ref p)) if *p == path.display().to_string()),
            "got {flushed:?}"
        );
        assert_eq!(
            pane.composer().text(),
            "",
            "image path never hits the composer"
        );
    }

    fn typ(pane: &mut BottomPane, s: &str) {
        for c in s.chars() {
            let _ = pane.handle_key(key(KeyCode::Char(c)));
        }
    }

    fn buffer_row(buf: &Buffer, y: u16) -> String {
        (buf.area.left()..buf.area.right())
            .map(|x| {
                buf.cell(Position::new(x, y))
                    .map_or(" ", ratatui::buffer::Cell::symbol)
            })
            .collect()
    }

    /// Every row of `buf`, top to bottom (plan Task 5 layout tests).
    fn buffer_rows(buf: &Buffer) -> Vec<String> {
        (buf.area.top()..buf.area.bottom())
            .map(|y| buffer_row(buf, y))
            .collect()
    }

    // ===== Plan Task 5: codex bottom-pane order (status above, composer,
    // footer below) =====

    #[test]
    fn idle_pane_order_is_composer_then_footer() {
        let pane = pane();
        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        let rows: Vec<String> = buffer_rows(&buf);
        // LAST row carries the key hints…
        assert!(
            rows.last().unwrap().trim_start().starts_with("Enter: send"),
            "footer at bottom: {rows:?}"
        );
        // …and the first row is the composer's top padding, NOT a hint row.
        assert!(
            !rows[0].contains("Enter: send"),
            "no hints above the composer: {rows:?}"
        );
        // Composer prompt sits directly above the footer block.
        assert!(
            rows.iter()
                .any(|r| r.starts_with("› ") || r.starts_with('›')),
            "gutter prompt present: {rows:?}"
        );
    }

    #[test]
    fn running_pane_shows_spinner_above_and_no_hints_below() {
        let mut pane = pane();
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "Simmering… (esc to interrupt)".to_string(),
            cost: None,
            compact_percent: None,
            compact_sweep_ms: None,
            retry_message: None,
        });
        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        let rows: Vec<String> = buffer_rows(&buf);
        assert!(
            rows[0].contains("Simmering"),
            "spinner row above the composer: {rows:?}"
        );
        assert!(
            rows[0].starts_with("  "),
            "codex status rows are LIVE_PREFIX_COLS-indented"
        );
    }

    #[test]
    fn planned_tasks_render_above_input_and_agents_below_it() {
        use input_status::{PlanTask, PlanTaskState};

        let mut pane = pane();
        let base_height = pane.desired_height(80);
        pane.set_planned_tasks(vec![
            PlanTask {
                id: Some("1".into()),
                subject: "Inspect layout".into(),
                active_form: None,
                state: PlanTaskState::Completed,
            },
            PlanTask {
                id: Some("2".into()),
                subject: "Build status UI".into(),
                active_form: Some("Building status UI".into()),
                state: PlanTaskState::InProgress,
            },
        ]);
        pane.set_running_agents(vec![RunningAgentStatus {
            awaiting_plan_approval: false,
            id: "a123".into(),
            task_type: "local_agent".into(),
            agent_type: "Explore".into(),
            description: "Mapping event flow".into(),
            status: "running".into(),
            custom_content: None,
        }]);
        assert_eq!(pane.desired_height(80), base_height + 3);

        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        let rows = buffer_rows(&buf);
        let tasks = rows
            .iter()
            .position(|row| row.contains("✔ Inspect layout"))
            .expect("task row");
        let input = rows
            .iter()
            .position(|row| row.starts_with('›'))
            .expect("composer prompt");
        let agent = rows
            .iter()
            .position(|row| row.contains("1 local agent"))
            .expect("agent status");
        assert!(tasks < input, "tasks must be above input: {rows:?}");
        assert!(input < agent, "agents must be below input: {rows:?}");
    }

    #[test]
    fn terminal_height_controls_inline_task_rows() {
        use input_status::{PlanTask, PlanTaskState};

        let mut pane = pane();
        let base_height = pane.desired_height(80);
        pane.set_planned_tasks(
            (0..6)
                .map(|index| PlanTask {
                    id: Some(index.to_string()),
                    subject: format!("Task {index}"),
                    active_form: None,
                    state: PlanTaskState::Pending,
                })
                .collect(),
        );

        pane.set_terminal_rows(10);
        assert_eq!(pane.desired_height(80), base_height);
        pane.set_terminal_rows(11);
        assert_eq!(pane.desired_height(80), base_height + 4);
        pane.set_terminal_rows(18);
        assert_eq!(pane.desired_height(80), base_height + 5);
        pane.set_terminal_rows(19);
        assert_eq!(pane.desired_height(80), base_height + 6);
    }

    #[test]
    fn key_routing_order_active_view_before_completion_before_composer() {
        let mut pane = pane();
        // Completion open: Down navigates the popup, not the composer/history.
        typ(&mut pane, "/");
        assert!(pane.completion().is_some());
        let _ = pane.handle_key(key(KeyCode::Down));
        assert_eq!(pane.completion().unwrap().selected(), 1);
        assert_eq!(pane.composer().text(), "/", "composer untouched");
        // A stacked view covers the completion popup AND the composer.
        pane.show_view(Box::new(StubView::returning(Vec::new())));
        let _ = pane.handle_key(key(KeyCode::Down));
        assert_eq!(
            pane.completion().unwrap().selected(),
            1,
            "view swallowed the key before completion"
        );
        let _ = pane.handle_key(key(KeyCode::Char('x')));
        assert_eq!(pane.composer().text(), "/", "view swallowed typing too");
    }

    #[test]
    fn completion_falls_through_to_composer_so_typing_keeps_filtering() {
        let mut pane = pane();
        typ(&mut pane, "/m");
        let popup = pane.completion().expect("popup open");
        // Prefix matches rank shorter-name first (claude-code comparator).
        assert_eq!(popup.selected_insert(), "/mcp");
        // Tab replaces the whole buffer for a /command.
        let _ = pane.handle_key(key(KeyCode::Tab));
        assert_eq!(pane.composer().text(), "/mcp ");
    }

    #[test]
    fn emoji_shortcode_completion_filters_and_inserts_the_glyph() {
        let mut pane = pane();
        typ(&mut pane, ":hea");
        let popup = pane.completion().expect(":hea opens emoji completion");
        assert!(
            popup
                .items()
                .iter()
                .any(|item| item.label.starts_with(":heart:")),
            "heart shortcode is suggested"
        );

        // Typing the canonical closing colon performs inline replacement
        // immediately, without requiring an extra Enter/Tab.
        typ(&mut pane, "rt:");
        assert_eq!(pane.composer().text(), "❤️");
        assert!(pane.completion().is_none());

        pane.composer.replace_all(":HEART:");
        pane.sync_completion();
        assert_eq!(pane.composer().text(), "❤️");
    }

    #[test]
    fn emoji_shortcode_completion_setting_disables_only_emoji_source() {
        let mut pane = pane();
        pane.set_emoji_completion_enabled(false);
        typ(&mut pane, ":hea");
        assert!(pane.completion().is_none());

        // Other completion sources are not affected by the setting.
        pane.composer.replace_all("/m");
        pane.sync_completion();
        assert!(pane.completion().is_some());
    }

    #[test]
    fn enter_accepts_the_highlighted_completion_and_closes_the_popup() {
        // Regression: selecting a slash command from the popup with Enter must
        // COMMIT the highlighted command into the buffer and CLOSE the popup —
        // not fall through and submit the bare "/" typed so far (baseline
        // iocraft: "Enter always commits the highlighted row outright, overlay
        // closes"). Previously Enter was unhandled by the completion, so it
        // submitted the partial buffer.
        let mut pane = pane();
        typ(&mut pane, "/m");
        assert_eq!(
            pane.completion().expect("popup open").selected_insert(),
            "/mcp"
        );
        let outcome = pane.handle_key(key(KeyCode::Enter));
        assert!(
            matches!(outcome, BottomPaneOutcome::Consumed),
            "Enter must accept the completion (Consumed), not submit: {outcome:?}"
        );
        assert_eq!(
            pane.composer().text(),
            "/mcp ",
            "the highlighted command is committed into the buffer"
        );
        assert!(
            pane.completion().is_none(),
            "the popup closes after an Enter accept, so a second Enter can submit"
        );
    }

    #[test]
    fn bare_slash_opens_completion_listing_the_whole_registry() {
        // Plan Phase 12 step 1: command completion is sourced from the ONE
        // command registry — a bare "/" lists every advertised command in
        // claude-code's alphabetical popup order, and navigation clamps at the
        // list edges (the deliberate LingXi behavior, plan Phase 12 step 4).
        let mut pane = pane();
        typ(&mut pane, "/");
        let first = crate::command::advertised().map(|c| c.name).min().unwrap();
        assert_eq!(
            pane.completion().expect("popup open").selected_insert(),
            first
        );
        // Walk to the last advertised command; further Downs clamp there.
        let total = crate::command::advertised().count();
        for _ in 0..total + 3 {
            let _ = pane.handle_key(key(KeyCode::Down));
        }
        let popup = pane.completion().expect("popup still open");
        assert_eq!(popup.selected(), total - 1, "clamped at the last item");
        let last = crate::command::advertised().map(|c| c.name).max().unwrap();
        assert_eq!(popup.selected_insert(), last);
        // Tab completes the highlighted registry command into the buffer.
        let _ = pane.handle_key(key(KeyCode::Tab));
        assert_eq!(pane.composer().text(), format!("{last} "));
    }

    #[test]
    fn set_registry_commands_refreshes_an_open_command_popup_immediately() {
        let mut pane = pane();
        typ(&mut pane, "/pla");
        let before = pane
            .completion()
            .expect("builtin popup open")
            .selected_insert()
            .to_string();
        pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/plan-z".into(),
            description: "dynamic".into(),
            menu_description: Some("dynamic".into()),
            aliases: vec!["/pz".into()],
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: Vec::new(),
        }]);
        let after = pane
            .completion()
            .expect("popup still open after snapshot swap")
            .items()
            .iter()
            .map(|item| item.insert.clone())
            .collect::<Vec<_>>();
        assert!(
            after.iter().any(|item| {
                item == &client::protocol::text::ClientTextDto::from_utf8("/plan-z")
            }),
            "dynamic registry row missing after refresh: {after:?}"
        );
        assert_ne!(before, "/plan-z");
    }

    #[test]
    fn described_command_argument_hint_appears_only_before_args() {
        let mut builtin_pane = pane();
        typ(&mut builtin_pane, "/model ");
        assert_eq!(
            builtin_pane.command_argument_hint().as_deref(),
            Some("[model]")
        );
        builtin_pane.composer.home();
        assert_eq!(builtin_pane.command_argument_hint(), None);
        builtin_pane.composer.move_right();
        assert_eq!(
            builtin_pane.command_argument_hint().as_deref(),
            Some("[model]")
        );

        let mut described_pane = pane();
        described_pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/model".into(),
            description: "Choose a model".into(),
            menu_description: None,
            aliases: Vec::new(),
            hidden: false,
            builtin: true,
            replaces_builtin: true,
            argument_hint: Some("<choice>".into()),
            argument_names: Vec::new(),
        }]);
        typ(&mut described_pane, "/model ");
        assert_eq!(
            described_pane.command_argument_hint().as_deref(),
            Some("<choice>")
        );
        typ(&mut described_pane, "opus");
        assert_eq!(described_pane.command_argument_hint(), None);

        let mut removed_hint_pane = pane();
        removed_hint_pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/model".into(),
            description: "Choose a model".into(),
            menu_description: None,
            aliases: Vec::new(),
            hidden: false,
            builtin: true,
            replaces_builtin: true,
            argument_hint: None,
            argument_names: Vec::new(),
        }]);
        typ(&mut removed_hint_pane, "/model ");
        assert_eq!(removed_hint_pane.command_argument_hint(), None);

        let mut malformed_source_pane = pane();
        malformed_source_pane.set_registry_commands(vec![RegistrySlashRow {
            name: client::protocol::text::ClientTextDto::from_code_units(vec![
                b'/' as u16,
                b'm' as u16,
                b'o' as u16,
                b'd' as u16,
                b'e' as u16,
                0xd800,
            ]),
            description: "source command".into(),
            menu_description: None,
            aliases: Vec::new(),
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: Some("must not match by replacement".into()),
            argument_names: Vec::new(),
        }]);
        typ(&mut malformed_source_pane, "/mode� ");
        assert_eq!(malformed_source_pane.command_argument_hint(), None);
        assert!(!malformed_source_pane.is_registry_command(&Utf16JsonProjection::from("mode�")));
        assert!(malformed_source_pane
            .is_registry_command(&Utf16JsonProjection::parse(r#""mode\ud800""#).unwrap()));
    }

    #[test]
    fn prompt_argument_hint_advances_after_completed_arguments() {
        let mut prompt_pane = pane();
        prompt_pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/deploy".into(),
            description: "Deploy a target".into(),
            menu_description: None,
            aliases: vec!["/ship".into()],
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: Some("<target>".into()),
            argument_names: vec!["target".into(), "message".into(), "mode".into()],
        }]);
        typ(&mut prompt_pane, "/deploy ");
        assert_eq!(
            prompt_pane.command_argument_hint().as_deref(),
            Some("<target>")
        );
        typ(&mut prompt_pane, "prod ");
        assert_eq!(
            prompt_pane.command_argument_hint().as_deref(),
            Some("[message] [mode]")
        );
        typ(&mut prompt_pane, "\"two words\" ");
        assert_eq!(
            prompt_pane.command_argument_hint().as_deref(),
            Some("[mode]")
        );
        typ(&mut prompt_pane, "fast ");
        assert_eq!(prompt_pane.command_argument_hint(), None);

        let mut alias_pane = pane();
        alias_pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/deploy".into(),
            description: "Deploy a target".into(),
            menu_description: None,
            aliases: vec!["/ship".into()],
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: vec!["target".into(), "mode".into()],
        }]);
        typ(&mut alias_pane, "/ship ");
        assert_eq!(
            alias_pane.command_argument_hint().as_deref(),
            Some("[target] [mode]")
        );
    }

    #[test]
    fn argument_hint_matches_native_name_and_ascii_space_boundaries() {
        let mut pane = pane();
        pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/review".into(),
            description: "Review a change".into(),
            menu_description: None,
            aliases: vec!["/plugin:review.v2_1-0".into(), "/审查".into()],
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: Some("[low|medium|high] [--fix]".into()),
            argument_names: Vec::new(),
        }]);
        for input in ["/review ", "/plugin:review.v2_1-0 "] {
            pane.composer.replace_all(input);
            assert_eq!(
                pane.command_argument_hint().as_deref(),
                Some("[low|medium|high] [--fix]"),
                "{input:?}"
            );
        }
        for input in [
            "/review",
            "/review  ",
            "/review high ",
            "/review\t",
            "/review\t ",
            "/review\n ",
            " /review ",
            "/REVIEW ",
            "/审查 ",
        ] {
            pane.composer.replace_all(input);
            assert_eq!(pane.command_argument_hint(), None, "{input:?}");
        }
    }

    #[test]
    fn review_ghost_hint_is_short_only_for_the_bundled_command() {
        let mut pane = pane();
        let hint = "[low|medium|high|xhigh|max] [--fix] [--comment] [<pr#>|<branch>|<path>] [--include-nits] [--include-pre-existing] [--stack] [--max-findings <n>|all]";
        let mut review = RegistrySlashRow {
            name: "/code-review".into(),
            description: "Review".into(),
            menu_description: None,
            aliases: vec!["/review".into()],
            hidden: false,
            builtin: true,
            replaces_builtin: false,
            argument_hint: Some(hint.into()),
            argument_names: Vec::new(),
        };
        pane.set_registry_commands(vec![review.clone()]);
        for spelling in ["/review ", "/code-review "] {
            pane.composer.replace_all(spelling);
            assert_eq!(
                pane.command_argument_hint().as_deref(),
                Some("[low|medium|high|xhigh|max] [<pr#>|<branch>|<path>]")
            );
        }
        assert!(
            completion_view::command_help("review", pane.registry_commands())
                .unwrap()
                .contains(hint)
        );
        review.builtin = false;
        pane.set_registry_commands(vec![review.clone()]);
        assert_eq!(pane.command_argument_hint().as_deref(), Some(hint));
        review.builtin = true;
        review.argument_hint = Some("[custom]".into());
        pane.set_registry_commands(vec![review]);
        assert_eq!(pane.command_argument_hint().as_deref(), Some("[custom]"));
    }

    #[test]
    fn argument_hint_prefers_canonical_names_over_earlier_aliases() {
        let mut pane = pane();
        let row = |name: &str, aliases: Vec<client::protocol::text::ClientTextDto>, hint: &str| {
            RegistrySlashRow {
                name: name.into(),
                description: client::protocol::text::ClientTextDto::default(),
                menu_description: None,
                aliases,
                hidden: false,
                builtin: false,
                replaces_builtin: false,
                argument_hint: Some(hint.into()),
                argument_names: Vec::new(),
            }
        };
        pane.set_registry_commands(vec![
            row("/other", vec!["/review".into(), "/model".into()], "wrong"),
            row("/review", Vec::new(), "[--fix]"),
        ]);
        pane.composer.replace_all("/review ");
        assert_eq!(pane.command_argument_hint().as_deref(), Some("[--fix]"));
        pane.composer.replace_all("/model ");
        assert_eq!(pane.command_argument_hint().as_deref(), Some("[model]"));
    }

    #[test]
    fn argument_hint_appears_after_completion_with_the_matched_alias() {
        for (code, input, expected) in [
            (KeyCode::Tab, "/z-depl", "/z-deploy "),
            (KeyCode::Enter, "/z-depl", "/z-deploy "),
            (KeyCode::Tab, "/ship-d", "/ship-deploy "),
            (KeyCode::Enter, "/ship-d", "/ship-deploy "),
        ] {
            let mut pane = pane();
            pane.set_registry_commands(vec![RegistrySlashRow {
                name: "/z-deploy".into(),
                description: client::protocol::text::ClientTextDto::default(),
                menu_description: None,
                aliases: vec!["/ship-deploy".into()],
                hidden: false,
                builtin: false,
                replaces_builtin: false,
                argument_hint: Some("<target>".into()),
                argument_names: Vec::new(),
            }]);
            typ(&mut pane, input);
            assert!(matches!(
                pane.handle_key(key(code)),
                BottomPaneOutcome::Consumed
            ));
            assert_eq!(pane.composer.text(), expected);
            assert!(pane.completion().is_none());
            assert_eq!(pane.command_argument_hint().as_deref(), Some("<target>"));
            assert!(matches!(
                pane.handle_key(key(KeyCode::Enter)),
                BottomPaneOutcome::Submitted(ref submitted)
                    if submitted.string_units("") == Some(expected.trim_end().encode_utf16().collect())
            ));
        }
    }

    #[test]
    fn completion_enter_dispatches_exact_name_when_an_alias_shares_its_prefix() {
        let mut pane = pane();
        pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/foo".into(),
            description: client::protocol::text::ClientTextDto::default(),
            menu_description: None,
            aliases: vec!["/foobar".into()],
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: Some("<target>".into()),
            argument_names: Vec::new(),
        }]);
        typ(&mut pane, "/foo");
        assert_eq!(pane.completion().unwrap().selected_insert(), "/foobar");
        assert!(matches!(
            pane.handle_key(key(KeyCode::Enter)),
            BottomPaneOutcome::Submitted(ref submitted)
                if submitted.string_units("") == Some("/foo".encode_utf16().collect())
        ));
    }

    #[test]
    fn argument_hint_counts_slash_arguments_and_preserves_multiline_drafts() {
        let mut pane = pane();
        pane.set_registry_commands(vec![RegistrySlashRow {
            name: "/deploy".into(),
            description: client::protocol::text::ClientTextDto::default(),
            menu_description: None,
            aliases: Vec::new(),
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: vec!["target".into(), "message".into(), "mode".into()],
        }]);
        for (input, expected) in [
            ("/deploy  ", "[target] [message] [mode]"),
            ("/deploy \"two words\" ", "[message] [mode]"),
            ("/deploy *.ts ", "[message] [mode]"),
            // Slash arguments treat punctuation as data and unquoted LF as whitespace.
            ("/deploy prod | ", "[mode]"),
            ("/deploy prod\nnext ", "[mode]"),
            ("/deploy prod \"|\" ", "[mode]"),
            ("/deploy \"prod\nnext\" ", "[message] [mode]"),
        ] {
            pane.composer.replace_all(input);
            assert_eq!(
                pane.command_argument_hint().as_deref(),
                Some(expected),
                "{input:?}"
            );
            assert_eq!(pane.composer.text(), input);
        }
    }

    #[test]
    fn unknown_command_and_empty_file_results_close_the_popup() {
        // Empty results close the popup (BottomPane owns open/close): an
        // unknown /command fragment…
        let mut pane = pane();
        typ(&mut pane, "/m");
        assert!(pane.completion().is_some());
        typ(&mut pane, "z"); // "/mz" matches nothing in the registry
        assert!(pane.completion().is_none(), "no matches → popup closed");
        // …typing on keeps it closed, and Enter falls through as a normal
        // submission (the unknown command is the owner's routing decision).
        assert!(matches!(
            pane.handle_key(key(KeyCode::Enter)),
            BottomPaneOutcome::Submitted(ref p) if p.string_at("") == Some("/mz")
        ));
        // …and an @file fragment with no matching entries.
        let mut pane = super::BottomPane::new(Theme::dark());
        typ(&mut pane, "see @Carg");
        assert!(pane.completion().is_some());
        typ(&mut pane, "zzz"); // "@Cargzzz" matches no file
        assert!(pane.completion().is_none(), "no files → popup closed");
    }

    #[test]
    fn at_file_completion_replaces_token_in_place() {
        let mut pane = pane();
        let directory = tempfile::tempdir().unwrap();
        let manifest = directory.path().join("Cargo.toml");
        std::fs::write(&manifest, "fixture manifest").unwrap();
        typ(
            &mut pane,
            &format!("see @{}/Carg", directory.path().display()),
        );
        assert!(pane.completion().is_some(), "@ token opens file completion");
        let _ = pane.handle_key(key(KeyCode::Tab));
        assert_eq!(
            pane.composer().text(),
            format!("see @{}", manifest.display())
        );
    }

    #[test]
    fn history_recall_via_up_and_down() {
        let mut pane = pane();
        typ(&mut pane, "first");
        assert!(matches!(
            pane.handle_key(key(KeyCode::Enter)),
            BottomPaneOutcome::Submitted(ref p) if p.string_at("") == Some("first")
        ));
        typ(&mut pane, "second");
        let _ = pane.handle_key(key(KeyCode::Enter));
        let _ = pane.handle_key(key(KeyCode::Up));
        assert_eq!(pane.composer().text(), "second");
        let _ = pane.handle_key(key(KeyCode::Up));
        assert_eq!(pane.composer().text(), "first");
        let _ = pane.handle_key(key(KeyCode::Down));
        assert_eq!(pane.composer().text(), "second");
    }

    #[test]
    fn take_submission_state_trims_and_ignores_blank() {
        let mut pane = pane();
        assert!(pane.composer_is_empty());
        assert_eq!(pane.take_submission_state(), None);
        typ(&mut pane, "   ");
        assert_eq!(pane.take_submission_state(), None, "blank stays put");
        assert_eq!(pane.composer().text(), "   ", "blank buffer untouched");
        let mut pane = super::BottomPane::new(Theme::dark());
        typ(&mut pane, "  hi there  ");
        assert_eq!(
            pane.take_submission_state()
                .and_then(|value| value.string_at("").map(str::to_owned))
                .as_deref(),
            Some("hi there")
        );
        assert!(pane.composer_is_empty());
        // The submission was pushed to history.
        let _ = pane.handle_key(key(KeyCode::Up));
        assert_eq!(pane.composer().text(), "  hi there  ");
    }

    #[test]
    fn submitted_source_retains_isolated_surrogate_units() {
        let mut pane = pane();
        let units = vec![
            b'/' as u16,
            b'c' as u16,
            b'm' as u16,
            b'd' as u16,
            0xd800,
            b' ' as u16,
            b'x' as u16,
            0xdfff,
        ];
        pane.composer.replace_all_source_units(&units);
        let Some(submitted) = pane.take_submission_state() else {
            panic!("expected source submission");
        };
        assert_eq!(submitted.string_units(""), Some(units));
    }

    #[test]
    fn registry_completion_inserts_and_submits_the_exact_source_name() {
        let mut pane = pane();
        let name = vec![b'/' as u16, b'c' as u16, b'm' as u16, b'd' as u16, 0xd800];
        pane.set_registry_commands(vec![RegistrySlashRow {
            name: client::protocol::text::ClientTextDto::from_code_units(name.clone()),
            description: "source command".into(),
            menu_description: None,
            aliases: Vec::new(),
            hidden: false,
            builtin: false,
            replaces_builtin: false,
            argument_hint: None,
            argument_names: Vec::new(),
        }]);
        typ(&mut pane, "/cm");

        assert!(matches!(
            pane.handle_key(key(KeyCode::Tab)),
            BottomPaneOutcome::Consumed
        ));
        let mut completed = name.clone();
        completed.push(b' ' as u16);
        assert_eq!(pane.composer().source_units(), completed);

        let BottomPaneOutcome::Submitted(submitted) = pane.handle_key(key(KeyCode::Enter)) else {
            panic!("the exact highlighted source command should submit");
        };
        assert_eq!(submitted.string_units(""), Some(name));
    }

    #[test]
    fn clear_rebinds_prompt_history_after_live_submissions() {
        let home = tempfile::tempdir().unwrap();
        let project = home.path().join("project");
        let old = std::sync::Arc::new(session::prompt_history::PromptHistoryStore::new(
            home.path(),
            &project,
            Some("old-session".into()),
        ));
        let mut pane = super::BottomPane::new(Theme::dark());
        pane.set_prompt_history_store(old.clone());
        typ(&mut pane, "old prompt");
        assert_eq!(
            pane.take_submission_state()
                .and_then(|value| value.string_at("").map(str::to_owned))
                .as_deref(),
            Some("old prompt")
        );
        assert!(old.flush());
        let new = std::sync::Arc::new(session::prompt_history::PromptHistoryStore::new(
            home.path(),
            &project,
            Some("new-session".into()),
        ));
        pane.reset_prompt_history_store(new.clone());
        typ(&mut pane, "new prompt");
        assert_eq!(
            pane.take_submission_state()
                .and_then(|value| value.string_at("").map(str::to_owned))
                .as_deref(),
            Some("new prompt")
        );
        assert!(new.flush());
        let rows: Vec<serde_json::Value> =
            std::fs::read_to_string(home.path().join("history.jsonl"))
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["sessionId"], "old-session");
        assert_eq!(rows[1]["sessionId"], "new-session");
        assert_eq!(rows[1]["display"], "new prompt");
    }

    #[test]
    fn prompt_history_store_persists_and_seeds_recall() {
        let dir = tempfile::tempdir().unwrap();
        let project = std::path::Path::new("/proj/history-test");
        let store = std::sync::Arc::new(session::prompt_history::PromptHistoryStore::new(
            dir.path(),
            project,
            Some("s-1".into()),
        ));
        let mut pane = super::BottomPane::new(Theme::dark());
        pane.set_prompt_history_store(store.clone());
        typ(&mut pane, "persisted prompt");
        assert_eq!(
            pane.take_submission_state()
                .and_then(|value| value.string_at("").map(str::to_owned))
                .as_deref(),
            Some("persisted prompt")
        );
        // The submit spawned a background flush; a direct flush serializes
        // behind it (the store's single-flight gate) so the row is on disk
        // exactly once afterwards.
        assert!(store.flush());
        let raw = std::fs::read_to_string(dir.path().join("history.jsonl")).unwrap();
        assert_eq!(raw.lines().count(), 1);
        assert!(raw.contains("\"display\":\"persisted prompt\""));

        // A NEW session's pane seeds its up-arrow recall from the store.
        let fresh = std::sync::Arc::new(session::prompt_history::PromptHistoryStore::new(
            dir.path(),
            project,
            Some("s-2".into()),
        ));
        let mut pane2 = super::BottomPane::new(Theme::dark());
        pane2.set_prompt_history_store(fresh);
        let _ = pane2.handle_key(key(KeyCode::Up));
        assert_eq!(pane2.composer().text(), "persisted prompt");
    }

    #[test]
    fn vim_routing_normal_mode_edits_and_enter_submits() {
        let mut pane = pane();
        assert!(!pane.vim_enabled());
        assert!(pane.toggle_vim());
        typ(&mut pane, "hello");
        // Esc → Normal mode (consumed by vim; NOT a Quit outcome).
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::Consumed
        ));
        // `0` + `x` edit instead of typing.
        let _ = pane.handle_key(key(KeyCode::Char('0')));
        let _ = pane.handle_key(key(KeyCode::Char('x')));
        assert_eq!(pane.composer().text(), "ello");
        // Normal-mode Enter submits through the same take path.
        assert!(matches!(
            pane.handle_key(key(KeyCode::Enter)),
            BottomPaneOutcome::Submitted(ref p) if p.string_at("") == Some("ello")
        ));
        assert!(!pane.toggle_vim(), "second toggle disables vim");
    }

    #[test]
    fn vim_insert_mode_remap_jj_to_escape_enters_normal_without_typing_jj() {
        let mut pane = pane();
        pane.set_vim_insert_mode_remaps(std::collections::BTreeMap::from([(
            "jj".to_string(),
            "<Esc>".to_string(),
        )]));
        assert!(pane.toggle_vim());
        typ(&mut pane, "abc");

        assert!(matches!(
            pane.handle_key(key(KeyCode::Char('j'))),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(pane.composer().text(), "abc");
        assert_eq!(pane.vim_mode_label(), Some("INSERT"));

        assert!(matches!(
            pane.handle_key(key(KeyCode::Char('j'))),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(pane.composer().text(), "abc");
        assert_eq!(pane.vim_mode_label(), Some("NORMAL"));
    }

    #[test]
    fn vim_insert_mode_remap_mismatch_flushes_pending_text() {
        let mut pane = pane();
        pane.set_vim_insert_mode_remaps(std::collections::BTreeMap::from([(
            "jj".to_string(),
            "<Esc>".to_string(),
        )]));
        assert!(pane.toggle_vim());

        let _ = pane.handle_key(key(KeyCode::Char('j')));
        let _ = pane.handle_key(key(KeyCode::Char('x')));

        assert_eq!(pane.composer().text(), "jx");
        assert_eq!(pane.vim_mode_label(), Some("INSERT"));
    }

    #[test]
    fn vim_insert_mode_remap_non_esc_target_is_dropped_and_types_literally() {
        // CC's GGy keeps only `<esc>` targets. A legacy `"Escape"` target must
        // never register as a prefix: "jj" is typed literally, no mode change.
        let mut pane = pane();
        pane.set_vim_insert_mode_remaps(std::collections::BTreeMap::from([(
            "jj".to_string(),
            "Escape".to_string(),
        )]));
        assert!(pane.toggle_vim());

        let _ = pane.handle_key(key(KeyCode::Char('j')));
        let _ = pane.handle_key(key(KeyCode::Char('j')));

        assert_eq!(pane.composer().text(), "jj");
        assert_eq!(pane.vim_mode_label(), Some("INSERT"));
    }

    #[test]
    fn empty_prompt_esc_double_press_opens_rewind_and_ctrl_o_toggles_verbose_via_owner() {
        let mut pane = pane();
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::Consumed
        ));
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::OpenRewindPicker
        ));
        assert!(matches!(
            pane.handle_key(KeyEvent::new(KeyCode::Char('o'), KeyModifiers::CONTROL)),
            BottomPaneOutcome::ToggleVerbose
        ));
    }

    #[test]
    fn non_escape_keys_disarm_the_idle_rewind_chord_and_nonempty_esc_still_quits() {
        let mut pane = pane();
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::Consumed
        ));
        assert!(matches!(
            pane.handle_key(key(KeyCode::Char('h'))),
            BottomPaneOutcome::Consumed
        ));
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::Quit
        ));
    }

    #[test]
    fn ctrl_c_interrupts_when_running_and_arms_then_quits_when_idle() {
        let mut pane = pane();
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "Working…".to_string(),
            cost: None,
            compact_percent: None,
            compact_sweep_ms: None,
            retry_message: None,
        });
        assert!(matches!(
            pane.handle_key(ctrl_c),
            BottomPaneOutcome::Interrupt
        ));
        assert!(
            !pane.ctrl_c_armed(),
            "interrupt does not arm the quit chord"
        );
        pane.set_task_running(BottomPaneStatus::default());
        assert!(matches!(
            pane.handle_key(ctrl_c),
            BottomPaneOutcome::Consumed
        ));
        assert!(pane.ctrl_c_armed());
        assert!(matches!(pane.handle_key(ctrl_c), BottomPaneOutcome::Quit));
    }

    #[test]
    fn esc_interrupts_when_running_and_quits_when_idle() {
        let mut pane = pane();
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "✻ Working… (1s · esc to interrupt)".to_string(),
            cost: None,
            compact_percent: None,
            compact_sweep_ms: None,
            retry_message: None,
        });
        // Running + no local surface: Esc surfaces the interrupt intent (the
        // spinner's "esc to interrupt" hint), never Quit.
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::Interrupt
        ));
        assert!(
            !pane.ctrl_c_armed(),
            "interrupt does not arm the quit chord"
        );
        // Idle again: Esc arms, then the second press opens the rewind chord.
        pane.set_task_running(BottomPaneStatus::default());
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::Consumed
        ));
        assert!(matches!(
            pane.handle_key(key(KeyCode::Esc)),
            BottomPaneOutcome::OpenRewindPicker
        ));
    }

    #[test]
    fn any_other_key_disarms_the_ctrl_c_quit_chord() {
        let mut pane = pane();
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        let _ = pane.handle_key(ctrl_c);
        assert!(pane.ctrl_c_armed());
        let _ = pane.handle_key(key(KeyCode::Char('h')));
        assert!(!pane.ctrl_c_armed());
        assert!(matches!(
            pane.handle_key(ctrl_c),
            BottomPaneOutcome::Consumed
        ));
    }

    #[test]
    fn paste_inserts_text_and_routes_image_paths_to_the_owner() {
        let mut pane = pane();
        typ(&mut pane, "pre ");
        assert!(matches!(
            pane.handle_paste("hello world"),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(pane.composer().text(), "pre hello world");
        // A non-existent image path is plain text.
        assert!(matches!(
            pane.handle_paste("/no/such/file.png"),
            BottomPaneOutcome::Consumed
        ));
        // An existing image file surfaces as PastedImage (trimmed).
        let path =
            std::env::temp_dir().join(format!("tui-rata-pane-paste-{}.png", std::process::id()));
        std::fs::write(&path, b"\x89PNG\r\n\x1a\n").expect("write fixture image");
        let before = pane.composer().text();
        let outcome = pane.handle_paste(&format!(" {} ", path.display()));
        std::fs::remove_file(&path).ok();
        assert!(matches!(
            outcome,
            BottomPaneOutcome::PastedImage(ref p) if *p == path.display().to_string()
        ));
        assert_eq!(pane.composer().text(), before, "image paste skips composer");
    }

    #[test]
    fn render_cjk_cursor_uses_display_columns_below_the_status_row() {
        let mut pane = pane();
        typ(&mut pane, "你好");
        let area = Rect::new(0, 0, 80, pane.desired_height(80).max(4));
        // x = gutter inner.x(2) + two wide chars × 2 columns = 6; y = the
        // composer's top padding (1) — idle has no leading status row now
        // (it moved below the composer as the footer).
        assert_eq!(pane.cursor_pos(area), Some((6, 1)));
    }

    #[test]
    fn render_multiline_composer_scrolls_to_keep_cursor_visible() {
        let mut pane = pane();
        typ(&mut pane, "l0");
        for i in 1..8 {
            let _ = pane.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT));
            typ(&mut pane, &format!("l{i}"));
        }
        // 8 content lines clamp at MAX_VISIBLE_LINES: 6 + 2 + 1(footer) = 9 rows.
        assert_eq!(pane.desired_height(80), 9);
        let area = Rect::new(0, 0, 80, 9);
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        // The composer scrolled so l7 (cursor row) is the bottom visible
        // content row: l2..l7 fill the 6 content rows. The `›` gutter prompt
        // is pinned to the top visible row (l2 here); the footer hints are
        // pinned to the LAST row, below the composer.
        assert!(buffer_row(&buf, 8).contains("Enter: send"));
        assert!(
            buffer_row(&buf, 1).starts_with("› l2"),
            "{}",
            buffer_row(&buf, 1)
        );
        assert!(
            buffer_row(&buf, 6).starts_with("  l7"),
            "{}",
            buffer_row(&buf, 6)
        );
        let (x, y) = pane.cursor_pos(area).expect("composer cursor");
        assert_eq!((x, y), (4, 6), "cursor on the bottom visible content row");
    }

    #[test]
    fn queued_input_preview_seam_grows_the_pane_and_renders_between_status_and_composer() {
        let mut pane = pane();
        assert_eq!(pane.desired_height(80), 4, "empty preview adds no rows");
        pane.set_queued_messages(vec!["queued draft".to_string()]);
        assert_eq!(pane.desired_height(80), 6, "header + 1 queued row");
        let area = Rect::new(0, 0, 80, 6);
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        // Idle has no leading status row: the preview is first now.
        assert!(
            buffer_row(&buf, 0).starts_with("Queued messages:"),
            "preview first"
        );
        assert!(buffer_row(&buf, 1).starts_with("  ↳ queued draft"));
        // Row 2 is the composer's top padding (no border glyph); the `›`
        // gutter prompt renders on row 3, the first content row.
        assert!(
            buffer_row(&buf, 3).starts_with('›'),
            "composer prompt below preview: {}",
            buffer_row(&buf, 3)
        );
        // The footer hints are pinned to the last row, below the composer.
        assert!(buffer_row(&buf, 5).contains("Enter: send"), "footer last");
        // Cursor moves down with the composer: top padding row is now y=2.
        assert_eq!(pane.cursor_pos(area), Some((2, 3)));
    }

    #[test]
    fn reconnect_details_wrap_without_overlapping_the_composer() {
        use crate::renderable::Renderable;
        let mut pane = BottomPane::new(Theme::dark());
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "⌁ Reconnecting 1/5".into(),
            retry_message: Some("stream disconnected before completion: transport error".into()),
            ..Default::default()
        });
        for width in [24, 80] {
            let area = Rect::new(0, 0, width, pane.desired_height(width));
            let mut buf = Buffer::empty(area);
            pane.render(area, &mut buf);
            let rendered = (0..area.height)
                .map(|y| (0..width).map(|x| buf[(x, y)].symbol()).collect::<String>())
                .collect::<Vec<_>>()
                .join("\n");
            assert!(rendered.contains("Reconnecting 1/5"), "{rendered}");
            assert!(rendered.contains("stream disconnected"), "{rendered}");
            assert!(rendered.contains("transport error"), "{rendered}");
            assert!(pane.status_rows(width) >= 2);
        }
    }

    #[test]
    fn status_line_variants_running_armed_and_vim_label() {
        let mut pane = pane();
        // Running: the spinner + Ctrl-C hint sits on the FIRST row (the
        // status indicator above the composer) — unaffected by the reorder.
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "✻ Working… (3s · esc to interrupt)".to_string(),
            cost: None,
            compact_percent: None,
            compact_sweep_ms: None,
            retry_message: None,
        });
        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        assert!(buffer_row(&buf, 0).contains("esc to interrupt"));
        assert!(buffer_row(&buf, 0).contains("Ctrl-C: cancel"));

        // Idle variants all live in the footer now — the LAST row.
        pane.set_task_running(BottomPaneStatus::default());
        let _ = pane.handle_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL));
        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        assert!(buffer_row(&buf, area.height - 1).contains("Press Ctrl-C again to exit"));

        // Vim label prefixes the idle hints once enabled ('c' above disarmed…
        // actually ctrl-c armed; type to disarm, then enable vim).
        let _ = pane.handle_key(key(KeyCode::Backspace));
        assert!(pane.toggle_vim());
        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        assert!(
            buffer_row(&buf, area.height - 1).contains("[INSERT]"),
            "{}",
            buffer_row(&buf, area.height - 1)
        );

        pane.set_verbose(true);
        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        assert!(buffer_row(&buf, area.height - 1).contains("Ctrl-O: collapse"));
    }

    // ===== Fix round 1: cost suffix + context-pressure banner row =====

    #[test]
    fn status_row_appends_the_owner_fed_cost_dim_suffix() {
        let mut pane = pane();
        // Idle hints now live in the footer (the LAST row); it carries the
        // cost once known. Width 90 (not 80): the footer's 2-column indent
        // (`FOOTER_INDENT_COLS`) pushes this exact hint+cost combination past
        // 80 columns, clipping the cost suffix — an unrelated width edge
        // case, not what this test checks.
        pane.set_task_running(BottomPaneStatus {
            running: false,
            text: String::new(),
            cost: Some("$0.0123".to_string()),
            compact_percent: None,
            compact_sweep_ms: None,
            retry_message: None,
        });
        let area = Rect::new(0, 0, 90, pane.desired_height(90));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        let row = buffer_row(&buf, area.height - 1);
        assert!(
            row.contains("Enter: send") && row.contains("·  $0.0123"),
            "{row}"
        );
        // Running spinner row (still the FIRST row) keeps it too, after the
        // cancel hint.
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "✻ Working… (3s · esc to interrupt)".to_string(),
            cost: Some("$0.0123".to_string()),
            compact_percent: None,
            compact_sweep_ms: None,
            retry_message: None,
        });
        let area = Rect::new(0, 0, 90, pane.desired_height(90));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        let row = buffer_row(&buf, 0);
        assert!(
            row.contains("Ctrl-C: cancel") && row.contains("·  $0.0123"),
            "{row}"
        );
    }

    #[test]
    fn compacting_status_renders_message_line_plus_pill_progress_bar() {
        let mut pane = pane();
        // A forced compaction at ~4s → 4% (claude-code `nGd`). The status zone
        // becomes 2 rows: `Compacting conversation…` then the pill bar + `4%`.
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "· Compacting conversation\u{2026}".to_string(),
            cost: Some("$0.0123".to_string()),
            compact_percent: Some(4),
            compact_sweep_ms: Some(450),
            retry_message: None,
        });
        let area = Rect::new(0, 0, 90, pane.desired_height(90));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        // Row 0: the message, indented, WITHOUT the interrupt/cancel hint or
        // the cost suffix (both suppressed during compaction).
        let row0 = buffer_row(&buf, 0);
        let line = pane.status_indicator_line();
        assert!(!line.spans[2].content.is_empty());
        assert_eq!(
            line.spans[2].style.fg,
            Some(crate::style_adapter::to_ratatui(pane.theme.text))
        );
        assert!(
            row0.contains("Compacting conversation")
                && !row0.contains("esc to interrupt")
                && !row0.contains("$0.0123"),
            "message row: {row0:?}"
        );
        // Row 1: the pill bar (filled ▰ then hollow ▱) and the `4%` label.
        // width = min(40, 90-8) = 40; filled = round(0.04*40) = 2.
        let row1 = buffer_row(&buf, 1);
        assert!(
            row1.contains('\u{25B0}') && row1.contains('\u{25B1}') && row1.contains("4%"),
            "bar row: {row1:?}"
        );
        assert_eq!(
            row1.matches('\u{25B0}').count(),
            2,
            "two filled cells at 4%: {row1:?}"
        );
    }

    #[test]
    fn compacting_status_hides_bar_on_a_narrow_terminal() {
        let mut pane = pane();
        pane.set_task_running(BottomPaneStatus {
            running: true,
            text: "· Compacting conversation\u{2026}".to_string(),
            cost: None,
            // cols=15 → compact_bar_width None → message-only (1 row).
            compact_percent: Some(10),
            compact_sweep_ms: Some(0),
            retry_message: None,
        });
        let area = Rect::new(0, 0, 15, pane.desired_height(15));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        assert!(
            buffer_row(&buf, 0).contains("Compacting"),
            "message still shows"
        );
        // No bar row: row 1 carries no pill glyphs.
        assert!(
            !buffer_row(&buf, 1).contains('\u{25B0}'),
            "no bar on narrow terminal: {:?}",
            buffer_row(&buf, 1)
        );
    }

    #[test]
    fn context_pressure_banner_takes_one_row_between_status_and_composer() {
        let mut pane = pane();
        let without = pane.desired_height(80);
        pane.set_context_pressure(Some(lingxi_core::host::ContextPressureBanner {
            text: "Context left until auto-compact: 8%".to_string(),
            level: lingxi_core::host::ContextPressureLevel::Dim,
        }));
        assert_eq!(pane.desired_height(80), without + 1, "banner adds one row");
        let area = Rect::new(0, 0, 80, pane.desired_height(80));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        // Idle has no leading status row: the banner is first now.
        assert!(
            buffer_row(&buf, 0).contains("Context left until auto-compact: 8%"),
            "banner row first: {}",
            buffer_row(&buf, 0)
        );
        // Row 1 is the composer's top padding (no border glyph); the `›`
        // gutter prompt renders on row 2, the first content row below it.
        assert!(
            buffer_row(&buf, 2).starts_with('›'),
            "composer prompt below the banner: {}",
            buffer_row(&buf, 2)
        );
        // The footer hints are pinned to the last row, below the composer.
        assert!(buffer_row(&buf, 4).contains("Enter: send"), "footer last");
        // The composer cursor tracks the shifted composer zone.
        assert_eq!(pane.cursor_pos(area).map(|(_, y)| y), Some(2));
        // Clearing removes the row and restores the height.
        pane.set_context_pressure(None);
        assert_eq!(pane.desired_height(80), without);
    }

    // ===== Plan Phase 13: completion popup layout (steps 1 + 3) =====

    #[test]
    fn completion_desired_height_tracks_the_popup_row_count() {
        let mut pane = pane();
        // Bare "/" lists the whole registry: 6 visible rows + 2 borders = 8
        // popup rows, REPLACING the footer below the composer (3 rows).
        typ(&mut pane, "/");
        assert!(pane.completion().is_some());
        assert_eq!(pane.desired_height(80), 11, "composer 3 + full popup 8");
        // "/memo" narrows to a single item (/memory): the pane shrinks with
        // the popup (1 + 2 borders = 3 popup rows) instead of keeping a
        // fixed +8.
        typ(&mut pane, "memo");
        assert_eq!(pane.completion().unwrap().desired_height(), 3);
        assert_eq!(pane.desired_height(80), 6, "composer 3 + filtered popup 3");
    }

    #[test]
    fn completion_popup_items_and_composer_occupy_disjoint_rows() {
        // Codex order (plan Task 5): the composer comes FIRST, then the
        // completion popup occupies the below-composer slot exactly like
        // codex's `ActivePopup` replaces the footer — no hint row survives
        // while the popup is open.
        let mut pane = pane();
        typ(&mut pane, "/");
        let height = pane.desired_height(80);
        assert_eq!(height, 11);
        let area = Rect::new(0, 0, 80, height);
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        // Rows 0..=2: the composer (top padding, prompt, bottom padding) —
        // disjoint from the popup below it, no overlap.
        assert!(
            !buffer_row(&buf, 0).contains('┌'),
            "composer top padding has no border: {}",
            buffer_row(&buf, 0)
        );
        assert!(
            buffer_row(&buf, 1).starts_with("› /"),
            "prompt row: {}",
            buffer_row(&buf, 1)
        );
        assert!(
            !buffer_row(&buf, 2).contains('└'),
            "composer bottom padding has no border: {}",
            buffer_row(&buf, 2)
        );
        // Rows 3..=10: the popup box with its 6-item window fully visible,
        // directly beneath the composer.
        assert!(buffer_row(&buf, 3).contains("Complete"), "popup title row");
        assert!(
            buffer_row(&buf, 4).contains("› /add-dir"),
            "first item highlighted: {}",
            buffer_row(&buf, 4)
        );
        // Check the window size independently of the advertised command order.
        assert!(
            buffer_row(&buf, 9).starts_with("│  /"),
            "sixth item visible: {}",
            buffer_row(&buf, 9)
        );
        assert!(
            buffer_row(&buf, 10).starts_with('└'),
            "popup bottom border: {}",
            buffer_row(&buf, 10)
        );
        // The cursor sits on the composer's prompt row, after the "/".
        assert_eq!(pane.cursor_pos(area), Some((3, 1)));
    }

    #[test]
    fn only_the_top_stacked_view_paints_so_a_narrow_child_hides_its_wider_parent() {
        // Regression (reported /connect bug): opening the narrow key-entry
        // view over the wider provider picker painted BOTH modals — the
        // picker's border and row text bled out around the centered key box
        // (each view Clears only its own rect). Only the active (top) view may
        // paint; the covered parent must be fully hidden.
        let mut pane = pane();
        pane.show_connect_picker(
            [("openrouter".to_string(), "api_key".to_string())]
                .into_iter()
                .collect(),
            std::collections::BTreeMap::new(),
        );
        // openrouter is single-method (api_key): Enter opens the key-entry
        // child straight on top of the picker.
        let _ = pane.handle_key(key(KeyCode::Enter));
        assert_eq!(pane.view_stack().len(), 2, "picker + key-entry stacked");
        let area = Rect::new(0, 0, 80, pane.desired_height(80).max(14));
        let mut buf = Buffer::empty(area);
        pane.render(area, &mut buf);
        let text = buffer_rows(&buf).join("\n");
        assert!(
            text.contains("Connect OpenRouter"),
            "the active key-entry view paints: {text}"
        );
        assert!(
            !text.contains("Connect a provider"),
            "the covered picker must NOT bleed through around the child: {text}"
        );
    }

    #[test]
    fn text_entry_modal_owns_the_cursor_and_paste_while_a_list_modal_leaves_them_on_the_composer() {
        // Regression (reported /connect bugs): (1) the key-entry cursor stayed
        // on the composer instead of moving into the field, and (2) ⌘V did
        // nothing. A text-entry modal now claims the cursor (bar style) AND
        // routes pastes into the field; a list modal (the picker) claims
        // neither, so the composer keeps the cursor exactly as before.
        let area = Rect::new(0, 0, 80, 20);
        let mut pane = pane();
        typ(&mut pane, "hi");
        let composer_cursor = pane.cursor_pos(area);
        // List modal: cursor stays on the composer, default shape.
        pane.show_connect_picker(
            [("openrouter".to_string(), "api_key".to_string())]
                .into_iter()
                .collect(),
            std::collections::BTreeMap::new(),
        );
        assert_eq!(
            pane.cursor_pos(area),
            composer_cursor,
            "a list modal leaves the cursor on the composer"
        );
        assert!(matches!(
            pane.cursor_style(area),
            SetCursorStyle::DefaultUserShape
        ));
        // Enter opens the key-entry child: the cursor moves into the field.
        let _ = pane.handle_key(key(KeyCode::Enter));
        let field_cursor = pane
            .cursor_pos(area)
            .expect("the key field claims a cursor");
        assert_ne!(
            Some(field_cursor),
            composer_cursor,
            "the cursor moved into the key field"
        );
        assert!(matches!(pane.cursor_style(area), SetCursorStyle::SteadyBar));
        // ⌘V routes into the field (not swallowed); Enter then stores the key.
        let _ = pane.handle_paste("sk-or-v1-pasted");
        let outcome = pane.handle_key(key(KeyCode::Enter));
        assert!(
            matches!(outcome, BottomPaneOutcome::RunConnectAction(_)),
            "paste + Enter reaches the store-key effect: {outcome:?}"
        );
    }

    #[test]
    fn connect_action_preserves_a_parent_view_beneath_connect_children() {
        let mut stack = ViewStack::new();
        stack.push(Box::new(agents_view::AgentsView::new(
            AgentsSnapshot {
                rows: vec![AgentsPaneRow {
                    session_id: "11111111-1111-4111-8111-111111111111".into(),
                    name: "agent".into(),
                    state: "working".into(),
                    kind: "background".into(),
                    cwd: "/repo".into(),
                    status: Some("busy".into()),
                    waiting_for: None,
                    detail: None,
                    model: None,
                    tokens: None,
                    tool_calls: None,
                    started_at_ms: Some(1),
                }],
            },
            Theme::dark(),
        )));
        let open = stack.apply(ViewOutcome::RunCommand(CommandAction::OpenConnectPicker));
        assert!(matches!(
            open,
            ViewOutcome::RunCommand(CommandAction::OpenConnectPicker)
        ));
        assert_eq!(stack.len(), 1, "opening connect must retain agents parent");
        stack.push(Box::new(connect_picker_view::ConnectPickerView::new(
            [("openrouter".to_string(), "api_key".to_string())]
                .into_iter()
                .collect(),
            std::collections::BTreeMap::new(),
        )));
        assert_eq!(stack.len(), 2);

        let outcome = stack.apply(ViewOutcome::RunConnectAction(ConnectAction::OAuth {
            provider_id: "anthropic".to_string(),
        }));

        assert!(matches!(outcome, ViewOutcome::RunConnectAction(_)));
        assert_eq!(stack.len(), 1, "agents parent should survive");
        assert!(stack.contains::<agents_view::AgentsView>());
    }

    // ===== Plan Phase 13 step 4: cursor containment =====

    #[test]
    fn cursor_claim_is_contained_or_hidden_at_tiny_pane_heights() {
        let mut pane = pane();
        typ(&mut pane, "hello");
        for height in 1..=4u16 {
            let area = Rect::new(0, 0, 80, height);
            match pane.cursor_pos(area) {
                None => {} // hidden is always safe
                Some((x, y)) => {
                    assert!(
                        x < area.right() && y < area.bottom(),
                        "cursor ({x},{y}) escapes the {height}-row pane"
                    );
                }
            }
        }
        // At the degenerate 2-row height the composer has no content row at
        // all: the cursor must be hidden, never parked outside the box.
        assert_eq!(pane.cursor_pos(Rect::new(0, 0, 80, 2)), None);
        // At the full idle height it is claimed inside the composer (idle has
        // no leading status row now, so the composer's top padding is row 0).
        assert_eq!(pane.cursor_pos(Rect::new(0, 0, 80, 4)), Some((7, 1)));
    }

    // ===== ←-on-empty gesture =====

    fn k(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    /// The plain case: ← on a composer that has simply been empty opens the
    /// agents view on the FIRST press.
    #[test]
    fn left_on_a_long_empty_composer_opens_the_agents_view() {
        let mut p = pane();
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::OpenAgentsView
        ));
    }

    #[test]
    fn attached_left_confirmation_detaches_without_opening_or_stopping() {
        let mut p = pane();
        p.set_left_arrow_opens_agents(false);
        p.set_attached_background_session(true);

        // First press always arms the attached-session confirmation.
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(
            p.left_arrow_hint(),
            Some(tui_core::left_arrow_gesture::BACK_TO_AGENTS_CONFIRM_HINT)
        );

        // Pass the attach arm's 150ms minimum dwell, then confirm. The only
        // effect is the controller-level Detach intent.
        p.left_arrow_epoch = Instant::now() - std::time::Duration::from_millis(500);
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Detach
        ));
        assert!(p.is_attached_background_session());
    }

    /// ← on a NON-empty composer is an ordinary cursor move, never the
    /// gesture — this is the case the whole feature must not break.
    #[test]
    fn left_on_a_non_empty_composer_moves_the_cursor() {
        let mut p = pane();
        p.handle_key(k(KeyCode::Char('h')));
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Consumed
        ));
    }

    /// The guard in action: backspacing the last character and tapping ←
    /// must NOT open anything. The first press only arms and shows the hint;
    /// the second fires.
    #[test]
    fn left_right_after_deleting_the_last_char_arms_before_firing() {
        let mut p = pane();
        p.handle_key(k(KeyCode::Char('h')));
        p.handle_key(k(KeyCode::Backspace));

        // Armed: consumed, no view, hint showing.
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(
            p.left_arrow_hint(),
            Some(tui_core::left_arrow_gesture::OPEN_AGENTS_CONFIRM_HINT)
        );

        // Synthetic keystrokes all land in the same millisecond, which the
        // engine correctly reads as key repeat (a real user cannot press twice
        // in under 1ms). Rewind the pane's monotonic epoch to simulate the
        // elapsed time instead of poking the state machine.
        p.left_arrow_epoch = Instant::now() - std::time::Duration::from_millis(1_500);
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::OpenAgentsView
        ));
        assert_eq!(p.left_arrow_hint(), None, "firing takes the hint down");
    }

    /// Pressing anything else disarms: the user moved on, so a later ← starts
    /// the confirmation over instead of firing on a stale one.
    #[test]
    fn another_key_disarms_the_gesture() {
        let mut p = pane();
        p.handle_key(k(KeyCode::Char('h')));
        p.handle_key(k(KeyCode::Backspace));
        p.handle_key(k(KeyCode::Left));
        assert!(p.left_arrow_hint().is_some());

        p.handle_key(k(KeyCode::Right));
        assert_eq!(p.left_arrow_hint(), None, "the hint is taken down");
        assert_eq!(p.left_arrow.armed_at_ms, 0, "and the gesture is disarmed");
    }

    /// Shift+← is a selection gesture, not the agents gesture.
    #[test]
    fn shift_left_is_never_the_gesture() {
        let mut p = pane();
        let shift_left = KeyEvent::new(KeyCode::Left, KeyModifiers::SHIFT);
        assert!(matches!(
            p.handle_key(shift_left),
            BottomPaneOutcome::Consumed
        ));
    }

    /// The armed footer hint really renders, and it is the byte-exact copy.
    #[test]
    fn the_armed_hint_renders_in_the_footer() {
        let mut p = pane();
        p.handle_key(k(KeyCode::Char('h')));
        p.handle_key(k(KeyCode::Backspace));
        p.handle_key(k(KeyCode::Left));

        let props = p.footer_props();
        assert!(matches!(
            props.mode,
            footer::FooterMode::LeftArrowReminder(h) if h == "Press \u{2190} again to open agents"
        ));
    }

    /// `leftArrowOpensAgents: false` (claude's `kCt` gate) removes the gesture
    /// entirely: ← on an empty composer is an ordinary cursor move and never
    /// arms, hints, or opens the agents view — even on the guarded
    /// edit-to-empty path.
    #[test]
    fn the_setting_disables_the_gesture_entirely() {
        let mut p = pane();
        p.set_left_arrow_opens_agents(false);
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(p.left_arrow_hint(), None);
        p.handle_key(k(KeyCode::Char('h')));
        p.handle_key(k(KeyCode::Backspace));
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Consumed
        ));
        assert_eq!(p.left_arrow_hint(), None, "the guard never arms either");
    }

    /// Turning the setting off while a hint is showing takes the hint down —
    /// a dead handler must not leave a live "press again" promise on screen.
    #[test]
    fn disabling_the_setting_takes_an_armed_hint_down() {
        let mut p = pane();
        p.handle_key(k(KeyCode::Char('h')));
        p.handle_key(k(KeyCode::Backspace));
        p.handle_key(k(KeyCode::Left));
        assert!(p.left_arrow_hint().is_some());
        p.set_left_arrow_opens_agents(false);
        assert_eq!(p.left_arrow_hint(), None);
    }

    /// Vim NORMAL mode: ← on a long-empty composer opens the agents view
    /// exactly like the plain editor — claude routes both editors' onLeft
    /// through the same `kGt` handler.
    #[test]
    fn vim_normal_left_on_an_empty_composer_opens_the_agents_view() {
        let mut p = pane();
        p.toggle_vim();
        p.handle_key(k(KeyCode::Esc)); // Insert → Normal
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::OpenAgentsView
        ));
    }

    /// Vim NORMAL mode honors the edit-to-empty guard: `x`-deleting the last
    /// character (a vim-layer-consumed edit) arms the confirmation, and the
    /// second ← fires. This is what the bookkeeping wrapping the vim layer
    /// buys — the stamp would otherwise never be taken.
    #[test]
    fn vim_normal_delete_to_empty_arms_before_firing() {
        let mut p = pane();
        p.toggle_vim();
        p.handle_key(k(KeyCode::Char('h'))); // Insert-mode typing
        p.handle_key(k(KeyCode::Esc)); // → Normal, cursor on 'h'
        p.handle_key(k(KeyCode::Char('x'))); // delete → empty
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Consumed
        ));
        assert!(p.left_arrow_hint().is_some(), "first press only arms");
        p.left_arrow_epoch = Instant::now() - std::time::Duration::from_millis(1_500);
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::OpenAgentsView
        ));
    }

    /// A vim-layer-consumed key (a NORMAL-mode motion) also disarms an armed
    /// gesture — the disarm lives above the vim layer, not just on the plain
    /// composer path.
    #[test]
    fn a_vim_consumed_key_disarms_the_gesture() {
        let mut p = pane();
        p.toggle_vim();
        p.handle_key(k(KeyCode::Char('h')));
        p.handle_key(k(KeyCode::Esc));
        p.handle_key(k(KeyCode::Char('x')));
        p.handle_key(k(KeyCode::Left));
        assert!(p.left_arrow_hint().is_some());
        p.handle_key(k(KeyCode::Char('l'))); // vim motion, vim-consumed
        assert_eq!(p.left_arrow_hint(), None, "the hint is taken down");
        assert_eq!(p.left_arrow.armed_at_ms, 0, "and the gesture is disarmed");
    }

    /// Vim NORMAL mode with TEXT in the composer: ← stays an ordinary motion,
    /// never the gesture.
    #[test]
    fn vim_normal_left_on_a_non_empty_composer_is_a_motion() {
        let mut p = pane();
        p.toggle_vim();
        p.handle_key(k(KeyCode::Char('h')));
        p.handle_key(k(KeyCode::Esc)); // → Normal
        assert!(matches!(
            p.handle_key(k(KeyCode::Left)),
            BottomPaneOutcome::Consumed
        ));
    }

    // ===== Abandoned one-shot exchanges never stack a ghost modal =====

    /// Build a `background_owned` tool-confirm exchange (the shape a `/fusion`
    /// panel's ask arrives in) whose requester has ALREADY gone away: the
    /// receiving half is dropped, exactly as it is when the panel task is
    /// aborted by cancellation, its `panel_total_timeout_ms`, or the
    /// early-abort bar.
    fn dead_permission_exchange() -> PermissionExchange {
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        drop(resp_rx);
        PermissionExchange {
            request: permission::gate::PermissionRequest::ToolUseConfirm {
                tool_name: "WebFetch".to_string(),
                tool_input: Utf16JsonProjection::parse(r#"{"url":"https://example.com"}"#)
                    .expect("valid test permission input"),
                default_decision: permission::gate::PromptDefault::DenyByDefault,
                suppress_always_allow_rule: false,
            },
            resp_tx,
            worker: None,
            suppress_always_allow_rule: false,
            permission_persistence: None,
            auto_mode_prompt: None,
            background_owned: true,
        }
    }

    /// Finding 4: a permission ask whose asker is already gone must never
    /// become a modal. `dismiss_turn_prompts` deliberately PRESERVES a
    /// `background_owned` dialog, and `PermissionView` is otherwise popped
    /// only by its own key handling, so stacking one here strands a dialog
    /// that owns the keyboard and can never produce a result.
    #[test]
    fn a_dead_permission_exchange_is_not_stacked() {
        let mut p = pane();
        p.show_permission(dead_permission_exchange());
        p.settle_permission_input_for_test();
        assert!(
            !p.view_stack().contains::<PermissionView>(),
            "an ask whose oneshot receiver is gone must not open a dialog"
        );
        assert_eq!(p.view_stack().len(), 0, "and nothing is left on the stack");
    }

    #[test]
    fn permission_submit_grace_uses_the_release_frame_once() {
        for earlier_release_frame in [false, true] {
            let mut p = pane();
            let now = Instant::now();
            p.last_submission_at
                .set(Some(now - std::time::Duration::from_secs(3)));
            p.submission_needs_frame.set(true);
            if earlier_release_frame {
                p.note_permission_frame_presented(now - std::time::Duration::from_secs(2));
            }
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            let mut exchange = dead_permission_exchange();
            exchange.resp_tx = tx;
            p.show_permission(exchange);
            let area = ratatui::layout::Rect::new(0, 0, 80, 12);
            p.view_stack
                .active()
                .unwrap()
                .as_any()
                .downcast_ref::<PermissionView>()
                .unwrap()
                .render(area, &mut ratatui::buffer::Buffer::empty(area));
            p.note_permission_frame_presented(now - std::time::Duration::from_millis(200));
            p.handle_key(k(KeyCode::Enter));
            if earlier_release_frame {
                assert!(
                    rx.try_recv().is_ok(),
                    "a later question must not restart release grace"
                );
            } else {
                assert!(
                    matches!(
                        rx.try_recv(),
                        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
                    ),
                    "a slow release frame must retain its 600ms grace"
                );
            }
        }
    }

    /// The same rule for the other two one-shot exchanges that stack a
    /// keyboard-owning modal.
    #[test]
    fn a_dead_ask_user_question_exchange_is_not_stacked() {
        let mut p = pane();
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        drop(resp_rx);
        p.show_ask_user_question(AskUserQuestionExchange {
            lifetime: Default::default(),
            questions: vec![tool_api::ask_user_question::AskQuestion {
                question: "Pick one".into(),
                header: "Pick".into(),
                options: Vec::new(),
                multi_select: false,
            }],
            timeout_secs: None,
            resp_tx,
        });
        assert!(
            !p.view_stack().contains::<AskUserQuestionView>(),
            "an AskUserQuestion whose asker is gone must not open a dialog"
        );
        assert_eq!(p.view_stack().len(), 0, "and nothing is left on the stack");
    }

    #[test]
    fn session_goal_question_survives_turn_cleanup_until_its_owner_unwinds() {
        let mut p = pane();
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        p.show_ask_user_question(AskUserQuestionExchange {
            lifetime: tool_api::ask_user_question::AskUserQuestionLifetime::SessionGoalProposal(
                lingxi_core::host::CancellationToken::new(),
            ),
            questions: vec![tool_api::ask_user_question::AskQuestion {
                question: "tests pass".into(),
                header: "Goal".into(),
                options: Vec::new(),
                multi_select: false,
            }],
            timeout_secs: None,
            resp_tx,
        });
        p.dismiss_turn_prompts();
        assert!(p.view_stack().contains::<AskUserQuestionView>());
        drop(resp_rx);
        p.view_stack.drop_abandoned_prompts();
        assert!(!p.view_stack().contains::<AskUserQuestionView>());
    }

    #[test]
    fn a_dead_computer_access_exchange_is_not_stacked() {
        let mut p = pane();
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        drop(resp_rx);
        p.show_computer_access(ComputerAccessExchange {
            request: permission::computer_access::ComputerAccessRequest {
                reason: "screenshot".to_string(),
                apps: Vec::new(),
                tier: permission::computer_access::AccessTier::Full,
                clipboard_read: false,
                clipboard_write: false,
                system_key_combos: false,
                tcc_state: None,
                interaction: None,
            },
            resp_tx,
        });
        assert!(
            !p.view_stack().contains::<ComputerAccessView>(),
            "a computer-access ask whose asker is gone must not open a dialog"
        );
        assert_eq!(p.view_stack().len(), 0, "and nothing is left on the stack");
    }

    /// Finding 4, the other half: a dialog that was LIVE when it opened and
    /// went ownerless afterwards. `dismiss_turn_prompts` deliberately
    /// preserves a `background_owned` `PermissionView`, so without this sweep
    /// nothing ever removes it and it keeps owning the keyboard.
    #[test]
    fn an_open_dialog_whose_asker_dies_is_swept_off_the_stack() {
        let mut p = pane();
        let mut exchange = dead_permission_exchange();
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        exchange.resp_tx = resp_tx;
        p.show_permission(exchange);
        p.settle_permission_input_for_test();
        assert_eq!(p.view_stack().len(), 1, "it opened while still live");

        // Ctrl-C is not a way out: the background view survives it.
        p.dismiss_turn_prompts();
        assert_eq!(
            p.view_stack().len(),
            1,
            "dismiss_turn_prompts preserves a background_owned dialog by design"
        );

        drop(resp_rx);
        p.drop_abandoned_prompts();
        assert!(
            !p.view_stack().contains::<PermissionView>(),
            "a dialog whose asker unwound must be swept off the stack"
        );
        assert_eq!(p.view_stack().len(), 0, "nothing is left on the stack");
    }

    /// The sweep keys on the asker, not on the view type: a live dialog and an
    /// unrelated screen both survive it.
    #[test]
    fn the_abandoned_sweep_leaves_live_and_unrelated_views_alone() {
        let mut p = pane();
        let mut exchange = dead_permission_exchange();
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        exchange.resp_tx = resp_tx;
        p.show_permission(exchange);
        p.settle_permission_input_for_test();
        p.drop_abandoned_prompts();
        assert_eq!(
            p.view_stack().len(),
            1,
            "a live ask must not be swept: its user is still waiting to answer"
        );
        drop(resp_rx);
    }

    /// The guard must key on the ASKER being gone, not on `background_owned`:
    /// a live background ask still opens its dialog.
    #[test]
    fn a_live_background_permission_exchange_still_opens() {
        let mut p = pane();
        let mut exchange = dead_permission_exchange();
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel();
        exchange.resp_tx = resp_tx;
        p.show_permission(exchange);
        p.settle_permission_input_for_test();
        assert!(
            p.view_stack().contains::<PermissionView>(),
            "a live background ask must still open its dialog"
        );
        drop(resp_rx);
    }
}
