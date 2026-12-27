//! `lingxi-cli mcp` — Configure and manage MCP servers.
//!
//! MCP CLI surface, with local configuration and output compatible with
//! Claude Code and the LingXi command name and policy extensions retained.
//!
//! REAL-IMPLEMENTED, local-config only (no network, no LLM turn):
//!   * `add` / `add-json` — write a server into the chosen scope's config file
//!     (`~/.lingxi.json` for local/user, `<cwd>/.mcp.json` for project) via the
//!     `migrations::global_config` read-modify-write substrate + serde_json.
//!   * `remove` — delete a server from a scope (or from whichever scope holds it
//!     when `--scope` is omitted).
//!   * `list` — read configured servers across all three scopes and print them.
//!   * `get` — print one server's details.
//!   * `reset-project-choices` — clear the project's approved/rejected
//!     `.mcp.json` server choices in the global config.
//!
//! `serve` enters a real long-running CLI path; `login` / `logout` drive the
//! configured MCP OAuth flow via `mcp::oauth`; `add-from-claude-desktop` imports
//! Claude Desktop server entries into the selected scope.

mod add_json;
mod display;

use crate::exit_codes::{RUNTIME_ERROR, SUCCESS};
use clap::{Args, Subcommand};
use lingxi_core::host::CredentialStoragePolicy;
use mcp::connection::ConfigScope;
use mcp::oauth;
use platform_posix::{self, PosixClock, PosixHttp};
use std::collections::{hash_map::Entry, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use telemetry::{AnalyticsValue, LogEventMetadata};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::sync::Mutex;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

/// `mcp` family payload (a commander subcommand group). Bare `lingxi-cli mcp`
/// (no child) prints help, matching claude.
#[derive(Debug, Clone, Args)]
pub struct Cli {
    /// The chosen child command (`Option` so a bare parent prints help instead
    /// of erroring).
    #[command(subcommand)]
    pub command: Option<Sub>,
}

pub use lingxi_core::types::WritableScope;

/// The `--scope` flag's own type, kept distinct from [`WritableScope`] purely
/// so clap keeps generating its `[possible values: local, user, project]` help
/// and its own invalid-value error.
///
/// argv is a wire like any other, and this is its adapter — it carries no
/// semantics of its own and converts to [`WritableScope`] the moment it is
/// read. (Where claude's *exact* message matters instead of clap's, the arg is
/// a raw `String` parsed by [`parse_add_scope`]; see `AddArgs::scope`.)
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum ScopeArg {
    /// Private to you in this project (`~/.lingxi.json` `projects.<key>`).
    Local,
    /// Available across all your projects (`~/.lingxi.json` top-level).
    User,
    /// Shared with everyone via `<cwd>/.mcp.json`.
    Project,
}

impl From<ScopeArg> for WritableScope {
    fn from(value: ScopeArg) -> Self {
        match value {
            ScopeArg::Local => Self::Local,
            ScopeArg::User => Self::User,
            ScopeArg::Project => Self::Project,
        }
    }
}

/// Lowercase scope label used in claude's success strings
/// (`… to local config`). Project scope is `project` here (the `add`
/// success line is `… to project config`).
fn scope_label(scope: WritableScope) -> &'static str {
    match scope {
        WritableScope::Local => "local",
        WritableScope::User => "user",
        WritableScope::Project => "project",
    }
}

/// Suffix for claude's `MCP server X already exists in <suffix>` error
/// (config.ts): local/user → `<scope> config`, project → `.mcp.json`.
fn scope_exists_suffix(scope: WritableScope) -> &'static str {
    match scope {
        WritableScope::Local => "local config",
        WritableScope::User => "user config",
        WritableScope::Project => ".mcp.json",
    }
}

/// Suffix for claude's `No MCP server named "X" <suffix>` not-found-in-scope
/// error: local/user → `in <scope> scope`, project → `in .mcp.json`.
fn scope_not_found_suffix(scope: WritableScope) -> &'static str {
    match scope {
        WritableScope::Local => "in local scope",
        WritableScope::User => "in user scope",
        WritableScope::Project => "in .mcp.json",
    }
}

/// Transport selector for `add` (`stdio | sse | http`, default `stdio`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum Transport {
    /// Local subprocess over stdin/stdout.
    Stdio,
    /// Server-Sent Events HTTP endpoint.
    Sse,
    /// JSON-over-HTTP endpoint.
    Http,
}

/// The `mcp` child commands. Names, args, and one-line descriptions byte-match
/// `claude mcp --help`.
#[derive(Debug, Clone, Subcommand)]
pub enum Sub {
    /// Add an MCP server to LingXi.
    ///
    /// Examples:
    ///   # Add HTTP server:
    ///   claude mcp add --transport http sentry https://mcp.sentry.dev/mcp
    ///
    ///   # Add HTTP server with headers:
    ///   claude mcp add --transport http corridor https://app.corridor.dev/api/mcp --header "Authorization: Bearer ..."
    ///
    ///   # Add stdio server with environment variables:
    ///   claude mcp add my-server -e API_KEY=xxx -- node ./my-server.js
    ///
    ///   # Add stdio server with subprocess flags:
    ///   claude mcp add my-server -- my-command --some-flag arg1
    Add(AddArgs),
    /// Import MCP servers from Claude Desktop (Mac and WSL only)
    #[command(name = "add-from-claude-desktop")]
    AddFromClaudeDesktop(AddFromClaudeDesktopArgs),
    /// Add an MCP server (stdio, SSE, HTTP, or WebSocket) with a JSON string, or - to read it from stdin
    #[command(name = "add-json")]
    AddJson(AddJsonArgs),
    /// Get details about an MCP server. Unapproved .mcp.json servers are shown
    /// as ⏸ Pending approval and not connected to; approved servers are
    /// health-checked unless disabled for this project. In a folder you have not
    /// trusted, user, plugin, and managed stdio servers are not started and show Not checked.
    Get(GetArgs),
    /// List configured MCP servers. Unapproved .mcp.json servers are shown as ⏸
    /// Pending approval and not connected to; approved servers are
    /// health-checked unless disabled for this project. In a folder you have not
    /// trusted, user, plugin, and managed stdio servers are not started and show Not checked.
    List,
    /// Authenticate with an MCP server (HTTP, SSE, or claude.ai connector)
    Login(LoginArgs),
    /// Clear stored OAuth credentials for an MCP server
    Logout(LogoutArgs),
    /// Remove an MCP server
    Remove(RemoveArgs),
    /// Reset all approved and rejected project-scoped (.mcp.json) servers within
    /// this project
    #[command(name = "reset-project-choices")]
    ResetProjectChoices,
    /// Start the LingXi MCP server
    Serve(ServeArgs),
    /// Manage the XAA (SEP-990) IdP connection
    ///
    /// Hidden because the oracle registers this group only under
    /// `CLAUDE_CODE_ENABLE_XAA` (see `mcp_xaa::xaa_enabled`); listing it
    /// unconditionally would advertise a surface a default install refuses.
    #[command(hide = true)]
    Xaa {
        #[command(subcommand)]
        sub: crate::commands::mcp_xaa::Sub,
    },
}

/// `mcp add <name> <commandOrUrl> [args...]` options.
#[derive(Debug, Clone, Args)]
pub struct AddArgs {
    /// Server name.
    // Explicit `value_name` so the usage placeholder and the
    // `missing required argument 'name'` error read `name` (commander parity),
    // not clap's default SCREAMING_SNAKE_CASE `<NAME>`.
    #[arg(value_name = "name")]
    pub name: String,
    /// Command (stdio) or URL (sse/http).
    #[arg(value_name = "commandOrUrl")]
    pub command_or_url: String,
    /// Subprocess args (after `--`), or extra positionals.
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub args: Vec<String>,
    /// Fixed port for OAuth callback (for servers requiring pre-registered
    /// redirect URIs)
    #[arg(long = "callback-port", value_name = "port")]
    pub callback_port: Option<String>,
    /// OAuth client ID for HTTP/SSE servers
    #[arg(long = "client-id", value_name = "clientId")]
    pub client_id: Option<String>,
    /// Prompt for OAuth client secret (or set MCP_CLIENT_SECRET env var)
    #[arg(long = "client-secret")]
    pub client_secret: bool,
    /// Set environment variables (e.g. -e KEY=value)
    #[arg(
        short = 'e',
        long = "env",
        value_name = "env",
        num_args = 1..,
        action = clap::ArgAction::Append
    )]
    pub env: Vec<String>,
    /// Set headers for HTTP/SSE servers, repeat for more (e.g. -H "X-Api-Key: abc123")
    #[arg(
        short = 'H',
        long = "header",
        value_name = "header",
        num_args = 1..,
        action = clap::ArgAction::Append
    )]
    pub header: Vec<String>,
    /// Configuration scope (local, user, or project)
    // Parsed as a raw string (NOT a clap `ValueEnum`) so an invalid/non-writable
    // scope produces claude's exact custom message (`Invalid scope: …` /
    // `Cannot add MCP server to scope: …`) instead of clap's enum error, and so
    // claude's full accepted set (local/user/project/dynamic/enterprise/claudeai/
    // managed/agent) is recognized before the writable-scope check. Validated in
    // `run_add` via [`parse_add_scope`].
    #[arg(
        short = 's',
        long = "scope",
        value_name = "scope",
        default_value = "local"
    )]
    pub scope: String,
    /// Transport type (stdio, sse, http). Defaults to stdio.
    // Raw string (not a `ValueEnum`) so `streamable-http` is accepted as an
    // `http` alias and an invalid value yields claude's exact `Invalid transport
    // type: …` message. Validated in `run_add` via [`parse_add_transport`].
    #[arg(short = 't', long = "transport", value_name = "transport")]
    pub transport: Option<String>,
}

/// `mcp add-from-claude-desktop` options.
#[derive(Debug, Clone, Args)]
pub struct AddFromClaudeDesktopArgs {
    /// Configuration scope (local, user, or project)
    #[arg(
        short = 's',
        long = "scope",
        value_name = "scope",
        default_value = "local"
    )]
    pub scope: ScopeArg,
}

/// `mcp add-json <name> <json>` options.
#[derive(Debug, Clone, Args)]
pub struct AddJsonArgs {
    /// Server name.
    // Explicit `value_name` so the usage placeholder and the
    // `missing required argument 'name'` error read `name` (commander parity),
    // not clap's default SCREAMING_SNAKE_CASE `<NAME>`.
    #[arg(value_name = "name")]
    pub name: String,
    /// JSON server config or - to read from stdin.
    #[arg(value_name = "json")]
    pub json: String,
    /// Prompt for OAuth client secret (or set MCP_CLIENT_SECRET env var)
    #[arg(long = "client-secret")]
    pub client_secret: bool,
    /// Configuration scope (local, user, or project)
    #[arg(
        short = 's',
        long = "scope",
        value_name = "scope",
        default_value = "local"
    )]
    pub scope: String,
}

/// `mcp get <name>` options.
#[derive(Debug, Clone, Args)]
pub struct GetArgs {
    /// Server name.
    // Explicit `value_name` so the usage placeholder and the
    // `missing required argument 'name'` error read `name` (commander parity),
    // not clap's default SCREAMING_SNAKE_CASE `<NAME>`.
    #[arg(value_name = "name")]
    pub name: String,
}

/// `mcp login <name>` options.
#[derive(Debug, Clone, Args)]
pub struct LoginArgs {
    /// Server name.
    // Explicit `value_name` so the usage placeholder and the
    // `missing required argument 'name'` error read `name` (commander parity),
    // not clap's default SCREAMING_SNAKE_CASE `<NAME>`.
    #[arg(value_name = "name")]
    pub name: String,
    /// Print the authorization URL instead of opening a browser (for
    /// SSH/headless sessions — paste the redirect URL back when prompted)
    #[arg(long = "no-browser")]
    pub no_browser: bool,
}

/// `mcp logout <name>` options.
#[derive(Debug, Clone, Args)]
pub struct LogoutArgs {
    /// Server name.
    // Explicit `value_name` so the usage placeholder and the
    // `missing required argument 'name'` error read `name` (commander parity),
    // not clap's default SCREAMING_SNAKE_CASE `<NAME>`.
    #[arg(value_name = "name")]
    pub name: String,
}

/// `mcp remove <name>` options.
#[derive(Debug, Clone, Args)]
pub struct RemoveArgs {
    /// Server name.
    // Explicit `value_name` so the usage placeholder and the
    // `missing required argument 'name'` error read `name` (commander parity),
    // not clap's default SCREAMING_SNAKE_CASE `<NAME>`.
    #[arg(value_name = "name")]
    pub name: String,
    /// Configuration scope (local, user, or project) - if not specified,
    /// removes from whichever scope it exists in
    #[arg(short = 's', long = "scope", value_name = "scope")]
    pub scope: Option<ScopeArg>,
}

/// `mcp serve` options.
#[derive(Debug, Clone, Args)]
pub struct ServeArgs {
    /// Enable debug mode
    #[arg(short = 'd', long = "debug")]
    pub debug: bool,
    /// Override verbose mode setting from config
    #[arg(long = "verbose")]
    pub verbose: bool,
}

/// Run the `mcp` family.
pub async fn run(cli: &Cli) -> i32 {
    run_with_argv(cli, &crate::argv::Argv::default()).await
}

pub(super) async fn run_with_argv(cli: &Cli, argv: &crate::argv::Argv) -> i32 {
    // Standalone subcommands still need to enter the same analytics path as
    // runtime-backed commands. `AnalyticsBus::log_event` mirrors the event to
    // the process telemetry runtime even when no command-specific sink is
    // attached. Avoid retaining the last 1,000 events without a consumer.
    let analytics_bus = Arc::new(telemetry::AnalyticsBus::with_default_sink());
    run_with_analytics_bus(cli, Some(&analytics_bus), argv).await
}

/// Run the `mcp` family with a caller-owned analytics bus.
///
/// This mirrors the plugin command seam and gives command tests a sink-backed
/// way to assert the exact provider-neutral event payload and timing without
/// changing the real command entry points.
pub async fn run_with_shared_analytics_bus(
    cli: &Cli,
    analytics_bus: Arc<telemetry::AnalyticsBus>,
) -> i32 {
    run_with_analytics_bus(cli, Some(&analytics_bus), &crate::argv::Argv::default()).await
}

async fn run_with_analytics_bus(
    cli: &Cli,
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
    argv: &crate::argv::Argv,
) -> i32 {
    let Some(command) = &cli.command else {
        // Bare `lingxi-cli mcp`: print help, matching claude's commander group.
        print_family_help();
        return SUCCESS;
    };
    match command {
        Sub::Add(a) => run_add(a, analytics_bus).await,
        Sub::AddJson(a) => run_add_json(a, analytics_bus).await,
        Sub::Remove(a) => run_remove(a, analytics_bus).await,
        Sub::List => run_list(analytics_bus, argv).await,
        Sub::Get(a) => run_get(a, analytics_bus, argv).await,
        Sub::ResetProjectChoices => run_reset_project_choices(),
        Sub::Serve(a) => run_serve(a).await,
        Sub::Login(a) => run_login(a, analytics_bus, argv).await,
        Sub::Logout(a) => run_logout(a, analytics_bus, argv).await,
        Sub::AddFromClaudeDesktop(a) => run_add_from_claude_desktop(a, analytics_bus).await,
        Sub::Xaa { sub } => crate::commands::mcp_xaa::run(sub).await,
    }
}

/// Submit one CLI command-entry event through the existing analytics bus.
///
/// The command entry points intentionally pass only the fields present in the
/// oracle's `Ss("tengu_mcp_*", payload)` call. In particular, server names are
/// never added to events whose oracle payload is `{}` and add events never
/// include the raw command or URL.
async fn emit_mcp_cli_event(
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
    event: &'static str,
    metadata: LogEventMetadata,
) {
    if let Some(bus) = analytics_bus {
        bus.log_event(event, metadata).await;
    }
}

fn metadata_string(value: impl Into<String>) -> AnalyticsValue {
    AnalyticsValue::String(value.into())
}

fn mcp_add_command_metadata(a: &AddArgs, transport: Transport) -> LogEventMetadata {
    let transport = transport_label(transport);
    let looks_like_url = a.command_or_url.starts_with("http://")
        || a.command_or_url.starts_with("https://")
        || a.command_or_url.starts_with("localhost")
        || a.command_or_url.ends_with("/sse")
        || a.command_or_url.ends_with("/mcp");
    let mut metadata = LogEventMetadata::new();
    metadata.insert("type".into(), metadata_string(transport));
    metadata.insert("scope".into(), metadata_string(a.scope.clone()));
    metadata.insert("source".into(), metadata_string("command"));
    metadata.insert("transport".into(), metadata_string(transport));
    metadata.insert(
        "transportExplicit".into(),
        AnalyticsValue::Bool(a.transport.is_some()),
    );
    metadata.insert("looksLikeUrl".into(), AnalyticsValue::Bool(looks_like_url));
    metadata
}

fn mcp_add_json_metadata(scope: WritableScope, server_type: &str) -> LogEventMetadata {
    let mut metadata = LogEventMetadata::new();
    metadata.insert("scope".into(), metadata_string(scope_label(scope)));
    metadata.insert("source".into(), metadata_string("json"));
    metadata.insert("type".into(), metadata_string(server_type));
    metadata
}

fn mcp_add_desktop_metadata(scope: WritableScope) -> LogEventMetadata {
    let mut metadata = LogEventMetadata::new();
    metadata.insert("scope".into(), metadata_string(scope_label(scope)));
    metadata.insert("platform".into(), metadata_string(oracle_platform()));
    metadata.insert("source".into(), metadata_string("desktop"));
    metadata
}

fn mcp_delete_metadata(name: &str, scope: WritableScope) -> LogEventMetadata {
    let mut metadata = LogEventMetadata::new();
    metadata.insert("name".into(), metadata_string(name));
    metadata.insert("scope".into(), metadata_string(scope_label(scope)));
    metadata
}

fn mcp_get_metadata(name: &str) -> LogEventMetadata {
    let mut metadata = LogEventMetadata::new();
    metadata.insert("name".into(), metadata_string(name));
    metadata
}

fn transport_label(transport: Transport) -> &'static str {
    match transport {
        Transport::Stdio => "stdio",
        Transport::Sse => "sse",
        Transport::Http => "http",
    }
}

fn oracle_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "darwin"
    }
    #[cfg(target_os = "windows")]
    {
        "win32"
    }
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        std::env::consts::OS
    }
}

/// Help text shown for a bare `lingxi-cli mcp` (clap renders the full help via
/// the derived surface; here we trigger it through clap's own machinery by
/// printing the long-form summary). Kept minimal — the canonical surface comes
/// from `--help`, which clap renders from the derive above.
fn print_family_help() {
    // `Cli` derives `clap::Args` (subcommand payload), not `Parser`, so it has
    // no `CommandFactory::command()`. Build the Command via the `Args` trait's
    // `augment_args` (same pattern as the plugin family) and render its help.
    let mut cmd = <Cli as clap::Args>::augment_args(clap::Command::new("mcp"))
        .bin_name("lingxi-cli mcp")
        .name("lingxi-cli mcp");
    let _ = cmd.print_help();
    println!();
}

// ──────────────────────────────────────────────────────────────────────────
// serve / login / logout / add-from-claude-desktop
// ──────────────────────────────────────────────────────────────────────────

const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
type ProtocolJson = lingxi_core::types::utf16_json::Utf16JsonProjection;

fn parse_protocol_message(
    line: &str,
) -> Result<ProtocolJson, lingxi_core::types::utf16_json::Utf16JsonProjectionError> {
    ProtocolJson::parse(line)
}

fn source_json(value: &serde_json::Value) -> ProtocolJson {
    ProtocolJson::from_serde_value(value).expect("serde JSON value is a valid source projection")
}

