//! Build the full orchestrator pipeline from an [`Argv`].
//!
//! **F2-01**: the ~270-line runtime wiring was lifted into the desktop
//! composition root — [`harness_runtime::desktop::build`] now assembles the orchestrator
//! pipeline from a deterministic [`harness_runtime::desktop::DesktopConfig`]. This module
//! keeps the *env/argv-reading* half: it resolves every `DesktopConfig` field
//! from `Argv` + `std::env` (the bridge-server fills the same config without
//! ever touching the process environment), then delegates the actual assembly.
//!
//! The wiring that now lives in `harness-runtime::desktop` (`harness-runtime/src/desktop/mod.rs`):
//!
//! 1. `platform-posix` provides `HttpTransport` + `Clock` +
//!    `SecureStorage`.
//! 2. The llm-runtime transport bridge is built from `cfg.api_base`
//!    (default `https://api.anthropic.com`); credentials use named provider accounts.
//! 3. `llm_runtime::oauth::anthropic::ClaudeAiOAuthClient` wraps the credential manager so
//!    `/login` + `/logout` have a real handle.
//! 4. `orchestrator::ConversationOrchestrator` is constructed with
//!    `test_support` fillers for the hook/memory slots and — because the CLI
//!    sets `use_noop_permission_gate: true` — the always-allow
//!    `NoOpPermissionGate`.
//! 5. `command-api::RegistrySlashDispatcher` wraps the `CommandRegistry`
//!    populated through the desktop composition root.

use crate::argv::Argv;
use async_trait::async_trait;
use client::protocol::permission::PermissionRequest as PermissionRequestDto;
use harness_runtime::desktop::{build, DesktopConfig, DesktopRuntime};
use lingxi_core::host::{OrchestratorHandle, OutputStream};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Arc;

struct CliDesktopDiagnostics;
#[async_trait]
impl harness_runtime::desktop::DesktopDiagnosticSink for CliDesktopDiagnostics {
    async fn stderr_line(&self, line: &str) {
        eprintln!("{line}");
    }
}

/// The desktop runtime and the CLI-specific background-session owner.
///
/// The same assembled runtime lives until the CLI session ends, including its
/// watcher guards and other internal session resources. Field access delegates
/// to it so host callers use the original handles instead of a projection.
pub struct Runtime {
    desktop: Box<DesktopRuntime>,
    /// Unit-test credential fixture lifetime; never compiled into a host build.
    #[cfg(test)]
    test_home: Option<tempfile::TempDir>,
    /// CLI-owned forker retained for live authority binding and regression checks.
    pub(crate) background_forker: Option<Arc<crate::bg_session_forker::CliBgSessionForker>>,
}

impl Drop for Runtime {
    fn drop(&mut self) {
        // Allocation keepers are not foreground-session launch authority.
        self.desktop
            .orchestrator
            .close_background_producer_admission();
    }
}

impl std::ops::Deref for Runtime {
    type Target = DesktopRuntime;

    fn deref(&self) -> &Self::Target {
        &self.desktop
    }
}

impl std::ops::DerefMut for Runtime {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.desktop
    }
}

/// Build-result for the TUI startup path. (M6-03)
///
pub(crate) struct CapturedTuiResume {
    pub messages: Vec<session::jsonl::JsonlMessage>,
    pub entries: Vec<session::jsonl::JsonlMessage>,
    pub authority: session::jsonl::writer::TranscriptFileAuthority,
}

/// Returns the standard [`Runtime`] plus the bridge receiver the TUI
/// drains for streaming events. The orchestrator inside `runtime` is
/// constructed with a [`tui_core::orchestrator_bridge::BridgeOutputStream`] as its `output`,
/// so every `emit_text` / `emit_tool_call` / `emit_end_turn` lands on
/// `bridge_rx` as a [`tui_core::orchestrator_bridge::TurnEvent`].
pub struct TuiBuild {
    /// Exact transcript used to hydrate a resumed runtime before startup hooks.
    pub(crate) captured_resume: Option<CapturedTuiResume>,
    /// Source identity for a read-only resume without a transcript writer.
    pub(crate) resume_transcript_path: Option<std::path::PathBuf>,
    pub(crate) resume_transcript_authority: Option<session::jsonl::writer::TranscriptFileAuthority>,
    /// Exact launch settings and managed policy cache used by account actions.
    pub provider_account_config: Arc<DesktopConfig>,
    pub initial_draft: Option<String>,
    pub message_anchor: Option<String>,
    /// Reload the exact Fusion sources admitted by this CLI session.
    pub fusion_layers: Arc<
        dyn Fn() -> Result<Vec<lingxi_core::host::fusion_strategy::FusionSettingsLayer>, String>
            + Send
            + Sync,
    >,
    /// Standard runtime bundle.
    pub runtime: Runtime,
    /// Managed model allowlist snapshot resolved from the same desktop config
    /// used to build `runtime`. The raw projection preserves Native UTF-16
    /// entries for the TUI model picker.
    pub managed_model_allowlist: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
    /// Managed provider-id reverse map paired with `managed_model_allowlist`.
    pub managed_model_overrides: std::collections::BTreeMap<String, String>,
    /// Active settings baseline, including the exact managed overlay used to
    /// build the runtime.
    pub active_settings: lingxi_core::types::utf16_json::Utf16JsonProjection,
    /// Source-preserving managed settings overlay selected for this runtime.
    pub managed_settings: lingxi_core::types::utf16_json::Utf16JsonProjection,
    /// Incomplete managed-source diagnostics retained beside healthy settings.
    pub managed_settings_diagnostics: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
    /// The resolved boot permission mode (claude-code `initialPermissionModeFromCLI`)
    /// and whether bypass is an available Shift+Tab cycle target — seed the TUI's
    /// below-composer permission-mode indicator.
    pub initial_permission_mode: permission::PermissionMode,
    pub bypass_available: bool,
    /// Whether Shift+Tab can select Auto.
    pub auto_available: bool,
    /// Bridge receiver — the TUI render loop drains this into
    /// `tui::streaming::apply_event`.
    pub bridge_rx: tui_core::orchestrator_bridge::TurnReceiver,
    /// (MULTIMODAL.1) A clone of the bridge SENDER, handed to the TUI so its
    /// live-key turn-spawn pump (`tui::root::pump_turn`) can emit `TurnStarted`
    /// / `TurnEnded` on the SAME channel the orchestrator's `BridgeOutputStream`
    /// streams text/tool events onto. Both ends land on `bridge_rx`, so the
    /// spawned streaming turn's spinner + completion render through the one
    /// bridge pump. `TurnSender` is `Clone`, so cloning it here does not
    /// disturb the `BridgeOutputStream` that owns the original.
    pub turn_tx: tui_core::orchestrator_bridge::TurnSender,
    /// Event-driven workflow lifecycle/progress feed. The TUI merges these
    /// updates into `turn_tx`; this is deliberately separate from the
    /// orchestrator output receiver so workflow pushes cannot be starved by a
    /// slow transcript renderer.
    pub workflow_events: Option<
        tokio::sync::mpsc::UnboundedReceiver<harness_runtime::desktop::DesktopWorkflowEvent>,
    >,
    /// (TUI-PERM) Receiver for the injected `TuiPermissionGate`'s exchanges.
    /// Threaded into `session::Runtime::with_permission_rx` so the TUI's
    /// permission pump drives the interactive dialog.
    pub permission_rx: tokio::sync::mpsc::Receiver<tui_core::permission_bridge::PermissionExchange>,
    /// Receiver for interactive `AskUserQuestion` exchanges. The TUI drains
    /// this into the dedicated bottom-pane questionnaire view instead of
    /// routing those tools through the generic permission prompt.
    pub ask_user_question_rx:
        tokio::sync::mpsc::Receiver<tool_api::ask_user_question::AskUserQuestionExchange>,
    /// Receiver for interactive `computer` tool `request_access` exchanges.
    /// The TUI drains this into the dedicated approval bottom-pane view.
    pub computer_access_rx:
        tokio::sync::mpsc::Receiver<permission::computer_access::ComputerAccessExchange>,
    /// (/permissions) The gate's shared session-scoped allow-rule list. The
    /// `/permissions` editor pushes an ADDED allow rule here (in addition to
    /// the disk persist) so it takes effect THIS session — the same in-memory
    /// bucket the "always allow" dialog appends to
    /// (`TuiPermissionGate::session_allow_rules`). Deny/ask rules have no live
    /// bucket, so they are effective-next-load.
    pub session_allow_rules: std::sync::Arc<tokio::sync::Mutex<Vec<permission::PermissionRule>>>,
    /// (/permissions) The resolved settings-file roots for the interactive
    /// editor's disk writes (`permissions.{allow,ask,deny}` in
    /// user/project/local settings) and its snapshot preload — the SAME paths
    /// the gate's `AllowAlways` persist uses.
    pub permission_paths: permission::PermissionPaths,
    /// (companyAnnouncements) The merged `settings.companyAnnouncements` array
    /// (`None` unless configured). The composition root selects one (memoized)
    /// and renders it in the startup banner — CC's `LVs`/`oip()`.
    pub company_announcements: Option<Vec<String>>,
    /// Merged `settings.emojiCompletionEnabled`; absent resolves to `true` at
    /// the composition root and is applied to the mounted composer.
    pub emoji_completion_enabled: bool,
    /// Merged `settings.viewMode`; only `"focus"` currently alters the TUI
    /// boot state, but unknown values are preserved so the composition root can
    /// keep the settings reader aligned with the schema.
    pub startup_view_mode: Option<String>,
    /// Parsed `--settings` layer retained for TUI-owned command surfaces.
    pub flag_settings: Option<lingxi_core::settings::SettingsJson>,
    /// Exact user/project/local source gates for status-line provenance.
    pub status_line_source_scope: (bool, bool, bool),
}

