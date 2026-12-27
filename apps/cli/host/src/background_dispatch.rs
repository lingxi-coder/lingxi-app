//! `--background`/`--bg` dispatch: the durable job + launch-spec writer.
//!
//! When `--bg` is set the CLI does NOT build the in-process engine/turn. It
//! instead, purely by writing files + ensuring the daemon:
//!
//! 1. Mints a short id + session UUID.
//! 2. Writes the durable `jobs/<short>/state.json` (the primary visibility
//!    artifact — a workerless `state:"working"` row `agents --json` renders
//!    without `--all`).
//! 3. Writes owner-readable `jobs/<short>/launch.json`, which is the immutable
//!    CLI→supervisor launch context.
//! 4. ENSURES the supervisor: if no live holder owns `daemon.lock`, spawns a
//!    detached `lingxi-cli daemon` child. The daemon discovers pending jobs and
//!    is the sole writer of `roster.json`.
//! 5. Prints `<short>` and returns.
//!
//! This is NOT the in-process `registerAsyncAgent` path
//! (`engine-desktop::background_agent`) — that is unrelated to the OS daemon.
//!
//! Where exact parity is unrecoverable (there is no source/binary/strings
//! reference for the orchestration layer) the choices are grounded, not
//! byte-verified — see the daemon design `parity_choices`. In particular,
//! `rendezvousSock` names the private protocol-v2 PTY attach endpoint, and the
//! hidden PTY child registers the live `kind:"bg"` session through
//! [`SessionRegistration::register_bg`](crate::agents_registry::SessionRegistration::register_bg).

use crate::agents_registry::{self, JobStateWrite};
use crate::argv::Argv;
use crate::background_launch::{
    BackgroundLaunchKind, BackgroundLaunchOptions, BackgroundLaunchSpec, BackgroundSessionProfile,
    TerminalSize, LAUNCH_SPEC_VERSION,
};
use crate::daemon_lock::{self, LockProbe, SystemLockProbe};
use crate::exit_codes;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Runtime context known by the live conversation when `/fork` snapshots it.
/// Existing callers can keep using [`dispatch_forked_session`] with defaults;
/// the composition root uses the context-aware variant.
#[derive(Debug, Clone, Default)]
pub struct ForkLaunchContext {
    pub model: Option<String>,
    pub system_prompt: Option<lingxi_core::types::utf16_json::Utf16JsonProjection>,
    pub options: Option<BackgroundLaunchOptions>,
    pub transcript_path: Option<String>,
    /// Publication receipt retained until the background job is committed.
    pub published_branch: Option<crate::init::PublishedBranchSource>,
    /// Profile captured by an admitted live handoff, before publication.
    pub session_profile: Option<BackgroundSessionProfile>,
    /// Mid-turn UI boundary restored by the hidden background TUI.
    pub handoff: Option<lingxi_core::host::BackgroundingSnapshot>,
    pub shell_handoff: Vec<lingxi_core::host::shell_handoff::ShellTaskHandoff>,
    /// Foreground-resolved, safety-checked permission mode. When present this
    /// replaces raw CLI/settings authority in the durable launch options.
    pub resolved_permission_mode: Option<permission::PermissionMode>,
}

/// Spawns the detached daemon child. Abstracted so the writer + handoff are
/// testable without launching a real process.
pub trait DaemonSpawner {
    /// Spawn `argv` (with `argv[0]` the executable) fully detached — the CLI
    /// must return immediately.
    fn spawn(&mut self, argv: &[String]) -> std::io::Result<()>;
}

/// Production spawner: a detached `Command` with null stdio, placed in its own
/// process group (so a terminal SIGINT/SIGHUP to the CLI's foreground group is
/// not delivered to the daemon). No `unsafe` — `process_group` is a safe
/// `CommandExt` method (the crate is `#![forbid(unsafe_code)]`, so `setsid` via
/// `pre_exec` is unavailable; a fresh process group is the detachment we can get
/// safely and is sufficient for the coherent minimum).
struct RealSpawner;

impl DaemonSpawner for RealSpawner {
    fn spawn(&mut self, argv: &[String]) -> std::io::Result<()> {
        use std::process::{Command, Stdio};
        let Some((program, args)) = argv.split_first() else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "empty daemon argv",
            ));
        };
        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const DETACHED_PROCESS: u32 = 0x0000_0008;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
        }
        // Spawn and drop the handle — we do NOT wait.
        cmd.spawn().map(|_child| ())
    }
}

/// Epoch-millis used by the durable background launch specification.
fn now_millis() -> i64 {
    jiff::Timestamp::now().as_millisecond()
}

/// The first line of the prompt, trimmed and length-capped, used as the job
/// intent/label. `None` for an empty/whitespace-only prompt.
fn intent_from_prompt(prompt: Option<&str>) -> Option<String> {
    let first = prompt?.lines().next().unwrap_or("").trim();
    if first.is_empty() {
        return None;
    }
    // Cap the seeded intent so a giant prompt doesn't bloat the roster/job row.
    const MAX: usize = 200;
    let capped: String = first.chars().take(MAX).collect();
    Some(capped)
}

fn source_prompt_is_blank(prompt: &lingxi_core::types::utf16_json::Utf16JsonProjection) -> bool {
    prompt
        .string_at("")
        .is_none_or(|text| text.trim().is_empty())
}

fn intent_from_source_prompt(
    prompt: &lingxi_core::types::utf16_json::Utf16JsonProjection,
) -> Option<String> {
    let text = prompt.string_at("")?;
    intent_from_prompt(Some(text))
}

fn captured_terminal_size() -> TerminalSize {
    crossterm::terminal::size()
        .ok()
        .filter(|(cols, rows)| *cols > 0 && *rows > 0)
        .map(|(cols, rows)| TerminalSize { cols, rows })
        .unwrap_or_default()
}

fn normalize_launch_options(
    mut options: BackgroundLaunchOptions,
    cwd: &str,
) -> Result<(BackgroundLaunchOptions, Option<String>), String> {
    if options.add_dir.as_ref().is_some_and(|paths| {
        paths
            .iter()
            .any(|path| !path.is_absolute() && !path.starts_with("~"))
    }) {
        return Err("could not resolve --add-dir against the launch directory".into());
    }
    let Some(slug) = options.worktree.as_mut() else {
        if options.tmux.is_some() {
            return Err("--tmux requires --worktree".to_string());
        }
        return Ok((options, None));
    };
    if slug.is_empty() {
        let id = uuid::Uuid::new_v4().simple().to_string();
        *slug = format!("session-{}", &id[..8]);
    }
    validate_worktree_slug(slug)?;
    let flattened = slug.replace('/', "+");
    let path = Path::new(cwd)
        .join(branding::DOT_DIR)
        .join("worktrees")
        .join(flattened)
        .display()
        .to_string();
    Ok((options, Some(path)))
}

fn managed_worktree_root_from_cwd(cwd: &str) -> Option<String> {
    for sep in ['/', '\\'] {
        let marker = format!("{sep}{}{sep}worktrees{sep}", branding::DOT_DIR);
        let Some(idx) = cwd.find(&marker) else {
            continue;
        };
        let tail = &cwd[idx + marker.len()..];
        let leaf = tail.split(sep).next()?;
        if !leaf.is_empty() && leaf != "." && leaf != ".." {
            return Some(format!("{}{}{}", &cwd[..idx], marker, leaf));
        }
    }
    None
}

fn validate_worktree_slug(slug: &str) -> Result<(), String> {
    if slug.is_empty() || slug.len() > 64 {
        return Err("invalid --worktree name: expected 1 to 64 characters".to_string());
    }
    for segment in slug.split('/') {
        let reserved = segment.to_ascii_lowercase();
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || reserved.trim_end_matches('.') == ".git"
            || !segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        {
            return Err(format!("invalid --worktree name: {slug}"));
        }
    }
    Ok(())
}