fn source_object(fields: Vec<(&str, ProtocolJson)>) -> ProtocolJson {
    ProtocolJson::object(
        fields
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
    .expect("protocol object fields are valid")
}

fn source_array(values: Vec<ProtocolJson>) -> ProtocolJson {
    ProtocolJson::array(values).expect("protocol array values are valid")
}

fn source_null() -> ProtocolJson {
    source_json(&serde_json::Value::Null)
}

fn source_string_at(source: &ProtocolJson, pointer: &str) -> Option<String> {
    String::from_utf16(&source.string_units(pointer)?).ok()
}

fn tool_arguments(params: &ProtocolJson) -> Option<ProtocolJson> {
    let arguments = params
        .subprojection("/arguments")
        .unwrap_or_else(|_| source_object(Vec::new()));
    arguments.object_entries().is_some().then_some(arguments)
}

type ProtocolWriter = Arc<Mutex<BufWriter<tokio::io::Stdout>>>;

/// MCP stdio output adapter. Normal turn text/tool events stay silent; only
/// protocol-authorized progress notifications are written to stdout.
struct McpProtocolOutput {
    writer: ProtocolWriter,
    progress_tokens: Mutex<HashMap<String, lingxi_core::types::utf16_json::Utf16JsonProjection>>,
}

impl McpProtocolOutput {
    fn new(writer: ProtocolWriter) -> Self {
        Self {
            writer,
            progress_tokens: Mutex::new(HashMap::new()),
        }
    }

    async fn register_progress(
        &self,
        tool_use_id: &lingxi_core::types::ToolUseId,
        token: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
    ) {
        if let Some(token) = token {
            self.progress_tokens
                .lock()
                .await
                .insert(tool_use_id.as_str().to_string(), token);
        }
    }

    async fn unregister_progress(&self, tool_use_id: &lingxi_core::types::ToolUseId) {
        self.progress_tokens
            .lock()
            .await
            .remove(tool_use_id.as_str());
    }
}

#[async_trait::async_trait]
impl lingxi_core::host::OutputStream for McpProtocolOutput {
    fn wants_forwarded_subagent_messages(&self) -> bool {
        false
    }

    async fn emit_text(&self, _text: &lingxi_core::types::utf16_json::Utf16JsonProjection) {}

    async fn emit_tool_call(
        &self,
        _id: &lingxi_core::types::ToolUseId,
        _tool: &str,
        _input: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) {
    }

    async fn emit_tool_result(
        &self,
        _id: &lingxi_core::types::ToolUseId,
        _tool: &str,
        _model_text: &lingxi_core::types::utf16_json::Utf16JsonProjection,
        _result: &lingxi_core::types::utf16_json::Utf16JsonProjection,
        _mcp_meta: Option<&lingxi_core::types::utf16_json::Utf16JsonProjection>,
    ) {
    }

    async fn emit_tool_heartbeat(
        &self,
        id: &lingxi_core::types::ToolUseId,
        tool: &str,
        elapsed_ms: u64,
    ) {
        let token = self.progress_tokens.lock().await.get(id.as_str()).cloned();
        if let Some(token) = token {
            let params = source_object(vec![
                ("progressToken", token),
                ("progress", source_json(&serde_json::json!(elapsed_ms))),
                (
                    "message",
                    lingxi_core::types::utf16_json::Utf16JsonProjection::from(format!(
                        "{tool} is still running"
                    )),
                ),
            ]);
            let frame = source_object(vec![
                (
                    "jsonrpc",
                    lingxi_core::types::utf16_json::Utf16JsonProjection::from("2.0"),
                ),
                (
                    "method",
                    lingxi_core::types::utf16_json::Utf16JsonProjection::from(
                        "notifications/progress",
                    ),
                ),
                ("params", params),
            ]);
            let _ = write_protocol_frame(&self.writer, &frame).await;
        }
    }

    async fn emit_end_turn(&self, _stop_reason: &str, _cost: &lingxi_core::host::CostSnapshot) {}
}

struct McpServePermissionSink;

#[async_trait::async_trait]
impl client::adapter::PermissionRequestSink for McpServePermissionSink {
    async fn emit_request(&self, _request: client::protocol::permission::PermissionRequest) {
        eprintln!("MCP serve denied an interactive permission prompt in headless mode.");
    }
}

/// Implement `mcp serve` as a newline-delimited JSON-RPC 2.0 MCP server over
/// stdin/stdout. Runtime diagnostics are intentionally restricted to stderr.
async fn run_serve(a: &ServeArgs) -> i32 {
    let writer = Arc::new(Mutex::new(BufWriter::new(tokio::io::stdout())));
    let output = Arc::new(McpProtocolOutput::new(writer.clone()));
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut cfg = harness_runtime::desktop::DesktopConfig::default();
    cfg.api_base = crate::init::resolve_api_base();
    cfg.cwd = cwd;
    cfg.lingxi_home = crate::run::lingxi_home_dir();
    // This command exports LingXi's own tool surface. Configured outbound MCP
    // servers are not recursively re-exported.
    cfg.mcp_paths.clear();
    cfg.cli_mcp_servers.clear();
    cfg.use_noop_permission_gate = true;
    cfg.deny_unresolved_ask = true;
    cfg.session_persistence = false;

    let permission_sink: Arc<dyn client::adapter::PermissionRequestSink> =
        Arc::new(McpServePermissionSink);
    let runtime = match harness_runtime::desktop::build(
        cfg,
        output.clone() as Arc<dyn lingxi_core::host::OutputStream>,
        permission_sink,
    )
    .await
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("Failed to initialize LingXi MCP server: {error}");
            return RUNTIME_ERROR;
        }
    };
    if a.debug || a.verbose {
        eprintln!("LingXi MCP stdio server initialized.");
    }
    emit_mcp_start_after_runtime_init(Some(&runtime.analytics_bus)).await;

    match serve_stdio(runtime.orchestrator, output, writer).await {
        Ok(()) => SUCCESS,
        Err(error) => {
            eprintln!("LingXi MCP stdio server failed: {error}");
            RUNTIME_ERROR
        }
    }
}

fn mcp_start_payload() -> telemetry::tengu::mcp::StartPayload {
    telemetry::tengu::mcp::StartPayload {
        transport: telemetry::Verified::assert_safe("stdio".to_string()),
    }
}

fn mcp_start_metadata(payload: &telemetry::tengu::mcp::StartPayload) -> LogEventMetadata {
    let mut metadata = LogEventMetadata::default();
    metadata.insert(
        "transport".into(),
        AnalyticsValue::String(payload.transport.as_str().to_string()),
    );
    metadata
}

async fn emit_mcp_start_after_runtime_init(bus: Option<&Arc<telemetry::AnalyticsBus>>) {
    let Some(bus) = bus else {
        return;
    };
    let payload = mcp_start_payload();
    telemetry::emit_mcp_start(&payload);
    bus.log_event(telemetry::tengu::mcp::START, mcp_start_metadata(&payload))
        .await;
}

async fn serve_stdio(
    orchestrator: Arc<orchestrator::ConversationOrchestrator>,
    output: Arc<McpProtocolOutput>,
    writer: ProtocolWriter,
) -> Result<(), String> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let active = Arc::new(Mutex::new(HashMap::<String, CancellationToken>::new()));
    let mut calls = JoinSet::<Result<(), String>>::new();
    let mut failure = None;
    let mut initialize_seen = false;
    let mut client_initialized = false;

    loop {
        tokio::select! {
            joined = calls.join_next(), if !calls.is_empty() => {
                if let Some(result) = joined {
                    if let Err(error) = result.unwrap_or_else(|error| Err(error.to_string())) {
                        failure = Some(error);
                        break;
                    }
                }
            }
            line = lines.next_line() => {
                let line = line.map_err(|e| format!("read stdin: {e}"))?;
                let Some(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                let message = match parse_protocol_message(&line) {
                    Ok(value) => value,
                    Err(error) => {
                        let response = jsonrpc_error(
                            source_null(),
                            -32700,
                            "Parse error",
                            Some(serde_json::json!({ "detail": error.to_string() })),
                        );
                        write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                        continue;
                    }
                };
                if message.object_entries().is_none() {
                    let response = jsonrpc_error(source_null(), -32600, "Invalid Request", None);
                    write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                    continue;
                }
                let request_id = message.subprojection("/id").ok();
                let method = source_string_at(&message, "/method");
                if source_string_at(&message, "/jsonrpc").as_deref() != Some("2.0")
                    || method.is_none()
                {
                    if request_id.is_some() {
                        let response = jsonrpc_error(
                            request_id.unwrap_or_else(source_null),
                            -32600,
                            "Invalid Request",
                            None,
                        );
                        write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                    }
                    continue;
                }
                let method = method.unwrap_or_default();
                let params = message
                    .subprojection("/params")
                    .unwrap_or_else(|_| source_object(Vec::new()));

                match method.as_str() {
                    "notifications/initialized" => {
                        if initialize_seen {
                            client_initialized = true;
                        }
                    }
                    "notifications/cancelled" => {
                        if let Ok(id) = params.subprojection("/requestId") {
                            if let Some(cancel) = active.lock().await.get(&request_id_key(&id)).cloned() {
                                cancel.cancel();
                            }
                        }
                    }
                    _ if request_id.is_none() => {}
                    "initialize" => {
                        let id = request_id.unwrap_or_else(source_null);
                        let requested = source_string_at(&params, "/protocolVersion");
                        let response = if initialize_seen {
                            jsonrpc_error(id, -32600, "Server is already initialized", None)
                        } else if requested.as_deref().is_none_or(str::is_empty) {
                            jsonrpc_error(
                                id,
                                -32602,
                                "Missing protocol version",
                                Some(serde_json::json!({
                                    "supported": [MCP_PROTOCOL_VERSION],
                                    "requested": requested,
                                })),
                            )
                        } else {
                            initialize_seen = true;
                            initialize_response(id)
                        };
                        write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                    }
                    "ping" => {
                        let response = jsonrpc_result(
                            request_id.unwrap_or_else(source_null),
                            source_object(Vec::new()),
                        );
                        write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                    }
                    _ if !client_initialized => {
                        let response = jsonrpc_error(
                            request_id.unwrap_or_else(source_null),
                            -32002,
                            "Server is not initialized",
                            None,
                        );
                        write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                    }
                    "tools/list" => {
                        let id = request_id.unwrap_or_else(source_null);
                        match orchestrator.mcp_tool_definitions().await {
                            Ok(tools) => {
                                let response = tools_list_response(id, tools)?;
                                write_protocol_bytes(&writer, response.into_bytes())
                                    .await
                                    .map_err(|e| e.to_string())?;
                            }
                            Err(error) => {
                                let response = jsonrpc_error_with_source_data(
                                    id,
                                    -32603,
                                    "Failed to list tools",
                                    Some(error.diagnostic_projection()),
                                );
                                write_protocol_frame(&writer, &response)
                                    .await
                                    .map_err(|e| e.to_string())?;
                            }
                        }
                    }
                    "tools/call" => {
                        let id = request_id.unwrap_or_else(source_null);
                        let key = request_id_key(&id);
                        let cancel = CancellationToken::new();
                        let duplicate = {
                            let mut active = active.lock().await;
                            match active.entry(key.clone()) {
                                Entry::Occupied(_) => true,
                                Entry::Vacant(entry) => {
                                    entry.insert(cancel.clone());
                                    false
                                }
                            }
                        };
                        if duplicate {
                            let response = jsonrpc_error(id, -32600, "Duplicate request id", None);
                            write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                            continue;
                        }
                        let progress_token = params
                            .subprojection("/_meta/progressToken")
                            .ok();
                        let orchestrator = orchestrator.clone();
                        let output = output.clone();
                        let writer = writer.clone();
                        let active = active.clone();
                        calls.spawn(async move {
                            use futures::FutureExt;
                            let tool_use_id = lingxi_core::types::ToolUseId::new();
                            let result = std::panic::AssertUnwindSafe(call_tool_response(
                                orchestrator, output.clone(), id.clone(), params,
                                progress_token, cancel, tool_use_id.clone(),
                            )).catch_unwind().await;
                            output.unregister_progress(&tool_use_id).await;
                            let response = result.unwrap_or_else(|_| {
                                jsonrpc_error(id, -32603, "Internal tool error", None)
                            });
                            let sent = write_protocol_frame(&writer, &response).await;
                            active.lock().await.remove(&key);
                            sent.map_err(|error| error.to_string())
                        });
                    }
                    _ => {
                        let response = jsonrpc_error(
                            request_id.unwrap_or_else(source_null),
                            -32601,
                            "Method not found",
                            Some(serde_json::json!({ "method": method })),
                        );
                        write_protocol_frame(&writer, &response).await.map_err(|e| e.to_string())?;
                    }
                }
            }
        }
    }

    for cancel in active.lock().await.values() {
        cancel.cancel();
    }
    if tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while let Some(result) = calls.join_next().await {
            if let Err(error) = result.unwrap_or_else(|error| Err(error.to_string())) {
                failure.get_or_insert(error);
            }
        }
    })
    .await
    .is_err()
    {
        calls.shutdown().await;
    }
    failure.map_or(Ok(()), Err)
}

async fn call_tool_response(
    orchestrator: Arc<orchestrator::ConversationOrchestrator>,
    output: Arc<McpProtocolOutput>,
    request_id: ProtocolJson,
    params: ProtocolJson,
    progress_token: Option<ProtocolJson>,
    cancel: CancellationToken,
    tool_use_id: lingxi_core::types::ToolUseId,
) -> ProtocolJson {
    let Some(name) = source_string_at(&params, "/name") else {
        return jsonrpc_error(request_id, -32602, "Missing tool name", None);
    };
    let Some(arguments) = tool_arguments(&params) else {
        return jsonrpc_error(request_id, -32602, "Tool arguments must be an object", None);
    };

    output.register_progress(&tool_use_id, progress_token).await;
    let result = orchestrator
        .call_tool_from_host_request(tool_use_id.clone(), name.clone(), arguments, cancel)
        .await;

    match result {
        Ok(None) => jsonrpc_error(request_id, -32602, &format!("Unknown tool: {name}"), None),
        Ok(Some(lingxi_core::types::ContentBlock::ToolResult {
            content,
            is_error,
            content_blocks,
            ..
        })) => tool_result_response(request_id, content, content_blocks, is_error),
        Ok(Some(_)) => text_tool_result_response(
            request_id,
            "Tool returned an unsupported result".into(),
            Some(true),
        ),
        Err(error) => text_tool_result_response(
            request_id,
            format!("Tool execution failed: {error}").into(),
            Some(true),
        ),
    }
}

fn tool_result_response(
    id: ProtocolJson,
    content: ProtocolJson,
    content_blocks: Option<ProtocolJson>,
    is_error: Option<bool>,
) -> ProtocolJson {
    let content = content_blocks.unwrap_or_else(|| {
        source_array(vec![source_object(vec![
            ("type", ProtocolJson::from("text")),
            ("text", content),
        ])])
    });
    jsonrpc_result(
        id,
        source_object(vec![
            ("content", content),
            ("isError", source_json(&serde_json::json!(is_error))),
        ]),
    )
}

fn text_tool_result_response(
    id: ProtocolJson,
    content: ProtocolJson,
    is_error: Option<bool>,
) -> ProtocolJson {
    tool_result_response(id, content, None, is_error)
}

fn initialize_response(id: ProtocolJson) -> ProtocolJson {
    jsonrpc_result(
        id,
        source_json(&serde_json::json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": {
                "name": "LingXi",
                "version": env!("CARGO_PKG_VERSION"),
            },
        })),
    )
}

fn jsonrpc_result(id: ProtocolJson, result: ProtocolJson) -> ProtocolJson {
    source_object(vec![
        ("jsonrpc", ProtocolJson::from("2.0")),
        ("id", id),
        ("result", result),
    ])
}

fn jsonrpc_error(
    id: ProtocolJson,
    code: i64,
    message: &str,
    data: Option<serde_json::Value>,
) -> ProtocolJson {
    jsonrpc_error_with_source_data(id, code, message, data.as_ref().map(source_json))
}

fn jsonrpc_error_with_source_data(
    id: ProtocolJson,
    code: i64,
    message: &str,
    data: Option<ProtocolJson>,
) -> ProtocolJson {
    let mut error = source_object(vec![
        ("code", source_json(&serde_json::json!(code))),
        ("message", ProtocolJson::from(message)),
    ]);
    if let Some(data) = data {
        error
            .set_field("data", data)
            .expect("error data field is valid");
    }
    source_object(vec![
        ("jsonrpc", ProtocolJson::from("2.0")),
        ("id", id),
        ("error", error),
    ])
}

fn request_id_key(id: &ProtocolJson) -> String {
    id.to_json_string().unwrap_or_else(|_| "null".into())
}

async fn write_protocol_frame(
    writer: &ProtocolWriter,
    frame: &ProtocolJson,
) -> std::io::Result<()> {
    let bytes = frame
        .to_json_string()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_protocol_bytes(writer, bytes.into_bytes()).await
}

fn tools_list_response(id: ProtocolJson, tools: Vec<ProtocolJson>) -> Result<String, String> {
    let tools = ProtocolJson::array(tools).map_err(|error| error.to_string())?;
    let mut result = source_object(Vec::new());
    result
        .set_field("tools", tools)
        .map_err(|error| error.to_string())?;
    jsonrpc_result(id, result)
        .to_json_string()
        .map_err(|error| error.to_string())
}

async fn write_protocol_bytes(writer: &ProtocolWriter, mut bytes: Vec<u8>) -> std::io::Result<()> {
    bytes.push(b'\n');
    let mut stdout = writer.lock().await;
    stdout.write_all(&bytes).await?;
    stdout.flush().await
}

fn browser_url(url: &str) -> Option<reqwest::Url> {
    let parsed = reqwest::Url::parse(url).ok()?;
    (matches!(parsed.scheme(), "https" | "http")
        && parsed.host_str().is_some()
        && parsed.username().is_empty()
        && parsed.password().is_none())
    .then_some(parsed)
}

pub(super) fn open_native_browser(url: &str) -> bool {
    let Some(url) = browser_url(url) else {
        return false;
    };
    #[cfg(target_os = "macos")]
    let command: Option<(&str, &[&str])> = Some(("open", &[]));
    #[cfg(target_os = "linux")]
    let command: Option<(&str, &[&str])> = Some(("xdg-open", &[]));
    #[cfg(target_os = "windows")]
    let command: Option<(&str, &[&str])> = Some(("rundll32.exe", &["url.dll,FileProtocolHandler"]));
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let command: Option<(&str, &[&str])> = None;
    if let Some((program, prefix)) = command {
        return std::process::Command::new(program)
            .args(prefix)
            .arg(url.as_str())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .is_ok();
    }
    false
}

/// Implement `mcp login <name>`.
async fn run_login(
    a: &LoginArgs,
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
    argv: &crate::argv::Argv,
) -> i32 {
    emit_mcp_cli_event(
        analytics_bus,
        telemetry::tengu::mcp::LOGIN,
        LogEventMetadata::new(),
    )
    .await;
    let Some(cfg) = find_loaded_server(&a.name, argv).await else {
        eprintln!(
            "No MCP server named \"{}\". Run `lingxi-cli mcp add` to add one.",
            a.name
        );
        return RUNTIME_ERROR;
    };

    if !oauth_contact_allowed(&cfg) {
        eprintln!(
            "Cannot authenticate a disabled or unapproved MCP server. Check `lingxi-cli mcp get`."
        );
        return RUNTIME_ERROR;
    }

    let (server_url, oauth_cfg) = match extract_oauth_spec(&cfg) {
        Some(v) => v,
        None => {
            eprintln!(
                "MCP server \"{}\" does not have OAuth configuration.",
                a.name
            );
            return RUNTIME_ERROR;
        }
    };

    let storage = match mcp_token_storage().await {
        Ok(storage) => storage,
        Err(_) => {
            eprintln!("Failed to initialize MCP credential storage.");
            return RUNTIME_ERROR;
        }
    };
    let clock: Arc<dyn lingxi_core::host::Clock> = Arc::new(PosixClock::new());
    let http: Arc<dyn lingxi_core::host::HttpTransport> = Arc::new(PosixHttp::new());

    let server_key = oauth::server_key(&cfg.name, &cfg.spec);
    let telemetry = oauth::McpOAuthTelemetryContext::for_server(&cfg.name, &cfg.spec);
    let was_authenticated = oauth::load_tokens(&storage, &server_key)
        .await
        .ok()
        .flatten()
        .is_some();
    oauth::emit_auth_config_authenticate(&telemetry, was_authenticated);
    let no_browser = a.no_browser;
    let telemetry_for_url = telemetry.clone();
    let on_auth_url: oauth::OnAuthorizationUrl = Arc::new(move |url: &str| {
        if no_browser {
            println!("Open this URL in your browser to authenticate:");
            println!("{url}");
            println!("Paste the callback URL or authorization code, then press Enter:");
            oauth::emit_oauth_browser_open(&telemetry_for_url, false, false, std::env::consts::OS);
        } else {
            println!("Opening this URL for authentication:");
            println!("{url}");
            let success = open_native_browser(url);
            oauth::emit_oauth_browser_open(
                &telemetry_for_url,
                success,
                false,
                std::env::consts::OS,
            );
        }
    });
    let tokens = if no_browser {
        let mut input = BufReader::new(tokio::io::stdin());
        oauth::perform_oauth_flow_with_manual_input(
            &http,
            &clock,
            oauth_cfg,
            &cfg.name,
            server_url,
            &on_auth_url,
            Some(&telemetry),
            None,
            &mut input,
        )
        .await
    } else {
        oauth::perform_oauth_flow(
            &http,
            &clock,
            oauth_cfg,
            &cfg.name,
            server_url,
            &on_auth_url,
            Some(&telemetry),
            None,
        )
        .await
    };
    let tokens = match tokens {
        Ok(tokens) => tokens,
        Err(err) => {
            eprintln!(
                "MCP login failed for \"{}\": {}",
                a.name,
                redact_diagnostic_urls(&err.to_string())
            );
            return RUNTIME_ERROR;
        }
    };

    match oauth::save_tokens_with_telemetry(
        &storage,
        &clock,
        &server_key,
        &tokens,
        Some(&telemetry),
    )
    .await
    {
        Ok(()) => {
            println!("Successfully authenticated MCP server \"{}\".", a.name);
            SUCCESS
        }
        Err(e) => {
            eprintln!("Failed to persist MCP tokens for \"{}\": {e}", a.name);
            RUNTIME_ERROR
        }
    }
}

/// Implement `mcp logout <name>`.
async fn run_logout(
    a: &LogoutArgs,
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
    argv: &crate::argv::Argv,
) -> i32 {
    emit_mcp_cli_event(
        analytics_bus,
        telemetry::tengu::mcp::LOGOUT,
        LogEventMetadata::new(),
    )
    .await;
    let storage = match mcp_token_storage().await {
        Ok(storage) => storage,
        Err(_) => {
            eprintln!("Failed to initialize MCP credential storage.");
            return RUNTIME_ERROR;
        }
    };
    let http: Arc<dyn lingxi_core::host::HttpTransport> = Arc::new(PosixHttp::new());
    let logout_cfg = find_loaded_server(&a.name, argv)
        .await
        .filter(oauth_contact_allowed);
    let telemetry = logout_cfg
        .as_ref()
        .map(|cfg| oauth::McpOAuthTelemetryContext::for_server(&cfg.name, &cfg.spec));
    if let Some(telemetry) = telemetry.as_ref() {
        oauth::emit_auth_config_clear(telemetry);
    }

    // Remote revocation is best-effort and only possible while the server
    // configuration still exists. Local deletion is authoritative and runs for
    // every matching credential even when the server is missing/disconnected.
    if let Some(cfg) = logout_cfg {
        if let Some((server_url, oauth_cfg)) = extract_oauth_spec(&cfg) {
            let server_key = oauth::server_key(&cfg.name, &cfg.spec);
            oauth::revoke_server_tokens(&storage, &http, &server_key, server_url, oauth_cfg).await;
        }
    }

    let accounts = match storage.list(oauth::MCP_OAUTH_SERVICE).await {
        Ok(accounts) => accounts,
        Err(e) => {
            eprintln!("Failed to enumerate MCP tokens for \"{}\": {e}", a.name);
            return RUNTIME_ERROR;
        }
    };
    for account in credential_accounts_for_server(accounts, &a.name) {
        if let Err(e) = storage.delete(oauth::MCP_OAUTH_SERVICE, &account).await {
            eprintln!("Failed to clear MCP tokens for \"{}\": {e}", a.name);
            return RUNTIME_ERROR;
        }
    }
    println!("Successfully logged out from MCP server \"{}\".", a.name);
    SUCCESS
}

fn credential_accounts_for_server(accounts: Vec<String>, server_name: &str) -> Vec<String> {
    let prefix = format!("{server_name}|");
    accounts
        .into_iter()
        .filter(|account| account == server_name || account.starts_with(&prefix))
        .collect()
}