/// Errors surfaced while building a [`Runtime`].
///
/// F2-01: the underlying assembly moved to [`harness_runtime::desktop::build`]; this enum
/// is the CLI projection of [`harness_runtime::desktop::BuildError`].
#[derive(Debug, thiserror::Error)]
pub enum InitError {
    /// API base URL resolution / construction failed.
    #[error("api base resolution failed: {0}")]
    ApiBase(String),
    /// Orchestrator construction failed (currently infallible).
    #[error("orchestrator construction failed: {0}")]
    Orchestrator(String),
    /// Durable session claim, hydration, or migration failed before startup.
    #[error("durable session state failed: {0}")]
    DurableSession(String),
    /// Secure-storage backend initialization failed.
    #[error("secure storage init failed: {0}")]
    SecureStorage(String),
    /// `sandbox.enabled` + `sandbox.failIfUnavailable` are both set but the
    /// sandbox cannot run on this host — faithful to claude-code's
    /// `isSandboxRequired()` startup refusal (sandbox-adapter.ts:479).
    #[error("sandbox required but unavailable: {0}")]
    SandboxUnavailable(String),
    /// (worktree-tmux-launch plan, Task 3) `-w`/`--worktree` was passed but
    /// the requested worktree could not be created — a hard boot failure
    /// since the user explicitly asked for an isolated worktree.
    #[error("--worktree launch failed: {0}")]
    WorktreeLaunch(String),
    /// (worktree-tmux-launch plan, Task 4) `--tmux` was passed without
    /// `-w`/`--worktree` — a hard boot failure (the flag's own doc: "requires
    /// --worktree").
    #[error("--tmux requires --worktree")]
    TmuxRequiresWorktree,
    /// (worktree-tmux mode pre-flight) bare `--tmux` (native) on Windows.
    #[error("--tmux is not supported on Windows")]
    TmuxNotSupportedOnWindows,
    /// (worktree-tmux mode pre-flight) bare `--tmux` (native) but tmux is not
    /// installed; payload is the platform-specific install hint.
    #[error("tmux is not installed.\n{0}")]
    TmuxNotInstalled(String),
    /// Explicit custom-agent configuration could not be parsed.
    #[error("Invalid --agents configuration: {0}")]
    InvalidAgents(String),
    /// The embedding tool-alias map failed current runtime validation.
    #[error("Invalid toolAliases configuration: {0}")]
    InvalidToolAliases(String),
    /// The configured permission timeout is outside the runtime's valid range.
    #[error("Invalid permission timeout: {0}")]
    InvalidPermissionTimeout(String),
    /// Custom Anthropic beta headers require an API-key-backed first-party
    /// Anthropic session; OAuth and alternate providers reject them.
    #[error("--betas requires an Anthropic API key and a first-party Anthropic model")]
    InvalidCustomBetas,
    /// Settings could not be read or projected without losing their source.
    #[error(transparent)]
    Settings(#[from] lingxi_core::settings::SettingsError),
    /// Structured output schema could not be compiled for the active request.
    #[error("structured output JSON Schema compilation failed: {0}")]
    StructuredOutputSchema(#[source] lingxi_core::host::json_schema_validator::SchemaCompileError),
    /// Host-owned application execution profile was rejected before startup.
    #[error("invalid application Agent profile: {0}")]
    AppInvocation(#[source] harness_runtime::desktop::app_invocation::AppInvocationError),
    /// A Team scope failed the host-owned isolation or confinement checks.
    #[error(transparent)]
    TeamInvocation(#[from] harness_runtime::desktop::team_invocation::TeamInvocationError),
    /// A managed-policy startup refusal retains its source diagnostic until
    /// the CLI renders the error.
    #[error("{0}")]
    PolicyHelperStartup(#[source] harness_runtime::desktop::PolicyHelperStartupError),
    /// The pinned Bun semantic worker required by Native policy validation is
    /// unavailable or failed its source-keyed protocol.
    #[error("Native policy semantic worker failed: {0}")]
    NativePolicySemanticWorker(
        #[source] lingxi_core::settings::native_policy_regex::NativePolicyRegexWorkerError,
    ),
}

impl From<harness_runtime::desktop::BuildError> for InitError {
    fn from(e: harness_runtime::desktop::BuildError) -> Self {
        match e {
            harness_runtime::desktop::BuildError::AppInvocation(error) => {
                Self::AppInvocation(error)
            }
            harness_runtime::desktop::BuildError::TeamInvocation(error) => {
                Self::TeamInvocation(error)
            }
            harness_runtime::desktop::BuildError::ApiBase(m) => Self::ApiBase(m),
            harness_runtime::desktop::BuildError::InvalidAgents(m) => Self::InvalidAgents(m),
            harness_runtime::desktop::BuildError::InvalidToolAliases(m) => {
                Self::InvalidToolAliases(m)
            }
            harness_runtime::desktop::BuildError::InvalidPermissionTimeout(m) => {
                Self::InvalidPermissionTimeout(m)
            }
            harness_runtime::desktop::BuildError::Orchestrator(m) => Self::Orchestrator(m),
            harness_runtime::desktop::BuildError::DurableSession(m) => Self::DurableSession(m),
            harness_runtime::desktop::BuildError::SecureStorage(m) => Self::SecureStorage(m),
            harness_runtime::desktop::BuildError::SandboxUnavailable(m) => {
                Self::SandboxUnavailable(m)
            }
            harness_runtime::desktop::BuildError::WorktreeLaunch(m) => Self::WorktreeLaunch(m),
            harness_runtime::desktop::BuildError::TmuxRequiresWorktree => {
                Self::TmuxRequiresWorktree
            }
            harness_runtime::desktop::BuildError::TmuxNotSupportedOnWindows => {
                Self::TmuxNotSupportedOnWindows
            }
            harness_runtime::desktop::BuildError::TmuxNotInstalled(m) => Self::TmuxNotInstalled(m),
            harness_runtime::desktop::BuildError::InvalidCustomBetas => Self::InvalidCustomBetas,
            harness_runtime::desktop::BuildError::Settings(error) => Self::Settings(error),
            harness_runtime::desktop::BuildError::StructuredOutputSchema(error) => {
                Self::StructuredOutputSchema(error)
            }
            harness_runtime::desktop::BuildError::PolicyHelperStartup(error) => {
                Self::PolicyHelperStartup(error)
            }
            harness_runtime::desktop::BuildError::NativePolicySemanticWorker(error) => {
                Self::NativePolicySemanticWorker(error)
            }
        }
    }
}

/// A no-op [`PermissionRequestSink`] for the CLI path.
///
/// The CLI builds with `use_noop_permission_gate: true`, so
/// [`harness_runtime::desktop::build`] binds the always-allow `NoOpPermissionGate` and
/// NEVER constructs an `AdapterPermissionGate` — the sink is therefore never
/// invoked. It exists only to satisfy `build`'s signature (the bridge-server
/// passes a real WS-backed sink instead).
pub(crate) struct NoopPermissionRequestSink;

#[async_trait]
impl client::adapter::PermissionRequestSink for NoopPermissionRequestSink {
    async fn emit_request(&self, _request: PermissionRequestDto) {
        // Unreachable on the CLI path (NoOpPermissionGate never emits).
        debug_assert!(false, "CLI uses NoOpPermissionGate — no request is emitted");
    }
}

/// Resolve the API base URL: honours `LINGXI_API_BASE_URL` (used by tests
/// to inject a mock), otherwise the canonical Anthropic endpoint.
#[must_use]
pub fn resolve_api_base() -> String {
    std::env::var("LINGXI_API_BASE_URL").unwrap_or_else(|_| "https://api.anthropic.com".to_string())
}

/// Which file setting-sources to load, from claude-code `--setting-sources
/// <user,project,local>`. `None` (flag absent) ⟶ ALL sources (the default:
/// both layers). A comma-separated list gates the user / project layers; the
/// `env` + `defaults` layers always apply.
///
/// NOTE: lingxi has no separate "local" (`settings.local.json`) layer; claude's
/// `local` source is mapped onto the project layer here (so `--setting-sources
/// local` still loads the project `.lingxi/settings.json`).
#[must_use]
pub(crate) fn setting_source_flags(setting_sources: Option<&str>) -> (bool, bool) {
    match setting_sources {
        None => (true, true),
        Some(s) => {
            let listed: Vec<String> = s
                .split(',')
                .map(|x| x.trim().to_ascii_lowercase())
                .collect();
            let include_user = listed.iter().any(|x| x == "user");
            // `local` has no distinct lingxi layer → fold onto `project`.
            let include_project = listed.iter().any(|x| x == "project" || x == "local");
            (include_user, include_project)
        }
    }
}

pub(crate) fn settings_file_source_flags(setting_sources: Option<&str>) -> (bool, bool, bool) {
    let Some(setting_sources) = setting_sources else {
        return (true, true, true);
    };
    let listed = setting_sources
        .split(',')
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .collect::<Vec<_>>();
    (
        listed.iter().any(|source| source == "user"),
        listed.iter().any(|source| source == "project"),
        listed.iter().any(|source| source == "local"),
    )
}

/// Parse `--mcp-config <configs...>` entries into MCP server configs. Each
/// entry is either an existing JSON file path (read from disk) or an inline
/// JSON string; both accept the `{ "mcpServers": {...} }` envelope or a bare
/// server map (claude-code's `parsed.mcpServers || parsed`). Malformed entries
/// are reported to stderr and skipped (non-fatal). Returns `[]` when the flag
/// is absent.
#[must_use]
pub(crate) fn parse_cli_mcp_servers(entries: Option<&Vec<String>>) -> Vec<mcp::McpServerConfig> {
    let mut out = Vec::new();
    let Some(entries) = entries else { return out };
    for entry in entries {
        let content = if std::path::Path::new(entry).is_file() {
            match std::fs::read_to_string(entry) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("lingxi-cli: cannot read --mcp-config file {entry}: {e}");
                    continue;
                }
            }
        } else {
            entry.clone()
        };
        if content.trim().is_empty() {
            continue;
        }
        // CLI-provided servers carry Dynamic scope, matching the oracle's
        // `--mcp-config` handler, which stamps `{...ws, scope:"dynamic"}` on
        // every entry: they are never `.mcp.json` project-approval-gated
        // (`mcp::server_gate` only gates `ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)`). Precedence
        // over discovered servers is enforced by the name-merge in
        // `harness_runtime::desktop::build`, not the scope.
        match mcp::json_config::parse_mcp_json_in_source_order(&content, mcp::ConfigScope::Dynamic)
        {
            Ok(cfgs) => out.extend(cfgs.into_iter().map(|mut cfg| {
                cfg.metadata.cli_owned = true;
                cfg
            })),
            Err(e) => eprintln!("lingxi-cli: invalid --mcp-config entry: {e}"),
        }
    }
    out
}

/// Load merged settings once per `(cwd, include_user, include_project)` and
/// reuse the snapshot for every boot helper below.
fn load_scoped_settings(
    include_user: bool,
    include_project: bool,
) -> Option<lingxi_core::settings::EffectiveSettings> {
    let project_dir = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    load_scoped_settings_at(&project_dir, include_user, include_project)
}

fn load_scoped_settings_at(
    project_dir: &std::path::Path,
    include_user: bool,
    include_project: bool,
) -> Option<lingxi_core::settings::EffectiveSettings> {
    type Key = (std::path::PathBuf, bool, bool, u64);
    static CACHE: std::sync::Mutex<Option<(Key, lingxi_core::settings::EffectiveSettings)>> =
        std::sync::Mutex::new(None);
    let env: std::collections::BTreeMap<String, String> = std::env::vars().collect();
    let revision = settings_revision(project_dir, include_user, include_project, &env);
    let key = (
        project_dir.to_path_buf(),
        include_user,
        include_project,
        revision,
    );
    {
        let guard = CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((cached_key, settings)) = guard.as_ref() {
            if *cached_key == key {
                return Some(settings.clone());
            }
        }
    }
    let inputs = lingxi_core::settings::LoadInputs {
        env: &env,
        project_dir,
        defaults: lingxi_core::settings::schema::SettingsJson::default(),
    };
    let loaded =
        lingxi_core::settings::Settings::load_scoped(inputs, include_user, include_project).ok()?;
    *CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some((key, loaded.clone()));
    Some(loaded)
}

fn settings_revision(
    project_dir: &std::path::Path,
    include_user: bool,
    include_project: bool,
    env: &std::collections::BTreeMap<String, String>,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    include_user.hash(&mut hasher);
    include_project.hash(&mut hasher);
    if include_user {
        settings_file_revision(
            lingxi_core::settings::loader::user_settings_path().as_deref(),
            &mut hasher,
        );
    }
    if include_project {
        settings_file_revision(
            Some(lingxi_core::settings::loader::project_settings_path(project_dir).as_path()),
            &mut hasher,
        );
        settings_file_revision(
            Some(lingxi_core::settings::loader::local_settings_path(project_dir).as_path()),
            &mut hasher,
        );
    }
    for (key, value) in env {
        key.hash(&mut hasher);
        value.hash(&mut hasher);
    }
    hasher.finish()
}

fn settings_file_revision(path: Option<&std::path::Path>, hasher: &mut DefaultHasher) {
    let Some(path) = path else {
        0u8.hash(hasher);
        return;
    };
    path.hash(hasher);
    match std::fs::metadata(path) {
        Ok(metadata) => {
            metadata.len().hash(hasher);
            metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_nanos())
                .hash(hasher);
        }
        Err(_) => 0u8.hash(hasher),
    }
}

/// Load the merged settings `providers` object, honoring `--setting-sources`.
///
/// Uses the resolved session project directory, matching the hook loader even
/// when a pane worker's inherited process directory differs. Returns `None` on any load failure or
/// when no `providers` block is set; callers then fall back to built-in
/// profiles only.
fn load_provider_profiles(
    project_dir: &std::path::Path,
    include_user: bool,
    include_project: bool,
) -> Option<std::collections::BTreeMap<String, serde_json::Value>> {
    load_scoped_settings_at(project_dir, include_user, include_project)
        .and_then(|eff| eff.settings.providers)
}

/// Load the merged `settings.axScreenReader` (project + user + env layers,
/// gated by `--setting-sources`) — the lowest-precedence source for the
/// [`crate::ax_screen_reader`] gate (below the env var and `--ax-screen-reader`
/// flag). `None` when unset / on any load failure, so the gate falls back to
/// its "off" default.
pub(crate) fn load_settings_ax_screen_reader(argv: &Argv) -> Option<bool> {
    if argv.restricted_enabled() {
        return parse_flag_settings(argv.settings.as_deref())
            .and_then(|settings| settings.ax_screen_reader);
    }
    let (include_user, include_project) = setting_source_flags(argv.setting_sources.as_deref());
    load_scoped_settings(include_user, include_project)
        .and_then(|eff| eff.settings.ax_screen_reader)
}

/// Load the merged `settings.alwaysThinkingEnabled` (project + user + env
/// layers) — claude-code `qIe()`'s `if(e.alwaysThinkingEnabled===!1)return!1`.
/// Folded into the boot session `ThinkingConfig` by
/// [`llm_runtime::model::thinking::session_thinking_from_env`] (a `MAX_THINKING_TOKENS`
/// env var / `--max-thinking-tokens` flag budget pre-empts it). `None` when
/// unset / on any load failure → the resolver keeps thinking on (adaptive).
fn load_always_thinking_enabled(
    project_dir: &std::path::Path,
    include_user: bool,
    include_project: bool,
) -> Option<bool> {
    load_scoped_settings_at(project_dir, include_user, include_project)
        .and_then(|eff| eff.settings.always_thinking_enabled)
}

/// Load the persisted `settings.model` (the `/model` picker writes it via
/// `crate::model_selection`, wired in `mode.rs`'s
/// `on_switch_model`). Used as the default model when
/// `--model` is absent, so the picker choice survives a restart. `None` when
/// unset / on any load failure → the caller keeps the built-in default.
fn load_settings_model(
    project_dir: &std::path::Path,
    include_user: bool,
    include_project: bool,
) -> Option<String> {
    load_scoped_settings_at(project_dir, include_user, include_project)
        .and_then(|eff| eff.settings.model)
        .filter(|m| !m.trim().is_empty())
}

/// Load the merged `settings.plansDirectory` (project + user + env layers) —
/// the custom plan-file directory (206 `iT`). `None` when unset/blank; the
/// orchestrator resolves + containment-checks it against the project root.
fn load_settings_plans_directory(
    project_dir: &std::path::Path,
    include_user: bool,
    include_project: bool,
) -> Option<String> {
    load_scoped_settings_at(project_dir, include_user, include_project)
        .and_then(|eff| eff.settings.plans_directory)
        .filter(|d| !d.trim().is_empty())
}

/// Load the merged `settings.companyAnnouncements` (project + user + env
/// layers) — the startup announcement strings CC shows via `LVs`/`oip()`.
/// `None` when unset; the TUI composition root selects one (memoized) and
/// renders it in the startup banner.
fn load_settings_company_announcements(
    include_user: bool,
    include_project: bool,
) -> Option<Vec<String>> {
    load_scoped_settings(include_user, include_project)
        .and_then(|eff| eff.settings.company_announcements)
}

/// Load the merged `settings.emojiCompletionEnabled`, honoring the same
/// `--setting-sources` scope as the rest of the interactive UI settings.
fn load_settings_emoji_completion_enabled(
    include_user: bool,
    include_project: bool,
) -> Option<bool> {
    load_scoped_settings(include_user, include_project)
        .and_then(|eff| eff.settings.emoji_completion_enabled)
}

/// Load the merged `settings.viewMode`, honoring the same `--setting-sources`
/// scope as the rest of the interactive UI settings.
fn load_settings_view_mode(include_user: bool, include_project: bool) -> Option<String> {
    load_scoped_settings(include_user, include_project).and_then(|eff| eff.settings.view_mode)
}

/// Load the merged `settings.claudeMdExcludes` (project + user + env layers) —
/// glob patterns / absolute paths of `LINGXI.md` files to exclude from the
/// system prompt (claude-code `isLingxiMdExcluded`). Empty when unset.
pub(crate) fn load_lingxi_md_excludes_at(
    cwd: &std::path::Path,
    include_user: bool,
    include_project: bool,
) -> Vec<String> {
    load_scoped_settings_at(cwd, include_user, include_project)
        .and_then(|eff| eff.settings.lingxi_md_excludes)
        .unwrap_or_default()
}

/// Load the merged settings `routing` object (project + user + env layers).
///
/// Mirrors [`load_provider_profiles`] but reads the `routing` field. Returns
/// `None` on any load failure or when no `routing` block is set; callers then
/// fall back to the default (empty) routing config.
fn load_routing(
    project_dir: &std::path::Path,
    include_user: bool,
    include_project: bool,
) -> Option<serde_json::Value> {
    load_scoped_settings_at(project_dir, include_user, include_project)
        .and_then(|eff| eff.settings.routing)
}

/// Forward supported CLI rules to the policy gate. A comma inside a
/// different tool's content rule must never become a separate grant.
fn cli_tool_permission_rules(
    allowed: Option<&[String]>,
    denied: Option<&[String]>,
) -> Vec<permission::PermissionRule> {
    use permission::{
        PermissionBehavior, PermissionRule, PermissionRuleSource, PermissionRuleValue,
    };
    let mut rules = Vec::new();
    for (values, behavior) in [
        (allowed, PermissionBehavior::Allow),
        (denied, PermissionBehavior::Deny),
    ] {
        for value in values.unwrap_or_default() {
            let mut depth = 0usize;
            let mut escaped = false;
            for entry in value.split(|c: char| {
                if std::mem::take(&mut escaped) {
                    return false;
                }
                match c {
                    '\\' => escaped = true,
                    '(' => depth += 1,
                    ')' => depth = depth.saturating_sub(1),
                    ',' if depth == 0 => return true,
                    _ => {}
                }
                false
            }) {
                let name = entry.trim();
                let parsed = PermissionRuleValue::from_rule_string(name);
                let read =
                    parsed.tool_name == "Read" && (name == "Read" || name.starts_with("Read("));
                let mcp = name.strip_prefix("mcp__").is_some_and(|server| {
                    !server.is_empty()
                        && server
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "_-.*".contains(c))
                });
                // A denied shell cannot replace dedicated search. Never turn
                // search opt-in or a command pattern into a whole-tool grant.
                let denied_search = behavior == PermissionBehavior::Deny
                    && matches!(name, "Bash" | "Glob" | "Grep");
                if !read
                    && !mcp
                    && !denied_search
                    && parsed.tool_name != "Agent"
                    && name != "SendMessage"
                {
                    continue;
                }
                rules.push(PermissionRule {
                    value: parsed,
                    behavior,
                    source: PermissionRuleSource::CliArg,
                });
            }
        }
    }
    rules
}

#[test]
fn search_cli_rules_only_forward_explicit_whole_tool_denials() {
    let rules = cli_tool_permission_rules(
        Some(&["Bash,Glob,Grep".into()]),
        Some(&["Bash(echo a,Glob,b),Bash,Grep,Glob".into()]),
    );
    assert_eq!(rules.len(), 3);
    for (rule, name) in rules.iter().zip(["Bash", "Grep", "Glob"]) {
        assert_eq!(rule.value.tool_name, name);
        assert!(rule.value.rule_content.is_none());
        assert_eq!(rule.behavior, permission::PermissionBehavior::Deny);
    }
}

#[test]
fn mcp_cli_rules_retain_provenance_and_skip_nested_text() {
    let rules = cli_tool_permission_rules(
        Some(&["Bash(echo a,mcp__nested,b), mcp__fixture__echo".into()]),
        Some(&["mcp__fixture__other".into(), "mcp__second__*".into()]),
    );
    assert_eq!(rules.len(), 3);
    assert_eq!(rules[0].value.tool_name, "mcp__fixture__echo");
    assert_eq!(rules[0].behavior, permission::PermissionBehavior::Allow);
    assert_eq!(rules[1].behavior, permission::PermissionBehavior::Deny);
    assert_eq!(rules[2].value.tool_name, "mcp__second__*");
    assert!(rules
        .iter()
        .all(|r| r.source == permission::PermissionRuleSource::CliArg));
}

#[test]
fn send_message_cli_rules_require_a_direct_entry() {
    let rules = cli_tool_permission_rules(
        Some(&["Agent,SendMessage,Bash(a,SendMessage,b),SendMessage(broken".into()]),
        Some(&["SendMessage".into()]),
    );
    assert_eq!(rules.len(), 3);
    assert_eq!(rules[0].value.tool_name, "Agent");
    assert_eq!(rules[1].value.tool_name, "SendMessage");
    assert_eq!(rules[1].behavior, permission::PermissionBehavior::Allow);
    assert_eq!(rules[2].value.tool_name, "SendMessage");
    assert_eq!(rules[2].behavior, permission::PermissionBehavior::Deny);
    assert!(rules
        .iter()
        .all(|rule| rule.source == permission::PermissionRuleSource::CliArg));
}

#[test]
fn agent_cli_rules_keep_content_source_and_aliases() {
    let rules = cli_tool_permission_rules(
        Some(&["Bash(echo a,Agent,b), Agent(Plan)".into()]),
        Some(&["Task(Explore),Agent,Agent(broken".into()]),
    );
    assert_eq!(rules.len(), 3);
    assert!(rules.iter().all(|rule| rule.value.tool_name == "Agent"
        && rule.source == permission::PermissionRuleSource::CliArg));
    assert_eq!(rules[0].behavior, permission::PermissionBehavior::Allow);
    assert_eq!(rules[0].value.rule_content_text(), Some("Plan"));
    assert_eq!(rules[1].behavior, permission::PermissionBehavior::Deny);
    assert_eq!(rules[1].value.rule_content_text(), Some("Explore"));
    assert_eq!(rules[2].behavior, permission::PermissionBehavior::Deny);
    assert!(rules[2].value.rule_content.is_none());
}

#[test]
fn cli_read_rules_retain_scope_and_ignore_nested_or_malformed_grants() {
    let rules = cli_tool_permission_rules(
        Some(&["Bash(echo x,Read,y), Read(./src/**),Read(unfinished".into()]),
        Some(&["Read(./private/**),Read".into()]),
    );
    assert_eq!(rules.len(), 3);
    assert_eq!(
        rules[0].value,
        permission::PermissionRuleValue::from_rule_string("Read(./src/**)")
    );
    assert_eq!(rules[0].behavior, permission::PermissionBehavior::Allow);
    assert_eq!(rules[1].behavior, permission::PermissionBehavior::Deny);
    assert_eq!(rules[2].value.tool_name, "Read");
    assert!(rules
        .iter()
        .all(|r| r.source == permission::PermissionRuleSource::CliArg));
}

/// Resolve a deterministic [`DesktopConfig`] from `Argv` + `std::env`.
///
/// **F2-01**: this is the *only* half of the old `build_runtime` that remains
/// in `apps/cli` — every env / argv / `dirs` read that the engine-tier
/// `harness_runtime::desktop::build` must NOT perform (so the bridge-server can build an
/// identical runtime without touching the process environment). Each field
/// mirrors the concrete read the pre-lift `build_runtime` made:
///
/// - `api_base` ← `resolve_api_base()` (env `LINGXI_API_BASE_URL`).
/// - model credentials are resolved only from named provider accounts.
/// - `cwd` ← `std::env::current_dir()` (the process has already `chdir`'d into
///   any `--cwd`).
/// - `lingxi_home` ← config-home (`$LINGXI_CONFIG_DIR` else `~/.claude`, via
///   `run::lingxi_home_dir`) — the hook / agents / settings loader root.
/// - `default_model` ← `Argv::model`, else the desktop default.
/// - `fallback_model` ← `Argv::fallback_model`, but ONLY in `--print` mode
///   (claude-code restricts `--fallback-model` to non-interactive runs); the
///   interactive TUI path resolves it to `None`.
/// - `provider_profiles` ← settings `providers` block (`load_provider_profiles`).
/// - `routing` ← settings `routing` block (`load_routing`).
/// - `mcp_paths` ← `[<cwd>/.mcp.json, ~/.lingxi.json]` (project `.mcp.json`
///   preferred over the user/global `mcpServers` inside `~/.lingxi.json`, matching
///   claude-code's user/project MCP scopes).
/// - `use_noop_permission_gate` ← `true` (the CLI always binds the always-allow
///   `NoOpPermissionGate`; a transport binds `AdapterPermissionGate`).
/// - `permission_mode` ← the CLI-resolved session mode threaded in by `run_cli`
///   (`initialPermissionModeFromCLI`), replacing the previously hardwired
///   `Default`.
#[must_use]
pub(crate) fn resolve_desktop_config(
    argv: &Argv,
    permission_mode: permission::PermissionMode,
) -> DesktopConfig {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    resolve_desktop_config_at(argv, permission_mode, cwd)
}

/// Project settings follow the restored workspace; explicit relative --add-dir
/// arguments remain relative to the directory where the CLI was invoked.
pub(crate) fn resolve_resumed_desktop_config_at(
    argv: &Argv,
    permission_mode: permission::PermissionMode,
    cwd: std::path::PathBuf,
) -> DesktopConfig {
    let launch_cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let mut cfg = resolve_desktop_config_at(argv, permission_mode, cwd);
    for path in &mut cfg.add_dir {
        *path = crate::background_launch::resolve_add_dir_at(path, &launch_cwd);
    }
    cfg
}

/// Resolve the same safe-mode and bare flags for engine startup and MCP inspection.
pub(crate) fn customization_gates(argv: &Argv) -> harness_runtime::desktop::CustomizationGates {
    // (M3 cc2.1.198) `--safe-mode` / `--bare` customization gates. Mirrors the
    // binary's `Ql()`/`xd()` predicates: flag OR truthy env (`run_cli` exports
    // the env for children; a pre-set env also activates the mode, e.g. a
    // subagent inheriting `CLAUDE_CODE_SAFE_MODE`).
    harness_runtime::desktop::CustomizationGates {
        safe_mode: argv.safe_mode
            || lingxi_core::host::env::is_env_truthy(
                std::env::var("LINGXI_SAFE_MODE").ok().as_deref(),
            ),
        bare: argv.bare
            || lingxi_core::host::env::is_env_truthy(
                std::env::var("LINGXI_SIMPLE").ok().as_deref(),
            ),
    }
}

/// Resolve project-scoped configuration against an explicit session directory.
/// Pane children use their authenticated launch cwd without mutating process cwd.
pub(crate) fn resolve_desktop_config_at(
    argv: &Argv,
    permission_mode: permission::PermissionMode,
    cwd: std::path::PathBuf,
) -> DesktopConfig {
    let lingxi_home = crate::run::lingxi_home_dir();
    let restricted = argv.restricted_enabled();
    if let Some(settings) = argv.settings.as_deref() {
        let _ = mcp::enterprise_policy::install_flag_settings_env(flag_settings_env(settings));
    }
    let mut project_mcp_path = cwd.join(".mcp.json");
    // User/global-scope MCP servers live INSIDE `~/.lingxi.json` (top-level
    // `mcpServers`), exactly like claude-code — NOT a standalone file under the
    // OS config dir. The loader reads only that key
    // (`mcp::parse_global_config_mcp_servers`).
    let mut global_mcp_path = migrations::global_config::global_config_path()
        .unwrap_or_else(|| std::path::PathBuf::from("/dev/null"));

    let gates = customization_gates(argv);

    // `--strict-mcp-config` (claude-code main.tsx:1586): "Only use MCP servers
    // from --mcp-config, ignoring all other MCP configurations." Null the
    // discovered project/global `.mcp.json` paths so `build()` loads NO ambient
    // servers; the `--mcp-config` servers (parsed into `cli_mcp_servers` below
    // and merged in `build()`) become the only source.
    //
    // (M3 cc2.1.198) `--safe-mode` nulls the SAME discovered paths (binary `fQ`:
    // `if(Hc("mcpAutoDiscovered"))return{servers:L2(),…}` — only flag-supplied
    // servers survive, exactly the strict-mcp-config shape). `--bare` does NOT
    // (`V5d.mcpAutoDiscovered:!1`; its help never lists MCP among the skips).
    if argv.strict_mcp_config || gates.disables_mcp_discovery() {
        // Use a fresh path that cannot exist instead of `/dev/null`: the MCP
        // loader treats an existing empty file as malformed JSON and would
        // otherwise emit three spurious warnings in every strict child.
        let nonexistent =
            std::env::temp_dir().join(format!(".lingxi-no-mcp-config-{}", uuid::Uuid::new_v4()));
        project_mcp_path = nonexistent.clone();
        global_mcp_path = nonexistent;
    }

    // `--mcp-config <configs...>` (claude-code: "Load MCP servers from JSON files
    // or strings"): parse each entry — an existing file path is read; anything
    // else is treated as an inline JSON string — into server configs that
    // `build()` merges OVER the discovered servers (CLI wins on name collision).
    let cli_mcp_servers = parse_cli_mcp_servers(argv.mcp_config.as_ref());

    // `--setting-sources <user,project,local>`: gate which file setting layers
    // the provider/routing/claudeMdExcludes loaders read (env + defaults always
    // apply). `None` ⟶ all sources (default behavior).
    let (incl_user, incl_project) = if restricted {
        (false, false)
    } else {
        setting_source_flags(argv.setting_sources.as_deref())
    };
    let flag_settings_source = read_flag_settings_source_checked(argv.settings.as_deref())
        .ok()
        .flatten();
    let flag_settings: Option<lingxi_core::settings::SettingsJson> = flag_settings_source
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok());

