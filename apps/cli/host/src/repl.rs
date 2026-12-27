//! REPL entry point — wraps `repl_loop::step` in a real `tokio::io::stdin`
//! / `tokio::io::stderr` driver and emits lifecycle telemetry.
//!
//! See plan `docs/superpowers/plans/2026-05-25-m5-13-repl-mode.md` Task 5.

use crate::argv::Argv;
use crate::exit_codes;
use crate::repl_loop::{
    step_with_notifications_and_unknown_fallback, PolicyHelperRuntimeFailureSignal,
    SkillBatchTurnFn, StepOutcome, TaskNotificationWake, UnknownSlashFallbackTurnFn,
};
use crate::sigint::SigintSource;
use futures::future::BoxFuture;
use harness_runtime::headless::output::{JsonSink, OutputSink, PlainSink};
use harness_runtime::headless::output_adapter::SinkAdapter;
use lingxi_core::host::task_registry::TaskRegistryHandle;
use lingxi_core::host::{OrchestratorHandle, OutputStream};
use lingxi_core::types::utf16_json::Utf16JsonProjection;
use lingxi_core::types::SessionId;
use orchestrator::{OrchestratorError, TurnOutcome};
use std::io::IsTerminal;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{
    stderr, stdin, AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader, Stdin,
};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

struct ReplTaskWake {
    loop_host: Arc<crate::loop_wakeup::CliLoopHost>,
    queue: Arc<msgqueue::MessageQueueManager>,
    orchestrator: Arc<orchestrator::ConversationOrchestrator>,
    registry: Arc<dyn TaskRegistryHandle>,
}