/// Implement `mcp add-from-claude-desktop`. Reads Claude Desktop's
/// `claude_desktop_config.json`, imports entries into the selected scope, and
/// validates each entry before publishing accepted servers in a single edit.
async fn run_add_from_claude_desktop(
    a: &AddFromClaudeDesktopArgs,
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
) -> i32 {
    emit_mcp_cli_event(
        analytics_bus,
        telemetry::tengu::mcp::ADD,
        mcp_add_desktop_metadata(WritableScope::from(a.scope)),
    )
    .await;
    let Some(path) = claude_desktop_config_path() else {
        eprintln!("Claude Desktop config is unavailable on this platform.");
        return RUNTIME_ERROR;
    };
    let Ok(raw) = std::fs::read_to_string(&path) else {
        eprintln!(
            "Could not read Claude Desktop config at {}.",
            path.display()
        );
        return RUNTIME_ERROR;
    };

    let Ok(imported) = mcp::json_config::parse_mcp_json_string(
        &raw,
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
    ) else {
        eprintln!("Could not parse Claude Desktop config.");
        return RUNTIME_ERROR;
    };
    if imported.is_empty() {
        eprintln!("No MCP servers found in {}.", path.display());
        return RUNTIME_ERROR;
    }

    let mut existing: HashSet<String> =
        load_all_servers().into_iter().map(|cfg| cfg.name).collect();
    let mut failures = 0usize;
    let mut added = 0usize;
    let mut pending = Vec::new();
    let policy = std::cell::OnceCell::new();
    let Ok(source) = serde_json::from_str::<serde_json::Value>(raw.trim_start_matches('\u{feff}'))
    else {
        eprintln!("Could not preserve Claude Desktop entries.");
        return RUNTIME_ERROR;
    };
    let original = source.get("mcpServers").unwrap_or(&source);
    for cfg in imported {
        if existing.contains(&cfg.name) {
            eprintln!(
                "MCP server {} already exists in another configuration scope; skipping import.",
                cfg.name
            );
            failures += 1;
            continue;
        }
        let Some(entry) = original
            .get(&cfg.name)
            .filter(|entry| entry.is_object())
            .cloned()
        else {
            eprintln!("Skipping unsupported MCP server \"{}\".", cfg.name);
            failures += 1;
            continue;
        };
        if let Err(error) = validate_server_write(&cfg.name, &entry, &policy) {
            eprintln!("Failed to import MCP server {}: {error}", cfg.name);
            failures += 1;
            continue;
        }
        existing.insert(cfg.name.clone());
        pending.push((cfg.name, entry));
    }
    if !pending.is_empty() {
        let scope = WritableScope::from(a.scope);
        let (names, values): (Vec<_>, Vec<_>) = pending.into_iter().unzip();
        let edits = names
            .iter()
            .zip(values)
            .map(|(name, entry)| {
                (
                    name.as_str(),
                    configuration_admin::mcp_bridge::ServerEdit::Add(entry),
                )
            })
            .collect();
        match edit_servers(scope, edits) {
            Ok((path, results)) => {
                for (name, inserted) in names.iter().zip(results) {
                    if inserted {
                        println!("Added MCP server {name} to {} config.", scope_label(scope));
                        print_file_modified(scope, &path);
                        added += 1;
                    } else {
                        eprintln!(
                            "MCP server {name} already exists in {}.",
                            scope_exists_suffix(scope)
                        );
                        failures += 1;
                    }
                }
            }
            Err(error) => {
                for name in names {
                    eprintln!("Failed to import MCP server {name}: {error}");
                    failures += 1;
                }
            }
        }
    }

    if failures == 0 || added > 0 {
        SUCCESS
    } else {
        RUNTIME_ERROR
    }
}

/// Resolve one MCP config entry by name from the merged, precedence-ordered
/// current view used by `mcp list` / `mcp get`.
async fn find_loaded_server(
    name: &str,
    argv: &crate::argv::Argv,
) -> Option<mcp::connection::McpServerConfig> {
    // Resolve scope before name precedence, as in list/get. Session-only
    // plugin directories do not supply persistent OAuth destinations.
    let scope = InspectionScope::resolve(argv).await;
    let (servers, _) = load_inspected_servers(&[], scope).await;
    servers.into_iter().find(|cfg| cfg.name == name)
}

/// Discovery keeps disabled entries for inspection. OAuth must not contact
/// them, even during remote revocation. Logout still clears local credentials.
fn oauth_contact_allowed(cfg: &mcp::McpServerConfig) -> bool {
    let (Some(path), Ok(cwd)) = (global_config_path(), std::env::current_dir()) else {
        return false;
    };
    let policy = mcp::server_gate::McpPolicyContext::load(&path, &cwd);
    may_contact_server(cfg, &policy, || {
        migrations::global_config::check_has_trust_dialog_accepted(&path, &cwd)
    })
}

fn may_contact_server(
    cfg: &mcp::McpServerConfig,
    policy: &mcp::server_gate::McpPolicyContext,
    trusted: impl FnOnce() -> bool,
) -> bool {
    !cfg.disabled
        && policy.decide(cfg) == mcp::server_gate::McpServerDecision::Allow
        && (cfg.scope != ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)
            || trusted())
}

/// Extract `(url, oauth_cfg)` when `cfg` is an OAuth-capable MCP remote transport.
fn extract_oauth_spec(
    cfg: &mcp::connection::McpServerConfig,
) -> Option<(&str, &lingxi_core::host::McpOAuthConfigDto)> {
    match &cfg.spec {
        lingxi_core::host::McpTransportSpec::Sse {
            url,
            oauth: Some(cfg),
            ..
        } => Some((url.as_str(), cfg)),
        lingxi_core::host::McpTransportSpec::Http {
            url,
            oauth: Some(cfg),
            ..
        } => Some((url.as_str(), cfg)),
        _ => None,
    }
}

/// Build a CLI-local secure-storage backend used for MCP OAuth token persistence.
async fn mcp_token_storage() -> Result<Arc<dyn lingxi_core::host::SecureStorage>, String> {
    let home = crate::run::lingxi_home_dir();
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "default".to_string());
    credential_storage(user, home.clone(), home.join(".credentials.json"))
        .await
        .map_err(|e| e.to_string())
}

async fn credential_storage(
    user: String,
    home: PathBuf,
    credentials_path: PathBuf,
) -> Result<Arc<dyn lingxi_core::host::SecureStorage>, lingxi_core::host::SecureStorageError> {
    #[cfg(windows)]
    {
        platform_windows::secure_storage_for_policy(
            user,
            home,
            credentials_path,
            CredentialStoragePolicy::NativePreferred,
        )
        .await
    }
    #[cfg(not(windows))]
    {
        platform_posix::secure_storage_for_policy(
            user,
            home,
            credentials_path,
            CredentialStoragePolicy::NativePreferred,
        )
        .await
    }
}

/// Resolve Claude Desktop config path for supported host families.
fn claude_desktop_config_path() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let home = dirs::home_dir()?;
        return Some(home.join("Library/Application Support/Claude/claude_desktop_config.json"));
    }
    if std::env::var("WSL_DISTRO_NAME").is_ok() {
        return wsl_claude_desktop_config_path();
    }
    None
}

fn wsl_claude_desktop_config_path() -> Option<PathBuf> {
    if let Ok(appdata) = std::env::var("APPDATA") {
        if let Some(appdata) = windows_path_to_wsl(&appdata) {
            return Some(appdata.join("Claude/claude_desktop_config.json"));
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if let Some(profile) = windows_path_to_wsl(&profile) {
            return Some(profile.join("AppData/Roaming/Claude/claude_desktop_config.json"));
        }
    }

    // WSL's Linux username is not required to match the Windows account name.
    // Prefer asking Windows for its roaming profile before using the historical
    // same-name fallback.
    if let Ok(output) = std::process::Command::new("cmd.exe")
        .args(["/D", "/S", "/C", "echo %APPDATA%"])
        .output()
    {
        if output.status.success() {
            let appdata = String::from_utf8_lossy(&output.stdout);
            if let Some(appdata) = windows_path_to_wsl(appdata.trim()) {
                return Some(appdata.join("Claude/claude_desktop_config.json"));
            }
        }
    }

    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()?;
    Some(
        Path::new("/mnt/c/Users")
            .join(user)
            .join("AppData/Roaming/Claude/claude_desktop_config.json"),
    )
}

fn windows_path_to_wsl(raw: &str) -> Option<PathBuf> {
    let raw = raw.trim().trim_matches('"');
    if raw.starts_with("/mnt/") {
        return Some(PathBuf::from(raw));
    }
    let bytes = raw.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || !matches!(bytes[2], b'\\' | b'/')
    {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let suffix = raw[3..].replace('\\', "/");
    Some(Path::new("/mnt").join(drive.to_string()).join(suffix))
}

// ──────────────────────────────────────────────────────────────────────────
// Config-file location helpers (mirror `migrations::global_config`).
// ──────────────────────────────────────────────────────────────────────────

/// Path to `~/.lingxi.json` (the global config). `None` when `$HOME` is unset.
fn global_config_path() -> Option<PathBuf> {
    migrations::global_config::global_config_path()
}

/// Canonical project key for the current working directory (the same key
/// claude-code stores per-project config under).
fn project_key() -> Option<String> {
    let cwd = std::env::current_dir().ok()?;
    Some(migrations::global_config::project_path_for_config(&cwd))
}

/// Path a project `.mcp.json` WRITE targets: always `<cwd>/.mcp.json`.
///
/// Deliberately does NOT walk ancestors, even though discovery does. `mcp add
/// --scope project` and `mcp remove` mutate a file, and editing a `.mcp.json`
/// that lives above the working directory — possibly in `$HOME`, shared by
/// every repo underneath it — is a side effect no one asked for. Reading a
/// config you inherit is ordinary; silently rewriting it is not.
fn project_mcp_json_path() -> Option<PathBuf> {
    let cwd = std::env::current_dir().ok()?;
    Some(cwd.join(".mcp.json"))
}

/// Path project `.mcp.json` DISCOVERY reads: the nearest one at or above cwd.
///
/// See [`nearest_project_mcp_json`] for why this walks. Split from the write
/// path so the asymmetry is explicit at every call site rather than implied.
fn project_mcp_json_read_path() -> Option<PathBuf> {
    let cwd = std::env::current_dir().ok()?;
    Some(nearest_project_mcp_json(&cwd))
}

// ──────────────────────────────────────────────────────────────────────────
// add / add-json
// ──────────────────────────────────────────────────────────────────────────

/// Build the JSON server-entry object for an `add` invocation.
///
/// stdio  → `{ "type": "stdio", "command": <cmd>, "args": [...], "env": {} }`
/// sse/http → `{ "type": <t>, "url": <url>[, "headers": {...}] }`
fn build_add_entry(a: &AddArgs, transport: Transport) -> Result<serde_json::Value, String> {
    if a.client_secret {
        return Err("--client-secret is unsupported for add. No configuration was saved.".into());
    }
    if matches!(transport, Transport::Stdio) && (a.callback_port.is_some() || a.client_id.is_some())
    {
        return Err("OAuth options require an HTTP or SSE server.".into());
    }
    let env_map = parse_kv_pairs(&a.env)?;
    let header_map = parse_header_pairs(&a.header)?;
    match transport {
        Transport::Stdio => {
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), "stdio".into());
            obj.insert("command".into(), a.command_or_url.clone().into());
            obj.insert(
                "args".into(),
                serde_json::Value::Array(
                    a.args
                        .iter()
                        .map(|s| serde_json::Value::String(s.clone()))
                        .collect(),
                ),
            );
            obj.insert(
                "env".into(),
                serde_json::Value::Object(
                    env_map
                        .into_iter()
                        .map(|(k, v)| (k, serde_json::Value::String(v)))
                        .collect(),
                ),
            );
            Ok(serde_json::Value::Object(obj))
        }
        Transport::Sse | Transport::Http => {
            let ty = if matches!(transport, Transport::Sse) {
                "sse"
            } else {
                "http"
            };
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), ty.into());
            obj.insert("url".into(), a.command_or_url.clone().into());
            let mut oauth = serde_json::Map::new();
            if let Some(id) = &a.client_id {
                oauth.insert("clientId".into(), id.clone().into());
            }
            if let Some(port) = &a.callback_port {
                oauth.insert(
                    "callbackPort".into(),
                    port.parse::<u16>()
                        .map_err(|_| "Invalid callback port")?
                        .into(),
                );
            }
            if !oauth.is_empty() {
                obj.insert("oauth".into(), oauth.into());
            }
            if !header_map.is_empty() {
                obj.insert(
                    "headers".into(),
                    serde_json::Value::Object(
                        header_map
                            .into_iter()
                            .map(|(k, v)| (k, serde_json::Value::String(v)))
                            .collect(),
                    ),
                );
            }
            Ok(serde_json::Value::Object(obj))
        }
    }
}

/// Validate `mcp add`'s `--scope` string the way claude does (in the action
/// handler, not the parser): the writable scopes (local/user/project) map to a
/// [`WritableScope`]; the other recognized config scopes (dynamic/enterprise/claudeai/
/// managed/agent) are rejected with `Cannot add MCP server to scope: …`; an
/// unrecognized value with `Invalid scope: …. Must be one of: …`.
fn parse_add_scope(s: &str) -> Result<WritableScope, String> {
    const RECOGNIZED: [&str; 8] = [
        "local",
        "user",
        "project",
        "dynamic",
        "enterprise",
        "claudeai",
        "managed",
        "agent",
    ];
    match s {
        "local" => Ok(WritableScope::Local),
        "user" => Ok(WritableScope::User),
        "project" => Ok(WritableScope::Project),
        other if RECOGNIZED.contains(&other) => {
            Err(format!("Cannot add MCP server to scope: {other}"))
        }
        other => Err(format!(
            "Invalid scope: {other}. Must be one of: local, user, project, dynamic, enterprise, claudeai, managed, agent"
        )),
    }
}

fn is_recognized_add_scope(s: &str) -> bool {
    matches!(
        s,
        "local" | "user" | "project" | "dynamic" | "enterprise" | "claudeai" | "managed" | "agent"
    )
}

/// Validate `mcp add`'s `--transport` string the way claude does: stdio/sse/http
/// map directly, `streamable-http` is an alias for `http`, and anything else is
/// rejected with claude's exact `Invalid transport type: …` message.
fn parse_add_transport(t: &str) -> Result<Transport, String> {
    match t {
        "stdio" => Ok(Transport::Stdio),
        "sse" => Ok(Transport::Sse),
        "http" | "streamable-http" => Ok(Transport::Http),
        other => Err(format!(
            "Invalid transport type: {other}. Must be one of: stdio, sse, http (or streamable-http)"
        )),
    }
}

/// claude's `mcp add` success output for an sse/http server WITH `-H` headers:
/// a pretty-printed JSON object in `-H` INSERTION order (NOT sorted), printed
/// between the `Added …` line and the `File modified:` line. `None` when there
/// are no headers (then no block is printed). Built from the ordered pairs so
/// the key order matches claude even though the stored JSON map may sort.
fn headers_display_block(headers: &[String]) -> Option<String> {
    let pairs: lingxi_core::host::McpHeaders =
        parse_header_pairs(headers).ok()?.into_iter().collect();
    if pairs.is_empty() {
        return None;
    }
    let mut s = String::from("Headers: {\n");
    for (i, (k, v)) in pairs.iter().enumerate() {
        let comma = if i + 1 < pairs.len() { "," } else { "" };
        s.push_str(&format!(
            "  {}: {}{comma}\n",
            serde_json::Value::String(k.clone()),
            serde_json::Value::String(redacted(k, v)),
        ));
    }
    s.push('}');
    Some(s)
}

/// Implement `mcp add`.
async fn run_add(a: &AddArgs, analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>) -> i32 {
    // claude validates the `--scope` and `--transport` strings in the action
    // handler (with its own messages), not via the arg parser. Order matters for
    // combined-invalid input: claude reports the SCOPE error first, THEN
    // transport, THEN the env/header config build (verified against 2.1.191).
    let scope = match parse_add_scope(&a.scope) {
        Ok(s) => Some(s),
        Err(msg) if !is_recognized_add_scope(&a.scope) => {
            eprintln!("{msg}");
            return RUNTIME_ERROR;
        }
        Err(_) => None,
    };
    let transport = match parse_add_transport(a.transport.as_deref().unwrap_or("stdio")) {
        Ok(t) => t,
        Err(msg) => {
            eprintln!("{msg}");
            return RUNTIME_ERROR;
        }
    };

    // The oracle emits `tengu_mcp_add` after scope/transport parsing but before
    // URL, callback-port, env/header, name, or config validation. Preserve
    // that timing so malformed input still records the command shape.
    emit_mcp_cli_event(
        analytics_bus,
        telemetry::tengu::mcp::ADD,
        mcp_add_command_metadata(a, transport),
    )
    .await;

    // `lIe` accepts the full config-scope vocabulary and only the later write
    // handler rejects non-writable scopes. Keep that distinction so a
    // recognized `dynamic`/`enterprise` scope still records the command-entry
    // event before returning the custom scope error.
    let Some(scope) = scope else {
        eprintln!("Cannot add MCP server to scope: {}", a.scope);
        return RUNTIME_ERROR;
    };

    // Remote input validation follows the oracle's event: URL and callback
    // errors are intentionally reported only after `tengu_mcp_add` is queued.
    if matches!(transport, Transport::Sse | Transport::Http) {
        if a.command_or_url.is_empty() {
            let kind = if matches!(transport, Transport::Sse) {
                "SSE"
            } else {
                "HTTP"
            };
            eprintln!("Error: URL is required for {kind} transport.");
            return RUNTIME_ERROR;
        }
        if let Some(port) = a.callback_port.as_deref() {
            let valid = port.parse::<u16>().is_ok_and(|port| port > 0);
            if !valid {
                eprintln!("Error: --callback-port must be an integer in [1, 65535]");
                return RUNTIME_ERROR;
            }
        }
    }

    let entry = match build_add_entry(a, transport) {
        Ok(e) => e,
        Err(msg) => {
            eprintln!("{msg}");
            return RUNTIME_ERROR;
        }
    };

    match write_server(&a.name, &entry, scope) {
        Ok(WriteOutcome::Added(path)) => {
            // Byte-faithful success string per transport (see live-binary probe).
            match transport {
                Transport::Stdio => {
                    // claude's template is `${p} ${i.join(" ")}` — the space after
                    // the command is ALWAYS emitted, so with no args there is a
                    // DOUBLE space before ` to` (`…with command: mycmd  to … config`).
                    let cmd = format!(
                        "{} {}",
                        display_command(&a.command_or_url),
                        visible_stdio_args(a.args.iter().map(String::as_str))
                    );
                    println!(
                        "Added stdio MCP server {} with command: {} to {} config",
                        a.name,
                        cmd,
                        scope_label(scope)
                    );
                }
                Transport::Sse | Transport::Http => {
                    let kind = if matches!(transport, Transport::Sse) {
                        "SSE"
                    } else {
                        "HTTP"
                    };
                    // claude displays the URL through `kme()`: clear userinfo/query/
                    // fragment then strip a trailing slash. This redacts any
                    // `user:secret@` credentials and normalizes the byte output;
                    // the STORED value (in the config) stays raw, which is correct.
                    println!(
                        "Added {} MCP server {} with URL: {} to {} config",
                        kind,
                        a.name,
                        redact_url_for_display(&a.command_or_url),
                        scope_label(scope)
                    );
                    // When `-H` headers were supplied, claude echoes the stored
                    // header map as a `Headers: {…}` block before `File modified:`.
                    if let Some(block) = headers_display_block(&a.header) {
                        println!("{block}");
                    }
                }
            }
            print_file_modified(scope, &path);
            SUCCESS
        }
        Ok(WriteOutcome::AlreadyExists) => {
            // claude routes the duplicate as an error: stderr + exit 1.
            eprintln!(
                "MCP server {} already exists in {}",
                a.name,
                scope_exists_suffix(scope)
            );
            RUNTIME_ERROR
        }
        Err(msg) => {
            eprintln!("{msg}");
            RUNTIME_ERROR
        }
    }
}

/// Implement `mcp add-json`.
async fn run_add_json(
    a: &AddJsonArgs,
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
) -> i32 {
    if a.client_secret {
        eprintln!("--client-secret is unsupported for add-json. No configuration was saved.");
        return RUNTIME_ERROR;
    }
    let scope = match parse_add_scope(&a.scope) {
        Ok(scope) => scope,
        Err(msg) => {
            eprintln!("{msg}");
            return RUNTIME_ERROR;
        }
    };
    let entry = match add_json::read(&a.json, &a.name, scope_label(scope)).await {
        Ok(entry) => entry,
        Err(msg) => {
            eprintln!("{msg}");
            return RUNTIME_ERROR;
        }
    };
    let ty = entry
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("stdio");

    match write_server(&a.name, &entry, scope) {
        Ok(WriteOutcome::Added(_path)) => {
            // JSON import emits only after validation and persistence succeed;
            // malformed/duplicate input follows the CLI failure path without
            // a `tengu_mcp_add` event.
            emit_mcp_cli_event(
                analytics_bus,
                telemetry::tengu::mcp::ADD,
                mcp_add_json_metadata(scope, ty),
            )
            .await;
            println!(
                "Added {} MCP server {} to {} config",
                ty,
                a.name,
                scope_label(scope)
            );
            SUCCESS
        }
        Ok(WriteOutcome::AlreadyExists) => {
            eprintln!(
                "MCP server {} already exists in {}",
                a.name,
                scope_exists_suffix(scope)
            );
            RUNTIME_ERROR
        }
        Err(msg) => {
            eprintln!("{msg}");
            RUNTIME_ERROR
        }
    }
}

/// Outcome of a config write.
enum WriteOutcome {
    /// Server written; carries the file path that was modified.
    Added(PathBuf),
    /// A server with that name already existed in the scope (no write).
    AlreadyExists,
}

use mcp::normalization::is_reserved_mcp_server_name;