    let mut default_model = DesktopConfig::default().default_model;
    // Persisted `model` from settings.json (written by the `/model` picker) so the
    // last choice survives a restart. `--model` still wins below.
    //
    // Precedence mirrors claude-code's D4 main-model resolution
    // (`e = r !== void 0 ? r : process.env.ANTHROPIC_MODEL ?? Mi()?.model`):
    // `--model` > `ANTHROPIC_MODEL` env > settings-derived model. The
    // settings-derived value already folds the `LINGXI_MODEL` settings-env layer
    // (kept — deliberate lingxi design); the literal `ANTHROPIC_MODEL` name is
    // added here because this repo keeps `ANTHROPIC_*` env names verbatim
    // (ANTHROPIC_DEFAULT_*_MODEL) and CC honors it directly.
    if let Some(persisted) = load_settings_model(&cwd, incl_user, incl_project) {
        default_model = persisted;
    }
    if let Some(flag_model) = flag_settings
        .as_ref()
        .and_then(|settings| settings.model.clone())
        .filter(|model| !model.trim().is_empty())
    {
        default_model = flag_model;
    }
    let mut default_model_env_pinned = false;
    if let Some(env_model) = std::env::var("ANTHROPIC_MODEL")
        .ok()
        .filter(|m| !m.trim().is_empty())
    {
        default_model = env_model;
        default_model_env_pinned = true;
    }
    if let Some(m) = &argv.model {
        default_model.clone_from(m);
    }
    // Opus-fallback: `--fallback-model` parses unconditionally (`argv.rs`) but
    // claude-code only HONORS it in `--print`/non-interactive mode
    // (`main.tsx:1000` "only works with --print"). Mirror that SOFT restriction
    // here — the interactive TUI path leaves it `None`, so the turn_loop's
    // 529-overload interception stays a no-op for interactive sessions.
    let fallback_model = if argv.print {
        argv.fallback_model.clone()
    } else {
        None
    };
    // `--max-turns` / `--max-budget-usd` are documented "only works with --print"
    // (`main.tsx`). Mirror that SOFT restriction: the interactive TUI/REPL path
    // leaves both unset, so the orchestrator's turn / cost caps stay inert outside
    // `--print` (the flags still PARSE regardless — honoring is the consumer's job).
    let max_turns = if argv.print { argv.max_turns } else { None };
    let max_budget_usd = if argv.print {
        argv.max_budget_usd
    } else {
        None
    };
    // `--json-schema` is structured-output, "only works with --print". Parse the
    // Preserve exact JSON strings and property names (print-gated). An unparseable schema is
    // dropped → structured output simply does not activate (the turn runs normally).
    let json_schema = if argv.print {
        argv.json_schema
            .as_ref()
            .and_then(|s| lingxi_core::types::utf16_json::Utf16JsonProjection::parse(s).ok())
    } else {
        None
    };
    // `--no-stream` is always honoured in the baseline pipeline (only the
    // batched constructor is wired). Read the flag to silence the unused-field
    // warning and preserve the pre-lift behavior.
    let _ = argv.no_stream;
    let build_info = harness_runtime::desktop::BuildInfo::new(
        env!("CARGO_PKG_VERSION"),
        option_env!("LINGXI_GIT_SHA_SHORT").unwrap_or("unknown"),
    );
    let api_base = resolve_api_base();
    let anthropic_client_metadata = host_identity::native_anthropic_client_metadata_for_host(
        &api_base,
        "lingxi-cli",
        build_info.version,
    );

    {
        let mut __desktop_config = DesktopConfig::default();
        __desktop_config.initial_conversation_mode =
            Some(lingxi_core::host::session_context::ConversationMode::Code);
        __desktop_config.build_info = build_info;
        __desktop_config.diagnostics = Some(Arc::new(CliDesktopDiagnostics));
        __desktop_config.native_policy_warning_logger =
            crate::logging::native_policy_warning_logger(argv);
        __desktop_config.composition = None;
        __desktop_config.defer_session_start = false;
        __desktop_config.connect_mcp_in_background = false;
        __desktop_config.session_transcript_path = None;
        __desktop_config.session_transcript_authority = None;
        __desktop_config.session_resume_snapshot = None;
        __desktop_config.session_resume_cost = None;
        __desktop_config.max_structured_output_retries = 5;
        __desktop_config.inline_visualization = false;
        __desktop_config.private_pages = false;
        // The CLI does not open local apps.
        __desktop_config.local_apps = false;
        __desktop_config.mcp_services_factory = None;
        __desktop_config.user_agent_environment = None;
        __desktop_config.request_identity = None;
        __desktop_config.anthropic_compatible_version = None;
        __desktop_config.native_thinking_display = None;
        __desktop_config.enable_automation_scheduler = true;
        __desktop_config.host_workspace_trusted = None;
        __desktop_config.insights_policy_gate = None;
        __desktop_config.mod_render_surface = None;
        // Named accounts in the actual native credential domain are the only
        // model credential authority for CLI sessions.
        __desktop_config.isolated_credential_storage = false;
        __desktop_config.credential_storage_policy =
            lingxi_core::host::CredentialStoragePolicy::NativePreferred;
        __desktop_config.injected_plugin_secrets = std::collections::BTreeMap::new();
        __desktop_config.api_base = api_base;
        __desktop_config.anthropic_client_metadata = anthropic_client_metadata;
        __desktop_config.cwd = cwd.clone();
        // The CLI is a local host. Native Windows mapped-drive roots need a
        // separate filesystem-boundary resolver before they can be advertised.
        __desktop_config.remote_workspace = false;
        __desktop_config.diskless = false;
        __desktop_config.trusted_network_directories = Vec::new();
        __desktop_config.lingxi_home = lingxi_home;
        __desktop_config.default_model = default_model;
        // Only a `--model` flag is an EXPLICIT choice. (An `ANTHROPIC_MODEL`
        // env pin is carried separately by `default_model_env_pinned` below —
        // NOT by widening this flag-only field, which the `--agent`
        // model-override gate keys on as claude-code's `userSpecifiedModel`.)
        __desktop_config.default_model_explicit = argv.model.is_some();
        __desktop_config.fallback_model = fallback_model;
        __desktop_config.custom_betas = argv.betas.clone().unwrap_or_default();
        __desktop_config.flag_settings = flag_settings.clone();
        __desktop_config.flag_settings_source = flag_settings_source.clone();
        __desktop_config.provider_profiles = if restricted {
            flag_settings
                .as_ref()
                .and_then(|settings| settings.providers.clone())
        } else {
            load_provider_profiles(&cwd, incl_user, incl_project)
        };
        __desktop_config.routing = if restricted {
            flag_settings
                .as_ref()
                .and_then(|settings| settings.routing.clone())
        } else {
            load_routing(&cwd, incl_user, incl_project)
        };
        __desktop_config.mcp_paths = vec![project_mcp_path, global_mcp_path];
        __desktop_config.use_noop_permission_gate = true;
        // HEADLESS deny-on-ask (claude-code `--print` parity): in `-p`/`--print`
        // mode there is no interactive prompt, so an unresolved `Ask` (a mutating
        // tool with no matching allow rule) is DENIED rather than silently allowed.
        // The interactive TUI (`build_runtime_for_tui`) now PROMPTS for an
        // unresolved ask via the injected `TuiPermissionGate`, so it leaves this
        // `false`. The `--no-tui` stdio REPL still routes through `build_runtime`
        // (no injected gate), so an unresolved ask there resolves via the
        // `NoOpPermissionGate` (allow) — a known limitation of the v0.6.0
        // fallback REPL, not the primary interactive surface.
        //
        // (2.1.259) `--permission-prompts none` forces the same headless
        // deny-on-ask composition in ANY mode, which is the whole point: an
        // unattended host that is not `--print` still must never block on a
        // prompt nobody will answer.
        __desktop_config.deny_unresolved_ask = argv.print
            || argv.permission_prompts_none()
            || (restricted && !matches!(crate::mode::decide_mode(argv), crate::mode::Mode::Tui));
        // Claude Code 2.1.245 `process.stdout.isTTY??!1`. Independent of
        // `--print`: `-p` in a terminal is both print and TTY.
        __desktop_config.is_tty = {
            use std::io::IsTerminal;
            std::io::stdout().is_terminal()
        };
        // CLI `--max-turns` / `--max-budget-usd` → orchestrator caps in `build()`
        // (print-gated above; interactive sessions leave both unset).
        __desktop_config.max_turns = max_turns;
        // CLI `--plan-mode-instructions` (print-mode only): custom plan-mode
        // workflow body threaded to `OrchestratorConfig::plan_mode_instructions`.
        // `None` in interactive mode ⟶ the default 5-phase plan reminder.
        __desktop_config.plan_mode_instructions = if argv.print {
            argv.plan_mode_instructions.clone()
        } else {
            None
        };
        // `settings.json` `plansDirectory` (206 `iT`): custom plan-file directory
        // threaded to `OrchestratorConfig::plans_directory`, resolved against the
        // project root with a within-root containment check by the orchestrator.
        __desktop_config.plans_directory = if restricted {
            flag_settings
                .as_ref()
                .and_then(|settings| settings.plans_directory.clone())
                .filter(|dir| !dir.trim().is_empty())
        } else {
            load_settings_plans_directory(&cwd, incl_user, incl_project)
        };
        __desktop_config.max_budget_usd = max_budget_usd;
        // `--json-schema` structured output (print-gated above): `build()` forces
        // the StructuredOutput tool + surfaces a capture slot when this is `Some`.
        __desktop_config.json_schema = json_schema;
        // Interactive gate injected ONLY by `build_runtime_for_tui` (the TUI
        // path); this shared headless/REPL config has no interactive prompt.
        __desktop_config.injected_permission_gate = None;
        // M10: the CLI does not start a coordinator session (threading this
        // from session metadata is a follow-up; the default is byte-identical
        // to the pre-M10 build).
        __desktop_config.session_started_as_coordinator = false;
        __desktop_config.initial_teammate_team_name = None;
        // Production memory: load the real `<cwd>/LINGXI.md` +
        // `~/.lingxi/LINGXI.md` hierarchy into the system prompt (claude-code
        // parity), which also makes the session-start
        // `fire_instructions_loaded()` fire over those files. Tests inject a
        // controlled provider (or `None`); only this real-host path reads the FS.
        //
        // (M3 cc2.1.198) `--safe-mode` disables the hierarchy outright; `--bare`
        // disables it unless `--add-dir` supplies dirs (binary `eue()` passes
        // `{explicitlyRequested:cI().length>0}` where `cI()` is the add-dir
        // list). Safe mode ALSO exports `LINGXI_DISABLE_LINGXI_MDS=1` in
        // `run_cli` (the orchestrator-level kill-switch); this `None` makes the
        // gate hold without the env mutation too (env-free tests, bridge hosts).
        __desktop_config.memory_provider =
            if gates.disables_claude_md(argv.add_dir.as_ref().is_some_and(|d| !d.is_empty())) {
                None
            } else {
                Some(orchestrator::prompt::real_provider_with_excludes(
                    if restricted {
                        flag_settings
                            .as_ref()
                            .and_then(|settings| settings.lingxi_md_excludes.clone())
                            .unwrap_or_default()
                    } else {
                        load_scoped_settings_at(&cwd, incl_user, incl_project)
                            .and_then(|settings| settings.settings.lingxi_md_excludes)
                            .unwrap_or_default()
                    },
                ))
            };
        // CLI-resolved session permission mode (`initialPermissionModeFromCLI`),
        // threaded in by `run_cli`.
        __desktop_config.permission_mode = permission_mode;
        // Preserve the raw CLI request so the composition root can fold a
        // selected main-thread agent's frontmatter `permissionMode` with the
        // oracle precedence: explicit CLI override > agent frontmatter >
        // settings `defaultMode`.
        __desktop_config.permission_mode_preference = crate::permission_mode_preference::load(argv);
        __desktop_config.permission_mode_cli = argv.permission_mode.clone();
        __desktop_config.permission_mode_cli_explicit = argv.background_agent_policy.is_some()
            || argv.permission_mode.is_some()
            || argv.dangerously_skip_permissions;
        __desktop_config.allow_dangerously_skip_permissions =
            argv.allow_dangerously_skip_permissions;
        // CLI `--system-prompt` / `--system-prompt-file` (print-mode only):
        // override the assembled system prompt for the session. `None` in
        // interactive mode so the LINGXI.md hierarchy prompt is used unchanged.
        __desktop_config.system_prompt_override = if argv.print {
            argv.resolve_system_prompt()
        } else {
            None
        };
        // CLI `--append-system-prompt` / `--append-system-prompt-file`
        // (print-mode only): text appended to the assembled system prompt.
        // `None` in interactive mode.
        __desktop_config.append_system_prompt = if argv.print {
            argv.resolve_append_system_prompt()
        } else {
            None
        };
        // CLI `--session-id <uuid>`: the host validated UUID-ness + the cross-flag
        // rules in `run_cli` BEFORE this runs, so by here `argv.session_id` is
        // either `None` or a valid UUID string. `build()` parses it into the
        // boot-canonical MAIN session id (else mints a fresh one).
        __desktop_config.session_id_override = argv.session_id.clone();
        __desktop_config.session_writer_lease = None;
        // Populated by the resume/fork TUI constructor after it has inspected
        // the transcript's versioned `forkedFrom` metadata.
        __desktop_config.parent_session_id = None;
        // CLI `--disable-slash-commands`: empties the command/skill registry.
        __desktop_config.disable_slash_commands = argv.disable_slash_commands;
        // The CLI has no per-session skill allowlist input: `None` means all
        // eligible registered skills remain model-invocable. The separate
        // `--disable-slash-commands` flag still empties the registry entirely.
        __desktop_config.session_skill_allowlist = None;
        // CLI `--add-dir <directories...>`: extra tool-access directories,
        // unioned into the permission working-dir set in `build()`.
        __desktop_config.add_dir = argv.add_dir.clone().unwrap_or_default();
        // CLI `--mcp-config <configs...>` servers (parsed above), merged over the
        // discovered servers in `build()`.
        __desktop_config.cli_mcp_servers = cli_mcp_servers;
        __desktop_config.cli_mcp_permission_rules = cli_tool_permission_rules(
            argv.allowed_tools.as_deref(),
            argv.disallowed_tools.as_deref(),
        );
        // `--strict-mcp-config` proper: the discovered paths were already nulled
        // above; the flag ALSO gates the agent-frontmatter MCP merge in `build()`
        // (claude `FWt`: frontmatter servers skipped under strict mode unless the
        // agent came from `--agents`).
        __desktop_config.strict_mcp_config = argv.strict_mcp_config;
        __desktop_config.restricted = restricted;
        __desktop_config.restricted_tools = argv.tools.clone();
        __desktop_config.search_tools_opt_in = argv.search_tools_opt_in();
        // CLI `--exclude-dynamic-system-prompt-sections`: move per-machine env
        // sections out of the cacheable system prompt into the first user message.
        __desktop_config.exclude_dynamic_system_prompt_sections =
            argv.exclude_dynamic_system_prompt_sections;
        // `--setting-sources` scope: also gate the engine-side hook + permission
        // tier loaders in `build()` (not just the provider/routing/claudeMdExcludes
        // loaders above), so `--setting-sources project` does NOT load user-level
        // hooks or permission rules. `(true, true)` when the flag is absent.
        __desktop_config.set_settings_file_scope(if restricted {
            (false, false, false)
        } else {
            settings_file_source_flags(argv.setting_sources.as_deref())
        });
        // (M3 cc2.1.198) `--safe-mode` / `--bare` gates, consumed at each
        // registration site in `build()` (settings hooks, plugins + plugin LSP,
        // skill/custom-command dirs, custom agents).
        __desktop_config.customization_gates = gates;
        // (M3 cc2.1.198) `--no-session-persistence`: print-gated like the other
        // print-only flags (the binary hard-errors on non-print use; `run_cli`
        // already enforced that, this guard keeps direct/test callers faithful).
        // `false` ⟶ `build()` wires no session `JsonlWriter`.
        __desktop_config.session_persistence = !(argv.print && argv.no_session_persistence);
        // (M4 cc2.1.198) `--agents <json>`: raw payload; `build()` parses with
        // the strict flag-record schema and merges (flagSettings precedence);
        // safe-mode ignore (warn) also lives in `build()` so bridge hosts get
        // the same gate.
        __desktop_config.cli_agents_json = argv.agents.clone();
        // (M4 cc2.1.198) `--agent <agent>`: resolved against the final catalog
        // in `build()` (`dts` lookup + miss warning); main-thread application
        // is a pending seam there.
        __desktop_config.cli_agent = argv.agent.clone();
        // (M4 cc2.1.198) `--plugin-dir <path>` (repeatable): session-only
        // plugins loaded via the inline-plugin path in `build()`.
        __desktop_config.cli_plugin_dirs = argv.plugin_dir.clone();
        __desktop_config.cli_plugin_dirs_no_mcp = argv
            .plugin_dir_no_mcp
            .iter()
            .flatten()
            .map(std::path::PathBuf::from)
            .collect();
        // (M4 cc2.1.198) `--effort <level>`: the argParser-normalized level
        // (`u4i` port; an invalid value already warned on stderr in `run_cli`
        // and normalizes to `None` here) → main-loop `output_config.effort`.
        __desktop_config.initial_effort = argv.normalized_effort().0;
        // `ANTHROPIC_MODEL` env pin (resolved above) — marks the model as
        // user/env-owned without counting as `userSpecifiedModel`.
        __desktop_config.default_model_env_pinned = default_model_env_pinned;
        // Boot SESSION thinking config (claude-code `qIe()` + the `wn` arm):
        // `MAX_THINKING_TOKENS` env > `--max-thinking-tokens` flag >
        // `--thinking` > the `alwaysThinkingEnabled` setting. A fixed budget
        // pre-empts adaptive; `0`/`disabled` turns thinking off.
        __desktop_config.session_thinking = llm_runtime::model::thinking::session_thinking_from_cli(
            argv.thinking.as_deref(),
            argv.max_thinking_tokens,
            if restricted {
                flag_settings
                    .as_ref()
                    .and_then(|settings| settings.always_thinking_enabled)
            } else {
                load_always_thinking_enabled(&cwd, incl_user, incl_project)
            },
        );
        // (worktree-tmux-launch plan, Task 3) `-w`/`--worktree [name]`:
        // `argv.worktree` is `None` when the flag is absent (inert boot),
        // `Some("")` for a bare `-w` (`build()` mints a random slug), or
        // `Some(name)` for an explicit name — threaded verbatim.
        __desktop_config.worktree_launch = argv.worktree.clone();
        // (worktree-tmux-launch plan, Task 4) `--tmux[=mode]`: `argv.tmux` is
        // `None` when the flag is absent (inert — no worktree tmux session),
        // `Some("")` for a bare `--tmux` (native mode sentinel), or
        // `Some(mode)` for `--tmux=classic` — threaded verbatim. `build()`
        // hard-errors if this is `Some` while `worktree_launch` is `None`
        // (the CLI's own `--tmux` doc: "requires --worktree").
        __desktop_config.tmux_launch = argv.tmux.clone();
        // (G05 2.1.212 `/fork` `vAd`) BgSessionForker seam: the composition-root
        // impl copies the live conversation into a NEW background session (mints a
        // uuid, SNAPSHOTs the transcript, dispatches a `Launch::Resume` daemon)
        // while the interactive session stays live. Anchored to the SAME
        // config-home + daemon runtime dir the `--bg` dispatch uses so the snapshot
        // write and the resume dispatch agree. Injected here into the orchestrator
        // (via `build()`), preserving the crate-layering rule (orchestrator never
        // depends on apps/cli).
        __desktop_config.bg_session_forker = Some(std::sync::Arc::new(
            crate::bg_session_forker::CliBgSessionForker::new(
                crate::run::lingxi_home_dir(),
                crate::run::daemon_runtime_dir(),
                crate::background_launch::BackgroundLaunchOptions::from_argv(argv),
                permission_mode,
            ),
        ));
        __desktop_config.ask_user_question_tx = None;
        __desktop_config.computer_access_tx = None;
        __desktop_config.verified_computer_profiles = Vec::new();
        __desktop_config.session_agent_observer = None;
        // No device audio is exposed to Agent tools in a terminal. Interactive
        // /audio uses the current SDK services only on a direct user command.
        __desktop_config.audio = None;
        if !__desktop_config.customization_gates.bare {
            __desktop_config.startup_catalog = Some(harness_runtime::StartupCatalog::new(
                harness_runtime::CatalogPlatform::Cli,
                build_info.version,
                &__desktop_config.lingxi_home,
            ));
        }
        __desktop_config
    }
    // NOTE: claude-code's `--add-dir` is "Additional directories to allow TOOL
    // ACCESS to" (NOT LINGXI.md search — an earlier comment here misread it). It
    // is now wired above into `DesktopConfig.add_dir`, which `harness_runtime::desktop::
    // build` unions into the permission policy's working-dir set (parity with a
    // settings `permissions.additionalDirectories` entry).
}

