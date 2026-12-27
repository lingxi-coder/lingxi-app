//! `lingxi-cli __bg-run <short>` — the hidden background-agent **worker**
//! and PTY supervisor.
//!
//! This is the detached process the daemon supervisor spawns (never
//! user-facing) to host a `--bg` job:
//!
//! 1. Reads `state.json` plus the owner-only, versioned `launch.json`.
//!    A missing or already-terminal job is a no-op (exit 0) — the supervisor's
//!    at-least-once spawn is idempotent this way.
//! 2. Starts the authenticated protocol-v2 attach endpoint and spawns the
//!    hidden `__bg-pty-session` child in a real PTY/ConPTY.
//! 3. Supervises byte input, resize, detach/re-attach, process-tree shutdown,
//!    output drain, and the PID-reuse-safe `pty.json` record. The child owns the
//!    live [`SessionRegistration`] and mounts the ordinary interactive TUI;
//!    becoming idle does not end the worker.
//! 4. Rewrites `state.json` to the terminal state only when that TUI exits — `"done"`
//!    on success, `"failed"` on error — via
//!    [`agents_registry::update_job_state`], which preserves the pinned key
//!    order and clears `workerPid`.
//!
//! The actual supervisor is injected behind the [`run_worker_core`] `execute`
//! seam (exactly like `daemon.rs` injects `sleep`/`WorkerSpawner`), so a unit
//! test drives the `working → done`/`failed` transition with a stubbed executor
//! and NO live LLM.
//!
//! The supervisor spawns this worker with the `LINGXI_*` background-session
//! environment ([`crate::commands::daemon`]'s `bg_worker_env`), so the child
//! receives the `# Background Session` prompt section and `/stop` resolves the
//! job. A vanished worker is failed closed to avoid duplicate side effects.
//!
//! The worker also owns an authenticated live attach socket when the daemon
//! provides `LINGXI_BG_ATTACH_*` env. `agents attach` connects to that endpoint
//! while the worker is still running, avoiding a second `--resume` JSONL writer.
//! Every byte except Ctrl-Z reaches the child unchanged; Ctrl-Z only detaches.

use crate::agents_registry::{self, SessionRegistration};
use crate::background_launch::{BackgroundLaunchKind, BackgroundLaunchSpec};
use crate::exit_codes;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// `__bg-run` subcommand args: the 8-hex job short id to execute.
#[derive(Debug, Clone, clap::Args)]
pub struct Cli {
    /// The `jobs/<short>/` id whose persisted job this worker executes.
    pub short: String,
}

/// Hidden interactive child launched inside the worker-owned PTY.
#[derive(Debug, Clone, clap::Args)]
pub struct PtySessionCli {
    /// The `jobs/<short>/launch.json` context to mount.
    pub short: String,
}

/// Durable job identity passed to the injected PTY supervisor.
#[derive(Debug, Clone)]
pub struct JobSpec {
    /// The job short id (`jobs/<short>/`).
    pub short: String,
    /// Complete owner-only launch context. This is the sole source for prompt,
    /// cwd, resume/fork transcript, runtime flags, and child environment.
    pub launch: BackgroundLaunchSpec,
}

#[derive(Debug, Clone)]
struct BoundWorkerIdentity {
    pid: i32,
    proc_start: String,
    generation: String,
}

fn claimed_identity_from_env() -> Result<Option<(String, String)>, String> {
    let generation = std::env::var(crate::commands::respawn::BG_WORKER_GENERATION_ENV).ok();
    let claim = std::env::var(crate::commands::respawn::BG_WORKER_CLAIM_TOKEN_ENV).ok();
    match (generation, claim) {
        (Some(generation), Some(claim)) if !generation.is_empty() && !claim.is_empty() => {
            Ok(Some((generation, claim)))
        }
        (None, None) => Ok(None),
        _ => Err("background worker launch claim is incomplete".to_string()),
    }
}

fn fail_bound_job(
    config_home: &Path,
    short: &str,
    bound_identity: Option<&BoundWorkerIdentity>,
    detail: &str,
) {
    let result = match bound_identity {
        Some(bound) => crate::agents_registry::patch_job_state_if_matches(
            config_home,
            short,
            crate::agents_registry::JobStateMatch {
                state: "working",
                phase: Some(crate::commands::respawn::PHASE_RUNNING),
                worker_pid: Some(bound.pid),
                worker_proc_start: Some(bound.proc_start.as_str()),
                worker_generation: Some(bound.generation.as_str()),
                claim_token: None,
                claim_owner: None,
                claim_created_at: None,
                claim_lease_ms: None,
            },
            crate::agents_registry::JobStatePatch {
                state: Some("failed"),
                tempo: None,
                cwd: None,
                detail: Some(Some(detail)),
                worker_pid: Some(None),
                worker_proc_start: Some(None),
                phase: Some(None),
                worker_generation: Some(None),
                claim_token: Some(None),
                claim_owner: Some(None),
                claim_created_at: Some(None),
                claim_lease_ms: Some(None),
            },
        )
        .map(|_| ()),
        None => crate::agents_registry::update_job_state_with_detail(
            config_home,
            short,
            "failed",
            None,
            detail,
        ),
    };
    if let Err(error) = result {
        tracing::warn!("lingxi-cli __bg-run: could not persist failure state: {error}");
    }
}

fn bind_claimed_worker(
    config_home: &Path,
    short: &str,
    claimed_generation: &str,
    claim_token: &str,
) -> Result<Option<BoundWorkerIdentity>, String> {
    let pid = i32::try_from(std::process::id()).unwrap_or(i32::MAX);
    let proc_start = crate::daemon_roster::read_proc_start(pid)
        .ok_or_else(|| "could not establish a PID-reuse-safe worker identity".to_string())?;
    let bound = crate::agents_registry::patch_job_state_if_matches(
        config_home,
        short,
        crate::agents_registry::JobStateMatch {
            state: "working",
            phase: Some(crate::commands::respawn::PHASE_LAUNCHING),
            worker_pid: None,
            worker_proc_start: None,
            worker_generation: Some(claimed_generation),
            claim_token: Some(claim_token),
            claim_owner: Some(crate::commands::respawn::CLAIM_OWNER_LAUNCH),
            claim_created_at: None,
            claim_lease_ms: Some(crate::commands::respawn::CLAIM_LEASE_MS),
        },
        crate::agents_registry::JobStatePatch {
            state: Some("working"),
            tempo: None,
            cwd: None,
            detail: Some(None),
            worker_pid: Some(Some(pid)),
            worker_proc_start: Some(Some(proc_start.as_str())),
            phase: Some(Some(crate::commands::respawn::PHASE_RUNNING)),
            worker_generation: Some(Some(claimed_generation)),
            claim_token: Some(None),
            claim_owner: Some(None),
            claim_created_at: Some(None),
            claim_lease_ms: Some(None),
        },
    )
    .map_err(|error| error.to_string())?;
    if !bound {
        return Ok(None);
    }
    Ok(Some(BoundWorkerIdentity {
        pid,
        proc_start,
        generation: claimed_generation.to_string(),
    }))
}