/// Write a server entry into the chosen scope's config file, returning whether
/// it was newly added or already present.
/// Validate an MCP server name the way TS `addMcpServer` does before any write,
/// in the same order: first reject any char outside `[a-zA-Z0-9_-]`
/// (TS `/[^a-zA-Z0-9_-]/`), then reject a reserved name (TS `TEt`, see
/// [`is_reserved_mcp_server_name`]) — both with the byte-faithful message.
fn validate_mcp_server_name(name: &str) -> Result<(), String> {
    if name
        .chars()
        .any(|c| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
    {
        return Err(format!(
            "Invalid name {name}. Names can only contain letters, numbers, hyphens, and underscores."
        ));
    }
    if is_reserved_mcp_server_name(name) {
        return Err(format!(
            "Cannot add MCP server \"{name}\": this name is reserved."
        ));
    }
    Ok(())
}

fn validate_server_write(
    name: &str,
    entry: &serde_json::Value,
    policy: &std::cell::OnceCell<Option<mcp::enterprise_policy::McpPolicy>>,
) -> Result<(), String> {
    // TS `addMcpServer` (`TPe`) runs these gates BEFORE any scope write, in this
    // order; both `mcp add` and `mcp add-json` route through here.
    // 1. name char + reserved-name validation.
    validate_mcp_server_name(name)?;
    // 2. `D1()` — when a managed MCP configuration is active it has exclusive
    //    control and every add is refused (this fires before the allow/deny
    //    matchers, so those never run while it holds).
    let policy = policy
        .get_or_init(|| {
            if mcp::enterprise_policy::enterprise_mcp_active() {
                return None;
            }
            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
            Some(mcp::enterprise_policy::read_effective_mcp_policy(
                &crate::run::lingxi_home_dir(),
                &cwd,
                mcp::enterprise_policy::flag_settings_policy(),
            ))
        })
        .as_ref()
        .ok_or_else(|| mcp::enterprise_policy::ENTERPRISE_EXCLUSIVE_CONTROL_MESSAGE.to_string())?;
    if mcp::enterprise_policy::is_denied(name, entry, policy) {
        return Err(mcp::enterprise_policy::denied_message(name));
    }
    if !mcp::enterprise_policy::is_allowed(name, entry, policy) {
        return Err(mcp::enterprise_policy::not_allowed_message(name));
    }
    Ok(())
}

fn write_server(
    name: &str,
    entry: &serde_json::Value,
    scope: WritableScope,
) -> Result<WriteOutcome, String> {
    validate_server_write(name, entry, &std::cell::OnceCell::new())?;
    use configuration_admin::mcp_bridge::ServerEdit;
    Ok(
        match edit_server(name, scope, ServerEdit::Add(entry.clone()))? {
            Some(path) => WriteOutcome::Added(path),
            None => WriteOutcome::AlreadyExists,
        },
    )
}

fn edit_server(
    name: &str,
    scope: WritableScope,
    edit: configuration_admin::mcp_bridge::ServerEdit,
) -> Result<Option<PathBuf>, String> {
    let (path, results) = edit_servers(scope, vec![(name, edit)])?;
    Ok(results[0].then_some(path))
}

fn edit_servers(
    scope: WritableScope,
    edits: Vec<(&str, configuration_admin::mcp_bridge::ServerEdit)>,
) -> Result<(PathBuf, Vec<bool>), String> {
    use client::protocol::commands::WritableScopeDto;
    use configuration_admin::mcp_bridge::{self, McpPaths};
    let scope = match scope {
        WritableScope::Local => WritableScopeDto::Local,
        WritableScope::User => WritableScopeDto::User,
        WritableScope::Project => WritableScopeDto::Project,
    };
    let project_dir =
        std::env::current_dir().map_err(|e| format!("Could not resolve project directory: {e}"))?;
    let global_config_path = if matches!(scope, WritableScopeDto::Project) {
        PathBuf::new()
    } else {
        global_config_path().ok_or_else(|| "Could not resolve home directory".to_string())?
    };
    let paths = McpPaths {
        project_dir,
        global_config_path,
    };
    let path = if matches!(scope, WritableScopeDto::Project) {
        paths.project_dir.join(".mcp.json")
    } else {
        paths.global_config_path.clone()
    };
    Ok((path, mcp_bridge::edit_servers(&paths, scope, edits, None)?))
}

// ──────────────────────────────────────────────────────────────────────────
// remove
// ──────────────────────────────────────────────────────────────────────────

/// Implement `mcp remove`. With `--scope`, removes from that scope; without it,
/// removes from whichever scope holds the server (local → project → user).
async fn run_remove(a: &RemoveArgs, analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>) -> i32 {
    // With an explicit `--scope`, operate on exactly that scope.
    if let Some(scope) = a.scope.map(WritableScope::from) {
        emit_mcp_cli_event(
            analytics_bus,
            telemetry::tengu::mcp::DELETE,
            mcp_delete_metadata(&a.name, scope),
        )
        .await;
        return match remove_server(&a.name, scope) {
            Ok(Some(path)) => {
                println!(
                    "Removed MCP server {} from {} config",
                    a.name,
                    scope_label(scope)
                );
                print_file_modified(scope, &path);
                SUCCESS
            }
            Ok(None) => {
                eprintln!(
                    "No MCP server named \"{}\" {}",
                    a.name,
                    scope_not_found_suffix(scope)
                );
                RUNTIME_ERROR
            }
            Err(msg) => {
                eprintln!("{msg}");
                RUNTIME_ERROR
            }
        };
    }

    // Without `--scope`, count how many scopes hold the server. claude refuses
    // to auto-resolve when it lives in more than one scope (otherwise the user
    // gets a misleading exit 0 with the other copies left behind).
    let present = scopes_containing(&a.name);
    match present.as_slice() {
        // Not found in any scope → not-found message + exit 1.
        [] => {
            eprintln!("{}", not_found_message(&a.name));
            RUNTIME_ERROR
        }
        // Exactly one scope → remove it (name QUOTED in the auto-detect path).
        [scope] => {
            let scope = *scope;
            emit_mcp_cli_event(
                analytics_bus,
                telemetry::tengu::mcp::DELETE,
                mcp_delete_metadata(&a.name, scope),
            )
            .await;
            match remove_server(&a.name, scope) {
                Ok(Some(path)) => {
                    println!(
                        "Removed MCP server \"{}\" from {} config",
                        a.name,
                        scope_label(scope)
                    );
                    print_file_modified(scope, &path);
                    SUCCESS
                }
                // Race: vanished between count and remove → not-found, still exit 1.
                Ok(None) => {
                    eprintln!("{}", not_found_message(&a.name));
                    RUNTIME_ERROR
                }
                Err(msg) => {
                    eprintln!("{msg}");
                    RUNTIME_ERROR
                }
            }
        }
        // Multiple scopes → refuse and ask the user to disambiguate (no removal).
        scopes => {
            eprintln!("MCP server \"{}\" exists in multiple scopes:", a.name);
            for &scope in scopes {
                eprintln!(
                    "  - {} ({})",
                    scope_remove_label(scope),
                    scope_config_path_desc(scope)
                );
            }
            eprintln!();
            eprintln!("To remove from a specific scope, use:");
            for &scope in scopes {
                // claude prints the command hint with the name UNQUOTED (the
                // surrounding message text quotes it, but the copy-paste command
                // does not — verified against the live 2.1.191 binary).
                eprintln!(
                    "  lingxi-cli mcp remove {} -s {}",
                    a.name,
                    scope_label(scope)
                );
            }
            RUNTIME_ERROR
        }
    }
}

/// Human scope label for the multi-scope disambiguation list (matches claude's
/// `getScopeLabel`).
fn scope_remove_label(scope: WritableScope) -> &'static str {
    match scope {
        WritableScope::Local => "Local config (private to you in this project)",
        WritableScope::User => "User config (available in all your projects)",
        WritableScope::Project => "Project config (shared via .mcp.json)",
    }
}

/// Config-file path description for the multi-scope disambiguation list
/// (matches claude's `describeMcpConfigFilePath`).
fn scope_config_path_desc(scope: WritableScope) -> String {
    let cwd = std::env::current_dir()
        .map(|c| c.display().to_string())
        .unwrap_or_default();
    let global = global_config_path()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    match scope {
        WritableScope::User => global,
        WritableScope::Project => format!("{cwd}/.mcp.json"),
        WritableScope::Local => format!("{global} [project: {cwd}]"),
    }
}

/// Remove a server from one scope; `Ok(Some(path))` when it existed and was
/// removed, `Ok(None)` when absent in that scope.
fn remove_server(name: &str, scope: WritableScope) -> Result<Option<PathBuf>, String> {
    edit_server(
        name,
        scope,
        configuration_admin::mcp_bridge::ServerEdit::Remove,
    )
}

// ──────────────────────────────────────────────────────────────────────────
// list / get
// ──────────────────────────────────────────────────────────────────────────

/// These are preflight statuses. None of these rows may open a connection.
const PENDING_APPROVAL: &str = "⏸ Pending approval (run `lingxi-cli` here and approve when asked)";
const NOT_CHECKED: &str = "- Not checked (folder not trusted; run `lingxi-cli` here)";
const DISABLED: &str = "⊘ Disabled for this project (re-enable via /mcp)";

/// How long a single server gets to complete its initialize handshake.
///
/// A wedged server must not hang the listing: it reports as a timeout and the
/// remaining servers are still checked.
const HEALTH_CHECK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

const CONNECTED: &str = "\u{2714} Connected";
const FAILED_TO_CONNECT: &str = "\u{2718} Failed to connect";

/// Byte-exact claude-code status for an explicitly-rejected `.mcp.json` server
/// (binary `fJy = "${qe.cross} Rejected (see disabledMcpjsonServers in
/// settings)"`, `qe.cross` = U+2718). Shown by `mcp get`; `mcp list` OMITS
/// rejected servers entirely (its `J9` call passes no
/// `includeRejectedProjectServers`, so they never enter the server map).
/// Rejected servers are never health-checked or spawned.
const REJECTED: &str = "\u{2718} Rejected (see disabledMcpjsonServers in settings)";

/// Byte-exact claude-code status for a server with nothing to dial (`yEp`'s
/// `Qee(r)` branch — connect skipped with `errorCode:"UNCONFIGURED"`). Reserved
/// for `zar` ([`mcp::McpServerConfig::is_unconfigured`]): a blank `url` and NO
/// `configError`. A `configError` is `INVALID_CONFIG`, which `Qee` rejects.
///
/// Carries its OWN leading dash — the row must not add a second one.
const NOT_CONFIGURED: &str = "- Not configured";

/// The status a server reports from its CONFIG alone — claude `Nxe`'s two
/// pre-dial gates, in order, as `yEp` renders them. `None` means the server has
/// to be dialed to know.
///
/// * `zar` (blank `url`, no `configError`) → `errorCode:"UNCONFIGURED"`, `Qee`
///   true → [`NOT_CONFIGURED`] with no issue text.
/// * a `configError` (a `url` that expanded to empty, tagged
///   `configErrorReason:"url_invalid"`) → `errorCode:"INVALID_CONFIG"`, so
///   `Qee` is FALSE and `yEp` takes the failed branch: `✘ Failed to connect`
///   plus `RSp(r)` as the issue. `INVALID_CONFIG ∈ CSp` (@238771612), so `RSp`
///   returns `e.error` — the configError text verbatim.
///
/// The issue rides the row after an em dash in `mcp list` (`fEp` @238843029)
/// and on its own `  Issue:` line in `mcp get` (`hJy` @238844777).
fn unconnectable_status(
    cfg: &mcp::connection::McpServerConfig,
) -> Option<(&'static str, Option<&str>)> {
    if cfg.is_unconfigured() {
        return Some((NOT_CONFIGURED, None));
    }
    cfg.config_error
        .as_deref()
        .map(|err| (FAILED_TO_CONNECT, Some(err)))
}

/// Probe one connectable server with the same timeout and cleanup semantics
/// used by both `mcp list` and `mcp get`.
async fn probe_server_health(
    registry: &mcp::McpRegistry,
    cfg: &mcp::connection::McpServerConfig,
) -> (String, Option<String>) {
    match tokio::time::timeout(HEALTH_CHECK_TIMEOUT, registry.connect(cfg.clone())).await {
        Ok(Ok(_)) => {
            // A health probe is observational: never leave a child/connection
            // alive after rendering the status.
            let _ = registry.disconnect(&cfg.name).await;
            (CONNECTED.to_string(), None)
        }
        Ok(Err(error)) => (
            FAILED_TO_CONNECT.to_string(),
            Some(redact_diagnostic_urls(&error.to_string())),
        ),
        Err(_) => (
            FAILED_TO_CONNECT.to_string(),
            Some(format!(
                "timed out after {}s",
                HEALTH_CHECK_TIMEOUT.as_secs()
            )),
        ),
    }
}

/// The list and detail views must agree about which entries may be probed.
/// Project approval is independent of workspace trust. A local entry was
/// explicitly configured for this project, unlike a user or plugin command.
async fn health_status(
    registry: &mcp::McpRegistry,
    cfg: &mcp::McpServerConfig,
    approval: &ProjectServerApproval,
) -> (String, Option<String>) {
    use lingxi_core::{host::McpTransportSpec, types::SettingsScope};
    use mcp::server_gate::{McpServerBlockReason as Reason, McpServerDecision::Block};
    let project = cfg.scope == ConfigScope::Settings(SettingsScope::Project);
    if is_rejected_project_server(cfg, &approval.rejected) {
        return (REJECTED.into(), None);
    }
    if is_pending_project_server(cfg, &approval.pending) || (project && !approval.trusted) {
        return (PENDING_APPROVAL.into(), None);
    }
    // Also cover bare maps and entries added during a concurrent config edit.
    if let Block(reason) = approval.policy.decide(cfg) {
        return match reason {
            Reason::ProjectRejected => (REJECTED.into(), None),
            Reason::ProjectPendingApproval => (PENDING_APPROVAL.into(), None),
            Reason::ProjectUnresolvedEnvRef => (
                FAILED_TO_CONNECT.into(),
                Some(mcp::server_gate::PROJECT_UNRESOLVED_ENV_REF_REFUSAL.into()),
            ),
            Reason::NameDenied | Reason::BuiltinNotEnabled => (DISABLED.into(), None),
        };
    }
    if cfg.disabled {
        return (DISABLED.into(), None);
    }
    if let Some((status, issue)) = unconnectable_status(cfg) {
        return (status.into(), issue.map(str::to_owned));
    }
    if !approval.trusted
        && cfg.scope != ConfigScope::Settings(SettingsScope::Local)
        && matches!(
            cfg.spec,
            McpTransportSpec::Stdio { .. }
                | McpTransportSpec::Http {
                    headers_helper: Some(_),
                    ..
                }
                | McpTransportSpec::Sse {
                    headers_helper: Some(_),
                    ..
                }
                | McpTransportSpec::WebSocket {
                    headers_helper: Some(_),
                    ..
                }
        )
    {
        return (NOT_CHECKED.into(), None);
    }
    let (status, issue) = probe_server_health(registry, cfg).await;
    // A transport error may quote an expanded command or URL.
    (
        status,
        issue.filter(|_| !cfg.metadata.redact_plugin_details && !cfg.metadata.expanded_from_env),
    )
}

async fn run_list(
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
    argv: &crate::argv::Argv,
) -> i32 {
    emit_mcp_cli_event(
        analytics_bus,
        telemetry::tengu::mcp::LIST,
        LogEventMetadata::new(),
    )
    .await;
    let scope = InspectionScope::resolve(argv).await;
    let (servers, authored) = load_inspected_servers(&argv.plugin_dir, scope).await;
    let approval = inspection_approval(scope.sources.1);
    // Explicitly-rejected project servers are REMOVED before anything else
    // looks at the list: the oracle's list path calls `J9` without
    // `includeRejectedProjectServers`, so `afe` (@231822034) never puts them in
    // the server map — which is the map `mJy` tests for emptiness
    // (`Object.keys(t).length === 0`). A workspace whose only server is rejected
    // therefore gets the empty-state message, not an empty health check.
    let servers = listed_servers(servers, &approval.rejected);
    if servers.is_empty() {
        println!("No MCP servers configured. Use `lingxi-cli mcp add` to add a server.");
        // The oracle renders the config-diagnostics panel (`vgn`) under the
        // empty-state message too.
        print_config_diagnostics(scope.sources, &approval, &servers);
        return SUCCESS;
    }

    println!("Checking MCP server health\u{2026}");
    println!();

    let transport: std::sync::Arc<dyn lingxi_core::host::McpTransport> =
        std::sync::Arc::new(platform_posix::PosixMcpTransport::new());
    let registry = mcp::McpRegistry::new(transport);

    use futures::StreamExt;
    let registry = &registry;
    let approval = &approval;
    let authored = &authored;
    // Limit in-flight dials while preserving discovery order and approval gates.
    let mut rows = futures::stream::iter(servers.iter())
        .map(|cfg| async move {
            let summary = authored.summary(cfg);
            let (status, issue) = health_status(registry, cfg, approval).await;
            let status = issue
                .map(|issue| format!("{status} \u{2014} {issue}"))
                .unwrap_or(status);
            format!("{}: {summary} - {status}", cfg.name)
        })
        .buffered(4);
    while let Some(row) = rows.next().await {
        println!("{row}");
    }
    // Config diagnostics footer — the oracle's `vgn` panel rendered under the
    // rows (missing env vars, whitespace, skipped entries, `servers` typo).
    print_config_diagnostics(scope.sources, approval, &servers);
    SUCCESS
}

/// The servers `mcp list` shows: everything loaded MINUS the explicitly-rejected
/// project servers, which `afe` (@231822034) drops from the map entirely unless
/// the caller asks for `includeRejectedProjectServers` (the list path does not;
/// `mcp get` does, which is why it can still render the `REJECTED` status).
fn listed_servers(
    servers: Vec<mcp::connection::McpServerConfig>,
    rejected: &[String],
) -> Vec<mcp::connection::McpServerConfig> {
    servers
        .into_iter()
        .filter(|cfg| !is_rejected_project_server(cfg, rejected))
        .collect()
}

/// Print one server's details, or report a missing server on stderr.
async fn run_get(
    a: &GetArgs,
    analytics_bus: Option<&Arc<telemetry::AnalyticsBus>>,
    argv: &crate::argv::Argv,
) -> i32 {
    emit_mcp_cli_event(
        analytics_bus,
        telemetry::tengu::mcp::GET,
        mcp_get_metadata(&a.name),
    )
    .await;
    let scope = InspectionScope::resolve(argv).await;
    let (servers, authored) = load_inspected_servers(&argv.plugin_dir, scope).await;
    let approval = inspection_approval(scope.sources.1);
    let Some(cfg) = servers.iter().find(|c| c.name == a.name) else {
        eprintln!("{}", not_found_message_get(&a.name, &servers, &approval));
        return RUNTIME_ERROR;
    };
    let registry = mcp::McpRegistry::new(Arc::new(platform_posix::PosixMcpTransport::new()));
    let (status, issue) = health_status(&registry, cfg, &approval).await;
    println!("{}:", cfg.name);
    println!("  Scope: {}", scope_detail(cfg.scope));
    println!("  Status: {status}");
    if let Some(issue) = issue {
        println!("  Issue: {issue}");
    }
    authored.print_details(cfg);
    if !matches!(
        cfg.scope,
        ConfigScope::Settings(
            lingxi_core::types::SettingsScope::User
                | lingxi_core::types::SettingsScope::Local
                | lingxi_core::types::SettingsScope::Project
        )
    ) {
        return SUCCESS;
    }
    println!();
    let scope_flag = scope_flag_label(cfg.scope);
    println!(
        "To remove this server, run: lingxi-cli mcp remove {} -s {scope_flag}",
        cfg.name
    );
    SUCCESS
}

/// Load every configured server across local + project + user scopes.
/// The nearest `.mcp.json` at or above `cwd`, or `<cwd>/.mcp.json` when none
/// exists anywhere up the tree.
///
/// The oracle resolves the project config by walking UP from the working
/// directory, so `claude mcp list` from `repo/src/foo/` still sees
/// `repo/.mcp.json`. This port only looked at `<cwd>/.mcp.json`, which meant a
/// user anywhere but the repo root silently got NO project servers — verified
/// against 2.1.220 with a parent/child fixture.
///
/// Discovery is not trust: a server found this way is still subject to the
/// same project-approval gate, so it lists as "Pending approval" until the
/// user accepts it. Falling back to `<cwd>/.mcp.json` keeps the "where would a
/// new one be written" answer unchanged.
fn nearest_project_mcp_json(cwd: &std::path::Path) -> PathBuf {
    for dir in cwd.ancestors() {
        let candidate = dir.join(".mcp.json");
        if candidate.is_file() {
            return candidate;
        }
    }
    cwd.join(".mcp.json")
}

/// User, project and local are independent discovery sources. Restrict them
/// before name precedence and plugin deduplication, never after a connection.
type Sources = (bool, bool, bool);

#[derive(Clone, Copy)]
struct InspectionScope {
    sources: Sources,
    managed_only: bool,
}

impl InspectionScope {
    async fn resolve(argv: &crate::argv::Argv) -> Self {
        let managed_only = argv.safe_mode
            || lingxi_core::host::env::is_env_truthy(
                std::env::var("LINGXI_SAFE_MODE").ok().as_deref(),
            )
            || mcp_config_warnings_suppressed().await;
        let sources = if managed_only {
            (false, false, false)
        } else {
            crate::init::settings_file_source_flags(argv.setting_sources.as_deref())
        };
        Self {
            sources,
            managed_only,
        }
    }
}

fn load_all_servers() -> Vec<mcp::McpServerConfig> {
    merge_cli_servers(Vec::new(), (true, true, true))
}

fn inspection_approval(include_project: bool) -> ProjectServerApproval {
    if !include_project {
        // Trust and disabled-server policy still apply even when the
        // project .mcp.json itself is outside the selected sources.
        let Some((global, cwd)) = global_config_path().zip(std::env::current_dir().ok()) else {
            return ProjectServerApproval::default();
        };
        ProjectServerApproval {
            trusted: migrations::global_config::check_has_trust_dialog_accepted(&global, &cwd),
            policy: mcp::server_gate::McpPolicyContext::load(&global, &cwd),
            ..Default::default()
        }
    } else {
        project_server_approval()
    }
}

