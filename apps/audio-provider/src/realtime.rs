//! Agent conversations share Harness history. Standalone calls bind only the
//! active session and provider, with no Agent history or tool execution.
use super::{failure, AudioProviderHost, AudioRequest, SessionContext};
use base64::{engine::general_purpose::STANDARD, Engine};
use bytes::Bytes;
use llm_runtime::services::sdk::{self, realtime::*};
use orchestrator::{
    ConversationOrchestrator, RealtimeAgentContext, RealtimeAgentInput, RealtimeAgentLimits,
    RealtimeAgentOutput, RealtimeCompletionBoundary,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::{mpsc, Notify};
use tokio_util::sync::CancellationToken;

// Emit only a fixed, public reason. A bare 429 or a transient rate limit
// is not evidence that the selected account has run out of credits.
const QUOTA_MESSAGE: &str = "Cloud audio quota exhausted";

fn quota_error(code: Option<&str>, detail: &str) -> bool {
    if let Some(code) = code.filter(|value| !value.is_empty()) {
        return matches!(
            code,
            "insufficient_quota" | "quota_exhausted" | "billing_hard_limit_reached"
        );
    }
    let normalized = detail.to_ascii_lowercase();
    normalized.contains("insufficient_quota")
        || normalized.contains("quota_exhausted")
        || normalized.contains("exceeded your current quota")
        || normalized.contains("cloud audio quota exhausted")
        || normalized.contains("billing_hard_limit_reached")
}

fn public_provider_error(code: Option<&str>, message: &str) -> Value {
    // Explicit provider codes take precedence over text, including when
    // throttling and quota failures share the same HTTP status.
    let (reason, safe) = match code {
        Some("rate_limit_exceeded" | "rate_limited" | "too_many_requests") => {
            ("rate_limited", "Cloud audio is rate limited")
        }
        Some("invalid_api_key" | "authentication_error" | "needs_auth") => {
            ("needs_auth", "Cloud audio authentication failed")
        }
        Some("permission_denied" | "access_denied") => {
            ("access_denied", "Cloud audio access denied")
        }
        _ if quota_error(code, message) => ("quota_exhausted", QUOTA_MESSAGE),
        _ => {
            return json!({"type":"error","kind":"provider_error","message":"native realtime provider failed"})
        }
    };
    json!({"type":"error","kind":"provider_error","reasonCode":reason,"message":safe})
}

pub(crate) const INPUT_CAPACITY: usize = 32;
const EVENT_CAPACITY: usize = 32;
const MAX_PCM_CHUNK_BYTES: usize = 256 * 1024;

pub(crate) struct Registration {
    pending: Arc<Mutex<BTreeMap<String, CancellationToken>>>,
    id: String,
    removed: AtomicBool,
}
impl Registration {
    pub(crate) fn unregister(&self) {
        if !self.removed.swap(true, Ordering::AcqRel) {
            self.pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&self.id);
        }
    }
}
impl Drop for Registration {
    fn drop(&mut self) {
        self.unregister();
    }
}

struct RegistrationCompletion {
    registration: Arc<Registration>,
    remaining: AtomicUsize,
}
struct RegistrationPart(Arc<RegistrationCompletion>);
impl Drop for RegistrationPart {
    fn drop(&mut self) {
        if self.0.remaining.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.0.registration.unregister();
        }
    }
}

/// A connected provider conversation whose Agent loop remains owned by the
/// caller. The media attachment consumes this without starting a second Agent.
pub(crate) struct PreparedRealtimeProvider {
    pub(crate) request: AudioRequest,
    pub(crate) session_id: String,
    pub(crate) prepared: Option<RealtimeAgentContext>,
    pub(crate) control: RealtimeControl,
    pub(crate) events: RealtimeEvents,
    pub(crate) driver: RealtimeDriver,
    pub(crate) inputs: mpsc::Receiver<RealtimeAgentInput>,
    pub(crate) input: mpsc::Sender<RealtimeAgentInput>,
    pub(crate) input_format: RealtimeAudioFormat,
    pub(crate) output_format: RealtimeAudioFormat,
    pub(crate) max_chunk_bytes: usize,
    pub(crate) image_input_supported: bool,
    pub(crate) completion_boundary: RealtimeCompletionBoundary,
    pub(crate) session_ready: Value,
    pub(crate) usage_context: Value,
    pub(crate) cancel: CancellationToken,
    pub(crate) _registration: Arc<Registration>,
}

// An independent call has no Agent continuation, even if its owner happens to
// be a chat with a long history, images or outstanding tool results.
struct IsolatedRun {
    control: RealtimeControl,
    events: RealtimeEvents,
    inputs: mpsc::Receiver<RealtimeAgentInput>,
    output: mpsc::Sender<RealtimeAgentOutput>,
    cancel: CancellationToken,
}

// Some providers omit turn IDs. When both boundaries are identified, a late
// completion for the previous response must not terminate the current one.
fn accepts_response(active: &mut Option<String>, event: &RealtimeEvent) -> bool {
    match event {
        RealtimeEvent::TurnStarted { turn_id } => active.clone_from(turn_id),
        RealtimeEvent::TurnCompleted { turn_id, .. } => {
            if matches!((&*active, turn_id), (Some(current), Some(id)) if current != id) {
                return false;
            }
            *active = None;
        }
        _ => {}
    }
    true
}

// The SDK strips raw events from isolated Qwen batches. Keep only the
// failed envelope for the existing ID-checked decoder, never for the UI.
fn isolated_batch(model: &str, event: RealtimeEvent) -> Result<Vec<RealtimeEvent>, RealtimeError> {
    let tail = match &event {
        RealtimeEvent::ProviderEvent { name, native }
            if model.starts_with("qwen")
                && name == "response.done"
                && native.pointer("/response/status").and_then(Value::as_str) == Some("failed") =>
        {
            Some(RealtimeEvent::ProviderEvent {
                name: name.clone(),
                native: native.clone(),
            })
        }
        _ => None,
    };
    let mut batch = isolated_events(model, event)?;
    batch.extend(tail);
    Ok(batch)
}

// A local speech interruption does not cancel the session. Keep its failure
// detail, but never strand shutdown behind a full output queue.
async fn send_failure_part(
    output: &mpsc::Sender<RealtimeAgentOutput>,
    cancel: &CancellationToken,
    event: RealtimeEvent,
) -> bool {
    tokio::select! {
        biased;
        sent = output.send(RealtimeAgentOutput::Provider(event)) => sent.is_ok(),
        _ = cancel.cancelled() => false,
    }
}

impl IsolatedRun {
    /// Match the Agent's response.done handling. The SDK emits the failure
    /// status and error detail as separate, ordered parts of the same frame.
    /// Deliver the reason before waiting for driver or device shutdown.
    async fn checked_event(
        &mut self,
        event: RealtimeEvent,
        mut batch: impl Iterator<Item = RealtimeEvent>,
    ) -> Result<RealtimeEvent, orchestrator::OrchestratorError> {
        let failed =
            || orchestrator::OrchestratorError::Internal("standalone audio provider failed".into());
        let terminal = match event {
            RealtimeEvent::ProviderError { .. } => event,
            RealtimeEvent::TurnCompleted {
                turn_id,
                status: Some(status),
            } if status == "failed" => {
                let mut frame = orchestrator::FailedRealtimeResponse::new(turn_id);
                loop {
                    // Some adapters expand a provider envelope into a batch;
                    // others already queued its remaining parts on the SDK stream.
                    let next = if let Some(next) = batch.next() {
                        Some(next)
                    } else {
                        tokio::select! {
                            biased;
                            _ = self.cancel.cancelled() => return Err(failed()),
                            _ = self.output.closed() => return Err(failed()),
                            next = tokio::time::timeout_at(frame.deadline, self.events.next()) => next.ok().flatten(),
                        }
                    };
                    let part = frame.consume_provider(next);
                    if !matches!(part, RealtimeEvent::Usage { .. }) {
                        break part;
                    }
                    if !send_failure_part(&self.output, &self.cancel, part).await {
                        return Err(failed());
                    }
                }
            }
            _ => return Ok(event),
        };
        let _ = send_failure_part(&self.output, &self.cancel, terminal).await;
        Err(failed())
    }
}