/// Read the `env` object from `--settings` (inline JSON or file path) for the
/// MCP deny-policy fallback tier. Only string values participate; terminal
/// color controls are intentionally excluded, matching managed/user parsing.
fn flag_settings_env(settings: &str) -> std::collections::BTreeMap<String, String> {
    let trimmed = settings.trim();
    let text = if trimmed.starts_with('{') {
        trimmed.to_string()
    } else {
        match std::fs::read_to_string(trimmed) {
            Ok(text) => text,
            Err(_) => return std::collections::BTreeMap::new(),
        }
    };
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("env")
                .and_then(serde_json::Value::as_object)
                .cloned()
        })
        .map(|env| {
            env.into_iter()
                .filter(|(key, _)| key != "NO_COLOR" && key != "FORCE_COLOR")
                .filter_map(|(key, value)| Some((key, value.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

/// Parse the CLI `--settings` layer once for the desktop engine's canonical
/// settings composition. Accepts the same inline-object-or-file shape as the
/// existing flagSettings consumers. Invalid input remains absent here; the CLI
/// validation/error surface continues to be owned by argument initialization.
///
/// A `--settings` **file** above 2 MiB is a hard error (same copy as ambient
/// settings). Inline JSON is not a file and is not size-capped here.
pub(crate) fn parse_flag_settings(
    settings: Option<&str>,
) -> Option<lingxi_core::settings::SettingsJson> {
    parse_flag_settings_checked(settings).ok().flatten()
}

/// [`parse_flag_settings`] that surfaces the 2 MiB file cap as `Err`.
pub(crate) fn parse_flag_settings_checked(
    settings: Option<&str>,
) -> Result<Option<lingxi_core::settings::SettingsJson>, &'static str> {
    Ok(read_flag_settings_source_checked(settings)?
        .and_then(|text| serde_json::from_str(&text).ok()))
}

/// Read the exact parsed source text for `--settings`, preserving unknown
/// fields such as the permission classifier's `autoMode` categories.
pub(crate) fn read_flag_settings_source_checked(
    settings: Option<&str>,
) -> Result<Option<String>, &'static str> {
    let Some(raw) = settings.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let text = if raw.starts_with('{') {
        raw.to_string()
    } else {
        let path = std::path::Path::new(raw);
        let metadata = match std::fs::metadata(path) {
            Ok(meta) => meta,
            Err(_) => return Ok(None),
        };
        if metadata.len() > lingxi_core::settings::loader::MAX_SETTINGS_FILE_BYTES {
            return Err(lingxi_core::settings::loader::SETTINGS_FILE_SIZE_LIMIT_MESSAGE);
        }
        match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(_) => return Ok(None),
        }
    };
    let source = lingxi_core::types::utf16_json::Utf16JsonProjection::parse(&text).ok();
    let is_settings_object = source
        .as_ref()
        .and_then(|source| source.at_pointer(""))
        .and_then(|root| root.object_entries())
        .is_some();
    Ok(is_settings_object.then_some(text))
}

/// Build the full runtime from parsed argv + the chosen output stream.
///
/// `output` is the sink the orchestrator will push turn events to (plain
/// stdout or NDJSON, projected from `harness_runtime::headless::output::OutputSink` through
/// `harness_runtime::headless::output_adapter::SinkAdapter`). M5-12 Task 9 wires this end-to-end
/// so `--json` produces NDJSON `text` / `tool_call` / `turn_end` lines.
///
/// **F2-01**: the actual assembly is delegated to [`harness_runtime::desktop::build`].
/// This function only resolves a [`DesktopConfig`] from `Argv`/env
/// ([`resolve_desktop_config`]) and retains the returned
/// [`DesktopRuntime`] in the CLI's [`Runtime`]. The CLI sets
/// `use_noop_permission_gate: true`, so the supplied [`NoopPermissionRequestSink`]
/// is never invoked (the no-op gate never emits a request) and the returned
/// `permission_gate` handle is always `None`.
pub async fn build_runtime(
    argv: &Argv,
    output: Arc<dyn OutputStream>,
    permission_mode: permission::PermissionMode,
) -> Result<Runtime, InitError> {
    let cfg = resolve_desktop_config(argv, permission_mode);
    let runtime = build_cli_runtime_from_config(cfg, output, argv).await?;
    auto_connect_ide_if_requested(argv, &runtime).await;
    Ok(runtime)
}

/// Build a CLI-owned runtime and bind its background forker to live authority.
/// Callers that inject a custom permission transport use the same entrypoint.
pub(crate) async fn build_cli_runtime_from_config(
    mut cfg: DesktopConfig,
    output: Arc<dyn OutputStream>,
    argv: &Argv,
) -> Result<Runtime, InitError> {
    #[cfg(test)]
    let test_home = isolate_test_runtime_config(&mut cfg)?;
    if cfg.session_composition()
        == harness_runtime::desktop::DesktopSessionComposition::InteractiveCli
    {
        harness_runtime::headless::host::configure_interactive_request_state(
            &mut cfg,
            argv.thinking_display.clone(),
        );
        cfg.system_prompt_override = argv.resolve_system_prompt();
        cfg.append_system_prompt = argv.resolve_append_system_prompt();
    }
    let forker = cfg.bg_session_forker.as_ref().map(|_| {
        Arc::new(crate::bg_session_forker::CliBgSessionForker::new(
            cfg.lingxi_home.clone(),
            cfg.lingxi_home.clone(),
            crate::background_launch::BackgroundLaunchOptions::from_argv(argv),
            cfg.permission_mode,
        ))
    });
    if let Some(forker) = &forker {
        cfg.bg_session_forker = Some(forker.clone());
    }
    let interactive = cfg.session_composition()
        == harness_runtime::desktop::DesktopSessionComposition::InteractiveCli;
    let mut runtime = build_runtime_from_config(cfg, output).await?;
    if argv.background_agent_policy.is_some()
        && runtime.orchestrator.permission_mode().as_deref()
            != Some(permission::PermissionMode::Plan.wire_str())
    {
        runtime.session_lifecycle.shutdown_and_drain().await;
        return Err(InitError::Orchestrator(
            "background agent read-only policy is unavailable".into(),
        ));
    }
    if interactive {
        runtime
            .orchestrator
            .bind_interactive_session_name(argv.name.clone());
    }
    #[cfg(test)]
    if test_home.is_some() {
        runtime.test_home = test_home;
    }
    if let Some(forker) = &forker {
        forker.bind_runtime(&runtime.orchestrator, runtime.session_cwd.clone());
    }
    runtime.background_forker = forker;
    Ok(runtime)
}

fn bind_tui_permission_gate(gate: &tui::permission_gate::TuiPermissionGate, runtime: &Runtime) {
    gate.set_persistence_cwd_provider({
        let cwd = runtime.session_cwd.clone();
        Arc::new(move || cwd.cwd())
    });
    if let Some(policy_gate) = &runtime.enforcing_permission_gate {
        let policy_gate = Arc::downgrade(policy_gate);
        let cwd = runtime.session_cwd.clone();
        gate.set_policy_rule_authority(Arc::new(move |name, input| {
            policy_gate.upgrade().is_none_or(|gate| {
                gate.check_noninteractive_with_allow_rules(name, input, &[], &cwd.cwd())
                    .is_some()
            })
        }));
    }
}

/// Unit tests exercise the real engine assembly with the existing explicit
/// isolated-store seam. Each boot owns a fresh directory, so no native broker,
/// login keychain or ambient provider credential can affect a fixture.
#[cfg(test)]
fn isolate_test_runtime_config(
    cfg: &mut DesktopConfig,
) -> Result<Option<tempfile::TempDir>, InitError> {
    // Unit fixtures must not query the public service or write the real-home cache.
    cfg.startup_catalog = None;
    if cfg.isolated_credential_storage {
        return Ok(None);
    }
    // Respect a fixture's explicit temporary home: settings, saved profiles,
    // and resumed transcripts may intentionally already live there.
    let temporary_home = cfg.lingxi_home.starts_with(std::env::temp_dir())
        || cfg.lingxi_home.starts_with(std::path::Path::new("/tmp"))
        || cfg
            .lingxi_home
            .starts_with(std::path::Path::new("/private/tmp"));
    if temporary_home {
        cfg.isolated_credential_storage = true;
        return Ok(None);
    }
    let home = tempfile::Builder::new()
        .prefix("lingxi-cli-runtime-test-")
        .tempdir()
        .map_err(|error| InitError::SecureStorage(format!("test credential directory: {error}")))?;
    cfg.lingxi_home = home.path().to_path_buf();
    cfg.isolated_credential_storage = true;
    Ok(Some(home))
}

/// Shared engine assembly: build the runtime from an already-resolved
/// [`DesktopConfig`] + output sink. Lets the TUI path inject a permission gate
/// derived from the SAME `cfg` without resolving config twice.
// Under `cfg(test)` the body immediately shadows `cfg` with its own `mut cfg`,
// so the parameter's `mut` really is unused THERE — but it is load-bearing
// everywhere else (the session-id / writer-lease overrides below assign into
// it). Scoping the allow to `test` keeps the lint honest in the shipping build
// instead of deleting a `mut` the lib cannot compile without.
#[cfg_attr(test, allow(unused_mut))]
pub async fn build_runtime_from_config(
    mut cfg: DesktopConfig,
    output: Arc<dyn OutputStream>,
) -> Result<Runtime, InitError> {
    #[cfg(test)]
    let (mut cfg, test_home) = {
        let mut cfg = cfg;
        let home = isolate_test_runtime_config(&mut cfg)?;
        (cfg, home)
    };
    crate::startup_trace::mark("runtime_build_start");
    // The CLI owns the process live-session registration, so consume one
    // construction-only writer claim before the engine opens its coordinator.
    // This keeps the claim shared by cost, ordinary transcript, and Fusion
    // publication instead of letting each layer reacquire the OS lock.
    if cfg.session_persistence && cfg.session_writer_lease.is_none() {
        let session_id = cfg
            .session_id_override
            .as_deref()
            .and_then(lingxi_core::types::SessionId::parse_prefixed)
            .unwrap_or_default();
        cfg.session_id_override = Some(session_id.as_uuid().to_string());
        let lease = lingxi_core::host::live_sessions::LiveSessionDir::at_live(
            cfg.lingxi_home.join("sessions"),
        )
        .claim_session_id(&session_id.to_string(), std::process::id())
        .map_err(|error| InitError::Orchestrator(format!("session writer claim failed: {error}")))?
        .into_shared();
        cfg.session_writer_lease = Some(lease);
    }
    let permission_sink: Arc<dyn client::adapter::PermissionRequestSink> =
        Arc::new(NoopPermissionRequestSink);
    let rt = build(cfg, output, permission_sink).await?;
    crate::startup_trace::mark("runtime_build_end");
    Ok(Runtime {
        desktop: Box::new(rt),
        #[cfg(test)]
        test_home,
        background_forker: None,
    })
}

/// Apply the boot-time `--ide` policy to an already-built runtime.
///
/// Some callers must inject a permission gate before composing the runtime and
/// therefore cannot use [`build_runtime`]. Keeping this policy in one helper
/// ensures those paths still auto-connect exactly one valid local endpoint,
/// while zero/multiple endpoints remain a no-op.
pub(crate) async fn auto_connect_ide_if_requested(argv: &Argv, runtime: &Runtime) {
    if !argv.ide {
        return;
    }
    match runtime.orchestrator.ide_auto_connect_if_single().await {
        Ok(true) | Ok(false) => {}
        Err(error) => eprintln!("Warning: could not connect to local IDE: {error}"),
    }
}

/// TUI variant of [`build_runtime`]. (M6-03)
///
/// Constructs the orchestrator with [`tui_core::orchestrator_bridge::BridgeOutputStream`] as
/// its `output` so streaming `emit_text` calls route into the bridge
/// channel returned alongside the runtime. The TUI render loop drains
/// this channel through `tui::streaming::apply_event`.
///
/// (Task 8) The interactive TUI path now threads the CLI-resolved session
/// permission mode (`initialPermissionModeFromCLI` via
/// [`crate::resolve_permission_mode`]) into the orchestrator's
/// `DesktopConfig.permission_mode`, instead of the previously-hardwired
/// `Default`. The bypass-safety guard is NOT re-run here — `run_cli` already
/// ran it once before dispatch (a refusal exits before this fn is reached).
pub async fn build_runtime_for_tui(argv: &Argv) -> Result<TuiBuild, InitError> {
    build_runtime_for_tui_inner(argv, None).await
}

/// [`build_runtime_for_tui`] with an explicit resume session id. When `Some`,
/// the engine's JSONL writer is named `<resume_session_id>.jsonl` (via
/// `session_id_override`) and opened in APPEND mode, so a resumed turn continues
/// the SAME on-disk file the history was loaded from — instead of forking a
/// fresh-uuid file (which split the conversation across files sharing one
/// sessionId). The fresh-launch path passes `None` (unchanged).
pub async fn build_runtime_for_tui_inner(
    argv: &Argv,
    resume_session_id: Option<uuid::Uuid>,
) -> Result<TuiBuild, InitError> {
    build_runtime_for_tui_inner_with_parent(argv, resume_session_id, None).await
}

/// Resume/fork-aware variant that also supplies Anthropic request ancestry.
/// Heap-allocate this boot future instead of building it in the caller's frame.
///
/// The state machine below holds every local that lives across an `.await`, and
/// the boot path keeps growing: measured at 41,376 bytes before the cron/loop
/// subsystem and 57,472 after. The 2 MB test-thread stack runs out first, and it
/// does so as a `fatal runtime error: stack overflow` that ABORTS the binary —
/// every remaining test in it then neither runs nor reports, which is how a
/// suite loses 1,704 tests while still printing a failure count.
pub async fn build_runtime_for_tui_inner_with_parent(
    argv: &Argv,
    resume_session_id: Option<uuid::Uuid>,
    parent_session_id: Option<String>,
) -> Result<TuiBuild, InitError> {
    Box::pin(build_runtime_for_tui_inner_with_parent_impl(
        argv,
        resume_session_id,
        parent_session_id,
        None,
        false,
        None,
        Some(lingxi_core::host::session_context::ConversationMode::Code),
        None,
        None,
        None,
    ))
    .await
}

/// Resume/fork-aware variant for a background launch whose persisted launch
/// spec is an authoritative Native query-agent identity source.
pub(crate) async fn build_runtime_for_tui_inner_with_parent_and_native_settings_context(
    argv: &Argv,
    resume_session_id: Option<uuid::Uuid>,
    parent_session_id: Option<String>,
    native_settings_agent_context: lingxi_core::host::NativeSettingsAgentContext,
    resume_transcript_path: Option<std::path::PathBuf>,
    expected_mode: Option<lingxi_core::host::session_context::ConversationMode>,
    expected_profile: Option<lingxi_core::host::session_context::FixedSessionProfile>,
    published_branch: Option<PublishedBranchSource>,
    resume_cwd: std::path::PathBuf,
) -> Result<TuiBuild, InitError> {
    Box::pin(build_runtime_for_tui_inner_with_parent_impl(
        argv,
        resume_session_id,
        parent_session_id,
        Some(native_settings_agent_context),
        true,
        resume_transcript_path,
        expected_mode,
        expected_profile,
        published_branch,
        Some(resume_cwd),
    ))
    .await
}

/// Carry the inode and exact bytes returned by branch publication into the
/// ordinary claimed-resume path, where they are checked again before mounting.
#[derive(Debug, Clone)]
pub struct PublishedBranchSource {
    pub authority: session::jsonl::writer::TranscriptFileAuthority,
    pub content: String,
}

impl From<session::branch::PublishedBranch> for PublishedBranchSource {
    fn from(published: session::branch::PublishedBranch) -> Self {
        Self {
            authority: published.authority,
            content: published.content,
        }
    }
}

mod cli_import;
pub(crate) use cli_import::import_selected_cli_file;

/// Retain the physical source and the bytes read at the first selected open.
/// Callers may pass this receipt through UI selection and process handoff;
/// a later mount must not turn a replacement at the same path into authority.
pub(crate) fn capture_selected_cli_source(
    home: &std::path::Path,
    session_id: uuid::Uuid,
    path: &std::path::Path,
    expected_mode: Option<lingxi_core::host::session_context::ConversationMode>,
) -> Result<PublishedBranchSource, InitError> {
    let path = validate_exact_tui_resume_path(home, session_id, path)?;
    let (content, identity) = read_pinned_cli_resume_source(home, &path)?;
    validate_resume_mode(&content, session_id, expected_mode)?;
    let root = std::fs::canonicalize(home)
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    let relative = path
        .strip_prefix(&root)
        .map_err(|_| InitError::Orchestrator("resume transcript left its captured root".into()))?
        .to_path_buf();
    let authority = session::jsonl::writer::TranscriptFileAuthority::from_capture(
        root, relative, identity.0, identity.1,
    )
    .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    if authority
        .read_checked()
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?
        != content.as_bytes()
    {
        return Err(InitError::Orchestrator(
            "resume transcript changed during source capture".into(),
        ));
    }
    authority
        .verify_current()
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    Ok(PublishedBranchSource { authority, content })
}

/// The workspace used for admission and runtime configuration must come from
/// the same revision that will be mounted after the trust dialog.
pub(crate) fn selected_resume_workspace(
    source: &PublishedBranchSource,
) -> Result<std::path::PathBuf, InitError> {
    let bytes = source
        .authority
        .read_checked()
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    if bytes != source.content.as_bytes() {
        return Err(InitError::Orchestrator(
            "selected transcript changed; select it again".into(),
        ));
    }
    let cwd = crate::background_dispatch::transcript_cwd(&source.authority.path(), &source.content)
        .map(std::path::PathBuf::from)
        .map_err(|error| InitError::Orchestrator(format!("resume workspace: {error}")))?;
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err(InitError::Orchestrator(
            "resume workspace is not an existing absolute directory".into(),
        ));
    }
    Ok(cwd)
}

pub(crate) fn install_published_branch(
    cfg: &mut DesktopConfig,
    session_id: uuid::Uuid,
    published: PublishedBranchSource,
) -> Result<(), InitError> {
    let path = published.authority.path();
    if cfg.session_transcript_path.as_ref() != Some(&path)
        || published.authority.read_checked().map_err(|error| {
            InitError::Orchestrator(format!(
                "selected transcript changed; select it again: {error}"
            ))
        })? != published.content.as_bytes()
    {
        return Err(InitError::Orchestrator(
            "selected transcript changed before resume; select it again".into(),
        ));
    }
    cfg.session_transcript_authority = Some(published.authority);
    cfg.session_resume_snapshot = Some(harness_runtime::desktop::DesktopSessionResumeSnapshot {
        source_session_id: session_id.to_string(),
        content: published.content.into(),
    });
    Ok(())
}

/// Capture one source revision before desktop assembly can run hooks. A
/// persistent mount holds the session writer claim; a non-persistent mount is
/// read-only and does not acquire that authority.
pub(crate) async fn capture_tui_resume(
    cfg: &mut DesktopConfig,
    session_id: uuid::Uuid,
    expected_mode: Option<lingxi_core::host::session_context::ConversationMode>,
) -> Result<CapturedTuiResume, InitError> {
    capture_tui_resume_with_profile_and_hook(cfg, session_id, expected_mode, None, || {}).await
}

#[cfg(test)]
async fn capture_tui_resume_with_hook(
    cfg: &mut DesktopConfig,
    session_id: uuid::Uuid,
    expected_mode: Option<lingxi_core::host::session_context::ConversationMode>,
    before_claim: impl FnOnce(),
) -> Result<CapturedTuiResume, InitError> {
    capture_tui_resume_with_profile_and_hook(cfg, session_id, expected_mode, None, before_claim)
        .await
}

async fn capture_tui_resume_with_profile_and_hook(
    cfg: &mut DesktopConfig,
    session_id: uuid::Uuid,
    expected_mode: Option<lingxi_core::host::session_context::ConversationMode>,
    expected_profile: Option<lingxi_core::host::session_context::FixedSessionProfile>,
    before_claim: impl FnOnce(),
) -> Result<CapturedTuiResume, InitError> {
    let path = match cfg.session_transcript_path.as_ref() {
        Some(path) => path.clone(),
        None => resolve_unique_cli_resume_path(&cfg.lingxi_home, session_id)
            .map_err(|error| InitError::Orchestrator(error.to_string()))?,
    };
    let path = validate_exact_tui_resume_path(&cfg.lingxi_home, session_id, &path)?;
    let (preflight, identity) = read_pinned_cli_resume_source(&cfg.lingxi_home, &path)?;
    // A newly published branch already has a first known file identity and
    // rendered content. Do not replace that receipt with a later path read.
    if let Some(authority) = cfg.session_transcript_authority.as_ref() {
        let snapshot = cfg.session_resume_snapshot.as_ref().ok_or_else(|| {
            InitError::Orchestrator("captured transcript content is unavailable".into())
        })?;
        let root = std::fs::canonicalize(&cfg.lingxi_home)
            .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
        let relative = path.strip_prefix(&root).map_err(|_| {
            InitError::Orchestrator("resume transcript left its captured root".into())
        })?;
        let current = session::jsonl::writer::TranscriptFileAuthority::from_capture(
            root,
            relative.to_path_buf(),
            identity.0,
            identity.1,
        )
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
        if snapshot.source_session_id != session_id.to_string()
            || snapshot.content.as_ref() != preflight
            || !authority.same_source(&current)
            || authority.read_checked().map_err(|error| {
                InitError::Orchestrator(format!(
                    "selected transcript changed; select it again: {error}"
                ))
            })? != preflight.as_bytes()
        {
            return Err(InitError::Orchestrator(
                "selected transcript changed before resume; select it again".into(),
            ));
        }
    }
    let preflight_loaded =
        session::jsonl::loader::route_captured_session_source(&path, session_id, &preflight)
            .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    let mode = validate_resume_mode(&preflight, session_id, expected_mode)?;
    let profile = session::JsonlWriter::fixed_session_profile_from_source(
        &preflight,
        &session_id.to_string(),
    )
    .map_err(InitError::Orchestrator)?;
    if expected_profile.is_some_and(|expected| expected != profile) {
        return Err(InitError::Orchestrator(
            "captured session profile changed before resume".into(),
        ));
    }
    // Inspect the fixed ownership before acquiring any writer authority. Once
    // claimed, capture and validate again so the mounted revision is the one
    // checked under that authority.
    let (content, loaded, lease) = if cfg.session_persistence {
        before_claim();
        let lease = lingxi_core::host::live_sessions::LiveSessionDir::at_live(
            cfg.lingxi_home.join("sessions"),
        )
        .claim_session_id(&session_id.to_string(), std::process::id())
        .map_err(|error| InitError::DurableSession(error.to_string()))?
        .into_shared();
        let (content, captured_identity) = read_pinned_cli_resume_source(&cfg.lingxi_home, &path)?;
        if captured_identity != identity {
            return Err(InitError::Orchestrator(
                "resume transcript changed during writer claim".into(),
            ));
        }
        if cfg.session_transcript_authority.is_some()
            && cfg
                .session_resume_snapshot
                .as_ref()
                .is_none_or(|snapshot| snapshot.content.as_ref() != content)
        {
            return Err(InitError::Orchestrator(
                "selected transcript changed during writer claim; select it again".into(),
            ));
        }
        let loaded =
            session::jsonl::loader::route_captured_session_source(&path, session_id, &content)
                .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
        let captured_mode = validate_resume_mode(&content, session_id, expected_mode)?;
        let captured_profile = session::JsonlWriter::fixed_session_profile_from_source(
            &content,
            &session_id.to_string(),
        )
        .map_err(InitError::Orchestrator)?;
        if captured_mode != mode || captured_profile != profile {
            return Err(InitError::Orchestrator(
                "session_mode_mismatch: session profile changed during resume".into(),
            ));
        }
        (content, loaded, Some(lease))
    } else {
        (preflight, preflight_loaded, None)
    };
    let (messages, _) = session::jsonl::build_conversation_chain(&loaded, &session_id.to_string());
    if messages.is_empty() && !is_valid_anchored_empty_source(&path, session_id, &content, &loaded)
    {
        return Err(InitError::Orchestrator(
            "resume transcript has no conversation".into(),
        ));
    }
    cfg.session_resume_cost = if let Some(lease) = &lease {
        harness_runtime::desktop::session_state::capture_resume_cost(
            &cfg.lingxi_home,
            session_id,
            lease.clone(),
            &content,
        )
        .await
        .map_err(InitError::DurableSession)?
    } else {
        None
    };
    let captured_authority = {
        let root = std::fs::canonicalize(&cfg.lingxi_home)
            .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
        let relative = path
            .strip_prefix(&root)
            .map_err(|_| {
                InitError::Orchestrator("resume transcript left its captured root".into())
            })?
            .to_path_buf();
        session::jsonl::writer::TranscriptFileAuthority::from_capture(
            root, relative, identity.0, identity.1,
        )
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?
    };
    if captured_authority
        .read_checked()
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?
        != content.as_bytes()
    {
        return Err(InitError::Orchestrator(
            "resume transcript changed before mount; select it again".into(),
        ));
    }
    cfg.session_transcript_authority = lease.as_ref().map(|_| captured_authority.clone());
    cfg.session_transcript_path = Some(path);
    cfg.session_resume_snapshot = Some(harness_runtime::desktop::DesktopSessionResumeSnapshot {
        source_session_id: session_id.to_string(),
        content: content.into(),
    });
    cfg.initial_conversation_mode = Some(mode);
    cfg.session_writer_lease = lease;
    Ok(CapturedTuiResume {
        messages,
        entries: loaded.messages_in_order,
        authority: captured_authority,
    })
}

/// Read from the trusted home through every original path component without
/// following links, and retain both home and file identities across the claim.
pub(crate) fn read_pinned_cli_resume_source(
    config_home: &std::path::Path,
    path: &std::path::Path,
) -> Result<
    (
        String,
        (
            lingxi_core::host::rooted_fs::RootIdentity,
            lingxi_core::host::rooted_fs::RootIdentity,
        ),
    ),
    InitError,
> {
    use lingxi_core::host::rooted_fs::{
        open_read_file_pinned, opened_file_identity, root_identity, validate_open_file_single_link,
    };
    use std::io::Read;
    let session_id = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| uuid::Uuid::parse_str(stem).ok())
        .ok_or_else(|| InitError::Orchestrator("resume transcript has invalid filename".into()))?;
    let (home, relative) = exact_tui_resume_location(config_home, session_id, path)?;
    let root = root_identity(&home)
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    let mut file = open_read_file_pinned(&home, &relative, Some(&root))
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    validate_open_file_single_link(&file)
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    let identity = opened_file_identity(&file)
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    let mut content = String::new();
    file.read_to_string(&mut content)
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))?;
    if !content.is_empty() && !content.ends_with('\n') {
        return Err(InitError::Orchestrator(
            "resume transcript ends in an incomplete record".into(),
        ));
    }
    Ok((content, (root, identity)))
}