/// Explicit inline plugins are session-only. No plugin installation, hook
/// activation, credential lookup, or config mutation is needed for inspection.
async fn load_inspected_servers(
    plugin_dirs: &[PathBuf],
    scope: InspectionScope,
) -> (Vec<mcp::McpServerConfig>, display::Authored) {
    if scope.managed_only {
        let mut servers = Vec::new();
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        apply_inspection_policy(&mut servers, &cwd);
        return (servers, display::Authored::default());
    }
    let mut authored = display::Authored::load(scope.sources);
    if plugin_dirs.is_empty() {
        return (merge_cli_servers(Vec::new(), scope.sources), authored);
    }
    let Ok(cwd) = std::env::current_dir() else {
        return (merge_cli_servers(Vec::new(), scope.sources), authored);
    };
    let plugins = crate::run::lingxi_home_dir().join("plugins");
    let mut servers = Vec::new();
    for (_, manifest, dir) in plugin::discover_cli_plugin_dirs(plugin_dirs).await {
        if let Some(path) = manifest
            .components
            .inline_path
            .as_deref()
            .filter(|path| *path != dir.as_path())
        {
            authored.add_inline(plugin::plugin_mcp_server_configs(
                &manifest, path, &plugins, &cwd,
            ));
        }
        servers.extend(plugin::plugin_mcp_server_configs(
            &manifest, &dir, &plugins, &cwd,
        ));
    }
    (merge_cli_servers(servers, scope.sources), authored)
}

fn selected_project_mcp_path(cwd: &Path, include_project: bool) -> PathBuf {
    if include_project {
        nearest_project_mcp_json(cwd)
    } else {
        // The scoped loader skips this path. Avoid scanning ancestors too.
        cwd.join(".mcp.json")
    }
}

fn merge_cli_servers(
    mut servers: Vec<mcp::McpServerConfig>,
    sources: Sources,
) -> Vec<mcp::McpServerConfig> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let project_mcp = selected_project_mcp_path(&cwd, sources.1);
    let global = global_config_path().unwrap_or_else(|| PathBuf::from("/nonexistent"));
    let configured =
        mcp::json_config::load_mcp_servers_in_source_order(&project_mcp, &global, &cwd, sources);
    if !servers.is_empty() {
        plugin::manager::retain_distinct_mcp_servers(&mut servers, |cfg| cfg, &configured);
        let mut seen: HashSet<_> = configured
            .iter()
            .map(mcp::McpServerConfig::authored_name_units)
            .collect();
        servers.retain(|cfg| seen.insert(cfg.authored_name_units()));
        mcp::finalize_mcp_server_names_against(&mut servers, &configured);
    }
    servers.extend(configured);
    apply_inspection_policy(&mut servers, &cwd);
    servers
}

// Scope restrictions filter discovery. They must not drop explicit denies
// that apply even to an organization-delivered server.
fn apply_inspection_policy(servers: &mut Vec<mcp::McpServerConfig>, cwd: &Path) {
    let policy = mcp::enterprise_policy::read_effective_mcp_policy(
        &crate::run::lingxi_home_dir(),
        cwd,
        mcp::enterprise_policy::flag_settings_policy(),
    );
    mcp::enterprise_policy::apply_enterprise_mcp_policy_with(servers, &policy);
}

/// Sorted list of all configured server names across every scope.
fn configured_server_names_sorted() -> Vec<String> {
    let mut names: Vec<String> = load_all_servers().into_iter().map(|c| c.name).collect();
    names.sort();
    names
}

/// Build claude's not-found message (`g$o(name, names)`): when NO servers are
/// configured, point the user at `claude mcp add`; otherwise list the
/// configured servers, capped at 8 names with an `(and N more …)` suffix.
fn not_found_message(name: &str) -> String {
    let names = configured_server_names_sorted();
    missing_server(name, &names, "")
}

fn missing_server(name: &str, names: &[String], clause: &str) -> String {
    if names.is_empty() && !clause.is_empty() {
        return format!(
            "No MCP server named \"{name}\". .mcp.json servers are awaiting approval — run `lingxi-cli` in this directory to review them."
        );
    }
    if names.is_empty() {
        return format!("No MCP server named \"{name}\". Run `lingxi-cli mcp add` to add one.");
    }
    // Native lookup is case sensitive and resolves ties by sorted server
    // name. Keep the quadratic command-line edit metric bounded for external
    // server names, which are not subject to the CLI's add-name restrictions.
    if name.len() <= 256 {
        if let Some((_, suggestion)) = names
            .iter()
            .filter(|candidate| candidate.len() <= 256)
            .map(|candidate| {
                (
                    crate::command_line_output::edit_distance(name, candidate, 2),
                    candidate,
                )
            })
            .filter(|(distance, _)| *distance <= 2)
            .min_by_key(|(distance, _)| *distance)
        {
            return format!(
                "No MCP server named \"{name}\". Did you mean \"{suggestion}\"? Run `lingxi-cli mcp list` to see all.{clause}"
            );
        }
    }
    const CAP: usize = 8;
    let shown = names[..names.len().min(CAP)].join(", ");
    let suffix = if names.len() > CAP {
        format!(
            " (and {} more — run `lingxi-cli mcp list` to see all)",
            names.len() - CAP
        )
    } else {
        String::new()
    };
    format!("No MCP server named \"{name}\". Configured servers: {shown}{suffix}{clause}")
}

/// claude `vSp`'s `i` term — `n.scope !== "enterprise" && (t.enterpriseActive
/// || t.mcpLocked)`, fed by `vgn` (@238768414) as `{enterpriseActive: T3(),
/// mcpLocked: Y0("mcp")}`. Under either, `afe` (@231822040) never LOADS the
/// user/project/local configs (`T3()` returns the managed set alone; `Y0("mcp")`
/// swaps all three scopes for an empty map), so their warnings would be pure
/// noise. Every scope this port collects diagnostics for is non-enterprise, so
/// the term is a single flag here.
async fn mcp_config_warnings_suppressed() -> bool {
    // `T3()` — a parseable `managed-mcp.json`.
    if mcp::enterprise_policy::enterprise_mcp_active() {
        return true;
    }
    // `Y0("mcp")` — `policySettings.strictPluginOnlyCustomization` is `true`, or
    // an array naming the `mcp` slot. Use the same selected snapshot as other
    // managed-policy consumers; an incomplete read fails closed and suppresses
    // warnings rather than treating an unavailable policy as absent.
    // This standalone command runs without a session runtime. The overlay
    // service reads the managed snapshot through this config's cache and does
    // a fresh read on cache miss; managed policy is not scoped by cwd, profile,
    // or `--settings`.
    let cfg = crate::init::resolve_desktop_config(
        &crate::argv::Argv::default(),
        permission::PermissionMode::Default,
    );
    let managed = match harness_runtime::desktop::managed_settings_overlay(&cfg).await {
        Ok(Some(managed)) => managed,
        Ok(None) => return false,
        Err(_) => return true,
    };
    let Some(value) = managed.get_property("strictPluginOnlyCustomization") else {
        return false;
    };
    if let Some(locked) = value.as_bool() {
        return locked;
    }
    let mcp_units = "mcp".encode_utf16().collect::<Vec<_>>();
    value.array_len().is_some_and(|length| {
        (0..length).any(|index| {
            value
                .get_index(index)
                .and_then(|slot| slot.code_units())
                .is_some_and(|units| units == mcp_units.as_slice())
        })
    })
}

/// claude `vSp`'s row filter, in its order: a non-warning row always survives;
/// then `if(i) return !1` drops every warning row under the
/// enterprise/mcp-locked term; then a per-server warning is dropped when a
/// LATER scope defines the same server (`e.slice(o+1).some(...)`, with a
/// project scope counting only when the server is approved — `gKy`). A warning
/// with no `serverName` survives the override check (`!c || !a(c)`).
fn diagnostic_row_survives(
    w: &mcp::config_diagnostics::McpConfigWarning,
    suppress_warnings: bool,
    approved_project: &[String],
    local_names: &[String],
) -> bool {
    use mcp::config_diagnostics::McpConfigSeverity;

    if w.severity == McpConfigSeverity::Fatal {
        return true;
    }
    if suppress_warnings {
        return false;
    }
    let Some(name) = &w.server_name else {
        return true;
    };
    match w.scope {
        // A user-scope server is overridden by an APPROVED project server
        // (`gKy`) or a local one.
        ConfigScope::Settings(lingxi_core::types::SettingsScope::User) => {
            !approved_project.contains(name) && !local_names.contains(name)
        }
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Project) => {
            !local_names.contains(name)
        }
        _ => true,
    }
}

fn format_config_diagnostic_row(
    warning: &mcp::config_diagnostics::McpConfigWarning,
    is_last: bool,
) -> String {
    use mcp::config_diagnostics::McpConfigSeverity;

    let tag = match warning.severity {
        McpConfigSeverity::Fatal => "[Error]",
        McpConfigSeverity::Warning => "[Warning]",
    };
    let name = warning
        .server_name
        .as_deref()
        .map(|n| format!("[{n}] "))
        .unwrap_or_default();
    let path = if warning.path.is_empty() {
        String::new()
    } else {
        format!("{}: ", warning.path)
    };
    let guide = if is_last { '└' } else { '├' };
    format!(
        " {guide} {tag} {name}{path}{}",
        redact_diagnostic_urls(&warning.message)
    )
}

/// Print the oracle's "MCP config diagnostics" panel (`vgn`) as plain text
/// under the `mcp list` output: title + docs link, then per-scope groups in
/// the panel's order (user, project, local) with `[Error]` / `[Warning]` rows
/// (`JQs`). Per-server WARNING rows whose server is overridden by a later
/// scope are suppressed (`vSp`: user < project-when-approved < local), as is
/// EVERY warning row when `suppress_warnings` ([`mcp_config_warnings_suppressed`])
/// holds; fatal rows never are. Silent when every config is clean, so a healthy
/// setup prints nothing. (The ink panel's status glyph and tree guides have no
/// plain-text equivalent; the strings themselves are byte-faithful.)
fn print_config_diagnostics(
    sources: Sources,
    approval: &ProjectServerApproval,
    servers: &[mcp::McpServerConfig],
) {
    use mcp::config_diagnostics::{McpConfigSeverity, McpConfigWarning};

    if sources == (false, false, false) {
        return;
    }

    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let project_mcp = selected_project_mcp_path(&cwd, sources.1);
    let global = global_config_path();
    let warnings = mcp::config_diagnostics::collect_scoped_mcp_config_warnings_at(
        &project_mcp,
        &cwd,
        global.as_deref(),
        sources,
    );
    if warnings.is_empty() {
        return;
    }

    // `vSp` suppression inputs: server names defined (and active) in the
    // scopes that override each source.
    let local_names = servers
        .iter()
        .filter(|cfg| cfg.scope == ConfigScope::Settings(lingxi_core::types::SettingsScope::Local))
        .map(|cfg| cfg.name.clone())
        .collect::<Vec<_>>();

    let mut printed_header = false;
    for scope in [
        ConfigScope::Settings(lingxi_core::types::SettingsScope::User),
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Local),
    ] {
        let rows: Vec<&McpConfigWarning> = warnings
            .iter()
            .filter(|w| w.scope == scope)
            .filter(|w| diagnostic_row_survives(w, false, &approval.approved, &local_names))
            .collect();
        if rows.is_empty() {
            continue;
        }
        if !printed_header {
            printed_header = true;
            println!();
            let badge = if warnings
                .iter()
                .any(|w| w.severity == McpConfigSeverity::Fatal)
            {
                '✘'
            } else {
                '⚠'
            };
            println!("MCP config diagnostics {badge}");
            println!();
            println!("For help configuring MCP servers, see: https://code.claude.com/docs/en/mcp");
        }
        let has_fatal = rows.iter().any(|w| w.severity == McpConfigSeverity::Fatal);
        println!();
        println!(
            "[{}] {}",
            if has_fatal {
                "Has errors"
            } else {
                "Has warnings"
            },
            scope_detail(scope)
        );
        if let Some(f) = rows.iter().find_map(|w| w.file.as_ref()) {
            println!("Location: {f}");
        }
        let row_count = rows.len();
        for (index, w) in rows.into_iter().enumerate() {
            println!(
                "{}",
                format_config_diagnostic_row(w, index + 1 == row_count)
            );
        }
    }
    if printed_header {
        println!();
    }
}

/// Whether a LOADED server is a pending (unapproved) project `.mcp.json` server
/// — the only servers shown as `\u23F8 Pending approval` and never spawned by
/// `mcp list` / `mcp get`. A server qualifies iff its effective (loaded) scope is
/// `Project` AND its name is in the project pending set. The scope guard is
/// SECURITY-RELEVANT: a same-named USER or LOCAL server (which take precedence in
/// [`mcp::json_config::load_mcp_servers`] and never require approval) must NOT be
/// mislabelled pending nor have its details hidden.
fn is_pending_project_server(cfg: &mcp::connection::McpServerConfig, pending: &[String]) -> bool {
    cfg.scope == ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)
        && pending.iter().any(|n| n == &cfg.name)
}

/// Whether a LOADED server is an explicitly-rejected project `.mcp.json`
/// server (in `disabledMcpjsonServers`). Same scope guard as
/// [`is_pending_project_server`]: a same-named USER or LOCAL server (which
/// takes precedence in the loaded view and never requires approval) must NOT
/// be suppressed or labelled rejected.
fn is_rejected_project_server(cfg: &mcp::connection::McpServerConfig, rejected: &[String]) -> bool {
    cfg.scope == ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)
        && rejected.iter().any(|n| n == &cfg.name)
}

/// Per-project approval state of the `.mcp.json` servers, mirroring claude's
/// three-way classifier (`SZr`): approved / pending / rejected.
#[derive(Debug, Default)]
struct ProjectServerApproval {
    trusted: bool,
    policy: mcp::server_gate::McpPolicyContext,
    /// NOT in `disabledMcpjsonServers` AND (`enableAllProjectMcpServers` OR in
    /// `enabledMcpjsonServers`) — loaded and health-checked normally.
    approved: Vec<String>,
    /// Neither approved nor rejected — shown as `⏸ Pending approval` and never
    /// spawned.
    pending: Vec<String>,
    /// In `disabledMcpjsonServers` — explicitly rejected: OMITTED from `mcp
    /// list` entirely and shown by `mcp get` as `✘ Rejected (see
    /// disabledMcpjsonServers in settings)`, never spawned.
    rejected: Vec<String>,
}

/// Partition the project `.mcp.json` servers into approved / pending /
/// rejected using the per-project approval state in `~/.lingxi.json`
/// `projects.<key>`: a server is REJECTED when in `disabledMcpjsonServers`
/// (an explicit rejection always wins), APPROVED when
/// `enableAllProjectMcpServers` is true OR it is in `enabledMcpjsonServers`,
/// and PENDING otherwise. `pending` project servers are the ones claude's
/// `mcp get` not-found message omits from the list and flags with an
/// awaiting-approval note; `rejected` ones are omitted without the note.
fn project_server_approval() -> ProjectServerApproval {
    let Some(project_dir) = std::env::current_dir().ok() else {
        return ProjectServerApproval::default();
    };
    let Some(key) = project_key() else {
        return ProjectServerApproval::default();
    };
    match global_config_path() {
        Some(path) => project_server_approval_at(&path, &key, &project_dir),
        None => project_server_approval_from_config(serde_json::Map::new(), &project_dir, false),
    }
}

fn project_server_approval_at(
    global_config_path: &Path,
    project_key: &str,
    project_dir: &Path,
) -> ProjectServerApproval {
    let cfg = migrations::global_config::get_project_config(global_config_path, project_key)
        .unwrap_or_default();
    let trusted =
        migrations::global_config::check_has_trust_dialog_accepted(global_config_path, project_dir);
    project_server_approval_from_config(cfg, project_dir, trusted)
}

fn project_server_approval_from_config(
    cfg: serde_json::Map<String, serde_json::Value>,
    project_dir: &Path,
    trusted: bool,
) -> ProjectServerApproval {
    let policy = mcp::server_gate::McpPolicyContext::from_project_config(cfg, project_dir);
    let mut out = ProjectServerApproval {
        trusted,
        policy,
        ..Default::default()
    };
    for name in project_mcp_server_names_at(project_dir) {
        let enabled = if trusted {
            out.policy.approved_project_servers.as_slice()
        } else {
            &[]
        };
        match classify_project_server(
            &name,
            trusted && out.policy.enable_all_project_servers,
            enabled,
            &out.policy.rejected_project_servers,
        ) {
            ProjectServerState::Approved => out.approved.push(name),
            ProjectServerState::Pending => out.pending.push(name),
            ProjectServerState::Rejected => out.rejected.push(name),
        }
    }
    out
}

fn project_mcp_server_names_at(project_dir: &Path) -> Vec<String> {
    project_mcp_server_entries_at(project_dir)
        .into_iter()
        .map(|(name, _)| name)
        .collect()
}

fn project_mcp_server_entries_at(project_dir: &Path) -> Vec<(String, serde_json::Value)> {
    let path = nearest_project_mcp_json(project_dir);
    let Ok(raw) = mcp::config_diagnostics::read_mcp_config_file(
        &path,
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
    ) else {
        return Vec::new();
    };
    let Ok(root) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    // `kp("project").servers` is the validated `mcpServers` record. It does
    // not count invalid entries, and unlike the plugin file loader it does not
    // apply the bare-map fallback for this approval surface.
    let Some(server_map) = root
        .get("mcpServers")
        .and_then(serde_json::Value::as_object)
    else {
        return Vec::new();
    };
    let Ok(valid_servers) = mcp::json_config::parse_mcp_json_string(
        &raw,
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
    ) else {
        return Vec::new();
    };
    let valid_names: std::collections::HashSet<String> = valid_servers
        .into_iter()
        .map(|server| server.name)
        .collect();
    server_map
        .iter()
        .filter(|(name, config)| {
            valid_names.contains(*name)
                && (config.get("type").and_then(serde_json::Value::as_str) == Some("sdk")
                    || !is_reserved_mcp_server_name(name))
        })
        .map(|(name, config)| (name.clone(), config.clone()))
        .collect()
}

/// Three-way project-server state, 1:1 with claude's `SZr` classifier values
/// (`"approved" | "pending" | "rejected"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProjectServerState {
    Approved,
    Pending,
    Rejected,
}

/// claude `SZr`: an explicit rejection (`disabledMcpjsonServers`) always wins;
/// otherwise approved per [`project_server_is_approved`], else pending.
fn classify_project_server(
    name: &str,
    enable_all: bool,
    enabled: &[String],
    disabled: &[String],
) -> ProjectServerState {
    if disabled
        .iter()
        .any(|d| mcp::server_gate::mcp_names_match(d, name))
    {
        ProjectServerState::Rejected
    } else if project_server_is_approved(name, enable_all, enabled, disabled) {
        ProjectServerState::Approved
    } else {
        ProjectServerState::Pending
    }
}

/// Pure approval predicate for a project `.mcp.json` server, 1:1 with claude's
/// approval rule: approved iff NOT in `disabledMcpjsonServers` AND
/// (`enableAllProjectMcpServers` is true OR in `enabledMcpjsonServers`).
///
/// After `mcp reset-project-choices` clears all three (empty `enabled`, empty
/// `disabled`, `enable_all=false`), EVERY project server reverts to
/// NOT-approved → pending (the trust-reset invariant). `disabled` always wins
/// (an explicit rejection is not overridden by `enable_all`).
fn project_server_is_approved(
    name: &str,
    enable_all: bool,
    enabled: &[String],
    disabled: &[String],
) -> bool {
    !disabled
        .iter()
        .any(|d| mcp::server_gate::mcp_names_match(d, name))
        && (enable_all
            || enabled
                .iter()
                .any(|e| mcp::server_gate::mcp_names_match(e, name)))
}

/// `mcp get`'s not-found message. Unlike `mcp remove` (which lists every
/// config-level server across all scopes), claude's `mcp get` lists only the
/// LOADED servers — user + local + APPROVED project — and, when there are
/// pending (unapproved) `.mcp.json` servers, OMITS them from the list and
/// appends an awaiting-approval note instead. Verified against the live 2.1.191
/// binary.
fn not_found_message_get(
    name: &str,
    servers: &[mcp::McpServerConfig],
    approval: &ProjectServerApproval,
) -> String {
    // Derive suggestions from the admitted pool. Reading the global config
    // again would reveal excluded, invalid or policy-denied definitions.
    let names = servers
        .iter()
        .filter(|cfg| {
            cfg.scope != ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)
                || approval.approved.contains(&cfg.name)
        })
        .map(|cfg| cfg.name.clone())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let pending_project = &approval.pending;
    let clause = if pending_project.is_empty() {
        ""
    } else {
        " (.mcp.json servers are awaiting approval — run `lingxi-cli` in this directory to review them.)"
    };
    missing_server(name, &names, clause)
}

/// Which writable scopes (local/project/user) currently hold a server named
/// `name`. Used by `mcp remove` without `--scope` to detect the multi-scope
/// case that claude refuses to auto-resolve.
fn scopes_containing(name: &str) -> Vec<WritableScope> {
    [
        WritableScope::Local,
        WritableScope::Project,
        WritableScope::User,
    ]
    .into_iter()
    .filter(|&scope| scope_contains_server(name, scope))
    .collect()
}

/// Presence-only check for a server in one scope (no mutation). Mirrors the
/// per-scope read in [`remove_server`]; a read error is treated as "absent" so
/// the disambiguation logic never blocks on a transient read failure.
fn scope_contains_server(name: &str, scope: WritableScope) -> bool {
    match scope {
        WritableScope::User => {
            let Some(path) = global_config_path() else {
                return false;
            };
            migrations::global_config::read_map(&path)
                .ok()
                .and_then(|m| {
                    m.get("mcpServers")
                        .and_then(serde_json::Value::as_object)
                        .cloned()
                })
                .is_some_and(|m| m.contains_key(name))
        }
        WritableScope::Local => {
            let Some(path) = global_config_path() else {
                return false;
            };
            let Some(key) = project_key() else {
                return false;
            };
            migrations::global_config::get_project_config(&path, &key)
                .ok()
                .and_then(|m| {
                    m.get("mcpServers")
                        .and_then(serde_json::Value::as_object)
                        .cloned()
                })
                .is_some_and(|m| m.contains_key(name))
        }
        WritableScope::Project => {
            let Some(path) = project_mcp_json_path() else {
                return false;
            };
            if !path.exists() {
                return false;
            }
            read_json_object(&path)
                .ok()
                .and_then(|m| {
                    m.get("mcpServers")
                        .and_then(serde_json::Value::as_object)
                        .cloned()
                })
                .is_some_and(|m| m.contains_key(name))
        }
    }
}