/// Root-confined recent-output writer for one background job.
///
/// The normal path appends cheaply. Once the file reaches its hard bound, it
/// atomically replaces it with a smaller recent tail plus the newest chunk,
/// leaving headroom so compaction is not paid on every subsequent write.
struct RetainedOutputLog {
    home: PathBuf,
    relative: PathBuf,
    observed_len: Option<u64>,
}

impl RetainedOutputLog {
    fn new(home: PathBuf, relative: PathBuf) -> Self {
        Self {
            home,
            relative,
            observed_len: None,
        }
    }

    fn append(&mut self, bytes: &[u8]) -> Result<(), lingxi_core::host::FsError> {
        self.append_with_limits(
            bytes,
            crate::background_launch::OUTPUT_LOG_MAX_BYTES,
            crate::background_launch::OUTPUT_LOG_RETAIN_BYTES,
        )
    }

    fn append_with_limits(
        &mut self,
        bytes: &[u8],
        max_bytes: u64,
        retain_bytes: u64,
    ) -> Result<(), lingxi_core::host::FsError> {
        if bytes.is_empty() {
            return Ok(());
        }

        let max_bytes = usize::try_from(max_bytes).unwrap_or(usize::MAX);
        let retain_bytes = usize::try_from(retain_bytes)
            .unwrap_or(usize::MAX)
            .min(max_bytes);
        if max_bytes == 0 {
            return lingxi_core::host::rooted_fs::atomic_write(
                &self.home,
                &self.relative,
                &[],
                lingxi_core::host::rooted_fs::AtomicWriteOptions::default(),
            );
        }

        let observed_len = match self.observed_len {
            Some(len) => len,
            None => match lingxi_core::host::rooted_fs::read_tail_bytes(
                &self.home,
                &self.relative,
                u64::try_from(max_bytes.saturating_add(1)).unwrap_or(u64::MAX),
            ) {
                Ok(existing) => u64::try_from(existing.len()).unwrap_or(u64::MAX),
                Err(lingxi_core::host::FsError::NotFound(_)) => 0,
                Err(error) => return Err(error),
            },
        };
        let incoming_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if observed_len.saturating_add(incoming_len) <= u64::try_from(max_bytes).unwrap_or(u64::MAX)
        {
            lingxi_core::host::rooted_fs::append_file_bytes(&self.home, &self.relative, bytes)?;
            self.observed_len = Some(observed_len.saturating_add(incoming_len));
            return Ok(());
        }

        let mut retained = if bytes.len() >= max_bytes {
            bytes[bytes.len() - max_bytes..].to_vec()
        } else {
            let prior_budget = retain_bytes.saturating_sub(bytes.len());
            let mut prior = if prior_budget == 0 {
                Vec::new()
            } else {
                match lingxi_core::host::rooted_fs::read_tail_bytes(
                    &self.home,
                    &self.relative,
                    u64::try_from(prior_budget).unwrap_or(u64::MAX),
                ) {
                    Ok(prior) => prior,
                    Err(lingxi_core::host::FsError::NotFound(_)) => Vec::new(),
                    Err(error) => return Err(error),
                }
            };
            prior.extend_from_slice(bytes);
            prior
        };
        if retained.len() > max_bytes {
            retained = retained.split_off(retained.len() - max_bytes);
        }
        lingxi_core::host::rooted_fs::atomic_write(
            &self.home,
            &self.relative,
            &retained,
            lingxi_core::host::rooted_fs::AtomicWriteOptions::default(),
        )?;
        self.observed_len = Some(u64::try_from(retained.len()).unwrap_or(u64::MAX));
        Ok(())
    }
}

// The PTY normally reads 8 KiB at a time. Enforce a separate limit here so a
// different backend or a split detach marker cannot enlarge the write queue.
const LOG_CHUNK_BYTES: usize = 16 * 1024;
const LOG_QUEUE_SLOTS: usize = 32;
const LOG_BATCH_BYTES: usize = 64 * 1024;

async fn pump_output(
    mut stdout: tokio::sync::mpsc::Receiver<Vec<u8>>,
    mut stop_reading: tokio::sync::oneshot::Receiver<()>,
    token: &str,
    mut deliver: impl FnMut(&[u8], usize),
    mut append: impl FnMut(&[u8]) + Send + 'static,
) {
    let (log, mut pending) = tokio::sync::mpsc::channel::<Box<[u8]>>(LOG_QUEUE_SLOTS);
    // A single blocking writer retains ordering and coalesces bursts without
    // an extra timer or a separate blocking job for each small PTY chunk.
    let writer = tokio::task::spawn_blocking(move || {
        let mut batch = Vec::with_capacity(LOG_BATCH_BYTES);
        while let Some(first) = pending.blocking_recv() {
            batch.clear();
            batch.extend_from_slice(&first);
            while batch.len() <= LOG_BATCH_BYTES - LOG_CHUNK_BYTES {
                let Ok(chunk) = pending.try_recv() else { break };
                batch.extend_from_slice(&chunk);
            }
            append(&batch);
        }
    });

    let mut filter = tui_core::background_detach::DetachRequestFilter::new(token);
    let mut closing = false;
    loop {
        let input = tokio::select! {
            biased;
            _ = &mut stop_reading, if !closing => {
                // The child exited but an inherited PTY handle remains open.
                // Stop admission, then drain every chunk already accepted.
                stdout.close();
                closing = true;
                continue;
            }
            bytes = stdout.recv() => bytes,
        };
        let (output, detaches) = match input {
            Some(bytes) => filter.push(&bytes),
            None => {
                let tail = filter.finish();
                if !tail.is_empty() {
                    deliver(&tail, 0);
                    let _ = log.send(tail.into_boxed_slice()).await;
                }
                break;
            }
        };
        deliver(&output, detaches);
        if output.is_empty() {
            continue;
        }
        if output.len() <= LOG_CHUNK_BYTES {
            let _ = log.send(output.into_boxed_slice()).await;
        } else {
            for chunk in output.chunks(LOG_CHUNK_BYTES) {
                if log.send(chunk.into()).await.is_err() {
                    break;
                }
            }
        }
    }
    drop(log);
    if let Err(error) = writer.await {
        tracing::warn!("lingxi-cli __bg-run: output log writer stopped: {error}");
    }
}

