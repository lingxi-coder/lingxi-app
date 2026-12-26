//! Private host-to-child JSONL transport for a single isolated Local App task.
//!
//! This endpoint is never exposed to a renderer. Credentials/configuration enter
//! only through bounded stdin; stdout contains a small typed protocol, never
//! debug formatting of configuration, provider errors, thought or chat history.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cost::{
    CostCalculator, ModelRef as CostModelRef, PricingCatalog, ProviderId as CostProviderId,
};
use harness_runtime::desktop::app_invocation::{
    checkpoint_app_chat, prepare_app_config, validate_app_chat_tools, AppChatCleanupReceipt,
    AppChatProfile, AppInvocationIdentity, AppInvocationProfile, DEFAULT_MAX_TURNS,
    DEFAULT_TIMEOUT_MS, MAX_MAX_TURNS, MAX_TIMEOUT_MS,
};
use harness_runtime::desktop::{
    DesktopConfig, DesktopRuntime, DesktopSessionShutdownReport, SharedCredentialStack,
};
use lingxi_core::host::permission_gate::{PermissionDecision, PermissionGate};
use lingxi_core::host::{CostSnapshot, OrchestratorHandle, OutputStream};
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use lingxi_core::types::{ContentBlock, ConversationMessage, MessageId, ToolUseId};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_util::sync::CancellationToken;
use tool_api::ask_user_question::AskUserQuestionExchange;
use tool_api::{SessionToolGrantLease, SessionToolPolicy};

const PROTOCOL_VERSION: u32 = 1;
const MAX_START_BYTES: usize = 116 * 1024 * 1024;
const MAX_CONTROL_BYTES: usize = 512 * 1024;
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_PROMPT_BYTES: usize = 256 * 1024;
const MAX_SCHEMA_BYTES: usize = 64 * 1024;
const CANCELLED: u8 = 1;
const INTERRUPTED: u8 = 2;
const INVALID_CONTROL: u8 = 3;
const TIMED_OUT: u8 = 4;
const CLEANUP_NOT_REQUIRED: u8 = 0;
const CLEANUP_UNCONFIRMED: u8 = 1;
const CLEANUP_COMPLETE: u8 = 2;
// The Harness shutdown barrier has an eight-second internal budget. Keep its
// cancellation owner alive through that barrier; the parent grants extra pipe
// and process-exit headroom before resorting to signals.
const CANCEL_DRAIN_BUDGET: Duration = Duration::from_secs(10);

/// Versioned private stdin start payload. These fields are resolved by the
/// trusted host, not accepted from `window.localApp.agent.run` unchanged.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartRequest {
    #[serde(rename = "type")]
    kind: StartKind,
    pub protocol_version: u32,
    pub run_id: String,
    pub app_id: String,
    pub version_id: String,
    pub invocation_id: String,
    pub cwd: PathBuf,
    pub config_home: PathBuf,
    #[serde(default)]
    pub global_config_path: Option<PathBuf>,
    pub model: String,
    #[serde(default)]
    pub provider_profiles: Option<BTreeMap<String, Value>>,
    #[serde(default)]
    pub routing: Option<Value>,
    #[serde(default)]
    pub credentials: Value,
    pub tool_policy: SessionToolPolicy,
    #[serde(default)]
    pub mcp_configs: Vec<mcp::McpServerConfig>,
    pub input: local_app::v2::agent::Input,
    #[serde(default)]
    pub app_chat: Option<AppChatProfile>,
    #[serde(default)]
    pub skill_source_directory: PathBuf,
    pub release_revision: u64,
    #[serde(default)]
    pub skill_specs: Vec<local_app::v2::AgentSkill>,
    #[serde(default)]
    pub granted_skills: Vec<String>,
    #[serde(default)]
    pub release_files: Vec<local_app::v2::ReleaseFile>,
    pub model_capabilities: AgentModelCapabilities,
    #[serde(default = "default_max_turns")]
    pub max_turns: u32,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentModelCapabilities {
    pub vision: bool,
    pub structured_output: bool,
}
fn default_max_turns() -> u32 {
    DEFAULT_MAX_TURNS
}
fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

/// Catalog output is host-only: configurations may carry sensitive headers.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogRequest {
    #[serde(rename = "type")]
    kind: CatalogKind,
    pub protocol_version: u32,
    pub cwd: PathBuf,
    pub config_home: PathBuf,
    #[serde(default)]
    pub global_config_path: Option<PathBuf>,
    #[serde(default)]
    pub credentials: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum StartKind {
    Start,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum CatalogKind {
    Catalog,
}
enum InitialRequest {
    Start(StartRequest),
    Catalog(CatalogRequest),
}

fn parse_initial(bytes: &[u8]) -> Result<InitialRequest, &'static str> {
    #[derive(Deserialize)]
    struct Header {
        #[serde(rename = "type")]
        kind: String,
    }
    // Electron writes the compact type field first. Use that prefix only
    // for dispatch. The strict typed parse still validates the entire frame.
    let header;
    let kind = if bytes.starts_with(br#"{"type":"start","#) {
        "start"
    } else if bytes.starts_with(br#"{"type":"catalog","#) {
        "catalog"
    } else {
        header = serde_json::from_slice::<Header>(bytes).map_err(|_| "invalid_start")?;
        header.kind.as_str()
    };
    // Parse directly from source rather than serde's internally-tagged enum
    // buffer, which cannot preserve RawValue JSON schemas (including UTF-16).
    match kind {
        "start" => serde_json::from_slice(bytes)
            .map(InitialRequest::Start)
            .map_err(|_| "invalid_start"),
        "catalog" => serde_json::from_slice(bytes)
            .map(InitialRequest::Catalog)
            .map_err(|_| "invalid_start"),
        _ => Err("invalid_start"),
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Control {
    Cancel,
    #[serde(rename_all = "camelCase")]
    PermissionResponse {
        request_id: u64,
        approved: bool,
    },
    #[serde(rename_all = "camelCase")]
    QuestionResponse {
        request_id: u64,
        answers: Vec<QuestionAnswer>,
    },
    #[serde(rename_all = "camelCase")]
    QuestionCancel {
        request_id: u64,
    },
    CredentialUpdate {
        credentials: Value,
    },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct QuestionAnswer {
    question: String,
    answer: String,
}

/// Reads up to one bounded JSONL frame without ever allocating an unbounded line.
async fn read_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    limit: usize,
) -> Result<Option<Vec<u8>>, &'static str> {
    let mut bytes = Vec::new();
    loop {
        let buffer = reader.fill_buf().await.map_err(|_| "stdin_read_failed")?;
        if buffer.is_empty() {
            return if bytes.is_empty() {
                Ok(None)
            } else {
                Err("truncated_frame")
            };
        }
        let count = buffer
            .iter()
            .position(|b| *b == b'\n')
            .map_or(buffer.len(), |n| n + 1);
        if bytes.len().saturating_add(count) > limit + 1 {
            return Err("frame_too_large");
        }
        let complete = buffer[count - 1] == b'\n';
        bytes.extend_from_slice(&buffer[..count]);
        reader.consume(count);
        if complete {
            bytes.pop();
            if bytes.last() == Some(&b'\r') {
                bytes.pop();
            }
            if bytes.is_empty() {
                return Err("empty_frame");
            }
            return Ok(Some(bytes));
        }
    }
}

struct WriterState {
    output: Box<dyn AsyncWrite + Send + Unpin>,
    sequence: u64,
    terminal: bool,
    last_text_notice: Option<std::time::Instant>,
}
struct EventSink {
    run_id: String,
    state: Mutex<WriterState>,
    cancel: CancellationToken,
}
impl EventSink {
    fn new(
        run_id: String,
        output: impl AsyncWrite + Send + Unpin + 'static,
        cancel: CancellationToken,
    ) -> Self {
        Self {
            run_id,
            state: Mutex::new(WriterState {
                output: Box::new(output),
                sequence: 0,
                terminal: false,
                last_text_notice: None,
            }),
            cancel,
        }
    }
    async fn emit(&self, mut event: Value) {
        let mut state = self.state.lock().await;
        if state.terminal {
            return;
        }
        // AppOutput has already accumulated every byte for the terminal result.
        // The private desktop consumer uses these frames only for progress.
        // Reset on every other event so a phase transition is always delivered.
        if event["type"] == "text" {
            let now = std::time::Instant::now();
            if state
                .last_text_notice
                .is_some_and(|last| now.duration_since(last) < Duration::from_millis(250))
            {
                return;
            }
            state.last_text_notice = Some(now);
        } else {
            state.last_text_notice = None;
        }
        state.sequence += 1;
        event["protocolVersion"] = json!(PROTOCOL_VERSION);
        event["runId"] = json!(self.run_id);
        event["sequence"] = json!(state.sequence);
        let is_terminal = event["type"] == "finished";
        let Ok(mut bytes) = serde_json::to_vec(&event) else {
            self.cancel.cancel();
            return;
        };
        // The catalog has its own bounded host-only result path below.
        if bytes.len() > MAX_OUTPUT_BYTES {
            self.cancel.cancel();
            return;
        }
        bytes.push(b'\n');
        if state.output.write_all(&bytes).await.is_err() || state.output.flush().await.is_err() {
            self.cancel.cancel();
        }
        state.terminal = is_terminal;
    }
    async fn fail(&self, code: &'static str, message: &'static str) {
        self.emit(
            json!({"type":"finished","status":"failed","cleanupStatus":"not_required","error":{"code":code,"message":message}}),
        )
        .await;
    }
}

struct AccountCredentialState {
    data_root: PathBuf,
    credentials: std::sync::Weak<secret::CredentialManager>,
    catalog: harness_runtime::desktop::FusionCatalogRegistry,
    snapshot: Option<lingxi_core::host::provider_accounts::AccountSnapshot>,
}

struct AccountTokenRequester {
    sink: Arc<EventSink>,
}
#[async_trait]
impl client::adapter::ClientEventSink for AccountTokenRequester {
    async fn emit(&self, event: client::protocol::events::ClientEvent) {
        if let client::protocol::events::ClientEvent::ProviderAccountRefreshRequested {
            account_id,
            identity_generation,
            credential_revision,
        } = event
        {
            self.sink
                .emit(json!({"type":"credential_required","accountId":account_id,
                "identityGeneration":identity_generation,"credentialRevision":credential_revision}))
                .await;
        }
    }
}

struct InteractionState {
    next_id: AtomicU64,
    permissions: Mutex<HashMap<u64, oneshot::Sender<bool>>>,
    questions: Mutex<HashMap<u64, AskUserQuestionExchange>>,
    lease: Mutex<Option<SessionToolGrantLease>>,
    skill_scope: Mutex<Option<harness_runtime::app_agent_skills::SkillScope>>,
    tool_cleanup_failed: Arc<AtomicBool>,
    cleanup_receipt: Mutex<Option<AppChatCleanupReceipt>>,
    account_credentials: Mutex<Option<AccountCredentialState>>,
    reason: AtomicU8,
    cleanup: AtomicU8,
    cancel: CancellationToken,
    sink: Arc<EventSink>,
}
impl InteractionState {
    fn new(sink: Arc<EventSink>, cancel: CancellationToken) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            permissions: Mutex::new(HashMap::new()),
            questions: Mutex::new(HashMap::new()),
            lease: Mutex::new(None),
            skill_scope: Mutex::new(None),
            tool_cleanup_failed: Arc::new(AtomicBool::new(false)),
            cleanup_receipt: Mutex::new(None),
            account_credentials: Mutex::new(None),
            reason: AtomicU8::new(0),
            cleanup: AtomicU8::new(CLEANUP_NOT_REQUIRED),
            cancel,
            sink,
        }
    }
    async fn cancel(&self, reason: u8) {
        let _ = self
            .reason
            .compare_exchange(0, reason, Ordering::AcqRel, Ordering::Acquire);
        self.revoke_tool_authority().await;
        self.cancel.cancel();
    }

    async fn revoke_tool_authority(&self) {
        if let Some(lease) = self.lease.lock().await.as_ref() {
            lease.revoke();
        }
        self.permissions.lock().await.clear();
        self.questions.lock().await.clear();
    }

    fn cleanup_status(&self) -> &'static str {
        match self.cleanup.load(Ordering::Acquire) {
            CLEANUP_NOT_REQUIRED => "not_required",
            CLEANUP_COMPLETE => "complete",
            _ => "unconfirmed",
        }
    }
}
#[async_trait]
impl PermissionGate for InteractionState {
    async fn has_pending_request(&self) -> bool {
        !self.permissions.lock().await.is_empty()
    }
    async fn check(&self, name: &str, input: &Utf16JsonProjection) -> PermissionDecision {
        // This internal validator cannot create external effects and is not a user grant.
        if name == orchestrator::structured_output::STRUCTURED_OUTPUT_TOOL_NAME {
            return PermissionDecision::Allow;
        }
        if self.cancel.is_cancelled() {
            return denied();
        }
        let Ok(input) = input.try_to_serde_value_with_array_budget(100_000) else {
            return denied();
        };
        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.permissions.lock().await.insert(request_id, sender);
        self.sink
            .emit(json!({"type":"permission","requestId":request_id,"toolName":name,"input":input}))
            .await;
        let approved = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => false,
            answer = receiver => answer.unwrap_or(false),
        };
        self.permissions.lock().await.remove(&request_id);
        if approved && !self.cancel.is_cancelled() {
            PermissionDecision::Allow
        } else {
            denied()
        }
    }
}
fn denied() -> PermissionDecision {
    PermissionDecision::Deny {
        reason: "The Local App tool request was not approved.".into(),
    }
}