/// `--bg` entry point (production): resolves the shared config home + daemon
/// runtime dir and dispatches with the real spawner.
pub async fn dispatch_background(
    argv: &Argv,
    resolved_permission_mode: permission::PermissionMode,
) -> i32 {
    if !resolved_permission_mode.is_external() {
        eprintln!("lingxi-cli: invalid background permission choice");
        return exit_codes::RUNTIME_ERROR;
    }
    let preflight_argv = argv_with_resolved_permission_mode(argv, resolved_permission_mode);
    let config_home = crate::run::lingxi_home_dir();
    let runtime_dir = crate::run::daemon_runtime_dir();
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));

    // Resolve resume/continue while still in the foreground. A bare --resume
    // mounts its normal picker here; the detached child must never own setup or
    // selection UI that no terminal is attached to yet.
    let resume_source = if argv.continue_session {
        let rows = match crate::run::load_resume_rows().await {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("lingxi-cli: cannot list sessions: {error}");
                return exit_codes::RUNTIME_ERROR;
            }
        };
        rows.first()
            .map(|row| (row.uuid, Some(row.path.clone()), None))
    } else if let Some(raw) = argv.resume.as_deref() {
        if raw.trim().is_empty() {
            let catalog = match crate::run::load_resume_rows().await {
                Ok(rows) => rows,
                Err(error) => {
                    eprintln!("lingxi-cli: cannot list sessions: {error}");
                    return exit_codes::RUNTIME_ERROR;
                }
            };
            let rows = crate::run::map_resume_rows(&catalog);
            let capture_home = config_home.clone();
            match tokio::task::spawn_blocking(move || {
                tui::resume::run_resume_picker(rows, |selection| {
                    crate::init::capture_selected_cli_source(
                        &capture_home,
                        selection.uuid,
                        &selection.transcript_path,
                        Some(lingxi_core::host::session_context::ConversationMode::Code),
                    )
                    .map_err(std::io::Error::other)
                })
            })
            .await
            {
                Ok(Ok(Some((selection, captured)))) => Some((
                    selection.uuid,
                    Some(selection.transcript_path),
                    Some(captured),
                )),
                Ok(Ok(None)) => None,
                Ok(Err(e)) => {
                    eprintln!("lingxi-cli: resume picker failed: {e}");
                    return exit_codes::RUNTIME_ERROR;
                }
                Err(e) => {
                    eprintln!("lingxi-cli: resume picker task failed: {e}");
                    return exit_codes::RUNTIME_ERROR;
                }
            }
        } else {
            match lingxi_core::types::SessionId::parse_prefixed(raw.trim()) {
                Some(id) => Some((id.as_uuid(), None, None)),
                None => match crate::run::resolve_resume_title_source(raw.trim()).await {
                    Ok(Some(row)) => Some((row.uuid, Some(row.path), None)),
                    Ok(None) => None,
                    Err(error) => {
                        eprintln!("lingxi-cli: {error}");
                        return exit_codes::RUNTIME_ERROR;
                    }
                },
            }
        }
    } else {
        None
    };

    if (argv.resume.is_some() || argv.continue_session) && resume_source.is_none() {
        eprintln!("lingxi-cli: no session selected to run in background");
        return exit_codes::RUNTIME_ERROR;
    }
    if let Some((source_id, selected_path, captured)) = resume_source {
        let mut launch_permission_mode = resolved_permission_mode;
        // Bind the selected source before any workspace approval can suspend
        // this foreground dispatch. A replacement during that wait must fail.
        let captured = match capture_background_resume_source(
            &config_home,
            &cwd.display().to_string(),
            &source_id.to_string(),
            selected_path.as_deref(),
            captured,
        ) {
            Ok(captured) => captured,
            Err(error) => {
                eprintln!("lingxi-cli: could not capture resume transcript: {error}");
                return exit_codes::RUNTIME_ERROR;
            }
        };
        let selected_path = captured.authority.path();
        if argv.fork_session && !crate::mode::startup_preflight_at(&preflight_argv, &cwd).await {
            return exit_codes::RUNTIME_ERROR;
        }
        let target_id = if argv.fork_session {
            match argv.session_id.as_deref() {
                Some(raw) => match lingxi_core::types::SessionId::parse_prefixed(raw) {
                    Some(id) => id.as_uuid(),
                    None => {
                        eprintln!("Error: Invalid session ID. Must be a valid UUID.");
                        return exit_codes::RUNTIME_ERROR;
                    }
                },
                None => uuid::Uuid::new_v4(),
            }
        } else {
            source_id
        };
        let launch_transcript = match prepare_resume_transcript_with_capture(
            &config_home,
            &cwd.display().to_string(),
            &source_id.to_string(),
            &target_id.to_string(),
            argv.fork_session,
            Some(&selected_path),
            Some(captured),
        )
        .await
        {
            Ok(prepared) => prepared,
            Err(e) => {
                eprintln!("lingxi-cli: could not prepare resume transcript: {e}");
                return exit_codes::RUNTIME_ERROR;
            }
        };
        if !argv.fork_session {
            let Some(captured) = launch_transcript.published_branch.as_ref() else {
                eprintln!("lingxi-cli: selected source capture is unavailable");
                return exit_codes::RUNTIME_ERROR;
            };
            let execution_cwd = match transcript_cwd(&launch_transcript.path, &captured.content) {
                Ok(cwd) => cwd,
                Err(error) => {
                    eprintln!("lingxi-cli: invalid resume workspace: {error}");
                    return exit_codes::RUNTIME_ERROR;
                }
            };
            if !Path::new(&execution_cwd).is_dir() {
                eprintln!(
                    "lingxi-cli: resume workspace is not an existing directory: {execution_cwd}"
                );
                return exit_codes::RUNTIME_ERROR;
            }
            let (target_mode, target_notice) =
                crate::permission_settings::resolve_permission_mode_at(
                    argv,
                    Path::new(&execution_cwd),
                );
            if let Err(message) =
                crate::permission_settings::enforce_permission_mode_safety(argv, target_mode).await
            {
                eprintln!("{message}");
                return exit_codes::RUNTIME_ERROR;
            }
            if let Some(notice) = target_notice {
                eprintln!("{notice}");
            }
            launch_permission_mode = target_mode;
            let target_preflight_argv = argv_with_resolved_permission_mode(argv, target_mode);
            if !crate::mode::startup_preflight_at(&target_preflight_argv, Path::new(&execution_cwd))
                .await
            {
                return exit_codes::RUNTIME_ERROR;
            }
        }
        let context = ForkLaunchContext {
            options: Some(BackgroundLaunchOptions::from_argv(argv)),
            transcript_path: Some(launch_transcript.path.display().to_string()),
            published_branch: launch_transcript.published_branch,
            resolved_permission_mode: Some(launch_permission_mode),
            ..ForkLaunchContext::default()
        };
        let prompt = lingxi_core::types::utf16_json::Utf16JsonProjection::from(
            argv.prompt.as_deref().unwrap_or(""),
        );
        return match dispatch_resumed_session_inner(
            &config_home,
            &runtime_dir,
            &cwd.display().to_string(),
            &target_id.to_string(),
            &prompt,
            argv.fork_session,
            &context,
            None,
            &SystemLockProbe,
            &mut RealSpawner,
        ) {
            Ok(short) => {
                println!("{short}");
                exit_codes::SUCCESS
            }
            Err(e) => {
                eprintln!("lingxi-cli: could not dispatch background session: {e}");
                exit_codes::RUNTIME_ERROR
            }
        };
    }
    if !crate::mode::startup_preflight_at(&preflight_argv, &cwd).await {
        return exit_codes::RUNTIME_ERROR;
    }
    dispatch_background_inner(
        argv,
        &config_home,
        &runtime_dir,
        true,
        resolved_permission_mode,
        &SystemLockProbe,
        &mut RealSpawner,
    )
}

fn argv_with_resolved_permission_mode(
    argv: &Argv,
    resolved_permission_mode: permission::PermissionMode,
) -> Argv {
    let mut resolved = argv.clone();
    resolved.permission_mode = Some(resolved_permission_mode.wire_str().to_string());
    resolved.dangerously_skip_permissions = false;
    resolved
}

/// Reserve while holding the shared job lock. The directory prevents another
/// dispatch that already minted this id from claiming it after an unwind.
fn reserve_unpublished_job(config_home: &Path, short: &str) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(agents_registry::jobs_dir(config_home).join(short))
}

/// Testable core: `config_home`/`runtime_dir`, the lock-liveness probe, and the
/// daemon spawner are all injected.
fn dispatch_background_inner<LP: LockProbe, S: DaemonSpawner>(
    argv: &Argv,
    config_home: &Path,
    runtime_dir: &Path,
    preflight_approved: bool,
    resolved_permission_mode: permission::PermissionMode,
    lock_probe: &LP,
    spawner: &mut S,
) -> i32 {
    let now = now_millis();

    // 1. Mint ids.
    let short = agents_registry::mint_short_id(config_home);
    let session_id = match argv.session_id.as_deref() {
        Some(raw) => match lingxi_core::types::SessionId::parse_prefixed(raw) {
            Some(id) => id.as_uuid().to_string(),
            None => {
                eprintln!("Error: Invalid session ID. Must be a valid UUID.");
                return exit_codes::RUNTIME_ERROR;
            }
        },
        None => uuid::Uuid::new_v4().to_string(),
    };
    let worker_generation = uuid::Uuid::new_v4().to_string();

    // 2. Fields.
    let cwd = std::env::current_dir()
        .map(|p| p.display().to_string())
        .unwrap_or_default();
    let created_at = format!("{:.3}", jiff::Timestamp::now());
    let intent = intent_from_prompt(argv.prompt.as_deref());
    let terminal = captured_terminal_size();
    let transcript_path = session::jsonl::path::session_path(config_home, &cwd, &session_id)
        .display()
        .to_string();
    let mut options = BackgroundLaunchOptions::from_argv(argv);
    if let Err(error) = options.freeze_permission_mode(resolved_permission_mode) {
        eprintln!("lingxi-cli: {error}");
        return exit_codes::RUNTIME_ERROR;
    }
    let (options, worktree_path) = match normalize_launch_options(options, &cwd) {
        Ok(context) => context,
        Err(e) => {
            eprintln!("lingxi-cli: {e}");
            return exit_codes::RUNTIME_ERROR;
        }
    };
    let env = match launch_env(config_home) {
        Ok(env) => env,
        Err(error) => {
            eprintln!("lingxi-cli: could not capture background config home: {error}");
            return exit_codes::RUNTIME_ERROR;
        }
    };

    // 3. Persist launch + state under the stable per-job lock. Launch lands
    // first, the non-runnable `creating` row lands second, and the runnable
    // `queued` phase is published last.
    let respawn_flags: Vec<String> = Vec::new();
    let job = JobStateWrite {
        state: "working",
        tempo: Some("active"),
        name: None,
        session_id: Some(&session_id),
        cwd: Some(&cwd),
        origin_cwd: Some(&cwd),
        created_at: Some(&created_at),
        intent: intent.as_deref(),
        display_intent: None,
        template: Some("bg"),
        respawn_flags: &respawn_flags,
        in_flight: None,
        backend: Some("daemon"),
        // Raw prompts are private launch context, not public fleet metadata.
        initial_prompt: None,
        detail: None,
        // No live worker yet — the supervisor records the worker pid on spawn.
        worker_pid: None,
        worker_proc_start: None,
        phase: Some("creating"),
        worker_generation: Some(&worker_generation),
        claim_token: None,
        claim_owner: Some(crate::commands::respawn::CLAIM_OWNER_DISPATCH),
        claim_created_at: Some(now),
        claim_lease_ms: Some(crate::commands::respawn::CLAIM_LEASE_MS),
    };
    let launch_spec = BackgroundLaunchSpec {
        schema_version: LAUNCH_SPEC_VERSION,
        short: short.clone(),
        created_at: now,
        preflight_approved,
        launch: BackgroundLaunchKind::Fresh,
        session_id: session_id.clone(),
        transcript_path,
        session_profile: BackgroundSessionProfile::fresh_code(),
        published_source: None,
        cwd: cwd.clone(),
        origin_cwd: cwd.clone(),
        worktree_path: worktree_path.clone(),
        worktree_ownership_token: worktree_path
            .as_ref()
            .map(|_| uuid::Uuid::new_v4().to_string()),
        initial_prompt: argv.prompt.clone().map(Into::into),
        shell_handoff: Vec::new(),
        handoff: None,
        options,
        env,
        terminal,
    };
    let _job_lock = match agents_registry::lock_job_state(config_home, &short) {
        Ok(lock) => lock,
        Err(e) => {
            eprintln!("lingxi-cli: could not lock background job state: {e}");
            return exit_codes::RUNTIME_ERROR;
        }
    };
    if let Err(error) = reserve_unpublished_job(config_home, &short) {
        eprintln!("lingxi-cli: could not reserve background job: {error}");
        return exit_codes::RUNTIME_ERROR;
    }
    if let Err(e) = crate::background_launch::write_launch_spec(config_home, &short, &launch_spec) {
        eprintln!("lingxi-cli: could not write background launch context: {e}");
        return exit_codes::RUNTIME_ERROR;
    }
    if let Err(e) = agents_registry::write_job_state_with_lock_held(config_home, &short, &job) {
        eprintln!("lingxi-cli: could not write background job: {e}");
        return exit_codes::RUNTIME_ERROR;
    }
    if let Err(e) = agents_registry::patch_job_state_with_lock_held(
        config_home,
        &short,
        agents_registry::JobStatePatch {
            phase: Some(Some("queued")),
            claim_owner: Some(None),
            claim_created_at: Some(None),
            claim_lease_ms: Some(None),
            ..Default::default()
        },
    ) {
        eprintln!("lingxi-cli: could not publish background job: {e}");
        return exit_codes::RUNTIME_ERROR;
    }

    // 4. ENSURE THE DAEMON — it discovers the durable job + launch spec and is
    // the sole owner of live roster records.
    ensure_daemon(runtime_dir, lock_probe, spawner);

    // 5. Print the job id + return.
    println!("{short}");
    exit_codes::SUCCESS
}