/// Host execution boundary: platforms reserve their ordinary Agent turn owner.
pub struct NativeRealtimeRun {
    /// Authoritative prompt, history, and tool snapshot prepared for this Agent session.
    pub prepared: orchestrator::RealtimeAgentContext,
    /// Provider control handle used by the Agent runner to close or interrupt the conversation.
    pub control: RealtimeControl,
    /// Provider events consumed by the Agent runtime while the conversation is active.
    pub events: RealtimeEvents,
    /// Host-supplied audio, commit, interruption, and playback-completion inputs for the Agent.
    pub inputs: mpsc::Receiver<RealtimeAgentInput>,
    /// Agent-produced realtime events returned to the host for client delivery.
    pub output: mpsc::Sender<RealtimeAgentOutput>,
    /// Per-session limits applied to Agent tool execution.
    pub limits: RealtimeAgentLimits,
    /// Whether the selected provider codec accepts typed image inputs.
    pub image_input_supported: bool,
    /// Cooperative cancellation token signaled when the host closes or aborts the session.
    pub cancel: CancellationToken,
}
#[derive(Default)]
struct Completion {
    done: AtomicBool,
    notify: Notify,
}
impl Completion {
    fn finish(&self) {
        self.done.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
    async fn wait(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.done.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }
}

struct CompletionGuard(Arc<Completion>);
impl Drop for CompletionGuard {
    fn drop(&mut self) {
        self.0.finish();
    }
}

mod chat_reply;
mod continuous;
/// One native capture/playback owner. Dropping it cancels tools and closes transport.
pub struct NativeRealtimeSession {
    input: mpsc::Sender<RealtimeAgentInput>,
    control: Option<RealtimeControl>,
    cancel: CancellationToken,
    forward_cancel: CancellationToken,
    input_format: RealtimeAudioFormat,
    max_chunk_bytes: usize,
    closing: AtomicBool,
    completion: Arc<Completion>,
}

/// Prepare the exact trusted provider route and return its transport to an
/// owner that already owns the Agent continuation. This is shared by the
/// existing UI realtime path and media Conversation handoff.
pub(crate) async fn prepare_provider_realtime(
    host: &AudioProviderHost,
    mut request: AudioRequest,
    prepared: RealtimeAgentContext,
    allow_standalone: bool,
) -> Result<PreparedRealtimeProvider, Value> {
    bind_session(&mut request, &prepared)?;
    connect_provider_realtime(
        host,
        request,
        prepared.session_id.clone(),
        Some(prepared),
        allow_standalone,
    )
    .await
}

fn standalone_request(request: &AudioRequest) -> bool {
    request.kind == "realtime"
        && request.expected_agent.is_none()
        && request.interaction.as_deref() != Some("chat_voice")
        && (request.cloud.binding == "explicit_profile"
            || matches!(
                request.interaction.as_deref(),
                Some("isolated" | "interruptible")
            ))
}

fn connection_failure(error: RealtimeError) -> Value {
    // Neither the transport message nor the SDP is safe to publish.
    match error {
        RealtimeError::InvalidConfig { .. } | RealtimeError::InvalidInput { .. } => failure(
            "realtime_configuration",
            "native realtime configuration was rejected",
        ),
        _ => failure("realtime_connection", "native realtime connection failed"),
    }
}

async fn connect_provider_realtime(
    host: &AudioProviderHost,
    mut request: AudioRequest,
    session_id: String,
    mut prepared: Option<RealtimeAgentContext>,
    allow_standalone: bool,
) -> Result<PreparedRealtimeProvider, Value> {
    if request.kind != "realtime" {
        return Err(failure(
            "invalid_request",
            "native realtime requires realtime audio configuration",
        ));
    }
    let audio_profile_name = requested_audio_profile(&request)?;
    let mut selected = host.select_audio(&request).await?;
    let route = selected.route.clone();
    if request.expected_agent.as_ref().is_some_and(|expected| {
        route.account_scope != expected.account_scope
            || session_id != expected.session_id
            || audio_profile_name != expected.profile_id
    }) {
        return Err(failure(
            "stale_session",
            "approved live Agent route changed",
        ));
    }
    let snapshot = selected.client.snapshot();
    if request.cloud.binding == "follow_session" {
        request.session = Some(SessionContext {
            session_id: session_id.clone(),
            profile_id: route.profile_name.clone(),
            account_scope: route.account_scope.clone(),
        });
    }
    let caps = snapshot
        .audio()
        .capabilities(&route)
        .map_err(|_| failure("unsupported", "selected audio profile is unavailable"))?;
    let model_descriptor = caps
        .model(
            sdk::audio::AudioOperation::NativeRealtime,
            request.cloud.model_id.as_deref(),
        )
        .map_err(|_| {
            failure(
                "unsupported",
                "selected native realtime audio model is unavailable",
            )
        })?;
    let model_id = model_descriptor
        .id
        .as_deref()
        .ok_or_else(|| failure("unsupported", "missing realtime model"))?;
    let duplex = request.interaction.as_deref() == Some("interruptible");
    if !supports_voice_interaction(model_id, duplex) {
        return Err(failure(
            "needs_configuration",
            if duplex {
                "this model requires turn-based conversation"
            } else {
                "this model requires interruptible conversation"
            },
        ));
    }
    // The media-attachment route is always Agent-owned. Only native hosts can
    // create a standalone session; never reinterpret a failed Agent request.
    let isolated = allow_standalone
        && request.expected_agent.is_none()
        && (standalone_request(&request) || !supports_agent_audio(model_id));
    if isolated {
        if caps.native_realtime_contract.is_none() {
            return Err(failure(
                "unsupported",
                "this profile has no standalone realtime adapter",
            ));
        }
        prepared = None;
    } else if !caps.agent_conversation || !supports_agent_audio(model_id) {
        return Err(failure(
            "unsupported",
            "selected profile lacks the native Agent realtime contract",
        ));
    } else {
        let agent = prepared
            .as_mut()
            .ok_or_else(|| failure("realtime_session", "missing Agent context"))?;
        agent.audio_profile_name = audio_profile_name.clone();
        agent.profile_name = Some(route.profile_name.clone());
        agent.account_scope = Some(route.account_scope.clone());
    }
    if !isolated
        && request.interaction.as_deref() == Some("interruptible")
        && !caps
            .native_realtime_contract
            .is_some_and(|contract| contract.audio_truncation)
    {
        return Err(failure(
            "unsupported",
            "this provider requires turn-based capture because audio truncation is unavailable",
        ));
    }

    if let Some(voice) = request.voice.as_deref() {
        if !model_descriptor
            .voices
            .iter()
            .any(|known| known.id == voice)
        {
            return Err(failure(
                "unsupported",
                "native realtime voice is not declared for the selected audio model",
            ));
        }
    }
    request.voice = request
        .voice
        .or_else(|| model_descriptor.default_voice.clone());
    if request
        .rate
        .is_some_and(|rate| !rate.is_finite() || rate != 1.0)
    {
        return Err(failure(
            "unsupported",
            "native realtime does not support a speech rate override",
        ));
    }
    let mut instructions = prepared
        .as_ref()
        .map(|agent| agent.instructions.clone())
        .unwrap_or_default();
    if let Some(locale) = request
        .language
        .as_deref()
        .filter(|value| !matches!(*value, "auto" | "default"))
    {
        if locale.is_empty()
            || locale.len() > 64
            || !locale
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Err(failure(
                "invalid_request",
                "native realtime language preference must be a locale tag",
            ));
        }
        instructions.push_str(&format!(
            "\nFor this audio conversation, use {locale} as the requested spoken-language preference."
        ));
    }
    let credential = selected.credential.clone();
    let tools = prepared
        .iter()
        .flat_map(|agent| &agent.tools)
        .map(|tool| tool_spec(tool))
        .collect::<Result<Vec<_>, _>>()?;
    let cancel = CancellationToken::new();
    {
        let mut pending = host
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if pending.contains_key(&request.operation_id) {
            return Err(failure(
                "busy",
                "audio operation identity is already active",
            ));
        }
        pending.insert(request.operation_id.clone(), cancel.clone());
    }
    let registration = Arc::new(Registration {
        pending: host.pending.clone(),
        id: request.operation_id.clone(),
        removed: AtomicBool::new(false),
    });
    let transport = Arc::new(
        sdk::HttpTransport::new()
            .map_err(|_| failure("unavailable", "native realtime transport is unavailable"))?,
    );
    let connect = async {
        let config = AudioRealtimeConfig {
            model: request.cloud.model_id.clone(),
            voice: request.voice.clone(),
            instructions: (!isolated).then_some(instructions),
        };
        let credential = match credential {
            llm_runtime::services::AudioCredential::Codex(login)
                if isolated && model_id == sdk::providers::openai::codex_voice::MODEL =>
            {
                let peer = crate::voice_peer::Peer::create().await?;
                // The remote identity is conversation-local, unrelated to the project or file path.
                return sdk::providers::openai::codex_voice::connect(
                    &snapshot,
                    &route,
                    login,
                    &uuid::Uuid::new_v4().to_string(),
                    &uuid::Uuid::new_v4().to_string(),
                    &uuid::Uuid::new_v4().to_string(),
                    Box::new(peer),
                    transport.as_ref(),
                    // A native tap can drain one entire input queue in a single
                    // scheduler turn. The SDK default accepts only eight chunks.
                    RealtimeLimits {
                        outbound_capacity: INPUT_CAPACITY,
                        event_capacity: 64,
                        ..RealtimeLimits::default()
                    },
                )
                .await;
            }
            llm_runtime::services::AudioCredential::Codex(_) => {
                return Err(RealtimeError::InvalidConfig {
                    message: "wrong voice binding".into(),
                })
            }
            llm_runtime::services::AudioCredential::Service(key) => key,
        };
        if isolated && caps.provider_id == "xai" {
            connect_grok_audio(
                &snapshot,
                &route,
                config,
                credential,
                transport,
                RealtimeLimits::default(),
                duplex,
            )
            .await
        } else if isolated {
            connect_isolated_audio_in(
                &snapshot,
                &route,
                config,
                credential,
                transport,
                RealtimeLimits::default(),
                request.cloud.workspace_id.as_deref(),
            )
            .await
        } else {
            let agent = prepared
                .as_ref()
                .ok_or_else(|| RealtimeError::InvalidConfig {
                    message: "Agent context unavailable".into(),
                })?;
            connect_audio_conversation(
                &snapshot,
                &route,
                config,
                tools,
                agent.history.clone(),
                credential,
                transport,
                RealtimeLimits::default(),
            )
            .await
        }
    };
    let connected = tokio::select! {biased;
        _=cancel.cancelled()=>return Err(failure("cancelled","native realtime was cancelled")),
        result=tokio::time::timeout(Duration::from_millis(request.timeout_ms),connect)=>
            result.map_err(|_|failure("timeout","native realtime connection deadline exceeded"))?
                .map_err(connection_failure)?,
    };
    selected.account.succeeded().await;
    let input_format_json = format_json(&connected.input_format)?;
    let output_format_json = format_json(&connected.output_format)?;
    let model_id = connected.model.clone();
    let completion_boundary = match (caps.provider_id.as_str(), model_id.as_str()) {
        // Standalone calls use their own driver, never the Agent completion parser.
        (_, _) if isolated => RealtimeCompletionBoundary::ExplicitResponse,
        ("openai", _) => RealtimeCompletionBoundary::ExplicitResponse,
        ("google", "gemini-3.8-live") => RealtimeCompletionBoundary::Gemini38,
        _ => {
            return Err(failure(
                "unsupported",
                "this realtime provider or model has no verified Agent completion contract",
            ));
        }
    };
    let session_ready = json!({
        "type":"session_ready","isolated":isolated,
        "requestedProfileId":audio_profile_name,
        "model":model_id,
        "continuousAudio":duplex && (requires_continuous_audio(&model_id) || caps.provider_id=="xai"),
        "profileId":route.profile_name,
        "accountScope":route.account_scope,
        "inputFormat":input_format_json,
        "outputFormat":output_format_json,
        "capabilities":connected.capabilities
    });
    let provider_id = caps.provider_id.clone();
    let image_input_supported = !isolated && provider_id == "openai";
    let usage_context = json!({
        "operationId":request.operation_id.clone(),
        "profileId":route.profile_name.clone(),
        "accountScope":route.account_scope.clone(),
        "modelId":connected.model,
        "providerId":provider_id
    });
    let input_format = connected.input_format.clone();
    let output_format = connected.output_format.clone();
    let max_chunk_bytes = request.max_payload_bytes.min(MAX_PCM_CHUNK_BYTES);
    let (input, inputs) = mpsc::channel(INPUT_CAPACITY);
    Ok(PreparedRealtimeProvider {
        request,
        session_id,
        prepared,
        control: connected.control,
        events: connected.events,
        driver: connected.driver,
        inputs,
        input,
        input_format,
        output_format,
        max_chunk_bytes,
        image_input_supported,
        completion_boundary,
        session_ready,
        usage_context,
        cancel,
        _registration: registration,
    })
}

