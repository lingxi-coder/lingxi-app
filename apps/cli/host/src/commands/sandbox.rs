//! Standalone sandbox posture and Windows provisioning gates (Claude Code 2.1.358).
//! Status must work without opening a session or initializing any proxy.

mod help;

use crate::argv::Argv;
use clap::{Args, Subcommand};
use lingxi_core::settings::{tracer::Source, SettingsRawLayer};

/// The gate reason (`RUy`), or `None` when a real Windows sandbox is available
/// — a state lingxi-cli never reaches, since it ships no Windows sandbox.
fn unavailable_reason() -> Option<&'static str> {
    if !cfg!(windows) {
        return Some("Windows sandbox install is only available on native Windows.");
    }
    // `I1e()` — "is the Windows sandbox enabled on this build". lingxi-cli has
    // no Windows sandbox user/network-filter provisioning at all, so this arm
    // is the honest answer on Windows rather than the policy arm below it.
    Some("The Windows sandbox is not enabled on this build.")
}

/// `sandbox` args (hidden family).
#[derive(Debug, Clone, Args)]
#[command(override_help = help::SANDBOX)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Sub,
}

/// `sandbox` children.
#[derive(Debug, Clone, Subcommand)]
pub enum Sub {
    /// Install the Windows sandbox user and network filters. Self-elevates
    /// (one UAC prompt). Prints a JSON {status, message} result and exits 0
    /// only when status is "ok".
    #[command(override_help = help::INSTALL)]
    Install,
    /// Print the effective sandbox posture (enabled, its source, strict mode,
    /// filesystem policy, Bash auto-allow) and the Windows install state as one JSON line.
    #[command(override_help = help::STATUS)]
    Status,
    /// Run a program in a Windows MXC container.
    #[command(override_help = help::RUN)]
    Run {
        /// Set this environment variable for the program, or pass it on (repeatable).
        #[arg(long, value_name = "name[=value]")]
        env: Vec<String>,
        /// Program requested for the container.
        #[arg(value_name = "program")]
        program: String,
        /// Arguments passed to the program.
        #[arg(
            value_name = "args",
            required = true,
            trailing_var_arg = true,
            allow_hyphen_values = true
        )]
        args: Vec<String>,
    },
    /// Remove the Windows sandbox account and network filters.
    #[command(override_help = help::UNINSTALL)]
    Uninstall {
        /// Print one JSON line.
        #[arg(long)]
        json: bool,
    },
}

fn setting(layers: &[SettingsRawLayer], key: &str) -> Option<(bool, bool)> {
    layers.iter().rev().find_map(|layer| {
        let value = layer.projection.at_pointer(key)?.as_bool()?;
        Some((value, matches!(layer.source, Source::Cli | Source::Managed)))
    })
}

/// The policy source is significant even when the administrator explicitly
/// selected false. Ordinary disabled values instead report "off".
fn status(
    layers: &[SettingsRawLayer],
    scrub: bool,
    supported: bool,
    windows: bool,
    reason: impl FnOnce(bool) -> Option<String>,
) -> serde_json::Value {
    let (enabled, enabled_policy) = setting(layers, "/sandbox/enabled").unwrap_or_default();
    let (fallback, strict_policy) =
        setting(layers, "/sandbox/allowUnsandboxedCommands").unwrap_or((true, false));
    let label = |on, policy| {
        if policy {
            "policy"
        } else if on {
            "settings"
        } else {
            "off"
        }
    };
    let (auto, auto_source) = if scrub || !supported {
        (false, "unsupported")
    } else {
        match setting(layers, "/sandbox/autoAllowBashIfSandboxed") {
            Some((value, true)) => (value, "policy"),
            Some((value, false)) => (value, "settings"),
            None => (false, "default"),
        }
    };
    let relaxed = harness_runtime::desktop::native_filesystem_policy_relaxed(
        layers,
        windows.then_some("windows"),
        scrub,
    );
    serde_json::json!({
        "statusVersion": 3, "available": false, "installed": false, "policyLocked": false,
        "reasons": unavailable_reason().into_iter().collect::<Vec<_>>(),
        "supported": supported, "enabled": enabled,
        "enabledSource": label(enabled, enabled_policy),
        "unavailableReason": reason(enabled),
        "strictMode": !fallback, "strictModeSource": label(!fallback, strict_policy),
        "filesystemPolicy": if relaxed { "relaxed" } else { "strict" },
        "autoAllowBashIfSandboxed": auto, "autoAllowBashIfSandboxedSource": auto_source,
    })
}

