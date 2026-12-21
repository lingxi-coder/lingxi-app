//! User-owned workspace commands. These handlers are registered only on the
//! host slash surface; no model tool can call the relocation primitive.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};

use client::protocol::message::{MessageBlockDto, MessageDto};
use command_api::model::{BuiltinCommandHandler, CommandResult};
use command_api::parser::ParsedSlashCommand;
use command_api::workspace_directory::{self, AddDirValidation};
use harness_runtime::desktop::DesktopRuntime;
use lingxi_core::host::session_context::ConversationMode;
use lingxi_core::host::OrchestratorHandle;
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use lingxi_core::types::{ContentBlock, ConversationMessage, MessageId};

use crate::settings_bridge::SettingsContext;

fn response(value: serde_json::Value) -> Utf16JsonProjection {
    Utf16JsonProjection::from_serde_value(&value).expect("workspace control response is JSON")
}

fn rejected(reason: &str, message: &str) -> Utf16JsonProjection {
    response(serde_json::json!({"status":"rejected","reason":reason,"message":message}))
}

pub(crate) fn busy_response() -> Utf16JsonProjection {
    rejected("busy", "A turn is in progress \u{2014} the working directory can only change while the session is idle. Wait for the turn to finish (or interrupt it), then retry.")
}

pub(crate) struct WorkspaceCommands {
    host: Arc<RuntimeWorkspaceHost>,
    facts: Arc<WorkspaceSessionFacts>,
    cold_resume: std::sync::Mutex<Option<ColdBootResume>>,
}

/// Private, in-memory continuity across the same UUID's directory remount.
/// Never write this carrier to transcript or shared user defaults.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeControls {
    session_id: uuid::Uuid,
    permission_mode: String,
    #[serde(default)]
    plan_active: bool,
    reasoning: lingxi_core::host::ReasoningSelection,
    fast_mode: bool,
    proactivity: orchestrator::NativeProactivityRemountState,
}

/// The source captured before Runtime hydration and SessionStart hooks. It is
/// consumed once, after the connected host can answer deferred tool approvals.
pub(crate) struct ColdBootResume {
    session_id: uuid::Uuid,
    transcript_path: PathBuf,
    mode: ConversationMode,
    preview: Arc<ColdResumePreview>,
}

/// Holds only the boot-validated source and shares its display window between
/// the read-only preview and the authoritative resume.
pub struct ColdResumePreview {
    capture: harness_runtime::desktop::DesktopConfig,
    session_id: uuid::Uuid,
    transcript_path: PathBuf,
    window: OnceLock<ColdDisplayWindow>,
}

#[derive(Clone, Default)]
struct ColdDisplayWindow {
    history: Vec<ConversationMessage>,
    tool_results: HashMap<String, Utf16JsonProjection>,
    timestamps: HashMap<String, i64>,
    captured_ids: HashSet<MessageId>,
    has_earlier: bool,
    overview: Vec<MessageDto>,
}

impl ColdResumePreview {
    fn loaded(&self) -> &session::jsonl::LoadedTranscript {
        self.capture
            .prepared_session_resume()
            .expect("cold source includes its admitted parse")
    }

    fn window(&self) -> &ColdDisplayWindow {
        self.window.get_or_init(|| {
            let source = self
                .capture
                .session_resume_snapshot
                .as_ref()
                .expect("cold source");
            let identity =
                self.capture
                    .session_transcript_authority
                    .as_ref()
                    .and_then(|authority| {
                        use lingxi_core::host::rooted_fs;
                        let pinned = authority.pinned_resume_source(String::new());
                        let file = rooted_fs::open_read_file_pinned(
                            &pinned.root,
                            &pinned.relative,
                            Some(&pinned.root_identity),
                        )
                        .ok()?;
                        if rooted_fs::opened_file_identity(&file).ok()? != pinned.file_identity {
                            return None;
                        }
                        Some(crate::boot::history_page::identity(&file.metadata().ok()?))
                    });
            project_cold_display(
                self.loaded(),
                self.session_id,
                identity
                    .as_deref()
                    .map(|value| (source.content.as_ref(), value)),
            )
        })
    }

    // Older callers request the legacy baseline. Build it only for that RPC.
    fn replay_legacy(&self) -> Result<Option<orchestrator::ReplayedSession>, String> {
        if session::jsonl::find_tip(self.loaded(), &self.session_id.to_string()).is_none() {
            return Ok(None);
        }
        let source = self
            .capture
            .session_resume_snapshot
            .as_ref()
            .expect("cold source");
        let mut replayed = orchestrator::resume::replay_prepared_session(
            self.transcript_path.clone(),
            &source.content,
            self.loaded(),
            self.session_id,
        )
        .map_err(|error| format!("cold resume proof is unavailable: {error}"))?;
        for row in &mut replayed.display_history {
            crate::boot::history_image::reference_captured_images(row);
        }
        Ok(Some(replayed))
    }

    pub(crate) fn messages(&self) -> Vec<MessageDto> {
        let window = self.window();
        let rows = lower_display_rows(&window.history, &window.tool_results, &window.timestamps);
        fit_cold_display(rows, crate::boot::history_page::MAX_PREVIEW_BYTES - 4096).0
    }
}

pub(crate) struct ColdResumeProof {
    pub(crate) messages: Vec<MessageDto>,
    pub(crate) history_before: Option<String>,
    pub(crate) history_overview: Vec<MessageDto>,
    pub(crate) current_usage: Option<lingxi_core::host::CurrentUsageSnapshot>,
}

impl ColdBootResume {
    /// Build the proof after boot has checked the captured source's fixed mode.
    pub(crate) fn from_prepared_config(
        cfg: &harness_runtime::desktop::DesktopConfig,
    ) -> Result<Option<Self>, String> {
        if cfg.defer_session_start {
            return Ok(None);
        }
        let (Some(snapshot), Some(path), Some(id)) = (
            cfg.session_resume_snapshot.as_ref(),
            cfg.session_transcript_path.as_ref(),
            cfg.session_id_override.as_deref(),
        ) else {
            return Ok(None);
        };
        let session_id = uuid::Uuid::parse_str(id).map_err(|error| error.to_string())?;
        if uuid::Uuid::parse_str(&snapshot.source_session_id).ok() != Some(session_id) {
            return Err("cold resume snapshot does not match the active session".into());
        }
        let mode = cfg
            .initial_conversation_mode
            .ok_or("selected transcript requires an expected conversation mode")?;
        let mut capture = harness_runtime::desktop::DesktopConfig::default();
        capture.session_resume_snapshot = Some(snapshot.clone());
        capture.session_transcript_authority = cfg.session_transcript_authority.clone();
        capture.session_resume_loaded = Some(if cfg.prepared_session_resume().is_some() {
            cfg.session_resume_loaded.clone().expect("prepared capture")
        } else {
            harness_runtime::desktop::DesktopSessionResumeLoaded::new(
                snapshot,
                Arc::new(session::jsonl::route_lines(&snapshot.content)),
            )
        });
        Ok(Some(Self {
            session_id,
            transcript_path: path.clone(),
            mode,
            preview: Arc::new(ColdResumePreview {
                capture,
                session_id,
                transcript_path: path.clone(),
                window: OnceLock::new(),
            }),
        }))
    }
}

fn recent_display_history(
    history: &[lingxi_core::types::ConversationMessage],
) -> &[lingxi_core::types::ConversationMessage] {
    let start = history
        .iter()
        .rposition(|message| {
            matches!(message,
                lingxi_core::types::ConversationMessage::System { subtype, .. }
                    if subtype.as_deref() == Some("compact_boundary")
            )
        })
        .unwrap_or(0);
    &history[start..]
}

pub(crate) fn lower_initial_transcript(
    replayed: &orchestrator::ReplayedSession,
) -> Vec<MessageDto> {
    lower_display_rows(
        recent_display_history(&replayed.display_history),
        &replayed.client_state_tool_results,
        &replayed.display_timestamps,
    )
}

fn project_cold_display(
    loaded: &session::jsonl::LoadedTranscript,
    session_id: uuid::Uuid,
    image_source: Option<(&str, &str)>,
) -> ColdDisplayWindow {
    use crate::boot::history_page::{assistant_group, owns_row, update_activity, PAGE_ROWS};

    let is_compact = |row: &session::jsonl::JsonlMessage| {
        row.message_type == "system" && row.extra.string_at("/subtype") == Some("compact_boundary")
    };
    let source = &loaded.messages_in_order;
    // Uncompacted, single-owner transcripts already have the exact display scope.
    // Only mixed-owner or compacted sources need the SDK's lineage walk.
    let chain = source
        .iter()
        .any(|row| !row.is_sidechain && (is_compact(row) || !owns_row(row, session_id)))
        .then(|| session::jsonl::build_conversation_chain(loaded, &session_id.to_string()).0);
    let lineage = chain.as_ref().map(|rows| {
        rows.iter()
            .map(|row| row.uuid.as_str())
            .collect::<HashSet<_>>()
    });
    let boundary = lineage
        .as_ref()
        .and_then(|lineage| {
            source.iter().rposition(|row| {
                !row.is_sidechain && is_compact(row) && lineage.contains(row.uuid.as_str())
            })
        })
        .unwrap_or(0);
    let rows = source[boundary..]
        .iter()
        .filter(|row| {
            !row.is_sidechain
                && (owns_row(row, session_id)
                    || lineage
                        .as_ref()
                        .is_some_and(|ids| ids.contains(row.uuid.as_str())))
        })
        .collect::<Vec<_>>();
    let mut start = rows.len();
    let mut results = HashSet::new();
    let mut summary = false;
    let mut newer_assistant = None;
    for (index, row) in rows.iter().enumerate().rev() {
        let group = assistant_group(row);
        if rows.len() - start >= PAGE_ROWS
            && results.is_empty()
            && !summary
            && (group.is_none() || group != newer_assistant)
        {
            break;
        }
        update_activity(row, &mut results, &mut summary);
        newer_assistant = group;
        start = index;
    }
    let mut visible = rows[start..]
        .iter()
        .map(|row| (*row).clone())
        .collect::<Vec<_>>();
    crate::boot::history_image::project_captured_images(&mut visible, image_source);
    let mut state = orchestrator::resume::state_from_messages(session_id, &visible);
    for row in &mut state.history {
        crate::boot::history_image::reference_captured_images(row);
    }
    let captured_ids = captured_message_ids(source);
    let tool_results = orchestrator::resume::client_state_tool_results_from_messages(&visible);
    let timestamps = display_timestamps(&visible);
    let overview = project_earlier_plans(&rows[..start], session_id);
    ColdDisplayWindow {
        history: state.history,
        tool_results,
        timestamps,
        captured_ids,
        has_earlier: start > 0 || boundary > 0,
        overview,
    }
}