#[async_trait::async_trait]
impl TaskNotificationWake for ReplTaskWake {
    async fn send_human_task_message(
        &self,
        task_id: &str,
        message: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) -> Result<(), String> {
        if !self.orchestrator.workspace_trusted().await {
            return Err("Trust this workspace before messaging a task".into());
        }
        self.registry
            .send_human_task_message(task_id, message)
            .await
            .map_err(|error| error.to_string())
    }
    async fn user_interrupt(&self) {
        harness_runtime::desktop::loop_tools::cancel_dynamic_loop_on_user_abort(
            &self.loop_host.scheduler,
        )
        .await;
    }
    async fn wait(&self) {
        // Subscribe before checking; a completion already pending at prompt
        // entry must wake just as reliably as a later revision.
        let mut revision = self.registry.subscribe_task_notifications();
        loop {
            if self.queue.has_main_thread_commands().await
                || self.registry.has_pending_task_notifications_for(None).await
            {
                return;
            }
            if let Some(watch) = &mut revision {
                tokio::select! {
                    result = watch.changed() => { if result.is_err() { revision = None; } },
                    _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {},
                }
            } else {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    }
    async fn run(&self, cancel: CancellationToken) -> Result<TurnOutcome, OrchestratorError> {
        self.loop_host.refresh_session().await;
        self.queue.register_active_turn(cancel.clone()).await;
        let result = if let Some(command) = self
            .queue
            .dequeue_filtered(|c| {
                c.source == msgqueue::QueueSource::Cron || c.uuid.starts_with("goal-retry-")
            })
            .await
        {
            let raw = command
                .text_projection()
                .cloned()
                .unwrap_or_else(|| "".into());
            let resolved = if command.uuid.starts_with("goal-retry-") {
                Ok(Some(raw.clone()))
            } else if command.uuid.starts_with("loop-wakeup-") {
                self.loop_host.begin(Some(&raw), false)
            } else {
                self.loop_host.resolve_scheduled(&raw).map(Some)
            };
            match resolved {
                Ok(prompt) => {
                    self.orchestrator
                        .run_queued_prompt_batch(
                            vec![orchestrator::QueuedPromptInput {
                                images: Vec::new(),
                                goal_retry_id: command
                                    .uuid
                                    .starts_with("goal-retry-")
                                    .then(|| command.uuid.clone()),
                                text: prompt.unwrap_or_else(|| raw.clone()),
                                is_meta: true,
                                turn_companion: false,
                                skill_identity: None,
                                prompt_ingress_kind: Some(orchestrator::PromptIngressKind::Other),
                                skip_model_query: false,
                                message_origin: None,
                                prompt_source: None,
                                sdk_content_is_json_string: None,
                                trailing_history_rows: Vec::new(),
                                mod_origin: Some(if command.uuid.starts_with("goal-retry-") {
                                    serde_json::json!({"kind":"auto-continuation"})
                                } else {
                                    serde_json::json!({"kind":"scheduled-trigger"})
                                }),
                                message_id: None,
                                pending_prompt_identity: None,
                                transcript_row_token: None,
                                queue_priority: Some("later".into()),
                                scheduled_task_id: command.scheduled_task_id.clone(),
                                scheduled_fire_id: command.scheduled_fire_id.clone(),
                            }],
                            cancel.clone(),
                        )
                        .await
                }
                Err(error) => Err(OrchestratorError::Internal(error.to_string())),
            }
        } else {
            let _ = self.loop_host.begin(None, false);
            self.orchestrator
                .run_task_notification_rewake(self.registry.as_ref(), cancel.clone())
                .await
        };
        self.loop_host.finish(&cancel).await;
        self.queue.clear_active_turn().await;
        result
    }
}

/// Return false only when an interactive user explicitly stays or a handoff
/// fails. EOF cannot answer a dialog, so it follows the explicit stop path.
async fn confirm_repl_exit<R: AsyncBufRead + Send + Unpin + ?Sized>(
    reader: &Arc<Mutex<R>>,
    handle: &dyn OrchestratorHandle,
    registry: &dyn TaskRegistryHandle,
    sink: &dyn OutputSink,
    interactive: bool,
) -> bool {
    let tasks = registry.list(Default::default()).await.unwrap_or_default();
    let live: Vec<_> = tasks
        .iter()
        .filter(|task| {
            matches!(
                task.status.as_str(),
                "running" | "pending" | "paused" | "queued"
            ) || task.is_parked
        })
        .collect();
    if live.is_empty() {
        return true;
    }
    if interactive {
        let handoff = handle.can_background_conversation_on_exit().await;
        let descriptions = live
            .iter()
            .map(|task| format!("  {}", task.description.string_at("").unwrap_or_default()))
            .collect::<Vec<_>>()
            .join("\n");
        sink.text(&format!("Background work is running\nThe following will stop when you exit:\n{descriptions}\n1. Exit and stop tasks\n{}3. Stay\n", if handoff { "2. Move to background and exit\n" } else { "" })).await;
        let mut reply = String::new();
        let read = reader.lock().await.read_line(&mut reply).await;
        if matches!(read, Ok(n) if n > 0) {
            match reply.trim() {
                "1" => {}
                "2" if handoff => {
                    let snapshot = lingxi_core::host::BackgroundingSnapshot::Idle {
                        queued_commands: Vec::new(),
                        draft: String::new(),
                        boundary_id: uuid::Uuid::new_v4(),
                    };
                    match handle.background_conversation(snapshot).await {
                        Ok(receipt) => {
                            let receipt = receipt.string_at("").unwrap_or_default();
                            sink.text(&format!(
                                "{receipt}\nLocal tasks that could not be moved will be stopped.\n"
                            ))
                            .await
                        }
                        Err(error) => {
                            sink.error("background", &error.to_string()).await;
                            return false;
                        }
                    }
                }
                _ => return false,
            }
        }
    }
    // Handoff may disown adopted tasks, so refresh before stopping the rest.
    if let Ok(tasks) = registry.list(Default::default()).await {
        for task in tasks.into_iter().filter(|task| {
            matches!(
                task.status.as_str(),
                "running" | "pending" | "paused" | "queued"
            ) || task.is_parked
        }) {
            let _ = registry.mark_notified(&task.task_id).await;
            if let Err(error) = registry.kill_with_reason(&task.task_id, "user").await {
                sink.error("task_shutdown", &error.to_string()).await;
            }
        }
    }
    true
}

/// Pure decision: should the REPL surface an interactive permission prompt?
///
/// `true` only when stdin is a TTY AND we are not in `--print` mode. The REPL
/// is never `print` (that path is `Mode::Print`), but the rule is kept explicit
/// + testable so the gate is never injected for a piped/CI session.
fn should_prompt_interactively(is_tty: bool, print: bool) -> bool {
    is_tty && !print
}

fn configure_repl_permissions(
    cfg: &mut harness_runtime::desktop::DesktopConfig,
    argv: &Argv,
    is_tty: bool,
) -> bool {
    let can_prompt =
        should_prompt_interactively(is_tty, argv.print) && !argv.permission_prompts_none();
    // Piped commands are input, never authorization for a pending request.
    if !can_prompt {
        cfg.deny_unresolved_ask = true;
    }
    can_prompt
}

/// Outcome of the startup trust gate.
///
/// `Proceed` ⇒ build the runtime + enter the loop (today's behavior).
/// `Decline` ⇒ exit BEFORE building the runtime, with claude-code's
/// "No, exit" exit code (`exit_codes::RUNTIME_ERROR` = 1, see below).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrustOutcome {
    Proceed,
    Decline,
}

/// Byte-locked startup trust-dialog prompt for the stdio gate path.
///
/// Transcribes claude-code's `TrustDialog` (`components/TrustDialog/
/// TrustDialog.tsx:206-263`) literal copy faithfully to a flat stderr
/// `[y/N]` prompt. The Ink `PermissionDialog`/`Box`/`Select`/`Link` chrome
/// cannot render through the gate's single-line `read_line` path, so the
/// surrounding layout (newlines, the inlined Security-guide URL since stdio
/// has no clickable `Link`, the `[y/N]` answer line modeled on
/// `format_prompt_tool_use`) is the faithful flat adaptation — but every
/// SENTENCE / LABEL / TITLE string is byte-locked to the TS:
///   - title         `TrustDialog.tsx:257` `title="Accessing workspace:"`
///   - cwd (bold)    `:207` `<Text bold>{getFsImplementation().cwd()}</Text>`
///   - safety check  `:208` "Quick safety check: …review what's in this folder first."
///   - capabilities  `:209` "Claude Code'll be able to read, edit, and execute files here."
///   - security link `:220` "Security guide" → https://code.claude.com/docs/en/security
///   - options       `:228,231` "Yes, I trust this folder" / "No, exit"
fn format_trust_prompt(cwd: &Path) -> String {
    format!(
        "Accessing workspace:\n\n{cwd}\n\nQuick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.\nLingXi'll be able to read, edit, and execute files here.\n\nSecurity guide: https://code.claude.com/docs/en/security\n\n  Yes, I trust this folder\n  No, exit\n[y/N] ",
        cwd = tui::raw_screen::display_path(cwd)
    )
}

/// Parse a single line of trust-dialog input: accept iff `y`/`yes`
/// (case-insensitive, trimmed). Everything else — `n`/`no`, empty (just
/// Enter), garbage — declines. This mirrors the permission gate's
/// trim+lowercase classification (`prompting_gate.rs:120-130`), but the
/// default here is DENY (the `[y/N]` capital N + claude-code's "No, exit"
/// being the safe default selection): an empty line / EOF declines.
fn parse_trust_input(line: &str) -> bool {
    matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

/// REPL startup trust GATE (design doc §2; parity
/// `components/TrustDialog/TrustDialog.tsx` + `screens/REPL.tsx` startup).
///
/// claude-code shows the trust dialog BEFORE any tool/hook/plugin can run; a
/// running session is therefore always trusted (decline exits). This is the
/// stdio-REPL analogue: prompt over the SHARED stdin reader + stderr, BEFORE
/// the runtime is built and the loop entered.
///
/// Gating (matches the dialog's skip/exit logic):
/// - Non-interactive (non-TTY / `--print`) ⇒ `Proceed`, NO prompt, NO byte
///   consumed — byte-identical to today (the dialog is interactive-only;
///   `checkHasTrustDialogAccepted` short-circuits headless via the same
///   `should_prompt_interactively` seam used for the permission gate).
/// - No resolvable global config path OR already-accepted
///   (`check_has_trust_dialog_accepted`, parent-walk) ⇒ `Proceed`, NO prompt
///   (`TrustDialog.tsx:199-202`: `if (hasTrustDialogAccepted) { onDone() }`).
/// - Otherwise prompt; `y`/`yes` ⇒ `mark_trust_dialog_accepted` (best-effort,
///   the "Yes, I trust this folder" branch `TrustDialog.tsx:177` →
///   `saveCurrentProjectConfig({ hasTrustDialogAccepted: true })`) then
///   `Proceed`; `n`/`no`/empty/EOF ⇒ `Decline` (the "No, exit" branch
///   `TrustDialog.tsx:158-160` → `gracefulShutdownSync(1)`).
///
/// The read locks the SAME `Arc<Mutex<BufReader<Stdin>>>` the loop later uses,
/// sequentially BEFORE the loop, so there is zero stdin contention.
async fn trust_gate(
    reader: &Arc<Mutex<dyn AsyncBufRead + Send + Unpin>>,
    stderr_sink: &Arc<Mutex<dyn AsyncWrite + Send + Unpin>>,
    is_tty: bool,
    print: bool,
    config_path: Option<&Path>,
    cwd: &Path,
) -> TrustOutcome {
    // Non-interactive ⇒ proceed exactly as today, no prompt, no byte consumed.
    if !should_prompt_interactively(is_tty, print) {
        return TrustOutcome::Proceed;
    }
    // No config path to persist/consult, or already trusted (parent-walk) ⇒
    // proceed without prompting (no byte consumed).
    let Some(cfg_path) = config_path else {
        return TrustOutcome::Proceed;
    };
    if migrations::global_config::check_has_trust_dialog_accepted(cfg_path, cwd) {
        return TrustOutcome::Proceed;
    }

    // Render the byte-locked dialog to stderr.
    {
        let prompt = format_trust_prompt(cwd);
        let mut err = stderr_sink.lock().await;
        if err.write_all(prompt.as_bytes()).await.is_err() || err.flush().await.is_err() {
            // Cannot render the dialog ⇒ fail-safe to DECLINE (never silently
            // trust an unprompted directory).
            return TrustOutcome::Decline;
        }
    }

    // Read ONE line off the shared reader.
    let mut line = String::new();
    let n = {
        let mut guard = reader.lock().await;
        (guard.read_line(&mut line).await).unwrap_or_default()
    };
    if n == 0 {
        // EOF / read error ⇒ decline (claude-code "No, exit" default).
        return TrustOutcome::Decline;
    }
    if parse_trust_input(&line) {
        // "Yes, I trust this folder" → record acceptance via the shared accept
        // branch (`TrustDialog.tsx:162,174-177`): SESSION-ONLY in-memory when
        // `cwd == $HOME`, else persisted to disk best-effort.
        migrations::global_config::record_trust_accept(cfg_path, cwd);
        TrustOutcome::Proceed
    } else {
        TrustOutcome::Decline
    }
}

/// Map a REPL `ended_via` discriminator to the claude-code `SessionEnd`
/// `reason` (`ExitReason`) string fired at teardown.
///
/// Byte-faithful to claude-code: `/exit`, `/quit`, Ctrl+C (double-press), and
/// Ctrl+D all funnel through the unified `handleExit` →
/// `exit.tsx`/`ExitFlow.tsx` → `gracefulShutdown(0, 'prompt_input_exit')`
/// (`commands/exit/exit.tsx:30`, `components/ExitFlow.tsx:26` — the exit.tsx
/// comment is explicit: "Covers /exit, /quit, ctrl+c, ctrl+d"). So every clean
/// user-initiated REPL exit emits `ExitReason = "prompt_input_exit"`. The
/// `"other"` `ExitReason` (`gracefulShutdown`'s default, `coreTypes.ts:55`
/// `EXIT_REASONS`) is reserved for error / signal / non-user-initiated
/// shutdowns (sandbox failure, SSH drop, unhandled rejection), none of which
/// correspond to a clean `StepOutcome` exit path — so all three of our
/// `ended_via` values map to `prompt_input_exit`.
fn session_end_reason(ended_via: &str) -> &'static str {
    match ended_via {
        // Ctrl+D (EOF), `/exit`/`/quit`, and double-Ctrl+C all route through
        // claude-code's `handleExit` → `gracefulShutdown(0, "prompt_input_exit")`.
        "eof" | "exit_command" | "double_sigint" => "prompt_input_exit",
        // Defensive default mirrors `gracefulShutdown`'s `ExitReason = "other"`
        // fallback for any non-user-initiated teardown.
        _ => "other",
    }
}

/// REPL entry point.  Builds the runtime, runs the prompt loop, emits
/// `tengu_repl_session_started` / `tengu_repl_session_ended` telemetry.
pub async fn run_repl(argv: &Argv) -> i32 {
    run_repl_with_resume(argv, None, None, None, None).await
}

pub(crate) async fn run_repl_resumed(
    argv: &Argv,
    session_id: uuid::Uuid,
    transcript_path: std::path::PathBuf,
    published_branch: Option<crate::init::PublishedBranchSource>,
) -> i32 {
    run_repl_with_resume(
        argv,
        Some(session_id),
        Some(transcript_path),
        published_branch,
        None,
    )
    .await
}

pub(crate) async fn run_repl_resumed_with_stdin(
    argv: &Argv,
    session_id: uuid::Uuid,
    transcript_path: std::path::PathBuf,
    published_branch: Option<crate::init::PublishedBranchSource>,
    reader: BufReader<Stdin>,
) -> i32 {
    run_repl_with_resume(
        argv,
        Some(session_id),
        Some(transcript_path),
        published_branch,
        Some(reader),
    )
    .await
}

async fn run_repl_with_resume(
    argv: &Argv,
    resume_session_id: Option<uuid::Uuid>,
    transcript_path: Option<std::path::PathBuf>,
    published_branch: Option<crate::init::PublishedBranchSource>,
    existing_stdin: Option<BufReader<Stdin>>,
) -> i32 {
    // Build the output sink first — it is constructor-injected into the
    // orchestrator via `build_runtime`.
    let sink: Arc<dyn OutputSink> = if argv.json {
        Arc::new(JsonSink::new(
            SessionId::new(),
            crate::headless_host::process_stdout(),
        ))
    } else {
        Arc::new(PlainSink::new(
            crate::headless_host::process_stdout(),
            crate::headless_host::process_stderr(),
        ))
    };
    let adapter: Arc<dyn OutputStream> = Arc::new(SinkAdapter::new(sink.clone()));

    // ONE shared `BufReader<Stdin>` over fd 0, used by BOTH the REPL prompt loop
    // (`step`) and — on the interactive TTY path — the injected
    // `InteractivePromptingGate`. A single buffer means type-ahead bytes are
    // never stranded behind a second `BufReader`, and only one
    // `tokio::io::stdin()` exists (no double blocking-reader-thread race).
    let stdin_reader: Arc<Mutex<BufReader<Stdin>>> = Arc::new(Mutex::new(
        existing_stdin.unwrap_or_else(|| BufReader::new(stdin())),
    ));

    // (trust dialog) Startup trust GATE — parity `screens/REPL.tsx` +
    // `components/TrustDialog/TrustDialog.tsx`: before ANY tool/hook/plugin can
    // run (i.e. before the runtime is built and the loop entered), show the
    // one-time trust dialog for an un-trusted directory. Decline ⇒ exit with
    // claude-code's "No, exit" code (`gracefulShutdownSync(1)`,
    // `TrustDialog.tsx:158-160`) WITHOUT building the runtime. Accept persists
    // `hasTrustDialogAccepted` and proceeds (so the runtime is built — and any
    // tool/hook/plugin reached — only after this gate clears). Non-TTY /
    // `--print` / already-accepted ⇒ no
    // prompt, byte-identical to today. The read shares the SAME `stdin_reader`
    // the loop uses below — sequential, before the loop, so no contention.
    let trust_stderr: Arc<Mutex<dyn AsyncWrite + Send + Unpin>> = Arc::new(Mutex::new(stderr()));
    let trust_reader: Arc<Mutex<dyn AsyncBufRead + Send + Unpin>> = stdin_reader.clone();
    let trust_cwd = match published_branch.as_ref() {
        Some(source) => match crate::init::selected_resume_workspace(source) {
            Ok(cwd) => cwd,
            Err(error) => {
                eprintln!("lingxi-cli: resume workspace failed: {error}");
                return exit_codes::RUNTIME_ERROR;
            }
        },
        None if resume_session_id.is_some() => {
            eprintln!("lingxi-cli: selected resume source is unavailable");
            return exit_codes::RUNTIME_ERROR;
        }
        None => std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from(".")),
    };
    let (permission_mode, notice) = if resume_session_id.is_some() {
        crate::permission_settings::resolve_permission_mode_at(argv, &trust_cwd)
    } else {
        crate::resolve_permission_mode(argv)
    };
    if resume_session_id.is_some() {
        if let Err(error) =
            crate::permission_settings::enforce_permission_mode_safety(argv, permission_mode).await
        {
            eprintln!("{error}");
            return exit_codes::RUNTIME_ERROR;
        }
        if let Some(notice) = notice {
            eprintln!("{notice}");
        }
    }
    let trust_cfg = migrations::global_config::global_config_path();
    if trust_gate(
        &trust_reader,
        &trust_stderr,
        std::io::stdin().is_terminal(),
        argv.print,
        trust_cfg.as_deref(),
        &trust_cwd,
    )
    .await
        == TrustOutcome::Decline
    {
        // "No, exit" → `gracefulShutdownSync(1)` (`TrustDialog.tsx:159`,
        // `gracefulShutdown.ts:347` sets `process.exitCode = 1`). Exit BEFORE
        // building the runtime.
        return exit_codes::RUNTIME_ERROR;
    }

