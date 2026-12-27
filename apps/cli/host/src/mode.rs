//! Three-way mode dispatch added in M6-01. Routes argv to one of:
//! - `Mode::Print(prompt)`: the Harness headless runner
//! - `Mode::Tui`: the ratatui TUI via `run_ratatui` (default)
//! - `Mode::StdioRepl`: existing `repl::run_repl` (v0.6.0, kept as `--no-tui`
//!   and non-TTY fallback)
//!
//! TTY detection uses [`std::io::IsTerminal`] (stable since Rust 1.70). If
//! stdin OR stdout isn't a terminal, we fall back to `StdioRepl` (CI, pipes,
//! redirected I/O). The `--no-tui` flag forces `StdioRepl` regardless of
//! TTY state.

use crate::argv::Argv;
use std::io::IsTerminal;

/// The resolved execution mode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    /// One-shot print mode: prompt is set, exit after first `end_turn`.
    /// Carries the prompt string so the caller doesn't re-clone argv.
    Print(String),
    /// Fullscreen iocraft TUI (default when no prompt + TTY + no `--no-tui`).
    Tui,
    /// Line-based stdio REPL from v0.6.0 (`--no-tui` or non-TTY).
    StdioRepl,
}

/// Pick a mode from argv + the current process's TTY state.
///
/// Decision tree:
/// 1. If `argv.prompt` has a non-empty value → `Print(prompt)`.
/// 2. Else if `argv.no_tui` is set OR stdin/stdout isn't a TTY → `StdioRepl`.
/// 3. Else → `Tui`.
#[must_use]
pub fn decide_mode(argv: &Argv) -> Mode {
    decide_mode_with(argv, is_full_tty())
}

/// Test seam: `is_tty` argument decouples the decision from the real
/// process TTY state.
#[must_use]
pub fn decide_mode_with(argv: &Argv, is_tty: bool) -> Mode {
    if let Some(p) = argv.prompt.as_deref() {
        if !p.trim().is_empty() {
            return Mode::Print(p.to_string());
        }
    }
    if argv.no_tui || !is_tty {
        return Mode::StdioRepl;
    }
    Mode::Tui
}

/// True iff BOTH stdin and stdout are terminals. (M7-12) Exposed
/// `pub(crate)` so `run::run_resume` can make the same TTY decision the mode
/// dispatcher uses — one source of truth for "are we interactive".
pub(crate) fn is_full_tty() -> bool {
    std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
}

use crate::exit_codes;
use crate::init::Runtime;
use harness_runtime::headless::output::OutputSink;
use lingxi_core::host::OrchestratorHandle;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

struct TuiMsgQueueInput {
    queue: Arc<msgqueue::MessageQueueManager>,
    state: Arc<HostPromptQueueState>,
}

#[async_trait::async_trait]
impl orchestrator::prompt::mid_turn_input::MidTurnInputSource for TuiMsgQueueInput {
    fn supports_goal_proposals(&self) -> bool {
        true
    }
    async fn enqueue_goal_proposal(
        &self,
        id: String,
        body: lingxi_core::types::utf16_json::Utf16JsonProjection,
        origin: lingxi_core::session::GoalOrigin,
        cancel: CancellationToken,
    ) -> Result<(), String> {
        self.queue
            .enqueue_goal_proposal(id, body, origin, cancel)
            .await;
        Ok(())
    }

    async fn has_queued_manual_goal(&self) -> bool {
        self.queue.has_queued_manual_goal().await
    }

    fn supports_goal_retries(&self) -> bool {
        true
    }
    async fn has_queued_goal_work(&self) -> bool {
        self.queue.has_main_thread_commands().await
    }
    async fn enqueue_goal_retry(
        &self,
        id: String,
        body: lingxi_core::types::utf16_json::Utf16JsonProjection,
        cancel: CancellationToken,
    ) {
        self.queue.enqueue_goal_retry(id, body, cancel).await;
    }

    async fn take_mid_turn_input(
        &self,
    ) -> Option<lingxi_core::types::utf16_json::Utf16JsonProjection> {
        let batch = self.take_mid_turn_batch().await.ok()??;
        let mut units = Vec::new();
        for (index, input) in batch.into_iter().enumerate() {
            if index > 0 {
                units.push(b'\n' as u16);
            }
            units.extend(input.text.string_units("")?);
        }
        lingxi_core::types::utf16_json::Utf16JsonProjection::root_string(
            String::from_utf16_lossy(&units),
            units,
        )
        .ok()
    }

    async fn take_mid_turn_batch(
        &self,
    ) -> Result<Option<Vec<orchestrator::prompt::mid_turn_input::MidTurnInput>>, String> {
        discard_cancelled_queued_prompts(&self.queue, &self.state).await;
        let candidates = self
            .queue
            .get_by_max_priority(msgqueue::QueuePriority::Next, |command| {
                command.is_main_thread()
                    && !command.is_slash_command()
                    && command.priority == msgqueue::QueuePriority::Next
                    // Composer submissions retain their owner until the next
                    // outer admission; peer and meta input still fold mid-turn.
                    && (command.source != msgqueue::QueueSource::PromptInput || command.is_meta)
            })
            .await;
        #[cfg(test)]
        self.state.pause_consumer().await;
        let mut batch = Vec::new();
        let mut selected = std::collections::HashSet::new();
        loop {
            let Some(command) = candidates.iter().find(|command| {
                !selected.contains(&command.uuid) && self.state.command_ready(command, &selected)
            }) else {
                break;
            };
            if command.text_projection().is_none() {
                break;
            }
            selected.insert(command.uuid.clone());
            batch.push(command.clone());
        }
        let consumed: Vec<String> = batch.iter().map(|command| command.uuid.clone()).collect();
        batch.retain(|command| {
            !self
                .state
                .owners
                .lock()
                .unwrap()
                .get(&command.uuid)
                .is_some_and(|owner| owner.is_cancelled())
        });
        if batch
            .iter()
            .any(|c| c.source == msgqueue::QueueSource::PromptInput && !c.is_meta)
        {
            if let Some(host) = self.state.loop_host.get() {
                host.state.veto_tick(
                    harness_runtime::desktop::loop_tools::LoopFoldVeto::ForeignUserInput,
                );
                host.state.invalidate_noop_streak();
            }
        }
        let joined = msgqueue::join_prompt_values(&batch);
        self.queue
            .consume(&consumed, "drained mid-turn into running turn")
            .await;
        for id in consumed {
            self.state.order.lock().unwrap().queued.remove(&id);
        }
        let Some((_, ids)) = joined else {
            return Ok(None);
        };
        Ok(Some(
            batch
                .into_iter()
                .take(ids.len())
                .filter_map(|command| {
                    let text = command.text_projection()?.clone();
                    Some(orchestrator::prompt::mid_turn_input::MidTurnInput {
                        projected_content: Some(text.clone()),
                        text,
                        images: Vec::new(),
                        source_message_uuid: None,
                        queue_delivery: None,
                        pending_prompt_identity: None,
                        origin_kind: match command.source {
                            msgqueue::QueueSource::AgentSendMessage => Some("peer"),
                            msgqueue::QueueSource::TaskCompletion => Some("task-notification"),
                            msgqueue::QueueSource::Cron => Some("scheduled-trigger"),
                            _ => None,
                        },
                    })
                })
                .collect(),
        ))
    }
}

fn tui_prompt_command(
    text: lingxi_core::types::utf16_json::Utf16JsonProjection,
) -> msgqueue::QueuedCommand {
    static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    msgqueue::QueuedCommand {
        scheduled_task_id: None,
        scheduled_fire_id: None,
        uuid: format!(
            "tui-prompt-{}",
            SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ),
        content: msgqueue::QueuedCommandContent::UserInput { text },
        priority: msgqueue::QueuePriority::Next,
        queued_at: std::time::SystemTime::now(),
        source: msgqueue::QueueSource::PromptInput,
        agent_id: None,
        skip_slash_commands: false,
        is_meta: false,
    }
}

// Publish the token only once this turn owns the host gate. A preceding
// teammate turn can otherwise end after this event and clear the widget token.
#[cfg(test)]
async fn begin_host_turn<'a>(
    gate: &'a tokio::sync::Mutex<()>,
    queue: &msgqueue::MessageQueueManager,
    tx: &tui_core::orchestrator_bridge::TurnSender,
    cancel: &CancellationToken,
) -> tokio::sync::MutexGuard<'a, ()> {
    let guard = gate.lock().await;
    start_host_turn(queue, tx, cancel).await;
    guard
}

async fn start_host_turn(
    queue: &msgqueue::MessageQueueManager,
    tx: &tui_core::orchestrator_bridge::TurnSender,
    cancel: &CancellationToken,
) {
    queue.register_active_turn(cancel.clone()).await;
    let _ = tx.send(tui::TurnEvent::TurnStartedWithCancel(cancel.clone()));
}

/// Serialize completion publication with a user-requested session reset.
/// Captured before spawning, so work that starts late still owns its old generation.
#[derive(Default)]
struct TuiSessionEffects {
    generation: std::sync::Mutex<u64>,
}

impl TuiSessionEffects {
    fn capture(&self) -> u64 {
        *self
            .generation
            .lock()
            .expect("TUI session effect generation")
    }

    fn invalidate(&self) {
        let mut generation = self
            .generation
            .lock()
            .expect("TUI session effect generation");
        *generation += 1;
    }

    fn publish(
        &self,
        generation: u64,
        tx: &tui_core::orchestrator_bridge::TurnSender,
        events: impl IntoIterator<Item = tui::TurnEvent>,
    ) -> bool {
        // Keep the check and sends under the same lock as invalidate. An old
        // event is either enqueued before reset begins, or never enqueued.
        let current = self
            .generation
            .lock()
            .expect("TUI session effect generation");
        if *current != generation {
            return false;
        }
        for event in events {
            let _ = tx.send(event);
        }
        true
    }
}

async fn acquire_session_mutation<'a>(
    gate: &'a tokio::sync::Mutex<()>,
    effects: &TuiSessionEffects,
    generation: u64,
) -> Option<tokio::sync::MutexGuard<'a, ()>> {
    let guard = gate.lock().await;
    (effects.capture() == generation).then_some(guard)
}

async fn run_tui_bash(
    runner: &dyn tool_api::bash_runner::BashRunner,
    command: &str,
    effects: &TuiSessionEffects,
    generation: u64,
    tx: &tui_core::orchestrator_bridge::TurnSender,
) -> bool {
    if effects.capture() != generation {
        return false;
    }
    // The pinned DesktopBashRunner only executes BashTool and returns output;
    // it does not append model history or durable conversation messages.
    let out = runner.run(command).await;
    let Ok(publish) = tx
        .prepare_output(tui::TurnEvent::BashOutput {
            stdout: out.stdout,
            stderr: out.stderr,
        })
        .await
    else {
        return false;
    };
    // Invalidation and publication must be atomic. Wait for stream capacity
    // above, then reject a command that crossed a session reset.
    let current = effects
        .generation
        .lock()
        .expect("TUI session effect generation");
    *current == generation && publish().is_ok()
}

pub(crate) async fn clear_tui_backend(
    orchestrator: &dyn OrchestratorHandle,
    title: Option<&str>,
) -> Result<String, String> {
    // /clear [name] labels the conversation being left, matching Desktop.
    if let Some(title) = title {
        if let Err(error) = orchestrator.rename_session(title.to_string().into()).await {
            tracing::warn!(%error, "conversation title could not be saved before clear");
        }
    }
    orchestrator
        .clear_session()
        .await
        .map_err(|error| error.to_string())?;
    Ok(orchestrator
        .current_session_id()
        .await
        .as_uuid()
        .to_string())
}

fn slash_model_prompt(
    result: lingxi_core::host::SlashDispatchResult,
    fallback_input: lingxi_core::types::utf16_json::Utf16JsonProjection,
    tx: &tui_core::orchestrator_bridge::TurnSender,
) -> Option<SlashModelTurn> {
    use lingxi_core::host::SlashDispatchResult;
    match result {
        SlashDispatchResult::RunAsTurn { prompt } => Some(SlashModelTurn::Prompt(prompt)),
        SlashDispatchResult::RunSkillAsTurn {
            command,
            body,
            hook_messages,
            skill,
        } => Some(SlashModelTurn::Batch(skill_prompt_inputs(
            command,
            body,
            hook_messages,
            skill,
        ))),
        SlashDispatchResult::Handled { display } => {
            let _ = tx.send(tui::TurnEvent::SystemNotice {
                body: client::protocol::text::ClientTextDto::from_code_units(
                    display.string_units("").unwrap_or_default(),
                ),
                is_error: false,
            });
            None
        }
        SlashDispatchResult::Failed { diagnostic } => {
            let display = slash_failure_display(&diagnostic);
            let _ = tx.send(tui::TurnEvent::SystemNotice {
                body: client::protocol::text::ClientTextDto::from_code_units(
                    display
                        .string_units("")
                        .expect("slash failure display is a root string"),
                ),
                is_error: true,
            });
            None
        }
        // Unknown slash commands and parser failures remain ordinary user
        // prompts in Claude Code. The dispatcher result carries the original
        // source only for ParseFailure; use the composer source for Unknown.
        SlashDispatchResult::Unknown { .. } => Some(SlashModelTurn::Prompt(fallback_input)),
        SlashDispatchResult::ParseFailure { input } => Some(SlashModelTurn::Prompt(input)),
        SlashDispatchResult::NotASlashCommand => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalSlashImageResolution {
    Consume,
    Restore,
}

fn local_slash_image_resolution(
    result: &lingxi_core::host::SlashDispatchResult,
) -> Option<LocalSlashImageResolution> {
    match result {
        lingxi_core::host::SlashDispatchResult::Handled { .. } => {
            Some(LocalSlashImageResolution::Consume)
        }
        lingxi_core::host::SlashDispatchResult::Failed { .. }
        | lingxi_core::host::SlashDispatchResult::NotASlashCommand => {
            Some(LocalSlashImageResolution::Restore)
        }
        lingxi_core::host::SlashDispatchResult::RunAsTurn { .. }
        | lingxi_core::host::SlashDispatchResult::RunSkillAsTurn { .. }
        | lingxi_core::host::SlashDispatchResult::Unknown { .. }
        | lingxi_core::host::SlashDispatchResult::ParseFailure { .. } => None,
    }
}

enum SlashModelTurn {
    Prompt(lingxi_core::types::utf16_json::Utf16JsonProjection),
    Batch(Vec<orchestrator::QueuedPromptInput>),
}

/// Extract the Native-facing error message while keeping its exact UTF-16
/// units in the client protocol carrier. The terminal renderer is the final
/// UTF-8 display boundary.
pub(crate) fn slash_failure_display(
    diagnostic: &lingxi_core::types::utf16_json::Utf16JsonProjection,
) -> lingxi_core::types::utf16_json::Utf16JsonProjection {
    let units = diagnostic
        .string_units("/message")
        .expect("settings diagnostics carry their source message");
    lingxi_core::types::utf16_json::Utf16JsonProjection::root_string(
        String::from_utf16_lossy(&units),
        units,
    )
    .expect("display string matches its exact UTF-16 units")
}

fn skill_prompt_inputs(
    command: lingxi_core::types::utf16_json::Utf16JsonProjection,
    body: lingxi_core::types::utf16_json::Utf16JsonProjection,
    hook_messages: Vec<lingxi_core::types::utf16_json::Utf16JsonProjection>,
    skill: Option<lingxi_core::host::SlashSkillIdentity>,
) -> Vec<orchestrator::QueuedPromptInput> {
    orchestrator::skill_prompt_inputs(command, body, hook_messages, skill)
}

#[async_trait::async_trait]
trait SourceBatchRunner: Send + Sync {
    async fn run_prompt_batch(
        &self,
        inputs: Vec<orchestrator::QueuedPromptInput>,
        cancel: CancellationToken,
        on_admitted: Box<dyn FnOnce() + Send + 'static>,
    ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError>;

    async fn run_composer_prompt(
        &self,
        prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
        images: Vec<lingxi_core::types::ImageSource>,
        cancel: CancellationToken,
        row_token: String,
        on_admitted: Box<dyn FnOnce() + Send + 'static>,
    ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError>;
}

#[async_trait::async_trait]
impl SourceBatchRunner for orchestrator::ConversationOrchestrator {
    async fn run_prompt_batch(
        &self,
        inputs: Vec<orchestrator::QueuedPromptInput>,
        cancel: CancellationToken,
        on_admitted: Box<dyn FnOnce() + Send + 'static>,
    ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError> {
        self.run_queued_prompt_batch_with_admission(inputs, cancel, on_admitted)
            .await
    }

    async fn run_composer_prompt(
        &self,
        prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
        images: Vec<lingxi_core::types::ImageSource>,
        cancel: CancellationToken,
        row_token: String,
        on_admitted: Box<dyn FnOnce() + Send + 'static>,
    ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError> {
        self.run_turn_streaming_with_cancel_image_sources_and_row_token_and_admission(
            prompt,
            images,
            cancel,
            row_token,
            on_admitted,
        )
        .await
    }
}

fn resolve_composer_admission(
    tx: &tui_core::orchestrator_bridge::TurnSender,
    row_token: String,
    admitted: bool,
) {
    let _ = tx.send(tui::TurnEvent::PromptAdmissionResolved {
        row_token,
        admitted,
    });
}

async fn run_composer_prompt(
    runner: &dyn SourceBatchRunner,
    prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
    image_paths: &[std::path::PathBuf],
    cancel: CancellationToken,
    row_token: String,
    tx: &tui_core::orchestrator_bridge::TurnSender,
    admitted_rows: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError> {
    if cancel.is_cancelled() {
        resolve_composer_admission(tx, row_token, false);
        let _ = tx.send(tui::TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::Cancelled,
        ));
        return Ok(orchestrator::conversation::TurnOutcome::Cancelled);
    }
    let images = image_paths
        .iter()
        .map(|path| orchestrator::image_input::load_image_source(path))
        .collect::<Result<Vec<_>, _>>();
    let images = match images {
        Ok(images) => images,
        Err(error) => {
            resolve_composer_admission(tx, row_token, false);
            return Err(error);
        }
    };
    let admitted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let admission_flag = admitted.clone();
    let admission_tx = tx.clone();
    let admission_row = row_token.clone();
    let result = runner
        .run_composer_prompt(
            prompt,
            images,
            cancel,
            row_token.clone(),
            Box::new(move || {
                admission_flag.store(true, std::sync::atomic::Ordering::Release);
                admitted_rows.lock().unwrap().insert(admission_row.clone());
                resolve_composer_admission(&admission_tx, admission_row, true);
            }),
        )
        .await;
    if !admitted.load(std::sync::atomic::Ordering::Acquire) {
        resolve_composer_admission(tx, row_token, false);
        if matches!(
            &result,
            Ok(orchestrator::conversation::TurnOutcome::Cancelled)
        ) {
            let _ = tx.send(tui::TurnEvent::TurnEnded(
                lingxi_core::host::TurnOutcome::Cancelled,
            ));
        }
    }
    result
}

/// Attach the TUI's queued image paths to the real user row of a registry
/// slash batch. Skill body companions and hook rows remain metadata only.
fn attach_slash_images_to_primary_batch_input(
    inputs: &mut [orchestrator::QueuedPromptInput],
    image_paths: &[std::path::PathBuf],
) -> Result<(), orchestrator::OrchestratorError> {
    if image_paths.is_empty() {
        return Ok(());
    }
    let images = image_paths
        .iter()
        .map(|path| orchestrator::image_input::load_image_source(path))
        .collect::<Result<Vec<_>, _>>()?;
    let Some(primary) = inputs.iter_mut().find(|input| !input.is_meta) else {
        return Err(orchestrator::OrchestratorError::Internal(
            "registry slash batch has no primary user input for image attachments".into(),
        ));
    };
    primary.images.extend(images);
    Ok(())
}

fn resolve_slash_images(
    tx: &tui_core::orchestrator_bridge::TurnSender,
    dispatch_id: uuid::Uuid,
    image_paths: Option<Vec<std::path::PathBuf>>,
) {
    let _ = tx.send(tui::TurnEvent::SlashImagesResolved {
        dispatch_id,
        image_paths,
    });
}

async fn run_slash_prompt_with_images(
    orchestrator: &orchestrator::ConversationOrchestrator,
    prompt: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    image_paths: Vec<std::path::PathBuf>,
    cancel: CancellationToken,
    tx: &tui_core::orchestrator_bridge::TurnSender,
    dispatch_id: uuid::Uuid,
) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError> {
    if cancel.is_cancelled() {
        resolve_slash_images(tx, dispatch_id, Some(image_paths));
        let _ = tx.send(tui::TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::Cancelled,
        ));
        return Ok(orchestrator::conversation::TurnOutcome::Cancelled);
    }
    let images = match image_paths
        .iter()
        .map(|path| orchestrator::image_input::load_image_source(path))
        .collect::<Result<Vec<_>, _>>()
    {
        Ok(images) => images,
        Err(error) => {
            resolve_slash_images(tx, dispatch_id, Some(image_paths));
            return Err(error);
        }
    };
    if cancel.is_cancelled() {
        resolve_slash_images(tx, dispatch_id, Some(image_paths));
        let _ = tx.send(tui::TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::Cancelled,
        ));
        return Ok(orchestrator::conversation::TurnOutcome::Cancelled);
    }

    let admitted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let admission_flag = admitted.clone();
    let admission_tx = tx.clone();
    let result = crate::telemetry_host::with_request_span(
        "tui",
        orchestrator.run_turn_streaming_with_cancel_image_sources_and_admission(
            prompt.clone(),
            images,
            cancel,
            Box::new(move || {
                admission_flag.store(true, std::sync::atomic::Ordering::Release);
                // The orchestrator has acquired its own turn gate. The Host
                // admission alone is earlier and cannot consume the batch.
                resolve_slash_images(&admission_tx, dispatch_id, None);
            }),
        ),
    )
    .await;
    if !admitted.load(std::sync::atomic::Ordering::Acquire) {
        resolve_slash_images(tx, dispatch_id, Some(image_paths));
    }
    result
}

async fn run_slash_prompt_batch_with_images(
    runner: &dyn SourceBatchRunner,
    mut inputs: Vec<orchestrator::QueuedPromptInput>,
    image_paths: Vec<std::path::PathBuf>,
    cancel: CancellationToken,
    tx: &tui_core::orchestrator_bridge::TurnSender,
    dispatch_id: uuid::Uuid,
) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError> {
    if cancel.is_cancelled() {
        resolve_slash_images(tx, dispatch_id, Some(image_paths));
        let _ = tx.send(tui::TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::Cancelled,
        ));
        return Ok(orchestrator::conversation::TurnOutcome::Cancelled);
    }
    if let Err(error) = attach_slash_images_to_primary_batch_input(&mut inputs, &image_paths) {
        resolve_slash_images(tx, dispatch_id, Some(image_paths));
        return Err(error);
    }
    if cancel.is_cancelled() {
        resolve_slash_images(tx, dispatch_id, Some(image_paths));
        let _ = tx.send(tui::TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::Cancelled,
        ));
        return Ok(orchestrator::conversation::TurnOutcome::Cancelled);
    }
    let admitted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let admission_flag = admitted.clone();
    let admission_tx = tx.clone();
    let result = crate::telemetry_host::with_request_span(
        "tui",
        runner.run_prompt_batch(
            inputs,
            cancel,
            Box::new(move || {
                admission_flag.store(true, std::sync::atomic::Ordering::Release);
                resolve_slash_images(&admission_tx, dispatch_id, None);
            }),
        ),
    )
    .await;
    if !admitted.load(std::sync::atomic::Ordering::Acquire) {
        resolve_slash_images(tx, dispatch_id, Some(image_paths));
    }
    result
}

async fn unless_cancelled<T>(
    cancel: &CancellationToken,
    work: impl std::future::Future<Output = T>,
) -> Option<T> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = work => Some(result),
    }
}

#[derive(Default)]
struct HostSubmissionOrder {
    next: u64,
    slashes: std::collections::BTreeSet<u64>,
    enqueuing: std::collections::BTreeSet<u64>,
    queued: std::collections::HashMap<String, u64>,
    local_operations: usize,
}

#[derive(Default)]
struct HostPromptQueueState {
    shutdown: CancellationToken,
    recovery_tx: std::sync::OnceLock<tui_core::orchestrator_bridge::TurnSender>,
    admitted_rows: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
    loop_host: std::sync::OnceLock<Arc<crate::loop_wakeup::CliLoopHost>>,
    mod_dispatcher: std::sync::OnceLock<Arc<dyn lingxi_core::host::SlashCommandDispatcher>>,
    mod_commands: std::sync::Mutex<
        std::collections::HashMap<
            String,
            (
                String,
                tokio::sync::oneshot::Sender<
                    Result<
                        lingxi_core::types::utf16_json::Utf16JsonProjection,
                        lingxi_core::types::utf16_json::Utf16JsonProjection,
                    >,
                >,
            ),
        >,
    >,
    mod_prompts: std::sync::Mutex<
        std::collections::HashMap<
            String,
            (
                String,
                bool,
                tokio::sync::oneshot::Sender<
                    Result<
                        lingxi_core::types::utf16_json::Utf16JsonProjection,
                        lingxi_core::types::utf16_json::Utf16JsonProjection,
                    >,
                >,
            ),
        >,
    >,
    // Immutable ownership lasts for this host session, including canceled
    // tombstones: a consumer may hold a queue snapshot while cleanup retires
    // its ordering entry. Missing ownership still means a real unowned input.
    // This map is never persisted and drops with the host queue state.
    owners: std::sync::Mutex<std::collections::HashMap<String, CancellationToken>>,
    transcript_row_tokens: std::sync::Mutex<std::collections::HashMap<String, String>>,
    order: std::sync::Mutex<HostSubmissionOrder>,
    published: tokio::sync::Notify,
    #[cfg(test)]
    consumption_checkpoint: std::sync::Mutex<Option<ConsumptionCheckpoint>>,
}

#[cfg(test)]
struct ConsumptionCheckpoint {
    reached: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
}

impl HostPromptQueueState {
    #[cfg(test)]
    async fn pause_consumer(&self) {
        let checkpoint = self.consumption_checkpoint.lock().unwrap().take();
        if let Some(checkpoint) = checkpoint {
            checkpoint.reached.notify_one();
            checkpoint.resume.notified().await;
        }
    }

    fn command_ready(
        &self,
        command: &msgqueue::QueuedCommand,
        selected: &std::collections::HashSet<String>,
    ) -> bool {
        if !command.is_main_thread() {
            return false;
        }
        // A Mod may queue a command from a session.start hook while the
        // initiating slash dispatch still owns its reservation. Its caller is
        // waiting for this queue item, so it must remain drainable.
        if command.source == msgqueue::QueueSource::Plugin
            && (self
                .mod_commands
                .lock()
                .unwrap()
                .contains_key(&command.uuid)
                || self.mod_prompts.lock().unwrap().contains_key(&command.uuid))
        {
            return true;
        }
        let order = self.order.lock().unwrap();
        let next_slash = order.slashes.first().copied().unwrap_or(u64::MAX);
        match order.queued.get(&command.uuid) {
            Some(sequence) => {
                *sequence < next_slash
                    && !order
                        .queued
                        .iter()
                        .any(|(id, earlier)| !selected.contains(id) && earlier < sequence)
            }
            None => order.slashes.is_empty(),
        }
    }
}

struct TuiModCommandQueue {
    queue: Arc<msgqueue::MessageQueueManager>,
    state: Arc<HostPromptQueueState>,
}

#[async_trait::async_trait]
impl command_api::ModCommandQueue for TuiModCommandQueue {
    async fn enqueue(
        &self,
        plugin: &str,
        command: lingxi_core::types::utf16_json::Utf16JsonProjection,
        args: lingxi_core::types::utf16_json::Utf16JsonProjection,
    ) -> Result<
        lingxi_core::types::utf16_json::Utf16JsonProjection,
        lingxi_core::types::utf16_json::Utf16JsonProjection,
    > {
        use lingxi_core::types::utf16_json::Utf16JsonProjection;

        let Some(command_units) = command.string_units("") else {
            return Err("Mod command name must be a root string".into());
        };
        let Some(args_units) = args.string_units("") else {
            return Err("Mod command arguments must be a root string".into());
        };
        let mut text_units = vec![b'/' as u16];
        text_units.extend(command_units);
        if !args_units.is_empty() {
            text_units.push(b' ' as u16);
            text_units.extend(args_units);
        }
        let text =
            Utf16JsonProjection::root_string(String::from_utf16_lossy(&text_units), text_units)
                .expect("command invocation display is derived from exact source units");
        let mut queued = tui_prompt_command(text);
        queued.uuid = format!("mod-command-{}", uuid::Uuid::new_v4());
        queued.priority = msgqueue::QueuePriority::Later;
        queued.source = msgqueue::QueueSource::Plugin;
        queued.is_meta = true;
        let id = queued.uuid.clone();
        let (settle, receiver) = tokio::sync::oneshot::channel();
        {
            let _admission = self.state.order.lock().unwrap();
            if self.state.shutdown.is_cancelled() {
                return Err("session is switching".into());
            }
            self.state
                .mod_commands
                .lock()
                .unwrap()
                .insert(id.clone(), (plugin.to_owned(), settle));
        }
        self.queue.enqueue(queued).await;
        tokio::select! {
            result = receiver => result.map_err(|_| "the command did not run".to_owned())?,
            _ = self.state.shutdown.cancelled() => {
                self.state.mod_commands.lock().unwrap().remove(&id);
                self.queue.remove(&[id], "Mod command host shutdown").await;
                Err("the command was removed from the queue before it ran".into())
            }
        }
    }

    async fn enqueue_prompt(
        &self,
        plugin: &str,
        text: lingxi_core::types::utf16_json::Utf16JsonProjection,
        as_user: bool,
    ) -> Result<lingxi_core::types::utf16_json::Utf16JsonProjection, String> {
        let mut queued = tui_prompt_command(text);
        queued.uuid = format!("mod-prompt-{}", uuid::Uuid::new_v4());
        queued.priority = msgqueue::QueuePriority::Later;
        queued.source = msgqueue::QueueSource::Plugin;
        queued.is_meta = !as_user;
        let id = queued.uuid.clone();
        let (settle, receiver) = tokio::sync::oneshot::channel();
        {
            let _admission = self.state.order.lock().unwrap();
            if self.state.shutdown.is_cancelled() {
                return Err("session is switching".into());
            }
            self.state
                .mod_prompts
                .lock()
                .unwrap()
                .insert(id.clone(), (plugin.to_owned(), as_user, settle));
        }
        self.queue.enqueue(queued).await;
        tokio::select! {
            result = receiver => {
                result
                    .map_err(|_| "the prompt did not run".to_owned())?
                    .map_err(|error| error.string_at("").unwrap_or_default().to_owned())
            },
            _ = self.state.shutdown.cancelled() => {
                self.state.mod_prompts.lock().unwrap().remove(&id);
                self.queue.remove(&[id], "Mod prompt host shutdown").await;
                Ok(lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                    r#"{"drop":"the prompt was removed from the queue before it ran"}"#,
                )
                .expect("static drop result is valid JSON"))
            }
        }
    }
}

struct PendingSlashReservation {
    state: Arc<HostPromptQueueState>,
    sequence: u64,
}

impl PendingSlashReservation {
    fn new(state: &Arc<HostPromptQueueState>) -> Self {
        let mut order = state.order.lock().unwrap();
        let sequence = order.next;
        order.next += 1;
        order.slashes.insert(sequence);
        Self {
            state: state.clone(),
            sequence,
        }
    }
}

impl Drop for PendingSlashReservation {
    fn drop(&mut self) {
        self.state
            .order
            .lock()
            .unwrap()
            .slashes
            .remove(&self.sequence);
        self.state.published.notify_waiters();
    }
}

/// Reserve an accepted local command before spawning its asynchronous work.
/// A session switch must wait through publication of the command's result.
struct PendingLocalOperation(Arc<HostPromptQueueState>);

impl PendingLocalOperation {
    fn try_new(state: &Arc<HostPromptQueueState>) -> Option<Self> {
        let mut order = state.order.lock().unwrap();
        if state.shutdown.is_cancelled() {
            return None;
        }
        order.local_operations += 1;
        Some(Self(state.clone()))
    }
}

impl Drop for PendingLocalOperation {
    fn drop(&mut self) {
        let mut order = self.0.order.lock().unwrap();
        order.local_operations -= 1;
        drop(order);
        self.0.published.notify_waiters();
    }
}

struct PendingPromptEnqueue {
    state: Arc<HostPromptQueueState>,
    sequence: u64,
}

impl PendingPromptEnqueue {
    // Called on the submission callback, before its enqueue task is spawned.
    fn new(state: &Arc<HostPromptQueueState>, id: &str, owner: CancellationToken) -> Self {
        let mut order = state.order.lock().unwrap();
        let sequence = order.next;
        order.next += 1;
        order.enqueuing.insert(sequence);
        order.queued.insert(id.to_string(), sequence);
        state.owners.lock().unwrap().insert(id.to_string(), owner);
        Self {
            state: state.clone(),
            sequence,
        }
    }
}

impl Drop for PendingPromptEnqueue {
    fn drop(&mut self) {
        self.state
            .order
            .lock()
            .unwrap()
            .enqueuing
            .remove(&self.sequence);
        self.state.published.notify_waiters();
    }
}

async fn wait_for_submission_turn(state: &HostPromptQueueState, sequence: u64) {
    loop {
        let notified = state.published.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if state.order.lock().unwrap().slashes.first() == Some(&sequence) {
            return;
        }
        notified.await;
    }
}

async fn wait_for_earlier_enqueues(state: &HostPromptQueueState) {
    loop {
        let notified = state.published.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let waiting = {
            let order = state.order.lock().unwrap();
            let next_slash = order.slashes.first().copied().unwrap_or(u64::MAX);
            order
                .enqueuing
                .first()
                .is_some_and(|sequence| *sequence < next_slash)
        };
        if !waiting {
            return;
        }
        notified.await;
    }
}

async fn discard_cancelled_queued_prompts(
    queue: &msgqueue::MessageQueueManager,
    state: &HostPromptQueueState,
) {
    let cancelled: Vec<String> = queue
        .get_by_max_priority(msgqueue::QueuePriority::Later, |command| {
            state
                .owners
                .lock()
                .unwrap()
                .get(&command.uuid)
                .is_some_and(|owner| owner.is_cancelled())
        })
        .await
        .into_iter()
        .map(|command| command.uuid)
        .collect();
    retire_cancelled_prompt_ids(queue, state, cancelled).await;
}

async fn retire_cancelled_prompt_ids(
    queue: &msgqueue::MessageQueueManager,
    state: &HostPromptQueueState,
    cancelled: Vec<String>,
) {
    queue.remove(&cancelled, "cancelled prompt owner").await;
    for id in cancelled {
        if let Some(row_token) = state.transcript_row_tokens.lock().unwrap().remove(&id) {
            if let Some(tx) = state.recovery_tx.get() {
                resolve_composer_admission(tx, row_token, false);
            }
        }
        if let Some((_, _, settle)) = state.mod_prompts.lock().unwrap().remove(&id) {
            let _ = settle.send(Ok(
                lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                    r#"{"drop":"the prompt was removed from the queue before it ran"}"#,
                )
                .expect("static drop result is valid JSON"),
            ));
        }
        state.order.lock().unwrap().queued.remove(&id);
    }
}

async fn dequeue_after_slash_dispatch(
    queue: &msgqueue::MessageQueueManager,
    state: &HostPromptQueueState,
) -> Option<(msgqueue::QueuedCommand, CancellationToken)> {
    loop {
        if state.shutdown.is_cancelled() {
            return None;
        }
        wait_for_earlier_enqueues(state).await;
        let command = queue
            .dequeue_filtered(|command| {
                state.command_ready(command, &std::collections::HashSet::new())
            })
            .await?;
        #[cfg(test)]
        state.pause_consumer().await;
        state.order.lock().unwrap().queued.remove(&command.uuid);
        let owner = state.owners.lock().unwrap().get(&command.uuid).cloned();
        let cancel =
            owner.map_or_else(|| state.shutdown.child_token(), |owner| owner.child_token());
        if cancel.is_cancelled() {
            let row_token = state
                .transcript_row_tokens
                .lock()
                .unwrap()
                .remove(&command.uuid);
            if let (Some(row_token), Some(tx)) = (row_token, state.recovery_tx.get()) {
                resolve_composer_admission(tx, row_token, false);
            }
            continue;
        }
        return Some((command, cancel));
    }
}

async fn drain_teammate_prompts(
    queue: &msgqueue::MessageQueueManager,
    orchestrator: &dyn OrchestratorHandle,
    source_batch_runner: Option<&dyn SourceBatchRunner>,
    turn_tx: &tui_core::orchestrator_bridge::TurnSender,
    pending_slashes: &HostPromptQueueState,
) {
    use lingxi_core::types::utf16_json::Utf16JsonProjection as Ujp;

    while let Some((command, cancel)) = dequeue_after_slash_dispatch(queue, pending_slashes).await {
        let transcript_row_token = pending_slashes
            .transcript_row_tokens
            .lock()
            .unwrap()
            .remove(&command.uuid);
        let Some(text) = command.text_projection().cloned() else {
            if let Some(row_token) = transcript_row_token {
                resolve_composer_admission(turn_tx, row_token, false);
            }
            continue;
        };
        let mod_command = pending_slashes
            .mod_commands
            .lock()
            .unwrap()
            .remove(&command.uuid);
        let mod_submission = pending_slashes
            .mod_prompts
            .lock()
            .unwrap()
            .remove(&command.uuid);
        if cancel.is_cancelled() {
            if let Some(row_token) = transcript_row_token {
                resolve_composer_admission(turn_tx, row_token, false);
            }
            if let Some((_, settle)) = mod_command {
                let _ = settle.send(Err("the turn was interrupted before the command ran".into()));
            }
            if let Some((_, _, settle)) = mod_submission {
                let _ = settle.send(Ok(Ujp::parse(
                    r#"{"drop":"the prompt was removed from the queue before it ran"}"#,
                )
                .expect("static drop result is valid JSON")));
            }
            continue;
        }
        let mut mod_prompt: Option<Ujp> = None;
        let mut queued_inputs: Option<Vec<orchestrator::QueuedPromptInput>> = None;
        let mut mod_settle = None;
        let mut mod_as_user = false;
        let mut mod_origin = None;
        let goal_proposal = command.uuid.starts_with("goal-proposal:");
        if goal_proposal {
            if !orchestrator.claim_goal_proposal(&command.uuid).await {
                continue;
            }
            let origin_kind = if command.source == msgqueue::QueueSource::TaskCompletion {
                "task-notification"
            } else {
                "auto-continuation"
            };
            mod_origin = Some(serde_json::json!({"kind":origin_kind}));
            let dispatch = if command.is_slash_command() {
                let Some(dispatcher) = pending_slashes.mod_dispatcher.get() else {
                    continue;
                };
                dispatcher.dispatch(text.clone(), cancel.clone()).await
            } else {
                lingxi_core::host::SlashDispatchResult::RunAsTurn {
                    prompt: text.clone(),
                }
            };
            match dispatch {
                lingxi_core::host::SlashDispatchResult::RunAsTurn { prompt } => {
                    mod_prompt = Some(prompt);
                }
                lingxi_core::host::SlashDispatchResult::RunSkillAsTurn {
                    command,
                    body,
                    hook_messages,
                    skill,
                } => {
                    queued_inputs = Some(orchestrator::skill_prompt_inputs(
                        command,
                        body,
                        hook_messages,
                        skill,
                    ));
                }
                lingxi_core::host::SlashDispatchResult::Handled { display } => {
                    let _ = turn_tx.send(tui::TurnEvent::SystemNotice {
                        body: client::protocol::text::ClientTextDto::from_code_units(
                            display.string_units("").unwrap_or_default(),
                        ),
                        is_error: false,
                    });
                    continue;
                }
                lingxi_core::host::SlashDispatchResult::Failed { diagnostic } => {
                    let display = slash_failure_display(&diagnostic);
                    let _ = turn_tx.send(tui::TurnEvent::SystemNotice {
                        body: client::protocol::text::ClientTextDto::from_code_units(
                            display.string_units("").unwrap_or_default(),
                        ),
                        is_error: true,
                    });
                    continue;
                }
                _ => continue,
            }
        } else if let Some((plugin, as_user, settle)) = mod_submission {
            mod_prompt = Some(text.clone());
            mod_settle = Some(settle);
            mod_as_user = as_user;
            mod_origin = Some(if as_user {
                serde_json::json!({"kind":"plugin","name":plugin,"asUser":true})
            } else {
                serde_json::json!({"kind":"plugin","name":plugin})
            });
        } else if command.source == msgqueue::QueueSource::Plugin {
            let Some((plugin, settle)) = mod_command else {
                continue;
            };
            mod_origin = Some(serde_json::json!({"kind":"plugin","name":plugin}));
            let Some(dispatcher) = pending_slashes.mod_dispatcher.get() else {
                let _ = settle.send(Err("Mod command dispatcher is unavailable".into()));
                continue;
            };
            let columns = crossterm::terminal::size()
                .map(|(columns, _)| columns.max(1))
                .unwrap_or(80);
            let context = command_api::ModCommandRunContext {
                origin: serde_json::json!({"kind":"plugin","name":plugin}),
                is_fullscreen: true,
                columns,
            };
            let (dispatch, settlement) = command_api::with_mod_command_capture(
                context,
                dispatcher.dispatch(text.clone(), cancel.clone()),
            )
            .await;
            match dispatch {
                lingxi_core::host::SlashDispatchResult::Handled { display } => {
                    let _ = turn_tx.send(tui::TurnEvent::SystemNotice {
                        body: client::protocol::text::ClientTextDto::from_code_units(
                            display.string_units("").unwrap_or_default(),
                        ),
                        is_error: false,
                    });
                    let fallback = || {
                        Ujp::object(vec![("text".to_owned(), display.clone())])
                            .expect("generated object contains one valid source JSON value")
                    };
                    let _ = settle.send(Ok(settlement.unwrap_or_else(fallback)));
                    continue;
                }
                lingxi_core::host::SlashDispatchResult::Failed { diagnostic } => {
                    let display = slash_failure_display(&diagnostic);
                    let _ = turn_tx.send(tui::TurnEvent::SystemNotice {
                        body: client::protocol::text::ClientTextDto::from_code_units(
                            display
                                .string_units("")
                                .expect("slash failure display is a root string"),
                        ),
                        is_error: true,
                    });
                    let _ = settle.send(Err(diagnostic));
                    continue;
                }
                lingxi_core::host::SlashDispatchResult::RunAsTurn { prompt } => {
                    mod_prompt = Some(prompt);
                    mod_settle = Some(settle);
                }
                lingxi_core::host::SlashDispatchResult::RunSkillAsTurn {
                    command,
                    body,
                    hook_messages,
                    skill,
                } => {
                    queued_inputs = Some(skill_prompt_inputs(command, body, hook_messages, skill));
                    mod_settle = Some(settle);
                }
                lingxi_core::host::SlashDispatchResult::Unknown { display, .. } => {
                    let _ = settle.send(Err(display));
                    continue;
                }
                lingxi_core::host::SlashDispatchResult::ParseFailure { input: _ } => {
                    let _ = settle.send(Err("Commands are in the form `/command [args]`".into()));
                    continue;
                }
                lingxi_core::host::SlashDispatchResult::NotASlashCommand => {
                    let _ = settle.send(Err(format!(
                        "{plugin}: queued command was not a slash command"
                    )
                    .into()));
                    continue;
                }
            }
        }
        if queued_inputs.is_some() && source_batch_runner.is_none() {
            if let Some(settle) = mod_settle.take() {
                let _ = settle.send(Err("source-preserving prompt batch runner is unavailable"
                    .to_owned()
                    .into()));
            }
            let _ = turn_tx.send(tui::TurnEvent::SystemNotice {
                body: "Could not run prompt: the source-preserving batch runner is unavailable"
                    .into(),
                is_error: true,
            });
            continue;
        }
        if let Some(host) = pending_slashes.loop_host.get() {
            host.refresh_session().await;
        }
        let resolved = match pending_slashes
            .loop_host
            .get()
            .map(|host| {
                if command.source == msgqueue::QueueSource::Cron
                    && !command.uuid.starts_with("loop-wakeup-")
                {
                    return host.resolve_scheduled(&text).map(Some);
                }
                host.begin(
                    (command.source == msgqueue::QueueSource::Cron
                        && command.uuid.starts_with("loop-wakeup-"))
                    .then_some(&text),
                    command.source == msgqueue::QueueSource::PromptInput && !command.is_meta,
                )
            })
            .transpose()
        {
            Ok(resolved) => resolved.flatten(),
            Err(error) => {
                if let Some(row_token) = transcript_row_token {
                    resolve_composer_admission(turn_tx, row_token, false);
                }
                let _ = turn_tx.send(tui::TurnEvent::SystemNotice {
                    body: error.to_string().into(),
                    is_error: true,
                });
                if let Some(settle) = mod_settle.take() {
                    let _ = settle.send(Err(error.to_string().into()));
                }
                continue;
            }
        };
        let text = mod_prompt
            .or_else(|| resolved.map(Into::into))
            .unwrap_or(text);
        let _ = turn_tx.send(tui::TurnEvent::TurnStartedWithCancel(cancel.clone()));
        queue.register_active_turn(cancel.clone()).await;
        if let Some(settle) = mod_settle.take() {
            let result = if command.uuid.starts_with("mod-prompt-") {
                Ujp::object(vec![("text".to_owned(), text.clone())])
                    .expect("prompt result preserves exact text source")
            } else {
                Ujp::parse("{}").expect("empty object is valid JSON")
            };
            let _ = settle.send(Ok(result));
        }
        let cancel_probe = cancel.clone();
        let result = crate::telemetry_host::with_request_span("tui", async {
            if let Some(host) = pending_slashes.loop_host.get().filter(|_| {
                command.source == msgqueue::QueueSource::Cron
                    || command.uuid.starts_with("goal-retry-")
            }) {
                orchestrator::mod_prompt_origin::with_origin(
                    serde_json::json!({"kind":"scheduled-trigger"}),
                    host.run_scheduled(&text, &command, cancel),
                )
                .await
            } else {
                let origin = mod_origin.unwrap_or_else(|| match command.source {
                    msgqueue::QueueSource::PromptInput => serde_json::json!({"kind":"composer"}),
                    msgqueue::QueueSource::Cron => serde_json::json!({"kind":"scheduled-trigger"}),
                    msgqueue::QueueSource::AgentSendMessage => serde_json::json!({"kind":"peer"}),
                    _ => serde_json::json!({"kind":"unclassified"}),
                });
                let in_human_turn = mod_as_user
                    || command.source == msgqueue::QueueSource::PromptInput && !command.is_meta;
                let native_source = if goal_proposal {
                    orchestrator::native_user_message_source::NativeUserMessageSource {
                        message_origin: Some(
                            Ujp::from_serde_value(&origin)
                                .expect("trusted goal origin is valid JSON"),
                        ),
                        prompt_source: None,
                    }
                } else {
                    cli_native_source_for_queued_prompt(
                        command.source,
                        command.is_meta,
                        mod_as_user,
                    )
                };
                let turn_result = if let Some(inputs) = queued_inputs {
                    let runner = source_batch_runner
                        .expect("batch runner availability was checked before turn admission");
                    orchestrator::native_user_message_source::with_queued_turn_authority(
                        in_human_turn,
                        orchestrator::native_user_message_source::with_source(
                            native_source,
                            orchestrator::mod_prompt_origin::with_origin(
                                origin,
                                runner.run_prompt_batch(inputs, cancel, Box::new(|| {})),
                            ),
                        ),
                    )
                    .await
                    .map(|_| ())
                    .map_err(|error| error.to_string())
                } else if let Some(row_token) = transcript_row_token {
                    if let Some(runner) = source_batch_runner {
                        orchestrator::native_user_message_source::with_source(
                            native_source,
                            orchestrator::mod_prompt_origin::with_origin(
                                origin,
                                run_composer_prompt(
                                    runner,
                                    text.clone(),
                                    &[],
                                    cancel,
                                    row_token,
                                    turn_tx,
                                    pending_slashes.admitted_rows.clone(),
                                ),
                            ),
                        )
                        .await
                        .map(|_| ())
                        .map_err(|error| error.to_string())
                    } else {
                        resolve_composer_admission(turn_tx, row_token, false);
                        Err("source-preserving composer runner is unavailable".to_string())
                    }
                } else {
                    orchestrator::native_user_message_source::with_source(
                        native_source,
                        orchestrator::mod_prompt_origin::with_origin(
                            origin,
                            orchestrator.run_queued_turn_streaming(&text, cancel, in_human_turn),
                        ),
                    )
                    .await
                    .map(|_| ())
                    .map_err(|error| error.to_string())
                };
                turn_result
            }
        })
        .await;
        if let Err(error) = result {
            let _ = turn_tx.send(tui::TurnEvent::TextDelta(error.to_string()));
            let _ = turn_tx.send(tui::TurnEvent::TurnEnded(
                lingxi_core::host::TurnOutcome::EndTurn,
            ));
        }
        if let Some(host) = pending_slashes.loop_host.get() {
            host.finish(&cancel_probe).await;
        }
        queue.clear_active_turn().await;
    }
}

async fn acquire_ordered_host_turn<'a>(
    gate: &'a tokio::sync::Mutex<()>,
    queue: &msgqueue::MessageQueueManager,
    orchestrator: &dyn OrchestratorHandle,
    source_batch_runner: Option<&dyn SourceBatchRunner>,
    tx: &tui_core::orchestrator_bridge::TurnSender,
    state: &HostPromptQueueState,
    reservation: PendingSlashReservation,
    cancel: &CancellationToken,
) -> Option<tokio::sync::MutexGuard<'a, ()>> {
    unless_cancelled(
        cancel,
        wait_for_submission_turn(state, reservation.sequence),
    )
    .await?;
    let guard = unless_cancelled(cancel, gate.lock()).await?;
    if state.shutdown.is_cancelled() {
        return None;
    }
    drain_teammate_prompts(queue, orchestrator, source_batch_runner, tx, state).await;
    if cancel.is_cancelled() {
        return None;
    }
    drop(reservation);
    start_host_turn(queue, tx, cancel).await;
    Some(guard)
}

type SessionSwitchGuard = Arc<
    std::sync::Mutex<
        Option<(
            tokio::sync::OwnedMutexGuard<()>,
            tokio::sync::OwnedRwLockWriteGuard<()>,
        )>,
    >,
>;

fn session_switch_fence(
    gate: Arc<tokio::sync::Mutex<()>>,
    incoming_gate: Arc<tokio::sync::RwLock<()>>,
    queue: Arc<msgqueue::MessageQueueManager>,
    state: Arc<HostPromptQueueState>,
) -> (
    Arc<dyn Fn(tui::app::SessionSwitchFenceAction) -> bool + Send + Sync>,
    SessionSwitchGuard,
) {
    use tui::app::SessionSwitchFenceAction;
    let held: SessionSwitchGuard = Arc::new(std::sync::Mutex::new(None));
    let fence_held = held.clone();
    let runtime = tokio::runtime::Handle::current();
    let callback = Arc::new(move |action| match action {
        SessionSwitchFenceAction::Acquire => {
            let Ok(guard) = gate.clone().try_lock_owned() else {
                return false;
            };
            let Ok(incoming) = runtime.block_on(async {
                tokio::time::timeout(
                    std::time::Duration::from_millis(750),
                    incoming_gate.clone().write_owned(),
                )
                .await
            }) else {
                return false;
            };
            let pending = {
                let order = state.order.lock().unwrap();
                !order.slashes.is_empty()
                    || !order.enqueuing.is_empty()
                    || !order.queued.is_empty()
                    || order.local_operations != 0
            };
            if pending
                || state.shutdown.is_cancelled()
                || !state.mod_commands.lock().unwrap().is_empty()
                || !state.mod_prompts.lock().unwrap().is_empty()
                || runtime.block_on(queue.has_main_thread_commands())
            {
                return false;
            }
            *fence_held.lock().unwrap() = Some((guard, incoming));
            true
        }
        SessionSwitchFenceAction::Abort => {
            fence_held.lock().unwrap().take();
            true
        }
        SessionSwitchFenceAction::Commit => {
            let queued = runtime.block_on(queue.has_main_thread_commands());
            let order = state.order.lock().unwrap();
            if !order.slashes.is_empty()
                || !order.enqueuing.is_empty()
                || !order.queued.is_empty()
                || order.local_operations != 0
                || !state.mod_commands.lock().unwrap().is_empty()
                || !state.mod_prompts.lock().unwrap().is_empty()
                || queued
            {
                drop(order);
                fence_held.lock().unwrap().take();
                return false;
            }
            state.shutdown.cancel();
            true
        }
    });
    (callback, held)
}

fn trim_decimal(mut rendered: String) -> String {
    while rendered.ends_with('0') {
        rendered.pop();
    }
    if rendered.ends_with('.') {
        rendered.pop();
    }
    rendered
}

fn format_token_count(value: Option<u64>) -> Option<String> {
    let value = value?;
    if value >= 1_000_000 {
        Some(format!(
            "{}M",
            trim_decimal(format!("{:.2}", value as f64 / 1_000_000.0))
        ))
    } else if value >= 1_000 {
        Some(format!(
            "{}K",
            trim_decimal(format!("{:.0}", value as f64 / 1_000.0))
        ))
    } else {
        Some(value.to_string())
    }
}

fn format_price(value: Option<f64>) -> Option<String> {
    value.map(|price| {
        let rendered = if price >= 1.0 {
            format!("{price:.2}")
        } else {
            format!("{price:.3}")
        };
        format!("${}", trim_decimal(rendered))
    })
}

fn reasoning_summary(spec: &lingxi_core::host::ReasoningControlSpec) -> Option<String> {
    let labels = spec
        .available
        .iter()
        .filter_map(|selection| match selection {
            lingxi_core::host::ReasoningSelection::Automatic => Some("auto".to_string()),
            lingxi_core::host::ReasoningSelection::Disabled => Some("off".to_string()),
            lingxi_core::host::ReasoningSelection::Enabled => Some("on".to_string()),
            lingxi_core::host::ReasoningSelection::Level { id } => Some(id.clone()),
            lingxi_core::host::ReasoningSelection::TokenBudget { tokens } => {
                Some(format!("{tokens}t"))
            }
        })
        .collect::<Vec<_>>();
    (!labels.is_empty()).then(|| labels.join(", "))
}

fn pricing_summary(pricing: Option<&lingxi_core::host::ModelPricing>) -> String {
    let Some(pricing) = pricing else {
        return "价格 未提供".to_string();
    };
    match pricing.billing_mode {
        lingxi_core::host::ModelBillingMode::Subscription => "价格 套餐/订阅内".to_string(),
        lingxi_core::host::ModelBillingMode::Free => "价格 免费".to_string(),
        lingxi_core::host::ModelBillingMode::Unknown => "价格 未提供".to_string(),
        lingxi_core::host::ModelBillingMode::PerToken => match (
            format_price(pricing.input_per_million),
            format_price(pricing.output_per_million),
        ) {
            (Some(input), Some(output)) => format!("价格 {input}/{output}"),
            _ => "价格 未提供".to_string(),
        },
    }
}

fn build_model_details(m: &lingxi_core::host::ModelListing) -> Vec<String> {
    let mut summary_bits = Vec::new();
    let mut details = Vec::new();

    let mut capabilities = Vec::new();
    if m.capabilities.tools {
        capabilities.push("tools");
    }
    if m.capabilities.vision {
        capabilities.push("image");
    }
    if m.capabilities.documents {
        capabilities.push("pdf");
    }
    if m.capabilities.structured_output {
        capabilities.push("json");
    }
    if !capabilities.is_empty() {
        summary_bits.push(capabilities.join("/"));
        details.push(format!("能力: {}", capabilities.join(", ")));
    }

    let mut limits = Vec::new();
    if let Some(context) = format_token_count(m.metadata.context_window_tokens) {
        limits.push(format!("ctx {context}"));
    }
    if let Some(max_input) = format_token_count(m.metadata.max_input_tokens) {
        limits.push(format!("in {max_input}"));
    }
    if let Some(max_output) = format_token_count(m.metadata.max_output_tokens) {
        limits.push(format!("out {max_output}"));
    }
    if !limits.is_empty() {
        let rendered = limits.join(" · ");
        summary_bits.push(rendered.clone());
        details.push(format!("Limits: {rendered}"));
    }

    let pricing = m.metadata.pricing.as_ref();
    summary_bits.push(pricing_summary(pricing));
    match pricing {
        Some(pricing) => {
            let mut price_bits = Vec::new();
            if let Some(input) = format_price(pricing.input_per_million) {
                price_bits.push(format!("输入 {input}"));
            }
            if let Some(output) = format_price(pricing.output_per_million) {
                price_bits.push(format!("输出 {output}"));
            }
            if let Some(cache_read) = format_price(pricing.cache_read_per_million) {
                price_bits.push(format!("cache读 {cache_read}"));
            }
            if let Some(cache_write) = format_price(pricing.cache_write_per_million) {
                price_bits.push(format!("cache写 {cache_write}"));
            }
            if let Some(reasoning) = format_price(pricing.reasoning_per_million) {
                price_bits.push(format!("thinking {reasoning}"));
            }
            if !price_bits.is_empty() {
                details.push(format!("价格: {} / 1M tok", price_bits.join(" · ")));
            }
            for tier in &pricing.tiers {
                let threshold = tier.context_threshold_tokens.to_string();
                details.push(format!(
                    "输入区间: ≥{threshold} 至 {}（整次请求） 输入 {} 输出 {}",
                    tier.max_input_tokens
                        .map(|n| n.to_string())
                        .unwrap_or_else(|| "无已知上界".into()),
                    format_price(tier.input_per_million).unwrap_or_else(|| "未提供".to_string()),
                    format_price(tier.output_per_million).unwrap_or_else(|| "未提供".to_string())
                ));
            }
        }
        None => details.push("价格: 未提供".to_string()),
    }

    if let Some(context) = &m.metadata.context_budget {
        details.push(format!(
            "上下文策略: {}，应用输入预算: {}，标准价格输入上限: {}",
            context.policy,
            format_token_count(context.effective_input_budget).unwrap_or_else(|| "未知".into()),
            context
                .standard_price_input_tokens
                .map(|n| n.to_string())
                .unwrap_or_else(|| "未提供".into())
        ));
    }

    if let Some(reasoning) = reasoning_summary(&m.reasoning) {
        details.push(format!("Reasoning: {reasoning}"));
    }
    if let Some(status) = m.metadata.status.as_deref() {
        details.push(format!("状态: {status}"));
    }
    if let Some(family) = m.metadata.family.as_deref() {
        details.push(format!("家族: {family}"));
    }
    if let Some(cutoff) = m.metadata.knowledge_cutoff.as_deref() {
        details.push(format!("知识截止: {cutoff}"));
    }
    if !m.metadata.input_modalities.is_empty() || !m.metadata.output_modalities.is_empty() {
        details.push(format!(
            "模态: in [{}] → out [{}]",
            m.metadata.input_modalities.join(", "),
            m.metadata.output_modalities.join(", ")
        ));
    }
    details.push(format!("模型 ID: {}", m.request_model));
    if let Some(description) = m.description.as_deref() {
        details.push(description.to_string());
    }

    let mut out = Vec::new();
    if !summary_bits.is_empty() {
        out.push(summary_bits.join(" · "));
    }
    out.extend(details);
    out
}

/// Execute the chosen mode. Returns the process exit code.
///
/// Print sessions enter the Harness headless runner. Interactive modes own their
/// runtime construction so callers can route to them without pre-building and
/// discarding a generic runtime.
pub async fn dispatch(
    mode: Mode,
    argv: &Argv,
    runtime: &Runtime,
    sink: Arc<dyn OutputSink>,
) -> i32 {
    match mode {
        Mode::Print(_) => {
            let (permission_mode, _) = crate::resolve_permission_mode(argv);
            crate::headless_host::run(argv, permission_mode).await
        }
        Mode::StdioRepl => {
            let _ = runtime;
            let _ = sink;
            run_stdio_repl(argv).await
        }
        Mode::Tui => run_tui(argv).await,
    }
}

pub(crate) async fn dispatch_interactive(mode: Mode, argv: &Argv) -> i32 {
    match mode {
        Mode::StdioRepl => run_stdio_repl(argv).await,
        Mode::Tui => run_tui(argv).await,
        Mode::Print(_) => {
            eprintln!("lingxi-cli: internal error: print mode requires a runtime");
            exit_codes::RUNTIME_ERROR
        }
    }
}

async fn run_stdio_repl(argv: &Argv) -> i32 {
    crate::startup_trace::mark("stdio_repl_start");
    crate::repl::run_repl(argv).await
}

async fn run_tui(argv: &Argv) -> i32 {
    crate::startup_trace::mark("tui_start");
    if !startup_preflight(argv).await {
        return exit_codes::RUNTIME_ERROR;
    }
    let tui_build = match crate::init::build_runtime_for_tui(argv).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("lingxi-cli: tui init failed: {e}");
            return exit_codes::RUNTIME_ERROR;
        }
    };
    // (M7 cc2.1.198) Register this interactive session in the cross-process
    // live-session registry (`~/.lingxi/sessions/<pid>.json`) so
    // `lingxi-cli agents --json` and the agents view can list it — the binary
    // registers every process the same way (observed `sessions/<pid>.json`
    // shape). Best-effort: a write failure never blocks the session; the record
    // is unlinked when the TUI returns.
    //
    // (M8 cc2.1.198) Live status refreshes: the registration is shared (`Arc`)
    // with the ratatui mount, whose channel forwarders rewrite
    // `status`/`updatedAt`/`statusUpdatedAt` on idle ↔ busy ↔ waiting transitions
    // (binary `mvn`, fed by the REPL status effect @222989611).
    // Capture the freshly-launched session id up front: it seeds the switch
    // loop's failed-switch fallback (finding #2) so a `/resume` to an unloadable
    // target re-mounts THIS session instead of exiting.
    let initial_session_id = tui_build.runtime.orchestrator.current_session_id().await;
    let session_registration = {
        let derived = std::env::current_dir()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()));
        let user_name = argv
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let display = user_name.or(derived.as_deref());
        let home = crate::run::lingxi_home_dir();
        let reg = Arc::new(crate::agents_registry::SessionRegistration::register(
            &home,
            Some(initial_session_id.to_string()).as_deref(),
            display,
        ));
        let dir = lingxi_core::host::live_sessions::LiveSessionDir::at_live(
            crate::agents_registry::sessions_dir(&home),
        );
        let claim = lingxi_core::host::live_sessions::install_process(
            dir,
            &initial_session_id.to_string(),
            user_name,
        );
        if let Some(claim) = claim {
            let source = if claim.notice.is_some() {
                "collision"
            } else {
                "user"
            };
            reg.set_name(&claim.name, source);
        } else if let Some(derived) = display {
            lingxi_core::host::live_sessions::set_process_name(derived);
        }
        ensure_live_messaging(
            &initial_session_id.to_string(),
            user_name,
            Some(&reg),
            tui_build.runtime.orchestrator.clone(),
        );
        reg
    };
    // FRESH launch: ratatui (`tui-rata`) is the only TUI backend. It drives the
    // live orchestrator directly via `tui_build`'s bridge channel; no replayed
    // scrollback (empty seed).
    let outcome = run_ratatui(tui_build, Some(session_registration.clone()), Vec::new()).await;
    // Inbox + live record stay up across in-process `/resume` remounts (same
    // pid). Unlink only after the switch loop exits so other sessions can
    // still find this process by name.
    let code = crate::run::drive_tui_switch_loop(
        argv,
        outcome,
        Some(initial_session_id.as_uuid()),
        Some(session_registration.clone()),
    )
    .await;
    session_registration.deregister();
    code
}

/// Process-wide `--messaging-socket-path <path>` override (cc 2.1.238
/// @307414302 — "Cross-session messaging server path: a Unix domain socket on
/// Mac/Linux, a \\.\pipe\ name on Windows (defaults to an auto-generated
/// path)"). Set once from argv in `run_cli`, before any inbox bind.
static MESSAGING_SOCKET_OVERRIDE: std::sync::OnceLock<std::path::PathBuf> =
    std::sync::OnceLock::new();

/// Record the `--messaging-socket-path` value. Idempotent: the first call wins,
/// matching the single top-level option the oracle carries.
pub(crate) fn set_messaging_socket_override(path: &str) {
    let _ = MESSAGING_SOCKET_OVERRIDE.set(std::path::PathBuf::from(path));
}

/// The `--messaging-socket-path` override, if one was given.
#[must_use]
pub(crate) fn messaging_socket_override() -> Option<std::path::PathBuf> {
    MESSAGING_SOCKET_OVERRIDE.get().cloned()
}

/// Bind the process UDS inbox and advertise it on the live session record.
pub(crate) fn ensure_live_messaging(
    session_id: &str,
    user_name: Option<&str>,
    registration: Option<&Arc<crate::agents_registry::SessionRegistration>>,
    receive_gate: Arc<dyn lingxi_core::host::uds_inbox::PeerReceiveGate>,
) {
    let home = crate::run::lingxi_home_dir();
    let dir = lingxi_core::host::live_sessions::LiveSessionDir::at_live(
        crate::agents_registry::sessions_dir(&home),
    );
    let previous_session_id = lingxi_core::host::live_sessions::process_session_id();
    let gate_slot = Arc::new(lingxi_core::host::uds_inbox::PeerReceiveGateSlot::new());
    gate_slot.set(receive_gate.clone());
    if lingxi_core::host::live_sessions::process_dir().is_none() {
        let claim =
            lingxi_core::host::live_sessions::install_process(dir.clone(), session_id, user_name);
        if let Some(claim) = claim {
            if let Some(reg) = registration {
                reg.set_name(
                    &claim.name,
                    if claim.notice.is_some() {
                        "collision"
                    } else {
                        "user"
                    },
                );
            }
        }
    } else if let Some(name) = user_name.filter(|s| !s.is_empty()) {
        lingxi_core::host::live_sessions::set_process_name(name);
    }
    let mut derived_name: Option<String> = None;
    if lingxi_core::host::live_sessions::process_name()
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
    {
        if let Some(derived) = user_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                std::env::current_dir()
                    .ok()
                    .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            })
        {
            lingxi_core::host::live_sessions::set_process_name(derived.clone());
            derived_name = Some(derived);
        }
    }
    let path = match lingxi_core::host::uds_inbox::process_socket_path() {
        Some(_) if previous_session_id.as_deref() != Some(session_id) => {
            match lingxi_core::host::uds_inbox::retarget_process_inbox_with_gate(
                session_id, gate_slot,
            ) {
                Ok(path) => Some(path),
                Err(error) => {
                    tracing::warn!(%error, "cross-session inbox could not follow session switch");
                    eprintln!(
                        "lingxi-cli: session switched, but cross-session inbox is unavailable: {error}"
                    );
                    None
                }
            }
        }
        Some(existing) => {
            lingxi_core::host::uds_inbox::set_process_inbox_receive_gate(receive_gate);
            Some(existing)
        }
        None => {
            // (CLI-12, cc2.1.238) `--messaging-socket-path <path>` overrides the
            // auto-generated `mum()` path; absent, the oracle's own default
            // applies (`lingxi_core::host::uds_inbox::default_socket_path`).
            let sock = messaging_socket_override().unwrap_or_else(|| {
                lingxi_core::host::uds_inbox::default_socket_path(std::process::id())
            });
            match lingxi_core::host::uds_inbox::start_process_inbox_for_session_with_gate(
                sock, session_id, gate_slot,
            ) {
                Ok(path) => Some(path),
                Err(error) => {
                    tracing::warn!(%error, "cross-session inbox unavailable");
                    eprintln!("lingxi-cli: cross-session inbox unavailable: {error}");
                    None
                }
            }
        }
    };
    lingxi_core::host::live_sessions::set_process_session_id(session_id);
    let name_source = derived_name.as_deref().map(|_| "derived");
    if let Some(reg) = registration {
        if let Some(path) = path.as_deref() {
            reg.set_messaging_socket(path);
        }
        reg.set_session_id(session_id);
        if let Some(name) = derived_name.as_deref().filter(|s| !s.trim().is_empty()) {
            reg.set_name(name, "derived");
        }
        if let Some(class) = lingxi_core::host::live_sessions::process_permission_class() {
            reg.set_permission_class(&class);
        }
    }
    let identity_result = dir.upsert_identity(
        std::process::id(),
        session_id,
        lingxi_core::host::live_sessions::process_name().as_deref(),
        name_source,
        path.as_deref(),
        lingxi_core::host::live_sessions::process_permission_class().as_deref(),
    );
    if path.is_none() {
        if let Err(error) = dir.clear_messaging_socket_if_session(std::process::id(), session_id) {
            tracing::warn!(%error, "stale live-session messaging socket could not be cleared");
            eprintln!(
                "lingxi-cli: session switched, but stale messaging presence could not be cleared: {error}"
            );
        }
        if identity_result.is_err() {
            if let Some(previous) = previous_session_id.as_deref() {
                let _ = dir.clear_messaging_socket_if_session(std::process::id(), previous);
            }
        }
    }
}

/// (iocraft → ratatui migration) Launch the `tui-rata` interactive chat wired
/// to the live orchestrator: the bridge receiver streams `TurnEvent`s into the
/// app, and each submit emits `TurnStarted` + spawns a streaming turn on the
/// same channel. The blocking ratatui loop runs on a `spawn_blocking` thread;
/// turns are spawned back onto the async runtime via the captured handle.
///
/// (M8 cc2.1.198) `registration` — when `Some`, the bridge + permission
/// channels are interposed with status forwarders that rewrite this session's
/// `sessions/<pid>.json` record on state changes (binary `mvn` + the REPL
/// status effect @222989611): `TurnStarted` → `busy`, `TurnEnded` → `idle`,
/// a pending permission exchange → `waiting` with `waitingFor: "permission
/// prompt"` (the binary's dialog-open reason), resolved exchange → `busy`.
/// How [`run_ratatui`] exited, so the mount caller
/// ([`crate::run::drive_tui_switch_loop`]) can either finish (returning the
/// process exit code) or follow an in-session `/resume` switch by re-mounting
/// the chosen session in-process (writer retargeted) — never an in-place
/// `resume_session` swap, which would fork the conversation across files.
/// The in-session live session state carried through a re-mount so the rebuilt
/// runtime keeps the user's mid-session toggles instead of reverting to the
/// boot/config defaults. `None` (the whole `Option`) on a cold `--resume` — the
/// runtime opens on config/CLI defaults, matching claude-code.
///
/// Rebuilding after a rewind retains the current session's live controls.
/// Switching sessions restores planning from the target transcript.
pub(crate) type RemountDraftStore = Arc<
    std::sync::Mutex<std::collections::HashMap<uuid::Uuid, Vec<tui::chat_widget::SwitchDraft>>>,
>;

fn save_owner_switch_drafts(
    store: &RemountDraftStore,
    owner: uuid::Uuid,
    mut drafts: Vec<tui::chat_widget::SwitchDraft>,
    admitted: &std::collections::HashSet<String>,
) {
    drafts.retain(|draft| {
        draft
            .row_token
            .as_ref()
            .is_none_or(|row| !admitted.contains(row))
    });
    for draft in &mut drafts {
        draft.row_token = None;
    }
    let mut store = store.lock().unwrap();
    if drafts.is_empty() {
        store.remove(&owner);
    } else {
        store.insert(owner, drafts);
    }
}

pub(crate) struct RemountState {
    pub draft_store: RemountDraftStore,
    /// Last admitted session workspace, retained across an empty rewind.
    pub cwd: std::path::PathBuf,
    /// The source selected for the outgoing mount, or its current writer path
    /// after a workspace retarget. Never re-resolve this session by UUID.
    pub transcript_path: Option<std::path::PathBuf>,
    /// Physical source already owned by the outgoing writer or read-only mount.
    pub transcript_authority: Option<session::jsonl::writer::TranscriptFileAuthority>,
    /// Only a mounted persistent writer may mutate its source on rewind.
    pub transcript_persistent: bool,
    /// Fixed ownership of the outgoing runtime, used only for an authenticated
    /// background worker remounting its originally admitted UUID.
    pub conversation_mode: lingxi_core::host::session_context::ConversationMode,
    /// Active `(request_model, provider_profile)` — `None` resolves the model
    /// by-id (no profile). Applied via `switch_model`.
    pub model: Option<(String, Option<String>)>,
    /// Exact explicit user model source for a hot in-process remount. Configured
    /// source remains owned by the rebuilt runtime's current settings.
    pub user_model_setting: Option<lingxi_core::host::ModelSourceBinding>,
    /// `/fast` toggle. Applied via `set_fast_mode`.
    pub fast_mode: bool,
    /// The planning flag and its owner are captured under the same lock.
    pub plan_owner: uuid::Uuid,
    pub plan_mode: bool,
    /// The live permission mode as a wire string (Shift+Tab indicator +
    /// enforcing gate), or `None` when no enforcing gate is wired. Carried so
    /// the re-mount restores the user's mid-session mode instead of resetting to
    /// the CLI/config default — applied to BOTH the rebuilt gate (enforcement)
    /// and the indicator seed on re-mount. See [`PermissionGate::permission_mode`].
    pub permission_mode: Option<String>,
    /// One-shot system notice appended to the re-mounted transcript (the
    /// `/branch` success confirmation — claude-code renders it in the NEW
    /// branch). `None` for /resume switches and rewinds.
    pub notice: Option<String>,
}

impl RemountState {
    pub(crate) fn plan_mode_for(&self, session_id: uuid::Uuid) -> Option<bool> {
        (self.plan_owner == session_id).then_some(self.plan_mode)
    }
}

pub(crate) enum RunOutcome {
    /// The TUI exited normally; carry the process exit code.
    Exit(i32),
    /// The `/resume` picker resolved to this session uuid; the caller re-mounts
    /// it in-process from the selected transcript, carrying the outgoing
    /// session's active [`RemountModel`].
    SwitchTo {
        target: uuid::Uuid,
        source_path: Option<std::path::PathBuf>,
        source_receipt: Option<crate::init::PublishedBranchSource>,
        state: Option<RemountState>,
    },
    /// The agents view selected a session. The switch loop resolves the live
    /// owner, attaches or queues an exact resume when appropriate, and only
    /// converts this to `SwitchTo` after proving the transcript unowned.
    OpenAgentSession {
        target: tui::bottom_pane::view::AgentSessionTarget,
        state: Option<RemountState>,
    },
    /// `/branch`: fork the session driving the loop into a new session and
    /// switch into it. [`crate::run::drive_tui_switch_loop`] creates the branch
    /// transcript from the CURRENT session, then re-mounts the new id via
    /// [`crate::run::mount_resumed_tui`]. `title` is the optional `/branch
    /// [name]` argument (`None` ⇒ derive the branch name from the first prompt).
    BranchFrom {
        title: Option<String>,
        state: Option<RemountState>,
    },
    /// `/rewind`: restore working tree and/or conversation to `message`, then
    /// re-mount via [`crate::run::mount_resumed_tui`], carrying the model.
    RewindTo {
        message: uuid::Uuid,
        scope: tui::bottom_pane::view::RewindScope,
        state: Option<RemountState>,
    },
}

pub(crate) async fn run_ratatui(
    tui_build: crate::init::TuiBuild,
    registration: Option<Arc<crate::agents_registry::SessionRegistration>>,
    resumed_messages: Vec<tui::RenderedMessage>,
) -> RunOutcome {
    run_ratatui_with_initial_prompt(tui_build, registration, resumed_messages, None).await
}

/// Mount the normal interactive TUI and submit one prompt after the terminal
/// and widget are live. Background PTY children use this rather than placing a
/// prompt on their argv, because argv prompt routing intentionally selects
/// print mode before the TUI can mount.
pub(crate) async fn run_ratatui_with_initial_prompt(
    tui_build: crate::init::TuiBuild,
    registration: Option<Arc<crate::agents_registry::SessionRegistration>>,
    resumed_messages: Vec<tui::RenderedMessage>,
    initial_prompt: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
) -> RunOutcome {
    run_ratatui_with_initial_state(
        tui_build,
        registration,
        resumed_messages,
        initial_prompt,
        None,
        None,
        Vec::new(),
    )
    .await
}

/// Monitor recovery independently so the TUI can answer its permission requests.
fn spawn_startup_recovery<F>(
    future: F,
    state: Arc<std::sync::atomic::AtomicU8>,
    errors: Arc<std::sync::Mutex<Option<String>>>,
) -> (tokio::task::AbortHandle, tokio::task::JoinHandle<()>)
where
    F: std::future::Future<Output = Result<(), String>> + Send + 'static,
{
    let replay = tokio::spawn(future);
    let abort = replay.abort_handle();
    let monitor = tokio::spawn(async move {
        match replay.await {
            Ok(Ok(())) => state.store(1, std::sync::atomic::Ordering::Release),
            result => {
                let error = match result {
                    Ok(Err(error)) => error,
                    Err(error) => format!("recovery task failed: {error}"),
                    Ok(Ok(())) => unreachable!(),
                };
                *errors.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(error);
                state.store(2, std::sync::atomic::Ordering::Release);
            }
        }
    });
    (abort, monitor)
}

/// A selection of the live owner is a no-op only after physical identity is
/// checked. The live writer may append after this check, so its bytes are not
/// frozen across a needless shutdown/remount.
pub(crate) fn selected_current_resume_owner(
    current_id: uuid::Uuid,
    selected_id: uuid::Uuid,
    selected: &session::jsonl::writer::TranscriptFileAuthority,
    active: Option<&session::jsonl::writer::TranscriptFileAuthority>,
) -> Result<bool, String> {
    if current_id != selected_id {
        return Ok(false);
    }
    let active = active.ok_or("The open session's transcript authority is unavailable")?;
    if !active.same_source(selected) {
        return Err("This session is already open from another transcript".into());
    }
    active.verify_current().map_err(|error| error.to_string())?;
    Ok(true)
}

/// Mount a TUI while restoring a durable foreground→background boundary.
pub(crate) async fn run_ratatui_with_initial_state(
    tui_build: crate::init::TuiBuild,
    registration: Option<Arc<crate::agents_registry::SessionRegistration>>,
    resumed_messages: Vec<tui::RenderedMessage>,
    initial_prompt: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
    handoff: Option<lingxi_core::host::BackgroundingSnapshot>,
    draft_store: Option<RemountDraftStore>,
    deferred_tools: Vec<lingxi_core::host::DeferredToolReplay>,
) -> RunOutcome {
    let draft_store = draft_store.unwrap_or_default();
    let owner_id = tui_build
        .runtime
        .orchestrator
        .current_session_id()
        .await
        .as_uuid();
    let switch_drafts = draft_store
        .lock()
        .unwrap()
        .get(&owner_id)
        .cloned()
        .unwrap_or_default();
    let switch_drafts_out = Arc::new(std::sync::Mutex::new(Vec::new()));
    let switch_drafts_output = switch_drafts_out.clone();
    let resume_transcript_path = tui_build.resume_transcript_path.clone();
    let resume_transcript_authority = tui_build.resume_transcript_authority.clone();
    let initial_draft = tui_build.initial_draft.clone();
    let message_anchor = tui_build.message_anchor.clone();
    let session_lifecycle = tui_build.runtime.session_lifecycle.clone();
    let policy_helper_refusal = tui_build.runtime.policy_helper_refusal.clone();
    let policy_semantic_worker_failure = tui_build
        .runtime
        .policy_helper_semantic_worker_failure
        .clone();
    // 0 = recovering, 1 = ready, 2 = failed. The TUI pumps real approval
    // channels during recovery, but cannot admit new work or switch owners.
    let recovery_state =
        (!deferred_tools.is_empty()).then(|| Arc::new(std::sync::atomic::AtomicU8::new(0)));
    let recovery_error = Arc::new(std::sync::Mutex::new(None::<String>));
    let exit_request_probe = {
        let refusal = policy_helper_refusal.clone();
        let semantic_worker_failure = policy_semantic_worker_failure.clone();
        let recovery_state = recovery_state.clone();
        Arc::new(move || {
            refusal.current().is_some()
                || semantic_worker_failure.current().is_some()
                || recovery_state
                    .as_ref()
                    .is_some_and(|state| state.load(std::sync::atomic::Ordering::Acquire) == 2)
        }) as Arc<dyn Fn() -> bool + Send + Sync>
    };
    let exit_task_registry = tui_build.runtime.task_registry.clone();
    let prompt_queue = Arc::new(msgqueue::MessageQueueManager::new());
    let teammate_turn_gate = Arc::new(tokio::sync::Mutex::new(()));
    let recovery_guard = if recovery_state.is_some() {
        Some(teammate_turn_gate.clone().lock_owned().await)
    } else {
        None
    };
    let incoming_gate = Arc::new(tokio::sync::RwLock::new(()));
    let pending_slashes = Arc::new(HostPromptQueueState::default());
    let (switch_fence, switch_guard) = session_switch_fence(
        teammate_turn_gate.clone(),
        incoming_gate.clone(),
        prompt_queue.clone(),
        pending_slashes.clone(),
    );
    let tui_admitted_rows = pending_slashes.admitted_rows.clone();
    let leader_mailbox = tui_build
        .runtime
        .coordinator
        .mailbox_router
        .get(&tui_build.runtime.coordinator.coordinator_id)
        .await;
    tui_build
        .runtime
        .orchestrator
        .set_mid_turn_input(Arc::new(TuiMsgQueueInput {
            queue: prompt_queue.clone(),
            state: pending_slashes.clone(),
        }));
    let queue_cancel_reason = orchestrator::prompt::mid_turn_input::CancelReasonFlag::new();
    tui_build
        .runtime
        .orchestrator
        .set_cancel_reason(queue_cancel_reason.clone());
    {
        let reason = queue_cancel_reason.clone();
        prompt_queue
            .set_now_abort_hook(Arc::new(move || {
                reason.set(orchestrator::prompt::mid_turn_input::CancelReason::QueueNowCommand);
            }))
            .await;
    }
    let concrete_orchestrator = tui_build.runtime.orchestrator.clone();
    let orchestrator: Arc<dyn OrchestratorHandle> = concrete_orchestrator.clone();
    let source_batch_runner: Arc<dyn SourceBatchRunner> = concrete_orchestrator.clone();
    // Boot permission mode + bypass-cycle availability for the indicator (Copy,
    // captured before `tui_build` is partly consumed below).
    let initial_permission_mode = tui_build.initial_permission_mode;
    let bypass_available = tui_build.bypass_available;
    // `I1(e)` — whether Shift+Tab may land on `auto` (claude-code `sKe`).
    let auto_available = tui_build.auto_available;
    lingxi_core::host::live_sessions::set_process_permission_mode(
        initial_permission_mode.wire_str(),
    );
    let current_session_id = orchestrator.current_session_id().await.to_string();
    ensure_live_messaging(
        &current_session_id,
        None,
        registration.as_ref(),
        concrete_orchestrator.clone(),
    );
    let status_writer = registration.as_ref().map(|registration| {
        let registration = Arc::clone(registration);
        StatusWriter::start(move |status, reason| registration.update_status(status, reason))
    });
    let (bridge_rx, permission_rx, ask_user_question_rx, computer_access_rx) = match status_writer
        .as_ref()
        .map(StatusWriter::sender)
    {
        Some(reg) => (
            spawn_status_bridge_forwarder(tui_build.bridge_rx, reg.clone()),
            spawn_status_permission_forwarder(tui_build.permission_rx, reg.clone()),
            spawn_status_ask_user_question_forwarder(tui_build.ask_user_question_rx, reg.clone()),
            spawn_status_computer_access_forwarder(tui_build.computer_access_rx, reg),
        ),
        None => (
            tui_build.bridge_rx,
            tui_build.permission_rx,
            tui_build.ask_user_question_rx,
            tui_build.computer_access_rx,
        ),
    };
    let workflow_events = tui_build.workflow_events;
    let turn_tx = tui_build.turn_tx;
    if orchestrator.plan_mode().await {
        let _ = turn_tx.send(tui::TurnEvent::PlanModeChanged(true));
    }
    let _ = pending_slashes.recovery_tx.set(turn_tx.clone());
    // (companyAnnouncements) The merged array, moved out before `tui_build` is
    // consumed further below; selected + rendered into the startup banner.
    let company_announcements = tui_build.company_announcements;
    let emoji_completion_enabled = tui_build.emoji_completion_enabled;
    let startup_view_mode = tui_build.startup_view_mode.clone();
    // (/permissions) The gate's live allow-rule bucket + the settings-file
    // roots the interactive editor writes to (same roots the AllowAlways
    // persist uses). Grabbed before `tui_build` is consumed further below.
    let permission_paths = tui_build.permission_paths.clone();
    let session_allow_rules = tui_build.session_allow_rules.clone();
    let agents_snapshot_provider = {
        let home = crate::run::lingxi_home_dir();
        let self_pid = i32::try_from(std::process::id()).unwrap_or(i32::MAX);
        let self_session_id = current_session_id.clone();
        Arc::new(move || {
            crate::background_dispatch::ensure_daemon_for_control(&home);
            crate::commands::agents::tui_agents_snapshot(
                &home,
                self_pid,
                Some(self_session_id.as_str()),
            )
        })
    };
    // (P1-08 runtime `/add-dir`) the live session-cwd cell + MCP registry the
    // `/add-dir` effect widens; cloned before `tui_build.runtime` is consumed.
    let permission_session_cwd = tui_build.runtime.session_cwd.clone();
    let remount_session_cwd = permission_session_cwd.clone();
    let permission_mcp_registry = tui_build.runtime.mcp_registry.clone();
    let permission_policy_gate = tui_build.runtime.enforcing_permission_gate.clone();
    // Native scrollback must resolve relative attachment paths against the
    // LIVE session cwd: `/cd` swaps this shared cell after the TUI mounts.
    // Keep the TUI independent of the concrete cell type by passing a small
    // read-only callback into its blocking render loop.
    let hyperlink_cwd_provider = {
        let session_cwd = permission_session_cwd.clone();
        std::sync::Arc::new(move || session_cwd.cwd())
            as std::sync::Arc<dyn Fn() -> std::path::PathBuf + Send + Sync>
    };
    // Read the enforcing gate on exit to snapshot the live permission mode
    // into `RemountState`, so an in-process `/resume`/`/branch`/`/rewind`
    // restores it instead of resetting to the CLI/config default.
    let carried_mode_gate = tui_build.runtime.enforcing_permission_gate.clone();
    // Cloned BEFORE `on_submit` (below) moves `turn_tx` into its closure.
    let notice_turn_tx = turn_tx.clone();
    let fusion_turn_tx = turn_tx.clone();
    let teammate_turn_tx = turn_tx.clone();
    let set_mode_turn_tx = turn_tx.clone();
    let switch_turn_tx = turn_tx.clone();
    let connect_turn_tx = turn_tx.clone();
    let permission_turn_tx = turn_tx.clone();
    let bash_turn_tx = turn_tx.clone();
    let compact_turn_tx = turn_tx.clone();
    let clear_tx = turn_tx.clone();
    let rename_turn_tx = turn_tx.clone();
    let fast_turn_tx = turn_tx.clone();
    let plan_turn_tx = turn_tx.clone();
    // (/reload-skills) The SAME shared `Arc<RwLock<CommandRegistry>>` the
    // dispatcher mutates, handed to the `ChatWidget` so `/reload-skills`
    // reloads the live registry. Cloned before `tui_build` is consumed.
    let command_registry = tui_build.runtime.dispatcher.registry();
    // (B4 Task 5 parity) Thread the composition root's shared subscription
    // slot so the widget's rate-limit composer reads the live snapshot at
    // compose time — same wiring as the iocraft `with_subscription` path.
    let subscription = tui_build.runtime.subscription.clone();
    // (/connect picker) Real per-provider login-method + availability maps,
    // cloned before `tui_build` is consumed further below — same convention
    // as `subscription` above.
    let connect_auth_methods = tui_build.runtime.provider_auth_methods.clone();
    let connect_availability = tui_build.runtime.provider_availability.clone();
    // (/connect async effects) Shared credential store + OAuth/Copilot
    // drivers for the real store-key / device-flow / browser sign-in
    // effects, wired below.
    let connect_key_store = tui_build.runtime.credentials.clone();
    let usage_accounts = cli_usage_accounts(crate::run::lingxi_home_dir(), &tui_build.runtime);
    // (`!` bash mode) Sandboxed bash runner for `!`-prefixed commands, cloned
    // before `tui_build` is consumed — same convention as the clusters above.
    let bash_runner = tui_build.runtime.bash_runner.clone();
    // (#3 shell-expansion) The shared prompt shell-expansion provider, cloned
    // before `tui_build` is consumed — threaded into the `ChatWidget` so a typed
    // `/commit` expands its embedded `!`git …`` bodies before submit.
    let shell_expansion = tui_build.runtime.shell_expansion.clone();
    let session = build_session_info(
        orchestrator.as_ref(),
        tui_build.runtime.model_provenance,
        tui_build.managed_model_allowlist,
        tui_build.managed_model_overrides,
    )
    .await;
    // (cc 2.1.218) Persistent prompt history: the GLOBAL
    // `~/.lingxi/history.jsonl` store (rows carry a `project` field), keyed to
    // this session id for the recall ordering + dedupe key. `None` under the
    // `CLAUDE_CODE_SKIP_PROMPT_HISTORY` escape hatch, keeping recall
    // session-local like the pre-store TUI.
    let prompt_history = if session::prompt_history::PromptHistoryStore::disabled_by_env() {
        None
    } else {
        let history_session_id = orchestrator.current_session_id().await.to_string();
        let history_cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        Some(std::sync::Arc::new(
            session::prompt_history::PromptHistoryStore::new(
                &crate::run::lingxi_home_dir(),
                &history_cwd,
                Some(history_session_id),
            ),
        ))
    };
    let handle = tokio::runtime::Handle::current();
    let switch_orch = orchestrator.clone();
    // Cloned here (before the turn closure takes ownership) for the
    // `AddDirectory` arm's `DirectoryAdded` hook fire.
    let permission_orch = concrete_orchestrator.clone();
    let switch_handle = handle.clone();
    let connect_handle = handle.clone();
    let permission_handle = handle.clone();
    let bash_handle = handle.clone();
    let summary_orch = orchestrator.clone();
    // (/compact) A handle + orchestrator clone for the off-loop `force_compact`
    // effect closure, and a clone threaded into the `ChatWidget` to drive the
    // read/inject OrchestratorHandle-backed commands. Both taken BEFORE
    // `on_submit` moves `orchestrator`/`handle` into its closure.
    let compact_orch = orchestrator.clone();
    let compact_handle = handle.clone();
    let clear_handle = handle.clone();
    let session_effects = Arc::new(TuiSessionEffects::default());
    let bash_effects = session_effects.clone();
    let compact_effects = session_effects.clone();
    let summarize_effects = session_effects.clone();
    let clear_effects = session_effects.clone();
    let rename_effects = session_effects.clone();
    let directory_effects = session_effects.clone();
    let rename_session_gate = teammate_turn_gate.clone();
    let directory_session_gate = teammate_turn_gate.clone();
    let summarize_orch = orchestrator.clone();
    let summarize_handle = handle.clone();
    let summarize_turn_tx = turn_tx.clone();
    let set_mode_handle = handle.clone();
    let set_mode_orch = orchestrator.clone();
    let set_mode_reg = registration.clone();
    let rename_orch = orchestrator.clone();
    let rename_reg = registration.clone();
    let rename_handle = handle.clone();
    let fast_orch = orchestrator.clone();
    let fast_handle = handle.clone();
    let plan_orch = orchestrator.clone();
    let plan_handle = handle.clone();
    // (registry slash dispatch) A fully-wired SHARED clone of the runtime's
    // dispatcher — it carries the SAME `Arc<RwLock<CommandRegistry>>` plus the
    // expansion hooks + shell-expansion provider — so a `/loop`/user-command/
    // skill typed in the TUI expands identically to the `-p` one-shot path.
    // Plus an orchestrator/handle/tx triplet for the off-loop dispatch closure.
    // All taken BEFORE `on_submit` moves `orchestrator`/`handle` into its closure.
    let dispatch_dispatcher = std::sync::Arc::new(tui_build.runtime.dispatcher.clone_shared());
    let mod_dispatcher: Arc<dyn lingxi_core::host::SlashCommandDispatcher> =
        dispatch_dispatcher.clone();
    let _ = pending_slashes.mod_dispatcher.set(mod_dispatcher);
    tui_build
        .runtime
        .mod_command_catalog
        .bind_queue(Arc::new(TuiModCommandQueue {
            queue: prompt_queue.clone(),
            state: pending_slashes.clone(),
        }));
    let dispatch_orch = orchestrator.clone();
    let dispatch_handle = handle.clone();
    let dispatch_turn_tx = turn_tx.clone();
    let rewake_orch = orchestrator.clone();
    let rewake_handle = handle.clone();
    let rewake_turn_tx = turn_tx.clone();
    // (/sandbox) The shared toggle cell threaded into the widget + clones for
    // the off-loop settings-persistence effect (mirrors the sibling triplets).
    let managed_sandbox = managed_setting_value(&tui_build.managed_settings, "sandbox/enabled")
        .is_some_and(|v| v.is_boolean());
    let sandbox_toggle = tui_build.runtime.sandbox_toggle.clone();
    tui::command::register_sandbox_toggle(sandbox_toggle.clone());
    let sandbox_toggle =
        (!managed_sandbox && tui_build.runtime.sandbox_desc_deps_ok).then_some(sandbox_toggle);
    // (/sandbox description fidelity) Register the static config flags the dynamic
    // `/sandbox` popup description renders (claude-code auto-allow / fallback).
    tui::command::register_sandbox_desc_flags(tui::command::SandboxDescFlags {
        auto_allow: tui_build.runtime.sandbox_desc_auto_allow,
        fallback_allowed: tui_build.runtime.sandbox_desc_fallback,
        deps_ok: tui_build.runtime.sandbox_desc_deps_ok,
        managed: managed_sandbox,
    });
    // (/tasks) The live background-task registry (already `TaskRegistryHandle`),
    // shared by the background snapshot pump and the widget's actions. A handle +
    // tx clone for the off-loop stop effect (mirrors the sandbox triplet).
    let task_registry_handle: std::sync::Arc<
        dyn lingxi_core::host::task_registry::TaskRegistryHandle,
    > = tui_build.runtime.task_registry.clone();
    if let Some(workflow_events) = workflow_events {
        spawn_workflow_event_forwarder(
            workflow_events,
            task_registry_handle.clone(),
            turn_tx.clone(),
        );
    }
    let task_handle = handle.clone();
    let task_turn_tx = turn_tx.clone();
    let agent_status_registry = task_registry_handle.clone();
    let agent_status_turn_tx = turn_tx.clone();
    let sandbox_paths = permission_paths.clone();
    let sandbox_handle = handle.clone();
    let sandbox_turn_tx = turn_tx.clone();
    let widget_orch = orchestrator.clone();
    // Setup and execution share the same admitted settings sources, while
    // writable strategy entries retain their individual source revisions.
    // Model candidates come from the live session catalog when setup opens.
    let plugin_archive_session = tui_build.runtime.plugin_archive_session.clone();
    let fusion_admin_context = tui::fusion::AVAILABLE.then(|| {
        let lingxi_home = permission_paths.lingxi_home.clone();
        let project_dir = permission_paths.cwd.clone();
        std::sync::Arc::new(configuration_admin::settings_bridge::SettingsContext {
            plugin_archive_session: plugin_archive_session.clone(),
            fusion_layers: Some(tui_build.fusion_layers),
            paths: configuration_admin::settings_bridge::SettingsPaths {
                lingxi_home,
                project_dir,
            },
            active: std::sync::Arc::new(std::sync::RwLock::new(tui_build.active_settings.clone())),
            managed: tui_build.managed_settings.clone(),
            managed_diagnostics: tui_build.managed_settings_diagnostics.clone(),
        })
    });
    let fusion_settings = fusion_admin_context.as_ref().map(|context| {
        let snapshot = load_fusion_setup_snapshot(context).unwrap_or_else(|error| {
            tracing::warn!(%error, "Could not load Fusion strategies");
            Default::default()
        });
        std::sync::Arc::new(std::sync::Mutex::new(snapshot))
    });
    // (/permissions) Preload the rule snapshot from the user/project/local
    // settings files into a shared slot.
    // `ChatWidget::cmd_permissions` reads a clone to seed the editor; the async
    // `on_permission_action` effect re-reads disk into this slot after each
    // edit so the NEXT `/permissions` open is current. Kept DISTINCT from the
    // startup `--resume` path (this is a settings read, not a session scan).
    let permission_snapshot = std::sync::Arc::new(std::sync::Mutex::new(
        tui::bottom_pane::permissions_editor_view::PermissionsSnapshot::load(&permission_paths),
    ));
    // (/plugin) Preload the installed-plugin list + enabled state for the
    // interactive manager; the `on_plugin_action` effect refreshes this slot
    // after each toggle. Scope roots: `home = ~/.lingxi` (user settings),
    // `cwd` = process dir (project/local settings), `plugins_dir = home/plugins`.
    let plugin_home = crate::run::lingxi_home_dir();
    let plugin_cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let plugin_dir = plugin_home.join("plugins");
    let plugin_snapshot = std::sync::Arc::new(std::sync::Mutex::new(
        load_plugins_snapshot(
            &plugin_dir,
            &plugin_home,
            &plugin_cwd,
            &plugin_archive_session,
        )
        .await,
    ));
    let plugin_snapshot_cb = plugin_snapshot.clone();
    let plugin_effect_home = plugin_home.clone();
    let plugin_effect_cwd = plugin_cwd.clone();
    let plugin_effect_dir = plugin_dir.clone();
    let plugin_effect_archive_session = plugin_archive_session.clone();
    let plugin_handle = handle.clone();
    let plugin_turn_tx = turn_tx.clone();
    let on_plugin_action = move |action: tui::bottom_pane::PluginAction| {
        let slot = plugin_snapshot_cb.clone();
        let home = plugin_effect_home.clone();
        let cwd = plugin_effect_cwd.clone();
        let dir = plugin_effect_dir.clone();
        let archive_session = plugin_effect_archive_session.clone();
        let tx = plugin_turn_tx.clone();
        plugin_handle.spawn(async move {
            run_plugin_action(action, &dir, &home, &cwd, &archive_session, &slot, tx).await;
        });
    };
    // (`/reload-plugins`) The retained plugin subsystem — `None` when plugins are
    // disabled for the session. The effect re-reads the on-disk enabled set and
    // applies pending enable/disable changes to the LIVE registries off-loop,
    // reporting the component tallies via `TurnEvent::SystemNotice` — same
    // off-loop shape as `on_plugin_action`, but a READ+RECONCILE against the
    // engine's live `PluginManager` rather than a settings-file write.
    let reload_plugin_runtime = tui_build.runtime.plugin_runtime.clone();
    let reload_command_registry = command_registry.clone();
    let reload_orchestrator = orchestrator.clone();
    let reload_handle = handle.clone();
    let reload_turn_tx = turn_tx.clone();
    let on_reload_plugins = move || {
        let rt = reload_plugin_runtime.clone();
        let registry = reload_command_registry.clone();
        let orchestrator = reload_orchestrator.clone();
        let tx = reload_turn_tx.clone();
        reload_handle.spawn(async move {
            run_reload_plugins(rt, registry, orchestrator, tx).await;
        });
    };
    let refresh_command_registry = command_registry.clone();
    let refresh_command_orchestrator = orchestrator.clone();
    let refresh_command_turn_tx = turn_tx.clone();
    let refresh_command_handle = handle.clone();
    let on_refresh_command_catalog = move || {
        let registry = refresh_command_registry.clone();
        let orchestrator = refresh_command_orchestrator.clone();
        let tx = refresh_command_turn_tx.clone();
        refresh_command_handle.spawn(async move {
            let commands = described_tui_commands(&registry, orchestrator.as_ref()).await;
            let _ = tx.send(tui::TurnEvent::CommandCatalogRefreshed { commands });
        });
    };
    // The first in-session picker snapshot belongs to the live runtime cwd;
    // the /cd effect refreshes it off the render thread after relocation.
    let resume_catalog_cwd = permission_session_cwd.cwd();
    let resume_catalog = crate::run::load_resume_catalog_for_cwd(&resume_catalog_cwd).await;
    let resume_rows = crate::run::map_resume_rows(&resume_catalog);
    let selected_resume_source = std::sync::Arc::new(std::sync::Mutex::new(None));
    let selected_resume_slot = selected_resume_source.clone();
    let resume_home = crate::run::lingxi_home_dir();
    let capture_orch = orchestrator.clone();
    let capture_concrete_orch = concrete_orchestrator.clone();
    let capture_handle = handle.clone();
    let initial_resume_authority = resume_transcript_authority.clone();
    let on_capture_resume = move |selection: &tui::resume::ResumeSelection| {
        let source = crate::init::capture_selected_cli_source(
            &resume_home,
            selection.uuid,
            &selection.transcript_path,
            Some(lingxi_core::host::session_context::ConversationMode::Code),
        )
        .map_err(|error| format!("Could not capture the selected session: {error}"))?;
        let current = capture_handle
            .block_on(capture_orch.current_session_id())
            .as_uuid();
        let active = match capture_concrete_orch.session_transcript_writer() {
            Some(writer) => writer.active_transcript_authority(),
            None if current == owner_id => initial_resume_authority.clone(),
            None => None,
        };
        if selected_current_resume_owner(
            current,
            selection.uuid,
            &source.authority,
            active.as_ref(),
        )? {
            return Ok(tui::app::ResumeDisposition::AlreadyCurrent);
        }
        *selected_resume_slot.lock().unwrap() = Some((selection.clone(), source));
        Ok(tui::app::ResumeDisposition::Switch)
    };
    let current_model = session
        .models
        .iter()
        .find(|m| m.is_current)
        .map_or_else(|| "(default)".to_string(), |m| m.display.clone());
    // Keep the selected product and provider visible on both a fresh mount
    // and a replay. The banner isn't a conversation row.
    let fresh_launch = resumed_messages.is_empty();
    let cwd = std::path::Path::new(&session.doctor.cwd);
    let directory = std::env::home_dir()
        .and_then(|home| cwd.strip_prefix(home).ok())
        .map(|relative| {
            std::path::Path::new("~")
                .join(relative)
                .display()
                .to_string()
        })
        .unwrap_or_else(|| session.doctor.cwd.clone());
    let provider = session
        .models
        .iter()
        .find(|m| m.is_current)
        .map(|m| m.provider_label.as_str())
        .filter(|name| !name.is_empty())
        .map(|name| format!(" · {name}"))
        .unwrap_or_default();
    let auto_notice = if fresh_launch
        && initial_permission_mode == permission::PermissionMode::Auto
        && migrations::global_config::global_config_path()
            .is_some_and(|path| claim_auto_notice(&path))
    {
        format!(
            "\n▎ Auto mode is on for this {} session.\n\
             ▎ Auto mode handles permission prompts automatically. Your permission rules still apply.\n\
             ▎ A tool call may be blocked or sent back to you for a decision.\n\
             ▎ Use /permissions to review your rules or Shift+Tab to switch modes.",
            branding::PRODUCT_NAME,
        )
    } else {
        String::new()
    };
    let mut initial = resumed_messages;
    initial.insert(
        0,
        tui::RenderedMessage::SystemText {
            body: format!(
                "✻ {} Code ({})\n  {current_model}{provider}\n  {directory}{auto_notice}",
                branding::PRODUCT_NAME,
                session.doctor.cli_version,
            ),
            timestamp: 0,
            is_error: false,
        },
    );
    // (companyAnnouncements) CC's `LVs`/`oip()` startup notice: select one of
    // the configured announcements (memoized on the process `Wxo` cache) and
    // render it as a dim startup-banner block. Just below the welcome header on
    // a fresh launch; top-of-feed (before the replayed history) on a resume.
    if let Some(msg) = build_company_announcement_message(company_announcements.as_deref()) {
        if fresh_launch {
            initial.push(msg);
        } else {
            initial.insert(0, msg);
        }
    }
    // (/fusion setup) A one-line startup notice when Fusion has no models
    // configured, rendered beside the announcement block above.
    //
    // Deliberately a NOTICE and not a prompt: a user who never runs Fusion
    // should not have to dismiss anything to start working, and the wizard
    // opens on its own the first time they actually try to use it
    // (`ChatWidget::cmd_fusion`). It is also silent once configured, so a
    // configured session never sees it. On a `--resume` it goes to the top of
    // the feed, like the announcement, rather than below the replayed history
    // where it would read as part of the old conversation.
    if let Some(body) = fusion_settings.as_ref().and_then(|snapshot| {
        lingxi_core::host::fusion_setup::startup_notice(&snapshot.lock().unwrap().roles)
    }) {
        let notice = tui::RenderedMessage::SystemText {
            body,
            timestamp: 0,
            is_error: false,
        };
        if fresh_launch {
            initial.push(notice);
        } else {
            initial.insert(0, notice);
        }
    }
    // Resume parity: if the cost tracker was seeded from a restored session
    // (`mount_resumed_tui`), surface its accumulated cost in the footer on the
    // very first frame — before any new turn — by emitting an initial
    // `CostUpdated`. A fresh session's tracker is zero, so this is a no-op
    // there. `turn_tx` and the widget's `bridge_rx` share one channel
    // (init.rs), so the event reaches the widget as soon as it starts draining.
    let initial_cost = orchestrator.snapshot_cost().await.total_usd;
    if initial_cost > 0.0 {
        let _ = turn_tx.send(tui::TurnEvent::CostUpdated(format!("${initial_cost:.4}")));
    }
    let _ = turn_tx.send(tui::TurnEvent::CommandCatalogRefreshed {
        commands: described_tui_commands(&command_registry, orchestrator.as_ref()).await,
    });
    let loop_host = crate::loop_wakeup::CliLoopHost::bind(
        &tui_build.runtime,
        prompt_queue.clone(),
        notice_turn_tx.clone(),
        queue_cancel_reason.clone(),
    )
    .await;
    let _ = pending_slashes.loop_host.set(loop_host.clone());
    let submit_pending_slashes = pending_slashes.clone();
    let submit_queue = prompt_queue.clone();
    let submit_turn_gate = teammate_turn_gate.clone();
    let submit_cancel_reason = queue_cancel_reason.clone();
    let submit_orchestrator = orchestrator.clone();
    let submit_source_batch_runner = source_batch_runner.clone();
    let on_submit = move |prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
                          row_token: String,
                          images: Vec<std::path::PathBuf>,
                          cancel: CancellationToken| {
        let orch = submit_orchestrator.clone();
        let tx = turn_tx.clone();
        let source_batch_runner = submit_source_batch_runner.clone();
        let queue = submit_queue.clone();
        let pending_slashes = submit_pending_slashes.clone();
        let reservation = PendingSlashReservation::new(&pending_slashes);
        let turn_gate = submit_turn_gate.clone();
        let cancel_reason = submit_cancel_reason.clone();
        handle.spawn(async move {
            let Some(_turn_guard) = acquire_ordered_host_turn(
                &turn_gate,
                &queue,
                orch.as_ref(),
                Some(source_batch_runner.as_ref()),
                &tx,
                &pending_slashes,
                reservation,
                &cancel,
            )
            .await
            else {
                resolve_composer_admission(&tx, row_token, false);
                return;
            };
            cancel_reason.reset();
            if let Some(host) = pending_slashes.loop_host.get() {
                host.refresh_session().await;
                let _ = host.begin(None, true);
            }
            let cancel_probe = cancel.clone();
            // Image-aware entry: with no images this is byte-identical to
            // `run_turn_streaming_with_cancel`; with pasted/attached images
            // they become `ContentBlock::Image` on the user message.
            if let Err(e) =
                with_cli_composer_native_source(orchestrator::mod_prompt_origin::with_origin(
                    serde_json::json!({"kind":"composer"}),
                    run_composer_prompt(
                        source_batch_runner.as_ref(),
                        prompt,
                        &images,
                        cancel,
                        row_token,
                        &tx,
                        pending_slashes.admitted_rows.clone(),
                    ),
                ))
                .await
            {
                // A HARD terminal error (rate limit, auth, model-unavailable, …)
                // propagates as `Err` WITHOUT being surfaced as an assistant
                // message or an `emit_end_turn` — unlike a graceful `model_error`,
                // which the orchestrator renders + ends itself. So the retry loop
                // could exhaust (e.g. "Retrying… attempt 10/10") and then hang the
                // spinner forever with no error shown. Surface it as the turn's
                // reply and end the turn so the spinner + any "Retrying…" status
                // clear.
                let _ = tx.send(tui::TurnEvent::TextDelta(format!("{e}")));
                let _ = tx.send(tui::TurnEvent::TurnEnded(
                    lingxi_core::host::TurnOutcome::EndTurn,
                ));
            }
            if let Some(host) = pending_slashes.loop_host.get() {
                host.finish(&cancel_probe).await;
            }
            queue.clear_active_turn().await;
            drain_teammate_prompts(
                &queue,
                orch.as_ref(),
                Some(source_batch_runner.as_ref()),
                &tx,
                &pending_slashes,
            )
            .await;
        });
    };
    let queued_prompt_orch = concrete_orchestrator.clone();
    let queued_prompt_gate = teammate_turn_gate.clone();
    let queued_pending_slashes = pending_slashes.clone();
    let queued_prompt_queue = prompt_queue.clone();
    let queued_prompt_handle = tokio::runtime::Handle::current();
    let queued_prompt_tx = notice_turn_tx.clone();
    let queued_task_registry = tui_build.runtime.task_registry.clone();
    let queued_source_batch_runner = source_batch_runner.clone();
    let on_queue_prompt = move |prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
                                row_token: String,
                                images: Vec<std::path::PathBuf>,
                                owner: CancellationToken| {
        let queue = queued_prompt_queue.clone();
        let orch = queued_prompt_orch.clone();
        let gate = queued_prompt_gate.clone();
        let pending_slashes = queued_pending_slashes.clone();
        let tx = queued_prompt_tx.clone();
        let source_batch_runner = queued_source_batch_runner.clone();
        let command = tui_prompt_command(prompt);
        pending_slashes
            .transcript_row_tokens
            .lock()
            .unwrap()
            .insert(command.uuid.clone(), row_token);
        let task_registry = queued_task_registry.clone();
        let publication = PendingPromptEnqueue::new(&pending_slashes, &command.uuid, owner);
        queued_prompt_handle.spawn(async move {
            queue.enqueue(command).await;
            if !lingxi_core::host::env::background_tasks_disabled() {
                task_registry
                    .background_all_tasks_with_reason(
                        lingxi_core::host::task_registry::TaskBackgroundReason::DeliverMessage,
                    )
                    .await;
            }
            drop(publication);
            discard_cancelled_queued_prompts(&queue, &pending_slashes).await;
            if !images.is_empty() {
                let _ = tx.send(tui::TurnEvent::SystemNotice {
                    body: "Queued text; pending image attachments are not supported yet."
                        .to_string()
                        .into(),
                    is_error: true,
                });
            }
            // A local slash may finish before this enqueue task is polled.
            // The same gate/barrier makes either ordering drain exactly once.
            if let Ok(_guard) = gate.try_lock() {
                drain_teammate_prompts(
                    &queue,
                    orch.as_ref(),
                    Some(source_batch_runner.as_ref()),
                    &tx,
                    &pending_slashes,
                )
                .await;
            }
        });
    };
    // One consumer preserves picker order across the live switch, persistence,
    // and the UI acknowledgement, without waiting for the running turn.
    let (model_selection_tx, mut model_selection_rx) =
        tokio::sync::mpsc::unbounded_channel::<(String, Option<String>, PendingLocalOperation)>();
    switch_handle.spawn(async move {
        while let Some((model, profile, _reservation)) = model_selection_rx.recv().await {
            match crate::model_selection::apply(
                switch_orch.as_ref(),
                &model,
                profile.as_deref(),
                crate::model_selection::settings_path().as_deref(),
            )
            .await
            {
                Ok(()) => {
                    let _ = switch_turn_tx.send(tui::TurnEvent::ModelChanged { model, profile });
                }
                Err(error) => {
                    let _ = switch_turn_tx.send(tui::TurnEvent::SystemNotice {
                        body: format!("Could not change model: {error}").into(),
                        is_error: true,
                    });
                }
            }
        }
    });
    let model_pending = pending_slashes.clone();
    let on_switch_model = move |model: String, profile: Option<String>| {
        if let Some(reservation) = PendingLocalOperation::try_new(&model_pending) {
            let _ = model_selection_tx.send((model, profile, reservation));
        }
    };
    // (/fusion setup async effect) The wizard
    // returns a save, the settings merge happens off the render loop, and the
    // result is reported into the transcript.
    let fusion_settings_cb = fusion_settings.clone();
    let on_fusion_setup_action = move |action: tui::bottom_pane::FusionSetupAction| {
        if let (Some(snapshot), Some(context)) = (&fusion_settings_cb, &fusion_admin_context) {
            run_fusion_setup_action(action, &fusion_turn_tx, snapshot, context);
        }
    };
    // (/connect async effects) The picker/
    // method/key views return a `ConnectAction` synchronously from the
    // blocking ratatui loop; the actual persistence (credential-store
    // write) and the OAuth/Copilot device-flow are async, so the action is
    // spawned back onto the captured runtime handle. Results land in the
    // transcript via `TurnEvent::SystemNotice` on the shared `turn_tx`.
    let connect_catalog_registry = tui_build.runtime.catalog_registry.clone();
    let connect_account_config = tui_build.provider_account_config.clone();
    let on_connect_action = move |action: tui::bottom_pane::ConnectAction| {
        let key_store = connect_key_store.clone();
        let catalog_registry = connect_catalog_registry.clone();
        let config = connect_account_config.clone();
        let tx = connect_turn_tx.clone();
        connect_handle.spawn(async move {
            run_connect_action(config, catalog_registry, action, key_store, tx).await;
        });
    };
    // (/permissions async effect) The editor returns a `PermissionAction`
    // synchronously from the blocking ratatui loop; the settings-file write is
    // async, so it is spawned onto the captured handle — same shape as
    // the other callbacks. Rule changes update the retained SDK policy and
    // the transport's allow cache in the same settings layer. The result lands in the
    // transcript via `TurnEvent::SystemNotice`, and the shared snapshot slot is
    // refreshed so the next `/permissions` open reflects the edit.
    let permission_pending = pending_slashes.clone();
    let permission_snapshot_cb = permission_snapshot.clone();
    let permission_paths_cb = permission_paths.clone();
    let on_permission_action = move |action: tui::bottom_pane::PermissionAction| {
        let refresh_resume = matches!(
            &action,
            tui::bottom_pane::PermissionAction::ChangeDirectory { .. }
        );
        let Some(reservation) = PendingLocalOperation::try_new(&permission_pending) else {
            return;
        };
        let paths = permission_paths_cb.clone();
        let allow_rules = session_allow_rules.clone();
        let tx = permission_turn_tx.clone();
        let snapshot = permission_snapshot_cb.clone();
        let session_cwd = permission_session_cwd.clone();
        let mcp_registry = permission_mcp_registry.clone();
        let policy_gate = permission_policy_gate.clone();
        let orch = permission_orch.clone();
        let effects = directory_effects.clone();
        let generation = effects.capture();
        let gate = directory_session_gate.clone();
        permission_handle.spawn(async move {
            let _reservation = reservation;
            // Transcript relocation must finish before clear switches writers.
            let _directory_guard = if matches!(
                &action,
                tui::bottom_pane::PermissionAction::ChangeDirectory { .. }
            ) {
                let Some(guard) = acquire_session_mutation(&gate, &effects, generation).await
                else {
                    return;
                };
                Some(guard)
            } else {
                None
            };
            run_permission_action(
                action,
                paths,
                allow_rules,
                tx.clone(),
                snapshot,
                session_cwd.clone(),
                mcp_registry,
                policy_gate,
                orch,
            )
            .await;
            if refresh_resume {
                let cwd = session_cwd.cwd();
                let catalog = crate::run::load_resume_catalog_for_cwd(&cwd).await;
                if session_cwd.cwd() == cwd {
                    let rows = crate::run::map_resume_rows(&catalog)
                        .into_iter()
                        .map(|row| (row.uuid, row.transcript_path, row.title, row.metadata_label))
                        .collect();
                    let _ = tx.send(tui::TurnEvent::ResumeCatalogRefreshed { cwd, rows });
                }
            }
        });
    };
    // (`!` bash mode) `!command` is submitted synchronously from the blocking
    // ratatui loop; the sandboxed run is async, so it is spawned onto the
    // captured handle and its captured stdout/stderr fold back into the
    // transcript via `TurnEvent::BashOutput` on the shared `turn_tx` — no LLM
    // turn, 1:1 with claude-code bash mode.
    let bash_pending = pending_slashes.clone();
    let on_bash = move |command: String| {
        let Some(reservation) = PendingLocalOperation::try_new(&bash_pending) else {
            return;
        };
        let runner = bash_runner.clone();
        let tx = bash_turn_tx.clone();
        let effects = bash_effects.clone();
        let generation = effects.capture();
        bash_handle.spawn(async move {
            let _reservation = reservation;
            run_tui_bash(runner.as_ref(), &command, &effects, generation, &tx).await;
        });
    };
    // (/compact async effect) `/compact` returns `ChatOutcome::Compact` from the
    // blocking ratatui loop; the actual `force_compact()` is a real,
    // potentially multi-second LLM summarization round-trip whose reqwest/
    // websocket sockets are registered on THIS runtime. It is spawned onto the
    // captured handle — never `block_on`'d on the render thread — so it runs on
    // the correct reactor and never freezes input. `ChatWidget` prevents a live
    // turn or second submission from overlapping this whole-history swap. The
    // summary (or failure) lands in the transcript via `TurnEvent::SystemNotice`
    // on the shared `turn_tx`, mirroring `command_api::builtins::compact`'s display text.
    let compact_pending = pending_slashes.clone();
    let on_compact = move |args: String, cancel: CancellationToken| {
        let Some(reservation) = PendingLocalOperation::try_new(&compact_pending) else {
            return;
        };
        let orch = compact_orch.clone();
        let tx = compact_turn_tx.clone();
        let effects = compact_effects.clone();
        let generation = effects.capture();
        compact_handle.spawn(async move {
            let _reservation = reservation;
            let custom = (!args.trim().is_empty())
                .then(|| lingxi_core::types::utf16_json::Utf16JsonProjection::from(args.clone()));
            let (body, is_error) = match orch
                .force_compact_with_instructions_and_cancel(custom.as_ref(), cancel)
                .await
            {
                Ok(_summary) => ("Compacted (ctrl+o to see full summary)".to_string(), false),
                // The per-class CC 2.1.217 failure display (hook reason
                // verbatim, exact cancel sentinel → `Compaction canceled.`,
                // `Error during compaction: …` passthrough) — shared with the
                // headless `/compact` handler.
                Err(e) => {
                    let raw = e.to_string();
                    (
                        command_api::builtins::compact::compact_failure_display(&raw),
                        command_api::builtins::compact::compact_failure_is_error(&raw),
                    )
                }
            };
            // Publish both old-session terminal effects before reset or drop both.
            effects.publish(
                generation,
                &tx,
                [
                    tui::TurnEvent::CompactEnded,
                    tui::TurnEvent::SystemNotice {
                        body: body.into(),
                        is_error,
                    },
                ],
            );
        });
    };
    // `/rewind` → "Summarize from here" / "Summarize up to here". Runs off the
    // render thread on the LIVE runtime, exactly like `/compact` above.
    //
    // ⛔ Deliberately NOT the `AppExit::Rewind` path: that unwinds the app loop
    // and re-mounts against a truncated transcript, and there would be nothing
    // left for the summarizer to read.
    let summarize_pending = pending_slashes.clone();
    let on_summarize = move |message: uuid::Uuid,
                             direction: lingxi_core::host::SummarizeDirection,
                             context: Option<String>,
                             cancel: CancellationToken| {
        let Some(reservation) = PendingLocalOperation::try_new(&summarize_pending) else {
            return;
        };
        let orch = summarize_orch.clone();
        let tx = summarize_turn_tx.clone();
        let effects = summarize_effects.clone();
        let generation = effects.capture();
        summarize_handle.spawn(async move {
            let _reservation = reservation;
            let context = context.map(lingxi_core::types::utf16_json::Utf16JsonProjection::from);
            let (body, is_error) = match orch
                .summarize_at(&message.to_string(), context.as_ref(), direction, cancel)
                .await
            {
                Ok(_summary) => ("Summarized (ctrl+o to see full summary)".to_string(), false),
                // `Vo`'s catch renders `Failed to summarize:\n${msg}`; the
                // per-class compaction mapping supplies the sentence, so a hook
                // block or a cancel still reads the way `/compact` does.
                Err(error) => {
                    let raw = error.to_string();
                    (
                        format!(
                            "Failed to summarize:\n{}",
                            command_api::builtins::compact::compact_failure_display(&raw)
                        ),
                        true,
                    )
                }
            };
            effects.publish(
                generation,
                &tx,
                [
                    tui::TurnEvent::CompactEnded,
                    tui::TurnEvent::SystemNotice {
                        body: body.into(),
                        is_error,
                    },
                ],
            );
        });
    };
    // `/rename [name]`: a bare invocation first runs the history-inert,
    // tool-denied `rename_generate_name` side query; either path then persists
    // the custom title off the render thread.
    let rename_pending = pending_slashes.clone();
    let on_rename = move |requested_name: String| {
        let Some(reservation) = PendingLocalOperation::try_new(&rename_pending) else {
            return;
        };
        let orch = rename_orch.clone();
        let tx = rename_turn_tx.clone();
        let rename_reg = rename_reg.clone();
        let effects = rename_effects.clone();
        let generation = effects.capture();
        let gate = rename_session_gate.clone();
        rename_handle.spawn(async move {
            let _reservation = reservation;
            let name = if requested_name.trim().is_empty() {
                match orch.generate_session_name().await {
                    Ok(Some(name)) => name,
                    Ok(None) => {
                        effects.publish(generation, &tx, [tui::TurnEvent::SystemNotice {
                            body: "Could not generate a name: no conversation context yet. Usage: /rename <name>".to_string().into(),
                            is_error: false,
                        }]);
                        return;
                    }
                    Err(_) => {
                        effects.publish(generation, &tx, [tui::TurnEvent::SystemNotice {
                            body: "Error renaming session".to_string().into(), is_error: true,
                        }]);
                        return;
                    }
                }
            } else {
                requested_name.trim().to_string().into()
            };
            // A generated name still belongs to the session whose history
            // produced it. Serialize its durable write with clear and reject
            // it when reset won the gate while the name was being generated.
            let Some(_guard) = acquire_session_mutation(&gate, &effects, generation).await else { return; };
            let (body, is_error) = match orch.rename_session(name.clone()).await {
                Ok(()) => {
                    let advertised = if let Some(name_text) = command_source_utf8(&name) {
                        if let Some(dir) = lingxi_core::host::live_sessions::process_dir() {
                            let sid = lingxi_core::host::live_sessions::process_session_id()
                                .unwrap_or_default();
                            match dir.claim_unique_name(&name_text, &sid, std::process::id()) {
                                Ok(claim) => {
                                    lingxi_core::host::live_sessions::set_process_name(
                                        claim.name.clone(),
                                    );
                                    if let Some(reg) = rename_reg.as_ref() {
                                        reg.set_name(
                                            &claim.name,
                                            if claim.notice.is_some() {
                                                "collision"
                                            } else {
                                                "user"
                                            },
                                        );
                                    }
                                    if let Some(notice) = claim.notice {
                                        effects.publish(
                                            generation,
                                            &tx,
                                            [tui::TurnEvent::SystemNotice {
                                                body: notice.into(),
                                                is_error: false,
                                            }],
                                        );
                                    }
                                    claim.name
                                }
                                Err(_) => name_text,
                            }
                        } else {
                            name_text
                        }
                    } else {
                        name.string_at("").unwrap_or_default().to_owned()
                    };
                    (format!("Session renamed to: {advertised}"), false)
                }
                Err(_e) => ("Error renaming session".to_string(), true),
            };
            effects.publish(
                generation,
                &tx,
                [tui::TurnEvent::SystemNotice {
                    body: body.into(),
                    is_error,
                }],
            );
        });
    };
    // (/fast async effect) `/fast [on|off]` returns `ChatOutcome::FastMode` from
    // the blocking ratatui loop; the flag flip (and, for a bare `/fast`, the
    // read of the current value) runs off the render thread on the captured
    // handle (doctrine: side-effects go off-loop). The applied state is reported
    // via `TurnEvent::SystemNotice`. `None` = toggle; `Some(target)` = set.
    let fast_pending = pending_slashes.clone();
    let on_fast_mode = move |target: Option<bool>| {
        let Some(reservation) = PendingLocalOperation::try_new(&fast_pending) else {
            return;
        };
        let orch = fast_orch.clone();
        let tx = fast_turn_tx.clone();
        fast_handle.spawn(async move {
            let _reservation = reservation;
            let desired = match target {
                Some(v) => v,
                None => !orch.fast_mode().await,
            };
            let (body, is_error) = match orch.set_fast_mode(desired).await {
                Ok(()) => (
                    if desired {
                        "\u{26a1} Fast mode ON".to_string()
                    } else {
                        "Fast mode OFF".to_string()
                    },
                    false,
                ),
                Err(_e) => ("Error toggling fast mode".to_string(), true),
            };
            let _ = tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
                body: body.into(),
                is_error,
            });
        });
    };
    // Planning controls and plan-file actions use the current orchestrator.
    let plan_pending = pending_slashes.clone();
    let on_plan_mode = move |args: String| {
        let Some(reservation) = PendingLocalOperation::try_new(&plan_pending) else {
            return;
        };
        let orch = plan_orch.clone();
        let tx = plan_turn_tx.clone();
        plan_handle.spawn(async move {
            let _reservation = reservation;
            let enable = args.trim() != "off";
            if !enable || !orch.plan_mode().await {
                match orch.set_plan_mode(enable).await {
                    Ok(()) => {
                        let _ = tx.send(tui::TurnEvent::PlanModeChanged(enable));
                        let _ = tx.send(tui::TurnEvent::SystemNotice {
                            body: if enable {
                                "Enabled plan mode"
                            } else {
                                "Disabled plan mode"
                            }
                            .to_string()
                            .into(),
                            is_error: false,
                        });
                    }
                    Err(error) => {
                        let _ = tx.send(tui::TurnEvent::SystemNotice {
                            body: format!("Could not change plan mode: {error}").into(),
                            is_error: true,
                        });
                    }
                }
                return;
            }

            let action = args.split_whitespace().next().unwrap_or("");
            let plan = match orch.current_plan().await {
                Ok(plan) => plan,
                Err(_) => {
                    let _ = tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
                        body: "Could not read the current plan".to_string().into(),
                        is_error: true,
                    });
                    return;
                }
            };
            let (body, is_error) = match plan {
                None => (
                    "Already in plan mode. No plan written yet.".to_string(),
                    false,
                ),
                Some(plan) if action == "open" => match orch.open_plan_editor().await {
                    Ok(outcome) if outcome.exit_code == 0 => (
                        format!("Opened plan in editor: {}", plan.path.display()),
                        false,
                    ),
                    Ok(_) | Err(_) => ("Could not open plan in editor".to_string(), true),
                },
                Some(_) if action == "share" => (
                    "Publishing plans is not available in this session.".to_string(),
                    false,
                ),
                Some(plan) => (render_plan_snapshot(&plan), false),
            };
            let _ = tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
                body: body.into(),
                is_error,
            });
        });
    };
    // Shift+Tab changes only the live permission mode.
    let set_mode_pending = pending_slashes.clone();
    let on_set_permission_mode = move |mode: String| {
        let Some(reservation) = PendingLocalOperation::try_new(&set_mode_pending) else {
            return;
        };
        let orch = set_mode_orch.clone();
        let tx = set_mode_turn_tx.clone();
        let set_mode_reg = set_mode_reg.clone();
        set_mode_handle.spawn(async move {
            let _reservation = reservation;
            if let Err(e) = orch.set_permission_mode(&mode).await {
                let _ = tx.send(tui::TurnEvent::SystemNotice {
                    body: format!("Could not change permission mode: {e}").into(),
                    is_error: true,
                });
            } else {
                crate::permission_mode_preference::remember(&mode);
                lingxi_core::host::live_sessions::set_process_permission_mode(&mode);
                if let Some(reg) = set_mode_reg.as_ref() {
                    reg.set_permission_class(
                        lingxi_core::host::live_sessions::permission_class_for(&mode),
                    );
                }
            }
            if let Some(mode) = orch.permission_mode().await {
                let _ = tx.send(tui::TurnEvent::PermissionModeChanged(mode));
            }
        });
    };
    // Clear owns the same turn gate as foreground submission. The widget
    // cancels old owners before asking and admits no new input until this ACK.
    let clear_orch = concrete_orchestrator.clone();
    let clear_gate = teammate_turn_gate.clone();
    let clear_queue = prompt_queue.clone();
    let clear_state = pending_slashes.clone();
    let clear_registration = registration.clone();
    let clear_status = status_writer.as_ref().map(StatusWriter::sender);
    let clear_home = tui_build.permission_paths.lingxi_home.clone();
    let clear_cwd = tui_build.runtime.session_cwd.clone();
    let on_clear_session = move |title: Option<String>| {
        // Fence UI-only async producers immediately, before awaiting SDK owners.
        clear_effects.invalidate();
        let orch = clear_orch.clone();
        let tx = clear_tx.clone();
        let gate = clear_gate.clone();
        let queue = clear_queue.clone();
        let state = clear_state.clone();
        let registration = clear_registration.clone();
        let status = clear_status.clone();
        let home = clear_home.clone();
        let cwd = clear_cwd.clone();
        clear_handle.spawn(async move {
            let _guard = tokio::select! {
                biased;
                _ = state.shutdown.cancelled() => return,
                guard = gate.lock() => guard,
            };
            queue.clear().await;
            let old_session_id = orch.current_session_id().await.as_uuid().to_string();
            match clear_tui_backend(orch.as_ref(), title.as_deref()).await {
                Ok(session_id) => {
                    // The PID record is about to point at a new session. Flush
                    // queued idle notifications while it still names the old one.
                    if let Some(status) = status {
                        status.flush().await;
                    }
                    ensure_live_messaging(&session_id, None, registration.as_ref(), orch.clone());
                    let cwd = cwd.cwd();
                    let background_error =
                        crate::background_launch::refresh_current_background_session(
                            &old_session_id,
                            &session_id,
                            &cwd,
                        )
                        .err();
                    // The SDK reset committed even if host bookkeeping fails.
                    // ACK first so a following notice survives the UI clear.
                    let _ = tx.send(tui::TurnEvent::SessionCleared {
                        session_id,
                        home,
                        cwd,
                    });
                    let _ = tx.send(tui::TurnEvent::PlanModeChanged(orch.plan_mode().await));
                    if let Some(error) = background_error {
                        let _ = tx.send(tui::TurnEvent::SystemNotice {
                            body: format!("Could not update background session identity: {error}")
                                .into(),
                            is_error: true,
                        });
                    }
                    if let Some(host) = state.loop_host.get() {
                        host.refresh_session().await;
                    }
                }
                Err(error) => {
                    let _ = tx.send(tui::TurnEvent::SessionClearFailed(error));
                }
            }
        });
    };
    // (/sandbox) The live toggle already flipped in the widget (a lock-free
    // AtomicBool store); this closure only PERSISTS the choice / appends an
    // exclude to the settings files off the render thread, reporting via
    // `TurnEvent::SystemNotice` — same off-loop shape as `on_permission_action`.
    let (sandbox_tx, mut sandbox_rx) = tokio::sync::mpsc::unbounded_channel();
    let failure_tx = sandbox_turn_tx.clone();
    let sandbox_writer = sandbox_handle.spawn(async move {
        while let Some(action) = sandbox_rx.recv().await {
            run_sandbox_action(action, sandbox_paths.clone(), sandbox_turn_tx.clone()).await;
        }
    });
    let on_sandbox_action = move |action: tui::chat_widget::SandboxAction| {
        if sandbox_tx.send(action).is_err() {
            let _ = failure_tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
                body: "Sandbox settings writer unavailable".into(),
                is_error: true,
            });
        }
    };
    // (/tasks) The picker returns a `TaskAction` synchronously from the blocking
    // ratatui loop; the kill (abort the background task + mark it `killed` in
    // the registry) is async, so it is spawned onto the captured handle — same
    // off-loop shape as `on_permission_action`. The result lands in the
    // transcript via `TurnEvent::SystemNotice`.
    let task_registry_effect = task_registry_handle.clone();
    // A rejected stop leaves the registry unchanged. Force the next
    // authoritative snapshot to undo the picker's optimistic "killed" row.
    let refresh_tasks = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let refresh_after_stop = refresh_tasks.clone();
    let task_message_orchestrator = orchestrator.clone();
    let on_task_action = move |action: tui::bottom_pane::TaskAction| {
        let registry = task_registry_effect.clone();
        let refresh = refresh_after_stop.clone();
        let task_message_orchestrator = task_message_orchestrator.clone();
        let tx = task_turn_tx.clone();
        task_handle.spawn(async move {
            let (body, is_error) = match action {
                tui::bottom_pane::TaskAction::Kill { task_id } => {
                    // The picker is a USER gesture, retaining the user-stop reason.
                    let result = registry.kill_with_reason(&task_id, "user").await;
                    refresh.store(true, std::sync::atomic::Ordering::Release);
                    match result {
                        Ok(_) => (format!("Stopped task {task_id}"), false),
                        Err(error) => (format!("Could not stop task {task_id}: {error}"), true),
                    }
                }
                tui::bottom_pane::TaskAction::Message { task_id, message } => {
                    if !task_message_orchestrator.workspace_trusted().await {
                        let _ = tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
                            body: "Trust this workspace before messaging a task".into(),
                            is_error: true,
                        });
                        return;
                    }
                    let message =
                        lingxi_core::types::utf16_json::Utf16JsonProjection::from(message);
                    match registry.send_human_task_message(&task_id, &message).await {
                        Ok(()) => (format!("Message accepted for task {task_id}"), false),
                        Err(error) => (format!("Could not message task {task_id}: {error}"), true),
                    }
                }
            };
            let _ = tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
                body: body.into(),
                is_error,
            });
        });
    };
    // (registry slash dispatch) `/loop`, user commands, skills, and plugin/
    // bundled commands are NOT in the TUI's static BUILTIN table. The widget
    // echoes the invocation and hands the raw input back as
    // `ChatOutcome::DispatchSlash`; here we run it through the live shared
    // dispatcher OFF the render thread — mirroring the `-p` path's
    // `run_slash_command`. A `type:"prompt"` command's expanded prompt runs as a
    // turn; a local command's output / the unknown-command literal surfaces via
    // `TurnEvent::SystemNotice`.
    let dispatch_pending_slashes = pending_slashes.clone();
    let dispatch_queue = prompt_queue.clone();
    let dispatch_turn_gate = teammate_turn_gate.clone();
    let dispatch_cancel_reason = queue_cancel_reason.clone();
    let dispatch_source_batch_runner = source_batch_runner.clone();
    let (audio_services, audio_credentials, _) = tui_build.runtime.audio_provider_services();
    let audio_host = Arc::new(audio_provider::AudioProviderHost::from_provider_services(
        audio_services,
        audio_credentials,
    ));
    let audio_cwd = tui_build.runtime.session_cwd.clone();
    let dispatch_concrete_orchestrator = concrete_orchestrator.clone();
    let on_dispatch_slash =
        move |input: lingxi_core::types::utf16_json::Utf16JsonProjection,
              images: Vec<std::path::PathBuf>,
              control: tui::chat_widget::PendingSlashDispatch| {
            let token = control.cancellation.clone();
            let image_restore_id = control.image_restore_id;
            let pending_slashes = dispatch_pending_slashes.clone();
            let reservation = PendingSlashReservation::new(&pending_slashes);
            let dispatcher = dispatch_dispatcher.clone();
            let orch = dispatch_orch.clone();
            let concrete_orch = dispatch_concrete_orchestrator.clone();
            let audio_host = audio_host.clone();
            let audio_cwd = audio_cwd.clone();
            let tx = dispatch_turn_tx.clone();
            let source_batch_runner = dispatch_source_batch_runner.clone();
            let queue = dispatch_queue.clone();
            let turn_gate = dispatch_turn_gate.clone();
            let cancel_reason = dispatch_cancel_reason.clone();
            dispatch_handle.spawn(async move {
                use lingxi_core::host::SlashCommandDispatcher;
                // Keep dispatch cancellation independent from the active turn. A
                // completed token also lets the widget discard its pending slot.
                let completion = control.completed.drop_guard();
                let columns = crossterm::terminal::size()
                    .map(|(columns, _)| columns.max(1))
                    .unwrap_or(80);
                let context = command_api::ModCommandRunContext {
                    origin: serde_json::json!({"kind":"composer"}),
                    is_fullscreen: true,
                    columns,
                };
                let fallback_input = input.clone();
                let Some(result) = unless_cancelled(&token, async {
                    if let Some(args) = input.string_at("").and_then(|s| s.strip_prefix("/audio "))
                    {
                        let session = concrete_orch.current_audio_binding().await.ok();
                        let display =
                            crate::audio::run(args, &audio_host, session, &audio_cwd.cwd()).await;
                        return lingxi_core::host::SlashDispatchResult::Handled {
                            display: display.into(),
                        };
                    }
                    command_api::with_mod_command_context(
                        context,
                        dispatcher.dispatch(input, token.clone()),
                    )
                    .await
                })
                .await
                else {
                    resolve_slash_images(&tx, image_restore_id, Some(images));
                    discard_cancelled_queued_prompts(&queue, &pending_slashes).await;
                    return;
                };
                if let Some(host) = pending_slashes.loop_host.get() {
                    host.refresh_session().await;
                }
                let local_image_resolution = local_slash_image_resolution(&result);
                let prompt = slash_model_prompt(result, fallback_input, &tx);
                if prompt.is_none() {
                    // Successful local commands are consumed like a normal
                    // submit. A failed or unrecognized dispatch did not become
                    // a model prompt, so return its own attachment batch.
                    let image_paths = match local_image_resolution
                        .expect("a local slash result has an image disposition")
                    {
                        LocalSlashImageResolution::Consume => None,
                        LocalSlashImageResolution::Restore => Some(images),
                    };
                    resolve_slash_images(&tx, image_restore_id, image_paths);
                    drop(completion);
                    drop(reservation);
                    // Local results are responsive and own no model lifecycle.
                    // Ordered reservations still protect any earlier prompts.
                    if let Ok(_guard) = turn_gate.try_lock() {
                        drain_teammate_prompts(
                            &queue,
                            orch.as_ref(),
                            Some(source_batch_runner.as_ref()),
                            &tx,
                            &pending_slashes,
                        )
                        .await;
                    }
                    discard_cancelled_queued_prompts(&queue, &pending_slashes).await;
                    return;
                }
                let Some(_turn_guard) = acquire_ordered_host_turn(
                    &turn_gate,
                    &queue,
                    orch.as_ref(),
                    Some(source_batch_runner.as_ref()),
                    &tx,
                    &pending_slashes,
                    reservation,
                    &token,
                )
                .await
                else {
                    resolve_slash_images(&tx, image_restore_id, Some(images));
                    discard_cancelled_queued_prompts(&queue, &pending_slashes).await;
                    return;
                };
                let prompt = prompt.unwrap();
                cancel_reason.reset();
                if let Some(host) = pending_slashes.loop_host.get() {
                    host.refresh_session().await;
                    let _ = host.begin(None, true);
                }
                let cancel_probe = token.clone();
                let turn_result = match prompt {
                    SlashModelTurn::Prompt(prompt) => {
                        orchestrator::native_user_message_source::with_source(
                            orchestrator::native_user_message_source::human(),
                            orchestrator::mod_prompt_origin::with_origin(
                                serde_json::json!({"kind":"composer"}),
                                run_slash_prompt_with_images(
                                    concrete_orch.as_ref(),
                                    &prompt,
                                    images,
                                    token,
                                    &tx,
                                    image_restore_id,
                                ),
                            ),
                        )
                        .await
                        .map(|_| ())
                        .map_err(|error| {
                            lingxi_core::host::HandleError::ActionFailed(error.to_string())
                                .to_string()
                        })
                    }
                    SlashModelTurn::Batch(inputs) => {
                        orchestrator::native_user_message_source::with_source(
                            orchestrator::native_user_message_source::human(),
                            orchestrator::mod_prompt_origin::with_origin(
                                serde_json::json!({"kind":"composer"}),
                                run_slash_prompt_batch_with_images(
                                    source_batch_runner.as_ref(),
                                    inputs,
                                    images,
                                    token,
                                    &tx,
                                    image_restore_id,
                                ),
                            ),
                        )
                        .await
                        .map(|_| ())
                        .map_err(|error| error.to_string())
                    }
                };
                if let Err(e) = turn_result {
                    let _ = tx.send(tui::TurnEvent::TextDelta(e.to_string()));
                    let _ = tx.send(tui::TurnEvent::TurnEnded(
                        lingxi_core::host::TurnOutcome::EndTurn,
                    ));
                }
                if let Some(host) = pending_slashes.loop_host.get() {
                    host.finish(&cancel_probe).await;
                }
                queue.clear_active_turn().await;
                drop(completion);
                drain_teammate_prompts(
                    &queue,
                    orch.as_ref(),
                    Some(source_batch_runner.as_ref()),
                    &tx,
                    &pending_slashes,
                )
                .await;
            });
        };
    let on_rewake_peer = move || {
        let orch = rewake_orch.clone();
        let tx = rewake_turn_tx.clone();
        rewake_handle.spawn(async move {
            if let Err(error) = orch.run_async_hook_rewake(None).await {
                let _ = tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
                    body: format!("Failed to deliver held peer message: {error}").into(),
                    is_error: true,
                });
            }
        });
    };
    // (statusline) Shared slot for the custom `statusLine` command, built from
    // the User+Local setting, plus the debounced single-flight pump (the
    // claude-code `StatusLine.tsx` execute-on-change analog: 300ms tick, run
    // only when the widget re-armed `dirty` on a turn boundary, set-only-on-
    // change). The slot is shared with the render thread via `run_app`.
    let resolved_status_lines = read_status_line_configs(
        &permission_paths.lingxi_home,
        &permission_paths.cwd,
        &tui_build.managed_settings,
        tui_build.flag_settings.as_ref(),
        tui_build.status_line_source_scope,
    );
    let subagent_status_line = resolved_status_lines.subagent;
    let status_line = tui::status_line::new_slot(resolved_status_lines.main);
    // Seed the boot-known 2.1.206 payload base fields (`Rf()`): session_id +
    // transcript_path (`<lingxi_home>/projects/<sanitize(cwd)>/<uuid>.jsonl`).
    {
        let sid = tui_build.runtime.orchestrator.current_session_id().await;
        let uuid = sid.as_uuid().to_string();
        let home = memory::session_memory::config_home_dir();
        let cwd = std::env::current_dir().unwrap_or_default();
        let transcript = orchestrator::transcript_paths::main_transcript_path(
            &home,
            &cwd.to_string_lossy(),
            &uuid,
        );
        if let Ok(mut s) = status_line.lock() {
            s.data.session_id = uuid;
            s.data.transcript_path = transcript.display().to_string();
        }
    }
    let pump_slot = status_line.clone();
    let status_pump = tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(300));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut warned_failure = false;
        loop {
            interval.tick().await;
            // Build the (command, stdin-json) payload under the lock, then DROP
            // it before the off-thread command run. Skip unless re-armed.
            let payload = {
                let Ok(mut s) = pump_slot.lock() else {
                    continue;
                };
                let periodic_due = s
                    .config
                    .as_ref()
                    .and_then(|config| config.refresh_interval)
                    .is_some_and(|refresh| {
                        s.last_run_at
                            .is_none_or(|last_run| last_run.elapsed() >= refresh)
                    });
                if !s.dirty && !periodic_due {
                    continue;
                }
                s.dirty = false;
                s.last_run_at = Some(std::time::Instant::now());
                tui::status_line::build_payload(&s)
            };
            let Some((command, stdin_json)) = payload else {
                continue;
            };
            let out = tokio::task::spawn_blocking(move || {
                tui_core::status_line_command::run_status_line_command(
                    &command,
                    &stdin_json,
                    tui_core::status_line_command::STATUS_LINE_TIMEOUT,
                )
            })
            .await
            .unwrap_or_default();
            // A failed command must remove stale custom output so the built-in
            // footer remains authoritative. Keep diagnostics one-shot because
            // refreshInterval can otherwise emit the same warning forever.
            if let Ok(mut s) = pump_slot.lock() {
                if let Some(text) = out {
                    if s.text.as_deref() != Some(text.as_str()) {
                        s.text = Some(text);
                    }
                } else {
                    s.text = None;
                    if !warned_failure {
                        warned_failure = true;
                        tracing::warn!("statusLine failed; using the built-in status UI");
                    }
                }
            }
        }
    });
    // Live Agent/Task status below the composer. The task registry is the
    // authoritative lifecycle source for detached agents; send full snapshots
    // only on change so the blocking render loop does no async polling itself.
    let agent_status_line_slot = status_line.clone();
    let agent_status_pump = tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(250));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut previous = Vec::new();
        let mut previous_tasks: Vec<tui_core::multiagent::TaskRow> = Vec::new();
        let mut custom_by_id = std::collections::HashMap::<String, String>::new();
        let mut custom_default: Option<String> = None;
        let mut custom_active = false;
        let mut last_custom_run: Option<std::time::Instant> = None;
        let mut last_custom_task_ids = Vec::<String>::new();
        let mut warned_custom_failure = false;
        loop {
            interval.tick().await;
            let Ok(records) = agent_status_registry
                .list(lingxi_core::host::task_registry::TaskListFilter::default())
                .await
            else {
                continue;
            };
            // The mounted `/tasks` picker consumes the same authoritative
            // snapshot as the footer; emitting only changed rows keeps its
            // selection stable without adding a second registry poller.
            let task_rows = tui_core::multiagent::poller::task_picker_rows(&records);
            if refresh_tasks.swap(false, std::sync::atomic::Ordering::AcqRel)
                || task_rows != previous_tasks
            {
                previous_tasks.clone_from(&task_rows);
                if agent_status_turn_tx
                    .send_output(tui_core::orchestrator_bridge::TurnEvent::MultiAgent(
                        tui_core::multiagent::MultiAgentEvent::TasksRefreshed(task_rows),
                    ))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            let mut records = records
                .into_iter()
                .filter(|record| {
                    is_agent_task_type(&record.task_type)
                        && matches!(record.status.as_str(), "pending" | "running")
                })
                .collect::<Vec<_>>();
            records.sort_by(|left, right| left.task_id.cmp(&right.task_id));
            let task_ids = records
                .iter()
                .map(|record| record.task_id.clone())
                .collect::<Vec<_>>();
            if task_ids.is_empty() {
                custom_by_id.clear();
                custom_default = None;
                custom_active = false;
                last_custom_task_ids.clear();
            }

            if let Some(config) = subagent_status_line
                .as_ref()
                .filter(|config| config.should_run(true))
            {
                let refresh_due = !records.is_empty()
                    && (task_ids != last_custom_task_ids
                        || last_custom_run
                            .is_none_or(|last_run| last_run.elapsed() >= config.refresh_interval));
                if refresh_due {
                    last_custom_run = Some(std::time::Instant::now());
                    last_custom_task_ids.clone_from(&task_ids);
                    let columns = crossterm::terminal::size()
                        .map(|(columns, _)| columns.max(1))
                        .unwrap_or(80);
                    let (base, model, effort, context_window_size, cwd) = {
                        let Ok(shared) = agent_status_line_slot.lock() else {
                            continue;
                        };
                        (
                            tui::status_line::build_input(&shared),
                            shared.data.model_id.clone(),
                            shared.data.effort_level.clone(),
                            shared.data.context_window_tokens,
                            shared.data.cwd.display().to_string(),
                        )
                    };
                    let tasks = records
                        .iter()
                        .map(|record| {
                            let name = record.agent_type.clone().unwrap_or_else(|| {
                                if record.task_type == "in_process_teammate" {
                                    "teammate".to_string()
                                } else {
                                    "Agent".to_string()
                                }
                            });
                            tui_core::status_line_command::SubagentStatusLineTask {
                                id: record.task_id.clone(),
                                name,
                                task_type: record.task_type.clone(),
                                agent_type: record.agent_type.clone(),
                                status: record.status.clone(),
                                description: record
                                    .description
                                    .string_at("")
                                    .unwrap_or_default()
                                    .to_owned(),
                                label: record
                                    .description
                                    .string_at("")
                                    .unwrap_or_default()
                                    .to_owned(),
                                start_time: record.started_at_ms.unwrap_or(0),
                                model: model.clone(),
                                effort: effort.clone(),
                                context_window_size,
                                token_count: 0,
                                token_samples: Vec::new(),
                                cwd: cwd.clone(),
                            }
                        })
                        .collect::<Vec<_>>();
                    let input = tui_core::status_line_command::build_subagent_status_line_input(
                        &base, columns, &tasks,
                    )
                    .to_string();
                    let command = config.command.clone();
                    let output = tokio::task::spawn_blocking(move || {
                        tui_core::status_line_command::run_subagent_status_line_command(
                            &command,
                            &input,
                            columns,
                            tui_core::status_line_command::STATUS_LINE_TIMEOUT,
                        )
                    })
                    .await
                    .ok()
                    .flatten();
                    match output.filter(|rows| {
                        tui_core::status_line_command::validate_subagent_status_line_output(
                            rows, &task_ids,
                        )
                    }) {
                        Some(rows) => {
                            custom_by_id.clear();
                            custom_default = None;
                            for row in rows {
                                if let Some(id) = row.id.filter(|id| !id.is_empty()) {
                                    custom_by_id.insert(id, row.content);
                                } else {
                                    custom_default = Some(row.content);
                                }
                            }
                            custom_active = true;
                        }
                        None => {
                            custom_active = false;
                            if !warned_custom_failure {
                                warned_custom_failure = true;
                                tracing::warn!(
                                    "subagentStatusLine failed; using the built-in agent status"
                                );
                            }
                        }
                    }
                }
            }

            let agents = records
                .into_iter()
                .map(|record| tui_core::orchestrator_bridge::RunningAgentStatus {
                    awaiting_plan_approval: record.awaiting_plan_approval,
                    id: record.task_id.clone(),
                    task_type: record.task_type.clone(),
                    agent_type: record.agent_type.unwrap_or_else(|| {
                        if record.task_type == "in_process_teammate" {
                            "teammate".to_string()
                        } else {
                            "Agent".to_string()
                        }
                    }),
                    description: record
                        .description
                        .string_at("")
                        .unwrap_or_default()
                        .to_owned(),
                    status: record.status,
                    custom_content: custom_active.then(|| {
                        custom_by_id
                            .get(&record.task_id)
                            .cloned()
                            .or_else(|| custom_default.clone())
                            .unwrap_or_default()
                    }),
                })
                .collect::<Vec<_>>();
            if agents == previous {
                continue;
            }
            previous.clone_from(&agents);
            if agent_status_turn_tx
                .send_output(
                    tui_core::orchestrator_bridge::TurnEvent::AgentStatusSnapshot { agents },
                )
                .await
                .is_err()
            {
                break;
            }
        }
    });
    let pump_shutdown = pending_slashes.shutdown.clone();
    let exit_turn_gate = teammate_turn_gate.clone();
    let notification_pump = {
        let loop_host = loop_host.clone();
        let registry = tui_build.runtime.task_registry.clone();
        let orch = concrete_orchestrator.clone();
        let gate = teammate_turn_gate.clone();
        let queue = prompt_queue.clone();
        let tx = teammate_turn_tx.clone();
        let cancel_reason = queue_cancel_reason.clone();
        let shutdown = pump_shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {},
                }
                if queue.has_main_thread_commands().await
                    && !lingxi_core::host::env::background_tasks_disabled()
                {
                    registry
                        .background_all_tasks_with_reason(
                            lingxi_core::host::task_registry::TaskBackgroundReason::DeliverMessage,
                        )
                        .await;
                }
                if !registry.has_pending_task_notifications_for(None).await {
                    continue;
                }
                if shutdown.is_cancelled() {
                    break;
                }
                let Ok(_guard) = gate.try_lock() else {
                    continue;
                };
                if shutdown.is_cancelled() {
                    break;
                }
                if !registry.has_pending_task_notifications_for(None).await {
                    continue;
                }
                let cancel = shutdown.child_token();
                cancel_reason.reset();
                loop_host.refresh_session().await;
                let _ = loop_host.begin(None, false);
                queue.register_active_turn(cancel.clone()).await;
                if tx
                    .send(tui::TurnEvent::TurnStartedWithCancel(cancel.clone()))
                    .is_err()
                {
                    break;
                }
                if let Err(error) = orch
                    .run_task_notification_rewake(registry.as_ref(), cancel.clone())
                    .await
                {
                    let _ = tx.send(tui::TurnEvent::TextDelta(error.to_string()));
                    let _ = tx.send(tui::TurnEvent::TurnEnded(
                        lingxi_core::host::TurnOutcome::EndTurn,
                    ));
                }
                loop_host.finish(&cancel).await;
                queue.clear_active_turn().await;
            }
        })
    };
    let loop_queue_pump = {
        let queue = prompt_queue.clone();
        let orch = concrete_orchestrator.clone();
        let source_batch_runner = source_batch_runner.clone();
        let gate = teammate_turn_gate.clone();
        let state = pending_slashes.clone();
        let tx = teammate_turn_tx.clone();
        let shutdown = pump_shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! { _ = shutdown.cancelled() => break, _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {} }
                if shutdown.is_cancelled() {
                    break;
                }
                if let Ok(_guard) = gate.try_lock() {
                    if shutdown.is_cancelled() {
                        break;
                    }
                    drain_teammate_prompts(
                        &queue,
                        orch.as_ref(),
                        Some(source_batch_runner.as_ref()),
                        &tx,
                        &state,
                    )
                    .await;
                }
            }
        })
    };
    let teammate_prompt_pumps = leader_mailbox.map(|inbox| {
        let incoming_queue = prompt_queue.clone();
        let incoming_admission = incoming_gate.clone();
        let incoming_shutdown = pump_shutdown.clone();
        let incoming = tokio::spawn(async move {
            loop {
                let _admission = incoming_admission.read().await;
                let Some(message) = (tokio::select! {
                    _ = incoming_shutdown.cancelled() => None,
                    message = inbox.wait_for_message(std::time::Duration::from_millis(500)) => message,
                }) else {
                    if incoming_shutdown.is_cancelled() { break; }
                    continue;
                };
                incoming_queue.enqueue(msgqueue::QueuedCommand {
                    scheduled_task_id: None,
                    scheduled_fire_id: None,
                    uuid: message.message_id,
                    content: msgqueue::QueuedCommandContent::UserInput {
                        text: tasks::handlers::in_process_teammate::teammate_message_envelope_with_summary(
                            &message.from_name,
                            &message.content,
                            message.summary.as_ref(),
                        ),
                    },
                    priority: msgqueue::QueuePriority::Next,
                    queued_at: message.timestamp,
                    source: msgqueue::QueueSource::AgentSendMessage,
                    agent_id: None,
                    skip_slash_commands: true,
                    is_meta: true,
                }).await;
            }
        });
        let queue = prompt_queue.clone();
        let orch = concrete_orchestrator.clone();
        let source_batch_runner = source_batch_runner.clone();
        let state = pending_slashes.clone();
        let shutdown = pump_shutdown.clone();
        let drain = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {},
                }
                if shutdown.is_cancelled() { break; }
                if let Ok(_guard) = teammate_turn_gate.try_lock() {
                    if shutdown.is_cancelled() { break; }
                    drain_teammate_prompts(
                        &queue,
                        orch.as_ref(),
                        Some(source_batch_runner.as_ref()),
                        &teammate_turn_tx,
                        &state,
                    )
                    .await;
                }
            }
        });
        (incoming, drain)
    });
    let loop_interrupt = {
        let host = loop_host.clone();
        let runtime = tokio::runtime::Handle::current();
        Arc::new(move || {
            let host = host.clone();
            runtime.spawn(async move {
                harness_runtime::desktop::loop_tools::cancel_dynamic_loop_on_user_abort(
                    &host.scheduler,
                )
                .await;
            });
        }) as Arc<dyn Fn() + Send + Sync>
    };
    let recovery_task = recovery_state.as_ref().map(|state| {
        let orch = concrete_orchestrator.clone();
        spawn_startup_recovery(
            async move {
                let _guard = recovery_guard;
                orchestrator::replay_deferred_tools_after_resume(&orch, deferred_tools)
                    .await
                    .map_err(|error| error.to_string())
            },
            state.clone(),
            recovery_error.clone(),
        )
    });
    let tui_recovery_state = recovery_state.clone();
    let tui_recovery_abort = recovery_task.as_ref().map(|(abort, _)| abort.clone());
    let tui_recovery_shutdown = recovery_state.as_ref().map(|_| pump_shutdown.clone());
    let effort_source = Arc::downgrade(&concrete_orchestrator);
    let bar = tui::bottom_pane::SessionBar {
        request_effort: Some(Arc::new(move || {
            effort_source.upgrade()?.cli_request_effort()
        })),
        title: concrete_orchestrator.interactive_session_name().await,
        window_title: concrete_orchestrator.interactive_window_title().await,
        effort: summary_orch
            .effort_command_snapshot()
            .await
            .ok()
            .flatten()
            .filter(|snapshot| snapshot.capabilities.supported)
            .map(|snapshot| {
                snapshot.displayed(std::env::var(branding::EFFORT_LEVEL_ENV).ok().as_deref())
            }),
    };
    let run_result = tokio::task::spawn_blocking(move || {
        tui::app::run_app(
            initial,
            bar,
            initial_prompt,
            tui_recovery_state,
            tui_recovery_abort,
            tui_recovery_shutdown,
            initial_draft,
            switch_drafts,
            switch_drafts_output,
            tui_admitted_rows,
            message_anchor,
            handoff,
            session,
            bridge_rx,
            permission_rx,
            ask_user_question_rx,
            computer_access_rx,
            Some(usage_accounts),
            Some(subscription),
            Some(status_line),
            fusion_settings,
            Some(permission_snapshot),
            Some(plugin_snapshot),
            resume_rows,
            resume_catalog_cwd,
            connect_auth_methods,
            connect_availability,
            Some(shell_expansion),
            Some(widget_orch),
            Some(hyperlink_cwd_provider),
            sandbox_toggle,
            Some(command_registry),
            Some(task_registry_handle),
            prompt_history,
            initial_permission_mode,
            bypass_available,
            auto_available,
            emoji_completion_enabled,
            startup_view_mode,
            Some(agents_snapshot_provider),
            Some(loop_interrupt),
            on_submit,
            on_queue_prompt,
            on_switch_model,
            on_fusion_setup_action,
            on_connect_action,
            on_permission_action,
            on_plugin_action,
            on_reload_plugins,
            on_refresh_command_catalog,
            on_capture_resume,
            on_bash,
            on_compact,
            on_summarize,
            on_rename,
            on_fast_mode,
            on_plan_mode,
            on_set_permission_mode,
            on_clear_session,
            on_sandbox_action,
            on_task_action,
            on_dispatch_slash,
            on_rewake_peer,
            Some(switch_fence),
            Some(exit_request_probe),
        )
    })
    .await;
    pump_shutdown.cancel();
    // Closing the widget drops the last sender. Drain queued writes before exit.
    if let Err(error) = sandbox_writer.await {
        tracing::warn!(%error,"sandbox settings writer stopped");
    }
    if let Some((abort, monitor)) = recovery_task {
        if recovery_state
            .as_ref()
            .is_some_and(|state| state.load(std::sync::atomic::Ordering::Acquire) == 0)
        {
            // Once the UI has closed there is no remaining approval consumer.
            // Cancel and join the replay before tearing down its runtime.
            abort.abort();
        }
        let _ = monitor.await;
    }
    session_effects.invalidate();
    if let Some((incoming, _)) = &teammate_prompt_pumps {
        incoming.abort();
    }
    drop(switch_guard.lock().unwrap().take());
    loop_host.shutdown().await;
    let _ = loop_queue_pump.await;
    let drain_to_join = teammate_prompt_pumps.map(|(incoming, drain)| {
        incoming.abort();
        drain
    });
    prompt_queue.clear().await;
    if let Some(drain) = drain_to_join {
        let _ = drain.await;
    }
    let _ = notification_pump.await;
    // Turn-abort backgrounding may register a child while unwinding. Wait
    // before taking the final task snapshot so that child cannot escape exit.
    let exit_turn_guard = exit_turn_gate.lock().await;
    if matches!(
        &run_result,
        Ok(Ok(
            tui::app::AppExit::Quit | tui::app::AppExit::Backgrounded(_)
        )) | Ok(Err(_))
            | Err(_)
    ) {
        if let Ok(tasks) = lingxi_core::host::task_registry::TaskRegistryHandle::list(
            exit_task_registry.as_ref(),
            lingxi_core::host::task_registry::TaskListFilter::default(),
        )
        .await
        {
            for task in tasks.into_iter().filter(|task| {
                matches!(
                    task.status.as_str(),
                    "running" | "pending" | "paused" | "queued"
                ) || task.is_parked
            }) {
                if let Err(error) = exit_task_registry
                    .kill_with_reason(&task.task_id, "user")
                    .await
                {
                    eprintln!("Could not stop task {} during exit: {error}", task.task_id);
                }
            }
        }
    }
    drop(exit_turn_guard);
    status_pump.abort();
    agent_status_pump.abort();
    // (/stop, and clean shutdown) The render loop has torn down; close the
    // responses websocket + set `should_exit` on the LIVE handle HERE — on the
    // OUTER runtime where those sockets are registered — rather than on the
    // render thread's throwaway `block_on` runtime (a cross-reactor hazard). A
    // `/stop` reached this path by returning `ChatOutcome::Quit`; this is the
    // deferred half of its handler's `request_exit()`. Idempotent and harmless
    // on a normal `/exit`/Ctrl-C quit. The pure `session.lock()` reads below
    // (cost/session id) are unaffected by the closed websocket.
    summary_orch.request_exit().await;
    let shutdown = session_lifecycle.shutdown_and_drain().await;
    // End this mount's status stream before the caller can reuse or deregister
    // the session. Detached responders only retain weak senders.
    if let Some(writer) = status_writer {
        writer.drain().await;
    }
    for error in shutdown.errors {
        eprintln!("lingxi-cli: session shutdown warning: {error}");
    }
    if !shutdown.complete {
        // Do not reacquire a session writer claim or replace dependencies while
        // the outgoing runtime still owns incomplete shutdown work.
        return RunOutcome::Exit(exit_codes::RUNTIME_ERROR);
    }
    if let Some(error) = recovery_error
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .take()
    {
        eprintln!("lingxi-cli: resume deferred tools failed: {error}");
        return RunOutcome::Exit(exit_codes::RUNTIME_ERROR);
    }
    if matches!(
        run_result.as_ref(),
        Ok(Ok(tui::app::AppExit::SwitchSession(_)
            | tui::app::AppExit::OpenAgentSession(_)
            | tui::app::AppExit::BranchSession { .. }
            | tui::app::AppExit::Rewind { .. }))
    ) {
        let admitted = pending_slashes.admitted_rows.lock().unwrap();
        let drafts = std::mem::take(&mut *switch_drafts_out.lock().unwrap());
        save_owner_switch_drafts(&draft_store, owner_id, drafts, &admitted);
    }
    // Resume parity (claude-code `saveCurrentSessionCosts`, fired on process
    // exit): persist this session's accumulated cost to the project config,
    // keyed by (project, session id), so a later `--resume` of THIS session
    // restores it into the footer. Best-effort -- a config-write failure must
    // never change the exit code. Runs for every exit arm (clean quit or TUI
    // failure), matching the reference's unconditional exit hook. The durable
    // ledger is this session's authority; the config key stays a faithful
    // upstream mirror, read back only as a once-per-session opening balance.
    {
        let cost = summary_orch.snapshot_cost().await;
        let session_uuid = summary_orch.current_session_id().await.as_uuid();
        if let Some(cfg_path) = migrations::global_config::global_config_path() {
            let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
            crate::session_cost::save_session_cost(
                &cfg_path,
                &cwd,
                &session_uuid.to_string(),
                &cost,
            );
        }
    }
    if let Some(refusal) = policy_helper_refusal.current() {
        eprintln!("lingxi-cli: {refusal}");
        return RunOutcome::Exit(exit_codes::RUNTIME_ERROR);
    }
    if let Some(failure) = policy_semantic_worker_failure.current() {
        eprintln!("lingxi-cli: {failure}");
        return RunOutcome::Exit(exit_codes::RUNTIME_ERROR);
    }
    // (/rewind, /resume, /branch re-mount) Capture the in-session live state
    // (model + fast-mode + plan-mode) so the re-mount can carry it into the
    // rebuilt runtime — see [`RemountState`] for why this is in-memory (not a
    // config key). Only consumed by the re-mount arms below; the plain-quit arm
    // drops it.
    let carried_state = {
        let status = summary_orch.get_status_snapshot().await;
        let transcript_writer = concrete_orchestrator.session_transcript_writer();
        let transcript_path = match transcript_writer.as_ref() {
            Some(writer) => {
                crate::init::absolute_resolved_tui_resume_path(writer.active_path()).ok()
            }
            None => resume_transcript_path,
        };
        let (plan_owner, plan_mode, user_model_setting) = {
            let session = concrete_orchestrator.session();
            let session = session.lock().await;
            let model = (session.user_model_setting_source
                == lingxi_core::session::SessionModelSettingSource::UserSelection)
                .then(|| session.user_model_setting.clone())
                .flatten();
            (session.session_id.as_uuid(), session.plan_mode, model)
        };
        Some(RemountState {
            draft_store,
            cwd: remount_session_cwd.cwd(),
            transcript_path,
            transcript_authority: transcript_writer
                .as_ref()
                .and_then(|writer| writer.active_transcript_authority())
                .or(resume_transcript_authority),
            transcript_persistent: transcript_writer.is_some(),
            conversation_mode: summary_orch.conversation_mode().await.mode,
            model: Some((status.model, status.model_profile)),
            user_model_setting,
            fast_mode: summary_orch.fast_mode().await,
            plan_owner,
            plan_mode,
            permission_mode: carried_mode_gate.as_ref().and_then(|g| g.permission_mode()),
            notice: None,
        })
    };
    match run_result {
        Ok(Ok(tui::app::AppExit::Backgrounded(receipt))) => {
            println!("\n{receipt}");
            RunOutcome::Exit(exit_codes::SUCCESS)
        }
        Ok(Ok(tui::app::AppExit::Quit)) => {
            // Print the BARE uuid (not the `sess:`-prefixed SessionId Display):
            // it matches the on-disk `<uuid>.jsonl` and what `--resume` resolves
            // to (claude-code uses bare uuids for session ids end-to-end).
            let session_uuid = summary_orch.current_session_id().await.as_uuid();
            println!("\nResume this session with:\nlingxi --resume {session_uuid}");
            RunOutcome::Exit(exit_codes::SUCCESS)
        }
        // (/resume) The picker resolved a session uuid: hand it up so the mount
        // caller re-mounts that session in-process. The outgoing session's cost
        // was already persisted above (that block runs for EVERY exit arm), and
        // `summary_orch.request_exit()` above closed the outgoing responses
        // websocket after the idle switch fence, so the outgoing session is
        // fully wound down. SUPPRESS
        // the "Session saved" tail here: the process continues into the re-mount,
        // so that stdout line would otherwise scroll into the next session.
        Ok(Ok(tui::app::AppExit::SwitchSession(selection))) => {
            let captured = selected_resume_source
                .lock()
                .unwrap()
                .take()
                .filter(|(selected, _)| *selected == selection);
            match captured {
                Some((_, source)) => RunOutcome::SwitchTo {
                    target: selection.uuid,
                    source_path: Some(selection.transcript_path),
                    source_receipt: Some(source),
                    state: carried_state,
                },
                None => {
                    let mut state = carried_state;
                    if let Some(state) = state.as_mut() {
                        state.notice = Some(
                            "The selected session source is unavailable. Select it again.".into(),
                        );
                    }
                    RunOutcome::SwitchTo {
                        target: summary_orch.current_session_id().await.as_uuid(),
                        source_path: None,
                        source_receipt: None,
                        state,
                    }
                }
            }
        }
        Ok(Ok(tui::app::AppExit::OpenAgentSession(target))) => RunOutcome::OpenAgentSession {
            target,
            state: carried_state,
        },
        Ok(Ok(tui::app::AppExit::BranchSession { title })) => RunOutcome::BranchFrom {
            title,
            state: carried_state,
        },
        Ok(Ok(tui::app::AppExit::Rewind { message, scope })) => RunOutcome::RewindTo {
            message,
            scope,
            state: carried_state,
        },
        Ok(Err(e)) => {
            eprintln!("lingxi-cli: tui-rata session failed: {e}");
            RunOutcome::Exit(exit_codes::RUNTIME_ERROR)
        }
        Err(e) => {
            eprintln!("lingxi-cli: tui-rata task join failed: {e}");
            RunOutcome::Exit(exit_codes::RUNTIME_ERROR)
        }
    }
}

fn cli_native_source_for_queued_prompt(
    source: msgqueue::QueueSource,
    is_meta: bool,
    mod_as_user: bool,
) -> orchestrator::native_user_message_source::NativeUserMessageSource {
    if source == msgqueue::QueueSource::PromptInput && !is_meta && !mod_as_user {
        orchestrator::native_user_message_source::human()
    } else {
        Default::default()
    }
}

async fn with_cli_composer_native_source<F: std::future::Future>(future: F) -> F::Output {
    crate::telemetry_host::with_request_span(
        "tui",
        orchestrator::native_user_message_source::with_source(
            orchestrator::native_user_message_source::human(),
            future,
        ),
    )
    .await
}

/// Render the same plan file used by the plan-mode reminder. The defensive
/// character cap prevents an unexpectedly large or replaced file from flooding
/// the TUI event channel while preserving valid UTF-8 boundaries.
fn render_plan_snapshot(plan: &lingxi_core::host::PlanSnapshot) -> String {
    const MAX_PLAN_CHARS: usize = 1_000_000;
    let content: String = plan.content.chars().take(MAX_PLAN_CHARS).collect();
    format!("Current Plan\n{}\n\n{content}", plan.path.display())
}

fn is_agent_task_type(task_type: &str) -> bool {
    matches!(
        task_type,
        "local_agent" | "remote_agent" | "in_process_teammate"
    )
}

/// (companyAnnouncements) Build the startup-banner announcement block from the
/// merged `settings.companyAnnouncements`, selecting one (memoized on the
/// process-global `Wxo` cache) and pairing it with the optional
/// `Message from <org>:` prefix — CC's `LVs`. `numStartups` and the org name
/// come from the global config ([`read_startup_config`]). Returns a dim
/// `SystemText` block, or `None` when there is nothing to show (`oip()` false).
///
/// DIVERGENCE (visual-only): CC renders the announcement body in normal color
/// with only the `Message from …:` prefix dim; lingxi's startup banner is
/// uniformly dim (`system_text_lines` → `theme.dim`), so the whole block is
/// rendered dim as a single `SystemText` — the parity-critical selection logic
/// and the prefix text are faithful.
fn build_company_announcement_message(
    announcements: Option<&[String]>,
) -> Option<tui::RenderedMessage> {
    let (num_startups, organization_name) = read_startup_config();
    let sa = lingxi_core::settings::company_announcements::startup_announcement(
        announcements,
        num_startups,
        organization_name.as_deref(),
    )?;
    Some(announcement_message(sa))
}

/// Format a selected [`lingxi_core::settings::company_announcements::StartupAnnouncement`]
/// into the dim startup-banner `SystemText` block: the `Message from <org>:`
/// prefix line (when present) directly above the announcement body — CC's `LVs`
/// column `[em_, PVs]`.
fn announcement_message(
    sa: lingxi_core::settings::company_announcements::StartupAnnouncement,
) -> tui::RenderedMessage {
    let body = match sa.org_prefix {
        Some(prefix) => format!("{prefix}\n{}", sa.body),
        None => sa.body,
    };
    tui::RenderedMessage::SystemText {
        body,
        timestamp: 0,
        is_error: false,
    }
}

/// Only one fresh Auto terminal should show this notice. Store the flag
/// under the existing config lock, independently of permission decisions.
fn claim_auto_notice(path: &std::path::Path) -> bool {
    migrations::global_config::save_map(path, |mut map| {
        map.insert(
            "hasSeenAutoDefaultNotice".into(),
            serde_json::Value::Bool(true),
        );
        map
    })
    .unwrap_or(false)
}

#[test]
fn auto_notice_is_once_per_config_and_preserves_preferences() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("config.json");
    std::fs::write(&path, r#"{"language":"zh"}"#).unwrap();
    assert!(claim_auto_notice(&path));
    assert!(!claim_auto_notice(&path));
    let values = migrations::global_config::read_map(&path).unwrap();
    assert_eq!(values["language"], "zh");
    assert_eq!(values["hasSeenAutoDefaultNotice"], true);
}

/// Read `(numStartups, oauthAccount.organizationName)` from the global config
/// (`~/.lingxi.json`) — CC `St().numStartups` + `Nc()?.organizationName`. A
/// missing HOME, missing file, or broken JSON degrades to `(0, None)` (the
/// announcement still shows via the random branch; no org prefix).
fn read_startup_config() -> (u64, Option<String>) {
    let Some(path) = migrations::global_config::global_config_path() else {
        return (0, None);
    };
    let Ok(map) = migrations::global_config::read_map(&path) else {
        return (0, None);
    };
    read_startup_config_from(&map)
}

/// Extract `(numStartups, oauthAccount.organizationName)` from an already-read
/// global-config map (the testable core of [`read_startup_config`]).
fn read_startup_config_from(
    map: &serde_json::Map<String, serde_json::Value>,
) -> (u64, Option<String>) {
    let num_startups = map
        .get("numStartups")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let organization_name = map
        .get("oauthAccount")
        .and_then(serde_json::Value::as_object)
        .and_then(|o| o.get("organizationName"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    (num_startups, organization_name)
}

/// (`/plugin`) Merged `enabledPlugins` allowlist across the writable settings
/// scopes (user `~/.lingxi/settings.json` < project `.lingxi/settings.json` <
/// local `.lingxi/settings.local.json`). A small local reader —
/// `plugin_settings::read_enabled` is private. A missing / broken file is
/// skipped (never overwritten; this is a read).
fn read_merged_enabled_plugins(
    home: &std::path::Path,
    cwd: &std::path::Path,
) -> std::collections::BTreeMap<String, bool> {
    use serde_json::Value;
    let mut merged = std::collections::BTreeMap::new();
    let files = [
        home.join("settings.json"),
        cwd.join(branding::DOT_DIR).join("settings.json"),
        cwd.join(branding::DOT_DIR).join("settings.local.json"),
    ];
    for path in files {
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(Value::Object(ep)) = obj.get("enabledPlugins") {
            for (k, v) in ep {
                if let Some(b) = v.as_bool() {
                    merged.insert(k.clone(), b);
                }
            }
        }
    }
    merged
}

/// (`/plugin`) Build the manager snapshot: every installed plugin
/// (`plugin::discover_recorded_plugins`) joined with its merged enabled state.
/// A plugin is "enabled" if its bare name or any `name@marketplace` key is set
/// true in the merged allowlist.
async fn load_plugins_snapshot(
    plugins_dir: &std::path::Path,
    home: &std::path::Path,
    cwd: &std::path::Path,
    archive_session: &plugin::PluginArchiveSession,
) -> tui::bottom_pane::plugins_view::PluginsSnapshot {
    use tui::bottom_pane::plugins_view::{PluginRow, PluginsSnapshot};
    let enabled_map = read_merged_enabled_plugins(home, cwd);
    let discovered = plugin::discover_recorded_plugins(plugins_dir, archive_session).await;
    let plugins = discovered
        .into_iter()
        .map(|(_, m, _)| {
            let name = m.name.clone();
            let enabled = enabled_map
                .iter()
                .any(|(k, v)| *v && (k == &name || k.starts_with(&format!("{name}@"))));
            PluginRow {
                id: name.clone(),
                name,
                version: m.version,
                description: m.description,
                enabled,
            }
        })
        .collect();
    PluginsSnapshot { plugins }
}

/// (`/plugin`) Run one toggle to completion off the render loop: flip the
/// on-disk `enabledPlugins` allowlist via the CLI `plugin_settings` seam, then
/// refresh the shared snapshot so the next open reflects it. Result via
/// `TurnEvent::SystemNotice`.
async fn run_plugin_action(
    action: tui::bottom_pane::PluginAction,
    plugins_dir: &std::path::Path,
    home: &std::path::Path,
    cwd: &std::path::Path,
    archive_session: &plugin::PluginArchiveSession,
    slot: &std::sync::Arc<std::sync::Mutex<tui::bottom_pane::plugins_view::PluginsSnapshot>>,
    turn_tx: tui_core::orchestrator_bridge::TurnSender,
) {
    use tui::bottom_pane::PluginAction;
    let result = match &action {
        PluginAction::Enable { id } => {
            configuration_admin::plugin_settings::run_enable(id, None, home, cwd)
        }
        PluginAction::Disable { id } => {
            configuration_admin::plugin_settings::run_disable(Some(id), None, false, home, cwd)
        }
    };
    let (body, is_error) = match result {
        Ok(msg) => (msg, false),
        Err(e) => (e, true),
    };
    // Refresh the snapshot so the manager's next open reflects the toggle.
    let fresh = load_plugins_snapshot(plugins_dir, home, cwd, archive_session).await;
    if let Ok(mut guard) = slot.lock() {
        *guard = fresh;
    }
    let _ = turn_tx.send(tui_core::orchestrator_bridge::TurnEvent::SystemNotice {
        body: body.into(),
        is_error,
    });
}

/// `N noun` / `N nouns` — naive `+s` plural, matching claude-code's
/// `plural()` for these ASCII nouns.
fn reload_plural(count: usize, noun: &str) -> String {
    if count == 1 {
        format!("{count} {noun}")
    } else {
        format!("{count} {noun}s")
    }
}

/// The `/reload-plugins` result line's body (mirrors claude-code's
/// `refreshActivePlugins` formatter). §22: the error tally routes readers to
/// `/plugin` (`N error(s) during load. Run /plugin for details.`) — a prior
/// port revision misrouted this to `/doctor`, which has no plugin-load detail
/// to show.
fn reload_summary_body(c: &harness_runtime::desktop::PluginRefreshCounts) -> String {
    // claude-code labels plugin COMMANDS "skills" in this line
    // (`n(command_count, 'skill')`); `agent_count`/hooks/MCP/LSP mirror the
    // same result struct.
    let parts = [
        reload_plural(c.enabled, "plugin"),
        reload_plural(c.commands, "skill"),
        reload_plural(c.agents, "agent"),
        reload_plural(c.hooks, "hook"),
        reload_plural(c.mcp, "plugin MCP server"),
        reload_plural(c.lsp, "plugin LSP server"),
    ];
    let mut body = format!("Reloaded: {}", parts.join(" \u{00b7} "));
    if c.errors > 0 {
        body.push_str(&format!(
            "\n{} during load. Run /plugin for details.",
            reload_plural(c.errors, "error")
        ));
    }
    body
}

fn command_source_text(
    source: &lingxi_core::types::utf16_json::Utf16JsonProjection,
) -> client::protocol::text::ClientTextDto {
    client::protocol::text::ClientTextDto::from_code_units(
        source
            .string_units("")
            .expect("command catalog text is a root-string projection"),
    )
}

fn command_source_slash_name(
    source: &lingxi_core::types::utf16_json::Utf16JsonProjection,
) -> client::protocol::text::ClientTextDto {
    let mut units = source
        .string_units("")
        .expect("command names are root-string projections");
    if units.first().copied() != Some(b'/' as u16) {
        units.insert(0, b'/' as u16);
    }
    client::protocol::text::ClientTextDto::from_code_units(units)
}

fn command_source_utf8(
    source: &lingxi_core::types::utf16_json::Utf16JsonProjection,
) -> Option<String> {
    String::from_utf16(&source.string_units("")?).ok()
}

fn command_describe_request(
    command: lingxi_core::types::utf16_json::Utf16JsonProjection,
    description: lingxi_core::types::utf16_json::Utf16JsonProjection,
    hidden: bool,
    immediate: bool,
    provider: lingxi_core::types::utf16_json::Utf16JsonProjection,
    argument_hint: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
) -> lingxi_core::types::utf16_json::Utf16JsonProjection {
    use lingxi_core::types::utf16_json::Utf16JsonProjection as Ujp;

    let mut input = Ujp::parse("{}").expect("static object");
    input.set_field("command", command).expect("command object");
    input
        .set_field("description", description)
        .expect("command object");
    input
        .set_field(
            "isHidden",
            Ujp::parse(if hidden { "true" } else { "false" }).expect("static boolean"),
        )
        .expect("command object");
    input
        .set_field(
            "immediate",
            Ujp::parse(if immediate { "true" } else { "false" }).expect("static boolean"),
        )
        .expect("command object");
    input
        .set_field("provider", provider)
        .expect("command object");
    if let Some(argument_hint) = argument_hint {
        input
            .set_field("argumentHint", argument_hint)
            .expect("command object");
    }
    input
}

fn cli_usage_accounts(
    home: std::path::PathBuf,
    engine: &harness_runtime::desktop::DesktopRuntime,
) -> tui::session::UsageAccounts {
    let credentials = engine.credentials.clone();
    let services = engine.audio_provider_services().0;
    let cwd = engine.session_cwd.clone();
    let live = tui_core::session_usage::LiveSession {
        state: engine.orchestrator.session(),
        cwd: Box::new(move || cwd.cwd()),
        backend: Box::new(move |profile| {
            services
                .profile_is_current(profile)
                .then(|| provider_usage::native_accounts::backend(&services.snapshot(), profile))
                .flatten()
        }),
    };
    use harness_runtime::provider_accounts::{account_store_scope, load_account_snapshot};
    use provider_usage::native_accounts::{read_limits, selected, Selection};
    let scope = account_store_scope(
        &home,
        &format!("{:?}", credentials.account_storage_backend()),
    );
    let directory = std::sync::Arc::new(move || load_account_snapshot(&home, &scope).ok());
    let read_directory = directory.clone();
    let runtime = tokio::runtime::Handle::current();
    tui::session::UsageAccounts {
        directory,
        live,
        week: Box::new(move |key| {
            let credentials = credentials.clone();
            let directory = read_directory.clone();
            let (mut send, receive) = tokio::sync::oneshot::channel();
            runtime.spawn(async move {
                use tui::session::WeekReading;
                let request = Selection {
                    account_id: key.id,
                    identity_generation: key.generation,
                    store_scope: key.scope,
                };
                let selected_account = || {
                    let directory = directory.clone();
                    let request = request.clone();
                    tokio::task::spawn_blocking(move || selected(&directory()?, &request).ok())
                };
                let read = async {
                    let account = selected_account().await.ok()??;
                    let limits = read_limits(&account, &credentials).await.ok()?;
                    selected_account().await.ok()??;
                    if limits.get("status").and_then(serde_json::Value::as_str)
                        == Some("needs_auth")
                    {
                        return Some(WeekReading::NeedsAuth);
                    }
                    serde_json::from_value(limits.get("week")?.clone())
                        .ok()
                        .map(WeekReading::Available)
                };
                tokio::select! {
                    _ = send.closed() => {},
                    week = read => { let _ = send.send(week.unwrap_or(WeekReading::Unavailable)); }
                }
            });
            receive
        }),
    }
}

async fn described_tui_commands(
    registry: &std::sync::Arc<tokio::sync::RwLock<command_api::CommandRegistry>>,
    orchestrator: &dyn OrchestratorHandle,
) -> Vec<tui_core::orchestrator_bridge::CommandCatalogEntry> {
    use lingxi_core::types::utf16_json::Utf16JsonProjection as Ujp;
    use tui_core::orchestrator_bridge::CommandCatalogEntry;

    let mut entries = Vec::new();
    for command in tui::command::BUILTIN {
        let name = command.name.trim_start_matches('/');
        let hint = if name == "effort" {
            tui::command::effort_argument_hint(orchestrator)
                .await
                .map(Ujp::from)
        } else {
            None
        }
        .or_else(|| (!command.hint.is_empty()).then(|| Ujp::from(command.hint)));
        let hidden = !command.advertised || tui::command::is_runtime_hidden(command.name);
        let description = command.describe();
        let request = command_describe_request(
            Ujp::from(name),
            Ujp::from(description.as_str()),
            hidden,
            command_api::builtin_support::names::command_describe_immediate(name),
            Ujp::parse(r#"{"plugin":"engine","tier":"core"}"#).expect("static generated provider"),
            hint.clone(),
        );
        entries.push((
            CommandCatalogEntry {
                name: command.name.into(),
                description: client::protocol::text::ClientTextDto::from_utf8(&description),
                menu_description: None,
                aliases: command
                    .aliases
                    .iter()
                    .map(|alias| client::protocol::text::ClientTextDto::from_utf8(alias))
                    .collect(),
                hidden,
                builtin: true,
                replaces_builtin: true,
                argument_hint: hint
                    .as_ref()
                    .and_then(|hint| hint.string_units(""))
                    .map(client::protocol::text::ClientTextDto::from_code_units),
                argument_names: Vec::new(),
            },
            request,
        ));
    }

    let registry = registry.read().await;
    let mut commands = registry.palette_commands();
    commands.sort_by_key(|command| command.name.string_units(""));
    for command in commands {
        if !tui::fusion::AVAILABLE && command.name.string_at("") == Some("fusion") {
            continue;
        }
        let slash_name = command_source_slash_name(&command.name);
        if tui::command::BUILTIN.iter().any(|builtin| {
            builtin
                .name
                .encode_utf16()
                .eq(slash_name.code_units.iter().copied())
        }) {
            continue;
        }
        let builtin = matches!(
            command.source,
            command_api::CommandSource::Builtin | command_api::CommandSource::Bundled
        );
        let hidden = command.is_hidden
            || (builtin
                && command_source_utf8(&command.name).is_some_and(|name| {
                    command_api::builtin_support::names::is_palette_hidden(&name)
                }));
        let hint = command.argument_hint.as_ref().map(command_source_text);
        let request = command_describe_request(
            command.name.clone(),
            command.description.clone(),
            hidden,
            registry.mod_immediate_of(&command.name).unwrap_or(false),
            registry.mod_describe_provider(&command),
            command.argument_hint.clone(),
        );
        entries.push((
            CommandCatalogEntry {
                name: slash_name,
                description: command_source_text(&command.description),
                menu_description: tui::command::menu_description(&command),
                aliases: command
                    .aliases
                    .iter()
                    .map(command_source_slash_name)
                    .collect(),
                hidden,
                builtin,
                replaces_builtin: false,
                argument_hint: hint,
                argument_names: if matches!(
                    &command.kind,
                    command_api::SlashCommandKind::Builtin { .. }
                ) {
                    Vec::new()
                } else {
                    command
                        .argument_names
                        .iter()
                        .map(command_source_text)
                        .collect()
                },
            },
            request,
        ));
    }
    drop(registry);

    let answers = futures::future::join_all(
        entries
            .iter()
            .map(|(_, input)| async { orchestrator.mod_describe_command(input.clone()).await }),
    )
    .await;
    entries
        .into_iter()
        .zip(answers)
        .map(|((mut entry, _), answer)| {
            if let (Some(description), Some(hidden)) = (
                answer.string_units("/description"),
                answer
                    .at_pointer("/isHidden")
                    .and_then(|value| value.as_bool()),
            ) {
                if entry.description.code_units != description {
                    // An explicit Mod rewrite supersedes the bundled short label.
                    entry.menu_description = None;
                    entry.description =
                        client::protocol::text::ClientTextDto::from_code_units(description);
                }
                entry.hidden = hidden;
                entry.argument_hint = answer
                    .string_units("/argumentHint")
                    .map(client::protocol::text::ClientTextDto::from_code_units);
            }
            entry
        })
        .collect()
}

/// (`/reload-plugins`) Apply pending plugin enable/disable changes to the LIVE
/// session: [`harness_runtime::desktop::PluginRuntime::refresh`] re-reads the on-disk
/// enabled set and reconciles it into the engine's retained registries
/// (commands/hooks/agents/MCP/LSP swap in place), then this reports the component
/// tallies via `TurnEvent::SystemNotice`. Mirrors claude-code's
/// `refreshActivePlugins` result line (`commands/reload-plugins/reload-plugins.ts`
/// `Reloaded: N plugins · N skills · …`). A `None` runtime means plugins are
/// disabled for the session (safe mode / `--bare`).
async fn run_reload_plugins(
    plugin_runtime: Option<std::sync::Arc<harness_runtime::desktop::PluginRuntime>>,
    command_registry: std::sync::Arc<tokio::sync::RwLock<command_api::CommandRegistry>>,
    orchestrator: Arc<dyn OrchestratorHandle>,
    turn_tx: tui_core::orchestrator_bridge::TurnSender,
) {
    use tui_core::orchestrator_bridge::TurnEvent;

    let Some(rt) = plugin_runtime else {
        let _ = turn_tx.send(TurnEvent::SystemNotice {
            body: "Plugins are disabled for this session.".to_string().into(),
            is_error: false,
        });
        return;
    };

    let c = rt.refresh().await;
    let registry_rows = described_tui_commands(&command_registry, orchestrator.as_ref()).await;
    let _ = turn_tx.send(TurnEvent::CommandCatalogRefreshed {
        commands: registry_rows,
    });
    let body = reload_summary_body(&c);
    let _ = turn_tx.send(TurnEvent::SystemNotice {
        body: body.into(),
        is_error: c.errors > 0,
    });
}

/// Run one `/sandbox` [`tui::chat_widget::SandboxAction`] to completion off the
/// render loop: persist the toggled `sandbox.enabled` into the USER settings
/// file, or append an `exclude` pattern to `sandbox.excludedCommands` in the
/// LOCAL settings file (claude-code `addToExcludedCommands`). The live session's
/// bash sandboxing was already flipped by the widget via the shared toggle cell;
/// this write makes the choice stick. A JSON-broken settings file is left
/// untouched (the read errors out) rather than clobbered. Result reported via
/// `TurnEvent::SystemNotice`.
async fn run_sandbox_action(
    action: tui::chat_widget::SandboxAction,
    paths: permission::PermissionPaths,
    turn_tx: tui_core::orchestrator_bridge::TurnSender,
) {
    use permission::PermissionUpdateDestination;
    use serde_json::{json, Map, Value};
    use tui::chat_widget::SandboxAction;
    use tui_core::orchestrator_bridge::TurnEvent;

    // Read → mutate the `sandbox` object → write, preserving sibling keys. A
    // missing file starts empty; a JSON-broken file surfaces an error and is
    // NOT overwritten.
    fn merge<F: FnOnce(&mut Map<String, Value>)>(
        path: &std::path::Path,
        mutate: F,
    ) -> Result<(), String> {
        // Share the path lock and atomic publication with model and permission updates.
        migrations::settings_update::transform_settings_with_before_publish(
            path,
            |root| {
                let obj = root
                    .entry("sandbox")
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
                    .ok_or("sandbox must be an object")?;
                if obj.get("excludedCommands").is_some_and(|v| {
                    !v.as_array()
                        .is_some_and(|items| items.iter().all(Value::is_string))
                }) {
                    return Err("sandbox.excludedCommands must be an array of strings".into());
                }
                mutate(obj);
                Ok(())
            },
            || {},
        )
    }

    let (body, is_error) = match action {
        SandboxAction::SetEnabled(enabled) => {
            let Some(path) = paths.destination_path(PermissionUpdateDestination::UserSettings)
            else {
                return;
            };
            match merge(&path, |o| {
                o.insert("enabled".to_string(), json!(enabled));
            }) {
                Ok(()) => (
                    format!(
                        "Sandbox mode {}.",
                        if enabled { "enabled" } else { "disabled" }
                    ),
                    false,
                ),
                Err(e) => (
                    format!("Session changed, but failed to save sandbox setting: {e}"),
                    true,
                ),
            }
        }
        SandboxAction::Exclude(pattern) => {
            let Some(path) = paths.destination_path(PermissionUpdateDestination::LocalSettings)
            else {
                return;
            };
            let clean = pattern.clone();
            match merge(&path, |o| {
                let list = o
                    .entry("excludedCommands")
                    .or_insert_with(|| Value::Array(Vec::new()));
                if let Some(arr) = list.as_array_mut() {
                    if !arr.iter().any(|v| v.as_str() == Some(clean.as_str())) {
                        arr.push(json!(clean));
                    }
                }
            }) {
                Ok(()) => {
                    // claude-code 2.1.205 echoes the settings file's
                    // cwd-relative path (fallback literal when unresolvable).
                    let rel = std::env::current_dir()
                        .ok()
                        .and_then(|cwd| {
                            path.strip_prefix(&cwd)
                                .ok()
                                .map(std::path::Path::to_path_buf)
                        })
                        .map_or_else(
                            || ".lingxi/settings.local.json".to_string(),
                            |p| p.display().to_string(),
                        );
                    (
                        format!("Added \"{pattern}\" to excluded commands in {rel}"),
                        false,
                    )
                }
                Err(e) => (format!("Failed to update excluded commands: {e}"), true),
            }
        }
    };
    let _ = turn_tx.send(TurnEvent::SystemNotice {
        body: body.into(),
        is_error,
    });
}

/// Roll a `/cd` transcript move back when the durable background launch
/// identity could not be refreshed. `launch.json` is authoritative: callers
/// invoke this only after its read/write path returned an error, before
/// acknowledging the directory change. If the inverse move also fails, keep
/// the live cwd paired with the transcript that did move and terminal-fail the
/// background job so a later respawn cannot consume the stale launch record.
pub(crate) async fn rollback_cd_after_launch_identity_failure(
    orch: &std::sync::Arc<orchestrator::ConversationOrchestrator>,
    session_cwd: &std::sync::Arc<tool_api::SessionCwd>,
    previous: (std::path::PathBuf, Vec<std::path::PathBuf>),
    refresh_error: &str,
) -> String {
    let previous_cwd = previous.0.clone();
    match orch.retarget_transcript_for_cwd(&previous_cwd).await {
        Ok(_) => {
            session_cwd.swap(previous.0, previous.1);
            format!("Could not change directory: {refresh_error}")
        }
        Err(rollback_error) => {
            fail_current_background_job_after_cd_failure(&format!(
                "background launch identity refresh failed and transcript rollback failed: {refresh_error}; rollback: {rollback_error}"
            ));
            tracing::error!(
                %refresh_error,
                %rollback_error,
                "failed to roll back /cd after background launch identity refresh failure; job disabled"
            );
            format!(
                "Could not change directory: {refresh_error}; background session disabled because transcript rollback failed: {rollback_error}"
            )
        }
    }
}

pub(crate) fn fail_current_background_job_after_cd_failure(detail: &str) {
    let Ok(job_dir_raw) = std::env::var("LINGXI_JOB_DIR") else {
        return;
    };
    let job_dir = std::path::PathBuf::from(job_dir_raw);
    let Some(short) = job_dir.file_name().and_then(|value| value.to_str()) else {
        return;
    };
    let Some(config_home) = job_dir.parent().and_then(std::path::Path::parent) else {
        return;
    };
    if let Err(error) = crate::agents_registry::update_job_state_with_detail(
        config_home,
        short,
        "failed",
        None,
        detail,
    ) {
        tracing::warn!(%error, "failed to disable background job after /cd rollback failure");
    }
}

fn live_permission_rule_update(
    update: &permission::PermissionUpdate,
    remove: bool,
) -> lingxi_core::types::utf16_json::Utf16JsonProjection {
    use lingxi_core::types::utf16_json::Utf16JsonProjection as Ujp;
    use permission::{PermissionBehavior, PermissionUpdateDestination};
    let destination = match update.destination {
        PermissionUpdateDestination::UserSettings => "userSettings",
        PermissionUpdateDestination::ProjectSettings => "projectSettings",
        PermissionUpdateDestination::LocalSettings => "localSettings",
        PermissionUpdateDestination::Session => "session",
        PermissionUpdateDestination::CliArg => "cliArg",
    };
    let behavior = match update.rule.behavior {
        PermissionBehavior::Allow => "allow",
        PermissionBehavior::Deny => "deny",
        PermissionBehavior::Ask => "ask",
    };
    let mut rule = Ujp::object(vec![(
        "toolName".to_owned(),
        Ujp::from(update.rule.value.tool_name.as_str()),
    )])
    .expect("permission rule is a valid JSON object");
    if let Some(content) = &update.rule.value.rule_content {
        rule.set_field("ruleContent", content.clone())
            .expect("rule content field is valid");
    }
    let rules = Ujp::array(vec![rule]).expect("permission rules is a valid JSON array");
    Ujp::object(vec![
        (
            "type".to_owned(),
            Ujp::from(if remove { "removeRules" } else { "addRules" }),
        ),
        ("destination".to_owned(), Ujp::from(destination)),
        ("behavior".to_owned(), Ujp::from(behavior)),
        ("rules".to_owned(), rules),
    ])
    .expect("permission update is a valid JSON object")
}

/// Run one `/permissions` [`tui::bottom_pane::PermissionAction`] to
/// completion: merge the added/removed rule into its destination settings file
/// via [`permission::persist_permission_update`] /
/// [`permission::remove_permission_update`], then update the SDK live policy
/// and the transport cache for the edited settings layer. The snapshot slot
/// is re-read from disk afterward so the next
/// `/permissions` open reflects the edit, and the outcome is reported to the
/// transcript via `TurnEvent::SystemNotice` — using the shared callback
/// off-loop shape.
pub(crate) async fn run_permission_action(
    action: tui::bottom_pane::PermissionAction,
    mut paths: permission::PermissionPaths,
    session_allow_rules: std::sync::Arc<tokio::sync::Mutex<Vec<permission::PermissionRule>>>,
    turn_tx: tui_core::orchestrator_bridge::TurnSender,
    snapshot: std::sync::Arc<
        std::sync::Mutex<tui::bottom_pane::permissions_editor_view::PermissionsSnapshot>,
    >,
    // (P1-08 runtime `/add-dir` live effect) the SAME session cwd cell the file
    // tools gate on + the live MCP registry — used only by the `AddDirectory`
    // arm to apply the add to the running session (file access + roots/list).
    session_cwd: std::sync::Arc<tool_api::SessionCwd>,
    mcp_registry: std::sync::Arc<mcp::McpRegistry>,
    policy_gate: Option<std::sync::Arc<dyn permission::PermissionGate>>,
    // Used by the `AddDirectory` arm to fire the `DirectoryAdded` hook
    // (2.1.219) after a directory is actually added, and by `/cd` to persist
    // the transcript relocation against the concrete session writer.
    orch: std::sync::Arc<orchestrator::ConversationOrchestrator>,
) {
    use permission::{
        persist_permission_update, remove_permission_update, PermissionBehavior, PermissionRule,
        PermissionRuleSource, PermissionRuleValue, PermissionUpdate, PermissionUpdateDestination,
    };
    use tui::bottom_pane::permissions_editor_view::PermissionsSnapshot;
    use tui::bottom_pane::PermissionAction;
    use tui_core::orchestrator_bridge::TurnEvent;

    // Resolve at the action boundary, after any preceding /cd completed.
    paths.cwd = session_cwd.cwd();

    let behavior_word = |b: PermissionBehavior| match b {
        PermissionBehavior::Allow => "allow",
        PermissionBehavior::Deny => "deny",
        PermissionBehavior::Ask => "ask",
    };
    let dest_word = |d: PermissionUpdateDestination| match d {
        PermissionUpdateDestination::UserSettings => "user settings",
        PermissionUpdateDestination::ProjectSettings => "project settings",
        PermissionUpdateDestination::LocalSettings => "local settings",
        PermissionUpdateDestination::Session => "session",
        PermissionUpdateDestination::CliArg => "cli",
    };
    // The source an added/removed rule is tagged with, for its destination file
    // (persist keys off `behavior` + `destination`, not `source`; this is for
    // the live `session_allow_rules` citation on an allow add).
    let dest_source = |d: PermissionUpdateDestination| match d {
        PermissionUpdateDestination::UserSettings => {
            PermissionRuleSource::Settings(lingxi_core::types::SettingsScope::User)
        }
        PermissionUpdateDestination::ProjectSettings => {
            PermissionRuleSource::Settings(lingxi_core::types::SettingsScope::Project)
        }
        PermissionUpdateDestination::LocalSettings => {
            PermissionRuleSource::Settings(lingxi_core::types::SettingsScope::Local)
        }
        PermissionUpdateDestination::Session => PermissionRuleSource::Session,
        PermissionUpdateDestination::CliArg => PermissionRuleSource::CliArg,
    };
    let refresh = |paths: &permission::PermissionPaths| {
        let fresh = PermissionsSnapshot::load(paths);
        if let Ok(mut slot) = snapshot.lock() {
            *slot = fresh;
        }
    };

    match action {
        PermissionAction::Add {
            rule,
            behavior,
            dest,
        } => {
            let update = PermissionUpdate {
                rule: PermissionRule {
                    value: PermissionRuleValue::from_rule_string(&rule),
                    behavior,
                    source: dest_source(dest),
                },
                destination: dest,
            };
            match persist_permission_update(&update, &paths).await {
                Ok(written) => {
                    if let Some(gate) = &policy_gate {
                        gate.apply_permission_updates(&[live_permission_rule_update(
                            &update, false,
                        )]);
                    }
                    if behavior == PermissionBehavior::Allow {
                        let mut rules = session_allow_rules.lock().await;
                        if !rules.contains(&update.rule) {
                            rules.push(update.rule.clone());
                        }
                    }
                    refresh(&paths);
                    let body = if written {
                        format!(
                            "✓ Added {rule} to {} rules ({}).",
                            behavior_word(behavior),
                            dest_word(dest)
                        )
                    } else {
                        format!(
                            "{rule} is already in {} rules ({}).",
                            behavior_word(behavior),
                            dest_word(dest)
                        )
                    };
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: body.into(),
                        is_error: false,
                    });
                }
                Err(e) => {
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: format!("✗ Failed to add permission rule: {e}").into(),
                        is_error: true,
                    });
                }
            }
        }
        PermissionAction::Remove {
            rule,
            behavior,
            dest,
        } => {
            let update = PermissionUpdate {
                rule: PermissionRule {
                    value: PermissionRuleValue::from_rule_string(&rule),
                    behavior,
                    source: dest_source(dest),
                },
                destination: dest,
            };
            match remove_permission_update(&update, &paths).await {
                Ok(removed) => {
                    if let Some(gate) = &policy_gate {
                        gate.apply_permission_updates(&[live_permission_rule_update(
                            &update, true,
                        )]);
                    }
                    // A local revocation must preserve an independent user,
                    // project or session grant with the same match value.
                    if behavior == PermissionBehavior::Allow {
                        session_allow_rules
                            .lock()
                            .await
                            .retain(|rule| rule != &update.rule);
                    }
                    refresh(&paths);
                    let body = if removed {
                        format!(
                            "✓ Removed {rule} from {} rules ({}).",
                            behavior_word(behavior),
                            dest_word(dest)
                        )
                    } else {
                        format!(
                            "{rule} was not found in {} rules ({}).",
                            behavior_word(behavior),
                            dest_word(dest)
                        )
                    };
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: body.into(),
                        is_error: false,
                    });
                }
                Err(e) => {
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: format!("✗ Failed to remove permission rule: {e}").into(),
                        is_error: true,
                    });
                }
            }
        }
        // `/add-dir <path>`: add a working directory to the destination
        // settings file's `permissions.additionalDirectories` via the shared
        // `permission::persist_workspace_directory` seam (idempotent). Reuses
        // this off-loop effect channel rather than adding a new callback. The
        // shared `PermissionsSnapshot` tracks only allow/ask/deny rules (not
        // directories), so no `refresh(&paths)` is needed here.
        PermissionAction::AddDirectory { path, dest } => {
            match permission::persist_workspace_directory(&path, true, dest, &paths).await {
                Ok(written) => {
                    // LIVE session effect (parity 2.1.207 P1-08): whether or not
                    // the settings WRITE was new, apply the add to the RUNNING
                    // session so file tools and MCP roots honor it without a
                    // reboot. `path` is already absolute + normalized
                    // (`add_dir::resolve_and_validate`), matching
                    // `expand_trusted_dir` on an absolute path. `add_trusted_dir`
                    // is the authoritative jzn-style change-compare: on a REAL
                    // change (not already trusted) we also push the dir into the
                    // live MCP roots source and fan out
                    // `notifications/roots/list_changed` to every connected
                    // server; an already-trusted dir is a no-op with NO
                    // notification. This mirrors claude-code's live
                    // `toolPermissionContext.additionalWorkingDirectories`
                    // update → `notifyMcpRootsListChanged`.
                    if session_cwd.add_trusted_dir(std::path::PathBuf::from(&path)) {
                        mcp_registry.add_root(std::path::PathBuf::from(&path));
                        mcp_registry.notify_roots_list_changed_all().await;
                        // `DirectoryAdded` (2.1.219) fires ONLY on a real
                        // change, alongside the roots notification — an
                        // already-trusted directory is a no-op for both. The
                        // source doubles as the hook matcher query.
                        orch.fire_directory_added(&path, "slash_command").await;
                        if let Some(writer) = orch.session_transcript_writer() {
                            let transcript = writer.active_path();
                            if let Some(source) = transcript.parent() {
                                if let Err(error) = session::jsonl::record_session_alias(
                                    &paths.lingxi_home,
                                    source,
                                    std::path::Path::new(&path),
                                )
                                .await
                                {
                                    tracing::warn!(%error, "session alias could not be recorded after /add-dir");
                                }
                            }
                        }
                    }
                    // claude-code 2.1.205 success/already echoes, byte-exact:
                    // `Added ${path} as a working directory and saved to local
                    // settings` (persisted) / `… for this session` (session
                    // scope) / `${path} is already added as a working
                    // directory.`
                    let body = if written {
                        match dest {
                            PermissionUpdateDestination::Session => {
                                format!("Added {path} as a working directory for this session")
                            }
                            PermissionUpdateDestination::LocalSettings => format!(
                                "Added {path} as a working directory and saved to local settings"
                            ),
                            other => format!(
                                "Added {path} as a working directory and saved to {}",
                                dest_word(other)
                            ),
                        }
                    } else {
                        format!("{path} is already added as a working directory.")
                    };
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: body.into(),
                        is_error: false,
                    });
                }
                Err(e) => {
                    // claude-code's save-failure variant (the session add is
                    // what failed here, but the message shape is preserved).
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: format!(
                            "Added {path} as a working directory. Failed to save to local settings: {e}"
                        )
                        .into(),
                        is_error: true,
                    });
                }
            }
        }
        // `/cd <path>`: move the session's working directory (parity 2.1.207
        // `local-jsx` `name:"cd"`). Reuses this off-loop effect channel (like
        // `AddDirectory`) rather than a dedicated app callback. The confirm
        // already happened in the TUI (`cd_confirm_view`); `path` is absolute +
        // validated (`add_dir::resolve_and_validate`). Move the SAME shared
        // `SessionCwd` cell — so every FS/Bash tool + the memory hierarchy
        // observe the new cwd, and the swap's registered on-swap callback clears
        // the cwd-keyed conditional-rules cache (the `<env>`/gitStatus sections
        // recompute each turn: this IS the "loads project configuration from
        // that location" reload) — then emit `tengu_cd_command` and print the
        // byte-exact result message. `change_cwd` PRESERVES the additional
        // working directories (settings dirs + runtime `/add-dir` grants),
        // publishing `[target, ...additional]`: claude-code's `/cd` (`sMs` →
        // `process.chdir; kN(Ct())`) only moves the cwd and never touches
        // `additionalWorkingDirectories`, whose union with the cwd is the
        // file-tool allow-set (`EJ = new Set([cwd, ...additional])`). A plain
        // `swap(target, vec![target])` would instead drop every `/add-dir` grant.
        PermissionAction::ChangeDirectory { path } => {
            let target = std::path::PathBuf::from(&path);
            let previous = session_cwd.snapshot();
            session_cwd.change_cwd(target.clone());
            let transcript_path = match orch.retarget_transcript_for_cwd(&target).await {
                Ok(path) => path,
                Err(error) => {
                    // A cwd move without its transcript is not a successful
                    // session move: resume/indexing from the target directory
                    // could select a partial file and hide the pre-move history.
                    // Restore the cwd + trusted roots atomically before reporting
                    // the rejection. `SessionCwd::swap` is infallible, so this
                    // rollback cannot leave the file tools in a half-moved state.
                    session_cwd.swap(previous.0, previous.1);
                    tracing::warn!(%error, "failed to retarget transcript after /cd; rolled back cwd");
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: format!("Could not change directory: {error}").into(),
                        is_error: true,
                    });
                    return;
                }
            };
            if let Some(path) = transcript_path {
                if let Err(error) =
                    crate::background_launch::refresh_current_background_launch_identity(
                        &target, &path,
                    )
                {
                    let body = rollback_cd_after_launch_identity_failure(
                        &orch,
                        &session_cwd,
                        previous,
                        &error.to_string(),
                    )
                    .await;
                    tracing::warn!(
                        %error,
                        "rejected /cd because background launch identity is stale"
                    );
                    let _ = turn_tx.send(TurnEvent::SystemNotice {
                        body: body.into(),
                        is_error: true,
                    });
                    return;
                }
            }
            let live_paths = permission::PermissionPaths {
                lingxi_home: paths.lingxi_home.clone(),
                cwd: target,
            };
            refresh(&live_paths);
            command_api::builtins::cd::emit_command();
            let _ = turn_tx.send(TurnEvent::SystemNotice {
                body: command_api::builtins::cd::result_message(&path).into(),
                is_error: false,
            });
        }
    }
}

/// Read the same source-aware catalog used by Desktop, including revisions.
fn load_fusion_setup_snapshot(
    context: &configuration_admin::settings_bridge::SettingsContext,
) -> Result<tui::fusion::setup::FusionSettingsSnapshot, String> {
    tui::fusion::persist::snapshot_from_catalog(&configuration_admin::fusion_admin::catalog_json(
        context,
    )?)
}

/// Save the selected strategy under a single settings transaction. The revision
/// captured when the wizard opened fences changes to any sibling strategy.
fn run_fusion_setup_action(
    action: tui::bottom_pane::FusionSetupAction,
    turn_tx: &tui_core::orchestrator_bridge::TurnSender,
    snapshot: &std::sync::Arc<std::sync::Mutex<tui::fusion::setup::FusionSettingsSnapshot>>,
    context: &configuration_admin::settings_bridge::SettingsContext,
) {
    use tui::bottom_pane::FusionSetupAction;
    use tui_core::orchestrator_bridge::TurnEvent;
    let FusionSetupAction::Save {
        roles,
        enable,
        reference,
        name,
        expected_revision,
        make_default,
    } = action;
    let save = (|| {
        let catalog = configuration_admin::fusion_admin::catalog_json(context)?;
        let payload = tui::fusion::persist::save_payload(
            &catalog,
            &reference,
            &name,
            &roles,
            enable,
            make_default,
        )?;
        configuration_admin::fusion_admin::apply_command(
            context,
            &client::protocol::commands::FusionAdminCommandDto {
                action: "save".into(),
                scope: Some(tui::fusion::setup::scope_label(reference.scope).into()),
                target: Some(reference.id.clone()),
                revision: Some(expected_revision),
                payload_json: Some(payload.to_string()),
                operation_id: None,
            },
        )
    })();
    // Refresh after a conflict as well, so opening setup again captures a new revision.
    if let Ok(current) = load_fusion_setup_snapshot(context) {
        if let Ok(mut guard) = snapshot.lock() {
            *guard = current;
        }
    }
    let (body, is_error) = match save {
        Ok(()) => (format!("✓ Fusion strategy {name} ({reference}) saved. Run /fusion --strategy {reference} PROMPT to use it."), false),
        Err(error) => (format!("✗ Could not save Fusion strategy {name}: {error}"), true),
    };
    let _ = turn_tx.send(TurnEvent::SystemNotice {
        body: body.into(),
        is_error,
    });
}

/// Persist an interactive connect action through the canonical account authority.
pub(crate) async fn run_connect_action(
    config: Arc<harness_runtime::desktop::DesktopConfig>,
    catalog_registry: harness_runtime::desktop::FusionCatalogRegistry,
    action: tui::bottom_pane::ConnectAction,
    credentials: Arc<secret::CredentialManager>,
    turn_tx: tui_core::orchestrator_bridge::TurnSender,
) {
    use tui::bottom_pane::ConnectAction;
    use tui_core::orchestrator_bridge::TurnEvent;
    let (provider_id, key) = match action {
        ConnectAction::StoreKey { provider_id, key } => (provider_id, Some(key)),
        ConnectAction::OAuth { provider_id } => (provider_id, None),
        ConnectAction::Copilot { .. } => {
            let _ = turn_tx.send(TurnEvent::SystemNotice {
                body: "This sign-in method is not supported by provider accounts.".into(),
                is_error: true,
            });
            return;
        }
    };
    match crate::commands::provider::connect_account(&config, credentials, provider_id.clone(), key)
        .await
    {
        Ok(snapshot) => {
            if catalog_registry
                .refresh_provider_accounts(snapshot)
                .is_err()
            {
                let _ = turn_tx.send(TurnEvent::SystemNotice {
                    body: "The account was saved, but the current catalog could not refresh."
                        .into(),
                    is_error: true,
                });
                return;
            }
            let _ = turn_tx.send(TurnEvent::ProviderConnected { provider_id });
            let _ = turn_tx.send(TurnEvent::SystemNotice {
                body: "Provider account saved.".into(),
                is_error: false,
            });
        }
        Err(message) => {
            let _ = turn_tx.send(TurnEvent::SystemNotice {
                body: message.into(),
                is_error: true,
            });
        }
    }
}

/// Merge the desktop engine's push-only workflow feed into the same render
/// channel as turn output. The registry is consulted only when a new task/run
/// first appears, so this is event-triggered seeding rather than periodic
/// polling.
async fn forward_desktop_workflow_event(
    turn_tx: &tui_core::orchestrator_bridge::TurnSender,
    event: harness_runtime::desktop::DesktopWorkflowEvent,
    status_run_id: Option<String>,
) {
    use tui_core::multiagent::{MultiAgentEvent, WorkflowProgressEvent};
    use tui_core::orchestrator_bridge::TurnEvent;

    match event {
        harness_runtime::desktop::DesktopWorkflowEvent::Progress {
            task_id,
            run_id,
            progress,
        } => {
            let _ = turn_tx
                .send_output(TurnEvent::MultiAgent(MultiAgentEvent::WorkflowProgress(
                    WorkflowProgressEvent {
                        task_id,
                        run_id,
                        kind: progress.kind,
                        index: progress.index,
                        title: progress.title,
                        label: progress.label,
                        phase_index: progress.phase_index.map(|value| value as usize),
                        phase_title: progress.phase_title,
                        state: progress.state,
                        queued_at_ms: progress.queued_at_ms,
                        started_at_ms: progress.started_at_ms,
                        tokens: progress.tokens,
                        tool_calls: progress.tool_calls,
                    },
                )))
                .await;
        }
        harness_runtime::desktop::DesktopWorkflowEvent::Status { task_id, status } => {
            let _ = turn_tx
                .send_output(TurnEvent::MultiAgent(
                    MultiAgentEvent::WorkflowStatusChanged {
                        task_id,
                        run_id: status_run_id,
                        status: match status {
                            tasks::TaskStatus::Pending => "pending",
                            tasks::TaskStatus::Running => "running",
                            tasks::TaskStatus::Paused => "paused",
                            tasks::TaskStatus::Completed => "completed",
                            tasks::TaskStatus::Failed => "failed",
                            tasks::TaskStatus::Killed => "killed",
                        }
                        .to_owned(),
                        ended_at_ms: None,
                    },
                ))
                .await;
        }
    }
}

fn spawn_workflow_event_forwarder(
    mut src: tokio::sync::mpsc::UnboundedReceiver<harness_runtime::desktop::DesktopWorkflowEvent>,
    registry: Arc<dyn lingxi_core::host::task_registry::TaskRegistryHandle>,
    turn_tx: tui_core::orchestrator_bridge::TurnSender,
) {
    use std::collections::HashMap;
    use tui_core::multiagent::{workflow_row_from_record, MultiAgentEvent};
    use tui_core::orchestrator_bridge::TurnEvent;

    tokio::spawn(async move {
        let mut known_runs: HashMap<String, String> = HashMap::new();
        let mut pending_events: HashMap<
            String,
            Vec<harness_runtime::desktop::DesktopWorkflowEvent>,
        > = HashMap::new();
        while let Some(event) = src.recv().await {
            match event {
                harness_runtime::desktop::DesktopWorkflowEvent::Progress {
                    task_id,
                    run_id,
                    progress,
                } => {
                    let current = harness_runtime::desktop::DesktopWorkflowEvent::Progress {
                        task_id: task_id.clone(),
                        run_id: run_id.clone(),
                        progress,
                    };
                    if known_runs.get(&task_id) != Some(&run_id) {
                        let mut seeded = false;
                        if let Ok(rows) = registry.list_workflows().await {
                            if let Some(row) = rows.into_iter().find(|row| {
                                row.task_id == task_id
                                    && row.run_id.as_deref() == Some(run_id.as_str())
                            }) {
                                known_runs.insert(task_id.clone(), run_id.clone());
                                let _ = turn_tx
                                    .send_output(TurnEvent::MultiAgent(
                                        MultiAgentEvent::WorkflowUpsert(workflow_row_from_record(
                                            row,
                                        )),
                                    ))
                                    .await;
                                seeded = true;
                            }
                        }
                        if !seeded {
                            pending_events.entry(task_id).or_default().push(current);
                            continue;
                        }
                        if let Some(events) = pending_events.remove(&task_id) {
                            for event in events {
                                forward_desktop_workflow_event(
                                    &turn_tx,
                                    event,
                                    known_runs.get(&task_id).cloned(),
                                )
                                .await;
                            }
                        }
                    }
                    forward_desktop_workflow_event(&turn_tx, current, None).await;
                }
                harness_runtime::desktop::DesktopWorkflowEvent::Status { task_id, status } => {
                    if known_runs.contains_key(&task_id) {
                        let status_run_id = known_runs.get(&task_id).cloned();
                        forward_desktop_workflow_event(
                            &turn_tx,
                            harness_runtime::desktop::DesktopWorkflowEvent::Status {
                                task_id,
                                status,
                            },
                            status_run_id,
                        )
                        .await;
                        continue;
                    }
                    let current = harness_runtime::desktop::DesktopWorkflowEvent::Status {
                        task_id: task_id.clone(),
                        status,
                    };
                    let mut seeded = false;
                    if let Ok(rows) = registry.list_workflows().await {
                        if let Some(row) = rows.into_iter().find(|row| row.task_id == task_id) {
                            known_runs
                                .insert(task_id.clone(), row.run_id.clone().unwrap_or_default());
                            let _ = turn_tx
                                .send_output(TurnEvent::MultiAgent(
                                    MultiAgentEvent::WorkflowUpsert(workflow_row_from_record(row)),
                                ))
                                .await;
                            seeded = true;
                        }
                    }
                    if !seeded {
                        pending_events.entry(task_id).or_default().push(current);
                        continue;
                    }
                    if let Some(events) = pending_events.remove(&task_id) {
                        for event in events {
                            forward_desktop_workflow_event(
                                &turn_tx,
                                event,
                                known_runs.get(&task_id).cloned(),
                            )
                            .await;
                        }
                    }
                    forward_desktop_workflow_event(
                        &turn_tx,
                        current,
                        known_runs.get(&task_id).cloned(),
                    )
                    .await;
                }
            }
        }
    });
}

enum StatusChange {
    Update(&'static str, Option<&'static str>),
    Flush(tokio::sync::oneshot::Sender<()>),
}

/// A single owner per mount. A slow registry lock blocks only this thread.
/// Backpressure on a full queue keeps distinct idle transitions in order.
struct StatusWriter {
    tx: tokio::sync::mpsc::Sender<StatusChange>,
    finished: tokio::sync::oneshot::Receiver<()>,
}

#[derive(Clone)]
struct StatusSender(tokio::sync::mpsc::WeakSender<StatusChange>);

impl StatusSender {
    async fn update_status(&self, status: &'static str, reason: Option<&'static str>) {
        if let Some(sender) = self.0.upgrade() {
            let _ = sender.send(StatusChange::Update(status, reason)).await;
        }
    }

    async fn flush(&self) {
        if let Some(sender) = self.0.upgrade() {
            let (done, finished) = tokio::sync::oneshot::channel();
            if sender.send(StatusChange::Flush(done)).await.is_ok() {
                let _ = finished.await;
            }
        }
    }
}

impl StatusWriter {
    fn start(mut persist: impl FnMut(&'static str, Option<&'static str>) + Send + 'static) -> Self {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<StatusChange>(128);
        let (done, finished) = tokio::sync::oneshot::channel();
        let worker = std::thread::Builder::new()
            .name("lingxi-session-status".into())
            .spawn(move || {
                while let Some(change) = rx.blocking_recv() {
                    match change {
                        StatusChange::Update(status, reason) => persist(status, reason),
                        StatusChange::Flush(reply) => {
                            let _ = reply.send(());
                        }
                    }
                }
                drop(persist);
                let _ = done.send(());
            });
        if let Err(error) = worker {
            // The registry is best-effort. A closed receiver disables updates
            // without preventing permission exchanges from completing.
            tracing::warn!(%error, "could not start session status writer");
        }
        Self { tx, finished }
    }

    fn sender(&self) -> StatusSender {
        StatusSender(self.tx.downgrade())
    }

    async fn drain(self) {
        drop(self.tx);
        let _ = self.finished.await;
    }
}

/// (M8 cc2.1.198) Interpose the bridge channel: pass every [`tui::events::
/// orchestrator_bridge::TurnEvent`] through unchanged while mirroring the
/// turn lifecycle into the live-session registry record — `TurnStarted` →
/// `busy`, `TurnEnded` → `idle` (binary status `Za`/`Cu`: busy while
/// loading, idle at rest). Mid-turn stream events (text/tool deltas) carry
/// no status change; the waiting → busy edge is owned by the permission
/// forwarder (which observes the dialog's actual resolution). Detached task;
/// ends when the source channel closes.
fn spawn_status_bridge_forwarder(
    src: tui_core::orchestrator_bridge::TurnReceiver,
    reg: StatusSender,
) -> tui_core::orchestrator_bridge::TurnReceiver {
    use tui_core::orchestrator_bridge::TurnEvent;
    src.forward(move |event| {
        let (status, reason) = match event {
            TurnEvent::TurnStarted | TurnEvent::TurnStartedWithCancel(_) => ("busy", None),
            TurnEvent::TurnEnded(_) => ("idle", None),
            TurnEvent::PermissionRequest { .. } => ("waiting", Some("permission prompt")),
            _ => return None,
        };
        let reg = reg.clone();
        Some(async move { reg.update_status(status, reason).await })
    })
}

/// (M8 cc2.1.198) Interpose the permission channel: each
/// [`tui_core::permission_bridge::PermissionExchange`] marks the session
/// `waiting` / `"permission prompt"` (the binary's `Pb` reason for an open
/// permission dialog @222989611) and has its one-shot responder wrapped so
/// the RESOLUTION (user answered, or dialog dropped = cancel) flips the
/// status back to `busy` — the turn is running again; `TurnEnded` later
/// settles it to `idle`. The wrapped responder forwards the response (or the
/// drop) to the original gate unchanged.
fn spawn_status_permission_forwarder(
    mut src: tokio::sync::mpsc::Receiver<tui_core::permission_bridge::PermissionExchange>,
    reg: StatusSender,
) -> tokio::sync::mpsc::Receiver<tui_core::permission_bridge::PermissionExchange> {
    // Same capacity as the gate's channel (init.rs `channel(16)`).
    let (tx, rx) = tokio::sync::mpsc::channel(16);
    tokio::spawn(async move {
        while let Some(mut exchange) = src.recv().await {
            reg.update_status("waiting", Some("permission prompt"))
                .await;
            let (wrapped_tx, wrapped_rx) = tokio::sync::oneshot::channel();
            let original_tx = std::mem::replace(&mut exchange.resp_tx, wrapped_tx);
            let reg = reg.clone();
            tokio::spawn(async move {
                let resolved = wrapped_rx.await;
                reg.update_status("busy", None).await;
                if let Ok(resp) = resolved {
                    let _ = original_tx.send(resp);
                }
                // Err = the TUI dropped the responder (cancel); dropping
                // `original_tx` here propagates exactly that to the gate.
            });
            if tx.send(exchange).await.is_err() {
                break;
            }
        }
    });
    rx
}

fn spawn_status_ask_user_question_forwarder(
    mut src: tokio::sync::mpsc::Receiver<tool_api::ask_user_question::AskUserQuestionExchange>,
    reg: StatusSender,
) -> tokio::sync::mpsc::Receiver<tool_api::ask_user_question::AskUserQuestionExchange> {
    let (tx, rx) = tokio::sync::mpsc::channel(16);
    tokio::spawn(async move {
        while let Some(mut exchange) = src.recv().await {
            reg.update_status("waiting", Some("question prompt")).await;
            let (wrapped_tx, wrapped_rx) = tokio::sync::oneshot::channel();
            let original_tx = std::mem::replace(&mut exchange.resp_tx, wrapped_tx);
            let reg = reg.clone();
            tokio::spawn(async move {
                let resolved = wrapped_rx.await;
                reg.update_status("busy", None).await;
                if let Ok(resp) = resolved {
                    let _ = original_tx.send(resp);
                }
            });
            if tx.send(exchange).await.is_err() {
                break;
            }
        }
    });
    rx
}

fn spawn_status_computer_access_forwarder(
    mut src: tokio::sync::mpsc::Receiver<permission::computer_access::ComputerAccessExchange>,
    reg: StatusSender,
) -> tokio::sync::mpsc::Receiver<permission::computer_access::ComputerAccessExchange> {
    let (tx, rx) = tokio::sync::mpsc::channel(16);
    tokio::spawn(async move {
        while let Some(mut exchange) = src.recv().await {
            reg.update_status("waiting", Some("computer access prompt"))
                .await;
            let (wrapped_tx, wrapped_rx) = tokio::sync::oneshot::channel();
            let original_tx = std::mem::replace(&mut exchange.resp_tx, wrapped_tx);
            let reg = reg.clone();
            tokio::spawn(async move {
                let resolved = wrapped_rx.await;
                reg.update_status("busy", None).await;
                if let Ok(resp) = resolved {
                    let _ = original_tx.send(resp);
                }
            });
            if tx.send(exchange).await.is_err() {
                break;
            }
        }
    });
    rx
}

/// Snapshot the orchestrator's MCP/hooks/agents/model listings into a
/// `tui::session::SessionInfo` for the full-page screens (`/mcp`,
/// `/hooks`, `/agents`, `/doctor`, `/model`). Awaited once before the blocking
/// TUI loop starts, mirroring the iocraft screens' capture-at-open contract.
async fn build_session_info(
    orch: &dyn OrchestratorHandle,
    default_model_provenance: lingxi_core::host::ModelProvenance,
    model_allowlist: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
    model_overrides: std::collections::BTreeMap<String, String>,
) -> tui::session::SessionInfo {
    use tui::session::{DoctorInfo, InfoRow, ModelRow, SessionInfo};

    let servers = orch.list_mcp_servers().await;
    let mcp_connected = u32::try_from(
        servers
            .iter()
            .filter(|s| {
                matches!(
                    s.status,
                    lingxi_core::host::orchestrator::McpStatus::Connected
                )
            })
            .count(),
    )
    .unwrap_or(u32::MAX);
    let mcp_configured = u32::try_from(servers.len()).unwrap_or(u32::MAX);
    let mcp = servers
        .into_iter()
        .map(|s| {
            let status = match &s.status {
                lingxi_core::host::orchestrator::McpStatus::Connected => "connected".to_string(),
                lingxi_core::host::orchestrator::McpStatus::Disconnected => {
                    "disconnected".to_string()
                }
                lingxi_core::host::orchestrator::McpStatus::Error(e) => format!("error: {e}"),
            };
            InfoRow::new(s.name, Some(format!("{} · {status}", s.transport)))
        })
        .collect();

    let hooks = orch
        .list_hooks()
        .await
        .into_iter()
        .map(|h| {
            InfoRow::new(
                format!("{} ({})", h.name, h.event),
                Some(format!("{} · {}", h.hook_type, h.source)),
            )
        })
        .collect();

    let agents = orch
        .list_agents()
        .await
        .into_iter()
        .map(|a| {
            let detail = if a.description.is_empty() {
                a.source_group
            } else {
                a.description
            };
            InfoRow::new(a.name, (!detail.is_empty()).then_some(detail))
        })
        .collect();

    let current_snapshot = orch.get_status_snapshot().await;
    let current_model = current_snapshot.model;
    let current_profile = current_snapshot.model_profile;
    // Capture the FULL catalog (every provider's models, incl. aggregators like
    // OpenRouter). The picker no longer trims at capture time — it gates by LIVE
    // provider availability and per-provider curation at OPEN time
    // (`tui::session::connected_model_rows`), so a provider connected mid-session
    // can surface its models without a relaunch. Keeping the whole catalog here
    // is what makes that possible; a launch-time trim would permanently hide a
    // later-connected provider.
    let models = orch
        .list_model_listings()
        .await
        .into_iter()
        .map(|m| {
            let supports_multimodal = m.capabilities.vision || m.capabilities.documents;
            let details = build_model_details(&m);
            let is_current = m.request_model == current_model
                && current_profile
                    .as_deref()
                    .is_none_or(|p| p == m.provider_id);
            ModelRow {
                // Mark the current row by (model AND provider) so a wire id shared
                // across providers (e.g. `gpt-5.5` on both OpenAI and Copilot) only
                // dots the ACTUAL current provider's row. When the current profile
                // is unknown (None — e.g. resolve-by-id after a cross-provider
                // resume), fall back to matching by model id alone.
                is_current,
                // Keep `display` CLEAN — the `· 无思考` non-thinking tag is drawn at
                // picker-render time from `supports_reasoning`, NOT baked in here, so
                // the statusline / welcome identity (which read `display`) stay
                // untagged for a non-thinking current model.
                display: m.display_model,
                request_model: m.request_model,
                profile: (!m.provider_id.is_empty()).then_some(m.provider_id),
                provider_label: m.provider_label,
                provenance: if is_current {
                    default_model_provenance
                } else {
                    lingxi_core::host::ModelProvenance::ProviderCatalogTier
                },
                catalog_offered: m.metadata.catalog_offered,
                supports_reasoning: m.supports_reasoning,
                supports_multimodal,
                fusion_analyst_capable: m.fusion_analyst_capable,
                details,
            }
        })
        .collect();

    // Phase 8 (tui-rata command registry): `/skills` + `/memory` snapshots.
    // Small on-disk walks, captured once at launch like the listings above.
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let skills = skills_rows(&cwd, &crate::run::lingxi_home_dir());
    // One home lookup for both the `/memory` rows and the `/status` warnings.
    let home_dir = dirs::home_dir();
    let memory = home_dir
        .as_ref()
        .map_or_else(Vec::new, |home| memory_rows(&cwd, home));
    // The engine owns the loaded instruction snapshot and the live resolved
    // session model. Reuse its authoritative warnings so source filtering and
    // model switches agree with the prompt actually sent for this session.
    let large_memory_warnings = orch.large_memory_warnings().await.unwrap_or_default();

    SessionInfo {
        doctor: DoctorInfo::capture(mcp_configured, mcp_connected),
        mcp,
        hooks,
        agents,
        skills,
        memory,
        models,
        model_provenance: default_model_provenance,
        model_allowlist,
        model_overrides,
        large_memory_warnings,
    }
}

/// Flatten the on-disk skill sections (`skill::load_file_skill_sections`:
/// project `.lingxi/skills/` ancestors + user `~/.lingxi/skills/`) into
/// `/skills` rows: name + `"<section> · <description>"` detail.
fn skills_rows(cwd: &std::path::Path, lingxi_home: &std::path::Path) -> Vec<tui::session::InfoRow> {
    skill::load_file_skill_sections(cwd, lingxi_home)
        .into_iter()
        .flat_map(|section| {
            let source = section.title;
            section.rows.into_iter().map(move |row| {
                let detail = if row.description.trim().is_empty() {
                    source.clone()
                } else {
                    format!("{source} · {}", row.description)
                };
                tui::session::InfoRow::new(row.name, Some(detail))
            })
        })
        .collect()
}

/// The `/memory` tier rows, mirroring the iocraft `screens::memory::memory_tiers`
/// selector labels (read-only here): the always-offered Project + User tiers
/// (marked `(new)` when the file does not exist yet) plus any other LINGXI.md
/// the `memory::lingxi_md::hierarchy::walk` discovers (project parents).
fn memory_rows(cwd: &std::path::Path, os_home: &std::path::Path) -> Vec<tui::session::InfoRow> {
    use memory::lingxi_md::hierarchy::{user_config_dir, walk, FILE_NAME};
    use tui::session::InfoRow;

    let project_path = cwd.join(FILE_NAME);
    let user_path = user_config_dir(os_home).join(FILE_NAME);
    let suffix = |exists: bool| if exists { "" } else { " (new)" };
    let in_git = cwd.ancestors().any(|dir| dir.join(".git").exists());
    let mut rows = vec![
        InfoRow::new(
            "Project memory",
            Some(format!(
                "{} at ./{FILE_NAME}{}",
                if in_git { "Checked in" } else { "Saved" },
                suffix(project_path.is_file())
            )),
        ),
        InfoRow::new(
            "User memory",
            Some(format!(
                "Saved in {}{}",
                user_path.display(),
                suffix(user_path.is_file())
            )),
        ),
    ];
    for entry in walk(cwd, os_home, None).entries {
        if entry.path == project_path || entry.path == user_path {
            continue;
        }
        rows.push(InfoRow::new(
            entry.path.display().to_string(),
            Some("dynamically loaded".to_string()),
        ));
    }
    rows
}

/// Resolve `(lingxi_home, project_dir)` the settings reader/writer address.
///
/// `lingxi_home = ~/.claude` (the user settings root; `/dev/null` when no home
/// dir, matching `init::resolve_desktop_config`'s degrade); `project_dir =
/// std::env::current_dir()`, read AFTER `cwd::apply_cwd` so it reflects any
/// `--cwd`. These feed `migrations::settings_update::settings_path`.
fn settings_dirs() -> (std::path::PathBuf, std::path::PathBuf) {
    let lingxi_home = crate::run::lingxi_home_dir();
    let project_dir = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    (lingxi_home, project_dir)
}

#[derive(Debug, Default)]
struct ResolvedStatusLineConfigs {
    main: Option<tui_core::status_line_command::StatusLineConfig>,
    subagent: Option<tui_core::status_line_command::SubagentStatusLineConfig>,
}

/// Read effective `statusLine` and `subagentStatusLine` configurations with
/// source provenance, then freeze the trust/hook-policy decision that must be
/// checked before any process creation.
/// Answers: which status-line config is used when several tiers define one.
///
/// One of several orderings over these rungs; `lingxi_core::types::scope`'s module docs index them all and say which question each answers.
fn read_status_line_configs_from(
    lingxi_home: &std::path::Path,
    project_dir: &std::path::Path,
    managed_settings: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    workspace_trusted: bool,
    flag_settings: Option<&lingxi_core::settings::SettingsJson>,
    source_scope: (bool, bool, bool),
) -> ResolvedStatusLineConfigs {
    use migrations::settings_update::read_settings_map;
    use tui_core::status_line_command::{StatusLineExecutionPolicy, StatusLineSource};

    let mut status_line: Option<(serde_json::Value, StatusLineSource)> = None;
    let mut subagent_status_line: Option<(serde_json::Value, StatusLineSource)> = None;
    let mut disable_all_hooks = false;
    let mut managed_hooks_only = false;
    let file_layers = [
        (
            source_scope.0,
            lingxi_home.join("settings.json"),
            StatusLineSource::Known(lingxi_core::types::Scope::User),
        ),
        (
            source_scope.1,
            project_dir.join(branding::DOT_DIR).join("settings.json"),
            StatusLineSource::Known(lingxi_core::types::Scope::Project),
        ),
        (
            source_scope.2,
            project_dir
                .join(branding::DOT_DIR)
                .join("settings.local.json"),
            StatusLineSource::Known(lingxi_core::types::Scope::Local),
        ),
    ];
    for (enabled, path, source) in file_layers {
        if !enabled {
            continue;
        }
        if let Ok(map) = read_settings_map(&path) {
            if let Some(value) = map.get("statusLine") {
                status_line = Some((value.clone(), source));
            }
            if let Some(value) = map.get("subagentStatusLine") {
                subagent_status_line = Some((value.clone(), source));
            }
            if let Some(value) = map
                .get("disableAllHooks")
                .and_then(serde_json::Value::as_bool)
            {
                disable_all_hooks = value;
            }
            if let Some(value) = map
                .get("allowManagedHooksOnly")
                .and_then(serde_json::Value::as_bool)
            {
                managed_hooks_only = value;
            }
        }
    }
    if let Some(flag) = flag_settings {
        if let Some(value) = flag.status_line.as_ref() {
            status_line = Some((
                value.clone(),
                StatusLineSource::Known(lingxi_core::types::Scope::Flag),
            ));
        }
        if let Some(value) = flag.subagent_status_line.as_ref() {
            subagent_status_line = Some((
                value.clone(),
                StatusLineSource::Known(lingxi_core::types::Scope::Flag),
            ));
        }
        if let Some(value) = flag.disable_all_hooks {
            disable_all_hooks = value;
        }
        if let Some(value) = flag.allow_managed_hooks_only {
            managed_hooks_only = value;
        }
    }
    if let Some(value) = managed_setting_value(managed_settings, "statusLine") {
        status_line = Some((
            value,
            StatusLineSource::Known(lingxi_core::types::Scope::Managed),
        ));
    }
    if let Some(value) = managed_setting_value(managed_settings, "subagentStatusLine") {
        subagent_status_line = Some((
            value,
            StatusLineSource::Known(lingxi_core::types::Scope::Managed),
        ));
    }
    if let Some(value) =
        managed_setting_value(managed_settings, "disableAllHooks").and_then(|value| value.as_bool())
    {
        disable_all_hooks = value;
    }
    if let Some(value) = managed_setting_value(managed_settings, "allowManagedHooksOnly")
        .and_then(|value| value.as_bool())
    {
        managed_hooks_only = value;
    }

    let policy = StatusLineExecutionPolicy {
        workspace_trusted,
        disable_all_hooks,
        managed_hooks_only,
    };
    let main = status_line.and_then(|(value, source)| {
        tui_core::status_line_command::StatusLineConfig::from_settings_value(&value)
            .map(|config| config.with_execution_policy(source, policy))
    });
    let subagent = subagent_status_line.and_then(|(value, source)| {
        tui_core::status_line_command::SubagentStatusLineConfig::from_settings_value(&value)
            .map(|config| config.with_execution_policy(source, policy))
    });
    ResolvedStatusLineConfigs { main, subagent }
}

/// Parse one managed-settings member only at the existing typed status-line
/// consumer boundary. The source projection remains authoritative upstream.
fn managed_setting_value(
    settings: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    key: &str,
) -> Option<serde_json::Value> {
    settings
        .subprojection(&format!("/{key}"))
        .ok()?
        .to_json_string()
        .ok()
        .and_then(|json| serde_json::from_str(&json).ok())
}

/// Live wrapper over [`read_status_line_configs_from`].
fn workspace_is_trusted(
    global_config_path: Option<&std::path::Path>,
    project_dir: &std::path::Path,
) -> bool {
    global_config_path.is_some_and(|path| {
        migrations::global_config::check_has_trust_dialog_accepted(path, project_dir)
    })
}

fn read_status_line_configs(
    lingxi_home: &std::path::Path,
    project_dir: &std::path::Path,
    managed_settings: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    flag_settings: Option<&lingxi_core::settings::SettingsJson>,
    source_scope: (bool, bool, bool),
) -> ResolvedStatusLineConfigs {
    let global_config_path = migrations::global_config::global_config_path();
    let workspace_trusted = workspace_is_trusted(global_config_path.as_deref(), project_dir);
    read_status_line_configs_from(
        lingxi_home,
        project_dir,
        managed_settings,
        workspace_trusted,
        flag_settings,
        source_scope,
    )
}

/// True iff `skipDangerousModePermissionPrompt` is truthy in EITHER the user
/// (`~/.lingxi/settings.json`) OR local (`<cwd>/.lingxi/settings.local.json`)
/// settings — the `hasSkipDangerousModePermissionPrompt` user+local check
/// (claude-code `settings.ts:882-889`; the flag/policy tiers have no Rust
/// substrate). On any read failure the tier degrades to `false`.
pub(crate) fn read_skip_dangerous_prompt() -> bool {
    let (_, project_dir) = settings_dirs();
    read_skip_dangerous_prompt_at(&project_dir)
}

fn read_skip_dangerous_prompt_at(project_dir: &std::path::Path) -> bool {
    use migrations::settings_update::{read_settings_map, settings_path, WritableScope};
    let (lingxi_home, _) = settings_dirs();
    [WritableScope::User, WritableScope::Local].iter().any(|s| {
        let p = settings_path(*s, &lingxi_home, project_dir);
        read_settings_map(&p)
            .ok()
            .and_then(|m| {
                m.get("skipDangerousModePermissionPrompt")
                    .map(migrations::context::js_truthy)
            })
            .unwrap_or(false)
    })
}

/// Persist `skipDangerousModePermissionPrompt = true` to the USER
/// `settings.json` (`onConfirm` → save in claude-code). Best-effort: a write
/// failure warns and is otherwise ignored (TS `updateSettingsForSource` never
/// throws; the migration port follows the same warn-and-continue contract).
pub(crate) fn persist_skip_dangerous_prompt() {
    use migrations::settings_update::{settings_path, update_settings, WritableScope};
    let (lingxi_home, project_dir) = settings_dirs();
    let path = settings_path(WritableScope::User, &lingxi_home, &project_dir);
    if let Err(e) = update_settings(
        &path,
        vec![(
            "skipDangerousModePermissionPrompt".into(),
            Some(serde_json::json!(true)),
        )],
    ) {
        tracing::warn!(error = %e, "persist skipDangerousModePermissionPrompt failed (ignored)");
    }
}

/// Run the foreground-only trust and dangerous-bypass setup gates.
///
/// Background dispatch calls this before daemonising and records the approval
/// in its owner-only launch spec. The hidden PTY child must consume that bit
/// rather than mounting setup dialogs on an unattended pseudo-terminal.
pub(crate) async fn startup_preflight(argv: &Argv) -> bool {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    startup_preflight_at(argv, &cwd).await
}

pub(crate) async fn startup_preflight_at(argv: &Argv, cwd: &std::path::Path) -> bool {
    if trust_gate(cwd).await == TrustGateOutcome::Decline {
        return false;
    }
    external_includes_gate(argv, cwd).await;
    let (bypass_mode, _) = crate::permission_settings::resolve_permission_mode_at(argv, cwd);
    let is_bypass = bypass_mode == permission::PermissionMode::BypassPermissions;
    let skip_set = read_skip_dangerous_prompt_at(cwd);
    if !tui::startup_bypass::should_show_bypass_dialog(is_bypass, skip_set) {
        return true;
    }
    match tui::startup_bypass::mount_bypass_dialog().await {
        Ok(tui::startup_bypass::BypassDialogOutcome::Accept) => {
            persist_skip_dangerous_prompt();
            true
        }
        Ok(tui::startup_bypass::BypassDialogOutcome::Decline) => false,
        Err(e) => {
            eprintln!("lingxi-cli: bypass dialog failed: {e}");
            false
        }
    }
}

async fn external_includes_gate(argv: &Argv, cwd: &std::path::Path) {
    let Some(config_path) = migrations::global_config::global_config_path() else {
        return;
    };
    if !external_includes_gate_should_prompt(cwd, &config_path, is_full_tty()) {
        return;
    }
    let (include_user, include_project) =
        crate::init::setting_source_flags(argv.setting_sources.as_deref());
    let excludes = crate::init::load_lingxi_md_excludes_at(cwd, include_user, include_project);
    let excluder = memory::lingxi_md::LingxiMdExcluder::new(&excludes);
    let paths = orchestrator::prompt::memory_block::pending_external_include_paths_with_excluder(
        cwd,
        Some(&excluder),
    );
    if paths.is_empty() {
        return;
    }

    let approved =
        match tui::startup_external_includes::mount_external_includes_dialog(&paths).await {
            Ok(tui::startup_external_includes::ExternalIncludesDialogOutcome::Accept) => true,
            Ok(tui::startup_external_includes::ExternalIncludesDialogOutcome::Decline) => {
                tracing::info!(event = "tengu_claude_md_external_includes_dialog_declined");
                false
            }
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    "external LINGXI.md includes dialog failed; imports remain disabled"
                );
                return;
            }
        };
    if let Err(error) = migrations::global_config::save_lingxi_md_external_includes_decision(
        &config_path,
        cwd,
        approved,
    ) {
        tracing::warn!(
            error = %error,
            "failed to persist external LINGXI.md includes decision; imports remain disabled"
        );
    }
}

fn external_includes_gate_should_prompt(
    cwd: &std::path::Path,
    config_path: &std::path::Path,
    is_tty: bool,
) -> bool {
    is_tty
        && !migrations::global_config::check_has_lingxi_md_external_includes_approved(
            config_path,
            cwd,
        )
        && !migrations::global_config::check_has_lingxi_md_external_includes_warning_shown(
            config_path,
            cwd,
        )
}

/// Outcome of the startup trust gate ([`trust_gate`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrustGateOutcome {
    /// Already trusted (incl. parent-walk), no config path, or the user
    /// accepted the dialog ⇒ continue into the session (trusted).
    Proceed,
    /// The user declined (or pressed Esc) ⇒ exit 1.
    Decline,
}

/// Whether the un-trusted cwd should mount the trust dialog, and the resolved
/// `(cwd, config_path)` to mount + persist against. `None` ⇒ proceed with NO
/// dialog (already trusted via parent-walk, OR no global config path to
/// consult/persist — degrade exactly as today's hardcoded `Trusted`).
///
/// Pure decision (no terminal I/O): factored out of [`trust_gate`] so the
/// gate's branch logic is unit-testable without a TTY (the mount itself, like
/// `run_tui_session`, can't be driven headless). Mirrors
/// `TrustDialog.tsx:199-202` — `if (hasTrustDialogAccepted) { onDone() }` skips
/// the dialog.
fn trust_gate_should_prompt(cwd: &std::path::Path, config_path: Option<&std::path::Path>) -> bool {
    match config_path {
        // No config path to consult/persist ⇒ proceed without prompting
        // (no-home degrade, same as `init::resolve_desktop_config`).
        None => false,
        // Already trusted (cwd or any ancestor) ⇒ proceed without prompting.
        Some(p) => !migrations::global_config::check_has_trust_dialog_accepted(p, cwd),
    }
}

/// Startup project-trust GATE (design doc §3; parity
/// `components/TrustDialog/TrustDialog.tsx` + `showSetupScreens`).
///
/// Resolves the cwd + the global config path, and:
/// - already-trusted (parent-walk) / no config path ⇒ [`TrustGateOutcome::Proceed`]
///   with NO dialog (byte-identical to today's hardcoded `Trusted`);
/// - otherwise mounts the TTY trust dialog; Accept ⇒ persist
///   `hasTrustDialogAccepted` (best-effort) + `Proceed`; Decline/Esc ⇒
///   [`TrustGateOutcome::Decline`] (exit 1); a mount I/O error ⇒ `Decline`
///   (fail-closed — never silently proceed on a broken prompt).
async fn trust_gate(cwd: &std::path::Path) -> TrustGateOutcome {
    let config_path = migrations::global_config::global_config_path();
    if !trust_gate_should_prompt(cwd, config_path.as_deref()) {
        return TrustGateOutcome::Proceed;
    }
    // `trust_gate_should_prompt` only returns true with `Some(config_path)`.
    let config_path = config_path.expect("prompt implies a config path");
    match tui::startup_trust::mount_trust_dialog(cwd).await {
        Ok(tui::startup_trust::TrustDialogOutcome::Accept) => {
            // "Yes, I trust this folder" → record acceptance via the shared
            // accept branch (`TrustDialog.tsx:162,174-177`): SESSION-ONLY
            // in-memory when `cwd == $HOME`, else persisted to disk best-effort.
            migrations::global_config::record_trust_accept(&config_path, cwd);
            TrustGateOutcome::Proceed
        }
        Ok(tui::startup_trust::TrustDialogOutcome::Decline) => TrustGateOutcome::Decline,
        Err(e) => {
            eprintln!("lingxi-cli: trust dialog failed: {e}");
            TrustGateOutcome::Decline
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn status_writer_keeps_approvals_responsive_and_drains_in_order() {
        use std::time::Duration;

        let (entered, started) = tokio::sync::oneshot::channel();
        let mut entered = Some(entered);
        let (release, blocked) = std::sync::mpsc::channel();
        let (saved, records) = std::sync::mpsc::channel();
        let writer = StatusWriter::start(move |status, reason| {
            if let Some(entered) = entered.take() {
                entered.send(()).unwrap();
                blocked.recv_timeout(Duration::from_secs(3)).unwrap();
            }
            saved.send((status, reason)).unwrap();
        });
        let tx = writer.sender();
        tx.update_status("busy", None).await;
        started.await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            use permission::gate::{PermissionRequest, PermissionResponse, PromptDefault};
            let (source, requests) = tokio::sync::mpsc::channel(1);
            let mut forwarded = spawn_status_permission_forwarder(requests, tx.clone());
            let (resp_tx, response) = tokio::sync::oneshot::channel();
            source
                .send(tui_core::permission_bridge::PermissionExchange {
                    request: PermissionRequest::ToolUseConfirm {
                        tool_name: "Bash".into(),
                        tool_input: lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                            "{}",
                        )
                        .unwrap(),
                        default_decision: PromptDefault::DenyByDefault,
                        suppress_always_allow_rule: false,
                    },
                    resp_tx,
                    worker: None,
                    suppress_always_allow_rule: false,
                    permission_persistence: None,
                    auto_mode_prompt: None,
                    background_owned: false,
                })
                .await
                .unwrap();
            forwarded
                .recv()
                .await
                .unwrap()
                .resp_tx
                .send(PermissionResponse::Deny)
                .unwrap();
            assert!(matches!(response.await, Ok(PermissionResponse::Deny)));
            tx.update_status("idle", None).await;
            tokio::time::sleep(Duration::from_millis(1)).await;
        })
        .await
        .expect("a blocked registry write must not block the runtime");
        assert!(records.try_recv().is_err());
        release.send(()).unwrap();
        tx.flush().await;
        assert_eq!(records.try_recv().unwrap(), ("busy", None));
        writer.drain().await;
        tx.update_status("busy", None).await;
        assert_eq!(
            records.into_iter().collect::<Vec<_>>(),
            [
                ("waiting", Some("permission prompt")),
                ("busy", None),
                ("idle", None),
            ]
        );
    }

    #[tokio::test]
    async fn startup_recovery_waits_for_real_permission_and_cancels_on_exit() {
        use permission::gate::{PermissionDecision, PermissionGate, PermissionResponse};
        use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

        for choice in ["allow", "deny", "exit"] {
            let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
            let gate = tui::permission_gate::TuiPermissionGate::new(
                sender,
                Arc::new(tokio::sync::Mutex::new(Vec::new())),
            );
            let state = Arc::new(AtomicU8::new(0));
            let errors = Arc::new(std::sync::Mutex::new(None));
            let dispatched = Arc::new(AtomicBool::new(false));
            let observed = dispatched.clone();
            let (abort, monitor) = spawn_startup_recovery(
                async move {
                    let input = lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                        r#"{"command":"echo approved"}"#,
                    )
                    .unwrap();
                    if gate.check("Bash", &input).await == PermissionDecision::Allow {
                        observed.store(true, Ordering::Release);
                    }
                    Ok(())
                },
                state.clone(),
                errors.clone(),
            );
            let exchange = tokio::time::timeout(std::time::Duration::from_secs(1), receiver.recv())
                .await
                .expect("recovery must reach the TUI permission channel")
                .unwrap();
            assert_eq!(state.load(Ordering::Acquire), 0);
            assert!(!dispatched.load(Ordering::Acquire));
            if choice == "exit" {
                abort.abort();
                monitor.await.unwrap();
                assert!(exchange
                    .resp_tx
                    .send(PermissionResponse::AllowOnce)
                    .is_err());
                assert_eq!(state.load(Ordering::Acquire), 2);
                assert!(!dispatched.load(Ordering::Acquire));
                assert!(errors.lock().unwrap().is_some());
                continue;
            }
            exchange
                .resp_tx
                .send(if choice == "allow" {
                    PermissionResponse::AllowOnce
                } else {
                    PermissionResponse::Deny
                })
                .unwrap();
            monitor.await.unwrap();
            assert_eq!(state.load(Ordering::Acquire), 1);
            assert_eq!(dispatched.load(Ordering::Acquire), choice == "allow");
            assert!(errors.lock().unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn session_switch_fence_refuses_turn_and_queued_admission_then_fences_idle() {
        use tui::app::SessionSwitchFenceAction as Action;
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let state = Arc::new(HostPromptQueueState::default());
        let incoming = Arc::new(tokio::sync::RwLock::new(()));
        let (fence, held) =
            session_switch_fence(gate.clone(), incoming.clone(), queue.clone(), state.clone());
        let active = gate.lock().await;
        let check = fence.clone();
        assert!(!tokio::task::spawn_blocking(move || check(Action::Acquire))
            .await
            .unwrap());
        drop(active);

        let reservation = PendingSlashReservation::new(&state);
        let check = fence.clone();
        assert!(!tokio::task::spawn_blocking(move || check(Action::Acquire))
            .await
            .unwrap());
        drop(reservation);

        // The UI callback registers these before the spawned task can obtain
        // the mutation gate, generate a title, or finish a shell command.
        for operation in [
            "rename generation",
            "cd gate",
            "bash output",
            "slow summarize",
        ] {
            let reservation = PendingLocalOperation::try_new(&state).unwrap();
            let (release, wait) = tokio::sync::oneshot::channel::<()>();
            let (done, finished) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                let _reservation = reservation;
                let _ = wait.await;
                let _ = done.send(operation);
            });
            let check = fence.clone();
            assert!(!tokio::task::spawn_blocking(move || check(Action::Acquire))
                .await
                .unwrap());
            release.send(()).unwrap();
            assert_eq!(finished.await.unwrap(), operation);
            task.await.unwrap();
        }
        let publication = incoming.read().await;
        let check = fence.clone();
        let attempt = tokio::task::spawn_blocking(move || check(Action::Acquire));
        queue.enqueue(tui_prompt_command("queued".into())).await;
        drop(publication);
        assert!(!attempt.await.unwrap());
        queue.clear().await;

        let check = fence.clone();
        assert!(tokio::task::spawn_blocking(move || check(Action::Acquire))
            .await
            .unwrap());
        assert!(gate.try_lock().is_err());
        let commit = fence.clone();
        assert!(tokio::task::spawn_blocking(move || commit(Action::Commit))
            .await
            .unwrap());
        assert!(state.shutdown.is_cancelled());
        drop(held.lock().unwrap().take());
        assert!(gate.try_lock().is_ok());
    }

    #[tokio::test]
    async fn cli_composer_and_typed_queue_stamp_only_native_human_inputs() {
        let composer = with_cli_composer_native_source(async {
            orchestrator::native_user_message_source::current().unwrap()
        })
        .await;
        assert_eq!(
            composer
                .message_origin
                .as_ref()
                .and_then(|origin| origin.string_at("/kind")),
            Some("human")
        );
        assert!(composer.prompt_source.is_none());

        let queued =
            cli_native_source_for_queued_prompt(msgqueue::QueueSource::PromptInput, false, false);
        assert_eq!(
            queued
                .message_origin
                .as_ref()
                .and_then(|origin| origin.string_at("/kind")),
            Some("human")
        );
        for (source, is_meta, mod_as_user) in [
            (msgqueue::QueueSource::PromptInput, true, false),
            (msgqueue::QueueSource::PromptInput, false, true),
            (msgqueue::QueueSource::Cron, false, false),
            (msgqueue::QueueSource::AgentSendMessage, false, false),
        ] {
            let source = cli_native_source_for_queued_prompt(source, is_meta, mod_as_user);
            assert!(source.message_origin.is_none());
            assert!(source.prompt_source.is_none());
        }
    }

    #[tokio::test]
    async fn tui_catalog_uses_command_describe_for_builtins_and_registry_commands() {
        use command_api::{CommandSource, SlashCommand, SlashCommandKind};

        let mut registry = command_api::CommandRegistry::new();
        registry.register_command(SlashCommand {
            name: "deploy".into(),
            description: "ship it".into(),
            menu_description: Some("Original menu label".into()),
            source: CommandSource::Settings(lingxi_core::types::SettingsScope::Project),
            kind: SlashCommandKind::Markdown {
                file_path: "/tmp/deploy.md".into(),
                frontmatter: command_api::CommandFrontmatter::default(),
                prompt_template: "deploy".into(),
            },
            argument_names: vec!["target".into(), "mode".into()],
            ..SlashCommand::default()
        });
        registry.set_plugin_describe_provider(
            lingxi_core::types::PluginId::new(),
            "demo",
            "demo@market",
            "append",
        );
        registry.register_command(SlashCommand {
            name: "demo:review".into(),
            description: "Review a change".into(),
            source: CommandSource::Plugin,
            kind: SlashCommandKind::Markdown {
                file_path: "/tmp/demo-review.md".into(),
                frontmatter: command_api::CommandFrontmatter::default(),
                prompt_template: "review".into(),
            },
            ..SlashCommand::default()
        });
        registry.register_command(SlashCommand {
            name: "local-command".into(),
            description: "Local command with declared arguments".into(),
            argument_names: vec!["not-a-prompt-argument".into()],
            ..SlashCommand::default()
        });
        let registry = Arc::new(tokio::sync::RwLock::new(registry));
        let handle = orchestrator::test_support::MockOrchestratorHandle::new();
        handle.set_mod_describe_rewrite("deploy", "launch safely", Some("<target>"), true);

        let catalog = described_tui_commands(&registry, &handle).await;
        let deploy = catalog
            .iter()
            .find(|entry| entry.name.code_units == "/deploy".encode_utf16().collect::<Vec<_>>())
            .unwrap();
        assert_eq!(deploy.description.display(), "launch safely");
        assert!(deploy.menu_description.is_none());
        assert!(!deploy.builtin);
        assert_eq!(
            deploy
                .argument_hint
                .as_ref()
                .map(|hint| hint.display())
                .as_deref(),
            Some("<target>")
        );
        assert_eq!(
            deploy
                .argument_names
                .iter()
                .map(client::protocol::text::ClientTextDto::display)
                .collect::<Vec<_>>(),
            vec!["target".to_string(), "mode".to_string()]
        );
        assert!(deploy.hidden);
        assert!(!deploy.replaces_builtin);
        assert!(catalog.iter().any(|entry| {
            entry.name.code_units == "/help".encode_utf16().collect::<Vec<_>>()
                && entry.replaces_builtin
        }));
        assert!(catalog
            .iter()
            .find(|entry| entry.name.code_units
                == "/local-command".encode_utf16().collect::<Vec<_>>())
            .unwrap()
            .argument_names
            .is_empty());
        let inputs = handle.mod_describe_inputs();
        let projection =
            |json: &str| lingxi_core::types::utf16_json::Utf16JsonProjection::parse(json).unwrap();
        assert!(inputs.iter().any(|input| {
            input.string_at("/command") == Some("help")
                && input.subprojection("/provider").is_ok_and(|provider| {
                    provider.semantically_eq(&projection(r#"{"plugin":"engine","tier":"core"}"#))
                })
        }));
        for name in ["fast", "effort"] {
            assert!(inputs.iter().any(|input| {
                input.string_at("/command") == Some(name)
                    && input
                        .at_pointer("/immediate")
                        .and_then(|value| value.as_bool())
                        == Some(true)
            }));
        }
        for name in ["add-dir", "config", "help"] {
            assert!(inputs.iter().any(|input| {
                input.string_at("/command") == Some(name)
                    && input
                        .at_pointer("/immediate")
                        .and_then(|value| value.as_bool())
                        == Some(false)
            }));
        }
        assert!(inputs.iter().any(|input| {
            input.semantically_eq(&projection(
                r#"{"command":"deploy","description":"ship it","isHidden":false,"immediate":false,"provider":{"plugin":"project","tier":"user"}}"#,
            ))
        }));
        assert!(inputs.iter().any(|input| {
            input.string_at("/command") == Some("demo:review")
                && input.subprojection("/provider").is_ok_and(|provider| {
                    provider
                        .semantically_eq(&projection(r#"{"plugin":"demo@market","tier":"append"}"#))
                })
        }));
    }

    #[tokio::test]
    async fn tui_catalog_keeps_source_command_text_and_dispatches_lone_units() {
        use command_api::{CommandSource, SlashCommand, SlashCommandKind};
        use lingxi_core::types::utf16_json::Utf16JsonProjection;

        let mut registry = command_api::CommandRegistry::new();
        registry.register_command(SlashCommand {
            name: Utf16JsonProjection::parse(r#""plug\ud800""#).unwrap(),
            description: Utf16JsonProjection::parse(r#""description\udfff""#).unwrap(),
            aliases: vec![Utf16JsonProjection::parse(r#""alias\ud800""#).unwrap()],
            argument_hint: Some(Utf16JsonProjection::parse(r#""hint\udfff""#).unwrap()),
            argument_names: vec![Utf16JsonProjection::parse(r#""target\ud800""#).unwrap()],
            source: CommandSource::Bundled,
            kind: SlashCommandKind::Markdown {
                file_path: "/tmp/source-command.md".into(),
                frontmatter: command_api::CommandFrontmatter::default(),
                prompt_template: "source".into(),
            },
            ..SlashCommand::default()
        });
        let registry = Arc::new(tokio::sync::RwLock::new(registry));
        let handle = orchestrator::test_support::MockOrchestratorHandle::new();

        let catalog = described_tui_commands(&registry, &handle).await;
        let command = catalog
            .iter()
            .find(|entry| {
                entry.name.code_units
                    == vec![
                        b'/' as u16,
                        b'p' as u16,
                        b'l' as u16,
                        b'u' as u16,
                        b'g' as u16,
                        0xd800,
                    ]
            })
            .expect("source name survives the catalog transport");
        assert_eq!(
            command.description.code_units,
            vec![
                b'd' as u16,
                b'e' as u16,
                b's' as u16,
                b'c' as u16,
                b'r' as u16,
                b'i' as u16,
                b'p' as u16,
                b't' as u16,
                b'i' as u16,
                b'o' as u16,
                b'n' as u16,
                0xdfff,
            ]
        );
        assert_eq!(command.aliases[0].code_units.last(), Some(&0xd800));
        assert_eq!(
            command.argument_hint.as_ref().unwrap().code_units.last(),
            Some(&0xdfff)
        );
        assert_eq!(command.argument_names[0].code_units.last(), Some(&0xd800));
        assert!(!command.hidden);
        let source_command_units = vec![b'p' as u16, b'l' as u16, b'u' as u16, b'g' as u16, 0xd800];
        let request = handle
            .mod_describe_inputs()
            .into_iter()
            .find(|input| input.string_units("/command").as_deref() == Some(&source_command_units))
            .expect("exact malformed source name reaches the Mod hook boundary");
        assert_eq!(
            request.string_units("/description").unwrap().last(),
            Some(&0xdfff)
        );
        assert_eq!(
            request.string_units("/argumentHint").unwrap().last(),
            Some(&0xdfff)
        );
    }

    struct DelayedBashRunner {
        started: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: tokio::sync::Mutex<tokio::sync::oneshot::Receiver<()>>,
    }

    #[async_trait::async_trait]
    impl tool_api::bash_runner::BashRunner for DelayedBashRunner {
        async fn run(&self, command: &str) -> tool_api::bash_runner::BashRunOutput {
            if let Some(started) = self.started.lock().unwrap().take() {
                let _ = started.send(());
            }
            let _ = (&mut *self.release.lock().await).await;
            tool_api::bash_runner::BashRunOutput {
                stdout: command.to_string(),
                ..Default::default()
            }
        }
    }

    #[tokio::test]
    async fn active_local_bash_blocks_session_switch_until_output_is_published() {
        use tui::app::SessionSwitchFenceAction as Action;
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let state = Arc::new(HostPromptQueueState::default());
        let (fence, _held) = session_switch_fence(
            gate,
            Arc::new(tokio::sync::RwLock::new(())),
            queue,
            state.clone(),
        );
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = tokio::sync::oneshot::channel();
        let runner = DelayedBashRunner {
            started: std::sync::Mutex::new(Some(started)),
            release: tokio::sync::Mutex::new(release_rx),
        };
        let effects = Arc::new(TuiSessionEffects::default());
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let reservation = PendingLocalOperation::try_new(&state).unwrap();
        let task = tokio::spawn(async move {
            let _reservation = reservation;
            run_tui_bash(&runner, "kept output", &effects, effects.capture(), &tx).await
        });
        started_rx.await.unwrap();
        let check = fence.clone();
        assert!(!tokio::task::spawn_blocking(move || check(Action::Acquire))
            .await
            .unwrap());
        release.send(()).unwrap();
        assert!(task.await.unwrap());
        assert!(
            matches!(rx.recv().await, Some(tui::TurnEvent::BashOutput { stdout, .. }) if stdout == "kept output")
        );
        let check = fence.clone();
        assert!(tokio::task::spawn_blocking(move || check(Action::Acquire))
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn old_session_mutation_cannot_acquire_after_clear() {
        let effects = Arc::new(TuiSessionEffects::default());
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let reset_guard = gate.lock().await;
        let generation = effects.capture();
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let old_mutation = tokio::spawn({
            let gate = gate.clone();
            let effects = effects.clone();
            async move {
                started.send(()).unwrap();
                acquire_session_mutation(&gate, &effects, generation)
                    .await
                    .is_some()
            }
        });
        started_rx.await.unwrap();
        effects.invalidate();
        drop(reset_guard);
        assert!(
            !old_mutation.await.unwrap(),
            "old rename/cwd authority cannot mutate the new session"
        );
        assert!(acquire_session_mutation(&gate, &effects, effects.capture())
            .await
            .is_some());
    }

    #[tokio::test]
    async fn old_bash_completion_cannot_cross_clear_ack() {
        let effects = Arc::new(TuiSessionEffects::default());
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let (started, started_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = tokio::sync::oneshot::channel();
        let runner = Arc::new(DelayedBashRunner {
            started: std::sync::Mutex::new(Some(started)),
            release: tokio::sync::Mutex::new(release_rx),
        });
        let generation = effects.capture();
        let task = tokio::spawn({
            let effects = effects.clone();
            let tx = tx.clone();
            async move { run_tui_bash(runner.as_ref(), "old output", &effects, generation, &tx).await }
        });
        started_rx.await.unwrap();
        effects.invalidate();
        let home = tempfile::tempdir().unwrap();
        tx.send(tui::TurnEvent::SessionCleared {
            session_id: uuid::Uuid::new_v4().to_string(),
            home: home.path().to_owned(),
            cwd: home.path().to_owned(),
        })
        .unwrap();
        release.send(()).unwrap();
        assert!(!task.await.unwrap(), "old Bash output was fenced");
        assert!(matches!(
            rx.recv().await,
            Some(tui::TurnEvent::SessionCleared { .. })
        ));
        assert!(
            rx.try_recv().is_err(),
            "old completion cannot enter the new transcript"
        );
        // A newly admitted bang command still publishes normally.
        let (release, release_rx) = tokio::sync::oneshot::channel();
        release.send(()).unwrap();
        let runner = DelayedBashRunner {
            started: std::sync::Mutex::new(None),
            release: tokio::sync::Mutex::new(release_rx),
        };
        assert!(run_tui_bash(&runner, "new output", &effects, effects.capture(), &tx).await);
        assert!(
            matches!(rx.recv().await, Some(tui::TurnEvent::BashOutput { stdout, .. }) if stdout == "new output")
        );
        assert!(!effects.publish(
            generation,
            &tx,
            [
                tui::TurnEvent::CompactEnded,
                tui::TurnEvent::SystemNotice {
                    body: "old summary".into(),
                    is_error: false
                }
            ]
        ));
        assert!(rx.try_recv().is_err());
    }

    /// The `/rewind` summarize closure must call `summarize_at` and thread the
    /// DIRECTION and the user's context through it.
    ///
    /// `run_app` takes the closure positionally, so a MISSING one is a compile
    /// error — but a wrong one is not: calling `force_compact_with_instructions`
    /// instead, or dropping `direction`, compiles and produces a real summary of
    /// the wrong half. There is no way to observe this without standing up the
    /// whole TUI, so the gate reads this file's own source. The needles are
    /// assembled at runtime so they cannot match the comment explaining them.
    #[test]
    fn the_summarize_closure_calls_summarize_at_with_the_direction() {
        const SRC: &str = include_str!("mode.rs");
        let production = SRC
            .split_once("\n#[cfg(test)]\nmod tests")
            .map_or(SRC, |(prod, _)| prod);

        let call = ".summarize_a".to_string()
            + "t(&message.to_string(), context.as_ref(), direction, cancel)";
        assert_eq!(
            production.matches(&call).count(),
            1,
            "the summarize closure must dispatch `{call}` — direction and \
             context both have to reach the orchestrator"
        );
        let passed = "on_summariz".to_string() + "e,";
        assert!(
            production.contains(&passed),
            "…and the closure must be handed to `run_app`, or the picker's \
             Summarize outcome reaches nothing"
        );
        // ⛔ It must NOT route through the unwinding restore path.
        let unwind = "AppExit::Rewin".to_string() + "d";
        let summarize_block = production
            .split_once("let on_summarize = move |message")
            .and_then(|(_, rest)| rest.split_once("let on_rename"))
            .map(|(block, _)| block)
            .expect("the summarize closure");
        assert!(
            !summarize_block.contains(&unwind),
            "a summarize must never unwind the app loop: the summarizer needs \
             the conversation the unwind discards"
        );
    }

    #[tokio::test]
    async fn loop_queue_is_meta_later_and_shutdown_cancels_its_turn_token() {
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let state = Arc::new(HostPromptQueueState::default());
        queue
            .enqueue(msgqueue::QueuedCommand {
                scheduled_task_id: None,
                scheduled_fire_id: None,
                uuid: "loop-wakeup-test".into(),
                content: msgqueue::QueuedCommandContent::UserInput {
                    text: "<<loop-file-dynamic>>".into(),
                },
                priority: msgqueue::QueuePriority::Later,
                queued_at: std::time::SystemTime::now(),
                source: msgqueue::QueueSource::Cron,
                agent_id: None,
                skip_slash_commands: true,
                is_meta: true,
            })
            .await;
        use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
        assert!(TuiMsgQueueInput {
            queue: queue.clone(),
            state: state.clone()
        }
        .take_mid_turn_input()
        .await
        .is_none());
        let (command, cancel) = dequeue_after_slash_dispatch(&queue, &state).await.unwrap();
        assert_eq!(command.text(), Some("<<loop-file-dynamic>>"));
        assert!(command.is_meta && command.skip_slash_commands);
        state.shutdown.cancel();
        assert!(cancel.is_cancelled());
        assert!(dequeue_after_slash_dispatch(&queue, &state).await.is_none());
    }

    #[derive(Default)]
    struct RecordingHostTurns(
        std::sync::Mutex<Vec<String>>,
        Option<(Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>)>,
    );

    #[async_trait::async_trait]
    impl OrchestratorHandle for RecordingHostTurns {
        async fn current_session_id(&self) -> lingxi_core::types::SessionId {
            unreachable!("unused recording handle method")
        }
        async fn clear_session(&self) -> Result<(), lingxi_core::host::HandleError> {
            unreachable!("unused recording handle method")
        }
        async fn force_compact(
            &self,
        ) -> Result<lingxi_core::host::CompactionSummary, lingxi_core::host::HandleError> {
            unreachable!("unused recording handle method")
        }
        async fn snapshot_cost(&self) -> lingxi_core::host::CostSnapshot {
            unreachable!("unused recording handle method")
        }
        async fn switch_model(
            &self,
            model: &str,
            _profile: Option<&str>,
        ) -> Result<(), lingxi_core::host::HandleError> {
            if model == "blocked-model" {
                return Err(lingxi_core::host::HandleError::ActionFailed(
                    "blocked by hook".into(),
                ));
            }
            self.0.lock().unwrap().push(model.to_string());
            Ok(())
        }
        async fn validate_model_selection(
            &self,
            request: &lingxi_core::host::ModelSelectionRequest,
        ) -> Result<(), lingxi_core::host::HandleError> {
            let model = match request {
                lingxi_core::host::ModelSelectionRequest::Reset { .. } => "default",
                lingxi_core::host::ModelSelectionRequest::Select {
                    source, route_hint, ..
                } => route_hint
                    .as_ref()
                    .map(|route| route.model.as_str())
                    .or_else(|| source.string_at(""))
                    .unwrap_or_default(),
            };
            if model == "blocked-model" {
                return Err(lingxi_core::host::HandleError::ActionFailed(
                    "blocked by hook".into(),
                ));
            }
            Ok(())
        }
        async fn select_model(
            &self,
            request: lingxi_core::host::ModelSelectionRequest,
        ) -> Result<(), lingxi_core::host::HandleError> {
            match request {
                lingxi_core::host::ModelSelectionRequest::Reset { .. } => {
                    self.switch_model("default", None).await
                }
                lingxi_core::host::ModelSelectionRequest::Select {
                    source, route_hint, ..
                } => {
                    let model = route_hint
                        .as_ref()
                        .map(|route| route.model.as_str())
                        .or_else(|| source.string_at(""))
                        .unwrap_or_default();
                    self.switch_model(
                        model,
                        route_hint
                            .as_ref()
                            .and_then(|route| route.profile.as_deref()),
                    )
                    .await
                }
            }
        }
        async fn request_exit(&self) {
            unreachable!("unused recording handle method")
        }
        async fn current_should_exit(&self) -> bool {
            unreachable!("unused recording handle method")
        }
        async fn open_memory_editor(
            &self,
        ) -> Result<lingxi_core::host::MemoryEditorOutcome, lingxi_core::host::HandleError>
        {
            unreachable!("unused recording handle method")
        }
        async fn list_mcp_servers(&self) -> Vec<lingxi_core::host::McpServerInfo> {
            unreachable!("unused recording handle method")
        }
        async fn list_skills(&self) -> Vec<lingxi_core::host::SkillInfo> {
            unreachable!("unused recording handle method")
        }
        async fn list_hooks(&self) -> Vec<lingxi_core::host::HookInfo> {
            unreachable!("unused recording handle method")
        }
        async fn list_agents(&self) -> Vec<lingxi_core::host::AgentInfo> {
            unreachable!("unused recording handle method")
        }
        async fn run_doctor_checks(&self) -> lingxi_core::host::DoctorReport {
            unreachable!("unused recording handle method")
        }
        async fn get_status_snapshot(&self) -> lingxi_core::host::StatusSnapshot {
            unreachable!("unused recording handle method")
        }
        async fn edit_config_file(
            &self,
        ) -> Result<lingxi_core::host::MemoryEditorOutcome, lingxi_core::host::HandleError>
        {
            unreachable!("unused recording handle method")
        }
        async fn edit_permissions_file(
            &self,
        ) -> Result<lingxi_core::host::MemoryEditorOutcome, lingxi_core::host::HandleError>
        {
            unreachable!("unused recording handle method")
        }
        async fn list_available_models(&self) -> Vec<String> {
            unreachable!("unused recording handle method")
        }
        async fn run_turn_streaming_with_cancel(
            &self,
            prompt: &harness_runtime::headless::Utf16JsonProjection,
            _cancel: CancellationToken,
        ) -> Result<lingxi_core::host::TurnOutcome, lingxi_core::host::HandleError> {
            self.0
                .lock()
                .unwrap()
                .push(prompt.string_at("").unwrap().to_owned());
            if let Some((started, release)) = &self.1 {
                started.notify_one();
                release.notified().await;
            }
            Ok(lingxi_core::host::TurnOutcome::EndTurn)
        }
    }

    struct PromptModDispatcher;

    #[async_trait::async_trait]
    impl lingxi_core::host::SlashCommandDispatcher for PromptModDispatcher {
        async fn dispatch(
            &self,
            _raw: lingxi_core::types::utf16_json::Utf16JsonProjection,
            _cancellation: CancellationToken,
        ) -> lingxi_core::host::SlashDispatchResult {
            lingxi_core::host::SlashDispatchResult::RunAsTurn {
                prompt: "expanded plugin prompt".into(),
            }
        }
    }

    struct ModContextExecutor;

    #[async_trait::async_trait]
    impl command_api::ModCommandExecutor for ModContextExecutor {
        async fn run(
            &self,
            _plugin: &str,
            _command: &harness_runtime::headless::Utf16JsonProjection,
            args: &harness_runtime::headless::Utf16JsonProjection,
            context: command_api::ModCommandRunContext,
        ) -> Result<
            harness_runtime::headless::Utf16JsonProjection,
            harness_runtime::headless::Utf16JsonProjection,
        > {
            let args = args.string_at("").unwrap();
            let raw = format!(
                "{}:{}:{}:{}:{args}",
                context.origin["kind"].as_str().unwrap(),
                context.origin["name"].as_str().unwrap_or("-"),
                context.is_fullscreen,
                context.columns
            );
            command_api::record_mod_command_settlement(
                harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                    &serde_json::json!({"text":raw}),
                )
                .unwrap(),
            );
            Ok(format!("display: {raw}").into())
        }
    }

    #[tokio::test]
    async fn mod_command_run_queues_later_and_settles_after_slash_dispatch() {
        use command_api::ModCommandQueue as _;
        use hooks::mods::ModCommandCatalog as _;

        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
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
        let _ = state
            .mod_dispatcher
            .set(Arc::new(command_api::RegistrySlashDispatcher::new(
                registry,
            )));
        let runner = TuiModCommandQueue {
            queue: queue.clone(),
            state: state.clone(),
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
        assert_eq!(queued.source, msgqueue::QueueSource::Plugin);
        assert_eq!(queued.priority, msgqueue::QueuePriority::Later);
        assert_eq!(queued.text(), Some("/hello Ada"));
        // A session.start hook can await its queued command while its parent
        // slash still has a reservation. The consumer must make progress.
        let _reservation = PendingSlashReservation::new(&state);
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            drain_teammate_prompts(&queue, &RecordingHostTurns::default(), None, &tx, &state),
        )
        .await
        .unwrap();
        let columns = crossterm::terminal::size()
            .map(|(columns, _)| columns.max(1))
            .unwrap_or(80);
        assert!(matches!(
            rx.try_recv(),
            Ok(tui::TurnEvent::SystemNotice { body, is_error: false })
                if body == format!("display: plugin:demo:true:{columns}:Ada").into()
        ));
        assert_eq!(
            call.await.unwrap().unwrap(),
            harness_runtime::headless::Utf16JsonProjection::from_serde_value(&serde_json::json!({
                "text":format!("plugin:demo:true:{columns}:Ada")
            }))
            .unwrap()
        );
    }

    #[tokio::test]
    async fn tui_mod_prompt_submit_enters_real_turn_and_settles_at_admission() {
        use command_api::ModCommandQueue as _;

        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let runner = TuiModCommandQueue {
            queue: queue.clone(),
            state: state.clone(),
        };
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
        assert_eq!(queued.priority, msgqueue::QueuePriority::Later);
        assert_eq!(queued.source, msgqueue::QueueSource::Plugin);
        assert!(!queued.is_meta);
        let (tx, _rx) = tui_core::orchestrator_bridge::turn_channel();
        let turns = RecordingHostTurns::default();
        drain_teammate_prompts(&queue, &turns, None, &tx, &state).await;
        assert_eq!(
            call.await.unwrap().unwrap(),
            harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                &serde_json::json!({"text":"follow up"})
            )
            .unwrap()
        );
        assert_eq!(turns.0.lock().unwrap().as_slice(), &["follow up"]);
    }

    #[tokio::test]
    async fn tui_plugin_prompt_command_settles_before_model_turn_finishes() {
        use command_api::ModCommandQueue as _;

        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let _ = state.mod_dispatcher.set(Arc::new(PromptModDispatcher));
        let runner = TuiModCommandQueue {
            queue: queue.clone(),
            state: state.clone(),
        };
        let call =
            tokio::spawn(async move { runner.enqueue("demo", "hello".into(), "Ada".into()).await });
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while queue.peek(|_| true).await.is_none() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let started = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let orchestrator = Arc::new(RecordingHostTurns(
            std::sync::Mutex::new(Vec::new()),
            Some((started.clone(), release.clone())),
        ));
        let (tx, _rx) = tui_core::orchestrator_bridge::turn_channel();
        let drain = tokio::spawn({
            let orchestrator = orchestrator.clone();
            let queue = queue.clone();
            let state = state.clone();
            async move { drain_teammate_prompts(&queue, orchestrator.as_ref(), None, &tx, &state).await }
        });
        tokio::time::timeout(std::time::Duration::from_secs(2), started.notified())
            .await
            .unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(2), call)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            harness_runtime::headless::Utf16JsonProjection::from_serde_value(
                &serde_json::json!({})
            )
            .unwrap()
        );
        assert!(!drain.is_finished());
        release.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(2), drain)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            *orchestrator.0.lock().unwrap(),
            vec!["expanded plugin prompt"]
        );
    }

    #[tokio::test]
    async fn model_picker_only_persists_successful_selections() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("settings.json");
        let handle = RecordingHostTurns::default();
        crate::model_selection::apply(&handle, "first", Some("provider"), Some(&path))
            .await
            .unwrap();
        assert!(
            crate::model_selection::apply(&handle, "blocked-model", None, Some(&path))
                .await
                .is_err()
        );
        let saved = migrations::global_config::read_map(&path).unwrap();
        assert_eq!(saved["model"], "provider/first");
        crate::model_selection::apply(&handle, "latest", None, Some(&path))
            .await
            .unwrap();
        let saved = migrations::global_config::read_map(&path).unwrap();
        assert_eq!(saved["model"], "latest");
        assert_eq!(*handle.0.lock().unwrap(), vec!["first", "latest"]);
    }

    fn pause_next_queue_consumer(
        state: &HostPromptQueueState,
    ) -> (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>) {
        let reached = Arc::new(tokio::sync::Notify::new());
        let resume = Arc::new(tokio::sync::Notify::new());
        *state.consumption_checkpoint.lock().unwrap() = Some(ConsumptionCheckpoint {
            reached: reached.clone(),
            resume: resume.clone(),
        });
        (reached, resume)
    }

    #[tokio::test]
    async fn mid_turn_snapshot_keeps_cancelled_owner_when_cleanup_retires_queued_entry() {
        use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let owner = CancellationToken::new();
        let mut command = tui_prompt_command("must not run".into());
        command.is_meta = true;
        let id = command.uuid.clone();
        let publication = PendingPromptEnqueue::new(&state, &id, owner.clone());
        queue.enqueue(command).await;
        drop(publication);
        let (reached, resume) = pause_next_queue_consumer(&state);
        let input = TuiMsgQueueInput {
            queue: queue.clone(),
            state: state.clone(),
        };
        let consumer = tokio::spawn(async move { input.take_mid_turn_input().await });
        reached.notified().await; // actual consumer owns a pre-cancellation snapshot
        owner.cancel();
        discard_cancelled_queued_prompts(&queue, &state).await;
        assert!(!state.order.lock().unwrap().queued.contains_key(&id));
        resume.notify_one();
        assert!(consumer.await.unwrap().is_none());
        assert!(state
            .owners
            .lock()
            .unwrap()
            .get(&id)
            .unwrap()
            .is_cancelled());
        let mut teammate = tui_prompt_command("unowned teammate".into());
        teammate.source = msgqueue::QueueSource::AgentSendMessage;
        queue.enqueue(teammate).await;
        let input = TuiMsgQueueInput { queue, state };
        assert_eq!(
            input
                .take_mid_turn_input()
                .await
                .as_ref()
                .and_then(|text| text.string_at("")),
            Some("unowned teammate")
        );
    }

    #[tokio::test]
    async fn dequeued_prompt_keeps_cancelled_owner_when_older_cleanup_finishes() {
        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let owner = CancellationToken::new();
        let command = tui_prompt_command("must not run".into());
        let publication = PendingPromptEnqueue::new(&state, &command.uuid, owner.clone());
        queue.enqueue(command).await;
        drop(publication);
        owner.cancel();
        // Capture the same cancellation snapshot used by production cleanup,
        // then let the actual consumer dequeue before cleanup retires metadata.
        let cancelled = queue
            .get_by_max_priority(msgqueue::QueuePriority::Later, |command| {
                state
                    .owners
                    .lock()
                    .unwrap()
                    .get(&command.uuid)
                    .is_some_and(|owner| owner.is_cancelled())
            })
            .await
            .into_iter()
            .map(|command| command.uuid)
            .collect();
        let (reached, resume) = pause_next_queue_consumer(&state);
        let consumer_queue = queue.clone();
        let consumer_state = state.clone();
        let consumer = tokio::spawn(async move {
            dequeue_after_slash_dispatch(&consumer_queue, &consumer_state).await
        });
        reached.notified().await;
        retire_cancelled_prompt_ids(&queue, &state, cancelled).await;
        resume.notify_one();
        assert!(consumer.await.unwrap().is_none());
        let mut teammate = tui_prompt_command("unowned teammate".into());
        teammate.source = msgqueue::QueueSource::AgentSendMessage;
        queue.enqueue(teammate).await;
        let (command, cancel) = dequeue_after_slash_dispatch(&queue, &state).await.unwrap();
        assert_eq!(command.text(), Some("unowned teammate"));
        assert!(!cancel.is_cancelled());
    }

    #[tokio::test]
    async fn mid_turn_input_retires_order_metadata_before_later_normal_drain() {
        use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let input = TuiMsgQueueInput {
            queue: queue.clone(),
            state: state.clone(),
        };
        let owner = CancellationToken::new();
        for text in ["A", "A2"] {
            let mut command = tui_prompt_command(text.into());
            command.is_meta = true;
            let publication = PendingPromptEnqueue::new(&state, &command.uuid, owner.clone());
            queue.enqueue(command).await;
            drop(publication);
        }
        assert_eq!(
            input
                .take_mid_turn_input()
                .await
                .as_ref()
                .and_then(|text| text.string_at("")),
            Some("A\nA2")
        );
        assert!(state.order.lock().unwrap().queued.is_empty());
        assert_eq!(
            state.owners.lock().unwrap().len(),
            2,
            "ownership outlives queue snapshots"
        );
        let command = tui_prompt_command("B".into());
        let publication = PendingPromptEnqueue::new(&state, &command.uuid, owner);
        queue.enqueue(command).await;
        drop(publication);
        let orch = RecordingHostTurns::default();
        let (tx, _rx) = tui_core::orchestrator_bridge::turn_channel();
        drain_teammate_prompts(&queue, &orch, None, &tx, &state).await;
        assert_eq!(*orch.0.lock().unwrap(), ["B"]);
    }

    #[tokio::test]
    async fn mid_turn_input_does_not_bypass_pending_slash_or_unpublished_prompt() {
        use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let input = TuiMsgQueueInput {
            queue: queue.clone(),
            state: state.clone(),
        };
        let owner = CancellationToken::new();
        let slash = PendingSlashReservation::new(&state);
        let mut first = tui_prompt_command("A".into());
        first.is_meta = true;
        let first_publication = PendingPromptEnqueue::new(&state, &first.uuid, owner.clone());
        let mut second = tui_prompt_command("B".into());
        second.is_meta = true;
        let second_publication = PendingPromptEnqueue::new(&state, &second.uuid, owner.clone());
        queue.enqueue(second).await;
        drop(second_publication);
        assert!(input.take_mid_turn_input().await.is_none());
        drop(slash);
        assert!(
            input.take_mid_turn_input().await.is_none(),
            "never await the earlier enqueue from inside a running turn"
        );
        queue.enqueue(first).await;
        drop(first_publication);
        assert_eq!(
            input
                .take_mid_turn_input()
                .await
                .as_ref()
                .and_then(|text| text.string_at("")),
            Some("A\nB")
        );
    }

    #[tokio::test]
    async fn mid_turn_input_skips_cancelled_owner_without_blocking_new_input() {
        use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let input = TuiMsgQueueInput {
            queue: queue.clone(),
            state: state.clone(),
        };
        let old = CancellationToken::new();
        for (text, owner) in [("old", old.clone()), ("new", CancellationToken::new())] {
            let mut command = tui_prompt_command(text.into());
            command.is_meta = true;
            let publication = PendingPromptEnqueue::new(&state, &command.uuid, owner);
            queue.enqueue(command).await;
            drop(publication);
        }
        old.cancel();
        assert_eq!(
            input
                .take_mid_turn_input()
                .await
                .as_ref()
                .and_then(|text| text.string_at("")),
            Some("new")
        );
        assert!(state.order.lock().unwrap().queued.is_empty());
    }

    #[tokio::test]
    async fn queued_composer_waits_for_outer_admission_and_recovers_on_cancellation() {
        use orchestrator::prompt::mid_turn_input::MidTurnInputSource;
        let state = Arc::new(HostPromptQueueState::default());
        let queue = Arc::new(msgqueue::MessageQueueManager::new());
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        state.recovery_tx.set(tx).unwrap();
        let owner = CancellationToken::new();
        let command = tui_prompt_command("draft".into());
        let id = command.uuid.clone();
        state
            .transcript_row_tokens
            .lock()
            .unwrap()
            .insert(id.clone(), "row".into());
        let publication = PendingPromptEnqueue::new(&state, &id, owner.clone());
        queue.enqueue(command).await;
        drop(publication);
        let input = TuiMsgQueueInput {
            queue: queue.clone(),
            state: state.clone(),
        };
        assert!(input.take_mid_turn_batch().await.unwrap().is_none());
        assert!(queue.peek(|command| command.uuid == id).await.is_some());
        assert!(rx.try_recv().is_err());
        owner.cancel();
        discard_cancelled_queued_prompts(&queue, &state).await;
        assert!(
            matches!(rx.recv().await, Some(tui::TurnEvent::PromptAdmissionResolved {
            row_token, admitted: false
        }) if row_token == "row")
        );
        assert!(queue.peek(|command| command.uuid == id).await.is_none());
    }

    #[tokio::test]
    async fn mixed_slash_normal_slash_runs_in_submission_order_with_late_enqueue() {
        use std::future::Future;
        use std::task::Poll;
        let state = Arc::new(HostPromptQueueState::default());
        let queue = msgqueue::MessageQueueManager::new();
        let gate = tokio::sync::Mutex::new(());
        let orch = RecordingHostTurns::default();
        let (tx, _rx) = tui_core::orchestrator_bridge::turn_channel();
        let cancel = CancellationToken::new();
        let first = PendingSlashReservation::new(&state);
        let command = tui_prompt_command("A".into());
        let publication = PendingPromptEnqueue::new(&state, &command.uuid, cancel.clone());
        let second = PendingSlashReservation::new(&state);
        let first_guard =
            acquire_ordered_host_turn(&gate, &queue, &orch, None, &tx, &state, first, &cancel)
                .await
                .unwrap();
        orch.run_turn_streaming_with_cancel(&"slash1".into(), cancel.clone())
            .await
            .unwrap();
        drop(first_guard);
        let second_start =
            acquire_ordered_host_turn(&gate, &queue, &orch, None, &tx, &state, second, &cancel);
        tokio::pin!(second_start);
        std::future::poll_fn(|cx| {
            assert!(second_start.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        assert_eq!(*orch.0.lock().unwrap(), ["slash1"]);
        queue.enqueue(command).await;
        drop(publication);
        let _second_guard = second_start.await.unwrap();
        orch.run_turn_streaming_with_cancel(&"slash2".into(), cancel.clone())
            .await
            .unwrap();
        assert_eq!(*orch.0.lock().unwrap(), ["slash1", "A", "slash2"]);
    }

    #[tokio::test]
    async fn direct_submit_waits_for_prior_normal_enqueue_after_local_dispatch() {
        use std::future::Future;
        use std::task::Poll;
        let state = Arc::new(HostPromptQueueState::default());
        let queue = msgqueue::MessageQueueManager::new();
        let gate = tokio::sync::Mutex::new(());
        let orch = RecordingHostTurns::default();
        let (tx, _rx) = tui_core::orchestrator_bridge::turn_channel();
        let cancel = CancellationToken::new();
        let local = PendingSlashReservation::new(&state);
        let command = tui_prompt_command("A".into());
        let publication = PendingPromptEnqueue::new(&state, &command.uuid, cancel.clone());
        drop(local);
        let direct = PendingSlashReservation::new(&state);
        let start =
            acquire_ordered_host_turn(&gate, &queue, &orch, None, &tx, &state, direct, &cancel);
        tokio::pin!(start);
        std::future::poll_fn(|cx| {
            assert!(start.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        queue.enqueue(command).await;
        drop(publication);
        let _guard = start.await.unwrap();
        orch.run_turn_streaming_with_cancel(&"B".into(), cancel.clone())
            .await
            .unwrap();
        assert_eq!(*orch.0.lock().unwrap(), ["A", "B"]);
    }

    #[tokio::test]
    async fn pending_slash_reservation_prevents_followup_dequeue_until_dispatch_finishes() {
        let pending = Arc::new(HostPromptQueueState::default());
        let reservation = PendingSlashReservation::new(&pending);
        let queue = msgqueue::MessageQueueManager::new();
        queue.enqueue(tui_prompt_command("followup".into())).await;
        assert!(dequeue_after_slash_dispatch(&queue, &pending)
            .await
            .is_none());
        drop(reservation);
        assert_eq!(
            dequeue_after_slash_dispatch(&queue, &pending)
                .await
                .unwrap()
                .0
                .text(),
            Some("followup")
        );
    }

    #[tokio::test]
    async fn cancelling_pending_slash_drops_dispatch_and_releases_reservation() {
        let pending = Arc::new(HostPromptQueueState::default());
        let cancel = CancellationToken::new();
        let reservation = PendingSlashReservation::new(&pending);
        let dispatch = async {
            let _reservation = reservation;
            let _completion = cancel.clone().drop_guard();
            assert!(unless_cancelled(&cancel, std::future::pending::<()>())
                .await
                .is_none());
        };
        cancel.cancel();
        dispatch.await;
        assert!(pending.order.lock().unwrap().slashes.is_empty());
    }

    #[tokio::test]
    async fn cancelling_old_dispatch_removes_only_its_queued_followups() {
        let state = HostPromptQueueState::default();
        let queue = msgqueue::MessageQueueManager::new();
        let old = CancellationToken::new();
        let new = CancellationToken::new();
        for (text, owner) in [("old", old.clone()), ("new", new.clone())] {
            let command = tui_prompt_command(text.into());
            state
                .owners
                .lock()
                .unwrap()
                .insert(command.uuid.clone(), owner);
            queue.enqueue(command).await;
        }
        old.cancel();
        discard_cancelled_queued_prompts(&queue, &state).await;
        assert_eq!(queue.len().await, 1);
        assert_eq!(
            dequeue_after_slash_dispatch(&queue, &state)
                .await
                .unwrap()
                .0
                .text(),
            Some("new")
        );
        assert!(!new.is_cancelled());
    }

    #[tokio::test]
    async fn dequeued_followup_retains_cancellation_from_its_dispatch_owner() {
        let state = HostPromptQueueState::default();
        let queue = msgqueue::MessageQueueManager::new();
        let owner = CancellationToken::new();
        let command = tui_prompt_command("followup".into());
        state
            .owners
            .lock()
            .unwrap()
            .insert(command.uuid.clone(), owner.clone());
        queue.enqueue(command).await;
        let (_, turn_cancel) = dequeue_after_slash_dispatch(&queue, &state).await.unwrap();
        owner.cancel(); // switch after dequeue, before the widget sees start
        assert!(turn_cancel.is_cancelled());
    }

    #[tokio::test]
    async fn later_slash_waits_for_predecessor_even_after_expansion_finishes() {
        use std::future::Future;
        use std::task::Poll;
        let state = Arc::new(HostPromptQueueState::default());
        let predecessor = PendingSlashReservation::new(&state);
        let later = PendingSlashReservation::new(&state);
        let cancel = CancellationToken::new();
        let wait = unless_cancelled(&cancel, wait_for_submission_turn(&state, later.sequence));
        tokio::pin!(wait);
        std::future::poll_fn(|cx| {
            assert!(wait.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        drop(predecessor);
        assert!(wait.await.is_some());
    }

    #[tokio::test]
    async fn cancelled_pending_slash_cannot_start_after_gate_release() {
        use std::future::Future;
        use std::task::Poll;
        let gate = tokio::sync::Mutex::new(());
        let held = gate.lock().await;
        let queue = msgqueue::MessageQueueManager::new();
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let cancel = CancellationToken::new();
        let wait = unless_cancelled(&cancel, begin_host_turn(&gate, &queue, &tx, &cancel));
        tokio::pin!(wait);
        std::future::poll_fn(|cx| {
            assert!(wait.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        cancel.cancel();
        drop(held);
        assert!(wait.await.is_none());
        assert!(rx.try_recv().is_err());
    }

    fn slash_image_test_orchestrator(
        cwd: &std::path::Path,
        streaming: Arc<orchestrator::test_support_stream::MockStreamingApiClient>,
    ) -> Arc<orchestrator::ConversationOrchestrator> {
        orchestrator::ConversationOrchestrator::into_shared(
            orchestrator::ConversationOrchestrator::new_with_streaming(
                orchestrator::OrchestratorConfig::default(),
                Arc::new(orchestrator::test_support::MockApiClient::new(vec![])),
                streaming,
                Arc::new(tool_api::registry::ToolRegistry::new()),
                orchestrator::test_support::noop_hook_executor(),
                Arc::new(orchestrator::test_support::NoOpPermissionGate),
                Arc::new(orchestrator::test_support::MockOutputStream::new()),
                Arc::new(orchestrator::test_support::StaticMemoryProvider::empty()),
                cwd.to_path_buf(),
            ),
        )
    }

    fn slash_image_stream() -> Arc<orchestrator::test_support_stream::MockStreamingApiClient> {
        use orchestrator::test_support_stream::{
            content_block_start_text, content_block_stop, message_delta_stop, message_start,
            message_stop, text_delta, MockStreamingApiClient,
        };
        Arc::new(MockStreamingApiClient::with_turns(vec![vec![
            message_start("slash_image", "claude-opus-4-7"),
            content_block_start_text(0),
            text_delta(0, "received"),
            content_block_stop(0),
            message_delta_stop("end_turn"),
            message_stop(),
        ]]))
    }

    fn assert_provider_received_slash_image(
        calls: &[orchestrator::test_support_stream::CapturedStreamCall],
    ) {
        use lingxi_core::types::{ContentBlock, ConversationMessage, ImageSource};
        assert_eq!(calls.len(), 1, "slash dispatch makes one provider call");
        let mut primary_has_image = false;
        let mut meta_has_image = false;
        for message in &calls[0].messages {
            let ConversationMessage::User {
                content, is_meta, ..
            } = message
            else {
                continue;
            };
            for block in content {
                if let ContentBlock::Image { source } = block {
                    if *is_meta {
                        meta_has_image = true;
                    } else {
                        primary_has_image = matches!(
                            source,
                            ImageSource::Base64 { media_type, data }
                                if media_type == "image/png" && data == "iVBORw0KGgo="
                        );
                    }
                }
            }
        }
        assert!(
            primary_has_image,
            "decoded attachment reaches the primary user message"
        );
        assert!(
            !meta_has_image,
            "the generated Skill companion remains image-free"
        );
    }

    fn assert_slash_image_resolution(
        rx: &mut tui_core::orchestrator_bridge::TurnReceiver,
        dispatch_id: uuid::Uuid,
        expected_paths: Option<Vec<std::path::PathBuf>>,
    ) {
        match rx.try_recv().expect("slash image resolution event") {
            tui::TurnEvent::SlashImagesResolved {
                dispatch_id: actual_id,
                image_paths,
            } => {
                assert_eq!(actual_id, dispatch_id);
                assert_eq!(image_paths, expected_paths);
            }
            other => panic!("expected image resolution, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn registry_slash_direct_prompt_sends_its_image_to_the_provider() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("direct.png");
        std::fs::write(&image_path, b"\x89PNG\r\n\x1a\n").unwrap();
        let streaming = slash_image_stream();
        let orch = slash_image_test_orchestrator(dir.path(), streaming.clone());
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let dispatch_id = uuid::Uuid::new_v4();
        let Some(SlashModelTurn::Prompt(prompt)) = slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::RunAsTurn {
                prompt: "/loop inspect".into(),
            },
            "/loop inspect".into(),
            &tx,
        ) else {
            panic!("direct registry command must remain a model prompt");
        };

        run_slash_prompt_with_images(
            orch.as_ref(),
            &prompt,
            vec![image_path],
            CancellationToken::new(),
            &tx,
            dispatch_id,
        )
        .await
        .unwrap();
        assert_provider_received_slash_image(&streaming.captured_calls().await);
        assert_slash_image_resolution(&mut rx, dispatch_id, None);
    }

    #[tokio::test]
    async fn registry_slash_skill_batch_sends_its_image_on_the_primary_queued_user() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("skill.png");
        std::fs::write(&image_path, b"\x89PNG\r\n\x1a\n").unwrap();
        let streaming = slash_image_stream();
        let orch = slash_image_test_orchestrator(dir.path(), streaming.clone());
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let dispatch_id = uuid::Uuid::new_v4();
        let Some(SlashModelTurn::Batch(inputs)) = slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::RunSkillAsTurn {
                command: "<command-name>/demo</command-name>".into(),
                body: "Expanded Skill body".into(),
                hook_messages: Vec::new(),
                skill: Some(lingxi_core::host::SlashSkillIdentity {
                    definition_sha256: None,
                    name: "demo".into(),
                    path: "/skills/demo".into(),
                }),
            },
            "/demo".into(),
            &tx,
        ) else {
            panic!("Skill slash must remain a queued prompt batch");
        };

        let outcome = orchestrator::native_user_message_source::with_source(
            orchestrator::native_user_message_source::human(),
            orchestrator::mod_prompt_origin::with_origin(
                serde_json::json!({"kind":"composer"}),
                run_slash_prompt_batch_with_images(
                    orch.as_ref(),
                    inputs,
                    vec![image_path],
                    CancellationToken::new(),
                    &tx,
                    dispatch_id,
                ),
            ),
        )
        .await
        .unwrap();
        assert!(matches!(
            outcome,
            orchestrator::conversation::TurnOutcome::EndTurn
        ));
        assert_provider_received_slash_image(&streaming.captured_calls().await);
        assert_slash_image_resolution(&mut rx, dispatch_id, None);
    }

    #[tokio::test]
    async fn slash_batch_image_read_failure_aborts_before_provider_and_cancel_skips_read() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.png");
        let streaming = slash_image_stream();
        let orch = slash_image_test_orchestrator(dir.path(), streaming.clone());
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let failed_dispatch_id = uuid::Uuid::new_v4();
        let inputs = orchestrator::skill_prompt_inputs(
            "<command-name>/demo</command-name>".into(),
            "Expanded Skill body".into(),
            Vec::new(),
            Some(lingxi_core::host::SlashSkillIdentity {
                definition_sha256: None,
                name: "demo".into(),
                path: "/skills/demo".into(),
            }),
        );
        let error = run_slash_prompt_batch_with_images(
            orch.as_ref(),
            inputs.clone(),
            vec![missing.clone()],
            CancellationToken::new(),
            &tx,
            failed_dispatch_id,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("could not read image"));
        assert!(streaming.captured_calls().await.is_empty());
        assert!(orch.snapshot_history().await.is_empty());
        assert_slash_image_resolution(&mut rx, failed_dispatch_id, Some(vec![missing.clone()]));

        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let cancelled_dispatch_id = uuid::Uuid::new_v4();
        assert!(matches!(
            run_slash_prompt_batch_with_images(
                orch.as_ref(),
                inputs,
                vec![missing.clone()],
                cancelled,
                &tx,
                cancelled_dispatch_id,
            )
            .await
            .unwrap(),
            orchestrator::conversation::TurnOutcome::Cancelled
        ));
        assert_slash_image_resolution(&mut rx, cancelled_dispatch_id, Some(vec![missing.clone()]));
        assert!(matches!(
            rx.try_recv().unwrap(),
            tui::TurnEvent::TurnEnded(lingxi_core::host::TurnOutcome::Cancelled)
        ));
        assert!(streaming.captured_calls().await.is_empty());
        assert!(orch.snapshot_history().await.is_empty());
    }

    #[tokio::test]
    async fn direct_image_read_failure_restores_before_provider_and_provider_error_consumes() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.png");
        let streaming = slash_image_stream();
        let orch = slash_image_test_orchestrator(dir.path(), streaming.clone());
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let dispatch_id = uuid::Uuid::new_v4();
        let error = run_slash_prompt_with_images(
            orch.as_ref(),
            &"/loop inspect".into(),
            vec![missing.clone()],
            CancellationToken::new(),
            &tx,
            dispatch_id,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("could not read image"));
        assert_slash_image_resolution(&mut rx, dispatch_id, Some(vec![missing.clone()]));
        assert!(streaming.captured_calls().await.is_empty());
        assert!(orch.snapshot_history().await.is_empty());

        let direct_cancel = CancellationToken::new();
        direct_cancel.cancel();
        let direct_cancel_id = uuid::Uuid::new_v4();
        assert!(matches!(
            run_slash_prompt_with_images(
                orch.as_ref(),
                &"/loop inspect".into(),
                vec![missing.clone()],
                direct_cancel,
                &tx,
                direct_cancel_id,
            )
            .await
            .unwrap(),
            orchestrator::conversation::TurnOutcome::Cancelled
        ));
        assert_slash_image_resolution(&mut rx, direct_cancel_id, Some(vec![missing.clone()]));
        assert!(matches!(
            rx.try_recv().unwrap(),
            tui::TurnEvent::TurnEnded(lingxi_core::host::TurnOutcome::Cancelled)
        ));
        assert!(streaming.captured_calls().await.is_empty());

        let provider_error = llm_runtime::LlmError::Transport {
            message: "provider connection failed".into(),
        };
        let errored_stream = Arc::new(
            orchestrator::test_support_stream::MockStreamingApiClient::with_open_error(
                provider_error,
                Vec::new(),
            ),
        );
        let error_output = Arc::new(orchestrator::test_support::MockOutputStream::new());
        let errored_orch = orchestrator::ConversationOrchestrator::into_shared(
            orchestrator::ConversationOrchestrator::new_with_streaming(
                orchestrator::OrchestratorConfig::default(),
                Arc::new(orchestrator::test_support::MockApiClient::new(vec![])),
                errored_stream.clone(),
                Arc::new(tool_api::registry::ToolRegistry::new()),
                orchestrator::test_support::noop_hook_executor(),
                Arc::new(orchestrator::test_support::NoOpPermissionGate),
                error_output.clone(),
                Arc::new(orchestrator::test_support::StaticMemoryProvider::empty()),
                dir.path().to_path_buf(),
            ),
        );
        let image_path = dir.path().join("provider-error.png");
        std::fs::write(&image_path, b"\x89PNG\r\n\x1a\n").unwrap();
        let provider_dispatch_id = uuid::Uuid::new_v4();
        let outcome = run_slash_prompt_with_images(
            errored_orch.as_ref(),
            &"/loop inspect".into(),
            vec![image_path],
            CancellationToken::new(),
            &tx,
            provider_dispatch_id,
        )
        .await
        .unwrap();
        assert!(matches!(
            outcome,
            orchestrator::conversation::TurnOutcome::EndTurn
        ));
        assert_slash_image_resolution(&mut rx, provider_dispatch_id, None);
        assert_provider_received_slash_image(&errored_stream.captured_calls().await);
        let output_events = error_output.snapshot().await;
        assert!(
            output_events.iter().any(|event| matches!(
                event,
                lingxi_core::host::OutputEvent::Text { text }
                    if text.string_at("") == Some("provider connection failed")
            )),
            "the graceful model-error outcome must surface the provider message"
        );
        assert!(
            output_events.iter().any(|event| matches!(
                event,
                lingxi_core::host::OutputEvent::EndTurn { stop_reason, .. }
                    if stop_reason == "model_error"
            )),
            "the provider failure must retain its model_error terminal reason"
        );
        assert!(
            output_events.iter().any(|event| matches!(
                event,
                lingxi_core::host::OutputEvent::TerminalApiError { terminal_reason, .. }
                    if terminal_reason == "api_error"
            )),
            "the output must retain the structured API-error event"
        );
    }

    struct AdmissionCallbackBatchRunner {
        admit: bool,
        fail_after_admission: bool,
        observed_images: Arc<std::sync::atomic::AtomicUsize>,
    }

    struct GatedComposerRunner {
        reached: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }

    #[async_trait::async_trait]
    impl SourceBatchRunner for GatedComposerRunner {
        async fn run_prompt_batch(
            &self,
            _inputs: Vec<orchestrator::QueuedPromptInput>,
            _cancel: CancellationToken,
            _on_admitted: Box<dyn FnOnce() + Send + 'static>,
        ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError>
        {
            panic!("not a batch test")
        }

        async fn run_composer_prompt(
            &self,
            _prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
            _images: Vec<lingxi_core::types::ImageSource>,
            _cancel: CancellationToken,
            _row_token: String,
            on_admitted: Box<dyn FnOnce() + Send + 'static>,
        ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError>
        {
            self.reached.notify_one();
            self.release.notified().await;
            on_admitted();
            Ok(orchestrator::conversation::TurnOutcome::EndTurn)
        }
    }

    #[tokio::test]
    async fn switch_handback_waits_for_late_admission_and_stays_with_original_owner() {
        let store: RemountDraftStore = Default::default();
        let owner = uuid::Uuid::new_v4();
        let other = uuid::Uuid::new_v4();
        let admitted = Arc::new(std::sync::Mutex::new(std::collections::HashSet::new()));
        let reached = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let runner = GatedComposerRunner {
            reached: reached.clone(),
            release: release.clone(),
        };
        let (tx, _rx) = tui_core::orchestrator_bridge::turn_channel();
        let handle = tokio::spawn({
            let admitted = admitted.clone();
            async move {
                run_composer_prompt(
                    &runner,
                    "already admitted".into(),
                    &[],
                    CancellationToken::new(),
                    "late-row".into(),
                    &tx,
                    admitted,
                )
                .await
                .unwrap();
            }
        });
        reached.notified().await;
        let exact = lingxi_core::types::utf16_json::Utf16JsonProjection::root_string(
            "draft �".into(),
            vec![
                b'd' as u16,
                b'r' as u16,
                b'a' as u16,
                b'f' as u16,
                b't' as u16,
                b' ' as u16,
                0xd800,
            ],
        )
        .unwrap();
        let drafts = vec![
            tui::chat_widget::SwitchDraft {
                row_token: Some("late-row".into()),
                text: "already admitted".into(),
                images: vec![],
            },
            tui::chat_widget::SwitchDraft {
                row_token: Some("unadmitted".into()),
                text: exact.clone(),
                images: vec!["/tmp/input.png".into()],
            },
        ];
        release.notify_one();
        handle.await.unwrap();
        save_owner_switch_drafts(&store, owner, drafts, &admitted.lock().unwrap());
        assert!(store.lock().unwrap().get(&other).is_none());
        let reopened = store.lock().unwrap().get(&owner).cloned().unwrap();
        assert_eq!(reopened.len(), 1);
        assert_eq!(reopened[0].text.string_units(""), exact.string_units(""));
        assert_eq!(
            reopened[0].images,
            vec![std::path::PathBuf::from("/tmp/input.png")]
        );
        assert!(reopened[0].row_token.is_none());
    }

    #[tokio::test]
    async fn composer_ownership_resolves_at_runtime_admission() {
        let root = tempfile::tempdir().unwrap();
        let image = root.path().join("input.png");
        std::fs::write(&image, b"\x89PNG\r\n\x1a\n").unwrap();
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        for (admit, fail) in [(false, false), (true, true)] {
            let runner = AdmissionCallbackBatchRunner {
                admit,
                fail_after_admission: fail,
                observed_images: count.clone(),
            };
            let result = run_composer_prompt(
                &runner,
                "input".into(),
                std::slice::from_ref(&image),
                CancellationToken::new(),
                "row".into(),
                &tx,
                Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            )
            .await;
            assert_eq!(result.is_err(), fail);
            assert!(
                matches!(rx.recv().await, Some(tui::TurnEvent::PromptAdmissionResolved {
                row_token, admitted
            }) if row_token == "row" && admitted == admit)
            );
            if !admit {
                assert!(matches!(
                    rx.recv().await,
                    Some(tui::TurnEvent::TurnEnded(
                        lingxi_core::host::TurnOutcome::Cancelled
                    ))
                ));
            }
        }
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(rx.try_recv().is_err());
    }

    #[async_trait::async_trait]
    impl SourceBatchRunner for AdmissionCallbackBatchRunner {
        async fn run_prompt_batch(
            &self,
            inputs: Vec<orchestrator::QueuedPromptInput>,
            _cancel: CancellationToken,
            on_admitted: Box<dyn FnOnce() + Send + 'static>,
        ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError>
        {
            let image_count = inputs.iter().map(|input| input.images.len()).sum();
            self.observed_images
                .store(image_count, std::sync::atomic::Ordering::SeqCst);
            if self.admit {
                on_admitted();
            }
            if self.fail_after_admission {
                Err(orchestrator::OrchestratorError::Internal(
                    "scripted failure after admission".into(),
                ))
            } else {
                Ok(orchestrator::conversation::TurnOutcome::Cancelled)
            }
        }

        async fn run_composer_prompt(
            &self,
            _prompt: lingxi_core::types::utf16_json::Utf16JsonProjection,
            images: Vec<lingxi_core::types::ImageSource>,
            _cancel: CancellationToken,
            _row_token: String,
            on_admitted: Box<dyn FnOnce() + Send + 'static>,
        ) -> Result<orchestrator::conversation::TurnOutcome, orchestrator::OrchestratorError>
        {
            self.observed_images
                .store(images.len(), std::sync::atomic::Ordering::SeqCst);
            if self.admit {
                on_admitted();
            }
            if self.fail_after_admission {
                Err(orchestrator::OrchestratorError::Internal(
                    "scripted failure after admission".into(),
                ))
            } else {
                Ok(orchestrator::conversation::TurnOutcome::Cancelled)
            }
        }
    }

    #[tokio::test]
    async fn batch_slash_restores_only_when_runner_does_not_admit_the_turn() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("admission.png");
        std::fs::write(&image_path, b"\x89PNG\r\n\x1a\n").unwrap();
        let inputs = orchestrator::skill_prompt_inputs(
            "<command-name>/demo</command-name>".into(),
            "Expanded Skill body".into(),
            Vec::new(),
            Some(lingxi_core::host::SlashSkillIdentity {
                definition_sha256: None,
                name: "demo".into(),
                path: "/skills/demo".into(),
            }),
        );
        let observed_images = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();

        let before_admission = uuid::Uuid::new_v4();
        let result = run_slash_prompt_batch_with_images(
            &AdmissionCallbackBatchRunner {
                admit: false,
                fail_after_admission: false,
                observed_images: observed_images.clone(),
            },
            inputs.clone(),
            vec![image_path.clone()],
            CancellationToken::new(),
            &tx,
            before_admission,
        )
        .await
        .unwrap();
        assert!(matches!(
            result,
            orchestrator::conversation::TurnOutcome::Cancelled
        ));
        assert_eq!(
            observed_images.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "the image is attached to the pending Skill batch before admission"
        );
        assert_slash_image_resolution(&mut rx, before_admission, Some(vec![image_path.clone()]));

        let after_admission = uuid::Uuid::new_v4();
        let error = run_slash_prompt_batch_with_images(
            &AdmissionCallbackBatchRunner {
                admit: true,
                fail_after_admission: true,
                observed_images,
            },
            inputs,
            vec![image_path],
            CancellationToken::new(),
            &tx,
            after_admission,
        )
        .await
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("scripted failure after admission"));
        assert_slash_image_resolution(&mut rx, after_admission, None);
        assert!(
            rx.try_recv().is_err(),
            "one dispatch resolves its images once"
        );
    }

    #[test]
    fn local_slash_result_does_not_end_the_active_model_turn() {
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        assert_eq!(
            local_slash_image_resolution(&lingxi_core::host::SlashDispatchResult::Handled {
                display: "already executed".into(),
            }),
            Some(LocalSlashImageResolution::Consume)
        );
        assert_eq!(
            local_slash_image_resolution(&lingxi_core::host::SlashDispatchResult::NotASlashCommand),
            Some(LocalSlashImageResolution::Restore)
        );
        assert_eq!(
            local_slash_image_resolution(&lingxi_core::host::SlashDispatchResult::Failed {
                diagnostic: lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
                    r#"{"message":"dispatch failed"}"#
                )
                .unwrap(),
            }),
            Some(LocalSlashImageResolution::Restore)
        );
        assert!(slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::Handled {
                display: "Stopped".into()
            },
            "/stop".into(),
            &tx,
        )
        .is_none());
        assert!(
            matches!(rx.try_recv().unwrap(), tui::TurnEvent::SystemNotice { body, .. } if body == "Stopped".into())
        );
        assert!(rx.try_recv().is_err());
        assert!(slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::NotASlashCommand,
            "/not-a-slash".into(),
            &tx
        )
        .is_none());
        assert!(rx.try_recv().is_err());
        let original = lingxi_core::types::utf16_json::Utf16JsonProjection::from("/   ");
        let Some(SlashModelTurn::Prompt(parse_input)) = slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::ParseFailure {
                input: original.clone(),
            },
            "/   ".into(),
            &tx,
        ) else {
            panic!("parse failure should stay a source-preserving user turn");
        };
        assert_eq!(parse_input, original);
        let Some(SlashModelTurn::Prompt(unknown_input)) = slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::Unknown {
                name: "unknown".into(),
                display: "unknown slash".into(),
                suggestion: None,
            },
            "/unknown fixed".into(),
            &tx,
        ) else {
            panic!("unknown command should retain the original composer input");
        };
        assert_eq!(unknown_input.string_at(""), Some("/unknown fixed"));
        assert!(rx.try_recv().is_err());
        let failure = lingxi_core::types::utf16_json::Utf16JsonProjection::parse(
            r#"{"kind":"settings_projection","message":"bad\ud800","sourceValue":"other"}"#,
        )
        .unwrap();
        assert!(slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::Failed {
                diagnostic: failure,
            },
            "/context".into(),
            &tx,
        )
        .is_none());
        assert!(matches!(
            rx.try_recv().unwrap(),
            tui::TurnEvent::SystemNotice { body, is_error: true }
                if body.code_units == vec![b'b' as u16, b'a' as u16, b'd' as u16, 0xd800]
        ));
        assert!(rx.try_recv().is_err());
        let Some(SlashModelTurn::Prompt(run_as_turn_prompt)) = slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::RunAsTurn {
                prompt: "queued".into(),
            },
            "fallback".into(),
            &tx,
        ) else {
            panic!("expanded prompt should remain a typed input row");
        };
        assert_eq!(run_as_turn_prompt.string_at(""), Some("queued"));
        assert!(rx.try_recv().is_err());

        let hook_row: lingxi_core::types::utf16_json::Utf16JsonProjection =
            r#"{"type":"attachment","attachment":{"type":"hook_system_message"}}"#.into();
        let Some(SlashModelTurn::Batch(skill_inputs)) = slash_model_prompt(
            lingxi_core::host::SlashDispatchResult::RunSkillAsTurn {
                command: "<command-name>/demo</command-name>".into(),
                body: "Base directory: /skills/demo\n\nExpanded".into(),
                hook_messages: vec![hook_row.clone()],
                skill: Some(lingxi_core::host::SlashSkillIdentity {
                    definition_sha256: None,
                    name: "demo".into(),
                    path: "/skills/demo".into(),
                }),
            },
            "/demo".into(),
            &tx,
        ) else {
            panic!("skill expansion must remain a typed input batch");
        };
        assert_eq!(skill_inputs.len(), 2);
        assert_eq!(
            skill_inputs[0].text.string_at(""),
            Some("<command-name>/demo</command-name>")
        );
        assert!(!skill_inputs[0].is_meta);
        assert_eq!(
            skill_inputs[1].text.string_at(""),
            Some("Base directory: /skills/demo\n\nExpanded")
        );
        assert!(skill_inputs[1].is_meta);
        assert!(skill_inputs[1].turn_companion);
        assert_eq!(skill_inputs[1].trailing_history_rows, vec![hook_row]);
    }

    #[tokio::test]
    async fn host_turn_start_waits_for_gate_and_restores_its_cancel_token() {
        use std::future::Future;
        use std::task::Poll;

        let gate = tokio::sync::Mutex::new(());
        let previous_turn = gate.lock().await;
        let queue = msgqueue::MessageQueueManager::new();
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();
        let cancel = CancellationToken::new();
        let next = begin_host_turn(&gate, &queue, &tx, &cancel);
        tokio::pin!(next);
        // Poll the queued turn while the teammate owns the gate: no timing or
        // scheduler assumptions are needed to exercise the contested path.
        std::future::poll_fn(|cx| {
            assert!(next.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
        assert!(rx.try_recv().is_err());
        tx.send(tui::TurnEvent::TurnEnded(
            lingxi_core::host::TurnOutcome::EndTurn,
        ))
        .unwrap();
        drop(previous_turn);
        let _next_guard = next.await;
        assert!(matches!(
            rx.try_recv().unwrap(),
            tui::TurnEvent::TurnEnded(_)
        ));
        let tui::TurnEvent::TurnStartedWithCancel(widget_token) = rx.try_recv().unwrap() else {
            panic!("queued turn must restore its cancellation token after the prior end");
        };
        widget_token.cancel();
        assert!(cancel.is_cancelled());
        assert!(rx.try_recv().is_err());
    }

    static FUSION_CONNECT_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn argv(prompt: Option<&str>, no_tui: bool) -> Argv {
        Argv {
            prompt: prompt.map(String::from),
            no_tui,
            ..Argv::default()
        }
    }

    // --- §22: the `/reload-plugins` error-tally routing ---------------------

    /// §22: a `/reload-plugins` result carrying load errors must route the
    /// reader to `/plugin`, matching the oracle's `N error(s) during load.
    /// Run /plugin for details.` — NOT `/doctor`, which shows no plugin-load
    /// detail.
    #[test]
    fn reload_summary_routes_load_errors_to_plugin_not_doctor() {
        let counts = harness_runtime::desktop::PluginRefreshCounts {
            enabled: 2,
            commands: 3,
            agents: 1,
            hooks: 0,
            mcp: 1,
            lsp: 0,
            errors: 2,
        };
        let body = reload_summary_body(&counts);
        assert_eq!(
            body,
            "Reloaded: 2 plugins \u{b7} 3 skills \u{b7} 1 agent \u{b7} 0 hooks \u{b7} 1 plugin \
             MCP server \u{b7} 0 plugin LSP servers\n2 errors during load. Run /plugin for \
             details.",
            "got: {body}"
        );
        assert!(!body.contains("/doctor"));
    }

    #[test]
    fn reload_summary_omits_the_error_line_when_nothing_failed() {
        let counts = harness_runtime::desktop::PluginRefreshCounts {
            enabled: 1,
            ..Default::default()
        };
        let body = reload_summary_body(&counts);
        assert!(!body.contains("during load"));
        assert!(!body.contains("/plugin for details"));
    }

    #[test]
    fn prompt_routes_to_print() {
        let a = argv(Some("fix it"), false);
        assert_eq!(decide_mode_with(&a, true), Mode::Print("fix it".into()));
    }

    #[test]
    fn cd_rollback_failure_marks_background_job_terminal() {
        use crate::agents_registry::{self, JobStateWrite};
        use std::sync::Mutex;

        static ENV_LOCK: Mutex<()> = Mutex::new(());
        let _env_guard = ENV_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let home = tempfile::tempdir().expect("config home");
        let short = "deadbeef";
        let session_id = "11111111-2222-3333-4444-555555555555";
        let flags = Vec::new();
        agents_registry::write_job_state(
            home.path(),
            short,
            &JobStateWrite {
                state: "working",
                tempo: Some("active"),
                name: None,
                session_id: Some(session_id),
                cwd: Some("/tmp/old"),
                origin_cwd: Some("/tmp/old"),
                created_at: Some("2026-07-04T00:00:00.000Z"),
                intent: Some("resume"),
                display_intent: None,
                template: Some("bg"),
                respawn_flags: &flags,
                in_flight: None,
                backend: Some("daemon"),
                initial_prompt: None,
                detail: None,
                worker_pid: None,
                worker_proc_start: None,
                phase: Some("running"),
                worker_generation: Some("gen-1"),
                claim_token: None,
                claim_owner: None,
                claim_created_at: None,
                claim_lease_ms: None,
            },
        )
        .expect("seed background job");

        let job_dir = agents_registry::jobs_dir(home.path()).join(short);
        let prior = std::env::var_os("LINGXI_JOB_DIR");
        std::env::set_var("LINGXI_JOB_DIR", &job_dir);
        fail_current_background_job_after_cd_failure("rollback failed");
        match prior {
            Some(value) => std::env::set_var("LINGXI_JOB_DIR", value),
            None => std::env::remove_var("LINGXI_JOB_DIR"),
        }

        let job = agents_registry::read_job(home.path(), short).expect("updated job");
        assert_eq!(job.state, "failed");
        assert!(agents_registry::job_is_terminal(&job));
        assert_eq!(job.detail.as_deref(), Some("rollback failed"));
    }

    /// `Ad(e)` (2.1.220 binary offset 226626865):
    /// `let{relativePath:t}=y0h(e); if(t&&!t.startsWith(".."))return t;
    ///  let r=homedir(); if(e.startsWith(r+sep))return "~"+e.slice(r.length);
    ///  return e`.
    #[test]
    fn shorten_memory_path_prefers_cwd_relative_then_tilde_then_absolute() {
        let cwd = std::path::Path::new("/work/repo");
        let home = Some(std::path::Path::new("/home/u"));
        // Under cwd → cwd-relative, no leading "./".
        assert_eq!(
            orchestrator::prompt::shorten_memory_path(
                std::path::Path::new("/work/repo/LINGXI.md"),
                cwd,
                home
            ),
            "LINGXI.md"
        );
        assert_eq!(
            orchestrator::prompt::shorten_memory_path(
                std::path::Path::new("/work/repo/a/b/LINGXI.md"),
                cwd,
                home
            ),
            "a/b/LINGXI.md"
        );
        // Escapes cwd (relative would start with "..") but lives under $HOME →
        // "~"-abbreviated.
        assert_eq!(
            orchestrator::prompt::shorten_memory_path(
                std::path::Path::new("/home/u/.lingxi/LINGXI.md"),
                cwd,
                home
            ),
            "~/.lingxi/LINGXI.md"
        );
        // Neither → the absolute path, verbatim.
        assert_eq!(
            orchestrator::prompt::shorten_memory_path(
                std::path::Path::new("/etc/lingxi/LINGXI.md"),
                cwd,
                home
            ),
            "/etc/lingxi/LINGXI.md"
        );
        // `$HOME` itself is not `$HOME + sep`, so it does NOT abbreviate.
        assert_eq!(
            orchestrator::prompt::shorten_memory_path(std::path::Path::new("/home/u"), cwd, home),
            "/home/u"
        );
    }

    /// Build a loaded-memory-file fixture with a body of exactly `chars` UTF-16
    /// code units, as the provider would hand it to `large_memory_warning_rows`.
    fn loaded_memory_file(path: &str, chars: usize) -> orchestrator::prompt::MemoryFile {
        orchestrator::prompt::MemoryFile {
            path: std::path::PathBuf::from(path),
            parent: None,
            source_content: None,
            body: "x".repeat(chars),
            is_local_override: false,
            tier: memory::lingxi_md::LingxiMdTier::Project,
            globs: None,
            raw_content: String::new(),
            content_differs_from_disk: false,
        }
    }

    /// `htf()` (@241152161) over `fJr(memoryFiles)` (@230809207): one row per
    /// LOADED memory file whose UTF-16 length exceeds `pJr()` (@230802563).
    ///
    /// Hermetic by construction — the fixture IS the loaded set, so the test
    /// touches neither the filesystem nor `$LINGXI_CONFIG_DIR` /
    /// `$LINGXI_MANAGED_DIR`, which a real hierarchy walk would read.
    #[test]
    fn large_memory_warning_rows_are_byte_locked_and_model_derived() {
        let cwd = std::path::Path::new("/work/repo");
        let home = Some(std::path::Path::new("/home/u"));
        // 52_310 chars — the worked example from the byte-lock test in `memory`.
        let files = vec![loaded_memory_file("/work/repo/LINGXI.md", 52_310)];

        // A 200k-context model: threshold collapses to the 40k floor → flagged.
        let rows = orchestrator::prompt::large_memory_warning_rows(
            &files,
            cwd,
            home,
            "claude-sonnet-4-5",
            &[],
        );
        assert_eq!(
            rows,
            vec!["Large LINGXI.md will impact performance (52.3k chars > 40.0k)".to_string()],
        );

        // The SAME file under a 1M-context model: `max(40000, round(1e6*0.05*3))`
        // = 150_000 > 52_310 → NOT flagged. This is the only regime in which the
        // model-derived threshold differs from the old flat 40k constant.
        assert!(orchestrator::prompt::large_memory_warning_rows(
            &files,
            cwd,
            home,
            "claude-opus-5[1m]",
            &[]
        )
        .is_empty());
        assert!(orchestrator::prompt::large_memory_warning_rows(
            &files,
            cwd,
            home,
            "claude-sonnet-4-5",
            &["context-1m-2025-08-07".to_string()],
        )
        .is_empty());

        // A file exactly AT the threshold is not flagged (`>`), one char over is.
        let at = vec![loaded_memory_file("/work/repo/LINGXI.md", 40_000)];
        assert!(orchestrator::prompt::large_memory_warning_rows(
            &at,
            cwd,
            home,
            "claude-sonnet-4-5",
            &[]
        )
        .is_empty());
        let over = vec![loaded_memory_file("/work/repo/LINGXI.md", 40_001)];
        assert_eq!(
            orchestrator::prompt::large_memory_warning_rows(
                &over,
                cwd,
                home,
                "claude-sonnet-4-5",
                &[]
            )
            .len(),
            1
        );

        // Rows follow the provider's order (claude-code splice order:
        // Managed → User → parents → cwd), one per oversized file.
        let many = vec![
            loaded_memory_file("/home/u/.lingxi/LINGXI.md", 52_310),
            loaded_memory_file("/work/repo/LINGXI.md", 52_310),
        ];
        assert_eq!(
            orchestrator::prompt::large_memory_warning_rows(
                &many,
                cwd,
                home,
                "claude-sonnet-4-5",
                &[]
            ),
            vec![
                "Large ~/.lingxi/LINGXI.md will impact performance (52.3k chars > 40.0k)"
                    .to_string(),
                "Large LINGXI.md will impact performance (52.3k chars > 40.0k)".to_string(),
            ],
        );
    }

    /// Alias resolution needs the selected provider's catalog defaults before
    /// the memory threshold can be measured against a concrete wire model.
    #[test]
    fn large_memory_warning_threshold_uses_the_resolved_model_not_the_alias() {
        let cwd = std::path::Path::new("/work/repo");
        let home = Some(std::path::Path::new("/home/u"));
        let files = vec![loaded_memory_file("/work/repo/LINGXI.md", 52_310)];

        // The bare alias would flag the file …
        assert_eq!(
            orchestrator::prompt::large_memory_warning_rows(&files, cwd, home, "opus", &[]).len(),
            1,
            "the unresolved alias must be the case that misfires"
        );
        // … while the id `Ei` resolves it to does not.
        let context = agent::model_resolution::ModelResolutionContext {
            route: agent::model_resolution::ModelRouteFacts {
                model: "claude-opus-4-8".into(),
                profile: Some("anthropic".into()),
                provider: Some(agent::model_resolution::ModelProviderKind::FirstParty),
                ..Default::default()
            },
            family_defaults: agent::model_resolution::FamilyModelDefaults {
                opus: Some("claude-opus-4-8".into()),
                ..Default::default()
            },
            native_1m: Some(true),
            ..Default::default()
        };
        let resolved = agent::model_resolution::resolve_user_specified_model("opus", &context)
            .expect("fixture provides the selected profile's opus default");
        assert!(
            orchestrator::prompt::large_memory_warning_rows(&files, cwd, home, &resolved, &[])
                .is_empty(),
            "resolved {resolved} should be a 1M model with a 150k threshold"
        );
    }

    /// `/sandbox` persistence: `SetEnabled` writes `sandbox.enabled` to USER
    /// settings, `Exclude` appends to `sandbox.excludedCommands` in LOCAL
    /// settings (idempotent), and both preserve sibling keys.
    #[tokio::test]
    async fn run_sandbox_action_persists_toggle_and_excludes() {
        use permission::{PermissionPaths, PermissionUpdateDestination};
        use tui::chat_widget::SandboxAction;
        use tui_core::orchestrator_bridge::TurnEvent;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let cwd = tmp.path().join("proj");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        let paths = PermissionPaths {
            lingxi_home: home.clone(),
            cwd: cwd.clone(),
        };
        let user_path = paths
            .destination_path(PermissionUpdateDestination::UserSettings)
            .unwrap();
        let local_path = paths
            .destination_path(PermissionUpdateDestination::LocalSettings)
            .unwrap();
        let (tx, mut rx) = tui_core::orchestrator_bridge::turn_channel();

        for invalid in [
            r#"{"sandbox":false}"#,
            r#"{"sandbox":{"excludedCommands":3}}"#,
        ] {
            std::fs::write(&user_path, invalid).unwrap();
            run_sandbox_action(SandboxAction::SetEnabled(true), paths.clone(), tx.clone()).await;
            assert!(matches!(
                rx.try_recv(),
                Ok(TurnEvent::SystemNotice { is_error: true, .. })
            ));
            assert_eq!(std::fs::read_to_string(&user_path).unwrap(), invalid);
        }
        std::fs::write(&user_path, r#"{"sibling":1}"#).unwrap();
        // SetEnabled(true) → user settings.json {"sandbox":{"enabled":true}}.
        run_sandbox_action(SandboxAction::SetEnabled(true), paths.clone(), tx.clone()).await;
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&user_path).unwrap()).unwrap();
        assert_eq!(v["sibling"], 1);
        assert_eq!(v["sandbox"]["enabled"], serde_json::json!(true));
        assert!(matches!(
            rx.try_recv(),
            Ok(TurnEvent::SystemNotice {
                is_error: false,
                ..
            })
        ));

        // Exclude appends to local settings; a repeat is idempotent.
        run_sandbox_action(
            SandboxAction::Exclude("npm test:*".into()),
            paths.clone(),
            tx.clone(),
        )
        .await;
        run_sandbox_action(
            SandboxAction::Exclude("npm test:*".into()),
            paths.clone(),
            tx.clone(),
        )
        .await;
        let local: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&local_path).unwrap()).unwrap();
        let arr = local["sandbox"]["excludedCommands"].as_array().unwrap();
        assert_eq!(arr.len(), 1, "idempotent: no duplicate on repeat");
        assert_eq!(arr[0], serde_json::json!("npm test:*"));

        // Model and sandbox writers share a lock even across atomic replacements.
        let other_path = user_path.clone();
        let sibling = std::thread::spawn(move || {
            for value in 0..8 {
                migrations::settings_update::update_settings(
                    &other_path,
                    vec![("sibling".into(), Some(serde_json::json!(value)))],
                )
                .unwrap();
            }
        });
        for value in 0..8 {
            run_sandbox_action(
                SandboxAction::SetEnabled(value % 2 == 0),
                paths.clone(),
                tx.clone(),
            )
            .await;
        }
        sibling.join().unwrap();
        let v2: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&user_path).unwrap()).unwrap();
        assert_eq!(v2["sibling"], 7);
        assert_eq!(v2["sandbox"]["enabled"], serde_json::json!(false));
    }

    #[test]
    fn skills_rows_flatten_sections_and_memory_rows_always_offer_both_tiers() {
        // Hermetic root: <tmp>/proj (cwd, non-git) + <tmp>/home (os home).
        let root = std::env::temp_dir().join(format!("cli-session-info-{}", std::process::id()));
        let proj = root.join("proj");
        let home = root.join("home");
        let skill_dir = proj.join(".lingxi").join("skills").join("brainstorm");
        std::fs::create_dir_all(&skill_dir).expect("skill dir");
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: brainstorm\ndescription: explore ideas\n---\nbody\n",
        )
        .expect("SKILL.md");
        std::fs::create_dir_all(&home).expect("home dir");
        let lingxi_home = home.join(".lingxi");

        let skills = skills_rows(&proj, &lingxi_home);
        assert_eq!(skills.len(), 1, "{skills:?}");
        assert_eq!(skills[0].title, "brainstorm");
        assert!(
            skills[0]
                .detail
                .as_deref()
                .is_some_and(|d| d.contains("explore ideas")),
            "{skills:?}"
        );

        let memory = memory_rows(&proj, &home);
        std::fs::remove_dir_all(&root).ok();
        // Project + User tiers are always offered, marked (new) when absent.
        assert!(memory.len() >= 2, "{memory:?}");
        assert_eq!(memory[0].title, "Project memory");
        assert!(
            memory[0]
                .detail
                .as_deref()
                .is_some_and(|d| d.contains("(new)")),
            "{memory:?}"
        );
        assert_eq!(memory[1].title, "User memory");
    }

    #[test]
    fn empty_prompt_does_not_route_to_print() {
        let a = argv(Some("   "), false);
        assert_eq!(decide_mode_with(&a, true), Mode::Tui);
    }

    #[test]
    fn no_prompt_tty_routes_to_tui() {
        let a = argv(None, false);
        assert_eq!(decide_mode_with(&a, true), Mode::Tui);
    }

    #[test]
    fn no_tui_flag_forces_stdio_repl() {
        let a = argv(None, true);
        assert_eq!(decide_mode_with(&a, true), Mode::StdioRepl);
    }

    #[test]
    fn non_tty_routes_to_stdio_repl() {
        let a = argv(None, false);
        assert_eq!(decide_mode_with(&a, false), Mode::StdioRepl);
    }

    #[test]
    fn non_tty_with_prompt_still_prints() {
        // -p with piped input should still print one-shot (matches v0.6.0).
        let a = argv(Some("hi"), false);
        assert_eq!(decide_mode_with(&a, false), Mode::Print("hi".into()));
    }

    #[test]
    fn status_line_configs_share_precedence_and_pre_spawn_policy() {
        use lingxi_core::types::utf16_json::Utf16JsonProjection;
        use tui_core::status_line_command::StatusLineSource;

        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(branding::DOT_DIR)).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("settings.json"),
            r#"{"statusLine":{"type":"command","command":"user-main"},"subagentStatusLine":{"type":"command","command":"user-agent"}}"#,
        )
        .unwrap();
        std::fs::write(
            project.join(branding::DOT_DIR).join("settings.local.json"),
            r#"{"subagentStatusLine":{"type":"command","command":"local-agent"}}"#,
        )
        .unwrap();
        let no_managed = Utf16JsonProjection::parse("{}").unwrap();

        let configs = read_status_line_configs_from(
            &home,
            &project,
            &no_managed,
            true,
            None,
            (true, true, true),
        );
        assert_eq!(
            configs.main.unwrap().source,
            StatusLineSource::Known(lingxi_core::types::Scope::User)
        );
        let subagent = configs.subagent.unwrap();
        assert_eq!(
            subagent.source,
            StatusLineSource::Known(lingxi_core::types::Scope::Local)
        );
        assert_eq!(subagent.command, "local-agent");
        assert!(subagent.should_run(true));

        let managed = Utf16JsonProjection::parse(
            r#"{"allowManagedHooksOnly":true,"subagentStatusLine":{"type":"command","command":"managed-agent"}}"#,
        )
        .unwrap();
        let configs = read_status_line_configs_from(
            &home,
            &project,
            &managed,
            true,
            None,
            (true, true, true),
        );
        let subagent = configs.subagent.unwrap();
        assert_eq!(
            subagent.source,
            StatusLineSource::Known(lingxi_core::types::Scope::Managed)
        );
        assert!(subagent.should_run(true));
        assert!(
            !configs.main.unwrap().should_run(true),
            "managed-hooks-only must reject a user status command before spawn"
        );

        let configs = read_status_line_configs_from(
            &home,
            &project,
            &no_managed,
            false,
            None,
            (true, true, true),
        );
        assert!(!configs.subagent.unwrap().should_run(true));

        let flag = lingxi_core::settings::SettingsJson {
            status_line: Some(serde_json::json!({
                "type":"command",
                "command":"flag-main"
            })),
            ..Default::default()
        };
        let configs = read_status_line_configs_from(
            &home,
            &project,
            &no_managed,
            true,
            Some(&flag),
            (false, false, false),
        );
        let main = configs.main.unwrap();
        assert_eq!(
            main.source,
            StatusLineSource::Known(lingxi_core::types::Scope::Flag)
        );
        assert_eq!(main.command, "flag-main");
        assert!(
            configs.subagent.is_none(),
            "disabled file scopes may not contribute subagentStatusLine"
        );
    }

    #[test]
    fn absent_trust_store_path_is_not_implicitly_trusted() {
        let project = tempfile::tempdir().unwrap();
        assert!(!workspace_is_trusted(None, project.path()));
    }

    #[test]
    fn external_includes_prompt_only_once_per_project_decision() {
        let tmp = tempfile::tempdir().unwrap();
        let config_path = tmp.path().join(".lingxi.json");
        let cwd = tmp.path().join("project");
        std::fs::create_dir_all(&cwd).unwrap();

        assert!(
            external_includes_gate_should_prompt(&cwd, &config_path, true),
            "an interactive project without a recorded decision must prompt"
        );
        assert!(
            !external_includes_gate_should_prompt(&cwd, &config_path, false),
            "headless modes must never consume input for the startup dialog"
        );

        migrations::global_config::save_lingxi_md_external_includes_decision(
            &config_path,
            &cwd,
            false,
        )
        .unwrap();
        assert!(
            !external_includes_gate_should_prompt(&cwd, &config_path, true),
            "declining records warningShown and must not prompt every launch"
        );
    }

    #[test]
    fn external_includes_approval_suppresses_startup_prompt() {
        let tmp = tempfile::tempdir().unwrap();
        let config_path = tmp.path().join(".lingxi.json");
        let cwd = tmp.path().join("project");
        std::fs::create_dir_all(&cwd).unwrap();

        migrations::global_config::save_lingxi_md_external_includes_decision(
            &config_path,
            &cwd,
            true,
        )
        .unwrap();
        assert!(
            !external_includes_gate_should_prompt(&cwd, &config_path, true),
            "an approved project must load external imports without re-prompting"
        );
    }

    #[test]
    fn plan_snapshot_renders_path_and_utf8_body() {
        let plan = lingxi_core::host::PlanSnapshot {
            path: PathBuf::from("/tmp/session-plan.md"),
            content: "步骤一\n步骤二".to_string(),
        };
        assert_eq!(
            render_plan_snapshot(&plan),
            "Current Plan\n/tmp/session-plan.md\n\n步骤一\n步骤二"
        );
    }

    // ── (Task 3) startup trust gate ───────────────────────────────────────
    //
    // The mount itself (`mount_trust_dialog`) can't be driven headless (no TTY
    // — same caveat documented on `run_tui_session` / `mount_bypass_dialog`),
    // so the gate DECISION is tested here via the store seam
    // (`trust_gate_should_prompt`, against a real `migrations::global_config`
    // temp config). The dialog's pure key→outcome map (Accept/Decline/Esc) is
    // covered by `tui::startup_trust`'s own unit tests; `apps/cli` does not
    // depend on `crossterm`, so the gate's branch logic is exercised here at
    // the predicate seam — mirroring how the bypass gate is covered (pure
    // predicate, thin I/O wrapper excluded).

    use std::path::PathBuf;

    /// An un-trusted cwd ⇒ the gate WOULD mount the dialog
    /// (`trust_gate_should_prompt == true`); persisting (the Accept path)
    /// makes a subsequent `check_` true and the gate no longer re-prompts
    /// (continue path / store marked).
    #[test]
    fn untrusted_cwd_prompts_then_accept_marks_and_continues() {
        let tmp = tempfile::tempdir().unwrap();
        let config_path = tmp.path().join(".lingxi.json");
        let cwd = tmp.path().join("project");
        std::fs::create_dir_all(&cwd).unwrap();

        // Un-trusted ⇒ dialog shown.
        assert!(
            trust_gate_should_prompt(&cwd, Some(config_path.as_path())),
            "un-trusted cwd must mount the trust dialog"
        );

        // Accept persists ⇒ subsequent check is true (and the gate would NOT
        // re-prompt) — the "continue, store marked" path.
        migrations::global_config::mark_trust_dialog_accepted(&config_path, &cwd).unwrap();
        assert!(
            migrations::global_config::check_has_trust_dialog_accepted(&config_path, &cwd),
            "accept must persist trust"
        );
        assert!(
            !trust_gate_should_prompt(&cwd, Some(config_path.as_path())),
            "after accept the gate must not re-prompt"
        );
    }

    #[test]
    fn relocated_workspace_does_not_inherit_launch_directory_trust() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("global.json");
        let launch = tmp.path().join("launch");
        let relocated = tmp.path().join("relocated");
        std::fs::create_dir_all(&launch).unwrap();
        std::fs::create_dir_all(&relocated).unwrap();
        migrations::global_config::mark_trust_dialog_accepted(&config, &launch).unwrap();
        assert!(!trust_gate_should_prompt(&launch, Some(&config)));
        assert!(trust_gate_should_prompt(&relocated, Some(&config)));
    }

    /// A trusted cwd ⇒ NO dialog (straight to the main screen / session).
    #[test]
    fn trusted_cwd_shows_no_dialog() {
        let tmp = tempfile::tempdir().unwrap();
        let config_path = tmp.path().join(".lingxi.json");
        let cwd = tmp.path().join("project");
        std::fs::create_dir_all(&cwd).unwrap();
        // Pre-trust the cwd.
        migrations::global_config::mark_trust_dialog_accepted(&config_path, &cwd).unwrap();
        assert!(
            !trust_gate_should_prompt(&cwd, Some(config_path.as_path())),
            "trusted cwd must NOT mount the trust dialog"
        );
    }

    /// An ancestor-trusted cwd ⇒ NO dialog (parent-walk; trusting a parent
    /// trusts children — `checkHasTrustDialogAccepted`).
    #[test]
    fn ancestor_trusted_cwd_shows_no_dialog() {
        let tmp = tempfile::tempdir().unwrap();
        let config_path = tmp.path().join(".lingxi.json");
        let parent = tmp.path().join("workspace");
        let child = parent.join("sub").join("project");
        std::fs::create_dir_all(&child).unwrap();
        // Trust the PARENT only.
        migrations::global_config::mark_trust_dialog_accepted(&config_path, &parent).unwrap();
        assert!(
            !trust_gate_should_prompt(&child, Some(config_path.as_path())),
            "ancestor-trusted cwd must NOT mount the trust dialog (parent-walk)"
        );
    }

    /// No global config path (no-home degrade) ⇒ NO dialog, proceed as today.
    #[test]
    fn no_config_path_shows_no_dialog() {
        let cwd = PathBuf::from("/some/untracked/dir");
        assert!(
            !trust_gate_should_prompt(&cwd, None),
            "no config path must proceed without a dialog (degrade)"
        );
    }

    // ---- companyAnnouncements startup-banner wiring (CC `LVs`/`oip()`) ----

    /// A configured non-empty array with an org name renders one dim
    /// `SystemText` block: `Message from <org>:` directly above the body.
    #[test]
    fn announcement_message_joins_org_prefix_above_body() {
        use lingxi_core::settings::company_announcements::{
            startup_announcement_with, AnnouncementMemo,
        };
        let memo = AnnouncementMemo::new();
        let a = vec!["".to_string(), "heads up".to_string()];
        // num_startups == 1 → deterministic FIRST non-empty entry.
        let sa = startup_announcement_with(&memo, Some(&a), 1, Some("Acme")).unwrap();
        match announcement_message(sa) {
            tui::RenderedMessage::SystemText { body, is_error, .. } => {
                assert_eq!(body, "Message from Acme:\nheads up");
                assert!(!is_error, "startup announcement is not an error line");
            }
            other => panic!("expected SystemText, got {other:?}"),
        }
    }

    /// No org name → the body alone (no `Message from …:` prefix).
    #[test]
    fn announcement_message_body_only_without_org() {
        use lingxi_core::settings::company_announcements::{
            startup_announcement_with, AnnouncementMemo,
        };
        let memo = AnnouncementMemo::new();
        let a = vec!["solo note".to_string()];
        let sa = startup_announcement_with(&memo, Some(&a), 1, None).unwrap();
        match announcement_message(sa) {
            tui::RenderedMessage::SystemText { body, .. } => assert_eq!(body, "solo note"),
            other => panic!("expected SystemText, got {other:?}"),
        }
    }

    /// `read_startup_config_from` extracts `numStartups` +
    /// `oauthAccount.organizationName`, tolerating absent/typed-wrong keys.
    #[test]
    fn read_startup_config_extracts_num_startups_and_org() {
        let map = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(
            r#"{"numStartups":7,"oauthAccount":{"organizationName":"Acme","id":"x"}}"#,
        )
        .unwrap();
        assert_eq!(
            read_startup_config_from(&map),
            (7, Some("Acme".to_string()))
        );

        // Missing numStartups → 0; missing oauthAccount → no org.
        let empty = serde_json::Map::new();
        assert_eq!(read_startup_config_from(&empty), (0, None));

        // oauthAccount present but no organizationName → num only, no org.
        let no_org = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(
            r#"{"numStartups":3,"oauthAccount":{"id":"x"}}"#,
        )
        .unwrap();
        assert_eq!(read_startup_config_from(&no_org), (3, None));
    }

    #[test]
    fn agent_status_filter_covers_every_agent_task_type() {
        assert!(is_agent_task_type("local_agent"));
        assert!(is_agent_task_type("remote_agent"));
        assert!(is_agent_task_type("in_process_teammate"));
        assert!(!is_agent_task_type("local_bash"));
        assert!(!is_agent_task_type("local_workflow"));
    }
}