/// Production entrypoint: resolve the shared config home and drive
/// [`run_worker_core`] with the real PTY supervisor.
pub async fn run(cli: &Cli) -> i32 {
    let config_home = crate::run::daemon_runtime_dir();
    let exec_home = config_home.clone();
    run_worker_core(&config_home, &cli.short, move |spec| {
        execute_job(exec_home, spec)
    })
    .await
}

/// Testable worker core: the `execute` seam stands in for the real
/// `build_runtime` → `run_turn` execution so a unit test can assert the
/// `working → done`/`failed` state transition deterministically.
///
/// Returns the process exit code (always [`exit_codes::SUCCESS`]: a failed
/// TURN is reported by writing `state:"failed"` to the job, not by a non-zero
/// worker exit — the worker's job is to record the outcome, and a non-zero
/// exit would only confuse the supervisor's liveness reaping).
pub async fn run_worker_core<F, Fut>(config_home: &Path, short: &str, execute: F) -> i32
where
    F: FnOnce(JobSpec) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    // 1. Recover the durable job. Missing/terminal ⇒ nothing to do.
    let Some(job) = agents_registry::read_job(config_home, short) else {
        return exit_codes::SUCCESS;
    };
    if agents_registry::job_is_terminal(&job) {
        return exit_codes::SUCCESS;
    }
    let bound_identity = match claimed_identity_from_env() {
        Ok(Some((generation, claim_token))) => {
            match bind_claimed_worker(config_home, short, &generation, &claim_token) {
                Ok(Some(bound)) => Some(bound),
                Ok(None) => return exit_codes::SUCCESS,
                Err(error) => {
                    // No claim was acquired. Let the daemon recover the
                    // launch lease without overwriting a newer generation.
                    tracing::warn!("lingxi-cli __bg-run: could not bind worker: {error}");
                    return exit_codes::SUCCESS;
                }
            }
        }
        #[cfg(test)]
        Ok(None)
            if job.worker_pid.is_none()
                && job.worker_generation.is_none()
                && job.claim_token.is_none() =>
        {
            None
        }
        Ok(None) => {
            tracing::warn!("lingxi-cli __bg-run: background worker launch claim is missing");
            return exit_codes::SUCCESS;
        }
        Err(error) => {
            tracing::warn!("lingxi-cli __bg-run: {error}");
            return exit_codes::SUCCESS;
        }
    };
    let launch = match crate::background_launch::read_launch_spec(config_home, short) {
        Ok(launch) => launch,
        Err(error) => {
            fail_bound_job(
                config_home,
                short,
                bound_identity.as_ref(),
                &format!("could not load background launch context: {error}"),
            );
            return exit_codes::SUCCESS;
        }
    };
    // The launch record remains authoritative after a cwd change; preserve
    // the previous worker-start reconciliation of the visible job row.
    let _ = crate::background_launch::reconcile_job_cwd_from_launch_spec(config_home, short);
    let spec = JobSpec {
        short: short.to_string(),
        launch,
    };

    // The PTY child owns the live SessionRegistration. Registering this parent
    // too creates duplicate fleet rows and masks the TUI's idle/waiting state
    // with the supervisor's unconditional `busy` state.
    let outcome = execute(spec).await;
    let new_state = if outcome.is_ok() { "done" } else { "failed" };
    let terminalized = match bound_identity.as_ref() {
        Some(bound) => crate::agents_registry::patch_job_state_if_matches(
            config_home,
            short,
            crate::agents_registry::JobStateMatch {
                state: "working",
                phase: Some(crate::commands::respawn::PHASE_RUNNING),
                worker_pid: Some(bound.pid),
                worker_proc_start: Some(bound.proc_start.as_str()),
                worker_generation: Some(bound.generation.as_str()),
                claim_token: None,
                claim_owner: None,
                claim_created_at: None,
                claim_lease_ms: None,
            },
            crate::agents_registry::JobStatePatch {
                state: Some(new_state),
                tempo: None,
                cwd: None,
                detail: None,
                worker_pid: Some(None),
                worker_proc_start: Some(None),
                phase: Some(None),
                worker_generation: Some(None),
                claim_token: Some(None),
                claim_owner: Some(None),
                claim_created_at: Some(None),
                claim_lease_ms: Some(None),
            },
        ),
        None => {
            agents_registry::update_job_state(config_home, short, new_state, None).map(|_| true)
        }
    };
    match terminalized {
        Ok(true) => {}
        Ok(false) => tracing::warn!(
            "lingxi-cli __bg-run: terminal job state changed concurrently for {short}"
        ),
        Err(error) => {
            tracing::warn!("lingxi-cli __bg-run: could not persist terminal job state: {error}")
        }
    }

    exit_codes::SUCCESS
}