fn runtime_build_error_code(error: harness_runtime::desktop::BuildError) -> &'static str {
    // Schema diagnostics may include user schema fragments. Classify the typed
    // failure without formatting it across the application boundary.
    match error {
        harness_runtime::desktop::BuildError::StructuredOutputSchema(_) => "invalid_schema",
        harness_runtime::desktop::BuildError::AppInvocation(
            harness_runtime::desktop::app_invocation::AppInvocationError::ChatUnsupportedTool,
        ) => "chat_tool_unsupported",
        harness_runtime::desktop::BuildError::AppInvocation(
            harness_runtime::desktop::app_invocation::AppInvocationError::ChatTranscriptUnavailable,
        ) => "chat_transcript_unavailable",
        _ => "runtime_initialization_failed",
    }
}

struct NoPermissionSink;
#[async_trait]
impl client::adapter::PermissionRequestSink for NoPermissionSink {
    async fn emit_request(&self, _: client::protocol::permission::PermissionRequest) {}
}

struct AppOutput {
    sink: Arc<EventSink>,
    text: Mutex<String>,
    current_assistant_text: Mutex<String>,
    last_assistant_text: Mutex<String>,
    assistant_message_id: Mutex<Option<String>>,
    error: AtomicU8,
    cost_baseline: Mutex<Option<CostSnapshot>>,
    completed_model_turns: AtomicU32,
}
#[async_trait]
impl OutputStream for AppOutput {
    fn wants_forwarded_subagent_messages(&self) -> bool {
        false
    }

    async fn emit_text(&self, text: &Utf16JsonProjection) {
        let Some(text) = text.string_at("") else {
            return;
        };
        let mut accumulated = self.text.lock().await;
        if accumulated.len().saturating_add(text.len()) > MAX_OUTPUT_BYTES / 2 {
            self.error.store(1, Ordering::Release);
            self.sink.cancel.cancel();
            return;
        }
        accumulated.push_str(text);
        drop(accumulated);
        let mut current = self.current_assistant_text.lock().await;
        if current.len().saturating_add(text.len()) > MAX_OUTPUT_BYTES / 2 {
            self.error.store(1, Ordering::Release);
            self.sink.cancel.cancel();
            return;
        }
        current.push_str(text);
        drop(current);
        self.sink.emit(json!({"type":"text","delta":text})).await;
    }
    async fn emit_tool_call(&self, id: &ToolUseId, tool: &str, _: &Utf16JsonProjection) {
        self.sink
            .emit(json!({"type":"tool_started","toolCallId":id.to_string(),"tool":tool}))
            .await;
    }
    async fn emit_tool_result(
        &self,
        id: &ToolUseId,
        tool: &str,
        _: &Utf16JsonProjection,
        _: &Utf16JsonProjection,
        _: Option<&Utf16JsonProjection>,
    ) {
        self.sink
            .emit(json!({"type":"tool_finished","toolCallId":id.to_string(),"tool":tool}))
            .await;
    }
    async fn emit_end_turn(&self, _: &str, cost: &CostSnapshot) {
        let completed = self.completed_model_turns.fetch_add(1, Ordering::AcqRel) + 1;
        self.sink
            .emit(json!({"type":"progress","phase":"thinking","completedModelTurns":completed}))
            .await;
        let baseline = self.cost_baseline.lock().await.clone().unwrap_or_default();
        self.sink
            .emit(json!({"type":"usage","usage":usage(cost, &baseline, completed)}))
            .await;
    }
    async fn emit_terminal_api_error(&self, _: Option<u16>, _: &str, _: &str) {
        self.error.store(2, Ordering::Release);
    }
    async fn emit_assistant_message_identity(&self, message_id: &lingxi_core::types::MessageId) {
        *self.assistant_message_id.lock().await = Some(message_id.to_string());
        let text = {
            let mut current = self.current_assistant_text.lock().await;
            std::mem::take(&mut *current)
        };
        *self.last_assistant_text.lock().await = text;
    }
}
fn usage(cost: &CostSnapshot, baseline: &CostSnapshot, turns: u32) -> Value {
    let input = cost.input_tokens.saturating_sub(baseline.input_tokens);
    let output = cost.output_tokens.saturating_sub(baseline.output_tokens);
    let amount = (cost.total_usd - baseline.total_usd).max(0.0);
    let mut value = serde_json::Map::new();
    value.insert("inputTokens".into(), json!(input));
    value.insert("outputTokens".into(), json!(output));
    value.insert("turns".into(), json!(turns));
    value.insert("costEstimated".into(), json!(!cost.unknown_models));
    if !cost.unknown_models {
        value.insert("costUsd".into(), json!(amount));
    }
    Value::Object(value)
}

fn side_query_usage(usage: &cost::Usage, turns: Option<u32>, model: &str, profile: &str) -> Value {
    let mut value = serde_json::Map::new();
    value.insert("inputTokens".into(), json!(usage.tokens.input));
    value.insert("outputTokens".into(), json!(usage.tokens.output));
    if let Some(turns) = turns {
        value.insert("turns".into(), json!(turns));
    }
    let provider = CostProviderId::Custom {
        name: profile.to_owned(),
    };
    let reference = CostModelRef {
        provider,
        model: model.to_owned(),
    };
    let pricing = PricingCatalog::builtin_reference();
    if let Ok((rate, _)) = pricing.resolve(&reference) {
        let nanos = CostCalculator::calculate_nano_usd(usage, &rate);
        value.insert("costUsd".into(), json!(nanos as f64 / 1_000_000_000.0));
        value.insert("costEstimated".into(), json!(true));
    }
    Value::Object(value)
}

fn credentials(value: Value) -> Result<crate::boot::CredentialEnvelope, &'static str> {
    let value = if value.is_null() { json!({}) } else { value };
    let bytes = serde_json::to_vec(&value).map_err(|_| "invalid_credentials")?;
    crate::boot::read_credential_envelope(&mut std::io::Cursor::new(bytes))
        .map_err(|_| "invalid_credentials")
}

fn validate_agent_input(input: &local_app::v2::agent::Input) -> Result<(), &'static str> {
    fn has_only_local_schema_references(value: &Value) -> bool {
        match value {
            Value::Object(fields) => fields.iter().all(|(key, value)| {
                if matches!(key.as_str(), "$ref" | "$dynamicRef" | "$recursiveRef") {
                    value
                        .as_str()
                        .is_some_and(|reference| reference.starts_with('#'))
                } else {
                    has_only_local_schema_references(value)
                }
            }),
            Value::Array(values) => values.iter().all(has_only_local_schema_references),
            _ => true,
        }
    }
    local_app::v2::agent::validate_input(input).map_err(|_| "invalid_input")?;
    if input.prompt.len() > MAX_PROMPT_BYTES {
        return Err("invalid_input");
    }
    if input.output_schema.as_ref().is_some_and(|schema| {
        serde_json::to_vec(schema).map_or(true, |bytes| bytes.len() > MAX_SCHEMA_BYTES)
            || !has_only_local_schema_references(schema)
    }) {
        return Err("invalid_schema");
    }
    Ok(())
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}
fn valid_app_id(id: &str) -> bool {
    // Match the AppLibrary identifier contract before using it as a path segment.
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}
fn validate_start(request: &StartRequest) -> Result<(), &'static str> {
    if request.protocol_version != PROTOCOL_VERSION {
        return Err("protocol_version");
    }
    if ![
        &request.run_id,
        &request.app_id,
        &request.version_id,
        &request.invocation_id,
    ]
    .into_iter()
    .all(|id| valid_id(id))
        || !valid_app_id(&request.app_id)
    {
        return Err("invalid_identity");
    }
    validate_paths(
        &request.cwd,
        &request.config_home,
        request.global_config_path.as_deref(),
    )?;
    if request.model.is_empty()
        || request.model.len() > 256
        || request.model.chars().any(char::is_control)
    {
        return Err("invalid_model");
    }
    if request.max_turns == 0
        || request.timeout_ms == 0
        || request.max_turns > MAX_MAX_TURNS
        || request.timeout_ms > MAX_TIMEOUT_MS
    {
        return Err("invalid_limits");
    }
    validate_agent_input(&request.input)?;
    if request
        .app_chat
        .as_ref()
        .is_some_and(|chat| chat.native_message_id().is_err())
    {
        return Err("invalid_chat");
    }
    if request
        .input
        .max_turns
        .is_some_and(|turns| turns > request.max_turns)
        || request
            .input
            .timeout_ms
            .is_some_and(|timeout| timeout > request.timeout_ms)
    {
        return Err("invalid_limits");
    }
    if (!request.input.tools.is_empty() || request.input.output_schema.is_some())
        && !request.model_capabilities.structured_output
    {
        return Err("model_structured_output_unsupported");
    }
    if request.release_revision == 0
        || !request.skill_source_directory.is_absolute()
        || request.skill_specs.len() > 128
        || request.granted_skills.len() > 128
        || request.release_files.len() > 20_000
    {
        return Err("invalid_skills");
    }
    // AppLibrary resolves config-home aliases before returning release paths.
    // Resolve only this trusted anchor: canonicalizing the expected release
    // itself would also authorize a symlink into another app or outside home.
    let expected_source = std::fs::canonicalize(&request.config_home)
        .map_err(|_| "invalid_skills")?
        .join("local-apps/v2/apps")
        .join(&request.app_id)
        .join("releases")
        .join(request.release_revision.to_string())
        .join("source");
    if request.skill_source_directory != expected_source {
        return Err("invalid_skills");
    }
    if !request.input.skills.iter().all(|id| {
        request.granted_skills.contains(id)
            && request.skill_specs.iter().any(|skill| skill.id == *id)
    }) {
        return Err("invalid_skills");
    }
    let source_metadata =
        std::fs::symlink_metadata(&request.skill_source_directory).map_err(|_| "invalid_skills")?;
    if source_metadata.file_type().is_symlink()
        || !source_metadata.is_dir()
        || std::fs::canonicalize(&request.skill_source_directory).map_err(|_| "invalid_skills")?
            != expected_source
    {
        return Err("invalid_skills");
    }
    if request.mcp_configs.len() > 128 {
        return Err("invalid_mcp_config");
    }
    if request
        .skill_specs
        .iter()
        .map(|skill| &skill.id)
        .collect::<std::collections::HashSet<_>>()
        .len()
        != request.skill_specs.len()
        || request
            .granted_skills
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != request.granted_skills.len()
    {
        return Err("invalid_skills");
    }
    Ok(())
}
fn validate_paths(
    cwd: &std::path::Path,
    home: &std::path::Path,
    global: Option<&std::path::Path>,
) -> Result<(), &'static str> {
    if !cwd.is_absolute() || !home.is_absolute() || global.is_some_and(|p| !p.is_absolute()) {
        return Err("invalid_directories");
    }
    Ok(())
}

/// Set process-wide configuration ownership once, before any runtime/settings read.
fn set_config_owner(
    home: &std::path::Path,
    global: Option<&std::path::Path>,
) -> Result<(), &'static str> {
    migrations::global_config::set_config_home_override(home.to_path_buf())
        .map_err(|_| "config_owner_conflict")?;
    lingxi_core::settings::loader::set_user_settings_path_override(home.join("settings.json"))
        .map_err(|_| "config_owner_conflict")?;
    if let Some(path) = global {
        migrations::global_config::set_global_config_path_override(path.to_path_buf())
            .map_err(|_| "config_owner_conflict")?;
    }
    Ok(())
}

async fn apply_account_credentials(
    context: &mut AccountCredentialState,
    snapshot: lingxi_core::host::provider_accounts::AccountSnapshot,
    mut values: BTreeMap<String, secret::AccountCredential>,
) -> Result<(), &'static str> {
    crate::provider_accounts::validate_injection(Some(&snapshot), &values)
        .map_err(|_| "invalid_credentials")?;
    if let Some(current) = &context.snapshot {
        if current.store_scope != snapshot.store_scope {
            return Err("invalid_credentials");
        }
        if current.config_revision > snapshot.config_revision {
            return Err("stale_credentials");
        }
    }
    let root = context.data_root.clone();
    let expected = snapshot.clone();
    tokio::task::spawn_blocking(move || {
        crate::provider_accounts::validate_current_snapshot(&root, &expected)
    })
    .await
    .map_err(|_| "credential_storage_unavailable")?
    .map_err(|error| {
        if error == "account configuration changed" {
            "stale_credentials"
        } else {
            "invalid_credentials"
        }
    })?;
    let credentials = context
        .credentials
        .upgrade()
        .ok_or("credential_storage_unavailable")?;
    crate::provider_accounts::validate_credential_revisions(&credentials, &snapshot, &values)
        .await
        .map_err(|error| {
            if error == "stale account credential revision" {
                "stale_credentials"
            } else {
                "invalid_credentials"
            }
        })?;
    // Validate the entire batch before touching the cache. Tombstones also
    // suppress native fallback for removed or temporarily unavailable accounts.
    if let Some(previous) = &context.snapshot {
        for account in &previous.accounts {
            if !snapshot
                .accounts
                .iter()
                .any(|next| next.credential_ref == account.credential_ref)
            {
                credentials
                    .set_account_credential_ephemeral(&account.credential_ref, None)
                    .await
                    .map_err(|_| "credential_storage_unavailable")?;
            }
        }
    }
    for account in &snapshot.accounts {
        credentials
            .set_account_credential_ephemeral(
                &account.credential_ref,
                values.remove(&account.account_id),
            )
            .await
            .map_err(|_| "credential_storage_unavailable")?;
    }
    context
        .catalog
        .refresh_provider_accounts(snapshot.clone())
        .map_err(|_| "invalid_credentials")?;
    context.snapshot = Some(snapshot);
    Ok(())
}