/// Dispatch a `/fork`-to-background COPY: a background daemon that RESUMES an
/// ALREADY-SNAPSHOTTED session (its `<session_id>.jsonl` transcript was written
/// by the caller — [`crate::bg_session_forker::CliBgSessionForker`]). Unlike
/// [`dispatch_background`] (a fresh session), this mints only the short id (the
/// session id is supplied) and records a resume/fork launch spec so the worker
/// seeds its history from the copied transcript.
///
/// Returns the minted short id on success (the caller renders the live-session
/// system line from it). Production entry point: resolves nothing itself — the
/// caller passes the already-resolved `config_home` / `runtime_dir` / `cwd` so
/// the same values back the snapshot write and this dispatch.
pub fn dispatch_forked_session(
    config_home: &Path,
    runtime_dir: &Path,
    cwd: &str,
    session_id: &str,
    prompt: &lingxi_core::types::utf16_json::Utf16JsonProjection,
) -> std::io::Result<String> {
    dispatch_forked_session_with_context(
        config_home,
        runtime_dir,
        cwd,
        session_id,
        prompt,
        &ForkLaunchContext::default(),
        None,
    )
}

/// Context-aware `/fork` dispatch used by the live TUI.
pub fn dispatch_forked_session_with_context(
    config_home: &Path,
    runtime_dir: &Path,
    cwd: &str,
    session_id: &str,
    prompt: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    context: &ForkLaunchContext,
    on_short: Option<&(dyn Fn(&str) + Send + Sync)>,
) -> std::io::Result<String> {
    dispatch_resumed_session_inner(
        config_home,
        runtime_dir,
        cwd,
        session_id,
        prompt,
        true,
        context,
        on_short,
        &SystemLockProbe,
        &mut RealSpawner,
    )
}

/// Resume an existing session in place as a background PTY session.
pub fn dispatch_resumed_session(
    config_home: &Path,
    runtime_dir: &Path,
    cwd: &str,
    session_id: &str,
) -> std::io::Result<String> {
    dispatch_resumed_session_with_context(
        config_home,
        runtime_dir,
        cwd,
        session_id,
        &ForkLaunchContext::default(),
    )
}

/// Resume an existing session while preserving the live foreground launch
/// options and resolved permission mode.
pub fn dispatch_resumed_session_with_context(
    config_home: &Path,
    runtime_dir: &Path,
    cwd: &str,
    session_id: &str,
    context: &ForkLaunchContext,
) -> std::io::Result<String> {
    dispatch_resumed_session_inner(
        config_home,
        runtime_dir,
        cwd,
        session_id,
        &lingxi_core::types::utf16_json::Utf16JsonProjection::from(""),
        false,
        context,
        None,
        &SystemLockProbe,
        &mut RealSpawner,
    )
}

/// Testable core of [`dispatch_forked_session`] — the lock-liveness probe and
/// the daemon spawner are injected.
#[cfg(test)]
fn dispatch_forked_session_inner<LP: LockProbe, S: DaemonSpawner>(
    config_home: &Path,
    runtime_dir: &Path,
    cwd: &str,
    session_id: &str,
    prompt: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    lock_probe: &LP,
    spawner: &mut S,
) -> std::io::Result<String> {
    dispatch_resumed_session_inner(
        config_home,
        runtime_dir,
        cwd,
        session_id,
        prompt,
        true,
        &ForkLaunchContext::default(),
        None,
        lock_probe,
        spawner,
    )
}

#[allow(clippy::too_many_arguments)]
fn dispatch_resumed_session_inner<LP: LockProbe, S: DaemonSpawner>(
    config_home: &Path,
    runtime_dir: &Path,
    cwd: &str,
    session_id: &str,
    prompt: &lingxi_core::types::utf16_json::Utf16JsonProjection,
    fork: bool,
    context: &ForkLaunchContext,
    on_short: Option<&(dyn Fn(&str) + Send + Sync)>,
    lock_probe: &LP,
    spawner: &mut S,
) -> std::io::Result<String> {
    let now = now_millis();

    let short = agents_registry::mint_short_id(config_home);
    let worker_generation = uuid::Uuid::new_v4().to_string();
    let created_at = format!("{:.3}", jiff::Timestamp::now());
    let seed_prompt = (!source_prompt_is_blank(prompt)).then(|| prompt.clone());
    let intent = seed_prompt.as_ref().and_then(intent_from_source_prompt);
    let terminal = captured_terminal_size();
    let transcript = match context.transcript_path.as_deref() {
        Some(path) => validate_transcript_path(config_home, session_id, Path::new(path))?,
        None => locate_session_transcript(config_home, cwd, session_id)?,
    };
    // A public background resume must reject a Chat transcript before it can
    // publish a job or start a daemon. A live handoff already admitted by the
    // foreground owner is the sole exception: its worker continues that owner.
    let admitted = context
        .options
        .as_ref()
        .is_some_and(|options| options.preserve_admitted_context);
    let id = uuid::Uuid::parse_str(session_id)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    let captured = match context.published_branch.as_ref() {
        Some(source) => {
            if source.authority.path() != transcript
                || source
                    .authority
                    .read_checked()
                    .map_err(std::io::Error::other)?
                    != source.content.as_bytes()
            {
                return Err(std::io::Error::other(
                    "selected transcript changed before publication",
                ));
            }
            source.clone()
        }
        None => crate::init::capture_selected_cli_source(config_home, id, &transcript, None)
            .map_err(std::io::Error::other)?,
    };
    let session_profile: BackgroundSessionProfile =
        session::JsonlWriter::fixed_session_profile_from_source(&captured.content, session_id)
            .map_err(std::io::Error::other)?
            .into();
    if admitted {
        if context.session_profile != Some(session_profile) {
            return Err(std::io::Error::other(
                "admitted session profile changed before publication",
            ));
        }
    } else if session_profile.mode != lingxi_core::host::session_context::ConversationMode::Code {
        return Err(std::io::Error::other(
            "session_mode_mismatch: public CLI requires Code",
        ));
    }
    let effective_cwd = if fork {
        cwd.to_string()
    } else {
        transcript_cwd(&transcript, &captured.content)?
    };
    let transcript_path = transcript.display().to_string();

    // Write the durable job — same shape as `dispatch_background` but with the
    // caller-supplied (already-snapshotted) session id.
    let respawn_flags: Vec<String> = Vec::new();
    let job = JobStateWrite {
        state: "working",
        tempo: Some("active"),
        name: None,
        session_id: Some(session_id),
        cwd: Some(&effective_cwd),
        origin_cwd: Some(cwd),
        created_at: Some(&created_at),
        intent: intent.as_deref(),
        display_intent: None,
        template: Some("bg"),
        respawn_flags: &respawn_flags,
        in_flight: None,
        backend: Some("daemon"),
        // Raw prompts are private launch context, not public fleet metadata.
        initial_prompt: None,
        detail: None,
        worker_pid: None,
        worker_proc_start: None,
        phase: Some("creating"),
        worker_generation: Some(&worker_generation),
        claim_token: None,
        claim_owner: Some(crate::commands::respawn::CLAIM_OWNER_DISPATCH),
        claim_created_at: Some(now),
        claim_lease_ms: Some(crate::commands::respawn::CLAIM_LEASE_MS),
    };
    // Persist the exact resume/fork context. The daemon creates the live roster
    // record only after it has spawned the PTY supervisor.
    let mut options = context.options.clone().unwrap_or_default();
    if let Some(model) = &context.model {
        options.model = Some(model.clone());
    }
    if let Some(system_prompt) = &context.system_prompt {
        options.system_prompt = Some(system_prompt.clone());
    }
    if let Some(mode) = context.resolved_permission_mode {
        options.freeze_permission_mode(mode)?;
    }
    let (mut options, normalized_worktree_path) = normalize_launch_options(options, &effective_cwd)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let worktree_path = managed_worktree_root_from_cwd(&effective_cwd).or(normalized_worktree_path);
    options.clear_boot_session_options();
    let env = launch_env(config_home)?;
    let launch_spec = BackgroundLaunchSpec {
        schema_version: LAUNCH_SPEC_VERSION,
        short: short.clone(),
        created_at: now,
        // `/fork` and resume-as-background are invoked from an already-running
        // foreground TUI that completed the same startup gates.
        preflight_approved: true,
        launch: if fork {
            BackgroundLaunchKind::Fork
        } else {
            BackgroundLaunchKind::Resume
        },
        session_id: session_id.to_string(),
        transcript_path: transcript_path.clone(),
        session_profile,
        published_source: Some(
            crate::background_launch::PublishedSourceReceipt::from_source(&captured),
        ),
        cwd: effective_cwd.clone(),
        origin_cwd: cwd.to_string(),
        worktree_path: worktree_path.clone(),
        worktree_ownership_token: worktree_path
            .as_ref()
            .map(|_| uuid::Uuid::new_v4().to_string()),
        initial_prompt: seed_prompt.clone(),
        shell_handoff: context.shell_handoff.clone(),
        handoff: context.handoff.clone(),
        options,
        env,
        terminal,
    };
    let _job_lock = agents_registry::lock_job_state(config_home, &short)?;
    if captured.authority.path() != transcript
        || captured
            .authority
            .read_checked()
            .map_err(std::io::Error::other)?
            != captured.content.as_bytes()
    {
        return Err(std::io::Error::other(
            "selected transcript changed before background publication; select it again",
        ));
    }
    reserve_unpublished_job(config_home, &short)?;
    // Claim the exact unused identity before the first launch write. Even if
    // dispatch unwinds, recovery can fence this job without touching another.
    if let Some(on_short) = on_short {
        on_short(&short);
    }
    let publication: std::io::Result<()> = (|| {
        crate::background_launch::write_launch_spec(config_home, &short, &launch_spec)?;
        crate::shell_handoff::write_source_intent(config_home, &short, &launch_spec.shell_handoff)?;
        agents_registry::write_job_state_with_lock_held(config_home, &short, &job)?;
        agents_registry::patch_job_state_with_lock_held(
            config_home,
            &short,
            agents_registry::JobStatePatch {
                phase: Some(Some("queued")),
                claim_owner: Some(None),
                claim_created_at: Some(None),
                claim_lease_ms: Some(None),
                ..Default::default()
            },
        )?;
        Ok(())
    })();
    if let Err(error) = publication {
        if !launch_spec.shell_handoff.is_empty() {
            if let Err(fence) = crate::background_launch::write_shell_handoff_ack(
                config_home,
                &short,
                "abort",
                &crate::background_launch::ShellHandoffAck {
                    task_ids: Vec::new(),
                    error: Some(error.to_string()),
                    source: None,
                },
            ) {
                // The caller must retain its export fence when publication's
                // effect is uncertain; a queued daemon may already see intent.
                return Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    format!(
                        "background publication failed ({error}); cannot fence shell handoff ({fence})"
                    ),
                ));
            }
        }
        return Err(error);
    }
    ensure_daemon(runtime_dir, lock_probe, spawner);
    Ok(short)
}