    if let Some(source) = published_branch.as_ref() {
        if !matches!(crate::init::selected_resume_workspace(source), Ok(ref cwd) if cwd == &trust_cwd)
        {
            eprintln!("lingxi-cli: resume workspace changed after approval");
            return exit_codes::RUNTIME_ERROR;
        }
    }
    let mut cfg = if resume_session_id.is_some() {
        crate::init::resolve_resumed_desktop_config_at(argv, permission_mode, trust_cwd)
    } else {
        crate::init::resolve_desktop_config(argv, permission_mode)
    };
    let captured = if let Some(session_id) = resume_session_id {
        cfg.session_id_override = Some(session_id.to_string());
        cfg.session_transcript_path = transcript_path;
        if let Some(published) = published_branch {
            if let Err(error) =
                crate::init::install_published_branch(&mut cfg, session_id, published)
            {
                eprintln!("lingxi-cli: resume capture failed: {error}");
                return exit_codes::RUNTIME_ERROR;
            }
        }
        cfg.permission_mode_cli_explicit = argv.permission_mode.is_some()
            || argv.dangerously_skip_permissions
            || crate::permission_mode_preference::load(argv).is_some();
        match crate::init::capture_tui_resume(
            &mut cfg,
            session_id,
            Some(lingxi_core::host::session_context::ConversationMode::Code),
        )
        .await
        {
            Ok(captured) => {
                if cfg.initial_effort.is_none() {
                    cfg.initial_effort =
                        orchestrator::runtime_metadata_from_messages(&captured.messages).effort;
                }
                Some(captured)
            }
            Err(error) => {
                eprintln!("lingxi-cli: resume capture failed: {error}");
                return exit_codes::RUNTIME_ERROR;
            }
        }
    } else {
        None
    };
    if configure_repl_permissions(&mut cfg, argv, std::io::stdin().is_terminal()) {
        let shared: Arc<Mutex<dyn AsyncBufRead + Send + Unpin>> = stdin_reader.clone();
        let gate =
            permission::InteractivePromptingGate::new(shared, Arc::new(Mutex::new(stderr())));
        cfg.injected_permission_gate =
            Some(Arc::new(gate) as Arc<dyn permission::gate::PermissionGate>);
    }
    let runtime = crate::init::build_cli_runtime_from_config(cfg, adapter, argv).await;
    let runtime = match runtime {
        Ok(r) => r,
        Err(e) => {
            eprintln!("lingxi-cli: {e}");
            return exit_codes::RUNTIME_ERROR;
        }
    };
    crate::init::auto_connect_ide_if_requested(argv, &runtime).await;
    if let Some(captured) = captured {
        if let Err(error) = orchestrator::replay_deferred_tools_after_resume(
            &runtime.orchestrator,
            orchestrator::deferred_tool_replays_from_messages(&captured.entries),
        )
        .await
        {
            eprintln!("lingxi-cli: resume deferred tools failed: {error}");
            return exit_codes::RUNTIME_ERROR;
        }
    }