async fn update_credentials(
    state: &InteractionState,
    envelope: crate::boot::CredentialEnvelope,
) -> Result<(), &'static str> {
    if let Some(snapshot) = envelope.provider_accounts {
        let mut context = state.account_credentials.lock().await;
        apply_account_credentials(
            context.as_mut().ok_or("credential_storage_unavailable")?,
            snapshot,
            envelope.provider_account_credentials,
        )
        .await?;
    } else if !envelope.provider_account_credentials.is_empty() {
        return Err("invalid_credentials");
    }
    Ok(())
}

async fn credential_stack(
    config: &DesktopConfig,
    envelope: crate::boot::CredentialEnvelope,
    state: &Arc<InteractionState>,
) -> Result<SharedCredentialStack, &'static str> {
    let account_home = envelope
        .provider_account_home
        .clone()
        .unwrap_or_else(|| config.lingxi_home.clone());
    if !account_home.is_absolute() {
        return Err("invalid_directories");
    }
    // MCP OAuth retains the trusted host vault. Provider credentials are a
    // separate in-memory manager seeded only with the bounded parent envelope.
    let mut shared = harness_runtime::desktop::build_shared_credential_stack_with_policy(
        &config.lingxi_home,
        false,
        lingxi_core::host::CredentialStoragePolicy::NativeOrMemory,
    )
    .await
    .map_err(|_| "credential_storage_unavailable")?;
    shared.credentials = Arc::new(secret::CredentialManager::new(
        Arc::new(lingxi_core::host::InMemorySecureStorage::new()),
        shared.clock.clone(),
        shared.http.clone(),
    ));
    let mut context = AccountCredentialState {
        data_root: account_home.clone(),
        credentials: Arc::downgrade(&shared.credentials),
        catalog: shared.catalog_registry.clone(),
        snapshot: None,
    };
    shared.provider_account_home = Some(account_home.clone());
    if let Some(snapshot) = envelope.provider_accounts {
        apply_account_credentials(
            &mut context,
            snapshot.clone(),
            envelope.provider_account_credentials,
        )
        .await?;
        shared.provider_accounts = Some(snapshot);
    }
    shared
        .credentials
        .set_account_credential_refresher(Arc::new(
            crate::provider_accounts::BrokerAccountRefresher {
                data_root: account_home,
                credentials: Arc::downgrade(&shared.credentials),
                sink: Arc::new(AccountTokenRequester {
                    sink: state.sink.clone(),
                }),
                locks: Default::default(),
            },
        ));
    *state.account_credentials.lock().await = Some(context);
    Ok(shared)
}

fn base_config(
    cwd: PathBuf,
    config_home: PathBuf,
    model: String,
    providers: Option<BTreeMap<String, Value>>,
    routing: Option<Value>,
    gate: Arc<InteractionState>,
) -> DesktopConfig {
    let mut config = DesktopConfig::default();
    config.cwd = cwd;
    config.lingxi_home = config_home;
    config.default_model = model;
    config.provider_profiles = providers;
    config.routing = routing;
    config.api_base = crate::boot::resolve_api_base();
    config.isolated_credential_storage = true;
    config.credential_storage_policy = lingxi_core::host::CredentialStoragePolicy::NativeOrMemory;
    config.injected_permission_gate = Some(gate);
    config.host_workspace_trusted = Some(true);
    // Catalog assembly must register the same host-question tool as a run.
    // A real run replaces this unused catalog channel with its question pump.
    let (question_tx, _) = mpsc::channel(1);
    config.ask_user_question_tx = Some(question_tx);
    config
}

async fn pump_controls<R: AsyncBufRead + Unpin>(mut reader: R, state: Arc<InteractionState>) {
    loop {
        let frame = tokio::select! {
            _ = state.cancel.cancelled() => break,
            frame = read_frame(&mut reader, MAX_CONTROL_BYTES) => frame,
        };
        let control = match frame {
            Ok(Some(bytes)) => match serde_json::from_slice::<Control>(&bytes) {
                Ok(c) => c,
                Err(_) => {
                    state.cancel(INVALID_CONTROL).await;
                    break;
                }
            },
            Ok(None) => {
                state.cancel(INTERRUPTED).await;
                break;
            }
            Err(_) => {
                state.cancel(INVALID_CONTROL).await;
                break;
            }
        };
        match control {
            Control::Cancel => {
                state.cancel(CANCELLED).await;
                break;
            }
            Control::PermissionResponse {
                request_id,
                approved,
            } => {
                if let Some(sender) = state.permissions.lock().await.remove(&request_id) {
                    let _ = sender.send(approved);
                }
            }
            Control::QuestionResponse {
                request_id,
                answers,
            } => {
                if let Some(exchange) = state.questions.lock().await.remove(&request_id) {
                    // The trusted host may supply free text, but must answer the
                    // actual questions exactly once rather than inject new keys.
                    if answers.len() == exchange.questions.len()
                        && exchange.questions.iter().zip(&answers).all(|(q, a)| {
                            q.question.string_at("") == Some(a.question.as_str())
                                && a.answer.len() <= 64 * 1024
                        })
                    {
                        let _ = exchange.resp_tx.send(
                            answers
                                .into_iter()
                                .map(|a| (a.question.into(), a.answer.into()))
                                .collect(),
                        );
                    }
                }
            }
            Control::QuestionCancel { request_id } => {
                state.questions.lock().await.remove(&request_id);
            }
            Control::CredentialUpdate { credentials: value } => {
                let result = match credentials(value) {
                    Ok(envelope) => update_credentials(&state, envelope).await,
                    Err(error) => Err(error),
                };
                if result.is_err_and(|error| error != "stale_credentials") {
                    state.cancel(INVALID_CONTROL).await;
                    break;
                }
            }
        }
    }
}

async fn pump_questions(
    mut receiver: mpsc::Receiver<AskUserQuestionExchange>,
    state: Arc<InteractionState>,
) {
    loop {
        let exchange = tokio::select! { _ = state.cancel.cancelled() => break, e = receiver.recv() => match e { Some(e) => e, None => break } };
        let request_id = state.next_id.fetch_add(1, Ordering::Relaxed);
        let questions: Vec<_> = exchange.questions.iter().map(|q| json!({
            "question":q.question.string_at("").unwrap_or_default(),"header":q.header.string_at("").unwrap_or_default(),"multi_select":q.multi_select,
            "options":q.options.iter().map(|o| json!({"label":o.label.string_at("").unwrap_or_default(),"description":o.description.string_at("").unwrap_or_default()})).collect::<Vec<_>>()
        })).collect();
        state.questions.lock().await.insert(request_id, exchange);
        state
            .sink
            .emit(json!({"type":"question","requestId":request_id,"questions":questions}))
            .await;
    }
}

async fn execute(
    request: StartRequest,
    state: Arc<InteractionState>,
    output: Arc<AppOutput>,
) -> Result<Value, &'static str> {
    // A scope may be removed only after the same native owner confirms that
    // no tool, materializer or child can still use it. Cancellation can drop
    // this waiter; mark that interval unconfirmed before awaiting removal.
    let result = execute_inner(request, state.clone(), output).await;
    let confirmed = state.cleanup.load(Ordering::Acquire);
    if confirmed != CLEANUP_UNCONFIRMED {
        let mut scope = state.skill_scope.lock().await;
        if let Some(owned) = scope.as_mut() {
            state.cleanup.store(CLEANUP_UNCONFIRMED, Ordering::Release);
            owned
                .cleanup_after_tools_drained()
                .await
                .map_err(|_| "tool_cleanup_incomplete")?;
            scope.take();
            state.cleanup.store(confirmed, Ordering::Release);
        }
    }
    if state.cleanup.load(Ordering::Acquire) != CLEANUP_UNCONFIRMED {
        if let Some(receipt) = state.cleanup_receipt.lock().await.as_ref() {
            let confirmed = state.cleanup.swap(CLEANUP_UNCONFIRMED, Ordering::AcqRel);
            receipt.publish_after_cleanup().await?;
            state.cleanup.store(confirmed, Ordering::Release);
        }
    }
    result
}

async fn execute_inner(
    request: StartRequest,
    state: Arc<InteractionState>,
    output: Arc<AppOutput>,
) -> Result<Value, &'static str> {
    let prepared = harness_runtime::app_agent_input::prepare(&request.input)
        .await
        .map_err(|error| {
            if error == "attachment_type_unsupported" {
                "attachment_type_unsupported"
            } else {
                "invalid_attachments"
            }
        })?;
    let uses_vision = prepared.uses_vision;
    if uses_vision && !request.model_capabilities.vision {
        return Err("model_vision_unsupported");
    }
    if request.app_chat.is_none()
        && request.input.tools.is_empty()
        && request.input.skills.is_empty()
    {
        return execute_side_query(request, prepared.blocks, state).await;
    }
    // A cancelled waiter can leave materialization's blocking owner alive too.
    // Only the completed join below establishes that it no longer owns writes.
    state.cleanup.store(CLEANUP_UNCONFIRMED, Ordering::Release);
    let materialization = harness_runtime::app_agent_skills::materialize(
        &request.skill_source_directory,
        &request.cwd,
        &request.skill_specs,
        &request.release_files,
        &request.input.skills,
        state.cancel.clone(),
    )
    .await;
    let materialization = match materialization {
        Ok(materialized) => materialized,
        Err(error) => {
            let (code, scope) = error.into_parts();
            if scope.is_some() {
                *state.skill_scope.lock().await = scope;
                return Err("tool_cleanup_incomplete");
            }
            if code == "skill_cleanup_incomplete" {
                return Err("tool_cleanup_incomplete");
            }
            state.cleanup.store(CLEANUP_NOT_REQUIRED, Ordering::Release);
            return Err("invalid_skills");
        }
    };
    let skill_instructions = if let Some(materialized) = materialization {
        let (instructions, scope) = materialized.into_parts();
        *state.skill_scope.lock().await = Some(scope);
        Some(instructions)
    } else {
        None
    };
    state.cleanup.store(CLEANUP_NOT_REQUIRED, Ordering::Release);
    let envelope = credentials(request.credentials.clone())?;
    let mut config = base_config(
        request.cwd.clone(),
        request.config_home.clone(),
        request.model.clone(),
        request.provider_profiles.clone(),
        request.routing.clone(),
        state.clone(),
    );
    config.cli_mcp_servers = request.mcp_configs.clone();
    config.json_schema = request
        .input
        .output_schema
        .as_ref()
        .map(|schema| {
            serde_json::to_string(schema)
                .map_err(|_| "invalid_schema")
                .and_then(|encoded| {
                    Utf16JsonProjection::parse(&encoded).map_err(|_| "invalid_schema")
                })
        })
        .transpose()?;
    let schema_required = config.json_schema.is_some();
    let (question_tx, question_rx) = mpsc::channel(8);
    config.ask_user_question_tx = Some(question_tx);
    let expected_mcp_tools = request.tool_policy.mcp_tools.clone();
    let mut profile = AppInvocationProfile::new(
        AppInvocationIdentity {
            app_id: request.app_id.clone(),
            version_id: request.version_id.clone(),
            invocation_id: request.invocation_id.clone(),
        },
        request.tool_policy.clone(),
    );
    profile.max_turns = request.max_turns;
    profile.timeout_ms = request.timeout_ms;
    profile.app_chat = request.app_chat.clone();
    profile.skill_instructions = skill_instructions;
    profile.tool_cleanup_failed = Some(state.tool_cleanup_failed.clone());
    let receipt_identity = profile.identity.clone();
    config = prepare_app_config(config, profile).map_err(|_| "invalid_profile")?;
    if let Some(chat) = &request.app_chat {
        *state.cleanup_receipt.lock().await =
            Some(AppChatCleanupReceipt::open(&request.config_home, &receipt_identity, chat).await?);
    }
    config.session_tool_grant_lease = config
        .session_tool_grant_lease
        .take()
        .map(|lease| lease.with_owner_cancellation(state.cancel.clone()));
    *state.lease.lock().await = config.session_tool_grant_lease.clone();
    let shared = credential_stack(&config, envelope, &state).await?;
    // Construction can already own watchers, MCP children or queues. Dropping
    // its future is not evidence that those resources have stopped.
    state.cleanup.store(CLEANUP_UNCONFIRMED, Ordering::Release);
    let runtime = tokio::select! {
        biased;
        _ = state.cancel.cancelled() => return Err("cancelled"),
        result = Box::pin(harness_runtime::desktop::build_with_credential_stack(config, output.clone(), Arc::new(NoPermissionSink), shared)) => match result {
            Ok(runtime) => runtime,
            Err(error) => {
                // Typed profile/mount errors precede every runtime producer in
                // assembly. An awaited rejection owns no tool process; all
                // later construction errors stay unconfirmed.
                if matches!(&error, harness_runtime::desktop::BuildError::AppInvocation(_)) {
                    state.cleanup.store(CLEANUP_NOT_REQUIRED, Ordering::Release);
                }
                return Err(runtime_build_error_code(error));
            }
        },
    };
    if request.app_chat.is_some()
        && validate_app_chat_tools(&runtime, &request.tool_policy).is_err()
    {
        return complete_runtime_execution(
            Err("chat_tool_unsupported"),
            &state,
            runtime.session_lifecycle.shutdown_and_drain(),
        )
        .await;
    }
    let actual_mcp_tools = runtime.mcp_registry.tool_identity_catalog().await;
    if !expected_mcp_tools
        .iter()
        .all(|grant| actual_mcp_tools.contains(grant))
    {
        return complete_runtime_execution(
            Err("tool_changed"),
            &state,
            runtime.session_lifecycle.shutdown_and_drain(),
        )
        .await;
    }
    let result = execute_runtime(
        &runtime,
        &request.model,
        request.app_chat.as_ref(),
        prepared.blocks,
        uses_vision,
        schema_required,
        state.clone(),
        output,
        question_rx,
    )
    .await;
    let mut result = complete_runtime_execution(
        result,
        &state,
        runtime.session_lifecycle.shutdown_and_drain(),
    )
    .await?;
    if let Some(chat) = &request.app_chat {
        let assistant_id = result
            .get("messageId")
            .and_then(Value::as_str)
            .ok_or("invalid_result")?;
        let checkpoint = checkpoint_app_chat(&runtime, chat, assistant_id).await?;
        if state.cancel.is_cancelled() {
            return Err("cancelled");
        }
        result["chatCheckpoint"] =
            serde_json::to_value(checkpoint).map_err(|_| "invalid_result")?;
    }
    Ok(result)
}

