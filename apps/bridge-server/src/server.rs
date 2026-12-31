//! Connection-scoped server loop for the bridge-server WebSocket transport.
//!
//! A [`BridgeConnection`] is the [`bridge::FramePump`] the generalized
//! [`bridge::McpEndpoint`] (F2-03) drives for one client connection. It is the
//! seam between the proven transport (auth + upgrade + framing, owned by the
//! endpoint) and the engine routing (owned here): it routes inbound
//! [`ClientCommand`]s to the engine and pushes the adapter's outbound
//! [`ClientEvent`]s / [`PermissionRequest`]s back as [`Frame`]s.
//!
//! ## The permission round-trip (F2-06)
//!
//! This module's reason to exist is proving the INVERTED, blocking permission
//! handshake crosses the WS boundary without deadlock:
//!
//! 1. A tool dispatch on the ENGINE task calls
//!    [`AdapterPermissionGate::check`], which parks the turn future on a oneshot
//!    and emits a [`PermissionRequest`] through the connection's
//!    [`PermissionRequestSink`] — forwarded out as [`Frame::PermissionRequest`].
//! 2. The WS READ task (a DIFFERENT task) receives an inbound
//!    [`ClientCommand::ApprovePermission`]/[`DenyPermission`] and calls
//!    [`AdapterPermissionGate::resolve`], which fires the parked oneshot.
//!
//! No deadlock is possible because the gate `await`s the oneshot — it never
//! holds a blocking lock across the await — and the read task and the engine
//! turn task are independent (the turn is SPAWNED on `SendPrompt`, so `on_frame`
//! returns promptly and the read loop keeps servicing inbound frames, including
//! the approval).
//!
//! ## Fail-closed on disconnect
//!
//! [`BridgeConnection::on_close`] (the [`bridge::FramePump`] teardown hook) drains
//! the gate's parked-request map: every in-flight `check()` resolves `Deny` the
//! moment the resolving client vanishes, so a turn can never hang waiting for an
//! approval that will never come.
//!
//! ## Single-client model
//!
//! The walking skeleton models ONE client per server (the design's single
//! Electron child). The connection state (gate, turn driver, outbound sink) lives
//! directly on the pump; multi-client fan-out is later work.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};

mod desktop_assistance;
mod turn_files;

use crate::audio_bridge::{AudioRequestSink, AudioResponder};
use crate::media_bridge::{
    new_media_connection_channel, new_media_control_channel, BridgeMediaConnectionChannel,
    BridgeMediaControlChannel, MediaConnectionResponder, MediaControlResponder,
    MediaDeviceResponder,
};
use crate::media_service_rpc::MediaServiceRpc;
use async_trait::async_trait;
use bridge::wire::Frame;
use bridge::{
    version_compatible, BridgeRequest, BridgeResponse, BridgeWireError, Capabilities, ClientHello,
    FramePump, FrameSink, ServerHello, BRIDGE_PROTOCOL_VERSION,
};
use client::adapter::{
    AskUserQuestionBroker, ClientEventSink, ComputerAccessRequestSink, PermissionRequestSink,
};
use client::protocol::commands::{ClientCommand, ImageRefDto, UiSurfaceDto};
use client::protocol::computer_access::{ComputerAccessRequestDto, ComputerAccessResponseDto};
use client::protocol::events::{ClientEvent, ErrorKindDto};
use client::protocol::listings::SessionModeDto;
use client::protocol::permission::{PermissionKindDto, PermissionRequest, PermissionResponseDto};
use client::protocol::text::ClientTextDto;
use lingxi_core::host::session_context::ConversationMode;
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use msgqueue::{
    join_prompt_values, MessageQueueManager, QueuePriority, QueueSource, QueuedCommand,
    QueuedCommandContent, TelemetryQueueRecorder,
};
use permission::computer_access::ComputerAccessExchange;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use tool_api::ask_user_question::AskUserQuestionExchange;

fn deserialize_source<T>(source: &Utf16JsonProjection) -> Result<T, String>
where
    T: serde::de::DeserializeOwned,
{
    let json = source.to_json_string().map_err(|error| error.to_string())?;
    serde_json::from_str(&json).map_err(|error| error.to_string())
}

fn serialize_source<T: serde::Serialize>(value: &T) -> Result<Utf16JsonProjection, String> {
    let json = serde_json::to_string(value).map_err(|error| error.to_string())?;
    Utf16JsonProjection::parse(&json).map_err(|error| error.to_string())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PermissionRequestScopeQuery {
    request_id: u64,
}

#[derive(serde::Serialize)]
struct PermissionRequestScopeResult {
    request_id: u64,
    background_owned: bool,
}

#[derive(serde::Serialize)]
struct DesktopRuntimeSnapshotResult<'a> {
    events: &'a [ClientEvent],
}

use client::adapter::AdapterPermissionGate;
use client::adapter::ComputerAccessBroker;

use crate::router::CommandRouter;

/// The engine entry a [`BridgeConnection`] calls to drive a turn from an inbound
/// [`ClientCommand::SendPrompt`].
///
/// Abstracting the turn entry behind a trait keeps the connection loop decoupled
/// from HOW the orchestrator was built: the production server builds it via
/// `harness_runtime::desktop::build`, while the F2-06 e2e test wires a
/// `ConversationOrchestrator` with a mock streaming client + a real tool that
/// routes through the same `AdapterPermissionGate`. Both reach the gate the same
/// way — through `orchestrator.perms.check()` during tool dispatch.
#[async_trait]
pub trait TurnDriver: Send + Sync + 'static {
    /// Only a driver enforcing the restriction in its dispatcher can accept these requests.
    fn desktop_assistance(&self) -> Option<&orchestrator::desktop_assistance::DesktopAssistance> {
        None
    }
    /// Drive ONE turn for `prompt`. Called on a SPAWNED task so the WS read loop
    /// keeps servicing inbound frames (notably the approval that unblocks a
    /// parked permission `check()`); the implementation streams its events out
    /// through the connection's [`ClientEventSink`] as a side effect.
    async fn run_turn(&self, prompt: Utf16JsonProjection);
    /// Only needed if a Now prompt arrived before msgqueue registered the owner.
    fn interrupt_for_queued_prompt(&self, cancel: &CancellationToken) {
        cancel.cancel();
    }
    async fn record_prompt_suggestion_submission(&self, _text: &str) {}
    /// Claim an internal Goal proposal in this connection's owned turn slot.
    async fn claim_goal_proposal(&self, _id: &str) -> bool {
        false
    }
    /// Mounted conversation identity for immutable permission owners.
    async fn current_session_id(&self) -> Option<String> {
        None
    }
    /// Attach one explicitly mounted UI client to this live session.
    async fn ui_attach(&self, _client_id: &str, _surface: UiSurfaceDto) -> bool {
        false
    }
    /// Detach one UI client owned by this bridge connection.
    async fn ui_detach(&self, _client_id: &str) -> bool {
        false
    }
    /// Execute a session-bound Native Mod UI control.
    async fn mod_ui_control(
        &self,
        _request: Utf16JsonProjection,
    ) -> Result<lingxi_core::host::orchestrator::ModUiControlOutcome, lingxi_core::host::HandleError>
    {
        Err(lingxi_core::host::HandleError::ActionFailed(
            "Mod UI controls are unavailable on this turn driver".into(),
        ))
    }
    /// Execute a session-bound host-local Mod Client operation.
    async fn mod_ui_client_operation(
        &self,
        _operation: Utf16JsonProjection,
    ) -> Result<Utf16JsonProjection, lingxi_core::host::HandleError> {
        Err(lingxi_core::host::HandleError::ActionFailed(
            "Mod Client operations are unavailable on this turn driver".into(),
        ))
    }
    /// Cancel session-local timers before replacing the conversation.
    async fn stop_dynamic_loop(&self) {}

    /// Resolve a scheduled sentinel against this session's working directory.
    fn resolve_loop_prompt(
        &self,
        prompt: &Utf16JsonProjection,
    ) -> std::io::Result<Utf16JsonProjection> {
        let cwd = std::env::current_dir()?;
        tool_cron::LoopRuntime::default().try_resolve_loop_default_fire(prompt, &cwd, &cwd)
    }
    async fn loop_prompt_failed(&self, error: std::io::Error) {
        tracing::warn!(%error, "could not read scheduled loop instructions");
    }
    async fn run_scheduled_turn(
        &self,
        _prompt: Utf16JsonProjection,
        _model: String,
        _reasoning: client::protocol::controls::ReasoningSelectionDto,
        _cancel: CancellationToken,
    ) -> Result<String, String> {
        Err("paused:Scheduled session execution is unavailable".into())
    }
    async fn run_queued_batch(
        &self,
        inputs: Vec<orchestrator::QueuedPromptInput>,
        cancel: CancellationToken,
    ) {
        // Simple test drivers may lower ordinary user rows to text, but a
        // companion envelope or typed Native history row needs a real batch
        // consumer. Never silently erase those fields in the fallback.
        if inputs.iter().any(|input| {
            input.is_meta
                || input.turn_companion
                || !input.trailing_history_rows.is_empty()
                || input.goal_retry_id.is_some()
                || input.mod_origin.is_some()
                || input.message_origin.is_some()
                || input.prompt_source.is_some()
                || input.message_id.is_some()
                || input.transcript_row_token.is_some()
                || input.queue_priority.is_some()
                || input.scheduled_task_id.is_some()
                || input.scheduled_fire_id.is_some()
        }) {
            tracing::error!(
                "source-preserving prompt rows require a TurnDriver batch implementation"
            );
            return;
        }
        let human = orchestrator::native_user_message_source::queued_turn_authority()
            .unwrap_or_else(|| inputs.iter().any(|input| !input.is_meta));
        let prompt = join_source_text(
            &inputs
                .into_iter()
                .map(|input| input.text)
                .collect::<Vec<_>>(),
        );
        self.run_queued_turn(prompt, human, cancel).await;
    }
    async fn run_queued_turn(
        &self,
        prompt: Utf16JsonProjection,
        _in_human_turn: bool,
        cancel: CancellationToken,
    ) {
        self.run_turn_with_cancel(prompt, cancel).await;
    }

    /// Drive complete queued input after its predecessor has ended. Production
    /// drivers announce this new turn before streaming or requesting approvals.
    async fn run_queued_turn_with_images(
        &self,
        prompt: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        cancel: CancellationToken,
    ) {
        self.run_turn_with_images_and_cancel(prompt, images, cancel)
            .await;
    }

    /// A registry completion starts a machine turn, without a synthetic prompt.
    async fn run_task_notification_turn(
        &self,
        _registry: Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>,
        _cancel: CancellationToken,
    ) {
    }

    /// Drive ONE turn for `prompt` carrying the inline images pasted/attached by
    /// the client (the wire [`ImageRefDto`]s from
    /// [`ClientCommand::SendPrompt`](client::protocol::commands::ClientCommand::SendPrompt)).
    ///
    /// ADDITIVE over [`Self::run_turn`]: the DEFAULT body DROPS the images and
    /// delegates to `run_turn`, so every existing impl (including the test drivers)
    /// keeps compiling and behaving exactly as before. Only
    /// [`crate::driver::OrchestratorTurnDriver`] OVERRIDES this to route the images
    /// through to the model. With an empty `images` vector the override is, by
    /// construction, identical to the plain text-only `run_turn` path — so the
    /// dispatch can always call this entry without a special-case for "no images".
    async fn run_turn_with_images(&self, prompt: Utf16JsonProjection, images: Vec<ImageRefDto>) {
        // Default: images are not supported by this driver — drop them and run the
        // text-only turn (byte-identical to the pre-MULTIMODAL.1 behavior).
        let _ = images;
        self.run_turn(prompt).await;
    }

    /// Cancel-aware text-only entry used by the connection-owned turn slot.
    /// Legacy/test drivers keep their existing natural-completion behavior;
    /// the production orchestrator driver overrides this and consumes the
    /// token at its structured cancellation checkpoints.
    async fn run_turn_with_cancel(&self, prompt: Utf16JsonProjection, cancel: CancellationToken) {
        let _ = cancel;
        self.run_turn(prompt).await;
    }

    /// Carry the renderer's explicit turn identity to its durable transcript row.
    async fn run_identified_turn(
        &self,
        prompt: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        cancel: CancellationToken,
        _row_token: Option<String>,
        queued: bool,
    ) {
        if queued {
            self.run_queued_turn_with_images(prompt, images, cancel)
                .await;
        } else {
            self.run_turn_with_images_and_cancel(prompt, images, cancel)
                .await;
        }
    }

    /// Cancel-aware multimodal sibling of [`Self::run_turn_with_images`].
    async fn run_turn_with_images_and_cancel(
        &self,
        prompt: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        cancel: CancellationToken,
    ) {
        let _ = cancel;
        self.run_turn_with_images(prompt, images).await;
    }
}

/// Connection-scoped outbound channel. Holds the per-connection [`FrameSink`]
/// once the transport hands it to us (on the first inbound frame). Before that
/// it is empty and emits are dropped (no client is listening yet); after the
/// connection closes the underlying mpsc is gone and `FrameSink::send` is a
/// silent no-op.
type SharedFrameSink = Arc<Mutex<Option<FrameSink>>>;
type SharedPermissionGate = Arc<StdMutex<Option<Weak<AdapterPermissionGate>>>>;
type SharedComputerAccessBroker = Arc<StdMutex<Option<Weak<ComputerAccessBroker>>>>;
type SharedAskUserQuestionBroker = Arc<StdMutex<Option<Weak<AskUserQuestionBroker>>>>;
type QueuedPromptPayloads = Arc<Mutex<HashMap<String, QueuedPromptPayload>>>;
type QuestionRejections = Arc<StdMutex<Vec<tokio::task::JoinHandle<()>>>>;

/// Attachments and structured input require a separate turn. A tracked plain
/// text prompt may be folded only if its sender opted into a Next receipt.
struct QueuedPromptPayload {
    images: Vec<ImageRefDto>,
    turn_id: Option<u64>,
    mid_turn_request: Option<u64>,
    prompt_inputs: Option<Vec<orchestrator::QueuedPromptInput>>,
    trace_context: Option<telemetry::otel::SerializedTraceContext>,
}

impl QueuedPromptPayload {
    /// Trace metadata must never change which user inputs can be batched.
    fn requires_distinct_turn(&self) -> bool {
        !self.images.is_empty() || self.turn_id.is_some() || self.prompt_inputs.is_some()
    }
}

/// Desktop delivery metadata lives on the existing send_prompt request.
/// Absence preserves the SDK's routing, including untracked Next input.
#[derive(Clone, Copy)]
struct ComposerPriority {
    priority: QueuePriority,
    request_id: u64,
}

/// Serialize the engine's mid-turn claim with withdrawal and between-turn
/// promotion. Once claimed, the original turn id must never be cancellable.
pub(crate) struct MidTurnClaims {
    handoff: Arc<Mutex<()>>,
    owner: ActiveTurnControl,
    payloads: QueuedPromptPayloads,
    out: SharedFrameSink,
    /// Only correlation IDs for the single batch being injected. The SDK
    /// calls input_consumed once it has appended the batch to session history.
    receipts: StdMutex<Vec<(u64, u64)>>,
}

impl MidTurnClaims {
    pub(crate) async fn take(&self, queue: &MessageQueueManager) -> Option<Vec<QueuedCommand>> {
        // A session transition can already own the handoff while running
        // driver work. Leave the input queued for the next available step.
        let _handoff = self.handoff.try_lock().ok()?;
        if self
            .owner
            .cancellation_target(None)
            .is_some_and(|(_, cancel)| cancel.is_cancelled())
        {
            return None;
        }
        let batch = queue.take_mid_turn_commands().await?;
        let receipts = {
            let mut payloads = self.payloads.lock().await;
            batch
                .iter()
                .filter_map(|command| {
                    let payload = payloads.remove(&command.uuid)?;
                    Some((payload.mid_turn_request?, payload.turn_id?))
                })
                .collect::<Vec<_>>()
        };
        *self.receipts.lock().unwrap() = receipts;
        Some(batch)
    }

    pub(crate) async fn acknowledge(&self) {
        let receipts = std::mem::take(&mut *self.receipts.lock().unwrap());
        if receipts.is_empty() {
            return;
        }
        if let Some(out) = self.out.lock().await.as_ref() {
            for (id, turn_id) in receipts {
                let _ = out.send(Frame::Response(BridgeResponse {
                    id,
                    result: Some(
                        serialize_source(&serde_json::json!({"incorporated_turn_id":turn_id}))
                            .expect("numeric prompt receipt"),
                    ),
                    error: None,
                }));
            }
        }
    }
}

/// A [`ClientEventSink`] that forwards each lowered [`ClientEvent`] out as a
/// [`Frame::Event`] on the connection's outbound channel.
struct FrameEventSink {
    turn_files: turn_files::Binding,
    out: SharedFrameSink,
    cron_requests: Arc<crate::cron_host::HostCronRequests>,
    handshaken: Arc<AtomicBool>,
    active_turn: ActiveTurnControl,
    resume_interactions: ActiveTurnControl,
    ask_user_question_broker: SharedAskUserQuestionBroker,
    question_rejections: QuestionRejections,
}

/// Event sink for connection-level command output (currently display-only slash
/// commands). It deliberately bypasses turn ownership because no turn exists.
struct UnscopedFrameEventSink {
    out: SharedFrameSink,
}

async fn forward_event(out: &SharedFrameSink, event: ClientEvent) {
    if let Some(sink) = out.lock().await.as_ref() {
        let _ = sink.send(Frame::Event(event));
    }
}

fn is_owned_turn_event(event: &ClientEvent) -> bool {
    matches!(
        event,
        ClientEvent::SystemNotice { .. }
            | ClientEvent::TerminalApiError { .. }
            | ClientEvent::UiLog { .. }
            | ClientEvent::UiToast { .. }
            | ClientEvent::UiStatus { .. }
            | ClientEvent::UiNotify { .. }
            | ClientEvent::TextDelta { .. }
            | ClientEvent::AskUserQuestion { .. }
            | ClientEvent::TurnStarted { .. }
            | ClientEvent::TurnEnded { .. }
            | ClientEvent::ToolUseStarted { .. }
            | ClientEvent::ToolHeartbeat { .. }
            | ClientEvent::ToolUseResult { .. }
            | ClientEvent::MessageComplete { .. }
            | ClientEvent::CostUpdate { .. }
            | ClientEvent::ThinkingDelta { .. }
            | ClientEvent::UsageUpdate { .. }
            | ClientEvent::ApiRetry { .. }
            | ClientEvent::CompactionCompleted { .. }
            | ClientEvent::Attachment { .. }
    )
}

#[async_trait]
impl ClientEventSink for FrameEventSink {
    fn decorate_file_result(&self, event: &mut ClientEvent, view: &serde_json::Value) {
        turn_files::decorate(&self.turn_files, event, view);
    }

    async fn emit(&self, mut event: ClientEvent) {
        if matches!(&event, ClientEvent::CronRunRequested { .. }) {
            let out = self.out.lock().await;
            self.cron_requests
                .enqueue(event, self.handshaken.load(Ordering::SeqCst), |event| {
                    out.as_ref()
                        .is_some_and(|sink| sink.send(Frame::Event(event)))
                })
                .await;
            return;
        }
        // AskUserQuestion is parked in the broker before this event reaches
        // the sink. Resolve it fail-closed before applying the generic event
        // filter, otherwise an unowned/terminal request would be dropped while
        // leaving its broker receiver parked until timeout.
        if let ClientEvent::AskUserQuestion { request } = &event {
            let broker = self
                .ask_user_question_broker
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .as_ref()
                .and_then(Weak::upgrade);
            // Only the internal broker can grant a session Goal lifetime. A
            // client request id or visible question text is never authority.
            let session_goal = match broker.as_ref() {
                Some(broker) => broker.is_live_goal_proposal(request.request_id).await,
                None => false,
            };
            let out = self.out.lock().await;
            let mut delivered = false;
            let owner = if self.resume_interactions.accepts_interactions() {
                &self.resume_interactions
            } else {
                &self.active_turn
            };
            let mut publish = || {
                if self.handshaken.load(Ordering::SeqCst) {
                    if let Some(sink) = out.as_ref() {
                        delivered = sink.send(Frame::Event(event.clone()));
                    }
                }
            };
            if session_goal {
                // A nonblocking proposal can first reach the broker after its
                // proposing turn ended and remains answerable in this session.
                publish();
            } else {
                owner.with_accepted_interaction(publish);
            }
            drop(out);
            if !delivered {
                if let Some(broker) = broker {
                    // The broker publishes while its request is IN_FLIGHT.
                    // cancel() waits for publication to finish, so awaiting it
                    // inside emit() would wait on ourselves. Register owned
                    // cleanup before returning to the publisher; close joins it.
                    let request_id = request.request_id;
                    let mut rejections = self
                        .question_rejections
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner());
                    rejections.retain(|task| !task.is_finished());
                    rejections.push(tokio::spawn(async move {
                        broker.cancel(request_id).await;
                    }));
                }
            }
            return;
        }
        if matches!(event, ClientEvent::TurnEnded { .. }) {
            let Some(cancelled) = self.active_turn.begin_terminal() else {
                tracing::debug!("dropping duplicate or unowned turn terminal");
                return;
            };
            if cancelled {
                if let ClientEvent::TurnEnded { outcome, .. } = &mut event {
                    *outcome = client::protocol::events::TurnOutcomeDto::Cancelled;
                }
            }
        } else if is_owned_turn_event(&event)
            && !self.active_turn.accepts_turn_events()
            && !(self.resume_interactions.accepts_interactions()
                && matches!(
                    &event,
                    ClientEvent::ToolUseStarted { .. }
                        | ClientEvent::ToolHeartbeat { .. }
                        | ClientEvent::ToolUseResult { .. }
                        | ClientEvent::MessageComplete { .. }
                        | ClientEvent::Attachment { .. }
                        | ClientEvent::SystemNotice { .. }
                ))
        {
            tracing::debug!(event = ?std::mem::discriminant(&event), "dropping terminal or unowned turn event");
            return;
        }
        if let ClientEvent::TurnStarted { turn_id } = &mut event {
            if turn_id.is_none() {
                *turn_id = self.active_turn.turn_id();
            }
        }
        turn_files::observe(&self.turn_files, &event);
        forward_event(&self.out, event).await;
    }
}

#[async_trait]
impl ClientEventSink for UnscopedFrameEventSink {
    async fn emit(&self, event: ClientEvent) {
        forward_event(&self.out, event).await;
    }
}

/// A [`PermissionRequestSink`] that forwards each [`PermissionRequest`] out as a
/// [`Frame::PermissionRequest`]. It also RECORDS the `request_id → tool_name`
/// mapping so the inbound `ApprovePermission`/`DenyPermission` (which carries
/// only the `request_id`) can supply the tool name back to
/// [`AdapterPermissionGate::resolve`] (needed for the `AllowAlways` session-rule
/// append).
struct FramePermissionSink {
    out: SharedFrameSink,
    tool_names: Arc<Mutex<HashMap<u64, String>>>,
    active_turn: ActiveTurnControl,
    resume_interactions: ActiveTurnControl,
    gate: SharedPermissionGate,
    handshaken: Arc<AtomicBool>,
}

#[async_trait]
impl PermissionRequestSink for FramePermissionSink {
    async fn emit_request(&self, request: PermissionRequest) {
        let request_id = request.request_id;
        let gate = self
            .gate
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .and_then(Weak::upgrade);
        let Some(gate) = gate else {
            return;
        };
        let Some(background_owned) = gate.request_is_background(request_id).await else {
            return;
        };
        let owner_id = gate.request_owner_id(request_id).await;
        if !background_owned
            && !self.active_turn.accepts_permission_owner(owner_id)
            && !self.resume_interactions.accepts_permission_owner(owner_id)
        {
            self.reject(request_id).await;
            return;
        }
        // Record the tool name for the eventual resolve.
        let tool_name = match &request.kind {
            PermissionKindDto::ToolUseConfirm { tool_name, .. } => Some(tool_name.clone()),
            // Reserved kinds (ExitPlanMode / BypassPermissionsMode) are never
            // live-sourced in the foundation (decision §0.6); no tool name.
            _ => None,
        };
        if let Some(name) = tool_name {
            self.tool_names.lock().await.insert(request_id, name);
        }
        // Cancellation can race the gate's `pending.insert` immediately before
        // this sink is called. Linearize the final ownership check and the send
        // under the turn-owner lock so a request never appears after cancel won.
        let out = self.out.lock().await;
        let mut delivered = false;
        let still_pending = gate.request_is_background(request_id).await == Some(background_owned);
        let send = || {
            if !still_pending {
                return;
            }
            if !self.handshaken.load(Ordering::SeqCst) {
                return;
            }
            if let Some(sink) = out.as_ref() {
                delivered = sink.send(Frame::PermissionRequest(request));
            }
        };
        if background_owned {
            send();
        } else if self.resume_interactions.accepts_permission_owner(owner_id) {
            self.resume_interactions
                .with_accepted_permission_owner(owner_id, send);
        } else {
            self.active_turn
                .with_accepted_permission_owner(owner_id, send);
        }
        drop(out);
        if !delivered {
            self.tool_names.lock().await.remove(&request_id);
            self.reject(request_id).await;
        } else {
            lingxi_core::host::live_sessions::set_process_status(
                "waiting",
                Some(lingxi_core::host::live_sessions::PERMISSION_PROMPT_WAITING_FOR),
            );
        }
    }
}

impl FramePermissionSink {
    async fn reject(&self, request_id: u64) {
        let gate = self
            .gate
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .and_then(Weak::upgrade);
        if let Some(gate) = gate {
            gate.resolve(request_id, PermissionResponseDto::Deny, "")
                .await;
        }
    }
}

/// A [`ComputerAccessRequestSink`] that forwards each [`ComputerAccessRequestDto`]
/// out as a [`Frame::ComputerAccessRequest`]. Unlike [`FramePermissionSink`] it
/// needs no side-table: the DTO already carries everything `resolve`/`deny`
/// need, keyed by `request_id` on the [`ComputerAccessBroker`] itself.
struct FrameComputerAccessSink {
    out: SharedFrameSink,
    active_turn: ActiveTurnControl,
    resume_interactions: ActiveTurnControl,
    broker: SharedComputerAccessBroker,
    handshaken: Arc<AtomicBool>,
}

#[async_trait]
impl ComputerAccessRequestSink for FrameComputerAccessSink {
    async fn emit_request(&self, request: ComputerAccessRequestDto) {
        let request_id = request.request_id;
        if !self.handshaken.load(Ordering::SeqCst)
            || !(self.active_turn.accepts_interactions()
                || self.resume_interactions.accepts_interactions())
        {
            self.reject(request_id).await;
            return;
        }
        // The broker parks this request before invoking the sink. Linearize the
        // final ownership check and send so cancellation either drains it or
        // follows a request that was already exposed, never the reverse.
        let out = self.out.lock().await;
        let mut delivered = false;
        let owner = if self.resume_interactions.accepts_interactions() {
            &self.resume_interactions
        } else {
            &self.active_turn
        };
        owner.with_accepted_interaction(|| {
            if self.handshaken.load(Ordering::SeqCst) {
                if let Some(sink) = out.as_ref() {
                    delivered = sink.send(Frame::ComputerAccessRequest(request));
                }
            }
        });
        drop(out);
        if !delivered {
            self.reject(request_id).await;
        }
    }
}

impl FrameComputerAccessSink {
    async fn reject(&self, request_id: u64) {
        let broker = self
            .broker
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .and_then(Weak::upgrade);
        if let Some(broker) = broker {
            broker.deny(request_id).await;
        }
    }
}

/// An [`AudioRequestSink`] that forwards each [`ClientEvent::AudioRequest`] out
/// as a [`Frame::Event`], reporting whether a client was there to receive it.
///
/// Unlike [`FramePermissionSink`] and [`FrameComputerAccessSink`] it does NOT
/// gate on [`ActiveTurnControl::accepts_interactions`]. Those two ask the USER
/// to authorize something on behalf of a turn, so a request outliving its turn
/// is meaningless and is rejected. An audio op is not a prompt: it is a device
/// operation whose caller is awaiting a VALUE, and it is reachable outside any
/// turn (`is_recording` paints a button). Silently refusing it when no turn is
/// active would make `is_recording` answer `false` while the microphone is
/// open — a lie about the device, not a denied permission. Cancellation is the
/// caller's own concern; a dropped caller drops the receiver.
struct FrameAudioSink {
    out: SharedFrameSink,
    handshaken: Arc<AtomicBool>,
}

#[async_trait]
impl AudioRequestSink for FrameAudioSink {
    async fn emit_request(&self, request: ClientEvent) -> bool {
        let out = self.out.lock().await;
        if !self.handshaken.load(Ordering::SeqCst) {
            return false;
        }
        // `FrameSink::send` is false once the connection's write task has ended,
        // and the cell itself is `None` before a client attaches or after it
        // detaches — both are "nobody is listening", which the bridge turns into
        // an immediate failure instead of a parked request.
        match out.as_ref() {
            Some(sink) => sink.send(Frame::Event(request)),
            None => false,
        }
    }
}

/// A bound connection: the [`bridge::FramePump`] the endpoint drives, holding the
/// connection-scoped permission gate, the outbound sink cell, the turn driver,
/// and the `request_id → tool_name` map.
///
/// Construct in two phases: [`BridgeConnection::new`] creates the outbound cell +
/// the sink handles ([`BridgeConnection::event_sink`] /
/// [`BridgeConnection::permission_sink`]) the caller wires into the orchestrator
/// it builds; then [`BridgeConnection::bind`] attaches the resulting gate +
/// [`TurnDriver`] and yields the pump.
pub struct BridgeConnection {
    turn_files: turn_files::Binding,
    out: SharedFrameSink,
    /// Serialize socket admission with teardown without holding the send lock
    /// across brokers whose cleanup emits an event back through that lock.
    connection_admission: Mutex<()>,
    /// Opaque metadata receipts belong only to the socket that captured them.
    metadata_receipts: Arc<StdMutex<SessionMetadataReceipts>>,
    /// Admitted writer work outlives its socket and must drain before reconnect
    /// or process shutdown can acknowledge completion.
    metadata_work: Arc<MetadataWork>,
    /// One background transcript capture per pump, including across reconnects.
    transcript_checkpoint_reads: Arc<tokio::sync::Semaphore>,
    cron_requests: Arc<crate::cron_host::HostCronRequests>,
    queued_prompt_payloads: QueuedPromptPayloads,
    tool_names: Arc<Mutex<HashMap<u64, String>>>,
    gate: Option<Arc<AdapterPermissionGate>>,
    /// The `computer`-tool `request_access` broker (Electron-facing sibling of
    /// `gate`, see [`ComputerAccessBroker`]'s own doc comment). `None`
    /// when no computer-access channel was wired at boot (e.g. a test
    /// connection that never calls [`Self::bind_computer_access`]) — the two
    /// new [`ClientCommand`] variants are then silently dropped, exactly like
    /// an unrouted command with no [`CommandRouter`] bound.
    computer_access_broker: Option<Arc<ComputerAccessBroker>>,
    /// Connection-scoped broker for `AskUserQuestion` UI exchanges.
    ask_user_question_broker: Option<Arc<AskUserQuestionBroker>>,
    /// Response half for foreground Decision calls and host configuration availability.
    decision_responder: Option<crate::decision_bridge::DecisionResponder>,
    /// Response half for the Agent data tools' calls.
    data_responder: Option<crate::data_bridge::DataResponder>,
    /// The response side of the connection's [`crate::audio_bridge::AudioBridge`]
    /// (the desktop service's response half). `None` when no audio
    /// bridge was wired at boot — `AudioResponse` is then silently dropped,
    /// exactly like an unrouted command with no [`CommandRouter`] bound.
    audio_responder: Option<AudioResponder>,
    /// Response half for the host's shared native MediaDevicePorts callback.
    media_device_responder: Option<MediaDeviceResponder>,
    /// Response half for connector-owned offer/answer negotiation requests.
    media_connection_responder: Option<MediaConnectionResponder>,
    /// Response half for exact remote output barriers.
    media_control_responder: Option<MediaControlResponder>,
    /// Trusted current-session facade used by Electron's host-only media RPC.
    media_service_rpc: Option<Arc<MediaServiceRpc>>,
    permission_gate_ref: SharedPermissionGate,
    computer_access_broker_ref: SharedComputerAccessBroker,
    ask_user_question_broker_ref: SharedAskUserQuestionBroker,
    question_rejections: QuestionRejections,
    driver: Option<Arc<dyn TurnDriver>>,
    /// Client ids explicitly attached through this socket, serialized with
    /// attach/detach and close cleanup. A hello alone never populates this set.
    ui_attached_clients: Arc<Mutex<HashSet<String>>>,
    ui_lifecycle_gate: Arc<tokio::sync::Mutex<()>>,
    /// The full command-routing seam (F2-08). When bound, every
    /// non-turn/non-permission [`ClientCommand`] (model, listings, slash, tasks,
    /// session control) is delegated here, with replies pushed out through the
    /// connection's [`ClientEventSink`]. `None` in the F2-05/06/07 skeleton (only
    /// the turn + permission path was routed there).
    router: Option<Arc<dyn CommandRouter>>,
    /// A retained terminal Native policy-helper refusal fences every new
    /// command and cancels the current owner.
    policy_helper_refusal: Option<harness_runtime::desktop::PolicyHelperRefusalProbe>,
    /// Set once the opening `hello` handshake is ACCEPTED (compatible versions).
    handshaken: Arc<AtomicBool>,
    /// Set once a `hello` handshake is refused. A refused connection's
    /// subsequent commands are rejected and can never drive the engine.
    handshake_refused: Arc<AtomicBool>,
    /// Input message queue (spec §27). A `SendPrompt` that arrives while a turn
    /// is in flight is ENQUEUED here instead of spawning a second concurrent
    /// turn (which would race on the shared `session.history`); the single
    /// drain loop runs it as a follow-up turn once the in-flight turn ends.
    ///
    /// This is the parity twin of claude-code's module-level command queue. The
    /// guard is on `SendPrompt` ONLY — `ApprovePermission`/`DenyPermission` are
    /// never queued, so the inverted permission handshake that unblocks a parked
    /// tool `check()` keeps dispatching immediately (server design above).
    queue: Arc<MessageQueueManager>,
    /// Plugin-origin slash calls waiting for the queue consumer's result.
    mod_commands: PendingModCommands,
    mod_prompts: PendingModPrompts,
    /// Dynamic-loop state scoped to this connection/session.
    loop_runtime: Arc<tool_cron::LoopRuntime>,
    /// Whether the single turn-drain loop is currently running. Twin of
    /// print.ts run()'s `running` flag (L1866): the first `SendPrompt` that wins
    /// this flag OWNS the drain loop; concurrent prompts enqueue and the owner
    /// drains them before clearing the flag.
    turn_running: Arc<AtomicBool>,
    /// Serialize idle command admission with the drain loop's release/reclaim
    /// window. Never hold this mutex while driving a model turn.
    turn_handoff: Arc<tokio::sync::Mutex<()>>,
    /// True while a session transition owns `turn_handoff` and may await a
    /// plugin command queued by its own session.start hook.
    transition_active: Arc<AtomicBool>,
    /// Manual compact work may be cancelled before commit, but must drain once
    /// the engine has begun its irreversible transcript/state transition.
    compact_work: Arc<CompactWork>,
    /// Connection-owned active turn identity and cancellation token. Keeping
    /// this outside the spawned driver closes the race where Cancel arrives
    /// after SendPrompt but before the driver registers with msgqueue.
    active_turn: ActiveTurnControl,
    /// Foreground permission/input ownership for the private resume RPC. It
    /// never owns the prompt queue or emits ordinary turn lifecycle events.
    resume_interactions: ActiveTurnControl,
    /// Abort handle for the currently-owned spawned turn-drain loop. On close we
    /// abort it so stale turn work cannot survive into the next reconnect and
    /// emit onto a newly-claimed outbound sink.
    active_turn_task: Arc<StdMutex<Option<tokio::task::JoinHandle<()>>>>,
    queue_wakeup_task: Option<tokio::task::AbortHandle>,
    task_notification_registry:
        Option<Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>>,
    /// Inline visualizations: the `visualization` request host and the store
    /// a follow-up `SendPrompt` snapshots its widget state from.
    visualization: Option<Arc<BridgeVisualization>>,
    /// Private pages on this computer. The `private_page` request serves one
    /// revision through the session that owns this connection.
    private_pages: Option<Arc<BridgePrivatePages>>,
}

#[derive(Default)]
struct SessionMetadataReceipts {
    connection: Option<uuid::Uuid>,
    receipts: HashMap<uuid::Uuid, SessionMetadataReceipt>,
}

struct SessionMetadataReceipt {
    raw: Option<String>,
    generation: uuid::Uuid,
    issued: std::time::Instant,
}

/// Tracks admitted metadata work independently of any socket's lifetime.
pub struct MetadataWork {
    state: StdMutex<(usize, bool)>,
    changed: tokio::sync::watch::Sender<usize>,
}

impl Default for MetadataWork {
    fn default() -> Self {
        let (changed, _) = tokio::sync::watch::channel(0);
        Self {
            state: StdMutex::new((0, false)),
            changed,
        }
    }
}

struct MetadataWorkGuard(Arc<MetadataWork>);

#[derive(Default)]
struct CompactWorkState {
    closed: bool,
    owners: HashMap<uuid::Uuid, CancellationToken>,
}

struct CompactWork {
    state: StdMutex<CompactWorkState>,
    changed: tokio::sync::watch::Sender<usize>,
}

impl Default for CompactWork {
    fn default() -> Self {
        let (changed, _) = tokio::sync::watch::channel(0);
        Self {
            state: StdMutex::new(CompactWorkState::default()),
            changed,
        }
    }
}

struct CompactWorkGuard {
    work: Arc<CompactWork>,
    id: uuid::Uuid,
}

impl CompactWork {
    fn begin(self: &Arc<Self>, cancellation: CancellationToken) -> Option<CompactWorkGuard> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if state.closed {
            cancellation.cancel();
            return None;
        }
        let id = uuid::Uuid::new_v4();
        state.owners.insert(id, cancellation);
        self.changed.send_replace(state.owners.len());
        Some(CompactWorkGuard {
            work: self.clone(),
            id,
        })
    }

    fn reopen(&self) {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .closed = false;
    }

    fn cancel(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.closed = true;
        for cancellation in state.owners.values() {
            cancellation.cancel();
        }
    }

    async fn drain(&self) {
        let mut changed = self.changed.subscribe();
        while *changed.borrow_and_update() != 0 {
            if changed.changed().await.is_err() {
                break;
            }
        }
    }
}

impl Drop for CompactWorkGuard {
    fn drop(&mut self) {
        let mut state = self
            .work
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.owners.remove(&self.id);
        self.work.changed.send_replace(state.owners.len());
    }
}

impl MetadataWork {
    fn begin(self: &Arc<Self>) -> Option<MetadataWorkGuard> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if state.1 || state.0 >= SessionMetadataReceipts::LIMIT {
            return None;
        }
        state.0 += 1;
        self.changed.send_replace(state.0);
        Some(MetadataWorkGuard(self.clone()))
    }

    /// Close process-wide admission before endpoint shutdown.
    pub fn close(&self) {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .1 = true;
    }

    /// Wait for every previously admitted metadata operation to settle.
    pub async fn drain(&self) {
        let mut changed = self.changed.subscribe();
        while *changed.borrow_and_update() != 0 {
            if changed.changed().await.is_err() {
                break;
            }
        }
    }
}

impl Drop for MetadataWorkGuard {
    fn drop(&mut self) {
        let mut state = self
            .0
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        state.0 -= 1;
        self.0.changed.send_replace(state.0);
    }
}

impl SessionMetadataReceipts {
    const LIMIT: usize = 1024;
    const BYTE_LIMIT: usize = 1024 * 1024;
    const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

    fn expire(&mut self, now: std::time::Instant) {
        self.receipts
            .retain(|_, receipt| now.saturating_duration_since(receipt.issued) < Self::MAX_AGE);
    }

    fn get(&mut self, token: uuid::Uuid, now: std::time::Instant) -> Option<&str> {
        self.expire(now);
        self.receipts
            .get(&token)
            .and_then(|receipt| receipt.raw.as_deref())
    }

    fn release(&mut self, token: uuid::Uuid, now: std::time::Instant) {
        self.expire(now);
        self.receipts.remove(&token);
    }

    fn reserve(
        &mut self,
        token: uuid::Uuid,
        now: std::time::Instant,
    ) -> Result<uuid::Uuid, String> {
        self.expire(now);
        if self.receipts.contains_key(&token) {
            return Err("session metadata receipt already exists".into());
        }
        if self.receipts.len() >= Self::LIMIT {
            return Err("too many pending session metadata receipts".into());
        }
        let generation = uuid::Uuid::new_v4();
        self.receipts.insert(
            token,
            SessionMetadataReceipt {
                raw: None,
                generation,
                issued: now,
            },
        );
        Ok(generation)
    }

    fn cancel_reservation(&mut self, token: uuid::Uuid, generation: uuid::Uuid) {
        if self
            .receipts
            .get(&token)
            .is_some_and(|entry| entry.generation == generation && entry.raw.is_none())
        {
            self.receipts.remove(&token);
        }
    }

    fn finish_capture(
        &mut self,
        token: uuid::Uuid,
        generation: uuid::Uuid,
        raw: String,
        now: std::time::Instant,
    ) -> Result<(), String> {
        self.expire(now);
        if !self
            .receipts
            .get(&token)
            .is_some_and(|entry| entry.generation == generation && entry.raw.is_none())
        {
            return Err("session metadata receipt is unavailable".into());
        }
        let used: usize = self
            .receipts
            .values()
            .filter_map(|entry| entry.raw.as_ref())
            .map(String::len)
            .sum();
        if raw.len() > Self::BYTE_LIMIT.saturating_sub(used) {
            self.cancel_reservation(token, generation);
            return Err("too many pending session metadata receipts".into());
        }
        self.receipts
            .get_mut(&token)
            .expect("reservation was checked")
            .raw = Some(raw);
        Ok(())
    }

    #[cfg(test)]
    fn insert(&mut self, raw: String, now: std::time::Instant) -> Result<uuid::Uuid, String> {
        let token = uuid::Uuid::new_v4();
        let generation = self.reserve(token, now)?;
        self.finish_capture(token, generation, raw, now)?;
        Ok(token)
    }
}

struct BridgeVisualization {
    host: harness_runtime::desktop_visualization::DesktopVisualizationHost,
    fs: Arc<dyn lingxi_core::host::FileSystem>,
    config_home: std::path::PathBuf,
}

struct BridgePrivatePages {
    host: harness_runtime::desktop_private_page::DesktopPrivatePageHost,
}

#[derive(Clone, Default)]
struct ActiveTurnControl {
    next_generation: Arc<AtomicU64>,
    owner: Arc<StdMutex<Option<ActiveTurnOwner>>>,
    permission_gate: SharedPermissionGate,
}

struct ActiveTurnOwner {
    generation: u64,
    turn_id: Option<u64>,
    cancel: CancellationToken,
    terminal: bool,
    permission_owner_id: Option<u64>,
}

struct ResumeInteractionLease {
    owner: ActiveTurnControl,
    generation: u64,
    cancel: CancellationToken,
}

impl Drop for ResumeInteractionLease {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.owner.finish(self.generation);
    }
}

struct ResumeEventSink {
    out: SharedFrameSink,
    owner: ActiveTurnControl,
    handshaken: Arc<AtomicBool>,
}

#[async_trait]
impl ClientEventSink for ResumeEventSink {
    async fn emit(&self, event: ClientEvent) {
        let out = self.out.lock().await;
        self.owner.with_accepted_interaction(|| {
            if self.handshaken.load(Ordering::SeqCst) {
                if let Some(sink) = out.as_ref() {
                    let _ = sink.send(Frame::Event(event));
                }
            }
        });
    }
}

#[derive(Clone)]
struct TurnInteractions {
    gate: Option<Arc<AdapterPermissionGate>>,
    computer_access_broker: Option<Arc<ComputerAccessBroker>>,
    ask_user_question_broker: Option<Arc<AskUserQuestionBroker>>,
    tool_names: Arc<Mutex<HashMap<u64, String>>>,
}

impl Default for TurnInteractions {
    fn default() -> Self {
        Self {
            gate: None,
            computer_access_broker: None,
            ask_user_question_broker: None,
            tool_names: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl TurnInteractions {
    async fn drain(&self, permission_owner_id: Option<u64>) {
        if let Some(gate) = self.gate.as_ref() {
            if let Some(owner_id) = permission_owner_id {
                gate.cancel_owner(owner_id).await;
            }
        }
        if let Some(broker) = self.computer_access_broker.as_ref() {
            broker.drain().await;
        }
        if let Some(broker) = self.ask_user_question_broker.as_ref() {
            broker.drain_turn().await;
        }
        // Background permissions keep their tool names for later AllowAlways.
        let ids = self
            .tool_names
            .lock()
            .await
            .keys()
            .copied()
            .collect::<Vec<_>>();
        for id in ids {
            let background = match &self.gate {
                Some(gate) => gate.request_is_background(id).await == Some(true),
                None => false,
            };
            if !background {
                self.tool_names.lock().await.remove(&id);
            }
        }
    }
}

/// Native audio uses the same permission and interaction owner as a chat turn,
/// while microphone controls remain outside the ordinary turn admission lane.
#[derive(Clone)]
pub(crate) struct RealtimeExecutionOwners {
    active_turn: ActiveTurnControl,
    turn_running: Arc<AtomicBool>,
    handoff: Arc<Mutex<()>>,
    interactions: TurnInteractions,
}
pub(crate) struct RealtimeExecutionOwner {
    active_turn: ActiveTurnControl,
    interactions: TurnInteractions,
    generation: u64,
    permission_owner_id: Option<u64>,
    cancel: CancellationToken,
    retire_gate: Mutex<()>,
    retired: AtomicBool,
    runner_completion: Arc<RealtimeRunnerCompletion>,
}
struct RealtimeRunnerCompletion {
    done: AtomicBool,
    notify: tokio::sync::Notify,
}
pub(crate) struct RealtimeRunnerGuard(Arc<RealtimeRunnerCompletion>);
impl Drop for RealtimeRunnerGuard {
    fn drop(&mut self) {
        self.0.done.store(true, Ordering::Release);
        self.0.notify.notify_waiters();
    }
}
impl RealtimeExecutionOwners {
    pub(crate) fn begin(&self, session_id: &str) -> Result<Arc<RealtimeExecutionOwner>, String> {
        // A busy ordinary callback is rejected; do not wait while the same
        // connection may be needed to answer that callback's permission request.
        let _handoff = self
            .handoff
            .try_lock()
            .map_err(|_| "a session transition is active")?;
        if self.turn_running.load(Ordering::SeqCst)
            || self.active_turn.cancellation_target(None).is_some()
        {
            return Err("a conversation execution is already active".into());
        }
        if let Some(gate) = self.active_turn.gate() {
            gate.set_session_id(Some(session_id.into()));
        }
        let (generation, cancel) = self.active_turn.begin(None);
        let permission_owner_id = self.active_turn.permission_owner_id(generation);
        Ok(Arc::new(RealtimeExecutionOwner {
            active_turn: self.active_turn.clone(),
            interactions: self.interactions.clone(),
            generation,
            permission_owner_id,
            cancel,
            retire_gate: Mutex::new(()),
            retired: AtomicBool::new(false),
            runner_completion: Arc::new(RealtimeRunnerCompletion {
                done: AtomicBool::new(true),
                notify: tokio::sync::Notify::new(),
            }),
        }))
    }
}
impl RealtimeExecutionOwner {
    pub(crate) fn reserve_runner(&self) -> RealtimeRunnerGuard {
        self.runner_completion.done.store(false, Ordering::Release);
        RealtimeRunnerGuard(self.runner_completion.clone())
    }
    pub(crate) fn cancellation_token(&self) -> CancellationToken {
        self.cancel.clone()
    }
    pub(crate) async fn cancel_permissions(&self) {
        if let (Some(gate), Some(owner)) = (&self.interactions.gate, self.permission_owner_id) {
            let cancelled = gate.cancel_owner(owner).await;
            let mut tool_names = self.interactions.tool_names.lock().await;
            for request_id in cancelled {
                tool_names.remove(&request_id);
            }
        }
    }
    pub(crate) async fn retire(&self) {
        let _retire = self.retire_gate.lock().await;
        if self.retired.load(Ordering::Acquire) {
            return;
        }
        self.cancel.cancel();
        self.cancel_permissions().await;
        loop {
            let done = self.runner_completion.notify.notified();
            tokio::pin!(done);
            done.as_mut().enable();
            if self.runner_completion.done.load(Ordering::Acquire) {
                break;
            }
            done.await;
        }
        if let Some(broker) = &self.interactions.ask_user_question_broker {
            broker.cancel_closed().await;
        }
        if let Some(broker) = &self.interactions.computer_access_broker {
            broker.cancel_closed().await;
        }
        self.active_turn.finish(self.generation);
        self.retired.store(true, Ordering::Release);
    }
}
impl Drop for RealtimeExecutionOwner {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.active_turn.finish(self.generation);
    }
}

/// Interaction cleanup and owner retirement are one handoff. A cancellation
/// can await publication/resolution callbacks while the driver finishes; its
/// owned interaction cleanup must complete before the next owner starts.
async fn finish_turn(
    active_turn: &ActiveTurnControl,
    generation: u64,
    interactions: &TurnInteractions,
    turn_handoff: &Arc<Mutex<()>>,
) {
    let _handoff = turn_handoff.lock().await;
    if active_turn.owns_generation(generation) {
        interactions
            .drain(active_turn.permission_owner_id(generation))
            .await;
        active_turn.finish(generation);
    }
}

async fn begin_owned_turn(
    active_turn: &ActiveTurnControl,
    driver: &Arc<dyn TurnDriver>,
    turn_id: Option<u64>,
) -> (u64, CancellationToken) {
    if let Some(gate) = active_turn.gate() {
        gate.set_session_id(driver.current_session_id().await);
    }
    active_turn.begin(turn_id)
}

impl ActiveTurnControl {
    fn gate(&self) -> Option<Arc<AdapterPermissionGate>> {
        self.permission_gate
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .and_then(Weak::upgrade)
    }

    fn begin(&self, turn_id: Option<u64>) -> (u64, CancellationToken) {
        self.begin_with_session(turn_id, None)
    }

    fn begin_with_session(
        &self,
        turn_id: Option<u64>,
        session_id: Option<String>,
    ) -> (u64, CancellationToken) {
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = CancellationToken::new();
        let previous = self
            .owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .replace(ActiveTurnOwner {
                generation,
                turn_id,
                cancel: cancel.clone(),
                terminal: false,
                permission_owner_id: self
                    .gate()
                    .map(|gate| gate.begin_main_turn(session_id, turn_id)),
            });
        // A scheduled execution may replace a native owner without entering
        // the ordinary command lane. Signal it before it can keep the SDK
        // turn gate or accept another native permission/input.
        if let Some(previous) = previous {
            previous.cancel.cancel();
            if let (Some(gate), Some(owner)) = (self.gate(), previous.permission_owner_id) {
                gate.end_main_turn(owner);
            }
        }
        (generation, cancel)
    }

    fn finish(&self, generation: u64) {
        let mut owner = self
            .owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if owner
            .as_ref()
            .is_some_and(|active| active.generation == generation)
        {
            let permission_owner_id = owner.as_ref().and_then(|owner| owner.permission_owner_id);
            *owner = None;
            if let (Some(gate), Some(id)) = (self.gate(), permission_owner_id) {
                gate.end_main_turn(id);
            }
        }
    }

    fn permission_owner_id(&self, generation: u64) -> Option<u64> {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .filter(|owner| owner.generation == generation)
            .and_then(|owner| owner.permission_owner_id)
    }

    fn accepts_permission_owner(&self, permission_owner_id: Option<u64>) -> bool {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .is_some_and(|owner| {
                !owner.terminal
                    && !owner.cancel.is_cancelled()
                    && permission_owner_id.is_some()
                    && owner.permission_owner_id == permission_owner_id
            })
    }

    fn with_accepted_permission_owner(
        &self,
        permission_owner_id: Option<u64>,
        send: impl FnOnce(),
    ) {
        let owner = self
            .owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if owner.as_ref().is_some_and(|owner| {
            !owner.terminal
                && !owner.cancel.is_cancelled()
                && permission_owner_id.is_some()
                && owner.permission_owner_id == permission_owner_id
        }) {
            send();
        }
    }

    fn owns_generation(&self, generation: u64) -> bool {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .is_some_and(|owner| owner.generation == generation)
    }

    fn cancellation_target(&self, turn_id: Option<u64>) -> Option<(u64, CancellationToken)> {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .filter(|active| !active.terminal && (turn_id.is_none() || active.turn_id == turn_id))
            .map(|active| (active.generation, active.cancel.clone()))
    }

    fn cancel(&self, turn_id: Option<u64>) -> bool {
        let token = {
            let owner = self
                .owner
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            owner.as_ref().and_then(|active| {
                (!active.terminal && (turn_id.is_none() || active.turn_id == turn_id))
                    .then(|| active.cancel.clone())
            })
        };
        if let Some(token) = token {
            token.cancel();
            true
        } else {
            false
        }
    }

    #[cfg(test)]
    fn is_active(&self) -> bool {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .is_some()
    }

    fn accepts_turn_events(&self) -> bool {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .is_some_and(|owner| !owner.terminal)
    }

    /// Atomically closes the event stream while retaining the active slot until
    /// the driver future naturally returns. Returns whether cancellation had
    /// already been requested so the terminal outcome can be normalized.
    fn begin_terminal(&self) -> Option<bool> {
        let mut owner = self
            .owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let owner = owner.as_mut()?;
        if owner.terminal {
            return None;
        }
        owner.terminal = true;
        Some(owner.cancel.is_cancelled())
    }

    fn accepts_interactions(&self) -> bool {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .is_some_and(|owner| !owner.terminal && !owner.cancel.is_cancelled())
    }

    /// Run `action` while holding the turn-owner lock only when interactive
    /// requests are still accepted. This is the linearization point shared by
    /// prompt emission and cancellation: once `cancel` or `begin_terminal`
    /// wins the lock, no later permission/question request can reach a client.
    fn with_accepted_interaction(&self, action: impl FnOnce()) -> bool {
        let owner = self
            .owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if owner
            .as_ref()
            .is_some_and(|owner| !owner.terminal && !owner.cancel.is_cancelled())
        {
            action();
            true
        } else {
            false
        }
    }

    fn turn_id(&self) -> Option<u64> {
        self.owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .and_then(|owner| owner.turn_id)
    }

    fn clear(&self) {
        let owner = self
            .owner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .take();
        if let Some(owner) = owner {
            owner.cancel.cancel();
            if let (Some(gate), Some(id)) = (self.gate(), owner.permission_owner_id) {
                gate.end_main_turn(id);
            }
        }
    }
}

impl Default for BridgeConnection {
    fn default() -> Self {
        Self::new()
    }
}

/// Build a `Next`-priority main-thread [`QueuedCommand`] for a user prompt that
/// arrived while a turn was in flight (twin of claude-code's `enqueue` defaulting
/// a direct prompt to `'next'`). `agent_id` is `None` (main thread) so the
/// between-turn drain picks it up.
fn projection_from_units(units: Vec<u16>) -> Utf16JsonProjection {
    Utf16JsonProjection::root_string(String::from_utf16_lossy(&units), units)
        .expect("display is derived from the exact UTF-16 units")
}

fn prefixed_source_text(prefix: &str, source: &Utf16JsonProjection) -> Utf16JsonProjection {
    let mut units: Vec<u16> = prefix.encode_utf16().collect();
    units.extend(
        source
            .string_units("")
            .expect("slash parse failure input is a root string"),
    );
    projection_from_units(units)
}

fn join_source_text(values: &[Utf16JsonProjection]) -> Utf16JsonProjection {
    let mut units = Vec::new();
    for (index, value) in values.iter().enumerate() {
        if index > 0 {
            units.push(b'\n' as u16);
        }
        units.extend(
            value
                .string_units("")
                .expect("queued prompt input is a root string"),
        );
    }
    projection_from_units(units)
}

fn text_object_projection(text: Utf16JsonProjection) -> Utf16JsonProjection {
    Utf16JsonProjection::object(vec![("text".to_owned(), text)])
        .expect("generated command result has a unique text member")
}

fn mod_command_line(
    command: &Utf16JsonProjection,
    args: &Utf16JsonProjection,
) -> Result<Utf16JsonProjection, Utf16JsonProjection> {
    let Some(command_units) = command.string_units("") else {
        return Err("command name must be a string".into());
    };
    let Some(args_units) = args.string_units("") else {
        return Err("command arguments must be a string".into());
    };
    let mut units = Vec::with_capacity(1 + command_units.len() + args_units.len() + 1);
    units.push(b'/' as u16);
    units.extend(command_units);
    if !args_units.is_empty() {
        units.push(b' ' as u16);
        units.extend(args_units);
    }
    Ok(projection_from_units(units))
}

fn prompt_command(text: Utf16JsonProjection) -> QueuedCommand {
    // Process-unique monotonic counter — the drain loop removes consumed
    // commands by uuid, so each queued prompt needs a distinct id.
    static SEQ: AtomicU64 = AtomicU64::new(0);
    QueuedCommand {
        scheduled_task_id: None,
        scheduled_fire_id: None,
        uuid: format!("prompt-{}", SEQ.fetch_add(1, Ordering::Relaxed)),
        content: QueuedCommandContent::UserInput { text },
        priority: QueuePriority::Next,
        queued_at: std::time::SystemTime::now(),
        source: QueueSource::PromptInput,
        agent_id: None,
        skip_slash_commands: false,
        is_meta: false,
    }
}

enum SlashAdmission {
    Owned((u64, CancellationToken)),
    Queued(QueuedCommand),
}

enum PromptSeedAdmission {
    Owned(
        (
            u64,
            CancellationToken,
            Vec<ImageRefDto>,
            Option<Vec<orchestrator::QueuedPromptInput>>,
        ),
    ),
    Queued(QueuedCommand),
    BusyScheduled,
    Refused,
}

struct PendingModCommand {
    plugin: String,
    settle: tokio::sync::oneshot::Sender<Result<Utf16JsonProjection, Utf16JsonProjection>>,
}

type PendingModCommands = Arc<StdMutex<HashMap<String, PendingModCommand>>>;

struct PendingModPrompt {
    plugin: String,
    as_user: bool,
    settle: tokio::sync::oneshot::Sender<Result<Utf16JsonProjection, String>>,
}

type PendingModPrompts = Arc<StdMutex<HashMap<String, PendingModPrompt>>>;

#[cfg(test)]
#[derive(Default)]
struct ModQueueEnqueuePause {
    reached: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

#[cfg(test)]
impl ModQueueEnqueuePause {
    async fn pause(&self) {
        self.reached.notify_one();
        self.release.notified().await;
    }
}

struct BridgeModCommandQueue {
    queue: Arc<MessageQueueManager>,
    pending: PendingModCommands,
    prompts: PendingModPrompts,
    policy_helper_refusal: Option<harness_runtime::desktop::PolicyHelperRefusalProbe>,
    #[cfg(test)]
    before_enqueue: Option<Arc<ModQueueEnqueuePause>>,
}

impl BridgeModCommandQueue {
    #[cfg(test)]
    async fn pause_before_enqueue(&self) {
        if let Some(pause) = &self.before_enqueue {
            pause.pause().await;
        }
    }
}

#[async_trait]
impl command_api::ModCommandQueue for BridgeModCommandQueue {
    async fn enqueue(
        &self,
        plugin: &str,
        command: Utf16JsonProjection,
        args: Utf16JsonProjection,
    ) -> Result<Utf16JsonProjection, Utf16JsonProjection> {
        let text = mod_command_line(&command, &args)?;
        let mut queued = prompt_command(text);
        queued.uuid = format!("mod-command-{}", uuid::Uuid::new_v4());
        queued.source = QueueSource::Plugin;
        queued.priority = QueuePriority::Later;
        queued.is_meta = true;
        let (settle, receive) = tokio::sync::oneshot::channel();
        let uuid = queued.uuid.clone();
        let publish = || {
            self.pending.lock().unwrap().insert(
                uuid.clone(),
                PendingModCommand {
                    plugin: plugin.to_owned(),
                    settle,
                },
            );
        };
        let admitted = match &self.policy_helper_refusal {
            Some(probe) => probe.with_not_refused(publish),
            None => {
                publish();
                Some(())
            }
        };
        if admitted.is_none() {
            let error = self
                .policy_helper_refusal
                .as_ref()
                .and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
                .map(|error| BridgeConnection::policy_refusal_projection(&error))
                .unwrap_or_else(|| Utf16JsonProjection::from("policy helper refused new work"));
            return Err(error);
        }
        #[cfg(test)]
        self.pause_before_enqueue().await;
        self.queue.enqueue(queued).await;
        if let Some(error) = self
            .policy_helper_refusal
            .as_ref()
            .and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
        {
            let error = BridgeConnection::policy_refusal_projection(&error);
            let pending = self.pending.lock().unwrap().remove(&uuid);
            // The refusal observer may already have removed and settled this
            // pending entry while queue publication was in flight. It could not
            // remove the not-yet-enqueued UUID, so always retire the late queue
            // insertion even when there is no map entry left.
            self.queue
                .remove(std::slice::from_ref(&uuid), "policy helper refusal")
                .await;
            if let Some(pending) = pending {
                let _ = pending.settle.send(Err(error));
            }
        }
        receive
            .await
            .map_err(|_| Utf16JsonProjection::from("the command did not run"))?
    }

    async fn enqueue_prompt(
        &self,
        plugin: &str,
        text: Utf16JsonProjection,
        as_user: bool,
    ) -> Result<Utf16JsonProjection, String> {
        let mut queued = prompt_command(text);
        queued.uuid = format!("mod-prompt-{}", uuid::Uuid::new_v4());
        queued.source = QueueSource::Plugin;
        queued.priority = QueuePriority::Later;
        queued.is_meta = !as_user;
        let (settle, receive) = tokio::sync::oneshot::channel();
        let uuid = queued.uuid.clone();
        let publish = || {
            self.prompts.lock().unwrap().insert(
                uuid.clone(),
                PendingModPrompt {
                    plugin: plugin.to_owned(),
                    as_user,
                    settle,
                },
            );
        };
        let admitted = match &self.policy_helper_refusal {
            Some(probe) => probe.with_not_refused(publish),
            None => {
                publish();
                Some(())
            }
        };
        if admitted.is_none() {
            return Err("policy helper refused new work".to_owned());
        }
        #[cfg(test)]
        self.pause_before_enqueue().await;
        self.queue.enqueue(queued).await;
        if self
            .policy_helper_refusal
            .as_ref()
            .is_some_and(|probe| probe.current().is_some())
        {
            let pending = { self.prompts.lock().unwrap().remove(&uuid) };
            // As with command results, the observer can settle the pending map
            // before the awaited queue insertion becomes visible. Remove the
            // UUID unconditionally, and never hold the std mutex over this await.
            self.queue
                .remove(std::slice::from_ref(&uuid), "policy helper refusal")
                .await;
            if let Some(pending) = pending {
                let _ = pending
                    .settle
                    .send(Err("policy helper refused new work".to_owned()));
            }
        }
        receive
            .await
            .map_err(|_| "the prompt did not run".to_owned())?
    }
}

#[derive(Clone)]
struct ModQueueDrain {
    pending: PendingModCommands,
    prompts: PendingModPrompts,
    router: Option<Arc<dyn CommandRouter>>,
    events: Arc<dyn ClientEventSink>,
    policy_helper_refusal: Option<harness_runtime::desktop::PolicyHelperRefusalProbe>,
    queue: Arc<MessageQueueManager>,
    driver: Option<Arc<dyn TurnDriver>>,
    loop_runtime: Arc<tool_cron::LoopRuntime>,
    transition_active: Arc<AtomicBool>,
    compact_work: Arc<CompactWork>,
}

struct BridgeSlashOwnerContext {
    driver: Arc<dyn TurnDriver>,
    active_turn: ActiveTurnControl,
    interactions: TurnInteractions,
    queue: Arc<MessageQueueManager>,
    queued_prompt_payloads: QueuedPromptPayloads,
    loop_runtime: Arc<tool_cron::LoopRuntime>,
    turn_handoff: Arc<tokio::sync::Mutex<()>>,
    turn_running: Arc<AtomicBool>,
    mod_drain: ModQueueDrain,
    task_notification_registry:
        Option<Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>>,
}

struct QueuedModTurn {
    prompt: Utf16JsonProjection,
    prompt_inputs: Option<Vec<orchestrator::QueuedPromptInput>>,
    as_user: bool,
    origin: serde_json::Value,
    generation: u64,
    cancel: CancellationToken,
    owns_generation: bool,
}

async fn emit_slash_terminal_failure(
    sink: &dyn ClientEventSink,
    turn_id: Option<u64>,
    display: ClientTextDto,
) {
    let Some(turn_id) = turn_id else {
        return;
    };
    sink.emit(ClientEvent::SlashCommandResult {
        turn_id: Some(turn_id),
        display,
        is_error: true,
    })
    .await;
}

fn slash_dispatch_abort_display(
    cancellation: &CancellationToken,
    refusal_probe: Option<&harness_runtime::desktop::PolicyHelperRefusalProbe>,
) -> Option<ClientTextDto> {
    if let Some(error) =
        refusal_probe.and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
    {
        let projection = BridgeConnection::policy_refusal_projection(&error);
        return Some(
            ClientTextDto::from_projection(&projection)
                .expect("policy refusal display is a root string"),
        );
    }
    cancellation
        .is_cancelled()
        .then(|| "Slash command was cancelled before entering the model.".into())
}

fn skill_prompt_inputs(
    command: Utf16JsonProjection,
    body: Utf16JsonProjection,
    hook_messages: Vec<Utf16JsonProjection>,
    skill: Option<lingxi_core::host::SlashSkillIdentity>,
) -> Vec<orchestrator::QueuedPromptInput> {
    orchestrator::skill_prompt_inputs(command, body, hook_messages, skill)
}

fn slash_image_sources(images: Vec<ImageRefDto>) -> Vec<lingxi_core::types::ImageSource> {
    images
        .into_iter()
        .map(|image| lingxi_core::types::ImageSource::Base64 {
            media_type: image.media_type,
            data: image.base64,
        })
        .collect()
}

struct TransitionScope(Arc<AtomicBool>);

impl TransitionScope {
    fn begin(flag: &Arc<AtomicBool>) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(flag.clone())
    }
}

impl Drop for TransitionScope {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Snapshot a text-only batch under the same handoff that publishes complete
/// queued prompts and cancels their identities. Taking metadata and queue
/// snapshots separately lets a newly published attachment slip into a text batch.
async fn batchable_prompt_snapshot(
    queue: &Arc<MessageQueueManager>,
    queued_prompt_payloads: &QueuedPromptPayloads,
    turn_handoff: &Arc<tokio::sync::Mutex<()>>,
) -> Vec<QueuedCommand> {
    let _handoff = turn_handoff.lock().await;
    let snapshot = queue.snapshot().await;
    let queued_ids = snapshot
        .iter()
        .map(|command| command.uuid.as_str())
        .collect::<HashSet<_>>();
    let payload_ids = {
        let mut payloads = queued_prompt_payloads.lock().await;
        // Text-only prompts may be consumed by the engine's mid-turn drain.
        // Their tracing metadata has the same lifetime as the queued input.
        payloads.retain(|id, _| queued_ids.contains(id.as_str()));
        payloads
            .iter()
            .filter(|(_, payload)| payload.requires_distinct_turn())
            .map(|(id, _)| id.clone())
            .collect::<HashSet<_>>()
    };
    if queue
        .peek(|c| c.is_main_thread())
        .await
        .is_some_and(|head| {
            head.source != QueueSource::Plugin
                && !head.is_slash_command()
                && !payload_ids.contains(&head.uuid)
        })
    {
        queue
            .snapshot()
            .await
            .into_iter()
            .filter(|c| {
                c.is_main_thread()
                    && c.source != QueueSource::Plugin
                    && !c.is_slash_command()
                    && !payload_ids.contains(&c.uuid)
            })
            .collect()
    } else {
        Vec::new()
    }
}

async fn stop_loop_for_session_transition_parts(
    queue: &Arc<MessageQueueManager>,
    driver: Option<&Arc<dyn TurnDriver>>,
    pending_commands: &PendingModCommands,
    pending_prompts: &PendingModPrompts,
    loop_runtime: &Arc<tool_cron::LoopRuntime>,
) {
    if let Some(driver) = driver {
        driver.stop_dynamic_loop().await;
    }
    let queued: Vec<_> = queue
        .snapshot()
        .await
        .into_iter()
        .filter(|command| {
            command.source == QueueSource::Plugin
                || command.source == QueueSource::Cron && command.uuid.starts_with("loop-wakeup-")
        })
        .map(|command| command.uuid)
        .collect();
    for id in &queued {
        if let Some(pending) = pending_commands.lock().unwrap().remove(id) {
            let _ = pending.settle.send(Err(
                "the command was removed from the queue before it ran".into(),
            ));
        }
        if let Some(pending) = pending_prompts.lock().unwrap().remove(id) {
            let dropped = Utf16JsonProjection::object(vec![(
                "drop".to_owned(),
                "the prompt was removed from the queue before it ran".into(),
            )])
            .expect("generated prompt result has a unique member");
            let _ = pending.settle.send(Ok(dropped));
        }
    }
    queue.remove(&queued, "conversation replaced").await;
    loop_runtime.reset();
}

async fn dispatch_queued_bridge_slash(
    raw: Utf16JsonProjection,
    images: Vec<ImageRefDto>,
    turn_id: Option<u64>,
    generation: u64,
    cancellation: CancellationToken,
    mod_drain: &ModQueueDrain,
) -> Option<QueuedModTurn> {
    if let Some(display) =
        slash_dispatch_abort_display(&cancellation, mod_drain.policy_helper_refusal.as_ref())
    {
        emit_slash_terminal_failure(mod_drain.events.as_ref(), turn_id, display).await;
        return None;
    }
    let parsed = command_api::parser::parse_slash_command(&raw);
    let is_compact = parsed.as_ref().is_some_and(|parsed| {
        crate::router::source_text_eq_ascii_ignore_case(&parsed.name, "compact")
    });
    let _compact_work = if is_compact {
        let Some(work) = mod_drain.compact_work.begin(cancellation.clone()) else {
            emit_slash_terminal_failure(
                mod_drain.events.as_ref(),
                turn_id,
                "Compaction canceled.".into(),
            )
            .await;
            return None;
        };
        Some(work)
    } else {
        None
    };
    let changes_session = parsed.as_ref().is_some_and(|parsed| {
        ["clear", "new", "reset"]
            .iter()
            .any(|name| crate::router::source_text_eq_ascii_ignore_case(&parsed.name, name))
    });
    let _transition = changes_session.then(|| TransitionScope::begin(&mod_drain.transition_active));
    if changes_session {
        stop_loop_for_session_transition_parts(
            &mod_drain.queue,
            mod_drain.driver.as_ref(),
            &mod_drain.pending,
            &mod_drain.prompts,
            &mod_drain.loop_runtime,
        )
        .await;
    }
    if let Some(display) =
        slash_dispatch_abort_display(&cancellation, mod_drain.policy_helper_refusal.as_ref())
    {
        emit_slash_terminal_failure(mod_drain.events.as_ref(), turn_id, display).await;
        return None;
    }
    if is_compact {
        mod_drain.loop_runtime.reset_autonomous_loop_delivered();
    }
    let Some(router) = mod_drain.router.as_ref() else {
        let message = "no slash-command dispatcher wired";
        mod_drain
            .events
            .emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message: message.into(),
            })
            .await;
        emit_slash_terminal_failure(mod_drain.events.as_ref(), turn_id, message.into()).await;
        return None;
    };
    let context = command_api::ModCommandRunContext {
        origin: serde_json::json!({"kind":"bridge"}),
        is_fullscreen: false,
        columns: 80,
    };
    let outcome = command_api::with_mod_command_context(
        context,
        router.dispatch_slash(raw.clone(), cancellation.clone()),
    )
    .await;
    if let Some(display) =
        slash_dispatch_abort_display(&cancellation, mod_drain.policy_helper_refusal.as_ref())
    {
        emit_slash_terminal_failure(mod_drain.events.as_ref(), turn_id, display).await;
        return None;
    }
    drop(_transition);
    let authority_events = outcome
        .as_ref()
        .map(|outcome| outcome.authority_events.clone())
        .unwrap_or_default();
    let result = outcome.map(|outcome| outcome.result);
    let turn = match result {
        Some(lingxi_core::host::SlashDispatchResult::RunAsTurn { prompt }) => Some(QueuedModTurn {
            prompt: Utf16JsonProjection::from(""),
            prompt_inputs: Some(vec![orchestrator::QueuedPromptInput {
                text: prompt,
                images: slash_image_sources(images),
                ..Default::default()
            }]),
            as_user: false,
            origin: serde_json::json!({"kind":"bridge"}),
            generation,
            cancel: cancellation.clone(),
            owns_generation: true,
        }),
        Some(lingxi_core::host::SlashDispatchResult::RunSkillAsTurn {
            command,
            body,
            hook_messages,
            skill,
        }) => {
            let mut prompt_inputs = skill_prompt_inputs(command, body, hook_messages, skill);
            if let Some(first) = prompt_inputs.first_mut() {
                first.images.extend(slash_image_sources(images));
            }
            Some(QueuedModTurn {
                prompt: Utf16JsonProjection::from(""),
                prompt_inputs: Some(prompt_inputs),
                as_user: false,
                origin: serde_json::json!({"kind":"bridge"}),
                generation,
                cancel: cancellation.clone(),
                owns_generation: true,
            })
        }
        Some(lingxi_core::host::SlashDispatchResult::Handled { display }) => {
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id,
                    display: ClientTextDto::from_projection(&display)
                        .expect("slash display is a root string"),
                    is_error: false,
                })
                .await;
            None
        }
        Some(lingxi_core::host::SlashDispatchResult::Failed { diagnostic }) => {
            let display = crate::router::slash_failure_display(&diagnostic);
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id,
                    display: ClientTextDto::from_projection(&display)
                        .expect("slash failure display is a root string"),
                    is_error: true,
                })
                .await;
            None
        }
        Some(lingxi_core::host::SlashDispatchResult::Unknown { display, .. }) => {
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id,
                    display: ClientTextDto::from_projection(&display)
                        .expect("slash display is a root string"),
                    is_error: true,
                })
                .await;
            None
        }
        Some(lingxi_core::host::SlashDispatchResult::ParseFailure { .. }) => {
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id,
                    display: "Commands are in the form /command [args]".into(),
                    is_error: true,
                })
                .await;
            None
        }
        Some(lingxi_core::host::SlashDispatchResult::NotASlashCommand) => {
            let mut units = "not a slash command: ".encode_utf16().collect::<Vec<_>>();
            units.extend(raw.string_units("").unwrap_or_default());
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id,
                    display: ClientTextDto::from_code_units(units),
                    is_error: true,
                })
                .await;
            None
        }
        None => None,
    };
    for event in authority_events {
        mod_drain.events.emit(event).await;
    }
    turn
}

async fn run_owned_bridge_slash(
    raw: Utf16JsonProjection,
    images: Vec<ImageRefDto>,
    turn_id: Option<u64>,
    generation: u64,
    cancellation: CancellationToken,
    owner: BridgeSlashOwnerContext,
    trace_context: Option<telemetry::otel::SerializedTraceContext>,
) {
    telemetry::otel::with_trace_context_future(trace_context.as_ref(), async {
        let dispatch_was_cancelled = cancellation.is_cancelled()
            || owner
                .mod_drain
                .policy_helper_refusal
                .as_ref()
                .is_some_and(|probe| probe.current().is_some());
        if !dispatch_was_cancelled {
            if let Some(registry) = &owner.task_notification_registry {
                registry.update_shell_session_activity(true, true, true);
            }
            if let Some(units) = raw.string_units("") {
                if let Ok(submission) = String::from_utf16(&units) {
                    owner
                        .driver
                        .record_prompt_suggestion_submission(&submission)
                        .await;
                }
            }
            if let Some(router) = &owner.mod_drain.router {
                router.stop_realtime_audio().await;
            }
        }
        let result = dispatch_queued_bridge_slash(
            raw,
            images,
            turn_id,
            generation,
            cancellation,
            &owner.mod_drain,
        )
        .await;
        if let Some(gate) = owner.active_turn.gate() {
            gate.set_session_id(owner.driver.current_session_id().await);
        }
        if let Some(turn) = result {
            drive_queued_mod_turn(&owner.driver, turn).await;
        }
        finish_turn(
            &owner.active_turn,
            generation,
            &owner.interactions,
            &owner.turn_handoff,
        )
        .await;
    })
    .await;
    // Queued inputs restore their own parents. The seed request must not
    // become the parent of unrelated follow-up turns.
    loop {
        if owner
            .mod_drain
            .policy_helper_refusal
            .as_ref()
            .is_some_and(|probe| probe.current().is_some())
        {
            let _handoff = owner.turn_handoff.lock().await;
            owner.turn_running.store(false, Ordering::SeqCst);
            break;
        }
        drain_main_thread(
            &owner.driver,
            &owner.queue,
            &owner.loop_runtime,
            &owner.active_turn,
            &owner.interactions,
            &owner.queued_prompt_payloads,
            &owner.turn_handoff,
            Some(&owner.mod_drain),
        )
        .await;
        let _handoff = owner.turn_handoff.lock().await;
        owner.turn_running.store(false, Ordering::SeqCst);
        if owner
            .mod_drain
            .policy_helper_refusal
            .as_ref()
            .is_some_and(|probe| probe.current().is_some())
        {
            break;
        }
        if owner.queue.has_main_thread_commands().await
            && owner
                .turn_running
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            continue;
        }
        break;
    }
}

async fn begin_plugin_turn_if_not_refused(
    active_turn: &ActiveTurnControl,
    driver: &Arc<dyn TurnDriver>,
    turn_handoff: &Arc<tokio::sync::Mutex<()>>,
    transition_owns_handoff: bool,
    refusal: Option<&harness_runtime::desktop::PolicyHelperRefusalProbe>,
) -> Option<(u64, CancellationToken, bool)> {
    if let Some(gate) = active_turn.gate() {
        gate.set_session_id(driver.current_session_id().await);
    }
    let begin = || {
        if transition_owns_handoff {
            if let Some((generation, cancellation)) = active_turn.cancellation_target(None) {
                return Some((generation, cancellation, false));
            }
        }
        let (generation, cancellation) = active_turn.begin(None);
        Some((generation, cancellation, true))
    };
    let admitted = if transition_owns_handoff {
        match refusal {
            Some(probe) => probe.with_not_refused(begin),
            None => Some(begin()),
        }
    } else {
        let _handoff = turn_handoff.lock().await;
        match refusal {
            Some(probe) => probe.with_not_refused(begin),
            None => Some(begin()),
        }
    };
    admitted.flatten()
}

async fn fail_pending_mod_calls_on_refusal(
    mod_drain: &ModQueueDrain,
    refusal: &harness_runtime::desktop::PolicyHelperStartupError,
) {
    let message = BridgeConnection::policy_refusal_projection(refusal);
    let pending = std::mem::take(&mut *mod_drain.pending.lock().unwrap());
    let prompts = std::mem::take(&mut *mod_drain.prompts.lock().unwrap());
    let mut uuids = Vec::with_capacity(pending.len() + prompts.len());
    for (uuid, pending) in pending {
        uuids.push(uuid);
        let _ = pending.settle.send(Err(message.clone()));
    }
    for (uuid, pending) in prompts {
        uuids.push(uuid);
        let _ = pending
            .settle
            .send(Err("policy helper refused new work".to_owned()));
    }
    mod_drain
        .queue
        .remove(&uuids, "policy helper refusal")
        .await;
}

async fn run_queued_mod_command(
    command: &QueuedCommand,
    mod_drain: &ModQueueDrain,
    driver: &Arc<dyn TurnDriver>,
    active_turn: &ActiveTurnControl,
    turn_handoff: &Arc<tokio::sync::Mutex<()>>,
    transition_owns_handoff: bool,
) -> Option<QueuedModTurn> {
    let queued_prompt = mod_drain.prompts.lock().unwrap().remove(&command.uuid);
    if let Some(pending) = queued_prompt {
        let Some((generation, cancel, owns_generation)) = begin_plugin_turn_if_not_refused(
            active_turn,
            driver,
            turn_handoff,
            transition_owns_handoff,
            mod_drain.policy_helper_refusal.as_ref(),
        )
        .await
        else {
            let message = mod_drain
                .policy_helper_refusal
                .as_ref()
                .and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
                .map(|error| BridgeConnection::policy_refusal_projection(&error))
                .unwrap_or_else(|| Utf16JsonProjection::from("command was cancelled"));
            let _ = pending.settle.send(Err(message
                .string_at("")
                .map(str::to_owned)
                .unwrap_or_default()));
            return None;
        };
        let PendingModPrompt {
            plugin,
            as_user,
            settle,
        } = pending;
        let prompt = command
            .text_projection()
            .cloned()
            .unwrap_or_else(|| Utf16JsonProjection::from(""));
        let turn = QueuedModTurn {
            prompt: prompt.clone(),
            prompt_inputs: None,
            as_user,
            origin: if as_user {
                serde_json::json!({"kind":"plugin","name":plugin,"asUser":true})
            } else {
                serde_json::json!({"kind":"plugin","name":plugin})
            },
            generation,
            cancel,
            owns_generation,
        };
        if owns_generation {
            let _ = settle.send(Ok(text_object_projection(prompt)));
            return Some(turn);
        }
        drive_queued_mod_turn(driver, turn).await;
        let _ = settle.send(Ok(text_object_projection(prompt)));
        return None;
    }
    let pending = mod_drain.pending.lock().unwrap().remove(&command.uuid);
    let Some(PendingModCommand { plugin, settle }) = pending else {
        return None;
    };
    let Some(router) = mod_drain.router.as_ref() else {
        let _ = settle.send(Err("Mod command router is unavailable".into()));
        return None;
    };
    let Some((generation, cancel, owns_generation)) = begin_plugin_turn_if_not_refused(
        active_turn,
        driver,
        turn_handoff,
        transition_owns_handoff,
        mod_drain.policy_helper_refusal.as_ref(),
    )
    .await
    else {
        let error = mod_drain
            .policy_helper_refusal
            .as_ref()
            .and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
            .map(|error| BridgeConnection::policy_refusal_projection(&error))
            .unwrap_or_else(|| Utf16JsonProjection::from("command was cancelled"));
        let _ = settle.send(Err(error));
        return None;
    };
    let context = command_api::ModCommandRunContext {
        origin: serde_json::json!({"kind":"plugin","name":plugin}),
        is_fullscreen: false,
        columns: 80,
    };
    let (outcome, settlement) = command_api::with_mod_command_capture(
        context,
        router.dispatch_slash(
            command
                .text_projection()
                .cloned()
                .unwrap_or_else(|| Utf16JsonProjection::from("")),
            cancel.clone(),
        ),
    )
    .await;
    if cancel.is_cancelled()
        || mod_drain
            .policy_helper_refusal
            .as_ref()
            .is_some_and(|probe| probe.current().is_some())
    {
        let error = mod_drain
            .policy_helper_refusal
            .as_ref()
            .and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
            .map(|error| BridgeConnection::policy_refusal_projection(&error))
            .unwrap_or_else(|| Utf16JsonProjection::from("command was cancelled"));
        let _ = settle.send(Err(error));
        if owns_generation {
            active_turn.finish(generation);
        }
        return None;
    }
    let Some(outcome) = outcome else {
        let _ = settle.send(Err("Mod command dispatcher is unavailable".into()));
        if owns_generation {
            active_turn.finish(generation);
        }
        return None;
    };
    let mut queued_turn = None;
    let result = match outcome.result {
        lingxi_core::host::SlashDispatchResult::Handled { display } => {
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id: None,
                    display: ClientTextDto::from_projection(&display)
                        .expect("slash display is a root string"),
                    is_error: false,
                })
                .await;
            Ok(settlement.unwrap_or_else(|| text_object_projection(display)))
        }
        lingxi_core::host::SlashDispatchResult::Failed { diagnostic } => {
            let display = crate::router::slash_failure_display(&diagnostic);
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id: None,
                    display: ClientTextDto::from_projection(&display)
                        .expect("slash failure display is a root string"),
                    is_error: true,
                })
                .await;
            Err(diagnostic)
        }
        lingxi_core::host::SlashDispatchResult::RunAsTurn { prompt } => {
            queued_turn = Some(QueuedModTurn {
                prompt: Utf16JsonProjection::from(""),
                prompt_inputs: Some(vec![orchestrator::QueuedPromptInput {
                    text: prompt,
                    ..Default::default()
                }]),
                as_user: false,
                origin: serde_json::json!({"kind":"plugin","name":plugin}),
                generation,
                cancel: cancel.clone(),
                owns_generation,
            });
            Ok(Utf16JsonProjection::object(Vec::new())
                .expect("generated command result is an empty object"))
        }
        lingxi_core::host::SlashDispatchResult::RunSkillAsTurn {
            command,
            body,
            hook_messages,
            skill,
        } => {
            queued_turn = Some(QueuedModTurn {
                prompt: Utf16JsonProjection::from(""),
                prompt_inputs: Some(skill_prompt_inputs(command, body, hook_messages, skill)),
                as_user: false,
                origin: serde_json::json!({"kind":"plugin","name":plugin}),
                generation,
                cancel: cancel.clone(),
                owns_generation,
            });
            Ok(Utf16JsonProjection::object(Vec::new())
                .expect("generated command result is an empty object"))
        }
        lingxi_core::host::SlashDispatchResult::Unknown { display, .. } => {
            mod_drain
                .events
                .emit(ClientEvent::SlashCommandResult {
                    turn_id: None,
                    display: ClientTextDto::from_projection(&display)
                        .expect("slash display is a root string"),
                    is_error: true,
                })
                .await;
            Err(display)
        }
        lingxi_core::host::SlashDispatchResult::NotASlashCommand => {
            Err(format!("{plugin}: queued command was not a slash command").into())
        }
        lingxi_core::host::SlashDispatchResult::ParseFailure { input } => Err(
            prefixed_source_text("could not parse slash command ", &input),
        ),
    };
    for event in outcome.authority_events {
        mod_drain.events.emit(event).await;
    }
    if queued_turn
        .as_ref()
        .is_some_and(|turn| !turn.owns_generation)
    {
        drive_queued_mod_turn(
            driver,
            queued_turn.take().expect("borrowed turn is present"),
        )
        .await;
    }
    let _ = settle.send(result);
    if queued_turn.is_none() && owns_generation {
        active_turn.finish(generation);
    }
    queued_turn
}

async fn drive_queued_mod_turn(driver: &Arc<dyn TurnDriver>, turn: QueuedModTurn) {
    let QueuedModTurn {
        prompt,
        prompt_inputs,
        as_user,
        origin,
        cancel,
        ..
    } = turn;
    orchestrator::mod_prompt_origin::with_origin(origin, async move {
        if let Some(inputs) = prompt_inputs {
            let human = orchestrator::native_user_message_source::queued_turn_authority()
                .unwrap_or_else(|| inputs.iter().any(|input| !input.is_meta));
            let run = driver.run_queued_batch(inputs, cancel);
            if human {
                orchestrator::native_user_message_source::with_source(
                    orchestrator::native_user_message_source::human(),
                    run,
                )
                .await;
            } else {
                run.await;
            }
        } else {
            driver.run_queued_turn(prompt, as_user, cancel).await;
        }
    })
    .await;
}

/// Drain every queued MAIN-THREAD prompt as a follow-up turn, coalescing
/// consecutive prompts into one turn (twin of `joinPromptValues` /
/// `drainCommandQueue`). Runs until no main-thread command remains.
async fn drain_main_thread(
    driver: &Arc<dyn TurnDriver>,
    queue: &Arc<MessageQueueManager>,
    loop_runtime: &Arc<tool_cron::LoopRuntime>,
    active_turn: &ActiveTurnControl,
    interactions: &TurnInteractions,
    queued_prompt_payloads: &QueuedPromptPayloads,
    turn_handoff: &Arc<tokio::sync::Mutex<()>>,
    mod_drain: Option<&ModQueueDrain>,
) {
    loop {
        if mod_drain
            .and_then(|drain| drain.policy_helper_refusal.as_ref())
            .is_some_and(|probe| probe.current().is_some())
        {
            break;
        }
        // Native hJe selects the head by priority, then Rr collects compatible
        // messages in insertion order. Each retains its own origin in the batch.
        let batch = batchable_prompt_snapshot(queue, queued_prompt_payloads, turn_handoff).await;
        let Some((joined, mut consumed)) = join_prompt_values(&batch) else {
            // No batchable (non-slash) prompt left. Pop the next main-thread
            // command and, if it carries prompt text (e.g. a slash command typed
            // mid-turn), run it as its own follow-up turn — IDENTICAL to how the
            // idle SendPrompt path handles the same input — so it is never
            // silently dropped. Text-less commands (bare notifications) are just
            // consumed. (claude-code keeps queued slash commands and routes them
            // post-turn; running it here is the bridge's faithful equivalent
            // since the idle path also runs slash text through run_turn.)
            // Claim metadata-bearing input and its cancellation owner under
            // the same handoff used by queued cancellation. There is no gap
            // where an ID belongs to neither the queue nor an active turn.
            let (command, payload, owned_turn) = {
                let _handoff = turn_handoff.lock().await;
                let command = queue.dequeue_main_thread().await;
                let payload = match command.as_ref() {
                    Some(command) => queued_prompt_payloads.lock().await.remove(&command.uuid),
                    None => None,
                };
                let owned_turn = if command.as_ref().is_some_and(|command| {
                    command.source != QueueSource::Plugin
                        && (payload.is_some()
                            || command
                                .text_projection()
                                .and_then(|text| text.string_units(""))
                                .is_some_and(|units| !units.is_empty()))
                }) {
                    Some(
                        begin_owned_turn(
                            active_turn,
                            driver,
                            payload.as_ref().and_then(|payload| payload.turn_id),
                        )
                        .await,
                    )
                } else {
                    None
                };
                (command, payload, owned_turn)
            };
            match command {
                Some(cmd) => {
                    let goal_proposal = cmd.uuid.starts_with("goal-proposal:");
                    if goal_proposal
                        || (cmd.source == QueueSource::PromptInput && cmd.is_slash_command())
                    {
                        let (generation, cancel) =
                            owned_turn.expect("claimed raw slash command owns a turn");
                        if goal_proposal && !driver.claim_goal_proposal(&cmd.uuid).await {
                            finish_turn(active_turn, generation, interactions, turn_handoff).await;
                            continue;
                        }
                        let goal_origin = goal_proposal.then(|| {
                            serde_json::json!({"kind": if cmd.source == QueueSource::TaskCompletion {
                                "task-notification"
                            } else {
                                "auto-continuation"
                            }})
                        });
                        let raw = cmd
                            .text_projection()
                            .cloned()
                            .expect("raw queued slash retains exact UTF-16 source");
                        let turn_id = payload.as_ref().and_then(|payload| payload.turn_id);
                        let images = payload
                            .as_ref()
                            .map(|payload| payload.images.clone())
                            .unwrap_or_default();
                        let trace_context = payload
                            .as_ref()
                            .and_then(|payload| payload.trace_context.clone());
                        telemetry::otel::with_trace_context_future(trace_context.as_ref(), async {
                            let turn = if goal_proposal && !cmd.is_slash_command() {
                                Some(QueuedModTurn {
                                    prompt: raw.clone(),
                                    prompt_inputs: Some(vec![orchestrator::QueuedPromptInput {
                                        text: raw,
                                        ..Default::default()
                                    }]),
                                    as_user: false,
                                    origin: serde_json::Value::Null,
                                    generation,
                                    cancel,
                                    owns_generation: true,
                                })
                            } else if let Some(mod_drain) = mod_drain {
                                dispatch_queued_bridge_slash(
                                    raw, images, turn_id, generation, cancel, mod_drain,
                                )
                                .await
                            } else {
                                None
                            };
                            if let Some(mut turn) = turn {
                                if let Some(origin) = goal_origin {
                                    use orchestrator::native_user_message_source::{
                                        with_queued_turn_authority, with_source,
                                        NativeUserMessageSource,
                                    };

                                    turn.origin = origin.clone();
                                    let source_origin =
                                        Utf16JsonProjection::from_serde_value(&origin)
                                            .expect("trusted goal origin is valid JSON");
                                    if let Some(first) = turn
                                        .prompt_inputs
                                        .as_mut()
                                        .and_then(|inputs| inputs.first_mut())
                                    {
                                        first.message_origin = Some(source_origin.clone());
                                    }
                                    let native_source = NativeUserMessageSource {
                                        message_origin: Some(source_origin),
                                        prompt_source: None,
                                    };
                                    with_queued_turn_authority(
                                        false,
                                        with_source(
                                            native_source,
                                            drive_queued_mod_turn(driver, turn),
                                        ),
                                    )
                                    .await;
                                } else {
                                    drive_queued_mod_turn(driver, turn).await;
                                }
                            }
                            finish_turn(active_turn, generation, interactions, turn_handoff).await;
                        })
                        .await;
                        continue;
                    }
                    if cmd.source == QueueSource::Plugin {
                        if let Some(mod_drain) = mod_drain {
                            if let Some(turn) = run_queued_mod_command(
                                &cmd,
                                mod_drain,
                                driver,
                                active_turn,
                                turn_handoff,
                                false,
                            )
                            .await
                            {
                                let generation = turn.generation;
                                let owns_generation = turn.owns_generation;
                                drive_queued_mod_turn(driver, turn).await;
                                if owns_generation {
                                    finish_turn(
                                        active_turn,
                                        generation,
                                        interactions,
                                        turn_handoff,
                                    )
                                    .await;
                                }
                            }
                        }
                        continue;
                    }
                    if let Some(payload) = payload {
                        let trace_context = payload.trace_context.clone();
                        telemetry::otel::with_trace_context_future(trace_context.as_ref(), async {
                            let (generation, cancel) =
                                owned_turn.expect("complete prompt owns a turn");
                            let native_source =
                                if cmd.source == QueueSource::PromptInput && !cmd.is_meta {
                                    orchestrator::native_user_message_source::human()
                                } else {
                                    Default::default()
                                };
                            if let Some(inputs) = payload.prompt_inputs {
                                if payload.images.is_empty() {
                                    orchestrator::native_user_message_source::with_source(
                                        native_source,
                                        orchestrator::mod_prompt_origin::with_origin(
                                            serde_json::json!({"kind":"bridge"}),
                                            driver.run_queued_batch(inputs, cancel),
                                        ),
                                    )
                                    .await;
                                } else {
                                    tracing::error!(
                                        "queued prompt batch cannot also carry image attachments"
                                    );
                                }
                            } else {
                                let prompt = cmd
                                    .text_projection()
                                    .cloned()
                                    .unwrap_or_else(|| Utf16JsonProjection::from(""));
                                tag_loop_tick_in_flight(loop_runtime, false, &prompt);
                                orchestrator::native_user_message_source::with_source(
                                    native_source,
                                    orchestrator::mod_prompt_origin::with_origin(
                                        serde_json::json!({"kind":"bridge"}),
                                        driver.run_identified_turn(
                                            prompt,
                                            payload.images,
                                            cancel,
                                            payload.turn_id.map(|id| format!("client-turn:{id}")),
                                            true,
                                        ),
                                    ),
                                )
                                .await;
                            }
                            finish_turn(active_turn, generation, interactions, turn_handoff).await;
                        })
                        .await;
                        continue;
                    }
                    if let Some(text) = cmd.text_projection() {
                        if text.string_units("").is_some_and(|units| !units.is_empty()) {
                            tag_loop_tick_in_flight(
                                loop_runtime,
                                cmd.source == QueueSource::Cron
                                    && cmd.uuid.starts_with("loop-wakeup-"),
                                text,
                            );
                            let (generation, cancel) =
                                owned_turn.expect("nonempty queued prompt owns a turn");
                            let origin = match cmd.source {
                                QueueSource::PromptInput => serde_json::json!({"kind":"bridge"}),
                                QueueSource::Cron => {
                                    serde_json::json!({"kind":"scheduled-trigger"})
                                }
                                QueueSource::AgentSendMessage => serde_json::json!({"kind":"peer"}),
                                _ => serde_json::json!({"kind":"unclassified"}),
                            };
                            let native_source =
                                if cmd.source == QueueSource::PromptInput && !cmd.is_meta {
                                    orchestrator::native_user_message_source::human()
                                } else {
                                    Default::default()
                                };
                            orchestrator::native_user_message_source::with_source(
                                native_source,
                                orchestrator::mod_prompt_origin::with_origin(
                                    origin,
                                    driver.run_queued_turn(
                                        text.clone(),
                                        cmd.source == QueueSource::PromptInput && !cmd.is_meta,
                                        cancel,
                                    ),
                                ),
                            )
                            .await;
                            finish_turn(active_turn, generation, interactions, turn_handoff).await;
                        }
                    }
                    continue;
                }
                None => break,
            }
        };
        // KEEPALIVE (binary `onFireTask` `if(d.kind==="loop")I7e(d.prompt)`): tag on
        // the command SOURCE, not the slash-vs-non-slash branch — a dynamic loop
        // tick whose sentinel resolved to non-slash instruction text lands in THIS
        // batched branch, so the in-flight tag must be set here too. Use the first
        // consumed `QueueSource::Cron` command's text as the in-flight prompt.
        let cron_tick = batch
            .iter()
            .find(|c| {
                c.source == QueueSource::Cron
                    && c.uuid.starts_with("loop-wakeup-")
                    && consumed.contains(&c.uuid)
            })
            .and_then(|c| c.text_projection().cloned());
        match cron_tick {
            Some(ref t) => tag_loop_tick_in_flight(loop_runtime, true, t),
            None => tag_loop_tick_in_flight(loop_runtime, false, &joined),
        }
        // Resolve only consumed prompts: touching a later sentinel early would
        // incorrectly mark its preamble/loop.md as already delivered.
        // A batch mixes origins (a `/loop` wakeup and a typed prompt can be
        // drained together), so a `loop.md` read failure must retire ONLY the
        // sentinel that could not be resolved. Consuming the whole batch here
        // silently destroyed the user's typed message.
        let mut inputs = Vec::new();
        let mut loop_failure = None;
        let mut failed_uuids = Vec::new();
        for command in batch
            .iter()
            .filter(|command| consumed.contains(&command.uuid))
        {
            let Some(source_text) = command.text_projection() else {
                continue;
            };
            let text = if command.source == QueueSource::Cron {
                match driver.resolve_loop_prompt(source_text) {
                    Ok(text) => text,
                    Err(error) => {
                        failed_uuids.push(command.uuid.clone());
                        loop_failure.get_or_insert(error);
                        continue;
                    }
                }
            } else {
                source_text.clone()
            };
            let is_human_prompt = command.source == QueueSource::PromptInput && !command.is_meta;
            let native_source =
                is_human_prompt.then(orchestrator::native_user_message_source::human);
            inputs.push(orchestrator::QueuedPromptInput {
                goal_retry_id: command
                    .uuid
                    .starts_with("goal-retry-")
                    .then(|| command.uuid.clone()),
                text,
                prompt_ingress_kind: is_human_prompt
                    .then_some(orchestrator::PromptIngressKind::RegularUser),
                skip_model_query: false,
                is_meta: command.is_meta || command.source != QueueSource::PromptInput,
                turn_companion: false,
                skill_identity: None,
                mod_origin: Some(match command.source {
                    QueueSource::PromptInput => serde_json::json!({"kind":"bridge"}),
                    QueueSource::Cron => serde_json::json!({"kind":"scheduled-trigger"}),
                    QueueSource::AgentSendMessage => serde_json::json!({"kind":"peer"}),
                    _ => serde_json::json!({"kind":"unclassified"}),
                }),
                message_origin: native_source
                    .as_ref()
                    .and_then(|source| source.message_origin.clone()),
                prompt_source: None,
                sdk_content_is_json_string: None,
                message_id: None,
                pending_prompt_identity: None,
                images: Vec::new(),
                trailing_history_rows: Vec::new(),
                transcript_row_token: None,
                queue_priority: (command.priority == QueuePriority::Later)
                    .then(|| "later".to_string()),
                scheduled_task_id: command.scheduled_task_id.clone(),
                scheduled_fire_id: command.scheduled_fire_id.clone(),
            });
        }
        if let Some(error) = loop_failure {
            queue
                .consume(&failed_uuids, "loop instruction read failed")
                .await;
            let mut payloads = queued_prompt_payloads.lock().await;
            for id in &failed_uuids {
                payloads.remove(id);
            }
            drop(payloads);
            consumed.retain(|uuid| !failed_uuids.contains(uuid));
            loop_runtime.take_in_flight_prompt();
            driver.loop_prompt_failed(error).await;
            if inputs.is_empty() {
                continue;
            }
        }
        let (generation, cancel, trace_context) = {
            let _handoff = turn_handoff.lock().await;
            queue
                .consume(&consumed, "drained into follow-up turn")
                .await;
            let mut payloads = queued_prompt_payloads.lock().await;
            // A batch is one engine operation. Use its first captured parent;
            // all entries are retired without changing batching or priority.
            let trace_context = consumed.iter().find_map(|id| {
                payloads
                    .get(id)
                    .and_then(|payload| payload.trace_context.clone())
            });
            for id in &consumed {
                payloads.remove(id);
            }
            drop(payloads);
            let (generation, cancel) = begin_owned_turn(active_turn, driver, None).await;
            (generation, cancel, trace_context)
        };
        let in_human_turn = batch.iter().any(|cmd| {
            consumed.contains(&cmd.uuid) && cmd.source == QueueSource::PromptInput && !cmd.is_meta
        });
        if cron_tick.is_some() && in_human_turn {
            loop_runtime.veto_tick(tool_cron::LoopFoldVeto::ForeignUserInput);
        }
        telemetry::otel::with_trace_context_future(
            trace_context.as_ref(),
            driver.run_queued_batch(inputs, cancel),
        )
        .await;
        finish_turn(active_turn, generation, interactions, turn_handoff).await;
    }
}

/// Record (or clear) the in-flight `/loop` tick so the driver's turn-completion
/// edge can arm the keepalive fallback. A `QueueSource::Cron` command IS a loop
/// tick (binary `d.kind==="loop"`); any other turn clears a stale tag so a user
/// turn never inherits one.
fn tag_loop_tick_in_flight(
    loop_runtime: &tool_cron::LoopRuntime,
    is_cron: bool,
    text: &Utf16JsonProjection,
) {
    if is_cron {
        loop_runtime.begin_tick(text.clone());
    } else {
        loop_runtime.take_in_flight_prompt();
        loop_runtime.invalidate_noop_streak();
    }
}

impl Drop for BridgeConnection {
    fn drop(&mut self) {
        if let Some(handle) = &self.queue_wakeup_task {
            handle.abort();
        }
        self.abort_active_turn_task();
        if let Some(router) = &self.router {
            router.abort_realtime_audio();
        }
        for task in self
            .question_rejections
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .drain(..)
        {
            task.abort();
        }
        self.active_turn.clear();
        self.resume_interactions.clear();
    }
}

impl BridgeConnection {
    /// Preserve the writer drain barrier when this connection moves into the endpoint.
    #[must_use]
    pub fn metadata_work(&self) -> Arc<MetadataWork> {
        self.metadata_work.clone()
    }

    /// Create an UNBOUND connection: the outbound sink cell and the tool-name map
    /// exist, but no gate / driver is attached yet. Call
    /// [`Self::event_sink`]/[`Self::permission_sink`] to obtain the sinks to wire
    /// into the orchestrator, then [`Self::bind`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            out: Arc::new(Mutex::new(None)),
            turn_files: Default::default(),
            connection_admission: Mutex::new(()),
            metadata_receipts: Arc::new(StdMutex::new(SessionMetadataReceipts::default())),
            metadata_work: Arc::new(MetadataWork::default()),
            transcript_checkpoint_reads: Arc::new(tokio::sync::Semaphore::new(1)),
            cron_requests: Arc::new(crate::cron_host::HostCronRequests::default()),
            queued_prompt_payloads: Arc::new(Mutex::new(HashMap::new())),
            tool_names: Arc::new(Mutex::new(HashMap::new())),
            gate: None,
            computer_access_broker: None,
            ask_user_question_broker: None,
            decision_responder: None,
            data_responder: None,
            audio_responder: None,
            media_device_responder: None,
            media_connection_responder: None,
            media_control_responder: None,
            media_service_rpc: None,
            permission_gate_ref: Arc::new(StdMutex::new(None)),
            computer_access_broker_ref: Arc::new(StdMutex::new(None)),
            ask_user_question_broker_ref: Arc::new(StdMutex::new(None)),
            question_rejections: Arc::new(StdMutex::new(Vec::new())),
            driver: None,
            ui_attached_clients: Arc::new(Mutex::new(HashSet::new())),
            ui_lifecycle_gate: Arc::new(tokio::sync::Mutex::new(())),
            router: None,
            policy_helper_refusal: None,
            handshaken: Arc::new(AtomicBool::new(false)),
            handshake_refused: Arc::new(AtomicBool::new(false)),
            // Install the telemetry recorder synchronously at construction so
            // every queue mutation (enqueue/dequeue/remove/clear) is forwarded
            // to the tracing observability sink — the Rust twin of claude-code
            // wiring `recordQueueOperation` (messageQueueManager.ts). Per-
            // connection isolation is preserved: each connection owns its own
            // queue + recorder.
            queue: Arc::new(MessageQueueManager::with_recorder(Arc::new(
                TelemetryQueueRecorder::new(),
            ))),
            mod_commands: Arc::new(StdMutex::new(HashMap::new())),
            mod_prompts: Arc::new(StdMutex::new(HashMap::new())),
            loop_runtime: Arc::new(tool_cron::LoopRuntime::default()),
            turn_running: Arc::new(AtomicBool::new(false)),
            turn_handoff: Arc::new(tokio::sync::Mutex::new(())),
            transition_active: Arc::new(AtomicBool::new(false)),
            compact_work: Arc::new(CompactWork::default()),
            active_turn: ActiveTurnControl::default(),
            resume_interactions: ActiveTurnControl::default(),
            active_turn_task: Arc::new(StdMutex::new(None)),
            queue_wakeup_task: None,
            task_notification_registry: None,
            visualization: None,
            private_pages: None,
        }
    }

    /// Bind the runtime's retained Native managed-policy refusal. Once set,
    /// it is terminal for this connection: new work is rejected and the
    /// current active-turn token is cancelled by the queue owner.
    #[must_use]
    pub fn with_policy_helper_refusal(
        mut self,
        refusal: harness_runtime::desktop::PolicyHelperRefusalProbe,
    ) -> Self {
        self.policy_helper_refusal = Some(refusal);
        self
    }

    pub fn with_visualization(
        mut self,
        fs: Arc<dyn lingxi_core::host::FileSystem>,
        config_home: &std::path::Path,
    ) -> Self {
        self.visualization = Some(Arc::new(BridgeVisualization {
            host: harness_runtime::desktop_visualization::DesktopVisualizationHost::for_config_home(
                fs.clone(),
                config_home,
            ),
            fs,
            config_home: config_home.to_path_buf(),
        }));
        self
    }

    pub fn with_private_pages(
        mut self,
        fs: Arc<dyn lingxi_core::host::FileSystem>,
        config_home: &std::path::Path,
    ) -> Self {
        self.private_pages = Some(Arc::new(BridgePrivatePages {
            host: harness_runtime::desktop_private_page::DesktopPrivatePageHost::for_config_home(
                fs,
                config_home,
            ),
        }));
        self
    }

    /// Wake an idle main loop when teammates enqueue a noninterrupting prompt.
    pub fn with_task_notification_registry(
        mut self,
        registry: Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>,
    ) -> Self {
        self.task_notification_registry = Some(registry);
        self
    }

    pub fn with_queue_wakeup(mut self) -> Self {
        let Some(driver) = self.driver.clone() else {
            return self;
        };
        let mod_drain = self.mod_queue_drain();
        let queue = self.queue.clone();
        let running = self.turn_running.clone();
        let turn_handoff = self.turn_handoff.clone();
        let transition_active = self.transition_active.clone();
        let handshaken = self.handshaken.clone();
        let policy_helper_refusal = self.policy_helper_refusal.clone();
        let active_turn = self.active_turn.clone();
        let active_task = self.active_turn_task.clone();
        let queued_prompt_payloads = self.queued_prompt_payloads.clone();
        let loop_runtime = self.loop_runtime.clone();
        let interactions = TurnInteractions {
            gate: self.gate.clone(),
            computer_access_broker: self.computer_access_broker.clone(),
            ask_user_question_broker: self.ask_user_question_broker.clone(),
            tool_names: self.tool_names.clone(),
        };
        let registry = self.task_notification_registry.clone();
        let watcher = tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                if let Some(refusal) = policy_helper_refusal
                    .as_ref()
                    .and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
                {
                    active_turn.cancel(None);
                    mod_drain
                        .events
                        .emit(BridgeConnection::refusal_error_event(&refusal))
                        .await;
                    fail_pending_mod_calls_on_refusal(&mod_drain, &refusal).await;
                    queued_prompt_payloads.lock().await.clear();
                    let _ = queue.clear().await;
                    break;
                }
                // A transition may be waiting inside session.start for its
                // own queued plugin command. A connection-level slash already
                // owns the active turn, so that reentrant lane borrows its token
                // instead of trying to claim a second owner.
                let transition_candidate = transition_active.load(Ordering::SeqCst)
                    && handshaken.load(Ordering::SeqCst)
                    && queue
                        .peek(|command| {
                            command.is_main_thread() && command.source == QueueSource::Plugin
                        })
                        .await
                        .is_some();
                if transition_candidate {
                    let claimed_running = running
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok();
                    // The queue peek above yielded. If the transition ended,
                    // an idle restore may already hold the handoff. Recheck
                    // after claiming running, before bypassing that lock.
                    if !transition_active.load(Ordering::SeqCst) {
                        if claimed_running {
                            running.store(false, Ordering::SeqCst);
                        }
                        continue;
                    }
                    let borrowing_owner = !claimed_running
                        && running.load(Ordering::SeqCst)
                        && active_turn.cancellation_target(None).is_some();
                    if claimed_running || borrowing_owner {
                        if let Some(command) = queue
                            .dequeue_filtered(|command| {
                                command.is_main_thread() && command.source == QueueSource::Plugin
                            })
                            .await
                        {
                            let turn = run_queued_mod_command(
                                &command,
                                &mod_drain,
                                &driver,
                                &active_turn,
                                &turn_handoff,
                                true,
                            )
                            .await;
                            if let Some(turn) = turn {
                                if !turn.owns_generation {
                                    drive_queued_mod_turn(&driver, turn).await;
                                    if claimed_running {
                                        running.store(false, Ordering::SeqCst);
                                    }
                                    continue;
                                }
                                // The plugin's command has run and its API promise
                                // is settled. Drive the resulting model prompt on
                                // a separate owner so this socket can still read
                                // permission replies while the turn is in flight.
                                let driver = driver.clone();
                                let queue = queue.clone();
                                let running = running.clone();
                                let loop_runtime = loop_runtime.clone();
                                let active_turn = active_turn.clone();
                                let interactions = interactions.clone();
                                let queued_prompt_payloads = queued_prompt_payloads.clone();
                                let turn_handoff = turn_handoff.clone();
                                let mod_drain = mod_drain.clone();
                                let task = tokio::spawn(async move {
                                    let generation = turn.generation;
                                    drive_queued_mod_turn(&driver, turn).await;
                                    finish_turn(
                                        &active_turn,
                                        generation,
                                        &interactions,
                                        &turn_handoff,
                                    )
                                    .await;
                                    loop {
                                        drain_main_thread(
                                            &driver,
                                            &queue,
                                            &loop_runtime,
                                            &active_turn,
                                            &interactions,
                                            &queued_prompt_payloads,
                                            &turn_handoff,
                                            Some(&mod_drain),
                                        )
                                        .await;
                                        let _handoff = turn_handoff.lock().await;
                                        running.store(false, Ordering::SeqCst);
                                        if queue.has_main_thread_commands().await
                                            && running
                                                .compare_exchange(
                                                    false,
                                                    true,
                                                    Ordering::SeqCst,
                                                    Ordering::SeqCst,
                                                )
                                                .is_ok()
                                        {
                                            continue;
                                        }
                                        break;
                                    }
                                });
                                *active_task
                                    .lock()
                                    .unwrap_or_else(|poison| poison.into_inner()) = Some(task);
                                continue;
                            }
                        }
                        if claimed_running {
                            running.store(false, Ordering::SeqCst);
                        }
                        continue;
                    }
                }
                if handshaken.load(Ordering::SeqCst)
                    && running.load(Ordering::SeqCst)
                    && !queue
                        .get_by_max_priority(QueuePriority::Next, |command| {
                            command.is_main_thread()
                        })
                        .await
                        .is_empty()
                    && !lingxi_core::host::env::background_tasks_disabled()
                {
                    if let Some(registry) = &registry {
                        registry
                            .background_all_tasks_with_reason(
                                lingxi_core::host::task_registry::TaskBackgroundReason::DeliverMessage,
                            )
                            .await;
                    }
                    continue;
                }
                // Serialize the idle claim with clear/new/resume, without
                // marking a transition as an active model turn.
                let Ok(_handoff) = turn_handoff.try_lock() else {
                    continue;
                };
                let pending_notifications = match &registry {
                    Some(registry) => registry.has_pending_task_notifications_for(None).await,
                    None => false,
                };
                if !handshaken.load(Ordering::SeqCst)
                    || (!queue.has_main_thread_commands().await && !pending_notifications)
                    || running
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_err()
                {
                    continue;
                }
                let mut task_slot = active_task
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                if !handshaken.load(Ordering::SeqCst) {
                    running.store(false, Ordering::SeqCst);
                    continue;
                }
                let (
                    driver,
                    queue,
                    running,
                    active_turn,
                    loop_runtime,
                    interactions,
                    queued_prompt_payloads,
                    turn_handoff,
                ) = (
                    driver.clone(),
                    queue.clone(),
                    running.clone(),
                    active_turn.clone(),
                    loop_runtime.clone(),
                    interactions.clone(),
                    queued_prompt_payloads.clone(),
                    turn_handoff.clone(),
                );
                let registry = registry.clone();
                let mod_drain = mod_drain.clone();
                let task = tokio::spawn(async move {
                    if let Some(registry) = registry {
                        if registry.has_pending_task_notifications_for(None).await {
                            let (generation, cancel) = {
                                let _handoff = turn_handoff.lock().await;
                                begin_owned_turn(&active_turn, &driver, None).await
                            };
                            driver.run_task_notification_turn(registry, cancel).await;
                            finish_turn(&active_turn, generation, &interactions, &turn_handoff)
                                .await;
                        }
                    }
                    drain_main_thread(
                        &driver,
                        &queue,
                        &loop_runtime,
                        &active_turn,
                        &interactions,
                        &queued_prompt_payloads,
                        &turn_handoff,
                        Some(&mod_drain),
                    )
                    .await;
                    running.store(false, Ordering::SeqCst);
                });
                *task_slot = Some(task);
            }
        });
        self.queue_wakeup_task = Some(watcher.abort_handle());
        self
    }

    /// The connection-scoped [`ClientEventSink`] to bind into the orchestrator's
    /// [`client::adapter::AdapterOutputStream`]. Every streamed turn event flows
    /// through here as a [`Frame::Event`].
    #[must_use]
    pub fn event_sink(&self) -> Arc<dyn ClientEventSink> {
        Arc::new(FrameEventSink {
            turn_files: self.turn_files.clone(),
            out: self.out.clone(),
            cron_requests: self.cron_requests.clone(),
            handshaken: self.handshaken.clone(),
            active_turn: self.active_turn.clone(),
            resume_interactions: self.resume_interactions.clone(),
            ask_user_question_broker: self.ask_user_question_broker_ref.clone(),
            question_rejections: self.question_rejections.clone(),
        })
    }

    /// Sink for a `/loop` wakeup's own announcement.
    ///
    /// A wakeup fires BETWEEN turns by construction — it is what starts the
    /// next turn — so no turn owns it and [`Self::event_sink`] would drop the
    /// announcement on the floor (`is_owned_turn_event` covers `SystemNotice`).
    /// Narrow on purpose: the general unscoped sink stays private so
    /// orchestrator events cannot bypass turn ownership.
    #[must_use]
    pub fn loop_wakeup_event_sink(&self) -> Arc<dyn ClientEventSink> {
        self.unscoped_event_sink()
    }

    /// Sink used only to report a host-level Native policy semantic worker
    /// failure before the bridge process tears down the connection.
    #[must_use]
    pub fn policy_semantic_worker_failure_sink(&self) -> Arc<dyn ClientEventSink> {
        self.unscoped_event_sink()
    }

    /// Sink reserved for command output that is not part of a turn lifecycle.
    /// Keeping it private prevents orchestrator events from bypassing ownership.
    pub(crate) fn unscoped_event_sink(&self) -> Arc<dyn ClientEventSink> {
        Arc::new(UnscopedFrameEventSink {
            out: self.out.clone(),
        })
    }

    async fn dispatch_mod_ui_control(
        &self,
        request_id: String,
        request_json: String,
        expected_subtype: &str,
    ) {
        let result = match client::adapter::turn::parse_mod_ui_control_request(
            &request_json,
            expected_subtype,
        ) {
            Ok(request) => match self.driver.as_ref() {
                Some(driver) => driver.mod_ui_control(request).await,
                None => Err(lingxi_core::host::HandleError::ActionFailed(
                    "Mod UI controls are unavailable without a session driver".into(),
                )),
            },
            Err(error) => Err(lingxi_core::host::HandleError::ActionFailed(error)),
        };
        self.unscoped_event_sink()
            .emit(client::adapter::turn::mod_ui_control_result_event(
                request_id, result,
            ))
            .await;
    }

    async fn dispatch_mod_ui_client_operation(&self, request_id: String, operation_json: String) {
        let result = match client::adapter::turn::parse_mod_ui_client_operation(&operation_json) {
            Ok(operation) => match self.driver.as_ref() {
                Some(driver) => driver.mod_ui_client_operation(operation).await,
                None => Err(lingxi_core::host::HandleError::ActionFailed(
                    "Mod Client operations are unavailable without a session driver".into(),
                )),
            },
            Err(error) => Err(lingxi_core::host::HandleError::ActionFailed(error)),
        };
        self.unscoped_event_sink()
            .emit(client::adapter::turn::mod_ui_client_operation_result_event(
                request_id, result,
            ))
            .await;
    }

    pub(crate) fn realtime_execution_owners(
        &self,
        gate: Arc<AdapterPermissionGate>,
        computer_access_broker: Arc<ComputerAccessBroker>,
        ask_user_question_broker: Arc<AskUserQuestionBroker>,
    ) -> RealtimeExecutionOwners {
        RealtimeExecutionOwners {
            active_turn: self.active_turn.clone(),
            turn_running: self.turn_running.clone(),
            handoff: self.turn_handoff.clone(),
            interactions: TurnInteractions {
                gate: Some(gate),
                computer_access_broker: Some(computer_access_broker),
                ask_user_question_broker: Some(ask_user_question_broker),
                tool_names: self.tool_names.clone(),
            },
        }
    }

    /// The connection-scoped [`PermissionRequestSink`] to bind into the
    /// [`AdapterPermissionGate`]. Every `check()` request flows through here as a
    /// [`Frame::PermissionRequest`].
    #[must_use]
    pub fn permission_sink(&self) -> Arc<dyn PermissionRequestSink> {
        Arc::new(FramePermissionSink {
            out: self.out.clone(),
            tool_names: self.tool_names.clone(),
            active_turn: self.active_turn.clone(),
            resume_interactions: self.resume_interactions.clone(),
            gate: self.permission_gate_ref.clone(),
            handshaken: self.handshaken.clone(),
        })
    }

    /// The connection-scoped [`ComputerAccessRequestSink`] to bind into a
    /// [`ComputerAccessBroker`]. Every `request_access` exchange the
    /// broker drains flows through here as a [`Frame::ComputerAccessRequest`].
    #[must_use]
    pub fn computer_access_sink(&self) -> Arc<dyn ComputerAccessRequestSink> {
        Arc::new(FrameComputerAccessSink {
            out: self.out.clone(),
            active_turn: self.active_turn.clone(),
            resume_interactions: self.resume_interactions.clone(),
            broker: self.computer_access_broker_ref.clone(),
            handshaken: self.handshaken.clone(),
        })
    }

    /// Attach the connection's permission gate (whose `resolve` the read task
    /// calls on an inbound approval) and the [`TurnDriver`] that drives
    /// `SendPrompt`. Yields the fully-bound pump.
    #[must_use]
    pub fn bind(mut self, gate: Arc<AdapterPermissionGate>, driver: Arc<dyn TurnDriver>) -> Self {
        *self
            .permission_gate_ref
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::downgrade(&gate));
        *self
            .active_turn
            .permission_gate
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::downgrade(&gate));
        *self
            .resume_interactions
            .permission_gate
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::downgrade(&gate));
        self.gate = Some(gate);
        self.driver = Some(driver);
        self
    }

    /// The connection-scoped [`AudioRequestSink`] to build an
    /// [`crate::audio_bridge::AudioBridge`] over. Every audio operation the
    /// engine makes flows through here as a
    /// [`Frame::Event`]`(`[`ClientEvent::AudioRequest`]`)`.
    #[must_use]
    pub fn audio_sink(&self) -> Arc<dyn AudioRequestSink> {
        Arc::new(FrameAudioSink {
            out: self.out.clone(),
            handshaken: self.handshaken.clone(),
        })
    }

    /// Bind foreground Decision completions and live configuration availability.
    #[must_use]
    pub fn bind_decision(mut self, responder: crate::decision_bridge::DecisionResponder) -> Self {
        self.decision_responder = Some(responder);
        self
    }

    /// Bind the Agent data tools' completions.
    #[must_use]
    pub fn bind_data(mut self, responder: crate::data_bridge::DataResponder) -> Self {
        self.data_responder = Some(responder);
        self
    }

    /// Attach the response side of the connection's audio bridge, so an inbound
    /// `AudioResponse` resolves the parked operation and a disconnect drains
    /// every request still parked. Additive over [`Self::bind`]: a connection
    /// built without this call (e.g. most existing tests) simply never receives
    /// an audio bridge, and `AudioResponse` is a no-op.
    ///
    /// Unlike [`Self::bind_computer_access`] there is no receive loop to spawn:
    /// audio operations ARE the request source, so the bridge emits directly
    /// through [`Self::audio_sink`] rather than draining a channel.
    #[must_use]
    pub fn bind_audio(mut self, responder: AudioResponder) -> Self {
        self.audio_responder = Some(responder);
        self
    }

    /// Attach the response half for native MediaDevicePorts requests. The
    /// request callback uses the same authenticated connection sink.
    #[must_use]
    pub fn bind_media_device(mut self, responder: MediaDeviceResponder) -> Self {
        self.media_device_responder = Some(responder);
        self
    }

    /// Attach the response side for connector peer offer/answer requests.
    #[must_use]
    pub fn bind_media_connection(mut self, responder: MediaConnectionResponder) -> Self {
        self.media_connection_responder = Some(responder);
        self
    }

    /// Attach the response side for owner- and generation-bound peer barriers.
    #[must_use]
    pub fn bind_media_control(mut self, responder: MediaControlResponder) -> Self {
        self.media_control_responder = Some(responder);
        self
    }

    /// Bind host-only media operations to the exact session owner selected by
    /// this Bridge process. The request DTO does not carry an owner.
    #[must_use]
    pub fn bind_media_service(mut self, rpc: Arc<MediaServiceRpc>) -> Self {
        self.media_service_rpc = Some(rpc);
        self
    }

    /// Build the authenticated offer/answer request channel for a configured
    /// app MediaConnector.
    #[must_use]
    pub fn media_connection_channel(
        &self,
    ) -> (Arc<BridgeMediaConnectionChannel>, MediaConnectionResponder) {
        new_media_connection_channel(self.audio_sink())
    }

    /// Build the authenticated peer output-barrier channel for a configured
    /// app MediaConnector.
    #[must_use]
    pub fn media_control_channel(&self) -> (Arc<BridgeMediaControlChannel>, MediaControlResponder) {
        new_media_control_channel(self.audio_sink())
    }

    /// Attach the connection's `computer`-tool `request_access` broker and
    /// SPAWN its receive loop over `rx` (the receiving end of the SAME channel
    /// whose sender was wired into `DesktopConfig::computer_access_tx`, which
    /// drives the generic `tool_computer_use::TuiBridgeResolver` on the engine
    /// side). Additive over [`Self::bind`]: a connection built without this
    /// call (e.g. most existing tests) simply never receives a computer-access
    /// channel, and `ApproveComputerAccess`/`DenyComputerAccess` are no-ops.
    #[must_use]
    pub fn bind_computer_access(
        mut self,
        broker: Arc<ComputerAccessBroker>,
        rx: tokio::sync::mpsc::Receiver<ComputerAccessExchange>,
    ) -> Self {
        *self
            .computer_access_broker_ref
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::downgrade(&broker));
        let run_loop = broker.clone();
        tokio::spawn(async move { run_loop.run(rx).await });
        self.computer_access_broker = Some(broker);
        self
    }

    /// Attach the connection's interactive `AskUserQuestion` broker and start
    /// draining the same channel whose sender is installed in `DesktopConfig`.
    #[must_use]
    pub fn bind_ask_user_question(
        mut self,
        broker: Arc<AskUserQuestionBroker>,
        rx: tokio::sync::mpsc::Receiver<AskUserQuestionExchange>,
    ) -> Self {
        *self
            .ask_user_question_broker_ref
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::downgrade(&broker));
        let run_loop = broker.clone();
        tokio::spawn(async move { run_loop.run(rx).await });
        self.ask_user_question_broker = Some(broker);
        self
    }

    /// Attach the full command-routing seam (F2-08). Additive over [`Self::bind`]:
    /// once bound, every non-turn/non-permission [`ClientCommand`] is delegated
    /// to the [`CommandRouter`], with replies pushed out through the connection's
    /// [`ClientEventSink`]. A connection with no router (the F2-05/06/07
    /// skeleton) silently drops those commands.
    #[must_use]
    pub fn bind_router(mut self, router: Arc<dyn CommandRouter>) -> Self {
        self.router = Some(router);
        self
    }

    /// A clone of this connection's message queue, so the composition root can
    /// wire the SAME per-connection queue into the turn driver (for active-turn
    /// registration) and into the orchestrator's mid-turn input adapter. The
    /// queue is `Arc`-shared, so all three see the same items.
    #[must_use]
    pub fn queue_handle(&self) -> Arc<MessageQueueManager> {
        self.queue.clone()
    }

    pub(crate) fn mid_turn_claims(&self) -> MidTurnClaims {
        MidTurnClaims {
            handoff: self.turn_handoff.clone(),
            owner: self.active_turn.clone(),
            payloads: self.queued_prompt_payloads.clone(),
            out: self.out.clone(),
            receipts: StdMutex::default(),
        }
    }

    /// Queue adapter bound to the desktop Mod catalog after the connection is
    /// assembled. It shares this connection's queue and result correlation.
    pub(crate) fn mod_command_queue(&self) -> Arc<dyn command_api::ModCommandQueue> {
        Arc::new(BridgeModCommandQueue {
            queue: self.queue.clone(),
            pending: self.mod_commands.clone(),
            prompts: self.mod_prompts.clone(),
            policy_helper_refusal: self.policy_helper_refusal.clone(),
            #[cfg(test)]
            before_enqueue: None,
        })
    }

    fn mod_queue_drain(&self) -> ModQueueDrain {
        ModQueueDrain {
            pending: self.mod_commands.clone(),
            prompts: self.mod_prompts.clone(),
            router: self.router.clone(),
            events: self.unscoped_event_sink(),
            policy_helper_refusal: self.policy_helper_refusal.clone(),
            queue: self.queue.clone(),
            driver: self.driver.clone(),
            loop_runtime: self.loop_runtime.clone(),
            transition_active: self.transition_active.clone(),
            compact_work: self.compact_work.clone(),
        }
    }

    pub(crate) fn cron_requests_handle(&self) -> Arc<crate::cron_host::HostCronRequests> {
        self.cron_requests.clone()
    }

    /// A clone of this connection's dynamic-loop state.
    #[must_use]
    pub fn loop_runtime_handle(&self) -> Arc<tool_cron::LoopRuntime> {
        self.loop_runtime.clone()
    }

    /// A clone of the gate handle, for tests that need to observe the parked /
    /// drained request count directly.
    #[must_use]
    pub fn gate_handle(&self) -> Arc<AdapterPermissionGate> {
        self.gate.clone().expect("gate_handle called before bind()")
    }

    /// A clone of the computer-access broker handle, for tests that need to
    /// observe the parked / drained request count directly.
    #[must_use]
    pub fn computer_access_broker_handle(&self) -> Arc<ComputerAccessBroker> {
        self.computer_access_broker
            .clone()
            .expect("computer_access_broker_handle called before bind_computer_access()")
    }

    /// Claim the single active-client slot, or confirm that `out` belongs to the
    /// client that already owns it.
    async fn claim_outbound(&self, out: &FrameSink) -> bool {
        let _admission = self.connection_admission.lock().await;
        let mut cell = self.out.lock().await;
        match cell.as_ref() {
            Some(active) => active.same_channel(out),
            None => {
                if let Some(rpc) = self.media_service_rpc.as_ref() {
                    match rpc.reopen(self.router.as_ref()).await {
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(%error, "media cleanup prevents Bridge reconnect");
                            return false;
                        }
                    }
                }
                *self
                    .metadata_receipts
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner()) = SessionMetadataReceipts {
                    connection: Some(uuid::Uuid::new_v4()),
                    receipts: HashMap::new(),
                };
                *cell = Some(out.clone());
                self.compact_work.reopen();
                true
            }
        }
    }

    async fn dispatch_session_metadata(
        &self,
        id: u64,
        params: Utf16JsonProjection,
        out: FrameSink,
    ) {
        // Recheck this exact connection under the lock that fences
        // disconnect/reconnect before accepting its mutation.
        let _admission = self.connection_admission.lock().await;
        let active = self.out.lock().await;
        if !self.handshaken.load(Ordering::SeqCst)
            || active
                .as_ref()
                .is_none_or(|current| !current.same_channel(&out))
        {
            let _ = out.send(Self::error_response(
                id,
                "session metadata connection is unavailable",
            ));
            return;
        }
        let Some(router) = self.router.clone() else {
            let _ = out.send(Self::error_response(id, "session metadata is unavailable"));
            return;
        };
        let mut request = match deserialize_source::<serde_json::Value>(&params) {
            Ok(serde_json::Value::Object(request)) => request,
            _ => {
                let _ = out.send(Self::error_response(id, "invalid session metadata request"));
                return;
            }
        };
        let action = request
            .get("action")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let (connection, capture) = {
            let mut receipts = self
                .metadata_receipts
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            let Some(connection) = receipts.connection else {
                let _ = out.send(Self::error_response(
                    id,
                    "session metadata connection is unavailable",
                ));
                return;
            };
            let capture = match action.as_str() {
                "capture" => {
                    let Some(token) = request.remove("receipt").and_then(|value| {
                        value
                            .as_str()
                            .and_then(|value| uuid::Uuid::parse_str(value).ok())
                    }) else {
                        let _ =
                            out.send(Self::error_response(id, "invalid session metadata request"));
                        return;
                    };
                    match receipts.reserve(token, std::time::Instant::now()) {
                        Ok(generation) => Some((token, generation)),
                        Err(error) => {
                            let _ = out.send(Self::error_response(id, error));
                            return;
                        }
                    }
                }
                "release" => {
                    let Some(token) = request
                        .get("receipt")
                        .and_then(serde_json::Value::as_str)
                        .and_then(|value| uuid::Uuid::parse_str(value).ok())
                    else {
                        let _ =
                            out.send(Self::error_response(id, "invalid session metadata request"));
                        return;
                    };
                    // Admission of an earlier mutation already copied its raw
                    // receipt. Releasing it fences future requests without
                    // cancelling work that has already reached the writer.
                    receipts.release(token, std::time::Instant::now());
                    let result = Utf16JsonProjection::parse(r#"{"ok":true}"#)
                        .expect("static metadata response is valid JSON");
                    let _ = out.send(Frame::Response(BridgeResponse {
                        id,
                        result: Some(result),
                        error: None,
                    }));
                    return;
                }
                "rename" | "touch" | "verify" => {
                    let receipt = request
                        .get("receipt")
                        .and_then(serde_json::Value::as_str)
                        .and_then(|value| uuid::Uuid::parse_str(value).ok())
                        .and_then(|token| receipts.get(token, std::time::Instant::now()));
                    let Some(receipt) = receipt else {
                        let _ = out.send(Self::error_response(
                            id,
                            "session metadata receipt is unavailable",
                        ));
                        return;
                    };
                    request.insert(
                        "receipt".into(),
                        serde_json::Value::String(receipt.to_owned()),
                    );
                    None
                }
                _ => {
                    let _ = out.send(Self::error_response(id, "invalid session metadata request"));
                    return;
                }
            };
            (connection, capture)
        };
        let params = match serialize_source(&serde_json::Value::Object(request)) {
            Ok(params) => params,
            Err(_) => {
                if let Some((token, generation)) = capture {
                    self.metadata_receipts
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .cancel_reservation(token, generation);
                }
                let _ = out.send(Self::error_response(id, "invalid session metadata request"));
                return;
            }
        };
        let Some(work) = self.metadata_work.begin() else {
            if let Some((token, generation)) = capture {
                self.metadata_receipts
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .cancel_reservation(token, generation);
            }
            let _ = out.send(Self::error_response(
                id,
                "session metadata is busy or shutting down",
            ));
            return;
        };
        let receipts = self.metadata_receipts.clone();
        // Writer I/O can wait behind another durable append. Do not hold the
        // turn gate or block priority cancellation; the captured sink belongs
        // only to this connection.
        tokio::spawn(async move {
            let _work = work;
            let result = router.session_metadata(params).await;
            let result = match capture {
                Some((token, generation)) => {
                    let mut state = receipts.lock().unwrap_or_else(|poison| poison.into_inner());
                    if state.connection != Some(connection) {
                        Err("session metadata connection is unavailable".to_string())
                    } else {
                        match result {
                            Ok(value) => match value.string_at("/receipt") {
                                Some(raw) if !raw.is_empty() && raw.len() <= 128_000 => state
                                    .finish_capture(
                                        token,
                                        generation,
                                        raw.to_owned(),
                                        std::time::Instant::now(),
                                    )
                                    .and_then(|()| {
                                        serialize_source(
                                            &serde_json::json!({"receipt": token.to_string()}),
                                        )
                                    }),
                                _ => {
                                    state.cancel_reservation(token, generation);
                                    Err("invalid session metadata response".into())
                                }
                            },
                            Err(error) => {
                                state.cancel_reservation(token, generation);
                                Err(error)
                            }
                        }
                    }
                }
                None => result,
            };
            let response = match result {
                Ok(result) => Frame::Response(BridgeResponse {
                    id,
                    result: Some(result),
                    error: None,
                }),
                Err(error) => Self::error_response(id, error),
            };
            let _ = out.send(response);
        });
    }

    fn error_response(id: u64, message: impl Into<ClientTextDto>) -> Frame {
        Frame::Response(BridgeResponse {
            id,
            result: None,
            error: Some(BridgeWireError {
                code: -32600,
                message: message.into(),
            }),
        })
    }

    /// Handle the opening `hello` handshake frame (F2-07).
    ///
    /// The handshake exchanges TWO independently-versioned numbers (governing
    /// decision §0.10): the wire-envelope [`BRIDGE_PROTOCOL_VERSION`]
    /// ([`ClientHello::protocol_version`]) and the DTO-contract
    /// `CLIENT_PROTOCOL_VERSION` ([`Capabilities::client_protocol_version`]). A
    /// MAJOR-version mismatch in EITHER refuses the connection: we reply with a
    /// [`BridgeResponse`] error (no [`ServerHello`]) and leave `handshaken`
    /// false, so no subsequent command is routed. A compatible handshake replies
    /// with our [`ServerHello`] and flips `handshaken`.
    async fn handle_hello(&self, request_id: u64, hello: ClientHello) {
        if self.handshake_refused.load(Ordering::SeqCst) {
            if let Some(sink) = self.out.lock().await.as_ref() {
                let _ = sink.send(Self::error_response(
                    request_id,
                    "connection handshake was already refused",
                ));
            }
            return;
        }
        let bridge_ok = version_compatible(BRIDGE_PROTOCOL_VERSION, &hello.protocol_version);
        let server_caps = Capabilities {
            realtime_audio: self
                .router
                .as_ref()
                .is_some_and(|router| router.realtime_audio_supported()),
            ..Capabilities::default()
        };
        let client_ok = version_compatible(
            &server_caps.client_protocol_version,
            &hello.capabilities.client_protocol_version,
        );

        let response = if bridge_ok && client_ok {
            if let Some(responder) = self.audio_responder.as_ref() {
                responder.update_capabilities(hello.capabilities.audio.clone());
            }
            if let Some(rpc) = self.media_service_rpc.as_ref() {
                rpc.update_local_session_modes(
                    hello
                        .capabilities
                        .media_session_modes
                        .as_deref()
                        .unwrap_or_default(),
                );
            }
            self.handshaken.store(true, Ordering::SeqCst);
            BridgeResponse {
                id: request_id,
                result: Some(
                    serialize_source(&ServerHello {
                        protocol_version: BRIDGE_PROTOCOL_VERSION.to_string(),
                        server_name: concat!("lingxi-bridge-server/", env!("CARGO_PKG_VERSION"))
                            .to_string(),
                        capabilities: server_caps,
                    })
                    .expect("ServerHello serializes"),
                ),
                error: None,
            }
        } else {
            // Mark the connection refused so every SUBSEQUENT command is dropped
            // (the load-bearing F2-07 guarantee, governing decision §0.10): a
            // peer that disagrees on a breaking version is not merely told "no",
            // it is barred from driving the engine.
            self.handshake_refused.store(true, Ordering::SeqCst);
            // Name WHICH version refused (both may be incompatible at once).
            let message = match (bridge_ok, client_ok) {
                (false, false) => format!(
                    "incompatible bridge protocol version (server {BRIDGE_PROTOCOL_VERSION}, \
                     client {}) and client-protocol version (server {}, client {})",
                    hello.protocol_version,
                    server_caps.client_protocol_version,
                    hello.capabilities.client_protocol_version,
                ),
                (false, true) => format!(
                    "incompatible bridge protocol version (server {BRIDGE_PROTOCOL_VERSION}, \
                     client {})",
                    hello.protocol_version,
                ),
                (true, false) => format!(
                    "incompatible client-protocol version (server {}, client {})",
                    server_caps.client_protocol_version, hello.capabilities.client_protocol_version,
                ),
                (true, true) => unreachable!("the accept branch already handled both-compatible"),
            };
            BridgeResponse {
                id: request_id,
                result: None,
                error: Some(BridgeWireError {
                    // JSON-RPC "invalid request" range; the version disagreement
                    // is a structural rejection of the opening frame.
                    code: -32600,
                    message: message.into(),
                }),
            }
        };

        if let Some(sink) = self.out.lock().await.as_ref() {
            let _ = sink.send(Frame::Response(response));
            if self.handshaken.load(Ordering::SeqCst) {
                self.cron_requests
                    .replay(|event| sink.send(Frame::Event(event)))
                    .await;
            }
        }
    }

    /// Route one decoded [`ClientCommand`].
    fn policy_refusal_projection(
        error: &harness_runtime::desktop::PolicyHelperStartupError,
    ) -> Utf16JsonProjection {
        error
            .diagnostic()
            .cloned()
            .unwrap_or_else(|| error.field_path().into())
    }

    fn refusal_error_event(
        error: &harness_runtime::desktop::PolicyHelperStartupError,
    ) -> ClientEvent {
        let message = ClientTextDto::from_projection(&Self::policy_refusal_projection(error))
            .expect("policy refusal message is a root string");
        ClientEvent::Error {
            kind: ErrorKindDto::Rejected,
            message,
        }
    }

    async fn reject_if_policy_refused(&self, slash_turn_id: Option<u64>) -> bool {
        let Some(error) = self
            .policy_helper_refusal
            .as_ref()
            .and_then(harness_runtime::desktop::PolicyHelperRefusalProbe::current)
        else {
            return false;
        };
        let display = Self::policy_refusal_projection(&error);
        let sink = self.unscoped_event_sink();
        sink.emit(Self::refusal_error_event(&error)).await;
        emit_slash_terminal_failure(
            sink.as_ref(),
            slash_turn_id,
            ClientTextDto::from_projection(&display)
                .expect("policy refusal display is a root string"),
        )
        .await;
        true
    }

    #[cfg(test)]
    async fn dispatch(&self, command: ClientCommand) {
        self.dispatch_with_priority(command, None).await;
    }

    async fn dispatch_with_priority(
        &self,
        command: ClientCommand,
        priority: Option<ComposerPriority>,
    ) {
        if matches!(&command, ClientCommand::RequestExit) && self.resume_interactions.cancel(None) {
            self.drain_parked_interactions().await;
        }
        let slash_turn_id = match &command {
            ClientCommand::RunSlashCommand { turn_id, .. } => *turn_id,
            _ => None,
        };
        if self.reject_if_policy_refused(slash_turn_id).await {
            return;
        }
        if self
            .driver
            .as_ref()
            .and_then(|d| d.desktop_assistance())
            .is_some_and(|d| d.is_active())
            && matches!(
                &command,
                ClientCommand::SendPrompt { .. }
                    | ClientCommand::SendAudioPrompt { .. }
                    | ClientCommand::RunSlashCommand { .. }
                    | ClientCommand::SetPermissionMode { .. }
                    | ClientCommand::SideChatSubmit { .. }
                    | ClientCommand::SideChatCreate { .. }
                    | ClientCommand::TaskMessage { .. }
                    | ClientCommand::StartRealtimeAudio { .. }
            )
        {
            self.event_sink().emit(ClientEvent::SystemNotice {
                message: "Stop desktop assistance before changing the session or sending another prompt.".into(),
                is_error: true,
            }).await;
            return;
        }
        let command = match command {
            ClientCommand::SendAudioPrompt {
                session_id,
                profile_id,
                model,
                text,
                wav_base64,
                turn_id,
            } => {
                let bound = match self.router.as_ref() {
                    Some(router) => router.audio_session_context().await,
                    None => (None, None, None),
                };
                let current = match self.driver.as_ref() {
                    Some(driver) => driver.current_session_id().await,
                    None => None,
                };
                let caption = if !self.turn_running.load(Ordering::SeqCst)
                    && current.as_ref() == Some(&session_id)
                    && bound.0 == current
                    && bound.1.as_ref() == Some(&profile_id)
                {
                    llm_runtime::recorded_prompt::stage(
                        session_id, profile_id, model, text, wav_base64,
                    )
                    .ok()
                } else {
                    None
                };
                let Some(caption) = caption else {
                    let sink = self.unscoped_event_sink();
                    let message: ClientTextDto =
                        "Invalid recording or stale audio destination.".into();
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Rejected,
                        message: message.clone(),
                    })
                    .await;
                    emit_slash_terminal_failure(sink.as_ref(), Some(turn_id), message).await;
                    return;
                };
                ClientCommand::SendPrompt {
                    text: caption.into(),
                    prompt_mode: None,
                    images: Vec::new(),
                    turn_id: Some(turn_id),
                    visualization_context: None,
                }
            }
            other => other,
        };
        if matches!(
            &command,
            ClientCommand::SendPrompt { .. } | ClientCommand::TaskMessage { .. }
        ) {
            if let Some(registry) = &self.task_notification_registry {
                registry.update_shell_session_activity(
                    true,
                    self.turn_running.load(Ordering::SeqCst),
                    true,
                );
            }
        }
        match command {
            command @ (ClientCommand::StartRealtimeAudio { .. }
            | ClientCommand::RealtimeAudioInput { .. }
            | ClientCommand::StopRealtimeAudio) => {
                if let Some(router) = self.router.clone() {
                    router.route(command, self.unscoped_event_sink()).await;
                } else {
                    self.unscoped_event_sink()
                        .emit(ClientEvent::Error {
                            kind: ErrorKindDto::Rejected,
                            message: "native realtime audio controller is not installed".into(),
                        })
                        .await;
                }
            }
            command @ (ClientCommand::SideChatCreate { .. }
            | ClientCommand::SideChatList {}
            | ClientCommand::SideChatGet { .. }
            | ClientCommand::SideChatEnd { .. }
            | ClientCommand::SideChatSubmit { .. }) => {
                let sink = self.unscoped_event_sink();
                if let Some(router) = self.router.clone() {
                    router.route(command, sink).await;
                } else {
                    let (request_id, side_id) = match &command {
                        ClientCommand::SideChatCreate { request_id, .. } => {
                            (Some(request_id.clone()), None)
                        }
                        ClientCommand::SideChatGet { side_id }
                        | ClientCommand::SideChatEnd { side_id } => (None, Some(side_id.clone())),
                        ClientCommand::SideChatSubmit {
                            side_id,
                            request_id,
                            ..
                        } => (Some(request_id.clone()), Some(side_id.clone())),
                        ClientCommand::SideChatList {} => (None, None),
                        _ => unreachable!("side-chat command group is exhaustive"),
                    };
                    sink.emit(ClientEvent::SideChatError {
                        request_id,
                        side_id,
                        message: "side chat command router is unavailable".into(),
                    })
                    .await;
                }
            }
            ClientCommand::UiAttach { surface, client_id } => {
                let _lifecycle = self.ui_lifecycle_gate.lock().await;
                let mut owned = self.ui_attached_clients.lock().await;
                if !owned.contains(&client_id) {
                    if let Some(driver) = self.driver.as_ref() {
                        if driver.ui_attach(&client_id, surface).await {
                            owned.insert(client_id);
                        }
                    }
                }
            }
            ClientCommand::UiDetach { client_id } => {
                let _lifecycle = self.ui_lifecycle_gate.lock().await;
                let was_owned = self.ui_attached_clients.lock().await.remove(&client_id);
                if was_owned {
                    if let Some(driver) = self.driver.as_ref() {
                        driver.ui_detach(&client_id).await;
                    }
                }
            }
            ClientCommand::UiRender {
                request_id,
                request_json,
            } => {
                self.dispatch_mod_ui_control(request_id, request_json, "ui_render")
                    .await;
            }
            ClientCommand::UiMessage {
                request_id,
                request_json,
            } => {
                self.dispatch_mod_ui_control(request_id, request_json, "ui_message")
                    .await;
            }
            ClientCommand::UiClientFault {
                request_id,
                request_json,
            } => {
                self.dispatch_mod_ui_control(request_id, request_json, "ui_client_fault")
                    .await;
            }
            ClientCommand::UiClientPress {
                request_id,
                request_json,
            } => {
                self.dispatch_mod_ui_control(request_id, request_json, "ui_client_press")
                    .await;
            }
            ClientCommand::UiPress {
                request_id,
                request_json,
            } => {
                self.dispatch_mod_ui_control(request_id, request_json, "ui_press")
                    .await;
            }
            ClientCommand::UiInput {
                request_id,
                request_json,
            } => {
                self.dispatch_mod_ui_control(request_id, request_json, "ui_input")
                    .await;
            }
            ClientCommand::UiSelect {
                request_id,
                request_json,
            } => {
                self.dispatch_mod_ui_control(request_id, request_json, "ui_select")
                    .await;
            }
            ClientCommand::UiClientModule { request_id, plugin } => {
                let request_json = serde_json::json!({
                    "subtype": "ui_client_module",
                    "plugin": plugin,
                })
                .to_string();
                self.dispatch_mod_ui_control(request_id, request_json, "ui_client_module")
                    .await;
            }
            ClientCommand::UiClientOperation {
                request_id,
                operation_json,
            } => {
                self.dispatch_mod_ui_client_operation(request_id, operation_json)
                    .await;
            }
            ClientCommand::SendPrompt {
                text,
                images,
                turn_id,
                visualization_context,
                ..
            } => {
                if let Some(driver) = &self.driver {
                    if let Ok(submission) = String::from_utf16(&text.code_units) {
                        driver
                            .record_prompt_suggestion_submission(&submission)
                            .await;
                    }
                }
                let text = self
                    .visualization_followup(text.into_projection(), visualization_context.as_ref())
                    .await;
                if let Some(router) = &self.router {
                    router.stop_realtime_audio().await;
                }
                if let Some(priority) = priority.filter(|_| {
                    turn_id.is_some_and(|id| id > 0)
                        && images.is_empty()
                        && visualization_context.is_none()
                }) {
                    self.handle_prompt_seed_with_batch(
                        text,
                        images,
                        turn_id,
                        None,
                        None,
                        None,
                        Some(priority),
                    )
                    .await;
                } else {
                    self.handle_send_prompt(text, images, turn_id).await;
                }
            }
            ClientCommand::ScheduledRunTurn {
                run_id,
                prompt,
                model,
                reasoning,
            } => {
                self.handle_prompt_seed(
                    prompt.into(),
                    Vec::new(),
                    None,
                    Some((run_id, model, reasoning)),
                )
                .await;
            }
            ClientCommand::Cancel { turn_id } => {
                self.cancel_active_turn(turn_id).await;
            }
            ClientCommand::ApprovePermission {
                request_id,
                response,
            } => {
                self.resolve_permission(request_id, response).await;
            }
            ClientCommand::DenyPermission { request_id } => {
                self.resolve_permission(request_id, PermissionResponseDto::Deny)
                    .await;
            }
            ClientCommand::ApproveComputerAccess {
                request_id,
                response,
            } => {
                self.resolve_computer_access(request_id, response).await;
            }
            ClientCommand::DenyComputerAccess { request_id } => {
                self.deny_computer_access(request_id).await;
            }
            ClientCommand::DecisionConfigurationChanged { configured } => {
                if let Some(responder) = &self.decision_responder {
                    responder.configure(configured);
                }
            }
            ClientCommand::DecisionResponse {
                request_id,
                result_json,
            } => {
                if let Some(responder) = &self.decision_responder {
                    responder.resolve(&request_id, &result_json);
                }
            }
            ClientCommand::DataResponse {
                request_id,
                result_json,
            } => {
                if let Some(responder) = &self.data_responder {
                    responder.resolve(&request_id, &result_json);
                }
            }
            ClientCommand::AudioResponse { identity, result } => {
                self.resolve_audio(identity, result).await;
            }
            ClientCommand::MediaDeviceResponse { response } => {
                self.resolve_media_device(response).await;
            }
            ClientCommand::MediaConnectionResponse { response } => {
                self.resolve_media_connection(response).await;
            }
            ClientCommand::MediaServiceRequest { request } => {
                self.dispatch_media_service_request(request).await;
            }
            ClientCommand::GetAudioSessionContext { request_id } => {
                // This is an ordinary frame, so a prior New/Resume callback has
                // finished its owner transition before the snapshot is read.
                let session_id = match self.driver.as_ref() {
                    Some(driver) => driver.current_session_id().await,
                    None => None,
                };
                let (router_session, profile_id, account_scope) = match self.router.as_ref() {
                    Some(router) => router.audio_session_context().await,
                    None => (None, None, None),
                };
                let (profile_id, account_scope) =
                    if session_id.is_some() && session_id == router_session {
                        (profile_id, account_scope)
                    } else {
                        (None, None)
                    };
                let media_owner = match (self.media_service_rpc.as_ref(), session_id.as_deref()) {
                    (Some(rpc), Some(session_id)) => rpc.media_owner_for_session(session_id).await,
                    _ => None,
                };
                let event = ClientEvent::AudioSessionContext {
                    request_id,
                    session_id,
                    profile_id,
                    account_scope,
                    media_owner,
                };
                if let Some(sink) = self.out.lock().await.as_ref() {
                    let _ = sink.send(Frame::Event(event));
                }
            }
            ClientCommand::MediaControlResponse { response } => {
                self.resolve_media_control(response).await;
            }
            ClientCommand::UpdateAudioCapabilities { capabilities } => {
                self.update_audio_capabilities(capabilities).await;
            }
            ClientCommand::UpdateMediaSessionModes { modes } => {
                if let Some(rpc) = self.media_service_rpc.as_ref() {
                    rpc.update_local_session_modes(&modes);
                }
            }
            ClientCommand::AnswerAskUserQuestion {
                request_id,
                answers,
            } => {
                self.resolve_ask_user_question(request_id, answers).await;
            }
            ClientCommand::CancelAskUserQuestion { request_id } => {
                self.cancel_ask_user_question(request_id).await;
            }
            // Manual compaction is a connection-scoped command and is valid
            // while no turn owns the event stream. Its completion must bypass
            // the late-turn filter; automatic in-turn compaction continues to
            // flow through `FrameEventSink` and remains owner-scoped.
            ClientCommand::ForceCompact => {
                let _handoff = self.turn_handoff.lock().await;
                // Do not queue on the orchestrator's turn gate in this input
                // loop: its owner may need a permission reply from this socket.
                if self.turn_running.load(Ordering::SeqCst) {
                    self.unscoped_event_sink()
                        .emit(ClientEvent::Error {
                            kind: ErrorKindDto::Protocol,
                            message: "cannot compact the session while a turn is in flight".into(),
                        })
                        .await;
                    return;
                }
                let _transition = TransitionScope::begin(&self.transition_active);
                let cancellation = CancellationToken::new();
                let Some(_compact_work) = self.compact_work.begin(cancellation.clone()) else {
                    return;
                };
                if let Some(router) = self.router.clone() {
                    router
                        .force_compact_with_cancel(cancellation, self.unscoped_event_sink())
                        .await;
                } else {
                    tracing::debug!(
                        "bridge-server: force compact not routed (no CommandRouter bound)"
                    );
                }
            }
            // A raw slash command is admitted before expansion. Busy requests
            // are queued as singleton raw inputs and are not dispatched until
            // the between-turn drain claims them.
            ClientCommand::RunSlashCommand {
                raw,
                images,
                turn_id,
            } => {
                let raw_source = raw.clone().into_projection();
                let Some(driver) = self.driver.clone() else {
                    let message = "slash command requires a session driver";
                    let sink = self.unscoped_event_sink();
                    sink.emit(ClientEvent::Error {
                        kind: ErrorKindDto::Rejected,
                        message: message.into(),
                    })
                    .await;
                    emit_slash_terminal_failure(sink.as_ref(), turn_id, message.into()).await;
                    return;
                };

                let _handoff = self.turn_handoff.lock().await;
                if self.turn_running.load(Ordering::SeqCst) {
                    if let Some(router) = self
                        .router
                        .as_ref()
                        .filter(|_| command_api::builtins::is_goal_clear_command(&raw_source))
                    {
                        // Goal clear retires the evaluator immediately and owns no turn.
                        // Release the handoff before running the router or publishing events.
                        drop(_handoff);
                        if self.reject_if_policy_refused(turn_id).await {
                            return;
                        }
                        let context = command_api::ModCommandRunContext {
                            origin: serde_json::json!({"kind":"bridge"}),
                            is_fullscreen: false,
                            columns: 80,
                        };
                        let outcome = command_api::with_mod_command_context(
                            context,
                            router.dispatch_slash(raw_source, CancellationToken::new()),
                        )
                        .await;
                        let (display, is_error) = match outcome.map(|outcome| outcome.result) {
                            Some(lingxi_core::host::SlashDispatchResult::Handled { display }) => {
                                (display, false)
                            }
                            Some(lingxi_core::host::SlashDispatchResult::Failed { diagnostic }) => {
                                (crate::router::slash_failure_display(&diagnostic), true)
                            }
                            _ => ("Goal clear was not handled".into(), true),
                        };
                        self.unscoped_event_sink()
                            .emit(ClientEvent::SlashCommandResult {
                                turn_id,
                                display: ClientTextDto::from_projection(&display)
                                    .expect("slash display is a root string"),
                                is_error,
                            })
                            .await;
                        return;
                    }
                    let requires_idle_turn = match self.router.as_ref() {
                        Some(router) => router.requires_idle_turn_for_slash(&raw_source).await,
                        None => false,
                    };
                    if requires_idle_turn {
                        self.unscoped_event_sink()
                            .emit(ClientEvent::SlashCommandResult {
                                turn_id,
                                display: ClientTextDto::from_projection(
                                    &"this command requires an idle session".into(),
                                )
                                .expect("slash failure display is a root string"),
                                is_error: true,
                            })
                            .await;
                        return;
                    }
                }
                if let Some(gate) = self.active_turn.gate() {
                    gate.set_session_id(driver.current_session_id().await);
                }
                let mut queued_payloads = self.queued_prompt_payloads.lock().await;
                let queued_command = prompt_command(raw_source.clone());
                let admit = || {
                    if self
                        .turn_running
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                    {
                        SlashAdmission::Owned(self.active_turn.begin(turn_id))
                    } else {
                        queued_payloads.insert(
                            queued_command.uuid.clone(),
                            QueuedPromptPayload {
                                images: images.clone(),
                                turn_id,
                                mid_turn_request: None,
                                prompt_inputs: None,
                                trace_context: telemetry::otel::capture_current_trace_context(),
                            },
                        );
                        SlashAdmission::Queued(queued_command)
                    }
                };
                let admission = match &self.policy_helper_refusal {
                    Some(probe) => probe.with_not_refused(admit),
                    None => Some(admit()),
                };
                drop(queued_payloads);
                let Some(admission) = admission else {
                    drop(_handoff);
                    if !self.reject_if_policy_refused(turn_id).await {
                        emit_slash_terminal_failure(
                            self.unscoped_event_sink().as_ref(),
                            turn_id,
                            "Slash command was rejected by policy helper".into(),
                        )
                        .await;
                    }
                    return;
                };
                let (generation, cancellation) = match admission {
                    SlashAdmission::Queued(command) => {
                        let queued_uuid = command.uuid.clone();
                        self.queue.enqueue(command).await;
                        if self
                            .policy_helper_refusal
                            .as_ref()
                            .is_some_and(|probe| probe.current().is_some())
                        {
                            self.queued_prompt_payloads
                                .lock()
                                .await
                                .remove(&queued_uuid);
                            self.queue
                                .remove(std::slice::from_ref(&queued_uuid), "policy helper refusal")
                                .await;
                            drop(_handoff);
                            if !self.reject_if_policy_refused(turn_id).await {
                                emit_slash_terminal_failure(
                                    self.unscoped_event_sink().as_ref(),
                                    turn_id,
                                    "Slash command was rejected by policy helper".into(),
                                )
                                .await;
                            }
                            return;
                        }
                        drop(_handoff);
                        if let Some(registry) = &self.task_notification_registry {
                            registry.update_shell_session_activity(true, true, true);
                        }
                        return;
                    }
                    SlashAdmission::Owned(owner) => {
                        drop(_handoff);
                        owner
                    }
                };
                let owner = BridgeSlashOwnerContext {
                    driver,
                    active_turn: self.active_turn.clone(),
                    interactions: TurnInteractions {
                        gate: self.gate.clone(),
                        computer_access_broker: self.computer_access_broker.clone(),
                        ask_user_question_broker: self.ask_user_question_broker.clone(),
                        tool_names: self.tool_names.clone(),
                    },
                    queue: self.queue.clone(),
                    queued_prompt_payloads: self.queued_prompt_payloads.clone(),
                    loop_runtime: self.loop_runtime.clone(),
                    turn_handoff: self.turn_handoff.clone(),
                    turn_running: self.turn_running.clone(),
                    mod_drain: self.mod_queue_drain(),
                    task_notification_registry: self.task_notification_registry.clone(),
                };
                let task = tokio::spawn(run_owned_bridge_slash(
                    raw_source,
                    images,
                    turn_id,
                    generation,
                    cancellation,
                    owner,
                    telemetry::otel::capture_current_trace_context(),
                ));
                *self
                    .active_turn_task
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner()) = Some(task);
            }
            command @ ClientCommand::ForkSession { .. } => {
                let _handoff = self.turn_handoff.lock().await;
                if self.turn_running.load(Ordering::SeqCst) {
                    self.unscoped_event_sink()
                        .emit(ClientEvent::Error {
                            kind: ErrorKindDto::Rejected,
                            message: "cannot fork a session while a turn is in flight".into(),
                        })
                        .await;
                    return;
                }
                if let Some(router) = &self.router {
                    router.route(command, self.unscoped_event_sink()).await;
                }
            }
            command @ (ClientCommand::ClearSession
            | ClientCommand::NewSession { .. }
            | ClientCommand::ResumeSession { .. }) => {
                let _handoff = self.turn_handoff.lock().await;
                // The connection owns the actual run loop, including follow-ups.
                // Never wait for the SDK turn gate from an ordinary callback:
                // disconnect must finish that callback before draining prompts.
                if self.turn_running.load(Ordering::SeqCst) {
                    self.unscoped_event_sink()
                        .emit(ClientEvent::Error {
                            kind: ErrorKindDto::Protocol,
                            message: "cannot replace the session while a turn is in flight".into(),
                        })
                        .await;
                    return;
                }
                let prepared = if let Some(router) = &self.router {
                    match router.preflight_session_transition(&command).await {
                        Ok(prepared) => prepared,
                        Err((kind, message)) => {
                            self.unscoped_event_sink()
                                .emit(ClientEvent::Error {
                                    kind,
                                    message: message.into(),
                                })
                                .await;
                            return;
                        }
                    }
                } else {
                    None
                };
                let _transition = TransitionScope::begin(&self.transition_active);
                // Close media admission before the router can change sessions.
                // If that change fails, update_owner below restores the same
                // logical owner using a freshly drained attachment.
                if let Some(rpc) = self.media_service_rpc.as_ref() {
                    if self.router.is_none() || self.driver.is_none() {
                        self.unscoped_event_sink()
                            .emit(ClientEvent::Error {
                                kind: ErrorKindDto::Internal,
                                message:
                                    "media session transition requires a bound router and driver"
                                        .into(),
                            })
                            .await;
                        return;
                    }
                    if let Err(error) = rpc.prepare_owner_transition().await {
                        self.unscoped_event_sink()
                            .emit(ClientEvent::Error {
                                kind: ErrorKindDto::Internal,
                                message: format!("media owner transition could not begin: {error}")
                                    .into(),
                            })
                            .await;
                        return;
                    }
                }
                // Only an admitted replacement owns timer teardown.
                if let Some(router) = &self.router {
                    router.stop_realtime_audio().await;
                }
                self.stop_loop_for_session_transition().await;
                if let Some(router) = &self.router {
                    let resume_lease =
                        if let ClientCommand::ResumeSession { session_id, .. } = &command {
                            Some(self.begin_resume_interaction(Some(session_id)))
                        } else {
                            None
                        };
                    // Session transitions have no active turn. Their restored
                    // usage and notices are connection snapshots, not live
                    // model output. Keep the normal event sink owner-scoped so
                    // late output from an old turn is still dropped.
                    router
                        .route_prepared_session_transition(
                            command,
                            prepared,
                            self.unscoped_event_sink(),
                        )
                        .await;
                    if let Some(lease) = resume_lease {
                        if self.finish_resume_interaction(lease).await {
                            self.unscoped_event_sink()
                                .emit(ClientEvent::Error {
                                    kind: ErrorKindDto::Rejected,
                                    message: "session resume was cancelled".into(),
                                })
                                .await;
                        }
                    }
                }
                if let (Some(rpc), Some(driver)) =
                    (self.media_service_rpc.as_ref(), self.driver.as_ref())
                {
                    if let Some(session_id) = driver.current_session_id().await {
                        if let Err(error) = rpc
                            .update_owner_with_router(
                                media_api::MediaOwner::Session { session_id },
                                self.router.as_ref(),
                            )
                            .await
                        {
                            tracing::warn!(
                                %error,
                                "media owner transition remains fail-closed after session change"
                            );
                            self.unscoped_event_sink()
                                .emit(ClientEvent::Error {
                                    kind: ErrorKindDto::Internal,
                                    message: format!(
                                        "media owner transition is pending and owner-bound media requests remain unavailable: {error}"
                                    )
                                    .into(),
                                })
                                .await;
                        }
                    }
                }
                self.refresh_permission_session().await;
            }
            command @ ClientCommand::SetModel { .. } => {
                if let Some(router) = &self.router {
                    router.stop_realtime_audio().await;
                    router.route(command, self.unscoped_event_sink()).await;
                }
            }
            // The FULL command surface (model, listings, slash, tasks, session
            // control) is delegated to the bound [`CommandRouter`] (F2-08), which
            // reaches the engine handles and pushes replies out through the
            // connection's event sink. A skeleton connection with no router
            // (F2-05/06/07) silently drops these.
            other => {
                if let Some(router) = self.router.clone() {
                    router.route(other, self.event_sink()).await;
                } else {
                    tracing::debug!("bridge-server: command not routed (no CommandRouter bound)");
                }
            }
        }
    }

    /// Handle an inbound [`ClientCommand::SendPrompt`] (enqueue-or-spawn).
    ///
    /// Parity twin of print.ts run()'s `running` guard (L1866) + queue path:
    ///
    /// - If the single turn-drain loop is ALREADY running, the prompt is
    ///   ENQUEUED (priority `Next`, the default for direct prompt input) rather
    ///   than spawning a SECOND concurrent turn — two `run_turn`s would race on
    ///   the shared `session.history`. The owning loop drains it as a follow-up.
    /// - Otherwise this prompt WINS the `turn_running` flag and OWNS the loop:
    ///   it runs the seed prompt, then drains every queued main-thread command
    ///   as a follow-up turn before clearing the flag (port of print.ts:2371-2406
    ///   `do { drainCommandQueue() } while(...)`).
    ///
    /// The loop is SPAWNED so `on_frame` returns promptly and the read loop
    /// stays free to service the approval that unblocks a parked permission
    /// `check()`. The guard is on `SendPrompt` only; permission frames are never
    /// queued (see [`Self::resolve_permission`]).
    ///
    /// Follow-up input carrying images or a turn ID is retained as one whole
    /// prompt. Plain uncorrelated text can still enter the SDK's mid-turn batch;
    /// metadata-bearing input runs independently after the current turn.
    async fn stop_loop_for_session_transition(&self) {
        stop_loop_for_session_transition_parts(
            &self.queue,
            self.driver.as_ref(),
            &self.mod_commands,
            &self.mod_prompts,
            &self.loop_runtime,
        )
        .await;
    }

    /// A follow-up from a widget carries that revision's confirmed state,
    /// snapshotted now (at send or enqueue time) ahead of the typed text.
    async fn visualization_followup(
        &self,
        text: Utf16JsonProjection,
        context: Option<&client::protocol::message::VisualizationRefDto>,
    ) -> Utf16JsonProjection {
        let (Some(visualization), Some(context), Some(driver)) =
            (&self.visualization, context, &self.driver)
        else {
            return text;
        };
        let Some(session_id) = driver.current_session_id().await else {
            return text;
        };
        harness_runtime::inline_visualization::followup_text(
            visualization.fs.clone(),
            &visualization.config_home,
            &session_id,
            Some(context),
            text,
        )
        .await
    }

    fn spawn_queue_drain_loop(&self, driver: Arc<dyn TurnDriver>) {
        let queue = self.queue.clone();
        let queued_prompt_payloads = self.queued_prompt_payloads.clone();
        let loop_runtime = self.loop_runtime.clone();
        let turn_running = self.turn_running.clone();
        let turn_handoff = self.turn_handoff.clone();
        let active_turn = self.active_turn.clone();
        let interactions = TurnInteractions {
            gate: self.gate.clone(),
            computer_access_broker: self.computer_access_broker.clone(),
            ask_user_question_broker: self.ask_user_question_broker.clone(),
            tool_names: self.tool_names.clone(),
        };
        let mod_drain = self.mod_queue_drain();
        let task = tokio::spawn(async move {
            loop {
                if mod_drain
                    .policy_helper_refusal
                    .as_ref()
                    .is_some_and(|probe| probe.current().is_some())
                {
                    let _handoff = turn_handoff.lock().await;
                    turn_running.store(false, Ordering::SeqCst);
                    break;
                }
                drain_main_thread(
                    &driver,
                    &queue,
                    &loop_runtime,
                    &active_turn,
                    &interactions,
                    &queued_prompt_payloads,
                    &turn_handoff,
                    Some(&mod_drain),
                )
                .await;
                let _handoff = turn_handoff.lock().await;
                turn_running.store(false, Ordering::SeqCst);
                if mod_drain
                    .policy_helper_refusal
                    .as_ref()
                    .is_some_and(|probe| probe.current().is_some())
                {
                    break;
                }
                if queue.has_main_thread_commands().await
                    && turn_running
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                {
                    continue;
                }
                break;
            }
        });
        *self
            .active_turn_task
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(task);
    }

    async fn handle_send_prompt(
        &self,
        text: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        turn_id: Option<u64>,
    ) {
        self.handle_prompt_seed(text, images, turn_id, None).await;
    }

    async fn handle_prompt_seed(
        &self,
        text: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        turn_id: Option<u64>,
        scheduled: Option<(
            String,
            String,
            client::protocol::controls::ReasoningSelectionDto,
        )>,
    ) {
        self.handle_prompt_seed_with_batch(text, images, turn_id, scheduled, None, None, None)
            .await;
    }

    async fn handle_prompt_batch_seed(
        &self,
        inputs: Vec<orchestrator::QueuedPromptInput>,
        turn_id: Option<u64>,
    ) {
        self.handle_prompt_seed_with_batch(
            Utf16JsonProjection::from(""),
            Vec::new(),
            turn_id,
            None,
            Some(inputs),
            None,
            None,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_prompt_seed_with_batch(
        &self,
        text: Utf16JsonProjection,
        images: Vec<ImageRefDto>,
        turn_id: Option<u64>,
        scheduled: Option<(
            String,
            String,
            client::protocol::controls::ReasoningSelectionDto,
        )>,
        queued_inputs: Option<Vec<orchestrator::QueuedPromptInput>>,
        reserved_owner: Option<desktop_assistance::ReservedDesktop>,
        priority: Option<ComposerPriority>,
    ) {
        let Some(driver) = self.driver.clone() else {
            return;
        };

        let _handoff = self.turn_handoff.lock().await;
        let mut desktop_lease = None;
        let (seed_generation, seed_cancel, images, queued_inputs) = if let Some(owner) =
            reserved_owner
        {
            if !self.active_turn.owns_generation(owner.generation) {
                if let Some(sink) = self.out.lock().await.as_ref() {
                    let _ = sink.send(Self::error_response(
                        owner.request_id,
                        "desktop task expired",
                    ));
                }
                return;
            }
            let accepted = Frame::Response(BridgeResponse {
                id: owner.request_id,
                result: serialize_source(&serde_json::json!({"accepted":turn_id, "events":true}))
                    .ok(),
                error: None,
            });
            let sink = self.out.lock().await.clone();
            let updates = sink.as_ref().and_then(|out| {
                if !out.send(accepted) {
                    return None;
                }
                let mut stream = owner.lease.subscribe();
                let out = out.clone();
                let cancel = owner.cancel.clone();
                Some(tokio::spawn(async move {
                    while let Some(snapshot) = stream.next().await {
                        if !out.send(Frame::DesktopStatus(snapshot)) {
                            cancel.cancel();
                            break;
                        }
                    }
                }))
            });
            if updates.is_none() {
                owner.cancel.cancel();
            }
            desktop_lease = Some((owner.lease, updates, sink));
            (owner.generation, owner.cancel, images, queued_inputs)
        } else {
            if let Some(gate) = self.active_turn.gate() {
                gate.set_session_id(driver.current_session_id().await);
            }
            let mut payloads = self.queued_prompt_payloads.lock().await;
            let mut queue_command = prompt_command(text.clone());
            // This entry already chose model input rather than RunSlashCommand.
            // Preserve that choice when a path-like prompt waits in the queue.
            queue_command.skip_slash_commands = true;
            let mut queued_images = Some(images);
            let mut queued_inputs = Some(queued_inputs);
            let scheduled_run_id = scheduled.as_ref().map(|(run_id, _, _)| run_id.clone());
            let admit = || {
                if self
                    .turn_running
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    let owner = self.active_turn.begin(turn_id);
                    PromptSeedAdmission::Owned((
                        owner.0,
                        owner.1,
                        queued_images.take().unwrap_or_default(),
                        queued_inputs.take().unwrap_or(None),
                    ))
                } else if scheduled_run_id.is_some() {
                    PromptSeedAdmission::BusyScheduled
                } else {
                    let images = queued_images.take().unwrap_or_default();
                    let prompt_inputs = queued_inputs.take().unwrap_or(None);
                    let trace_context = telemetry::otel::capture_current_trace_context();
                    let distinct_turn =
                        !images.is_empty() || turn_id.is_some() || prompt_inputs.is_some();
                    if distinct_turn {
                        queue_command.priority =
                            priority.map_or(QueuePriority::Later, |p| p.priority);
                    }
                    let mid_turn_request = priority
                        .filter(|p| p.priority == QueuePriority::Next)
                        .map(|p| p.request_id);
                    if distinct_turn || trace_context.is_some() {
                        payloads.insert(
                            queue_command.uuid.clone(),
                            QueuedPromptPayload {
                                images,
                                turn_id,
                                mid_turn_request,
                                prompt_inputs,
                                trace_context,
                            },
                        );
                    }
                    PromptSeedAdmission::Queued(queue_command)
                }
            };
            let admission = match &self.policy_helper_refusal {
                Some(probe) => probe.with_not_refused(admit),
                None => Some(admit()),
            };
            let admission = admission.unwrap_or(PromptSeedAdmission::Refused);
            drop(payloads);
            match admission {
                PromptSeedAdmission::Owned(owner) => owner,
                PromptSeedAdmission::Queued(command) => {
                    let queued_uuid = command.uuid.clone();
                    // The connection owns a token before the spawned driver
                    // registers it. A burst of submissions can hit that gap.
                    let interrupt = (command.priority == QueuePriority::Now)
                        .then(|| self.active_turn.cancellation_target(None))
                        .flatten();
                    self.queue.enqueue(command).await;
                    if let Some((generation, cancel)) = interrupt {
                        if !cancel.is_cancelled() {
                            driver.interrupt_for_queued_prompt(&cancel);
                        }
                        // A permission or question can outlive the token. Close
                        // only the interrupted owner's interactions before the
                        // handoff can promote this prompt.
                        self.drain_cancelled_turn(generation).await;
                    }
                    if self
                        .policy_helper_refusal
                        .as_ref()
                        .is_some_and(|probe| probe.current().is_some())
                    {
                        self.queued_prompt_payloads
                            .lock()
                            .await
                            .remove(&queued_uuid);
                        self.queue
                            .remove(std::slice::from_ref(&queued_uuid), "policy helper refusal")
                            .await;
                        drop(_handoff);
                        self.reject_if_policy_refused(None).await;
                        return;
                    }
                    self.loop_runtime.invalidate_noop_streak();
                    drop(_handoff);
                    if !lingxi_core::host::env::background_tasks_disabled() {
                        if let Some(registry) = &self.task_notification_registry {
                            registry
                                    .background_all_tasks_with_reason(
                                        lingxi_core::host::task_registry::TaskBackgroundReason::DeliverMessage,
                                    )
                                    .await;
                        }
                    }
                    return;
                }
                PromptSeedAdmission::BusyScheduled => {
                    drop(_handoff);
                    if let Some((run_id, _, _)) = scheduled {
                        self.unscoped_event_sink()
                            .emit(ClientEvent::ScheduledRunFinished {
                                run_id,
                                summary: None,
                                error: Some("busy:Target session is running".into()),
                            })
                            .await;
                    }
                    return;
                }
                PromptSeedAdmission::Refused => {
                    drop(_handoff);
                    self.reject_if_policy_refused(None).await;
                    return;
                }
            }
        };
        if scheduled.is_none() && queued_inputs.is_none() {
            // A direct SendPrompt opens a client-owned turn. Unlike queued and
            // scheduled turns, its driver path does not announce itself, so
            // publish the lifecycle event after ActiveTurn admission and
            // before streamed events or permissions can arrive.
            self.event_sink()
                .emit(ClientEvent::TurnStarted { turn_id })
                .await;
        }
        self.loop_runtime.invalidate_noop_streak();

        let queue = self.queue.clone();
        let queued_prompt_payloads = self.queued_prompt_payloads.clone();
        let loop_runtime = self.loop_runtime.clone();
        let turn_running = self.turn_running.clone();
        let turn_handoff = self.turn_handoff.clone();
        let active_turn = self.active_turn.clone();
        let interactions = TurnInteractions {
            gate: self.gate.clone(),
            computer_access_broker: self.computer_access_broker.clone(),
            ask_user_question_broker: self.ask_user_question_broker.clone(),
            tool_names: self.tool_names.clone(),
        };

        let scheduled_sink = self.unscoped_event_sink();
        let mod_drain = self.mod_queue_drain();
        let trace_context = telemetry::otel::capture_current_trace_context();
        let task = tokio::spawn(async move {
            telemetry::otel::with_trace_context_future(trace_context.as_ref(), async {
                // Seed turn — the prompt that won the loop (carries its images).
                if let Some((run_id, model, reasoning)) = scheduled {
                    let result = driver
                        .run_scheduled_turn(text, model, reasoning, seed_cancel)
                        .await;
                    let (summary, error) = match result {
                        Ok(summary) => (Some(summary), None),
                        Err(error) => (None, Some(error)),
                    };
                    scheduled_sink
                        .emit(ClientEvent::ScheduledRunFinished {
                            run_id,
                            summary,
                            error,
                        })
                        .await;
                } else if let Some(inputs) = queued_inputs {
                    let human = inputs.iter().any(|input| !input.is_meta);
                    let native_source = if human {
                        orchestrator::native_user_message_source::human()
                    } else {
                        Default::default()
                    };
                    orchestrator::native_user_message_source::with_source(
                        native_source,
                        orchestrator::mod_prompt_origin::with_origin(
                            serde_json::json!({"kind":"bridge"}),
                            driver.run_queued_batch(inputs, seed_cancel),
                        ),
                    )
                    .await;
                } else {
                    orchestrator::native_user_message_source::with_source(
                        orchestrator::native_user_message_source::human(),
                        orchestrator::mod_prompt_origin::with_origin(
                            serde_json::json!({"kind":"bridge"}),
                            driver.run_identified_turn(
                                text,
                                images,
                                seed_cancel,
                                turn_id.map(|id| format!("client-turn:{id}")),
                                false,
                            ),
                        ),
                    )
                    .await;
                }
                if let Some((lease, updates, sink)) = desktop_lease {
                    if let Some(task) = updates {
                        task.abort();
                    }
                    drop(lease);
                    if let Some(sink) = sink {
                        let _ = sink.send(Frame::DesktopStatus(serde_json::json!({
                            "turn_id": turn_id, "ended":true
                        })));
                    }
                }
                finish_turn(&active_turn, seed_generation, &interactions, &turn_handoff).await;
            })
            .await;

            // Between-turn drain: run queued main-thread prompts as follow-up
            // turns until the queue is empty. Re-check after clearing the flag to
            // close the race where a prompt enqueues between the empty-check and
            // the flag clear (twin of print.ts recheckCommandQueue).
            loop {
                drain_main_thread(
                    &driver,
                    &queue,
                    &loop_runtime,
                    &active_turn,
                    &interactions,
                    &queued_prompt_payloads,
                    &turn_handoff,
                    Some(&mod_drain),
                )
                .await;
                let _handoff = turn_handoff.lock().await;
                turn_running.store(false, Ordering::SeqCst);
                // If a prompt slipped in after the last drain but before the
                // store, re-claim the loop and drain again; otherwise we're done.
                if queue.has_main_thread_commands().await
                    && turn_running
                        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                {
                    continue;
                }
                break;
            }
        });
        *self
            .active_turn_task
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(task);
    }

    fn begin_resume_interaction(&self, session_id: Option<&str>) -> ResumeInteractionLease {
        let (generation, cancel) = self
            .resume_interactions
            .begin_with_session(None, session_id.map(str::to_owned));
        ResumeInteractionLease {
            owner: self.resume_interactions.clone(),
            generation,
            cancel,
        }
    }

    async fn finish_resume_interaction(&self, lease: ResumeInteractionLease) -> bool {
        let cancelled = self.resume_interactions.begin_terminal().unwrap_or(true);
        TurnInteractions {
            gate: self.gate.clone(),
            computer_access_broker: self.computer_access_broker.clone(),
            ask_user_question_broker: self.ask_user_question_broker.clone(),
            tool_names: self.tool_names.clone(),
        }
        .drain(
            self.resume_interactions
                .permission_owner_id(lease.generation),
        )
        .await;
        drop(lease);
        cancelled
    }

    /// Called under turn_handoff, the same lock that promotes queued input.
    /// Editing must never follow a prompt into a running turn like Cancel can.
    async fn remove_queued_prompt(&self, turn_id: u64) -> bool {
        let mut payloads = self.queued_prompt_payloads.lock().await;
        let queued = payloads
            .iter()
            .filter(|(_, payload)| payload.turn_id == Some(turn_id))
            .map(|(uuid, _)| uuid.clone())
            .collect::<Vec<_>>();
        if queued.is_empty() {
            return false;
        }
        for uuid in &queued {
            payloads.remove(uuid);
        }
        drop(payloads);
        self.queue
            .remove(&queued, "queued client turn cancelled")
            .await;
        true
    }

    async fn cancel_active_turn(&self, turn_id: Option<u64>) {
        if turn_id.is_none() && self.resume_interactions.cancel(None) {
            // The private resume keeps its durable owner until its callback
            // settles, but cancellation closes every interactive grant now.
            self.drain_parked_interactions().await;
            return;
        }
        // The active token can be cancelled without waiting for an ordinary
        // control's handoff. Queue lookup must re-check after acquiring that
        // lock because the input may just have been promoted to its own turn;
        // the matched owner's broker cleanup is fenced separately below.
        let mut target = self.active_turn.cancellation_target(turn_id);
        if target.is_none() {
            if let Some(turn_id) = turn_id {
                let _handoff = self.turn_handoff.lock().await;
                target = self.active_turn.cancellation_target(Some(turn_id));
                if target.is_none() {
                    self.remove_queued_prompt(turn_id).await;
                }
            }
        }
        let Some((generation, cancel)) = target else {
            tracing::debug!(?turn_id, "bridge-server: ignored stale or idle turn cancel");
            return;
        };
        // A desktop stop must take effect before awaiting background task handoff.
        // The token belongs to this generation even if a successor is admitted.
        if self
            .driver
            .as_ref()
            .and_then(|driver| driver.desktop_assistance())
            .is_some_and(|d| d.is_active())
        {
            cancel.cancel();
        }
        if !lingxi_core::host::env::background_tasks_disabled() {
            if let Some(registry) = &self.task_notification_registry {
                registry
                    .background_all_tasks_with_reason(
                        lingxi_core::host::task_registry::TaskBackgroundReason::TurnAbort,
                    )
                    .await;
            }
        }
        cancel.cancel();
        // Deliver cancellation before waiting for the handoff, so it still
        // bypasses an ordinary control. Cleanup shares owner retirement and
        // admission: none of these awaited broker drains can reach a successor.
        let _handoff = self.turn_handoff.lock().await;
        self.drain_cancelled_turn(generation).await;
    }

    /// Caller holds turn_handoff, including when msgqueue fired the token.
    async fn drain_cancelled_turn(&self, generation: u64) {
        if self
            .active_turn
            .cancellation_target(None)
            .is_none_or(|(current, _)| current != generation)
        {
            return;
        }

        // Interaction state belongs to the matched turn. Drain it only after a
        // successful identity match; a stale Cancel must have zero effect on a
        // newer turn's prompts or durable permission decisions.
        TurnInteractions {
            gate: self.gate.clone(),
            computer_access_broker: self.computer_access_broker.clone(),
            ask_user_question_broker: self.ask_user_question_broker.clone(),
            tool_names: self.tool_names.clone(),
        }
        .drain(self.active_turn.permission_owner_id(generation))
        .await;
    }

    /// Resolve a parked permission request on the gate (the WS read task side of
    /// the inverted handshake). Looks the recorded tool name back up so an
    /// `AllowAlways` can append the right session rule.
    async fn resolve_permission(&self, request_id: u64, response: PermissionResponseDto) {
        let Some(gate) = self.gate.as_ref() else {
            return;
        };
        let background_owned = gate.request_is_background(request_id).await == Some(true);
        let permission_owner_id = gate.request_owner_id(request_id).await;
        let response = if self.handshaken.load(Ordering::SeqCst)
            && (background_owned
                || self
                    .active_turn
                    .accepts_permission_owner(permission_owner_id)
                || self
                    .resume_interactions
                    .accepts_permission_owner(permission_owner_id))
        {
            response
        } else {
            PermissionResponseDto::Deny
        };
        let tool_name = self
            .tool_names
            .lock()
            .await
            .remove(&request_id)
            .unwrap_or_default();
        let resolved = gate.resolve(request_id, response, &tool_name).await;
        // A stale approval must not resurrect a turn that is already idle or
        // disconnected. Only the gate's successful removal proves that this
        // response owned a pending request, and the active-turn check preserves
        // terminal/disconnected state when cancellation won the race.
        if resolved
            && self.handshaken.load(Ordering::SeqCst)
            && (background_owned
                || self.active_turn.accepts_interactions()
                || self.resume_interactions.accepts_interactions())
        {
            lingxi_core::host::live_sessions::set_process_status("busy", None);
        }
        if !resolved {
            tracing::debug!(
                request_id,
                "bridge-server: resolve for unknown / already-resolved permission id"
            );
        }
    }

    async fn refresh_permission_session(&self) {
        if let (Some(gate), Some(driver)) = (&self.gate, &self.driver) {
            gate.set_session_id(driver.current_session_id().await);
        }
    }

    /// Resolve a parked `computer`-tool `request_access` prompt on the broker
    /// (the WS read task side of the SAME inverted handshake shape the
    /// permission gate uses).
    async fn resolve_computer_access(&self, request_id: u64, response: ComputerAccessResponseDto) {
        let Some(broker) = self.computer_access_broker.as_ref() else {
            return;
        };
        let resolved = if self.handshaken.load(Ordering::SeqCst)
            && (self.active_turn.accepts_interactions()
                || self.resume_interactions.accepts_interactions())
        {
            broker.resolve(request_id, response).await
        } else {
            broker.deny(request_id).await
        };
        if !resolved {
            tracing::debug!(
                request_id,
                "bridge-server: resolve for unknown / already-resolved computer-access id"
            );
        }
    }

    /// Deny a parked `computer`-tool `request_access` prompt on the broker.
    async fn deny_computer_access(&self, request_id: u64) {
        let Some(broker) = self.computer_access_broker.as_ref() else {
            return;
        };
        let resolved = broker.deny(request_id).await;
        if !resolved {
            tracing::debug!(
                request_id,
                "bridge-server: deny for unknown / already-resolved computer-access id"
            );
        }
    }

    /// Resolve a parked audio trait call with the client's outcome (the WS read
    /// task side of the SAME inverted handshake the permission gate and the
    /// computer-access broker use).
    async fn resolve_audio(
        &self,
        identity: client::protocol::audio::AudioOperationIdDto,
        result: client::protocol::audio::AudioOperationResultDto,
    ) {
        let Some(responder) = self.audio_responder.as_ref() else {
            return;
        };
        let resolved = responder.resolve(identity.clone(), result).await;
        if !resolved {
            // Unknown, already resolved, or already past its deadline. A safe
            // no-op: the caller has been given an answer either way, and a
            // client is allowed to answer a request we stopped waiting for.
            tracing::debug!(
                operation_id = %identity.id,
                "bridge-server: response for unknown / already-resolved audio id"
            );
        }
    }

    async fn resolve_media_device(
        &self,
        response: client::protocol::media::MediaDeviceResponseDto,
    ) {
        let Some(responder) = self.media_device_responder.as_ref() else {
            return;
        };
        if !responder.resolve(response.clone()).await {
            tracing::debug!(
                request_id = %response.request_id,
                "bridge-server: response for unknown / expired native media callback"
            );
        }
    }

    async fn resolve_media_connection(
        &self,
        response: client::protocol::media::MediaConnectionResponseDto,
    ) {
        let Some(responder) = self.media_connection_responder.as_ref() else {
            return;
        };
        if !responder.resolve(response.clone()).await {
            tracing::debug!(
                request_id = %response.request_id,
                connection_id = %response.connection_id,
                "bridge-server: response for unknown / expired media offer"
            );
        }
    }

    async fn resolve_media_control(
        &self,
        response: client::protocol::media::MediaControlResponseDto,
    ) {
        let Some(responder) = self.media_control_responder.as_ref() else {
            return;
        };
        if !responder.resolve(response.clone()).await {
            tracing::debug!(
                request_id = %response.request_id,
                connection_id = %response.connection_id,
                generation = response.generation,
                "bridge-server: response for unknown / expired media playback barrier"
            );
        }
    }

    async fn dispatch_media_service_request(
        &self,
        request: client::protocol::media::MediaServiceRequestDto,
    ) {
        // Capture both the exact originating socket and media epoch before
        // spawning. A delayed response or task must never target a reconnect.
        let sink = self.out.lock().await.clone();
        let Some(rpc) = self.media_service_rpc.clone() else {
            if let Some(sink) = sink {
                let response = client::protocol::media::MediaServiceResponseDto {
                    request_id: request.request_id,
                    result: None,
                    error: Some(client::protocol::media::MediaErrorDto {
                        kind: client::protocol::media::MediaErrorKindDto::Unavailable,
                        message: "the app-scoped media host is unavailable".into(),
                    }),
                };
                let _ = sink.send(Frame::Event(ClientEvent::MediaServiceResponse { response }));
            }
            return;
        };
        let connection = rpc.connection_token();
        let attachment_epoch = rpc.request_attachment_epoch();
        tokio::spawn(async move {
            let response = rpc
                .handle_for_connection(request, connection, attachment_epoch)
                .await;
            if let Some(sink) = sink {
                let _ = sink.send(Frame::Event(ClientEvent::MediaServiceResponse { response }));
            }
        });
    }

    async fn update_audio_capabilities(
        &self,
        capabilities: client::protocol::audio::AudioCapabilitySnapshotDto,
    ) {
        let Some(responder) = self.audio_responder.as_ref() else {
            return;
        };
        responder.update_capabilities(Some(capabilities.clone()));
        self.unscoped_event_sink()
            .emit(ClientEvent::AudioCapabilitiesChanged { capabilities })
            .await;
    }

    async fn resolve_ask_user_question(
        &self,
        request_id: u64,
        answers: client::protocol::ask_user_question::AskUserQuestionAnswersDto,
    ) {
        let Some(broker) = self.ask_user_question_broker.as_ref() else {
            return;
        };
        let resolved = if self.handshaken.load(Ordering::SeqCst)
            && (self.active_turn.accepts_interactions()
                || self.resume_interactions.accepts_interactions()
                || broker.is_live_goal_proposal(request_id).await)
        {
            broker.resolve(request_id, answers.into_projections()).await
        } else {
            broker.cancel(request_id).await
        };
        if !resolved {
            tracing::debug!(
                request_id,
                "bridge-server: resolve for unknown / already-resolved AskUserQuestion id"
            );
        }
    }

    async fn cancel_ask_user_question(&self, request_id: u64) {
        let Some(broker) = self.ask_user_question_broker.as_ref() else {
            return;
        };
        if !broker.cancel(request_id).await {
            tracing::debug!(
                request_id,
                "bridge-server: cancel for unknown / already-resolved AskUserQuestion id"
            );
        }
    }
}

#[async_trait]
impl FramePump for BridgeConnection {
    fn is_priority_frame(&self, frame: &Frame) -> bool {
        let Frame::Request(request) = frame else {
            return false;
        };
        // Restore receipts must stay FIFO with the original write. Avoid
        // materializing a large ID batch as a generic command before validation.
        if matches!(
            request.method.as_str(),
            "hello" | "desktop_turn_files" | "session_branch"
        ) {
            return false;
        }
        if request.method == "desktop_assistance" {
            // Start remains FIFO with session switches. Supervision and one-shot
            // decisions must not wait behind unrelated commands.
            return self.handshaken.load(Ordering::SeqCst)
                && matches!(
                    request.params.string_at("/action"),
                    Some("renew" | "decide")
                );
        }
        // These authenticated controls are independent of the command stream.
        // Metadata writes use their own durable writer transaction.
        if matches!(
            request.method.as_str(),
            "permission_request_scope"
                | "visualization"
                | "private_page"
                | "telemetry_disable"
                | "session_metadata"
        ) {
            return self.handshaken.load(Ordering::SeqCst);
        }
        // A client-initiated MediaServiceRequest stays in the ordinary FIFO so
        // it cannot cross New/Resume while waiting in a separate priority lane.
        // Device and audio replies still bypass the ordinary lane for cleanup.
        match deserialize_source::<ClientCommand>(&request.params) {
            // A cancel for a prompt still queued behind a slow control must
            // remain behind that prompt. Otherwise it is ignored before the
            // prompt has claimed an owner and the cancelled work starts later.
            Ok(ClientCommand::Cancel { turn_id }) => {
                self.active_turn.cancellation_target(turn_id).is_some()
                    || (turn_id.is_none()
                        && self.resume_interactions.cancellation_target(None).is_some())
            }
            Ok(ClientCommand::RequestExit) => self.resume_interactions.accepts_interactions(),
            // Keep epoch changes ordered with audio responses even when an
            // unrelated ordinary command is stalled. Before hello completes,
            // the update must remain behind the handshake.
            Ok(
                ClientCommand::UpdateAudioCapabilities { .. }
                | ClientCommand::UpdateMediaSessionModes { .. }
                | ClientCommand::MediaConnectionResponse { .. }
                | ClientCommand::MediaDeviceResponse { .. }
                | ClientCommand::MediaControlResponse { .. },
            ) => self.handshaken.load(Ordering::SeqCst),
            Ok(
                ClientCommand::ApprovePermission { .. }
                | ClientCommand::DenyPermission { .. }
                | ClientCommand::ApproveComputerAccess { .. }
                | ClientCommand::DenyComputerAccess { .. }
                | ClientCommand::DecisionConfigurationChanged { .. }
                | ClientCommand::DecisionResponse { .. }
                | ClientCommand::DataResponse { .. }
                | ClientCommand::AudioResponse { .. }
                | ClientCommand::RealtimeAudioInput { .. }
                | ClientCommand::StopRealtimeAudio
                | ClientCommand::AnswerAskUserQuestion { .. }
                | ClientCommand::CancelAskUserQuestion { .. },
            ) => true,
            _ => false,
        }
    }

    async fn on_frame(&self, frame: Frame, out: FrameSink) {
        if !self.claim_outbound(&out).await {
            if let Frame::Request(request) = frame {
                let _ = out.send(Self::error_response(
                    request.id,
                    "bridge-server is unavailable or already has an active client",
                ));
            }
            return;
        }
        match frame {
            // The opening handshake (F2-07) rides the request/response envelope:
            // `method == "hello"` with a `ClientHello` payload. It is answered
            // synchronously with an accept (`ServerHello`) or a version-refusal
            // error, and is the ONLY frame routed before `handshaken` is set.
            Frame::Request(BridgeRequest {
                id, method, params, ..
            }) if method == "hello" => match deserialize_source::<ClientHello>(&params) {
                Ok(hello) => self.handle_hello(id, hello).await,
                Err(e) => {
                    tracing::debug!(error = %e, "bridge-server: undecodable ClientHello");
                    if let Some(sink) = self.out.lock().await.as_ref() {
                        let _ = sink.send(Self::error_response(id, "invalid hello request"));
                    }
                }
            },
            Frame::Request(BridgeRequest {
                id,
                method,
                params,
                trace_context,
            }) => {
                if !self.handshaken.load(Ordering::SeqCst) {
                    let message = if self.handshake_refused.load(Ordering::SeqCst) {
                        "connection handshake was refused"
                    } else {
                        "successful hello required before commands"
                    };
                    if let Some(sink) = self.out.lock().await.as_ref() {
                        let _ = sink.send(Self::error_response(id, message));
                    }
                    return;
                }
                if method == "desktop_assistance" {
                    if params.string_at("/action") == Some("start") {
                        let attributes = telemetry::otel::Attributes::from([(
                            "request.kind".into(),
                            telemetry::otel::AttrValue::from("desktop_assistance"),
                        )]);
                        telemetry::otel::with_trace_context_future(
                            trace_context.as_ref(),
                            telemetry::otel::with_operation_span(
                                "lingxi.bridge.admission",
                                attributes,
                                self.desktop_request(id, params),
                            ),
                        )
                        .await;
                    } else {
                        self.desktop_request(id, params).await;
                    }
                    return;
                }
                if method == "withdraw_queued_prompt" {
                    #[derive(serde::Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct Withdrawal {
                        turn_id: u64,
                    }
                    // An older bridge may ignore unknown methods. Let the client
                    // probe this socket before it waits for a definitive receipt.
                    if params.string_at("/action") == Some("capabilities")
                        && params
                            .object_entries()
                            .is_some_and(|entries| entries.len() == 1)
                    {
                        let _ = out.send(Frame::Response(BridgeResponse {
                            id,
                            result: Some(serialize_source(&true).expect("boolean response")),
                            error: None,
                        }));
                        return;
                    }
                    let response = match deserialize_source::<Withdrawal>(&params) {
                        Ok(Withdrawal { turn_id }) if turn_id > 0 => {
                            let _handoff = self.turn_handoff.lock().await;
                            let removed = self.remove_queued_prompt(turn_id).await;
                            Frame::Response(BridgeResponse {
                                id,
                                result: Some(serialize_source(&removed).expect("boolean response")),
                                error: None,
                            })
                        }
                        _ => Self::error_response(id, "invalid queued turn id"),
                    };
                    let _ = out.send(response);
                    return;
                }
                if method == "telemetry_disable" {
                    let response = if params
                        .object_entries()
                        .is_some_and(|entries| entries.is_empty())
                    {
                        // Only the authenticated, handshaken host can revoke
                        // this process. Re-enabling requires a fresh trusted
                        // process configuration; project commands cannot do it.
                        telemetry::otel::disable_process_async().await;
                        Frame::Response(BridgeResponse {
                            id,
                            result: Some(
                                serialize_source(&serde_json::json!({"status": "ok"}))
                                    .expect("static telemetry response serializes"),
                            ),
                            error: None,
                        })
                    } else {
                        Self::error_response(id, "telemetry_disable requires an empty object")
                    };
                    if let Some(sink) = self.out.lock().await.as_ref() {
                        let _ = sink.send(response);
                    }
                    return;
                }
                if method == "permission_request_scope" {
                    let request_id = params
                        .object_entries()
                        .filter(|entries| entries.len() == 1)
                        .and_then(|_| {
                            deserialize_source::<PermissionRequestScopeQuery>(&params).ok()
                        })
                        .map(|query| query.request_id);
                    let response = match request_id {
                        Some(request_id) => {
                            let scope = match &self.gate {
                                Some(gate) => gate.request_is_background(request_id).await,
                                None => None,
                            };
                            let result = match scope {
                                Some(background_owned) => {
                                    serialize_source(&PermissionRequestScopeResult {
                                        request_id,
                                        background_owned,
                                    })
                                    .expect("permission scope response serializes")
                                }
                                None => {
                                    Utf16JsonProjection::parse("null").expect("null is valid JSON")
                                }
                            };
                            Frame::Response(BridgeResponse {
                                id,
                                result: Some(result),
                                error: None,
                            })
                        }
                        None => Self::error_response(id, "invalid permission request scope query"),
                    };
                    if let Some(sink) = self.out.lock().await.as_ref() {
                        let _ = sink.send(response);
                    }
                    return;
                }
                if method == "visualization" {
                    // Answered on its own task: a document or asset read must
                    // never wait behind (or stall) the ordered command stream.
                    let Some(visualization) = self.visualization.clone() else {
                        if let Some(sink) = self.out.lock().await.as_ref() {
                            let _ = sink
                                .send(Self::error_response(id, "visualizations are unavailable"));
                        }
                        return;
                    };
                    let out = self.out.clone();
                    tokio::spawn(async move {
                        let response = match visualization.host.handle(params).await {
                            Ok(result) => Frame::Response(BridgeResponse {
                                id,
                                result: Some(result),
                                error: None,
                            }),
                            Err(error) => Self::error_response(id, error),
                        };
                        if let Some(sink) = out.lock().await.as_ref() {
                            let _ = sink.send(response);
                        }
                    });
                    return;
                }
                if method == "private_page" {
                    let Some(private_pages) = self.private_pages.clone() else {
                        if let Some(sink) = self.out.lock().await.as_ref() {
                            let _ = sink
                                .send(Self::error_response(id, "private pages are unavailable"));
                        }
                        return;
                    };
                    let out = self.out.clone();
                    tokio::spawn(async move {
                        let response = match private_pages.host.handle(params).await {
                            Ok(result) => Frame::Response(BridgeResponse {
                                id,
                                result: Some(result),
                                error: None,
                            }),
                            Err(error) => Self::error_response(id, error),
                        };
                        if let Some(sink) = out.lock().await.as_ref() {
                            let _ = sink.send(response);
                        }
                    });
                    return;
                }
                if method == "session_usage_context" {
                    let router = self.router.clone();
                    // The read can rebuild tool definitions. Keep the connection free for input
                    // and deliver the answer only to the socket that requested this revision.
                    tokio::spawn(async move {
                        let result = async {
                            let revision = deserialize_source(&params)
                                .map_err(|_| "Invalid session usage revision".to_owned())?;
                            let context = router
                                .ok_or("Session context is unavailable")?
                                .session_usage_context(revision)
                                .await?;
                            serialize_source(&context)
                        }
                        .await;
                        let response = match result {
                            Ok(value) => Frame::Response(BridgeResponse {
                                id,
                                result: Some(value),
                                error: None,
                            }),
                            Err(message) => Self::error_response(id, message),
                        };
                        let _ = out.send(response);
                    });
                    return;
                }
                if method == "workspace_state" {
                    let result = match &self.router {
                        Some(router) => router.workspace_state().await,
                        None => Err("workspace state is unavailable".into()),
                    };
                    let response = match result {
                        Ok(result) => Frame::Response(BridgeResponse {
                            id,
                            result: Some(result),
                            error: None,
                        }),
                        Err(error) => Self::error_response(id, error),
                    };
                    if let Some(sink) = self.out.lock().await.as_ref() {
                        let _ = sink.send(response);
                    }
                    return;
                }
                if method == "session_metadata" {
                    self.dispatch_session_metadata(id, params, out).await;
                    return;
                }
                if matches!(
                    method.as_str(),
                    "set_cwd"
                        | "add_directory"
                        | "session_branch"
                        | "resume_selected_session"
                        | "restore_workspace_controls"
                ) {
                    // One authenticated client owns this control request. Hold
                    // the same admission lock as prompts and session changes
                    // through validation, trust recording, and relocation.
                    let handoff = self.turn_handoff.try_lock();
                    let result = if handoff.is_err()
                        || self.turn_running.load(Ordering::SeqCst)
                        || self.transition_active.load(Ordering::SeqCst)
                    {
                        if method == "set_cwd" {
                            Ok(crate::workspace_commands::busy_response())
                        } else {
                            Err("this command requires an idle session".into())
                        }
                    } else {
                        let _handoff = handoff.expect("the successful admission remains owned");
                        let _transition = TransitionScope::begin(&self.transition_active);
                        match &self.router {
                            Some(router) if method == "session_branch" => {
                                router.session_branch(params).await
                            }
                            Some(router) if method == "set_cwd" => {
                                router
                                    .set_working_directory(params, self.unscoped_event_sink())
                                    .await
                            }
                            Some(router) if method == "restore_workspace_controls" => {
                                router
                                    .restore_workspace_controls(params, self.unscoped_event_sink())
                                    .await
                            }
                            Some(router) if method == "resume_selected_session" => {
                                self.refresh_permission_session().await;
                                let lease = self.begin_resume_interaction(None);
                                let sink = Arc::new(ResumeEventSink {
                                    out: self.out.clone(),
                                    owner: self.resume_interactions.clone(),
                                    handshaken: self.handshaken.clone(),
                                });
                                let result = router.resume_selected_session(params, sink).await;
                                let cancelled = self.finish_resume_interaction(lease).await;
                                if cancelled {
                                    Err("session resume was cancelled".into())
                                } else {
                                    result
                                }
                            }
                            Some(router) => {
                                router
                                    .add_working_directory(params, self.unscoped_event_sink())
                                    .await
                            }
                            None => Err(format!("{method} is unavailable")),
                        }
                    };
                    let response = match result {
                        Ok(result) => Frame::Response(BridgeResponse {
                            id,
                            result: Some(result),
                            error: None,
                        }),
                        Err(message) => Self::error_response(id, message),
                    };
                    if let Some(sink) = self.out.lock().await.as_ref() {
                        let _ = sink.send(response);
                    }
                    return;
                }
                if method == "desktop_cold_resume_preview" {
                    #[derive(serde::Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct PreviewRequest {
                        session_id: uuid::Uuid,
                        transcript_path: PathBuf,
                        expected_mode: ConversationMode,
                    }
                    let admitted = async {
                        let request = deserialize_source::<PreviewRequest>(&params)
                            .map_err(|_| "invalid desktop cold resume preview request")?;
                        if !request.transcript_path.is_absolute() {
                            return Err(
                                "desktop cold resume preview requires an absolute transcript path"
                                    .into(),
                            );
                        }
                        let _handoff = self.turn_handoff.try_lock().map_err(|_| {
                            "desktop cold resume preview requires the idle session owner"
                        })?;
                        if self.turn_running.load(Ordering::SeqCst)
                            || self.transition_active.load(Ordering::SeqCst)
                        {
                            return Err(
                                "desktop cold resume preview requires the idle session owner"
                                    .into(),
                            );
                        }
                        let router = self
                            .router
                            .as_ref()
                            .ok_or("desktop cold resume preview is unavailable")?;
                        let permit = self
                            .transcript_checkpoint_reads
                            .clone()
                            .try_acquire_owned()
                            .map_err(|_| {
                                "a desktop transcript checkpoint is already in progress"
                            })?;
                        // Retain the exact snapshot while this ordered frame still owns
                        // admission. The following resume can consume its proof and run
                        // deferred actions independently of projection and serialization.
                        let preview = router
                            .prepare_cold_resume_preview(
                                request.session_id,
                                &request.transcript_path,
                                request.expected_mode,
                            )
                            .await?;
                        Ok::<_, String>((request, preview, permit))
                    }
                    .await;
                    match admitted {
                        Err(error) => {
                            let _ = out.send(Self::error_response(id, error));
                        }
                        Ok((request, preview, permit)) => {
                            let response_order = self.out.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let result = tokio::task::spawn_blocking(move || {
                                    const MAX_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
                                    let event = ClientEvent::SessionResumed {
                                        session_id: request.session_id.to_string(),
                                        mode: match request.expected_mode {
                                            ConversationMode::Chat => SessionModeDto::Chat,
                                            ConversationMode::Code => SessionModeDto::Code,
                                        },
                                        messages: preview.messages(),
                                    };
                                    let json = serde_json::to_string(&event)
                                        .map_err(|error| error.to_string())?;
                                    if json.len() > MAX_PREVIEW_BYTES {
                                        return Err(
                                            "desktop cold resume preview is too large".into()
                                        );
                                    }
                                    Utf16JsonProjection::parse(&json)
                                        .map_err(|error| error.to_string())
                                })
                                .await
                                .map_err(|error| error.to_string())
                                .and_then(|result| result);
                                let response = match result {
                                    Ok(result) => Frame::Response(BridgeResponse {
                                        id,
                                        result: Some(result),
                                        error: None,
                                    }),
                                    Err(error) => Self::error_response(id, error),
                                };
                                let _delivery = response_order.lock().await;
                                let _ = out.send(response);
                            });
                        }
                    }
                    return;
                }
                if method == "desktop_turn_files" {
                    let response = match self.turn_file_request(&params, &out).await {
                        Ok(result) => Frame::Response(BridgeResponse {
                            id,
                            result: Some(result),
                            error: None,
                        }),
                        Err(message) => Self::error_response(id, message),
                    };
                    let _ = out.send(response);
                    return;
                }
                if method == "desktop_transcript_checkpoint" {
                    #[derive(serde::Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct CheckpointRequest {
                        session_id: uuid::Uuid,
                    }
                    let admitted = (|| {
                        let request = deserialize_source::<CheckpointRequest>(&params)
                            .map_err(|_| "invalid desktop transcript checkpoint request")?;
                        let router = self
                            .router
                            .clone()
                            .ok_or("desktop transcript checkpoint is unavailable")?;
                        let permit = self
                            .transcript_checkpoint_reads
                            .clone()
                            .try_acquire_owned()
                            .map_err(|_| {
                                "a desktop transcript checkpoint is already in progress"
                            })?;
                        Ok::<_, &str>((request, router, permit))
                    })();
                    // Capture is read-only and uses the existing writer lock.
                    // Keep it off the ordered command lane, and retain this
                    // exact socket's sink so an old read cannot publish into
                    // a later connection. The host rejects racing event state.
                    let sink = out;
                    let response_order = self.out.clone();
                    match admitted {
                        Err(error) => {
                            let _ = sink.send(Self::error_response(id, error));
                        }
                        Ok((request, router, permit)) => {
                            tokio::spawn(async move {
                                let _permit = permit;
                                let response = match router
                                    .transcript_checkpoint(request.session_id)
                                    .await
                                    .and_then(|event| serialize_source(&event))
                                {
                                    Ok(result) => Frame::Response(BridgeResponse {
                                        id,
                                        result: Some(result),
                                        error: None,
                                    }),
                                    Err(error) => Self::error_response(id, error),
                                };
                                // Queue the reply behind already waiting live
                                // deliveries, while still using the original
                                // socket rather than the possibly replaced cell.
                                let _delivery = response_order.lock().await;
                                let _ = sink.send(response);
                            });
                        }
                    };
                    return;
                }
                if method == "desktop_runtime_snapshot" {
                    // This router seam only reads state into a collector. Fence
                    // its read and reply against live outbound pushes: a worker
                    // mutation is either in the snapshot or delivered after it,
                    // never sent before a stale snapshot can replace that fact.
                    // No broker drain, turn-gate wait, or outbound callback is
                    // allowed inside runtime_snapshot.
                    let out = self.out.lock().await;
                    let expected = Utf16JsonProjection::parse(r#"{"type":"list_session_agents"}"#)
                        .expect("static snapshot request is valid JSON");
                    let response = if !params.semantically_eq(&expected) {
                        Self::error_response(id, "invalid desktop runtime snapshot request")
                    } else {
                        let snapshot = match &self.router {
                            Some(router) => router.runtime_snapshot().await,
                            None => Err("desktop runtime snapshot is unavailable".into()),
                        };
                        match snapshot {
                            Ok(events) => match serialize_source(&DesktopRuntimeSnapshotResult {
                                events: &events,
                            }) {
                                Ok(result) => Frame::Response(BridgeResponse {
                                    id,
                                    result: Some(result),
                                    error: None,
                                }),
                                Err(error) => Self::error_response(
                                    id,
                                    format!(
                                        "could not serialize desktop runtime snapshot: {error}"
                                    ),
                                ),
                            },
                            Err(error) => Self::error_response(id, error),
                        }
                    };
                    if let Some(sink) = out.as_ref() {
                        let _ = sink.send(response);
                    }
                    return;
                }
                match deserialize_source::<ClientCommand>(&params) {
                    Ok(command) => {
                        let priority = if method == "send_prompt"
                            && matches!(&command, ClientCommand::SendPrompt { .. })
                        {
                            match params.string_at("/queue_priority") {
                                Some("now") => Some(QueuePriority::Now),
                                Some("next") => Some(QueuePriority::Next),
                                Some("later") => Some(QueuePriority::Later),
                                _ => None,
                            }
                            .map(|priority| ComposerPriority {
                                priority,
                                request_id: id,
                            })
                        } else {
                            None
                        };
                        let kind = match &command {
                            ClientCommand::SendPrompt { .. } => "send_prompt",
                            ClientCommand::RunSlashCommand { .. } => "slash",
                            _ => "command",
                        };
                        let attributes = telemetry::otel::Attributes::from([(
                            "request.kind".into(),
                            telemetry::otel::AttrValue::from(kind),
                        )]);
                        telemetry::otel::with_trace_context_future(
                            trace_context.as_ref(),
                            telemetry::otel::with_operation_span(
                                // This span measures admission only. The
                                // Desktop parent's request span owns the full
                                // lifetime of the asynchronously spawned turn.
                                "lingxi.bridge.admission",
                                attributes,
                                self.dispatch_with_priority(command, priority),
                            ),
                        )
                        .await;
                    }
                    Err(e) => {
                        tracing::debug!(error = %e, "bridge-server: undecodable command params");
                    }
                }
            }
            // Clients only send `Frame::Request`; a `Frame::Event` /
            // `Frame::Response` / `Frame::PermissionRequest` arriving inbound is
            // a protocol violation we simply ignore (server-push directions).
            _ => {
                tracing::debug!("bridge-server: ignoring non-request inbound frame");
            }
        }
    }

    async fn on_close(&self) {
        self.close_connection(None).await;
    }

    async fn on_transport_disconnected(&self, sink: FrameSink) {
        // An unclaimed socket may have its hello parked behind the current
        // owner's compact drain. The endpoint joins that callback only after
        // this notification returns, so it must not queue for admission behind
        // its own unpolled hello. The active owner is checked again below.
        if self
            .out
            .lock()
            .await
            .as_ref()
            .is_none_or(|current| !current.same_channel(&sink))
        {
            return;
        }
        let _admission = self.connection_admission.lock().await;
        let active = self.out.lock().await;
        if active
            .as_ref()
            .is_none_or(|current| !current.same_channel(&sink))
        {
            return;
        }
        // Keep the outbound owner reserved until durable callbacks settle.
        // New interaction attempts must fail closed as well as those already
        // parked; a deferred replay can contain more than one pending tool.
        self.handshaken.store(false, Ordering::SeqCst);
        *self
            .metadata_receipts
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = SessionMetadataReceipts::default();
        self.resume_interactions.cancel(None);
        self.compact_work.cancel();
        if let Some(rpc) = self.media_service_rpc.as_ref() {
            rpc.begin_close();
        }
        drop(active);
        self.drain_parked_interactions().await;
        // A new socket cannot own this runtime until the old socket's admitted
        // writer work has finished, even if its response can no longer arrive.
        self.metadata_work.drain().await;
    }

    async fn on_close_with_sink(&self, sink: FrameSink) {
        self.close_connection(Some(&sink)).await;
    }
}

impl BridgeConnection {
    /// Abort without waiting. `Drop` cannot await, and a caller that is
    /// tearing the connection down anyway has nothing to learn from the join.
    fn abort_active_turn_task(&self) {
        let active_turn_task = {
            self.active_turn_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .take()
        };
        if let Some(handle) = active_turn_task {
            handle.abort();
        }
    }

    /// Abort and wait for the task to actually be destroyed. Acknowledging a
    /// cancellation is not proof the future released what it held.
    async fn abort_and_join_active_turn_task(&self) {
        let active_turn_task = {
            self.active_turn_task
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .take()
        };
        if let Some(handle) = active_turn_task {
            handle.abort();
            let _ = handle.await;
        }
    }

    async fn join_question_rejections(&self) {
        loop {
            let tasks = std::mem::take(
                &mut *self
                    .question_rejections
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner()),
            );
            if tasks.is_empty() {
                break;
            }
            for task in tasks {
                let _ = task.await;
            }
        }
    }

    async fn close_connection(&self, closing: Option<&FrameSink>) {
        let _admission = self.connection_admission.lock().await;
        let mut active = self.out.lock().await;
        if closing.is_some_and(|sink| {
            active
                .as_ref()
                .is_none_or(|current| !current.same_channel(sink))
        }) {
            return;
        }
        // New sockets wait for the admission barrier through all cleanup.
        // Release the send lock first: broker.drain() emits resolved events and
        // must be able to reacquire it. Those events cannot reach a new socket.
        self.handshaken.store(false, Ordering::SeqCst);
        self.handshake_refused.store(false, Ordering::SeqCst);
        self.compact_work.cancel();
        *self
            .metadata_receipts
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = SessionMetadataReceipts::default();
        self.cron_requests.disconnected().await;
        *active = None;
        drop(active);
        // Slash compact runs on the owned task. Cancel its summary, then let
        // an already-started commit finish before the generic task abort or
        // any connection-owned resources are retired.
        self.compact_work.drain().await;
        {
            let _lifecycle = self.ui_lifecycle_gate.lock().await;
            let attached = std::mem::take(&mut *self.ui_attached_clients.lock().await);
            if let Some(driver) = self.driver.as_ref() {
                for client_id in attached {
                    driver.ui_detach(&client_id).await;
                }
            }
        }
        if let Some(router) = &self.router {
            router.stop_realtime_audio().await;
            router.connection_closed().await;
        }
        self.abort_and_join_active_turn_task().await;
        self.turn_running.store(false, Ordering::SeqCst);
        self.active_turn.clear();
        self.resume_interactions.clear();
        self.queue.clear_active_turn().await;
        self.queue.clear().await;
        for (_, pending) in self.mod_commands.lock().unwrap().drain() {
            let _ = pending.settle.send(Err(
                "the command was removed from the queue before it ran".into(),
            ));
        }
        for (_, pending) in self.mod_prompts.lock().unwrap().drain() {
            let dropped = Utf16JsonProjection::parse(
                r#"{"drop":"the prompt was removed from the queue before it ran"}"#,
            )
            .expect("static prompt result is valid JSON");
            let _ = pending.settle.send(Ok(dropped));
        }
        self.queued_prompt_payloads.lock().await.clear();
        self.loop_runtime.take_in_flight_prompt();
        self.tool_names.lock().await.clear();

        self.drain_parked_interactions().await;
        self.metadata_work.drain().await;
        if let Some(rpc) = self.media_service_rpc.as_ref() {
            rpc.close().await;
        }
        if let Some(router) = self.router.as_ref() {
            router.cleanup_confirmed_media_binding().await;
        }
    }

    async fn drain_parked_interactions(&self) {
        // Fail-closed: drop every parked permission sender so any in-flight
        // `check()` resolves `Deny` (the client that would approve is gone).
        if let Some(gate) = self.gate.as_ref() {
            let drained = gate.drain().await;
            if drained > 0 {
                tracing::debug!(
                    drained,
                    "bridge-server: drained parked permissions on close"
                );
            }
        }

        // Same fail-closed guarantee for the computer-access broker: drop
        // every parked oneshot so an in-flight `TuiBridgeResolver::resolve`
        // await resolves to the fully-denied default.
        if let Some(broker) = self.computer_access_broker.as_ref() {
            let drained = broker.drain().await;
            if drained > 0 {
                tracing::debug!(
                    drained,
                    "bridge-server: drained parked computer-access requests on close"
                );
            }
        }
        if let Some(broker) = self.ask_user_question_broker.as_ref() {
            let drained = broker.drain().await;
            if drained > 0 {
                tracing::debug!(
                    drained,
                    "bridge-server: drained parked AskUserQuestion requests on close"
                );
            }
        }

        if let Some(responder) = &self.decision_responder {
            responder.drain();
        }
        if let Some(responder) = &self.data_responder {
            responder.drain();
        }

        // Publication is now complete and the broker's pending map is empty.
        // Join every deferred rejection before letting a new socket claim.
        self.join_question_rejections().await;

        // Audio requests are drained on DISCONNECT only, never at end-of-turn
        // (they are not in `TurnInteractions`): an audio op is a device
        // operation, not a per-turn user interaction, and `is_recording` is
        // reachable with no turn active at all. Without this the caller would
        // wait out its full deadline for an answer the departed client can
        // never send.
        if let Some(responder) = self.audio_responder.as_ref() {
            let drained = responder.drain().await;
            if drained > 0 {
                tracing::debug!(
                    drained,
                    "bridge-server: drained parked audio requests on close"
                );
            }
        }
        if let Some(responder) = self.media_device_responder.as_ref() {
            let drained = responder.drain().await;
            if drained > 0 {
                tracing::debug!(
                    drained,
                    "bridge-server: drained pending native media callbacks on close"
                );
            }
        }
        if let Some(responder) = self.media_connection_responder.as_ref() {
            let drained = responder.drain().await;
            if drained > 0 {
                tracing::debug!(
                    drained,
                    "bridge-server: drained pending media offers on close"
                );
            }
        }
        if let Some(responder) = self.media_control_responder.as_ref() {
            let drained = responder.drain().await;
            if drained > 0 {
                tracing::debug!(
                    drained,
                    "bridge-server: drained pending media output barriers on close"
                );
            }
        }
    }
}

#[cfg(test)]
#[path = "server/compact_admission_test.rs"]
mod compact_admission_test;

#[cfg(test)]
#[path = "server/connection_regression_test.rs"]
mod connection_regression_test;

#[cfg(test)]
#[path = "server/turn_handoff_regression_test.rs"]
mod turn_handoff_regression_test;

#[cfg(test)]
#[path = "server/goal_proposal_lifetime_test.rs"]
mod goal_proposal_lifetime_test;

#[cfg(test)]
#[path = "server/permission_owner_regression_test.rs"]
mod permission_owner_regression_test;

#[cfg(test)]
#[path = "server/prompt_ingress_regression_test.rs"]
mod prompt_ingress_regression_test;

#[cfg(test)]
#[path = "server/telemetry_regression_test.rs"]
mod telemetry_regression_test;

#[cfg(test)]
#[path = "server/transcript_checkpoint_tests.rs"]
mod transcript_checkpoint_tests;

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};

    use async_trait::async_trait;
    use bridge::wire::Frame;
    use client::adapter::{AdapterPermissionGate, ClientEventSink, PermissionRequestSink};
    use client::protocol::commands::{ClientCommand, ImageRefDto, UiSurfaceDto};
    use client::protocol::events::{ClientEvent, ErrorKindDto};
    use client::protocol::permission::{PermissionRequest, PermissionResponseDto};
    use client::protocol::text::ClientTextDto;
    use lingxi_core::host::{PermissionDecision, PermissionGate};
    use lingxi_core::types::utf16_json::Utf16JsonProjection;
    use msgqueue::{MessageQueueManager, QueuePriority, QueueSource};
    use tokio::sync::{Mutex, Notify};
    use tokio_util::sync::CancellationToken;

    use super::{
        batchable_prompt_snapshot, deserialize_source, drain_main_thread,
        fail_pending_mod_calls_on_refusal, is_owned_turn_event, run_queued_mod_command,
        serialize_source, text_object_projection, ActiveTurnControl, BridgeConnection,
        BridgeModCommandQueue, CompactWork, ModQueueDrain, ModQueueEnqueuePause,
        PendingModCommands, PendingModPrompts, TurnDriver, TurnInteractions,
        UnscopedFrameEventSink,
    };

    struct NoTurn;

    #[async_trait]
    impl TurnDriver for NoTurn {
        async fn run_turn(&self, _: Utf16JsonProjection) {}
    }

    #[test]
    fn slash_parse_failure_prefix_preserves_exact_utf16_source() {
        let source_units = vec![u16::from(b'/'), u16::from(b'x'), 0xd800];
        let source = Utf16JsonProjection::root_string("/x�".into(), source_units.clone()).unwrap();

        let prefixed = super::prefixed_source_text("could not parse slash command ", &source);
        let expected = "could not parse slash command "
            .encode_utf16()
            .chain(source_units)
            .collect::<Vec<_>>();

        assert_eq!(prefixed.string_units(""), Some(expected));
    }

    #[test]
    fn bridge_command_source_decode_preserves_isolated_utf16_units() {
        let prompt = Utf16JsonProjection::parse(
            r#"{"type":"send_prompt","text":"prompt\ud800","images":[]}"#,
        )
        .unwrap();
        let ClientCommand::SendPrompt { text, .. } = deserialize_source(&prompt).unwrap() else {
            panic!("send_prompt source must decode as a prompt command");
        };
        assert_eq!(
            text.code_units,
            [
                b'p' as u16,
                b'r' as u16,
                b'o' as u16,
                b'm' as u16,
                b'p' as u16,
                b't' as u16,
                0xd800,
            ]
        );

        let slash = Utf16JsonProjection::parse(
            r#"{"type":"run_slash_command","raw":"/x\udfff","images":[]}"#,
        )
        .unwrap();
        let ClientCommand::RunSlashCommand { raw, .. } = deserialize_source(&slash).unwrap() else {
            panic!("run_slash_command source must decode as a slash command");
        };
        assert_eq!(raw.code_units, [b'/' as u16, b'x' as u16, 0xdfff]);
    }

    #[test]
    fn terminal_closes_all_turn_events_without_releasing_the_driver_slot() {
        let active = ActiveTurnControl::default();
        let (generation, _) = active.begin(Some(7));
        assert!(active.accepts_turn_events());
        assert_eq!(active.begin_terminal(), Some(false));
        assert!(!active.accepts_turn_events());
        assert!(!active.accepts_interactions());
        assert!(
            !active.cancel(Some(7)),
            "a terminal turn is closed and cannot be cancelled again"
        );
        assert!(
            active.is_active(),
            "driver still owns the slot after terminal emission"
        );
        assert_eq!(
            active.begin_terminal(),
            None,
            "a duplicate terminal is rejected"
        );
        active.finish(generation);
        assert!(!active.is_active());

        assert!(is_owned_turn_event(&ClientEvent::TextDelta {
            text: "late".into(),
        }));
        // Manual /compact runs while idle; progress must bypass turn ownership.
        assert!(!is_owned_turn_event(&ClientEvent::CompactionStatus {
            phase: "summarizing".to_string(),
            error: None,
        }));
        assert!(is_owned_turn_event(&ClientEvent::CompactionCompleted {
            messages_before: 2,
            messages_after: 1,
            bytes_saved: 10,
            summary: "kept context".into(),
        }));
        assert!(is_owned_turn_event(&ClientEvent::SystemNotice {
            message: "late notice".into(),
            is_error: false,
        }));
        assert!(is_owned_turn_event(&ClientEvent::TerminalApiError {
            api_error_status: Some(400),
            terminal_reason: "api_error".into(),
            stop_reason: "stop_sequence".into(),
        }));
        assert!(is_owned_turn_event(&ClientEvent::UiLog {
            plugin: "review".to_string(),
            text: "late log".into(),
        }));
        assert!(is_owned_turn_event(&ClientEvent::UiToast {
            plugin: "review".to_string(),
            text: "late toast".into(),
            timeout_ms: 4000,
        }));
        assert!(is_owned_turn_event(&ClientEvent::UiStatus {
            plugin: "review".to_string(),
            text: Some("late status".into()),
        }));
        assert!(is_owned_turn_event(&ClientEvent::UiNotify {
            plugin: "review".to_string(),
            text: "late notice".into(),
        }));
        assert!(is_owned_turn_event(&ClientEvent::Attachment {
            attachment: client::protocol::events::AttachmentDto::NestedMemory {
                display_path: "late".to_string(),
            },
        }));
        // A `/loop` fold announces the wakeup that is about to START a turn, so
        // no turn owns it. If it were owned, the ownership filter would drop
        // every one of them — which is exactly what happened to the plain
        // `SystemNotice` resume line until it moved to the unscoped sink.
        assert!(!is_owned_turn_event(&ClientEvent::LoopWakeup {
            message: "Claude resuming /loop wakeup (Sep 7 3:04pm)".to_string(),
            companion: Some(
                "[2 prior /loop wakeups found nothing actionable; loop is healthy.]".to_string(),
            ),
            streak: 2,
            since_ms: 1_788_790_449_000,
        }));
    }

    /// Shared cell capturing the `(prompt, images)` a driver was driven with.
    type CapturedTurn = Arc<
        Mutex<
            Option<(
                Utf16JsonProjection,
                Vec<ImageRefDto>,
                Option<orchestrator::native_user_message_source::NativeUserMessageSource>,
            )>,
        >,
    >;

    /// A [`TurnDriver`] that records the `(prompt, images)` it was driven with, so a
    /// test can assert the `SendPrompt` dispatch forwarded the wire `images`.
    struct RecordingDriver {
        captured: CapturedTurn,
        notify: Arc<Notify>,
    }

    /// A queue-drain fixture that retains the complete source-preserving input
    /// batch instead of relying on `TurnDriver`'s text-only fallback.
    struct BatchRecordingDriver {
        captured: Arc<Mutex<Option<Vec<orchestrator::QueuedPromptInput>>>>,
        notify: Arc<Notify>,
    }

    #[derive(Default)]
    struct RecordingSurfaceDriver {
        calls: StdMutex<Vec<String>>,
    }

    #[derive(Default)]
    struct RecordingUiDriver {
        controls: StdMutex<Vec<Utf16JsonProjection>>,
        operations: StdMutex<Vec<Utf16JsonProjection>>,
    }

    #[async_trait]
    impl TurnDriver for RecordingUiDriver {
        async fn run_turn(&self, _prompt: Utf16JsonProjection) {}

        async fn mod_ui_control(
            &self,
            request: Utf16JsonProjection,
        ) -> Result<
            lingxi_core::host::orchestrator::ModUiControlOutcome,
            lingxi_core::host::HandleError,
        > {
            self.controls.lock().unwrap().push(request);
            Ok(lingxi_core::host::orchestrator::ModUiControlOutcome {
                response: Utf16JsonProjection::parse(r#"{"handled":true}"#)
                    .expect("static test response is valid JSON"),
                render_revision: None,
                client_runtime_epochs: Default::default(),
                client_state_token: None,
            })
        }

        async fn mod_ui_client_operation(
            &self,
            operation: Utf16JsonProjection,
        ) -> Result<Utf16JsonProjection, lingxi_core::host::HandleError> {
            self.operations.lock().unwrap().push(operation);
            Ok(Utf16JsonProjection::parse(r#"{"ok":true}"#)
                .expect("static test response is valid JSON"))
        }
    }

    #[async_trait]
    impl TurnDriver for RecordingSurfaceDriver {
        async fn run_turn(&self, _prompt: Utf16JsonProjection) {}

        async fn ui_attach(&self, client_id: &str, surface: UiSurfaceDto) -> bool {
            self.calls.lock().unwrap().push(format!(
                "attach:{client_id}:{}",
                match surface {
                    UiSurfaceDto::Desktop => "desktop",
                    UiSurfaceDto::Mobile => "mobile",
                    UiSurfaceDto::Vscode => "vscode",
                }
            ));
            true
        }

        async fn ui_detach(&self, client_id: &str) -> bool {
            self.calls
                .lock()
                .unwrap()
                .push(format!("detach:{client_id}"));
            true
        }
    }

    #[async_trait]
    impl TurnDriver for RecordingDriver {
        async fn run_turn(&self, prompt: Utf16JsonProjection) {
            // Record an EMPTY image set so a regression (dispatch taking the old
            // text-only `run_turn` path despite carried images) shows up as a
            // mismatch against the sent images.
            *self.captured.lock().await = Some((
                prompt,
                Vec::new(),
                orchestrator::native_user_message_source::current(),
            ));
            self.notify.notify_one();
        }

        async fn run_turn_with_images(
            &self,
            prompt: Utf16JsonProjection,
            images: Vec<ImageRefDto>,
        ) {
            *self.captured.lock().await = Some((
                prompt,
                images,
                orchestrator::native_user_message_source::current(),
            ));
            self.notify.notify_one();
        }
    }

    #[async_trait]
    impl TurnDriver for BatchRecordingDriver {
        async fn run_turn(&self, _: Utf16JsonProjection) {
            panic!("queue drain must invoke the source-preserving batch path");
        }

        async fn run_queued_batch(
            &self,
            inputs: Vec<orchestrator::QueuedPromptInput>,
            _: CancellationToken,
        ) {
            *self.captured.lock().await = Some(inputs);
            self.notify.notify_one();
        }
    }

    #[tokio::test]
    async fn ui_surface_commands_are_explicit_owned_and_closed_once() {
        let connection = BridgeConnection::new();
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let driver = Arc::new(RecordingSurfaceDriver::default());
        let connection = connection.bind(gate, driver.clone());

        connection
            .handle_hello(
                1,
                super::ClientHello {
                    protocol_version: super::BRIDGE_PROTOCOL_VERSION.to_owned(),
                    client_name: "electron-window".to_owned(),
                    capabilities: super::Capabilities::default(),
                },
            )
            .await;
        assert!(
            driver.calls.lock().unwrap().is_empty(),
            "hello is not attach"
        );

        connection
            .dispatch(ClientCommand::UiAttach {
                surface: UiSurfaceDto::Desktop,
                client_id: "renderer-a".to_owned(),
            })
            .await;
        connection
            .dispatch(ClientCommand::UiAttach {
                surface: UiSurfaceDto::Desktop,
                client_id: "renderer-a".to_owned(),
            })
            .await;
        connection
            .dispatch(ClientCommand::UiDetach {
                client_id: "other-connection-client".to_owned(),
            })
            .await;
        connection
            .dispatch(ClientCommand::UiAttach {
                surface: UiSurfaceDto::Mobile,
                client_id: "renderer-b".to_owned(),
            })
            .await;
        connection
            .dispatch(ClientCommand::UiDetach {
                client_id: "renderer-a".to_owned(),
            })
            .await;

        connection.close_connection(None).await;
        connection.close_connection(None).await;
        assert_eq!(
            *driver.calls.lock().unwrap(),
            vec![
                "attach:renderer-a:desktop",
                "attach:renderer-b:mobile",
                "detach:renderer-a",
                "detach:renderer-b",
            ]
        );
    }

    #[tokio::test]
    async fn desktop_mod_ui_commands_reach_the_bound_session_driver() {
        let connection = BridgeConnection::new();
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let driver = Arc::new(RecordingUiDriver::default());
        let connection = connection.bind(gate, driver.clone());

        connection
            .dispatch(ClientCommand::UiRender {
                request_id: "render-1".to_owned(),
                request_json: r#"{"subtype":"ui_render","surface":"desktop","component":"AbovePrompt","instance_id":"above-prompt","props":{},"viewport":{"columns":90,"rows":12}}"#.to_owned(),
            })
            .await;
        connection
            .dispatch(ClientCommand::UiClientOperation {
                request_id: "operation-1".to_owned(),
                operation_json: r#"{"subtype":"mount","target":null}"#.to_owned(),
            })
            .await;

        assert_eq!(driver.controls.lock().unwrap().len(), 1);
        assert_eq!(
            driver.controls.lock().unwrap()[0].string_at("/subtype"),
            Some("ui_render")
        );
        assert_eq!(driver.operations.lock().unwrap().len(), 1);
        assert_eq!(
            driver.operations.lock().unwrap()[0].string_at("/subtype"),
            Some("mount")
        );
    }

    /// `bind` requires a gate; this sink drops every request (the dispatch path
    /// under test never emits one).
    struct NoopPermissionSink;

    #[async_trait]
    impl PermissionRequestSink for NoopPermissionSink {
        async fn emit_request(&self, _request: PermissionRequest) {}
    }

    #[tokio::test]
    async fn queued_teammate_message_wakes_idle_driver_without_interrupting_busy_turn() {
        let captured = Arc::new(Mutex::new(None));
        let notify = Arc::new(Notify::new());
        let batch_driver = Arc::new(BatchRecordingDriver {
            captured: captured.clone(),
            notify: notify.clone(),
        });
        let driver: Arc<dyn TurnDriver> = batch_driver;
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, driver)
            .with_queue_wakeup();
        connection.handshaken.store(true, Ordering::SeqCst);
        connection.turn_running.store(true, Ordering::SeqCst);
        let active = CancellationToken::new();
        connection.queue.register_active_turn(active.clone()).await;
        let mut command = super::prompt_command(
            "<teammate-message teammate_id=\"researcher\">\nDone\n</teammate-message>".into(),
        );
        command.source = msgqueue::QueueSource::AgentSendMessage;
        command.skip_slash_commands = true;
        command.is_meta = true;
        connection.queue.enqueue(command).await;
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert!(!active.is_cancelled());
        assert!(captured.lock().await.is_none());
        connection.turn_running.store(false, Ordering::SeqCst);
        tokio::time::timeout(std::time::Duration::from_secs(2), notify.notified())
            .await
            .unwrap();
        let captured = captured.lock().await;
        let inputs = captured
            .as_ref()
            .expect("idle wakeup must deliver the complete queued batch");
        assert_eq!(inputs.len(), 1);
        assert_eq!(
            inputs[0].text,
            "<teammate-message teammate_id=\"researcher\">\nDone\n</teammate-message>".into()
        );
        assert!(inputs[0].is_meta);
        assert!(!inputs[0].turn_companion);
        assert!(inputs[0].trailing_history_rows.is_empty());
        assert_eq!(
            inputs[0].mod_origin,
            Some(serde_json::json!({"kind":"peer"}))
        );
        assert!(inputs[0].prompt_ingress_kind.is_none());
        assert!(inputs[0].message_origin.is_none());
        assert!(inputs[0].prompt_source.is_none());
        assert!(inputs[0].queue_priority.is_none());
        assert!(inputs[0].scheduled_task_id.is_none());
        assert!(inputs[0].scheduled_fire_id.is_none());
        drop(captured);
        assert!(connection.queue.is_empty().await);
    }

    struct PendingNotificationRegistry(AtomicBool, AtomicBool, Notify);
    #[async_trait]
    impl lingxi_core::host::task_registry::TaskRegistryHandle for PendingNotificationRegistry {
        async fn background_all_tasks_with_reason(
            &self,
            reason: lingxi_core::host::task_registry::TaskBackgroundReason,
        ) -> usize {
            if self.1.swap(false, Ordering::SeqCst) {
                assert_eq!(
                    reason,
                    lingxi_core::host::task_registry::TaskBackgroundReason::DeliverMessage
                );
                self.2.notify_one();
                1
            } else {
                0
            }
        }
        async fn has_pending_task_notifications_for(
            &self,
            recipient: Option<lingxi_core::types::AgentId>,
        ) -> bool {
            recipient.is_none() && self.0.load(Ordering::SeqCst)
        }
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
            unreachable!()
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
            _o: Option<u64>,
        ) -> Result<
            lingxi_core::host::task_registry::TaskOutputChunk,
            lingxi_core::host::task_registry::TaskRegistryError,
        > {
            unreachable!()
        }
    }

    struct NotificationDriver {
        started: Notify,
        cancelled: Notify,
    }
    #[async_trait]
    impl TurnDriver for NotificationDriver {
        async fn run_turn(&self, _: Utf16JsonProjection) {
            panic!("completion must never become a human prompt");
        }
        async fn run_task_notification_turn(
            &self,
            _: Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>,
            cancel: CancellationToken,
        ) {
            self.started.notify_one();
            cancel.cancelled().await;
            self.cancelled.notify_one();
        }
    }

    #[tokio::test]
    async fn task_completion_wakeup_owns_bridge_cancellation_and_waits_for_idle_handshake() {
        let registry = Arc::new(PendingNotificationRegistry(
            AtomicBool::new(true),
            AtomicBool::new(false),
            Notify::new(),
        ));
        let driver = Arc::new(NotificationDriver {
            started: Notify::new(),
            cancelled: Notify::new(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, driver.clone())
            .with_task_notification_registry(registry.clone())
            .with_queue_wakeup();
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert!(
            !connection.turn_running.load(Ordering::SeqCst),
            "no model turn before handshake"
        );
        connection.turn_running.store(true, Ordering::SeqCst);
        connection.handshaken.store(true, Ordering::SeqCst);
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        assert!(tokio::time::timeout(
            std::time::Duration::from_millis(10),
            driver.started.notified()
        )
        .await
        .is_err());
        connection.turn_running.store(false, Ordering::SeqCst);
        tokio::time::timeout(std::time::Duration::from_secs(2), driver.started.notified())
            .await
            .unwrap();
        assert!(
            connection.active_turn.accepts_interactions(),
            "wake tools must own permission requests"
        );
        registry.0.store(false, Ordering::SeqCst);
        connection.cancel_active_turn(None).await;
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            driver.cancelled.notified(),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn queued_message_backgrounds_a_shell_that_arms_after_the_message_arrives() {
        let registry = Arc::new(PendingNotificationRegistry(
            AtomicBool::new(false),
            AtomicBool::new(false),
            Notify::new(),
        ));
        let captured = Arc::new(Mutex::new(None));
        let driver = Arc::new(RecordingDriver {
            captured,
            notify: Arc::new(Notify::new()),
        });
        let connection = BridgeConnection::new()
            .bind(
                Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink))),
                driver,
            )
            .with_task_notification_registry(registry.clone())
            .with_queue_wakeup();
        connection.handshaken.store(true, Ordering::SeqCst);
        connection.turn_running.store(true, Ordering::SeqCst);
        let (_, cancel) = connection.active_turn.begin(None);
        connection
            .queue
            .enqueue(super::prompt_command(
                "arrived while shell was young".into(),
            ))
            .await;
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        registry.1.store(true, Ordering::SeqCst); // foreground arming after queued input
        tokio::time::timeout(std::time::Duration::from_secs(2), registry.2.notified())
            .await
            .unwrap();
        assert!(
            !cancel.is_cancelled(),
            "delivering a queued message must not cancel the old model turn"
        );
    }

    #[tokio::test]
    async fn deeplink_user_identity_uses_client_turn_token_for_seed_and_queue() {
        struct IdentityDriver {
            calls: Arc<Mutex<Vec<(Option<String>, bool)>>>,
            started: Arc<Notify>,
            release: Arc<Notify>,
        }
        #[async_trait]
        impl TurnDriver for IdentityDriver {
            async fn run_turn(&self, _: Utf16JsonProjection) {
                panic!("identity entry required");
            }
            async fn run_identified_turn(
                &self,
                _: Utf16JsonProjection,
                _: Vec<ImageRefDto>,
                _: CancellationToken,
                token: Option<String>,
                queued: bool,
            ) {
                self.calls.lock().await.push((token, queued));
                self.started.notify_one();
                self.release.notified().await;
            }
        }
        let calls = Arc::new(Mutex::new(Vec::new()));
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let driver = Arc::new(IdentityDriver {
            calls: calls.clone(),
            started: started.clone(),
            release: release.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new().bind(gate, driver);
        connection
            .handle_send_prompt("same text".into(), Vec::new(), Some(71))
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(2), started.notified())
            .await
            .unwrap();
        connection
            .handle_send_prompt("same text".into(), Vec::new(), Some(72))
            .await;
        release.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(2), started.notified())
            .await
            .unwrap();
        assert_eq!(
            *calls.lock().await,
            vec![
                (Some("client-turn:71".into()), false),
                (Some("client-turn:72".into()), true)
            ]
        );
        release.notify_one();
    }

    /// A `SendPrompt` carrying inline images must dispatch through
    /// `run_turn_with_images` with those images intact — no longer dropping them
    /// (the MULTIMODAL.1 bridge wiring). An empty-image regression would record an
    /// empty set via the default `run_turn` and fail the equality below.
    #[tokio::test]
    async fn send_prompt_forwards_images_to_run_turn_with_images() {
        let captured = Arc::new(Mutex::new(None));
        let notify = Arc::new(Notify::new());
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: captured.clone(),
            notify: notify.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new().bind(gate, driver);

        let images = vec![
            ImageRefDto {
                media_type: "image/png".to_string(),
                base64: "iVBORw0KGgoAAAA".to_string(),
            },
            ImageRefDto {
                media_type: "image/gif".to_string(),
                base64: "R0lGODlhAQAB".to_string(),
            },
        ];
        connection
            .dispatch(ClientCommand::SendPrompt {
                text: "look at these".into(),
                prompt_mode: None,
                images: images.clone(),
                turn_id: None,
                visualization_context: None,
            })
            .await;

        // `dispatch` SPAWNS the turn; wait for the recording driver to fire.
        notify.notified().await;

        let got = captured
            .lock()
            .await
            .clone()
            .expect("the bound driver must have been driven");
        assert_eq!(got.0.string_at(""), Some("look at these".into()));
        assert_eq!(
            got.1, images,
            "the SendPrompt images must reach run_turn_with_images, not be dropped"
        );
        let native_source = got
            .2
            .expect("direct SendPrompt stamps a known Native user source");
        assert_eq!(
            native_source
                .message_origin
                .as_ref()
                .and_then(|origin| origin.string_at("/kind")),
            Some("human")
        );
        assert!(native_source.prompt_source.is_none());
    }

    /// A [`CommandRouter`] that returns a fixed dispatch result for
    /// `dispatch_slash` and records whether the display-only `route` fallback was
    /// taken. Lets a test prove a `type: "prompt"` slash command (`RunAsTurn`)
    /// reaches `handle_send_prompt` (driving the [`TurnDriver`]) while a display-
    /// only result instead goes through `route`.
    struct StubRouter {
        result: lingxi_core::host::SlashDispatchResult,
        routed: Arc<AtomicBool>,
    }

    #[async_trait]
    impl crate::router::CommandRouter for StubRouter {
        async fn route(
            &self,
            _command: ClientCommand,
            _sink: Arc<dyn client::adapter::ClientEventSink>,
        ) {
            self.routed.store(true, Ordering::SeqCst);
        }
        async fn dispatch_slash(
            &self,
            _raw: Utf16JsonProjection,
            _cancellation: CancellationToken,
        ) -> Option<crate::router::SlashDispatchOutcome> {
            Some(crate::router::SlashDispatchOutcome {
                result: self.result.clone(),
                authority_events: Vec::new(),
            })
        }
    }

    #[tokio::test]
    async fn queued_goal_proposal_kickoffs_remain_visible_without_human_authority() {
        type Captured = (
            Vec<orchestrator::QueuedPromptInput>,
            Option<bool>,
            Option<orchestrator::native_user_message_source::NativeUserMessageSource>,
            serde_json::Value,
        );
        struct GoalDriver {
            calls: StdMutex<Vec<Captured>>,
            claims: StdMutex<Vec<String>>,
        }
        #[async_trait]
        impl TurnDriver for GoalDriver {
            async fn run_turn(&self, _: Utf16JsonProjection) {
                panic!("Goal kickoff must keep its source-preserving batch");
            }
            async fn claim_goal_proposal(&self, id: &str) -> bool {
                self.claims.lock().unwrap().push(id.to_owned());
                true
            }
            async fn run_queued_batch(
                &self,
                inputs: Vec<orchestrator::QueuedPromptInput>,
                _: CancellationToken,
            ) {
                self.calls.lock().unwrap().push((
                    inputs,
                    orchestrator::native_user_message_source::queued_turn_authority(),
                    orchestrator::native_user_message_source::current(),
                    orchestrator::mod_prompt_origin::current(),
                ));
            }
        }

        for (origin, expected_kind, queued_text, model_text) in [
            (
                lingxi_core::session::GoalOrigin::ProposalDirect,
                "task-notification",
                "/goal tests pass",
                "native goal kickoff",
            ),
            (
                lingxi_core::session::GoalOrigin::ProposalApproved,
                "auto-continuation",
                "Goal set: tests pass",
                "Goal set: tests pass",
            ),
        ] {
            let recorded = Arc::new(GoalDriver {
                calls: StdMutex::new(Vec::new()),
                claims: StdMutex::new(Vec::new()),
            });
            let driver: Arc<dyn TurnDriver> = recorded.clone();
            let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
            let connection = BridgeConnection::new()
                .bind(gate, driver.clone())
                .bind_router(Arc::new(StubRouter {
                    result: lingxi_core::host::SlashDispatchResult::RunAsTurn {
                        prompt: "native goal kickoff".into(),
                    },
                    routed: Arc::new(AtomicBool::new(false)),
                }));
            let id = format!("goal-proposal:{expected_kind}");
            let cancel = CancellationToken::new();
            connection
                .queue
                .enqueue_goal_proposal(id.clone(), queued_text.into(), origin, cancel.clone())
                .await;
            let drain = connection.mod_queue_drain();
            let interactions = TurnInteractions::default();
            // A kickoff can be drained inside a predecessor's human scope.
            // Its own host proof must shadow that ambient source as well.
            orchestrator::native_user_message_source::with_source(
                orchestrator::native_user_message_source::human(),
                drain_main_thread(
                    &driver,
                    &connection.queue,
                    &connection.loop_runtime,
                    &connection.active_turn,
                    &interactions,
                    &connection.queued_prompt_payloads,
                    &connection.turn_handoff,
                    Some(&drain),
                ),
            )
            .await;
            assert_eq!(*recorded.claims.lock().unwrap(), [id]);
            let calls = recorded.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            let (inputs, authority, source, mod_origin) = &calls[0];
            assert_eq!(*authority, Some(false));
            assert_eq!(inputs.len(), 1);
            assert!(!inputs[0].is_meta, "the confirmed kickoff remains visible");
            assert_eq!(inputs[0].text.string_at(""), Some(model_text));
            assert_eq!(
                inputs[0]
                    .message_origin
                    .as_ref()
                    .and_then(|value| value.string_at("/kind")),
                Some(expected_kind)
            );
            assert_eq!(
                source
                    .as_ref()
                    .and_then(|source| source.message_origin.as_ref())
                    .and_then(|value| value.string_at("/kind")),
                Some(expected_kind)
            );
            assert_eq!(
                mod_origin.get("kind").and_then(serde_json::Value::as_str),
                Some(expected_kind)
            );
            assert_eq!(
                orchestrator::native_user_message_source::queued_turn_authority(),
                None
            );
            cancel.cancel();
        }
    }

    struct CountingSlashRouter {
        calls: Arc<AtomicUsize>,
        raw: Arc<StdMutex<Option<Utf16JsonProjection>>>,
    }

    #[async_trait]
    impl crate::router::CommandRouter for CountingSlashRouter {
        async fn route(
            &self,
            _command: ClientCommand,
            _sink: Arc<dyn client::adapter::ClientEventSink>,
        ) {
            panic!("connection-owned slash dispatch should not use router.route");
        }

        async fn dispatch_slash(
            &self,
            raw: Utf16JsonProjection,
            _cancellation: CancellationToken,
        ) -> Option<crate::router::SlashDispatchOutcome> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            *self.raw.lock().unwrap() = Some(raw);
            Some(crate::router::SlashDispatchOutcome {
                result: lingxi_core::host::SlashDispatchResult::Handled {
                    display: "expanded only after claim".into(),
                },
                authority_events: Vec::new(),
            })
        }
    }

    #[tokio::test]
    async fn busy_raw_slash_waits_for_claim_then_dispatches_exact_source() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::new(StdMutex::new(None));
        let router = Arc::new(CountingSlashRouter {
            calls: calls.clone(),
            raw: seen.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, Arc::new(NoTurn))
            .bind_router(router);
        connection.turn_running.store(true, Ordering::SeqCst);
        let raw: Utf16JsonProjection = "/check-rewrite 🚀 keep raw".into();

        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: ClientTextDto::from_projection(&raw)
                    .expect("test slash raw text is a root string"),
                images: Vec::new(),
                turn_id: Some(77),
            })
            .await;

        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "busy input is not expanded early"
        );
        let queued = connection
            .queue
            .peek(|command| command.is_main_thread())
            .await
            .expect("busy slash is retained in the run-loop queue");
        assert!(queued.is_slash_command());
        assert_eq!(
            queued.text_projection().unwrap().string_units(""),
            raw.string_units(""),
            "queue retains the exact raw slash source"
        );

        let driver = connection.driver.as_ref().unwrap().clone();
        let mod_drain = connection.mod_queue_drain();
        super::drain_main_thread(
            &driver,
            &connection.queue,
            &connection.loop_runtime,
            &connection.active_turn,
            &TurnInteractions::default(),
            &connection.queued_prompt_payloads,
            &connection.turn_handoff,
            Some(&mod_drain),
        )
        .await;

        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            seen.lock()
                .unwrap()
                .as_ref()
                .and_then(|value| value.string_units("")),
            raw.string_units(""),
            "claim-time dispatch receives the original raw slash source"
        );
        connection.turn_running.store(false, Ordering::SeqCst);
    }

    #[tokio::test]
    async fn busy_goal_clear_dispatches_without_taking_the_active_turn() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::new(StdMutex::new(None));
        let router = Arc::new(CountingSlashRouter {
            calls: calls.clone(),
            raw: seen.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, Arc::new(NoTurn))
            .bind_router(router);
        connection.turn_running.store(true, Ordering::SeqCst);
        let raw: Utf16JsonProjection = "/goal CLEAR".into();
        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: ClientTextDto::from_projection(&raw).unwrap(),
                images: Vec::new(),
                turn_id: Some(77),
            })
            .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(seen.lock().unwrap().as_ref(), Some(&raw));
        assert!(connection.queue.snapshot().await.is_empty());
        assert!(connection.turn_running.load(Ordering::SeqCst));
    }

    struct BlockingHandledSlashRouter {
        started: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }

    #[async_trait]
    impl crate::router::CommandRouter for BlockingHandledSlashRouter {
        async fn route(&self, _: ClientCommand, _: Arc<dyn ClientEventSink>) {
            panic!("slash dispatch must use the connection-owned path");
        }

        async fn dispatch_slash(
            &self,
            _: Utf16JsonProjection,
            _: CancellationToken,
        ) -> Option<crate::router::SlashDispatchOutcome> {
            self.started.notify_one();
            self.release.notified().await;
            Some(crate::router::SlashDispatchOutcome {
                result: lingxi_core::host::SlashDispatchResult::Handled {
                    display: "local result".into(),
                },
                authority_events: Vec::new(),
            })
        }
    }

    #[derive(Default)]
    struct QueueDrainDriver {
        prompts: StdMutex<Vec<String>>,
        notify: tokio::sync::Notify,
    }

    #[async_trait]
    impl TurnDriver for QueueDrainDriver {
        async fn run_turn(&self, prompt: Utf16JsonProjection) {
            self.prompts
                .lock()
                .unwrap()
                .push(prompt.string_at("").unwrap_or_default().to_owned());
            self.notify.notify_one();
        }
    }

    #[tokio::test]
    async fn local_idle_slash_hands_intervening_prompt_to_queue_drainer() {
        let router = Arc::new(BlockingHandledSlashRouter {
            started: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        });
        let driver = Arc::new(QueueDrainDriver::default());
        let connection = Arc::new(
            BridgeConnection::new()
                .bind(
                    Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink))),
                    driver.clone(),
                )
                .bind_router(router.clone()),
        );
        let started = router.started.notified();
        let dispatch_connection = connection.clone();
        let slash = tokio::spawn(async move {
            dispatch_connection
                .dispatch(ClientCommand::RunSlashCommand {
                    raw: "/local".into(),
                    images: Vec::new(),
                    turn_id: Some(81),
                })
                .await;
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), started)
            .await
            .expect("idle slash dispatch started under its owner");

        connection
            .handle_send_prompt("queued while slash expands".into(), Vec::new(), Some(82))
            .await;
        assert!(!connection.queue.is_empty().await);
        router.release.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(1), slash)
            .await
            .expect("local slash returns")
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), driver.notify.notified())
            .await
            .expect("the local slash result must start a drainer for queued prompts");
        assert_eq!(
            driver.prompts.lock().unwrap().as_slice(),
            &["queued while slash expands".to_owned()]
        );
        let task = connection
            .active_turn_task
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .expect("the follow-up drainer owns cleanup");
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("the follow-up drainer releases admission")
            .unwrap();
        assert!(!connection.turn_running.load(Ordering::SeqCst));
    }

    struct CancellationObservingSlashRouter {
        started: tokio::sync::Notify,
        received: StdMutex<Option<CancellationToken>>,
    }

    #[async_trait]
    impl crate::router::CommandRouter for CancellationObservingSlashRouter {
        async fn route(&self, _: ClientCommand, _: Arc<dyn ClientEventSink>) {
            panic!("slash dispatch must use the connection-owned path");
        }

        async fn dispatch_slash(
            &self,
            _: Utf16JsonProjection,
            cancellation: CancellationToken,
        ) -> Option<crate::router::SlashDispatchOutcome> {
            *self.received.lock().unwrap() = Some(cancellation.clone());
            self.started.notify_one();
            cancellation.cancelled().await;
            None
        }
    }

    #[tokio::test]
    async fn idle_slash_cancel_reaches_dispatcher_and_emits_correlated_terminal_result() {
        let (endpoint, mut socket, sink) = super::connection_regression_test::captured_sink().await;
        let router = Arc::new(CancellationObservingSlashRouter {
            started: tokio::sync::Notify::new(),
            received: StdMutex::new(None),
        });
        let connection = Arc::new(
            BridgeConnection::new()
                .bind(
                    Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink))),
                    Arc::new(NoTurn),
                )
                .bind_router(router.clone()),
        );
        assert!(connection.claim_outbound(&sink).await);
        let started = router.started.notified();
        let dispatch_connection = connection.clone();
        let slash = tokio::spawn(async move {
            dispatch_connection
                .dispatch(ClientCommand::RunSlashCommand {
                    raw: "/cancel-me".into(),
                    images: Vec::new(),
                    turn_id: Some(83),
                })
                .await;
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), started)
            .await
            .expect("slash dispatch starts only after owner admission");
        let cancellation = router.received.lock().unwrap().as_ref().unwrap().clone();
        connection.cancel_active_turn(Some(83)).await;
        assert!(cancellation.is_cancelled());
        tokio::time::timeout(std::time::Duration::from_secs(1), slash)
            .await
            .expect("cancelled dispatcher returns and is joined")
            .unwrap();
        let Frame::Event(ClientEvent::SlashCommandResult {
            turn_id, is_error, ..
        }) = super::connection_regression_test::next_frame(&mut socket).await
        else {
            panic!("pre-model cancellation must emit a correlated terminal result");
        };
        assert_eq!(turn_id, Some(83));
        assert!(is_error);
        let task = connection
            .active_turn_task
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .expect("cancelled expansion hands off queue cleanup");
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("drainer joins after cancellation")
            .unwrap();
        assert!(!connection.turn_running.load(Ordering::SeqCst));
        connection.close_connection(None).await;
        endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn cancel_removes_unclaimed_raw_slash_before_dispatch() {
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::new(StdMutex::new(None));
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, Arc::new(NoTurn))
            .bind_router(Arc::new(CountingSlashRouter {
                calls: calls.clone(),
                raw: seen,
            }));
        connection.turn_running.store(true, Ordering::SeqCst);
        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/inspect".into(),
                images: Vec::new(),
                turn_id: Some(78),
            })
            .await;
        assert!(!connection.queue.is_empty().await);
        assert_eq!(connection.queued_prompt_payloads.lock().await.len(), 1);

        connection.cancel_active_turn(Some(78)).await;

        assert!(connection.queue.is_empty().await);
        assert!(connection.queued_prompt_payloads.lock().await.is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn retained_policy_refusal_rejects_prompts_and_slashes_before_publication() {
        let (endpoint, mut socket, sink) = super::connection_regression_test::captured_sink().await;
        let refusal = harness_runtime::desktop::PolicyHelperRefusalProbe::test_probe();
        refusal.trigger_refusal_for_test();
        let calls = Arc::new(AtomicUsize::new(0));
        let raw = Arc::new(StdMutex::new(None));
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, Arc::new(NoTurn))
            .bind_router(Arc::new(CountingSlashRouter {
                calls: calls.clone(),
                raw,
            }))
            .with_policy_helper_refusal(refusal);
        assert!(connection.claim_outbound(&sink).await);

        connection
            .dispatch(ClientCommand::SendPrompt {
                text: "must not be admitted".into(),
                prompt_mode: None,
                images: Vec::new(),
                turn_id: Some(701),
                visualization_context: None,
            })
            .await;
        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/must-not-expand".into(),
                images: Vec::new(),
                turn_id: Some(702),
            })
            .await;

        for _ in 0..2 {
            let Frame::Event(ClientEvent::Error { kind, message }) =
                super::connection_regression_test::next_frame(&mut socket).await
            else {
                panic!("retained refusal must preserve its generic Error event");
            };
            assert!(matches!(kind, ErrorKindDto::Rejected));
            assert_eq!(message.display(), "policyHelpers.linux");
        }
        let Frame::Event(ClientEvent::SlashCommandResult {
            turn_id,
            display,
            is_error,
        }) = super::connection_regression_test::next_frame(&mut socket).await
        else {
            panic!("retained slash refusal must also close its correlated request");
        };
        assert_eq!(turn_id, Some(702));
        assert_eq!(display.display(), "policyHelpers.linux");
        assert!(is_error);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(connection.queue.is_empty().await);
        assert!(connection.queued_prompt_payloads.lock().await.is_empty());
        assert!(!connection.turn_running.load(Ordering::SeqCst));
        assert!(!connection.active_turn.is_active());

        connection.close_connection(None).await;
        endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn slash_without_driver_preserves_error_and_emits_correlated_terminal_result() {
        let (endpoint, mut socket, sink) = super::connection_regression_test::captured_sink().await;
        let connection = BridgeConnection::new();
        assert!(connection.claim_outbound(&sink).await);

        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/model".into(),
                images: Vec::new(),
                turn_id: Some(704),
            })
            .await;

        let Frame::Event(ClientEvent::Error { kind, message }) =
            super::connection_regression_test::next_frame(&mut socket).await
        else {
            panic!("missing-driver rejection must preserve the generic Error event");
        };
        assert!(matches!(kind, ErrorKindDto::Rejected));
        assert_eq!(message.display(), "slash command requires a session driver");
        let Frame::Event(ClientEvent::SlashCommandResult {
            turn_id,
            display,
            is_error,
        }) = super::connection_regression_test::next_frame(&mut socket).await
        else {
            panic!("missing-driver slash must emit a correlated terminal result");
        };
        assert_eq!(turn_id, Some(704));
        assert_eq!(display.display(), "slash command requires a session driver");
        assert!(is_error);

        connection.close_connection(None).await;
        endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn policy_refusal_latch_cancels_and_joins_the_owned_slash() {
        let (endpoint, mut socket, sink) = super::connection_regression_test::captured_sink().await;
        let refusal = harness_runtime::desktop::PolicyHelperRefusalProbe::test_probe();
        let router = Arc::new(CancellationObservingSlashRouter {
            started: tokio::sync::Notify::new(),
            received: StdMutex::new(None),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = Arc::new(
            BridgeConnection::new()
                .bind(gate, Arc::new(NoTurn))
                .bind_router(router.clone())
                .with_policy_helper_refusal(refusal.clone())
                .with_queue_wakeup(),
        );
        assert!(connection.claim_outbound(&sink).await);

        let started = router.started.notified();
        let dispatch_connection = connection.clone();
        let slash = tokio::spawn(async move {
            dispatch_connection
                .dispatch(ClientCommand::RunSlashCommand {
                    raw: "/cancel-on-policy-refusal".into(),
                    images: Vec::new(),
                    turn_id: Some(703),
                })
                .await;
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), started)
            .await
            .expect("slash is admitted before the refusal is latched");
        slash.await.unwrap();
        let cancellation = router.received.lock().unwrap().as_ref().unwrap().clone();

        refusal.trigger_refusal_for_test();
        tokio::time::timeout(std::time::Duration::from_secs(2), cancellation.cancelled())
            .await
            .expect("the refusal watcher cancels the active owner");
        let mut saw_refusal = false;
        let mut saw_slash_terminal = false;
        for _ in 0..2 {
            match super::connection_regression_test::next_frame(&mut socket).await {
                Frame::Event(ClientEvent::Error { kind, message }) => {
                    assert!(matches!(kind, ErrorKindDto::Rejected));
                    assert_eq!(message.display(), "policyHelpers.linux");
                    saw_refusal = true;
                }
                Frame::Event(ClientEvent::SlashCommandResult {
                    turn_id,
                    display,
                    is_error,
                }) => {
                    assert_eq!(turn_id, Some(703));
                    assert_eq!(display.display(), "policyHelpers.linux");
                    assert!(is_error);
                    saw_slash_terminal = true;
                }
                frame => panic!("unexpected frame for canceled slash: {frame:?}"),
            }
        }
        assert!(saw_refusal, "the existing generic refusal remains visible");
        assert!(
            saw_slash_terminal,
            "the slash request receives a correlated terminal result"
        );

        let task = connection
            .active_turn_task
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .expect("the slash expansion task remains owned until it settles");
        tokio::time::timeout(std::time::Duration::from_secs(1), task)
            .await
            .expect("the cancelled slash task is joined after dispatch settles")
            .unwrap();
        assert!(connection.queue.is_empty().await);
        assert!(connection.queued_prompt_payloads.lock().await.is_empty());
        assert!(!connection.turn_running.load(Ordering::SeqCst));
        assert!(!connection.active_turn.is_active());

        connection.close_connection(None).await;
        endpoint.shutdown().await;
    }

    fn mod_queue_drain_for_refusal_test(
        queue: Arc<MessageQueueManager>,
        pending: PendingModCommands,
        prompts: PendingModPrompts,
        refusal: harness_runtime::desktop::PolicyHelperRefusalProbe,
    ) -> ModQueueDrain {
        ModQueueDrain {
            pending,
            prompts,
            router: None,
            events: Arc::new(UnscopedFrameEventSink {
                out: Arc::new(Mutex::new(None)),
            }),
            policy_helper_refusal: Some(refusal),
            queue,
            driver: None,
            loop_runtime: Arc::new(tool_cron::LoopRuntime::default()),
            transition_active: Arc::new(AtomicBool::new(false)),
            compact_work: Arc::new(CompactWork::default()),
        }
    }

    #[tokio::test]
    async fn mod_command_refusal_removes_late_queue_publication_after_observer_drains_map() {
        use command_api::ModCommandQueue as _;

        let queue = Arc::new(MessageQueueManager::new());
        let pending: PendingModCommands = Arc::new(StdMutex::new(HashMap::new()));
        let prompts: PendingModPrompts = Arc::new(StdMutex::new(HashMap::new()));
        let refusal = harness_runtime::desktop::PolicyHelperRefusalProbe::test_probe();
        let pause = Arc::new(ModQueueEnqueuePause::default());
        let runner = BridgeModCommandQueue {
            queue: queue.clone(),
            pending: pending.clone(),
            prompts: prompts.clone(),
            policy_helper_refusal: Some(refusal.clone()),
            before_enqueue: Some(pause.clone()),
        };
        let drain = mod_queue_drain_for_refusal_test(
            queue.clone(),
            pending.clone(),
            prompts,
            refusal.clone(),
        );
        let reached = pause.reached.notified();
        let call =
            tokio::spawn(async move { runner.enqueue("demo", "hello".into(), "Ada".into()).await });
        tokio::time::timeout(std::time::Duration::from_secs(1), reached)
            .await
            .expect("pause after pending publication, before queue insertion");
        assert_eq!(pending.lock().unwrap().len(), 1);
        assert!(queue.is_empty().await);

        refusal.trigger_refusal_for_test();
        let error = refusal.current().expect("refusal is retained");
        fail_pending_mod_calls_on_refusal(&drain, &error).await;
        assert!(pending.lock().unwrap().is_empty());
        assert!(queue.is_empty().await, "observer ran before publication");

        pause.release.notify_one();
        let result = tokio::time::timeout(std::time::Duration::from_secs(1), call)
            .await
            .expect("late publication is removed and the already-settled call returns")
            .unwrap();
        assert!(result.is_err());
        assert!(
            queue.is_empty().await,
            "the UUID cannot survive refusal after the observer drained the map"
        );
    }

    #[tokio::test]
    async fn mod_prompt_refusal_removes_late_queue_publication_after_observer_drains_map() {
        use command_api::ModCommandQueue as _;

        let queue = Arc::new(MessageQueueManager::new());
        let pending: PendingModCommands = Arc::new(StdMutex::new(HashMap::new()));
        let prompts: PendingModPrompts = Arc::new(StdMutex::new(HashMap::new()));
        let refusal = harness_runtime::desktop::PolicyHelperRefusalProbe::test_probe();
        let pause = Arc::new(ModQueueEnqueuePause::default());
        let runner = BridgeModCommandQueue {
            queue: queue.clone(),
            pending,
            prompts: prompts.clone(),
            policy_helper_refusal: Some(refusal.clone()),
            before_enqueue: Some(pause.clone()),
        };
        let drain = mod_queue_drain_for_refusal_test(
            queue.clone(),
            runner.pending.clone(),
            prompts.clone(),
            refusal.clone(),
        );
        let reached = pause.reached.notified();
        let call = tokio::spawn(async move {
            runner
                .enqueue_prompt("demo", "follow up".into(), true)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), reached)
            .await
            .expect("pause after pending publication, before queue insertion");
        assert_eq!(prompts.lock().unwrap().len(), 1);
        assert!(queue.is_empty().await);

        refusal.trigger_refusal_for_test();
        let error = refusal.current().expect("refusal is retained");
        fail_pending_mod_calls_on_refusal(&drain, &error).await;
        assert!(prompts.lock().unwrap().is_empty());
        assert!(queue.is_empty().await, "observer ran before publication");

        pause.release.notify_one();
        let result = tokio::time::timeout(std::time::Duration::from_secs(1), call)
            .await
            .expect("late publication is removed and the already-settled call returns")
            .unwrap();
        assert!(result.is_err());
        assert!(
            queue.is_empty().await,
            "the UUID cannot survive refusal after the observer drained the map"
        );
    }

    struct ModContextExecutor;

    #[async_trait]
    impl command_api::ModCommandExecutor for ModContextExecutor {
        async fn run(
            &self,
            _plugin: &str,
            _command: &Utf16JsonProjection,
            args: &Utf16JsonProjection,
            context: command_api::ModCommandRunContext,
        ) -> Result<Utf16JsonProjection, Utf16JsonProjection> {
            let args = args.string_at("").unwrap_or_default();
            let raw = format!(
                "{}:{}:{}:{}:{args}",
                context.origin["kind"].as_str().unwrap(),
                context.origin["name"].as_str().unwrap_or("-"),
                context.is_fullscreen,
                context.columns
            );
            command_api::record_mod_command_settlement(text_object_projection(raw.clone().into()));
            Ok(format!("display: {raw}").into())
        }
    }

    struct ModContextRouter(command_api::RegistrySlashDispatcher);

    struct RecordingModContext(Arc<StdMutex<Option<command_api::ModCommandRunContext>>>);

    #[async_trait]
    impl command_api::ModCommandExecutor for RecordingModContext {
        async fn run(
            &self,
            _plugin: &str,
            _command: &Utf16JsonProjection,
            _args: &Utf16JsonProjection,
            context: command_api::ModCommandRunContext,
        ) -> Result<Utf16JsonProjection, Utf16JsonProjection> {
            *self.0.lock().unwrap() = Some(context);
            Ok("recorded".into())
        }
    }

    #[async_trait]
    impl crate::router::CommandRouter for ModContextRouter {
        async fn route(
            &self,
            _command: ClientCommand,
            _sink: Arc<dyn client::adapter::ClientEventSink>,
        ) {
        }

        async fn dispatch_slash(
            &self,
            raw: Utf16JsonProjection,
            cancellation: CancellationToken,
        ) -> Option<crate::router::SlashDispatchOutcome> {
            use lingxi_core::host::SlashCommandDispatcher as _;
            Some(crate::router::SlashDispatchOutcome {
                result: self.0.dispatch(raw, cancellation).await,
                authority_events: Vec::new(),
            })
        }
    }

    struct ReentrantModRouter {
        queue: Arc<dyn command_api::ModCommandQueue>,
        settled: Arc<Mutex<Option<Result<Utf16JsonProjection, Utf16JsonProjection>>>>,
        queued_result: lingxi_core::host::SlashDispatchResult,
    }

    struct BlockingQueuedDriver {
        started: Arc<Notify>,
        release: Arc<Notify>,
    }

    #[async_trait]
    impl TurnDriver for BlockingQueuedDriver {
        async fn run_turn(&self, _prompt: Utf16JsonProjection) {
            panic!("queued turn must use its queue entry");
        }

        async fn run_queued_turn(
            &self,
            _prompt: Utf16JsonProjection,
            _in_human_turn: bool,
            _cancel: CancellationToken,
        ) {
            self.started.notify_one();
            self.release.notified().await;
        }
    }

    #[async_trait]
    impl crate::router::CommandRouter for ReentrantModRouter {
        async fn route(
            &self,
            command: ClientCommand,
            _sink: Arc<dyn client::adapter::ClientEventSink>,
        ) {
            if matches!(command, ClientCommand::ClearSession) {
                let result = self
                    .queue
                    .enqueue("demo", "hello".into(), "Ada".into())
                    .await;
                *self.settled.lock().await = Some(result);
            }
        }

        async fn dispatch_slash(
            &self,
            raw: Utf16JsonProjection,
            _cancellation: CancellationToken,
        ) -> Option<crate::router::SlashDispatchOutcome> {
            if crate::router::source_text_eq_ascii(&raw, "/clear") {
                let result = self
                    .queue
                    .enqueue("demo", "hello".into(), "Ada".into())
                    .await;
                *self.settled.lock().await = Some(result);
                return Some(crate::router::SlashDispatchOutcome {
                    result: lingxi_core::host::SlashDispatchResult::Handled {
                        display: "cleared".into(),
                    },
                    authority_events: Vec::new(),
                });
            }
            Some(crate::router::SlashDispatchOutcome {
                result: self.queued_result.clone(),
                authority_events: Vec::new(),
            })
        }
    }

    #[tokio::test]
    async fn mod_command_run_uses_bridge_queue_and_settles_local_result() {
        use command_api::ModCommandQueue as _;
        use hooks::mods::ModCommandCatalog as _;

        let queue = Arc::new(MessageQueueManager::new());
        let pending: PendingModCommands = Arc::new(StdMutex::new(HashMap::new()));
        let runner = BridgeModCommandQueue {
            queue: queue.clone(),
            pending: pending.clone(),
            prompts: Arc::new(StdMutex::new(HashMap::new())),
            policy_helper_refusal: None,
            before_enqueue: None,
        };
        let call =
            tokio::spawn(async move { runner.enqueue("demo", "hello".into(), "Ada".into()).await });
        let queued = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Some(command) = queue.peek(|_| true).await {
                    break command;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(queued.source, QueueSource::Plugin);
        assert_eq!(queued.priority, QueuePriority::Later);
        assert_eq!(queued.text(), Some("/hello Ada"));

        let registry = Arc::new(tokio::sync::RwLock::new(command_api::CommandRegistry::new()));
        let catalog = command_api::RegistryModCommandCatalog::new(registry.clone());
        catalog.bind_executor(Arc::new(ModContextExecutor));
        catalog
            .register(
                "demo",
                harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                    &serde_json::json!({"name":"hello","description":"Greet"}),
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let drain = ModQueueDrain {
            pending,
            prompts: Arc::new(StdMutex::new(HashMap::new())),
            router: Some(Arc::new(ModContextRouter(
                command_api::RegistrySlashDispatcher::new(registry),
            ))),
            events: Arc::new(UnscopedFrameEventSink {
                out: Arc::new(Mutex::new(None)),
            }),
            policy_helper_refusal: None,
            queue: queue.clone(),
            driver: None,
            loop_runtime: Arc::new(tool_cron::LoopRuntime::default()),
            transition_active: Arc::new(AtomicBool::new(false)),
            compact_work: Arc::new(CompactWork::default()),
        };
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
        });
        drain_main_thread(
            &driver,
            &queue,
            &Arc::new(tool_cron::LoopRuntime::default()),
            &ActiveTurnControl::default(),
            &TurnInteractions::default(),
            &Arc::new(Mutex::new(HashMap::new())),
            &Arc::new(Mutex::new(())),
            Some(&drain),
        )
        .await;
        assert_eq!(
            call.await.unwrap().unwrap().string_at("/text"),
            Some("plugin:demo:false:80:Ada")
        );
    }

    #[tokio::test]
    async fn mod_prompt_submit_uses_later_queue_and_settles_on_admission() {
        let connection = BridgeConnection::new();
        let queue = connection.queue_handle();
        let runner = connection.mod_command_queue();
        let call = tokio::spawn(async move {
            runner
                .enqueue_prompt("demo", "follow up".into(), true)
                .await
        });
        let queued = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Some(command) = queue.peek(|_| true).await {
                    break command;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(queued.text(), Some("follow up"));
        assert_eq!(queued.source, QueueSource::Plugin);
        assert_eq!(queued.priority, QueuePriority::Later);
        assert!(!queued.is_meta);
        assert!(batchable_prompt_snapshot(
            &queue,
            &connection.queued_prompt_payloads,
            &connection.turn_handoff,
        )
        .await
        .is_empty());

        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
        });
        let turn = run_queued_mod_command(
            &queued,
            &connection.mod_queue_drain(),
            &driver,
            &connection.active_turn,
            &connection.turn_handoff,
            false,
        )
        .await
        .unwrap();
        assert_eq!(turn.prompt.string_at(""), Some("follow up"));
        assert!(turn.as_user);
        assert_eq!(
            turn.origin,
            serde_json::json!({"kind":"plugin","name":"demo","asUser":true})
        );
        assert_eq!(
            call.await.unwrap().unwrap().string_at("/text"),
            Some("follow up")
        );
    }

    #[tokio::test]
    async fn bridge_plugin_prompt_origin_reaches_the_driven_turn() {
        struct OriginDriver(Arc<Mutex<Option<serde_json::Value>>>);

        #[async_trait]
        impl TurnDriver for OriginDriver {
            async fn run_turn(&self, _prompt: Utf16JsonProjection) {
                *self.0.lock().await = Some(orchestrator::mod_prompt_origin::current());
            }
        }

        let connection = BridgeConnection::new();
        let queue = connection.queue_handle();
        let runner = connection.mod_command_queue();
        let call = tokio::spawn(async move {
            runner
                .enqueue_prompt("demo", "follow up".into(), true)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while queue.peek(|_| true).await.is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let seen = Arc::new(Mutex::new(None));
        let driver: Arc<dyn TurnDriver> = Arc::new(OriginDriver(seen.clone()));
        drain_main_thread(
            &driver,
            &queue,
            &Arc::new(tool_cron::LoopRuntime::default()),
            &connection.active_turn,
            &TurnInteractions::default(),
            &connection.queued_prompt_payloads,
            &connection.turn_handoff,
            Some(&connection.mod_queue_drain()),
        )
        .await;
        assert_eq!(
            call.await.unwrap().unwrap().string_at("/text"),
            Some("follow up")
        );
        assert_eq!(
            *seen.lock().await,
            Some(serde_json::json!({"kind":"plugin","name":"demo","asUser":true}))
        );
    }

    #[tokio::test]
    async fn bridge_session_transition_retires_queued_mod_command() {
        let connection = BridgeConnection::new();
        let queue = connection.queue_handle();
        let runner = connection.mod_command_queue();
        let call =
            tokio::spawn(async move { runner.enqueue("demo", "hello".into(), "Ada".into()).await });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while queue.peek(|_| true).await.is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        connection.stop_loop_for_session_transition().await;
        assert_eq!(
            call.await.unwrap().unwrap_err().string_at(""),
            Some("the command was removed from the queue before it ran")
        );
        assert!(queue.snapshot().await.is_empty());

        let prompt_runner = connection.mod_command_queue();
        let prompt_call = tokio::spawn(async move {
            prompt_runner
                .enqueue_prompt("demo", "follow up".into(), false)
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while queue.peek(|_| true).await.is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        connection.stop_loop_for_session_transition().await;
        assert_eq!(
            prompt_call.await.unwrap().unwrap().string_at("/drop"),
            Some("the prompt was removed from the queue before it ran")
        );
        assert!(queue.snapshot().await.is_empty());

        let runner = connection.mod_command_queue();
        let disconnect_call =
            tokio::spawn(
                async move { runner.enqueue("demo", "hello".into(), "again".into()).await },
            );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while queue.peek(|_| true).await.is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        connection.close_connection(None).await;
        assert_eq!(
            disconnect_call.await.unwrap().unwrap_err().string_at(""),
            Some("the command was removed from the queue before it ran")
        );
        assert!(queue.snapshot().await.is_empty());
    }

    async fn join_active_slash_task(connection: &BridgeConnection) {
        let task = connection
            .active_turn_task
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .expect("idle slash command owns a background task");
        tokio::time::timeout(std::time::Duration::from_secs(3), task)
            .await
            .expect("owned slash task completes")
            .unwrap();
    }

    #[tokio::test]
    async fn bridge_slash_input_stamps_bridge_origin_on_mod_command() {
        use hooks::mods::ModCommandCatalog as _;

        let registry = Arc::new(tokio::sync::RwLock::new(command_api::CommandRegistry::new()));
        let catalog = command_api::RegistryModCommandCatalog::new(registry.clone());
        let seen = Arc::new(StdMutex::new(None));
        catalog.bind_executor(Arc::new(RecordingModContext(seen.clone())));
        catalog
            .register(
                "demo",
                harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                    &serde_json::json!({"name":"origin","description":"Inspect"}),
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, driver)
            .bind_router(Arc::new(ModContextRouter(
                command_api::RegistrySlashDispatcher::new(registry),
            )));
        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/origin".into(),
                images: Vec::new(),
                turn_id: None,
            })
            .await;
        join_active_slash_task(&connection).await;
        let context = seen.lock().unwrap().clone().expect("Mod handler ran");
        assert_eq!(context.origin, serde_json::json!({"kind":"bridge"}));
        assert!(!context.is_fullscreen);
        assert_eq!(context.columns, 80);
    }

    #[tokio::test]
    async fn bridge_transition_can_await_its_own_mod_command_without_deadlock() {
        let captured = Arc::new(Mutex::new(None));
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: captured.clone(),
            notify: Arc::new(Notify::new()),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new();
        let settled = Arc::new(Mutex::new(None));
        let router = Arc::new(ReentrantModRouter {
            queue: connection.mod_command_queue(),
            settled: settled.clone(),
            queued_result: lingxi_core::host::SlashDispatchResult::Handled {
                display: "nested".into(),
            },
        });
        let connection = connection
            .bind(gate, driver)
            .bind_router(router)
            .with_queue_wakeup();
        connection.handshaken.store(true, Ordering::SeqCst);

        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            connection.dispatch(ClientCommand::ClearSession),
        )
        .await
        .expect("ClearSession must settle its nested Mod command");
        assert_eq!(
            settled
                .lock()
                .await
                .take()
                .unwrap()
                .unwrap()
                .string_at("/text"),
            Some("nested")
        );
        assert!(!connection.transition_active.load(Ordering::SeqCst));

        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/clear".into(),
                images: Vec::new(),
                turn_id: None,
            })
            .await;
        join_active_slash_task(&connection).await;
        assert_eq!(
            settled
                .lock()
                .await
                .take()
                .unwrap()
                .unwrap()
                .string_at("/text"),
            Some("nested")
        );
        assert!(!connection.transition_active.load(Ordering::SeqCst));
        assert!(captured.lock().await.is_none());
    }

    #[tokio::test]
    async fn bridge_transition_can_await_plugin_prompt_command_without_deadlock() {
        let captured = Arc::new(Mutex::new(None));
        let notify = Arc::new(Notify::new());
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: captured.clone(),
            notify: notify.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new();
        let settled = Arc::new(Mutex::new(None));
        let router = Arc::new(ReentrantModRouter {
            queue: connection.mod_command_queue(),
            settled: settled.clone(),
            queued_result: lingxi_core::host::SlashDispatchResult::RunAsTurn {
                prompt: "expanded plugin prompt".into(),
            },
        });
        let connection = connection
            .bind(gate, driver)
            .bind_router(router)
            .with_queue_wakeup();
        connection.handshaken.store(true, Ordering::SeqCst);

        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            connection.dispatch(ClientCommand::ClearSession),
        )
        .await
        .expect("prompt command must settle under a parent transition");
        assert_eq!(
            settled
                .lock()
                .await
                .take()
                .unwrap()
                .unwrap()
                .to_json_string()
                .unwrap(),
            "{}"
        );
        tokio::time::timeout(std::time::Duration::from_secs(3), notify.notified())
            .await
            .expect("queued model turn must run after command admission");
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while connection.active_turn.is_active() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("queued model turn must retire its owner");
        assert_eq!(
            captured
                .lock()
                .await
                .as_ref()
                .and_then(|(prompt, _, _)| prompt.string_at("")),
            Some("expanded plugin prompt")
        );
        assert!(!connection.active_turn.is_active());
        assert!(!connection.transition_active.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn bridge_plugin_prompt_settles_before_its_model_turn_finishes() {
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let driver: Arc<dyn TurnDriver> = Arc::new(BlockingQueuedDriver {
            started: started.clone(),
            release: release.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new();
        let settled = Arc::new(Mutex::new(None));
        let router = Arc::new(ReentrantModRouter {
            queue: connection.mod_command_queue(),
            settled: settled.clone(),
            queued_result: lingxi_core::host::SlashDispatchResult::RunAsTurn {
                prompt: "expanded plugin prompt".into(),
            },
        });
        let connection = connection
            .bind(gate, driver)
            .bind_router(router)
            .with_queue_wakeup();
        connection.handshaken.store(true, Ordering::SeqCst);

        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            connection.dispatch(ClientCommand::ClearSession),
        )
        .await
        .expect("command admission must leave the socket loop free");
        assert_eq!(
            settled
                .lock()
                .await
                .take()
                .unwrap()
                .unwrap()
                .to_json_string()
                .unwrap(),
            "{}"
        );
        tokio::time::timeout(std::time::Duration::from_secs(3), started.notified())
            .await
            .expect("model turn must start separately");
        assert!(connection.active_turn.is_active());
        assert!(connection.turn_running.load(Ordering::SeqCst));
        release.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while connection.active_turn.is_active()
                || connection.turn_running.load(Ordering::SeqCst)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("queued turn must release its owner");
    }

    /// A `RunSlashCommand` whose dispatcher yields `RunAsTurn` (a `type: "prompt"`
    /// command like `/loop`) must be fed through the SAME enqueue-or-spawn turn
    /// path as a `SendPrompt` — driving the bound `TurnDriver` with the EXPANDED
    /// prompt — and must NOT take the display-only `route` fallback.
    #[tokio::test]
    async fn run_slash_command_run_as_turn_drives_turn() {
        let captured = Arc::new(Mutex::new(None));
        let notify = Arc::new(Notify::new());
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: captured.clone(),
            notify: notify.clone(),
        });
        let routed = Arc::new(AtomicBool::new(false));
        let router: Arc<dyn crate::router::CommandRouter> = Arc::new(StubRouter {
            result: lingxi_core::host::SlashDispatchResult::RunAsTurn {
                prompt: "EXPANDED /loop prompt".into(),
            },
            routed: routed.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, driver)
            .bind_router(router);

        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/loop 5m /babysit-prs".into(),
                images: Vec::new(),
                turn_id: Some(41),
            })
            .await;

        // `dispatch` SPAWNS the turn; wait for the recording driver to fire.
        notify.notified().await;
        join_active_slash_task(&connection).await;
        let got = captured.lock().await.clone().expect("driver must run");
        assert_eq!(got.0.string_at(""), Some("EXPANDED /loop prompt".into()));
        assert!(
            !routed.load(Ordering::SeqCst),
            "a RunAsTurn result must NOT take the display-only route fallback"
        );
    }

    #[tokio::test]
    async fn run_slash_command_run_as_turn_preserves_inline_images() {
        let captured = Arc::new(Mutex::new(None));
        let notify = Arc::new(Notify::new());
        let driver: Arc<dyn TurnDriver> = Arc::new(BatchRecordingDriver {
            captured: captured.clone(),
            notify: notify.clone(),
        });
        let router: Arc<dyn crate::router::CommandRouter> = Arc::new(StubRouter {
            result: lingxi_core::host::SlashDispatchResult::RunAsTurn {
                prompt: "EXPANDED /inspect prompt".into(),
            },
            routed: Arc::new(AtomicBool::new(false)),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, driver)
            .bind_router(router);
        let wire_images = vec![ImageRefDto {
            media_type: "image/png".into(),
            base64: "cG5nLWltYWdl".into(),
        }];

        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/inspect".into(),
                images: wire_images,
                turn_id: Some(42),
            })
            .await;
        notify.notified().await;
        join_active_slash_task(&connection).await;

        let inputs = captured
            .lock()
            .await
            .clone()
            .expect("turn driver must capture the input batch");
        assert_eq!(inputs.len(), 1);
        assert_eq!(
            inputs[0].text.string_at(""),
            Some("EXPANDED /inspect prompt")
        );
        assert_eq!(
            inputs[0].images,
            vec![lingxi_core::types::ImageSource::Base64 {
                media_type: "image/png".into(),
                data: "cG5nLWltYWdl".into(),
            }],
            "RunSlashCommand's ordered wire image is carried into the model batch"
        );
    }

    /// A `RunSlashCommand` whose dispatcher yields a display-only `Handled` result
    /// (a `type: "local"` command like `/help`) must surface the dispatch result's
    /// text DIRECTLY and must NOT drive a turn — and crucially must NOT re-`route()`
    /// (which would call `dispatcher.dispatch()` a SECOND time, re-running the
    /// builtin's `handle()` and any of its side effects). Reusing the already-
    /// computed `dispatch_slash` disposition is the no-double-dispatch fix.
    #[tokio::test]
    async fn run_slash_command_handled_surfaces_text_without_redispatch() {
        let captured = Arc::new(Mutex::new(None));
        let notify = Arc::new(Notify::new());
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: captured.clone(),
            notify,
        });
        let routed = Arc::new(AtomicBool::new(false));
        let router: Arc<dyn crate::router::CommandRouter> = Arc::new(StubRouter {
            result: lingxi_core::host::SlashDispatchResult::Handled {
                display: "help text".into(),
            },
            routed: routed.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new()
            .bind(gate, driver)
            .bind_router(router);

        connection
            .dispatch(ClientCommand::RunSlashCommand {
                raw: "/help".into(),
                images: Vec::new(),
                turn_id: Some(42),
            })
            .await;
        join_active_slash_task(&connection).await;

        assert!(
            !routed.load(Ordering::SeqCst),
            "a display-only Handled result must NOT re-route (no double-dispatch); \
             the already-computed disposition's text is surfaced directly"
        );
        assert!(
            captured.lock().await.is_none(),
            "a display-only command must NOT drive a turn"
        );
    }

    struct CancelAwareBlockDriver {
        started: Arc<Notify>,
        cancel_observed: Arc<Notify>,
        release: Arc<Notify>,
    }

    #[async_trait]
    impl TurnDriver for CancelAwareBlockDriver {
        async fn run_turn(&self, _prompt: Utf16JsonProjection) {
            panic!("connection must use the cancel-aware entry");
        }

        async fn run_turn_with_images_and_cancel(
            &self,
            _prompt: Utf16JsonProjection,
            _images: Vec<ImageRefDto>,
            cancel: CancellationToken,
        ) {
            self.started.notify_one();
            cancel.cancelled().await;
            self.cancel_observed.notify_one();
            // Models an InterruptBehavior::Block tool: cancellation has been
            // observed, but the owner does not return until the safe boundary.
            self.release.notified().await;
        }
    }

    #[test]
    fn cancellation_priority_requires_an_existing_matching_turn() {
        use bridge::wire::{BridgeRequest, Frame};
        use bridge::FramePump;
        let connection = BridgeConnection::new();
        let cancel = |turn_id| {
            Frame::Request(BridgeRequest {
                trace_context: None,
                id: 1,
                method: "command".into(),
                params: serialize_source(&ClientCommand::Cancel { turn_id })
                    .expect("cancel command serializes as source JSON"),
            })
        };
        // Slow SetModel -> queued SendPrompt(42) -> Cancel(42): cancellation
        // must stay behind the prompt until it has claimed the active slot.
        assert!(!connection.is_priority_frame(&cancel(Some(42))));
        assert!(!connection.is_priority_frame(&cancel(None)));
        let (generation, _) = connection.active_turn.begin(Some(41));
        assert!(!connection.is_priority_frame(&cancel(Some(42))));
        assert!(connection.is_priority_frame(&cancel(Some(41))));
        assert!(connection.is_priority_frame(&cancel(None)));
        connection.active_turn.finish(generation);
        let (generation, _) = connection.active_turn.begin(Some(42));
        assert!(connection.is_priority_frame(&cancel(Some(42))));
        connection.active_turn.finish(generation);
        assert!(!connection.is_priority_frame(&cancel(Some(42))));
    }

    #[test]
    fn audio_capability_updates_share_the_response_lane_after_handshake() {
        use bridge::wire::{BridgeRequest, Frame};
        use bridge::FramePump;

        let connection = BridgeConnection::new();
        let update = Frame::Request(BridgeRequest {
            trace_context: None,
            id: 1,
            method: "command".into(),
            params: serialize_source(&ClientCommand::UpdateAudioCapabilities {
                capabilities: client::protocol::audio::AudioCapabilitySnapshotDto {
                    service_epoch: 8,
                    support_revision: 1,
                    supported_operations: vec![],
                    readiness: vec![],
                    max_payload_bytes: 1024,
                },
            })
            .expect("audio capability command serializes as source JSON"),
        });

        assert!(!connection.is_priority_frame(&update));
        connection.handshaken.store(true, Ordering::SeqCst);
        assert!(connection.is_priority_frame(&update));
    }

    #[tokio::test]
    async fn cancel_matches_turn_id_and_keeps_slot_until_block_owner_finishes() {
        let started = Arc::new(Notify::new());
        let cancel_observed = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let driver: Arc<dyn TurnDriver> = Arc::new(CancelAwareBlockDriver {
            started: started.clone(),
            cancel_observed: cancel_observed.clone(),
            release: release.clone(),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = BridgeConnection::new().bind(gate, driver);

        connection
            .dispatch(ClientCommand::SendPrompt {
                text: "block".into(),
                prompt_mode: None,
                images: Vec::new(),
                turn_id: Some(41),
                visualization_context: None,
            })
            .await;
        started.notified().await;

        connection
            .dispatch(ClientCommand::Cancel { turn_id: Some(99) })
            .await;
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(20),
                cancel_observed.notified()
            )
            .await
            .is_err(),
            "stale turn id must not cancel the active owner"
        );

        connection
            .dispatch(ClientCommand::Cancel { turn_id: Some(41) })
            .await;
        cancel_observed.notified().await;
        assert!(connection.active_turn.is_active());
        assert!(connection.turn_running.load(Ordering::SeqCst));

        release.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while connection.active_turn.is_active()
                || connection.turn_running.load(Ordering::SeqCst)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("turn slot released after Block owner completed");
    }

    #[tokio::test]
    async fn permission_registered_after_cancel_is_denied_without_waiting_for_timeout() {
        let connection = BridgeConnection::new();
        let gate = Arc::new(AdapterPermissionGate::new(connection.permission_sink()));
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
        });
        let connection = connection.bind(gate.clone(), driver);
        let (generation, _) = connection.active_turn.begin(Some(73));
        assert!(connection.active_turn.cancel(Some(73)));

        let decision = tokio::time::timeout(
            std::time::Duration::from_millis(250),
            gate.check(
                "Bash",
                &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                    &serde_json::json!({ "command": "echo late" }),
                )
                .unwrap(),
            ),
        )
        .await
        .expect("a post-cancel permission must not wait for the normal prompt timeout");

        assert!(matches!(decision, PermissionDecision::Deny { .. }));
        assert_eq!(gate.pending_count().await, 0);
        connection.active_turn.finish(generation);
    }

    #[tokio::test]
    async fn permission_live_status_uses_cli_reason_and_ignores_stale_resolution() {
        use super::connection_regression_test::{captured_sink, next_frame};
        let _serial = crate::driver::LOOP_KA_TEST_SERIAL
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let temp = tempfile::tempdir().expect("live-session tempdir");
        let dir =
            lingxi_core::host::live_sessions::LiveSessionDir::at(temp.path().join("sessions"));
        let session_id = "11111111-2222-4333-8444-555555555555";
        let pid = std::process::id();
        dir.upsert_identity(pid, session_id, Some("bridge"), None, None, None)
            .unwrap();
        lingxi_core::host::live_sessions::set_process_dir(dir.clone());
        lingxi_core::host::live_sessions::set_process_session_id(session_id);

        let connection = BridgeConnection::new();
        let gate = Arc::new(AdapterPermissionGate::new(connection.permission_sink()));
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
        });
        let connection = connection.bind(gate.clone(), driver);
        let (endpoint, mut socket, sink) = captured_sink().await;
        assert!(connection.claim_outbound(&sink).await);
        connection.handshaken.store(true, Ordering::SeqCst);
        let (generation, _) = connection.active_turn.begin(Some(7));

        let check = tokio::spawn({
            let gate = gate.clone();
            async move {
                gate.check(
                    "Bash",
                    &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                        &serde_json::json!({"command": "echo hi"}),
                    )
                    .unwrap(),
                )
                .await
            }
        });
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while gate.pending_count().await == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("permission request is parked");
        assert!(matches!(
            next_frame(&mut socket).await,
            bridge::wire::Frame::PermissionRequest(_)
        ));

        let waiting = dir
            .list_live()
            .unwrap()
            .into_iter()
            .find(|record| record.sid() == session_id)
            .expect("live record");
        assert_eq!(waiting.status.as_deref(), Some("waiting"));
        assert_eq!(
            waiting.waiting_for.as_deref(),
            Some(lingxi_core::host::live_sessions::PERMISSION_PROMPT_WAITING_FOR)
        );

        connection
            .resolve_permission(1, PermissionResponseDto::AllowOnce)
            .await;
        let busy = dir
            .list_live()
            .unwrap()
            .into_iter()
            .find(|record| record.sid() == session_id)
            .expect("live record after resolve");
        assert_eq!(busy.status.as_deref(), Some("busy"));
        assert_eq!(busy.waiting_for, None);
        assert!(matches!(check.await.unwrap(), PermissionDecision::Allow));

        // A duplicate/stale approval must not turn an already-idle session
        // back to busy.
        dir.set_status(pid, "idle", None).unwrap();
        connection
            .resolve_permission(1, PermissionResponseDto::Deny)
            .await;
        let idle = dir
            .list_live()
            .unwrap()
            .into_iter()
            .find(|record| record.sid() == session_id)
            .expect("live record after stale resolve");
        assert_eq!(idle.status.as_deref(), Some("idle"));
        assert_eq!(idle.waiting_for, None);
        connection.active_turn.finish(generation);
        endpoint.shutdown().await;
    }

    /// A driver whose FIRST turn parks on a barrier until the test releases it,
    /// recording every prompt (in order) it is driven with. Lets a test prove a
    /// second `SendPrompt` arriving mid-turn does NOT spawn a concurrent turn but
    /// is enqueued and run as a follow-up once the first turn ends.
    struct GatedDriver {
        prompts: Arc<Mutex<Vec<Utf16JsonProjection>>>,
        sources: Arc<
            Mutex<Vec<Option<orchestrator::native_user_message_source::NativeUserMessageSource>>>,
        >,
        active_turn: ActiveTurnControl,
        turn_ids: Arc<Mutex<Vec<Option<u64>>>>,
        /// Released by the test to let the FIRST turn complete.
        release: Arc<Notify>,
        /// Notifies the test each time a turn STARTS.
        started: Arc<Notify>,
        /// Notifies the test each time a turn COMPLETES.
        completed: Arc<Notify>,
        started_count: Arc<AtomicUsize>,
        completed_count: Arc<AtomicUsize>,
        first_seen: AtomicBool,
    }

    #[async_trait]
    impl TurnDriver for GatedDriver {
        async fn run_turn(&self, prompt: Utf16JsonProjection) {
            self.turn_ids.lock().await.push(self.active_turn.turn_id());
            self.prompts.lock().await.push(prompt);
            self.sources
                .lock()
                .await
                .push(orchestrator::native_user_message_source::current());
            self.started_count.fetch_add(1, Ordering::SeqCst);
            self.started.notify_one();
            // Only the FIRST turn parks; follow-up turns run straight through.
            if self
                .first_seen
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                self.release.notified().await;
            }
            self.completed_count.fetch_add(1, Ordering::SeqCst);
            self.completed.notify_one();
        }
    }

    /// Two `SendPrompt`s while a turn is in flight: the second must be ENQUEUED
    /// (not spawned concurrently) and run as a follow-up turn after the first
    /// ends — the parity twin of print.ts run()'s `running` guard + drain loop.
    #[tokio::test]
    async fn second_prompt_is_queued_and_drained_after_first_turn() {
        let prompts = Arc::new(Mutex::new(Vec::new()));
        let sources = Arc::new(Mutex::new(Vec::new()));
        let release = Arc::new(Notify::new());
        let started = Arc::new(Notify::new());
        let completed = Arc::new(Notify::new());
        let started_count = Arc::new(AtomicUsize::new(0));
        let completed_count = Arc::new(AtomicUsize::new(0));
        let turn_ids = Arc::new(Mutex::new(Vec::new()));
        let unbound_connection = BridgeConnection::new();
        let active_turn = unbound_connection.active_turn.clone();
        let driver: Arc<dyn TurnDriver> = Arc::new(GatedDriver {
            prompts: prompts.clone(),
            sources: sources.clone(),
            active_turn,
            turn_ids: turn_ids.clone(),
            release: release.clone(),
            started: started.clone(),
            completed: completed.clone(),
            started_count: started_count.clone(),
            completed_count: completed_count.clone(),
            first_seen: AtomicBool::new(false),
        });
        let gate = Arc::new(AdapterPermissionGate::new(Arc::new(NoopPermissionSink)));
        let connection = Arc::new(unbound_connection.bind(gate, driver));

        async fn wait_for_turn_signal(
            stage: &str,
            signal: &Notify,
            signal_count: &AtomicUsize,
            expected_signal_count: usize,
            connection: &BridgeConnection,
            prompts: &Mutex<Vec<Utf16JsonProjection>>,
            counts: (&AtomicUsize, &AtomicUsize),
        ) {
            let (started_count, completed_count) = counts;
            // Notify stores at most one permit. A fast follow-up can complete
            // before the test consumes the first completion signal, so wait on
            // the monotonic count predicate as well as the wakeup.
            let reached = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                loop {
                    if signal_count.load(Ordering::SeqCst) >= expected_signal_count {
                        return;
                    }
                    signal.notified().await;
                }
            })
            .await
            .is_ok();
            if reached {
                return;
            }
            let prompts = prompts
                .lock()
                .await
                .iter()
                .map(|prompt| prompt.string_at("").unwrap_or_default().to_owned())
                .collect::<Vec<_>>();
            panic!(
                "timed out waiting for {stage} (signal count {}/{}): turn_running={}, active_turn_id={:?}, queue_len={}, prompts={prompts:?}, starts={}, completions={}",
                signal_count.load(Ordering::SeqCst),
                expected_signal_count,
                connection.turn_running.load(Ordering::SeqCst),
                connection.active_turn.turn_id(),
                connection.queue.len().await,
                started_count.load(Ordering::SeqCst),
                completed_count.load(Ordering::SeqCst),
            );
        }

        // First prompt — wins the run loop and parks on the barrier.
        connection
            .dispatch(ClientCommand::SendPrompt {
                text: "first".into(),
                prompt_mode: None,
                images: Vec::new(),
                turn_id: Some(41),
                visualization_context: None,
            })
            .await;
        wait_for_turn_signal(
            "first turn start",
            &started,
            &started_count,
            1,
            &connection,
            &prompts,
            (&started_count, &completed_count),
        )
        .await;
        assert_eq!(connection.active_turn.turn_id(), Some(41));

        // While the first turn is parked, the loop owns `turn_running`; a second
        // prompt must be ENQUEUED, not spawned. Nothing new starts.
        assert!(connection.turn_running.load(Ordering::SeqCst));
        connection
            .dispatch(ClientCommand::SendPrompt {
                text: "second".into(),
                prompt_mode: None,
                images: Vec::new(),
                turn_id: Some(42),
                visualization_context: None,
            })
            .await;
        assert_eq!(
            connection.queue.len().await,
            1,
            "the mid-turn prompt must be queued, not concurrently spawned"
        );
        // Still only ONE turn has started.
        assert_eq!(prompts.lock().await.len(), 1);
        assert_eq!(connection.active_turn.turn_id(), Some(41));

        // Release the first turn; the loop then drains the queued prompt as a
        // follow-up turn and finally clears `turn_running`.
        release.notify_one();
        wait_for_turn_signal(
            "first turn completion",
            &completed,
            &completed_count,
            1,
            &connection,
            &prompts,
            (&started_count, &completed_count),
        )
        .await;
        wait_for_turn_signal(
            "queued follow-up turn start",
            &started,
            &started_count,
            2,
            &connection,
            &prompts,
            (&started_count, &completed_count),
        )
        .await;
        wait_for_turn_signal(
            "queued follow-up turn completion",
            &completed,
            &completed_count,
            2,
            &connection,
            &prompts,
            (&started_count, &completed_count),
        )
        .await;

        // Drain settles: queue empty, flag cleared, both prompts ran in order.
        // (Yield until the spawned loop finishes its post-drain bookkeeping.)
        let drained = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while connection.turn_running.load(Ordering::SeqCst)
                || !connection.queue.is_empty().await
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .is_ok();
        if !drained {
            let queue_len = connection.queue.len().await;
            panic!(
                "timed out draining queued prompt: turn_running={}, active_turn_id={:?}, queue_len={}, starts={}, completions={}",
                connection.turn_running.load(Ordering::SeqCst),
                connection.active_turn.turn_id(),
                queue_len,
                started_count.load(Ordering::SeqCst),
                completed_count.load(Ordering::SeqCst),
            );
        }
        assert!(!connection.turn_running.load(Ordering::SeqCst));
        assert!(connection.queue.is_empty().await);
        assert_eq!(
            prompts
                .lock()
                .await
                .iter()
                .map(|prompt| prompt.string_at("").unwrap_or_default())
                .collect::<Vec<_>>(),
            vec!["first", "second"]
        );
        assert_eq!(
            turn_ids.lock().await.as_slice(),
            &[Some(41), Some(42)],
            "each prompt must run under its own active turn id"
        );
        let sources = sources.lock().await;
        assert_eq!(sources.len(), 2);
        for source in sources.iter() {
            let source = source
                .as_ref()
                .expect("direct and busy-queued SendPrompt each stamp Native human origin");
            assert_eq!(
                source
                    .message_origin
                    .as_ref()
                    .and_then(|origin| origin.string_at("/kind")),
                Some("human")
            );
            assert!(source.prompt_source.is_none());
        }
    }

    // ── Keepalive: drain tags the in-flight loop tick on SOURCE, not text shape ──

    fn drain_test_command(text: &str, source: super::QueueSource) -> super::QueuedCommand {
        super::QueuedCommand {
            scheduled_task_id: None,
            scheduled_fire_id: None,
            uuid: if source == super::QueueSource::Cron {
                format!("loop-wakeup-{text}")
            } else {
                format!("drain-ka-{text}")
            },
            content: super::QueuedCommandContent::UserInput { text: text.into() },
            priority: super::QueuePriority::Next,
            queued_at: std::time::SystemTime::now(),
            source,
            agent_id: None,
            skip_slash_commands: false,
            is_meta: false,
        }
    }

    #[tokio::test]
    async fn session_transition_cancels_dynamic_work_and_preserves_other_queue_entries() {
        struct StopRecorder(Arc<std::sync::atomic::AtomicUsize>);
        #[async_trait]
        impl TurnDriver for StopRecorder {
            async fn run_turn(&self, _: Utf16JsonProjection) {}
            async fn stop_dynamic_loop(&self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        let stops = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut connection = BridgeConnection::new();
        connection.driver = Some(Arc::new(StopRecorder(stops.clone())));
        let mut wakeup = drain_test_command("old loop", super::QueueSource::Cron);
        wakeup.uuid = "loop-wakeup-old-session".into();
        connection.queue.enqueue(wakeup).await;
        connection
            .queue
            .enqueue(drain_test_command(
                "keep user input",
                super::QueueSource::PromptInput,
            ))
            .await;
        connection.loop_runtime.begin_tick("old loop".into());
        connection.stop_loop_for_session_transition().await;
        assert_eq!(stops.load(Ordering::SeqCst), 1);
        assert_eq!(connection.loop_runtime.in_flight_prompt(), None);
        assert_eq!(connection.queue.len().await, 1);
        assert_eq!(
            connection.queue.dequeue().await.unwrap().text(),
            Some("keep user input")
        );
    }

    #[test]
    fn loop_runtime_is_isolated_between_connections() {
        let first = super::BridgeConnection::new();
        let second = super::BridgeConnection::new();
        first
            .loop_runtime
            .begin_tick("first connection tick".into());

        // A normal prompt on another connection clears only its own state.
        second.loop_runtime.take_in_flight_prompt();
        assert_eq!(
            first
                .loop_runtime
                .in_flight_prompt()
                .as_ref()
                .and_then(|text| text.string_at("")),
            Some("first connection tick")
        );
        assert_eq!(second.loop_runtime.in_flight_prompt(), None);
    }

    /// REGRESSION (verify-wf HIGH): a dynamic loop tick whose sentinel resolved to
    /// NON-slash instruction text takes the BATCHED drain branch. The drain must
    /// still tag it as the in-flight loop tick (binary `if(d.kind==="loop")
    /// I7e(d.prompt)`) so the driver's turn-end edge can arm the keepalive. The
    /// `RecordingDriver` does not consume the in-flight tag, so it remains set after
    /// the drain — proving the tag was written on the batched path.
    #[tokio::test]
    async fn drain_tags_non_slash_cron_tick_in_flight() {
        let _g = crate::driver::LOOP_KA_TEST_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        tool_cron::reset_loop_runtime_state();
        let queue = Arc::new(super::MessageQueueManager::new());
        queue
            .enqueue(drain_test_command(
                "# Autonomous loop tick",
                super::QueueSource::Cron,
            ))
            .await;
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
        });
        let loop_runtime = Arc::new(tool_cron::LoopRuntime::default());
        super::drain_main_thread(
            &driver,
            &queue,
            &loop_runtime,
            &super::ActiveTurnControl::default(),
            &super::TurnInteractions::default(),
            &Arc::new(Mutex::new(std::collections::HashMap::new())),
            &Arc::new(Mutex::new(())),
            None,
        )
        .await;
        assert_eq!(
            loop_runtime
                .in_flight_prompt()
                .as_ref()
                .and_then(|text| text.string_at("")),
            Some("# Autonomous loop tick"),
            "the batched drain branch must tag a Cron tick as in-flight"
        );
        tool_cron::reset_loop_runtime_state();
    }

    #[tokio::test]
    async fn mixed_queue_batch_retains_insertion_order_and_each_origin() {
        struct BatchRecorder(
            Arc<Mutex<Vec<Vec<(String, bool, Option<orchestrator::PromptIngressKind>, bool)>>>>,
        );
        #[async_trait]
        impl TurnDriver for BatchRecorder {
            async fn run_turn(&self, _: Utf16JsonProjection) {
                panic!("expected a batch");
            }
            async fn run_queued_batch(
                &self,
                inputs: Vec<orchestrator::QueuedPromptInput>,
                _: CancellationToken,
            ) {
                self.0.lock().await.push(
                    inputs
                        .into_iter()
                        .map(|input| {
                            (
                                input.text.string_at("").unwrap_or_default().to_owned(),
                                input.is_meta,
                                input.prompt_ingress_kind,
                                input.skip_model_query,
                            )
                        })
                        .collect(),
                );
            }
        }
        let queue = Arc::new(super::MessageQueueManager::new());
        let mut scheduled = drain_test_command("scheduled first", super::QueueSource::Cron);
        scheduled.priority = super::QueuePriority::Later;
        scheduled.is_meta = true;
        scheduled.skip_slash_commands = true;
        queue.enqueue(scheduled).await;
        let mut human = drain_test_command("human second", super::QueueSource::PromptInput);
        human.priority = super::QueuePriority::Now;
        queue.enqueue(human).await;
        let captured = Arc::new(Mutex::new(Vec::new()));
        let driver: Arc<dyn TurnDriver> = Arc::new(BatchRecorder(captured.clone()));
        let runtime = Arc::new(tool_cron::LoopRuntime::default());
        super::drain_main_thread(
            &driver,
            &queue,
            &runtime,
            &super::ActiveTurnControl::default(),
            &super::TurnInteractions::default(),
            &Arc::new(Mutex::new(std::collections::HashMap::new())),
            &Arc::new(Mutex::new(())),
            None,
        )
        .await;
        assert_eq!(
            *captured.lock().await,
            vec![vec![
                ("scheduled first".into(), true, None, false),
                (
                    "human second".into(),
                    false,
                    Some(orchestrator::PromptIngressKind::RegularUser),
                    false,
                ),
            ]]
        );
    }

    #[tokio::test]
    async fn fixed_cron_resolves_in_main_turn_without_dynamic_keepalive() {
        let _serial = crate::driver::LOOP_KA_TEST_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        tool_cron::reset_loop_runtime_state();
        let queue = Arc::new(super::MessageQueueManager::new());
        let mut command =
            drain_test_command("/scheduled raw instruction", super::QueueSource::Cron);
        command.uuid = "cron-fire-01234567".into();
        command.priority = super::QueuePriority::Later;
        command.skip_slash_commands = true;
        command.is_meta = true;
        queue.enqueue(command).await;
        let captured = Arc::new(Mutex::new(None));
        let batch_driver = Arc::new(BatchRecordingDriver {
            captured: captured.clone(),
            notify: Arc::new(Notify::new()),
        });
        let driver: Arc<dyn TurnDriver> = batch_driver;
        let runtime = Arc::new(tool_cron::LoopRuntime::default());
        super::drain_main_thread(
            &driver,
            &queue,
            &runtime,
            &super::ActiveTurnControl::default(),
            &super::TurnInteractions::default(),
            &Arc::new(Mutex::new(std::collections::HashMap::new())),
            &Arc::new(Mutex::new(())),
            None,
        )
        .await;
        assert_eq!(runtime.in_flight_prompt(), None);
        let captured = captured.lock().await;
        let inputs = captured
            .as_ref()
            .expect("scheduled input must reach the real queue batch consumer");
        assert_eq!(inputs.len(), 1);
        assert_eq!(inputs[0].text, "/scheduled raw instruction".into());
        assert!(inputs[0].is_meta);
        assert!(!inputs[0].turn_companion);
        assert!(inputs[0].trailing_history_rows.is_empty());
        assert_eq!(
            inputs[0].mod_origin,
            Some(serde_json::json!({"kind":"scheduled-trigger"}))
        );
        assert_eq!(inputs[0].queue_priority.as_deref(), Some("later"));
        assert!(inputs[0].scheduled_task_id.is_none());
        assert!(inputs[0].scheduled_fire_id.is_none());
        tool_cron::reset_loop_runtime_state();
    }

    #[tokio::test]
    async fn drain_resolves_loop_sentinel_but_keeps_original_keepalive_identity() {
        let _serial = crate::driver::LOOP_KA_TEST_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        tool_cron::reset_loop_runtime_state();
        let queue = Arc::new(super::MessageQueueManager::new());
        queue
            .enqueue(drain_test_command(
                "<<autonomous-loop-dynamic>>",
                super::QueueSource::Cron,
            ))
            .await;
        let captured = Arc::new(Mutex::new(None));
        let batch_driver = Arc::new(BatchRecordingDriver {
            captured: captured.clone(),
            notify: Arc::new(Notify::new()),
        });
        let driver: Arc<dyn TurnDriver> = batch_driver;
        let runtime = Arc::new(tool_cron::LoopRuntime::default());
        super::drain_main_thread(
            &driver,
            &queue,
            &runtime,
            &super::ActiveTurnControl::default(),
            &super::TurnInteractions::default(),
            &Arc::new(Mutex::new(std::collections::HashMap::new())),
            &Arc::new(Mutex::new(())),
            None,
        )
        .await;
        assert_eq!(
            runtime
                .in_flight_prompt()
                .as_ref()
                .and_then(|text| text.string_at("")),
            Some("<<autonomous-loop-dynamic>>")
        );
        let result = captured.lock().await;
        let inputs = result
            .as_ref()
            .expect("resolved loop tick must reach the source-preserving batch consumer");
        assert_eq!(inputs.len(), 1);
        let text = inputs[0].text.string_at("").unwrap();
        assert_ne!(text, "<<autonomous-loop-dynamic>>");
        assert!(text.contains("ScheduleWakeup"));
        assert!(inputs[0].is_meta);
        assert!(!inputs[0].turn_companion);
        assert!(inputs[0].trailing_history_rows.is_empty());
        assert_eq!(
            inputs[0].mod_origin,
            Some(serde_json::json!({"kind":"scheduled-trigger"}))
        );
        assert!(inputs[0].queue_priority.is_none());
        tool_cron::reset_loop_runtime_state();
    }

    /// A normal user prompt (non-Cron) through the same batched drain branch must
    /// NOT leave an in-flight loop-tick tag.
    #[tokio::test]
    async fn drain_does_not_tag_user_prompt_in_flight() {
        let _g = crate::driver::LOOP_KA_TEST_SERIAL
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        tool_cron::reset_loop_runtime_state();
        let queue = Arc::new(super::MessageQueueManager::new());
        queue
            .enqueue(drain_test_command(
                "just a user prompt",
                super::QueueSource::PromptInput,
            ))
            .await;
        let driver: Arc<dyn TurnDriver> = Arc::new(RecordingDriver {
            captured: Arc::new(Mutex::new(None)),
            notify: Arc::new(Notify::new()),
        });
        let loop_runtime = Arc::new(tool_cron::LoopRuntime::default());
        super::drain_main_thread(
            &driver,
            &queue,
            &loop_runtime,
            &super::ActiveTurnControl::default(),
            &super::TurnInteractions::default(),
            &Arc::new(Mutex::new(std::collections::HashMap::new())),
            &Arc::new(Mutex::new(())),
            None,
        )
        .await;
        assert_eq!(
            loop_runtime.in_flight_prompt(),
            None,
            "a user prompt must not be tagged as a loop tick"
        );
    }
}

#[cfg(test)]
mod realtime_audio_connection_tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    #[derive(Default)]
    struct Router {
        inputs: AtomicUsize,
        stops: AtomicUsize,
    }
    #[async_trait]
    impl CommandRouter for Router {
        fn realtime_audio_supported(&self) -> bool {
            true
        }
        async fn stop_realtime_audio(&self) {
            self.stops.fetch_add(1, Ordering::SeqCst);
        }
        async fn route(&self, command: ClientCommand, sink: Arc<dyn ClientEventSink>) {
            if matches!(command, ClientCommand::RealtimeAudioInput { .. }) {
                self.inputs.fetch_add(1, Ordering::SeqCst);
                sink.emit(ClientEvent::RealtimeAudioEvent {
                    session_id: "session".into(),
                    event_json:
                        r#"{"type":"turn_completed","sessionId":"session","operationId":"owner"}"#
                            .into(),
                })
                .await;
            }
        }
    }
    fn input_frame() -> Frame {
        Frame::Request(bridge::BridgeRequest {
            trace_context: None,
            id: 2,
            method: "command".into(),
            params: serialize_source(&ClientCommand::RealtimeAudioInput {
                input_json: r#"{"type":"commit","operationId":"owner"}"#.into(),
            })
            .unwrap(),
        })
    }
    #[tokio::test]
    async fn realtime_controls_bypass_busy_turn_handoff_and_session_teardown_stops_owner() {
        let router = Arc::new(Router::default());
        let connection = BridgeConnection::new().bind_router(router.clone());
        connection.handshaken.store(true, Ordering::SeqCst);
        connection.turn_running.store(true, Ordering::SeqCst);
        let _handoff = connection.turn_handoff.lock().await;
        assert!(FramePump::is_priority_frame(&connection, &input_frame()));
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            connection.dispatch(ClientCommand::RealtimeAudioInput {
                input_json: r#"{"type":"commit","operationId":"owner"}"#.into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(router.inputs.load(Ordering::SeqCst), 1);
        drop(_handoff);
        connection.turn_running.store(false, Ordering::SeqCst);
        connection.dispatch(ClientCommand::ClearSession).await;
        assert_eq!(router.stops.load(Ordering::SeqCst), 1);
        connection.close_connection(None).await;
        assert_eq!(router.stops.load(Ordering::SeqCst), 2);
    }
    struct NoTurn;
    #[async_trait]
    impl TurnDriver for NoTurn {
        async fn run_turn(&self, _: Utf16JsonProjection) {}
    }
    #[tokio::test]
    async fn native_execution_uses_current_permission_broker_and_cancellation_is_fail_closed() {
        use lingxi_core::host::permission_gate::PermissionDecision;
        use lingxi_core::host::PermissionGate;
        let (endpoint, mut socket, sink) = super::connection_regression_test::captured_sink().await;
        let connection = BridgeConnection::new();
        let gate = Arc::new(AdapterPermissionGate::new(connection.permission_sink()));
        let computer = Arc::new(ComputerAccessBroker::new(connection.computer_access_sink()));
        let question = Arc::new(AskUserQuestionBroker::new(connection.unscoped_event_sink()));
        let ownership = connection.realtime_execution_owners(gate.clone(), computer, question);
        let connection = connection.bind(gate.clone(), Arc::new(NoTurn));
        assert!(connection.claim_outbound(&sink).await);
        connection.handshaken.store(true, Ordering::SeqCst);
        let lease = ownership.begin("native-session").unwrap();
        assert!(!connection.turn_running.load(Ordering::SeqCst));
        let pending_gate = gate.clone();
        let pending = tokio::spawn(async move {
            pending_gate
                .check(
                    "Bash",
                    &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                        &serde_json::json!({"command":"echo permitted"}),
                    )
                    .unwrap(),
                )
                .await
        });
        let Frame::PermissionRequest(request) =
            super::connection_regression_test::next_frame(&mut socket).await
        else {
            panic!("native permission must reach the real client broker")
        };
        assert_eq!(
            request
                .owner
                .as_ref()
                .and_then(|owner| owner.session_id.as_deref()),
            Some("native-session")
        );
        connection
            .resolve_permission(request.request_id, PermissionResponseDto::AllowOnce)
            .await;
        assert!(matches!(pending.await.unwrap(), PermissionDecision::Allow));
        let pending_gate = gate.clone();
        let pending = tokio::spawn(async move {
            pending_gate
                .check(
                    "Bash",
                    &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                        &serde_json::json!({"command":"echo pending"}),
                    )
                    .unwrap(),
                )
                .await
        });
        let Frame::PermissionRequest(request) =
            super::connection_regression_test::next_frame(&mut socket).await
        else {
            panic!("second native permission")
        };
        lease.cancel_permissions().await;
        assert!(matches!(
            pending.await.unwrap(),
            PermissionDecision::Deny { .. }
        ));
        assert!(
            !gate
                .resolve(request.request_id, PermissionResponseDto::AllowOnce, "Bash")
                .await
        );
        assert!(connection.active_turn.accepts_interactions());
        lease.retire().await;
        assert!(!connection.active_turn.accepts_interactions());
        connection.close_connection(None).await;
        endpoint.shutdown().await;
    }
    #[test]
    fn replacement_execution_cancels_native_owner_before_claiming_gate() {
        let active = ActiveTurnControl::default();
        let (old_generation, old_cancel) = active.begin(None);
        let (new_generation, _) = active.begin(Some(2));
        assert!(old_cancel.is_cancelled());
        active.finish(old_generation);
        assert!(active.owns_generation(new_generation));
    }
    #[tokio::test]
    async fn aborted_startup_keeps_native_owner_until_protected_runner_settles() {
        let connection = BridgeConnection::new();
        let gate = Arc::new(AdapterPermissionGate::new(connection.permission_sink()));
        let computer = Arc::new(ComputerAccessBroker::new(connection.computer_access_sink()));
        let question = Arc::new(AskUserQuestionBroker::new(connection.unscoped_event_sink()));
        let ownership = connection.realtime_execution_owners(gate.clone(), computer, question);
        let connection = connection.bind(gate, Arc::new(NoTurn));
        let lease = ownership.begin("native-session").unwrap();
        let runner_guard = lease.reserve_runner();
        let (release, pending) = tokio::sync::oneshot::channel();
        let protected = tokio::spawn(async move {
            let _runner_guard = runner_guard;
            pending.await.unwrap();
        });
        let retire_lease = lease.clone();
        let retiring = tokio::spawn(async move { retire_lease.retire().await });
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while !lease.cancellation_token().is_cancelled() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!retiring.is_finished());
        assert!(connection.active_turn.owns_generation(lease.generation));
        assert!(!connection.active_turn.accepts_interactions());
        assert!(ownership.begin("replacement-session").is_err());
        release.send(()).unwrap();
        protected.await.unwrap();
        retiring.await.unwrap();
        assert!(!connection.active_turn.accepts_interactions());
        let replacement = ownership.begin("replacement-session").unwrap();
        replacement.retire().await;
        connection.close_connection(None).await;
    }
    #[tokio::test]
    async fn handshake_advertises_installed_driver_and_unscoped_events_survive_no_chat_turn() {
        let (endpoint, mut socket, sink) = super::connection_regression_test::captured_sink().await;
        let router = Arc::new(Router::default());
        let connection = BridgeConnection::new().bind_router(router);
        assert!(connection.claim_outbound(&sink).await);
        connection
            .handle_hello(
                1,
                ClientHello {
                    protocol_version: BRIDGE_PROTOCOL_VERSION.into(),
                    client_name: "realtime-test".into(),
                    capabilities: Capabilities::default(),
                },
            )
            .await;
        let Frame::Response(response) =
            super::connection_regression_test::next_frame(&mut socket).await
        else {
            panic!("hello response")
        };
        assert_eq!(
            response
                .result
                .unwrap()
                .at_pointer("/capabilities/realtime_audio")
                .and_then(|value| value.as_bool()),
            Some(true)
        );
        connection
            .dispatch(ClientCommand::RealtimeAudioInput {
                input_json: r#"{"type":"commit","operationId":"owner"}"#.into(),
            })
            .await;
        assert!(matches!(
            super::connection_regression_test::next_frame(&mut socket).await,
            Frame::Event(ClientEvent::RealtimeAudioEvent { .. })
        ));
        connection.close_connection(None).await;
        endpoint.shutdown().await;
        assert!(!Capabilities::default().realtime_audio);
    }
}

#[cfg(test)]
mod workspace_control_tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[derive(Default)]
    struct Router(AtomicUsize);
    #[async_trait]
    impl CommandRouter for Router {
        async fn route(&self, _: ClientCommand, _: Arc<dyn ClientEventSink>) {}
        async fn set_working_directory(
            &self,
            _: Utf16JsonProjection,
            _: Arc<dyn ClientEventSink>,
        ) -> Result<Utf16JsonProjection, String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(Utf16JsonProjection::parse(
                r#"{"status":"ok","cwd":"/target","changed":true,"transcript_relocated":true}"#,
            )
            .unwrap())
        }
        async fn add_working_directory(
            &self,
            _: Utf16JsonProjection,
            sink: Arc<dyn ClientEventSink>,
        ) -> Result<Utf16JsonProjection, String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            sink.emit(ClientEvent::SlashCommandResult {
                turn_id: None,
                display: "native added-directory result".into(),
                is_error: false,
            })
            .await;
            Ok(Utf16JsonProjection::parse(
                r#"{"cwd":"/target","additional_directories":["/added"]}"#,
            )
            .unwrap())
        }
        async fn restore_workspace_controls(
            &self,
            _: Utf16JsonProjection,
            sink: Arc<dyn ClientEventSink>,
        ) -> Result<Utf16JsonProjection, String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            sink.emit(ClientEvent::SlashCommandResult {
                turn_id: None,
                display: "restored controls".into(),
                is_error: false,
            })
            .await;
            Ok(Utf16JsonProjection::parse(r#"{"status":"ok"}"#).unwrap())
        }
        async fn resume_selected_session(
            &self,
            _: Utf16JsonProjection,
            sink: Arc<dyn ClientEventSink>,
        ) -> Result<Utf16JsonProjection, String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            sink.emit(ClientEvent::SessionResumed {
                session_id: "11111111-2222-4333-8444-555555555555".into(),
                mode: client::protocol::listings::SessionModeDto::Code,
                messages: Vec::new(),
            })
            .await;
            Ok(Utf16JsonProjection::parse(r#"{"status":"ok"}"#).unwrap())
        }
    }

    fn request(id: u64, method: &str) -> Frame {
        Frame::Request(BridgeRequest {
            trace_context: None,
            id,
            method: method.into(),
            params: Utf16JsonProjection::parse(r#"{"path":"/target"}"#).unwrap(),
        })
    }

    fn metadata_request(id: u64, receipt: &str) -> Frame {
        Frame::Request(BridgeRequest {
            trace_context: None,
            id,
            method: "session_metadata".into(),
            params: serialize_source(&serde_json::json!({"action":"verify","receipt":receipt}))
                .unwrap(),
        })
    }

    fn metadata_capture_request(id: u64) -> Frame {
        metadata_capture_request_for(id, uuid::Uuid::new_v4())
    }

    fn metadata_capture_request_for(id: u64, receipt: uuid::Uuid) -> Frame {
        Frame::Request(BridgeRequest {
            trace_context: None,
            id,
            method: "session_metadata".into(),
            params: serialize_source(&serde_json::json!({
                "action":"capture", "receipt":receipt,
                "sessionId":"11111111-2222-4333-8444-555555555555",
                "transcriptPath":"/tmp/11111111-2222-4333-8444-555555555555.jsonl",
                "sessionMode":"code"
            }))
            .unwrap(),
        })
    }

    fn metadata_release_request(id: u64, receipt: &str) -> Frame {
        Frame::Request(BridgeRequest {
            trace_context: None,
            id,
            method: "session_metadata".into(),
            params: serialize_source(&serde_json::json!({"action":"release","receipt":receipt}))
                .unwrap(),
        })
    }

    #[derive(Default)]
    struct MetadataRouter {
        calls: AtomicUsize,
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }

    #[test]
    fn session_metadata_receipts_are_bounded_and_expire() {
        let now = std::time::Instant::now();
        let mut receipts = SessionMetadataReceipts::default();
        let first = receipts.insert("x".into(), now).unwrap();
        for _ in 1..SessionMetadataReceipts::LIMIT {
            receipts.insert("x".into(), now).unwrap();
        }
        assert!(receipts.insert("overflow".into(), now).is_err());
        assert_eq!(receipts.get(first, now), Some("x"));
        let expired = now + SessionMetadataReceipts::MAX_AGE;
        assert!(receipts.get(first, expired).is_none());
        assert!(receipts.insert("new".into(), expired).is_ok());

        let mut bytes = SessionMetadataReceipts::default();
        let chunk = "x".repeat(64 * 1024);
        for _ in 0..16 {
            bytes.insert(chunk.clone(), now).unwrap();
        }
        assert!(bytes.insert("x".into(), now).is_err());
    }

    #[test]
    fn released_metadata_receipts_free_capacity_without_disturbing_other_owners() {
        let now = std::time::Instant::now();
        let mut receipts = SessionMetadataReceipts::default();
        let retained = receipts.insert("retained".into(), now).unwrap();
        for _ in 0..(SessionMetadataReceipts::LIMIT + 1) {
            let token = receipts.insert("transient".into(), now).unwrap();
            receipts.release(token, now);
            receipts.release(token, now);
            assert!(receipts.get(token, now).is_none());
        }
        assert_eq!(receipts.get(retained, now), Some("retained"));
        assert_eq!(receipts.receipts.len(), 1);
    }

    #[test]
    fn cancelled_capture_cannot_fill_a_reused_reservation() {
        let now = std::time::Instant::now();
        let mut receipts = SessionMetadataReceipts::default();
        let token = uuid::Uuid::new_v4();
        let old = receipts.reserve(token, now).unwrap();
        assert!(receipts.reserve(token, now).is_err());
        receipts.release(token, now);
        let current = receipts.reserve(token, now).unwrap();
        assert!(receipts
            .finish_capture(token, old, "old".into(), now)
            .is_err());
        receipts
            .finish_capture(token, current, "current".into(), now)
            .unwrap();
        assert_eq!(receipts.get(token, now), Some("current"));
    }

    #[tokio::test]
    async fn metadata_shutdown_closes_admission_and_waits_for_accepted_work() {
        let work = Arc::new(MetadataWork::default());
        let accepted = work.begin().unwrap();
        work.close();
        assert!(work.begin().is_none());
        let mut draining = {
            let work = work.clone();
            tokio::spawn(async move { work.drain().await })
        };
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), &mut draining)
                .await
                .is_err()
        );
        drop(accepted);
        tokio::time::timeout(std::time::Duration::from_secs(1), draining)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn released_pending_captures_cannot_exceed_metadata_work_budget() {
        let work = Arc::new(MetadataWork::default());
        let mut active = (0..SessionMetadataReceipts::LIMIT)
            .map(|_| work.begin().unwrap())
            .collect::<Vec<_>>();
        assert!(work.begin().is_none());
        drop(active.pop());
        assert!(work.begin().is_some());
    }

    #[async_trait]
    impl CommandRouter for MetadataRouter {
        async fn route(&self, _: ClientCommand, _: Arc<dyn ClientEventSink>) {}

        async fn session_metadata(
            &self,
            request: Utf16JsonProjection,
        ) -> Result<Utf16JsonProjection, String> {
            let result = match request.string_at("/action") {
                Some("capture") => {
                    assert_eq!(
                        request.string_at("/transcriptPath"),
                        Some("/tmp/11111111-2222-4333-8444-555555555555.jsonl")
                    );
                    r#"{"receipt":"opaque-receipt"}"#
                }
                Some("verify") => {
                    assert_eq!(request.string_at("/receipt"), Some("opaque-receipt"));
                    r#"{"ok":true}"#
                }
                _ => panic!("unexpected metadata action"),
            };
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.entered.notify_one();
            self.release.notified().await;
            Ok(Utf16JsonProjection::parse(result).unwrap())
        }
    }

    #[tokio::test]
    async fn session_metadata_requires_hello_and_does_not_wait_for_the_turn_gate() {
        use super::connection_regression_test::{captured_sink, hello, next_frame};
        let (endpoint, mut socket, sink) = captured_sink().await;
        let router = Arc::new(MetadataRouter::default());
        let connection = BridgeConnection::new().bind_router(router.clone());
        let mutation = metadata_request(1, "not-a-receipt");
        assert!(!connection.is_priority_frame(&mutation));
        connection.on_frame(mutation, sink.clone()).await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected unauthenticated refusal")
        };
        assert!(response.error.is_some());
        assert_eq!(router.calls.load(Ordering::SeqCst), 0);

        connection
            .on_frame(
                Frame::Request(BridgeRequest {
                    trace_context: None,
                    id: 2,
                    method: "hello".into(),
                    params: serialize_source(&hello()).unwrap(),
                }),
                sink.clone(),
            )
            .await;
        assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));
        connection.turn_running.store(true, Ordering::SeqCst);
        let gate = connection.turn_handoff.lock().await;
        let mutation = metadata_capture_request(3);
        assert!(connection.is_priority_frame(&mutation));
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            connection.on_frame(mutation, sink.clone()),
        )
        .await
        .expect("a pending writer must not block the priority frame lane");
        tokio::time::timeout(std::time::Duration::from_secs(1), router.entered.notified())
            .await
            .expect("metadata request must reach the writer during a turn");
        assert_eq!(router.calls.load(Ordering::SeqCst), 1);
        router.release.notify_one();
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected metadata response")
        };
        assert_eq!(response.id, 3);
        let receipt = response
            .result
            .unwrap()
            .string_at("/receipt")
            .unwrap()
            .to_owned();
        assert!(uuid::Uuid::parse_str(&receipt).is_ok());
        assert_ne!(receipt, "opaque-receipt");
        connection
            .on_frame(metadata_request(4, &receipt), sink.clone())
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(1), router.entered.notified())
            .await
            .unwrap();
        router.release.notify_one();
        let Frame::Response(verified) = next_frame(&mut socket).await else {
            panic!("expected metadata verification response")
        };
        assert_eq!(verified.id, 4);
        assert_eq!(
            verified
                .result
                .unwrap()
                .at_pointer("/ok")
                .and_then(|v| v.as_bool()),
            Some(true)
        );
        drop(gate);
        connection.turn_running.store(false, Ordering::SeqCst);
        connection.close_connection(Some(&sink)).await;
        endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn session_metadata_release_fences_new_requests_but_preserves_admitted_work() {
        use super::connection_regression_test::{captured_sink, hello, next_frame};
        let (endpoint, mut socket, sink) = captured_sink().await;
        let router = Arc::new(MetadataRouter::default());
        let connection = BridgeConnection::new().bind_router(router.clone());
        connection
            .on_frame(
                Frame::Request(BridgeRequest {
                    trace_context: None,
                    id: 1,
                    method: "hello".into(),
                    params: serialize_source(&hello()).unwrap(),
                }),
                sink.clone(),
            )
            .await;
        assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));
        connection
            .on_frame(metadata_capture_request(2), sink.clone())
            .await;
        router.entered.notified().await;
        router.release.notify_one();
        let Frame::Response(capture) = next_frame(&mut socket).await else {
            panic!("expected capture response")
        };
        let receipt = capture
            .result
            .unwrap()
            .string_at("/receipt")
            .unwrap()
            .to_owned();

        // A mutation admitted before release keeps its captured authority even
        // while the release acknowledgement fences all subsequent requests.
        connection
            .on_frame(metadata_request(3, &receipt), sink.clone())
            .await;
        router.entered.notified().await;
        connection
            .on_frame(metadata_release_request(4, &receipt), sink.clone())
            .await;
        let Frame::Response(released) = next_frame(&mut socket).await else {
            panic!("expected release response")
        };
        assert_eq!(released.id, 4);
        assert_eq!(
            released
                .result
                .unwrap()
                .at_pointer("/ok")
                .and_then(|v| v.as_bool()),
            Some(true)
        );
        connection
            .on_frame(metadata_request(5, &receipt), sink.clone())
            .await;
        let Frame::Response(refused) = next_frame(&mut socket).await else {
            panic!("expected released receipt refusal")
        };
        assert_eq!(refused.id, 5);
        assert!(refused.error.is_some());
        connection
            .on_frame(metadata_release_request(6, &receipt), sink.clone())
            .await;
        let Frame::Response(duplicate) = next_frame(&mut socket).await else {
            panic!("expected idempotent release response")
        };
        assert_eq!(duplicate.id, 6);
        assert!(duplicate.error.is_none());
        connection
            .on_frame(metadata_release_request(7, "not-a-uuid"), sink.clone())
            .await;
        let Frame::Response(invalid) = next_frame(&mut socket).await else {
            panic!("expected invalid release refusal")
        };
        assert_eq!(invalid.id, 7);
        assert!(invalid.error.is_some());
        assert_eq!(router.calls.load(Ordering::SeqCst), 2);
        router.release.notify_one();
        let Frame::Response(completed) = next_frame(&mut socket).await else {
            panic!("expected admitted mutation response")
        };
        assert_eq!(completed.id, 3);
        assert!(completed.error.is_none());
        connection.close_connection(Some(&sink)).await;
        endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn session_metadata_release_cancels_pending_capture_without_late_leak() {
        use super::connection_regression_test::{captured_sink, hello, next_frame};
        let (endpoint, mut socket, sink) = captured_sink().await;
        let router = Arc::new(MetadataRouter::default());
        let connection = BridgeConnection::new().bind_router(router.clone());
        connection
            .on_frame(
                Frame::Request(BridgeRequest {
                    trace_context: None,
                    id: 1,
                    method: "hello".into(),
                    params: serialize_source(&hello()).unwrap(),
                }),
                sink.clone(),
            )
            .await;
        assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));
        let token = uuid::Uuid::new_v4();
        connection
            .on_frame(metadata_capture_request_for(2, token), sink.clone())
            .await;
        router.entered.notified().await;
        connection
            .on_frame(
                metadata_release_request(3, &token.to_string()),
                sink.clone(),
            )
            .await;
        let Frame::Response(released) = next_frame(&mut socket).await else {
            panic!("expected release")
        };
        assert_eq!(released.id, 3);
        assert!(released.error.is_none());
        router.release.notify_one();
        let Frame::Response(late) = next_frame(&mut socket).await else {
            panic!("expected late capture response")
        };
        assert_eq!(late.id, 2);
        assert!(late.error.is_some());
        let state = connection
            .metadata_receipts
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        assert!(!state.receipts.contains_key(&token));
        drop(state);
        connection.close_connection(Some(&sink)).await;
        endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn session_metadata_late_response_stays_with_the_original_connection() {
        use super::connection_regression_test::{captured_sink, hello, next_frame};
        use futures_util::StreamExt;
        let (first_endpoint, mut first_socket, first_sink) = captured_sink().await;
        let (second_endpoint, mut second_socket, second_sink) = captured_sink().await;
        let router = Arc::new(MetadataRouter::default());
        let connection = Arc::new(BridgeConnection::new().bind_router(router.clone()));
        let hello_frame = |id| {
            Frame::Request(BridgeRequest {
                trace_context: None,
                id,
                method: "hello".into(),
                params: serialize_source(&hello()).unwrap(),
            })
        };
        connection
            .on_frame(hello_frame(1), first_sink.clone())
            .await;
        assert!(matches!(
            next_frame(&mut first_socket).await,
            Frame::Response(_)
        ));
        connection
            .on_frame(metadata_capture_request(2), first_sink.clone())
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(1), router.entered.notified())
            .await
            .unwrap();
        router.release.notify_one();
        let Frame::Response(captured) = next_frame(&mut first_socket).await else {
            panic!("expected captured metadata receipt")
        };
        let receipt = captured
            .result
            .unwrap()
            .string_at("/receipt")
            .unwrap()
            .to_owned();
        connection
            .on_frame(metadata_capture_request(3), first_sink.clone())
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(1), router.entered.notified())
            .await
            .unwrap();
        let closing = {
            let connection = connection.clone();
            let sink = first_sink.clone();
            tokio::spawn(async move { connection.close_connection(Some(&sink)).await })
        };
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while connection.handshaken.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let mut reconnect = {
            let connection = connection.clone();
            let sink = second_sink.clone();
            let frame = hello_frame(4);
            tokio::spawn(async move { connection.on_frame(frame, sink).await })
        };
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(50), &mut reconnect)
                .await
                .is_err()
        );
        router.release.notify_one();
        let Frame::Response(response) = next_frame(&mut first_socket).await else {
            panic!("expected original connection's response")
        };
        assert_eq!(response.id, 3);
        assert!(response.error.is_some());
        closing.await.unwrap();
        reconnect.await.unwrap();
        assert!(matches!(
            next_frame(&mut second_socket).await,
            Frame::Response(_)
        ));
        // A request that claimed the old connection before it disconnected
        // must not be admitted under the new connection's handshake.
        connection
            .dispatch_session_metadata(
                5,
                Utf16JsonProjection::parse(r#"{"action":"verify"}"#).unwrap(),
                first_sink.clone(),
            )
            .await;
        let Frame::Response(refused) = next_frame(&mut first_socket).await else {
            panic!("expected stale connection refusal")
        };
        assert_eq!(refused.id, 5);
        assert!(refused.error.is_some());
        assert_eq!(router.calls.load(Ordering::SeqCst), 2);
        connection
            .on_frame(metadata_request(6, &receipt), second_sink.clone())
            .await;
        let Frame::Response(refused) = next_frame(&mut second_socket).await else {
            panic!("expected old receipt refusal")
        };
        assert_eq!(refused.id, 6);
        assert!(refused.error.is_some());
        assert_eq!(router.calls.load(Ordering::SeqCst), 2);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), second_socket.next())
                .await
                .is_err()
        );
        connection.close_connection(Some(&second_sink)).await;
        first_endpoint.shutdown().await;
        second_endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn private_workspace_controls_require_hello_idle_and_complete_before_their_response() {
        use super::connection_regression_test::{captured_sink, hello, next_frame};
        let (endpoint, mut socket, sink) = captured_sink().await;
        let router = Arc::new(Router::default());
        let connection = BridgeConnection::new().bind_router(router.clone());
        connection
            .on_frame(request(1, "set_cwd"), sink.clone())
            .await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected refusal")
        };
        assert!(response.error.is_some());
        assert_eq!(router.0.load(Ordering::SeqCst), 0);
        connection
            .on_frame(
                Frame::Request(BridgeRequest {
                    trace_context: None,
                    id: 2,
                    method: "hello".into(),
                    params: serialize_source(&hello()).unwrap(),
                }),
                sink.clone(),
            )
            .await;
        assert!(matches!(next_frame(&mut socket).await, Frame::Response(_)));

        connection.turn_running.store(true, Ordering::SeqCst);
        connection
            .on_frame(request(3, "set_cwd"), sink.clone())
            .await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected busy")
        };
        assert_eq!(response.result.unwrap().string_at("/reason"), Some("busy"));
        assert_eq!(router.0.load(Ordering::SeqCst), 0);
        connection.turn_running.store(false, Ordering::SeqCst);
        let handoff = connection.turn_handoff.lock().await;
        connection
            .on_frame(request(4, "set_cwd"), sink.clone())
            .await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected busy")
        };
        assert_eq!(response.result.unwrap().string_at("/reason"), Some("busy"));
        drop(handoff);
        assert_eq!(router.0.load(Ordering::SeqCst), 0);

        connection
            .on_frame(request(5, "set_cwd"), sink.clone())
            .await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected success")
        };
        assert_eq!(response.result.unwrap().string_at("/cwd"), Some("/target"));
        connection
            .on_frame(request(6, "add_directory"), sink.clone())
            .await;
        assert!(matches!(
            next_frame(&mut socket).await,
            Frame::Event(ClientEvent::SlashCommandResult {
                is_error: false,
                ..
            })
        ));
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected directory state")
        };
        assert_eq!(
            response
                .result
                .unwrap()
                .string_at("/additional_directories/0"),
            Some("/added")
        );
        assert_eq!(router.0.load(Ordering::SeqCst), 2);
        connection.turn_running.store(true, Ordering::SeqCst);
        connection
            .on_frame(request(7, "resume_selected_session"), sink.clone())
            .await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected selected-session busy refusal")
        };
        assert!(response.error.is_some());
        assert_eq!(router.0.load(Ordering::SeqCst), 2);
        connection.turn_running.store(false, Ordering::SeqCst);
        connection
            .on_frame(request(8, "resume_selected_session"), sink.clone())
            .await;
        assert!(matches!(
            next_frame(&mut socket).await,
            Frame::Event(ClientEvent::SessionResumed { .. })
        ));
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected selected-session completion after resumed event")
        };
        assert_eq!(response.result.unwrap().string_at("/status"), Some("ok"));
        assert_eq!(router.0.load(Ordering::SeqCst), 3);
        connection.turn_running.store(true, Ordering::SeqCst);
        connection
            .on_frame(request(9, "restore_workspace_controls"), sink.clone())
            .await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected idle refusal")
        };
        assert!(response.error.is_some());
        assert_eq!(router.0.load(Ordering::SeqCst), 3);
        connection.turn_running.store(false, Ordering::SeqCst);
        connection
            .on_frame(request(10, "restore_workspace_controls"), sink.clone())
            .await;
        assert!(matches!(
            next_frame(&mut socket).await,
            Frame::Event(ClientEvent::SlashCommandResult { .. })
        ));
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected controls completion")
        };
        assert_eq!(response.result.unwrap().string_at("/status"), Some("ok"));
        assert_eq!(router.0.load(Ordering::SeqCst), 4);
        let branch = request(11, "session_branch");
        assert!(!connection.is_priority_frame(&branch));
        connection.turn_running.store(true, Ordering::SeqCst);
        connection.on_frame(branch, sink.clone()).await;
        let Frame::Response(response) = next_frame(&mut socket).await else {
            panic!("expected branch refusal while busy")
        };
        assert!(response.error.unwrap().message.display().contains("idle"));
        connection.close_connection(None).await;
        endpoint.shutdown().await;
    }
}
