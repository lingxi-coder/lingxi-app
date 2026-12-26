//! `lingxi-bridge-server` (M10 S2) — the real local remote-engine entrypoint.
//!
//! Boots one local conversation over a loopback WebSocket for the Electron / iOS
//! shell, wiring the proven transport ([`bridge::McpEndpoint`]) to a real desktop
//! engine ([`harness_runtime::desktop::build`]) through the connection-scoped routing in
//! [`bridge_server`]:
//!
//! 1. Parse flags and resolve a deterministic
//!    [`harness_runtime::desktop::DesktopConfig`] from env/argv ([`bridge_server::boot`]).
//!    With `--api-key-stdin` or `--credential-stdin`, one bounded credential
//!    payload is read directly from stdin and is NEVER logged or copied into
//!    env/argv. A missing accepted credential source only warns (the server still boots for
//!    transport testing; a live turn 401s and surfaces as a `ClientEvent::Error`).
//! 2. Assemble a fully-bound [`bridge_server::server::BridgeConnection`] from a
//!    real [`harness_runtime::desktop::DesktopRuntime`] (turn driver + command router +
//!    connection-scoped `AdapterPermissionGate`).
//! 3. Start [`bridge::McpEndpoint::start_on_ephemeral_port_with_pump`] on
//!    `127.0.0.1:0`.
//! 4. Write the F2-04 discovery lockfile `~/.lingxi/bridge/<port>.lock` (port in
//!    the filename, a fresh `authToken` in the body) and enforce that SAME token
//!    on the endpoint. The lockfile is removed on shutdown (Drop-guard).
//! 5. Log the chosen port + lockfile path, then block until ctrl-c.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

mod default_marketplace_seed;
mod engine_usage;

use bridge::McpEndpoint;
use bridge_server::boot::{self, BridgeArgs};
use client::protocol::events::{ClientEvent, ErrorKindDto};

mod bot_market_files;
mod bot_task_files;

fn main() -> anyhow::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--desktop-edition") {
        let edition = if bridge_server::INTERNAL_DESKTOP {
            "internal"
        } else {
            "release"
        };
        println!("{edition}");
        return Ok(());
    }
    #[cfg(windows)]
    {
        use platform_windows::process::{app_container, bot_storage};
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        match args.first().and_then(|s| s.to_str()) {
            Some("--windows-bot-shell") if args.len() == 2 => {
                let script = args[1]
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("invalid shell input"))?;
                std::process::exit(app_container::run(script)? as i32);
            }
            Some("--windows-bot-probe") if args.len() == 1 => {
                let status = app_container::run("exit 0").map_err(|error| {
                    let code = error.raw_os_error().unwrap_or_default();
                    anyhow::anyhow!("Windows Bot isolation unavailable: setup {code:08X}")
                })?;
                anyhow::ensure!(
                    status == 0,
                    "Windows Bot isolation unavailable: shell {status:08X}"
                );
                println!("OK");
                return Ok(());
            }
            Some("--windows-bot-storage") if args.len() == 1 => {
                use std::io::{BufRead, Write};
                let mut output = std::io::stdout().lock();
                for line in std::io::stdin().lock().lines() {
                    let line = line?;
                    let (kind, path): (String, String) = serde_json::from_str(&line)?;
                    anyhow::ensure!(
                        matches!(kind.as_str(), "create" | "directory" | "file"),
                        "invalid storage operation"
                    );
                    match bot_storage(
                        std::path::Path::new(&path),
                        kind == "create",
                        kind != "file",
                    ) {
                        Ok((volume, id)) => writeln!(output, "{volume}:{id}")?,
                        Err(_) => writeln!(output, "DENIED")?,
                    }
                    output.flush()?;
                }
                return Ok(());
            }
            _ => {}
        }
    }
    if std::env::args().skip(1).eq(["--bot-market-files"]) {
        return bot_market_files::run();
    }
    if std::env::args().skip(1).eq(["--bot-task-files"]) {
        return bot_task_files::run();
    }
    let started_at = Instant::now();
    let catalog_worker =
        std::env::args().nth(1).as_deref() == Some("--session-catalog-worker-json");
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder
        .enable_all()
        .thread_stack_size(harness_runtime::RUNTIME_THREAD_STACK_SIZE);
    if catalog_worker {
        builder.worker_threads(2).max_blocking_threads(20);
    }
    let runtime = builder.build()?;
    let result = runtime.block_on(async_main(started_at));
    if catalog_worker {
        // Tokio stdin's blocking read cannot be cancelled on idle timeout.
        // Bound shutdown rather than keeping an unused metadata child alive.
        runtime.shutdown_timeout(std::time::Duration::from_secs(1));
    }
    result
}