// Session replay groups assistant blocks by the inner message.id. In particular,
// API errors can have an inner UUID different from the persisted envelope UUID.
// Include both across all pages so older rows cannot reappear as live additions.
fn captured_message_ids(rows: &[session::jsonl::JsonlMessage]) -> HashSet<MessageId> {
    let mut ids = HashSet::new();
    for row in rows.iter().filter(|row| !row.is_sidechain) {
        if let Ok(id) = uuid::Uuid::parse_str(&row.uuid) {
            ids.insert(MessageId::from_uuid(id));
        }
        if row.message_type == "assistant" {
            if let Some(id) = row
                .message
                .string_at("/id")
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
            {
                ids.insert(MessageId::from_uuid(id));
            }
        }
    }
    ids
}

fn display_timestamps(rows: &[session::jsonl::JsonlMessage]) -> HashMap<String, i64> {
    rows.iter()
        .filter_map(|row| {
            row.timestamp
                .parse::<jiff::Timestamp>()
                .ok()
                .map(|at| (row.uuid.clone(), at.as_millisecond()))
        })
        .collect()
}

fn project_earlier_plans(
    rows: &[&session::jsonl::JsonlMessage],
    session_id: uuid::Uuid,
) -> Vec<MessageDto> {
    let mut calls = HashSet::new();
    let mut relevant = Vec::new();
    for row in rows {
        let mut keep = false;
        for index in 0..row.message.array_len("/content").unwrap_or_default() {
            let pointer = format!("/content/{index}");
            match row.message.string_at(&format!("{pointer}/type")) {
                Some("tool_use") => {
                    let name = row.message.string_at(&format!("{pointer}/name"));
                    let plan_path = name == Some("Write")
                        && row
                            .message
                            .string_at(&format!("{pointer}/input/file_path"))
                            .is_some_and(is_plan_file);
                    if plan_path || matches!(name, Some("EnterPlanMode" | "ExitPlanMode")) {
                        calls.extend(row.message.string_at(&format!("{pointer}/id")));
                        keep = true;
                    }
                }
                Some("tool_result") => {
                    keep |= row
                        .message
                        .string_at(&format!("{pointer}/tool_use_id"))
                        .is_some_and(|id| calls.contains(id));
                }
                _ => {}
            }
        }
        if keep {
            relevant.push((*row).clone());
        }
    }
    if relevant.is_empty() {
        return Vec::new();
    }
    let history = orchestrator::resume::state_from_messages(session_id, &relevant).history;
    let tool_results = orchestrator::resume::client_state_tool_results_from_messages(&relevant);
    let timestamps = display_timestamps(&relevant);
    lower_cold_plan_overview(&history, &tool_results, &timestamps)
}

fn is_plan_file(path: &str) -> bool {
    let path = format!("/{}", path.replace('\\', "/"));
    path.ends_with(".md") && path.contains("/.lingxi/plans/")
}

/// Count actual escaped JSON bytes, stopping at the budget without collecting a large buffer.
fn json_size(value: &impl serde::Serialize, budget: usize) -> Option<usize> {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self
                .0
                .checked_sub(bytes.len())
                .ok_or(std::io::ErrorKind::FileTooLarge)?;
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut remaining = Count(budget);
    serde_json::to_writer(&mut remaining, value).ok()?;
    Some(budget - remaining.0)
}

/// Keep a suffix of complete tool activities. If the newest activity cannot fit
/// by itself, use its oldest row as a durable boundary for the following page.
fn fit_cold_display(mut rows: Vec<MessageDto>, budget: usize) -> (Vec<MessageDto>, usize) {
    let mut pending = HashSet::new();
    let mut remaining = Some(budget.saturating_sub(2));
    let mut first = rows.len();
    for (index, row) in rows.iter().enumerate().rev() {
        remaining = remaining.and_then(|bytes| {
            json_size(row, bytes.saturating_sub(1)).and_then(|size| bytes.checked_sub(size + 1))
        });
        for block in row.blocks.iter().rev() {
            match block {
                MessageBlockDto::ToolResult { id, .. } => {
                    pending.insert(id.as_str());
                }
                MessageBlockDto::ToolUse { id, .. } => {
                    pending.remove(id.as_str());
                }
                _ => {}
            }
        }
        if pending.is_empty() || index == 0 {
            if remaining.is_some() {
                first = index;
            } else {
                if first == rows.len() {
                    return (
                        vec![crate::boot::history_page::oversized_activity(
                            row.transcript_uuid.clone(),
                            &row.role,
                        )],
                        index,
                    );
                }
                break;
            }
        }
    }
    rows.drain(..first);
    (rows, first)
}

// A selected cold resume also has to fit the bridge frame for older clients.
fn cap_legacy_cold_display(messages: Vec<MessageDto>) -> Vec<MessageDto> {
    const BUDGET: usize = 16 * 1024 * 1024 - 64 * 1024;
    if json_size(&messages, BUDGET).is_some() {
        messages
    } else {
        fit_cold_display(messages, BUDGET).0
    }
}

fn lower_cold_display_page(
    window: &ColdDisplayWindow,
) -> (Vec<MessageDto>, Option<String>, Vec<MessageDto>) {
    use crate::boot::history_page::MAX_PAGE_BYTES;
    let history = recent_display_history(&window.history);
    let rows = lower_display_rows(history, &window.tool_results, &window.timestamps);
    let (messages, skipped) = fit_cold_display(rows, MAX_PAGE_BYTES - 4096);
    let has_earlier = window.has_earlier
        || skipped > 0
        || history.len() < window.history.len()
        || messages.first().is_some_and(|row| {
            row.blocks
                .iter()
                .any(|block| matches!(block, MessageBlockDto::CompactBoundary { .. }))
        });
    let before = has_earlier
        .then(|| messages.first()?.transcript_uuid.clone())
        .flatten();
    let earlier = before
        .as_deref()
        .and_then(|id| uuid::Uuid::parse_str(id).ok())
        .and_then(|id| history.iter().position(|row| row.id().as_uuid() == id));
    let mut overview = window.overview.clone();
    if let Some(end) = earlier {
        overview.extend(lower_cold_plan_overview(
            &history[..end],
            &window.tool_results,
            &window.timestamps,
        ));
    }
    let mut bytes = MAX_PAGE_BYTES - 4096;
    let mut overview = overview
        .into_iter()
        .rev()
        .filter(|row| {
            let Some(size) = json_size(row, bytes.saturating_sub(1)) else {
                return false;
            };
            bytes = bytes.saturating_sub(size + 1);
            true
        })
        .collect::<Vec<_>>();
    overview.reverse();
    (messages, before, overview)
}

fn lower_cold_plan_overview(
    earlier: &[ConversationMessage],
    tool_results: &HashMap<String, Utf16JsonProjection>,
    timestamps: &HashMap<String, i64>,
) -> Vec<MessageDto> {
    let mut calls = HashSet::new();
    let rows: Vec<_> = earlier
        .iter()
        .filter_map(|row| {
            let content = match row {
                ConversationMessage::User { content, .. }
                | ConversationMessage::Assistant { content, .. } => content,
                _ => return None,
            };
            let blocks: Vec<_> = content
                .iter()
                .filter(|block| match block {
                    ContentBlock::ToolUse {
                        id, name, input, ..
                    } => {
                        let plan_write = name == "Write"
                            && input.string_at("/file_path").is_some_and(is_plan_file);
                        if plan_write || matches!(name.as_str(), "EnterPlanMode" | "ExitPlanMode") {
                            calls.insert(id.as_str().to_owned());
                            return true;
                        }
                        false
                    }
                    ContentBlock::ToolResult { tool_use_id, .. } => {
                        calls.contains(tool_use_id.as_str())
                    }
                    _ => false,
                })
                .cloned()
                .collect();
            if blocks.is_empty() {
                return None;
            }
            let mut row = row.clone();
            match &mut row {
                ConversationMessage::User { content, .. }
                | ConversationMessage::Assistant { content, .. } => *content = blocks,
                _ => unreachable!("a plan tool belongs to a conversation row"),
            }
            Some(row)
        })
        .collect();
    let mut messages = lower_display_rows(&rows, tool_results, timestamps);
    for block in messages.iter_mut().flat_map(|row| &mut row.blocks) {
        if let MessageBlockDto::ToolResult {
            tool, result_json, ..
        } = block
        {
            if tool == "Write" {
                *result_json = "".into();
            }
        }
    }
    messages
}