/// Capture the logical route before account selection replaces it with an
/// execution profile. Explicit audio configuration may differ from the chat.
fn requested_audio_profile(request: &AudioRequest) -> Result<String, Value> {
    let profile = match request.cloud.binding.as_str() {
        "follow_session" => request.session.as_ref().map(|session| &session.profile_id),
        "explicit_profile" => request.cloud.profile_id.as_ref(),
        _ => None,
    }
    .filter(|profile| !profile.trim().is_empty())
    .ok_or_else(|| {
        failure(
            "needs_configuration",
            "native realtime audio profile is unavailable",
        )
    })?;
    Ok(profile.clone())
}

/// An independent session never passes provider events through the Agent or writes its ledger.
async fn run_isolated(
    mut run: IsolatedRun,
    model: &str,
    duplex: bool,
) -> Result<orchestrator::RealtimeAgentEnd, orchestrator::OrchestratorError> {
    use orchestrator::{OrchestratorError, RealtimeAgentEnd as End};
    let invalid = || OrchestratorError::Internal("standalone audio protocol error".into());
    if duplex && (requires_continuous_audio(model) || model.starts_with("grok-voice-")) {
        return continuous::run(run, model).await;
    }
    let mut ready = false;
    let mut response_id = None;
    let mut current: Option<String> = None;
    use crate::duplex::{Action, Detector};
    let mut detector = Detector::default();
    let mut awaiting = false;
    let mut cancel_deadline = None;
    let mut cancelling = false;
    let mut playing = false;
    let mut deferred = false;
    let deadline = tokio::time::sleep(Duration::from_secs(1800));
    tokio::pin!(deadline);
    loop {
        let event = tokio::select! {
            biased;
            _=run.cancel.cancelled()=>return Ok(End::Cancelled),
            _=&mut deadline=>return Ok(End::Deadline),
            _=async {if let Some(at)=cancel_deadline {tokio::time::sleep_until(at).await} else {std::future::pending::<()>().await}}=>return Err(invalid()),
            _=run.output.closed()=>return Ok(End::Closed),
            input=run.inputs.recv()=>{
                match input {
                    None=>return Ok(End::Closed),
                    Some(RealtimeAgentInput::PlaybackCompleted{..})=>{playing=false;continue;},
                    Some(RealtimeAgentInput::Provider(input)) if ready && duplex=>{
                        let RealtimeInput::Audio{data,format:RealtimeAudioFormat::Pcm16{sample_rate_hz}}=input else {continue;};
                        for action in detector.push(&data,sample_rate_hz) {
                            match action {
                                Action::Start=>{
                                    if playing || awaiting || current.is_some() {
                                        run.output.try_send(RealtimeAgentOutput::Provider(RealtimeEvent::Interrupted)).map_err(|_|invalid())?;
                                        playing=false;
                                    }
                                    if !cancelling && (awaiting || current.is_some()) {
                                        run.control.send(RealtimeInput::Interrupt).map_err(|_|invalid())?;
                                        cancelling=true;
                                        cancel_deadline=Some(tokio::time::Instant::now()+Duration::from_secs(5));
                                    }
                                }
                                Action::Audio(data)=>{
                                    let input=RealtimeInput::Audio{data:data.into(),format:RealtimeAudioFormat::Pcm16{sample_rate_hz}};
                                    run.control.send(isolated_input(model,input).map_err(|_|invalid())?).map_err(|_|invalid())?;
                                }
                                Action::End=>{
                                    if cancelling {deferred=true;continue;}
                                    run.control.send(RealtimeInput::CommitAudio).map_err(|_|invalid())?;
                                    run.control.send(RealtimeInput::ContinueResponse).map_err(|_|invalid())?;
                                    awaiting=true;
                                }
                            }
                        }
                    },
                    Some(RealtimeAgentInput::Provider(input)) if ready=>{
                        let input=isolated_input(model,input).map_err(|_|invalid())?;
                        run.control.send(input).map_err(|_|invalid())?;
                    }
                    _=>return Err(invalid()),
                }
                continue;
            }
            event=run.events.next()=>event
        };
        let Some(event) = event else {
            return Ok(End::Closed);
        };
        let mut batch = isolated_batch(model, event)
            .map_err(|_| invalid())?
            .into_iter();
        while let Some(event) = batch.next() {
            if matches!(event, RealtimeEvent::ProviderEvent { .. })
                || !accepts_response(&mut response_id, &event)
            {
                continue;
            }
            let event = run.checked_event(event, &mut batch).await?;
            if cancelling {
                match event {
                    RealtimeEvent::TurnCompleted { status, .. } => {
                        if status.as_deref().is_some_and(|value| {
                            !matches!(
                                value,
                                "cancelled" | "canceled" | "completed" | "succeeded" | "success"
                            )
                        }) {
                            return Err(invalid());
                        }
                        cancelling = false;
                        cancel_deadline = None;
                        awaiting = false;
                        if let Some(turn_id) = current.take() {
                            run.output
                                .try_send(RealtimeAgentOutput::AgentTurnCompleted { turn_id })
                                .map_err(|_| invalid())?;
                        }
                        if deferred {
                            deferred = false;
                            run.control
                                .send(RealtimeInput::CommitAudio)
                                .map_err(|_| invalid())?;
                            run.control
                                .send(RealtimeInput::ContinueResponse)
                                .map_err(|_| invalid())?;
                            awaiting = true;
                        }
                        continue;
                    }
                    RealtimeEvent::Closed { .. }
                    | RealtimeEvent::ConnectionInterrupted { .. }
                    | RealtimeEvent::ProviderError { .. } => return Err(invalid()),
                    _ => continue,
                }
            }
            // Local onset already flushed the player. The SDK appends a second
            // Interrupted marker after its cancelled response.done boundary.
            if duplex && matches!(event, RealtimeEvent::Interrupted) {
                continue;
            }
            if matches!(event, RealtimeEvent::AudioDelta { .. }) {
                playing = true;
            }
            if matches!(event, RealtimeEvent::TurnCompleted { .. }) {
                awaiting = false;
            }
            match &event {
                RealtimeEvent::SessionReady if ready => continue,
                RealtimeEvent::SessionReady => ready = true,
                RealtimeEvent::Closed { .. } => return Ok(End::Closed),
                RealtimeEvent::ProviderError { .. }
                | RealtimeEvent::ConnectionInterrupted { .. } => return Err(invalid()),
                RealtimeEvent::TurnCompleted {
                    status: Some(status),
                    ..
                } if !matches!(status.as_str(), "completed" | "succeeded" | "success") => {
                    return Err(invalid());
                }
                _ => {}
            }
            let mut batch = Vec::with_capacity(3);
            if current.is_none()
                && matches!(
                    event,
                    RealtimeEvent::TurnStarted { .. }
                        | RealtimeEvent::AudioDelta { .. }
                        | RealtimeEvent::TurnCompleted { .. }
                )
            {
                let id = uuid::Uuid::new_v4().to_string();
                current = Some(id.clone());
                batch.push(RealtimeAgentOutput::AgentResponseStarted { turn_id: id });
            }
            let complete = matches!(event, RealtimeEvent::TurnCompleted { .. });
            batch.push(RealtimeAgentOutput::Provider(event));
            if complete {
                batch.push(RealtimeAgentOutput::AgentTurnCompleted {
                    turn_id: current.take().ok_or_else(invalid)?,
                });
            }
            for output in batch {
                tokio::select! {
                        biased;
                        _=run.cancel.cancelled()=>return Ok(End::Cancelled),
                        _=&mut deadline=>return Ok(End::Deadline),
                _=async {if let Some(at)=cancel_deadline {tokio::time::sleep_until(at).await} else {std::future::pending::<()>().await}}=>return Err(invalid()),
                        result=run.output.send(output)=>if result.is_err(){return Ok(End::Closed)}
                    }
            }
        }
    }
}