/// Spawn the normal CLI TUI in a real PTY and supervise its raw I/O for the
/// lifetime of the background job. The child remains mounted while idle; an
/// attach-client disconnect only removes a controller and never ends it.
async fn execute_job(config_home: PathBuf, job: JobSpec) -> Result<(), String> {
    let launch = job.launch;
    if !launch.preflight_approved {
        return Err("background launch preflight was not approved".to_string());
    }

    let attach_hub = crate::bg_attach::AttachHub::start_from_env()
        .map_err(|e| format!("could not start live attach endpoint: {e}"))?
        .ok_or_else(|| {
            "background worker is missing its protocol-v2 attach endpoint".to_string()
        })?;
    let cwd = nonempty_path(&launch.cwd)?;
    let executable = std::env::current_exe()
        .map_err(|e| format!("could not resolve current executable: {e}"))?;
    let program = executable.to_string_lossy().into_owned();
    let args = vec!["__bg-pty-session".to_string(), job.short.clone()];
    // The launch spec is the complete, allowlisted child environment. Never
    // inherit the daemon environment here: it can contain credentials or
    // per-process state intentionally excluded during dispatch.
    let mut env: HashMap<String, String> = launch
        .env
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    env.insert("LINGXI_BG_PTY_CHILD".to_string(), "1".to_string());
    let detach_token = uuid::Uuid::new_v4().simple().to_string();
    env.insert(
        tui_core::background_detach::DETACH_TOKEN_ENV.to_string(),
        detach_token.clone(),
    );
    let mut pty_size = platform_pty::TerminalSize {
        rows: launch.terminal.rows.max(1),
        cols: launch.terminal.cols.max(1),
    };
    let spawned =
        platform_pty::spawn_pty_process(&program, &args, &cwd, &env, &None, pty_size, &[])
            .await
            .map_err(|e| format!("could not spawn background PTY child: {e}"))?;

    let child_pid = spawned
        .session
        .process_id()
        .ok_or_else(|| "background PTY backend did not expose a child pid".to_string())?;
    let child_proc_start = i32::try_from(child_pid)
        .ok()
        .and_then(crate::daemon_roster::read_proc_start)
        .ok_or_else(|| {
            spawned.session.terminate();
            "could not establish a PID-reuse-safe background PTY identity".to_string()
        })?;
    let runtime_record = crate::background_launch::BackgroundPtyRuntime {
        schema_version: 1,
        short: job.short.clone(),
        worker_pid: i32::try_from(std::process::id()).unwrap_or(i32::MAX),
        child_pid,
        child_proc_start: Some(child_proc_start),
        process_group_id: spawned.session.process_group_id(),
    };
    if let Err(error) =
        crate::background_launch::write_pty_runtime(&config_home, &job.short, &runtime_record)
    {
        spawned.session.terminate();
        return Err(format!(
            "could not persist background PTY runtime identity: {error}"
        ));
    }
    let _runtime_record_guard = PtyRuntimeRecordGuard {
        config_home: config_home.clone(),
        short: job.short.clone(),
    };

    let platform_pty::SpawnedProcess {
        session,
        stdout_rx,
        stderr_rx: _stderr_rx,
        mut exit_rx,
    } = spawned;
    attach_hub.ready();
    let output_hub = attach_hub.clone();
    let output_log_relative = PathBuf::from("jobs")
        .join(&job.short)
        .join(crate::background_launch::OUTPUT_LOG_FILE);
    let mut output_log = RetainedOutputLog::new(config_home.clone(), output_log_relative);
    let (stop_reading, stop_rx) = tokio::sync::oneshot::channel();
    let mut output_task = tokio::spawn(async move {
        let mut log_warning_emitted = false;
        pump_output(
            stdout_rx,
            stop_rx,
            &detach_token,
            move |output, detaches| {
                if !output.is_empty() {
                    output_hub.broadcast(output);
                }
                for _ in 0..detaches {
                    output_hub.detach_controller();
                }
            },
            move |bytes| {
                if let Err(error) = output_log.append(bytes) {
                    if !log_warning_emitted {
                        tracing::warn!(
                            "lingxi-cli __bg-run: could not persist terminal output log: {error}"
                        );
                        log_warning_emitted = true;
                    }
                }
            },
        )
        .await;
    });
    let mut input_rx = attach_hub.take_input_rx();
    let mut shutdown = Box::pin(shutdown_signal());
    let result: Result<i32, String> = loop {
        tokio::select! {
            code = &mut exit_rx => break Ok(code.unwrap_or(-1)),
            () = &mut shutdown => {
                let _ = session.signal(platform_pty::ProcessSignal::Terminate);
                let code = match tokio::time::timeout(
                    std::time::Duration::from_secs(2),
                    &mut exit_rx,
                ).await {
                    Ok(Ok(code)) => code,
                    _ => {
                        let _ = session.signal(platform_pty::ProcessSignal::Kill);
                        session.wait().await
                    }
                };
                break Ok(code);
            }
            input = recv_attach_input(&mut input_rx), if input_rx.is_some() => {
                match input {
                    Some(crate::bg_attach::AttachInput::Bytes(bytes)) => {
                        if let Err(error) = session.write(bytes).await {
                            break Err(error.to_string());
                        }
                    }
                    Some(crate::bg_attach::AttachInput::Resize { cols, rows })
                        if cols > 0 && rows > 0 => {
                            let requested = platform_pty::TerminalSize { rows, cols };
                            // portable-pty/ConPTY may coalesce an unchanged size.
                            // Force a neighboring size first so reconnect always
                            // delivers a real resize and the TUI fully repaints.
                            if requested == pty_size {
                                let neighbor = neighboring_size(requested);
                                if let Err(error) = session.resize(neighbor) {
                                    break Err(format!("could not nudge background PTY: {error}"));
                                }
                            }
                            if let Err(error) = session.resize(requested) {
                                break Err(format!("could not resize background PTY: {error}"));
                            }
                            pty_size = requested;
                    }
                    Some(crate::bg_attach::AttachInput::Detach)
                    | Some(crate::bg_attach::AttachInput::ClientDetached) => {}
                    Some(crate::bg_attach::AttachInput::Resize { .. }) => {}
                    None => input_rx = None,
                }
            }
        }
    };

    if result.is_err() {
        session.terminate();
    }

    // Bound the wait for EOF on a PTY still held by another process. Never
    // abort a pending queue send or discard a split marker's non-control tail.
    let drained =
        match tokio::time::timeout(std::time::Duration::from_secs(2), &mut output_task).await {
            Ok(done) => done,
            Err(_) => {
                let _ = stop_reading.send(());
                output_task.await
            }
        };
    attach_hub.exit(result.as_ref().copied().unwrap_or(-1));
    let exit_code = result?;
    drained.map_err(|e| format!("background PTY output task failed: {e}"))?;
    if exit_code == 0 {
        Ok(())
    } else {
        Err(format!(
            "background PTY child exited with status {exit_code}"
        ))
    }
}

struct PtyRuntimeRecordGuard {
    config_home: PathBuf,
    short: String,
}

impl Drop for PtyRuntimeRecordGuard {
    fn drop(&mut self) {
        crate::background_launch::remove_pty_runtime(&self.config_home, &self.short);
    }
}

fn neighboring_size(size: platform_pty::TerminalSize) -> platform_pty::TerminalSize {
    let cols = if size.cols > 1 {
        size.cols - 1
    } else {
        size.cols.saturating_add(1).max(1)
    };
    platform_pty::TerminalSize { cols, ..size }
}

async fn recv_attach_input(
    receiver: &mut Option<tokio::sync::mpsc::Receiver<crate::bg_attach::AttachInput>>,
) -> Option<crate::bg_attach::AttachInput> {
    match receiver.as_mut() {
        Some(receiver) => receiver.recv().await,
        None => std::future::pending().await,
    }
}