fn lower_display_rows(
    history: &[ConversationMessage],
    tool_results: &HashMap<String, Utf16JsonProjection>,
    timestamps: &HashMap<String, i64>,
) -> Vec<MessageDto> {
    client::adapter::lowering::lower_transcript_with_identities(history, tool_results)
        .into_iter()
        .map(|(id, mut message)| {
            let uuid = id.as_uuid().to_string();
            message.sent_at_ms = timestamps.get(&uuid).copied();
            message.transcript_uuid = Some(uuid);
            crate::boot::history_image::reference_images(&mut message);
            message
        })
        .collect()
}

fn merge_live_display_history(
    display: &mut Vec<ConversationMessage>,
    live: &[ConversationMessage],
    mut captured_ids: HashSet<MessageId>,
) {
    // The live model may retain pre-compact or normalized rows. Keep the
    // captured display and clone only the first live addition for each new ID.
    display.extend(
        live.iter()
            .filter(|row| captured_ids.insert(row.id()))
            .cloned(),
    );
}

fn merge_live_resume_projection(
    replayed: &mut orchestrator::ReplayedSession,
    live: &[ConversationMessage],
    envelopes: &HashMap<MessageId, lingxi_core::host::TaskDeliveryHistoryEnvelope>,
) {
    let mut captured_ids = replayed
        .display_history
        .iter()
        .map(ConversationMessage::id)
        .collect::<HashSet<_>>();
    captured_ids.extend(replayed.messages.iter().filter_map(|row| {
        uuid::Uuid::parse_str(&row.uuid)
            .ok()
            .map(MessageId::from_uuid)
    }));
    merge_live_projection(
        &mut replayed.display_history,
        &mut replayed.client_state_tool_results,
        captured_ids,
        live,
        envelopes,
    );
}

fn merge_live_projection(
    display: &mut Vec<ConversationMessage>,
    tool_results: &mut HashMap<String, Utf16JsonProjection>,
    captured_ids: HashSet<MessageId>,
    live: &[ConversationMessage],
    envelopes: &HashMap<MessageId, lingxi_core::host::TaskDeliveryHistoryEnvelope>,
) {
    let mut tool_names = None;
    for message in live {
        let id = message.id();
        let Some(raw) = envelopes
            .get(&id)
            .and_then(|envelope| envelope.tool_use_result.as_ref())
            .filter(|_| !captured_ids.contains(&id))
        else {
            continue;
        };
        let ConversationMessage::User { content, .. } = message else {
            continue;
        };
        let mut result_ids = content.iter().filter_map(|block| match block {
            ContentBlock::ToolResult { tool_use_id, .. } => Some(tool_use_id.as_str()),
            _ => None,
        });
        let (Some(id), None) = (result_ids.next(), result_ids.next()) else {
            continue;
        };
        // Only a newly recovered structured result needs this index. Most
        // resumes can reuse the structured results already in the replay.
        let tool_names = tool_names.get_or_insert_with(|| {
            display
                .iter()
                .chain(live)
                .filter_map(|message| match message {
                    ConversationMessage::Assistant { content, .. }
                    | ConversationMessage::User { content, .. } => Some(content),
                    _ => None,
                })
                .flatten()
                .filter_map(|block| match block {
                    ContentBlock::ToolUse { id, name, .. } => Some((id.as_str(), name.as_str())),
                    _ => None,
                })
                .collect::<HashMap<_, _>>()
        });
        if tool_names
            .get(id)
            .is_some_and(|name| orchestrator::CLIENT_STATE_TOOLS.contains(name))
        {
            tool_results.insert(id.to_owned(), raw.clone());
        }
    }
    merge_live_display_history(display, live, captured_ids);
}

#[derive(Default)]
pub(crate) struct WorkspaceSessionFacts {
    request_dequeued: AtomicBool,
    resumed: AtomicBool,
}

impl WorkspaceSessionFacts {
    pub(crate) fn record_request_dequeued(&self) {
        self.request_dequeued.store(true, Ordering::SeqCst);
    }
    pub(crate) fn reset(&self, resumed: bool) {
        self.request_dequeued.store(false, Ordering::SeqCst);
        self.resumed.store(resumed, Ordering::SeqCst);
    }
}

impl WorkspaceCommands {
    pub(crate) fn orchestrator(
        &self,
    ) -> Result<Arc<orchestrator::ConversationOrchestrator>, String> {
        Ok(self.host.runtime()?.orchestrator.clone())
    }

    pub(crate) async fn current_writer_lease(
        &self,
        expected: lingxi_core::types::SessionId,
    ) -> Result<lingxi_core::host::live_sessions::SharedSessionWriterLease, String> {
        self.host
            .runtime()?
            .current_session_writer_lease(expected)
            .await
    }

    pub(crate) async fn capture_current_transcript(
        &self,
        expected: lingxi_core::types::SessionId,
    ) -> Result<session::jsonl::writer::CommittedTranscript, String> {
        self.host
            .runtime()?
            .capture_current_session_transcript(expected)
            .await
    }

    pub(crate) fn bind_cold_resume(&self, captured: Option<ColdBootResume>) {
        *self
            .cold_resume
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = captured;
    }

    pub(crate) fn discard_cold_resume(&self) {
        self.cold_resume
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
    }

    pub(crate) async fn prepare_cold_resume_preview(
        &self,
        session_id: uuid::Uuid,
        path: &Path,
        mode: ConversationMode,
    ) -> Result<Arc<ColdResumePreview>, String> {
        let runtime = self.host.runtime()?;
        let active = &runtime.orchestrator;
        if active.current_session_id().await.as_uuid() != session_id
            || active.conversation_mode().await.mode != mode
            || active
                .session_transcript_writer()
                .map(|writer| writer.active_path())
                .as_deref()
                != Some(path)
            || self.facts.request_dequeued.load(Ordering::SeqCst)
        {
            return Err("cold resume preview requires the admitted session owner".into());
        }
        let captured = self
            .cold_resume
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let captured = captured
            .as_ref()
            .filter(|captured| {
                captured.session_id == session_id
                    && captured.transcript_path == path
                    && captured.mode == mode
            })
            .ok_or("cold resume preview is unavailable for this selection")?;
        Ok(captured.preview.clone())
    }

    pub(crate) async fn merge_live_resume_display(
        &self,
        replayed: &mut orchestrator::ReplayedSession,
    ) -> Result<(), String> {
        let runtime = self.host.runtime()?;
        let session = runtime.orchestrator.session();
        let session = session.lock().await;
        merge_live_resume_projection(
            replayed,
            &session.history,
            &session.native_request_history.task_delivery_envelopes,
        );
        Ok(())
    }

    pub(crate) async fn complete_cold_resume(
        &self,
        session_id: uuid::Uuid,
        path: &Path,
        expected_mode: lingxi_core::host::session_context::ConversationMode,
        page_display: bool,
    ) -> Result<Option<ColdResumeProof>, String> {
        // Any selected resume consumes the startup opportunity. A later
        // same-path request must be an ordinary owned resume, not a permanent
        // UUID shortcut. Release the mutex before awaiting tool approvals.
        let captured = self
            .cold_resume
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        let Some(captured) = captured.filter(|captured| {
            captured.session_id == session_id && captured.transcript_path == path
        }) else {
            return Ok(None);
        };
        if captured.mode != expected_mode {
            return Err(
                "session_mode_mismatch: selected session mode differs from the expected mode"
                    .into(),
            );
        }
        let runtime = self.host.runtime()?;
        if runtime.orchestrator.current_session_id().await.as_uuid() != session_id
            || runtime
                .orchestrator
                .session_transcript_writer()
                .map(|writer| writer.active_path())
                .as_deref()
                != Some(captured.transcript_path.as_path())
        {
            return Ok(None);
        }
        enum Display {
            Paged(ColdDisplayWindow),
            Legacy(Option<Box<orchestrator::ReplayedSession>>),
        }
        let source = captured.preview.clone();
        let projection = tokio::task::spawn_blocking(move || {
            if page_display {
                Ok(Display::Paged(source.window().clone()))
            } else {
                source
                    .replay_legacy()
                    .map(|replayed| Display::Legacy(replayed.map(Box::new)))
            }
        });
        let deferred_tools = tokio::task::spawn_blocking(move || {
            orchestrator::resume::deferred_tool_replays_for_session(
                &captured.preview.loaded().messages_in_order,
                session_id,
            )
        })
        .await
        .map_err(|error| error.to_string())?;
        runtime
            .orchestrator
            .complete_cold_resume_deferred_tools(
                lingxi_core::types::SessionId::from_uuid(session_id),
                captured.transcript_path,
                deferred_tools,
            )
            .await
            .map_err(|error| format!("cold resume completion failed: {error}"))?;
        let (messages, history_before, history_overview) =
            match projection.await.map_err(|error| error.to_string())?? {
                Display::Paged(mut window) => {
                    let session = runtime.orchestrator.session();
                    {
                        let session = session.lock().await;
                        merge_live_projection(
                            &mut window.history,
                            &mut window.tool_results,
                            std::mem::take(&mut window.captured_ids),
                            &session.history,
                            &session.native_request_history.task_delivery_envelopes,
                        );
                    }
                    tokio::task::spawn_blocking(move || lower_cold_display_page(&window))
                        .await
                        .map_err(|error| error.to_string())?
                }
                Display::Legacy(Some(mut replayed)) => {
                    self.merge_live_resume_display(&mut replayed).await?;
                    (
                        cap_legacy_cold_display(lower_initial_transcript(&replayed)),
                        None,
                        Vec::new(),
                    )
                }
                Display::Legacy(None) => {
                    let live = runtime.orchestrator.snapshot_history().await;
                    (
                        cap_legacy_cold_display(client::adapter::lowering::lower_transcript(&live)),
                        None,
                        Vec::new(),
                    )
                }
            };
        Ok(Some(ColdResumeProof {
            messages,
            history_before,
            history_overview,
            current_usage: runtime.orchestrator.snapshot_cost().await.current_usage,
        }))
    }