/// A model EndTurn is only a candidate result. Do not publish it until every
/// owned tool/producer and durable queue has stopped. Await the Harness-owned
/// bounded barrier itself rather than dropping its future on another timeout.
async fn complete_runtime_execution<T>(
    candidate: Result<T, &'static str>,
    state: &InteractionState,
    shutdown: impl std::future::Future<Output = DesktopSessionShutdownReport>,
) -> Result<T, &'static str> {
    state.cleanup.store(CLEANUP_UNCONFIRMED, Ordering::Release);
    state.revoke_tool_authority().await;
    let report = shutdown.await;
    if !report.complete
        || !report.errors.is_empty()
        || state.tool_cleanup_failed.load(Ordering::Acquire)
    {
        return Err("tool_cleanup_incomplete");
    }
    state.cleanup.store(CLEANUP_COMPLETE, Ordering::Release);
    if state.cancel.is_cancelled() {
        return Err("cancelled");
    }
    candidate
}

async fn await_execution_with_cancel<T>(
    execution: impl std::future::Future<Output = Result<T, &'static str>>,
    state: &InteractionState,
    budget: Duration,
) -> Result<T, &'static str> {
    tokio::pin!(execution);
    tokio::select! {
        biased;
        result = &mut execution => result,
        _ = state.cancel.cancelled() => {
            match tokio::time::timeout(budget, &mut execution).await {
                Ok(result) => result,
                Err(_) if state.cleanup_status() == "unconfirmed" => Err("tool_cleanup_incomplete"),
                Err(_) => Err("cancelled"),
            }
        }
    }
}

fn execution_terminal(state: &InteractionState, result: Result<Value, &'static str>) -> Value {
    let mut event = match state.reason.load(Ordering::Acquire) {
        CANCELLED => json!({"type":"finished","status":"cancelled"}),
        INTERRUPTED => {
            json!({"type":"finished","status":"interrupted","error":{"code":"host_disconnected","message":"The host connection was interrupted."}})
        }
        TIMED_OUT => {
            json!({"type":"finished","status":"failed","error":{"code":"timeout","message":"The Agent task reached its time limit."}})
        }
        INVALID_CONTROL => {
            json!({"type":"finished","status":"failed","error":{"code":"invalid_control","message":"The host sent an invalid Agent control message."}})
        }
        _ => match result {
            Ok(event) => event,
            Err(code) => {
                json!({"type":"finished","status":"failed","error":{"code":code,"message":"The Agent task could not complete. Check the selected model, credentials and granted tools."}})
            }
        },
    };
    // This host-private fact is independent of the public cancellation outcome.
    // In particular, a dropped drain must never look like confirmed cleanup.
    event["cleanupStatus"] = json!(state.cleanup_status());
    event
}

async fn execute_side_query(
    request: StartRequest,
    blocks: Vec<ContentBlock>,
    state: Arc<InteractionState>,
) -> Result<Value, &'static str> {
    let Some((profile, model)) = request.model.split_once('/') else {
        return Err("invalid_model");
    };
    if profile.is_empty() || model.is_empty() {
        return Err("invalid_model");
    }
    let envelope = credentials(request.credentials.clone())?;
    let mut config = base_config(
        request.cwd.clone(),
        request.config_home.clone(),
        request.model.clone(),
        request.provider_profiles.clone(),
        request.routing.clone(),
        state.clone(),
    );
    config.cli_mcp_servers = request.mcp_configs.clone();
    config.routing = None;
    let shared = credential_stack(&config, envelope, &state).await?;
    state
        .sink
        .emit(json!({"type":"started","model":request.model}))
        .await;
    let message = user_message(blocks);
    let message_id = format!("msg_{}", uuid::Uuid::new_v4());
    let result = if let Some(schema) = request.input.output_schema.clone() {
        let query = harness_runtime::desktop::app_invocation::strict_side_query_request(
            model.to_owned(),
            Some(profile.to_owned()),
            vec![message],
            schema,
        );
        tokio::select! {
            biased;
            _ = state.cancel.cancelled() => return Err("cancelled"),
            result = harness_runtime::desktop::app_invocation::run_side_query_json_schema_accounted(config, shared, query) => {
                match result {
                    Ok(response) => {
                        let usage = side_query_usage(&response.usage, Some(1), model, profile);
                        state.sink.emit(json!({"type":"usage","usage":usage})).await;
                        if state.cancel.is_cancelled() { return Err("cancelled"); }
                        json!({"type":"finished","status":"succeeded","text":"","result":response.value,"messageId":message_id,"usage":usage})
                    }
                    Err(error) => {
                        if let Some(usage) = error.usage {
                            state.sink.emit(json!({"type":"usage","usage":side_query_usage(&usage, error.turns, model, profile)})).await;
                        }
                        return Err(error.code);
                    }
                }
            }
        }
    } else {
        let mut query = harness_runtime::desktop::app_invocation::side_query_request(
            model.to_owned(),
            Some(profile.to_owned()),
            vec![message],
            None,
        );
        query.max_tokens = Some(8192);
        query.max_retries = 0;
        query.thinking = Some(llm_runtime::model::thinking::ThinkingConfig::Disabled);
        tokio::select! {
            biased;
            _ = state.cancel.cancelled() => return Err("cancelled"),
            result = harness_runtime::desktop::app_invocation::run_side_query_accounted(config, shared, query) => {
                match result {
                    Ok(response) => {
                        if !response.tool_calls.is_empty() { return Err("model_tools_unsupported"); }
                        let text = response.text.and_then(|value| value.string_at("").map(str::to_owned)).ok_or("model_response_empty")?;
                        let usage = side_query_usage(&response.usage, Some(1), model, profile);
                        state.sink.emit(json!({"type":"usage","usage":usage})).await;
                        if state.cancel.is_cancelled() { return Err("cancelled"); }
                        json!({"type":"finished","status":"succeeded","text":text,"messageId":message_id,"usage":usage})
                    }
                    Err(error) => {
                        if let Some(usage) = error.usage {
                            state.sink.emit(json!({"type":"usage","usage":side_query_usage(&usage, error.turns, model, profile)})).await;
                        }
                        return Err(error.code);
                    }
                }
            }
        }
    };
    serde_json::to_vec(&result)
        .map_err(|_| "invalid_result")
        .and_then(|bytes| {
            if bytes.len() > MAX_OUTPUT_BYTES - 512 {
                Err("result_too_large")
            } else {
                Ok(result)
            }
        })
}

fn user_message(blocks: Vec<ContentBlock>) -> ConversationMessage {
    let mut message = ConversationMessage::user(MessageId::new(), String::new());
    if let ConversationMessage::User { content, .. } = &mut message {
        *content = blocks;
    }
    message
}

/// Preserve only the core's fixed Chat context failure classes. Provider
/// diagnostics must never become an App-visible code or message, and the
/// generic output callback must not erase a more precise typed failure.
fn check_runtime_turn_result(
    result: Result<orchestrator::conversation::TurnOutcome, orchestrator::error::OrchestratorError>,
    output_failed: bool,
    cancelled: bool,
) -> Result<(), &'static str> {
    use orchestrator::conversation::TurnOutcome;
    use orchestrator::error::OrchestratorError;
    if cancelled || matches!(&result, Ok(TurnOutcome::Cancelled)) {
        return Err("cancelled");
    }
    if let Err(OrchestratorError::ApiCall(llm_runtime::LlmError::InvalidRequest { message })) =
        &result
    {
        let code = match message.as_str() {
            "chat_context_unavailable" => Some("chat_context_unavailable"),
            "chat_context_compaction_unsupported" => Some("chat_context_compaction_unsupported"),
            "chat_context_limit_exceeded" => Some("chat_context_limit_exceeded"),
            "chat_context_budget_unknown" => Some("chat_context_budget_unknown"),
            "chat_context_authority_revoked" => Some("chat_context_authority_revoked"),
            _ => None,
        };
        if let Some(code) = code {
            return Err(code);
        }
    }
    if output_failed {
        return Err("model_execution_failed");
    }
    match result {
        Ok(TurnOutcome::EndTurn) => Ok(()),
        Ok(TurnOutcome::MaxTurns) => Err("turn_limit_exceeded"),
        Ok(TurnOutcome::Cancelled) => Err("cancelled"),
        Err(_) => Err("model_execution_failed"),
    }
}

async fn execute_runtime(
    runtime: &DesktopRuntime,
    model: &str,
    chat: Option<&AppChatProfile>,
    blocks: Vec<ContentBlock>,
    uses_vision: bool,
    schema_required: bool,
    state: Arc<InteractionState>,
    output: Arc<AppOutput>,
    question_rx: mpsc::Receiver<AskUserQuestionExchange>,
) -> Result<Value, &'static str> {
    let user_message_id = chat
        .map(AppChatProfile::native_message_id)
        .transpose()
        .map_err(|_| "invalid_chat")?;
    let listings = runtime.orchestrator.list_model_listings().await;
    let selected = listings
        .iter()
        .find(|row| {
            row.request_model == model
                || format!("{}/{}", row.provider_id, row.request_model) == model
        })
        .ok_or("model_unavailable")?;
    {
        let session = runtime.orchestrator.session();
        let session = session.lock().await;
        if (session.model != selected.request_model && session.model != model)
            || session
                .model_profile
                .as_deref()
                .is_some_and(|profile| profile != selected.provider_id)
        {
            return Err("model_selection_changed");
        }
    }
    if uses_vision && !selected.capabilities.vision {
        return Err("model_vision_unsupported");
    }
    if schema_required && !selected.capabilities.tools {
        return Err("model_structured_output_unsupported");
    }
    let questions = tokio::spawn(pump_questions(question_rx, state.clone()));
    state
        .sink
        .emit(json!({"type":"started","model":model}))
        .await;
    let content = serde_json::to_string(&blocks).map_err(|_| "invalid_attachments")?;
    let content = Utf16JsonProjection::parse(&content).map_err(|_| "invalid_attachments")?;
    let baseline = runtime.orchestrator.snapshot_cost().await;
    *output.cost_baseline.lock().await = Some(baseline.clone());
    let result = runtime
        .orchestrator
        .run_turn_streaming_with_cancel_projected_content(
            &content,
            state.cancel.clone(),
            user_message_id,
        )
        .await;
    questions.abort();
    state.questions.lock().await.clear();
    state.permissions.lock().await.clear();
    let usage = usage(
        &runtime.orchestrator.snapshot_cost().await,
        &baseline,
        output.completed_model_turns.load(Ordering::Acquire),
    );
    state.sink.emit(json!({"type":"usage","usage":usage})).await;
    check_runtime_turn_result(
        result,
        output.error.load(Ordering::Acquire) != 0,
        state.cancel.is_cancelled(),
    )?;
    let structured = runtime
        .structured_output_slot
        .as_ref()
        .and_then(|slot| slot.lock().ok()?.clone());
    if schema_required && structured.is_none() {
        return Err("structured_output_missing");
    }
    let result = structured
        .map(|value| value.try_to_serde_value_with_array_budget(100_000))
        .transpose()
        .map_err(|_| "result_too_large")?;
    if schema_required && result.as_ref().is_some_and(Value::is_null) {
        return Err("structured_output_not_representable");
    }
    let message_id = output
        .assistant_message_id
        .lock()
        .await
        .clone()
        .ok_or("assistant_message_identity_missing")?;
    let text = output.last_assistant_text.lock().await.clone();
    let mut terminal = json!({"type":"finished","status":"succeeded","text":text,"messageId":message_id,"usage":usage});
    if let Some(result) = result {
        terminal["result"] = result;
    }
    if let Some(chat) = chat {
        terminal["chatId"] = json!(chat.chat_id);
    }
    if serde_json::to_vec(&terminal)
        .map_err(|_| "invalid_result")?
        .len()
        > MAX_OUTPUT_BYTES - 512
    {
        return Err("result_too_large");
    }
    Ok(terminal)
}