async fn async_main(started_at: Instant) -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    if let Some(action @ ("--engine-usage-directory" | "--engine-account-limits")) =
        args.next().as_deref()
    {
        let packaged = match args.next().as_deref() {
            None => false,
            Some("--packaged-credential-stdin-only") if args.next().is_none() => true,
            _ => anyhow::bail!("Invalid account reporting arguments"),
        };
        let home =
            boot::brand_home().ok_or_else(|| anyhow::anyhow!("Account directory unavailable"))?;
        let report = engine_usage::run(&home, action == "--engine-account-limits", packaged)
            .await
            .map_err(anyhow::Error::msg)?;
        println!("{report}");
        return Ok(());
    }
    if std::env::args().skip(1).eq(["--provider-limits"]) {
        return provider_usage::codex::run()
            .await
            .map_err(anyhow::Error::msg);
    }
    if std::env::args().skip(1).eq(["--provider-usage"]) {
        return provider_usage::run().await.map_err(anyhow::Error::msg);
    }
    if std::env::args().nth(1).as_deref() == Some("--session-catalog-worker-json") {
        if std::env::args_os().len() != 2 {
            return Err(anyhow::anyhow!("invalid session catalog worker arguments"));
        }
        return boot::run_session_catalog_worker()
            .await
            .map_err(|error| anyhow::anyhow!(error));
    }
    if std::env::args().nth(1).as_deref() == Some("--session-metadata-json") {
        let remaining: Vec<_> = std::env::args_os().skip(2).collect();
        let home = match remaining.as_slice() {
            [] => boot::brand_home().ok_or_else(|| anyhow::anyhow!("session home unavailable"))?,
            [flag, path] if flag == "--session-config-home" => {
                let path = std::path::PathBuf::from(path);
                if !path.is_absolute() {
                    return Err(anyhow::anyhow!("session home must be absolute"));
                }
                path
            }
            _ => return Err(anyhow::anyhow!("invalid session metadata arguments")),
        };
        let result = bridge_server::session_metadata::run(&home, std::io::stdin().lock())
            .await
            .map_err(|error| anyhow::anyhow!(error))?;
        println!("{result}");
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--bot-skill-export") {
        let home = boot::brand_home().ok_or_else(|| anyhow::anyhow!("Desktop home unavailable"))?;
        let keys: Vec<_> = std::env::args().skip(2).collect();
        println!(
            "{}",
            bridge_server::bot_skills::desktop_imports(
                &home,
                None,
                Some((&keys, &std::env::current_dir()?)),
            )
            .await?
        );
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--bot-skill-imports-json") {
        let home = boot::brand_home().ok_or_else(|| anyhow::anyhow!("Desktop home unavailable"))?;
        println!(
            "{}",
            bridge_server::bot_skills::desktop_imports(
                &home,
                std::env::args().nth(2).as_deref(),
                None
            )
            .await?
        );
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--bot-skills-json") {
        let home = boot::brand_home().ok_or_else(|| anyhow::anyhow!("Bot home unavailable"))?;
        let folders: Vec<_> = std::env::args_os()
            .skip(2)
            .map(std::path::PathBuf::from)
            .collect();
        let catalog =
            bridge_server::bot_skills::preview(&home, &std::env::current_dir()?, &folders).await?;
        println!("{catalog}");
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--project-settings-command") {
        let home =
            boot::brand_home().ok_or_else(|| anyhow::anyhow!("settings home unavailable"))?;
        let events = bridge_server::project_settings::run(
            home,
            std::env::current_dir()?,
            std::io::stdin().lock(),
        )
        .await
        .map_err(anyhow::Error::msg)?;
        println!("{}", serde_json::to_string(&events)?);
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--default-marketplace-seed") {
        let home =
            boot::brand_home().ok_or_else(|| anyhow::anyhow!("settings home unavailable"))?;
        return default_marketplace_seed::run(&home).await;
    }
    if std::env::args().nth(1).as_deref() == Some("--provider-settings-command") {
        let home = boot::brand_home()
            .ok_or_else(|| anyhow::anyhow!("provider settings home unavailable"))?;
        let mut cfg = harness_runtime::desktop::DesktopConfig::default();
        cfg.lingxi_home = home.clone();
        let managed = harness_runtime::desktop::managed_settings_overlay(&cfg)
            .await
            .map_err(|_| anyhow::anyhow!("managed settings unavailable"))?;
        let result =
            bridge_server::provider_settings::run(&home, managed.as_ref(), std::io::stdin().lock())
                .map_err(|error| anyhow::anyhow!(error))?;
        println!("{result}");
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("--local-app-service-json") {
        anyhow::ensure!(
            bridge_server::INTERNAL_DESKTOP,
            "Local Apps unavailable in this build"
        );
        return bridge_server::local_app_service::run().await;
    }
    if std::env::args().nth(1).as_deref() == Some("--app-agent") {
        anyhow::ensure!(
            bridge_server::INTERNAL_DESKTOP,
            "Local Apps unavailable in this build"
        );
        return bridge_server::app_agent::run().await;
    }
    if std::env::args().nth(1).as_deref() == Some("--team-model-catalog") {
        return bridge_server::app_agent::team_model_catalog().await;
    }
    if std::env::args().nth(1).as_deref() == Some("--browser-native-host") {
        let path = std::env::args_os()
            .nth(2)
            .ok_or_else(|| anyhow::anyhow!("browser descriptor path is required"))?;
        return bridge_server::browser_native_host::run(std::path::Path::new(&path)).await;
    }
    if std::env::args().nth(1).as_deref() == Some("--decision-service-json") {
        return bridge_server::decision_service::run().await;
    }
    if std::env::args().nth(1).as_deref() == Some("--audio-service-json") {
        return bridge_server::audio_provider::run().await;
    }
    if std::env::args().nth(1).as_deref() == Some("--desktop-terminal") {
        return bridge_server::desktop_terminal::run().await;
    }
    #[cfg(any(unix, windows))]
    if harness_runtime::desktop::shell_supervisor::is_supervisor_invocation() {
        return harness_runtime::desktop::shell_supervisor::run_supervisor(
            harness_runtime::desktop::supervisor_exit_sink,
        )
        .await
        .map_err(Into::into);
    }
    #[cfg(any(unix, windows))]
    if let Ok(executable) = std::env::current_exe() {
        harness_runtime::desktop::shell_supervisor::enable_supervisor(executable);
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    // (1) Parse flags. `--help` (or a parse error) prints usage and exits.
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let args = match BridgeArgs::parse(&raw) {
        Ok(a) => a,
        Err(e) => {
            // Usage / error go to stdout so `--help` is greppable; not an error
            // for `--help`, an error (exit 2) for a bad flag.
            eprintln!("error: {e}\n");
            print!("{}", boot::usage());
            std::process::exit(2);
        }
    };
    #[cfg(windows)]
    if args.session_user_settings_only {
        platform_windows::sandbox::register_bridge()?;
    }
    if args.help {
        print!("{}", boot::usage());
        return Ok(());
    }

    // (1.5) Honour `--cwd` BEFORE resolving the rest of the config so the
    //       settings / hook / `.mcp.json` loaders read the chosen dir.
    if let Some(cwd) = &args.cwd {
        std::env::set_current_dir(cwd)
            .map_err(|e| anyhow::anyhow!("failed to chdir into --cwd {}: {e}", cwd.display()))?;
    }

    if args.product_paths_json {
        let cwd = std::env::current_dir()
            .map_err(|_| anyhow::anyhow!("failed to resolve product paths directory"))?;
        let json = boot::product_paths_json(&cwd).map_err(|error| anyhow::anyhow!(error))?;
        println!("{json}");
        return Ok(());
    }

    if args.provider_account_command {
        let home = args
            .session_config_home
            .clone()
            .or_else(boot::brand_home)
            .ok_or_else(|| anyhow::anyhow!("account configuration directory unavailable"))?;
        let input = bridge_server::provider_accounts::read_command(std::io::stdin().lock())
            .map_err(|error| anyhow::anyhow!(error))?;
        let result = bridge_server::provider_accounts::execute(&home, input)
            .await
            .map_err(|error| anyhow::anyhow!(error))?;
        println!("{result}");
        return Ok(());
    }

    if args.workspace_environment_json {
        let cwd = std::env::current_dir()
            .map_err(|_| anyhow::anyhow!("failed to resolve workspace environment directory"))?;
        let json = boot::workspace_environment_json(&cwd)
            .await
            .map_err(|error| anyhow::anyhow!(error))?;
        println!("{json}");
        return Ok(());
    }

    if args.list_sessions_json {
        let cwd = std::env::current_dir()
            .map_err(|_| anyhow::anyhow!("failed to resolve session catalog directory"))?;
        let session_id = args
            .catalog_session_id
            .as_deref()
            .or(args.session_id.as_deref());
        let json = if let Some(source) = args.session_transcript_path.as_deref() {
            let id =
                session_id.ok_or_else(|| anyhow::anyhow!("selected session id is required"))?;
            let scope = args
                .session_scope
                .ok_or_else(|| anyhow::anyhow!("selected session scope is required"))?;
            boot::list_selected_session_json_in_scope(&cwd, id, source, scope).await
        } else {
            match args.session_scope {
                Some(scope) => boot::list_sessions_json_in_scope(&cwd, session_id, scope).await,
                None => boot::list_sessions_json(&cwd, session_id).await,
            }
        }
        .map_err(|e| anyhow::anyhow!(e))?;
        println!("{json}");
        return Ok(());
    }

    if let Some(path) = &args.session_global_config_path {
        migrations::global_config::set_global_config_path_override(path.clone())
            .map_err(|_| anyhow::anyhow!("session global configuration owner is already fixed"))?;
    }
    if let Some(home) = &args.session_config_home {
        migrations::global_config::set_config_home_override(home.clone())
            .map_err(|_| anyhow::anyhow!("session configuration owner is already fixed"))?;
        lingxi_core::settings::loader::set_user_settings_path_override(home.join("settings.json"))
            .map_err(|_| anyhow::anyhow!("session user settings owner is already fixed"))?;
    }

    let mut telemetry_config = telemetry::otel::OtelConfig::from_env();
    if std::env::var("OTEL_SERVICE_NAME")
        .ok()
        .is_none_or(|name| name.trim().is_empty())
    {
        telemetry_config.service_name = "lingxi-bridge".into();
    }
    let telemetry_guard = telemetry::otel::install_process_with_config_async(
        "bridge-server",
        false,
        telemetry_config,
    )
    .await;
    // Every HTTP and WebSocket client assembly builds trusts the OS store;
    // read it once, off this thread, while config and credentials resolve.
    platform_posix::http::prewarm_native_roots();

    // (2) Resolve config, then receive credentials over the dedicated stdin
    //     channel before assembly. They are never placed in argv/env or logged.
    let mut cfg = boot::resolve_desktop_config(&args).map_err(|error| anyhow::anyhow!(error))?;
    let mut provider_accounts = None;
    let mut provider_account_home = None;
    let mut provider_account_backend = None;
    let mut provider_account_credentials = BTreeMap::new();
    let mut bot_skill_profile = None;
    if args.credential_stdin {
        let envelope = boot::read_credential_envelope(&mut std::io::stdin().lock())
            .map_err(|e| anyhow::anyhow!(e))?;
        provider_accounts = envelope.provider_accounts;
        provider_account_home = envelope.provider_account_home;
        provider_account_backend = envelope.provider_account_backend;
        provider_account_credentials = envelope.provider_account_credentials;
        cfg.injected_plugin_secrets = envelope.plugin_secrets;
        if envelope.bot_skill_profile.is_some()
            && !(args.session_user_settings_only && args.session_config_home.is_some())
        {
            anyhow::bail!("Bot skills require an isolated session configuration");
        }
        if envelope.bot_skill_profile.is_some() {
            cfg.initial_account_skills = envelope
                .bot_account_skills
                .map(|entries| serde_json::Value::Array(entries).to_string());
        }
        bot_skill_profile = envelope.bot_skill_profile;
    }
    let cold_resume = args.session_transcript_path.is_some();
    if cold_resume {
        tracing::info!(
            phase = "process_setup",
            duration_ms = started_at.elapsed().as_millis() as u64,
            "bridge boot phase"
        );
    }
    tracing::info!(
        cwd = %cfg.cwd.display(),
        model = %cfg.default_model,
        api_base = %cfg.api_base,
        "bridge-server: resolved desktop config"
    );

    let bound = boot::assemble_with_account_credentials(
        cfg,
        provider_accounts,
        provider_account_credentials,
        provider_account_home,
        provider_account_backend,
        bot_skill_profile,
    )
    .await
    .map_err(|e| anyhow::anyhow!("failed to assemble bridge runtime: {e}"))?;

    // Capture the ordered runtime lifecycle before moving the connection into
    // the endpoint. It outlives the pump and drains all accepted work before
    // the session claim and discovery record are released.
    let session_lifecycle = bound.session_lifecycle();
    let metadata_work = bound.connection.metadata_work();
    let requested_exit = bound.wait_for_exit_requested();
    let semantic_worker_failure = bound.wait_for_policy_semantic_worker_failure();
    let semantic_failure_sink = bound.connection.policy_semantic_worker_failure_sink();

    // (3) Start the loopback WebSocket endpoint on an ephemeral port.
    let bind_started_at = Instant::now();
    let endpoint =
        match McpEndpoint::start_on_ephemeral_port_with_pump(Arc::new(bound.connection)).await {
            Ok(endpoint) => endpoint,
            Err(error) => {
                drain_session_lifecycle(&session_lifecycle).await;
                return Err(anyhow::anyhow!("failed to bind loopback endpoint: {error}"));
            }
        };
    let port = endpoint.port();
    let publish_started_at = Instant::now();

    // (4) Write the F2-04 discovery lockfile and enforce its token on the
    //     endpoint. The workspace folder is the resolved cwd; the lockfile lives
    //     in `~/.lingxi/bridge` (created here). The token-enforce + Drop-guard
    //     reap are factored into `boot::publish_lockfile` so the headless serve
    //     test drives the SAME code with a temp dir.
    let workspace = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let bridge_dir = match &args.bridge_dir {
        Some(path) => path.clone(),
        None => match boot::brand_home() {
            Some(home) => home.join("bridge"),
            None => {
                drain_endpoint(endpoint, &metadata_work).await;
                drain_session_lifecycle(&session_lifecycle).await;
                return Err(anyhow::anyhow!(
                    "no home directory to root the bridge lockfile"
                ));
            }
        },
    };
    if !bridge_dir.is_absolute() {
        drain_endpoint(endpoint, &metadata_work).await;
        drain_session_lifecycle(&session_lifecycle).await;
        return Err(anyhow::anyhow!(
            "bridge lockfile directory must be absolute"
        ));
    }
    let boot::ServedEndpoint {
        endpoint,
        lockfile_path,
        // `lock_guard` reaps the lockfile on shutdown OR panic (Drop-guard); it
        // is held to end-of-scope rather than dropped early.
        lock_guard,
    } = match boot::publish_lockfile_recoverable(endpoint, bridge_dir, vec![workspace]) {
        Ok(served) => served,
        Err(error) => {
            let (error, endpoint) = error.into_parts();
            drain_endpoint(endpoint, &metadata_work).await;
            drain_session_lifecycle(&session_lifecycle).await;
            return Err(anyhow::anyhow!(
                "failed to publish bridge lockfile: {error}"
            ));
        }
    };
    if cold_resume {
        tracing::info!(
            phase = "lockfile_publication",
            duration_us = publish_started_at.elapsed().as_micros() as u64,
            socket_bind_us = publish_started_at
                .duration_since(bind_started_at)
                .as_micros() as u64,
            process_elapsed_ms = started_at.elapsed().as_millis() as u64,
            "bridge boot phase"
        );
    }

    // (5) Log the chosen port + lockfile path (NEVER the token), then block.
    tracing::info!(
        port,
        lockfile = %lockfile_path.display(),
        url = %format!("ws://127.0.0.1:{port}/mcp"),
        "bridge-server: listening (ctrl-c to stop)"
    );

    // Desktop hosts terminate sidecars with SIGTERM on Unix. Listen for both
    // interactive Ctrl-C and host termination so the lockfile guard and socket
    // endpoint always receive a graceful teardown opportunity.
    let mut policy_refusal = None;
    let mut semantic_worker_error = None;
    let shutdown_signal = tokio::select! {
        biased;
        failure = semantic_worker_failure => {
            semantic_failure_sink.emit(ClientEvent::Error {
                kind: ErrorKindDto::Internal,
                message: failure.to_string().into(),
            }).await;
            semantic_worker_error = Some(failure);
            Ok("policy-semantic-worker-failure")
        },
        signal = wait_for_shutdown_signal() => signal,
        refusal = requested_exit => {
            policy_refusal = refusal;
            Ok("request-exit")
        },
    };
    // Electron allows eight seconds for RequestExit. Reserve time
    // for process teardown and give durable writes priority over telemetry.
    let started = std::time::Instant::now();
    if let Ok(signal) = &shutdown_signal {
        tracing::info!(
            shutdown_signal = *signal,
            "bridge-server: shutdown signal received"
        );
    }

    // Explicit teardown: stop accepting, then `lock_guard` drops at end of scope
    // (removing the discovery file).
    drain_endpoint(endpoint, &metadata_work).await;
    drain_session_lifecycle(&session_lifecycle).await;
    drop(lock_guard);
    let remaining = std::time::Duration::from_millis(6500).saturating_sub(started.elapsed());
    match tokio::time::timeout(remaining, telemetry_guard.shutdown_async()).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!(%error, "bridge-server telemetry shutdown incomplete"),
        Err(_) => tracing::warn!("bridge-server telemetry shutdown deadline exceeded"),
    }
    shutdown_signal?;
    if let Some(refusal) = policy_refusal {
        return Err(anyhow::Error::new(refusal));
    }
    if let Some(failure) = semantic_worker_error {
        return Err(anyhow::Error::new((*failure).clone()));
    }
    Ok(())
}