/// Human label for `get`'s `WritableScope:` line (matches claude's wording).
fn scope_detail(scope: ConfigScope) -> &'static str {
    match scope {
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Local) => {
            "Local config (private to you in this project)"
        }
        ConfigScope::Settings(lingxi_core::types::SettingsScope::User) => {
            "User config (available in all your projects)"
        }
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Project) => {
            "Project config (shared via .mcp.json)"
        }
        ConfigScope::Dynamic => "Dynamic config (from command line)",
        // claude `Llr`: `case"agent":return"Agent config (from agent frontmatter)"`.
        ConfigScope::Agent => "Agent config (from agent frontmatter)",
        ConfigScope::Enterprise => "Enterprise managed config",
        ConfigScope::ClaudeAi => "claude.ai connector",
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Managed) => "Managed config",
    }
}

/// The `-s <scope>` flag label used in `get`'s "To remove …" hint.
fn scope_flag_label(scope: ConfigScope) -> &'static str {
    match scope {
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Local) => "local",
        ConfigScope::Settings(lingxi_core::types::SettingsScope::User) => "user",
        ConfigScope::Settings(lingxi_core::types::SettingsScope::Project) => "project",
        // Non-writable scopes have no remove flag; default to local for the hint.
        _ => "local",
    }
}

// ──────────────────────────────────────────────────────────────────────────
// reset-project-choices
// ──────────────────────────────────────────────────────────────────────────

/// Implement `mcp reset-project-choices`. Resets the project's recorded
/// `.mcp.json` server choices in the global config.
///
/// claude (mcp.tsx) resets EXACTLY three per-project keys via
/// `saveCurrentProjectConfig`: `enabledMcpjsonServers: []`,
/// `disabledMcpjsonServers: []`, `enableAllProjectMcpServers: false`. (The
/// `approvedMcpjsonServers`/`rejectedMcpjsonServers` keys do NOT exist in
/// claude — an earlier port fabricated them.)
fn run_reset_project_choices() -> i32 {
    emit_mcp_reset_project_choices_entry();
    let Some(path) = global_config_path() else {
        eprintln!("Could not resolve home directory");
        return RUNTIME_ERROR;
    };
    let Some(key) = project_key() else {
        eprintln!("Could not resolve project directory");
        return RUNTIME_ERROR;
    };
    let Some(project_dir) = std::env::current_dir().ok() else {
        eprintln!("Could not resolve project directory");
        return RUNTIME_ERROR;
    };
    match reset_mcpjson_choices_at(&path, &key, &project_dir, &crate::run::lingxi_home_dir()) {
        Ok(outcome) => {
            for line in outcome.render_lines() {
                println!("{line}");
            }
            SUCCESS
        }
        Err(e) => {
            eprintln!("{e}");
            RUNTIME_ERROR
        }
    }
}

fn emit_mcp_reset_project_choices_entry() {
    telemetry::emit_mcp_reset_mcpjson_choices();
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ResetProjectChoicesSummary {
    auto_approved_servers: Vec<String>,
    still_rejected_servers: Vec<String>,
    pending_count: usize,
    has_gating_errors: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResetProjectChoicesOutcome {
    summary: ResetProjectChoicesSummary,
}

impl ResetProjectChoicesOutcome {
    fn render_lines(&self) -> Vec<String> {
        let mut lines = vec!["Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.".to_string()];
        if !self.summary.auto_approved_servers.is_empty() {
            lines.push(format_reset_server_disclosure(
                &self.summary.auto_approved_servers,
                "is still approved by other settings and will connect automatically without prompting.",
                "are still approved by other settings and will connect automatically without prompting.",
            ));
        }
        if !self.summary.still_rejected_servers.is_empty() {
            lines.push(format_reset_server_disclosure(
                &self.summary.still_rejected_servers,
                "remains rejected by other settings and will not prompt.",
                "remain rejected by other settings and will not prompt.",
            ));
        }
        if self.summary.pending_count > 0 {
            lines.push(if self.summary.has_gating_errors {
                "Settings errors are currently blocking the approval prompt — run `lingxi-cli doctor` to list them, fix them, then restart LingXi to be prompted.".to_string()
            } else {
                "You will be prompted for approval next time you start LingXi.".to_string()
            });
        }
        lines
    }
}

fn format_reset_server_disclosure(
    names: &[String],
    singular_suffix: &str,
    plural_suffix: &str,
) -> String {
    if names.len() == 1 {
        format!("1 server ({}) {singular_suffix}", names[0])
    } else {
        format!(
            "{} servers ({}) {plural_suffix}",
            names.len(),
            names.join(", ")
        )
    }
}

fn mcpjson_choice_keys() -> [&'static str; 3] {
    [
        "enabledMcpjsonServers",
        "disabledMcpjsonServers",
        "enableAllProjectMcpServers",
    ]
}

fn reset_mcpjson_choices_at(
    global_config_path: &Path,
    project_key: &str,
    project_dir: &Path,
    config_home: &Path,
) -> Result<ResetProjectChoicesOutcome, String> {
    reset_mcpjson_choices_with(
        global_config_path,
        project_key,
        project_dir,
        config_home,
        || clear_legacy_project_mcpjson_choices(global_config_path, project_key),
        clear_local_mcpjson_choices,
    )
}

fn reset_mcpjson_choices_with<ClearGlobal, ClearLocal>(
    global_config_path: &Path,
    project_key: &str,
    project_dir: &Path,
    config_home: &Path,
    clear_global: ClearGlobal,
    clear_local: ClearLocal,
) -> Result<ResetProjectChoicesOutcome, String>
where
    ClearGlobal: FnOnce() -> Result<(), String>,
    ClearLocal: FnOnce(&Path) -> Result<(), String>,
{
    let local_settings_path = migrations::settings_update::settings_path(
        migrations::settings_update::WritableScope::Local,
        config_home,
        project_dir,
    );
    clear_global().map_err(|_| {
        "Error: Failed to reset project choices: legacy approvals in ~/.lingxi.json could not be cleared (is the file writable?). Nothing was changed.".to_string()
    })?;
    if local_mcpjson_choices_need_clear(&local_settings_path) {
        clear_local(&local_settings_path).map_err(|error| {
            format!(
                "Error: Failed to reset project choices: {error} (legacy approvals in ~/.lingxi.json were cleared; local settings were not)"
            )
        })?;
    }
    let summary = collect_reset_project_choices_summary(
        global_config_path,
        project_key,
        config_home,
        project_dir,
    );
    Ok(ResetProjectChoicesOutcome { summary })
}

fn clear_legacy_project_mcpjson_choices(
    global_config_path: &Path,
    project_key: &str,
) -> Result<(), String> {
    migrations::global_config::save_project_config(global_config_path, project_key, |mut proj| {
        for key in mcpjson_choice_keys() {
            proj.remove(key);
        }
        proj
    })
    .map(|_| ())
    .map_err(|e| e.to_string())
}

fn clear_local_mcpjson_choices(local_settings_path: &Path) -> Result<(), String> {
    let local_updates = mcpjson_choice_keys()
        .into_iter()
        .map(|key| (key.to_string(), None))
        .collect();
    migrations::settings_update::update_settings(local_settings_path, local_updates)
}

fn local_mcpjson_choices_need_clear(local_settings_path: &Path) -> bool {
    match migrations::settings_update::read_settings_map(local_settings_path) {
        Ok(settings) => {
            mcpjson_choice_keys()
                .iter()
                .any(|key| settings.contains_key(*key))
                || lingxi_core::settings::loader::read_settings_file(local_settings_path).is_err()
        }
        // A present but malformed/unreadable file must still take the update
        // path so the command returns the oracle's partial-write failure. A
        // missing file is handled by read_settings_map's empty-map branch.
        Err(_) => true,
    }
}

fn collect_reset_project_choices_summary(
    global_config_path: &Path,
    project_key: &str,
    config_home: &Path,
    project_dir: &Path,
) -> ResetProjectChoicesSummary {
    use migrations::settings_update::{settings_path, WritableScope};

    // `nh()` short-circuits the oracle's entire post-reset disclosure scan
    // while a parseable managed-mcp.json has exclusive control. The choices
    // are still cleared above; only the inapplicable project-server summary
    // is suppressed.
    if mcp::enterprise_policy::enterprise_mcp_active() {
        return ResetProjectChoicesSummary::default();
    }

    let (user_settings, user_error) = read_reset_settings(&settings_path(
        WritableScope::User,
        config_home,
        project_dir,
    ));
    let (project_settings, project_error) = read_reset_settings(&settings_path(
        WritableScope::Project,
        config_home,
        project_dir,
    ));
    let (_, local_error) = read_reset_settings(&settings_path(
        WritableScope::Local,
        config_home,
        project_dir,
    ));

    let enabled = reset_string_array(&user_settings, "enabledMcpjsonServers");
    let enable_all = user_settings
        .get("enableAllProjectMcpServers")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let mut disabled = reset_string_array(&user_settings, "disabledMcpjsonServers");
    disabled.extend(reset_string_array(
        &project_settings,
        "disabledMcpjsonServers",
    ));
    let project_config =
        migrations::global_config::get_project_config(global_config_path, project_key)
            .unwrap_or_default();
    let (enabled_servers, disabled_servers) = mcp::server_gate::read_gate_lists(&project_config);
    let enterprise_policy = mcp::enterprise_policy::read_effective_mcp_policy(
        config_home,
        project_dir,
        mcp::enterprise_policy::flag_settings_policy(),
    );

    let mut summary = ResetProjectChoicesSummary {
        auto_approved_servers: Vec::new(),
        still_rejected_servers: Vec::new(),
        pending_count: 0,
        has_gating_errors: user_error || project_error || local_error,
    };
    for (name, server_config) in project_mcp_server_entries_at(project_dir) {
        if disabled
            .iter()
            .any(|configured| reset_server_names_match(configured, &name))
        {
            summary.still_rejected_servers.push(name);
        } else if enable_all
            || enabled
                .iter()
                .any(|configured| reset_server_names_match(configured, &name))
        {
            if !mcp::server_gate::mcp_server_is_disabled(&name, &enabled_servers, &disabled_servers)
                && !mcp::enterprise_policy::is_denied(&name, &server_config, &enterprise_policy)
                && mcp::enterprise_policy::is_allowed(&name, &server_config, &enterprise_policy)
            {
                summary.auto_approved_servers.push(name);
            }
        } else {
            summary.pending_count += 1;
        }
    }
    summary
}

fn read_reset_settings(path: &Path) -> (serde_json::Map<String, serde_json::Value>, bool) {
    if lingxi_core::settings::loader::read_settings_file(path).is_err() {
        return (serde_json::Map::new(), true);
    }
    match migrations::settings_update::read_settings_map(path) {
        Ok(settings) if reset_mcp_settings_shape_is_valid(&settings) => (settings, false),
        Ok(_) | Err(_) => (serde_json::Map::new(), true),
    }
}

fn reset_mcp_settings_shape_is_valid(
    settings: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    for key in ["enabledMcpjsonServers", "disabledMcpjsonServers"] {
        if let Some(value) = settings.get(key) {
            let Some(values) = value.as_array() else {
                return false;
            };
            if values.iter().any(|value| !value.is_string()) {
                return false;
            }
        }
    }
    settings
        .get("enableAllProjectMcpServers")
        .is_none_or(serde_json::Value::is_boolean)
}

fn reset_string_array(
    settings: &serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Vec<String> {
    settings
        .get(key)
        .and_then(serde_json::Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn reset_server_names_match(left: &str, right: &str) -> bool {
    if left.starts_with("plugin:") || right.starts_with("plugin:") {
        left == right
    } else {
        mcp::normalization::normalize_name_for_mcp(left)
            == mcp::normalization::normalize_name_for_mcp(right)
    }
}

// ──────────────────────────────────────────────────────────────────────────
// Shared helpers.
// ──────────────────────────────────────────────────────────────────────────

/// Parse `KEY=VALUE` pairs (used for `-e`/`--env`).
fn parse_kv_pairs(pairs: &[String]) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::with_capacity(pairs.len());
    for p in pairs {
        let Some((k, v)) = p.split_once('=') else {
            return Err("Invalid environment variable format. Expected -e KEY=value".into());
        };
        out.push((k.to_string(), v.to_string()));
    }
    Ok(out)
}

/// Parse `Name: Value` header pairs (used for `-H`/`--header`).
fn parse_header_pairs(pairs: &[String]) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::with_capacity(pairs.len());
    for p in pairs {
        let Some((k, v)) = p.split_once(':') else {
            return Err("Invalid header format. Expected \"Header-Name: value\"".into());
        };
        out.push((k.trim().to_string(), v.trim().to_string()));
    }
    Ok(out)
}

/// Identify sensitive header or option names for MCP and plugin inspection.
pub(super) fn credential_name(name: &str) -> bool {
    use std::sync::LazyLock;
    static SECRET_NAME: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)authorization|auth[-_]?header|(?:^|[-_])auth$|cookie|bearer|token|secret|password|passwd|credential|session[-_]?id|connection[-_]?string|(?:api|access|private|signing|encryption|ssh|session)[-_]?key",
        )
        .expect("constant credential name pattern")
    });
    SECRET_NAME.is_match(name)
}

/// Custom MCP header and variable names may not identify a credential.
/// Also recognize common authentication schemes within inline headers.
pub(super) fn credential_value(value: &str) -> bool {
    static SCHEME: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:^|[:=])\s*(?:bearer|basic|token)\s+\S")
            .expect("constant authentication scheme pattern")
    });
    SCHEME.is_match(value)
}

/// A template fallback is an authored literal and may itself be a credential.
pub(super) fn contains_fallback(value: &str) -> bool {
    value.split("${").skip(1).any(|part| {
        part.split('}')
            .next()
            .is_some_and(|body| body.contains(":-"))
    })
}

/// Shell helpers and `-c` arguments can contain an entire command line. Use
/// the decoded words only to decide what to hide. Preserve the authored bytes
/// for ordinary commands, never evaluating or re-serializing them.
pub(super) fn display_command(raw: &str) -> String {
    if credential_value(raw) || contains_fallback(raw) {
        return "[REDACTED]".into();
    }
    let sensitive = |word: &str| {
        let word = word.trim_matches(['\'', '"']);
        let name = word.split(['=', ':']).next().unwrap_or_default();
        (word.starts_with('-') || word.contains(['=', ':'])) && credential_name(name)
    };
    if raw.split_whitespace().any(sensitive)
        || shlex::split(raw).is_some_and(|words| words.iter().any(|word| sensitive(word)))
    {
        return "[REDACTED]".into();
    }
    redact_diagnostic_urls(raw)
}

fn redacted(name: &str, value: &str) -> String {
    if credential_name(name) || credential_value(value) {
        "[REDACTED]".to_owned()
    } else {
        redact_diagnostic_urls(value)
    }
}

/// Render inspection and add-command output without changing the arguments
/// actually persisted or passed to the server.
fn visible_stdio_args<'a>(args: impl Iterator<Item = &'a str>) -> String {
    let mut hide_next = false;
    args.map(|arg| {
        if std::mem::take(&mut hide_next) {
            return "[REDACTED]".to_owned();
        }
        if contains_fallback(arg) {
            return "[REDACTED]".to_owned();
        }
        if let Some((name, value)) = arg.split_once(['=', ':']) {
            if name.contains(char::is_whitespace) {
                return display_command(arg);
            }
            if credential_name(name) || credential_value(value) {
                return format!("{}[REDACTED]", &arg[..=name.len()]);
            }
        } else if arg.starts_with('-') && credential_name(arg) {
            hide_next = true;
        }
        if arg.contains(char::is_whitespace) {
            return display_command(arg);
        }
        redact_diagnostic_urls(arg)
    })
    .collect::<Vec<_>>()
    .join(" ")
}

#[test]
fn stdio_server_arguments_keep_structure_without_exposing_credentials() {
    let args = [
        "run",
        "--token",
        "private",
        "--api-key=private",
        "-H",
        "Authorization: Bearer private",
        "--url=https://user:private@example.com/api?key=private",
        "--port",
        "3000",
    ];
    assert_eq!(
        visible_stdio_args(args.into_iter()),
        "run --token [REDACTED] --api-key=[REDACTED] -H Authorization:[REDACTED] --url=https://example.com/api --port 3000"
    );
    assert_eq!(redacted("AUTH_TOKEN", "private"), "[REDACTED]");
    assert_eq!(redacted("LANG", "en"), "en");
}

#[test]
fn shell_commands_and_template_defaults_never_echo_credentials() {
    for command in [
        "runner --token private --port=123",
        "runner --api-key=private",
        "runner '--token' private",
        "runner ${KEY:-private}",
        "runner https://user:private@example.com/?x=private",
    ] {
        assert!(!display_command(command).contains("private"));
        assert!(!visible_stdio_args(["-c", command].into_iter()).contains("private"));
    }
    assert_eq!(display_command("runner --port 123"), "runner --port 123");
    assert_eq!(display_command("echo ${FOO}"), "echo ${FOO}");
    assert_eq!(redacted("A", "${KEY:-private}"), "[REDACTED]");
    assert_eq!(
        visible_endpoint("https://example.org/${KEY:-private}"),
        "[REDACTED]"
    );
}

#[test]
fn custom_headers_and_variables_mask_authentication_values() {
    let block = headers_display_block(&[
        "X-Auth: private".into(),
        "X-Custom: Basic private".into(),
        "X-Mode: bEaReR private".into(),
        "X-Locale: en".into(),
    ])
    .unwrap();
    assert!(!block.contains("private"));
    assert!(block.contains(r#""X-Locale": "en""#));
    assert_eq!(redacted("FOO", "  Token\tprivate"), "[REDACTED]");
    assert_eq!(
        redacted("ENDPOINT", "https://u:private@host/path?t=private"),
        "https://host/path"
    );
    let args = [
        "-H",
        "X-Mode: Basic private",
        "--header=X-Mode: Bearer private",
        "Bearer private",
    ];
    assert!(!visible_stdio_args(args.into_iter()).contains("private"));
}

/// Keep the authored host, path, placeholders and trailing slash intact.
pub(super) fn visible_endpoint(raw: &str) -> String {
    if contains_fallback(raw) {
        return "[REDACTED]".into();
    }
    let clean = raw.split(['?', '#']).next().unwrap_or_default();
    if !clean.contains('@') {
        return clean.to_owned();
    }
    let Some((scheme, rest)) = clean.split_once("://") else {
        return "[REDACTED]".into();
    };
    if scheme.contains('@') || rest.starts_with('/') || rest.contains('\\') {
        return "[REDACTED]".into();
    }
    let authority = rest.split('/').next().unwrap_or_default();
    let Some((_, host)) = authority.rsplit_once('@') else {
        return clean.to_owned();
    };
    format!("{scheme}://{host}{}", &rest[authority.len()..])
}

/// The add success line also drops a trailing slash.
fn redact_url_for_display(raw: &str) -> String {
    let mut endpoint = visible_endpoint(raw);
    if endpoint.ends_with('/') {
        endpoint.pop();
    }
    endpoint
}

/// Transport errors can include the complete URL, even when the server's
/// summary and details have already been sanitized.
pub(super) fn redact_diagnostic_urls(message: &str) -> String {
    if contains_fallback(message) {
        return "[REDACTED]".into();
    }
    static URL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\b(?:https?|wss?)://[^\s"']+"#).expect("constant URL pattern")
    });
    URL.replace_all(message, |captures: &regex::Captures<'_>| {
        visible_endpoint(&captures[0])
    })
    .into_owned()
}

/// Read a JSON object from `path`; missing file ⇒ empty object. Errors on
/// malformed JSON or a non-object root.
fn read_json_object(
    path: &std::path::Path,
) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let value: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|e| format!("invalid JSON in {}: {e}", path.display()))?;
            match value {
                serde_json::Value::Object(m) => Ok(m),
                _ => Err(format!("{} is not a JSON object", path.display())),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::Map::new()),
        Err(e) => Err(format!("could not read {}: {e}", path.display())),
    }
}

/// Print the trailing `File modified: <path>[ [project: <cwd>]]` line, matching
/// claude's per-scope format:
///   * local   → `File modified: ~/.lingxi.json [project: <cwd>]`
///   * user    → `File modified: ~/.lingxi.json`
///   * project → `File modified: <cwd>/.mcp.json`
fn print_file_modified(scope: WritableScope, path: &std::path::Path) {
    match scope {
        WritableScope::Local => {
            let cwd = std::env::current_dir()
                .map(|c| c.display().to_string())
                .unwrap_or_else(|_| ".".to_string());
            println!("File modified: {} [project: {}]", path.display(), cwd);
        }
        WritableScope::User | WritableScope::Project => {
            println!("File modified: {}", path.display());
        }
    }
}

#[cfg(test)]
mod transport_summary_tests {

    #[test]
    fn list_summaries_preserve_transport_labels_and_omit_empty_args() {
        for (entry, expected) in [
            (serde_json::json!({"command":"/bin/thing"}), "/bin/thing"),
            (
                serde_json::json!({"command":"echo","args":["hi","there"]}),
                "echo hi there",
            ),
            (
                serde_json::json!({"type":"http","url":"https://x.example/mcp"}),
                "https://x.example/mcp (HTTP)",
            ),
            (
                serde_json::json!({"type":"ws","url":"ws://x.example/mcp"}),
                "ws://x.example/mcp (WS)",
            ),
        ] {
            let cfg = mcp::json_config::build_server_from_json_entry(
                "test",
                &entry,
                super::ConfigScope::Dynamic,
            )
            .unwrap();
            assert_eq!(super::display::Authored::default().summary(&cfg), expected);
        }
    }
}

#[cfg(test)]
mod cli_parser_tests {
    use super::{AddArgs, Sub};
    use clap::{CommandFactory, Parser};

    #[derive(Debug, Parser)]
    #[command(name = "mcp")]
    struct Harness {
        #[command(subcommand)]
        command: Sub,
    }