/// Resolve a session UUID to its exact, regular transcript. The current cwd's
/// standard path wins; otherwise scan the direct project buckets so explicit
/// resume remains stable when invoked from another cwd/worktree.
pub(crate) fn locate_session_transcript(
    config_home: &Path,
    _cwd: &str,
    session_id: &str,
) -> std::io::Result<PathBuf> {
    let id = uuid::Uuid::parse_str(session_id)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    crate::init::resolve_unique_cli_resume_path(config_home, id)
}

/// Resolve the source transcript before considering the target id. A fork
/// receives its own durable transcript copy so subsequent target-session turns
/// append to a complete history; an in-place resume keeps the exact source.
#[derive(Debug)]
struct PreparedResumeTranscript {
    path: PathBuf,
    published_branch: Option<crate::init::PublishedBranchSource>,
}

#[cfg(test)]
async fn prepare_resume_transcript(
    config_home: &Path,
    cwd: &str,
    source_session_id: &str,
    target_session_id: &str,
    fork: bool,
    selected_path: Option<&Path>,
) -> std::io::Result<PreparedResumeTranscript> {
    prepare_resume_transcript_with_capture(
        config_home,
        cwd,
        source_session_id,
        target_session_id,
        fork,
        selected_path,
        None,
    )
    .await
}

async fn prepare_resume_transcript_with_capture(
    config_home: &Path,
    cwd: &str,
    source_session_id: &str,
    target_session_id: &str,
    fork: bool,
    selected_path: Option<&Path>,
    picked_source: Option<crate::init::PublishedBranchSource>,
) -> std::io::Result<PreparedResumeTranscript> {
    let captured = capture_background_resume_source(
        config_home,
        cwd,
        source_session_id,
        selected_path,
        picked_source,
    )?;
    let source = captured.authority.path();
    let source_id = uuid::Uuid::parse_str(source_session_id)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    if !fork {
        return Ok(PreparedResumeTranscript {
            path: source,
            published_branch: Some(captured),
        });
    }
    if source_session_id == target_session_id {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "branch target must differ from the source session",
        ));
    }

    let target_id = uuid::Uuid::parse_str(target_session_id)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    crate::run::create_independent_cli_branch_from_source(
        config_home,
        cwd,
        source_id,
        target_id,
        Some(&source),
        None,
        Some(&captured),
    )
    .await
    .map(|published| PreparedResumeTranscript {
        path: published.authority.path(),
        published_branch: Some(published.into()),
    })
    .map_err(std::io::Error::other)
}

fn capture_background_resume_source(
    config_home: &Path,
    cwd: &str,
    source_session_id: &str,
    selected_path: Option<&Path>,
    picked_source: Option<crate::init::PublishedBranchSource>,
) -> std::io::Result<crate::init::PublishedBranchSource> {
    let source = match selected_path {
        Some(path) => validate_transcript_path(config_home, source_session_id, path)?,
        None => locate_session_transcript(config_home, cwd, source_session_id)?,
    };
    let source_id = uuid::Uuid::parse_str(source_session_id)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    match picked_source {
        Some(captured) => {
            if captured.authority.path() != source
                || captured
                    .authority
                    .read_checked()
                    .map_err(std::io::Error::other)?
                    != captured.content.as_bytes()
            {
                return Err(std::io::Error::other(
                    "selected transcript changed; select it again",
                ));
            }
            Ok(captured)
        }
        None => crate::init::capture_selected_cli_source(
            config_home,
            source_id,
            &source,
            Some(lingxi_core::host::session_context::ConversationMode::Code),
        )
        .map_err(std::io::Error::other),
    }
}

fn validate_transcript_path(
    config_home: &Path,
    session_id: &str,
    path: &Path,
) -> std::io::Result<PathBuf> {
    let id = uuid::Uuid::parse_str(session_id)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    let path = crate::init::absolute_resolved_tui_resume_path(path.to_path_buf())
        .map_err(std::io::Error::other)?;
    crate::init::validate_exact_tui_resume_path(config_home, id, &path)
        .map_err(std::io::Error::other)
}

/// The latest relocation marker in the same pinned source is authoritative.
pub(crate) fn transcript_cwd(path: &Path, source: &str) -> std::io::Result<String> {
    let loaded = session::jsonl::route_lines(source);
    if loaded.malformed_line_count != 0 {
        return Err(std::io::Error::other(
            "resume transcript contains malformed records",
        ));
    }
    let id = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| uuid::Uuid::parse_str(stem).ok())
        .ok_or_else(|| std::io::Error::other("invalid resume session ID"))?;
    for line in source.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let value = lingxi_core::types::utf16_json::Utf16JsonProjection::parse(line)
            .map_err(|error| std::io::Error::other(error.to_string()))?;
        if value.string_at("/type") == Some("relocated")
            && value
                .string_at("/sessionId")
                .and_then(|value| uuid::Uuid::parse_str(value).ok())
                == Some(id)
        {
            value
                .string_at("/relocatedCwd")
                .filter(|cwd| !cwd.is_empty() && Path::new(cwd).is_absolute())
                .ok_or_else(|| {
                    std::io::Error::other(
                        "resume transcript contains an invalid relocated workspace",
                    )
                })?;
        }
    }
    session::jsonl::loader::transcript_workspace_path(path, &loaded)
        .ok_or_else(|| std::io::Error::other("resume transcript has no valid workspace"))
}

/// Spawn a detached `lingxi-cli daemon` unless a live supervisor already holds
/// `daemon.lock`. A benign double-spawn is fine — `acquire_or_yield` resolves
/// the loser via `Yield`/`AlreadyOurs` (exit 0). The spawned argv carries the
/// literal `daemon` token in `argv[1..4]` so `classify_cmdline` recognises the
/// child (a HARD constraint — else a peer would steal its lock).
fn ensure_daemon<LP: LockProbe, S: DaemonSpawner>(
    runtime_dir: &Path,
    lock_probe: &LP,
    spawner: &mut S,
) {
    if let Some(holder) = daemon_lock::read_lock(runtime_dir) {
        if lock_probe.is_alive(holder.pid)
            && lock_probe.is_daemon_process(holder.pid)
            && holder.proc_start.as_deref().is_none_or(|expected| {
                // An unreadable start time is inconclusive. A confirmed
                // mismatch means this PID now belongs to a different process.
                lock_probe
                    .proc_start(holder.pid, false)
                    .is_none_or(|actual| actual == expected)
            })
        {
            // A live supervisor already owns the fleet — nothing to spawn.
            return;
        }
    }
    let exe = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "lingxi-cli".to_string());
    let argv =
        crate::process_wrapper::wrap_argv(vec![exe, daemon_lock::DAEMON_SUBCOMMAND.to_string()]);
    if let Err(e) = spawner.spawn(&argv) {
        // Best-effort: a failed spawn leaves the job/launch spec durable on disk; a
        // later `--bg` or a manually-launched daemon still adopts them.
        tracing::warn!("lingxi-cli: could not spawn background daemon: {e}");
    }
}

/// Ensure the background supervisor is available for a control command that
/// has already written a durable request (for example `respawn`).  Keeping the
/// production wrapper beside the dispatch path reuses the same lock probe,
/// detached spawner, and process-wrapper argv as `--bg` dispatch.
pub(crate) fn ensure_daemon_for_control(runtime_dir: &Path) {
    ensure_daemon(runtime_dir, &SystemLockProbe, &mut RealSpawner);
}

fn launch_env(config_home: &Path) -> std::io::Result<BTreeMap<String, String>> {
    let mut env = BTreeMap::new();
    // The PTY process builder clears its environment, so preserve the minimal
    // shell/locale/certificate baseline needed for a normal interactive CLI.
    for key in [
        "PATH",
        "HOME",
        "USER",
        "SHELL",
        "TERM",
        "COLORTERM",
        "TERM_PROGRAM",
        "TERM_PROGRAM_VERSION",
        "KITTY_WINDOW_ID",
        "WT_SESSION",
        "TERMINAL_EMULATOR",
        "LC_TERMINAL",
        "LC_TERMINAL_VERSION",
        "TMPDIR",
        "TMP",
        "TEMP",
        "LANG",
        "SSH_AUTH_SOCK",
        // Windows process/runtime discovery. The PTY child receives an
        // otherwise-cleared environment, so omitting these makes cmd.exe,
        // PowerShell, installed tools, and user-level config paths diverge
        // from the foreground CLI.
        "USERPROFILE",
        "USERNAME",
        "COMSPEC",
        "PATHEXT",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "WINDIR",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMW6432",
    ] {
        if let Ok(value) = std::env::var(key) {
            env.insert(key.to_string(), value);
        }
    }
    for (key, value) in std::env::vars_os() {
        let (Ok(key), Ok(value)) = (key.into_string(), value.into_string()) else {
            continue;
        };
        if launch_env_key_allowed(&key) {
            env.insert(key, value);
        }
    }
    env.entry("TERM".to_string())
        .or_insert_with(|| "xterm-256color".to_string());

    for key in [
        "LINGXI_CODE_PROCESS_WRAPPER",
        "CLAUDE_CODE_PROCESS_WRAPPER",
        "LINGXI_HOME",
        "LINGXI_CONFIG_DIR",
        "CLAUDE_CONFIG_DIR",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_MODEL",
        "ANTHROPIC_FOUNDRY_API_KEY",
        "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
        "ANTHROPIC_FOUNDRY_BASE_URL",
        "ANTHROPIC_FOUNDRY_RESOURCE",
        "ANTHROPIC_VERTEX_PROJECT_ID",
        "ANTHROPIC_VERTEX_BASE_URL",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "OPENAI_API_KEY",
        "OPENAI_PERSONAL_ACCESS_TOKEN",
        "OPENAI_CHATGPT_ACCESS_TOKEN",
        "OPENAI_CHATGPT_ACCOUNT_ID",
        "OPENROUTER_API_KEY",
        "DEEPSEEK_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_OAUTH_TOKEN",
        "AZURE_OPENAI_API_KEY",
        "GROQ_API_KEY",
        "ZHIPU_API_KEY",
        "ZAI_API_KEY",
        "AWS_PROFILE",
        "AWS_REGION",
        "AWS_DEFAULT_REGION",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
    ] {
        if let Ok(value) = std::env::var(key) {
            env.insert(key.to_string(), value);
        }
    }
    // The PTY can start in a resumed workspace different from this process's
    // cwd. Freeze the exact config root used to publish its launch spec.
    let absolute_home = if config_home.is_absolute() {
        config_home.to_path_buf()
    } else {
        std::env::current_dir()?.join(config_home)
    };
    let home = absolute_home.to_str().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "config home is not UTF-8")
    })?;
    env.insert(branding::CONFIG_DIR_ENV.to_string(), home.to_string());
    Ok(env)
}