async fn sandbox_layers(argv: &Argv) -> Result<Vec<SettingsRawLayer>, String> {
    use lingxi_core::settings::{FileLayerScope, LoadInputs, RawSupplementalLayers, Settings};
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let (include_user, include_project, include_local) = if argv.restricted_enabled() {
        (false, false, false)
    } else {
        crate::init::settings_file_source_flags(argv.setting_sources.as_deref())
    };
    let cli = crate::init::read_flag_settings_source_checked(argv.settings.as_deref())?;
    let mut layers = tokio::task::spawn_blocking(move || {
        Settings::load_raw_layer_stack_from_user_path(
            LoadInputs {
                env: &Default::default(),
                project_dir: &cwd,
                defaults: Default::default(),
            },
            FileLayerScope {
                include_user,
                include_project,
                include_local,
            },
            RawSupplementalLayers {
                cli_layer: cli.as_deref(),
                managed_policy: None,
            },
            Some(&crate::run::lingxi_home_dir().join("settings.json")),
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?
    .layers;
    let config = harness_runtime::desktop::DesktopConfig::default();
    if let Some(projection) = harness_runtime::desktop::managed_settings_overlay(&config)
        .await
        .map_err(|e| e.to_string())?
    {
        layers.push(SettingsRawLayer {
            source: Source::Managed,
            path: None,
            projection,
        });
    }
    harness_runtime::desktop::validate_sandbox_layers(&layers)?;
    Ok(layers)
}

async fn live_status(argv: &Argv) -> Result<serde_json::Value, String> {
    let layers = sandbox_layers(argv).await?;
    let scrub = crate::permission_settings::subprocess_env_scrubbed();
    let platform = platform_posix::sandbox::host_platform();
    Ok(status(
        &layers,
        scrub,
        platform.is_some(),
        cfg!(windows),
        |enabled| platform_posix::PosixSandbox::unavailable_reason_for(enabled, true),
    ))
}

// This command checks the CLI boolean spelling before reading settings. The
// session-wide confinement check belongs to the runtime and is independent.
async fn run_refusal(argv: &Argv) -> String {
    let temp_key = format!("{}TMPDIR", branding::ENV_PREFIX);
    let confined = std::env::var("CLAUDE_CODE_EVAL_CONFINED").ok();
    if !lingxi_core::host::env::is_env_truthy(confined.as_deref())
        || !std::env::var_os(&temp_key).is_some_and(|value| !value.is_empty())
        || argv.setting_sources.as_deref().map(str::trim) != Some("user")
    {
        return format!(
            "it takes CLAUDE_CODE_EVAL_CONFINED=1, a {temp_key} and --setting-sources=user"
        );
    }
    let layers = match sandbox_layers(argv).await {
        Ok(layers) => layers,
        Err(error) => return error,
    };
    if !matches!(setting(&layers, "/sandbox/enabled"), Some((true, _))) {
        return "the settings do not turn the sandbox on".into();
    }
    if cfg!(windows) {
        return unavailable_reason().unwrap_or_default().into();
    }
    // Preserve the CLI diagnostic. There is no MXC runner or host fallback.
    "spawnSandboxedOnWindows: this session runs on the sandbox account backend, which wraps commands with wrapWithSandboxArgv".into()
}

/// Run the hidden family. The Windows provisioning backend is unavailable in
/// this build. Never start the supplied program outside its requested container.
pub async fn run(cli: &Cli, argv: &Argv) -> i32 {
    let reason = unavailable_reason().unwrap_or_default();
    match &cli.command {
        Sub::Status => match live_status(argv).await {
            Ok(payload) => {
                println!("{payload}");
                return crate::exit_codes::SUCCESS;
            }
            Err(error) => eprintln!("{error}"),
        },
        Sub::Install => println!(
            "{}",
            serde_json::json!({"status": "unavailable","message": reason})
        ),
        Sub::Uninstall { json } => {
            let message = if cfg!(windows) {
                reason
            } else {
                "This command applies to native Windows only. On macOS, Linux and WSL the sandbox adds no account or network filters, so there is nothing to remove."
            };
            if *json {
                println!(
                    "{}",
                    serde_json::json!({
                        "status": "unavailable", "message": message, "leftBehind": [], "filtersChecked": false
                    })
                );
            } else if cfg!(windows) {
                eprintln!("{message}");
            } else {
                println!("{message}");
            }
        }
        Sub::Run { .. } => eprintln!("The program was not started: {}", run_refusal(argv).await),
    }
    crate::exit_codes::RUNTIME_ERROR
}

#[cfg(test)]
mod tests {
    use super::*;
    use lingxi_core::types::utf16_json::Utf16JsonProjection as Json;

    fn layer(source: Source, value: &str) -> SettingsRawLayer {
        SettingsRawLayer {
            source,
            path: None,
            projection: Json::parse(value).unwrap(),
        }
    }

    #[test]
    fn sandbox_managed_mask_overrides_relaxed_filesystem() {
        let layers = [
            layer(
                Source::User,
                r#"{"sandbox":{"filesystem":{"disabled":true}}}"#,
            ),
            layer(
                Source::Managed,
                r#"{"sandbox":{"credentials":{"files":[{"path":"file","mode":"mask"}]}}}"#,
            ),
        ];
        assert_eq!(
            status(&layers, false, true, false, |_| None)["filesystemPolicy"],
            "strict"
        );
    }

    #[test]
    fn sandbox_policy_false_and_restricted_filesystem_sources() {
        let layers = [
            layer(
                Source::Project,
                r#"{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false,"filesystem":{"disabled":true}}}"#,
            ),
            layer(
                Source::Cli,
                r#"{"sandbox":{"enabled":false,"autoAllowBashIfSandboxed":true}}"#,
            ),
        ];
        let result = status(&layers, false, true, false, |_| None);
        assert_eq!(result["enabledSource"], "policy");
        assert_eq!(result["enabled"], false);
        assert_eq!(result["strictModeSource"], "settings");
        assert_eq!(result["filesystemPolicy"], "strict");
        assert_eq!(result["autoAllowBashIfSandboxedSource"], "policy");
        let result = status(&layers, true, true, false, |_| None);
        assert_eq!(result["autoAllowBashIfSandboxed"], false);
        assert_eq!(result["autoAllowBashIfSandboxedSource"], "unsupported");
    }
}