    // Retrieve the session id for telemetry via the OrchestratorHandle trait.
    let handle: Arc<dyn OrchestratorHandle> = runtime.orchestrator.clone();
    let session_id = handle.current_session_id().await;
    let started = Instant::now();
    let mut turn_count: u32 = 0;

    tracing::info!(
        event = telemetry::tengu::orchestrator::REPL_SESSION_STARTED,
        session_id = %session_id,
        started_at = %format!("{:.0}", jiff::Timestamp::now()),
    );

    let sigint = SigintSource::spawn();
    let mut err_writer = stderr();

    let orch = runtime.orchestrator.clone();

    // hooks (runtime lifecycle): idle-prompt `Notification` wiring (parity
    // `screens/REPL.tsx:3930-3940`). Resolve the cheap registration gate ONCE
    // at startup — when no `Notification` hook subscribes, the notifier's timer
    // is gated off (`arm_timer() == None`) so the repl input loop never arms a
    // useless timer (mirrors the `ConfigChange` watcher gate in harness-runtime::desktop).
    // The concrete `Arc<ConversationOrchestrator>` is required for
    // `fire_notification` (the `OrchestratorHandle` trait does not expose it),
    // and it is in scope here exactly like the `SessionEnd` fire below.
    let notif_armed = orch.has_notification_hook().await;
    // AG-3 (2.1.269): hand the notifier the task registry so a session with
    // background agents still running does not announce "waiting for your
    // input" — it is waiting on its own work, not on the user.
    let idle_notifier =
        crate::idle_notify::OrchestratorIdleNotifier::new(orch.clone(), notif_armed)
            .with_task_registry(runtime.task_registry.clone());

