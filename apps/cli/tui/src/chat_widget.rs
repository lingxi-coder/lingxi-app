//! The main chat surface: transcript + bottom pane + per-turn state (plan
//! Phase 6).
//!
//! Modeled on codex-rs `tui/src/chatwidget.rs` (UI architecture pattern only —
//! no codex product types; `LingXi` keeps its own `RenderedMessage` /
//! [`SessionInfo`] / [`TurnEvent`] / [`PermissionExchange`] data model).
//! [`ChatWidget`] consumes orchestrator [`TurnEvent`]s into the
//! [`Transcript`]'s committed/active history cells, routes keys and pastes
//! through the [`BottomPane`] and maps the pane's local outcomes to app-level
//! [`ChatOutcome`]s, dispatches slash commands through the [`crate::command`]
//! registry, and serializes permission prompts through a pending queue (one
//! prompt owns the keyboard; later arrivals wait their turn).
//!
//! Its render surface is the exact four-method contract codex's `App` draws
//! its chat widget through (`codex-rs/tui/src/app.rs::render_chat_widget_frame`):
//! [`ChatWidget::desired_height`], [`ChatWidget::render`],
//! [`ChatWidget::cursor_pos`], and [`ChatWidget::cursor_style`].

use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::io::Write;
use std::time::{Duration, Instant};

use crossterm::cursor::SetCursorStyle;
use crossterm::event::KeyEvent;
use ratatui::backend::Backend;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use telemetry::pii::Verified;
use telemetry::tengu::mcp::CommandInlinePayload;
// Only the `cfg(test)` recorder below names this constant. Imported behind
// `cfg(test)` so the lib target carries no unused import for it.
use permission::computer_access::ComputerAccessExchange;
#[cfg(test)]
use telemetry::tengu::mcp::COMMAND_INLINE;
use tokio_util::sync::CancellationToken;
use tool_api::ask_user_question::AskUserQuestionExchange;
use tool_workflow::{UltracodeGate, WorkflowSizeGuideline};
use tui_core::message::CurrentTodo;
use tui_core::message::RenderedMessage;
use tui_core::orchestrator_bridge::{RunningAgentStatus, TurnEvent};
use tui_core::permission_bridge::PermissionExchange;
use tui_core::theme::{theme_for, Theme, ThemeName, ThemeSetting};

use crate::bottom_pane::ask_user_question_view::AskUserQuestionView;
use crate::bottom_pane::computer_access_view::ComputerAccessView;
use crate::bottom_pane::permission_view::PermissionView;
use crate::bottom_pane::permissions_editor_view::PermissionsSnapshot;
use crate::bottom_pane::screen_view::ScreenView;
use crate::bottom_pane::theme_picker_view::ThemePickerView;
use crate::bottom_pane::{
    BottomPane, BottomPaneOutcome, BottomPaneStatus, CommandAction, ConnectAction,
    FusionSetupAction, PermissionAction, PluginAction, TaskAction,
};
use crate::history_cell::message::AssistantTextCell;
use crate::renderable::Renderable;
use crate::session::SessionInfo;
use crate::spinner;
use crate::transcript::{FullscreenLines, Transcript};

const FOCUS_VIEW_ENABLED_NOTICE: &str = "Focus view enabled";
const FOCUS_VIEW_DISABLED_NOTICE: &str = "Focus view disabled";
const FOCUS_VIEW_FULLSCREEN_REQUIRED_NOTICE: &str = "Focus view needs the fullscreen renderer.";
const FOCUS_VIEW_SETTINGS_ENFORCED_NOTICE: &str = "Focus view is enabled by settings (viewMode: focus). Focus view needs the fullscreen renderer.";
const AGENTS_SNAPSHOT_REFRESH_INTERVAL: Duration = Duration::from_millis(750);

/// Independent lifetime for an off-loop command; completion is not cancellation.
#[derive(Clone, Debug)]
pub struct PendingSlashDispatch {
    pub cancellation: CancellationToken,
    pub completed: CancellationToken,
    /// Correlates the image batch moved with this slash invocation.
    pub image_restore_id: uuid::Uuid,
}

impl PendingSlashDispatch {
    fn new() -> Self {
        Self {
            cancellation: CancellationToken::new(),
            completed: CancellationToken::new(),
            image_restore_id: uuid::Uuid::new_v4(),
        }
    }
    pub fn cancel(&self) {
        self.cancellation.cancel();
    }
    pub fn is_cancelled(&self) -> bool {
        self.cancellation.is_cancelled()
    }
    fn is_pending(&self) -> bool {
        !self.is_cancelled() && !self.completed.is_cancelled()
    }
}

/// What one routed key press or paste means to the owning event loop.
pub enum ChatOutcome {
    /// Keep looping.
    Continue,
    /// Clear the physical terminal and replay structured transcript history.
    ForceRedraw,
    /// `/tui`: toggle the alternate-screen full conversation surface.
    ToggleFullscreen,
    /// Release the controller for an attached background PTY and return to the
    /// agents view without stopping the worker/session.
    Detach,
    /// Exit the app.
    Quit,
    /// A durable background session was created; print its receipt after unmount.
    BackgroundedExit(String),
    /// The user submitted `prompt`; the caller should drive a turn for it,
    /// honoring the paired [`CancellationToken`] (the widget cancels it on
    /// Ctrl-C). Carries the image files queued for this turn (pasted paths,
    /// clipboard images, `/image`) so every Submit consumer receives them
    /// atomically with the prompt. The second `String` is an opaque row token
    /// used to connect the visible row to its eventual persisted JSONL UUID.
    Submit(
        lingxi_core::types::utf16_json::Utf16JsonProjection,
        String,
        Vec<std::path::PathBuf>,
        CancellationToken,
    ),
    /// A prompt submitted while the current turn is active. The embedding host
    /// places it in Rust's canonical `Next` queue instead of starting another
    /// turn or replacing the current cancellation owner. The second `String`
    /// is an opaque row token used for persisted transcript identity.
    QueuePrompt(
        lingxi_core::types::utf16_json::Utf16JsonProjection,
        String,
        Vec<std::path::PathBuf>,
        CancellationToken,
    ),
    /// Ctrl+V/Alt+V: read an IMAGE from the system clipboard. The read + PNG
    /// encode can take hundreds of ms, so the caller runs it OFF the render
    /// thread and feeds the result back via
    /// [`ChatWidget::clipboard_image_result`].
    PasteImage,
    /// The user picked a model in `/model`; the caller should switch to
    /// `(request_model, profile)` via `OrchestratorHandle::switch_model`.
    SwitchModel(String, Option<String>),
    /// The user committed a theme in the `/theme` picker. The widget has
    /// already applied it live; the caller should persist the setting
    /// (best-effort, `tui_core::theme_persist`).
    SetTheme(ThemeSetting),
    /// `/copy` resolved this text; the caller should write it to the system
    /// clipboard (best-effort, [`crate::copy::copy_to_clipboard_native`]).
    /// The confirmation message is already in the transcript.
    CopyToClipboard(String),
    /// The `/fusion setup` wizard finished: persist the chosen model roles to
    /// `~/.lingxi/settings.json`. The caller runs the write asynchronously and
    /// reports the result back through `TurnEvent::SystemNotice`.
    FusionSetupAction(FusionSetupAction),
    /// A `/connect` view asked the caller to store an API key or kick off a
    /// Copilot/OAuth sign-in. The caller runs it asynchronously and reports
    /// the result back through `TurnEvent::SystemNotice`.
    ConnectAction(ConnectAction),
    /// A `/permissions` view asked the caller to persist an added/removed
    /// allow/ask/deny rule. The caller runs the settings-file write (and, for
    /// an added allow rule, the in-memory `session_allow_rules` push for
    /// this-session effect) asynchronously and reports the result back through
    /// `TurnEvent::SystemNotice`.
    PermissionAction(PermissionAction),
    /// A `/plugin` view asked the caller to toggle the on-disk
    /// `enabledPlugins` allowlist. The caller runs the settings write
    /// asynchronously (CLI `plugin_settings::run_enable`/`run_disable`) and
    /// reports the result back through `TurnEvent::SystemNotice`.
    PluginAction(PluginAction),
    /// `/reload-plugins` asked the caller to apply pending plugin enable/disable
    /// changes to the LIVE session. The caller re-reads the on-disk enabled set
    /// and reconciles it into the running registries off-loop (commands, hooks,
    /// agents, MCP, LSP), reporting the component tallies via
    /// `TurnEvent::SystemNotice` — mirroring claude-code's `refreshActivePlugins`.
    ReloadPlugins,
    /// `/reload-skills` changed the live command registry; recompute the Mod
    /// description projection off the render thread.
    RefreshCommandCatalog,
    /// The user submitted a `!`-prefixed bash-mode command. The caller runs it
    /// through the sandboxed [`tool_api::bash_runner::BashRunner`] (no LLM
    /// turn) and folds the captured output back through
    /// `TurnEvent::BashOutput`.
    RunBash(String),
    /// `/compact` asked for a forced compaction pass. The caller drives
    /// [`lingxi_core::host::OrchestratorHandle::force_compact`] — a real multi-second LLM
    /// summarization round-trip — asynchronously on the LIVE engine runtime
    /// (correct reactor; never on the render thread's throwaway `block_on`,
    /// which would freeze input, drive the reqwest/websocket sockets on the
    /// wrong reactor, and race the turn loop's history swap) and reports the
    /// summary back through `TurnEvent::SystemNotice`. The `String` is the
    /// (currently unused) argument tail.
    Compact(String, CancellationToken),
    /// `/fast [on|off]` asked the caller to set (`Some(true|false)`) or toggle
    /// (`None`, a bare `/fast`) the session's fast-mode flag. The caller flips
    /// it off-loop via `OrchestratorHandle::set_fast_mode` and reports the
    /// applied state ("⚡ Fast mode ON" / "Fast mode OFF") through
    /// `TurnEvent::SystemNotice`. When on and the active model supports fast
    /// mode (opus-4-8/opus-5), subsequent turns send `speed:"fast"`.
    FastMode(Option<bool>),
    /// `/plan`: enter or exit plan mode, or view/open the current plan
    /// file. The reads and mutations run OFF-LOOP via [`OrchestratorHandle`]
    /// methods, and the outcome is reported through
    /// `TurnEvent::SystemNotice`. The `String` is the trimmed action tail.
    PlanMode(String),
    /// Shift+Tab selects only the session's permission mode.
    SetPermissionMode(String),
    /// Reset the backend session off-loop; the UI waits for a success acknowledgment.
    ClearSession(Option<String>),
    /// The `/resume` picker resolved to this session uuid. The caller must
    /// UNWIND the app loop (via `AppExit::SwitchSession`) and re-mount that
    /// session in-process so the JSONL writer is retargeted to `<uuid>.jsonl` —
    /// NOT an in-place `resume_session` swap (which would fork the conversation
    /// across files).
    SwitchSession(crate::resume::ResumeSelection),
    /// The agents view selected a session whose process ownership must be
    /// resolved before any transcript remount. The CLI may live-attach, queue
    /// an exact background resume, or remount only after proving it unowned.
    OpenAgentSession(crate::bottom_pane::view::AgentSessionTarget),
    /// The `/rewind` picker resolved to `message` with restore `scope`. Same
    /// unwind seam as [`Self::SwitchSession`]: the app returns `AppExit::Rewind`
    /// so the CLI runs the code file-rewind (via `session::file_history`) and/or
    /// truncates the transcript, then re-mounts in-process.
    Rewind {
        /// The target user-message uuid (the checkpoint key).
        message: uuid::Uuid,
        /// Which parts to restore.
        scope: crate::bottom_pane::view::RewindScope,
    },
    /// `/rewind` → "Summarize from here" / "Summarize up to here": summarize
    /// one side of the CURRENT conversation in place.
    ///
    /// ⛔ The app must NOT unwind for this, unlike [`Self::Rewind`]. The
    /// summarizer needs the conversation an unwind would already have thrown
    /// away, so the CLI runs it off-loop through
    /// `OrchestratorHandle::summarize_at` and stays mounted.
    Summarize {
        /// The split point.
        message: uuid::Uuid,
        /// Which side is summarized.
        direction: lingxi_core::host::SummarizeDirection,
        /// The user's "add context (optional)" text, trimmed; `None` when empty.
        context: Option<String>,
    },
    /// `/branch [name]`: fork the conversation into a NEW session at this point
    /// and SWITCH into it. The widget carries only the optional custom title;
    /// the CLI (`session::branch::create_branch`) does the transcript copy off
    /// the render thread and re-mounts the branch in-process via the same
    /// unwind seam as [`Self::SwitchSession`] (`AppExit::BranchSession` →
    /// `RunOutcome::BranchFrom` → `mount_resumed_tui`).
    BranchSession { title: Option<String> },
    /// `/rename [name]` resolved to an explicit title, or an empty string for
    /// the bare-command auto-name path. The caller generates when needed, then
    /// appends the `custom-title` JSONL line off the render thread.
    RenameSession(String),
    /// A `/sandbox` effect: persist the toggled `sandbox.enabled` (SetEnabled)
    /// to user settings, or append an `exclude` pattern to local settings
    /// (Exclude). Run off-loop by the CLI; the result returns via
    /// `TurnEvent::SystemNotice`, same shape as `PermissionAction`. The live
    /// session flip already happened in `cmd_sandbox` via the shared toggle.
    SandboxAction(SandboxAction),
    /// A `/tasks` picker asked the caller to STOP a running background task.
    /// The caller aborts it off-loop via `TaskRegistryHandle::kill` on the live
    /// runtime (never a reactor mutation on the render thread) and reports the
    /// result back through `TurnEvent::SystemNotice`. The picker stays open and
    /// has already marked the row `killed` optimistically.
    TaskAction(TaskAction),
    /// A registry-backed slash command (`/loop`, a user command, a skill, a
    /// plugin/bundled command) that is NOT a static builtin. The widget already
    /// echoed the raw invocation as a user message; the caller dispatches the
    /// carried input through the live `RegistrySlashDispatcher` OFF-LOOP —
    /// expanding a `type:"prompt"` command and running it as a turn, or printing
    /// a `type:"local"` command's output / the unknown-command literal via
    /// `TurnEvent::SystemNotice`. Off-loop because dispatch takes the async
    /// registry lock and (for markdown commands) runs embedded shell expansion,
    /// neither of which may run on the render thread. Mirrors the `-p` one-shot
    /// path's `run_slash_command`, so a typed `/loop …` actually schedules.
    ///
    /// The caller installs the token with `TurnStartedWithCancel` once a
    /// dispatched model prompt owns the turn. Pending images are drained here
    /// so this invocation carries them through the registry dispatcher instead
    /// of leaking them onto a later, unrelated prompt. Local results only emit
    /// a notice and leave any active model turn untouched.
    DispatchSlash(
        lingxi_core::types::utf16_json::Utf16JsonProjection,
        Vec<std::path::PathBuf>,
        PendingSlashDispatch,
    ),
    /// A held cross-session message was delivered. The caller should drive
    /// `OrchestratorHandle::run_async_hook_rewake` so the released body is
    /// injected without appending a synthetic user prompt.
    RewakePeer,
}

enum PendingPrompt {
    Permission(PermissionExchange),
    AskUserQuestion(AskUserQuestionExchange),
    ComputerAccess(ComputerAccessExchange),
}

/// A `/sandbox` off-loop effect handed to the embedder via
/// [`ChatOutcome::SandboxAction`].
#[derive(Debug, Clone)]
pub enum SandboxAction {
    /// Persist the toggled `sandbox.enabled` value to the user settings file.
    /// The widget has already flipped the live session's shared toggle cell;
    /// this makes the choice stick for future sessions (claude-code parity).
    SetEnabled(bool),
    /// `/sandbox exclude "<pattern>"`: append the dequoted pattern to
    /// `sandbox.excludedCommands` in the local settings file (mirrors
    /// claude-code `addToExcludedCommands`).
    Exclude(String),
}

/// Live API retry-backoff status, mirroring Claude Code's `SystemAPIErrorMessage`.
#[derive(Debug, Clone)]
struct ApiRetryState {
    /// User-facing error text (e.g. `"provider internal error"`).
    message: String,
    /// 1-based attempt number about to be retried.
    attempt: u32,
    /// Configured retry cap.
    max_retries: u32,
}

/// Pending ← handoff while the current tool is allowed to reach its boundary.
#[derive(Debug, Clone)]
struct PendingBackgrounding {
    requested_at: Instant,
}

/// Input still owned by the composer until the runtime admits its outer turn.
struct RecoveredPrompt {
    text: lingxi_core::types::utf16_json::Utf16JsonProjection,
    images: Vec<std::path::PathBuf>,
    owns_unstarted_turn: bool,
    sequence: u64,
}

/// A composer draft retained while its owning session is not mounted.
#[derive(Clone, Debug)]
pub struct SwitchDraft {
    pub row_token: Option<String>,
    pub text: lingxi_core::types::utf16_json::Utf16JsonProjection,
    pub images: Vec<std::path::PathBuf>,
}

#[derive(Clone)]
enum FocusRefreshKind {
    None,
    AgentsOnly,
    AppendText(String),
    ResetAssistantTail,
    Full,
}

fn is_live_turn_event(event: &TurnEvent) -> bool {
    matches!(
        event,
        TurnEvent::TextDelta(_)
            | TurnEvent::TextDeltaUtf16(_)
            | TurnEvent::TextBoundary
            | TurnEvent::MessageIdentity(_)
            | TurnEvent::MessageRetracted(_)
            | TurnEvent::TranscriptRowIdentity { .. }
            | TurnEvent::AssistantTranscriptRowUuids { .. }
            | TurnEvent::ThinkingDelta(_)
            | TurnEvent::ToolUseStart { .. }
            | TurnEvent::ToolHeartbeat { .. }
            | TurnEvent::ToolHeartbeatBatch { .. }
            | TurnEvent::ToolUseResult { .. }
            | TurnEvent::PermissionRequest { .. }
            | TurnEvent::TurnEnded(_)
            | TurnEvent::CostUpdated(_)
            | TurnEvent::ContextPressure { .. }
            | TurnEvent::TerminalSequence { .. }
            | TurnEvent::CompactionCompleted { .. }
            | TurnEvent::CompactStarted
            | TurnEvent::CompactPhase { .. }
            | TurnEvent::CompactEnded
            | TurnEvent::RateLimit { .. }
            | TurnEvent::UsageRoute(_)
            | TurnEvent::RawUtilization { .. }
            | TurnEvent::SubagentActivity { .. }
            | TurnEvent::ApiRetry { .. }
            | TurnEvent::Attachment { .. }
    )
}

fn focus_refresh_for_turn_event(event: &TurnEvent) -> FocusRefreshKind {
    match event {
        TurnEvent::AgentStatusSnapshot { .. } => FocusRefreshKind::AgentsOnly,
        TurnEvent::TextDelta(delta) => FocusRefreshKind::AppendText(delta.clone()),
        TurnEvent::TextDeltaUtf16(_) => FocusRefreshKind::Full,
        TurnEvent::Attachment { .. }
        | TurnEvent::SystemNotice { .. }
        | TurnEvent::UiLog { .. }
        | TurnEvent::UiToast { .. }
        | TurnEvent::UiNotify { .. }
        | TurnEvent::UiStatus { .. }
        | TurnEvent::TranscriptRowIdentity { .. }
        | TurnEvent::AssistantTranscriptRowUuids { .. }
        | TurnEvent::AssistantBlockStart { .. }
        | TurnEvent::AssistantBlockIdentity { .. }
        | TurnEvent::ServerFallbackTombstone { .. }
        | TurnEvent::RefusalContinuation { .. }
        | TurnEvent::BashOutput { .. }
        | TurnEvent::CompactionCompleted { .. }
        | TurnEvent::MessageIdentity(_)
        | TurnEvent::MessageRetracted(_)
        | TurnEvent::TurnEnded(_) => FocusRefreshKind::Full,
        TurnEvent::TurnStarted
        | TurnEvent::TurnStartedWithCancel(_)
        | TurnEvent::ThinkingDelta(_)
        | TurnEvent::ToolUseStart { .. }
        | TurnEvent::ToolUseResult { .. }
        | TurnEvent::ServerFallbackQueryModelChange { .. } => FocusRefreshKind::ResetAssistantTail,
        TurnEvent::RateLimit { .. }
        | TurnEvent::SubagentActivity { .. }
        | TurnEvent::TextBoundary => FocusRefreshKind::None,
        TurnEvent::PermissionRequest { .. }
        | TurnEvent::ModelChanged { .. }
        | TurnEvent::PermissionModeChanged(_)
        | TurnEvent::PlanModeChanged(_)
        | TurnEvent::SessionCleared { .. }
        | TurnEvent::SessionClearFailed(_)
        | TurnEvent::ToolHeartbeat { .. }
        | TurnEvent::ToolHeartbeatBatch { .. }
        | TurnEvent::CostUpdated(_)
        | TurnEvent::CostSnapshotUpdated(_)
        | TurnEvent::ApiRetry { .. }
        | TurnEvent::ContextPressure { .. }
        | TurnEvent::TerminalSequence { .. }
        | TurnEvent::CompactStarted
        | TurnEvent::CompactPhase { .. }
        | TurnEvent::CompactEnded
        | TurnEvent::UsageRoute(_)
        | TurnEvent::RawUtilization { .. }
        | TurnEvent::CommandCatalogRefreshed { .. }
        | TurnEvent::ResumeCatalogRefreshed { .. }
        | TurnEvent::SlashImagesResolved { .. }
        | TurnEvent::PromptAdmissionResolved { .. }
        | TurnEvent::MultiAgent(_)
        | TurnEvent::HookProgressStarted { .. }
        | TurnEvent::HookProgressFinished { .. }
        | TurnEvent::ProviderConnected { .. } => FocusRefreshKind::None,
    }
}

/// The chat surface: owns the conversation state and the interactive footer,
/// leaving only loop plumbing (terminal, channels, callbacks) to the app.
pub struct ChatWidget {
    message_anchor: Option<String>,
    history_offset: isize,
    loop_interrupt: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
    /// Conversation history: committed cells + the active streaming cell +
    /// the native-scrollback commit cursor + verbose/render mode.
    transcript: Transcript,
    /// The interactive footer: composer + completion + vim + status hints +
    /// the transient view stack. The pane routes local input; app-level
    /// intents come back as [`BottomPaneOutcome`]s the widget maps to
    /// [`ChatOutcome`]s.
    bottom_pane: BottomPane,
    /// Startup snapshot the read-only screens and the model picker render from.
    session: SessionInfo,
    /// Live session cwd provider used when native scrollback turns relative
    /// attachment paths into OSC 8 file URLs. The startup `SessionInfo`
    /// snapshot is intentionally only a fallback: `/cd` swaps the shared
    /// session cwd after the widget is mounted, so resolving against that
    /// snapshot would link post-`/cd` attachments to the old directory.
    hyperlink_cwd_provider: Option<std::sync::Arc<dyn Fn() -> std::path::PathBuf + Send + Sync>>,
    /// Theme for transcript rendering (native-scrollback flush).
    theme: Theme,
    /// The active theme *preference* (drives the `/theme` picker's current
    /// marker; `Auto` re-resolves on apply).
    theme_setting: ThemeSetting,
    /// Resolved name of the active theme (the `/status`/`/config` rows).
    theme_name: ThemeName,
    /// Cancellation token for the in-flight turn, if any.
    current_turn: Option<CancellationToken>,
    pending_slash_dispatches: Vec<PendingSlashDispatch>,
    /// Session scope for restoring attachments from an unadmitted slash.
    slash_image_restore_scope: uuid::Uuid,
    /// Dispatch identities awaiting an image result, bound to their session scope.
    pending_slash_image_restores: std::collections::HashMap<uuid::Uuid, uuid::Uuid>,
    pending_prompt_restores: std::collections::HashMap<String, RecoveredPrompt>,
    recovered_prompts: VecDeque<RecoveredPrompt>,
    next_prompt_sequence: u64,
    queued_prompt_owners: Vec<CancellationToken>,
    /// Whether turn-scoped bridge events still have a live owner. This remains
    /// true while cancellation is waiting for Block tools, and flips only at
    /// the terminal event so late tool events cannot resurrect idle UI state.
    accepts_turn_events: bool,
    session_clear_pending: bool,
    /// Distinguishes the one resume-time session cost seed from a late
    /// post-terminal cost callback. It becomes true at the first owned turn and
    /// remains true for this widget/session lifetime.
    has_seen_turn: bool,
    /// Cancellation token for an in-flight manual compaction pass.
    current_compaction: Option<CancellationToken>,
    /// A `/compact` submitted while a turn is running. It is replayed at the
    /// next `TurnEnded` boundary, when the live history is no longer mutating.
    queued_compact: Option<String>,
    /// Turn-boundary handoff to the app's normal off-loop compact callback.
    /// Taking this payload makes queued replay exactly once.
    ready_compact: Option<(String, CancellationToken)>,
    /// When the in-flight turn began, for the spinner's elapsed-seconds counter.
    turn_started_at: Option<std::time::Instant>,
    /// Start of the current engine-confirmed compaction phase. Drives the
    /// phase-local estimate and elapsed display; forward phases reset it,
    /// repeated phases preserve it, and terminal events clear it.
    compacting_started_at: Option<std::time::Instant>,
    compacting_phase: Option<String>,
    compacting_unknown_phase: bool,
    /// Active API retry-backoff status (Claude Code's `SystemAPIErrorMessage`).
    /// `Some` while an API request is backing off before its next attempt; the
    /// status shows `Reconnecting X/Y` with the error underneath.
    /// Cleared when the turn produces content, starts, or ends.
    api_retry: Option<ApiRetryState>,
    /// Human label for what the turn is currently doing (e.g. `Running Bash`),
    /// set from `ToolUseStart` and shown by the spinner instead of a bare verb.
    activity: Option<String>,
    /// Stable id of the tool currently driving the spinner. Heartbeats for an
    /// older/completed invocation are ignored so delayed channel delivery cannot
    /// resurrect stale activity after its result has arrived.
    active_tool_id: Option<lingxi_core::types::ToolUseId>,
    /// Latest orchestrator-reported wall-clock age for [`Self::active_tool_id`].
    /// This is live UI state only and is never appended to the transcript.
    active_tool_elapsed_ms: Option<u64>,
    /// All tool calls that have started and not produced a paired result.
    /// Unlike `active_tool_id` (the spinner's newest call), this preserves the
    /// complete in-flight set required by the background handoff classifier.
    active_tool_kinds: Vec<(lingxi_core::types::ToolUseId, String)>,
    /// Assistant text received in the current turn. This sidecar survives an
    /// abort-then-fork boundary without changing the normal transcript wire.
    partial_assistant_text: String,
    /// Per-query served model reported by an admitted server fallback. Kept
    /// separate from the user-selected session model because stream sinks do
    /// not carry enough scope to safely mutate the global model picker.
    server_fallback_model: Option<String>,
    /// Current provider content block awaiting its durable assistant-row UUID.
    active_assistant_block_key: Option<u64>,
    assistant_block_uuids: std::collections::HashMap<u64, String>,
    pending_server_fallback_tombstones: std::collections::HashSet<String>,
    /// Retained refusal text is reintroduced only when the next visible block
    /// opens, so following deltas concatenate with the exact native join.
    pending_refusal_continuation: Option<(String, bool)>,
    /// Correlates a live turn with the snapshot persisted by backgrounding.
    background_boundary_id: uuid::Uuid,
    /// Set while ← waits for an active tool to finish.
    pending_backgrounding: Option<PendingBackgrounding>,
    /// Running character length of the streamed response this turn (text +
    /// thinking deltas), reset on `TurnStarted`. Drives the spinner's live token
    /// estimate (`round(chars / 4)`, claude-code `Spinner.tsx:210`).
    response_chars: u64,
    /// The per-turn sampled spinner verb (claude-code `useState(() =>
    /// sample(getSpinnerVerbs()))`): drawn once from [`crate::spinner::SPINNER_VERBS`]
    /// on `TurnEvent::TurnStarted` and held for the turn's lifetime — the
    /// spinner's lowest-precedence default when there is no tool activity or
    /// active-todo verb.
    spinner_verb: &'static str,
    /// The session's currently in-progress todo (from the latest `TodoWrite`
    /// tool call), threaded to the spinner so it shows the task's `activeForm`
    /// instead of a generic tool-activity label (claude-code `Spinner.tsx:162`).
    /// `None` outside a turn or once no todo is in progress.
    current_todo: Option<CurrentTodo>,
    /// Agent/Task tool calls that have started but not yet returned.
    foreground_agents: Vec<RunningAgentStatus>,
    /// Pending/running background agents from the task-registry snapshot pump.
    background_agents: Vec<RunningAgentStatus>,
    /// Interactive prompts waiting for the currently open prompt to resolve
    /// (prompts are serialized: one owns the keyboard at a time).
    pending_prompts: VecDeque<PendingPrompt>,
    /// Image files queued for the NEXT submitted turn: pasted image paths,
    /// clipboard-image pastes (Ctrl+V) and `/image` attachments. Drained by
    /// [`Self::take_pending_images`] when a prompt or registry slash is
    /// dispatched so the orchestrator sends them as `ContentBlock::Image` on
    /// that user message.
    pending_images: Vec<std::path::PathBuf>,
    /// Widget-lifetime clock driving the spinner's animation frame (and the
    /// `/stats` session-duration row).
    start: std::time::Instant,
    /// Where `/export` writes transcripts (default `~/.lingxi/exports`;
    /// overridable so tests and embedders stay hermetic).
    export_dir: std::path::PathBuf,
    /// Session-cumulative cost (`$0.0000`, 4-decimal claude-code parity) from
    /// the latest [`TurnEvent::CostUpdated`]; shown in the status row.
    cost: Option<String>,
    /// The last rate-limit notice text pushed to the transcript, so identical
    /// consecutive [`TurnEvent::RateLimit`] snapshots never stack (the old
    /// backend's `state.last_rate_limit_text` dedupe slot; reset by `/clear`
    /// with the scrollback).
    last_rate_limit_text: Option<String>,
    pub(crate) usage_accounts: Option<std::sync::Arc<crate::session::UsageAccounts>>,
    usage_route: Option<tui_core::session_usage::RecentRoute>,
    /// One-shot guard for the overage-transition notice
    /// (`useRateLimitWarningNotification.tsx` `hasShownOverageNotification`):
    /// set when the notice fires, reset when a `RateLimit` event shows the
    /// session has LEFT overage. Deliberately survives `/clear` — TS
    /// component state outlives transcript clears.
    has_shown_overage_notification: bool,
    /// Composition-root-shared subscription slot (`None` until the embedder
    /// wires one via [`Self::set_subscription`]; the root's background fetch
    /// fills it). Read at rate-limit compose time for subscription-granular
    /// copy; absent/unfilled degrades to the unknown-subscription default
    /// (TS-conservative), exactly like the old backend's
    /// `AppState::subscription_snapshot`.
    subscription: Option<lingxi_core::host::subscription::SharedSubscription>,
    /// Composition-root-shared custom-statusline slot (`None` unless the
    /// embedder wires one via [`Self::set_status_line`]). The widget writes the
    /// live pump inputs (cost / rate-limit utilization) + marks it dirty on
    /// `TurnEnded`; the async pump (CLI `run_ratatui`) runs the configured
    /// command and writes back `text`, which the bottom pane renders.
    status_line: Option<crate::status_line::SharedStatusLine>,
    /// Validated terminal escape sequences from
    /// [`TurnEvent::TerminalSequence`] (hook-returned, allowlisted +
    /// BEL-normalized by the orchestrator), staged until the app loop drains
    /// them via [`Self::take_terminal_sequences`] and writes the bytes to the
    /// terminal that owns the controlling tty (claude-code `BEo`).
    pending_terminal_sequences: Vec<String>,
    /// Live tool-call inputs keyed by `tool_use_id`, populated on
    /// [`TurnEvent::ToolUseStart`] and consumed on the paired
    /// [`TurnEvent::ToolUseResult`] to recover the Edit/Write diff fields
    /// (`old_string`/`new_string`/`file_path`) for the result cell — the same
    /// correlation the resume path does with its `tool_inputs` side-table.
    tool_inputs: std::collections::HashMap<lingxi_core::types::ToolUseId, serde_json::Value>,
    /// The open client-side read/search fold (design doc §4). Lives in the
    /// transcript's active slot while streaming; committed once on a breaker.
    collapse_group: Option<tui_core::collapse::CollapseGroup>,
    activity_fold: Option<crate::history_cell::tool::ActivityFoldCell>,
    /// The first folded tool-use id — the committed variant's `group_id`.
    collapse_group_id: Option<lingxi_core::types::ToolUseId>,
    /// Tool-use ids currently absorbed by the open fold — a collapsible result
    /// for one of these is absorbed (does not break the group).
    collapse_ids: std::collections::HashSet<lingxi_core::types::ToolUseId>,
    /// Live terminal surface used by the collapse classifier. Fullscreen folds
    /// extra Bash/MCP/memory categories; inline preserves native scrollback.
    collapse_fullscreen: bool,
    /// `/focus` owner state: fullscreen transcript rendering swaps to the
    /// brief projection while this stays enabled.
    brief_transcript: bool,
    /// Startup/default `viewMode === "focus"` request from merged settings.
    startup_view_mode_focus: bool,
    /// Cached owner-computed `/focus` projection. Rebuilt only while
    /// [`Self::brief_transcript`] is enabled.
    focus_projection: crate::bottom_pane::view::FocusProjection,
    /// Number of trailing projection lines owned by the live active assistant
    /// cell. Lets `TextDelta` append incrementally instead of rescanning the
    /// whole transcript on every streamed chunk.
    focus_active_assistant_lines: usize,
    /// Composition-root-shared `/fusion setup` settings snapshot (`None` until
    /// the embedder wires one). Holds only the PERSISTED half — the candidate
    /// models come from [`Self::session`] at open time so a provider connected
    /// mid-session is offered without a relaunch.
    fusion_settings:
        Option<std::sync::Arc<std::sync::Mutex<crate::fusion::setup::FusionSettingsSnapshot>>>,
    /// Composition-root-shared `/permissions` rule snapshot slot (`None` until
    /// the embedder wires one via [`Self::set_permission_snapshot`]). Preloaded
    /// at startup from the user/project/local settings files and kept current
    /// by the async `on_permission_action` effect closure after each edit.
    /// [`Self::cmd_permissions`] reads a clone to seed the editor.
    permission_snapshot: Option<std::sync::Arc<std::sync::Mutex<PermissionsSnapshot>>>,
    /// Preloaded `/plugin` snapshot (installed plugins + enabled state), wired
    /// via [`Self::set_plugin_snapshot`] and refreshed by the async
    /// `on_plugin_action` effect after each toggle. [`Self::cmd_plugin`] reads a
    /// clone to seed the manager. `None` (tests / no engine) → empty manager.
    plugin_snapshot:
        Option<std::sync::Arc<std::sync::Mutex<crate::bottom_pane::plugins_view::PluginsSnapshot>>>,
    /// `/resume` rows and the cwd of their completed asynchronous scan.
    resume_rows: std::sync::Arc<[crate::resume::ResumeRow]>,
    resume_rows_cwd: Option<std::path::PathBuf>,
    /// A resumed session cannot admit new work before deferred replay settles.
    startup_recovery: Option<std::sync::Arc<std::sync::atomic::AtomicU8>>,
    /// Per-provider login-method tag (from the catalog auth strategy), keyed
    /// by profile_name — the real data `/connect`'s picker groups/labels
    /// from. Empty (default) until [`Self::set_connect_data`] wires it.
    connect_auth_methods: std::collections::BTreeMap<String, String>,
    /// Per-provider availability flag (already has a usable credential),
    /// keyed by profile_name — joined into the `/connect` picker's `✓`
    /// marker. Empty (default) until [`Self::set_connect_data`] wires it.
    connect_availability: std::collections::BTreeMap<String, bool>,
    /// (#3) The shared prompt shell-expansion provider (`None` until the
    /// embedder wires one via [`Self::set_shell_expansion`]). When present,
    /// [`Self::run_core_command`]'s `InjectMessage` arm expands the builtin
    /// prompt bodies (`/commit`, `/commit-push-pr`, `/security-review`) — running
    /// their embedded `!`git …`` commands through the real host runner +
    /// policy-backed gate (that command's `allowed_tools` injected) — BEFORE the
    /// content is submitted as a turn. `None` (the default for every test
    /// widget) keeps the historical verbatim path: the RAW template is submitted
    /// and the model re-runs the git commands itself.
    shell_expansion: Option<std::sync::Arc<dyn command_api::ShellExpansionProvider>>,
    /// Live engine handle (`None` until the embedder wires one via
    /// [`Self::set_orchestrator`]). Drives the OrchestratorHandle-backed
    /// read/inject/effect commands (`/context`, `/files`, `/usage`, `/effort`,
    /// `/goal`, `/compact`). The read/inject ones route through the existing
    /// `run_core_command` `block_on` bridge; they do not call the model.
    /// `/context` may reassemble local prompt/tool metadata for an accurate
    /// live snapshot, while `/compact`'s real network effect goes off-loop via
    /// [`ChatOutcome::Compact`] instead.
    /// `None` (every test widget) makes each of those a graceful
    /// "unavailable" system line rather than a panic.
    orchestrator: Option<std::sync::Arc<dyn lingxi_core::host::OrchestratorHandle>>,
    /// Composition-root-shared sandbox-enabled cell (also held by the bash
    /// tool's `BuiltinToolContext::sandbox_enabled_override`). `/sandbox` flips
    /// it for the live session so the next bash command sandboxes (or not)
    /// accordingly. `None` (tests / no engine) makes `/sandbox` a graceful
    /// "unavailable" no-op.
    sandbox_toggle: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    /// The `/name` token the user actually typed for the command now
    /// dispatching (set by [`Self::handle_slash`]). Lets an alias-shared
    /// handler branch on which alias invoked it — e.g. `/usage` opens the
    /// Usage tab, its `/stats` alias opens the Stats tab.
    invoked_slash: String,
    /// The shared slash-command registry (`None` until the embedder wires one
    /// via [`Self::set_command_registry`]). Drives `/reload-skills`, which
    /// reloads the SAME `Arc<RwLock<CommandRegistry>>` the headless dispatcher
    /// mutates (an in-memory + skill-dir fs scan; block_on-safe). Kept separate
    /// from `orchestrator` because [`command_api::builtins::reload_skills::ReloadSkillsHandler`]
    /// takes the registry, NOT the handle.
    command_registry: Option<std::sync::Arc<tokio::sync::RwLock<command_api::CommandRegistry>>>,
    /// The ONE persistent `/goal` handler, built off the live handle in
    /// [`Self::set_orchestrator`] (`None` until then). [`command_api::builtins::goal::GoalHandler`]
    /// keeps the active goal in a handler-local `Arc<Mutex>`, so a fresh
    /// per-call handler would forget a goal set by an earlier `/goal
    /// <condition>` — status/clear would always report "No goal set". Storing
    /// one instance and passing a cheap `.clone()` (shared-`Arc` state) into
    /// `run_core_command` keeps the goal alive across invocations.
    /// Task snapshots arrive from the host registry poller, even while the
    /// picker is closed. Keep the registry handle for actions only.
    task_rows: Vec<tui_core::multiagent::TaskRow>,
    task_registry: Option<std::sync::Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>>,
    /// Composition-root-supplied live agents snapshot provider for the fleet
    /// pane. `None` degrades to an empty agents pane.
    agents_snapshot_provider:
        Option<std::sync::Arc<dyn Fn() -> crate::bottom_pane::view::AgentsSnapshot + Send + Sync>>,
    /// Throttled cache for the live agents pane so an open fleet view does
    /// not rescan sessions/jobs on every 20 Hz UI tick.
    agents_snapshot_cache: crate::bottom_pane::view::AgentsSnapshot,
    agents_snapshot_last_refresh: Option<Instant>,
    goal_handler: Option<command_api::builtins::goal::GoalHandler>,
    /// Most recent history-inert `/btw` exchange. Claude Code keeps this
    /// panel-local state so a bare `/btw` reopens the exchange without issuing
    /// another side query or mutating the main transcript.
    last_btw_exchange: Option<(String, String)>,
    #[cfg(test)]
    focus_projection_full_scans: usize,
    /// Test-only proof that streaming projection work is linear in the bytes
    /// delivered, rather than reprocessing the accumulated assistant body.
    #[cfg(test)]
    focus_projection_delta_bytes: usize,
    /// Test-only count of backing-buffer growths while appending a single
    /// streamed focus line. Geometric `String` growth keeps this bounded.
    #[cfg(test)]
    focus_projection_delta_growths: usize,
}

impl ChatWidget {
    /// Build a widget seeded with an initial conversation (may be empty) and
    /// the startup [`SessionInfo`] snapshot.
    #[must_use]
    pub fn new(messages: Vec<RenderedMessage>, session: SessionInfo) -> Self {
        let theme = Theme::dark();
        let mut bottom_pane = BottomPane::new(theme);
        bottom_pane.set_command_model(session.models.iter().find(|m| m.is_current));
        Self {
            loop_interrupt: None,
            transcript: Transcript::from_messages(messages),
            message_anchor: None,
            history_offset: 0,
            bottom_pane,
            session,
            hyperlink_cwd_provider: None,
            theme,
            theme_setting: ThemeSetting::Named(ThemeName::Dark),
            theme_name: ThemeName::Dark,
            current_turn: None,
            pending_slash_dispatches: Vec::new(),
            slash_image_restore_scope: uuid::Uuid::new_v4(),
            pending_slash_image_restores: std::collections::HashMap::new(),
            pending_prompt_restores: std::collections::HashMap::new(),
            recovered_prompts: VecDeque::new(),
            next_prompt_sequence: 0,
            queued_prompt_owners: Vec::new(),
            accepts_turn_events: false,
            session_clear_pending: false,
            has_seen_turn: false,
            current_compaction: None,
            queued_compact: None,
            ready_compact: None,
            turn_started_at: None,
            compacting_started_at: None,
            compacting_phase: None,
            compacting_unknown_phase: false,
            api_retry: None,
            activity: None,
            active_tool_id: None,
            active_tool_elapsed_ms: None,
            active_tool_kinds: Vec::new(),
            partial_assistant_text: String::new(),
            server_fallback_model: None,
            active_assistant_block_key: None,
            assistant_block_uuids: std::collections::HashMap::new(),
            pending_server_fallback_tombstones: std::collections::HashSet::new(),
            pending_refusal_continuation: None,
            background_boundary_id: uuid::Uuid::new_v4(),
            pending_backgrounding: None,
            response_chars: 0,
            spinner_verb: spinner::sample_verb(),
            current_todo: None,
            foreground_agents: Vec::new(),
            background_agents: Vec::new(),
            pending_prompts: VecDeque::new(),
            pending_images: Vec::new(),
            start: std::time::Instant::now(),
            export_dir: crate::export::default_export_dir(),
            cost: None,
            last_rate_limit_text: None,
            usage_accounts: None,
            usage_route: None,
            has_shown_overage_notification: false,
            subscription: None,
            status_line: None,
            pending_terminal_sequences: Vec::new(),
            tool_inputs: std::collections::HashMap::new(),
            collapse_group: None,
            activity_fold: None,
            collapse_group_id: None,
            collapse_ids: std::collections::HashSet::new(),
            collapse_fullscreen: false,
            brief_transcript: false,
            startup_view_mode_focus: false,
            focus_projection: crate::bottom_pane::view::FocusProjection::default(),
            focus_active_assistant_lines: 0,
            fusion_settings: None,
            permission_snapshot: None,
            plugin_snapshot: None,
            resume_rows: std::sync::Arc::default(),
            resume_rows_cwd: None,
            startup_recovery: None,
            connect_auth_methods: std::collections::BTreeMap::new(),
            connect_availability: std::collections::BTreeMap::new(),
            shell_expansion: None,
            orchestrator: None,
            task_registry: None,
            task_rows: Vec::new(),
            agents_snapshot_provider: None,
            agents_snapshot_cache: crate::bottom_pane::view::AgentsSnapshot::default(),
            agents_snapshot_last_refresh: None,
            sandbox_toggle: None,
            invoked_slash: String::new(),
            command_registry: None,
            goal_handler: None,
            last_btw_exchange: None,
            #[cfg(test)]
            focus_projection_full_scans: 0,
            #[cfg(test)]
            focus_projection_delta_bytes: 0,
            #[cfg(test)]
            focus_projection_delta_growths: 0,
        }
    }

    /// Wire the shared prompt shell-expansion provider (#3). After this, a
    /// prompt-type builtin whose `InjectMessage` body carries embedded
    /// `` !`git …` `` / ` ```! ` patterns (`/commit`, `/commit-push-pr`,
    /// `/security-review`) has those commands expanded through the real host
    /// runner + policy-backed gate before the content is submitted as a turn —
    /// 1:1 with claude-code expanding the body inside `getPromptForCommand`. A
    /// permission-deny / run failure aborts the whole prompt (nothing is
    /// submitted). Wired from the CLI `run_app` off the engine runtime.
    pub fn set_shell_expansion(
        &mut self,
        provider: std::sync::Arc<dyn command_api::ShellExpansionProvider>,
    ) {
        self.shell_expansion = Some(provider);
    }

    pub(crate) fn configure_session_bar(&mut self, bar: crate::bottom_pane::SessionBar) {
        self.transcript.set_session_spacing(true);
        self.bottom_pane.configure_session_bar(bar);
    }

    /// Update the terminal surface used by the read/search collapse classifier.
    /// Seal any open group first so a `/tui` transition cannot mix inline and
    /// fullscreen classification rules in one summary.
    pub fn set_collapse_fullscreen(&mut self, fullscreen: bool) {
        self.bottom_pane.set_session_screen(fullscreen);
        if self.collapse_fullscreen != fullscreen {
            self.finalize_collapse_group();
            self.collapse_fullscreen = fullscreen;
            self.brief_transcript = fullscreen && self.startup_view_mode_focus;
            if self.brief_transcript {
                self.sync_focus_projection();
            } else {
                self.focus_active_assistant_lines = 0;
            }
        }
    }

    /// Apply the merged startup `viewMode` preference from settings.
    pub fn set_startup_view_mode(&mut self, view_mode: Option<&str>) {
        self.startup_view_mode_focus = matches!(view_mode, Some("focus"));
        self.brief_transcript = self.collapse_fullscreen && self.startup_view_mode_focus;
        if self.brief_transcript {
            self.sync_focus_projection();
        } else {
            self.focus_projection = crate::bottom_pane::view::FocusProjection::default();
            self.focus_active_assistant_lines = 0;
        }
    }

    /// Wire the live engine handle the OrchestratorHandle-backed commands
    /// (`/context`, `/files`, `/usage`, `/effort`, `/goal`, `/compact`) run
    /// against, and build the ONE persistent `/goal` handler off it (its goal
    /// state lives in a handler-local `Arc<Mutex>`, so a per-call handler would
    /// lose it — see the `goal_handler` field). Wired from the CLI `run_app`
    /// off the engine runtime; `None` (every test widget) keeps those commands
    /// as graceful no-ops.
    pub fn set_orchestrator(
        &mut self,
        handle: std::sync::Arc<dyn lingxi_core::host::OrchestratorHandle>,
    ) {
        self.goal_handler = Some(command_api::builtins::goal::GoalHandler::new(
            handle.clone(),
        ));
        self.orchestrator = Some(handle);
    }

    pub(crate) fn set_mod_ui_selection(
        &self,
        selection: Option<lingxi_core::host::ModUiSelection>,
    ) {
        if let Some(handle) = self.orchestrator.as_ref() {
            handle.set_mod_ui_selection(selection);
        }
    }

    /// Replace the currently rendered terminal `AbovePrompt` Mod tree.
    pub(crate) fn set_mod_ui_render_tree(
        &mut self,
        tree: &lingxi_core::types::utf16_json::Utf16JsonProjection,
        max_rows: u16,
    ) {
        let lines = crate::mod_ui_render::tree_lines(tree, max_rows).unwrap_or_default();
        self.bottom_pane.set_mod_render_lines(lines, max_rows);
    }

    pub(crate) fn clear_mod_ui_render_tree(&mut self) {
        self.bottom_pane.clear_mod_render_lines();
    }

    /// A live AbovePrompt control may take an otherwise unused prompt key only
    /// when no composer draft, completion popup, or modal view owns it.
    pub(crate) fn mod_ui_button_press_allowed(&self) -> bool {
        self.bottom_pane.composer_is_empty()
            && !self.bottom_pane.completion_is_open()
            && !self.bottom_pane.has_active_view()
    }

    /// Remaining AbovePrompt rows inside the viewport after the live tail and
    /// all other bottom-pane content have settled.
    pub(crate) fn mod_ui_row_budget(
        &self,
        width: u16,
        terminal_rows: u16,
        is_fullscreen: bool,
    ) -> u16 {
        let viewport_rows = if is_fullscreen {
            terminal_rows
        } else {
            terminal_rows.min(20)
        };
        let running = self.pane_status().running;
        let above_pane = self
            .live_tail_height(width)
            .saturating_add(self.status_line_height());
        self.bottom_pane.mod_ui_row_budget_for(
            width,
            running,
            viewport_rows.saturating_sub(above_pane),
        )
    }

    /// The `AbovePrompt` render-site fact exposed to Mods.
    pub(crate) fn mod_ui_is_working(&self) -> bool {
        self.current_turn.is_some()
    }

    /// Attribute a selection to one rendered transcript entry, if possible.
    pub(crate) fn fullscreen_selection_request_id(
        &self,
        first_row: u16,
        last_row: u16,
        area: Rect,
    ) -> Option<String> {
        if self.brief_transcript {
            return None;
        }
        let status_height = u16::try_from(self.status_line_lines().len())
            .unwrap_or(u16::MAX)
            .min(area.height);
        let pane_height = self
            .bottom_pane
            .desired_height(area.width)
            .min(area.height.saturating_sub(status_height));
        let history_height = area.height.saturating_sub(status_height + pane_height);
        if first_row < area.y || last_row >= area.y.saturating_add(history_height) {
            return None;
        }
        let live_cwd = self
            .hyperlink_cwd_provider
            .as_ref()
            .map(|provider| provider());
        let snapshot_cwd = (!self.session.doctor.cwd.is_empty())
            .then(|| std::path::Path::new(self.session.doctor.cwd.as_str()));
        self.transcript
            .request_id_for_fullscreen_rows_at(
                usize::from(first_row - area.y),
                usize::from(last_row - area.y),
                usize::from(history_height),
                area.width,
                &self.theme,
                crate::terminal::hyperlinks_supported(),
                live_cwd.as_deref().or(snapshot_cwd),
                self.anchored_history_start(
                    area.width,
                    crate::terminal::hyperlinks_supported(),
                    live_cwd.as_deref().or(snapshot_cwd),
                    self.fullscreen_history_lines(
                        area.width,
                        crate::terminal::hyperlinks_supported(),
                        live_cwd.as_deref().or(snapshot_cwd),
                    )
                    .len(),
                ),
            )
            .map(str::to_owned)
    }

    /// Seed the below-composer permission-mode indicator from the resolved boot
    /// mode (claude-code `initialPermissionModeFromCLI`), and whether bypass is
    /// an available Shift+Tab cycle target (`--dangerously-skip-permissions` /
    /// `--allow-dangerously-skip-permissions`). Called once at TUI startup.
    pub fn set_permission_mode(
        &mut self,
        mode: permission::PermissionMode,
        bypass_available: bool,
        auto_available: bool,
    ) {
        self.bottom_pane.set_permission_mode(mode);
        self.bottom_pane.set_bypass_available(bypass_available);
        self.bottom_pane.set_auto_available(auto_available);
    }

    /// The pane has already updated its indicator. Apply the Shift+Tab
    /// selection off-loop when an engine is attached.
    fn cycle_permission_mode(&mut self, mode: permission::PermissionMode) -> ChatOutcome {
        if self.orchestrator.is_none() {
            return ChatOutcome::Continue;
        }
        ChatOutcome::SetPermissionMode(mode.wire_str().to_string())
    }

    /// Wire the composition-root's shared sandbox-enabled cell (the same
    /// `Arc<AtomicBool>` the bash tool reads via `sandbox_enabled_override`), so
    /// `/sandbox` flips sandboxing for the live session. `None` keeps `/sandbox`
    /// a graceful "unavailable" no-op.
    pub fn set_sandbox_toggle(&mut self, toggle: std::sync::Arc<std::sync::atomic::AtomicBool>) {
        // Also registered with the command registry: the completion popup's
        // `/sandbox` row shows live state (and hides when never wired).
        crate::command::register_sandbox_toggle(toggle.clone());
        self.sandbox_toggle = Some(toggle);
    }

    /// Wire the shared slash-command registry `/reload-skills` reloads (the
    /// SAME `Arc<RwLock<CommandRegistry>>` the dispatcher mutates). `None`
    /// (every test widget) keeps `/reload-skills` a graceful no-op.
    pub fn set_command_registry(
        &mut self,
        registry: std::sync::Arc<tokio::sync::RwLock<command_api::CommandRegistry>>,
    ) {
        // Snapshot the registry-backed commands (user commands, skills,
        // plugin/bundled) into the completion popup + dispatch-routing set.
        // `try_read` never blocks the render thread: this runs at startup wiring
        // time (no dispatcher contention) and after `/reload-skills` (whose
        // write lock is already released). A rare contended miss just leaves the
        // previous snapshot in place.
        if let Ok(reg) = registry.try_read() {
            self.bottom_pane
                .set_registry_commands(registry_slash_rows(&reg));
        }
        self.command_registry = Some(registry);
    }

    pub(crate) fn command_completion_is_open(&self) -> bool {
        self.bottom_pane.completion_is_open() && self.bottom_pane.composer().text().starts_with('/')
    }

    /// Wire the persistent prompt-history store (`~/.lingxi/history.jsonl`,
    /// cc 2.1.218): seeds the composer's up-arrow recall from disk and makes
    /// every submission persist through the locked/deduped writer. `None`
    /// (every test widget) keeps recall session-local.
    pub fn set_prompt_history_store(
        &mut self,
        store: std::sync::Arc<session::prompt_history::PromptHistoryStore>,
    ) {
        self.bottom_pane.set_prompt_history_store(store);
    }

    /// Override where `/export` writes transcripts (tests/embedders; the
    /// default is [`crate::export::default_export_dir`]).
    pub fn set_export_dir(&mut self, dir: std::path::PathBuf) {
        self.export_dir = dir;
    }

    /// Replace the startup [`SessionInfo`] snapshot the screens and the
    /// model picker render from.
    pub fn set_session(&mut self, session: SessionInfo) {
        self.bottom_pane
            .set_command_model(session.models.iter().find(|m| m.is_current));
        self.session = session;
    }

    /// Wire a live session-cwd reader for native-scrollback attachment links.
    /// The CLI supplies a closure over its shared `SessionCwd` cell, whose
    /// value changes when `/cd` succeeds. Keeping the reader as a callback
    /// leaves the TUI independent of the composition-root cell type while
    /// ensuring each flush resolves against the current, not boot, cwd.
    pub fn set_hyperlink_cwd_provider(
        &mut self,
        provider: std::sync::Arc<dyn Fn() -> std::path::PathBuf + Send + Sync>,
    ) {
        self.bottom_pane.cwd_provider = Some(provider.clone());
        self.hyperlink_cwd_provider = Some(provider);
    }

    /// Apply a theme preference live: resolve it (`Auto` consults the OSC-11
    /// cache / `$COLORFGBG` / color depth) and swap the render palette on the
    /// transcript flush path and the bottom pane. Used by the startup theme
    /// load in [`crate::app::run_app`] and the `/theme` picker commit.
    pub fn set_theme(&mut self, setting: ThemeSetting) {
        self.theme_setting = setting;
        self.theme_name = setting.resolve();
        self.theme = theme_for(self.theme_name);
        self.bottom_pane.set_theme(self.theme);
    }

    /// Apply persisted UI preferences read from `settings.json` at startup:
    /// `verbose`, `editorMode`/vim, and 2.1.208 `vimInsertModeRemaps`. Each is
    /// `None` when unset. Best-effort — an absent/unreadable settings file just
    /// leaves the session defaults.
    pub fn apply_startup_prefs(
        &mut self,
        verbose: Option<bool>,
        vim: Option<bool>,
        vim_insert_mode_remaps: Option<BTreeMap<String, String>>,
    ) {
        if let Some(v) = verbose {
            self.bottom_pane.set_verbose(v);
            self.transcript.set_verbose(v);
        }
        if let Some(remaps) = vim_insert_mode_remaps {
            self.bottom_pane.set_vim_insert_mode_remaps(remaps);
        }
        if let Some(v) = vim {
            if self.bottom_pane.vim_enabled() != v {
                self.bottom_pane.toggle_vim();
            }
        }
    }

    /// Apply the merged `emojiCompletionEnabled` setting to the composer.
    pub fn set_emoji_completion_enabled(&mut self, enabled: bool) {
        self.bottom_pane.set_emoji_completion_enabled(enabled);
    }

    /// Tell the composer whether this mounted TUI controls an attached
    /// background PTY session. Attached ← confirmation detaches instead of
    /// opening another agents picker.
    pub fn set_attached_background_session(&mut self, attached: bool) {
        self.bottom_pane.set_attached_background_session(attached);
    }

    /// The active theme preference (`/theme` picker current marker; tests).
    #[must_use]
    pub fn theme_setting(&self) -> ThemeSetting {
        self.theme_setting
    }

    /// The resolved name of the active theme (`/status` row; tests).
    #[must_use]
    pub fn theme_name(&self) -> ThemeName {
        self.theme_name
    }

    /// Bind cancellation of session timers at the terminal interrupt boundary.
    pub fn set_loop_interrupt(&mut self, callback: std::sync::Arc<dyn Fn() + Send + Sync>) {
        self.loop_interrupt = Some(callback);
    }

    /// Route one key press: feed the pane the current turn status (Ctrl-C
    /// routing depends on it), route through the pane's layered input
    /// handling (active view, completion, vim, composer), execute the
    /// returned intent, then surface the next queued permission if the key
    /// resolved the open prompt.
    pub fn restore_link_draft(&mut self, text: &str) {
        self.bottom_pane.restore_composer_text(text);
    }
    pub fn anchor_message(&mut self, uuid: String) {
        self.message_anchor = Some(uuid);
        self.history_offset = 0;
        self.brief_transcript = false;
    }
    pub fn handle_key(&mut self, key: KeyEvent) -> ChatOutcome {
        if self.message_anchor.is_some() {
            match key.code {
                crossterm::event::KeyCode::PageUp => {
                    self.history_offset -= 10;
                    return ChatOutcome::Continue;
                }
                crossterm::event::KeyCode::PageDown => {
                    self.history_offset += 10;
                    return ChatOutcome::Continue;
                }
                crossterm::event::KeyCode::End => {
                    self.message_anchor = None;
                    self.history_offset = 0;
                    return ChatOutcome::Continue;
                }
                _ => (),
            }
        }
        if self.session_clear_pending {
            return if key.kind == crossterm::event::KeyEventKind::Press
                && key
                    .modifiers
                    .contains(crossterm::event::KeyModifiers::CONTROL)
                && matches!(key.code, crossterm::event::KeyCode::Char('c' | 'C'))
            {
                ChatOutcome::Quit
            } else {
                ChatOutcome::Continue
            };
        }
        // Only an Esc/Ctrl-C the pane will NOT consume locally is a session
        // abort. `has_active_view()` reads the view stack alone, so without the
        // extra conjuncts an Esc that merely clears the composer, closes the
        // completion popup, or leaves vim INSERT would silently kill an armed
        // `/loop` with no user-visible notice.
        if key.kind == crossterm::event::KeyEventKind::Press
            && !self.bottom_pane.has_active_view()
            && !self.bottom_pane.completion_is_open()
            && self.bottom_pane.composer_is_empty()
            && !(key.code == crossterm::event::KeyCode::Esc && self.bottom_pane.vim_insert_mode())
            && (key.code == crossterm::event::KeyCode::Esc
                || (key.modifiers == crossterm::event::KeyModifiers::CONTROL
                    && matches!(key.code, crossterm::event::KeyCode::Char('c' | 'C'))))
        {
            if let Some(cancel) = &self.loop_interrupt {
                cancel();
            }
        }
        if key.kind == crossterm::event::KeyEventKind::Press {
            if let Some(registry) = &self.task_registry {
                registry.update_shell_session_activity(true, self.current_turn.is_some(), true);
            }
        }
        self.bottom_pane.set_task_running(self.pane_status());
        // Ctrl-L is the conventional terminal redraw chord. The background
        // attach server injects this once after acquiring the controller lease
        // so committed history is rebuilt on the new terminal instead of
        // replaying an arbitrary ANSI byte tail.
        if key.kind == crossterm::event::KeyEventKind::Press
            && key.modifiers == crossterm::event::KeyModifiers::CONTROL
            && matches!(key.code, crossterm::event::KeyCode::Char('l' | 'L'))
        {
            return ChatOutcome::ForceRedraw;
        }
        // A turn-owned modal must not swallow the cancellation chord.  The
        // permission/question/access views intentionally own ordinary input,
        // but Ctrl-C cancels their parent turn and drops the response sender.
        // Route it before the view stack so no stale prompt can remain open
        // while a Block tool is naturally finishing cancellation.
        if key.kind == crossterm::event::KeyEventKind::Press
            && key.modifiers == crossterm::event::KeyModifiers::CONTROL
            && matches!(key.code, crossterm::event::KeyCode::Char('c' | 'C'))
            && (self.current_turn.is_some()
                || self.current_compaction.is_some()
                || self
                    .pending_slash_dispatches
                    .iter()
                    .any(PendingSlashDispatch::is_pending))
        {
            return self.on_pane_outcome(BottomPaneOutcome::Interrupt);
        }
        // Ctrl+B — claude-code's `task:background` chord (`mie`): move every
        // backgroundable task to the background (`zM`).
        //
        // Two gates, both the oracle's. `Dl()` (background tasks disabled) skips
        // the chord entirely, and `H_t()` — is anything backgroundable at all —
        // decides whether the chord is consumed. With nothing to background it
        // falls through to ordinary input rather than swallowing a keystroke.
        // The oracle shows no text here; its `rko` only flips the persisted
        // `hasUsedBackgroundTask` flag that governs the hint's visibility
        // elsewhere, so nothing is printed.
        if !self.bottom_pane.has_active_view()
            && key.kind == crossterm::event::KeyEventKind::Press
            && key.modifiers == crossterm::event::KeyModifiers::CONTROL
            && matches!(key.code, crossterm::event::KeyCode::Char('b' | 'B'))
            && !lingxi_core::host::env::background_tasks_disabled()
            && self.background_all_tasks()
        {
            return ChatOutcome::Continue;
        }
        // Ctrl+V / Alt+V: paste an IMAGE from the system clipboard (codex
        // `chatwidget/interaction.rs`). Bracketed paste only carries text —
        // a copied screenshot never arrives as `Event::Paste`, so it needs an
        // explicit chord. Gated on no modal view owning the keyboard, and the
        // (potentially slow) clipboard read runs OFF this render thread: the
        // app spawns it and delivers via [`Self::clipboard_image_result`].
        if !self.bottom_pane.has_active_view()
            && key.kind == crossterm::event::KeyEventKind::Press
            && key.modifiers.intersects(
                crossterm::event::KeyModifiers::CONTROL | crossterm::event::KeyModifiers::ALT,
            )
            && matches!(key.code, crossterm::event::KeyCode::Char(c) if c.eq_ignore_ascii_case(&'v'))
        {
            self.open_next_queued_prompt();
            return ChatOutcome::PasteImage;
        }
        // Manual compaction replaces the whole live history atomically. Keep
        // accepting edits while it runs, but do not submit a new prompt until
        // the compact task has emitted `CompactEnded`; otherwise the turn can
        // append to the old history between the compactor snapshot and swap.
        // Modified Enter remains available for inserting a newline.
        if self.current_compaction.is_some()
            && !self.bottom_pane.has_active_view()
            && key.kind == crossterm::event::KeyEventKind::Press
            && key.code == crossterm::event::KeyCode::Enter
            && key.modifiers.is_empty()
        {
            self.open_next_queued_prompt();
            return ChatOutcome::Continue;
        }
        let outcome = self.bottom_pane.handle_key(key);
        let outcome = self.on_pane_outcome(outcome);
        self.open_next_queued_prompt();
        outcome
    }

    /// Toggle the non-bracketed paste-burst heuristic (tests/embedders;
    /// codex `set_disable_paste_burst`).
    pub fn set_disable_paste_burst(&mut self, disabled: bool) {
        self.bottom_pane.set_disable_paste_burst(disabled);
    }

    /// Whether paste-burst state is pending (held first char / buffering):
    /// the app shortens its input-poll timeout while true so held chars echo
    /// within ~10ms instead of a full redraw interval.
    #[must_use]
    pub fn paste_burst_pending(&self) -> bool {
        self.bottom_pane.paste_burst_pending()
    }

    /// Reset only the native-terminal commit cursor; conversation state stays
    /// intact and is emitted again on the next render tick.
    pub(crate) fn reset_terminal_commit(&mut self) {
        self.transcript.reset_terminal_commit();
    }

    pub(crate) fn take_terminal_replay_required(&mut self) -> bool {
        self.transcript.take_terminal_replay_required()
    }

    /// Tick hook: flush a DUE non-bracketed paste burst (held first char or
    /// completed burst). The app calls this once per UI tick; a burst-pasted
    /// image path routes through the normal pane-outcome mapping (it becomes
    /// an image message exactly like a bracketed paste of that path).
    pub fn pump_paste_burst(&mut self) -> ChatOutcome {
        match self.bottom_pane.flush_paste_burst_if_due() {
            Some(outcome) => self.on_pane_outcome(outcome),
            None => ChatOutcome::Continue,
        }
    }

    /// Advance time-based modal behavior once per app tick. In particular,
    /// this lets an idle AskUserQuestion countdown resolve its response
    /// channel and pop the view without requiring a key press.
    pub fn pump_view_timeout(&mut self) -> bool {
        let had_prompt = self.has_open_interactive_prompt();
        let agents_changed = self.refresh_agents_view();
        let (outcome, view_updated) = self.bottom_pane.handle_view_tick(Instant::now());
        let chat_outcome = self.on_pane_outcome(outcome);
        debug_assert!(matches!(chat_outcome, ChatOutcome::Continue));
        self.open_next_queued_prompt();
        self.pump_held_peer();
        // If a modal was open this tick, redraw even if it just popped
        // (otherwise the expired view stays on screen until the next key).
        had_prompt || agents_changed || view_updated
    }

    fn pump_held_peer(&mut self) {
        if self.has_open_interactive_prompt() {
            return;
        }
        if self
            .bottom_pane
            .view_stack()
            .contains::<crate::bottom_pane::held_peer_view::HeldPeerView>()
        {
            return;
        }
        if let Some(held) = lingxi_core::host::uds_inbox::next_unannounced_held() {
            self.bottom_pane.show_held_peer(held);
        }
    }

    /// Deliver the off-thread clipboard-image read's result (the
    /// [`ChatOutcome::PasteImage`] round-trip): attach the temp PNG on
    /// success, surface the failure as a red transcript line otherwise.
    pub fn clipboard_image_result(&mut self, result: Result<String, String>) {
        match result {
            Ok(path) => {
                let _ = self.push_image(&path);
            }
            Err(err) => {
                self.transcript.push_message(RenderedMessage::SystemText {
                    body: format!("Failed to paste image: {err}"),
                    timestamp: 0,
                    is_error: true,
                });
                self.sync_focus_projection();
            }
        }
    }

    /// Route a bracketed paste through the pane (active view first, then
    /// image-path detection, then composer insertion).
    pub fn handle_paste(&mut self, text: &str) -> ChatOutcome {
        let outcome = self.bottom_pane.handle_paste(text);
        let outcome = self.on_pane_outcome(outcome);
        self.open_next_queued_prompt();
        outcome
    }

    /// Commit the active streaming cell — but DISCARD it if it's the empty
    /// `AssistantTextCell` placeholder [`TurnEvent::TurnStarted`] opens. Used
    /// at every flush point that can fire before any assistant text streams (a
    /// leading tool call, a thinking-first turn, or a tool-only turn), so no
    /// stray bare `●` marker is committed with no body.
    /// Re-render the open fold into the transcript's active slot (is_active =
    /// true). Called after every absorbed start/result so the live line updates.
    fn render_active_collapse(&mut self) {
        let cell = match &self.collapse_group {
            Some(group) => RenderedMessage::CollapsedReadSearch {
                search_count: group.search_count(),
                read_count: group.read_count(),
                list_count: group.list_count(),
                repl_count: group.repl_count(),
                mcp_call_count: group.mcp_call_count(),
                mcp_server_names: group.mcp_server_names(),
                bash_count: group.bash_count(),
                is_active: true,
                group_id: self
                    .collapse_group_id
                    .clone()
                    .unwrap_or_else(lingxi_core::types::ToolUseId::new),
                latest_hint: group.latest_hint().map(str::to_string),
                entries: group.entries().to_vec(),
                mem_read: 0,
                mem_search: 0,
                mem_write: group.memory_write_count(),
            },
            None => return,
        };
        self.transcript
            .set_active(crate::history_cell::cell_for_message(cell));
    }

    /// Seal the open fold: drop the live active cell and commit the finalized
    /// (is_active = false) collapsed variant. No-op when no fold is open.
    fn finalize_activity_fold(&mut self) {
        if let Some(mut fold) = self.activity_fold.take() {
            fold.thinking = false;
            fold.sealed = true;
            self.transcript.set_active(Box::new(fold));
            self.transcript.flush_active();
        }
    }

    fn render_activity_fold(&mut self) {
        if let Some(fold) = &self.activity_fold {
            self.transcript.set_active(Box::new(fold.clone()));
        }
    }

    fn finalize_collapse_group(&mut self) {
        self.finalize_activity_fold();
        let Some(group) = self.collapse_group.take() else {
            return;
        };
        let group_id = self
            .collapse_group_id
            .take()
            .unwrap_or_else(lingxi_core::types::ToolUseId::new);
        self.collapse_ids.clear();
        self.transcript
            .set_active(crate::history_cell::cell_for_message(
                RenderedMessage::CollapsedReadSearch {
                    search_count: group.search_count(),
                    read_count: group.read_count(),
                    list_count: group.list_count(),
                    repl_count: group.repl_count(),
                    mcp_call_count: group.mcp_call_count(),
                    mcp_server_names: group.mcp_server_names(),
                    bash_count: group.bash_count(),
                    is_active: false,
                    group_id,
                    latest_hint: None,
                    entries: group.entries().to_vec(),
                    mem_read: 0,
                    mem_search: 0,
                    mem_write: group.memory_write_count(),
                },
            ));
        self.transcript.flush_active();
    }

    /// Drop the in-flight aggregate when a fallback tombstone removed its
    /// active transcript cell. Tool rows retain independent UUIDs, so the
    /// group disappears only after every member row was reported superseded.
    fn clear_removed_collapse_group(&mut self) {
        if self.transcript.active_cell().is_none() {
            self.activity_fold = None;
        }
        if self.collapse_group.is_none() || self.transcript.active_cell().is_some() {
            return;
        }
        self.collapse_group = None;
        self.collapse_group_id = None;
        for id in self.collapse_ids.drain() {
            self.tool_inputs.remove(&id);
        }
    }

    fn flush_or_discard_active(&mut self) {
        let empty = self
            .transcript
            .mutate_active(|cell| {
                cell.as_any()
                    .downcast_ref::<AssistantTextCell>()
                    .is_some_and(|a| a.body().is_empty())
            })
            .unwrap_or(false);
        if empty {
            self.transcript.discard_active();
        } else {
            self.transcript.flush_active();
        }
    }

    fn finish_assistant_fragment(&mut self) {
        self.transcript.mutate_active(|cell| {
            if let Some(assistant) = cell.as_any_mut().downcast_mut::<AssistantTextCell>() {
                assistant.finish_text_fragment();
            }
        });
    }

    /// Fold one streaming event from the orchestrator bridge into the
    /// transcript: `TurnStarted` opens an empty active assistant cell,
    /// `TextDelta` mutates it in place, `ToolUseStart`/`ToolUseResult` render
    /// the tool-call + result cells (and set/clear the spinner activity),
    /// `TurnEnded` finalizes the active cell (moves it to the committed
    /// history) and clears the in-flight cancel token. `CostUpdated` refreshes
    /// the status-row cost, `ContextPressure` sets/clears the pane banner,
    /// `CompactionCompleted` folds a compact-boundary marker, `RateLimit`
    /// composes a transcript notice, `TerminalSequence` stages a write-through
    /// escape, `SystemNotice`/`BashOutput` push system/bash-output rows — every
    /// bridge-emitted variant is handled (no wildcard drop).
    pub fn apply_turn_event(&mut self, event: TurnEvent) {
        if self.session_clear_pending
            && (is_live_turn_event(&event)
                || matches!(
                    &event,
                    TurnEvent::TurnStarted
                        | TurnEvent::TurnStartedWithCancel(_)
                        | TurnEvent::CostSnapshotUpdated(_)
                ))
        {
            return;
        }
        if let TurnEvent::TurnStartedWithCancel(cancel) = &event {
            self.current_turn = Some(cancel.clone());
        }
        let focus_refresh = focus_refresh_for_turn_event(&event);
        let belongs_to_manual_compaction = self.current_compaction.is_some()
            && matches!(
                &event,
                TurnEvent::CompactionCompleted { .. }
                    | TurnEvent::CompactStarted
                    | TurnEvent::CompactPhase { .. }
                    | TurnEvent::CompactEnded
            );
        let is_initial_session_cost =
            !self.has_seen_turn && matches!(&event, TurnEvent::CostUpdated(_));
        if !self.accepts_turn_events
            && is_live_turn_event(&event)
            && !belongs_to_manual_compaction
            && !is_initial_session_cost
        {
            return;
        }
        match event {
            TurnEvent::SessionCleared {
                session_id,
                home,
                cwd,
            } => {
                if !self.session_clear_pending {
                    return;
                }
                self.session_clear_pending = false;
                self.clear_transcript();
                self.has_seen_turn = false;
                self.current_turn = None;
                self.current_compaction = None;
                self.api_retry = None;
                self.active_tool_elapsed_ms = None;
                self.turn_started_at = None;
                self.activity = None;
                self.partial_assistant_text.clear();
                self.server_fallback_model = None;
                self.active_assistant_block_key = None;
                self.assistant_block_uuids.clear();
                self.pending_server_fallback_tombstones.clear();
                self.pending_refusal_continuation = None;
                self.active_tool_id = None;
                self.active_tool_kinds.clear();
                self.background_boundary_id = uuid::Uuid::new_v4();
                self.slash_image_restore_scope = uuid::Uuid::new_v4();
                self.pending_slash_image_restores.clear();
                let transcript_path = session::jsonl::path::session_path(
                    &home,
                    &cwd.display().to_string(),
                    &session_id,
                )
                .display()
                .to_string();
                self.with_status_line(|status| {
                    status.data.session_id = session_id.clone();
                    status.data.transcript_path = transcript_path;
                    status.data.cwd = cwd.clone();
                    status.dirty = true;
                });
                if !session::prompt_history::PromptHistoryStore::disabled_by_env() {
                    self.bottom_pane
                        .reset_prompt_history_store(std::sync::Arc::new(
                            session::prompt_history::PromptHistoryStore::new(
                                &home,
                                &cwd,
                                Some(session_id),
                            ),
                        ));
                }
            }
            TurnEvent::SessionClearFailed(error) => {
                if !self.session_clear_pending {
                    return;
                }
                self.session_clear_pending = false;
                let _ =
                    self.show_system_text(&format!("Could not clear conversation: {error}"), true);
            }
            TurnEvent::SlashImagesResolved {
                dispatch_id,
                image_paths,
            } => {
                let scope = self.pending_slash_image_restores.remove(&dispatch_id);
                if scope == Some(self.slash_image_restore_scope) {
                    if let Some(image_paths) = image_paths {
                        self.restore_pending_images(image_paths);
                    }
                }
            }
            TurnEvent::PromptAdmissionResolved {
                row_token,
                admitted,
            } => {
                if let Some(prompt) = self.pending_prompt_restores.remove(&row_token) {
                    if !admitted {
                        if prompt.owns_unstarted_turn && self.turn_started_at.is_none() {
                            self.current_turn = None;
                            self.accepts_turn_events = false;
                        }
                        self.transcript.remove_unadmitted_user_row(&row_token);
                        self.recovered_prompts.push_back(prompt);
                        self.restore_recovered_prompt_if_available();
                        let _ = self.show_system_text(
                            "Prompt was not admitted; its draft and attachments are retained.",
                            true,
                        );
                    }
                }
            }
            TurnEvent::TurnStarted | TurnEvent::TurnStartedWithCancel(_) => {
                self.accepts_turn_events = true;
                self.has_seen_turn = true;
                self.finalize_collapse_group();
                self.server_fallback_model = None;
                self.active_assistant_block_key = None;
                self.assistant_block_uuids.clear();
                self.pending_server_fallback_tombstones.clear();
                self.pending_refusal_continuation = None;
                self.turn_started_at = Some(std::time::Instant::now());
                self.activity = None;
                self.active_tool_id = None;
                self.active_tool_elapsed_ms = None;
                self.active_tool_kinds.clear();
                self.partial_assistant_text.clear();
                self.background_boundary_id = uuid::Uuid::new_v4();
                self.api_retry = None;
                self.response_chars = 0;
                self.foreground_agents.clear();
                self.sync_running_agents();
                self.current_todo = current_todo_from_plan(self.bottom_pane.planned_tasks());
                // Draw a fresh random verb for this turn (claude-code
                // `useState(() => sample(getSpinnerVerbs()))` — one verb per
                // turn, no rotation within it).
                self.spinner_verb = spinner::sample_verb();
                // A straggler active cell (missed TurnEnded) is finalized (or
                // discarded if it's the empty placeholder) before the new
                // streaming reply opens.
                self.flush_or_discard_active();
                self.transcript.start_assistant_response();
                self.transcript
                    .set_active(Box::new(AssistantTextCell::new(String::new())));
            }
            TurnEvent::ServerFallbackQueryModelChange { to_model } => {
                // This is a per-query observation, not a `/model` selection.
                // The current output sink carries no main/child scope, so keep
                // it local instead of mutating the global model snapshot.
                self.server_fallback_model = Some(to_model);
            }
            TurnEvent::AssistantBlockStart { block_key } => {
                let continuation = self.pending_refusal_continuation.take();
                if let Some(previous_key) = self.active_assistant_block_key.take() {
                    self.assistant_block_uuids.remove(&previous_key);
                }
                if continuation.is_some() {
                    self.finalize_collapse_group();
                    self.flush_or_discard_active();
                } else if self.collapse_group.is_none() && self.activity_fold.is_none() {
                    self.flush_or_discard_active();
                }

                // Tool blocks can follow one another inside a collapsed run;
                // retain that active group until its next visible text/tool
                // event decides whether it continues. Otherwise open a row
                // placeholder for this block's incoming text.
                if self.collapse_group.is_none() && self.activity_fold.is_none() {
                    let seed = continuation
                        .as_ref()
                        .filter(|(_, display)| *display)
                        .map(|(text, _)| text.clone())
                        .unwrap_or_default();
                    if !seed.is_empty() {
                        self.partial_assistant_text.push_str(&seed);
                    }
                    self.transcript
                        .set_active(Box::new(AssistantTextCell::new(seed)));
                }
                self.active_assistant_block_key = Some(block_key);
                if let Some(uuid) = self.assistant_block_uuids.get(&block_key).cloned() {
                    if self.collapse_group.is_some() || self.activity_fold.is_some() {
                        self.transcript.identify_active_row_uuid(uuid);
                    } else {
                        self.transcript.identify_active_row(uuid);
                    }
                }
            }
            TurnEvent::AssistantBlockIdentity {
                block_key,
                message_uuid,
            } => {
                self.assistant_block_uuids
                    .insert(block_key, message_uuid.clone());
                if self.active_assistant_block_key == Some(block_key) {
                    if self.collapse_group.is_some() || self.activity_fold.is_some() {
                        self.transcript.identify_active_row_uuid(message_uuid);
                    } else {
                        self.transcript.identify_active_row(message_uuid);
                    }
                }
            }
            TurnEvent::ServerFallbackTombstone {
                message,
                display_only: _,
            } => {
                // A tombstone edits only this TUI's displayed transcript. The
                // history writer owns persistence and has already received
                // the matching removal request.
                let uuid = message.uuid.as_uuid().to_string();
                self.pending_server_fallback_tombstones.insert(uuid.clone());
                let tombstoned = self
                    .pending_server_fallback_tombstones
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>();
                self.transcript.remove_transcript_rows(&tombstoned);
                self.clear_removed_collapse_group();
                self.assistant_block_uuids
                    .retain(|_, candidate| candidate != &uuid);
                self.partial_assistant_text = self.transcript.current_turn_assistant_text();
            }
            TurnEvent::RefusalContinuation {
                phase: lingxi_core::host::RefusalContinuationPhase::Begin,
                salvage_text,
                join: lingxi_core::host::RefusalContinuationJoin::Exact,
                replaces_uuids,
                display_salvage_text,
            } => {
                self.finalize_collapse_group();
                let replaced = replaces_uuids
                    .into_iter()
                    .map(|uuid| uuid.as_uuid().to_string())
                    .collect::<Vec<_>>();
                self.pending_server_fallback_tombstones.extend(replaced);
                let tombstoned = self
                    .pending_server_fallback_tombstones
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>();
                self.transcript.remove_transcript_rows(&tombstoned);
                self.clear_removed_collapse_group();
                self.partial_assistant_text = self.transcript.current_turn_assistant_text();
                self.pending_refusal_continuation = Some((salvage_text, display_salvage_text));
                self.active_assistant_block_key = None;
            }
            TurnEvent::TextBoundary => {
                self.finish_assistant_fragment();
            }
            TurnEvent::MessageIdentity(id) => {
                self.finish_assistant_fragment();
                if self.activity_fold.is_none() {
                    self.flush_or_discard_active();
                }
                self.transcript.identify_assistant_response(id);
                if let Some(block_key) = self.active_assistant_block_key.take() {
                    self.assistant_block_uuids.remove(&block_key);
                }
            }
            TurnEvent::MessageRetracted(id) => {
                self.transcript.retract_assistant_response(id);
                self.partial_assistant_text = self.transcript.current_turn_assistant_text();
            }
            TurnEvent::TextDelta(delta) => {
                self.finalize_collapse_group();
                // Content arrived → the retried request succeeded; drop any
                // "Retrying…" status so the normal spinner/stream resumes.
                self.api_retry = None;
                self.response_chars = self
                    .response_chars
                    .saturating_add(delta.chars().count() as u64);
                self.partial_assistant_text.push_str(&delta);
                let appended = self
                    .transcript
                    .mutate_active(|cell| {
                        if let Some(assistant) =
                            cell.as_any_mut().downcast_mut::<AssistantTextCell>()
                        {
                            assistant.append(&delta);
                            true
                        } else {
                            false
                        }
                    })
                    .unwrap_or(false);
                if !appended {
                    self.transcript.flush_active();
                    self.transcript
                        .set_active(Box::new(AssistantTextCell::new(delta)));
                }
            }
            TurnEvent::TextDeltaUtf16(units) => {
                self.finalize_collapse_group();
                self.api_retry = None;
                let mut update = None;
                let appended = self
                    .transcript
                    .mutate_active(|cell| {
                        if let Some(assistant) =
                            cell.as_any_mut().downcast_mut::<AssistantTextCell>()
                        {
                            let edit = assistant.append_utf16(&units);
                            update = Some((edit.remove_scalars, edit.append.to_owned()));
                            true
                        } else {
                            false
                        }
                    })
                    .unwrap_or(false);
                if !appended {
                    self.transcript.flush_active();
                    let mut cell = AssistantTextCell::new(String::new());
                    let edit = cell.append_utf16(&units);
                    update = Some((edit.remove_scalars, edit.append.to_owned()));
                    self.transcript.set_active(Box::new(cell));
                }
                let (remove, suffix) = update.expect("active assistant text was updated");
                for _ in 0..remove {
                    self.partial_assistant_text.pop();
                }
                self.partial_assistant_text.push_str(&suffix);
                self.response_chars = self
                    .response_chars
                    .saturating_sub(remove as u64)
                    .saturating_add(suffix.chars().count() as u64);
            }
            TurnEvent::ThinkingDelta(delta) => {
                self.response_chars = self
                    .response_chars
                    .saturating_add(delta.chars().count() as u64);
                if delta.trim().is_empty() && self.activity_fold.is_none() {
                    return;
                }
                if self.activity_fold.is_none() {
                    self.finalize_collapse_group();
                    self.flush_or_discard_active();
                    self.activity_fold = Some(crate::history_cell::tool::ActivityFoldCell {
                        key: "activity",
                        reasoning: String::new(),
                        thinking: true,
                        sealed: false,
                        entries: Vec::new(),
                    });
                }
                if let Some(fold) = &mut self.activity_fold {
                    fold.reasoning.push_str(&delta);
                    fold.thinking = true;
                }
                self.render_activity_fold();
            }
            TurnEvent::ToolUseStart { id, tool, input } => {
                let block_uuid = self
                    .active_assistant_block_key
                    .take()
                    .and_then(|key| self.assistant_block_uuids.remove(&key));
                self.activity = Some(activity_label(&tool));
                self.active_tool_id = Some(id.clone());
                self.active_tool_elapsed_ms = Some(0);
                self.active_tool_kinds.push((id.clone(), tool.clone()));
                // (Gap B) A `TodoWrite` replaces the whole session todo list
                // each call, so its input is the authoritative source for the
                // spinner's "current todo" (claude-code derives `currentTodo`
                // from the live `tasksV2` list — `Spinner.tsx:162`). Refresh
                // on the START event so the verb tracks the new in-progress
                // task as soon as it's written, not only after the (later)
                // tool result returns. Assigned unconditionally (including
                // `None`) so a `TodoWrite` with no active task clears a
                // stale one.
                if tool == "TodoWrite" {
                    let tasks = planned_tasks_from_todowrite_input(&input);
                    self.current_todo = current_todo_from_plan(&tasks);
                    self.bottom_pane.set_planned_tasks(tasks);
                }
                if is_agent_tool(&tool) {
                    self.foreground_agents
                        .push(agent_status_from_tool_start(&id, &input));
                    self.sync_running_agents();
                }
                // Commit any streamed assistant text ABOVE the tool call, then
                // render the tool-use header (`● {tool}` + input) into the
                // transcript. Consecutive reasoning and calls share a disclosure;
                // assistant prose still seals that activity at its visible boundary.
                // Remember the input so the paired result can render the
                // Edit/Write diff (see `ToolUseResult`).
                let activity_key =
                    crate::history_cell::tool::transcript_activity_key(&tool, &input);
                if let Some(key) = activity_key {
                    if self
                        .activity_fold
                        .as_ref()
                        .is_some_and(|fold| !fold.entries.is_empty() && fold.key != key)
                    {
                        self.finalize_activity_fold();
                    }
                    if self.activity_fold.is_none() {
                        self.finalize_collapse_group();
                        self.flush_or_discard_active();
                        self.activity_fold = Some(crate::history_cell::tool::ActivityFoldCell {
                            key,
                            reasoning: String::new(),
                            thinking: false,
                            sealed: false,
                            entries: Vec::new(),
                        });
                    }
                    self.tool_inputs.insert(id.clone(), input.clone());
                    if let Some(fold) = &mut self.activity_fold {
                        fold.key = key;
                        fold.thinking = false;
                        fold.entries.push(crate::history_cell::tool::ActivityEntry {
                            id: id.to_string(),
                            tool,
                            input,
                            result: None,
                        });
                    }
                    if let Some(uuid) = block_uuid {
                        self.transcript.identify_active_row_uuid(uuid);
                    }
                    self.render_activity_fold();
                    self.apply_focus_refresh(focus_refresh);
                    return;
                }
                // Collapsed read/search fold (client-side streaming accumulator,
                // design doc §4): a collapsible use is absorbed into the active
                // fold instead of committing its own ●/⎿ cells.
                if tui_core::collapse::classify(tool.as_str(), &input, self.collapse_fullscreen)
                    .is_collapsible
                {
                    if self
                        .collapse_group
                        .as_ref()
                        .is_some_and(|group| !group.can_absorb(&tool, &input))
                    {
                        self.finalize_collapse_group();
                    }
                    if self.collapse_group.is_none() {
                        self.flush_or_discard_active();
                        self.collapse_group =
                            Some(tui_core::collapse::CollapseGroup::with_fullscreen(
                                self.collapse_fullscreen,
                            ));
                        self.collapse_group_id = Some(id.clone());
                    }
                    if let Some(group) = self.collapse_group.as_mut() {
                        group.absorb_start_with_id(&id.to_string(), &tool, &input);
                    }
                    if let Some(uuid) = block_uuid {
                        self.transcript.identify_active_row_uuid(uuid);
                    }
                    self.collapse_ids.insert(id.clone());
                    self.tool_inputs.insert(id.clone(), input.clone());
                    self.render_active_collapse();
                    self.apply_focus_refresh(focus_refresh);
                    return;
                }
                // A non-collapsible tool use breaks any open fold.
                self.finalize_collapse_group();
                self.flush_or_discard_active();
                self.tool_inputs.insert(id.clone(), input.clone());
                self.transcript
                    .push_message(RenderedMessage::AssistantToolUse { id, tool, input });
                if let Some(uuid) = block_uuid {
                    self.transcript.identify_latest_committed_row(uuid);
                }
            }
            TurnEvent::ToolHeartbeat {
                id,
                tool,
                elapsed_ms,
            } => {
                // Heartbeats are live liveness state, not transcript history.
                // Ignore a late heartbeat once the matching result (or a newer
                // tool start) has moved the active id forward.
                if self.active_tool_id.as_ref() == Some(&id) {
                    self.activity = Some(activity_label(&tool));
                    self.active_tool_elapsed_ms = Some(elapsed_ms);
                }
            }
            TurnEvent::ToolHeartbeatBatch { heartbeats } => {
                for heartbeat in heartbeats.drain() {
                    self.apply_turn_event(TurnEvent::ToolHeartbeat {
                        id: heartbeat.id,
                        tool: heartbeat.tool,
                        elapsed_ms: heartbeat.elapsed_ms,
                    });
                }
            }
            TurnEvent::ToolUseResult { id, tool, result } => {
                self.active_tool_kinds
                    .retain(|(active_id, _)| active_id != &id);
                if is_plan_tool(&tool) {
                    let input = self.tool_inputs.get(&id).cloned().unwrap_or_default();
                    self.apply_plan_tool_result(&tool, &input, &result);
                }
                if is_agent_tool(&tool) {
                    self.foreground_agents
                        .retain(|agent| agent.id != id.to_string());
                    self.sync_running_agents();
                }
                if self.active_tool_id.as_ref() == Some(&id) {
                    self.activity = None;
                    self.active_tool_id = None;
                    self.active_tool_elapsed_ms = None;
                }
                if let Some(entry) = self.activity_fold.as_mut().and_then(|fold| {
                    fold.entries
                        .iter_mut()
                        .find(|entry| entry.id == id.to_string())
                }) {
                    entry.result = Some(result);
                    self.tool_inputs.remove(&id);
                    self.render_activity_fold();
                    self.apply_focus_refresh(focus_refresh);
                    return;
                }
                // A result for a folded use is absorbed (keeps the fold active);
                // any other result breaks a still-open fold.
                if self.collapse_ids.remove(&id) {
                    if let Some(group) = self.collapse_group.as_mut() {
                        group.record_result(&id.to_string(), &result);
                    }
                    self.tool_inputs.remove(&id);
                    self.render_active_collapse();
                    self.apply_focus_refresh(focus_refresh);
                    return;
                }
                self.finalize_collapse_group();
                // Recover the originating call's input (for diff tools) from the
                // side-table, mirroring the resume path's correlation, then
                // render the `⎿ {summary}` result cell (or an Edit/Write diff).
                let call_input = self.tool_inputs.remove(&id);
                let (old_string, new_string, file_path) =
                    call_input.as_ref().map_or((None, None, None), |input| {
                        tui_core::active_turn::diff_inputs_for(&tool, input)
                    });
                self.transcript
                    .push_message(RenderedMessage::UserToolResult {
                        id,
                        tool,
                        result,
                        old_string,
                        new_string,
                        file_path,
                        input: call_input,
                    });
            }
            TurnEvent::TurnEnded(outcome) => {
                let was_cancelled = matches!(outcome, lingxi_core::host::TurnOutcome::Cancelled)
                    || self
                        .current_turn
                        .as_ref()
                        .is_some_and(CancellationToken::is_cancelled);
                self.finalize_collapse_group();
                self.flush_or_discard_active();
                if !was_cancelled && self.bottom_pane.has_session_bar() {
                    if let Some(line) = self
                        .turn_started_at
                        .and_then(|start| crate::replay::turn_duration_line(start.elapsed(), None))
                    {
                        self.transcript.push_message(line);
                    }
                }
                if was_cancelled {
                    self.transcript.push_message(RenderedMessage::UserText {
                        body: crate::history_cell::message::INTERRUPT_MESSAGE.to_string(),
                        timestamp: 0,
                    });
                }
                self.current_turn = None;
                self.accepts_turn_events = false;
                self.turn_started_at = None;
                self.api_retry = None;
                self.activity = None;
                self.active_tool_id = None;
                self.active_tool_elapsed_ms = None;
                self.active_tool_kinds.clear();
                self.partial_assistant_text.clear();
                self.active_assistant_block_key = None;
                self.assistant_block_uuids.clear();
                self.pending_server_fallback_tombstones.clear();
                self.pending_refusal_continuation = None;
                self.foreground_agents.clear();
                self.sync_running_agents();
                self.bottom_pane.clear_running_hooks();
                // A FAILED auto/reactive compaction emits `CompactStarted` but
                // neither `CompactionCompleted` nor `CompactEnded` — the turn
                // boundary is the backstop that stops the `Compacting
                // conversation…` bar from sticking forever. Manual `/compact`
                // runs off-turn, so no TurnEnded interleaves with it.
                if self.current_compaction.is_none() {
                    self.compacting_started_at = None;
                    self.compacting_phase = None;
                }
                // (Gap B) `current_todo` is per-turn — clear it so the next
                // turn's spinner doesn't keep showing the previous turn's
                // `activeForm` until a fresh `TodoWrite` arrives.
                self.current_todo = None;
                // (review M1) Drop any un-paired tool inputs — a turn
                // interrupted between a `ToolUseStart` and its result would
                // otherwise leak the (possibly large) input for the rest of
                // the session. Mirrors `active_turn.rs` clearing on both
                // turn boundaries.
                self.tool_inputs.clear();
                // Re-arm the statusline pump (claude-code executes the command
                // on turn boundaries; the pump is debounced single-flight) and
                // snapshot the render-thread-owned UI states the payload needs
                // (`vim.mode` — omitted entirely when vim is off).
                let vim_mode = self.bottom_pane.vim_mode_label().map(str::to_string);
                self.with_status_line(|s| {
                    s.data.vim_mode = vim_mode.clone();
                    s.dirty = true;
                });
                self.promote_queued_compact();
            }
            TurnEvent::CostUpdated(cost_str) => {
                // Update the status-row cost so the next render pass shows the
                // post-turn dollar amount (old backend: `state.status.cost`).
                self.with_status_line(|s| s.data.cost = cost_str.clone());
                self.cost = Some(cost_str);
            }
            TurnEvent::CostSnapshotUpdated(cost) => {
                self.with_status_line(|s| {
                    s.data.total_api_duration_ms =
                        u64::try_from(cost.api_duration.as_millis()).unwrap_or(u64::MAX);
                    s.data.total_lines_added = cost.code_lines_added;
                    s.data.total_lines_removed = cost.code_lines_removed;
                    s.data.total_input_tokens = cost.input_tokens;
                    s.data.total_output_tokens = cost.output_tokens;
                    s.data.current_usage = cost.current_usage;
                });
            }
            TurnEvent::Attachment { attachment } => {
                // The oracle's `k$o` returns attachment RECORDS; the reminder
                // text the model sees and this transcript line are two
                // renderings of the same record. The renderer and the
                // `RenderedMessage::Attachment` -> `AttachmentCell` mapping
                // already existed here — only the producer was missing, so
                // nothing but a test fixture ever constructed one.
                self.transcript
                    .push_message(RenderedMessage::Attachment { attachment });
            }
            TurnEvent::ApiRetry {
                message,
                attempt,
                max_retries,
                delay_ms: _,
            } => {
                // Recovery status clears when content arrives or the turn ends.
                self.api_retry = Some(ApiRetryState {
                    message,
                    attempt,
                    max_retries,
                });
            }
            TurnEvent::ContextPressure {
                banner,
                used_fraction,
                used_tokens,
                context_window_tokens,
            } => {
                // (TokenWarning) The orchestrator-computed context-pressure
                // banner renders as its own pane row next pass; `None` clears a
                // previously-shown banner once the context drops below the
                // warning threshold (claude-code's `<TokenWarning>` returning
                // null).
                self.bottom_pane.set_context_pressure(banner);
                // Feed the live context usage into the statusline payload:
                // the 0-1 fraction plus the raw token estimate + window size
                // (2.1.206 `context_window.total_input_tokens` /
                // `context_window_size` / `exceeds_200k_tokens`).
                self.with_status_line(|s| {
                    s.data.context_pct = used_fraction;
                    s.data.used_tokens = used_tokens;
                    s.data.context_window_tokens = context_window_tokens;
                    // Before the first full cost snapshot, preserve the
                    // long-standing status-line fallback where the live
                    // context estimate is the available input-token total.
                    // Once CostSnapshotUpdated supplies the cumulative API
                    // count, context-pressure updates must not overwrite it.
                    if s.data.total_input_tokens == 0 {
                        s.data.total_input_tokens = used_tokens;
                    }
                });
            }
            TurnEvent::TerminalSequence { seq } => {
                // #6: stage the validated terminal escape sequence; the app
                // loop drains [`Self::take_terminal_sequences`] and writes the
                // bytes to the terminal that owns the controlling tty
                // (claude-code `BEo`; the old backend's async
                // `pump_terminal_sequence`).
                self.pending_terminal_sequences.push(seq);
            }
            TurnEvent::CompactionCompleted {
                messages_before,
                messages_after,
                summary,
                ..
            } => {
                // M7-04 parity: fold a `CompactBoundary` marker (renders
                // the compact hint by default and the full summary under
                // Ctrl-O; counts remain debug/telemetry-only). Consecutive
                // boundaries de-dupe to one marker.
                self.push_compact_boundary(messages_before, messages_after, summary.display());
                // An AUTO/reactive compaction (mid-turn) has no `CompactEnded`
                // sender (that's the manual `/compact` task's job), so a
                // successful pass clears the `Compacting conversation…`
                // spinner/bar here. `current_compaction` is left alone — only
                // the manual flow sets it, and its `CompactEnded` clears it.
                self.compacting_started_at = None;
                self.compacting_phase = None;
            }
            // Compatibility start events enter the summary phase.
            TurnEvent::CompactStarted => {
                self.apply_turn_event(TurnEvent::CompactPhase {
                    phase: "summarizing".into(),
                });
            }
            TurnEvent::CompactPhase { phase } => {
                let rank = |phase: &str| match phase {
                    "preparing" => 1,
                    "summarizing" => 2,
                    "restoring" => 3,
                    _ => 0,
                };
                if matches!(
                    phase.as_str(),
                    "complete" | "error" | "cancelled" | "skipped"
                ) {
                    let was_active = self.compacting_phase.is_some();
                    self.compacting_started_at = None;
                    self.compacting_phase = None;
                    if phase == "skipped" && was_active {
                        self.transcript.push_message(RenderedMessage::SystemText {
                            body: "No compaction needed".into(),
                            timestamp: 0,
                            is_error: false,
                        });
                    }
                } else if rank(&phase) == 0 {
                    // Keep the last known phase clock underneath the generic
                    // busy display so a later event cannot restart its estimate.
                    self.compacting_unknown_phase = true;
                    self.compacting_phase.get_or_insert(phase);
                } else {
                    self.compacting_unknown_phase = false;
                    if self
                        .compacting_phase
                        .as_deref()
                        .is_none_or(|current| rank(&phase) > rank(current))
                    {
                        self.compacting_started_at = Some(std::time::Instant::now());
                        self.compacting_phase = Some(phase);
                    }
                }
            }
            // Compaction finished (success or failure): clear the spinner/bar.
            // The `Compacted …` (or error) line arrives as a separate
            // `SystemNotice`.
            TurnEvent::CompactEnded => {
                self.compacting_started_at = None;
                self.compacting_phase = None;
                self.current_compaction = None;
            }
            TurnEvent::RateLimit {
                status,
                rate_limit_type,
                utilization,
                resets_at,
                claim_resets_at,
                overage_status,
                overage_resets_at,
                overage_disabled_reason,
                fallback_available,
                upgrade_paths,
                credits_required,
            } => {
                self.apply_rate_limit(&turn_rate_limit_into_composer_info(
                    status,
                    rate_limit_type,
                    utilization,
                    resets_at,
                    claim_resets_at,
                    overage_status,
                    overage_resets_at,
                    overage_disabled_reason,
                    fallback_available,
                    upgrade_paths,
                    credits_required,
                ));
            }
            // `RawUtilization`'s ONLY consumer is the configured statusline
            // command's `rate_limits` input: fold it into the shared pump slot
            // (no visible row of its own).
            TurnEvent::UsageRoute(route) => self.usage_route = Some(route),
            TurnEvent::RawUtilization {
                five_hour_utilization,
                five_hour_resets_at,
                seven_day_utilization,
                seven_day_resets_at,
            } => {
                self.with_status_line(|s| {
                    s.data.raw_utilization =
                        Some(tui_core::status_line_command::RawUtilizationSnapshot {
                            five_hour_utilization,
                            five_hour_resets_at,
                            seven_day_utilization,
                            seven_day_resets_at,
                        });
                });
            }
            // The reserved `PermissionRequest` variant is never emitted by the
            // bridge — live prompts arrive through the `permission_bridge`
            // channel into [`Self::open_permission`] instead.
            TurnEvent::PermissionRequest { .. } => {}
            TurnEvent::ModelChanged {
                model: request_model,
                profile,
            } => {
                // Re-point the snapshot's current-model marker so the /model
                // picker `●`, statusline, and welcome line all follow the switch
                // (they read `session.models`' `is_current`, frozen at launch
                // otherwise). Provider-scoped so a wire id shared across
                // providers only dots the switched-to provider's row.
                self.usage_route = None;
                self.bottom_pane.invalidate_session_usage();
                self.set_current_model(&request_model, profile.as_deref());
                // Refresh the statusline model + re-arm the pump so the command
                // reports the new model (claude-code re-runs on model change).
                // Read the row `set_current_model` just marked `is_current` (already
                // provider-scoped) — NOT `find(request_model)` alone, which for a
                // wire id shared across providers could pick the wrong provider's
                // display and diverge from the ● marker.
                let display = self
                    .session
                    .models
                    .iter()
                    .find(|m| m.is_current)
                    .map_or_else(|| request_model.clone(), |m| m.display.clone());
                self.with_status_line(|s| {
                    s.data.model_id = request_model.clone();
                    s.data.model = display;
                    s.dirty = true;
                });
            }
            TurnEvent::PlanModeChanged(active) => self.bottom_pane.set_plan_mode(active),
            TurnEvent::PermissionModeChanged(mode) => {
                if let Some(mode) = permission::PermissionMode::from_chat_wire(&mode) {
                    self.bottom_pane.set_permission_mode(mode);
                }
            }
            // An asynchronous command effect
            // finished off-loop; surface its result as a transcript line —
            // red for a failure, dim grey otherwise (`RenderedMessage::
            // SystemText`'s existing severity mapping).
            TurnEvent::SystemNotice { body, is_error } => {
                self.transcript.push_message(RenderedMessage::SystemText {
                    body: body.display(),
                    timestamp: 0,
                    is_error,
                });
            }
            TurnEvent::UiLog { plugin, text } => {
                self.transcript.push_message(RenderedMessage::SystemText {
                    body: format!("{plugin}: {}", text.display()),
                    timestamp: 0,
                    is_error: false,
                });
            }
            TurnEvent::UiToast {
                plugin: _,
                text,
                timeout_ms,
            } => {
                self.bottom_pane.set_mod_toast(text, timeout_ms);
            }
            TurnEvent::UiNotify { plugin: _, text } => {
                self.bottom_pane.set_mod_toast(text, 4_000);
            }
            TurnEvent::UiStatus { plugin, text } => {
                self.bottom_pane.set_mod_status(plugin, text);
            }
            TurnEvent::TranscriptRowIdentity { row_token, uuid } => {
                self.pending_prompt_restores.remove(&row_token);
                self.transcript.identify_user_row(&row_token, uuid);
            }
            TurnEvent::AssistantTranscriptRowUuids { message_id, uuids } => {
                self.transcript
                    .identify_assistant_text_rows(message_id, &uuids);
            }
            TurnEvent::CommandCatalogRefreshed { commands } => {
                self.bottom_pane.set_registry_commands(commands);
            }
            TurnEvent::ResumeCatalogRefreshed { cwd, rows } => {
                if self
                    .hyperlink_cwd_provider
                    .as_ref()
                    .is_some_and(|provider| provider() != cwd)
                {
                    return;
                }
                self.resume_rows = rows
                    .into_iter()
                    .map(|(uuid, transcript_path, title, metadata_label)| {
                        crate::resume::ResumeRow {
                            uuid,
                            transcript_path,
                            title,
                            metadata_label,
                        }
                    })
                    .collect();
                self.resume_rows_cwd = Some(cwd);
            }
            TurnEvent::AgentStatusSnapshot { agents } => {
                self.background_agents = agents;
                self.sync_running_agents();
            }
            TurnEvent::MultiAgent(event) => {
                self.bottom_pane.apply_multiagent_event(&event);
                if let tui_core::multiagent::MultiAgentEvent::TasksRefreshed(rows) = event {
                    self.task_rows = rows;
                }
            }
            TurnEvent::HookProgressStarted { id, text } => {
                self.bottom_pane.set_running_hook(id, text);
            }
            TurnEvent::HookProgressFinished { id } => {
                self.bottom_pane.clear_running_hook(&id);
            }
            TurnEvent::BashOutput { stdout, stderr } => {
                // `!`-command output: render inline as a bash-output cell
                // (ANSI stdout + error-tinted stderr). No LLM turn involved.
                self.transcript
                    .push_message(RenderedMessage::UserBashOutput { stdout, stderr });
            }
            TurnEvent::ProviderConnected { provider_id } => {
                // A mid-session /connect succeeded: flip the live availability
                // map so the /model picker (gated by it) shows the newly
                // connected provider's models — and the /connect picker badges
                // it ✓ — without a restart. Keyed by profile_name, matching the
                // launch map. No transcript cell (the connect flow already
                // emitted its own ✓ SystemNotice).
                self.connect_availability.insert(provider_id, true);
            }
            TurnEvent::SubagentActivity { text } => {
                // A running subagent (Task/Agent) made a tool call — render it as
                // an indented `⎿` line so its inner work is visible under the
                // Task cell (otherwise a subagent's execution is invisible).
                self.transcript
                    .push_message(RenderedMessage::SubagentActivity {
                        text: text.display(),
                    });
            }
        }
        self.apply_focus_refresh(focus_refresh);
    }

    /// Merge foreground Agent/Task calls with the registry-backed background
    /// snapshot and publish one identity-safe below-composer list.
    fn sync_running_agents(&mut self) {
        let mut agents = self.background_agents.clone();
        let foreground = self
            .foreground_agents
            .iter()
            .filter(|foreground| {
                !agents
                    .iter()
                    .any(|background| background.id == foreground.id)
            })
            .cloned()
            .collect::<Vec<_>>();
        agents.extend(foreground);
        self.bottom_pane.set_running_agents(agents);
    }

    /// Fold successful V2 Task tool results into the plan displayed above the
    /// composer. TodoWrite V1 is handled from its authoritative full-list input
    /// at tool start; V2 mutators are applied only after success.
    fn apply_plan_tool_result(
        &mut self,
        tool: &str,
        input: &serde_json::Value,
        result: &serde_json::Value,
    ) {
        use crate::bottom_pane::input_status::{PlanTask, PlanTaskState};

        let mut tasks = self.bottom_pane.planned_tasks().to_vec();
        match tool {
            "TaskList" => {
                let Some(rows) = result.get("tasks").and_then(serde_json::Value::as_array) else {
                    return;
                };
                tasks = rows.iter().filter_map(plan_task_from_v2_value).collect();
            }
            "TaskGet" => {
                let Some(task) = result.get("task").and_then(plan_task_from_v2_value) else {
                    return;
                };
                if let Some(existing) = tasks.iter_mut().find(|row| row.id == task.id) {
                    *existing = task;
                } else {
                    tasks.push(task);
                }
            }
            "TaskCreate" => {
                let Some(created) = result.get("task") else {
                    return;
                };
                let Some(id) = created.get("id").and_then(serde_json::Value::as_str) else {
                    return;
                };
                let subject = created
                    .get("subject")
                    .and_then(serde_json::Value::as_str)
                    .or_else(|| input.get("subject").and_then(serde_json::Value::as_str))
                    .unwrap_or("Task")
                    .to_string();
                let task = PlanTask {
                    id: Some(id.to_string()),
                    subject,
                    active_form: input
                        .get("activeForm")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string),
                    state: PlanTaskState::Pending,
                };
                if let Some(existing) = tasks.iter_mut().find(|row| row.id == task.id) {
                    *existing = task;
                } else {
                    tasks.push(task);
                }
            }
            "TaskUpdate" => {
                if result.get("success").and_then(serde_json::Value::as_bool) != Some(true) {
                    return;
                }
                let Some(id) = input
                    .get("taskId")
                    .and_then(serde_json::Value::as_str)
                    .or_else(|| result.get("taskId").and_then(serde_json::Value::as_str))
                else {
                    return;
                };
                if input.get("status").and_then(serde_json::Value::as_str) == Some("deleted") {
                    tasks.retain(|task| task.id.as_deref() != Some(id));
                } else if let Some(task) =
                    tasks.iter_mut().find(|task| task.id.as_deref() == Some(id))
                {
                    if let Some(subject) = input.get("subject").and_then(serde_json::Value::as_str)
                    {
                        task.subject = subject.to_string();
                    }
                    if let Some(active_form) =
                        input.get("activeForm").and_then(serde_json::Value::as_str)
                    {
                        task.active_form = Some(active_form.to_string());
                    }
                    if let Some(state) = input
                        .get("status")
                        .and_then(serde_json::Value::as_str)
                        .and_then(PlanTaskState::from_wire)
                    {
                        task.state = state;
                    }
                }
            }
            _ => return,
        }
        self.current_todo = current_todo_from_plan(&tasks);
        self.bottom_pane.set_planned_tasks(tasks);
    }

    /// Fold a compaction boundary into the transcript, de-duping consecutive
    /// boundaries (exactly one marker renders even if two sources report the
    /// same compaction — the old backend's `push_compact_boundary`).
    fn push_compact_boundary(
        &mut self,
        messages_before: u32,
        messages_after: u32,
        summary: String,
    ) {
        if self
            .transcript
            .committed_cells()
            .last()
            .is_some_and(|cell| {
                cell.as_any()
                    .downcast_ref::<crate::history_cell::system::CompactBoundaryCell>()
                    .is_some()
            })
        {
            return;
        }
        self.transcript
            .push_message(RenderedMessage::CompactBoundary {
                messages_before,
                messages_after,
                summary,
            });
    }

    /// Fold one `TurnEvent::RateLimit` header snapshot: compose the
    /// claude-code notice (`getRateLimitMessage`) and push it unless it
    /// duplicates the last rendered text, then fire the one-shot
    /// overage-transition notice (`useRateLimitWarningNotification.tsx`) on
    /// entering overage — reset the flag on leaving it. Ported from the old
    /// backend's `streaming::apply_event` `RateLimit` arm.
    fn apply_rate_limit(&mut self, info: &crate::rate_limit_messages::RateLimitInfo) {
        // Subscription-granular copy: the snapshot the composition root
        // resolved (`None`/unfilled until the background fetch lands →
        // default = unknown subscription, TS-conservative).
        let sub = self.subscription_snapshot().unwrap_or_default();
        if let Some(composed) = crate::rate_limit_messages::compose_rate_limit(info, &sub) {
            if self.last_rate_limit_text.as_deref() != Some(composed.text.as_str()) {
                self.last_rate_limit_text = Some(composed.text.clone());
                self.transcript.push_message(RenderedMessage::RateLimit {
                    text: composed.text,
                    upsell: composed.upsell,
                });
            }
        }
        // Overage-transition notice: fire ONCE on entering overage when
        // `!isTeamOrEnterprise || hasBillingAccess` (tsx :62); reset the
        // one-shot flag on leaving overage (tsx :70-72). Guarded by its own
        // flag (not the text dedupe slot) and survives `/clear`, like the TS
        // component state.
        if crate::rate_limit_messages::is_using_overage(info) {
            if !self.has_shown_overage_notification
                && (!sub.is_team_or_enterprise() || sub.has_claude_ai_billing_access())
            {
                self.has_shown_overage_notification = true;
                self.transcript.push_message(RenderedMessage::RateLimit {
                    text: crate::rate_limit_messages::using_overage_text(info, &sub),
                    upsell: None,
                });
            }
        } else {
            self.has_shown_overage_notification = false;
        }
    }

    /// Current resolved subscription snapshot, if the embedder wired a slot
    /// and the seed/background fetch has filled it. A poisoned lock degrades
    /// to `None` (conservative copy, never a panic in the event-fold path) —
    /// the documented `SharedSubscription` reader stance.
    fn subscription_snapshot(
        &self,
    ) -> Option<lingxi_core::host::subscription::SubscriptionSnapshot> {
        self.subscription
            .as_ref()
            .and_then(|s| s.read().ok())
            .and_then(|guard| guard.clone())
    }

    /// Wire the composition root's shared subscription slot so the rate-limit
    /// composer reads the live snapshot at compose time (the old backend's
    /// `Runtime::with_subscription`).
    pub fn set_subscription(&mut self, slot: lingxi_core::host::subscription::SharedSubscription) {
        self.subscription = Some(slot);
    }

    /// Wire the composition root's shared custom-statusline slot and seed its
    /// static pump inputs (model + cwd) from the current session. The async
    /// pump reads this slot; `TurnEvent`s keep the live cost / rate-limit
    /// inputs fresh (see [`Self::apply_turn_event`]).
    pub fn set_status_line(&mut self, slot: crate::status_line::SharedStatusLine) {
        let hide_vim_mode_indicator = slot
            .lock()
            .ok()
            .and_then(|state| {
                state
                    .config
                    .as_ref()
                    .map(|config| config.hide_vim_mode_indicator)
            })
            .unwrap_or(false);
        self.bottom_pane
            .set_hide_vim_mode_indicator(hide_vim_mode_indicator);
        if let Ok(mut s) = slot.lock() {
            let (id, display) = self.current_model_id_display();
            s.data.model_id = id;
            s.data.model = display;
            s.data.cwd = std::path::PathBuf::from(&self.session.doctor.cwd);
            // Run once on startup (claude-code executes the statusline on mount,
            // not only on turn boundaries).
            s.dirty = true;
        }
        self.status_line = Some(slot);
    }

    /// Wire the composition root's shared `/fusion setup` settings snapshot,
    /// preloaded from user/project/local registries and refreshed after saves.
    pub fn set_fusion_settings(
        &mut self,
        slot: std::sync::Arc<std::sync::Mutex<crate::fusion::setup::FusionSettingsSnapshot>>,
    ) {
        self.fusion_settings = Some(slot);
    }

    /// Wire the composition root's shared `/permissions` rule snapshot slot,
    /// preloaded from the user/project/local settings files at startup.
    /// [`Self::cmd_permissions`] reads a clone of it to seed the editor; the
    /// async `on_permission_action` effect closure keeps it current across
    /// adds/removes.
    pub fn set_permission_snapshot(
        &mut self,
        slot: std::sync::Arc<std::sync::Mutex<PermissionsSnapshot>>,
    ) {
        self.permission_snapshot = Some(slot);
    }

    /// Wire the shared `/plugin` snapshot slot (installed plugins + enabled
    /// state), preloaded + refreshed by the CLI. `None` (tests) → empty manager.
    pub fn set_plugin_snapshot(
        &mut self,
        slot: std::sync::Arc<std::sync::Mutex<crate::bottom_pane::plugins_view::PluginsSnapshot>>,
    ) {
        self.plugin_snapshot = Some(slot);
    }

    /// Wire the preloaded `/resume` session rows (loaded async from disk at
    /// startup, before the blocking loop). [`Self::cmd_resume`] clones these
    /// into the picker.
    pub fn set_resume_rows(&mut self, rows: Vec<crate::resume::ResumeRow>) {
        self.resume_rows = rows.into();
        self.resume_rows_cwd = self
            .hyperlink_cwd_provider
            .as_ref()
            .map(|provider| provider());
    }

    /// Bind a preloaded catalog to the cwd captured before its disk scan.
    pub fn set_resume_catalog(
        &mut self,
        cwd: std::path::PathBuf,
        rows: Vec<crate::resume::ResumeRow>,
    ) {
        self.resume_rows = rows.into();
        self.resume_rows_cwd = Some(cwd);
    }

    pub fn set_startup_recovery(
        &mut self,
        recovery: Option<std::sync::Arc<std::sync::atomic::AtomicU8>>,
    ) {
        self.startup_recovery = recovery;
    }

    fn startup_recovery_pending(&self) -> bool {
        self.startup_recovery
            .as_ref()
            .is_some_and(|state| state.load(std::sync::atomic::Ordering::Acquire) != 1)
    }

    /// Wire the live background-task registry handle (drives `/tasks`). `None`
    /// (tests) keeps `/tasks` a graceful "unavailable" no-op.
    pub fn set_task_registry(
        &mut self,
        handle: std::sync::Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>,
    ) {
        self.task_registry = Some(handle);
    }

    /// Wire the live agents-pane snapshot provider. The app supplies the
    /// session/fleet reader; tests may replace it with a deterministic fixture.
    pub fn set_agents_snapshot_provider(
        &mut self,
        provider: std::sync::Arc<
            dyn Fn() -> crate::bottom_pane::view::AgentsSnapshot + Send + Sync,
        >,
    ) {
        self.agents_snapshot_provider = Some(provider);
    }

    /// Cancel any in-flight streaming turn (its `CancellationToken`), used when
    /// the app loop is about to UNWIND for a `/resume` switch so the outgoing
    /// turn stops streaming into the session file the user just left. Mirrors
    /// the `Interrupt` handler's token cancel; a no-op when idle. Does NOT push
    /// the `[Request interrupted by user]` row — the outgoing session is being
    /// torn down, not returned to.
    pub fn cancel_active_turn(&mut self) {
        for owner in self.queued_prompt_owners.drain(..) {
            owner.cancel();
        }
        for token in self.pending_slash_dispatches.drain(..) {
            token.cancel();
        }
        if let Some(token) = self.current_turn.take() {
            token.cancel();
        }
        if let Some(token) = self.current_compaction.take() {
            token.cancel();
        }
        self.queued_compact = None;
        self.ready_compact = None;
        self.bottom_pane.set_queued_messages(Vec::new());
    }

    /// Wire the composition root's real per-provider login-method +
    /// availability maps (derived from the live multi-provider catalog at
    /// startup). [`Self::cmd_connect`] reads clones of both to build the
    /// `/connect` picker; empty maps (the default) render an empty picker.
    pub fn set_connect_data(
        &mut self,
        auth_methods: std::collections::BTreeMap<String, String>,
        availability: std::collections::BTreeMap<String, bool>,
    ) {
        self.connect_auth_methods = auth_methods;
        self.connect_availability = availability;
    }

    /// Public owner seam for the shared `/connect` picker without requiring
    /// callers in other crates to reach the slash-command handler directly.
    pub fn open_connect_picker(&mut self) -> ChatOutcome {
        self.cmd_connect("")
    }

    /// The current model's `(wire_id, display)` pair (falls back to
    /// `("(default)", "(default)")`), for the statusline payload's
    /// `model.id`/`model.display_name`.
    fn current_model_id_display(&self) -> (String, String) {
        self.session
            .models
            .iter()
            .find(|m| m.is_current)
            .map_or_else(
                || ("(default)".to_string(), "(default)".to_string()),
                |m| (m.request_model.clone(), m.display.clone()),
            )
    }

    /// Re-point the snapshot's `is_current` marker at `request_model` after a
    /// `/model` switch. The `/model` picker's `●` marker, the statusline, and
    /// [`Self::current_model_id_display`] all derive the current model from
    /// `session.models`' `is_current` flag — which is otherwise frozen at
    /// launch, so without this a switch left the picker/statusline showing the
    /// OLD model. No-op if `request_model` isn't in the snapshot (then nothing
    /// is marked current, matching an unknown model).
    ///
    /// Matches by (model AND `profile`) so a wire id shared across providers
    /// (e.g. `gpt-5.5` on both OpenAI and GitHub Copilot) only marks the row of
    /// the ACTUAL switched-to provider — mirrors the launch-time marker in
    /// `mode.rs`. When `profile` is `None` (resolve-by-id, no provider pinned),
    /// falls back to matching by model id alone.
    fn set_current_model(&mut self, request_model: &str, profile: Option<&str>) {
        let target_was_current = self.session.models.iter().any(|m| {
            m.is_current
                && m.request_model == request_model
                && profile.is_none_or(|p| m.profile.as_deref() == Some(p))
        });
        let target_found = self.session.models.iter().any(|m| {
            m.request_model == request_model
                && profile.is_none_or(|p| m.profile.as_deref() == Some(p))
        });
        let selection_changed = target_found && !target_was_current;
        for m in &mut self.session.models {
            m.is_current = m.request_model == request_model
                && profile.is_none_or(|p| m.profile.as_deref() == Some(p));
            if selection_changed {
                // A model selected from the picker is user-owned for the live
                // session, even when the boot/default row was imposed by
                // managed policy. Clear the old row's administrator provenance
                // as the active selection moves, so the suffix cannot linger.
                m.provenance = if m.is_current {
                    lingxi_core::host::ModelProvenance::UserOrEnv
                } else {
                    lingxi_core::host::ModelProvenance::ProviderCatalogTier
                };
            }
        }
        if selection_changed {
            self.session.model_provenance = lingxi_core::host::ModelProvenance::UserOrEnv;
        }
        self.bottom_pane
            .set_command_model(self.session.models.iter().find(|m| m.is_current));
    }

    /// Update one field of the shared statusline slot (no-op when unwired).
    fn with_status_line<F: FnOnce(&mut crate::status_line::StatusLineShared)>(&self, f: F) {
        if let Some(slot) = &self.status_line {
            if let Ok(mut s) = slot.lock() {
                f(&mut s);
            }
        }
    }

    /// Drain the staged `TurnEvent::TerminalSequence` escapes (FIFO order).
    /// The app loop writes them through to the terminal's writer.
    #[must_use]
    pub fn take_terminal_sequences(&mut self) -> Vec<String> {
        std::mem::take(&mut self.pending_terminal_sequences)
    }

    /// Open a permission prompt for `exchange` by pushing a
    /// [`PermissionView`]: it owns the keyboard until the user resolves it
    /// (Enter/1-3 approve or deny, Esc denies) and delivers the response
    /// through the exchange's one-shot channel exactly once. When another
    /// interactive prompt is already open the exchange queues instead —
    /// prompts are serialized, and the queued one surfaces as soon as the open
    /// prompt resolves.
    pub fn open_permission(&mut self, exchange: PermissionExchange) {
        // G006: NOT gated on `accepts_turn_events` — that flag tracks the
        // main-loop turn's own streaming events and flips false as soon as
        // the foreground turn ends (or was never true, for an ask with no
        // owning turn at all, e.g. a background `/fusion` panel spawned
        // outside the main loop). Gating on it here silently denied every
        // such ask with no dialog and no diagnostic. Only drop an ask that
        // belongs to a turn the user just cancelled (Esc/Ctrl-C on a
        // still-running turn cancels the token but leaves `current_turn`
        // `Some` until `TurnEnded` arrives).
        //
        // Finding 22 (blocking issue 2): this guard used to drop EVERY ask
        // that raced the cancelled-but-not-yet-ended window, including one
        // that does not belong to the turn being cancelled at all — a
        // background `/fusion` panel's next tool call landing a few
        // milliseconds after Ctrl-C. A `background_owned` (or
        // worker-attributed, for an in-process teammate) ask has no
        // relationship to `current_turn`'s cancellation and must open/queue
        // normally regardless of that turn's state — mirroring the same
        // exemption `on_pane_outcome`'s `Interrupt` arm gives these asks in
        // `pending_prompts.retain` below.
        if !exchange.background_owned
            && exchange.worker.is_none()
            && self
                .current_turn
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
        {
            return;
        }
        if self.has_open_interactive_prompt() {
            self.pending_prompts
                .push_back(PendingPrompt::Permission(exchange));
        } else {
            self.bottom_pane.show_permission(exchange);
        }
    }

    /// Open an `AskUserQuestion` prompt in the dedicated bottom-pane view. Like
    /// permission prompts, it serializes behind any currently open interactive
    /// prompt and surfaces once the keyboard is free.
    pub fn open_ask_user_question(&mut self, exchange: AskUserQuestionExchange) {
        // G006: see `open_permission` — not gated on `accepts_turn_events`.
        if !exchange.lifetime.is_live_goal_proposal()
            && self
                .current_turn
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
        {
            return;
        }
        if self.has_open_interactive_prompt() {
            self.pending_prompts
                .push_back(PendingPrompt::AskUserQuestion(exchange));
        } else {
            self.bottom_pane.show_ask_user_question(exchange);
        }
    }

    /// Open the `computer` tool's `request_access` approval prompt. Like the
    /// other interactive prompts, it serializes behind any currently open one
    /// and surfaces once the keyboard is free.
    pub fn open_computer_access(&mut self, exchange: ComputerAccessExchange) {
        // G006: see `open_permission` — not gated on `accepts_turn_events`.
        if self
            .current_turn
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return;
        }
        if self.has_open_interactive_prompt() {
            self.pending_prompts
                .push_back(PendingPrompt::ComputerAccess(exchange));
        } else {
            self.bottom_pane.show_computer_access(exchange);
        }
    }

    /// Whether a permission prompt is anywhere on the view stack (queued
    /// exchanges wait in [`Self::open_permission`]'s queue until it resolves).
    #[must_use]
    pub fn has_open_permission(&self) -> bool {
        self.bottom_pane.view_stack().contains::<PermissionView>()
    }

    #[must_use]
    pub fn has_open_ask_user_question(&self) -> bool {
        self.bottom_pane
            .view_stack()
            .contains::<AskUserQuestionView>()
    }

    #[must_use]
    pub fn has_open_computer_access(&self) -> bool {
        self.bottom_pane
            .view_stack()
            .contains::<ComputerAccessView>()
    }

    #[must_use]
    fn has_open_interactive_prompt(&self) -> bool {
        self.has_open_permission()
            || self.has_open_ask_user_question()
            || self.has_open_computer_access()
    }

    /// Route a recognized slash command through the [`crate::command`]
    /// registry. Returns `Some(outcome)` when the input resolves to a
    /// registered command (screen open, clear, exit, …), or `None` to fall
    /// through and send the input as a normal prompt.
    pub fn handle_slash(
        &mut self,
        input: lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) -> Option<ChatOutcome> {
        if self.session_clear_pending {
            return Some(ChatOutcome::Continue);
        }
        let input_units = input.string_units("")?;
        if let Some(parsed) = command_api::parse_slash_command(&input) {
            if parsed.name.string_at("") == Some("goal")
                && self.bottom_pane.is_registry_command(&parsed.name)
                && parsed
                    .raw_args
                    .string_units("")
                    .is_some_and(|units| !units.is_empty())
                && !command_api::builtins::is_goal_clear_command(&input)
            {
                self.invoked_slash = "/goal".to_owned();
                return Some(self.dispatch_registry_slash(input));
            }
        }
        if let Ok(display_input) = String::from_utf16(&input_units) {
            if let Some((command, args)) = crate::command::resolve(&display_input) {
                self.invoked_slash = display_input
                    .trim()
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .to_string();
                return Some((command.run)(self, args));
            }
        }
        // Keep exact command identity for registry lookup even when arguments or
        // the command name contain isolated UTF-16 units. The parser's result is
        // used only to find the name; dispatch receives the original full input.
        let parsed = command_api::parse_slash_command(&input);
        let parsed = match parsed {
            Some(parsed)
                if parsed
                    .name
                    .string_units("")
                    .is_some_and(|name| !name.is_empty()) =>
            {
                parsed
            }
            _ if input_units.first().copied() == Some(b'/' as u16) => {
                return Some(
                    self.show_system_text("Commands are in the form `/command [args]`", false),
                );
            }
            _ => return None,
        };
        // A stale catalog or a typed command must not turn into a model prompt.
        if !crate::fusion::AVAILABLE
            && parsed
                .name
                .string_at("")
                .is_some_and(|name| name.eq_ignore_ascii_case("fusion"))
        {
            return Some(self.show_system_text("This command is unavailable.", true));
        }
        if self.bottom_pane.is_registry_command(&parsed.name) {
            let mut invoked_units = vec![b'/' as u16];
            invoked_units.extend(parsed.name.string_units("")?);
            self.invoked_slash = String::from_utf16_lossy(&invoked_units);
            return Some(self.dispatch_registry_slash(input));
        }
        None
    }

    /// Echo the source invocation for display and hand the exact projection and
    /// pending image paths to the off-loop registry dispatcher.
    fn dispatch_registry_slash(
        &mut self,
        input: lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) -> ChatOutcome {
        self.transcript.push_message(RenderedMessage::UserText {
            body: input.string_at("").unwrap_or_default().to_owned(),
            timestamp: 0,
        });
        self.pending_slash_dispatches
            .retain(PendingSlashDispatch::is_pending);
        let token = PendingSlashDispatch::new();
        self.pending_slash_dispatches.push(token.clone());
        let images = self.take_pending_images();
        if !images.is_empty() {
            self.pending_slash_image_restores
                .insert(token.image_restore_id, self.slash_image_restore_scope);
        }
        ChatOutcome::DispatchSlash(input, images, token)
    }

    /// Desired widget height at `width` columns: the streaming live tail (the
    /// active cell's rendered lines — zero when idle) stacked above the pane's
    /// own height (status + composer, grown to fit the active stacked view or
    /// the completion popup). The owner applies its viewport clamp policy.
    ///
    /// Uses [`BottomPane::desired_height_for`] with the freshly computed
    /// [`Self::pane_status`] running flag rather than
    /// `self.bottom_pane.desired_height` directly: the pane's own running
    /// flag only updates inside `handle_key`/`render`, so right after
    /// `apply_turn_event` starts or ends a turn — before either of those runs
    /// again — the pane's stored flag is stale. Height is now
    /// running-dependent (the status indicator adds a row), so measuring
    /// against the stale flag would undersize the viewport for one tick and
    /// clip the live tail.
    #[must_use]
    pub fn desired_height(&self, width: u16) -> u16 {
        let running = self.pane_status().running;
        self.live_tail_height(width)
            .saturating_add(self.status_line_height())
            .saturating_add(self.bottom_pane.desired_height_for(width, running))
    }

    /// Draw the widget into `area` of `buf`: refreshes the pane's task status
    /// first so the spinner text/animation reflect this tick's turn state,
    /// then draws the streaming live tail ABOVE the pane (this is the only
    /// render path for in-flight text — it is never committed to native
    /// scrollback until finalized), then the pane (status line + composer
    /// + overlays) pinned at the bottom.
    pub fn render(&mut self, area: Rect, buf: &mut Buffer) {
        self.restore_recovered_prompt_if_available();
        self.bottom_pane.set_task_running(self.pane_status());
        let tail = self.live_tail(area.width);
        let (tail_area, pane_area) = self.split_area(area, line_count(&tail));
        // A clipped tail shows its LAST rows (it is a tail: the newest
        // streamed lines stay visible next to the pane).
        let skip = tail.len().saturating_sub(usize::from(tail_area.height));
        for (row, line) in tail.iter().skip(skip).enumerate() {
            let row_area = Rect::new(
                tail_area.x,
                tail_area.y + u16::try_from(row).unwrap_or(u16::MAX),
                tail_area.width,
                1,
            );
            Renderable::render(line, row_area, buf);
        }
        // The custom statusline row(s) sit directly above the pane (below the
        // live tail). Carve them off the top of the pane area, drawn dim.
        let sl = self.status_line_lines();
        let sl_h = u16::try_from(sl.len()).unwrap_or(0).min(pane_area.height);
        for (row, line) in sl.iter().enumerate() {
            let row_area = Rect::new(
                pane_area.x,
                pane_area.y + u16::try_from(row).unwrap_or(u16::MAX),
                pane_area.width,
                1,
            );
            ratatui::widgets::Widget::render(
                ratatui::widgets::Paragraph::new(line.clone()),
                row_area,
                buf,
            );
        }
        let pane_area = Rect::new(
            pane_area.x,
            pane_area.y + sl_h,
            pane_area.width,
            pane_area.height.saturating_sub(sl_h),
        );
        self.bottom_pane.render(pane_area, buf);
    }

    /// The widget's cursor claim within `area` (the composer's cursor, or a
    /// full-frame view's; `None` → cursor hidden), positioned within the
    /// pane's sub-area below the live tail.
    #[must_use]
    pub fn cursor_pos(&self, area: Rect) -> Option<(u16, u16)> {
        let (_, pane_area) = self.split_area(area, self.live_tail_height(area.width));
        // The statusline row(s) sit above the pane (see `render`); shift the
        // pane down by their height so the composer cursor lands correctly.
        let sl_h = self.status_line_height().min(pane_area.height);
        let pane_area = Rect::new(
            pane_area.x,
            pane_area.y + sl_h,
            pane_area.width,
            pane_area.height.saturating_sub(sl_h),
        );
        self.bottom_pane.cursor_pos(pane_area)
    }

    /// The cursor style applied when [`Self::cursor_pos`] claims a cursor.
    #[must_use]
    pub fn cursor_style(&self, area: Rect) -> SetCursorStyle {
        let (_, pane_area) = self.split_area(area, self.live_tail_height(area.width));
        self.bottom_pane.cursor_style(pane_area)
    }

    /// Draw the widget into one terminal [`crate::terminal::Frame`] through
    /// its own render contract — the thin adapter codex keeps at the terminal
    /// draw boundary (`App::render_chat_widget_frame`): render into the
    /// frame's buffer, then copy the widget's cursor claim onto the frame (no
    /// claim → the terminal hides the cursor).
    pub fn render_frame(&mut self, frame: &mut crate::terminal::Frame<'_>) {
        let area = frame.area();
        self.render(area, frame.buffer_mut());
        if let Some(pos) = self.cursor_pos(area) {
            frame.set_cursor_position(pos);
            frame.set_cursor_style(self.cursor_style(area));
        }
    }

    /// Draw the complete conversation into the alternate-screen surface.
    ///
    /// Unlike inline mode, finalized history cannot live in the terminal's
    /// native scrollback while an alternate screen is active.  The full-screen
    /// frame therefore renders the structured transcript tail into all rows
    /// above the status/composer pane.
    pub fn render_fullscreen_frame(&mut self, frame: &mut crate::terminal::Frame<'_>) {
        self.render_fullscreen_frame_with_hyperlinks(
            frame,
            crate::terminal::hyperlinks_supported(),
        );
    }

    /// Full-screen render seam with an explicit hyperlink gate for tests and
    /// embedders that already performed terminal capability detection.
    fn render_fullscreen_frame_with_hyperlinks(
        &mut self,
        frame: &mut crate::terminal::Frame<'_>,
        hyperlinks_enabled: bool,
    ) {
        let area = frame.area();
        self.bottom_pane.set_task_running(self.pane_status());

        let status_lines = self.status_line_lines();
        let status_height = u16::try_from(status_lines.len())
            .unwrap_or(u16::MAX)
            .min(area.height);
        let pane_height = self
            .bottom_pane
            .desired_height(area.width)
            .min(area.height.saturating_sub(status_height));
        let history_height = area
            .height
            .saturating_sub(status_height)
            .saturating_sub(pane_height);
        let history_area = Rect::new(area.x, area.y, area.width, history_height);
        let status_area = Rect::new(area.x, history_area.bottom(), area.width, status_height);
        let pane_area = Rect::new(area.x, status_area.bottom(), area.width, pane_height);

        let live_hyperlink_cwd = self
            .hyperlink_cwd_provider
            .as_ref()
            .map(|provider| provider());
        let snapshot_hyperlink_cwd = (!self.session.doctor.cwd.is_empty())
            .then(|| std::path::Path::new(self.session.doctor.cwd.as_str()));
        let hyperlink_cwd = live_hyperlink_cwd.as_deref().or(snapshot_hyperlink_cwd);
        let history =
            self.fullscreen_history_lines(history_area.width, hyperlinks_enabled, hyperlink_cwd);
        let skip = self
            .anchored_history_start(
                history_area.width,
                hyperlinks_enabled,
                hyperlink_cwd,
                history.len(),
            )
            .unwrap_or_else(|| {
                history
                    .len()
                    .saturating_sub(usize::from(history_area.height))
            });
        for (row, line) in history
            .rows(skip, usize::from(history_area.height))
            .enumerate()
        {
            let row_area = Rect::new(
                history_area.x,
                history_area.y + u16::try_from(row).unwrap_or(u16::MAX),
                history_area.width,
                1,
            );
            // Keep a top margin when a turn scrolls off the screen. The
            // first line is still accessible when scrolling back up.
            if row == 0
                && history_area.height > 3
                && skip > 0
                && self.transcript.session_spacing()
                && skip + usize::from(history_area.height) == history.len()
            {
                continue;
            }
            crate::render::render_line_with_hyperlinks(line, row_area, frame.buffer_mut());
            if self.transcript.session_spacing() && line.style.bg.is_some() && row_area.width > 0 {
                // A trailing styled blank must survive the backend's erase-
                // to-end-of-line optimization, including after a resize.
                let end = &mut frame.buffer_mut()[(row_area.right() - 1, row_area.y)];
                if end.symbol() == " " {
                    end.modifier.insert(ratatui::style::Modifier::DIM);
                }
            }
        }
        for (row, line) in status_lines.iter().enumerate() {
            let row_area = Rect::new(
                status_area.x,
                status_area.y + u16::try_from(row).unwrap_or(u16::MAX),
                status_area.width,
                1,
            );
            ratatui::widgets::Widget::render(
                ratatui::widgets::Paragraph::new(line.clone()),
                row_area,
                frame.buffer_mut(),
            );
        }
        self.bottom_pane.render(pane_area, frame.buffer_mut());
        if let Some(pos) = self.bottom_pane.cursor_pos(pane_area) {
            frame.set_cursor_position(pos);
            frame.set_cursor_style(self.bottom_pane.cursor_style(pane_area));
        }
    }

    fn anchored_history_start(
        &self,
        width: u16,
        hyperlinks_enabled: bool,
        cwd: Option<&std::path::Path>,
        history_len: usize,
    ) -> Option<usize> {
        self.message_anchor
            .as_ref()
            .and_then(|uuid| {
                self.transcript.message_line_offset(
                    uuid,
                    width,
                    &self.theme,
                    hyperlinks_enabled,
                    cwd,
                )
            })
            .map(|offset| {
                offset
                    .saturating_add_signed(self.history_offset)
                    .min(history_len.saturating_sub(1))
            })
    }

    fn fullscreen_history_lines(
        &self,
        width: u16,
        hyperlinks_enabled: bool,
        hyperlink_cwd: Option<&std::path::Path>,
    ) -> FullscreenLines {
        if !self.brief_transcript {
            return self.transcript.fullscreen_snapshot(
                width,
                &self.theme,
                hyperlinks_enabled,
                hyperlink_cwd,
            );
        }
        FullscreenLines::brief(
            self.focus_projection
                .lines
                .iter()
                .flat_map(|line| crate::screen_reader::word_wrap(line, usize::from(width.max(1))))
                .map(ratatui::text::Line::raw)
                .collect(),
        )
    }

    /// Commit finalized transcript cells into the terminal's native scrollback
    /// via [`crate::terminal::Terminal::insert_history_lines`] (written ABOVE
    /// the bottom viewport), delegating to
    /// [`Transcript::flush_to_native_scrollback`]. The actively-streaming cell
    /// is never committed here (it still grows in place); it commits once as a
    /// whole when `TurnEnded` finalizes it.
    ///
    /// Generic over the backend so tests can drive it with a test backend; the
    /// runtime passes [`crate::RataTerminal`].
    ///
    /// # Errors
    /// Propagates the first terminal IO error from the history insertion.
    pub fn flush_scrollback<B: Backend<Error = std::io::Error> + Write>(
        &mut self,
        terminal: &mut crate::terminal::Terminal<B>,
    ) -> io::Result<()> {
        self.flush_scrollback_with_hyperlinks(terminal, crate::terminal::hyperlinks_supported())
    }

    fn flush_scrollback_with_hyperlinks<B: Backend<Error = std::io::Error> + Write>(
        &mut self,
        terminal: &mut crate::terminal::Terminal<B>,
        hyperlinks_enabled: bool,
    ) -> io::Result<()> {
        let width = terminal.size()?.width.max(1);
        let live_hyperlink_cwd = self
            .hyperlink_cwd_provider
            .as_ref()
            .map(|provider| provider());
        let snapshot_hyperlink_cwd = (!self.session.doctor.cwd.is_empty())
            .then(|| std::path::Path::new(self.session.doctor.cwd.as_str()));
        let hyperlink_cwd = live_hyperlink_cwd.as_deref().or(snapshot_hyperlink_cwd);
        self.transcript
            .flush_to_native_scrollback_with_hyperlinks_and_cwd(
                terminal,
                width,
                &self.theme,
                hyperlinks_enabled,
                hyperlink_cwd,
            )
    }

    /// Read-only access to the transcript (rendering/tests).
    #[must_use]
    pub fn transcript(&self) -> &Transcript {
        &self.transcript
    }

    /// Read-only access to the bottom pane (rendering/tests).
    #[must_use]
    pub fn bottom_pane(&self) -> &BottomPane {
        &self.bottom_pane
    }

    /// Feed the full terminal height into input-adjacent responsive surfaces.
    pub fn set_terminal_rows(&mut self, rows: u16) {
        self.bottom_pane.set_terminal_rows(rows);
    }

    /// Whether a turn is currently in flight.
    #[must_use]
    pub fn turn_running(&self) -> bool {
        self.current_turn.is_some()
    }

    /// Navigation may only replace the runtime after every admitted or
    /// awaiting-admission operation owned by this widget has finished.
    #[must_use]
    pub fn can_switch_session(&self) -> bool {
        !self.startup_recovery_pending()
            && self.current_turn.is_none()
            && self.current_compaction.is_none()
            && self.queued_compact.is_none()
            && self.ready_compact.is_none()
            && self.pending_backgrounding.is_none()
            && !self.session_clear_pending
            && self.pending_prompt_restores.is_empty()
            && !self
                .pending_slash_dispatches
                .iter()
                .any(PendingSlashDispatch::is_pending)
            && self.pending_prompts.is_empty()
            && !self.has_open_interactive_prompt()
    }

    pub fn reject_session_switch(&mut self) {
        self.show_system_text(
            "Wait for the current work to finish before switching sessions.",
            false,
        );
    }

    /// True when the 20 Hz tick must redraw even without new input (spinner,
    /// compacting, retry countdown, paste burst, or an open modal).
    #[must_use]
    pub fn needs_animated_redraw(&self) -> bool {
        self.current_turn.is_some()
            || self.compacting_phase.is_some()
            || self.compacting_started_at.is_some()
            || self.api_retry.is_some()
            || self.pending_backgrounding.is_some()
            || self.paste_burst_pending()
            || self.has_open_interactive_prompt()
            || !self.foreground_agents.is_empty()
            || !self.background_agents.is_empty()
            || self.bottom_pane.active_view_needs_redraw()
    }

    // ===== Registry-dispatched command handlers (`crate::command::BUILTIN`) =====

    /// Exact help requests stay local. Unknown names open the full list.
    pub(crate) fn cmd_help(&mut self, args: &str) -> ChatOutcome {
        if matches!(args, "effort" | "/effort") && self.orchestrator.is_some() {
            return self.cmd_effort("--help");
        }
        let commands = self.bottom_pane.registry_commands();
        if !args.is_empty() {
            if let Some(text) = crate::bottom_pane::completion_view::command_help(args, commands) {
                return self.show_system_text(&text, false);
            }
        }
        let view = ScreenView::help_with_commands(commands);
        self.bottom_pane.show_view(Box::new(view));
        ChatOutcome::RefreshCommandCatalog
    }

    /// Keep bare /tui as the in-process toggle. An explicit selection is
    /// idempotent, and the old /tui default spelling still selects classic.
    pub(crate) fn cmd_tui(&mut self, args: &str) -> ChatOutcome {
        let fullscreen = match args.trim().to_lowercase().as_str() {
            "" => return ChatOutcome::ToggleFullscreen,
            "classic" | "default" => false,
            "fullscreen" => true,
            unknown => {
                return self.show_system_text(
                    &format!("Unknown renderer \"{unknown}\". Usage: /tui <classic|fullscreen>"),
                    true,
                )
            }
        };
        if fullscreen == self.collapse_fullscreen {
            let current = if fullscreen { "fullscreen" } else { "classic" };
            return self.show_system_text(&format!("Already using the {current} renderer."), false);
        }
        ChatOutcome::ToggleFullscreen
    }

    /// `/focus`: toggle the focused transcript view.
    pub(crate) fn cmd_focus(&mut self, _args: &str) -> ChatOutcome {
        if !self.collapse_fullscreen {
            self.brief_transcript = false;
            self.focus_projection = crate::bottom_pane::view::FocusProjection::default();
            self.focus_active_assistant_lines = 0;
            return self.show_system_text(
                if self.startup_view_mode_focus {
                    FOCUS_VIEW_SETTINGS_ENFORCED_NOTICE
                } else {
                    FOCUS_VIEW_FULLSCREEN_REQUIRED_NOTICE
                },
                false,
            );
        }
        self.brief_transcript = !self.brief_transcript;
        if self.brief_transcript {
            self.sync_focus_projection();
            self.show_system_text(FOCUS_VIEW_ENABLED_NOTICE, false)
        } else {
            self.show_system_text(FOCUS_VIEW_DISABLED_NOTICE, false)
        }
    }

    /// `/model`: open the model picker over the CONNECTED subset of
    /// [`SessionInfo::models`] — gated live by [`Self::connect_availability`]
    /// (seeded from the launch provider-availability map, updated in place by
    /// [`TurnEvent::ProviderConnected`] after a mid-session `/connect`). So a
    /// provider connected during the session (e.g. OpenRouter) shows its models
    /// immediately, and unconnected providers are hidden — no restart needed.
    /// An empty result still opens the picker (it renders its own empty
    /// message).
    pub(crate) fn cmd_model(&mut self, _args: &str) -> ChatOutcome {
        // Filter by the managed `availableModels` allowlist (parity 2.1.207
        // H-BIN-08) in addition to provider connectivity — a policy-barred model
        // is not selectable (the current model always stays selectable).
        let rows = crate::session::connected_model_rows_restricted(
            &self.session.models,
            &self.connect_availability,
            self.session.model_allowlist.as_ref(),
            Some(&self.session.model_overrides),
        );
        self.bottom_pane.show_model_picker(rows);
        ChatOutcome::Continue
    }

    // run_app runs on spawn_blocking. Keep transport tasks on its host runtime.
    fn mcp_executor() -> Result<tokio::runtime::Handle, String> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            return Ok(handle);
        }
        static FALLBACK: std::sync::OnceLock<Result<tokio::runtime::Runtime, String>> =
            std::sync::OnceLock::new();
        FALLBACK
            .get_or_init(|| {
                tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .map_err(|err| err.to_string())
            })
            .as_ref()
            .map(|rt| rt.handle().clone())
            .map_err(Clone::clone)
    }

    /// `/mcp`: bare (or a `mke` menu token) → open the interactive servers
    /// panel; `help`/`-h`/`--help` → the usage line. `reconnect|enable|disable
    /// [<server>|all]` run claude-code 2.1.206's state-aware inline handler
    /// (`lJy`), picking the byte-exact message from each server's live state
    /// (`McpActionState`): reconnect performs a live teardown+reconnect;
    /// enable/disable write the deferred `disabledMcpjsonServers` gate (see the
    /// mcp-enable-disable-deferred divergence). Anything else → the
    /// unrecognized-action message.
    pub(crate) fn cmd_mcp(&mut self, args: &str) -> ChatOutcome {
        let args = args.trim();
        let lower = args.to_ascii_lowercase();
        // Bare `/mcp` or a whole-argument menu token → interactive panel (the
        // terminal analog of claude's SDK status text).
        if args.is_empty() || MCP_MENU_TOKENS.contains(&lower.as_str()) {
            if let (Some(handle), Ok(runtime)) = (self.orchestrator.clone(), Self::mcp_executor()) {
                runtime.block_on(async {
                    self.session.mcp = handle
                        .list_mcp_servers()
                        .await
                        .into_iter()
                        .map(|s| {
                            let status = match &s.status {
                                lingxi_core::host::orchestrator::McpStatus::Connected => {
                                    "connected".to_string()
                                }
                                lingxi_core::host::orchestrator::McpStatus::Disconnected => {
                                    "disconnected".to_string()
                                }
                                lingxi_core::host::orchestrator::McpStatus::Error(e) => {
                                    format!("error: {e}")
                                }
                            };
                            crate::session::InfoRow::new(
                                s.name,
                                Some(format!("{} · {status}", s.transport)),
                            )
                        })
                        .collect();
                });
            }
            self.bottom_pane.show_view(Box::new(ScreenView::from_rows(
                "MCP servers",
                "MCP servers",
                &self.session.mcp,
                "No MCP servers configured.",
            )));
            return ChatOutcome::Continue;
        }
        // Help token → byte-exact usage line (claude `hQ` → `x3s`).
        if MCP_HELP_TOKENS.contains(&lower.as_str()) {
            return self.show_system_text(MCP_USAGE, false);
        }
        // Parse `^(\S+)\s*(.*)$`: action + target (rest of line, default "all").
        let (action_raw, rest) = match args.find(char::is_whitespace) {
            Some(i) => (&args[..i], args[i..].trim_start()),
            None => (args, ""),
        };
        let action = action_raw.to_ascii_lowercase();
        let target = if rest.is_empty() {
            "all".to_string()
        } else {
            rest.to_string()
        };
        if action != "reconnect" && action != "enable" && action != "disable" {
            return self.show_system_text(
                &format!(
                    "\"{action}\" isn't a recognized /mcp action. Try reconnect, enable, or disable."
                ),
                true,
            );
        }
        emit_mcp_command_inline(action.as_str());
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/mcp is unavailable (no engine handle wired)", true);
        };
        let runtime = match Self::mcp_executor() {
            Ok(runtime) => runtime,
            Err(err) => return self.show_system_text(&format!("/mcp failed: {err}"), true),
        };
        let is_all = target == "all";
        let (message, is_error) = runtime.block_on(async {
            // Live configured servers, excluding the `ide` pseudo-server
            // (claude's `clients.filter(b => b.name !== "ide")`).
            let states: Vec<(String, lingxi_core::host::McpActionState)> = handle
                .mcp_server_states()
                .await
                .into_iter()
                .filter(|(name, _)| name != "ide")
                .collect();
            let l: Vec<(String, lingxi_core::host::McpActionState)> = if is_all {
                states.clone()
            } else {
                states
                    .iter()
                    .filter(|(name, _)| *name == target)
                    .cloned()
                    .collect()
            };
            if l.is_empty() {
                return (mcp_not_configured_msg(is_all, &target), false);
            }
            if action == "reconnect" {
                Self::mcp_do_reconnect(handle.as_ref(), &target, is_all, &l).await
            } else {
                Self::mcp_do_enable_disable(
                    handle.as_ref(),
                    &target,
                    is_all,
                    action == "enable",
                    &l,
                )
                .await
            }
        });
        self.show_system_text(&message, is_error)
    }

    /// `/ide`: render the secret-free local IDE inventory or run an explicit
    /// connect/open/disconnect action through the live engine handle. The
    /// command-core handler owns the same grammar for headless dispatch, so
    /// TUI and non-TUI paths share lifecycle behavior and error text.
    pub(crate) fn cmd_ide(&mut self, args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/ide is unavailable (no engine handle wired)", true);
        };
        self.run_core_command("ide", args, &command_api::builtins::IdeHandler::new(handle))
    }

    /// Async glue for `/mcp reconnect` — mirrors claude's `lJy` reconnect
    /// branch: single-target block pre-check, `all` failed/needs-auth subset,
    /// live reconnect of that subset, then a re-query for the outcome message.
    async fn mcp_do_reconnect(
        handle: &dyn lingxi_core::host::OrchestratorHandle,
        target: &str,
        is_all: bool,
        l: &[(String, lingxi_core::host::McpActionState)],
    ) -> (String, bool) {
        use lingxi_core::host::McpActionState::{Failed, NeedsAuth};
        if !is_all {
            if let Some(msg) = mcp_reconnect_block_msg(l[0].1, target) {
                return (msg, false);
            }
        }
        // `w` = the subset to actually reconnect. For `all`, claude reconnects
        // only failed/needs-auth servers; for a single target, that one server.
        let w: Vec<String> = if is_all {
            l.iter()
                .filter(|(_, s)| matches!(s, Failed | NeedsAuth))
                .map(|(n, _)| n.clone())
                .collect()
        } else {
            l.iter().map(|(n, _)| n.clone()).collect()
        };
        if w.is_empty() {
            let disabled = l
                .iter()
                .filter(|(_, s)| matches!(s, lingxi_core::host::McpActionState::Disabled))
                .count();
            return (mcp_reconnect_nothing_msg(disabled), false);
        }
        let mut failed = std::collections::HashSet::new();
        for name in &w {
            let (ok, errors) = handle.reconnect_mcp_servers(Some(name)).await;
            if !errors.is_empty() || !ok.contains(name) {
                failed.insert(name.clone());
            }
        }
        // Re-query the live state to read each server's post-reconnect `type`.
        let post: std::collections::HashMap<String, lingxi_core::host::McpActionState> =
            handle.mcp_server_states().await.into_iter().collect();
        if !is_all {
            let state = post.get(target).copied();
            if failed.contains(target)
                && state == Some(lingxi_core::host::McpActionState::Connected)
            {
                return mcp_reconnect_single_msg(None, target);
            }
            mcp_reconnect_single_msg(state, target)
        } else {
            let connected = w
                .iter()
                .filter(|n| {
                    !failed.contains(*n)
                        && post.get(*n) == Some(&lingxi_core::host::McpActionState::Connected)
                })
                .count();
            (mcp_reconnect_all_msg(connected, w.len()), false)
        }
    }

    /// Async glue for `/mcp enable|disable` — updates the live registry and
    /// persists the `disabledMcpjsonServers` gate. The no-op
    /// case (already in the requested state, per the config file) renders
    /// claude's byte-exact "already enabled/disabled" message; a real change
    /// reports the existing state without reconnecting.
    async fn mcp_do_enable_disable(
        handle: &dyn lingxi_core::host::OrchestratorHandle,
        target: &str,
        is_all: bool,
        enable: bool,
        l: &[(String, lingxi_core::host::McpActionState)],
    ) -> (String, bool) {
        // Approval pre-check (claude's `needs-approval` guard). Inert: no
        // LingXi connection state maps to `NeedsApproval`.
        if !is_all
            && l.iter()
                .any(|(_, s)| matches!(s, lingxi_core::host::McpActionState::NeedsApproval))
        {
            return (
                format!(
                    "\"{target}\" is pending approval. Approve it with `/mcp` in the terminal first."
                ),
                false,
            );
        }
        let scope = if is_all { None } else { Some(target) };
        match handle.set_mcp_servers_disabled(scope, !enable).await {
            // Empty result = every target was already in the requested state
            // (claude's `p.length === 0`).
            Ok(out) if out.is_empty() => (mcp_already_msg(is_all, target, enable), false),
            Ok(out) => (
                mcp_toggle_success_message(enable, is_all, target, &out),
                false,
            ),
            Err(e) => (
                format!(
                    "/mcp {} failed: {e}",
                    if enable { "enable" } else { "disable" }
                ),
                true,
            ),
        }
    }

    /// `/hooks`: open the hooks listing.
    pub(crate) fn cmd_hooks(&mut self, _args: &str) -> ChatOutcome {
        self.bottom_pane.show_view(Box::new(ScreenView::from_rows(
            "Hooks",
            "Hooks",
            &self.session.hooks,
            "No hooks configured.",
        )));
        ChatOutcome::Continue
    }

    /// `/agents`: claude-code 2.1.205 removed the agents wizard — print its
    /// removed-notice byte-exactly (LingXi-branded paths) instead of opening a
    /// picker.
    pub(crate) fn cmd_agents(&mut self, _args: &str) -> ChatOutcome {
        self.show_system_text(
            "The /agents wizard has been removed.\n\
             Ask LingXi to create or update subagents for you (e.g. \"create a code-reviewer subagent that ...\"),\n\
             or edit the files directly:\n  \
             \u{2022} .lingxi/agents/       (this project)\n  \
             \u{2022} ~/.lingxi/agents/     (all projects)\n\
             Docs: https://code.claude.com/docs/en/sub-agents",
            false,
        )
    }

    /// `/skills`: open the skills listing (captured at launch from the
    /// on-disk `.lingxi/skills/` directories).
    pub(crate) fn cmd_skills(&mut self, _args: &str) -> ChatOutcome {
        self.bottom_pane.show_view(Box::new(ScreenView::from_rows(
            "Skills",
            "Skills",
            &self.session.skills,
            "No skills found. Create skills in .lingxi/skills/ or ~/.lingxi/skills/",
        )));
        ChatOutcome::Continue
    }

    /// `/memory`: open the LINGXI.md memory-file listing (the tiers captured
    /// at launch; read-only — this backend has no in-TUI editor).
    /// `/memory`: open a memory file in the editor (claude-code 2.1.205 "Open
    /// a memory file in your editor" — not a read-only listing). Bridges to the
    /// engine's `open_memory_editor` seam via the shared `MemoryHandler` (the
    /// same `block_on` editor-spawn path `/keybindings` uses), which edits the
    /// user-tier LINGXI.md and echoes "Edited {path} (exit {code})." on return.
    pub(crate) fn cmd_memory(&mut self, args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/memory is unavailable (no engine handle wired)", true);
        };
        self.run_core_command(
            "memory",
            args,
            &command_api::builtins::memory::MemoryHandler::new(handle),
        )
    }

    /// `/status`: open the session status screen (snapshot facts + live
    /// editor toggles).
    pub(crate) fn cmd_status(&mut self, _args: &str) -> ChatOutcome {
        let current = self.session.models.iter().find(|m| m.is_current);
        // Oracle `htf()` runs when the panel MOUNTS, against the live memory
        // set and the live model — a LINGXI.md that grew past the limit this
        // session, or a `/model` switch that lowered the threshold, both change
        // the answer. The launch-time capture could only ever report the state
        // at startup. Same throwaway-`block_on` fs-scan bridge `/mcp` and
        // `/reload-skills` use; falls back to the captured rows if the reload
        // cannot run, so the panel never loses warnings it already had.
        let warnings = self
            .recomputed_large_memory_warnings(current.map(|m| m.request_model.as_str()))
            .unwrap_or_else(|| self.session.large_memory_warnings.clone());
        let view = ScreenView::status(
            &self.session.doctor,
            current,
            self.bottom_pane.vim_enabled(),
            self.transcript.verbose(),
            self.theme_name,
            &warnings,
        );
        self.bottom_pane.show_view(Box::new(view));
        ChatOutcome::Continue
    }

    /// Recompute the `/status` oversized-memory warnings against the CURRENT
    /// memory set, or `None` when no runtime can be built.
    ///
    /// Reloads through the same provider the system prompt is built from, so
    /// every membership gate (the `LINGXI_DISABLE_LINGXI_MDS` kill switch, the
    /// Managed tier, `@import` expansion, the 4 MiB skip) is the provider's,
    /// not restated here.
    fn recomputed_large_memory_warnings(&self, model: Option<&str>) -> Option<Vec<String>> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .ok()?;
        let _ = model;
        let handle = self.orchestrator.clone()?;
        runtime.block_on(handle.large_memory_warnings())
    }

    /// Read the live, session-owned dynamic-workflow gate through the engine
    /// handle. The TUI runs on a blocking-pool thread, so this mirrors the
    /// existing synchronous bridges used by `/workflows` and core commands.
    fn dynamic_workflows_state(&self) -> Result<(bool, bool), String> {
        let handle = self
            .orchestrator
            .clone()
            .ok_or_else(|| "no engine handle wired".to_string())?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        Ok((
            runtime.block_on(handle.dynamic_workflows_enabled()),
            runtime.block_on(handle.dynamic_workflows_managed()),
        ))
    }

    fn workflow_size_guideline_state(
        &self,
    ) -> Result<lingxi_core::host::session_flags::WorkflowSizeGuidelineSnapshot, String> {
        let Some(handle) = self.orchestrator.clone() else {
            return Ok(lingxi_core::host::session_flags::workflow_size_guideline_snapshot());
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        Ok(runtime.block_on(handle.workflow_size_guideline_state()))
    }

    fn set_dynamic_workflows_state(&self, enabled: bool) -> Result<(), String> {
        let handle = self
            .orchestrator
            .clone()
            .ok_or_else(|| "enableWorkflows is unavailable (no engine handle wired)".to_string())?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| format!("enableWorkflows update failed: {error}"))?;
        if runtime.block_on(handle.dynamic_workflows_managed()) {
            return Err("enableWorkflows is managed by enterprise policy".to_string());
        }
        runtime
            .block_on(handle.set_dynamic_workflows_enabled(enabled, false))
            .map_err(|error| format!("enableWorkflows update failed: {error}"))
    }

    fn set_workflow_size_guideline_state(&self, value: &str) -> Result<(), String> {
        let Some(handle) = self.orchestrator.clone() else {
            if lingxi_core::host::session_flags::workflow_size_guideline_is_managed() {
                return Err("workflowSizeGuideline is managed by enterprise policy".to_string());
            }
            let _ = lingxi_core::host::session_flags::set_workflow_size_guideline(value, false);
            return Ok(());
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| format!("workflowSizeGuideline update failed: {error}"))?;
        if runtime.block_on(handle.workflow_size_guideline_managed()) {
            return Err("workflowSizeGuideline is managed by enterprise policy".to_string());
        }
        runtime
            .block_on(handle.set_workflow_size_guideline(value.to_string(), false, false))
            .map_err(|error| format!("workflowSizeGuideline update failed: {error}"))
    }

    /// `/config`: bare → open the settings screen; `key=value [key=value …]` →
    /// set settings directly (claude-code 2.1.205's `/config` shorthand). The
    /// format/unknown-key/bad-value errors are byte-exact with the reference;
    /// the settable keys are the ones LingXi applies live this session (`vim`,
    /// `verbose`, `theme`, `enableWorkflows`, `leftArrowOpensAgents`) plus the
    /// `defaultToAgentsView` (that one still takes effect next session).
    /// `workflowSizeGuideline` now updates the live session-owned carrier AND
    /// persists best-effort to `~/.lingxi/settings.json` for future sessions —
    /// see [`Self::apply_config_shorthand`].
    pub(crate) fn cmd_config(&mut self, args: &str) -> ChatOutcome {
        let args = args.trim();
        if args.is_empty() {
            let dynamic_workflows_enabled = self
                .dynamic_workflows_state()
                .map(|state| state.0)
                .unwrap_or_else(|_| {
                    tui_core::theme_persist::load_enable_workflows().unwrap_or(true)
                });
            let workflow_size_guideline = self
                .workflow_size_guideline_state()
                .map(|state| state.value.to_string())
                .unwrap_or_else(|_| {
                    tui_core::theme_persist::load_workflow_size_guideline()
                        .unwrap_or_else(|| "medium".to_string())
                });
            let view = ScreenView::settings(
                self.theme_name,
                self.bottom_pane.vim_enabled(),
                self.transcript.verbose(),
                dynamic_workflows_enabled,
                &workflow_size_guideline,
                // Agents-view rows (2.1.220): shown only while agent view is
                // enabled, mirroring the oracle's `...$H()?[row]:[]` /
                // `...H7e()?[row]:[]` spreads.
                lingxi_core::host::agent_view::is_enabled(),
                self.bottom_pane.left_arrow_opens_agents(),
                tui_core::theme_persist::load_default_to_agents_view().unwrap_or(false),
                &self.session.doctor.lingxi_home,
                &self.session.doctor.cwd,
            );
            self.bottom_pane.show_view(Box::new(view));
            return ChatOutcome::Continue;
        }
        let mut lines: Vec<String> = Vec::new();
        let mut any_error = false;
        let mut rewake_peer = false;
        for token in args.split_whitespace() {
            let Some((key, value)) = token.split_once('=') else {
                any_error = true;
                lines.push(format!(
                    "Expected key=value, got \"{token}\". Run /config to see what's available."
                ));
                continue;
            };
            match self.apply_config_shorthand(key, value) {
                Ok(msg) => {
                    rewake_peer |= key == "crossSessionInbound"
                        && value == "accept"
                        && msg.contains("Released");
                    lines.push(msg);
                }
                Err(msg) => {
                    any_error = true;
                    lines.push(msg);
                }
            }
        }
        let notice = self.show_system_text(&lines.join("\n"), any_error);
        if rewake_peer && self.current_turn.is_none() {
            ChatOutcome::RewakePeer
        } else {
            notice
        }
    }

    /// Apply one `/config key=value` pair to the live session AND persist it to
    /// `~/.lingxi/settings.json` (read back at startup — `theme` via
    /// `load_theme_setting`, `verbose`/`editorMode` via `run_app`). `Ok(echo)` on
    /// a successful set; `Err(msg)` with the byte-exact reference error for an
    /// unknown key or a value the key's type rejects. Persistence is best-effort:
    /// a failed write leaves the change session-only.
    fn apply_config_shorthand(&mut self, key: &str, value: &str) -> Result<String, String> {
        let parse_bool = |k: &str| -> Result<bool, String> {
            match value {
                "true" => Ok(true),
                "false" => Ok(false),
                other => Err(format!("{k} takes true or false, not \"{other}\"")),
            }
        };
        match key {
            "vim" => {
                let want = parse_bool("vim")?;
                if self.bottom_pane.vim_enabled() != want {
                    self.bottom_pane.toggle_vim();
                }
                // Persist to settings.json (`editorMode`) so it survives restarts
                // — read back at startup (best-effort; session-only on failure).
                tui_core::theme_persist::save_editor_mode(want);
                Ok(format!("Set vim to {want}."))
            }
            "verbose" => {
                let want = parse_bool("verbose")?;
                self.bottom_pane.set_verbose(want);
                self.transcript.set_verbose(want);
                tui_core::theme_persist::save_verbose(want);
                Ok(format!("Set verbose to {want}."))
            }
            "theme" => {
                let setting = tui_core::theme::ThemeSetting::ALL
                    .into_iter()
                    .find(|s| s.as_wire() == value)
                    .ok_or_else(|| {
                        let names = tui_core::theme::ThemeSetting::ALL
                            .iter()
                            .map(|s| s.as_wire())
                            .collect::<Vec<_>>()
                            .join(", ");
                        format!("theme takes one of: {names}")
                    })?;
                self.set_theme(setting);
                // Persist `theme` (same settings.json field the /theme picker
                // writes) so it survives restarts.
                tui_core::theme_persist::save_theme_setting(setting);
                Ok(format!("Set theme to {value}."))
            }
            "enableWorkflows" => {
                let want = parse_bool("enableWorkflows")?;
                self.set_dynamic_workflows_state(want)?;
                tui_core::theme_persist::save_enable_workflows(want);
                Ok(format!("Set enableWorkflows to {want}."))
            }
            // parity 2.1.207 "Dynamic workflow size": the `workflowSizeGuideline`
            // enum (`unrestricted`/`small`/`medium`/`large`) that flavors the
            // Workflow tool's prompt appendix and workflow warning cap.
            // Persisted to settings.json for future sessions and also applied
            // live to the current session-owned carrier.
            "workflowSizeGuideline" => {
                const CHOICES: [&str; 4] = ["unrestricted", "small", "medium", "large"];
                if !CHOICES.contains(&value) {
                    return Err(format!(
                        "workflowSizeGuideline takes one of: {}",
                        CHOICES.join(", ")
                    ));
                }
                tui_core::theme_persist::save_workflow_size_guideline(value);
                self.set_workflow_size_guideline_state(value)?;
                Ok(format!("Set workflowSizeGuideline to {value}."))
            }
            // parity 2.1.220 agents-view settings (the `/config` rows
            // "← opens agents" / "Open agents view by default").
            // `leftArrowOpensAgents` applies live to the ←-on-empty gesture
            // (still ANDed with agent-view enablement, like `C2t`'s
            // `fleetEnabled: $H()`); the raw value is persisted either way.
            // `defaultToAgentsView` takes effect at the next startup.
            //
            // The shorthand resolves keys against the SAME row list the
            // `/config` screen renders (`rgr` → `xFt(…)` → `ncy` matching
            // `n.id`), and both rows are spread in conditionally
            // (`...$H()?[…]:[]` / `...H7e()?[…]:[]`, with `H7e() = $H() && !ba()`
            // — `ba()` is the remote workspace, which the port has no analogue
            // for). With agent view disabled the ids simply do not exist, so the
            // key must fall through to `icy`'s unknown-key answer.
            "leftArrowOpensAgents"
                if lingxi_core::host::agent_view::is_enabled()
                    && !telemetry::flag_bool("tengu_maple_sundial", false) =>
            {
                let want = parse_bool("leftArrowOpensAgents")?;
                self.bottom_pane.set_left_arrow_opens_agents(want);
                tui_core::theme_persist::save_left_arrow_opens_agents(want);
                Ok(format!("Set leftArrowOpensAgents to {want}."))
            }
            "defaultToAgentsView"
                if lingxi_core::host::agent_view::is_enabled()
                    && !telemetry::flag_bool("tengu_maple_sundial", false) =>
            {
                let want = parse_bool("defaultToAgentsView")?;
                tui_core::theme_persist::save_default_to_agents_view(want);
                Ok(format!("Set defaultToAgentsView to {want}."))
            }
            "dialogExpiry" => {
                if !lingxi_core::host::live_sessions::DIALOG_EXPIRY_OPTIONS.contains(&value) {
                    return Err(format!(
                        "dialogExpiry takes one of: {}",
                        lingxi_core::host::live_sessions::DIALOG_EXPIRY_OPTIONS.join(", ")
                    ));
                }
                tui_core::theme_persist::save_dialog_expiry(value);
                Ok(format!("Set dialogExpiry to {value}."))
            }
            "crossSessionInbound" => {
                if !lingxi_core::host::live_sessions::CROSS_SESSION_INBOUND_OPTIONS.contains(&value)
                {
                    return Err(format!(
                        "crossSessionInbound takes one of: {}",
                        lingxi_core::host::live_sessions::CROSS_SESSION_INBOUND_OPTIONS.join(", ")
                    ));
                }
                tui_core::theme_persist::save_cross_session_inbound(value);
                if value == "accept" {
                    let n = lingxi_core::host::uds_inbox::release_all_held();
                    if n > 0 {
                        return Ok(format!(
                            "Set crossSessionInbound to {value}. Released {n} held cross-session message(s) to Claude's queue (policy-accepts)."
                        ));
                    }
                }
                Ok(format!("Set crossSessionInbound to {value}."))
            }
            other => Err(format!(
                "{other} isn't a /config setting. Run /config to see what's available."
            )),
        }
    }

    /// `/diff`: open a scrollable, live-refreshed overlay for uncommitted
    /// working-tree changes (`git diff HEAD`). The git call remains local and
    /// read-only (no engine handle, network, or state mutation); the view takes
    /// one initial snapshot and debounced owner-tick refreshes make external
    /// branch/commit changes visible without another slash command.
    pub(crate) fn cmd_diff(&mut self, _args: &str) -> ChatOutcome {
        let cwd = self.directory_command_cwd();
        self.bottom_pane
            .show_view(Box::new(crate::diff::DiffView::new(cwd)));
        ChatOutcome::Continue
    }

    /// `/export [filename]`: write the transcript (every committed cell's
    /// copy-friendly raw lines — the raw-scrollback text) to a `.txt` file in
    /// the export dir, echoing the outcome as a `system` message. No arg →
    /// the timestamped default name; an existing target is never clobbered.
    pub(crate) fn cmd_export(&mut self, args: &str) -> ChatOutcome {
        use std::fmt::Write as _;
        let mut body = String::new();
        for cell in self.transcript.committed_cells() {
            for line in cell.raw_lines() {
                let _ = writeln!(body, "{line}");
            }
        }
        let (display, is_error) = match crate::export::write_export(&self.export_dir, args, &body) {
            Ok(path) => (
                format!("Conversation exported to: {}", path.display()),
                false,
            ),
            Err(crate::export::ExportError::Exists(path)) => (
                format!(
                    "Failed to export conversation: {} already exists (pass a different filename)",
                    path.display()
                ),
                true,
            ),
            Err(crate::export::ExportError::Io(err)) => {
                (format!("Failed to export conversation: {err}"), true)
            }
        };
        self.transcript.push_message(RenderedMessage::SystemText {
            body: display,
            timestamp: 0,
            is_error,
        });
        ChatOutcome::Continue
    }

    /// `/copy [N]`: resolve the Nth-latest assistant text (1 = latest,
    /// default), echo the byte-locked confirmation/error, and hand the text
    /// to the caller for the actual clipboard write.
    pub(crate) fn cmd_copy(&mut self, args: &str) -> ChatOutcome {
        use crate::history_cell::message::AssistantTextCell;
        // Newest-first non-empty assistant bodies, capped at MAX_LOOKBACK
        // (claude-code `collectRecentAssistantTexts`).
        let texts: Vec<String> = self
            .transcript
            .committed_cells()
            .iter()
            .rev()
            .filter_map(|c| c.as_any().downcast_ref::<AssistantTextCell>())
            .map(|c| c.body().to_string())
            .filter(|body| !body.is_empty())
            .take(crate::copy::MAX_LOOKBACK)
            .collect();
        let (display, copy_text) = match crate::copy::parse_copy_command(&texts, args) {
            crate::copy::CopyCommand::Copy { text, display } => (display, Some(text)),
            crate::copy::CopyCommand::Error { display } => (display, None),
        };
        let is_error = copy_text.is_none();
        self.transcript.push_message(RenderedMessage::SystemText {
            body: display,
            timestamp: 0,
            is_error,
        });
        copy_text.map_or(ChatOutcome::Continue, ChatOutcome::CopyToClipboard)
    }

    /// `/theme`: open the theme picker on the active setting. The commit
    /// comes back as [`CommandAction::SetTheme`] via the view stack.
    pub(crate) fn cmd_theme(&mut self, _args: &str) -> ChatOutcome {
        self.bottom_pane
            .show_view(Box::new(ThemePickerView::new(self.theme_setting)));
        ChatOutcome::Continue
    }

    /// `/permissions` (alias `/allowed-tools`): open the interactive
    /// allow/ask/deny rule editor, seeded from the shared snapshot (the
    /// user/project/local settings files, preloaded at startup and kept current
    /// by the async `on_permission_action` effect closure). Falls back to an
    /// empty snapshot when no slot is wired (headless / tests).
    pub(crate) fn cmd_permissions(&mut self, _args: &str) -> ChatOutcome {
        let snapshot = self
            .permission_snapshot
            .as_ref()
            .map(|m| m.lock().unwrap().clone())
            .unwrap_or_default();
        self.bottom_pane.show_permissions_editor(snapshot);
        ChatOutcome::Continue
    }

    /// `/add-dir <path>`: add a working directory to the session's
    /// `permissions.additionalDirectories`. The path is `~`-expanded, resolved
    /// against the cwd, normalized, and validated (must exist + be a directory,
    /// [`crate::add_dir`]); on success the durable settings write is driven
    /// off-loop via [`ChatOutcome::PermissionAction`] → `run_permission_action`
    /// (`permission::persist_workspace_directory`), reusing the `/permissions`
    /// effect channel. Validation errors and a bare-invocation usage line
    /// render synchronously as system text (1:1 with claude-code's
    /// `addDirHelpMessage`).
    fn directory_command_cwd(&self) -> std::path::PathBuf {
        self.hyperlink_cwd_provider.as_ref().map_or_else(
            || {
                if self.session.doctor.cwd.is_empty() {
                    std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."))
                } else {
                    std::path::PathBuf::from(&self.session.doctor.cwd)
                }
            },
            |read| read(),
        )
    }

    pub(crate) fn cmd_add_dir(&mut self, args: &str) -> ChatOutcome {
        let input = args.trim();
        if input.is_empty() {
            return self.show_system_text("Usage: /add-dir <path>", false);
        }
        match crate::add_dir::resolve_and_validate(input, &self.directory_command_cwd()) {
            crate::add_dir::AddDirValidation::Success { absolute } => {
                ChatOutcome::PermissionAction(PermissionAction::AddDirectory {
                    path: absolute,
                    dest: permission::PermissionUpdateDestination::LocalSettings,
                })
            }
            other => self.show_system_text(&crate::add_dir::help_message(&other), true),
        }
    }

    /// `/cd <path>`: move this session to a new working directory (parity
    /// 2.1.207 `local-jsx` `name:"cd"`). The path is `~`-expanded, resolved
    /// against the cwd, normalized, and validated (must exist + be a directory,
    /// reusing [`crate::add_dir::resolve_existing_directory`]); on success a confirm
    /// dialog opens over the byte-exact [`command_api::cd::CONFIRM_PROMPT`], and
    /// on accept the shared-`SessionCwd` swap + `tengu_cd_command` telemetry +
    /// the byte-exact result message all run OFF-LOOP through the permission
    /// effect channel ([`ChatOutcome::PermissionAction`] →
    /// `PermissionAction::ChangeDirectory` → `run_permission_action`) — the
    /// widget carries no live `SessionCwd`/telemetry handle itself. Validation
    /// errors and a bare-invocation usage line render synchronously as system
    /// text (the same `resolve_and_validate` messages `/add-dir` renders).
    pub(crate) fn cmd_cd(&mut self, args: &str) -> ChatOutcome {
        let input = args.trim();
        if input.is_empty() {
            return self.show_system_text("Usage: /cd <path>", false);
        }
        match crate::add_dir::resolve_existing_directory(input, &self.directory_command_cwd()) {
            crate::add_dir::AddDirValidation::Success { absolute } => {
                self.bottom_pane
                    .show_cd_confirm(std::path::PathBuf::from(&absolute), absolute);
                ChatOutcome::Continue
            }
            other => self.show_system_text(&crate::add_dir::help_message(&other), true),
        }
    }

    pub(crate) fn cmd_audio(&mut self, args: &str) -> ChatOutcome {
        self.dispatch_registry_slash(format!("/audio {args}").into())
    }

    /// LingXi's project-specific `/worktree` UI entry. Execution stays off the
    /// render loop: the desktop command registry owns the handler and reuses
    /// the existing EnterWorktree/ExitWorktree tools.
    pub(crate) fn cmd_worktree(&mut self, args: &str) -> ChatOutcome {
        let args = args.trim();
        let input = if args.is_empty() {
            "/worktree".to_string()
        } else {
            format!("/worktree {args}")
        };
        self.dispatch_registry_slash(input.into())
    }

    /// LingXi's project-specific `/fusion` UI entry.
    ///
    /// `setup` opens the model-configuration wizard IN the TUI; everything else
    /// stays off the render loop, dispatched to the desktop command registry
    /// that owns the handler.
    ///
    /// A run with no models configured also opens the wizard instead of being
    /// dispatched: the engine would refuse it at preflight
    /// (`FusionError::NotConfigured`), and an error the user cannot act on from
    /// where they are standing is worse than the question that fixes it. The
    /// typed prompt is NOT swallowed — it is echoed back so the operator can
    /// resubmit it once the wizard closes.
    #[cfg(lingxi_fusion)]
    pub(crate) fn cmd_fusion(&mut self, args: &str) -> ChatOutcome {
        let args = args.trim();
        if args.eq_ignore_ascii_case("setup") {
            return self.open_fusion_setup();
        }
        let explicit_strategy = args
            .split_whitespace()
            .any(|token| token == "--strategy" || token.starts_with("--strategy="));
        let maintenance = args.eq_ignore_ascii_case("clean")
            || args.split_whitespace().next() == Some("--retry-publication");
        if !args.is_empty()
            && !explicit_strategy
            && !maintenance
            && !self.fusion_models_are_configured()
        {
            self.show_system_text(
                "Fusion has no models configured yet — opening /fusion setup. \
                 Your prompt was not sent; run it again once setup is saved.",
                false,
            );
            return self.open_fusion_setup();
        }
        let input = if args.is_empty() {
            "/fusion".to_string()
        } else {
            format!("/fusion {args}")
        };
        self.dispatch_registry_slash(input.into())
    }

    /// Whether every Fusion model role is configured. An unwired snapshot slot
    /// (headless, tests) reads as CONFIGURED so the wizard cannot hijack a
    /// dispatch on a host that simply never wired the settings read.
    #[cfg(lingxi_fusion)]
    fn fusion_models_are_configured(&self) -> bool {
        self.fusion_settings.as_ref().is_none_or(|slot| {
            slot.lock()
                .map(|snapshot| snapshot.roles.is_configured() || !snapshot.entries.is_empty())
                .unwrap_or(true)
        })
    }

    /// Open the `/fusion setup` wizard over the live catalog plus the persisted
    /// roles.
    #[cfg(lingxi_fusion)]
    fn open_fusion_setup(&mut self) -> ChatOutcome {
        let settings = self
            .fusion_settings
            .as_ref()
            .and_then(|slot| slot.lock().ok().map(|snapshot| snapshot.clone()))
            .unwrap_or_default();
        // The SAME live filter `/model` applies, so the wizard can never offer
        // a model the session could not actually route to.
        let rows = crate::session::connected_model_rows_restricted(
            &self.session.models,
            &self.connect_availability,
            self.session.model_allowlist.as_ref(),
            Some(&self.session.model_overrides),
        );
        self.bottom_pane
            .show_fusion_setup(crate::fusion::setup::FusionSetupSnapshot {
                candidates: crate::fusion::setup::candidates_from_rows(&rows),
                entries: settings.entries,
                scopes: settings.scopes,
                roles: settings.roles,
                enabled: settings.enabled,
                max_panel: if settings.max_panel == 0 {
                    lingxi_core::host::FUSION_MAX_PANEL
                } else {
                    settings.max_panel
                },
            });
        ChatOutcome::Continue
    }

    /// `/resume [term]` (alias `/continue`): open the interactive session
    /// picker, seeded from the rows preloaded at startup ([`Self::set_resume_rows`]).
    /// With a `term` argument the picker opens pre-filtered by title. On `Enter`
    /// the picker yields [`ChatOutcome::SwitchSession`], which unwinds the app
    /// loop so the runtime is re-mounted against the chosen session in-process
    /// (the JSONL writer is retargeted) — never an in-place engine swap.
    pub(crate) fn cmd_resume(&mut self, args: &str) -> ChatOutcome {
        if !self.can_switch_session() {
            self.reject_session_switch();
            return ChatOutcome::Continue;
        }
        if self
            .hyperlink_cwd_provider
            .as_ref()
            .is_some_and(|provider| self.resume_rows_cwd.as_ref() != Some(&provider()))
        {
            self.show_system_text(
                "The session list is updating for this directory. Try /resume again.",
                false,
            );
            return ChatOutcome::Continue;
        }
        self.bottom_pane
            .show_resume_picker(self.resume_rows.to_vec(), args.trim());
        ChatOutcome::Continue
    }

    /// Open the picker from the latest snapshot. Before the first poll the
    /// mounted picker starts empty and receives the first nonempty event.
    pub(crate) fn cmd_tasks(&mut self, args: &str) -> ChatOutcome {
        if let Some(parsed) = lingxi_core::host::human_task_message::parse(args) {
            return match parsed {
                Ok((task_id, message)) => ChatOutcome::TaskAction(TaskAction::Message {
                    task_id: task_id.into(),
                    message: message.into(),
                }),
                Err(error) => self.show_system_text(error, true),
            };
        }
        if self.task_registry.is_none() {
            return self.show_system_text("/tasks is unavailable (no engine handle wired)", true);
        }
        self.bottom_pane.show_tasks(self.task_rows.clone());
        ChatOutcome::Continue
    }

    /// claude-code `H_t` then `zM`: move everything backgroundable to the
    /// background, and report whether the chord did anything.
    ///
    /// `false` (nothing to background, or no engine handle) leaves the key
    /// unconsumed.
    fn background_all_tasks(&self) -> bool {
        let Some(registry) = self.task_registry.clone() else {
            return false;
        };
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            return false;
        };
        runtime.block_on(async move {
            if !registry.has_backgroundable_tasks().await {
                return false;
            }
            registry.background_all_tasks().await > 0
        })
    }

    /// Open the agents view over the current conversation — the ←-on-empty
    /// gesture's handler (claude `kGt`'s open-agents arm) and the
    /// `defaultToAgentsView` startup path. The conversation stays live
    /// underneath (LingXi's agents-view seam is the `/tasks` picker modal),
    /// so Esc returns to the backgrounded conversation via the picker close.
    ///
    /// The view OPENS whether or not the registry has rows and never writes to
    /// the transcript: the oracle mounts the fleet view as the whole UI and
    /// renders its own in-view empty state there (`!mt ? "No agents yet."`), and
    /// the `defaultToAgentsView` startup registry is always empty — routing this
    /// through `/tasks`'s empty-list system line injected a spurious cell at the
    /// top of every conversation and opened nothing.
    pub(crate) fn open_agents_view(&mut self) -> ChatOutcome {
        let snapshot = self.agents_snapshot();
        self.agents_snapshot_cache = snapshot.clone();
        self.agents_snapshot_last_refresh = Some(Instant::now());
        self.bottom_pane.show_agents(snapshot);
        ChatOutcome::Continue
    }

    fn backgrounding_snapshot(&self) -> lingxi_core::host::BackgroundingSnapshot {
        let queued_commands = self
            .queued_compact
            .as_ref()
            .map(|args| {
                if args.is_empty() {
                    "/compact".to_string()
                } else {
                    format!("/compact {args}")
                }
            })
            .into_iter()
            .collect();
        let draft = self.bottom_pane.composer().text().to_string();
        if self.current_turn.is_none() {
            return lingxi_core::host::BackgroundingSnapshot::Idle {
                queued_commands,
                draft,
                boundary_id: self.background_boundary_id,
            };
        }
        let in_flight_kinds: Vec<String> = self
            .active_tool_kinds
            .iter()
            .map(|(_, kind)| kind.clone())
            .collect();
        let restartable_count = in_flight_kinds
            .iter()
            .filter(|kind| is_agent_tool(kind))
            .count();
        if in_flight_kinds.is_empty() {
            lingxi_core::host::BackgroundingSnapshot::Streaming {
                queued_commands,
                draft,
                in_flight_kinds,
                partial_text: self.partial_assistant_text.clone(),
                boundary_id: self.background_boundary_id,
                restartable_count,
            }
        } else {
            lingxi_core::host::BackgroundingSnapshot::BetweenTools {
                queued_commands,
                draft,
                in_flight_kinds,
                partial_text: self.partial_assistant_text.clone(),
                boundary_id: self.background_boundary_id,
                restartable_count,
            }
        }
    }

    /// Restore the composer and queued command state captured in a durable
    /// background handoff. The current producer only queues `/compact`; keep
    /// the serialized vector so future queue kinds remain forward-compatible.
    pub fn restore_background_handoff(
        &mut self,
        snapshot: &lingxi_core::host::BackgroundingSnapshot,
    ) {
        self.bottom_pane.restore_composer_text(snapshot.draft());
        let queued = snapshot.queued_commands().to_vec();
        if self.queued_compact.is_none() {
            self.queued_compact = queued.iter().find_map(|command| {
                let command = command.trim();
                command
                    .strip_prefix("/compact")
                    .filter(|suffix| suffix.is_empty() || suffix.starts_with(char::is_whitespace))
                    .map(|suffix| suffix.trim().to_string())
            });
        }
        self.bottom_pane.set_queued_messages(queued);
    }

    fn perform_backgrounding(
        &mut self,
        snapshot: lingxi_core::host::BackgroundingSnapshot,
        abort_foreground: bool,
    ) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            self.pending_backgrounding = None;
            return self.show_system_text(
                "Cannot open agents — session persistence is disabled, so this conversation cannot be backgrounded.",
                true,
            );
        };
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                self.pending_backgrounding = None;
                return self.show_system_text(
                    &format!("Could not background conversation: {error}"),
                    true,
                );
            }
        };
        match runtime.block_on(handle.background_conversation(snapshot)) {
            Ok(display) => {
                // Do not destroy foreground work until the durable snapshot and
                // daemon dispatch have both succeeded.
                if abort_foreground {
                    if let Some(token) = self.current_turn.as_ref() {
                        token.cancel();
                    }
                }
                self.pending_backgrounding = None;
                let display = display
                    .string_at("")
                    .expect("background status is a root JSON string");
                self.show_system_text(display, false);
                self.open_agents_view()
            }
            Err(error) => {
                self.pending_backgrounding = None;
                self.show_system_text(&format!("Could not background conversation: {error}"), true)
            }
        }
    }

    /// Handle the confirmed ← gesture for a foreground session.
    fn request_open_agents(&mut self) -> ChatOutcome {
        let snapshot = self.backgrounding_snapshot();
        let elapsed_ms = self.pending_backgrounding.as_ref().map_or(0, |pending| {
            u64::try_from(pending.requested_at.elapsed().as_millis()).unwrap_or(u64::MAX)
        });
        match lingxi_core::host::classify_backgrounding(&snapshot, elapsed_ms) {
            lingxi_core::host::BackgroundingDecision::IdleFork => {
                self.perform_backgrounding(snapshot, false)
            }
            lingxi_core::host::BackgroundingDecision::DeferThenFork { .. } => {
                if self.pending_backgrounding.is_some() {
                    // A confirmed second ← is the oracle's “skip ahead” path.
                    match lingxi_core::host::classify_backgrounding(
                        &snapshot,
                        lingxi_core::host::backgrounding::DEFAULT_BACKGROUND_DEFER_MS,
                    ) {
                        lingxi_core::host::BackgroundingDecision::AbortThenFork => {
                            self.perform_backgrounding(snapshot, true)
                        }
                        lingxi_core::host::BackgroundingDecision::Refuse { reason } => {
                            self.pending_backgrounding = None;
                            self.show_system_text(reason, true)
                        }
                        _ => ChatOutcome::Continue,
                    }
                } else {
                    self.pending_backgrounding = Some(PendingBackgrounding {
                        requested_at: Instant::now(),
                    });
                    self.show_system_text("Backgrounding after the current tool finishes…", false)
                }
            }
            lingxi_core::host::BackgroundingDecision::AbortThenFork => {
                self.perform_backgrounding(snapshot, true)
            }
            lingxi_core::host::BackgroundingDecision::Refuse { reason } => {
                self.pending_backgrounding = None;
                self.show_system_text(reason, true)
            }
        }
    }

    /// Advance a deferred handoff from the app's regular redraw tick.
    pub(crate) fn pump_backgrounding(&mut self) {
        let Some(pending) = self.pending_backgrounding.as_ref() else {
            return;
        };
        let elapsed_ms =
            u64::try_from(pending.requested_at.elapsed().as_millis()).unwrap_or(u64::MAX);
        let snapshot = self.backgrounding_snapshot();
        match lingxi_core::host::classify_backgrounding(&snapshot, elapsed_ms) {
            lingxi_core::host::BackgroundingDecision::IdleFork => {
                let _ = self.perform_backgrounding(snapshot, false);
            }
            lingxi_core::host::BackgroundingDecision::AbortThenFork => {
                let _ = self.perform_backgrounding(snapshot, true);
            }
            lingxi_core::host::BackgroundingDecision::Refuse { reason } => {
                self.pending_backgrounding = None;
                let _ = self.show_system_text(reason, true);
            }
            lingxi_core::host::BackgroundingDecision::DeferThenFork { .. } => {}
        }
    }

    /// Apply the `leftArrowOpensAgents` gate to the composer's ←-on-empty
    /// gesture (the composition root ANDs in agent-view enablement).
    pub fn set_left_arrow_opens_agents(&mut self, enabled: bool) {
        self.bottom_pane.set_left_arrow_opens_agents(enabled);
    }

    /// `/workflows`: seed the interactive "Dynamic workflows" picker with all
    /// `local_workflow` runs (running AND completed), reading the richer
    /// [`lingxi_core::host::task_registry::TaskRegistryHandle::list_workflows`] projection
    /// and enriching each row with the agent-count + phase/agent tree parsed
    /// from its output spool. Subsequent lifecycle changes arrive through
    /// pushed `MultiAgentEvent`s. Opens the dialog even when empty (its own
    /// "No dynamic workflows in this session." state), matching the oracle.
    pub(crate) fn cmd_workflows(&mut self, _args: &str) -> ChatOutcome {
        let Some(registry) = self.task_registry.clone() else {
            return self
                .show_system_text("/workflows is unavailable (no engine handle wired)", true);
        };
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(err) => return self.show_system_text(&format!("/workflows failed: {err}"), true),
        };
        let records = runtime
            .block_on(registry.list_workflows())
            .unwrap_or_default();
        let ultracode_enabled = self
            .orchestrator
            .as_ref()
            .is_some_and(|handle| runtime.block_on(handle.ultracode_enabled()));
        let model_supported = self.orchestrator.as_ref().is_some_and(|handle| {
            match runtime.block_on(handle.effort_command_snapshot()) {
                Ok(Some(snapshot)) => snapshot.capabilities.xhigh,
                Ok(None) => runtime
                    .block_on(handle.conversation_controls())
                    .is_some_and(|controls| {
                        controls.reasoning_spec.available.iter().any(|selection| {
                            matches!(
                                selection,
                                lingxi_core::host::ReasoningSelection::Level { id }
                                    if id == "xhigh"
                            )
                        })
                    }),
                Err(_) => false,
            }
        });
        let workflows_enabled = self
            .orchestrator
            .as_ref()
            .is_some_and(|handle| runtime.block_on(handle.dynamic_workflows_enabled()));
        let warning_config = crate::bottom_pane::workflows_view::WorkflowWarningConfig {
            ultracode_active: UltracodeGate {
                enabled: ultracode_enabled,
                model_supported,
                workflows_enabled,
            }
            .active(),
            guideline_agent_cap: self
                .workflow_size_guideline_state()
                .ok()
                .and_then(|state| {
                    (!state.is_default)
                        .then(|| WorkflowSizeGuideline::from_wire(state.value).agent_cap())
                })
                .flatten(),
            ..Default::default()
        };
        let mut rows: Vec<tui_core::multiagent::WorkflowRow> = records
            .into_iter()
            .map(|rec| {
                let task_id = rec.task_id.clone();
                let mut row = tui_core::multiagent::workflow_row_from_record(rec);
                // Enrich with agent-count + phase/agent tree from the run spool.
                if let Ok(chunk) = runtime.block_on(registry.output(&task_id, None)) {
                    let (agents, phases) =
                        tui_core::multiagent::parse_workflow_spool(&chunk.content);
                    row.agent_count = row.agent_count.max(agents);
                    row.phases = phases;
                }
                row
            })
            .collect();
        // Newest-first — the backing registry (a HashMap) has no inherent order.
        tui_core::multiagent::sort_workflows_newest_first(&mut rows);
        self.bottom_pane.show_workflows(rows, warning_config);
        ChatOutcome::Continue
    }

    /// `/plugin` (aliases `/plugins`, `/marketplace`): open the interactive
    /// plugin manager, seeded from the shared snapshot (installed plugins +
    /// enabled state, preloaded at startup and refreshed by the async
    /// `on_plugin_action` effect). Empty manager when no slot is wired.
    pub(crate) fn cmd_plugin(&mut self, _args: &str) -> ChatOutcome {
        let snapshot = self
            .plugin_snapshot
            .as_ref()
            .map(|m| m.lock().unwrap().clone())
            .unwrap_or_default();
        self.bottom_pane.show_plugins(snapshot);
        ChatOutcome::Continue
    }

    /// `/reload-plugins`: apply pending plugin enable/disable changes to the LIVE
    /// session. The engine retains the `PluginManager` past boot (the
    /// `on_reload_plugins` effect), so this hands off to the CLI closure, which
    /// re-reads the on-disk enabled set and reconciles it into the running
    /// registries off-loop — commands/hooks/agents/MCP/LSP swap without a restart
    /// — reporting the component tallies via `TurnEvent::SystemNotice`. Mirrors
    /// claude-code's `refreshActivePlugins` (Layer-3 refresh).
    pub(crate) fn cmd_reload_plugins(&mut self, _args: &str) -> ChatOutcome {
        ChatOutcome::ReloadPlugins
    }

    /// `/connect [provider]`: with no argument, open the grouped provider
    /// picker seeded from the real catalog maps ([`Self::set_connect_data`]).
    /// With a `provider` argument, skip the picker and route directly into
    /// that provider's method-choice screen (multi-method) or its single
    /// flow — the key-entry view for `api_key`, or a
    /// [`ChatOutcome::ConnectAction`] effect for Copilot/OAuth providers.
    pub(crate) fn cmd_connect(&mut self, args: &str) -> ChatOutcome {
        let provider = args.trim();
        if provider.is_empty() {
            self.bottom_pane.show_connect_picker(
                self.connect_auth_methods.clone(),
                self.connect_availability.clone(),
            );
        } else {
            // /connect <provider>: route directly (skip picker) if known,
            // else open the picker.
            let tag = self.connect_auth_methods.get(provider).cloned();
            let methods = crate::connect::picker::provider_methods(provider, tag.as_deref());
            let label = crate::connect::picker::provider_label(provider);
            if methods.len() > 1 {
                self.bottom_pane.show_view(Box::new(
                    crate::bottom_pane::connect_method_view::ConnectMethodView::new(
                        provider.to_string(),
                        label,
                        methods,
                    ),
                ));
            } else {
                match methods.first().copied() {
                    Some(crate::connect::picker::ConnectMethod::ApiKey) | None => {
                        self.bottom_pane.show_view(Box::new(
                            crate::bottom_pane::connect_key_view::ConnectKeyView::new(provider),
                        ));
                    }
                    Some(crate::connect::picker::ConnectMethod::CopilotDevice) => {
                        return ChatOutcome::ConnectAction(ConnectAction::Copilot {
                            provider_id: provider.to_string(),
                        });
                    }
                    Some(_) => {
                        return ChatOutcome::ConnectAction(ConnectAction::OAuth {
                            provider_id: provider.to_string(),
                        });
                    }
                }
            }
        }
        ChatOutcome::Continue
    }

    /// `/color [name]`: set/clear/list the session accent color (tints the
    /// composer's `›` prompt). Pure parse ([`crate::color::parse_color_command`]) +
    /// a byte-locked `system` echo; the accent itself is session-only.
    pub(crate) fn cmd_color(&mut self, args: &str) -> ChatOutcome {
        let (display, is_error) = match crate::color::parse_color_command(args) {
            crate::color::ColorCommand::List { display } => (display, false),
            crate::color::ColorCommand::Reset { display } => {
                self.bottom_pane.set_accent(None);
                (display, false)
            }
            crate::color::ColorCommand::Set { name, display } => {
                self.bottom_pane
                    .set_accent(Some(crate::color::accent_color(&name)));
                (display, false)
            }
            crate::color::ColorCommand::Invalid { display } => (display, true),
        };
        self.transcript.push_message(RenderedMessage::SystemText {
            body: display,
            timestamp: 0,
            is_error,
        });
        ChatOutcome::Continue
    }

    /// `/vim`: claude-code 2.1.205 replaced the toggle with a hidden
    /// moved-to-config redirect that renders `/vim moved → Editor mode in
    /// /config` and opens its Config dialog. LingXi's settings screen is still
    /// read-only, so until the /config editor lands (R7) the redirect line
    /// renders AND the toggle still flips (with its state echo) so vim users
    /// aren't stranded; the dialog-open lands with the editor.
    pub(crate) fn cmd_vim(&mut self, _args: &str) -> ChatOutcome {
        self.transcript.push_message(RenderedMessage::SystemText {
            body: "/vim moved \u{2192} Editor mode in /config".to_string(),
            timestamp: 0,
            is_error: false,
        });
        let now_on = self.bottom_pane.toggle_vim();
        self.transcript.push_message(RenderedMessage::SystemText {
            body: format!("Vim mode {}.", if now_on { "enabled" } else { "disabled" }),
            timestamp: 0,
            is_error: false,
        });
        ChatOutcome::Continue
    }

    /// `/clear`: drop the transcript (committed + active + commit cursor).
    /// The rate-limit dedupe slot resets with the scrollback: a suppressed
    /// identical notice would otherwise never reappear in the now-empty
    /// transcript. (`has_shown_overage_notification` deliberately NOT reset:
    /// the TS flag is component state, surviving transcript clears.)
    pub(crate) fn cmd_clear(&mut self, args: &str) -> ChatOutcome {
        if self.session_clear_pending {
            return ChatOutcome::Continue;
        }
        self.cancel_active_turn();
        self.accepts_turn_events = false;
        self.session_clear_pending = true;
        ChatOutcome::ClearSession((!args.trim().is_empty()).then(|| args.trim().to_string()))
    }

    /// Shared `/clear` effect (slash path and [`CommandAction::ClearTranscript`]
    /// view path): drop the transcript and the rate-limit dedupe slot together.
    fn clear_transcript(&mut self) {
        self.transcript.clear();
        self.last_rate_limit_text = None;
        self.usage_route = None;
        self.bottom_pane.invalidate_session_usage();
        // (review M1) Reset per-turn side-tables so `/clear` starts clean.
        self.tool_inputs.clear();
        self.current_todo = None;
        self.foreground_agents.clear();
        self.background_agents.clear();
        self.bottom_pane.set_planned_tasks(Vec::new());
        self.bottom_pane.clear_mod_ui();
        self.bottom_pane.set_running_agents(Vec::new());
        // The queued-image cells just vanished from the screen; keeping the
        // paths would silently attach them to a later unrelated message.
        self.pending_images.clear();
        self.pending_prompt_restores.clear();
        self.recovered_prompts.clear();
        self.bottom_pane.set_attached_image_labels(Vec::new());
        // (parity 2.1.212) `/clear` resets the session cost counter — claude-code's
        // clearConversation calls resetCostState. Drop the cached status-row cost
        // string so a freshly-cleared session shows no accumulated cost (matching
        // the boot state, `cost: None`) instead of the prior conversation's running
        // total; the next turn's `CostUpdated` repopulates it from the now-reset
        // backend tracker.
        self.cost = None;
        self.bottom_pane.set_context_pressure(None);
        self.with_status_line(|s| {
            s.data.cost = String::new();
            s.data.context_pct = 0.0;
            s.data.used_tokens = 0;
            s.data.total_input_tokens = 0;
            s.data.total_output_tokens = 0;
            s.data.total_api_duration_ms = 0;
            s.data.total_lines_added = 0;
            s.data.total_lines_removed = 0;
            s.data.current_usage = None;
            s.dirty = true;
        });
        self.focus_projection = crate::bottom_pane::view::FocusProjection::default();
    }

    /// `/image <path>`: record an image message for `path` so a graphics
    /// terminal shows the real pixels.
    pub(crate) fn cmd_image(&mut self, args: &str) -> ChatOutcome {
        self.push_image(args)
    }

    // ===== `command_core` bridge (batch: static-template + read-only handlers)
    //
    // A family of registry commands whose logic already lives in
    // `command_core` as `BuiltinCommandHandler`s. Rather than re-implement each
    // one against the TUI's launch-time snapshot, the TUI constructs the core
    // handler and runs it through the shared bridge below. Only handlers whose
    // `CommandResult` is `InjectMessage` (queue a prompt turn) or `Done`
    // (render read-only text) — and which construct from bare state — are wired
    // here; anything needing a live `OrchestratorHandle`/`AuthHandle` stays out.

    /// Bridge a `command_core` slash handler into the TUI: invoke the async
    /// handler and map its `CommandResult` to a `ChatOutcome`.
    ///
    /// Prompt-type handlers that embed `` !`git …` `` placeholders (`/commit`,
    /// `/commit-push-pr`, `/security-review`) have those commands expanded here
    /// (#3) through [`Self::shell_expansion`] — the real host runner +
    /// policy-backed gate, 1:1 with the dispatcher and claude-code's
    /// `getPromptForCommand`. The expansion runs on the same throwaway
    /// `block_on` used for the handler, so the sync render loop is not blocked
    /// beyond that already-blocking call. When no provider is wired (tests) the
    /// RAW template is submitted verbatim and the model re-runs the git commands.
    ///
    fn run_core_command(
        &mut self,
        name: &str,
        args: &str,
        handler: &dyn command_api::model::BuiltinCommandHandler,
    ) -> ChatOutcome {
        use command_api::model::CommandResult;
        let parsed = command_api::parser::ParsedSlashCommand {
            name: name.to_string().into(),
            raw_args: args.to_string().into(),
            positional_args: args
                .split_whitespace()
                .map(|argument| argument.to_string().into())
                .collect(),
        };
        let parent_cancellation = self
            .pending_slash_dispatches
            .iter()
            .rev()
            .find(|dispatch| dispatch.is_pending())
            .map(|dispatch| &dispatch.cancellation)
            .or(self.current_turn.as_ref());
        let cancellation = parent_cancellation
            .map(CancellationToken::child_token)
            .unwrap_or_else(CancellationToken::new);
        // The TUI event loop is synchronous (off the async runtime, on a
        // `spawn_blocking` thread), so a throwaway current-thread runtime is
        // safe. Build it fallibly: a failed runtime must surface a recoverable
        // error, not unwind the render task and take down the whole session
        // (mirrors the graceful `.build().map_err(..)` in
        // `apps/cli/src/commands/plugin_marketplace.rs`).
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(err) => return self.show_system_text(&format!("/{name} failed: {err}"), true),
        };
        if cancellation.is_cancelled() {
            return ChatOutcome::Continue;
        }
        let result = runtime.block_on(handler.handle_with_cancel(&parsed, cancellation.clone()));
        if cancellation.is_cancelled() {
            return ChatOutcome::Continue;
        }
        match result {
            CommandResult::Failed { source } => {
                let message = source.message_projection();
                let message = message
                    .string_units("")
                    .expect("settings failure message is a root-string projection");
                let message = String::from_utf16_lossy(&message);
                self.show_system_text(&format!("/{name} failed: {message}"), true)
            }
            CommandResult::InjectMessage { content } => {
                // (#3) Expand embedded `!`git …`` / ` ```! ` bodies through the
                // real host runner + policy-backed gate BEFORE submitting, 1:1
                // with claude-code expanding the body inside `getPromptForCommand`
                // (each command injects its own `allowed_tools`; shell = None →
                // Bash for builtins). A permission-deny / run failure aborts the
                // WHOLE prompt: surface the error and do NOT submit (patterns are
                // never left in place). `None` provider (tests / no embedder) or a
                // body with no embedded pattern keeps the verbatim submit path.
                let has_embedded = content.string_units("").is_some_and(|units| {
                    ["```!", "!`"].iter().any(|pattern| {
                        let pattern = pattern.encode_utf16().collect::<Vec<_>>();
                        units.windows(pattern.len()).any(|window| window == pattern)
                    })
                });
                match self.shell_expansion.clone() {
                    Some(provider) if has_embedded && name != "goal" => {
                        let allowed: Vec<String> = handler
                            .allowed_tools()
                            .iter()
                            .map(|s| (*s).to_string())
                            .collect();
                        let shell_ctx = provider.build_for_call(
                            &allowed,
                            None,
                            None,
                            Some(cancellation.clone()),
                        );
                        let slash_command =
                            lingxi_core::types::utf16_json::Utf16JsonProjection::from(format!(
                                "/{name}"
                            ));
                        match runtime.block_on(command_api::execute_shell_commands_in_prompt(
                            &content,
                            &shell_ctx,
                            &slash_command,
                            None,
                            cancellation.clone(),
                        )) {
                            Ok(expanded) if !cancellation.is_cancelled() => {
                                self.submit_core_prompt(name, args, expanded, cancellation)
                            }
                            Ok(_) => ChatOutcome::Continue,
                            Err(_) if cancellation.is_cancelled() => ChatOutcome::Continue,
                            Err(error) => {
                                self.show_system_text(&format!("/{name} failed: {error}"), true)
                            }
                        }
                    }
                    _ => {
                        if cancellation.is_cancelled() {
                            ChatOutcome::Continue
                        } else {
                            self.submit_core_prompt(name, args, content, cancellation)
                        }
                    }
                }
            }
            CommandResult::Done {
                display: Some(text),
            } => self.show_system_text(text.string_at("").unwrap_or_default(), false),
            CommandResult::Done { display: None } => ChatOutcome::Continue,
            // The TUI bridge cannot route command effects; keep their optional
            // display visible rather than treating them as a prompt turn.
            CommandResult::EmitEffects { display, .. } => match display {
                Some(text) => self.show_system_text(text.string_at("").unwrap_or_default(), false),
                None => ChatOutcome::Continue,
            },
            CommandResult::RequestConfirmation { prompt, .. } => {
                self.show_system_text(&prompt, false)
            }
        }
    }

    /// Queue a prompt-type slash command's turn. The transcript shows only the
    /// compact `/name args` invocation the user typed, while the model receives
    /// the handler's expanded `content` — mirroring claude-code's
    /// displayed-metadata / hidden-`isMeta` split
    /// (`processSlashCommand.getMessagesForPromptSlashCommand`). Reusing
    /// [`Self::submit_prompt`] here would echo the entire template into the
    /// transcript as if the user had typed it.
    fn submit_core_prompt(
        &mut self,
        name: &str,
        args: &str,
        content: lingxi_core::types::utf16_json::Utf16JsonProjection,
        cancellation: CancellationToken,
    ) -> ChatOutcome {
        let invocation = if args.is_empty() {
            format!("/{name}")
        } else {
            format!("/{name} {args}")
        };
        let row_token = uuid::Uuid::new_v4().to_string();
        self.transcript.push_message(RenderedMessage::UserText {
            body: invocation.clone(),
            timestamp: 0,
        });
        self.transcript.track_latest_user_row(row_token.clone());
        self.sync_focus_projection();
        self.current_turn = Some(cancellation.clone());
        self.accepts_turn_events = true;
        let images = self.take_pending_images();
        let sequence = self.next_prompt_sequence;
        self.next_prompt_sequence = self.next_prompt_sequence.saturating_add(1);
        self.pending_prompt_restores.insert(
            row_token.clone(),
            RecoveredPrompt {
                text: invocation.into(),
                images: images.clone(),
                owns_unstarted_turn: true,
                sequence,
            },
        );
        ChatOutcome::Submit(content, row_token, images, cancellation)
    }

    /// Render read-only command output into the transcript as a `system`
    /// message (the same path `/export` uses). `is_error` renders it in the
    /// error color.
    fn show_system_text(&mut self, text: &str, is_error: bool) -> ChatOutcome {
        self.finalize_collapse_group();
        self.transcript.push_message(RenderedMessage::SystemText {
            body: text.to_string(),
            timestamp: 0,
            is_error,
        });
        self.sync_focus_projection();
        ChatOutcome::Continue
    }

    /// `/brief`: toggle the live brief-only mode shared with the tool gate.
    pub(crate) fn cmd_brief(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command("brief", args, &command_api::builtins::BriefHandler::new())
    }

    /// `/powerup`: show the lesson list/detail view and persist completions.
    pub(crate) fn cmd_powerup(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "powerup",
            args,
            &command_api::builtins::PowerupHandler::new(),
        )
    }

    /// `/init`: inject the LINGXI.md initialization prompt as the next turn.
    pub(crate) fn cmd_init(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "init",
            args,
            &command_api::builtins::init::InitHandler::new(),
        )
    }

    /// `/commit-push-pr`: inject the commit-push-PR prompt.
    pub(crate) fn cmd_commit_push_pr(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "commit-push-pr",
            args,
            &command_api::builtins::commit_push_pr::CommitPushPrHandler::new(),
        )
    }

    /// `/security-review`: inject the security-review prompt.
    pub(crate) fn cmd_security_review(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "security-review",
            args,
            &command_api::builtins::security_review::SecurityReviewHandler::new(),
        )
    }

    /// `/statusline`: inject the statusline-setup agent prompt.
    pub(crate) fn cmd_statusline(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "statusline",
            args,
            &command_api::builtins::statusline::StatuslineHandler::new(),
        )
    }

    /// `/insights`: inject the session-analysis report prompt.
    pub(crate) fn cmd_insights(&mut self, args: &str) -> ChatOutcome {
        let Some(registry) = self.command_registry.clone() else {
            return self
                .show_system_text("/insights is unavailable (no command registry wired)", true);
        };
        let handler = match registry.try_read() {
            Ok(registry) => registry.get_handler(
                &lingxi_core::types::utf16_json::Utf16JsonProjection::from("insights"),
            ),
            Err(_) => None,
        };
        let Some(handler) = handler else {
            return self.show_system_text(
                "/insights is unavailable (configured report provider missing)",
                true,
            );
        };
        if !handler.is_enabled() {
            return self.show_system_text(
                "/insights is unavailable (workspace or local policy does not permit reports)",
                true,
            );
        }
        self.run_core_command("insights", args, handler.as_ref())
    }

    /// `/version`: show the running version string.
    pub(crate) fn cmd_version(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "version",
            args,
            &command_api::builtins::version::VersionHandler::with_build_info(
                command_api::builtins::BuildInfo::new(
                    env!("CARGO_PKG_VERSION"),
                    option_env!("LINGXI_GIT_SHA_SHORT").unwrap_or("unknown"),
                ),
            ),
        )
    }

    /// `/release-notes`: show the changelog pointer.
    pub(crate) fn cmd_release_notes(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "release-notes",
            args,
            &command_api::builtins::release_notes::ReleaseNotesHandler::new(),
        )
    }

    /// `/stickers`: show the sticker-order message.
    pub(crate) fn cmd_stickers(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "stickers",
            args,
            &command_api::builtins::stickers::StickersHandler::new(),
        )
    }

    /// `/autocompact`: show the (read-only) auto-compact window status.
    pub(crate) fn cmd_autocompact(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "autocompact",
            args,
            &command_api::builtins::autocompact::AutocompactHandler::new(),
        )
    }

    /// `/terminal-setup`: detect the active terminal and install the Shift+Enter
    /// (Apple Terminal: Option+Enter) newline keybinding by writing the
    /// terminal's own config, then echo the result. Native-CSI-u terminals
    /// (Ghostty/Kitty/iTerm2/WezTerm/Warp) get an informational "already
    /// supported" line; unsupported terminals get setup guidance. Synchronous
    /// host I/O (no async engine / socket), so — unlike `/compact` — it is safe
    /// to run inline on the render thread's blocking loop.
    pub(crate) fn cmd_terminal_setup(&mut self, _args: &str) -> ChatOutcome {
        let (message, is_error) = tui_core::terminal_setup::run();
        self.show_system_text(&message, is_error)
    }

    /// `/keybindings`: open or preview the keybindings configuration.
    pub(crate) fn cmd_keybindings(&mut self, args: &str) -> ChatOutcome {
        self.run_core_command(
            "keybindings",
            args,
            &command_api::builtins::keybindings::KeybindingsHandler::new(),
        )
    }

    /// `/skill-doctor`: report which loaded skills are unused and costing
    /// context from the live, merged command registry.
    pub(crate) fn cmd_skill_doctor(&mut self, args: &str) -> ChatOutcome {
        let Some(registry) = self.command_registry.clone() else {
            return self.show_system_text(
                "/skill-doctor is unavailable (no command registry wired)",
                true,
            );
        };
        let handler = match registry.try_read() {
            Ok(registry) => registry.get_handler(
                &lingxi_core::types::utf16_json::Utf16JsonProjection::from("skill-doctor"),
            ),
            Err(_) => None,
        };
        let Some(handler) = handler else {
            return self.show_system_text(
                "/skill-doctor is unavailable (configured handler missing)",
                true,
            );
        };
        self.run_core_command("skill-doctor", args, handler.as_ref())
    }

    // ===== OrchestratorHandle-backed commands. The read/inject ones route
    // through `run_core_command`'s throwaway-`block_on` bridge and never call
    // the model. Each is a graceful "unavailable" system line when no handle
    // is wired (`None`, every test widget). =====

    /// `/context`: show the current context-window usage (read-only).
    /// `/context`: open the interactive context-usage grid (claude-code 2.1.205
    /// "Visualize current context usage as a colored grid"). Reads the model +
    /// categorized context-window snapshot via the throwaway `block_on` bridge
    /// and renders it as a colored square grid.
    pub(crate) fn cmd_context(&mut self, args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/context is unavailable (no engine handle wired)", true);
        };
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(err) => return self.show_system_text(&format!("/context failed: {err}"), true),
        };
        if args.trim() == "manifest" {
            return match runtime.block_on(async {
                serde_json::to_string_pretty(&handle.context_manifest().await)
                    .map_err(|error| error.to_string())
            }) {
                Ok(manifest) => {
                    let lines = manifest
                        .lines()
                        .map(|line| ratatui::text::Line::from(line.to_owned()))
                        .collect();
                    self.bottom_pane.show_view(Box::new(ScreenView::new(
                        "Context manifest",
                        lines,
                        "esc to close · ↑/↓ scroll",
                    )));
                    ChatOutcome::Continue
                }
                Err(error) => self.show_system_text(&format!("/context failed: {error}"), true),
            };
        }
        if !args.trim().is_empty() {
            return self.show_system_text("Usage: /context [manifest]", true);
        }
        let (model, usage) = runtime.block_on(async {
            let snap = handle.get_status_snapshot().await;
            let usage = handle.context_usage_snapshot().await;
            (snap.model, usage)
        });
        let usage = match usage {
            Ok(usage) => usage,
            Err(lingxi_core::settings::SettingsError::SourceFailure { message, .. }) => {
                let mut units = "/context failed: ".encode_utf16().collect::<Vec<_>>();
                units.extend(message.string_units("").unwrap_or_default());
                let message = String::from_utf16_lossy(&units);
                return self.show_system_text(&message, true);
            }
            Err(error) => {
                return self.show_system_text(&format!("/context failed: {error}"), true);
            }
        };
        self.bottom_pane
            .show_view(Box::new(ScreenView::context(&model, &usage)));
        ChatOutcome::Continue
    }

    /// `/fork`: copy this conversation into a new background session (agent-view
    /// default, `ForkBackgroundHandler` / `vAd`). Bare `/fork` is valid — the
    /// prompt is optional.
    pub(crate) fn cmd_fork(&mut self, args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/fork is unavailable (no engine handle wired)", true);
        };
        self.run_core_command(
            "fork",
            args,
            &command_api::builtins::fork::ForkBackgroundHandler::new(handle),
        )
    }

    /// `/subtask`: send a subagent off with the full conversation context; its
    /// result comes back in this session. cc2.1.238 `w$m` — registered upstream
    /// (and by `register_core_batch_8`) whenever agent view is on, i.e. by
    /// default. Bare `/subtask` reaches the handler's byte-exact
    /// "Usage: /subtask \<task\>" text.
    pub(crate) fn cmd_subtask(&mut self, args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/subtask is unavailable (no engine handle wired)", true);
        };
        self.run_core_command(
            "subtask",
            args,
            &command_api::builtins::subtask::SubtaskHandler::new(handle),
        )
    }

    /// `/branch [name]`: create a branch of the conversation at this point and
    /// switch into it. Bare `/branch` derives the branch name from the first
    /// prompt; a `[name]` argument sets the base title. The transcript copy +
    /// in-process re-mount happen in the CLI off the render thread — the widget
    /// only unwinds carrying the optional title (mirrors how `/resume` yields
    /// `SwitchSession` without touching the engine on the render thread).
    /// `/rewind` (alias `/checkpoint`): open the restore-point picker over the
    /// session's LIVE checkpoints (read via `OrchestratorHandle::rewind_rows`
    /// through the proven-safe throwaway-`block_on`, like `/tasks`). On confirm
    /// the picker yields [`ChatOutcome::Rewind`], which unwinds the app loop so
    /// the CLI rewinds the working tree and/or truncates the transcript, then
    /// re-mounts in-process. Graceful lines when no handle is wired or there are
    /// no checkpoints yet.
    pub(crate) fn cmd_rewind(&mut self, _args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/rewind is unavailable (no engine handle wired)", true);
        };
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(err) => return self.show_system_text(&format!("/rewind failed: {err}"), true),
        };
        let data = runtime.block_on(handle.rewind_rows());
        if data.is_empty() {
            return self.show_system_text(
                "No restore points yet — /rewind restores to a past turn once you've edited files this session.",
                false,
            );
        }
        let rows: Vec<crate::bottom_pane::RewindRow> = data
            .into_iter()
            .map(|d| crate::bottom_pane::RewindRow {
                message_uuid: d.message_uuid,
                preview: d.preview,
                timestamp_label: d.timestamp_label,
                has_code_changes: d.has_code_changes,
            })
            .collect();
        self.bottom_pane.show_rewind_picker(rows);
        ChatOutcome::Continue
    }

    pub(crate) fn cmd_branch(&mut self, args: &str) -> ChatOutcome {
        let title = args.trim();
        ChatOutcome::BranchSession {
            title: (!title.is_empty()).then(|| title.to_string()),
        }
    }

    /// `/recap`: one-line session recap via the live `generate_recap` isolated,
    /// tool-denied side query (never mutates the conversation history).
    pub(crate) fn cmd_recap(&mut self, args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/recap is unavailable (no engine handle wired)", true);
        };
        self.run_core_command(
            "recap",
            args,
            &command_api::builtins::recap::RecapHandler::new(handle),
        )
    }

    /// `/btw <question>`: ask a quick side question answered by an isolated,
    /// tool-denied, single-turn side query that shares the conversation context
    /// but NEVER enters the LLM history. Delivered through the SAME
    /// `run_core_command` bridge `/recap` uses (a throwaway `block_on` on the
    /// render-loop's blocking thread) against the history-inert
    /// `answer_side_question` seam; the trimmed answer renders in a dedicated
    /// side-question panel. A bare `/btw` reopens the most recent exchange (or
    /// shows usage before the first exchange); the command degrades gracefully
    /// when no engine handle is wired.
    pub(crate) fn cmd_btw(&mut self, args: &str) -> ChatOutcome {
        let question = args.trim();
        if question.is_empty() {
            if let Some((question, answer)) = self.last_btw_exchange.as_ref() {
                self.bottom_pane
                    .show_view(Box::new(ScreenView::side_question(question, answer)));
                return ChatOutcome::Continue;
            }
            return self.show_system_text("Usage: /btw <your question>", false);
        }
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/btw is unavailable (no engine handle wired)", true);
        };
        let parsed = command_api::parser::ParsedSlashCommand {
            name: "btw".into(),
            raw_args: args.to_string().into(),
            positional_args: args
                .split_whitespace()
                .map(|argument| argument.to_string().into())
                .collect(),
        };
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                return self.show_system_text(&format!("/btw failed: {error}"), true);
            }
        };
        let handler = command_api::builtins::side_question::SideQuestionHandler::new(handle);
        match runtime.block_on(command_api::model::BuiltinCommandHandler::handle(
            &handler, &parsed,
        )) {
            command_api::model::CommandResult::Done {
                display: Some(answer),
            } => {
                self.last_btw_exchange = Some((
                    question.to_string(),
                    answer.string_at("").unwrap_or_default().to_owned(),
                ));
                let (question, answer) = self
                    .last_btw_exchange
                    .as_ref()
                    .expect("exchange was stored above");
                self.bottom_pane
                    .show_view(Box::new(ScreenView::side_question(question, answer)));
                ChatOutcome::Continue
            }
            command_api::model::CommandResult::Done { display: None } => ChatOutcome::Continue,
            _ => self.show_system_text("/btw returned an unsupported result", true),
        }
    }

    /// `/rename [name]`: persist a user-set title for the current session.
    /// Returns [`ChatOutcome::RenameSession`] so the CLI appends
    /// the `custom-title` JSONL line off the render thread (state mutation goes
    /// off-loop) and echoes the confirmation via `TurnEvent::SystemNotice`,
    /// mirroring claude-code's `saveCustomTitle` + `onDone("Session renamed
    /// to: ...")`. A bare `/rename` carries an empty name so the CLI can run
    /// Claude's isolated `rename_generate_name` side query. Graceful
    /// "unavailable" no-op when no engine handle is wired.
    pub(crate) fn cmd_rename(&mut self, args: &str) -> ChatOutcome {
        if self.orchestrator.is_none() {
            return self.show_system_text("/rename is unavailable (no engine handle wired)", true);
        }
        let name = args.trim();
        ChatOutcome::RenameSession(name.to_string())
    }

    /// Open the selected usage screen. The session report owns its background reads.
    pub(crate) fn cmd_usage(&mut self, _args: &str) -> ChatOutcome {
        use crate::bottom_pane::screen_view::UsageTab;
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/usage is unavailable (no engine handle wired)", true);
        };
        let view = if matches!(self.invoked_slash.as_str(), "/cost" | "/stats") {
            let tab = if self.invoked_slash == "/stats" {
                UsageTab::Stats
            } else {
                UsageTab::Usage
            };
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(err) => return self.show_system_text(&format!("/usage failed: {err}"), true),
            };
            ScreenView::usage(&runtime.block_on(handle.snapshot_cost()), tab)
        } else {
            ScreenView::open_session_usage(
                handle,
                self.usage_accounts.clone(),
                self.usage_route.clone(),
                self.resume_rows.clone(),
                self.session.doctor.cli_version.clone(),
            )
        };
        self.bottom_pane.show_view(Box::new(view));
        ChatOutcome::Continue
    }

    /// `/effort`: show or set the model effort level. The handler updates the
    /// live request state and persists eligible levels for new sessions.
    /// `/fast [on|off]`: toggle fast mode (the priority `speed:"fast"` tier).
    /// `on`/`off` set the state; a bare `/fast` toggles it. The change is an
    /// off-loop effect ([`ChatOutcome::FastMode`] →
    /// `OrchestratorHandle::set_fast_mode`) so the multi-field flag flip never
    /// blocks the render thread; the applied state is reported via
    /// `TurnEvent::SystemNotice`. Env-gated: when `LINGXI_DISABLE_FAST_MODE`
    /// (or `CLAUDE_CODE_DISABLE_FAST_MODE`) is truthy, fast mode is unavailable
    /// (claude-code `isFastModeEnabled()`) and the command is a no-op line.
    /// Graceful "unavailable" when no engine handle is wired.
    pub(crate) fn cmd_fast(&mut self, args: &str) -> ChatOutcome {
        if self.orchestrator.is_none() {
            return self.show_system_text("/fast is unavailable (no engine handle wired)", true);
        }
        let disabled = std::env::var("LINGXI_DISABLE_FAST_MODE")
            .or_else(|_| std::env::var("CLAUDE_CODE_DISABLE_FAST_MODE"))
            .map(|v| !v.is_empty() && v != "0" && v != "false")
            .unwrap_or(false);
        if disabled {
            return self.show_system_text("Fast mode is not available", true);
        }
        match args.trim().to_ascii_lowercase().as_str() {
            "on" => ChatOutcome::FastMode(Some(true)),
            "off" => ChatOutcome::FastMode(Some(false)),
            "" => ChatOutcome::FastMode(None),
            other => self.show_system_text(
                &format!("Unknown /fast argument '{other}'. Usage: /fast [on|off]"),
                true,
            ),
        }
    }

    /// Enter planning, show the stored plan, or leave planning with /plan off.
    /// The host handles this operation off-loop.
    pub(crate) fn cmd_plan(&mut self, args: &str) -> ChatOutcome {
        if self.orchestrator.is_none() {
            return self.show_system_text("/plan is unavailable (no engine handle wired)", true);
        }
        ChatOutcome::PlanMode(args.trim().to_string())
    }

    pub(crate) fn cmd_effort(&mut self, args: &str) -> ChatOutcome {
        let Some(handle) = self.orchestrator.clone() else {
            return self.show_system_text("/effort is unavailable (no engine handle wired)", true);
        };
        self.run_core_command(
            "effort",
            args,
            &crate::effort_command::EffortHandler::new(handle),
        )
    }

    /// `/goal`: set, show, or clear a session-scoped stop-gating goal. Uses the
    /// ONE persistent [`command_api::builtins::goal::GoalHandler`] (built in
    /// [`Self::set_orchestrator`]) so status/clear see a goal set by a prior
    /// invocation — a fresh per-call handler would forget it (state lives in a
    /// handler-local `Arc<Mutex>`). The valid-condition arm returns
    /// `InjectMessage`, which the bridge submits as the next turn; status/clear
    /// return `Done` text.
    pub(crate) fn cmd_goal(&mut self, args: &str) -> ChatOutcome {
        let Some(handler) = self.goal_handler.clone() else {
            return self.show_system_text("/goal is unavailable (no engine handle wired)", true);
        };
        self.run_core_command("goal", args, &handler)
    }

    /// `/reload-skills`: pick up skills added or changed on disk this session,
    /// reloading them into the shared registry. Guards on the
    /// `command_registry` field (NOT the orchestrator). The live registry is
    /// re-snapshotted after reconciliation so added, changed, and removed skills
    /// are reflected by completion and dispatch immediately.
    pub(crate) fn cmd_reload_skills(&mut self, args: &str) -> ChatOutcome {
        let Some(registry) = self.command_registry.clone() else {
            return self.show_system_text(
                "/reload-skills is unavailable (no command registry wired)",
                true,
            );
        };
        let handler = match registry.try_read() {
            Ok(registry) => registry.get_handler(
                &lingxi_core::types::utf16_json::Utf16JsonProjection::from("reload-skills"),
            ),
            Err(_) => None,
        };
        let Some(handler) = handler else {
            return self.show_system_text(
                "/reload-skills is unavailable (configured handler missing)",
                true,
            );
        };
        let outcome = self.run_core_command("reload-skills", args, handler.as_ref());
        // The reload mutated the live registry in place; re-snapshot so a skill
        // added/changed/removed on disk this session is reflected in the
        // completion popup (and dispatch routing) immediately.
        if let Some(reg) = self.command_registry.clone() {
            if let Ok(guard) = reg.try_read() {
                self.bottom_pane
                    .set_registry_commands(registry_slash_rows(&guard));
            }
        }
        if matches!(outcome, ChatOutcome::Continue) {
            ChatOutcome::RefreshCommandCatalog
        } else {
            outcome
        }
    }

    /// `/stop`: stop the session. Shows "Session stopped." then returns
    /// [`ChatOutcome::Quit`] — the app loop exits ONLY on `Quit` and never
    /// polls `current_should_exit`, so the plain `Done -> Continue` bridge
    /// would print the text but keep running. The handler's `request_exit()`
    /// does websocket-close I/O, so it is NOT run here (that would `block_on` a
    /// network future on the render thread's throwaway runtime — a
    /// cross-reactor hazard); the CLI fires `request_exit()` on the LIVE handle
    /// in its teardown after `run_app` returns. Behaves identically whether or
    /// not a handle is wired (the quit is handle-independent).
    pub(crate) fn cmd_stop(&mut self, _args: &str) -> ChatOutcome {
        let outcome = self.request_quit();
        if matches!(outcome, ChatOutcome::Quit) {
            self.show_system_text("Session stopped.", false);
        }
        outcome
    }

    fn request_quit(&mut self) -> ChatOutcome {
        let items = self
            .task_registry
            .as_ref()
            .and_then(|registry| {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .ok()?;
                runtime
                    .block_on(
                        registry.list(lingxi_core::host::task_registry::TaskListFilter::default()),
                    )
                    .ok()
            })
            .unwrap_or_default()
            .into_iter()
            .filter(|task| {
                matches!(
                    task.status.as_str(),
                    "running" | "pending" | "paused" | "queued"
                ) || task.is_parked
            })
            .map(|task| {
                task.description
                    .string_at("")
                    .unwrap_or_default()
                    .to_owned()
            })
            .collect::<Vec<_>>();
        if items.is_empty() {
            return ChatOutcome::Quit;
        }
        let can_background = self.orchestrator.as_ref().is_some_and(|handle| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()
                .is_some_and(|runtime| {
                    runtime.block_on(handle.can_background_conversation_on_exit())
                })
        });
        self.bottom_pane.show_view(Box::new(
            crate::bottom_pane::exit_background_view::ExitBackgroundView::new(
                items,
                can_background,
            ),
        ));
        ChatOutcome::Continue
    }

    /// `/sandbox [exclude "<pattern>"]`: toggle sandbox mode for bash commands.
    /// Bare `/sandbox` flips the live shared toggle (read by the bash tool via
    /// `effective_sandbox_runtime`) and echoes the new status, then persists
    /// via `SandboxAction::SetEnabled`. `exclude` routes an off-loop settings
    /// write. Reactor-free: the `AtomicBool` store is a non-blocking, local
    /// write, so the live flip is safe on the render thread; the bash tool reads
    /// it on its NEXT command.
    pub(crate) fn cmd_sandbox(&mut self, args: &str) -> ChatOutcome {
        let flags = crate::command::sandbox_desc_flags();
        if flags.managed {
            return self.show_system_text("Sandbox settings are managed by policy", true);
        }
        if !flags.deps_ok {
            return self.show_system_text("Sandbox is unavailable on this host", true);
        }
        let args = args.trim();
        // `/sandbox exclude "<pattern>"`
        if let Some(rest) = args
            .strip_prefix("exclude")
            .filter(|s| s.is_empty() || s.starts_with(char::is_whitespace))
        {
            let rest = rest.trim();
            let clean = ['"', '\'']
                .into_iter()
                .find_map(|q| rest.strip_prefix(q)?.strip_suffix(q))
                .unwrap_or(rest);
            if clean.trim().is_empty() {
                return self.show_system_text(
                    "Error: Please provide a command pattern to exclude (e.g., /sandbox exclude \"npm run test:*\")",
                    true,
                );
            }
            return ChatOutcome::SandboxAction(SandboxAction::Exclude(clean.to_owned()));
        }
        // Unknown non-empty subcommand.
        if !args.is_empty() {
            return self.show_system_text(
                &format!("Error: Unknown subcommand \"{args}\". Available subcommand: exclude"),
                true,
            );
        }
        // Bare `/sandbox`: flip the live toggle.
        let Some(toggle) = self.sandbox_toggle.clone() else {
            return self.show_system_text(
                "/sandbox is unavailable (sandboxing is not supported on this platform)",
                true,
            );
        };
        use std::sync::atomic::Ordering;
        let now = !toggle.load(Ordering::Relaxed);
        toggle.store(now, Ordering::Relaxed);
        self.show_system_text(
            if now {
                "sandbox enabled"
            } else {
                "sandbox disabled"
            },
            false,
        );
        ChatOutcome::SandboxAction(SandboxAction::SetEnabled(now))
    }

    /// `/compact`: run a forced compaction pass. Returns
    /// [`ChatOutcome::Compact`] so the CLI drives
    /// [`lingxi_core::host::OrchestratorHandle::force_compact`] — a real multi-second LLM
    /// round-trip — on the LIVE runtime handle, reporting the summary via
    /// `TurnEvent::SystemNotice`. It must NOT go through `run_core_command`'s
    /// throwaway `block_on`: that would freeze the render/input thread for the
    /// whole call, drive the sockets on the wrong reactor, and race the turn
    /// loop's whole-history swap. Graceful "unavailable" no-op when unwired.
    pub(crate) fn cmd_compact(&mut self, args: &str) -> ChatOutcome {
        if self.orchestrator.is_none() {
            return self.show_system_text("/compact is unavailable (no engine handle wired)", true);
        }
        if self.current_compaction.is_some() {
            return self.show_system_text("Compaction already in progress", true);
        }
        if self.current_turn.is_some()
            || self
                .pending_slash_dispatches
                .iter()
                .any(PendingSlashDispatch::is_pending)
        {
            self.bottom_pane.set_command_alert(
                "Compact is disabled while a chat is in progress".into(),
                5_000,
            );
            return ChatOutcome::Continue;
        }
        let token = CancellationToken::new();
        self.current_compaction = Some(token.clone());
        ChatOutcome::Compact(args.to_string(), token)
    }

    /// Promote a queued mid-turn `/compact` into the normal single-flight
    /// compact state. Called only at a turn boundary.
    fn promote_queued_compact(&mut self) {
        if self.current_compaction.is_some() || self.ready_compact.is_some() {
            return;
        }
        let Some(args) = self.queued_compact.take() else {
            return;
        };
        let token = CancellationToken::new();
        self.current_compaction = Some(token.clone());
        self.ready_compact = Some((args, token));
        self.bottom_pane.set_queued_messages(Vec::new());
    }

    /// Take the compact callback payload promoted by the most recent
    /// `TurnEnded`. Taking makes the replay exactly-once even if several UI
    /// ticks run before `CompactStarted` arrives.
    pub(crate) fn take_ready_compact(&mut self) -> Option<(String, CancellationToken)> {
        self.ready_compact.take()
    }

    /// The active streaming cell's rendered lines at `width` (empty when
    /// idle) — [`Transcript::visible_live_tail`] under the widget's theme.
    fn live_tail(&self, width: u16) -> Vec<ratatui::text::Line<'static>> {
        self.transcript.visible_live_tail(width, &self.theme)
    }

    /// How many rows the live tail wants at `width` (zero when idle).
    fn live_tail_height(&self, width: u16) -> u16 {
        line_count(&self.live_tail(width))
    }

    fn sync_focus_projection(&mut self) {
        if !self.brief_transcript {
            return;
        }
        #[cfg(test)]
        {
            self.focus_projection_full_scans += 1;
        }
        self.focus_projection = self.compute_focus_projection();
        self.focus_active_assistant_lines = self.active_assistant_focus_lines();
    }

    fn apply_focus_refresh(&mut self, refresh: FocusRefreshKind) {
        match refresh {
            FocusRefreshKind::None => {}
            FocusRefreshKind::AgentsOnly => {
                if self.brief_transcript {
                    self.focus_projection.running_agents =
                        self.bottom_pane.running_agents().to_vec();
                }
            }
            FocusRefreshKind::AppendText(delta) => self.append_focus_text_delta(&delta),
            FocusRefreshKind::ResetAssistantTail => {
                self.focus_active_assistant_lines = 0;
            }
            FocusRefreshKind::Full => self.sync_focus_projection(),
        }
    }

    fn active_assistant_focus_tail_lines(&self) -> Vec<String> {
        use crate::history_cell::message::AssistantTextCell;

        self.transcript
            .active_cell()
            .filter(|cell| cell.as_any().is::<AssistantTextCell>())
            .map(|cell| {
                cell.raw_lines()
                    .into_iter()
                    .map(|line| {
                        line.spans
                            .iter()
                            .map(|span| span.content.as_ref())
                            .collect::<String>()
                    })
                    .filter(|line| !line.trim().is_empty())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn active_assistant_focus_lines(&self) -> usize {
        self.active_assistant_focus_tail_lines().len()
    }

    fn append_focus_text_delta(&mut self, delta: &str) {
        if !self.brief_transcript || delta.is_empty() {
            return;
        }

        use crate::history_cell::message::{ASSISTANT_MARKER, CONT_INDENT};

        #[cfg(test)]
        {
            self.focus_projection_delta_bytes = self
                .focus_projection_delta_bytes
                .saturating_add(delta.len());
        }

        let active_tail_is_valid = self.focus_active_assistant_lines > 0
            && self.focus_projection.lines.len() >= self.focus_active_assistant_lines;
        let mut segments = delta.split('\n');
        let first = segments.next().unwrap_or_default();
        if active_tail_is_valid {
            if let Some(line) = self.focus_projection.lines.last_mut() {
                #[cfg(test)]
                let prior_capacity = line.capacity();
                line.push_str(first);
                #[cfg(test)]
                if line.capacity() != prior_capacity {
                    self.focus_projection_delta_growths =
                        self.focus_projection_delta_growths.saturating_add(1);
                }
            }
        } else {
            let mut line = String::with_capacity(ASSISTANT_MARKER.len() + first.len());
            line.push_str(ASSISTANT_MARKER);
            line.push_str(first);
            #[cfg(test)]
            if line.capacity() > 0 {
                self.focus_projection_delta_growths =
                    self.focus_projection_delta_growths.saturating_add(1);
            }
            self.focus_projection.lines.push(line);
            self.focus_active_assistant_lines = 1;
        }

        for segment in segments {
            let mut line = String::with_capacity(CONT_INDENT.len() + segment.len());
            line.push_str(CONT_INDENT);
            line.push_str(segment);
            #[cfg(test)]
            if line.capacity() > 0 {
                self.focus_projection_delta_growths =
                    self.focus_projection_delta_growths.saturating_add(1);
            }
            self.focus_projection.lines.push(line);
            self.focus_active_assistant_lines = self.focus_active_assistant_lines.saturating_add(1);
        }
    }

    fn refresh_agents_view(&mut self) -> bool {
        if !self
            .bottom_pane
            .view_stack()
            .contains::<crate::bottom_pane::agents_view::AgentsView>()
        {
            return false;
        }
        let now = Instant::now();
        let should_refresh = self.agents_snapshot_last_refresh.is_none_or(|last| {
            now.saturating_duration_since(last) >= AGENTS_SNAPSHOT_REFRESH_INTERVAL
        });
        if !should_refresh {
            return false;
        }
        let snapshot = self.agents_snapshot();
        self.agents_snapshot_last_refresh = Some(now);
        if snapshot == self.agents_snapshot_cache {
            return false;
        }
        self.agents_snapshot_cache = snapshot.clone();
        self.bottom_pane.refresh_agents(snapshot);
        true
    }

    fn agents_snapshot(&self) -> crate::bottom_pane::view::AgentsSnapshot {
        self.agents_snapshot_provider
            .as_ref()
            .map(|provider| provider())
            .unwrap_or_default()
    }

    pub(crate) fn live_agents_snapshot() -> crate::bottom_pane::view::AgentsSnapshot {
        let self_session_id = lingxi_core::host::live_sessions::process_session_id();
        let mut rows = lingxi_core::host::live_sessions::process_live_dir()
            .list_live()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|record| {
                let session_id = record.session_id.clone().unwrap_or_default();
                if self_session_id
                    .as_deref()
                    .is_some_and(|self_id| self_id == session_id)
                {
                    return None;
                }
                let kind = match record.kind.as_deref() {
                    Some("bg") => "background",
                    Some("interactive") | None => "interactive",
                    Some(_) => return None,
                };
                let status = record.status.as_deref().map(|status| match status {
                    "idle" => "idle",
                    "waiting" => "waiting",
                    _ => "busy",
                });
                let state = if status == Some("waiting") {
                    "blocked"
                } else {
                    "working"
                };
                Some(crate::bottom_pane::view::AgentsPaneRow {
                    session_id,
                    name: record.display_name().to_string(),
                    state: state.to_string(),
                    kind: kind.to_string(),
                    cwd: record.cwd.unwrap_or_default(),
                    status: status.map(str::to_string),
                    waiting_for: record.waiting_for,
                    detail: None,
                    model: None,
                    tokens: None,
                    tool_calls: None,
                    started_at_ms: record
                        .started_at
                        .and_then(|value| u64::try_from(value).ok()),
                })
            })
            .collect::<Vec<_>>();
        rows.sort_by_key(|row| row.started_at_ms.unwrap_or(0));
        crate::bottom_pane::view::AgentsSnapshot { rows }
    }

    #[cfg(test)]
    fn expire_agents_snapshot_refresh_for_test(&mut self) {
        self.agents_snapshot_last_refresh = Some(
            Instant::now()
                .checked_sub(AGENTS_SNAPSHOT_REFRESH_INTERVAL + Duration::from_millis(1))
                .unwrap_or_else(Instant::now),
        );
    }

    fn compute_focus_projection(&self) -> crate::bottom_pane::view::FocusProjection {
        use crate::history_cell::message::{
            AssistantTextCell, UserBashInputCell, UserCommandCell, UserPromptCell, UserTextCell,
        };
        use crate::history_cell::system::CompactBoundaryCell;
        use crate::history_cell::team::{AgentNotificationCell, UserTeammateCell};

        enum FocusCellKind {
            Visible,
            CompletedNotification,
            Hidden,
        }

        let plain_lines = |cell: &dyn crate::history_cell::HistoryCell| {
            cell.raw_lines()
                .into_iter()
                .map(|line| {
                    line.spans
                        .iter()
                        .map(|span| span.content.as_ref())
                        .collect::<String>()
                })
                .filter(|line| !line.trim().is_empty())
                .collect::<Vec<_>>()
        };
        let classify = |cell: &dyn crate::history_cell::HistoryCell, lines: &[String]| {
            if cell.as_any().is::<UserTextCell>()
                || cell.as_any().is::<UserPromptCell>()
                || cell.as_any().is::<UserCommandCell>()
                || cell.as_any().is::<UserBashInputCell>()
                || cell.as_any().is::<AssistantTextCell>()
                || cell.as_any().is::<CompactBoundaryCell>()
            {
                return FocusCellKind::Visible;
            }
            if cell.as_any().is::<AgentNotificationCell>() || cell.as_any().is::<UserTeammateCell>()
            {
                return if lines.first().is_some_and(|line| {
                    let lower = line.to_ascii_lowercase();
                    lower.contains("completed")
                        && !lower.contains("failed")
                        && !lower.contains("killed")
                }) {
                    FocusCellKind::CompletedNotification
                } else {
                    FocusCellKind::Visible
                };
            }
            FocusCellKind::Hidden
        };

        let mut lines = Vec::new();
        let mut completed_lines = Vec::new();
        let flush_completed = |lines: &mut Vec<String>, completed_lines: &mut Vec<String>| {
            match completed_lines.len() {
                0 => {}
                1..=3 => lines.append(completed_lines),
                count => {
                    lines.extend(completed_lines.drain(..2));
                    lines.push(format!("+{} more tasks completed", count - 2));
                    completed_lines.clear();
                }
            }
        };
        let mut visit = |cell: &dyn crate::history_cell::HistoryCell| {
            let cell_lines = plain_lines(cell);
            match classify(cell, &cell_lines) {
                FocusCellKind::Visible => {
                    flush_completed(&mut lines, &mut completed_lines);
                    lines.extend(cell_lines);
                }
                FocusCellKind::CompletedNotification => {
                    completed_lines.push(cell_lines.join(" "));
                }
                FocusCellKind::Hidden => {}
            }
        };
        for cell in self.transcript.committed_cells() {
            visit(cell.as_ref());
        }
        if let Some(active) = self.transcript.active_cell() {
            visit(active);
        }
        flush_completed(&mut lines, &mut completed_lines);
        crate::bottom_pane::view::FocusProjection {
            lines,
            running_agents: self.bottom_pane.running_agents().to_vec(),
        }
    }

    /// The custom-statusline command output as dim rows, read from the shared
    /// pump slot (empty when no statusline is configured or the command has not
    /// produced output yet). Rendered just above the bottom pane.
    fn status_line_lines(&self) -> Vec<ratatui::text::Line<'static>> {
        /// Cap on statusline rows so a pathological multi-line command cannot
        /// steal the whole pane and hide the composer (claude-code statuslines
        /// are single-line by convention; this is a defensive bound).
        const MAX_STATUS_LINE_ROWS: usize = 3;
        let Some(slot) = &self.status_line else {
            return Vec::new();
        };
        let Ok(shared) = slot.lock() else {
            return Vec::new();
        };
        let Some(text) = shared.text.as_deref() else {
            return Vec::new();
        };
        // `statusLine.padding` → left pad (claude-code `<Box paddingX>`); 0 default.
        let pad = " ".repeat(shared.config.as_ref().map_or(0, |c| c.padding));
        let dim = crate::style_adapter::to_ratatui(self.theme.dim);
        text.lines()
            .take(MAX_STATUS_LINE_ROWS)
            .map(|l| {
                ratatui::text::Line::from(ratatui::text::Span::styled(
                    format!("{pad}{l}"),
                    ratatui::style::Style::default().fg(dim),
                ))
            })
            .collect()
    }

    /// Row count the custom statusline wants (0 when none).
    fn status_line_height(&self) -> u16 {
        u16::try_from(self.status_line_lines().len()).unwrap_or(u16::MAX)
    }

    /// Split `area` into `(tail_area, pane_area)`: the pane keeps (at least)
    /// its desired height pinned at the bottom; the live tail takes the rows
    /// above, clipped to its own `tail_lines` count. Idle (empty tail) the
    /// pane keeps the WHOLE area, preserving the Phase 5 layout zones
    /// unchanged.
    fn split_area(&self, area: Rect, tail_lines: u16) -> (Rect, Rect) {
        let pane_desired = self.bottom_pane.desired_height(area.width);
        let tail_height = tail_lines.min(area.height.saturating_sub(pane_desired.min(area.height)));
        let tail_area = Rect::new(area.x, area.y, area.width, tail_height);
        let pane_area = Rect::new(
            area.x,
            area.y + tail_height,
            area.width,
            area.height - tail_height,
        );
        (tail_area, pane_area)
    }

    /// The pane's task-status input, recomputed from the widget's turn state
    /// (the pane holds no turn state of its own — plan Phase 5 boundary).
    fn pane_status(&self) -> BottomPaneStatus {
        if self.compacting_phase.is_some() || self.compacting_started_at.is_some() {
            let phase = if self.compacting_unknown_phase {
                "unknown"
            } else {
                self.compacting_phase.as_deref().unwrap_or("unknown")
            };
            let elapsed = self
                .compacting_started_at
                .map_or(0.0, |started| started.elapsed().as_millis() as f64);
            let pct = crate::spinner_status::compact_progress_percent(phase, elapsed);
            let label = match phase {
                "preparing" => "Preparing compaction",
                "summarizing" => "Compacting conversation",
                "restoring" => "Restoring context",
                _ => "Compacting conversation",
            };
            return BottomPaneStatus {
                running: true,
                text: format!(
                    "{} {label}…{} ({}s)",
                    self.spinner_frame(),
                    if pct.is_some() {
                        " · Estimated progress"
                    } else {
                        ""
                    },
                    (elapsed / 1000.0) as u64
                ),
                cost: self.cost.clone(),
                compact_percent: pct,
                compact_sweep_ms: Some(self.start.elapsed().as_millis()),
                retry_message: None,
            };
        }
        BottomPaneStatus {
            running: self.current_turn.is_some(),
            text: self.spinner_text(),
            cost: self.cost.clone(),
            compact_percent: None,
            compact_sweep_ms: None,
            retry_message: self.api_retry.as_ref().map(|retry| retry.message.clone()),
        }
    }

    /// The current spinner animation glyph — one of claude-code's twelve
    /// `✻`-family frames, advanced every 120ms off the widget-lifetime clock.
    fn spinner_frame(&self) -> &'static str {
        const FRAMES: &[&str] = &["·", "✢", "✳", "✶", "✻", "✽", "✽", "✻", "✶", "✳", "✢", "·"];
        let idx =
            usize::try_from(self.start.elapsed().as_millis() / 120).unwrap_or(0) % FRAMES.len();
        FRAMES[idx]
    }

    /// Execute the app-level intent the pane returned from a key or paste.
    fn on_pane_outcome(&mut self, outcome: BottomPaneOutcome) -> ChatOutcome {
        match outcome {
            BottomPaneOutcome::Consumed => ChatOutcome::Continue,
            BottomPaneOutcome::OpenRewindPicker => self.cmd_rewind(""),
            // ← on an empty composer: open the background-agents view. Routed
            // through the SAME path as `/tasks` so the two cannot drift — the
            // row snapshot comes from the live registry, which only the owner
            // holds.
            BottomPaneOutcome::OpenAgentsView => self.request_open_agents(),
            BottomPaneOutcome::Detach => ChatOutcome::Detach,
            BottomPaneOutcome::Quit => self.request_quit(),
            BottomPaneOutcome::Interrupt => {
                let turn_was_cancelled = self
                    .current_turn
                    .as_ref()
                    .is_some_and(|token| token.is_cancelled());
                for owner in self.queued_prompt_owners.drain(..) {
                    owner.cancel();
                }
                for token in self.pending_slash_dispatches.drain(..) {
                    token.cancel();
                }
                if let Some(token) = self.current_compaction.as_ref() {
                    // Cancel the compact task and hide the progress bar, but
                    // KEEP `current_compaction` (the submit block + re-/compact
                    // guard) until the task acknowledges with `CompactEnded`.
                    // Clearing it here would lift the Enter block while the
                    // cancelled `force_compact` can still be past its last
                    // cancel checkpoint — a submitted prompt would then race
                    // the whole-history swap. It also closes the stale-
                    // `CompactEnded` generation race: a second `/compact`
                    // cannot start until the first task's `CompactEnded` lands.
                    token.cancel();
                    self.compacting_started_at = None;
                    self.compacting_phase = None;
                    return ChatOutcome::Continue;
                }
                if let Some(token) = self.current_turn.as_ref() {
                    if turn_was_cancelled {
                        return ChatOutcome::Continue;
                    }
                    if !lingxi_core::host::env::background_tasks_disabled() {
                        if let Some(registry) = &self.task_registry {
                            if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                                .enable_all()
                                .build()
                            {
                                runtime.block_on(registry.background_all_tasks_with_reason(
                                    lingxi_core::host::task_registry::TaskBackgroundReason::TurnAbort,
                                ));
                            }
                        }
                    }
                    token.cancel();
                }
                // Cancellation is not a terminal boundary. Keep the owner,
                // active tool, elapsed heartbeat and correlation maps until the
                // orchestrator emits TurnEnded; Block tools may still be safely
                // finishing. Interactive requests are different: drop them now
                // so a stale dialog cannot grant work after cancellation.
                //
                // Finding 22: G006 (open_permission/open_ask_user_question/
                // open_computer_access, above) removed the `accepts_turn_events`
                // gate so an ask with NO owning turn — a background `/fusion`
                // panel spawned outside the main loop entirely, or an
                // in-process teammate — can open a dialog while a foreground
                // turn is also running. `current_turn.cancel()` above only
                // cancels THIS turn; it does not touch a Fusion panel's own,
                // separately-owned cancellation token. Wiping every prompt here
                // unconditionally therefore silently denied asks that do not
                // belong to the turn being interrupted at all. Keep only a
                // `background_owned` (real Fusion-panel marker — see
                // `PermissionCheckContext::background_owned`) or
                // worker-attributed (in-process teammate) `PendingPrompt::
                // Permission` — the same "cancel only requests owned by one
                // main turn, preserving child agents" distinction
                // `AdapterPermissionGate::cancel_owner` already draws
                // (client-adapter/src/permission_gate.rs) — and let
                // `dismiss_turn_prompts` apply the identical rule to the
                // currently OPEN dialog via `PermissionView::is_background`.
                // NOTE: `exchange.worker.is_some()` alone is NOT sufficient for
                // a Fusion panel — `worker` is populated only when
                // `ctx.can_show_permission_prompts` is true (tool_invoker_impl.
                // rs), which the single production `SubagentContext` literal
                // for every pool spawn (agent/src/handle.rs) sets `false`; a
                // Fusion panel's ask always has `worker: None` and is
                // distinguished solely by `background_owned`.
                // Goal proposals carry a session lifetime and remain pending;
                // ordinary questions and computer access belong to this turn.
                // Round-7 finding 4: a preserved background/worker exchange is
                // still worth keeping ONLY while someone is waiting for it.
                // `resp_tx.is_closed()` is the one predicate covering every way
                // the asker can unwind (panel timeout, abort bar, pool
                // deallocation, session teardown), so a queued ask whose panel
                // already died is dropped here instead of being kept for a
                // later drain that would open a born-dead dialog.
                self.pending_prompts.retain(|prompt| match prompt {
                    PendingPrompt::Permission(exchange) => {
                        (exchange.background_owned || exchange.worker.is_some())
                            && !exchange.resp_tx.is_closed()
                    }
                    PendingPrompt::AskUserQuestion(exchange) => {
                        exchange.lifetime.is_live_goal_proposal() && !exchange.resp_tx.is_closed()
                    }
                    PendingPrompt::ComputerAccess(_) => false,
                });
                self.bottom_pane.dismiss_turn_prompts();
                ChatOutcome::Continue
            }
            BottomPaneOutcome::ToggleVerbose => {
                self.transcript.toggle_verbose();
                self.bottom_pane.set_verbose(self.transcript.verbose());
                // Committed cells already live in native terminal scrollback.
                // Replaying is required for the verbose state to reveal their
                // thinking/tool/compact-summary bodies.
                ChatOutcome::ForceRedraw
            }
            BottomPaneOutcome::Submitted(text) => self.dispatch_submission(text),
            BottomPaneOutcome::SubmitPrompt(prompt) => self.submit_prompt(prompt.into()),
            BottomPaneOutcome::CyclePermissionMode(mode) => self.cycle_permission_mode(mode),
            BottomPaneOutcome::SwitchModel {
                request_model,
                profile,
            } => {
                self.transcript.push_message(RenderedMessage::SystemText {
                    body: format!("Switching model to {request_model}…"),
                    timestamp: 0,
                    is_error: false,
                });
                ChatOutcome::SwitchModel(request_model, profile)
            }
            BottomPaneOutcome::RunCommand(action) => self.run_command(action),
            BottomPaneOutcome::PastedImage(path) => self.push_image(&path),
            BottomPaneOutcome::RunFusionSetupAction(action) => {
                ChatOutcome::FusionSetupAction(action)
            }
            BottomPaneOutcome::RunConnectAction(action) => ChatOutcome::ConnectAction(action),
            BottomPaneOutcome::RunPermissionAction(action) => ChatOutcome::PermissionAction(action),
            BottomPaneOutcome::RunTaskAction(action) => ChatOutcome::TaskAction(action),
            BottomPaneOutcome::RunPluginAction(action) => ChatOutcome::PluginAction(action),
            BottomPaneOutcome::Rewind { message, scope } => ChatOutcome::Rewind { message, scope },
            BottomPaneOutcome::Summarize {
                message,
                direction,
                context,
            } => ChatOutcome::Summarize {
                message,
                direction,
                context,
            },
            // `/cd` confirm accepted: reuse the permission-effect channel (no
            // dedicated app callback) so the CLI swaps the shared `SessionCwd`
            // cell + emits `tengu_cd_command` + prints the result off-loop.
            BottomPaneOutcome::ChangeDirectory(path) => {
                ChatOutcome::PermissionAction(PermissionAction::ChangeDirectory {
                    path: path.to_string_lossy().into_owned(),
                })
            }
            BottomPaneOutcome::SwitchSession(uuid) => {
                if self.can_switch_session() {
                    ChatOutcome::SwitchSession(uuid)
                } else {
                    self.reject_session_switch();
                    ChatOutcome::Continue
                }
            }
            BottomPaneOutcome::OpenAgentSession(target) => {
                if self.can_switch_session() {
                    ChatOutcome::OpenAgentSession(target)
                } else {
                    self.reject_session_switch();
                    ChatOutcome::Continue
                }
            }
            BottomPaneOutcome::RewakePeer => {
                if self.current_turn.is_some() {
                    ChatOutcome::Continue
                } else {
                    ChatOutcome::RewakePeer
                }
            }
        }
    }

    /// Route a submitted composer buffer: a registered slash command
    /// dispatches through the registry; anything else is sent as a prompt.
    fn dispatch_submission(
        &mut self,
        text: lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) -> ChatOutcome {
        if self.startup_recovery_pending() {
            self.bottom_pane
                .restore_composer_source_units(&text.string_units("").unwrap_or_default());
            return self.show_system_text(
                "Wait for session recovery to finish before submitting.",
                false,
            );
        }
        let units = text.string_units("").unwrap_or_default();
        // Bash mode consumes a UTF-8 process command. It is entered only when
        // the complete source line can be represented exactly as Rust text.
        if let Ok(typed_line) = String::from_utf16(&units) {
            if let Some(rest) = typed_line.strip_prefix('!') {
                let command = rest.trim().to_string();
                if !command.is_empty() {
                    self.transcript
                        .push_message(RenderedMessage::UserBashInput {
                            command: command.clone(),
                        });
                    return ChatOutcome::RunBash(command);
                }
            }
        }
        if let Some(outcome) = self.handle_slash(text.clone()) {
            return outcome;
        }
        // Existing plain-prompt outcome is a UTF-8 UI/model boundary. Registry
        // command dispatch above retains the original source projection.
        self.submit_prompt(text)
    }

    /// Record `text` as the user's prompt and hand it to the caller with a
    /// fresh per-turn cancellation token. Shared by the composer submit path
    /// and [`BottomPaneOutcome::SubmitPrompt`].
    pub(crate) fn submit_prompt(
        &mut self,
        text: lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) -> ChatOutcome {
        if self.startup_recovery_pending() {
            self.bottom_pane
                .restore_composer_source_units(&text.string_units("").unwrap_or_default());
            return self.show_system_text(
                "Wait for session recovery to finish before submitting.",
                false,
            );
        }
        if self.session_clear_pending {
            return ChatOutcome::Continue;
        }
        if (self.current_turn.is_some()
            || self
                .pending_slash_dispatches
                .iter()
                .any(PendingSlashDispatch::is_pending))
            && !self.pending_images.is_empty()
        {
            self.bottom_pane
                .restore_composer_source_units(&text.string_units("").unwrap_or_default());
            return self.show_system_text(
                "Wait for the current turn before submitting attached images.",
                false,
            );
        }
        let row_token = uuid::Uuid::new_v4().to_string();
        self.transcript.push_message(RenderedMessage::UserText {
            body: text.string_at("").unwrap_or_default().to_owned(),
            timestamp: 0,
        });
        self.transcript.track_latest_user_row(row_token.clone());
        self.sync_focus_projection();
        self.pending_slash_dispatches
            .retain(PendingSlashDispatch::is_pending);
        if self.current_turn.is_some() || !self.pending_slash_dispatches.is_empty() {
            let owner = self
                .pending_slash_dispatches
                .last()
                .map(|pending| pending.cancellation.clone())
                .or_else(|| self.current_turn.clone())
                .expect("queued prompt has an owner");
            // Retain the owner across dequeue -> host start delivery so an
            // explicit interrupt still reaches a followup in transit.
            self.queued_prompt_owners
                .retain(|owner| !owner.is_cancelled());
            self.queued_prompt_owners.push(owner.clone());
            let images = self.take_pending_images();
            let sequence = self.next_prompt_sequence;
            self.next_prompt_sequence = self.next_prompt_sequence.saturating_add(1);
            self.pending_prompt_restores.insert(
                row_token.clone(),
                RecoveredPrompt {
                    text: text.clone(),
                    images: images.clone(),
                    owns_unstarted_turn: false,
                    sequence,
                },
            );
            return ChatOutcome::QueuePrompt(text, row_token, images, owner);
        }
        let token = CancellationToken::new();
        self.current_turn = Some(token.clone());
        self.accepts_turn_events = true;
        let images = self.take_pending_images();
        let sequence = self.next_prompt_sequence;
        self.next_prompt_sequence = self.next_prompt_sequence.saturating_add(1);
        self.pending_prompt_restores.insert(
            row_token.clone(),
            RecoveredPrompt {
                text: text.clone(),
                images: images.clone(),
                owns_unstarted_turn: true,
                sequence,
            },
        );
        ChatOutcome::Submit(text, row_token, images, token)
    }

    fn restore_recovered_prompt_if_available(&mut self) {
        if !self.bottom_pane.composer().source_units().is_empty() || !self.pending_images.is_empty()
        {
            return;
        }
        if let Some(prompt) = self.recovered_prompts.pop_front() {
            self.bottom_pane
                .restore_composer_source_units(&prompt.text.string_units("").unwrap_or_default());
            self.restore_pending_images(prompt.images);
        }
    }

    /// Snapshot drafts before the old widget is unmounted. The host resolves
    /// pending row tokens against the final admission result before retaining.
    pub fn switch_drafts(&self) -> Vec<SwitchDraft> {
        let mut drafts = Vec::new();
        let units = self.bottom_pane.composer().source_units();
        if !units.is_empty() || !self.pending_images.is_empty() {
            if let Ok(text) = lingxi_core::types::utf16_json::Utf16JsonProjection::root_string(
                String::from_utf16_lossy(&units),
                units,
            ) {
                drafts.push(SwitchDraft {
                    row_token: None,
                    text,
                    images: self.pending_images.clone(),
                });
            }
        }
        drafts.extend(self.recovered_prompts.iter().map(|draft| SwitchDraft {
            row_token: None,
            text: draft.text.clone(),
            images: draft.images.clone(),
        }));
        let mut pending: Vec<_> = self.pending_prompt_restores.iter().collect();
        pending.sort_by_key(|(_, draft)| draft.sequence);
        drafts.extend(pending.into_iter().map(|(row_token, draft)| SwitchDraft {
            row_token: Some(row_token.clone()),
            text: draft.text.clone(),
            images: draft.images.clone(),
        }));
        drafts
    }

    /// Restore only drafts belonging to the newly mounted owner; never submit them.
    pub fn restore_switch_drafts(&mut self, drafts: Vec<SwitchDraft>) {
        for draft in drafts {
            self.recovered_prompts.push_back(RecoveredPrompt {
                text: draft.text,
                images: draft.images,
                owns_unstarted_turn: false,
                sequence: 0,
            });
        }
        self.restore_recovered_prompt_if_available();
    }

    /// Execute a command effect a view requested via
    /// [`BottomPaneOutcome::RunCommand`].
    fn run_command(&mut self, action: CommandAction) -> ChatOutcome {
        match action {
            CommandAction::ClearTranscript => self.cmd_clear(""),
            CommandAction::OpenConnectPicker => self.cmd_connect(""),
            CommandAction::Quit => ChatOutcome::Quit,
            CommandAction::BackgroundAndExit => {
                let Some(handle) = self.orchestrator.clone() else {
                    return ChatOutcome::Continue;
                };
                let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return ChatOutcome::Continue;
                };
                match runtime
                    .block_on(handle.background_conversation(self.backgrounding_snapshot()))
                {
                    Ok(display) => {
                        let display = display
                            .string_at("")
                            .expect("background status is a root JSON string");
                        ChatOutcome::BackgroundedExit(format!(
                            "{display}\nLocal tasks that could not be moved will be stopped."
                        ))
                    }
                    Err(error) => self
                        .show_system_text(&format!("Could not move to background: {error}"), true),
                }
            }
            CommandAction::SetTheme(setting) => {
                // Applied live here; the caller persists it (best-effort).
                self.set_theme(setting);
                ChatOutcome::SetTheme(setting)
            }
        }
    }

    /// Record an image message for `path` (metadata = the file name). Shared
    /// by `/image <path>` and pasted-image-path routing.
    fn push_image(&mut self, path: &str) -> ChatOutcome {
        let path = path.trim();
        // Bind the image to the directory in effect when it was attached,
        // even if another /cd runs before the turn is submitted.
        let resolved = self.directory_command_cwd().join(path);
        // Queued paths are read + base64-encoded at SUBMIT time, where a bad
        // path aborts the whole turn (the user's text prompt included) — so
        // reject missing/non-image files up front with a visible error
        // instead of letting `/image typo.png` poison the next turn.
        if !crate::bottom_pane::has_image_extension(path) || !resolved.is_file() {
            self.transcript.push_message(RenderedMessage::SystemText {
                body: format!(
                    "Cannot attach image (not an existing .png/.jpg/.jpeg/.gif/.webp/.bmp file): {path}"
                ),
                timestamp: 0,
                is_error: true,
            });
            return ChatOutcome::Continue;
        }
        let name = resolved
            .file_name()
            .and_then(|n| n.to_str())
            .map(String::from);
        self.transcript.push_message(RenderedMessage::UserImage {
            image_id: None,
            metadata: name,
            source_path: Some(resolved.display().to_string()),
        });
        // Queue the file for the next submitted turn: the transcript cell is
        // display-only — without this the model never receives the image.
        self.pending_images.push(resolved);
        // Update the composer attachment indicators.
        let labels: Vec<String> = self
            .pending_images
            .iter()
            .filter_map(|p| p.file_name().and_then(|n| n.to_str()).map(String::from))
            .collect();
        self.bottom_pane.set_attached_image_labels(labels);
        ChatOutcome::Continue
    }

    /// Drain the images queued for the next turn (pasted paths, clipboard
    /// images, `/image`) into the [`ChatOutcome::Submit`] payload; the paths
    /// ride along to `run_turn_streaming_with_images`.
    fn take_pending_images(&mut self) -> Vec<std::path::PathBuf> {
        let images = std::mem::take(&mut self.pending_images);
        self.bottom_pane.set_attached_image_labels(Vec::new());
        images
    }

    fn restore_pending_images(&mut self, image_paths: Vec<std::path::PathBuf>) {
        if image_paths.is_empty() {
            return;
        }
        let mut restored = image_paths;
        restored.append(&mut self.pending_images);
        self.pending_images = restored;
        let labels = self
            .pending_images
            .iter()
            .filter_map(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .map(String::from)
            })
            .collect();
        self.bottom_pane.set_attached_image_labels(labels);
    }

    /// Surface the oldest queued interactive prompt once no prompt is open
    /// (called after every key/paste, i.e. after a resolution could have
    /// happened).
    fn open_next_queued_prompt(&mut self) {
        // Round-7 finding 4, step 1: an already-open dialog whose asker
        // unwound off-thread (its `/fusion` panel timed out, the pool runner
        // deallocated it) still owns the keyboard and is preserved by
        // `dismiss_turn_prompts`, so nothing else would ever clear it. This is
        // the per-event re-entry where that death first becomes observable.
        self.bottom_pane.drop_abandoned_prompts();
        // Step 2: `BottomPane::show_*` silently declines an exchange whose
        // asker is already gone, so popping exactly one entry could burn this
        // event on a dead prompt and leave a LIVE one queued until the next
        // key press. Keep popping until something actually opens.
        while !self.has_open_interactive_prompt() {
            let Some(prompt) = self.pending_prompts.pop_front() else {
                break;
            };
            match prompt {
                PendingPrompt::Permission(exchange) => {
                    self.bottom_pane.show_permission(exchange);
                }
                PendingPrompt::AskUserQuestion(exchange) => {
                    self.bottom_pane.show_ask_user_question(exchange);
                }
                PendingPrompt::ComputerAccess(exchange) => {
                    self.bottom_pane.show_computer_access(exchange);
                }
            }
        }
    }

    /// The current streaming-spinner text: an animated Claude-accent glyph, a
    /// verb, and an elapsed-seconds counter with an interrupt hint —
    /// claude-code status parity.
    ///
    /// Verb precedence (mirrors the deleted iocraft `SpinnerWithVerb` /
    /// claude-code `Spinner.tsx:169`'s `overrideMessage ?? currentTodo?.
    /// activeForm ?? currentTodo?.subject ?? randomVerb`, adapted to this
    /// backend's generic tool-activity label): the active `TodoWrite` todo's
    /// `activeForm`/`subject` (Gap B, [`spinner::todo_leader_verb`]) wins,
    /// then the in-flight tool's activity label (`Running Bash`, set from
    /// `ToolUseStart`), then the verb sampled once for this turn from
    /// [`spinner::SPINNER_VERBS`] (Gap A).
    fn spinner_text(&self) -> String {
        if let Some(retry) = &self.api_retry {
            return format!("⌁ Reconnecting {}/{}", retry.attempt, retry.max_retries);
        }
        let frame = self.spinner_frame();
        let verb = spinner::todo_leader_verb(self.current_todo.as_ref())
            .or_else(|| self.activity.clone())
            .unwrap_or_else(|| self.spinner_verb.to_string());
        // Append the live `(<dur> · <↑|↓> <N> tokens)` counter from the start of
        // the turn (claude-code `SpinnerAnimationRow.tsx`; verified vs the real
        // binary). `receiving` (↓) once any delta/tool has arrived, else
        // requesting (↑). The interrupt hint is NOT here — it lives in the status
        // row (`status_indicator_line`).
        let elapsed_ms = self.active_tool_elapsed_ms.map_or_else(
            || self.turn_started_at.map_or(0, |t| t.elapsed().as_millis()),
            u128::from,
        );
        let receiving = self.response_chars > 0 || self.activity.is_some();
        let paren = crate::spinner_status::status_paren(elapsed_ms, self.response_chars, receiving);
        let served_model = self
            .server_fallback_model
            .as_deref()
            .map_or_else(String::new, |model| format!(" · {model}"));
        format!("{frame} {verb}… {paren}{served_model}")
    }
}

/// `lines.len()` as a saturating `u16` (row heights are `u16` everywhere).
fn line_count(lines: &[ratatui::text::Line<'static>]) -> u16 {
    u16::try_from(lines.len()).unwrap_or(u16::MAX)
}

/// Maps `TurnEvent::RateLimit`'s fields onto the composer's own
/// [`crate::rate_limit_messages::RateLimitInfo`] shape — the two share the
/// same field set (the `TurnEvent` variant is the bridge-crate twin of
/// `lingxi_core::host::OutputEvent::RateLimit`), so this is a straight field-for-field
/// carry, including the 206 `upgrade_paths` / `credits_required` overage
/// fields threaded alongside the original nine.
#[allow(
    clippy::too_many_arguments,
    reason = "mirrors the TurnEvent::RateLimit variant's eleven header-derived fields"
)]
fn turn_rate_limit_into_composer_info(
    status: Option<String>,
    rate_limit_type: Option<String>,
    utilization: Option<f64>,
    resets_at: Option<u64>,
    claim_resets_at: Option<u64>,
    overage_status: Option<String>,
    overage_resets_at: Option<u64>,
    overage_disabled_reason: Option<String>,
    fallback_available: Option<bool>,
    upgrade_paths: Option<Vec<String>>,
    credits_required: bool,
) -> crate::rate_limit_messages::RateLimitInfo {
    crate::rate_limit_messages::RateLimitInfo {
        status,
        rate_limit_type,
        utilization,
        resets_at,
        claim_resets_at,
        overage_status,
        overage_resets_at,
        overage_disabled_reason,
        fallback_available,
        upgrade_paths,
        credits_required,
    }
}

/// Snapshot the registry-backed slash commands — the NON-builtin surface (user
/// commands, skills, plugin/bundled commands) — as completion-popup rows. The
/// static builtins already populate the popup via [`crate::command::BUILTIN`],
/// and a registry entry shadowing a builtin name is dropped by the popup merge,
/// so only prompt/local-dispatchable kinds are included here. Skills the author
/// marked non-user-invocable (`user_invocable: false`) are omitted — the
/// reference hides them from the `/` picker. Names/aliases are normalized to
/// carry the leading `/` to match [`crate::command::SlashCommand`].
fn registry_slash_rows(
    reg: &command_api::CommandRegistry,
) -> Vec<crate::bottom_pane::completion_view::RegistrySlashRow> {
    use command_api::SlashCommandKind;
    let to_text = |source: &lingxi_core::types::utf16_json::Utf16JsonProjection| {
        client::protocol::text::ClientTextDto::from_code_units(
            source
                .string_units("")
                .expect("command catalog text is a root-string projection"),
        )
    };
    let with_slash = |name: &lingxi_core::types::utf16_json::Utf16JsonProjection| {
        let mut units = name
            .string_units("")
            .expect("command names are root-string projections");
        if units.first().copied() != Some(b'/' as u16) {
            units.insert(0, b'/' as u16);
        }
        client::protocol::text::ClientTextDto::from_code_units(units)
    };
    reg.palette_commands()
        .into_iter()
        .filter(|c| {
            reg.mod_owner_of(&c.name).is_some()
                || matches!(
                    c.kind,
                    SlashCommandKind::Markdown { .. }
                        | SlashCommandKind::Plugin { .. }
                        | SlashCommandKind::Bundled { .. }
                        | SlashCommandKind::Mcp { .. }
                )
        })
        .filter(|c| c.user_invocable != Some(false))
        .map(|c| crate::bottom_pane::completion_view::RegistrySlashRow {
            name: with_slash(&c.name),
            description: to_text(&c.description),
            menu_description: crate::command::menu_description(&c),
            aliases: c.aliases.iter().map(|a| with_slash(a)).collect(),
            hidden: c.is_hidden,
            builtin: c.source == command_api::CommandSource::Bundled,
            replaces_builtin: false,
            argument_hint: c.argument_hint.as_ref().map(to_text),
            argument_names: if matches!(&c.kind, SlashCommandKind::Builtin { .. }) {
                Vec::new()
            } else {
                c.argument_names.iter().map(to_text).collect()
            },
        })
        .collect()
}

/// Human label shown in the spinner for an in-flight tool call, mapping the
/// tool name to a claude-code-style gerund (`Bash` → `Running Bash`).
///
/// Moved to `tui_core::tool_display::header` alongside the call-header table.
use tui_core::tool_display::header::activity_label;

/// Whether a tool mutates or snapshots the V2 model-managed task plan.
fn is_plan_tool(tool: &str) -> bool {
    matches!(tool, "TaskCreate" | "TaskGet" | "TaskList" | "TaskUpdate")
}

/// Whether a tool invokes a foreground/background subagent.
fn is_agent_tool(tool: &str) -> bool {
    tool == "Agent"
}

fn agent_status_from_tool_start(
    id: &lingxi_core::types::ToolUseId,
    input: &serde_json::Value,
) -> RunningAgentStatus {
    RunningAgentStatus {
        awaiting_plan_approval: false,
        id: id.to_string(),
        task_type: "local_agent".to_string(),
        agent_type: input
            .get("subagent_type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Agent")
            .to_string(),
        description: input
            .get("description")
            .and_then(serde_json::Value::as_str)
            .filter(|description| !description.trim().is_empty())
            .unwrap_or("Running task")
            .to_string(),
        status: "running".to_string(),
        custom_content: None,
    }
}

// The TodoWrite / V2-Task parsers moved to `tui_core::tool_display::plan` so
// the terminal and every client build the plan from one implementation.
use tui_core::tool_display::plan::{
    plan_task_from_v2_value, plan_tasks_from_todowrite_input as planned_tasks_from_todowrite_input,
};

fn current_todo_from_plan(
    tasks: &[crate::bottom_pane::input_status::PlanTask],
) -> Option<CurrentTodo> {
    let task = tui_core::tool_display::plan::current_in_progress(tasks)?;
    Some(CurrentTodo {
        subject: task.subject.clone(),
        active_form: task.active_form.clone(),
    })
}

/// (Gap B) Resolve the spinner's current todo from TodoWrite input.
#[cfg(test)]
fn current_todo_from_todowrite_input(input: &serde_json::Value) -> Option<CurrentTodo> {
    current_todo_from_plan(&planned_tasks_from_todowrite_input(input))
}

// ────────────────────────────────────────────────────────────────────────────
// `/mcp reconnect|enable|disable` — byte-exact state-aware message set, a port
// of claude-code 2.1.206's inline `/mcp` handler (`lJy`). These pure builders
// hold the exact strings so they can be unit-tested without a live registry;
// `ChatWidget::cmd_mcp` supplies the per-server state (`McpActionState`) it
// gathers from the engine. The interactive panel (bare `/mcp` and the `mke`
// menu tokens) is the terminal analog of claude's SDK status text, so those
// route to `ScreenView` rather than to these text builders.
// ────────────────────────────────────────────────────────────────────────────

/// claude-code `x3s` — the `/mcp` usage line (also emitted for the `hQ` help
/// tokens: `help` / `-h` / `--help`).
const MCP_USAGE: &str =
    "Usage: /mcp [reconnect|enable|disable [<server>|all]]. With no server name, applies to all.";

/// claude-code `mke` — whole-argument tokens that (in the terminal) open the
/// interactive MCP panel instead of running an action.
const MCP_MENU_TOKENS: &[&str] = &[
    "list", "show", "display", "current", "view", "get", "check", "describe", "print", "version",
    "about", "status", "?",
];

/// claude-code `hQ` — whole-argument help tokens.
const MCP_HELP_TOKENS: &[&str] = &["help", "-h", "--help"];

/// Target set is empty (no such server / none configured). Mirrors claude's
/// `l.length===0` branch.
fn mcp_not_configured_msg(is_all: bool, target: &str) -> String {
    if is_all {
        "No MCP servers are configured. Add one with `claude mcp add`.".to_string()
    } else {
        format!(
            "There's no MCP server named \"{target}\". Run `/mcp` in the terminal to see configured servers."
        )
    }
}

/// Single-target `reconnect` pre-check (claude's `R3s(b)` blocking states):
/// disabled / pending / needs-approval short-circuit before any reconnect.
/// `None` means the state is reconnectable (connected / failed / needs-auth).
fn mcp_reconnect_block_msg(
    state: lingxi_core::host::McpActionState,
    target: &str,
) -> Option<String> {
    use lingxi_core::host::McpActionState::{Disabled, NeedsApproval, Pending};
    match state {
        Disabled => Some(format!(
            "\"{target}\" is disabled. Run `/mcp enable {target}` to bring it back."
        )),
        Pending => Some(format!(
            "\"{target}\" is already reconnecting \u{2014} retries can take a few minutes when a server keeps failing."
        )),
        NeedsApproval => Some(format!(
            "\"{target}\" is pending approval. Approve it with `/mcp` in the terminal first."
        )),
        _ => None,
    }
}

/// `reconnect all` with nothing to reconnect (claude's `w.length===0` branch).
fn mcp_reconnect_nothing_msg(disabled_count: usize) -> String {
    if disabled_count > 0 {
        format!(
            "{disabled_count} MCP server(s) are disabled. Run `/mcp enable all` to bring them back."
        )
    } else {
        "All enabled MCP servers are already connected or connecting.".to_string()
    }
}

/// Single-target `reconnect` outcome, keyed on the post-reconnect state `k`
/// (claude's `k` = `x[0].value.client.type`, or `void 0` when the attempt
/// hard-failed). Returns `(message, is_error)`.
fn mcp_reconnect_single_msg(
    k: Option<lingxi_core::host::McpActionState>,
    target: &str,
) -> (String, bool) {
    use lingxi_core::host::McpActionState::{Connected, NeedsAuth};
    match k {
        Some(Connected) => (format!("Reconnected \"{target}\"."), false),
        Some(other) => {
            let p = if other == NeedsAuth {
                "Authenticate with `/mcp` in the terminal."
            } else {
                "Check its config with `/mcp` in the terminal."
            };
            (
                format!("Couldn't reconnect \"{target}\" ({}). {p}", other.label()),
                true,
            )
        }
        None => (
            format!(
                "Couldn't reconnect \"{target}\". Check its config with `/mcp` in the terminal."
            ),
            true,
        ),
    }
}

/// `reconnect all` summary (claude's `Reconnected ${I} of ${w.length} …`).
fn mcp_reconnect_all_msg(connected: usize, attempted: usize) -> String {
    format!(
        "Reconnected {connected} of {attempted} MCP server(s). Run `/mcp` in the terminal to see status."
    )
}

/// `enable`/`disable` no-op (already in the requested state — claude's
/// `p.length===0` simple branch). The port's enable/disable writes a deferred
/// config gate, so the connection-aware "…but isn't connected yet / reconnect
/// to retry" sub-variants (which claude renders from a live toggle) do not
/// apply here — see the mcp-enable-disable-deferred divergence.
fn mcp_already_msg(is_all: bool, target: &str, enable: bool) -> String {
    let word = if enable { "enabled" } else { "disabled" };
    if is_all {
        format!("All MCP servers are already {word}.")
    } else {
        format!("\"{target}\" is already {word}.")
    }
}

/// Success message for a `/mcp enable|disable` that changed at least one server
/// — a byte-exact port of claude-code's post-`allSettled` message set (the
/// branch after `let f=await Promise.allSettled(p.map(u))`). `out` is the
/// per-server settled outcome (claude's `f`): each entry is a server that was
/// NOT already in the requested state (claude's `p`), carrying `Some(state)`
/// when the toggle settled (fulfilled `value.type`) or `None` when it was
/// rejected ("couldn't be changed").
///
/// Forms produced:
/// - single disable → `Disabled "<name>".` (settled) / `Couldn't disable
///   "<name>" — …` (rejected).
/// - single enable → `Enabled "<name>".` (connected) / `Enabled "<name>", but
///   it isn't connected yet[ (<state>)]. <hint>` (settled-but-not-connected;
///   the `(<state>)` parenthetical is omitted for `failed`) / `Couldn't enable
///   "<name>" — …` (rejected).
/// - `all` → `<verb> <m> MCP server(s)[ (<k> enabled but not yet connected)]
///   [ (<E> couldn't be changed — may have been removed)]. Run \`/mcp\` in the
///   terminal to see status.`
fn mcp_toggle_success_message(
    enable: bool,
    is_all: bool,
    target: &str,
    out: &[lingxi_core::host::McpToggleOutcome],
) -> String {
    use lingxi_core::host::McpActionState;
    let verb = if enable { "Enabled" } else { "Disabled" };
    // claude `m` = settled (fulfilled) count.
    let settled = out.iter().filter(|o| o.state.is_some()).count();
    // claude `g` = connected count (enable only; for disable claude sets g = m).
    let connected = if enable {
        out.iter()
            .filter(|o| o.state == Some(McpActionState::Connected))
            .count()
    } else {
        settled
    };
    // claude `y` = " (<m-g> enabled but not yet connected)" (enable && g<m).
    let not_connected_clause = if enable && connected < settled {
        format!(" ({} enabled but not yet connected)", settled - connected)
    } else {
        String::new()
    };

    if !is_all {
        if !enable {
            // Single disable.
            return if settled > 0 {
                format!("Disabled \"{target}\".")
            } else {
                format!(
                    "Couldn't disable \"{target}\" \u{2014} it may have been removed, or its configuration couldn't be read. Run `/mcp` in the terminal to check."
                )
            };
        }
        // Single enable — keyed on the first (only) settled outcome (claude
        // `f[0]`).
        return match out.first().and_then(|o| o.state) {
            None => format!(
                "Couldn't enable \"{target}\" \u{2014} it may have been removed, or its configuration couldn't be read. Run `/mcp` in the terminal to check."
            ),
            Some(McpActionState::Connected) => format!("Enabled \"{target}\"."),
            Some(state) => {
                let hint = if state == McpActionState::NeedsAuth {
                    "Authenticate with `/mcp` in the terminal."
                } else {
                    "Check its config with `/mcp` in the terminal."
                };
                // claude omits the "(<state>)" parenthetical for `failed`.
                let paren = if state == McpActionState::Failed {
                    String::new()
                } else {
                    format!(" ({})", state.label())
                };
                format!("Enabled \"{target}\", but it isn't connected yet{paren}. {hint}")
            }
        };
    }

    // Aggregate ("all").
    let rejected = out.len() - settled; // claude `E = p.length - m`.
    let removed_clause = if rejected > 0 {
        format!(" ({rejected} couldn't be changed \u{2014} may have been removed)")
    } else {
        String::new()
    };
    format!(
        "{verb} {settled} MCP server(s){not_connected_clause}{removed_clause}. Run `/mcp` in the terminal to see status."
    )
}

fn emit_mcp_command_inline(action: &str) {
    let payload = CommandInlinePayload {
        action: Verified::assert_safe(action.to_string()),
    };
    telemetry::emit_mcp_command_inline(&payload);
    #[cfg(test)]
    record_test_mcp_command_inline_event(
        COMMAND_INLINE,
        serde_json::to_value(&payload).expect("serialize mcp command inline payload"),
    );
}

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
struct CapturedMcpCommandInlineEvent {
    name: &'static str,
    payload: serde_json::Value,
}

#[cfg(test)]
std::thread_local! {
    static TEST_MCP_COMMAND_INLINE_EVENTS:
        std::cell::RefCell<Vec<CapturedMcpCommandInlineEvent>> =
        std::cell::RefCell::new(Vec::new());
}

#[cfg(test)]
fn clear_test_mcp_command_inline_events() {
    TEST_MCP_COMMAND_INLINE_EVENTS.with(|events| events.borrow_mut().clear());
}

#[cfg(test)]
fn take_test_mcp_command_inline_events() -> Vec<CapturedMcpCommandInlineEvent> {
    TEST_MCP_COMMAND_INLINE_EVENTS.with(|events| std::mem::take(&mut *events.borrow_mut()))
}

#[cfg(test)]
fn record_test_mcp_command_inline_event(name: &'static str, payload: serde_json::Value) {
    TEST_MCP_COMMAND_INLINE_EVENTS.with(|events| {
        events
            .borrow_mut()
            .push(CapturedMcpCommandInlineEvent { name, payload });
    });
}

#[cfg(test)]
mod tests {
    use std::any::Any;

    use crossterm::event::{KeyCode, KeyModifiers};
    use permission::gate::{PermissionRequest, PermissionResponse};
    use ratatui::layout::Position;
    use tokio::sync::oneshot;

    use super::*;
    use crate::bottom_pane::model_picker_view::ModelPickerView;
    use crate::bottom_pane::{BottomPaneView, ViewOutcome};
    use crate::history_cell::attachments::UserImageCell;
    use crate::history_cell::HistoryCell;
    use crate::session::ModelRow;
    use crate::terminal::test_support::TestWriteBackend;
    use crate::terminal::Terminal;

    fn press(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn ctrl(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::CONTROL)
    }

    /// A registry whose only interesting behaviour is whether anything is
    /// backgroundable, so the Ctrl+B chord can be tested on both sides of
    /// claude-code's `H_t` gate.
    struct BackgroundStubRegistry {
        backgroundable: bool,
        background_all_calls: std::sync::atomic::AtomicUsize,
    }

    #[async_trait::async_trait]
    impl lingxi_core::host::task_registry::TaskRegistryHandle for BackgroundStubRegistry {
        async fn create(
            &self,
            _i: lingxi_core::host::task_registry::TaskCreateInput,
        ) -> Result<
            lingxi_core::host::task_registry::TaskRecord,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            unreachable!()
        }
        async fn get(
            &self,
            _id: &str,
        ) -> Result<
            Option<lingxi_core::host::task_registry::TaskRecord>,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            unreachable!()
        }
        async fn list(
            &self,
            _f: lingxi_core::host::task_registry::TaskListFilter,
        ) -> Result<
            Vec<lingxi_core::host::task_registry::TaskRecord>,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            Ok(if self.backgroundable {
                vec![lingxi_core::host::task_registry::TaskRecord {
                    task_id: "b1".into(),
                    task_type: "local_bash".into(),
                    status: "running".into(),
                    description: "live build".into(),
                    ..Default::default()
                }]
            } else {
                Vec::new()
            })
        }
        async fn update(
            &self,
            _id: &str,
            _p: lingxi_core::host::task_registry::TaskUpdatePatch,
        ) -> Result<
            lingxi_core::host::task_registry::TaskRecord,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            unreachable!()
        }
        async fn set_status(
            &self,
            _id: &str,
            _s: &str,
        ) -> Result<
            lingxi_core::host::task_registry::TaskRecord,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            unreachable!()
        }
        async fn kill(
            &self,
            _id: &str,
        ) -> Result<
            lingxi_core::host::task_registry::TaskRecord,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            unreachable!()
        }
        async fn output(
            &self,
            _id: &str,
            _offset: Option<u64>,
        ) -> Result<
            lingxi_core::host::task_registry::TaskOutputChunk,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            unreachable!()
        }
        async fn has_backgroundable_tasks(&self) -> bool {
            self.backgroundable
        }
        async fn background_all_tasks(&self) -> usize {
            self.background_all_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            usize::from(self.backgroundable)
        }
    }

    #[test]
    fn typed_tasks_message_emits_a_human_task_action_with_original_payload() {
        match widget().cmd_tasks("message a123  preserve indent") {
            ChatOutcome::TaskAction(TaskAction::Message { task_id, message }) => {
                assert_eq!(task_id, "a123");
                assert_eq!(message, " preserve indent");
            }
            _ => panic!("expected human message task action"),
        }
        let mut view = widget();
        assert!(matches!(
            view.cmd_tasks("message a123"),
            ChatOutcome::Continue
        ));
        assert!(
            !cells(&view).is_empty(),
            "invalid input surfaces usage rather than sending an empty message"
        );
    }

    #[test]
    fn assistant_text_that_looks_like_task_message_does_not_become_user_input() {
        let mut view = widget();
        view.apply_turn_event(TurnEvent::TurnStarted);
        view.apply_turn_event(TurnEvent::TextDelta(
            "/tasks message a123 resume stopped work".into(),
        ));
        view.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert!(view.bottom_pane.composer().text().is_empty());
        assert!(matches!(
            view.handle_key(press(KeyCode::Enter)),
            ChatOutcome::Continue
        ));
        assert!(view.bottom_pane.view_stack().active().is_none());
    }

    #[tokio::test]
    async fn opening_tasks_uses_the_last_pushed_snapshot_without_a_nested_runtime() {
        let mut w = widget();
        w.set_task_registry(std::sync::Arc::new(BackgroundStubRegistry {
            backgroundable: false,
            background_all_calls: std::sync::atomic::AtomicUsize::new(0),
        }));
        w.apply_turn_event(TurnEvent::MultiAgent(
            tui_core::multiagent::MultiAgentEvent::TasksRefreshed(vec![
                tui_core::multiagent::TaskRow {
                    task_id: "cached".into(),
                    status: "running".into(),
                    ..Default::default()
                },
            ]),
        ));
        w.cmd_tasks("");
        let picker = w
            .bottom_pane()
            .view_stack()
            .active()
            .unwrap()
            .as_any()
            .downcast_ref::<crate::bottom_pane::tasks_view::TasksView>()
            .unwrap();
        assert_eq!(picker.rows()[0].task_id, "cached");
        assert!(!crate::bottom_pane::view::BottomPaneView::needs_redraw(
            picker
        ));
    }

    #[test]
    fn tasks_empty_registry_opens_dialog_without_transcript_noise() {
        let registry = std::sync::Arc::new(BackgroundStubRegistry {
            backgroundable: false,
            background_all_calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let mut w = widget();
        w.set_task_registry(registry);
        w.cmd_tasks("");
        assert!(cells(&w).is_empty());
        assert!(w
            .bottom_pane()
            .view_stack()
            .active()
            .unwrap()
            .as_any()
            .is::<crate::bottom_pane::tasks_view::TasksView>());
    }

    /// claude-code `mie`: Ctrl+B runs `zM` only when `H_t` says there is
    /// something to background; otherwise the chord is NOT consumed, so it
    /// still reaches the composer.
    #[test]
    fn quitting_with_live_tasks_requires_an_explicit_exit_choice() {
        let registry = std::sync::Arc::new(BackgroundStubRegistry {
            backgroundable: true,
            background_all_calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let mut w = widget();
        w.set_task_registry(registry);
        assert!(matches!(w.cmd_stop(""), ChatOutcome::Continue));
        assert!(w
            .bottom_pane()
            .view_stack()
            .active()
            .unwrap()
            .as_any()
            .is::<crate::bottom_pane::exit_background_view::ExitBackgroundView>());
        assert!(matches!(
            w.handle_key(press(KeyCode::Esc)),
            ChatOutcome::Continue
        ));
        assert!(cells(&w).is_empty());
    }

    #[test]
    fn ctrl_b_backgrounds_running_work_and_is_otherwise_not_consumed() {
        for backgroundable in [true, false] {
            let registry = std::sync::Arc::new(BackgroundStubRegistry {
                backgroundable,
                background_all_calls: std::sync::atomic::AtomicUsize::new(0),
            });
            let mut w = widget();
            w.set_task_registry(registry.clone());
            let outcome = w.handle_key(ctrl(KeyCode::Char('b')));

            if backgroundable {
                assert!(
                    matches!(outcome, ChatOutcome::Continue),
                    "the chord must be consumed when work moved",
                );
                assert_eq!(
                    registry
                        .background_all_calls
                        .load(std::sync::atomic::Ordering::SeqCst),
                    1,
                    "and it must actually run `zM`",
                );
            } else {
                assert_eq!(
                    registry
                        .background_all_calls
                        .load(std::sync::atomic::Ordering::SeqCst),
                    0,
                    "`H_t` gates the call: nothing running means nothing to do",
                );
            }
        }
    }

    /// With no engine handle the chord must not be swallowed either.
    #[test]
    fn ctrl_b_without_a_registry_falls_through() {
        let mut w = widget();
        assert!(!w.background_all_tasks());
        let _ = w.handle_key(ctrl(KeyCode::Char('b')));
    }

    #[test]
    fn idle_escape_notifies_loop_owner_without_an_active_turn() {
        let mut widget = widget();
        let called = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = called.clone();
        widget.set_loop_interrupt(std::sync::Arc::new(move || {
            observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }));
        widget.handle_key(KeyEvent::new(
            crossterm::event::KeyCode::Esc,
            crossterm::event::KeyModifiers::NONE,
        ));
        assert_eq!(called.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    fn widget() -> ChatWidget {
        ChatWidget::new(Vec::new(), SessionInfo::default())
    }

    #[test]
    fn startup_recovery_retains_input_and_blocks_session_navigation() {
        let state = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
        let mut widget = widget();
        widget.set_startup_recovery(Some(state.clone()));
        assert!(!widget.can_switch_session());
        assert!(matches!(
            widget.submit_prompt("keep this".into()),
            ChatOutcome::Continue
        ));
        assert_eq!(
            String::from_utf16(&widget.bottom_pane.composer().source_units()).unwrap(),
            "keep this"
        );
        state.store(1, std::sync::atomic::Ordering::Release);
        assert!(widget.can_switch_session());
        assert!(matches!(
            widget.submit_prompt("keep this".into()),
            ChatOutcome::Submit(..)
        ));
    }

    #[test]
    fn session_navigation_rejects_running_queued_and_pending_owners_without_cancel() {
        let mut active = widget();
        let ChatOutcome::Submit(_, _, _, running) = active.submit_prompt("first".into()) else {
            panic!("expected running turn");
        };
        assert!(matches!(
            active.submit_prompt("queued".into()),
            ChatOutcome::QueuePrompt(..)
        ));
        assert!(matches!(active.cmd_resume(""), ChatOutcome::Continue));
        assert!(matches!(
            active.on_pane_outcome(BottomPaneOutcome::SwitchSession(
                crate::resume::ResumeSelection {
                    uuid: uuid::Uuid::new_v4(),
                    transcript_path: "/test/session.jsonl".into(),
                }
            )),
            ChatOutcome::Continue
        ));
        let target = crate::bottom_pane::view::AgentSessionTarget {
            session_id: uuid::Uuid::new_v4(),
            background: false,
            live: false,
        };
        assert!(matches!(
            active.on_pane_outcome(BottomPaneOutcome::OpenAgentSession(target)),
            ChatOutcome::Continue
        ));
        assert!(!running.is_cancelled());
        assert!(active.turn_running());

        let mut pending = widget();
        let slash = PendingSlashDispatch::new();
        pending.pending_slash_dispatches.push(slash.clone());
        assert!(!pending.can_switch_session());
        assert!(matches!(pending.cmd_resume(""), ChatOutcome::Continue));
        assert!(!slash.is_cancelled());
        slash.completed.cancel();
        assert!(pending.can_switch_session());

        let (exchange, mut answer) = tool_exchange();
        pending.open_permission(exchange);
        pending.bottom_pane().settle_permission_input_for_test();
        let (question, mut question_answer) = ask_exchange();
        pending.open_ask_user_question(question);
        assert!(!pending.can_switch_session());
        assert!(matches!(
            pending.on_pane_outcome(BottomPaneOutcome::SwitchSession(
                crate::resume::ResumeSelection {
                    uuid: uuid::Uuid::new_v4(),
                    transcript_path: "/test/session.jsonl".into(),
                }
            )),
            ChatOutcome::Continue
        ));
        assert!(matches!(
            answer.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        assert!(matches!(
            question_answer.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
    }

    #[test]
    fn deeplink_draft_restoration_waits_for_explicit_submission() {
        let mut widget = widget();
        let draft = "待确认的草稿 👩🏽‍💻\n  保留缩进";
        widget.restore_link_draft(draft);
        assert_eq!(widget.bottom_pane.composer().text(), draft);
        assert!(widget.transcript().is_empty());
        assert!(!widget.turn_running());
        let _ = fullscreen_output(&mut widget);
        assert_eq!(widget.bottom_pane.composer().text(), draft);
        assert!(widget.transcript().is_empty());
        assert!(!widget.turn_running());
        let ChatOutcome::Submit(prompt, _, _, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("explicit Enter must submit the restored draft");
        };
        assert_eq!(prompt.string_at(""), Some(draft));
    }

    #[test]
    fn deeplink_anchor_survives_resize_new_output_and_history_keys() {
        let mut widget = widget();
        for index in 0..30 {
            widget
                .transcript
                .push_message(RenderedMessage::IdentifiedTranscriptRow {
                    message: Box::new(RenderedMessage::UserText {
                        body: "相同内容 👩🏽‍💻 e\u{301} ".repeat(8),
                        timestamp: 0,
                    }),
                    request_id: format!("row-{index}"),
                });
        }
        widget.brief_transcript = true;
        widget.anchor_message("row-12".into());
        assert!(!widget.brief_transcript);
        for width in [80, 24, 55, 80] {
            let area = Rect::new(0, 0, width, 24);
            assert_eq!(
                widget.fullscreen_selection_request_id(0, 0, area),
                Some("row-12".into())
            );
            widget.transcript.push_message(RenderedMessage::SystemText {
                body: format!("new output at width {width}"),
                timestamp: 0,
                is_error: false,
            });
            assert_eq!(
                widget.fullscreen_selection_request_id(0, 0, area),
                Some("row-12".into())
            );
        }
        assert!(matches!(
            widget.handle_key(press(KeyCode::PageDown)),
            ChatOutcome::Continue
        ));
        assert_eq!(widget.history_offset, 10);
        assert_eq!(widget.message_anchor.as_deref(), Some("row-12"));
        assert!(matches!(
            widget.handle_key(press(KeyCode::PageUp)),
            ChatOutcome::Continue
        ));
        assert_eq!(widget.history_offset, 0);
        assert_eq!(
            widget.fullscreen_selection_request_id(0, 0, Rect::new(0, 0, 80, 24)),
            Some("row-12".into())
        );
        assert!(matches!(
            widget.handle_key(press(KeyCode::End)),
            ChatOutcome::Continue
        ));
        assert!(widget.message_anchor.is_none());
        assert_eq!(widget.history_offset, 0);
    }

    #[test]
    fn deeplink_anchor_paged_past_history_selects_the_rendered_last_cell() {
        let mut widget = widget();
        for uuid in ["anchor-row", "last-row"] {
            widget
                .transcript
                .push_message(RenderedMessage::IdentifiedTranscriptRow {
                    message: Box::new(RenderedMessage::SystemText {
                        body: uuid.into(),
                        timestamp: 0,
                        is_error: false,
                    }),
                    request_id: uuid.into(),
                });
        }
        widget.anchor_message("anchor-row".into());
        for _ in 0..5 {
            widget.handle_key(press(KeyCode::PageDown));
        }
        let output = strip_ansi(&fullscreen_output(&mut widget));
        assert!(
            output.contains("last-row"),
            "clamped viewport must display the final cell"
        );
        assert_eq!(
            widget.fullscreen_selection_request_id(0, 0, Rect::new(0, 0, 80, 24)),
            Some("last-row".into())
        );
    }

    #[test]
    fn fullscreen_selection_attributes_only_history_rows() {
        let mut widget = widget();
        let id = lingxi_core::types::ToolUseId::from("toolu_selection");
        widget
            .transcript
            .push_message(RenderedMessage::AssistantToolUse {
                id: id.clone(),
                tool: "Read".into(),
                input: serde_json::json!({"file_path":"/tmp/example"}),
            });
        let area = Rect::new(0, 0, 80, 24);
        assert_eq!(
            widget.fullscreen_selection_request_id(0, 0, area),
            Some(id.as_str().to_owned())
        );
        assert_eq!(widget.fullscreen_selection_request_id(0, 23, area), None);
        widget.brief_transcript = true;
        assert_eq!(widget.fullscreen_selection_request_id(0, 0, area), None);
    }

    #[test]
    fn live_user_selection_uses_uuid_from_persistence_event() {
        let mut widget = widget();
        let ChatOutcome::Submit(_, row_token, _, _) = widget.submit_prompt("live prompt".into())
        else {
            panic!("expected submit");
        };
        let persisted_uuid = "83f67a72-a806-49b7-9a18-e57307177a86";
        widget.apply_turn_event(TurnEvent::TranscriptRowIdentity {
            row_token,
            uuid: persisted_uuid.into(),
        });

        assert_eq!(
            widget.fullscreen_selection_request_id(0, 0, Rect::new(0, 0, 80, 24)),
            Some(persisted_uuid.into())
        );
    }

    fn widget_with_agents_snapshot(
        snapshot: std::sync::Arc<std::sync::Mutex<crate::bottom_pane::view::AgentsSnapshot>>,
    ) -> ChatWidget {
        let mut widget = widget();
        widget.set_agents_snapshot_provider(std::sync::Arc::new(move || {
            snapshot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        }));
        widget
    }

    fn active_agents_view(widget: &ChatWidget) -> &crate::bottom_pane::agents_view::AgentsView {
        widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|view| {
                view.as_any()
                    .downcast_ref::<crate::bottom_pane::agents_view::AgentsView>()
            })
            .expect("agents view active")
    }

    fn fullscreen_output(widget: &mut ChatWidget) -> String {
        let backend = TestWriteBackend::new(80, 24);
        let raw = backend.raw_handle();
        let mut terminal = Terminal::with_options_at_origin(backend).expect("test terminal");
        terminal.set_viewport_area(Rect::new(0, 0, 80, 24));
        raw.borrow_mut().clear();
        terminal
            .draw(|frame| widget.render_fullscreen_frame_with_hyperlinks(frame, false))
            .expect("fullscreen draw");
        let rendered = String::from_utf8_lossy(&raw.borrow()).into_owned();
        rendered
    }

    fn completed_notification_line(task_id: &str) -> String {
        let mut widget = widget();
        widget
            .transcript
            .push_message(RenderedMessage::UserTeammate {
                display_name: "worker".into(),
                color: None,
                kind: tui_core::message::UserTeammateKind::TaskCompleted {
                    task_id: task_id.into(),
                    task_subject: None,
                },
            });
        widget
            .compute_focus_projection()
            .lines
            .into_iter()
            .find(|line| !line.is_empty())
            .expect("completed notification line")
    }

    fn last_system_text(widget: &ChatWidget) -> &str {
        cells(widget)
            .last()
            .and_then(|cell| {
                cell.as_any()
                    .downcast_ref::<crate::history_cell::system::SystemTextCell>()
            })
            .expect("system notice")
            .body()
    }

    fn strip_ansi(text: &str) -> String {
        let mut out = String::new();
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch != '\u{1b}' {
                out.push(ch);
                continue;
            }
            match chars.next() {
                Some('[') => {
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    let mut prev_was_esc = false;
                    for next in chars.by_ref() {
                        if next == '\u{7}' || (prev_was_esc && next == '\\') {
                            break;
                        }
                        prev_was_esc = next == '\u{1b}';
                    }
                }
                Some(_) | None => {}
            }
        }
        out
    }

    // ── `/mcp` state-aware message set (byte-exact vs claude-code 2.1.206 `lJy`) ──

    #[test]
    fn mcp_not_configured_messages_are_byte_exact() {
        assert_eq!(
            mcp_not_configured_msg(true, "all"),
            "No MCP servers are configured. Add one with `claude mcp add`."
        );
        assert_eq!(
            mcp_not_configured_msg(false, "sentry"),
            "There's no MCP server named \"sentry\". Run `/mcp` in the terminal to see configured servers."
        );
    }

    #[test]
    fn mcp_reconnect_block_messages_are_byte_exact() {
        use lingxi_core::host::McpActionState::*;
        assert_eq!(
            mcp_reconnect_block_msg(Disabled, "sentry").unwrap(),
            "\"sentry\" is disabled. Run `/mcp enable sentry` to bring it back."
        );
        assert_eq!(
            mcp_reconnect_block_msg(Pending, "sentry").unwrap(),
            "\"sentry\" is already reconnecting \u{2014} retries can take a few minutes when a server keeps failing."
        );
        assert_eq!(
            mcp_reconnect_block_msg(NeedsApproval, "sentry").unwrap(),
            "\"sentry\" is pending approval. Approve it with `/mcp` in the terminal first."
        );
        // Reconnectable states short-circuit nothing.
        assert!(mcp_reconnect_block_msg(Connected, "s").is_none());
        assert!(mcp_reconnect_block_msg(Failed, "s").is_none());
        assert!(mcp_reconnect_block_msg(NeedsAuth, "s").is_none());
    }

    #[test]
    fn mcp_reconnect_nothing_messages_are_byte_exact() {
        assert_eq!(
            mcp_reconnect_nothing_msg(0),
            "All enabled MCP servers are already connected or connecting."
        );
        assert_eq!(
            mcp_reconnect_nothing_msg(2),
            "2 MCP server(s) are disabled. Run `/mcp enable all` to bring them back."
        );
    }

    #[test]
    fn mcp_reconnect_single_messages_are_byte_exact() {
        use lingxi_core::host::McpActionState::*;
        assert_eq!(
            mcp_reconnect_single_msg(Some(Connected), "sentry"),
            ("Reconnected \"sentry\".".to_string(), false)
        );
        assert_eq!(
            mcp_reconnect_single_msg(Some(NeedsAuth), "sentry"),
            (
                "Couldn't reconnect \"sentry\" (needs authentication). Authenticate with `/mcp` in the terminal.".to_string(),
                true
            )
        );
        assert_eq!(
            mcp_reconnect_single_msg(Some(Failed), "sentry"),
            (
                "Couldn't reconnect \"sentry\" (not connected). Check its config with `/mcp` in the terminal.".to_string(),
                true
            )
        );
        // Hard failure (server vanished) → no state label.
        assert_eq!(
            mcp_reconnect_single_msg(None, "sentry"),
            (
                "Couldn't reconnect \"sentry\". Check its config with `/mcp` in the terminal."
                    .to_string(),
                true
            )
        );
    }

    #[test]
    fn mcp_reconnect_all_message_is_byte_exact() {
        assert_eq!(
            mcp_reconnect_all_msg(1, 3),
            "Reconnected 1 of 3 MCP server(s). Run `/mcp` in the terminal to see status."
        );
    }

    #[test]
    fn mcp_already_messages_are_byte_exact() {
        assert_eq!(
            mcp_already_msg(true, "all", true),
            "All MCP servers are already enabled."
        );
        assert_eq!(
            mcp_already_msg(true, "all", false),
            "All MCP servers are already disabled."
        );
        assert_eq!(
            mcp_already_msg(false, "sentry", true),
            "\"sentry\" is already enabled."
        );
        assert_eq!(
            mcp_already_msg(false, "sentry", false),
            "\"sentry\" is already disabled."
        );
    }

    #[test]
    fn mcp_usage_and_action_label_are_byte_exact() {
        assert_eq!(
            MCP_USAGE,
            "Usage: /mcp [reconnect|enable|disable [<server>|all]]. With no server name, applies to all."
        );
        // pGd state labels.
        use lingxi_core::host::McpActionState::*;
        assert_eq!(Connected.label(), "connected");
        assert_eq!(Pending.label(), "connecting");
        assert_eq!(Disabled.label(), "disabled");
        assert_eq!(Failed.label(), "not connected");
        assert_eq!(NeedsAuth.label(), "needs authentication");
        assert_eq!(NeedsApproval.label(), "pending approval");
    }

    fn toggle(
        name: &str,
        state: Option<lingxi_core::host::McpActionState>,
    ) -> lingxi_core::host::McpToggleOutcome {
        lingxi_core::host::McpToggleOutcome {
            name: name.to_string(),
            state,
        }
    }

    #[test]
    fn mcp_toggle_success_message_single_forms_are_byte_exact() {
        use lingxi_core::host::McpActionState::{Connected, Disabled, Failed, NeedsAuth, Pending};

        // ── single enable ──
        // Connected → plain quoted name.
        assert_eq!(
            mcp_toggle_success_message(
                true,
                false,
                "myserver",
                &[toggle("myserver", Some(Connected))]
            ),
            "Enabled \"myserver\".",
        );
        // Failed → no "(state)" parenthetical, "Check its config" hint.
        assert_eq!(
            mcp_toggle_success_message(
                true,
                false,
                "myserver",
                &[toggle("myserver", Some(Failed))]
            ),
            "Enabled \"myserver\", but it isn't connected yet. Check its config with `/mcp` in the terminal.",
        );
        // NeedsAuth → "(needs authentication)" + "Authenticate" hint.
        assert_eq!(
            mcp_toggle_success_message(
                true,
                false,
                "myserver",
                &[toggle("myserver", Some(NeedsAuth))]
            ),
            "Enabled \"myserver\", but it isn't connected yet (needs authentication). Authenticate with `/mcp` in the terminal.",
        );
        // Pending → "(connecting)" + "Check its config" hint.
        assert_eq!(
            mcp_toggle_success_message(
                true,
                false,
                "myserver",
                &[toggle("myserver", Some(Pending))]
            ),
            "Enabled \"myserver\", but it isn't connected yet (connecting). Check its config with `/mcp` in the terminal.",
        );
        // Rejected (None) → "Couldn't enable".
        assert_eq!(
            mcp_toggle_success_message(true, false, "myserver", &[toggle("myserver", None)]),
            "Couldn't enable \"myserver\" \u{2014} it may have been removed, or its configuration couldn't be read. Run `/mcp` in the terminal to check.",
        );

        // ── single disable ──
        assert_eq!(
            mcp_toggle_success_message(
                false,
                false,
                "myserver",
                &[toggle("myserver", Some(Disabled))]
            ),
            "Disabled \"myserver\".",
        );
        assert_eq!(
            mcp_toggle_success_message(false, false, "myserver", &[toggle("myserver", None)]),
            "Couldn't disable \"myserver\" \u{2014} it may have been removed, or its configuration couldn't be read. Run `/mcp` in the terminal to check.",
        );
    }

    #[test]
    fn mcp_toggle_success_message_aggregate_forms_are_byte_exact() {
        use lingxi_core::host::McpActionState::{Connected, Disabled, Failed};

        // enable-all, every server connected.
        assert_eq!(
            mcp_toggle_success_message(
                true,
                true,
                "all",
                &[
                    toggle("a", Some(Connected)),
                    toggle("b", Some(Connected)),
                    toggle("c", Some(Connected)),
                ],
            ),
            "Enabled 3 MCP server(s). Run `/mcp` in the terminal to see status.",
        );
        // enable-all with one settled-but-not-connected → the `y` clause.
        assert_eq!(
            mcp_toggle_success_message(
                true,
                true,
                "all",
                &[
                    toggle("a", Some(Connected)),
                    toggle("b", Some(Connected)),
                    toggle("c", Some(Failed)),
                ],
            ),
            "Enabled 3 MCP server(s) (1 enabled but not yet connected). Run `/mcp` in the terminal to see status.",
        );
        // enable-all with a rejected server → both the `y` and `E` clauses,
        // and the count is `m` (settled), not the target total.
        assert_eq!(
            mcp_toggle_success_message(
                true,
                true,
                "all",
                &[
                    toggle("a", Some(Connected)),
                    toggle("b", Some(Failed)),
                    toggle("c", None),
                ],
            ),
            "Enabled 2 MCP server(s) (1 enabled but not yet connected) (1 couldn't be changed \u{2014} may have been removed). Run `/mcp` in the terminal to see status.",
        );
        // disable-all — the `y` clause never applies to disable.
        assert_eq!(
            mcp_toggle_success_message(
                false,
                true,
                "all",
                &[toggle("a", Some(Disabled)), toggle("b", Some(Disabled))],
            ),
            "Disabled 2 MCP server(s). Run `/mcp` in the terminal to see status.",
        );
        // disable-all with a rejected server → only the `E` clause.
        assert_eq!(
            mcp_toggle_success_message(
                false,
                true,
                "all",
                &[
                    toggle("a", Some(Disabled)),
                    toggle("b", Some(Disabled)),
                    toggle("c", None),
                ],
            ),
            "Disabled 2 MCP server(s) (1 couldn't be changed \u{2014} may have been removed). Run `/mcp` in the terminal to see status.",
        );
    }

    #[test]
    fn pasted_image_paths_queue_for_the_next_submit_then_drain() {
        // The transcript cell alone is display-only: the queued path is what
        // actually reaches the model (`run_turn_streaming_with_images`).
        let path = std::env::temp_dir().join(format!(
            "tui-chatwidget-image-queue-{}.png",
            std::process::id()
        ));
        std::fs::write(&path, b"\x89PNG\r\n\x1a\n").expect("write fixture image");
        let mut w = widget();
        w.handle_paste(&path.display().to_string());
        typ(&mut w, "hi");
        let ChatOutcome::Submit(_, _, images, _) = w.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        assert_eq!(images, vec![path.clone()], "image rides the Submit payload");
        std::fs::remove_file(&path).ok();
        assert!(
            w.pending_images.is_empty(),
            "queue drained; nothing leaks to later turns"
        );
    }

    fn typ(widget: &mut ChatWidget, s: &str) {
        for c in s.chars() {
            widget.handle_key(press(KeyCode::Char(c)));
        }
    }

    /// The TUI event loop (`run_app`) runs inside `tokio::task::spawn_blocking`
    /// (apps/cli/src/mode.rs), so every `cmd_*` dispatch — including the
    /// `run_core_command` bridge's `Runtime::block_on` over the async core
    /// handler — executes on a blocking-pool thread that already has an entered
    /// runtime context. Reproduce that exact nesting to prove the bridge does
    /// not hit tokio's "Cannot start a runtime from within a runtime" panic.
    /// The plain `cmd_*` unit tests run on a bare test thread and would NOT
    /// catch a nested-runtime regression.
    #[test]
    fn core_bridge_block_on_survives_spawn_blocking_context() {
        let outer = tokio::runtime::Runtime::new().expect("outer runtime");
        let outcome = outer.block_on(async {
            tokio::task::spawn_blocking(|| {
                let mut widget = widget();
                widget.cmd_version("")
            })
            .await
            .expect("spawn_blocking join")
        });
        assert!(matches!(outcome, ChatOutcome::Continue));
    }

    #[test]
    fn cmd_sandbox_is_unavailable_without_a_toggle() {
        let mut w = widget();
        // No shared cell wired ⇒ graceful "unavailable" system line, no effect.
        assert!(matches!(w.cmd_sandbox(""), ChatOutcome::Continue));
    }

    #[test]
    fn cmd_plan_unavailable_without_handle_but_routes_off_loop_when_wired() {
        // No engine handle ⇒ graceful "unavailable" (Continue), no off-loop effect.
        let mut w = widget();
        assert!(matches!(w.cmd_plan(""), ChatOutcome::Continue));

        // Wired ⇒ returns the off-loop PlanMode effect carrying the trimmed arg
        // (advisory; never falls through as an LLM prompt, never dropped).
        let (mut w, _mock) = widget_with_orchestrator();
        let ChatOutcome::PlanMode(a) = w.cmd_plan("build X") else {
            panic!("expected PlanMode");
        };
        assert_eq!(a, "build X");
        let ChatOutcome::PlanMode(a) = w.cmd_plan("  open ") else {
            panic!("expected PlanMode");
        };
        assert_eq!(a, "open", "arg is trimmed, not dropped");
        assert!(matches!(w.cmd_plan("  off "), ChatOutcome::PlanMode(action) if action == "off"));
    }

    #[test]
    fn cmd_rename_bare_routes_to_the_auto_name_effect() {
        let (mut w, _mock) = widget_with_orchestrator();
        let ChatOutcome::RenameSession(name) = w.cmd_rename("  ") else {
            panic!("expected RenameSession");
        };
        assert!(name.is_empty());

        let ChatOutcome::RenameSession(name) = w.cmd_rename("  fix startup  ") else {
            panic!("expected RenameSession");
        };
        assert_eq!(name, "fix startup");
    }

    #[test]
    fn cmd_sandbox_flips_the_wired_cell_and_asks_to_persist() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let mut w = widget();
        let cell = std::sync::Arc::new(AtomicBool::new(false));
        w.set_sandbox_toggle(cell.clone());
        // Bare /sandbox flips false→true, echoes, and requests SetEnabled(true).
        let ChatOutcome::SandboxAction(a) = w.cmd_sandbox("") else {
            panic!("expected SandboxAction");
        };
        assert!(matches!(a, SandboxAction::SetEnabled(true)));
        assert!(
            cell.load(Ordering::Relaxed),
            "the live cell flipped to true"
        );
        // A second call flips back to false.
        let ChatOutcome::SandboxAction(a) = w.cmd_sandbox("") else {
            panic!("expected SandboxAction");
        };
        assert!(matches!(a, SandboxAction::SetEnabled(false)));
        assert!(!cell.load(Ordering::Relaxed));
    }

    #[test]
    fn cmd_sandbox_exclude_dequotes_and_unknown_subcommand_errors() {
        let mut w = widget();
        // `exclude "<pat>"` strips one surrounding quote pair (no toggle needed).
        let ChatOutcome::SandboxAction(a) = w.cmd_sandbox("exclude \"npm run test:*\"") else {
            panic!("expected SandboxAction");
        };
        assert!(matches!(a, SandboxAction::Exclude(ref p) if p == "npm run test:*"));
        // Empty exclude + an unknown subcommand render error lines, no effect.
        assert!(matches!(w.cmd_sandbox("exclude"), ChatOutcome::Continue));
        for input in [
            "bogus",
            "excluded",
            "excludeXYZ",
            "exclude ''",
            "exclude \"  \"",
        ] {
            assert!(
                matches!(w.cmd_sandbox(input), ChatOutcome::Continue),
                "{input}"
            );
        }
        assert!(
            matches!(w.cmd_sandbox("exclude\t\"'quoted'\""),ChatOutcome::SandboxAction(SandboxAction::Exclude(ref p)) if p=="'quoted'")
        );
    }

    /// `/config key=value`: applies live-settable keys with a confirmation and
    /// renders the byte-exact reference errors for a bad format, unknown key,
    /// or a value the key's type rejects.
    #[test]
    fn cmd_config_shorthand_sets_and_reports_errors() {
        let prior_workflow = lingxi_core::host::session_flags::workflow_size_guideline();
        let prior_workflow_managed =
            lingxi_core::host::session_flags::workflow_size_guideline_is_managed();
        let prior_workflow_default =
            lingxi_core::host::session_flags::workflow_size_guideline_is_default();
        let _ = lingxi_core::host::session_flags::set_workflow_size_guideline("medium", false);

        // vim=true applies live and confirms.
        let mut w = widget();
        assert!(!w.bottom_pane().vim_enabled());
        assert!(matches!(w.cmd_config("vim=true"), ChatOutcome::Continue));
        assert!(w.bottom_pane().vim_enabled());
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(sys.body(), "Set vim to true.");
        assert!(!sys.is_error());

        // Bad bool value → the exact "takes true or false" error.
        let mut w = widget();
        assert!(matches!(
            w.cmd_config("verbose=maybe"),
            ChatOutcome::Continue
        ));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(sys.body(), "verbose takes true or false, not \"maybe\"");
        assert!(sys.is_error());

        // Unknown key → the exact "isn't a /config setting" error.
        let mut w = widget();
        w.cmd_config("nope=1");
        assert_eq!(
            cell::<crate::history_cell::system::SystemTextCell>(&w, 0).body(),
            "nope isn't a /config setting. Run /config to see what's available."
        );

        // Bad format (no `=`) → the exact "Expected key=value" error.
        let mut w = widget();
        w.cmd_config("garbage");
        assert_eq!(
            cell::<crate::history_cell::system::SystemTextCell>(&w, 0).body(),
            "Expected key=value, got \"garbage\". Run /config to see what's available."
        );

        // parity 2.1.207 workflowSizeGuideline: a valid enum value confirms.
        let mut w = widget();
        assert!(matches!(
            w.cmd_config("workflowSizeGuideline=small"),
            ChatOutcome::Continue
        ));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(sys.body(), "Set workflowSizeGuideline to small.");
        assert!(!sys.is_error());

        // An out-of-enum value → the byte-exact choices error.
        let mut w = widget();
        w.cmd_config("workflowSizeGuideline=huge");
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(
            sys.body(),
            "workflowSizeGuideline takes one of: unrestricted, small, medium, large"
        );
        assert!(sys.is_error());

        let _ = lingxi_core::host::session_flags::set_workflow_size_guideline_with_source(
            prior_workflow,
            prior_workflow_managed,
            prior_workflow_default,
        );
    }

    #[test]
    fn dynamic_workflows_config_is_live_session_scoped_and_managed_safe() {
        use crate::bottom_pane::screen_view::ScreenView;

        let _guard = crate::ENV_LOCK.lock().unwrap();
        let prior_config_dir = std::env::var_os("LINGXI_CONFIG_DIR");
        let config_dir = std::env::temp_dir().join(format!(
            "lingxi_dynamic_workflows_config_{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&config_dir).unwrap();
        std::env::set_var("LINGXI_CONFIG_DIR", &config_dir);

        let (mut w, mock) = widget_with_orchestrator();
        mock.set_dynamic_workflows_gate(true, false);
        assert!(matches!(
            w.cmd_config("enableWorkflows=false"),
            ChatOutcome::Continue
        ));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(sys.body(), "Set enableWorkflows to false.");
        assert!(!sys.is_error());
        assert_eq!(
            tui_core::theme_persist::load_enable_workflows_from(&config_dir.join("settings.json")),
            Some(false)
        );

        w.cmd_config("");
        let body = w
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|view| view.as_any().downcast_ref::<ScreenView>())
            .expect("settings screen")
            .body_text();
        assert!(body.contains("Dynamic workflows") && body.contains("off"));

        mock.set_dynamic_workflows_gate(false, true);
        let mut managed_widget = widget();
        managed_widget.set_orchestrator(mock);
        managed_widget.cmd_config("enableWorkflows=true");
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&managed_widget, 0);
        assert_eq!(
            sys.body(),
            "enableWorkflows is managed by enterprise policy"
        );
        assert!(sys.is_error());

        match prior_config_dir {
            Some(value) => std::env::set_var("LINGXI_CONFIG_DIR", value),
            None => std::env::remove_var("LINGXI_CONFIG_DIR"),
        }
        std::fs::remove_dir_all(config_dir).ok();
    }

    #[test]
    fn managed_workflow_size_cannot_be_overridden_by_config_shorthand() {
        let (mut w, mock) = widget_with_orchestrator();
        mock.set_workflow_size_guideline("large", true, false);
        w.cmd_config("workflowSizeGuideline=small");
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(
            sys.body(),
            "workflowSizeGuideline is managed by enterprise policy"
        );
        assert!(sys.is_error());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        assert_eq!(
            runtime.block_on(
                lingxi_core::host::OrchestratorHandle::workflow_size_guideline(mock.as_ref())
            ),
            "large"
        );
    }

    #[test]
    fn workflow_size_config_is_live_session_scoped() {
        use crate::bottom_pane::screen_view::ScreenView;

        let (mut w, mock) = widget_with_orchestrator();
        mock.set_workflow_size_guideline("medium", false, true);
        assert!(matches!(
            w.cmd_config("workflowSizeGuideline=small"),
            ChatOutcome::Continue
        ));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        assert_eq!(
            runtime.block_on(
                lingxi_core::host::OrchestratorHandle::workflow_size_guideline(mock.as_ref())
            ),
            "small"
        );
        assert!(
            !runtime.block_on(
                lingxi_core::host::OrchestratorHandle::workflow_size_guideline_is_default(
                    mock.as_ref()
                )
            ),
            "live /config changes are explicit, not built-in defaults"
        );

        w.cmd_config("");
        let body = w
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|view| view.as_any().downcast_ref::<ScreenView>())
            .expect("settings screen")
            .body_text();
        assert!(
            body.contains("Dynamic workflow size") && body.contains("small"),
            "{body}"
        );
    }

    /// parity 2.1.220: the `/config` shorthand resolves keys against the SAME
    /// row list the settings screen renders (`rgr` → `xFt` → `ncy`), and the two
    /// agents-view rows are spread in behind `$H()` / `H7e()`. With agent view
    /// disabled the ids do not exist, so the shorthand must answer the
    /// unknown-key line rather than accepting (and persisting) the key.
    ///
    /// Only invalid values are used: a valid one would persist to the real
    /// `~/.lingxi/settings.json`.
    #[test]
    fn config_shorthand_agents_view_keys_follow_the_enablement_gate() {
        // Take the CRATE-WIDE env lock, not a private one. A lock scoped to a
        // single test serializes it against itself, which cannot happen — it
        // excludes nothing. The real contender is any other test mutating or
        // reading the environ block concurrently (`rate_limit_messages` does).
        let _env = crate::ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let var = lingxi_core::host::agent_view::DISABLE_AGENT_VIEW_ENV;
        std::env::remove_var(var);

        // Enabled (the default): the arms match, so a bad bool reports the
        // exact type error — and persists nothing.
        for (token, message) in [
            (
                "leftArrowOpensAgents=maybe",
                "leftArrowOpensAgents takes true or false, not \"maybe\"",
            ),
            (
                "defaultToAgentsView=sometimes",
                "defaultToAgentsView takes true or false, not \"sometimes\"",
            ),
        ] {
            let mut w = widget();
            w.cmd_config(token);
            let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
            assert_eq!(sys.body(), message);
            assert!(sys.is_error());
        }

        // Disabled: neither id is a `/config` setting at all.
        std::env::set_var(var, "1");
        for (token, key) in [
            ("leftArrowOpensAgents=true", "leftArrowOpensAgents"),
            ("defaultToAgentsView=true", "defaultToAgentsView"),
        ] {
            let mut w = widget();
            w.cmd_config(token);
            let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
            assert_eq!(
                sys.body(),
                format!("{key} isn't a /config setting. Run /config to see what's available.")
            );
            assert!(sys.is_error());
        }
        std::env::remove_var(var);
    }

    #[test]
    fn config_shorthand_agents_view_keys_are_unknown_under_maple_sundial() {
        // Same global as the enablement-gate test below reads; one lock.
        let _state = crate::ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        telemetry::test_set_flag("tengu_maple_sundial", true);
        for key in ["leftArrowOpensAgents", "defaultToAgentsView"] {
            let mut w = widget();
            w.cmd_config(&format!("{key}=true"));
            let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
            assert_eq!(
                sys.body(),
                format!("{key} isn't a /config setting. Run /config to see what's available.")
            );
            assert!(sys.is_error());
        }
        telemetry::test_clear_flag("tengu_maple_sundial");
    }

    /// parity 2.1.220 `defaultToAgentsView` / the ←-on-empty gesture: the agents
    /// view OPENS over an empty registry (the startup registry always is) and
    /// writes nothing to the transcript. The oracle mounts the fleet view as the
    /// whole UI and renders its empty state in-view; routing this through
    /// `/tasks` instead injected "No tasks currently running" at the top of
    /// every new conversation and opened no view at all.
    #[test]
    fn open_agents_view_opens_the_picker_when_empty() {
        let snapshot = std::sync::Arc::new(std::sync::Mutex::new(
            crate::bottom_pane::view::AgentsSnapshot::default(),
        ));
        let mut w = widget_with_agents_snapshot(snapshot);
        assert!(matches!(w.open_agents_view(), ChatOutcome::Continue));
        let picker = w
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| {
                v.as_any()
                    .downcast_ref::<crate::bottom_pane::agents_view::AgentsView>()
            })
            .expect("agents view active");
        assert!(picker.rows().is_empty());
        assert!(
            cells(&w).is_empty(),
            "the agents view must not push a transcript cell"
        );

        // `/tasks` keeps its own empty-list system line (unchanged).
        let mut w = widget();
        w.cmd_tasks("");
        assert_eq!(
            cell::<crate::history_cell::system::SystemTextCell>(&w, 0).body(),
            "/tasks is unavailable (no engine handle wired)"
        );
    }

    #[test]
    fn agents_snapshot_updates_a_live_agents_view_without_reopening_it() {
        let snapshot = std::sync::Arc::new(std::sync::Mutex::new(
            crate::bottom_pane::view::AgentsSnapshot::default(),
        ));
        let mut widget = widget_with_agents_snapshot(snapshot.clone());
        assert!(matches!(widget.open_agents_view(), ChatOutcome::Continue));
        *snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            crate::bottom_pane::view::AgentsSnapshot {
                rows: vec![crate::bottom_pane::view::AgentsPaneRow {
                    session_id: "11111111-1111-4111-8111-111111111111".into(),
                    name: "Review queue".into(),
                    state: "blocked".into(),
                    kind: "background".into(),
                    cwd: "/repo".into(),
                    status: Some("waiting".into()),
                    waiting_for: Some("Approve deploy".into()),
                    detail: None,
                    model: Some("gpt-5.4".into()),
                    tokens: Some(42),
                    tool_calls: Some(3),
                    started_at_ms: Some(1),
                }],
            };
        widget.expire_agents_snapshot_refresh_for_test();
        assert!(widget.pump_view_timeout());
        let view = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| {
                v.as_any()
                    .downcast_ref::<crate::bottom_pane::agents_view::AgentsView>()
            })
            .expect("agents view active");
        assert_eq!(view.rows().len(), 1);
        assert_eq!(view.rows()[0].name, "Review queue");
        assert_eq!(
            view.rows()[0].waiting_for.as_deref(),
            Some("Approve deploy")
        );
    }

    #[test]
    fn agents_view_refresh_is_throttled_while_open() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let calls = std::sync::Arc::new(AtomicUsize::new(0));
        let mut widget = widget();
        widget.set_agents_snapshot_provider(std::sync::Arc::new({
            let calls = calls.clone();
            move || {
                calls.fetch_add(1, Ordering::SeqCst);
                crate::bottom_pane::view::AgentsSnapshot::default()
            }
        }));

        assert!(matches!(widget.open_agents_view(), ChatOutcome::Continue));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(!widget.pump_view_timeout());
        assert!(!widget.pump_view_timeout());
        assert_eq!(calls.load(Ordering::SeqCst), 1, "refreshes stay throttled");

        widget.expire_agents_snapshot_refresh_for_test();
        let _ = widget.pump_view_timeout();
        assert_eq!(calls.load(Ordering::SeqCst), 2, "stale cache fetches once");
    }

    #[test]
    fn agents_login_opens_connect_picker_and_cancel_returns_to_selected_row() {
        let snapshot = std::sync::Arc::new(std::sync::Mutex::new(
            crate::bottom_pane::view::AgentsSnapshot {
                rows: vec![
                    crate::bottom_pane::view::AgentsPaneRow {
                        session_id: "11111111-1111-4111-8111-111111111111".into(),
                        name: "alpha".into(),
                        state: "working".into(),
                        kind: "background".into(),
                        cwd: "/repo/a".into(),
                        status: Some("busy".into()),
                        waiting_for: None,
                        detail: None,
                        model: None,
                        tokens: None,
                        tool_calls: None,
                        started_at_ms: Some(1),
                    },
                    crate::bottom_pane::view::AgentsPaneRow {
                        session_id: "22222222-2222-4222-8222-222222222222".into(),
                        name: "beta".into(),
                        state: "blocked".into(),
                        kind: "background".into(),
                        cwd: "/repo/b".into(),
                        status: Some("waiting".into()),
                        waiting_for: Some("Approve".into()),
                        detail: None,
                        model: None,
                        tokens: None,
                        tool_calls: None,
                        started_at_ms: Some(2),
                    },
                ],
            },
        ));
        let mut widget = widget_with_agents_snapshot(snapshot);
        widget.set_connect_data(
            [
                ("anthropic".to_string(), "api_key".to_string()),
                ("openrouter".to_string(), "api_key".to_string()),
            ]
            .into_iter()
            .collect(),
            std::collections::BTreeMap::new(),
        );

        assert!(matches!(widget.open_agents_view(), ChatOutcome::Continue));
        assert!(matches!(
            widget.handle_key(press(KeyCode::Down)),
            ChatOutcome::Continue
        ));
        assert_eq!(active_agents_view(&widget).selected_index(), 1);
        assert!(matches!(
            widget.handle_key(press(KeyCode::Char('l'))),
            ChatOutcome::Continue
        ));
        let connect = strip_ansi(&fullscreen_output(&mut widget));
        assert!(connect.contains("Connectaprovider"), "{connect}");
        assert!(connect.contains("Anthropic"), "{connect}");
        assert!(connect.contains("OpenRouter"), "{connect}");

        assert!(matches!(
            widget.handle_key(press(KeyCode::Esc)),
            ChatOutcome::Continue
        ));
        assert_eq!(active_agents_view(&widget).selected_index(), 1);
        assert!(
            cells(&widget).is_empty(),
            "connect flow should not write transcript rows"
        );
    }

    #[test]
    fn agents_login_success_keeps_parent_view_and_selection() {
        let snapshot = std::sync::Arc::new(std::sync::Mutex::new(
            crate::bottom_pane::view::AgentsSnapshot {
                rows: vec![
                    crate::bottom_pane::view::AgentsPaneRow {
                        session_id: "11111111-1111-4111-8111-111111111111".into(),
                        name: "alpha".into(),
                        state: "working".into(),
                        kind: "background".into(),
                        cwd: "/repo/a".into(),
                        status: Some("busy".into()),
                        waiting_for: None,
                        detail: None,
                        model: None,
                        tokens: None,
                        tool_calls: None,
                        started_at_ms: Some(1),
                    },
                    crate::bottom_pane::view::AgentsPaneRow {
                        session_id: "22222222-2222-4222-8222-222222222222".into(),
                        name: "beta".into(),
                        state: "working".into(),
                        kind: "background".into(),
                        cwd: "/repo/b".into(),
                        status: Some("busy".into()),
                        waiting_for: None,
                        detail: None,
                        model: None,
                        tokens: None,
                        tool_calls: None,
                        started_at_ms: Some(2),
                    },
                ],
            },
        ));
        let mut widget = widget_with_agents_snapshot(snapshot);
        widget.set_connect_data(
            [("openrouter".to_string(), "api_key".to_string())]
                .into_iter()
                .collect(),
            std::collections::BTreeMap::new(),
        );

        assert!(matches!(widget.open_agents_view(), ChatOutcome::Continue));
        let _ = widget.handle_key(press(KeyCode::Down));
        assert!(matches!(
            widget.handle_key(press(KeyCode::Char('l'))),
            ChatOutcome::Continue
        ));
        let _ = widget.handle_key(press(KeyCode::Enter));
        widget.handle_paste("sk-or-v1-test");
        let outcome = widget.handle_key(press(KeyCode::Enter));
        assert!(matches!(
            outcome,
            ChatOutcome::ConnectAction(ConnectAction::StoreKey { .. })
        ));
        assert_eq!(active_agents_view(&widget).selected_index(), 1);
        assert!(
            cells(&widget).is_empty(),
            "connect action should not submit a turn"
        );
    }

    #[test]
    fn focus_command_keeps_typing_live_filters_tool_chatter_and_folds_notifications() {
        let mut widget = widget();
        widget.set_collapse_fullscreen(true);
        widget.transcript.push_message(RenderedMessage::UserText {
            body: "Ship it".into(),
            timestamp: 0,
        });
        widget
            .transcript
            .push_message(RenderedMessage::AssistantText {
                body: "Working on it".into(),
                timestamp: 0,
            });
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("bash"),
            tool: "Bash".into(),
            input: serde_json::json!({ "command": "cargo test" }),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("bash"),
            tool: "Bash".into(),
            result: serde_json::json!({ "stdout": "ok" }),
        });
        for id in ["41", "42"] {
            widget
                .transcript
                .push_message(RenderedMessage::UserTeammate {
                    display_name: "worker".into(),
                    color: None,
                    kind: tui_core::message::UserTeammateKind::TaskCompleted {
                        task_id: id.into(),
                        task_subject: None,
                    },
                });
        }
        assert!(matches!(widget.cmd_focus(""), ChatOutcome::Continue));
        assert!(widget.brief_transcript);
        assert_eq!(last_system_text(&widget), FOCUS_VIEW_ENABLED_NOTICE);
        for ch in "next".chars() {
            assert!(matches!(
                widget.handle_key(press(KeyCode::Char(ch))),
                ChatOutcome::Continue
            ));
        }
        assert_eq!(widget.bottom_pane().composer().text(), "next");
        let output = strip_ansi(&fullscreen_output(&mut widget));
        // The raw test backend omits terminal cells that remain the default
        // blank, so compare rendered content after normalizing whitespace.
        let compact = |text: &str| {
            text.chars()
                .filter(|ch| !ch.is_whitespace())
                .collect::<String>()
        };
        let compact_output = compact(&output);
        assert!(compact_output.contains("Shipit"), "{output:?}");
        assert!(compact_output.contains("Workingonit"), "{output:?}");
        assert!(
            compact_output.contains(&compact(&completed_notification_line("41"))),
            "{output:?}"
        );
        assert!(
            compact_output.contains(&compact(&completed_notification_line("42"))),
            "{output:?}"
        );
        assert!(!compact_output.contains("Bash"), "{output:?}");
        assert!(compact_output.contains("next"), "{output:?}");

        assert!(matches!(widget.cmd_focus(""), ChatOutcome::Continue));
        assert!(!widget.brief_transcript);
        assert_eq!(last_system_text(&widget), FOCUS_VIEW_DISABLED_NOTICE);
    }

    #[test]
    fn explicit_tui_selection_does_not_flip_an_already_selected_renderer() {
        let mut widget = widget();
        for alias in ["/tui default", "/tui classic"] {
            assert!(matches!(
                submit_command(&mut widget, alias),
                ChatOutcome::Continue
            ));
            assert_eq!(
                last_system_text(&widget),
                "Already using the classic renderer."
            );
        }
        assert!(matches!(
            submit_command(&mut widget, "/tui fullscreen"),
            ChatOutcome::ToggleFullscreen
        ));
        widget.set_collapse_fullscreen(true);
        assert!(matches!(
            submit_command(&mut widget, "/tui FULLSCREEN"),
            ChatOutcome::Continue
        ));
        assert_eq!(
            last_system_text(&widget),
            "Already using the fullscreen renderer."
        );
        assert!(matches!(
            submit_command(&mut widget, "/tui Bad"),
            ChatOutcome::Continue
        ));
        assert_eq!(
            last_system_text(&widget),
            "Unknown renderer \"bad\". Usage: /tui <classic|fullscreen>"
        );
        assert!(matches!(
            submit_command(&mut widget, "/tui"),
            ChatOutcome::ToggleFullscreen
        ));
        assert!(matches!(
            submit_command(&mut widget, "/tui classic"),
            ChatOutcome::ToggleFullscreen
        ));
    }

    #[test]
    fn focus_command_requires_fullscreen_when_inline() {
        let mut widget = widget();

        assert!(matches!(widget.cmd_focus(""), ChatOutcome::Continue));

        assert!(!widget.brief_transcript);
        assert_eq!(
            last_system_text(&widget),
            FOCUS_VIEW_FULLSCREEN_REQUIRED_NOTICE
        );
    }

    #[test]
    fn startup_focus_mode_is_fullscreen_only_and_reports_settings_enforcement_inline() {
        let mut widget = widget();
        widget.set_startup_view_mode(Some("focus"));

        assert!(!widget.brief_transcript);
        assert!(matches!(widget.cmd_focus(""), ChatOutcome::Continue));
        assert!(!widget.brief_transcript);
        assert_eq!(
            last_system_text(&widget),
            FOCUS_VIEW_SETTINGS_ENFORCED_NOTICE
        );

        widget.set_collapse_fullscreen(true);
        assert!(
            widget.brief_transcript,
            "fullscreen startup should honor settings viewMode=focus"
        );
    }

    #[test]
    fn focus_projection_keeps_three_completed_notifications_and_collapses_four_plus() {
        let expected = |id| completed_notification_line(id);

        let mut two = widget();
        for id in ["41", "42"] {
            two.transcript.push_message(RenderedMessage::UserTeammate {
                display_name: "worker".into(),
                color: None,
                kind: tui_core::message::UserTeammateKind::TaskCompleted {
                    task_id: id.into(),
                    task_subject: None,
                },
            });
        }
        assert_eq!(
            two.compute_focus_projection().lines,
            vec![expected("41"), expected("42")]
        );

        let mut three = widget();
        for id in ["41", "42", "43"] {
            three
                .transcript
                .push_message(RenderedMessage::UserTeammate {
                    display_name: "worker".into(),
                    color: None,
                    kind: tui_core::message::UserTeammateKind::TaskCompleted {
                        task_id: id.into(),
                        task_subject: None,
                    },
                });
        }
        assert_eq!(
            three.compute_focus_projection().lines,
            vec![expected("41"), expected("42"), expected("43")]
        );

        let mut four = widget();
        for id in ["41", "42", "43", "44"] {
            four.transcript.push_message(RenderedMessage::UserTeammate {
                display_name: "worker".into(),
                color: None,
                kind: tui_core::message::UserTeammateKind::TaskCompleted {
                    task_id: id.into(),
                    task_subject: None,
                },
            });
        }
        assert_eq!(
            four.compute_focus_projection().lines,
            vec![
                expected("41"),
                expected("42"),
                "+2 more tasks completed".to_string()
            ]
        );
    }

    #[test]
    fn focus_projection_does_zero_full_scans_while_focus_is_off() {
        let mut widget = widget();
        assert_eq!(widget.focus_projection_full_scans, 0);
        assert!(matches!(
            widget.handle_key(press(KeyCode::Char('h'))),
            ChatOutcome::Continue
        ));
        widget.handle_paste("ello");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TextDelta("reply".into()));
        assert_eq!(widget.focus_projection_full_scans, 0);
    }

    #[test]
    fn focus_projection_streaming_updates_without_full_rescan_per_chunk() {
        let mut widget = widget();
        widget.set_collapse_fullscreen(true);
        assert!(matches!(widget.cmd_focus(""), ChatOutcome::Continue));
        let scans_after_enable = widget.focus_projection_full_scans;

        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TextDelta("hello".into()));
        widget.apply_turn_event(TurnEvent::TextDelta(", world".into()));
        widget.apply_turn_event(TurnEvent::TextDelta("\nsecond line".into()));

        assert_eq!(
            widget.focus_projection_full_scans, scans_after_enable,
            "streaming deltas should append into the active assistant line"
        );
        assert_eq!(
            widget.focus_projection.lines,
            vec![
                format!(
                    "{}hello, world",
                    crate::history_cell::message::ASSISTANT_MARKER
                ),
                format!("{}second line", crate::history_cell::message::CONT_INDENT),
            ]
        );
        let output = strip_ansi(&fullscreen_output(&mut widget));
        // `TestWriteBackend` emits only cells whose contents differ from the
        // terminal's blank default, so inter-word spaces are absent from its
        // raw byte stream. The projection assertion above owns exact spacing;
        // this assertion proves both streamed lines reached the renderer.
        assert!(output.contains("hello"), "{output:?}");
        assert!(output.contains(",world"), "{output:?}");
        assert!(output.contains("second"), "{output:?}");
        assert!(output.contains("line"), "{output:?}");

        let before_end = widget.focus_projection.lines.clone();
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        let after_end = widget.focus_projection.lines.clone();
        assert_eq!(
            after_end, before_end,
            "turn end should not change focus rendering"
        );

        let mut perf = ChatWidget::new(Vec::new(), SessionInfo::default());
        perf.set_collapse_fullscreen(true);
        assert!(matches!(perf.cmd_focus(""), ChatOutcome::Continue));
        let scans_before = perf.focus_projection_full_scans;
        let bytes_before = perf.focus_projection_delta_bytes;
        let growths_before = perf.focus_projection_delta_growths;
        perf.apply_turn_event(TurnEvent::TurnStarted);
        for _ in 0..256 {
            perf.apply_turn_event(TurnEvent::TextDelta("!".into()));
        }
        assert_eq!(perf.focus_projection_full_scans, scans_before);
        assert_eq!(
            perf.focus_projection_delta_bytes - bytes_before,
            256,
            "the incremental projector must touch each delivered source byte once"
        );
        assert!(
            perf.focus_projection_delta_growths - growths_before < 20,
            "single-line delta appends should grow geometrically, not allocate per chunk"
        );
    }

    #[test]
    fn idle_double_escape_routes_to_rewind_command() {
        let mut widget = widget();
        assert!(matches!(
            widget.handle_key(press(KeyCode::Esc)),
            ChatOutcome::Continue
        ));
        assert!(matches!(
            widget.handle_key(press(KeyCode::Esc)),
            ChatOutcome::Continue
        ));
        assert_eq!(
            cell::<crate::history_cell::system::SystemTextCell>(&widget, 0).body(),
            "/rewind is unavailable (no engine handle wired)"
        );
    }

    #[test]
    fn streaming_left_arrow_persists_partial_reply_before_cancelling() {
        let (mut widget, _mock) = widget_with_orchestrator();
        let ChatOutcome::Submit(_, _, _, token) = widget.submit_prompt("work".into()) else {
            panic!("turn submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TextDelta("partial reply".into()));

        assert!(matches!(
            widget.backgrounding_snapshot(),
            lingxi_core::host::BackgroundingSnapshot::Streaming {
                ref partial_text,
                ref in_flight_kinds,
                ..
            } if partial_text == "partial reply" && in_flight_kinds.is_empty()
        ));
        assert!(matches!(
            widget.request_open_agents(),
            ChatOutcome::Continue
        ));
        assert!(
            token.is_cancelled(),
            "foreground cancellation happens only after the durable handoff succeeds"
        );
        assert!(widget.bottom_pane().view_stack().active().is_some());
    }

    #[test]
    fn background_conversation_opens_agents_pane_and_enter_attaches_selected_session() {
        let want = uuid::Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
        let snapshot = std::sync::Arc::new(std::sync::Mutex::new(
            crate::bottom_pane::view::AgentsSnapshot {
                rows: vec![crate::bottom_pane::view::AgentsPaneRow {
                    session_id: want.to_string(),
                    name: "mock-bg-abcd".into(),
                    state: "working".into(),
                    kind: "background".into(),
                    cwd: "/repo".into(),
                    status: Some("busy".into()),
                    waiting_for: None,
                    detail: None,
                    model: Some("gpt-5.4".into()),
                    tokens: Some(10),
                    tool_calls: Some(2),
                    started_at_ms: Some(1),
                }],
            },
        ));
        let (mut widget, _mock) = widget_with_orchestrator();
        widget.set_agents_snapshot_provider(std::sync::Arc::new({
            let snapshot = snapshot.clone();
            move || {
                snapshot
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clone()
            }
        }));

        assert!(matches!(
            widget.request_open_agents(),
            ChatOutcome::Continue
        ));
        let notice = cells(&widget)
            .last()
            .and_then(|cell| {
                cell.as_any()
                    .downcast_ref::<crate::history_cell::system::SystemTextCell>()
            })
            .expect("backgrounding notice");
        assert_eq!(
            notice.body(),
            "Moved conversation into a background session (mock-bg-abcd)."
        );
        assert!(widget
            .bottom_pane()
            .view_stack()
            .contains::<crate::bottom_pane::agents_view::AgentsView>());
        match widget.handle_key(press(KeyCode::Enter)) {
            ChatOutcome::OpenAgentSession(target) => {
                assert_eq!(target.session_id, want);
                assert!(target.background);
                assert!(target.live);
            }
            other => panic!(
                "expected OpenAgentSession, got {:?}",
                std::mem::discriminant(&other)
            ),
        }
    }

    #[test]
    fn background_handoff_restores_draft_and_queued_compact() {
        let mut widget = widget();
        let snapshot = lingxi_core::host::BackgroundingSnapshot::Streaming {
            queued_commands: vec!["/compact focus on tests".into()],
            draft: "继续检查 Unicode 🦀".into(),
            in_flight_kinds: Vec::new(),
            partial_text: "partial".into(),
            boundary_id: uuid::Uuid::new_v4(),
            restartable_count: 0,
        };

        widget.restore_background_handoff(&snapshot);

        assert_eq!(
            widget.bottom_pane().composer().text(),
            "继续检查 Unicode 🦀"
        );
        assert_eq!(widget.queued_compact.as_deref(), Some("focus on tests"));
    }

    #[test]
    fn between_tools_defers_then_second_confirm_restarts_agent_work() {
        let (mut widget, _mock) = widget_with_orchestrator();
        let ChatOutcome::Submit(_, _, _, token) = widget.submit_prompt("work".into()) else {
            panic!("turn submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TextDelta("before tool".into()));
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::new(),
            tool: "Agent".into(),
            input: serde_json::json!({"description":"child"}),
        });

        assert!(matches!(
            widget.request_open_agents(),
            ChatOutcome::Continue
        ));
        assert!(widget.pending_backgrounding.is_some());
        assert!(!token.is_cancelled(), "first confirm waits for the tool");
        assert!(matches!(
            widget.backgrounding_snapshot(),
            lingxi_core::host::BackgroundingSnapshot::BetweenTools {
                ref partial_text,
                restartable_count: 1,
                ..
            } if partial_text == "before tool"
        ));

        assert!(matches!(
            widget.request_open_agents(),
            ChatOutcome::Continue
        ));
        assert!(token.is_cancelled(), "second confirm skips the defer");
        assert!(widget.pending_backgrounding.is_none());
    }

    #[test]
    fn non_restartable_tool_fails_closed_at_defer_cap() {
        let (mut widget, _mock) = widget_with_orchestrator();
        let ChatOutcome::Submit(_, _, _, token) = widget.submit_prompt("work".into()) else {
            panic!("turn submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::new(),
            tool: "Bash".into(),
            input: serde_json::json!({"command":"sleep 20"}),
        });
        let _ = widget.request_open_agents();
        widget.pending_backgrounding = Some(PendingBackgrounding {
            requested_at: Instant::now()
                - std::time::Duration::from_millis(
                    lingxi_core::host::backgrounding::DEFAULT_BACKGROUND_DEFER_MS,
                ),
        });
        widget.pump_backgrounding();
        assert!(!token.is_cancelled());
        assert!(widget.pending_backgrounding.is_none());
        let last = cells(&widget).last().copied().expect("refusal cell");
        let system = last
            .as_any()
            .downcast_ref::<crate::history_cell::system::SystemTextCell>()
            .expect("system refusal");
        assert!(system.is_error());
        assert!(system.body().contains("non-restartable"));
    }

    /// The widget-level `leftArrowOpensAgents` setter reaches the pane's
    /// ←-on-empty gesture gate (the composition root and `/config
    /// leftArrowOpensAgents=…` both go through it).
    #[test]
    fn set_left_arrow_opens_agents_gates_the_pane_gesture() {
        let mut w = widget();
        assert!(w.bottom_pane().left_arrow_opens_agents());
        w.set_left_arrow_opens_agents(false);
        assert!(!w.bottom_pane().left_arrow_opens_agents());
    }

    /// `/cd` (parity 2.1.207 `local-jsx` `name:"cd"`): bare `/cd` shows the
    /// usage line; a missing path renders the byte-exact validation error
    /// (shared with `/add-dir`); a valid directory opens the confirm dialog,
    /// and confirming (Enter on the default "Yes") yields the off-loop
    /// `PermissionAction::ChangeDirectory` effect carrying the resolved absolute
    /// path — the CLI then swaps the shared `SessionCwd` there.
    #[test]
    fn cmd_cd_usage_error_and_confirm_flow() {
        use crate::bottom_pane::cd_confirm_view::CdConfirmView;
        use crate::bottom_pane::PermissionAction;

        // Bare `/cd` → usage line (not an error, not a prompt fall-through).
        let mut w = widget();
        assert!(matches!(w.cmd_cd(""), ChatOutcome::Continue));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(sys.body(), "Usage: /cd <path>");
        assert!(!sys.is_error());

        // A missing path → the byte-exact "not found" error.
        let mut w = widget();
        let missing =
            std::env::temp_dir().join(format!("lingxi-cd-missing-{}", std::process::id()));
        w.cmd_cd(&missing.to_string_lossy());
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert!(sys.body().starts_with("Path "), "{}", sys.body());
        assert!(sys.body().ends_with(" was not found."), "{}", sys.body());
        assert!(sys.is_error());

        // A valid directory → the confirm dialog opens (no transcript row yet).
        let mut w = widget();
        let dir = std::env::temp_dir();
        assert!(matches!(
            w.cmd_cd(&dir.to_string_lossy()),
            ChatOutcome::Continue
        ));
        assert!(w.bottom_pane().view_stack().contains::<CdConfirmView>());

        // Confirming (Enter on the default "Yes") routes the swap off-loop
        // through the permission-effect channel, carrying the resolved absolute
        // path; the confirm view is dismissed.
        match w.handle_key(press(KeyCode::Enter)) {
            ChatOutcome::PermissionAction(PermissionAction::ChangeDirectory { path }) => {
                assert!(std::path::Path::new(&path).is_dir(), "{path}");
            }
            _ => panic!("expected ChatOutcome::PermissionAction(ChangeDirectory)"),
        }
        assert!(!w.bottom_pane().view_stack().contains::<CdConfirmView>());
    }

    #[test]
    fn directory_commands_follow_live_cwd_after_cd() {
        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("first");
        let second = root.path().join("second");
        let target = second.join("child");
        std::fs::create_dir_all(first.join("child")).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        let cwd = tool_api::SessionCwd::new(first.clone(), vec![first]);
        let mut widget = widget();
        widget.set_hyperlink_cwd_provider({
            let cwd = cwd.clone();
            std::sync::Arc::new(move || cwd.cwd())
        });
        cwd.change_cwd(second);
        match widget.cmd_add_dir("child") {
            ChatOutcome::PermissionAction(PermissionAction::AddDirectory { path, .. }) => {
                assert_eq!(std::path::PathBuf::from(path), target);
            }
            _ => panic!("expected an add-directory action"),
        }
        widget.cmd_cd("child");
        match widget.handle_key(press(KeyCode::Enter)) {
            ChatOutcome::PermissionAction(PermissionAction::ChangeDirectory { path }) => {
                assert_eq!(std::path::PathBuf::from(path), target);
            }
            _ => panic!("expected a change-directory action"),
        }
    }

    #[test]
    fn file_completion_and_images_follow_the_session_directory_at_input_time() {
        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("first");
        let second = root.path().join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let photo = second.join("example.png");
        std::fs::write(&photo, b"image").unwrap();
        let cwd = tool_api::SessionCwd::new(first.clone(), vec![first.clone()]);
        let mut widget = widget();
        widget.set_hyperlink_cwd_provider({
            let cwd = cwd.clone();
            std::sync::Arc::new(move || cwd.cwd())
        });
        cwd.change_cwd(second);
        widget.handle_paste("example.png");
        widget.cmd_image("example.png");
        widget.handle_paste("@./exam");
        widget.handle_key(press(KeyCode::Tab));
        assert!(widget
            .bottom_pane()
            .composer()
            .text()
            .starts_with("@./example.png"));
        cwd.change_cwd(first);
        assert_eq!(widget.take_pending_images(), vec![photo.clone(), photo]);
    }

    #[test]
    fn add_directory_network_check_uses_live_cwd() {
        let mut widget = widget();
        widget.set_hyperlink_cwd_provider(std::sync::Arc::new(|| {
            std::path::PathBuf::from("/net/lingxi-test-host/workspace")
        }));
        assert!(matches!(
            widget.cmd_add_dir("/net/lingxi-test-host/missing-child"),
            ChatOutcome::Continue
        ));
        let notice = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert!(
            notice.body().ends_with(" was not found."),
            "{}",
            notice.body()
        );
        // A different automount host still fails before stat.
        widget.cmd_add_dir("../../other-host/missing-child");
        let notice = cell::<crate::history_cell::system::SystemTextCell>(&widget, 1);
        assert!(notice.body().contains("network path"), "{}", notice.body());
        assert!(notice.is_error());
    }

    /// `/mcp` arg routing (2.1.206 `lJy`): bare `/mcp` and the `mke` menu
    /// tokens open the interactive listing; `help`/`-h`/`--help` render the
    /// usage line; an unrecognized action renders the byte-exact
    /// recognized-action message; `reconnect`/`enable`/`disable` reach the
    /// engine seam.
    #[test]
    fn cmd_mcp_routes_listing_reconnect_and_usage() {
        // Bare `/mcp` → focused listing view, no transcript dump.
        let mut w = widget();
        assert!(matches!(w.cmd_mcp(""), ChatOutcome::Continue));
        assert!(w.bottom_pane().view_stack().contains::<ScreenView>());

        // A menu token (`mke`) also opens the interactive panel.
        let mut w = widget();
        assert!(matches!(w.cmd_mcp("status"), ChatOutcome::Continue));
        assert!(w.bottom_pane().view_stack().contains::<ScreenView>());

        // A help token → the byte-exact usage line (informational, not error).
        let mut w = widget();
        assert!(matches!(w.cmd_mcp("--help"), ChatOutcome::Continue));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(
            sys.body(),
            "Usage: /mcp [reconnect|enable|disable [<server>|all]]. With no server name, applies to all."
        );
        assert!(!sys.is_error());

        // Unrecognized action → the exact 2.1.206 message, as an error.
        let mut w = widget();
        assert!(matches!(w.cmd_mcp("frobnicate"), ChatOutcome::Continue));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&w, 0);
        assert_eq!(
            sys.body(),
            "\"frobnicate\" isn't a recognized /mcp action. Try reconnect, enable, or disable."
        );
        assert!(sys.is_error());

        // `reconnect` without a wired handle → graceful "unavailable".
        let mut w = widget();
        assert!(matches!(w.cmd_mcp("reconnect"), ChatOutcome::Continue));
        assert!(cell::<crate::history_cell::system::SystemTextCell>(&w, 0)
            .body()
            .contains("unavailable"));

        // `enable`/`disable` are RECOGNIZED (route to the engine seam, not the
        // usage-line fallback) — without a wired handle they report "unavailable"
        // rather than the usage error.
        for cmd in ["enable", "disable foo", "disable all"] {
            let mut w = widget();
            assert!(matches!(w.cmd_mcp(cmd), ChatOutcome::Continue));
            let body = cell::<crate::history_cell::system::SystemTextCell>(&w, 0).body();
            assert!(body.contains("unavailable"), "{cmd}: {body}");
            assert!(
                !body.starts_with("Usage:"),
                "{cmd} must not hit usage: {body}"
            );
        }
    }

    #[test]
    fn cmd_mcp_inline_telemetry_emits_once_per_real_action_only() {
        for (cmd, expected_action) in [
            ("reconnect", "reconnect"),
            ("enable all", "enable"),
            ("disable foo", "disable"),
        ] {
            clear_test_mcp_command_inline_events();
            let mut w = widget();
            assert!(matches!(w.cmd_mcp(cmd), ChatOutcome::Continue));
            assert_eq!(
                take_test_mcp_command_inline_events(),
                vec![CapturedMcpCommandInlineEvent {
                    name: COMMAND_INLINE,
                    payload: serde_json::to_value(CommandInlinePayload {
                        action: Verified::assert_safe(expected_action.to_string()),
                    })
                    .unwrap(),
                }],
                "{cmd}"
            );
        }
    }

    #[test]
    fn cmd_mcp_inline_telemetry_does_not_fabricate_unknown_or_menu_actions() {
        for cmd in ["", "status", "--help", "frobnicate"] {
            clear_test_mcp_command_inline_events();
            let mut w = widget();
            assert!(matches!(w.cmd_mcp(cmd), ChatOutcome::Continue));
            assert!(
                take_test_mcp_command_inline_events().is_empty(),
                "{cmd:?} must not emit tengu_mcp_command_inline"
            );
        }
    }

    #[test]
    fn apply_startup_prefs_applies_persisted_vim_and_is_a_noop_on_none() {
        let mut w = widget();
        assert!(!w.bottom_pane().vim_enabled());
        // Persisted vim=true is applied at startup.
        w.apply_startup_prefs(Some(true), Some(true), None);
        assert!(w.bottom_pane().vim_enabled());
        // `None` (unset in settings) leaves the current state untouched.
        w.apply_startup_prefs(None, None, None);
        assert!(w.bottom_pane().vim_enabled());
        // Persisted vim=false turns it back off.
        w.apply_startup_prefs(Some(false), Some(false), None);
        assert!(!w.bottom_pane().vim_enabled());
    }

    /// A prompt-type command (InjectMessage): the model receives the handler's
    /// expanded template, but the transcript shows only the compact
    /// `/commit-push-pr` invocation the user typed — not the whole template
    /// echoed as a user message (claude-code displayed-metadata /
    /// hidden-isMeta parity).
    #[test]
    fn core_bridge_inject_message_submits_template_but_displays_invocation() {
        let mut widget = widget();
        let outcome = widget.cmd_commit_push_pr("");
        let ChatOutcome::Submit(payload, _, _, _token) = outcome else {
            panic!("prompt-type command must queue a turn");
        };
        // The model payload is the full expanded handler template …
        assert!(
            source_contains(&payload, "git status"),
            "model receives the expanded /commit-push-pr template: {payload:?}"
        );
        // … while the transcript shows only the compact invocation.
        let shown = cell::<crate::history_cell::message::UserTextCell>(&widget, 0).body();
        assert_eq!(
            shown, "/commit-push-pr",
            "transcript shows the invocation, not the template"
        );
    }

    /// A read-only command (Done{display}): output is rendered into the
    /// transcript as a non-error system message and the loop keeps running.
    #[test]
    fn core_bridge_done_renders_system_text() {
        let mut widget = widget();
        let outcome = widget.cmd_version("");
        assert!(matches!(outcome, ChatOutcome::Continue));
        let systext = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert_eq!(
            systext.body(),
            format!(
                "lingxi-cli {} ({})",
                env!("CARGO_PKG_VERSION"),
                option_env!("LINGXI_GIT_SHA_SHORT").unwrap_or("unknown"),
            ),
            "the direct TUI path must report host identity",
        );
        assert!(!systext.is_error(), "version output is not an error");
    }

    #[test]
    fn core_bridge_failed_renders_the_source_message_as_an_error() {
        struct FailedHandler;

        #[async_trait::async_trait]
        impl command_api::model::BuiltinCommandHandler for FailedHandler {
            async fn handle(
                &self,
                _args: &command_api::parser::ParsedSlashCommand,
            ) -> command_api::model::CommandResult {
                command_api::model::CommandResult::Failed {
                    source: lingxi_core::settings::SettingsError::source_failure(
                        "test_source",
                        "source failure detail".into(),
                        lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                            r#"{"detail":"preserved diagnostic"}"#,
                        )
                        .expect("valid diagnostic JSON"),
                        None,
                    ),
                }
            }

            fn name(&self) -> &str {
                "failed-test"
            }

            fn description(&self) -> &str {
                "test source failure"
            }
        }

        let mut widget = widget();
        assert!(matches!(
            widget.run_core_command("failed-test", "", &FailedHandler),
            ChatOutcome::Continue
        ));
        let error = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert_eq!(error.body(), "/failed-test failed: source failure detail");
        assert!(error.is_error());
        assert!(
            !widget.turn_running(),
            "a failed handler must not submit a turn"
        );
    }

    #[test]
    fn latest_local_commands_use_core_handlers_instead_of_model_dispatch() {
        let _env = crate::ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let prior_config_dir = std::env::var_os(branding::CONFIG_DIR_ENV);
        let config_dir = tempfile::tempdir().expect("powerup settings dir");
        std::env::set_var(branding::CONFIG_DIR_ENV, config_dir.path());

        let prior_brief = lingxi_core::host::session_flags::brief_mode_enabled();
        lingxi_core::host::session_flags::set_brief_mode_enabled(false);

        let mut brief_widget = widget();
        assert!(matches!(
            brief_widget.handle_slash("/brief".into()),
            Some(ChatOutcome::Continue)
        ));
        assert!(lingxi_core::host::session_flags::brief_mode_enabled());
        let brief = cell::<crate::history_cell::system::SystemTextCell>(&brief_widget, 0);
        assert_eq!(brief.body(), "Brief-only mode enabled");
        assert!(
            !brief_widget.turn_running(),
            "/brief must not start a model turn"
        );

        let mut powerup = widget();
        assert!(matches!(
            powerup.handle_slash("/powerup".into()),
            Some(ChatOutcome::Continue)
        ));
        let powerup_output = cell::<crate::history_cell::system::SystemTextCell>(&powerup, 0);
        assert!(powerup_output.body().contains("Power-ups"));
        assert!(powerup_output.body().contains("0/10 unlocked"));
        assert!(
            !powerup.turn_running(),
            "/powerup must not start a model turn"
        );

        lingxi_core::host::session_flags::set_brief_mode_enabled(prior_brief);
        match prior_config_dir {
            Some(value) => std::env::set_var(branding::CONFIG_DIR_ENV, value),
            None => std::env::remove_var(branding::CONFIG_DIR_ENV),
        }
    }

    /// A handler that echoes the `ParsedSlashCommand` the bridge built, so the
    /// test below can assert argument forwarding end-to-end.
    struct ArgEchoHandler;

    #[async_trait::async_trait]
    impl command_api::model::BuiltinCommandHandler for ArgEchoHandler {
        async fn handle(
            &self,
            args: &command_api::parser::ParsedSlashCommand,
        ) -> command_api::model::CommandResult {
            let raw_args = args
                .raw_args
                .string_at("")
                .expect("test raw arguments are valid source text");
            let positional_args = args
                .positional_args
                .iter()
                .map(|argument| {
                    argument
                        .string_at("")
                        .expect("test positional arguments are valid source text")
                })
                .collect::<Vec<_>>();
            command_api::model::CommandResult::Done {
                display: Some(
                    format!("raw=[{}] positional={:?}", raw_args, positional_args).into(),
                ),
            }
        }
        fn name(&self) -> &str {
            "arg-echo"
        }
        fn description(&self) -> &str {
            "test"
        }
    }

    /// The bridge forwards the argument tail into the handler's
    /// `ParsedSlashCommand`: `raw_args` verbatim and `positional_args`
    /// whitespace-split. Locks the plumbing for the arg-taking commands
    /// (`/commit fix bug`, `/review 123`, `/autocompact 20`).
    #[test]
    fn core_bridge_forwards_args_to_handler() {
        let mut widget = widget();
        let outcome = widget.run_core_command("arg-echo", "fix the bug", &ArgEchoHandler);
        assert!(matches!(outcome, ChatOutcome::Continue));
        let body = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0).body();
        assert!(
            body.contains("raw=[fix the bug]"),
            "raw_args forwarded verbatim: {body}"
        );
        assert!(
            body.contains(r#"positional=["fix", "the", "bug"]"#),
            "positional_args whitespace-split: {body}"
        );
    }

    #[test]
    fn bare_btw_reopens_the_most_recent_exchange_without_a_new_query() {
        let mut widget = widget();
        widget.last_btw_exchange = Some((
            "What changed?".to_string(),
            "Only the isolated answer.".to_string(),
        ));

        assert!(matches!(widget.cmd_btw(""), ChatOutcome::Continue));
        let body = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|view| view.as_any().downcast_ref::<ScreenView>())
            .expect("side-question screen")
            .body_text();
        assert!(body.contains("What changed?"), "{body}");
        assert!(body.contains("Only the isolated answer."), "{body}");
        assert_eq!(
            widget.last_btw_exchange.as_ref().unwrap().0,
            "What changed?",
            "reopening must not replace or re-run the exchange"
        );
    }

    // ===== OrchestratorHandle-backed commands. Driven by the reusable
    // `orchestrator::test_support::MockOrchestratorHandle` (a dev-dependency):
    // its read methods return defaults, which is all `/context` etc. need. =====

    /// A widget with a wired `MockOrchestratorHandle`. The `Arc` is returned too
    /// so a test can assert against the mock's recorded calls.
    fn widget_with_orchestrator() -> (
        ChatWidget,
        std::sync::Arc<orchestrator::test_support::MockOrchestratorHandle>,
    ) {
        let mock = std::sync::Arc::new(orchestrator::test_support::MockOrchestratorHandle::new());
        let mut widget = widget();
        widget.set_orchestrator(mock.clone());
        (widget, mock)
    }

    #[test]
    fn unadmitted_prompt_retains_exact_source_and_does_not_overwrite_new_draft() {
        let mut widget = widget();
        let units = vec![b'a' as u16, 0xd800, b'b' as u16];
        let prompt = lingxi_core::types::utf16_json::Utf16JsonProjection::root_string(
            String::from_utf16_lossy(&units),
            units.clone(),
        )
        .unwrap();
        let image = std::path::PathBuf::from("/tmp/recover-image.png");
        widget.pending_images.push(image.clone());
        let ChatOutcome::Submit(_, row_token, _, _) = widget.submit_prompt(prompt) else {
            panic!("submit")
        };
        widget.bottom_pane.restore_composer_text("newer draft");
        widget.apply_turn_event(TurnEvent::PromptAdmissionResolved {
            row_token,
            admitted: false,
        });
        assert_eq!(widget.bottom_pane.composer().text(), "newer draft");
        assert!(widget.pending_images.is_empty());
        assert_eq!(widget.recovered_prompts.len(), 1);
        widget.bottom_pane.restore_composer_text("");
        widget.restore_recovered_prompt_if_available();
        assert_eq!(widget.bottom_pane.composer().source_units(), units);
        assert_eq!(widget.pending_images, vec![image]);
        assert!(!widget.turn_running());
    }

    #[test]
    fn rejecting_queued_prompt_does_not_clear_an_unstarted_foreground_turn() {
        let mut widget = widget();
        let ChatOutcome::Submit(_, _, _, foreground) = widget.submit_prompt("first".into()) else {
            panic!("foreground submit");
        };
        let ChatOutcome::QueuePrompt(_, queued_row, _, _) = widget.submit_prompt("second".into())
        else {
            panic!("queued submit");
        };
        widget.apply_turn_event(TurnEvent::PromptAdmissionResolved {
            row_token: queued_row,
            admitted: false,
        });
        assert!(widget.turn_running());
        assert!(!foreground.is_cancelled());
        assert_eq!(widget.bottom_pane.composer().text(), "second");
    }

    #[test]
    fn rejected_prompt_does_not_overwrite_whitespace_draft() {
        let mut widget = widget();
        let ChatOutcome::Submit(_, row_token, _, _) = widget.submit_prompt("first".into()) else {
            panic!("foreground submit");
        };
        widget.bottom_pane.restore_composer_text("  \n ");
        widget.apply_turn_event(TurnEvent::PromptAdmissionResolved {
            row_token,
            admitted: false,
        });
        assert_eq!(widget.bottom_pane.composer().text(), "  \n ");
        assert_eq!(widget.recovered_prompts.len(), 1);
    }

    #[test]
    fn switch_drafts_restore_without_sending_or_losing_newer_input() {
        let mut original = widget();
        let ChatOutcome::Submit(_, row_token, _, _) = original.submit_prompt("older".into()) else {
            panic!("submit");
        };
        original.bottom_pane.restore_composer_text("  \n ");
        original.pending_images.push("/tmp/draft.png".into());
        let drafts = original.switch_drafts();
        assert_eq!(drafts.len(), 2);
        assert_eq!(drafts[1].row_token.as_deref(), Some(row_token.as_str()));
        let mut reopened = widget();
        reopened.restore_switch_drafts(drafts);
        assert_eq!(reopened.bottom_pane.composer().text(), "  \n ");
        assert_eq!(
            reopened.pending_images,
            vec![std::path::PathBuf::from("/tmp/draft.png")]
        );
        assert!(!reopened.turn_running());
        reopened.bottom_pane.restore_composer_text("");
        reopened.pending_images.clear();
        reopened.restore_recovered_prompt_if_available();
        assert_eq!(reopened.bottom_pane.composer().text(), "older");
    }

    #[test]
    fn context_manifest_opens_a_diagnostic_view() {
        let (mut widget, _) = widget_with_orchestrator();
        assert!(matches!(
            widget.cmd_context("manifest"),
            ChatOutcome::Continue
        ));
        assert!(widget.bottom_pane.has_active_view());
    }

    #[test]
    fn images_submitted_during_a_turn_remain_in_the_composer() {
        let mut widget = widget();
        widget.current_turn = Some(CancellationToken::new());
        widget
            .pending_images
            .push(std::path::PathBuf::from("/tmp/image.png"));
        assert!(matches!(
            widget.submit_prompt("follow up".into()),
            ChatOutcome::Continue
        ));
        assert_eq!(widget.bottom_pane.composer().text(), "follow up");
        assert_eq!(widget.pending_images.len(), 1);
    }

    #[test]
    fn background_exit_returns_the_durable_receipt_to_the_host() {
        let (mut view, _mock) = widget_with_orchestrator();
        match view.run_command(CommandAction::BackgroundAndExit) {
            ChatOutcome::BackgroundedExit(receipt) => {
                assert!(receipt.contains("mock-bg-abcd"));
                assert!(receipt.contains("could not be moved"));
            }
            _ => panic!("successful handoff must exit with its receipt"),
        }
        assert!(matches!(
            widget().run_command(CommandAction::BackgroundAndExit),
            ChatOutcome::Continue
        ));
    }

    /// (a) With a live handle wired, the interactive read-only commands open
    /// their screen views (not transcript cells): `/context` → the context
    /// grid, `/usage` → the Usage/Stats dialog.
    #[test]
    fn orchestrator_read_command_renders_done_text_when_wired() {
        use crate::bottom_pane::screen_view::ScreenView;
        let (mut widget, _mock) = widget_with_orchestrator();
        let outcome = widget.cmd_context("");
        assert!(matches!(outcome, ChatOutcome::Continue));
        let ctx_body = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| v.as_any().downcast_ref::<ScreenView>())
            .expect("context screen")
            .body_text();
        assert!(
            ctx_body.contains("Free space") && ctx_body.contains("Messages"),
            "/context grid rendered: {ctx_body}"
        );

        // The screen opens before any background usage read is applied.
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_usage(""), ChatOutcome::Continue));
        assert!(
            widget
                .bottom_pane()
                .view_stack()
                .contains::<crate::bottom_pane::screen_view::ScreenView>(),
            "/usage opened the interactive screen"
        );
        let body = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| {
                v.as_any()
                    .downcast_ref::<crate::bottom_pane::screen_view::ScreenView>()
            })
            .expect("usage screen")
            .body_text();
        assert!(
            body.contains("Loading session usage…"),
            "Usage tab shown: {body}"
        );
        assert!(!widget.needs_animated_redraw());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut paints = 0;
        loop {
            assert!(
                std::time::Instant::now() < deadline,
                "usage completion must request a paint"
            );
            if widget.pump_view_timeout() {
                paints += 1;
                let body = widget
                    .bottom_pane()
                    .view_stack()
                    .active()
                    .unwrap()
                    .as_any()
                    .downcast_ref::<ScreenView>()
                    .unwrap()
                    .body_text();
                assert!(body.contains("Session token usage"), "{body}");
                if body.contains("Model calls") {
                    break;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!((1..=2).contains(&paints));
        assert!(!widget.pump_view_timeout());
    }

    /// The `/stats` alias opens the Usage screen on its Stats tab (claude-code
    /// `defaultTab: n === "stats" ? "Stats" : "Usage"`), and `Tab` cycles to
    /// the other tab.
    #[test]
    fn usage_screen_stats_alias_opens_stats_tab_and_tab_switches() {
        use crate::bottom_pane::screen_view::ScreenView;
        let (mut widget, _mock) = widget_with_orchestrator();
        // Route through handle_slash so the invoked alias (`/stats`) is recorded.
        assert!(matches!(
            widget.handle_slash("/stats".into()),
            Some(ChatOutcome::Continue)
        ));
        let stats_body = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| v.as_any().downcast_ref::<ScreenView>())
            .expect("usage screen")
            .body_text();
        assert!(
            stats_body.contains("Total cost:"),
            "Stats tab first: {stats_body}"
        );
        assert!(
            stats_body.contains("‹Stats›"),
            "Stats tab active: {stats_body}"
        );
        // Tab cycles to the Usage tab.
        widget.handle_key(press(KeyCode::Tab));
        let usage_body = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| v.as_any().downcast_ref::<ScreenView>())
            .expect("usage screen")
            .body_text();
        assert!(
            usage_body.contains("Session token usage"),
            "Tab → Usage: {usage_body}"
        );
    }

    /// `/fork` dispatches to `ForkBackgroundHandler`: bare `/fork` copies the
    /// session (no usage gate), and a prompt uses the same background-copy seam.
    #[test]
    fn fork_command_wired_to_orchestrator_handle() {
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_fork(""), ChatOutcome::Continue));
        assert_eq!(
            cell::<crate::history_cell::system::SystemTextCell>(&widget, 0).body(),
            "Copied conversation into a new background session (mock-bg-abcd).",
        );

        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(
            widget.cmd_fork("investigate the bug"),
            ChatOutcome::Continue
        ));
        assert_eq!(
            cell::<crate::history_cell::system::SystemTextCell>(&widget, 0).body(),
            "Copied conversation into a new background session (mock-bg-abcd).",
        );
    }

    /// `/recap` dispatches to `RecapHandler` with the live handle (renders text
    /// via the isolated side query, never panics).
    #[test]
    fn recap_command_wired_to_orchestrator_handle() {
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_recap(""), ChatOutcome::Continue));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert!(
            !sys.body().is_empty(),
            "/recap rendered text via the handler"
        );
    }

    /// Unwired (no engine handle) → `/fork` and `/recap` are graceful error
    /// lines, never a panic.
    #[test]
    fn fork_recap_unavailable_when_unwired() {
        let mut w = widget();
        assert!(matches!(w.cmd_fork("x"), ChatOutcome::Continue));
        assert!(cell::<crate::history_cell::system::SystemTextCell>(&w, 0).is_error());

        let mut w2 = widget();
        assert!(matches!(w2.cmd_recap(""), ChatOutcome::Continue));
        assert!(cell::<crate::history_cell::system::SystemTextCell>(&w2, 0).is_error());
    }

    /// (b) `/stop` shows "Session stopped." then returns `ChatOutcome::Quit`
    /// (the plain `Done -> Continue` bridge would leave the TUI running).
    #[test]
    fn stop_command_shows_message_and_returns_quit() {
        let mut widget = widget();
        let outcome = widget.cmd_stop("");
        assert!(
            matches!(outcome, ChatOutcome::Quit),
            "/stop must quit the app"
        );
        let systext = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert_eq!(systext.body(), "Session stopped.");
        assert!(!systext.is_error());
    }

    /// (d) `/compact` returns `ChatOutcome::Compact(args)` — the CLI drives the
    /// real `force_compact()` off-loop. Returning the variant (rather than
    /// running it inline) is exactly what keeps the network call off the render
    /// thread's `block_on`.
    #[test]
    fn compact_command_returns_compact_outcome_off_loop() {
        let (mut widget, _mock) = widget_with_orchestrator();
        let outcome = widget.cmd_compact("");
        let ChatOutcome::Compact(args, token) = outcome else {
            panic!("/compact must return ChatOutcome::Compact");
        };
        assert_eq!(args, "");
        assert!(!token.is_cancelled());
    }

    #[test]
    fn compact_command_token_is_cancelled_by_interrupt() {
        let (mut widget, _mock) = widget_with_orchestrator();
        let ChatOutcome::Compact(_, token) = widget.cmd_compact("focus") else {
            panic!("/compact must return a cancellation token");
        };

        assert!(matches!(
            widget.on_pane_outcome(BottomPaneOutcome::Interrupt),
            ChatOutcome::Continue
        ));
        assert!(token.is_cancelled(), "Esc/Ctrl-C must cancel compaction");
        // The submit block STAYS until the compact task acknowledges with
        // `CompactEnded` — clearing on Esc would let a new prompt race the
        // cancelled task's history swap (its last cancel checkpoint may
        // already be behind it).
        assert!(
            widget.current_compaction.is_some(),
            "current_compaction held until CompactEnded acknowledges"
        );
        assert!(
            widget.pane_status().compact_percent.is_none(),
            "the progress bar hides immediately on Esc"
        );
        assert!(
            widget.transcript.is_empty(),
            "compaction cancellation uses its own notice, not a fake turn interrupt"
        );
        // The task's acknowledgement releases the block.
        widget.apply_turn_event(TurnEvent::CompactEnded);
        assert!(widget.current_compaction.is_none());
    }

    #[test]
    fn compact_rejects_overlapping_compaction_and_live_turn_without_queueing() {
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(
            widget.cmd_compact("first"),
            ChatOutcome::Compact(_, _)
        ));
        assert!(matches!(
            widget.cmd_compact("second"),
            ChatOutcome::Continue
        ));
        let duplicate = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert_eq!(duplicate.body(), "Compaction already in progress");
        assert!(duplicate.is_error());

        widget.apply_turn_event(TurnEvent::CompactEnded);
        assert!(matches!(
            widget.submit_prompt("running".into()),
            ChatOutcome::Submit(_, _, _, _)
        ));
        let transcript_len = cells(&widget).len();
        assert!(matches!(
            widget.handle_slash("/compact preserve decisions".into()),
            Some(ChatOutcome::Continue)
        ));
        assert_eq!(cells(&widget).len(), transcript_len);
        assert!(!widget.current_turn.as_ref().unwrap().is_cancelled());
        assert!(widget.queued_compact.is_none());
        assert!(widget.current_turn.is_some());
        assert!(widget.current_compaction.is_none());

        // Editing remains live after refusal; feedback must not consume the
        // composer's follow-up draft.
        for ch in "draft".chars() {
            assert!(matches!(
                widget.handle_key(press(KeyCode::Char(ch))),
                ChatOutcome::Continue
            ));
        }
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert_eq!(widget.bottom_pane().composer().text(), "draft");

        assert!(widget.take_ready_compact().is_none());
        assert!(widget.current_compaction.is_none());
    }

    #[test]
    fn enter_during_compaction_keeps_composer_buffer_unsubmitted() {
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_compact(""), ChatOutcome::Compact(_, _)));

        assert!(matches!(
            widget.handle_key(press(KeyCode::Char('x'))),
            ChatOutcome::Continue
        ));
        assert!(matches!(
            widget.handle_key(press(KeyCode::Enter)),
            ChatOutcome::Continue
        ));
        assert_eq!(
            widget.bottom_pane().composer().text(),
            "x",
            "plain Enter must not start a turn against the pre-compact history"
        );
        assert!(widget.current_turn.is_none());
    }

    /// `CompactStarted` flips the pane into claude-code's compacting state:
    /// `running` with a `Compacting conversation…` message + a `compact_percent`
    /// (so the progress bar renders). `CompactEnded` clears it back to idle.
    #[test]
    fn compact_started_shows_progress_then_ended_clears_it() {
        let (mut widget, _mock) = widget_with_orchestrator();
        // Idle: no compaction, not running.
        let idle = widget.pane_status();
        assert!(!idle.running && idle.compact_percent.is_none());

        assert!(matches!(widget.cmd_compact(""), ChatOutcome::Compact(_, _)));
        widget.apply_turn_event(TurnEvent::CompactStarted);
        let during = widget.pane_status();
        assert!(during.running, "compaction shows the running status row");
        assert!(during.compact_sweep_ms.is_some());
        widget.start = std::time::Instant::now() - Duration::from_millis(5_000);
        assert!(widget.pane_status().compact_sweep_ms.is_some());
        assert!(
            during.text.contains("Compacting conversation"),
            "message: {:?}",
            during.text
        );
        assert!(
            during.compact_percent.is_some(),
            "a percent drives the progress bar"
        );

        widget.apply_turn_event(TurnEvent::CompactEnded);
        let after = widget.pane_status();
        assert!(after.compact_sweep_ms.is_none());
        assert!(
            !after.running && after.compact_percent.is_none(),
            "compaction end returns to idle"
        );
    }

    #[test]
    fn compact_unknown_has_no_estimate_and_all_terminal_phases_stop_progress() {
        for terminal in ["complete", "error", "cancelled", "skipped"] {
            let mut widget = widget();
            widget.apply_turn_event(TurnEvent::TurnStarted);
            widget.apply_turn_event(TurnEvent::CompactPhase {
                phase: "future_phase".into(),
            });
            assert!(widget.pane_status().running);
            assert_eq!(widget.pane_status().compact_percent, None);
            widget.apply_turn_event(TurnEvent::CompactPhase {
                phase: "preparing".into(),
            });
            assert_eq!(widget.pane_status().compact_percent, Some(0));
            widget.apply_turn_event(TurnEvent::CompactPhase {
                phase: terminal.into(),
            });
            assert_eq!(widget.pane_status().compact_percent, None);
            assert!(widget.compacting_phase.is_none());
            widget.apply_turn_event(TurnEvent::CompactPhase {
                phase: terminal.into(),
            });
            assert_eq!(widget.pane_status().compact_percent, None);
        }
    }

    #[test]
    fn compact_engine_phases_start_once_and_finish_without_waiting_for_turn_end() {
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_compact(""), ChatOutcome::Compact(_, _)));
        widget.apply_turn_event(TurnEvent::CompactPhase {
            phase: "preparing".into(),
        });
        assert_eq!(widget.pane_status().compact_percent, Some(0));
        widget.apply_turn_event(TurnEvent::CompactPhase {
            phase: "summarizing".into(),
        });
        let start = std::time::Instant::now() - std::time::Duration::from_secs(90);
        widget.compacting_started_at = Some(start);
        for phase in ["summarizing", "preparing"] {
            widget.apply_turn_event(TurnEvent::CompactPhase {
                phase: phase.into(),
            });
            assert_eq!(widget.compacting_started_at, Some(start));
            assert_eq!(widget.pane_status().compact_percent, Some(57));
        }
        widget.apply_turn_event(TurnEvent::CompactPhase {
            phase: "restoring".into(),
        });
        let restoration_start = widget.compacting_started_at;
        assert_ne!(restoration_start, Some(start));
        assert_eq!(widget.pane_status().compact_percent, Some(85));
        widget.apply_turn_event(TurnEvent::CompactPhase {
            phase: "summarizing".into(),
        });
        assert_eq!(widget.compacting_started_at, restoration_start);
        widget.apply_turn_event(TurnEvent::CompactPhase {
            phase: "future_phase".into(),
        });
        assert_eq!(widget.pane_status().compact_percent, None);
        widget.apply_turn_event(TurnEvent::CompactPhase {
            phase: "preparing".into(),
        });
        assert_eq!(widget.compacting_started_at, restoration_start);
        assert_eq!(widget.pane_status().compact_percent, Some(85));
        widget.apply_turn_event(TurnEvent::CompactPhase {
            phase: "error".into(),
        });
        assert!(widget.compacting_started_at.is_none());
        assert!(widget.compacting_phase.is_none());
        assert!(
            widget.current_compaction.is_some(),
            "manual guard remains until the command returns"
        );
        widget.apply_turn_event(TurnEvent::CompactEnded);
        assert!(widget.current_compaction.is_none());
    }

    /// An AUTO/reactive compaction (mid-turn) has no `CompactEnded` sender:
    /// its bar clears on `CompactionCompleted` (success) or the `TurnEnded`
    /// boundary (failure backstop) — otherwise `Compacting conversation…`
    /// would stick forever after an auto-compact.
    #[test]
    fn auto_compaction_indicator_clears_on_completed_and_on_turn_end() {
        // Success path: CompactStarted → CompactionCompleted clears the bar.
        let mut w1 = widget();
        w1.apply_turn_event(TurnEvent::TurnStarted);
        w1.apply_turn_event(TurnEvent::CompactStarted);
        assert!(w1.pane_status().compact_percent.is_some());
        w1.apply_turn_event(TurnEvent::CompactionCompleted {
            messages_before: 40,
            messages_after: 8,
            bytes_saved: 1024,
            summary: client::protocol::text::ClientTextDto::from_utf8("Summary:\nauto compact"),
        });
        assert!(
            w1.pane_status().compact_percent.is_none(),
            "successful auto-compact clears the progress bar"
        );

        // Failure path: CompactStarted mid-turn, no completion — the turn
        // boundary clears it.
        let mut w2 = widget();
        w2.apply_turn_event(TurnEvent::TurnStarted);
        w2.apply_turn_event(TurnEvent::CompactStarted);
        assert!(w2.pane_status().compact_percent.is_some());
        w2.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert!(
            w2.pane_status().compact_percent.is_none(),
            "turn boundary is the failed-auto-compact backstop"
        );
    }

    /// A MANUAL `/compact` (current_compaction set) must survive a stray
    /// `TurnEnded` — its own `CompactEnded` clears the bar.
    #[test]
    fn manual_compaction_indicator_survives_turn_end() {
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_compact(""), ChatOutcome::Compact(_, _)));
        widget.apply_turn_event(TurnEvent::CompactStarted);
        assert!(widget.pane_status().compact_percent.is_some());
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert!(
            widget.pane_status().compact_percent.is_some(),
            "manual compaction bar is cleared by CompactEnded, not TurnEnded"
        );
        widget.apply_turn_event(TurnEvent::CompactEnded);
        assert!(widget.pane_status().compact_percent.is_none());
    }

    /// (c) Unwired (`None`, every existing test widget), each new command is a
    /// graceful no-op: it renders an "unavailable" error line and keeps running
    /// — never panics. `/stop` is handle-independent, so it still quits.
    #[test]
    fn orchestrator_commands_are_graceful_noops_when_unwired() {
        let commands: &[(&str, fn(&mut ChatWidget, &str) -> ChatOutcome)] = &[
            ("/context", ChatWidget::cmd_context),
            ("/usage", ChatWidget::cmd_usage),
            ("/effort", ChatWidget::cmd_effort),
            ("/goal", ChatWidget::cmd_goal),
            ("/reload-skills", ChatWidget::cmd_reload_skills),
            ("/compact", ChatWidget::cmd_compact),
        ];
        for (name, run) in commands {
            let mut widget = widget();
            let outcome = run(&mut widget, "");
            assert!(
                matches!(outcome, ChatOutcome::Continue),
                "{name} unwired must Continue (no-op)"
            );
            let systext = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
            assert!(systext.is_error(), "{name} unwired renders an error line");
            assert!(
                systext.body().contains("unavailable"),
                "{name} unwired body: {}",
                systext.body()
            );
        }
        // /stop needs no handle: it quits regardless.
        let mut widget = widget();
        assert!(matches!(widget.cmd_stop(""), ChatOutcome::Quit));
    }

    /// `/goal` keeps its goal across invocations: setting a condition arms a
    /// turn, and a later status call on the SAME widget reports the active goal.
    /// A fresh per-call handler would report "No goal set" — this proves the ONE
    /// persistent `GoalHandler` instance retains its handler-local state.
    #[test]
    fn goal_handler_persists_state_across_invocations() {
        let (mut widget, _mock) = widget_with_orchestrator();
        let outcome = widget.cmd_goal("finish the task");
        assert!(
            matches!(outcome, ChatOutcome::Submit(..)),
            "/goal <condition> arms a turn (InjectMessage)"
        );
        let outcome = widget.cmd_goal("");
        assert!(matches!(outcome, ChatOutcome::Continue));
        // cells: [UserText "/goal finish the task", SystemText status].
        let status = cell::<crate::history_cell::system::SystemTextCell>(&widget, 1);
        assert!(
            status.body().lines().next() == Some("Goal active")
                && status
                    .body()
                    .lines()
                    .any(|line| line == "Goal: finish the task"),
            "status echoes the persisted goal: {}",
            status.body()
        );
    }

    /// `/reload-skills` reloads the wired shared registry and reports the count.
    ///
    /// The registry must actually CARRY the handler: `cmd_reload_skills` guards
    /// on `get_handler("reload-skills")`, so wiring an empty registry only ever
    /// exercised the "configured handler missing" arm — the test asserted the
    /// success path while proving the failure path.
    ///
    /// Roots are a temp dir, not the developer's real cwd/home: the handler
    /// walks them for skills, and `ReloadSkillsHandler::new` would make the
    /// count depend on whatever is installed on the machine running the test.
    #[test]
    fn reload_skills_reports_count_when_registry_wired() {
        let mut widget = widget();
        let registry =
            std::sync::Arc::new(tokio::sync::RwLock::new(command_api::CommandRegistry::new()));
        let empty = tempfile::tempdir().expect("tempdir");
        {
            let handler =
                std::sync::Arc::new(command_api::builtins::ReloadSkillsHandler::with_all_roots(
                    std::sync::Arc::clone(&registry),
                    empty.path().to_path_buf(),
                    empty.path().to_path_buf(),
                    None,
                    empty.path().to_path_buf(),
                    Vec::new(),
                    false,
                ));
            registry
                .try_write()
                .expect("uncontended")
                .register_builtin_handler(handler);
        }
        widget.set_command_registry(registry);
        let outcome = widget.cmd_reload_skills("");
        assert!(matches!(outcome, ChatOutcome::RefreshCommandCatalog));
        let systext = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert!(
            systext.body().contains("Reloaded skills:"),
            "reload message: {}",
            systext.body()
        );
        assert!(!systext.is_error());
    }

    #[test]
    fn insights_uses_the_registered_runtime_report_provider() {
        struct TestInsightsProvider;

        #[async_trait::async_trait]
        impl command_api::builtins::insights::InsightsReportProvider for TestInsightsProvider {
            fn command_availability(
                &self,
            ) -> command_api::builtins::insights::InsightsCommandAvailability {
                command_api::builtins::insights::InsightsCommandAvailability {
                    workspace_available: Some(true),
                    allow_insights: Some(true),
                }
            }

            async fn generate_report(
                &self,
            ) -> Result<
                command_api::builtins::insights::InsightsReport,
                lingxi_core::types::utf16_json::Utf16JsonProjection,
            > {
                Ok(command_api::builtins::insights::InsightsReport {
                    insights_json: r#"{"source":"runtime-provider"}"#.into(),
                    report_url: "file:///tmp/runtime-provider.html".into(),
                    html_path: "/tmp/runtime-provider.html".into(),
                    facets_directory: "/tmp/runtime-provider-facets".into(),
                    summary_header: "runtime-provider header\n".into(),
                    summary_text: "runtime-provider summary".into(),
                    auto_mode_recommendation: None,
                })
            }
        }

        let mut registry = command_api::CommandRegistry::new();
        assert!(command_api::builtins::register_insights_command(
            &mut registry,
            std::sync::Arc::new(TestInsightsProvider),
        ));

        let mut widget = widget();
        widget.set_command_registry(std::sync::Arc::new(tokio::sync::RwLock::new(registry)));
        let ChatOutcome::Submit(prompt, _, _, _) = widget.cmd_insights("") else {
            panic!("a registered, available insights provider should submit its report prompt");
        };
        let prompt = prompt.string_at("").expect("root prompt string");
        assert!(prompt.contains("runtime-provider"), "{prompt}");
        assert!(
            prompt.contains("file:///tmp/runtime-provider.html"),
            "{prompt}"
        );
    }

    #[test]
    fn model_label_follows_session_selection_and_respects_mod_descriptions() {
        let mut widget = widget_with_models();
        let refresh = |description: &str| TurnEvent::CommandCatalogRefreshed {
            commands: vec![tui_core::orchestrator_bridge::CommandCatalogEntry {
                name: "/model".into(),
                description: description.into(),
                menu_description: None,
                aliases: vec![],
                hidden: false,
                builtin: true,
                replaces_builtin: true,
                argument_hint: Some("[model]".into()),
                argument_names: Vec::new(),
            }],
        };
        widget.apply_turn_event(refresh(crate::command::MODEL_DESCRIPTION));
        widget.cmd_help("model");
        assert!(last_system_text(&widget).contains("Switch model (currently Opus)"));
        widget.set_current_model("claude-sonnet-5", Some("anthropic"));
        widget.cmd_help("model");
        assert!(last_system_text(&widget).contains("Switch model (currently Sonnet)"));
        widget.apply_turn_event(refresh("Choose provider"));
        widget.cmd_help("model");
        assert!(last_system_text(&widget).contains("Choose provider"));
    }

    #[test]
    fn command_catalog_refresh_event_updates_open_popup_without_losing_input() {
        let mut widget = widget();
        for ch in "/pla".chars() {
            let _ = widget.bottom_pane.handle_key(press(KeyCode::Char(ch)));
        }
        widget.apply_turn_event(TurnEvent::CommandCatalogRefreshed {
            commands: vec![tui_core::orchestrator_bridge::CommandCatalogEntry {
                name: "/plan-plugin".into(),
                description: "plugin plan command".into(),
                menu_description: Some("plugin command".into()),
                aliases: vec!["/pp".into()],
                hidden: false,
                builtin: false,
                replaces_builtin: false,
                argument_hint: None,
                argument_names: Vec::new(),
            }],
        });

        assert_eq!(widget.bottom_pane.composer().text(), "/pla");
        let candidates = widget
            .bottom_pane
            .completion()
            .expect("completion remains open")
            .items()
            .iter()
            .map(|item| item.insert.display())
            .collect::<Vec<_>>();
        assert!(candidates
            .iter()
            .any(|candidate| candidate == "/plan-plugin"));
    }

    /// A registry-backed command (`/loop`, a user command, a skill) that is NOT
    /// a static builtin routes to OFF-LOOP dispatch (`ChatOutcome::DispatchSlash`)
    /// after echoing the invocation — so a typed `/loop …` actually schedules
    /// instead of being sent to the model as literal text. Anything the registry
    /// doesn't know still falls through as a normal prompt (`None`).
    #[test]
    fn handle_slash_routes_registry_command_to_dispatch() {
        let mut widget = widget();
        let mut reg = command_api::CommandRegistry::new();
        reg.register_command(command_api::SlashCommand {
            name: "loop".into(),
            description: "run a task on a loop".into(),
            source: command_api::CommandSource::Bundled,
            kind: command_api::SlashCommandKind::Bundled {
                frontmatter: command_api::CommandFrontmatter::default(),
                prompt_fn: None,
            },
            loaded_from: Some("bundled".to_string()),
            ..command_api::SlashCommand::default()
        });
        let registry = std::sync::Arc::new(tokio::sync::RwLock::new(reg));
        widget.set_command_registry(registry);

        let Some(ChatOutcome::DispatchSlash(input, _, _token)) =
            widget.handle_slash("/loop 5m go".into())
        else {
            panic!("a registry-backed command must route to DispatchSlash");
        };
        assert_eq!(
            input.string_units(""),
            Some("/loop 5m go".encode_utf16().collect::<Vec<_>>())
        );
        // Dispatch alone does not start a model turn.
        assert!(!widget.turn_running());
        // The raw invocation is echoed as the user's turn message.
        let shown = cell::<crate::history_cell::message::UserTextCell>(&widget, 0).body();
        assert_eq!(shown, "/loop 5m go");

        // An unregistered slash command still falls through as a normal prompt.
        assert!(widget.handle_slash("/totally-unknown".into()).is_none());
    }

    #[test]
    fn registry_slash_dispatch_drains_its_images_instead_of_leaking_to_next_prompt() {
        let path = std::env::temp_dir().join(format!(
            "tui-chatwidget-slash-image-{}-{}.png",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, b"\x89PNG\r\n\x1a\n").expect("write fixture image");

        let mut widget = widget();
        assert!(matches!(
            widget.push_image(&path.display().to_string()),
            ChatOutcome::Continue
        ));
        let mut registry = command_api::CommandRegistry::new();
        registry.register_command(command_api::SlashCommand {
            name: "loop".into(),
            description: "run a task on a loop".into(),
            source: command_api::CommandSource::Bundled,
            kind: command_api::SlashCommandKind::Bundled {
                frontmatter: command_api::CommandFrontmatter::default(),
                prompt_fn: None,
            },
            loaded_from: Some("bundled".to_string()),
            ..command_api::SlashCommand::default()
        });
        widget.set_command_registry(std::sync::Arc::new(tokio::sync::RwLock::new(registry)));

        typ(&mut widget, "/loop 5m inspect this image");
        let ChatOutcome::DispatchSlash(input, images, dispatch) =
            widget.handle_key(press(KeyCode::Enter))
        else {
            panic!("a registry-backed command must route to DispatchSlash");
        };
        assert_eq!(input.string_at(""), Some("/loop 5m inspect this image"));
        assert_eq!(images, vec![path.clone()]);
        assert!(widget.pending_images.is_empty());

        // The fixture has delivered this batch to the slash handler; model its
        // completion before asserting that the next ordinary turn can start.
        dispatch.completed.cancel();
        typ(&mut widget, "next prompt");
        let ChatOutcome::Submit(_, _, later_images, _) = widget.handle_key(press(KeyCode::Enter))
        else {
            panic!("the next ordinary prompt should submit normally");
        };
        assert!(
            later_images.is_empty(),
            "slash image must not leak to next turn"
        );
        std::fs::remove_file(path).ok();
    }

    #[test]
    fn cancelled_slash_restore_prepends_its_batch_without_overwriting_new_images() {
        let first = std::env::temp_dir().join(format!(
            "tui-chatwidget-slash-image-first-{}-{}.png",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let second = std::env::temp_dir().join(format!(
            "tui-chatwidget-slash-image-second-{}-{}.png",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&first, b"\x89PNG\r\n\x1a\n").unwrap();
        std::fs::write(&second, b"\x89PNG\r\n\x1a\n").unwrap();

        let mut widget = widget();
        widget.push_image(&first.display().to_string());
        let mut registry = command_api::CommandRegistry::new();
        registry.register_command(command_api::SlashCommand {
            name: "loop".into(),
            description: "run a task on a loop".into(),
            source: command_api::CommandSource::Bundled,
            kind: command_api::SlashCommandKind::Bundled {
                frontmatter: command_api::CommandFrontmatter::default(),
                prompt_fn: None,
            },
            loaded_from: Some("bundled".to_string()),
            ..command_api::SlashCommand::default()
        });
        widget.set_command_registry(std::sync::Arc::new(tokio::sync::RwLock::new(registry)));
        typ(&mut widget, "/loop 5m inspect this image");
        let ChatOutcome::DispatchSlash(_, images, dispatch) =
            widget.handle_key(press(KeyCode::Enter))
        else {
            panic!("a registry-backed command must dispatch");
        };
        assert_eq!(images, vec![first.clone()]);

        widget.push_image(&second.display().to_string());
        // The off-loop slash was cancelled before model admission. Its image
        // resolution returns the submitted batch while the second image stays
        // queued, then its completion releases the pending-dispatch admission.
        dispatch.cancel();
        widget.apply_turn_event(TurnEvent::SlashImagesResolved {
            dispatch_id: dispatch.image_restore_id,
            image_paths: Some(images),
        });
        assert_eq!(widget.pending_images, vec![first.clone(), second.clone()]);

        // A duplicate completion for the same dispatch is ignored, and neither
        // image is replaced or duplicated in the next submitted prompt.
        widget.apply_turn_event(TurnEvent::SlashImagesResolved {
            dispatch_id: dispatch.image_restore_id,
            image_paths: Some(vec![first.clone()]),
        });
        assert_eq!(widget.pending_images, vec![first.clone(), second.clone()]);
        dispatch.completed.cancel();
        typ(&mut widget, "next prompt");
        let ChatOutcome::Submit(_, _, later_images, _) = widget.handle_key(press(KeyCode::Enter))
        else {
            panic!("the next ordinary prompt should submit normally");
        };
        assert_eq!(later_images, vec![first, second]);
        std::fs::remove_file(later_images[0].clone()).ok();
        std::fs::remove_file(later_images[1].clone()).ok();
    }

    #[test]
    fn slash_parse_failure_shows_native_hint_without_model_turn() {
        let mut w = widget();
        let outcome = w.handle_slash("/   ".into());
        assert!(matches!(outcome, Some(ChatOutcome::Continue)));
        assert!(!w.turn_running());
        assert_eq!(
            cell::<crate::history_cell::system::SystemTextCell>(&w, 0).body(),
            "Commands are in the form `/command [args]`"
        );

        let mut leading_space = widget();
        assert!(leading_space.handle_slash(" /   ".into()).is_none());
    }

    #[test]
    fn registry_slash_route_keeps_exact_source_name_and_arguments() {
        use command_api::{CommandSource, SlashCommand, SlashCommandKind};
        use lingxi_core::types::utf16_json::Utf16JsonProjection;

        let mut widget = widget();
        let mut registry = command_api::CommandRegistry::new();
        registry.register_command(SlashCommand {
            name: Utf16JsonProjection::parse(r#""plug\ud800""#).unwrap(),
            description: "Source command".into(),
            source: CommandSource::Bundled,
            kind: SlashCommandKind::Markdown {
                file_path: "/tmp/source-command.md".into(),
                frontmatter: command_api::CommandFrontmatter::default(),
                prompt_template: "source".into(),
            },
            ..SlashCommand::default()
        });
        widget.set_command_registry(std::sync::Arc::new(tokio::sync::RwLock::new(registry)));

        let input = Utf16JsonProjection::parse(r#""/plug\ud800 arg\udfff""#).unwrap();
        let expected_units = input.string_units("").unwrap();
        let Some(ChatOutcome::DispatchSlash(dispatched, _, _)) = widget.handle_slash(input) else {
            panic!("source registry command should dispatch");
        };
        assert_eq!(dispatched.string_units(""), Some(expected_units));
    }

    #[test]
    fn submitted_model_prompt_keeps_exact_source_units() {
        use lingxi_core::types::utf16_json::Utf16JsonProjection;

        let mut widget = widget();
        let input = Utf16JsonProjection::parse(r#""prompt\ud800""#).unwrap();
        let expected_units = input.string_units("").unwrap();
        let ChatOutcome::Submit(prompt, _, _, _) = widget.dispatch_submission(input) else {
            panic!("ordinary input should submit as a model prompt");
        };
        assert_eq!(prompt.string_units(""), Some(expected_units));
    }

    #[test]
    fn dispatch_local_stop_preserves_active_teammate_token() {
        let mut widget = widget();
        let active = CancellationToken::new();
        widget.apply_turn_event(TurnEvent::TurnStartedWithCancel(active.clone()));
        let ChatOutcome::DispatchSlash(_, _, pending) =
            widget.dispatch_registry_slash("/stop".into())
        else {
            panic!("local command must be dispatched");
        };
        widget.apply_turn_event(TurnEvent::SystemNotice {
            body: "Stopped".into(),
            is_error: false,
        });
        assert!(widget.turn_running());
        assert!(widget.accepts_turn_events);
        widget.current_turn.as_ref().unwrap().cancel();
        assert!(active.is_cancelled());
        assert!(!pending.is_cancelled());
    }

    #[test]
    fn explicit_cancellation_stops_pending_slash_and_queued_followup() {
        let mut widget = widget();
        let ChatOutcome::DispatchSlash(_, _, pending) =
            widget.dispatch_registry_slash("/slow-skill".into())
        else {
            panic!("dispatch")
        };
        assert!(matches!(
            widget.submit_prompt("followup".into()),
            ChatOutcome::QueuePrompt(..)
        ));
        assert!(widget.current_turn.is_none());
        widget.cancel_active_turn();
        assert!(pending.is_cancelled());
        assert!(widget.pending_slash_dispatches.is_empty());
    }

    #[test]
    fn interrupt_cancels_pending_slash_without_losing_active_teammate_owner() {
        let mut widget = widget();
        let active = CancellationToken::new();
        widget.apply_turn_event(TurnEvent::TurnStartedWithCancel(active.clone()));
        let ChatOutcome::DispatchSlash(_, _, pending) =
            widget.dispatch_registry_slash("/slow-skill".into())
        else {
            panic!("dispatch")
        };
        widget.on_pane_outcome(BottomPaneOutcome::Interrupt);
        assert!(active.is_cancelled());
        assert!(pending.is_cancelled());
        assert!(
            widget.current_turn.is_some(),
            "active turn owns its end event"
        );
    }

    #[test]
    fn cancelling_pending_slash_does_not_cancel_later_new_input() {
        let mut widget = widget();
        let ChatOutcome::DispatchSlash(_, _, pending) =
            widget.dispatch_registry_slash("/slow".into())
        else {
            panic!("dispatch")
        };
        let ChatOutcome::QueuePrompt(_, _, _, old_owner) = widget.submit_prompt("old".into())
        else {
            panic!("queue")
        };
        widget.on_pane_outcome(BottomPaneOutcome::Interrupt);
        assert!(pending.is_cancelled());
        assert!(old_owner.is_cancelled());
        let ChatOutcome::Submit(_, _, _, new_owner) = widget.submit_prompt("new".into()) else {
            panic!("new turn")
        };
        assert!(!new_owner.is_cancelled());
    }

    #[test]
    fn completed_local_dispatch_does_not_leave_followup_queued() {
        let mut widget = widget();
        let ChatOutcome::DispatchSlash(_, _, completed) =
            widget.dispatch_registry_slash("/local".into())
        else {
            panic!("dispatch")
        };
        completed.completed.cancel(); // host completion guard
        assert!(matches!(
            widget.submit_prompt("next".into()),
            ChatOutcome::Submit(..)
        ));
    }

    /// The static `/worktree` palette row must still execute through the live
    /// registry off-loop, preserving its exact argument tail for the desktop
    /// handler.
    #[test]
    fn handle_slash_routes_worktree_builtin_to_registry_dispatch() {
        let mut widget = widget();
        let Some(ChatOutcome::DispatchSlash(input, _, _token)) =
            widget.handle_slash("/worktree remove --discard".into())
        else {
            panic!("/worktree must route to DispatchSlash");
        };
        assert_eq!(input.string_at(""), Some("/worktree remove --discard"));
        assert!(!widget.turn_running());
        let shown = cell::<crate::history_cell::message::UserTextCell>(&widget, 0).body();
        assert_eq!(shown, "/worktree remove --discard");
    }

    #[cfg(not(lingxi_fusion))]
    #[test]
    fn disabled_fusion_cannot_open_setup_or_dispatch_a_turn() {
        for raw in [
            "/fusion setup",
            "/fusion clean",
            "/FUSION inspect",
            "/fusion --strategy user:x test",
        ] {
            let mut widget = widget();
            widget.set_fusion_settings(fusion_settings(true));
            assert!(matches!(
                widget.handle_slash(raw.into()),
                Some(ChatOutcome::Continue)
            ));
            assert!(!setup_view_is_open(&widget));
            assert!(!widget.turn_running());
        }
    }

    /// The static `/fusion` palette row must still execute through the live
    /// registry off-loop, preserving its exact argument tail for the desktop
    /// handler.
    #[test]
    #[cfg(lingxi_fusion)]
    fn handle_slash_routes_fusion_builtin_to_registry_dispatch() {
        let mut widget = widget();
        let Some(ChatOutcome::DispatchSlash(input, _, _token)) =
            widget.handle_slash("/fusion --fast review locking".into())
        else {
            panic!("/fusion must route to DispatchSlash");
        };
        assert_eq!(input.string_at(""), Some("/fusion --fast review locking"));
        assert!(!widget.turn_running());
        let shown = cell::<crate::history_cell::message::UserTextCell>(&widget, 0).body();
        assert_eq!(shown, "/fusion --fast review locking");
    }

    fn fusion_settings(
        configured: bool,
    ) -> std::sync::Arc<std::sync::Mutex<crate::fusion::setup::FusionSettingsSnapshot>> {
        let roles = if configured {
            lingxi_core::host::fusion_setup::FusionModelRoles {
                panels: vec![
                    lingxi_core::host::FusionModelChoice::new("anthropic", "claude-opus-5"),
                    lingxi_core::host::FusionModelChoice::new("openai", "gpt-5.6-sol"),
                ],
                analyst: Some(lingxi_core::host::FusionModelChoice::new(
                    "openai",
                    "gpt-5.6-sol",
                )),
            }
        } else {
            lingxi_core::host::fusion_setup::FusionModelRoles::default()
        };
        std::sync::Arc::new(std::sync::Mutex::new(
            crate::fusion::setup::FusionSettingsSnapshot {
                roles,
                enabled: false,
                max_panel: 8,
                ..Default::default()
            },
        ))
    }

    fn setup_view_is_open(widget: &ChatWidget) -> bool {
        widget
            .bottom_pane
            .view_stack()
            .contains::<crate::bottom_pane::fusion_setup_view::FusionSetupView>()
    }

    #[test]
    #[cfg(lingxi_fusion)]
    fn fusion_setup_opens_the_wizard_instead_of_dispatching_a_turn() {
        let mut widget = widget();
        widget.set_fusion_settings(fusion_settings(true));
        assert!(matches!(
            widget.handle_slash("/fusion setup".into()),
            Some(ChatOutcome::Continue)
        ));
        assert!(setup_view_is_open(&widget));
        assert!(
            cells(&widget).is_empty(),
            "`setup` is a UI command, not a turn — it must not echo a prompt"
        );
    }

    /// The engine would refuse this run at preflight with `NotConfigured`. An
    /// error the operator cannot act on from where they are standing is worse
    /// than the question that fixes it — but the typed prompt must not be
    /// silently eaten either.
    #[test]
    #[cfg(lingxi_fusion)]
    fn an_unconfigured_fusion_run_opens_the_wizard_and_says_the_prompt_was_not_sent() {
        let mut widget = widget();
        widget.set_fusion_settings(fusion_settings(false));
        assert!(matches!(
            widget.handle_slash("/fusion review the locking".into()),
            Some(ChatOutcome::Continue)
        ));
        assert!(setup_view_is_open(&widget));
        let shown = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0).body();
        assert!(shown.contains("not sent"), "{shown}");
    }

    #[test]
    #[cfg(lingxi_fusion)]
    fn explicit_fusion_strategy_dispatches_even_without_a_default() {
        let mut widget = widget();
        widget.set_fusion_settings(fusion_settings(false));
        let expected = "/fusion --fast --strategy project:review review locking"
            .encode_utf16()
            .collect::<Vec<_>>();
        let Some(ChatOutcome::DispatchSlash(input, _, _)) =
            widget.handle_slash("/fusion --fast --strategy project:review review locking".into())
        else {
            panic!("explicit strategy must reach the runtime resolver");
        };
        assert_eq!(input.string_units(""), Some(expected));
        assert!(!setup_view_is_open(&widget));
    }

    #[test]
    #[cfg(lingxi_fusion)]
    fn fusion_cleanup_and_publication_retry_do_not_require_a_strategy() {
        for input in [
            "/fusion clean",
            "/fusion CLEAN",
            "/fusion --retry-publication fu_0123456789abcdef0123456789abcdef",
        ] {
            let mut widget = widget();
            widget.set_fusion_settings(fusion_settings(false));
            let expected = input.encode_utf16().collect::<Vec<_>>();
            let Some(ChatOutcome::DispatchSlash(dispatched, _, _)) =
                widget.handle_slash(input.into())
            else {
                panic!("maintenance must reach the runtime without opening setup: {input}");
            };
            assert_eq!(dispatched.string_units(""), Some(expected));
            assert!(!setup_view_is_open(&widget));
        }
    }

    #[test]
    #[cfg(lingxi_fusion)]
    fn a_configured_fusion_run_still_dispatches_untouched() {
        let mut widget = widget();
        widget.set_fusion_settings(fusion_settings(true));
        let expected = "/fusion review the locking"
            .encode_utf16()
            .collect::<Vec<_>>();
        let Some(ChatOutcome::DispatchSlash(input, _, _)) =
            widget.handle_slash("/fusion review the locking".into())
        else {
            panic!("a configured session must dispatch, not open the wizard");
        };
        assert_eq!(input.string_units(""), Some(expected));
        assert!(!setup_view_is_open(&widget));
    }

    /// Hosts without a settings reader must respect the build flag and never open setup.
    #[test]
    fn unwired_fusion_settings_respect_the_build_flag() {
        let mut widget = widget();
        let outcome = widget.handle_slash("/fusion review the locking".into());
        #[cfg(lingxi_fusion)]
        assert!(matches!(outcome, Some(ChatOutcome::DispatchSlash(..))));
        #[cfg(not(lingxi_fusion))]
        {
            assert!(matches!(outcome, Some(ChatOutcome::Continue)));
            assert!(!widget.turn_running());
        }
        assert!(!setup_view_is_open(&widget));
    }

    /// A fake shell-expansion provider for the TUI expansion smoke tests: the
    /// runner echoes a fixed marker for any command, and the gate allows or
    /// denies. Proves `run_core_command` actually invokes expansion on a
    /// prompt-type command's `` !`git …` `` body before submitting — without
    /// touching the host shell.
    struct FakeExpansionProvider {
        deny: bool,
        cancel_during_run: bool,
        build_cancellation:
            std::sync::Arc<std::sync::Mutex<Option<lingxi_core::host::CancellationToken>>>,
        runner_cancellation:
            std::sync::Arc<std::sync::Mutex<Option<lingxi_core::host::CancellationToken>>>,
    }

    impl FakeExpansionProvider {
        fn new(deny: bool, cancel_during_run: bool) -> Self {
            Self {
                deny,
                cancel_during_run,
                build_cancellation: std::sync::Arc::new(std::sync::Mutex::new(None)),
                runner_cancellation: std::sync::Arc::new(std::sync::Mutex::new(None)),
            }
        }

        fn context(&self) -> command_api::ShellExpansionCtx {
            command_api::ShellExpansionCtx {
                runner: std::sync::Arc::new(MarkerRunner {
                    cancellation: self.runner_cancellation.clone(),
                    cancel_during_run: self.cancel_during_run,
                }),
                permission_gate: std::sync::Arc::new(FixedGate { allow: !self.deny }),
            }
        }
    }

    struct MarkerRunner {
        cancellation:
            std::sync::Arc<std::sync::Mutex<Option<lingxi_core::host::CancellationToken>>>,
        cancel_during_run: bool,
    }

    #[async_trait::async_trait]
    impl command_api::ShellRunner for MarkerRunner {
        async fn run(
            &self,
            _command: &lingxi_core::types::utf16_json::Utf16JsonProjection,
            _shell: Option<command_api::FrontmatterShell>,
            cancellation: lingxi_core::host::CancellationToken,
        ) -> Result<command_api::ShellOut, command_api::ShellRunError> {
            *self
                .cancellation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(cancellation.clone());
            if self.cancel_during_run {
                cancellation.cancel();
                return Err(command_api::ShellRunError {
                    stdout: String::new(),
                    stderr: String::new(),
                    interrupted: true,
                    generic_message: None,
                });
            }
            Ok(command_api::ShellOut {
                stdout: "EXPANDED_MARKER".to_string(),
                stderr: String::new(),
                interrupted: false,
            })
        }
    }

    struct FixedGate {
        allow: bool,
    }

    impl command_api::ShellPermissionGate for FixedGate {
        fn check(
            &self,
            _command: &lingxi_core::types::utf16_json::Utf16JsonProjection,
            _shell: Option<command_api::FrontmatterShell>,
        ) -> command_api::ShellPermissionDecision {
            if self.allow {
                command_api::ShellPermissionDecision::Allow
            } else {
                command_api::ShellPermissionDecision::Deny {
                    message: Some("denied by test".into()),
                }
            }
        }
    }

    #[async_trait::async_trait]
    impl command_api::ShellExpansionProvider for FakeExpansionProvider {
        async fn git_worktree_context(&self) -> command_api::GitWorktreeContext {
            command_api::GitWorktreeContext {
                cwd: "/tmp".into(),
                inside: false,
            }
        }

        fn build(
            &self,
            _allowed_tools: &[String],
            _shell: Option<command_api::FrontmatterShell>,
        ) -> command_api::ShellExpansionCtx {
            self.context()
        }

        fn build_for_call(
            &self,
            _allowed_tools: &[String],
            _shell: Option<command_api::FrontmatterShell>,
            _owner: Option<String>,
            cancellation: Option<lingxi_core::host::CancellationToken>,
        ) -> command_api::ShellExpansionCtx {
            *self
                .build_cancellation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = cancellation;
            self.context()
        }
    }

    /// (#3) With a wired provider, a prompt-type command's embedded `` !`git …` ``
    /// patterns are expanded to the runner's output BEFORE submission — the model
    /// receives real command output, not the literal placeholder — while the
    /// transcript still shows the compact `/commit` invocation.
    #[test]
    fn tui_prompt_command_expands_embedded_shell_before_submit() {
        let mut widget = widget();
        let expansion = std::sync::Arc::new(FakeExpansionProvider::new(false, false));
        widget.set_shell_expansion(expansion.clone());
        let ChatOutcome::Submit(payload, _, _, token) = widget.cmd_commit_push_pr("") else {
            panic!("/commit-push-pr must submit a turn");
        };
        assert!(
            source_contains(&payload, "EXPANDED_MARKER"),
            "embedded !`git …` replaced by runner output: {payload:?}"
        );
        assert!(
            !source_contains(&payload, "!`git status`"),
            "literal placeholder is gone after expansion: {payload:?}"
        );
        assert_eq!(
            cell::<crate::history_cell::message::UserTextCell>(&widget, 0).body(),
            "/commit-push-pr",
            "transcript still shows the compact invocation"
        );
        let build_token = expansion
            .build_cancellation
            .lock()
            .unwrap()
            .clone()
            .expect("the production call builder receives the turn cancellation");
        let runner_token = expansion
            .runner_cancellation
            .lock()
            .unwrap()
            .clone()
            .expect("the shell runner receives the same cancellation lifetime");
        token.cancel();
        assert!(build_token.is_cancelled());
        assert!(runner_token.is_cancelled());
    }

    #[test]
    fn cancelling_shell_expansion_does_not_submit_or_render_a_failure() {
        let mut widget = widget();
        let expansion = std::sync::Arc::new(FakeExpansionProvider::new(false, true));
        widget.set_shell_expansion(expansion.clone());

        assert!(matches!(
            widget.cmd_commit_push_pr(""),
            ChatOutcome::Continue
        ));
        assert!(widget.current_turn.is_none());
        assert!(cells(&widget).is_empty());
        assert!(expansion
            .build_cancellation
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(lingxi_core::host::CancellationToken::is_cancelled));
    }

    /// (#3) A permission-denied embedded command aborts the WHOLE prompt: the
    /// expansion errors, so nothing is submitted and the failure surfaces as an
    /// error message (patterns are never left in place / delivered).
    #[test]
    fn tui_prompt_command_denied_expansion_does_not_submit() {
        let mut widget = widget();
        widget.set_shell_expansion(std::sync::Arc::new(FakeExpansionProvider::new(true, false)));
        let outcome = widget.cmd_commit_push_pr("");
        assert!(
            matches!(outcome, ChatOutcome::Continue),
            "a denied expansion must NOT submit a turn"
        );
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0);
        assert!(
            sys.is_error(),
            "expansion failure surfaced as an error cell"
        );
    }

    fn submit_command(widget: &mut ChatWidget, cmd: &str) -> ChatOutcome {
        typ(widget, cmd);
        widget.handle_key(press(KeyCode::Enter))
    }

    /// The transcript's cells in order — committed then the active
    /// (streaming) cell — for per-variant cell-level assertions (the
    /// message-cells split replaced the old `messages()` reconstruction).
    fn cells(widget: &ChatWidget) -> Vec<&dyn crate::history_cell::HistoryCell> {
        let mut out: Vec<&dyn crate::history_cell::HistoryCell> = widget
            .transcript
            .committed_cells()
            .iter()
            .map(AsRef::as_ref)
            .collect();
        out.extend(widget.transcript.active_cell());
        out
    }

    fn source_contains(
        source: &lingxi_core::types::utf16_json::Utf16JsonProjection,
        needle: &str,
    ) -> bool {
        let Some(units) = source.string_units("") else {
            return false;
        };
        let needle = needle.encode_utf16().collect::<Vec<_>>();
        needle.is_empty()
            || units
                .windows(needle.len())
                .any(|window| window == needle.as_slice())
    }

    /// Downcast transcript cell `idx` (committed order, active last) to its
    /// concrete cell type.
    fn cell<T: 'static>(widget: &ChatWidget, idx: usize) -> &T {
        cells(widget)[idx]
            .as_any()
            .downcast_ref::<T>()
            .expect("concrete cell type")
    }

    fn tool_exchange() -> (PermissionExchange, oneshot::Receiver<PermissionResponse>) {
        let (resp_tx, resp_rx) = oneshot::channel();
        let tool_input =
            lingxi_core::types::utf16_json::Utf16JsonProjection::parse(r#"{"command":"ls -la"}"#)
                .expect("valid tool input JSON");
        let permission_suggestions =
            lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                r#"[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"ls -la"}],"behavior":"allow","destination":"session"}]"#,
            )
            .expect("valid permission suggestion JSON");
        let request = PermissionRequest::ToolUseConfirm {
            tool_name: "Bash".to_string(),
            tool_input,
            default_decision: permission::gate::PromptDefault::DenyByDefault,
            suppress_always_allow_rule: false,
        };
        (
            PermissionExchange {
                request,
                resp_tx,
                worker: None,
                suppress_always_allow_rule: false,
                permission_persistence:
                    permission::allow_suggestion::permission_persistence_suggestion(
                        "Bash",
                        &permission_suggestions,
                    ),
                auto_mode_prompt: None,
                background_owned: false,
            },
            resp_rx,
        )
    }

    /// Like [`tool_exchange`] but `background_owned` (finding 22): the exact
    /// shape a background `/fusion` panel's ask carries in production —
    /// `RegistryToolInvoker::with_background_owned(true)` is the only thing
    /// that sets `background_owned` on a dispatch
    /// (`harness-runtime/src/desktop/mod.rs`'s `fusion_invoker` wiring), and it
    /// carries no `worker` attribution: `worker` comes from
    /// `ctx.can_show_permission_prompts` (tool_invoker_impl.rs), which is
    /// `false` for every pool-spawned one-shot subagent — Fusion panels
    /// included — and `true` only for an in-process teammate. A test that
    /// hand-sets `worker: Some(..)` here would pin a shape no Fusion panel
    /// ever produces.
    fn background_owned_tool_exchange(
    ) -> (PermissionExchange, oneshot::Receiver<PermissionResponse>) {
        let (resp_tx, resp_rx) = oneshot::channel();
        let tool_input = lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
            r#"{"url":"https://example.com"}"#,
        )
        .expect("valid tool input JSON");
        let request = PermissionRequest::ToolUseConfirm {
            tool_name: "WebFetch".to_string(),
            tool_input,
            default_decision: permission::gate::PromptDefault::DenyByDefault,
            suppress_always_allow_rule: false,
        };
        (
            PermissionExchange {
                request,
                resp_tx,
                worker: None,
                suppress_always_allow_rule: false,
                permission_persistence: None,
                auto_mode_prompt: None,
                background_owned: true,
            },
            resp_rx,
        )
    }

    fn ask_exchange() -> (
        AskUserQuestionExchange,
        oneshot::Receiver<
            Vec<(
                lingxi_core::types::utf16_json::Utf16JsonProjection,
                lingxi_core::types::utf16_json::Utf16JsonProjection,
            )>,
        >,
    ) {
        let (resp_tx, resp_rx) = oneshot::channel();
        (
            AskUserQuestionExchange {
                lifetime: Default::default(),
                questions: vec![tool_api::ask_user_question::AskQuestion {
                    question: "Pick one?".into(),
                    header: "Choice".into(),
                    options: vec![
                        tool_api::ask_user_question::AskOption::new("Alpha", "first"),
                        tool_api::ask_user_question::AskOption::new("Beta", "second"),
                    ],
                    multi_select: false,
                }],
                timeout_secs: None,
                resp_tx,
            },
            resp_rx,
        )
    }

    fn computer_access_exchange() -> (
        ComputerAccessExchange,
        oneshot::Receiver<permission::computer_access::ComputerAccessResponse>,
    ) {
        let (resp_tx, resp_rx) = oneshot::channel();
        (
            ComputerAccessExchange {
                request: permission::computer_access::ComputerAccessRequest {
                    reason: "automate chat".to_string(),
                    apps: vec![permission::computer_access::RequestedApp {
                        label: "com.example.app".to_string(),
                    }],
                    tier: permission::computer_access::AccessTier::Full,
                    clipboard_read: false,
                    clipboard_write: false,
                    system_key_combos: false,
                    tcc_state: None,
                    interaction: None,
                },
                resp_tx,
            },
            resp_rx,
        )
    }

    fn widget_with_models() -> ChatWidget {
        let mut widget = ChatWidget::new(
            Vec::new(),
            SessionInfo {
                models: vec![
                    ModelRow {
                        display: "Opus".into(),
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
                        display: "Sonnet".into(),
                        request_model: "claude-sonnet-5".into(),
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
                ],
                ..Default::default()
            },
        );
        // The /model picker gates by live provider availability: anthropic must
        // be connected for its (curated) models to show.
        widget.set_connect_data(
            std::collections::BTreeMap::new(),
            [("anthropic".to_string(), true)].into_iter().collect(),
        );
        widget
    }

    /// An 80x24 bottom-anchored test terminal with a 4-row viewport.
    fn test_terminal() -> Terminal<TestWriteBackend> {
        let mut terminal =
            Terminal::with_options(TestWriteBackend::new(80, 24)).expect("test terminal");
        terminal.set_bottom_viewport_height(4).expect("viewport");
        terminal
    }

    /// Reasoning and mixed tool calls update one active row until prose seals it.
    #[test]
    fn activity_fold_owns_thinking_and_mixed_tools_without_extra_history_rows() {
        use crate::history_cell::StyledCell;
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let committed = widget.transcript.committed_cells().len();
        widget.apply_turn_event(TurnEvent::ThinkingDelta("Inspect layout".into()));
        let operations = [
            (
                "Read",
                serde_json::json!({"file_path":"Stage.tsx"}),
                serde_json::json!({"type":"text","file":{
                    "content":"retained read result","numLines":1,"totalLines":1
                }}),
            ),
            (
                "Bash",
                serde_json::json!({"command":"check layout"}),
                serde_json::json!({"stdout":"retained shell result","stderr":"","interrupted":false}),
            ),
        ];
        for (name, input, result) in operations.iter().cloned() {
            let id = lingxi_core::types::ToolUseId::from(format!("shared-{name}"));
            widget.apply_turn_event(TurnEvent::ToolUseStart {
                id: id.clone(),
                tool: name.into(),
                input,
            });
            assert_eq!(widget.transcript.committed_cells().len(), committed);
            let fold = widget.activity_fold.as_ref().unwrap();
            for width in [20, 80] {
                assert_eq!(fold.styled_lines(width, &Theme::dark(), false).len(), 1);
            }
            widget.apply_turn_event(TurnEvent::ToolUseResult {
                id,
                tool: name.into(),
                result,
            });
            widget.apply_turn_event(TurnEvent::ThinkingDelta("\nCheck another operation".into()));
            assert_eq!(widget.transcript.committed_cells().len(), committed);
        }
        let fold = widget.activity_fold.as_ref().unwrap();
        assert_eq!(fold.entries.len(), 2);
        for (entry, (name, input, result)) in fold.entries.iter().zip(&operations) {
            assert_eq!(entry.id, format!("shared-{name}"));
            assert_eq!(entry.tool.as_str(), *name);
            assert_eq!(&entry.input, input);
            assert_eq!(entry.result.as_ref(), Some(result));
        }
        let details = fold
            .styled_lines(80, &Theme::dark(), true)
            .into_iter()
            .flat_map(|line| line.spans)
            .map(|span| span.text)
            .collect::<String>();
        assert!(details.contains("Inspect layout"));
        assert!(details.contains("retained read result"));
        assert!(details.contains("retained shell result"));
        widget.apply_turn_event(TurnEvent::TextDelta("Final reply".into()));
        assert!(widget.activity_fold.is_none());
        assert_eq!(widget.transcript.committed_cells().len(), committed + 1);
    }

    #[test]
    fn activity_fold_keeps_task_results_and_seals_on_prose() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        for (index, tool) in ["TaskList", "SendMessage"].into_iter().enumerate() {
            let id = lingxi_core::types::ToolUseId::from(format!("activity-{index}"));
            widget.apply_turn_event(TurnEvent::ToolUseStart {
                id: id.clone(),
                tool: tool.into(),
                input: serde_json::json!({}),
            });
            widget.apply_turn_event(TurnEvent::ToolUseResult {
                id,
                tool: tool.into(),
                result: serde_json::json!({"ok":true}),
            });
        }
        assert_eq!(widget.activity_fold.as_ref().unwrap().entries.len(), 2);
        assert!(widget.transcript.active_cell().is_some());
        widget.apply_turn_event(TurnEvent::TextDelta("Visible boundary".into()));
        assert!(widget.activity_fold.is_none());
        assert!(widget
            .transcript
            .committed_cells()
            .iter()
            .any(|cell| cell
                .as_any()
                .is::<crate::history_cell::tool::ActivityFoldCell>()));
    }

    #[test]
    fn tool_first_turn_renders_tool_cells_without_empty_placeholder() {
        use crate::history_cell::tool::ActivityFoldCell;
        let mut widget = widget();
        submit_command(&mut widget, "run it");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        // Straight to a tool call — no TextDelta first. A NON-collapsible tool
        // (`echo` bash — not a read/search command) so it renders its own
        // ●/⎿ cells rather than folding into a CollapsedReadSearch group.
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Bash".to_string(),
            input: serde_json::json!({ "command": "echo hi" }),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Bash".to_string(),
            result: serde_json::json!("hi"),
        });
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        // User request followed by one activity containing Bash and its result.
        assert_eq!(widget.transcript.committed_cells().len(), 2);
        let activity = cell::<ActivityFoldCell>(&widget, 1);
        assert_eq!(activity.entries[0].tool, "Bash");
        assert_eq!(activity.entries[0].result, Some(serde_json::json!("hi")));
        // The (empty) placeholder must not survive as an assistant cell.
        assert!(cells(&widget)
            .iter()
            .all(|c| c.as_any().downcast_ref::<AssistantTextCell>().is_none()));
    }

    /// Consecutive read/search tool uses FOLD into a single collapsed cell
    /// (client-side accumulator) instead of committing a ●/⎿ pair each — the
    /// user's "collapse consecutive tools to one line" request. A breaker
    /// (`TurnEnded`) seals the group.
    #[test]
    fn different_tool_types_keep_their_order_inside_one_activity() {
        use crate::history_cell::tool::{ActivityFoldCell, ToolUseCell};
        let mut widget = widget();
        submit_command(&mut widget, "look");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        for (id, tool, input) in [
            ("t1", "Read", serde_json::json!({ "file_path": "/a" })),
            ("t2", "Grep", serde_json::json!({ "pattern": "foo" })),
        ] {
            widget.apply_turn_event(TurnEvent::ToolUseStart {
                id: lingxi_core::types::ToolUseId::from(id),
                tool: tool.to_string(),
                input,
            });
            widget.apply_turn_event(TurnEvent::ToolUseResult {
                id: lingxi_core::types::ToolUseId::from(id),
                tool: tool.to_string(),
                result: serde_json::json!("ok"),
            });
        }
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        // User prose followed by Read and Grep, each at its invocation position.
        assert_eq!(widget.transcript.committed_cells().len(), 2);
        let activity = cell::<ActivityFoldCell>(&widget, 1);
        assert_eq!(
            activity
                .entries
                .iter()
                .map(|entry| entry.tool.as_str())
                .collect::<Vec<_>>(),
            ["Read", "Grep"]
        );
        assert!(activity.entries.iter().all(|entry| entry.result.is_some()));
        assert!(cells(&widget)
            .iter()
            .all(|c| c.as_any().downcast_ref::<ToolUseCell>().is_none()));
    }

    #[test]
    fn fullscreen_discovery_and_commands_share_one_activity() {
        use crate::history_cell::tool::ActivityFoldCell;

        let mut widget = widget();
        widget.set_collapse_fullscreen(true);
        submit_command(&mut widget, "run");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("meta"),
            tool: "ToolSearch".to_string(),
            input: serde_json::json!({"query": "github"}),
        });
        let active = widget
            .transcript
            .active_cell()
            .expect("silent-only group must remain available to verbose mode");
        assert!(
            !active
                .display_lines(
                    80,
                    &Theme::dark(),
                    crate::history_cell::RenderMode::default(),
                )
                .is_empty(),
            "normal mode retains a neutral ToolSearch summary"
        );
        let verbose = active
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode {
                    verbose: true,
                    ..Default::default()
                },
            )
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(verbose.contains("ToolSearch"), "{verbose}");

        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("bash"),
            tool: "Bash".to_string(),
            input: serde_json::json!({"command": "echo hi"}),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("bash"),
            tool: "Bash".to_string(),
            result: serde_json::json!("hi"),
        });
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));

        assert_eq!(widget.transcript.committed_cells().len(), 2);
        let activity = cell::<ActivityFoldCell>(&widget, 1);
        assert_eq!(
            activity
                .entries
                .iter()
                .map(|entry| entry.tool.as_str())
                .collect::<Vec<_>>(),
            ["ToolSearch", "Bash"]
        );
        assert_eq!(activity.entries[1].result, Some(serde_json::json!("hi")));
    }

    #[test]
    fn fullscreen_silent_meta_commits_and_replays_in_verbose() {
        use crate::history_cell::tool::ActivityFoldCell;

        let mut widget = widget();
        widget.set_collapse_fullscreen(true);
        submit_command(&mut widget, "run");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("meta"),
            tool: "ToolSearch".to_string(),
            input: serde_json::json!({"query": "github"}),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("meta"),
            tool: "ToolSearch".to_string(),
            result: serde_json::json!("ok"),
        });
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));

        assert_eq!(widget.transcript.committed_cells().len(), 2);
        let cell = cells(&widget)[1]
            .as_any()
            .downcast_ref::<ActivityFoldCell>()
            .expect("finalized silent group must stay in transcript for verbose replay");
        assert!(!cell
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode::default()
            )
            .is_empty());
        let verbose = cell
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode {
                    verbose: true,
                    ..Default::default()
                },
            )
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(verbose.contains("ToolSearch"), "{verbose}");
    }

    #[test]
    fn fullscreen_activity_preserves_read_and_mutating_mcp_details() {
        use crate::history_cell::tool::ActivityFoldCell;

        let mut widget = widget();
        widget.set_collapse_fullscreen(true);
        submit_command(&mut widget, "run");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("search"),
            tool: "mcp__filesystem__read_file".to_string(),
            input: serde_json::json!({"path": "README.md"}),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("search"),
            tool: "mcp__filesystem__read_file".to_string(),
            result: serde_json::json!("ok"),
        });
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("mutate"),
            tool: "mcp__github__create_issue".to_string(),
            input: serde_json::json!({"title": "bug"}),
        });
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));

        let activity = cell::<ActivityFoldCell>(&widget, 1);
        assert_eq!(
            activity
                .entries
                .iter()
                .map(|entry| entry.tool.as_str())
                .collect::<Vec<_>>(),
            ["mcp__filesystem__read_file", "mcp__github__create_issue"]
        );
        let expanded = activity
            .display_lines(
                120,
                &Theme::dark(),
                crate::history_cell::RenderMode {
                    verbose: true,
                    ..Default::default()
                },
            )
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            expanded.contains("create_issue"),
            "mutating calls remain inspectable: {expanded}"
        );
    }

    #[test]
    fn switching_fullscreen_seals_the_existing_group_before_new_rules_apply() {
        use crate::history_cell::tool::ActivityFoldCell;
        use crate::history_cell::StyledCell;

        let mut widget = widget();
        submit_command(&mut widget, "mixed");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("read"),
            tool: "Read".to_string(),
            input: serde_json::json!({ "file_path": "/a" }),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("read"),
            tool: "Read".to_string(),
            result: serde_json::json!("ok"),
        });

        widget.set_collapse_fullscreen(true);

        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("bash"),
            tool: "Bash".to_string(),
            input: serde_json::json!({"command": "echo hi"}),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("bash"),
            tool: "Bash".to_string(),
            result: serde_json::json!("hi"),
        });
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));

        assert_eq!(widget.transcript.committed_cells().len(), 3);
        let first = cells(&widget)[1]
            .as_any()
            .downcast_ref::<ActivityFoldCell>()
            .expect("inline read fold committed before the mode switch");
        assert!(first.sealed);
        assert!(!first.thinking);
        assert_eq!(first.entries.len(), 1);
        assert_eq!(first.entries[0].id, "read");
        assert_eq!(first.entries[0].tool, "Read");
        assert_eq!(
            first.entries[0].input,
            serde_json::json!({"file_path":"/a"})
        );
        assert_eq!(first.entries[0].result, Some(serde_json::json!("ok")));
        let first_summary = first
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode::default(),
            )
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(first_summary.contains("Read(/a)"), "{first_summary}");
        assert!(first_summary.contains("Read 1 line"), "{first_summary}");
        let first_details = first
            .styled_lines(80, &Theme::dark(), true)
            .into_iter()
            .flat_map(|line| line.spans)
            .map(|span| span.text)
            .collect::<String>();
        assert!(first_details.contains("ok"), "{first_details}");

        let second = cells(&widget)[2]
            .as_any()
            .downcast_ref::<ActivityFoldCell>()
            .expect("fullscreen bash fold committed after the mode switch");
        assert!(second.sealed);
        assert!(!second.thinking);
        assert_eq!(second.entries.len(), 1);
        assert_eq!(second.entries[0].id, "bash");
        assert_eq!(second.entries[0].tool, "Bash");
        assert_eq!(
            second.entries[0].input,
            serde_json::json!({"command":"echo hi"})
        );
        assert_eq!(second.entries[0].result, Some(serde_json::json!("hi")));
        let second_summary = second
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode::default(),
            )
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            second_summary.contains("Running 1 shell command…"),
            "{second_summary}"
        );
        assert!(second_summary.contains("echo hi"), "{second_summary}");
        assert!(second_summary.contains(" · hi"), "{second_summary}");
    }

    /// `!`-prefixed bash mode runs the command inline (no LLM turn): it echoes
    /// the `! {command}` row and returns `ChatOutcome::RunBash`, and the
    /// captured output folds back via `TurnEvent::BashOutput`.
    #[test]
    fn bang_command_runs_bash_inline_not_a_model_turn() {
        let mut widget = widget();
        typ(&mut widget, "!echo hi");
        let outcome = widget.handle_key(press(KeyCode::Enter));
        let ChatOutcome::RunBash(cmd) = outcome else {
            panic!("expected RunBash (bash mode), got a model turn");
        };
        assert_eq!(cmd, "echo hi", "leading ! stripped, trimmed");
        assert!(!widget.turn_running(), "bash mode raises no LLM turn");
        // The `! echo hi` input row echoed into scrollback.
        let all = cells(&widget);
        let input: String = all[all.len() - 1]
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode::default(),
            )
            .iter()
            .map(ToString::to_string)
            .collect();
        assert!(input.contains("echo hi"), "bash input echoed: {input}");
        // Captured output folds back via BashOutput → a bash-output cell.
        widget.apply_turn_event(TurnEvent::BashOutput {
            stdout: "hi\n".to_string(),
            stderr: String::new(),
        });
        let all = cells(&widget);
        let out: String = all[all.len() - 1]
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode::default(),
            )
            .iter()
            .map(ToString::to_string)
            .collect();
        assert!(out.contains("hi"), "bash output rendered: {out}");
    }

    /// (review M1) A turn ending between a tool's start and its result must
    /// not leak the un-paired input for the rest of the session.
    #[test]
    fn tool_inputs_cleared_when_turn_ends_without_a_result() {
        let mut widget = widget();
        submit_command(&mut widget, "go");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Write".to_string(),
            input: serde_json::json!({ "content": "big payload" }),
        });
        assert_eq!(widget.tool_inputs.len(), 1);
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert!(
            widget.tool_inputs.is_empty(),
            "un-paired tool input cleared on TurnEnded"
        );
    }

    #[test]
    fn new_seeds_transcript_and_starts_idle() {
        let seed = RenderedMessage::SystemText {
            body: "seeded".to_string(),
            timestamp: 0,
            is_error: false,
        };
        let widget = ChatWidget::new(vec![seed], SessionInfo::default());
        assert_eq!(widget.transcript().committed_cells().len(), 1);
        assert!(widget.transcript().active_cell().is_none());
        assert!(!widget.turn_running());
        assert!(!widget.has_open_permission());
        assert!(widget.pending_prompts.is_empty());
    }

    #[test]
    fn event_lifecycle_started_deltas_tools_ended() {
        let mut widget = widget();
        let outcome = submit_command(&mut widget, "go");
        assert!(matches!(outcome, ChatOutcome::Submit(ref p, ..) if p.string_at("") == Some("go")));
        assert!(widget.turn_running());

        // TurnStarted opens an empty active assistant cell and starts the clock.
        widget.apply_turn_event(TurnEvent::TurnStarted);
        assert!(widget.turn_started_at.is_some());
        assert!(widget.transcript.active_cell().is_some());

        // Deltas grow the active cell in place.
        widget.apply_turn_event(TurnEvent::TextDelta("Hel".to_string()));
        widget.apply_turn_event(TurnEvent::TextDelta("lo".to_string()));
        assert_eq!(cell::<AssistantTextCell>(&widget, 1).body(), "Hello");

        // ToolUseStart sets the spinner activity AND commits the streamed
        // text above the tool call, then renders the tool-use cell; the paired
        // ToolUseResult renders the result cell and clears the activity.
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Bash".to_string(),
            input: serde_json::json!({}),
        });
        assert_eq!(widget.activity.as_deref(), Some("Running Bash"));
        assert!(widget.spinner_text().contains("Running Bash"));
        // The "Hello" reply flushed to a committed cell; the tool-use cell
        // renders after it (cells: user, Hello, ● Bash).
        assert_eq!(
            cell::<crate::history_cell::tool::ActivityFoldCell>(&widget, 2).entries[0].tool,
            "Bash"
        );
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Bash".to_string(),
            result: serde_json::json!({}),
        });
        assert!(widget.activity.is_none());

        // TurnEnded finalizes the reply and clears every per-turn field.
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert!(!widget.turn_running());
        assert!(widget.turn_started_at.is_none());
        assert!(widget.transcript.active_cell().is_none(), "cell flushed");
        // User request, assistant prose, then one activity with the call/result.
        assert_eq!(widget.transcript.committed_cells().len(), 3);
    }

    #[test]
    fn server_fallback_row_events_retract_and_stitch_exact_text_without_changing_selection() {
        use crate::history_cell::message::AssistantTextCell;

        let mut widget = widget_with_models();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ServerFallbackQueryModelChange {
            to_model: "claude-sonnet-5".into(),
        });
        assert_eq!(
            widget.server_fallback_model.as_deref(),
            Some("claude-sonnet-5")
        );
        assert!(widget.spinner_text().contains("claude-sonnet-5"));
        assert!(widget.session.models[0].is_current);
        assert!(!widget.session.models[1].is_current);

        let discarded_id = lingxi_core::types::MessageId::new();
        widget.apply_turn_event(TurnEvent::AssistantBlockStart { block_key: 41 });
        widget.apply_turn_event(TurnEvent::TextDelta("discarded refusal".into()));
        widget.apply_turn_event(TurnEvent::AssistantBlockIdentity {
            block_key: 41,
            message_uuid: discarded_id.as_uuid().to_string(),
        });
        widget.apply_turn_event(TurnEvent::ServerFallbackTombstone {
            message: lingxi_core::host::ServerFallbackTombstoneMessage {
                uuid: discarded_id,
                message_type: "assistant".into(),
                timestamp: "2026-10-03T12:00:00.000Z".into(),
                request_id: Some("request-1".into()),
                request_ref: None,
                provider_message_id: Some("provider-1".into()),
                model: Some("claude-opus-4-8".into()),
                stop_reason: Some("refusal".into()),
                stop_details: None,
                usage: None,
                content: vec![lingxi_core::types::ContentBlock::Text {
                    text: "discarded refusal".into(),
                    citations: None,
                }],
                is_api_error_message: None,
                supersedes_uuids: None,
            },
            display_only: true,
        });

        let retained_id = lingxi_core::types::MessageId::new();
        widget.apply_turn_event(TurnEvent::AssistantBlockStart { block_key: 42 });
        widget.apply_turn_event(TurnEvent::TextDelta("retained🙂".into()));
        widget.apply_turn_event(TurnEvent::AssistantBlockIdentity {
            block_key: 42,
            message_uuid: retained_id.as_uuid().to_string(),
        });
        widget.apply_turn_event(TurnEvent::RefusalContinuation {
            phase: lingxi_core::host::RefusalContinuationPhase::Begin,
            salvage_text: "retained🙂".into(),
            join: lingxi_core::host::RefusalContinuationJoin::Exact,
            replaces_uuids: vec![retained_id],
            display_salvage_text: true,
        });
        let replacement_id = lingxi_core::types::MessageId::new();
        widget.apply_turn_event(TurnEvent::AssistantBlockStart { block_key: 43 });
        widget.apply_turn_event(TurnEvent::TextDelta(" fresh".into()));
        widget.apply_turn_event(TurnEvent::AssistantBlockIdentity {
            block_key: 43,
            message_uuid: replacement_id.as_uuid().to_string(),
        });
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));

        let text_rows = widget
            .transcript
            .committed_cells()
            .iter()
            .filter_map(|cell| {
                cell.as_any()
                    .downcast_ref::<AssistantTextCell>()
                    .map(|cell| cell.body().to_string())
            })
            .collect::<Vec<_>>();
        assert_eq!(text_rows, ["retained🙂 fresh"]);
        assert_eq!(
            widget.server_fallback_model.as_deref(),
            Some("claude-sonnet-5")
        );
        assert!(widget.session.models[0].is_current);
        assert!(!widget.session.models[1].is_current);
    }

    #[test]
    fn active_streaming_tail_stays_live_until_turn_ends() {
        let mut widget = widget();
        submit_command(&mut widget, "hi");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TextDelta("stream-tail-text".to_string()));
        let theme = Theme::dark();
        let tail: String = widget
            .transcript()
            .visible_live_tail(80, &theme)
            .iter()
            .map(ToString::to_string)
            .collect();
        assert!(tail.contains("stream-tail-text"), "live tail: {tail}");

        // Flushing commits the finalized user message but holds the tail back.
        let mut terminal = test_terminal();
        widget.flush_scrollback(&mut terminal).unwrap();
        assert_eq!(widget.transcript().committed_to_terminal(), 1);

        // TurnEnded finalizes: the reply commits as a whole, the tail empties.
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        widget.flush_scrollback(&mut terminal).unwrap();
        assert_eq!(widget.transcript().committed_to_terminal(), 2);
        assert!(widget.transcript().visible_live_tail(80, &theme).is_empty());
    }

    #[test]
    fn cmd_diff_opens_a_scrollable_live_view_without_transcript_output() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(tmp.path())
                .output()
                .expect("run git");
            assert!(
                output.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@t"]);
        git(&["config", "user.name", "t"]);
        std::fs::write(tmp.path().join("a.txt"), "before\n").expect("write file");
        git(&["add", "a.txt"]);
        git(&["commit", "-q", "-m", "init"]);
        std::fs::write(tmp.path().join("a.txt"), "after\n").expect("edit file");

        let mut widget = ChatWidget::new(
            Vec::new(),
            SessionInfo {
                doctor: crate::session::DoctorInfo {
                    cwd: tmp.path().to_string_lossy().into_owned(),
                    ..Default::default()
                },
                ..Default::default()
            },
        );
        assert!(matches!(
            widget.handle_slash("/diff".into()),
            Some(ChatOutcome::Continue)
        ));
        assert!(widget
            .bottom_pane()
            .view_stack()
            .contains::<crate::diff::DiffView>());
        {
            let view = widget
                .bottom_pane()
                .view_stack()
                .active()
                .and_then(|view| view.as_any().downcast_ref::<crate::diff::DiffView>())
                .expect("diff view active");
            assert!(view.body_text().contains("+after"));
        }
        assert!(widget.transcript().committed_cells().is_empty());

        assert!(matches!(
            widget.handle_key(press(KeyCode::Esc)),
            ChatOutcome::Continue
        ));
        assert!(widget.bottom_pane().view_stack().is_empty());
    }

    #[test]
    fn native_scrollback_uses_live_cwd_after_cd_for_relative_attachments() {
        use std::cell::RefCell;
        use std::rc::Rc;

        let old_cwd = std::path::PathBuf::from("/workspace/old");
        let new_cwd = std::path::PathBuf::from("/workspace/new");
        let live_cwd = std::sync::Arc::new(std::sync::Mutex::new(old_cwd.clone()));
        let cwd_reader = {
            let live_cwd = live_cwd.clone();
            std::sync::Arc::new(move || live_cwd.lock().expect("live cwd lock").clone())
                as std::sync::Arc<dyn Fn() -> std::path::PathBuf + Send + Sync>
        };
        let mut widget = ChatWidget::new(
            vec![RenderedMessage::Attachment {
                attachment: tui_core::message::Attachment::File {
                    display_path: "src/report.txt".to_string(),
                    num_lines: 1,
                    truncated: false,
                },
            }],
            SessionInfo {
                doctor: crate::session::DoctorInfo {
                    cwd: old_cwd.to_string_lossy().into_owned(),
                    ..Default::default()
                },
                ..Default::default()
            },
        );
        widget.set_hyperlink_cwd_provider(cwd_reader);

        // `/cd` swaps the composition root's shared SessionCwd. Model that
        // live swap here without making this rendering test depend on the
        // concrete tool-api cell type.
        *live_cwd.lock().expect("live cwd lock") = new_cwd.clone();

        let backend = TestWriteBackend::new(80, 24);
        let raw: Rc<RefCell<Vec<u8>>> = backend.raw_handle();
        let mut terminal = Terminal::with_options(backend).expect("test terminal");
        terminal.set_bottom_viewport_height(4).expect("viewport");
        raw.borrow_mut().clear();
        widget
            .flush_scrollback_with_hyperlinks(&mut terminal, true)
            .unwrap();

        let out = String::from_utf8_lossy(&raw.borrow()).into_owned();
        assert!(
            out.contains(&tui_core::render::osc8::file_link(
                "/workspace/new/src/report.txt"
            )),
            "relative attachment must follow the post-/cd cwd: {out:?}"
        );
        assert!(
            !out.contains("/workspace/old/src/report.txt"),
            "startup cwd must not be used after /cd: {out:?}"
        );
    }

    #[test]
    fn fullscreen_frame_emits_gated_osc8_without_polluting_plain_mode() {
        let messages = vec![
            RenderedMessage::AssistantText {
                body: "See [docs](https://example.com/docs).".to_string(),
                timestamp: 0,
            },
            RenderedMessage::Attachment {
                attachment: tui_core::message::Attachment::File {
                    display_path: "src/report.txt".to_string(),
                    num_lines: 1,
                    truncated: false,
                },
            },
        ];
        let session = SessionInfo {
            doctor: crate::session::DoctorInfo {
                cwd: "/workspace/project".to_string(),
                ..Default::default()
            },
            ..Default::default()
        };

        let backend = TestWriteBackend::new(80, 24);
        let raw = backend.raw_handle();
        let mut terminal = Terminal::with_options_at_origin(backend).expect("test terminal");
        terminal.set_viewport_area(Rect::new(0, 0, 80, 24));
        raw.borrow_mut().clear();
        let mut linked = ChatWidget::new(messages.clone(), session.clone());
        terminal
            .draw(|frame| linked.render_fullscreen_frame_with_hyperlinks(frame, true))
            .expect("fullscreen draw");
        let linked_output = String::from_utf8_lossy(&raw.borrow()).into_owned();
        assert!(linked_output.contains(&tui_core::render::osc8::hyperlink(
            "d",
            "https://example.com/docs",
        )));
        assert!(
            linked_output.contains(&tui_core::render::osc8::hyperlink(
                "/",
                "file:///workspace/project/src/report.txt",
            )),
            "linked fullscreen output: {linked_output:?}"
        );

        let backend = TestWriteBackend::new(80, 24);
        let raw = backend.raw_handle();
        let mut terminal = Terminal::with_options_at_origin(backend).expect("test terminal");
        terminal.set_viewport_area(Rect::new(0, 0, 80, 24));
        raw.borrow_mut().clear();
        let mut plain = ChatWidget::new(messages, session);
        terminal
            .draw(|frame| plain.render_fullscreen_frame_with_hyperlinks(frame, false))
            .expect("plain fullscreen draw");
        let plain_output = String::from_utf8_lossy(&raw.borrow()).into_owned();
        assert!(
            !plain_output.contains("\x1b]8;;"),
            "disabled fullscreen gate remains escape-free: {plain_output:?}"
        );
    }

    #[test]
    fn ctrl_c_keeps_turn_owned_until_terminal_and_heartbeats_continue() {
        let mut widget = widget();
        typ(&mut widget, "x");
        let ChatOutcome::Submit(_, _, _, token) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Read".to_string(),
            input: serde_json::json!({}),
        });
        assert!(!token.is_cancelled());
        let outcome = widget.handle_key(ctrl(KeyCode::Char('c')));
        assert!(matches!(outcome, ChatOutcome::Continue));
        assert!(token.is_cancelled());
        assert!(widget.turn_running(), "Block tools retain the turn slot");
        assert!(widget.activity.is_some());
        assert!(widget.turn_started_at.is_some());

        widget.apply_turn_event(TurnEvent::ToolHeartbeat {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Read".to_string(),
            elapsed_ms: 17_000,
        });
        assert_eq!(widget.active_tool_elapsed_ms, Some(17_000));

        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::Cancelled,
        ));
        assert!(!widget.turn_running());
        assert!(widget.activity.is_none());
        assert!(widget.turn_started_at.is_none());
        // The interruption row is appended at the real terminal boundary, not
        // when the token is merely fired.
        let all = cells(&widget);
        let last = all[all.len() - 1];
        let rendered: String = last
            .display_lines(
                80,
                &Theme::dark(),
                crate::history_cell::RenderMode::default(),
            )
            .iter()
            .map(ToString::to_string)
            .collect();
        assert!(
            rendered.contains("Interrupted"),
            "interrupt row: {rendered}"
        );
    }

    #[test]
    fn teammate_woken_turn_can_be_cancelled_without_a_composer_submit() {
        let mut widget = widget();
        assert!(widget.current_turn.is_none());
        let cancel = CancellationToken::new();
        widget.apply_turn_event(TurnEvent::TurnStartedWithCancel(cancel.clone()));
        assert!(widget.current_turn.is_some());
        assert!(widget.accepts_turn_events);
        assert!(widget.turn_started_at.is_some());
        widget.apply_turn_event(TurnEvent::TextDelta("Responding to teammate".into()));

        widget.handle_key(ctrl(KeyCode::Char('c')));
        assert!(
            cancel.is_cancelled(),
            "Ctrl-C must cancel the actual host-started turn"
        );
        assert!(widget
            .current_turn
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled));
    }

    #[test]
    fn cancellation_drops_open_queued_and_late_interactive_prompts() {
        let mut widget = widget();
        typ(&mut widget, "x");
        let ChatOutcome::Submit(_, _, _, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);

        let (open, open_rx) = tool_exchange();
        let (queued, queued_rx) = tool_exchange();
        widget.open_permission(open);
        widget.bottom_pane().settle_permission_input_for_test();
        widget.open_permission(queued);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(widget.has_open_permission());
        assert_eq!(widget.pending_prompts.len(), 1);

        widget.handle_key(ctrl(KeyCode::Char('c')));
        assert!(!widget.has_open_permission());
        assert!(widget.pending_prompts.is_empty());
        assert!(open_rx.blocking_recv().is_err());
        assert!(queued_rx.blocking_recv().is_err());

        let (late, late_rx) = tool_exchange();
        widget.open_permission(late);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(late_rx.blocking_recv().is_err());
        assert!(!widget.has_open_permission());

        // Finding 22 (reviewer round 1, blocking issue 2): a `late` ask that
        // arrives in the SAME cancelled-but-not-yet-ended window is only
        // supposed to be dropped when it belongs to the turn being
        // cancelled. A `background_owned` ask (a real Fusion panel's next
        // tool call landing a few milliseconds after Ctrl-C) does not
        // belong to `current_turn` at all and must open instead of being
        // silently denied here.
        assert!(
            widget
                .current_turn
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled),
            "current_turn is still Some(cancelled) — TurnEnded has not arrived"
        );
        let (late_background, mut late_background_rx) = background_owned_tool_exchange();
        widget.open_permission(late_background);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(
            widget.has_open_permission(),
            "a background_owned ask arriving after Ctrl-C, before TurnEnded, must still open"
        );
        assert!(
            late_background_rx.try_recv().is_err(),
            "the background_owned ask's resp_tx must not be touched"
        );
    }

    /// Finding 22: G006 (`open_permission`) removed the `accepts_turn_events`
    /// gate so an ask with no owning turn — a background `/fusion` panel
    /// spawned outside the main loop entirely — can open its dialog while
    /// the interactive turn is ALSO still running. Interrupting that
    /// (unrelated) turn used to wipe the background-owned ask too, via the
    /// same unconditional `pending_prompts.clear()` + `dismiss_turn_prompts()`
    /// this test's sibling above exercises for a direct (turn-owned) ask.
    /// `resp_tx` being dropped there denies a Fusion panel's tool call while
    /// the run itself keeps burning turns and budget, per the finding's
    /// evidence. `background_owned_tool_exchange` builds the exchange the
    /// way production actually does (`RegistryToolInvoker::
    /// with_background_owned(true)` -> `PermissionCheckContext::
    /// background_owned` -> `TuiPermissionGate` -> `PermissionExchange::
    /// background_owned`), NOT by hand-setting `worker`, which a Fusion
    /// panel's ask never carries.
    #[test]
    fn cancellation_preserves_a_background_owned_permission_prompt() {
        let mut widget = widget();
        typ(&mut widget, "x");
        let ChatOutcome::Submit(_, _, _, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);

        // The OPEN dialog is the background-owned (Fusion panel) ask.
        let (background, mut background_rx) = background_owned_tool_exchange();
        widget.open_permission(background);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(widget.has_open_permission());

        // A second, DIRECT (turn-owned) ask queues behind it — this one
        // really does belong to the turn being interrupted.
        let (direct, direct_rx) = tool_exchange();
        widget.open_permission(direct);
        widget.bottom_pane().settle_permission_input_for_test();
        assert_eq!(widget.pending_prompts.len(), 1);

        widget.handle_key(ctrl(KeyCode::Char('c')));

        assert!(
            widget
                .current_turn
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled),
            "the user's own turn is still cancelled"
        );
        assert!(
            widget.has_open_permission(),
            "a background_owned ask must survive interrupting an unrelated turn"
        );
        assert!(
            background_rx.try_recv().is_err(),
            "the background ask's resp_tx must not be touched by the interrupt"
        );
        assert!(
            widget.pending_prompts.is_empty(),
            "the direct (turn-owned) queued ask is still dropped"
        );
        assert!(
            direct_rx.blocking_recv().is_err(),
            "the direct queued ask is still denied by the interrupt"
        );
    }

    /// Finding 22, isolating the `pending_prompts.retain` half of the fix
    /// (as opposed to the sibling test above, which only exercises
    /// `PermissionView::is_background` on the currently OPEN dialog): here
    /// the OPEN dialog is the turn-owned ask and a background-owned ask sits
    /// QUEUED behind it, so surviving the interrupt requires the `retain`
    /// predicate itself to key on `background_owned`, not just the view
    /// stack's dismissal rule.
    #[test]
    fn cancellation_preserves_a_queued_background_owned_permission_prompt() {
        let mut widget = widget();
        typ(&mut widget, "x");
        let ChatOutcome::Submit(_, _, _, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);

        // The OPEN dialog is the DIRECT (turn-owned) ask.
        let (direct, direct_rx) = tool_exchange();
        widget.open_permission(direct);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(widget.has_open_permission());

        // A background-owned ask QUEUES behind it.
        let (background, mut background_rx) = background_owned_tool_exchange();
        widget.open_permission(background);
        widget.bottom_pane().settle_permission_input_for_test();
        assert_eq!(widget.pending_prompts.len(), 1);

        widget.handle_key(ctrl(KeyCode::Char('c')));

        assert!(
            direct_rx.blocking_recv().is_err(),
            "the open, turn-owned dialog is denied by the interrupt"
        );
        assert_eq!(
            widget.pending_prompts.len(),
            1,
            "the queued background_owned ask must survive the interrupt's retain"
        );
        assert!(
            background_rx.try_recv().is_err(),
            "the surviving queued ask's resp_tx must not be touched by the interrupt"
        );
    }

    #[test]
    fn live_turn_events_are_ignored_without_an_owner_and_after_terminal() {
        let mut widget = widget();

        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("unowned"),
            tool: "WebSearch".to_string(),
            input: serde_json::json!({"query": "unowned"}),
        });
        // G006: a permission ask with no owning `current_turn` at all (a
        // background `/fusion` panel spawned outside the main loop) must
        // still open — dropped-in-`open_permission` used to be indistinguishable
        // from a real deny. Resolve it (Esc = deny) so it doesn't leak into
        // the rest of this test.
        let (unowned, unowned_rx) = tool_exchange();
        widget.open_permission(unowned);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(widget.has_open_permission(), "background ask must open");
        widget.handle_key(press(KeyCode::Esc));
        assert_eq!(
            unowned_rx.blocking_recv().unwrap(),
            PermissionResponse::Deny
        );
        assert!(cells(&widget).is_empty());

        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        let before = cells(&widget).len();

        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("late"),
            tool: "WebSearch".to_string(),
            input: serde_json::json!({"query": "late"}),
        });
        widget.apply_turn_event(TurnEvent::ToolHeartbeat {
            id: lingxi_core::types::ToolUseId::from("late"),
            tool: "WebSearch".to_string(),
            elapsed_ms: 99_000,
        });
        widget.apply_turn_event(TurnEvent::CompactionCompleted {
            messages_before: 10,
            messages_after: 2,
            bytes_saved: 100,
            summary: client::protocol::text::ClientTextDto::from_utf8("late compaction"),
        });
        widget.apply_turn_event(TurnEvent::CostUpdated("$9.9999".to_string()));
        widget.apply_turn_event(rate_limit_rejected());

        assert_eq!(cells(&widget).len(), before);
        assert!(widget.cost.is_none());
        assert!(widget.activity.is_none());
        assert!(widget.active_tool_id.is_none());
    }

    // ---- G006: a background `/fusion` panel spawns after the launching
    // slash command's own turn returns `Done` immediately (the CLI slash
    // pump fires `TurnEnded` right away), so by the time a panel asks for a
    // tool permission `accepts_turn_events` is already false. That used to
    // make `open_permission` silently drop the ask — no dialog, no error —
    // and `TuiPermissionGate` fed the panel a deny with an internal-sounding
    // reason string. ----------------------------------------------------

    #[test]
    fn permission_ask_opens_after_turn_events_end_without_a_cancel() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert!(!widget.accepts_turn_events, "precondition: turn ended");
        assert!(widget.current_turn.is_none(), "precondition: turn cleared");

        let (background, background_rx) = tool_exchange();
        widget.open_permission(background);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(
            widget.has_open_permission(),
            "a background panel's ask must open even though the launching \
             turn already ended"
        );

        widget.handle_key(press(KeyCode::Char('1')));
        assert_eq!(
            background_rx.blocking_recv().unwrap(),
            PermissionResponse::AllowOnce
        );
    }

    #[test]
    fn ask_user_question_and_computer_access_also_open_after_turn_events_end() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));

        let (ask, _ask_rx) = ask_exchange();
        widget.open_ask_user_question(ask);
        assert!(widget.has_open_ask_user_question());
        widget.handle_key(press(KeyCode::Esc));

        let (computer, _computer_rx) = computer_access_exchange();
        widget.open_computer_access(computer);
        assert!(widget.has_open_computer_access());
    }

    #[test]
    fn permission_ask_still_drops_while_its_owning_turn_is_mid_cancel() {
        // Distinct from the two tests above: a turn that was just Ctrl-C'd
        // (cancelled but not yet `TurnEnded`) must still shed asks that
        // belong to it — only the `accepts_turn_events` gate was removed,
        // the cancelled-current_turn check stays.
        let mut widget = widget();
        typ(&mut widget, "x");
        let ChatOutcome::Submit(_, _, _, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let token = widget.current_turn.clone().expect("turn owns a token");
        token.cancel();
        assert!(widget.current_turn.is_some(), "not cleared until TurnEnded");

        let (late, late_rx) = tool_exchange();
        widget.open_permission(late);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(
            !widget.has_open_permission(),
            "mid-cancel ask must not open"
        );
        assert!(late_rx.blocking_recv().is_err());
    }

    #[test]
    fn named_help_is_local_and_unknown_names_open_general_help() {
        let mut widget = widget();
        assert!(matches!(
            submit_command(&mut widget, "/help /cost"),
            ChatOutcome::Continue
        ));
        assert!(last_system_text(&widget).contains(
            "/usage\nShow session cost, plan usage, and activity stats\nAlso: /cost, /stats"
        ));
        assert!(matches!(
            submit_command(&mut widget, "/help unknown"),
            ChatOutcome::RefreshCommandCatalog
        ));
        assert!(widget.bottom_pane().view_stack().contains::<ScreenView>());
        assert!(!widget.turn_running());
    }

    #[test]
    fn slash_dispatch_routes_through_the_registry() {
        let mut widget = widget();
        // Registered command: focused view opens, no prompt turn starts.
        let outcome = submit_command(&mut widget, "/help");
        assert!(matches!(outcome, ChatOutcome::RefreshCommandCatalog));
        assert!(widget.bottom_pane().view_stack().contains::<ScreenView>());
        assert!(widget.transcript().is_empty(), "no scrollback dump");
        assert!(!widget.turn_running());
        widget.handle_key(press(KeyCode::Esc)); // close /help

        // Aliases dispatch to the same registry entry.
        assert!(matches!(
            submit_command(&mut widget, "/quit"),
            ChatOutcome::Quit
        ));

        // Unregistered input falls through as a normal prompt.
        let outcome = submit_command(&mut widget, "/frobnicate");
        assert!(
            matches!(outcome, ChatOutcome::Submit(ref p, ..) if p.string_at("") == Some("/frobnicate"))
        );

        // Argument gating mirrors the registry: no-arg commands reject
        // trailing args, arg-taking commands require them.
        assert!(widget.handle_slash("/exit extra".into()).is_none());
        assert!(widget.handle_slash("/image".into()).is_none());
    }

    #[test]
    fn slash_image_dispatches_with_arguments() {
        let path =
            std::env::temp_dir().join(format!("tui-cw-slash-image-{}.png", std::process::id()));
        std::fs::write(&path, b"\x89PNG\r\n\x1a\n").expect("write fixture image");
        let mut widget = widget();
        let outcome = submit_command(&mut widget, &format!("/image {}", path.display()));
        assert!(matches!(outcome, ChatOutcome::Continue));
        assert_eq!(cells(&widget).len(), 1);
        let image = cell::<UserImageCell>(&widget, 0);
        assert_eq!(
            image.source_path(),
            Some(path.display().to_string().as_str())
        );
        assert_eq!(image.metadata(), path.file_name().and_then(|n| n.to_str()));
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn slash_image_rejects_missing_path_without_queueing() {
        // Review #2: a bad `/image` path used to queue and abort the NEXT
        // turn wholesale — now it errors immediately and queues nothing.
        let mut widget = widget();
        let outcome = submit_command(&mut widget, "/image /nonexistent/typo.png");
        assert!(matches!(outcome, ChatOutcome::Continue));
        typ(&mut widget, "hi");
        let ChatOutcome::Submit(_, _, images, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        assert!(images.is_empty(), "bad path must not ride the next turn");
    }

    #[test]
    fn clear_transcript_drops_queued_images() {
        // Review #3: `/clear` removes the image cell from the screen, so the
        // queued path must not silently attach to a later message.
        let path =
            std::env::temp_dir().join(format!("tui-cw-clear-image-{}.png", std::process::id()));
        std::fs::write(&path, b"\x89PNG\r\n\x1a\n").expect("write fixture image");
        let mut widget = widget();
        widget.handle_paste(&path.display().to_string());
        std::fs::remove_file(&path).ok();
        widget.clear_transcript();
        typ(&mut widget, "hi");
        let ChatOutcome::Submit(_, _, images, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        assert!(
            images.is_empty(),
            "cleared images must not ride a later turn"
        );
    }

    #[test]
    fn ctrl_v_requests_clipboard_image_only_without_a_modal() {
        // Review #4/#6: the chord produces a PasteImage outcome (no clipboard
        // IO on the render thread) and never fires behind a modal view.
        let mut widget = widget();
        let chord = KeyEvent::new(KeyCode::Char('v'), KeyModifiers::CONTROL);
        assert!(matches!(widget.handle_key(chord), ChatOutcome::PasteImage));
        let (exchange, _rx) = tool_exchange();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.open_permission(exchange);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(
            !matches!(widget.handle_key(chord), ChatOutcome::PasteImage),
            "a modal owns the keyboard: the chord must not paste"
        );
    }

    /// Round-7 finding 4, the half the `show_*` entry guard cannot deliver on
    /// its own: `open_next_queued_prompt` used to pop EXACTLY ONE queued entry
    /// per event. Now that `show_permission` silently declines an exchange
    /// whose asker is already gone, popping one would burn the event on the
    /// dead head and leave the LIVE ask behind it queued until the user
    /// happened to press another key.
    #[test]
    fn a_dead_queued_prompt_does_not_delay_the_live_ask_behind_it() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);

        // The OPEN dialog is the turn's own ask.
        let (direct, direct_rx) = tool_exchange();
        widget.open_permission(direct);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(widget.has_open_permission());

        // Behind it: a background ask whose panel has ALREADY died (its
        // receiver is dropped), then a live one.
        let (dead, dead_rx) = background_owned_tool_exchange();
        drop(dead_rx);
        widget.open_permission(dead);
        widget.bottom_pane().settle_permission_input_for_test();
        let (live, live_rx) = background_owned_tool_exchange();
        widget.open_permission(live);
        widget.bottom_pane().settle_permission_input_for_test();
        assert_eq!(widget.pending_prompts.len(), 2);

        // ONE event resolves the open dialog and must surface the live ask.
        widget.handle_key(press(KeyCode::Char('1')));
        assert_eq!(
            direct_rx.blocking_recv().unwrap(),
            PermissionResponse::AllowOnce
        );
        assert!(
            widget.has_open_permission(),
            "the live queued ask must open on the SAME event that skipped the dead one"
        );
        assert_eq!(
            widget.pending_prompts.len(),
            0,
            "both queued entries are consumed: the dead one dropped, the live one opened"
        );

        // And it is the LIVE exchange that owns the dialog.
        widget.bottom_pane().settle_permission_input_for_test();
        widget.handle_key(press(KeyCode::Esc));
        assert_eq!(live_rx.blocking_recv().unwrap(), PermissionResponse::Deny);
    }

    /// Round-7 finding 4: a `background_owned` dialog that was live when it
    /// opened and went ownerless afterwards (its `/fusion` panel hit
    /// `panel_total_timeout_ms`) owns the keyboard and is deliberately
    /// PRESERVED by `dismiss_turn_prompts`, so nothing else clears it. The
    /// per-event re-entry sweeps it.
    #[test]
    fn an_open_background_dialog_whose_panel_died_is_swept_on_the_next_event() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let (background, background_rx) = background_owned_tool_exchange();
        widget.open_permission(background);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(widget.has_open_permission(), "the dialog opened while live");

        // The panel dies off-thread.
        drop(background_rx);

        // A key the dialog itself does not resolve.
        widget.handle_key(press(KeyCode::Char('z')));
        assert!(
            !widget.has_open_permission(),
            "a dialog whose asker is gone must not keep owning the keyboard"
        );
        assert_eq!(
            widget.bottom_pane().view_stack().len(),
            0,
            "and it is removed from the stack, not merely hidden"
        );
    }

    /// The interrupt's `retain` preserves a queued background ask — but only
    /// while someone is still waiting for it. One whose panel already died is
    /// dropped rather than kept for a later drain.
    #[test]
    fn interrupt_drops_a_queued_background_ask_whose_panel_already_died() {
        let mut widget = widget();
        typ(&mut widget, "x");
        let ChatOutcome::Submit(_, _, _, _) = widget.handle_key(press(KeyCode::Enter)) else {
            panic!("expected submit");
        };
        widget.apply_turn_event(TurnEvent::TurnStarted);

        let (direct, _direct_rx) = tool_exchange();
        widget.open_permission(direct);
        widget.bottom_pane().settle_permission_input_for_test();

        let (dead, dead_rx) = background_owned_tool_exchange();
        drop(dead_rx);
        widget.open_permission(dead);
        widget.bottom_pane().settle_permission_input_for_test();
        assert_eq!(widget.pending_prompts.len(), 1);

        widget.handle_key(ctrl(KeyCode::Char('c')));

        assert_eq!(
            widget.pending_prompts.len(),
            0,
            "a queued background ask with no asker left must not survive the interrupt"
        );
    }

    #[test]
    fn second_permission_request_queues_until_the_first_resolves() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let (first, first_rx) = tool_exchange();
        let (second, mut second_rx) = tool_exchange();
        widget.open_permission(first);
        widget.bottom_pane().settle_permission_input_for_test();
        widget.open_permission(second);
        widget.bottom_pane().settle_permission_input_for_test();
        assert!(widget.has_open_permission());
        assert_eq!(
            widget.bottom_pane().view_stack().len(),
            1,
            "second prompt queues instead of stacking"
        );
        assert_eq!(widget.pending_prompts.len(), 1);

        // Resolving the first ('1' = AllowOnce) surfaces the queued prompt.
        widget.handle_key(press(KeyCode::Char('1')));
        assert_eq!(
            first_rx.blocking_recv().unwrap(),
            PermissionResponse::AllowOnce
        );
        assert!(widget.has_open_permission(), "queued prompt opened");
        assert!(widget.pending_prompts.is_empty());

        // A buffered confirmation for the first prompt cannot approve its
        // successor before the successor has actually been presented.
        widget.handle_key(press(KeyCode::Char('1')));
        assert!(matches!(
            second_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        widget.bottom_pane().settle_permission_input_for_test();
        // The surfaced prompt owns the keyboard until resolved (Esc denies).
        widget.handle_key(press(KeyCode::Esc));
        assert_eq!(second_rx.blocking_recv().unwrap(), PermissionResponse::Deny);
        assert!(!widget.has_open_permission());

        // Responses were one-shot; the keyboard belongs to the composer again.
        widget.handle_key(press(KeyCode::Char('z')));
        assert_eq!(widget.bottom_pane().composer().text(), "z");
    }

    #[test]
    fn queued_permissions_serialize_across_variants_and_drop_closes_channels() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let (first, first_rx) = tool_exchange();
        let (plan_tx, plan_rx) = oneshot::channel();
        let plan = PermissionExchange {
            request: PermissionRequest::ExitPlanMode {
                plan: "1. Foo".to_string(),
            },
            resp_tx: plan_tx,
            worker: None,
            suppress_always_allow_rule: false,
            permission_persistence: None,
            auto_mode_prompt: None,
            background_owned: false,
        };
        widget.open_permission(first);
        widget.bottom_pane().settle_permission_input_for_test();
        widget.open_permission(plan);
        widget.bottom_pane().settle_permission_input_for_test();
        assert_eq!(widget.pending_prompts.len(), 1);
        // Resolve the first; the queued plan-approval prompt surfaces with its
        // own variant-specific keyboard ('2' = keep planning).
        widget.handle_key(press(KeyCode::Esc));
        assert_eq!(first_rx.blocking_recv().unwrap(), PermissionResponse::Deny);
        assert!(widget.has_open_permission(), "queued plan prompt surfaced");
        widget.bottom_pane().settle_permission_input_for_test();
        widget.handle_key(press(KeyCode::Char('2')));
        assert_eq!(plan_rx.blocking_recv().unwrap(), PermissionResponse::Deny);
        assert!(!widget.has_open_permission());

        // Dropping the widget with an open AND a queued exchange closes both
        // channels unsent (the gate maps a dropped resp_tx to a deny) instead
        // of leaking unanswerable prompts.
        let mut widget = ChatWidget::new(Vec::new(), SessionInfo::default());
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let (open, open_rx) = tool_exchange();
        let (queued, queued_rx) = tool_exchange();
        widget.open_permission(open);
        widget.bottom_pane().settle_permission_input_for_test();
        widget.open_permission(queued);
        widget.bottom_pane().settle_permission_input_for_test();
        drop(widget);
        assert!(open_rx.blocking_recv().is_err());
        assert!(queued_rx.blocking_recv().is_err());
    }

    #[test]
    fn ask_user_question_queues_behind_permission_and_uses_dedicated_view() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let (permission, permission_rx) = tool_exchange();
        let (ask, ask_rx) = ask_exchange();
        widget.open_permission(permission);
        widget.bottom_pane().settle_permission_input_for_test();
        widget.open_ask_user_question(ask);
        assert!(widget.has_open_permission());
        assert!(!widget.has_open_ask_user_question());
        assert_eq!(widget.pending_prompts.len(), 1);

        widget.handle_key(press(KeyCode::Char('1')));
        assert_eq!(
            permission_rx.blocking_recv().unwrap(),
            PermissionResponse::AllowOnce
        );
        assert!(widget.has_open_ask_user_question(), "ask view surfaced");
        assert!(!widget.has_open_permission());

        widget.handle_key(press(KeyCode::Char('1')));
        let answers = ask_rx.blocking_recv().expect("answers returned");
        let question_units = "Pick one?".encode_utf16().collect::<Vec<_>>();
        assert_eq!(
            answers
                .iter()
                .find(|(question, _)| {
                    question.string_units("").as_deref() == Some(question_units.as_slice())
                })
                .and_then(|(_, answer)| answer.string_at("")),
            Some("Alpha")
        );
        assert!(!widget.has_open_ask_user_question());
        assert!(widget.pending_prompts.is_empty());
    }

    #[test]
    fn ask_user_question_timeout_is_driven_by_the_widget_tick() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let (mut ask, ask_rx) = ask_exchange();
        ask.timeout_secs = Some(0);
        widget.open_ask_user_question(ask);
        assert!(widget.has_open_ask_user_question());

        widget.pump_view_timeout();

        let answers = ask_rx.blocking_recv().expect("timeout answers returned");
        // The afk timeout must NOT fabricate an answer for an unconfirmed
        // question — the answer list is empty rather than defaulting to the first option.
        assert!(answers.is_empty());
        assert!(
            !widget.has_open_ask_user_question(),
            "expired questionnaire must be popped without keyboard input"
        );
    }

    fn open_picker_request_models(widget: &ChatWidget) -> Vec<String> {
        widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| {
                v.as_any()
                    .downcast_ref::<crate::bottom_pane::model_picker_view::ModelPickerView>()
            })
            .expect("model picker open")
            .rows()
            .iter()
            .map(|r| r.request_model.clone())
            .collect()
    }

    #[test]
    fn connecting_a_provider_mid_session_surfaces_its_models_in_the_model_picker() {
        // Regression (reported): OpenRouter's models were absent from /model,
        // and /model must show only connected providers. Captured catalog holds
        // anthropic (current, connected) + OpenRouter (NOT yet connected).
        let mut widget = ChatWidget::new(
            Vec::new(),
            SessionInfo {
                models: vec![
                    ModelRow {
                        display: "Opus".into(),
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
                        display: "OR Auto".into(),
                        request_model: "openrouter/auto".into(),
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
                        display: "OR GPT".into(),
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
                ],
                ..Default::default()
            },
        );
        widget.set_connect_data(
            std::collections::BTreeMap::new(),
            [("anthropic".to_string(), true)].into_iter().collect(),
        );

        // Before connecting OpenRouter: only anthropic's current model shows.
        submit_command(&mut widget, "/model");
        let before = open_picker_request_models(&widget);
        assert!(before.contains(&"claude-opus-4-8".to_string()));
        assert!(
            !before.iter().any(|m| m.contains('/')),
            "OpenRouter models hidden before connecting: {before:?}"
        );
        widget.handle_key(press(KeyCode::Esc));

        // Connect OpenRouter mid-session — the CLI's write-back event.
        widget.apply_turn_event(TurnEvent::ProviderConnected {
            provider_id: "openrouter".to_string(),
        });

        // Now /model surfaces OpenRouter's CURATED shortlist (the `openrouter/auto`
        // alias) alongside the still-connected anthropic current model. The paid
        // non-alias passthrough (`openai/gpt-4o`) is trimmed by the opencode-style
        // OpenRouter curation (free + latest-aliases only).
        submit_command(&mut widget, "/model");
        let after = open_picker_request_models(&widget);
        assert!(
            after.contains(&"openrouter/auto".to_string()),
            "OpenRouter alias appears after connecting: {after:?}"
        );
        assert!(
            !after.contains(&"openai/gpt-4o".to_string()),
            "paid non-alias OpenRouter model trimmed by curation: {after:?}"
        );
        assert!(
            after.contains(&"claude-opus-4-8".to_string()),
            "anthropic current model still shown: {after:?}"
        );
    }

    #[test]
    fn model_picker_current_marker_follows_a_switch() {
        // Regression (reported after resume): the /model picker `●` current
        // marker was frozen at launch — switching updated the statusline but not
        // `session.models`' is_current, so reopening /model still marked the OLD
        // model. Switch Opus→Sonnet, then the reopened picker marks Sonnet.
        let mut widget = widget_with_models(); // Opus (current) + Sonnet, anthropic connected
        widget.session.model_provenance =
            lingxi_core::host::ModelProvenance::ManagedAdministratorDefault;
        widget.session.models[0].provenance =
            lingxi_core::host::ModelProvenance::ManagedAdministratorDefault;
        assert_eq!(
            widget
                .session
                .models
                .iter()
                .find(|m| m.is_current)
                .map(|m| m.request_model.as_str()),
            Some("claude-opus-4-8")
        );
        submit_command(&mut widget, "/model");
        // Picker starts on the current row (Opus); move to Sonnet and confirm.
        widget.handle_key(press(KeyCode::Down));
        let outcome = widget.handle_key(press(KeyCode::Enter));
        assert!(
            matches!(outcome, ChatOutcome::SwitchModel(ref m, _) if m == "claude-sonnet-5"),
            "expected a switch to claude-sonnet-5"
        );
        // A pending or failed switch must retain the actual current model.
        assert!(widget
            .session
            .models
            .iter()
            .any(|m| { m.is_current && m.request_model == "claude-opus-4-8" }));
        widget.apply_turn_event(TurnEvent::SystemNotice {
            body: "Could not change model".into(),
            is_error: true,
        });
        assert!(widget
            .session
            .models
            .iter()
            .any(|m| { m.is_current && m.request_model == "claude-opus-4-8" }));
        widget.apply_turn_event(TurnEvent::ModelChanged {
            model: "claude-sonnet-5".into(),
            profile: Some("anthropic".into()),
        });
        // Reopen: the current marker now points at the switched-to model.
        submit_command(&mut widget, "/model");
        let current: Vec<String> = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| {
                v.as_any()
                    .downcast_ref::<crate::bottom_pane::model_picker_view::ModelPickerView>()
            })
            .expect("picker open")
            .rows()
            .iter()
            .filter(|r| r.is_current)
            .map(|r| r.request_model.clone())
            .collect();
        assert_eq!(
            current,
            vec!["claude-sonnet-5".to_string()],
            "the `●` current marker follows the switch"
        );
        assert_eq!(
            widget.session.model_provenance,
            lingxi_core::host::ModelProvenance::UserOrEnv,
            "a picker switch changes the live model ownership"
        );
        assert!(
            widget
                .session
                .models
                .iter()
                .all(|row| !row.provenance.is_managed()),
            "the old managed row must not retain the administrator attribution"
        );
    }

    #[test]
    fn set_current_model_is_provider_scoped_for_shared_wire_ids() {
        // Live-QA regression: `gpt-5.5` exists under BOTH OpenAI and GitHub
        // Copilot. Switching to Copilot's gpt-5.5 must dot ONLY the Copilot row
        // — the after-switch re-point previously matched request_model alone, so
        // both provider rows lit the `●`.
        let mut widget = ChatWidget::new(
            Vec::new(),
            SessionInfo {
                models: vec![
                    ModelRow {
                        display: "GPT-5.5".into(),
                        request_model: "gpt-5.5".into(),
                        profile: Some("openai".into()),
                        provider_label: "OpenAI".into(),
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
                        profile: Some("github-copilot".into()),
                        provider_label: "GitHub Copilot".into(),
                        provenance: lingxi_core::host::ModelProvenance::ProviderCatalogTier,
                        is_current: false,
                        catalog_offered: false,
                        supports_reasoning: true,
                        supports_multimodal: false,
                        details: Vec::new(),
                        fusion_analyst_capable: false,
                    },
                ],
                ..Default::default()
            },
        );

        widget.set_current_model("gpt-5.5", Some("github-copilot"));
        let current: Vec<&str> = widget
            .session
            .models
            .iter()
            .filter(|m| m.is_current)
            .map(|m| m.profile.as_deref().unwrap_or(""))
            .collect();
        assert_eq!(
            current,
            vec!["github-copilot"],
            "only the switched-to provider's gpt-5.5 row is current"
        );

        // Fallback: an unqualified switch (profile None — resolve-by-id) marks
        // by model id alone, mirroring the launch-time marker in mode.rs.
        widget.set_current_model("gpt-5.5", None);
        assert_eq!(
            widget
                .session
                .models
                .iter()
                .filter(|m| m.is_current)
                .count(),
            2,
            "profile-less switch falls back to model-only matching"
        );
    }

    #[test]
    fn permission_mode_confirmation_restores_rejected_optimistic_choice() {
        let mut widget = widget_with_models();
        widget
            .bottom_pane
            .set_permission_mode(permission::PermissionMode::BypassPermissions);
        widget.apply_turn_event(TurnEvent::PermissionModeChanged("default".into()));
        assert_eq!(
            widget.bottom_pane.permission_mode(),
            permission::PermissionMode::Default
        );
    }

    #[test]
    fn model_switch_reports_request_model_and_profile() {
        let mut widget = widget_with_models();
        assert!(matches!(
            submit_command(&mut widget, "/model"),
            ChatOutcome::Continue
        ));
        assert!(widget
            .bottom_pane()
            .view_stack()
            .contains::<ModelPickerView>());
        // Picker owns the keyboard: move up to the first (Opus) row and confirm.
        widget.handle_key(press(KeyCode::Up));
        let outcome = widget.handle_key(press(KeyCode::Enter));
        assert!(matches!(
            outcome,
            ChatOutcome::SwitchModel(ref m, ref p)
                if m == "claude-opus-4-8" && p.as_deref() == Some("anthropic")
        ));
        assert!(!widget
            .bottom_pane()
            .view_stack()
            .contains::<ModelPickerView>());
        // The switch is echoed as a system message.
        let body = cell::<crate::history_cell::system::SystemTextCell>(&widget, 0).body();
        assert!(
            body.contains("Switching model to claude-opus-4-8"),
            "{body}"
        );
    }

    #[test]
    fn skills_memory_status_config_open_focused_views_not_scrollback_dumps() {
        // Criterion 18: each command opens a focused ScreenView and leaves
        // the transcript untouched (no scrollback dump), then Esc returns to
        // the composer.
        // NOTE: `/memory` is deliberately absent — claude-code 2.1.205's
        // `/memory` opens a memory file in the editor (see `cmd_memory` /
        // `MemoryHandler`), it is not a read-only listing view.
        let session = SessionInfo {
            skills: vec![crate::session::InfoRow::new(
                "brainstorming",
                Some("Project skills · explore ideas".to_string()),
            )],
            ..Default::default()
        };
        for cmd in ["/skills", "/status", "/config"] {
            let mut widget = ChatWidget::new(Vec::new(), session.clone());
            let outcome = submit_command(&mut widget, cmd);
            assert!(matches!(outcome, ChatOutcome::Continue), "{cmd}");
            assert!(
                widget.bottom_pane().view_stack().contains::<ScreenView>(),
                "{cmd} opens a focused view"
            );
            assert!(
                widget.transcript().is_empty(),
                "{cmd} must not dump into scrollback"
            );
            assert!(!widget.turn_running(), "{cmd} starts no turn");
            widget.handle_key(press(KeyCode::Esc));
            assert!(
                widget.bottom_pane().view_stack().is_empty(),
                "{cmd} closes back to the composer"
            );
        }
    }

    #[test]
    fn slash_theme_opens_picker_and_enter_applies_and_reports_for_persistence() {
        let mut widget = widget();
        assert_eq!(
            widget.theme_setting(),
            ThemeSetting::Named(ThemeName::Dark),
            "hermetic default"
        );
        assert!(matches!(
            submit_command(&mut widget, "/theme"),
            ChatOutcome::Continue
        ));
        assert!(widget
            .bottom_pane()
            .view_stack()
            .contains::<ThemePickerView>());
        // Move from "Dark mode" (index 1) to "Light mode" (index 2), commit.
        widget.handle_key(press(KeyCode::Down));
        let outcome = widget.handle_key(press(KeyCode::Enter));
        // The theme is applied live AND surfaced so the app can persist it.
        assert!(matches!(
            outcome,
            ChatOutcome::SetTheme(ThemeSetting::Named(ThemeName::Light))
        ));
        assert_eq!(
            widget.theme_setting(),
            ThemeSetting::Named(ThemeName::Light)
        );
        assert_eq!(widget.theme_name(), ThemeName::Light);
        assert_eq!(widget.theme, tui_core::theme::theme_for(ThemeName::Light));
        assert!(
            widget.bottom_pane().view_stack().is_empty(),
            "picker closes on commit"
        );
        assert!(widget.transcript().is_empty(), "no scrollback dump");

        // Esc cancels without touching the applied theme.
        submit_command(&mut widget, "/theme");
        widget.handle_key(press(KeyCode::Esc));
        assert!(widget.bottom_pane().view_stack().is_empty());
        assert_eq!(widget.theme_name(), ThemeName::Light);
    }

    /// `/permissions` opens the interactive rule editor, and an add keystroke
    /// round-trips through the view stack to a `ChatOutcome::PermissionAction`
    /// while KEEPING the editor open (edit-in-place).
    #[test]
    fn permissions_command_opens_editor_and_add_round_trips_to_chat_outcome() {
        use crate::bottom_pane::permissions_editor_view::PermissionsEditorView;
        use crate::bottom_pane::PermissionAction;

        let mut widget = widget();
        assert!(matches!(
            submit_command(&mut widget, "/permissions"),
            ChatOutcome::Continue
        ));
        assert!(
            widget
                .bottom_pane()
                .view_stack()
                .contains::<PermissionsEditorView>(),
            "editor view opened"
        );
        // Type a rule and press Enter → PermissionAction(Add), editor stays open.
        typ(&mut widget, "Bash(npm:*)");
        let outcome = widget.handle_key(press(KeyCode::Enter));
        match outcome {
            ChatOutcome::PermissionAction(PermissionAction::Add {
                rule,
                behavior,
                dest,
            }) => {
                assert_eq!(rule, "Bash(npm:*)");
                assert_eq!(behavior, permission::PermissionBehavior::Allow);
                assert_eq!(dest, permission::PermissionUpdateDestination::LocalSettings);
            }
            _ => panic!("expected ChatOutcome::PermissionAction(Add)"),
        }
        assert!(
            widget
                .bottom_pane()
                .view_stack()
                .contains::<PermissionsEditorView>(),
            "editor stays open after an add"
        );
        // Esc closes it.
        widget.handle_key(press(KeyCode::Esc));
        assert!(widget.bottom_pane().view_stack().is_empty());
    }

    /// `/resume` opens the session picker seeded from the preloaded rows, and
    /// pressing Enter on a row round-trips to `ChatOutcome::SwitchSession(uuid)`
    /// (the loop-unwinding signal that re-mounts the chosen session).
    #[test]
    fn resume_command_opens_picker_and_enter_yields_switch_session() {
        use crate::bottom_pane::resume_picker_view::ResumePickerView;
        use crate::resume::ResumeRow;

        let want = uuid::Uuid::new_v4();
        let rows = vec![ResumeRow {
            uuid: want,
            transcript_path: "/test/selected.jsonl".into(),
            title: "fix the parser".to_string(),
            metadata_label: "2 minutes ago \u{00b7} 4 messages".to_string(),
        }];

        let mut widget = widget();
        widget.set_resume_rows(rows);
        assert!(matches!(
            submit_command(&mut widget, "/resume"),
            ChatOutcome::Continue
        ));
        assert!(
            widget
                .bottom_pane()
                .view_stack()
                .contains::<ResumePickerView>(),
            "resume picker opened"
        );
        // Enter on the only row → SwitchSession(uuid), picker closes.
        match widget.handle_key(press(KeyCode::Enter)) {
            ChatOutcome::SwitchSession(selection) => {
                assert_eq!(selection.uuid, want);
                assert_eq!(
                    selection.transcript_path,
                    std::path::PathBuf::from("/test/selected.jsonl")
                );
            }
            _ => panic!("expected ChatOutcome::SwitchSession"),
        }
        assert!(
            widget.bottom_pane().view_stack().is_empty(),
            "picker closes after a pick"
        );
    }

    #[test]
    fn resume_catalog_tracks_live_cwd_and_keeps_the_displayed_source() {
        use crate::bottom_pane::resume_picker_view::ResumePickerView;
        use crate::resume::ResumeRow;
        let current = std::sync::Arc::new(std::sync::Mutex::new(std::path::PathBuf::from("/a")));
        let provider = current.clone();
        let id = uuid::Uuid::new_v4();
        let row = |path: &str, title: &str| ResumeRow {
            uuid: id,
            transcript_path: path.into(),
            title: title.into(),
            metadata_label: String::new(),
        };
        let mut widget = widget();
        widget.set_hyperlink_cwd_provider(std::sync::Arc::new(move || {
            provider.lock().unwrap().clone()
        }));
        widget.set_resume_catalog("/a".into(), vec![row("/a/source.jsonl", "A")]);
        *current.lock().unwrap() = "/b".into();
        assert!(matches!(widget.cmd_resume(""), ChatOutcome::Continue));
        assert!(!widget
            .bottom_pane()
            .view_stack()
            .contains::<ResumePickerView>());
        widget.apply_turn_event(TurnEvent::ResumeCatalogRefreshed {
            cwd: "/a".into(),
            rows: vec![(id, "/a/stale.jsonl".into(), "stale".into(), String::new())],
        });
        assert!(matches!(widget.cmd_resume(""), ChatOutcome::Continue));
        assert!(!widget
            .bottom_pane()
            .view_stack()
            .contains::<ResumePickerView>());
        widget.apply_turn_event(TurnEvent::ResumeCatalogRefreshed {
            cwd: "/b".into(),
            rows: vec![(id, "/b/selected.jsonl".into(), "B".into(), String::new())],
        });
        widget.cmd_resume("");
        assert!(widget
            .bottom_pane()
            .view_stack()
            .contains::<ResumePickerView>());
        // A later catalog update cannot change the source already displayed.
        widget.apply_turn_event(TurnEvent::ResumeCatalogRefreshed {
            cwd: "/b".into(),
            rows: vec![(id, "/b/other.jsonl".into(), "other".into(), String::new())],
        });
        match widget.handle_key(press(KeyCode::Enter)) {
            ChatOutcome::SwitchSession(selection) => {
                assert_eq!(selection.uuid, id);
                assert_eq!(
                    selection.transcript_path,
                    std::path::PathBuf::from("/b/selected.jsonl")
                );
            }
            _ => panic!("expected exact displayed selection"),
        }
    }

    /// `/resume <term>` opens the picker pre-filtered by the argument.
    #[test]
    fn resume_command_with_arg_prefilters_the_picker() {
        use crate::bottom_pane::resume_picker_view::ResumePickerView;
        use crate::resume::ResumeRow;

        let mut widget = widget();
        widget.set_resume_rows(vec![
            ResumeRow {
                uuid: uuid::Uuid::new_v4(),
                transcript_path: "/test/first.jsonl".into(),
                title: "fix bug".to_string(),
                metadata_label: String::new(),
            },
            ResumeRow {
                uuid: uuid::Uuid::new_v4(),
                transcript_path: "/test/second.jsonl".into(),
                title: "add feature".to_string(),
                metadata_label: String::new(),
            },
        ]);
        submit_command(&mut widget, "/resume feature");
        let picker = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|v| v.as_any().downcast_ref::<ResumePickerView>())
            .expect("resume picker active");
        assert_eq!(picker.state().filtered().len(), 1);
        assert_eq!(picker.state().filtered()[0].title, "add feature");
    }

    #[test]
    fn slash_color_sets_resets_lists_and_rejects_with_system_echoes() {
        use crate::history_cell::system::SystemTextCell;
        let mut widget = widget();

        // Set: accent applied to the pane + byte-locked echo.
        submit_command(&mut widget, "/color cyan");
        assert_eq!(
            widget.bottom_pane().accent(),
            Some(crate::color::accent_color("cyan"))
        );
        assert_eq!(
            cell::<SystemTextCell>(&widget, 0).body(),
            "Session color set to: cyan"
        );

        // Invalid: error echo, accent untouched.
        submit_command(&mut widget, "/color chartreuse");
        assert!(widget.bottom_pane().accent().is_some());
        let invalid = cell::<SystemTextCell>(&widget, 1);
        assert!(invalid.body().starts_with("Invalid color \"chartreuse\"."));
        assert!(invalid.is_error(), "invalid color echoes as an error");

        // Reset alias: accent cleared.
        submit_command(&mut widget, "/color default");
        assert_eq!(widget.bottom_pane().accent(), None);
        assert_eq!(
            cell::<SystemTextCell>(&widget, 2).body(),
            "Session color reset to default"
        );

        // Bare /color: lists the available colors (ArgSpec::Optional).
        submit_command(&mut widget, "/color");
        let list = cell::<SystemTextCell>(&widget, 3);
        assert!(
            list.body().starts_with("Please provide a color."),
            "{}",
            list.body()
        );
        assert!(!widget.turn_running(), "no prompt turn for /color");
    }

    #[test]
    fn slash_stats_opens_session_stats_view_with_real_counts() {
        // claude-code 2.1.205 removed the standalone `/stats` screen: the name
        // survives only as a `/usage` alias (with `/cost`), and `/usage`
        // gracefully no-ops here without an engine handle.
        let mut widget = ChatWidget::new(
            vec![RenderedMessage::UserText {
                body: "hi".to_string(),
                timestamp: 0,
            }],
            SessionInfo::default(),
        );
        assert_eq!(
            crate::command::resolve("/stats").expect("alias").0.name,
            "/usage"
        );
        assert_eq!(
            crate::command::resolve("/cost").expect("alias").0.name,
            "/usage"
        );
        assert!(matches!(
            submit_command(&mut widget, "/stats"),
            ChatOutcome::Continue
        ));
        let sys = cell::<crate::history_cell::system::SystemTextCell>(&widget, 1);
        assert!(
            sys.body().contains("/usage is unavailable"),
            "alias routes to /usage: {}",
            sys.body()
        );
    }

    #[test]
    fn slash_export_writes_raw_transcript_and_never_clobbers() {
        let dir = std::env::temp_dir().join(format!("tui-rata-cmd-export-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        let mut widget = ChatWidget::new(
            vec![
                RenderedMessage::UserText {
                    body: "hi".to_string(),
                    timestamp: 0,
                },
                RenderedMessage::AssistantText {
                    body: "hello there".to_string(),
                    timestamp: 0,
                },
            ],
            SessionInfo::default(),
        );
        widget.set_export_dir(dir.clone());

        // Named export writes the committed cells' raw (copy-friendly) text.
        assert!(matches!(
            submit_command(&mut widget, "/export conv"),
            ChatOutcome::Continue
        ));
        let body = std::fs::read_to_string(dir.join("conv.txt")).expect("exported file");
        assert!(body.contains("hi"), "{body}");
        assert!(body.contains("hello there"), "{body}");
        let echo = cell::<crate::history_cell::system::SystemTextCell>(&widget, 2);
        assert!(
            echo.body().starts_with("Conversation exported to: "),
            "{}",
            echo.body()
        );
        assert!(!echo.is_error());

        // Re-exporting to the same name refuses to clobber, as an error echo.
        submit_command(&mut widget, "/export conv");
        let echo = cell::<crate::history_cell::system::SystemTextCell>(&widget, 3);
        assert!(
            echo.body().starts_with("Failed to export conversation:"),
            "{}",
            echo.body()
        );
        assert!(echo.is_error());

        // Bare /export falls back to the timestamped default filename.
        submit_command(&mut widget, "/export");
        let echo = cell::<crate::history_cell::system::SystemTextCell>(&widget, 4);
        assert!(
            echo.body().contains("lingxi-transcript-"),
            "{}",
            echo.body()
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn slash_copy_echoes_confirmation_and_hands_text_to_the_caller() {
        use crate::history_cell::system::SystemTextCell;
        let mut widget = widget();

        // Empty transcript: byte-locked error, no clipboard handoff.
        assert!(matches!(
            submit_command(&mut widget, "/copy"),
            ChatOutcome::Continue
        ));
        let echo = cell::<SystemTextCell>(&widget, 0);
        assert_eq!(echo.body(), "No assistant message to copy");
        assert!(echo.is_error());

        // Two replies: /copy takes the latest, /copy 2 reaches back.
        let mut widget = ChatWidget::new(
            vec![
                RenderedMessage::AssistantText {
                    body: "older reply".to_string(),
                    timestamp: 0,
                },
                RenderedMessage::AssistantText {
                    body: "newest".to_string(),
                    timestamp: 0,
                },
            ],
            SessionInfo::default(),
        );
        let outcome = submit_command(&mut widget, "/copy");
        assert!(matches!(outcome, ChatOutcome::CopyToClipboard(ref t) if t == "newest"));
        assert_eq!(
            cell::<SystemTextCell>(&widget, 2).body(),
            "Copied to clipboard (6 characters, 1 lines)"
        );
        let outcome = submit_command(&mut widget, "/copy 2");
        assert!(matches!(outcome, ChatOutcome::CopyToClipboard(ref t) if t == "older reply"));
        // Out-of-range and junk args echo errors without a handoff.
        assert!(matches!(
            submit_command(&mut widget, "/copy 9"),
            ChatOutcome::Continue
        ));
        assert_eq!(
            cell::<SystemTextCell>(&widget, 4).body(),
            "Only 2 assistant messages available to copy"
        );
        assert!(!widget.turn_running(), "/copy starts no turn");
    }

    fn acknowledge_session_clear(widget: &mut ChatWidget) -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        widget.apply_turn_event(TurnEvent::SessionCleared {
            session_id: uuid::Uuid::new_v4().to_string(),
            home: home.path().to_owned(),
            cwd: home.path().to_owned(),
        });
        home
    }

    #[test]
    fn clear_aliases_request_backend_reset_and_preserve_history_until_ack() {
        for command in ["/clear", "/reset", "/new"] {
            let mut widget = ChatWidget::new(
                vec![RenderedMessage::UserText {
                    body: "old context".into(),
                    timestamp: 0,
                }],
                SessionInfo::default(),
            );
            assert!(
                matches!(
                    submit_command(&mut widget, command),
                    ChatOutcome::ClearSession(None)
                ),
                "{command}"
            );
            assert_eq!(
                widget.transcript().committed_cells().len(),
                1,
                "no optimistic deletion before SDK commit"
            );
            let _home = acknowledge_session_clear(&mut widget);
            assert!(widget.transcript().is_empty());
            assert!(matches!(
                widget.submit_prompt("fresh prompt".into()),
                ChatOutcome::Submit(_, _, _, _)
            ));
        }
        let mut widget = widget();
        assert!(
            matches!(submit_command(&mut widget, "/clear previous conversation"),
            ChatOutcome::ClearSession(Some(title)) if title == "previous conversation")
        );
    }

    #[test]
    fn clear_failure_preserves_transcript_and_allows_retry() {
        let mut widget = ChatWidget::new(
            vec![RenderedMessage::UserText {
                body: "old context".into(),
                timestamp: 0,
            }],
            SessionInfo::default(),
        );
        let old_turn = CancellationToken::new();
        widget.apply_turn_event(TurnEvent::TurnStartedWithCancel(old_turn.clone()));
        widget.apply_turn_event(TurnEvent::TextDelta("old partial reply".into()));
        widget.apply_turn_event(TurnEvent::CostUpdated("$0.0123".into()));
        assert!(matches!(
            widget.cmd_clear(""),
            ChatOutcome::ClearSession(None)
        ));
        assert!(old_turn.is_cancelled());
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        widget.apply_turn_event(TurnEvent::SessionClearFailed("writer unavailable".into()));
        assert_eq!(widget.transcript().committed_cells().len(), 2);
        assert_eq!(widget.cost.as_deref(), Some("$0.0123"));
        let error = cell::<crate::history_cell::system::SystemTextCell>(&widget, 1);
        assert!(error.is_error());
        assert!(error.body().contains("writer unavailable"));
        assert!(
            !widget.turn_running(),
            "failed clear cannot retain the canceled busy token"
        );
        assert!(widget.current_turn.is_none());
        assert!(widget
            .transcript()
            .current_turn_assistant_text()
            .contains("old partial reply"));
        assert!(matches!(
            widget.submit_prompt("next prompt after failure".into()),
            ChatOutcome::Submit(_, _, _, _)
        ));
        assert!(matches!(
            widget.cmd_clear(""),
            ChatOutcome::ClearSession(None)
        ));
    }

    #[test]
    fn clear_waits_for_ack_blocks_prompts_and_discards_old_turn_events() {
        let mut widget = ChatWidget::new(
            vec![RenderedMessage::UserText {
                body: "old context".into(),
                timestamp: 0,
            }],
            SessionInfo::default(),
        );
        let old_turn = CancellationToken::new();
        widget.apply_turn_event(TurnEvent::TurnStartedWithCancel(old_turn.clone()));
        widget.apply_turn_event(TurnEvent::TextDelta("partial old reply".into()));
        widget.apply_turn_event(TurnEvent::CostUpdated("$0.0123".into()));
        let count = widget.transcript().committed_cells().len();
        assert!(matches!(
            widget.cmd_clear(""),
            ChatOutcome::ClearSession(None)
        ));
        assert!(old_turn.is_cancelled());
        assert!(matches!(
            widget.submit_prompt("too early".into()),
            ChatOutcome::Continue
        ));
        let stale = CancellationToken::new();
        widget.apply_turn_event(TurnEvent::TurnStartedWithCancel(stale));
        widget.apply_turn_event(TurnEvent::TextDelta("stale old reply".into()));
        widget.apply_turn_event(TurnEvent::CostUpdated("$9.9999".into()));
        widget.apply_turn_event(TurnEvent::CostSnapshotUpdated(
            lingxi_core::host::CostSnapshot {
                input_tokens: 99,
                ..Default::default()
            },
        ));
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert_eq!(widget.transcript().committed_cells().len(), count);
        assert_eq!(widget.cost.as_deref(), Some("$0.0123"));
        assert!(!widget.turn_running());
        let _home = acknowledge_session_clear(&mut widget);
        assert!(widget.transcript().is_empty());
        assert_eq!(widget.cost, None);
        assert!(matches!(
            widget.submit_prompt("new prompt".into()),
            ChatOutcome::Submit(_, _, _, _)
        ));
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::TextDelta("fresh reply".into()));
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert_eq!(widget.transcript().committed_cells().len(), 2);
        assert_eq!(cell::<AssistantTextCell>(&widget, 1).body(), "fresh reply");
    }

    #[test]
    fn slash_clear_resets_transcript_and_commit_cursor() {
        let mut widget = ChatWidget::new(
            vec![RenderedMessage::SystemText {
                body: "old".to_string(),
                timestamp: 0,
                is_error: false,
            }],
            SessionInfo::default(),
        );
        let mut terminal = test_terminal();
        widget.flush_scrollback(&mut terminal).unwrap();
        assert_eq!(widget.transcript().committed_to_terminal(), 1);
        assert!(matches!(
            submit_command(&mut widget, "/clear"),
            ChatOutcome::ClearSession(None)
        ));
        assert!(!widget.transcript().is_empty());
        let _home = acknowledge_session_clear(&mut widget);
        assert!(widget.transcript().is_empty());
        assert_eq!(widget.transcript().committed_to_terminal(), 0);

        // Criterion 17 (coherence): transcript state AND the native-scrollback
        // commit counter reset TOGETHER — the next flush is a no-op on the
        // emptied transcript, and new content commits cleanly from zero.
        widget.flush_scrollback(&mut terminal).unwrap();
        assert_eq!(widget.transcript().committed_to_terminal(), 0);
        widget.transcript.push_message(RenderedMessage::SystemText {
            body: "fresh".to_string(),
            timestamp: 0,
            is_error: false,
        });
        widget.flush_scrollback(&mut terminal).unwrap();
        assert_eq!(
            widget.transcript().committed_to_terminal(),
            1,
            "post-clear content commits from a zeroed cursor"
        );
    }

    /// One string per buffer row.
    fn buffer_rows(buf: &Buffer) -> Vec<String> {
        let area = buf.area;
        (area.top()..area.bottom())
            .map(|y| {
                (area.left()..area.right())
                    .map(|x| {
                        buf.cell(Position::new(x, y))
                            .map_or(" ", ratatui::buffer::Cell::symbol)
                    })
                    .collect::<String>()
            })
            .collect()
    }

    #[test]
    fn render_contract_refreshes_status_and_delegates_cursor_to_the_pane() {
        let mut widget = widget();
        typ(&mut widget, "go");
        widget.handle_key(press(KeyCode::Enter));
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let width = 80;
        // The just-opened empty active assistant cell renders NO tail row (no
        // stray `●` before content), so the tail height is 0 and the running
        // pane sits at the top.
        let tail_height = widget.live_tail_height(width);
        assert_eq!(tail_height, 0, "empty active cell renders no tail row");
        // `desired_height` uses the FRESHLY computed running flag (Task 5:
        // height is now running-dependent), not `bottom_pane().desired_height`
        // directly — the pane's own flag only updates inside
        // `handle_key`/`render`, and neither has run yet at this point.
        assert_eq!(
            widget.desired_height(width),
            widget.bottom_pane().desired_height_for(width, true) + tail_height
        );
        let area = Rect::new(0, 0, width, widget.desired_height(width).max(4));
        let mut buf = Buffer::empty(area);
        widget.render(area, &mut buf);
        // The render refreshed the pane's task status before drawing: the
        // spinner row (just below the tail) reflects the in-flight turn.
        let status_row = &buffer_rows(&buf)[usize::from(tail_height)];
        assert!(
            status_row.contains("esc to interrupt"),
            "status: {status_row}"
        );
        assert!(
            status_row.contains("Ctrl-C: cancel"),
            "status: {status_row}"
        );
        // Cursor position/style delegate to the pane within its sub-area
        // below the live tail.
        let (_, pane_area) = widget.split_area(area, tail_height);
        assert_eq!(pane_area.y, tail_height);
        assert_eq!(
            widget.cursor_pos(area),
            widget.bottom_pane().cursor_pos(pane_area)
        );
        assert!(widget.cursor_pos(area).is_some());
    }

    #[test]
    fn mid_turn_text_delta_is_visible_in_the_rendered_frame_before_turn_ended() {
        let mut widget = widget();
        submit_command(&mut widget, "go");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let width = 80u16;
        let pane_only = widget.bottom_pane().desired_height(width);
        widget.apply_turn_event(TurnEvent::TextDelta("streamed reply words".to_string()));
        // desired_height accounts for the live tail…
        let height = widget.desired_height(width);
        assert!(
            height > pane_only,
            "tail must grow the widget: {height} <= {pane_only}"
        );
        // …and the mid-turn delta is VISIBLE in the rendered frame — before
        // any TurnEnded — drawn ABOVE the bottom pane (acceptance criterion
        // 12: streaming text stays visible while the turn is active).
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        widget.render(area, &mut buf);
        let rows = buffer_rows(&buf);
        let text_row = rows
            .iter()
            .position(|row| row.contains("streamed reply words"))
            .unwrap_or_else(|| panic!("streamed text not rendered:\n{}", rows.join("\n")));
        let status_row = rows
            .iter()
            .position(|row| row.contains("esc to interrupt"))
            .expect("running status row rendered");
        assert!(
            text_row < status_row,
            "tail above the pane: text row {text_row}, status row {status_row}"
        );
        // The composer prompt still renders beneath the tail.
        assert!(
            rows.iter().any(|row| row.starts_with('›')),
            "composer visible:\n{}",
            rows.join("\n")
        );
    }

    /// The last leg of the attachment chain: an emitted record must reach the
    /// transcript as a drawable cell. The renderer and the
    /// `RenderedMessage::Attachment` mapping already existed; before this the
    /// only thing constructing one was a test fixture, so the cells could never
    /// appear in a real session.
    #[test]
    fn an_attachment_event_reaches_the_transcript() {
        let mut widget = widget();
        submit_command(&mut widget, "go");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::Attachment {
            attachment: tui_core::message::Attachment::NestedMemory {
                display_path: "sub/LINGXI.md".to_string(),
            },
        });
        // Assert on what the USER sees, not just that a cell was stored: the
        // renderer draws `Loaded {display_path}`.
        let rendered = widget
            .transcript
            .visible_fullscreen_lines(80, &Theme::default())
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            rendered.contains("Loaded sub/LINGXI.md"),
            "the attachment must be drawn in the transcript; got:\n{rendered}"
        );
    }

    #[test]
    fn spinner_shows_api_retry_status_then_clears_on_content() {
        let mut widget = widget();
        submit_command(&mut widget, "go");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ApiRetry {
            message: "provider internal error".to_string(),
            attempt: 3,
            max_retries: 10,
            delay_ms: 5_000,
        });
        assert_eq!(widget.spinner_text(), "⌁ Reconnecting 3/10");
        assert_eq!(
            widget.pane_status().retry_message.as_deref(),
            Some("provider internal error")
        );
        widget.apply_turn_event(TurnEvent::TextDelta("hi".to_string()));
        assert!(!widget.spinner_text().contains("Reconnecting"));
        assert!(widget.pane_status().retry_message.is_none());
    }

    #[test]
    fn spinner_text_has_frame_activity_elapsed_seconds_and_interrupt_hint() {
        let mut widget = widget();
        submit_command(&mut widget, "go");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        // Default verb (Gap A): a per-turn random sample from the 187-entry
        // claude-code pool, NOT the literal "Working" — plus the animation
        // frame glyph, elapsed seconds, and the esc-to-interrupt hint
        // (claude-code status parity).
        let text = widget.spinner_text();
        let frame = text.chars().next().expect("spinner frame glyph");
        assert!("·✢✳✶✻✽".contains(frame), "unknown frame: {text}");
        // Format is "<frame> <verb>… (<dur> …)" — the timer paren shows from the
        // start (no 30s gate); the interrupt hint lives in the status row.
        let verb = text
            .split("… ")
            .next()
            .and_then(|prefix| prefix.split_once(' '))
            .map(|(_, verb)| verb)
            .unwrap_or_default();
        assert!(
            spinner::SPINNER_VERBS.contains(&verb),
            "expected a sampled pool verb, got {verb:?} in {text:?}"
        );
        assert!(
            text.contains("… (0s"),
            "spinner should carry the live timer: {text}"
        );
        // ToolUseStart swaps the verb for the activity label.
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "Edit".to_string(),
            input: serde_json::json!({}),
        });
        assert!(widget.spinner_text().contains("Editing…"));
    }

    #[test]
    fn tool_heartbeat_updates_live_elapsed_without_transcript_growth() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let id = lingxi_core::types::ToolUseId::from("heartbeat-tool");
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: id.clone(),
            tool: "Bash".to_string(),
            input: serde_json::json!({ "command": "sleep 60" }),
        });
        let before = widget.transcript.committed_cells().len();
        widget.apply_turn_event(TurnEvent::ToolHeartbeat {
            id: id.clone(),
            tool: "Bash".to_string(),
            elapsed_ms: 42_000,
        });
        assert_eq!(widget.transcript.committed_cells().len(), before);
        let running = widget.spinner_text();
        assert!(running.contains("Running Bash…"), "{running}");
        assert!(running.contains("(42s"), "{running}");

        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: id.clone(),
            tool: "Bash".to_string(),
            result: serde_json::json!({ "ok": true }),
        });
        widget.apply_turn_event(TurnEvent::ToolHeartbeat {
            id,
            tool: "Bash".to_string(),
            elapsed_ms: 99_000,
        });
        let completed = widget.spinner_text();
        assert!(!completed.contains("Running Bash…"), "{completed}");
        assert!(!completed.contains("(1m 39s"), "{completed}");
    }

    #[test]
    fn todowrite_in_progress_task_drives_spinner_verb_via_active_form() {
        // Gap B: a `TodoWrite` marking a task `in_progress` should show that
        // task's `activeForm` instead of the generic "Running TodoWrite"
        // tool-activity label or the per-turn random pool verb.
        let mut widget = widget();
        submit_command(&mut widget, "go");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t1"),
            tool: "TodoWrite".to_string(),
            input: serde_json::json!({
                "todos": [
                    {
                        "content": "Build the project",
                        "status": "in_progress",
                        "activeForm": "Compiling the project",
                    },
                    {
                        "content": "Write docs",
                        "status": "pending",
                        "activeForm": "Writing docs",
                    },
                ],
            }),
        });
        assert!(
            widget.spinner_text().contains("Compiling the project…"),
            "expected the in-progress todo's activeForm: {}",
            widget.spinner_text()
        );
        // A later, unrelated tool call does not override the active todo's
        // verb (claude-code's `currentTodo` outranks generic tool activity).
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t2"),
            tool: "Bash".to_string(),
            input: serde_json::json!({}),
        });
        assert!(widget.spinner_text().contains("Compiling the project…"));
        // The active task is session plan state, so it remains visible across
        // turn boundaries until a later authoritative TodoWrite completes it.
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: lingxi_core::types::ToolUseId::from("t2"),
            tool: "Bash".to_string(),
            result: serde_json::json!({}),
        });
        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        widget.apply_turn_event(TurnEvent::TurnStarted);
        assert!(widget.spinner_text().contains("Compiling the project…"));

        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("t3"),
            tool: "TodoWrite".to_string(),
            input: serde_json::json!({
                "todos": [
                    {
                        "content": "Build the project",
                        "status": "completed",
                        "activeForm": "Compiling the project",
                    },
                    {
                        "content": "Write docs",
                        "status": "completed",
                        "activeForm": "Writing docs",
                    },
                ],
            }),
        });
        assert!(!widget.spinner_text().contains("Compiling the project"));
        assert!(widget.bottom_pane().planned_tasks().is_empty());
    }

    #[test]
    fn current_todo_from_todowrite_input_finds_first_active_task() {
        // No `todos` array → None.
        assert!(current_todo_from_todowrite_input(&serde_json::json!({})).is_none());
        // Empty `todos` → None.
        assert!(current_todo_from_todowrite_input(&serde_json::json!({ "todos": [] })).is_none());
        // All pending/completed → None (no active task).
        let all_done = serde_json::json!({
            "todos": [
                { "content": "a", "status": "completed" },
                { "content": "b", "status": "pending" },
            ]
        });
        assert!(current_todo_from_todowrite_input(&all_done).is_none());
        // The first non-pending/non-completed task wins, using its
        // `activeForm`/`content` verbatim.
        let active = serde_json::json!({
            "todos": [
                { "content": "a", "status": "completed" },
                { "content": "Run tests", "status": "in_progress", "activeForm": "Running tests" },
                { "content": "c", "status": "pending" },
            ]
        });
        let todo = current_todo_from_todowrite_input(&active).expect("an active todo");
        assert_eq!(todo.subject, "Run tests");
        assert_eq!(todo.active_form.as_deref(), Some("Running tests"));
    }

    #[test]
    fn todowrite_plan_persists_above_input_after_turn_end() {
        use crate::bottom_pane::input_status::PlanTaskState;

        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: lingxi_core::types::ToolUseId::from("todo-plan"),
            tool: "TodoWrite".into(),
            input: serde_json::json!({
                "todos": [
                    { "content": "Inspect UI", "status": "completed", "activeForm": "Inspecting UI" },
                    { "content": "Implement panel", "status": "in_progress", "activeForm": "Implementing panel" },
                    { "content": "Build CLI", "status": "pending", "activeForm": "Building CLI" }
                ]
            }),
        });
        let tasks = widget.bottom_pane().planned_tasks();
        assert_eq!(tasks.len(), 3);
        assert_eq!(tasks[0].state, PlanTaskState::Completed);
        assert_eq!(tasks[1].state, PlanTaskState::InProgress);
        assert_eq!(tasks[2].state, PlanTaskState::Pending);

        widget.apply_turn_event(TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ));
        assert_eq!(
            widget.bottom_pane().planned_tasks().len(),
            3,
            "working plan remains visible between turns"
        );
    }

    #[test]
    fn v2_task_results_build_and_advance_the_visible_plan() {
        use crate::bottom_pane::input_status::PlanTaskState;

        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let create = lingxi_core::types::ToolUseId::from("task-create");
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: create.clone(),
            tool: "TaskCreate".into(),
            input: serde_json::json!({
                "subject": "Implement status panel",
                "description": "Render plan state",
                "activeForm": "Implementing status panel"
            }),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: create,
            tool: "TaskCreate".into(),
            result: serde_json::json!({
                "task": { "id": "1", "subject": "Implement status panel" }
            }),
        });
        assert_eq!(widget.bottom_pane().planned_tasks().len(), 1);
        assert_eq!(
            widget.bottom_pane().planned_tasks()[0].state,
            PlanTaskState::Pending
        );

        let update = lingxi_core::types::ToolUseId::from("task-update");
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: update.clone(),
            tool: "TaskUpdate".into(),
            input: serde_json::json!({ "taskId": "1", "status": "in_progress" }),
        });
        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: update,
            tool: "TaskUpdate".into(),
            result: serde_json::json!({ "success": true, "taskId": "1" }),
        });
        assert_eq!(
            widget.bottom_pane().planned_tasks()[0].state,
            PlanTaskState::InProgress
        );
        assert_eq!(
            widget
                .current_todo
                .as_ref()
                .map(|todo| todo.subject.as_str()),
            Some("Implement status panel")
        );
    }

    #[test]
    fn task_named_tool_keeps_ordinary_activity_without_agent_status() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let id = lingxi_core::types::ToolUseId::from("ordinary-task-tool");
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: id.clone(),
            tool: "Task".into(),
            input: serde_json::json!({ "description": "Ordinary task" }),
        });
        assert_eq!(widget.activity.as_deref(), Some("Running Task"));
        assert!(widget.foreground_agents.is_empty());
        assert!(widget.bottom_pane().running_agents().is_empty());
        assert_eq!(widget.active_tool_id.as_ref(), Some(&id));

        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id,
            tool: "Task".into(),
            result: serde_json::json!({ "success": true }),
        });
        assert!(widget.active_tool_id.is_none());
        assert!(widget.foreground_agents.is_empty());
        assert!(widget.bottom_pane().running_agents().is_empty());
    }

    #[test]
    fn agent_status_combines_foreground_and_background_lifecycles() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let foreground = lingxi_core::types::ToolUseId::from("agent-tool");
        widget.apply_turn_event(TurnEvent::ToolUseStart {
            id: foreground.clone(),
            tool: "Agent".into(),
            input: serde_json::json!({
                "subagent_type": "Explore",
                "description": "Map task flow",
                "prompt": "inspect"
            }),
        });
        assert_eq!(widget.bottom_pane().running_agents().len(), 1);
        assert_eq!(
            widget.bottom_pane().running_agents()[0].agent_type,
            "Explore"
        );

        widget.apply_turn_event(TurnEvent::AgentStatusSnapshot {
            agents: vec![RunningAgentStatus {
                awaiting_plan_approval: false,
                id: "a12345678".into(),
                task_type: "local_agent".into(),
                agent_type: "Explore".into(),
                description: "Map task flow".into(),
                status: "running".into(),
                custom_content: None,
            }],
        });
        assert_eq!(widget.bottom_pane().running_agents().len(), 2);

        widget.apply_turn_event(TurnEvent::AgentStatusSnapshot {
            agents: vec![
                RunningAgentStatus {
                    awaiting_plan_approval: false,
                    id: "a12345678".into(),
                    task_type: "local_agent".into(),
                    agent_type: "Explore".into(),
                    description: "Map task flow".into(),
                    status: "running".into(),
                    custom_content: None,
                },
                RunningAgentStatus {
                    awaiting_plan_approval: false,
                    id: "a87654321".into(),
                    task_type: "local_agent".into(),
                    agent_type: "Explore".into(),
                    description: "Map task flow".into(),
                    status: "running".into(),
                    custom_content: None,
                },
            ],
        });
        assert_eq!(
            widget.bottom_pane().running_agents().len(),
            3,
            "distinct agents with the same label remain visible"
        );

        widget.apply_turn_event(TurnEvent::ToolUseResult {
            id: foreground,
            tool: "Agent".into(),
            result: serde_json::json!({ "status": "async_launched" }),
        });
        assert_eq!(widget.bottom_pane().running_agents().len(), 2);
        widget.apply_turn_event(TurnEvent::AgentStatusSnapshot { agents: vec![] });
        assert!(widget.bottom_pane().running_agents().is_empty());
    }

    #[test]
    fn workflow_events_reach_an_already_open_picker() {
        let mut widget = widget();
        widget.bottom_pane.show_workflows(
            Vec::new(),
            crate::bottom_pane::workflows_view::WorkflowWarningConfig::default(),
        );

        widget.apply_turn_event(TurnEvent::MultiAgent(
            tui_core::multiagent::MultiAgentEvent::WorkflowUpsert(
                tui_core::multiagent::WorkflowRow {
                    task_id: "w-live".into(),
                    run_id: Some("wf_live".into()),
                    name: "Build".into(),
                    status: "running".into(),
                    ..tui_core::multiagent::WorkflowRow::default()
                },
            ),
        ));

        let workflows = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|view| {
                view.as_any()
                    .downcast_ref::<crate::bottom_pane::workflows_view::WorkflowsView>()
            })
            .expect("workflow picker remains mounted");
        assert_eq!(workflows.rows().len(), 1);
        assert_eq!(workflows.rows()[0].task_id, "w-live");
    }

    #[test]
    fn task_events_reach_an_already_open_picker() {
        let mut widget = widget();
        widget
            .bottom_pane
            .show_tasks(vec![tui_core::multiagent::TaskRow {
                task_id: "f-live".into(),
                task_type: "local_fusion".into(),
                status: "running".into(),
                description: "Compare sources".into(),
                stage: Some("Running panels 1/3".into()),
                ..tui_core::multiagent::TaskRow::default()
            }]);

        widget.apply_turn_event(TurnEvent::MultiAgent(
            tui_core::multiagent::MultiAgentEvent::TasksRefreshed(vec![
                tui_core::multiagent::TaskRow {
                    task_id: "f-live".into(),
                    task_type: "local_fusion".into(),
                    status: "failed".into(),
                    description: "Compare sources".into(),
                    error: Some("analyst failed".into()),
                    ..tui_core::multiagent::TaskRow::default()
                },
            ]),
        ));

        let tasks = widget
            .bottom_pane()
            .view_stack()
            .active()
            .and_then(|view| {
                view.as_any()
                    .downcast_ref::<crate::bottom_pane::tasks_view::TasksView>()
            })
            .expect("task picker remains mounted");
        assert_eq!(tasks.rows()[0].status, "failed");
        assert_eq!(tasks.rows()[0].error.as_deref(), Some("analyst failed"));
    }

    #[test]
    fn activity_label_maps_known_tools_to_gerunds() {
        assert_eq!(activity_label("Bash"), "Running Bash");
        assert_eq!(activity_label("BashOutput"), "Running Bash");
        assert_eq!(activity_label("Read"), "Reading");
        assert_eq!(activity_label("Write"), "Writing");
        assert_eq!(activity_label("Edit"), "Editing");
        assert_eq!(activity_label("MultiEdit"), "Editing");
        assert_eq!(activity_label("Grep"), "Searching");
        assert_eq!(activity_label("Glob"), "Searching");
        assert_eq!(activity_label("WebFetch"), "Browsing");
        assert_eq!(activity_label("WebSearch"), "Browsing");
        assert_eq!(activity_label("Agent"), "Delegating");
        assert_eq!(activity_label("Task"), "Running Task");
        assert_eq!(activity_label("SomeMcpTool"), "Running SomeMcpTool");
    }

    #[test]
    fn view_run_command_outcomes_dispatch_to_the_widget() {
        /// A stub view that returns a scripted command on any key.
        struct CommandStub(Option<CommandAction>);

        impl Renderable for CommandStub {
            fn render(&self, _area: Rect, _buf: &mut Buffer) {}
            fn desired_height(&self, _width: u16) -> u16 {
                1
            }
        }

        impl BottomPaneView for CommandStub {
            fn handle_key(&mut self, _key: KeyEvent) -> ViewOutcome {
                self.0
                    .take()
                    .map_or(ViewOutcome::Pending, ViewOutcome::RunCommand)
            }

            fn as_any(&self) -> &dyn Any {
                self
            }
        }

        // The view requests the same backend reset before clearing its transcript.
        let mut widget = ChatWidget::new(
            vec![RenderedMessage::SystemText {
                body: "old".to_string(),
                timestamp: 0,
                is_error: false,
            }],
            SessionInfo::default(),
        );
        widget
            .bottom_pane
            .show_view(Box::new(CommandStub(Some(CommandAction::ClearTranscript))));
        assert!(matches!(
            widget.handle_key(press(KeyCode::Enter)),
            ChatOutcome::ClearSession(None)
        ));
        let _home = acknowledge_session_clear(&mut widget);
        assert!(widget.transcript().is_empty());
        assert!(
            widget.bottom_pane().view_stack().is_empty(),
            "completed view popped"
        );

        // Quit surfaces as ChatOutcome::Quit.
        widget
            .bottom_pane
            .show_view(Box::new(CommandStub(Some(CommandAction::Quit))));
        assert!(matches!(
            widget.handle_key(press(KeyCode::Enter)),
            ChatOutcome::Quit
        ));
    }

    // ===== Fix round 1: the remaining bridge-emitted TurnEvent variants =====

    /// The rendered widget rows at `width`, sized to the desired height.
    fn rendered_rows(widget: &mut ChatWidget, width: u16) -> Vec<String> {
        let area = Rect::new(0, 0, width, widget.desired_height(width).max(4));
        let mut buf = Buffer::empty(area);
        widget.render(area, &mut buf);
        buffer_rows(&buf)
    }

    #[test]
    fn cost_updated_shows_in_the_status_row_idle_and_running() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::CostUpdated("$0.0123".to_string()));
        // Idle hints now live in the footer (the LAST row) and carry the dim
        // cost suffix. Width 90 (not 80): the footer's 2-column indent
        // pushes this exact hint+cost combination past 80 columns, clipping
        // the cost suffix — an unrelated width edge case, not what this test
        // checks.
        let rows = rendered_rows(&mut widget, 90);
        let footer = rows.last().expect("footer row");
        assert!(
            footer.contains("Enter: send") && footer.contains("$0.0123"),
            "idle footer row: {footer}"
        );
        // Running spinner row carries it too, and a later event replaces it.
        submit_command(&mut widget, "go");
        widget.apply_turn_event(TurnEvent::TurnStarted);
        widget.apply_turn_event(TurnEvent::CostUpdated("$0.0456".to_string()));
        let rows = rendered_rows(&mut widget, 90);
        let status = rows
            .iter()
            .find(|r| r.contains("esc to interrupt"))
            .expect("running status row");
        assert!(status.contains("$0.0456"), "running status row: {status}");
        assert!(!status.contains("$0.0123"), "stale cost replaced: {status}");
    }

    #[test]
    fn clear_ack_retargets_statusline_identity_and_usage() {
        let mut widget = widget();
        let slot = crate::status_line::new_slot(None);
        {
            let mut state = slot.lock().unwrap();
            state.data.session_id = "old-session".into();
            state.data.transcript_path = "/tmp/old.jsonl".into();
            state.data.total_api_duration_ms = 500;
            state.data.total_lines_added = 8;
            state.data.total_input_tokens = 99;
            state.data.used_tokens = 88;
            state.data.context_pct = 0.75;
        }
        widget.set_status_line(slot.clone());
        assert!(matches!(
            widget.cmd_clear(""),
            ChatOutcome::ClearSession(None)
        ));
        let home = tempfile::tempdir().unwrap();
        let session_id = uuid::Uuid::new_v4().to_string();
        widget.apply_turn_event(TurnEvent::SessionCleared {
            session_id: session_id.clone(),
            home: home.path().to_owned(),
            cwd: home.path().to_owned(),
        });
        let state = slot.lock().unwrap();
        assert_eq!(state.data.session_id, session_id);
        assert!(state
            .data
            .transcript_path
            .ends_with(&format!("{session_id}.jsonl")));
        assert_eq!(state.data.cwd, home.path());
        assert_eq!(state.data.total_api_duration_ms, 0);
        assert_eq!(state.data.total_lines_added, 0);
        assert_eq!(state.data.total_input_tokens, 0);
        assert_eq!(state.data.used_tokens, 0);
        assert_eq!(state.data.context_pct, 0.0);
        assert!(state.dirty);
    }

    #[test]
    fn clear_resets_the_status_row_cost() {
        // parity 2.1.212: `/clear` resets the session cost counter (claude-code
        // clearConversation → resetCostState), so the cached status-row cost
        // string must not survive a clear.
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::CostUpdated("$0.0123".to_string()));
        assert_eq!(widget.cost.as_deref(), Some("$0.0123"));
        let rows = rendered_rows(&mut widget, 90);
        assert!(
            rows.last().expect("footer row").contains("$0.0123"),
            "cost shows before clear"
        );

        assert!(matches!(
            widget.cmd_clear(""),
            ChatOutcome::ClearSession(None)
        ));
        assert_eq!(
            widget.cost.as_deref(),
            Some("$0.0123"),
            "preserve until backend ACK"
        );
        let _home = acknowledge_session_clear(&mut widget);

        assert_eq!(widget.cost, None, "clear drops the cached cost");
        let rows = rendered_rows(&mut widget, 90);
        assert!(
            !rows.iter().any(|r| r.contains("$0.0123")),
            "stale cost gone after /clear:\n{}",
            rows.join("\n")
        );
    }

    #[test]
    fn context_pressure_banner_renders_its_own_row_and_clears() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let width = 80;
        let idle_height = widget.desired_height(width);
        widget.apply_turn_event(TurnEvent::ContextPressure {
            banner: Some(lingxi_core::host::ContextPressureBanner {
                text: "Context low (12% remaining)".to_string(),
                level: lingxi_core::host::ContextPressureLevel::Warning,
            }),
            used_fraction: 0.88,
            used_tokens: 0,
            context_window_tokens: 0,
        });
        assert_eq!(
            widget.bottom_pane().context_pressure().map(|b| b.level),
            Some(lingxi_core::host::ContextPressureLevel::Warning)
        );
        // The banner adds exactly one pane row. Idle has no leading status
        // row now, so the banner renders FIRST, above the composer.
        assert_eq!(widget.desired_height(width), idle_height + 1);
        let rows = rendered_rows(&mut widget, width);
        assert!(
            rows[0].contains("Context low (12% remaining)"),
            "banner row: {}",
            rows[0]
        );
        assert!(
            rows.iter().any(|r| r.starts_with('›')),
            "composer still visible:\n{}",
            rows.join("\n")
        );
        // `None` clears the banner and its row.
        widget.apply_turn_event(TurnEvent::ContextPressure {
            banner: None,
            used_fraction: 0.0,
            used_tokens: 0,
            context_window_tokens: 0,
        });
        assert!(widget.bottom_pane().context_pressure().is_none());
        assert_eq!(widget.desired_height(width), idle_height);
    }

    #[test]
    fn context_pressure_feeds_statusline_context_window() {
        // The ContextPressure event's raw tokens reach the statusline payload's
        // full 2.1.206 `context_window` block: integer o2n percentages
        // (75000/200000 → round(37.5) = 38), token totals, window size, and
        // the derived `exceeds_200k_tokens`.
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let slot = crate::status_line::new_slot(
            tui_core::status_line_command::StatusLineConfig::from_settings_value(
                &serde_json::json!({"type": "command", "command": "sl.sh"}),
            ),
        );
        widget.set_status_line(slot.clone());
        widget.apply_turn_event(TurnEvent::ContextPressure {
            banner: None,
            used_fraction: 0.375,
            used_tokens: 75_000,
            context_window_tokens: 200_000,
        });
        let (_, json) = crate::status_line::build_payload(&slot.lock().unwrap()).expect("payload");
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["context_window"]["used_percentage"], 38);
        assert_eq!(v["context_window"]["remaining_percentage"], 62);
        assert_eq!(v["context_window"]["total_input_tokens"], 75_000);
        assert_eq!(v["context_window"]["context_window_size"], 200_000);
        assert_eq!(v["exceeds_200k_tokens"], false);
    }

    #[test]
    fn compaction_completed_folds_one_deduped_compact_boundary() {
        use crate::history_cell::system::CompactBoundaryCell;
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_compact(""), ChatOutcome::Compact(_, _)));
        widget.apply_turn_event(TurnEvent::CompactionCompleted {
            messages_before: 40,
            messages_after: 8,
            bytes_saved: 1024,
            summary: client::protocol::text::ClientTextDto::from_utf8(
                "Summary:\nimportant context",
            ),
        });
        assert_eq!(cells(&widget).len(), 1);
        let boundary = cell::<CompactBoundaryCell>(&widget, 0);
        assert_eq!(boundary.summary(), "Summary:\nimportant context");
        // A duplicate report of the same compaction de-dupes to ONE marker
        // (the old backend's `push_compact_boundary` contract).
        widget.apply_turn_event(TurnEvent::CompactionCompleted {
            messages_before: 40,
            messages_after: 8,
            bytes_saved: 1024,
            summary: client::protocol::text::ClientTextDto::from_utf8(
                "Summary:\nimportant context",
            ),
        });
        assert_eq!(cells(&widget).len(), 1, "consecutive boundaries de-dupe");
        // A NON-boundary message in between makes the next boundary render.
        widget.transcript.push_message(RenderedMessage::SystemText {
            body: "between".to_string(),
            timestamp: 0,
            is_error: false,
        });
        widget.apply_turn_event(TurnEvent::CompactionCompleted {
            messages_before: 12,
            messages_after: 4,
            bytes_saved: 2048,
            summary: client::protocol::text::ClientTextDto::from_utf8("Summary:\nnew context"),
        });
        assert_eq!(cells(&widget).len(), 3);
        let _ = cell::<CompactBoundaryCell>(&widget, 2);
    }

    #[test]
    fn compaction_summary_displays_utf16_only_at_widget_boundary() {
        use crate::history_cell::system::CompactBoundaryCell;
        let (mut widget, _mock) = widget_with_orchestrator();
        assert!(matches!(widget.cmd_compact(""), ChatOutcome::Compact(_, _)));
        widget.apply_turn_event(TurnEvent::CompactionCompleted {
            messages_before: 12,
            messages_after: 4,
            bytes_saved: 256,
            summary: client::protocol::text::ClientTextDto::from_code_units(vec![
                u16::from(b'A'),
                0xd800,
                u16::from(b'B'),
            ]),
        });

        let boundary = cell::<CompactBoundaryCell>(&widget, 0);
        assert_eq!(boundary.summary(), "A\u{fffd}B");
    }

    /// A rejected five-hour rate-limit header snapshot.
    fn rate_limit_rejected() -> TurnEvent {
        TurnEvent::RateLimit {
            status: Some("rejected".to_string()),
            rate_limit_type: Some("five_hour".to_string()),
            utilization: None,
            resets_at: None,
            claim_resets_at: None,
            overage_status: None,
            overage_resets_at: None,
            overage_disabled_reason: None,
            fallback_available: None,
            upgrade_paths: None,
            credits_required: false,
        }
    }

    /// Task 6 (206 overage header fields): `TurnEvent::RateLimit`'s new
    /// `upgrade_paths` / `credits_required` fields reach the composer's own
    /// `RateLimitInfo` unchanged, via the `apply_turn_event` match arm's call
    /// into `turn_rate_limit_into_composer_info`.
    #[test]
    fn rate_limit_upgrade_paths_and_credits_required_reach_composer_info() {
        let info = turn_rate_limit_into_composer_info(
            Some("rejected".to_string()),
            Some("five_hour".to_string()),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some(vec!["overage".to_string()]),
            true,
        );
        assert_eq!(info.upgrade_paths, Some(vec!["overage".to_string()]));
        assert!(info.credits_required);
    }

    #[test]
    fn rate_limit_composes_a_notice_and_dedupes_identical_text() {
        use crate::history_cell::system::RateLimitCell;
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let turn_cells = cells(&widget).len();
        widget.apply_turn_event(rate_limit_rejected());
        assert_eq!(cells(&widget).len(), turn_cells + 1);
        let notice = cell::<RateLimitCell>(&widget, 0);
        assert_eq!(notice.text(), "You've hit your session limit");
        assert_eq!(notice.upsell(), None, "unknown subscription → no upsell");
        // An identical snapshot composes the same text → suppressed.
        widget.apply_turn_event(rate_limit_rejected());
        assert_eq!(
            cells(&widget).len(),
            turn_cells + 1,
            "identical notices never stack"
        );
        // `/clear` resets the dedupe slot with the scrollback: the SAME
        // notice can reappear in the now-empty transcript.
        submit_command(&mut widget, "/clear");
        let _home = acknowledge_session_clear(&mut widget);
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let fresh_turn_cells = cells(&widget).len();
        widget.apply_turn_event(rate_limit_rejected());
        assert_eq!(cells(&widget).len(), fresh_turn_cells + 1);
        assert_eq!(
            cell::<RateLimitCell>(&widget, 0).text(),
            "You've hit your session limit"
        );
    }

    #[test]
    fn rate_limit_overage_transition_notice_fires_once_and_rearms_on_leaving() {
        use crate::history_cell::system::RateLimitCell;
        let overage = || TurnEvent::RateLimit {
            status: Some("rejected".to_string()),
            rate_limit_type: Some("five_hour".to_string()),
            utilization: None,
            resets_at: None,
            claim_resets_at: None,
            overage_status: Some("allowed".to_string()),
            overage_resets_at: None,
            overage_disabled_reason: None,
            fallback_available: None,
            upgrade_paths: None,
            credits_required: false,
        };
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let turn_cells = cells(&widget).len();
        // Entering overage: no composed notice (isUsingOverage + allowed →
        // null), but the ONE-SHOT transition notice fires.
        widget.apply_turn_event(overage());
        assert_eq!(cells(&widget).len(), turn_cells + 1);
        assert_eq!(
            cell::<RateLimitCell>(&widget, 0).text(),
            "You're now using usage credits"
        );
        assert!(widget.has_shown_overage_notification);
        // Staying in overage: the flag suppresses a repeat.
        widget.apply_turn_event(overage());
        assert_eq!(
            cells(&widget).len(),
            turn_cells + 1,
            "one-shot while in overage"
        );
        // The flag SURVIVES /clear (TS component state) — no repeat after it.
        submit_command(&mut widget, "/clear");
        let _home = acknowledge_session_clear(&mut widget);
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let fresh_turn_cells = cells(&widget).len();
        widget.apply_turn_event(overage());
        assert!(
            widget.has_shown_overage_notification,
            "flag survives /clear"
        );
        assert_eq!(
            cells(&widget).len(),
            fresh_turn_cells,
            "no repeat notice after /clear"
        );
        // Leaving overage resets the flag; re-entering fires again.
        widget.apply_turn_event(TurnEvent::RateLimit {
            status: Some("allowed".to_string()),
            rate_limit_type: None,
            utilization: None,
            resets_at: None,
            claim_resets_at: None,
            overage_status: None,
            overage_resets_at: None,
            overage_disabled_reason: None,
            fallback_available: None,
            upgrade_paths: None,
            credits_required: false,
        });
        assert!(!widget.has_shown_overage_notification);
        widget.apply_turn_event(overage());
        assert_eq!(cells(&widget).len(), fresh_turn_cells + 1);
        assert_eq!(
            cell::<RateLimitCell>(&widget, 0).text(),
            "You're now using usage credits"
        );
    }

    #[test]
    fn rate_limit_reads_the_wired_subscription_slot_at_compose_time() {
        use crate::history_cell::system::RateLimitCell;
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        // A live composition-root slot, filled AFTER wiring (the background
        // fetch landing) — the composer reads it at compose time.
        let slot: lingxi_core::host::subscription::SharedSubscription =
            std::sync::Arc::new(std::sync::RwLock::new(None));
        widget.set_subscription(std::sync::Arc::clone(&slot));
        *slot.write().unwrap() = Some(lingxi_core::host::subscription::SubscriptionSnapshot {
            is_subscriber: true,
            subscription_type: Some("pro".to_string()),
            billing_type: Some("stripe_subscription".to_string()),
            ..Default::default()
        });
        widget.apply_turn_event(rate_limit_rejected());
        let notice = cell::<RateLimitCell>(&widget, 0);
        assert_eq!(notice.text(), "You've hit your session limit");
        assert!(
            notice.upsell().is_some(),
            "subscriber snapshot → subscription-granular error upsell"
        );
    }

    #[test]
    fn terminal_sequences_stage_in_order_and_drain_once() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::TurnStarted);
        let transcript_cells = cells(&widget).len();
        assert!(widget.take_terminal_sequences().is_empty());
        widget.apply_turn_event(TurnEvent::TerminalSequence {
            seq: "\u{1b}]0;title\u{7}".to_string(),
        });
        widget.apply_turn_event(TurnEvent::TerminalSequence {
            seq: "\u{1b}]9;notify\u{7}".to_string(),
        });
        assert_eq!(
            widget.take_terminal_sequences(),
            vec![
                "\u{1b}]0;title\u{7}".to_string(),
                "\u{1b}]9;notify\u{7}".to_string()
            ],
            "FIFO order"
        );
        assert!(
            widget.take_terminal_sequences().is_empty(),
            "drain consumes the stage"
        );
        // Staging never touches the turn's transcript.
        assert_eq!(cells(&widget).len(), transcript_cells);
    }

    #[test]
    fn hook_progress_updates_only_live_bottom_pane_state() {
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::HookProgressStarted {
            id: "hook-1:run-1".into(),
            text: "Formatting\u{2026}".into(),
        });
        assert_eq!(
            widget
                .bottom_pane()
                .running_hooks()
                .get("hook-1:run-1")
                .map(String::as_str),
            Some("Formatting\u{2026}")
        );
        assert!(widget.transcript().is_empty());

        widget.apply_turn_event(TurnEvent::HookProgressFinished {
            id: "hook-1:run-1".into(),
        });
        assert!(widget.bottom_pane().running_hooks().is_empty());
        assert!(widget.transcript().is_empty());
    }

    #[test]
    fn raw_utilization_and_reserved_permission_variant_are_documented_noops() {
        // RawUtilization's only consumer is the configured statusline
        // *command* input — a surface this backend does not have; the
        // reserved PermissionRequest variant is never emitted by the bridge
        // (live prompts arrive via the permission channel). Both fold without
        // any visible or turn-state change.
        let mut widget = widget();
        widget.apply_turn_event(TurnEvent::RawUtilization {
            five_hour_utilization: Some(0.5),
            five_hour_resets_at: Some(1),
            seven_day_utilization: Some(0.2),
            seven_day_resets_at: Some(2),
        });
        widget.apply_turn_event(TurnEvent::PermissionRequest {
            tool: "Bash".to_string(),
            input: serde_json::json!({}),
        });
        assert!(widget.transcript().is_empty());
        assert!(!widget.turn_running());
        assert!(!widget.has_open_permission());
        assert!(widget.take_terminal_sequences().is_empty());
    }
}