    pub(crate) fn session_facts(&self) -> Arc<WorkspaceSessionFacts> {
        self.facts.clone()
    }
    pub(crate) async fn add_working_directory(
        &self,
        request: Utf16JsonProjection,
    ) -> Result<(Utf16JsonProjection, Utf16JsonProjection), Utf16JsonProjection> {
        let Some(path) = request
            .string_at("/path")
            .filter(|path| !path.trim().is_empty())
        else {
            return Err("Usage: /add-dir <path>".into());
        };
        let handler = WorkspaceCommandHandler {
            action: WorkspaceAction::AddDirectory,
            host: self.host.clone(),
            home: dirs::home_dir(),
        };
        let parsed = command_api::parse_slash_command(&format!("/add-dir {path}").into())
            .expect("a nonempty add-dir command parses");
        match handler.handle(&parsed).await {
            CommandResult::Done { display } => {
                let state = self.state().await.map_err(Utf16JsonProjection::from)?;
                Ok((state, display.unwrap_or_else(|| "".into())))
            }
            CommandResult::Failed { source } => Err(source.message_projection()),
            _ => Err("The directory command did not complete.".into()),
        }
    }
    pub(crate) async fn state(&self) -> Result<Utf16JsonProjection, String> {
        let runtime = self.host.runtime()?;
        let controls = runtime
            .orchestrator
            .conversation_controls()
            .await
            .ok_or("conversation controls unavailable")?;
        let runtime_controls = serde_json::to_string(&RuntimeControls {
            session_id: runtime.orchestrator.current_session_id().await.as_uuid(),
            permission_mode: controls.permission.effective,
            plan_active: controls.plan_active,
            reasoning: controls.requested_reasoning_selection,
            fast_mode: runtime.orchestrator.fast_mode().await,
            proactivity: runtime.orchestrator.native_proactivity_remount_state(),
        })
        .map_err(|error| error.to_string())?;
        let has_conversation =
            runtime
                .orchestrator
                .snapshot_history()
                .await
                .iter()
                .any(|message| {
                    matches!(
                        message,
                        lingxi_core::types::ConversationMessage::User { .. }
                            | lingxi_core::types::ConversationMessage::Assistant { .. }
                    )
                });
        let initial_project_root = self
            .host
            .initial_project_root
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let mut additional = self.host.initial_add_dirs.clone();
        for path in runtime.session_cwd.explicit_trusted_dirs() {
            if !additional.contains(&path) {
                additional.push(path);
            }
        }
        Ok(response(serde_json::json!({
            "cwd":workspace_directory::logical_directory_text(&runtime.session_cwd.cwd()),
            "working_directory":runtime.orchestrator.current_cwd().to_string_lossy(),
            "additional_directories":additional,
            "initial_project_root":initial_project_root,
            "transcript_path":runtime.orchestrator.session_transcript_writer().map(|writer|writer.active_path()),
            "prompt_directories":runtime.registered_prompt_directories().await,
            "has_conversation":has_conversation,
            "runtime_controls":runtime_controls,
        })))
    }

    pub(crate) async fn restore_runtime_controls(
        &self,
        request: Utf16JsonProjection,
    ) -> Result<Utf16JsonProjection, String> {
        let encoded = request
            .string_at("/snapshot")
            .filter(|text| text.len() <= 16_384)
            .ok_or("invalid runtime controls snapshot")?;
        let controls: RuntimeControls =
            serde_json::from_str(encoded).map_err(|_| "invalid runtime controls snapshot")?;
        let runtime = self.host.runtime()?;
        if runtime.orchestrator.current_session_id().await.as_uuid() != controls.session_id {
            return Err("runtime controls belong to another session".into());
        }
        let planning = controls.plan_active || controls.permission_mode == "plan";
        if planning {
            runtime
                .orchestrator
                .set_plan_mode(true)
                .await
                .map_err(|e| e.to_string())?;
        }
        if controls.permission_mode != "plan" {
            runtime
                .orchestrator
                .set_chat_permission_mode(&controls.permission_mode)
                .await
                .map_err(|e| e.to_string())?;
        }
        if !planning {
            runtime
                .orchestrator
                .set_plan_mode(false)
                .await
                .map_err(|e| e.to_string())?;
        }
        runtime
            .orchestrator
            .set_reasoning_selection(controls.reasoning)
            .await
            .map_err(|error| error.to_string())?;
        runtime
            .orchestrator
            .set_fast_mode(controls.fast_mode)
            .await
            .map_err(|error| error.to_string())?;
        runtime
            .orchestrator
            .restore_native_proactivity_remount_state(controls.proactivity);
        lingxi_core::host::live_sessions::set_process_permission_mode(
            &controls.permission_mode,
            controls.permission_mode == "bypassPermissions",
        );
        Ok(response(serde_json::json!({"status":"ok"})))
    }
    pub(crate) async fn set_working_directory(
        &self,
        request: Utf16JsonProjection,
    ) -> Result<Utf16JsonProjection, String> {
        let raw = request
            .string_at("/path")
            .filter(|path| !path.trim().is_empty())
            .ok_or(permission::set_cwd::INVALID_PATH_MESSAGE)?;
        let trust_accepted = request
            .get_property("trust_accepted")
            .and_then(|value| value.as_bool())
            == Some(true);
        let trusted_directory = request.string_at("/trusted_directory");
        if trust_accepted && trusted_directory.is_none() {
            return Err(permission::set_cwd::INVALID_TRUST_ECHO_MESSAGE.into());
        }
        let runtime = self.host.runtime()?;
        let cwd = runtime.session_cwd.cwd();
        let requested =
            workspace_directory::resolve_path(raw.trim(), &cwd, dirs::home_dir().as_deref());
        if permission::is_network_working_directory_against(raw, cwd.to_str())
            || permission::is_network_working_directory_against(
                &requested.to_string_lossy(),
                cwd.to_str(),
            )
        {
            return Ok(rejected("unsafe_path", "The target is a network path or an obfuscated spelling, which cannot be set as the working directory from a remote host. The path is deliberately not echoed back."));
        }
        let canonical = std::fs::canonicalize(&requested).unwrap_or_else(|_| requested.clone());
        let display = canonical.to_string_lossy().into_owned();
        if permission::set_cwd::has_unprintable(&display) {
            return Ok(rejected(
                "unsafe_path",
                permission::set_cwd::UNSAFE_PATH_MESSAGE,
            ));
        }
        if permission::is_network_working_directory_against(&display, cwd.to_str()) {
            return Ok(rejected("unsafe_path", "The target resolved to a network path or an obfuscated spelling, which cannot be set as the working directory from a remote host. The path is deliberately not echoed back."));
        }
        match std::fs::metadata(&requested) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Ok(rejected(
                    "not_a_directory",
                    &format!("{} is not a directory.", requested.display()),
                ))
            }
            Err(_) => {
                return Ok(rejected(
                    "not_found",
                    &format!("Couldn't find a directory at {}.", requested.display()),
                ))
            }
        }
        if same_working_directory(&canonical, &cwd, &runtime.orchestrator.current_cwd()) {
            return Ok(response(
                serde_json::json!({"status":"ok","cwd":display,"changed":false,"transcript_relocated":true}),
            ));
        }
        if let Some(message) = self
            .host
            .cd_permission_rejection(&requested, &canonical, false)?
        {
            return Ok(rejected("blocked_by_rule", &message));
        }
        if !self.host.target_is_trusted(&canonical) {
            if !trust_accepted || trusted_directory != Some(display.as_str()) {
                let mut fields = serde_json::json!({"status":"needs_trust","directory":display});
                if let Some(root) =
                    permission::set_cwd::project_root_of(&canonical).filter(|root| {
                        root != &canonical
                            && !permission::set_cwd::has_unprintable(&root.to_string_lossy())
                    })
                {
                    fields["trust_root"] = root.to_string_lossy().into_owned().into();
                }
                return Ok(response(fields));
            }
            if dirs::home_dir()
                .and_then(|home| std::fs::canonicalize(home).ok())
                .as_deref()
                == Some(canonical.as_path())
            {
                migrations::global_config::set_session_trust_accepted(true);
            } else if let Some(path) = migrations::global_config::global_config_path() {
                migrations::global_config::record_trust_accept(&path, &canonical);
            }
            self.host
                .trusted_workspaces
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(canonical.clone());
        }
        let request_built = self.facts.request_dequeued.load(Ordering::SeqCst);
        let has_assistant = runtime
            .orchestrator
            .snapshot_history()
            .await
            .iter()
            .any(|message| {
                matches!(
                    message,
                    lingxi_core::types::ConversationMessage::Assistant { .. }
                )
            });
        let fresh_session =
            !request_built && !self.facts.resumed.load(Ordering::SeqCst) && !has_assistant;
        runtime
            .change_working_directory(canonical)
            .await
            .map_err(|error| error.to_string())?;
        if fresh_session {
            *self
                .host
                .initial_project_root
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = runtime.session_cwd.cwd();
        }
        persist_move_notice(
            &runtime,
            command_api::cd::MoveMessageOptions {
                source: command_api::cd::MoveSource::User,
                request_built,
                fresh_session,
            },
        )
        .await;
        Ok(response(serde_json::json!({
            "status":"ok", "cwd":workspace_directory::logical_directory_text(&runtime.session_cwd.cwd()),
            "changed":true, "transcript_relocated":true,
        })))
    }
}

#[derive(Clone, Copy)]
enum WorkspaceAction {
    ChangeDirectory,
    AddDirectory,
}