    let loop_queue = Arc::new(msgqueue::MessageQueueManager::new());
    let (loop_tx, mut loop_rx) = tui_core::orchestrator_bridge::turn_channel();
    let loop_sink = sink.clone();
    let loop_output = tokio::spawn(async move {
        // The channel carries the whole `TurnEvent` enum. A refutable pattern in
        // the `while let` would end the pump on the FIRST non-matching variant,
        // silently dropping every later wakeup/expiry notice; ignore what this
        // surface does not render instead.
        while let Some(event) = loop_rx.recv().await {
            if let tui::TurnEvent::SystemNotice { body, .. } = event {
                loop_sink.text(&format!("{}\n", body.display())).await;
            }
        }
    });
    let loop_host = crate::loop_wakeup::CliLoopHost::bind(
        &runtime,
        loop_queue.clone(),
        loop_tx,
        orchestrator::prompt::mid_turn_input::CancelReasonFlag::new(),
    )
    .await;
    orch.set_mid_turn_input(Arc::new(ReplGoalQueue(loop_queue.clone())));
    let task_wake = ReplTaskWake {
        loop_host: loop_host.clone(),
        queue: loop_queue.clone(),
        orchestrator: orch.clone(),
        registry: runtime.task_registry.clone(),
    };
    let ended_via;
    let exit_code;
    loop {
        let unknown_fallback_catalog = runtime.dispatcher.headless_command_catalog().await;
        let orch_for_turn = orch.clone();
        let turn_loop_host = loop_host.clone();
        let turn_loop_queue = loop_queue.clone();
        let run_turn_fn =
            move |prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
                  token: CancellationToken|
                  -> BoxFuture<'static, Result<TurnOutcome, OrchestratorError>> {
                let o = orch_for_turn.clone();
                let host = turn_loop_host.clone();
                let queue = turn_loop_queue.clone();
                Box::pin(async move {
                    host.refresh_session().await;
                    let _ = host.begin(None, true);
                    queue.register_active_turn(token.clone()).await;
                    let result = crate::telemetry_host::with_request_span(
                        "repl",
                        orchestrator::native_user_message_source::with_source(
                            orchestrator::native_user_message_source::human(),
                            o.run_turn_with_cancel(&prompt, token.clone()),
                        ),
                    )
                    .await;
                    host.finish(&token).await;
                    queue.clear_active_turn().await;
                    result
                })
            };

        let skill_batch_orch = orch.clone();
        let skill_batch_host = loop_host.clone();
        let skill_batch_queue = loop_queue.clone();
        let skill_batch_fn: SkillBatchTurnFn = Arc::new(move |inputs, token| {
            let o = skill_batch_orch.clone();
            let host = skill_batch_host.clone();
            let queue = skill_batch_queue.clone();
            Box::pin(async move {
                host.refresh_session().await;
                let _ = host.begin(None, true);
                queue.register_active_turn(token.clone()).await;
                let result = crate::telemetry_host::with_request_span(
                    "repl",
                    orchestrator::native_user_message_source::with_source(
                        orchestrator::native_user_message_source::human(),
                        orchestrator::mod_prompt_origin::with_origin(
                            serde_json::json!({"kind":"composer"}),
                            o.run_queued_prompt_batch(inputs, token.clone()),
                        ),
                    ),
                )
                .await;
                host.finish(&token).await;
                queue.clear_active_turn().await;
                result
            })
        });

        let fallback_orch = orch.clone();
        let fallback_host = loop_host.clone();
        let fallback_queue = loop_queue.clone();
        let fallback_catalog = unknown_fallback_catalog.clone();
        let unknown_fallback_turn_fn: UnknownSlashFallbackTurnFn =
            Arc::new(move |prompt, command_name, suggestion, token| {
                let o = fallback_orch.clone();
                let host = fallback_host.clone();
                let queue = fallback_queue.clone();
                let catalog = fallback_catalog.clone();
                Box::pin(async move {
                    let (request_context, transcript_attachment) =
                        crate::repl_loop::unknown_command_fallback_context(
                            &command_name,
                            suggestion.as_ref(),
                            &catalog,
                        );
                    host.refresh_session().await;
                    let _ = host.begin(None, true);
                    queue.register_active_turn(token.clone()).await;
                    let result = crate::telemetry_host::with_request_span(
                        "repl",
                        orchestrator::native_user_message_source::with_source(
                            orchestrator::native_user_message_source::human(),
                            o.run_turn_with_request_context(
                                prompt,
                                request_context,
                                Some(transcript_attachment),
                                token.clone(),
                            ),
                        ),
                    )
                    .await;
                    host.finish(&token).await;
                    queue.clear_active_turn().await;
                    result
                })
            });

        let outcome = step_with_notifications_and_unknown_fallback(
            stdin_reader.clone() as Arc<Mutex<dyn AsyncBufRead + Send + Unpin>>,
            &mut err_writer,
            &runtime.dispatcher,
            handle.clone(),
            sink.clone(),
            &sigint,
            Some(&idle_notifier),
            Some(&task_wake),
            Some(skill_batch_fn),
            Some(Box::new(PolicyHelperRuntimeFailureSignal::new(
                runtime.policy_helper_refusal.clone(),
                runtime.policy_helper_semantic_worker_failure.clone(),
            ))),
            &unknown_fallback_turn_fn,
            run_turn_fn,
        )
        .await;