impl NativeRealtimeSession {
    /// Connect once with an authoritative Agent snapshot. Credentials and profile
    /// configuration remain in the supplied app-scoped audio host.
    pub async fn start(
        orchestrator: Arc<ConversationOrchestrator>,
        host: &AudioProviderHost,
        request_json: &str,
    ) -> Result<(Arc<Self>, mpsc::Receiver<String>), Value> {
        let runner = orchestrator.clone();
        Self::start_with_runner(orchestrator, host, request_json, move |run| async move {
            runner
                .run_realtime_agent(
                    run.prepared,
                    run.control,
                    run.events,
                    run.inputs,
                    run.output,
                    run.limits,
                    run.image_input_supported,
                    run.cancel,
                )
                .await
        })
        .await
    }
    /// Mobile adapters supply the engine's actual connection-owned executor.
    pub async fn start_with_runner<F, Fut>(
        orchestrator: Arc<ConversationOrchestrator>,
        host: &AudioProviderHost,
        request_json: &str,
        runner: F,
    ) -> Result<(Arc<Self>, mpsc::Receiver<String>), Value>
    where
        F: FnOnce(NativeRealtimeRun) -> Fut + Send + 'static,
        Fut: std::future::Future<
                Output = Result<orchestrator::RealtimeAgentEnd, orchestrator::OrchestratorError>,
            > + Send
            + 'static,
    {
        let mut request = host.parse(request_json)?;
        // Decide before projecting history. An Agent preparation failure must
        // never turn into a separate call. The bridge still owns admission,
        // cancellation and the active session check before starting capture.
        let provider = if standalone_request(&request) {
            let (session_id, profile) = orchestrator
                .current_audio_binding()
                .await
                .map_err(|_| failure("realtime_session", "current audio binding unavailable"))?;
            bind_identity(
                &mut request,
                &session_id,
                Some(&profile),
                Some(lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE),
            )?;
            connect_provider_realtime(host, request, session_id, None, true).await?
        } else {
            let prepared = orchestrator.prepare_realtime_agent().await.map_err(|_| {
                failure(
                    "realtime_session",
                    "current Agent session cannot prepare native realtime",
                )
            })?;
            if request.interaction.as_deref() == Some("chat_voice") {
                return chat_reply::start(host, request, prepared, runner).await;
            }
            prepare_provider_realtime(host, request, prepared, true).await?
        };
        let PreparedRealtimeProvider {
            request,
            session_id,
            prepared,
            control: provider_control,
            events: provider_events,
            driver,
            inputs: input_rx,
            input,
            input_format,
            output_format: _,
            max_chunk_bytes,
            image_input_supported,
            completion_boundary,
            session_ready,
            usage_context,
            cancel,
            _registration: registration,
        } = provider;
        let operation_id = request.operation_id.clone();
        let (events_tx, events_rx) = mpsc::channel(EVENT_CAPACITY);
        let (json_tx, json_rx) = mpsc::channel(EVENT_CAPACITY);
        // The operation token is held by AudioProviderHost for explicit
        // cancellation. Its children separate Agent cleanup from forwarding:
        // ordinary Agent shutdown cancels only its child, while an operation
        // cancellation stops both.
        let agent_cancel = cancel.child_token();
        let forward_cancel = cancel.child_token();
        let registration_completion = Arc::new(RegistrationCompletion {
            registration,
            remaining: AtomicUsize::new(2),
        });
        let agent_registration = RegistrationPart(registration_completion.clone());
        let forward_registration = RegistrationPart(registration_completion);
        let completion = Arc::new(Completion::default());
        let task_completion = completion.clone();
        let session = Arc::new(Self {
            input,
            control: Some(provider_control.clone()),
            cancel: agent_cancel.clone(),
            forward_cancel: forward_cancel.clone(),
            input_format,
            max_chunk_bytes,
            closing: AtomicBool::new(false),
            completion,
        });
        let control = provider_control.clone();
        let driver = tokio::spawn(driver.run());
        let task_cancel = agent_cancel.clone();
        let model = session_ready["model"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let duplex = request.interaction.as_deref() == Some("interruptible");
        let agent = tokio::spawn(async move {
            let _completion = CompletionGuard(task_completion);
            let _registration = agent_registration;
            let result = if let Some(prepared) = prepared {
                runner(NativeRealtimeRun {
                    prepared,
                    control: provider_control,
                    events: provider_events,
                    inputs: input_rx,
                    output: events_tx.clone(),
                    limits: RealtimeAgentLimits {
                        completion_boundary,
                        ..Default::default()
                    },
                    image_input_supported,
                    cancel: task_cancel.clone(),
                })
                .await
            } else {
                let run = IsolatedRun {
                    control: provider_control,
                    events: provider_events,
                    inputs: input_rx,
                    output: events_tx.clone(),
                    cancel: task_cancel.clone(),
                };
                // The owner guard captured by runner lives until this session ends.
                let result = run_isolated(run, &model, duplex).await;
                drop(runner);
                result
            };
            // Deliver the terminal reason in event order before the provider's
            // transport and device cleanup, which may itself take seconds.
            let quota = result.as_ref().err().is_some_and(|error| {
                let detail = error.to_string();
                (detail.contains("native realtime provider failed:")
                    || detail.contains(QUOTA_MESSAGE))
                    && quota_error(None, &detail)
            });
            if quota {
                let _ = events_tx
                    .send(RealtimeAgentOutput::Provider(
                        RealtimeEvent::ProviderError {
                            code: Some("quota_exhausted".into()),
                            message: QUOTA_MESSAGE.into(),
                        },
                    ))
                    .await;
            }
            drop(events_tx);
            task_cancel.cancel();
            let _ = control
                .abort(RealtimeClose::normal("native Agent session ended"))
                .await;
            let driver = driver.await;
            match (result, driver) {
                (Err(orchestrator::OrchestratorError::Internal(message)), _)
                    if message == continuous::INPUT_CONGESTED =>
                {
                    Err(("busy", continuous::INPUT_CONGESTED))
                }
                (
                    _,
                    Ok(Err(RealtimeError::Transport { .. } | RealtimeError::UnexpectedRemoteClose)),
                ) if model == sdk::providers::openai::codex_voice::MODEL => {
                    Err(("realtime_connection", "native realtime transport failed"))
                }
                (Err(error), _)
                    if error
                        .to_string()
                        .contains("Gemini completion cannot confirm interactionStatus IDLE") =>
                {
                    Err((
                        "provider_error",
                        "native realtime provider did not confirm the Agent turn completed",
                    ))
                }
                (Err(_), _) => Err(("provider_error", "native Agent session failed")),
                (_, Ok(Err(_))) | (_, Err(_)) => {
                    Err(("provider_error", "native realtime transport failed"))
                }
                (Ok(end), _) => Ok(format!("{end:?}")),
            }
        });
        tokio::spawn(forward_realtime_events(
            events_rx,
            agent,
            json_tx,
            session_ready,
            usage_context,
            session_id,
            operation_id,
            agent_cancel,
            forward_cancel,
            forward_registration,
        ));
        Ok((session, json_rx))
    }
    fn active(&self) -> Result<(), Value> {
        if self.cancel.is_cancelled() || self.closing.load(Ordering::Acquire) {
            Err(failure("cancelled", "native realtime session is closed"))
        } else {
            Ok(())
        }
    }
    fn enqueue(&self, input: RealtimeAgentInput) -> Result<(), Value> {
        self.active()?;
        self.input
            .try_send(input)
            .map_err(|_| failure("busy", "native realtime input queue is full or closed"))
    }
    /// PCM16 little-endian, mono chunks in the rate declared by session_ready.
    pub fn send_audio(&self, pcm: Vec<u8>) -> Result<(), Value> {
        if pcm.is_empty() || !pcm.len().is_multiple_of(2) || pcm.len() > self.max_chunk_bytes {
            return Err(failure(
                "invalid_request",
                "native realtime audio requires a bounded nonempty PCM16 chunk",
            ));
        }
        self.enqueue(RealtimeAgentInput::Provider(RealtimeInput::Audio {
            data: Bytes::from(pcm),
            format: self.input_format.clone(),
        }))
    }
    /// Commit queued audio input and request the provider to continue its response.
    ///
    /// Both events are reserved and queued together; the continue event is a
    /// no-op for providers that start turns automatically.
    pub fn commit_input(&self) -> Result<(), Value> {
        self.active()?;
        let permits = self
            .input
            .try_reserve_many(2)
            .map_err(|_| failure("busy", "native realtime input queue is full or closed"))?;
        // ContinueResponse is an SDK no-op for providers with automatic turns.
        let items = [
            RealtimeAgentInput::Provider(RealtimeInput::CommitAudio),
            RealtimeAgentInput::Provider(RealtimeInput::ContinueResponse),
        ];
        for (permit, item) in permits.zip(items) {
            permit.send(item);
        }
        Ok(())
    }
    /// Truncation and interruption are admitted together; no partial queue mutation.
    pub fn interrupt(
        &self,
        item_id: Option<String>,
        audio_end_ms: Option<u32>,
    ) -> Result<(), Value> {
        self.active()?;
        match (item_id, audio_end_ms) {
            (Some(item_id), Some(audio_end_ms)) => {
                if !self
                    .control
                    .as_ref()
                    .is_some_and(|c| c.capabilities().audio_truncation)
                {
                    return Err(failure(
                        "unsupported",
                        "this provider cannot truncate played audio; use turn-based capture",
                    ));
                }
                if item_id.trim().is_empty() {
                    return Err(failure(
                        "invalid_request",
                        "audio truncation requires an item identity",
                    ));
                }
                let permits = self.input.try_reserve_many(2).map_err(|_| {
                    failure("busy", "native realtime input queue is full or closed")
                })?;
                let items = [
                    RealtimeAgentInput::Provider(RealtimeInput::TruncateAudio {
                        item_id,
                        content_index: 0,
                        audio_end_ms,
                    }),
                    RealtimeAgentInput::Provider(RealtimeInput::Interrupt),
                ];
                for (permit, item) in permits.zip(items) {
                    permit.send(item);
                }
                Ok(())
            }
            (None, None) => self.enqueue(RealtimeAgentInput::Provider(RealtimeInput::Interrupt)),
            _ => Err(failure(
                "invalid_request",
                "audio truncation needs both item identity and played duration",
            )),
        }
    }
    /// Acknowledge that the host finished playing an output item, if it has an identity.
    pub fn playback_completed(&self, item_id: Option<String>) -> Result<(), Value> {
        if item_id.as_deref().is_some_and(|id| id.trim().is_empty()) {
            return Err(failure(
                "invalid_request",
                "playback acknowledgement item identity is empty",
            ));
        }
        self.enqueue(RealtimeAgentInput::PlaybackCompleted { item_id })
    }
    /// Resolves only after tool cancellation policy and Agent ownership release.
    pub async fn wait_closed(&self) {
        self.completion.wait().await;
    }
    /// Gracefully close the provider conversation and wait for Agent ownership to release.
    ///
    /// If provider close does not complete within the close deadline, the session
    /// is aborted and an `unavailable` error is returned.
    pub async fn close(&self) -> Result<(), Value> {
        if self.closing.swap(true, Ordering::AcqRel) {
            self.wait_closed().await;
            return Ok(());
        }
        let Some(control) = &self.control else {
            self.cancel.cancel();
            self.wait_closed().await;
            return Ok(());
        };
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            control.close(RealtimeClose::normal("native audio closed")),
        )
        .await;
        self.cancel.cancel();
        self.wait_closed().await;
        match result {
            Ok(Ok(())) => Ok(()),
            _ => {
                let _ = control
                    .abort(RealtimeClose::normal("native audio close interrupted"))
                    .await;
                Err(failure(
                    "unavailable",
                    "native realtime close did not complete",
                ))
            }
        }
    }
    /// Cancel immediately; the owner remains reserved until protected tools drain.
    pub fn cancel_now(&self) {
        self.closing.store(true, Ordering::Release);
        self.forward_cancel.cancel();
        self.cancel.cancel();
    }

    /// Cancel the Agent immediately, abort the provider conversation, and await cleanup.
    pub async fn abort(&self) {
        self.closing.store(true, Ordering::Release);
        self.forward_cancel.cancel();
        self.cancel.cancel();
        if let Some(control) = &self.control {
            let _ = control
                .abort(RealtimeClose::normal("native audio aborted"))
                .await;
        }
        self.wait_closed().await;
    }
}
impl Drop for NativeRealtimeSession {
    fn drop(&mut self) {
        self.forward_cancel.cancel();
        self.cancel.cancel();
    }
}
fn tool_spec(value: &Value) -> Result<sdk::protocol::ToolSpec, Value> {
    Ok(sdk::protocol::ToolSpec {
        name: value
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| failure("unavailable", "Agent tool catalog is invalid"))?
            .into(),
        description: value
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .into(),
        input_schema: sdk::protocol::JsonPayload::from_generated_value(
            value
                .get("parameters")
                .filter(|schema| schema.is_object())
                .ok_or_else(|| failure("unavailable", "Agent tool schema is invalid"))?,
        )
        .map_err(|_| failure("unavailable", "Agent tool schema is invalid"))?,
        strict: false,
        defer_loading: false,
        native_options: vec![],
        tool_type: None,
        extra: sdk::protocol::JsonPayload::default(),
    })
}
fn format_json(format: &RealtimeAudioFormat) -> Result<Value, Value> {
    match format {
        RealtimeAudioFormat::Pcm16 { sample_rate_hz } => {
            Ok(json!({"encoding":"pcm16","sampleRateHz":sample_rate_hz,"channels":1}))
        }
        _ => Err(failure(
            "unsupported",
            "native playback requires PCM16 mono audio",
        )),
    }
}
fn stamp(mut event: Value, session_id: &str, operation_id: &str) -> String {
    if let Some(object) = event.as_object_mut() {
        object.insert("sessionId".into(), json!(session_id));
        object.insert("operationId".into(), json!(operation_id));
    }
    event.to_string()
}
async fn send_realtime_json(
    output: &mpsc::Sender<String>,
    value: String,
    cancel: &CancellationToken,
) -> bool {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => false,
        result = output.send(value) => result.is_ok(),
    }
}