pub(crate) fn validate_resume_mode(
    source: &str,
    session_id: uuid::Uuid,
    expected: Option<lingxi_core::host::session_context::ConversationMode>,
) -> Result<lingxi_core::host::session_context::ConversationMode, InitError> {
    let mode =
        session::JsonlWriter::fixed_session_mode_from_source(source, &session_id.to_string())
            .map_err(|error| InitError::Orchestrator(format!("invalid session mode: {error}")))?;
    if expected.is_some_and(|expected| expected != mode) {
        return Err(InitError::Orchestrator(format!(
            "session_mode_mismatch: session {session_id} belongs to {}",
            mode.as_str()
        )));
    }
    Ok(mode)
}

/// An empty conversation is resumable only when the current-format draft
/// anchor identifies the same existing workspace as the selected transcript.
pub(crate) fn is_valid_anchored_empty_source(
    path: &std::path::Path,
    session_id: uuid::Uuid,
    source: &str,
    loaded: &session::jsonl::LoadedTranscript,
) -> bool {
    let session_id = session_id.to_string();
    if !loaded.mobile_empty_sessions.contains(&session_id) {
        return false;
    }
    let Some(workspace) = session::jsonl::validated_empty_draft_cwd(source, &session_id) else {
        return false;
    };
    workspace.is_dir()
        && session::jsonl::loader::transcript_workspace_path(path, loaded)
            .map(std::path::PathBuf::from)
            .as_deref()
            == Some(workspace.as_path())
}

#[cfg(test)]
#[path = "init/captured_resume_path_tests.rs"]
pub(crate) mod captured_resume_path_tests;

/// Resolve a catalog-produced relative path against the process cwd. Explicit
/// source identities are never passed through this conversion.
pub(crate) fn absolute_resolved_tui_resume_path(
    path: std::path::PathBuf,
) -> Result<std::path::PathBuf, InitError> {
    if path.is_absolute() {
        return Ok(path);
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(path))
        .map_err(|error| InitError::Orchestrator(format!("resume transcript: {error}")))
}

/// Resolve an unselected UUID only when exactly one physical source exists.
/// A catalog selection must instead carry its own path through the mount.
pub(crate) fn resolve_unique_cli_resume_path(
    config_home: &std::path::Path,
    session_id: uuid::Uuid,
) -> std::io::Result<std::path::PathBuf> {
    let rejected = |message: String| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("resume transcript: {message}"),
        )
    };
    let root = std::fs::canonicalize(config_home.join("projects")).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            error
        } else {
            rejected(format!("cannot resolve transcript root: {error}"))
        }
    })?;
    let entries = std::fs::read_dir(&root)
        .map_err(|error| rejected(format!("cannot inspect transcript root: {error}")))?;
    let mut selected = None;
    for entry in entries {
        let entry = entry
            .map_err(|error| rejected(format!("cannot inspect transcript bucket: {error}")))?;
        let kind = entry
            .file_type()
            .map_err(|error| rejected(format!("cannot inspect transcript bucket: {error}")))?;
        if !kind.is_dir() || kind.is_symlink() {
            continue;
        }
        let files = std::fs::read_dir(entry.path())
            .map_err(|error| rejected(format!("cannot inspect transcript bucket: {error}")))?;
        for file in files {
            let file = file.map_err(|error| {
                rejected(format!("cannot inspect transcript candidate: {error}"))
            })?;
            let candidate = file.path();
            if candidate.extension().and_then(|value| value.to_str()) != Some("jsonl")
                || candidate
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .and_then(|value| uuid::Uuid::parse_str(value).ok())
                    != Some(session_id)
            {
                continue;
            }
            let candidate = validate_exact_tui_resume_path(config_home, session_id, &candidate)
                .map_err(std::io::Error::other)?;
            if selected.is_some() {
                return Err(rejected(format!(
                    "session {session_id} is ambiguous across project roots"
                )));
            }
            selected = Some(candidate);
        }
    }
    selected.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("session {session_id} was not found"),
        )
    })
}

pub(crate) fn validate_exact_tui_resume_path(
    config_home: &std::path::Path,
    session_id: uuid::Uuid,
    path: &std::path::Path,
) -> Result<std::path::PathBuf, InitError> {
    use lingxi_core::host::rooted_fs::{
        open_read_file_pinned, root_identity, validate_open_file_single_link,
    };
    let rejected = |message: &str| InitError::Orchestrator(format!("resume transcript: {message}"));
    let (root, relative) = exact_tui_resume_location(config_home, session_id, path)?;
    let root_id = root_identity(&root)
        .map_err(|error| rejected(&format!("cannot inspect transcript home: {error}")))?;
    let file = open_read_file_pinned(&root, &relative, Some(&root_id))
        .map_err(|error| rejected(&format!("cannot open selected transcript: {error}")))?;
    validate_open_file_single_link(&file)
        .map_err(|error| rejected(&format!("invalid selected transcript: {error}")))?;
    Ok(root.join(relative))
}

/// Preserve the selected project's raw components; resolving the full path
/// first would allow a substituted projects root or bucket to change owner.
fn exact_tui_resume_location(
    config_home: &std::path::Path,
    session_id: uuid::Uuid,
    path: &std::path::Path,
) -> Result<(std::path::PathBuf, std::path::PathBuf), InitError> {
    let rejected = |message: &str| InitError::Orchestrator(format!("resume transcript: {message}"));
    let matches_id = |path: &std::path::Path| {
        path.extension().and_then(|value| value.to_str()) == Some("jsonl")
            && path
                .file_stem()
                .and_then(|value| value.to_str())
                .and_then(|value| uuid::Uuid::parse_str(value).ok())
                == Some(session_id)
    };
    if !path.is_absolute() || !matches_id(path) {
        return Err(rejected("selected path does not match the session UUID"));
    }
    let logical_home = absolute_resolved_tui_resume_path(config_home.to_path_buf())?;
    let root = std::fs::canonicalize(&logical_home)
        .map_err(|error| rejected(&format!("cannot resolve transcript home: {error}")))?;
    let logical_projects = logical_home.join("projects");
    let canonical_projects = root.join("projects");
    let selected = path
        .strip_prefix(&logical_projects)
        .or_else(|_| path.strip_prefix(&canonical_projects))
        .map_err(|_| rejected("selected path is outside the transcript root"))?;
    if selected.components().count() != 2
        || !selected
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Err(rejected("selected path is outside the transcript root"));
    }
    Ok((root, std::path::Path::new("projects").join(selected)))
}