#[async_trait::async_trait]
trait WorkspaceCommandHost: Send + Sync {
    fn cwd(&self) -> Result<PathBuf, String>;
    async fn apply(&self, action: WorkspaceAction, target: PathBuf) -> Result<String, String>;
}

struct WorkspaceCommandHandler {
    action: WorkspaceAction,
    host: Arc<dyn WorkspaceCommandHost>,
    home: Option<PathBuf>,
}

fn failure(message: impl Into<String>) -> CommandResult {
    CommandResult::Failed {
        source: lingxi_core::settings::SettingsError::source_failure(
            "workspace_command",
            message.into().into(),
            Utf16JsonProjection::parse("{}").expect("empty diagnostics object"),
            None,
        ),
    }
}

#[async_trait::async_trait]
impl BuiltinCommandHandler for WorkspaceCommandHandler {
    async fn handle(&self, args: &ParsedSlashCommand) -> CommandResult {
        let Some(input) = args.raw_args.string_at("") else {
            return failure("The directory path is not valid Unicode.");
        };
        let input = input.trim();
        if input.is_empty() {
            return failure(format!("Usage: /{} <path>", self.name()));
        }
        let cwd = match self.host.cwd() {
            Ok(cwd) => cwd,
            Err(error) => return failure(error),
        };
        let validated = match self.action {
            WorkspaceAction::ChangeDirectory => {
                workspace_directory::resolve_existing_directory(input, &cwd, self.home.as_deref())
            }
            WorkspaceAction::AddDirectory => {
                workspace_directory::resolve_and_validate(input, &cwd, self.home.as_deref())
            }
        };
        let AddDirValidation::Success { absolute } = validated else {
            let message = match (&self.action, &validated) {
                (WorkspaceAction::ChangeDirectory, AddDirValidation::PathNotFound { absolute }) => {
                    format!("Couldn't find a directory at {absolute}.")
                }
                (
                    WorkspaceAction::ChangeDirectory,
                    AddDirValidation::NotADirectory { parent, .. },
                ) => format!(
                    "{} is not a directory. Did you mean {parent}?",
                    workspace_directory::resolve_path(input, &cwd, self.home.as_deref()).display()
                ),
                _ => workspace_directory::help_message(&validated),
            };
            return failure(message);
        };
        match self.host.apply(self.action, PathBuf::from(absolute)).await {
            Ok(display) => CommandResult::Done {
                display: Some(display.into()),
            },
            Err(error) => failure(error),
        }
    }

    fn name(&self) -> &str {
        match self.action {
            WorkspaceAction::ChangeDirectory => "cd",
            WorkspaceAction::AddDirectory => "add-dir",
        }
    }

    fn description(&self) -> &str {
        command_api::builtin_support::names::core_description(self.name())
    }

    fn argument_hint(&self) -> Option<&str> {
        Some("<path>")
    }
    fn disable_model_invocation(&self) -> bool {
        true
    }
    fn native_type(&self) -> Option<command_api::model::NativeCommandType> {
        Some(command_api::model::NativeCommandType::LocalJsx)
    }
}

struct RuntimeWorkspaceHost {
    runtime: Weak<DesktopRuntime>,
    settings: SettingsContext,
    lingxi_home: PathBuf,
    trusted_workspaces: std::sync::Mutex<Vec<PathBuf>>,
    initial_add_dirs: Vec<PathBuf>,
    initial_project_root: std::sync::Mutex<PathBuf>,
}

impl RuntimeWorkspaceHost {
    fn runtime(&self) -> Result<Arc<DesktopRuntime>, String> {
        self.runtime
            .upgrade()
            .ok_or_else(|| "The workspace runtime is unavailable.".into())
    }

    fn cd_permission_rejection(
        &self,
        requested: &Path,
        canonical: &Path,
        terminal_affordances: bool,
    ) -> Result<Option<String>, String> {
        let snapshot = self
            .settings
            .snapshot()
            .map_err(|error| error.to_string())?;
        if snapshot.managed_diagnostics.is_some()
            || snapshot.files.iter().any(|file| file.parse_error.is_some())
        {
            return Err(
                "The workspace cannot change while managed settings are unavailable.".into(),
            );
        }
        let mut rules = Vec::new();
        let managed_only = self
            .settings
            .managed
            .get_property("allowManagedPermissionRulesOnly")
            .and_then(|value| value.as_bool())
            == Some(true);
        if !managed_only {
            for (name, scope) in [
                ("user", lingxi_core::types::SettingsScope::User),
                ("project", lingxi_core::types::SettingsScope::Project),
                ("local", lingxi_core::types::SettingsScope::Local),
            ] {
                if let Some(layer) = snapshot.layers.get(name) {
                    rules.extend(
                        permission::permission_rules_from_settings_json(
                            &layer.to_json_string().map_err(|error| error.to_string())?,
                            permission::PermissionRuleSource::Settings(scope),
                        )
                        .map_err(|error| error.to_string())?,
                    );
                }
            }
        }
        rules.extend(
            permission::permission_rules_from_settings_json(
                &self
                    .settings
                    .managed
                    .to_json_string()
                    .map_err(|error| error.to_string())?,
                permission::PermissionRuleSource::Settings(
                    lingxi_core::types::SettingsScope::Managed,
                ),
            )
            .map_err(|error| error.to_string())?,
        );
        let roots = permission::FsRoots {
            cwd: self.settings.paths.project_dir.clone(),
            home: dirs::home_dir(),
            lingxi_home: self.lingxi_home.clone(),
        };
        let check = workspace_directory::check_cd_permission(requested, canonical, &rules, &roots);
        Ok(
            (check != command_api::cd_permissions::CdCheck::Allowed).then(|| {
                let message = command_api::cd_permissions::format_cd_rejection(
                    &canonical.to_string_lossy(),
                    &check,
                    terminal_affordances,
                );
                if permission::set_cwd::has_unprintable(&message) {
                    permission::set_cwd::BLOCKED_BY_UNPRINTABLE_RULE_MESSAGE.into()
                } else {
                    message
                }
            }),
        )
    }

    fn target_is_trusted(&self, target: &Path) -> bool {
        self.trusted_workspaces
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .any(|root| target.starts_with(root))
            || migrations::global_config::global_config_path().is_some_and(|path| {
                migrations::global_config::check_has_trust_dialog_accepted(&path, target)
            })
    }
}

#[async_trait::async_trait]
impl WorkspaceCommandHost for RuntimeWorkspaceHost {
    fn cwd(&self) -> Result<PathBuf, String> {
        Ok(self.runtime()?.session_cwd.cwd())
    }

    async fn apply(&self, action: WorkspaceAction, target: PathBuf) -> Result<String, String> {
        let runtime = self.runtime()?;
        match action {
            WorkspaceAction::ChangeDirectory => {
                let canonical =
                    std::fs::canonicalize(&target).map_err(|error| error.to_string())?;
                if same_working_directory(
                    &canonical,
                    &runtime.session_cwd.cwd(),
                    &runtime.orchestrator.current_cwd(),
                ) {
                    return Ok(format!("Already in {}.", canonical.display()));
                }
                if let Some(message) = self.cd_permission_rejection(&target, &canonical, true)? {
                    return Err(message);
                }
                if !self.target_is_trusted(&canonical) {
                    return Err(
                        "The target workspace must be trusted before changing directory.".into(),
                    );
                }
                let previous = runtime.session_cwd.cwd();
                if let Err(error) = runtime.change_working_directory(canonical.clone()).await {
                    tracing::warn!(%error, "bridge-server: raw /cd relocation failed");
                    return Err(format!("Couldn't move to {} \u{2014} the directory may no longer exist, or the session couldn't be moved. Staying in {}.", canonical.display(), previous.display()));
                }
                persist_move_notice(&runtime, command_api::cd::MoveMessageOptions::default()).await;
                command_api::builtins::cd::emit_command();
                Ok(format!("Moved to {}", runtime.session_cwd.cwd().display()))
            }
            WorkspaceAction::AddDirectory => {
                let cwd = runtime.session_cwd.cwd();
                let target_key = access_path(&target);
                let cwd_key = access_path(&cwd);
                if target_key != cwd_key && target_key.starts_with(&cwd_key) {
                    return include_current_child(&runtime, &target, &cwd).await;
                }
                if let Some(message) =
                    already_accessible_message(&target, &cwd, &runtime.session_cwd.trusted_dirs())
                {
                    return Ok(message);
                }
                // Complete fallible catalog loading before committing the new
                // grant, so a malformed extension can be repaired and retried.
                runtime.register_prompt_directory(target.clone()).await?;
                let added = runtime.session_cwd.add_trusted_dir(target.clone());
                let path = target.to_string_lossy().into_owned();
                if added {
                    runtime.mcp_registry.add_root(target.clone());
                    runtime.mcp_registry.notify_roots_list_changed_all().await;
                    runtime
                        .orchestrator
                        .fire_directory_added(&path, "slash_command")
                        .await;
                }
                if added {
                    if let Some(writer) = runtime.orchestrator.session_transcript_writer() {
                        if let Some(source) = writer.active_path().parent() {
                            if let Err(error) = session::jsonl::record_session_alias(
                                &self.lingxi_home,
                                source,
                                &target,
                            )
                            .await
                            {
                                tracing::warn!(%error, "bridge-server: session alias could not be recorded");
                            }
                        }
                    }
                }
                Ok(if added {
                    format!("Added {path} as a working directory for this session")
                } else {
                    format!("{path} is already added as a working directory.")
                })
            }
        }
    }
}