/// Deliver every accepted Agent event and its terminal result in order. The
/// Agent's cleanup token is intentionally separate from explicit forwarding
/// cancellation: normal Agent completion also cancels the cleanup token.
async fn forward_realtime_events(
    mut events: mpsc::Receiver<RealtimeAgentOutput>,
    agent: tokio::task::JoinHandle<Result<String, (&'static str, &'static str)>>,
    output: mpsc::Sender<String>,
    session_ready: Value,
    usage_context: Value,
    session_id: String,
    operation_id: String,
    agent_cancel: CancellationToken,
    forward_cancel: CancellationToken,
    registration: RegistrationPart,
) {
    // Keep operation-id cancellation available while terminal output drains.
    let _registration = registration;
    let mut failure_reported = false;
    loop {
        let event = tokio::select! {
            biased;
            _ = forward_cancel.cancelled() => { agent_cancel.cancel(); return; },
            _ = output.closed() => { agent_cancel.cancel(); return; },
            event = events.recv() => event,
        };
        let Some(event) = event else { break };
        let mut event = match canonical_agent_event(event, &session_ready) {
            Ok(Some(event)) => event,
            Ok(None) => continue,
            Err(error) => {
                agent_cancel.cancel();
                error
            }
        };
        // Once a failure is visible, never send a success boundary or a
        // teardown error that could restart input or replace its reason.
        if failure_reported && event["type"] != "usage" {
            continue;
        }
        if event["type"] == "error" {
            failure_reported = true;
        }
        if event["type"] == "usage" {
            event["usageContext"] = usage_context.clone();
        }
        if !send_realtime_json(
            &output,
            stamp(event, &session_id, &operation_id),
            &forward_cancel,
        )
        .await
        {
            agent_cancel.cancel();
            return;
        }
    }
    // A closed/cancelled consumer must never make this task join protected
    // tool cleanup. Dropping the join handle detaches that cleanup owner.
    let result = tokio::select! {
        biased;
        _ = forward_cancel.cancelled() => { agent_cancel.cancel(); return; },
        _ = output.closed() => { agent_cancel.cancel(); return; },
        result = agent => result,
    };
    if !failure_reported && !matches!(result, Ok(Ok(_))) {
        let (kind, message) = match &result {
            Ok(Err(error)) => *error,
            _ => (
                "provider_error",
                "native realtime session ended with an error",
            ),
        };
        if !send_realtime_json(
            &output,
            stamp(
                json!({"type":"error","kind":kind,"message":message}),
                &session_id,
                &operation_id,
            ),
            &forward_cancel,
        )
        .await
        {
            return;
        }
    }
    let reason = match result {
        Ok(Ok(reason)) => reason,
        _ => "failed".into(),
    };
    let _ = send_realtime_json(
        &output,
        stamp(
            json!({"type":"closed","reason":reason}),
            &session_id,
            &operation_id,
        ),
        &forward_cancel,
    )
    .await;
}

fn canonical_agent_event(
    event: RealtimeAgentOutput,
    ready: &Value,
) -> Result<Option<Value>, Value> {
    match event {
        RealtimeAgentOutput::Provider(event) => canonical_event(event, ready),
        RealtimeAgentOutput::AgentResponseStarted { turn_id } => Ok(Some(
            json!({"type":"agent_response_started","turnId":turn_id}),
        )),
        RealtimeAgentOutput::AgentTurnCompleted { turn_id } => Ok(Some(
            json!({"type":"agent_turn_completed","turnId":turn_id}),
        )),
    }
}
fn canonical_event(event: RealtimeEvent, ready: &Value) -> Result<Option<Value>, Value> {
    let event = match event {
        RealtimeEvent::SessionReady => ready.clone(),
        RealtimeEvent::AudioDelta {
            data,
            format,
            item_id,
        } => {
            let format = format_json(&format).map_err(|_|json!({"type":"error","kind":"unsupported","message":"provider audio encoding is not playable PCM16"}))?;
            if data.len() % 2 != 0 {
                return Err(
                    json!({"type":"error","kind":"provider_error","message":"provider returned an incomplete PCM16 sample"}),
                );
            }
            json!({"type":"audio_delta","audioBase64":STANDARD.encode(data),"itemId":item_id,"sampleRateHz":format["sampleRateHz"],"channels":1,"encoding":"pcm16"})
        }
        RealtimeEvent::Transcript {
            direction,
            text,
            item_id,
            turn_id,
            final_chunk,
            update,
        } => {
            json!({"type":"transcript","update":match update {RealtimeTranscriptUpdate::Delta=>"delta",RealtimeTranscriptUpdate::Replace=>"replace"},"role":match direction {RealtimeTranscriptDirection::Input=>"user",RealtimeTranscriptDirection::Output=>"assistant"},"text":text,"final":final_chunk,"itemId":item_id,"turnId":turn_id})
        }
        RealtimeEvent::TextDelta { .. } => return Ok(None),
        RealtimeEvent::TurnStarted { turn_id } => json!({"type":"turn_started","turnId":turn_id}),
        RealtimeEvent::TurnCompleted {
            status: Some(status),
            ..
        } if status == "failed" => public_provider_error(None, ""),
        RealtimeEvent::TurnCompleted { turn_id, status } => {
            json!({"type":"turn_completed","turnId":turn_id,"status":status})
        }
        RealtimeEvent::ToolCall {
            call_id,
            name,
            arguments,
        } => json!({"type":"tool_call","callId":call_id,"name":name,"arguments":arguments}),
        RealtimeEvent::ToolCancelled { call_ids } => {
            json!({"type":"tool_cancelled","callIds":call_ids})
        }
        RealtimeEvent::Usage {
            turn_id,
            input_tokens,
            output_tokens,
            total_tokens,
            native,
        } => {
            json!({"type":"usage","turnId":turn_id,"inputTokens":input_tokens,"outputTokens":output_tokens,"totalTokens":total_tokens,"native":native})
        }
        RealtimeEvent::SessionResumption { resumable, .. } => {
            json!({"type":"session_resumption","resumable":resumable})
        }
        RealtimeEvent::UserSpeechStarted => json!({"type":"user_speech_started"}),
        RealtimeEvent::Interrupted => json!({"type":"interrupted"}),
        RealtimeEvent::ProviderError { code, message } => {
            public_provider_error(code.as_deref(), &message)
        }
        RealtimeEvent::ConnectionInterrupted { .. } => public_provider_error(None, ""),
        RealtimeEvent::Closed { code, .. } => json!({"type":"closed","code":code}),
        RealtimeEvent::ProviderEvent { .. } => return Ok(None),
    };
    Ok(Some(event))
}