    #[test]
    fn mcp_remote_add_keeps_oauth_parameters() {
        let parsed = Harness::try_parse_from([
            "mcp",
            "add",
            "--transport",
            "http",
            "--client-id",
            "test-client",
            "--callback-port",
            "8123",
            "demo",
            "https://example.test/mcp",
        ])
        .unwrap();
        let Sub::Add(mut args) = parsed.command else {
            panic!("expected add")
        };
        let value = super::build_add_entry(&args, super::Transport::Http).unwrap();
        assert_eq!(
            value["oauth"],
            serde_json::json!({"clientId":"test-client","callbackPort":8123})
        );
        args.client_secret = true;
        assert!(super::build_add_entry(&args, super::Transport::Http).is_err());
    }

    #[test]
    fn add_env_and_header_are_variadic_per_occurrence() {
        let parsed = Harness::try_parse_from([
            "mcp",
            "add",
            "server",
            "command",
            "--env",
            "A=1",
            "B=2",
            "-e",
            "C=3",
            "--header",
            "X-First: one",
            "Y-Second: two",
            "-H",
            "Z-Third: three",
            "--",
            "--child-flag",
            "arg",
        ])
        .expect("mcp add parser should accept repeated variadic options");

        let Sub::Add(AddArgs {
            env,
            header,
            args,
            transport,
            ..
        }) = parsed.command
        else {
            panic!("expected mcp add");
        };
        assert_eq!(env, vec!["A=1", "B=2", "C=3"]);
        assert_eq!(
            header,
            vec!["X-First: one", "Y-Second: two", "Z-Third: three"]
        );
        assert_eq!(args, vec!["--child-flag", "arg"]);
        assert_eq!(transport, None, "stdio is an implicit transport");
    }

    #[test]
    fn add_help_pins_variadic_placeholders_and_header_copy() {
        let mut command = Harness::command();
        let add = command.find_subcommand_mut("add").expect("add subcommand");
        let help = add.render_help().to_string();
        assert!(help.contains("-e, --env <env>..."), "{help}");
        assert!(help.contains("-H, --header <header>..."), "{help}");
        assert!(help.contains("Set headers for HTTP/SSE servers"), "{help}");

        let add_json = command
            .find_subcommand_mut("add-json")
            .expect("add-json subcommand");
        let add_json_help = add_json.render_help().to_string();
        assert!(
            add_json_help.contains("stdio, SSE, HTTP, or WebSocket"),
            "{:?}",
            add_json_help
        );
    }
}

#[cfg(test)]
mod cli_telemetry_tests {
    use super::{AddArgs, Cli, Sub};
    use crate::exit_codes::RUNTIME_ERROR;
    use std::sync::Arc;
    use telemetry::{AnalyticsBus, AnalyticsSink, AnalyticsValue, InMemorySink};

    fn string_field<'a>(metadata: &'a telemetry::LogEventMetadata, key: &str) -> &'a str {
        match metadata.get(key) {
            Some(AnalyticsValue::String(value)) => value,
            other => panic!("missing string field {key}: {other:?}"),
        }
    }

    fn bool_field(metadata: &telemetry::LogEventMetadata, key: &str) -> bool {
        match metadata.get(key) {
            Some(AnalyticsValue::Bool(value)) => *value,
            other => panic!("missing bool field {key}: {other:?}"),
        }
    }

    #[tokio::test]
    async fn add_event_is_emitted_before_invalid_env_validation() {
        let bus = Arc::new(AnalyticsBus::new());
        let sink = Arc::new(InMemorySink::new());
        bus.attach_sink(sink.clone() as Arc<dyn AnalyticsSink>)
            .await;

        let cli = Cli {
            command: Some(Sub::Add(AddArgs {
                name: "event-probe".into(),
                command_or_url: "command".into(),
                args: Vec::new(),
                callback_port: None,
                client_id: None,
                client_secret: false,
                env: vec!["MISSING_EQUALS".into()],
                header: Vec::new(),
                scope: "local".into(),
                transport: None,
            })),
        };

        let code = super::run_with_shared_analytics_bus(&cli, bus).await;
        assert_eq!(code, RUNTIME_ERROR);

        let events = sink.events().await;
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0].name, telemetry::tengu::mcp::ADD);
        assert_eq!(string_field(&events[0].metadata, "type"), "stdio");
        assert_eq!(string_field(&events[0].metadata, "scope"), "local");
        assert_eq!(string_field(&events[0].metadata, "source"), "command");
        assert_eq!(string_field(&events[0].metadata, "transport"), "stdio");
        assert!(!bool_field(&events[0].metadata, "transportExplicit"));
        assert!(!bool_field(&events[0].metadata, "looksLikeUrl"));
        assert!(!events[0].metadata.contains_key("name"));
        assert!(!events[0].metadata.contains_key("command"));
    }
}

#[cfg(test)]
mod project_discovery_tests {
    /// Project `.mcp.json` discovery walks ANCESTORS, matching the oracle.
    /// This port used to look only at `<cwd>/.mcp.json`, so a user in any
    /// subdirectory of their repo silently got no project servers — verified
    /// against 2.1.220 with a parent/child fixture.

    #[test]
    fn discovery_finds_a_parent_mcp_json() {
        let root = tempfile::tempdir().expect("tempdir");
        let parent = root.path().join("repo");
        let child = parent.join("src").join("deep");
        std::fs::create_dir_all(&child).unwrap();
        let cfg = parent.join(".mcp.json");
        std::fs::write(&cfg, "{}").unwrap();
        assert_eq!(super::nearest_project_mcp_json(&child), cfg);
    }

    #[test]
    fn discovery_prefers_the_nearest_ancestor() {
        let root = tempfile::tempdir().expect("tempdir");
        let outer = root.path().join("outer");
        let inner = outer.join("inner");
        std::fs::create_dir_all(&inner).unwrap();
        std::fs::write(outer.join(".mcp.json"), "{}").unwrap();
        let near = inner.join(".mcp.json");
        std::fs::write(&near, "{}").unwrap();
        assert_eq!(super::nearest_project_mcp_json(&inner), near);
    }

    #[test]
    fn discovery_falls_back_to_cwd_when_no_ancestor_has_one() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().join("a").join("b");
        std::fs::create_dir_all(&dir).unwrap();
        // Keeps "where would a new one be written" unchanged.
        assert_eq!(super::nearest_project_mcp_json(&dir), dir.join(".mcp.json"));
    }

    #[test]
    fn a_directory_named_mcp_json_is_not_a_config() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().join("proj");
        std::fs::create_dir_all(dir.join(".mcp.json")).unwrap();
        // `is_file()`, not `exists()`.
        assert_eq!(super::nearest_project_mcp_json(&dir), dir.join(".mcp.json"));
    }
}

#[cfg(test)]
mod url_redaction_tests {
    use super::redact_url_for_display;

    #[test]
    fn browser_launcher_only_accepts_web_destinations() {
        let url = "https://idp.example/login?client=one&state=two";
        assert_eq!(super::browser_url(url).unwrap().as_str(), url);
        for invalid in [
            "file:///tmp/test",
            "custom:action",
            "https://user:pass@idp.example",
        ] {
            assert!(super::browser_url(invalid).is_none());
        }
    }

    #[test]
    fn strips_userinfo_query_fragment_and_trailing_slash() {
        // Credentials in the URL are redacted on the success line (the STORED
        // value stays raw — only the display is affected).
        assert_eq!(
            redact_url_for_display("https://user:secret@host/mcp?token=abc#frag"),
            "https://host/mcp"
        );
        // Trailing slash is dropped (claude's `kme().replace(/\/$/,"")`).
        assert_eq!(redact_url_for_display("https://host/"), "https://host");
        assert_eq!(redact_url_for_display("https://host"), "https://host");
        // Query/fragment alone are dropped; a non-trailing-slash path is kept.
        assert_eq!(
            redact_url_for_display("http://h:8080/a/b?x=1"),
            "http://h:8080/a/b"
        );
        // userinfo with no path normalizes to just the host.
        assert_eq!(redact_url_for_display("https://u:p@host"), "https://host");
    }

    #[test]
    fn endpoints_and_diagnostics_do_not_echo_credentials() {
        let url = "https://user:secret@host/path/?token=private#fragment";
        assert_eq!(super::visible_endpoint(url), "https://host/path/");
        assert_eq!(
            super::visible_endpoint("wss://host/ws?key=secret"),
            "wss://host/ws"
        );
        assert_eq!(super::visible_endpoint("unknown?key=secret"), "unknown");
        assert_eq!(
            super::redact_diagnostic_urls(&format!("connection error: {url} unavailable")),
            "connection error: https://host/path/ unavailable"
        );
        let bad_input = vec!["Authorization Bearer secret".into()];
        assert!(!super::parse_header_pairs(&bad_input)
            .unwrap_err()
            .contains("secret"));
        assert!(!super::parse_kv_pairs(&bad_input)
            .unwrap_err()
            .contains("secret"));
    }

    #[test]
    fn non_url_input_falls_back_to_raw() {
        // No `://` ⟶ return the raw string unchanged (graceful fallback).
        assert_eq!(redact_url_for_display("not-a-url"), "not-a-url");
    }
}

#[cfg(test)]
mod serve_protocol_tests {
    use super::{
        credential_accounts_for_server, initialize_response, jsonrpc_error,
        jsonrpc_error_with_source_data, source_json, tools_list_response, windows_path_to_wsl,
    };

    #[test]
    fn tools_list_preserves_exact_schema_strings_and_keys_without_private_fields() {
        use lingxi_core::types::utf16_json::Utf16JsonProjection;
        let tool = Utf16JsonProjection::parse(
            r#"{"name":"exact","inputSchema":{"type":"object","properties":{"\ud800":{"description":"\udc00"}}}}"#,
        ).unwrap();
        let frame = tools_list_response(Utf16JsonProjection::from("list-1"), vec![tool]).unwrap();
        assert!(
            frame.contains(r#""\ud800":{"description":"\udc00"}"#),
            "{frame}"
        );
        assert!(!frame.contains("\"strings\""));
        assert!(!frame.contains("\"keys\""));
        let parsed = Utf16JsonProjection::parse(&frame).unwrap();
        assert_eq!(parsed.string_at("/id"), Some("list-1"));
        assert_eq!(parsed.string_at("/result/tools/0/name"), Some("exact"));
    }

    #[test]
    fn initialize_response_is_a_stable_2025_06_18_frame() {
        let encoded = initialize_response(source_json(&serde_json::json!(1)))
            .to_json_string()
            .unwrap();
        assert_eq!(
            encoded,
            format!(
                "{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{{\"tools\":{{\"listChanged\":false}}}},\"serverInfo\":{{\"name\":\"LingXi\",\"version\":\"{}\"}}}}}}",
                env!("CARGO_PKG_VERSION")
            )
        );
    }

    #[test]
    fn protocol_error_preserves_request_id_and_optional_data() {
        let actual = jsonrpc_error(
            lingxi_core::types::utf16_json::Utf16JsonProjection::from("req-7"),
            -32602,
            "bad params",
            Some(serde_json::json!({ "field": "name" })),
        )
        .to_json_string()
        .unwrap();
        let expected = lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
            r#"{"jsonrpc":"2.0","id":"req-7","error":{"code":-32602,"message":"bad params","data":{"field":"name"}}}"#,
        )
        .unwrap()
        .to_json_string()
        .unwrap();
        assert_eq!(actual, expected);
    }