async fn persist_move_notice(
    runtime: &DesktopRuntime,
    options: command_api::cd::MoveMessageOptions,
) {
    let message = command_api::cd::model_result_message(
        &runtime.session_cwd.cwd().to_string_lossy(),
        options,
    );
    if !message.is_empty() {
        if let Err(error) = lingxi_core::host::OrchestratorHandle::append_meta_user_message(
            runtime.orchestrator.as_ref(),
            &message.into(),
        )
        .await
        {
            tracing::warn!(%error, "bridge-server: directory move notice could not be retained");
        }
    }
}

fn same_working_directory(target: &Path, logical: &Path, working: &Path) -> bool {
    let target = workspace_directory::logical_directory_text(target);
    target == workspace_directory::logical_directory_text(logical)
        && target == workspace_directory::logical_directory_text(working)
}

fn already_accessible_message(target: &Path, cwd: &Path, additional: &[PathBuf]) -> Option<String> {
    let target_key = access_path(target);
    let cwd_key = access_path(cwd);
    if target_key == cwd_key {
        return Some(format!(
            "{} is already the current working directory.",
            target.display()
        ));
    }
    if target_key.starts_with(&cwd_key) {
        return Some(format!(
            "{} is already accessible within the current working directory {}.",
            target.display(),
            cwd.display()
        ));
    }
    for root in additional {
        let root_key = access_path(root);
        if target_key == root_key {
            return Some(format!(
                "{} is already added as a working directory.",
                target.display()
            ));
        }
        if target_key.starts_with(root_key) {
            return Some(format!(
                "{} is already accessible within the additional working directory {}.",
                target.display(),
                root.display()
            ));
        }
    }
    None
}

fn access_path(path: &Path) -> PathBuf {
    let text = workspace_directory::logical_directory_text(path);
    // Native Zu intentionally treats exact /private/var differently from tmp.
    if let Some(tail) = text.strip_prefix("/private/var/") {
        return Path::new("/var").join(tail);
    }
    let path = PathBuf::from(text);
    if let Ok(tail) = path.strip_prefix("/private/tmp") {
        return Path::new("/tmp").join(tail);
    }
    path
}

async fn include_current_child(
    runtime: &DesktopRuntime,
    target: &Path,
    cwd: &Path,
) -> Result<String, String> {
    let prefix = format!(
        "{} is inside the current working directory {}",
        target.display(),
        cwd.display()
    );
    let capabilities = runtime.prompt_directory_capabilities();
    let label = match (capabilities.skills, capabilities.agents) {
        (true, true) => "skills, commands, and agents",
        (true, false) => "skills and commands",
        _ => "agents",
    };
    let disabled = || {
        format!("{prefix}; skills, commands, and agents from additional directories are disabled in this session, so nothing was loaded.")
    };
    if !runtime.prompt_directories_enabled() {
        return Ok(disabled());
    }
    let unresolved = || {
        format!("{} couldn't be resolved to a real location, so its skills, commands, and agents weren't loaded. Check that it is a directory inside the working directory and try again.", target.display())
    };
    let (Ok(canonical_cwd), Ok(canonical)) =
        (std::fs::canonicalize(cwd), std::fs::canonicalize(target))
    else {
        return Ok(unresolved());
    };
    if !canonical.starts_with(canonical_cwd) {
        return Ok(format!("{} leads outside the working directory through a link (it resolves to {}), so its skills, commands, and agents weren't loaded. Run /add-dir {} to grant access to it.", target.display(), canonical.display(), canonical.display()));
    }
    use harness_runtime::desktop::PromptDirectoryRegistration;
    match runtime.register_prompt_directory(canonical).await? {
        PromptDirectoryRegistration::Registered => {
            Ok(format!("{prefix}; loading its {label} for this session."))
        }
        PromptDirectoryRegistration::AlreadyRegistered => Ok(format!(
            "{prefix}; its {label} are already included for this session."
        )),
        PromptDirectoryRegistration::Disabled => Ok(disabled()),
    }
}