fn launch_env_key_allowed(key: &str) -> bool {
    if matches!(
        key,
        "LINGXI_BG_SESSION"
            | "LINGXI_BG_ATTACH_SOCK"
            | "LINGXI_BG_ATTACH_AUTH"
            | "LINGXI_BG_PTY_CHILD"
            | "LINGXI_JOB_DIR"
            | "LINGXI_SESSION_KIND"
    ) {
        return false;
    }
    if matches!(
        key,
        "TERM_PROGRAM"
            | "TERM_PROGRAM_VERSION"
            | "KITTY_WINDOW_ID"
            | "WT_SESSION"
            | "TERMINAL_EMULATOR"
    ) {
        return true;
    }
    [
        "LINGXI_",
        "CLAUDE_CODE_",
        "CLAUDE_AGENT_",
        "ANTHROPIC_",
        "OPENAI_",
        "OPENROUTER_",
        "DEEPSEEK_",
        "GEMINI_",
        "GOOGLE_",
        "AZURE_",
        "GROQ_",
        "ZHIPU_",
        "ZAI_",
        "AWS_",
        "LC_",
        "SSL_CERT_",
        "BASH_",
        "MCP_",
        "TASK_",
    ]
    .iter()
    .any(|prefix| key.starts_with(prefix))
        || matches!(
            key,
            "XDG_CONFIG_HOME"
                | "NODE_EXTRA_CA_CERTS"
                | "MAX_THINKING_TOKENS"
                | "MAX_STRUCTURED_OUTPUT_RETRIES"
                | "ENABLE_TOOL_SEARCH"
                | "ENABLE_MCP_LARGE_OUTPUT_FILES"
                | "DISABLE_AUTOUPDATER"
                | "DO_NOT_TRACK"
                | "HTTP_PROXY"
                | "HTTPS_PROXY"
                | "ALL_PROXY"
                | "NO_PROXY"
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Mutex, OnceLock};

    fn tmpdir() -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut p = std::env::temp_dir();
        p.push(format!("lingxi-bgdispatch-test-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// Captures the spawned argv instead of launching a process.
    #[derive(Default)]
    struct CaptureSpawner {
        spawns: Vec<Vec<String>>,
    }
    impl DaemonSpawner for CaptureSpawner {
        fn spawn(&mut self, argv: &[String]) -> std::io::Result<()> {
            self.spawns.push(argv.to_vec());
            Ok(())
        }
    }

    /// Lock probe reporting a fixed set of live daemon pids.
    struct FakeLockProbe {
        live: HashMap<i32, bool>,
    }
    impl LockProbe for FakeLockProbe {
        fn is_alive(&self, pid: i32) -> bool {
            *self.live.get(&pid).unwrap_or(&false)
        }
        fn is_daemon_process(&self, pid: i32) -> bool {
            *self.live.get(&pid).unwrap_or(&false)
        }
        fn proc_start(&self, _pid: i32, _skip: bool) -> Option<String> {
            None
        }
    }

    fn bg_argv(prompt: &str) -> Argv {
        Argv {
            prompt: Some(prompt.to_string()),
            background: true,
            ..Argv::default()
        }
    }

    #[test]
    fn reserved_job_identity_cannot_be_claimed_twice() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(agents_registry::jobs_dir(home.path())).unwrap();
        reserve_unpublished_job(home.path(), "feed1234").unwrap();
        assert_eq!(
            reserve_unpublished_job(home.path(), "feed1234")
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::AlreadyExists
        );
    }

    fn env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    #[test]
    fn writes_job_and_launch_spec_and_spawns_daemon() {
        let home = tmpdir();
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let argv = bg_argv("port the daemon supervisor\nsecond line");
        let code = dispatch_background_inner(
            &argv,
            &home,
            &home,
            true,
            permission::PermissionMode::Default,
            &lockp,
            &mut spawner,
        );
        assert_eq!(code, exit_codes::SUCCESS);

        // (a) A job row + private launch spec exist for the same short id. The
        // daemon is the sole roster writer, so dispatch must not create one.
        let jobs = agents_registry::read_jobs(&agents_registry::jobs_dir(&home));
        assert_eq!(jobs.len(), 1);
        let short = jobs[0].0.clone();
        assert_eq!(jobs[0].1.state, "working");
        assert_eq!(jobs[0].1.template.as_deref(), Some("bg"));
        assert_eq!(jobs[0].1.backend.as_deref(), Some("daemon"));
        // Intent = first prompt line only.
        assert_eq!(
            jobs[0].1.intent.as_deref(),
            Some("port the daemon supervisor")
        );

        assert!(!crate::daemon_roster::roster_path(&home).exists());
        let spec = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(spec.launch, BackgroundLaunchKind::Fresh);
        assert_eq!(
            spec.initial_prompt
                .as_ref()
                .and_then(|prompt| prompt.string_at("")),
            argv.prompt.as_deref()
        );
        assert_eq!(
            spec.transcript_path,
            session::jsonl::path::session_path(&home, &spec.cwd, &spec.session_id)
                .display()
                .to_string()
        );

        // (b) The captured spawn argv carries the literal `daemon` token in
        //     argv[1..4] (classify_cmdline's recognition window).
        assert_eq!(spawner.spawns.len(), 1);
        let spawned = &spawner.spawns[0];
        assert!(
            spawned.iter().skip(1).take(3).any(|t| t == "daemon"),
            "daemon token in argv[1..4]: {spawned:?}"
        );
    }

    #[test]
    fn dispatch_freezes_foreground_resolved_permission_mode() {
        let home = tmpdir();
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let mut argv = bg_argv("permission snapshot");
        argv.permission_mode = Some("bypassPermissions".to_string());
        argv.dangerously_skip_permissions = true;

        assert_eq!(
            dispatch_background_inner(
                &argv,
                &home,
                &home,
                true,
                permission::PermissionMode::AcceptEdits,
                &lockp,
                &mut spawner,
            ),
            exit_codes::SUCCESS
        );
        let short = agents_registry::read_jobs(&agents_registry::jobs_dir(&home))[0]
            .0
            .clone();
        let spec = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(
            spec.options.permission_mode,
            Some(crate::background_launch::BackgroundPermission::Chat(
                "acceptEdits".into()
            ))
        );
        assert!(!spec.options.dangerously_skip_permissions);
        let hidden_argv = spec.tui_argv();
        assert_eq!(hidden_argv.permission_mode.as_deref(), Some("acceptEdits"));
        assert!(!hidden_argv.dangerously_skip_permissions);
    }

    #[test]
    fn startup_preflight_receives_the_foreground_resolved_permission_mode() {
        let mut argv = bg_argv("permission preflight");
        argv.permission_mode = Some("bypassPermissions".to_string());
        argv.dangerously_skip_permissions = true;

        let resolved =
            argv_with_resolved_permission_mode(&argv, permission::PermissionMode::Default);
        assert_eq!(resolved.permission_mode.as_deref(), Some("default"));
        assert!(!resolved.dangerously_skip_permissions);
        assert_eq!(argv.permission_mode.as_deref(), Some("bypassPermissions"));
        assert!(argv.dangerously_skip_permissions);
    }

    /// (2.1.212 G06) resume-AS-background reuses `dispatch_forked_session` for an
    /// EXISTING session id (no snapshot write): it must record a resume/fork
    /// launch spec pointing at that session's transcript and spawn the daemon — the exact
    /// path `CliBgSessionForker::resume_to_background` drives.
    #[test]
    fn forked_dispatch_records_resume_job_for_existing_session() {
        let home = tmpdir();
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let session_id = "11111111-2222-3333-4444-555555555555";
        let transcript = session::jsonl::path::session_path(&home, "/tmp/proj", session_id);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(
            &transcript,
            format!("{}\n{}\n",
                serde_json::json!({"type":"fixed-session-mode","sessionId":session_id,"sessionMode":"code","instructionEpoch":0}),
                serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":session_id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":"/tmp/proj","isSidechain":false,"message":{"role":"user","content":"hello"}}),
            ),
        )
        .unwrap();
        // Empty prompt = resume-as-bg (no seed turn), unlike a fork with a `[prompt]`.
        let short = dispatch_forked_session_inner(
            &home,
            &home,
            "/tmp/proj",
            session_id,
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from(""),
            &lockp,
            &mut spawner,
        )
        .expect("forked dispatch should succeed");

        // A job row exists for the resumed session.
        let jobs = agents_registry::read_jobs(&agents_registry::jobs_dir(&home));
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].1.session_id.as_deref(), Some(session_id));
        assert_eq!(jobs[0].1.backend.as_deref(), Some("daemon"));
        // No seed prompt ⇒ no intent/initial_prompt for a bare resume.
        assert_eq!(jobs[0].1.initial_prompt.as_deref(), None);

        assert!(!crate::daemon_roster::roster_path(&home).exists());
        let spec = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(spec.launch, BackgroundLaunchKind::Fork);
        assert_eq!(spec.session_id, session_id);
        let expected = session::jsonl::path::session_path(&home, "/tmp/proj", session_id);
        assert_eq!(
            std::fs::canonicalize(&spec.transcript_path).unwrap(),
            std::fs::canonicalize(expected).unwrap()
        );
        // The daemon is spawned.
        assert_eq!(spawner.spawns.len(), 1);
    }

    #[tokio::test]
    async fn public_background_resume_and_fork_reject_chat_before_publication() {
        let home = tmpdir();
        let cwd = "/tmp/proj";
        let session_id = uuid::Uuid::new_v4().to_string();
        let target_id = uuid::Uuid::new_v4().to_string();
        let transcript = session::jsonl::path::session_path(&home, cwd, &session_id);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        let original = format!(
            "{}\n{}\n",
            serde_json::json!({"type":"fixed-session-mode","sessionId":session_id,"sessionMode":"chat","instructionEpoch":0}),
            serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":session_id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":cwd,"isSidechain":false,"message":{"role":"user","content":"hello"}}),
        );
        std::fs::write(&transcript, &original).unwrap();
        for fork in [false, true] {
            let error = prepare_resume_transcript(&home, cwd, &session_id, &target_id, fork, None)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("session_mode_mismatch"));
        }
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let error = dispatch_resumed_session_inner(
            &home,
            &home,
            cwd,
            &session_id,
            &"".into(),
            false,
            &ForkLaunchContext::default(),
            None,
            &lockp,
            &mut spawner,
        )
        .unwrap_err();
        assert!(error.to_string().contains("session_mode_mismatch"));
        assert!(spawner.spawns.is_empty());
        assert!(!agents_registry::jobs_dir(&home).exists());
        assert!(!home.join("sessions").exists());
        assert!(!session::jsonl::path::session_path(&home, cwd, &target_id).exists());
        assert_eq!(std::fs::read_to_string(transcript).unwrap(), original);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn background_selected_source_rejects_replaced_projects_or_bucket() {
        use std::os::unix::fs::symlink;
        for changed in ["root", "bucket"] {
            let directory = tempfile::tempdir().unwrap();
            let home = directory.path().join("config");
            let a = directory.path().join("a");
            let b = directory.path().join("b");
            std::fs::create_dir_all(&a).unwrap();
            std::fs::create_dir_all(&b).unwrap();
            let id = uuid::Uuid::new_v4();
            let selected = crate::init::captured_resume_path_tests::transcript(
                &home,
                &a,
                id,
                "selected",
                "2026-10-28T00:00:00.000Z",
                "code",
            );
            let sibling = crate::init::captured_resume_path_tests::transcript(
                &home,
                &b,
                id,
                "sibling",
                "2026-10-28T00:00:01.000Z",
                "code",
            );
            let sibling_before = std::fs::read(&sibling).unwrap();
            if changed == "bucket" {
                let bucket = selected.parent().unwrap();
                std::fs::rename(bucket, bucket.with_extension("saved")).unwrap();
                symlink(sibling.parent().unwrap(), bucket).unwrap();
            } else {
                let projects = home.join("projects");
                let saved = home.join("projects-saved");
                std::fs::rename(&projects, &saved).unwrap();
                symlink(saved, projects).unwrap();
            }
            let mut spawner = CaptureSpawner::default();
            let lockp = FakeLockProbe {
                live: HashMap::new(),
            };
            let context = ForkLaunchContext {
                transcript_path: Some(selected.display().to_string()),
                ..ForkLaunchContext::default()
            };
            assert!(
                prepare_resume_transcript(
                    &home,
                    &a.to_string_lossy(),
                    &id.to_string(),
                    &id.to_string(),
                    false,
                    Some(&selected)
                )
                .await
                .is_err(),
                "{changed}"
            );
            assert!(
                dispatch_resumed_session_inner(
                    &home,
                    &home,
                    &a.to_string_lossy(),
                    &id.to_string(),
                    &"".into(),
                    false,
                    &context,
                    None,
                    &lockp,
                    &mut spawner
                )
                .is_err(),
                "{changed}"
            );
            assert!(spawner.spawns.is_empty());
            assert!(!agents_registry::jobs_dir(&home).exists());
            assert_eq!(std::fs::read(sibling).unwrap(), sibling_before);
        }
    }

    #[test]
    fn admitted_chat_handoff_retains_its_identity_in_the_launch_spec() {
        let home = tmpdir();
        let cwd = "/tmp/proj";
        let session_id = uuid::Uuid::new_v4().to_string();
        let transcript = session::jsonl::path::session_path(&home, cwd, &session_id);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        let original = format!(
            "{}\n{}\n",
            serde_json::json!({"type":"fixed-session-mode","sessionId":session_id,"sessionMode":"chat","instructionEpoch":0}),
            serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":session_id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":cwd,"isSidechain":false,"message":{"role":"user","content":"hello"}}),
        );
        std::fs::write(&transcript, &original).unwrap();
        let context = ForkLaunchContext {
            options: Some(BackgroundLaunchOptions {
                preserve_admitted_context: true,
                ..BackgroundLaunchOptions::default()
            }),
            transcript_path: Some(transcript.display().to_string()),
            session_profile: Some(BackgroundSessionProfile {
                mode: lingxi_core::host::session_context::ConversationMode::Chat,
                instruction_epoch: 0,
            }),
            ..ForkLaunchContext::default()
        };
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let changed = original.replace("\"instructionEpoch\":0", "\"instructionEpoch\":1");
        assert_ne!(changed, original);
        std::fs::write(&transcript, &changed).unwrap();
        assert!(dispatch_resumed_session_inner(
            &home,
            &home,
            cwd,
            &session_id,
            &"".into(),
            false,
            &context,
            None,
            &lockp,
            &mut spawner,
        )
        .unwrap_err()
        .to_string()
        .contains("profile changed"));
        assert!(spawner.spawns.is_empty());
        assert!(!agents_registry::jobs_dir(&home).exists());
        std::fs::write(&transcript, &original).unwrap();
        let short = dispatch_resumed_session_inner(
            &home,
            &home,
            cwd,
            &session_id,
            &"".into(),
            false,
            &context,
            None,
            &lockp,
            &mut spawner,
        )
        .unwrap();
        let spec = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(spec.session_id, session_id);
        assert!(spec.options.preserve_admitted_context);
        assert_eq!(spec.session_profile, context.session_profile.unwrap());
        assert_eq!(
            std::fs::canonicalize(&spec.transcript_path).unwrap(),
            std::fs::canonicalize(&transcript).unwrap()
        );
        assert_eq!(std::fs::read_to_string(transcript).unwrap(), original);
    }

    #[tokio::test]
    async fn background_fork_uses_the_exact_selected_worktree_transcript() {
        let home = tmpdir();
        let source_id = uuid::Uuid::new_v4().to_string();
        let target_id = uuid::Uuid::new_v4().to_string();
        let target_cwd = "/tmp/current-worktree";
        let selected = session::jsonl::path::session_path(&home, target_cwd, &source_id);
        let other = session::jsonl::path::session_path(&home, "/tmp/other-worktree", &source_id);
        for (path, cwd, content) in [
            (&selected, target_cwd, "selected source"),
            (&other, "/tmp/other-worktree", "other source"),
        ] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let row = serde_json::json!({"type":"user", "uuid":uuid::Uuid::new_v4(),
                "parentUuid":null, "sessionId":source_id, "cwd":cwd,
                "message":{"role":"user", "content":content}});
            let header = serde_json::json!({"type":"fixed-session-mode", "sessionId":source_id, "sessionMode":"code", "instructionEpoch":0});
            std::fs::write(path, format!("{header}\n{row}\n")).unwrap();
        }
        filetime::set_file_mtime(&other, filetime::FileTime::from_unix_time(2_000_000_000, 0))
            .unwrap();
        assert!(
            prepare_resume_transcript(&home, target_cwd, &source_id, &target_id, true, None)
                .await
                .unwrap_err()
                .to_string()
                .contains("ambiguous")
        );
        let resume = prepare_resume_transcript(
            &home,
            target_cwd,
            &source_id,
            &source_id,
            false,
            Some(&selected),
        )
        .await
        .unwrap();
        assert_eq!(resume.path, selected.canonicalize().unwrap());
        let branch = prepare_resume_transcript(
            &home,
            target_cwd,
            &source_id,
            &target_id,
            true,
            Some(&selected),
        )
        .await
        .expect("branch selected source");
        let content = std::fs::read_to_string(branch.path).unwrap();
        assert!(content.contains("selected source"));
        assert!(!content.contains("other source"));
        let other_before = std::fs::read(&other).unwrap();
        std::fs::remove_file(&selected).unwrap();
        assert!(prepare_resume_transcript(
            &home,
            target_cwd,
            &source_id,
            &source_id,
            false,
            Some(&selected),
        )
        .await
        .is_err());
        assert_eq!(std::fs::read(other).unwrap(), other_before);
    }

    #[tokio::test]
    async fn fork_dispatch_keeps_source_transcript_separate_from_target_session() {
        let home = tmpdir();
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let source_id = "10101010-2222-3333-4444-555555555555";
        let target_id = "20202020-2222-3333-4444-555555555555";
        let source = session::jsonl::path::session_path(&home, "/tmp/source", source_id);
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(
            &source,
            format!(
                "{{\"type\":\"fixed-session-mode\",\"sessionId\":\"{source_id}\",\"sessionMode\":\"code\",\"instructionEpoch\":0}}\n{{\"type\":\"user\",\"uuid\":\"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\",\"parentUuid\":null,\"sessionId\":\"{source_id}\",\"cwd\":\"/tmp/source\",\"message\":{{\"role\":\"user\",\"content\":\"hello\"}}}}\n"
            ),
        )
        .unwrap();
        let original = std::fs::read_to_string(&source).unwrap();
        let target =
            prepare_resume_transcript(&home, "/tmp/target", source_id, target_id, true, None)
                .await
                .expect("fork should copy from source before resolving the target");
        assert_ne!(std::fs::canonicalize(&source).unwrap(), target.path);
        assert_eq!(std::fs::read_to_string(&source).unwrap(), original);
        let branch = std::fs::read_to_string(&target.path).unwrap();
        let profile =
            session::JsonlWriter::fixed_session_profile_from_source(&branch, target_id).unwrap();
        assert!(profile.instruction_epoch > 0);
        assert!(branch.contains(target_id));
        let context = ForkLaunchContext {
            transcript_path: Some(target.path.display().to_string()),
            published_branch: target.published_branch,
            options: Some(BackgroundLaunchOptions {
                model: Some("captured-model".to_string()),
                system_prompt: Some("captured system".into()),
                ..BackgroundLaunchOptions::default()
            }),
            handoff: Some(lingxi_core::host::BackgroundingSnapshot::Idle {
                queued_commands: vec!["/compact".to_string()],
                draft: "保留这段草稿".to_string(),
                boundary_id: uuid::Uuid::nil(),
            }),
            ..ForkLaunchContext::default()
        };

        let saved_before_publication = target.path.with_extension("before-publication");
        std::fs::rename(&target.path, &saved_before_publication).unwrap();
        std::fs::write(&target.path, branch.as_bytes()).unwrap();
        let announced = std::sync::atomic::AtomicBool::new(false);
        let announce = |_short: &str| {
            announced.store(true, std::sync::atomic::Ordering::SeqCst);
        };
        assert!(dispatch_resumed_session_inner(
            &home,
            &home,
            "/tmp/target",
            target_id,
            &"".into(),
            true,
            &context,
            Some(&announce),
            &lockp,
            &mut spawner,
        )
        .is_err());
        assert!(!announced.load(std::sync::atomic::Ordering::SeqCst));
        std::fs::remove_file(&target.path).unwrap();
        std::fs::rename(saved_before_publication, &target.path).unwrap();

        let short = dispatch_resumed_session_inner(
            &home,
            &home,
            "/tmp/target",
            target_id,
            &lingxi_core::types::utf16_json::Utf16JsonProjection::from(""),
            true,
            &context,
            None,
            &lockp,
            &mut spawner,
        )
        .expect("fork should locate the source transcript independently");

        let spec = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(spec.session_id, target_id);
        assert_eq!(
            std::fs::canonicalize(&spec.transcript_path).unwrap(),
            target.path
        );
        assert_eq!(spec.options.model.as_deref(), Some("captured-model"));
        assert_eq!(
            spec.options
                .system_prompt
                .as_ref()
                .and_then(|prompt| prompt.string_at("")),
            Some("captured system")
        );
        let handoff = spec
            .handoff
            .as_ref()
            .expect("mid-turn handoff must survive daemon launch persistence");
        assert_eq!(handoff.queued_commands(), &["/compact"]);
        assert_eq!(handoff.draft(), "保留这段草稿");

        let receipt = spec
            .published_source
            .as_ref()
            .expect("branch publication receipt");
        let target_id = uuid::Uuid::parse_str(target_id).unwrap();
        let target_path = std::path::Path::new(&spec.transcript_path);
        let saved = target_path.with_extension("saved");
        std::fs::rename(target_path, &saved).unwrap();
        std::fs::write(target_path, branch.as_bytes()).unwrap();
        assert!(receipt.recover(&home, target_id, target_path).is_err());
        std::fs::remove_file(target_path).unwrap();
        std::fs::rename(&saved, target_path).unwrap();
        assert!(receipt.recover(&home, target_id, target_path).is_ok());
        let changed = branch.replace("hello", "changed");
        assert_ne!(changed, branch);
        std::fs::write(target_path, changed).unwrap();
        assert!(receipt.recover(&home, target_id, target_path).is_err());
        std::fs::write(target_path, branch.as_bytes()).unwrap();
        crate::background_launch::acknowledge_published_source(&home, &spec).unwrap();
        assert!(crate::background_launch::read_launch_spec(&home, &short)
            .unwrap()
            .published_source
            .is_none());
    }

    #[test]
    fn resume_locator_preserves_exact_cross_cwd_transcript_and_origin() {
        let home = tmpdir();
        let session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let original_cwd = "/tmp/original-worktree";
        let transcript = session::jsonl::path::session_path(&home, original_cwd, session_id);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(
            &transcript,
            format!(
                "{}\n{}\n",
                serde_json::json!({"type":"fixed-session-mode","sessionId":session_id,"sessionMode":"code","instructionEpoch":0}),
                serde_json::json!({"type":"user","uuid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","parentUuid":null,"sessionId":session_id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":original_cwd,"isSidechain":false,"message":{"role":"user","content":"hello"}}),
            ),
        )
        .unwrap();

        let located = locate_session_transcript(&home, "/tmp/different", session_id).unwrap();
        assert_eq!(located, std::fs::canonicalize(&transcript).unwrap());
        assert_eq!(
            transcript_cwd(&located, &std::fs::read_to_string(&located).unwrap()).unwrap(),
            original_cwd
        );
    }

    #[test]
    fn resume_workspace_uses_latest_relocation_in_captured_source() {
        let home = tmpdir();
        let id = uuid::Uuid::new_v4();
        let original = "/tmp/original-worktree";
        let intermediate = "/tmp/intermediate-worktree";
        let moved = "/tmp/relocated-worktree";
        let transcript = session::jsonl::path::session_path(&home, original, &id.to_string());
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        let content = format!(
            "{}\n{}\n{}\n{}\n",
            serde_json::json!({"type":"fixed-session-mode","sessionId":id,"sessionMode":"code","instructionEpoch":0}),
            serde_json::json!({"type":"user","uuid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","parentUuid":null,"sessionId":id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":original,"isSidechain":false,"message":{"role":"user","content":"hello"}}),
            serde_json::json!({"type":"relocated","sessionId":id,"relocatedCwd":intermediate}),
            serde_json::json!({"type":"relocated","sessionId":id,"relocatedCwd":moved}),
        );
        std::fs::write(&transcript, &content).unwrap();
        assert_eq!(transcript_cwd(&transcript, &content).unwrap(), moved);
        assert!(transcript_cwd(&transcript, "{broken\n").is_err());
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let short = dispatch_resumed_session_inner(
            &home,
            &home,
            original,
            &id.to_string(),
            &"".into(),
            false,
            &ForkLaunchContext::default(),
            None,
            &lockp,
            &mut spawner,
        )
        .unwrap();
        let launch = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(launch.cwd, moved);
        assert!(launch.published_source.is_some());
    }

    #[test]
    fn background_resume_freezes_launch_grants_and_config_home_across_workspaces() {
        let root = tempfile::tempdir().unwrap();
        let origin = root.path().join("origin");
        let target = root.path().join("target");
        let home = origin.join(branding::DOT_DIR);
        std::fs::create_dir_all(origin.join("relative")).unwrap();
        std::fs::create_dir_all(target.join("relative")).unwrap();
        let id = uuid::Uuid::new_v4();
        let transcript =
            session::jsonl::session_path(&home, &target.to_string_lossy(), &id.to_string());
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, format!("{}\n{}\n",
            serde_json::json!({"type":"fixed-session-mode","sessionId":id,"sessionMode":"code","instructionEpoch":0}),
            serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":id,"cwd":target,"message":{"role":"user","content":"selected"}}),
        )).unwrap();
        let argv = Argv {
            add_dir: Some(vec!["relative".into()]),
            ..Argv::default()
        };
        let options = BackgroundLaunchOptions::from_argv_at(&argv, Some(&origin));
        let context = ForkLaunchContext {
            options: Some(options),
            ..ForkLaunchContext::default()
        };
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let short = dispatch_resumed_session_inner(
            &home,
            &home,
            &origin.to_string_lossy(),
            &id.to_string(),
            &"".into(),
            false,
            &context,
            None,
            &lockp,
            &mut spawner,
        )
        .unwrap();
        let launch = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(Path::new(&launch.cwd), target);
        assert_eq!(Path::new(&launch.origin_cwd), origin);
        assert_eq!(
            launch.env.get(branding::CONFIG_DIR_ENV).map(String::as_str),
            home.to_str()
        );
        let worker_argv = launch.tui_argv();
        let frozen = &worker_argv.add_dir.as_ref().unwrap()[0];
        assert_eq!(frozen, &origin.join("relative"));
        assert_eq!(
            crate::background_launch::resolve_add_dir_at(frozen, &target),
            crate::background_launch::resolve_add_dir_at(Path::new("relative"), &origin)
        );
        assert_ne!(frozen, &target.join("relative"));
        let unresolved = BackgroundLaunchOptions::from_argv_at(&argv, None);
        assert!(normalize_launch_options(unresolved, &target.to_string_lossy()).is_err());
    }

    #[tokio::test]
    async fn background_continue_title_and_uuid_capture_before_preflight() {
        for explicit_path in [false, true] {
            let home = tmpdir();
            let cwd = home.join("workspace");
            std::fs::create_dir_all(&cwd).unwrap();
            let id = uuid::Uuid::new_v4();
            let target = uuid::Uuid::new_v4();
            let source =
                session::jsonl::session_path(&home, &cwd.to_string_lossy(), &id.to_string());
            std::fs::create_dir_all(source.parent().unwrap()).unwrap();
            let content = format!(
                "{}\n{}\n",
                serde_json::json!({"type":"fixed-session-mode","sessionId":id,"sessionMode":"code","instructionEpoch":0}),
                serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":id,"cwd":cwd,"message":{"role":"user","content":"selected"}}),
            );
            std::fs::write(&source, &content).unwrap();
            let selected = capture_background_resume_source(
                &home,
                &cwd.to_string_lossy(),
                &id.to_string(),
                explicit_path.then_some(source.as_path()),
                None,
            )
            .unwrap();

            // Simulate an approval gate yielding while the source is replaced.
            std::fs::rename(&source, home.join("retired.jsonl")).unwrap();
            std::fs::write(&source, &content).unwrap();
            let prepared = prepare_resume_transcript_with_capture(
                &home,
                &cwd.to_string_lossy(),
                &id.to_string(),
                &target.to_string(),
                true,
                Some(&source),
                Some(selected),
            )
            .await;
            assert!(prepared.is_err());
            let branch =
                session::jsonl::session_path(&home, &cwd.to_string_lossy(), &target.to_string());
            assert!(!branch.exists());
            assert_eq!(std::fs::read_to_string(&source).unwrap(), content);
            assert_eq!(
                std::fs::read_to_string(home.join("retired.jsonl")).unwrap(),
                content
            );
        }
    }

    #[tokio::test]
    async fn background_picker_retains_enter_receipt_before_preparation() {
        use lingxi_core::host::session_context::ConversationMode;
        let home = tmpdir();
        let cwd = home.join("workspace");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = uuid::Uuid::new_v4();
        let source = session::jsonl::session_path(&home, &cwd.to_string_lossy(), &id.to_string());
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let content = format!(
            "{}\n{}\n",
            serde_json::json!({"type":"fixed-session-mode","sessionId":id,"sessionMode":"code","instructionEpoch":0}),
            serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":cwd,"isSidechain":false,"message":{"role":"user","content":"selected"}}),
        );
        std::fs::write(&source, &content).unwrap();
        let selected = crate::init::capture_selected_cli_source(
            &home,
            id,
            &source,
            Some(ConversationMode::Code),
        )
        .unwrap();
        let accepted = prepare_resume_transcript_with_capture(
            &home,
            &cwd.to_string_lossy(),
            &id.to_string(),
            &id.to_string(),
            false,
            Some(&source),
            Some(selected.clone()),
        )
        .await
        .unwrap();
        assert!(accepted.published_branch.is_some());

        std::fs::rename(&source, home.join("retired.jsonl")).unwrap();
        std::fs::write(&source, &content).unwrap();
        let result = prepare_resume_transcript_with_capture(
            &home,
            &cwd.to_string_lossy(),
            &id.to_string(),
            &id.to_string(),
            false,
            Some(&source),
            Some(selected),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(&source).unwrap(), content);
        assert_eq!(
            std::fs::read_to_string(home.join("retired.jsonl")).unwrap(),
            content
        );
    }

    #[tokio::test]
    async fn background_resume_keeps_selected_inode_until_worker_mount() {
        let home = tmpdir();
        let cwd = home.join("workspace");
        std::fs::create_dir_all(&cwd).unwrap();
        let id = uuid::Uuid::new_v4();
        let source = session::jsonl::session_path(&home, &cwd.to_string_lossy(), &id.to_string());
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let content = format!(
            "{}\n{}\n",
            serde_json::json!({"type":"fixed-session-mode","sessionId":id,"sessionMode":"code","instructionEpoch":0}),
            serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":cwd,"isSidechain":false,"message":{"role":"user","content":"selected"}}),
        );
        std::fs::write(&source, &content).unwrap();
        let prepared = prepare_resume_transcript(
            &home,
            &cwd.to_string_lossy(),
            &id.to_string(),
            &id.to_string(),
            false,
            Some(&source),
        )
        .await
        .unwrap();
        let context = ForkLaunchContext {
            transcript_path: Some(prepared.path.display().to_string()),
            published_branch: prepared.published_branch,
            ..ForkLaunchContext::default()
        };
        let retired = home.join("retired.jsonl");
        std::fs::rename(&source, &retired).unwrap();
        std::fs::write(&source, &content).unwrap();
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        assert!(dispatch_resumed_session_inner(
            &home,
            &home,
            &cwd.to_string_lossy(),
            &id.to_string(),
            &"".into(),
            false,
            &context,
            None,
            &lockp,
            &mut spawner,
        )
        .is_err());
        assert!(spawner.spawns.is_empty());
        assert_eq!(std::fs::read_to_string(&source).unwrap(), content);
        assert_eq!(std::fs::read_to_string(retired).unwrap(), content);
    }

    #[cfg(unix)]
    #[test]
    fn resume_locator_rejects_symlink_substitution() {
        use std::os::unix::fs::symlink;

        let home = tmpdir();
        let session_id = "aaaaaaaa-bbbb-cccc-dddd-ffffffffffff";
        let transcript = session::jsonl::path::session_path(&home, "/tmp/project", session_id);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        let outside = home.join("outside.jsonl");
        std::fs::write(&outside, b"{}\n").unwrap();
        symlink(&outside, &transcript).unwrap();
        assert!(locate_session_transcript(&home, "/tmp/project", session_id).is_err());
    }

    #[test]
    fn recycled_daemon_pid_does_not_leave_a_background_job_stranded() {
        struct Recycled;
        impl LockProbe for Recycled {
            fn is_alive(&self, _: i32) -> bool {
                true
            }
            fn is_daemon_process(&self, _: i32) -> bool {
                true
            }
            fn proc_start(&self, _: i32, _: bool) -> Option<String> {
                Some("new".into())
            }
        }
        let home = tmpdir();
        let mut held = daemon_lock::DaemonLock::new(5555, "0.0.0");
        held.proc_start = Some("old".into());
        daemon_lock::acquire(&home, &held).unwrap();
        let mut spawner = CaptureSpawner::default();
        ensure_daemon(&home, &Recycled, &mut spawner);
        assert_eq!(spawner.spawns.len(), 1);
    }

    #[test]
    fn skips_spawn_when_a_live_daemon_holds_the_lock() {
        let home = tmpdir();
        // A live supervisor already owns the lock.
        let mut held = daemon_lock::DaemonLock::new(5555, "0.0.0");
        held.proc_start = Some("S".to_string());
        daemon_lock::acquire(&home, &held).unwrap();

        let mut live = HashMap::new();
        live.insert(5555, true);
        let lockp = FakeLockProbe { live };
        let mut spawner = CaptureSpawner::default();

        let code = dispatch_background_inner(
            &bg_argv("hello"),
            &home,
            &home,
            true,
            permission::PermissionMode::Default,
            &lockp,
            &mut spawner,
        );
        assert_eq!(code, exit_codes::SUCCESS);
        // Job + launch spec are still written, but no daemon is spawned (live holder).
        assert_eq!(
            agents_registry::read_jobs(&agents_registry::jobs_dir(&home)).len(),
            1
        );
        assert!(
            spawner.spawns.is_empty(),
            "no spawn when a live daemon holds the lock"
        );
    }

    #[test]
    fn dispatch_records_env_and_wraps_daemon_spawn() {
        let _guard = env_lock().lock().unwrap();
        std::env::set_var("LINGXI_CODE_PROCESS_WRAPPER", "/tmp/wrap --trace");
        std::env::set_var("ANTHROPIC_API_KEY", "launch-only-secret");

        let home = tmpdir();
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let code = dispatch_background_inner(
            &bg_argv("hello"),
            &home,
            &home,
            true,
            permission::PermissionMode::Default,
            &lockp,
            &mut spawner,
        );

        std::env::remove_var("LINGXI_CODE_PROCESS_WRAPPER");
        std::env::remove_var("ANTHROPIC_API_KEY");

        assert_eq!(code, exit_codes::SUCCESS);
        let jobs = agents_registry::read_jobs(&agents_registry::jobs_dir(&home));
        let short = jobs.first().expect("background job").0.clone();
        assert!(!crate::daemon_roster::roster_path(&home).exists());
        let spec = crate::background_launch::read_launch_spec(&home, &short).unwrap();
        assert_eq!(
            spec.env
                .get("LINGXI_CODE_PROCESS_WRAPPER")
                .map(String::as_str),
            Some("/tmp/wrap --trace")
        );
        assert_eq!(
            spec.env.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("launch-only-secret")
        );

        let spawned = spawner.spawns.first().expect("daemon spawn");
        assert_eq!(spawned.first().map(String::as_str), Some("/tmp/wrap"));
        assert!(
            spawned.iter().skip(1).take(4).any(|t| t == "daemon"),
            "daemon token preserved after wrapper: {spawned:?}"
        );
    }

    #[test]
    fn empty_prompt_yields_no_intent() {
        assert_eq!(intent_from_prompt(Some("   ")), None);
        assert_eq!(intent_from_prompt(None), None);
        assert_eq!(
            intent_from_prompt(Some("first\nsecond")).as_deref(),
            Some("first")
        );
    }

    #[test]
    fn worktree_launch_is_named_once_and_bound_into_the_launch_path() {
        let options = BackgroundLaunchOptions {
            worktree: Some(String::new()),
            tmux: Some("classic".to_string()),
            ..BackgroundLaunchOptions::default()
        };
        let (options, path) = normalize_launch_options(options, "/repo").unwrap();
        let slug = options.worktree.as_deref().unwrap();
        let expected = format!("/repo/.lingxi/worktrees/{slug}");
        assert!(slug.starts_with("session-"));
        assert_eq!(options.tmux.as_deref(), Some("classic"));
        assert_eq!(path.as_deref(), Some(expected.as_str()));
    }

    #[test]
    fn worktree_launch_rejects_path_traversal_and_tmux_without_worktree() {
        let traversal = BackgroundLaunchOptions {
            worktree: Some("../escape".to_string()),
            ..BackgroundLaunchOptions::default()
        };
        assert!(normalize_launch_options(traversal, "/repo").is_err());

        let tmux_only = BackgroundLaunchOptions {
            tmux: Some(String::new()),
            ..BackgroundLaunchOptions::default()
        };
        assert_eq!(
            normalize_launch_options(tmux_only, "/repo").unwrap_err(),
            "--tmux requires --worktree"
        );
    }

    #[test]
    fn resumed_worktree_sessions_preserve_root_metadata_but_strip_boot_flags() {
        let home = tmpdir();
        let mut spawner = CaptureSpawner::default();
        let lockp = FakeLockProbe {
            live: HashMap::new(),
        };
        let worktree_root = format!("/tmp/repo/{}/worktrees/feature", branding::DOT_DIR);
        let worktree_cwd = format!("{worktree_root}/src");
        let context = ForkLaunchContext {
            options: Some(BackgroundLaunchOptions {
                worktree: Some("feature".to_string()),
                tmux: Some("classic".to_string()),
                ..BackgroundLaunchOptions::default()
            }),
            ..ForkLaunchContext::default()
        };

        for (fork, dispatch_cwd, session_id) in [
            (
                false,
                "/tmp/different",
                "11111111-2222-3333-4444-555555555555",
            ),
            (
                true,
                worktree_cwd.as_str(),
                "66666666-7777-8888-9999-aaaaaaaaaaaa",
            ),
        ] {
            let transcript = session::jsonl::path::session_path(&home, &worktree_cwd, session_id);
            std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
            std::fs::write(
                &transcript,
                format!(
                    "{}\n{}\n",
                    serde_json::json!({"type":"fixed-session-mode","sessionId":session_id,"sessionMode":"code","instructionEpoch":0}),
                    serde_json::json!({"type":"user","uuid":uuid::Uuid::new_v4(),"parentUuid":null,"sessionId":session_id,"timestamp":"2026-10-21T00:00:00.000Z","cwd":worktree_cwd,"isSidechain":false,"message":{"role":"user","content":"hello"}}),
                ),
            )
            .unwrap();

            let short = dispatch_resumed_session_inner(
                &home,
                &home,
                dispatch_cwd,
                session_id,
                &lingxi_core::types::utf16_json::Utf16JsonProjection::from(""),
                fork,
                &context,
                None,
                &lockp,
                &mut spawner,
            )
            .expect("resume/fork dispatch should succeed");

            let spec = crate::background_launch::read_launch_spec(&home, &short).unwrap();
            assert_eq!(spec.cwd, worktree_cwd);
            assert_eq!(spec.worktree_path.as_deref(), Some(worktree_root.as_str()));
            assert_eq!(spec.options.worktree, None);
            assert_eq!(spec.options.tmux, None);
            let argv = spec.tui_argv();
            assert_eq!(argv.worktree, None);
            assert_eq!(argv.tmux, None);
        }
    }

    #[test]
    fn launch_environment_keeps_runtime_context_but_rejects_worker_identity() {
        assert!(launch_env_key_allowed("CLAUDE_CODE_USE_BEDROCK"));
        assert!(launch_env_key_allowed("LINGXI_AUTOCOMPACT_PCT_OVERRIDE"));
        assert!(launch_env_key_allowed("AWS_SECRET_ACCESS_KEY"));
        assert!(launch_env_key_allowed("XDG_CONFIG_HOME"));
        assert!(launch_env_key_allowed("TERM_PROGRAM"));
        assert!(launch_env_key_allowed("TERM_PROGRAM_VERSION"));
        assert!(launch_env_key_allowed("KITTY_WINDOW_ID"));
        assert!(launch_env_key_allowed("WT_SESSION"));
        assert!(launch_env_key_allowed("TERMINAL_EMULATOR"));
        assert!(launch_env_key_allowed("LC_TERMINAL"));
        assert!(!launch_env_key_allowed("LINGXI_BG_ATTACH_AUTH"));
        assert!(!launch_env_key_allowed("LINGXI_BG_SESSION"));
        assert!(!launch_env_key_allowed("UNRELATED_AMBIENT_VALUE"));
    }
}