async fn drain_endpoint(endpoint: McpEndpoint, work: &bridge_server::server::MetadataWork) {
    work.close();
    endpoint.shutdown().await;
    // Endpoint shutdown has a budget. Accepted metadata writers outlive that
    // budget and must settle before this process gives up its session owner.
    work.drain().await;
}

async fn drain_session_lifecycle(lifecycle: &harness_runtime::desktop::DesktopSessionLifecycle) {
    let report = lifecycle.shutdown_and_drain().await;
    for error in report.errors {
        tracing::warn!(%error, "bridge-server session shutdown was not fully durable");
    }
}

async fn wait_for_shutdown_signal() -> anyhow::Result<&'static str> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .map_err(|e| anyhow::anyhow!("failed to install SIGTERM handler: {e}"))?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => {
                result.map_err(|e| anyhow::anyhow!("failed to install ctrl-c handler: {e}"))?;
                Ok("ctrl-c")
            }
            signal = terminate.recv() => {
                signal.ok_or_else(|| anyhow::anyhow!("SIGTERM handler closed unexpectedly"))?;
                Ok("SIGTERM")
            }
        }
    }

    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c()
            .await
            .map_err(|e| anyhow::anyhow!("failed to install ctrl-c handler: {e}"))?;
        Ok("ctrl-c")
    }
}