// The native registry owns protocol defaults and exact credential slots. Keep
// this private catalog projection free of keys, owner settings and route guesses.
fn project_team_model_routes(
    models: Vec<lingxi_core::host::ModelListing>,
    mut routes: BTreeMap<(String, String), harness_runtime::desktop::team_process::TeamModelRoute>,
    snapshot: Option<&lingxi_core::host::provider_accounts::AccountSnapshot>,
) -> Result<Value, &'static str> {
    models
        .into_iter()
        .map(|model| {
            // The trusted Host already computed this projection using Broker
            // presence, account health, policy and model-specific entitlement.
            // Catalog envelopes intentionally carry no grant material.
            let can_select = snapshot.is_some_and(|snapshot| {
                snapshot.model_availability.iter().any(|availability| {
                    availability.execution_binding_id == model.provider_id
                        && availability.model_id == model.request_model
                        && availability.eligible_account_ids.iter().any(|id| {
                            snapshot
                                .accounts
                                .iter()
                                .any(|account| account.account_id == *id && account.enabled)
                        })
                })
            });
            let route = routes.remove(&(model.provider_id.clone(), model.request_model.clone()));
            let mut value =
                serde_json::to_value(model).map_err(|_| "catalog_serialization_failed")?;
            value["canSelect"] = json!(can_select);
            if let Some(route) = route {
                route
                    .validate_accounts()
                    .map_err(|_| "catalog_route_invalid")?;
                value["team_route"] =
                    serde_json::to_value(route).map_err(|_| "catalog_serialization_failed")?;
            }
            Ok(value)
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Value::Array)
}

fn isolate_team_catalog(config: &mut DesktopConfig) {
    config.cli_mcp_servers.clear();
    config.mcp_paths.clear();
    config.customization_gates = harness_runtime::desktop::CustomizationGates {
        safe_mode: true,
        bare: true,
    };
    config.session_persistence = false;
    config.disable_slash_commands = true;
    config.enable_automation_scheduler = false;
    config.local_apps = false;
    config.strict_mcp_config = true;
    config.connect_mcp_in_background = false;
    config.default_model_explicit = true;
    config.routing = None;
}

/// Model discovery runs without a task, any application identity or MCP servers.
pub async fn team_model_catalog() -> anyhow::Result<()> {
    std::panic::set_hook(Box::new(|_| {
        eprintln!("Model catalog unavailable.");
    }));
    platform_posix::http::prewarm_native_roots();
    let mut reader = BufReader::new(tokio::io::stdin());
    let bytes = read_frame(&mut reader, MAX_START_BYTES)
        .await
        .ok()
        .flatten()
        .ok_or_else(|| anyhow::anyhow!("Missing model catalog request"))?;
    // Deserialize only the metadata frame. No task start or control frame is legal here.
    let request: CatalogRequest = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("Invalid model catalog request"))?;
    tokio::time::timeout(Duration::from_secs(55), catalog(request, true))
        .await
        .map_err(|_| anyhow::anyhow!("Model catalog timed out"))?
        .map_err(anyhow::Error::msg)
}

async fn catalog(request: CatalogRequest, models_only: bool) -> Result<(), &'static str> {
    if request.protocol_version != PROTOCOL_VERSION {
        return Err("protocol_version");
    }
    validate_paths(
        &request.cwd,
        &request.config_home,
        request.global_config_path.as_deref(),
    )?;
    set_config_owner(&request.config_home, request.global_config_path.as_deref())?;
    std::env::set_current_dir(&request.cwd).map_err(|_| "invalid_directories")?;
    let resolved = crate::boot::resolve_desktop_config(&crate::boot::BridgeArgs {
        trusted_workspace: true,
        packaged_credential_stdin_only: true,
        session_config_home: Some(request.config_home.clone()),
        ..Default::default()
    })
    .map_err(|_| "provider_settings_unavailable")?;
    let cancel = CancellationToken::new();
    let sink = Arc::new(EventSink::new(
        String::new(),
        tokio::io::sink(),
        cancel.clone(),
    ));
    let state = Arc::new(InteractionState::new(sink.clone(), cancel));
    let output = Arc::new(AppOutput {
        sink,
        text: Mutex::new(String::new()),
        current_assistant_text: Mutex::new(String::new()),
        last_assistant_text: Mutex::new(String::new()),
        assistant_message_id: Mutex::new(None),
        error: AtomicU8::new(0),
        cost_baseline: Mutex::new(None),
        completed_model_turns: AtomicU32::new(0),
    });
    let envelope = credentials(request.credentials)?;
    if models_only && !envelope.provider_account_credentials.is_empty() {
        return Err("invalid_credentials");
    }
    let mut config = base_config(
        request.cwd,
        request.config_home,
        resolved.default_model,
        resolved.provider_profiles,
        resolved.routing,
        state.clone(),
    );
    if models_only {
        isolate_team_catalog(&mut config);
    } else {
        let global = request.global_config_path.unwrap_or_else(|| {
            migrations::global_config::global_config_path()
                .unwrap_or_else(|| PathBuf::from("/dev/null"))
        });
        let mut selected_mcp =
            mcp::load_mcp_servers(&config.cwd.join(".mcp.json"), &global, &config.cwd);
        mcp::local_apps::append(&mut selected_mcp, &config.lingxi_home);
        config.cli_mcp_servers = selected_mcp;
        config = prepare_app_config(
            config,
            AppInvocationProfile::new(
                AppInvocationIdentity {
                    app_id: "host-catalog".into(),
                    version_id: "catalog".into(),
                    invocation_id: uuid::Uuid::new_v4().to_string(),
                },
                SessionToolPolicy::default(),
            ),
        )
        .map_err(|_| "invalid_profile")?;
    }
    let provider_profiles = config.provider_profiles.clone();
    let routing = config.routing.clone();
    let shared = credential_stack(&config, envelope, &state).await?;
    // credential_stack validated metadata, storage scope, current config
    // revision and every account generation before this display projection.
    let catalog_accounts = shared.provider_accounts.clone();
    let runtime = Box::pin(harness_runtime::desktop::build_with_credential_stack(
        config,
        output,
        Arc::new(NoPermissionSink),
        shared,
    ))
    .await
    .map_err(|_| "catalog_initialization_failed")?;
    let candidate = async {
        // One catalog response uses one model snapshot. Rebuilding the account-backed
        // directory for each route is expensive and can mix publication generations.
        let models = llm_runtime::catalog_task::scope(async {
            project_team_model_routes(
                runtime.orchestrator.list_model_listings().await,
                runtime.team_model_routes(),
                catalog_accounts.as_ref(),
            )
        }).await?;
        if models_only {
            return Ok(json!({"type":"team_models","protocolVersion":PROTOCOL_VERSION,"models":models}));
        }
        // Snapshot each descriptor and its exact source config under one lock.
        // The host must not reconstruct identities from model-facing aliases.
        let connections = runtime.mcp_registry.connections.read().await;
        let mut names = connections.keys().collect::<Vec<_>>();
        names.sort();
        let mut mcp_configs = Vec::new();
        let mut mcp_tools = Vec::new();
        for name in names {
            let Some(connection) = connections.get(name) else {
                continue;
            };
            let (config, tools) = match connection {
                mcp::McpConnectionState::Connected { config, tools, .. }
                | mcp::McpConnectionState::Cached { config, tools, .. } => (config, tools),
                _ => continue,
            };
            let config_index = mcp_configs.len();
            for tool in tools {
                let identity = tool_api::McpToolIdentity::from_config_tool(config, tool);
                let mut row =
                    serde_json::to_value(identity).map_err(|_| "catalog_serialization_failed")?;
                row["configIndex"] = json!(config_index);
                row["label"] = json!(format!("{} / {}", config.name, tool.tool_name));
                row["description"] = json!(tool
                    .description
                    .string_at("")
                    .unwrap_or_default()
                    .chars()
                    .take(1024)
                    .collect::<String>());
                mcp_tools.push(row);
            }
            mcp_configs.push(config.clone());
        }
        drop(connections);
        let registry = runtime.orchestrator.shared_tool_registry();
        let mut builtins = Vec::new();
        for name in harness_runtime::desktop::app_invocation::APP_AGENT_BUILTIN_TOOLS {
            if let Some(tool) = registry.find_registered(name) {
                let description = tool
                    .description(
                        &Utf16JsonProjection::plain(json!({})),
                        &tool_api::tool_trait::DescriptionOptions {
                            is_non_interactive_session: false,
                        },
                    )
                    .await;
                builtins.push(json!({"name":name,"description":description.chars().take(1024).collect::<String>()}));
            }
        }
        let result = json!({"type":"catalog","protocolVersion":PROTOCOL_VERSION,"models":models,"builtins":builtins,"providerProfiles":provider_profiles,"routing":routing,"mcpTools":mcp_tools,"mcpConfigs":mcp_configs});
        Ok(result)
    }.await;
    let result = complete_runtime_execution(
        candidate,
        &state,
        runtime.session_lifecycle.shutdown_and_drain(),
    )
    .await?;
    let mut bytes = serde_json::to_vec(&result).map_err(|_| "catalog_serialization_failed")?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("catalog_too_large");
    }
    bytes.push(b'\n');
    let mut stdout = tokio::io::stdout();
    stdout
        .write_all(&bytes)
        .await
        .map_err(|_| "stdout_closed")?;
    stdout.flush().await.map_err(|_| "stdout_closed")?;
    Ok(())
}