        if !matches!(
            outcome,
            StepOutcome::PolicyHelperRefusal | StepOutcome::PolicySemanticWorkerFailure
        ) {
            loop_host.refresh_session().await;
            turn_count += 1;
        }
        if outcome != StepOutcome::Continue
            && !matches!(
                outcome,
                StepOutcome::PolicyHelperRefusal | StepOutcome::PolicySemanticWorkerFailure
            )
            && !confirm_repl_exit(
                &stdin_reader,
                handle.as_ref(),
                runtime.task_registry.as_ref(),
                sink.as_ref(),
                std::io::stdin().is_terminal() && outcome != StepOutcome::Eof,
            )
            .await
        {
            continue;
        }
        match outcome {
            StepOutcome::Continue => continue,
            StepOutcome::Eof => {
                ended_via = "eof";
                exit_code = exit_codes::SUCCESS;
                break;
            }
            StepOutcome::DoubleSigintExit => {
                ended_via = "double_sigint";
                exit_code = exit_codes::SIGINT;
                break;
            }
            StepOutcome::PolicyHelperRefusal => {
                ended_via = "policy_helper_refusal";
                exit_code = exit_codes::RUNTIME_ERROR;
                break;
            }
            StepOutcome::PolicySemanticWorkerFailure => {
                ended_via = "policy_semantic_worker_failure";
                exit_code = exit_codes::RUNTIME_ERROR;
                break;
            }
            StepOutcome::ExitCommand { undispatched } => {
                // `/exit` and `/quit` are recognised before dispatch so the
                // host can be offered stay/stop/handoff while `should_exit` is
                // still unset, which means the handler never ran and its locked
                // literal was never printed. Print it here — after the
                // confirmation, because a user who chooses "Stay" has not
                // exited and must not be told they did.
                if let Some(input) = undispatched {
                    sink.command_output(&input, command_api::builtins::exit::EXIT_DISPLAY)
                        .await;
                }
                ended_via = "exit_command";
                exit_code = exit_codes::SUCCESS;
                break;
            }
        }
    }

    loop_host.shutdown().await;
    loop_output.abort();

    // hooks (session lifecycle): fire `SessionEnd` at the CLI session-end seam,
    // mirroring how `harness_runtime::desktop::build` fires `fire_session_start("startup")`
    // at boot. `orch` is the CONCRETE `Arc<ConversationOrchestrator>` (the
    // `OrchestratorHandle` trait does NOT expose `fire_session_end`), so we fire
    // here where the concrete type is still in scope, AFTER the repl loop breaks.
    // Best-effort, like `fire_session_start`: a failing SessionEnd hook never
    // breaks shutdown (the helper discards each hook aggregate). The `reason` is
    // the byte-faithful claude-code `ExitReason` for this exit path.
    orch.fire_session_end(session_end_reason(ended_via)).await;

    tracing::info!(
        event = telemetry::tengu::orchestrator::REPL_SESSION_ENDED,
        session_id = %session_id,
        duration_secs = started.elapsed().as_secs(),
        turn_count = turn_count,
        ended_via = ended_via,
    );

    finish_repl_lifecycle(&runtime, sink.as_ref(), exit_code).await
}

async fn finish_repl_lifecycle(
    runtime: &crate::init::Runtime,
    sink: &dyn OutputSink,
    exit_code: i32,
) -> i32 {
    let semantic_worker_failure_at_exit = runtime.policy_helper_semantic_worker_failure.current();
    runtime.orchestrator.request_exit().await;
    let shutdown = runtime.session_lifecycle.shutdown_and_drain().await;
    for error in &shutdown.errors {
        sink.error("session_shutdown", error).await;
    }
    if let Some(refusal) = runtime.policy_helper_refusal.current() {
        if let Some(diagnostic) = refusal.diagnostic() {
            sink.source_error("policy_helper", diagnostic).await;
        } else {
            sink.error("policy_helper", &refusal.to_string()).await;
        }
        return exit_codes::RUNTIME_ERROR;
    }
    if let Some(failure) = semantic_worker_failure_at_exit
        .or_else(|| runtime.policy_helper_semantic_worker_failure.current())
    {
        sink.error("policy_semantic_worker", &failure.to_string())
            .await;
        return exit_codes::RUNTIME_ERROR;
    }
    if exit_code == exit_codes::SUCCESS && (!shutdown.complete || !shutdown.errors.is_empty()) {
        exit_codes::RUNTIME_ERROR
    } else {
        exit_code
    }
}

struct ReplGoalQueue(Arc<msgqueue::MessageQueueManager>);
#[async_trait::async_trait]
impl orchestrator::prompt::mid_turn_input::MidTurnInputSource for ReplGoalQueue {
    fn supports_goal_retries(&self) -> bool {
        true
    }
    async fn has_queued_goal_work(&self) -> bool {
        self.0.has_main_thread_commands().await
    }
    async fn enqueue_goal_retry(
        &self,
        id: String,
        body: Utf16JsonProjection,
        cancel: CancellationToken,
    ) {
        self.0.enqueue_goal_retry(id, body, cancel).await;
    }
    async fn take_mid_turn_input(&self) -> Option<Utf16JsonProjection> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{
        format_trust_prompt, parse_trust_input, session_end_reason, should_prompt_interactively,
        trust_gate, TrustOutcome,
    };
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use tokio::io::{duplex, AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
    use tokio::sync::Mutex;

    /// Interactive prompting is enabled ONLY for a TTY that is not in `--print`
    /// mode. A non-TTY (piped/CI) or a print session never injects the gate.
    #[test]
    fn should_prompt_interactively_truth_table() {
        assert!(
            should_prompt_interactively(true, false),
            "TTY + not print → prompt interactively"
        );
        assert!(
            !should_prompt_interactively(false, false),
            "non-TTY → never prompt"
        );
        assert!(
            !should_prompt_interactively(true, true),
            "print mode → never prompt"
        );
    }

    #[test]
    fn noninteractive_repl_denies_unresolved_asks() {
        for (tty, target, prompt) in [
            (true, None, true),
            (true, Some("none"), false),
            (false, None, false),
            (false, Some("none"), false),
        ] {
            let argv = super::Argv {
                permission_prompts: target.map(str::to_owned),
                ..Default::default()
            };
            let mut cfg = harness_runtime::desktop::DesktopConfig::default();
            assert_eq!(
                super::configure_repl_permissions(&mut cfg, &argv, tty),
                prompt
            );
            if !prompt {
                assert!(cfg.deny_unresolved_ask);
            }
        }
    }

    /// Every clean REPL `StepOutcome` exit path (`eof` = Ctrl+D,
    /// `exit_command` = `/exit`/`/quit`, `double_sigint` = double-Ctrl+C) maps
    /// to the claude-code `ExitReason` `"prompt_input_exit"`, because all three
    /// funnel through claude-code's unified `handleExit` →
    /// `gracefulShutdown(0, "prompt_input_exit")` (`commands/exit/exit.tsx:30`,
    /// `components/ExitFlow.tsx:26`).
    #[test]
    fn clean_exit_paths_map_to_prompt_input_exit() {
        assert_eq!(session_end_reason("eof"), "prompt_input_exit");
        assert_eq!(session_end_reason("exit_command"), "prompt_input_exit");
        assert_eq!(session_end_reason("double_sigint"), "prompt_input_exit");
    }

    /// Any unrecognised discriminator falls back to `gracefulShutdown`'s default
    /// `ExitReason = "other"` (`utils/gracefulShutdown.ts:393`).
    #[test]
    fn unknown_reason_falls_back_to_other() {
        assert_eq!(session_end_reason("something_else"), "other");
        assert_eq!(session_end_reason(""), "other");
    }

    // ---- startup trust GATE (design doc §2) ----

    /// A scripted shared `BufReader` over a `duplex` end, upcast to the same
    /// `Arc<Mutex<dyn AsyncBufRead>>` trait object the production loop hands the
    /// gate. Returns the reader and a sink draining the gate's stderr writes.
    fn scripted_reader(bytes: &[u8]) -> Arc<Mutex<dyn AsyncBufRead + Send + Unpin>> {
        let (mut writer, client) = duplex(1024);
        let bytes = bytes.to_vec();
        tokio::spawn(async move {
            let _ = writer.write_all(&bytes).await;
            // drop(writer) on task end closes the pipe ⇒ EOF after the bytes.
        });
        Arc::new(Mutex::new(BufReader::new(client)))
    }

    fn null_stderr() -> Arc<Mutex<dyn AsyncWrite + Send + Unpin>> {
        let (out_end, _drain) = duplex(4096);
        // Keep the drain alive for the test's lifetime by leaking it — the
        // gate only ever writes a few hundred bytes which fit the 4096 buffer.
        std::mem::forget(_drain);
        Arc::new(Mutex::new(out_end))
    }

    /// A temp `~/.lingxi.json` config path + an un-trusted cwd, isolated from
    /// the real home via a unique tempdir (no `env_lock` needed: we pass the
    /// path explicitly to the gate, never reading `HOME`).
    fn temp_cfg_and_cwd() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg = dir.path().join(".lingxi.json");
        // A real, canonicalizable cwd inside the tempdir.
        let cwd = dir.path().join("project");
        std::fs::create_dir_all(&cwd).expect("mkdir cwd");
        (dir, cfg, cwd)
    }