#[cfg(test)]
mod failure_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_qwen_failure_keeps_only_the_matching_response_detail() {
        for status in ["failed", "cancelled"] {
            let raw = RealtimeEvent::ProviderEvent {
                name: "response.done".into(),
                native: json!({"type":"response.done","response":{"id":"r","status":status,
                    "status_details":{"error":{"code":"insufficient_quota"}}}}),
            };
            let mut batch = isolated_batch("qwen-omni", raw).unwrap().into_iter();
            let done = batch.next().unwrap();
            assert!(!accepts_response(&mut Some("old".into()), &done));
            assert!(accepts_response(&mut Some("r".into()), &done));
            if status == "failed" {
                let mut decoder = orchestrator::FailedRealtimeResponse::new(Some("r".into()));
                assert!(matches!(decoder.consume_provider(batch.next()),
                    RealtimeEvent::ProviderError { code: Some(code), .. } if code == "insufficient_quota"));
            } else {
                assert!(matches!(batch.next(), Some(RealtimeEvent::Interrupted)));
            }
            assert!(batch.next().is_none());
        }
    }

    fn test_registration(
        cancel: &CancellationToken,
    ) -> (Arc<Registration>, RegistrationPart, RegistrationPart) {
        let registration = Arc::new(Registration {
            pending: Arc::new(Mutex::new(BTreeMap::from([(
                "operation".into(),
                cancel.clone(),
            )]))),
            id: "operation".into(),
            removed: AtomicBool::new(false),
        });
        let completion = Arc::new(RegistrationCompletion {
            registration: registration.clone(),
            remaining: AtomicUsize::new(2),
        });
        (
            registration,
            RegistrationPart(completion.clone()),
            RegistrationPart(completion),
        )
    }

    #[tokio::test]
    async fn provider_failure_is_not_repeated_when_agent_cleanup_fails() {
        let cancel = CancellationToken::new();
        let (_, agent_part, forward_part) = test_registration(&cancel);
        let (events_tx, events_rx) = mpsc::channel(2);
        let (json_tx, mut json_rx) = mpsc::channel(4);
        let agent = tokio::spawn(async move {
            let _guard = agent_part;
            events_tx
                .send(RealtimeAgentOutput::Provider(
                    RealtimeEvent::ProviderError {
                        code: Some("rate_limit_exceeded".into()),
                        message: "private detail".into(),
                    },
                ))
                .await
                .unwrap();
            events_tx
                .send(RealtimeAgentOutput::AgentTurnCompleted {
                    turn_id: "t".into(),
                })
                .await
                .unwrap();
            Err(("provider_error", "cleanup failed"))
        });
        forward_realtime_events(
            events_rx,
            agent,
            json_tx,
            json!({}),
            json!({}),
            "session".into(),
            "operation".into(),
            cancel.child_token(),
            cancel.child_token(),
            forward_part,
        )
        .await;
        let error: Value = serde_json::from_str(&json_rx.recv().await.unwrap()).unwrap();
        assert_eq!(error["type"], "error");
        assert_eq!(error["kind"], "provider_error");
        assert!(!error.to_string().contains("private detail"));
        let closed: Value = serde_json::from_str(&json_rx.recv().await.unwrap()).unwrap();
        assert_eq!(closed["type"], "closed");
        assert_eq!(closed["reason"], "failed");
        assert!(json_rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn forwarder_drains_events_and_terminal_after_agent_cleanup_cancels_its_token() {
        for failed in [false, true] {
            let (events_tx, events_rx) = mpsc::channel(4);
            let (json_tx, mut json_rx) = mpsc::channel(1);
            json_tx.send("occupied".into()).await.unwrap();
            let operation_cancel = CancellationToken::new();
            let agent_cancel = operation_cancel.child_token();
            let forward_cancel = operation_cancel.child_token();
            let (registration, agent_registration, forward_registration) =
                test_registration(&operation_cancel);
            let runner_cancel = agent_cancel.clone();
            let agent = tokio::spawn(async move {
                let _registration = agent_registration;
                events_tx
                    .send(RealtimeAgentOutput::AgentResponseStarted {
                        turn_id: "turn".into(),
                    })
                    .await
                    .unwrap();
                events_tx
                    .send(RealtimeAgentOutput::AgentTurnCompleted {
                        turn_id: "turn".into(),
                    })
                    .await
                    .unwrap();
                // Harness cancels this token on both successful and failed
                // exits, even while the consumer's bounded queue is full.
                runner_cancel.cancel();
                drop(events_tx);
                if failed {
                    Err(("realtime_connection", "fixture failed"))
                } else {
                    Ok("completed".into())
                }
            });
            let forwarder = tokio::spawn(forward_realtime_events(
                events_rx,
                agent,
                json_tx,
                json!({"type":"session_ready"}),
                json!({}),
                "session".into(),
                "operation".into(),
                agent_cancel.clone(),
                forward_cancel.clone(),
                forward_registration,
            ));
            tokio::time::timeout(Duration::from_secs(2), agent_cancel.cancelled())
                .await
                .unwrap();
            assert!(!forward_cancel.is_cancelled());
            assert!(registration
                .pending
                .lock()
                .unwrap()
                .contains_key("operation"));
            assert_eq!(json_rx.recv().await.as_deref(), Some("occupied"));
            let mut delivered = Vec::new();
            while let Some(raw) = tokio::time::timeout(Duration::from_secs(2), json_rx.recv())
                .await
                .unwrap()
            {
                let event: Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(event["sessionId"], "session");
                assert_eq!(event["operationId"], "operation");
                delivered.push(event);
            }
            forwarder.await.unwrap();
            assert!(!registration
                .pending
                .lock()
                .unwrap()
                .contains_key("operation"));
            let kinds: Vec<_> = delivered
                .iter()
                .map(|event| event["type"].as_str().unwrap())
                .collect();
            if failed {
                assert_eq!(
                    kinds,
                    [
                        "agent_response_started",
                        "agent_turn_completed",
                        "error",
                        "closed"
                    ]
                );
                assert_eq!(delivered[2]["kind"], "realtime_connection");
                assert_eq!(delivered[2]["message"], "fixture failed");
                assert_eq!(delivered[3]["reason"], "failed");
            } else {
                assert_eq!(
                    kinds,
                    ["agent_response_started", "agent_turn_completed", "closed"]
                );
                assert_eq!(delivered[2]["reason"], "completed");
            }
        }
    }

    #[tokio::test]
    async fn cancelled_or_dropped_consumer_never_waits_for_agent_cleanup() {
        for cause in ["explicit", "consumer", "operation"] {
            let (events_tx, events_rx) = mpsc::channel(2);
            let (json_tx, json_rx) = mpsc::channel(1);
            json_tx.send("occupied".into()).await.unwrap();
            events_tx
                .send(RealtimeAgentOutput::AgentResponseStarted {
                    turn_id: "turn".into(),
                })
                .await
                .unwrap();
            drop(events_tx);
            let operation_cancel = CancellationToken::new();
            let agent_cancel = operation_cancel.child_token();
            let forward_cancel = operation_cancel.child_token();
            let (registration, agent_registration, forward_registration) =
                test_registration(&operation_cancel);
            let (release, cleanup) = tokio::sync::oneshot::channel::<()>();
            let agent = tokio::spawn(async move {
                let _registration = agent_registration;
                let _ = cleanup.await;
                Ok("completed".into())
            });
            let forwarder = tokio::spawn(forward_realtime_events(
                events_rx,
                agent,
                json_tx,
                json!({}),
                json!({}),
                "session".into(),
                "operation".into(),
                agent_cancel.clone(),
                forward_cancel.clone(),
                forward_registration,
            ));
            tokio::task::yield_now().await;
            assert!(!forwarder.is_finished());
            match cause {
                "consumer" => drop(json_rx),
                "operation" => operation_cancel.cancel(),
                _ => forward_cancel.cancel(),
            }
            tokio::time::timeout(Duration::from_secs(2), forwarder)
                .await
                .unwrap()
                .unwrap();
            assert!(agent_cancel.is_cancelled());
            assert!(
                registration
                    .pending
                    .lock()
                    .unwrap()
                    .contains_key("operation"),
                "protected Agent cleanup still owns the operation"
            );
            release.send(()).unwrap();
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let still_registered = registration
                        .pending
                        .lock()
                        .unwrap()
                        .contains_key("operation");
                    if !still_registered {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn operation_can_cancel_a_full_forwarder_after_agent_cleanup_finishes() {
        let (events_tx, events_rx) = mpsc::channel(1);
        let (json_tx, _json_rx) = mpsc::channel(1);
        json_tx.send("occupied".into()).await.unwrap();
        events_tx
            .send(RealtimeAgentOutput::AgentTurnCompleted {
                turn_id: "turn".into(),
            })
            .await
            .unwrap();
        let operation_cancel = CancellationToken::new();
        let agent_cancel = operation_cancel.child_token();
        let forward_cancel = operation_cancel.child_token();
        let (registration, agent_registration, forward_registration) =
            test_registration(&operation_cancel);
        let completed = Arc::new(Completion::default());
        let completed_by_agent = completed.clone();
        let agent = tokio::spawn(async move {
            let _completion = CompletionGuard(completed_by_agent);
            let _registration = agent_registration;
            drop(events_tx);
            Ok("completed".into())
        });
        let forwarder = tokio::spawn(forward_realtime_events(
            events_rx,
            agent,
            json_tx,
            json!({}),
            json!({}),
            "session".into(),
            "operation".into(),
            agent_cancel,
            forward_cancel,
            forward_registration,
        ));
        tokio::time::timeout(Duration::from_secs(2), completed.wait())
            .await
            .unwrap();
        assert!(!forwarder.is_finished());
        let registered_cancel = registration
            .pending
            .lock()
            .unwrap()
            .get("operation")
            .unwrap()
            .clone();
        registered_cancel.cancel();
        tokio::time::timeout(Duration::from_secs(2), forwarder)
            .await
            .unwrap()
            .unwrap();
        assert!(!registration
            .pending
            .lock()
            .unwrap()
            .contains_key("operation"));
    }

    #[tokio::test]
    async fn slow_realtime_json_consumer_keeps_event_order() {
        let (output, mut input) = mpsc::channel(1);
        output.send("first".into()).await.unwrap();
        let cancel = CancellationToken::new();
        let producer =
            tokio::spawn(
                async move { send_realtime_json(&output, "second".into(), &cancel).await },
            );
        tokio::task::yield_now().await;
        assert!(!producer.is_finished());
        assert_eq!(input.recv().await.as_deref(), Some("first"));
        assert_eq!(input.recv().await.as_deref(), Some("second"));
        assert!(producer.await.unwrap());
    }

    #[tokio::test]
    async fn blocked_realtime_json_producer_is_cancellable() {
        let (output, mut input) = mpsc::channel(1);
        output.send("first".into()).await.unwrap();
        let cancel = CancellationToken::new();
        let task_cancel = cancel.clone();
        let producer = tokio::spawn(async move {
            send_realtime_json(&output, "second".into(), &task_cancel).await
        });
        tokio::task::yield_now().await;
        assert!(!producer.is_finished());
        cancel.cancel();
        assert!(
            !tokio::time::timeout(std::time::Duration::from_secs(2), producer)
                .await
                .unwrap()
                .unwrap()
        );
        assert_eq!(input.recv().await.as_deref(), Some("first"));
        assert!(input.recv().await.is_none());
    }

    #[test]
    fn only_local_agent_output_can_emit_agent_lifecycle_events() {
        let ready = json!({"type":"session_ready"});
        for name in ["agent_response_started", "agent_turn_completed"] {
            assert_eq!(
                canonical_agent_event(
                    RealtimeAgentOutput::Provider(RealtimeEvent::ProviderEvent {
                        name: name.into(),
                        native: json!({"type":name,"turnId":"forged"}),
                    }),
                    &ready
                )
                .unwrap(),
                None
            );
        }
        assert_eq!(
            canonical_agent_event(
                RealtimeAgentOutput::AgentTurnCompleted {
                    turn_id: "agent-1".into()
                },
                &ready
            )
            .unwrap(),
            Some(json!({"type":"agent_turn_completed","turnId":"agent-1"}))
        );
    }
    fn request(session_id: &str, profile_id: &str) -> AudioRequest {
        serde_json::from_value(json!({"operationId":"op","kind":"realtime","cloud":{"binding":"follow_session"},"session":{"sessionId":session_id,"profileId":profile_id,"accountScope":lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE}})).unwrap()
    }
    #[test]
    fn live_bot_approval_is_an_exact_constraint_not_a_session_override() {
        let host = AudioProviderHost::test_empty();
        let account = lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE;
        let mut payload = json!({
            "operationId": "approved-bot",
            "kind": "realtime",
            "interaction": "interruptible",
            "cloud": { "binding": "follow_session", "modelId": "gpt-realtime-2.1" },
            "expectedAgent": {
                "sessionId": "current-session",
                "profileId": "current-profile",
                "accountScope": account
            }
        });
        let mut approved = host.parse(&payload.to_string()).unwrap();
        bind_session(&mut approved, &prepared()).unwrap();
        for field in ["sessionId", "profileId", "accountScope"] {
            let mut changed = payload.clone();
            changed["expectedAgent"][field] = json!("different");
            let mut request = host.parse(&changed.to_string()).unwrap();
            assert!(bind_session(&mut request, &prepared()).is_err());
        }
        for mode in ["turn_based", "isolated", "chat_voice"] {
            let mut changed = payload.clone();
            changed["interaction"] = json!(mode);
            assert!(host.parse(&changed.to_string()).is_err());
        }
        let mut missing = payload.clone();
        missing["cloud"]["modelId"] = Value::Null;
        assert!(host.parse(&missing.to_string()).is_err());
        payload["cloud"]["binding"] = json!("explicit_profile");
        assert!(host.parse(&payload.to_string()).is_err());
    }

    #[tokio::test]
    async fn chat_recording_uses_only_the_confirmed_audio_and_question() {
        let transport = Arc::new(crate::tests::NativeWireCapture::default());
        let host = AudioProviderHost::test_with_transport(transport.clone(), Some("fixture"));
        let mut context = prepared();
        context.session_profile_name = "openai".into();
        context.profile_name = Some("openai".into());
        context.instructions = "PRIVATE_PROJECT".into();
        let req=host.parse(&json!({"operationId":"one","kind":"realtime","interaction":"chat_voice",
            "question":"describe","cloud":{"binding":"explicit_profile","profileId":"openai","modelId":"gpt-audio-1.5"}}).to_string()).unwrap();
        let (lane, mut events) = chat_reply::start(&host, req, context, ()).await.unwrap();
        let ready: Value = serde_json::from_str(&events.recv().await.unwrap()).unwrap();
        assert_eq!(ready["type"], "session_ready");
        lane.send_audio(vec![0; 3200]).unwrap();
        lane.commit_input().unwrap();
        let next = tokio::time::timeout(Duration::from_secs(3), events.recv())
            .await
            .unwrap()
            .unwrap();
        let delta: Value = serde_json::from_str(&next).unwrap();
        assert_eq!(delta["audioBase64"], "AQI=", "{delta}");
        lane.close().await.unwrap();
        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].0.ends_with("/chat/completions"));
        let body: Value = serde_json::from_slice(&sent[0].1).unwrap();
        assert!(!body.to_string().contains("PRIVATE_PROJECT"));
        assert_eq!(body["messages"][0]["content"][1]["text"], "describe");
        assert_eq!(body["audio"]["format"], "pcm16");
    }
    pub(super) fn prepared() -> orchestrator::RealtimeAgentContext {
        orchestrator::RealtimeAgentContext {
            session_id: "current-session".into(),
            attachment_id: None,
            profile_name: Some("current-profile".into()),
            session_profile_name: "current-profile".into(),
            audio_profile_name: "current-profile".into(),
            account_scope: Some(lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE.into()),
            conversation_mode: lingxi_core::host::session_context::SessionModeSnapshot {
                session_id: "current-session".into(),
                mode: lingxi_core::host::session_context::ConversationMode::Code,
            },
            conversation_profile_epoch: 0,
            instructions: String::new(),
            history: vec![],
            tools: vec![],
        }
    }
    #[tokio::test]
    async fn isolated_sessions_exchange_pcm_and_end_turns_without_agent_work() {
        use futures::{channel::mpsc as wire, StreamExt};
        use sdk::protocol::{ProviderProfile, Region, Secret};
        struct Echo(Arc<Mutex<Vec<String>>>, bool, bool);
        struct EchoSink(
            wire::UnboundedSender<Result<RealtimeFrame, RealtimeError>>,
            Arc<Mutex<Vec<String>>>,
            bool,
            bool,
        );
        #[async_trait::async_trait]
        impl RealtimeSink for EchoSink {
            async fn ping(&mut self, _: Bytes) -> Result<(), RealtimeError> {
                Ok(())
            }
            fn abort(&mut self) {}
            async fn close(&mut self, _: RealtimeClose) -> Result<(), RealtimeError> {
                Ok(())
            }
            async fn send(&mut self, frame: RealtimeFrame) -> Result<(), RealtimeError> {
                let RealtimeFrame::Text(bytes) = frame else {
                    panic!("unexpected binary frame")
                };
                let value: Value = serde_json::from_slice(&bytes).unwrap();
                let kind = value["type"].as_str().unwrap();
                self.1.lock().unwrap().push(kind.to_string());
                if kind == "session.update" {
                    assert!(value["session"].get("instructions").is_none());
                    assert!(value["session"].get("tools").is_none());
                    self.0
                        .unbounded_send(Ok(RealtimeFrame::text(
                            json!({"type":"session.updated","session":{}}).to_string(),
                        )))
                        .unwrap();
                }
                if kind == "response.cancel" {
                    for event in [
                        json!({"type":"response.audio.delta","delta":"CQI=","item_id":"stale"}),
                        if self.3 {
                            json!({"type":"response.done","response":{"id":"response-1","status":"failed",
                                "status_details":{"error":{"code":"insufficient_quota"}}}})
                        } else {
                            json!({"type":"response.done","response":{"id":"response-1","status":"cancelled"}})
                        },
                    ] {
                        self.0
                            .unbounded_send(Ok(RealtimeFrame::text(event.to_string())))
                            .unwrap();
                    }
                }
                if kind == "response.create" {
                    for event in [
                        json!({"type":"response.created","response":{"id":"response-1"}}),
                        json!({"type":"response.audio.delta","delta":"BwA=","item_id":"item-1"}),
                        json!({"type":"response.done","response":{"id":"response-1","status":"completed"}}),
                    ] {
                        if self.2
                            && event["type"] == "response.done"
                            && !self
                                .1
                                .lock()
                                .unwrap()
                                .iter()
                                .any(|k| k == "response.cancel")
                        {
                            continue;
                        }
                        self.0
                            .unbounded_send(Ok(RealtimeFrame::text(event.to_string())))
                            .unwrap();
                    }
                }
                Ok(())
            }
        }
        #[async_trait::async_trait]
        impl RealtimeTransport for Echo {
            async fn connect(
                &self,
                req: RealtimeConnectRequest,
            ) -> Result<RealtimeConnection, RealtimeError> {
                if req.endpoint.contains("aliyuncs.com") {
                    assert!(req.endpoint.starts_with("wss://ws-override."));
                }
                let (tx, rx) = wire::unbounded();
                tx.unbounded_send(Ok(RealtimeFrame::text(
                    json!({"type":"session.created","session":{}}).to_string(),
                )))
                .unwrap();
                Ok(RealtimeConnection {
                    outbound: Box::new(EchoSink(tx, self.0.clone(), self.1, self.2)),
                    inbound: rx.boxed(),
                })
            }
        }
        for (duplex, reject_cancel) in [(false, false), (true, false), (true, true)] {
            for (vendor, url) in [
                ("zhipu", "https://open.bigmodel.cn/api/paas/v4"),
                ("qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
            ] {
                let profile:ProviderProfile=serde_json::from_value(json!({"profile_name":"fixture","provider_id":vendor,"base_url":url,
                "auth":"api_key","protocol":"open_ai_chat","models":[],"extra":{"workspace_id":"ws-test"}})).unwrap();
                let snapshot = sdk::LlmClientBuilder::new(&[profile])
                    .unwrap()
                    .with_region(Region::International)
                    .build()
                    .unwrap()
                    .snapshot();
                let sent = Arc::new(Mutex::new(vec![]));
                let connected = connect_isolated_audio_in(
                    &snapshot,
                    &sdk::audio::AudioRoute::new("fixture", "test"),
                    AudioRealtimeConfig::default(),
                    Secret::new("test".into()),
                    Arc::new(Echo(sent.clone(), duplex, reject_cancel)),
                    RealtimeLimits::default(),
                    Some("ws-override"),
                )
                .await
                .unwrap();
                let driver = tokio::spawn(connected.driver.run());
                let (tx, inputs) = mpsc::channel(8);
                let (output, mut rx) = mpsc::channel(16);
                let cancel = CancellationToken::new();
                let run = IsolatedRun {
                    control: connected.control,
                    events: connected.events,
                    inputs,
                    output,
                    cancel: cancel.clone(),
                };
                let task =
                    tokio::spawn(async move { run_isolated(run, &connected.model, duplex).await });
                let ready = json!({"type":"session_ready"});
                tokio::time::timeout(Duration::from_secs(5), async {
                    assert_eq!(
                        canonical_agent_event(rx.recv().await.unwrap(), &ready)
                            .unwrap()
                            .unwrap(),
                        ready
                    );
                    for turn in 0..2 {
                        if duplex {
                            let mut data = 4000i16.to_le_bytes().repeat(1600);
                            data.extend(vec![0u8; 19200]);
                            tx.send(RealtimeAgentInput::Provider(RealtimeInput::Audio {
                                data: data.into(),
                                format: connected.input_format.clone(),
                            }))
                            .await
                            .unwrap();
                            if turn == 1 {
                                if reject_cancel {
                                    for expected in ["interrupted", "error"] {
                                        let event =
                                            canonical_agent_event(rx.recv().await.unwrap(), &ready)
                                                .unwrap()
                                                .unwrap();
                                        assert_eq!(event["type"], expected);
                                        if expected == "error" {
                                            assert_eq!(event["reasonCode"], "quota_exhausted");
                                        }
                                    }
                                    return;
                                }
                                for expected in ["interrupted", "agent_turn_completed"] {
                                    assert_eq!(
                                        canonical_agent_event(rx.recv().await.unwrap(), &ready)
                                            .unwrap()
                                            .unwrap()["type"],
                                        expected
                                    );
                                }
                            }
                        } else {
                            for input in [
                                RealtimeInput::Audio {
                                    data: Bytes::from_static(&[1, 0]),
                                    format: connected.input_format.clone(),
                                },
                                RealtimeInput::CommitAudio,
                                RealtimeInput::ContinueResponse,
                            ] {
                                tx.send(RealtimeAgentInput::Provider(input)).await.unwrap();
                            }
                        }
                        for kind in [
                            "agent_response_started",
                            "turn_started",
                            "audio_delta",
                            "turn_completed",
                            "agent_turn_completed",
                        ] {
                            let event = canonical_agent_event(rx.recv().await.unwrap(), &ready)
                                .unwrap()
                                .unwrap();
                            assert_eq!(event["type"], kind);
                            if kind == "audio_delta" {
                                assert_eq!(event["sampleRateHz"], 24000);
                                assert_eq!(event["audioBase64"], "BwA=");
                                if duplex && turn == 0 {
                                    break;
                                }
                            }
                        }
                    }
                })
                .await
                .unwrap();
                cancel.cancel();
                assert_eq!(task.await.unwrap().is_err(), reject_cancel);
                driver.abort();
                assert_eq!(
                    sent.lock()
                        .unwrap()
                        .iter()
                        .filter(|kind| kind.as_str() == "response.create")
                        .count(),
                    if reject_cancel { 1 } else { 2 }
                );
            }
        }
    }

    #[test]
    fn only_independent_calls_skip_agent_projection() {
        let mut input = request("current-session", "openai-chatgpt");
        for interaction in [None, Some("turn_based"), Some("chat_voice")] {
            input.interaction = interaction.map(str::to_owned);
            assert!(!standalone_request(&input));
        }
        for interaction in ["interruptible", "isolated"] {
            input.interaction = Some(interaction.to_owned());
            assert!(standalone_request(&input));
        }
        input.cloud.binding = "explicit_profile".into();
        input.interaction = Some("turn_based".into());
        assert!(standalone_request(&input));
        input.interaction = Some("chat_voice".into());
        assert!(!standalone_request(&input));
    }

    #[test]
    fn independent_call_requires_the_current_authoritative_binding() {
        let mut call = request("s", "openai-chatgpt");
        call.interaction = Some("interruptible".into());
        let unbound = Some(lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE);
        assert!(bind_identity(&mut call, "other", Some("openai-chatgpt"), unbound).is_err());
        assert!(bind_identity(&mut call, "s", Some("openai"), unbound).is_err());
        call.session = None;
        bind_identity(&mut call, "s", Some("openai-chatgpt"), unbound).unwrap();
        assert_eq!(requested_audio_profile(&call).unwrap(), "openai-chatgpt");
        assert_eq!(call.session.unwrap().session_id, "s");
    }

    #[test]
    fn realtime_start_reports_the_phase_without_disclosing_transport_details() {
        for (error, kind) in [
            (
                RealtimeError::Transport {
                    message: "PRIVATE_OFFER".into(),
                },
                "realtime_connection",
            ),
            (
                RealtimeError::InvalidConfig {
                    message: "PRIVATE_VOICE".into(),
                },
                "realtime_configuration",
            ),
        ] {
            let result = connection_failure(error);
            assert_eq!(result["error"]["kind"], kind);
            assert!(!result.to_string().contains("PRIVATE"));
        }
    }

    #[test]
    fn stale_session_or_profile_is_rejected_before_rebinding() {
        let mut old = request("old-session", "current-profile");
        assert!(bind_session(&mut old, &prepared()).is_err());
        assert_eq!(old.session.unwrap().session_id, "old-session");
        let mut old = request("current-session", "old-profile");
        assert!(bind_session(&mut old, &prepared()).is_err());
        let mut current = request("current-session", "current-profile");
        bind_session(&mut current, &prepared()).unwrap();
        assert_eq!(
            requested_audio_profile(&current).unwrap(),
            "current-profile"
        );
        assert_eq!(current.session.unwrap().profile_id, "current-profile");
    }
    #[test]
    fn explicit_audio_override_keeps_its_profile_but_rejects_changed_agent_session() {
        let mut current = request("current-session", "current-profile");
        current.cloud.binding = "explicit_profile".into();
        current.cloud.profile_id = Some("audio-profile".into());
        bind_session(&mut current, &prepared()).unwrap();
        assert_eq!(current.cloud.profile_id.as_deref(), Some("audio-profile"));
        assert_eq!(requested_audio_profile(&current).unwrap(), "audio-profile");
        current.session.as_mut().unwrap().session_id = "old-session".into();
        assert!(bind_session(&mut current, &prepared()).is_err());
    }

    #[test]
    fn concrete_account_binding_survives_unbound_host_context_and_cannot_downgrade() {
        let scope = serde_json::to_string(&llm_runtime::accounts::AccountResourceScope {
            store_scope: "fixture-domain".into(),
            account_id: "b".into(),
            identity_generation: 4,
        })
        .unwrap();
        let mut bound = request("current-session", "account.b");
        bound.session.as_mut().unwrap().account_scope = scope.clone();
        bind_session(&mut bound, &prepared()).unwrap();
        assert_eq!(bound.session.as_ref().unwrap().account_scope, scope);
        // The logical binding selects the policy pool; concrete identity is
        // checked by its shared resolver before provider dispatch.
        assert_eq!(
            bound.session.as_ref().unwrap().profile_id,
            "current-profile"
        );
        let mut concrete = prepared();
        concrete.profile_name = Some("account.b".into());
        concrete.account_scope = Some(scope.clone());
        let mut downgraded = request("current-session", "account.b");
        assert!(bind_session(&mut downgraded, &concrete).is_err());
        let mut wrong_identity = request("current-session", "account.a");
        wrong_identity.session.as_mut().unwrap().account_scope = scope.clone();
        assert!(bind_session(&mut wrong_identity, &prepared()).is_err());
        let mut same = request("current-session", "account.b");
        same.session.as_mut().unwrap().account_scope = scope;
        bind_session(&mut same, &concrete).unwrap();
    }

    #[test]
    fn quota_events_are_immediate_and_do_not_expose_provider_diagnostics() {
        for (code, is_quota) in [
            ("insufficient_quota", true),
            ("quota_exhausted", true),
            ("rate_limit_exceeded", false),
        ] {
            let event = RealtimeEvent::ProviderError {
                code: Some(code.into()),
                message: "private account diagnostic".into(),
            };
            let output = canonical_event(event, &Value::Null).unwrap().unwrap();
            assert_eq!(output["reasonCode"] == "quota_exhausted", is_quota);
            assert!(!output.to_string().contains("private"));
        }
        assert!(!quota_error(None, "429 rate limit"));
        assert!(quota_error(
            None,
            "native realtime provider failed: exceeded your current quota"
        ));
    }

    #[test]
    fn pcm_event_is_raw_and_carries_provider_rate() {
        let event = canonical_event(
            RealtimeEvent::AudioDelta {
                data: Bytes::from_static(&[0, 255, 1, 128]),
                format: RealtimeAudioFormat::Pcm16 {
                    sample_rate_hz: 24000,
                },
                item_id: Some("item-1".into()),
            },
            &Value::Null,
        )
        .unwrap()
        .unwrap();
        assert_eq!(event["audioBase64"], "AP8BgA==");
        assert_eq!(event["sampleRateHz"], 24000);
        assert_eq!(event["itemId"], "item-1");
    }
    #[test]
    fn generated_text_is_not_a_second_transcript_and_truncation_is_not_guessed() {
        assert!(canonical_event(
            RealtimeEvent::TextDelta {
                text: "duplicate".into(),
                item_id: None,
                final_chunk: true
            },
            &Value::Null
        )
        .unwrap()
        .is_none());
        assert!(format_json(&RealtimeAudioFormat::G711MuLaw).is_err());
    }
    #[test]
    fn transcript_completion_and_usage_keep_native_identity() {
        let event = canonical_event(
            RealtimeEvent::Transcript {
                direction: RealtimeTranscriptDirection::Output,
                update: RealtimeTranscriptUpdate::Replace,
                text: "heard text".into(),
                item_id: Some("item".into()),
                turn_id: Some("turn".into()),
                final_chunk: true,
            },
            &Value::Null,
        )
        .unwrap()
        .unwrap();
        assert_eq!(event["role"], "assistant");
        assert_eq!(event["final"], true);
        let event = canonical_event(
            RealtimeEvent::Usage {
                turn_id: Some("turn".into()),
                input_tokens: Some(3),
                output_tokens: Some(4),
                total_tokens: Some(7),
                native: json!({"input_tokens":3}),
            },
            &Value::Null,
        )
        .unwrap()
        .unwrap();
        assert_eq!(event["turnId"], "turn");
        assert_eq!(event["totalTokens"], 7);
    }
}

fn bind_session(
    request: &mut AudioRequest,
    prepared: &orchestrator::RealtimeAgentContext,
) -> Result<(), Value> {
    // The bridge discards any client-supplied session. Check the approved
    // identity against the live orchestrator before resolving credentials.
    if request.expected_agent.as_ref().is_some_and(|expected| {
        expected.session_id != prepared.session_id
            || Some(&expected.profile_id) != prepared.profile_name.as_ref()
            || Some(&expected.account_scope) != prepared.account_scope.as_ref()
    }) {
        return Err(failure("stale_session", "approved live Agent changed"));
    }
    bind_identity(
        request,
        &prepared.session_id,
        prepared.profile_name.as_deref(),
        prepared.account_scope.as_deref(),
    )
}

fn bind_identity(
    request: &mut AudioRequest,
    session_id: &str,
    profile: Option<&str>,
    account_scope: Option<&str>,
) -> Result<(), Value> {
    if request
        .session
        .as_ref()
        .is_some_and(|supplied| supplied.session_id != session_id)
    {
        return Err(failure(
            "stale_session",
            "Agent session changed before native realtime admission",
        ));
    }
    if request.cloud.binding != "follow_session" {
        return Ok(());
    }
    let profile = profile
        .filter(|profile| !profile.trim().is_empty())
        .ok_or_else(|| {
            failure(
                "needs_configuration",
                "native realtime requires the current session provider profile",
            )
        })?;
    let prepared_scope = account_scope.ok_or_else(|| {
        failure(
            "needs_configuration",
            "native realtime requires the current session account context",
        )
    })?;
    let intent = lingxi_core::host::provider_accounts::UNBOUND_ACCOUNT_SCOPE;
    let scope = if let Some(supplied) = &request.session {
        if prepared_scope != intent {
            if supplied.account_scope != prepared_scope || supplied.profile_id != profile {
                return Err(failure(
                    "stale_session",
                    "native realtime account binding changed",
                ));
            }
        } else if supplied.account_scope == intent {
            if supplied.profile_id != profile {
                return Err(failure(
                    "stale_session",
                    "Agent audio profile changed before native realtime admission",
                ));
            }
        } else if let Ok(identity) = serde_json::from_str::<
            llm_runtime::accounts::AccountResourceScope,
        >(&supplied.account_scope)
        {
            if supplied.profile_id != format!("account.{}", identity.account_id) {
                return Err(failure(
                    "stale_session",
                    "native realtime account identity does not match its profile",
                ));
            }
        } else if !supplied.account_scope.starts_with("explicit-service.")
            || supplied.profile_id != profile
        {
            return Err(failure(
                "stale_session",
                "native realtime account scope is invalid",
            ));
        }
        supplied.account_scope.clone()
    } else {
        prepared_scope.to_owned()
    };
    // The original Host binding chooses the eligible pool. A concrete supplied
    // resource scope is retained and checked by the shared resolver before I/O.
    request.session = Some(SessionContext {
        session_id: session_id.to_owned(),
        profile_id: profile.to_owned(),
        account_scope: scope,
    });
    Ok(())
}