/// Runs the private JSONL mode. No global tracing subscriber is installed, so
/// provider/MCP diagnostics cannot accidentally print secrets or corrupt stdout.
pub async fn run() -> anyhow::Result<()> {
    // A dependency panic must not dump its request/configuration payload. The
    // parent turns an abnormal process exit into an interrupted task record.
    std::panic::set_hook(Box::new(|_| {
        eprintln!("Local App Agent runtime terminated unexpectedly.");
    }));
    #[cfg(any(unix, windows))]
    if let Ok(executable) = std::env::current_exe() {
        harness_runtime::desktop::shell_supervisor::enable_supervisor(executable);
    }
    platform_posix::http::prewarm_native_roots();
    let mut reader = BufReader::new(tokio::io::stdin());
    let initial = match read_frame(&mut reader, MAX_START_BYTES).await {
        Ok(Some(bytes)) => parse_initial(&bytes).ok(),
        _ => None,
    };
    match initial {
        Some(InitialRequest::Catalog(request)) => {
            if let Err(code) =
                tokio::time::timeout(Duration::from_secs(90), catalog(request, false))
                    .await
                    .unwrap_or(Err("catalog_timeout"))
            {
                let mut stdout = tokio::io::stdout();
                let line = format!(
                    "{}\n",
                    json!({"type":"catalog_error","protocolVersion":PROTOCOL_VERSION,"error":{"code":code,"message":"Unable to load the host Agent catalog."}})
                );
                stdout.write_all(line.as_bytes()).await?;
                stdout.flush().await?;
            }
        }
        Some(InitialRequest::Start(request)) => {
            let cancel = CancellationToken::new();
            let sink = Arc::new(EventSink::new(
                if valid_id(&request.run_id) {
                    request.run_id.clone()
                } else {
                    String::new()
                },
                tokio::io::stdout(),
                cancel.clone(),
            ));
            if let Err(code) = validate_start(&request).and_then(|_| {
                set_config_owner(&request.config_home, request.global_config_path.as_deref())
            }) {
                sink.fail(code, "The host supplied an invalid Agent task.")
                    .await;
                return Ok(());
            }
            let state = Arc::new(InteractionState::new(sink.clone(), cancel));
            let control = tokio::spawn(pump_controls(reader, state.clone()));
            let timeout_state = state.clone();
            let timeout_ms = request.timeout_ms;
            let deadline = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
                timeout_state.cancel(TIMED_OUT).await;
            });
            let output = Arc::new(AppOutput {
                sink: sink.clone(),
                text: Mutex::new(String::new()),
                current_assistant_text: Mutex::new(String::new()),
                last_assistant_text: Mutex::new(String::new()),
                assistant_message_id: Mutex::new(None),
                error: AtomicU8::new(0),
                cost_baseline: Mutex::new(None),
                completed_model_turns: AtomicU32::new(0),
            });
            let result = await_execution_with_cancel(
                execute(request, state.clone(), output),
                &state,
                CANCEL_DRAIN_BUDGET,
            )
            .await;
            deadline.abort();
            control.abort();
            sink.emit(execution_terminal(&state, result)).await;
        }
        None => {
            let sink = EventSink::new(String::new(), tokio::io::stdout(), CancellationToken::new());
            sink.fail(
                "invalid_start",
                "Expected a bounded version 1 Agent start or catalog message.",
            )
            .await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn team_model_catalog_rejects_tasks_and_ignores_all_application_discovery() {
        let mut request =
            json!({"type":"catalog","protocolVersion":1,"configHome":"/metadata","cwd":"/models"});
        assert!(serde_json::from_value::<CatalogRequest>(request.clone()).is_ok());
        request["type"] = json!("start");
        assert!(serde_json::from_value::<CatalogRequest>(request.clone()).is_err());
        request["type"] = json!("catalog");
        request["mcpConfigs"] = json!([]);
        assert!(serde_json::from_value::<CatalogRequest>(request).is_err());
        let mut config = DesktopConfig::default();
        config.local_apps = true;
        config.mcp_paths.push("/untrusted/.mcp.json".into());
        isolate_team_catalog(&mut config);
        assert!(!config.local_apps && config.app_invocation.is_none());
        assert!(config.customization_gates.safe_mode && config.customization_gates.bare);
        assert!(
            config.strict_mcp_config
                && config.mcp_paths.is_empty()
                && config.cli_mcp_servers.is_empty()
        );
        assert!(!config.session_persistence && !config.enable_automation_scheduler);
    }

    fn interaction() -> Arc<InteractionState> {
        let cancel = CancellationToken::new();
        let sink = Arc::new(EventSink::new(
            "run-1".into(),
            tokio::io::sink(),
            cancel.clone(),
        ));
        Arc::new(InteractionState::new(sink, cancel))
    }

    #[tokio::test]
    async fn candidate_waits_for_shutdown_and_revokes_pending_tool_authority_first() {
        let state = interaction();
        let lease = SessionToolGrantLease::new(SessionToolPolicy::default());
        *state.lease.lock().await = Some(lease.clone());
        let (permission, answer) = oneshot::channel();
        state.permissions.lock().await.insert(1, permission);
        let (entered, ready) = oneshot::channel();
        let (complete, released) = oneshot::channel();
        let finishing =
            complete_runtime_execution(Ok(json!({"text":"candidate"})), &state, async {
                entered.send(()).unwrap();
                released.await.unwrap();
                DesktopSessionShutdownReport {
                    complete: true,
                    ..Default::default()
                }
            });
        tokio::pin!(finishing);
        tokio::select! {
            result = &mut finishing => panic!("published before shutdown completed: {result:?}"),
            _ = ready => {},
        }
        assert!(lease.is_revoked());
        assert!(answer.await.is_err());
        assert!(!state.sink.state.lock().await.terminal);
        complete.send(()).unwrap();
        assert_eq!(finishing.await.unwrap(), json!({"text":"candidate"}));
    }

    #[tokio::test]
    async fn incomplete_shutdown_discards_success_without_exposing_private_diagnostics() {
        for (complete, errors) in [
            (false, Vec::new()),
            (true, vec!["PRIVATE_TOOL_PATH_OR_CREDENTIAL".into()]),
        ] {
            let state = interaction();
            let result =
                complete_runtime_execution(Ok(json!({"text":"candidate"})), &state, async {
                    DesktopSessionShutdownReport {
                        complete,
                        errors,
                        ..Default::default()
                    }
                })
                .await;
            assert_eq!(result, Err("tool_cleanup_incomplete"));
            assert!(!state.sink.state.lock().await.terminal);
        }
    }

    #[tokio::test]
    async fn tool_cleanup_latch_cannot_be_cleared_by_a_successful_generic_shutdown_report() {
        let state = interaction();
        state.tool_cleanup_failed.store(true, Ordering::Release);
        let result = complete_runtime_execution(Ok("candidate"), &state, async {
            DesktopSessionShutdownReport {
                complete: true,
                ..Default::default()
            }
        })
        .await;
        assert_eq!(result, Err("tool_cleanup_incomplete"));
        assert_eq!(state.cleanup_status(), "unconfirmed");
    }

    #[tokio::test]
    async fn cancellation_during_shutdown_cannot_restore_a_successful_candidate() {
        let state = interaction();
        let result = complete_runtime_execution(Ok(json!({"text":"candidate"})), &state, async {
            state.cancel(CANCELLED).await;
            DesktopSessionShutdownReport {
                complete: true,
                ..Default::default()
            }
        })
        .await;
        assert_eq!(result, Err("cancelled"));
        assert_eq!(state.cleanup_status(), "complete");
        assert_eq!(state.reason.load(Ordering::Acquire), CANCELLED);
        let state = interaction();
        let result: Result<Value, _> =
            complete_runtime_execution(Err("tool_changed"), &state, async {
                DesktopSessionShutdownReport {
                    complete: true,
                    ..Default::default()
                }
            })
            .await;
        assert_eq!(result, Err("tool_changed"));
    }

    #[tokio::test]
    async fn cancellation_timeout_marks_a_dropped_shutdown_as_unconfirmed() {
        let state = interaction();
        state.cancel(CANCELLED).await;
        let result = await_execution_with_cancel(
            complete_runtime_execution(Ok(json!({"text":"must remain private"})), &state, async {
                std::future::pending::<DesktopSessionShutdownReport>().await
            }),
            &state,
            Duration::from_millis(1),
        )
        .await;
        assert_eq!(result, Err("tool_cleanup_incomplete"));
        let terminal = execution_terminal(&state, result);
        assert_eq!(terminal["status"], "cancelled");
        assert_eq!(terminal["cleanupStatus"], "unconfirmed");
        assert!(terminal.get("text").is_none());
    }

    #[tokio::test]
    async fn cancelling_a_pure_side_query_does_not_invent_tool_ownership() {
        let state = interaction();
        state.cancel(CANCELLED).await;
        let result = await_execution_with_cancel(
            std::future::pending::<Result<Value, &'static str>>(),
            &state,
            Duration::from_millis(1),
        )
        .await;
        assert_eq!(result, Err("cancelled"));
        assert_eq!(
            execution_terminal(&state, result)["cleanupStatus"],
            "not_required"
        );
    }

    #[test]
    fn only_typed_chat_tool_failures_get_the_actionable_chat_code() {
        use harness_runtime::desktop::app_invocation::AppInvocationError;
        use harness_runtime::desktop::BuildError;
        assert_eq!(
            runtime_build_error_code(BuildError::AppInvocation(
                AppInvocationError::ChatUnsupportedTool
            )),
            "chat_tool_unsupported",
        );
        assert_eq!(
            runtime_build_error_code(BuildError::AppInvocation(
                AppInvocationError::UnsupportedTool(
                    "PRIVATE_TOOL_SECRET /Users/private/tool.json".into(),
                )
            )),
            "runtime_initialization_failed",
        );
    }

    #[test]
    fn runtime_context_codes_survive_the_generic_output_error_callback() {
        use orchestrator::error::OrchestratorError;
        for code in [
            "chat_context_unavailable",
            "chat_context_compaction_unsupported",
            "chat_context_limit_exceeded",
            "chat_context_budget_unknown",
            "chat_context_authority_revoked",
        ] {
            for callback_failed in [false, true] {
                let result = Err(OrchestratorError::ApiCall(
                    llm_runtime::LlmError::InvalidRequest {
                        message: code.to_owned(),
                    },
                ));
                assert_eq!(
                    check_runtime_turn_result(result, callback_failed, false),
                    Err(code)
                );
            }
        }
    }

    #[test]
    fn runtime_context_mapping_never_returns_provider_bodies_or_nonmatching_error_variants() {
        use orchestrator::error::OrchestratorError;
        for message in [
            "PRIVATE_PROVIDER_SECRET /Users/private/request.json",
            "chat_context_unavailable: PRIVATE_SECRET",
            "chat_context_limit_exceeded\n",
            "/Users/private/chat_context_unavailable",
            "CHAT_CONTEXT_UNAVAILABLE",
        ] {
            let result = Err(OrchestratorError::ApiCall(
                llm_runtime::LlmError::InvalidRequest {
                    message: message.to_owned(),
                },
            ));
            assert_eq!(
                check_runtime_turn_result(result, false, false),
                Err("model_execution_failed")
            );
        }
        for error in [
            OrchestratorError::Internal("chat_context_unavailable".into()),
            OrchestratorError::Streaming(llm_runtime::LlmError::InvalidRequest {
                message: "chat_context_unavailable".into(),
            }),
        ] {
            assert_eq!(
                check_runtime_turn_result(Err(error), false, false),
                Err("model_execution_failed")
            );
        }
    }

    #[test]
    fn runtime_cancellation_precedes_context_codes_and_the_output_error_callback() {
        use orchestrator::conversation::TurnOutcome;
        use orchestrator::error::OrchestratorError;
        let result = Err(OrchestratorError::ApiCall(
            llm_runtime::LlmError::InvalidRequest {
                message: "chat_context_authority_revoked".into(),
            },
        ));
        assert_eq!(
            check_runtime_turn_result(result, true, true),
            Err("cancelled")
        );
        assert_eq!(
            check_runtime_turn_result(Ok(TurnOutcome::Cancelled), true, false),
            Err("cancelled")
        );
        assert_eq!(
            check_runtime_turn_result(Ok(TurnOutcome::EndTurn), true, true),
            Err("cancelled")
        );
    }

    #[test]
    fn catalog_and_runs_register_the_host_question_tool() {
        let cancel = CancellationToken::new();
        let sink = Arc::new(EventSink::new(
            "catalog".into(),
            tokio::io::sink(),
            cancel.clone(),
        ));
        let config = base_config(
            "/tmp/app-run".into(),
            "/tmp/app-config".into(),
            "test/model".into(),
            None,
            None,
            Arc::new(InteractionState::new(sink, cancel)),
        );
        assert!(config.ask_user_question_tx.is_some());
    }

    #[tokio::test]
    async fn frames_are_bounded_and_newline_required() {
        let mut data = std::io::Cursor::new(b"1234\nnext\n");
        assert_eq!(
            read_frame(&mut data, 4).await.unwrap(),
            Some(b"1234".to_vec())
        );
        assert_eq!(
            read_frame(&mut data, 4).await.unwrap(),
            Some(b"next".to_vec())
        );
        assert!(read_frame(&mut std::io::Cursor::new(b"12345\n"), 4)
            .await
            .is_err());
        assert!(read_frame(&mut std::io::Cursor::new(b"1234"), 4)
            .await
            .is_err());
    }
    fn input() -> local_app::v2::agent::Input {
        local_app::v2::agent::Input {
            request_id: "request-1".into(),
            protocol_thread_id: None,
            protocol_parent_run_id: None,
            protocol_input_digest: None,
            protocol_message_sha256: None,
            protocol_history_digest: None,
            prompt: "Describe this".into(),
            attachments: Vec::new(),
            content_parts: Vec::new(),
            output_schema: None,
            tools: Vec::new(),
            skills: Vec::new(),
            max_turns: None,
            timeout_ms: None,
        }
    }
    fn start_request(config_home: &std::path::Path) -> StartRequest {
        std::fs::create_dir_all(config_home).unwrap();
        let app_id = format!("a{}", "1".repeat(32));
        let library = local_app::v2::AppLibrary::open(config_home).unwrap();
        let source = library.source_path(&app_id, 1).unwrap();
        std::fs::create_dir_all(&source).unwrap();
        StartRequest {
            kind: StartKind::Start,
            protocol_version: PROTOCOL_VERSION,
            run_id: "run-1".into(),
            app_id,
            version_id: "a".repeat(64),
            invocation_id: "window-1".into(),
            cwd: config_home.join("work"),
            config_home: config_home.to_path_buf(),
            global_config_path: None,
            model: "test/model".into(),
            provider_profiles: None,
            routing: None,
            credentials: Value::Null,
            tool_policy: SessionToolPolicy::default(),
            mcp_configs: Vec::new(),
            input: input(),
            app_chat: None,
            skill_source_directory: source,
            release_revision: 1,
            skill_specs: Vec::new(),
            granted_skills: Vec::new(),
            release_files: Vec::new(),
            model_capabilities: AgentModelCapabilities {
                vision: true,
                structured_output: true,
            },
            max_turns: DEFAULT_MAX_TURNS,
            timeout_ms: DEFAULT_TIMEOUT_MS,
        }
    }

    #[test]
    fn start_source_keeps_exact_app_and_revision_ownership() {
        let temp = tempfile::tempdir().unwrap();
        let mut request = start_request(temp.path());
        assert_eq!(validate_start(&request), Ok(()));
        let source = request.skill_source_directory.clone();
        let app_id = request.app_id.clone();
        let home = std::fs::canonicalize(temp.path()).unwrap();
        let other_app = home.join("local-apps/v2/apps/other_App-2/releases/1/source");
        let other_revision = source.parent().unwrap().parent().unwrap().join("2/source");
        std::fs::create_dir_all(&other_app).unwrap();
        std::fs::create_dir_all(&other_revision).unwrap();

        request.app_id = "other_App-2".into();
        assert_eq!(validate_start(&request), Err("invalid_skills"));
        request.app_id = app_id;
        request.release_revision = 2;
        assert_eq!(validate_start(&request), Err("invalid_skills"));
        request.release_revision = 1;
        for foreign_source in [other_app, other_revision, source.join("../source")] {
            request.skill_source_directory = foreign_source;
            assert_eq!(validate_start(&request), Err("invalid_skills"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn start_source_accepts_a_config_home_parent_symlink() {
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let physical = root.join("physical");
        std::fs::create_dir(&physical).unwrap();
        std::os::unix::fs::symlink(&physical, root.join("alias")).unwrap();
        let request = start_request(&root.join("alias/config"));
        assert_ne!(
            request.config_home,
            std::fs::canonicalize(&request.config_home).unwrap()
        );
        assert_eq!(validate_start(&request), Ok(()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn start_source_accepts_the_macos_tmp_parent_alias() {
        let temp = tempfile::tempdir_in("/tmp").unwrap();
        let request = start_request(temp.path());
        assert!(request.config_home.starts_with("/tmp"));
        assert!(request.skill_source_directory.starts_with("/private/tmp"));
        assert_eq!(validate_start(&request), Ok(()));
    }

    #[cfg(unix)]
    #[test]
    fn start_source_rejects_a_final_source_symlink() {
        let temp = tempfile::tempdir().unwrap();
        let mut request = start_request(&temp.path().join("config"));
        let source = request.skill_source_directory.clone();
        let redirected = temp.path().join("redirected");
        std::fs::rename(&source, &redirected).unwrap();
        std::os::unix::fs::symlink(&redirected, &source).unwrap();
        assert_eq!(validate_start(&request), Err("invalid_skills"));
        // A trailing current-directory component can make symlink_metadata
        // follow the link; the unresolved expected path must still reject it.
        request.skill_source_directory = source.join(".");
        assert_eq!(validate_start(&request), Err("invalid_skills"));
    }

    #[cfg(unix)]
    #[test]
    fn start_source_rejects_symlink_escapes_below_config_home() {
        let app_id = format!("a{}", "1".repeat(32));
        for relative in [
            "local-apps".to_owned(),
            "local-apps/v2".into(),
            "local-apps/v2/apps".into(),
            format!("local-apps/v2/apps/{app_id}"),
            format!("local-apps/v2/apps/{app_id}/releases"),
            format!("local-apps/v2/apps/{app_id}/releases/1"),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let request = start_request(&temp.path().join("config"));
            let redirected = temp.path().join("redirected");
            let ancestor = std::fs::canonicalize(&request.config_home)
                .unwrap()
                .join(&relative);
            std::fs::rename(&ancestor, &redirected).unwrap();
            std::os::unix::fs::symlink(&redirected, &ancestor).unwrap();
            assert_eq!(
                validate_start(&request),
                Err("invalid_skills"),
                "{relative}"
            );
        }
    }

    #[test]
    fn start_source_rejects_missing_paths_and_non_directories() {
        let temp = tempfile::tempdir().unwrap();
        let mut request = start_request(temp.path());
        let home = request.config_home.clone();
        request.config_home = home.join("missing");
        assert_eq!(validate_start(&request), Err("invalid_skills"));
        request.config_home = home;
        std::fs::remove_dir(&request.skill_source_directory).unwrap();
        assert_eq!(validate_start(&request), Err("invalid_skills"));
        std::fs::write(&request.skill_source_directory, b"not a directory").unwrap();
        assert_eq!(validate_start(&request), Err("invalid_skills"));
    }

    #[test]
    fn start_source_requires_library_app_identifiers() {
        let temp = tempfile::tempdir().unwrap();
        let mut request = start_request(temp.path());
        for app_id in ["legacy_App-2".to_owned(), "X".repeat(80)] {
            request.app_id = app_id;
            request.skill_source_directory = std::fs::canonicalize(&request.config_home)
                .unwrap()
                .join("local-apps/v2/apps")
                .join(&request.app_id)
                .join("releases/1/source");
            std::fs::create_dir_all(&request.skill_source_directory).unwrap();
            assert_eq!(validate_start(&request), Ok(()));
        }
        for app_id in [
            "../other".to_owned(),
            "/absolute".into(),
            "app/other".into(),
            "app\\other".into(),
            ".".into(),
            "..".into(),
            "app:name".into(),
            "X".repeat(81),
        ] {
            request.app_id = app_id;
            assert_eq!(validate_start(&request), Err("invalid_identity"));
        }
        request.app_id = "valid-app".into();
        for version_id in [String::new(), "version\n".into(), "X".repeat(257)] {
            request.version_id = version_id;
            assert_eq!(validate_start(&request), Err("invalid_identity"));
        }
    }

    #[test]
    fn private_input_validation_rejects_paths_and_external_schema_references() {
        let mut value = input();
        value.attachments.push(local_app::v2::agent::Attachment {
            name: "../private.png".into(),
            media_type: "image/png".into(),
            base64: "AAAA".into(),
        });
        assert!(validate_agent_input(&value).is_err());
        for reference in ["$ref", "$dynamicRef", "$recursiveRef"] {
            let mut value = input();
            value.output_schema =
                Some(json!({"properties":{"item":{reference:"https://example.invalid/schema"}}}));
            assert_eq!(validate_agent_input(&value), Err("invalid_schema"));
        }
        let mut value = input();
        value.output_schema = Some(
            json!({"definitions":{"item":{"type":"string"}},"properties":{"item":{"$ref":"#/definitions/item"}}}),
        );
        assert!(validate_agent_input(&value).is_ok());
    }
    #[tokio::test]
    async fn persistent_chat_rejects_unverified_profile_before_provider_work() {
        let root = tempfile::tempdir().unwrap();
        let mut request = start_request(root.path());
        let session_id = uuid::Uuid::new_v4().to_string();
        let generation_id = uuid::Uuid::new_v4().to_string();
        request.app_chat = Some(AppChatProfile {
            chat_id: uuid::Uuid::new_v4().to_string(),
            session_id,
            session_directory: root.path().join("chat"),
            cleanup_nonce: "b".repeat(64),
            native_user_message_id: format!("msg:{generation_id}"),
            generation_id,
            base_checkpoint: None,
        });
        request.credentials = json!({});
        let cancel = CancellationToken::new();
        let sink = Arc::new(EventSink::new(
            "run-1".into(),
            tokio::io::sink(),
            cancel.clone(),
        ));
        let state = Arc::new(InteractionState::new(sink.clone(), cancel));
        let output = Arc::new(AppOutput {
            sink,
            text: Mutex::new(String::new()),
            current_assistant_text: Mutex::new(String::new()),
            last_assistant_text: Mutex::new(String::new()),
            assistant_message_id: Mutex::new(None),
            error: AtomicU8::new(0),
            cost_baseline: Mutex::new(None),
            completed_model_turns: AtomicU32::new(0),
        });
        assert_eq!(
            execute(request, state.clone(), output).await.err(),
            Some("invalid_profile")
        );
        assert!(state.lease.lock().await.is_none());
    }

    #[tokio::test]
    async fn text_notices_are_coalesced_only_until_the_next_phase_or_deadline() {
        let sink = EventSink::new("run-1".into(), tokio::io::sink(), CancellationToken::new());
        sink.emit(json!({"type":"text","delta":"one"})).await;
        sink.emit(json!({"type":"text","delta":"two"})).await;
        assert_eq!(sink.state.lock().await.sequence, 1);
        sink.emit(json!({"type":"tool_started"})).await;
        sink.emit(json!({"type":"text","delta":"three"})).await;
        assert_eq!(sink.state.lock().await.sequence, 3);
        sink.state.lock().await.last_text_notice =
            Some(std::time::Instant::now() - Duration::from_millis(300));
        sink.emit(json!({"type":"text","delta":"four"})).await;
        assert_eq!(sink.state.lock().await.sequence, 4);
    }
    #[tokio::test]
    async fn output_sink_retains_the_actual_assistant_message_identity_for_the_private_terminal() {
        let cancel = CancellationToken::new();
        let sink = Arc::new(EventSink::new("run-1".into(), tokio::io::sink(), cancel));
        let output = AppOutput {
            sink,
            text: Mutex::new(String::new()),
            current_assistant_text: Mutex::new(String::new()),
            last_assistant_text: Mutex::new(String::new()),
            assistant_message_id: Mutex::new(None),
            error: AtomicU8::new(0),
            cost_baseline: Mutex::new(None),
            completed_model_turns: AtomicU32::new(0),
        };
        let message_id = MessageId::new();
        output
            .emit_text(&Utf16JsonProjection::plain(json!("committed ")))
            .await;
        output
            .emit_text(&Utf16JsonProjection::plain(json!("answer")))
            .await;
        assert_eq!(&*output.text.lock().await, "committed answer");
        output.emit_assistant_message_identity(&message_id).await;
        let expected_id = message_id.to_string();
        assert_eq!(
            output.assistant_message_id.lock().await.as_deref(),
            Some(expected_id.as_str())
        );
        assert_eq!(
            &*output.last_assistant_text.lock().await,
            "committed answer"
        );
    }
    fn account_record(revision: u64) -> secret::AccountCredential {
        secret::AccountCredential {
            credential_revision: revision,
            identity_generation: 1,
            kind: secret::AccountCredentialKind::OAuth {
                access_token: lingxi_core::types::Secret::new(format!("fixture-access-{revision}")),
                refresh_token: None,
                expires_at: std::time::UNIX_EPOCH + Duration::from_secs(2_000_000_000),
                scopes: vec![],
                issuer: "https://auth.openai.com".into(),
                subject: Some("fixture-subject".into()),
                organization_id: None,
                email: None,
                fedramp: false,
            },
        }
    }

    #[tokio::test]
    async fn account_updates_fence_revisions_and_tombstone_removed_material() {
        let root = tempfile::tempdir().unwrap();
        let credentials = Arc::new(secret::CredentialManager::new(
            Arc::new(lingxi_core::host::InMemorySecureStorage::new()),
            Arc::new(platform_posix::PosixClock::new()),
            Arc::new(platform_posix::PosixHttp::new()),
        ));
        let scope =
            harness_runtime::provider_accounts::account_store_scope(root.path(), "desktop-broker");
        let store = harness_runtime::provider_accounts::ProviderAccountStore::new(
            root.path().into(),
            scope,
            credentials.clone(),
        );
        let snapshot = store.execute_metadata(serde_json::from_value(json!({
            "action":"add","expectedRevision":0,"providerId":"openai","displayName":"Fixture",
            "executionBindingId":"openai-chatgpt","authKind":"oauth"
        })).unwrap()).await.unwrap();
        let account = snapshot.accounts[0].clone();
        let mut context = AccountCredentialState {
            data_root: root.path().into(),
            credentials: Arc::downgrade(&credentials),
            catalog: Default::default(),
            snapshot: None,
        };
        apply_account_credentials(
            &mut context,
            snapshot.clone(),
            BTreeMap::from([(account.account_id.clone(), account_record(1))]),
        )
        .await
        .unwrap();
        apply_account_credentials(
            &mut context,
            snapshot.clone(),
            BTreeMap::from([(account.account_id.clone(), account_record(2))]),
        )
        .await
        .unwrap();
        assert!(apply_account_credentials(
            &mut context,
            snapshot.clone(),
            BTreeMap::from([(account.account_id.clone(), account_record(1))])
        )
        .await
        .is_err());
        assert_eq!(
            credentials
                .get_account_credential(&account.credential_ref)
                .await
                .unwrap()
                .unwrap()
                .credential_revision,
            2
        );
        let cancel = CancellationToken::new();
        let sink = Arc::new(EventSink::new(
            "fixture-run".into(),
            tokio::io::sink(),
            cancel.clone(),
        ));
        let state = Arc::new(InteractionState::new(sink, cancel));
        *state.account_credentials.lock().await = Some(context);
        let update = json!({"type":"credential_update","credentials":{
            "provider_accounts":&snapshot,
            "provider_account_credentials":{(account.account_id.clone()):account_record(1)}
        }});
        let frames = format!("{update}\n{{\"type\":\"cancel\"}}\n");
        pump_controls(BufReader::new(frames.as_bytes()), state.clone()).await;
        assert_eq!(
            state.reason.load(Ordering::Acquire),
            CANCELLED,
            "a stale host update must not cancel an active task"
        );
        let mut context = state.account_credentials.lock().await.take().unwrap();
        let mut forbidden = account_record(3);
        if let secret::AccountCredentialKind::OAuth { refresh_token, .. } = &mut forbidden.kind {
            *refresh_token = Some(lingxi_core::types::Secret::new(
                "fixture-private-refresh".into(),
            ));
        }
        assert!(apply_account_credentials(
            &mut context,
            snapshot.clone(),
            BTreeMap::from([(account.account_id.clone(), forbidden)])
        )
        .await
        .is_err());
        assert_eq!(
            credentials
                .get_account_credential(&account.credential_ref)
                .await
                .unwrap()
                .unwrap()
                .credential_revision,
            2
        );
        let removed = store.execute_metadata(serde_json::from_value(json!({"action":"remove","expectedRevision":snapshot.config_revision,"accountId":account.account_id})).unwrap()).await.unwrap();
        assert!(apply_account_credentials(
            &mut context,
            snapshot,
            BTreeMap::from([(account.account_id.clone(), account_record(3))])
        )
        .await
        .is_err());
        apply_account_credentials(&mut context, removed, BTreeMap::new())
            .await
            .unwrap();
        assert!(credentials
            .get_account_credential(&account.credential_ref)
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn named_account_refresh_uses_only_the_private_exact_account_message() {
        let cancel = CancellationToken::new();
        let (output, input) = tokio::io::duplex(4096);
        let sink = Arc::new(EventSink::new("fixture-run".into(), output, cancel));
        let adapter = AccountTokenRequester { sink };
        client::adapter::ClientEventSink::emit(
            &adapter,
            client::protocol::events::ClientEvent::ProviderAccountRefreshRequested {
                account_id: "fixture-account".into(),
                identity_generation: 4,
                credential_revision: 9,
            },
        )
        .await;
        let value: Value = serde_json::from_slice(
            &read_frame(&mut BufReader::new(input), 4096)
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(value["type"], "credential_required");
        assert_eq!(value["accountId"], "fixture-account");
        assert_eq!(value["identityGeneration"], 4);
        assert_eq!(value["credentialRevision"], 9);
        assert!(value.get("provider").is_none());
        assert!(value.get("access_token").is_none());
        assert!(value.get("refresh_token").is_none());
    }

    #[test]
    fn credentials_fail_without_echoing_input() {
        let secret = "DO_NOT_PRINT_THE_TOKEN";
        assert_eq!(
            credentials(json!({"unexpected":secret})).err(),
            Some("invalid_credentials")
        );
    }

    #[test]
    fn build_error_codes_distinguish_invalid_schema_without_diagnostics() {
        let diagnostic = "private schema value or provider token";
        let invalid_schema = harness_runtime::desktop::BuildError::StructuredOutputSchema(
            lingxi_core::host::json_schema_validator::SchemaCompileError::InvalidSchema(
                diagnostic.into(),
            ),
        );
        assert_eq!(runtime_build_error_code(invalid_schema), "invalid_schema");
        assert_eq!(
            runtime_build_error_code(harness_runtime::desktop::BuildError::ApiBase(
                diagnostic.into()
            )),
            "runtime_initialization_failed"
        );
    }
    #[test]
    fn control_protocol_rejects_ambient_chat_and_extra_authority() {
        assert!(serde_json::from_value::<Control>(
            json!({"type":"permission_response","requestId":1,"approved":true})
        )
        .is_ok());
        assert!(serde_json::from_value::<Control>(
            json!({"type":"permission_response","requestId":1,"approved":true,"always":true})
        )
        .is_err());
        assert!(serde_json::from_value::<Control>(
            json!({"type":"send_prompt","sessionId":"another-chat"})
        )
        .is_err());
    }

    #[test]
    fn initial_dispatch_only_uses_the_prefix_as_a_hint() {
        let fields = r#""protocolVersion":1,"cwd":"a","configHome":"b""#;
        for frame in [
            format!(r#"{{"type":"catalog",{fields}}}"#),
            format!(r#"{{{fields}, "type":"catalog"}}"#),
            format!(r#"{{"type":"cata\u006cog",{fields}}}"#),
        ] {
            assert!(matches!(
                parse_initial(frame.as_bytes()),
                Ok(InitialRequest::Catalog(_))
            ));
        }
        for frame in [
            format!(r#"{{"type":"catalog",{fields},"type":"catalog"}}"#),
            format!(r#"{{"type":"catalog",{fields},"unknown":true}}"#),
            format!(r#"{{"type":"catalog",{fields}}} extra"#),
            format!(r#"{{"type":"start",{fields}}}"#),
        ] {
            assert!(matches!(
                parse_initial(frame.as_bytes()),
                Err("invalid_start")
            ));
        }
    }

    #[test]
    fn start_wire_is_explicit_and_rejects_foreign_chat_authority() {
        let config_home =
            std::env::temp_dir().join(format!("app-agent-wire-{}", uuid::Uuid::new_v4()));
        let app_id = format!("a{}", "1".repeat(32));
        let source = config_home
            .join("local-apps/v2/apps")
            .join(&app_id)
            .join("releases/1/source");
        std::fs::create_dir_all(&source).unwrap();
        let source = std::fs::canonicalize(source).unwrap();
        let release_digest = "a".repeat(64);
        let official: Value = serde_json::from_str(include_str!(
            "../../electron/vendor/local-app-agui/spec/fixtures/run-agent-input.ag-ui-1.0.3.json"
        ))
        .unwrap();
        let normalized =
            local_app::v2::agent::protocol::normalize_run_input(&official, &[]).unwrap();
        let mut private_input = normalized.input;
        private_input.tools.clear();
        private_input.skills.clear();
        let start = json!({
            "type":"start", "protocolVersion":1, "runId":"run-fixture-1",
            "appId":app_id.clone(), "versionId":release_digest.clone(), "invocationId":"window-1",
            "cwd":"/tmp/food-run", "configHome":config_home.to_string_lossy().to_string(),
            "skillSourceDirectory":source.to_string_lossy().to_string(), "releaseRevision":1, "skillSpecs":[], "grantedSkills":[], "releaseFiles":[],
            "modelCapabilities":{"vision":true,"structuredOutput":true},
            "model":"openai/example", "credentials":{}, "toolPolicy":{"builtinTools":[],"mcpTools":[]},
            "input":serde_json::to_value(private_input).unwrap()
        });
        let InitialRequest::Start(request) =
            parse_initial(&serde_json::to_vec(&start).unwrap()).unwrap()
        else {
            panic!("expected start");
        };
        let mut rest = start.clone();
        rest.as_object_mut().unwrap().remove("type");
        let wire = format!(r#"{{"type":"start",{}"#, &rest.to_string()[1..]);
        assert!(matches!(
            parse_initial(wire.as_bytes()),
            Ok(InitialRequest::Start(_))
        ));
        assert_eq!(request.max_turns, DEFAULT_MAX_TURNS);
        assert_eq!(request.timeout_ms, DEFAULT_TIMEOUT_MS);
        assert!(validate_start(&request).is_ok());
        assert_eq!(request.input.request_id, "run-fixture-1");
        assert_eq!(
            request.input.protocol_thread_id.as_deref(),
            Some("thread-fixture-1")
        );
        assert_eq!(request.input.content_parts.len(), 2);
        let content_parts = serde_json::to_value(&request.input).unwrap();
        assert_eq!(content_parts["contentParts"][1]["kind"], "attachment");
        assert_eq!(content_parts["contentParts"][1]["mediaType"], "image/png");
        assert!(content_parts["contentParts"][1].get("media_type").is_none());
        let mut foreign = start;
        foreign["sessionId"] = json!("creating-chat");
        assert!(parse_initial(&serde_json::to_vec(&foreign).unwrap()).is_err());
        std::fs::remove_dir_all(config_home).unwrap();
    }

    #[tokio::test]
    async fn permission_answer_requires_exact_pending_request_id() {
        let cancel = CancellationToken::new();
        let sink = Arc::new(EventSink::new(
            "run".into(),
            tokio::io::sink(),
            cancel.clone(),
        ));
        let state = Arc::new(InteractionState::new(sink, cancel));
        let gate = state.clone();
        let check = tokio::spawn(async move {
            gate.check(
                "Bash",
                &Utf16JsonProjection::plain(json!({"command":"echo ok"})),
            )
            .await
        });
        tokio::task::yield_now().await;
        assert!(state.permissions.lock().await.contains_key(&1));
        let (mut sender, reader) = tokio::io::duplex(4096);
        let controls = tokio::spawn(pump_controls(BufReader::new(reader), state.clone()));
        sender
            .write_all(b"{\"type\":\"permission_response\",\"requestId\":2,\"approved\":true}\n")
            .await
            .unwrap();
        tokio::task::yield_now().await;
        assert!(!check.is_finished());
        sender
            .write_all(b"{\"type\":\"permission_response\",\"requestId\":1,\"approved\":true}\n")
            .await
            .unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), check)
                .await
                .unwrap()
                .unwrap(),
            PermissionDecision::Allow
        );
        controls.abort();
        assert!(state.permissions.lock().await.is_empty());
    }

    #[tokio::test]
    async fn disconnected_host_interrupts_and_revokes_before_returning() {
        let cancel = CancellationToken::new();
        let sink = Arc::new(EventSink::new(
            "run".into(),
            tokio::io::sink(),
            cancel.clone(),
        ));
        let state = Arc::new(InteractionState::new(sink, cancel));
        let lease = SessionToolGrantLease::new(SessionToolPolicy::default());
        *state.lease.lock().await = Some(lease.clone());
        pump_controls(std::io::Cursor::new(Vec::<u8>::new()), state.clone()).await;
        assert_eq!(state.reason.load(Ordering::Acquire), INTERRUPTED);
        assert!(state.cancel.is_cancelled());
        assert!(lease.is_revoked());
    }
    #[tokio::test]
    async fn terminal_is_emitted_once_and_stops_late_events() {
        let (writer, mut reader) = tokio::io::duplex(8192);
        let sink = EventSink::new("run-1".into(), writer, CancellationToken::new());
        sink.emit(json!({"type":"started"})).await;
        sink.emit(json!({"type":"finished","status":"cancelled"}))
            .await;
        sink.emit(json!({"type":"text","delta":"late"})).await;
        drop(sink);
        let mut text = String::new();
        tokio::io::AsyncReadExt::read_to_string(&mut reader, &mut text)
            .await
            .unwrap();
        let frames: Vec<Value> = text
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["sequence"], 1);
        assert_eq!(frames[1]["sequence"], 2);
        assert_eq!(frames[1]["runId"], "run-1");
    }
    #[tokio::test]
    async fn cancellation_revokes_captured_lease_and_denies_pending_approval() {
        let sink = Arc::new(EventSink::new(
            "run".into(),
            tokio::io::sink(),
            CancellationToken::new(),
        ));
        let state = Arc::new(InteractionState::new(sink, CancellationToken::new()));
        let lease = SessionToolGrantLease::new(SessionToolPolicy {
            builtin_tools: ["Bash".into()].into(),
            ..Default::default()
        });
        *state.lease.lock().await = Some(lease.clone());
        let gate = state.clone();
        let task = tokio::spawn(async move {
            gate.check(
                "Bash",
                &Utf16JsonProjection::plain(json!({"command":"echo test"})),
            )
            .await
        });
        tokio::task::yield_now().await;
        state.cancel(CANCELLED).await;
        assert!(lease.is_revoked());
        assert!(matches!(
            task.await.unwrap(),
            PermissionDecision::Deny { .. }
        ));
        assert!(state.permissions.lock().await.is_empty());
    }

    #[test]
    fn metadata_catalog_requires_exact_shared_binding_and_model_projection() {
        let snapshot: lingxi_core::host::provider_accounts::AccountSnapshot = serde_json::from_value(json!({
            "storeScope":"fixture","configRevision":2,
            "accounts":[{"accountId":"fixture-a","providerId":"openai","displayName":"A","authKind":"api_key",
            "executionBindingId":"openai","credentialRef":{"storeScope":"fixture","secretRef":"acct.fixture-a"},
            "enabled":true,"userPriority":0,"configRevision":2,"identityGeneration":3}],
            "modelAvailability":[
                {"providerId":"openai","executionBindingId":"openai","modelId":"allowed","eligibleAccountIds":["fixture-a"],"confirmedAccountIds":[],"unverifiedAccountIds":["fixture-a"],"forbiddenAccountIds":[]},
                {"providerId":"openai","executionBindingId":"openai","modelId":"blocked","eligibleAccountIds":[],"confirmedAccountIds":[],"unverifiedAccountIds":[],"forbiddenAccountIds":["fixture-a"]},
                {"providerId":"openai","executionBindingId":"other-binding","modelId":"wrong-binding","eligibleAccountIds":["fixture-a"],"confirmedAccountIds":[],"unverifiedAccountIds":["fixture-a"],"forbiddenAccountIds":[]}
            ]
        })).unwrap();
        let models = ["allowed", "blocked", "wrong-binding", "no-projection"]
            .into_iter()
            .map(|model| lingxi_core::host::ModelListing {
                provider_id: "openai".into(),
                request_model: model.into(),
                ..Default::default()
            })
            .collect();
        let rows = project_team_model_routes(models, BTreeMap::new(), Some(&snapshot)).unwrap();
        assert_eq!(rows[0]["canSelect"], true);
        for row in rows.as_array().unwrap().iter().skip(1) {
            assert_eq!(row["canSelect"], false);
        }
        assert!(!rows.to_string().contains("credential_revision"));
    }

    #[test]
    fn team_catalog_projection_keeps_effective_static_route_and_no_credential_material() {
        use harness_runtime::desktop::team_process::TeamModelRoute;
        let profile = json!({
            "provider_id":"openai","profile_name":"openai-responses",
            "base_url":"https://api.openai.com/v1","protocol":"open_ai_responses",
            "auth":"api_key","credential":{"source":"host_managed","key":"team-selected-model"},
            "models":[{"display_model":"GPT fixture","request_model":"gpt-fixture","billing_model":"gpt-fixture",
                "capability_support":{"streaming":"supported","tools":"supported"}}],"extra":{}
        });
        let route = TeamModelRoute {
            model_provider: "openai-responses".into(),
            model_protocol: serde_json::from_value(json!("open_ai_responses")).unwrap(),
            model_id: "gpt-fixture".into(),
            model_endpoint: "https://api.openai.com/v1".into(),
            credential_id: "openai".into(),
            model_profile: serde_json::from_value(profile).unwrap(),
        };
        let models = vec![lingxi_core::host::ModelListing {
            provider_id: "openai".into(),
            request_model: "gpt-fixture".into(),
            ..Default::default()
        }];
        let mut account_route = route.clone();
        account_route.model_profile.auth =
            serde_json::from_value(json!("chat_gpt_o_auth")).unwrap();
        account_route.model_endpoint = "https://chatgpt.com/backend-api/codex".into();
        account_route.model_profile.base_url = account_route.model_endpoint.clone();
        assert!(account_route.validate().is_err());
        let account_rows = project_team_model_routes(
            models.clone(),
            BTreeMap::from([(("openai".into(), "gpt-fixture".into()), account_route)]),
            None,
        )
        .unwrap();
        assert_eq!(account_rows[0]["canSelect"], false);
        assert_eq!(
            account_rows[0]["team_route"]["model_profile"]["auth"],
            "chat_gpt_o_auth"
        );
        let rows = project_team_model_routes(
            models,
            BTreeMap::from([(("openai".into(), "gpt-fixture".into()), route)]),
            None,
        )
        .unwrap();
        assert_eq!(rows[0]["provider_id"], "openai");
        assert_eq!(rows[0]["canSelect"], false);
        assert_eq!(rows[0]["team_route"]["model_provider"], "openai-responses");
        assert_eq!(rows[0]["team_route"]["credential_id"], "openai");
        assert_eq!(
            rows[0]["team_route"]["model_profile"]["models"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            rows[0]["team_route"]["model_profile"]["credential"]["source"],
            "host_managed"
        );
        assert!(rows[0]["team_route"]["model_profile"]["extra"]
            .get("headers")
            .is_none());
        assert!(rows[0]["team_route"]["model_profile"]["connection"]
            .get("protocol_profiles")
            .is_none());
    }
}