    /// not-accepted + scripted `"y\n"` ⇒ marks accepted AND proceeds.
    #[tokio::test]
    async fn not_accepted_scripted_y_marks_and_proceeds() {
        let (_dir, cfg, cwd) = temp_cfg_and_cwd();
        assert!(
            !migrations::global_config::check_has_trust_dialog_accepted(&cfg, &cwd),
            "precondition: not yet trusted"
        );
        let reader = scripted_reader(b"y\n");
        let outcome = trust_gate(&reader, &null_stderr(), true, false, Some(&cfg), &cwd).await;
        assert_eq!(outcome, TrustOutcome::Proceed);
        assert!(
            migrations::global_config::check_has_trust_dialog_accepted(&cfg, &cwd),
            "y must persist hasTrustDialogAccepted"
        );
    }

    /// scripted `"n\n"` ⇒ declines, store NOT marked (caller returns
    /// RUNTIME_ERROR without building the runtime).
    #[tokio::test]
    async fn scripted_n_declines_without_mark() {
        let (_dir, cfg, cwd) = temp_cfg_and_cwd();
        let reader = scripted_reader(b"n\n");
        let outcome = trust_gate(&reader, &null_stderr(), true, false, Some(&cfg), &cwd).await;
        assert_eq!(outcome, TrustOutcome::Decline);
        assert!(
            !migrations::global_config::check_has_trust_dialog_accepted(&cfg, &cwd),
            "decline must NOT persist trust"
        );
    }

    /// EOF (empty/closed reader, `read_line` returns 0) ⇒ decline, no mark.
    #[tokio::test]
    async fn eof_declines_without_mark() {
        let (_dir, cfg, cwd) = temp_cfg_and_cwd();
        let reader = scripted_reader(b"");
        let outcome = trust_gate(&reader, &null_stderr(), true, false, Some(&cfg), &cwd).await;
        assert_eq!(outcome, TrustOutcome::Decline);
        assert!(!migrations::global_config::check_has_trust_dialog_accepted(
            &cfg, &cwd
        ));
    }

    /// Empty line (just Enter) ⇒ decline (deny-default `[y/N]`), no mark.
    #[tokio::test]
    async fn empty_line_declines() {
        let (_dir, cfg, cwd) = temp_cfg_and_cwd();
        let reader = scripted_reader(b"\n");
        let outcome = trust_gate(&reader, &null_stderr(), true, false, Some(&cfg), &cwd).await;
        assert_eq!(outcome, TrustOutcome::Decline);
        assert!(!migrations::global_config::check_has_trust_dialog_accepted(
            &cfg, &cwd
        ));
    }

    /// Already-accepted ⇒ proceed with NO byte consumed (a follow-up line is
    /// still readable off the SAME shared reader — proves no prompt happened).
    #[tokio::test]
    async fn already_accepted_no_byte_consumed() {
        let (_dir, cfg, cwd) = temp_cfg_and_cwd();
        migrations::global_config::mark_trust_dialog_accepted(&cfg, &cwd).expect("pre-mark");
        let reader = scripted_reader(b"keep\n");
        let outcome = trust_gate(&reader, &null_stderr(), true, false, Some(&cfg), &cwd).await;
        assert_eq!(outcome, TrustOutcome::Proceed);
        let mut follow = String::new();
        let mut guard = reader.lock().await;
        let n = guard.read_line(&mut follow).await.unwrap();
        assert_eq!(n, "keep\n".len(), "no byte should have been consumed");
        assert_eq!(follow, "keep\n");
    }

    /// Non-TTY ⇒ proceed, no prompt, no byte consumed, store untouched.
    #[tokio::test]
    async fn non_tty_proceeds_no_prompt() {
        let (_dir, cfg, cwd) = temp_cfg_and_cwd();
        let reader = scripted_reader(b"keep\n");
        let outcome = trust_gate(&reader, &null_stderr(), false, false, Some(&cfg), &cwd).await;
        assert_eq!(outcome, TrustOutcome::Proceed);
        assert!(!migrations::global_config::check_has_trust_dialog_accepted(
            &cfg, &cwd
        ));
        let mut follow = String::new();
        let mut guard = reader.lock().await;
        let n = guard.read_line(&mut follow).await.unwrap();
        assert_eq!(n, "keep\n".len());
        assert_eq!(follow, "keep\n");
    }

    /// `--print` (even on a TTY) ⇒ proceed, no prompt, no byte consumed.
    #[tokio::test]
    async fn print_mode_proceeds() {
        let (_dir, cfg, cwd) = temp_cfg_and_cwd();
        let reader = scripted_reader(b"keep\n");
        let outcome = trust_gate(&reader, &null_stderr(), true, true, Some(&cfg), &cwd).await;
        assert_eq!(outcome, TrustOutcome::Proceed);
        let mut follow = String::new();
        let mut guard = reader.lock().await;
        let n = guard.read_line(&mut follow).await.unwrap();
        assert_eq!(n, "keep\n".len());
    }