pub(crate) async fn register(
    runtime: &Arc<DesktopRuntime>,
    settings: &SettingsContext,
    lingxi_home: PathBuf,
    initial_workspace_trusted: bool,
    initial_add_dirs: Vec<PathBuf>,
    resumed: bool,
) -> Arc<WorkspaceCommands> {
    // The registry is owned by the runtime. Its handlers hold Weak so it can
    // shut down and release transcript writers when BoundServer is dropped.
    let host = Arc::new(RuntimeWorkspaceHost {
        runtime: Arc::downgrade(runtime),
        settings: SettingsContext {
            plugin_archive_session: settings.plugin_archive_session.clone(),
            fusion_layers: settings.fusion_layers.clone(),
            paths: crate::settings_bridge::SettingsPaths {
                lingxi_home: settings.paths.lingxi_home.clone(),
                project_dir: settings.paths.project_dir.clone(),
            },
            active: settings.active.clone(),
            managed: settings.managed.clone(),
            managed_diagnostics: settings.managed_diagnostics.clone(),
        },
        lingxi_home,
        trusted_workspaces: std::sync::Mutex::new(if initial_workspace_trusted {
            vec![runtime.session_cwd.cwd()]
        } else {
            Vec::new()
        }),
        initial_add_dirs,
        initial_project_root: std::sync::Mutex::new(runtime.initial_project_root()),
    });
    let mut registry = runtime.shared_command_registry.write().await;
    for action in [
        WorkspaceAction::ChangeDirectory,
        WorkspaceAction::AddDirectory,
    ] {
        registry.register_builtin_handler(Arc::new(WorkspaceCommandHandler {
            action,
            host: host.clone(),
            home: dirs::home_dir(),
        }));
    }
    drop(registry);
    let facts = Arc::new(WorkspaceSessionFacts::default());
    facts.reset(resumed);
    Arc::new(WorkspaceCommands {
        host,
        facts,
        cold_resume: std::sync::Mutex::new(None),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use lingxi_core::host::{SlashCommandDispatcher, SlashDispatchResult};
    use std::sync::Mutex;

    struct Host {
        cwd: PathBuf,
        paths: Mutex<Vec<PathBuf>>,
        reject: bool,
    }

    #[async_trait::async_trait]
    impl WorkspaceCommandHost for Host {
        fn cwd(&self) -> Result<PathBuf, String> {
            Ok(self.cwd.clone())
        }
        async fn apply(&self, action: WorkspaceAction, target: PathBuf) -> Result<String, String> {
            self.paths.lock().unwrap().push(target.clone());
            if self.reject {
                return Err("the move could not be persisted".into());
            }
            Ok(match action {
                WorkspaceAction::ChangeDirectory => {
                    command_api::cd::result_message(&target.to_string_lossy())
                }
                WorkspaceAction::AddDirectory => format!(
                    "Added {} as a working directory for this session",
                    target.display()
                ),
            })
        }
    }

    async fn dispatcher(host: Arc<Host>) -> command_api::RegistrySlashDispatcher {
        let registry = Arc::new(tokio::sync::RwLock::new(command_api::CommandRegistry::new()));
        {
            let mut commands = registry.write().await;
            for action in [
                WorkspaceAction::ChangeDirectory,
                WorkspaceAction::AddDirectory,
            ] {
                commands.register_builtin_handler(Arc::new(WorkspaceCommandHandler {
                    action,
                    host: host.clone(),
                    home: None,
                }));
            }
        }
        let registry_read = registry.read().await;
        assert!(
            registry_read
                .resolve(&"cd".into())
                .unwrap()
                .disable_model_invocation
        );
        assert!(
            registry_read
                .resolve(&"add-dir".into())
                .unwrap()
                .disable_model_invocation
        );
        drop(registry_read);
        command_api::RegistrySlashDispatcher::new(registry)
    }

    #[tokio::test]
    async fn real_workspace_handlers_keep_spaces_unicode_and_live_cwd() {
        let root = tempfile::tempdir().unwrap();
        let child = root.path().join("目录 with spaces");
        std::fs::create_dir(&child).unwrap();
        let host = Arc::new(Host {
            cwd: root.path().into(),
            paths: Mutex::new(Vec::new()),
            reject: false,
        });
        let dispatcher = dispatcher(host.clone()).await;
        for raw in ["/cd 目录 with spaces", "/add-dir 目录 with spaces"] {
            let result = dispatcher
                .dispatch(raw.into(), tokio_util::sync::CancellationToken::new())
                .await;
            assert!(
                matches!(result, SlashDispatchResult::Handled { .. }),
                "{result:?}"
            );
        }
        assert_eq!(*host.paths.lock().unwrap(), vec![child.clone(), child]);
    }

    #[tokio::test]
    async fn workspace_validation_and_move_errors_are_terminal_failures() {
        let root = tempfile::tempdir().unwrap();
        let host = Arc::new(Host {
            cwd: root.path().into(),
            paths: Mutex::new(Vec::new()),
            reject: true,
        });
        let dispatcher = dispatcher(host.clone()).await;
        for raw in [
            "/cd",
            "/add-dir absent",
            "/add-dir //fileserver/share",
            "/cd .",
        ] {
            let result = dispatcher
                .dispatch(raw.into(), tokio_util::sync::CancellationToken::new())
                .await;
            assert!(
                matches!(result, SlashDispatchResult::Failed { .. }),
                "{raw}: {result:?}"
            );
        }
        assert_eq!(
            host.paths.lock().unwrap().len(),
            1,
            "validation failures never call the runtime"
        );
    }

    #[test]
    fn native_initial_busy_shape_precedes_control_validation() {
        let busy = busy_response();
        assert_eq!(busy.string_at("/status"), Some("rejected"));
        assert_eq!(busy.string_at("/reason"), Some("busy"));
        assert_eq!(busy.string_at("/message"), Some("A turn is in progress \u{2014} the working directory can only change while the session is idle. Wait for the turn to finish (or interrupt it), then retry."));
    }

    #[test]
    fn initial_transcript_starts_at_latest_compact_and_preserves_source_rows() {
        use lingxi_core::types::{CompactBoundaryMetadata, ConversationMessage, MessageId};
        let mut history = vec![ConversationMessage::user(
            MessageId::new(),
            "old history".into(),
        )];
        assert_eq!(recent_display_history(&history).len(), 1);
        for text in ["first", "latest"] {
            history.push(ConversationMessage::compact_boundary(
                MessageId::new(),
                text.into(),
                CompactBoundaryMetadata::default(),
            ));
            history.push(ConversationMessage::user(MessageId::new(), text.into()));
        }
        let recent = recent_display_history(&history);
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].id(), history[3].id());
        assert_eq!(recent[1].text_content(), "latest");
        assert_eq!(history.len(), 5);
    }

    #[test]
    fn cold_display_sends_the_same_tail_for_100_and_600_rows() {
        let session_id = uuid::Uuid::new_v4();
        let ids = (0..600).map(|_| uuid::Uuid::new_v4()).collect::<Vec<_>>();
        let prepare = |offset: usize| {
            let mut source = format!(
                "{}\n",
                serde_json::json!({
                    "type":"fixed-session-mode","sessionId":session_id,"sessionMode":"code","instructionEpoch":0,
                })
            );
            for (index, id) in ids.iter().enumerate().skip(offset) {
                source.push_str(&format!("{}\n", serde_json::json!({
                    "type":"user","uuid":id,"sessionId":session_id,
                    "parentUuid": if index > offset { Some(ids[index - 1]) } else { None },
                    "timestamp":"2026-11-12T00:00:00Z","message":{"role":"user","content":format!("row {index}")},
                })));
            }
            let loaded = session::jsonl::route_lines(&source);
            project_cold_display(&loaded, session_id, None)
        };
        let short = prepare(500);
        let long = prepare(0);
        let (short_page, short_before, _) = lower_cold_display_page(&short);
        let (long_page, long_before, _) = lower_cold_display_page(&long);
        assert_eq!(long_page.len(), 60);
        assert_eq!(short_page, long_page);
        assert_eq!(short_before, long_before);
        assert_eq!(long_before.as_deref(), Some(ids[540].to_string().as_str()));
        assert_eq!(short.history.len(), 60);
        assert_eq!(long.history.len(), 60);
    }

    #[test]
    fn cold_display_never_sends_an_oversized_tool_group() {
        let id = uuid::Uuid::new_v4();
        let first = uuid::Uuid::new_v4();
        let call = uuid::Uuid::new_v4();
        let result = uuid::Uuid::new_v4();
        let source = [
            serde_json::json!({"type":"user","sessionId":id,"uuid":first,"message":{"role":"user","content":"earlier"}}),
            serde_json::json!({"type":"assistant","sessionId":id,"uuid":call,"parentUuid":first,"message":{"role":"assistant","content":[
                {"type":"tool_use","id":"paired","name":"Bash","input":{"command":"x".repeat(9 * 1024 * 1024)}}
            ]}}),
            serde_json::json!({"type":"user","sessionId":id,"uuid":result,"parentUuid":call,"message":{"role":"user","content":[
                {"type":"tool_result","tool_use_id":"paired","content":"y".repeat(9 * 1024 * 1024)}
            ]}}),
        ].iter().map(|row| format!("{row}\n")).collect::<String>();
        let loaded = session::jsonl::route_lines(&source);
        let window = project_cold_display(&loaded, id, None);
        let (messages, before, overview) = lower_cold_display_page(&window);
        assert_eq!(before, Some(call.to_string()));
        assert_eq!(messages.len(), 1);
        let json = serde_json::to_string(&messages).unwrap();
        assert!(json.contains("exceeds the display size limit"));
        assert!(json.len() < 1024);
        assert!(overview.is_empty());
    }

    #[test]
    fn cold_image_references_keep_the_physical_row_offset() {
        let id = uuid::Uuid::new_v4();
        let message = uuid::Uuid::new_v4();
        let prefix = "{}\n";
        let row = serde_json::json!({
            "type":"user","sessionId":id,"uuid":message,"isSidechain":false,
            "message":{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"QUJD"}}]}
        });
        let source = format!("{prefix}{row}\n");
        let loaded = session::jsonl::route_lines(&source);
        let window = project_cold_display(&loaded, id, Some((&source, "abc")));
        let (messages, _, _) = lower_cold_display_page(&window);
        assert_eq!(
            messages[0].images[0].url,
            format!("lingxi-history-image:{message}:0:png:3:YWJj")
        );
        assert!(!serde_json::to_string(&messages).unwrap().contains("QUJD"));
    }

    #[test]
    fn initial_transcript_lowering_keeps_uuid_clock_and_model_context() {
        let root = tempfile::tempdir().unwrap();
        let session_id = uuid::Uuid::new_v4();
        let ids = (0..5).map(|_| uuid::Uuid::new_v4()).collect::<Vec<_>>();
        let mut rows = vec![
            serde_json::json!({"type":"fixed-session-mode","sessionId":session_id,"sessionMode":"code","instructionEpoch":0}),
        ];
        for (index, id) in ids.iter().enumerate() {
            let mut row = serde_json::json!({"uuid":id,"sessionId":session_id,"timestamp":"2026-11-12T00:00:00Z","parentUuid":if index == 2 || index == 4 { Some(ids[index - 1]) } else { None }});
            let body = if index == 1 || index == 3 {
                serde_json::json!({"type":"system","subtype":"compact_boundary","content":"compact","compactMetadata":{}})
            } else {
                serde_json::json!({"type":"user","message":{"role":"user","content":format!("message {index}")}})
            };
            row.as_object_mut()
                .unwrap()
                .extend(body.as_object().unwrap().clone());
            rows.push(row);
        }
        let source = rows
            .iter()
            .map(|row| format!("{row}\n"))
            .collect::<String>();
        let loaded = session::jsonl::route_lines(&source);
        let replayed = orchestrator::resume::replay_captured_session(
            root.path().join(format!("{session_id}.jsonl")),
            source,
            loaded,
            session_id,
        )
        .unwrap();
        let model_ids = replayed
            .state
            .history
            .iter()
            .map(|message| message.id())
            .collect::<Vec<_>>();
        let messages = lower_initial_transcript(&replayed);
        assert_eq!(messages.len(), 2);
        assert_eq!(
            messages[0].transcript_uuid.as_deref(),
            Some(ids[3].to_string().as_str())
        );
        assert_eq!(
            messages[1].transcript_uuid.as_deref(),
            Some(ids[4].to_string().as_str())
        );
        assert!(messages
            .iter()
            .all(|message| message.sent_at_ms == Some(1794441600000)));
        assert_eq!(
            model_ids,
            replayed
                .state
                .history
                .iter()
                .map(|message| message.id())
                .collect::<Vec<_>>()
        );
        // A preserved model-context row must not return to the display tail
        // when live SessionStart/deferred messages are merged after hydration.
        let mut replayed = replayed;
        replayed
            .messages
            .push(serde_json::from_value(rows[1].clone()).unwrap());
        let added = lingxi_core::types::ConversationMessage::user(
            lingxi_core::types::MessageId::new(),
            "live startup prompt".into(),
        );
        let retained = lingxi_core::types::ConversationMessage::user(
            lingxi_core::types::MessageId::from_uuid(ids[0]),
            "retained pre-compact model row".into(),
        );
        merge_live_resume_projection(
            &mut replayed,
            &[retained, added.clone()],
            &Default::default(),
        );
        let displayed = lower_initial_transcript(&replayed);
        assert_eq!(displayed.len(), 3);
        assert_eq!(
            displayed[2].transcript_uuid,
            Some(added.id().as_uuid().to_string())
        );
    }

    #[test]
    fn cold_resume_does_not_append_an_old_api_error_after_a_later_prompt() {
        let session_id = uuid::Uuid::new_v4();
        let outer = uuid::Uuid::new_v4();
        let inner = uuid::Uuid::new_v4();
        let next = uuid::Uuid::new_v4();
        let source = format!(
            "{}\n{}\n",
            serde_json::json!({
                "type":"assistant","uuid":outer,"sessionId":session_id,"parentUuid":null,
                "timestamp":"2026-12-19T00:00:00Z","isApiErrorMessage":true,"error":"unknown",
                "message":{"role":"assistant","id":inner,"model":"<synthetic>",
                    "content":[{"type":"text","text":"Request timed out"}],"stop_reason":"stop_sequence"}
            }),
            serde_json::json!({
                "type":"user","uuid":next,"sessionId":session_id,"parentUuid":outer,
                "timestamp":"2026-12-19T00:00:01Z","message":{"role":"user","content":"next prompt"}
            })
        );
        let loaded = session::jsonl::route_lines(&source);
        let window = project_cold_display(&loaded, session_id, None);
        assert!(window.captured_ids.contains(&MessageId::from_uuid(outer)));
        let mut live = window.history.clone();
        assert_eq!(live[0].id().as_uuid(), inner);
        live.push(ConversationMessage::user(
            MessageId::new(),
            "new input".into(),
        ));
        let mut display = window.history;
        merge_live_display_history(&mut display, &live, window.captured_ids);
        assert_eq!(display, live);
    }

    #[test]
    fn cold_completion_preserves_full_display_rows_and_appends_live_ids_once() {
        use lingxi_core::types::{ConversationMessage, MessageId};
        let historical_id = MessageId::new();
        let shared_id = MessageId::new();
        let added_id = MessageId::new();
        let mut display = vec![
            ConversationMessage::user(historical_id, "pre-compact history".into()),
            ConversationMessage::user(shared_id, "complete display content".into()),
        ];
        merge_live_display_history(
            &mut display,
            &[
                ConversationMessage::user(shared_id, "normalized model content".into()),
                ConversationMessage::user(added_id, "SessionStart or deferred result".into()),
                ConversationMessage::user(added_id, "duplicate live projection".into()),
            ],
            HashSet::from([historical_id, shared_id]),
        );
        assert_eq!(
            display
                .iter()
                .map(ConversationMessage::text_content)
                .collect::<Vec<_>>(),
            [
                "pre-compact history",
                "complete display content",
                "SessionStart or deferred result",
            ]
        );
    }

    #[test]
    fn native_add_dir_already_accessible_bytes_and_private_alias_boundaries() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../tests/fixtures/workspace_add_dir_2_1_307.json"
        ))
        .unwrap();
        for name in [
            "current_directory_short_circuits_alias",
            "project_settings_exact_grant_short_circuits_alias",
            "additional_directory_child_short_circuits_alias",
            "read_fence_retains_user_settings_grant",
        ] {
            let case = fixture["add_dir_cases"]
                .as_array()
                .unwrap()
                .iter()
                .find(|case| case["name"] == name)
                .unwrap();
            let input = &case["input"];
            let additional = input["additional_directories"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|entry| PathBuf::from(entry["path"].as_str().unwrap()))
                .collect::<Vec<_>>();
            let message = already_accessible_message(
                Path::new(input["path"].as_str().unwrap()),
                Path::new(input["current_dir"].as_str().unwrap()),
                &additional,
            )
            .unwrap();
            assert_eq!(
                message,
                case["expected"]["result"]["value"].as_str().unwrap(),
                "{name}"
            );
        }
        assert_eq!(access_path(Path::new("/private/tmp")), Path::new("/tmp"));
        assert_eq!(
            access_path(Path::new("/private/tmpfile")),
            Path::new("/private/tmpfile")
        );
        assert_eq!(
            access_path(Path::new("/private/var")),
            Path::new("/private/var")
        );
        assert_eq!(
            access_path(Path::new("/private/var/child")),
            Path::new("/var/child")
        );
        assert!(already_accessible_message(
            Path::new("/workspace/AA"),
            Path::new("/workspace/A"),
            &[]
        )
        .is_none());
        assert!(already_accessible_message(
            Path::new("/workspace/a"),
            Path::new("/workspace/A"),
            &[]
        )
        .is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_control_realigns_actual_bash_cwd_when_logical_cwd_already_matches() {
        let _serial = crate::driver::LOOP_KA_TEST_SERIAL
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let root = tempfile::tempdir().unwrap();
        let launch = root.path().join("launch A");
        let shell = launch.join("shell B");
        std::fs::create_dir(&launch).unwrap();
        std::fs::create_dir(&shell).unwrap();
        let launch = launch.canonicalize().unwrap();
        let shell = shell.canonicalize().unwrap();
        let config_home = root.path().join("isolated-config");
        let mut cfg = harness_runtime::desktop::DesktopConfig::default();
        cfg.cwd = launch.clone();
        cfg.lingxi_home = config_home.clone();
        cfg.initial_project_root = Some(launch.clone());
        cfg.add_dir = vec![shell.clone()];
        cfg.use_noop_permission_gate = false;
        cfg.isolated_credential_storage = true;
        cfg.host_workspace_trusted = Some(true);
        cfg.default_model_explicit = true;
        cfg.enable_automation_scheduler = false;
        cfg.connect_mcp_in_background = false;
        cfg.memory_provider = None;
        cfg.mcp_paths = Vec::new();
        cfg.setting_source_scope = (false, false);
        let permissions = serde_json::json!({"permissions":{"allow":["Bash"]}});
        cfg.flag_settings = Some(serde_json::from_value(permissions.clone()).unwrap());
        cfg.flag_settings_source = Some(permissions.to_string());
        let bound = Box::pin(crate::boot::assemble(cfg)).await.unwrap();
        let runtime = bound.runtime_for_test();
        let empty = Utf16JsonProjection::parse("{}").unwrap();
        let settings = SettingsContext {
            plugin_archive_session: runtime.plugin_archive_session.clone(),
            fusion_layers: None,
            paths: crate::settings_bridge::SettingsPaths {
                lingxi_home: config_home.clone(),
                project_dir: launch.clone(),
            },
            active: Arc::new(std::sync::RwLock::new(empty.clone())),
            managed: empty,
            managed_diagnostics: None,
        };
        let commands = register(
            runtime,
            &settings,
            config_home.clone(),
            true,
            vec![shell.clone()],
            false,
        )
        .await;

        // Remount continuity restores live controls without persisting global
        // defaults or replaying proactivity initialize/level transitions.
        let before_controls = commands.state().await.unwrap();
        let carrier = before_controls
            .string_at("/runtime_controls")
            .unwrap()
            .to_owned();
        let defaults = config_home.join("settings.json");
        let defaults_before = std::fs::read(&defaults).ok();
        runtime
            .orchestrator
            .set_permission_mode("plan")
            .await
            .unwrap();
        runtime
            .orchestrator
            .set_reasoning_selection(lingxi_core::host::ReasoningSelection::Disabled)
            .await
            .unwrap();
        runtime
            .orchestrator
            .apply_native_proactivity_initialize(Some(false), false);
        let restore = |snapshot: &str| response(serde_json::json!({"snapshot": snapshot}));
        let mut wrong: RuntimeControls = serde_json::from_str(&carrier).unwrap();
        wrong.session_id = uuid::Uuid::new_v4();
        assert!(commands
            .restore_runtime_controls(restore(&serde_json::to_string(&wrong).unwrap()))
            .await
            .unwrap_err()
            .contains("another session"));
        assert_eq!(
            runtime.orchestrator.permission_mode().as_deref(),
            Some("plan")
        );
        commands
            .restore_runtime_controls(restore(&carrier))
            .await
            .unwrap();
        assert_eq!(
            commands
                .state()
                .await
                .unwrap()
                .string_at("/runtime_controls"),
            Some(carrier.as_str())
        );
        assert_eq!(std::fs::read(&defaults).ok(), defaults_before);

        let quote = format!("'{}'", shell.to_string_lossy().replace('\'', "'\\''"));
        // Use the registered Bash tool, whose persistent cwd is shared with
        // the orchestrator. The typed `!` runner has a separate per-call cell.
        let output = Box::pin(runtime.orchestrator.call_tool_from_host(
            lingxi_core::types::ToolUseId::new(),
            "Bash".into(),
            response(serde_json::json!({"command":format!("cd {quote}")})),
            None,
        ))
        .await
        .unwrap()
        .expect("the actual Bash tool is registered");
        let lingxi_core::types::ContentBlock::ToolResult {
            is_error, content, ..
        } = output
        else {
            panic!("Bash must return a tool result")
        };
        assert_ne!(is_error, Some(true), "{content:?}");
        assert_eq!(runtime.session_cwd.cwd(), launch);
        assert_eq!(runtime.orchestrator.current_cwd(), shell);
        let before = commands.state().await.unwrap();
        assert_eq!(before.string_at("/cwd"), launch.to_str());
        assert_eq!(before.string_at("/working_directory"), shell.to_str());
        assert_eq!(before.string_at("/initial_project_root"), launch.to_str());

        // Native dt resolves relative input against the logical session cwd A.
        let request = Utf16JsonProjection::parse(r#"{"path":"."}"#).unwrap();
        let moved = commands
            .set_working_directory(request.clone())
            .await
            .unwrap();
        assert_eq!(moved.string_at("/status"), Some("ok"));
        assert_eq!(moved.at_pointer("/changed").unwrap().as_bool(), Some(true));
        assert_eq!(runtime.session_cwd.cwd(), launch);
        assert_eq!(runtime.orchestrator.current_cwd(), launch);
        let same = commands.set_working_directory(request).await.unwrap();
        assert_eq!(same.at_pointer("/changed").unwrap().as_bool(), Some(false));
        let raw = runtime
            .dispatcher
            .dispatch("/cd .".into(), tokio_util::sync::CancellationToken::new())
            .await;
        let SlashDispatchResult::Handled { display } = raw else {
            panic!("expected a completed raw /cd result")
        };
        assert_eq!(
            display.string_at(""),
            Some(format!("Already in {}.", launch.display()).as_str())
        );
        let fresh_target = launch.join("fresh draft");
        let resumed_target = launch.join("resumed session");
        let used_target = launch.join("dequeued request");
        for path in [&fresh_target, &resumed_target, &used_target] {
            std::fs::create_dir(path).unwrap();
        }
        let move_to = |path: &Path| response(serde_json::json!({"path":path}));
        commands.session_facts().reset(false);
        commands
            .set_working_directory(move_to(&fresh_target))
            .await
            .unwrap();
        assert_eq!(
            commands
                .state()
                .await
                .unwrap()
                .string_at("/initial_project_root"),
            fresh_target.to_str()
        );

        // A resumed user-only transcript is used even before its next dequeue.
        commands.session_facts().reset(true);
        commands
            .set_working_directory(move_to(&resumed_target))
            .await
            .unwrap();
        assert_eq!(
            commands
                .state()
                .await
                .unwrap()
                .string_at("/initial_project_root"),
            fresh_target.to_str()
        );
        commands.session_facts().reset(false);
        commands.session_facts().record_request_dequeued();
        commands
            .set_working_directory(move_to(&used_target))
            .await
            .unwrap();
        assert_eq!(
            commands
                .state()
                .await
                .unwrap()
                .string_at("/initial_project_root"),
            fresh_target.to_str()
        );
        crate::boot::close_unserved_for_test(&bound).await;
        let report = bound.session_lifecycle().shutdown_and_drain().await;
        assert!(report.complete, "{:?}", report.errors);
    }
}