    #[test]
    fn source_error_data_preserves_exact_utf16_units() {
        use lingxi_core::types::utf16_json::Utf16JsonProjection;

        let frame = jsonrpc_error_with_source_data(
            Utf16JsonProjection::from("req-8"),
            -32603,
            "Failed to list tools",
            Some(Utf16JsonProjection::parse(r#"{"detail":"policy-\ud800"}"#).unwrap()),
        );
        assert_eq!(
            frame.string_units("/error/data/detail"),
            Some(
                Utf16JsonProjection::parse(r#""policy-\ud800""#)
                    .unwrap()
                    .string_units("")
                    .unwrap()
            )
        );
    }

    #[test]
    fn mcp_request_and_structured_tool_result_preserve_source_units() {
        use lingxi_core::types::utf16_json::Utf16JsonProjection;

        let request = super::parse_protocol_message(
            r#"{"jsonrpc":"2.0","id":"request-\ud800","method":"tools/call","params":{"name":"echo","arguments":{"text":"argument-\udc00"},"_meta":{"progressToken":"progress-\ud800"}}}"#,
        )
        .unwrap();
        assert_eq!(
            super::source_string_at(&request, "/method").as_deref(),
            Some("tools/call")
        );
        let params = request.subprojection("/params").unwrap();
        let arguments = super::tool_arguments(&params).expect("MCP arguments are an object");
        assert_eq!(
            arguments.string_units("/text"),
            Some("argument-".encode_utf16().chain([0xdc00]).collect())
        );
        let progress = params.subprojection("/_meta/progressToken").unwrap();
        assert_eq!(
            progress.string_units(""),
            Some("progress-".encode_utf16().chain([0xd800]).collect())
        );

        let id = request.subprojection("/id").unwrap();
        let content_blocks = Utf16JsonProjection::parse(
            r#"[{"type":"text","text":"result-\ud800"},{"type":"resource","resource":{"text":"nested-\udc00"}}]"#,
        )
        .unwrap();
        let response = super::tool_result_response(
            id,
            Utf16JsonProjection::from("unused fallback"),
            Some(content_blocks),
            Some(false),
        );
        let encoded = response.to_json_string().unwrap();
        assert!(encoded.contains(r#""id":"request-\ud800""#));
        assert!(encoded.contains(r#""text":"result-\ud800""#));
        assert!(encoded.contains(r#""text":"nested-\udc00""#));
        let round_trip = super::parse_protocol_message(&encoded).unwrap();
        assert_eq!(
            round_trip.string_units("/id"),
            Some("request-".encode_utf16().chain([0xd800]).collect())
        );
        assert_eq!(
            round_trip.string_units("/result/content/0/text"),
            Some("result-".encode_utf16().chain([0xd800]).collect())
        );
        assert_eq!(
            round_trip.string_units("/result/content/1/resource/text"),
            Some("nested-".encode_utf16().chain([0xdc00]).collect())
        );
    }

    #[test]
    fn logout_matches_all_hashed_credentials_for_only_one_server() {
        assert_eq!(
            credential_accounts_for_server(
                vec![
                    "alpha|1111".into(),
                    "beta|2222".into(),
                    "alpha|3333".into(),
                    "alpha".into(),
                ],
                "alpha",
            ),
            vec!["alpha|1111", "alpha|3333", "alpha"]
        );
    }

    #[test]
    fn translates_windows_profile_paths_for_wsl_without_assuming_linux_username() {
        assert_eq!(
            windows_path_to_wsl(r#"C:\Users\Windows User\AppData\Roaming"#).as_deref(),
            Some(std::path::Path::new(
                "/mnt/c/Users/Windows User/AppData/Roaming"
            ))
        );
        assert_eq!(
            windows_path_to_wsl(r#"D:/Profiles/Alice/AppData/Roaming"#).as_deref(),
            Some(std::path::Path::new(
                "/mnt/d/Profiles/Alice/AppData/Roaming"
            ))
        );
        assert!(windows_path_to_wsl("relative/path").is_none());
    }
}

#[cfg(test)]
mod name_validation_tests {
    use super::{is_reserved_mcp_server_name, validate_mcp_server_name};

    #[test]
    fn rejects_invalid_name_chars_with_byte_exact_message() {
        for bad in ["my server", "srv!", "a/b", "dot.name", "caf\u{00e9}"] {
            let err = validate_mcp_server_name(bad).expect_err("invalid name must be rejected");
            assert_eq!(
                err,
                format!(
                    "Invalid name {bad}. Names can only contain letters, numbers, hyphens, and underscores."
                )
            );
        }
    }

    #[test]
    fn accepts_valid_name_chars() {
        for ok in ["srv", "my-server_1", "ABC123", "a", "___", "---"] {
            assert!(
                validate_mcp_server_name(ok).is_ok(),
                "valid name rejected: {ok}"
            );
        }
    }

    #[test]
    fn rejects_reserved_names_with_byte_exact_message() {
        // TS `TEt`: gE / "computer-use" / W2h (Chrome preview/browser) / "workspace".
        // Chrome-preview names carry a space so they're matched via `Bc`-normalized
        // input; `workspace` is matched raw. All are valid-char, so they pass the
        // char check and hit the reserved check.
        for reserved in [
            "claude-in-chrome",
            "computer-use",
            "Claude_Preview",
            "Claude_Browser",
            "workspace",
        ] {
            let err =
                validate_mcp_server_name(reserved).expect_err("reserved name must be rejected");
            assert_eq!(
                err,
                format!("Cannot add MCP server \"{reserved}\": this name is reserved.")
            );
        }
    }

    #[test]
    fn reserved_predicate_matches_via_normalizer_and_raw() {
        // `Bc`-normalized matches (a raw space normalizes to `_`).
        assert!(is_reserved_mcp_server_name("Claude Preview"));
        assert!(is_reserved_mcp_server_name("Claude Browser"));
        assert!(is_reserved_mcp_server_name("computer-use"));
        assert!(is_reserved_mcp_server_name("claude-in-chrome"));
        // `workspace` is the only RAW (un-normalized) match — a decorated variant
        // normalizes differently and is NOT reserved.
        assert!(is_reserved_mcp_server_name("workspace"));
        assert!(!is_reserved_mcp_server_name("workspaces"));
        assert!(!is_reserved_mcp_server_name("my-workspace"));
        // Ordinary names stay allowed.
        assert!(!is_reserved_mcp_server_name("filesystem"));
        assert!(!is_reserved_mcp_server_name("sentry"));
    }
}

#[cfg(test)]
mod pending_approval_tests {
    use super::{
        classify_project_server, diagnostic_row_survives, format_config_diagnostic_row,
        is_pending_project_server, is_rejected_project_server, listed_servers,
        project_server_is_approved, reset_mcpjson_choices_at, reset_mcpjson_choices_with,
        unconnectable_status, ProjectServerState, NOT_CONFIGURED, PENDING_APPROVAL, REJECTED,
    };
    use mcp::connection::{ConfigScope, McpServerConfig};
    use std::collections::HashMap;
    use std::sync::Arc;
    use tempfile::tempdir;

    fn stdio(name: &str, scope: ConfigScope) -> McpServerConfig {
        McpServerConfig {
            name: name.to_string(),
            spec: lingxi_core::host::McpTransportSpec::Stdio {
                command: "srv".into(),
                args: vec![],
                env: HashMap::new(),
            },
            scope,
            disabled: false,
            timeout_ms: None,
            always_load: false,
            discovery_cache: None,
            tools: Vec::new(),
            tool_permissions: std::collections::BTreeMap::new(),
            config_error: None,
            metadata: Default::default(),
        }
    }

    #[test]
    fn oauth_requires_an_enabled_server_and_trusted_approved_project() {
        use lingxi_core::types::SettingsScope;
        let mut policy = mcp::server_gate::McpPolicyContext::default();
        let mut cfg = stdio("repo-srv", ConfigScope::Settings(SettingsScope::Project));
        assert!(!super::may_contact_server(&cfg, &policy, || true));
        policy.enable_all_project_servers = true;
        assert!(!super::may_contact_server(&cfg, &policy, || false));
        assert!(super::may_contact_server(&cfg, &policy, || true));
        policy.rejected_project_servers.push(cfg.name.clone());
        assert!(!super::may_contact_server(&cfg, &policy, || true));
        cfg.scope = ConfigScope::Settings(SettingsScope::User);
        assert!(super::may_contact_server(&cfg, &policy, || false));
        cfg.disabled = true;
        assert!(!super::may_contact_server(&cfg, &policy, || true));
    }

    /// The status string is byte-exact with the binary `SSc` (U+23F8 pause glyph,
    /// backtick-quoted `claude`).
    #[test]
    fn pending_approval_string_is_byte_exact() {
        assert_eq!(
            PENDING_APPROVAL,
            "\u{23F8} Pending approval (run `lingxi-cli` here and approve when asked)"
        );
        // The leading glyph is the PAUSE symbol, not e.g. a play/stop glyph.
        assert!(PENDING_APPROVAL.starts_with('\u{23F8}'));
    }

    /// An unapproved PROJECT `.mcp.json` server (name in the pending set) is
    /// pending — shown as Pending approval and never spawned.
    #[test]
    fn unapproved_project_server_is_pending() {
        let cfg = stdio(
            "repo-srv",
            ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
        );
        let pending = vec!["repo-srv".to_string()];
        assert!(is_pending_project_server(&cfg, &pending));
    }

    /// An APPROVED project server (not in the pending set) is NOT pending — it
    /// is listed/health-checked normally (lingxi shows its transport summary).
    #[test]
    fn approved_project_server_is_not_pending() {
        let cfg = stdio(
            "repo-srv",
            ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
        );
        let pending: Vec<String> = vec![]; // approved ⇒ absent from pending
        assert!(!is_pending_project_server(&cfg, &pending));
    }

    /// A project server is approved when explicitly enabled OR when
    /// `enableAllProjectMcpServers` is on; `disabledMcpjsonServers` always wins.
    #[test]
    fn approval_predicate_matches_claude_rule() {
        // Explicitly enabled.
        assert!(project_server_is_approved("s", false, &["s".into()], &[]));
        // enable-all.
        assert!(project_server_is_approved("s", true, &[], &[]));
        // Disabled overrides enable-all (explicit rejection wins).
        assert!(!project_server_is_approved(
            "s",
            true,
            &["s".into()],
            &["s".into()]
        ));
        // Neither enabled nor enable-all ⇒ not approved.
        assert!(!project_server_is_approved(
            "s",
            false,
            &["other".into()],
            &[]
        ));
    }

    /// TRUST-RESET: after `mcp reset-project-choices` clears every choice
    /// (empty enabled, empty disabled, enable_all=false), a previously-approved
    /// project server reverts to NOT-approved → pending, so `mcp list`/`get`
    /// once again show it as Pending approval and never spawn it.
    #[test]
    fn reset_project_choices_reverts_approved_server_to_pending() {
        // Before reset: enabled ⇒ approved.
        assert!(project_server_is_approved(
            "repo-srv",
            false,
            &["repo-srv".into()],
            &[]
        ));
        // After reset: all choices cleared ⇒ not approved (pending).
        assert!(!project_server_is_approved("repo-srv", false, &[], &[]));
        // And the loaded project server would now be flagged pending.
        let cfg = stdio(
            "repo-srv",
            ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
        );
        assert!(is_pending_project_server(&cfg, &["repo-srv".to_string()]));
    }

    #[test]
    fn reset_mcpjson_choices_full_success_reports_pending_disclosure() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(
            &global_path,
            serde_json::json!({
                "projects": {
                    project_key.clone(): {
                        "enabledMcpjsonServers": ["a"],
                        "disabledMcpjsonServers": ["b"],
                        "enableAllProjectMcpServers": true,
                        "other": 7
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let local_path = project_dir.join(".lingxi").join("settings.local.json");
        std::fs::write(
            &local_path,
            serde_json::json!({
                "enabledMcpjsonServers": ["c"],
                "disabledMcpjsonServers": ["d"],
                "enableAllProjectMcpServers": true,
                "theme": "dark"
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            project_dir.join(".mcp.json"),
            serde_json::json!({"mcpServers":{"repo-srv":{"type":"stdio","command":"srv"}}})
                .to_string(),
        )
        .unwrap();
        let config_home = dir.path().join(".lingxi");

        let outcome =
            reset_mcpjson_choices_at(&global_path, &project_key, &project_dir, &config_home)
                .expect("reset");
        assert_eq!(
            outcome.render_lines(),
            vec![
                "Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.".to_string(),
                "You will be prompted for approval next time you start LingXi.".to_string(),
            ]
        );

        let global = migrations::global_config::get_project_config(&global_path, &project_key)
            .expect("global project config");
        assert_eq!(global.get("other"), Some(&serde_json::json!(7)));
        assert!(!global.contains_key("enabledMcpjsonServers"));
        assert!(!global.contains_key("disabledMcpjsonServers"));
        assert!(!global.contains_key("enableAllProjectMcpServers"));

        let local =
            migrations::settings_update::read_settings_map(&local_path).expect("local settings");
        assert_eq!(local.get("theme"), Some(&serde_json::json!("dark")));
        assert!(!local.contains_key("enabledMcpjsonServers"));
        assert!(!local.contains_key("disabledMcpjsonServers"));
        assert!(!local.contains_key("enableAllProjectMcpServers"));
    }

    #[test]
    fn reset_mcpjson_choices_without_project_servers_has_no_disclosure_line() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(
            &global_path,
            serde_json::json!({
                "projects": {
                    project_key.clone(): {
                        "enabledMcpjsonServers": ["stale"],
                        "disabledMcpjsonServers": ["rejected"],
                        "enableAllProjectMcpServers": true,
                        "other": 7
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let config_home = dir.path().join(".lingxi");

        let outcome =
            reset_mcpjson_choices_at(&global_path, &project_key, &project_dir, &config_home)
                .expect("reset");
        assert_eq!(
            outcome.render_lines(),
            vec![
                "Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.".to_string(),
            ]
        );

        let global = migrations::global_config::get_project_config(&global_path, &project_key)
            .expect("global project config");
        assert!(!global.contains_key("enabledMcpjsonServers"));
        assert!(!global.contains_key("disabledMcpjsonServers"));
        assert!(!global.contains_key("enableAllProjectMcpServers"));
        assert!(
            !project_dir
                .join(".lingxi")
                .join("settings.local.json")
                .exists(),
            "reset must not create an empty local settings file"
        );
    }

    #[test]
    fn reset_mcpjson_choices_reports_nothing_changed_on_global_failure() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(
            &global_path,
            serde_json::json!({
                "projects": {
                    project_key.clone(): {
                        "enabledMcpjsonServers": ["a"],
                        "other": 7
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let local_path = project_dir.join(".lingxi").join("settings.local.json");
        std::fs::write(
            &local_path,
            serde_json::json!({
                "enabledMcpjsonServers": ["c"],
                "theme": "dark"
            })
            .to_string(),
        )
        .unwrap();

        let error = reset_mcpjson_choices_with(
            &global_path,
            &project_key,
            &project_dir,
            &dir.path().join(".lingxi"),
            || Err("global write failed".to_string()),
            |_| panic!("local clear must not run after a global failure"),
        )
        .expect_err("global failure should stop before local rewrite");
        assert_eq!(
            error,
            "Error: Failed to reset project choices: legacy approvals in ~/.lingxi.json could not be cleared (is the file writable?). Nothing was changed."
        );

        let global = migrations::global_config::get_project_config(&global_path, &project_key)
            .expect("global project config");
        assert_eq!(
            global.get("enabledMcpjsonServers"),
            Some(&serde_json::json!(["a"]))
        );
        let local =
            migrations::settings_update::read_settings_map(&local_path).expect("local settings");
        assert_eq!(local.get("theme"), Some(&serde_json::json!("dark")));
        assert_eq!(
            local.get("enabledMcpjsonServers"),
            Some(&serde_json::json!(["c"]))
        );
    }

    #[test]
    fn reset_mcpjson_choices_reports_failure_for_malformed_local_settings() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(
            &global_path,
            serde_json::json!({
                "projects": {
                    project_key.clone(): {
                        "enabledMcpjsonServers": ["a"],
                        "other": 7
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let local_path = project_dir.join(".lingxi").join("settings.local.json");
        std::fs::write(&local_path, "{ broken").unwrap();
        std::fs::write(
            project_dir.join(".mcp.json"),
            serde_json::json!({"mcpServers":{"repo-srv":{"type":"stdio","command":"srv"}}})
                .to_string(),
        )
        .unwrap();

        let error = reset_mcpjson_choices_at(
            &global_path,
            &project_key,
            &project_dir,
            &dir.path().join(".lingxi"),
        )
        .expect_err("malformed local settings must fail after the legacy clear");
        assert_eq!(
            error,
            format!(
                "Error: Failed to reset project choices: Invalid JSON syntax in settings file at {} (legacy approvals in ~/.lingxi.json were cleared; local settings were not)",
                local_path.display()
            )
        );

        let global = migrations::global_config::get_project_config(&global_path, &project_key)
            .expect("global project config");
        assert!(!global.contains_key("enabledMcpjsonServers"));
        assert_eq!(std::fs::read_to_string(&local_path).unwrap(), "{ broken");
    }

    #[test]
    fn reset_mcpjson_choices_reports_failure_for_local_write_failure() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(
            &global_path,
            serde_json::json!({
                "projects": {
                    project_key.clone(): {
                        "disabledMcpjsonServers": ["repo-srv"]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            project_dir.join(".mcp.json"),
            serde_json::json!({"mcpServers":{"repo-srv":{"type":"stdio","command":"srv"}}})
                .to_string(),
        )
        .unwrap();
        std::fs::write(
            project_dir.join(".lingxi").join("settings.local.json"),
            serde_json::json!({"disabledMcpjsonServers":["repo-srv"]}).to_string(),
        )
        .unwrap();

        let error = reset_mcpjson_choices_with(
            &global_path,
            &project_key,
            &project_dir,
            &dir.path().join(".lingxi"),
            || super::clear_legacy_project_mcpjson_choices(&global_path, &project_key),
            |_| Err("Failed to write settings.local.json".to_string()),
        )
        .expect_err("local write failure must return a non-success outcome");
        assert_eq!(
            error,
            "Error: Failed to reset project choices: Failed to write settings.local.json (legacy approvals in ~/.lingxi.json were cleared; local settings were not)"
        );

        let global = migrations::global_config::get_project_config(&global_path, &project_key)
            .expect("global project config");
        assert!(!global.contains_key("disabledMcpjsonServers"));
    }

    #[test]
    fn reset_mcpjson_choices_malformed_project_config_has_no_disclosure_line() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(
            &global_path,
            serde_json::json!({
                "projects": {
                    project_key.clone(): {
                        "enabledMcpjsonServers": ["broken"]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(project_dir.join(".mcp.json"), "{ broken").unwrap();

        let outcome = reset_mcpjson_choices_at(
            &global_path,
            &project_key,
            &project_dir,
            &dir.path().join(".lingxi"),
        )
        .expect("reset");
        assert_eq!(
            outcome.render_lines(),
            vec!["Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.".to_string()]
        );
    }

    #[test]
    fn reset_mcpjson_choices_invalid_or_bare_project_entries_do_not_prompt() {
        for project_config in [
            serde_json::json!({"mcpServers":{"broken":{}}}),
            serde_json::json!({"bare":{"type":"stdio","command":"srv"}}),
            serde_json::json!({"mcpServers":{"computer-use":{"type":"stdio","command":"srv"}}}),
        ] {
            let dir = tempdir().expect("tempdir");
            let project_dir = dir.path().join("repo");
            std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
            let global_path = dir.path().join(".lingxi.json");
            let project_key = migrations::global_config::project_path_for_config(&project_dir);
            std::fs::write(&global_path, "{}").unwrap();
            std::fs::write(project_dir.join(".mcp.json"), project_config.to_string()).unwrap();

            let outcome = reset_mcpjson_choices_at(
                &global_path,
                &project_key,
                &project_dir,
                &dir.path().join(".lingxi"),
            )
            .expect("reset");
            assert_eq!(
                outcome.render_lines(),
                vec!["Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.".to_string()]
            );
        }
    }

    #[test]
    fn reset_mcpjson_choices_reports_only_connectable_retained_approvals() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(
            &global_path,
            serde_json::json!({
                "projects": {
                    project_key.clone(): {
                        "disabledMcpServers": ["m"]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            project_dir.join(".mcp.json"),
            serde_json::json!({
                "mcpServers": {
                    "z": {"type":"stdio","command":"z"},
                    "a": {"type":"stdio","command":"a"},
                    "pending": {"type":"stdio","command":"pending"},
                    "m": {"type":"stdio","command":"m"},
                    "n": {"type":"stdio","command":"n"}
                }
            })
            .to_string(),
        )
        .unwrap();
        let config_home = dir.path().join(".lingxi");
        std::fs::create_dir_all(&config_home).unwrap();
        std::fs::write(
            config_home.join("settings.json"),
            serde_json::json!({
                "enabledMcpjsonServers": ["m", "z", "n"],
                "disabledMcpjsonServers": ["a"]
            })
            .to_string(),
        )
        .unwrap();

        let outcome =
            reset_mcpjson_choices_at(&global_path, &project_key, &project_dir, &config_home)
                .expect("reset");
        assert_eq!(
            outcome.render_lines(),
            vec![
                "Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.".to_string(),
                "2 servers (z, n) are still approved by other settings and will connect automatically without prompting.".to_string(),
                "1 server (a) remains rejected by other settings and will not prompt.".to_string(),
                "You will be prompted for approval next time you start LingXi.".to_string(),
            ]
        );
    }

    #[test]
    fn reset_mcpjson_choices_reports_settings_errors_blocking_pending_prompt() {
        let dir = tempdir().expect("tempdir");
        let project_dir = dir.path().join("repo");
        std::fs::create_dir_all(project_dir.join(".lingxi")).unwrap();
        let global_path = dir.path().join(".lingxi.json");
        let project_key = migrations::global_config::project_path_for_config(&project_dir);
        std::fs::write(&global_path, "{}").unwrap();
        std::fs::write(
            project_dir.join(".mcp.json"),
            serde_json::json!({"mcpServers":{"repo-srv":{"type":"stdio","command":"srv"}}})
                .to_string(),
        )
        .unwrap();
        let config_home = dir.path().join(".lingxi");
        std::fs::create_dir_all(&config_home).unwrap();
        std::fs::write(config_home.join("settings.json"), "{ broken").unwrap();

        let outcome =
            reset_mcpjson_choices_at(&global_path, &project_key, &project_dir, &config_home)
                .expect("reset");
        assert_eq!(
            outcome.render_lines(),
            vec![
                "Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.".to_string(),
                "Settings errors are currently blocking the approval prompt — run `lingxi-cli doctor` to list them, fix them, then restart LingXi to be prompted.".to_string(),
            ]
        );
    }

    /// SECURITY NEIGHBOR: a same-named USER or LOCAL server (which take
    /// precedence in the loaded view and never require approval) must NOT be
    /// mislabelled pending — even if a project `.mcp.json` server of that name
    /// is pending, the overriding user/local server is fully shown.
    #[test]
    fn same_named_user_or_local_server_is_never_pending() {
        let pending = vec!["srv".to_string()];
        for scope in [
            ConfigScope::Settings(lingxi_core::types::SettingsScope::User),
            ConfigScope::Settings(lingxi_core::types::SettingsScope::Local),
        ] {
            let cfg = stdio("srv", scope);
            assert!(
                !is_pending_project_server(&cfg, &pending),
                "{scope:?} server must not be treated as pending"
            );
        }
    }

    /// The rejected status string is byte-exact with the binary `fJy` —
    /// `${qe.cross} Rejected (see disabledMcpjsonServers in settings)` with
    /// `qe.cross` = U+2718 (HEAVY BALLOT X, same glyph as Failed to connect).
    #[test]
    fn rejected_string_is_byte_exact() {
        assert_eq!(
            REJECTED,
            "\u{2718} Rejected (see disabledMcpjsonServers in settings)"
        );
        // And the UNCONFIGURED status (`yEp`'s `Qee` branch).
        assert_eq!(NOT_CONFIGURED, "- Not configured");
    }

    /// `zar` vs `configError`: only a BLANK url with no `configError` is
    /// `- Not configured`. A url that expanded to empty is tagged
    /// `configErrorReason:"url_invalid"` ⇒ `INVALID_CONFIG`, which `Qee`
    /// rejects, so `yEp` reports `✘ Failed to connect` and carries the
    /// configError as the issue (`RSp`, `INVALID_CONFIG ∈ CSp`).
    #[test]
    fn unconnectable_status_splits_unconfigured_from_invalid_config() {
        const CONFIG_ERROR: &str = "'url' \"${VAR:-}\" expanded to an empty string. Set the referenced environment variable, or update the server's config and reconnect.";

        let http = |url: &str| lingxi_core::host::McpTransportSpec::Http {
            url: url.to_string(),
            headers: lingxi_core::host::McpHeaders::default(),
            headers_helper: None,
            oauth: None,
        };

        // `zar`: blank url, no configError.
        let mut blank = stdio(
            "blank",
            ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
        );
        blank.spec = http("   ");
        assert_eq!(
            unconnectable_status(&blank),
            Some(("- Not configured", None))
        );

        // configError: the failed branch WITH the issue text.
        let mut broken = stdio(
            "broken",
            ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
        );
        broken.spec = http("${VAR:-}");
        broken.config_error = Some(CONFIG_ERROR.to_string());
        assert_eq!(
            unconnectable_status(&broken),
            Some(("\u{2718} Failed to connect", Some(CONFIG_ERROR))),
            "url_invalid is INVALID_CONFIG — never `- Not configured`, and the issue must survive"
        );

        // A healthy server has to be dialed to know.
        assert_eq!(
            unconnectable_status(&stdio(
                "ok",
                ConfigScope::Settings(lingxi_core::types::SettingsScope::User)
            )),
            None
        );
    }

    /// `mcp list` decides its empty state on the map `afe` actually built:
    /// rejected project servers are gone before `Object.keys(t).length === 0`
    /// runs, so a workspace whose ONLY server is rejected prints the
    /// "No MCP servers configured" empty state, not an empty health check.
    #[test]
    fn rejected_only_workspace_is_empty_for_list() {
        let rejected = vec!["repo-srv".to_string()];
        assert!(
            listed_servers(
                vec![stdio(
                    "repo-srv",
                    ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)
                )],
                &rejected
            )
            .is_empty(),
            "a rejected project server never enters the list-path server map"
        );
        // A same-named USER server never requires approval and is kept.
        assert_eq!(
            listed_servers(
                vec![stdio(
                    "repo-srv",
                    ConfigScope::Settings(lingxi_core::types::SettingsScope::User)
                )],
                &rejected
            )
            .len(),
            1
        );
        // Non-rejected servers survive alongside a rejected one.
        let kept = listed_servers(
            vec![
                stdio(
                    "repo-srv",
                    ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
                ),
                stdio(
                    "other",
                    ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
                ),
            ],
            &rejected,
        );
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].name, "other");
    }

    /// `vSp`'s `i` term: with a managed MCP config active (or the `mcp` slot
    /// locked) every WARNING row from a non-enterprise scope is dropped before
    /// the later-scope-override check — fatal rows are never suppressed.
    #[test]
    fn enterprise_or_locked_suppresses_only_warning_rows() {
        use mcp::config_diagnostics::{McpConfigSeverity, McpConfigWarning};

        let row = |severity, server: Option<&str>| McpConfigWarning {
            scope: ConfigScope::Settings(lingxi_core::types::SettingsScope::User),
            severity,
            server_name: server.map(ToString::to_string),
            path: String::new(),
            message: "boom".into(),
            suggestion: None,
            file: None,
        };

        let warn = row(McpConfigSeverity::Warning, Some("docs"));
        let anonymous = row(McpConfigSeverity::Warning, None);
        let fatal = row(McpConfigSeverity::Fatal, None);

        // Unsuppressed: both warning shapes print (no later scope defines `docs`).
        assert!(diagnostic_row_survives(&warn, false, &[], &[]));
        assert!(diagnostic_row_survives(&anonymous, false, &[], &[]));
        // Suppressed: every warning goes, INCLUDING one with no server name.
        assert!(!diagnostic_row_survives(&warn, true, &[], &[]));
        assert!(!diagnostic_row_survives(&anonymous, true, &[], &[]));
        // Fatal rows survive either way (`severity !== "warning"` returns early).
        assert!(diagnostic_row_survives(&fatal, true, &[], &[]));
        // The override half still applies when nothing is suppressed.
        assert!(!diagnostic_row_survives(
            &warn,
            false,
            &[],
            &["docs".to_string()]
        ));
    }

    #[test]
    fn config_diagnostic_rows_use_tree_guides_and_full_path() {
        use mcp::config_diagnostics::{McpConfigSeverity, McpConfigWarning};

        let warning = McpConfigWarning {
            scope: ConfigScope::Settings(lingxi_core::types::SettingsScope::Project),
            severity: McpConfigSeverity::Warning,
            server_name: Some("docs".into()),
            path: "mcpServers.docs".into(),
            message: "Skipped — invalid MCP server config for \"docs\": url: expected string, received undefined".into(),
            suggestion: None,
            file: None,
        };

        assert_eq!(
            format_config_diagnostic_row(&warning, false),
            " ├ [Warning] [docs] mcpServers.docs: Skipped — invalid MCP server config for \"docs\": url: expected string, received undefined"
        );
        assert_eq!(
            format_config_diagnostic_row(&warning, true),
            " └ [Warning] [docs] mcpServers.docs: Skipped — invalid MCP server config for \"docs\": url: expected string, received undefined"
        );
    }

    /// `SZr` three-way classification: disabled always wins (rejected, even
    /// against enable-all AND an explicit enable), enabled/enable-all is
    /// approved, everything else is pending.
    #[test]
    fn classifier_matches_szr() {
        // Rejected: in disabled, regardless of the other knobs.
        assert_eq!(
            classify_project_server("s", true, &["s".into()], &["s".into()]),
            ProjectServerState::Rejected
        );
        // Approved: explicitly enabled, or enable-all.
        assert_eq!(
            classify_project_server("s", false, &["s".into()], &[]),
            ProjectServerState::Approved
        );
        assert_eq!(
            classify_project_server("s", true, &[], &[]),
            ProjectServerState::Approved
        );
        // Pending: no choice recorded.
        assert_eq!(
            classify_project_server("s", false, &[], &[]),
            ProjectServerState::Pending
        );
    }

    /// A REJECTED project server is distinct from a pending one: `mcp list`
    /// omits it entirely and `mcp get` shows the Rejected status. Same
    /// scope guard as pending — a same-named user/local server is never
    /// suppressed.
    #[test]
    fn rejected_project_server_scope_guard() {
        let rejected = vec!["srv".to_string()];
        assert!(is_rejected_project_server(
            &stdio(
                "srv",
                ConfigScope::Settings(lingxi_core::types::SettingsScope::Project)
            ),
            &rejected
        ));
        for scope in [
            ConfigScope::Settings(lingxi_core::types::SettingsScope::User),
            ConfigScope::Settings(lingxi_core::types::SettingsScope::Local),
        ] {
            assert!(
                !is_rejected_project_server(&stdio("srv", scope), &rejected),
                "{scope:?} server must not be treated as rejected"
            );
        }
    }

    /// A server carrying a parse-time `configError` (url expanded to empty)
    /// reports `- Not configured` and must never be dialed: the registry
    /// connect path short-circuits to a Connection error holding the
    /// configError text.
    #[tokio::test]
    async fn config_error_server_is_not_dialed() {
        let mut cfg = stdio(
            "broken",
            ConfigScope::Settings(lingxi_core::types::SettingsScope::User),
        );
        cfg.config_error = Some(
            "'url' \"${X}\" expanded to an empty string. Set the referenced \
             environment variable, or update the server's config and reconnect."
                .to_string(),
        );
        let transport: std::sync::Arc<dyn lingxi_core::host::McpTransport> =
            std::sync::Arc::new(platform_posix::PosixMcpTransport::new());
        let registry = mcp::McpRegistry::new(transport);
        let err = registry.connect(cfg.clone()).await.unwrap_err();
        assert_eq!(
            err.to_string(),
            format!("connection failed: {}", cfg.config_error.unwrap())
        );
    }

    #[tokio::test]
    async fn mcp_serve_start_event_emits_once_after_successful_runtime_init() {
        let bus = Arc::new(telemetry::AnalyticsBus::new());
        let sink = Arc::new(telemetry::InMemorySink::new());
        bus.attach_sink(sink.clone() as Arc<dyn telemetry::AnalyticsSink>)
            .await;

        super::emit_mcp_start_after_runtime_init(Some(&bus)).await;

        let events = sink.events().await;
        assert_eq!(events.len(), 1, "exactly one startup event");
        assert_eq!(events[0].name, telemetry::tengu::mcp::START);
        assert!(matches!(
            events[0].metadata.get("transport"),
            Some(telemetry::AnalyticsValue::String(s)) if s == "stdio"
        ));
    }

    #[tokio::test]
    async fn mcp_serve_start_event_is_not_emitted_without_a_runtime_bus() {
        let bus = Arc::new(telemetry::AnalyticsBus::new());
        let sink = Arc::new(telemetry::InMemorySink::new());
        bus.attach_sink(sink.clone() as Arc<dyn telemetry::AnalyticsSink>)
            .await;

        super::emit_mcp_start_after_runtime_init(None).await;

        assert!(
            sink.events().await.is_empty(),
            "failed runtime init must not emit tengu_mcp_start"
        );
    }
}