    /// No resolvable config path ⇒ proceed, no prompt, no byte consumed.
    #[tokio::test]
    async fn no_config_path_proceeds() {
        let reader = scripted_reader(b"keep\n");
        let outcome = trust_gate(
            &reader,
            &null_stderr(),
            true,
            false,
            None,
            Path::new("/tmp"),
        )
        .await;
        assert_eq!(outcome, TrustOutcome::Proceed);
        let mut follow = String::new();
        let mut guard = reader.lock().await;
        let n = guard.read_line(&mut follow).await.unwrap();
        assert_eq!(n, "keep\n".len());
    }

    #[test]
    fn trust_prompt_escapes_terminal_controls_in_workspace_names() {
        let text = format_trust_prompt(Path::new("/project/\x1b[2J\n\u{202e}abc"));
        assert!(!text.contains(['\x1b', '\u{202e}']));
        assert!(text.contains(r"[2J\n"));
        assert_eq!(
            text.lines().count(),
            format_trust_prompt(Path::new("/")).lines().count()
        );
    }

    /// The flat trust prompt is byte-locked to claude-code's `TrustDialog`
    /// copy (title / safety-check / capabilities / security-link / option
    /// labels), with the cwd interpolated.
    #[test]
    fn format_trust_prompt_byte_locked() {
        let s = format_trust_prompt(Path::new("/home/dev/project"));
        assert_eq!(
            s.as_bytes(),
            b"Accessing workspace:\n\n/home/dev/project\n\nQuick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.\nLingXi'll be able to read, edit, and execute files here.\n\nSecurity guide: https://code.claude.com/docs/en/security\n\n  Yes, I trust this folder\n  No, exit\n[y/N] " as &[u8]
        );
    }

    /// y/Y/yes/YES (trimmed, case-insensitive) accept; everything else —
    /// n/no/empty/garbage — declines.
    #[test]
    fn parse_trust_input_accepts_only_yes_variants() {
        assert!(parse_trust_input("y\n"));
        assert!(parse_trust_input("Y\n"));
        assert!(parse_trust_input("yes\n"));
        assert!(parse_trust_input("YES\r\n"));
        assert!(parse_trust_input("  yes  \n"));
        assert!(!parse_trust_input("n\n"));
        assert!(!parse_trust_input("no\n"));
        assert!(!parse_trust_input("\n"));
        assert!(!parse_trust_input(""));
        assert!(!parse_trust_input("maybe\n"));
        assert!(!parse_trust_input("yy\n"));
    }
    use lingxi_core::host::task_registry::*;
    struct FixedRoster {
        tasks: Vec<TaskRecord>,
        killed: std::sync::Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl TaskRegistryHandle for FixedRoster {
        async fn create(&self, _input: TaskCreateInput) -> Result<TaskRecord, TaskRegistryError> {
            unimplemented!("not exercised by this test")
        }
        async fn get(&self, _id: &str) -> Result<Option<TaskRecord>, TaskRegistryError> {
            unimplemented!("not exercised by this test")
        }
        async fn list(
            &self,
            _filter: TaskListFilter,
        ) -> Result<Vec<TaskRecord>, TaskRegistryError> {
            Ok(self.tasks.clone())
        }
        async fn update(
            &self,
            _id: &str,
            _patch: TaskUpdatePatch,
        ) -> Result<TaskRecord, TaskRegistryError> {
            unimplemented!("not exercised by this test")
        }
        async fn set_status(
            &self,
            _id: &str,
            _status: &str,
        ) -> Result<TaskRecord, TaskRegistryError> {
            unimplemented!("not exercised by this test")
        }
        async fn kill(&self, id: &str) -> Result<TaskRecord, TaskRegistryError> {
            self.killed.lock().unwrap().push(id.to_string());
            self.tasks
                .iter()
                .find(|t| t.task_id == id)
                .cloned()
                .ok_or_else(|| TaskRegistryError::NotFound(id.to_string()))
        }
        async fn output(
            &self,
            _id: &str,
            _offset: Option<u64>,
        ) -> Result<TaskOutputChunk, TaskRegistryError> {
            unimplemented!("not exercised by this test")
        }
    }

    #[tokio::test]
    async fn stdio_exit_stay_preserves_work_and_stop_or_eof_tears_it_down() {
        let registry = FixedRoster {
            tasks: vec![TaskRecord {
                task_id: "b1".into(),
                task_type: "local_bash".into(),
                status: "running".into(),
                description: "build".into(),
                ..Default::default()
            }],
            killed: std::sync::Mutex::new(Vec::new()),
        };
        let handle = orchestrator::test_support::MockOrchestratorHandle::new();
        let sink = harness_runtime::headless::output::PlainSink::new(
            crate::headless_host::process_stdout(),
            crate::headless_host::process_stderr(),
        );
        assert!(
            !super::confirm_repl_exit(&scripted_reader(b"3\n"), &handle, &registry, &sink, true)
                .await
        );
        assert!(registry.killed.lock().unwrap().is_empty());
        assert!(
            super::confirm_repl_exit(&scripted_reader(b"1\n"), &handle, &registry, &sink, true)
                .await
        );
        assert_eq!(*registry.killed.lock().unwrap(), vec!["b1"]);
        registry.killed.lock().unwrap().clear();
        assert!(
            super::confirm_repl_exit(&scripted_reader(b""), &handle, &registry, &sink, false).await
        );
        assert_eq!(*registry.killed.lock().unwrap(), vec!["b1"]);
    }
}

#[cfg(test)]
mod retained_shutdown_tests {
    use super::*;
    #[tokio::test]
    async fn repl_exit_requests_shutdown_and_closes_the_actual_session_writer() {
        for code in [exit_codes::SUCCESS, exit_codes::SIGINT] {
            let root = tempfile::tempdir().unwrap();
            let runtime = crate::init::build_runtime_from_config(
                {
                    let mut __desktop_config = harness_runtime::desktop::DesktopConfig::default();
                    __desktop_config.lingxi_home = root.path().join("home");
                    __desktop_config.cwd = root.path().to_path_buf();
                    __desktop_config.isolated_credential_storage = true;
                    __desktop_config
                },
                Arc::new(orchestrator::test_support::MockOutputStream::new()),
            )
            .await
            .unwrap();
            runtime.session_state.flush().await.unwrap();
            assert_eq!(
                finish_repl_lifecycle(
                    &runtime,
                    &PlainSink::new(
                        harness_runtime::headless::io::Output::new(tokio::io::sink()),
                        harness_runtime::headless::io::Output::new(tokio::io::sink())
                    ),
                    code
                )
                .await,
                code
            );
            assert!(runtime.orchestrator.current_should_exit());
            assert!(
                runtime.session_state.flush().await.is_err(),
                "REPL cannot return before its writer admission closes"
            );
        }
    }
}