fn nonempty_path(value: &str) -> Result<PathBuf, String> {
    if value.trim().is_empty() {
        std::env::current_dir().map_err(|e| format!("could not resolve job cwd: {e}"))
    } else {
        Ok(PathBuf::from(value))
    }
}

#[cfg(unix)]
async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut terminate = signal(SignalKind::terminate()).expect("install SIGTERM handler");
    let mut interrupt = signal(SignalKind::interrupt()).expect("install SIGINT handler");
    let mut hangup = signal(SignalKind::hangup()).expect("install SIGHUP handler");
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
        _ = hangup.recv() => {}
    }
}

#[cfg(not(unix))]
async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

/// Run the hidden child within the worker-owned PTY. This is the sole owner of
/// the live background registration and the normal interactive TUI runtime.
pub async fn run_pty_session(cli: &PtySessionCli) -> i32 {
    let config_home = crate::run::daemon_runtime_dir();
    let launch = match crate::background_launch::read_launch_spec(&config_home, &cli.short) {
        Ok(spec) => spec,
        Err(e) => {
            eprintln!("lingxi-cli: could not load background launch spec: {e}");
            return exit_codes::RUNTIME_ERROR;
        }
    };
    if !launch.preflight_approved {
        eprintln!("lingxi-cli: background launch preflight was not approved");
        return exit_codes::RUNTIME_ERROR;
    }
    if let Err(e) = std::env::set_current_dir(&launch.cwd) {
        eprintln!(
            "lingxi-cli: could not enter background cwd {}: {e}",
            launch.cwd
        );
        return exit_codes::RUNTIME_ERROR;
    }
    let session_id = match uuid::Uuid::parse_str(&launch.session_id) {
        Ok(session_id) => session_id,
        Err(e) => {
            eprintln!("lingxi-cli: invalid background session id: {e}");
            return exit_codes::RUNTIME_ERROR;
        }
    };
    let mut argv = launch.tui_argv();
    // Resolve session-scoped downloads in the process that owns the TUI
    // lifetime. The guard keeps plugin archives alive until this child exits.
    let _startup_resources = match crate::startup_resources::prepare(&mut argv).await {
        Ok(guard) => guard,
        Err(e) => {
            eprintln!("lingxi-cli: background startup resource setup failed: {e}");
            return exit_codes::RUNTIME_ERROR;
        }
    };
    let name = launch.options.name.clone().or_else(|| {
        agents_registry::read_job(&config_home, &cli.short).and_then(|job| job.name.or(job.intent))
    });
    let registration = Arc::new(SessionRegistration::register_bg(
        &config_home,
        Some(&launch.session_id),
        name.as_deref(),
        &cli.short,
    ));
    registration.update_status("idle", None);

    let initial_prompt = launch.initial_prompt.clone().filter(|prompt| {
        prompt
            .string_at("")
            .is_some_and(|text| !text.trim().is_empty())
    });
    let outcome = match launch.launch {
        BackgroundLaunchKind::Fresh => {
            let tui_build =
                match crate::init::build_runtime_for_tui_inner(&argv, Some(session_id)).await {
                    Ok(tui_build) => tui_build,
                    Err(e) => {
                        eprintln!("lingxi-cli: background TUI init failed: {e}");
                        registration.deregister();
                        return exit_codes::RUNTIME_ERROR;
                    }
                };
            if let Err(error) = crate::shell_handoff::restore_destination(
                &config_home,
                &cli.short,
                tui_build.runtime.task_registry.as_ref(),
                &launch.shell_handoff,
            )
            .await
            {
                eprintln!("lingxi-cli: shell handoff restore failed: {error}");
                registration.deregister();
                return exit_codes::RUNTIME_ERROR;
            }
            crate::mode::run_ratatui_with_initial_state(
                tui_build,
                Some(registration.clone()),
                Vec::new(),
                initial_prompt,
                launch.handoff.clone(),
                None,
                Vec::new(),
            )
            .await
        }
        BackgroundLaunchKind::Resume | BackgroundLaunchKind::Fork => {
            let messages = match load_exact_transcript(&config_home, &launch).await {
                Ok(messages) => messages,
                Err(e) => {
                    eprintln!("lingxi-cli: could not resume background session: {e}");
                    registration.deregister();
                    return exit_codes::RUNTIME_ERROR;
                }
            };
            crate::run::mount_background_resumed_tui(
                &argv,
                session_id,
                messages,
                registration.clone(),
                initial_prompt,
                launch.handoff.clone(),
                &launch,
            )
            .await
        }
    };
    let code = crate::run::drive_background_tui_switch_loop(
        &argv,
        outcome,
        Some(session_id),
        registration.clone(),
        launch.options.preserve_admitted_context,
    )
    .await;
    registration.deregister();
    code
}

async fn load_exact_transcript(
    config_home: &Path,
    launch: &BackgroundLaunchSpec,
) -> Result<Vec<session::jsonl::JsonlMessage>, String> {
    let canonical_path = validate_exact_transcript_path(config_home, launch)?;
    let id = uuid::Uuid::parse_str(&launch.session_id).map_err(|error| error.to_string())?;
    let source = if let Some(receipt) = launch.published_source.as_ref() {
        receipt
            .recover(config_home, id, &canonical_path)
            .map_err(|error| error.to_string())?
            .content
    } else {
        crate::init::read_pinned_cli_resume_source(config_home, &canonical_path)
            .map_err(|error| error.to_string())?
            .0
    };
    let profile =
        session::JsonlWriter::fixed_session_profile_from_source(&source, &id.to_string())?;
    if crate::background_launch::BackgroundSessionProfile::from(profile) != launch.session_profile {
        return Err("captured session profile changed before resume".into());
    }
    let loaded =
        session::jsonl::loader::route_captured_session_source(&canonical_path, id, &source)
            .map_err(|error| error.to_string())?;
    let (chain, _) = session::jsonl::build_conversation_chain(&loaded, &launch.session_id);
    if chain.is_empty()
        && !crate::init::is_valid_anchored_empty_source(&canonical_path, id, &source, &loaded)
    {
        Err("transcript contains no resumable conversation".to_string())
    } else {
        Ok(chain)
    }
}