async fn build_runtime_for_tui_inner_with_parent_impl(
    argv: &Argv,
    resume_session_id: Option<uuid::Uuid>,
    parent_session_id: Option<String>,
    native_settings_agent_context: Option<lingxi_core::host::NativeSettingsAgentContext>,
    capture_resume: bool,
    resume_transcript_path: Option<std::path::PathBuf>,
    expected_mode: Option<lingxi_core::host::session_context::ConversationMode>,
    expected_profile: Option<lingxi_core::host::session_context::FixedSessionProfile>,
    published_branch: Option<PublishedBranchSource>,
    resume_cwd: Option<std::path::PathBuf>,
) -> Result<TuiBuild, InitError> {
    crate::startup_trace::mark("tui_runtime_build_start");
    let (bridge_tx, bridge_rx) = tui_core::orchestrator_bridge::turn_channel();
    // (MULTIMODAL.1) Clone the sender BEFORE it is moved into the
    // `BridgeOutputStream` so the TUI's turn-spawn pump can emit
    // `TurnStarted`/`TurnEnded` on the same channel the orchestrator streams on.
    let turn_tx = bridge_tx.clone();
    let bridge_output = Arc::new(tui_core::orchestrator_bridge::BridgeOutputStream::new(
        bridge_tx,
    ));
    bridge_output.set_thinking_display(argv.thinking_display.as_deref());
    let bridge: Arc<dyn OutputStream> = bridge_output.clone();
    // (Task 8) Thread the CLI-resolved mode through the interactive TUI path.
    // The guard already ran in `run_cli` (notice already printed there too), so
    // this drops the notice and takes only the mode.
    let (permission_mode, _notice) = match resume_cwd.as_deref() {
        Some(cwd) => crate::permission_settings::resolve_permission_mode_at(argv, cwd),
        None => crate::resolve_permission_mode(argv),
    };
    let auto_available = match resume_cwd.as_deref() {
        Some(cwd) => crate::permission_settings::auto_mode_cycle_available_at(argv, cwd),
        None => crate::auto_mode_cycle_available(argv),
    };

    // (TUI-PERM) Resolve config ONCE so the gate's persist paths come from the
    // SAME cfg the engine builds with (no double resolve, no lost paths).
    let mut cfg = match resume_cwd {
        Some(cwd) => {
            if let Some(source) = published_branch.as_ref() {
                if selected_resume_workspace(source)? != cwd {
                    return Err(InitError::Orchestrator(
                        "resume workspace changed after approval".into(),
                    ));
                }
            }
            resolve_resumed_desktop_config_at(argv, permission_mode, cwd)
        }
        None => resolve_desktop_config(argv, permission_mode),
    };
    if let Some(context) = native_settings_agent_context {
        cfg.native_settings_agent_context = context;
    }
    // Apply fixture paths before constructing the permission gate, so its
    // persistence root agrees with the engine's resolved configuration.
    #[cfg(test)]
    let test_home = isolate_test_runtime_config(&mut cfg)?;

    // RESUME: name the JSONL writer's file by the RESUMED session id so new turns
    // append to `<id>.jsonl` (the same file the history loaded from) rather than
    // forking a fresh-uuid file. The writer opens append-mode, and these session
    // files carry no meta header (each line is a message), so appending is safe.
    if let Some(id) = resume_session_id {
        cfg.session_id_override = Some(id.to_string());
    }
    cfg.parent_session_id = parent_session_id;
    let captured_resume = if capture_resume {
        let id = resume_session_id.ok_or_else(|| {
            InitError::Orchestrator("resumed runtime requires a session id".into())
        })?;
        cfg.permission_mode_cli_explicit |= crate::permission_mode_preference::load(argv).is_some();
        cfg.session_transcript_path = resume_transcript_path;
        if let Some(published) = published_branch {
            install_published_branch(&mut cfg, id, published)?;
        }
        Some(
            capture_tui_resume_with_profile_and_hook(
                &mut cfg,
                id,
                expected_mode,
                expected_profile,
                || {},
            )
            .await?,
        )
    } else {
        None
    };
    if let Some(captured) = captured_resume.as_ref() {
        cfg.parent_session_id = crate::run::parent_session_id_from_messages(&captured.messages);
    }
    if argv.effort.is_none() {
        if let Some(effort) = captured_resume.as_ref().and_then(|captured| {
            orchestrator::runtime_metadata_from_messages(&captured.messages).effort
        }) {
            cfg.initial_effort = Some(effort);
        }
    }

    // Interactive permission gate: an unresolved mutating `Ask` surfaces the
    // TUI dialog over this channel instead of auto-allowing. AllowAlways
    // persists to <cwd>/.lingxi/settings.local.json (via `.with_persist`).
    let (perm_tx, perm_rx) =
        tokio::sync::mpsc::channel::<tui_core::permission_bridge::PermissionExchange>(16);
    let (ask_user_question_tx, ask_user_question_rx) =
        tokio::sync::mpsc::channel::<tool_api::ask_user_question::AskUserQuestionExchange>(16);
    cfg.ask_user_question_tx = Some(ask_user_question_tx);
    let (computer_access_tx, computer_access_rx) =
        tokio::sync::mpsc::channel::<permission::computer_access::ComputerAccessExchange>(16);
    cfg.computer_access_tx = Some(computer_access_tx);
    let session_allow_rules = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::new()));
    // (/permissions) The interactive editor reuses BOTH the gate's live
    // allow-rule bucket (for this-session effect of an added allow rule) and
    // the same settings-file roots the gate persists to. Clone before the
    // originals move into the gate below.
    let editor_session_allow_rules = session_allow_rules.clone();
    let permission_paths = permission::PermissionPaths {
        lingxi_home: cfg.lingxi_home.clone(),
        cwd: cfg.cwd.clone(),
    };
    let gate = std::sync::Arc::new(
        tui::permission_gate::TuiPermissionGate::new(perm_tx, session_allow_rules)
            .with_persist(permission_paths.clone()),
    );
    cfg.injected_permission_gate =
        Some(gate.clone() as std::sync::Arc<dyn permission::gate::PermissionGate>);

    // Capture the model-picker policy from the exact config snapshot that will
    // be consumed by desktop::build below. Keep the projection intact so lone
    // UTF-16 surrogates are not collapsed through Rust Strings.
    let (managed_model_allowlist, managed_model_overrides) =
        harness_runtime::desktop::managed_model_allowlist(&cfg).await;
    let empty_managed = || {
        lingxi_core::types::utf16_json::Utf16JsonProjection::parse("{}")
            .expect("static empty managed settings is valid JSON")
    };
    let (managed_settings, managed_settings_diagnostics) =
        match harness_runtime::desktop::managed_settings_overlay(&cfg).await {
            Ok(Some(settings)) => (settings, None),
            Ok(None) => (empty_managed(), None),
            Err(lingxi_core::settings::SettingsError::SourceFailure {
                effective: Some(effective),
                diagnostics,
                ..
            }) => (effective, Some(diagnostics)),
            Err(error) => return Err(error.into()),
        };
    let settings_paths = configuration_admin::settings_bridge::SettingsPaths {
        lingxi_home: cfg.lingxi_home.clone(),
        project_dir: cfg.cwd.clone(),
    };
    let active_settings = configuration_admin::settings_bridge::active_settings_baseline(
        &settings_paths,
        &managed_settings,
    )?;

    let flag_settings = cfg.flag_settings.clone();
    let provider_account_config = Arc::new(cfg.clone());
    let fusion_cfg = cfg.clone();
    let fusion_layers = Arc::new(move || {
        harness_runtime::desktop::fusion_settings_layers_for_config(&fusion_cfg)
            .map_err(|error| error.to_string())
    });
    let resume_transcript_path = cfg.session_transcript_path.clone();
    let mut runtime = build_cli_runtime_from_config(cfg, bridge, argv).await?;
    bind_tui_permission_gate(&gate, &runtime);
    bridge_output.bind_plan_session(&runtime.orchestrator.session());
    #[cfg(test)]
    {
        runtime.test_home = test_home;
    }
    auto_connect_ide_if_requested(argv, &runtime).await;
    let workflow_events = runtime.workflow_events.take();
    crate::startup_trace::mark("tui_runtime_build_end");
    // (companyAnnouncements) Read the merged array honoring `--setting-sources`;
    // the composition root (`run_ratatui`) selects + renders it at startup.
    let (incl_user, incl_project) = if argv.restricted_enabled() {
        (false, false)
    } else {
        setting_source_flags(argv.setting_sources.as_deref())
    };
    let company_announcements = load_settings_company_announcements(incl_user, incl_project);
    let emoji_completion_enabled =
        load_settings_emoji_completion_enabled(incl_user, incl_project).unwrap_or(true);
    let startup_view_mode = load_settings_view_mode(incl_user, incl_project);
    let permission_mode = runtime
        .orchestrator
        .permission_mode()
        .as_deref()
        .and_then(permission::PermissionMode::from_policy_wire)
        .unwrap_or(permission_mode);
    Ok(TuiBuild {
        resume_transcript_authority: captured_resume
            .as_ref()
            .map(|capture| capture.authority.clone()),
        captured_resume,
        resume_transcript_path,
        provider_account_config,
        initial_draft: argv.resolve_prefill(),
        message_anchor: argv.deep_link_message.clone(),
        fusion_layers,
        runtime,
        managed_model_allowlist,
        managed_model_overrides,
        active_settings,
        managed_settings,
        managed_settings_diagnostics,
        initial_permission_mode: permission_mode,
        bypass_available: !argv.restricted_enabled()
            && (argv.allow_dangerously_skip_permissions
                || permission_mode == permission::PermissionMode::BypassPermissions),
        // `I1(e)`'s `aC()` half — the same availability gate the boot downgrade
        // and the live `set_permission_mode` use.
        auto_available,
        bridge_rx,
        turn_tx,
        workflow_events,
        permission_rx: perm_rx,
        ask_user_question_rx,
        computer_access_rx,
        session_allow_rules: editor_session_allow_rules,
        permission_paths,
        company_announcements,
        emoji_completion_enabled,
        startup_view_mode,
        flag_settings,
        status_line_source_scope: settings_file_source_flags(argv.setting_sources.as_deref()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv_of(args: &[&str]) -> Argv {
        use clap::Parser;
        Argv::try_parse_from(std::iter::once("lingxi-cli").chain(args.iter().copied()))
            .expect("parses")
    }

    #[test]
    fn cli_config_always_selects_code_profile() {
        use lingxi_core::host::session_context::ConversationMode;
        let cwd = tempfile::tempdir().unwrap();
        let config = resolve_desktop_config_at(
            &argv_of(&[]),
            permission::PermissionMode::Default,
            cwd.path().to_path_buf(),
        );
        assert_eq!(
            config.initial_conversation_mode,
            Some(ConversationMode::Code)
        );
    }

    /// HP-2 (2.1.259) — `--permission-prompts none` must reach
    /// `deny_unresolved_ask`, the flag that selects the headless deny-on-ask
    /// composition. A parsed flag that never reaches it would leave an
    /// unattended host blocking on a prompt nobody answers, while every argv
    /// test still passed.
    #[test]
    fn permission_prompts_none_reaches_deny_unresolved_ask() {
        let cwd = tempfile::tempdir().unwrap();
        let mode = permission::PermissionMode::Default;

        let off = resolve_desktop_config_at(&argv_of(&[]), mode, cwd.path().to_path_buf());
        assert!(
            !off.deny_unresolved_ask,
            "precondition: an interactive run still prompts"
        );

        let on = resolve_desktop_config_at(
            &argv_of(&["--permission-prompts", "none"]),
            mode,
            cwd.path().to_path_buf(),
        );
        assert!(
            on.deny_unresolved_ask,
            "--permission-prompts none must select the deny-on-ask composition"
        );
        assert!(
            matches!(
                on.session_composition(),
                harness_runtime::desktop::DesktopSessionComposition::HeadlessCli
            ),
            "and that composition is the headless one"
        );
    }

    #[test]
    fn explicit_project_cwd_scopes_mcp_provider_and_plan_settings_together() {
        let process_cwd = std::env::current_dir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        for (project, label) in [(first.path(), "first"), (second.path(), "second")] {
            std::fs::create_dir_all(project.join(branding::DOT_DIR)).unwrap();
            std::fs::write(project.join(branding::DOT_DIR).join("settings.json"),
                serde_json::json!({
                    "providers": {"cwd-scoped-provider": {"type":"openai", "baseUrl":format!("https://{label}.invalid/v1"), "apiKeyEnv":"UNUSED_TEST_KEY"}},
                    "routing": {"projectMarker":label},
                    "plansDirectory":format!("{label}-plans")
                }).to_string()).unwrap();
            std::fs::write(project.join(".mcp.json"), "{\"mcpServers\":{}}").unwrap();
        }
        let argv = Argv::from_iter(["lingxi", "--setting-sources", "project"]).unwrap();
        // Re-enter the first project to verify the settings cache also keys on
        // the explicit project rather than the inherited process directory.
        for (project, label) in [
            (first.path(), "first"),
            (second.path(), "second"),
            (first.path(), "first"),
        ] {
            assert_ne!(project, process_cwd.as_path());
            let config = resolve_desktop_config_at(
                &argv,
                permission::PermissionMode::Default,
                project.to_owned(),
            );
            assert_eq!(config.cwd, project);
            assert_eq!(config.mcp_paths[0], project.join(".mcp.json"));
            assert_eq!(
                config.provider_profiles.unwrap()["cwd-scoped-provider"]["baseUrl"],
                format!("https://{label}.invalid/v1")
            );
            assert_eq!(config.routing.unwrap()["projectMarker"], label);
            assert_eq!(config.plans_directory, Some(format!("{label}-plans")));
            assert_eq!(std::env::current_dir().unwrap(), process_cwd);
        }
    }

    #[test]
    fn setting_source_flags_default_and_scoped() {
        // Flag absent ⟶ all sources (both layers).
        assert_eq!(setting_source_flags(None), (true, true));
        // Single source.
        assert_eq!(setting_source_flags(Some("user")), (true, false));
        assert_eq!(setting_source_flags(Some("project")), (false, true));
        // `local` folds onto the project layer (no distinct lingxi layer).
        assert_eq!(setting_source_flags(Some("local")), (false, true));
        // Combined + whitespace + case-insensitive.
        assert_eq!(setting_source_flags(Some(" User , Project ")), (true, true));
        assert_eq!(setting_source_flags(Some("project,local")), (false, true));
        // Unknown / empty ⟶ neither file layer (env + defaults still apply).
        assert_eq!(setting_source_flags(Some("bogus")), (false, false));
        assert_eq!(setting_source_flags(Some("")), (false, false));
    }

    /// §27a: the oracle's `--mcp-config` handler (`Tl = {...ws, scope:"dynamic"}`)
    /// stamps every explicit entry `dynamic`, never `project` — so an
    /// unapproved `--mcp-config` server in a fresh project (no
    /// `enabledMcpjsonServers` record at all) must connect on the first
    /// launch, not sit `ProjectPendingApproval`. Before the fix this parsed at
    /// `ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)` and `McpPolicyContext::decide` blocked it.
    #[test]
    fn parse_cli_mcp_servers_are_never_project_approval_gated() {
        let raw = r#"{"mcpServers":{"docs":{"command":"docs-server"}}}"#.to_string();
        let cfgs = parse_cli_mcp_servers(Some(&vec![raw]));
        assert_eq!(cfgs.len(), 1);
        assert_eq!(cfgs[0].scope, mcp::ConfigScope::Dynamic);

        // A brand-new project's policy snapshot: no approval record for
        // "docs" at all (not approved, not rejected, `enableAll` unset).
        let policy = mcp::McpPolicyContext::default();
        assert_eq!(
            policy.decide(&cfgs[0]),
            mcp::McpServerDecision::Allow,
            "a --mcp-config server must never wait on the .mcp.json project \
             approval gate, which owns Project scope only"
        );
    }

    #[tokio::test]
    async fn test_runtime_credentials_preserve_explicit_fixture_home_and_never_use_broker() {
        let home = tempfile::tempdir().unwrap();
        let marker = home.path().join("settings.json");
        std::fs::write(&marker, "{}\n").unwrap();
        let mut cfg = {
            let mut __desktop_config = DesktopConfig::default();
            __desktop_config.build_info = harness_runtime::desktop::BuildInfo::new(
                env!("CARGO_PKG_VERSION"),
                option_env!("LINGXI_GIT_SHA_SHORT").unwrap_or("unknown"),
            );
            __desktop_config.lingxi_home = home.path().to_path_buf();
            __desktop_config
        };
        let policy = cfg.credential_storage_policy;
        let guard = isolate_test_runtime_config(&mut cfg).unwrap();
        assert!(
            guard.is_none(),
            "explicit fixture keeps ownership of its directory"
        );
        assert_eq!(cfg.lingxi_home, home.path());
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "{}\n");
        assert_eq!(
            cfg.credential_storage_policy, policy,
            "fixture isolation does not relax production policy"
        );
        let stack = harness_runtime::desktop::build_shared_credential_stack_with_policy(
            &cfg.lingxi_home,
            cfg.isolated_credential_storage,
            cfg.credential_storage_policy,
        )
        .await
        .unwrap();
        assert_eq!(
            stack.storage.backend(),
            lingxi_core::host::SecureStorageBackend::PlainText
        );
        assert!(!stack
            .storage
            .contains("cli-fixture", "fresh")
            .await
            .unwrap());
    }

    // `block_on` polls the root future on its calling thread; size both that
    // thread and Tokio's workers to the supported desktop runtime budget.
    fn run_on_supported_runtime_stack<F, Fut>(test: F)
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()>,
    {
        let worker = std::thread::Builder::new()
            .name("desktop-runtime-test".into())
            .stack_size(harness_runtime::RUNTIME_THREAD_STACK_SIZE)
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_multi_thread()
                    .enable_all()
                    .thread_stack_size(harness_runtime::RUNTIME_THREAD_STACK_SIZE)
                    .build()
                    .expect("build supported-stack Tokio runtime");
                runtime.block_on(test());
            })
            .expect("spawn supported-stack test thread");
        if let Err(panic) = worker.join() {
            std::panic::resume_unwind(panic);
        }
    }

    async fn fixture_cli_runtime(home: &std::path::Path, cwd: &std::path::Path) -> Runtime {
        fixture_cli_runtime_with_balance(home, cwd, None).await
    }

    async fn fixture_cli_runtime_with_balance(
        home: &std::path::Path,
        cwd: &std::path::Path,
        opening_balance: Option<u64>,
    ) -> Runtime {
        let session_id = lingxi_core::types::SessionId::new();
        if let Some(amount) = opening_balance {
            // Seed the actual SDK durable journal before assembly hydrates the
            // tracker. Legacy in-memory restore correctly rejects a live ledger.
            let lease =
                lingxi_core::host::live_sessions::LiveSessionDir::at_live(home.join("sessions"))
                    .claim_session_id(&session_id.to_string(), std::process::id())
                    .unwrap()
                    .into_shared();
            let coordinator =
                harness_runtime::desktop::session_state::SessionStateCoordinator::open(
                    home, session_id, lease,
                )
                .unwrap();
            let writer = coordinator.start().await.unwrap();
            cost::CostHydrator::hydrate(coordinator.as_ref(), session_id)
                .await
                .unwrap();
            coordinator
                .import_legacy_opening_balance(Some(amount))
                .await
                .unwrap();
            coordinator.close_and_drain().await.unwrap();
            writer.await.unwrap();
            drop(coordinator);
        }
        let argv = argv_of(&["--permission-mode", "acceptEdits"]);
        let cfg = {
            let mut __desktop_config = DesktopConfig::default();
            __desktop_config.build_info = harness_runtime::desktop::BuildInfo::new(
                env!("CARGO_PKG_VERSION"),
                "cli-live-state-test",
            );
            __desktop_config.lingxi_home = home.to_path_buf();
            __desktop_config.cwd = cwd.to_path_buf();
            __desktop_config.permission_mode = permission::PermissionMode::AcceptEdits;
            __desktop_config.session_id_override = Some(session_id.as_uuid().to_string());
            __desktop_config.bg_session_forker =
                Some(Arc::new(crate::bg_session_forker::CliBgSessionForker::new(
                    home.to_path_buf(),
                    home.to_path_buf(),
                    crate::background_launch::BackgroundLaunchOptions::from_argv(&argv),
                    permission::PermissionMode::AcceptEdits,
                )));
            __desktop_config
        };
        build_cli_runtime_from_config(
            cfg,
            Arc::new(orchestrator::test_support::MockOutputStream::new()),
            &argv,
        )
        .await
        .expect("isolated CLI runtime")
    }

    #[test]
    fn resumed_runtime_build_uses_selected_relocated_workspace_and_source() {
        run_on_supported_runtime_stack(|| async {
            use lingxi_core::host::session_context::ConversationMode;
            let root = tempfile::tempdir().unwrap();
            let home = root.path().join("home");
            let original = root.path().join("original");
            let moved = root.path().join("moved");
            let other = root.path().join("other");
            for path in [&original, &moved, &other] {
                std::fs::create_dir_all(path).unwrap();
            }
            let argv = Argv::default();
            for (index, destination) in [&moved, &other].into_iter().enumerate() {
                let id = uuid::Uuid::new_v4();
                let path = captured_resume_path_tests::transcript(
                    &home,
                    &original,
                    id,
                    "selected",
                    "2026-10-21T00:00:00.000Z",
                    "code",
                );
                use std::io::Write;
                writeln!(
                    std::fs::OpenOptions::new().append(true).open(&path).unwrap(),
                    "{}",
                    serde_json::json!({"type":"relocated", "sessionId":id.to_string(), "relocatedCwd":destination})
                )
                .unwrap();
                let source =
                    capture_selected_cli_source(&home, id, &path, Some(ConversationMode::Code))
                        .unwrap();
                let workspace = selected_resume_workspace(&source).unwrap();
                assert_eq!(workspace, *destination);
                let mut cfg = resolve_resumed_desktop_config_at(
                    &argv,
                    permission::PermissionMode::Default,
                    workspace,
                );
                cfg.lingxi_home = home.clone();
                cfg.isolated_credential_storage = true;
                cfg.startup_catalog = None;
                cfg.session_id_override = Some(id.to_string());
                cfg.session_transcript_path = Some(source.authority.path());
                install_published_branch(&mut cfg, id, source).unwrap();
                capture_tui_resume(&mut cfg, id, Some(ConversationMode::Code))
                    .await
                    .unwrap();
                let runtime = build_runtime_from_config(
                    cfg,
                    Arc::new(orchestrator::test_support::MockOutputStream::new()),
                )
                .await
                .unwrap();
                assert_eq!(runtime.session_cwd.cwd(), *destination);
                let writer = runtime.orchestrator.session_transcript_writer().unwrap();
                assert_eq!(writer.active_path(), std::fs::canonicalize(&path).unwrap());
                let message_id = uuid::Uuid::new_v4().to_string();
                let payload = lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                    &serde_json::json!({
                        "type":"user", "uuid":message_id, "parentUuid":null,
                        "sessionId":id.to_string(), "cwd":destination,
                        "timestamp":"2026-10-21T00:00:01.000Z", "version":"test",
                        "isSidechain":false,
                        "message":{"role":"user", "content":format!("built-{index}")}
                    })
                    .to_string(),
                )
                .unwrap();
                writer
                    .append_json_once_durable(&format!("test-{id}"), payload)
                    .await
                    .unwrap();
                let written = std::fs::read_to_string(&path).unwrap();
                let appended = written
                    .lines()
                    .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
                    .find(|row| row["uuid"] == message_id)
                    .expect("the selected transcript must contain the durable message");
                assert_eq!(appended["message"]["content"], format!("built-{index}"));
                assert!(!session::jsonl::session_path(
                    &home,
                    &destination.to_string_lossy(),
                    &id.to_string()
                )
                .exists());
                let report = runtime.session_lifecycle.shutdown_and_drain().await;
                assert!(report.complete, "shutdown errors: {:?}", report.errors);
            }
        });
    }

    #[test]
    fn cli_runtime_keeps_workflow_feed_and_watcher_until_shutdown() {
        run_on_supported_runtime_stack(|| async {
            let home = tempfile::tempdir().unwrap();
            let cwd = tempfile::tempdir().unwrap();
            let mut runtime = fixture_cli_runtime(home.path(), cwd.path()).await;

            // The TUI takes the sole receiver; the engine must retain its sender and
            // the settings watcher while the session is mounted.
            let mut workflow = runtime.workflow_events.take().expect("workflow feed");
            assert!(runtime.workflow_events.take().is_none());
            assert!(matches!(
                workflow.try_recv(),
                Ok(_) | Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ));
            let watcher = runtime.settings_watcher.clone();
            assert!(watcher.task_count() > 0, "fixture home should be watched");

            let report = runtime.session_lifecycle.shutdown_and_drain().await;
            assert!(report.complete, "shutdown errors: {:?}", report.errors);
            assert_eq!(watcher.task_count(), 0, "shutdown must join the watcher");
        });
    }

    async fn fixture_permission_action(
        runtime: &Runtime,
        paths: permission::PermissionPaths,
        action: tui::bottom_pane::PermissionAction,
    ) {
        let event = fixture_permission_action_with_rules(
            runtime,
            paths,
            action,
            Arc::new(tokio::sync::Mutex::new(Vec::new())),
        )
        .await;
        assert!(
            matches!(
                event,
                tui::TurnEvent::SystemNotice {
                    is_error: false,
                    ..
                }
            ),
            "{event:?}"
        );
    }

    async fn fixture_permission_action_with_rules(
        runtime: &Runtime,
        paths: permission::PermissionPaths,
        action: tui::bottom_pane::PermissionAction,
        rules: Arc<tokio::sync::Mutex<Vec<permission::PermissionRule>>>,
    ) -> tui::TurnEvent {
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let snapshot = Arc::new(std::sync::Mutex::new(
            tui::bottom_pane::permissions_editor_view::PermissionsSnapshot::load(&paths),
        ));
        crate::mode::run_permission_action(
            action,
            paths,
            rules,
            tx,
            snapshot,
            runtime.session_cwd.clone(),
            runtime.mcp_registry.clone(),
            runtime.enforcing_permission_gate.clone(),
            runtime.orchestrator.clone(),
        )
        .await;
        rx.recv().await.expect("action completion")
    }

    async fn fixture_permission_runtime(
        home: &std::path::Path,
        cwd: &std::path::Path,
        rules: Arc<tokio::sync::Mutex<Vec<permission::PermissionRule>>>,
    ) -> (
        Runtime,
        tokio::sync::mpsc::Receiver<tui_core::permission_bridge::PermissionExchange>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::channel(4);
        let gate = Arc::new(tui::permission_gate::TuiPermissionGate::new(tx, rules));
        let argv = argv_of(&["--permission-mode", "default"]);
        let cfg = {
            let mut __desktop_config = DesktopConfig::default();
            __desktop_config.lingxi_home = home.to_owned();
            __desktop_config.cwd = cwd.to_owned();
            __desktop_config.injected_permission_gate = Some(gate.clone());
            __desktop_config.permission_mode = permission::PermissionMode::Default;
            __desktop_config.permission_mode_cli_explicit = true;
            __desktop_config
        };
        let runtime = build_cli_runtime_from_config(
            cfg,
            Arc::new(orchestrator::test_support::MockOutputStream::new()),
            &argv,
        )
        .await
        .unwrap();
        bind_tui_permission_gate(&gate, &runtime);
        (runtime, rx)
    }

    async fn assert_live_permission_asks(
        gate: &Arc<dyn permission::PermissionGate>,
        rx: &mut tokio::sync::mpsc::Receiver<tui_core::permission_bridge::PermissionExchange>,
        input: &serde_json::Value,
    ) {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let input =
                harness_runtime::headless::Utf16JsonProjection::from_serde_value(input).unwrap();
            let check = gate.check("Bash", &input);
            tokio::pin!(check);
            let exchange = tokio::select! {
                decision = &mut check => panic!("expected a human prompt, got {decision:?}"),
                exchange = rx.recv() => exchange.expect("permission channel"),
            };
            exchange
                .resp_tx
                .send(permission::PermissionResponse::Deny)
                .unwrap();
            assert!(matches!(
                check.await,
                permission::PermissionDecision::Deny { .. }
            ));
        })
        .await
        .expect("permission prompt resolved");
    }

    #[tokio::test]
    async fn permission_editor_revokes_live_allow_without_erasing_other_sources() {
        use lingxi_core::types::SettingsScope;
        use permission::{PermissionBehavior, PermissionRuleSource, PermissionUpdateDestination};
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join(branding::DOT_DIR)).unwrap();
        let raw = r#"{"permissions":{"allow":["Bash"]}}"#;
        std::fs::write(home.path().join("settings.json"), raw).unwrap();
        for file in ["settings.json", "settings.local.json"] {
            std::fs::write(project.path().join(branding::DOT_DIR).join(file), raw).unwrap();
        }
        let rules = Arc::new(tokio::sync::Mutex::new(
            [
                SettingsScope::User,
                SettingsScope::Project,
                SettingsScope::Local,
            ]
            .into_iter()
            .flat_map(|scope| {
                permission::permission_rules_from_settings_json(
                    raw,
                    PermissionRuleSource::Settings(scope),
                )
                .unwrap()
            })
            .collect::<Vec<_>>(),
        ));
        let (runtime, mut permission_rx) =
            fixture_permission_runtime(home.path(), project.path(), rules.clone()).await;
        let gate = runtime.enforcing_permission_gate.as_ref().unwrap().clone();
        let input = serde_json::json!({"command": "touch permitted"});
        let paths = permission::PermissionPaths {
            lingxi_home: home.path().to_owned(),
            cwd: project.path().to_owned(),
        };
        assert!(matches!(
            gate.check(
                "Bash",
                &harness_runtime::headless::Utf16JsonProjection::from_serde_value(&input).unwrap()
            )
            .await,
            permission::PermissionDecision::Allow
        ));
        for (dest, removed_source, remaining) in [
            (
                PermissionUpdateDestination::LocalSettings,
                SettingsScope::Local,
                2,
            ),
            (
                PermissionUpdateDestination::UserSettings,
                SettingsScope::User,
                1,
            ),
            (
                PermissionUpdateDestination::ProjectSettings,
                SettingsScope::Project,
                0,
            ),
        ] {
            let event = fixture_permission_action_with_rules(
                &runtime,
                paths.clone(),
                tui::bottom_pane::PermissionAction::Remove {
                    rule: "Bash".into(),
                    behavior: PermissionBehavior::Allow,
                    dest,
                },
                rules.clone(),
            )
            .await;
            assert!(matches!(
                event,
                tui::TurnEvent::SystemNotice {
                    is_error: false,
                    ..
                }
            ));
            let cached = rules.lock().await;
            assert_eq!(cached.len(), remaining);
            assert!(cached
                .iter()
                .all(|rule| rule.source != PermissionRuleSource::Settings(removed_source)));
            drop(cached);
            if remaining > 0 {
                assert!(
                    matches!(
                        gate.check(
                            "Bash",
                            &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                                &input
                            )
                            .unwrap()
                        )
                        .await,
                        permission::PermissionDecision::Allow
                    ),
                    "other settings grants must remain live"
                );
            }
        }
        assert_live_permission_asks(&gate, &mut permission_rx, &input).await;
        runtime.session_lifecycle.shutdown_and_drain().await;
    }

    #[tokio::test]
    async fn permission_editor_live_ask_and_deny_override_cached_allow() {
        use permission::{PermissionBehavior, PermissionRuleSource, PermissionUpdateDestination};
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join(branding::DOT_DIR)).unwrap();
        let raw = r#"{"permissions":{"allow":["Bash"]}}"#;
        std::fs::write(
            project
                .path()
                .join(branding::DOT_DIR)
                .join("settings.local.json"),
            raw,
        )
        .unwrap();
        let rules = Arc::new(tokio::sync::Mutex::new(
            permission::permission_rules_from_settings_json(
                raw,
                PermissionRuleSource::Settings(lingxi_core::types::SettingsScope::Local),
            )
            .unwrap(),
        ));
        let (runtime, mut permission_rx) =
            fixture_permission_runtime(home.path(), project.path(), rules.clone()).await;
        let gate = runtime.enforcing_permission_gate.as_ref().unwrap().clone();
        let input = serde_json::json!({"command":"touch permitted"});
        let paths = permission::PermissionPaths {
            lingxi_home: home.path().to_owned(),
            cwd: project.path().to_owned(),
        };
        assert!(matches!(
            gate.check(
                "Bash",
                &harness_runtime::headless::Utf16JsonProjection::from_serde_value(&input).unwrap()
            )
            .await,
            permission::PermissionDecision::Allow
        ));
        for behavior in [PermissionBehavior::Ask, PermissionBehavior::Deny] {
            let event = fixture_permission_action_with_rules(
                &runtime,
                paths.clone(),
                tui::bottom_pane::PermissionAction::Add {
                    rule: "Bash(touch *)".into(),
                    behavior,
                    dest: PermissionUpdateDestination::LocalSettings,
                },
                rules.clone(),
            )
            .await;
            assert!(matches!(
                event,
                tui::TurnEvent::SystemNotice {
                    is_error: false,
                    ..
                }
            ));
            assert_eq!(
                rules.lock().await.len(),
                1,
                "the transport cache still contains its original allow"
            );
            if behavior == PermissionBehavior::Ask {
                assert_live_permission_asks(&gate, &mut permission_rx, &input).await;
            } else {
                assert!(matches!(
                    gate.check(
                        "Bash",
                        &harness_runtime::headless::Utf16JsonProjection::from_serde_value(&input)
                            .unwrap()
                    )
                    .await,
                    permission::PermissionDecision::Deny { .. }
                ));
                assert!(
                    permission_rx.try_recv().is_err(),
                    "an explicit deny must not prompt"
                );
            }
            assert!(
                matches!(
                    gate.check(
                        "Bash",
                        &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                            &serde_json::json!({"command":"mkdir unrelated"})
                        )
                        .unwrap()
                    )
                    .await,
                    permission::PermissionDecision::Allow
                ),
                "content-scoped updates cannot deny unrelated commands"
            );
        }
        runtime.session_lifecycle.shutdown_and_drain().await;
    }

    #[tokio::test]
    async fn permission_editor_failed_write_keeps_live_allow() {
        use permission::{PermissionBehavior, PermissionRuleSource, PermissionUpdateDestination};
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join(branding::DOT_DIR)).unwrap();
        let path = project
            .path()
            .join(branding::DOT_DIR)
            .join("settings.local.json");
        let raw = r#"{"permissions":{"allow":["Bash"]}}"#;
        std::fs::write(&path, raw).unwrap();
        let rules = Arc::new(tokio::sync::Mutex::new(
            permission::permission_rules_from_settings_json(
                raw,
                PermissionRuleSource::Settings(lingxi_core::types::SettingsScope::Local),
            )
            .unwrap(),
        ));
        let (runtime, _) =
            fixture_permission_runtime(home.path(), project.path(), rules.clone()).await;
        std::fs::write(&path, "broken JSON").unwrap();
        let event = fixture_permission_action_with_rules(
            &runtime,
            permission::PermissionPaths {
                lingxi_home: home.path().to_owned(),
                cwd: project.path().to_owned(),
            },
            tui::bottom_pane::PermissionAction::Remove {
                rule: "Bash".into(),
                behavior: PermissionBehavior::Allow,
                dest: PermissionUpdateDestination::LocalSettings,
            },
            rules.clone(),
        )
        .await;
        assert!(matches!(
            event,
            tui::TurnEvent::SystemNotice { is_error: true, .. }
        ));
        assert_eq!(rules.lock().await.len(), 1);
        assert_eq!(std::fs::read_to_string(path).unwrap(), "broken JSON");
        assert!(matches!(
            runtime
                .enforcing_permission_gate
                .as_ref()
                .unwrap()
                .check(
                    "Bash",
                    &harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                        &serde_json::json!({"command":"touch permitted"})
                    )
                    .unwrap()
                )
                .await,
            permission::PermissionDecision::Allow
        ));
        runtime.session_lifecycle.shutdown_and_drain().await;
    }

    #[test]
    fn cli_background_fork_preserves_live_read_only_agent_restriction() {
        run_on_supported_runtime_stack(|| async {
            let home = tempfile::tempdir().unwrap();
            let workspace = tempfile::tempdir().unwrap();
            let argv = argv_of(&[
                "--agent",
                "reviewer",
                "--agents",
                r#"{"reviewer":{"description":"a test agent","prompt":"review code","permissionMode":"plan"}}"#,
            ]);
            let mut cfg = resolve_desktop_config_at(
                &argv,
                permission::PermissionMode::Default,
                workspace.path().to_owned(),
            );
            cfg.lingxi_home = home.path().to_owned();
            let output = Arc::new(orchestrator::test_support::MockOutputStream::new());
            let runtime = build_cli_runtime_from_config(cfg, output.clone(), &argv)
                .await
                .unwrap();
            assert_eq!(
                runtime.orchestrator.permission_mode().as_deref(),
                Some("plan")
            );
            assert!(!runtime.orchestrator.plan_mode().await);
            let (_, context) = runtime
                .background_forker
                .as_ref()
                .unwrap()
                .launch_identity()
                .unwrap();
            assert_eq!(
                context.resolved_permission_mode,
                Some(permission::PermissionMode::Plan)
            );
            let mut options = context.options.unwrap();
            options
                .freeze_permission_mode(context.resolved_permission_mode.unwrap())
                .unwrap();
            assert!(
                runtime
                    .session_lifecycle
                    .shutdown_and_drain()
                    .await
                    .complete
            );

            // Even when the agent definition is no longer installed in the
            // worker's catalog, the frozen policy must override preferences.
            let mut child = Argv::default();
            options.apply(&mut child);
            child.agent = None;
            child.agents = None;
            let mode =
                crate::permission_settings::resolve_permission_mode_at(&child, workspace.path()).0;
            let mut cfg =
                resolve_resumed_desktop_config_at(&child, mode, workspace.path().to_owned());
            cfg.lingxi_home = home.path().to_owned();
            cfg.permission_mode_preference = Some(permission::PermissionMode::AcceptEdits);
            assert!(cfg.permission_mode_cli_explicit);
            assert!(cfg.permission_mode_cli.is_none());
            let worker = build_cli_runtime_from_config(cfg, output, &child)
                .await
                .unwrap();
            assert_eq!(
                worker.orchestrator.permission_mode().as_deref(),
                Some("plan")
            );
            assert!(!worker.orchestrator.plan_mode().await);
            assert!(worker.session_lifecycle.shutdown_and_drain().await.complete);
        });
    }

    #[test]
    fn cli_background_fork_uses_live_permission_and_cd_authority() {
        run_on_supported_runtime_stack(|| async {
            let home = tempfile::tempdir().unwrap();
            let first = tempfile::tempdir().unwrap();
            let second = tempfile::tempdir().unwrap();
            let runtime = fixture_cli_runtime(home.path(), first.path()).await;
            let forker = runtime.background_forker.as_ref().unwrap().clone();
            let paths = permission::PermissionPaths {
                lingxi_home: home.path().to_owned(),
                cwd: first.path().to_owned(),
            };
            fixture_permission_action(
                &runtime,
                paths,
                tui::bottom_pane::PermissionAction::ChangeDirectory {
                    path: second.path().display().to_string(),
                },
            )
            .await;
            assert_eq!(runtime.session_cwd.cwd(), second.path());
            runtime
                .orchestrator
                .set_permission_mode("acceptEdits")
                .await
                .unwrap();
            runtime.orchestrator.set_plan_mode(true).await.unwrap();
            assert!(runtime
                .orchestrator
                .set_permission_mode("bypassPermissions")
                .await
                .is_err());
            assert!(runtime.orchestrator.plan_mode().await);
            let (cwd, context) = forker.launch_identity().unwrap();
            assert_eq!(cwd, second.path());
            assert_eq!(
                context.resolved_permission_mode,
                Some(permission::PermissionMode::AcceptEdits)
            );
            let mut argv = Argv::default();
            let mut options = context.options.unwrap();
            options
                .freeze_permission_mode(context.resolved_permission_mode.unwrap())
                .unwrap();
            options.apply(&mut argv);
            assert_eq!(argv.permission_mode.as_deref(), Some("acceptEdits"));
            assert!(!argv.dangerously_skip_permissions);
            // The same forker sees subsequent changes, rather than freezing the first read.
            runtime
                .orchestrator
                .set_permission_mode("default")
                .await
                .unwrap();
            assert!(runtime.orchestrator.plan_mode().await);
            runtime.orchestrator.set_plan_mode(false).await.unwrap();
            assert_eq!(
                forker.launch_identity().unwrap().1.resolved_permission_mode,
                Some(permission::PermissionMode::Default)
            );
            // A closed foreground must reject launches even when an unrelated
            // consumer deliberately keeps the allocation and live gate alive.
            let keeper = runtime.orchestrator.clone();
            let shutdown = runtime.session_lifecycle.shutdown_and_drain().await;
            assert!(shutdown.complete, "{:?}", shutdown.errors);
            assert_eq!(keeper.permission_mode().as_deref(), Some("default"));
            assert!(
                forker.launch_identity().is_err(),
                "shutdown revokes launch authority before runtime drop"
            );
            use lingxi_core::host::bg_session_forker::{BgSessionForker, BgSessionSnapshot};
            let conversation = BgSessionSnapshot::default();
            let prompt = "".into();
            assert!(forker
                .fork_to_background(&conversation, None, &prompt, "model")
                .await
                .is_err());
            assert!(forker
                .background_conversation(&conversation, None, &prompt, "model", &Default::default())
                .await
                .is_err());
            assert!(forker
                .resume_to_background(&uuid::Uuid::nil().to_string())
                .await
                .is_err());
            drop(runtime);
            assert!(
                forker.launch_identity().is_err(),
                "expired foreground must not retain launch authority"
            );
            drop(keeper);
        });
    }

    #[tokio::test]
    async fn tui_clear_resets_real_backend_history_cost_and_writer() {
        use lingxi_core::host::OrchestratorHandle;
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let runtime =
            fixture_cli_runtime_with_balance(home.path(), cwd.path(), Some(123_000_000)).await;
        let orch = &runtime.orchestrator;
        let old_id = orch.current_session_id().await;
        orch.append_meta_user_message(&"old-conversation-marker".into())
            .await
            .unwrap();
        assert!(!orch.snapshot_history().await.is_empty());
        assert_eq!(orch.snapshot_cost().await.total_nano_usd, 123_000_000);
        let old_path = session::jsonl::path::session_path(
            home.path(),
            &cwd.path().display().to_string(),
            &old_id.as_uuid().to_string(),
        );
        assert!(std::fs::read_to_string(&old_path)
            .unwrap()
            .contains("old-conversation-marker"));
        let new_id = crate::mode::clear_tui_backend(orch.as_ref(), Some("previous-conversation"))
            .await
            .unwrap();
        assert_ne!(new_id, old_id.as_uuid().to_string());
        assert!(std::fs::read_to_string(&old_path)
            .unwrap()
            .contains("previous-conversation"));
        assert!(
            orch.snapshot_history().await.is_empty(),
            "SDK context is reset, not just widget rows"
        );
        let cost = orch.snapshot_cost().await;
        assert_eq!(cost.session_id.as_uuid().to_string(), new_id);
        assert_eq!(cost.total_nano_usd, 0);
        let preserved_old = std::fs::read(&old_path).unwrap();
        orch.append_meta_user_message(&"new-conversation-marker".into())
            .await
            .unwrap();
        let new_path = session::jsonl::path::session_path(
            home.path(),
            &cwd.path().display().to_string(),
            &new_id,
        );
        let new_body = std::fs::read_to_string(new_path).unwrap();
        assert!(new_body.contains("new-conversation-marker"));
        assert!(!new_body.contains("old-conversation-marker"));
        assert!(!new_body.contains("previous-conversation"));
        assert_eq!(
            std::fs::read(old_path).unwrap(),
            preserved_old,
            "new messages cannot append to the cleared session"
        );
    }

    #[tokio::test]
    async fn permission_edit_after_cd_persists_to_live_project() {
        use permission::{PermissionBehavior, PermissionUpdateDestination};
        let home = tempfile::tempdir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let runtime = fixture_cli_runtime(home.path(), first.path()).await;
        let stale_paths = permission::PermissionPaths {
            lingxi_home: home.path().to_owned(),
            cwd: first.path().to_owned(),
        };
        fixture_permission_action(
            &runtime,
            stale_paths.clone(),
            tui::bottom_pane::PermissionAction::ChangeDirectory {
                path: second.path().display().to_string(),
            },
        )
        .await;
        for (rule, dest, file) in [
            (
                "Read",
                PermissionUpdateDestination::LocalSettings,
                "settings.local.json",
            ),
            (
                "Glob",
                PermissionUpdateDestination::ProjectSettings,
                "settings.json",
            ),
        ] {
            fixture_permission_action(
                &runtime,
                stale_paths.clone(),
                tui::bottom_pane::PermissionAction::Add {
                    rule: rule.into(),
                    behavior: PermissionBehavior::Allow,
                    dest,
                },
            )
            .await;
            assert!(!first.path().join(branding::DOT_DIR).join(file).exists());
            assert!(
                std::fs::read_to_string(second.path().join(branding::DOT_DIR).join(file))
                    .unwrap()
                    .contains(rule)
            );
        }
        let granted = tempfile::tempdir().unwrap();
        fixture_permission_action(
            &runtime,
            stale_paths.clone(),
            tui::bottom_pane::PermissionAction::AddDirectory {
                path: granted.path().display().to_string(),
                dest: PermissionUpdateDestination::LocalSettings,
            },
        )
        .await;
        assert!(runtime
            .session_cwd
            .trusted_dirs()
            .contains(&granted.path().to_owned()));
        let saved = std::fs::read_to_string(
            second
                .path()
                .join(branding::DOT_DIR)
                .join("settings.local.json"),
        )
        .unwrap();
        assert!(saved.contains(&granted.path().display().to_string()));
        assert!(!first
            .path()
            .join(branding::DOT_DIR)
            .join("settings.local.json")
            .exists());
        fixture_permission_action(
            &runtime,
            stale_paths,
            tui::bottom_pane::PermissionAction::Add {
                rule: "Grep".into(),
                behavior: PermissionBehavior::Allow,
                dest: PermissionUpdateDestination::UserSettings,
            },
        )
        .await;
        assert!(std::fs::read_to_string(home.path().join("settings.json"))
            .unwrap()
            .contains("Grep"));
    }

    #[tokio::test]
    async fn build_runtime_for_tui_wires_permission_channel() {
        // Non-print (interactive) argv: the TUI path injects the gate + channel.
        let argv = Argv::default();
        let build = build_runtime_for_tui(&argv)
            .await
            .expect("build_runtime_for_tui");
        // The receiver exists and is open (the gate holds the sender).
        // try_recv on an empty-but-open channel returns Empty, not Disconnected.
        let mut rx = build.permission_rx;
        assert!(
            matches!(
                rx.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ),
            "permission_rx must be wired + open (gate holds the sender)"
        );
        let mut ask_rx = build.ask_user_question_rx;
        assert!(
            matches!(
                ask_rx.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ),
            "ask_user_question_rx must be wired + open (resolver holds the sender)"
        );
        let mut computer_access_rx = build.computer_access_rx;
        assert!(
            matches!(
                computer_access_rx.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ),
            "computer_access_rx must be wired + open (resolver holds the sender)"
        );
    }

    #[tokio::test]
    async fn build_runtime_with_defaults() {
        let argv = Argv {
            prompt: Some("hi".into()),
            print: true,
            no_stream: true,
            ..Argv::default()
        };
        let output: Arc<dyn OutputStream> =
            Arc::new(orchestrator::test_support::MockOutputStream::new());
        let r = build_runtime(&argv, output, permission::PermissionMode::Default).await;
        let r = r.expect("build_runtime failed");
        // M6-06: cost tracker must be wired.
        assert!(
            r.orchestrator.has_cost_tracker(),
            "build_runtime did not wire CostTracker"
        );
        // M6-07: three registries must be wired.
        assert!(
            r.orchestrator.has_mcp_registry(),
            "build_runtime did not wire McpRegistry"
        );
        assert!(
            r.orchestrator.has_hook_registry(),
            "build_runtime did not wire HookRegistry"
        );
        assert!(
            r.orchestrator.has_agent_catalog(),
            "build_runtime did not wire agent catalog"
        );
        // M6-08: compactor must be wired.
        assert!(
            r.orchestrator.has_compaction(),
            "build_runtime did not wire CompactionOrchestrator"
        );
    }

    /// Opus-fallback hop: `--fallback-model` threads into
    /// `DesktopConfig.fallback_model` in `--print` mode, and is dropped (left
    /// `None`) in interactive mode — mirroring claude-code's "only works with
    /// --print" restriction.
    #[test]
    fn fallback_model_threads_through_in_print_mode() {
        let base = Argv {
            prompt: Some("hi".into()),
            print: true,
            fallback_model: Some("claude-opus-4-20250514".into()),
            no_stream: true,
            ..Argv::default()
        };

        // `--print` ⟶ honored.
        let cfg = resolve_desktop_config(&base, permission::PermissionMode::Default);
        assert_eq!(
            cfg.fallback_model.as_deref(),
            Some("claude-opus-4-20250514")
        );

        // Interactive (no `--print`) ⟶ dropped to `None`.
        let interactive = Argv {
            print: false,
            ..base.clone()
        };
        let cfg = resolve_desktop_config(&interactive, permission::PermissionMode::Default);
        assert!(cfg.fallback_model.is_none());

        // No flag at all ⟶ `None` even in print mode.
        let absent = Argv {
            fallback_model: None,
            ..base
        };
        let cfg = resolve_desktop_config(&absent, permission::PermissionMode::Default);
        assert!(cfg.fallback_model.is_none());
    }

    /// `--max-turns` / `--max-budget-usd` are "only works with --print" in
    /// claude-code: they thread into the config in print mode and are dropped to
    /// `None` (caps inert) in interactive mode — same soft restriction as
    /// `--fallback-model`.
    #[test]
    fn max_turns_and_budget_are_print_gated() {
        let printed = Argv::from_iter([
            "lingxi-cli",
            "--print",
            "--max-turns",
            "3",
            "--max-budget-usd",
            "1.5",
            "hi",
        ])
        .unwrap();
        let cfg = resolve_desktop_config(&printed, permission::PermissionMode::Default);
        assert_eq!(cfg.max_turns, Some(3));
        assert_eq!(cfg.max_budget_usd, Some(1.5));

        // Interactive (no `--print`) ⟶ both dropped to `None`.
        let interactive =
            Argv::from_iter(["lingxi-cli", "--max-turns", "3", "--max-budget-usd", "1.5"]).unwrap();
        let cfg = resolve_desktop_config(&interactive, permission::PermissionMode::Default);
        assert!(cfg.max_turns.is_none());
        assert!(cfg.max_budget_usd.is_none());
    }

    /// (M3 cc2.1.198) `--safe-mode` / `--bare` gating in `resolve_desktop_config`:
    /// gates thread into `DesktopConfig.customization_gates`; safe mode nulls the
    /// discovered `.mcp.json` paths (binary `fQ`: only flag-supplied servers
    /// survive) and drops the memory provider; bare keeps MCP discovery and only
    /// drops the memory provider when no `--add-dir` is given (`eue()`'s
    /// `explicitlyRequested:cI().length>0`).
    #[test]
    fn safe_mode_and_bare_gate_desktop_config() {
        // Baseline: no reduced mode — provider present, real MCP paths.
        let base = Argv::from_iter(["lingxi-cli", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&base, permission::PermissionMode::Default);
        assert!(!cfg.customization_gates.safe_mode);
        assert!(!cfg.customization_gates.bare);
        assert!(cfg.startup_catalog.is_some());
        assert!(cfg.memory_provider.is_some());
        assert!(cfg.mcp_paths.iter().any(|p| p.ends_with(".mcp.json")));

        // Safe mode: gates set, memory off, discovered MCP paths nulled.
        let safe = Argv::from_iter(["lingxi-cli", "--safe-mode", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&safe, permission::PermissionMode::Default);
        assert!(cfg.customization_gates.safe_mode);
        assert!(
            cfg.memory_provider.is_none(),
            "safe mode disables LINGXI.md"
        );
        assert_eq!(cfg.mcp_paths[0], cfg.mcp_paths[1]);
        assert!(!cfg.mcp_paths[0].exists());
        assert!(cfg.mcp_paths[0]
            .file_name()
            .and_then(std::ffi::OsStr::to_str)
            .is_some_and(|name| name.starts_with(".lingxi-no-mcp-config-")));

        // Safe mode + --add-dir: NO escape (unlike bare).
        let safe_dir =
            Argv::from_iter(["lingxi-cli", "--safe-mode", "--add-dir", "/tmp", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&safe_dir, permission::PermissionMode::Default);
        assert!(
            cfg.memory_provider.is_none(),
            "--add-dir does not re-enable in safe mode"
        );

        // Bare: gates set, memory off, but MCP discovery KEPT (bare's help
        // never lists MCP among the skips; `V5d.mcpAutoDiscovered:!1`).
        let bare = Argv::from_iter(["lingxi-cli", "--bare", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&bare, permission::PermissionMode::Default);
        assert!(cfg.customization_gates.bare);
        assert!(cfg.startup_catalog.is_none());
        assert!(
            cfg.memory_provider.is_none(),
            "bare skips CLAUDE.md auto-discovery"
        );
        assert!(cfg.mcp_paths.iter().any(|p| p.ends_with(".mcp.json")));

        // Bare + --add-dir: explicit request re-enables the memory hierarchy.
        let bare_dir =
            Argv::from_iter(["lingxi-cli", "--bare", "--add-dir", "/tmp", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&bare_dir, permission::PermissionMode::Default);
        assert!(
            cfg.memory_provider.is_some(),
            "--add-dir re-enables LINGXI.md in bare"
        );
    }

    /// (M3 cc2.1.198) `--no-session-persistence` threads into
    /// `DesktopConfig.session_persistence` print-gated (the binary hard-errors
    /// on non-print use; this guard keeps direct callers faithful too).
    #[test]
    fn no_session_persistence_is_print_gated() {
        let printed =
            Argv::from_iter(["lingxi-cli", "--print", "--no-session-persistence", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&printed, permission::PermissionMode::Default);
        assert!(!cfg.session_persistence);

        // Flag absent (print) ⟶ persist.
        let plain = Argv::from_iter(["lingxi-cli", "--print", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&plain, permission::PermissionMode::Default);
        assert!(cfg.session_persistence);

        // Interactive misuse never reaches here (run_cli hard-errors), but a
        // direct caller stays faithful: non-print keeps persistence on.
        let interactive =
            Argv::from_iter(["lingxi-cli", "--no-session-persistence", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&interactive, permission::PermissionMode::Default);
        assert!(cfg.session_persistence);
    }

    #[test]
    fn resolve_api_base_default() {
        // Snapshot the env first to avoid clobbering other tests.
        let prior = std::env::var("LINGXI_API_BASE_URL").ok();
        std::env::remove_var("LINGXI_API_BASE_URL");
        let base = resolve_api_base();
        assert_eq!(base, "https://api.anthropic.com");
        if let Some(v) = prior {
            std::env::set_var("LINGXI_API_BASE_URL", v);
        }
    }

    // ---- ANTHROPIC_MODEL env-pin resolution (claude-code D4) ----------------
    //
    // `resolve_desktop_config` reads the process-global `ANTHROPIC_MODEL`; the
    // tests serialize on one lock and restore the prior value.
    use std::sync::Mutex;
    static MODEL_ENV_LOCK: Mutex<()> = Mutex::new(());

    struct ModelEnvGuard {
        prev: Option<String>,
    }
    impl ModelEnvGuard {
        fn set(val: &str) -> Self {
            let prev = std::env::var("ANTHROPIC_MODEL").ok();
            std::env::set_var("ANTHROPIC_MODEL", val);
            Self { prev }
        }
        fn unset() -> Self {
            let prev = std::env::var("ANTHROPIC_MODEL").ok();
            std::env::remove_var("ANTHROPIC_MODEL");
            Self { prev }
        }
    }
    impl Drop for ModelEnvGuard {
        fn drop(&mut self) {
            match &self.prev {
                Some(v) => std::env::set_var("ANTHROPIC_MODEL", v),
                None => std::env::remove_var("ANTHROPIC_MODEL"),
            }
        }
    }

    #[test]
    fn anthropic_model_env_pins_default_model() {
        let _lock = MODEL_ENV_LOCK.lock().unwrap();
        // A non-empty ANTHROPIC_MODEL overrides the settings-derived / built-in
        // default (it is applied ABOVE load_settings_model), and marks the model
        // env-pinned (user/env-owned provenance).
        let _g = ModelEnvGuard::set("claude-opus-4-1-20250805");
        let argv = Argv::from_iter(["lingxi-cli", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&argv, permission::PermissionMode::Default);
        assert_eq!(cfg.default_model, "claude-opus-4-1-20250805");
        assert!(cfg.default_model_env_pinned);
        // Kept SEPARATE from `--model` explicitness (no `--model` flag here).
        assert!(!cfg.default_model_explicit);
    }

    #[test]
    fn model_flag_beats_anthropic_model_env() {
        let _lock = MODEL_ENV_LOCK.lock().unwrap();
        // claude-code D4: `--model` (`r`) wins over `process.env.ANTHROPIC_MODEL`.
        let _g = ModelEnvGuard::set("claude-opus-4-1-20250805");
        let argv =
            Argv::from_iter(["lingxi-cli", "--model", "claude-sonnet-4-5-20250929", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&argv, permission::PermissionMode::Default);
        assert_eq!(cfg.default_model, "claude-sonnet-4-5-20250929");
        // `--model` is the explicit user choice.
        assert!(cfg.default_model_explicit);
    }

    #[test]
    fn empty_or_blank_anthropic_model_env_ignored() {
        let _lock = MODEL_ENV_LOCK.lock().unwrap();
        // Empty string ⟶ not a pin (claude-code `?? Mi()?.model` falls through).
        let _g = ModelEnvGuard::set("");
        let argv = Argv::from_iter(["lingxi-cli", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&argv, permission::PermissionMode::Default);
        assert!(
            !cfg.default_model_env_pinned,
            "empty ANTHROPIC_MODEL must not pin the model"
        );
        // Whitespace-only is likewise ignored (trimmed-empty).
        let _g2 = ModelEnvGuard::set("   ");
        let cfg = resolve_desktop_config(&argv, permission::PermissionMode::Default);
        assert!(
            !cfg.default_model_env_pinned,
            "blank ANTHROPIC_MODEL must not pin the model"
        );
    }

    #[test]
    fn absent_anthropic_model_env_leaves_model_unpinned() {
        let _lock = MODEL_ENV_LOCK.lock().unwrap();
        let _g = ModelEnvGuard::unset();
        let argv = Argv::from_iter(["lingxi-cli", "hi"]).unwrap();
        let cfg = resolve_desktop_config(&argv, permission::PermissionMode::Default);
        assert!(!cfg.default_model_env_pinned);
    }

    #[test]
    fn flag_settings_env_reads_only_string_values_and_filters_color_controls() {
        let env = flag_settings_env(
            r#"{"env":{"TOOL":"flag-tool","COUNT":3,"NO_COLOR":"1","FORCE_COLOR":"1"}}"#,
        );
        assert_eq!(env.get("TOOL").map(String::as_str), Some("flag-tool"));
        assert!(!env.contains_key("COUNT"));
        assert!(!env.contains_key("NO_COLOR"));
        assert!(!env.contains_key("FORCE_COLOR"));
    }

    #[test]
    fn parse_flag_settings_accepts_inline_json_and_file_paths() {
        let source = r#"{"autoMode":{"allow":["\ud800"]}}"#;
        assert_eq!(
            read_flag_settings_source_checked(Some(source))
                .unwrap()
                .as_deref(),
            Some(source)
        );
        let inline = parse_flag_settings(Some(r#"{"workflowSizeGuideline":"large"}"#)).unwrap();
        assert_eq!(inline.workflow_size_guideline.as_deref(), Some("large"));

        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("flag-settings.json");
        std::fs::write(&path, r#"{"workflowSizeGuideline":"small"}"#).unwrap();
        let from_file = parse_flag_settings(path.to_str()).unwrap();
        assert_eq!(from_file.workflow_size_guideline.as_deref(), Some("small"));
    }

    #[test]
    fn parse_flag_settings_ignores_missing_or_invalid_input() {
        assert!(parse_flag_settings(None).is_none());
        assert!(parse_flag_settings(Some("{not-json")).is_none());
        assert!(parse_flag_settings(Some("/definitely/not/a/settings/file")).is_none());
    }

    #[test]
    fn parse_flag_settings_rejects_files_above_two_mebibytes() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("too-big.json");
        let over =
            usize::try_from(lingxi_core::settings::loader::MAX_SETTINGS_FILE_BYTES).unwrap() + 1;
        std::fs::write(&path, vec![b' '; over]).unwrap();
        let err = parse_flag_settings_checked(path.to_str()).unwrap_err();
        assert_eq!(
            err,
            lingxi_core::settings::loader::SETTINGS_FILE_SIZE_LIMIT_MESSAGE
        );
        assert!(parse_flag_settings(path.to_str()).is_none());
        // Inline JSON is not a file — the cap does not apply.
        assert!(parse_flag_settings_checked(Some(r#"{"model":"opus"}"#))
            .unwrap()
            .is_some());
    }
}