fn validate_exact_transcript_path(
    config_home: &Path,
    launch: &BackgroundLaunchSpec,
) -> Result<PathBuf, String> {
    let id = uuid::Uuid::parse_str(&launch.session_id).map_err(|error| error.to_string())?;
    crate::init::validate_exact_tui_resume_path(config_home, id, Path::new(&launch.transcript_path))
        .map_err(|error| format!("transcript path does not match the recorded session: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents_registry::{read_job, write_job_state, JobStateWrite};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn tmpdir() -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut p = std::env::temp_dir();
        p.push(format!("lingxi-bgworker-test-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn seed_job(home: &Path, short: &str, prompt: &str) {
        let respawn: Vec<String> = Vec::new();
        let cwd = home.display().to_string();
        let job = JobStateWrite {
            state: "working",
            tempo: Some("active"),
            name: None,
            session_id: Some("11111111-1111-1111-1111-111111111111"),
            cwd: Some(&cwd),
            origin_cwd: Some(&cwd),
            created_at: Some("2026-07-04T00:00:00.000Z"),
            intent: Some("do the thing"),
            display_intent: None,
            template: Some("bg"),
            respawn_flags: &respawn,
            in_flight: None,
            backend: Some("daemon"),
            // Public fleet state deliberately excludes the raw prompt.
            initial_prompt: None,
            detail: None,
            worker_pid: None,
            worker_proc_start: None,
            phase: Some("running"),
            worker_generation: None,
            claim_token: None,
            claim_owner: None,
            claim_created_at: None,
            claim_lease_ms: None,
        };
        write_job_state(home, short, &job).unwrap();
        crate::background_launch::write_launch_spec(
            home,
            short,
            &BackgroundLaunchSpec {
                schema_version: crate::background_launch::LAUNCH_SPEC_VERSION,
                short: short.to_string(),
                created_at: 1,
                preflight_approved: true,
                launch: BackgroundLaunchKind::Fresh,
                session_id: "11111111-1111-1111-1111-111111111111".to_string(),
                transcript_path: home.join("session.jsonl").display().to_string(),
                session_profile: crate::background_launch::BackgroundSessionProfile::fresh_code(),
                published_source: None,
                cwd: cwd.clone(),
                origin_cwd: cwd,
                worktree_path: None,
                worktree_ownership_token: None,
                initial_prompt: Some(prompt.to_string().into()),
                shell_handoff: Vec::new(),
                handoff: None,
                options: crate::background_launch::BackgroundLaunchOptions::default(),
                env: std::collections::BTreeMap::new(),
                terminal: crate::background_launch::TerminalSize::default(),
            },
        )
        .unwrap();
    }

    #[tokio::test]
    async fn background_resume_accepts_only_valid_anchored_empty_source() {
        use lingxi_core::host::session_context::ConversationMode;
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("config");
        let cwd = temp.path().join("workspace");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        seed_job(&home, "face0005", "resume draft");
        let mut launch = crate::background_launch::read_launch_spec(&home, "face0005").unwrap();
        let id = uuid::Uuid::parse_str(&launch.session_id).unwrap();
        let path =
            crate::init::captured_resume_path_tests::empty_anchor_transcript(&home, &cwd, id);
        launch.cwd = cwd.display().to_string();
        launch.transcript_path = path.display().to_string();
        launch.session_profile = crate::background_launch::BackgroundSessionProfile {
            mode: ConversationMode::Code,
            instruction_epoch: 4,
        };
        assert!(load_exact_transcript(&home, &launch)
            .await
            .unwrap()
            .is_empty());
        let source = crate::init::capture_selected_cli_source(
            &home,
            id,
            &path,
            Some(ConversationMode::Code),
        )
        .unwrap();
        launch.published_source =
            Some(crate::background_launch::PublishedSourceReceipt::from_source(&source));
        assert!(load_exact_transcript(&home, &launch)
            .await
            .unwrap()
            .is_empty());

        launch.published_source = None;
        let header = source.content.lines().next().unwrap();
        std::fs::write(&path, format!("{header}\n")).unwrap();
        assert!(load_exact_transcript(&home, &launch).await.is_err());
    }

    #[tokio::test]
    async fn exact_transcript_loads_recorded_session_with_native_host_filesystem() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("config");
        let cwd = temp.path().join("workspace");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        seed_job(&home, "face0003", "resume me");
        let mut launch = crate::background_launch::read_launch_spec(&home, "face0003").unwrap();
        launch.cwd = cwd.display().to_string();
        let transcript = session::jsonl::path::session_path(&home, &launch.cwd, &launch.session_id);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        launch.transcript_path = transcript.display().to_string();
        let line = serde_json::json!({
            "type": "user",
            "uuid": uuid::Uuid::new_v4().to_string(),
            "parentUuid": null,
            "sessionId": launch.session_id,
            "timestamp": "2026-09-30T00:00:00.000Z",
            "cwd": launch.cwd,
            "version": "0.12.0",
            "isSidechain": false,
            "userType": "external",
            "message": {"role": "user", "content": "resume me"},
        });
        let header = serde_json::json!({
            "type":"fixed-session-mode", "sessionId":launch.session_id,
            "sessionMode":"code", "instructionEpoch":0
        });
        std::fs::write(&transcript, format!("{header}\n{line}\n")).unwrap();
        let messages = load_exact_transcript(&home, &launch).await.unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].session_id, launch.session_id);

        let root = home.canonicalize().unwrap();
        let path = transcript.canonicalize().unwrap();
        let (authority, bytes) = session::jsonl::writer::TranscriptFileAuthority::capture(
            root.clone(),
            path.strip_prefix(&root).unwrap().to_path_buf(),
        )
        .unwrap();
        let source = crate::init::PublishedBranchSource {
            authority,
            content: String::from_utf8(bytes.clone()).unwrap(),
        };
        launch.published_source =
            Some(crate::background_launch::PublishedSourceReceipt::from_source(&source));
        let saved = path.with_extension("saved");
        std::fs::rename(&path, &saved).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        assert!(load_exact_transcript(&home, &launch).await.is_err());
        std::fs::remove_file(&path).unwrap();
        std::fs::rename(saved, &path).unwrap();
        assert_eq!(
            load_exact_transcript(&home, &launch).await.unwrap().len(),
            1
        );
        launch.published_source = None;

        // The platform adapter must still enforce the recorded transcript
        // identity; a same-named file outside the private projects tree is refused.
        let outside = cwd.join(format!("{}.jsonl", launch.session_id));
        std::fs::copy(&transcript, &outside).unwrap();
        launch.transcript_path = outside.display().to_string();
        assert!(load_exact_transcript(&home, &launch)
            .await
            .unwrap_err()
            .contains("transcript path does not match the recorded session"));
    }

    #[tokio::test]
    async fn background_resume_rejects_changed_captured_profile() {
        use lingxi_core::host::session_context::ConversationMode;
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("config");
        let cwd = temp.path().join("workspace");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        seed_job(&home, "face0004", "resume me");
        let mut launch = crate::background_launch::read_launch_spec(&home, "face0004").unwrap();
        let id = uuid::Uuid::parse_str(&launch.session_id).unwrap();
        launch.cwd = cwd.display().to_string();
        launch.session_profile = crate::background_launch::BackgroundSessionProfile {
            mode: ConversationMode::Chat,
            instruction_epoch: 4,
        };
        let path = crate::init::captured_resume_path_tests::transcript(
            &home,
            &cwd,
            id,
            "admitted chat",
            "2026-10-28T00:00:00.000Z",
            "chat",
        );
        launch.transcript_path = path.display().to_string();
        assert!(!load_exact_transcript(&home, &launch)
            .await
            .unwrap()
            .is_empty());
        let original = std::fs::read_to_string(&path).unwrap();
        for changed in [
            original.replace("\"sessionMode\":\"chat\"", "\"sessionMode\":\"code\""),
            original.replace("\"instructionEpoch\":4", "\"instructionEpoch\":5"),
        ] {
            assert_ne!(changed, original);
            std::fs::write(&path, &changed).unwrap();
            assert!(load_exact_transcript(&home, &launch)
                .await
                .unwrap_err()
                .contains("profile changed"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), changed);
        }
    }

    #[test]
    fn unchanged_resize_has_a_safe_repaint_neighbor() {
        let size = platform_pty::TerminalSize { rows: 24, cols: 80 };
        assert_eq!(
            neighboring_size(size),
            platform_pty::TerminalSize { rows: 24, cols: 79 }
        );
        let narrow = platform_pty::TerminalSize { rows: 1, cols: 1 };
        assert_eq!(neighboring_size(narrow).cols, 2);
    }

    #[tokio::test]
    async fn slow_log_does_not_delay_broadcast_or_drop_the_tail() {
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let (stop, stopping) = tokio::sync::oneshot::channel();
        let (resume, gate) = std::sync::mpsc::channel();
        let (entered, mut started) = tokio::sync::mpsc::channel(1);
        let delivered = Arc::new(std::sync::Mutex::new(Vec::new()));
        let saved = Arc::new(std::sync::Mutex::new(Vec::new()));
        let calls = Arc::new(AtomicUsize::new(0));
        let display = delivered.clone();
        let writes = saved.clone();
        let counter = calls.clone();
        let task = tokio::spawn(pump_output(
            rx,
            stopping,
            "token",
            move |bytes, _| display.lock().unwrap().extend_from_slice(bytes),
            move |bytes| {
                if counter.fetch_add(1, Ordering::Relaxed) == 0 {
                    entered.blocking_send(()).unwrap();
                    gate.recv_timeout(std::time::Duration::from_secs(10))
                        .unwrap();
                }
                assert!(bytes.len() <= LOG_BATCH_BYTES);
                writes.lock().unwrap().extend_from_slice(bytes);
            },
        ));
        // Keep each input one visible chunk. An ESC byte alone would be
        // retained by the control filter until the following input arrives.
        tx.send(vec![64]).await.unwrap();
        started.recv().await.unwrap();
        for byte in 65..=114 {
            tx.send(vec![byte]).await.unwrap();
        }
        tx.send(vec![0x1b, b']']).await.unwrap();
        // One in flight, 32 queued, one broadcast waiting for admission.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while delivered.lock().unwrap().len() != LOG_QUEUE_SLOTS + 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(saved.lock().unwrap().is_empty());
        stop.send(()).unwrap();
        resume.send(()).unwrap();
        task.await.unwrap();
        let mut expected = (64u8..=114).collect::<Vec<_>>();
        expected.extend_from_slice(&[0x1b, b']']);
        assert_eq!(*delivered.lock().unwrap(), expected);
        assert_eq!(*saved.lock().unwrap(), expected);
        assert!(calls.load(Ordering::Relaxed) < 51);
    }

    #[tokio::test]
    async fn output_pump_filters_detach_and_drains_across_rotations() {
        let home = tempfile::tempdir().unwrap();
        let relative = PathBuf::from("jobs/face0002/output.log");
        std::fs::create_dir_all(home.path().join("jobs/face0002")).unwrap();
        let mut log = RetainedOutputLog::new(home.path().to_owned(), relative.clone());
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        let (_stop, stopping) = tokio::sync::oneshot::channel();
        let marker = tui_core::background_detach::detach_request_sequence("token");
        tx.send(marker[..5].to_vec()).await.unwrap();
        tx.send(marker[5..].to_vec()).await.unwrap();
        let mut expected = Vec::new();
        for n in 0..5 {
            let payload = vec![n; LOG_CHUNK_BYTES * 10 + 1];
            expected.extend_from_slice(&payload);
            tx.send(payload).await.unwrap();
        }
        drop(tx);
        let mut terminal = Vec::new();
        let mut requests = 0;
        pump_output(
            rx,
            stopping,
            "token",
            |bytes, count| {
                terminal.extend_from_slice(bytes);
                requests += count;
            },
            move |batch| {
                log.append_with_limits(batch, 196_608, 98_304).unwrap();
            },
        )
        .await;
        assert_eq!(requests, 1);
        assert_eq!(terminal, expected);
        let persisted = std::fs::read(home.path().join(relative)).unwrap();
        assert!((98_304..=196_608).contains(&persisted.len()));
        assert!(expected.ends_with(&persisted));
    }

    #[test]
    fn retained_output_log_stays_bounded_and_keeps_the_newest_bytes() {
        let home = tmpdir();
        let relative = PathBuf::from("jobs/face0002/output.log");
        std::fs::create_dir_all(home.join("jobs/face0002")).unwrap();

        let mut log = RetainedOutputLog::new(home.clone(), relative.clone());
        log.append_with_limits(b"0123456789abcdef", 16, 8).unwrap();
        log.append_with_limits(b"-new", 16, 8).unwrap();

        let path = home.join(&relative);
        let bytes = std::fs::read(&path).unwrap();
        assert!(bytes.len() <= 16, "the persisted log must remain bounded");
        assert!(bytes.ends_with(b"-new"), "the newest output must survive");

        // A restarted worker must inspect and compact the existing file instead
        // of assuming it starts empty.
        std::fs::write(&path, b"stale-prefix-that-is-over-the-limit").unwrap();
        let mut restarted = RetainedOutputLog::new(home, relative);
        restarted.append_with_limits(b"-restart", 16, 8).unwrap();
        let bytes = std::fs::read(path).unwrap();
        assert!(bytes.len() <= 16);
        assert!(bytes.ends_with(b"-restart"));
    }

    #[tokio::test]
    async fn ok_execution_marks_job_done() {
        let home = tmpdir();
        seed_job(&home, "bc7c6b33", "port the daemon");
        let mut seen: Option<lingxi_core::types::utf16_json::Utf16JsonProjection> = None;
        let code = run_worker_core(&home, "bc7c6b33", |spec| {
            seen = spec.launch.initial_prompt.clone();
            async move { Ok(()) }
        })
        .await;
        assert_eq!(code, exit_codes::SUCCESS);
        // The executor received the persisted prompt.
        assert_eq!(
            seen.as_ref().and_then(|prompt| prompt.string_at("")),
            Some("port the daemon")
        );
        // The job transitioned working → done (terminal).
        let job = read_job(&home, "bc7c6b33").unwrap();
        assert_eq!(job.state, "done");
        assert!(agents_registry::job_is_terminal(&job));
        assert_eq!(job.worker_pid, None);
    }

    #[tokio::test]
    async fn err_execution_marks_job_failed() {
        let home = tmpdir();
        seed_job(&home, "aaaa1111", "explode please");
        let code = run_worker_core(
            &home,
            "aaaa1111",
            |_spec| async move { Err("boom".to_string()) },
        )
        .await;
        assert_eq!(code, exit_codes::SUCCESS);
        let job = read_job(&home, "aaaa1111").unwrap();
        assert_eq!(job.state, "failed");
        assert!(agents_registry::job_is_terminal(&job));
    }

    #[tokio::test]
    async fn unclaimed_worker_cannot_overwrite_a_live_owner() {
        let home = tmpdir();
        let short = "cafe0001";
        seed_job(&home, short, "agent-owned");
        agents_registry::update_job_state_with_generation(
            &home,
            short,
            "working",
            Some(4242),
            Some("original-start"),
        )
        .unwrap();
        run_worker_core(&home, short, |_| async {
            panic!("an unclaimed worker must not execute the launch");
        })
        .await;
        let current = read_job(&home, short).unwrap();
        assert_eq!(current.state, "working");
        assert_eq!(current.worker_pid, Some(4242));
        assert_eq!(current.worker_proc_start.as_deref(), Some("original-start"));
    }

    #[tokio::test]
    async fn missing_job_is_a_noop() {
        let home = tmpdir();
        let mut called = false;
        let code = run_worker_core(&home, "nope0000", |_spec| {
            called = true;
            async move { Ok(()) }
        })
        .await;
        assert_eq!(code, exit_codes::SUCCESS);
        assert!(!called, "executor never runs for a missing job");
    }

    #[tokio::test]
    async fn already_terminal_job_is_a_noop() {
        let home = tmpdir();
        seed_job(&home, "dddd4444", "done already");
        agents_registry::update_job_state(&home, "dddd4444", "done", None).unwrap();
        let mut called = false;
        let code = run_worker_core(&home, "dddd4444", |_spec| {
            called = true;
            async move { Ok(()) }
        })
        .await;
        assert_eq!(code, exit_codes::SUCCESS);
        assert!(!called, "executor never runs for an already-terminal job");
    }

    #[tokio::test]
    async fn promptless_launch_still_mounts_an_idle_background_tui() {
        let home = tmpdir();
        seed_job(&home, "eeee5555", "   ");
        let mut called = false;
        let code = run_worker_core(&home, "eeee5555", |_spec| {
            called = true;
            async move { Ok(()) }
        })
        .await;
        assert_eq!(code, exit_codes::SUCCESS);
        assert!(called, "a promptless launch remains attachable while idle");
        assert_eq!(read_job(&home, "eeee5555").unwrap().state, "done");
    }

    #[tokio::test]
    async fn missing_private_launch_context_fails_closed() {
        let home = tmpdir();
        seed_job(&home, "face0001", "private prompt");
        std::fs::remove_file(crate::background_launch::launch_spec_path(
            &home, "face0001",
        ))
        .unwrap();
        let mut called = false;
        let code = run_worker_core(&home, "face0001", |_spec| {
            called = true;
            async move { Ok(()) }
        })
        .await;
        assert_eq!(code, exit_codes::SUCCESS);
        assert!(!called);
        let job = read_job(&home, "face0001").unwrap();
        assert_eq!(job.state, "failed");
        assert!(job
            .detail
            .as_deref()
            .is_some_and(|detail| detail.contains("launch context")));
    }

    #[tokio::test]
    async fn supervisor_does_not_register_a_duplicate_bg_session() {
        let home = tmpdir();
        seed_job(&home, "ffff6666", "observe me");
        let observed = std::cell::Cell::new(0usize);
        let code = run_worker_core(&home, "ffff6666", |_spec| {
            let sessions =
                agents_registry::read_live_sessions(&agents_registry::sessions_dir(&home));
            observed.set(sessions.iter().filter(|s| s.kind == "bg").count());
            async move { Ok(()) }
        })
        .await;
        assert_eq!(code, exit_codes::SUCCESS);
        assert_eq!(observed.get(), 0, "only the PTY child may register the job");
    }

    #[cfg(unix)]
    #[test]
    fn exact_transcript_validation_rejects_symlink_and_outside_paths() {
        use std::os::unix::fs::symlink;

        let home = tmpdir();
        seed_job(&home, "aaaa7777", "resume");
        let mut launch = crate::background_launch::read_launch_spec(&home, "aaaa7777").unwrap();
        let projects = home.join("projects").join("-repo");
        std::fs::create_dir_all(&projects).unwrap();
        let exact = projects.join(format!("{}.jsonl", launch.session_id));
        std::fs::write(&exact, b"{}\n").unwrap();
        launch.transcript_path = exact.display().to_string();
        assert_eq!(
            validate_exact_transcript_path(&home, &launch).unwrap(),
            std::fs::canonicalize(&exact).unwrap()
        );

        let outside = home.join(format!("{}.jsonl", launch.session_id));
        std::fs::write(&outside, b"{}\n").unwrap();
        launch.transcript_path = outside.display().to_string();
        assert!(validate_exact_transcript_path(&home, &launch).is_err());

        let link = projects.join(format!("{}.jsonl", launch.session_id));
        std::fs::remove_file(&link).unwrap();
        symlink(&outside, &link).unwrap();
        launch.transcript_path = link.display().to_string();
        assert!(validate_exact_transcript_path(&home, &launch).is_err());
    }
}
